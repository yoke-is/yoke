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
pub const STILL_RUNNING: &[&str] = &["Agents and their schedules", "Terminals"];

/// What saved the stop: a key (⌘. in the window or ⌃⌥⌘. anywhere), the button, the menu, or
/// (later) the phone.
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
    /// False when the stop couldn't be saved, so a relaunch won't stay stopped.
    pub saved: bool,
    /// Whether ⌃⌥⌘. works system-wide; false when macOS refused it (another app holds it).
    pub global_key: bool,
}

type Listener = std::sync::Arc<dyn Fn(bool) + Send + Sync>;

pub struct Stop {
    dir: PathBuf,
    saved: Mutex<Option<Stopped>>,
    flag: AtomicBool,
    unsaved: AtomicBool,
    listeners: Mutex<Vec<Listener>>,
    /// Held while a governed piece halts or resumes.
    turning: Mutex<()>,
    global_key: AtomicBool,
}

/// The key that stops everything from anywhere, as the global-shortcut plugin reads it: ⌃⌥⌘.
pub const GLOBAL_KEY: &str = "Control+Option+Command+Period";

/// The app menu's Stop item.
pub const MENU_ID: &str = "stop-everything";

impl Stop {
    /// The state `dir` holds. An unreadable `stopped.json` is kept as `stopped.json.unreadable`
    /// and replaced by a readable one: it counts as stopped, now and after a relaunch.
    pub fn load(dir: &Path) -> Stop {
        let path = dir.join(FILE);
        let saved = match crate::store::read_json::<Stopped>(&path) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("stop: {e}; counted as stopped");
                // An earlier unreadable copy is kept too.
                let mut keep = dir.join(format!("{FILE}.unreadable"));
                let mut n = 1;
                while keep.exists() {
                    n += 1;
                    keep = dir.join(format!("{FILE}.{n}.unreadable"));
                }
                let _ = std::fs::rename(&path, keep);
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
            unsaved: AtomicBool::new(false),
            turning: Mutex::new(()),
            global_key: AtomicBool::new(false),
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
            saved: !self.unsaved.load(Ordering::SeqCst),
            global_key: self.global_key.load(Ordering::SeqCst),
        }
    }

    /// Record whether macOS took ⌃⌥⌘., for Settings.
    pub fn set_global_key(&self, works: bool) {
        self.global_key.store(works, Ordering::SeqCst);
    }

    /// `f(true)` on each stop, `f(false)` on each resume.
    pub fn subscribe(&self, f: impl Fn(bool) + Send + Sync + 'static) {
        self.listeners.lock().unwrap().push(std::sync::Arc::new(f));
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
                self.unsaved.store(true, Ordering::SeqCst);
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
            // A stop that was never saved has no file to remove.
            let removed = if self.unsaved.load(Ordering::SeqCst) {
                Ok(())
            } else {
                std::fs::remove_file(self.dir.join(FILE))
            };
            match removed {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Couldn't resume: {e}")),
            }
            *saved = None;
            self.flag.store(false, Ordering::SeqCst);
            self.unsaved.store(false, Ordering::SeqCst);
        }
        eprintln!("stop: resumed");
        self.tell(false);
        Ok(self.state())
    }

    fn tell(&self, stopped: bool) {
        // Called outside the lock, so a listener may subscribe.
        let listeners: Vec<Listener> = self.listeners.lock().unwrap().clone();
        for f in listeners {
            f(stopped);
        }
    }
}

