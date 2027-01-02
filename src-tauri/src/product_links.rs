//! Links that let people outside a project open one of its private products. Each lets in one
//! person, once, or several until it is full or closed; the relay decides who
//! (`relay/src/deployMeter.ts`). Each one made, closed or removed, and each person taken off one, is a
//! line in `deploy-access.jsonl`, with who the link is for. That name stays on this Mac. The link
//! itself is written nowhere: it is only in the answer that makes it. Nor are the names of the people
//! in by a link for several: they are only in the relay's list.
use crate::relay::Token;
use crate::site_deploy::{append_access, ACCESS_LOG};
use crate::store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;

/// The most characters the name of who a link is for can have.
const MAX_NAME: usize = 60;

/// A link as the relay lists it, with who this Mac's log says it is for.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Link {
    pub id: String,
    /// When someone first opened the product with it, in epoch milliseconds.
    pub used: Option<i64>,
    /// From this Mac's log only. None when it isn't there, such as for one made on another Mac.
    pub name: Option<String>,
    /// Who is in by a link for several people; None for one person's.
    pub people: Option<Vec<Person>>,
    /// Until when it lets people in, how many it has places for, and how many of those are taken.
    pub expires: Option<i64>,
    pub limit: Option<u32>,
    pub taken: Option<u32>,
}

/// Someone in by a link for several people.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Person {
    /// The link's own id for them, not their account's.
    pub id: String,
    /// When they came in, in epoch milliseconds.
    pub at: i64,
    /// The name on their Yoke account, which they choose themselves; None when it couldn't be read.
    pub name: Option<String>,
}

/// The status `ask` gives when no token could be had here: no server answered, so its text is
/// Yoke's own and never a server's.
const NO_TOKEN: u16 = 1;

/// Why an `ask` failed, in the words `or` gives for a server's answer: a refused sign-in says so,
/// and any other failure to get a token reads as a 401.
fn failed(code: u16, e: String, or: impl Fn(u16, &str) -> String) -> String {
    match code {
        NO_TOKEN => crate::relay::token_refusal(e, &or(401, "")),
        _ => or(code, &e),
    }
}

/// The most the relay's answer can hold: 50 links with 25 people each, and long names.
const MAX_ANSWER: u64 = 1024 * 1024;

/// Asks the relay about preview `id`'s links, or the one at `link`, with `body` unless it is empty:
/// its answer, or the status and error it refused with. Status 0: it couldn't be asked; `NO_TOKEN`: no token was had here.
fn ask(
    method: &str,
    base: &str,
    token: &Token,
    id: &str,
    link: &str,
    body: &str,
) -> Result<Value, (u16, String)> {
    let url = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}/links{link}"))
        .map_err(|_| (0, String::new()))?;
    let token = token(base).map_err(|e| (NO_TOKEN, e))?;
    let read = |r: ureq::Response| -> Value {
        serde_json::from_reader(std::io::Read::take(r.into_reader(), MAX_ANSWER))
            .unwrap_or_default()
    };
    let request = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .redirects(0)
        .build()
        .request(method, &url)
        .set("Authorization", &format!("Bearer {token}"));
    let answer = match body {
        "" => request.call(),
        _ => request
            .set("Content-Type", "application/json")
            .send_string(body),
    };
    match answer {
        Ok(r) => Ok(read(r)),
        Err(ureq::Error::Status(code, r)) => {
            Err((code, read(r)["error"].as_str().unwrap_or("").into()))
        }
        Err(_) => Err((0, String::new())),
    }
}

/// The links of the caller's preview `id`, oldest first; None when the relay can't say.
pub fn list(store: &Store, base: &str, token: &Token, id: &str) -> Option<Vec<Link>> {
    let mut answer = ask("GET", base, token, id, "", "").ok()?;
    let mut links: Vec<Link> = serde_json::from_value(answer["links"].take()).ok()?;
    let mut names = names(store, id);
    for link in &mut links {
        link.name = names.remove(&link.id);
    }
    Some(links)
}

