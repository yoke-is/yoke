//! This Mac's node and the project server, as the app does it with the person's sign-in: pairing
//! the node's key to them (`/api/nodes`), listing their Macs, and telling the node which of
//! this Mac's projects to follow there. The node signs; the app carries
//! the signature to the server, so the person's Clerk token never reaches the node and the
//! node's private key never leaves it. Every failure is told in fixed words.

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Duration;

/// One of the person's Macs, as the server lists it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Mac {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub online: bool,
    /// When it last pinged or connected, in ms, if ever.
    pub seen: Option<u64>,
    /// Set once its key stopped being accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked: Option<Value>,
    /// Whether it is this Mac's node.
    #[serde(default)]
    pub this_mac: bool,
}

/// What pairing needs, apart so a test can stand in for the server and the node.
pub trait Ends {
    /// `POST /api/nodes/challenge`: a one-use nonce.
    fn challenge(&self) -> Result<String, String>;
    /// The node's `node.pair`: its key, Mac id, name and signature, after the person confirms.
    fn sign(&self, user: &str, nonce: &str) -> Result<Value, String>;
    /// `POST /api/nodes`: the server's id for the node.
    fn register(&self, signed: &Value, nonce: &str) -> Result<String, String>;
    /// The node's `node.paired`.
    fn saved(&self, user: &str, node: &str) -> Result<(), String>;
}

/// Pair this Mac's node to `user`: the server's id for it.
pub fn pair(ends: &dyn Ends, user: &str) -> Result<String, String> {
    let nonce = ends.challenge()?;
    let signed = ends.sign(user, &nonce)?;
    let node = ends.register(&signed, &nonce)?;
    ends.saved(user, &node)?;
    Ok(node)
}

/// The real ends: the relay at `base` with `token`, and the node under `home`.
pub struct Live<'a> {
    pub base: &'a str,
    pub token: &'a str,
    pub home: &'a std::path::Path,
}

impl Ends for Live<'_> {
    fn challenge(&self) -> Result<String, String> {
        let v = answer(
            request("POST", self.base, "/api/nodes/challenge", self.token)?.call(),
            FAILED,
        )?;
        v["nonce"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| FAILED.into())
    }

    fn sign(&self, user: &str, nonce: &str) -> Result<Value, String> {
        crate::node_local::ensure(self.home)?;
        let dir = crate::yoked::contract::dir(self.home);
        let body = crate::node_local::ask(
            &dir,
            "node.pair",
            json!({"server": self.base.trim_end_matches('/'), "user": user, "nonce": nonce}),
        )?;
        let text = body.get("result").and_then(Value::as_str).unwrap_or("");
        serde_json::from_str::<Value>(text)
            .ok()
            .filter(Value::is_object)
            .ok_or_else(|| FAILED.into())
    }

    fn register(&self, signed: &Value, nonce: &str) -> Result<String, String> {
        let mut body = signed.clone();
        body["nonce"] = nonce.into();
        let v = answer(
            request("POST", self.base, "/api/nodes", self.token)?.send_json(body),
            FAILED,
        )?;
        v["node"]["id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| FAILED.into())
    }

    fn saved(&self, user: &str, node: &str) -> Result<(), String> {
        let dir = crate::yoked::contract::dir(self.home);
        let server = self.base.trim_end_matches('/');
        crate::node_local::ask(
            &dir,
            "node.paired",
            json!({"server": server, "user": user, "node": node}),
        )
        .map(|_| ())
    }
}

/// Undo of [`pair`]: the server revokes this Mac's node key and the node forgets the server,
/// making a new key, since the server never takes a revoked one again. Pairing again works. The
/// node forgets it only while it is still `user`'s, so a pairing made since for someone else stays.
pub fn unpair(
    base: &str,
    token: &str,
    home: &std::path::Path,
    node: &str,
    user: &str,
) -> Result<(), String> {
    if !node_id(node) {
        return Err(NOT_UNPAIRED.into());
    }
    answer(
        request("DELETE", base, &format!("/api/nodes/{node}"), token)?.call(),
        NOT_UNPAIRED,
    )?;
    let dir = crate::yoked::contract::dir(home);
    crate::node_local::ask(&dir, "node.unpaired", json!({ "user": user })).map(|_| ())
}

/// A node id as the server makes them: `n-` and 16 hex digits.
fn node_id(node: &str) -> bool {
    node.starts_with("n-") && node.len() == 18 && node[2..].bytes().all(|b| b.is_ascii_hexdigit())
}

