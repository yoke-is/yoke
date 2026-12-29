//! The app's connection to this Mac's node for front-line sessions. The node ends every session a
//! connection started once it closes, so they last as long as a [`FrontLine`] and never longer
//! than the app: none is left bound to a conversation whose readers changed while no app ran.

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};

use super::session::Session;
use crate::node_local;
use crate::yoked::contract::{self, Message};
use crate::yoked::front::{self, Reason, Say, Start};

/// How long the node gets to say which methods it takes.
const CONNECT_WITHIN: Duration = Duration::from_secs(10);
const LOST: &str = "This Mac's Yoke node closed the connection.";

/// A request that failed: what the caller can do about it, and why in words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failed {
    pub reason: Reason,
    pub why: String,
}

/// What a session says on its way to its answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Piece {
    /// The next words.
    Delta(String),
    /// All of it so far, in place of the words before.
    Text(String),
}

/// Who waits for each request's answer; None once the connection closed.
type Waiting = Arc<Mutex<Option<HashMap<String, Sender<Message>>>>>;

pub struct FrontLine {
    out: Arc<Mutex<UnixStream>>,
    /// The same connection, so closing it never waits for a write that is stuck.
    conn: UnixStream,
    waiting: Waiting,
}

impl FrontLine {
    /// Make sure this Mac's node runs and connect to it. The error is for the person: without the
    /// node, or with one too old, messages take the path they took before.
    pub fn open(home: &Path) -> Result<FrontLine, String> {
        node_local::ensure(home)?;
        FrontLine::connect(&contract::dir(home))
    }

    /// Connect to the node listening in `dir`.
    pub fn connect(dir: &Path) -> Result<FrontLine, String> {
        let unreachable = |e: io::Error| format!("Can't reach this Mac's Yoke node: {e}");
        let conn = UnixStream::connect(dir.join(contract::CALL_SOCKET)).map_err(unreachable)?;
        // Short, so a silent connection is noticed and pinged in time.
        conn.set_read_timeout(Some(Duration::from_secs(1)))
            .map_err(unreachable)?;
        conn.set_write_timeout(Some(contract::OFFLINE_AFTER))
            .map_err(unreachable)?;
        let out = Arc::new(Mutex::new(conn.try_clone().map_err(unreachable)?));
        let line = FrontLine {
            out: out.clone(),
            conn: conn.try_clone().map_err(unreachable)?,
            waiting: Arc::new(Mutex::new(Some(HashMap::new()))),
        };
        let waiting = line.waiting.clone();
        // one-shot: reads one connection until it closes.
        std::thread::spawn(move || {
            read(conn, &out, &waiting);
            // Dropping each sender tells its request that nothing more comes.
            waiting.lock().unwrap_or_else(|e| e.into_inner()).take();
        });
        let versions = [contract::PROTOCOL_MIN, contract::PROTOCOL_MAX];
        let hello = json!({"versions": versions, "client": "app"});
        let answer = line.ask("connect", hello).map_err(|f| f.why)?;
        let body = match answer.recv_timeout(CONNECT_WITHIN) {
            Ok(Message::Response { ok: true, body, .. }) => body,
            Ok(Message::Response { body, .. }) => return Err(front::why_of(&body).1),
            _ => return Err("This Mac's Yoke node didn't answer in time.".into()),
        };
        let takes = |m: &str| {
            let methods = body.get("methods").and_then(Value::as_array);
            methods.is_some_and(|all| all.iter().any(|x| x == m))
        };
        if !front::METHODS.iter().all(|m| takes(m)) {
            return Err("This Mac's Yoke node is too old for instant replies. Yoke updates it once no agent runs on it.".into());
        }
        Ok(line)
    }

    /// Start a session. It returns once the session is ready, some seconds later.
    pub fn start(&self, start: &Start) -> Result<Session, Failed> {
        let body = self.answer("front.start", json!(start), |_| {})?;
        let session = body.get("session").cloned().unwrap_or_default();
        serde_json::from_value(session).map_err(|e| Failed {
            reason: Reason::Bad,
            why: format!("The node's answer can't be read: {e}"),
        })
    }

    /// Give a session a person's message and wait for the whole of its answer, handing on each
    /// piece as it comes. It has no time limit: a caller that has waited long enough ends the
    /// session from another thread, and this returns [`Reason::Gone`].
    pub fn send(&self, say: &Say, mut on: impl FnMut(Piece)) -> Result<String, Failed> {
        let body = self.answer("front.send", json!(say), |part| {
            let text = part["text"].as_str().unwrap_or_default().to_string();
            match part["kind"].as_str() {
                Some("delta") => on(Piece::Delta(text)),
                Some("text") => on(Piece::Text(text)),
                _ => {}
            }
        })?;
        let text = body.get("text").and_then(Value::as_str);
        Ok(text.unwrap_or_default().to_string())
    }

