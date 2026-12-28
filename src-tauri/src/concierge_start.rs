//! Starts a new project's Concierge again when it never got going: its Claude was signed out, or
//! it opened and never said it was ready.
//!
//! It suspends the swarm and reopens it, as Stop and Resume do, which keeps the messages waiting
//! for it. `kitchen open --resume` can replace an agent whose saved conversation is gone, so this
//! is only for a Concierge with nothing to lose: it is stuck at its start, has written nothing in
//! the chat of any project it works for, and leads no other agent.

use crate::bridge::{AgentState, BridgeError, KitchenBridge};
use crate::chat::{Event, Threads};
use crate::store::{KitchenRef, Project};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, TryLockError};

/// The swarms suspended here and not open again yet, in the app's folder: a reopen that failed can
/// be tried again after a relaunch too, and a swarm someone else suspended never is.
const FILE: &str = "concierge-reopen.json";

/// Held while a swarm is suspended and reopened, and to change `FILE`.
static TURN: Mutex<()> = Mutex::new(());

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Suspended {
    kitchen: KitchenRef,
    id: String,
}

fn path(b: &KitchenBridge) -> PathBuf {
    b.store().dir().join(FILE)
}

fn suspended(b: &KitchenBridge) -> Vec<Suspended> {
    let saved = std::fs::read(path(b)).ok();
    saved
        .and_then(|s| serde_json::from_slice(&s).ok())
        .unwrap_or_default()
}

/// Saves that `k` was suspended here as `id`, or, with none, that it is open again.
fn save(
    b: &KitchenBridge,
    k: &KitchenRef,
    id: Option<&str>,
    _: &MutexGuard<()>,
) -> std::io::Result<()> {
    let mut all = suspended(b);
    all.retain(|s| s.kitchen != *k);
    all.extend(id.map(|id| Suspended {
        kitchen: k.clone(),
        id: id.into(),
    }));
    crate::setup::write_private(&path(b), &serde_json::to_value(all)?)
}

/// Whether `k` is down because starting its Concierge again suspended it and couldn't reopen it.
pub fn left_down(b: &KitchenBridge, k: &KitchenRef) -> bool {
    suspended(b).iter().any(|s| s.kitchen == *k)
}

/// A status read found `project`'s swarm open. If it was left down, that read may be from before its
/// suspend, so it is read again with no start under way, and forgotten only if it is open now.
pub fn seen_open(b: &KitchenBridge, project: &Project) {
    let k = &project.kitchen;
    if !left_down(b, k) {
        return;
    }
    let turn = match TURN.try_lock() {
        Ok(turn) => turn,
        Err(TryLockError::Poisoned(e)) => e.into_inner(),
        Err(TryLockError::WouldBlock) => return,
    };
    if b.status(project).is_err() {
        return;
    }
    if let Err(e) = save(b, k, None, &turn) {
        eprintln!("yoke: {FILE} not written: {e}");
    }
}

fn refused(why: &str) -> BridgeError {
    BridgeError::Refused(why.into())
}

/// Whether kitchen holds the agent at its start. An older kitchen gives only the words.
fn held_at_start(a: &AgentState) -> bool {
    let Some(b) = &a.blocked else { return false };
    if let Some(kind) = b.get("kind").and_then(|k| k.as_str()) {
        return kind == "startup";
    }
    let reason = b.get("reason").and_then(|r| r.as_str()).or(b.as_str());
    let reason = reason.unwrap_or_default().to_lowercase();
    ["delivery mod", "startup check-in", "waiting at a popup"]
        .iter()
        .any(|w| reason.contains(w))
}

/// Whether the Concierge has written anything in `thread`.
fn spoke(t: &Threads, thread: &str) -> Result<bool, BridgeError> {
    Ok(t.load(thread)?.iter().any(|e| match e {
        Event::Reply { .. } => true,
        Event::Posted { by_concierge, .. } => *by_concierge,
        _ => false,
    }))
}

