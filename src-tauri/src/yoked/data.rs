//! The node's data connection to the project server it is paired with (`/api/nodes/data`),
//! apart from its control connection ([`super::uplink`]): agent output goes here, on a thread
//! and socket of its own, so a large transfer can't hold up a message or a Stop there.
//!
//! Only the output of agents working in a project the node follows and the server said it has is
//! sent, and only what was written since the node began to follow it; an agent in a project that
//! lives only on this Mac sends nothing. Output goes in
//! parts of at most the server's `part_bytes`, each one binary frame: a line of JSON naming the
//! agent, its project and where the part starts in its output, then the bytes. The next part
//! goes only once the server acknowledges the last, and `sent.json` keeps how much of each
//! agent's output the server acknowledged, so a dropped connection resends nothing and skips
//! nothing. While everything is stopped the connection is closed and nothing is sent.

use super::agents::Agent;
use super::key::NodeKey;
use super::pairing::{data_connecting, Paired};
use super::uplink::{nap, Backoff, Waits};
use super::Shared;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tungstenite::Message;

pub const SENT_FILE: &str = "sent.json";
/// The most a part may carry when the server names no size: relay/src/nodeData.ts `PART_BYTES`.
const PART_MAX: usize = 1024 * 1024;
/// How long the server gets to send its challenge and hello, and to acknowledge a part.
const ANSWER_WAIT: Duration = Duration::from_secs(30);
/// How often an idle node looks again for output to send, and for a pairing or its key.
const IDLE: Duration = Duration::from_millis(250);
/// How often an idle connection says it is still there.
const KEEPALIVE: Duration = Duration::from_secs(30);
/// Close code from relay/src/nodes.ts: the node's key was revoked.
const CLOSE_REVOKED: u16 = 4003;

/// How much of each agent's output the server acknowledged, in bytes.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Sent {
    pub agents: BTreeMap<String, u64>,
}

