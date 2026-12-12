//! Subscription accounts: each is a folder the Claude Code or Codex CLI keeps its own login in
//! (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`). Yoke stores only the folder path and reads non-secret
//! files: who the folder is logged in as (`.claude.json`'s `oauthAccount`) and plan usage, which the
//! CLIs themselves report — Claude Code to its status line (copied to `yoke-usage.json` by a tap),
//! Codex into its session logs. Credentials, keychain items and `auth.json`'s contents are never read.

use crate::store::{home, new_id, read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

const FILE: &str = "accounts.json";
const USAGE: &str = "yoke-usage.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Account {
    pub id: String,
    pub provider: String,
    pub label: String,
    /// The folder exactly as created; `""` is this Mac's own login. Never re-spelled: Claude Code
    /// keys its keychain item on the raw string, so `dir/` would be a different, logged-out account.
    pub dir: String,
    /// The email first seen logged in here; a later different one is a warning.
    pub expected_email: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Accounts {
    accounts: Vec<Account>,
    /// The account whose login is running in Terminal; only one at a time, since a second
    /// login can receive the first one's browser callback and land in the wrong folder.
    pending: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Window {
    pub name: String,
    pub used_percent: f64,
    pub resets_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Meter {
    pub windows: Vec<Window>,
    pub plan: Option<String>,
    /// Unix seconds of the CLI's last report.
    pub as_of: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AccountView {
    #[serde(flatten)]
    pub account: Account,
    pub logged_in: bool,
    pub email: Option<String>,
    pub warning: Option<String>,
    pub meter: Option<Meter>,
    /// Claude only: whether the status-line tap that feeds the meter is installed.
    pub tap: bool,
    pub pending: bool,
}

fn load(store: &Store) -> io::Result<Accounts> {
    let mut a: Accounts = read_json(&store.dir().join(FILE))?.unwrap_or_default();
    for p in ["claude", "codex"] {
        if !a
            .accounts
            .iter()
            .any(|x| x.provider == p && x.dir.is_empty())
        {
            let label = format!(
                "This Mac's {} login",
                if p == "claude" { "Claude" } else { "Codex" }
            );
            a.accounts.push(Account {
                id: format!("{p}-default"),
                provider: p.into(),
                label,
                dir: String::new(),
                expected_email: None,
            });
        }
    }
    Ok(a)
}

/// The CLI's own folder for an account: its `dir`, else the CLI's default.
fn cli_dir(a: &Account) -> PathBuf {
    match (a.dir.is_empty(), a.provider.as_str()) {
        (false, _) => PathBuf::from(&a.dir),
        (true, "claude") => home().join(".claude"),
        (true, _) => home().join(".codex"),
    }
}

/// Claude Code's config file: `$HOME/.claude.json` for the default login, `<dir>/.claude.json` otherwise.
fn claude_json(a: &Account) -> PathBuf {
    if a.dir.is_empty() {
        home().join(".claude.json")
    } else {
        Path::new(&a.dir).join(".claude.json")
    }
}

fn claude_email(a: &Account) -> Option<String> {
    let v: Value = read_json(&claude_json(a)).ok()??;
    v["oauthAccount"]["emailAddress"]
        .as_str()
        .map(str::to_string)
}

fn mtime(p: &Path) -> i64 {
    p.metadata()
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() as i64)
}

/// The status-line JSON's `rate_limits` (`five_hour`, `seven_day`).
pub fn claude_meter(path: &Path) -> Option<Meter> {
    let v: Value = read_json(path).ok()??;
    let windows: Vec<Window> = [("five_hour", "5h"), ("seven_day", "7d")]
        .iter()
        .filter_map(|(k, name)| {
            let w = &v["rate_limits"][k];
            Some(Window {
                name: name.to_string(),
                used_percent: w["used_percentage"].as_f64()?,
                resets_at: w["resets_at"].as_i64()?,
            })
        })
        .collect();
    (!windows.is_empty()).then(|| Meter {
        windows,
        plan: None,
        as_of: mtime(path),
    })
}

/// The newest `rate_limits` Codex logged under `<home>/sessions/YYYY/MM/DD/rollout-*.jsonl`.
pub fn codex_meter(home: &Path) -> Option<Meter> {
    let newest = |d: &Path| -> Vec<PathBuf> {
        let mut v: Vec<PathBuf> = std::fs::read_dir(d)
            .map(|r| r.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        v.sort();
        v.reverse();
        v
    };
    let mut day = home.join("sessions");
    for _ in 0..3 {
        day = newest(&day).into_iter().find(|p| p.is_dir())?;
    }
    newest(&day)
        .iter()
        .filter(|p| p.extension().is_some_and(|e| e == "jsonl"))
        .take(5)
        .find_map(|f| codex_meter_in(f))
}

fn codex_meter_in(file: &Path) -> Option<Meter> {
    let mut f = std::fs::File::open(file).ok()?;
    let len = f.metadata().ok()?.len();
    f.seek(SeekFrom::Start(len.saturating_sub(256 * 1024)))
        .ok()?;
    let mut buf = Vec::new();
    f.take(256 * 1024).read_to_end(&mut buf).ok()?;
    // The cut can land inside a character; only whole lines after it are parsed.
    let tail = String::from_utf8_lossy(&buf);
    tail.lines()
        .rev()
        .filter(|l| l.contains("\"rate_limits\""))
        .find_map(|l| {
            let v: Value = serde_json::from_str(l).ok()?;
            let rl = v["payload"]["rate_limits"].as_object()?;
            let windows: Vec<Window> = ["primary", "secondary"]
                .iter()
                .filter_map(|k| {
                    let w = rl.get(*k)?;
                    let mins = w["window_minutes"].as_i64()?;
                    let name = if mins % 1440 == 0 {
                        format!("{}d", mins / 1440)
                    } else if mins % 60 == 0 {
                        format!("{}h", mins / 60)
                    } else {
                        format!("{mins}m")
                    };
                    Some(Window {
                        name,
                        used_percent: w["used_percent"].as_f64()?,
                        resets_at: w["resets_at"].as_i64()?,
                    })
                })
                .collect();
            (!windows.is_empty()).then(|| Meter {
                windows,
                plan: rl
                    .get("plan_type")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                as_of: mtime(file),
            })
        })
}

/// The status-line command that copies Claude Code's status JSON to `yoke-usage.json`, only when it
/// carries `rate_limits` (a session reports them after its first reply), and prints nothing.
pub fn tap_command(dir: &Path) -> String {
    let q = |p: PathBuf| format!("'{}'", p.display().to_string().replace('\'', r"'\''"));
    let (out, tmp) = (q(dir.join(USAGE)), q(dir.join(".yoke-usage.$$.tmp")));
    format!("t={tmp}; cat > \"$t\"; if grep -q '\"rate_limits\"' \"$t\"; then mv -f \"$t\" {out}; else rm -f \"$t\"; fi")
}

fn tap_installed(dir: &Path) -> bool {
    let s: Option<Value> = read_json(&dir.join("settings.json")).ok().flatten();
    s.and_then(|s| {
        s["statusLine"]["command"]
            .as_str()
            .map(|c| c.contains(USAGE))
    })
    .unwrap_or(false)
}

/// Install the tap as the account's status line; refuses to replace someone's own status line.
pub fn meter_on(store: &Store, id: &str) -> io::Result<()> {
    let a = load(store)?
        .accounts
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account {id}")))?;
    let dir = cli_dir(&a);
    let path = dir.join("settings.json");
    let mut s: Value = read_json(&path)?.unwrap_or_else(|| serde_json::json!({}));
    if !s["statusLine"].is_null() && !tap_installed(&dir) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "{} already has a status line; Yoke won't replace it",
                path.display()
            ),
        ));
    }
    s["statusLine"] = serde_json::json!({ "type": "command", "command": tap_command(&dir) });
    write_json(&path, &s)
}

