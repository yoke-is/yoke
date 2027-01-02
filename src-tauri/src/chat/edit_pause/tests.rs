use super::*;
use crate::bridge::tests::Rig;

const WORKING: &str = "✻ Working… (12s · esc to interrupt)";

/// A swarm with the lead and `eng1`, whose state and screen each test sets, and the host's message
/// to one of them.
struct Case {
    rig: Rig,
    threads: Threads,
    p: Project,
    id: String,
}

impl Case {
    fn new(cook: Option<&str>) -> Case {
        let rig = Rig::new();
        let p = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        rig.kitchen_cases(
            "  status) d=$(dirname \"$0\"); case \"$*\" in *--metadata*) exec cat \"$d/given.json\" ;; *--tickets*) exec cat \"$d/full.json\" ;; *) exec cat \"$d/short.json\" ;; esac ;;",
        );
        let threads = Threads::new(rig.bridge.store().dir());
        let mut c = Case {
            rig,
            threads,
            p,
            id: String::new(),
        };
        c.swarm(cook.unwrap_or("sous"), None, false);
        let sent = c.threads.send_from_host(
            &c.rig.bridge,
            &c.p.id,
            &c.p,
            cook,
            "Ship on Monday",
            None,
            None,
            &[],
            false,
            None,
        );
        let Event::Sent { id, .. } = sent.unwrap() else {
            panic!("not sent")
        };
        c.id = id;
        c
    }

    /// `cook` holds ticket t1; `active` names the ticket it is on.
    fn swarm(&self, cook: &str, active: Option<&str>, busy: bool) {
        let dir = self.rig.dir.path();
        let agent = |name: &str| {
            let on = name == cook;
            let state = if on && busy { "busy" } else { "idle" };
            serde_json::json!({
                "name": name,
                "role": if name == "sous" { "sous" } else { "eng" },
                "state": state,
                "busy": on && busy,
                "active": active.filter(|_| on),
            })
        };
        let agents = [agent("sous"), agent("eng1")];
        let status = match (cook, active, busy) {
            ("sous", _, true) => "completed",
            (_, Some("t1"), _) => "delivered",
            _ => "queued",
        };
        let short = serde_json::json!({"kitchen_id": "i1", "agents": agents});
        let views: Vec<_> = agents
            .iter()
            .map(|a| serde_json::json!({"agent": a}))
            .collect();
        let full = serde_json::json!({
            "agents": views, "tickets": [{"id": "t1", "cook": cook, "status": status}]
        });
        std::fs::write(dir.join("short.json"), short.to_string()).unwrap();
        std::fs::write(dir.join("full.json"), full.to_string()).unwrap();
        self.given(&[], &[]);
        self.screen(if busy { WORKING } else { "> " });
    }

    /// What the swarm says the lead got besides the message, which it got at 100: tickets by their
    /// state and time, and the times of reports.
    fn given(&self, tickets: &[(&str, u64)], reports: &[u64]) {
        let ticket = |id: &str, state: &str, at: u64| serde_json::json!({"id": id, "from": null, "to": "sous", "state": state, "first_seen": at});
        let mut all = vec![ticket("t1", "completed", 100)];
        all.extend(tickets.iter().map(|(state, at)| ticket("t2", state, *at)));
        let reports: Vec<_> = (reports.iter())
            .map(|at| serde_json::json!({"id": "r1", "from": "eng1", "to": "sous", "first_seen": at}))
            .collect();
        let given = serde_json::json!({"tickets": all, "reports": reports});
        std::fs::write(self.rig.dir.path().join("given.json"), given.to_string()).unwrap();
    }

    fn stop(&self) -> Arc<Stop> {
        Arc::new(Stop::load(self.rig.bridge.store().dir()))
    }

    fn screen(&self, line: &str) {
        let peek = serde_json::json!({"agent": "x", "state": "busy", "lines": ["● Editing", line, "  k/eng1"]});
        std::fs::write(self.rig.dir.path().join("peek.json"), peek.to_string()).unwrap();
    }

    fn pause(&self) -> Vec<String> {
        (self.threads)
            .pause_for_edit(&self.rig.bridge, &self.p.id, &self.id)
            .unwrap()
    }

