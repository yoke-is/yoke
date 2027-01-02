//! Which build of Kitchen serves a kitchen, where Yoke keeps builds of its own.
//!
//! Yoke names one Kitchen (`setup::KITCHEN_VERSION`) and keeps each version it installed in a folder
//! of its own: `~/.yoke/kitchen/VERSION` on this Mac, `~/.local/share/yoke-worker/kitchen/VERSION`
//! on one it set up. When it names a newer one, a kitchen stays on the build it has until Yoke next
//! starts it, and an older supervisor refuses a newer client. So each call that names a kitchen runs
//! the build that serves that kitchen.
//!
//! Kitchen itself says which: a supervisor links `bin/kitchen` in its kitchen's folder to the real
//! path of the program it runs, the person's own Kitchen included. Every release does. On this Mac
//! the app only follows the link while it runs a build of its own: with a Kitchen the person chose,
//! that one is called, as they asked. On another Mac Yoke only found its program, nobody chose it, so
//! the link is always followed there, and where it names nothing that runs, the Kitchen that Mac's
//! own Yoke uses (its Settings) comes next. The node does the same (`yoked/kitchen.rs`). Only a start
//! of a stopped kitchen can leave the link, for a newer build (`served`). Kitchens
//! kept outside `~/.kitchen` aren't found, and are called with the build Yoke runs.
//!
//! A newer build that is tried on a stopped kitchen can fail after it has changed that link. So
//! `Kept` notes the build that serves the kitchen first, with what `kitchen ls` said is saved. While
//! exactly that is still saved, the noted build serves it.

use crate::quote::sh_quote;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const OWN: &str = "/.yoke/kitchen/";
const WORKER: &str = "/.local/share/yoke-worker/";
const SHIM: &str = "/.local/share/yoke-worker/shim/kitchen";

/// A worker's tools, for its Kitchen and the agents that starts.
pub(crate) const WORKER_PATH: &str = "$HOME/.local/share/yoke-worker/bin:$HOME/.local/share/yoke-worker/node/bin:$HOME/.local/share/yoke-worker/cargo/bin:$HOME/.local/share/yoke-worker/npm/bin:$PATH:$HOME/bin:$HOME/.local/share/yoke-worker/bd/bin";

/// A shell function: `yoke_build ID DEFAULT` prints the program that serves kitchen ID, or DEFAULT
/// when nothing says, or DEFAULT isn't a build of Yoke's own. With a third argument, whatever DEFAULT
/// is, the Kitchen in that Mac's own Yoke Settings comes before DEFAULT.
pub(crate) const SHELL: &str = r#"yoke_build() {
  case "$2" in
    */.yoke/kitchen/*) yb=${2%%/.yoke/kitchen/*} ;;
    */.local/share/yoke-worker/*) yb=${2%%/.local/share/yoke-worker/*} ;;
    *) [ -n "${3-}" ] || { printf '%s' "$2"; return; }; yb=$HOME ;;
  esac
  by=$(readlink "$yb/.kitchen/kitchens/$1/bin/kitchen" 2>/dev/null) || by=
  case "$by" in /*) [ ! -f "$by" ] || [ ! -x "$by" ] || { printf '%s' "$by"; return; } ;; esac
  if [ -n "${3-}" ]; then
    by=$(/usr/bin/plutil -extract tools.kitchen raw -o - "$yb/Library/Application Support/is.yoke.app/config.json" 2>/dev/null) || by=
    case "$by" in /*)
      [ ! -f "$by" ] || [ ! -x "$by" ] || { printf '%s' "$by"; return; }
      echo "yoke: the swarm engine chosen in Settings on this Mac can't be run ($by), so another one was used" >&2 ;;
    esac
  fi
  printf '%s' "$2"
}
"#;

/// The home folder that holds `program`, when it is one of the builds Yoke keeps there.
fn home_of(program: &str) -> Option<&str> {
    let at = program.find(OWN).or_else(|| program.find(WORKER))?;
    Some(&program[..at])
}

pub(crate) fn is_yokes(program: &str) -> bool {
    home_of(program).is_some()
}

/// A kitchen id as Kitchen makes them, so one is never read as a path.
pub(crate) fn plain(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The program that serves kitchen `id` on this Mac, where Yoke runs `program`: None when nothing
/// says, and `program` is to be used.
pub(crate) fn serving_here(program: &str, id: &str) -> Option<String> {
    serving_in(Path::new(home_of(program)?), id)
}

/// The program that serves kitchen `id` of the home folder `home` on this Mac, when its link names
/// one that runs.
pub(crate) fn serving_in(home: &Path, id: &str) -> Option<String> {
    let link = home
        .join(".kitchen/kitchens")
        .join(Some(id).filter(|id| plain(id))?)
        .join("bin/kitchen");
    let to = std::fs::read_link(link).ok()?;
    let to = to.to_str().filter(|p| p.starts_with('/'))?;
    crate::bridge::is_executable(Some(to)).then(|| to.to_string())
}

/// The shell lines before a call on another Mac to `program`, or, given a kitchen's `id`, to the
/// build that serves it, which they set `$yk` to. A worker's builds get its tools on PATH, as its
/// shim gives them.
pub(crate) fn choose_there(program: &str, id: Option<&str>) -> String {
    let path = format!("export PATH=\"{WORKER_PATH}\"");
    match id {
        Some(id) => format!(
            "{SHELL}yk=$(yoke_build {} {} there)\ncase \"$yk\" in *{SHIM}) ;; *{WORKER}*) {path} ;; esac\n",
            sh_quote(id),
            sh_quote(program)
        ),
        None if program.contains(WORKER) && !program.ends_with(SHIM) => format!("{path}\n"),
        None => String::new(),
    }
}

/// `X.Y.Z-N`, by which releases are ordered: from `X.Y.Z-N` or `X.Y.Z (N)`.
type Version = [u64; 4];

fn version(said: &str) -> Option<Version> {
    let said = said.strip_suffix(')').unwrap_or(said).replace(" (", "-");
    let (numbers, build) = said.split_once('-')?;
    let mut parts = numbers.split('.').map(|n| n.parse().ok());
    let v = [
        parts.next()??,
        parts.next()??,
        parts.next()??,
        build.parse().ok()?,
    ];
    parts.next().is_none().then_some(v)
}

/// The version of the build at `program`, a real path in the folder Yoke keeps it in.
fn version_at(program: &str) -> Option<Version> {
    let dir = Path::new(program).parent()?;
    let kept = is_yokes(program) && dir.parent()?.file_name()? == "kitchen";
    version(dir.file_name()?.to_str()?).filter(|_| kept)
}

/// Whether the build at `program`, a real path, is an older one of Yoke's own than the one this
/// Yoke names. None when it isn't one of Yoke's own.
pub(crate) fn older_than_named(program: &str) -> Option<bool> {
    let named = version(crate::setup::KITCHEN_VERSION)?;
    Some(version_at(program)? < named)
}

/// Prints the real paths of the program Yoke runs there, `$1`, and of the one `$2` (a kitchen's
/// link, or a path), when that can run.
const LOOK: &str = r#"real() {
  f=$1
  case "$f" in */yoke-worker/shim/kitchen) f=${f%/shim/kitchen}/bin/kitchen ;; esac
  l=$(readlink "$f") || l=
  ( cd "$(dirname "$f")" 2>/dev/null && { [ -z "$l" ] || cd "$(dirname "$l")" 2>/dev/null; } && printf '%s/%s\n' "$(pwd -P)" "$(basename "${l:-$f}")" )
}
printf 'runs='; real "$1" || echo
printf 'serves='
if [ -f "$2" ] && [ -x "$2" ]; then real "$2" || echo; else echo; fi
"#;

