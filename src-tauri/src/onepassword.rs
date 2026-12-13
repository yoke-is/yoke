//! 1Password through its `op` CLI: where `op` is, and the one runner every call goes through.
//! Backing up and restoring a project's `.env` files builds on this
//! (docs/superpowers/specs/2026-12-13-onepassword-env-design.md).
//!
//! The runner adds the chosen account, gives `op` a fixed PATH, kills it after `OP_TIMEOUT`,
//! and stops when the global stop does. Its errors never carry `op`'s stdout, which for
//! `document get` or `item get` can be a secret, and never a home path.

use crate::exec::{self, Spec};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

/// Long enough for the person to answer a Touch ID prompt.
pub const OP_TIMEOUT: Duration = Duration::from_secs(60);
/// `op`'s PATH: the places it and the tools it calls live, nothing from the person's shell.
const OP_ENV_PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";

/// `op` where Homebrew or 1Password's installer puts it.
pub fn op_path() -> Option<&'static str> {
    ["/opt/homebrew/bin/op", "/usr/local/bin/op"]
        .into_iter()
        .find(|p| Path::new(p).is_file())
}

/// Lets `op` calls run, or stops them. Stopping kills calls already running and refuses
/// new ones until `resume`.
pub struct Gate {
    stopped: AtomicBool,
    /// Bumped by each stop, so a call that began before a stop ends even if a resume
    /// follows quickly.
    stops: AtomicU64,
}

impl Gate {
    pub const fn new() -> Self {
        Gate {
            stopped: AtomicBool::new(false),
            stops: AtomicU64::new(0),
        }
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::SeqCst);
        self.stops.fetch_add(1, Ordering::SeqCst);
    }

    pub fn resume(&self) {
        self.stopped.store(false, Ordering::SeqCst);
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::SeqCst)
    }
}

impl Default for Gate {
    fn default() -> Self {
        Self::new()
    }
}

/// The app's gate. The global stop isn't built yet; when it is, it stops and resumes this.
pub static GATE: Gate = Gate::new();

#[derive(Debug, Clone, PartialEq)]
pub enum OpError {
    /// No `op` where it's installed, or it couldn't be started.
    NotInstalled,
    /// Everything is stopped.
    Stopped,
    /// `op` didn't answer within the limit, perhaps waiting on a Touch ID prompt, and was killed.
    TimedOut,
    /// `op` answered with a failure. `message` is its stderr with home paths taken out.
    Failed { code: Option<i32>, message: String },
}

impl std::fmt::Display for OpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OpError::NotInstalled => write!(f, "the 1Password CLI isn't installed"),
            OpError::Stopped => write!(f, "Everything is stopped. Resume to use 1Password."),
            OpError::TimedOut => write!(f, "1Password didn't answer in time"),
            OpError::Failed { message, .. } if message.is_empty() => {
                write!(f, "1Password didn't answer")
            }
            OpError::Failed { message, .. } => write!(f, "1Password: {message}"),
        }
    }
}

/// A successful call's stdout. Only the caller that asked reads it.
#[derive(Debug, Clone)]
pub struct OpOutput {
    pub stdout: String,
}

/// One way to call `op`: which binary, as which account, under which gate.
pub struct Op<'a> {
    program: &'a str,
    /// The account's user UUID, added as `--account`; none for `op account list`.
    account: Option<&'a str>,
    gate: &'a Gate,
    timeout: Duration,
}

impl<'a> Op<'a> {
    /// The installed `op`, under the app's gate.
    pub fn installed(account: Option<&'a str>) -> Result<Op<'a>, OpError> {
        let program = op_path().ok_or(OpError::NotInstalled)?;
        Ok(Op::with(program, account, &GATE, OP_TIMEOUT))
    }

    pub fn with(
        program: &'a str,
        account: Option<&'a str>,
        gate: &'a Gate,
        timeout: Duration,
    ) -> Op<'a> {
        Op {
            program,
            account,
            gate,
            timeout,
        }
    }

