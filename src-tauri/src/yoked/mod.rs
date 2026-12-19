//! `yoked`: the seed of a Yoke node (Alex's "Yoke nodes" design), one per account on a Mac, run
//! by launchd. It keeps a numbered log of what agents leave for the app, runs requests once each
//! by id, remembers Stop, and is reached through its local socket, or over SSH through
//! `yoked call` ([`call`]). Its kitchen and file-watch handlers are interim: they do what the
//! app's SSH scripts do today, until the node runs agents itself.

pub mod call;
pub mod contract;
pub mod done;
pub mod key;
pub mod kitchen;
pub mod log;
pub mod mirror;
pub mod server;
pub mod watch;
pub mod wip;

use server::Server;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The full scan that backs up the folder watch.
pub const SCAN_EVERY: Duration = Duration::from_secs(60);
/// How often `kitchen status` is read.
pub const STATUS_EVERY: Duration = Duration::from_secs(10);

pub use contract::Machine;

/// What every connection to `yoked` shares.
pub struct Shared {
    pub server: Mutex<Server>,
    pub kitchen: Arc<dyn kitchen::Kitchen>,
}

impl Shared {
    pub fn lock(&self) -> MutexGuard<'_, Server> {
        self.server.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Log new reply and outbox files as they arrive, with a full scan at least every `every`.
pub fn watch_loop(shared: &Shared, every: Duration, quit: &AtomicBool) {
    while !quit.load(Ordering::Relaxed) {
        let folders = watch::folders(shared.lock().yoke());
        // Watch first, then scan, so a file written during the scan still wakes the wait.
        let w = watch::Watcher::new(&folders);
        let mut server = shared.lock();
        if let Err(e) = server.scan() {
            eprintln!("yoked: reading ~/.yoke: {e}");
        }
        // Writing into a file already there doesn't wake the wait, so one still being written
        // is looked at again once it has had time to settle.
        let wait = if server.unsettled() {
            server::SETTLE.min(every)
        } else {
            every
        };
        drop(server);
        w.wait(wait);
    }
}

/// Read the kitchens' status every `every`, for `node.status`.
pub fn status_loop(shared: &Shared, every: Duration, quit: &AtomicBool) {
    while !quit.load(Ordering::Relaxed) {
        let s = server::read_status(shared.kitchen.as_ref());
        shared.lock().set_status(s);
        let until = Instant::now() + every;
        while Instant::now() < until && !quit.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// Hold `dir/lock` for as long as the returned file is open: `None` when another `yoked`
/// already holds it.
pub fn lock(dir: &std::path::Path) -> std::io::Result<Option<std::fs::File>> {
    use std::os::fd::AsRawFd;
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("lock"))?;
    // SAFETY: flock on a descriptor this function owns.
    let r = unsafe { libc::flock(f.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    Ok((r == 0).then_some(f))
}

#[cfg(test)]
mod tests;
