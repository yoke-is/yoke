//! Knightwatch's local CLI: one pinned release kept in Yoke's own data folder, and the
//! sign-ins it needs before it can review. Upstream's install.sh is never run, and anything
//! missing reads "Setup needed", never a passing review.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use std::{fs, io};

/// A release file Yoke installs only when its size and SHA-256 match.
#[derive(Debug, Clone, Copy)]
pub struct Pinned {
    pub name: &'static str,
    pub size: u64,
    pub sha256: &'static str,
}

pub const TAG: &str = "v0.1.0-4";
/// The release's macOS binary, as its SHA256SUMS lists it (checked 2026-12-15).
pub const BINARY: Pinned = Pinned {
    name: "knightwatch-darwin-arm64",
    size: 3_536_336,
    sha256: "4b6ee8759314409a70d408c0bcb775eaf75c02942c73f34d431135931419357e",
};
const RELEASES: &str = "https://github.com/plow-pbc/knightwatch-reviewer/releases/download";
/// One install at a time, so two can't write the same staging file.
static INSTALLING: Mutex<()> = Mutex::new(());
/// The oldest kitchen release the CLI runs its review kitchens on.
pub const MIN_KITCHEN: u32 = 29;

/// Where the pinned CLI lives: `<Yoke data>/tools/knightwatch/<tag>/knightwatch`.
pub fn tool_path(dir: &Path) -> PathBuf {
    dir.join("tools")
        .join("knightwatch")
        .join(TAG)
        .join("knightwatch")
}

/// The pinned CLI, downloaded when it's missing or isn't the pinned file.
pub fn install(dir: &Path) -> Result<PathBuf, String> {
    let url = format!("{RELEASES}/{TAG}/{}", BINARY.name);
    install_with(dir, &|dest| download(&url, dest, BINARY))
}

/// `install`, with `fetch` writing the download to the path it's given. A file that isn't the
/// pinned one is deleted and never put in place.
pub(crate) fn install_with(
    dir: &Path,
    fetch: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<PathBuf, String> {
    let _one = INSTALLING.lock().unwrap_or_else(|e| e.into_inner());
    let path = tool_path(dir);
    if check_pinned(&path, BINARY).is_ok() {
        return Ok(path);
    }
    let folder = path.parent().expect("tool folder");
    fs::create_dir_all(folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let staged = folder.join(format!(".incomplete-{}", std::process::id()));
    let placed = fetch(&staged)
        .and_then(|()| check_pinned(&staged, BINARY))
        .and_then(|()| {
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o755))
                .and_then(|()| fs::rename(&staged, &path))
                .map_err(|e| format!("{}: {e}", path.display()))
        });
    if placed.is_err() {
        let _ = fs::remove_file(&staged);
    }
    placed.map(|()| path)
}

fn sha256_of(reader: &mut dyn Read) -> io::Result<String> {
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// `file` is exactly `pin`: its size, then its SHA-256.
fn check_pinned(file: &Path, pin: Pinned) -> Result<(), String> {
    let shown = |e: io::Error| format!("{}: {e}", file.display());
    let size = fs::metadata(file).map_err(shown)?.len();
    if size != pin.size {
        return Err(format!(
            "{} is {size} bytes, expected {}",
            pin.name, pin.size
        ));
    }
    let got = sha256_of(&mut fs::File::open(file).map_err(shown)?).map_err(shown)?;
    if got != pin.sha256 {
        return Err(format!(
            "{} has SHA-256 {got}, expected {}",
            pin.name, pin.sha256
        ));
    }
    Ok(())
}

/// Download `url` to `dest`, stopping once it is larger than `pin` says.
fn download(url: &str, dest: &Path, pin: Pinned) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(60))
        .timeout(Duration::from_secs(300))
        .build();
    let resp = agent.get(url).call().map_err(|e| match e {
        ureq::Error::Status(code, _) => format!("GitHub returned HTTP {code} for {}", pin.name),
        ureq::Error::Transport(t) => {
            format!("couldn't reach GitHub; check your internet connection ({t})")
        }
    })?;
    let mut body = resp.into_reader().take(pin.size + 1);
    let mut out = fs::File::create(dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    io::copy(&mut body, &mut out).map_err(|e| format!("download interrupted: {e}"))?;
    out.flush().map_err(|e| e.to_string())
}

