//! A reserved agent's request about a task, from its call at the node, through that person's Yoke
//! and the relay, to the host's app and its tracker, and back.

use super::asks::Two;
use super::*;
use crate::agent_tasks::tests::{real, Real};
use crate::agent_tasks::{Done, TaskAsk, STOPPED, UNSURE};
use crate::guest::agent_tasks::{answer, Call, TaskNode};
use crate::risk::Autonomy;
use crate::room::RoomRole::*;
use serde_json::{json, Value};
use std::rc::Rc;

/// Sam's Mac: whom scout is kept for, and its level.
#[derive(Clone)]
struct Kept {
    member: Result<Option<String>, String>,
    level: Autonomy,
}

impl TaskNode for Kept {
    fn any_kept(&self) -> bool {
        true
    }
    fn calls(&self, _: &[String]) -> Vec<Call> {
        Vec::new()
    }
    fn answer(&self, _: &str, _: Result<Value, String>) {}
    fn kept_for(&self, first_id: &str) -> Result<Option<String>, String> {
        assert_eq!(first_id, "node-0", "the id it was first started with");
        self.member.clone()
    }
    fn level(&self, project: &str, name: &str) -> Result<Autonomy, String> {
        assert_eq!((project, name), ("home", "scout-here"));
        Ok(self.level)
    }
}

fn sams() -> Kept {
    Kept {
        member: Ok(Some("m1".into())),
        level: Autonomy::Teammate,
    }
}

/// What came of scout's call, with Sam's Yoke and the host's trading frames meanwhile.
fn calls(two: &mut Two, node: &Kept, tool: &str, params: Value) -> Result<Value, String> {
    calls_in(two, 1, node, tool, params, Duration::from_secs(60))
}

