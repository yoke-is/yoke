//! Opt-in local views of the running host. No relay, shell or generic IPC
//! proxy. This Mac never gives its installation key to the browser.
mod trust;
use crate::{
    beads, bots,
    bridge::{BridgeError, KitchenBridge, Result},
    chat::{Event, Threads},
    guest::Guest,
    host_work_paused,
    stop::{self, Halt, Stop},
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io::{Read, Write},
    os::unix::fs::OpenOptionsExt,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use tiny_http::{Header, Method, Request, Response, Server};
use trust::Browsers;
const ADDR: &str = "127.0.0.1:1421";
const DENIED: &str = "Connect this browser to Yoke.";
static ACTIVE: AtomicBool = AtomicBool::new(false);
static LISTENER: OnceLock<Arc<Listener>> = OnceLock::new();
static PAIR: Mutex<Option<(Instant, String)>> = Mutex::new(None);
const ENABLED: &str = "local-web.enabled";

fn random_key() -> Result<String> {
    let mut bytes = [0; 32];
    getrandom::getrandom(&mut bytes).map_err(|_| unavailable())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

// Only a short-lived single-use code goes through macOS open and the URL fragment.
fn redeem(pair: &mut Option<(Instant, String)>, key: &str) -> bool {
    if pair
        .as_ref()
        .is_some_and(|(time, code)| time.elapsed() < Duration::from_secs(60) && code == key)
    {
        *pair = None;
        return true;
    }
    false
}

fn unavailable() -> BridgeError {
    BridgeError::Refused(
        "Local web is unavailable. Resume Yoke and check that port 1421 is free.".into(),
    )
}

pub(crate) fn open(plow: bool) -> Result<()> {
    let listener = LISTENER.get().ok_or_else(unavailable)?;
    let file = listener.host.b.store().dir().join(ENABLED);
    if !file.try_exists()? {
        let secret = random_key()?;
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&file)?
            .write_all(secret.as_bytes())?;
    }
    if !ACTIVE.load(Ordering::Acquire) {
        listener.resume();
    }
    if !listener.host.active() || !ACTIVE.load(Ordering::Acquire) {
        return Err(unavailable());
    }
    let token = random_key()?;
    *PAIR.lock().unwrap() = Some((Instant::now(), token.clone()));
    let path = if plow { "plow" } else { "" };
    crate::links::open(&format!("http://{ADDR}/{path}#{token}"))
}

struct Host {
    app: tauri::AppHandle,
    b: Arc<KitchenBridge>,
    guest: Arc<Guest>,
    threads: Arc<Threads>,
    stop: Arc<Stop>,
}
fn message(event: Event) -> Option<Value> {
    match event {
        Event::Sent { at, text, .. } => Some(json!({"at":at,"name":"You","body":text})),
        Event::Reply { at, text, from, .. } => {
            Some(json!({"at":at,"name":from.as_deref().unwrap_or("Concierge"),"body":text}))
        }
        Event::Posted { file, .. } if crate::chat::is_unconfirmed_file(&file) => None,
        Event::Posted {
            at,
            text,
            by_concierge,
            ..
        } => {
            let by = crate::chat::channel_post::author(at, by_concierge, &text, "Concierge");
            Some(json!({"at":at,"name":by.unwrap_or("Yoke"),"body":text}))
        }
        Event::Bot { at, text, from, .. } => Some(json!({"at":at,"name":from,"body":text})),
        _ => None,
    }
}

/// The thread without the messages the host deleted, nor their answers, as the app's window shows
/// it (`turns` in `src/thread.ts`). A message to several agents goes only once every send of it is
/// deleted. A delete read from a moved project's server is recorded here the same way.
pub(crate) fn undeleted(events: Vec<Event>) -> Vec<Event> {
    let deleted: HashSet<String> = (events.iter())
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            } => Some(id.clone()),
            _ => None,
        })
        .collect();
    if deleted.is_empty() {
        return events;
    }
    let kept_groups: HashSet<String> = (events.iter())
        .filter_map(|e| match e {
            Event::Sent {
                id,
                group_id: Some(g),
                ..
            } if !deleted.contains(id) => Some(g.clone()),
            _ => None,
        })
        .collect();
    let gone: HashSet<String> = (events.iter())
        .filter_map(|e| match e {
            Event::Sent { id, group_id, .. } if deleted.contains(id) => {
                let kept = group_id.as_ref().is_some_and(|g| kept_groups.contains(g));
                (!kept).then(|| id.clone())
            }
            Event::Bot { id, .. } if deleted.contains(id) => Some(id.clone()),
            _ => None,
        })
        .collect();
    let ids: HashSet<&str> = deleted.iter().map(String::as_str).collect();
    (events.into_iter())
        .filter(|e| match e {
            Event::Reply { id, file, text, .. } => {
                !gone.contains(id) && !crate::project_chat::reply_gone(id, file, text, &ids)
            }
            Event::Posted { id, text, .. } => !crate::project_chat::post_gone(id, text, &ids),
            Event::Sent { id, .. } | Event::Bot { id, .. } => !gone.contains(id),
            _ => true,
        })
        .collect()
}

