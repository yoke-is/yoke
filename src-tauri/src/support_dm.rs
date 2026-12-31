//! Messages between the signed-in person and Yoke's customer success group, kept by yoke.is
//! (`/api/support/messages` on the site). The two people share no project and so no key: the site
//! stores the words as sent and can read them, which the privacy page says. Every failure is told in fixed
//! words; nothing the site said is shown.
use std::io::Read;
use std::time::Duration;

/// Where the site answers; the token goes nowhere else.
pub const SITE: &str = "https://yoke.is";
/// The site's own limit for one message, in characters.
pub const MESSAGE_MAX: usize = 4000;
/// One page of conversations is at most 500 messages of 4,000 characters.
const READ_MAX_BYTES: u64 = 16 * 1024 * 1024;

const UNREACHABLE: &str = "Yoke couldn't reach yoke.is. Check your connection and try again.";
const SIGN_IN_AGAIN: &str =
    "yoke.is didn't accept your sign-in. Sign out, log in again, then try again.";
const NOT_NOW: &str = "Messages to the Yoke team can't be sent right now. Try again later.";
const NOT_READ: &str = "Yoke couldn't read your messages from yoke.is. Try again.";
const NOT_SENT: &str = "Yoke couldn't send that. Try again.";
const TOO_MANY: &str = "You've sent a lot of messages in a short time. Try again in an hour.";
const FULL: &str =
    "yoke.is can't keep any more of your messages to the Yoke team. Email hello@yoke.is instead.";
const TOO_LONG: &str = "That message is too long: 4,000 characters at most.";
const BLOCKED: &str = "This person isn't taking your messages.";
const NO_ONE: &str = "That person can't be reached here any more.";
const GONE: &str = "This conversation isn't on yoke.is any more, so nothing can be sent in it.";
const SELF: &str = "That's you: Yoke can't send you a message from yourself.";

/// The caller's conversations with their messages after `after`, as the site lists them.
pub fn list(base: &str, token: &str, after: u64) -> Result<serde_json::Value, String> {
    read(base, token, &format!("/api/support/messages?after={after}"))
}

/// [`list`] with `token`, the signed-in person's as it was checked to be `expected`'s
/// ([`crate::auth::token_of`]): null once someone else is signed in, since a read for them has
/// nothing to show. Nothing is sent then.
pub fn list_as(
    base: &str,
    token: Result<String, crate::auth::AuthError>,
    after: u64,
) -> Result<serde_json::Value, crate::auth::AuthError> {
    read_as(token, |t| list(base, t, after))
}

/// Tickets waiting on the caller, when they are in the group, and support's replies on the ones they
/// made: what the site says has news for them. Null, as from [`list_as`], once someone else is signed in.
pub fn tickets_as(
    base: &str,
    token: Result<String, crate::auth::AuthError>,
) -> Result<serde_json::Value, crate::auth::AuthError> {
    read_as(token, |t| read(base, t, "/api/support/ticket-updates"))
}

fn read_as(
    token: Result<String, crate::auth::AuthError>,
    read: impl FnOnce(&str) -> Result<serde_json::Value, String>,
) -> Result<serde_json::Value, crate::auth::AuthError> {
    let token = match token {
        Err(crate::auth::AuthError::Account(_)) => return Ok(serde_json::Value::Null),
        t => t?,
    };
    read(&token).map_err(crate::auth::AuthError::Account)
}

/// The members of the group, by handle and name.
pub fn team(base: &str, token: &str) -> Result<serde_json::Value, String> {
    read(base, token, "/api/support/team")
}

/// Answer in `conversation`, else write to the member `to`. The site can have deleted the
/// conversation since the window read it (an admin did, or the yearly purge): it stored nothing
/// then, so the message starts a new one with `to`, when there is a member to write to.
pub fn send(
    base: &str,
    token: &str,
    conversation: Option<u64>,
    to: Option<&str>,
    message: &str,
) -> Result<serde_json::Value, String> {
    match (conversation, to) {
        (Some(id), Some(to)) => match reply(base, token, id, message) {
            Err(e) if e == GONE => write(base, token, to, message),
            answer => answer,
        },
        (Some(id), None) => reply(base, token, id, message),
        (None, Some(to)) => write(base, token, to, message),
        (None, None) => Err("Pick who to write to.".into()),
    }
}

