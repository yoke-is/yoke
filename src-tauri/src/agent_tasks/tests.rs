use super::*;
use crate::bridge::tests::Rig;
use serde_json::json;

/// A project whose tracker is a real bd one of this test's own.
pub(crate) struct Real {
    pub rig: Rig,
    pub project: Project,
    _folder: tempfile::TempDir,
}

pub(crate) fn real(made: &[&[&str]]) -> Option<Real> {
    let (folder, bd) = crate::project_tasks::tests::tracker_with(made)?;
    let tool = std::env::split_paths(&bd.path)
        .map(|d| d.join("bd"))
        .find(|f| f.is_file())
        .unwrap();
    let rig = Rig::new();
    rig.bridge.set_tool("bd", tool.to_str()).unwrap();
    let project = rig.project(crate::store::LOCAL, "chef", folder.path().to_str().unwrap());
    Some(Real {
        rig,
        project,
        _folder: folder,
    })
}

impl Real {
    pub fn all(&self) -> Vec<Bead> {
        beads::list(&self.rig.bridge, &self.project).unwrap()
    }
    pub fn task(&self, id: &str) -> Bead {
        self.all().into_iter().find(|t| t.id == id).unwrap()
    }
    pub fn comments(&self, id: &str) -> Vec<(String, String)> {
        let all = beads::comments(&self.rig.bridge, &self.project, id).unwrap();
        all.into_iter().map(|c| (c.author, c.text)).collect()
    }
    pub fn does(&self, job: &Job) -> Result<Done, String> {
        run(&self.rig.bridge, &self.project, job, &|| true)
    }
    fn pip(&self, what: TaskAsk) -> Result<Done, String> {
        self.does(&job(what))
    }
}

fn job(what: TaskAsk) -> Job {
    Job {
        what,
        agent: "Pip".into(),
        person: "Andi".into(),
        before: Vec::new(),
        member: "m1".into(),
        held: false,
        by_agent: false,
        people: vec!["Thomoss".into()],
    }
}

fn a_file(title: &str) -> TaskAsk {
    TaskAsk::File {
        title: title.into(),
        words: "Water them".into(),
    }
}

fn a_comment(task: &str, text: &str) -> TaskAsk {
    TaskAsk::Comment {
        task: task.into(),
        text: text.into(),
    }
}

fn a_claim(task: &str) -> TaskAsk {
    TaskAsk::Claim {
        task: task.into(),
        asks_at: Level::High,
    }
}

fn a_release(task: &str) -> TaskAsk {
    TaskAsk::Release { task: task.into() }
}

#[test]
fn a_task_and_a_comment_are_left_once_however_often_they_are_asked_for() {
    let Some(r) = real(&[&["create", "Other", "--id", "tt-1"]]) else {
        return;
    };
    let done = r.pip(a_file("Water the plants")).unwrap();
    assert!(!done.already && !done.waits_for_owner, "{done:?}");
    let t = r.task(&done.task);
    assert_eq!(t.title, "Water the plants");
    assert_eq!(
        t.description,
        "Water them\n\nAsked for by Andi, through their own agent Pip."
    );
    assert_eq!(t.labels, ["asked"]);
    assert_eq!(t.created_by.as_deref(), Some("Pip (Andi's)"));
    assert_eq!(t.assignee.as_deref().unwrap_or_default(), "");
    // The answer was lost, and it asks again, with other capitals.
    let again = r.pip(a_file("water the Plants")).unwrap();
    assert!(again.already);
    assert_eq!(again.task, done.task);
    assert_eq!(r.all().len(), 2);

    assert!(!r.pip(a_comment("tt-1", "Use rain")).unwrap().already);
    assert!(r.pip(a_comment("tt-1", "Use rain")).unwrap().already);
    let said = ("Pip (Andi's)".into(), "From Pip (Andi's): Use rain".into());
    assert_eq!(r.comments("tt-1"), [said]);
    let gone = r.pip(a_comment("tt-none", "hi")).unwrap_err();
    assert_eq!(gone, "tt-none is no longer in the project.");
}

