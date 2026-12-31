//! Slow and failing sessions, through the pool and the message's real record.

use super::*;
use crate::instant::pool::tests::{open_on, wait_for, Fake, Play, HANG};
use crate::instant::pool::Pool;
use crate::instant::race::{run_by, InApp, Times, READING, TIMES};
use crate::instant::said::Roster;
use std::sync::{Arc, Barrier};
use std::time::{Duration, Instant};

type Shown = Vec<(Duration, Option<String>)>;

struct Raced {
    /// What the window was told, and when.
    shown: Shown,
    /// The replies in the thread.
    replies: Vec<String>,
    /// How many tickets the swarm got.
    tickets: usize,
    record: Record,
    node: Arc<Fake>,
    timing: String,
    took: Duration,
}

/// One message with sessions that do as `plays` says for their account; the first is on `a`.
fn race(times: Times, accounts: &[&str], plays: &[(&'static str, Play)]) -> Raced {
    race_with(Some(target("researcher-1")), times, accounts, plays)
}

fn race_with(
    researcher: Option<Target>,
    times: Times,
    accounts: &[&str],
    plays: &[(&'static str, Play)],
) -> Raced {
    let (pool, set, node) = open_on(accounts);
    let pool: Arc<Pool> = Arc::new(pool);
    node.plays.lock().unwrap().extend(plays.iter().cloned());
    let w = World::on(LOCAL);
    let scope = Scope {
        project: w.project.id.clone(),
        channel: crate::channels::GENERAL.into(),
        author: Writer::Host,
        epoch: Default::default(),
    };
    let first = pool.take(&scope, HANG).unwrap();
    assert_eq!(first.session().account().as_str(), "a");
    let World {
        rig,
        project,
        threads,
        id,
        ..
    } = {
        w.message("sous", true);
        w
    };
    let saved = Instant::now();
    let (threads, bridge) = (Arc::new(threads), Arc::new(rig.bridge));
    let shown: Arc<Mutex<Shown>> = Arc::default();
    let (writes, window) = (shown.clone(), shown.clone());
    let (its, b, thread, message) = (
        threads.clone(),
        bridge.clone(),
        project.id.clone(),
        id.clone(),
    );
    let side = InApp {
        threads: threads.clone(),
        bridge: bridge.clone(),
        project: project.id.clone(),
        id: id.clone(),
        roster: Roster {
            lead: target("sous"),
            concierge: "Dragon".into(),
            agents: vec![target("researcher-1")],
            researcher,
        },
        turn: Box::new(|_| Ok(WORDS.into())),
        write: Box::new(move |session, text| {
            let may = its.front_line(&b, &thread, &message, |r, h| r.publish(session, h));
            let may = may.map_err(|e| io::Error::other(e.to_string()))?;
            if may == Some(true) {
                let at = saved.elapsed();
                writes.lock().unwrap().push((at, Some(text.into())));
            }
            Ok(may == Some(true))
        }),
        window: Box::new(move |text| {
            let at = saved.elapsed();
            window.lock().unwrap().push((at, text.map(String::from)));
        }),
    };
    run_by(times, &pool, Arc::new(side), &scope, first, saved);
    let took = saved.elapsed();
    let replies = |threads: &Threads| -> Vec<String> {
        (threads.load(&project.id).unwrap().into_iter())
            .filter_map(|e| match e {
                Event::Reply { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    };
    let count = fs::read_to_string(rig.dir.path().join("count")).unwrap_or_default();
    let logs = fs::read_dir(bridge.store().dir().join("message-timing")).unwrap();
    let raced = Raced {
        shown: shown.lock().unwrap().clone(),
        replies: replies(&threads),
        tickets: count.lines().count(),
        record: threads.handoff_records().peek(&id).unwrap().unwrap(),
        node,
        timing: logs
            .map(|f| fs::read_to_string(f.unwrap().path()).unwrap())
            .collect(),
        took,
    };
    drop((pool, set));
    raced
}

fn words(shown: &Shown) -> Vec<Option<&str>> {
    shown.iter().map(|(_, text)| text.as_deref()).collect()
}

/// None of it comes in a test that doesn't set it.
const NEVER: Times = Times {
    race: HANG,
    reading: HANG,
    decide: HANG,
    finish: HANG,
};

#[test]
fn a_slow_session_gets_yokes_line_by_two_seconds_and_then_the_lead() {
    // A busy computer can wake a thread late, so it gets a second and a third try at the time.
    let mut late = Vec::new();
    for _ in 0..3 {
        let times = Times {
            decide: Duration::from_millis(2_500),
            ..TIMES
        };
        let slow = Play::Slow(&[]);
        let r = race(times, &["a", "b"], &[("a", slow.clone()), ("b", slow)]);
        assert_eq!(words(&r.shown), [Some(READING), None]);
        assert_eq!(r.node.given(), ["a", "b"]);
        let to_lead = "I'm passing this to the lead, and the full answer will come here.";
        assert_eq!(r.replies, [to_lead], "and the line itself is never saved");
        assert_eq!(r.tickets, 1);
        for account in ["a", "b"] {
            wait_for("the sessions' end", || r.node.ended_on(account));
        }
        for stage in ["given", "raced", "stand_in", "decided"] {
            assert!(r.timing.contains(&format!("\"{stage}\"")), "{stage}");
        }
        let at = r.shown[0].0;
        assert!(at >= Duration::from_millis(1_800));
        if at <= Duration::from_secs(2) {
            return;
        }
        late.push(at);
    }
    panic!("the line showed at {late:?}");
}

#[test]
fn two_sessions_that_decide_together_give_one_decision_and_one_reply() {
    for (text, reply, tickets) in [
        ("ANSWER\nIt is in review.", "It is in review.", 0),
        ("HANDOFF lead\nThe lead has it.", "The lead has it.", 1),
    ] {
        for _ in 0..3 {
            let both = Play::Together(Arc::new(Barrier::new(2)), text);
            let times = Times {
                race: Duration::from_millis(100),
                ..NEVER
            };
            let r = race(times, &["a", "b"], &[("a", both.clone()), ("b", both)]);
            assert_eq!(r.node.given(), ["a", "b"]);
            assert_eq!(r.replies, [reply]);
            assert_eq!(r.tickets, tickets);
            assert_eq!(r.record.decision.state, DecisionState::Made);
        }
    }
}

#[test]
fn an_account_at_its_limit_before_its_decision_hands_the_message_to_the_other_at_once() {
    let plays = [
        ("a", Play::Limit(&["ANS"])),
        ("b", Play::Says(&["ANSWER\n", "It is", " in review."])),
    ];
    let r = race(NEVER, &["a", "b"], &plays);
    assert_eq!(r.node.given(), ["a", "b"]);
    assert_eq!((r.replies, r.tickets), (vec!["It is in review.".into()], 0));
    assert!(r.took < HANG);
}

#[test]
fn an_account_at_its_limit_during_its_answer_sends_the_message_to_the_lead() {
    let plays = [
        ("a", Play::Limit(&["ANSWER\n", "It is"])),
        ("b", Play::Says(&["ANSWER\nzqxv"])),
    ];
    let r = race(NEVER, &["a", "b"], &plays);
    assert_eq!(r.node.given(), ["a"], "no second race");
    assert_eq!(r.tickets, 1);
    assert_eq!(r.replies.len(), 1);
    assert!(r.replies[0].starts_with("I'm passing this to the lead"));
    // Nothing at all, when its words and its failure came at once.
    assert_eq!(words(&r.shown).last().copied().flatten(), None);
}

#[test]
fn a_reply_that_never_ends_is_finished_by_yoke() {
    let slow = Play::Slow(&["ANSWER\n", "It is"]);
    let times = Times {
        finish: Duration::from_secs(2),
        ..NEVER
    };
    let r = race(times, &["a", "b"], &[("a", slow)]);
    assert_eq!(words(&r.shown), [Some("It is"), None]);
    assert_eq!((r.replies.len(), r.tickets), (1, 1));
    wait_for("its end", || r.node.ended_on("a"));
}

#[test]
fn words_about_an_agent_that_doesn_t_get_the_message_are_not_waited_for() {
    let times = Times {
        reading: Duration::from_secs(2),
        finish: Duration::from_secs(3),
        ..NEVER
    };
    let slow = Play::Slow(&["HANDOFF researcher\n"]);
    let r = race_with(None, times, &["a", "b"], &[("a", slow)]);
    assert!(r.replies[0].starts_with("I'm passing this to the lead"));
    assert_eq!((r.replies.len(), r.tickets), (1, 1));
    assert_eq!(words(&r.shown), [], "nor Yoke's other line shown");
    wait_for("its end", || r.node.ended_on("a"));
}