/// Write `message` to the member `to` (a `cs_` handle), starting or carrying on that conversation.
pub fn write(
    base: &str,
    token: &str,
    to: &str,
    message: &str,
) -> Result<serde_json::Value, String> {
    let message = words(message)?;
    if !to.starts_with("cs_") || to.len() != 19 || !to[3..].bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(NO_ONE.into());
    }
    sent(
        request("POST", base, "/api/support/messages", token)?
            .send_json(serde_json::json!({ "to": to, "message": message })),
    )
}

/// Answer in the conversation `id`, from whichever side of it the caller is on.
pub fn reply(base: &str, token: &str, id: u64, message: &str) -> Result<serde_json::Value, String> {
    let message = words(message)?;
    sent(
        request("POST", base, &format!("/api/support/messages/{id}"), token)?
            .send_json(serde_json::json!({ "message": message })),
    )
}

/// As the member in conversation `id`, stop (`on`) or allow again the other person's messages.
pub fn block(base: &str, token: &str, id: u64, on: bool) -> Result<serde_json::Value, String> {
    let method = if on { "POST" } else { "DELETE" };
    sent(
        request(
            method,
            base,
            &format!("/api/support/messages/{id}/block"),
            token,
        )?
        .call(),
    )
}

fn words(message: &str) -> Result<&str, String> {
    let message = message.trim();
    if message.is_empty() {
        return Err("Write a message first.".into());
    }
    if message.chars().count() > MESSAGE_MAX {
        return Err(TOO_LONG.into());
    }
    Ok(message)
}

fn request(method: &str, base: &str, path: &str, token: &str) -> Result<ureq::Request, String> {
    let url = crate::ai::endpoint_for(base, path).map_err(|_| NOT_NOW.to_string())?;
    Ok(ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(20))
        .redirects(0)
        .build()
        .request(method, &url)
        .set("Authorization", &format!("Bearer {token}")))
}

fn json(r: ureq::Response, failed: &str) -> Result<serde_json::Value, String> {
    serde_json::from_reader(r.into_reader().take(READ_MAX_BYTES)).map_err(|_| failed.to_string())
}

fn read(base: &str, token: &str, path: &str) -> Result<serde_json::Value, String> {
    match request("GET", base, path, token)?.call() {
        Ok(r) if r.status() == 200 => json(r, NOT_READ),
        Ok(_) => Err(NOT_READ.into()),
        Err(ureq::Error::Status(401, _)) => Err(SIGN_IN_AGAIN.into()),
        Err(ureq::Error::Status(404 | 405 | 503, _)) => Err(NOT_NOW.into()),
        Err(ureq::Error::Status(..)) => Err(NOT_READ.into()),
        Err(ureq::Error::Transport(_)) => Err(UNREACHABLE.into()),
    }
}

/// The site's answer to a write, or the person's words for why it didn't go.
fn sent(answer: Result<ureq::Response, ureq::Error>) -> Result<serde_json::Value, String> {
    match answer {
        Ok(r) if r.status() == 200 => json(r, NOT_SENT),
        Ok(_) => Err(NOT_SENT.into()),
        Err(ureq::Error::Status(status, r)) => Err(match (status, code(r).as_deref()) {
            (401, _) => SIGN_IN_AGAIN,
            (400, Some("self")) => SELF,
            (403, Some("blocked")) => BLOCKED,
            (404, Some("no_member")) => NO_ONE,
            (404, Some("not_found")) => GONE,
            (409, Some("account_messages_full")) => FULL,
            (413, _) => TOO_LONG,
            (429, _) => TOO_MANY,
            (404 | 405 | 503, _) => NOT_NOW,
            _ => NOT_SENT,
        }
        .into()),
        Err(ureq::Error::Transport(_)) => Err(UNREACHABLE.into()),
    }
}

