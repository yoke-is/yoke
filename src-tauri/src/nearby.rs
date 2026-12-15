//! The person's other Macs on this network that accept SSH, found through Bonjour.
//!
//! A Mac with Remote Login turned on advertises `_ssh._tcp` under its own name
//! ("Pool House iMac"), so the person picks a name instead of typing an address.
//! macOS's own `dns-sd` does the browsing; it never exits on its own, so each
//! call reads for a bounded time and then stops it. Browsing sends multicast
//! DNS queries on the local network; it connects to no Mac.

use serde::Serialize;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct NearbyMac {
    pub name: String,
    pub host: String,
}

const DNS_SD: &str = "/usr/bin/dns-sd";
const SERVICE: &str = "_ssh._tcp";
const BROWSE: Duration = Duration::from_millis(2500);
const RESOLVE: Duration = Duration::from_secs(2);
const REACHED: &str = " can be reached at ";

/// Macs that answered within a few seconds, by name, without this Mac.
pub fn find() -> Vec<NearbyMac> {
    let own = Command::new("/usr/sbin/scutil")
        .args(["--get", "LocalHostName"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    find_with(Path::new(DNS_SD), &own, BROWSE, RESOLVE)
}

pub(crate) fn find_with(
    dns_sd: &Path,
    own: &str,
    browse: Duration,
    resolve: Duration,
) -> Vec<NearbyMac> {
    let names = browsed(&listen(dns_sd, &["-B", SERVICE, "local."], browse, |_| {
        false
    }));
    // one-shot: one bounded dns-sd lookup per browsed name, joined before returning.
    let mut found: Vec<NearbyMac> = std::thread::scope(|s| {
        let lookups: Vec<_> = names
            .into_iter()
            .map(|name| {
                s.spawn(move || {
                    let lines = listen(dns_sd, &["-L", &name, SERVICE, "local."], resolve, |l| {
                        l.contains(REACHED)
                    });
                    lines
                        .iter()
                        .find_map(|l| reached(l))
                        .map(|host| NearbyMac { name, host })
                })
            })
            .collect();
        lookups
            .into_iter()
            .filter_map(|l| l.join().ok().flatten())
            .collect()
    });
    let own = format!("{own}.local");
    found.retain(|m| !own.eq_ignore_ascii_case(&m.host));
    found.sort_by_key(|m| m.name.to_lowercase());
    let mut seen = std::collections::HashSet::new();
    found.retain(|m| seen.insert(m.host.to_ascii_lowercase()));
    found
}

/// Lines `dns-sd` prints until `wait` passes or `done` matches one, then stop it.
fn listen(
    dns_sd: &Path,
    args: &[&str],
    wait: Duration,
    done: impl Fn(&str) -> bool,
) -> Vec<String> {
    let Ok(mut child) = Command::new(dns_sd)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return vec![];
    };
    let (tx, rx) = mpsc::channel();
    let stdout = child.stdout.take();
    // one-shot: drains this dns-sd child's output until it is stopped below.
    std::thread::spawn(move || {
        for line in BufReader::new(stdout?).lines() {
            tx.send(line.ok()?).ok()?;
        }
        Some(())
    });
    let deadline = Instant::now() + wait;
    let mut lines = vec![];
    while let Some(left) = deadline.checked_duration_since(Instant::now()) {
        match rx.recv_timeout(left) {
            Ok(line) => {
                let stop = done(&line);
                lines.push(line);
                if stop {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    lines
}

/// Instance names from `dns-sd -B` "Add" rows; the name is everything after the service type.
fn browsed(lines: &[String]) -> Vec<String> {
    let mut names: Vec<String> = lines
        .iter()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            words.next()?;
            (words.next()? == "Add").then_some(())?;
            let at = line.find(&format!(" {SERVICE}."))? + SERVICE.len() + 2;
            let name = line[at..].trim();
            (!name.is_empty() && !name.chars().any(char::is_control)).then(|| name.to_string())
        })
        .collect();
    names.sort();
    names.dedup();
    names
}

/// The host in a `dns-sd -L` "can be reached at Host.local.:22" row, on the standard SSH port.
fn reached(line: &str) -> Option<String> {
    let rest = &line[line.find(REACHED)? + REACHED.len()..];
    let (host, port) = rest.split_whitespace().next()?.rsplit_once(':')?;
    let host = host.trim_end_matches('.');
    let plain = host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.');
    (port == "22" && plain && host.starts_with(|c: char| c.is_ascii_alphanumeric()))
        .then(|| host.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const BROWSE_OUT: &str = "Browsing for _ssh._tcp.local.
DATE: ---Sun 13 Dec 2026---
16:00:00.000  ...STARTING...
Timestamp     A/R    Flags  if Domain               Service Type         Instance Name
16:00:00.101  Add        3  14 local.               _ssh._tcp.           Pool House iMac
16:00:00.102  Add        3  15 local.               _ssh._tcp.           Pool House iMac
16:00:00.103  Add        3  14 local.               _ssh._tcp.           Studio Mac mini
16:00:00.104  Add        3  14 local.               _ssh._tcp.           Odd Port Mac
16:00:00.104  Add        3  14 local.               _ssh._tcp.           Zed iMac
16:00:00.105  Add        2  14 local.               _ssh._tcp.           This MacBook
16:00:00.106  Rmv        0  14 local.               _ssh._tcp.           Gone Mac
";

    /// A stand-in for dns-sd that prints like the real one. A lookup then keeps running, as the
    /// real one does, so it has to be stopped; a browse exits, so its end of output (not a timer
    /// racing a slow start on a busy Mac) is what ends the browse.
    fn fake_dns_sd(dir: &Path) -> std::path::PathBuf {
        let path = dir.join("dns-sd");
        let script = format!(
            r#"#!/bin/sh
if [ "$1" = -B ]; then
cat <<'OUT'
{BROWSE_OUT}OUT
exit 0
else
  printf 'Lookup %s._ssh._tcp.local.\n16:00:00.000  ...STARTING...\n' "$2"
  case "$2" in
    "Pool House iMac") echo '16:00:00.200  Pool\032House\032iMac._ssh._tcp.local. can be reached at Pool-House-iMac.local.:22 (interface 14)' ;;
    "Studio Mac mini") echo '16:00:00.200  Studio\032Mac\032mini._ssh._tcp.local. can be reached at Studio-Mac-mini.local.:22 (interface 14)' ;;
    "Odd Port Mac") echo '16:00:00.200  Odd\032Port\032Mac._ssh._tcp.local. can be reached at Odd-Port-Mac.local.:2222 (interface 14)' ;;
    "Zed iMac") echo '16:00:00.200  Zed\032iMac._ssh._tcp.local. can be reached at pool-house-imac.local.:22 (interface 14)' ;;
    "This MacBook") echo '16:00:00.200  This\032MacBook._ssh._tcp.local. can be reached at This-MacBook.local.:22 (interface 14)' ;;
  esac
fi
exec sleep 30
"#
        );
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn lists_other_macs_by_name_with_their_ssh_host_and_stops_dns_sd() {
        let dir = tempfile::tempdir().unwrap();
        let dns_sd = fake_dns_sd(dir.path());
        let started = Instant::now();
        // Windows far longer than any slow start: the browse ends with the fake's output and
        // each lookup at its first answer, never by a window running out.
        let window = Duration::from_secs(60);
        let found = find_with(&dns_sd, "this-macbook", window, window);
        assert_eq!(
            found,
            vec![
                NearbyMac {
                    name: "Pool House iMac".into(),
                    host: "Pool-House-iMac.local".into()
                },
                NearbyMac {
                    name: "Studio Mac mini".into(),
                    host: "Studio-Mac-mini.local".into()
                },
            ]
        );
        // Resolving stops at the first answer, not at the resolve limit or the lookup's own
        // 30 s lifetime.
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn a_dns_sd_that_never_ends_is_stopped_when_its_window_runs_out() {
        let dir = tempfile::tempdir().unwrap();
        let dns_sd = fake_dns_sd(dir.path());
        let started = Instant::now();
        // A lookup of an unknown name prints no answer and runs for 30 s unless stopped.
        listen(
            &dns_sd,
            &["-L", "Nobody", SERVICE, "local."],
            Duration::from_millis(200),
            |_| false,
        );
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn finds_nothing_when_dns_sd_is_missing() {
        let found = find_with(
            Path::new("/nonexistent/dns-sd"),
            "",
            Duration::from_millis(100),
            Duration::from_millis(100),
        );
        assert!(found.is_empty());
    }

    #[test]
    fn reads_only_ssh_hosts_on_port_22_with_plain_names() {
        assert_eq!(
            reached("x can be reached at Pool-House-iMac.local.:22 (interface 14)").as_deref(),
            Some("Pool-House-iMac.local")
        );
        assert_eq!(
            reached("x can be reached at a.local.:2222 (interface 1)"),
            None
        );
        assert_eq!(
            reached("x can be reached at -oProxy.local.:22 (interface 1)"),
            None
        );
        assert_eq!(
            reached("x can be reached at a;b.local.:22 (interface 1)"),
            None
        );
    }
}
