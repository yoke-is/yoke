//! 1Password through its `op` CLI: where `op` is, and the one runner every call goes through.
//! Backing up and restoring a project's `.env` files builds on this
//! (docs/superpowers/specs/2026-12-13-onepassword-env-design.md).
//!
//! The runner adds the chosen account, gives `op` a fixed PATH, kills it after `OP_TIMEOUT`,
//! and stops when the global stop does. Its errors never carry `op`'s stdout, which for
//! `document get` or `item get` can be a secret, and never a home path.

use crate::exec::{self, Spec};
use serde::{Deserialize, Serialize};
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

/// The app's gate, which the global stop shuts and opens (see `follow`).
pub static GATE: Gate = Gate::new();

/// Keep `gate` shut while `stop` is stopped: from now, as after a relaunch while
/// stopped, and on each stop and resume after. Each change sets the gate from the
/// stop's state as it is then, not from the order the changes were told in.
pub fn follow(stop: &std::sync::Arc<crate::stop::Stop>, gate: &'static Gate) {
    // One look-and-set at a time, so a late one can't undo a newer one.
    let turn = std::sync::Arc::new(std::sync::Mutex::new(()));
    let sync = move |s: Option<&crate::stop::Stop>| {
        let _one = turn.lock().unwrap_or_else(|e| e.into_inner());
        // A stop that's gone can't say resume: the gate stays shut.
        if s.is_none_or(|s| s.is_stopped()) {
            gate.stop()
        } else {
            gate.resume()
        }
    };
    // Subscribed before the first look, so a stop between the two isn't missed.
    let weak = std::sync::Arc::downgrade(stop);
    let told = sync.clone();
    stop.subscribe(move |_| told(weak.upgrade().as_deref()));
    sync(Some(stop));
}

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

/// A 1Password account signed in on this Mac, as `op account list` names it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Account {
    pub user_uuid: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Vault {
    pub id: String,
    pub name: String,
}

/// Where backups go: one account and one of its vaults, chosen by the person in Settings.
/// Kept machine-wide, never per project, so a repository can't redirect it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Choice {
    /// The account's `user_uuid`.
    pub account: String,
    pub vault: Vault,
}

/// How far the 1Password setup has got, from one `op account list`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Readiness {
    CliMissing,
    /// The CLI answers but sees no account: the desktop app's CLI integration is off.
    IntegrationOff,
    /// More than one account is signed in and none is chosen yet.
    AccountAmbiguous {
        accounts: Vec<Account>,
    },
    Ready {
        account: Account,
    },
    TimedOut,
    Stopped,
    /// An answer Yoke doesn't recognise; never guessed into one of the states above.
    NoAnswer {
        message: String,
    },
}

/// What Settings shows: how far setup got, and where backups go if that is settled.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Status {
    #[serde(flatten)]
    pub readiness: Readiness,
    /// The saved choice, when its account is the one ready now.
    pub choice: Option<Choice>,
    /// Every account signed in on this Mac, so a saved choice can move to another one.
    pub accounts: Vec<Account>,
    /// A choice is saved but its account isn't signed in on this Mac now.
    pub chosen_account_missing: bool,
}

/// Read `op account list`'s answer into a status, given the saved choice.
pub fn status(listed: Result<OpOutput, OpError>, saved: Option<&Choice>) -> Status {
    let accounts = match listed {
        Err(OpError::NotInstalled) => return unsettled(Readiness::CliMissing, false),
        Err(OpError::TimedOut) => return unsettled(Readiness::TimedOut, false),
        Err(OpError::Stopped) => return unsettled(Readiness::Stopped, false),
        Err(e @ OpError::Failed { .. }) => {
            return unsettled(
                Readiness::NoAnswer {
                    message: e.to_string(),
                },
                false,
            )
        }
        // No accounts may come back as an empty answer rather than `[]`.
        Ok(out) if out.stdout.trim().is_empty() => Vec::new(),
        Ok(out) => match serde_json::from_str::<Vec<Account>>(out.stdout.trim()) {
            Ok(a) => a,
            Err(_) => {
                return unsettled(
                    Readiness::NoAnswer {
                        message: "1Password's account list wasn't readable".into(),
                    },
                    false,
                )
            }
        },
    };
    if let Some((c, account)) =
        saved.and_then(|c| Some((c, accounts.iter().find(|a| a.user_uuid == c.account)?)))
    {
        return Status {
            readiness: Readiness::Ready {
                account: account.clone(),
            },
            choice: Some(c.clone()),
            accounts: accounts.clone(),
            chosen_account_missing: false,
        };
    }
    let readiness = match accounts.len() {
        0 => Readiness::IntegrationOff,
        1 => Readiness::Ready {
            account: accounts[0].clone(),
        },
        _ => Readiness::AccountAmbiguous {
            accounts: accounts.clone(),
        },
    };
    Status {
        readiness,
        choice: None,
        accounts,
        chosen_account_missing: saved.is_some(),
    }
}

