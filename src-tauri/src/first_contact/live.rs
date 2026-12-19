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

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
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

    fn known(&self, name: &str) -> Result<bool> {
        let file = self.known_hosts();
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

    fn known_hosts(&self) -> PathBuf {
        home().join(".ssh/known_hosts")
    }

    fn log(&self) -> PathBuf {
        self.bridge.store().dir().join("worker-first-contact.jsonl")
    }

    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }
}

/// Host name, port and host key alias from `ssh -G` output.
fn parse_target(config: &str) -> Option<Target> {
    let value = |key: &str| {
        config.lines().find_map(|l| {
            let (k, v) = l.split_once(' ')?;
            (k == key).then(|| v.trim().to_string())
        })
    };
    let host = value("hostname").filter(|h| !h.is_empty() && !h.starts_with('-'))?;
    Some(Target {
        host,
        port: value("port").and_then(|p| p.parse().ok()).unwrap_or(22),
        alias: value("hostkeyalias").filter(|a| a != "none"),
        proxied: ["proxyjump", "proxycommand"]
            .iter()
            .any(|k| value(k).is_some_and(|v| v != "none")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stand-in ssh that asks its askpass helper once, as ssh does, and prints the answer.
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
