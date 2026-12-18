//! `yoked`: Yoke's server on a paired remote Mac (design: docs/superpowers/specs/
//! 2026-12-18-remote-client-server-design.md). It keeps a log of what agents leave for the app,
//! runs the app's requests once each by id, remembers Stop, and is reached through the relay's
//! machine room ([`link`]) or, over SSH, through `yoked call` ([`call`]).

pub mod call;
pub mod done;
pub mod frames;
pub mod handoff;
pub mod kitchen;
pub mod link;
pub mod log;
pub mod server;
pub mod watch;

use crate::seal::RoomKey;
use serde::Deserialize;
use serde_json::Value;
use server::{Server, Step};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender as Tx;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The full scan that backs up the folder watch.
pub const SCAN_EVERY: Duration = Duration::from_secs(60);
/// How often `kitchen status` is read, and how often it is sent whole even when unchanged.
pub const STATUS_EVERY: Duration = Duration::from_secs(10);
pub const STATUS_FULL_EVERY: Duration = Duration::from_secs(60);

/// `~/.yoke/yoked/machine.json`, written at pairing.
#[derive(Clone, Debug, Deserialize)]
pub struct Machine {
    pub room: String,
    pub relay: String,
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub projects: Vec<String>,
}

impl Machine {
    pub fn read(dir: &Path) -> Result<Machine, String> {
        let bytes = std::fs::read(dir.join("machine.json"))
            .map_err(|e| format!("can't read machine.json: {e}"))?;
        serde_json::from_slice(&bytes).map_err(|e| format!("machine.json isn't valid: {e}"))
    }

    /// The machine room's WebSocket address.
    pub fn socket_url(&self) -> String {
        let base = self
            .relay
            .trim_end_matches('/')
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        format!("{base}/api/rooms/{}/ws", self.room)
    }
}

/// What every path into `yoked` shares.
pub struct Shared {
    pub server: Mutex<Server>,
    pub kitchen: Arc<dyn kitchen::Kitchen>,
    pub key: RoomKey,
    pub room: String,
}

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, Server> {
        self.server.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A frame from the app, answered in full before returning: a request with an effect gives
    /// `accepted`, then runs, then gives its `answer`.
    pub fn answer(&self, f: &Value) -> Vec<Value> {
        let step = self.lock().handle(f);
        match step {
            Err(e) => vec![io_failed(f, "failed", e)],
            Ok(Step::Reply(v)) => v,
            Ok(Step::Run { id, kind }) => {
                let (state, text) = server::run(&kind, self.kitchen.as_ref());
                let end = self.lock().finish(&id, state, text);
                vec![
                    server::accepted(&id),
                    end.unwrap_or_else(|e| io_failed(f, "unknown", e)),
                ]
            }
        }
    }
}

/// Log new reply and outbox files as they arrive, with a full scan at least every `every`.
pub fn watch_loop(shared: &Shared, every: Duration, quit: &AtomicBool) {
    while !quit.load(Ordering::Relaxed) {
        let folders = watch::folders(shared.lock().yoke());
        // Watch first, then scan, so a file written during the scan still wakes the wait.
        let w = watch::Watcher::new(&folders);
        if let Err(e) = shared.lock().scan() {
            eprintln!("yoked: reading ~/.yoke: {e}");
        }
        w.wait(every);
    }
}

/// Read the kitchens' status every `every`; send it on `tx` when it changed, or every
/// `full_every` regardless.
pub fn status_loop(
    shared: &Shared,
    tx: &Tx<Value>,
    every: Duration,
    full_every: Duration,
    quit: &AtomicBool,
) {
    let mut sent = Instant::now();
    while !quit.load(Ordering::Relaxed) {
        let s = server::read_status(shared.kitchen.as_ref());
        let frame = {
            let mut server = shared.lock();
            let changed = server.set_status(s);
            (changed || sent.elapsed() >= full_every).then(|| server.status_frame())
        };
        if let Some(f) = frame {
            sent = Instant::now();
            if tx.send(f).is_err() {
                return;
            }
        }
        let until = Instant::now() + every;
        while Instant::now() < until && !quit.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// A frame `yoked` couldn't handle because its own files failed: `failed` before a request
/// ran, `unknown` once it may have.
fn io_failed(f: &Value, state: &str, e: std::io::Error) -> Value {
    serde_json::json!({
        "t": "answer",
        "id": f["id"],
        "state": state,
        "answer": format!("This Mac's Yoke server couldn't write its files: {e}"),
    })
}

#[cfg(test)]
mod tests;
