//! The fleet: for every Mac Yoke reaches, its agents (working, idle, blocked), its room for
//! more right now, the tickets queued behind its agents and the tasks they hold, so the lead
//! can send work to the Mac with room. Read-only: it probes each Mac over the connection the
//! app already uses for it (this Mac's shell, SSH for the others) and starts or changes nothing.
//! Whatever can't be read shows as unknown, with why, never as zero or as a missing Mac.

use crate::bridge::{AgentState, KitchenBridge, KitchenStatus};
use crate::store::LOCAL;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

/// All of one Mac's reads (load, swarms, tasks) share this budget, so a Mac that hangs holds
/// up the fleet read by at most this long and then shows as unknown.
const PER_MAC: Duration = Duration::from_secs(60);
/// The load probe's share of it.
const LOAD_TIMEOUT: Duration = Duration::from_secs(10);

/// How many of a Mac's agents are in each runtime state, as `agentTone` in `src/agentLogic.ts`
/// colours them. The panel's task and prompt overlays aren't part of this read.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub struct Counts {
    pub working: usize,
    pub idle: usize,
    pub blocked: usize,
    /// Other states: paused, starting, exited, not taking tickets, waiting to restart.
    pub other: usize,
}

/// A task in progress whose assignee is one of the Mac's agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Claim {
    pub agent: String,
    pub id: String,
    pub title: String,
}

/// A task in progress as the tracker lists it: its id, title and assignee.
pub type Task = (String, String, String);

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
    /// Agents the Mac can run at once, from its cores and memory alone, so it stays known
    /// when the load sample is missing and `room` isn't.
    pub capacity: Option<u32>,
    pub free_memory_percent: Option<f64>,
    pub idle_cpu_percent: Option<f64>,
    /// Free disk, and what a task that builds wants, in GiB. `None` when it couldn't be read.
    pub free_disk_gib: Option<f64>,
    pub build_disk_gib: Option<f64>,
    /// `None` when the tasks couldn't be read (`claims_problem` says why) or the agents weren't.
    pub claimed: Option<Vec<Claim>>,
    pub claims_problem: Option<String>,
}

/// What the fleet read needs from each Mac. The app's bridge is one; tests use mock Macs.
/// Each read gives up by `by`.
pub trait Reach: Sync {
    /// Every Mac to read: this one and each host a project runs on.
    fn hosts(&self) -> Result<Vec<String>, String>;
    /// The capacity probe's output (`capacity::PROBE`), then a line with the free disk and what a
    /// build wants (`autoscale::disk_probe`), or `None` when it failed.
    fn load(&self, host: &str, by: Instant) -> Option<String>;
    /// The roster of each running kitchen on the Mac. One that can't be read makes the whole
    /// Mac's agents unknown: counts missing a swarm would read as complete.
    fn rosters(&self, host: &str, by: Instant) -> Result<Vec<KitchenStatus>, String>;
    /// The in-progress tasks of the projects on the Mac (any assignee). One tracker that can't
    /// be read makes the Mac's tasks unknown, as with `rosters`: a part would read as all.
    fn in_progress(&self, host: &str, by: Instant) -> Result<Vec<Task>, String>;
}

/// The tone the agents panel gives an agent, as `agentTone` decides it.
fn tally(c: &mut Counts, a: &AgentState) {
    let blocked = a.blocked.as_ref().filter(|b| match b {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    });
    if a.state == "stopped" {
        c.idle += 1;
    } else if let Some(blocked) = blocked {
        if waiting_hold(&a.state, blocked) {
            c.other += 1;
        } else {
            c.blocked += 1;
        }
    } else if a.state == "busy" {
        c.working += 1;
    } else if a.state == "idle" {
        c.idle += 1;
    } else {
        c.other += 1;
    }
}

