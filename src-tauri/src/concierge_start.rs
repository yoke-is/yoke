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
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

/// A swarm by app folder, Mac and name.
type Key = (PathBuf, String, String);

/// The ids of swarms suspended here whose reopen failed: pressing again only has to reopen them.
static DOWN: Mutex<Option<HashMap<Key, String>>> = Mutex::new(None);

fn refused(why: &str) -> BridgeError {
    BridgeError::Refused(why.into())
}

/// Whether kitchen says the Concierge is stuck at its start, or its program ended. An older
/// kitchen gives no kind, and blocks a Concierge for nothing else.
fn stuck(a: &AgentState) -> bool {
    let startup = |b: &serde_json::Value| b.get("kind").is_none_or(|k| k == "startup");
    a.state == "exited" || a.blocked.as_ref().is_some_and(startup)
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
    let key = (b.store().dir().into(), k.host.clone(), k.name.clone());
    let down = || DOWN.lock().unwrap_or_else(|e| e.into_inner());
    let id = match b.status(project) {
        Ok(st) => {
            let sous = (st.sous()).ok_or_else(|| refused("This project has no Concierge."))?;
            if !stuck(sous) {
                return match sous.state.as_str() {
                    "starting" => Err(refused("It is still starting. Give it a minute.")),
                    _ => Ok(()),
                };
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
            b.suspend_kitchen(&k.host, &st.kitchen_id)?;
            down()
                .get_or_insert_with(HashMap::new)
                .insert(key.clone(), st.kitchen_id.clone());
            st.kitchen_id
        }
        Err(e) => match down().as_ref().and_then(|d| d.get(&key)) {
            Some(id) if crate::kitchen_revive::not_open(&e) == Some(true) => id.clone(),
            _ => return Err(e),
        },
    };
    b.reopen_kitchen(k, Some(&id))?;
    if let Some(d) = down().as_mut() {
        d.remove(&key);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    const STUCK: &str = r#"{"name":"sous","role":"sous","state":"blocked","active":null,"blocked":{"kind":"startup","reason":"no check-in"}}"#;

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
            r#"{"name":"sous","role":"sous","state":"exited","active":null}"#,
        ] {
            let f = Fake::new(agent);
            assert_eq!(f.again(), Ok(()));
            assert_eq!(f.changes(), BOTH);
        }
    }

    #[test]
    fn one_that_failed_to_open_is_only_opened_the_next_time() {
        let f = Fake::new(STUCK);
        let fails = f.rig.dir.path().join("open-fails");
        std::fs::write(&fails, "").unwrap();
        assert!(f.again().unwrap_err().contains("not logged in"));
        std::fs::remove_file(&fails).unwrap();
        assert_eq!(f.again(), Ok(()));
        assert_eq!(f.changes(), [BOTH[0], BOTH[1], BOTH[1]]);
        // Suspended by someone else later, it isn't Yoke's to open.
        std::fs::write(f.rig.dir.path().join("down"), "").unwrap();
        assert!(f.again().unwrap_err().contains("is not open"));
        assert_eq!(f.changes().len(), 3);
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
