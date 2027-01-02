//! Running a Claude cook on a saved subscription account.
//!
//! The account's `claude setup-token` token is a generic password in the login Keychain
//! (service [`SERVICE`], account = the Yoke account id, label = the account's email). It is
//! written by `/usr/bin/security` itself, so the launcher can read it back with the same tool
//! and no prompt; it never touches a file, a command line or a log.
//!
//! The launcher ([`LAUNCHER`]) follows kitchen's `accounts.NAME.launcher` contract: it gets
//! Claude's whole command line as its arguments, sets `CLAUDE_CODE_OAUTH_TOKEN` and `exec`s it.
//! A kitchen with `hire --account` names the launcher in the global `kitchen.json`. An older
//! kitchen gets a `claude` shim in its instance's `bin/`, which kitchen puts first on a cook's
//! PATH: it runs the cooks Yoke hired on an account through the launcher and every other one
//! straight through.
//!
//! A saved Codex account is a login folder: kitchen runs one Codex daemon per `CODEX_HOME`, so the
//! global `kitchen.json` names the folder, and no launcher or shim is involved.

use crate::store::{home, read_json, write_json, Store};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::{self, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard};

/// The Keychain service every account token is filed under.
pub const SERVICE: &str = "is.yoke.app.claude-account";
/// The launcher's file name, in `<Yoke data>/bin/`.
pub const LAUNCHER: &str = "yoke-claude-account";
/// The first lines of the shim Yoke writes into an older kitchen's `bin/claude`.
const SHIM_MARK: &str = "# Written by Yoke: runs agents hired on a saved account";
/// Yoke's record of which cooks of an older kitchen run on which account.
const COOK_ACCOUNTS: &str = "cook-accounts.json";

const LAUNCHER_SCRIPT: &str = r#"#!/bin/sh
# Written by Yoke. Runs a Claude agent on a saved subscription account:
#   yoke-claude-account SERVICE ACCOUNT_ID claude ARGS...
# reads the account's token from the login Keychain and execs Claude's command line with it.
# Without the token it stops instead of falling back to another login.
svc=$1 id=$2
shift 2
if ! tok=$(/usr/bin/security find-generic-password -s "$svc" -a "$id" -w 2>/dev/null) || [ -z "$tok" ]; then
  echo "Yoke: this agent's Claude account ($id) has no token in the Keychain. Sign in to it again in Yoke, under Connect your Claude Code or Codex subscription." >&2
  exit 78
fi
export CLAUDE_CODE_OAUTH_TOKEN="$tok"
unset tok
# Either would outrank the account's token.
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
export YOKE_ACCOUNT_LAUNCHED=1
# A setup-token can't open Remote Control, so that option is dropped (kitchen passes it as
# one argument, --remote-control=KITCHEN/NAME).
for a; do
  shift
  case $a in --remote-control | --remote-control=*) ;; *) set -- "$@" "$a" ;; esac
done
exec "$@"
"#;

fn bad(m: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, m.into())
}

/// A token as `claude setup-token` prints it: one run of URL-safe characters.
fn is_token(t: &str) -> bool {
    t.len() >= 20
        && t.len() <= 1024
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A Keychain label safe inside `security -i`'s double quotes.
fn keychain_label(label: &str) -> String {
    let clean: String = label
        .chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\\')
        .take(120)
        .collect();
    format!("Yoke Claude account: {}", clean.trim())
}

/// The `security -i` line that files `token` under `id`. Kept apart so a test can check it
/// without touching the Keychain.
fn add_line(id: &str, label: &str, token: &str) -> io::Result<String> {
    if !is_token(token) {
        return Err(bad("The sign-in didn't produce a token Yoke recognizes."));
    }
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(bad("bad account id"));
    }
    Ok(format!(
        "add-generic-password -U -s {SERVICE} -a {id} -l \"{}\" -T /usr/bin/security -w {token}\n",
        keychain_label(label)
    ))
}

/// File the account's token in the login Keychain. The token reaches `security` on stdin only.
pub fn store_token(id: &str, label: &str, token: &str) -> io::Result<()> {
    let line = add_line(id, label, token)?;
    let mut child = Command::new("/usr/bin/security")
        .arg("-i")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("no stdin"))?
        .write_all(line.as_bytes())?;
    if !child.wait()?.success() || !has_token(id) {
        return Err(io::Error::other(
            "Yoke couldn't save the account's token in the Keychain",
        ));
    }
    Ok(())
}

/// Whether the Keychain holds a token for `id` (reads attributes only, never the secret).
pub fn has_token(id: &str) -> bool {
    token_filed(id).is_some()
}

/// How long a `claude setup-token` token lasts.
pub const TOKEN_LIFE_SECS: i64 = 365 * 24 * 3600;

/// Whether the Keychain holds a token for `id`, and when it was filed (Unix seconds): the item's
/// modification date, which `-U` moves on each renewal. `Some(None)` when the item is there but
/// its date isn't readable. Reads attributes only, never the secret.
pub fn token_filed(id: &str) -> Option<Option<i64>> {
    let out = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", SERVICE, "-a", id])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| keychain_mdat(&String::from_utf8_lossy(&out.stdout)))
}

/// When a token filed at `filed` stops working.
pub fn token_ends(filed: i64) -> i64 {
    filed + TOKEN_LIFE_SECS
}

/// Whether account `id`'s token is in the Keychain and, as far as its date says, still works.
pub fn token_live(id: &str, now: i64) -> bool {
    live(token_filed(id), now)
}

