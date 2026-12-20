//! The fleet: for every Mac Yoke reaches, its agents (working, idle, blocked), its room for
//! more right now, the tickets queued behind its agents and the tasks they hold, so the lead
//! can send work to the Mac with room. Read-only: it probes each Mac over the connection the
//! app already uses for it (this Mac's shell, SSH for the others) and starts or changes nothing.

use crate::bridge::{AgentState, KitchenBridge, KitchenStatus};
use crate::store::LOCAL;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

/// How long one Mac's probe may take before the Mac reads as not answering.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// How many of a Mac's agents are in each state, in the words and colours the agents panel
/// uses (`agentTone` in `src/agentLogic.ts`), so the counts match what the window shows.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct Counts {
    pub working: usize,
    pub idle: usize,
    pub blocked: usize,
    /// Anything else kitchen reports: paused, starting, gone, not taking tickets.
    pub other: usize,
}

/// A task in progress whose assignee is one of the Mac's agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Claim {
    pub agent: String,
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Mac {
    /// `local` for this Mac, else the host as the project stores it.
    pub host: String,
    /// Why the Mac's agents couldn't be read; `None` when they were.
    pub problem: Option<String>,
    /// `None` when the agents couldn't be read: unknown, never zero.
    pub agents: Option<Counts>,
    /// Tickets waiting behind the agents' active ones; `None` with `agents`.
    pub queued: Option<u64>,
    /// Room for more agents now: the headroom free memory and idle CPU leave (`capacity`),
    /// and never more than the Mac runs at once less the agents it has. `None` when the Mac's
    /// load couldn't be read.
    pub room: Option<u32>,
    /// Agents the Mac can run at once, from its cores and memory.
    pub capacity: Option<u32>,
    pub free_memory_percent: Option<f64>,
    pub idle_cpu_percent: Option<f64>,
    pub claimed: Vec<Claim>,
}

/// What the fleet read needs from each Mac. The app's bridge is one; tests use mock Macs.
pub trait Reach: Sync {
    /// Every Mac to read: this one and each host a project runs on.
    fn hosts(&self) -> Vec<String>;
    /// The capacity probe's output (`capacity::PROBE`), or `None` when it failed.
    fn load(&self, host: &str) -> Option<String>;
    /// The roster of each running kitchen on the Mac.
    fn rosters(&self, host: &str) -> Result<Vec<KitchenStatus>, String>;
    /// The in-progress tasks of the projects on the Mac (any assignee).
    fn in_progress(&self, host: &str) -> Vec<(String, String, String)>;
}

/// The tone the agents panel gives an agent, as `agentTone` decides it.
fn tally(c: &mut Counts, a: &AgentState) {
    if a.blocked.is_some() {
        c.blocked += 1;
    } else if a.state == "busy" {
        c.working += 1;
    } else if matches!(a.state.as_str(), "idle" | "stopped") {
        c.idle += 1;
    } else {
        c.other += 1;
    }
}

/// The capacity probe's free memory % and idle CPU % (its third and fourth numbers).
fn load_parts(text: &str) -> (Option<f64>, Option<f64>) {
    let v: Vec<Option<f64>> = text
        .split_whitespace()
        .map(|s| s.parse().ok().filter(|x: &f64| x.is_finite()))
        .collect();
    let pct = |i: usize| {
        v.get(i)
            .copied()
            .flatten()
            .filter(|x| (0.0..=100.0).contains(x))
    };
    if v.len() != 4 {
        return (pct(2), None);
    }
    (pct(2), pct(3))
}

