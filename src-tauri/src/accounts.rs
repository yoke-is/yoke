//! Subscription accounts: each is a folder the Claude Code or Codex CLI keeps its own login in
//! (`CLAUDE_CONFIG_DIR` / `CODEX_HOME`). Yoke stores only the folder path and reads non-secret
//! files: who the folder is logged in as (`.claude.json`'s `oauthAccount`) and plan usage, which the
//! CLIs themselves report. Claude Code reports to its status line, which kitchen shows per cook in
//! `kitchen status`; for Claude sessions outside kitchen an opt-in tap copies it to
//! `yoke-usage.json`. Codex reports into its session logs. Credentials, the CLIs' keychain items
//! and `auth.json`'s contents are never read here; [`crate::spend`] alone reads a Claude login's
//! access token, to ask for its monthly spend. A Claude account signed in from Add agent is a
//! `claude setup-token` token that Yoke files in the Keychain itself ([`crate::account_launch`]);
//! only the launcher reads it back, to start that account's agents.

// `accounts.json` says who signed in, so what this module writes is for its owner only.
use crate::account_launch::write_private as write_json;
use crate::store::{home, new_id, read_json, Store};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

mod token_identity;
pub(crate) use token_identity::file_token;
pub use token_identity::{identify_tokens, token_identity};

const FILE: &str = "accounts.json";
const USAGE: &str = "yoke-usage.json";
/// Each change Yoke makes to an account's Claude folder trust, one JSON line each.
const TRUST_LOG: &str = "account-trust.jsonl";
/// Each time an account takes, renews or stops using a one-year token, one JSON line each. Never
/// the token.
const TOKEN_LOG: &str = "account-tokens.jsonl";
/// [`TOKEN_LOG`]'s actions for a first token about to be saved, one whose account is saved, an
/// account about to be removed, a removal that couldn't be saved, and a token no account had, now
/// surely gone.
const SAVE_STARTED: &str = "save token started";
const IN_USE: &str = "token in use";
const REMOVE: &str = "remove token";
const REMOVE_FAILED: &str = "remove token failed";
const DELETED: &str = "token deleted";
/// A login still pending after this long was abandoned (or finished where Yoke can't see it).
const PENDING_SECS: i64 = 15 * 60;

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
    /// Signed in from Add agent: a `claude setup-token` token in the Keychain
    /// ([`crate::account_launch`]) runs its agents, not a login in `dir`.
    #[serde(default)]
    pub keychain: bool,
    /// A folder account that took a one-year token from Settings: its agents run on the token,
    /// still in `dir`, which keeps their conversations, folder trust and usage tap.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub keeps_folder: bool,
    /// When Yoke filed this account's token in the Keychain (Unix seconds); its end date counts
    /// from here. Unset for a token filed before Yoke recorded it: the Keychain item's date is
    /// used then.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_filed_at: Option<i64>,
    /// The person said this is not a duplicate of an account with the same login.
    #[serde(default)]
    pub keep_duplicate: bool,
    /// Whether this account trusts the host's projects. It does unless the person pressed Stop
    /// trusting projects (`false`); unset until Yoke has first trusted them. Only a Claude login
    /// in its own folder keeps its own folder trust ([`has_own_trust`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trust_projects: Option<bool>,
    /// The folders Yoke marked trusted in this account's Claude config, so taking the answer
    /// back unmarks exactly those and leaves ones the person trusted in Claude itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trusted: Vec<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Accounts {
    accounts: Vec<Account>,
    /// The account whose login is running in Terminal; only one at a time, since a second
    /// login can receive the first one's browser callback and land in the wrong folder.
    pending: Option<String>,
    /// Unix seconds the pending login started.
    pending_at: Option<i64>,
    /// The pending login is Sign in again for an account whose folder still names its email, so
    /// it ends when `claude auth status` says signed in, not when the email appears.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    relogin: bool,
    /// Per Claude account id: the Claude account its login was last seen signed in to, and when
    /// Yoke first saw it there.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    seen: std::collections::BTreeMap<String, SeenLogin>,
    /// Per token account id: the sign-in its token is from.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    sign_ins: std::collections::BTreeMap<String, token_identity::TokenSignIn>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct SeenLogin {
    account: String,
    /// Unix seconds; 0 when it was already signed in there the first time Yoke looked.
    since: i64,
}

/// Since when (Unix seconds) the login of account `id` has been signed in to the Claude account
/// `now_in`, recording a switch at `now`: a reading written earlier may be another account's. A
/// switch is dated to when Yoke first sees it, so a reading the new account wrote before that is
/// dropped too, until the next one. When the account can't be read (signed out, or the file
/// mid-rewrite), the last switch still holds.
fn signed_in_since(
    seen: &mut std::collections::BTreeMap<String, SeenLogin>,
    id: &str,
    now_in: Option<String>,
    now: i64,
) -> i64 {
    let Some(account) = now_in else {
        return seen.get(id).map_or(0, |s| s.since);
    };
    match seen.get(id) {
        Some(s) if s.account == account => s.since,
        last => {
            let since = if last.is_some() { now } else { 0 };
            seen.insert(id.to_string(), SeenLogin { account, since });
            since
        }
    }
}

impl Accounts {
    fn clear_pending(&mut self) {
        self.pending = None;
        self.pending_at = None;
        self.relogin = false;
    }

    /// Drop a pending login that has outlived `PENDING_SECS`.
    fn expire_pending(&mut self) {
        if self
            .pending_at
            .is_none_or(|t| now_secs() - t > PENDING_SECS)
        {
            self.clear_pending();
        }
    }
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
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
    /// Where the reading came from: `kitchen` (its cooks, read just now), `status line` (the tap)
    /// or `codex log`.
    pub source: &'static str,
}

/// Claude Code's status-line windows, by key and the name the meter shows.
const CLAUDE_WINDOWS: [(&str, &str); 2] = [("five_hour", "5h"), ("seven_day", "7d")];

fn claude_window(v: &Value, name: &str) -> Option<Window> {
    Some(Window {
        name: name.to_string(),
        used_percent: v["used_percentage"].as_f64()?,
        resets_at: v["resets_at"].as_i64()?,
    })
}

/// The windows a Claude Code `rate_limits` holds.
pub(crate) fn claude_windows(limits: &Value) -> Vec<Window> {
    CLAUDE_WINDOWS
        .iter()
        .filter_map(|(key, name)| claude_window(&limits[key], name))
        .collect()
}

/// The meter of a Claude account from its kitchen cooks' `(account, rate_limits)` readings, with
/// the opt-in tap's `rate_limits` (`tap`) as one more reading once a cook has reported. A cook with
/// no account runs on this Mac's own login. Every reading of one account holds the same
/// account-wide windows, each as of its own last reply; use only grows within a window, so a
/// window's newest reading is the one with the latest reset and, among those, the most use.
pub fn kitchen_meter(
    readings: &[(Option<String>, Value)],
    tap: Option<&Value>,
    acc: &Account,
    now: i64,
) -> Option<Meter> {
    let mine: Vec<&Value> = readings
        .iter()
        .filter(|(r, _)| match r {
            None => acc.dir.is_empty(),
            Some(id) => *id == acc.id,
        })
        .map(|(_, limits)| limits)
        .collect();
    if mine.is_empty() {
        return None;
    }
    let windows: Vec<Window> = CLAUDE_WINDOWS
        .iter()
        .filter_map(|(key, name)| {
            mine.iter()
                .copied()
                .chain(tap)
                .filter_map(|limits| claude_window(&limits[key], name))
                .max_by(|a, b| {
                    (a.resets_at, a.used_percent)
                        .partial_cmp(&(b.resets_at, b.used_percent))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
        })
        .collect();
    (acc.provider == "claude" && !windows.is_empty()).then_some(Meter {
        windows,
        plan: None,
        as_of: now,
        source: "kitchen",
    })
}

/// Two readings of one account as one: each window from the reading whose window resets latest
/// (the current one), then the fuller, as [`kitchen_meter`] picks among one account's readings.
fn merge_meters(a: Option<Meter>, b: Option<Meter>) -> Option<Meter> {
    let (a, b) = match (a, b) {
        (Some(a), Some(b)) => (a, b),
        (a, b) => return a.or(b),
    };
    let newer = if b.as_of > a.as_of { &b } else { &a };
    let mut windows: Vec<Window> = Vec::new();
    for w in a.windows.iter().chain(&b.windows) {
        match windows.iter_mut().find(|x| x.name == w.name) {
            Some(x) if (w.resets_at, w.used_percent) > (x.resets_at, x.used_percent) => {
                *x = w.clone()
            }
            Some(_) => {}
            None => windows.push(w.clone()),
        }
    }
    Some(Meter {
        windows,
        plan: newer.plan.clone(),
        as_of: a.as_of.max(b.as_of),
        source: newer.source,
    })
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
    /// The label of an earlier account that looks like the same login.
    pub duplicate_of: Option<String>,
    /// This Mac's own Claude login only: the label of the saved account it is signed in to, which
    /// Settings shows in its place, so one login isn't listed twice.
    pub same_login_as: Option<String>,
    /// A saved Claude account that this Mac's own Claude login is signed in to too.
    pub mac_login: bool,
    /// What `claude auth status` says of a Claude folder login that names an email
    /// ([`check_sign_ins`]); `None` when it wasn't asked. A token past its end date is `Out`.
    pub sign_in: Option<SignIn>,
    /// A Keychain account: when its one-year token stops working (Unix seconds), from the date
    /// the Keychain filed it; `None` when that date isn't readable.
    pub token_ends: Option<i64>,
}

fn load(store: &Store) -> io::Result<Accounts> {
    let read = read_json(&store.dir().join(FILE)).map_err(|e| match e.kind() {
        // The parser quotes what it stopped at, which can be an email.
        io::ErrorKind::InvalidData => io::Error::new(e.kind(), format!("{FILE} can't be read")),
        _ => e,
    });
    let mut a: Accounts = read?.unwrap_or_default();
    for p in PROVIDERS {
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
                id: default_id(p),
                provider: p.into(),
                label,
                dir: String::new(),
                expected_email: None,
                keychain: false,
                keeps_folder: false,
                token_filed_at: None,
                keep_duplicate: false,
                trust_projects: None,
                trusted: Vec::new(),
            });
        }
    }
    Ok(a)
}

/// The CLI's own folder for an account: its `dir`, else the CLI's default.
fn cli_dir(a: &Account) -> PathBuf {
    cli_dir_in(a, &home())
}

/// [`cli_dir`] with this Mac's home folder passed in.
fn cli_dir_in(a: &Account, home: &Path) -> PathBuf {
    match (a.dir.is_empty(), a.provider.as_str()) {
        (false, _) => PathBuf::from(&a.dir),
        (true, "claude") => home.join(".claude"),
        (true, _) => home.join(".codex"),
    }
}

/// Claude Code's config file: `$HOME/.claude.json` for the default login, `<dir>/.claude.json` otherwise.
fn claude_json(a: &Account) -> PathBuf {
    claude_json_in(a, &home())
}

/// [`claude_json`] with this Mac's home folder passed in.
fn claude_json_in(a: &Account, home: &Path) -> PathBuf {
    if a.dir.is_empty() {
        home.join(".claude.json")
    } else {
        Path::new(&a.dir).join(".claude.json")
    }
}

/// Who a Claude login is, from what the CLI recorded of it (never a token).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Identity {
    email: String,
    account: Option<String>,
    org: Option<String>,
}

impl Identity {
    /// The same login: the same account id where both are known, else the same email; and the
    /// same organization, or either organization unknown. One person in two organizations (a
    /// personal plan and a team plan) is two accounts.
    fn same(&self, o: &Identity) -> bool {
        let who = match (&self.account, &o.account) {
            (Some(a), Some(b)) => a == b,
            _ => self.email == o.email,
        };
        who && (self.org.is_none() || o.org.is_none() || self.org == o.org)
    }
}

/// Who a Claude login is: its email (lowercased), account id and organization, if recorded.
fn claude_identity_in(a: &Account, home: &Path) -> Option<Identity> {
    let v: Value = read_json(&claude_json_in(a, home)).ok()??;
    let o = &v["oauthAccount"];
    let id = |k: &str| o[k].as_str().map(str::to_string);
    Some(Identity {
        email: o["emailAddress"].as_str()?.to_lowercase(),
        account: id("accountUuid"),
        org: id("organizationUuid"),
    })
}

/// The index of an earlier account with the same login as account `i`.
fn duplicate_of(ids: &[Option<Identity>], i: usize) -> Option<usize> {
    let me = ids[i].as_ref()?;
    (0..i).find(|&j| ids[j].as_ref().is_some_and(|o| o.same(me)))
}

/// The Claude account a login is signed in to (`oauthAccount.accountUuid`), if recorded.
pub fn claude_account_id(a: &Account) -> Option<String> {
    claude_account_id_in(a, &home())
}

/// [`claude_account_id`] with this Mac's home folder passed in.
fn claude_account_id_in(a: &Account, home: &Path) -> Option<String> {
    let v: Value = read_json(&claude_json_in(a, home)).ok()??;
    v["oauthAccount"]["accountUuid"]
        .as_str()
        .map(str::to_string)
}

fn claude_email(a: &Account) -> Option<String> {
    claude_email_in(a, &home())
}

/// The Claude account a login is signed in to and its address, when its folder names both.
pub(crate) fn claude_identity(a: &Account) -> Option<(String, String)> {
    Some((claude_account_id(a)?, claude_email(a)?))
}

/// The version of the `claude` on this Mac, as `claude --version` starts its line; none when it
/// can't be asked or takes too long.
pub(crate) fn claude_version() -> Option<String> {
    let path = std::env::var("PATH").unwrap_or_default();
    claude_version_of(&crate::account_signin::resolve("claude", &path)?)
}

/// The version of the `claude` at `exe`, as [`claude_version`] reads it.
pub(crate) fn claude_version_of(exe: &Path) -> Option<String> {
    let path = std::env::var("PATH").unwrap_or_default();
    let mut ask = std::process::Command::new(exe);
    ask.arg("--version").env_clear();
    ask.envs(crate::account_signin::signin_env(
        std::env::vars(),
        vec![("PATH".to_string(), path)],
    ));
    let out = short_answer(&mut ask)?;
    out.split_whitespace().next().map(str::to_string)
}