/// Commands that start work or open a connection, each with what it would start, for
/// "Everything is stopped. Resume to …". Every command is in this list or in
/// `SAFE_WHILE_STOPPED`, so a new one can't slip past the stop unclassified.
pub const REFUSED: &[(&str, &str)] = &[
    ("chat_send", "send to an agent"),
    ("agent_type", "send to an agent"),
    ("agent_press", "send to an agent"),
    ("agent_answer", "send to an agent"),
    ("agent_paste_image", "send to an agent"),
    ("canvas_send", "send a canvas to agents"),
    ("bot_send", "ask a bot"),
    ("start_plow_chat", "ask a bot"),
    ("agent_hire", "hire an agent"),
    ("agent_retire", "retire an agent"),
    ("add_project", "add a project"),
    ("give_own_team", "give a project its own team"),
    ("room_create", "create a room"),
    ("room_invite", "invite someone"),
    ("guest_join", "join a room"),
    ("voice_start", "use voice"),
    ("voice_prepare", "use voice"),
    ("voice_enroll", "use voice"),
    ("env_backup", "back up to 1Password"),
    ("memory_read", "update Memory"),
    ("update_check", "check for updates"),
    ("setup_install", "install setup tools"),
    ("account_add", "sign in an account"),
    ("account_signin_start", "sign in an account"),
    ("account_signin_code", "sign in an account"),
    ("account_signin_name", "sign in an account"),
    ("bd_init", "set up beads"),
    ("phone_pair", "pair a phone"),
    ("room_act", "manage a room"),
    // The host's window checks a shared canvas's file every few seconds: that pauses too.
    (
        "canvas_stamp",
        "check a canvas file for edits made outside Yoke",
    ),
    ("env_restore", "restore from 1Password"),
];

/// What still runs while stopped: reading, settings, signing in to Yoke, the person's own terminals and
/// drawings, managing rooms (nothing is deleted on its own), and the stop itself.
pub const SAFE_WHILE_STOPPED: &[&str] = &[
    "stop_state",
    "stop_all",
    "resume_all",
    "relay_up",
    "auth_person",
    "auth_available",
    "auth_sign_in",
    "auth_sign_out",
    "auth_cancel_sign_in",
    "auth_manage_team",
    "set_badge",
    "notify",
    "list_projects",
    "rename_project",
    "set_chief",
    "set_remote_agent",
    "remove_project",
    "list_kitchens",
    "kitchen_status",
    "has_beads",
    "kitchens_overview",
    "team_offer",
    "last_project_action",
    "undo_project_action",
    "dismiss_project_action",
    "chat_history",
    "chat_poll",
    "chat_outbox",
    "chat_record",
    "chat_cancel",
    "beads_list",
    "bead_show",
    "bead_set_priority",
    "bead_write",
    "canvas_load",
    "canvas_save",
    "canvas_picture",
    // A person's own drawing on a room's canvas, over a room that is already open.
    "room_canvas_take",
    "room_canvas_send",
    "room_canvas_cursor",
    "guest_canvas_take",
    "guest_canvas_send",
    "guest_canvas_cursor",
    "open_url",
    "open_in_app",
    "get_settings",
    "set_guidelines",
    "set_replacements",
    "set_bot_alias",
    "set_sparkle",
    "set_sparkle_key",
    "op_status",
    "op_vaults",
    "op_choose",
    "env_list",
    "env_undo_backup",
    "memories_list",
    "memory_save",
    "remove_bot_alias",
    "rename_bot_alias",
    "list_plow_chats",
    "set_plow_home",
    "set_tool_path",
    "accounts_list",
    "account_remove",
    "account_meter_on",
    "account_accept",
    "account_signin_poll",
    "account_signin_cancel",
    "set_auto_update",
    "app_version",
    "report_preview",
    "report_send",
    "log_ui",
    "update_schedule",
    "update_restart",
    "whats_new",
    "whats_new_seen",
    "bot_poll",
    "agent_aliases",
    "set_agent_alias",
    "agent_peek",
    "agent_brief",
    "agent_prompts",
    "agent_instructions",
    "agent_instructions_set",
    "agent_instructions_reset",
    "set_default_instructions",
    "instruction_updates",
    "instruction_update_accept",
    "instruction_update_skip",
    "instruction_update_undo",
    "agent_attach_command",
    "room_view",
    "app_mode",
    "choose_host",
    "setup_status",
    "setup_open",
    "guest_view",
    "guest_leave",
    "guest_dismiss",
    "take_join_link",
    "terminal_open",
    "terminal_write",
    "terminal_resize",
    "terminal_close",
    "chat_attach",
    "screenshot_access",
    "screenshot_request_access",
    "screenshot_take",
    "drawing_save",
    "screenshot_open_settings",
    "voice_status",
    "voice_stop",
    "voice_open_settings",
    "voice_log",
    "voice_voiceprint",
    "voice_forget",
    "phone_devices",
    "phone_unpair",
    "env_undo_restore",
    "env_delete_replaced",
];

