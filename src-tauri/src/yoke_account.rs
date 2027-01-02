//! A person's Yoke account through the relay: their own name and photo, which Clerk keeps, and
//! deleting it (`DELETE /api/account`). To delete, the relay purges their Memory at Sparkle first
//! and deletes their Clerk user only once that worked. Every failure is told in fixed words:
//! nothing the relay or its upstreams said is shown.
use std::time::Duration;

/// A person's own name and photo, as Clerk keeps them.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub struct Profile {
    /// Empty when they never set one.
    pub name: String,
    /// Where their photo is, when they have one.
    pub photo: Option<String>,
}

/// The name and photo of the person `token` belongs to.
pub fn profile(base: &str, token: &str) -> Result<Profile, String> {
    kept(
        request("GET", base, "/api/account", token)?.call(),
        NOT_SAVED,
    )
}

/// Save `name` the way the app shows names, so what Clerk keeps is what everyone sees.
pub fn set_name(base: &str, token: &str, name: &str) -> Result<Profile, String> {
    let name = crate::chat::display_name(name);
    if name.is_empty() {
        return Err("Enter a name.".into());
    }
    let ask = request("PATCH", base, "/api/account", token)?;
    kept(
        ask.send_json(serde_json::json!({ "name": name })),
        NAME_REFUSED,
    )
}

/// Put `jpeg` in place of the person's photo.
pub fn set_photo(base: &str, token: &str, jpeg: &[u8]) -> Result<Profile, String> {
    if !jpeg.starts_with(b"\xff\xd8\xff") || jpeg.len() > PHOTO_MAX_BYTES {
        return Err(PHOTO_REFUSED.into());
    }
    let ask = request("PUT", base, "/api/account/photo", token)?;
    kept(
        ask.set("Content-Type", "image/jpeg").send_bytes(jpeg),
        PHOTO_REFUSED,
    )
}

pub fn remove_photo(base: &str, token: &str) -> Result<Profile, String> {
    kept(
        request("DELETE", base, "/api/account/photo", token)?.call(),
        NOT_SAVED,
    )
}

fn request(method: &str, base: &str, path: &str, token: &str) -> Result<ureq::Request, String> {
    let url = crate::ai::endpoint_for(base, path).map_err(|_| NOT_SAVED.to_string())?;
    Ok(ureq::AgentBuilder::new()
        // The relay gives Clerk up to 15 s.
        .timeout(Duration::from_secs(25))
        .redirects(0)
        .build()
        .request(method, &url)
        .set("Authorization", &format!("Bearer {token}")))
}

/// The profile the relay says Clerk now holds, or the person's words for why there is none:
/// `refused` when it turned down what was sent, which sending that again won't change.
fn kept(answer: Result<ureq::Response, ureq::Error>, refused: &str) -> Result<Profile, String> {
    match answer {
        Ok(r) if r.status() == 200 => {
            serde_json::from_reader(std::io::Read::take(r.into_reader(), 16 * 1024))
                .map_err(|_| NOT_SAVED.into())
        }
        Ok(_) => Err(NOT_SAVED.into()),
        Err(ureq::Error::Status(status, _)) => Err(match status {
            401 => SIGN_IN_AGAIN,
            429 => TOO_MANY,
            400 | 413 | 415 | 422 => refused,
            // 404 and 405 are a relay from before these routes.
            404 | 405 | 503 => {
                "Names and photos can't be changed right now. Try again in a few minutes."
            }
            _ => NOT_SAVED,
        }
        .into()),
        Err(ureq::Error::Transport(_)) => Err(UNREACHABLE.into()),
    }
}

/// The relay's word for why it refused; anything else in the answer is never read.
fn code(r: ureq::Response) -> Option<String> {
    let body = std::io::Read::take(r.into_reader(), 4096);
    let v: serde_json::Value = serde_json::from_reader(body).ok()?;
    v["error"].as_str().map(str::to_string)
}

