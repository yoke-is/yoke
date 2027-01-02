//! Restart in an agent's ⋯ menu: starts one agent again, with its conversation, that kitchen holds
//! because a turn it had given up on was never seen to end. No other agent is touched.

use crate::bridge::{AgentState, BridgeError, KitchenBridge, Result};
use crate::stop::Stop;
use crate::store::Project;
use serde::Serialize;
use serde_json::Value;
use std::time::{Duration, Instant};

/// How long a press waits for the agent to be back, and how often it looks. Kitchen gives the old
/// session 12 seconds to exit and the new one 30 to check in.
const WAIT: Duration = Duration::from_secs(60);
const LOOK: Duration = Duration::from_secs(1);
/// How many more looks find it still held before a restart whose answer was lost counts as not taken.
/// Kitchen drops the hold as it takes the command, before it answers and before the old session ends,
/// so only a command still on its way in needs the time.
const SETTLED: u32 = 3;

/// What became of a restart kitchen was asked for, as far as its status shows.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum End {
    /// It is up again.
    Back,
    /// It is still starting.
    Starting,
    /// Kitchen holds it. `left`: its old session was never stopped. `why` is what went wrong, in
    /// kitchen's words, when `blocked`, which the agent's row shows, names it.
    Held {
        left: bool,
        why: Option<String>,
        blocked: Value,
    },
    /// Its old session ended and no new one is running.
    Down,
    /// Everything was stopped before it was seen back.
    Stopped,
    /// Nothing says how it ended.
    Unknown,
}

/// Restart `cook`, and answer once it is back or a minute has passed. The project's audit log gets
/// an entry unless kitchen refused, and then nothing was changed. There is nothing to undo: the
/// agent has the conversation it had.
pub fn restart(b: &KitchenBridge, stop: &Stop, project: &Project, cook: &str) -> Result<End> {
    restart_within(b, stop, project, cook, WAIT, LOOK)
}

fn restart_within(
    b: &KitchenBridge,
    stop: &Stop,
    project: &Project,
    cook: &str,
    wait: Duration,
    look: Duration,
) -> Result<End> {
    crate::agents::check_cook(cook)?;
    let k = b.kitchen_of(project)?;
    // In the kitchen turn, so a Stop comes before the restart, which then isn't asked for, or after it.
    let asked = stop.unless_stopped_in_turn(&k, || {
        b.kitchen_call(&k.host, &k.name, &["restart", "--", cook])
    });
    let lost = match asked {
        None => {
            return Err(BridgeError::Refused(
                "Everything is stopped. Resume to restart an agent.".into(),
            ))
        }
        Some(Ok(_)) => None,
        // The answer was lost, so the restart may be under way: the status says.
        Some(Err(e @ (BridgeError::Timeout(_) | BridgeError::Unreachable(_)))) => Some(e),
        Some(Err(e @ BridgeError::Failed(_))) => {
            eprintln!("yoke: kitchen didn't restart {cook} of {}: {e}", project.id);
            if let Some(why) = refusal(project, &e) {
                return Err(BridgeError::Refused(why));
            }
            // It may be under way after any other failure, such as a command that gave up on a slow
            // engine, or an engine that couldn't save that it took it.
            Some(BridgeError::Refused(
                "The swarm engine didn't confirm the restart, and the agent hasn't restarted so far. Look at its row in a minute before you try again.".into(),
            ))
        }
        Some(Err(e)) => return Err(e),
    };
    let end = watch(b, stop, project, cook, lost, wait, look)?;
    log(b, project, cook, &end);
    Ok(end)
}