    /// Run `op` with `args` (from one of the `*_argv` builders). The only place `op` runs.
    pub fn run(&self, mut args: Vec<String>) -> Result<OpOutput, OpError> {
        if self.gate.is_stopped() {
            return Err(OpError::Stopped);
        }
        let stops = self.gate.stops.load(Ordering::SeqCst);
        if let Some(account) = self.account {
            args.extend(["--account".to_string(), account.to_string()]);
        }
        let out = exec::run_until(
            Spec {
                program: self.program,
                args: &args,
                cwd: Path::new("/"),
                path: OP_ENV_PATH,
                stdin: None,
                timeout: self.timeout,
            },
            // A stop that lands between the check above and reading the count still stops it.
            &|| self.gate.is_stopped() || self.gate.stops.load(Ordering::SeqCst) != stops,
        )
        .map_err(|e| match e {
            exec::ExecError::Timeout { .. } => OpError::TimedOut,
            exec::ExecError::Spawn(_) if !Path::new(self.program).is_file() => {
                OpError::NotInstalled
            }
            exec::ExecError::Spawn(_) => OpError::Failed {
                code: None,
                message: "couldn't start the 1Password CLI".into(),
            },
        })?
        .ok_or(OpError::Stopped)?;
        if out.success() {
            return Ok(OpOutput { stdout: out.stdout });
        }
        Err(OpError::Failed {
            code: out.code,
            message: without_home(
                out.stderr.trim(),
                &std::env::var("HOME").unwrap_or_default(),
            ),
        })
    }
}

/// `text` with the home folder written as `~`, so no error names the person's account folder.
/// Only whole path components match: with home `/Users/al`, `/Users/alice` is left alone.
fn without_home(text: &str, home: &str) -> String {
    let home = home.trim_end_matches('/');
    if home.is_empty() {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(home) {
        let after = &rest[at + home.len()..];
        let whole = after
            .chars()
            .next()
            .is_none_or(|c| c == '/' || c.is_whitespace() || "'\"`,:;)".contains(c));
        out.push_str(&rest[..at]);
        out.push_str(if whole { "~" } else { home });
        rest = after;
    }
    out.push_str(rest);
    out
}

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|p| p.to_string()).collect()
}

/// The signed-in accounts. Run without `--account`: it is how the account is chosen.
pub fn account_list_argv() -> Vec<String> {
    argv(&["account", "list", "--format", "json"])
}