/// Whether a token [`token_filed`] reported works at `now`: one whose date can't be read is
/// taken as working, as before Yoke read dates.
fn live(filed: Option<Option<i64>>, now: i64) -> bool {
    filed.is_some_and(|f| f.is_none_or(|f| now < token_ends(f)))
}

/// [`token_live`] now: the Keychain check a hire makes.
pub fn has_live_token(id: &str) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64);
    token_live(id, now)
}

/// The `mdat` attribute of `security find-generic-password`'s listing, as Unix seconds:
/// `"mdat"<timedate>=0x… "20261219084948Z\000"`.
fn keychain_mdat(listing: &str) -> Option<i64> {
    let line = listing
        .lines()
        .find(|l| l.trim_start().starts_with("\"mdat\""))?;
    let stamp = line.rsplit('"').nth(1)?;
    let d = stamp.get(..14)?;
    if !d.bytes().all(|b| b.is_ascii_digit()) || stamp.as_bytes().get(14) != Some(&b'Z') {
        return None;
    }
    let n = |r: std::ops::Range<usize>| d[r].parse::<i64>().ok();
    let (y, mo, day) = (n(0..4)?, n(4..6)?, n(6..8)?);
    let (h, mi, s) = (n(8..10)?, n(10..12)?, n(12..14)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&day) || h > 23 || mi > 59 || s > 60 {
        return None;
    }
    Some(days_from_civil(y, mo, day) * 86400 + h * 3600 + mi * 60 + s)
}

/// Days from 1970-01-01 to the given UTC date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// Delete the account's token, and say whether it is gone: `security` exits 44 when none is there.
pub fn delete_token(id: &str) -> bool {
    Command::new("/usr/bin/security")
        .args(["delete-generic-password", "-s", SERVICE, "-a", id])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success() || s.code() == Some(44))
}

fn write_exec(path: &Path, text: &str) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text)?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))?;
    std::fs::rename(&tmp, path)
}

/// Where the launcher lives, in Yoke's data folder.
fn launcher_path(store: &Store) -> PathBuf {
    store.dir().join("bin").join(LAUNCHER)
}

/// Write (or refresh) the launcher in Yoke's data folder; returns its path.
pub fn install_launcher(store: &Store) -> io::Result<PathBuf> {
    let path = launcher_path(store);
    if std::fs::read_to_string(&path).ok().as_deref() != Some(LAUNCHER_SCRIPT) {
        write_exec(&path, LAUNCHER_SCRIPT)?;
    }
    Ok(path)
}

/// The launcher command line kitchen starts a cook on account `id` through.
pub fn launcher_argv(launcher: &Path, id: &str) -> Vec<String> {
    vec![
        launcher.to_string_lossy().into_owned(),
        SERVICE.into(),
        id.into(),
    ]
}

/// The launcher for `acc`: Yoke's, for a token in the Keychain; `env CLAUDE_CONFIG_DIR=…` for
/// an account that is a folder the CLI logged in once. A folder account that took a token runs
/// Yoke's launcher in its folder, so its conversations, settings and usage tap stay there.
pub fn launcher_for(store: &Store, acc: &crate::accounts::Account) -> io::Result<Vec<String>> {
    if acc.keychain {
        install_launcher(store)?;
    }
    Ok(launcher_of(store, acc))
}

/// [`launcher_for`]'s command line, without installing anything.
pub fn launcher_of(store: &Store, acc: &crate::accounts::Account) -> Vec<String> {
    if acc.keychain && acc.keeps_folder {
        let mut argv = vec![
            "/usr/bin/env".into(),
            format!("CLAUDE_CONFIG_DIR={}", acc.dir),
        ];
        argv.extend(launcher_argv(&launcher_path(store), &acc.id));
        return argv;
    }
    if acc.keychain {
        return launcher_argv(&launcher_path(store), &acc.id);
    }
    vec![
        "/usr/bin/env".into(),
        "YOKE_ACCOUNT_LAUNCHED=1".into(),
        format!("CLAUDE_CONFIG_DIR={}", acc.dir),
    ]
}

