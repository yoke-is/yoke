//! The phone's connection to its Mac: the control room on the relay, joined as
//! the owner's `remote` device. Frames are opened here with the room key, which
//! never reaches the page. A launch catches up from the start of the relay's
//! backlog; within a run, each new connection (on coming back to the foreground,
//! say) catches up from the last seq this run saw. The Mac's frames are folded
//! into a [`Mirror`] the page reads whole. "Connected" means the Mac itself is
//! there: every few seconds the phone sends a `presence` frame with a fresh
//! nonce, and the Mac's answer must echo one of the phone's recent nonces, so a
//! recorded answer replayed by the relay doesn't count.

use crate::auth::AuthError;
use crate::mirror::Mirror;
use crate::seal::{RoomKey, Sender};
use serde::{Deserialize, Serialize};
use std::io;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, Instant};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::Message;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_EVERY: Duration = Duration::from_millis(250);
const PING_EVERY: Duration = Duration::from_secs(20);
const DEAD_AFTER: Duration = Duration::from_secs(60);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// How often the phone asks whether the Mac is there.
#[cfg(not(test))]
const ASK_MAC_EVERY: Duration = Duration::from_secs(5);
#[cfg(test)]
const ASK_MAC_EVERY: Duration = Duration::from_millis(300);
/// Four unanswered asks and the Mac is gone; an answer to an older ask doesn't count.
#[cfg(not(test))]
const HOST_GONE_AFTER: Duration = Duration::from_secs(20);
#[cfg(test)]
const HOST_GONE_AFTER: Duration = Duration::from_millis(1500);
/// How long after the relay lets the phone in it waits to hear the Mac before saying it isn't there.
#[cfg(not(test))]
const AWAY_AFTER: Duration = Duration::from_secs(8);
#[cfg(test)]
const AWAY_AFTER: Duration = Duration::from_millis(1000);
/// The page hears about a burst of frames at most this often.
const PUBLISH_EVERY: Duration = Duration::from_millis(250);

/// What the link connects to: the saved pairing.
#[derive(Clone)]
pub struct Target {
    pub relay: String,
    pub room: String,
    pub key: String,
    pub mac: Option<String>,
}

impl Target {
    fn name(&self) -> String {
        self.mac.clone().unwrap_or_else(|| "your Mac".into())
    }

    fn url(&self) -> String {
        let base = self
            .relay
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        format!("{base}/api/rooms/{}/ws", self.room)
    }
}

/// Where the phone stands with its Mac, as the page shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum View {
    Unpaired,
    /// Paired, but no one is signed in on the phone.
    SignedOut {
        mac: String,
    },
    Incompatible {
        mac: String,
    },
    Connecting {
        mac: String,
    },
    /// In the Mac's control room, and the Mac is there.
    Connected {
        mac: String,
    },
    /// In the control room, but the Mac isn't: Yoke is closed there, or the Mac is asleep or offline.
    Away {
        mac: String,
    },
    /// The relay refused the person signed in here: the Mac belongs to someone else.
    Mismatch {
        mac: String,
    },
    /// The relay no longer recognizes the account signed in here (4004).
    Removed {
        mac: String,
    },
    /// The Mac unpaired its phones: this pairing no longer opens anything.
    Retired {
        mac: String,
    },
    /// The Mac's owner deleted its control room (4005): this pairing no longer opens anything.
    Deleted {
        mac: String,
    },
    Offline {
        mac: String,
    },
}

/// A frame from the Mac, opened.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Opened {
    pub seq: u64,
    pub kind: String,
    pub body: serde_json::Value,
}

pub enum Update {
    View(View),
    /// What the Mac has said changed.
    Mirror(Box<Mirror>),
    /// One of this phone's commands moved on: it left the phone, or the Mac answered.
    Command {
        id: String,
        state: CommandState,
    },
    /// The Mac took one of this phone's commands, of kind `op`: said once for each.
    Taken {
        op: String,
    },
}

/// Where one of this phone's commands is.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CommandState {
    /// On the phone: it can still be withdrawn.
    Queued,
    /// Being written, or written on a connection that failed: it may be at the relay, so
    /// it can't be withdrawn, and it goes again on the next connection.
    Leaving,
    /// Written to the relay; the Mac acts on it when it reads it.
    Sent,
    /// The Mac's ack, as it sent it: `{"status": ..}`. After a stop the Mac acks again with
    /// `report`: whether the stop pass settled, and which swarms are stopping or didn't stop.
    Acked {
        ack: serde_json::Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        report: Option<serde_json::Value>,
    },
}

/// How many answered commands are remembered for a page that missed the event.
const SETTLED_MAX: usize = 16;

/// Whether an ack carries messages the page asked to read, which are handed over once.
fn has_messages(ack: &serde_json::Value) -> bool {
    ack["status"] == "found"
}

/// A stop report the page can read: `{settled, checked, stopping, not_stopped}`, each swarm
/// `{name, host}` with `host` null for one on the Mac itself, and maybe `finishing`, what else the
/// stop waited for, in words. A Mac that sends another shape
/// is ignored, and the phone says it hasn't confirmed.
fn is_report(r: &serde_json::Value) -> bool {
    let swarms = |v: &serde_json::Value| {
        v.as_array().is_some_and(|a| {
            a.iter().all(|s| {
                s["name"].as_str().is_some_and(|n| !n.is_empty())
                    && (s["host"].is_string() || s["host"].is_null())
            })
        })
    };
    let finishing = r.get("finishing").is_none_or(|f| {
        (f.as_array()).is_some_and(|a| a.iter().all(|w| w.as_str().is_some_and(|w| !w.is_empty())))
    });
    r["settled"].is_boolean()
        && r["checked"].is_boolean()
        && swarms(&r["stopping"])
        && swarms(&r["not_stopped"])
        && finishing
}

/// A command the Mac answered: its id, its ack, and the stop report that may follow it.
type Settled = (String, serde_json::Value, Option<serde_json::Value>);

/// A command for the Mac, kept until the Mac acks it. Sent again, with the same id,
/// on every new connection: the Mac acts on an id once and acks a repeat as handled.
struct Command {
    room: String,
    id: String,
    op: serde_json::Value,
    /// A write has started: it may be at the relay from then on.
    out: bool,
    /// A write has finished.
    written: bool,
}

/// How a connection ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum End {
    /// Woken (foreground, a new pairing or sign-in): connect again now.
    Woken,
    Stopped,
    /// The relay refused the token (4001) or said it expired (4002).
    Token(u16),
    /// The person isn't in the Mac owner's organization any more.
    NotMember,
    Retired,
    /// The Mac's owner deleted the room.
    Deleted,
    /// Dropped or refused for a reason that may pass: try again later.
    Retry,
}

fn ended(code: Option<u16>) -> End {
    match code {
        Some(c @ (4001 | 4002)) => End::Token(c),
        Some(4003) => End::Retired,
        Some(4004) => End::NotMember,
        Some(4005) => End::Deleted,
        _ => End::Retry,
    }
}

/// A relay frame as the phone reads it.
#[derive(Deserialize)]
struct RelayFrame {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    seq: Option<u64>,
    #[serde(default)]
    device: Option<String>,
    #[serde(default)]
    body: Option<String>,
}

enum Incoming {
    Incompatible,
    Hello,
    /// The Mac is there (`true`), or stopped beating (`false`): sent on each change.
    Mac(bool),
    /// No frame came in for a moment.
    Idle,
    /// A command moved on during this connection: its write began, or finished.
    Out(String, CommandState),
    /// The relay counts from below our place: it started again, so catch up from its start.
    Restarted,
    /// The Mac's answer to the phone's ask with this nonce: never stored by the relay, so no seq.
    Present(u64),
    Frame(Opened),
}

/// Reads one connection's frames: only the Mac's (`host`), each seq once.
struct Reader {
    room: String,
    key: RoomKey,
    last_seq: u64,
}

impl Reader {
    fn on_text(&mut self, text: &str) -> Option<Incoming> {
        let w: RelayFrame = serde_json::from_str(text).ok()?;
        if w.kind == "hello" {
            if w.seq.is_some_and(|s| s < self.last_seq) {
                self.last_seq = 0;
                return Some(Incoming::Restarted);
            }
            return Some(Incoming::Hello);
        }
        if w.device.as_deref() != Some("host") {
            return None;
        }
        let seq = if w.kind == "presence" {
            None
        } else {
            Some(w.seq.filter(|s| *s > self.last_seq)?)
        };
        if matches!(
            crate::seal::check_version(w.body.as_deref()?),
            Err(crate::seal::SealError::Version)
        ) {
            return Some(Incoming::Incompatible);
        }
        if w.kind == "presence" {
            let (_, plain) = self
                .key
                .open(Sender::Host, "presence", &self.room, w.body.as_deref()?)
                .ok()?;
            let beat: serde_json::Value = serde_json::from_slice(&plain).ok()?;
            if beat["inbox_part"].is_object() && beat["inbox"].is_object() {
                return Some(Incoming::Frame(Opened {
                    seq: self.last_seq,
                    kind: "presence".into(),
                    body: beat,
                }));
            }
            // Sealed, so the relay can't change it: the phone's own ask, relabelled as the
            // Mac's, says `remote`.
            if beat["host"] != "online" {
                return None;
            }
            return Some(Incoming::Present(beat["n"].as_u64()?));
        }
        let seq = seq?;
        // Only an authenticated payload advances this connection's history.
        let (_, plain) = self
            .key
            .open(Sender::Host, &w.kind, &self.room, w.body.as_deref()?)
            .ok()?;
        let body = serde_json::from_slice(&plain).ok()?;
        self.last_seq = seq;
        Some(Incoming::Frame(Opened {
            seq,
            kind: w.kind,
            body,
        }))
    }
}

/// An access token for the relay; `fresh` skips any cached one.
pub trait Tokens {
    fn token(&self, fresh: bool) -> Result<String, AuthError>;
}

struct KeptView {
    room: String,
    item: String,
    view: String,
    at: Instant,
}

struct InboxCatchup {
    id: String,
    room: String,
    done: bool,
    copied: bool,
}