/// [`claude_email`] with this Mac's home folder passed in.
fn claude_email_in(a: &Account, home: &Path) -> Option<String> {
    let v: Value = read_json(&claude_json_in(a, home)).ok()??;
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
    let windows = claude_windows(&v["rate_limits"]);
    (!windows.is_empty()).then(|| Meter {
        windows,
        plan: None,
        as_of: mtime(path),
        source: "status line",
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
        .find_map(|l| codex_line_meter(&serde_json::from_str(l).ok()?, mtime(file)))
}

/// The meter one line of a Codex log holds, reported at `as_of`; none for a line without limits.
pub(crate) fn codex_line_meter(line: &Value, as_of: i64) -> Option<Meter> {
    let rl = line["payload"]["rate_limits"].as_object()?;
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
        as_of,
        source: "codex log",
    })
}

/// The status-line command that copies Claude Code's status JSON to `yoke-usage.json`, only when it
/// carries `rate_limits` (a session reports them after its first reply), and prints nothing.
pub fn tap_command(dir: &Path) -> String {
    let q = |p: PathBuf| format!("'{}'", p.display().to_string().replace('\'', r"'\''"));
    // `$$` stays outside the quotes so each run gets its own temp file.
    let (out, dir) = (q(dir.join(USAGE)), q(dir.to_path_buf()));
    format!("t={dir}/.yoke-usage.$$.tmp; cat > \"$t\"; if grep -q '\"rate_limits\"' \"$t\"; then mv -f \"$t\" {out}; else rm -f \"$t\"; fi")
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

/// The tap as Yoke first installed it: `$$` inside the quotes, so every run shared one
/// temp file named `.yoke-usage.$$.tmp`.
fn first_tap_command(dir: &Path) -> String {
    let q = |p: PathBuf| format!("'{}'", p.display().to_string().replace('\'', r"'\''"));
    let (out, tmp) = (q(dir.join(USAGE)), q(dir.join(".yoke-usage.$$.tmp")));
    format!("t={tmp}; cat > \"$t\"; if grep -q '\"rate_limits\"' \"$t\"; then mv -f \"$t\" {out}; else rm -f \"$t\"; fi")
}

/// Replace exactly that first tap with the current one, once. Any other status line, and a
/// `settings.json` that is a symlink, are left alone. `dir` comes from the same account record
/// the first tap was written from, so its spelling matches. Best effort.
fn refresh_tap(dir: &Path) {
    let path = dir.join("settings.json");
    if path
        .symlink_metadata()
        .is_ok_and(|m| m.file_type().is_symlink())
    {
        return;
    }
    let Ok(Some(mut s)) = read_json::<Value>(&path) else {
        return;
    };
    if s["statusLine"]["command"].as_str() == Some(first_tap_command(dir).as_str()) {
        s["statusLine"]["command"] = Value::from(tap_command(dir));
        if let Err(e) = crate::store::write_json(&path, &s) {
            eprintln!(
                "yoke: can't update the usage tap in {}: {e}",
                path.display()
            );
        }
    }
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
    crate::store::write_json(&path, &s)
}

/// Whether a Claude account's own folder login still works, as `claude auth status --json`
/// reports it: a folder that still names its email after the sign-in expired reads as signed in
/// to [`list`], and an agent started there stops at once with 'Login expired'. A signed-in answer
/// is reused for 5 minutes; a signed-out or unchecked one for 30 seconds, so a fresh sign-in or a
/// quieter Mac counts soon. `None` when there is nothing to ask: a token Yoke filed, or no
/// `claude` on this Mac.
pub fn claude_signed_in(acc: &Account) -> Option<SignIn> {
    claude_signed_in_with(acc, true)
}

/// Per account id: when `claude auth status` was asked, and the answer.
type Seen = std::sync::Mutex<std::collections::HashMap<String, (i64, Option<SignIn>)>>;

fn seen() -> &'static Seen {
    static SEEN: std::sync::OnceLock<Seen> = std::sync::OnceLock::new();
    SEEN.get_or_init(Seen::default)
}

/// [`claude_signed_in`]; with `ask` false, only the last answer, however old, and never a new ask.
fn claude_signed_in_with(acc: &Account, ask: bool) -> Option<SignIn> {
    if acc.provider != "claude" || acc.keychain {
        return None;
    }
    let now = now_secs();
    if let Some((at, v)) = seen()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&acc.id)
    {
        let fresh_for = if v.is_some_and(|s| s != SignIn::In) {
            30
        } else {
            300
        };
        if !ask || now - at < fresh_for {
            return *v;
        }
    }
    if !ask {
        return None;
    }
    let v = ask_auth_status(acc);
    seen()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(acc.id.clone(), (now, v));
    v
}

/// Keep `answer` as the last one for `id`, in place of any from before its login finished.
pub(crate) fn keep_sign_in(id: &str, answer: Option<SignIn>) {
    seen()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(id.into(), (now_secs(), answer));
}

/// Drop the last answer for `id`, so the next read asks again.
fn forget_sign_in(id: &str) {
    seen().lock().unwrap_or_else(|e| e.into_inner()).remove(id);
}

/// Each Claude folder login in `views` that names an email, with what `claude auth status` says of
/// it now ([`claude_signed_in`], the check the limit mover makes): `logged_in` holds only when it
/// says signed in. With no answer (no `claude` to ask) the sign-in is unchecked. With `ask` false (everything is stopped)
/// only earlier answers are used. A Sign in again that now reads as signed in is finished.
pub fn check_sign_ins(
    store: &Store,
    views: Vec<AccountView>,
    ask: bool,
) -> io::Result<Vec<AccountView>> {
    check_sign_ins_with(store, views, |acc| claude_signed_in_with(acc, ask))
}

fn check_sign_ins_with(
    store: &Store,
    mut views: Vec<AccountView>,
    check: impl Fn(&Account) -> Option<SignIn> + Sync,
) -> io::Result<Vec<AccountView>> {
    let asked = |v: &AccountView| {
        v.account.provider == "claude" && !v.account.keychain && v.email.is_some()
    };
    // one-shot: each check ends within ask_auth_status's 10 s deadline.
    let checks: Vec<Option<SignIn>> = std::thread::scope(|s| {
        let check = &check;
        let handles: Vec<_> = views
            .iter()
            .map(|v| asked(v).then(|| s.spawn(move || check(&v.account))))
            .collect();
        handles
            .into_iter()
            .map(|h| h.map(|h| h.join().ok().flatten().unwrap_or(SignIn::Unchecked)))
            .collect()
    });
    let mut finished = None;
    for (v, c) in views.iter_mut().zip(checks) {
        // An account not asked keeps what `list` said of it (an ended token).
        if c.is_none() {
            continue;
        }
        v.sign_in = c;
        v.logged_in = c == Some(SignIn::In);
        if v.pending && c == Some(SignIn::In) {
            v.pending = false;
            finished = Some(v.account.id.clone());
        }
    }
    if let Some(id) = finished {
        let _g = store.lock();
        let mut a = load(store)?;
        if a.relogin && a.pending.as_deref() == Some(id.as_str()) {
            a.clear_pending();
            write_json(&store.dir().join(FILE), &a)?;
        }
    }
    Ok(views)
}

/// Whether the login running in Terminal has finished, or none is running; a finished one is no
/// longer pending. The Accounts page asks this each second while it waits, so it reads only that
/// account's folder.
pub fn pending_done(store: &Store) -> io::Result<bool> {
    pending_done_with(store, ask_auth_status)
}

fn pending_done_with(
    store: &Store,
    check: impl Fn(&Account) -> Option<SignIn>,
) -> io::Result<bool> {
    let mut a = {
        let _g = store.lock();
        load(store)?
    };
    a.expire_pending();
    let Some(acc) = a
        .accounts
        .iter()
        .find(|x| a.pending.as_ref() == Some(&x.id))
    else {
        return Ok(true);
    };
    let (id, relogin) = (acc.id.clone(), a.relogin);
    let done = if acc.provider != "claude" {
        cli_dir(acc).join("auth.json").exists()
    } else if claude_email(acc).is_none() {
        false
    } else {
        // With no `claude` to ask, the email is the only sign of a first login.
        let answer = check(acc);
        if answer == Some(SignIn::In) {
            keep_sign_in(&id, answer);
        }
        answer == Some(SignIn::In) || (answer.is_none() && !relogin)
    };
    if done {
        let _g = store.lock();
        let mut a = load(store)?;
        if a.pending.as_deref() == Some(id.as_str()) {
            a.clear_pending();
            write_json(&store.dir().join(FILE), &a)?;
        }
    }
    Ok(done)
}

/// What `claude auth status` said about a folder login.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum SignIn {
    In,
    Out,
    /// It didn't answer in time, didn't start, or said something unrecognized.
    Unchecked,
}

fn ask_auth_status(acc: &Account) -> Option<SignIn> {
    let path = std::env::var("PATH").unwrap_or_default();
    let exe = crate::account_signin::resolve("claude", &path)?;
    let mut extra = vec![("PATH".to_string(), path)];
    if !acc.dir.is_empty() {
        extra.push(("CLAUDE_CONFIG_DIR".to_string(), acc.dir.clone()));
    }
    let mut ask = std::process::Command::new(exe);
    ask.args(["auth", "status", "--json"])
        .env_clear()
        .envs(crate::account_signin::signin_env(std::env::vars(), extra));
    Some(short_answer(&mut ask).map_or(SignIn::Unchecked, |out| auth_status_signed_in(&out)))
}