/// Kitchen's root folder on this Mac: `$KITCHEN_HOME`, else `~/.kitchen`. The crate's unit tests
/// get a folder of their own instead, so none reads or writes the kitchen of the Mac running it.
pub fn kitchen_root() -> PathBuf {
    if cfg!(test) {
        return std::env::temp_dir().join(format!("yoke-test-kitchen-{}", std::process::id()));
    }
    std::env::var_os("KITCHEN_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".kitchen"))
}

/// The first version of a supervisor's saved state that can hold a Codex cook on an account. An
/// older supervisor refuses one, and its requests carry the same version, so this is how to tell.
const CODEX_ACCOUNTS_STATE: u64 = 11;

/// Whether the supervisor of the kitchen `id` can run Codex cooks on saved accounts.
pub fn supervisor_runs_codex_accounts(root: &Path, id: &str) -> bool {
    let state = root.join("kitchens").join(id).join("state.json");
    let state = read_json::<Value>(&state).ok().flatten();
    state.is_some_and(|s| s["version"].as_u64() >= Some(CODEX_ACCOUNTS_STATE))
}

/// Whether agents can run on the Codex login folder `dir`: with links resolved, as kitchen
/// resolves them, it is inside `logins` (Yoke's own folder of them), and the path of its daemon's
/// socket fits macOS's 103 bytes.
pub fn codex_login_usable(logins: &Path, dir: &Path) -> bool {
    let (Ok(logins), Ok(dir)) = (std::fs::canonicalize(logins), std::fs::canonicalize(dir)) else {
        return false;
    };
    let socket = dir.join("app-server-control/app-server-control.sock");
    dir != logins && dir.starts_with(logins) && socket.as_os_str().len() <= 103
}

/// Register a Codex account's login folder, if agents can run on it.
pub fn set_kitchen_codex(
    root: &Path,
    logins: &Path,
    acc: &crate::accounts::Account,
) -> io::Result<()> {
    if !codex_login_usable(logins, Path::new(&acc.dir)) {
        return Err(bad(format!("Sign in to {} again to use it", acc.label)));
    }
    let _g = kitchen_json();
    put_kitchen_account(root, &acc.id, json!({ "codex_home": acc.dir }))
}

/// Held across each load-change-save of `kitchen.json`, from before its values are read, so a save
/// of older ones can't undo a newer one. Taken before [`Store::lock`], never while holding it.
fn kitchen_json() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Register a Claude account's launcher, whose token it holds if it holds one, and the folder
/// containing its conversation files, if it overrides Kitchen's default.
pub fn set_kitchen_account(
    store: &Store,
    root: &Path,
    acc: &crate::accounts::Account,
    launcher: &[String],
) -> io::Result<()> {
    let _g = kitchen_json();
    let mut want = if !acc.keychain || acc.keeps_folder {
        json!({ "launcher": launcher, "config_dir": acc.dir })
    } else {
        json!({ "launcher": launcher })
    };
    if acc.keychain {
        want["identity"] = crate::accounts::token_identity(store, acc)?.into();
    }
    put_kitchen_account(root, &acc.id, want)
}

/// Bring the identity in `acc`'s entry up to date, if it has one that runs on the account's token,
/// and leave the rest of the entry as it is. The entry can still run on the token when the saved
/// account doesn't: Stop using token passes over a file it can't read.
pub fn set_kitchen_identity(
    store: &Store,
    root: &Path,
    acc: &crate::accounts::Account,
) -> io::Result<()> {
    let _g = kitchen_json();
    let path = root.join("kitchen.json");
    let mut v: Value = read_json(&path)?.unwrap_or_default();
    let entry = v.get_mut("accounts").and_then(|a| a.get_mut(&acc.id));
    let Some(entry) = entry.filter(|e| entry_on_token(e, &acc.id)) else {
        return Ok(());
    };
    let identity = crate::accounts::token_identity(store, acc)?;
    if entry["identity"] != identity {
        entry["identity"] = identity.into();
        write_private(&path, &v)?;
    }
    Ok(())
}

/// Whether an entry of `kitchen.json` starts its agents on account `id`'s token.
fn entry_on_token(entry: &Value, id: &str) -> bool {
    let argv = entry["launcher"].as_array().into_iter().flatten();
    let argv = argv.map(|a| a.as_str().unwrap_or_default().to_string());
    on_token(&argv.collect::<Vec<_>>(), id)
}

/// Whether a launcher's command line is on account `id`'s token.
pub fn on_token(argv: &[String], id: &str) -> bool {
    argv.windows(2).any(|w| w[0] == SERVICE && w[1] == id)
}

/// Whether any agent is set to start on account `id`'s token, under whatever name; yes when a file
/// that says so can't be read.
pub fn token_routed(store: &Store, root: &Path, id: &str) -> bool {
    let kitchen = read_json::<Value>(&root.join("kitchen.json"));
    let cooks = read_json::<CookAccounts>(&store.dir().join(COOK_ACCOUNTS));
    let (Ok(kitchen), Ok(cooks)) = (kitchen, cooks) else {
        return true;
    };
    let kitchen = kitchen.unwrap_or_default();
    let mut entries = kitchen["accounts"].as_object().into_iter().flatten();
    let cooks = cooks.unwrap_or_default();
    entries.any(|(_, e)| entry_on_token(e, id))
        || cooks
            .values()
            .flat_map(|c| c.values())
            .any(|a| on_token(a, id))
}

/// Set the account `id` in the global `kitchen.json`, which is private.
fn put_kitchen_account(root: &Path, id: &str, want: Value) -> io::Result<()> {
    let path = root.join("kitchen.json");
    let mut v: Value = read_json(&path)?.unwrap_or_else(|| json!({}));
    let obj = v
        .as_object_mut()
        .ok_or_else(|| bad(format!("{} isn't a JSON object", path.display())))?;
    let accounts = obj
        .entry("accounts")
        .or_insert_with(|| Value::Object(Map::new()));
    let accounts = accounts
        .as_object_mut()
        .ok_or_else(|| bad(format!("{}: accounts isn't an object", path.display())))?;
    if accounts.get(id) == Some(&want) {
        return Ok(());
    }
    accounts.insert(id.into(), want);
    write_private(&path, &v)
}

/// Write `v` to `path` as JSON readable by its owner only, from the first byte.
pub(crate) fn write_private<T: serde::Serialize>(path: &Path, v: &T) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let tmp = path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let mut bytes = serde_json::to_vec_pretty(v).map_err(io::Error::other)?;
    bytes.push(b'\n');
    let written = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(&bytes))
        .and_then(|()| std::fs::rename(&tmp, path));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// Take account `id` out of the global `kitchen.json`, if it is there.
pub fn remove_kitchen_account(root: &Path, id: &str) -> io::Result<()> {
    let _g = kitchen_json();
    let path = root.join("kitchen.json");
    let Some(mut v) = read_json::<Value>(&path)? else {
        return Ok(());
    };
    if v["accounts"]
        .as_object_mut()
        .and_then(|a| a.remove(id))
        .is_some()
    {
        write_private(&path, &v)?;
    }
    Ok(())
}