/// A piece that halts on the stop and starts again on Resume, keeping everything it holds:
/// rooms, keys, members, the outbox and pairings stay.
pub trait Halt: Send + Sync {
    fn halt(&self);
    /// Before `resume`, outside the lock a new stop takes: wait for halted loops to end, so a
    /// resumed piece never runs beside its old loop. Required, so no piece skips it.
    fn settle(&self);
    fn resume(&self);
}

/// The longest Resume waits for a halted loop: a connect in progress ends within its own
/// 10-second timeout, then sees the stop.
pub const SETTLE_LIMIT: std::time::Duration = std::time::Duration::from_secs(15);

/// Keep `t` in `loops`, forgetting loops that have already ended.
pub fn keep(loops: &Mutex<Vec<std::thread::JoinHandle<()>>>, t: std::thread::JoinHandle<()>) {
    let mut all = loops.lock().unwrap_or_else(|e| e.into_inner());
    all.retain(|t| !t.is_finished());
    all.push(t);
}

/// Wait up to `limit` for every loop in `loops` to end; whether they all did. One still running
/// is logged and left to end on its own.
pub fn wait_ended(
    loops: &Mutex<Vec<std::thread::JoinHandle<()>>>,
    limit: std::time::Duration,
) -> bool {
    let all: Vec<_> = std::mem::take(&mut *loops.lock().unwrap_or_else(|e| e.into_inner()));
    let until = std::time::Instant::now() + limit;
    let mut ended = true;
    for t in all {
        while !t.is_finished() && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if t.is_finished() {
            let _ = t.join();
        } else {
            eprintln!("stop: a halted connection hasn't ended yet; resuming beside it");
            // Kept, so the next Resume waits for it again.
            keep(loops, t);
            ended = false;
        }
    }
    ended
}

impl Stop {
    /// Halt `piece` now if stopped, and on every stop after; start it again on Resume, off the
    /// caller's thread (reconnecting can take a while). A halt and a resume of pieces never
    /// overlap, and a resume that finds the Mac stopped again does nothing.
    pub fn govern(self: &std::sync::Arc<Self>, piece: std::sync::Arc<dyn Halt>) {
        let (p, stop) = (std::sync::Arc::clone(&piece), std::sync::Arc::clone(self));
        // Subscribed first, so a stop between the two can't be missed; halting twice is harmless.
        self.subscribe(move |stopped| {
            if stopped {
                let _turn = stop.turning.lock().unwrap_or_else(|e| e.into_inner());
                p.halt();
                return;
            }
            let (p, stop) = (std::sync::Arc::clone(&p), std::sync::Arc::clone(&stop));
            // one-shot: starts one piece again on Resume
            std::thread::spawn(move || {
                p.settle();
                let _turn = stop.turning.lock().unwrap_or_else(|e| e.into_inner());
                if !stop.is_stopped() {
                    p.resume();
                }
            });
        });
        if self.is_stopped() {
            let _turn = self.turning.lock().unwrap_or_else(|e| e.into_inner());
            piece.halt();
        }
    }
}