fn watch(
    b: &KitchenBridge,
    stop: &Stop,
    project: &Project,
    cook: &str,
    lost: Option<BridgeError>,
    wait: Duration,
    look: Duration,
) -> Result<End> {
    let until = Instant::now() + wait;
    let mut unchanged = 0;
    loop {
        if stop.is_stopped() {
            return Ok(End::Stopped);
        }
        // What this look shows, if it's the last one.
        let mut seen = End::Unknown;
        match b.status(project) {
            Ok(status) => match status.agents.iter().find(|a| a.name == cook) {
                // Once kitchen has said yes, a hold is a new one, from a restart that failed.
                Some(a) if lost.is_some() && needs_restart(a) => {
                    // A command whose answer was lost may still be on its way in.
                    unchanged += 1;
                    if let Some(e) = lost.as_ref().filter(|_| unchanged > SETTLED) {
                        // One kitchen couldn't restart reads the same after this press as after an
                        // earlier one.
                        return if tried(a) {
                            Ok(End::Unknown)
                        } else {
                            Err(e.clone())
                        };
                    }
                }
                // Also of one that has exited: its old session ended and the new one didn't start.
                Some(AgentState {
                    blocked: Some(blocked),
                    ..
                }) if startup(blocked) => return Ok(held_again(blocked)),
                Some(a) if a.state == "starting" => seen = End::Starting,
                // For a moment its old session has ended and the new one hasn't begun.
                Some(a) if a.state == "exited" => seen = End::Down,
                // At a prompt or paused on a limit, it is up.
                Some(_) => return Ok(End::Back),
                None => {}
            },
            Err(e) => eprintln!("yoke: reading {cook} of {} as it restarts: {e}", project.id),
        }
        if Instant::now() >= until {
            return Ok(seen);
        }
        std::thread::sleep(look);
    }
}

/// Whether kitchen holds the agent for a turn it never saw end; `needsRestart` in
/// `src/agentLogic.ts` goes by the same words.
fn needs_restart(a: &AgentState) -> bool {
    let blocked = a.blocked.as_ref();
    blocked.is_some_and(|b| reason(b).contains("hasn't seen it end"))
}

/// Kitchen's words for why it holds the agent.
fn reason(blocked: &Value) -> &str {
    blocked["reason"].as_str().unwrap_or_default()
}

/// Whether kitchen says that a restart someone asked for couldn't begin.
fn tried(a: &AgentState) -> bool {
    let blocked = a.blocked.as_ref();
    blocked.is_some_and(|b| reason(b).contains("couldn't restart it"))
}

/// The end of a restart after which kitchen holds the agent, by the sentences it gives for one it
/// left running, one it stopped and couldn't start, and one it was to move to another account.
fn held_again(blocked: &Value) -> End {
    let said = reason(blocked);
    let between = |from: &str, to: &str| {
        let rest = &said[said.find(from)? + from.len()..];
        Some(rest[..rest.find(to)?].to_string())
    };
    let moved = || {
        let rest = between("could not be moved to ", ". It still runs on ")?;
        Some(rest.split_once(": ")?.1.to_string())
    };
    let folder = || {
        let gone = between("left it running because its folder ", " no longer exists")?;
        Some(format!("its folder {gone} no longer exists"))
    };
    End::Held {
        left: ["hasn't seen it end", "left it running", "It still runs on "]
            .iter()
            .any(|words| said.contains(words)),
        why: between("couldn't restart it: ", ". Once that is fixed")
            .or_else(|| between("can't restart it: ", ". Once kitchen peek"))
            .or_else(|| between("the restart failed: ", ". Run kitchen open"))
            .or_else(|| between("after its Claude was stopped: ", ". Run kitchen open"))
            .or_else(moved)
            .or_else(folder)
            // Some of kitchen's reasons are whole sentences.
            .map(|why| why.trim_end_matches('.').to_string()),
        blocked: blocked.clone(),
    }
}

/// Whether kitchen's `blocked` says that a session didn't start. A kitchen too old to give a kind
/// has no `restart` either.
fn startup(blocked: &Value) -> bool {
    blocked["kind"] == "startup"
}