/// The saved account behind each account name in the global `kitchen.json`. Yoke names one by its
/// id; a person can give one any name there, so a name is matched by the login its launcher or Codex folder uses.
/// A name whose login Yoke hasn't saved is left out, as is every name when a file can't be read.
pub fn kitchen_accounts(store: &Store, root: &Path) -> BTreeMap<String, String> {
    let file: Value = read_json(&root.join("kitchen.json"))
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut saved = crate::accounts::saved(store).unwrap_or_default();
    saved.retain(|a| a.keychain || !a.dir.is_empty());
    let names = file["accounts"].as_object().into_iter().flatten();
    names
        .filter_map(|(name, entry)| {
            if let Some(home) = entry["codex_home"].as_str() {
                let acc = saved
                    .iter()
                    .find(|a| a.provider == "codex" && a.dir == home)?;
                return Some((name.clone(), acc.id.clone()));
            }
            let launcher = entry["launcher"].as_array()?;
            let acc = saved.iter().filter(|a| a.provider == "claude").find(|a| {
                let login = if a.keychain {
                    a.id.clone()
                } else {
                    format!("CLAUDE_CONFIG_DIR={}", a.dir)
                };
                launcher.iter().any(|arg| *arg == login)
            })?;
            Some((name.clone(), acc.id.clone()))
        })
        .collect()
}

type CookAccounts = BTreeMap<String, BTreeMap<String, Vec<String>>>;

/// The shim for an older kitchen's `bin/claude`: `cooks` maps a cook's name to the launcher
/// command line of its account.
fn shim_script(cooks: &BTreeMap<String, Vec<String>>) -> String {
    let q = |s: &str| format!("'{}'", s.replace('\'', r"'\''"));
    let mut arms = String::new();
    for (cook, argv) in cooks {
        let argv: Vec<String> = argv.iter().map(|a| q(a)).collect();
        arms.push_str(&format!(
            "  {}) set -- {} \"$real\" \"$@\"; launch=1 ;;\n",
            q(cook),
            argv.join(" ")
        ));
    }
    format!(
        r#"#!/bin/sh
{SHIM_MARK}
# through that account's launcher, and everything else through the usual claude.
real=
IFS=:
for d in $PATH; do
  [ -n "$d" ] || continue
  [ "$d/claude" -ef "$0" ] && continue
  [ -x "$d/claude" ] && real=$d/claude && break
done
unset IFS
[ -n "$real" ] || {{ echo "claude: not found on PATH" >&2; exit 127; }}
launch=
[ -n "$YOKE_ACCOUNT_LAUNCHED" ] || case "${{KITCHEN_AGENT:-}}" in
{arms}esac
[ -n "$launch" ] && exec "$@"
exec "$real" "$@"
"#
    )
}

/// Record that `cook` in the kitchen at `instance` starts through `launch` (none: its usual
/// login), and rewrite that kitchen's `bin/claude` shim to match; returns the cook's launcher
/// before, to restore it with. A `bin/claude` Yoke didn't write is never replaced. No shim is
/// written while no cook of the kitchen has an account.
pub fn set_cook_account(
    store: &Store,
    instance: &Path,
    cook: &str,
    launch: Option<&[String]>,
) -> io::Result<Option<Vec<String>>> {
    let _g = store.lock();
    let file = store.dir().join(COOK_ACCOUNTS);
    let mut all: CookAccounts = read_json(&file)?.unwrap_or_default();
    let key = instance.to_string_lossy().into_owned();
    let cooks = all.entry(key.clone()).or_default();
    let before = match launch {
        Some(argv) => cooks.insert(cook.into(), argv.to_vec()),
        None => match cooks.remove(cook) {
            None => return Ok(None),
            some => some,
        },
    };
    write_shim(instance, cooks)?;
    if cooks.is_empty() {
        all.remove(&key);
    }
    write_json(&file, &all)?;
    Ok(before)
}

/// Rewrite the kitchen at `instance`'s `bin/claude` for `cooks`, or remove it when there are none.
fn write_shim(instance: &Path, cooks: &BTreeMap<String, Vec<String>>) -> io::Result<()> {
    let shim = instance.join("bin").join("claude");
    let ours = match std::fs::read_to_string(&shim) {
        Ok(text) => text.contains(SHIM_MARK),
        Err(e) if e.kind() == io::ErrorKind::NotFound => true,
        Err(e) => return Err(e),
    };
    if !ours {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "This swarm already has its own claude command, so Yoke can't start an agent on another account in it. Update the swarm runtime and try again.",
        ));
    }
    if cooks.is_empty() {
        if shim.exists() {
            std::fs::remove_file(&shim)?;
        }
        Ok(())
    } else {
        write_exec(&shim, &shim_script(cooks))
    }
}

/// Whether any cook of an older kitchen was hired on an account through Yoke.
pub fn has_cook_accounts(store: &Store) -> bool {
    read_json::<CookAccounts>(&store.dir().join(COOK_ACCOUNTS))
        .ok()
        .flatten()
        .is_some_and(|all| !all.is_empty())
}