/// Makes a link for `name`, for several people when `shared`, and returns it.
pub fn make(
    store: &Store,
    base: &str,
    token: &Token,
    id: &str,
    name: &str,
    shared: bool,
    by: Option<String>,
) -> Result<String, String> {
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err(match shared {
            true => "Give the link a name.",
            false => "Say who the link is for.",
        }
        .into());
    }
    if name.chars().count() > MAX_NAME {
        return Err(format!("Use a name of {MAX_NAME} characters or fewer."));
    }
    make_for(store, base, token, id, &name, shared, by).map(|(_, url)| url)
}

/// Makes a link for `email` and hands the message holding it to `open`, for the person to send
/// themselves. When no message opens, the link is removed again.
#[allow(clippy::too_many_arguments)]
pub fn email(
    store: &Store,
    base: &str,
    token: &Token,
    id: &str,
    product: &str,
    email: &str,
    by: Option<String>,
    open: impl FnOnce(&str, &str, &str) -> Result<(), String>,
) -> Result<(), String> {
    let email = email.trim();
    if !crate::links::is_email(email) {
        return Err("That isn't an email address.".into());
    }
    let (link, url) = make_for(store, base, token, id, email, false, by.clone())?;
    let (subject, body) = message(product, &url);
    open(email, &subject, &body).map_err(|why| match remove(store, base, token, id, &link, by) {
        Ok(()) => why,
        Err(_) => format!("{why} The link made for {email} is still listed below: remove it."),
    })
}

/// The message that carries a link: its subject and body.
fn message(product: &str, url: &str) -> (String, String) {
    let product = product.split_whitespace().collect::<Vec<_>>().join(" ");
    (
        format!("Open {product}"),
        format!(
            "You're invited to open {product}.\n\nOpen this and sign in to Yoke (works once, within 7 days):\n{url}\n\nWhoever opens this first gets in, so don't forward it.\n"
        ),
    )
}