    fn resume(&self) {
        (self.threads)
            .resume_after_edit(&self.rig.bridge, &self.p.id, &self.id, &self.stop())
            .unwrap();
    }

    fn lapse(&self, now: u64) -> bool {
        (self.threads).resume_lapsed(&self.rig.bridge, now, &self.stop())
    }

    /// Who got Escape.
    fn escapes(&self) -> Vec<String> {
        let calls = self.rig.calls().into_iter();
        calls
            .filter(|c| c[0] == "press" && c.last().unwrap() == "Escape")
            .map(|c| c[c.len() - 2].clone())
            .collect()
    }

    fn typed(&self) -> Vec<String> {
        let calls = self.rig.calls().into_iter();
        calls
            .filter(|c| c[0] == "type")
            .map(|c| c.last().unwrap().clone())
            .collect()
    }

    fn notices(&self) -> usize {
        let calls = self.rig.calls().into_iter();
        calls.filter(|c| c.iter().any(|a| a == "--notice")).count()
    }

    fn holds(&self) -> Vec<Hold> {
        load(self.rig.bridge.store().dir()).unwrap()
    }

    /// The thread's lines about the agent's turn: what the person reads.
    fn lines(&self) -> Vec<String> {
        let events = self.threads.load(&self.p.id).unwrap().into_iter();
        events
            .filter_map(|e| match e {
                Event::Interrupted { label, .. } => Some(format!("interrupted {label}")),
                Event::Steered { label, text, .. } => Some(format!("{label}: {text}")),
                _ => None,
            })
            .collect()
    }
}

#[test]
fn the_agent_at_work_on_the_message_stops_while_it_is_edited_and_goes_on_when_it_isnt_saved() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    assert_eq!(c.pause(), ["eng1"]);
    c.screen("> ");
    // Asked again while the box stays open: still held, and no second Escape.
    assert_eq!(c.pause(), ["eng1"]);
    assert_eq!(c.escapes(), ["eng1"]);
    assert!(c.typed().is_empty());
    c.resume();
    assert_eq!(c.typed(), ["Go on with what you were doing."]);
    assert_eq!(
        c.lines(),
        ["interrupted eng1", "eng1: Go on with what you were doing."]
    );
    assert!(c.holds().is_empty());
    c.resume();
    assert_eq!(c.typed().len(), 1);
    // Typed under the host's name, but told apart from their own word.
    let events = c.threads.load(&c.p.id).unwrap();
    let steers: Vec<_> = (events.iter())
        .filter_map(|e| match e {
            Event::Steered { id, .. } => Some(is_line(id)),
            _ => None,
        })
        .collect();
    assert_eq!(steers, [true]);
}

#[test]
fn a_saved_edit_gives_the_held_agent_the_new_words_and_ends_the_hold() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    (c.threads)
        .edit(&c.rig.bridge, &c.p.id, &c.id, "Ship on zqxv")
        .unwrap();
    c.resume();
    assert_eq!(c.typed(), ["I changed the message you're working on. Go by its new words instead, and answer where the message said to. It now says: Ship on zqxv"]);
    assert_eq!(c.notices(), 0);
    assert!(c.holds().is_empty());
    // The thread's own line about it doesn't repeat the words.
    assert!(!c.lines().join("\n").contains("zqxv"), "{:?}", c.lines());
}

#[test]
fn new_words_of_several_lines_go_in_a_file_the_agent_reads() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    let words = "Ship on Tuesday\nand tell Sam";
    c.threads
        .edit(&c.rig.bridge, &c.p.id, &c.id, words)
        .unwrap();
    let typed = c.typed().remove(0);
    let (_, path) = typed.split_once("in the file ").unwrap();
    let path = path.strip_suffix(": read it first.").unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), words);
    std::fs::remove_file(path).unwrap();
}

#[test]
fn the_lead_is_held_too_when_it_is_at_work_on_the_message() {
    let c = Case::new(None);
    c.swarm("sous", None, true);
    assert_eq!(c.pause(), [desk_label(&c.p)]);
    assert_eq!(c.escapes(), ["sous"]);
    c.screen("> ");
    c.resume();
    assert_eq!(c.typed(), [GO_ON]);
}

