// The person's own terminal: their login shell in a pseudo-terminal, started in the project's
// folder and shown in the window's terminal drawer. Only that drawer writes to it or reads from
// it: no agent, room, log or report sees what is typed or printed, and nothing here prints it.

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// After a close, how long the shell has to leave on its hangup before it is killed.
const GRACE: Duration = Duration::from_millis(800);

/// What a session says to the drawer that opened it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    Output {
        id: u32,
        data: String,
    },
    /// The shell is gone; `code` is its exit status, when it has one.
    Exit {
        id: u32,
        code: Option<u32>,
    },
}

pub type Sink = Arc<dyn Fn(Event) + Send + Sync>;

/// What runs in a new session: the person's login shell, or a stand-in in tests.
#[derive(Debug, Clone)]
pub struct Shell {
    pub program: PathBuf,
    pub args: Vec<String>,
}

impl Shell {
    /// The account's login shell (what Terminal opens), as a login shell so the PATH and
    /// prompt are the ones the person knows.
    pub fn login() -> Self {
        Shell {
            program: account_shell().unwrap_or_else(|| PathBuf::from("/bin/zsh")),
            args: vec!["-l".into()],
        }
    }
}

/// The shell in the account's password entry. `$SHELL` isn't trusted: an app opened from the
/// Finder may not have it, or may have inherited one meant for something else.
pub fn account_shell() -> Option<PathBuf> {
    // SAFETY: getpwuid returns a pointer into static storage or null; it is read at once.
    let shell = unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_shell.is_null() {
            return None;
        }
        std::ffi::CStr::from_ptr((*pw).pw_shell)
            .to_string_lossy()
            .into_owned()
    };
    let path = PathBuf::from(shell);
    path.is_file().then_some(path)
}

/// How much of a session's latest output is kept, so a reloaded window can draw it again.
const KEPT: usize = 256 * 1024;

/// A session still open, as a reloaded window picks it up again.
#[derive(Debug, Clone, serde::Serialize)]
pub struct Open {
    pub id: u32,
    pub folder: PathBuf,
    /// Its latest output, at most `KEPT` bytes, cut at the start of a line where it can be.
    pub seen: String,
    /// The shell has exited: the word that it ended may have reached no window.
    pub ended: bool,
}

/// Adds `data` to `seen`, dropping its oldest output past `KEPT` bytes.
fn keep(seen: &mut String, data: &str) {
    seen.push_str(data);
    if seen.len() > KEPT {
        let mut cut = seen.len() - KEPT;
        while !seen.is_char_boundary(cut) {
            cut += 1;
        }
        let line = seen[cut..].find('\n').map_or(cut, |n| cut + n + 1);
        seen.drain(..line.min(seen.len()));
    }
}

struct Session {
    window: String,
    folder: PathBuf,
    /// `folder` as project folders are compared with it.
    compared: crate::project_access::Compared,
    seen: Arc<Mutex<String>>,
    pid: Option<u32>,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    exited: Reaped,
}

/// Whether the shell has exited. Its pid is reaped only while this is held and after it is
/// set, so a signal sent under it with it unset can't reach a process that reused the pid.
type Reaped = Arc<Mutex<bool>>;

/// Said for a shell in a project closed to whoever is signed in here.
const CLOSED: &str =
    "That terminal is in a project you can't open while you're signed in as this account.";

pub struct Terminals {
    shell: Shell,
    next: AtomicU32,
    sessions: Mutex<HashMap<u32, Session>>,
    /// The folders of projects closed to whoever is signed in here: a shell in one keeps running,
    /// and keeps what it prints, but the window gets none of it until the project opens.
    hidden: Arc<Mutex<crate::project_access::Folders>>,
}

/// Compared in memory: each shell's folder and the project folders were read from disk before.
fn under(
    hidden: &Mutex<crate::project_access::Folders>,
    folder: &crate::project_access::Compared,
) -> bool {
    (hidden.lock().unwrap_or_else(|e| e.into_inner())).hold_closed(folder)
}