/// Runtime recovery waits, as the panel's `notTakingTickets` and `restartsItself` decide them.
fn waiting_hold(state: &str, blocked: &Value) -> bool {
    let kind = blocked.get("kind").and_then(Value::as_str).filter(|k| {
        matches!(
            *k,
            "approval" | "startup" | "stopped" | "unclaimed" | "unconfirmed"
        )
    });
    let reason = blocked
        .as_str()
        .or_else(|| blocked.get("reason").and_then(Value::as_str))
        .unwrap_or_default()
        .to_ascii_lowercase();
    kind == Some("unclaimed")
        || (kind.is_none() && reason.contains("stopped picking up tickets"))
        || (state != "exited"
            && (kind.is_none() || kind == Some("startup"))
            && reason
                .split_once("kitchen restarts it ")
                .is_some_and(|(_, after)| after.contains("when the turn ends")))
}

/// Whether an agent takes one of the Mac's places: all do but one whose process has exited,
/// whichever count it falls in. Any other state kitchen still lists (`gone`, `starting`, not
/// taking tickets) counts as holding one, since a listed agent may still have its process:
/// room read too low sends one task elsewhere, room read too high sends it to a full Mac.
fn holds_a_place(a: &AgentState) -> bool {
    a.state != "exited"
}

/// The load probe's text without its disk line, and that line's two numbers. The disk line is the
/// only one with two.
fn split_disk(text: &str) -> (&str, Option<(f64, f64)>) {
    let last = text.trim_end().rfind('\n').map_or(0, |i| i + 1);
    let numbers: Vec<f64> = text[last..]
        .split_whitespace()
        .filter_map(|n| n.parse().ok())
        .collect();
    match numbers[..] {
        [free, build] if last > 0 => (&text[..last], Some((free, build))),
        _ => (text, None),
    }
}

fn read_mac(r: &dyn Reach, host: String) -> Mac {
    let by = Instant::now() + PER_MAC;
    let load = r.load(&host, by);
    let (text, disk) = split_disk(load.as_deref().unwrap_or(""));
    let sample = crate::capacity::sample(text);
    let mut mac = Mac {
        problem: None,
        agents: None,
        queued: None,
        room: crate::capacity::estimate(text),
        capacity: crate::capacity::capacity(text),
        free_memory_percent: sample.map(|s| s[2]),
        idle_cpu_percent: sample.map(|s| s[3]),
        free_disk_gib: disk.map(|(free, _)| free),
        build_disk_gib: disk.map(|(_, build)| build),
        claimed: None,
        claims_problem: None,
        host,
    };
    let rosters = match r.rosters(&mac.host, by) {
        Ok(rosters) => rosters,
        Err(problem) => {
            mac.problem = Some(problem);
            return mac;
        }
    };
    let (mut counts, mut queued) = (Counts::default(), 0);
    let mut names = BTreeSet::new();
    let mut places = 0u32;
    for a in rosters.iter().flat_map(|k| &k.agents) {
        tally(&mut counts, a);
        queued += a.queued.unwrap_or(0);
        names.insert(a.name.as_str());
        places += u32::from(holds_a_place(a));
    }
    (mac.agents, mac.queued) = (Some(counts), Some(queued));
    if let (Some(room), Some(cap)) = (mac.room, mac.capacity) {
        mac.room = Some(room.min(cap.saturating_sub(places)));
    }
    match r.in_progress(&mac.host, by) {
        Ok(tasks) => {
            let mut seen = BTreeSet::new();
            let mut claimed: Vec<Claim> = tasks
                .into_iter()
                .filter(|(id, _, agent)| names.contains(agent.as_str()) && seen.insert(id.clone()))
                .map(|(id, title, agent)| Claim { agent, id, title })
                .collect();
            claimed.sort_by(|a, b| (&a.agent, &a.id).cmp(&(&b.agent, &b.id)));
            mac.claimed = Some(claimed);
        }
        Err(problem) => mac.claims_problem = Some(problem),
    }
    mac
}