#[test]
fn an_agent_on_other_work_isnt_stopped_and_one_that_takes_it_up_meanwhile_is() {
    let c = Case::new(Some("eng1"));
    for (active, busy) in [(Some("t7"), true), (None, false)] {
        c.swarm("eng1", active, busy);
        assert!(c.pause().is_empty());
    }
    c.resume();
    assert!(c.escapes().is_empty() && c.typed().is_empty() && c.holds().is_empty());
    c.swarm("eng1", Some("t1"), true);
    assert_eq!(c.pause(), ["eng1"]);
}

#[test]
fn an_agent_at_a_question_is_left_alone() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.screen("Overwrite it? (y/n)");
    assert!(c.pause().is_empty());
    assert!(c.escapes().is_empty() && c.holds().is_empty());
}

#[test]
fn a_hold_nobody_renews_ends_by_itself_but_not_while_everything_is_stopped() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    let until = c.holds()[0].until;
    assert!(c.lapse(until - 1));
    assert!(c.typed().is_empty());
    change(c.rig.bridge.store().dir(), |h| h[0].until = 1).unwrap();
    let stop = c.stop();
    stop.stop_and_wait("key", Duration::from_secs(20));
    assert!(c.lapse(until));
    // Stopped just as it was about to type: nothing is typed, and the agent stays held.
    let told = (c.threads).go_on_or_wait(&c.rig.bridge, &c.p.id, &c.id, &stop);
    assert!(told.is_ok() && c.typed().is_empty());
    assert_eq!(c.holds().len(), 1);
    stop.resume(&[]).unwrap();
    assert!(!c.lapse(until));
    assert_eq!(c.typed(), [GO_ON]);
}

#[test]
fn a_box_closed_while_everything_is_stopped_lets_the_agent_go_on_after_resume() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    (c.threads)
        .resume_later(&c.rig.bridge, &c.p.id, &c.id)
        .unwrap();
    assert!(c.typed().is_empty());
    assert!(!c.lapse(now_ms()));
    assert_eq!(c.typed(), [GO_ON]);
}

#[test]
fn an_agent_that_cant_be_told_to_go_on_is_tried_again_until_the_hour_is_up() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    let peek = c.rig.dir.path().join("peek.json");
    std::fs::write(&peek, "not json").unwrap();
    c.resume();
    assert_eq!(c.holds().len(), 1);
    c.screen("> ");
    assert!(!c.lapse(now_ms()));
    assert_eq!(c.typed(), [GO_ON]);

    c.screen(WORKING);
    c.pause();
    std::fs::write(&peek, "not json").unwrap();
    change(c.rig.bridge.store().dir(), |h| h[0].at -= GIVE_UP_MS + 1).unwrap();
    c.resume();
    assert!(c.holds().is_empty());
    assert_eq!(c.typed().len(), 1);
}

#[test]
fn an_agent_that_moved_on_is_told_nothing_and_an_edit_then_goes_through_the_lead() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.swarm("eng1", Some("t7"), false);
    c.threads
        .edit(&c.rig.bridge, &c.p.id, &c.id, "Ship on Tuesday")
        .unwrap();
    c.resume();
    assert!(c.typed().is_empty() && c.holds().is_empty());
    assert_eq!(c.notices(), 1);
}