fn read_mac(r: &dyn Reach, host: String) -> Mac {
    let load = r.load(&host);
    let text = load.as_deref().unwrap_or("");
    let (free_memory_percent, idle_cpu_percent) = load_parts(text);
    let mut mac = Mac {
        problem: None,
        agents: None,
        queued: None,
        room: crate::capacity::estimate(text),
        capacity: crate::capacity::capacity(text),
        free_memory_percent,
        idle_cpu_percent,
        claimed: Vec::new(),
        host,
    };
    let rosters = match r.rosters(&mac.host) {
        Ok(rosters) => rosters,
        Err(problem) => {
            mac.problem = Some(problem);
            return mac;
        }
    };
    let (mut counts, mut queued) = (Counts::default(), 0);
    let mut names = BTreeSet::new();
    let mut running = 0u32;
    for a in rosters.iter().flat_map(|k| &k.agents) {
        tally(&mut counts, a);
        queued += a.queued.unwrap_or(0);
        names.insert(a.name.as_str());
        running += u32::from(a.state != "exited");
    }
    (mac.agents, mac.queued) = (Some(counts), Some(queued));
    if let (Some(room), Some(cap)) = (mac.room, mac.capacity) {
        mac.room = Some(room.min(cap.saturating_sub(running)));
    }
    let mut seen = BTreeSet::new();
    for (id, title, agent) in r.in_progress(&mac.host) {
        if names.contains(agent.as_str()) && seen.insert(id.clone()) {
            mac.claimed.push(Claim { agent, id, title });
        }
    }
    mac.claimed
        .sort_by(|a, b| (&a.agent, &a.id).cmp(&(&b.agent, &b.id)));
    mac
}

/// Every Mac's state, read at once, this Mac first.
pub fn read(r: &dyn Reach) -> Vec<Mac> {
    let mut hosts: Vec<String> = r
        .hosts()
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    hosts.sort_by_key(|h| h != LOCAL);
    // one-shot: one bounded read-only probe per Mac
    std::thread::scope(|scope| {
        let jobs: Vec<_> = hosts
            .into_iter()
            .map(|host| scope.spawn(move || read_mac(r, host)))
            .collect();
        jobs.into_iter()
            .map(|job| job.join().expect("fleet probe thread"))
            .collect()
    })
}

fn plural(n: usize, one: &str) -> String {
    format!("{n} {one}{}", if n == 1 { "" } else { "s" })
}

/// The fleet as plain lines, one block per Mac, for the lead to read.
pub fn text(macs: &[Mac]) -> String {
    let mut out = String::new();
    for m in macs {
        let name = if m.host == LOCAL { "This Mac" } else { &m.host };
        out.push_str(name);
        out.push('\n');
        let room = match (m.room, m.capacity) {
            (Some(room), Some(cap)) => format!("room for about {room} more (runs about {cap})"),
            (Some(room), None) => format!("room for about {room} more"),
            _ => "room unknown (its load couldn't be read)".to_string(),
        };
        let load = match (m.free_memory_percent, m.idle_cpu_percent) {
            (Some(mem), Some(cpu)) => format!(", memory {mem:.0}% free, CPU {cpu:.0}% idle"),
            (Some(mem), None) => format!(", memory {mem:.0}% free"),
            _ => String::new(),
        };
        out.push_str(&format!("  {room}{load}\n"));
        let (Some(c), None) = (&m.agents, &m.problem) else {
            let problem = m.problem.as_deref().unwrap_or("not read");
            out.push_str(&format!("  agents unknown: {problem}\n"));
            continue;
        };
        let mut parts = vec![format!("{} working", c.working), format!("{} idle", c.idle)];
        if c.blocked > 0 {
            parts.push(format!("{} blocked", c.blocked));
        }
        if c.other > 0 {
            parts.push(format!("{} paused or other", c.other));
        }
        out.push_str(&format!(
            "  agents: {}; {} queued\n",
            parts.join(", "),
            plural(m.queued.unwrap_or(0) as usize, "ticket")
        ));
        if m.claimed.is_empty() {
            out.push_str("  tasks claimed: none\n");
        } else {
            out.push_str(&format!("  tasks claimed: {}\n", m.claimed.len()));
            for c in &m.claimed {
                out.push_str(&format!("    {} {}: {}\n", c.agent, c.id, c.title));
            }
        }
    }
    out
}

/// The app's own connections to each Mac.
pub struct Live<'a>(pub &'a KitchenBridge);