/// Whether reviews can run, and what the person still has to do if not.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Setup {
    pub ready: bool,
    /// Whether the CLI is here, and tmux when this build has one: the parts Yoke can install.
    pub installed: bool,
    pub missing: Vec<String>,
}

impl Setup {
    pub fn label(&self) -> String {
        if self.ready {
            "Ready".into()
        } else {
            format!("Setup needed: {}", self.missing.join("; "))
        }
    }
}

/// The checks the CLI's README lists, and tmux. `run` runs a shell command and returns whether it
/// succeeded and its stdout (None when it couldn't start); `claude_json` is
/// `~/.claude.json`, where Claude Code records which folders it trusts. `own_tmux` is whether this
/// build has a tmux to install.
pub(crate) fn check(
    mut installed: bool,
    own_tmux: bool,
    run: &dyn Fn(&str) -> Option<(bool, String)>,
    claude_json: Option<&str>,
    home: &Path,
) -> Setup {
    let mut missing = Vec::new();
    if !installed {
        missing.push("Knightwatch's CLI isn't installed yet".to_string());
    }
    if !matches!(run("gh auth status"), Some((true, _))) {
        missing.push("Sign in to GitHub: gh auth login".into());
    }
    match run("kitchen --version").filter(|(ok, _)| *ok) {
        None => missing.push(format!("Install kitchen release {MIN_KITCHEN} or newer")),
        Some((_, out)) if !last_line(&out, "kitchen ").is_some_and(kitchen_new_enough) => {
            missing.push(format!("Update kitchen to release {MIN_KITCHEN} or newer"));
        }
        Some(_) => {}
    }
    // Kitchen runs each review in it.
    match tmux(run) {
        Tmux::Works => {}
        Tmux::Absent if own_tmux => {
            installed = false;
            missing.push("tmux, which reviews run in, isn't installed yet".into());
        }
        Tmux::Absent => missing.push("Install tmux: brew install tmux".into()),
        Tmux::Unsure => {
            missing.push("Yoke couldn't run tmux, which reviews run in. Refresh, and if this stays, reinstall tmux".into());
        }
    }
    let claude = run("claude auth status --json")
        .and_then(|(_, out)| serde_json::from_str::<serde_json::Value>(last_line(&out, "{")?).ok());
    if !claude.is_some_and(|v| v["loggedIn"] == true) {
        missing.push("Sign in to Claude Code: claude auth login".into());
    }
    if !matches!(run("codex login status"), Some((true, _))) {
        missing.push("Sign in to Codex: codex login".into());
    }
    let folder = home.join(".knightwatch");
    // Claude Code also trusts a folder whose parent it trusts.
    let trusted = claude_json
        .and_then(|text| serde_json::from_str::<serde_json::Value>(text).ok())
        .is_some_and(|v| {
            folder.ancestors().any(|dir| {
                v["projects"][dir.to_string_lossy().as_ref()]["hasTrustDialogAccepted"] == true
            })
        });
    if !trusted {
        missing.push("Let Claude Code trust ~/.knightwatch once: mkdir -p ~/.knightwatch && cd ~/.knightwatch && claude, then answer yes".into());
    }
    Setup {
        ready: missing.is_empty(),
        installed,
        missing,
    }
}

#[derive(Debug, PartialEq)]
enum Tmux {
    Works,
    /// The shell looked and has none.
    Absent,
    /// One is there and fails, or the shell couldn't be asked.
    Unsure,
}

fn tmux(run: &dyn Fn(&str) -> Option<(bool, String)>) -> Tmux {
    if matches!(run("tmux -V"), Some((true, _))) {
        return Tmux::Works;
    }
    match run("command -v tmux >/dev/null || echo no-tmux") {
        Some((true, out)) if last_line(&out, "no-tmux").is_some() => Tmux::Absent,
        _ => Tmux::Unsure,
    }
}

/// The last line of `out` starting with `prefix`: a login shell's profile may print first.
fn last_line<'a>(out: &'a str, prefix: &str) -> Option<&'a str> {
    out.lines()
        .rev()
        .map(str::trim)
        .find(|l| l.starts_with(prefix))
}