/// Every account with what its folder says now. Records the first email seen and clears a
/// finished pending login.
pub fn list(store: &Store) -> io::Result<Vec<AccountView>> {
    let _g = store.lock();
    let mut a = load(store)?;
    let mut views = Vec::new();
    for acc in a.accounts.iter_mut() {
        let dir = cli_dir(acc);
        let (email, logged_in, meter, tap) = if acc.provider == "claude" {
            let e = claude_email(acc);
            (
                e.clone(),
                e.is_some(),
                claude_meter(&dir.join(USAGE)),
                tap_installed(&dir),
            )
        } else {
            (
                None,
                dir.join("auth.json").exists(),
                codex_meter(&dir),
                false,
            )
        };
        if acc.expected_email.is_none() {
            acc.expected_email = email.clone();
        }
        let warning = match (&acc.expected_email, &email) {
            (Some(want), Some(got)) if want != got => {
                Some(format!("This folder now logs in as {got}, not {want}."))
            }
            _ => None,
        };
        if logged_in && a.pending.as_deref() == Some(acc.id.as_str()) {
            a.pending = None;
        }
        views.push(AccountView {
            account: acc.clone(),
            logged_in,
            email,
            warning,
            meter,
            tap,
            pending: false,
        });
    }
    for v in views.iter_mut() {
        v.pending = a.pending.as_deref() == Some(v.account.id.as_str());
    }
    write_json(&store.dir().join(FILE), &a)?;
    Ok(views)
}