#[test]
fn a_task_of_someone_the_host_approves_waits_for_the_host() {
    let Some(r) = real(&[]) else { return };
    let held = Job {
        held: true,
        ..job(a_file("Water"))
    };
    let done = r.does(&held).unwrap();
    assert!(done.waits_for_owner && !done.already);
    let mut labels = r.task(&done.task).labels;
    labels.sort();
    assert_eq!(labels, ["asked", "needs-you"]);
    let said = r.comments(&done.task);
    assert_eq!(said.len(), 1);
    assert!(said[0].1.starts_with("Unblock: "), "{said:?}");
    let again = r.does(&held).unwrap();
    assert!(again.waits_for_owner && again.already);
    assert_eq!(r.comments(&done.task).len(), 1);
    // Not even the agent that filed it takes it meanwhile.
    let why = r.pip(a_claim(&done.task)).unwrap_err();
    assert!(why.contains("is marked needs-you"), "{why}");
}

#[test]
fn a_claim_is_one_free_task_at_a_time_and_only_its_own_is_let_go() {
    let Some(r) = real(&[
        &["create", "Free", "--id", "tt-1"],
        &["create", "Also free", "--id", "tt-2"],
        &["create", "Taken", "--id", "tt-3", "-a", "moss"],
        &["create", "Waits", "--id", "tt-4"],
        &["dep", "add", "tt-4", "tt-2"],
        &["create", "Done", "--id", "tt-5"],
        &["close", "tt-5"],
        &["create", "Epic", "--id", "tt-6", "-t", "epic"],
        &["create", "Risky", "--id", "tt-7", "-l", "risk:high"],
        &["create", "Talk", "--id", "tt-8", "-l", "discussion"],
    ]) else {
        return;
    };
    for (id, why) in [
        ("tt-3", "moss has tt-3, so it wasn't claimed."),
        ("tt-4", "tt-4 isn't ready"),
        ("tt-5", "tt-5 is done already."),
        ("tt-6", "tt-6 isn't one task"),
        ("tt-7", "tt-7 is riskier than you take on"),
        ("tt-8", "tt-8 is marked discussion"),
    ] {
        let said = r.pip(a_claim(id)).unwrap_err();
        assert!(said.starts_with(why), "{id}: {said}");
    }
    let said = r.pip(a_release("tt-3")).unwrap_err();
    assert!(said.starts_with("moss has tt-3"), "{said}");
    assert_eq!(r.task("tt-3").assignee.as_deref(), Some("moss"));
    assert!(r.pip(a_release("tt-1")).unwrap().already, "nobody has it");

    assert!(!r.pip(a_claim("tt-1")).unwrap().already);
    let t = r.task("tt-1");
    assert_eq!(t.assignee.as_deref(), Some("Pip (Andi's)"));
    assert_eq!(t.status, "in_progress");
    assert!(r.pip(a_claim("tt-1")).unwrap().already);
    let said = r.pip(a_claim("tt-2")).unwrap_err();
    assert!(said.starts_with("You have tt-1 already"), "{said}");
    // Another person's agent of the same name is another agent.
    let kims = Job {
        person: "Kim".into(),
        ..job(a_claim("tt-1"))
    };
    let said = r.does(&kims).unwrap_err();
    assert_eq!(said, "Pip (Andi's) has tt-1, so it wasn't claimed.");

    assert!(!r.pip(a_release("tt-1")).unwrap().already);
    let t = r.task("tt-1");
    assert_eq!((t.status.as_str(), taken_by(&t)), ("open", None));
    assert!(!r.pip(a_claim("tt-2")).unwrap().already);
    let (b, p) = (&r.rig.bridge, &r.project);
    beads::write(
        b,
        p,
        "tt-2",
        &Write::Status {
            status: "closed".into(),
        },
        "moss",
    )
    .unwrap();
    assert!(r.pip(a_release("tt-2")).unwrap().already);
    assert_eq!(r.task("tt-2").status, "closed", "not opened again");
}