#[test]
fn what_is_noted_about_a_private_channels_message_stays_in_that_channel() {
    let c = Case::new(Some("eng1"));
    let dir = c.rig.bridge.store().dir();
    let people = Some(vec![]);
    let (secret, _) = crate::channels::add(dir, &c.p.id, "secret", None, people, "Pat").unwrap();
    crate::channels::place(dir, &c.p.id, &c.id, &secret.id).unwrap();
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    c.resume();
    let view = crate::channels::view(dir, &c.p.id).unwrap();
    let noted: Vec<_> = (c.threads.load(&c.p.id).unwrap().iter())
        .filter_map(|e| match e {
            Event::Interrupted { id, .. } | Event::Steered { id, .. } => Some(id.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(noted.len(), 2);
    for id in noted {
        assert_eq!(
            view.placed.get(&id).map(String::as_str),
            Some(secret.id.as_str())
        );
    }
}

#[test]
fn the_lead_isnt_stopped_when_it_may_be_on_something_later() {
    let c = Case::new(None);
    c.swarm("sous", None, true);
    for (tickets, reports) in [
        (vec![("completed", 101)], vec![]),
        (vec![("delivered", 100)], vec![]),
        (vec![("delivering", 101)], vec![]),
        (vec![("interrupted", 101)], vec![]),
        (vec![], vec![101]),
    ] {
        c.given(&tickets, &reports);
        assert!(c.pause().is_empty(), "{tickets:?} {reports:?}");
    }
    assert!(c.escapes().is_empty() && c.holds().is_empty());
    // One still waiting for the lead, and what it had before, leave it on this message.
    c.given(&[("queued", 101), ("completed", 99)], &[99]);
    assert_eq!(c.pause(), [desk_label(&c.p)]);
}

#[test]
fn nobody_is_stopped_for_a_message_that_is_answered() {
    for cook in [None, Some("eng1")] {
        let c = Case::new(cook);
        c.swarm(cook.unwrap_or("sous"), cook.and(Some("t1")), true);
        let answer = Event::Reply {
            id: c.id.clone(),
            at: now_ms(),
            file: format!("{}.md", c.id),
            seq: None,
            is_final: true,
            text: "Done".into(),
            from: None,
        };
        c.threads.append(&c.p.id, &[answer]).unwrap();
        assert!(c.pause().is_empty(), "{cook:?}");
        assert!(c.escapes().is_empty() && c.holds().is_empty());
    }
}

#[test]
fn a_save_waits_for_a_pause_on_its_way_and_no_pause_starts_during_a_save() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    let turn = c.threads.take_turn(&c.p.id, &c.id).unwrap().unwrap();
    assert!(c.pause().is_empty());
    // one-shot: ends with the save.
    std::thread::scope(|s| {
        let save = s.spawn(|| (c.threads).edit(&c.rig.bridge, &c.p.id, &c.id, "Ship on Tuesday"));
        std::thread::sleep(Duration::from_millis(500));
        assert!(!save.is_finished() && c.typed().is_empty());
        drop(turn);
        save.join().unwrap().unwrap();
    });
    assert_eq!(c.typed().len(), 1);
    assert!(c.holds().is_empty());
}

#[test]
fn a_lapsed_hold_is_let_go_once_by_whoever_has_the_messages_turn() {
    let c = Case::new(Some("eng1"));
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    change(c.rig.bridge.store().dir(), |h| h[0].until = 0).unwrap();
    let turn = c.threads.take_turn(&c.p.id, &c.id).unwrap().unwrap();
    assert!(c.lapse(now_ms()));
    assert!(c.typed().is_empty());
    drop(turn);
    c.resume();
    assert!(!c.lapse(now_ms()));
    assert_eq!(c.typed(), [GO_ON]);
}

#[test]
fn the_copy_kept_to_send_again_has_the_new_words_when_the_held_agent_got_them() {
    let c = Case::new(Some("eng1"));
    let dir = c.rig.bridge.store().dir();
    let entry = serde_json::json!({
        "id": c.id, "thread": c.p.id, "project": c.p.id, "agent": "eng1", "ticket": "t1",
        "at": 1, "body": "Ship on Monday"
    });
    crate::waiting::keep(dir, serde_json::from_value(entry).unwrap()).unwrap();
    c.swarm("eng1", Some("t1"), true);
    c.pause();
    c.screen("> ");
    (c.threads)
        .edit(&c.rig.bridge, &c.p.id, &c.id, "Ship on Tuesday")
        .unwrap();
    let kept = crate::waiting::kept(dir, &c.id).unwrap();
    assert!(
        kept.body.starts_with("Ship on Monday\n\n") && kept.body.contains("> Ship on Tuesday"),
        "{}",
        kept.body
    );
    assert_eq!((c.typed().len(), c.notices()), (1, 0));
}