    /// End a session's whole process tree.
    pub fn end(&self, session: &str) -> Result<(), Failed> {
        let asked = json!({ "session": session });
        self.answer("front.end", asked, |_| {}).map(|_| ())
    }

    /// Every session the node runs: each one's [`Session`] fields once it can be talked to, with
    /// `state`, `messages` and `idle_secs`.
    pub fn list(&self) -> Result<Vec<Value>, Failed> {
        let body = self.answer("front.list", json!({}), |_| {})?;
        let all = body.get("sessions").and_then(Value::as_array);
        Ok(all.cloned().unwrap_or_default())
    }

    /// Whether the connection has closed, which ends every session it started.
    pub fn lost(&self) -> bool {
        let waiting = self.waiting.lock().unwrap_or_else(|e| e.into_inner());
        waiting.is_none()
    }

    /// Close the connection. A request still waiting fails with [`Reason::Gone`].
    pub fn close(&self) {
        let _ = self.conn.shutdown(Shutdown::Both);
    }

    fn answer(
        &self,
        method: &str,
        params: Value,
        mut on: impl FnMut(&Value),
    ) -> Result<Map<String, Value>, Failed> {
        let answer = self.ask(method, params)?;
        loop {
            match answer.recv() {
                Ok(Message::Part { body, .. }) => on(&Value::Object(body)),
                Ok(Message::Response { ok: true, body, .. }) => return Ok(body),
                Ok(Message::Response { body, .. }) => {
                    let (reason, why) = front::why_of(&body);
                    return Err(Failed { reason, why });
                }
                Ok(_) => {}
                Err(_) => return Err(lost()),
            }
        }
    }

    /// Send a request: where its parts and its response come.
    fn ask(&self, method: &str, params: Value) -> Result<Receiver<Message>, Failed> {
        let what = method.strip_prefix("front.").unwrap_or(method);
        let id = node_local::new_id(what);
        let (tx, rx) = mpsc::channel();
        match &mut *self.waiting.lock().unwrap_or_else(|e| e.into_inner()) {
            Some(waiting) => waiting.insert(id.clone(), tx),
            None => return Err(lost()),
        };
        write(&self.out, &Message::request(&id, method, params)).map_err(|_| lost())?;
        Ok(rx)
    }
}

impl Drop for FrontLine {
    fn drop(&mut self) {
        self.close();
    }
}

fn lost() -> Failed {
    Failed {
        reason: Reason::Gone,
        why: LOST.into(),
    }
}

fn write(out: &Mutex<UnixStream>, m: &Message) -> io::Result<()> {
    let line = format!("{}\n", m.to_line());
    let mut out = out.lock().unwrap_or_else(|e| e.into_inner());
    let wrote = out.write_all(line.as_bytes());
    if wrote.is_err() {
        // Half a line may have gone, so nothing after it could be read.
        let _ = out.shutdown(Shutdown::Both);
    }
    wrote
}

/// Hand each message to the request it answers, and ping, until the connection closes or the node
/// has been silent too long.
fn read(conn: UnixStream, out: &Mutex<UnixStream>, waiting: &Waiting) {
    let mut input = BufReader::new(conn);
    let mut line = Vec::new();
    let (mut heard, mut pinged) = (Instant::now(), Instant::now());
    while heard.elapsed() < contract::OFFLINE_AFTER {
        match input.read_until(b'\n', &mut line) {
            Ok(0) => break,
            Ok(_) if line.ends_with(b"\n") => {
                heard = Instant::now();
                take(&String::from_utf8_lossy(&line), waiting);
                line.clear();
            }
            Ok(_) => {}
            // What came of the line so far is kept in it.
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(_) => break,
        }
        if pinged.elapsed() >= contract::PING_EVERY {
            pinged = Instant::now();
            if write(out, &Message::Ping).is_err() {
                break;
            }
        }
    }
    let _ = input.get_ref().shutdown(Shutdown::Both);
}

fn take(line: &str, waiting: &Waiting) {
    let Ok(m) = Message::parse(line.trim()) else {
        return;
    };
    let mut waiting = waiting.lock().unwrap_or_else(|e| e.into_inner());
    let Some(waiting) = waiting.as_mut() else {
        return;
    };
    match &m {
        Message::Part { id, .. } => {
            if let Some(to) = waiting.get(id) {
                let _ = to.send(m);
            }
        }
        Message::Response { id, .. } => {
            if let Some(to) = waiting.remove(id) {
                let _ = to.send(m);
            }
        }
        _ => {}
    }
}