/// Revokes another of the person's Macs: the server stops taking its key, and it stops receiving
/// their projects. The server lists and revokes only nodes of the account `token` signs in, so
/// another account's node is refused there. Which row is this Mac is told by `this_key`, its
/// node's public key, not by any pairing it saved: a row holding that key, or one whose key the
/// server doesn't say, is refused here, as Unpair is how this Mac leaves. There is no undo on
/// the server, which never takes a revoked key again: that Mac pairs again.
pub fn revoke(base: &str, token: &str, node: &str, this_key: &str) -> Result<(), String> {
    if !node_id(node) {
        return Err(NOT_REVOKED.into());
    }
    let list = answer(
        request("GET", base, "/api/nodes", token)?.call(),
        NOT_REVOKED,
    )?;
    let row = list["nodes"]
        .as_array()
        .and_then(|all| all.iter().find(|n| n["id"].as_str() == Some(node)))
        .ok_or(NOT_YOURS)?;
    match row["key"].as_str() {
        Some(key) if key == this_key => return Err(USE_UNPAIR.into()),
        Some(_) => {}
        None => return Err(NOT_TOLD.into()),
    }
    match request("DELETE", base, &format!("/api/nodes/{node}"), token)?.call() {
        // Only the server's word that this node is now revoked counts; an answer that doesn't
        // say so leaves it unknown whether it was.
        Ok(r) => {
            let v: Option<Value> =
                serde_json::from_reader(std::io::Read::take(r.into_reader(), 256 * 1024)).ok();
            match v {
                Some(v)
                    if v["node"]["id"].as_str() == Some(node)
                        && v["node"]["revoked"].is_object() =>
                {
                    Ok(())
                }
                _ => Err(NOT_CONFIRMED.into()),
            }
        }
        refused => Err(answer(refused, NOT_REVOKED)
            .err()
            .unwrap_or_else(|| NOT_REVOKED.into())),
    }
}

/// Note a pairing or unpairing in `node-pairing.jsonl` in the app's folder: when, which node,
/// and which person, never a key or signature.
pub fn record(dir: &std::path::Path, action: &str, user: &str, node: &str) -> std::io::Result<()> {
    use std::io::Write;
    let line =
        json!({"at": crate::yoked::log::now_secs(), "action": action, "user": user, "node": node});
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("node-pairing.jsonl"))?;
    writeln!(f, "{line}")
}

