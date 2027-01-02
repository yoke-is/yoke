//! Child-process runner: scrubbed environment, explicit PATH, hard timeout.

use std::io::{Read, Write};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use wait_timeout::ChildExt;

/// Env-var prefixes that must never leak into a child. An inherited
/// `KITCHEN_INSTANCE`, for example, makes kitchen refuse a ticket to its own sous.
const SCRUBBED_PREFIXES: &[&str] = &["KITCHEN_", "CLAUDE", "PLOW_"];

/// Directories always on a child's PATH, after the resolved tools' own dirs.
const SYSTEM_PATH: &[&str] = &[
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
];

#[derive(Debug, Clone)]
pub struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl Output {
    pub fn success(&self) -> bool {
        self.code == Some(0)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum ExecError {
    Spawn(String),
    Timeout { after: Duration, stderr: String },
}

impl std::fmt::Display for ExecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ExecError::Spawn(e) => write!(f, "could not start: {e}"),
            ExecError::Timeout { after, stderr } => {
                write!(f, "timed out after {}s", after.as_secs())?;
                if !stderr.trim().is_empty() {
                    write!(f, ": {}", stderr.trim())?;
                }
                Ok(())
            }
        }
    }
}

/// The environment every child gets: ours minus scrubbed prefixes, with `path` as PATH.
pub fn child_env(path: &str) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = std::env::vars()
        .filter(|(k, _)| k != "PATH" && !SCRUBBED_PREFIXES.iter().any(|p| k.starts_with(p)))
        .collect();
    env.push(("PATH".into(), path.into()));
    env
}

/// PATH made of the given tools' directories followed by the system dirs.
pub fn path_for(tools: &[&str]) -> String {
    let mut dirs: Vec<String> = Vec::new();
    for t in tools {
        if let Some(d) = Path::new(t).parent().and_then(|d| d.to_str()) {
            if !d.is_empty() && !dirs.iter().any(|x| x == d) {
                dirs.push(d.to_string());
            }
        }
    }
    for d in SYSTEM_PATH {
        if !dirs.iter().any(|x| x == d) {
            dirs.push(d.to_string());
        }
    }
    dirs.join(":")
}

pub struct Spec<'a> {
    pub program: &'a str,
    pub args: &'a [String],
    pub cwd: &'a Path,
    pub path: &'a str,
    pub stdin: Option<&'a str>,
    pub timeout: Duration,
}

/// Run a child to completion or kill it at the timeout.
///
/// Output pipes are drained on threads; after the child exits we give them a
/// moment, read what is still in the pipes and return it. That is all the child
/// itself wrote. An ssh ControlMaster forked by the child can hold the pipes open
/// long after the command itself finished; what it writes later is left out.
pub fn run(spec: Spec) -> Result<Output, ExecError> {
    run_until(spec, &|| false).map(|out| out.expect("never cancelled"))
}

/// How often `run_until` asks whether to give up.
const CANCEL_POLL: Duration = Duration::from_millis(50);

/// `run`, but `cancelled` is asked while the child runs, and once it says yes the child is
/// killed and the answer is `Ok(None)`.
pub fn run_until(spec: Spec, cancelled: &dyn Fn() -> bool) -> Result<Option<Output>, ExecError> {
    run_ending(spec, cancelled, false)
}

