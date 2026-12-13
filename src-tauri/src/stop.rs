//! The global stop: one key stops everything, Resume undoes it. Stopped is a state saved in
//! `stopped.json` in the app's data folder, so a relaunch stays stopped; a file that can't be
//! read counts as stopped. While stopped, commands that start work are refused (`refused`).
//! Each piece that halts on the stop moves out of `STILL_RUNNING`, which the bar shows as it is,
//! so the window never says more stopped than did.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

pub const FILE: &str = "stopped.json";

/// What keeps running while stopped, as the bar names it. Terminals are the person's own and
/// always keep running; the rest leave this list as each one learns to halt on the stop.
pub const STILL_RUNNING: &[&str] = &[
    "Agents and their schedules",
    "Rooms and the guest connection already open",
    "Voice already listening",
    "Update downloads",
    "Terminals",
];

/// What saved the stop: the window's key or button, or (later) the menu or the phone.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Stopped {
    /// Milliseconds since the epoch.
    pub at: u64,
    pub by: String,
}

/// What the window shows.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct StopState {
    pub stopped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// What keeps running while stopped.
    pub running: Vec<String>,
}

type Listener = Box<dyn Fn(bool) + Send + Sync>;

pub struct Stop {
    dir: PathBuf,
    saved: Mutex<Option<Stopped>>,
    flag: AtomicBool,
    listeners: Mutex<Vec<Listener>>,
}

impl Stop {
    /// The state `dir` holds. An unreadable `stopped.json` is kept as `stopped.json.unreadable`
    /// and replaced by a readable one: it counts as stopped, now and after a relaunch.
    pub fn load(dir: &Path) -> Stop {
        let path = dir.join(FILE);
        let saved = match crate::store::read_json::<Stopped>(&path) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("stop: {e}; counted as stopped");
                let _ = std::fs::rename(&path, dir.join(format!("{FILE}.unreadable")));
                let s = Stopped {
                    at: now(),
                    by: "unreadable".into(),
                };
                if let Err(e) = crate::store::write_json(&path, &s) {
                    eprintln!("stop: couldn't save {}: {e}", path.display());
                }
                Some(s)
            }
        };
        Stop {
            dir: dir.to_path_buf(),
            flag: AtomicBool::new(saved.is_some()),
            saved: Mutex::new(saved),
            listeners: Mutex::new(Vec::new()),
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub fn state(&self) -> StopState {
        let saved = self.saved.lock().unwrap().clone();
        StopState {
            stopped: saved.is_some(),
            at: saved.as_ref().map(|s| s.at),
            by: saved.map(|s| s.by),
            running: STILL_RUNNING.iter().map(|s| s.to_string()).collect(),
        }
    }

    /// `f(true)` on each stop, `f(false)` on each resume.
    pub fn subscribe(&self, f: impl Fn(bool) + Send + Sync + 'static) {
        self.listeners.lock().unwrap().push(Box::new(f));
    }

    /// Stop everything. Stopping while stopped changes nothing: the first stop's time and cause
    /// stay. The flag is set even if the file can't be written: stopping must not fail.
    pub fn stop(&self, by: &str) -> StopState {
        {
            let mut saved = self.saved.lock().unwrap();
            if saved.is_some() {
                drop(saved);
                return self.state();
            }
            let s = Stopped {
                at: now(),
                by: by.to_string(),
            };
            if let Err(e) = crate::store::write_json(&self.dir.join(FILE), &s) {
                eprintln!("stop: couldn't save {FILE}, so a relaunch won't stay stopped: {e}");
            }
            *saved = Some(s);
            self.flag.store(true, Ordering::SeqCst);
        }
        eprintln!("stop: everything stopped ({by})");
        self.tell(true);
        self.state()
    }

    /// Resume. Refused when the saved stop can't be removed, since a relaunch would then be
    /// stopped again without the window saying so.
    pub fn resume(&self) -> Result<StopState, String> {
        {
            let mut saved = self.saved.lock().unwrap();
            if saved.is_none() {
                drop(saved);
                return Ok(self.state());
            }
            match std::fs::remove_file(self.dir.join(FILE)) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Couldn't resume: {e}")),
            }
            *saved = None;
            self.flag.store(false, Ordering::SeqCst);
        }
        eprintln!("stop: resumed");
        self.tell(false);
        Ok(self.state())
    }

    fn tell(&self, stopped: bool) {
        for f in self.listeners.lock().unwrap().iter() {
            f(stopped);
        }
    }
}