/// The room ids of the projects this Mac hosts on `server`, from the saved rooms in `app_dir`:
/// what a node paired with `server` follows. A room kept only for item links isn't a project, and
/// neither is one left by a removed project, which stays until the relay confirms its close. While
/// the project list can't be read, which were removed can't be told, so every room counts.
pub fn hosted_rooms(app_dir: &std::path::Path, server: &str) -> Vec<String> {
    let same = |relay: &str| relay.trim_end_matches('/') == server.trim_end_matches('/');
    let listed = crate::store::Store::new(app_dir.to_path_buf()).load_projects();
    let known = |project: &str| match &listed {
        Ok(Some(projects)) => projects.iter().any(|p| p.id == project),
        _ => true,
    };
    let mut rooms: Vec<String> = std::fs::read_dir(app_dir.join("rooms"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_suffix(".json").is_some_and(known)
        })
        .filter_map(|e| serde_json::from_slice::<Value>(&std::fs::read(e.path()).ok()?).ok())
        .filter(|r| r["item_shares_only"] != true && same(r["relay"].as_str().unwrap_or("")))
        .filter_map(|r| r["room"].as_str().map(str::to_string))
        .filter(|id| {
            id.len() == 32
                && id
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
        .collect();
    rooms.sort();
    rooms.dedup();
    rooms
}

/// Which of the app's projects each of `rooms` is, by the id its agents are started under. Only
/// those on the app's list: while it can't be read, [`hosted_rooms`] keeps every room, but none
/// of them is matched to a project, so no agent's output goes to one.
pub(crate) fn project_ids(app_dir: &std::path::Path, rooms: &[String]) -> BTreeMap<String, String> {
    let projects = crate::store::Store::new(app_dir.to_path_buf()).load_projects();
    (projects.ok().flatten().unwrap_or_default().into_iter())
        .filter_map(|p| {
            let saved = std::fs::read(crate::room::path(app_dir, &p.id)).ok()?;
            let saved: Value = serde_json::from_slice(&saved).ok()?;
            let room = saved["room"]
                .as_str()
                .filter(|r| rooms.iter().any(|x| x == r))?;
            Some((room.to_string(), p.id))
        })
        .collect()
}

/// The folder of each room's project that is on this Mac, for the node to save its agents' commits
/// from.
fn folders(app_dir: &std::path::Path, ids: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    let projects = crate::store::Store::new(app_dir.to_path_buf()).load_projects();
    let projects = projects.ok().flatten().unwrap_or_default();
    (ids.iter())
        .filter_map(|(room, id)| {
            let p = projects.iter().find(|p| p.id == *id)?;
            (p.kitchen.host == "local").then(|| (room.clone(), p.folder.clone()))
        })
        .collect()
}

/// [`follow`] on a thread of its own, for a change in this Mac's rooms. The node keeps what it
/// was told in `follow.json`, but sends no output by it after a restart until it is told again;
/// one that isn't running is told once [`follow_each_node`] sees it start.
pub fn follow_later(app_dir: std::path::PathBuf) {
    // A test's rooms are in a temporary folder, but the node is the real one: a test only notes
    // that it would be told.
    #[cfg(test)]
    {
        TOLD.lock().unwrap_or_else(|e| e.into_inner()).push(app_dir);
    }
    #[cfg(not(test))]
    // one-shot: one node.follow, ended by the node's answer or its timeout.
    std::thread::spawn(move || {
        if let Err(e) = follow(&app_dir, &crate::store::home()) {
            if e != crate::node_local::NOT_RUNNING {
                crate::applog::write(&format!(
                    "the node wasn't told which projects to follow: {e}"
                ));
            }
        }
    });
}

/// How often the app looks for a node that started since it last told one what to follow.
const NODE_LOOK: std::time::Duration = std::time::Duration::from_secs(10);

/// Tell each node that starts on this Mac what to follow, for as long as the app runs. A node
/// sends no output until it is told in its own run, so one that restarted, was updated, or came
/// up after the app would otherwise wait for the next change in this Mac's rooms.
pub fn follow_each_node(app_dir: std::path::PathBuf) {
    // It goes on through a Stop: a stopped node sends nothing, whatever it follows, and its
    // connections are closed.
    // process-lifetime: a look at the node's socket every NODE_LOOK, and a node.follow when one is owed.
    std::thread::spawn(move || {
        let home = crate::store::home();
        let dir = crate::yoked::contract::dir(&home);
        let never = std::sync::atomic::AtomicBool::new(false);
        let owed = || OWED.load(std::sync::atomic::Ordering::SeqCst);
        tell_each_node(&dir, NODE_LOOK, &never, owed, || {
            follow(&app_dir, &home).is_ok()
        });
    });
}

/// Set while the last [`follow`] failed, so the node may be waiting to be told.
static OWED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Every `every` until `quit`, call `tell` for a node in `dir` that wasn't told yet: one whose
/// socket is new (each node binds its own), the first one seen, or any while `owed`. One `tell`
/// didn't reach is asked again at the next look.
pub(crate) fn tell_each_node(
    dir: &std::path::Path,
    every: std::time::Duration,
    quit: &std::sync::atomic::AtomicBool,
    owed: impl Fn() -> bool,
    mut tell: impl FnMut() -> bool,
) {
    let mut told = None;
    while !quit.load(std::sync::atomic::Ordering::SeqCst) {
        std::thread::sleep(every);
        let now = crate::node_local::socket_of(dir);
        if now.is_some() && (now != told || owed()) && tell() {
            told = now;
        }
    }
}

/// The app folders [`follow_later`] was called for, in tests.
#[cfg(test)]
static TOLD: std::sync::Mutex<Vec<std::path::PathBuf>> = std::sync::Mutex::new(Vec::new());

/// How often [`follow_later`] was called for `app_dir`, in tests.
#[cfg(test)]
pub fn told(app_dir: &std::path::Path) -> usize {
    let told = TOLD.lock().unwrap_or_else(|e| e.into_inner());
    told.iter().filter(|t| t.as_path() == app_dir).count()
}

/// Tell this Mac's node to follow the projects this Mac hosts on the server it is paired with,
/// so it receives their events. Nothing when it isn't paired. One at a time, so an older set
/// never arrives after a newer one. Only the installed app's own folder counts: a dev build, or a
/// copy with its own `YOKE_DATA_DIR`, shares the node, and its set would replace the app's.
pub fn follow(app_dir: &std::path::Path, home: &std::path::Path) -> Result<(), String> {
    follow_owing(app_dir, home, &OWED)
}

/// [`follow`], noting in `owed` whether the node is still to be told: a test passes its own, so
/// tests that run beside it don't change it.
pub(crate) fn follow_owing(
    app_dir: &std::path::Path,
    home: &std::path::Path,
    owed: &std::sync::atomic::AtomicBool,
) -> Result<(), String> {
    if app_dir != crate::store::installed_dir(home) {
        return Ok(());
    }
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let dir = crate::yoked::contract::dir(home);
    let Some(paired) = crate::yoked::pairing::Paired::unverified(&dir) else {
        owed.store(false, std::sync::atomic::Ordering::SeqCst);
        return Ok(());
    };
    let projects = hosted_rooms(app_dir, &paired.server);
    let ids = project_ids(app_dir, &projects);
    let told = crate::node_local::ask(
        &dir,
        "node.follow",
        json!({ "projects": projects, "project_ids": ids, "folders": folders(app_dir, &ids) }),
    )
    .map(|_| ());
    owed.store(told.is_err(), std::sync::atomic::Ordering::SeqCst);
    told
}

/// The person's Macs, as the server lists them; `this_node` marks this Mac's. Revoked ones are
/// left out, except this Mac's own while it still holds that pairing: it has to be unpaired here.
pub fn macs(base: &str, token: &str, this_node: Option<&str>) -> Result<Vec<Mac>, String> {
    let v = answer(
        request("GET", base, "/api/nodes", token)?.call(),
        UNREADABLE,
    )?;
    listed(&v, this_node)
}

/// The Macs in the server's answer to `GET /api/nodes`.
fn listed(v: &Value, this_node: Option<&str>) -> Result<Vec<Mac>, String> {
    let mut all: Vec<Mac> =
        serde_json::from_value(v["nodes"].clone()).map_err(|_| UNREADABLE.to_string())?;
    for m in &mut all {
        m.this_mac = Some(m.id.as_str()) == this_node;
    }
    all.retain(|m| m.revoked.is_none() || m.this_mac);
    Ok(all)
}

fn request(method: &str, base: &str, path: &str, token: &str) -> Result<ureq::Request, String> {
    if !base.starts_with("https://") && !base.starts_with("http://127.0.0.1:") {
        return Err(FAILED.into());
    }
    let url = format!("{}{path}", base.trim_end_matches('/'));
    Ok(ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(25))
        .redirects(0)
        .build()
        .request(method, &url)
        .set("Authorization", &format!("Bearer {token}")))
}

/// The server's answer, or fixed words for why there is none: `failed` for anything unnamed.
fn answer(r: Result<ureq::Response, ureq::Error>, failed: &str) -> Result<Value, String> {
    match r {
        Ok(r) => serde_json::from_reader(std::io::Read::take(r.into_reader(), 256 * 1024))
            .map_err(|_| failed.into()),
        Err(ureq::Error::Status(status, r)) => {
            let body = std::io::Read::take(r.into_reader(), 4096);
            let code = serde_json::from_reader::<_, Value>(body).ok();
            Err(refusal(
                status,
                code.as_ref().and_then(|v| v["error"].as_str()),
                failed,
            )
            .into())
        }
        Err(ureq::Error::Transport(_)) => Err(UNREACHABLE.into()),
    }
}

/// The words for a refusal with HTTP `status` and the server's error `code`.
fn refusal<'a>(status: u16, code: Option<&str>, failed: &'a str) -> &'a str {
    match (status, code) {
        (401, _) => SIGN_IN_AGAIN,
        (429, _) => TOO_MANY,
        (409, Some("key_revoked")) => KEY_REVOKED,
        (409, Some("too_many_nodes")) => TOO_MANY_MACS,
        (404, Some("no_node")) if failed == NOT_REVOKED => NOT_YOURS,
        (404 | 405, Some("not_found") | None) if failed != NOT_REVOKED => NOT_YET,
        _ => failed,
    }
}

