//! Signing in to a Claude or Codex subscription from Add agent, with no Terminal: Yoke runs the
//! vendor CLI's own sign-in under a pseudo-terminal and shows its link.
//!
//! - Claude: `claude setup-token` in a fresh `CLAUDE_CONFIG_DIR`. `BROWSER` (and `open` on PATH)
//!   point at a stub that writes the sign-in link to a file instead of opening it, so the person
//!   chooses the browser, and the profile, that holds the account. The link's callback is on
//!   localhost, so any browser on this Mac completes it; a page that shows a code instead takes
//!   the code pasted back. The one-year token the CLI prints goes straight into the Keychain
//!   ([`crate::account_launch`]); Yoke keeps only the account's id, label and folder.
//! - Codex: `codex login --device-auth` in a fresh `CODEX_HOME`: a link and a one-time code.
//!
//! Settings → Accounts runs the same Claude sign-in for an account already saved ([`start`]'s
//! `account`): its token goes into the Keychain under that account, which then runs its agents
//! on it, and the sign-in's own folder is deleted.
//!
//! One sign-in at a time. A sign-in left open for [`LIMIT`] is stopped.

use crate::account_launch;
use crate::accounts::{self, Account};
use crate::store::{new_id, Store};
use serde::Serialize;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::FromRawFd;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const LIMIT: Duration = Duration::from_secs(15 * 60);
/// The file the browser stub writes the sign-in link to, in the account's folder.
const URL_FILE: &str = "yoke-signin-url";
const BIN: &str = "yoke-signin-bin";
const STUB: &str = "#!/bin/sh\nprintf '%s\\n' \"$1\" > \"$YOKE_SIGNIN_URL_FILE\"\n";

/// What Add agent shows for the sign-in in progress.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Signin {
    /// No sign-in running.
    Idle,
    /// The CLI is starting.
    Starting {
        provider: String,
    },
    /// Waiting for the person in the browser: open `url`; Codex also shows `code` to enter.
    Open {
        provider: String,
        url: String,
        code: Option<String>,
    },
    /// Signed in, but the account's email wasn't readable: the person names the account.
    NeedsName {
        provider: String,
    },
    /// Saved: hire on `account`.
    Saved {
        account: Account,
        /// The email the sign-in was made as, when Yoke could read it.
        #[serde(skip_serializing_if = "Option::is_none")]
        signed_in_as: Option<String>,
    },
    Failed {
        provider: String,
        message: String,
    },
}

struct Session {
    provider: String,
    id: String,
    dir: PathBuf,
    child: Child,
    master: File,
    out: Arc<Mutex<Vec<u8>>>,
    started: Instant,
    /// A Claude token waiting for the person to name the account; held in memory only.
    token: Option<String>,
    /// Signed in (Codex) and waiting for a name.
    named: bool,
    /// The saved account this sign-in files a token for, instead of saving a new one.
    target: Option<Account>,
    end: Option<Signin>,
}

impl Drop for Session {
    fn drop(&mut self) {
        stop_child(&mut self.child);
        if let Some(t) = self.token.as_mut() {
            wipe(t);
        }
    }
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);

fn lock() -> std::sync::MutexGuard<'static, Option<Session>> {
    SESSION.lock().unwrap_or_else(|e| e.into_inner())
}