/// Starts `project`'s Concierge again. `Ok` too when it turns out to be up already.
pub fn again(
    b: &KitchenBridge,
    t: &Threads,
    stop: &crate::stop::Stop,
    project: &Project,
) -> Result<(), BridgeError> {
    let k = &project.kitchen;
    stop.unless_stopped_in_turn(k, || once(b, t, project, k))
        .unwrap_or_else(|| {
            Err(refused(
                "Everything is stopped. Resume first, then try again.",
            ))
        })
}

fn once(
    b: &KitchenBridge,
    t: &Threads,
    project: &Project,
    k: &KitchenRef,
) -> Result<(), BridgeError> {
    let turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let id = match b.status(project) {
        Ok(st) => {
            let sous = (st.sous()).ok_or_else(|| refused("This project has no Concierge."))?;
            if sous.state != "exited" && !held_at_start(sous) {
                return match sous.state.as_str() {
                    "starting" => Err(refused("It is still starting. Give it a minute.")),
                    _ if sous.blocked.is_some() => Err(refused(
                        "It is up, so Yoke won't start it over. Its screen shows what it waits on.",
                    )),
                    _ => Ok(()),
                };
            }
            if sous.changing {
                return Err(refused(
                    "The Concierge is already restarting. Try again in a minute.",
                ));
            }
            if st.agents.len() > 1 {
                return Err(refused(
                    "Other agents work in this project, so Yoke won't start its Concierge over.",
                ));
            }
            for p in b.store().load_projects()?.unwrap_or_default() {
                if p.kitchen == *k && spoke(t, &p.id)? {
                    return Err(refused(
                        "This Concierge has already worked for you, so Yoke won't start it over.",
                    ));
                }
            }
            // Saved first: a suspend that times out may still have taken effect.
            save(b, k, Some(&st.kitchen_id), &turn)?;
            b.suspend_kitchen(&k.host, &st.kitchen_id)
                .map(|()| st.kitchen_id)
        }
        Err(e) => match suspended(b).into_iter().find(|s| s.kitchen == *k) {
            Some(s) if crate::kitchen_revive::not_open(&e) == Some(true) => Ok(s.id),
            _ => return Err(e),
        },
    };
    let done = id.and_then(|id| b.reopen_kitchen(k, Some(&id)));
    log(b, project, done.is_ok());
    done?;
    if let Err(e) = save(b, k, None, &turn) {
        eprintln!("yoke: {FILE} not written: {e}");
    }
    Ok(())
}