/// The site's word for why it refused; nothing else in the answer is read.
fn code(r: ureq::Response) -> Option<String> {
    let v: serde_json::Value = serde_json::from_reader(r.into_reader().take(4096)).ok()?;
    v["error"].as_str().map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A one-request site answering `code` with `body`; the head and body it got come back.
    fn serve(code: &str, body: &str) -> (String, mpsc::Receiver<(String, Vec<u8>)>) {
        serve_each(&[(code, body)])
    }

    /// [`serve`] for one request after another, each with its own answer.
    fn serve_each(answers: &[(&str, &str)]) -> (String, mpsc::Receiver<(String, Vec<u8>)>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let responses: Vec<String> = (answers.iter())
            .map(|(code, body)| {
                format!(
                    "HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            })
            .collect();
        let (tx, rx) = mpsc::channel();
        // one-shot: ends with its last answer
        std::thread::spawn(move || {
            for response in responses {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut chunk = [0; 4096];
                let (head, sent) = loop {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0, "the client closed before finishing its request");
                    request.extend_from_slice(&chunk[..n]);
                    let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8(request[..end + 4].to_vec()).unwrap();
                    let length = head
                        .to_ascii_lowercase()
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length: ")?.parse().ok())
                        .unwrap_or(0usize);
                    if request.len() >= end + 4 + length {
                        break (head, request[end + 4..].to_vec());
                    }
                };
                tx.send((head, sent)).unwrap();
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        (base, rx)
    }

    const ADA: &str = "cs_0123456789abcdef";

    #[test]
    fn a_read_for_an_account_no_longer_signed_in_sends_nothing_and_shows_nothing() {
        use crate::auth::AuthError;
        let (base, got) = serve("200 OK", r#"{"ok":true}"#);
        let changed = Err(AuthError::Account(
            "A different account is signed in now.".into(),
        ));
        assert_eq!(list_as(&base, changed, 0).unwrap(), serde_json::Value::Null);
        assert_eq!(
            list_as(&base, Err(AuthError::SignedOut), 0).unwrap_err(),
            AuthError::SignedOut
        );
        assert!(got.try_recv().is_err());
        assert_eq!(
            list_as(&base, Ok("t".into()), 0).unwrap(),
            serde_json::json!({"ok": true})
        );
    }

    #[test]
    fn ticket_news_is_read_with_the_sign_in_and_only_for_the_expected_account() {
        use crate::auth::AuthError;
        let (base, got) = serve("200 OK", r#"{"ok":true,"tickets":[]}"#);
        let changed = Err(AuthError::Account("Someone else".into()));
        assert_eq!(tickets_as(&base, changed).unwrap(), serde_json::Value::Null);
        assert!(got.try_recv().is_err());
        tickets_as(&base, Ok("at-123".into())).unwrap();
        let (head, _) = got.recv().unwrap();
        assert!(
            head.starts_with("GET /api/support/ticket-updates HTTP/1.1\r\n"),
            "{head}"
        );
        assert!(
            head.to_ascii_lowercase()
                .contains("authorization: bearer at-123\r\n"),
            "{head}"
        );
    }

    #[test]
    fn writes_to_a_member_with_the_sign_in_and_the_trimmed_words() {
        let (base, got) = serve("200 OK", r#"{"ok":true,"conversation":4,"message":9}"#);
        let answer = write(&base, "at-123", ADA, "  Hey, I wanted to share this  ").unwrap();
        assert_eq!(answer["conversation"], 4);
        let (head, body) = got.recv().unwrap();
        assert!(
            head.starts_with("POST /api/support/messages HTTP/1.1\r\n"),
            "{head}"
        );
        assert!(
            head.to_ascii_lowercase()
                .contains("authorization: bearer at-123\r\n"),
            "{head}"
        );
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "to": ADA, "message": "Hey, I wanted to share this" })
        );
    }

    #[test]
    fn replies_lists_and_blocks_on_their_own_routes() {
        let (base, got) = serve("200 OK", r#"{"ok":true}"#);
        reply(&base, "t", 7, "thanks").unwrap();
        assert!(got
            .recv()
            .unwrap()
            .0
            .starts_with("POST /api/support/messages/7 HTTP/1.1\r\n"));
        let (base, got) = serve("200 OK", r#"{"ok":true,"conversations":[]}"#);
        list(&base, "t", 42).unwrap();
        assert!(got
            .recv()
            .unwrap()
            .0
            .starts_with("GET /api/support/messages?after=42 HTTP/1.1\r\n"));
        let (base, got) = serve("200 OK", r#"{"ok":true,"members":[]}"#);
        team(&base, "t").unwrap();
        assert!(got
            .recv()
            .unwrap()
            .0
            .starts_with("GET /api/support/team HTTP/1.1\r\n"));
        let (base, got) = serve("200 OK", r#"{"ok":true,"blocked":true}"#);
        block(&base, "t", 7, true).unwrap();
        assert!(got
            .recv()
            .unwrap()
            .0
            .starts_with("POST /api/support/messages/7/block HTTP/1.1\r\n"));
        let (base, got) = serve("200 OK", r#"{"ok":true,"blocked":false}"#);
        block(&base, "t", 7, false).unwrap();
        assert!(got
            .recv()
            .unwrap()
            .0
            .starts_with("DELETE /api/support/messages/7/block HTTP/1.1\r\n"));
    }

    #[test]
    fn a_reply_to_a_deleted_conversation_starts_a_new_one_with_the_same_person() {
        let gone = ("404 Not Found", r#"{"error":"not_found"}"#);
        let new = ("200 OK", r#"{"ok":true,"conversation":8,"message":20}"#);
        let (base, got) = serve_each(&[gone, new]);
        let answer = send(&base, "t", Some(7), Some(ADA), "Still there?").unwrap();
        assert_eq!(answer["conversation"], 8);
        let path = |head: String| head.split(" HTTP").next().unwrap().to_string();
        assert_eq!(
            path(got.recv().unwrap().0),
            "POST /api/support/messages/7".to_string()
        );
        let (head, body) = got.recv().unwrap();
        assert_eq!(path(head), "POST /api/support/messages");
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "to": ADA, "message": "Still there?" })
        );

        // The person left the team, which took the conversation with them.
        let left = ("404 Not Found", r#"{"error":"no_member"}"#);
        let (base, _got) = serve_each(&[gone, left]);
        let e = send(&base, "t", Some(7), Some(ADA), "hi").unwrap_err();
        assert_eq!(e, NO_ONE);
        // A member can't start one with a person who wrote to them.
        let (base, got) = serve_each(&[gone]);
        let e = send(&base, "t", Some(7), None, "hi").unwrap_err();
        assert_eq!(e, GONE);
        got.recv().unwrap();
        // Any other refusal may still have the conversation, so nothing is sent again.
        let (base, got) = serve_each(&[("403 Forbidden", r#"{"error":"blocked"}"#), new]);
        let e = send(&base, "t", Some(7), Some(ADA), "hi").unwrap_err();
        assert_eq!(e, BLOCKED);
        got.recv().unwrap();
        assert!(got.try_recv().is_err());
    }

    #[test]
    fn refusals_are_told_in_fixed_words_never_the_sites() {
        for (status, body, want) in [
            (
                "401 Unauthorized",
                r#"{"error":"sign_in_required"}"#,
                SIGN_IN_AGAIN,
            ),
            ("400 Bad Request", r#"{"error":"self"}"#, SELF),
            ("403 Forbidden", r#"{"error":"blocked"}"#, BLOCKED),
            ("404 Not Found", r#"{"error":"no_member"}"#, NO_ONE),
            ("404 Not Found", "<html>an old site</html>", NOT_NOW),
            (
                "413 Payload Too Large",
                r#"{"error":"message_too_long"}"#,
                TOO_LONG,
            ),
            (
                "429 Too Many Requests",
                r#"{"error":"rate_limited"}"#,
                TOO_MANY,
            ),
            (
                "409 Conflict",
                r#"{"error":"account_messages_full","email":"hello@yoke.is"}"#,
                FULL,
            ),
            ("409 Conflict", r#"{"error":"other"}"#, NOT_SENT),
            (
                "503 Service Unavailable",
                r#"{"error":"messages_full","email":"hello@yoke.is"}"#,
                NOT_NOW,
            ),
            (
                "500 Internal Server Error",
                r#"{"error":"secret detail"}"#,
                NOT_SENT,
            ),
        ] {
            let (base, _got) = serve(status, body);
            assert_eq!(
                write(&base, "t", ADA, "hi").unwrap_err(),
                want,
                "{status} {body}"
            );
        }
        let (base, _got) = serve("401 Unauthorized", "{}");
        assert_eq!(list(&base, "t", 0).unwrap_err(), SIGN_IN_AGAIN);
        assert_eq!(
            write("http://127.0.0.1:1", "t", ADA, "hi").unwrap_err(),
            UNREACHABLE
        );
    }

    #[test]
    fn what_the_site_would_refuse_is_never_sent() {
        // No server listens: each of these must fail before any request.
        let nowhere = "http://127.0.0.1:1";
        assert_eq!(
            write(nowhere, "t", ADA, "   ").unwrap_err(),
            "Write a message first."
        );
        assert_eq!(
            write(nowhere, "t", ADA, &"é".repeat(4001)).unwrap_err(),
            TOO_LONG
        );
        for to in ["user_ada", "cs_xyz", "cs_0123456789abcdeg", "../admin"] {
            assert_eq!(write(nowhere, "t", to, "hi").unwrap_err(), NO_ONE, "{to}");
        }
        // Exactly the limit, counted in characters, goes.
        let (base, _got) = serve("200 OK", r#"{"ok":true}"#);
        write(&base, "t", ADA, &"é".repeat(4000)).unwrap();
    }
}