/// [`run_until`], but what the child started is killed with it, such as the helper git sends a push
/// through.
pub fn run_whole_until(
    spec: Spec,
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<Output>, ExecError> {
    run_ending(spec, cancelled, true)
}

fn run_ending(
    spec: Spec,
    cancelled: &dyn Fn() -> bool,
    whole: bool,
) -> Result<Option<Output>, ExecError> {
    let mut cmd = Command::new(spec.program);
    cmd.args(spec.args)
        .current_dir(spec.cwd)
        .env_clear()
        .envs(child_env(spec.path))
        .stdin(if spec.stdin.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if whole {
        cmd.process_group(0);
    }
    let end = |child: &mut std::process::Child| {
        if whole {
            // SAFETY: the child leads its own group, and isn't waited for yet, so its id is still its.
            unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
        }
        let _ = child.kill();
        let _ = child.wait();
    };
    let mut child = cmd
        .spawn()
        .map_err(|e| ExecError::Spawn(format!("{}: {e}", spec.program)))?;

    if let Some(input) = spec.stdin {
        let mut pipe = child.stdin.take().expect("stdin piped");
        let input = input.to_string();
        // one-shot: writes one command's input
        thread::spawn(move || {
            let _ = pipe.write_all(input.as_bytes());
        });
    }

    let out_buf = drain(child.stdout.take().expect("stdout piped"));
    let err_buf = drain(child.stderr.take().expect("stderr piped"));

    let deadline = std::time::Instant::now() + spec.timeout;
    let status = loop {
        if cancelled() {
            end(&mut child);
            return Ok(None);
        }
        let left = deadline.saturating_duration_since(std::time::Instant::now());
        match child.wait_timeout(left.min(CANCEL_POLL)) {
            Ok(Some(status)) => break status,
            Ok(None) if left > CANCEL_POLL => continue,
            Ok(None) => {
                end(&mut child);
                settle(&[&err_buf]);
                return Err(ExecError::Timeout {
                    after: spec.timeout,
                    stderr: take(&err_buf.0),
                });
            }
            Err(e) => {
                end(&mut child);
                return Err(ExecError::Spawn(e.to_string()));
            }
        }
    };
    settle(&[&out_buf, &err_buf]);
    Ok(Some(Output {
        code: status.code(),
        stdout: take(&out_buf.0),
        stderr: take(&err_buf.0),
    }))
}

struct Pipe {
    from: std::fs::File,
    read: Vec<u8>,
}

impl Pipe {
    /// Read what the pipe holds now, without waiting for more. True at its end.
    fn read_ready(&mut self) -> bool {
        if !ready(std::os::fd::AsRawFd::as_raw_fd(&self.from), 0) {
            return false;
        }
        // The most a pipe holds, so one read empties it.
        let mut chunk = vec![0u8; 1 << 16];
        match self.from.read(&mut chunk) {
            Ok(0) | Err(_) => true,
            Ok(n) => {
                self.read.extend_from_slice(&chunk[..n]);
                false
            }
        }
    }
}

/// Whether `fd` has something to read or is at its end, waiting up to `ms` for it (-1: for good).
fn ready(fd: i32, ms: i32) -> bool {
    let mut asked = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: one valid pollfd, which outlives the call.
    unsafe { libc::poll(&mut asked, 1, ms) > 0 }
}

type Drained = (Arc<Mutex<Pipe>>, Arc<Mutex<bool>>);

fn drain(from: impl Into<std::os::fd::OwnedFd>) -> Drained {
    let from = std::fs::File::from(from.into());
    let fd = std::os::fd::AsRawFd::as_raw_fd(&from);
    let read = Vec::new();
    let pipe = Arc::new(Mutex::new(Pipe { from, read }));
    let done = Arc::new(Mutex::new(false));
    let (p, d) = (pipe.clone(), done.clone());
    // one-shot: reads one command's output until it exits
    thread::spawn(move || {
        // It waits without the lock, so `settle` can always read what is there.
        while !(ready(fd, -1) && p.lock().unwrap().read_ready()) {}
        *d.lock().unwrap() = true;
    });
    (pipe, done)
}

/// Wait for the pipes to reach end-of-file, at most one second in all, then read what one that
/// didn't still holds: on a stalled Mac its thread may not have had a turn.
fn settle(pipes: &[&Drained]) {
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    while pipes.iter().any(|d| !*d.1.lock().unwrap()) && std::time::Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    for (pipe, done) in pipes {
        if !*done.lock().unwrap() {
            pipe.lock().unwrap().read_ready();
        }
    }
}

fn take(pipe: &Arc<Mutex<Pipe>>) -> String {
    String::from_utf8_lossy(&pipe.lock().unwrap().read).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File;

    #[test]
    fn a_cancelled_run_kills_the_child_and_answers_none() {
        let args = vec!["-c".to_string(), "sleep 30".to_string()];
        let start = std::time::Instant::now();
        let got = run_until(
            Spec {
                program: "/bin/sh",
                args: &args,
                cwd: Path::new("/"),
                path: "/usr/bin:/bin",
                stdin: None,
                timeout: Duration::from_secs(20),
            },
            &|| start.elapsed() > Duration::from_millis(200),
        );
        assert!(matches!(got, Ok(None)));
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "took {:?}",
            start.elapsed()
        );
    }

    #[test]
    fn a_run_nobody_cancels_finishes_with_its_output() {
        let args = vec!["-c".to_string(), "echo hi".to_string()];
        let got = run_until(
            Spec {
                program: "/bin/sh",
                args: &args,
                cwd: Path::new("/"),
                path: "/usr/bin:/bin",
                stdin: None,
                timeout: Duration::from_secs(5),
            },
            &|| false,
        )
        .unwrap()
        .unwrap();
        assert_eq!(got.stdout, "hi\n");
    }

    fn sh(script: &str, timeout: Duration) -> Result<Output, ExecError> {
        let args = vec!["-c".to_string(), script.to_string()];
        run(Spec {
            program: "/bin/sh",
            args: &args,
            cwd: Path::new("/"),
            path: "/usr/bin:/bin",
            stdin: None,
            timeout,
        })
    }

    #[test]
    fn scrubs_kitchen_claude_and_plow_vars() {
        std::env::set_var("KITCHEN_INSTANCE", "x");
        std::env::set_var("CLAUDECODE", "1");
        std::env::set_var("PLOW_HOME", "/nope");
        std::env::set_var("YOKE_TEST_KEEP", "kept");
        let out = sh("env", Duration::from_secs(5)).unwrap();
        assert!(!out.stdout.contains("KITCHEN_INSTANCE"));
        assert!(!out.stdout.contains("CLAUDECODE"));
        assert!(!out.stdout.contains("PLOW_HOME"));
        assert!(out.stdout.contains("YOKE_TEST_KEEP=kept"));
        assert!(out.stdout.contains("PATH=/usr/bin:/bin\n"));
    }

    #[test]
    fn runs_in_given_cwd() {
        let out = sh("pwd", Duration::from_secs(5)).unwrap();
        assert_eq!(out.stdout.trim(), "/");
    }

    #[test]
    fn times_out() {
        let err = sh("sleep 5", Duration::from_millis(200)).unwrap_err();
        assert!(matches!(err, ExecError::Timeout { .. }));
    }

    #[test]
    fn returns_even_when_a_grandchild_holds_stdout() {
        let started = std::time::Instant::now();
        let out = sh("(sleep 5 &) ; echo hi", Duration::from_secs(4)).unwrap();
        assert_eq!(out.stdout.trim(), "hi");
        // Well short of the grandchild's five seconds, with slack for a slow machine.
        assert!(started.elapsed() < Duration::from_millis(3500));
    }

    /// A pipe whose thread hasn't had a turn, or, when `done`, has read to the end.
    fn pipe(from: impl Into<std::os::fd::OwnedFd>, done: bool) -> Drained {
        let (from, read) = (File::from(from.into()), Vec::new());
        let pipe = Mutex::new(Pipe { from, read });
        (Arc::new(pipe), Arc::new(Mutex::new(done)))
    }

    fn nothing() -> File {
        File::open("/dev/null").unwrap()
    }

    #[test]
    fn what_a_finished_command_wrote_is_read_though_its_reader_had_no_turn() {
        // It leaves a process behind that keeps the pipe open. 4,000 bytes fit in any pipe.
        let script = "sleep 5 & printf '%04000d' 7";
        let mut child = Command::new("/bin/sh")
            .args(["-c", script])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let held = pipe(child.stdout.take().unwrap(), false);
        assert!(child.wait().unwrap().success());
        let started = std::time::Instant::now();
        settle(&[&held]);
        assert!(started.elapsed() < Duration::from_millis(3500));
        let said = take(&held.0);
        assert_eq!((said.len(), said.ends_with("07")), (4000, true));
    }

    #[test]
    fn open_pipes_share_one_second() {
        let (a, b) = (pipe(nothing(), false), pipe(nothing(), false));
        let started = std::time::Instant::now();
        settle(&[&a, &b]);
        let took = started.elapsed();
        // One second per pipe would take two.
        assert!(
            took >= Duration::from_millis(950) && took < Duration::from_millis(1900),
            "{took:?}"
        );
    }

    #[test]
    fn closed_pipes_return_at_once() {
        let (a, b) = (pipe(nothing(), true), pipe(nothing(), true));
        let started = std::time::Instant::now();
        settle(&[&a, &b]);
        let took = started.elapsed();
        assert!(took < Duration::from_millis(300), "{took:?}");
    }

    #[test]
    fn waits_for_the_last_pipe_to_close() {
        let (closed, open) = (pipe(nothing(), true), pipe(nothing(), false));
        let flag = open.1.clone();
        let started = std::time::Instant::now();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(150));
            *flag.lock().unwrap() = true;
        });
        settle(&[&closed, &open]);
        let took = started.elapsed();
        assert!(
            took >= Duration::from_millis(150) && took < Duration::from_millis(800),
            "{took:?}"
        );
    }

    #[test]
    fn feeds_stdin() {
        let args = vec!["-s".to_string()];
        let out = run(Spec {
            program: "/bin/sh",
            args: &args,
            cwd: Path::new("/"),
            path: "/usr/bin:/bin",
            stdin: Some("echo from-stdin\n"),
            timeout: Duration::from_secs(5),
        })
        .unwrap();
        assert_eq!(out.stdout.trim(), "from-stdin");
    }

    #[test]
    fn path_puts_tool_dirs_first_without_duplicates() {
        let p = path_for(&["/Users/x/.local/bin/kitchen", "/opt/homebrew/bin/bd"]);
        assert_eq!(
            p,
            "/Users/x/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        );
    }
}
