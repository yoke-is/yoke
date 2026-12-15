//! Read-only estimates of additional agent headroom, not a scheduler or a promise.
use crate::bridge::KitchenBridge;
use crate::store::LOCAL;
use serde::Serialize;
use std::collections::BTreeSet;

// iostat reads CPU counters without walking every process. Skip its since-boot sample.
const PROBE: &str = r#"set -eu
export LC_ALL=C
sysctl -n hw.logicalcpu hw.memsize kern.memorystatus_level
/usr/sbin/iostat -n 0 -c 2 -w 1 | awk '{ for (i=1; i<=NF; i++) if ($i == "id") idle=i } /^[[:space:]]*[0-9]/ { n++; if(n == 2 && idle) print $idle }'
"#;

#[derive(Debug, Serialize)]
pub struct Host {
    pub host: String,
    pub agents: Option<u32>,
}
#[derive(Debug, Serialize)]
pub struct Estimate {
    pub hosts: Vec<Host>,
    pub agents: u32,
    pub complete: bool,
    /// About how many agents this Mac can run at once in all ([`total`]), when it could be read.
    pub total: Option<u32>,
}

const GIB: f64 = 1_073_741_824.0;

/// About how many agents a Mac with `cores` logical cores and `bytes` of memory can run at once,
/// from the hardware alone (what's free right now is [`estimate`]'s job), so it stays put while
/// the load moves:
///
/// - Memory: keep the larger of 6 GiB and a fifth of it for macOS, Yoke and the person's own
///   apps, then budget 2 GiB per agent: an agent CLI holds about 0.5–1 GiB, and the tools it
///   runs (language servers, test runners, its shells) take about as much again.
/// - CPU: keep 2 cores back for the same, and give each agent a quarter of a core: agents
///   spend most of their time waiting on the model, and multi-core builds queue for their own
///   build slots.
///
/// N = min(⌊(memory − reserve) / 2 GiB⌋, ⌊(cores − 2) × 4⌋), and at least 1. A Mac with 18
/// cores and 128 GiB: min(⌊(128 − 25.6) / 2⌋, 16 × 4) = min(51, 64) = 51.
fn total(cores: f64, bytes: f64) -> u32 {
    let gib = bytes / GIB;
    let memory = ((gib - (gib * 0.2).max(6.0)).max(0.0) / 2.0).floor();
    let cpu = ((cores - 2.0).max(0.0) * 4.0).floor();
    (memory.min(cpu) as u32).max(1)
}

/// [`total`] from a probe's output, whose first two values are the cores and the memory, in
/// the order [`PROBE`]'s `sysctl -n hw.logicalcpu hw.memsize` prints them.
fn total_from(text: &str) -> Option<u32> {
    let mut values = text.split_whitespace().map(str::parse::<f64>);
    let (cores, bytes) = (values.next()?.ok()?, values.next()?.ok()?);
    ((1.0..=4096.0).contains(&cores) && bytes.is_finite() && bytes >= 1.0)
        .then(|| total(cores, bytes))
}

fn estimate(text: &str) -> Option<u32> {
    let values: Vec<f64> = text
        .split_whitespace()
        .map(str::parse)
        .collect::<Result<_, _>>()
        .ok()?;
    if values.len() != 4 || values.iter().any(|x| !x.is_finite()) {
        return None;
    }
    let (cores, bytes, memory, idle) = (values[0], values[1], values[2], values[3]);
    if !(1.0..=4096.0).contains(&cores)
        || bytes < 1.0
        || !(0.0..=100.0).contains(&memory)
        || !(0.0..=100.0).contains(&idle)
    {
        return None;
    }
    // Reserve 20% memory headroom and 15% CPU. Budget 2 GiB and 1/4 core per
    // interactive agent; multi-core builds still use the separate build-slot gate.
    let ram = bytes / 2_147_483_648.0 * ((memory - 20.0).max(0.0) / 100.0);
    let cpu = cores * ((idle - 15.0).max(0.0) / 100.0) * 4.0;
    Some(ram.min(cpu).floor() as u32)
}