fn calls_in(
    two: &mut Two,
    projects: usize,
    node: &Kept,
    tool: &str,
    params: Value,
    wait: Duration,
) -> Result<Value, String> {
    let call = Call {
        id: "c1".into(),
        // A message woke it since it was added.
        ids: vec!["node-0".into(), "node-1".into(), "node-2".into()],
        name: "scout-here".into(),
        project: "home".into(),
        tool: tool.into(),
        params: params.as_object().unwrap().clone(),
    };
    let Two {
        h,
        g,
        relay,
        sous,
        seq,
        ..
    } = two;
    let g = &*g;
    let node = node.clone();
    std::thread::scope(|s| {
        // one-shot: one call, joined below.
        let t = s.spawn(move || {
            let stop = AtomicBool::new(false);
            answer(g, projects, &node, &call, &stop, wait)
        });
        while !t.is_finished() {
            let out = g.lock().unwrap().outgoing(&HashSet::new());
            let out = out.into_iter().map(|(_, f)| f).collect();
            let mut back = h.tasks_done();
            for f in relayed(out, "m1", seq) {
                back.extend(h.on_frame(f, &*sous, &*relay));
            }
            for f in relayed(back, "host-1", seq) {
                g.lock().unwrap().on_frame(f, Instant::now());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        t.join().unwrap()
    })
}

/// Sam and the host, whose tasks are in a real tracker.
fn with_tracker(made: &[&[&str]]) -> Option<(Two, Rc<Real>)> {
    let (two, r) = (Two::new(), Rc::new(real(made)?));
    let tracker = Rc::clone(&r);
    *two.sous.does_task.borrow_mut() = Some(Box::new(move |job| tracker.does(job)));
    Some((two, r))
}

fn claim(task: &Value) -> Value {
    json!({ "task": task })
}

#[test]
fn an_admins_agent_files_and_claims_one_task_as_that_admin() {
    let Some((mut two, r)) = with_tracker(&[]) else {
        return;
    };
    let new = json!({"title": "Water the plants", "description": "All of them"});
    let filed = calls(&mut two, &sams(), "file_task", new.clone()).unwrap();
    assert_eq!(filed["filed"], new, "what its person is shown");
    let task = filed["task"].clone();
    let again = calls(&mut two, &sams(), "file_task", new).unwrap();
    assert_eq!(
        (&again["task"], &again["already"]),
        (&task, &json!(true)),
        "{again}"
    );
    for already in [Value::Null, json!(true)] {
        let said = calls(&mut two, &sams(), "claim_task", claim(&task)).unwrap();
        assert_eq!(said["already"], already);
    }
    let all = r.all();
    assert_eq!(all.len(), 1, "filed once");
    let t = &all[0];
    assert_eq!(t.assignee.as_deref(), Some("scout (Sam's)"));
    assert_eq!(t.status, "in_progress");
    assert!(
        t.description
            .ends_with("Asked for by Sam, through their own agent scout."),
        "{}",
        t.description
    );
    let log = two.d.path().join("host/room-owner-actions.jsonl");
    let log = std::fs::read_to_string(log).unwrap();
    let undo = format!("\"undo\":\"close {}\"", t.id);
    assert_eq!(log.matches(&undo).count(), 1, "{log}");
    assert!(!log.contains("All of them"), "the words stay in the task");

    calls(&mut two, &sams(), "release_task", claim(&task)).unwrap();
    assert_eq!(r.all()[0].status, "open");
}

/// What the host was asked to do, with nothing done.
fn asked(two: &Two) -> usize {
    two.sous.task_jobs.borrow().len()
}

#[test]
fn an_agent_not_kept_for_this_person_reaches_no_host() {
    let mut two = Two::new();
    let new = json!({"title": "Water"});
    let mut refused = |projects, node: &Kept, tool: &str| {
        let wait = Duration::from_secs(60);
        calls_in(&mut two, projects, node, tool, new.clone(), wait).unwrap_err()
    };
    for member in [
        Ok(None),
        Ok(Some(String::new())),
        Ok(Some("m2".into())),
        Err("unreadable".into()),
    ] {
        let node = Kept { member, ..sams() };
        for tool in ["file_task", "find_task"] {
            let why = refused(1, &node, tool);
            assert!(why.starts_with("You aren't kept for"), "{why}");
        }
    }
    let intern = Kept {
        level: Autonomy::Intern,
        ..sams()
    };
    assert!(refused(1, &intern, "file_task").starts_with("At Intern"));
    let why = refused(2, &sams(), "file_task");
    assert!(why.contains("more than one shared project"), "{why}");
    assert_eq!(asked(&two), 0);
    two.g.lock().unwrap().withdraw_offer("scout").unwrap();
    let why = calls(&mut two, &sams(), "file_task", new.clone()).unwrap_err();
    assert!(why.contains("no longer in that project"), "{why}");
    assert_eq!(asked(&two), 0);
}

/// The host's app goes by its own record, whatever the asker's Yoke lets through.
#[test]
fn the_host_refuses_anyone_but_an_admitted_admin_with_that_agent() {
    let mut two = Two::new();
    let file = |agent: &str| OwnerAsk::AgentTask {
        agent: agent.into(),
        what: TaskAsk::File {
            title: "Water".into(),
            words: "zqxv".into(),
        },
    };
    let ask = |two: &mut Two, role, agent: &str| {
        two.relay = people(role, Collaborator);
        let id = two.g.lock().unwrap().ask(file(agent)).unwrap();
        two.trade();
        let said = two.g.lock().unwrap().answer(&id);
        said.expect("an answer").map(drop)
    };
    *two.sous.does_task.borrow_mut() = Some(Box::new(|_| Ok(Done::default())));
    assert!(ask(&mut two, Owner, "rover").is_err(), "not Sam's agent");
    assert_eq!(asked(&two), 0);
    ask(&mut two, Owner, "scout").unwrap();
    assert_eq!(asked(&two), 1);
    for role in [Viewer, Collaborator, Lead] {
        assert!(ask(&mut two, role, "scout").is_err(), "{role:?}");
    }
    assert_eq!(asked(&two), 1);
    let log = two.d.path().join("host/room-owner-actions.jsonl");
    let log = std::fs::read_to_string(log).unwrap();
    assert!(log.contains("agent_task") && !log.contains("zqxv"), "{log}");
}

#[test]
fn a_viewers_yoke_sends_no_such_request() {
    let mut two = Two::new();
    two.g
        .lock()
        .unwrap()
        .hello(true, Some("host-1"), Some(Viewer));
    let new = json!({"title": "Water"});
    assert!(calls(&mut two, &sams(), "file_task", new).is_err());
    assert_eq!(asked(&two), 0);
}

#[test]
fn the_hosts_stop_and_approval_hold_it() {
    let mut two = Two::new();
    *two.sous.does_task.borrow_mut() = Some(Box::new(|job| {
        Ok(Done {
            task: "tt-1".into(),
            waits_for_owner: job.held,
            ..Done::default()
        })
    }));
    two.h.room.auto_approve = false;
    let new = json!({"title": "Water"});
    let said = calls(&mut two, &sams(), "file_task", new.clone()).unwrap();
    assert_eq!(said["waits_for_owner"], true);
    let comment = json!({"task": "tt-1", "text": "hi"});
    let why = calls(&mut two, &sams(), "comment_task", comment.clone()).unwrap_err();
    assert!(why.contains("your agent can't comment yet"), "{why}");
    two.h.room.auto_approve = true;
    calls(&mut two, &sams(), "comment_task", comment).unwrap();
    // A task no one in the room was sent.
    let why = calls(&mut two, &sams(), "claim_task", claim(&json!("tt-2"))).unwrap_err();
    assert!(why.starts_with(crate::room::NO_TASKS_YET), "{why}");
    assert_eq!(asked(&two), 2);

    std::fs::write(two.d.path().join("host").join(crate::stop::FILE), "{}").unwrap();
    assert!(calls(&mut two, &sams(), "file_task", new).is_err());
    assert_eq!(asked(&two), 2);
}

/// The Board would show two agents as one, and either could let go of the other's task.
#[test]
fn two_peoples_agents_that_would_read_the_same_are_told_apart_first() {
    let mut two = Two::new();
    let (mut sam, mut scout) = {
        let room = &two.h.room;
        let sam = room.members.iter().find(|m| m.id == "m1").unwrap();
        (sam.clone(), room.owner_agents[0].clone())
    };
    (sam.id, scout.member) = ("m3".into(), "m3".into());
    two.h.room.members.push(sam);
    two.h.room.owner_agents.push(scout);
    two.relay.0 = two.h.room.members.clone();
    let new = json!({"title": "Water"});
    let why = calls(&mut two, &sams(), "file_task", new.clone()).unwrap_err();
    assert!(why.contains("goes by, or went by, the same name"), "{why}");
    // They took another name; what their agent claimed before is still under this one.
    let them = two.h.room.members.iter_mut().find(|m| m.id == "m3");
    them.unwrap().name = "Alex".into();
    two.relay.0 = two.h.room.members.clone();
    let earlier = vec!["Sam".to_string()];
    two.h.room.member_names.insert("m3".into(), earlier);
    let why = calls(&mut two, &sams(), "file_task", new.clone()).unwrap_err();
    assert!(why.contains("goes by, or went by, the same name"), "{why}");
    assert_eq!(asked(&two), 0);
    two.h.room.member_names.clear();
    let (old, theirs) = ("Samuel".to_string(), "Alex".to_string());
    (two.h.room.member_names).insert("m1".into(), vec![old.clone(), theirs]);
    *two.sous.does_task.borrow_mut() = Some(Box::new(|_| Ok(Done::default())));
    calls(&mut two, &sams(), "file_task", new).unwrap();
    assert_eq!(two.sous.task_jobs.borrow()[0].before, [old]);
}

/// A task stays claimed under "scout (Sam's)" after scout is gone. Kim, by now Sam too and with a
/// scout of their own, can't let go of it; the Sam who claimed it can, once back.
#[test]
fn no_one_takes_the_name_a_task_is_claimed_under_once_its_agent_is_gone() {
    type Leaves = fn(&mut Two);
    let ways: [(&str, Leaves); 4] = [
        ("withdrawn", |two| {
            two.g.lock().unwrap().withdraw_offer("scout").unwrap();
            two.trade();
        }),
        ("removed", |two| {
            assert!(two.h.remove_owner_agent("m1", "scout"))
        }),
        ("no longer an Owner", |two| {
            two.relay = people(Collaborator, Owner);
            two.h.refresh(&two.relay).unwrap();
        }),
        ("sharing began again", |two| {
            two.h.room.owner_agents.clear();
            two.h.room.member_names.clear();
        }),
    ];
    for (way, leaves) in ways {
        let Some((mut two, r)) = with_tracker(&[]) else {
            return;
        };
        let filed = calls(&mut two, &sams(), "file_task", json!({"title": "Water"})).unwrap();
        let task = filed["task"].clone();
        calls(&mut two, &sams(), "claim_task", claim(&task)).unwrap();
        let (did, scout) = (asked(&two), two.h.room.owner_agents[0].clone());
        leaves(&mut two);
        assert!(two.h.room.owner_agents.is_empty(), "{way}");

        let (sam, kim) = (two.relay.0[0].role, Owner);
        two.relay = people(sam, kim);
        two.relay.0[1].name = "Sam".into();
        two.h.refresh(&two.relay).unwrap();
        two.h.admit("m2", &two.sous, &two.relay).1.unwrap();
        let mut theirs = scout.clone();
        theirs.member = "m2".into();
        two.h.room.owner_agents.push(theirs);
        let release = OwnerAsk::AgentTask {
            agent: "scout".into(),
            what: TaskAsk::Release {
                task: task.as_str().unwrap().into(),
            },
        };
        let id = two.g.lock().unwrap().ask(release).unwrap();
        let out = two.g.lock().unwrap().outgoing(&HashSet::new());
        let out = out.into_iter().map(|(_, f)| f).collect();
        for f in relayed(out, "m2", &mut two.seq) {
            let back = two.h.on_frame(f, &two.sous, &two.relay);
            two.deliver(back);
        }
        let said = two.g.lock().unwrap().answer(&id).expect("an answer");
        let why = said.map(drop).unwrap_err();
        assert!(why.contains("went by, the same name"), "{way}: {why}");
        assert_eq!(asked(&two), did, "{way}");
        assert_eq!(r.all()[0].assignee.as_deref(), Some("scout (Sam's)"));

        if way == "sharing began again" {
            two.h.room.owner_agents = vec![scout];
            two.relay = people(Owner, Collaborator);
            two.h.refresh(&two.relay).unwrap();
            calls(&mut two, &sams(), "release_task", claim(&task)).unwrap();
            assert_eq!(r.all()[0].status, "open");
        }
    }
}

/// With that record unreadable or unwritable, no one's claim is guessed at.
#[test]
fn nothing_is_done_while_whose_tasks_are_whose_is_unknown() {
    let mut two = Two::new();
    let new = json!({"title": "Water"});
    let names = two.d.path().join("host/agent-task-names");
    // Nothing kept yet, and it can't be.
    let may_write = |mode| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&names, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    std::fs::create_dir(&names).unwrap();
    may_write(0o500);
    let why = calls(&mut two, &sams(), "file_task", new.clone()).unwrap_err();
    may_write(0o700);
    assert!(why.contains("whose tasks are whose"), "{why}");
    assert_eq!(asked(&two), 0);
    *two.sous.does_task.borrow_mut() = Some(Box::new(|_| Ok(Done::default())));
    calls(&mut two, &sams(), "file_task", new.clone()).unwrap();
    let kept = std::fs::read_dir(&names).unwrap().next().unwrap().unwrap();
    std::fs::write(kept.path(), "{").unwrap();
    let why = calls(&mut two, &sams(), "file_task", new).unwrap_err();
    assert!(why.contains("whose tasks are whose"), "{why}");
    assert_eq!(asked(&two), 1);
}

/// What decides whose tasks a comment may go on is the host's own record.
#[test]
fn the_host_says_who_asks_and_who_is_in_the_project() {
    let mut two = Two::new();
    *two.sous.does_task.borrow_mut() = Some(Box::new(|_| Ok(Done::default())));
    let mut waiting = two.h.room.members[0].clone();
    (waiting.id, waiting.name, waiting.admitted) = ("m9".into(), "Lee".into(), false);
    two.h.room.members.push(waiting);
    two.relay.0 = two.h.room.members.clone();
    let earlier = vec!["Kimberly".to_string()];
    two.h.room.member_names.insert("m2".into(), earlier);
    for approves in [true, false] {
        two.h.room.auto_approve = !approves;
        calls(&mut two, &sams(), "file_task", json!({"title": "Water"})).unwrap();
        let job = two.sous.task_jobs.borrow_mut().pop().unwrap();
        assert_eq!((job.by_agent, job.held), (approves, approves));
        assert_eq!((job.member.as_str(), job.person.as_str()), ("m1", "Sam"));
        let mut people = job.people;
        people.sort();
        assert_eq!(people, ["Dan", "Kim", "Kimberly", "Sam"]);
    }
}

/// The tracker is slow, and Sam's agent is taken out, or Sam gives up, before it is done.
#[test]
fn one_under_way_ends_with_its_agent_and_an_answer_that_never_comes_is_told_apart() {
    let mut two = Two::new();
    let new = json!({"title": "Water"});
    let wait = Duration::from_millis(300);
    let why = calls_in(&mut two, 1, &sams(), "file_task", new.clone(), wait).unwrap_err();
    assert_eq!(why, UNSURE);
    assert_eq!(asked(&two), 1);
    let why = calls(&mut two, &sams(), "file_task", new.clone()).unwrap_err();
    assert!(why.contains("still doing another agent's request"), "{why}");
    assert_eq!(asked(&two), 1, "one at a time");

    let (permit, done) = two.sous.tasks_later.borrow_mut().pop().unwrap();
    assert!(permit.holds());
    assert!(two.h.remove_owner_agent("m1", "scout"));
    assert!(!permit.holds(), "the tracker isn't changed from here on");
    done(Err(STOPPED.into()));
    assert_eq!(two.h.tasks_done().len(), 1);
}

#[test]
fn an_agent_finds_tasks_in_what_its_person_can_see() {
    let mut two = Two::new();
    let task = |n: usize, status: &str| json!({"id": format!("tt-{n}"), "title": "Water plants", "status": status, "description": ""});
    let mut tasks = vec![task(0, "closed")];
    tasks.extend((1..=11).map(|n| task(n, "open")));
    tasks.push(json!({"id": "tt-99", "title": "Sweep", "status": "open", "description": ""}));
    let none = calls(&mut two, &sams(), "find_task", json!({"words": "plants"}));
    assert!(none.unwrap_err().contains("haven't come"), "not none found");
    // As the host's app sends them.
    *two.sous.beads.borrow_mut() = json!(tasks);
    let sent = two.h.tick(&two.sous, true);
    two.deliver(sent);
    let mut find = |words: &str| calls(&mut two, &sams(), "find_task", json!({ "words": words }));
    let found = find("plants WATER").unwrap();
    assert_eq!(found["tasks"].as_array().unwrap().len(), 10);
    assert_eq!(found["tasks"][0]["id"], "tt-1", "open ones first");
    assert_eq!(found["more"], 2);
    assert_eq!(find("tt-99").unwrap()["tasks"][0]["title"], "Sweep");
    assert!(find(" ").is_err());
    assert_eq!(found.get("note"), None, "it has them all");
    two.g.lock().unwrap().j.beads.as_mut().unwrap()["omitted"] = 3.into();
    let words = json!({"words": "sweeping"});
    let found = calls(&mut two, &sams(), "find_task", words).unwrap();
    assert_eq!(
        (&found["tasks"], &found["not_searched"]),
        (&json!([]), &json!(3))
    );
    assert_eq!(asked(&two), 0);
}