/// Stop routing any cook through a launcher `gone` picks, one of an account being removed: those
/// cooks run on their kitchen's usual login from their next start.
pub fn forget_launcher(store: &Store, gone: impl Fn(&[String]) -> bool) -> io::Result<()> {
    let _g = store.lock();
    let file = store.dir().join(COOK_ACCOUNTS);
    let Some(mut all) = read_json::<CookAccounts>(&file)? else {
        return Ok(());
    };
    // Every kitchen is pruned even if one's shim can't be rewritten; the first error is returned.
    let mut first = Ok(());
    for (instance, cooks) in all.iter_mut() {
        let pruned: BTreeMap<String, Vec<String>> = cooks
            .iter()
            .filter(|(_, argv)| !gone(argv))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if pruned.len() == cooks.len() {
            continue;
        }
        // A kitchen whose shim can't be rewritten keeps its record, so a later try still sees it.
        // A `bin/claude` someone else wrote is never Yoke's to change, so its record stays and
        // each removal reports it, until that file is gone.
        match write_shim(Path::new(instance), &pruned) {
            Ok(()) => *cooks = pruned,
            Err(e) => first = first.and(Err(e)),
        }
    }
    all.retain(|_, cooks| !cooks.is_empty());
    write_json(&file, &all)?;
    first
}

/// Route the cooks of older kitchens that start through `old` through `new` instead, from their
/// next start: an account whose login changed kind (a folder that took a token).
pub fn replace_launcher(store: &Store, old: &[String], new: &[String]) -> io::Result<()> {
    let _g = store.lock();
    let file = store.dir().join(COOK_ACCOUNTS);
    let Some(mut all) = read_json::<CookAccounts>(&file)? else {
        return Ok(());
    };
    let mut first = Ok(());
    for (instance, cooks) in all.iter_mut() {
        let mut next = cooks.clone();
        let mut changed = false;
        for argv in next.values_mut() {
            if argv.as_slice() == old {
                *argv = new.to_vec();
                changed = true;
            }
        }
        if !changed {
            continue;
        }
        match write_shim(Path::new(instance), &next) {
            Ok(()) => *cooks = next,
            Err(e) => first = first.and(Err(e)),
        }
    }
    write_json(&file, &all)?;
    first
}