/// What it claimed stays its own when its person takes another name, and stays blocked.
#[test]
fn a_claim_outlives_its_persons_name() {
    let Some(r) = real(&[
        &["create", "Mine", "--id", "tt-1"],
        &["create", "Other", "--id", "tt-2"],
    ]) else {
        return;
    };
    r.pip(a_claim("tt-1")).unwrap();
    let renamed = |what| Job {
        person: "Andrea".into(),
        before: vec!["Andi".into()],
        ..job(what)
    };
    assert!(r.does(&renamed(a_claim("tt-1"))).unwrap().already);
    let capitals = Job {
        person: "ANDI".into(),
        ..job(a_claim("tt-1"))
    };
    assert!(r.does(&capitals).unwrap().already);
    let said = r.does(&renamed(a_claim("tt-2"))).unwrap_err();
    assert!(said.starts_with("You have tt-1 already"), "{said}");
    let (b, p) = (&r.rig.bridge, &r.project);
    let blocked = Write::Status {
        status: "blocked".into(),
    };
    beads::write(b, p, "tt-1", &blocked, "moss").unwrap();
    assert!(!r.does(&renamed(a_release("tt-1"))).unwrap().already);
    let t = r.task("tt-1");
    assert_eq!((t.status.as_str(), taken_by(&t)), ("blocked", None));
}

/// Its person's requests reach the Concierge unasked, and no other agent.
#[test]
fn a_comment_reaches_no_agent_the_host_approves_requests_to() {
    let Some(r) = real(&[
        &["create", "Free", "--id", "tt-1"],
        &["create", "Taken", "--id", "tt-2", "-a", "moss"],
        &[
            "create",
            "Under its Mac's name",
            "--id",
            "tt-3",
            "-a",
            "imac-moss",
        ],
        &["create", "A person's", "--id", "tt-4", "-a", "Thomoss"],
    ]) else {
        return;
    };
    let moss = r#"{"kitchen_id":"i1","agents":[{"name":"moss","role":"cook","state":"idle","active":null}]}"#;
    r.rig.kitchen_cases(&format!("status) echo '{moss}' ;;"));
    let by_agent = |task| Job {
        by_agent: true,
        ..job(a_comment(task, "hi"))
    };
    for held in ["tt-2", "tt-3"] {
        assert_eq!(r.does(&by_agent(held)).unwrap_err(), HOLDER_HELD);
        assert!(r.comments(held).is_empty());
    }
    for free in ["tt-1", "tt-4"] {
        r.does(&by_agent(free)).unwrap();
    }
    let again = || Job {
        what: a_comment("tt-4", "again"),
        ..by_agent("tt-4")
    };
    let agent = moss.replace("\"moss\"", "\"thomoss\"");
    r.rig.kitchen_cases(&format!("status) echo '{agent}' ;;"));
    assert_eq!(r.does(&again()).unwrap_err(), HOLDER_HELD, "an agent too");
    r.rig.kitchen_cases("status) exit 1 ;;");
    assert_eq!(r.does(&again()).unwrap_err(), HOLDER_HELD, "can't tell");
    r.rig.kitchen_cases(&format!("status) echo '{moss}' ;;"));
    let dir = r.rig.bridge.store().dir();
    let lets = crate::agent_autonomy::Setting {
        approves: vec![crate::agent_autonomy::Person {
            id: "m1".into(),
            name: "Andi".into(),
        }],
        ..Default::default()
    };
    let defs = crate::risk::load(dir).unwrap();
    crate::agent_autonomy::set(dir, &defs, &r.project.id, "moss", lets, "Dan", true, 0).unwrap();
    r.does(&by_agent("tt-2")).unwrap();
    assert_eq!(r.does(&by_agent("tt-3")).unwrap_err(), HOLDER_HELD);
    r.pip(a_comment("tt-3", "hi")).unwrap();
}

