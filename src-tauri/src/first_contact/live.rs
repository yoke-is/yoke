//! The first-contact steps on this Mac: the bridge's own ssh for reaching a Mac, and
//! `ssh-keyscan` and `ssh-keygen` for its host key.

use super::{Link, Target};
use crate::bridge::{BridgeError, KitchenBridge, Result, WorkerReach};
use crate::exec::{self, Spec};
use crate::stop::Stop;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const KEYSCAN: &str = "/usr/bin/ssh-keyscan";
const KEYGEN: &str = "/usr/bin/ssh-keygen";
const STEP: Duration = Duration::from_secs(30);

pub struct Live {
    pub bridge: Arc<KitchenBridge>,
    pub stop: Arc<Stop>,
}

fn failed(message: &str) -> BridgeError {
    BridgeError::Refused(message.to_string())
}

fn run(program: &str, args: &[String], stdin: Option<&str>) -> Result<exec::Output> {
    exec::run(Spec {
        program,
        args,
        cwd: Path::new("/"),
        path: &exec::path_for(&[program]),
        stdin,
        timeout: Duration::from_secs(15),
    })
    .map_err(|_| failed("Yoke couldn't read that Mac's SSH key."))
}

impl Link for Live {
    fn reach(&self, host: &str) -> Result<WorkerReach> {
        self.bridge
            .worker_reach(host, STEP, &|| self.stop.is_stopped())
    }

    fn target(&self, address: &str) -> Result<Target> {
        let out = run(
            &self.bridge.ssh_program(),
            &["-G".into(), "--".into(), address.into()],
            None,
        )?;
        parse_target(&out.stdout)
            .ok_or_else(|| failed("Yoke couldn't read how ssh reaches that Mac."))
    }

    fn scan(&self, host: &str, port: u16) -> Result<Vec<String>> {
        let out = run(
            KEYSCAN,
            &[
                "-T".into(),
                "8".into(),
                "-p".into(),
                port.to_string(),
                "-t".into(),
                "ed25519,ecdsa,rsa".into(),
                "--".into(),
                host.into(),
            ],
            None,
        )?;
        Ok(out
            .stdout
            .lines()
            .filter(|l| !l.starts_with('#'))
            .map(str::to_string)
            .collect())
    }

    fn fingerprint(&self, line: &str) -> Result<String> {
        let out = run(
            KEYGEN,
            &[
                "-l".into(),
                "-E".into(),
                "sha256".into(),
                "-f".into(),
                "-".into(),
            ],
            Some(&format!("{line}\n")),
        )?;
        out.stdout
            .split_whitespace()
            .find(|w| w.starts_with("SHA256:"))
            .map(str::to_string)
            .ok_or_else(|| failed("Yoke couldn't read that Mac's SSH key."))
    }

    fn known(&self, name: &str, files: &[PathBuf]) -> Result<bool> {
        known_in_any(files, name)
    }

    fn log(&self) -> PathBuf {
        self.bridge.store().dir().join("worker-first-contact.jsonl")
    }

    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }
}