/// The vaults the chosen account can see.
pub fn vault_list_argv() -> Vec<String> {
    argv(&["vault", "list", "--format", "json"])
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    /// A fake `op` that records each argv (one per line) and acts on its first argument:
    /// `slow` sleeps, `fail` prints a secret-looking stdout and a stderr naming a home path.
    fn fake_op(dir: &Path) -> (String, std::path::PathBuf) {
        let log = dir.join("argv.log");
        let script = dir.join("op");
        let home = std::env::var("HOME").unwrap_or_default();
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\n\
                 echo \"$*\" >> '{log}'\n\
                 case \"$1\" in\n\
                 slow) sleep 30 ;;\n\
                 fail) echo 'OPENAI_API_KEY=sk-secret-value'; echo \"[ERROR] can't read {home}/proj/.env\" >&2; exit 1 ;;\n\
                 *) echo '[{{\"id\":\"v1\"}}]' ;;\n\
                 esac\n",
                log = log.display(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        (script.to_string_lossy().into_owned(), log)
    }

    fn logged(log: &Path) -> Vec<String> {
        std::fs::read_to_string(log)
            .unwrap_or_default()
            .lines()
            .map(String::from)
            .collect()
    }

    #[test]
    fn a_call_names_the_chosen_account_and_answers_with_stdout() {
        let dir = tempfile::tempdir().unwrap();
        let (op, log) = fake_op(dir.path());
        let gate = Gate::new();
        let out = Op::with(&op, Some("USERUUID"), &gate, OP_TIMEOUT)
            .run(vault_list_argv())
            .unwrap();
        assert_eq!(out.stdout.trim(), r#"[{"id":"v1"}]"#);
        assert_eq!(
            logged(&log),
            ["vault list --format json --account USERUUID"]
        );
        Op::with(&op, None, &gate, OP_TIMEOUT)
            .run(account_list_argv())
            .unwrap();
        assert_eq!(logged(&log)[1], "account list --format json");
    }

    #[test]
    fn a_failure_never_carries_stdout_or_a_home_path() {
        let dir = tempfile::tempdir().unwrap();
        let (op, _) = fake_op(dir.path());
        let gate = Gate::new();
        let err = Op::with(&op, None, &gate, OP_TIMEOUT)
            .run(argv(&["fail"]))
            .unwrap_err();
        let text = err.to_string();
        assert!(!text.contains("sk-secret-value"), "{text}");
        assert!(!text.contains("OPENAI_API_KEY"), "{text}");
        let home = std::env::var("HOME").unwrap();
        assert!(!text.contains(&home), "{text}");
        assert_eq!(text, "1Password: [ERROR] can't read ~/proj/.env");
        assert!(matches!(err, OpError::Failed { code: Some(1), .. }));
    }

    #[test]
    fn a_call_past_the_limit_is_killed_as_timed_out() {
        let dir = tempfile::tempdir().unwrap();
        let (op, _) = fake_op(dir.path());
        let gate = Gate::new();
        let start = Instant::now();
        let err = Op::with(&op, None, &gate, Duration::from_millis(300))
            .run(argv(&["slow"]))
            .unwrap_err();
        assert_eq!(err, OpError::TimedOut);
        assert_eq!(err.to_string(), "1Password didn't answer in time");
        assert!(start.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn stopping_kills_a_running_call_and_refuses_new_ones_until_resumed() {
        let dir = tempfile::tempdir().unwrap();
        let (op, log) = fake_op(dir.path());
        let gate = Gate::new();
        let start = Instant::now();
        let err = std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(200));
                gate.stop();
            });
            Op::with(&op, None, &gate, OP_TIMEOUT)
                .run(argv(&["slow"]))
                .unwrap_err()
        });
        assert_eq!(err, OpError::Stopped);
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "{:?}",
            start.elapsed()
        );

        let calls = logged(&log).len();
        let refused = Op::with(&op, None, &gate, OP_TIMEOUT).run(vault_list_argv());
        assert_eq!(refused.unwrap_err(), OpError::Stopped);
        assert_eq!(logged(&log).len(), calls, "a stopped gate never starts op");

        gate.resume();
        assert!(Op::with(&op, None, &gate, OP_TIMEOUT)
            .run(vault_list_argv())
            .is_ok());
    }

    #[test]
    fn a_stop_and_quick_resume_still_ends_a_call_that_began_before_it() {
        let dir = tempfile::tempdir().unwrap();
        let (op, _) = fake_op(dir.path());
        let gate = Gate::new();
        let err = std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(200));
                gate.stop();
                gate.resume();
            });
            Op::with(&op, None, &gate, OP_TIMEOUT)
                .run(argv(&["slow"]))
                .unwrap_err()
        });
        assert_eq!(err, OpError::Stopped);
    }

    #[test]
    fn only_whole_home_paths_are_hidden() {
        let home = "/Users/al";
        assert_eq!(
            without_home("can't read /Users/al/p/.env", home),
            "can't read ~/p/.env"
        );
        assert_eq!(without_home("in '/Users/al' now", home), "in '~' now");
        assert_eq!(
            without_home("/Users/alice/x and /Users/al", home),
            "/Users/alice/x and ~"
        );
        assert_eq!(without_home("nothing here", ""), "nothing here");
    }

    #[test]
    fn a_stop_between_the_check_and_the_start_still_stops_the_call() {
        let dir = tempfile::tempdir().unwrap();
        let (op, _) = fake_op(dir.path());
        let gate = Gate::new();
        let op = Op::with(&op, None, &gate, OP_TIMEOUT);
        // The stop is set, with no later stop to bump the count: only `is_stopped` can end it.
        let start = Instant::now();
        let err = std::thread::scope(|s| {
            s.spawn(|| {
                std::thread::sleep(Duration::from_millis(200));
                gate.stopped.store(true, Ordering::SeqCst);
            });
            op.run(argv(&["slow"])).unwrap_err()
        });
        assert_eq!(err, OpError::Stopped);
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "{:?}",
            start.elapsed()
        );
    }

    #[test]
    fn an_op_that_exists_but_cant_start_isnt_called_missing() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("op");
        std::fs::write(&script, "#!/bin/sh\necho hi\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o644)).unwrap();
        let gate = Gate::new();
        let err = Op::with(script.to_str().unwrap(), None, &gate, OP_TIMEOUT)
            .run(vault_list_argv())
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "1Password: couldn't start the 1Password CLI"
        );
    }

    #[test]
    fn no_op_at_the_path_reads_as_not_installed() {
        let gate = Gate::new();
        let err = Op::with("/nonexistent/op", None, &gate, OP_TIMEOUT)
            .run(vault_list_argv())
            .unwrap_err();
        assert_eq!(err, OpError::NotInstalled);
    }
}