#[test]
fn nothing_changes_once_it_may_no_longer() {
    let Some(r) = real(&[
        &["create", "Free", "--id", "tt-1"],
        &["create", "His", "--id", "tt-2"],
    ]) else {
        return;
    };
    r.pip(a_claim("tt-2")).unwrap();
    let before = (r.all(), r.comments("tt-1"));
    for what in [
        a_file("New"),
        a_comment("tt-1", "hi"),
        a_claim("tt-1"),
        a_release("tt-2"),
    ] {
        let b = &r.rig.bridge;
        let said = run(b, &r.project, &job(what.clone()), &|| false);
        assert!(said.is_err(), "{what:?}");
    }
    // Stopped while the tracker was brought in: not sent on either.
    for what in [a_claim("tt-2"), a_release("tt-1")] {
        let asked = std::cell::Cell::new(0);
        let once = || asked.replace(asked.get() + 1) == 0;
        let said = run(&r.rig.bridge, &r.project, &job(what.clone()), &once);
        assert_eq!(said.unwrap_err(), STOPPED, "{what:?}");
    }
    assert_eq!((r.all(), r.comments("tt-1")), before);
}

/// A tracker other Macs share is brought in before a claim, and sent on after.
#[test]
fn a_shared_tracker_is_read_before_a_claim_and_sent_after() {
    let rig = Rig::new();
    let p = rig.project(
        crate::store::LOCAL,
        "chef",
        rig.dir.path().to_str().unwrap(),
    );
    let free = r#"[{"id":"tt-1","title":"Free","status":"open","issue_type":"task"}]"#;
    std::fs::write(rig.dir.path().join("list.json"), free).unwrap();
    let arms = |pull: &str, push: &str| {
        format!("dolt) case \"$2\" in remote) echo 'origin  git+ssh://x' ;; pull) {pull} ;; push) {push} ;; esac ;;\nready) echo '{free}' ;;")
    };
    let ran = |rig: &Rig| -> Vec<String> {
        let calls = rig.calls().into_iter().map(|c| c.join(" "));
        calls
            .filter(|c| c.starts_with("dolt pu") || c.contains("--claim"))
            .collect()
    };
    rig.kitchen_cases(&arms("exit 1", "exit 0"));
    let said = run(&rig.bridge, &p, &job(a_claim("tt-1")), &|| true).unwrap_err();
    assert!(said.contains("so nothing was done"), "{said}");
    assert_eq!(ran(&rig), ["dolt pull --remote origin"]);

    rig.kitchen_cases(&arms("exit 0", "exit 1"));
    let done = run(&rig.bridge, &p, &job(a_claim("tt-1")), &|| true).unwrap();
    assert!(done.unsent && !done.already, "{done:?}");
    assert_eq!(
        ran(&rig)[1..],
        [
            "dolt pull --remote origin",
            "update tt-1 --claim --actor Pip (Andi's)",
            "dolt push --remote origin"
        ]
    );
}

/// The first try's claim stayed on this Mac; asking again sends it on, as letting go does.
#[test]
fn a_change_that_wasnt_sent_goes_with_the_same_request_again() {
    let rig = Rig::new();
    let p = rig.project(
        crate::store::LOCAL,
        "chef",
        rig.dir.path().to_str().unwrap(),
    );
    let mine = r#"[{"id":"tt-1","title":"Mine","status":"in_progress","issue_type":"task","assignee":"Pip (Andi's)"}]"#;
    std::fs::write(rig.dir.path().join("list.json"), mine).unwrap();
    let does = |push: &str, what: TaskAsk| {
        rig.kitchen_cases(&format!("dolt) case \"$2\" in remote) echo 'origin  git+ssh://x' ;; pull) exit 0 ;; push) {push} ;; esac ;;"));
        let before = rig.calls().len();
        let done = run(&rig.bridge, &p, &job(what), &|| true).unwrap();
        let ran = rig.calls().split_off(before);
        let ran = ran.into_iter().map(|c| c.join(" "));
        let ran: Vec<String> = ran
            .filter(|c| c.starts_with("dolt pu") || c.starts_with("update"))
            .collect();
        (done.already, done.unsent, ran)
    };
    let (pull, push) = (
        "dolt pull --remote origin".to_string(),
        "dolt push --remote origin".to_string(),
    );
    let both = vec![pull.clone(), push.clone()];
    assert_eq!(does("exit 1", a_claim("tt-1")), (true, true, both.clone()));
    assert_eq!(does("exit 0", a_claim("tt-1")), (true, false, both));
    let (already, unsent, ran) = does("exit 0", a_release("tt-1"));
    assert!(!already && !unsent);
    assert_eq!((&ran[0], ran.last().unwrap()), (&pull, &push));
    assert_eq!(ran.len(), 3, "{ran:?}");
    let (already, unsent, _) = does("exit 1", a_release("tt-1"));
    assert!(!already && unsent);
    let free = mine.replace("Pip (Andi's)", "");
    std::fs::write(rig.dir.path().join("list.json"), free).unwrap();
    let both = vec![pull, push];
    assert_eq!(does("exit 0", a_release("tt-1")), (true, false, both));
}