const FAILED: &str = "Yoke couldn't pair this Mac. Try again.";
const UNREADABLE: &str = "Yoke couldn't read your list of Macs. Try again.";
const NOT_UNPAIRED: &str = "Yoke couldn't unpair this Mac. Try again.";
const NOT_REVOKED: &str = "Yoke couldn't remove that Mac. It is still paired. Try again.";
const NOT_YOURS: &str =
    "Yoke's server has no such Mac on your account, so nothing was removed. Read the list again.";
const USE_UNPAIR: &str = "That's this Mac. Use Unpair on its row instead.";
/// What Remove says when the account signed in now isn't the one the row was confirmed for.
pub const ACCOUNT_CHANGED: &str =
    "You're signed in to a different account than when you chose Remove, so nothing was removed.";
const NOT_CONFIRMED: &str = "Yoke couldn't confirm that Mac was removed. Check the list again.";
const NOT_TOLD: &str =
    "Yoke couldn't tell whether that Mac is this one, so nothing was removed. Try again.";
/// What the app says when the person's sign-in can't be had.
pub const SIGN_IN_FIRST: &str = "Sign up or log in to Yoke first, then try again.";
const UNREACHABLE: &str = "Yoke couldn't reach its server. Check your connection and try again.";
const SIGN_IN_AGAIN: &str =
    "Yoke's server didn't accept your sign-in. Sign out, log in again, then try again.";