/// Every Mac's state, read at once, this Mac first. Fails only when the list of Macs itself
/// can't be read, since a fleet missing Macs would look complete.
pub fn read(r: &dyn Reach) -> Result<Vec<Mac>, String> {
    let mut hosts: Vec<String> = r
        .hosts()?
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    hosts.sort_by_key(|h| h != LOCAL);
    // one-shot: one bounded read-only probe per Mac
    Ok(std::thread::scope(|scope| {
        let jobs: Vec<_> = hosts
            .into_iter()
            .map(|host| scope.spawn(move || read_mac(r, host)))
            .collect();
        jobs.into_iter()
            .map(|job| job.join().expect("fleet probe thread"))
            .collect()
    }))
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
            _ => String::new(),
        };
        out.push_str(&format!("  {room}{load}\n"));
        if let (Some(free), Some(build)) = (m.free_disk_gib, m.build_disk_gib) {
            if free < build {
                out.push_str(&format!(
                    "  disk {free} GB free, needs {build} GB to build\n"
                ));
            }
        }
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
        match &m.claimed {
            None => {
                let problem = m.claims_problem.as_deref().unwrap_or("not read");
                out.push_str(&format!("  tasks claimed: unknown: {problem}\n"));
            }
            Some(claimed) if claimed.is_empty() => out.push_str("  tasks claimed: none\n"),
            Some(claimed) => {
                out.push_str(&format!("  tasks claimed: {}\n", claimed.len()));
                for c in claimed {
                    out.push_str(&format!("    {} {}: {}\n", c.agent, c.id, c.title));
                }
            }
        }
    }
    out
}

/// The time left until `by`, or an error naming the Mac once it has run out.
fn left(host: &str, by: Instant) -> Result<Duration, String> {
    let left = by.saturating_duration_since(Instant::now());
    if left.is_zero() {
        return Err(format!(
            "{host} didn't answer within {} s",
            PER_MAC.as_secs()
        ));
    }
    Ok(left)
}

/// The app's own connections to each Mac.
pub struct Live<'a>(pub &'a KitchenBridge);

impl Live<'_> {
    fn projects(&self) -> Result<Vec<crate::store::Project>, String> {
        self.0
            .store()
            .load_projects()
            .map(Option::unwrap_or_default)
            .map_err(|e| format!("couldn't read Yoke's projects: {e}"))
    }
}