impl Terminals {
    /// Hides each shell in a closed project's folder, and shows again each one that isn't: the
    /// project folders on this Mac, each with whether it is closed.
    pub fn hide(&self, folders: Vec<crate::project_access::Folder>) {
        let folders = crate::project_access::Folders::new(&folders);
        *self.hidden.lock().unwrap_or_else(|e| e.into_inner()) = folders;
    }

    pub fn new(shell: Shell) -> Self {
        Terminals {
            shell,
            next: AtomicU32::new(1),
            sessions: Mutex::new(HashMap::new()),
            hidden: Arc::default(),
        }
    }

    /// Start a shell in `cwd` (the home folder if that isn't a folder), sized `cols`×`rows`,
    /// belonging to `window`. Its output and exit go to `sink` from a thread of its own.
    pub fn open(
        &self,
        window: &str,
        cwd: &Path,
        cols: u16,
        rows: u16,
        sink: Sink,
    ) -> Result<u32, String> {
        let compared = crate::project_access::compared(&start_folder(cwd));
        if under(&self.hidden, &compared) {
            return Err(CLOSED.into());
        }
        let (hidden, folder) = (Arc::clone(&self.hidden), compared.clone());
        let inner = sink;
        let sink: Sink = Arc::new(move |e| {
            if !under(&hidden, &folder) {
                inner(e)
            }
        });
        let pair = native_pty_system()
            .openpty(size(cols, rows))
            .map_err(|e| format!("couldn't open a terminal: {e}"))?;
        let mut cmd = CommandBuilder::new(&self.shell.program);
        cmd.args(&self.shell.args);
        cmd.cwd(start_folder(cwd));
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "Yoke");
        // An app opened from the Finder has no locale, and shells then print UTF-8 as escapes.
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "en_US.UTF-8");
        }
        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| format!("couldn't start your shell: {e}"))?;
        // Only the shell holds the terminal's other end, so its leaving ends the reader.
        drop(pair.slave);
        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| format!("couldn't read the terminal: {e}"))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| format!("couldn't write to the terminal: {e}"))?;
        let pid = child.process_id();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let exited: Reaped = Arc::new(Mutex::new(false));
        let reaped = Arc::clone(&exited);
        let (read_done, read_ended) = std::sync::mpsc::channel::<()>();
        let out = Arc::clone(&sink);
        let seen = Arc::new(Mutex::new(String::new()));
        let saw = Arc::clone(&seen);
        // one-shot: reads the person's own terminal, which keeps running while stopped
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let mut pending = Vec::new();
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let data = decode(&mut pending, &buf[..n]);
                        if !data.is_empty() {
                            keep(&mut saw.lock().unwrap_or_else(|e| e.into_inner()), &data);
                            out(Event::Output { id, data });
                        }
                    }
                }
            }
            let _ = read_done.send(());
        });
        // Apart from the reader, so a read error can't hold back the exit.
        // one-shot: waits for the person's terminal shell to exit
        std::thread::spawn(move || {
            let waited = pid
                .and_then(|p| libc::pid_t::try_from(p).ok())
                .is_some_and(wait_unreaped);
            let code = if waited {
                // It has exited: reaping can't block, so the lock is held only for a moment.
                let mut gone = reaped.lock().unwrap();
                *gone = true;
                child.wait().ok().map(|s| s.exit_code())
            } else {
                // Couldn't wait without reaping: wait plainly, never under the lock. Signals
                // sent meanwhile take the small chance of a reused pid that this usually avoids.
                let code = child.wait().ok().map(|s| s.exit_code());
                *reaped.lock().unwrap() = true;
                code
            };
            // What the shell printed last arrives before the word that it ended.
            let _ = read_ended.recv_timeout(Duration::from_millis(500));
            sink(Event::Exit { id, code });
        });
        self.sessions.lock().unwrap().insert(
            id,
            Session {
                window: window.to_string(),
                folder: start_folder(cwd),
                compared,
                seen,
                pid,
                master: pair.master,
                writer,
                exited,
            },
        );
        Ok(id)
    }

    /// Type `data` into session `id`, as the person's keystrokes.
    pub fn write(&self, id: u32, data: &str) -> Result<(), String> {
        let mut sessions = self.sessions.lock().unwrap();
        let s = sessions.get_mut(&id).ok_or("That terminal has closed.")?;
        if under(&self.hidden, &s.compared) {
            return Err(CLOSED.into());
        }
        s.writer
            .write_all(data.as_bytes())
            .and_then(|_| s.writer.flush())
            .map_err(|e| format!("couldn't write to the terminal: {e}"))
    }

    pub fn resize(&self, id: u32, cols: u16, rows: u16) -> Result<(), String> {
        let sessions = self.sessions.lock().unwrap();
        let s = sessions.get(&id).ok_or("That terminal has closed.")?;
        s.master
            .resize(size(cols, rows))
            .map_err(|e| format!("couldn't resize the terminal: {e}"))
    }

    /// End session `id`: hang up its terminal, and kill the shell if it is still there after
    /// a moment. Closing one that is already gone does nothing.
    pub fn close(&self, id: u32) {
        let s = self.sessions.lock().unwrap().remove(&id);
        if let Some(s) = s {
            hang_up(s);
        }
    }

    /// End every session `window` opened: the window is closing.
    pub fn close_window(&self, window: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        let ids: Vec<u32> = sessions
            .iter()
            .filter(|(_, s)| s.window == window)
            .map(|(id, _)| *id)
            .collect();
        let ended: Vec<Session> = ids.iter().filter_map(|id| sessions.remove(id)).collect();
        drop(sessions);
        ended.into_iter().for_each(hang_up);
    }

    pub fn close_all(&self) {
        let ended: Vec<Session> = self
            .sessions
            .lock()
            .unwrap()
            .drain()
            .map(|(_, s)| s)
            .collect();
        ended.into_iter().for_each(hang_up);
    }

    /// The shell's process id, while the session is open.
    pub fn pid(&self, id: u32) -> Option<u32> {
        self.sessions.lock().unwrap().get(&id).and_then(|s| s.pid)
    }

    /// The sessions `window` opened that are still open, oldest first: a reloaded window takes
    /// them up again, since only closing the window ends them.
    pub fn still_open(&self, window: &str) -> Vec<Open> {
        let sessions = self.sessions.lock().unwrap();
        let mut open: Vec<Open> = (sessions.iter())
            .filter(|(_, s)| s.window == window && !under(&self.hidden, &s.compared))
            .map(|(id, s)| Open {
                id: *id,
                folder: s.folder.clone(),
                seen: s.seen.lock().unwrap_or_else(|e| e.into_inner()).clone(),
                ended: *s.exited.lock().unwrap_or_else(|e| e.into_inner()),
            })
            .collect();
        open.sort_by_key(|o| o.id);
        open
    }

    pub fn open_ids(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = self.sessions.lock().unwrap().keys().copied().collect();
        ids.sort_unstable();
        ids
    }
}