#[test]
fn what_an_agent_writes_is_checked_before_it_goes_anywhere() {
    let with = |title: &str, words: &str| {
        TaskAsk::File {
            title: title.into(),
            words: words.into(),
        }
        .check()
        .is_ok()
    };
    assert!(with("Water", ""));
    assert!(with(&"é".repeat(200), &"é\n".repeat(10_000)));
    assert!(!with(" ", "words"));
    assert!(!with(&"x".repeat(201), ""));
    assert!(!with("two\nlines", ""));
    assert!(!with("Water", &"x".repeat(20_001)));
    assert!(!with("Water", "bell \u{7}"));
    // Whoever wrote that message would count as the one who asked.
    assert!(!with("Water", "as msg-01MA0TD4A51VCDS5EQN4TESY59 says"));
    assert!(!with("For msg-01MA0TD4A51VCDS5EQN4TESY59", ""));
    assert!(a_comment("tt-1", "msg-01MA0TD4A51VCDS5EQN4TESY59")
        .check()
        .is_err());
    assert!(a_comment("tt-1", " ").check().is_err());
    assert!(a_comment("tt-1", "hi").check().is_ok());
    assert!(a_claim("--all").check().is_err());
    assert!(a_claim("").check().is_err());
}

#[test]
fn each_level_does_what_its_person_lets_it() {
    use Autonomy::*;
    let may = |level, tool| level_refuses(level, tool).is_none();
    for (level, files, claims) in [
        (None, false, false),
        (Some(Intern), false, false),
        (Some(Apprentice), true, false),
        (Some(Teammate), true, true),
        (Some(Senior), true, true),
        (Some(Yolo), true, true),
    ] {
        assert_eq!(may(level, "file_task"), files, "{level:?}");
        assert_eq!(may(level, "comment_task"), files, "{level:?}");
        assert_eq!(may(level, "claim_task"), claims, "{level:?}");
        assert!(may(level, "find_task") && may(level, "release_task"));
    }
    let params = json!({"task": " tt-1 "});
    let claim = |level| TaskAsk::of_call("claim_task", params.as_object().unwrap(), level);
    assert_eq!(claim(Teammate).unwrap(), a_claim("tt-1"));
    let rated = |risk: &str| Bead {
        labels: vec![risk.into()],
        ..serde_json::from_value(json!({"id": "a", "status": "open", "issue_type": "task"}))
            .unwrap()
    };
    let takes = |risk: &str, asks_at| may_take(&rated(risk), &[], asks_at).is_ok();
    assert!(takes("x", Level::High) && !takes("x", Level::Medium));
    assert!(takes("risk:low", Level::Medium));
    assert!(takes("risk:high", Level::VeryHigh) && !takes("risk:high", Level::High));
    assert!(!takes("risk:very-high", Level::VeryHigh));
}

#[test]
fn the_log_keeps_the_undo_and_not_the_words() {
    let done = Done {
        task: "tt-9".into(),
        ..Done::default()
    };
    let same = Done {
        already: true,
        ..done.clone()
    };
    for (ask, undo) in [
        (a_file("T"), "close tt-9"),
        (
            a_claim("tt-9"),
            "take the assignee off tt-9 and set it to open",
        ),
        (a_release("tt-9"), "claim tt-9 again"),
    ] {
        assert_eq!(ask.undo(&done).as_deref(), Some(undo));
        assert_eq!(ask.undo(&same), None);
    }
    let kept = serde_json::to_string(&[a_file("T").for_log(), a_comment("tt-9", "zqxv").for_log()])
        .unwrap();
    assert!(
        !kept.contains("Water them") && !kept.contains("zqxv"),
        "{kept}"
    );
}