/// The project's audit log says that its Concierge was started again, or that it couldn't be.
/// There is nothing to undo: it had done nothing, and its waiting messages are kept.
fn log(b: &KitchenBridge, project: &Project, started: bool) {
    let dir = b.store().dir();
    let host = crate::audit::host_name(dir).unwrap_or_else(|| "The owner".into());
    let mut fact = crate::audit::Fact::new(
        crate::chat::now_ms(),
        "start",
        if started {
            "Started the Concierge again, since it hadn't come up"
        } else {
            "Tried to start the Concierge again, since it hadn't come up, but it didn't start"
        }
        .into(),
        crate::audit::Actor {
            name: host,
            kind: "person".into(),
            id: None,
        },
    );
    fact.agent = Some("sous".into());
    if let Err(e) = crate::audit::record(dir, &project.id, &[fact]) {
        eprintln!("yoke: audit log for {} not written: {e}", project.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    const STUCK: &str = r#"{"name":"sous","role":"sous","state":"blocked","active":null,"blocked":{"kind":"startup","reason":"no check-in"}}"#;
    const OLD_STUCK: &str = r#"{"name":"sous","role":"sous","state":"blocked","active":null,"blocked":{"reason":"startup check-in never came"}}"#;

    struct Fake {
        rig: Rig,
        t: Threads,
        stop: std::sync::Arc<crate::stop::Stop>,
        p: Project,
    }

    impl Fake {
        /// A project whose swarm has `agents`. It is down after a suspend until an open works, and
        /// an `open-fails` file makes opens fail.
        fn new(agents: &str) -> Fake {
            let rig = Rig::with_status(&format!(r#"{{"kitchen_id":"i1","agents":[{agents}]}}"#));
            rig.kitchen_cases(
                r#"  status) [ -e "$(dirname "$0")/down" ] || exit 99
    echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1 ;;
  suspend) : > "$(dirname "$0")/down"; exit 0 ;;
  open) [ -e "$(dirname "$0")/open-fails" ] && { echo "Claude is not logged in" >&2; exit 1; }
    rm -f "$(dirname "$0")/down"; exit 0 ;;"#,
            );
            let k = KitchenRef {
                host: LOCAL.into(),
                name: "chef".into(),
            };
            let p = (rig.bridge.store())
                .add_project("P", "/work/chef", k)
                .unwrap();
            let t = Threads::new(rig.bridge.store().dir());
            let stop = std::sync::Arc::new(crate::stop::Stop::load(&rig.dir.path().join("stop")));
            Fake { rig, t, stop, p }
        }

        fn again(&self) -> Result<(), String> {
            again(&self.rig.bridge, &self.t, &self.stop, &self.p).map_err(|e| e.to_string())
        }

        /// The calls that change the swarm.
        fn changes(&self) -> Vec<String> {
            let calls = self.rig.calls().into_iter().map(|c| c.join(" "));
            calls
                .filter(|c| c.starts_with("suspend") || c.starts_with("open"))
                .collect()
        }
    }

    const BOTH: [&str; 2] = [
        "suspend --kitchen-id i1",
        "open --kitchen-id i1 --resume --detach --no-wait",
    ];

    #[test]
    fn a_concierge_that_never_started_is_started_again() {
        for agent in [
            STUCK,
            OLD_STUCK,
            r#"{"name":"sous","role":"sous","state":"exited","active":null}"#,
        ] {
            let f = Fake::new(agent);
            assert_eq!(f.again(), Ok(()));
            assert_eq!(f.changes(), BOTH);
            assert!(!left_down(&f.rig.bridge, &f.p.kitchen));
            let log = crate::audit::read(f.rig.bridge.store().dir(), &f.p.id).unwrap();
            assert!(log.entries[0].action.starts_with("Started the Concierge"));
        }
    }

    #[test]
    fn one_that_failed_to_open_is_only_opened_the_next_time() {
        let f = Fake::new(STUCK);
        let fails = f.rig.dir.path().join("open-fails");
        std::fs::write(&fails, "").unwrap();
        assert!(f.again().unwrap_err().contains("not logged in"));
        assert!(left_down(&f.rig.bridge, &f.p.kitchen));
        let log = crate::audit::read(f.rig.bridge.store().dir(), &f.p.id).unwrap();
        assert!(log.entries[0].action.contains("didn't start"));
        std::fs::remove_file(&fails).unwrap();
        assert_eq!(f.again(), Ok(()));
        assert_eq!(f.changes(), [BOTH[0], BOTH[1], BOTH[1]]);
        // Suspended by someone else later, it isn't Yoke's to open.
        std::fs::write(f.rig.dir.path().join("down"), "").unwrap();
        assert!(f.again().unwrap_err().contains("is not open"));
        assert_eq!(f.changes().len(), 3);
    }

    #[test]
    fn one_seen_open_since_is_no_longer_left_down_except_during_a_start() {
        let f = Fake::new(STUCK);
        let (b, k) = (&f.rig.bridge, &f.p.kitchen);
        let turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
        save(b, k, Some("i1"), &turn).unwrap();
        seen_open(b, &f.p);
        assert!(left_down(b, k));
        drop(turn);
        // Another test may hold the turn for a moment.
        for _ in 0..100 {
            seen_open(b, &f.p);
            if !left_down(b, k) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("still left down");
    }

    #[test]
    fn a_read_from_before_a_failed_start_leaves_the_swarm_startable() {
        let f = Fake::new(STUCK);
        let (b, k) = (&f.rig.bridge, &f.p.kitchen);
        let fails = f.rig.dir.path().join("open-fails");
        std::fs::write(&fails, "").unwrap();
        assert!(b.status(&f.p).is_ok());
        assert!(f.again().is_err());
        assert!(b.status(&f.p).is_err() && left_down(b, k));
        // The first read ends only now, with nothing else holding the turn.
        while TURN.try_lock().is_err() {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        seen_open(b, &f.p);
        assert!(left_down(b, k));
        std::fs::remove_file(&fails).unwrap();
        assert_eq!(f.again(), Ok(()));
        assert!(!left_down(b, k));
    }

    #[test]
    fn one_that_is_up_starting_or_has_agents_is_left_alone() {
        let agent = |state: &str| {
            format!(r#"{{"name":"sous","role":"sous","state":"{state}","active":null}}"#)
        };
        for (agents, says) in [
            (agent("idle"), None),
            (agent("busy"), None),
            (agent("starting"), Some("still starting")),
            (agent("paused"), None),
            (
                r#"{"name":"sous","role":"sous","state":"busy","active":"t1","blocked":{"reason":"Claude blocked, needs approval: Bash"}}"#.into(),
                Some("It is up"),
            ),
            (
                r#"{"name":"sous","role":"sous","state":"blocked","active":"t1","blocked":{"kind":"approval","reason":"Needs approval: Bash"}}"#.into(),
                Some("It is up"),
            ),
            (
                format!(r#"{STUCK},{{"name":"ana","role":"eng","state":"idle"}}"#),
                Some("Other agents"),
            ),
        ] {
            let f = Fake::new(&agents);
            match (f.again(), says) {
                (Ok(()), None) => {}
                (Err(e), Some(says)) => assert!(e.contains(says), "{e}"),
                (other, _) => panic!("{agents}: {other:?}"),
            }
            assert!(f.changes().is_empty(), "{agents}");
        }
    }

    #[test]
    fn one_changing_its_model_is_left_alone_until_the_change_fails() {
        for (state, blocked) in [
            ("exited", "null"),
            ("blocked", r#"{"kind":"startup","reason":"no check-in"}"#),
        ] {
            let lead = |moving: bool| {
                format!(
                    r#"{{"name":"sous","role":"sous","state":"{state}","active":null,"blocked":{blocked},"lead_cutover":{{"account":null,"moving":{moving}}}}}"#
                )
            };
            let f = Fake::new(&lead(true));
            let st = f.rig.bridge.status(&f.p).unwrap();
            assert_eq!(
                serde_json::to_value(st).unwrap()["agents"][0]["changing"],
                true
            );
            assert!(f.again().unwrap_err().contains("already restarting"));
            assert!(f.changes().is_empty());
            let failed = Fake::new(&lead(false));
            assert_eq!(failed.again(), Ok(()));
            assert_eq!(failed.changes(), BOTH);
        }
    }

    #[test]
    fn one_that_has_written_in_any_of_its_projects_is_left_alone() {
        let f = Fake::new(STUCK);
        let other = (f.rig.bridge.store())
            .add_project("Q", "/work/chef/q", f.p.kitchen.clone())
            .unwrap();
        let said = Event::Reply {
            id: "01A".into(),
            at: 1,
            file: "01A.md".into(),
            seq: None,
            is_final: true,
            text: "Done.".into(),
            from: None,
        };
        f.t.append(&other.id, &[said]).unwrap();
        assert!(f.again().unwrap_err().contains("already worked"));
        assert!(f.changes().is_empty());
    }

    #[test]
    fn nothing_starts_while_everything_is_stopped() {
        let f = Fake::new(STUCK);
        f.stop.stop("key");
        assert!(f.again().unwrap_err().contains("Everything is stopped"));
        assert!(f.rig.calls().is_empty());
    }
}