impl Host {
    fn active(&self) -> bool {
        !host_work_paused(&self.stop, &self.guest) && self.b.store().dir().join(ENABLED).is_file()
    }
    fn api(&self, a: Value) -> Result<Value> {
        let b = &self.b;
        let store = b.store();
        if !self.active() {
            return Err(unavailable());
        }
        let cmd = a["op"].as_str().ok_or_else(unavailable)?;
        if cmd == "projects" {
            let plans = store.storage_plans()?;
            let projects = store.load_projects()?.unwrap_or_default();
            return Ok(Value::Array(projects.into_iter().filter(|p| self.guest.hosts(&p.id)).map(|p|json!({
                "id":p.id,"name":p.name,"storage":plans.get(&p.id).copied().unwrap_or_default()
            })).collect()));
        }
        if cmd == "plow" {
            return Ok(json!(bots::chat_list(b)?));
        }
        if cmd == "messages" || cmd == "send" {
            let chat = a["chat"].as_str().ok_or_else(unavailable)?;
            let body = if cmd == "send" {
                Some(a["text"].as_str().ok_or_else(unavailable)?)
            } else {
                None
            };
            return bots::web_chat(b, chat, body, || self.active());
        }
        let id = a["id"].as_str().ok_or_else(unavailable)?;
        if !self.guest.hosts(id) {
            return Err(unavailable());
        }
        let p = store.get_project(id)?;
        match cmd {
            "tasks" => Ok(crate::ideas::board_list(b, &p, None)?),
            "memory" => Ok(json!(beads::memories(b, &p)?)),
            "chat" => {
                let mut chat: Vec<_> = undeleted(self.threads.history(id)?)
                    .into_iter()
                    .rev()
                    .filter_map(message)
                    .take(200)
                    .collect();
                chat.reverse();
                Ok(Value::Array(chat))
            }
            "sync" => {
                let tracker =
                    serde_json::from_value(a["tracker"].clone()).map_err(|_| unavailable())?;
                Ok(json!(beads::sync_project(b, id, tracker)?.issues))
            }
            _ => Err(unavailable()),
        }
    }
}