/// Make a folder for a new account and return the login command to run in Terminal.
pub fn add(store: &Store, provider: &str, label: &str) -> io::Result<(Account, String)> {
    let bad = |m: String| io::Error::new(io::ErrorKind::InvalidInput, m);
    if provider != "claude" && provider != "codex" {
        return Err(bad(format!("unknown provider {provider}")));
    }
    let label = label.trim();
    if label.is_empty() {
        return Err(bad("Name the account".into()));
    }
    let _g = store.lock();
    let mut a = load(store)?;
    if let Some(p) = a
        .pending
        .as_ref()
        .and_then(|p| a.accounts.iter().find(|x| &x.id == p))
    {
        return Err(bad(format!(
            "Finish signing in to {} first, or remove it",
            p.label
        )));
    }
    let id = new_id().to_lowercase();
    let dir = store.dir().join("accounts").join(&id);
    std::fs::create_dir_all(&dir)?;
    let dir = dir
        .to_str()
        .ok_or_else(|| bad("account folder isn't UTF-8".into()))?
        .to_string();
    let acc = Account {
        id: id.clone(),
        provider: provider.into(),
        label: label.into(),
        dir,
        expected_email: None,
    };
    let q = format!("'{}'", acc.dir.replace('\'', r"'\''"));
    let cmd = if provider == "claude" {
        format!("CLAUDE_CONFIG_DIR={q} claude auth login")
    } else {
        format!("CODEX_HOME={q} codex login")
    };
    a.accounts.push(acc.clone());
    a.pending = Some(id);
    write_json(&store.dir().join(FILE), &a)?;
    if provider == "claude" {
        drop(_g);
        meter_on(store, &acc.id)?;
    }
    Ok((acc, cmd))
}

/// Forget an added account. Its folder (and the CLI's login for it) is left alone.
pub fn remove(store: &Store, id: &str) -> io::Result<()> {
    let _g = store.lock();
    let mut a = load(store)?;
    if a.accounts.iter().any(|x| x.id == id && x.dir.is_empty()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "This Mac's own login can't be removed",
        ));
    }
    a.accounts.retain(|x| x.id != id);
    if a.pending.as_deref() == Some(id) {
        a.pending = None;
    }
    write_json(&store.dir().join(FILE), &a)
}