/// `kitchen 0.1.0 (33)` is release 33. A local build doesn't say, so it is taken as current.
fn kitchen_new_enough(version: &str) -> bool {
    let Some(build) = version
        .trim()
        .rsplit_once('(')
        .and_then(|(_, b)| b.strip_suffix(')'))
    else {
        return false;
    };
    build == "local" || build.parse::<u32>().is_ok_and(|n| n >= MIN_KITCHEN)
}

/// What the login shell runs: the script it was started with. One fixed line, because shells quote
/// differently: csh reads a `!` in quotes as history.
const RUN_SCRIPT: &str = r#"exec /bin/sh -c 'eval "$YOKE_LOGIN_SCRIPT"'"#;

/// Starts `$0` as a login shell running `$2`, with `$1` as its script. csh takes no `-lc`: it is a
/// login shell when its name starts with a dash.
const START_LOGIN_SHELL: &str = r#"export YOKE_LOGIN_SCRIPT="$1"
case "$0" in
*csh) exec -a "-${0##*/}" "$0" -c "$2" ;;
*) exec "$0" -lc "$2" ;;
esac"#;

/// The arguments for `/bin/sh` that run `cmd` in the login shell `shell`, with setup's tools.
pub(crate) fn login_args(shell: &str, home: &Path, cmd: &str) -> [String; 5] {
    [
        "-c".into(),
        START_LOGIN_SHELL.into(),
        shell.into(),
        with_setup_tools(home, cmd),
        RUN_SCRIPT.into(),
    ]
}

/// `cmd` as an sh script, with the folders Yoke's setup installs into after the shell's own PATH:
/// `~/.local/bin` for claude and tmux, and kitchen's (`install_kitchen` in setup.rs), which a profile
/// may not name. The script adds them, since a profile that sets PATH from scratch would drop them.
fn with_setup_tools(home: &Path, cmd: &str) -> String {
    let folders = format!(
        ":{}:{}",
        home.join(".local/bin").display(),
        home.join(".yoke/kitchen/current").display()
    );
    format!(
        "unset YOKE_LOGIN_SCRIPT; export PATH=\"$PATH\"{}; {cmd}",
        crate::quote::sh_quote(&folders)
    )
}

/// Whether `cmd` succeeded in the login shell `shell`, and its stdout.
fn in_login_shell(shell: &str, home: &Path, cmd: &str) -> Option<(bool, String)> {
    let args = login_args(shell, home, cmd);
    crate::exec::run(crate::exec::Spec {
        program: "/bin/sh",
        args: &args,
        cwd: Path::new("/"),
        path: &std::env::var("PATH").unwrap_or_default(),
        stdin: None,
        timeout: Duration::from_secs(20),
    })
    .ok()
    .map(|out| (out.success(), out.stdout))
}

/// `check` on this Mac, running each command in the person's login shell so it finds the
/// same tools their Terminal does, and those Yoke's setup installed.
pub fn check_this_mac(dir: &Path) -> io::Result<Setup> {
    let home = crate::store::home();
    let own_tmux = crate::setup::bundled_tmux().is_some();
    let config = std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|d| !d.is_empty())
        .map_or_else(|| home.clone(), PathBuf::from);
    let claude_json = fs::read_to_string(config.join(".claude.json")).ok();
    let installed = check_pinned(&tool_path(dir), BINARY).is_ok();
    Ok(check(
        installed,
        own_tmux,
        &on_this_mac,
        claude_json.as_deref(),
        &home,
    ))
}

/// Install what Yoke can: the pinned CLI, then its own tmux through `add_tmux` where there is none.
pub fn install_tools(dir: &Path, add_tmux: &dyn Fn() -> Result<(), String>) -> Result<(), String> {
    install(dir)?;
    let own_tmux = crate::setup::bundled_tmux().is_some();
    let place = crate::setup::bin_dir().join("tmux");
    add_missing_tmux(own_tmux, &place, &on_this_mac, add_tmux)
}

/// Runs `add`, which writes `place`, only when the shell says it has no tmux and nothing is at
/// `place`: a file there that can't be run looks like no tmux to the shell.
fn add_missing_tmux(
    own_tmux: bool,
    place: &Path,
    run: &dyn Fn(&str) -> Option<(bool, String)>,
    add: &dyn Fn() -> Result<(), String>,
) -> Result<(), String> {
    if own_tmux && tmux(run) == Tmux::Absent {
        if place.symlink_metadata().is_ok() {
            return Err(format!(
                "{} is there but can't be run, so Yoke left it alone. Move it away, then install again",
                place.display()
            ));
        }
        add()?;
    }
    Ok(())
}