/// The link's controls, shared with the app's commands.
#[derive(Default)]
pub struct Link {
    woken: Mutex<bool>,
    bell: Condvar,
    stop: AtomicBool,
    view: Mutex<Option<View>>,
    commands: Mutex<Vec<Command>>,
    settled: Mutex<std::collections::VecDeque<Settled>>,
    mirror: Mutex<Mirror>,
    inbox_after: Mutex<std::collections::VecDeque<InboxCatchup>>,
    kept_view: Mutex<Option<KeptView>>,
}

impl Link {
    /// Connect again now: the app came to the foreground, or the pairing or sign-in changed.
    pub fn wake(&self) {
        *self.woken.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.bell.notify_all();
    }

    #[cfg(test)]
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
        self.wake();
    }

    /// Queue an action for its ack; a view renewal only updates the heartbeat and returns no id.
    pub fn command(&self, room: &str, op: serde_json::Value) -> String {
        if op["op"] == "inbox" && op["action"] == "keep" {
            let mut kept = self.kept_view.lock().unwrap_or_else(|e| e.into_inner());
            if let (Some(item), Some(view)) = (op["item"].as_str(), op["view"].as_str()) {
                *kept = Some(KeptView {
                    room: room.into(),
                    item: item.into(),
                    view: view.into(),
                    at: Instant::now(),
                });
            } else if kept
                .as_ref()
                .is_some_and(|v| v.room == room && op["item"].as_str() == Some(v.item.as_str()))
            {
                *kept = None;
            }
            return String::new();
        }
        if op["op"] == "inbox" && op["action"] == "close" {
            let mut kept = self.kept_view.lock().unwrap_or_else(|e| e.into_inner());
            if kept.as_ref().is_some_and(|v| {
                v.room == room
                    && op["item"].as_str() == Some(v.item.as_str())
                    && op["view"].as_str() == Some(v.view.as_str())
            }) {
                *kept = None;
            }
        }
        use base64::Engine;
        let mut raw = [0u8; 16];
        getrandom::getrandom(&mut raw).expect("the system random source failed");
        let id = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        let inbox = op["op"] == "inbox"
            && !matches!(op["action"].as_str(), Some("close" | "seen" | "keep"));
        let mut cs = self.commands();
        cs.push(Command {
            room: room.into(),
            id: id.clone(),
            op,
            out: false,
            written: false,
        });
        if inbox {
            self.inbox_after
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push_back(InboxCatchup {
                    id: id.clone(),
                    room: room.into(),
                    done: false,
                    copied: false,
                });
        }
        id
    }

    fn visible_view(&self, room: &str, now: Instant) -> Option<serde_json::Value> {
        let kept = self.kept_view.lock().unwrap_or_else(|e| e.into_inner());
        let view = kept.as_ref()?;
        (view.room == room && now.saturating_duration_since(view.at) < Duration::from_secs(30))
            .then(|| serde_json::json!({"item":view.item, "view":view.view}))
    }

    fn forget_view(&self) {
        *self.kept_view.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// A completed Inbox command keeps asking for a copy read after its receipt,
    /// until that copy arrives. Keep the marker across socket reconnects.
    fn next_inbox_after(&self, room: &str) -> Option<String> {
        self.next_inbox_after_with(room, || {})
    }

    fn next_inbox_after_with(&self, room: &str, pending_taken: impl FnOnce()) -> Option<String> {
        let received = self.mirrored().inbox_receipts.clone();
        // Keep a concurrent enqueue or settlement out until marker pruning finishes.
        let commands = self.commands();
        let pending: Vec<String> = commands.iter().map(|c| c.id.clone()).collect();
        pending_taken();
        let recent: Vec<String> = self
            .settled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(id, _, _)| id.clone())
            .collect();
        let mut after = self.inbox_after.lock().unwrap_or_else(|e| e.into_inner());
        after.retain_mut(|marker| {
            if received.contains(&marker.id) {
                marker.copied = true;
            }
            // Unreceived copies outlive the command history. Keep only recent delivered
            // markers, so a mirror reset can recover them without retaining them forever.
            marker.room == room
                && (pending.contains(&marker.id)
                    || (marker.done && (!marker.copied || recent.contains(&marker.id))))
        });
        after
            .iter()
            .find(|marker| marker.done && !received.contains(&marker.id))
            .map(|marker| marker.id.clone())
    }

    /// Queue a read of older messages. The page waits for one at a time, so an earlier read is
    /// dropped, answered or not.
    pub fn read(&self, room: &str, op: serde_json::Value) -> String {
        self.drop_reads(|_| true);
        self.command(room, op)
    }

    /// The page no longer waits for read `id`: its answer isn't kept, nor taken in if it comes later.
    pub fn drop_read(&self, id: &str) {
        self.drop_reads(|r| r == id);
    }

    fn drop_reads(&self, which: impl Fn(&str) -> bool) {
        let mut cs = self.commands();
        cs.retain(|c| c.op["op"] != "message" || !which(&c.id));
        self.settled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(id, ack, _)| !has_messages(ack) || !which(id));
    }

    /// Where the command `id` is; `None` once it was withdrawn or dropped with its pairing. The
    /// messages a read brought are handed over here once, and not kept.
    pub fn command_state(&self, id: &str) -> Option<CommandState> {
        // Both locks, in `settle`'s order, so a command being settled is found in one or the other.
        let cs = self.commands();
        if let Some(c) = cs.iter().find(|c| c.id == id) {
            return Some(match (c.out, c.written) {
                (_, true) => CommandState::Sent,
                (true, false) => CommandState::Leaving,
                (false, false) => CommandState::Queued,
            });
        }
        let mut settled = self.settled.lock().unwrap_or_else(|e| e.into_inner());
        let at = settled.iter().position(|(s, _, _)| s == id)?;
        if has_messages(&settled[at].1) {
            let (_, ack, report) = settled.remove(at)?;
            return Some(CommandState::Acked { ack, report });
        }
        let (_, ack, report) = &settled[at];
        Some(CommandState::Acked {
            ack: ack.clone(),
            report: report.clone(),
        })
    }

    /// Take back a command that hasn't left the phone. False once it has: the relay holds it.
    pub fn withdraw(&self, id: &str) -> bool {
        let mut cs = self.commands();
        let before = cs.len();
        cs.retain(|c| c.id != id || c.out);
        let withdrawn = cs.len() != before;
        if withdrawn {
            self.inbox_after
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|marker| marker.id != id);
        }
        withdrawn
    }

    fn commands(&self) -> std::sync::MutexGuard<'_, Vec<Command>> {
        self.commands.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The ids of the commands for `room` not yet written on this connection (`sent` is per connection).
    fn unsent(&self, room: &str, sent: &[String]) -> Vec<String> {
        self.commands()
            .iter()
            .filter(|c| c.room == room && !sent.contains(&c.id))
            .map(|c| c.id.clone())
            .collect()
    }

    /// About to write command `id`: marks it out (no withdrawing it from here on) and
    /// returns its sealed frame, and whether this is its first write; `None` when it was
    /// withdrawn or settled meanwhile.
    fn take_out(&self, id: &str, room: &str, key: &RoomKey) -> Option<(String, bool)> {
        let mut cs = self.commands();
        let c = cs.iter_mut().find(|c| c.id == id)?;
        let first = !std::mem::replace(&mut c.out, true);
        let body = key.seal(
            Sender::Remote,
            "control",
            room,
            &c.id,
            c.op.to_string().as_bytes(),
        );
        Some((
            serde_json::json!({"type": "control", "body": body}).to_string(),
            first,
        ))
    }

    /// Command `id` was written. True the first time.
    fn wrote(&self, id: &str) -> bool {
        let mut cs = self.commands();
        match cs.iter_mut().find(|c| c.id == id) {
            Some(c) => !std::mem::replace(&mut c.written, true),
            None => false,
        }
    }

    /// Unpaired: nothing queued for that pairing may go to a later one, and no
    /// answer about it is read back.
    pub fn forget_commands(&self) {
        self.forget_view();
        let mut cs = self.commands();
        cs.clear();
        self.settled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        self.inbox_after
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }

    /// The kind of command `id`, which the Mac hasn't answered yet.
    fn kind(&self, id: &str) -> Option<String> {
        let cs = self.commands();
        let op = &cs.iter().find(|c| c.id == id)?.op["op"];
        op.as_str().map(String::from)
    }

    /// The Mac answered: the command is settled and its ack kept. True when it was one of ours.
    fn settle(&self, id: &str, ack: &serde_json::Value) -> bool {
        let mut cs = self.commands();
        let before = cs.len();
        cs.retain(|c| c.id != id);
        if cs.len() == before {
            return false;
        }
        // Still holding `commands`: `command_state` never sees it in neither place.
        let mut settled = self.settled.lock().unwrap_or_else(|e| e.into_inner());
        settled.push_back((id.into(), ack.clone(), None));
        while settled.len() > SETTLED_MAX {
            settled.pop_front();
        }
        let mut after = self.inbox_after.lock().unwrap_or_else(|e| e.into_inner());
        if ack["status"] == "done" {
            if let Some(marker) = after.iter_mut().find(|marker| marker.id == id) {
                marker.done = true;
            }
        } else {
            after.retain(|marker| marker.id != id);
        }
        true
    }

    /// The Mac's stop report for settled command `id`. True the first time: a repeat (the
    /// relay replaying its backlog) is not news.
    fn report(&self, id: &str, report: &serde_json::Value) -> bool {
        let mut settled = self.settled.lock().unwrap_or_else(|e| e.into_inner());
        match settled.iter_mut().find(|(s, _, _)| s == id) {
            Some((_, _, r @ None)) => {
                *r = Some(report.clone());
                true
            }
            _ => false,
        }
    }

    /// What the Mac has said, for a page that just opened or missed events.
    pub fn mirror(&self) -> Mirror {
        self.mirrored().clone()
    }

    fn mirrored(&self) -> std::sync::MutexGuard<'_, Mirror> {
        self.mirror.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn view(&self) -> Option<View> {
        self.view.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    fn take_wake(&self) -> bool {
        std::mem::take(&mut *self.woken.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// Wait for a wake, or `until` passes.
    fn park(&self, until: Option<Duration>) {
        let mut woken = self.woken.lock().unwrap_or_else(|e| e.into_inner());
        let deadline = until.map(|d| Instant::now() + d);
        while !*woken && !self.stopped() {
            match deadline {
                None => woken = self.bell.wait(woken).unwrap_or_else(|e| e.into_inner()),
                Some(d) => {
                    let left = d.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return;
                    }
                    woken = self
                        .bell
                        .wait_timeout(woken, left)
                        .unwrap_or_else(|e| e.into_inner())
                        .0;
                }
            }
        }
        *woken = false;
    }
}

/// Keep the phone connected to its Mac until `link.stop()`.
pub fn run(
    link: &Link,
    target: &dyn Fn() -> Result<Option<Target>, String>,
    tokens: &dyn Tokens,
    emit: &dyn Fn(Update),
) {
    let show = |v: View| {
        let mut cur = link.view.lock().unwrap_or_else(|e| e.into_inner());
        if cur.as_ref() != Some(&v) {
            *cur = Some(v.clone());
            drop(cur);
            emit(Update::View(v));
        }
    };
    let mut backoff = Duration::from_secs(1);
    let mut keychain_failed = false;
    // The name the page last showed, for when the pairing can't be read to say it.
    let mut last_mac = String::from("your Mac");
    // The token was just refreshed: a second refusal is about who, not the token.
    let mut fresh = false;
    // This run's place on the relay: (room, last seq seen).
    let mut place = (String::new(), 0u64);
    // What another Mac said, or one no longer paired, isn't shown.
    let forget_mirror = || {
        let cleared = {
            let mut m = link.mirrored();
            (!m.is_empty()).then(|| {
                m.clear();
                m.clone()
            })
        };
        // Not under the lock: the page may read `control_state` in answer.
        if let Some(m) = cleared {
            emit(Update::Mirror(Box::new(m)));
        }
    };
    while !link.stopped() {
        let t = match target() {
            Ok(Some(t)) => {
                // The Keychain's backoff isn't the relay's: start the relay's afresh.
                if std::mem::take(&mut keychain_failed) {
                    backoff = Duration::from_secs(1);
                }
                t
            }
            Ok(None) => {
                link.forget_commands();
                forget_mirror();
                // Pairing the same Mac again catches up from the start.
                place = (String::new(), 0);
                last_mac = String::from("your Mac");
                show(View::Unpaired);
                link.park(None);
                continue;
            }
            // The Keychain couldn't be read (the phone is locked, say): not "unpaired".
            Err(e) => {
                eprintln!("yoke: reading the pairing: {e}");
                show(View::Offline {
                    mac: last_mac.clone(),
                });
                keychain_failed = true;
                link.park(Some(backoff));
                backoff = (backoff * 2).min(BACKOFF_MAX);
                continue;
            }
        };
        if place.0 != t.room {
            place = (t.room.clone(), 0);
            forget_mirror();
        }
        // Commands for a Mac this phone is no longer paired with go nowhere.
        link.commands().retain(|c| c.room == t.room);
        let mac = t.name();
        last_mac.clone_from(&mac);
        let token = match tokens.token(fresh) {
            Ok(tok) => tok,
            Err(AuthError::SignedOut | AuthError::NotConfigured) => {
                link.forget_view();
                show(View::SignedOut { mac });
                link.park(None);
                continue;
            }
            Err(_) => {
                show(View::Offline { mac });
                link.park(Some(backoff));
                backoff = (backoff * 2).min(BACKOFF_MAX);
                continue;
            }
        };
        show(View::Connecting { mac: mac.clone() });
        let mut greeted = false;
        // Frames folded in since the page last heard, and when it last did.
        let (mut unsaid, mut said) = (false, Instant::now());
        let publish = |unsaid: &mut bool, said: &mut Instant| {
            if std::mem::take(unsaid) {
                *said = Instant::now();
                emit(Update::Mirror(Box::new(link.mirror())));
            }
        };
        let end = session(link, &t, &token, &mut place.1, &mut |i| match i {
            // In the room; "connected" waits until the Mac itself is heard.
            Incoming::Hello => greeted = true,
            Incoming::Incompatible => show(View::Incompatible { mac: mac.clone() }),
            Incoming::Mac(true) => show(View::Connected { mac: mac.clone() }),
            Incoming::Mac(false) => show(View::Away { mac: mac.clone() }),
            Incoming::Idle => publish(&mut unsaid, &mut said),
            // The relay lost its backlog, closes included: start over from what the Mac
            // sends again when it comes back (its roster, boards and open asks).
            Incoming::Restarted => forget_mirror(),
            // `session` keeps the beat to itself.
            Incoming::Present(_) => {}
            Incoming::Frame(f) if f.kind == "ack" => {
                let ack = &f.body["ack"];
                if let Some(id) = f.body["id"].as_str() {
                    // The report comes in a second ack for an id this phone already settled.
                    let taken = matches!(ack["status"].as_str(), Some("done" | "already_handled"))
                        .then(|| link.kind(id))
                        .flatten();
                    let settled = ack["status"].is_string() && link.settle(id, ack);
                    if let Some(op) = taken {
                        emit(Update::Taken { op });
                    }
                    let reported =
                        is_report(&f.body["stopped"]) && link.report(id, &f.body["stopped"]);
                    if settled && has_messages(ack) {
                        // Only that they are here: the page takes them with `command_state`.
                        emit(Update::Command {
                            id: id.into(),
                            state: CommandState::Acked {
                                ack: serde_json::json!({"status": "found"}),
                                report: None,
                            },
                        });
                    } else if settled || reported {
                        if let Some(state) = link.command_state(id) {
                            emit(Update::Command {
                                id: id.into(),
                                state,
                            });
                        }
                    }
                }
            }
            Incoming::Out(id, state) => emit(Update::Command { id, state }),
            Incoming::Frame(f) => {
                unsaid |= link.mirrored().apply(&f);
                if said.elapsed() >= PUBLISH_EVERY {
                    publish(&mut unsaid, &mut said);
                }
            }
        })
        .unwrap_or(End::Retry);
        publish(&mut unsaid, &mut said);
        if greeted {
            backoff = Duration::from_secs(1);
        }
        let was_fresh = std::mem::take(&mut fresh);
        match end {
            End::Woken => {}
            End::Stopped => return,
            End::Token(4001) if was_fresh => {
                show(View::Mismatch { mac });
                link.park(None);
            }
            End::Token(_) if !was_fresh => fresh = true,
            End::NotMember => {
                show(View::Removed { mac });
                link.park(None);
            }
            End::Retired => {
                show(View::Retired { mac });
                link.park(None);
            }
            End::Deleted => {
                show(View::Deleted { mac });
                link.park(None);
            }
            End::Token(_) | End::Retry => {
                show(View::Offline { mac });
                link.park(Some(backoff));
                backoff = (backoff * 2).min(BACKOFF_MAX);
            }
        }
    }
}

type Socket = tungstenite::WebSocket<MaybeTlsStream<TcpStream>>;

fn nonce() -> u64 {
    let mut raw = [0u8; 8];
    getrandom::getrandom(&mut raw).expect("the system random source failed");
    u64::from_le_bytes(raw)
}

fn connect(url: &str) -> Result<Socket, String> {
    let uri: tungstenite::http::Uri = url.parse().map_err(|_| "bad relay address")?;
    let host = uri.host().ok_or("bad relay address")?;
    let port = uri
        .port_u16()
        .unwrap_or(if uri.scheme_str() == Some("wss") {
            443
        } else {
            80
        });
    let mut last = String::from("the relay's address didn't resolve");
    let mut tcp = None;
    for addr in (host, port).to_socket_addrs().map_err(|e| e.to_string())? {
        match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last = e.to_string(),
        }
    }
    let tcp = tcp.ok_or(last)?;
    tcp.set_read_timeout(Some(CONNECT_TIMEOUT))
        .and_then(|()| tcp.set_write_timeout(Some(CONNECT_TIMEOUT)))
        .map_err(|e| e.to_string())?;
    let (mut ws, _) = tungstenite::client_tls(url, tcp).map_err(|e| e.to_string())?;
    match ws.get_mut() {
        MaybeTlsStream::Plain(s) => s.set_read_timeout(Some(READ_EVERY)),
        MaybeTlsStream::Rustls(s) => s.get_ref().set_read_timeout(Some(READ_EVERY)),
        _ => Ok(()),
    }
    .map_err(|e| e.to_string())?;
    Ok(ws)
}