fn known_in_any(files: &[PathBuf], name: &str) -> Result<bool> {
    for file in files {
        if known_in(file, name)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The paths in one `ssh -G` known_hosts value. ssh prints them absolute, space-separated and
/// unquoted, so a word that doesn't start with `/` continues the path before it (a home folder
/// such as `/Users/Jane Doe`). None when the list can't be read that way.
fn known_files(value: &str) -> Option<Vec<PathBuf>> {
    if value == "none" {
        return Some(vec![]);
    }
    let mut paths: Vec<String> = vec![];
    for word in value.split(' ').filter(|w| !w.is_empty()) {
        match paths.last_mut() {
            Some(path) if !word.starts_with('/') => {
                path.push(' ');
                path.push_str(word);
            }
            _ if word.starts_with('/') => paths.push(word.to_string()),
            _ => return None,
        }
    }
    Some(paths.into_iter().map(PathBuf::from).collect())
}

/// Whether `file` holds a key for `name`, hashed or plain, as ssh itself looks it up.
fn known_in(file: &Path, name: &str) -> Result<bool> {
    if !file.exists() {
        return Ok(false);
    }
    let out = run(
        KEYGEN,
        &[
            "-F".into(),
            name.into(),
            "-f".into(),
            file.display().to_string(),
        ],
        None,
    )?;
    Ok(out.success() && !out.stdout.trim().is_empty())
}

/// Host name, port, host key alias and known_hosts files from `ssh -G` output, which prints
/// those paths with `~` already expanded.
fn parse_target(config: &str) -> Option<Target> {
    let value = |key: &str| {
        config.lines().find_map(|l| {
            let (k, v) = l.split_once(' ')?;
            (k == key).then(|| v.trim().to_string())
        })
    };
    let files = |key: &str| known_files(&value(key).unwrap_or_default());
    let host = value("hostname").filter(|h| !h.is_empty() && !h.starts_with('-'))?;
    Some(Target {
        host,
        port: value("port").and_then(|p| p.parse().ok()).unwrap_or(22),
        alias: value("hostkeyalias").filter(|a| a != "none"),
        proxied: ["proxyjump", "proxycommand"]
            .iter()
            .any(|k| value(k).is_some_and(|v| v != "none")),
        user_files: files("userknownhostsfile")?,
        global_files: files("globalknownhostsfile")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_key_is_found_hashed_plain_or_on_another_port() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("known_hosts");
        let key =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
        std::fs::write(
            &file,
            format!("plain.local {key}\n[odd.local]:2222 {key}\nhashed.local {key}\n"),
        )
        .unwrap();
        let hashed = std::process::Command::new(KEYGEN)
            .args(["-H", "-F", "hashed.local", "-f"])
            .arg(&file)
            .output()
            .unwrap();
        assert!(hashed.status.success());
        let hashed = String::from_utf8(hashed.stdout).unwrap();
        let line = hashed
            .lines()
            .find(|l| l.starts_with("|1|"))
            .unwrap()
            .to_string();
        std::fs::write(
            &file,
            format!("plain.local {key}\n[odd.local]:2222 {key}\n{line}\n"),
        )
        .unwrap();
        assert!(known_in(&file, "plain.local").unwrap());
        assert!(known_in(&file, "[odd.local]:2222").unwrap());
        assert!(
            !known_in(&file, "odd.local").unwrap(),
            "port 22 is another entry"
        );
        assert!(known_in(&file, "hashed.local").unwrap());
        assert!(!known_in(&file, "other.local").unwrap());
        assert!(!known_in(&dir.path().join("none"), "plain.local").unwrap());
        let files = [dir.path().join("missing"), file.clone()];
        assert!(
            known_in_any(&files, "plain.local").unwrap(),
            "a missing first file is skipped"
        );
        assert!(!known_in_any(&files, "other.local").unwrap());
    }

    #[test]
    fn ssh_config_decides_the_host_port_and_alias_keyscan_reads() {
        let t =
            parse_target("user ana\nhostname 10.0.0.7\nport 2222\nhostkeyalias none\n").unwrap();
        assert_eq!((t.host.as_str(), t.port, t.alias), ("10.0.0.7", 2222, None));
        let t = parse_target("hostname mini.local\nport 22\nhostkeyalias studio\n").unwrap();
        assert_eq!(t.alias.as_deref(), Some("studio"));
        assert_eq!(parse_target("hostname -oProxyCommand=x\n"), None);
        let t = parse_target("hostname mini.local\n").unwrap();
        assert_eq!((t.port, t.alias, t.proxied), (22, None, false));
        let t = parse_target(
            "hostname m\nuserknownhostsfile /u/a /u/b\nglobalknownhostsfile /etc/ssh/k\n",
        )
        .unwrap();
        assert_eq!(t.user_files, [PathBuf::from("/u/a"), PathBuf::from("/u/b")]);
        assert_eq!(t.global_files, [PathBuf::from("/etc/ssh/k")]);
        let t = parse_target("hostname m\nuserknownhostsfile /Users/Jane Doe/.ssh/known_hosts /Users/Jane Doe/.ssh/known_hosts2\n").unwrap();
        assert_eq!(
            t.user_files,
            [
                PathBuf::from("/Users/Jane Doe/.ssh/known_hosts"),
                PathBuf::from("/Users/Jane Doe/.ssh/known_hosts2")
            ]
        );
        assert_eq!(
            parse_target("hostname m\nuserknownhostsfile hosts\n"),
            None,
            "a relative path is unreadable"
        );
        assert!(parse_target("hostname m\nuserknownhostsfile none\n")
            .unwrap()
            .user_files
            .is_empty());
        assert!(
            parse_target("hostname mini.local\nproxyjump gate\n")
                .unwrap()
                .proxied
        );
        assert!(
            !parse_target("hostname mini.local\nproxycommand none\n")
                .unwrap()
                .proxied
        );
    }
}