fn unsettled(readiness: Readiness, missing: bool) -> Status {
    Status {
        readiness,
        choice: None,
        accounts: Vec::new(),
        chosen_account_missing: missing,
    }
}

/// The vaults in `op vault list`'s answer.
pub fn vaults(out: &OpOutput) -> Result<Vec<Vault>, OpError> {
    serde_json::from_str(out.stdout.trim()).map_err(|_| OpError::Failed {
        code: None,
        message: "the vault list wasn't readable".into(),
    })
}

/// A choice the person could have made in Settings, cleaned to save: ids `op` could have
/// written, and a vault name short and plain enough to show and log as it is.
pub fn check_choice(c: Choice) -> Result<Choice, &'static str> {
    if !is_id(&c.account) || !is_id(&c.vault.id) {
        return Err("that isn't a 1Password account or vault");
    }
    let name = c.vault.name.trim();
    if name.is_empty() || name.chars().count() > 200 || name.chars().any(hidden) {
        return Err("that vault's name can't be shown");
    }
    Ok(Choice {
        vault: Vault {
            name: name.to_string(),
            ..c.vault
        },
        ..c
    })
}

/// A character that draws nothing or reorders what's around it, so a name holding one could
/// read as another.
fn hidden(ch: char) -> bool {
    ch.is_control()
        || matches!(ch,
            '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{180E}'
            | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2064}'
            | '\u{2066}'..='\u{206F}' | '\u{2800}' | '\u{3164}' | '\u{FE00}'..='\u{FE0F}'
            | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF9}'..='\u{FFFB}'
            | '\u{E0000}'..='\u{E007F}' | '\u{E0100}'..='\u{E01EF}')
}