/// Run `cmd` in a new Terminal window.
pub fn open_terminal(cmd: &str) -> io::Result<()> {
    let script = format!(
        "tell application \"Terminal\"\nactivate\ndo script \"{}\"\nend tell",
        cmd.replace('\\', "\\\\").replace('"', "\\\"")
    );
    let st = std::process::Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .status()?;
    if st.success() {
        Ok(())
    } else {
        Err(io::Error::other("couldn't open Terminal"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    #[test]
    fn claude_meter_reads_status_line_rate_limits() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join(USAGE);
        std::fs::write(&p, r#"{"rate_limits":{"five_hour":{"used_percentage":23.5,"resets_at":1738425600},"seven_day":{"used_percentage":41.2,"resets_at":1738857600}}}"#).unwrap();
        let m = claude_meter(&p).unwrap();
        assert_eq!(
            m.windows,
            vec![
                Window {
                    name: "5h".into(),
                    used_percent: 23.5,
                    resets_at: 1738425600
                },
                Window {
                    name: "7d".into(),
                    used_percent: 41.2,
                    resets_at: 1738857600
                },
            ]
        );
        std::fs::write(&p, r#"{"model":{}}"#).unwrap();
        assert_eq!(claude_meter(&p), None);
    }

    #[test]
    fn codex_meter_takes_the_newest_logged_rate_limits() {
        let d = tempfile::tempdir().unwrap();
        let old = d.path().join("sessions/2026/12/10");
        let new = d.path().join("sessions/2026/12/11");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::create_dir_all(&new).unwrap();
        let line = |pct: f64| {
            format!(
                r#"{{"type":"event_msg","payload":{{"type":"token_count","rate_limits":{{"primary":{{"used_percent":{pct},"window_minutes":10080,"resets_at":1797656720}},"secondary":null,"plan_type":"prolite"}}}}}}"#
            )
        };
        std::fs::write(old.join("rollout-a.jsonl"), line(90.0)).unwrap();
        std::fs::write(
            new.join("rollout-b.jsonl"),
            format!("{}\n{}\n{{\"type\":\"x\"}}\n", line(10.0), line(12.0)),
        )
        .unwrap();
        let m = codex_meter(d.path()).unwrap();
        assert_eq!(
            m.windows,
            vec![Window {
                name: "7d".into(),
                used_percent: 12.0,
                resets_at: 1797656720
            }]
        );
        assert_eq!(m.plan.as_deref(), Some("prolite"));
    }

    #[test]
    fn tap_copies_only_status_json_that_carries_rate_limits() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("it's here");
        std::fs::create_dir_all(&dir).unwrap();
        let run = |input: &str| {
            use std::io::Write;
            let mut c = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(tap_command(&dir))
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            c.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
            let out = c.wait_with_output().unwrap();
            assert!(out.status.success());
            assert!(out.stdout.is_empty(), "the tap prints nothing");
        };
        run(r#"{"rate_limits":{"five_hour":{"used_percentage":5,"resets_at":1}}}"#);
        run(r#"{"model":{}}"#);
        assert_eq!(
            claude_meter(&dir.join(USAGE)).unwrap().windows[0].used_percent,
            5.0
        );
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "no temp files left"
        );
    }

    #[test]
    fn meter_on_installs_the_tap_but_never_replaces_a_status_line() {
        let (_d, s) = store();
        let (acc, cmd) = add(&s, "claude", "Work").unwrap();
        assert!(cmd.starts_with(&format!(
            "CLAUDE_CONFIG_DIR='{}' claude auth login",
            acc.dir
        )));
        assert!(
            tap_installed(Path::new(&acc.dir)),
            "a new Claude account gets the tap"
        );
        meter_on(&s, &acc.id).unwrap();
        std::fs::write(
            Path::new(&acc.dir).join("settings.json"),
            r#"{"statusLine":{"type":"command","command":"mine"}}"#,
        )
        .unwrap();
        assert_eq!(
            meter_on(&s, &acc.id).unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
    }

    #[test]
    fn one_login_at_a_time_and_identity_changes_warn() {
        let (_d, s) = store();
        let (a, _) = add(&s, "claude", "Work").unwrap();
        assert!(add(&s, "codex", "Other")
            .unwrap_err()
            .to_string()
            .contains("Finish signing in to Work"));
        let cfg = |email: &str| {
            std::fs::write(
                Path::new(&a.dir).join(".claude.json"),
                format!(r#"{{"oauthAccount":{{"emailAddress":"{email}"}}}}"#),
            )
            .unwrap()
        };
        cfg("me@example.com");
        let v = list(&s)
            .unwrap()
            .into_iter()
            .find(|v| v.account.id == a.id)
            .unwrap();
        assert_eq!(
            (v.logged_in, v.pending, v.warning.clone()),
            (true, false, None)
        );
        assert_eq!(v.account.expected_email.as_deref(), Some("me@example.com"));
        add(&s, "codex", "Other").expect("the first login finished");
        cfg("someone@else.com");
        let v = list(&s)
            .unwrap()
            .into_iter()
            .find(|v| v.account.id == a.id)
            .unwrap();
        assert_eq!(
            v.warning.as_deref(),
            Some("This folder now logs in as someone@else.com, not me@example.com.")
        );
    }

    #[test]
    fn defaults_are_listed_and_kept() {
        let (_d, s) = store();
        let ids: Vec<String> = load(&s)
            .unwrap()
            .accounts
            .into_iter()
            .map(|a| a.id)
            .collect();
        assert_eq!(ids, ["claude-default", "codex-default"]);
        assert!(remove(&s, "claude-default").is_err());
    }
}