/// What `ask` prints, if it starts and ends within 10 seconds.
fn short_answer(ask: &mut std::process::Command) -> Option<String> {
    use std::process::Stdio;
    let mut child = ask
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() <= deadline => {
                std::thread::sleep(std::time::Duration::from_millis(100))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    Some(out)
}

/// `loggedIn` of `claude auth status --json`; [`SignIn::Unchecked`] for any other shape.
pub fn auth_status_signed_in(stdout: &str) -> SignIn {
    match serde_json::from_str::<Value>(stdout)
        .ok()
        .and_then(|v| v["loggedIn"].as_bool())
    {
        Some(true) => SignIn::In,
        Some(false) => SignIn::Out,
        None => SignIn::Unchecked,
    }
}

/// Every account with what its folder says now, and for Claude the usage its kitchen cooks
/// report (`readings`, from `Bridge::cook_usage`), else the opt-in tap's. Records the first email
/// seen and clears a finished pending login.
pub fn list(store: &Store, readings: &[(Option<String>, Value)]) -> io::Result<Vec<AccountView>> {
    list_with(
        store,
        readings,
        crate::account_launch::token_filed,
        now_secs(),
        &home(),
    )
}

/// [`list`] with the Keychain read ([`crate::account_launch::token_filed`]), the time and this
/// Mac's home folder passed in.
pub(crate) fn list_with(
    store: &Store,
    readings: &[(Option<String>, Value)],
    token_filed: impl Fn(&str) -> Option<Option<i64>>,
    now: i64,
    home: &Path,
) -> io::Result<Vec<AccountView>> {
    let _g = store.lock();
    let mut a = load(store)?;
    a.expire_pending();
    let ids: Vec<String> = a.accounts.iter().map(|x| x.id.clone()).collect();
    a.seen.retain(|id, _| ids.contains(id));
    let mut views = Vec::new();
    for acc in a.accounts.iter_mut() {
        let dir = cli_dir_in(acc, home);
        let filed = (acc.provider == "claude" && acc.keychain)
            .then(|| token_filed(&acc.id))
            .flatten();
        // Yoke's own record of when it filed the token; the Keychain item's date for an older one.
        let token_ends = filed
            .and_then(|f| acc.token_filed_at.or(f))
            .map(crate::account_launch::token_ends);
        let ended = token_ends.is_some_and(|end| now >= end);
        let (email, logged_in, meter, tap) = if acc.provider == "claude" {
            let e = claude_email_in(acc, home)
                .or_else(|| acc.expected_email.clone().filter(|_| acc.keychain));
            if folder_kept(acc) {
                refresh_tap(&dir);
            }
            (
                e.clone(),
                if acc.keychain {
                    filed.is_some() && !ended
                } else {
                    e.is_some()
                },
                {
                    let usage = dir.join(USAGE);
                    // The tap's file is the login's, whoever it was signed in to when it was written.
                    let since =
                        signed_in_since(&mut a.seen, &acc.id, claude_account_id_in(acc, home), now);
                    let tap = (mtime(&usage) >= since)
                        .then(|| read_json::<Value>(&usage).ok().flatten())
                        .flatten();
                    kitchen_meter(readings, tap.as_ref().map(|t| &t["rate_limits"]), acc, now)
                        .or_else(|| claude_meter(&usage).filter(|m| m.as_of >= since))
                },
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
        // This Mac's own Claude login is whoever the person last signed in as there: a new sign-in
        // is their choice, so it is expected from then on and nothing warns. Its earlier account's
        // tap reading is dropped by `signed_in_since`.
        let mac = acc.provider == "claude" && acc.dir.is_empty();
        if acc.expected_email.is_none() || (mac && email.is_some()) {
            acc.expected_email = email.clone();
        }
        let warning = match (&acc.expected_email, &email) {
            (Some(want), Some(got)) if !want.eq_ignore_ascii_case(got) => Some(format!(
                "This account is now signed in as {got}, not {want}. If that's right, press Use {got}."
            )),
            _ => None,
        };
        if logged_in && !a.relogin && a.pending.as_deref() == Some(acc.id.as_str()) {
            (a.pending, a.pending_at) = (None, None);
        }
        views.push(AccountView {
            account: acc.clone(),
            logged_in,
            email,
            warning,
            meter,
            tap,
            pending: false,
            duplicate_of: None,
            same_login_as: None,
            mac_login: false,
            sign_in: ended.then_some(SignIn::Out),
            token_ends,
        });
    }
    let ids: Vec<Option<Identity>> = views
        .iter()
        .map(|v| {
            (v.account.provider == "claude")
                .then(|| claude_identity_in(&v.account, home))
                .flatten()
                .or_else(|| {
                    v.email.as_ref().map(|e| Identity {
                        email: e.to_lowercase(),
                        account: None,
                        org: None,
                    })
                })
        })
        .collect();
    let mac = views
        .iter()
        .position(|v| v.account.provider == "claude" && v.account.dir.is_empty());
    // The saved account this Mac's own login is signed in to: one login, shown once.
    // Only on the account id, never the email alone: one email can be an account in each of two
    // organizations, one of them recorded by email only. A saved account that itself now logs in
    // as someone else, or isn't signed in, doesn't stand for the Mac's login either.
    let same = mac.and_then(|m| {
        let me = ids[m].as_ref().filter(|i| i.account.is_some())?;
        let fits = |j: usize| {
            ids[j]
                .as_ref()
                .filter(|o| j != m && o.account.is_some() && o.same(me))
                .is_some()
                && views[j].warning.is_none()
                && views[j].logged_in
        };
        // An exact organization match first.
        let exact = |j: usize| ids[j].as_ref().is_some_and(|o| o.org == me.org);
        (0..views.len())
            .find(|&j| fits(j) && exact(j))
            .or_else(|| (0..views.len()).find(|&j| fits(j)))
    });
    if let (Some(m), Some(j)) = (mac, same) {
        views[m].same_login_as = Some(views[j].account.label.clone());
        views[j].mac_login = true;
        // One login has one usage: both get its windows from either reading, merged as
        // kitchen_meter merges one account's readings, so agents on this Mac's login show on the
        // card for it and neither name looks like room the other lacks.
        let meter = merge_meters(views[j].meter.clone(), views[m].meter.clone());
        views[m].meter = meter.clone();
        views[j].meter = meter;
    }
    let others: Vec<Option<Identity>> = (0..ids.len())
        .map(|i| ids[i].clone().filter(|_| Some(i) != mac || same.is_none()))
        .collect();
    for i in 0..views.len() {
        views[i].pending = a.pending.as_deref() == Some(views[i].account.id.as_str());
        if !views[i].account.keep_duplicate {
            views[i].duplicate_of =
                duplicate_of(&others, i).map(|j| views[j].account.label.clone());
        }
    }
    write_json(&store.dir().join(FILE), &a)?;
    Ok(views)
}

/// The kinds of account, each with this Mac's own login listed as `<provider>-default`.
const PROVIDERS: [&str; 2] = ["claude", "codex"];

/// The id of this Mac's own login for `provider`, listed among the accounts.
pub fn default_id(provider: &str) -> String {
    format!("{provider}-default")
}

/// A hire's `account` as a saved account's id: none when it names no account or
/// this Mac's own login.
pub fn saved_id(account: Option<&str>) -> Option<&str> {
    account.filter(|id| !id.is_empty() && !PROVIDERS.iter().any(|p| *id == default_id(p)))
}

/// Make a folder for a new account and return the login command to run in Terminal.
#[cfg(test)]
pub fn add(store: &Store, provider: &str, label: &str) -> io::Result<(Account, String)> {
    let mut cmd = String::new();
    let acc = add_with(store, provider, label, |c| {
        cmd = c.to_string();
        Ok(())
    })?;
    Ok((acc, cmd))
}

/// Add an account and hand its login command to `open`; if that or the meter fails, the account
/// is forgotten again so it doesn't block the next add.
pub fn add_with(
    store: &Store,
    provider: &str,
    label: &str,
    open: impl FnOnce(&str) -> io::Result<()>,
) -> io::Result<Account> {
    let (acc, cmd) = register(store, provider, label)?;
    let started = if provider == "claude" {
        meter_on(store, &acc.id)
    } else {
        Ok(())
    }
    .and_then(|()| open(&cmd));
    if let Err(e) = started {
        let _ = remove(store, &acc.id);
        let _ = std::fs::remove_dir_all(&acc.dir);
        return Err(e);
    }
    Ok(acc)
}

/// Where new Codex login folders go: short, since the Codex daemon's socket sits in the folder
/// and its path has to fit macOS's limit ([`crate::account_launch::codex_login_usable`]).
pub(crate) fn codex_root(store: &Store) -> PathBuf {
    if cfg!(test) {
        return store.dir().join("codex");
    }
    home().join(".yoke/codex")
}

/// Make the folder for a new `provider` account `id`.
pub(crate) fn new_dir(store: &Store, provider: &str, id: &str) -> io::Result<PathBuf> {
    if provider == "codex" {
        return new_codex_dir_in(&codex_root(store));
    }
    let dir = store.dir().join("accounts").join(id);
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// A new private folder in `root` under a short random name.
pub(crate) fn new_codex_dir_in(root: &Path) -> io::Result<PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let mut make = std::fs::DirBuilder::new();
    make.mode(0o700);
    make.recursive(true).create(root)?;
    // The end of a ULID is its random part.
    let dir = root.join(new_id().to_lowercase().split_off(14));
    make.recursive(false).create(&dir)?;
    Ok(dir)
}

/// A stand-in for [`codex_root`] that is short enough for a socket, which a test's own folder isn't.
#[cfg(test)]
pub(crate) fn short_codex_root(store: &Store) -> tempfile::TempDir {
    let short = tempfile::tempdir_in("/tmp").unwrap();
    std::fs::create_dir_all(store.dir()).unwrap();
    std::os::unix::fs::symlink(short.path(), codex_root(store)).unwrap();
    short
}

fn register(store: &Store, provider: &str, label: &str) -> io::Result<(Account, String)> {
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
    a.expire_pending();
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
    let dir = new_dir(store, provider, &id)?;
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
        keychain: false,
        keeps_folder: false,
        token_filed_at: None,
        keep_duplicate: false,
        trust_projects: None,
        trusted: Vec::new(),
    };
    let cmd = login_command(&acc);
    a.accounts.push(acc.clone());
    a.pending = Some(id);
    a.pending_at = Some(now_secs());
    a.relogin = false;
    write_json(&store.dir().join(FILE), &a)?;
    Ok((acc, cmd))
}

/// The CLI's own login for a folder account, to run in Terminal.
fn login_command(acc: &Account) -> String {
    let q = format!("'{}'", acc.dir.replace('\'', r"'\''"));
    match (acc.provider.as_str(), acc.dir.is_empty()) {
        ("claude", true) => "claude auth login".into(),
        ("claude", false) => format!("CLAUDE_CONFIG_DIR={q} claude auth login"),
        (_, true) => "codex login".into(),
        (_, false) => format!("CODEX_HOME={q} codex login"),
    }
}

/// Sign a folder account in again, in its own folder, and hand the login command to `open`; the
/// login stays pending until `claude auth status` says signed in, as one added is. A failed
/// `open` leaves nothing pending.
pub fn sign_in_again_with(
    store: &Store,
    id: &str,
    open: impl FnOnce(&str) -> io::Result<()>,
) -> io::Result<()> {
    let bad = |m: String| io::Error::new(io::ErrorKind::InvalidInput, m);
    let cmd = {
        let _g = store.lock();
        let mut a = load(store)?;
        a.expire_pending();
        let acc = a
            .accounts
            .iter()
            .find(|x| x.id == id)
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account {id}")))?;
        if acc.keychain {
            return Err(bad(format!(
                "{} signed in from Add agent: remove it and sign in there again",
                acc.label
            )));
        }
        // Only a Claude folder login is checked, so only its Sign in again could end.
        if acc.provider != "claude" {
            return Err(bad(format!("{} isn't a Claude account", acc.label)));
        }
        if let Some(p) = a
            .pending
            .as_ref()
            .filter(|p| p.as_str() != id)
            .and_then(|p| a.accounts.iter().find(|x| &x.id == p))
        {
            return Err(bad(format!(
                "Finish signing in to {} first, or remove it",
                p.label
            )));
        }
        a.pending = Some(id.into());
        a.pending_at = Some(now_secs());
        a.relogin = true;
        write_json(&store.dir().join(FILE), &a)?;
        login_command(&acc)
    };
    forget_sign_in(id);
    if let Err(e) = open(&cmd) {
        let _g = store.lock();
        let mut a = load(store)?;
        if a.pending.as_deref() == Some(id) {
            a.clear_pending();
            write_json(&store.dir().join(FILE), &a)?;
        }
        return Err(e);
    }
    Ok(())
}

/// Save an account signed in from Add agent ([`crate::account_signin`]): its folder `dir`
/// already holds the CLI's login (Codex), or its token is already in the Keychain (`keychain`).
pub fn add_signed_in(
    store: &Store,
    id: &str,
    provider: &str,
    label: &str,
    dir: &str,
    email: Option<String>,
    keychain: bool,
) -> io::Result<Account> {
    let label = label.trim();
    if label.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Name the account",
        ));
    }
    let _g = store.lock();
    let mut a = load(store)?;
    let acc = Account {
        id: id.into(),
        provider: provider.into(),
        label: label.into(),
        dir: dir.into(),
        expected_email: email,
        keychain,
        keeps_folder: false,
        token_filed_at: keychain.then(now_secs),
        keep_duplicate: false,
        trust_projects: None,
        trusted: Vec::new(),
    };
    a.accounts.retain(|x| x.id != id);
    a.accounts.push(acc.clone());
    write_json(&store.dir().join(FILE), &a)?;
    Ok(acc)
}

/// Every saved account, without reading their folders.
pub fn saved(store: &Store) -> io::Result<Vec<Account>> {
    Ok(load(store)?.accounts)
}

/// The saved account `id`.
pub fn find(store: &Store, id: &str) -> io::Result<Account> {
    load(store)?
        .accounts
        .into_iter()
        .find(|x| x.id == id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account {id}")))
}

/// Whether a folder account's CLI is logged in there (a Keychain account: see
/// [`crate::account_launch::has_token`]).
pub fn signed_in(acc: &Account) -> bool {
    if acc.provider == "claude" {
        claude_email(acc).is_some()
    } else {
        cli_dir(acc).join("auth.json").exists()
    }
}

/// Take the email the account is logged in as now as the one it should be.
pub fn accept(store: &Store, id: &str) -> io::Result<()> {
    let _g = store.lock();
    let mut a = load(store)?;
    let acc = a
        .accounts
        .iter_mut()
        .find(|x| x.id == id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account {id}")))?;
    acc.expected_email = if acc.provider == "claude" {
        claude_email(acc)
    } else {
        None
    };
    // Keep both was said about the old login.
    acc.keep_duplicate = false;
    write_json(&store.dir().join(FILE), &a)
}

/// Keep account `id` even though it looks like a duplicate.
pub fn keep_duplicate(store: &Store, id: &str) -> io::Result<()> {
    let _g = store.lock();
    let mut a = load(store)?;
    a.accounts
        .iter_mut()
        .find(|x| x.id == id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account {id}")))?
        .keep_duplicate = true;
    write_json(&store.dir().join(FILE), &a)
}

/// Rename account `id`, this Mac's own logins included.
pub fn rename(store: &Store, id: &str, label: &str) -> io::Result<()> {
    let label = label.trim();
    if label.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Name the account",
        ));
    }
    let _g = store.lock();
    let mut a = load(store)?;
    a.accounts
        .iter_mut()
        .find(|x| x.id == id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account {id}")))?
        .label = label.into();
    write_json(&store.dir().join(FILE), &a)
}

/// Whether Claude Code keeps a separate folder trust for `acc`: a Claude login in its own folder.
/// This Mac's login and a Keychain account (whose agents run on this Mac's config) share
/// `~/.claude.json`, which Yoke trusts for a project's folder when it starts the project's swarm.
pub fn has_own_trust(acc: &Account) -> bool {
    acc.provider == "claude" && !acc.dir.is_empty() && folder_kept(acc)
}

/// Whether the account's agents run in its own folder: a folder login, or one that took a token.
fn folder_kept(acc: &Account) -> bool {
    !acc.keychain || acc.keeps_folder
}

/// Account `id`, a Claude login in its own folder, now runs its agents on the one-year token
/// just filed for it in the Keychain, still in its folder. Its routes for agents already hired
/// on it change to match, from their next start. A Keychain account renewing is unchanged.
pub(crate) fn use_token_in(store: &Store, id: &str, kitchen_root: &Path) -> io::Result<Account> {
    switch_login(store, id, kitchen_root, |acc| {
        if acc.provider != "claude" || acc.dir.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{} can't take a token", acc.label),
            ));
        }
        let mut after = acc.clone();
        if !acc.keychain {
            after.keychain = true;
            after.keeps_folder = true;
        }
        after.token_filed_at = Some(now_secs());
        let action = if acc.keychain {
            "renew token"
        } else {
            "use token"
        };
        Ok((after, action))
    })
}

/// Undo [`use_token_in`]: account `id` runs its agents on its folder login again, from their next
/// start, and its token is deleted from the Keychain. Deleting it here doesn't cancel the token at
/// Anthropic. Only an account that was a folder login has one to go back to.
pub fn stop_token(store: &Store, id: &str) -> io::Result<Account> {
    stop_token_in(
        store,
        id,
        &crate::account_launch::kitchen_root(),
        crate::account_signin::cancel_for,
        |id| {
            crate::account_launch::delete_token(id);
        },
    )
}

/// [`stop_token`] with kitchen's root folder, the sign-in cancel and the Keychain delete passed in.
fn stop_token_in(
    store: &Store,
    id: &str,
    kitchen_root: &Path,
    cancel_signin: impl FnOnce(&str),
    delete_token: impl FnOnce(&str),
) -> io::Result<Account> {
    let acc = switch_login(store, id, kitchen_root, |acc| {
        if !(acc.keychain && acc.keeps_folder) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "{} has no folder login to go back to; remove it instead",
                    acc.label
                ),
            ));
        }
        // A token sign-in still running for it would file a token and switch it back.
        cancel_signin(&acc.id);
        let mut after = acc.clone();
        after.keychain = false;
        after.keeps_folder = false;
        after.token_filed_at = None;
        Ok((after, "stop using token"))
    })?;
    // Only once its agents are routed back to the folder, so none is left on a launcher whose
    // token is gone, and a failed reroute leaves the token for a retry.
    delete_token(id);
    Ok(acc)
}