const FAILED: &str = "Yoke couldn't delete your account. Try again.";
const UNFINISHED: &str = "Yoke started deleting your account but couldn't finish, and some of it may already be gone. Try again to finish.";
const NOT_SAVED: &str = "Yoke couldn't save that. Try again.";
const NOT_READ: &str = "Yoke couldn't read that project. Try again.";
const NOT_LISTED: &str = "Yoke's server didn't answer. Try again in a minute.";
/// A project's whole Board comes in one answer.
const READ_MAX_BYTES: u64 = 256 * 1024 * 1024;
const NAME_REFUSED: &str = "That name wasn't accepted. Try another.";
const PHOTO_REFUSED: &str = "That picture wasn't accepted. Try another.";
const UNREACHABLE: &str =
    "Yoke couldn't reach its account service. Check your connection and try again.";
const SIGN_IN_AGAIN: &str =
    "Yoke's account service didn't accept your sign-in. Sign out, log in again, then try again.";
const TOO_MANY: &str = "Too many tries. Wait a minute, then try again.";
/// The relay's own limit for a photo.
const PHOTO_MAX_BYTES: usize = 1024 * 1024;

/// The projects on the server that go with the account `token` belongs to, each with how many other
/// people are in it. An answer that isn't the whole list is an error, never an empty one.
pub fn projects(base: &str, token: &str) -> Result<serde_json::Value, String> {
    let mut v = read(base, token, "/api/account/projects")?;
    match v["projects"].take() {
        list @ serde_json::Value::Array(_) => Ok(list),
        _ => Err(NOT_READ.into()),
    }
}

/// The projects the account `token` belongs to made or is in, on the server or still on a Mac, and
/// whether the relay says one may be missing. An answer without the list is an error.
pub fn joined(base: &str, token: &str) -> Result<serde_json::Value, String> {
    let mut v = read(base, token, "/api/projects").map_err(|e| match e.as_str() {
        NOT_READ => NOT_LISTED.into(),
        _ => e,
    })?;
    match v["projects"].take() {
        list @ serde_json::Value::Array(_) => Ok(serde_json::json!({
            "projects": list,
            "incomplete": v["incomplete"] == true,
        })),
        _ => Err(NOT_LISTED.into()),
    }
}

/// The parts of a project's log that make up a copy of it.
const PARTS: [&str; 5] = ["tasks", "channels", "members", "memories", "events"];

pub fn project_part(
    base: &str,
    token: &str,
    project: &str,
    part: &str,
    since: u64,
) -> Result<serde_json::Value, String> {
    let room = project.len() == 32 && project.bytes().all(|b| b.is_ascii_hexdigit());
    if !room || !PARTS.contains(&part) {
        return Err(NOT_READ.into());
    }
    let from = match part {
        "events" => format!("?since={since}"),
        _ => String::new(),
    };
    let path = format!("/api/projects/{project}/{part}{from}");
    if part == "memories" {
        // A relay from before the project server kept memories has none, and answers 404.
        return Ok(
            read_some(base, token, &path)?.unwrap_or_else(|| serde_json::json!({ "memories": [] }))
        );
    }
    read(base, token, &path)
}

fn read(base: &str, token: &str, path: &str) -> Result<serde_json::Value, String> {
    read_some(base, token, path)?.ok_or_else(|| NOT_READ.into())
}

/// `read`, with a 404 answered as `None`.
fn read_some(base: &str, token: &str, path: &str) -> Result<Option<serde_json::Value>, String> {
    match request("GET", base, path, token)?.call() {
        Ok(r) if r.status() == 200 => {
            serde_json::from_reader(std::io::Read::take(r.into_reader(), READ_MAX_BYTES))
                .map(Some)
                .map_err(|_| NOT_READ.into())
        }
        Ok(_) => Err(NOT_READ.into()),
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(ureq::Error::Status(401, _)) => Err(SIGN_IN_AGAIN.into()),
        Err(ureq::Error::Status(429, _)) => Err(TOO_MANY.into()),
        Err(ureq::Error::Status(..)) => Err(NOT_READ.into()),
        Err(ureq::Error::Transport(_)) => Err(UNREACHABLE.into()),
    }
}