/// Makes a link logged as for `name`: its id and address. One that can't be logged is taken back, and
/// so is the link for one person that a relay without links for several makes when asked for one.
#[allow(clippy::too_many_arguments)]
fn make_for(
    store: &Store,
    base: &str,
    token: &Token,
    id: &str,
    name: &str,
    shared: bool,
    by: Option<String>,
) -> Result<(String, String), String> {
    let body = if shared { r#"{"shared":true}"# } else { "" };
    let made =
        ask("POST", base, token, id, "", body).map_err(|(code, e)| failed(code, e, not_made))?;
    let (Some(link), Some(url)) = (
        made["id"].as_str().filter(|l| is_link_id(l)),
        made["url"].as_str().filter(|u| u.starts_with("https://")),
    ) else {
        return Err(not_made(200, ""));
    };
    let several = made["shared"] == true;
    let more = json!({ "shared": several });
    if let Err(e) = log(store, id, "make_link", link, Some(name), more, by.clone()) {
        let _ = ask("DELETE", base, token, id, &format!("/{link}"), "");
        return Err(e);
    }
    if shared && !several {
        let why = "Links for several people aren't available yet.";
        return Err(match remove(store, base, token, id, link, by) {
            Ok(()) => why.into(),
            Err(_) => {
                format!("{why} A link for one person was made and is still listed: remove it.")
            }
        });
    }
    Ok((link.into(), url.into()))
}

/// Takes `person` off `link`, one for several people: no such link to this product lets them in again
/// until it is taken down, but one for one person does. With no `person`, lets nobody new in by it and
/// leaves in those who are.
#[allow(clippy::too_many_arguments)]
pub fn change(
    store: &Store,
    base: &str,
    token: &Token,
    id: &str,
    link: &str,
    person: Option<&str>,
    by: Option<String>,
) -> Result<(), String> {
    if !is_link_id(link) || !person.is_none_or(is_link_id) {
        return Err(not_changed(400, ""));
    }
    let (method, at, action) = match person {
        Some(p) => ("DELETE", format!("/{link}/people/{p}"), "remove_person"),
        None => ("POST", format!("/{link}/close"), "close_link"),
    };
    match ask(method, base, token, id, &at, "") {
        Ok(answer) if answer["ok"] == true => {}
        Ok(_) => return Err(not_changed(200, "")),
        Err((code, e)) => return Err(failed(code, e, not_changed)),
    }
    let (name, more) = (names(store, id).remove(link), json!({ "person": person }));
    log(store, id, action, link, name.as_deref(), more, by)
}

/// Removes `link`: whoever used it can't open the product any more, and nobody else can use it.
pub fn remove(
    store: &Store,
    base: &str,
    token: &Token,
    id: &str,
    link: &str,
    by: Option<String>,
) -> Result<(), String> {
    if !is_link_id(link) {
        return Err(not_removed(400));
    }
    match ask("DELETE", base, token, id, &format!("/{link}"), "") {
        Ok(answer) if answer["ok"] == true => {}
        // Gone already, such as one removed on another Mac.
        Err((404, e)) if e == "no_link" => {}
        Ok(_) => return Err(not_removed(200)),
        Err((code, e)) => return Err(failed(code, e, |c, _| not_removed(c))),
    }
    let name = names(store, id).remove(link);
    log(
        store,
        id,
        "remove_link",
        link,
        name.as_deref(),
        Value::Null,
        by,
    )
}

/// The relay's id for a link, or for a person in by one: 16 random bytes in hex. Checked before one goes in an address.
fn is_link_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

/// Why a link wasn't made, in words a person can act on. 50 is the relay's `MAX_LINKS`
/// (`relay/src/deployMeter.ts`).
fn not_made(status: u16, error: &str) -> String {
    match (status, error) {
        (0, _) => "Couldn't reach Yoke's server. Check the connection and try again.",
        (401, _) => "Log in to Yoke to add people.",
        (403, "blocked") => {
            "Deploys are switched off for this account. Ask for help at yoke.is/support."
        }
        (403, _) => "Deploys are open to invited people only for now.",
        (404, "nothing_live") => "This product isn't live. Deploy it again to add people.",
        (409, "too_many_links") => "This product has 50 links, the most it can. Remove one first.",
        (409, _) => "Deploy this product again to add people.",
        (429, _) => "Too many requests at once. Wait a minute and try again.",
        (503, _) => "Deploys are switched off right now. Try again later.",
        _ => "The link wasn't made. Try again in a minute.",
    }
    .into()
}

fn not_removed(status: u16) -> String {
    match status {
        0 => "Couldn't reach Yoke's server. Check the connection and try again.",
        401 => "Log in to Yoke to remove the link.",
        _ => "The link wasn't removed. Try again in a minute.",
    }
    .into()
}

fn not_changed(status: u16, error: &str) -> String {
    match (status, error) {
        (0, _) => "Couldn't reach Yoke's server. Check the connection and try again.",
        (401, _) => "Log in to Yoke to change who gets in.",
        // Removed already, such as on another Mac.
        (404, "no_link") => "This link isn't there any more.",
        (404, "no_person") => "They're no longer in by this link.",
        _ => "Couldn't confirm the change. Check the list, then try again.",
    }
    .into()
}

/// `more` adds its own fields to the line.
fn log(
    store: &Store,
    id: &str,
    action: &str,
    link: &str,
    name: Option<&str>,
    more: Value,
    by: Option<String>,
) -> Result<(), String> {
    let undo = match action {
        "make_link" => "remove the link",
        "remove_person" => "make a link for one person",
        _ => "make a new link",
    };
    let mut line = json!({ "project": id, "at": crate::limit_move::now_secs(), "action": action, "link": link, "for": name, "by": by, "undo": undo });
    if let (Some(line), Value::Object(more)) = (line.as_object_mut(), more) {
        line.extend(more);
    }
    append_access(store, &line)
}

/// Who each of preview `id`'s links was made for, by the link's id.
fn names(store: &Store, id: &str) -> HashMap<String, String> {
    std::fs::read_to_string(store.dir().join(ACCESS_LOG))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|l| l["project"] == id && l["action"] == "make_link")
        .filter_map(|l| Some((l["link"].as_str()?.into(), l["for"].as_str()?.into())))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site_deploy::tests::{relay, token};
    use std::sync::Arc;

    const ADA: &str = "0123456789abcdef0123456789abcdef";
    const OTHER: &str = "ffffffffffffffffffffffffffffffff";
    const MADE: &str = r#"{"id":"0123456789abcdef0123456789abcdef","url":"https://relay.example.test/preview/ydp-aaaaaaaaaaaaaaaaaaaa#link=the-secret","expires":1797000000000}"#;
    /// A relay that isn't there, for calls that must not ask one.
    const NOWHERE: &str = "http://127.0.0.1:9";

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        (dir, store)
    }

    fn logged(store: &Store) -> Vec<Value> {
        std::fs::read_to_string(store.dir().join(ACCESS_LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn a_link_is_logged_with_who_its_for_and_never_the_link_itself() {
        let (_dir, store) = store();
        let (base, seen) = relay(vec![
            ("200 OK", MADE),
            (
                "200 OK",
                r#"{"links":[{"id":"0123456789abcdef0123456789abcdef","made":1,"expires":null,"used":1796860800000},{"id":"ffffffffffffffffffffffffffffffff","made":2,"expires":3,"used":null,"name":"Mallory"}]}"#,
            ),
            ("200 OK", r#"{"ok":true}"#),
        ]);
        let by = || Some("Wren Ito".to_string());
        assert_eq!(
            make(&store, &base, &token(), "p", "  Ada \n Park ", false, by()).unwrap(),
            "https://relay.example.test/preview/ydp-aaaaaaaaaaaaaaaaaaaa#link=the-secret"
        );
        // A name this Mac has for another product's link is not this one's.
        let sam = Some("Sam");
        log(&store, "p.docs", "make_link", OTHER, sam, Value::Null, None).unwrap();
        assert_eq!(
            list(&store, &base, &token(), "p").unwrap(),
            [
                Link {
                    id: ADA.into(),
                    used: Some(1796860800000),
                    name: Some("Ada Park".into()),
                    ..Link::default()
                },
                Link {
                    id: OTHER.into(),
                    expires: Some(3),
                    ..Link::default()
                },
            ]
        );
        remove(&store, &base, &token(), "p", ADA, by()).unwrap();

        let log = logged(&store);
        assert_eq!(log.len(), 3);
        for (line, action, undo) in [
            (&log[0], "make_link", "remove the link"),
            (&log[2], "remove_link", "make a new link"),
        ] {
            assert!(line["at"].as_i64().unwrap() > 0);
            let said = ["project", "action", "link", "for", "by", "undo"].map(|k| &line[k]);
            assert_eq!(said, ["p", action, ADA, "Ada Park", "Wren Ito", undo]);
        }
        let file = std::fs::read_to_string(store.dir().join(ACCESS_LOG)).unwrap();
        assert!(
            !file.contains("the-secret") && !file.contains("https://"),
            "{file}"
        );
        // Nor is the relay told who a link is for.
        let empty = String::new;
        assert_eq!(
            *seen.lock().unwrap(),
            [
                ("POST /api/deploys/p/links HTTP/1.1".into(), empty()),
                ("GET /api/deploys/p/links HTTP/1.1".into(), empty()),
                (
                    format!("DELETE /api/deploys/p/links/{ADA} HTTP/1.1"),
                    empty()
                ),
            ]
        );
    }

    #[test]
    fn a_link_that_cant_be_logged_is_taken_back() {
        let (_dir, store) = store();
        std::fs::create_dir(store.dir().join(ACCESS_LOG)).unwrap();
        let (base, seen) = relay(vec![("200 OK", MADE), ("200 OK", r#"{"ok":true}"#)]);
        assert_eq!(
            make(&store, &base, &token(), "p", "Ada", false, None),
            Err("Couldn't write the access log.".into())
        );
        assert_eq!(
            seen.lock().unwrap()[1].0,
            format!("DELETE /api/deploys/p/links/{ADA} HTTP/1.1")
        );
    }

    #[test]
    fn an_invite_by_email_opens_a_message_with_its_own_link() {
        let (_dir, store) = store();
        let (base, seen) = relay(vec![("200 OK", MADE)]);
        let mut opened = None;
        email(
            &store,
            &base,
            &token(),
            "p",
            "Metrics\n board",
            " sam@example.com ",
            None,
            |to, subject, body| {
                opened = Some([to, subject, body].map(String::from));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            opened.unwrap(),
            [
                "sam@example.com",
                "Open Metrics board",
                "You're invited to open Metrics board.\n\nOpen this and sign in to Yoke (works once, within 7 days):\nhttps://relay.example.test/preview/ydp-aaaaaaaaaaaaaaaaaaaa#link=the-secret\n\nWhoever opens this first gets in, so don't forward it.\n",
            ]
        );
        let log = logged(&store);
        assert_eq!(log.len(), 1);
        assert_eq!(
            (&log[0]["action"], &log[0]["for"]),
            (&"make_link".into(), &"sam@example.com".into())
        );
        // The relay is told neither the address nor what the message says.
        assert_eq!(
            *seen.lock().unwrap(),
            [("POST /api/deploys/p/links HTTP/1.1".into(), String::new())]
        );
    }

    #[test]
    fn an_invite_whose_message_doesnt_open_leaves_no_link() {
        let (_dir, store) = store();
        let shut = |_: &str, _: &str, _: &str| Err("No mail app.".to_string());
        let (base, seen) = relay(vec![("200 OK", MADE), ("200 OK", r#"{"ok":true}"#)]);
        let said = email(
            &store,
            &base,
            &token(),
            "p",
            "Docs",
            "sam@example.com",
            None,
            shut,
        );
        assert_eq!(said, Err("No mail app.".into()));
        assert_eq!(
            seen.lock().unwrap()[1].0,
            format!("DELETE /api/deploys/p/links/{ADA} HTTP/1.1")
        );
        let actions: Vec<_> = logged(&store).iter().map(|l| l["action"].clone()).collect();
        assert_eq!(actions, ["make_link", "remove_link"]);
        // One that couldn't be removed either is said to be there.
        let (base, _) = relay(vec![("200 OK", MADE), ("502 Bad Gateway", "{}")]);
        let said = email(
            &store,
            &base,
            &token(),
            "p",
            "Docs",
            "sam@example.com",
            None,
            shut,
        );
        assert!(said.unwrap_err().contains("still listed below"));
        // Not an address: the relay isn't asked, or this would say it can't be reached.
        let said = email(&store, NOWHERE, &token(), "p", "Docs", "sam", None, shut);
        assert_eq!(said, Err("That isn't an email address.".into()));
    }

    #[test]
    fn a_link_refused_for_its_server_says_so() {
        let (_dir, store) = store();
        let refused: Token = std::sync::Arc::new(|server| {
            Err(crate::auth::AuthError::NotCovered(server.into()).to_string())
        });
        let made = make(&store, NOWHERE, &refused, "p", "Ana", false, None).unwrap_err();
        assert!(made.contains("isn't for http://127.0.0.1:9"), "{made}");
        let removed = remove(&store, NOWHERE, &refused, "p", &"a".repeat(32), None).unwrap_err();
        assert!(
            removed.contains("isn't for http://127.0.0.1:9"),
            "{removed}"
        );
        let other: Token = std::sync::Arc::new(|_| Err("signed out; sign in again".into()));
        let made = make(&store, NOWHERE, &other, "p", "Ana", false, None).unwrap_err();
        assert_eq!(made, "Log in to Yoke to add people.");
        // A server's answer that reads like that refusal is never shown as Yoke's own words.
        let mimic = r#"{"error":"This Mac's sign-in isn't for x, call 555"}"#;
        let (base, _) = relay(vec![
            ("401 Unauthorized", mimic),
            ("401 Unauthorized", mimic),
        ]);
        let made = make(&store, &base, &token(), "p", "Ana", false, None).unwrap_err();
        assert_eq!(made, "Log in to Yoke to add people.");
        let removed = remove(&store, &base, &token(), "p", &"a".repeat(32), None).unwrap_err();
        assert_eq!(removed, "Log in to Yoke to remove the link.");
    }

    #[test]
    fn says_why_a_link_wasnt_made_and_logs_nothing() {
        let (_dir, store) = store();
        let error = |e: &str| format!(r#"{{"error":"{e}"}}"#);
        for (code, body, says) in [
            ("401 Unauthorized", error("unauthorized"), "Log in to Yoke"),
            (
                "403 Forbidden",
                error("blocked"),
                "switched off for this account",
            ),
            ("403 Forbidden", error("not_allowed"), "invited people only"),
            ("404 Not Found", error("nothing_live"), "isn't live"),
            ("404 Not Found", error("not_found"), "wasn't made"),
            ("409 Conflict", error("too_many_links"), "has 50 links"),
            (
                "409 Conflict",
                error("redeploy_required"),
                "Deploy this product again",
            ),
            (
                "429 Too Many Requests",
                error("rate_limited"),
                "Wait a minute",
            ),
            (
                "503 Unavailable",
                error("deploys_off"),
                "switched off right now",
            ),
            ("502 Bad Gateway", error("links_unavailable"), "wasn't made"),
            ("200 OK", "{}".into(), "wasn't made"),
            ("200 OK", MADE.replace("https://", "file://"), "wasn't made"),
            ("200 OK", MADE.replace(ADA, "../access"), "wasn't made"),
        ] {
            let (base, _) = relay(vec![(code, body.leak())]);
            let said = make(&store, &base, &token(), "p", "Ada", false, None).unwrap_err();
            assert!(said.contains(says), "{code}: {said}");
        }
        let offline = make(&store, NOWHERE, &token(), "p", "Ada", false, None).unwrap_err();
        assert!(offline.contains("Check the connection"), "{offline}");
        for (name, says) in [("", "who"), (" \n ", "who"), (&"a".repeat(61), "60")] {
            let said = make(&store, NOWHERE, &token(), "p", name, false, None).unwrap_err();
            assert!(said.contains(says), "{said}");
        }
        assert_eq!(logged(&store), Vec::<Value>::new());
    }

    #[test]
    fn a_link_is_removed_only_once_the_relay_says_its_gone() {
        let (_dir, store) = store();
        let removing = |code: &'static str, body: &'static str| {
            let (base, _) = relay(vec![(code, body)]);
            remove(&store, &base, &token(), "p", ADA, None)
        };
        for (code, body) in [
            // A relay without links says 404 too.
            ("404 Not Found", r#"{"error":"not_found"}"#),
            ("502 Bad Gateway", r#"{"error":"links_unavailable"}"#),
            ("200 OK", "{}"),
        ] {
            assert!(removing(code, body).is_err(), "{code} {body}");
        }
        // Not an id, so the relay isn't asked: asking would say it can't be reached.
        assert_eq!(
            remove(&store, NOWHERE, &token(), "p", "../access", None),
            Err(not_removed(400))
        );
        assert_eq!(logged(&store), Vec::<Value>::new());
        assert_eq!(removing("404 Not Found", r#"{"error":"no_link"}"#), Ok(()));
        assert_eq!(logged(&store).len(), 1);
    }

    #[test]
    fn a_list_that_cant_be_read_is_never_an_empty_one() {
        let (_dir, store) = store();
        for (code, body) in [
            ("503 Unavailable", "{}"),
            ("404 Not Found", r#"{"error":"not_found"}"#),
            ("200 OK", "{}"),
            ("200 OK", "<html>"),
        ] {
            let (base, _) = relay(vec![(code, body)]);
            assert_eq!(list(&store, &base, &token(), "p"), None, "{code} {body}");
        }
        let signed_out: Token = Arc::new(|_| Err("signed out".into()));
        assert_eq!(list(&store, NOWHERE, &signed_out, "p"), None);
        let (base, _) = relay(vec![("200 OK", r#"{"links":[]}"#)]);
        assert_eq!(list(&store, &base, &token(), "p"), Some(vec![]));
    }

    const PERSON: &str = "abcdefabcdefabcdefabcdefabcdefab";
    const OK: &str = r#"{"ok":true}"#;

    #[test]
    fn a_link_for_several_is_made_closed_and_emptied_with_a_line_for_each() {
        let (_dir, store) = store();
        let made: &str = MADE
            .replace(r#""expires""#, r#""shared":true,"expires""#)
            .leak();
        let answers = vec![("200 OK", made), ("200 OK", OK), ("200 OK", OK)];
        let (base, seen) = relay(answers);
        let by = || Some("Wren Ito".to_string());
        let url = make(&store, &base, &token(), "p", " Press  list ", true, by()).unwrap();
        assert!(url.ends_with("#link=the-secret"), "{url}");
        change(&store, &base, &token(), "p", ADA, None, by()).unwrap();
        change(&store, &base, &token(), "p", ADA, Some(PERSON), by()).unwrap();
        let at = format!("/api/deploys/p/links/{ADA}");
        let asked = seen
            .lock()
            .unwrap()
            .iter()
            .map(|(line, body)| format!("{line} {body}"))
            .collect::<Vec<_>>();
        assert_eq!(
            asked,
            [
                r#"POST /api/deploys/p/links HTTP/1.1 {"shared":true}"#.to_string(),
                format!("POST {at}/close HTTP/1.1 "),
                format!("DELETE {at}/people/{PERSON} HTTP/1.1 "),
            ]
        );
        let log = logged(&store);
        let said = |l: &Value| ["action", "link", "for", "by", "undo"].map(|k| l[k].clone());
        assert_eq!(
            log.iter().map(said).collect::<Vec<_>>(),
            [
                ("make_link", "remove the link"),
                ("close_link", "make a new link"),
                ("remove_person", "make a link for one person"),
            ]
            .map(|(action, undo)| [action, ADA, "Press list", "Wren Ito", undo].map(Value::from))
        );
        assert_eq!(
            (&log[0]["shared"], &log[2]["person"]),
            (&true.into(), &PERSON.into())
        );
        let file = std::fs::read_to_string(store.dir().join(ACCESS_LOG)).unwrap();
        assert!(!file.contains("the-secret"), "{file}");
    }

    #[test]
    fn a_relay_without_links_for_several_leaves_none_behind() {
        let (_dir, store) = store();
        let ask = |answers| {
            let (base, seen) = relay(answers);
            let said = make(&store, &base, &token(), "p", "Press list", true, None).unwrap_err();
            let last = seen.lock().unwrap().last().unwrap().0.clone();
            assert_eq!(last, format!("DELETE /api/deploys/p/links/{ADA} HTTP/1.1"));
            said
        };
        let said = ask(vec![("200 OK", MADE), ("200 OK", OK)]);
        assert_eq!(said, "Links for several people aren't available yet.");
        let said = ask(vec![("200 OK", MADE), ("502 Bad Gateway", "{}")]);
        assert!(said.contains("still listed: remove it"), "{said}");
        let actions: Vec<_> = logged(&store).iter().map(|l| l["action"].clone()).collect();
        assert_eq!(actions, ["make_link", "remove_link", "make_link"]);
    }

    #[test]
    fn lists_who_is_in_by_a_link_for_several_also_when_it_is_long() {
        let (_dir, store) = store();
        let odd = "<b>Ada</b> ".repeat(20);
        let people: Vec<Value> = (0..25)
            .map(|n| json!({ "id": PERSON, "at": n, "name": if n == 0 { None } else { Some(&odd) } }))
            .collect();
        let link = json!({ "id": ADA, "made": 1, "expires": 9, "used": 1, "limit": 25, "taken": 25, "people": people });
        let body = json!({ "links": vec![link; 50] }).to_string();
        assert!(body.len() > 256 * 1024);
        let (base, _) = relay(vec![("200 OK", body.leak())]);
        let links = list(&store, &base, &token(), "p").unwrap();
        assert_eq!(links.len(), 50);
        let first = &links[0];
        assert_eq!(
            (first.expires, first.limit, first.taken),
            (Some(9), Some(25), Some(25))
        );
        let people = first.people.as_ref().unwrap();
        assert_eq!((&people[0].name, &people[1].name), (&None, &Some(odd)));
    }

    #[test]
    fn a_change_the_relay_didnt_make_is_said_and_not_logged() {
        let (_dir, store) = store();
        for (code, error, says) in [
            ("404 Not Found", "no_link", "isn't there any more"),
            ("404 Not Found", "no_person", "no longer in by this link"),
            ("404 Not Found", "not_found", "Couldn't confirm"),
            ("401 Unauthorized", "unauthorized", "Log in to Yoke"),
            ("502 Bad Gateway", "", "Couldn't confirm"),
            ("200 OK", "", "Couldn't confirm"),
        ] {
            let body: &str = json!({ "error": error }).to_string().leak();
            let (base, _) = relay(vec![(code, body), (code, body)]);
            for person in [None, Some(PERSON)] {
                let said = change(&store, &base, &token(), "p", ADA, person, None).unwrap_err();
                assert!(said.contains(says), "{code} {body}: {said}");
            }
        }
        // Not ids, so the relay isn't asked: asking would say it can't be reached.
        for (link, person, says) in [
            (ADA, Some("../x"), "Couldn't confirm"),
            ("../x", None, "Couldn't confirm"),
            (ADA, None, "Check the connection"),
        ] {
            let said = change(&store, NOWHERE, &token(), "p", link, person, None).unwrap_err();
            assert!(said.contains(says), "{link}: {said}");
        }
        assert_eq!(logged(&store), Vec::<Value>::new());
    }
}