/// Change how account `id` signs in to what `change` makes of it, then log `action`. Its agents'
/// routes move first; the record is saved and the change logged only once they have, and a
/// failed move is put back, so the record, the routes and the log never disagree.
fn switch_login(
    store: &Store,
    id: &str,
    kitchen_root: &Path,
    change: impl FnOnce(&Account) -> io::Result<(Account, &'static str)>,
) -> io::Result<Account> {
    let before = find(store, id)?;
    let (after, action) = change(&before)?;
    let moves = before.keychain != after.keychain || before.keeps_folder != after.keeps_folder;
    let put_back = |e: io::Error| {
        if moves {
            if let Err(back) = reroute(store, &after, &before, kitchen_root) {
                return Err(io::Error::new(
                    e.kind(),
                    format!("{e}; and Yoke couldn't put the agents' routes back: {back}"),
                ));
            }
        }
        Err(e)
    };
    if moves {
        if let Err(e) = reroute(store, &before, &after, kitchen_root) {
            return put_back(e);
        }
    }
    let saved = (|| {
        let _g = store.lock();
        let mut a = load(store)?;
        let acc =
            a.accounts.iter_mut().find(|x| x.id == id).ok_or_else(|| {
                io::Error::new(io::ErrorKind::NotFound, format!("no account {id}"))
            })?;
        acc.keychain = after.keychain;
        acc.keeps_folder = after.keeps_folder;
        acc.token_filed_at = after.token_filed_at;
        if a.pending.as_deref() == Some(id) {
            a.clear_pending();
        }
        write_json(&store.dir().join(FILE), &a)
    })();
    if let Err(e) = saved {
        return put_back(e);
    }
    log_token(store, id, &after.label, action);
    forget_sign_in(id);
    // Saved and logged: from here the change stands, so no later read can turn it into a failure.
    Ok(after)
}

/// Record that a token was filed for account `id` just now, as soon as the Keychain holds it, so
/// its end date counts from the new token even if switching the account onto it then fails.
pub fn note_token_filed(store: &Store, id: &str) -> io::Result<()> {
    let _g = store.lock();
    let mut a = load(store)?;
    if let Some(acc) = a.accounts.iter_mut().find(|x| x.id == id) {
        acc.token_filed_at = Some(now_secs());
        write_json(&store.dir().join(FILE), &a)?;
    }
    Ok(())
}

fn log_token(store: &Store, id: &str, label: &str, action: &str) {
    if let Err(e) = log_unless_removed(store, id, label, action) {
        eprintln!("accounts: logging token change for {id}: {e}");
    }
}

/// Log `action` for account `id`, refused once it was removed. Holds the lock its removal is logged
/// under, so that line stays its last.
fn log_unless_removed(store: &Store, id: &str, label: &str, action: &str) -> io::Result<()> {
    let _g = store.lock();
    if !load(store)?.accounts.iter().any(|x| x.id == id) {
        return Err(io::ErrorKind::NotFound.into());
    }
    write_token_log(store, id, label, action)
}

/// Add a line to the token log in one write, so two at once can't mix.
fn write_token_log(store: &Store, id: &str, label: &str, action: &str) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let line = serde_json::json!({
        "at": now_secs(),
        "account": id,
        "label": label,
        "action": action,
    });
    let line = format!("{line}\n");
    std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(store.dir().join(TOKEN_LOG))
        .and_then(|mut f| f.write_all(line.as_bytes()).and_then(|()| f.sync_all()))
}

/// Save a new account's token with `save` and then the account with `add`; `delete` takes the
/// token back when either fails. Logged first, so [`drop_leftover_tokens`] finds one cut off.
pub(crate) fn add_with_token(
    store: &Store,
    id: &str,
    label: &str,
    save: impl FnOnce() -> io::Result<()>,
    add: impl FnOnce() -> io::Result<Account>,
    delete: impl FnOnce(&str),
) -> io::Result<Account> {
    write_token_log(store, id, label, SAVE_STARTED)?;
    let added = save().and_then(|()| add());
    match added {
        Ok(_) => log_token(store, id, label, IN_USE),
        Err(_) => delete(id),
    }
    added
}

/// Whether account `id`'s token is an account's, or an agent is set to start on it. Yes when that
/// can't be read.
pub(crate) fn token_used(store: &Store, kitchen_root: &Path, id: &str) -> bool {
    saved(store).map_or(true, |a| a.iter().any(|x| x.id == id && x.keychain))
        || crate::account_launch::token_routed(store, kitchen_root, id)
}

/// Finish what a quit or a crash cut off: a token that nothing uses is deleted when the log says
/// its account was removed or its first save never finished, and before it a removed account's
/// agent routes. An account only missing from the accounts file, which can be lost or an older
/// copy, keeps its token. `delete` says whether the token is gone; if not, the next start tries
/// again. No sign-in may be saving a token meanwhile: [`crate::account_signin::drop_leftover_tokens`].
pub(crate) fn drop_leftover_tokens(
    store: &Store,
    kitchen_root: &Path,
    delete: impl Fn(&str) -> bool,
) -> io::Result<()> {
    use crate::account_launch as launch;
    let log = match std::fs::read_to_string(store.dir().join(TOKEN_LOG)) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        log => log?,
    };
    let mut cut_off = std::collections::BTreeMap::new();
    for line in log.lines() {
        let v: Value = serde_json::from_str(line).unwrap_or_default();
        if let (Some(id), Some(action)) = (v["account"].as_str(), v["action"].as_str()) {
            let label = v["label"].as_str().unwrap_or_default().to_string();
            match action {
                SAVE_STARTED => cut_off.insert(id.to_string(), (false, label)),
                REMOVE => cut_off.insert(id.to_string(), (true, label)),
                _ => cut_off.remove(id),
            };
        }
    }
    let accounts = saved(store)?;
    for (id, (removed, label)) in cut_off {
        let account = accounts.iter().find(|x| x.id == id);
        if account.is_some_and(|x| x.keychain) {
            // Cut off between the log and the accounts file: said now, in case that file is lost.
            log_token(store, &id, &label, IN_USE);
            continue;
        }
        if removed && account.is_none() {
            launch::forget_launcher(store, |argv| launch::on_token(argv, &id))
                .and_then(|()| launch::remove_kitchen_account(kitchen_root, &id))
                .unwrap_or_else(|e| eprintln!("accounts: removing {id}'s agent routes: {e}"));
        }
        if !token_used(store, kitchen_root, &id) && delete(&id) {
            write_token_log(store, &id, &label, DELETED)
                .unwrap_or_else(|e| eprintln!("accounts: logging {id}'s deleted token: {e}"));
        }
    }
    Ok(())
}

/// Move the agents hired on `before` onto `after`'s launcher: kitchen's account entry, when it
/// has one, and older kitchens' per-cook routes.
fn reroute(
    store: &Store,
    before: &Account,
    after: &Account,
    kitchen_root: &Path,
) -> io::Result<()> {
    use crate::account_launch as launch;
    let old = launch::launcher_of(store, before);
    let new = launch::launcher_for(store, after)?;
    let listed = read_json::<Value>(&kitchen_root.join("kitchen.json"))
        .ok()
        .flatten()
        .is_some_and(|v| v["accounts"].get(&after.id).is_some());
    if listed {
        launch::set_kitchen_account(store, kitchen_root, after, &new)?;
    }
    launch::replace_launcher(store, &old, &new)
}

/// Turn trust in the host's projects on or off for account `id`. On marks each of
/// `folders` trusted in the account's Claude config, so its agents don't stop at Claude's
/// "Do you trust this folder?" prompt; off unmarks every folder Yoke marked there before.
pub fn set_trust(store: &Store, id: &str, allow: bool, folders: &[String]) -> io::Result<()> {
    let _g = store.lock();
    let mut a = load(store)?;
    let acc = a
        .accounts
        .iter_mut()
        .find(|x| x.id == id)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("no account {id}")))?;
    if !has_own_trust(acc) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{} uses this Mac's own folder trust", acc.label),
        ));
    }
    // Before sign-in the config holds no login yet, and writing trust there would start one
    // Claude hasn't made. Taking trust back works signed in or not.
    if allow && claude_email(acc).is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("sign in to {} first", acc.label),
        ));
    }
    let keys = if allow {
        trust_in(acc, folders)?
    } else {
        untrust(acc)?
    };
    acc.trust_projects = Some(allow);
    let entry = (acc.id.clone(), acc.label.clone());
    write_json(&store.dir().join(FILE), &a)?;
    let action = if allow { "allow" } else { "take back" };
    log_trust(store, &entry.0, &entry.1, action, &keys);
    Ok(())
}

/// Mark `folders` trusted for every signed-in account, except where the person stopped it. A
/// config that can't be written is skipped: its agents still get Claude's prompt.
pub fn trust_folders(store: &Store, folders: &[String]) {
    let _g = store.lock();
    let Ok(mut a) = load(store) else { return };
    let mut added = Vec::new();
    let mut changed = false;
    // A first sign-in still running is saving its login to the same file.
    let signing_in = a.pending.clone().filter(|_| !a.relogin);
    for acc in a.accounts.iter_mut() {
        if signing_in.as_ref() == Some(&acc.id) {
            continue;
        }
        // No trust goes into a config Claude's own sign-in hasn't made.
        if acc.trust_projects == Some(false) || !has_own_trust(acc) || claude_email(acc).is_none() {
            continue;
        }
        match trust_in(acc, folders) {
            Ok(keys) => {
                changed |= acc.trust_projects.replace(true).is_none() || !keys.is_empty();
                if !keys.is_empty() {
                    added.push((acc.id.clone(), acc.label.clone(), keys));
                }
            }
            Err(e) => eprintln!("accounts: trusting projects for {}: {e}", acc.id),
        }
    }
    if !changed {
        return;
    }
    if let Err(e) = write_json(&store.dir().join(FILE), &a) {
        eprintln!("accounts: saving trusted folders: {e}");
    }
    for (id, label, keys) in added {
        log_trust(store, &id, &label, "trust projects", &keys);
    }
}

/// The trust log: one line per change Yoke made to an account's folder trust, in
/// `account-trust.jsonl`. A failed write is reported, not fatal: the change itself was made.
fn log_trust(store: &Store, id: &str, label: &str, action: &str, folders: &[String]) {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let line = serde_json::json!({
        "at": now_secs(),
        "account": id,
        "label": label,
        "action": action,
        "folders": folders,
    });
    let written = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(store.dir().join(TRUST_LOG))
        .and_then(|mut f| writeln!(f, "{line}"));
    if let Err(e) = written {
        eprintln!("accounts: logging trust change for {id}: {e}");
    }
}

/// The account's Claude config, `{}` when it has none yet.
fn claude_config(acc: &Account) -> io::Result<(PathBuf, Value)> {
    let path = claude_json(acc);
    let path = std::fs::canonicalize(&path).unwrap_or(path);
    let config = read_json(&path)?.unwrap_or_else(|| serde_json::json!({}));
    Ok((path, config))
}

/// Mark `folders` (with their repos' roots) trusted in `acc`'s config, recording and returning
/// the keys Yoke newly marked. Recorded only once the config is written, so a failed write never
/// leaves Yoke claiming trust it didn't set.
fn trust_in(acc: &mut Account, folders: &[String]) -> io::Result<Vec<String>> {
    let keys: Vec<String> = folders
        .iter()
        .flat_map(|f| crate::setup::trust_keys(Path::new(f)))
        .map(|k| k.display().to_string())
        .collect();
    // Claude rewrites this file while its agents run: read it as late as possible, so the window
    // in which one of its writes could be lost is only this edit. It can't be closed entirely.
    let (path, mut config) = claude_config(acc)?;
    let mut changed = false;
    let mut added = Vec::new();
    for key in keys {
        let had = config["projects"][&key]["hasTrustDialogAccepted"] == true;
        changed |= crate::setup::trust(&mut config, &key);
        if !had && !acc.trusted.contains(&key) && !added.contains(&key) {
            added.push(key);
        }
    }
    if changed {
        crate::setup::write_private(&path, &config)?;
    }
    acc.trusted.extend(added.iter().cloned());
    Ok(added)
}

/// Take back the trust [`trust_in`] recorded, returning the keys unmarked.
fn untrust(acc: &mut Account) -> io::Result<Vec<String>> {
    if acc.trusted.is_empty() {
        return Ok(Vec::new());
    }
    let (path, mut config) = claude_config(acc)?;
    let mut removed = Vec::new();
    if let Some(projects) = config.get_mut("projects").and_then(Value::as_object_mut) {
        for key in &acc.trusted {
            let p = projects.get_mut(key).and_then(Value::as_object_mut);
            if p.is_some_and(|p| p.remove("hasTrustDialogAccepted").is_some()) {
                removed.push(key.clone());
            }
        }
    }
    if !removed.is_empty() {
        crate::setup::write_private(&path, &config)?;
    }
    acc.trusted.clear();
    Ok(removed)
}

/// Forget an added account. Its folder (and the CLI's login for it) is left alone; a token Yoke
/// put in the Keychain is deleted, and so is the account's entry in kitchen's `kitchen.json`.
pub fn remove(store: &Store, id: &str) -> io::Result<()> {
    remove_in(store, id, &crate::account_launch::kitchen_root(), |id| {
        crate::account_launch::delete_token(id);
    })
}