impl Sent {
    pub fn read(dir: &Path) -> Sent {
        std::fs::read(dir.join(SENT_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn save(&self, dir: &Path) -> std::io::Result<()> {
        super::pairing::write_atomic(dir, SENT_FILE, &serde_json::to_vec(self)?)
    }
}

/// How a connection ended.
enum End {
    Revoked,
    Again,
    Dropped(String),
}

/// Keep the node's data connection up while it is paired and not stopped.
pub fn data_loop(shared: &Shared, quit: &AtomicBool) {
    data_with(shared, quit, Waits::default())
}

/// [`data_loop`] with its waits given.
pub fn data_with(shared: &Shared, quit: &AtomicBool, waits: Waits) {
    let mut backoff = Backoff::new(waits.drop);
    let mut revoked: Option<Paired> = None;
    while !quit.load(Ordering::SeqCst) {
        let (dir, key, stopped) = {
            let s = shared.lock();
            (s.dir().to_path_buf(), s.signer(), s.stopped())
        };
        let paired = key.as_ref().ok().and_then(|k| Paired::read(&dir, k));
        let (Some(paired), Ok(key), false) = (paired, key, stopped) else {
            nap(IDLE, quit);
            continue;
        };
        if revoked.as_ref() == Some(&paired) {
            nap(IDLE, quit);
            continue;
        }
        let began = Instant::now();
        match session(shared, &dir, &paired, &key, quit) {
            End::Revoked => revoked = Some(paired),
            End::Again => {}
            End::Dropped(why) => {
                eprintln!("yoked: the data connection dropped: {why}");
                if began.elapsed() >= waits.steady {
                    backoff.reset();
                }
                nap(backoff.take(), quit);
            }
        }
    }
}

type Socket = crate::relay::Socket;

/// One read: `None` when nothing came within the socket's read timeout.
fn read(ws: &mut Socket) -> Result<Option<Value>, End> {
    match ws.read() {
        Ok(Message::Text(t)) => Ok(Some(serde_json::from_str(&t).unwrap_or(Value::Null))),
        Ok(Message::Close(c)) => {
            let code = c.map_or(1005, |c| u16::from(c.code));
            Err(if code == CLOSE_REVOKED {
                End::Revoked
            } else {
                End::Dropped(format!("the server closed it ({code})"))
            })
        }
        Ok(_) => Ok(Some(Value::Null)),
        Err(tungstenite::Error::Io(e))
            if matches!(
                e.kind(),
                std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
            ) =>
        {
            Ok(None)
        }
        Err(e) => Err(End::Dropped(e.to_string())),
    }
}

/// Read until a frame of `kind`, for at most [`ANSWER_WAIT`], ending early when `stop` says so.
fn expect(ws: &mut Socket, kind: &str, stop: &dyn Fn() -> bool) -> Result<Value, End> {
    let until = Instant::now() + ANSWER_WAIT;
    while Instant::now() < until {
        if stop() {
            let _ = ws.close(None);
            return Err(End::Again);
        }
        if let Some(v) = read(ws)? {
            if v["type"] == kind {
                return Ok(v);
            }
        }
    }
    Err(End::Dropped(format!("the server sent no {kind}")))
}

fn session(shared: &Shared, dir: &Path, p: &Paired, key: &NodeKey, quit: &AtomicBool) -> End {
    // Ends the connection when the node quits, is stopped, or is paired anew.
    let stop = || {
        quit.load(Ordering::SeqCst)
            || shared.lock().stopped()
            || Paired::read(dir, key).as_ref() != Some(p)
    };
    let run = || -> Result<End, End> {
        let base = p
            .server
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        let mut ws = crate::relay::connect(&format!(
            "{base}/api/nodes/data?user={}&node={}",
            p.user, p.node
        ))
        .map_err(End::Dropped)?;
        let challenge = expect(&mut ws, "challenge", &stop)?;
        let nonce = challenge["nonce"].as_str().unwrap_or_default();
        let sig = key.sign(&data_connecting(&p.server, &p.user, &p.node, nonce));
        ws.send(Message::text(
            json!({"type": "auth", "sig": sig}).to_string(),
        ))
        .map_err(|e| End::Dropped(e.to_string()))?;
        let hello = expect(&mut ws, "hello", &stop)?;
        let part = hello["part_bytes"]
            .as_u64()
            .map_or(PART_MAX, |n| n as usize)
            .clamp(1024, PART_MAX);
        let mut sent = Sent::read(dir);
        let mut quiet = Instant::now();
        loop {
            if stop() {
                let _ = ws.close(None);
                return Ok(End::Again);
            }
            let Some(next) = next_part(shared, p, &sent, part)? else {
                if quiet.elapsed() >= KEEPALIVE {
                    ws.send(Message::Ping(Vec::new()))
                        .map_err(|e| End::Dropped(e.to_string()))?;
                    quiet = Instant::now();
                }
                // Reading waits out the idle time, and sees a close.
                let _ = read(&mut ws)?;
                continue;
            };
            let mut frame = json!({
                "type": "output",
                "agent": next.agent,
                "project": next.project,
                "offset": next.offset,
                "bytes": next.bytes.len(),
            })
            .to_string()
            .into_bytes();
            frame.push(b'\n');
            frame.extend_from_slice(&next.bytes);
            ws.send(Message::Binary(frame))
                .map_err(|e| End::Dropped(e.to_string()))?;
            expect(&mut ws, "ack", &stop)?;
            sent.agents
                .insert(next.agent, next.offset + next.bytes.len() as u64);
            sent.save(dir)
                .map_err(|e| End::Dropped(format!("couldn't save what was sent: {e}")))?;
            quiet = Instant::now();
        }
    };
    run().unwrap_or_else(|e| e)
}

/// The next part of some agent's output the server hasn't acknowledged.
#[derive(Debug, PartialEq)]
pub(super) struct Part {
    pub agent: String,
    pub project: String,
    pub offset: u64,
    pub bytes: Vec<u8>,
}

/// An agent whose output goes to the server, to which room and from where in it, and its file.
pub(super) type Sending = (Agent, (String, u64), PathBuf);

/// Every agent whose output goes to the server now ([`super::server::Server::sends`]).
pub(super) fn sending(shared: &Shared, p: &Paired) -> Vec<Sending> {
    let s = shared.lock();
    s.agents
        .list()
        .into_iter()
        .filter_map(|a| {
            let out = s.agents.output(&a.id);
            s.sends(p, &a).map(|to| (a, to, out))
        })
        .collect()
}

/// The first of those with output the server hasn't had: up to `part` bytes of it. The node's lock
/// is never held while reading.
fn next_part(shared: &Shared, p: &Paired, sent: &Sent, part: usize) -> Result<Option<Part>, End> {
    for next in sending(shared, p) {
        let read = read_part(shared, p, sent, part, next)
            .map_err(|e| End::Dropped(format!("couldn't read an agent's output: {e}")))?;
        if read.is_some() {
            return Ok(read);
        }
    }
    Ok(None)
}

/// What the server hasn't had of one agent's output, unless it no longer goes there.
pub(super) fn read_part(
    shared: &Shared,
    p: &Paired,
    sent: &Sent,
    part: usize,
    (agent, to, out): Sending,
) -> std::io::Result<Option<Part>> {
    let offset = sent.agents.get(&agent.id).copied().unwrap_or(0).max(to.1);
    let Ok(mut f) = std::fs::File::open(&out) else {
        return Ok(None);
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len <= offset {
        return Ok(None);
    }
    let take = ((len - offset) as usize).min(part);
    let mut bytes = vec![0; take];
    f.seek(SeekFrom::Start(offset))?;
    f.read_exact(&mut bytes)?;
    // Unfollowed, moved or followed anew while it was read: the next look decides again.
    let still = {
        let s = shared.lock();
        let now = s.agents.get(&agent.id).filter(|a| a.tag == agent.tag);
        now.and_then(|a| s.sends(p, a)).as_ref() == Some(&to)
    };
    Ok(still.then_some(Part {
        agent: agent.id,
        project: to.0,
        offset,
        bytes,
    }))
}