/// [`in_login_shell`], with the person's own shell and home.
fn on_this_mac(cmd: &str) -> Option<(bool, String)> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    in_login_shell(&shell, &crate::store::home(), cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_download_with_the_wrong_checksum_is_refused_and_not_kept() {
        let dir = tempfile::tempdir().unwrap();
        let tampered = vec![0u8; BINARY.size as usize];
        let err = install_with(dir.path(), &|dest| {
            fs::write(dest, &tampered).map_err(|e| e.to_string())
        })
        .unwrap_err();
        assert!(err.contains("expected"), "{err}");
        let folder = tool_path(dir.path()).parent().unwrap().to_path_buf();
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
    }

    #[test]
    fn a_download_of_the_wrong_length_is_refused() {
        for len in [BINARY.size - 1, BINARY.size + 1] {
            let dir = tempfile::tempdir().unwrap();
            let err = install_with(dir.path(), &|dest| {
                fs::write(dest, vec![0u8; len as usize]).map_err(|e| e.to_string())
            })
            .unwrap_err();
            assert!(err.contains("bytes, expected"), "{err}");
            assert!(!tool_path(dir.path()).exists());
        }
    }

    #[test]
    fn a_file_that_isnt_the_pinned_one_is_replaced_not_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let path = tool_path(dir.path());
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, b"not knightwatch").unwrap();
        let fetched = std::cell::Cell::new(false);
        let _ = install_with(dir.path(), &|_| {
            fetched.set(true);
            Err("offline".into())
        });
        assert!(fetched.get(), "a wrong file must be downloaded again");
    }

    const TRUSTED: &str = r#"{"projects":{"/h/.knightwatch":{"hasTrustDialogAccepted":true}}}"#;

    fn all_signed_in(cmd: &str) -> Option<(bool, String)> {
        Some(match cmd {
            "kitchen --version" => (true, "kitchen 0.1.0 (33)\n".into()),
            "claude auth status --json" => (true, r#"{"loggedIn":true}"#.into()),
            _ => (true, String::new()),
        })
    }

    #[test]
    fn everything_signed_in_and_trusted_is_ready() {
        let s = check(true, true, &all_signed_in, Some(TRUSTED), Path::new("/h"));
        assert!(s.ready, "{s:?}");
        assert_eq!(s.label(), "Ready");
    }

    #[test]
    fn each_missing_prerequisite_reads_setup_needed() {
        type Run<'a> = &'a dyn Fn(&str) -> Option<(bool, String)>;
        let cases: [(&str, Run, &str); 5] = [
            (
                "gh",
                &|c| {
                    if c.starts_with("gh") {
                        Some((false, String::new()))
                    } else {
                        all_signed_in(c)
                    }
                },
                "GitHub",
            ),
            (
                "kitchen",
                &|c| {
                    if c.starts_with("kitchen") {
                        Some((true, "kitchen 0.1.0 (28)".into()))
                    } else {
                        all_signed_in(c)
                    }
                },
                "kitchen to release 29",
            ),
            (
                "claude",
                &|c| {
                    if c.starts_with("claude") {
                        Some((false, r#"{"loggedIn":false}"#.into()))
                    } else {
                        all_signed_in(c)
                    }
                },
                "Claude Code: claude auth login",
            ),
            (
                "codex",
                &|c| {
                    if c.starts_with("codex") {
                        None
                    } else {
                        all_signed_in(c)
                    }
                },
                "Codex",
            ),
            ("trust", &all_signed_in, "trust ~/.knightwatch"),
        ];
        for (name, run, want) in cases {
            let json = if name == "trust" { "{}" } else { TRUSTED };
            let s = check(true, true, run, Some(json), Path::new("/h"));
            assert!(!s.ready, "{name}");
            assert_eq!(s.missing.len(), 1, "{name}: {s:?}");
            assert!(s.label().starts_with("Setup needed: "), "{name}");
            assert!(s.label().contains(want), "{name}: {}", s.label());
        }
        let s = check(false, true, &all_signed_in, Some(TRUSTED), Path::new("/h"));
        assert_eq!(
            s.label(),
            "Setup needed: Knightwatch's CLI isn't installed yet"
        );
    }

    #[test]
    fn profile_output_before_a_status_and_a_trusted_parent_folder_still_count() {
        let noisy = |c: &str| {
            Some(match c {
                "kitchen --version" => (true, "Now using node v22\nkitchen 0.1.0 (33)\n".into()),
                "claude auth status --json" => {
                    (true, "conda activated\n{\"loggedIn\":true}\n".into())
                }
                _ => (true, String::new()),
            })
        };
        let parent = r#"{"projects":{"/h":{"hasTrustDialogAccepted":true}}}"#;
        let s = check(true, true, &noisy, Some(parent), Path::new("/h"));
        assert!(s.ready, "{s:?}");
    }

    fn tool(folder: &Path, name: &str, body: &str) {
        fs::create_dir_all(folder).unwrap();
        let path = folder.join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    /// A home whose profile sets PATH from scratch and names none of setup's folders, with gh and
    /// codex where that PATH finds them, and claude, tmux and kitchen where setup puts them. Its
    /// login shell reads that profile, not the one of whoever runs the test.
    fn home_with_setups_tools() -> (tempfile::TempDir, String) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let own = home.join("own");
        for name in ["gh", "codex"] {
            tool(&own, name, "exit 0");
        }
        let bin = home.join(".local/bin");
        tool(&bin, "claude", r#"echo '{"loggedIn":true}'"#);
        tool(&bin, "tmux", "echo 'tmux 3.5a'");
        let kitchen = home.join(".yoke/kitchen/current");
        tool(&kitchen, "kitchen", "echo 'kitchen 0.1.0 (39)'");
        let profile = format!("PATH='{}:/usr/bin:/bin'\nexport PATH\n", own.display());
        fs::write(home.join(".zprofile"), profile).unwrap();
        let shell = format!(
            "HOME='{0}' ZDOTDIR='{0}' exec /bin/zsh \"$@\"",
            home.display()
        );
        tool(home, "login-shell", &shell);
        let shell = home.join("login-shell").display().to_string();
        (dir, shell)
    }

    fn missing_in(home: &Path, shell: &str) -> Vec<String> {
        let trusted = serde_json::json!({"projects": {home.to_string_lossy(): {"hasTrustDialogAccepted": true}}});
        let run = |cmd: &str| in_login_shell(shell, home, cmd);
        check(true, false, &run, Some(&trusted.to_string()), home).missing
    }

    #[test]
    fn tools_only_yokes_setup_installed_are_found_whatever_the_profile_does_to_path() {
        let (home, shell) = home_with_setups_tools();
        assert_eq!(missing_in(home.path(), &shell), Vec::<String>::new());
    }

    #[test]
    fn a_tool_that_isnt_there_is_the_one_named() {
        for (file, want) in [
            (".local/bin/claude", "Sign in to Claude Code"),
            (".local/bin/tmux", "Install tmux"),
            (".yoke/kitchen/current/kitchen", "Install kitchen"),
        ] {
            let (home, shell) = home_with_setups_tools();
            fs::remove_file(home.path().join(file)).unwrap();
            let missing = missing_in(home.path(), &shell);
            assert_eq!(missing.len(), 1, "{file}: {missing:?}");
            assert!(missing[0].starts_with(want), "{file}: {missing:?}");
        }
    }

    #[test]
    fn a_missing_tmux_is_yokes_to_install_when_this_build_has_one() {
        let no_tmux = |cmd: &str| match cmd {
            "tmux -V" => Some((false, String::new())),
            c if c.contains("no-tmux") => Some((true, "no-tmux\n".into())),
            _ => all_signed_in(cmd),
        };
        let checked = |own| check(true, own, &no_tmux, Some(TRUSTED), Path::new("/h"));
        let (with, without) = (checked(true), checked(false));
        assert!(!with.ready && !with.installed, "{with:?}");
        assert_eq!(
            with.missing,
            ["tmux, which reviews run in, isn't installed yet"]
        );
        assert!(!without.ready && without.installed, "{without:?}");
        assert_eq!(without.missing, ["Install tmux: brew install tmux"]);
    }

    #[test]
    fn yokes_tmux_is_added_only_where_the_shell_has_none() {
        let (home, shell) = home_with_setups_tools();
        let run = |cmd: &str| in_login_shell(&shell, home.path(), cmd);
        let bin = home.path().join(".local/bin");
        let try_with = |own: bool, run: &dyn Fn(&str) -> Option<(bool, String)>| {
            let added = std::cell::Cell::new(false);
            let done = add_missing_tmux(own, &bin.join("tmux"), run, &|| {
                added.set(true);
                Ok(())
            });
            (added.get(), done)
        };
        let added_with = |own: bool, run: &dyn Fn(&str) -> Option<(bool, String)>| {
            let (added, done) = try_with(own, run);
            done.unwrap();
            added
        };
        assert!(!added_with(true, &run), "one that works");
        tool(&bin, "tmux", "exit 1");
        assert!(!added_with(true, &run), "one that is there and fails");
        assert_eq!(
            missing_in(home.path(), &shell),
            ["Yoke couldn't run tmux, which reviews run in. Refresh, and if this stays, reinstall tmux"]
        );
        fs::set_permissions(bin.join("tmux"), fs::Permissions::from_mode(0o644)).unwrap();
        let (added, done) = try_with(true, &run);
        assert!(!added, "one that can't be run");
        assert!(done.unwrap_err().contains("Yoke left it alone"));
        fs::remove_file(bin.join("tmux")).unwrap();
        assert!(added_with(true, &run), "none");
        assert!(!added_with(false, &run), "none, in a build without one");
        assert!(
            !added_with(true, &|_| None),
            "a shell that couldn't be asked"
        );
    }

    #[test]
    fn every_macos_login_shell_reads_its_profile_and_finds_them_whatever_the_home_is_called() {
        let dir = tempfile::tempdir().unwrap();
        let own = dir.path().join("own");
        tool(&own, "mine", "echo mine");
        let (own, home) = (own.display(), dir.path().join("it's a b!c $x"));
        tool(&home.join(".local/bin"), "tmux", "echo 'tmux 3.5a'");
        let kitchen = home.join(".yoke/kitchen/current");
        tool(&kitchen, "kitchen", "echo 'kitchen 0.1.0 (39)'");
        let sh = format!("export PATH='{own}:/usr/bin:/bin'\n");
        let csh = format!("setenv PATH '{own}:/usr/bin:/bin'\n");
        for (file, body) in [(".profile", &sh), (".zprofile", &sh), (".login", &csh)] {
            fs::write(home.join(file), body).unwrap();
        }
        // `!!` and the line break are what csh reads its own way.
        let cmd =
            "mine; tmux -V; kitchen --version; echo '!!'\necho \"[$YOKE_LOGIN_SCRIPT]\"; exit 3";
        for shell in ["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/csh", "/bin/tcsh"] {
            let out = std::process::Command::new("/bin/sh")
                .args(login_args(shell, &home, cmd))
                .env_clear()
                .env("HOME", &home)
                .env("PATH", "/usr/bin:/bin")
                .output()
                .unwrap();
            assert_eq!(
                (out.status.code(), &*String::from_utf8_lossy(&out.stdout)),
                (Some(3), "mine\ntmux 3.5a\nkitchen 0.1.0 (39)\n!!\n[]\n"),
                "{shell}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }
    }

    #[test]
    fn a_persons_own_copy_comes_before_the_one_setup_installed() {
        let (home, shell) = home_with_setups_tools();
        tool(
            &home.path().join("own"),
            "kitchen",
            "echo 'kitchen 0.1.0 (28)'",
        );
        let missing = missing_in(home.path(), &shell);
        assert_eq!(missing, ["Update kitchen to release 29 or newer"]);
    }

    #[test]
    fn kitchen_versions() {
        assert!(kitchen_new_enough("kitchen 0.1.0 (29)"));
        assert!(kitchen_new_enough("kitchen 0.1.0 (local)\n"));
        assert!(!kitchen_new_enough("kitchen 0.1.0 (28)"));
        assert!(!kitchen_new_enough("kitchen 0.1.0"));
    }

    /// Downloads the real release: run with `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn installs_the_published_release() {
        let dir = tempfile::tempdir().unwrap();
        let path = install(dir.path()).expect("install");
        assert!(check_pinned(&path, BINARY).is_ok());
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o755
        );
    }
}