/// Start a long-running loop on its own thread. Every loop starts here (a test refuses other
/// spawns that aren't marked one-shot), so each one is owned by a piece that implements `Halt`
/// and ends the loop within a tick of the stop.
/// The handle lets a piece wait for a halted loop to end before it starts the next one.
pub fn spawn(name: &str, f: impl FnOnce() + Send + 'static) -> std::thread::JoinHandle<()> {
    std::thread::Builder::new()
        .name(format!("yoke-{name}"))
        .spawn(f)
        .expect("the system couldn't start a thread")
}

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
    #[test]
    fn the_global_key_parses_as_control_option_command_period() {
        use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
        let key: Shortcut = GLOBAL_KEY.parse().unwrap();
        assert_eq!(
            key,
            Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER),
                Code::Period
            )
        );
    }

    #[test]
    fn the_menu_reads_the_global_key_as_the_same_key() {
        use muda::accelerator::{Accelerator, Code, Modifiers};
        let key: Accelerator = GLOBAL_KEY.parse().unwrap();
        assert_eq!(
            key,
            Accelerator::new(
                Modifiers::CONTROL | Modifiers::ALT | Modifiers::META,
                Code::Period
            )
        );
    }

    #[test]
    fn the_state_says_whether_the_global_key_works() {
        let d = tempfile::tempdir().unwrap();
        let s = Stop::load(d.path());
        assert!(!s.state().global_key, "not until macOS takes it");
        s.set_global_key(true);
        assert!(s.state().global_key);
    }

    #[test]
    fn a_governed_piece_halts_on_the_stop_and_settles_before_it_resumes() {
        use std::sync::Arc;
        #[derive(Default)]
        struct Piece(Mutex<Vec<&'static str>>);
        impl Halt for Piece {
            fn halt(&self) {
                self.0.lock().unwrap().push("halt");
            }
            fn settle(&self) {
                self.0.lock().unwrap().push("settle");
            }
            fn resume(&self) {
                self.0.lock().unwrap().push("resume");
            }
        }
        let d = tempfile::tempdir().unwrap();
        let s = Arc::new(Stop::load(d.path()));
        s.stop("key");
        let p = Arc::new(Piece::default());
        s.govern(Arc::clone(&p) as Arc<dyn Halt>);
        assert_eq!(
            *p.0.lock().unwrap(),
            ["halt"],
            "a launch while stopped halts it at once"
        );
        s.resume().unwrap();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while p.0.lock().unwrap().len() < 3 && std::time::Instant::now() < until {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(*p.0.lock().unwrap(), ["halt", "settle", "resume"]);
    }

    #[test]
    fn resume_waits_for_halted_loops_to_end_but_not_forever() {
        let loops = Mutex::new(Vec::new());
        keep(
            &loops,
            std::thread::spawn(|| std::thread::sleep(std::time::Duration::from_millis(200))),
        );
        let at = std::time::Instant::now();
        assert!(wait_ended(&loops, std::time::Duration::from_secs(5)));
        assert!(
            at.elapsed() >= std::time::Duration::from_millis(180),
            "it waited"
        );
        let (release, held) = std::sync::mpsc::channel::<()>();
        keep(
            &loops,
            std::thread::spawn(move || {
                let _ = held.recv();
            }),
        );
        let at = std::time::Instant::now();
        assert!(
            !wait_ended(&loops, std::time::Duration::from_millis(200)),
            "a stuck loop"
        );
        assert!(at.elapsed() < std::time::Duration::from_secs(2), "bounded");
        assert_eq!(
            loops.lock().unwrap().len(),
            1,
            "a stuck loop is kept for the next wait"
        );
        drop(release);
        assert!(wait_ended(&loops, std::time::Duration::from_secs(5)));
        assert!(loops.lock().unwrap().is_empty());
    }

    #[test]
    fn keep_forgets_loops_that_ended() {
        let loops = Mutex::new(Vec::new());
        let t = std::thread::spawn(|| {});
        while !t.is_finished() {
            std::thread::yield_now();
        }
        keep(&loops, t);
        keep(&loops, std::thread::spawn(|| {}));
        assert_eq!(loops.lock().unwrap().len(), 1);
    }

    /// Every thread or task outside `spawn` is marked, on its line or the line above, as
    /// `// one-shot: <reason>` (finite work) or `// process-lifetime: <reason>` (Yoke's own
    /// plumbing, not work), so a new loop can't skip the stop.
    #[test]
    fn every_spawn_is_a_governed_loop_or_marked_one_shot() {
        fn files(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
            for e in std::fs::read_dir(dir).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    files(&p, out);
                } else if p.extension().is_some_and(|x| x == "rs") {
                    out.push(p);
                }
            }
        }
        let mut all = Vec::new();
        files(
            &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src"),
            &mut all,
        );
        let spawns = [
            "thread::spawn",
            "thread::Builder",
            "thread::scope",
            "tokio::spawn",
            "task::spawn",
            "async_runtime::spawn",
        ];
        let mut unmarked = Vec::new();
        for f in all {
            let text = std::fs::read_to_string(&f).unwrap();
            let lines: Vec<&str> = text.lines().collect();
            // Tests start threads for stand-in servers; they run nothing in the app.
            let end = (1..lines.len())
                .find(|&i| {
                    lines[i - 1].trim() == "#[cfg(test)]"
                        && lines[i].trim_start().starts_with("mod ")
                })
                .map_or(lines.len(), |i| i - 1);
            for (i, l) in lines[..end].iter().enumerate() {
                let code = l.split("//").next().unwrap();
                if !spawns.iter().any(|s| code.contains(s)) {
                    continue;
                }
                let marked =
                    |l: &str| l.contains("// one-shot: ") || l.contains("// process-lifetime: ");
                let is_helper = f.ends_with("stop.rs") && code.contains("thread::Builder::new()");
                if !(marked(l) || i > 0 && marked(lines[i - 1]) || is_helper) {
                    unmarked.push(format!("{}:{}", f.display(), i + 1));
                }
            }
        }
        assert!(
            unmarked.is_empty(),
            "start loops with stop::spawn, or mark one-shot work `// one-shot: <reason>`:\n{}",
            unmarked.join("\n")
        );
    }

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
    fn resume_is_refused_while_the_saved_stop_cant_be_removed() {
        let d = tempfile::tempdir().unwrap();
        let s = Stop::load(d.path());
        s.stop("key");
        // A folder where the file was: removing it fails, as root too.
        std::fs::remove_file(d.path().join(FILE)).unwrap();
        std::fs::create_dir_all(d.path().join(FILE).join("inside")).unwrap();
        let r = s.resume();
        assert!(r.unwrap_err().starts_with("Couldn't resume"));
        assert!(s.is_stopped());
    }

    #[test]
    fn a_stop_that_couldnt_be_saved_says_so() {
        let d = tempfile::tempdir().unwrap();
        let s = Stop::load(&d.path().join("missing").join("deeper"));
        std::fs::write(
            d.path().join("missing"),
            "a file where the folder should be",
        )
        .unwrap();
        let st = s.stop("key");
        assert!(st.stopped && !st.saved);
        assert!(s.resume().unwrap().saved);
    }

    #[test]
    fn a_second_unreadable_file_doesnt_replace_the_first() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "first").unwrap();
        Stop::load(d.path());
        std::fs::write(d.path().join(FILE), "second").unwrap();
        Stop::load(d.path());
        std::fs::write(d.path().join(FILE), "third").unwrap();
        Stop::load(d.path());
        let mut kept: Vec<String> = std::fs::read_dir(d.path())
            .unwrap()
            .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
            .filter(|t| ["first", "second", "third"].contains(&t.as_str()))
            .collect();
        kept.sort();
        assert_eq!(kept, ["first", "second", "third"]);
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