fn reply(req: Request, status: u16, mime: &str, data: &str) {
    let mut response = Response::from_data(data.as_bytes()).with_status_code(status);
    for (name,value) in [
        ("Content-Type",mime),("Cache-Control","no-store"),("Referrer-Policy","no-referrer"),
        ("X-Content-Type-Options","nosniff"),("Cross-Origin-Resource-Policy","same-origin"),
        ("Content-Security-Policy","default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    ] {response.add_header(Header::from_bytes(name.as_bytes(),value.as_bytes()).unwrap());}
    let _ = req.respond(response);
}

fn header<'a>(req: &'a Request, name: &'static str) -> Option<&'a str> {
    let mut found = req.headers().iter().filter(|h| h.field.equiv(name));
    let value = found.next()?.value.as_str();
    found.next().is_none().then_some(value)
}
fn allowed(host: &str, origin: &str) -> bool {
    host == ADDR && origin == format!("http://{ADDR}")
}

fn connect(host: &Host, browsers: &mut Browsers, browser: &str, req: Request) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    let Ok(random) = random_key() else {
        return reply(req, 503, "text/plain", "Try again.");
    };
    let code = &random[..6].to_uppercase();
    let Some(answer) = browsers.request(browser) else {
        return reply(
            req,
            409,
            "text/plain",
            "Finish the pending approval in Yoke first.",
        );
    };
    reply(
        req,
        200,
        "application/json",
        &json!({"code":code}).to_string(),
    );
    host.app.dialog().message(format!(
        "Only allow this if your browser shows {code}.\n\nAnyone using this browser profile can view all projects kept on this Mac, sync tasks, and read and send Plow messages. Use Forget browser in local web to disconnect."
    )).title("Remember this browser?").buttons(MessageDialogButtons::OkCancelCustom("Allow".into(),"Cancel".into()))
        .show(move |yes| {let _=answer.set(yes);});
}

fn handle(host: &Host, mut req: Request, browsers: &mut Browsers) {
    let addr = header(&req, "Host").unwrap_or("");
    if !matches!(addr, ADDR | "localhost:1421") {
        return reply(req, 403, "text/plain", DENIED);
    }
    if req.method() == &Method::Get {
        // localhost and 127.0.0.1 have separate browser storage. Never
        // redirect a POST or build a redirect from an arbitrary Host header.
        if addr == "localhost:1421" && matches!(req.url(), "/" | "/plow" | "/plow/") {
            let dest = format!("http://{ADDR}{}", req.url());
            let _ = req.respond(
                Response::empty(302)
                    .with_header(Header::from_bytes(b"Location", dest.as_bytes()).unwrap()),
            );
            return;
        }
        let (mime, body) = match req.url() {
            "/" | "/plow" | "/plow/" => (
                "text/html; charset=utf-8",
                include_str!("../local-web/index.html"),
            ),
            "/logo.svg" => (
                "image/svg+xml",
                include_str!("../../src/assets/yoke-lockup-line.svg"),
            ),
            "/app.js" => (
                "text/javascript; charset=utf-8",
                include_str!("../local-web/app.js"),
            ),
            "/style.css" => (
                "text/css; charset=utf-8",
                include_str!("../local-web/style.css"),
            ),
            _ => return reply(req, 404, "text/plain", "Missing"),
        };
        return reply(req, 200, mime, body);
    }
    let origin = header(&req, "Origin").unwrap_or("");
    let browser = header(&req, "X-Yoke-Browser").unwrap_or("").to_owned();
    if req.method() != &Method::Post
        || !allowed(addr, origin)
        || !host.active()
        || header(&req, "Content-Type") != Some("application/json")
        || !matches!(req.body_length(), Some(1..=65536))
        || !Browsers::valid(&browser)
    {
        return reply(req, 403, "text/plain", DENIED);
    }
    match req.url() {
        "/wrapping-key" => {
            return reply(
                req,
                200,
                "application/json",
                &json!({"key":browsers.wrapping_key(&browser)}).to_string(),
            )
        }
        "/pair" => {
            let code = header(&req, "X-Yoke-Local").unwrap_or("");
            if !redeem(&mut PAIR.lock().unwrap(), code) {
                return reply(req, 403, "text/plain", DENIED);
            }
            return saved(req, browsers.remember(&browser));
        }
        "/request" => return connect(host, browsers, &browser, req),
        "/approval" => {
            return match browsers.approved(&browser) {
                Ok(value) => reply(
                    req,
                    200,
                    "application/json",
                    &json!({"approved":value}).to_string(),
                ),
                Err(_) => reply(req, 503, "text/plain", "Could not save browser access."),
            }
        }
        "/challenge" => {
            return match browsers.challenge(&browser) {
                Some(nonce) => reply(
                    req,
                    200,
                    "application/json",
                    &json!({"nonce":nonce}).to_string(),
                ),
                None => reply(req, 403, "text/plain", DENIED),
            }
        }
        "/api" => {}
        _ => return reply(req, 404, "text/plain", "Missing"),
    }
    let mut body = vec![];
    if req.as_reader().take(65537).read_to_end(&mut body).is_err() || body.len() > 65536 {
        return reply(req, 400, "text/plain", "Invalid request");
    }
    if !browsers.verify(
        &browser,
        header(&req, "X-Yoke-Nonce").unwrap_or(""),
        header(&req, "X-Yoke-Proof").unwrap_or(""),
        &body,
    ) {
        return reply(req, 403, "text/plain", DENIED);
    }
    let Ok(input) = serde_json::from_slice::<Value>(&body) else {
        return reply(req, 400, "text/plain", "Invalid request");
    };
    if input["op"] == "forget" {
        return saved(req, browsers.forget(&browser));
    }
    match host.api(input) {
        Ok(data) => reply(req, 200, "application/json", &data.to_string()),
        Err(BridgeError::Refused(m))
            if m.starts_with("GitHub sync") || m.starts_with("Check delivery") =>
        {
            reply(req, 409, "text/plain", &m)
        }
        Err(_) => reply(
            req,
            409,
            "text/plain",
            "Couldn’t complete this request. Check your connection and project settings in Yoke.",
        ),
    }
}

fn saved(req: Request, result: Result<()>) {
    match result {
        Ok(()) => reply(req, 200, "application/json", "{}"),
        Err(_) => reply(req, 503, "text/plain", "Could not save browser access."),
    }
}

pub(crate) fn start(
    app: tauri::AppHandle,
    b: Arc<KitchenBridge>,
    guest: Arc<Guest>,
    threads: Arc<Threads>,
    stop: Arc<Stop>,
) {
    let piece = Arc::new(Listener {
        host: Arc::new(Host {
            app,
            b,
            guest,
            threads,
            stop: stop.clone(),
        }),
        generation: Default::default(),
        loops: Default::default(),
    });
    if LISTENER.set(piece.clone()).is_err() {
        return;
    }
    stop.govern(piece.clone());
    piece.resume();
}

struct Listener {
    host: Arc<Host>,
    generation: Arc<AtomicU64>,
    loops: Mutex<Vec<std::thread::JoinHandle<()>>>,
}
impl Halt for Listener {
    fn halt(&self) {
        *PAIR.lock().unwrap() = None;
        self.generation.fetch_add(1, Ordering::AcqRel);
        ACTIVE.store(false, Ordering::Release);
    }
    fn settle(&self) {
        stop::wait_ended(&self.loops, stop::SETTLE_LIMIT);
    }
    fn resume(&self) {
        let host = self.host.clone();
        let clock = self.generation.clone();
        let ticket = clock.load(Ordering::Acquire);
        if !host.active() {
            return;
        }
        let Ok(s) = std::fs::read_to_string(host.b.store().dir().join(ENABLED)) else {
            return;
        };
        let key = s.trim().to_owned();
        if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
            return;
        }
        let Ok(server) = Server::http(ADDR) else {
            return;
        };
        ACTIVE.store(true, Ordering::Release);
        stop::keep(
            &self.loops,
            stop::spawn("local-web", move || {
                let mut browsers = Browsers::new(host.b.store().dir(), &key);
                while ticket == clock.load(Ordering::Acquire) && host.active() {
                    match server.recv_timeout(std::time::Duration::from_millis(250)) {
                        Ok(Some(req)) if ticket == clock.load(Ordering::Acquire) => {
                            handle(&host, req, &mut browsers)
                        }
                        Ok(None) => continue,
                        _ => break,
                    }
                }
                ACTIVE.store(false, Ordering::Release);
            }),
        );
    }
}