impl Reach for Live<'_> {
    fn hosts(&self) -> Vec<String> {
        let mut hosts = vec![LOCAL.to_string()];
        hosts.extend(
            self.0
                .store()
                .load_projects()
                .ok()
                .flatten()
                .unwrap_or_default()
                .into_iter()
                .map(|p| p.kitchen.host),
        );
        hosts
    }

    fn load(&self, host: &str) -> Option<String> {
        let argv = ["/bin/sh".into(), "-c".into(), crate::capacity::PROBE.into()];
        let out = self.0.run(host, None, &argv, PROBE_TIMEOUT).ok()?;
        out.success().then_some(out.stdout)
    }

    fn rosters(&self, host: &str) -> Result<Vec<KitchenStatus>, String> {
        let kitchens = self.0.list_kitchens(host).map_err(|e| e.to_string())?;
        kitchens
            .into_iter()
            .filter(|k| k.running)
            .map(|k| {
                let text = self
                    .0
                    .kitchen_call(host, &k.id, &["status"])
                    .map_err(|e| e.to_string())?;
                crate::bridge::parse_status(&text).map_err(|e| e.to_string())
            })
            .collect()
    }

    fn in_progress(&self, host: &str) -> Vec<(String, String, String)> {
        let projects = self
            .0
            .store()
            .load_projects()
            .ok()
            .flatten()
            .unwrap_or_default();
        // Projects on one Mac often share a tracker: one read per folder is enough.
        let mut folders = BTreeMap::new();
        for p in projects.into_iter().filter(|p| p.kitchen.host == host) {
            folders.entry(p.folder.clone()).or_insert(p);
        }
        folders
            .values()
            .filter_map(|p| crate::beads::list(self.0, p).ok())
            .flatten()
            .filter(|b| b.status == "in_progress")
            .filter_map(|b| Some((b.id, b.title, b.assignee?)))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1_073_741_824;

    fn agent(name: &str, state: &str, queued: u64, blocked: bool) -> AgentState {
        serde_json::from_value(serde_json::json!({
            "name": name, "role": "cook", "state": state, "queued": queued,
            "blocked": if blocked { serde_json::json!("held") } else { serde_json::Value::Null },
        }))
        .unwrap()
    }

    struct MockMac {
        load: Option<String>,
        rosters: Result<Vec<Vec<AgentState>>, String>,
        tasks: Vec<(&'static str, &'static str, &'static str)>,
    }

    struct Mock(BTreeMap<&'static str, MockMac>);

    impl Reach for Mock {
        fn hosts(&self) -> Vec<String> {
            // Out of order and repeated, as projects list them.
            let mut h: Vec<String> = self.0.keys().rev().map(|s| s.to_string()).collect();
            h.extend(h.clone());
            h
        }
        fn load(&self, host: &str) -> Option<String> {
            self.0[host].load.clone()
        }
        fn rosters(&self, host: &str) -> Result<Vec<KitchenStatus>, String> {
            self.0[host].rosters.clone().map(|ks| {
                ks.into_iter()
                    .map(|agents| KitchenStatus {
                        kitchen_id: "k".into(),
                        agents,
                    })
                    .collect()
            })
        }
        fn in_progress(&self, host: &str) -> Vec<(String, String, String)> {
            self.0[host]
                .tasks
                .iter()
                .map(|(i, t, a)| (i.to_string(), t.to_string(), a.to_string()))
                .collect()
        }
    }

    fn load(cores: u64, gib: u64, free: u32, idle: u32) -> Option<String> {
        Some(format!("{cores}\n{}\n{free}\n{idle}\n", gib * GIB))
    }

    fn fleet() -> Mock {
        Mock(BTreeMap::from([
            (
                LOCAL,
                MockMac {
                    load: load(18, 128, 60, 50),
                    rosters: Ok(vec![
                        vec![
                            agent("ember", "busy", 2, false),
                            agent("birch", "idle", 0, false),
                        ],
                        vec![
                            agent("sous", "busy", 1, false),
                            agent("hazel", "busy", 0, true),
                            agent("moss", "paused", 0, false),
                            agent("vale", "stopped", 0, false),
                        ],
                    ]),
                    tasks: vec![
                        ("yoke-2", "Fleet view", "ember"),
                        ("yoke-1", "Counts", "ember"),
                        ("yoke-1", "Counts", "ember"),
                        // Held by an agent on another Mac: not this Mac's claim.
                        ("yoke-3", "Elsewhere", "ph-1"),
                    ],
                },
            ),
            (
                "imac",
                MockMac {
                    load: load(8, 32, 75, 90),
                    rosters: Ok(vec![vec![agent("ph-1", "idle", 0, false)]]),
                    tasks: vec![("yoke-3", "Elsewhere", "ph-1")],
                },
            ),
            (
                "mini",
                MockMac {
                    load: None,
                    rosters: Err("Connection timed out".into()),
                    tasks: vec![],
                },
            ),
        ]))
    }

    #[test]
    fn reads_every_mac_once_this_mac_first() {
        let macs = read(&fleet());
        let hosts: Vec<&str> = macs.iter().map(|m| m.host.as_str()).collect();
        assert_eq!(hosts, [LOCAL, "imac", "mini"]);
    }

    #[test]
    fn counts_agents_as_the_agents_panel_colours_them() {
        let macs = read(&fleet());
        assert_eq!(
            macs[0].agents.clone().unwrap(),
            Counts {
                working: 2,
                idle: 2,
                blocked: 1,
                other: 1
            }
        );
        assert_eq!(macs[0].queued, Some(3));
        assert_eq!(macs[1].agents.as_ref().unwrap().idle, 1);
    }

    #[test]
    fn room_comes_from_each_macs_own_load() {
        let macs = read(&fleet());
        assert_eq!(macs[0].capacity, Some(18));
        assert_eq!(macs[0].free_memory_percent, Some(60.0));
        assert_eq!(macs[0].idle_cpu_percent, Some(50.0));
        // Headroom says 8, but the Mac runs about 6 and already has 1.
        assert_eq!(macs[1].room, Some(5));
        assert_eq!(macs[0].room, Some(12));
        assert_eq!(macs[1].capacity, Some(6));
    }

    #[test]
    fn claims_are_the_macs_own_agents_tasks_once_each() {
        let macs = read(&fleet());
        let ids: Vec<(&str, &str)> = macs[0]
            .claimed
            .iter()
            .map(|c| (c.agent.as_str(), c.id.as_str()))
            .collect();
        assert_eq!(ids, [("ember", "yoke-1"), ("ember", "yoke-2")]);
        assert_eq!(macs[1].claimed.len(), 1);
    }

    #[test]
    fn a_mac_that_doesnt_answer_is_unknown_not_empty() {
        let macs = read(&fleet());
        let mini = &macs[2];
        assert_eq!(mini.problem.as_deref(), Some("Connection timed out"));
        assert_eq!((mini.room, mini.capacity), (None, None));
        assert_eq!((&mini.agents, mini.queued), (&None, None));
        let shown = text(&macs);
        assert!(shown.contains("mini\n  room unknown (its load couldn't be read)\n  agents unknown: Connection timed out\n"), "{shown}");
        assert!(!shown.contains("mini\n  room unknown (its load couldn't be read)\n  agents: 0"));
    }

    #[test]
    fn text_lists_each_macs_state() {
        let shown = text(&read(&fleet()));
        assert!(shown.starts_with("This Mac\n  room for about "), "{shown}");
        assert!(shown.contains("memory 60% free, CPU 50% idle\n  agents: 2 working, 2 idle, 1 blocked, 1 paused or other; 3 tickets queued\n  tasks claimed: 2\n    ember yoke-1: Counts\n    ember yoke-2: Fleet view\n"), "{shown}");
        assert!(shown.contains("imac\n  room for about 5 more (runs about 6), memory 75% free, CPU 90% idle\n  agents: 0 working, 1 idle; 0 tickets queued\n  tasks claimed: 1\n"), "{shown}");
    }

    #[test]
    fn a_load_missing_its_cpu_sample_keeps_memory_and_capacity() {
        let (mem, cpu) = load_parts(&format!("18 {} 40", 128 * GIB));
        assert_eq!((mem, cpu), (Some(40.0), None));
        assert_eq!(load_parts(""), (None, None));
        assert_eq!(load_parts("8 1 150 20"), (None, Some(20.0)));
    }
}