/// Start `program args` with a new pseudo-terminal as its controlling terminal and stdio.
pub(crate) fn spawn_pty(
    program: &str,
    args: &[&str],
    env: &[(String, String)],
    cwd: &Path,
) -> io::Result<(Child, File)> {
    let (mut m, mut s) = (0, 0);
    let mut ws = libc::winsize {
        ws_row: 50,
        ws_col: 400,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: openpty writes two fds into the given ints; the null name and termios are allowed.
    if unsafe {
        libc::openpty(
            &mut m,
            &mut s,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            // macOS takes `*mut winsize` and Linux `*const`: a raw `*mut` suits both.
            &mut ws as *mut libc::winsize,
        )
    } != 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: both fds were just opened by openpty and are owned here alone.
    let (master, slave) = unsafe { (File::from_raw_fd(m), File::from_raw_fd(s)) };
    // SAFETY: plain fcntl on an fd we own; the child must not inherit the master.
    unsafe { libc::fcntl(m, libc::F_SETFD, libc::FD_CLOEXEC) };
    let mut cmd = Command::new(program);
    cmd.args(args)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .current_dir(cwd)
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = cmd.spawn()?;
    // `cmd` (and with it the parent's copies of the terminal side) is dropped here, so reads on
    // the master end once the child exits.
    Ok((child, master))
}

/// Terminal output as text: escape sequences dropped, cursor-forward moves turned into spaces.
pub fn screen_text(raw: &[u8]) -> String {
    let s = String::from_utf8_lossy(raw);
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\x1b' {
            if c != '\r' {
                out.push(c);
            }
            continue;
        }
        match it.next() {
            Some('[') => {
                let mut params = String::new();
                for d in it.by_ref() {
                    if ('@'..='~').contains(&d) {
                        if d == 'C' {
                            let n = params.parse::<usize>().unwrap_or(1).min(400);
                            out.extend(std::iter::repeat_n(' ', n));
                        }
                        break;
                    }
                    params.push(d);
                }
            }
            Some(']') => {
                // OSC: up to BEL or ESC \.
                while let Some(d) = it.next() {
                    if d == '\x07' || (d == '\x1b' && it.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            Some('(' | ')') => {
                it.next();
            }
            _ => {}
        }
    }
    out
}

fn url_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || "-._~:/?#[]@!$&'()*+,;=%".contains(c)
}

/// The first `https://` link in `text` that starts with `prefix`.
fn find_url(text: &str, prefix: &str) -> Option<String> {
    let i = text.find(prefix)?;
    let url: String = text[i..].chars().take_while(|c| url_char(*c)).collect();
    (url.len() > prefix.len()).then_some(url)
}

/// The token `claude setup-token` printed, once it is whole: the `sk-ant-oat…` run of token
/// characters, with line wrapping removed, up to the "Store this token" line that follows it.
/// Without that line the token may still be arriving, so nothing is taken.
pub fn claude_token(screen: &str) -> Option<String> {
    let flat: String = screen.chars().filter(|c| !c.is_whitespace()).collect();
    let start = flat.find("sk-ant-oat")?;
    let rest = &flat[start..];
    let tok = &rest[..rest.find("Storethistoken")?];
    let whole = (40..=400).contains(&tok.len())
        && tok
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    whole.then(|| tok.to_string())
}

/// Stop the CLI and anything it started: it leads its own process group (`setsid`). Once the
/// CLI has been reaped its id may belong to someone else, so the group is signalled only before.
pub(crate) fn stop_child(child: &mut Child) {
    if matches!(child.try_wait(), Ok(None)) {
        // SAFETY: the child is not yet reaped, so its id still names its own process group.
        unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
        let _ = child.kill();
    }
    let _ = child.wait();
}

/// Overwrite a token's bytes before it is dropped; volatile, so the writes aren't optimized away.
pub(crate) fn wipe(token: &mut String) {
    // SAFETY: zero bytes are valid UTF-8, and each write stays inside the string's bytes.
    unsafe {
        for b in token.as_bytes_mut() {
            std::ptr::write_volatile(b, 0);
        }
    }
    token.clear();
}

/// Codex's device sign-in: its link and the one-time code to enter there.
pub fn codex_device(screen: &str) -> Option<(String, String)> {
    let url = find_url(screen, "https://auth.openai.com/")?;
    let code = screen.split_whitespace().find(|w| {
        let (a, b) = w.split_once('-').unwrap_or(("", ""));
        a.len() == 4
            && (4..=6).contains(&b.len())
            && w.chars()
                .all(|c| c == '-' || c.is_ascii_uppercase() || c.is_ascii_digit())
    })?;
    Some((url, code.to_string()))
}

/// The email the CLI recorded in the account's folder, if any (Claude's `.claude.json`).
fn folder_email(dir: &Path) -> Option<String> {
    let v: serde_json::Value = crate::store::read_json(&dir.join(".claude.json")).ok()??;
    v["oauthAccount"]["emailAddress"]
        .as_str()
        .map(str::to_string)
}

/// `program`'s full path: on `path`, else where the login shell finds it.
pub(crate) fn resolve(program: &str, path: &str) -> Option<PathBuf> {
    if let Some(p) = path
        .split(':')
        .map(|d| Path::new(d).join(program))
        .find(|p| p.is_file())
    {
        return Some(p);
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-lc", &format!("command -v {program}")])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .rev()
        .find(|l| l.starts_with('/'))
        .map(PathBuf::from)
}

/// The sign-in's environment: Yoke's own minus anything that would pick a login for the CLI,
/// with `extra` on top.
pub(crate) fn signin_env(
    base: impl Iterator<Item = (String, String)>,
    extra: Vec<(String, String)>,
) -> Vec<(String, String)> {
    const PICKS_LOGIN: &[&str] = &[
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "OPENAI_API_KEY",
        "CODEX_HOME",
        "PATH",
    ];
    let mut env: Vec<(String, String)> = base
        .filter(|(k, _)| {
            !k.starts_with("CLAUDE")
                && !k.starts_with("KITCHEN_")
                && !PICKS_LOGIN.contains(&k.as_str())
        })
        .collect();
    env.extend(extra);
    env
}

/// Begin signing in to a new `provider` account, or with `account` to a one-year token for that
/// saved Claude account, replacing any sign-in still running. `path` is the PATH Yoke gives the
/// CLIs.
pub fn start(
    store: &Store,
    provider: &str,
    path: &str,
    account: Option<&str>,
) -> io::Result<Signin> {
    if provider != "claude" && provider != "codex" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("unknown provider {provider}"),
        ));
    }
    let target = account.map(|id| accounts::find(store, id)).transpose()?;
    if let Some(t) = &target {
        if t.provider != "claude" || provider != "claude" || t.dir.is_empty() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("{} can't take a token", t.label),
            ));
        }
    }
    let (name, program) = if provider == "claude" {
        ("Claude Code", "claude")
    } else {
        ("Codex", "codex")
    };
    let exe = resolve(program, path).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::NotFound,
            format!("Yoke can't find {name} on this Mac. Install it, then try again."),
        )
    })?;
    let mut g = lock();
    if let Some(old) = g.take() {
        forget_folder(old);
    }
    let id = new_id().to_lowercase();
    let dir = accounts::new_dir(store, provider, &id)?;
    let bin = dir.join(BIN);
    std::fs::create_dir_all(&bin)?;
    for stub in ["open", "xdg-open"] {
        let p = bin.join(stub);
        std::fs::write(&p, STUB)?;
        std::fs::set_permissions(&p, std::os::unix::fs::PermissionsExt::from_mode(0o755))?;
    }
    let exe_dir = exe
        .parent()
        .map(|d| d.display().to_string())
        .unwrap_or_default();
    let dir_s = dir.to_string_lossy().into_owned();
    let mut extra = vec![
        (
            "PATH".to_string(),
            format!("{}:{exe_dir}:{path}", bin.display()),
        ),
        ("TERM".into(), "xterm-256color".into()),
        (
            "BROWSER".into(),
            bin.join("open").to_string_lossy().into_owned(),
        ),
        (
            "YOKE_SIGNIN_URL_FILE".into(),
            dir.join(URL_FILE).to_string_lossy().into_owned(),
        ),
    ];
    let args: &[&str] = if provider == "claude" {
        extra.push(("CLAUDE_CONFIG_DIR".into(), dir_s));
        &["setup-token"]
    } else {
        extra.push(("CODEX_HOME".into(), dir_s));
        &["login", "--device-auth"]
    };
    let (child, master) = match spawn_pty(
        &exe.to_string_lossy(),
        args,
        &signin_env(std::env::vars(), extra),
        &dir,
    ) {
        Ok(x) => x,
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(io::Error::new(
                e.kind(),
                format!("Yoke couldn't start {name}'s sign-in."),
            ));
        }
    };
    let (mut child, master) = (child, master);
    let mut reader = match master.try_clone() {
        Ok(r) => r,
        Err(e) => {
            stop_child(&mut child);
            let _ = std::fs::remove_dir_all(&dir);
            return Err(e);
        }
    };
    let out = Arc::new(Mutex::new(Vec::new()));
    let sink = out.clone();
    // one-shot: reads one sign-in's output until its CLI exits
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            let mut o = sink.lock().unwrap_or_else(|e| e.into_inner());
            if o.len() < 1 << 20 {
                o.extend_from_slice(&buf[..n]);
            }
        }
    });
    *g = Some(Session {
        provider: provider.into(),
        id,
        dir,
        child,
        master,
        out,
        started: Instant::now(),
        token: None,
        named: false,
        target,
        end: None,
    });
    Ok(Signin::Starting {
        provider: provider.into(),
    })
}