/// One connection, from the auth frame to its end.
fn session(
    link: &Link,
    t: &Target,
    token: &str,
    last_seq: &mut u64,
    on: &mut dyn FnMut(Incoming),
) -> Result<End, String> {
    let key = RoomKey::decode(&t.key).ok_or("the saved pairing key is damaged")?;
    let mut reader = Reader {
        room: t.room.clone(),
        key,
        last_seq: *last_seq,
    };
    let mut ws = connect(&t.url())?;
    let auth = serde_json::json!({"type": "auth", "token": token, "device": "remote", "since": reader.last_seq});
    ws.send(Message::text(auth.to_string()))
        .map_err(|e| e.to_string())?;
    let (mut heard, mut pinged) = (Instant::now(), Instant::now());
    // Commands go out once the relay has let this connection in, each once per connection.
    let (mut greeted, mut sent) = (false, Vec::new());
    // When the relay let this connection in, when the Mac last answered, and what the page was told.
    let (mut let_in, mut mac_beat, mut mac_here) = (None::<Instant>, None::<Instant>, None);
    // The nonces asked and not yet answered, oldest first, with when each went.
    let mut asked: std::collections::VecDeque<(u64, Instant)> = Default::default();
    // Its own clock: an answer drains `asked` but must not bring the next ask forward.
    let mut next_ask = Instant::now();
    let mut incompatible = false;
    loop {
        if greeted && Instant::now() >= next_ask {
            asked.retain(|(_, at)| at.elapsed() < HOST_GONE_AFTER);
            let n = nonce();
            asked.push_back((n, Instant::now()));
            next_ask = Instant::now() + ASK_MAC_EVERY;
            let version = link.mirrored().inbox_version.clone();
            let after = link.next_inbox_after(&t.room);
            let view = link.visible_view(&t.room, Instant::now());
            let plain = serde_json::json!({"remote": "online", "n": n, "inbox_version":version, "inbox_after":after, "inbox_view":view}).to_string();
            let body = reader.key.seal(
                Sender::Remote,
                "presence",
                &t.room,
                "remote",
                plain.as_bytes(),
            );
            let ask = serde_json::json!({"type": "presence", "body": body});
            ws.send(Message::text(ask.to_string()))
                .map_err(|e| e.to_string())?;
        }
        if let Some(at) = let_in.filter(|_| !incompatible) {
            let here = mac_beat.is_some_and(|b| b.elapsed() < HOST_GONE_AFTER);
            if (here || at.elapsed() >= AWAY_AFTER) && mac_here != Some(here) {
                mac_here = Some(here);
                on(Incoming::Mac(here));
            }
        }
        if greeted && !incompatible {
            for id in link.unsent(&t.room, &sent) {
                let Some((frame, first)) = link.take_out(&id, &t.room, &reader.key) else {
                    continue;
                };
                sent.push(id.clone());
                if first {
                    on(Incoming::Out(id.clone(), CommandState::Leaving));
                }
                ws.send(Message::text(frame)).map_err(|e| e.to_string())?;
                if link.wrote(&id) {
                    on(Incoming::Out(id, CommandState::Sent));
                }
            }
        }
        if link.stopped() || link.take_wake() {
            let _ = ws.close(None);
            let _ = ws.flush();
            return Ok(if link.stopped() {
                End::Stopped
            } else {
                End::Woken
            });
        }
        if heard.elapsed() >= DEAD_AFTER {
            return Ok(End::Retry);
        }
        if pinged.elapsed() >= PING_EVERY {
            pinged = Instant::now();
            ws.send(Message::Ping(Vec::new()))
                .map_err(|e| e.to_string())?;
        }
        match ws.read() {
            Ok(Message::Text(text)) => {
                heard = Instant::now();
                let got = reader.on_text(&text);
                *last_seq = reader.last_seq;
                // The relay replays from the `since` this connection sent: ask again from 0.
                if matches!(got, Some(Incoming::Restarted)) {
                    on(Incoming::Restarted);
                    let _ = ws.close(None);
                    let _ = ws.flush();
                    return Ok(End::Woken);
                }
                if matches!(got, Some(Incoming::Incompatible)) {
                    incompatible = true;
                    mac_beat = None;
                    mac_here = None;
                    on(Incoming::Incompatible);
                    continue;
                }
                if let Some(Incoming::Present(n)) = got {
                    // Each nonce counts once: it and every older ask are done with.
                    if let Some(i) = asked.iter().position(|(a, _)| *a == n) {
                        asked.drain(..=i);
                        mac_beat = Some(Instant::now());
                        incompatible = false;
                    }
                    continue;
                }
                if matches!(got, Some(Incoming::Hello)) && !greeted {
                    greeted = true;
                    let_in = Some(Instant::now());
                }
                if let Some(i) = got {
                    let before = link.next_inbox_after(&t.room);
                    on(i);
                    let after = link.next_inbox_after(&t.room);
                    if before != after && after.is_some() {
                        next_ask = Instant::now();
                    }
                }
            }
            Ok(Message::Close(c)) => return Ok(ended(c.map(|c| u16::from(c.code)))),
            Ok(_) => heard = Instant::now(),
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                on(Incoming::Idle)
            }
            Err(_) => return Ok(End::Retry),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::sync::Arc;

    const ROOM: &str = "0123456789abcdef0123456789abcdef";

    /// One accepted connection: its auth frame, and the socket to script.
    type Conn = (serde_json::Value, tungstenite::WebSocket<TcpStream>);

    /// A relay on 127.0.0.1 that hands each connection, after its auth frame, to the test.
    fn relay() -> (String, mpsc::Receiver<Conn>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let mut ws = tungstenite::accept(s).unwrap();
                let Ok(Message::Text(t)) = ws.read() else {
                    continue;
                };
                if tx.send((serde_json::from_str(&t).unwrap(), ws)).is_err() {
                    return;
                }
            }
        });
        (url, rx)
    }

    struct FakeTokens(Mutex<Vec<bool>>, Result<String, AuthError>);

    impl Tokens for FakeTokens {
        fn token(&self, fresh: bool) -> Result<String, AuthError> {
            self.0.lock().unwrap().push(fresh);
            self.1.clone()
        }
    }

    struct Phone {
        link: Arc<Link>,
        views: mpsc::Receiver<View>,
        mirrors: mpsc::Receiver<Mirror>,
        acks: mpsc::Receiver<(String, CommandState)>,
        taken: mpsc::Receiver<String>,
        tokens: Arc<FakeTokens>,
        key: RoomKey,
    }

    impl Phone {
        fn start(relay: &str, signed_in: bool) -> Phone {
            let key = RoomKey::decode("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8").unwrap();
            let link = Arc::new(Link::default());
            let tokens = Arc::new(FakeTokens(
                Mutex::new(Vec::new()),
                if signed_in {
                    Ok("tok".into())
                } else {
                    Err(AuthError::SignedOut)
                },
            ));
            let (vt, views) = mpsc::channel();
            let (mt, mirrors) = mpsc::channel();
            let (at, acks) = mpsc::channel();
            let (tt, taken) = mpsc::channel();
            let target = Target {
                relay: relay.into(),
                room: ROOM.into(),
                key: key.encode(),
                mac: Some("imac".into()),
            };
            let (l, tk) = (Arc::clone(&link), Arc::clone(&tokens));
            std::thread::spawn(move || {
                run(
                    &l,
                    &|| Ok(Some(target.clone())),
                    tk.as_ref(),
                    &|u| match u {
                        Update::View(v) => {
                            let _ = vt.send(v);
                        }
                        Update::Mirror(m) => {
                            let _ = mt.send(*m);
                        }
                        Update::Command { id, state } => {
                            let _ = at.send((id, state));
                        }
                        Update::Taken { op } => {
                            let _ = tt.send(op);
                        }
                    },
                )
            });
            Phone {
                link,
                acks,
                taken,
                views,
                mirrors,
                tokens,
                key,
            }
        }

        fn view(&self) -> View {
            self.views.recv_timeout(Duration::from_secs(5)).unwrap()
        }

        /// The next copy of the mirror the page is sent.
        fn mirror(&self) -> Mirror {
            self.mirrors.recv_timeout(Duration::from_secs(5)).unwrap()
        }

        fn sealed(&self, seq: u64, device: &str, kind: &str, v: serde_json::Value) -> Message {
            let body = self.key.seal(
                if device == "host" {
                    Sender::Host
                } else {
                    Sender::Remote
                },
                kind,
                ROOM,
                "id1",
                v.to_string().as_bytes(),
            );
            Message::text(
                serde_json::json!({"v": 1, "seq": seq, "from": "user_me", "device": device, "type": kind, "body": body})
                    .to_string(),
            )
        }
    }

    fn mac() -> String {
        "imac".into()
    }

    /// The Mac's answer to the phone's ask `n`, as the relay passes it on: no seq.
    fn said(key: &RoomKey, n: u64) -> Message {
        let plain = serde_json::json!({"host": "online", "n": n}).to_string();
        let body = key.seal(Sender::Host, "presence", ROOM, "host", plain.as_bytes());
        Message::text(
            serde_json::json!({"v": 1, "from": "user_me", "device": "host", "type": "presence", "body": body})
                .to_string(),
        )
    }

    /// The nonce of the phone's latest ask whether the Mac is there.
    fn latest_ask(key: &RoomKey, ws: &mut tungstenite::WebSocket<TcpStream>) -> u64 {
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(50)))
            .unwrap();
        let mut n = None;
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            match ws.read() {
                Ok(Message::Text(t)) => {
                    let f: serde_json::Value = serde_json::from_str(&t).unwrap();
                    if f["type"] == "presence" {
                        let (_, plain) = key
                            .open(
                                Sender::Remote,
                                "presence",
                                ROOM,
                                f["body"].as_str().unwrap(),
                            )
                            .unwrap();
                        let ask: serde_json::Value = serde_json::from_slice(&plain).unwrap();
                        assert_eq!(ask["remote"], "online");
                        n = ask["n"].as_u64();
                    }
                }
                Ok(_) => {}
                // Drained: the last ask read is the freshest.
                Err(_) if n.is_some() => break,
                Err(_) => assert!(Instant::now() < until, "the phone never asked"),
            }
        }
        ws.get_ref().set_read_timeout(None).unwrap();
        n.unwrap()
    }

    /// Answer the phone's latest ask, as the Mac does.
    fn answer(key: &RoomKey, ws: &mut tungstenite::WebSocket<TcpStream>) {
        let n = latest_ask(key, ws);
        ws.send(said(key, n)).unwrap();
    }

    /// Nothing but the phone's asks for the Mac comes within `wait` ms.
    fn nothing_but_its_asks(ws: &mut tungstenite::WebSocket<TcpStream>, wait: u64) {
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        let until = Instant::now() + Duration::from_millis(wait);
        while Instant::now() < until {
            if let Ok(Message::Text(t)) = ws.read() {
                let f: serde_json::Value = serde_json::from_str(&t).unwrap();
                assert_eq!(f["type"], "presence", "only its asks were sent: {t}");
            }
        }
    }

    fn hello(ws: &mut tungstenite::WebSocket<TcpStream>) {
        ws.send(Message::text(
            r#"{"v":1,"type":"hello","role":"remote","host":"user_me","seq":9}"#,
        ))
        .unwrap();
    }

    fn close(ws: &mut tungstenite::WebSocket<TcpStream>, code: u16) {
        use tungstenite::protocol::frame::{coding::CloseCode, CloseFrame};
        ws.close(Some(CloseFrame {
            code: CloseCode::from(code),
            reason: "".into(),
        }))
        .unwrap();
        let _ = ws.flush();
    }

    #[test]
    fn consumed_legacy_history_cannot_reopen_the_version_warning() {
        let mut reader = Reader {
            room: "r".into(),
            key: RoomKey::random(),
            last_seq: 0,
        };
        let body = reader.key.seal(Sender::Host, "event", "r", "e10", b"{}");
        let current =
            serde_json::json!({"type":"event", "seq":10, "device":"host", "body":body}).to_string();
        assert!(matches!(reader.on_text(&current), Some(Incoming::Frame(_))));
        let old = serde_json::json!({"type":"event", "seq":9, "device":"host", "body":format!("e9.{}", "AA".repeat(40))}).to_string();
        assert!(reader.on_text(&old).is_none());
        assert_eq!(reader.last_seq, 10);
    }

    #[test]
    fn incompatible_link_stays_explicit_until_a_fresh_host_heartbeat() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        struct StopOnDrop(Arc<Link>);
        impl Drop for StopOnDrop {
            fn drop(&mut self) {
                self.0.stop();
            }
        }
        let _stop = StopOnDrop(Arc::clone(&p.link));
        assert_eq!(p.view(), View::Connecting { mac: mac() });
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        let _ = latest_ask(&p.key, &mut ws);
        ws.send(Message::text(serde_json::json!({"type":"presence", "device":"host", "body":format!("host.{}", "AA".repeat(40))}).to_string())).unwrap();
        assert_eq!(p.view(), View::Incompatible { mac: mac() });
        assert!(
            p.views
                .recv_timeout(AWAY_AFTER + Duration::from_millis(200))
                .is_err(),
            "not overwritten by Away"
        );
        answer(&p.key, &mut ws);
        assert_eq!(p.view(), View::Connected { mac: mac() });
    }

    #[test]
    fn legacy_host_frame_is_not_consumed_as_history() {
        let mut reader = Reader {
            room: "r".into(),
            key: RoomKey::random(),
            last_seq: 0,
        };
        let old = serde_json::json!({"type":"event", "seq":10, "device":"host", "body":format!("e1.{}", "AA".repeat(40))}).to_string();
        assert!(matches!(reader.on_text(&old), Some(Incoming::Incompatible)));
        assert_eq!(reader.last_seq, 0);
    }

    #[test]
    fn reflected_remote_ciphertext_never_reaches_the_phone_mirror() {
        let key = RoomKey::random();
        let body = key.seal(
            Sender::Remote,
            "event",
            "r",
            "e1",
            br#"{"text":"forged host event"}"#,
        );
        let mut reader = Reader {
            room: "r".into(),
            key,
            last_seq: 0,
        };
        let reflected =
            serde_json::json!({"type":"event", "seq":1, "device":"host", "body":body}).to_string();
        assert!(reader.on_text(&reflected).is_none());
    }

    struct StopPhone(Arc<Link>);
    impl Drop for StopPhone {
        fn drop(&mut self) {
            self.0.stop();
        }
    }

    #[test]
    fn renewing_a_view_never_queues_a_durable_command_or_receipt() {
        let link = Link::default();
        let id = link.command(ROOM, serde_json::json!({"op":"inbox", "item":"task", "revision":"v1", "action":"keep", "view":"phone"}));
        assert!(
            link.command_state(&id).is_none(),
            "a renewal is presence, not a queued command"
        );
        assert!(link.commands().is_empty());
        assert!(link.settled.lock().unwrap().is_empty());
    }

    #[test]
    fn view_presence_is_scoped_recent_and_cleared_on_close_or_unpair() {
        let link = Link::default();
        let keep =
            serde_json::json!({"op":"inbox", "item":"task", "action":"keep", "view":"phone"});
        link.command(ROOM, keep.clone());
        assert!(link.visible_view(ROOM, Instant::now()).is_some());
        assert!(link.visible_view("other", Instant::now()).is_none());
        assert!(link
            .visible_view(ROOM, Instant::now() + Duration::from_secs(31))
            .is_none());
        link.command(
            ROOM,
            serde_json::json!({"op":"inbox", "item":"task", "action":"close", "view":"phone"}),
        );
        assert!(link.visible_view(ROOM, Instant::now()).is_none());
        link.command(ROOM, keep.clone());
        link.command(
            "other",
            serde_json::json!({"op":"inbox", "item":"task", "action":"keep", "view":null}),
        );
        assert!(link.visible_view(ROOM, Instant::now()).is_some());
        link.command(
            ROOM,
            serde_json::json!({"op":"inbox", "item":"task", "action":"keep", "view":null}),
        );
        assert!(link.visible_view(ROOM, Instant::now()).is_none());
        link.command(ROOM, keep);
        link.forget_commands();
        assert!(link.visible_view(ROOM, Instant::now()).is_none());
    }

    #[test]
    fn the_heartbeat_carries_the_visible_view_without_a_control_frame() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let _stop = StopPhone(Arc::clone(&p.link));
        p.link.command(ROOM, serde_json::json!({"op":"inbox", "item":"task", "revision":"v1", "action":"keep", "view":"phone"}));
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        hello(&mut ws);
        loop {
            if let Message::Text(t) = ws.read().unwrap() {
                let frame: serde_json::Value = serde_json::from_str(&t).unwrap();
                assert_ne!(
                    frame["type"], "control",
                    "renewal must not enter the retained backlog"
                );
                if frame["type"] == "presence" {
                    let (_, bytes) = p
                        .key
                        .open(
                            Sender::Remote,
                            "presence",
                            ROOM,
                            frame["body"].as_str().unwrap(),
                        )
                        .unwrap();
                    let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(
                        value["inbox_view"],
                        serde_json::json!({"item":"task", "view":"phone"})
                    );
                    break;
                }
            }
        }
        nothing_but_its_asks(&mut ws, 300);
    }

    #[test]
    fn replayed_acknowledgements_do_not_start_a_burst_of_presence_requests() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let _stop = StopPhone(Arc::clone(&p.link));
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        answer(&p.key, &mut ws);
        for i in 0..20 {
            ws.send(p.sealed(
                10 + i,
                "host",
                "ack",
                serde_json::json!({"id":format!("old-keep-{i}"), "ack":{"status":"done"}}),
            ))
            .unwrap();
        }
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(100)))
            .unwrap();
        let until = Instant::now() + ASK_MAC_EVERY * 2;
        let mut asks = 0;
        while Instant::now() < until {
            if let Ok(Message::Text(t)) = ws.read() {
                let frame: serde_json::Value = serde_json::from_str(&t).unwrap();
                if frame["type"] == "presence" {
                    asks += 1;
                }
            }
        }
        assert!(
            asks <= 3,
            "replayed receipts must not amplify Inbox transfers: {asks} asks"
        );
    }

    #[test]
    fn a_completed_inbox_command_gets_a_fresh_snapshot_after_reconnecting() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let id = p.link.command(ROOM, serde_json::json!({"op":"inbox", "item":"task", "revision":"v1", "action":"comment", "text":"My note"}));
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        assert_eq!(command(&p, &mut ws).0, id);
        ws.send(p.sealed(
            1,
            "host",
            "ack",
            serde_json::json!({"id":id, "ack":{"status":"done"}}),
        ))
        .unwrap();
        loop {
            let (_, state) = p.acks.recv_timeout(Duration::from_secs(5)).unwrap();
            if matches!(state, CommandState::Acked { .. }) {
                break;
            }
        }
        p.link.wake();
        drop(ws);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        ws.send(p.sealed(
            2,
            "host",
            "agents",
            serde_json::json!({"projects":[], "inbox_stream":true}),
        ))
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut requested = false;
        while Instant::now() < deadline {
            if let Message::Text(text) = ws.read().unwrap() {
                let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
                if frame["type"] != "presence" {
                    continue;
                }
                let (_, plain) = p
                    .key
                    .open(
                        Sender::Remote,
                        "presence",
                        ROOM,
                        frame["body"].as_str().unwrap(),
                    )
                    .unwrap();
                let asked: serde_json::Value = serde_json::from_slice(&plain).unwrap();
                ws.send(said(&p.key, asked["n"].as_u64().unwrap())).unwrap();
                if asked["inbox_after"] == id {
                    requested = true;
                    break;
                }
            }
        }
        assert!(
            requested,
            "a reconnect must ask for the completed command's catchup"
        );
        ws.send(p.sealed(0, "host", "presence", serde_json::json!({
            "inbox":{"version":"v2", "owner":"user_me", "parts":1, "after":id},
            "inbox_part":{"version":"v2", "index":0, "text":"[{\"id\":\"task\",\"body\":\"The saved note\"}]"}
        }))).unwrap();
        let mut m = p.mirror();
        while m.inbox.is_none() {
            m = p.mirror();
        }
        assert_eq!(m.inbox.unwrap()[0]["body"], "The saved note");
        assert!(
            m.inbox_receipts.contains(&id),
            "the completed command has a fresh snapshot marker"
        );
        p.link.stop();
    }

    #[test]
    fn inbox_burst_keeps_each_unreceived_marker_past_recent_command_history() {
        let link = Link::default();
        let ids: Vec<_> = (0..SETTLED_MAX + 2)
            .map(|i| {
                link.command(
                    "r",
                    serde_json::json!({"op":"inbox", "action":"open", "item":format!("task-{i}")}),
                )
            })
            .collect();
        for id in &ids {
            assert!(link.settle(id, &serde_json::json!({"status":"done"})));
            link.next_inbox_after("r");
        }
        link.mirrored().inbox_receipts.push(ids[0].clone());
        while let Some(id) = link.next_inbox_after("r") {
            link.mirrored().inbox_receipts.push(id);
        }
        for id in ids {
            assert!(link.mirrored().inbox_receipts.contains(&id), "each completed open must retain its tagged-copy request beyond recent command history: {id}");
        }
        for _ in 0..SETTLED_MAX {
            let id = link.command("r", serde_json::json!({"op":"stop"}));
            link.settle(&id, &serde_json::json!({"status":"done"}));
        }
        assert_eq!(link.next_inbox_after("r"), None);
        assert!(
            link.inbox_after.lock().unwrap().is_empty(),
            "delivered markers leave with their recent receipts"
        );
        let withdrawn = link.command("r", serde_json::json!({"op":"inbox", "action":"open"}));
        assert!(link.withdraw(&withdrawn));
        let failed = link.command("r", serde_json::json!({"op":"inbox", "action":"open"}));
        assert!(link.settle(&failed, &serde_json::json!({"status":"refused"})));
        assert_eq!(link.next_inbox_after("r"), None);
        assert!(
            link.inbox_after.lock().unwrap().is_empty(),
            "failed and withdrawn commands never wait for a copy"
        );
    }

    #[test]
    fn inbox_burst_delivers_every_tag_after_the_socket_reconnects() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let _stop = StopPhone(Arc::clone(&p.link));
        let ids: Vec<_> = (0..SETTLED_MAX + 2)
            .map(|i| {
                p.link.command(
                    ROOM,
                    serde_json::json!({"op":"inbox", "action":"open", "item":format!("task-{i}")}),
                )
            })
            .collect();
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        for id in &ids {
            assert_eq!(&command(&p, &mut ws).0, id);
        }
        for (i, id) in ids.iter().enumerate() {
            ws.send(p.sealed(
                i as u64 + 1,
                "host",
                "ack",
                serde_json::json!({"id":id, "ack":{"status":"done"}}),
            ))
            .unwrap();
        }
        let mut acked = std::collections::HashSet::new();
        while acked.len() < ids.len() {
            let (id, state) = p.acks.recv_timeout(Duration::from_secs(5)).unwrap();
            if matches!(state, CommandState::Acked { .. }) {
                acked.insert(id);
            }
        }
        p.link.wake();
        drop(ws);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        ws.send(Message::text(serde_json::json!({"v":1, "type":"hello", "role":"remote", "host":"user_me", "seq":ids.len() + 1}).to_string())).unwrap();
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let until = Instant::now() + Duration::from_secs(15);
        while p.link.mirror().inbox_receipts.len() < ids.len() && Instant::now() < until {
            let Message::Text(text) = (match ws.read() {
                Ok(message) => message,
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
                {
                    continue
                }
                Err(e) => panic!("{e}"),
            }) else {
                continue;
            };
            let frame: serde_json::Value = serde_json::from_str(&text).unwrap();
            if frame["type"] != "presence" {
                continue;
            }
            let (_, plain) = p
                .key
                .open(
                    Sender::Remote,
                    "presence",
                    ROOM,
                    frame["body"].as_str().unwrap(),
                )
                .unwrap();
            let asked: serde_json::Value = serde_json::from_slice(&plain).unwrap();
            ws.send(said(&p.key, asked["n"].as_u64().unwrap())).unwrap();
            if let Some(id) = asked["inbox_after"].as_str() {
                let version = format!("copy-{id}");
                ws.send(p.sealed(0, "host", "presence", serde_json::json!({"inbox":{"version":version, "owner":"user_me", "parts":1, "after":id}, "inbox_part":{"version":version, "index":0, "text":"[]"}}))).unwrap();
            }
        }
        let received = p.link.mirror().inbox_receipts;
        assert!(
            ids.iter().all(|id| received.contains(id)),
            "a reconnect must deliver all {} tagged copies beyond the recent history limit; got {}",
            ids.len(),
            received.len()
        );
    }

    #[test]
    fn inbox_catchup_waits_for_completion_and_survives_a_socket_or_mirror_reset() {
        let link = Link::default();
        let id = link.command("r", serde_json::json!({"op":"inbox", "action":"comment"}));
        assert_eq!(link.next_inbox_after("r"), None);
        assert!(link.settle(&id, &serde_json::json!({"status":"done"})));
        assert_eq!(link.next_inbox_after("r").as_deref(), Some(id.as_str()));
        link.mirrored().inbox_receipts.push(id.clone());
        assert_eq!(link.next_inbox_after("r"), None);
        link.mirrored().clear();
        assert_eq!(link.next_inbox_after("r").as_deref(), Some(id.as_str()));
        link.mirrored().inbox_receipts.push(id);
        let seen = link.command("r", serde_json::json!({"op":"inbox", "action":"seen"}));
        link.settle(&seen, &serde_json::json!({"status":"done"}));
        assert_eq!(
            link.next_inbox_after("r"),
            None,
            "read bookkeeping never starts another catchup"
        );
        let other = link.command(
            "old-room",
            serde_json::json!({"op":"inbox", "action":"open"}),
        );
        link.settle(&other, &serde_json::json!({"status":"done"}));
        assert_eq!(
            link.next_inbox_after("r"),
            None,
            "another pairing's receipt never reaches this Mac"
        );
    }

    #[test]
    fn a_command_arriving_during_catchup_keeps_its_receipt_marker() {
        let link = Arc::new(Link::default());
        let (ready_tx, ready_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let reader = Arc::clone(&link);
        let worker = std::thread::spawn(move || {
            reader.next_inbox_after_with("r", || {
                ready_tx.send(()).unwrap();
                resume_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            })
        });
        ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        // Exercise the gap if the reader released the command lock before pruning.
        let gap = link.commands.try_lock().is_ok();
        if !gap {
            resume_tx.send(()).unwrap();
        }
        let id = link.command("r", serde_json::json!({"op":"inbox", "action":"comment"}));
        if gap {
            resume_tx.send(()).unwrap();
        }
        worker.join().unwrap();
        assert!(link.settle(&id, &serde_json::json!({"status":"done"})));
        assert_eq!(
            link.next_inbox_after("r"),
            Some(id),
            "a newly queued command keeps its catchup marker"
        );
    }

    #[test]
    fn inbox_presence_parts_open_without_a_relay_sequence_or_changing_the_replay_cursor() {
        let key = RoomKey::random();
        let body = key.seal(Sender::Host, "presence", "r", "part", br#"{"inbox":{"version":"v1","owner":"me","parts":1},"inbox_part":{"version":"v1","index":0,"text":"[]"}}"#);
        let mut reader = Reader {
            room: "r".into(),
            key,
            last_seq: 42,
        };
        let wire = serde_json::json!({"type":"presence", "device":"host", "body":body}).to_string();
        assert!(
            matches!(reader.on_text(&wire), Some(Incoming::Frame(Opened { kind, .. })) if kind == "presence")
        );
        assert_eq!(reader.last_seq, 42);
    }

    #[test]
    fn it_joins_as_the_remote_opens_the_macs_frames_and_catches_up_from_its_place() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        assert_eq!(p.view(), View::Connecting { mac: mac() });
        let (auth, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            auth,
            serde_json::json!({"type": "auth", "token": "tok", "device": "remote", "since": 0})
        );
        hello(&mut ws);
        // In the room, but the Mac isn't heard yet: the phone asks for it and waits.
        answer(&p.key, &mut ws);
        assert_eq!(p.view(), View::Connected { mac: mac() });
        ws.send(p.sealed(
            3,
            "host",
            "agents",
            serde_json::json!({"projects": [{"id": "p1"}]}),
        ))
        .unwrap();
        // The phone's own frame, an old seq, and a frame sealed for another kind are skipped.
        ws.send(p.sealed(4, "remote", "control", serde_json::json!({})))
            .unwrap();
        ws.send(p.sealed(2, "host", "beads", serde_json::json!({"project": "p1"})))
            .unwrap();
        let mut forged = p.sealed(5, "host", "ask", serde_json::json!({}));
        if let Message::Text(t) = &mut forged {
            *t = t.replace("\"type\":\"ask\"", "\"type\":\"notify\"");
        }
        ws.send(forged).unwrap();
        ws.send(p.sealed(
            6,
            "host",
            "ask",
            serde_json::json!({"ask": {"id": "a1"}, "open": true}),
        ))
        .unwrap();
        let mut m = p.mirror();
        while m.asks.is_empty() {
            m = p.mirror();
        }
        assert_eq!(m.projects, Some(serde_json::json!([{"id": "p1"}])));
        assert_eq!(m.asks, [serde_json::json!({"id": "a1"})]);
        assert!(
            m.boards.is_empty(),
            "the old seq and the phone's own frame were skipped"
        );
        // A page that missed the events reads the same.
        assert_eq!(p.link.mirror(), m);
        // Coming back to the foreground connects again, from where it got to.
        p.link.wake();
        let (auth, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(auth["since"], 6);
        // A relay that started counting again: catch up on all it holds, from 0.
        ws.send(Message::text(r#"{"v":1,"type":"hello","seq":2}"#))
            .unwrap();
        let (auth, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(auth["since"], 0);
        hello(&mut ws);
        ws.send(p.sealed(
            1,
            "host",
            "beads",
            serde_json::json!({"project": "p1", "n": 1}),
        ))
        .unwrap();
        let cleared = p.mirror();
        assert_eq!(
            (cleared.projects, cleared.asks.len()),
            (None, 0),
            "what the relay lost isn't vouched for"
        );
        let m = p.mirror();
        assert_eq!(m.boards["p1"], serde_json::json!({"project": "p1", "n": 1}));
        assert!(m.version > cleared.version);
        p.link.stop();
    }

    #[test]
    fn connected_means_the_mac_is_there_and_it_turns_away_when_its_beat_stops() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        assert_eq!(p.view(), View::Connecting { mac: mac() });
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        // Not the Mac: another device echoing the phone's nonce, an echo sealed with another
        // key, and an answer to a nonce the phone never sent.
        let n = latest_ask(&p.key, &mut ws);
        let mut theirs = said(&p.key, n);
        if let Message::Text(t) = &mut theirs {
            *t = t.replace("\"device\":\"host\"", "\"device\":\"remote\"");
        }
        ws.send(theirs).unwrap();
        ws.send(said(&RoomKey::random(), n)).unwrap();
        ws.send(said(&p.key, n.wrapping_add(1))).unwrap();
        // The phone's own ask, relabelled by the relay as the Mac's.
        let plain = serde_json::json!({"remote": "online", "n": n}).to_string();
        let body = p
            .key
            .seal(Sender::Remote, "presence", ROOM, "remote", plain.as_bytes());
        ws.send(Message::text(
            serde_json::json!({"v": 1, "from": "user_me", "device": "host", "type": "presence", "body": body})
                .to_string(),
        ))
        .unwrap();
        let started = Instant::now();
        assert_eq!(p.view(), View::Away { mac: mac() }, "not heard: not there");
        assert!(
            started.elapsed() >= AWAY_AFTER / 2,
            "it waited for the Mac first"
        );
        let n = latest_ask(&p.key, &mut ws);
        ws.send(said(&p.key, n)).unwrap();
        assert_eq!(p.view(), View::Connected { mac: mac() });
        // The Mac quit, and the relay plays its last answer again and again: the phone
        // still finds it gone.
        let quiet = Instant::now();
        let away = loop {
            ws.send(said(&p.key, n)).unwrap();
            if let Ok(v) = p.views.recv_timeout(Duration::from_millis(200)) {
                break v;
            }
            assert!(
                quiet.elapsed() < Duration::from_secs(5),
                "a replay kept it connected"
            );
        };
        assert_eq!(away, View::Away { mac: mac() });
        let gone = quiet.elapsed();
        assert!(gone >= HOST_GONE_AFTER / 2, "{gone:?}");
        // An answer counted twice would have held it up to about twice as long.
        assert!(gone < HOST_GONE_AFTER * 7 / 5, "{gone:?}");
        answer(&p.key, &mut ws);
        assert_eq!(p.view(), View::Connected { mac: mac() });
        p.link.stop();
    }

    #[test]
    fn an_answered_ask_does_not_bring_the_next_one_forward() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        // The Mac answers every ask the moment it arrives.
        ws.get_ref()
            .set_read_timeout(Some(Duration::from_millis(20)))
            .unwrap();
        let (watch, mut asks) = (ASK_MAC_EVERY * 5, 0u32);
        let started = Instant::now();
        while started.elapsed() < watch {
            if let Ok(Message::Text(t)) = ws.read() {
                let f: serde_json::Value = serde_json::from_str(&t).unwrap();
                if f["type"] == "presence" {
                    asks += 1;
                    let (_, plain) = p
                        .key
                        .open(
                            Sender::Remote,
                            "presence",
                            ROOM,
                            f["body"].as_str().unwrap(),
                        )
                        .unwrap();
                    let ask: serde_json::Value = serde_json::from_slice(&plain).unwrap();
                    ws.send(said(&p.key, ask["n"].as_u64().unwrap())).unwrap();
                }
            }
        }
        // At most one ask per ASK_MAC_EVERY, however fast the answers come.
        assert!((2..=6).contains(&asks), "{asks} asks in {watch:?}");
        p.link.stop();
    }

    #[test]
    fn unpairing_forgets_what_the_mac_said_and_pairing_again_catches_up_from_the_start() {
        let (url, conns) = relay();
        let paired = Arc::new(AtomicBool::new(true));
        let link = Arc::new(Link::default());
        let key = RoomKey::random();
        let k = key.encode();
        let (mt, mirrors) = mpsc::channel();
        let (l, pd, u) = (Arc::clone(&link), Arc::clone(&paired), url.clone());
        std::thread::spawn(move || {
            let tokens = FakeTokens(Mutex::new(Vec::new()), Ok("tok".into()));
            let target = || {
                Ok(pd.load(Ordering::Relaxed).then(|| Target {
                    relay: u.clone(),
                    room: ROOM.into(),
                    key: k.clone(),
                    mac: None,
                }))
            };
            run(&l, &target, &tokens, &|up| {
                if let Update::Mirror(m) = up {
                    let _ = mt.send(*m);
                }
            })
        });
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        let ask = key.seal(
            Sender::Host,
            "ask",
            ROOM,
            "id1",
            br#"{"ask":{"id":"a1"},"open":true}"#,
        );
        ws.send(Message::text(
            serde_json::json!({"v": 1, "seq": 4, "device": "host", "type": "ask", "body": ask})
                .to_string(),
        ))
        .unwrap();
        let heard = mirrors.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(heard.asks.len(), 1);
        paired.store(false, Ordering::Relaxed);
        link.wake();
        let cleared = mirrors.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(cleared.asks.is_empty());
        assert!(
            cleared.version > heard.version,
            "a newer copy, so the page takes it"
        );
        assert_eq!(link.mirror(), cleared);
        paired.store(true, Ordering::Relaxed);
        link.wake();
        let (auth, _ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(auth["since"], 0);
        link.stop();
    }

    /// The next control frame the phone sent, opened: (id, op).
    fn command(
        p: &Phone,
        ws: &mut tungstenite::WebSocket<TcpStream>,
    ) -> (String, serde_json::Value) {
        loop {
            if let Message::Text(t) = ws.read().unwrap() {
                let f: serde_json::Value = serde_json::from_str(&t).unwrap();
                if f["type"] == "presence" {
                    continue;
                }
                assert_eq!(f["type"], "control");
                let (id, plain) = p
                    .key
                    .open(Sender::Remote, "control", ROOM, f["body"].as_str().unwrap())
                    .unwrap();
                return (id, serde_json::from_slice(&plain).unwrap());
            }
        }
    }

    #[test]
    fn a_command_goes_once_the_relay_lets_the_phone_in_and_again_until_the_mac_acks_it() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let id = p.link.command(ROOM, serde_json::json!({"op": "stop"}));
        assert_eq!(p.link.command_state(&id), Some(CommandState::Queued));
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        assert_eq!(
            command(&p, &mut ws),
            (id.clone(), serde_json::json!({"op": "stop"}))
        );
        assert_eq!(
            p.acks.recv_timeout(Duration::from_secs(5)).unwrap(),
            (id.clone(), CommandState::Leaving)
        );
        assert_eq!(
            p.acks.recv_timeout(Duration::from_secs(5)).unwrap(),
            (id.clone(), CommandState::Sent)
        );
        assert!(p.taken.try_recv().is_err(), "sent isn't taken");
        // Out of the phone: the relay will hand it to the Mac, so it can't be taken back.
        assert!(!p.link.withdraw(&id));
        assert_eq!(p.link.command_state(&id), Some(CommandState::Sent));
        // Dropped before the Mac answered: the next connection sends it again, same id.
        drop(ws);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        assert_eq!(command(&p, &mut ws).0, id);
        // An ack for an id the phone never sent isn't passed on; this one's is.
        let ack = |id: &str, seq| {
            p.sealed(
                seq,
                "host",
                "ack",
                serde_json::json!({"id": id, "ack": {"status": "done"}}),
            )
        };
        ws.send(ack("someone-elses", 5)).unwrap();
        ws.send(ack(&id, 6)).unwrap();
        let acked = CommandState::Acked {
            ack: serde_json::json!({"status": "done"}),
            report: None,
        };
        assert_eq!(
            p.acks.recv_timeout(Duration::from_secs(5)).unwrap(),
            (id.clone(), acked.clone())
        );
        assert!(p.acks.try_recv().is_err(), "sent once, acked once");
        // A page that missed the event reads the answer back.
        assert_eq!(p.link.command_state(&id), Some(acked));
        assert_eq!(p.link.command_state("someone-elses"), None);
        // After the stop pass the Mac acks the same id again, with where it left the swarms.
        let report = serde_json::json!({
            "settled": true,
            "checked": true,
            "stopping": [],
            "not_stopped": [{"name": "b", "host": "box"}],
            "finishing": ["a pull request's move"],
        });
        let reported = |seq| {
            p.sealed(
                seq,
                "host",
                "ack",
                serde_json::json!({"id": id, "ack": {"status": "done"}, "stopped": report.clone()}),
            )
        };
        // A report the page couldn't read is dropped, not passed on.
        for (seq, bad) in [
            (7, serde_json::json!({"settled": true})),
            (
                8,
                serde_json::json!({"settled": true, "checked": true, "stopping": [], "not_stopped": [{"name": "", "host": null}]}),
            ),
            (
                9,
                serde_json::json!({"settled": true, "checked": true, "stopping": [], "not_stopped": [], "finishing": "a move"}),
            ),
            (
                10,
                serde_json::json!({"settled": true, "checked": true, "stopping": [], "not_stopped": [], "finishing": [""]}),
            ),
        ] {
            ws.send(p.sealed(
                seq,
                "host",
                "ack",
                serde_json::json!({"id": id, "ack": {"status": "done"}, "stopped": bad}),
            ))
            .unwrap();
        }
        ws.send(reported(11)).unwrap();
        let with_report = CommandState::Acked {
            ack: serde_json::json!({"status": "done"}),
            report: Some(report.clone()),
        };
        assert_eq!(
            p.acks.recv_timeout(Duration::from_secs(5)).unwrap(),
            (id.clone(), with_report.clone())
        );
        assert_eq!(p.link.command_state(&id), Some(with_report));
        // A replay of the report is not news.
        ws.send(reported(12)).unwrap();
        ws.send(ack("someone-elses", 13)).unwrap();
        assert!(p.acks.recv_timeout(Duration::from_millis(300)).is_err());
        assert_eq!(
            p.taken.try_iter().collect::<Vec<_>>(),
            ["stop"],
            "taken once, reports or not"
        );
        // Settled: a new connection has nothing to send.
        p.link.wake();
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        nothing_but_its_asks(&mut ws, 600);
        p.link.stop();
    }

    #[test]
    fn only_what_the_mac_took_is_said_to_be_taken_and_by_its_kind_alone() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        for (seq, op, status, taken) in [
            (5, "stop", "refused", false),
            (6, "send", "refused", false),
            (7, "send", "done", true),
            (8, "stop", "done", true),
            (9, "send", "already_handled", true),
            (10, "stop", "already_handled", true),
        ] {
            let id = p.link.command(ROOM, serde_json::json!({"op": op}));
            assert_eq!(command(&p, &mut ws).0, id);
            ws.send(p.sealed(
                seq,
                "host",
                "ack",
                serde_json::json!({"id": id, "ack": {"status": status}}),
            ))
            .unwrap();
            loop {
                let (acked, state) = p.acks.recv_timeout(Duration::from_secs(5)).unwrap();
                if acked == id && matches!(state, CommandState::Acked { .. }) {
                    break;
                }
            }
            let said: Vec<_> = p.taken.try_iter().collect();
            assert_eq!(said, if taken { vec![op] } else { vec![] }, "{op} {status}");
        }
        p.link.stop();
    }

    #[test]
    fn unpairing_drops_a_queued_command_so_pairing_the_same_mac_again_sends_nothing() {
        let (url, conns) = relay();
        let paired = Arc::new(AtomicBool::new(false));
        let link = Arc::new(Link::default());
        let (l, pd, u) = (Arc::clone(&link), Arc::clone(&paired), url.clone());
        std::thread::spawn(move || {
            let tokens = FakeTokens(Mutex::new(Vec::new()), Ok("tok".into()));
            let target = || {
                Ok(pd.load(Ordering::Relaxed).then(|| Target {
                    relay: u.clone(),
                    room: ROOM.into(),
                    key: RoomKey::random().encode(),
                    mac: None,
                }))
            };
            run(&l, &target, &tokens, &|_| {})
        });
        // Queued, then unpaired before it could go: the unpairing wakes the link.
        link.command(ROOM, serde_json::json!({"op": "stop"}));
        link.wake();
        std::thread::sleep(Duration::from_millis(300));
        paired.store(true, Ordering::Relaxed);
        link.wake();
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        nothing_but_its_asks(&mut ws, 600);
        link.stop();
    }

    #[test]
    fn a_command_cant_be_withdrawn_once_its_frame_is_on_its_way() {
        let link = Link::default();
        let id = link.command(ROOM, serde_json::json!({"op": "stop"}));
        let key = RoomKey::random();
        assert_eq!(link.unsent(ROOM, &[]), std::slice::from_ref(&id));
        assert!(link.take_out(&id, ROOM, &key).unwrap().1, "the first write");
        assert!(!link.take_out(&id, ROOM, &key).unwrap().1);
        // Being written (or the write failed): the bytes may be at the relay, so it stays,
        // but it isn't called sent.
        assert!(!link.withdraw(&id));
        assert_eq!(link.command_state(&id), Some(CommandState::Leaving));
        assert!(link.wrote(&id), "the first write is news");
        assert_eq!(link.command_state(&id), Some(CommandState::Sent));
        assert!(!link.wrote(&id), "a resend isn't");
        // Withdrawn before its write began: nothing is written.
        let other = link.command(ROOM, serde_json::json!({"op": "stop"}));
        assert!(link.withdraw(&other));
        assert_eq!(link.take_out(&other, ROOM, &key), None);
    }

    #[test]
    fn unpairing_forgets_the_queue_and_the_answers_at_once() {
        let link = Link::default();
        let id = link.command(ROOM, serde_json::json!({"op": "stop"}));
        let done = link.command(ROOM, serde_json::json!({"op": "stop"}));
        assert!(link.settle(&done, &serde_json::json!({"status": "done"})));
        link.forget_commands();
        assert_eq!(link.command_state(&id), None);
        assert_eq!(link.command_state(&done), None);
    }

    #[test]
    fn a_command_still_on_the_phone_can_be_withdrawn() {
        let link = Link::default();
        let id = link.command(ROOM, serde_json::json!({"op": "stop"}));
        assert!(link.withdraw(&id));
        assert_eq!(link.command_state(&id), None);
        assert!(!link.withdraw(&id));
    }

    /// A read of `message`, and the Mac's answer to one.
    fn read_op(message: &str) -> serde_json::Value {
        serde_json::json!({"op": "message", "project": "p1", "message": message})
    }
    fn found(text: &str) -> serde_json::Value {
        serde_json::json!({"status": "found", "events": [{"type": "sent", "id": "m1", "text": text}]})
    }
    /// What the phone still holds of answered commands.
    fn held(link: &Link) -> String {
        format!("{:?}", link.settled.lock().unwrap())
    }

    #[test]
    fn a_fetched_message_is_handed_over_once_and_not_kept() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let id = p.link.read(ROOM, read_op("m1"));
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        assert_eq!(command(&p, &mut ws), (id.clone(), read_op("m1")));
        let answer = serde_json::json!({"id": id, "ack": found("the seeds")});
        ws.send(p.sealed(5, "host", "ack", answer)).unwrap();
        let told = loop {
            let (_, state) = p.acks.recv_timeout(Duration::from_secs(5)).unwrap();
            if !matches!(state, CommandState::Leaving | CommandState::Sent) {
                break state;
            }
        };
        // The event says it came; the words are handed over by the read alone.
        let acked = |ack| CommandState::Acked { ack, report: None };
        assert_eq!(told, acked(serde_json::json!({"status": "found"})));
        assert_eq!(p.link.command_state(&id), Some(acked(found("the seeds"))));
        assert_eq!(p.link.command_state(&id), None);
        assert!(!held(&p.link).contains("the seeds"));
        p.link.stop();
    }

    #[test]
    fn a_read_the_page_gave_up_on_is_dropped_answered_or_not() {
        let link = Link::default();
        let stop = link.command(ROOM, serde_json::json!({"op": "stop"}));
        let key = RoomKey::random();
        // On its way: it isn't sent again, and its answer isn't taken in.
        let gone = link.read(ROOM, read_op("m1"));
        link.take_out(&gone, ROOM, &key).unwrap();
        link.drop_read(&gone);
        assert_eq!(link.unsent(ROOM, &[]), std::slice::from_ref(&stop));
        assert!(!link.settle(&gone, &found("one")));
        // Answered, never read.
        let gone = link.read(ROOM, read_op("m2"));
        assert!(link.settle(&gone, &found("two")));
        link.drop_read(&gone);
        assert!(!held(&link).contains("two"));
        // The next read takes the place of one the page forgot to drop.
        let gone = link.read(ROOM, read_op("m3"));
        assert!(link.settle(&gone, &found("three")));
        let next = link.read(ROOM, read_op("m4"));
        assert!(!held(&link).contains("three"));
        assert_eq!(link.command_state(&next), Some(CommandState::Queued));
        // Only reads go this way.
        link.drop_read(&stop);
        assert_eq!(link.command_state(&stop), Some(CommandState::Queued));
    }

    #[test]
    fn a_command_for_a_mac_the_phone_is_no_longer_paired_with_is_dropped() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        p.link
            .command("another-room", serde_json::json!({"op": "stop"}));
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        nothing_but_its_asks(&mut ws, 600);
        // The next pass (a pairing change wakes the link) forgets it.
        p.link.wake();
        let (_, _ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(p.link.commands().is_empty());
        p.link.stop();
    }

    #[test]
    fn a_refusal_that_survives_a_fresh_token_is_someone_else_signed_in() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        close(&mut ws, 4001);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        close(&mut ws, 4001);
        let views: Vec<View> =
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .take_while(|v| *v != View::Mismatch { mac: mac() })
                .collect();
        assert!(!views.contains(&View::Connected { mac: mac() }));
        assert_eq!(
            *p.tokens.0.lock().unwrap(),
            [false, true],
            "retried once, with a fresh token"
        );
        // Signing in again (a wake) tries again.
        p.link.wake();
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        answer(&p.key, &mut ws);
        assert!(
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .any(|v| v == View::Connected { mac: mac() })
        );
        p.link.stop();
    }

    #[test]
    fn an_expired_token_is_fetched_fresh_once_then_it_is_offline_not_someone_else() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        close(&mut ws, 4002);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        close(&mut ws, 4002);
        let views: Vec<View> =
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .take_while(|v| *v != View::Offline { mac: mac() })
                .collect();
        assert!(!views.contains(&View::Mismatch { mac: mac() }));
        assert_eq!(*p.tokens.0.lock().unwrap(), [false, true]);
        p.link.stop();
    }

    #[test]
    fn someone_no_longer_in_the_owners_organization_is_not_let_in() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        close(&mut ws, 4004);
        assert!(
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .any(|v| v == View::Removed { mac: mac() })
        );
        assert_eq!(*p.tokens.0.lock().unwrap(), [false], "no retry");
        p.link.stop();
    }

    #[test]
    fn a_deleted_room_says_so_and_stops_reconnecting() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        close(&mut ws, 4005);
        assert!(
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .any(|v| v == View::Deleted { mac: mac() })
        );
        assert!(
            conns.recv_timeout(Duration::from_secs(2)).is_err(),
            "a deleted room is final: no retry"
        );
        p.link.stop();
    }

    #[test]
    fn a_retired_room_and_a_signed_out_phone_wait_for_the_person() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        close(&mut ws, 4003);
        assert!(
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .any(|v| v == View::Retired { mac: mac() })
        );
        assert!(
            conns.recv_timeout(Duration::from_millis(500)).is_err(),
            "no retry on its own"
        );
        p.link.stop();

        let out = Phone::start(&url, false);
        assert_eq!(out.view(), View::SignedOut { mac: mac() });
        assert!(conns.recv_timeout(Duration::from_millis(500)).is_err());
        out.link.stop();
    }

    #[test]
    fn a_keychain_that_cant_be_read_is_offline_not_unpaired_and_recovers() {
        let (url, conns) = relay();
        let link = Arc::new(Link::default());
        let (vt, views) = mpsc::channel();
        let tokens = FakeTokens(Mutex::new(Vec::new()), Ok("tok".into()));
        let reads = std::sync::atomic::AtomicUsize::new(0);
        let l = Arc::clone(&link);
        let key = RoomKey::random();
        let k = RoomKey::decode(&key.encode()).unwrap();
        std::thread::spawn(move || {
            // Locked, paired, locked, unpaired, locked, ...
            let target = || match reads.fetch_add(1, Ordering::Relaxed) {
                1 => Ok(Some(Target {
                    relay: url.clone(),
                    room: ROOM.into(),
                    key: k.encode(),
                    mac: Some("imac".into()),
                })),
                3 => Ok(None),
                _ => Err("The Keychain couldn't be read.".to_string()),
            };
            run(&l, &target, &tokens, &|u| {
                if let Update::View(v) = u {
                    let _ = vt.send(v);
                }
            })
        });
        let first = views.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            first,
            View::Offline {
                mac: "your Mac".into()
            }
        );
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        answer(&key, &mut ws);
        let mut later = Vec::new();
        while later.last() != Some(&View::Connected { mac: mac() }) {
            later.push(
                views
                    .recv_timeout(Duration::from_secs(5))
                    .expect("it reconnects"),
            );
        }
        assert!(!later.contains(&View::Unpaired));
        // Locked again: the page keeps the Mac's name it already showed.
        link.wake();
        let offline = View::Offline { mac: mac() };
        assert_eq!(views.recv_timeout(Duration::from_secs(5)).unwrap(), offline);
        // Unpaired, then locked: no Mac's name survives the unpairing.
        assert_eq!(
            views.recv_timeout(Duration::from_secs(5)).unwrap(),
            View::Unpaired
        );
        link.wake();
        let unnamed = View::Offline {
            mac: "your Mac".into(),
        };
        assert_eq!(views.recv_timeout(Duration::from_secs(5)).unwrap(), unnamed);
        link.stop();
    }

    #[test]
    fn a_dropped_connection_shows_offline_and_tries_again() {
        let (url, conns) = relay();
        let p = Phone::start(&url, true);
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        answer(&p.key, &mut ws);
        drop(ws);
        assert!(
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .any(|v| v == View::Offline { mac: mac() })
        );
        let (_, mut ws) = conns.recv_timeout(Duration::from_secs(5)).unwrap();
        hello(&mut ws);
        answer(&p.key, &mut ws);
        assert!(
            std::iter::from_fn(|| p.views.recv_timeout(Duration::from_secs(5)).ok())
                .any(|v| v == View::Connected { mac: mac() })
        );
        p.link.stop();
    }
}