/// Commands that start work, each with what it would start, for "Everything is stopped.
/// Resume to …". Anything not listed (reading, settings, Resume itself) still runs.
pub const REFUSED: &[(&str, &str)] = &[
    ("chat_send", "send to an agent"),
    ("agent_type", "send to an agent"),
    ("agent_press", "send to an agent"),
    ("agent_answer", "send to an agent"),
    ("agent_paste_image", "send to an agent"),
    ("bot_send", "ask a bot"),
    ("start_plow_chat", "ask a bot"),
    ("agent_hire", "hire an agent"),
    ("add_project", "add a project"),
    ("room_create", "create a room"),
    ("guest_join", "join a room"),
    ("voice_start", "use voice"),
];

pub fn refused(cmd: &str) -> Option<&'static str> {
    REFUSED
        .iter()
        .find(|(c, _)| *c == cmd)
        .map(|(_, what)| *what)
}

/// The cause the window may name: the key or the Stop button.
pub fn by_from_window(by: &str) -> &'static str {
    if by == "key" {
        "key"
    } else {
        "button"
    }
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn a_stop_is_saved_and_a_reload_is_still_stopped() {
        let d = tempfile::tempdir().unwrap();
        let s = Stop::load(d.path());
        assert!(!s.is_stopped());
        let st = s.stop("key");
        assert!(st.stopped && s.is_stopped());
        assert_eq!(st.by.as_deref(), Some("key"));
        let again = Stop::load(d.path());
        assert!(again.is_stopped());
        assert_eq!(again.state().at, st.at);
    }

    #[test]
    fn a_second_stop_changes_nothing() {
        let d = tempfile::tempdir().unwrap();
        let s = Stop::load(d.path());
        let told = Arc::new(Mutex::new(Vec::new()));
        let t = Arc::clone(&told);
        s.subscribe(move |on| t.lock().unwrap().push(on));
        let first = s.stop("key");
        let before = std::fs::read(d.path().join(FILE)).unwrap();
        let second = s.stop("button");
        assert_eq!(first, second);
        assert_eq!(std::fs::read(d.path().join(FILE)).unwrap(), before);
        assert_eq!(*told.lock().unwrap(), vec![true]);
    }

    #[test]
    fn an_unreadable_file_counts_as_stopped_and_is_kept() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{ not json").unwrap();
        let s = Stop::load(d.path());
        assert!(s.is_stopped());
        assert_eq!(s.state().by.as_deref(), Some("unreadable"));
        assert_eq!(
            std::fs::read_to_string(d.path().join("stopped.json.unreadable")).unwrap(),
            "{ not json"
        );
        // And after a relaunch, still stopped.
        assert!(Stop::load(d.path()).is_stopped());
    }

    #[test]
    fn resume_clears_the_state_and_the_file_and_tells_listeners() {
        let d = tempfile::tempdir().unwrap();
        let s = Stop::load(d.path());
        let told = Arc::new(Mutex::new(Vec::new()));
        let t = Arc::clone(&told);
        s.subscribe(move |on| t.lock().unwrap().push(on));
        s.stop("button");
        let st = s.resume().unwrap();
        assert!(!st.stopped && !s.is_stopped());
        assert!(!d.path().join(FILE).exists());
        assert!(!Stop::load(d.path()).is_stopped());
        // Resuming while running is a no-op.
        s.resume().unwrap();
        assert_eq!(*told.lock().unwrap(), vec![true, false]);
    }

    #[test]
    fn the_state_names_what_keeps_running_terminals_always() {
        let d = tempfile::tempdir().unwrap();
        let st = Stop::load(d.path()).state();
        assert!(st.running.iter().any(|r| r == "Terminals"));
    }

    #[test]
    fn starting_work_is_refused_and_reading_is_not() {
        assert_eq!(refused("chat_send"), Some("send to an agent"));
        assert_eq!(refused("agent_hire"), Some("hire an agent"));
        assert_eq!(refused("guest_join"), Some("join a room"));
        assert_eq!(refused("voice_start"), Some("use voice"));
        for cmd in [
            "chat_history",
            "beads_list",
            "stop_state",
            "resume_all",
            "voice_stop",
            "guest_leave",
        ] {
            assert_eq!(refused(cmd), None, "{cmd}");
        }
    }
}
