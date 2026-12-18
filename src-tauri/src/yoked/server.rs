//! What `yoked` does with a request, whichever connection it came on: the local socket and
//! `yoked call` both hand requests here, so the two give the same answer.

use super::contract::{self, Attach, Attached, Connect, Connected, Message};
use super::done::{Done, Entry, State};
use super::kitchen::Kitchen;
use super::log::{now_secs, Log};
use super::watch;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Requests that change something: each runs once by id.
const EFFECTS: &[&str] = &["stop", "resume"];
/// Everything else this node takes.
const OTHERS: &[&str] = &["connect", "attach", "ack", "node.status"];
/// What a stopped node still takes.
const WHILE_STOPPED: &[&str] = &["stop", "resume", "connect", "attach", "ack", "node.status"];
pub const STOPPED: &str = "Everything is stopped on this Mac. Resume to send again.";

pub struct Server {
    yoke: PathBuf,
    dir: PathBuf,
    log: Log,
    done: Done,
    stopped: bool,
    /// Files already in the log and not yet settled.
    seen: HashSet<String>,
    acked: u64,
    started: Instant,
    status: Option<Value>,
    kitchen_version: Option<String>,
}

/// What a request needs.
#[derive(Debug, PartialEq)]
pub enum Step {
    /// This response, now.
    Reply(Message),
    /// This response, then the events after `from`, then every new one.
    Attach { response: Message, from: u64 },
    /// A request with an effect, taken and saved as running: run it without the server held,
    /// then [`Server::finish`] it.
    Run { id: String, method: String },
}

fn response(e: &Entry) -> Message {
    let mut body = Map::new();
    body.insert("state".into(), json!(e.state));
    let ok = matches!(e.state, State::Done | State::Running);
    if let Some(a) = &e.answer {
        body.insert(
            (if ok { "result" } else { "error" }).into(),
            a.clone().into(),
        );
    }
    Message::Response {
        id: e.id.clone(),
        ok,
        body,
    }
}