/// Stop a sign-in that didn't finish and delete its half-made folder.
fn forget_folder(s: Session) {
    let dir = s.dir.clone();
    // A token for a saved account leaves nothing in its own folder worth keeping.
    let saved = matches!(s.end, Some(Signin::Saved { .. })) && s.target.is_none();
    drop(s);
    if !saved {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// Where the sign-in stands now; finishes it when the CLI has signed in.
pub fn poll(store: &Store) -> io::Result<Signin> {
    let mut g = lock();
    let Some(s) = g.as_mut() else {
        return Ok(Signin::Idle);
    };
    if let Some(end) = &s.end {
        return Ok(end.clone());
    }
    let provider = s.provider.clone();
    let fail = |s: &mut Session, message: &str| {
        stop_child(&mut s.child);
        if let Some(mut t) = s.token.take() {
            wipe(&mut t);
        }
        let end = Signin::Failed {
            provider: s.provider.clone(),
            message: message.into(),
        };
        s.end = Some(end.clone());
        end
    };
    if s.started.elapsed() > LIMIT {
        return Ok(fail(
            s,
            "The sign-in timed out. Start it again when you're ready.",
        ));
    }
    if s.token.is_some() || s.named {
        return Ok(Signin::NeedsName { provider });
    }
    let mut screen = screen_text(&s.out.lock().unwrap_or_else(|e| e.into_inner()));
    let exited = s.child.try_wait()?;
    if provider == "claude" {
        if let Some(tok) = claude_token(&screen) {
            stop_child(&mut s.child);
            s.out.lock().unwrap_or_else(|e| e.into_inner()).fill(0);
            wipe(&mut screen);
            let mut tok = tok;
            if s.target.is_some() {
                let end = finish_target(store, s, &tok);
                wipe(&mut tok);
                return Ok(end);
            }
            return Ok(match folder_email(&s.dir) {
                Some(email) => {
                    let end = finish(store, s, &email, Some(&tok), Some(email.clone()));
                    wipe(&mut tok);
                    end
                }
                None => {
                    s.token = Some(tok);
                    Signin::NeedsName { provider }
                }
            });
        }
        if screen.contains("sk-ant-")
            && screen
                .split_whitespace()
                .collect::<String>()
                .contains("Storethistoken")
        {
            wipe(&mut screen);
            s.out.lock().unwrap_or_else(|e| e.into_inner()).fill(0);
            return Ok(fail(
                s,
                "Claude printed a token Yoke couldn't read. Start the sign-in again; if it happens again, update Claude Code.",
            ));
        }
        if exited.is_some() {
            return Ok(fail(s, "Claude's sign-in ended without a token. Start it again, and sign in with a Pro or Max plan."));
        }
        let url = std::fs::read_to_string(s.dir.join(URL_FILE))
            .ok()
            .map(|u| u.trim().to_string())
            .filter(|u| crate::links::is_web_url(u))
            .or_else(|| find_url(&screen, "https://claude.ai/oauth/authorize"));
        return Ok(match url {
            Some(url) => Signin::Open {
                provider,
                url,
                code: None,
            },
            None => Signin::Starting { provider },
        });
    }
    if let Some(st) = exited {
        if st.success() && s.dir.join("auth.json").exists() {
            s.named = true;
            return Ok(Signin::NeedsName { provider });
        }
        return Ok(fail(
            s,
            "Codex's sign-in ended before it finished. Start it again.",
        ));
    }
    Ok(match codex_device(&screen) {
        Some((url, code)) => Signin::Open {
            provider,
            url,
            code: Some(code),
        },
        None => Signin::Starting { provider },
    })
}

/// Save the signed-in account under `label`.
fn finish(
    store: &Store,
    s: &mut Session,
    label: &str,
    token: Option<&str>,
    email: Option<String>,
) -> Signin {
    let email_seen = email.clone();
    let saved = (|| -> io::Result<Account> {
        let dir = s.dir.to_string_lossy();
        let keychain = token.is_some();
        let add =
            || accounts::add_signed_in(store, &s.id, &s.provider, label, &dir, email, keychain);
        let Some(tok) = token else { return add() };
        let save = || account_launch::store_token(&s.id, label, tok);
        accounts::add_with_token(store, &s.id, label, save, add, |id| {
            account_launch::delete_token(id);
        })
    })();
    let end = match saved {
        Ok(account) => {
            let _ = std::fs::remove_dir_all(s.dir.join(BIN));
            let _ = std::fs::remove_file(s.dir.join(URL_FILE));
            Signin::Saved {
                account,
                signed_in_as: email_seen,
            }
        }
        Err(e) => Signin::Failed {
            provider: s.provider.clone(),
            message: e.to_string(),
        },
    };
    s.token = None;
    s.end = Some(end.clone());
    end
}

/// File the token for the saved account the sign-in was for, after checking the browser signed
/// in to the same login, and run that account's agents on it.
fn finish_target(store: &Store, s: &mut Session, token: &str) -> Signin {
    let Some(target) = s.target.clone() else {
        return Signin::Idle;
    };
    let end = file_in(
        store,
        &account_launch::kitchen_root(),
        &target,
        &s.dir,
        token,
        (
            account_launch::store_token,
            account_launch::token_filed,
            |id: &str| {
                account_launch::delete_token(id);
            },
        ),
    );
    let _ = std::fs::remove_dir_all(&s.dir);
    s.end = Some(end.clone());
    end
}

/// [`file_for`] with a Claude sign-in made in the folder `dir`, recording whose the token is. The
/// Keychain's part is passed in: save a token, when it last took one, and delete it.
fn file_in(
    store: &Store,
    kitchen_root: &Path,
    target: &Account,
    dir: &Path,
    token: &str,
    (save, filed, delete): (
        impl FnOnce(&str, &str, &str) -> io::Result<()>,
        impl Fn(&str) -> Option<Option<i64>>,
        impl FnOnce(&str),
    ),
) -> Signin {
    file_for(
        target,
        &target.provider,
        folder_email(dir),
        token,
        |id, label, token| {
            let save = || save(id, label, token);
            accounts::file_token(store, kitchen_root, id, dir, save, || filed(id))?;
            // A renewal whose switch then fails still has this token, so its date counts now.
            if let Err(e) = accounts::note_token_filed(store, id) {
                eprintln!("account sign-in: recording when a token was filed: {e}");
            }
            Ok(())
        },
        |id| accounts::use_token_in(store, id, kitchen_root),
        |id| {
            if !accounts::token_used(store, kitchen_root, id) {
                delete(id);
            }
        },
    )
}

/// File `token`, signed in as `got`, for `target` with `keep` and switch the account onto it with
/// `switch`. When either fails, `take_back` deletes the token if nothing uses it: a folder login
/// keeps running on its folder, and an account removed meanwhile leaves none. A renewal keeps the
/// new token, which works as the old one did.
fn file_for(
    target: &Account,
    provider: &str,
    got: Option<String>,
    token: &str,
    keep: impl FnOnce(&str, &str, &str) -> io::Result<()>,
    switch: impl FnOnce(&str) -> io::Result<Account>,
    take_back: impl FnOnce(&str),
) -> Signin {
    let failed = |message: String| Signin::Failed {
        provider: provider.into(),
        message,
    };
    if let Some(message) = target_mismatch(target, got.as_deref()) {
        return failed(message);
    }
    match keep(&target.id, &target.label, token).and_then(|()| switch(&target.id)) {
        Ok(account) => Signin::Saved {
            account,
            signed_in_as: got,
        },
        Err(e) => {
            take_back(&target.id);
            failed(e.to_string())
        }
    }
}

/// Why a token signed in as `got` can't be `target`'s: a different email than the one the
/// account has signed in as. An unreadable email on either side isn't held against it.
fn target_mismatch(target: &Account, got: Option<&str>) -> Option<String> {
    let want = target.expected_email.as_deref()?;
    let got = got?;
    (!want.eq_ignore_ascii_case(got)).then(|| {
        format!(
            "That sign-in was {got}, but {} is {want}. Start again and sign in as {want}.",
            target.label
        )
    })
}

/// Name the signed-in account (when its email wasn't readable) and save it.
pub fn name(store: &Store, label: &str) -> io::Result<Signin> {
    let label = label.trim();
    if label.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Name the account",
        ));
    }
    let mut g = lock();
    let s = g
        .as_mut()
        .filter(|s| s.token.is_some() || s.named)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "No signed-in account is waiting for a name",
            )
        })?;
    let mut tok = s.token.take();
    let end = finish(store, s, label, tok.as_deref(), None);
    if let Some(t) = tok.as_mut() {
        wipe(t);
    }
    Ok(end)
}

