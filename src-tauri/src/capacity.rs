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
                    let agents = bridge
                        .run(
                            &host,
                            None,
                            &["/bin/sh".into(), "-c".into(), PROBE.into()],
                            std::time::Duration::from_secs(10),
                        )
                        .ok()
                        .filter(|out| out.success())
                        .and_then(|out| estimate(&out.stdout));
                    Host { host, agents }
                })
            })
            .collect();
        jobs.into_iter()
            .map(|job| job.join().expect("capacity probe thread"))
            .collect::<Vec<_>>()
    });
    Ok(Estimate {
        agents: hosts.iter().filter_map(|h| h.agents).sum(),
        complete: hosts.iter().all(|h| h.agents.is_some()),
        hosts,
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