/// Whether `kitchen hire --help` offers `--account` (kitchen's accounts, plow-pbc/kitchen#174).
pub fn hire_help_has_account(help: &str) -> bool {
    help.lines()
        .any(|l| l.trim_start().starts_with("--account"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let t = tempfile::tempdir().unwrap();
        let s = Store::new(t.path().join("yoke"));
        (t, s)
    }

    fn sh(script: &Path, args: &[&str], env: &[(&str, &str)]) -> (i32, String, String) {
        let out = Command::new(script)
            .args(args)
            .env_clear()
            .envs(env.iter().copied())
            .output()
            .unwrap();
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).into(),
            String::from_utf8_lossy(&out.stderr).into(),
        )
    }

    #[test]
    fn tests_never_reach_the_kitchen_of_the_mac_running_them() {
        let root = kitchen_root();
        assert!(root.starts_with(std::env::temp_dir()), "{}", root.display());
        let name = root
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        assert!(name.starts_with("yoke-test-kitchen-"), "{name}");
        assert_ne!(root, home().join(".kitchen"));
        if let Some(live) = std::env::var_os("KITCHEN_HOME").filter(|v| !v.is_empty()) {
            assert_ne!(root, PathBuf::from(live));
        }
    }

    #[test]
    fn a_tokens_date_is_the_keychain_items_modification_date() {
        let listing = concat!(
            "keychain: \"/Users/me/Library/Keychains/login.keychain-db\"\n",
            "attributes:\n",
            "    \"acct\"<blob>=\"01abc\"\n",
            "    \"cdat\"<timedate>=0x32303235303130313030303030305A00  \"20250101000000Z\\000\"\n",
            "    \"mdat\"<timedate>=0x32303236313231393038343934385A00  \"20261219084948Z\\000\"\n",
        );
        // 2026-12-19 08:49:48 UTC.
        assert_eq!(keychain_mdat(listing), Some(1_797_670_188));
        assert_eq!(keychain_mdat("    \"mdat\"<timedate>=<NULL>\n"), None);
        assert_eq!(
            keychain_mdat("    \"mdat\"<timedate>=0x00  \"2026131908494Z\\000\"\n"),
            None
        );
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2000, 3, 1), 11_017);
    }

    #[test]
    fn a_token_works_until_a_year_after_it_was_filed() {
        let filed = 1_797_670_188;
        let end = token_ends(filed);
        assert_eq!(end - filed, 365 * 86400);
        assert!(live(Some(Some(filed)), end - 1));
        assert!(!live(Some(Some(filed)), end));
        assert!(
            live(Some(None), end),
            "an unreadable date isn't an ended token"
        );
        assert!(!live(None, filed));
    }

    #[test]
    fn a_folder_account_on_a_token_runs_the_launcher_in_its_folder() {
        let (t, s) = store();
        let mut acc = crate::accounts::Account {
            id: "01dir".into(),
            provider: "claude".into(),
            label: "Work".into(),
            dir: "/acc/work".into(),
            expected_email: None,
            keychain: true,
            keeps_folder: true,
            token_filed_at: None,
            keep_duplicate: false,
            trust_projects: None,
            trusted: Vec::new(),
        };
        let argv = launcher_of(&s, &acc);
        assert_eq!(
            argv,
            [
                "/usr/bin/env".to_string(),
                "CLAUDE_CONFIG_DIR=/acc/work".into(),
                launcher_path(&s).to_string_lossy().into_owned(),
                SERVICE.into(),
                "01dir".into(),
            ]
        );
        set_kitchen_account(&s, t.path(), &acc, &argv).unwrap();
        let kj: Value = read_json(&t.path().join("kitchen.json")).unwrap().unwrap();
        assert_eq!(kj["accounts"]["01dir"]["config_dir"], "/acc/work");
        assert_eq!(kitchen_accounts(&s, t.path()).len(), 0, "not saved yet");
        // An Add agent token runs on this Mac's config, as before.
        acc.keeps_folder = false;
        assert_eq!(
            launcher_of(&s, &acc),
            launcher_argv(&launcher_path(&s), "01dir")
        );
        set_kitchen_account(&s, t.path(), &acc, &launcher_of(&s, &acc)).unwrap();
        let kj: Value = read_json(&t.path().join("kitchen.json")).unwrap().unwrap();
        assert!(kj["accounts"]["01dir"].get("config_dir").is_none());
    }

    #[test]
    fn the_keychain_line_carries_a_clean_label_and_refuses_anything_but_a_token() {
        let line = add_line(
            "01abc",
            "a\"b\\c@example.com\n",
            "sk-ant-oat01-AbC_d-123456789012",
        )
        .unwrap();
        assert_eq!(
            line,
            "add-generic-password -U -s is.yoke.app.claude-account -a 01abc -l \"Yoke Claude account: abc@example.com\" -T /usr/bin/security -w sk-ant-oat01-AbC_d-123456789012\n"
        );
        for t in [
            "short",
            "sk-ant-oat01-has space 123456789",
            "sk-ant-oat01-semi;colon-12345678",
        ] {
            assert!(add_line("01abc", "x", t).is_err(), "{t}");
        }
        assert!(add_line("01 abc", "x", "sk-ant-oat01-AbC_d-123456789012").is_err());
    }

    #[test]
    fn kitchen_json_gains_the_account_keeps_the_rest_and_stays_private() {
        let (t, s) = store();
        let path = t.path().join("kitchen.json");
        std::fs::write(
            &path,
            r#"{"cooks":{"codex":{"env":{"A":"1"}}},"accounts":{"other":{"launcher":["/x"]}}}"#,
        )
        .unwrap();
        let argv = launcher_argv(Path::new("/Y/bin/yoke-claude-account"), "01abc");
        let acc = serde_json::from_value(json!({
            "id": "01abc", "provider": "claude", "label": "Work", "dir": "", "keychain": true
        }))
        .unwrap();
        set_kitchen_account(&s, t.path(), &acc, &argv).unwrap();
        let v: Value = read_json(&path).unwrap().unwrap();
        assert_eq!(v["cooks"]["codex"]["env"]["A"], "1");
        assert_eq!(v["accounts"]["other"]["launcher"][0], "/x");
        assert_eq!(
            v["accounts"]["01abc"]["launcher"],
            json!(["/Y/bin/yoke-claude-account", SERVICE, "01abc"])
        );
        assert!(v["accounts"]["01abc"].get("config_dir").is_none());
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        remove_kitchen_account(t.path(), "01abc").unwrap();
        let v: Value = read_json(&path).unwrap().unwrap();
        assert!(v["accounts"].get("01abc").is_none());
        assert_eq!(v["accounts"]["other"]["launcher"][0], "/x");
    }

    #[test]
    fn a_name_in_kitchen_json_leads_to_the_saved_account_its_launcher_signs_in_as() {
        let (t, s) = store();
        let saved = json!({ "accounts": [
            { "id": "01dir", "provider": "claude", "label": "Work", "dir": "/acc/01dir" },
            { "id": "01key", "provider": "claude", "label": "Home", "dir": "", "keychain": true },
            { "id": "01cdx", "provider": "codex", "label": "Codex", "dir": "/acc/01cdx" },
        ]});
        write_json(&s.dir().join("accounts.json"), &saved).unwrap();
        let env =
            |dir: &str| json!({ "launcher": ["/usr/bin/env", format!("CLAUDE_CONFIG_DIR={dir}")] });
        let file = json!({ "accounts": {
            "work": env("/acc/01dir"),
            "01dir": env("/acc/01dir"),
            "01key": { "launcher": launcher_argv(Path::new("/Y/bin/yoke-claude-account"), "01key") },
            "someone-elses": env("/acc/elsewhere"),
            "usual": env(""),
            "codex": env("/acc/01cdx"),
            "mine": { "codex_home": "/acc/01cdx" },
            "their-codex": { "codex_home": "/acc/01dir" },
            "odd": { "launcher": "claude" },
        }});
        std::fs::write(t.path().join("kitchen.json"), file.to_string()).unwrap();
        let want = [
            ("01dir", "01dir"),
            ("01key", "01key"),
            ("mine", "01cdx"),
            ("work", "01dir"),
        ];
        assert_eq!(
            kitchen_accounts(&s, t.path()),
            want.map(|(name, id)| (name.to_string(), id.to_string()))
                .into()
        );
        std::fs::write(t.path().join("kitchen.json"), "{ not json").unwrap();
        assert!(kitchen_accounts(&s, t.path()).is_empty());
    }

    /// A stand-in Codex daemon listens in each kind of folder, as laid out in a real home.
    #[test]
    fn a_codex_daemon_can_listen_in_a_new_login_folder_but_not_in_the_app_data_folder() {
        use std::os::unix::net::UnixListener;
        let home = tempfile::tempdir_in("/tmp").unwrap();
        let data = Store::new(home.path().join("Library/Application Support/is.yoke.app"));
        let old = data.dir().join("accounts").join(crate::store::new_id());
        let new = crate::accounts::new_codex_dir_in(&home.path().join(".yoke/codex")).unwrap();
        for (dir, listens) in [(old, false), (new.clone(), true)] {
            let control = dir.join("app-server-control");
            std::fs::create_dir_all(&control).unwrap();
            let real = std::fs::canonicalize(&control).unwrap();
            let daemon = UnixListener::bind(real.join("app-server-control.sock"));
            assert_eq!(daemon.is_ok(), listens, "{}", dir.display());
            let usable = codex_login_usable(dir.parent().unwrap(), &dir);
            assert_eq!(usable, listens, "{}", dir.display());
        }
        // A short link to a long folder is as long as the folder.
        let link = home.path().join("short");
        std::os::unix::fs::symlink(data.dir(), &link).unwrap();
        let accounts = link.join("accounts");
        let through = std::fs::read_dir(&accounts).unwrap().next();
        let through = through.unwrap().unwrap().path();
        assert!(!codex_login_usable(&accounts, &through));
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&new), mode(new.parent().unwrap())), (0o700, 0o700));
    }

    /// Every folder here is short enough for a socket, so only where it is can refuse it.
    #[test]
    fn a_codex_login_is_registered_only_from_inside_yokes_folder_of_them() {
        let home = tempfile::tempdir_in("/tmp").unwrap();
        let logins = home.path().join("codex");
        let outside = home.path().join("codex-other");
        for dir in [&logins.join("mine"), &outside] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::os::unix::fs::symlink(&outside, logins.join("link")).unwrap();
        let root = home.path().join("kroot");
        let register = |dir: PathBuf| {
            let acc = json!({ "id": "01cdx", "provider": "codex", "label": "Second", "dir": dir });
            set_kitchen_codex(&root, &logins, &serde_json::from_value(acc).unwrap())
        };
        for dir in [
            outside.clone(),
            logins.join("link"),
            logins.join("../codex-other"),
            logins.join("mine/../../codex-other"),
            logins.clone(),
            logins.join("gone"),
        ] {
            assert!(!codex_login_usable(&logins, &dir), "{}", dir.display());
            assert!(register(dir).is_err() && !root.join("kitchen.json").exists());
        }
        assert!(codex_login_usable(&logins, &logins.join("mine")));
        register(logins.join("mine")).unwrap();
        let v: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
        assert_eq!(
            v["accounts"]["01cdx"]["codex_home"],
            json!(logins.join("mine"))
        );
    }

    #[test]
    fn only_a_supervisor_that_saves_codex_accounts_runs_them() {
        let t = tempfile::tempdir().unwrap();
        let runs = |state: Option<&str>| {
            let dir = t.path().join("kitchens/i1");
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            if let Some(s) = state {
                std::fs::write(dir.join("state.json"), s).unwrap();
            }
            supervisor_runs_codex_accounts(t.path(), "i1")
        };
        assert!(runs(Some(r#"{"version":11}"#)) && runs(Some(r#"{"version":12}"#)));
        for old in [None, Some(r#"{"version":10}"#), Some("{}"), Some("{ cut")] {
            assert!(!runs(old), "{old:?}");
        }
    }

    #[test]
    fn kitchen_hire_help_with_and_without_accounts() {
        assert!(hire_help_has_account(
            "Options:\n      --account <ACCOUNT>  Run under a kitchen.json account\n"
        ));
        assert!(!hire_help_has_account(
            "Options:\n      --backend <BACKEND>  Agent runtime\n  The accounts live elsewhere"
        ));
    }

    /// A fake `security` can't be swapped in (the launcher calls /usr/bin/security by path), so
    /// the launcher is run with a fake that the test copies in place of that path.
    fn launcher_with_fake_security(dir: &Path, token: Option<&str>) -> PathBuf {
        let fake = dir.join("security");
        let body = match token {
            Some(t) => format!("#!/bin/sh\nprintf '%s\\n' '{t}'\n"),
            None => "#!/bin/sh\nexit 44\n".into(),
        };
        write_exec(&fake, &body).unwrap();
        let script = LAUNCHER_SCRIPT.replace("/usr/bin/security", &fake.to_string_lossy());
        let path = dir.join(LAUNCHER);
        write_exec(&path, &script).unwrap();
        path
    }

    #[test]
    fn the_launcher_execs_claudes_command_line_with_the_token_and_without_remote_control() {
        let t = tempfile::tempdir().unwrap();
        let launcher =
            launcher_with_fake_security(t.path(), Some("sk-ant-oat01-tok_en-123456789012"));
        let fake_claude = t.path().join("claude");
        write_exec(
            &fake_claude,
            "#!/bin/sh\nprintf 'tok=%s key=%s\\n' \"$CLAUDE_CODE_OAUTH_TOKEN\" \"${ANTHROPIC_API_KEY-unset}\"\nfor a; do printf '[%s]\\n' \"$a\"; done\n",
        )
        .unwrap();
        let (code, out, _) = sh(
            &launcher,
            &[
                SERVICE,
                "01abc",
                &fake_claude.to_string_lossy(),
                "--name",
                "a b",
                "--remote-control=k/a",
                "--resume",
                "x",
            ],
            &[("PATH", "/usr/bin:/bin"), ("ANTHROPIC_API_KEY", "sk-api")],
        );
        assert_eq!(code, 0);
        assert_eq!(
            out,
            "tok=sk-ant-oat01-tok_en-123456789012 key=unset\n[--name]\n[a b]\n[--resume]\n[x]\n"
        );
    }

    #[test]
    fn the_launcher_stops_without_a_token_instead_of_using_another_login() {
        let t = tempfile::tempdir().unwrap();
        let launcher = launcher_with_fake_security(t.path(), None);
        let (code, out, err) = sh(
            &launcher,
            &[SERVICE, "01abc", "/bin/echo", "ran"],
            &[("PATH", "/usr/bin:/bin")],
        );
        assert_eq!((code, out.as_str()), (78, ""));
        assert!(err.contains("Sign in to it again"), "{err}");
    }

    #[test]
    fn the_shim_sends_only_mapped_cooks_through_the_launcher() {
        let (t, s) = store();
        let instance = t.path().join("kitchens/abc");
        let real = t.path().join("realbin");
        write_exec(
            &real.join("claude"),
            "#!/bin/sh\necho \"real $KITCHEN_AGENT $*\"\n",
        )
        .unwrap();
        let launcher = t.path().join("launch");
        write_exec(&launcher, "#!/bin/sh\necho \"launch $*\"\n").unwrap();
        let argv = |id: &str| launcher_argv(&launcher, id);
        set_cook_account(&s, &instance, "eng-1", Some(&argv("01abc"))).unwrap();
        set_cook_account(&s, &instance, "it's", Some(&argv("01def"))).unwrap();
        let shim = instance.join("bin/claude");
        let path = format!(
            "{}:{}:/usr/bin:/bin",
            instance.join("bin").display(),
            real.display()
        );
        let run = |agent: &str, extra: &[(&str, &str)]| {
            let mut env = vec![("PATH", path.as_str()), ("KITCHEN_AGENT", agent)];
            env.extend_from_slice(extra);
            sh(&shim, &["--name", "x"], &env).1
        };
        let real_claude = real.join("claude");
        assert_eq!(
            run("eng-1", &[]),
            format!(
                "launch {SERVICE} 01abc {} --name x\n",
                real_claude.display()
            )
        );
        assert_eq!(
            run("it's", &[]),
            format!(
                "launch {SERVICE} 01def {} --name x\n",
                real_claude.display()
            )
        );
        assert_eq!(run("eng-2", &[]), "real eng-2 --name x\n");
        // Already launched on its account (kitchen's own --account): no second launch.
        assert_eq!(
            run("eng-1", &[("YOKE_ACCOUNT_LAUNCHED", "1")]),
            "real eng-1 --name x\n"
        );

        // Hired again without an account: back to the usual login; the last one removes the shim.
        set_cook_account(&s, &instance, "eng-1", None).unwrap();
        assert_eq!(run("eng-1", &[]), "real eng-1 --name x\n");
        set_cook_account(&s, &instance, "it's", None).unwrap();
        assert!(!shim.exists());
    }

    #[test]
    fn removing_an_account_stops_routing_its_cooks() {
        let (t, s) = store();
        let instance = t.path().join("kitchens/abc");
        let a = launcher_argv(Path::new("/l"), "01a");
        let b = launcher_argv(Path::new("/l"), "01b");
        set_cook_account(&s, &instance, "eng-1", Some(&a)).unwrap();
        set_cook_account(&s, &instance, "eng-2", Some(&b)).unwrap();
        assert!(has_cook_accounts(&s));
        forget_launcher(&s, |argv| argv == a).unwrap();
        let text = std::fs::read_to_string(instance.join("bin/claude")).unwrap();
        assert!(
            !text.contains("'eng-1'") && text.contains("'eng-2'"),
            "{text}"
        );
        forget_launcher(&s, |argv| argv == b).unwrap();
        assert!(!instance.join("bin/claude").exists());
        assert!(!has_cook_accounts(&s));
    }

    #[test]
    fn one_kitchen_that_cant_be_rewritten_doesnt_stop_the_rest() {
        let (t, s) = store();
        let a = launcher_argv(Path::new("/l"), "01a");
        let (one, two) = (t.path().join("kitchens/one"), t.path().join("kitchens/two"));
        set_cook_account(&s, &one, "eng-1", Some(&a)).unwrap();
        set_cook_account(&s, &two, "eng-1", Some(&a)).unwrap();
        // Someone replaced the first kitchen's claude in the meantime.
        std::fs::write(one.join("bin/claude"), "#!/bin/sh\necho theirs\n").unwrap();
        assert!(forget_launcher(&s, |argv| argv == a).is_err());
        assert!(!two.join("bin/claude").exists());
        // The kitchen that couldn't be rewritten is still on record for a later try.
        let all: CookAccounts = read_json(&s.dir().join(COOK_ACCOUNTS)).unwrap().unwrap();
        assert_eq!(
            all.keys().collect::<Vec<_>>(),
            [&one.to_string_lossy().into_owned()]
        );
    }

    #[test]
    fn a_claude_command_yoke_did_not_write_is_left_alone() {
        let (t, s) = store();
        let instance = t.path().join("kitchens/abc");
        write_exec(&instance.join("bin/claude"), "#!/bin/sh\necho theirs\n").unwrap();
        let e = set_cook_account(&s, &instance, "eng-1", Some(&["/l".to_string()])).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::AlreadyExists);
        // A cook that was never on an account has nothing to undo there.
        set_cook_account(&s, &instance, "eng-9", None).unwrap();
        assert_eq!(
            std::fs::read_to_string(instance.join("bin/claude")).unwrap(),
            "#!/bin/sh\necho theirs\n"
        );
    }
}
