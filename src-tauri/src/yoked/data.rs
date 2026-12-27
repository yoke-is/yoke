//! The node's data connection to the project server it is paired with (`/api/nodes/data`),
//! apart from its control connection ([`super::uplink`]): agent output goes here, on a thread
//! and socket of its own, so a large transfer can't hold up a message or a Stop there.
//!
//! Only the output of agents working in a project the node follows and the server said it has is
//! sent, only what was written since the node began to follow it, and only once the app has said
//! what to follow since the node started; an agent in a project that lives only on this Mac sends
//! nothing. Output goes in parts of at most the server's `part_bytes`, each one binary frame: a line of JSON naming the
//! agent, its project, the channel it works in when the app said which, and where the part starts in its output, then the bytes. The next part
//! goes only once the server acknowledges the last, naming its size, and `sent.json` keeps how
//! much of each agent's output the server acknowledged, so a dropped connection skips nothing and
//! resends at most the part it dropped on. Those counts hold for one pairing, one spawn of an
//! agent and an output file that only grows; past any of those, output goes from where the
//! node began to follow its project. While
//! everything is stopped the connection is closed and nothing is sent.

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
/// Close code from relay/src/nodes.ts: the node's key was revoked.
const CLOSE_REVOKED: u16 = 4003;

/// How much of each agent's output the server acknowledged.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Sent {
    /// The pairing the server acknowledged it in.
    to: Paired,
    pub agents: BTreeMap<String, Acked>,
}

/// What the server acknowledged of one agent's output.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Acked {
    /// The tag of the spawn whose output it is: another agent can come to have the same id.
    tag: Option<String>,
    pub bytes: u64,
}

impl Sent {
    /// What was acknowledged in the pairing `to`: nothing when what is saved is another's, or
    /// can't be read.
    pub fn read(dir: &Path, to: &Paired) -> Sent {
        std::fs::read(dir.join(SENT_FILE))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .filter(|s: &Sent| s.to == *to)
            .unwrap_or_else(|| Sent {
                to: to.clone(),
                agents: BTreeMap::new(),
            })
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
        match session(shared, &dir, &paired, &key, quit, waits.quiet) {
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

/// One read: `None` when nothing came within the socket's read timeout. An error the server
/// reports ends the connection, as a close does.
fn read(ws: &mut Socket) -> Result<Option<Value>, End> {
    match ws.read() {
        Ok(Message::Text(t)) => {
            let v: Value = serde_json::from_str(&t).unwrap_or(Value::Null);
            if v["type"] == "error" {
                let what: String = t.chars().take(200).collect();
                return Err(End::Dropped(format!("the server answered {what:?}")));
            }
            Ok(Some(v))
        }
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

fn session(
    shared: &Shared,
    dir: &Path,
    p: &Paired,
    key: &NodeKey,
    quit: &AtomicBool,
    quiet: Duration,
) -> End {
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
        let mut sent = Sent::read(dir, p);
        // When the server was last heard, and when it was asked since if it is there.
        let (mut heard, mut asked) = (Instant::now(), None::<Instant>);
        loop {
            if stop() {
                let _ = ws.close(None);
                return Ok(End::Again);
            }
            let Some(next) = next_part(shared, dir, p, &mut sent, part)? else {
                if asked.is_some_and(|t| t.elapsed() >= quiet) {
                    return Err(End::Dropped("the server answers no ping".into()));
                }
                if asked.is_none() && heard.elapsed() >= quiet {
                    ws.send(Message::Ping(Vec::new()))
                        .map_err(|e| End::Dropped(e.to_string()))?;
                    asked = Some(Instant::now());
                }
                // Reading waits out the idle time, and sees a close.
                if read(&mut ws)?.is_some() {
                    (heard, asked) = (Instant::now(), None);
                }
                continue;
            };
            let mut frame = json!({
                "type": "output",
                "agent": next.agent,
                "project": next.project,
                "channel": next.channel,
                "offset": next.offset,
                "bytes": next.bytes.len(),
            })
            .to_string()
            .into_bytes();
            frame.push(b'\n');
            frame.extend_from_slice(&next.bytes);
            let size = frame.len();
            ws.send(Message::Binary(frame))
                .map_err(|e| End::Dropped(e.to_string()))?;
            // The server counts the whole frame. Any other count means it lacks some of the part.
            let got = expect(&mut ws, "ack", &stop)?["bytes"].as_u64();
            if got != Some(size as u64) {
                return Err(End::Dropped(format!(
                    "the server acknowledged {got:?} of a part of {size} bytes"
                )));
            }
            let acked = Acked {
                tag: next.tag,
                bytes: next.offset + next.bytes.len() as u64,
            };
            sent.agents.insert(next.agent, acked);
            sent.save(dir)
                .map_err(|e| End::Dropped(format!("couldn't save what was sent: {e}")))?;
            (heard, asked) = (Instant::now(), None);
        }
    };
    run().unwrap_or_else(|e| e)
}

/// The next part of some agent's output the server hasn't acknowledged.
#[derive(Debug, PartialEq)]
pub(super) struct Part {
    pub agent: String,
    pub tag: Option<String>,
    pub project: String,
    pub channel: Option<String>,
    pub offset: u64,
    pub bytes: Vec<u8>,
}

/// An agent whose output goes to the server, to which room and from where in it, and its file.
pub(super) type Sending = (Agent, (String, u64), PathBuf);

/// Every agent whose output goes to the server now ([`super::server::Server::sends`]).
pub(super) fn sending(shared: &Shared, p: &Paired) -> Vec<Sending> {
    let s = shared.lock();
    s.agents
        .saved()
        .filter_map(|a| {
            let out = s.agents.output(&a.id);
            s.sends(p, a).map(|to| (a.clone(), to, out))
        })
        .collect()
}

/// The first of those with output the server hasn't had: up to `part` bytes of it. What
/// `sent` holds of an agent that is gone, or of an earlier one with its id, is dropped from it. The
/// node's lock is never held while reading.
fn next_part(
    shared: &Shared,
    dir: &Path,
    p: &Paired,
    sent: &mut Sent,
    part: usize,
) -> Result<Option<Part>, End> {
    {
        let s = shared.lock();
        sent.agents
            .retain(|id, had| s.agents.get(id).is_some_and(|a| a.tag == had.tag));
    }
    for next in sending(shared, p) {
        let read = read_part(shared, dir, p, sent, part, next)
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
    dir: &Path,
    p: &Paired,
    sent: &mut Sent,
    part: usize,
    (agent, to, out): Sending,
) -> std::io::Result<Option<Part>> {
    let Ok(mut f) = std::fs::File::open(&out) else {
        return Ok(None);
    };
    let Ok(len) = f.metadata().map(|m| m.len()) else {
        return Ok(None);
    };
    let had = sent.agents.get(&agent.id).filter(|a| a.tag == agent.tag);
    // Shorter than what was sent: the file was written anew. Saved at once, as it may have
    // grown past the old count by the next connection.
    let had = if had.is_some_and(|had| len < had.bytes) {
        sent.agents.remove(&agent.id);
        sent.save(dir)?;
        0
    } else {
        had.map_or(0, |had| had.bytes)
    };
    let offset = had.max(to.1);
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
        tag: agent.tag,
        project: to.0,
        channel: agent.channel,
        offset,
        bytes,
    }))
}