const TOO_MANY: &str = "Too many tries. Wait a minute, then try again.";
const KEY_REVOKED: &str = "This Mac's node key was revoked. Unpair this Mac, then pair it again.";
const TOO_MANY_MACS: &str = "Your account has as many Macs paired as it can hold.";
const NOT_YET: &str = "Yoke's server doesn't pair Macs yet.";

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct StandIn {
        calls: Mutex<Vec<String>>,
        refuse_sign: bool,
    }

    impl Ends for StandIn {
        fn challenge(&self) -> Result<String, String> {
            self.calls.lock().unwrap().push("challenge".into());
            Ok("nonce-1".into())
        }
        fn sign(&self, user: &str, nonce: &str) -> Result<Value, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("sign {user} {nonce}"));
            if self.refuse_sign {
                return Err(crate::yoked::confirm::NOT_CONFIRMED.into());
            }
            Ok(json!({"key": "k", "sig": "s"}))
        }
        fn register(&self, signed: &Value, nonce: &str) -> Result<String, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("register {} {nonce}", signed["sig"]));
            Ok("n-0123456789abcdef".into())
        }
        fn saved(&self, user: &str, node: &str) -> Result<(), String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("saved {user} {node}"));
            Ok(())
        }
    }

    #[test]
    fn pairing_registers_only_what_the_node_signed_for_that_challenge() {
        let s = StandIn::default();
        assert_eq!(pair(&s, "user_a").unwrap(), "n-0123456789abcdef");
        assert_eq!(
            *s.calls.lock().unwrap(),
            [
                "challenge",
                "sign user_a nonce-1",
                "register \"s\" nonce-1",
                "saved user_a n-0123456789abcdef"
            ]
        );
        let refused = StandIn {
            refuse_sign: true,
            ..Default::default()
        };
        assert!(pair(&refused, "user_a").is_err());
        assert_eq!(
            refused.calls.lock().unwrap().len(),
            2,
            "nothing goes to the server unconfirmed"
        );
    }

    #[test]
    fn refusals_are_told_in_fixed_words_that_fit_what_was_asked() {
        assert_eq!(refusal(401, Some("unauthorized"), FAILED), SIGN_IN_AGAIN);
        assert_eq!(refusal(429, None, UNREADABLE), TOO_MANY);
        assert_eq!(refusal(409, Some("key_revoked"), FAILED), KEY_REVOKED);
        assert_eq!(refusal(409, Some("too_many_nodes"), FAILED), TOO_MANY_MACS);
        assert_eq!(refusal(404, Some("not_found"), UNREADABLE), NOT_YET);
        assert_eq!(
            refusal(405, None, FAILED),
            NOT_YET,
            "true for a pairing too"
        );
        assert_eq!(refusal(404, Some("no_node"), NOT_UNPAIRED), NOT_UNPAIRED);
        assert_eq!(
            refusal(500, Some("<script>"), UNREADABLE),
            UNREADABLE,
            "a list never says pair"
        );
        assert_eq!(refusal(403, Some("bad_signature"), FAILED), FAILED);
    }

    #[test]
    fn the_pairing_log_holds_no_key_or_signature() {
        let dir = tempfile::tempdir().unwrap();
        record(dir.path(), "paired", "user_a", "n-0123456789abcdef").unwrap();
        record(dir.path(), "unpaired", "user_a", "n-0123456789abcdef").unwrap();
        let text = std::fs::read_to_string(dir.path().join("node-pairing.jsonl")).unwrap();
        let lines: Vec<Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        for l in &lines {
            let keys: Vec<&String> = l.as_object().unwrap().keys().collect();
            assert_eq!(keys, ["action", "at", "node", "user"]);
        }
        assert_eq!(lines[1]["action"], "unpaired");
    }

    #[test]
    fn unpairing_names_only_a_node_id_and_never_a_plain_server() {
        let home = tempfile::tempdir().unwrap();
        for bad in ["../x", "n-xyz", "n-0123456789abcdef/x"] {
            assert_eq!(
                unpair("https://yoke.is", "t", home.path(), bad, "user_a").unwrap_err(),
                NOT_UNPAIRED
            );
        }
        assert!(request("GET", "http://yoke.is", "/api/nodes", "t").is_err());
        assert!(request("GET", "http://127.0.0.1:9", "/api/nodes", "t").is_ok());
    }

    /// A stand-in for the server answering one request per entry of `answers`, a status line and
    /// a body each, in order; the head of each request comes back on the channel.
    fn serve(answers: &[(&str, &str)]) -> (String, std::sync::mpsc::Receiver<String>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let responses: Vec<String> = answers
            .iter()
            .map(|(code, body)| format!(
                "HTTP/1.1 {code}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            ))
            .collect();
        let (tx, rx) = std::sync::mpsc::channel();
        // one-shot: answers its requests and ends.
        std::thread::spawn(move || {
            for response in responses {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut head = Vec::new();
                let mut chunk = [0; 4096];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0, "the client closed before finishing its request");
                    head.extend_from_slice(&chunk[..n]);
                }
                tx.send(String::from_utf8(head).unwrap()).unwrap();
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        (base, rx)
    }

    const OTHER: &str = "n-00000000000000aa";
    const THIS_KEY: &str = "key-of-this-mac";
    /// The account's list: the other Mac, and this one under an id no pairing of its names.
    const LISTED: &str = r#"{"nodes":[{"id":"n-00000000000000aa","key":"key-of-the-air","name":"Air"},{"id":"n-00000000000000bb","key":"key-of-this-mac","name":"Studio"}]}"#;
    const REVOKED_OK: &str = r#"{"node":{"id":"n-00000000000000aa","name":"Air","revoked":{"at":5,"reason":"revoked"}}}"#;
    const STILL: &str = "Yoke couldn't remove that Mac. It is still paired. Try again.";

    #[test]
    fn removing_another_mac_revokes_it_with_the_persons_sign_in() {
        let (base, got) = serve(&[("200 OK", LISTED), ("200 OK", REVOKED_OK)]);
        revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap();
        let list = got.recv().unwrap();
        assert!(list.starts_with("GET /api/nodes HTTP/1.1\r\n"), "{list}");
        let head = got.recv().unwrap();
        assert!(
            head.starts_with("DELETE /api/nodes/n-00000000000000aa HTTP/1.1\r\n"),
            "{head}"
        );
        for h in [list, head] {
            assert!(
                h.to_ascii_lowercase()
                    .contains("authorization: bearer tok-1\r\n"),
                "{h}"
            );
        }
    }

    #[test]
    fn the_server_refuses_a_node_another_account_paired_and_the_app_says_so() {
        let not_yours = "Yoke's server has no such Mac on your account, so nothing was removed. Read the list again.";
        // The server's hub is the signed-in account's: another account's node isn't in it...
        let (base, got) = serve(&[("200 OK", r#"{"nodes":[]}"#)]);
        assert_eq!(
            revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap_err(),
            not_yours
        );
        assert!(got.recv().unwrap().starts_with("GET "));
        // ...and nor can it be revoked there, should the list have named it a moment before.
        let (base, _got) = serve(&[
            ("200 OK", LISTED),
            ("404 Not Found", r#"{"error":"no_node"}"#),
        ]);
        assert_eq!(
            revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap_err(),
            not_yours
        );
    }

    #[test]
    fn a_failed_revoke_says_the_mac_is_still_paired_and_an_unconfirmed_one_says_so() {
        let (base, _got) = serve(&[
            ("200 OK", LISTED),
            ("500 Internal Server Error", r#"{"error":"boom"}"#),
        ]);
        assert_eq!(revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap_err(), STILL);
        // A server without the route doesn't say it can't pair.
        let (base, _got) = serve(&[
            ("200 OK", LISTED),
            ("404 Not Found", r#"{"error":"not_found"}"#),
        ]);
        assert_eq!(revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap_err(), STILL);
        // A list that can't be read removes nothing.
        let (base, _got) = serve(&[("500 Internal Server Error", "")]);
        assert_eq!(revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap_err(), STILL);
        // The delete went through but its answer doesn't say this node is revoked.
        let unconfirmed = "Yoke couldn't confirm that Mac was removed. Check the list again.";
        for answer in [
            "not json",
            r#"{"node":{"id":"n-00000000000000aa"}}"#,
            r#"{"node":{"id":"n-00000000000000cc","revoked":{"at":5,"reason":"revoked"}}}"#,
        ] {
            let (base, _got) = serve(&[("200 OK", LISTED), ("200 OK", answer)]);
            assert_eq!(
                revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap_err(),
                unconfirmed,
                "{answer}"
            );
        }
    }

    #[test]
    fn this_macs_own_node_is_known_by_its_key_and_never_removed() {
        let unpair = "That's this Mac. Use Unpair on its row instead.";
        // Listed under an id no pairing on this Mac names (one that failed to save): its key says.
        let (base, got) = serve(&[("200 OK", LISTED)]);
        assert_eq!(
            revoke(&base, "tok-1", "n-00000000000000bb", THIS_KEY).unwrap_err(),
            unpair
        );
        got.recv().unwrap();
        assert!(got.try_recv().is_err(), "no DELETE was sent");
        // A row whose key the server doesn't give can't be told apart from this Mac.
        let (base, _got) = serve(&[(
            "200 OK",
            r#"{"nodes":[{"id":"n-00000000000000aa","name":"Air"}]}"#,
        )]);
        assert_eq!(
            revoke(&base, "tok-1", OTHER, THIS_KEY).unwrap_err(),
            "Yoke couldn't tell whether that Mac is this one, so nothing was removed. Try again."
        );
        // Nothing listens there: a bad id is refused before any request.
        for bad in ["../x", "n-xyz", "n-00000000000000aa/x", ""] {
            assert_eq!(
                revoke("http://127.0.0.1:9", "t", bad, THIS_KEY).unwrap_err(),
                STILL
            );
        }
        assert!(revoke("http://yoke.is", "t", OTHER, THIS_KEY).is_err());
    }

    #[test]
    fn the_list_leaves_out_other_revoked_macs_and_marks_this_one() {
        let v = json!({"nodes": [
            {"id": "n-1", "key": "k", "machine": "m", "name": "Studio", "paired": 2, "online": true, "seen": 5},
            {"id": "n-3", "key": "k", "machine": "m2", "name": "Air", "paired": 2, "online": false, "seen": null},
            {"id": "n-2", "key": "k", "machine": "m", "name": "Old", "paired": 1, "online": false, "seen": null, "revoked": {"at": 3, "reason": "replaced"}},
        ], "ping_ms": 15000});
        let macs = listed(&v, Some("n-3")).unwrap();
        let seen: Vec<(&str, bool, bool)> = macs
            .iter()
            .map(|m| (m.name.as_str(), m.online, m.this_mac))
            .collect();
        assert_eq!(seen, [("Studio", true, false), ("Air", false, true)]);
        // This Mac still holds the pairing the server revoked: listed, so it can be unpaired.
        let half = listed(&v, Some("n-2")).unwrap();
        let old = half.iter().find(|m| m.name == "Old").unwrap();
        assert!(old.this_mac && old.revoked.is_some());
        assert_eq!(half.len(), 3);
        assert!(listed(&json!({"error": "x"}), None).is_err());
    }

    #[test]
    fn each_new_node_is_told_what_to_follow_and_one_not_reached_is_told_again() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::{Duration, Instant};
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().to_path_buf();
        let socket = dir.join(crate::yoked::contract::CALL_SOCKET);
        // As each node does: a socket of its own, renamed over the last one.
        let start_node = |n: u32| {
            let fresh = dir.join(format!("call.new{n}"));
            let l = std::os::unix::net::UnixListener::bind(&fresh).unwrap();
            std::fs::rename(&fresh, &socket).unwrap();
            l
        };
        let _first = start_node(0);
        // Every tell, and those that reached the node.
        let (tried, told) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (reach, owed, quit) = (
            Arc::new(AtomicBool::new(true)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let (tr, t, r, o, q, at) = (
            tried.clone(),
            told.clone(),
            reach.clone(),
            owed.clone(),
            quit.clone(),
            dir.clone(),
        );
        // one-shot: ends when the test sets quit.
        let watch = std::thread::spawn(move || {
            let owed = || o.load(Ordering::SeqCst);
            super::tell_each_node(&at, Duration::from_millis(10), &q, owed, || {
                tr.fetch_add(1, Ordering::SeqCst);
                let reached = r.load(Ordering::SeqCst);
                if reached {
                    t.fetch_add(1, Ordering::SeqCst);
                }
                reached
            })
        });
        let reaches = |count: &AtomicUsize, n: usize, what: &str| {
            let until = Instant::now() + Duration::from_secs(10);
            while count.load(Ordering::SeqCst) < n {
                assert!(Instant::now() < until, "{what}");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        // Told, to stay so: some looks without a change ask nothing more.
        let stays = |what: &str| {
            let had = tried.load(Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(100));
            assert_eq!(tried.load(Ordering::SeqCst), had, "{what}");
        };
        reaches(
            &told,
            1,
            "the node the app opened with, in case its first tell was lost",
        );
        stays("the node the app opened with, once told");
        let _second = start_node(1);
        reaches(&told, 2, "a node that started since");
        stays("a node that started since, once told");
        reach.store(false, Ordering::SeqCst);
        let _third = start_node(2);
        let n = tried.load(Ordering::SeqCst);
        reaches(&tried, n + 2, "one not reached is asked again");
        reach.store(true, Ordering::SeqCst);
        reaches(&told, 3, "until it is reached");
        stays("and once it was, no more");
        // A tell that failed elsewhere is owed to the same node.
        owed.store(true, Ordering::SeqCst);
        reaches(&told, 4, "a node owed a tell");
        owed.store(false, Ordering::SeqCst);
        quit.store(true, Ordering::SeqCst);
        watch.join().unwrap();
    }

    #[test]
    fn a_node_follows_the_projects_this_mac_hosts_on_its_server_only() {
        let d = tempfile::tempdir().unwrap();
        let rooms = d.path().join("rooms");
        std::fs::create_dir_all(&rooms).unwrap();
        let (a, b, c, e) = (
            "a".repeat(32),
            "b".repeat(32),
            "c".repeat(32),
            "e".repeat(32),
        );
        let save = |name: &str, v: Value| {
            std::fs::write(rooms.join(format!("{name}.json")), v.to_string()).unwrap()
        };
        save(
            "p1",
            json!({"project": "p1", "relay": "https://yoke.is", "room": a}),
        );
        save(
            "p2",
            json!({"project": "p2", "relay": "https://yoke.is/", "room": b}),
        );
        // On another server, kept only for links, or not a room id: none is followed.
        save(
            "p3",
            json!({"project": "p3", "relay": "https://relay-staging.yoke.is", "room": c}),
        );
        save(
            "p4",
            json!({"project": "p4", "relay": "https://yoke.is", "room": e, "item_shares_only": true}),
        );
        save(
            "p5",
            json!({"project": "p5", "relay": "https://yoke.is", "room": "../x"}),
        );
        std::fs::write(rooms.join("p6.json"), "not json").unwrap();
        assert_eq!(hosted_rooms(d.path(), "https://yoke.is"), vec![a, b]);
        assert_eq!(
            hosted_rooms(d.path(), "https://relay-staging.yoke.is"),
            vec![c]
        );
        assert!(hosted_rooms(&d.path().join("none"), "https://yoke.is").is_empty());
    }

    #[test]
    fn a_removed_projects_leftover_room_isnt_followed_but_a_bad_project_list_drops_none() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("rooms")).unwrap();
        let (kept, gone) = ("a".repeat(32), "b".repeat(32));
        for (project, room) in [("KEEP", &kept), ("GONE", &gone)] {
            std::fs::write(
                d.path().join("rooms").join(format!("{project}.json")),
                json!({"project": project, "relay": "https://yoke.is", "room": room}).to_string(),
            )
            .unwrap();
        }
        let followed = || hosted_rooms(d.path(), "https://yoke.is");
        let list = d.path().join("projects.json");
        std::fs::write(
            &list,
            r#"{"projects": [{"id": "KEEP", "name": "Keep", "folder": "/keep",
                "kitchen": {"host": "local", "name": "k"}}]}"#,
        )
        .unwrap();
        assert_eq!(followed(), vec![kept.clone()]);
        std::fs::write(&list, r#"{"projects": []}"#).unwrap();
        assert!(followed().is_empty());
        // Which projects were removed can't be told, so none is dropped.
        std::fs::write(&list, "{ torn").unwrap();
        assert_eq!(followed(), vec![kept.clone(), gone.clone()]);
        std::fs::remove_file(&list).unwrap();
        assert_eq!(followed(), vec![kept, gone]);
    }

    #[test]
    fn the_node_is_told_the_folders_of_projects_on_this_mac_only() {
        let d = tempfile::tempdir().unwrap();
        let (here, there, gone) = ("a".repeat(32), "b".repeat(32), "c".repeat(32));
        std::fs::write(
            d.path().join("projects.json"),
            r#"{"projects": [
                {"id": "HERE", "name": "Here", "folder": "/here",
                 "kitchen": {"host": "local", "name": "k"}},
                {"id": "THERE", "name": "There", "folder": "/there",
                 "kitchen": {"host": "other-mac", "name": "k"}}]}"#,
        )
        .unwrap();
        let ids = [(&here, "HERE"), (&there, "THERE"), (&gone, "GONE")];
        let ids = ids.map(|(room, id)| (room.clone(), id.to_string())).into();
        let told: Vec<_> = folders(d.path(), &ids).into_iter().collect();
        assert_eq!(told, [(here, "/here".to_string())]);
    }
}