/// The code a sign-in page showed, as pasted: one line, with nothing a terminal would act on.
pub(crate) fn pasted_code(code: &str) -> io::Result<&str> {
    let code = code.trim();
    if code.is_empty() || code.len() > 512 || code.chars().any(|c| c.is_control()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Paste the whole code from the sign-in page",
        ));
    }
    Ok(code)
}

/// Send the code a sign-in page showed back to Claude's sign-in.
pub fn code(code: &str) -> io::Result<()> {
    let code = pasted_code(code)?;
    let mut g = lock();
    let s = g
        .as_mut()
        .filter(|s| s.end.is_none() && s.provider == "claude")
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "No Claude sign-in is running"))?;
    s.master.write_all(code.as_bytes())?;
    s.master.write_all(b"\r")?;
    Ok(())
}

/// Delete the tokens a quit or a crash left with no account. Holds off sign-ins meanwhile, so one
/// saving a token now isn't taken for one cut off.
pub fn drop_leftover_tokens(store: &Store, kitchen_root: &Path, delete: impl Fn(&str) -> bool) {
    let _g = lock();
    if let Err(e) = accounts::drop_leftover_tokens(store, kitchen_root, delete) {
        eprintln!("account sign-in: deleting tokens no account has: {e}");
    }
}

/// Stop a token sign-in running for saved account `id`, so it can't finish after the account
/// stopped using a token or was removed. Waits for one already saving its token.
pub fn cancel_for(id: &str) {
    let mut g = lock();
    if is_for(g.as_ref().and_then(|s| s.target.as_ref()), id) {
        if let Some(s) = g.take() {
            forget_folder(s);
        }
    }
}

/// Whether a sign-in for `target` is one for saved account `id`: a new account's isn't.
fn is_for(target: Option<&Account>, id: &str) -> bool {
    target.is_some_and(|t| t.id == id)
}

