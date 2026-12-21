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
        Event::Posted { at, text, .. } => Some(json!({"at":at,"name":"Concierge","body":text})),
        Event::Bot { at, text, from, .. } => Some(json!({"at":at,"name":from,"body":text})),
        _ => None,
    }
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
            "tasks" => Ok(json!(beads::list(b, &p)?)),
            "memory" => Ok(json!(beads::memories(b, &p)?)),
            "chat" => {
                let mut chat: Vec<_> = self
                    .threads
                    .history(id)?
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
        "Only allow this if your browser shows {code}.\n\nAnyone using this browser profile can view all projects hosted on this Mac, sync tasks, and read and send Plow messages. Use Forget browser in local web to disconnect."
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