/// Kitchen's refusal in words for the person, for one that says nothing was changed.
fn refusal(project: &Project, e: &BridgeError) -> Option<String> {
    let said = e.to_string();
    let has = |words: &str| said.contains(words);
    // An app update replaces the kitchen command, while a swarm keeps the one it was opened with.
    if has("unrecognized subcommand 'restart'") || has("UNSUPPORTED") {
        let place = if project.is_local() {
            "this Mac"
        } else {
            project.kitchen.host.as_str()
        };
        return Some(format!(
            "Kitchen, the swarm engine on {place}, is too old to restart one agent. Update it, then try again."
        ));
    }
    if crate::kitchen_revive::not_open(e).is_some() || has("unknown kitchen") {
        return Some("This project's agents aren't running.".into());
    }
    let refused = said.split_once("restart refused: ")?.1;
    let known = [
        ("unknown cook", "It isn't in this project's swarm any more."),
        ("already restarting", "It is already restarting."),
        ("isn't held for", "It isn't waiting for a restart any more."),
        ("is working", "It has started working again."),
        (
            "own terminal",
            "It runs in a Terminal window of its own, where Yoke can't restart it.",
        ),
        ("isn't running", "It isn't running any more."),
        (
            "no longer exists",
            "Its folder is gone. Put the folder back, then try again.",
        ),
        (
            "transcript is missing",
            "Its saved conversation is missing, so it couldn't go on with it.",
        ),
    ];
    let known = known.iter().find(|(words, _)| refused.contains(words));
    known.map(|(_, why)| (*why).into())
}

