use super::*;
use crate::bridge::{AgentState, KitchenStatus};
use crate::store::KitchenRef;
use std::time::Instant;

const NOW: u64 = 10_000_000_000;

/// Macs that answer with agents in the states given, or with why they don't. An agent is in swarm
/// `k`, or in the one named before its state (`k2:busy`).
struct Macs(Vec<(&'static str, Result<Vec<&'static str>, &'static str>)>);

impl Reach for Macs {
    fn hosts(&self) -> Result<Vec<String>, String> {
        unreachable!("the projects say which Macs there are")
    }
    fn load(&self, _: &str, _: Instant) -> Option<String> {
        unreachable!("only the agents are read")
    }
    fn rosters(&self, host: &str, _: Instant) -> Result<Vec<KitchenStatus>, String> {
        let found = self.0.iter().find(|(h, _)| *h == host).expect("asked");
        let agents = found.1.clone().map_err(String::from)?;
        let agent = |state: &&str| -> AgentState {
            serde_json::from_value(serde_json::json!({"name": "zqxv", "state": state})).unwrap()
        };
        let mut swarms: BTreeMap<&str, Vec<AgentState>> = BTreeMap::new();
        for a in &agents {
            let (swarm, state) = a.split_once(':').unwrap_or(("k", *a));
            swarms.entry(swarm).or_default().push(agent(&state));
        }
        let status = |(id, agents): (&str, _)| KitchenStatus {
            awaiting_release: None,
            kitchen_id: id.into(),
            agents,
        };
        Ok(swarms.into_iter().map(status).collect())
    }
    fn in_progress(&self, _: &str, _: Instant) -> Result<Vec<crate::fleet::Task>, String> {
        unreachable!("only the agents are read")
    }
}

fn project(name: &str, host: &str, remote_agent: Option<bool>) -> Project {
    Project {
        id: name.into(),
        name: name.into(),
        folder: "/Users/me/app".into(),
        kitchen: KitchenRef {
            host: host.into(),
            name: "k".into(),
        },
        chief: String::new(),
        subtitle: String::new(),
        remote_agent,
        improving: false,
    }
}

fn counts(working: usize, idle: usize) -> Counts {
    Counts {
        working,
        idle,
        ..Counts::default()
    }
}

fn mac(name: &str, agents: Option<Counts>) -> Mac {
    Mac {
        name: name.into(),
        agents,
        role: None,
        by_hand: false,
        here: false,
        others: None,
        swarms: None,
    }
}

#[test]
fn each_mac_yoke_reaches_is_listed_once_with_its_counts_and_never_its_address() {
    let d = tempfile::tempdir().unwrap();
    let macs = Macs(vec![
        (LOCAL, Ok(vec!["busy", "idle"])),
        ("sam@studio-mini.local", Ok(vec![])),
        ("sam@10.1.2.3", Err("sam@10.1.2.3 didn't answer")),
        ("attic", Ok(vec!["busy"])),
    ]);
    let projects = [
        project("app", LOCAL, None),
        project("site", "sam@studio-mini.local", None),
        project("shop", "sam@studio-mini.local", None),
        project("old", "sam@10.1.2.3", None),
        project("docs", "attic", None),
        project("Attic iMac", "attic", Some(true)),
    ];
    read(d.path(), &macs, &projects, "Sam's  MacBook\n", Some(3), NOW).unwrap();
    let (yoke, own) = own(d.path(), Some(("attic", "k")), NOW);
    assert!(!yoke.is_empty());
    let attic = Mac {
        here: true,
        others: Some(counts(0, 0)),
        ..mac("Attic iMac", Some(counts(1, 0)))
    };
    assert_eq!(
        own,
        [
            // Its node's three agents count with its swarm's.
            mac("Sam's MacBook", Some(counts(4, 1))),
            attic,
            mac("Another Mac", None),
            // No agents, still there.
            mac("studio-mini", Some(counts(0, 0))),
        ]
    );
    let sent = serde_json::to_string(&own).unwrap();
    for hidden in ["sam@", "10.1.2.3", ".local", "zqxv"] {
        assert!(!sent.contains(hidden), "{hidden} in {sent}");
    }
    // The same Yoke keeps its word from one read to the next.
    read(d.path(), &macs, &projects, "Sam's MacBook", Some(0), NOW).unwrap();
    assert_eq!(super::own(d.path(), None, NOW).0, yoke);
}

#[test]
fn a_mac_without_the_swarm_engine_has_no_agents_but_another_one_is_unknown() {
    let d = tempfile::tempdir().unwrap();
    let missing = "tool not found: kitchen";
    let macs = Macs(vec![(LOCAL, Err(missing)), ("attic", Err(missing))]);
    let projects = [project("docs", "attic", None)];
    read(d.path(), &macs, &projects, "Mini", Some(0), NOW).unwrap();
    assert_eq!(
        own(d.path(), None, NOW).1,
        [mac("Mini", Some(counts(0, 0))), mac("attic", None)]
    );
}

#[test]
fn a_mac_whose_node_doesnt_say_what_it_runs_is_unknown_not_empty() {
    let d = tempfile::tempdir().unwrap();
    let macs = Macs(vec![(LOCAL, Ok(vec!["busy"]))]);
    read(d.path(), &macs, &[], "Mini", None, NOW).unwrap();
    assert_eq!(own(d.path(), None, NOW).1, [mac("Mini", None)]);
}

#[test]
fn a_mac_that_only_joined_projects_counts_its_nodes_agents() {
    let d = tempfile::tempdir().unwrap();
    let bridge =
        crate::bridge::KitchenBridge::open_unresolved(crate::store::Store::new(d.path().into()));
    bridge.set_guest(true);
    let live = crate::fleet::Live(&bridge);
    read(d.path(), &live, &[], "Mini", Some(2), NOW).unwrap();
    assert_eq!(
        own(d.path(), None, NOW).1,
        [mac("Mini", Some(counts(2, 0)))]
    );
}

#[test]
fn the_first_read_is_due_at_once_and_the_next_five_minutes_later() {
    let d = tempfile::tempdir().unwrap();
    assert!(due(d.path(), NOW));
    read(
        d.path(),
        &Macs(vec![(LOCAL, Ok(vec![]))]),
        &[],
        "Mini",
        Some(0),
        NOW,
    )
    .unwrap();
    assert!(!due(d.path(), NOW + 5 * 60_000 - 1));
    assert!(due(d.path(), NOW + 5 * 60_000));
}

#[test]
fn counts_hold_until_the_first_yoke_heard_goes_quiet() {
    let mut told = Vec::new();
    hear(&mut told, "y0", vec![mac("Bravo", None)], NOW - 60_000);
    assert_eq!(holds_until(&told, NOW), None, "no counts to outlive");
    hear(&mut told, "y1", vec![mac("Mini", Some(counts(1, 0)))], NOW);
    hear(
        &mut told,
        "y2",
        vec![mac("Attic", Some(counts(1, 0)))],
        NOW + 60_000,
    );
    let quiet = NOW + 40 * 60_000;
    assert_eq!(holds_until(&told, NOW + 60_000), Some(quiet));
    assert_eq!(of_member(&told, quiet)[1], mac("Mini", None));
    assert_eq!(holds_until(&told, quiet), Some(quiet + 60_000));
    assert_eq!(holds_until(&told, quiet + 60_000), None);
}

#[test]
fn counts_read_too_long_ago_are_left_out() {
    let d = tempfile::tempdir().unwrap();
    let macs = Macs(vec![(LOCAL, Ok(vec!["busy"]))]);
    read(d.path(), &macs, &[], "Mini", Some(0), NOW).unwrap();
    let at = |now| own(d.path(), None, now).1;
    assert_eq!(at(NOW + 19 * 60_000), [mac("Mini", Some(counts(1, 0)))]);
    assert_eq!(at(NOW + 20 * 60_000), [mac("Mini", None)]);
}

#[test]
fn the_persons_own_window_keeps_only_what_they_listed_once_a_read_is_old() {
    let d = tempfile::tempdir().unwrap();
    let r = Macs(vec![(LOCAL, Ok(vec!["busy"])), ("attic.local", Ok(vec![]))]);
    let projects = [project("app", "attic.local", None)];
    read(d.path(), &r, &projects, "Studio", Some(0), NOW).unwrap();
    list(d.path(), "attic", Some("ci".into())).unwrap();
    list(d.path(), "Bravo", None).unwrap();
    let names = |now| -> Vec<(String, bool)> {
        let macs = for_window(d.path(), (LOCAL, "k"), now);
        macs.into_iter().map(|m| (m.name, m.here)).collect()
    };
    let row = |n: &str, here| (n.to_string(), here);
    let (attic, bravo) = (row("attic", false), row("Bravo", false));
    let all = vec![row("Studio", true), attic.clone(), bravo.clone()];
    assert_eq!(names(NOW + FRESH_MS - 1), all);
    assert_eq!(names(NOW + FRESH_MS), [attic, bravo]);
}

#[test]
fn a_mac_listed_by_hand_shows_with_what_it_is_for_and_each_change_says_its_undo() {
    let d = tempfile::tempdir().unwrap();
    let macs = Macs(vec![(LOCAL, Ok(vec!["idle"]))]);
    read(d.path(), &macs, &[], "Mini", Some(0), NOW).unwrap();
    list(d.path(), " Bravo ", Some("ci".into())).unwrap();
    // A Mac Yoke reaches is not listed twice: it only gets its role.
    list(d.path(), "mini", Some("ci".into())).unwrap();
    // A role this version doesn't know is none.
    list(d.path(), "Alpha", Some("coffee".into())).unwrap();
    assert!(list(d.path(), " \n", None).is_err());
    let ci = |m: Mac| Mac {
        role: Some("ci".into()),
        ..m
    };
    let by_hand = |name| Mac {
        by_hand: true,
        ..mac(name, None)
    };
    assert_eq!(
        own(d.path(), None, NOW).1,
        [
            ci(mac("Mini", Some(counts(0, 1)))),
            ci(by_hand("Bravo")),
            by_hand("Alpha"),
        ]
    );
    unlist(d.path(), "bravo").unwrap();
    // Nothing to undo in a press that changed nothing.
    unlist(d.path(), "bravo").unwrap();
    let names: Vec<String> = (listed(d.path()).unwrap().into_iter())
        .map(|l| l.name)
        .collect();
    assert_eq!(names, ["mini", "Alpha"]);
    let log = std::fs::read_to_string(d.path().join("macs-listed.jsonl")).unwrap();
    let undo: Vec<serde_json::Value> = (log.lines())
        .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["undo"].clone())
        .collect();
    assert_eq!(
        undo,
        [
            serde_json::json!({"unlist": "Bravo"}),
            serde_json::json!({"unlist": "mini"}),
            serde_json::json!({"unlist": "Alpha"}),
            serde_json::json!({"list": {"name": "Bravo", "role": "ci"}}),
        ]
    );
}

#[test]
fn a_list_that_cant_be_read_is_never_written_over() {
    let d = tempfile::tempdir().unwrap();
    std::fs::write(d.path().join("macs-listed.json"), "not json").unwrap();
    assert!(list(d.path(), "Bravo", None).is_err());
    let left = std::fs::read_to_string(d.path().join("macs-listed.json")).unwrap();
    assert_eq!(left, "not json");
}

#[test]
fn what_someones_yoke_sends_is_cut_to_what_a_row_shows() {
    let mut told = Vec::new();
    let sent = Mac {
        role: Some("boss".into()),
        here: true,
        ..mac(
            &format!("a\nb {}", "x".repeat(200)),
            Some(counts(1 << 40, 0)),
        )
    };
    let mut all = vec![mac("  ", None), sent];
    all.extend((0..100).map(|i| mac(&format!("m{i}"), None)));
    hear(&mut told, "y1", all, NOW);
    let macs = of_member(&told, NOW);
    assert_eq!(macs.len(), 39, "forty taken, one of them without a name");
    assert_eq!(macs[0].name.chars().count(), 60);
    assert!(macs[0].name.starts_with("a b x"));
    assert_eq!((macs[0].role.clone(), macs[0].here), (None, false));
    assert_eq!(macs[0].agents, Some(counts(999, 0)));
}

#[test]
fn a_persons_macs_from_two_yokes_show_once_each_and_an_old_word_loses_its_counts() {
    let mut told = Vec::new();
    let (min, day) = (60_000, 24 * 60 * 60_000);
    hear(
        &mut told,
        "laptop",
        vec![mac("Laptop", Some(counts(1, 0))), mac("Mini", None)],
        NOW,
    );
    hear(
        &mut told,
        "mini",
        vec![mac("mini", Some(counts(2, 0)))],
        NOW + min,
    );
    let seen = |now| -> Vec<(String, Option<usize>)> {
        (of_member(&told, now).into_iter())
            .map(|m| (m.name, m.agents.map(|c| c.working)))
            .collect()
    };
    assert_eq!(
        seen(NOW + min),
        [("mini".into(), Some(2)), ("Laptop".into(), Some(1))]
    );
    // The laptop's Yoke closed: its Mac stays, its counts don't.
    assert_eq!(
        seen(NOW + 40 * min),
        [("mini".into(), Some(2)), ("Laptop".into(), None)]
    );
    assert_eq!(seen(NOW + 30 * day), [("mini".into(), None)]);
    // What one Yoke says replaces what it said before.
    let mut told = told.clone();
    hear(&mut told, "laptop", vec![], NOW + 2 * min);
    assert_eq!(of_member(&told, NOW + 2 * min).len(), 1);
}

#[test]
fn a_mac_past_the_most_a_project_shows_is_refused_not_dropped() {
    let d = tempfile::tempdir().unwrap();
    let r = Macs(vec![(LOCAL, Ok(vec![]))]);
    read(d.path(), &r, &[], "Mini", Some(0), NOW).unwrap();
    for i in 1..MACS_MAX {
        list(d.path(), &format!("Mac {i}"), None).unwrap();
    }
    assert!(list(d.path(), "One more", None).is_err());
    // One it already shows can still be said to run CI.
    list(d.path(), "mini", Some("ci".into())).unwrap();
    let own = own(d.path(), None, NOW).1;
    assert_eq!(own.len(), MACS_MAX);
    assert_eq!(clean(own.clone()), own);
}

#[test]
fn a_yoke_silent_for_a_month_is_forgotten() {
    let mut told = Vec::new();
    hear(&mut told, "y1", vec![mac("Mini", None)], NOW);
    hear(&mut told, "y2", vec![mac("Attic", None)], NOW + 1);
    assert!(!forget_old(&mut told, NOW + KEPT_MS - 1));
    assert!(forget_old(&mut told, NOW + KEPT_MS));
    assert_eq!(told.len(), 1);
    assert_eq!(told[0].yoke, "y2");
}

#[test]
fn the_projects_mac_says_apart_how_many_agents_arent_the_projects() {
    let d = tempfile::tempdir().unwrap();
    let r = Macs(vec![(
        LOCAL,
        Ok(vec!["busy", "idle", "k2:busy", "k3:idle"]),
    )]);
    read(d.path(), &r, &[], "Mini", Some(1), NOW).unwrap();
    let here = |swarm: &str| own(d.path(), Some((LOCAL, swarm)), NOW).1.remove(0);
    assert_eq!(here("k").agents, Some(counts(3, 2)));
    assert_eq!(here("k").others, Some(counts(2, 1)));
    // Not running when the Macs were read: none of what was counted is the project's.
    assert_eq!(here("new").others, Some(counts(3, 2)));
    assert_eq!(
        here("").others,
        None,
        "which swarm is the project's isn't known"
    );
    assert_eq!(
        own(d.path(), Some((LOCAL, "k")), NOW + FRESH_MS).1[0].others,
        None
    );
    // Only the host's app says so of a Mac, and which swarms it has only to its person's window.
    assert_eq!(clean(vec![here("k")])[0].others, None);
    let window = for_window(d.path(), (LOCAL, "k"), NOW).remove(0);
    assert_eq!(window.swarms.as_ref().unwrap()["k2"], counts(1, 0));
    assert_eq!(here("k").swarms, None);
    assert_eq!(clean(vec![window])[0].swarms, None);
}
