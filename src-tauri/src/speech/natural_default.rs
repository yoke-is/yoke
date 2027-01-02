//! Whether the Google voice is on for someone who never chose: the relay says so for the accounts
//! it names. Asked with the person's sign-in alone, no text, and never kept on disk.
use crate::relay::Token;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long an answer, or a failure to get one, is used before asking again.
const HELD: Duration = Duration::from_secs(600);

struct Answer {
    user: String,
    on: bool,
    at: Instant,
}

/// The relay's latest answer, for the one account it was asked for.
#[derive(Default)]
pub(super) struct NaturalDefault(Mutex<Option<Answer>>);

impl NaturalDefault {
    fn held(&self, user: &str, within: Option<Duration>) -> Option<bool> {
        let answer = self.0.lock().unwrap_or_else(|e| e.into_inner());
        answer
            .as_ref()
            .filter(|a| a.user == user && within.is_none_or(|limit| a.at.elapsed() < limit))
            .map(|a| a.on)
    }

    /// The latest answer for `user`, without asking. Off until there is one.
    pub(super) fn known(&self, user: &str) -> bool {
        self.held(user, None).unwrap_or(false)
    }

    /// The answer for `user`, from `read` when none is held. A failed read leaves it as it was.
    pub(super) fn ask(&self, user: &str, read: impl FnOnce() -> Option<bool>) -> bool {
        if let Some(on) = self.held(user, Some(HELD)) {
            return on;
        }
        let on = read().unwrap_or_else(|| self.known(user));
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(Answer {
            user: user.into(),
            on,
            at: Instant::now(),
        });
        on
    }
}

/// Ask the relay at `base` about the account `token` signs in. None when it gave no answer.
pub(super) fn read(base: &str, token: &Token) -> Option<bool> {
    let url = crate::ai::endpoint_for(base, "/api/speech").ok()?;
    let token = token(base).ok()?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .redirects(0)
        .build()
        .get(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .ok()?;
    let body = std::io::Read::take(response.into_reader(), 4 * 1024);
    serde_json::from_reader::<_, serde_json::Value>(body).ok()?["on_by_default"].as_bool()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// What `read` makes of one answer, and the request it sent.
    fn answered(status: &str, body: &str) -> (Option<bool>, String) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let reply = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        // one-shot: a stand-in relay that answers one request, then ends
        let served = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).unwrap();
                assert!(n > 0, "the client closed before finishing its request");
                request.extend_from_slice(&chunk[..n]);
            }
            socket.write_all(reply.as_bytes()).unwrap();
            String::from_utf8(request).unwrap()
        });
        let token: Token = std::sync::Arc::new(|_| Ok("test-token".into()));
        (read(&base, &token), served.join().unwrap())
    }

    #[test]
    fn reads_the_relays_answer_and_takes_nothing_else_for_one() {
        let (on, request) = answered("200 OK", r#"{"on_by_default":true}"#);
        assert_eq!(on, Some(true));
        assert!(request.starts_with("GET /api/speech HTTP/1.1"), "{request}");
        assert!(request.contains("Bearer test-token"), "{request}");
        assert_eq!(
            answered("200 OK", r#"{"on_by_default":false}"#).0,
            Some(false)
        );
        assert_eq!(answered("200 OK", "{}").0, None);
        // A relay from before it answered this.
        let old = r#"{"error":"method_not_allowed"}"#;
        assert_eq!(answered("405 Method Not Allowed", old).0, None);
    }

    #[test]
    fn an_answer_is_held_for_its_own_account_only() {
        let default = NaturalDefault::default();
        assert!(!default.known("one"));
        assert!(default.ask("one", || Some(true)));
        assert!(default.ask("one", || panic!("asked again at once")));
        assert!(default.known("one"));
        assert!(!default.known("two"));
        assert!(!default.ask("two", || None));
        assert!(!default.known("one"));
    }

    #[test]
    fn a_failed_read_keeps_the_last_answer() {
        let default = NaturalDefault::default();
        default.ask("one", || Some(true));
        let long_ago = Instant::now().checked_sub(HELD).unwrap();
        default.0.lock().unwrap().as_mut().unwrap().at = long_ago;
        assert!(default.ask("one", || None));
        default.0.lock().unwrap().as_mut().unwrap().at = long_ago;
        assert!(!default.ask("one", || Some(false)));
    }
}
