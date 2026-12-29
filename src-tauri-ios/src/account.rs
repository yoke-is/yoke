//! The signed-in person's own name, which Clerk keeps and Yoke's server reads and changes for
//! them (`GET` and `PATCH /api/account`), as the Mac's `yoke_account.rs` does. Failures are told
//! in fixed words: nothing the server sent is shown, and no error carries a token.

use serde::Deserialize;
use std::io::Read;
use std::time::Duration;

const NOT_SAVED: &str = "Yoke couldn't save that. Try again.";

#[derive(Deserialize)]
struct Profile {
    name: String,
    /// Others see them as someone with no name. A server from before it said so leaves it out.
    #[serde(default)]
    needs_name: bool,
}

/// Whether the server at `base` says the person `jwt` belongs to has no name others can see.
pub fn needs_name(base: &str, jwt: &str) -> Result<bool, String> {
    kept(request("GET", base, jwt).call()).map(|p| p.needs_name)
}

/// Saves `name` on the account `jwt` belongs to, and answers it as the server kept it.
pub fn set_name(base: &str, jwt: &str, name: &str) -> Result<String, String> {
    kept(request("PATCH", base, jwt).send_json(serde_json::json!({ "name": name }))).map(|p| p.name)
}

fn request(method: &str, base: &str, jwt: &str) -> ureq::Request {
    ureq::AgentBuilder::new()
        // The server gives Clerk up to 15 s.
        .timeout(Duration::from_secs(25))
        // The token may not follow a redirect to another server.
        .redirects(0)
        .build()
        .request(method, &format!("{base}/api/account"))
        .set("Authorization", &format!("Bearer {jwt}"))
}

fn kept(answer: Result<ureq::Response, ureq::Error>) -> Result<Profile, String> {
    match answer {
        Ok(r) if r.status() == 200 => {
            serde_json::from_reader(r.into_reader().take(16 * 1024)).map_err(|_| NOT_SAVED.into())
        }
        Ok(_) => Err(NOT_SAVED.into()),
        Err(ureq::Error::Status(status, _)) => Err(match status {
            400 | 422 => "That name wasn't accepted. Try another.",
            401 => "Yoke didn't accept your sign-in. In Settings, sign out, log in again, then try again.",
            429 => "Too many tries. Wait a minute, then try again.",
            _ => NOT_SAVED,
        }
        .into()),
        Err(ureq::Error::Transport(_)) => {
            Err("Yoke couldn't be reached. Check your connection and try again.".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::push::tests::fake;

    #[test]
    fn only_a_server_that_says_so_means_a_name_is_needed() {
        for (status, body, said) in [
            (
                200,
                r#"{"name":"","photo":null,"needs_name":true}"#,
                Some(true),
            ),
            (200, r#"{"name":"Sam","photo":null}"#, Some(false)),
            // A server from before it said so: no name, and nothing to go on.
            (200, r#"{"name":"","photo":null}"#, Some(false)),
            (200, "not json", None),
            (401, r#"{"error":"sign_in"}"#, None),
            (503, "{}", None),
        ] {
            let (base, server) = fake(1, move |_, _| (status, body.into()));
            assert_eq!(needs_name(&base, "at-1").ok(), said, "{status} {body}");
            let log = server.join().unwrap();
            assert_eq!(log[0].0, "GET /api/account HTTP/1.1");
            assert_eq!(log[0].1, "Bearer at-1");
        }
        assert!(needs_name("http://127.0.0.1:1", "at-1").is_err());
    }

    #[test]
    fn a_name_is_sent_once_and_a_refusal_is_told_in_fixed_words() {
        let (base, server) = fake(1, |_, _| {
            (200, r#"{"name":"Sam Rivera","photo":null}"#.into())
        });
        assert_eq!(
            set_name(&base, "at-1", "Sam Rivera").as_deref(),
            Ok("Sam Rivera")
        );
        let log = server.join().unwrap();
        assert_eq!(log[0].0, "PATCH /api/account HTTP/1.1");
        assert_eq!(log[0].1, "Bearer at-1");
        assert_eq!(log[0].2, serde_json::json!({"name": "Sam Rivera"}));
        for (status, words) in [
            (400, "That name wasn't accepted. Try another."),
            (422, "That name wasn't accepted. Try another."),
            (401, "Yoke didn't accept your sign-in. In Settings, sign out, log in again, then try again."),
            (429, "Too many tries. Wait a minute, then try again."),
            (302, "Yoke couldn't save that. Try again."),
            (502, "Yoke couldn't save that. Try again."),
        ] {
            let (base, server) = fake(1, move |_, _| (status, r#"{"error":"at-1 leaked"}"#.into()));
            assert_eq!(set_name(&base, "at-1", "Sam").unwrap_err(), words);
            server.join().unwrap();
        }
    }
}
