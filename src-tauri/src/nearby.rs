//! The person's other Macs that accept SSH: on this network through Bonjour, and on their
//! tailnet through Tailscale.
//!
//! A Mac with Remote Login turned on advertises `_ssh._tcp` under its own name
//! ("Pool House iMac"), so the person picks a name instead of typing an address.
//! macOS's own `dns-sd` does the browsing; it never exits on its own, so each
//! call reads for a bounded time and then stops it. Browsing sends multicast
//! DNS queries on the local network; it connects to no Mac.
//!
//! When Tailscale runs here, its own `status --json` names the person's other Macs on the
//! tailnet. That asks this Mac's Tailscale, which already knows its peers; it connects to no
//! Mac either, so it can't tell whether Remote Login is on: first contact says so if it isn't.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct NearbyMac {
    pub name: String,
    pub host: String,
    pub via: Via,
}

/// How Yoke found the Mac, so the picker can say "over Tailscale".
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Via {
    Network,
    Tailscale,
}

const DNS_SD: &str = "/usr/bin/dns-sd";
const SERVICE: &str = "_ssh._tcp";
const BROWSE: Duration = Duration::from_millis(2500);
const RESOLVE: Duration = Duration::from_secs(2);
const REACHED: &str = " can be reached at ";
/// Where Tailscale's command line lives: inside the Mac app (App Store or standalone), or a
/// Homebrew install of the open-source client.
pub(crate) const TAILSCALE: [&str; 3] = [
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
];
pub(crate) const STATUS: Duration = Duration::from_secs(3);