impl Reach for Live<'_> {
    fn hosts(&self) -> Result<Vec<String>, String> {
        let mut hosts = vec![LOCAL.to_string()];
        hosts.extend(self.projects()?.into_iter().map(|p| p.kitchen.host));
        Ok(hosts)
    }

    fn load(&self, host: &str, by: Instant) -> Option<String> {
        let argv = [
            "/bin/sh".into(),
            "-c".into(),
            crate::autoscale::room_probe(),
        ];
        let timeout = left(host, by).ok()?.min(LOAD_TIMEOUT);
        let out = self.0.run(host, None, &argv, timeout).ok()?;
        out.success().then_some(out.stdout)
    }

    fn rosters(&self, host: &str, by: Instant) -> Result<Vec<KitchenStatus>, String> {
        let kitchens = self
            .0
            .list_kitchens_by(host, left(host, by)?)
            .map_err(|e| e.to_string())?;
        let mut rosters = Vec::new();
        for k in kitchens.into_iter().filter(|k| k.running) {
            let text = self
                .0
                .kitchen_call_within(host, &k.id, &["status"], left(host, by)?)
                .map_err(|e| e.to_string())?;
            rosters.push(crate::bridge::parse_status(&text).map_err(|e| e.to_string())?);
        }
        Ok(rosters)
    }

    fn in_progress(&self, host: &str, by: Instant) -> Result<Vec<Task>, String> {
        // Projects on one Mac often share a tracker: one read per folder is enough.
        let mut folders = BTreeMap::new();
        for p in self
            .projects()?
            .into_iter()
            .filter(|p| p.kitchen.host == host)
        {
            folders.entry(p.folder.clone()).or_insert(p);
        }
        let mut tasks = Vec::new();
        for p in folders.values() {
            let beads = crate::beads::list_within(self.0, p, left(host, by)?)
                .map_err(|e| format!("couldn't read {}'s tasks: {e}", p.name))?;
            tasks.extend(
                beads
                    .into_iter()
                    // An epic in progress isn't a task an agent holds.
                    .filter(|b| b.status == "in_progress" && b.issue_type != "epic")
                    .filter_map(|b| Some((b.id, b.title, b.assignee?))),
            );
        }
        Ok(tasks)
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

    fn counted(state: &str, blocked: serde_json::Value) -> Counts {
        let mut a = agent("ember", state, 0, false);
        a.blocked = Some(blocked);
        let mut counts = Counts::default();
        tally(&mut counts, &a);
        counts
    }

    #[test]
    fn agents_not_taking_tickets_wait_instead_of_counting_as_blocked() {
        for blocked in [
            serde_json::json!("Claude stopped picking up tickets; ticket requeued."),
            serde_json::json!({"reason": "Claude STOPPED PICKING UP TICKETS"}),
            serde_json::json!({"kind": "unclaimed", "reason": "New runtime wording"}),
            serde_json::json!({"kind": "future", "reason": "Claude stopped picking up tickets"}),
        ] {
            assert_eq!(
                counted("busy", blocked.clone()),
                Counts {
                    other: 1,
                    ..Counts::default()
                },
                "{blocked}"
            );
        }
    }

    #[test]
    fn agents_that_restart_after_their_turn_wait_instead_of_counting_as_blocked() {
        for blocked in [
            serde_json::json!("Kitchen restarts it automatically when the turn ends."),
            serde_json::json!({"kind": "startup", "reason": "Kitchen restarts it when the turn ends."}),
            serde_json::json!({"kind": "future", "reason": "KITCHEN RESTARTS IT automatically\nWHEN THE TURN ENDS"}),
        ] {
            assert_eq!(
                counted("blocked", blocked.clone()),
                Counts {
                    other: 1,
                    ..Counts::default()
                },
                "{blocked}"
            );
        }
    }

    #[test]
    fn exited_agents_waiting_for_their_turn_need_a_restart() {
        for blocked in [
            serde_json::json!("Kitchen restarts it automatically when the turn ends."),
            serde_json::json!({"kind": "startup", "reason": "Kitchen restarts it when the turn ends."}),
        ] {
            assert_eq!(
                counted("exited", blocked.clone()),
                Counts {
                    blocked: 1,
                    ..Counts::default()
                },
                "{blocked}"
            );
        }
    }

    #[test]
    fn stopped_agents_are_idle_even_when_kitchen_holds_them() {
        for kind in ["approval", "unclaimed", "startup"] {
            assert_eq!(
                counted("stopped", serde_json::json!({"kind": kind})),
                Counts {
                    idle: 1,
                    ..Counts::default()
                }
            );
        }
    }

    #[test]
    fn a_hold_needing_an_answer_still_counts_as_blocked() {
        for blocked in [
            serde_json::json!({"kind": "approval", "reason": "Stopped picking up tickets; Kitchen restarts it when the turn ends"}),
            serde_json::json!({"kind": "startup", "reason": "Stopped picking up tickets"}),
            serde_json::json!({"kind": "startup", "reason": "Its interrupted turn was never seen to end"}),
            serde_json::json!({"kind": "startup", "reason": "Needs a restart when the turn ends"}),
            serde_json::json!({"kind": "unconfirmed", "reason": "Kitchen restarts it when the turn ends"}),
            serde_json::json!({"kind": "stopped", "reason": "Stopped picking up tickets"}),
            serde_json::json!(true),
            serde_json::json!({}),
        ] {
            assert_eq!(
                counted("busy", blocked.clone()),
                Counts {
                    blocked: 1,
                    ..Counts::default()
                },
                "{blocked}"
            );
        }
    }

    #[test]
    fn empty_hold_values_leave_the_agent_working_as_in_the_panel() {
        for blocked in [
            serde_json::json!(null),
            serde_json::json!(false),
            serde_json::json!(0),
            serde_json::json!(""),
        ] {
            assert_eq!(
                counted("busy", blocked),
                Counts {
                    working: 1,
                    ..Counts::default()
                }
            );
        }
    }

    struct MockMac {
        load: Option<String>,
        rosters: Result<Vec<Vec<AgentState>>, String>,
        tasks: Result<Vec<(&'static str, &'static str, &'static str)>, &'static str>,
    }

    struct Mock(BTreeMap<&'static str, MockMac>);

    impl Reach for Mock {
        fn hosts(&self) -> Result<Vec<String>, String> {
            // Out of order and repeated, as projects list them.
            let mut h: Vec<String> = self.0.keys().rev().map(|s| s.to_string()).collect();
            h.extend(h.clone());
            Ok(h)
        }
        fn load(&self, host: &str, _: Instant) -> Option<String> {
            self.0[host].load.clone()
        }
        fn rosters(&self, host: &str, _: Instant) -> Result<Vec<KitchenStatus>, String> {
            self.0[host].rosters.clone().map(|ks| {
                ks.into_iter()
                    .map(|agents| KitchenStatus {
                        awaiting_release: None,
                        kitchen_id: "k".into(),
                        agents,
                    })
                    .collect()
            })
        }
        fn in_progress(&self, host: &str, _: Instant) -> Result<Vec<Task>, String> {
            let tasks = self.0[host].tasks.clone().map_err(str::to_string)?;
            Ok(tasks
                .iter()
                .map(|(i, t, a)| (i.to_string(), t.to_string(), a.to_string()))
                .collect())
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
                    tasks: Ok(vec![
                        ("yoke-2", "Fleet view", "ember"),
                        ("yoke-1", "Counts", "ember"),
                        ("yoke-1", "Counts", "ember"),
                        // Held by an agent on another Mac: not this Mac's claim.
                        ("yoke-3", "Elsewhere", "ph-1"),
                    ]),
                },
            ),
            (
                "imac",
                MockMac {
                    load: load(8, 32, 75, 90),
                    rosters: Ok(vec![vec![
                        agent("ph-1", "idle", 0, false),
                        // Gone, but kitchen still lists it: it counts, and frees no place.
                        agent("ph-2", "gone", 0, false),
                        // Its process ended: it counts as the panel shows it, holding no place.
                        agent("ph-3", "exited", 0, false),
                    ]]),
                    tasks: Ok(vec![("yoke-3", "Elsewhere", "ph-1")]),
                },
            ),
            (
                "mini",
                MockMac {
                    load: None,
                    rosters: Err("Connection timed out".into()),
                    tasks: Ok(vec![]),
                },
            ),
            (
                "studio",
                MockMac {
                    load: load(8, 32, 75, 90),
                    rosters: Ok(vec![vec![agent("st-1", "busy", 0, false)]]),
                    tasks: Err("couldn't read yoke's tasks: bd timed out"),
                },
            ),
        ]))
    }

    #[test]
    fn reads_every_mac_once_this_mac_first() {
        let macs = read(&fleet()).unwrap();
        let hosts: Vec<&str> = macs.iter().map(|m| m.host.as_str()).collect();
        assert_eq!(hosts, [LOCAL, "imac", "mini", "studio"]);
    }

    #[test]
    fn a_list_of_macs_that_cant_be_read_fails_the_read() {
        struct NoProjects;
        impl Reach for NoProjects {
            fn hosts(&self) -> Result<Vec<String>, String> {
                Err("couldn't read Yoke's projects: denied".into())
            }
            fn load(&self, _: &str, _: Instant) -> Option<String> {
                unreachable!()
            }
            fn rosters(&self, _: &str, _: Instant) -> Result<Vec<KitchenStatus>, String> {
                unreachable!()
            }
            fn in_progress(&self, _: &str, _: Instant) -> Result<Vec<Task>, String> {
                unreachable!()
            }
        }
        assert_eq!(
            read(&NoProjects),
            Err("couldn't read Yoke's projects: denied".into())
        );
    }

    #[test]
    fn counts_agents_as_the_agents_panel_colours_them() {
        let macs = read(&fleet()).unwrap();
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
        assert_eq!(
            macs[1].agents.clone().unwrap(),
            Counts {
                working: 0,
                idle: 1,
                blocked: 0,
                other: 2
            }
        );
    }

    #[test]
    fn the_fleet_read_and_text_keep_waiting_agents_out_of_the_blocked_count() {
        let mut f = fleet();
        let mut unclaimed = agent("ember", "busy", 2, false);
        unclaimed.blocked = Some(serde_json::json!({"kind": "unclaimed"}));
        let mut restarting = agent("birch", "blocked", 1, false);
        restarting.blocked = Some(serde_json::json!({
            "kind": "startup", "reason": "Kitchen restarts it when the turn ends."
        }));
        f.0.get_mut(LOCAL).unwrap().rosters = Ok(vec![
            vec![agent("sous", "busy", 0, false), unclaimed],
            vec![
                restarting,
                agent("vale", "stopped", 1, true),
                agent("hazel", "idle", 0, true),
            ],
        ]);
        let macs = read(&f).unwrap();
        assert_eq!(
            macs[0].agents,
            Some(Counts {
                working: 1,
                idle: 1,
                blocked: 1,
                other: 2
            })
        );
        let shown = text(&macs);
        assert!(
            shown.contains(
                "  agents: 1 working, 1 idle, 1 blocked, 2 paused or other; 4 tickets queued\n"
            ),
            "{shown}"
        );
    }

    #[test]
    fn room_comes_from_each_macs_own_load() {
        let macs = read(&fleet()).unwrap();
        assert_eq!(macs[0].capacity, Some(18));
        assert_eq!(macs[0].free_memory_percent, Some(60.0));
        assert_eq!(macs[0].idle_cpu_percent, Some(50.0));
        assert_eq!(macs[0].room, Some(12));
        // Headroom says 8, but the Mac runs about 6 and two of its agents hold places.
        assert_eq!(macs[1].capacity, Some(6));
        assert_eq!(macs[1].room, Some(4));
    }

    #[test]
    fn a_disk_too_full_to_build_on_is_said_and_one_with_room_is_not() {
        let mut f = fleet();
        let imac = f.0.get_mut("imac").unwrap();
        let load = imac.load.clone().unwrap();
        imac.load = Some(format!("{}\n15 20\n", load.trim_end()));
        let macs = read(&f).unwrap();
        assert_eq!(macs[1].free_disk_gib, Some(15.0));
        assert_eq!(macs[1].room, Some(4), "the load still reads as before");
        assert!(
            text(&macs).contains("CPU 90% idle\n  disk 15 GB free, needs 20 GB to build\n"),
            "{}",
            text(&macs)
        );
        f.0.get_mut("imac").unwrap().load = Some(format!("{}\n20 20\n", load.trim_end()));
        assert!(!text(&read(&f).unwrap()).contains("disk"));
    }

    #[test]
    fn a_load_that_doesnt_parse_leaves_room_unknown_and_capacity_known() {
        let mut f = fleet();
        f.0.get_mut("imac").unwrap().load = Some(format!("8 {} 40", 32 * GIB));
        let imac = &read(&f).unwrap()[1];
        assert_eq!(
            (imac.room, imac.free_memory_percent, imac.idle_cpu_percent),
            (None, None, None)
        );
        assert_eq!(imac.capacity, Some(6));
    }

    #[test]
    fn claims_are_the_macs_own_agents_tasks_once_each() {
        let macs = read(&fleet()).unwrap();
        let ids: Vec<(&str, &str)> = macs[0]
            .claimed
            .iter()
            .flatten()
            .map(|c| (c.agent.as_str(), c.id.as_str()))
            .collect();
        assert_eq!(ids, [("ember", "yoke-1"), ("ember", "yoke-2")]);
        assert_eq!(macs[1].claimed.as_ref().map(Vec::len), Some(1));
    }

    #[test]
    fn a_mac_that_doesnt_answer_is_unknown_not_empty() {
        let macs = read(&fleet()).unwrap();
        let mini = &macs[2];
        assert_eq!(mini.problem.as_deref(), Some("Connection timed out"));
        assert_eq!((mini.room, mini.capacity), (None, None));
        assert_eq!(
            (&mini.agents, mini.queued, &mini.claimed),
            (&None, None, &None)
        );
        let shown = text(&macs);
        assert!(shown.contains("mini\n  room unknown (its load couldn't be read)\n  agents unknown: Connection timed out\n"), "{shown}");
    }

    #[test]
    fn tasks_that_cant_be_read_are_unknown_not_none() {
        let macs = read(&fleet()).unwrap();
        let studio = &macs[3];
        assert_eq!(studio.claimed, None);
        let shown = text(&macs);
        assert!(shown.contains("studio\n  room for about 5 more (runs about 6), memory 75% free, CPU 90% idle\n  agents: 1 working, 0 idle; 0 tickets queued\n  tasks claimed: unknown: couldn't read yoke's tasks: bd timed out\n"), "{shown}");
    }

    #[test]
    fn text_lists_each_macs_state() {
        let shown = text(&read(&fleet()).unwrap());
        assert!(
            shown.starts_with("This Mac\n  room for about 12 more (runs about 18), "),
            "{shown}"
        );
        assert!(shown.contains("memory 60% free, CPU 50% idle\n  agents: 2 working, 2 idle, 1 blocked, 1 paused or other; 3 tickets queued\n  tasks claimed: 2\n    ember yoke-1: Counts\n    ember yoke-2: Fleet view\n"), "{shown}");
        assert!(shown.contains("imac\n  room for about 4 more (runs about 6), memory 75% free, CPU 90% idle\n  agents: 0 working, 1 idle, 2 paused or other; 0 tickets queued\n  tasks claimed: 1\n    ph-1 yoke-3: Elsewhere\n"), "{shown}");
    }

    #[test]
    fn json_says_unknown_tasks_with_why() {
        let macs = read(&fleet()).unwrap();
        let studio = serde_json::to_value(&macs[3]).unwrap();
        assert_eq!(studio["claimed"], serde_json::Value::Null);
        assert_eq!(
            studio["claims_problem"],
            "couldn't read yoke's tasks: bd timed out"
        );
        let mini = serde_json::to_value(&macs[2]).unwrap();
        assert_eq!(
            (&mini["agents"], &mini["queued"]),
            (&serde_json::Value::Null, &serde_json::Value::Null)
        );
        assert_eq!(mini["problem"], "Connection timed out");
        let here = serde_json::to_value(&macs[0]).unwrap();
        assert_eq!(
            here["claimed"][0],
            serde_json::json!({"agent": "ember", "id": "yoke-1", "title": "Counts"})
        );
        assert_eq!(here["claims_problem"], serde_json::Value::Null);
    }

    #[test]
    fn a_mac_out_of_time_says_so() {
        let past = Instant::now() - Duration::from_secs(1);
        assert_eq!(
            left("imac", past),
            Err("imac didn't answer within 60 s".into())
        );
        assert!(left("imac", Instant::now() + Duration::from_secs(5)).is_ok());
    }
}