/// Stop the sign-in, if one is running, and forget what it made.
pub fn cancel() {
    if let Some(s) = lock().take() {
        forget_folder(s);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stopping_a_cli_that_already_ended_signals_nothing_and_can_repeat() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 3"])
            .spawn()
            .unwrap();
        while child.try_wait().unwrap().is_none() {
            std::thread::sleep(Duration::from_millis(10));
        }
        stop_child(&mut child);
        stop_child(&mut child);
        assert_eq!(child.wait().unwrap().code(), Some(3));
    }

    #[test]
    fn a_token_for_a_saved_account_must_be_the_same_login() {
        let acc = Account {
            id: "01w".into(),
            provider: "claude".into(),
            label: "AmForge".into(),
            dir: "/acc/w".into(),
            expected_email: Some("Am@Example.com".into()),
            keychain: false,
            keeps_folder: false,
            token_filed_at: None,
            keep_duplicate: false,
            trust_projects: None,
            trusted: Vec::new(),
        };
        assert_eq!(target_mismatch(&acc, Some("am@example.com")), None);
        assert_eq!(
            target_mismatch(&acc, Some("me@other.com")).as_deref(),
            Some("That sign-in was me@other.com, but AmForge is Am@Example.com. Start again and sign in as Am@Example.com.")
        );
        assert_eq!(target_mismatch(&acc, None), None);
        let unknown = Account {
            expected_email: None,
            ..acc
        };
        assert_eq!(target_mismatch(&unknown, Some("me@other.com")), None);
    }

    #[test]
    fn a_token_for_a_saved_account_is_filed_then_switched_and_taken_back_if_either_fails() {
        use std::cell::RefCell;
        let folder = Account {
            id: "01w".into(),
            provider: "claude".into(),
            label: "AmForge".into(),
            dir: "/acc/w".into(),
            expected_email: Some("am@example.com".into()),
            keychain: false,
            keeps_folder: false,
            token_filed_at: None,
            keep_duplicate: false,
            trust_projects: None,
            trusted: Vec::new(),
        };
        let renewing = Account {
            keychain: true,
            keeps_folder: true,
            ..folder.clone()
        };
        let tok = "fake_token_0123456789abcdef";
        let calls = RefCell::new(Vec::<String>::new());
        let run = |target: &Account, got: Option<&str>, keep_ok: bool, switch_ok: bool| {
            calls.borrow_mut().clear();
            let end = file_for(
                target,
                "claude",
                got.map(str::to_string),
                tok,
                |id, _, t| {
                    assert_eq!(t, tok);
                    calls.borrow_mut().push(format!("keep {id}"));
                    if keep_ok {
                        Ok(())
                    } else {
                        Err(io::Error::other("Keychain refused"))
                    }
                },
                |id| {
                    calls.borrow_mut().push(format!("switch {id}"));
                    if switch_ok {
                        Ok(target.clone())
                    } else {
                        Err(io::Error::other("kitchen.json is read-only"))
                    }
                },
                |id| calls.borrow_mut().push(format!("take back {id}")),
            );
            (end, calls.borrow().clone())
        };
        let (end, done) = run(&folder, Some("am@example.com"), true, true);
        assert_eq!(done, ["keep 01w", "switch 01w"]);
        assert!(
            matches!(end, Signin::Saved { signed_in_as: Some(ref e), .. } if e == "am@example.com")
        );
        // An unreadable email is saved, and says so by naming none.
        let (end, _) = run(&folder, None, true, true);
        assert!(matches!(
            end,
            Signin::Saved {
                signed_in_as: None,
                ..
            }
        ));
        // Another login: nothing filed.
        let (end, done) = run(&folder, Some("me@other.com"), true, true);
        assert!(matches!(end, Signin::Failed { .. }));
        assert!(done.is_empty());
        // The Keychain refused: nothing switched.
        let (end, done) = run(&folder, Some("am@example.com"), false, true);
        assert!(matches!(end, Signin::Failed { ref message, .. } if message == "Keychain refused"));
        assert_eq!(done, ["keep 01w", "take back 01w"]);
        let (_, done) = run(&folder, Some("am@example.com"), true, false);
        assert_eq!(done, ["keep 01w", "switch 01w", "take back 01w"]);
        let (end, done) = run(&renewing, Some("am@example.com"), true, false);
        assert_eq!(done, ["keep 01w", "switch 01w", "take back 01w"]);
        assert!(
            matches!(end, Signin::Failed { ref message, .. } if message == "kitchen.json is read-only")
        );
    }

    #[test]
    fn a_renewal_marks_the_account_before_the_keychain_and_records_who_signed_in() {
        use crate::store::{read_json, write_json};
        use serde_json::{json, Value};
        let t = tempfile::tempdir().unwrap();
        let (store, root) = (Store::new(t.path().join("yoke")), t.path().join("kroot"));
        let signs_in = |dir: &str, email: Option<&str>| {
            let dir = t.path().join(dir);
            let who = json!({ "oauthAccount": { "emailAddress": email } });
            write_json(&dir.join(".claude.json"), &who).unwrap();
            dir
        };
        let dir = signs_in("work", Some("sam@zqxv.com"));
        let email = Some("sam@zqxv.com".to_string());
        let dir = dir.to_str().unwrap();
        let acc = accounts::add_signed_in(&store, "01w", "claude", "Work", dir, email, true);
        let acc = acc.unwrap();
        let launcher = account_launch::launcher_of(&store, &acc);
        account_launch::set_kitchen_account(&store, &root, &acc, &launcher).unwrap();
        let identity = || {
            let v: Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
            v["accounts"]["01w"]["identity"].to_string()
        };
        let old = identity();
        let tok = "fake_token_0123456789abcdef";
        let renew = |email: Option<&str>| {
            let save = |id: &str, _: &str, token: &str| {
                assert_eq!((id, token), ("01w", tok));
                assert_ne!(identity(), old);
                Ok(())
            };
            let keychain = (save, |_: &str| Some(Some(1)), |_: &str| panic!("deleted"));
            file_in(&store, &root, &acc, &signs_in("new", email), tok, keychain)
        };
        assert!(matches!(renew(Some("sam@zqxv.com")), Signin::Saved { .. }));
        assert_eq!(identity(), old);
        // Another person's is refused before anything is marked or filed.
        assert!(matches!(renew(Some("kim@zqxv.com")), Signin::Failed { .. }));
        assert_eq!(identity(), old);
        assert!(matches!(renew(None), Signin::Saved { .. }));
        assert_ne!(identity(), old);
        // Nothing Yoke wrote for kitchen or its token log says who, or holds the token.
        let log = store.dir().join("account-tokens.jsonl");
        for file in [root.join("kitchen.json"), log] {
            let text = std::fs::read_to_string(file).unwrap();
            assert!(!text.contains("zqxv") && !text.contains(tok), "{text}");
        }
    }

    /// Yoke's and kitchen's folders with token account `01w`, folder login `01f` and another token
    /// account `01x`, agents hired on each, and a stand-in Keychain of the ids it holds tokens for.
    struct Rig {
        t: tempfile::TempDir,
        store: Store,
        root: PathBuf,
        keychain: Mutex<std::collections::BTreeSet<String>>,
    }

    impl Rig {
        fn new() -> Rig {
            let t = tempfile::tempdir().unwrap();
            let (store, root) = (Store::new(t.path().join("yoke")), t.path().join("kroot"));
            let keychain = Mutex::default();
            let r = Rig {
                t,
                store,
                root,
                keychain,
            };
            for (id, token) in [("01w", true), ("01f", false), ("01x", true)] {
                let dir = r.t.path().join(id);
                let (dir, s) = (dir.to_str().unwrap(), &r.store);
                let acc = accounts::add_signed_in(s, id, "claude", id, dir, None, token).unwrap();
                let argv = account_launch::launcher_of(s, &acc);
                account_launch::set_kitchen_account(s, &r.root, &acc, &argv).unwrap();
                if token {
                    r.take(id);
                }
            }
            r
        }
        fn take(&self, id: &str) {
            self.keychain.lock().unwrap().insert(id.into());
        }
        fn delete(&self, id: &str) {
            self.keychain.lock().unwrap().remove(id);
        }
        fn held(&self) -> Vec<String> {
            self.keychain.lock().unwrap().iter().cloned().collect()
        }
        fn remove(&self, id: &str) {
            let delete = |id: &str| self.delete(id);
            accounts::remove_in(&self.store, id, &self.root, delete).unwrap();
        }
        fn sign_in(&self, id: &str, save: impl FnOnce() -> io::Result<()>) -> Signin {
            let acc = accounts::saved(&self.store).unwrap();
            let Some(acc) = acc.into_iter().find(|a| a.id == id) else {
                return Signin::Failed {
                    provider: "claude".into(),
                    message: "removed".into(),
                };
            };
            let delete = |id: &str| self.delete(id);
            let keychain = (|_: &str, _: &str, _: &str| save(), |_: &str| None, delete);
            file_in(
                &self.store,
                &self.root,
                &acc,
                self.t.path(),
                "tok",
                keychain,
            )
        }
        /// Sign in to a new account, `add` finishing it once its token is saved.
        fn sign_in_new(&self, id: &str, add: impl FnOnce() -> io::Result<()>) {
            let save = || {
                self.take(id);
                Ok(())
            };
            let dir = self.t.path().join(id);
            let (dir, s) = (dir.to_str().unwrap(), &self.store);
            let add = || {
                add()?;
                accounts::add_signed_in(s, id, "claude", id, dir, None, true)
            };
            let delete = |id: &str| self.delete(id);
            let _ = accounts::add_with_token(s, id, id, save, add, delete);
        }
        fn start(&self) {
            drop_leftover_tokens(&self.store, &self.root, |id| {
                self.delete(id);
                true
            });
        }
        fn kitchen(&self) -> String {
            std::fs::read_to_string(self.root.join("kitchen.json")).unwrap()
        }
    }

    #[test]
    fn an_account_removed_at_any_step_of_its_sign_in_leaves_no_token_and_no_others_is_touched() {
        for id in ["01w", "01f"] {
            for step in ["marked", "saved", "refused", "done"] {
                let r = Rig::new();
                let end = r.sign_in(id, || {
                    if step == "marked" {
                        r.remove(id);
                        // The same person signing in to a new account meanwhile keeps that one.
                        r.sign_in_new("01new", || Ok(()));
                    }
                    r.take(id);
                    if step == "saved" || step == "refused" {
                        r.remove(id);
                        r.take(id);
                    }
                    if step == "refused" {
                        return Err(io::Error::other("Keychain refused"));
                    }
                    Ok(())
                });
                assert_eq!(matches!(end, Signin::Saved { .. }), step == "done");
                if step == "done" {
                    assert!(r.held().contains(&id.to_string()));
                    r.remove(id);
                }
                let left: &[&str] = match (id, step) {
                    ("01w", "marked") => &["01new", "01x"],
                    ("01w", _) => &["01x"],
                    (_, "marked") => &["01new", "01w", "01x"],
                    _ => &["01w", "01x"],
                };
                assert_eq!(r.held(), left, "{id} {step}");
                assert!(!r.kitchen().contains(id), "{id} {step}");
            }
        }
    }

    #[test]
    fn a_removal_during_a_renewal_has_the_logs_last_word_so_a_start_finishes_it() {
        let mut renewed_first = 0;
        for round in 0..150 {
            let r = Rig::new();
            // one-shot: one renewal, and one removal whose Keychain delete is refused
            std::thread::scope(|t| {
                t.spawn(|| {
                    r.sign_in("01w", || {
                        r.take("01w");
                        Ok(())
                    })
                });
                std::thread::sleep(Duration::from_micros(round % 50 * 300));
                accounts::remove_in(&r.store, "01w", &r.root, |_| {}).unwrap();
            });
            let log = std::fs::read_to_string(r.store.dir().join("account-tokens.jsonl")).unwrap();
            let last = log.lines().last().unwrap();
            assert!(last.contains("\"remove token\""), "{log}");
            renewed_first += usize::from(log.contains("\"renew token\""));
            r.start();
            assert_eq!(r.held(), ["01x"], "{log}");
        }
        assert!((1..150).contains(&renewed_first), "{renewed_first} of 150");
    }

    #[test]
    fn a_token_its_account_or_an_agent_still_uses_is_kept_when_a_sign_in_fails() {
        let refuse = |r: &Rig, id: &str| {
            r.take(id);
            Err(io::Error::other("Keychain refused"))
        };
        let r = Rig::new();
        r.sign_in("01w", || refuse(&r, "01w"));
        assert_eq!(r.held(), ["01w", "01x"]);
        r.sign_in("01f", || refuse(&r, "01f"));
        assert_eq!(r.held(), ["01w", "01x"]);
        // A removal cut off, with an agent on the token under a person's own name for it.
        let own = r.kitchen().replace("\"01w\": {", "\"mine\": {");
        std::fs::write(r.root.join("kitchen.json"), own).unwrap();
        accounts::remove_in(&r.store, "01w", &r.root, |_| {}).unwrap();
        r.start();
        assert_eq!(r.held(), ["01w", "01x"]);
        // Once no agent is set to run on it, the next start deletes it.
        let none = r.kitchen().replace(account_launch::SERVICE, "other");
        std::fs::write(r.root.join("kitchen.json"), none).unwrap();
        r.start();
        assert_eq!(r.held(), ["01x"]);
    }

    #[test]
    fn a_start_deletes_only_tokens_a_cut_off_step_left_with_no_account() {
        use std::panic::{catch_unwind, AssertUnwindSafe};
        let cut = |f: &dyn Fn()| assert!(catch_unwind(AssertUnwindSafe(f)).is_err());
        let r = Rig::new();
        cut(&|| r.sign_in_new("01new", || panic!("killed")));
        cut(&|| {
            r.sign_in("01f", || {
                r.take("01f");
                panic!("killed")
            });
        });
        cut(&|| {
            r.sign_in("01w", || panic!("killed"));
        });
        assert_eq!(r.held(), ["01f", "01new", "01w", "01x"]);
        // A Keychain that won't delete now is asked again at the next start.
        drop_leftover_tokens(&r.store, &r.root, |_| false);
        r.start();
        assert_eq!(r.held(), ["01w", "01x"]);
        drop_leftover_tokens(&r.store, &r.root, |id| panic!("{id} deleted again"));

        // Cut off once the account is gone, before or after its agents' routes are.
        for routes_left in [true, false] {
            let r = Rig::new();
            let kitchen = r.kitchen();
            cut(&|| {
                accounts::remove_in(&r.store, "01w", &r.root, |_| panic!("killed")).unwrap();
            });
            if routes_left {
                std::fs::write(r.root.join("kitchen.json"), &kitchen).unwrap();
            }
            assert_eq!(r.held(), ["01w", "01x"]);
            r.start();
            assert_eq!(r.held(), ["01x"]);
            assert!(!r.kitchen().contains("01w"));
        }
    }

    #[test]
    fn a_start_keeps_the_token_of_every_account_nobody_removed_when_the_accounts_file_is_lost() {
        use std::os::unix::fs::PermissionsExt;
        // What happened before the file was lost, and the log line a cut-off left out.
        for (step, unlogged) in [
            ("signed in", None),
            ("signed in", Some("token in use")),
            ("renewal cut off", Some("\"renew token\"")),
            ("removal not saved", None),
            ("removal not saved", Some("remove token failed")),
        ] {
            for lost in ["missing", "made anew", "older copy"] {
                let r = Rig::new();
                let (dir, file) = (r.store.dir(), r.store.dir().join("accounts.json"));
                let older = std::fs::read(&file).unwrap();
                // `01w` and `01f` have agents set to run on them; `01new` has none.
                for id in ["01w", "01f"] {
                    r.take(id);
                    r.sign_in(id, || Ok(()));
                }
                r.sign_in_new("01new", || Ok(()));
                if step == "renewal cut off" {
                    r.sign_in("01new", || Ok(()));
                }
                if step == "removal not saved" {
                    let mode = |m| std::fs::set_permissions(dir, PermissionsExt::from_mode(m));
                    mode(0o500).unwrap();
                    let remove = |id| accounts::remove_in(&r.store, id, &r.root, |_| {});
                    let ends = ["01w", "01new"].map(remove);
                    mode(0o700).unwrap();
                    assert!(ends.iter().all(|e| e.is_err()));
                }
                if let Some(line) = unlogged {
                    let log = dir.join("account-tokens.jsonl");
                    let text = std::fs::read_to_string(&log).unwrap();
                    let left: Vec<&str> = text.lines().filter(|l| !l.contains(line)).collect();
                    assert!(left.len() < text.lines().count(), "{text}");
                    std::fs::write(&log, left.join("\n") + "\n").unwrap();
                    if step != "renewal cut off" {
                        r.start();
                    }
                }
                std::fs::remove_file(&file).unwrap();
                if lost == "made anew" {
                    accounts::list_with(&r.store, &[], |_| None, 0, r.t.path()).unwrap();
                } else if lost == "older copy" {
                    std::fs::write(&file, &older).unwrap();
                }
                r.start();
                let kept = ["01f", "01new", "01w", "01x"];
                assert_eq!(r.held(), kept, "{step}, {unlogged:?}, {lost}");
                assert!(r.kitchen().contains("\"01w\": {"), "{step}, {lost}");
            }
        }
    }

    /// Held by each test that puts a sign-in in [`SESSION`].
    static ONE_SIGN_IN: Mutex<()> = Mutex::new(());

    #[test]
    fn a_removal_and_a_start_wait_for_a_sign_in_that_is_saving_its_token() {
        let _one = ONE_SIGN_IN.lock().unwrap_or_else(|e| e.into_inner());
        let r = Rig::new();
        let env = [("PATH".to_string(), "/usr/bin:/bin".to_string())];
        let (child, master) = spawn_pty("/bin/sleep", &["60"], &env, r.t.path()).unwrap();
        let mut g = lock();
        *g = Some(Session {
            provider: "claude".into(),
            id: "01s".into(),
            dir: r.t.path().join("01s"),
            child,
            master,
            out: Arc::default(),
            started: Instant::now(),
            token: None,
            named: false,
            target: accounts::find(&r.store, "01w").ok(),
            end: None,
        });
        // one-shot: a removal and a start of Yoke, over once the sign-in lets go
        std::thread::scope(|t| {
            r.sign_in_new("01new", || {
                t.spawn(|| r.remove("01w"));
                t.spawn(|| r.start());
                let begun = Instant::now();
                while accounts::find(&r.store, "01w").is_ok() {
                    assert!(begun.elapsed() < Duration::from_secs(10));
                    std::thread::sleep(Duration::from_millis(5));
                }
                std::thread::sleep(Duration::from_millis(200));
                assert_eq!(r.held(), ["01new", "01w", "01x"]);
                Ok(())
            });
            drop(g);
        });
        assert_eq!(r.held(), ["01new", "01x"]);
        assert!(lock().is_none(), "the removed account's sign-in goes on");
    }

    #[test]
    fn stopping_a_token_cancels_only_a_sign_in_for_that_account() {
        let acc = |id: &str| Account {
            id: id.into(),
            provider: "claude".into(),
            label: id.into(),
            dir: format!("/acc/{id}"),
            expected_email: None,
            keychain: true,
            keeps_folder: true,
            token_filed_at: None,
            keep_duplicate: false,
            trust_projects: None,
            trusted: Vec::new(),
        };
        assert!(is_for(Some(&acc("01w")), "01w"));
        assert!(!is_for(Some(&acc("01x")), "01w"));
        // Signing in to a new account is never one for a saved account.
        assert!(!is_for(None, "01w"));
    }

    #[test]
    fn only_a_saved_claude_folder_account_takes_a_token() {
        let t = tempfile::tempdir().unwrap();
        let store = Store::new(t.path().join("yoke"));
        let path = std::env::var("PATH").unwrap_or_default();
        for (id, provider) in [
            ("claude-default", "claude"),
            ("codex-default", "claude"),
            ("codex-default", "codex"),
        ] {
            let e = start(&store, provider, &path, Some(id)).unwrap_err();
            assert_eq!(e.kind(), io::ErrorKind::InvalidInput, "{id}");
        }
        assert_eq!(
            start(&store, "claude", &path, Some("nope"))
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn screen_text_drops_escapes_and_keeps_spacing() {
        let raw = b"\x1b[?25l\x1b[1mThis\x1b[1Cwill\x1b[2Cguide\x1b[0m\r\n\x1b]0;title\x07https://x\x1b(B";
        assert_eq!(screen_text(raw), "This will  guide\nhttps://x");
    }

    /// Shaped like `claude setup-token`'s last screen (2.1.346), with a fake token.
    const DONE: &str = "\u{2713} Long-lived authentication token created successfully!\n\nYour OAuth token (valid for 1 year):\n\nsk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMn\nOpQrSt-uvw\n\nStore this token securely. You won't be able to see it again.\n\nUse this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>\n";

    #[test]
    fn the_cli_gets_no_key_token_or_folder_that_would_pick_its_login() {
        let base = [
            ("ANTHROPIC_API_KEY", "k"),
            ("ANTHROPIC_AUTH_TOKEN", "t"),
            ("CLAUDE_CODE_OAUTH_TOKEN", "o"),
            ("CLAUDE_CONFIG_DIR", "/c"),
            ("OPENAI_API_KEY", "k"),
            ("CODEX_HOME", "/x"),
            ("KITCHEN_AGENT", "eng"),
            ("PATH", "/old"),
            ("HOME", "/Users/me"),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string()));
        let env = signin_env(base.into_iter(), vec![("PATH".into(), "/new".into())]);
        assert_eq!(
            env,
            [("HOME", "/Users/me"), ("PATH", "/new")].map(|(k, v)| (k.to_string(), v.to_string()))
        );
    }

    #[test]
    fn the_token_is_read_whole_even_when_wrapped() {
        assert_eq!(
            claude_token(DONE).as_deref(),
            Some("sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOpQrSt-uvw")
        );
        assert_eq!(claude_token("Paste code here if prompted >"), None);
        assert_eq!(claude_token("export CLAUDE_CODE_OAUTH_TOKEN=<token>"), None);
        // Still arriving: no "Store this token" yet.
        let cut = &DONE[..DONE.find("OpQrSt-uvw").unwrap()];
        assert_eq!(claude_token(cut), None);
        // Changed wording after the token: nothing rather than a token with words in it.
        assert_eq!(
            claude_token(&DONE.replace("Store this token", "Keep this token")),
            None
        );
    }

    #[test]
    fn codex_device_sign_in_gives_link_and_code() {
        let screen = "Follow these steps to sign in with ChatGPT using device code authorization:\n\n1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   YCIC-LFHTS\n";
        assert_eq!(
            codex_device(screen),
            Some((
                "https://auth.openai.com/codex/device".into(),
                "YCIC-LFHTS".into()
            ))
        );
        assert_eq!(codex_device("Welcome to Codex [v0.149.1]"), None);
    }

    fn wait_for(store: &Store, want: impl Fn(&Signin) -> bool) -> Signin {
        let t = Instant::now();
        loop {
            let s = poll(store).unwrap();
            if want(&s) || t.elapsed() > Duration::from_secs(10) {
                return s;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// The whole sign-in against stand-ins for the CLIs, which behave like `claude setup-token`
    /// (link to $BROWSER, a pasted code, a token) and `codex login --device-auth`.
    #[test]
    fn a_sign_in_shows_the_link_takes_a_code_and_saves_the_account() {
        let _one = ONE_SIGN_IN.lock().unwrap_or_else(|e| e.into_inner());
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().join("yoke"));
        let bin = d.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let write = |name: &str, body: &str| {
            let p = bin.join(name);
            std::fs::write(&p, body).unwrap();
            std::fs::set_permissions(&p, std::os::unix::fs::PermissionsExt::from_mode(0o755))
                .unwrap();
        };
        write(
            "claude",
            "#!/bin/sh\n[ \"$1\" = setup-token ] || exit 3\n[ -n \"$ANTHROPIC_API_KEY\" ] && exit 4\n\"$BROWSER\" 'https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A5%2Fcallback'\nprintf 'Paste code here if prompted > '\nread code\n[ \"$code\" = abc#def ] || exit 5\nprintf '\\nYour OAuth token (valid for 1 year):\\n\\nsk-ant-oat01-0123456789abcdefghijABCDEFGHIJ_-0123456789\\n\\nStore this token securely.\\n'\nsleep 30\n",
        );
        write(
            "codex",
            "#!/bin/sh\nprintf '1. Open this link\\n   https://auth.openai.com/codex/device\\n2. Enter this one-time code\\n   ABCD-12345\\n'\nread x\n: > \"$CODEX_HOME/auth.json\"\n",
        );
        let path = format!("{}:/usr/bin:/bin", bin.display());

        start(&store, "claude", &path, None).unwrap();
        let open = wait_for(&store, |s| matches!(s, Signin::Open { .. }));
        assert_eq!(
            open,
            Signin::Open {
                provider: "claude".into(),
                url: "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A5%2Fcallback".into(),
                code: None
            }
        );
        code("abc#def").unwrap();
        let named = wait_for(&store, |s| !matches!(s, Signin::Open { .. }));
        assert_eq!(
            named,
            Signin::NeedsName {
                provider: "claude".into()
            }
        );
        // Naming it would file the token in this Mac's Keychain; stop here and check the
        // half-made account leaves nothing behind.
        let dir = lock().as_ref().unwrap().dir.clone();
        assert!(dir.exists());
        cancel();
        assert!(!dir.exists());
        assert_eq!(poll(&store).unwrap(), Signin::Idle);

        start(&store, "codex", &path, None).unwrap();
        let open = wait_for(&store, |s| matches!(s, Signin::Open { .. }));
        assert_eq!(
            open,
            Signin::Open {
                provider: "codex".into(),
                url: "https://auth.openai.com/codex/device".into(),
                code: Some("ABCD-12345".into())
            }
        );
        lock().as_mut().unwrap().master.write_all(b"\r").unwrap();
        assert_eq!(
            wait_for(&store, |s| !matches!(s, Signin::Open { .. })),
            Signin::NeedsName {
                provider: "codex".into()
            }
        );
        let Signin::Saved { account, .. } = name(&store, "Codex work").unwrap() else {
            panic!("not saved");
        };
        assert_eq!(
            (
                account.provider.as_str(),
                account.label.as_str(),
                account.keychain
            ),
            ("codex", "Codex work", false)
        );
        assert!(Path::new(&account.dir).join("auth.json").exists());
        assert!(!Path::new(&account.dir).join(BIN).exists());
        let root = store.dir().join("codex");
        assert_eq!(Path::new(&account.dir).parent(), Some(root.as_path()));
        assert_eq!(crate::accounts::find(&store, &account.id).unwrap(), account);
        cancel();
        assert!(
            Path::new(&account.dir).exists(),
            "a saved account's folder stays"
        );
    }

    #[test]
    fn a_pty_child_gets_a_terminal_and_its_output_is_read() {
        let d = tempfile::tempdir().unwrap();
        let (mut child, mut master) = spawn_pty(
            "/bin/sh",
            &["-c", "[ -t 0 ] && echo tty; read x; echo got:$x"],
            &[("PATH".into(), "/usr/bin:/bin".into())],
            d.path(),
        )
        .unwrap();
        master.write_all(b"abc\r").unwrap();
        let mut out = Vec::new();
        let mut buf = [0u8; 256];
        while let Ok(n) = master.read(&mut buf) {
            if n == 0 {
                break;
            }
            out.extend_from_slice(&buf[..n]);
        }
        assert!(child.wait().unwrap().success());
        let text = screen_text(&out);
        assert!(
            text.contains("tty\n") && text.contains("got:abc"),
            "{text:?}"
        );
    }
}