/// Block until process `pid` has exited, leaving it unreaped; false if that can't be done.
fn wait_unreaped(pid: libc::pid_t) -> bool {
    loop {
        // SAFETY: waitid writes only into `info`.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let r = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOWAIT,
            )
        };
        if r == 0 {
            return true;
        }
        if std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return false;
        }
    }
}

/// Whether process group `job` is still the shell's job. Its leader may have left (the first
/// command of a pipeline, say) while the rest run on: a group with no process of its id can
/// only be the one that leader made, since an id isn't reused while its group lives. Between
/// this check and the signal the group could end and its id be reused; that window is accepted.
fn job_alive(shell: libc::pid_t, job: Option<libc::pid_t>) -> Option<libc::pid_t> {
    job.filter(|&g| g > 0 && g != shell).filter(|&g| {
        // SAFETY: getsid and a signal-0 probe only read.
        let sid = unsafe { libc::getsid(g) };
        if sid >= 0 {
            return sid == shell;
        }
        let leaderless = std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH);
        leaderless && unsafe { libc::killpg(g, 0) } == 0
    })
}

/// Send `sig` to the shell, unless it has been reaped, and to the job in front in its terminal
/// while that is still the shell's. Whether either was still there to signal.
fn signal(exited: &Reaped, shell: libc::pid_t, job: Option<libc::pid_t>, sig: libc::c_int) -> bool {
    let mut any = false;
    if let Some(g) = job_alive(shell, job) {
        // SAFETY: a plain signal to a group of this shell's session.
        unsafe { libc::killpg(g, sig) };
        any = true;
    }
    let gone = exited.lock().unwrap();
    if !*gone {
        // SAFETY: the shell is unreaped, so `shell` is still this session's.
        unsafe { libc::kill(shell, sig) };
        any = true;
    }
    any
}

