//! What `yoked` does with a frame, whichever path it came by: the relay link and `yoked call`
//! both hand opened frames here and send back what it answers, so the two give the same answer.

use super::contract::{self, Hello, Welcome};
use super::done::{Done, Entry, State};
use super::kitchen::Kitchen;
use super::log::{now_secs, Log};
use super::watch;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Instant;

pub use super::contract::PROTOCOL;
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Requests with an effect: each runs once by id.
const EFFECTS: &[&str] = &["stop", "unstop"];
/// Reads: answered at once, never kept.
const READS: &[&str] = &["status"];
/// What a stopped `yoked` still takes (§9). `peek` arrives with sends.
const WHILE_STOPPED: &[&str] = &["stop", "unstop", "peek", "status"];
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

/// What a frame needs: frames to send back now, or a request to run without the server held.
#[derive(Debug)]
pub enum Step {
    Reply(Vec<Value>),
    Run { id: String, kind: String },
}

pub fn accepted(id: &str) -> Value {
    json!({"t": "accepted", "id": id})
}

fn answer(e: &Entry) -> Value {
    json!({"t": "answer", "id": e.id, "state": e.state, "answer": e.answer})
}

fn refused(id: Option<&str>, why: &str) -> Value {
    json!({"t": "answer", "id": id, "state": "refused", "answer": why})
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

    /// Log every new reply and outbox file; how many there were.
    pub fn scan(&mut self) -> io::Result<usize> {
        self.log.rotate(now_secs() / 86_400)?;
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

    /// Events after `cursor` as frames, oldest first.
    pub fn events_after(&self, cursor: u64) -> io::Result<Vec<Value>> {
        Ok(self
            .log
            .since(cursor)?
            .into_iter()
            .map(|(seq, ev)| json!({"t": "event", "seq": seq, "ev": ev}))
            .collect())
    }

    /// A new status snapshot: whether it differs from the last.
    pub fn set_status(&mut self, s: Value) -> bool {
        let changed = self.status.as_ref() != Some(&s);
        self.status = Some(s);
        changed
    }

    pub fn status_frame(&self) -> Value {
        json!({"t": "status", "kitchens": self.status.clone().unwrap_or(Value::Null)})
    }

    /// `welcome` for an app that has read up to `cursor`. When the events after it are gone
    /// (rotated out), it says a full read is needed and nothing is replayed.
    pub fn welcome(&self, cursor: u64) -> io::Result<Value> {
        let oldest = self.log.oldest()?;
        let kinds = EFFECTS.iter().chain(READS).map(|k| k.to_string()).collect();
        let w = Welcome {
            version: VERSION.into(),
            protocol: PROTOCOL,
            kinds,
            kitchen: self.kitchen_version.clone(),
            mac: mac_name(),
            uptime: self.started.elapsed().as_secs(),
            oldest,
            last: self.log.last(),
            stopped: self.stopped,
            full_read: cursor + 1 < oldest,
        };
        Ok(contract::frame("welcome", &w))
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

    pub fn handle(&mut self, f: &Value) -> io::Result<Step> {
        let reply = |v: Vec<Value>| Ok(Step::Reply(v));
        match f["t"].as_str().unwrap_or("") {
            "hello" => {
                let hello: Hello = contract::parse("hello", f).unwrap_or_default();
                // An app that is stopped stops this Mac's requests too; only `unstop` lifts it.
                if hello.stopped && !self.stopped {
                    self.set_stopped(true)?;
                }
                reply(vec![self.welcome(hello.cursor)?])
            }
            "beat" => reply(vec![]),
            "ack" => {
                self.ack(f["through"].as_u64().unwrap_or(0))?;
                reply(vec![])
            }
            "req" => self.request(f),
            _ => reply(vec![]),
        }
    }

    fn request(&mut self, f: &Value) -> io::Result<Step> {
        let kind = f["kind"].as_str().unwrap_or("");
        let id = f["id"].as_str().filter(|i| crate::seal::valid_id(i));
        let effect = EFFECTS.contains(&kind);
        if effect {
            let Some(id) = id else {
                return Ok(Step::Reply(vec![refused(None, "A request needs an id.")]));
            };
            // A seen id gets what it got, Stop or not: resending never runs it twice.
            if let Some(e) = self.done.get(id) {
                return Ok(Step::Reply(vec![seen(e)]));
            }
        }
        if self.stopped && !WHILE_STOPPED.contains(&kind) {
            return Ok(Step::Reply(vec![refused(id, STOPPED)]));
        }
        if READS.contains(&kind) {
            let mut s = self.status_frame();
            s["id"] = json!(id);
            return Ok(Step::Reply(vec![s]));
        }
        let Some(id) = id.filter(|_| effect) else {
            return Ok(Step::Reply(vec![refused(
                id,
                &format!("This Mac's Yoke server doesn't take {kind:?}."),
            )]));
        };
        if let Some(e) = self.done.begin(id)? {
            return Ok(Step::Reply(vec![seen(&e)]));
        }
        match kind {
            "stop" => self.set_stopped(true)?,
            "unstop" => self.set_stopped(false)?,
            _ => {}
        }
        Ok(Step::Run {
            id: id.to_string(),
            kind: kind.to_string(),
        })
    }

    /// Record how a request ended; the `answer` frame for it.
    pub fn finish(&mut self, id: &str, state: State, text: String) -> io::Result<Value> {
        Ok(answer(&self.done.finish(id, state, text)?))
    }
}

fn seen(e: &Entry) -> Value {
    match e.state {
        State::Running => accepted(&e.id),
        _ => answer(e),
    }
}

fn event_key(ev: &Value) -> String {
    watch::key(
        ev["kind"].as_str().unwrap_or(""),
        ev["project"].as_str(),
        ev["file"].as_str().unwrap_or(""),
    )
}

/// Run a request [`Server::handle`] took, without the server held: how it ended.
pub fn run(kind: &str, kitchen: &dyn Kitchen) -> (State, String) {
    match kind {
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
        "unstop" => (State::Done, "Requests are taken again.".into()),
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