#[test]
fn only_canonical_loopback_origin_can_request_pairing() {
    assert!(allowed(ADDR, "http://127.0.0.1:1421"));
    assert!(!allowed("other:1421", "http://other:1421"));
    assert!(!allowed(ADDR, "https://other"));
    assert!(!allowed(ADDR, "http://localhost:1421"));
    assert!(!allowed(ADDR, "http://127.0.0.1:1420"));
}

#[test]
fn browser_launch_codes_expire_and_work_once() {
    let mut pair = Some((Instant::now(), "example".into()));
    assert!(!redeem(&mut pair, "different"));
    assert!(redeem(&mut pair, "example"));
    assert!(!redeem(&mut pair, "example"));
    let mut expired = Some((Instant::now() - Duration::from_secs(62), "example".into()));
    assert!(!redeem(&mut expired, "example"));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::Author;

    fn sent(id: &str, text: &str, group: Option<&str>) -> Event {
        Event::Sent {
            id: id.into(),
            at: 1,
            text: text.into(),
            to: "p1".into(),
            label: String::new(),
            cook: None,
            context: None,
            author: Author::default(),
            ticket: None,
            group_id: group.map(str::to_string),
            unwatched: false,
        }
    }
    fn reply(id: &str, text: &str) -> Event {
        Event::Reply {
            id: id.into(),
            at: 2,
            file: "r.md".into(),
            seq: None,
            is_final: true,
            text: text.into(),
            from: None,
        }
    }
    fn gone(id: &str) -> Event {
        Event::Cancelled {
            id: id.into(),
            at: 3,
            deleted: true,
        }
    }
    fn bodies(events: Vec<Event>) -> Vec<String> {
        let shown = undeleted(events).into_iter().filter_map(message);
        shown
            .map(|m| m["body"].as_str().unwrap().to_string())
            .collect()
    }

    #[test]
    fn the_page_leaves_out_a_deleted_message_and_its_answers() {
        let thread = vec![
            sent("m1", "Keep this", None),
            reply("m1", "On it"),
            sent("m2", "Delete this", None),
            reply("m2", "Starting"),
            gone("m2"),
        ];
        assert_eq!(bodies(thread), ["Keep this", "On it"]);
    }

    #[test]
    fn the_page_leaves_out_what_was_deleted_on_the_projects_server_and_its_edit() {
        let post = |id: &str, text: &str| Event::Posted {
            id: id.into(),
            at: 2,
            file: format!("{id}.md"),
            text: text.into(),
            by_concierge: true,
            answers: None,
        };
        let mut edit = reply("m1", "the secret\n\n<!-- yoke:reviews r.md -->");
        if let Event::Reply { file, .. } = &mut edit {
            *file = "r2.md".into();
        }
        let events = vec![
            sent("m1", "ask", None),
            reply("m1", "a secret"),
            edit,
            gone("m1/r.md"),
            post("p", "a key"),
            post("e", "the key\n\nReply check for msg-p."),
            gone("p"),
        ];
        assert_eq!(bodies(events), ["ask"]);
    }

    #[test]
    fn a_cancel_that_kept_the_message_still_shows_it() {
        let cancelled = Event::Cancelled {
            id: "m1".into(),
            at: 3,
            deleted: false,
        };
        assert_eq!(
            bodies(vec![sent("m1", "Stop that", None), cancelled]),
            ["Stop that"]
        );
    }

    #[test]
    fn a_message_to_several_agents_goes_only_once_every_send_is_deleted() {
        let partway = vec![
            sent("a", "To both", Some("g")),
            sent("b", "To both", Some("g")),
            gone("a"),
        ];
        assert_eq!(bodies(partway), ["To both", "To both"]);
        let whole = vec![
            sent("a", "To both", Some("g")),
            sent("b", "To both", Some("g")),
            gone("a"),
            gone("b"),
        ];
        assert!(bodies(whole).is_empty());
    }

    #[test]
    fn a_message_deleted_on_a_moved_projects_server_is_left_out_too() {
        // Read from the server, a member's message is under its server id; its delete names it.
        let posted = Event::Posted {
            id: "c1".into(),
            at: 1,
            file: "c1.md".into(),
            text: "Concierge note".into(),
            by_concierge: true,
            answers: None,
        };
        let theirs = format!("{}abc", crate::project_chat::FROM_SERVER);
        let thread = vec![
            sent(&theirs, "From Sam", None),
            posted,
            gone(&theirs),
            gone("c1"),
        ];
        assert!(bodies(thread).is_empty());
    }

    #[test]
    fn the_page_names_the_agent_that_signed_a_post_and_yoke_on_its_own_notes() {
        let now = crate::chat::now_ms();
        let name = |at: u64, by_concierge: bool, text: &str| {
            let post = json!({"type": "posted", "id": "p", "at": at, "file": "p.md", "text": text, "by_concierge": by_concierge});
            message(serde_json::from_value(post).unwrap()).unwrap()["name"].take()
        };
        assert_eq!(name(now, true, "**birch:**\n\nMerged."), "birch");
        assert_eq!(name(now, true, "Merged."), "Concierge");
        assert_eq!(name(now, false, "Held: waiting."), "Yoke");
        assert_eq!(name(1, false, "Merged."), "Concierge");
    }

    #[test]
    fn the_page_leaves_out_yokes_note_that_a_message_may_not_have_arrived() {
        let posted = |id: &str, file: String, text: &str| Event::Posted {
            id: id.into(),
            at: 2,
            file,
            text: text.into(),
            by_concierge: false,
            answers: None,
        };
        let note = crate::chat::unconfirmed_note("AD");
        let thread = vec![
            sent("m1", "Fix the login page", None),
            posted("n1", crate::chat::unconfirmed_file("m1"), &note),
            posted("c1", "c1.md".into(), "Backup done"),
        ];
        assert_eq!(bodies(thread), ["Fix the login page", "Backup done"]);
    }
}