/// [`remove`] with kitchen's root folder and the Keychain delete passed in.
pub(crate) fn remove_in(
    store: &Store,
    id: &str,
    kitchen_root: &Path,
    delete_token: impl FnOnce(&str),
) -> io::Result<()> {
    let _g = store.lock();
    let mut a = load(store)?;
    if a.accounts.iter().any(|x| x.id == id && x.dir.is_empty()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "This Mac's own login can't be removed",
        ));
    }
    let gone = a.accounts.iter().find(|x| x.id == id).cloned();
    if let Some(acc) = gone.as_ref().filter(|x| x.keychain) {
        // Before the record goes, so the next start finishes a removal cut off after that.
        write_token_log(store, id, &acc.label, REMOVE)
            .unwrap_or_else(|e| eprintln!("accounts: logging {id}'s removal: {e}"));
    }
    a.sign_ins.remove(id);
    a.accounts.retain(|x| x.id != id);
    if a.pending.as_deref() == Some(id) {
        a.clear_pending();
    }
    if let Err(e) = write_json(&store.dir().join(FILE), &a) {
        if let Some(acc) = gone.filter(|x| x.keychain) {
            let _ = write_token_log(store, id, &acc.label, REMOVE_FAILED);
        }
        return Err(e);
    }
    drop(_g);
    // With the record gone no sign-in can begin to save a token for it. This waits for one that
    // already has, so what it saved is there to delete below.
    crate::account_signin::cancel_for(id);
    // The record is gone first, so a failed cleanup below can't leave an account that can't be
    // removed; what's left of it is only ever read for an account that exists.
    if let Some(acc) = gone {
        if acc.provider == "claude" {
            let launch = crate::account_launch::launcher_of(store, &acc);
            if let Err(e) = crate::account_launch::forget_launcher(store, |argv| argv == launch) {
                eprintln!("accounts: removing {id}'s agent routes: {e}");
            }
        }
        if let Err(e) = crate::account_launch::remove_kitchen_account(kitchen_root, id) {
            eprintln!("accounts: removing {id} from kitchen.json: {e}");
        }
        if acc.keychain {
            delete_token(id);
        }
    }
    Ok(())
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

    #[test]
    fn reads_whether_claude_auth_status_says_signed_in() {
        assert_eq!(
            auth_status_signed_in(r#"{"loggedIn": false, "authMethod": "none"}"#),
            SignIn::Out
        );
        assert_eq!(auth_status_signed_in(r#"{"loggedIn": true}"#), SignIn::In);
        assert_eq!(auth_status_signed_in("Not logged in"), SignIn::Unchecked);
        assert_eq!(
            auth_status_signed_in(r#"{"loggedIn": "yes"}"#),
            SignIn::Unchecked
        );
        assert_eq!(auth_status_signed_in(""), SignIn::Unchecked);
    }

    #[test]
    fn saved_id_is_none_for_no_account_or_this_macs_login() {
        assert_eq!(saved_id(None), None);
        assert_eq!(saved_id(Some("")), None);
        assert_eq!(saved_id(Some("claude-default")), None);
        assert_eq!(saved_id(Some("codex-default")), None);
        assert_eq!(saved_id(Some("01jwork")), Some("01jwork"));
        for p in PROVIDERS {
            assert_eq!(saved_id(Some(&default_id(p))), None);
        }
    }

    /// A saved Claude folder account `label`, logged in there as `email`.
    fn folder_login(s: &Store, label: &str, email: &str) -> Account {
        let (acc, _) = add(s, "claude", label).unwrap();
        std::fs::write(
            Path::new(&acc.dir).join(".claude.json"),
            format!(r#"{{"oauthAccount":{{"emailAddress":"{email}"}}}}"#),
        )
        .unwrap();
        list(s, &[]).unwrap();
        acc
    }

    #[test]
    fn settings_reads_the_live_sign_in_check_not_the_folders_email() {
        let (_d, s) = store();
        let ins = folder_login(&s, "In", "in@x.com");
        let out = folder_login(&s, "Out", "out@x.com");
        let odd = folder_login(&s, "Odd", "odd@x.com");
        let (none, _) = add(&s, "claude", "Never").unwrap();
        let views = list(&s, &[]).unwrap();
        assert!(views
            .iter()
            .filter(|v| [&ins.id, &out.id, &odd.id].contains(&&v.account.id))
            .all(|v| v.logged_in));
        let asked = std::sync::Mutex::new(Vec::new());
        let views = check_sign_ins_with(&s, views, |acc| {
            asked.lock().unwrap().push(acc.id.clone());
            Some(if acc.id == ins.id {
                SignIn::In
            } else if acc.id == out.id {
                SignIn::Out
            } else {
                SignIn::Unchecked
            })
        })
        .unwrap();
        let by = |id: &str| views.iter().find(|v| v.account.id == id).unwrap();
        assert_eq!(
            (by(&ins.id).logged_in, by(&ins.id).sign_in),
            (true, Some(SignIn::In))
        );
        assert_eq!(
            (by(&out.id).logged_in, by(&out.id).sign_in),
            (false, Some(SignIn::Out))
        );
        assert_eq!(
            (by(&odd.id).logged_in, by(&odd.id).sign_in),
            (false, Some(SignIn::Unchecked)),
            "an account whose check couldn't run isn't counted as signed in"
        );
        assert_eq!(
            (by(&none.id).logged_in, by(&none.id).sign_in),
            (false, None)
        );
        assert!(
            !asked.lock().unwrap().contains(&none.id),
            "a folder with no login isn't asked"
        );
        let json = serde_json::to_value(by(&out.id)).unwrap();
        assert_eq!(json["sign_in"], "out");
    }

    #[test]
    fn with_no_answer_the_folders_email_doesnt_count_as_signed_in() {
        let (_d, s) = store();
        let acc = folder_login(&s, "Work", "w@x.com");
        let views = check_sign_ins_with(&s, list(&s, &[]).unwrap(), |_| None).unwrap();
        let v = views.iter().find(|v| v.account.id == acc.id).unwrap();
        assert_eq!((v.logged_in, v.sign_in), (false, Some(SignIn::Unchecked)));
    }

    #[test]
    fn an_expired_folder_login_beside_a_live_one_doesnt_turn_moving_paused_agents_on() {
        let (d, s) = store();
        let old = folder_login(&s, "Old", "old@x.com");
        let live = folder_login(&s, "Live", "live@x.com");
        let on = || {
            let views = list_with(&s, &[], |_| None, now_secs(), d.path()).unwrap();
            crate::limit_move::moves_by_default(&s, views)
        };
        keep_sign_in(&live.id, Some(SignIn::In));
        keep_sign_in(&old.id, Some(SignIn::Out));
        assert!(!on());
        keep_sign_in(&old.id, Some(SignIn::In));
        assert!(on());
    }

    #[test]
    fn while_stopped_only_an_earlier_answer_counts() {
        let (_d, s) = store();
        let mut acc = folder_login(&s, "Work", "w@x.com");
        acc.id = "stopped-test".into();
        let last = |at: i64, v| {
            seen().lock().unwrap().insert(acc.id.clone(), (at, v));
        };
        assert_eq!(claude_signed_in_with(&acc, false), None);
        last(0, Some(SignIn::In));
        assert_eq!(claude_signed_in_with(&acc, false), Some(SignIn::In));
        last(0, Some(SignIn::Out));
        assert_eq!(claude_signed_in_with(&acc, false), Some(SignIn::Out));
        forget_sign_in(&acc.id);
        assert_eq!(claude_signed_in_with(&acc, false), None);
    }

    #[test]
    fn only_a_claude_folder_login_can_sign_in_again() {
        let (_d, s) = store();
        let (codex, _) = add(&s, "codex", "Chat").unwrap();
        let err = sign_in_again_with(&s, &codex.id, |_| panic!("no Terminal")).unwrap_err();
        assert!(err.to_string().contains("isn't a Claude account"), "{err}");
    }

    #[test]
    fn sign_in_again_stays_pending_until_the_check_says_signed_in() {
        let (_d, s) = store();
        let acc = folder_login(&s, "Work", "w@x.com");
        list(&s, &[]).unwrap();
        let mut ran = String::new();
        sign_in_again_with(&s, &acc.id, |c| {
            ran = c.to_string();
            Ok(())
        })
        .unwrap();
        assert_eq!(
            ran,
            format!("CLAUDE_CONFIG_DIR='{}' claude auth login", acc.dir)
        );
        let pending = |views: &[AccountView]| {
            views
                .iter()
                .find(|v| v.account.id == acc.id)
                .unwrap()
                .pending
        };
        let views = list(&s, &[]).unwrap();
        assert!(pending(&views), "the folder's email alone doesn't end it");
        let views = check_sign_ins_with(&s, views, |_| Some(SignIn::Out)).unwrap();
        assert!(pending(&views));
        let views = check_sign_ins_with(&s, views, |_| Some(SignIn::In)).unwrap();
        assert!(!pending(&views));
        assert!(!pending(&list(&s, &[]).unwrap()), "and it stays ended");
    }

    #[test]
    fn a_pending_login_is_done_once_claude_says_signed_in() {
        let (_d, s) = store();
        let never = |_: &Account| -> Option<SignIn> { panic!("nothing to ask yet") };
        assert!(pending_done_with(&s, never).unwrap(), "nothing is pending");
        let (acc, _) = add(&s, "claude", "Work").unwrap();
        assert!(!pending_done_with(&s, never).unwrap());
        std::fs::write(
            Path::new(&acc.dir).join(".claude.json"),
            r#"{"oauthAccount":{"emailAddress":"w@x.com"}}"#,
        )
        .unwrap();
        // A signed-out answer read while the login was still saving isn't kept past it.
        seen()
            .lock()
            .unwrap()
            .insert(acc.id.clone(), (now_secs(), Some(SignIn::Out)));
        assert!(!pending_done_with(&s, |_| Some(SignIn::Out)).unwrap());
        let project = s.dir().join("app");
        std::fs::create_dir_all(&project).unwrap();
        let projects = [project.display().to_string()];
        trust_folders(&s, &projects);
        assert!(
            !trusts(Path::new(&acc.dir), &project),
            "the login is still saving"
        );
        assert!(pending_done_with(&s, |_| Some(SignIn::In)).unwrap());
        trust_folders(&s, &projects);
        assert!(trusts(Path::new(&acc.dir), &project));
        assert_eq!(claude_signed_in_with(&acc, false), Some(SignIn::In));
        remove(&s, &acc.id).unwrap();

        let (acc, _) = add(&s, "codex", "Codex").unwrap();
        assert!(!pending_done_with(&s, never).unwrap());
        std::fs::write(Path::new(&acc.dir).join("auth.json"), "{}").unwrap();
        assert!(pending_done_with(&s, never).unwrap());
    }

    #[test]
    fn sign_in_again_waits_for_another_login_and_a_failed_terminal_leaves_nothing_pending() {
        let (_d, s) = store();
        let work = folder_login(&s, "Work", "w@x.com");
        list(&s, &[]).unwrap();
        let (other, _) = add(&s, "claude", "Other").unwrap();
        let err = sign_in_again_with(&s, &work.id, |_| Ok(())).unwrap_err();
        assert!(
            err.to_string().contains("Finish signing in to Other"),
            "{err}"
        );
        remove(&s, &other.id).unwrap();
        let err =
            sign_in_again_with(&s, &work.id, |_| Err(io::Error::other("no Terminal"))).unwrap_err();
        assert_eq!(err.to_string(), "no Terminal");
        let views = list(&s, &[]).unwrap();
        assert!(views.iter().all(|v| !v.pending));
        assert_eq!(
            login_command(&account("claude-default", "")),
            "claude auth login",
            "this Mac's own login signs in where Claude keeps it"
        );
    }

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    fn account(id: &str, dir: &str) -> Account {
        Account {
            id: id.into(),
            provider: "claude".into(),
            label: id.into(),
            dir: dir.into(),
            expected_email: None,
            keychain: false,
            keeps_folder: false,
            token_filed_at: None,
            keep_duplicate: false,
            trust_projects: None,
            trusted: Vec::new(),
        }
    }

    /// Saved Claude accounts, each a folder logged in as `(email, organization)`.
    fn logins(s: &Store, who: &[(&str, &str, Option<&str>)]) {
        let accounts = who
            .iter()
            .map(|(id, email, org)| {
                let dir = s.dir().join(id);
                std::fs::create_dir_all(&dir).unwrap();
                let o = serde_json::json!({"emailAddress": email, "organizationUuid": org});
                write_json(
                    &dir.join(".claude.json"),
                    &serde_json::json!({ "oauthAccount": o }),
                )
                .unwrap();
                account(id, dir.to_str().unwrap())
            })
            .collect();
        let a = Accounts {
            accounts,
            ..Default::default()
        };
        write_json(&s.dir().join(FILE), &a).unwrap();
    }

    #[test]
    fn a_tap_reading_from_before_the_login_switched_accounts_is_dropped() {
        let (_d, s) = store();
        logins(&s, &[("work", "me@x.com", Some("org1"))]);
        let dir = s.dir().join("work");
        let signs_in = |account: &str| {
            let mut v: Value = read_json(&dir.join(".claude.json")).unwrap().unwrap();
            v["oauthAccount"]["accountUuid"] = account.into();
            write_json(&dir.join(".claude.json"), &v).unwrap();
        };
        let tap = |used: f64, resets: i64, at: u64| {
            let p = dir.join(USAGE);
            let rl =
                serde_json::json!({"five_hour": {"used_percentage": used, "resets_at": resets}});
            write_json(&p, &serde_json::json!({ "rate_limits": rl })).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&p)
                .unwrap()
                .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(at))
                .unwrap();
        };
        let five_hour = |readings: &[(Option<String>, Value)], now: i64| {
            let views = list_with(&s, readings, |_| None, now, s.dir()).unwrap();
            let v = views.iter().find(|v| v.account.id == "work").unwrap();
            v.meter.as_ref().map(|m| m.windows[0].used_percent)
        };
        signs_in("acct-old");
        tap(10.0, 9_000, 1_000_000);
        assert_eq!(five_hour(&[], 1_000_100), Some(10.0));

        // The login signs in to another account. The old one's tap has a later reset and lower
        // use than the new account's reading, so it would win the window.
        signs_in("acct-new");
        let now = [(
            Some("work".to_string()),
            serde_json::json!({"five_hour": {"used_percentage": 80.0, "resets_at": 5_000}}),
        )];
        assert_eq!(five_hour(&now, 1_000_200), Some(80.0));
        assert_eq!(
            five_hour(&[], 1_000_210),
            None,
            "not shown as this account's"
        );
        // Signed out for a moment: the old account's tap still isn't shown.
        let mut v: Value = read_json(&dir.join(".claude.json")).unwrap().unwrap();
        v["oauthAccount"] = Value::Null;
        write_json(&dir.join(".claude.json"), &v).unwrap();
        assert_eq!(five_hour(&[], 1_000_220), None);
        signs_in("acct-new");

        // A tap the new account wrote counts, and the switch isn't moved by later lists.
        tap(12.0, 9_500, 1_000_250);
        assert_eq!(five_hour(&[], 1_000_400), Some(12.0));
    }

    /// Whether account folder `acc`'s Claude config trusts `folder`.
    fn trusts(acc: &Path, folder: &Path) -> bool {
        let v: Value = read_json(&acc.join(".claude.json")).unwrap().unwrap();
        v["projects"][std::fs::canonicalize(folder).unwrap().to_str().unwrap()]
            ["hasTrustDialogAccepted"]
            == true
    }

    #[test]
    fn yes_trusts_the_projects_in_the_accounts_own_config_and_no_takes_only_that_back() {
        let (d, s) = store();
        logins(&s, &[("work", "w@x.com", None)]);
        let acc = s.dir().join("work");
        let (app, mine) = (d.path().join("app"), d.path().join("mine"));
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&mine).unwrap();
        let mut c: Value = read_json(&acc.join(".claude.json")).unwrap().unwrap();
        crate::setup::trust(
            &mut c,
            std::fs::canonicalize(&mine).unwrap().to_str().unwrap(),
        );
        write_json(&acc.join(".claude.json"), &c).unwrap();
        assert!(!trusts(&acc, &app));

        let both = [app.display().to_string(), mine.display().to_string()];
        set_trust(&s, "work", true, &both).unwrap();
        assert!(trusts(&acc, &app) && trusts(&acc, &mine));
        assert_eq!(find(&s, "work").unwrap().trust_projects, Some(true));
        assert_eq!(
            claude_email(&find(&s, "work").unwrap()).as_deref(),
            Some("w@x.com")
        );

        assert!(
            !find(&s, "work")
                .unwrap()
                .trusted
                .iter()
                .any(|k| k.ends_with("/mine")),
            "trust the person set is never recorded as Yoke's"
        );

        set_trust(&s, "work", false, &both).unwrap();
        assert!(!trusts(&acc, &app), "Yoke's trust is taken back");
        assert!(trusts(&acc, &mine), "the person's own trust stays");
        let saved = find(&s, "work").unwrap();
        assert_eq!(
            (saved.trust_projects, saved.trusted.len()),
            (Some(false), 0)
        );
    }

    #[test]
    fn projects_are_trusted_by_default_except_where_the_person_stopped_it() {
        let (d, s) = store();
        logins(
            &s,
            &[
                ("yes", "y@x.com", None),
                ("no", "n@x.com", None),
                ("new", "n2@x.com", None),
            ],
        );
        set_trust(&s, "yes", true, &[]).unwrap();
        set_trust(&s, "no", false, &[]).unwrap();
        let app = d.path().join("app");
        std::fs::create_dir_all(&app).unwrap();
        trust_folders(&s, &[app.display().to_string()]);
        assert!(trusts(&s.dir().join("yes"), &app));
        assert!(!trusts(&s.dir().join("no"), &app));
        assert!(trusts(&s.dir().join("new"), &app));
        assert_eq!(find(&s, "yes").unwrap().trusted.len(), 1);
        assert_eq!(find(&s, "new").unwrap().trust_projects, Some(true));
        assert_eq!(find(&s, "no").unwrap().trust_projects, Some(false));
        // Settings reads this every 30 s: with nothing to add, no file is rewritten.
        let files = [s.dir().join(FILE), s.dir().join("new/.claude.json")];
        let inodes = || {
            files
                .clone()
                .map(|f| std::os::unix::fs::MetadataExt::ino(&f.metadata().unwrap()))
        };
        let before = inodes();
        trust_folders(&s, &[app.display().to_string()]);
        assert_eq!(inodes(), before);
        set_trust(&s, "new", false, &[]).unwrap();
        trust_folders(&s, &[app.display().to_string()]);
        assert!(!trusts(&s.dir().join("new"), &app), "stopping it holds");
    }

    /// The trust log's lines, as (action, folder count).
    fn trust_log(s: &Store) -> Vec<(String, usize)> {
        std::fs::read_to_string(s.dir().join(TRUST_LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| {
                let v: Value = serde_json::from_str(l).unwrap();
                assert_eq!(v["label"], "work");
                let n = v["folders"].as_array().unwrap().len();
                (v["action"].as_str().unwrap().to_string(), n)
            })
            .collect()
    }

    #[test]
    fn each_trust_change_is_logged_with_its_folders() {
        let (d, s) = store();
        logins(&s, &[("work", "w@x.com", None)]);
        let (app, later) = (d.path().join("app"), d.path().join("later"));
        std::fs::create_dir_all(&app).unwrap();
        std::fs::create_dir_all(&later).unwrap();
        set_trust(&s, "work", true, &[app.display().to_string()]).unwrap();
        trust_folders(&s, &[later.display().to_string()]);
        // Already trusted: nothing changes, so nothing is logged.
        trust_folders(&s, &[later.display().to_string()]);
        set_trust(&s, "work", false, &[]).unwrap();
        assert_eq!(
            trust_log(&s),
            [
                ("allow".to_string(), 1),
                ("trust projects".to_string(), 1),
                ("take back".to_string(), 2)
            ]
        );
    }

    #[test]
    fn a_failed_config_write_records_no_trust() {
        use std::os::unix::fs::PermissionsExt;
        let (d, s) = store();
        logins(&s, &[("ok", "o@x.com", None), ("ro", "r@x.com", None)]);
        set_trust(&s, "ok", true, &[]).unwrap();
        set_trust(&s, "ro", true, &[]).unwrap();
        let app = d.path().join("app");
        std::fs::create_dir_all(&app).unwrap();
        // One account's config can't be written; the other's change still saves the accounts.
        let ro = s.dir().join("ro");
        std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o500)).unwrap();
        trust_folders(&s, &[app.display().to_string()]);
        std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(trusts(&s.dir().join("ok"), &app));
        assert!(!trusts(&ro, &app));
        assert_eq!(find(&s, "ok").unwrap().trusted.len(), 1);
        // Recorded, a later "no" would unmark a folder the person may have trusted in Claude.
        assert!(find(&s, "ro").unwrap().trusted.is_empty());
    }

    #[test]
    fn taking_trust_back_leaves_a_config_without_projects_as_it_was() {
        let (_d, s) = store();
        logins(&s, &[("work", "w@x.com", None)]);
        let mut a = load(&s).unwrap();
        a.accounts[0].trusted = vec!["/gone".into()];
        write_json(&s.dir().join(FILE), &a).unwrap();
        let path = s.dir().join("work/.claude.json");
        let before = std::fs::read_to_string(&path).unwrap();
        set_trust(&s, "work", false, &[]).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
        assert!(find(&s, "work").unwrap().trusted.is_empty());
        // A root that isn't an object isn't touched either.
        std::fs::write(&path, "[]").unwrap();
        let mut a = load(&s).unwrap();
        a.accounts[0].trusted = vec!["/gone".into()];
        write_json(&s.dir().join(FILE), &a).unwrap();
        set_trust(&s, "work", false, &[]).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "[]");
    }

    #[test]
    fn an_account_not_signed_in_yet_trusts_nothing() {
        let (_d, s) = store();
        logins(&s, &[("work", "w@x.com", None)]);
        let path = s.dir().join("work/.claude.json");
        std::fs::remove_file(&path).unwrap();
        assert!(set_trust(&s, "work", true, &[]).is_err());
        trust_folders(&s, &["/somewhere".into()]);
        assert!(
            !path.exists(),
            "no config is started before Claude's own sign-in"
        );
        assert_eq!(find(&s, "work").unwrap().trust_projects, None);
        // A yes-account signed out since gets no new project's trust either.
        let mut a = load(&s).unwrap();
        a.accounts[0].trust_projects = Some(true);
        write_json(&s.dir().join(FILE), &a).unwrap();
        trust_folders(&s, &[s.dir().display().to_string()]);
        assert!(!path.exists());
        // A no needs no sign-in: it only takes back what Yoke marked.
        set_trust(&s, "work", false, &[]).unwrap();
        assert_eq!(find(&s, "work").unwrap().trust_projects, Some(false));
    }

    #[test]
    fn logins_on_this_macs_config_are_not_asked() {
        let (_d, s) = store();
        logins(&s, &[("kc", "k@x.com", None)]);
        let mut a = load(&s).unwrap();
        a.accounts
            .iter_mut()
            .find(|x| x.id == "kc")
            .unwrap()
            .keychain = true;
        write_json(&s.dir().join(FILE), &a).unwrap();
        for id in ["kc", "claude-default", "codex-default"] {
            assert!(!has_own_trust(&find(&s, id).unwrap()), "{id}");
            assert!(set_trust(&s, id, true, &[]).is_err(), "{id}");
        }
    }

    fn duplicates(s: &Store) -> Vec<(String, Option<String>)> {
        list(s, &[])
            .unwrap()
            .into_iter()
            .filter(|v| v.account.provider == "claude" && !v.account.dir.is_empty())
            .map(|v| (v.account.id, v.duplicate_of))
            .collect()
    }

    #[test]
    fn list_flags_a_second_account_with_the_same_login() {
        let (_d, s) = store();
        logins(
            &s,
            &[
                ("a", "me@x.com", Some("org1")),
                ("b", "Me@X.com", Some("org1")),
                ("team", "me@x.com", Some("org2")),
                ("nameless", "me@x.com", None),
                ("other", "you@x.com", Some("org1")),
            ],
        );
        let none = None;
        assert_eq!(
            duplicates(&s),
            vec![
                ("a".into(), none.clone()),
                ("b".into(), Some("a".into())),
                // One email in another organization is another account.
                ("team".into(), none.clone()),
                // An unknown organization can't tell them apart: warn.
                ("nameless".into(), Some("a".into())),
                ("other".into(), none),
            ]
        );
        keep_duplicate(&s, "b").unwrap();
        let after = duplicates(&s);
        assert_eq!(after[1], ("b".into(), None));
        assert_eq!(after[3], ("nameless".into(), Some("a".into())));
        assert!(keep_duplicate(&s, "missing").is_err());
        // Taking a folder's new login forgets a Keep both said about the old one.
        accept(&s, "b").unwrap();
        assert_eq!(duplicates(&s)[1], ("b".into(), Some("a".into())));
    }

    /// Point this Mac's own Claude login (`home`/.claude.json) at `(email, account, org)`.
    fn mac_signs_in(home: &Path, email: &str, account: &str, org: &str) {
        let o = serde_json::json!({"emailAddress": email, "accountUuid": account, "organizationUuid": org});
        write_json(
            &home.join(".claude.json"),
            &serde_json::json!({ "oauthAccount": o }),
        )
        .unwrap();
    }

    /// Give saved account `id`'s folder login an account id too.
    fn with_account_id(s: &Store, id: &str, account: &str) {
        let path = s.dir().join(id).join(".claude.json");
        let mut v: Value = read_json(&path).unwrap().unwrap();
        v["oauthAccount"]["accountUuid"] = account.into();
        write_json(&path, &v).unwrap();
    }

    fn mac_view(views: &[AccountView]) -> &AccountView {
        views
            .iter()
            .find(|v| v.account.id == "claude-default")
            .unwrap()
    }

    #[test]
    fn this_macs_login_takes_each_new_sign_in_as_the_persons_choice() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        logins(&s, &[("personal", "second@x.com", Some("org2"))]);
        with_account_id(&s, "personal", "acct-2");
        mac_signs_in(&home, "first@x.com", "acct-1", "org1");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        assert_eq!(mac_view(&views).email.as_deref(), Some("first@x.com"));

        let expects = || {
            find(&s, "claude-default")
                .unwrap()
                .expected_email
                .unwrap_or_default()
        };

        // An account no saved card holds: the card shows it, with nothing to warn of or accept.
        mac_signs_in(&home, "stranger@x.com", "acct-9", "org9");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        let mac = mac_view(&views);
        assert_eq!(mac.email.as_deref(), Some("stranger@x.com"));
        assert_eq!(mac.warning, None);
        assert_eq!(expects(), "stranger@x.com");

        // One of the person's own saved accounts: the same.
        mac_signs_in(&home, "second@x.com", "acct-2", "org2");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        let mac = mac_view(&views);
        assert_eq!(mac.email.as_deref(), Some("second@x.com"));
        assert_eq!(mac.warning, None);
        assert_eq!(mac.same_login_as.as_deref(), Some("personal"));
        assert_eq!(expects(), "second@x.com");

        // Back on the Mac's usual login: nothing to warn of either.
        mac_signs_in(&home, "first@x.com", "acct-1", "org1");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        assert_eq!(mac_view(&views).warning, None);
        assert_eq!(mac_view(&views).same_login_as, None);
    }

    #[test]
    fn this_macs_login_on_a_saved_account_is_listed_once() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        logins(
            &s,
            &[
                ("personal", "me@x.com", Some("org1")),
                ("team", "me@x.com", Some("org2")),
                ("again", "me@x.com", Some("org1")),
            ],
        );
        with_account_id(&s, "personal", "acct-me");
        with_account_id(&s, "team", "acct-me");
        with_account_id(&s, "again", "acct-me");
        // The Mac's config spells the email another way; the account and organization ids match.
        mac_signs_in(&home, "Me@X.com", "acct-me", "org1");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        let by = |id: &str| views.iter().find(|v| v.account.id == id).unwrap();
        assert_eq!(mac_view(&views).same_login_as.as_deref(), Some("personal"));
        assert_eq!(mac_view(&views).duplicate_of, None);
        assert!(by("personal").mac_login);
        assert_eq!(
            by("personal").duplicate_of,
            None,
            "not a duplicate of the Mac's login"
        );
        assert!(
            !by("team").mac_login,
            "another organization is another account"
        );
        assert_eq!(by("team").duplicate_of, None);
        // Two saved accounts on one login are still told apart.
        assert_eq!(by("again").duplicate_of.as_deref(), Some("personal"));
        assert!(!by("again").mac_login);
    }

    #[test]
    fn the_card_for_this_macs_login_shows_its_agents_usage() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        logins(&s, &[("personal", "me@x.com", Some("org1"))]);
        with_account_id(&s, "personal", "acct-me");
        mac_signs_in(&home, "me@x.com", "acct-me", "org1");
        // A cook on this Mac's own login reported usage; none ran on the saved account.
        let readings = [(
            None,
            serde_json::json!({"five_hour": {"used_percentage": 62.0, "resets_at": 9_000}}),
        )];
        let views = list_with(&s, &readings, |_| None, 100, &home).unwrap();
        let personal = views.iter().find(|v| v.account.id == "personal").unwrap();
        let meter = personal
            .meter
            .as_ref()
            .expect("the Mac's reading shows on its card");
        assert_eq!(meter.windows[0].used_percent, 62.0);
        assert_eq!(mac_view(&views).meter, personal.meter);

        // With a reading under each name, each window comes from the current one (the later
        // reset), then the fuller: an old window under either name never hides a current one.
        let readings = [
            (
                None,
                serde_json::json!({"five_hour": {"used_percentage": 95.0, "resets_at": 9_000},
                                   "seven_day": {"used_percentage": 20.0, "resets_at": 50_000}}),
            ),
            (
                Some("personal".to_string()),
                serde_json::json!({"five_hour": {"used_percentage": 10.0, "resets_at": 5_000},
                                   "seven_day": {"used_percentage": 30.0, "resets_at": 60_000}}),
            ),
        ];
        let views = list_with(&s, &readings, |_| None, 100, &home).unwrap();
        let personal = views.iter().find(|v| v.account.id == "personal").unwrap();
        let used: Vec<f64> = personal
            .meter
            .as_ref()
            .unwrap()
            .windows
            .iter()
            .map(|w| w.used_percent)
            .collect();
        assert_eq!(used, vec![95.0, 30.0]);
        assert_eq!(mac_view(&views).meter, personal.meter);
    }

    #[test]
    fn this_macs_login_folds_into_its_own_organizations_account() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        // Team was saved first and its login names no organization (as a token account's can).
        logins(
            &s,
            &[
                ("team", "me@x.com", None),
                ("personal", "me@x.com", Some("org1")),
            ],
        );
        with_account_id(&s, "personal", "acct-me");
        mac_signs_in(&home, "me@x.com", "acct-me", "org1");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        assert_eq!(mac_view(&views).same_login_as.as_deref(), Some("personal"));
    }

    #[test]
    fn this_macs_login_doesnt_fold_by_email_alone_or_through_a_drifted_account() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        // A token account's folder can record the email but no account id.
        logins(
            &s,
            &[
                ("team", "me@x.com", None),
                ("drifted", "x@x.com", Some("org1")),
            ],
        );
        with_account_id(&s, "drifted", "acct-x");
        mac_signs_in(&home, "me@x.com", "acct-me", "org1");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        assert_eq!(
            mac_view(&views).same_login_as,
            None,
            "email alone isn't the same login"
        );

        // Drifted's folder now logs in as someone else, and so does the Mac: no fold, and only the
        // saved folder warns.
        let path = s.dir().join("drifted").join(".claude.json");
        let mut v: Value = read_json(&path).unwrap().unwrap();
        v["oauthAccount"]["emailAddress"] = "stranger@x.com".into();
        v["oauthAccount"]["accountUuid"] = "acct-s".into();
        write_json(&path, &v).unwrap();
        mac_signs_in(&home, "stranger@x.com", "acct-s", "org1");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        assert_eq!(mac_view(&views).same_login_as, None);
        assert_eq!(mac_view(&views).warning, None);
        let drifted = views.iter().find(|v| v.account.id == "drifted").unwrap();
        assert_eq!(
            drifted.warning.as_deref(),
            Some("This account is now signed in as stranger@x.com, not x@x.com. If that's right, press Use stranger@x.com.")
        );
    }

    #[test]
    fn this_macs_login_keeps_its_own_card_beside_a_signed_out_account() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        logins(&s, &[("personal", "me@x.com", Some("org1"))]);
        with_account_id(&s, "personal", "acct-me");
        let mut a = load(&s).unwrap();
        a.accounts
            .iter_mut()
            .find(|x| x.id == "personal")
            .unwrap()
            .keychain = true;
        write_json(&s.dir().join(FILE), &a).unwrap();
        mac_signs_in(&home, "me@x.com", "acct-me", "org1");
        // A token account with no token filed reads signed out.
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        assert!(
            !views
                .iter()
                .find(|v| v.account.id == "personal")
                .unwrap()
                .logged_in
        );
        assert_eq!(mac_view(&views).same_login_as, None);
    }

    #[test]
    fn one_email_on_two_account_ids_is_two_logins() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        logins(&s, &[("personal", "me@x.com", Some("org1"))]);
        with_account_id(&s, "personal", "acct-old");
        mac_signs_in(&home, "me@x.com", "acct-new", "org1");
        let views = list_with(&s, &[], |_| None, 0, &home).unwrap();
        assert_eq!(mac_view(&views).same_login_as, None);
        assert_eq!(mac_view(&views).duplicate_of, None);
        assert!(!views.iter().any(|v| v.mac_login));
    }

    #[test]
    fn rename_keeps_a_new_name_for_any_account_and_refuses_a_blank_one() {
        let (_d, s) = store();
        let (work, _) = add(&s, "claude", "Work").unwrap();
        rename(&s, "claude-default", "  Personal Max ").unwrap();
        rename(&s, &work.id, "Team").unwrap();
        let label = |id: &str| find(&s, id).unwrap().label;
        assert_eq!(label("claude-default"), "Personal Max");
        assert_eq!(label(&work.id), "Team");
        assert_eq!(
            rename(&s, &work.id, "   ").unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        assert_eq!(label(&work.id), "Team");
        assert_eq!(
            rename(&s, "missing", "X").unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn kitchen_meter_takes_each_windows_newest_reading_for_the_account() {
        let r = |account: Option<&str>, five: (f64, i64), seven: (f64, i64)| {
            (
                account.map(str::to_string),
                serde_json::json!({
                    "five_hour": {"used_percentage": five.0, "resets_at": five.1},
                    "seven_day": {"used_percentage": seven.0, "resets_at": seven.1},
                }),
            )
        };
        let readings = [
            // Two cooks on this Mac's login: one replied before the 5h window reset, one after.
            r(None, (90.0, 1_000), (40.0, 9_000)),
            r(None, (5.0, 2_000), (41.0, 9_000)),
            r(Some("work"), (70.0, 2_000), (10.0, 9_000)),
            r(Some("other"), (99.0, 2_000), (99.0, 9_000)),
        ];
        let windows = |acc: &Account| {
            let m = kitchen_meter(&readings, None, acc, 50).unwrap();
            assert_eq!((m.source, m.as_of), ("kitchen", 50));
            m.windows
                .iter()
                .map(|w| (w.name.clone(), w.used_percent, w.resets_at))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            windows(&account("claude-default", "")),
            vec![("5h".into(), 5.0, 2_000), ("7d".into(), 41.0, 9_000)]
        );
        assert_eq!(
            windows(&account("work", "/a/work")),
            vec![("5h".into(), 70.0, 2_000), ("7d".into(), 10.0, 9_000)]
        );
        assert!(kitchen_meter(&readings, None, &account("idle", "/a/idle"), 50).is_none());
        let codex = Account {
            provider: "codex".into(),
            ..account("codex-default", "")
        };
        assert!(kitchen_meter(&readings, None, &codex, 50).is_none());
    }

    #[test]
    fn list_prefers_kitchen_readings_over_the_tap() {
        let (_d, s) = store();
        let (a, _) = add(&s, "claude", "Work").unwrap();
        std::fs::write(
            Path::new(&a.dir).join(USAGE),
            r#"{"rate_limits":{"five_hour":{"used_percentage":5,"resets_at":2000000000}}}"#,
        )
        .unwrap();
        let meter = |readings: &[(Option<String>, Value)]| {
            let v = list(&s, readings).unwrap();
            let m = v
                .into_iter()
                .find(|v| v.account.id == a.id)
                .unwrap()
                .meter
                .unwrap();
            (m.source, m.windows[0].used_percent)
        };
        assert_eq!(meter(&[]), ("status line", 5.0));
        let cook = (
            Some(a.id.clone()),
            serde_json::json!({"five_hour": {"used_percentage": 60, "resets_at": 2000000000}}),
        );
        assert_eq!(meter(std::slice::from_ref(&cook)), ("kitchen", 60.0));
        // A newer 5h window in the tap, and a 7d window only the tap has, both count.
        std::fs::write(
            Path::new(&a.dir).join(USAGE),
            r#"{"rate_limits":{"five_hour":{"used_percentage":3,"resets_at":2000018000},
                "seven_day":{"used_percentage":30,"resets_at":2000500000}}}"#,
        )
        .unwrap();
        let v = list(&s, &[cook]).unwrap();
        let m = v
            .into_iter()
            .find(|v| v.account.id == a.id)
            .unwrap()
            .meter
            .unwrap();
        let windows: Vec<_> = m
            .windows
            .iter()
            .map(|w| (w.used_percent, w.resets_at))
            .collect();
        assert_eq!(windows, vec![(3.0, 2000018000), (30.0, 2000500000)]);
    }

    #[test]
    fn this_macs_login_switching_accounts_under_the_home_it_is_given_drops_its_old_tap() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let usage = home.join(".claude").join(USAGE);
        write_json(
            &usage,
            &serde_json::json!({"rate_limits": {"five_hour": {"used_percentage": 37.0, "resets_at": 9_000}}}),
        )
        .unwrap();
        std::fs::File::options()
            .write(true)
            .open(&usage)
            .unwrap()
            .set_modified(UNIX_EPOCH + std::time::Duration::from_secs(1_000_000))
            .unwrap();
        let five_hour = |now: i64| {
            let views = list_with(&s, &[], |_| None, now, &home).unwrap();
            mac_view(&views)
                .meter
                .as_ref()
                .map(|m| m.windows[0].used_percent)
        };
        mac_signs_in(&home, "me@x.com", "acct-old", "org1");
        assert_eq!(five_hour(1_000_100), Some(37.0));
        mac_signs_in(&home, "me@x.com", "acct-new", "org1");
        assert_eq!(five_hour(1_000_200), None, "the old account's tap");
    }

    #[test]
    fn this_macs_login_reads_its_usage_under_the_home_it_is_given() {
        let (d, s) = store();
        let home = d.path().join("home");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(
            home.join(".claude").join(USAGE),
            r#"{"rate_limits":{"five_hour":{"used_percentage":37.0,"resets_at":2000018000}}}"#,
        )
        .unwrap();
        let views = list_with(&s, &[], |_| None, 100, &home).unwrap();
        let used: Vec<f64> = mac_view(&views)
            .meter
            .as_ref()
            .expect("the status line's reading in this home")
            .windows
            .iter()
            .map(|w| w.used_percent)
            .collect();
        assert_eq!(used, vec![37.0]);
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
    fn an_outdated_tap_is_rewritten_and_someone_elses_status_line_is_not() {
        let (_d, s) = store();
        let (acc, _) = add(&s, "claude", "Work").unwrap();
        let dir = Path::new(&acc.dir);
        let settings = dir.join("settings.json");
        let command = || -> Value {
            serde_json::from_str::<Value>(&std::fs::read_to_string(&settings).unwrap()).unwrap()
                ["statusLine"]["command"]
                .clone()
        };
        let old = first_tap_command(dir);
        assert!(
            old.contains(".yoke-usage.$$.tmp'"),
            "the shared temp file this replaces"
        );
        std::fs::write(
            &settings,
            serde_json::json!({"statusLine": {"type": "command", "command": old}, "theme": "dark"})
                .to_string(),
        )
        .unwrap();
        list(&s, &[]).unwrap();
        assert_eq!(command(), Value::from(tap_command(dir)));
        let kept: Value =
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(kept["theme"], "dark", "other settings are kept");
        let current = std::fs::read(&settings).unwrap();
        list(&s, &[]).unwrap();
        assert_eq!(
            std::fs::read(&settings).unwrap(),
            current,
            "a current tap is left as is"
        );

        let custom = format!("my-wrapper {}", dir.join(USAGE).display());
        let theirs = serde_json::json!({"statusLine": {"command": custom}});
        std::fs::write(&settings, theirs.to_string()).unwrap();
        list(&s, &[]).unwrap();
        assert_eq!(
            command(),
            Value::from(custom),
            "a status line that reads the file is kept"
        );

        let real = dir.join("dotfiles-settings.json");
        let first = serde_json::json!({"statusLine": {"command": first_tap_command(dir)}});
        std::fs::write(&real, first.to_string()).unwrap();
        std::fs::remove_file(&settings).unwrap();
        std::os::unix::fs::symlink(&real, &settings).unwrap();
        list(&s, &[]).unwrap();
        assert!(settings
            .symlink_metadata()
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(std::fs::read_to_string(&real).unwrap(), first.to_string());
        std::fs::remove_file(&settings).unwrap();

        std::fs::write(
            &settings,
            r#"{"statusLine":{"type":"command","command":"mine"}}"#,
        )
        .unwrap();
        list(&s, &[]).unwrap();
        assert_eq!(command(), Value::from("mine"));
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
        let v = list(&s, &[])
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
        // The same address in other letter case is the same person.
        cfg("Me@Example.com");
        let v = list(&s, &[])
            .unwrap()
            .into_iter()
            .find(|v| v.account.id == a.id)
            .unwrap();
        assert_eq!(v.warning, None);
        cfg("someone@else.com");
        let v = list(&s, &[])
            .unwrap()
            .into_iter()
            .find(|v| v.account.id == a.id)
            .unwrap();
        assert_eq!(
            v.warning.as_deref(),
            Some("This account is now signed in as someone@else.com, not me@example.com. If that's right, press Use someone@else.com.")
        );
    }

    #[test]
    fn each_tap_run_gets_its_own_temp_file() {
        let d = tempfile::tempdir().unwrap();
        let cmd = tap_command(d.path());
        let set = cmd.split("; ").next().unwrap();
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("{set}; printf %s \"$t\""))
            .output()
            .unwrap();
        let t = String::from_utf8(out.stdout).unwrap();
        assert!(!t.contains("$$"), "the shell's pid is in the name: {t}");
        assert!(t.starts_with(&d.path().join(".yoke-usage.").display().to_string()));
    }

    #[test]
    fn a_failed_add_is_rolled_back() {
        let (_d, s) = store();
        let err = add_with(&s, "claude", "Work", |_| {
            Err(io::Error::other("no Terminal"))
        });
        assert_eq!(err.unwrap_err().to_string(), "no Terminal");
        assert!(list(&s, &[])
            .unwrap()
            .iter()
            .all(|v| v.account.label != "Work" && !v.pending));
        assert_eq!(
            std::fs::read_dir(s.dir().join("accounts")).unwrap().count(),
            0
        );
        add_with(&s, "codex", "Other", |_| Ok(())).expect("nothing left pending");
    }

    #[test]
    fn an_abandoned_login_stops_blocking_adds() {
        let (_d, s) = store();
        add(&s, "codex", "Keyring").unwrap();
        assert!(add(&s, "codex", "Other").is_err());
        let mut a = load(&s).unwrap();
        a.pending_at = Some(now_secs() - PENDING_SECS - 1);
        write_json(&s.dir().join(FILE), &a).unwrap();
        assert!(list(&s, &[]).unwrap().iter().all(|v| !v.pending));
        add(&s, "codex", "Other").expect("the old login expired");
    }

    #[test]
    fn a_new_identity_can_be_accepted() {
        let (_d, s) = store();
        let (a, _) = add(&s, "claude", "Work").unwrap();
        let cfg = |email: &str| {
            std::fs::write(
                Path::new(&a.dir).join(".claude.json"),
                format!(r#"{{"oauthAccount":{{"emailAddress":"{email}"}}}}"#),
            )
            .unwrap()
        };
        cfg("me@example.com");
        list(&s, &[]).unwrap();
        cfg("someone@else.com");
        let warned = |s: &Store| {
            list(s, &[])
                .unwrap()
                .into_iter()
                .find(|v| v.account.id == a.id)
                .unwrap()
                .warning
        };
        assert!(warned(&s).is_some());
        accept(&s, &a.id).unwrap();
        assert_eq!(warned(&s), None);
    }

    #[test]
    fn removing_a_codex_account_takes_away_its_kitchen_entry_and_keeps_its_folder() {
        let (d, s) = store();
        let root = d.path().join("kroot");
        let mut dirs = Vec::new();
        let _logins = short_codex_root(&s);
        for id in ["01one", "01two"] {
            let dir = new_dir(&s, "codex", id).unwrap();
            let acc =
                add_signed_in(&s, id, "codex", id, dir.to_str().unwrap(), None, false).unwrap();
            crate::account_launch::set_kitchen_codex(&root, &codex_root(&s), &acc).unwrap();
            dirs.push(dir);
        }
        remove_in(&s, "01one", &root, |_| panic!("it has no token")).unwrap();
        let v: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        let left = serde_json::json!({"01two": {"codex_home": dirs[1]}});
        assert_eq!(v["accounts"], left);
        assert!(find(&s, "01one").is_err() && dirs[0].exists());
    }

    #[test]
    fn removing_an_account_takes_away_its_agent_routes_after_the_record() {
        let (d, s) = store();
        let dir = d.path().join("acc");
        let acc = add_signed_in(
            &s,
            "01dir",
            "claude",
            "Work",
            dir.to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
        let instance = d.path().join("kitchens/k1");
        let launch = crate::account_launch::launcher_of(&s, &acc);
        crate::account_launch::set_cook_account(&s, &instance, "eng-1", Some(&launch)).unwrap();
        let root = d.path().join("kroot");
        crate::account_launch::set_kitchen_account(&s, &root, &acc, &launch).unwrap();
        let registered: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        assert_eq!(registered["accounts"]["01dir"]["config_dir"], acc.dir);
        remove_in(&s, "01dir", &root, |_| {
            panic!("a folder login has no token")
        })
        .unwrap();
        let kj: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        assert!(kj["accounts"].get("01dir").is_none());
        assert!(find(&s, "01dir").is_err());
        assert!(!instance.join("bin/claude").exists());
        assert!(!crate::account_launch::has_cook_accounts(&s));
    }

    #[test]
    fn a_folder_account_takes_a_token_and_its_agents_keep_the_folder() {
        let (d, s) = store();
        logins(&s, &[("work", "w@x.com", None), ("other", "o@x.com", None)]);
        let before = find(&s, "work").unwrap();
        let other = find(&s, "other").unwrap();
        let instance = d.path().join("kitchens/k1");
        let root = d.path().join("kroot");
        let (old, theirs) = (
            crate::account_launch::launcher_of(&s, &before),
            crate::account_launch::launcher_of(&s, &other),
        );
        crate::account_launch::set_cook_account(&s, &instance, "eng-1", Some(&old)).unwrap();
        crate::account_launch::set_cook_account(&s, &instance, "eng-2", Some(&theirs)).unwrap();
        crate::account_launch::set_kitchen_account(&s, &root, &before, &old).unwrap();

        let after = use_token_in(&s, "work", &root).unwrap();
        assert!(after.keychain && after.keeps_folder);
        assert_eq!(find(&s, "work").unwrap(), after);
        // Its folder still holds its trust and its conversations.
        assert!(has_own_trust(&after));
        let new = crate::account_launch::launcher_of(&s, &after);
        assert_eq!(new[1], format!("CLAUDE_CONFIG_DIR={}", before.dir));
        assert_eq!(&new[3..], [crate::account_launch::SERVICE, "work"]);
        let kj: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        assert_eq!(kj["accounts"]["work"]["launcher"], serde_json::json!(new));
        assert_eq!(kj["accounts"]["work"]["config_dir"], before.dir);
        // The cook hired on it moves to the token; the other account's cook stays.
        let cooks: Value = read_json(&s.dir().join("cook-accounts.json"))
            .unwrap()
            .unwrap();
        let k = &cooks[instance.to_str().unwrap()];
        assert_eq!(k["eng-1"], serde_json::json!(new));
        assert_eq!(k["eng-2"], serde_json::json!(theirs));
        assert!(std::fs::read_to_string(instance.join("bin/claude"))
            .unwrap()
            .contains(crate::account_launch::LAUNCHER));
        // Renewing changes nothing more than when the token was filed, which a second may have
        // moved on; this Mac's own login and Codex can't take one.
        let renewed = use_token_in(&s, "work", &root).unwrap();
        assert!(renewed.token_filed_at >= after.token_filed_at);
        assert_eq!(
            Account {
                token_filed_at: after.token_filed_at,
                ..renewed
            },
            after
        );
        assert!(use_token_in(&s, "claude-default", &root).is_err());
        assert!(use_token_in(&s, "codex-default", &root).is_err());

        // Stop using token is the undo: the folder login and its routes come back, then the
        // token is deleted.
        let mut deleted = Vec::new();
        let mut cancelled = Vec::new();
        let back = stop_token_in(
            &s,
            "work",
            &root,
            |id| cancelled.push(id.to_string()),
            |id| deleted.push(id.to_string()),
        )
        .unwrap();
        assert_eq!(cancelled, ["work"]);
        assert_eq!(back, before);
        assert_eq!(find(&s, "work").unwrap(), before);
        assert_eq!(deleted, ["work"]);
        let kj: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        assert_eq!(kj["accounts"]["work"]["launcher"], serde_json::json!(old));
        let cooks: Value = read_json(&s.dir().join("cook-accounts.json"))
            .unwrap()
            .unwrap();
        assert_eq!(
            cooks[instance.to_str().unwrap()]["eng-1"],
            serde_json::json!(old)
        );
        assert_eq!(
            token_log(&s),
            ["use token", "renew token", "stop using token"]
        );
    }

    /// Makes `dir` read-only until dropped, so a test that fails midway still leaves it
    /// deletable. `None` when this process can write there anyway (running as root).
    struct ReadOnly(PathBuf);

    impl ReadOnly {
        fn new(dir: &Path) -> Option<ReadOnly> {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            let probe = dir.join(".probe");
            std::fs::write(&probe, "").unwrap();
            let root = std::fs::metadata(&probe).unwrap().uid() == 0;
            std::fs::remove_file(&probe).unwrap();
            if root {
                return None;
            }
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o500)).unwrap();
            Some(ReadOnly(dir.to_path_buf()))
        }
    }

    impl Drop for ReadOnly {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o700));
        }
    }

    #[test]
    fn a_failed_reroute_changes_nothing_deletes_no_token_and_can_be_tried_again() {
        let (d, s) = store();
        logins(&s, &[("work", "w@x.com", None)]);
        let before = find(&s, "work").unwrap();
        let root = d.path().join("kroot");
        let old = crate::account_launch::launcher_of(&s, &before);
        crate::account_launch::set_kitchen_account(&s, &root, &before, &old).unwrap();
        // kitchen.json can't be rewritten: taking the token changes nothing and logs nothing.
        let Some(locked) = ReadOnly::new(&root) else {
            eprintln!("skipped: root can write a read-only folder");
            return;
        };
        assert!(use_token_in(&s, "work", &root).is_err());
        drop(locked);
        assert_eq!(find(&s, "work").unwrap(), before);
        assert!(!s.dir().join(TOKEN_LOG).exists());
        let on = use_token_in(&s, "work", &root).unwrap();
        assert!(on.keychain && on.token_filed_at.is_some());
        // Stopping fails the same way: the token stays, the account stays on it, and a retry works.
        let locked = ReadOnly::new(&root);
        let mut deleted = 0;
        assert!(stop_token_in(&s, "work", &root, |_| {}, |_| deleted += 1).is_err());
        drop(locked);
        assert_eq!(deleted, 0);
        assert_eq!(find(&s, "work").unwrap(), on);
        let kj: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        assert_eq!(
            kj["accounts"]["work"]["launcher"],
            serde_json::json!(crate::account_launch::launcher_of(&s, &on))
        );
        assert_eq!(
            stop_token_in(&s, "work", &root, |_| {}, |_| deleted += 1).unwrap(),
            before
        );
        assert_eq!(deleted, 1);
        assert_eq!(token_log(&s), ["use token", "stop using token"]);
    }

    #[test]
    fn a_save_that_fails_after_the_reroute_puts_the_routes_back() {
        let (d, s) = store();
        logins(&s, &[("work", "w@x.com", None)]);
        let before = find(&s, "work").unwrap();
        let root = d.path().join("kroot");
        let old = crate::account_launch::launcher_of(&s, &before);
        crate::account_launch::set_kitchen_account(&s, &root, &before, &old).unwrap();
        // The launcher is in place, so the reroute writes only kitchen's folder; the accounts
        // file, in Yoke's folder, can't be saved.
        crate::account_launch::install_launcher(&s).unwrap();
        let Some(locked) = ReadOnly::new(s.dir()) else {
            eprintln!("skipped: root can write a read-only folder");
            return;
        };
        assert!(use_token_in(&s, "work", &root).is_err());
        drop(locked);
        let kj: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        assert_eq!(kj["accounts"]["work"]["launcher"], serde_json::json!(old));
        assert_eq!(find(&s, "work").unwrap(), before);
        assert!(!s.dir().join(TOKEN_LOG).exists());
    }

    #[test]
    fn a_renewal_that_couldnt_switch_still_dates_its_new_token() {
        let (_d, s) = store();
        logins(&s, &[("tok", "t@x.com", None)]);
        let mut a = load(&s).unwrap();
        let t = a.accounts.iter_mut().find(|x| x.id == "tok").unwrap();
        (t.keychain, t.keeps_folder, t.token_filed_at) = (true, true, Some(1_000));
        write_json(&s.dir().join(FILE), &a).unwrap();
        // Filing the new token records its date before any switch is tried.
        note_token_filed(&s, "tok").unwrap();
        let filed = find(&s, "tok").unwrap().token_filed_at.unwrap();
        assert!(filed > 1_000);
        let now = crate::account_launch::token_ends(1_000) + 1;
        let views = list_with(&s, &[], |_| Some(Some(1_000)), now, &home()).unwrap();
        let v = views.iter().find(|v| v.account.id == "tok").unwrap();
        assert!(
            v.logged_in,
            "the old token's end doesn't count against the new one"
        );
        assert_eq!(v.token_ends, Some(crate::account_launch::token_ends(filed)));
        assert!(note_token_filed(&s, "nope").is_ok());
    }

    #[test]
    fn a_tokens_end_counts_from_when_yoke_filed_it_not_the_keychain_items_date() {
        let (_d, s) = store();
        logins(&s, &[("tok", "t@x.com", None)]);
        let mut a = load(&s).unwrap();
        let t = a.accounts.iter_mut().find(|x| x.id == "tok").unwrap();
        (t.keychain, t.keeps_folder, t.token_filed_at) = (true, true, Some(1_000_000));
        write_json(&s.dir().join(FILE), &a).unwrap();
        // The Keychain item was touched later (an access change, a restore): its date isn't used.
        let views = list_with(&s, &[], |_| Some(Some(5_000_000)), 0, &home()).unwrap();
        let v = views.iter().find(|v| v.account.id == "tok").unwrap();
        assert_eq!(
            v.token_ends,
            Some(crate::account_launch::token_ends(1_000_000))
        );
        // With no token in the Keychain there is no end date to show.
        let views = list_with(&s, &[], |_| None, 0, &home()).unwrap();
        let v = views.iter().find(|v| v.account.id == "tok").unwrap();
        assert_eq!((v.token_ends, v.logged_in), (None, false));
    }

    #[test]
    fn removing_a_token_account_logs_that_its_token_went() {
        let (d, s) = store();
        let dir = d.path().join("acc");
        add_signed_in(
            &s,
            "01tok",
            "claude",
            "Night",
            dir.to_str().unwrap(),
            None,
            true,
        )
        .unwrap();
        assert!(find(&s, "01tok").unwrap().token_filed_at.is_some());
        add_signed_in(
            &s,
            "01dir",
            "claude",
            "Work",
            dir.to_str().unwrap(),
            None,
            false,
        )
        .unwrap();
        let mut deleted = Vec::new();
        remove_in(&s, "01tok", &d.path().join("kroot"), |id| {
            deleted.push(id.to_string())
        })
        .unwrap();
        remove_in(&s, "01dir", &d.path().join("kroot"), |_| {
            panic!("a folder login has no token")
        })
        .unwrap();
        assert_eq!(deleted, ["01tok"]);
        // A sign-in that ends only now can't take the removal back.
        log_token(&s, "01tok", "Tok", IN_USE);
        assert_eq!(token_log(&s), ["remove token"]);
    }

    /// The actions in the token log, after checking each line holds only who, when and what.
    fn token_log(s: &Store) -> Vec<String> {
        std::fs::read_to_string(s.dir().join(TOKEN_LOG))
            .unwrap()
            .lines()
            .map(|l| {
                let v: Value = serde_json::from_str(l).unwrap();
                let mut keys: Vec<&String> = v.as_object().unwrap().keys().collect();
                keys.sort();
                assert_eq!(keys, ["account", "action", "at", "label"], "{l}");
                v["action"].as_str().unwrap().to_string()
            })
            .collect()
    }

    #[test]
    fn token_log_lines_written_at_once_stay_whole() {
        let (_d, s) = store();
        let write = || (0..50).for_each(|_| write_token_log(&s, "a", "a", REMOVE).unwrap());
        // one-shot: each thread ends after its 50 lines
        std::thread::scope(|t| (0..4).for_each(|_| drop(t.spawn(write))));
        assert_eq!(token_log(&s), [REMOVE; 200]);
    }

    #[test]
    fn only_a_folder_account_on_a_token_can_stop_using_it() {
        let (d, s) = store();
        logins(&s, &[("work", "w@x.com", None)]);
        let root = d.path().join("kroot");
        let mut a = load(&s).unwrap();
        let w = a.accounts.iter_mut().find(|x| x.id == "work").unwrap();
        w.keychain = true;
        write_json(&s.dir().join(FILE), &a).unwrap();
        // An Add agent token has no folder login to go back to; a folder login has no token.
        for id in ["work", "claude-default", "codex-default", "nope"] {
            // Refused before anything else: no sign-in is cancelled and no token deleted.
            let touched = std::cell::Cell::new(false);
            assert!(
                stop_token_in(&s, id, &root, |_| touched.set(true), |_| touched.set(true)).is_err(),
                "{id}"
            );
            assert!(!touched.get(), "{id}");
        }
        assert!(find(&s, "work").unwrap().keychain);
        assert!(!s.dir().join(TOKEN_LOG).exists());
    }

    #[test]
    fn a_token_reads_as_signed_in_until_its_end_date_and_signed_out_after() {
        let (_d, s) = store();
        logins(&s, &[("tok", "t@x.com", None), ("dir", "d@x.com", None)]);
        let mut a = load(&s).unwrap();
        let t = a.accounts.iter_mut().find(|x| x.id == "tok").unwrap();
        (t.keychain, t.keeps_folder) = (true, true);
        write_json(&s.dir().join(FILE), &a).unwrap();
        let filed = 1_700_000_000;
        let end = crate::account_launch::token_ends(filed);
        let view = |filed: Option<Option<i64>>, now: i64| {
            let views = list_with(&s, &[], |_| filed, now, &home()).unwrap();
            // A token isn't asked about with `claude auth status`: its folder's old login
            // would say signed out.
            let views = check_sign_ins_with(&s, views, |acc| {
                assert_ne!(acc.id, "tok", "a token account was asked");
                Some(SignIn::Out)
            })
            .unwrap();
            views.into_iter().find(|v| v.account.id == "tok").unwrap()
        };
        let v = view(Some(Some(filed)), end - 1);
        assert!(v.logged_in);
        assert_eq!((v.token_ends, v.sign_in), (Some(end), None));
        let v = view(Some(Some(filed)), end);
        assert!(!v.logged_in);
        assert_eq!((v.token_ends, v.sign_in), (Some(end), Some(SignIn::Out)));
        // A date the Keychain doesn't give is no end date; no token at all is signed out.
        let v = view(Some(None), end);
        assert!(v.logged_in);
        assert_eq!((v.token_ends, v.sign_in), (None, None));
        let v = view(None, filed);
        assert!(!v.logged_in);
        // A folder login is still asked, and has no token date.
        let views = list_with(&s, &[], |_| Some(Some(filed)), filed, &home()).unwrap();
        let views = check_sign_ins_with(&s, views, |_| Some(SignIn::Out)).unwrap();
        let dir = views.iter().find(|v| v.account.id == "dir").unwrap();
        assert_eq!((dir.sign_in, dir.token_ends), (Some(SignIn::Out), None));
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
