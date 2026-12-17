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

use crate::store::{home, read_json, write_json, Store};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::{self, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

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
  echo "Yoke: this agent's Claude account ($id) has no token in the Keychain. Sign in to it again from Add agents in Yoke." >&2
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
    Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", SERVICE, "-a", id])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Delete the account's token; one that isn't there is fine.
pub fn delete_token(id: &str) {
    let _ = Command::new("/usr/bin/security")
        .args(["delete-generic-password", "-s", SERVICE, "-a", id])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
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
/// an account that is a folder the CLI logged in once.
pub fn launcher_for(store: &Store, acc: &crate::accounts::Account) -> io::Result<Vec<String>> {
    if acc.keychain {
        install_launcher(store)?;
    }
    Ok(launcher_of(store, acc))
}

/// [`launcher_for`]'s command line, without installing anything.
pub fn launcher_of(store: &Store, acc: &crate::accounts::Account) -> Vec<String> {
    if acc.keychain {
        return launcher_argv(&launcher_path(store), &acc.id);
    }
    vec![
        "/usr/bin/env".into(),
        "YOKE_ACCOUNT_LAUNCHED=1".into(),
        format!("CLAUDE_CONFIG_DIR={}", acc.dir),
    ]
}

/// Kitchen's root folder on this Mac: `$KITCHEN_HOME`, else `~/.kitchen`.
pub fn kitchen_root() -> PathBuf {
    std::env::var_os("KITCHEN_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home().join(".kitchen"))
}

/// Register the launcher and the folder containing its conversation files, if it overrides
/// Kitchen's default. The global `kitchen.json` is private.
pub fn set_kitchen_account(
    root: &Path,
    acc: &crate::accounts::Account,
    launcher: &[String],
) -> io::Result<()> {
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
    let mut want = json!({ "launcher": launcher });
    if !acc.keychain {
        want["config_dir"] = json!(acc.dir);
    }
    if accounts.get(&acc.id) == Some(&want) {
        return Ok(());
    }
    accounts.insert(acc.id.clone(), want);
    write_private(&path, &v)
}

/// Write `v` to `path` as JSON readable by its owner only, from the first byte.
fn write_private(path: &Path, v: &Value) -> io::Result<()> {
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
/// id; a person can give one any name there, so a name is matched by the login its launcher uses.
/// A name whose login Yoke hasn't saved is left out, as is every name when a file can't be read.
pub fn kitchen_accounts(store: &Store, root: &Path) -> BTreeMap<String, String> {
    let file: Value = read_json(&root.join("kitchen.json"))
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut saved = crate::accounts::saved(store).unwrap_or_default();
    saved.retain(|a| a.provider == "claude" && (a.keychain || !a.dir.is_empty()));
    let names = file["accounts"].as_object().into_iter().flatten();
    names
        .filter_map(|(name, entry)| {
            let launcher = entry["launcher"].as_array()?;
            let acc = saved.iter().find(|a| {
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

/// Stop routing any cook through `launch`, the launcher of an account being removed: those
/// cooks run on their kitchen's usual login from their next start.
pub fn forget_launcher(store: &Store, launch: &[String]) -> io::Result<()> {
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
            .filter(|(_, argv)| argv.as_slice() != launch)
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
        let t = tempfile::tempdir().unwrap();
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
        set_kitchen_account(t.path(), &acc, &argv).unwrap();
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
            "odd": { "launcher": "claude" },
        }});
        std::fs::write(t.path().join("kitchen.json"), file.to_string()).unwrap();
        let want = [("01dir", "01dir"), ("01key", "01key"), ("work", "01dir")];
        assert_eq!(
            kitchen_accounts(&s, t.path()),
            want.map(|(name, id)| (name.to_string(), id.to_string()))
                .into()
        );
        std::fs::write(t.path().join("kitchen.json"), "{ not json").unwrap();
        assert!(kitchen_accounts(&s, t.path()).is_empty());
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
        forget_launcher(&s, &a).unwrap();
        let text = std::fs::read_to_string(instance.join("bin/claude")).unwrap();
        assert!(
            !text.contains("'eng-1'") && text.contains("'eng-2'"),
            "{text}"
        );
        forget_launcher(&s, &b).unwrap();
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
        assert!(forget_launcher(&s, &a).is_err());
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