fn log(b: &KitchenBridge, project: &Project, cook: &str, end: &End) {
    let (did, how) = match end {
        End::Back => ("Restarted", "it is back, with its conversation"),
        End::Starting => ("Restarted", "it was still starting after a minute"),
        End::Held { left: true, .. } => {
            ("Tried to restart", "it couldn't be, and was left as it was")
        }
        End::Held { .. } => ("Restarted", "it didn't start again"),
        End::Down => (
            "Restarted",
            "its old session ended, and no new one was running",
        ),
        End::Stopped => (
            "Asked for a restart of",
            "everything was stopped before it was back",
        ),
        End::Unknown => ("Asked for a restart of", "nothing said how it ended"),
    };
    let dir = b.store().dir();
    let host = crate::audit::Actor {
        name: crate::audit::host_name(dir).unwrap_or_else(|| "The owner".into()),
        kind: "person".into(),
        id: None,
    };
    let mut fact = crate::audit::Fact::new(
        crate::yoked::log::now_secs(),
        "agent_restart",
        format!("{did} the agent {cook}: {how}"),
        host,
    );
    fact.agent = Some(cook.into());
    // It cuts in on whatever the agent was doing, which isn't said here.
    fact.said = Some(crate::audit_subject::Said {
        mid_work: true,
        ..Default::default()
    });
    if let Err(e) = crate::audit::record(dir, &project.id, &[fact]) {
        crate::applog::write(&format!("audit log for {} not written: {e}", project.id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    const HELD: &str = r#"{"id":"startup","kind":"startup","reason":"eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it doesn't restart eng1 by itself."}"#;

    /// Kitchen took the restart and couldn't begin it.
    const LEFT: &str = r#"{"id":"startup","kind":"startup","reason":"eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end. Kitchen left it running because it couldn't restart it: Claude is not logged in. Once that is fixed, run kitchen restart eng1 again."}"#;
    const LEFT_SAID: &str = "eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end. Kitchen left it running because it couldn't restart it: Claude is not logged in. Once that is fixed, run kitchen restart eng1 again.";

    /// Writes what `kitchen status` says of eng1 to `file`.
    fn says(rig: &Rig, file: &str, state: &str, blocked: &str) {
        let status = format!(
            r#"{{"kitchen_id":"i1","agents":[{{"name":"sous","role":"sous","state":"idle"}},{{"name":"eng1","role":"eng","state":"{state}","blocked":{blocked}}}]}}"#
        );
        std::fs::write(rig.dir.path().join(file), status).unwrap();
    }

    /// A project whose eng1 is held, and whose kitchen does `restart` when asked to.
    fn held(restart: &str) -> (Rig, Project) {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says(&rig, "now.json", "blocked", HELD);
        rig.kitchen_cases(&format!(
            "  restart) d=$(dirname \"$0\"); {restart} ;;\n  status) cat \"$(dirname \"$0\")/now.json\" ;;"
        ));
        (rig, p)
    }

    fn press(rig: &Rig, p: &Project) -> Result<End> {
        let stop = Stop::load(rig.bridge.store().dir());
        let (wait, look) = (Duration::from_millis(1500), Duration::from_millis(20));
        restart_within(&rig.bridge, &stop, p, "eng1", wait, look)
    }

    fn logged(rig: &Rig, p: &Project) -> Vec<String> {
        let log = crate::audit::read(rig.bridge.store().dir(), &p.id).unwrap();
        log.entries.into_iter().map(|e| e.action).collect()
    }

    const TAKEN: &str = r#"cp "$d/next.json" "$d/now.json"; echo '{}'"#;

    #[test]
    fn a_restarts_entry_doesnt_guess_whose_work_it_cut_in_on() {
        let (rig, p) = held(TAKEN);
        says(&rig, "next.json", "idle", "null");
        assert_eq!(press(&rig, &p).unwrap(), End::Back);
        let log = crate::audit::read(rig.bridge.store().dir(), &p.id).unwrap();
        let e = &log.entries[0];
        assert_eq!(
            [&e.task, &e.accountable, &e.first_asked_by].map(|f| f.as_deref()),
            [Some("Not known"); 3]
        );
    }

    #[test]
    fn a_restart_names_one_agent_and_says_how_it_ended() {
        let asks = r#"{"id":"dialog","kind":"approval","reason":"needs approval"}"#;
        let cases = [
            (
                "idle",
                "null",
                End::Back,
                "Restarted the agent eng1: it is back, with its conversation",
            ),
            (
                "blocked",
                asks,
                End::Back,
                "Restarted the agent eng1: it is back, with its conversation",
            ),
            (
                "starting",
                "null",
                End::Starting,
                "Restarted the agent eng1: it was still starting after a minute",
            ),
            (
                "exited",
                "null",
                End::Down,
                "Restarted the agent eng1: its old session ended, and no new one was running",
            ),
        ];
        for (state, blocked, end, says_log) in cases {
            let (rig, p) = held(TAKEN);
            says(&rig, "next.json", state, blocked);
            assert_eq!(press(&rig, &p), Ok(end), "{state} {blocked}");
            let calls = rig.calls();
            let asked: Vec<_> = calls.iter().filter(|c| c[0] != "status").collect();
            assert_eq!(asked, [&["restart", "--kitchen", "chef", "--", "eng1"]]);
            assert_eq!(logged(&rig, &p), [says_log]);
        }
    }

    #[test]
    fn a_refused_restart_says_why_and_logs_nothing() {
        for (said, why) in [
            (
                "error: unrecognized subcommand 'restart'",
                "too old to restart one agent",
            ),
            (
                r#"ERR_KITCHEN UNSUPPORTED: this kitchen doesn't know the request op "restart"."#,
                "too old to restart one agent",
            ),
            (
                "restart refused: eng1 isn't held for a turn kitchen never saw end",
                "isn't waiting for a restart any more",
            ),
            (
                "restart refused: eng1 is already restarting",
                "already restarting",
            ),
            ("restart refused: eng1 is working", "started working again"),
            (
                "restart refused: eng1 isn't running. kitchen open --resume starts it",
                "isn't running any more",
            ),
            (
                "restart refused: eng1 runs in someone's own terminal",
                "Terminal window",
            ),
            (
                "restart refused: eng1's folder /old no longer exists",
                "folder is gone",
            ),
            (
                "restart refused: eng1's saved transcript is missing",
                "conversation is missing",
            ),
            (
                "restart refused: unknown cook eng1; available: sous",
                "isn't in this project's swarm",
            ),
        ] {
            let (rig, p) = held("cat \"$d/said\" >&2; exit 1");
            std::fs::write(rig.dir.path().join("said"), said).unwrap();
            match press(&rig, &p) {
                Err(BridgeError::Refused(told)) => assert!(told.contains(why), "{said}: {told}"),
                other => panic!("{said}: {other:?}"),
            }
            assert!(logged(&rig, &p).is_empty());
        }
    }

    /// Kitchen's sentences for each way it holds an agent after a restart, from its
    /// `src/supervisor.rs` and `src/claude.rs`.
    #[test]
    fn a_held_agent_was_left_or_did_not_start_and_says_why_in_kitchens_words() {
        for (said, left, why) in [
            (LEFT_SAID, true, Some("Claude is not logged in")),
            (
                "eng1's Claude started before kitchen's delivery mod, and kitchen left it running because it can't restart it: its saved transcript is missing. Once kitchen peek shows no dialog open in it, run /reload-plugins there so it can take tickets.",
                true,
                Some("its saved transcript is missing"),
            ),
            (
                "eng1's Claude started before kitchen's delivery mod, and kitchen left it running because its folder /old/a.b no longer exists. Recreate the folder and kitchen restarts it on the mod with its conversation, or run kitchen clock-out eng1.",
                true,
                Some("its folder /old/a.b no longer exists"),
            ),
            (
                "eng1 could not be moved to work: Claude is not logged in. It still runs on your own login. Once that is fixed, run kitchen move again.",
                true,
                Some("Claude is not logged in"),
            ),
            (
                "eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it doesn't restart eng1 on the delivery mod by itself. To restart it now with its conversation, run kitchen restart eng1. If that turn is still running, this ends it.",
                true,
                None,
            ),
            (
                "eng1's Claude was stopped to restart it on kitchen's delivery mod, but the restart failed: its old Claude (pid 42) did not exit. Run kitchen open --resume to start it again with its conversation.",
                false,
                Some("its old Claude (pid 42) did not exit"),
            ),
            (
                "eng1's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end. Kitchen left it running because it couldn't restart it: Claude is signed out in /Users/sam/.claude, where eng1 was hired. Sign in there again.. Once that is fixed, run kitchen restart eng1 again.",
                true,
                Some("Claude is signed out in /Users/sam/.claude, where eng1 was hired. Sign in there again"),
            ),
            (
                "eng1's move to work failed after its Claude was stopped: no space left. Run kitchen open --resume to start it there with its conversation.",
                false,
                Some("no space left"),
            ),
            (
                "Claude Code 2.1.347 did not load kitchen's delivery mod within 30 seconds, so it can't receive tickets.",
                false,
                None,
            ),
        ] {
            let (rig, p) = held(TAKEN);
            let blocked = serde_json::json!({"id":"startup","kind":"startup","reason":said});
            says(&rig, "next.json", "blocked", &blocked.to_string());
            let end = End::Held {
                left,
                why: why.map(Into::into),
                blocked,
            };
            assert_eq!(press(&rig, &p), Ok(end), "{said}");
            let log = if left {
                "Tried to restart the agent eng1: it couldn't be, and was left as it was"
            } else {
                "Restarted the agent eng1: it didn't start again"
            };
            assert_eq!(logged(&rig, &p), [log], "{said}");
        }
    }

    #[test]
    fn a_command_that_gave_up_on_the_engine_is_judged_by_the_status() {
        for (taken, said) in [
            (true, "Resource temporarily unavailable (os error 35)"),
            (
                true,
                "invalid supervisor response: EOF while parsing a value",
            ),
            // It took the restart and couldn't save that.
            (
                true,
                "restart refused: No space left on device (os error 28)",
            ),
            (
                false,
                "restart refused: No space left on device (os error 28)",
            ),
            (false, "Resource temporarily unavailable (os error 35)"),
        ] {
            let take = if taken {
                r#"cp "$d/next.json" "$d/now.json";"#
            } else {
                ""
            };
            let (rig, p) = held(&format!("{take} cat \"$d/said\" >&2; exit 1"));
            std::fs::write(rig.dir.path().join("said"), said).unwrap();
            says(&rig, "next.json", "idle", "null");
            let end = press(&rig, &p);
            if taken {
                assert_eq!(end, Ok(End::Back), "{said}");
            } else {
                assert!(
                    matches!(&end, Err(BridgeError::Refused(why)) if why.contains("didn't confirm the restart")),
                    "{end:?}"
                );
            }
            assert_eq!(logged(&rig, &p).len(), usize::from(taken));
        }
    }

    /// Makes the rig's ssh lose the connection after the command that leaves a `drop` file.
    fn lossy(rig: &Rig) {
        let (ssh, real) = (rig.dir.path().join("ssh"), rig.dir.path().join("ssh.real"));
        std::fs::rename(&ssh, &real).unwrap();
        std::fs::copy(&real, &ssh).unwrap();
        std::fs::write(
            &ssh,
            "#!/bin/sh\nd=$(dirname \"$0\")\n\"$d/ssh.real\" \"$@\"\nrc=$?\n[ -e \"$d/drop\" ] || exit $rc\nrm \"$d/drop\"\nexit 255\n",
        )
        .unwrap();
    }

    #[test]
    fn a_restart_whose_answer_was_lost_is_judged_by_the_status() {
        for (taken, state, blocked) in [
            (true, "idle", "null"),
            (true, "blocked", LEFT),
            (false, "idle", "null"),
        ] {
            let (rig, _) = held(if taken {
                r#"cp "$d/next.json" "$d/now.json"; touch "$d/drop""#
            } else {
                r#"touch "$d/drop""#
            });
            let p = rig.project("box", "chef", "/work/chef");
            says(&rig, "next.json", state, blocked);
            lossy(&rig);
            let end = press(&rig, &p);
            let log = logged(&rig, &p);
            match (taken, state) {
                (true, "idle") => {
                    assert_eq!(end, Ok(End::Back));
                    assert_eq!(
                        log,
                        ["Restarted the agent eng1: it is back, with its conversation"]
                    );
                }
                // It may be held so since an earlier restart.
                (true, _) => {
                    assert_eq!(end, Ok(End::Unknown));
                    assert_eq!(
                        log,
                        ["Asked for a restart of the agent eng1: nothing said how it ended"]
                    );
                }
                (false, _) => {
                    assert!(matches!(end, Err(BridgeError::Unreachable(_))), "{end:?}");
                    assert!(log.is_empty());
                }
            }
        }
    }

    #[test]
    fn a_restart_kitchen_takes_a_little_after_its_answer_was_lost_is_seen() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        says(&rig, "now.json", "blocked", LEFT);
        says(&rig, "next.json", "idle", "null");
        // The first two looks still find it as an earlier restart left it.
        rig.kitchen_cases(
            "  restart) touch \"$(dirname \"$0\")/drop\" ;;\n  status) d=$(dirname \"$0\"); echo look >> \"$d/looks\"; if [ $(wc -l < \"$d/looks\") -le 2 ]; then cat \"$d/now.json\"; else cat \"$d/next.json\"; fi ;;",
        );
        lossy(&rig);
        assert_eq!(press(&rig, &p), Ok(End::Back));
        assert_eq!(
            logged(&rig, &p),
            ["Restarted the agent eng1: it is back, with its conversation"]
        );
    }

    #[test]
    fn nothing_is_restarted_while_everything_is_stopped() {
        let (rig, p) = held(TAKEN);
        let stop = std::sync::Arc::new(Stop::load(rig.bridge.store().dir()));
        stop.stop_and_wait("key", Duration::from_secs(20));
        let (wait, look) = (Duration::from_millis(200), Duration::from_millis(20));
        let refused = restart_within(&rig.bridge, &stop, &p, "eng1", wait, look);
        assert!(
            matches!(&refused, Err(BridgeError::Refused(why)) if why.starts_with("Everything is stopped")),
            "{refused:?}"
        );
        assert!(rig.calls().iter().all(|c| c[0] != "restart"));
        assert!(logged(&rig, &p).is_empty());
    }

    #[test]
    fn a_stop_while_the_agent_comes_back_ends_the_wait() {
        let (rig, p) = held(TAKEN);
        says(&rig, "next.json", "starting", "null");
        let stop = std::sync::Arc::new(Stop::load(rig.bridge.store().dir()));
        let presser = std::sync::Arc::clone(&stop);
        let pressed = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            presser.stop_and_wait("key", Duration::from_secs(20));
        });
        let (wait, look) = (Duration::from_secs(20), Duration::from_millis(20));
        let end = restart_within(&rig.bridge, &stop, &p, "eng1", wait, look);
        assert_eq!(end, Ok(End::Stopped));
        pressed.join().unwrap();
        assert_eq!(
            logged(&rig, &p),
            ["Asked for a restart of the agent eng1: everything was stopped before it was back"]
        );
    }
}
