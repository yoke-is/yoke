use super::*;
use crate::bridge::tests::Rig;
use crate::chat::Threads;
use serde_json::{json, Value};

const NOON: u64 = 20_000 * DAY_MS + DAY_MS / 2;

fn lines(app_dir: &Path) -> Vec<Value> {
    let mut files: Vec<_> = fs::read_dir(app_dir.join("message-timing"))
        .map(|d| d.map(|e| e.unwrap().path()).collect())
        .unwrap_or_default();
    files.sort();
    let text: String = files
        .iter()
        .map(|f| fs::read_to_string(f).unwrap())
        .collect();
    text.lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

/// The stages recorded for `id`, in order, with their times.
fn stages(app_dir: &Path, id: &str) -> Vec<(String, u64)> {
    lines(app_dir)
        .iter()
        .filter(|l| l["message"] == id)
        .map(|l| {
            (
                l["stage"].as_str().unwrap().into(),
                l["at"].as_u64().unwrap(),
            )
        })
        .collect()
}

fn seen<'a>(ticket: &'a str, status: &'a str) -> Seen<'a> {
    Seen {
        ticket,
        full_id: None,
        status,
        held: false,
        who: Who {
            agent: Some("sous".into()),
            ..Who::default()
        },
    }
}

fn swarm_says(rig: &Rig, status: &str) {
    swarm_says_held(rig, status, json!({}));
}

fn swarm_says_held(rig: &Rig, status: &str, hold: Value) {
    let dir = rig.dir.path();
    let says = json!({"kitchen_id": "i1", "reports": [],
        "agents": [{"agent": {"name": "sous", "execution": "e1", "ready": true,
            "model": "opus", "account": "work",
            "blocked": hold["blocked"], "paused": hold["paused"]}}],
        "tickets": [{"id": "t1", "cook": "sous", "status": status, "text": "x"}]});
    fs::write(dir.join("status.json"), says.to_string()).unwrap();
    let hook = format!(
        "[ \"$1\" = status ] || exit 99\ncat '{}'\n",
        dir.join("status.json").display()
    );
    fs::write(dir.join("kitchen-hook"), hook).unwrap();
}

#[test]
fn a_message_is_timed_from_the_press_to_its_answer_and_none_of_its_words_are_stored() {
    let rig = Rig::new();
    let p = rig.project("local", "local", "/");
    let app_dir = rig.bridge.store().dir().to_path_buf();
    let t = Threads::new(&app_dir);
    let began = crate::chat::now_ms();
    let press = began - 1_500;
    let id = ulid::Ulid::from_parts(press, 7).to_string();
    let poll = || {
        t.local_read_due();
        t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap()
    };
    t.send_from_host(
        &rig.bridge,
        &p.id,
        &p,
        None,
        "zebra question",
        Some("walrus context"),
        None,
        &[],
        true,
        Some(id.clone()),
    )
    .unwrap();
    swarm_says(&rig, "queued");
    poll();
    let names = |app_dir: &Path| -> Vec<String> {
        stages(app_dir, &id).into_iter().map(|(s, _)| s).collect()
    };
    assert_eq!(names(&app_dir), ["sent", "received"]);
    swarm_says(&rig, "completed");
    poll();
    assert_eq!(names(&app_dir), ["sent", "received", "picked_up"]);
    let replies = rig.dir.path().join(".yoke/replies");
    fs::create_dir_all(&replies).unwrap();
    fs::write(replies.join(format!("{id}.1.md")), "giraffe progress").unwrap();
    poll();
    fs::write(replies.join(format!("{id}.md")), "ostrich answer").unwrap();
    poll();
    let ended = crate::chat::now_ms();

    let times = stages(&app_dir, &id);
    assert_eq!(times[0], ("sent".into(), press));
    assert!(times[1..]
        .iter()
        .all(|(_, at)| (began..=ended).contains(at)));
    let mut stored = lines(&app_dir);
    for line in &mut stored {
        line.as_object_mut().unwrap().remove("at");
    }
    let line = |stage: &str| json!({"message": id, "project": p.id, "stage": stage});
    let with = |stage: &str| {
        let mut line = line(stage);
        line["agent"] = "sous".into();
        line["model"] = "opus".into();
        line["account"] = "work".into();
        line
    };
    // Every field of every line: a new one, such as the text, fails here.
    assert_eq!(
        stored,
        [
            line("sent"),
            line("received"),
            with("picked_up"),
            line("first_words"),
            line("first_words"),
            with("answered"),
        ]
    );
    let all = Value::from(lines(&app_dir)).to_string();
    for word in ["zebra", "walrus", "giraffe", "ostrich", "Pat"] {
        assert!(!all.contains(word), "{word} is stored: {all}");
    }
    let summary = summary(&app_dir, &p.id, ended).unwrap();
    assert_eq!(summary.messages, 1);
    let reached: Vec<_> = summary.stages.iter().map(|s| (s.stage, s.count)).collect();
    assert_eq!(
        reached,
        [
            (Stage::Received, 1),
            (Stage::FirstWords, 1),
            (Stage::PickedUp, 1),
            (Stage::Answered, 1)
        ]
    );
}

#[test]
fn yokes_own_setup_message_and_a_send_that_failed_are_not_timed() {
    let rig = Rig::new();
    let p = rig.project("local", "local", "/");
    let app_dir = rig.bridge.store().dir().to_path_buf();
    let t = Threads::new(&app_dir);
    t.send_setup_from_host(
        &rig.bridge,
        &p.id,
        &p,
        "Keep improving is now on",
        None,
        None,
    )
    .unwrap();
    let down = rig.project("down", "remote", "/");
    t.send(&rig.bridge, &down.id, &down, "hello").unwrap_err();
    assert_eq!(lines(&app_dir), Vec::<Value>::new());
}

#[test]
fn a_send_the_swarm_didnt_confirm_is_timed_but_never_as_received() {
    let rig = Rig::new();
    let p = rig.project("local", "local", "/");
    let app_dir = rig.bridge.store().dir().to_path_buf();
    fs::write(rig.dir.path().join("ticket-refused"), "lost its answer").unwrap();
    Threads::new(&app_dir)
        .send(&rig.bridge, &p.id, &p, "hello")
        .unwrap();
    let stored = lines(&app_dir);
    assert_eq!(stored.len(), 1);
    assert_eq!(stored[0]["stage"], "sent");
}

#[test]
fn a_held_leads_ticket_and_yokes_own_receipt_are_neither_a_pickup_nor_a_first_reply() {
    for hold in [
        json!({"paused": "rate_limit: weekly limit"}),
        json!({"blocked": {"reason": "Needs approval"}}),
    ] {
        let rig = Rig::new();
        let p = rig.project("local", "local", "/");
        let app_dir = rig.bridge.store().dir().to_path_buf();
        let t = Threads::new(&app_dir);
        let crate::chat::Event::Sent { id, .. } = t.send(&rig.bridge, &p.id, &p, "hello").unwrap()
        else {
            unreachable!()
        };
        swarm_says_held(&rig, "completed", hold);
        t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        let receipt = crate::chat::Event::Reply {
            id: id.clone(),
            at: crate::chat::now_ms(),
            file: format!("{id}.1.md"),
            seq: Some(1),
            is_final: false,
            text: "<!-- yoke:front-desk-receipt -->Passed on.".into(),
            from: None,
        };
        t.add_from_server(&p.id, &[receipt]).unwrap();
        let names: Vec<_> = stages(&app_dir, &id).into_iter().map(|(s, _)| s).collect();
        assert_eq!(names, ["sent", "received"]);
    }
}

#[test]
fn a_message_that_joins_a_waiting_one_has_no_pickup_time_but_its_answer_is_timed() {
    let rig = Rig::new();
    let p = rig.project("local", "local", "/");
    let app_dir = rig.bridge.store().dir().to_path_buf();
    let t = Threads::new(&app_dir);
    let poll = || {
        t.local_read_due();
        t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap()
    };
    let send = |text: &str| match t.send(&rig.bridge, &p.id, &p, text).unwrap() {
        crate::chat::Event::Sent { id, .. } => id,
        other => unreachable!("{other:?}"),
    };
    let first = send("one");
    swarm_says(&rig, "queued");
    poll();
    let second = send("two");
    assert!(
        crate::waiting::ticket_of(&app_dir, &second).is_some(),
        "the second joined the first"
    );
    swarm_says(&rig, "completed");
    poll();
    let names =
        |id: &str| -> Vec<String> { stages(&app_dir, id).into_iter().map(|(s, _)| s).collect() };
    assert_eq!(names(&first), ["sent", "received", "picked_up"]);
    assert_eq!(names(&second), ["sent", "received"]);
    let replies = rig.dir.path().join(".yoke/replies");
    fs::create_dir_all(&replies).unwrap();
    fs::write(replies.join(format!("{second}.md")), "answer").unwrap();
    poll();
    assert_eq!(
        names(&second),
        ["sent", "received", "first_words", "answered"]
    );
    let answered = lines(&app_dir).pop().unwrap();
    assert_eq!(
        [&answered["agent"], &answered["model"], &answered["account"]],
        ["sous", "opus", "work"]
    );
}

#[test]
fn a_new_days_file_ends_the_ones_over_a_week_old() {
    let dir = tempfile::tempdir().unwrap();
    let day = |n: u64| {
        let at = NOON + n * DAY_MS;
        record(dir.path(), "p", "m1", Stage::Sent, at, Who::default());
    };
    (0..8).for_each(day);
    let mut kept: Vec<_> = fs::read_dir(dir.path().join("message-timing"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    kept.sort();
    assert_eq!(kept.len(), 7);
    assert_eq!(kept[0], "2024-10-05.jsonl");
    assert_eq!(kept[6], "2024-10-11.jsonl");
}

#[test]
fn only_the_hosts_own_id_says_when_send_was_pressed() {
    let id = ulid::Ulid::from_parts(5_000, 1).to_string();
    assert_eq!(pressed(&id, true, 9_000), 5_000);
    assert_eq!(pressed(&id, true, 4_000), 4_000);
    assert_eq!(pressed(&id, false, 9_000), 9_000);
    assert_eq!(pressed("m1", true, 9_000), 9_000);
}

#[test]
fn a_pickup_is_timed_only_when_the_message_was_seen_waiting_shortly_before() {
    let dir = tempfile::tempdir().unwrap();
    let t = Tracker::default();
    let sent =
        |id: &str, ticket: &str| t.sent(dir.path(), "p", "p", id, ticket.into(), NOON, false);
    sent("m1", "t1");
    sent("m2", "t2");
    // A read that doesn't name them shows them still waiting.
    t.look(dir.path(), "p", NOON + 30_000, NOON + 30_100, &[]);
    t.look(
        dir.path(),
        "p",
        NOON + 60_000,
        NOON + 60_100,
        &[seen("t1", "delivered")],
    );
    assert_eq!(
        stages(dir.path(), "m1"),
        [("picked_up".into(), NOON + 60_100)]
    );
    // Yoke didn't look for ten minutes: when m2 was taken isn't known, nor does its reply say.
    let late = NOON + 660_000;
    t.look(dir.path(), "p", late, late, &[seen("t2", "completed")]);
    t.replied(dir.path(), "p", "m2", late + 1, true);
    assert_eq!(
        stages(dir.path(), "m2"),
        [
            ("first_words".into(), late + 1),
            ("answered".into(), late + 1)
        ]
    );
}

#[test]
fn another_swarms_ticket_or_one_cut_short_is_no_pickup() {
    let dir = tempfile::tempdir().unwrap();
    let t = Tracker::default();
    t.sent(dir.path(), "p", "p", "m1", "t1".into(), NOON, false);
    t.look(dir.path(), "q", NOON, NOON, &[seen("t1", "delivered")]);
    t.look(dir.path(), "p", NOON, NOON, &[seen("t1", "interrupted")]);
    t.look(dir.path(), "p", NOON, NOON, &[seen("t1", "completed")]);
    assert_eq!(stages(dir.path(), "m1"), []);
}

#[test]
fn a_pickup_read_before_the_send_returned_still_counts() {
    let dir = tempfile::tempdir().unwrap();
    let t = Tracker::default();
    t.look(dir.path(), "p", NOON, NOON + 5, &[seen("t1", "delivered")]);
    t.sent(dir.path(), "p", "p", "m1", "t1".into(), NOON + 20, false);
    assert_eq!(stages(dir.path(), "m1"), [("picked_up".into(), NOON + 5)]);
}

#[test]
fn a_reply_shows_its_agent_has_the_message() {
    let dir = tempfile::tempdir().unwrap();
    let t = Tracker::default();
    t.sent(dir.path(), "p", "p", "m1", "t1".into(), NOON, false);
    t.replied(dir.path(), "p", "m1", NOON + 2_000, false);
    assert_eq!(
        stages(dir.path(), "m1"),
        [
            ("picked_up".into(), NOON + 2_000),
            ("first_words".into(), NOON + 2_000)
        ]
    );
}

#[test]
fn a_lead_turn_that_failed_at_its_start_is_no_pickup() {
    let dir = tempfile::tempdir().unwrap();
    let t = Tracker::default();
    let held = |ticket, status, agent: &str| Seen {
        held: true,
        who: Who {
            agent: Some(agent.into()),
            ..Who::default()
        },
        ..seen(ticket, status)
    };
    t.sent(dir.path(), "p", "p", "m1", "t1".into(), NOON, false);
    t.sent(dir.path(), "p", "p", "m2", "t2".into(), NOON, false);
    let changed = [
        held("t1", "completed", "sous"),
        held("t2", "completed", "eng"),
    ];
    t.look(dir.path(), "p", NOON, NOON + 5, &changed);
    // Whenever it does answer, that isn't when it took the message up.
    t.replied(dir.path(), "p", "m1", NOON + 9, false);
    assert_eq!(stages(dir.path(), "m1"), [("first_words".into(), NOON + 9)]);
    assert_eq!(stages(dir.path(), "m2"), [("picked_up".into(), NOON + 5)]);
}

#[test]
fn a_line_cut_short_by_a_crash_costs_only_itself() {
    let dir = tempfile::tempdir().unwrap();
    let add = |id, stage, at| record(dir.path(), "p", id, stage, at, Who::default());
    add("m1", Stage::Sent, NOON);
    let day = dir.path().join("message-timing/2024-10-04.jsonl");
    let mut torn = OpenOptions::new().append(true).open(day).unwrap();
    torn.write_all(b"{\"message\":\"m1\",\"pro").unwrap();
    add("m2", Stage::Sent, NOON);
    assert_eq!(summary(dir.path(), "p", NOON).unwrap().messages, 2);
}

#[test]
fn the_summary_gives_the_last_days_median_and_95_percent_and_counts_the_stand_in_apart() {
    let dir = tempfile::tempdir().unwrap();
    let add = |project: &str, id: &str, stage, at| {
        record(dir.path(), project, id, stage, at, Who::default())
    };
    // Twenty messages sent at 23:59:50, answered after midnight in 11 to 30 seconds.
    let sent = 20_001 * DAY_MS - 10_000;
    for n in 1..=20 {
        let id = format!("m{n}");
        add("p", &id, Stage::Sent, sent);
        add("p", &id, Stage::FirstWords, sent + 90_000);
        add("p", &id, Stage::FirstWords, sent + (10 + n) * 1_000);
    }
    add("p", "m1", Stage::StandIn, sent + 1_800);
    add("p", "m1", Stage::Raced, sent + 1_200);
    // One still waiting, one more than a day old, one of another project, and a reply to a message
    // sent before any were timed.
    add("p", "waiting", Stage::Sent, sent);
    add("p", "waiting", Stage::StandIn, sent + 1_800);
    add("p", "old", Stage::Sent, sent - DAY_MS);
    add("p", "old", Stage::FirstWords, sent + 1);
    add("q", "other", Stage::Sent, sent);
    add("p", "untimed", Stage::FirstWords, sent);
    assert_eq!(
        summary(dir.path(), "p", sent + 60_000).unwrap(),
        Summary {
            messages: 21,
            stages: vec![Timed {
                stage: Stage::FirstWords,
                count: 20,
                median_ms: 20_000,
                p95_ms: 29_000,
            }],
            stand_in: 2,
            raced: 1,
        }
    );
}

#[test]
fn nothing_sent_gives_an_empty_summary() {
    let dir = tempfile::tempdir().unwrap();
    let empty = Summary {
        messages: 0,
        stages: vec![],
        stand_in: 0,
        raced: 0,
    };
    assert_eq!(summary(dir.path(), "p", NOON).unwrap(), empty);
}