/// Macs that answered within a few seconds, by name, without this Mac.
pub fn find() -> Vec<NearbyMac> {
    let own = Command::new("/usr/sbin/scutil")
        .args(["--get", "LocalHostName"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    let clis: Vec<&Path> = TAILSCALE.iter().map(Path::new).collect();
    // one-shot: the tailnet is read while Bonjour browses, and joined before returning.
    std::thread::scope(|s| {
        let tailnet = s.spawn(|| tailnet_with(&clis, STATUS));
        let local = find_with(Path::new(DNS_SD), &own, BROWSE, RESOLVE);
        merge(local, tailnet.join().unwrap_or_default())
    })
}

/// Bonjour's Macs, then the tailnet's that Bonjour didn't already find: a Mac on both is
/// listed once, by its address on this network.
pub(crate) fn merge(local: Vec<NearbyMac>, tailnet: Vec<NearbyMac>) -> Vec<NearbyMac> {
    let label = |host: &str| host.split('.').next().unwrap_or("").to_ascii_lowercase();
    let same = |a: &NearbyMac, b: &NearbyMac| {
        a.name.eq_ignore_ascii_case(&b.name) || label(&a.host) == label(&b.host)
    };
    let extra: Vec<NearbyMac> = tailnet
        .into_iter()
        .filter(|t| !local.iter().any(|l| same(l, t)))
        .collect();
    let mut all: Vec<NearbyMac> = local.into_iter().chain(extra).collect();
    all.sort_by_key(|m| m.name.to_lowercase());
    let mut seen = std::collections::HashSet::new();
    all.retain(|m| seen.insert(m.host.to_ascii_lowercase()));
    all
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct TailnetStatus {
    backend_state: String,
    #[serde(rename = "Self")]
    me: Option<TailnetNode>,
    #[serde(deserialize_with = "null_default")]
    peer: HashMap<String, TailnetNode>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "PascalCase", default)]
struct TailnetNode {
    host_name: String,
    #[serde(rename = "DNSName")]
    dns_name: String,
    #[serde(rename = "OS")]
    os: String,
    online: bool,
    #[serde(rename = "UserID")]
    user_id: u64,
    #[serde(rename = "TailscaleIPs", deserialize_with = "null_default")]
    tailscale_ips: Vec<String>,
    sharee_node: bool,
}

/// Tailscale is written in Go, whose JSON writes an empty list or map as `null`, which
/// `#[serde(default)]` alone doesn't accept.
fn null_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

/// The person's own Macs on the tailnet that are online now, by the first Tailscale command
/// line found. Nothing when Tailscale isn't installed, isn't running or doesn't answer in time.
pub(crate) fn tailnet_with(clis: &[&Path], wait: Duration) -> Vec<NearbyMac> {
    tailnet(clis, wait).unwrap_or_default()
}

/// As [`tailnet_with`], but `None` when Tailscale isn't installed, isn't running or doesn't
/// answer in time, so a caller can tell that apart from a tailnet that lists no such Mac.
pub(crate) fn tailnet(clis: &[&Path], wait: Duration) -> Option<Vec<NearbyMac>> {
    let cli = clis.iter().find(|p| p.is_file())?;
    let out = listen(cli, &["status", "--json"], wait, |_| false).join("\n");
    tailnet_macs(&serde_json::from_str::<TailnetStatus>(&out).ok()?)
}

/// The tailnet address of the person's Mac that `name` (a Bonjour name such as `mini` or
/// `mini.local`) means: the one online Mac whose Tailscale name or machine name is that name.
/// `None` when none is, or when two are, since then the name doesn't say which.
pub(crate) fn tailnet_address(macs: &[NearbyMac], name: &str) -> Option<String> {
    let norm = |s: &str| {
        s.trim()
            .to_ascii_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect::<String>()
    };
    let label = name.strip_suffix(".local").unwrap_or(name);
    // A dotted name (a DNS name, an address) is a place of its own, not a Bonjour name.
    if label.is_empty() || label.contains('.') {
        return None;
    }
    let want = norm(label);
    let mut found = macs
        .iter()
        .filter(|m| norm(m.host.split('.').next().unwrap_or("")) == want || norm(&m.name) == want);
    let first = found.next()?;
    found.next().is_none().then(|| first.host.clone())
}

/// A device shared in from someone else's tailnet, or signed in as another user, is not one
/// of the person's Macs, so it isn't offered.
fn tailnet_macs(status: &TailnetStatus) -> Option<Vec<NearbyMac>> {
    let me = status.me.as_ref()?;
    if status.backend_state != "Running" {
        return None;
    }
    let mut found: Vec<NearbyMac> = status
        .peer
        .values()
        .filter(|p| p.os == "macOS" && p.online && !p.sharee_node && p.user_id == me.user_id)
        .filter_map(|p| {
            let dns = p.dns_name.trim_end_matches('.');
            let host = if dns.is_empty() {
                p.tailscale_ips
                    .iter()
                    .find(|ip| ip.parse::<std::net::Ipv4Addr>().is_ok())?
                    .clone()
            } else {
                dns.to_string()
            };
            if !plain_host(&host) {
                return None;
            }
            let name = p.host_name.trim();
            let name = if name.is_empty() || name.chars().any(char::is_control) {
                host.split('.').next().unwrap_or(&host).to_string()
            } else {
                name.to_string()
            };
            Some(NearbyMac {
                name,
                host,
                via: Via::Tailscale,
            })
        })
        .collect();
    found.sort_by_key(|m| m.name.to_lowercase());
    Some(found)
}

/// A host name or address ssh can't mistake for an option or a second argument.
fn plain_host(host: &str) -> bool {
    host.starts_with(|c: char| c.is_ascii_alphanumeric())
        && host
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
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
                    lines.iter().find_map(|l| reached(l)).map(|host| NearbyMac {
                        name,
                        host,
                        via: Via::Network,
                    })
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
    (port == "22" && plain_host(host)).then(|| host.to_string())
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
                    host: "Pool-House-iMac.local".into(),
                    via: Via::Network,
                },
                NearbyMac {
                    name: "Studio Mac mini".into(),
                    host: "Studio-Mac-mini.local".into(),
                    via: Via::Network,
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

    /// Shaped like `tailscale status --json` on a Mac (only the fields Yoke reads, plus a few
    /// it ignores). The person is user 7; user 9 is someone else signed in to the same tailnet.
    const STATUS_OUT: &str = r#"{
  "Version": "1.90.0",
  "BackendState": "Running",
  "Self": {"HostName": "This MacBook", "DNSName": "this-macbook.tail1234.ts.net.", "OS": "macOS", "Online": true, "UserID": 7, "TailscaleIPs": ["100.64.0.1"]},
  "MagicDNSSuffix": "tail1234.ts.net",
  "Peer": {
    "nodekey:a": {"HostName": "Office iMac", "DNSName": "office-imac.tail1234.ts.net.", "OS": "macOS", "Online": true, "UserID": 7, "TailscaleIPs": ["100.64.0.2", "fd7a:115c:a1e0::2"], "Relay": "sfo"},
    "nodekey:b": {"HostName": "Asleep Mac", "DNSName": "asleep-mac.tail1234.ts.net.", "OS": "macOS", "Online": false, "UserID": 7, "TailscaleIPs": ["100.64.0.3"]},
    "nodekey:c": {"HostName": "Phone", "DNSName": "phone.tail1234.ts.net.", "OS": "iOS", "Online": true, "UserID": 7, "TailscaleIPs": ["100.64.0.4"]},
    "nodekey:d": {"HostName": "Their Mac", "DNSName": "their-mac.tail1234.ts.net.", "OS": "macOS", "Online": true, "UserID": 9, "TailscaleIPs": ["100.64.0.5"]},
    "nodekey:e": {"HostName": "Shared Mac", "DNSName": "shared-mac.other.ts.net.", "OS": "macOS", "Online": true, "UserID": 7, "ShareeNode": true, "TailscaleIPs": ["100.64.0.6"]},
    "nodekey:f": {"HostName": "No DNS Mac", "DNSName": "", "OS": "macOS", "Online": true, "UserID": 7, "TailscaleIPs": ["fd7a:115c:a1e0::7", "100.64.0.7"]},
    "nodekey:g": {"HostName": "Sneaky", "DNSName": "-oProxyCommand=x.tail1234.ts.net.", "OS": "macOS", "Online": true, "UserID": 7, "TailscaleIPs": ["100.64.0.8"]},
    "nodekey:h": {"HostName": "Pool House iMac", "DNSName": "pool-house-imac.tail1234.ts.net.", "OS": "macOS", "Online": true, "UserID": 7, "TailscaleIPs": ["100.64.0.9"]}
  }
}"#;

    fn fake_tailscale(dir: &Path, body: &str) -> std::path::PathBuf {
        let path = dir.join("tailscale");
        let script = format!("#!/bin/sh\n[ \"$1 $2\" = 'status --json' ] || exit 2\n{body}\n");
        std::fs::write(&path, script).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    fn tailnet(name: &str, host: &str) -> NearbyMac {
        NearbyMac {
            name: name.into(),
            host: host.into(),
            via: Via::Tailscale,
        }
    }

    #[test]
    fn finds_one_macs_tailnet_address_by_its_bonjour_name_and_never_guesses() {
        let mac = |name: &str, host: &str| NearbyMac {
            name: name.into(),
            host: host.into(),
            via: Via::Tailscale,
        };
        let macs = [
            mac("Pool House Mini", "pool-house-mini.tail1.ts.net"),
            mac("Studio", "studio.tail1.ts.net"),
        ];
        assert_eq!(
            tailnet_address(&macs, "pool-house-mini.local").as_deref(),
            Some("pool-house-mini.tail1.ts.net")
        );
        assert_eq!(
            tailnet_address(&macs, "Pool-House-Mini").as_deref(),
            Some("pool-house-mini.tail1.ts.net")
        );
        assert_eq!(
            tailnet_address(&macs, "STUDIO").as_deref(),
            Some("studio.tail1.ts.net")
        );
        assert_eq!(tailnet_address(&macs, "laptop.local"), None);
        assert_eq!(tailnet_address(&macs, "studio.example.com"), None);
        assert_eq!(tailnet_address(&macs, ""), None);
        // Two Macs that answer to one name: the name doesn't say which, so neither is tried.
        let twins = [
            mac("Studio", "studio.tail1.ts.net"),
            mac("studio", "studio-1.tail1.ts.net"),
        ];
        assert_eq!(tailnet_address(&twins, "studio"), None);
    }

    #[test]
    fn lists_the_persons_own_online_macs_on_the_tailnet() {
        let dir = tempfile::tempdir().unwrap();
        let cli = fake_tailscale(dir.path(), &format!("cat <<'OUT'\n{STATUS_OUT}\nOUT"));
        let missing = dir.path().join("not-installed");
        let found = tailnet_with(&[&missing, &cli], Duration::from_secs(60));
        assert_eq!(
            found,
            vec![
                tailnet("No DNS Mac", "100.64.0.7"),
                tailnet("Office iMac", "office-imac.tail1234.ts.net"),
                tailnet("Pool House iMac", "pool-house-imac.tail1234.ts.net"),
            ]
        );
    }

    #[test]
    fn lists_nothing_when_tailscale_is_stopped_missing_or_stuck() {
        let dir = tempfile::tempdir().unwrap();
        let stopped = STATUS_OUT.replace("\"Running\"", "\"Stopped\"");
        let cli = fake_tailscale(dir.path(), &format!("cat <<'OUT'\n{stopped}\nOUT"));
        assert!(tailnet_with(&[&cli], Duration::from_secs(60)).is_empty());
        assert!(tailnet_with(&[Path::new("/nonexistent/tailscale")], STATUS).is_empty());
        let stuck = fake_tailscale(dir.path(), "echo '{'\nexec sleep 30");
        let started = Instant::now();
        assert!(tailnet_with(&[&stuck], Duration::from_millis(200)).is_empty());
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn reads_a_status_where_go_wrote_an_empty_list_as_null() {
        let dir = tempfile::tempdir().unwrap();
        let nulls = STATUS_OUT.replace(
            "\"TailscaleIPs\": [\"100.64.0.3\"]",
            "\"TailscaleIPs\": null",
        );
        let cli = fake_tailscale(dir.path(), &format!("cat <<'OUT'\n{nulls}\nOUT"));
        assert_eq!(tailnet_with(&[&cli], Duration::from_secs(60)).len(), 3);
    }

    #[test]
    fn a_mac_on_both_the_network_and_the_tailnet_is_listed_once_by_its_network_address() {
        let local = vec![NearbyMac {
            name: "Pool House iMac".into(),
            host: "Pool-House-iMac.local".into(),
            via: Via::Network,
        }];
        let merged = merge(
            local.clone(),
            vec![
                tailnet("Pool House iMac", "pool-house-imac.tail1234.ts.net"),
                // Renamed in Tailscale's admin console, but the same Mac by its host label.
                tailnet("pool-house", "pool-house-imac.tail1234.ts.net"),
                tailnet("Office iMac", "office-imac.tail1234.ts.net"),
            ],
        );
        assert_eq!(
            merged,
            vec![
                tailnet("Office iMac", "office-imac.tail1234.ts.net"),
                local[0].clone(),
            ]
        );
    }

    #[test]
    fn the_picker_reads_how_each_mac_was_found() {
        let json =
            serde_json::to_value(tailnet("Office iMac", "office-imac.tail1234.ts.net")).unwrap();
        assert_eq!(json["via"], "tailscale");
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