/// After `LOOK`, where Yoke runs a Kitchen it only found and another one serves: the version each says
/// it is, and the real path of the one in that Mac's own Yoke Settings.
const ASK: &str = r#"is() { printf '%s' "$1"; "$2" --version 2>/dev/null </dev/null | sed -n '1s/^kitchen //p'; echo; }
if [ -f "$2" ] && [ -x "$2" ] && [ "$(real "$1")" != "$(real "$2")" ]; then
  is runs_is= "$1"; is serves_is= "$2"
  c=$(/usr/bin/plutil -extract tools.kitchen raw -o - "$HOME/Library/Application Support/is.yoke.app/config.json" 2>/dev/null) || c=
  case "$c" in /*) printf 'chosen='; real "$c" || echo ;; esac
fi
"#;

/// A kitchen that another build serves than the one Yoke runs on its Mac. Both are real paths.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Served {
    pub by: String,
    /// The build Yoke runs there, when it is known to be newer and may take over: both are Yoke's
    /// own, or, on another Mac, Yoke only found it. Never from the person's own Kitchen that the
    /// Settings there name: that Mac's Yoke always calls it, and it can't stop a newer one's agents.
    pub newer: Option<String>,
}

/// What `kitchen ls` says is saved of a kitchen, beside its name.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct Saved {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<u64>,
    /// The id of the last supervisor that saved it, and its build.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supervisor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<String>,
}

/// Which other build serves kitchen `id` on `host`, if any. `saved` is what is saved of it now.
pub(crate) fn served(
    b: &crate::bridge::KitchenBridge,
    host: &str,
    id: &str,
    saved: &Saved,
) -> crate::bridge::Result<Option<Served>> {
    let runs = b.tool(host, "kitchen")?;
    let home = match home_of(&runs) {
        _ if !plain(id) => return Ok(None),
        Some(home) => sh_quote(home),
        None if host == crate::store::LOCAL => return Ok(None),
        None => "\"$HOME\"".into(),
    };
    let from = match kept(b.store().dir(), host, id, saved) {
        Some(by) => sh_quote(&by),
        None => format!("{home}/.kitchen/kitchens/{id}/bin/kitchen"),
    };
    let found = !is_yokes(&runs);
    let ask = if found { ASK } else { "" };
    let script = format!("set -- {} {from}\n{LOOK}{ask}", sh_quote(&runs));
    let out = b.run_script(host, &script)?;
    let line = |what: &str| out.stdout.lines().find_map(|l| l.strip_prefix(what));
    let said = |what: &str| {
        let path = line(what).filter(|p| p.starts_with('/'));
        path.map(str::to_string)
    };
    let (Some(runs), Some(by)) = (said("runs="), said("serves=")) else {
        return Ok(None);
    };
    if runs == by {
        return Ok(None);
    }
    let last = saved.build.as_deref().map(version);
    let versions = if !found {
        (version_at(&by), version_at(&runs))
    } else if !is_yokes(&by) && said("chosen=").as_ref() == Some(&by) {
        (None, None)
    } else {
        let is = |what| line(what).and_then(version);
        (is("serves_is="), is("runs_is="))
    };
    let newer = match versions {
        // The build it was last saved by, where that is known, is the one the link names.
        (Some(old), Some(new)) if old < new && last.is_none_or(|v| v == Some(old)) => Some(runs),
        _ => None,
    };
    Ok(Some(Served { by, newer }))
}

/// The build that serves a kitchen for as long as exactly `saved` is saved of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Kept {
    host: String,
    id: String,
    by: String,
    saved: Saved,
}

const FILE: &str = "kitchen-builds.json";

/// Every read and write of the file.
static LOCK: Mutex<()> = Mutex::new(());

fn load(file: &Path) -> std::io::Result<Vec<Kept>> {
    match std::fs::read(file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        read => serde_json::from_slice(&read?).map_err(std::io::Error::other),
    }
}

fn kept(dir: &Path, host: &str, id: &str, saved: &Saved) -> Option<String> {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let all = load(&dir.join(FILE)).unwrap_or_default();
    all.into_iter()
        .find(|k| k.host == host && k.id == id && k.saved == *saved)
        .map(|k| k.by)
}

/// Note that `by` serves kitchen `id` while `saved` is saved of it, before a newer build is tried.
pub(crate) fn keep(
    dir: &Path,
    host: &str,
    id: &str,
    by: &str,
    saved: &Saved,
) -> std::io::Result<()> {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file: PathBuf = dir.join(FILE);
    let mut all = load(&file)?;
    all.retain(|k| k.host != host || k.id != id);
    all.push(Kept {
        host: host.into(),
        id: id.into(),
        by: by.into(),
        saved: saved.clone(),
    });
    crate::store::write_json(&file, &all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_version_reads_the_same_from_a_folder_and_from_kitchen() {
        assert_eq!(version("0.1.0-39"), Some([0, 1, 0, 39]));
        assert_eq!(version("0.1.0 (39)"), version("0.1.0-39"));
        assert!(version("0.1.0-100") > version("0.1.0-39"));
        for odd in ["0.1.0 (local)", "0.1-39", "0.1.0.1-39", "current", ""] {
            assert_eq!(version(odd), None, "{odd}");
        }
        let at = |p: &str| version_at(p).is_some();
        assert!(at("/Users/me/.yoke/kitchen/0.1.0-39/kitchen"));
        assert!(at(
            "/Users/me/.local/share/yoke-worker/kitchen/0.1.0-39/kitchen"
        ));
        assert!(!at("/opt/homebrew/Cellar/kitchen/0.1.0-39/kitchen"));
        assert!(!at("/Users/me/.local/share/yoke-worker/bin/kitchen"));
    }

    #[test]
    fn a_link_is_followed_only_beside_a_build_of_yokes_own_and_to_a_program() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let d = tempfile::tempdir().unwrap();
        let home = d.path().to_str().unwrap();
        let program = |p: &str| {
            let p = d.path().join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p.to_str().unwrap().to_string()
        };
        let theirs = program("bin/kitchen");
        for (id, to) in [("i1", theirs.as_str()), ("i2", "/gone"), ("i3", "kitchen")] {
            let bin = d.path().join(format!(".kitchen/kitchens/{id}/bin"));
            std::fs::create_dir_all(&bin).unwrap();
            symlink(to, bin.join("kitchen")).unwrap();
        }
        let shell = |runs: &str, id: &str| {
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", &format!("{SHELL}yoke_build \"$1\" \"$2\""), "sh"])
                .args([id, runs])
                .output()
                .unwrap();
            String::from_utf8(out.stdout).unwrap()
        };
        for ours in [
            format!("{home}/.yoke/kitchen/0.1.0-39/kitchen"),
            format!("{home}{SHIM}"),
        ] {
            for (id, want) in [
                ("i1", Some(&theirs)),
                ("i2", None),
                ("i3", None),
                ("i4", None),
            ] {
                assert_eq!(serving_here(&ours, id).as_ref(), want, "{ours} {id}");
                assert_eq!(shell(&ours, id), *want.unwrap_or(&ours), "{ours} {id}");
            }
        }
        assert_eq!(serving_here(&format!("{home}/x/kitchen"), "i1"), None);
        assert_eq!(shell("/x/kitchen", "i1"), "/x/kitchen");
        let ours = format!("{home}/.yoke/kitchen/0.1.0-39/kitchen");
        assert_eq!(serving_here(&ours, "../kitchens/i1"), None);
    }
}