/// An account or vault id as `op` writes them: letters and digits only, so one can't be
/// read as a flag or carry anything else into an argv.
pub fn is_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::time::Instant;

    #[test]
    fn the_global_stop_stops_and_resumes_the_gate_and_a_launch_stopped_starts_stopped() {
        static G: Gate = Gate::new();
        let d = tempfile::tempdir().unwrap();
        let before = std::sync::Arc::new(crate::stop::Stop::load(d.path()));
        before.stop("key");
        // Relaunched while stopped: the gate starts shut.
        let s = std::sync::Arc::new(crate::stop::Stop::load(d.path()));
        follow(&s, &G);
        assert!(G.is_stopped());
        s.resume(&[]).unwrap();
        assert!(!G.is_stopped());
        s.stop("button");
        assert!(G.is_stopped());
        // A call through the gate is refused while stopped.
        let refused = Op::with("/bin/echo", None, &G, OP_TIMEOUT).run(vault_list_argv());
        assert_eq!(refused.unwrap_err(), OpError::Stopped);
    }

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

    fn listed(json: &str) -> Result<OpOutput, OpError> {
        Ok(OpOutput {
            stdout: json.to_string(),
        })
    }

    const TWO: &str = r#"[{"user_uuid":"AAA","email":"a@x.com","url":"x.1password.com","account_uuid":"Q"},
        {"user_uuid":"BBB","email":"b@y.com","url":"y.1password.com","account_uuid":"R"}]"#;

    fn chosen(account: &str) -> Choice {
        Choice {
            account: account.into(),
            vault: Vault {
                id: "v1".into(),
                name: "Backups".into(),
            },
        }
    }

    #[test]
    fn readiness_follows_the_setup_chain_one_step_at_a_time() {
        let state = |r: Result<OpOutput, OpError>| status(r, None).readiness;
        assert_eq!(state(Err(OpError::NotInstalled)), Readiness::CliMissing);
        assert_eq!(state(listed("[]")), Readiness::IntegrationOff);
        assert!(
            matches!(state(listed(TWO)), Readiness::AccountAmbiguous { accounts } if accounts.len() == 2)
        );
        let one = r#"[{"user_uuid":"AAA","email":"a@x.com","url":"x"}]"#;
        assert!(
            matches!(state(listed(one)), Readiness::Ready { account } if account.user_uuid == "AAA")
        );
        assert_eq!(
            status(listed(one), None).choice,
            None,
            "a ready account still has no vault until one is chosen"
        );
    }

    #[test]
    fn waiting_too_long_a_stop_or_an_odd_answer_is_never_shown_as_integration_off() {
        let state = |r: Result<OpOutput, OpError>| status(r, None).readiness;
        assert_eq!(state(Err(OpError::TimedOut)), Readiness::TimedOut);
        assert_eq!(state(Err(OpError::Stopped)), Readiness::Stopped);
        let failed = Err(OpError::Failed {
            code: Some(1),
            message: "[ERROR] something new".into(),
        });
        assert_eq!(
            state(failed),
            Readiness::NoAnswer {
                message: "1Password: [ERROR] something new".into()
            }
        );
        assert!(matches!(
            state(listed("not json")),
            Readiness::NoAnswer { .. }
        ));
    }

    #[test]
    fn a_saved_choice_settles_two_accounts_until_its_account_signs_out() {
        let s = status(listed(TWO), Some(&chosen("BBB")));
        assert!(matches!(&s.readiness, Readiness::Ready { account } if account.user_uuid == "BBB"));
        assert_eq!(s.choice, Some(chosen("BBB")));
        assert!(!s.chosen_account_missing);

        let gone = status(listed(TWO), Some(&chosen("ZZZ")));
        assert!(matches!(gone.readiness, Readiness::AccountAmbiguous { .. }));
        assert_eq!(gone.choice, None);
        assert!(gone.chosen_account_missing);
    }

    #[test]
    fn the_status_reads_as_one_flat_object_for_the_ui() {
        let s = status(listed(TWO), Some(&chosen("AAA")));
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["state"], "ready");
        assert_eq!(v["account"]["email"], "a@x.com");
        assert_eq!(v["choice"]["vault"]["name"], "Backups");
    }

    #[test]
    fn an_empty_answer_reads_as_no_accounts() {
        assert_eq!(
            status(listed(""), None).readiness,
            Readiness::IntegrationOff
        );
    }

    #[test]
    fn every_signed_in_account_comes_back_with_a_settled_choice() {
        let s = status(listed(TWO), Some(&chosen("AAA")));
        assert_eq!(
            s.accounts
                .iter()
                .map(|a| a.user_uuid.as_str())
                .collect::<Vec<_>>(),
            ["AAA", "BBB"]
        );
    }

    #[test]
    fn a_choice_needs_plain_ids_and_a_showable_vault_name() {
        assert_eq!(check_choice(chosen("AAA")), Ok(chosen("AAA")));
        assert!(check_choice(chosen("--vault")).is_err());
        let mut odd = chosen("AAA");
        for name in [
            "",
            "   ",
            "line\nbreak",
            "Back\u{202E}spu",
            "Ba\u{200B}ckups",
            "Back\u{2028}ups",
            "Backups\u{E0041}",
            "Backups\u{3164}",
            "Backups\u{FE0F}",
            &"n".repeat(201),
        ] {
            odd.vault.name = name.to_string();
            assert!(check_choice(odd.clone()).is_err(), "{name:?}");
        }
        odd.vault.name = "  Backups ".into();
        assert_eq!(check_choice(odd.clone()).unwrap().vault.name, "Backups");
        odd.vault.id = "v 1".into();
        assert!(check_choice(odd).is_err());
    }

    #[test]
    fn ids_are_letters_and_digits_only() {
        assert!(is_id("ABCDEFGHIJKLMNOPQRSTUVWXYZ"));
        for bad in ["", "--vault", "a b", "x;rm", &"a".repeat(65)] {
            assert!(!is_id(bad), "{bad}");
        }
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