/// Ask the relay at `base` to delete the account `token` belongs to, and with it the logs of the
/// projects in `erases`, which the person was shown.
pub fn delete(base: &str, token: &str, erases: &[String]) -> Result<(), String> {
    let url = crate::ai::endpoint_for(base, "/api/account").map_err(|_| FAILED.to_string())?;
    let answer = ureq::AgentBuilder::new()
        // The relay waits on two upstreams, each with its own 15 s limit.
        .timeout(Duration::from_secs(45))
        .redirects(0)
        .build()
        .delete(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(serde_json::json!({ "erases": erases }));
    match answer {
        Ok(r) if r.status() == 204 => Ok(()),
        Ok(_) => Err(FAILED.into()),
        Err(ureq::Error::Status(status, r)) => Err(refused(status, code(r).as_deref()).into()),
        Err(ureq::Error::Transport(e)) => Err(match e.kind() {
            ureq::ErrorKind::ConnectionFailed | ureq::ErrorKind::Dns => UNREACHABLE,
            // The relay may have the request, and may have finished it.
            _ => UNFINISHED,
        }
        .into()),
    }
}

/// The person's words for each refusal to delete the relay can give. The ones after the Memory step
/// don't say Memory was deleted: a relay without a Sparkle key skips that step when there is none.
fn refused(status: u16, code: Option<&str>) -> &'static str {
    match (status, code) {
        (401, _) => SIGN_IN_AGAIN,
        (429, _) => TOO_MANY,
        (409, Some("projects_not_confirmed")) => {
            "Your projects changed since this opened, so nothing was deleted. Look at the list again, then confirm."
        }
        (503, Some("account_deletion_unavailable" | "projects_unavailable")) => {
            "Deleting accounts isn't available right now. Nothing was deleted."
        }
        (502, Some("memory_purge_failed")) => {
            "Yoke couldn't delete your Memory, so your account was kept. Try again."
        }
        // A later step's failure, or a server's error that isn't the relay's own: any step may be done.
        (500..=599, _) => UNFINISHED,
        _ => FAILED,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A one-request relay answering `code` with `body`; the head and body of the request it got
    /// come back on the channel.
    fn serve(code: &str, body: &str) -> (String, mpsc::Receiver<(String, Vec<u8>)>) {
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
        });
        (base, rx)
    }

    #[test]
    fn deletes_with_the_bearer_token_on_the_account_route() {
        let (base, got) = serve("204 No Content", "");
        delete(&base, "at-123", &["p1".into()]).unwrap();
        let (request, _) = got.recv().unwrap();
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
                "409 Conflict",
                r#"{"error":"projects_not_confirmed"}"#,
                "nothing was deleted",
            ),
            (
                "503 Service Unavailable",
                r#"{"error":"projects_unavailable"}"#,
                "Nothing was deleted",
            ),
            (
                "500 Internal Server Error",
                "sk_live_secret upstream text",
                "some of it may already be gone",
            ),
            (
                "503 Service Unavailable",
                "sk_live_secret",
                "some of it may already be gone",
            ),
            ("200 OK", "sk_live_secret", "couldn't delete your account"),
        ] {
            let (base, _got) = serve(code, body);
            let e = delete(&base, "at", &[]).unwrap_err();
            assert!(e.contains(want), "{code}: {e}");
            // The relay may have had no Memory to delete, so no later failure says it was.
            assert!(
                !e.contains("Memory") || body.contains("memory_purge_failed"),
                "{e}"
            );
            assert!(
                !e.contains("sk_live") && !e.contains("error"),
                "{code}: {e}"
            );
        }
    }

    #[test]
    fn a_deletion_that_stops_part_way_says_one_thing_whichever_step_failed() {
        for step in [
            "previews_takedown_failed",
            "joined_projects_failed",
            "item_shares_revoke_failed",
            "nodes_revoke_failed",
            "account_deletion_failed",
        ] {
            let (base, _got) = serve("502 Bad Gateway", &format!(r#"{{"error":"{step}"}}"#));
            assert_eq!(delete(&base, "at", &[]), Err(UNFINISHED.into()), "{step}");
        }
        // The answer was lost: the relay had the request, and closed with no word of how it went.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let relay = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            assert!(socket.read(&mut [0; 4096]).unwrap() > 0);
        });
        assert_eq!(delete(&base, "at", &[]), Err(UNFINISHED.into()));
        relay.join().unwrap();
        // Nothing listens there now, so nothing was asked.
        assert_eq!(delete(&base, "at", &[]), Err(UNREACHABLE.into()));
    }

    #[test]
    fn the_projects_an_account_takes_with_it_are_the_whole_list_or_an_error() {
        let (base, got) = serve(
            "200 OK",
            r#"{"projects":[{"project":"p","name":null,"people":2}]}"#,
        );
        let list = projects(&base, "at-123").unwrap();
        assert_eq!(list[0]["people"], 2);
        let (head, _) = got.recv().unwrap();
        assert!(
            head.starts_with("GET /api/account/projects HTTP/1.1\r\n"),
            "{head}"
        );
        for (code, body) in [
            ("200 OK", "{}"),
            ("200 OK", "<html>"),
            (
                "503 Service Unavailable",
                r#"{"error":"projects_unavailable"}"#,
            ),
            ("404 Not Found", ""),
        ] {
            let (base, _got) = serve(code, body);
            assert!(projects(&base, "at").is_err(), "{code} {body}");
        }
    }

    #[test]
    fn joined_lists_the_accounts_projects_and_says_when_one_may_be_missing() {
        let (base, got) = serve(
            "200 OK",
            r#"{"projects":[{"project":"p","name":"Garden","host":"Noor"}],"invites":[]}"#,
        );
        assert_eq!(
            joined(&base, "at-123").unwrap(),
            serde_json::json!({"projects":[{"project":"p","name":"Garden","host":"Noor"}],"incomplete":false})
        );
        let (head, _) = got.recv().unwrap();
        assert!(head.starts_with("GET /api/projects HTTP/1.1\r\n"), "{head}");
        assert!(head
            .to_ascii_lowercase()
            .contains("authorization: bearer at-123\r\n"));
        let (base, _got) = serve("200 OK", r#"{"projects":[],"incomplete":true}"#);
        assert_eq!(joined(&base, "at").unwrap()["incomplete"], true);
        for (code, body, said) in [
            (
                "200 OK",
                "{}",
                "Yoke's server didn't answer. Try again in a minute.",
            ),
            (
                "503 Service Unavailable",
                "",
                "Yoke's server didn't answer. Try again in a minute.",
            ),
            (
                "429 Too Many Requests",
                "",
                "Too many tries. Wait a minute, then try again.",
            ),
        ] {
            let (base, _got) = serve(code, body);
            assert_eq!(joined(&base, "at").unwrap_err(), said, "{code} {body}");
        }
    }

    #[test]
    fn a_copy_reads_only_the_parts_of_one_project() {
        let room = "a".repeat(32);
        let (base, got) = serve("200 OK", r#"{"events":[],"seq":7,"more":false}"#);
        assert_eq!(
            project_part(&base, "at", &room, "events", 5).unwrap()["seq"],
            7
        );
        let (head, _) = got.recv().unwrap();
        assert!(
            head.starts_with(&format!(
                "GET /api/projects/{room}/events?since=5 HTTP/1.1\r\n"
            )),
            "{head}"
        );
        let (base, got) = serve("200 OK", r#"{"memories":[],"seq":7}"#);
        project_part(&base, "at", &room, "memories", 5).unwrap();
        let (head, _) = got.recv().unwrap();
        assert!(
            head.starts_with(&format!("GET /api/projects/{room}/memories HTTP/1.1\r\n")),
            "{head}"
        );
        // A relay without memories has none; any other part it can't find is an error.
        let (base, _got) = serve("404 Not Found", r#"{"error":"not_found"}"#);
        assert_eq!(
            project_part(&base, "at", &room, "memories", 0).unwrap(),
            serde_json::json!({ "memories": [] })
        );
        let (base, _got) = serve("404 Not Found", r#"{"error":"not_found"}"#);
        assert!(project_part(&base, "at", &room, "tasks", 0).is_err());
        let (base, _got) = serve("503 Service Unavailable", "");
        assert!(project_part(&base, "at", &room, "memories", 0).is_err());
        for (project, part) in [
            (room.as_str(), "ws"),
            ("../account", "tasks"),
            (room.as_str(), "../x"),
        ] {
            assert!(project_part(&base, "at", project, part, 0).is_err());
        }
    }

    #[test]
    fn an_untrusted_relay_is_never_sent_the_token() {
        for base in ["http://example.com", "https://user:pw@yoke.is"] {
            assert_eq!(delete(base, "at", &[]), Err(FAILED.into()));
            for e in [
                profile(base, "at"),
                set_name(base, "at", "Ada"),
                set_photo(base, "at", JPEG),
                remove_photo(base, "at"),
            ] {
                assert_eq!(e, Err(NOT_SAVED.into()), "{base}");
            }
        }
    }

    const JPEG: &[u8] = b"\xff\xd8\xff\xe0 a picture";

    fn held(name: &str, photo: Option<&str>) -> (Profile, String) {
        let p = Profile {
            name: name.into(),
            photo: photo.map(str::to_string),
        };
        let body = serde_json::json!({"name": name, "photo": photo}).to_string();
        (p, body)
    }

    #[test]
    fn reads_the_persons_own_name_and_photo() {
        let (want, body) = held("Ada Lovelace", Some("https://img.clerk.com/ada"));
        let (base, got) = serve("200 OK", &body);
        assert_eq!(profile(&base, "at-123"), Ok(want));
        let (head, _) = got.recv().unwrap();
        assert!(head.starts_with("GET /api/account HTTP/1.1\r\n"), "{head}");
        assert!(head
            .to_ascii_lowercase()
            .contains("authorization: bearer at-123\r\n"));
    }

    #[test]
    fn a_name_is_sent_the_way_the_app_will_show_it_and_the_kept_one_comes_back() {
        let long = "x".repeat(60);
        for (typed, sent) in [
            ("DROdio", "DROdio"),
            ("  Ada   Lovelace ", "Ada Lovelace"),
            ("Ada [Owner]\n\u{202e}", "Ada Owner"),
            (long.as_str(), &long[..40]),
        ] {
            let (want, body) = held("What Clerk kept", None);
            let (base, got) = serve("200 OK", &body);
            assert_eq!(set_name(&base, "at-123", typed), Ok(want));
            let (head, body) = got.recv().unwrap();
            assert!(
                head.starts_with("PATCH /api/account HTTP/1.1\r\n"),
                "{head}"
            );
            assert!(head
                .to_ascii_lowercase()
                .contains("authorization: bearer at-123\r\n"));
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                serde_json::json!({"name": sent}),
                "{typed:?}"
            );
        }
    }

    #[test]
    fn a_photo_goes_as_the_jpeg_itself() {
        let (want, body) = held("Ada", Some("https://img.clerk.com/new"));
        let (base, got) = serve("200 OK", &body);
        assert_eq!(set_photo(&base, "at-123", JPEG), Ok(want));
        let (head, body) = got.recv().unwrap();
        assert!(
            head.starts_with("PUT /api/account/photo HTTP/1.1\r\n"),
            "{head}"
        );
        let head = head.to_ascii_lowercase();
        assert!(head.contains("authorization: bearer at-123\r\n"));
        assert!(head.contains("content-type: image/jpeg\r\n"));
        assert_eq!(body, JPEG);
    }

    #[test]
    fn removing_a_photo_never_asks_to_delete_the_account() {
        let (want, body) = held("Ada", None);
        let (base, got) = serve("200 OK", &body);
        assert_eq!(remove_photo(&base, "at-123"), Ok(want));
        let (head, _) = got.recv().unwrap();
        assert!(
            head.starts_with("DELETE /api/account/photo HTTP/1.1\r\n"),
            "{head}"
        );
    }

    #[test]
    fn a_blank_name_or_a_picture_that_is_no_small_jpeg_is_refused_before_anything_is_sent() {
        // Nothing listens here, so a request would fail in other words.
        let base = "http://127.0.0.1:9";
        for blank in ["", "  \n", "[]", "\u{200b}"] {
            assert_eq!(
                set_name(base, "at", blank),
                Err("Enter a name.".into()),
                "{blank:?}"
            );
        }
        let mut big = JPEG.to_vec();
        big.resize(PHOTO_MAX_BYTES + 1, 0);
        for bad in [&b""[..], b"\x89PNG\r\n\x1a\n", b"<svg>", &big] {
            assert_eq!(
                set_photo(base, "at", bad),
                Err("That picture wasn't accepted. Try another.".into())
            );
        }
    }

    type Ask = fn(&str) -> Result<Profile, String>;

    #[test]
    fn a_refusal_names_what_was_refused() {
        let name: Ask = |b| set_name(b, "at", "Ada");
        let photo: Ask = |b| set_photo(b, "at", JPEG);
        let remove: Ask = |b| remove_photo(b, "at");
        for (code, body) in [
            ("400 Bad Request", r#"{"error":"bad_name"}"#),
            ("413 Content Too Large", r#"{"error":"photo_too_large"}"#),
            ("415 Unsupported Media Type", r#"{"error":"bad_photo"}"#),
            ("422 Unprocessable Entity", r#"{"error":"name_refused"}"#),
            // A word this app doesn't know yet, or none.
            (
                "422 Unprocessable Entity",
                r#"{"error":"something_new sk_live"}"#,
            ),
            ("422 Unprocessable Entity", "sk_live"),
        ] {
            for (ask, want) in [
                (name, NAME_REFUSED),
                (photo, PHOTO_REFUSED),
                (remove, NOT_SAVED),
            ] {
                let (base, _got) = serve(code, body);
                assert_eq!(ask(&base), Err(want.into()), "{code}: {body}");
            }
        }
    }

    #[test]
    fn profile_failures_are_plain_words_and_never_the_relay_body() {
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
                r#"{"error":"identity_unavailable"}"#,
                "can't be changed right now",
            ),
            // A relay from before these routes.
            (
                "405 Method Not Allowed",
                r#"{"error":"method_not_allowed"}"#,
                "can't be changed right now",
            ),
            (
                "404 Not Found",
                r#"{"error":"not_found"}"#,
                "can't be changed right now",
            ),
            ("302 Found", "sk_live_secret", "couldn't save"),
            (
                "500 Internal Server Error",
                "sk_live_secret",
                "couldn't save",
            ),
            ("200 OK", "sk_live_secret", "couldn't save"),
            ("200 OK", r#"{"photo":null}"#, "couldn't save"),
        ] {
            let asks: [Ask; 3] = [
                |b| set_name(b, "at", "Ada"),
                |b| set_photo(b, "at", JPEG),
                |b| remove_photo(b, "at"),
            ];
            for ask in asks {
                let (base, _got) = serve(code, body);
                let e = ask(&base).unwrap_err();
                assert!(e.contains(want), "{code}: {e}");
                assert!(
                    !e.contains("sk_live") && !e.contains("error"),
                    "{code}: {e}"
                );
            }
        }
    }
}