/// Closing a tab hangs up on the shell and on what runs in front of it, as closing a Terminal
/// window does. Whatever ignores the hangup is killed after GRACE.
fn hang_up(s: Session) {
    let Session {
        pid,
        master,
        writer,
        exited,
        ..
    } = s;
    let job = master.process_group_leader();
    drop(writer);
    drop(master);
    let Some(shell) = pid.and_then(|p| libc::pid_t::try_from(p).ok()) else {
        return;
    };
    if !signal(&exited, shell, job, libc::SIGHUP) {
        return;
    }
    // one-shot: waits for a closed terminal's shell to exit
    std::thread::spawn(move || {
        let step = Duration::from_millis(50);
        let mut waited = Duration::ZERO;
        while waited < GRACE {
            if *exited.lock().unwrap() && job_alive(shell, job).is_none() {
                return;
            }
            std::thread::sleep(step);
            waited += step;
        }
        signal(&exited, shell, job, libc::SIGKILL);
    });
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(2),
        cols: cols.max(2),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn start_folder(cwd: &Path) -> PathBuf {
    if cwd.is_dir() {
        return cwd.to_path_buf();
    }
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|h| h.is_dir())
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// Text from the bytes read so far: a character split across two reads waits in `pending`
/// for its other half, and bytes that can never be UTF-8 become U+FFFD.
fn decode(pending: &mut Vec<u8>, chunk: &[u8]) -> String {
    pending.extend_from_slice(chunk);
    let mut out = String::new();
    let mut rest: &[u8] = pending;
    loop {
        match std::str::from_utf8(rest) {
            Ok(s) => {
                out.push_str(s);
                rest = &[];
                break;
            }
            Err(e) => {
                let (good, bad) = rest.split_at(e.valid_up_to());
                out.push_str(std::str::from_utf8(good).unwrap());
                match e.error_len() {
                    Some(n) => {
                        out.push('\u{FFFD}');
                        rest = &bad[n..];
                    }
                    None => {
                        rest = bad;
                        break;
                    }
                }
            }
        }
    }
    *pending = rest.to_vec();
    out
}

// ---- Commands -------------------------------------------------------------------------

use crate::{UiError, R};
use tauri::{Emitter, State, WebviewWindow};

pub type TerminalsState<'a> = State<'a, Arc<Terminals>>;

fn ui(message: String) -> UiError {
    UiError {
        kind: "terminal".into(),
        message,
    }
}

/// Open a terminal in `folder` for the calling window; its output arrives as `terminal://event`.
#[tauri::command]
pub async fn terminal_open(
    t: TerminalsState<'_>,
    window: WebviewWindow,
    folder: String,
    cols: u16,
    rows: u16,
) -> R<u32> {
    let t = Arc::clone(t.inner());
    let label = window.label().to_string();
    let to = label.clone();
    let sink: Sink = Arc::new(move |e| drop(window.emit_to(to.as_str(), "terminal://event", e)));
    // one-shot: opens one of the person's own terminals
    tauri::async_runtime::spawn_blocking(move || {
        t.open(&label, Path::new(&folder), cols, rows, sink)
    })
    .await
    .map_err(|e| ui(e.to_string()))?
    .map_err(ui)
}

#[tauri::command]
pub fn terminal_write(t: TerminalsState<'_>, id: u32, data: String) -> R<()> {
    t.write(id, &data).map_err(ui)
}

#[tauri::command]
pub fn terminal_resize(t: TerminalsState<'_>, id: u32, cols: u16, rows: u16) -> R<()> {
    t.resize(id, cols, rows).map_err(ui)
}

/// The calling window's terminals still open, with what each printed last.
#[tauri::command]
pub fn terminal_still_open(t: TerminalsState<'_>, window: WebviewWindow) -> Vec<Open> {
    t.still_open(window.label())
}

#[tauri::command]
pub fn terminal_close(t: TerminalsState<'_>, id: u32) {
    t.close(id);
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::mpsc;
    use std::time::Instant;

    #[test]
    fn a_shell_in_a_closed_projects_folder_keeps_its_output_for_the_window_until_it_opens() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().canonicalize().unwrap();
        let t = sh();
        let (id, mut seen) = open(&t, "main", &folder);
        t.write(id, "sleep 1; echo later-$((40+2))\n").unwrap();
        t.hide(vec![(folder.clone(), true)]);
        assert!(
            t.still_open("main").is_empty(),
            "not handed to a reloaded window"
        );
        assert!(
            t.write(id, "echo typed\n").is_err(),
            "nothing typed into it"
        );
        assert!(open_err(&t, &folder), "no new shell there");
        assert!(
            !seen.until(|s| s.text.contains("later-42")),
            "its output isn't sent"
        );
        t.hide(vec![]);
        let shown = t.still_open("main");
        assert_eq!(shown.len(), 1);
        assert!(shown[0].seen.contains("later-42"), "{:?}", shown[0].seen);
        t.close(id);
    }

    fn open_err(t: &Terminals, cwd: &Path) -> bool {
        t.open("main", cwd, 80, 24, Arc::new(|_| {})).is_err()
    }

    fn sh() -> Terminals {
        // A plain sh with no profile: the tests see only what they type.
        Terminals::new(Shell {
            program: "/bin/sh".into(),
            args: vec![],
        })
    }

    /// A session whose output is collected, and its exit noted.
    struct Seen {
        rx: mpsc::Receiver<Event>,
        text: String,
        exit: Option<Option<u32>>,
    }

    fn open(t: &Terminals, window: &str, cwd: &Path) -> (u32, Seen) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let id = t
            .open(
                window,
                cwd,
                80,
                24,
                Arc::new(move |e| drop(tx.lock().unwrap().send(e))),
            )
            .unwrap();
        (
            id,
            Seen {
                rx,
                text: String::new(),
                exit: None,
            },
        )
    }

    impl Seen {
        /// Read until `done` holds or 10 s pass.
        fn until(&mut self, done: impl Fn(&Seen) -> bool) -> bool {
            let end = Instant::now() + Duration::from_secs(10);
            while !done(self) {
                let left = end.saturating_duration_since(Instant::now());
                match self.rx.recv_timeout(left) {
                    Ok(Event::Output { data, .. }) => self.text.push_str(&data),
                    Ok(Event::Exit { code, .. }) => self.exit = Some(code),
                    Err(_) => return false,
                }
            }
            true
        }
    }

    fn alive(pid: u32) -> bool {
        // Signal 0 checks the pid without sending anything; a zombie reaped by the reader is gone.
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    fn gone_within(pid: u32, limit: Duration) -> bool {
        let end = Instant::now() + limit;
        while Instant::now() < end {
            if !alive(pid) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        !alive(pid)
    }

    #[test]
    fn opens_a_shell_in_the_folder_and_echoes_what_is_typed() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().canonicalize().unwrap();
        let t = sh();
        let (id, mut seen) = open(&t, "main", &folder);
        t.write(id, "pwd; echo yoke-$((40+2))\n").unwrap();
        assert!(
            seen.until(|s| s.text.contains("yoke-42")),
            "{:?}",
            seen.text
        );
        assert!(
            seen.text.contains(&folder.display().to_string()),
            "started elsewhere: {:?}",
            seen.text
        );
        t.close(id);
    }

    #[test]
    fn a_reloaded_window_finds_its_open_terminals_with_what_they_printed() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().canonicalize().unwrap();
        let t = sh();
        let (id, mut seen) = open(&t, "main", &folder);
        let (other, _) = open(&t, "other", &folder);
        t.write(id, "echo kept-$((40+2))\n").unwrap();
        assert!(seen.until(|s| s.text.contains("kept-42")));
        let open = t.still_open("main");
        assert_eq!(open.len(), 1, "only the window's own");
        assert_eq!((open[0].id, &open[0].folder), (id, &folder));
        assert!(open[0].seen.contains("kept-42"), "{:?}", open[0].seen);
        t.close(id);
        t.close(other);
        assert!(t.still_open("main").is_empty());
    }

    #[test]
    fn a_reloaded_window_learns_that_a_shell_ended_while_it_reloaded() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().canonicalize().unwrap();
        let t = sh();
        let (id, mut seen) = open(&t, "main", &folder);
        assert!(!t.still_open("main")[0].ended, "running");
        t.write(id, "exit\n").unwrap();
        assert!(seen.until(|s| s.exit.is_some()));
        let open = t.still_open("main");
        assert_eq!((open.len(), open[0].ended), (1, true));
        t.close(id);
    }

    #[test]
    fn a_terminal_keeps_only_its_latest_output_from_a_line_start() {
        let mut seen = String::new();
        keep(&mut seen, &"é".repeat(KEPT));
        keep(&mut seen, "\nnewest line\n");
        assert!(seen.len() <= KEPT);
        assert_eq!(seen, "newest line\n");
        let mut one_line = String::new();
        keep(&mut one_line, &"a".repeat(KEPT + 10));
        assert_eq!(one_line.len(), KEPT);
    }

    #[test]
    fn a_folder_that_isnt_there_starts_at_home() {
        let t = sh();
        let (id, mut seen) = open(&t, "main", Path::new("/no/such/folder/here"));
        t.write(id, "echo at:$(pwd -P)\n").unwrap();
        let home = std::fs::canonicalize(std::env::var("HOME").unwrap()).unwrap();
        let home = home.display();
        assert!(
            seen.until(|s| s.text.contains(&format!("at:{home}"))),
            "{:?}",
            seen.text
        );
        t.close(id);
    }

    #[test]
    fn resize_reaches_the_shell() {
        let t = sh();
        let (id, mut seen) = open(&t, "main", Path::new("/"));
        t.resize(id, 132, 41).unwrap();
        t.write(id, "stty size\n").unwrap();
        assert!(seen.until(|s| s.text.contains("41 132")), "{:?}", seen.text);
        t.close(id);
    }

    #[test]
    fn the_shell_leaving_reports_its_exit_and_ends_the_session_output() {
        let t = sh();
        let (id, mut seen) = open(&t, "main", Path::new("/"));
        t.write(id, "exit 3\n").unwrap();
        assert!(seen.until(|s| s.exit.is_some()));
        assert_eq!(seen.exit, Some(Some(3)));
        t.close(id);
    }

    /// The number printed after `tag` in what the shell said, once it has said it.
    fn number_after(seen: &mut Seen, tag: &str) -> u32 {
        let tag = tag.to_string();
        assert!(
            seen.until(|s| s.text.split(&tag).nth(1).is_some_and(|r| r.contains('\n'))),
            "{:?}",
            seen.text
        );
        let after = seen.text.split(&tag).nth(1).unwrap();
        after
            .trim_start()
            .split(|c: char| !c.is_ascii_digit())
            .next()
            .unwrap()
            .parse()
            .unwrap()
    }

    #[test]
    fn close_ends_the_shell_and_what_runs_in_it() {
        let t = sh();
        let (id, mut seen) = open(&t, "main", Path::new("/"));
        let shell = t.pid(id).expect("pid");
        // A foreground job that would outlive a shell that only exits.
        t.write(id, "sh -c 'echo job\"\"=$$; exec sleep 600'\n")
            .unwrap();
        let job = number_after(&mut seen, "job=");
        assert!(alive(job));
        t.close(id);
        assert!(t.open_ids().is_empty());
        assert!(
            gone_within(shell, Duration::from_secs(5)),
            "shell {shell} still running"
        );
        assert!(
            gone_within(job, Duration::from_secs(5)),
            "job {job} still running"
        );
        assert!(seen.until(|s| s.exit.is_some()), "no exit reported");
        assert!(
            t.write(id, "echo\n").is_err(),
            "a closed session still takes input"
        );
    }

    #[test]
    fn a_shell_that_ignores_the_hangup_is_killed() {
        let t = sh();
        let (id, mut seen) = open(&t, "main", Path::new("/"));
        let shell = t.pid(id).unwrap();
        // Ignoring HUP survives exec, and sleep never reads the terminal, so only a kill ends it.
        t.write(id, "trap '' HUP; echo trapped; exec sleep 600\n")
            .unwrap();
        assert!(seen.until(|s| s.text.contains("trapped\r\n")));
        std::thread::sleep(Duration::from_millis(200));
        t.close(id);
        std::thread::sleep(GRACE / 2);
        assert!(
            alive(shell),
            "ended before the grace period: the test proves nothing"
        );
        assert!(
            gone_within(shell, GRACE + Duration::from_secs(5)),
            "shell {shell} survived"
        );
    }

    #[test]
    fn a_job_in_front_that_ignores_the_hangup_is_killed_too() {
        let t = sh();
        let (id, mut seen) = open(&t, "main", Path::new("/"));
        t.write(
            id,
            "sh -c 'trap \"\" HUP; echo job\"\"=$$; exec sleep 600'\n",
        )
        .unwrap();
        let job = number_after(&mut seen, "job=");
        std::thread::sleep(Duration::from_millis(200));
        t.close(id);
        std::thread::sleep(GRACE / 2);
        assert!(
            alive(job),
            "ended before the grace period: the test proves nothing"
        );
        assert!(
            gone_within(job, GRACE + Duration::from_secs(5)),
            "job {job} survived"
        );
    }

    #[test]
    fn a_job_whose_leader_left_is_still_ended() {
        let t = sh();
        let (id, mut seen) = open(&t, "main", Path::new("/"));
        // A pipeline whose first command (the group's leader) is gone while the second runs on.
        t.write(
            id,
            "true | sh -c 'trap \"\" HUP; sleep 1; echo job\"\"=$$; exec sleep 600'\n",
        )
        .unwrap();
        let job = number_after(&mut seen, "job=");
        t.close(id);
        std::thread::sleep(GRACE / 2);
        assert!(
            alive(job),
            "ended before the grace period: the test proves nothing"
        );
        assert!(
            gone_within(job, GRACE + Duration::from_secs(5)),
            "job {job} survived"
        );
    }

    #[test]
    fn closing_a_window_ends_only_its_own_terminals() {
        let t = sh();
        let (a1, _s1) = open(&t, "main", Path::new("/"));
        let (a2, _s2) = open(&t, "main", Path::new("/"));
        let (b1, mut other) = open(&t, "second", Path::new("/"));
        let pids = [t.pid(a1).unwrap(), t.pid(a2).unwrap()];
        t.close_window("main");
        assert_eq!(t.open_ids(), vec![b1]);
        for pid in pids {
            assert!(
                gone_within(pid, Duration::from_secs(5)),
                "{pid} still running"
            );
        }
        t.write(b1, "echo still-here\n").unwrap();
        assert!(other.until(|s| s.text.contains("still-here")));
        t.close_all();
        assert!(t.open_ids().is_empty());
    }

    #[test]
    fn a_character_split_across_reads_arrives_whole() {
        let mut pending = Vec::new();
        let e_acute = "é".as_bytes();
        assert_eq!(decode(&mut pending, b"caf"), "caf");
        assert_eq!(decode(&mut pending, &e_acute[..1]), "");
        assert_eq!(decode(&mut pending, &e_acute[1..]), "é");
        assert_eq!(decode(&mut pending, b"a\xffb"), "a\u{FFFD}b");
        assert!(pending.is_empty());
    }
}