impl Server {
    /// `yoke` is `~/.yoke`; `yoked`'s own files go in `yoke/yoked/`.
    pub fn open(yoke: &Path, kitchen_version: Option<String>) -> io::Result<Server> {
        let dir = yoke.join("yoked");
        fs::create_dir_all(&dir)?;
        let log = Log::open(&dir.join("log"))?;
        log.rotate(now_secs() / 86_400)?;
        let done = Done::open(&dir.join("done.jsonl"))?;
        let stopped = fs::read(dir.join("stopped.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .is_some_and(|v| v["stopped"] == true);
        let mut s = Server {
            yoke: yoke.to_path_buf(),
            dir,
            log,
            done,
            stopped,
            seen: HashSet::new(),
            acked: 0,
            started: Instant::now(),
            status: None,
            kitchen_version,
        };
        let present: HashSet<String> = watch::scan(yoke)?.iter().map(|f| f.key()).collect();
        for (_, ev) in s.log.since(0)? {
            let k = event_key(&ev);
            if present.contains(&k) {
                s.seen.insert(k);
            }
        }
        Ok(s)
    }

    /// `~/.yoke`, whose files it watches.
    pub fn yoke(&self) -> &Path {
        &self.yoke
    }

    pub fn last(&self) -> u64 {
        self.log.last()
    }

    pub fn stopped(&self) -> bool {
        self.stopped
    }

    /// Log every new reply and outbox file; how many there were. Old log days and request ids
    /// go first, so a node that runs for weeks keeps 7 days of log and 14 of ids.
    pub fn scan(&mut self) -> io::Result<usize> {
        self.log.rotate(now_secs() / 86_400)?;
        self.done.prune(now_secs())?;
        let mut n = 0;
        for f in watch::scan(&self.yoke)? {
            let k = f.key();
            if self.seen.contains(&k) {
                continue;
            }
            let Ok(bytes) = fs::read(&f.path) else {
                continue;
            };
            self.log.append(json!({
                "kind": f.kind,
                "project": f.project,
                "file": f.name,
                "text": String::from_utf8_lossy(&bytes),
            }))?;
            self.seen.insert(k);
            n += 1;
        }
        Ok(n)
    }

    /// Events after `cursor`, oldest first.
    pub fn events_after(&self, cursor: u64) -> io::Result<Vec<Message>> {
        Ok(self
            .log
            .since(cursor)?
            .into_iter()
            .map(|(seq, ev)| Message::Event {
                seq,
                body: match ev {
                    Value::Object(m) => m,
                    _ => Map::new(),
                },
            })
            .collect())
    }

    /// A new status snapshot, logged as a `status` event when it differs from the last.
    pub fn log_status(&mut self, s: Value) -> io::Result<bool> {
        if self.status.as_ref() == Some(&s) {
            return Ok(false);
        }
        self.status = Some(s.clone());
        self.log.append(json!({"kind": "status", "kitchens": s}))?;
        Ok(true)
    }

    fn status_body(&self) -> Value {
        json!({
            "kitchens": self.status.clone().unwrap_or(Value::Null),
            "stopped": self.stopped,
        })
    }

    fn methods() -> Vec<String> {
        EFFECTS
            .iter()
            .chain(OTHERS)
            .map(|m| m.to_string())
            .collect()
    }

    /// `connect`: the newest version both sides speak, or why there is none.
    pub fn connect(&self, id: &str, params: &Map<String, Value>) -> (Message, Option<u64>) {
        let ours = [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX];
        let Ok(c) = serde_json::from_value::<Connect>(Value::Object(params.clone())) else {
            return (
                Message::error(id, "connect sends versions: [oldest, newest]"),
                None,
            );
        };
        match contract::negotiate(ours, c.versions) {
            None => {
                let mut m = Message::error(id, &no_common_version(ours, c.versions));
                if let Message::Response { body, .. } = &mut m {
                    body.insert("versions".into(), json!(ours));
                }
                (m, None)
            }
            Some(v) => {
                let c = Connected {
                    version: v,
                    versions: ours,
                    node: VERSION.into(),
                    mac: mac_name(),
                    methods: Self::methods(),
                };
                (
                    Message::ok(id, serde_json::to_value(c).expect("serializable")),
                    Some(v),
                )
            }
        }
    }

    /// `attach`: replay from `since` when every event after it is still held, in this log and
    /// at most [`contract::MAX_REPLAY`] of them; otherwise the client reads the state afresh.
    fn attach(&self, id: &str, a: Attach) -> io::Result<Step> {
        let (oldest, last) = (self.log.oldest()?, self.log.last());
        let other_log = a.log.as_deref().is_some_and(|l| l != self.log.id());
        let full = other_log
            || a.since > last
            || a.since + 1 < oldest
            || last - a.since > contract::MAX_REPLAY;
        let r = Attached {
            log: self.log.id().into(),
            oldest,
            last,
            full,
            stopped: self.stopped,
        };
        Ok(Step::Attach {
            response: Message::ok(id, serde_json::to_value(r).expect("serializable")),
            from: if full { last } else { a.since },
        })
    }

    fn set_stopped(&mut self, on: bool) -> io::Result<()> {
        let tmp = self.dir.join("stopped.json.tmp");
        fs::write(&tmp, json!({"stopped": on, "at": now_secs()}).to_string())?;
        fs::File::open(&tmp)?.sync_all()?;
        fs::rename(tmp, self.dir.join("stopped.json"))?;
        self.stopped = on;
        Ok(())
    }

    /// Settle every reply and outbox file through `through`, as the app's acks do.
    fn ack(&mut self, through: u64) -> io::Result<()> {
        if through <= self.acked {
            return Ok(());
        }
        for (seq, ev) in self.log.since(self.acked)? {
            if seq > through {
                break;
            }
            let (kind, project, file) = (
                ev["kind"].as_str().unwrap_or(""),
                ev["project"].as_str(),
                ev["file"].as_str().unwrap_or(""),
            );
            watch::settle(&self.yoke, kind, project, file)?;
            self.seen.remove(&event_key(&ev));
        }
        self.acked = through;
        Ok(())
    }

    /// A request from a connected client. `connect` is the connection's own business.
    pub fn handle(
        &mut self,
        id: &str,
        method: &str,
        params: &Map<String, Value>,
    ) -> io::Result<Step> {
        let reply = |m| Ok(Step::Reply(m));
        // A seen id gets what it got, stopped or not: resending never runs it twice.
        if EFFECTS.contains(&method) {
            if let Some(e) = self.done.get(id) {
                return reply(response(e));
            }
        }
        if self.stopped && !WHILE_STOPPED.contains(&method) {
            return reply(Message::error(id, STOPPED));
        }
        match method {
            "attach" => match serde_json::from_value(Value::Object(params.clone())) {
                Ok(a) => self.attach(id, a),
                Err(_) => reply(Message::error(id, "attach sends since: <event number>")),
            },
            "ack" => {
                self.ack(params.get("through").and_then(Value::as_u64).unwrap_or(0))?;
                reply(Message::ok(id, json!({})))
            }
            "node.status" => {
                let mut b = self.status_body();
                b["node"] = VERSION.into();
                b["kitchen"] = json!(self.kitchen_version);
                b["uptime"] = self.started.elapsed().as_secs().into();
                reply(Message::ok(id, b))
            }
            "stop" | "resume" => {
                if let Some(e) = self.done.begin(id)? {
                    return reply(response(&e));
                }
                self.set_stopped(method == "stop")?;
                Ok(Step::Run {
                    id: id.into(),
                    method: method.into(),
                })
            }
            other => reply(Message::error(
                id,
                &format!("This Mac's Yoke node doesn't take {other:?}."),
            )),
        }
    }

    /// Record how a request ended; its response.
    pub fn finish(&mut self, id: &str, state: State, text: String) -> io::Result<Message> {
        Ok(response(&self.done.finish(id, state, text)?))
    }
}

fn no_common_version(ours: [u64; 2], theirs: [u64; 2]) -> String {
    let which = if theirs[1] < ours[0] {
        "the app or CLI that connected"
    } else {
        "Yoke on this Mac"
    };
    format!(
        "No protocol version in common (this Mac speaks {} to {}, the caller {} to {}): update {which}.",
        ours[0], ours[1], theirs[0], theirs[1]
    )
}

fn event_key(ev: &Value) -> String {
    watch::key(
        ev["kind"].as_str().unwrap_or(""),
        ev["project"].as_str(),
        ev["file"].as_str().unwrap_or(""),
    )
}

/// Run a request [`Server::handle`] took, without the server held: how it ended.
pub fn run(method: &str, kitchen: &dyn Kitchen) -> (State, String) {
    match method {
        "stop" => match kitchen.list() {
            Err(e) => (State::Failed, e),
            Ok(all) => {
                let mut failed = Vec::new();
                let running: Vec<_> = all.into_iter().filter(|k| k.running).collect();
                for k in &running {
                    if let Err(e) = kitchen.suspend(&k.id) {
                        failed.push(format!("{}: {e}", k.name));
                    }
                }
                if failed.is_empty() {
                    (State::Done, format!("Stopped {} swarms.", running.len()))
                } else {
                    (State::Failed, failed.join("; "))
                }
            }
        },
        "resume" => (State::Done, "Requests are taken again.".into()),
        other => (State::Failed, format!("nothing runs {other:?}")),
    }
}

/// Each running kitchen's `kitchen status --full`, by kitchen name; parsed when it is JSON.
pub fn read_status(kitchen: &dyn Kitchen) -> Value {
    let Ok(all) = kitchen.list() else {
        return Value::Null;
    };
    let mut out = serde_json::Map::new();
    for k in all.into_iter().filter(|k| k.running) {
        let v = match kitchen.status(&k.id) {
            Ok(s) => serde_json::from_str(&s).unwrap_or(Value::String(s)),
            Err(e) => json!({"error": e}),
        };
        out.insert(k.name, v);
    }
    Value::Object(out)
}

fn mac_name() -> String {
    let mut buf = [0u8; 256];
    // SAFETY: gethostname writes at most `buf.len()` bytes into `buf`.
    let ok = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0;
    let end = buf.iter().position(|&b| b == 0).unwrap_or(0);
    let name = if ok {
        String::from_utf8_lossy(&buf[..end]).into_owned()
    } else {
        String::new()
    };
    name.trim_end_matches(".local").to_string()
}
