//! Deleting a person's Yoke account through the relay (`DELETE /api/account`). The relay
//! purges their Memory at Sparkle first and deletes their Clerk user only once that worked.
//! Every failure is told in fixed words: nothing the relay or its upstreams said is shown.
use std::time::Duration;

const FAILED: &str = "Yoke couldn't delete your account. Try again.";

/// Ask the relay at `base` to delete the account `token` belongs to.
pub fn delete(base: &str, token: &str) -> Result<(), String> {
    let url = crate::ai::endpoint_for(base, "/api/account").map_err(|_| FAILED.to_string())?;
    let answer = ureq::AgentBuilder::new()
        // The relay waits on two upstreams, each with its own 15 s limit.
        .timeout(Duration::from_secs(45))
        .redirects(0)
        .build()
        .delete(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .call();
    match answer {
        Ok(r) if r.status() == 204 => Ok(()),
        Ok(_) => Err(FAILED.into()),
        Err(ureq::Error::Status(status, r)) => {
            let code = std::io::Read::take(r.into_reader(), 4096);
            let code = serde_json::from_reader::<_, serde_json::Value>(code)
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_string));
            Err(refused(status, code.as_deref()).into())
        }
        Err(ureq::Error::Transport(_)) => Err(
            "Yoke couldn't reach its account service. Check your connection and try again.".into(),
        ),
    }
}

/// The person's words for each refusal the relay can give.
fn refused(status: u16, code: Option<&str>) -> &'static str {
    match (status, code) {
        (401, _) => "Yoke's account service didn't accept your sign-in. Sign out, sign in again, then try again.",
        (429, _) => "Too many tries. Wait a minute, then try again.",
        (503, _) => "Deleting accounts isn't available right now. Nothing was deleted.",
        (502, Some("memory_purge_failed")) => {
            "Yoke couldn't delete your Memory, so your account was kept. Try again."
        }
        (502, Some("previews_takedown_failed")) => {
            "Your Memory was deleted, but your preview sites couldn't all be taken down, so your account was kept. Try again."
        }
        (502, Some("account_deletion_failed")) => {
            "Your Memory was deleted, but your sign-in account wasn't yet. Try again to finish."
        }
        _ => FAILED,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A one-request relay answering `code` with `body`; the request it got comes back on the channel.
    fn serve(code: &str, body: &str) -> (String, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 4096];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0, "the client closed before finishing its request");
                request.extend_from_slice(&chunk[..n]);
            }
            tx.send(String::from_utf8(request).unwrap()).unwrap();
            socket.write_all(response.as_bytes()).unwrap();
        });
        (base, rx)
    }

    #[test]
    fn deletes_with_the_bearer_token_on_the_account_route() {
        let (base, got) = serve("204 No Content", "");
        delete(&base, "at-123").unwrap();
        let request = got.recv().unwrap();
        assert!(
            request.starts_with("DELETE /api/account HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(request
            .to_ascii_lowercase()
            .contains("authorization: bearer at-123\r\n"));
    }

    #[test]
    fn refusals_are_plain_words_and_never_the_relay_body() {
        for (code, body, want) in [
            (
                "401 Unauthorized",
                r#"{"error":"unauthorized"}"#,
                "didn't accept your sign-in",
            ),
            (
                "429 Too Many Requests",
                r#"{"error":"rate_limited"}"#,
                "Too many tries",
            ),
            (
                "503 Service Unavailable",
                r#"{"error":"account_deletion_unavailable"}"#,
                "Nothing was deleted",
            ),
            (
                "502 Bad Gateway",
                r#"{"error":"memory_purge_failed"}"#,
                "your account was kept",
            ),
            (
                "502 Bad Gateway",
                r#"{"error":"previews_takedown_failed"}"#,
                "preview sites couldn't all be taken down",
            ),
            (
                "502 Bad Gateway",
                r#"{"error":"account_deletion_failed"}"#,
                "Try again to finish",
            ),
            (
                "500 Internal Server Error",
                "sk_live_secret upstream text",
                "couldn't delete your account",
            ),
            ("200 OK", "sk_live_secret", "couldn't delete your account"),
        ] {
            let (base, _got) = serve(code, body);
            let e = delete(&base, "at").unwrap_err();
            assert!(e.contains(want), "{code}: {e}");
            assert!(
                !e.contains("sk_live") && !e.contains("error"),
                "{code}: {e}"
            );
        }
    }

    #[test]
    fn an_untrusted_relay_is_never_sent_the_token() {
        assert_eq!(delete("http://example.com", "at"), Err(FAILED.into()));
        assert_eq!(delete("https://user:pw@yoke.is", "at"), Err(FAILED.into()));
    }
}