pub fn read(bridge: &KitchenBridge) -> std::io::Result<Estimate> {
    let mut hosts = BTreeSet::from([LOCAL.to_string()]);
    for project in bridge.store().load_projects()?.unwrap_or_default() {
        hosts.insert(project.kitchen.host);
    }
    // one-shot: one bounded read-only metrics probe per configured host
    let hosts = std::thread::scope(|scope| {
        let jobs: Vec<_> = hosts
            .into_iter()
            .map(|host| {
                scope.spawn(move || {
                    let out = bridge
                        .run(
                            &host,
                            None,
                            &["/bin/sh".into(), "-c".into(), PROBE.into()],
                            std::time::Duration::from_secs(10),
                        )
                        .ok()
                        .filter(|out| out.success());
                    let agents = out.as_ref().and_then(|out| estimate(&out.stdout));
                    let total = out.as_ref().and_then(|out| total_from(&out.stdout));
                    (Host { host, agents }, total)
                })
            })
            .collect();
        jobs.into_iter()
            .map(|job| job.join().expect("capacity probe thread"))
            .collect::<Vec<_>>()
    });
    let total = hosts
        .iter()
        .find(|(h, _)| h.host == LOCAL)
        .and_then(|(_, t)| *t);
    let hosts: Vec<Host> = hosts.into_iter().map(|(h, _)| h).collect();
    Ok(Estimate {
        agents: hosts.iter().filter_map(|h| h.agents).sum(),
        complete: hosts.iter().all(|h| h.agents.is_some()),
        hosts,
        total,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn headroom_respects_memory_cpu_and_pressure() {
        assert_eq!(estimate("8\n34359738368\n75\n90\n"), Some(8));
        assert_eq!(estimate("8\n34359738368\n75\n20\n"), Some(1));
        assert_eq!(estimate("8\n34359738368\n10\n90\n"), Some(0));
        assert_eq!(estimate("8\n34359738368\n75\n10\n"), Some(0));
    }
    #[test]
    fn probe_uses_the_second_cpu_sample_and_rejects_missing_samples() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        for (sample, expected) in [
            (
                " cpu load average\n us sy id 1m 5m 15m\n 22 9 69 1 1 1\n 78 22 0 1 1 1\n",
                Some(0),
            ),
            (
                " cpu load average\n us sy id 1m 5m 15m\n 22 9 69 1 1 1\n",
                None,
            ),
            (
                " disk0 cpu load average\n KB/t tps MB/s us sy id 1m 5m 15m\n 10 2 1 22 9 69 1 1 1\n 10 2 0 5 5 90 1 1 1\n",
                Some(8),
            ),
            (
                " us sy missing 1m 5m 15m\n 1 2 3 1 1 1\n 1 2 3 1 1 1\n",
                None,
            ),
        ] {
            let script = PROBE
                .replace(
                    "sysctl -n hw.logicalcpu hw.memsize kern.memorystatus_level",
                    "printf '8\\n34359738368\\n75\\n'",
                )
                .replace(
                    "/usr/sbin/iostat -n 0 -c 2 -w 1",
                    &format!("printf %s {}", crate::quote::sh_quote(sample)),
                );
            assert!(!script.contains("sysctl -n"));
            assert!(!script.contains("/usr/sbin/iostat"));
            let mut child = Command::new("/bin/sh")
                .arg("-s")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            child
                .stdin
                .take()
                .unwrap()
                .write_all(script.as_bytes())
                .unwrap();
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success());
            assert_eq!(
                estimate(&String::from_utf8(output.stdout).unwrap()),
                expected
            );
        }
    }

    #[test]
    fn the_total_is_the_tighter_of_memory_and_cores_after_their_reserves() {
        let gib = |n: f64| n * GIB;
        // 18 cores, 128 GiB: memory binds, (128 − 25.6) / 2 = 51.2.
        assert_eq!(total(18.0, gib(128.0)), 51);
        // 8 cores, 16 GiB: the 6 GiB floor on the reserve binds, (16 − 6) / 2 = 5.
        assert_eq!(total(8.0, gib(16.0)), 5);
        // 4 cores, 256 GiB: cores bind, (4 − 2) × 4 = 8.
        assert_eq!(total(4.0, gib(256.0)), 8);
        // Too small for either reserve: still one agent.
        assert_eq!(total(2.0, gib(4.0)), 1);
        // It reads the probe's cores and memory, whatever the load samples say.
        assert_eq!(total_from("18\n137438953472\n5\n0\n"), Some(51));
        assert_eq!(total_from("18 137438953472 75 90"), Some(51));
        for bad in ["", "18", "0 137438953472 75 90", "18 NaN 75 90", "x 1 2 3"] {
            assert_eq!(total_from(bad), None, "{bad}");
        }
    }

    #[test]
    fn failed_or_incomplete_samples_are_unknown_not_zero() {
        for bad in [
            "",
            "8 34359738368 75",
            "8 34359738368 75 NaN",
            "8 34359738368 75 101",
            "0 12 50 50",
            "8 12 50 50 extra",
        ] {
            assert_eq!(estimate(bad), None, "{bad}");
        }
    }
}
