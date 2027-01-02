//! Starts a new project's Concierge again when it never got going: its Claude was signed out, or
//! it opened and never said it was ready.
//!
//! It suspends the swarm, then has Kitchen start the Concierge over and hand it the messages that
//! waited. `kitchen start-over` gives it a new conversation, so this is only for a Concierge with
//! nothing to lose: it never came up, has written nothing in the chat of any project it works for,
//! and leads no other agent. Nothing is suspended where that Mac's Kitchen can't start it over.

use crate::agents_start::{self, Started};
use crate::bridge::{AgentState, BridgeError, KitchenBridge};
use crate::chat::{Event, Threads};
use crate::store::{KitchenRef, Project};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, TryLockError};

/// The swarms suspended here and not open again yet, in the app's folder: a start that failed can
/// be tried again after a relaunch too, and a swarm someone else suspended never is.
const FILE: &str = "concierge-reopen.json";

/// Held while a swarm is suspended and started over, and to change `FILE`.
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

/// Whether `k` is down because starting its Concierge again suspended it and couldn't start it.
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

/// Whether kitchen holds the agent because it never came up. Kitchen gives the same kind to one it
/// left running, such as one in the middle of a turn, so the words decide: any others leave it be.
/// `heldAtStart` in `src/agentLogic.ts` goes by the same ones.
fn held_at_start(a: &AgentState) -> bool {
    let Some(b) = &a.blocked else { return false };
    if (b.get("kind").and_then(|k| k.as_str())).is_some_and(|kind| kind != "startup") {
        return false;
    }
    let reason = b.get("reason").and_then(|r| r.as_str()).or(b.as_str());
    let reason = reason.unwrap_or_default().to_lowercase();
    ["startup check-in", "waiting at a popup"]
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

/// Whether Start it again can be offered for `project`. Starts nothing.
pub fn offered(b: &KitchenBridge, project: &Project) -> Result<bool, BridgeError> {
    agents_start::can_start_over(b, &project.kitchen, None)
}

/// Starts `project`'s Concierge again. `Ok` too when it turns out to be up already, or is still
/// starting after a while: its status says which.
pub fn again(
    b: &KitchenBridge,
    t: &Threads,
    stop: &crate::stop::Stop,
    project: &Project,
) -> Result<(), BridgeError> {
    again_within(b, t, stop, project, agents_start::START_TIMEOUT)
}

fn again_within(
    b: &KitchenBridge,
    t: &Threads,
    stop: &crate::stop::Stop,
    project: &Project,
    wait: std::time::Duration,
) -> Result<(), BridgeError> {
    let k = &project.kitchen;
    let stopped = || refused("Everything is stopped. Resume first, then try again.");
    let turn = TURN.lock().unwrap_or_else(|e| e.into_inner());
    let suspended = stop.unless_stopped_in_turn(k, || suspend(b, t, project, &turn));
    let id = match suspended.unwrap_or_else(|| Err(stopped().into())) {
        Ok(Some(id)) => id,
        Ok(None) => return Ok(()),
        Err(Failed::Untouched(e)) => return Err(e),
        Err(Failed::Suspending(e)) => {
            log(b, project, Went::Failed);
            return Err(e);
        }
    };
    // Outside Stop's turn: it can take a minute, which a Stop pressed meanwhile must not wait for.
    let started = agents_start::start_over(b, stop, k, &id, wait);
    let went = match &started {
        Started::Up { .. } => Went::Up,
        // It checked in, and its status says what it waits on.
        Started::Refused { code, .. }
            if matches!(code.as_str(), "lead_blocked" | "lead_paused") =>
        {
            Went::Up
        }
        Started::Busy { .. } | Started::Unknown { .. } => Went::Asked,
        // Kitchen took the start, and a Stop pressed meanwhile couldn't confirm that it ended.
        Started::Failed { .. } if stop.is_stopped() => Went::Asked,
        _ => Went::Failed,
    };
    log(b, project, went);
    if went == Went::Up {
        if let Err(e) = save(b, k, None, &turn) {
            eprintln!("yoke: {FILE} not written: {e}");
        }
    }
    if went == Went::Up || matches!(started, Started::Busy { .. }) {
        return Ok(());
    }
    Err(match started {
        Started::Stopped => stopped(),
        Started::Unsupported => refused(CANT),
        Started::Refused { text, .. } => BridgeError::Failed(text),
        Started::Mismatch { problem }
        | Started::Unreachable { problem }
        | Started::Failed { problem } => BridgeError::Failed(problem),
        Started::Unknown { problem } => {
            crate::applog::write(&format!(
                "start of {}'s Concierge not confirmed: {problem}",
                project.id
            ));
            refused(UNSURE)
        }
        Started::Up { .. } | Started::Busy { .. } => unreachable!("it didn't fail"),
    })
}

/// Said where that Mac's Kitchen can't start a Concierge over; nothing was changed.
const CANT: &str = "This version of Yoke can't start it again safely yet. File a ticket from Help to get it started.";

/// Said when a start was asked for and its outcome couldn't be read.
const UNSURE: &str = "Yoke asked it to start, but couldn't confirm that it did. Give it a minute before you try again.";

/// How a start went, as far as Yoke has seen.
#[derive(Clone, Copy, PartialEq)]
enum Went {
    /// Its status showed the Concierge checked in.
    Up,
    /// Kitchen was asked, and Yoke hasn't seen the Concierge ready.
    Asked,
    Failed,
}

/// Why nothing is suspended for a start.
enum Failed {
    /// Nothing was asked of the swarm.
    Untouched(BridgeError),
    /// The suspend failed, or its answer was lost.
    Suspending(BridgeError),
}

impl<E: Into<BridgeError>> From<E> for Failed {
    fn from(e: E) -> Failed {
        Failed::Untouched(e.into())
    }
}

/// Suspends `project`'s swarm for a new start and gives its id, or none when its Concierge is up.
/// One an earlier start left down needs no suspend. Changes nothing where Kitchen can't start it over.
fn suspend(
    b: &KitchenBridge,
    t: &Threads,
    project: &Project,
    turn: &MutexGuard<()>,
) -> Result<Option<String>, Failed> {
    let k = &project.kitchen;
    let can = |id: &str| match agents_start::can_start_over(b, k, Some(id)) {
        Ok(true) => Ok(()),
        Ok(false) => Err(refused(CANT)),
        Err(e) => Err(e),
    };
    let st = match b.status(project) {
        Ok(st) => st,
        Err(e) => match suspended(b).into_iter().find(|s| s.kitchen == *k) {
            Some(s) if crate::kitchen_revive::not_open(&e) == Some(true) => {
                can(&s.id)?;
                return Ok(Some(s.id));
            }
            _ => return Err(e.into()),
        },
    };
    let sous = (st.sous()).ok_or_else(|| refused("This project has no Concierge."))?;
    if sous.state != "exited" && !held_at_start(sous) {
        return match sous.state.as_str() {
            "starting" => Err(refused("It is still starting. Give it a minute.").into()),
            _ if sous.blocked.is_some() => Err(refused(
                "It is up, so Yoke won't start it over. Its screen shows what it waits on.",
            )
            .into()),
            _ => Ok(None),
        };
    }
    if st.agents.len() > 1 {
        return Err(refused(
            "Other agents work in this project, so Yoke won't start its Concierge over.",
        )
        .into());
    }
    for p in b.store().load_projects()?.unwrap_or_default() {
        if p.kitchen == *k && spoke(t, &p.id)? {
            return Err(refused(
                "This Concierge has already worked for you, so Yoke won't start it over.",
            )
            .into());
        }
    }
    can(&st.kitchen_id)?;
    // Saved first: a suspend that times out may still have taken effect.
    save(b, k, Some(&st.kitchen_id), turn)?;
    b.suspend_kitchen(&k.host, &st.kitchen_id)
        .map_err(Failed::Suspending)?;
    Ok(Some(st.kitchen_id))
}

/// The project's audit log says how starting its Concierge again went.
/// There is nothing to undo: it had done nothing, and its waiting messages are kept.
fn log(b: &KitchenBridge, project: &Project, went: Went) {
    let dir = b.store().dir();
    let host = crate::audit::host_name(dir).unwrap_or_else(|| "The owner".into());
    let mut fact = crate::audit::Fact::new(
        crate::chat::now_ms(),
        "start",
        match went {
            Went::Up => "Started the Concierge again, since it hadn't come up",
            Went::Asked => "Asked the Concierge to start again, since it hadn't come up, but hadn't seen it ready yet",
            Went::Failed => "Tried to start the Concierge again, since it hadn't come up, but it didn't start",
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

    const STUCK: &str = r#"{"name":"sous","role":"sous","state":"blocked","active":null,"blocked":{"kind":"startup","reason":"No startup check-in within 30 seconds; the agent may be waiting at a popup."}}"#;
    const OLD_STUCK: &str = r#"{"name":"sous","role":"sous","state":"blocked","active":null,"blocked":{"reason":"startup check-in never came"}}"#;

    struct Fake {
        rig: Rig,
        t: Threads,
        stop: std::sync::Arc<crate::stop::Stop>,
        p: Project,
    }

    impl Fake {
        /// A project whose swarm has `agents`. It is down after a suspend until it is started over,
        /// after which its lead is up. Files beside it change how it answers: `start-fails` makes
        /// starts fail, `old-kitchen` takes `start-over` away, `at-prompt` starts the lead at one,
        /// `unready` holds the number of status reads before the lead is ready, `unreadable` fails
        /// those reads, `says-starting` answers a start before it is up, `block` keeps a start
        /// waiting until it goes, and `suspend-fails` makes suspends fail.
        fn new(agents: &str) -> Fake {
            let rig = Rig::with_status(&format!(r#"{{"kitchen_id":"i1","agents":[{agents}]}}"#));
            rig.kitchen_cases(
                r#"  ls) d=$(dirname "$0"); up=true; [ -e "$d/down" ] && up=false
    ops='"suspend","start-over","start-delivery"'; [ -e "$d/old-kitchen" ] && ops='"suspend","start-delivery"'
    echo "{\"operations\":[$ops],\"kitchens\":[{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$up}]}" ;;
  status) d=$(dirname "$0")
    if [ -e "$d/down" ]; then
      echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1
    fi
    [ -e "$d/started" ] || exit 99
    [ -e "$d/unreadable" ] && { echo "disk I/O error" >&2; exit 1; }
    held=null; [ -e "$d/at-prompt" ] && held='{"kind":"approval","reason":"Needs approval: Bash"}'
    ready=true; left=$(cat "$d/unready" 2>/dev/null || echo 0)
    [ "$left" -gt 0 ] && { ready=false; echo $((left - 1)) > "$d/unready"; }
    waits=null; [ -e "$d/released" ] || waits='"a1"'
    echo "{\"kitchen_id\":\"i1\",\"delivery\":{\"awaiting_release\":$waits},\"agents\":[{\"name\":\"sous\",\"role\":\"sous\",\"state\":\"idle\",\"ready\":$ready,\"alive\":true,\"blocked\":$held}]}" ;;
  suspend) d=$(dirname "$0"); [ -e "$d/suspend-fails" ] && { echo "disk I/O error" >&2; exit 1; }
    : > "$d/down"; exit 0 ;;
  start-over) d=$(dirname "$0")
    [ -e "$d/start-fails" ] && { echo '{"code":"not_signed_in","text":"Claude is not logged in"}'; exit 0; }
    : > "$d/starting"; while [ -e "$d/block" ]; do sleep 0.05; done
    code=started_over; [ -e "$d/says-starting" ] && code=starting
    rm -f "$d/down"; : > "$d/started"; echo "{\"code\":\"$code\",\"attempt\":\"a1\"}" ;;
  start-delivery) : > "$(dirname "$0")/released"; echo '{"code":"released"}' ;;"#,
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

        fn set(&self, file: &str, words: &str) {
            std::fs::write(self.rig.dir.path().join(file), words).unwrap();
        }

        fn has(&self, file: &str) -> bool {
            self.rig.dir.path().join(file).exists()
        }

        /// The newest line of the project's audit log.
        fn logged(&self) -> String {
            let log = crate::audit::read(self.rig.bridge.store().dir(), &self.p.id).unwrap();
            log.entries[0].action.clone()
        }

        /// The calls that change the swarm.
        fn changes(&self) -> Vec<String> {
            let calls = self.rig.calls().into_iter().map(|c| c.join(" "));
            calls
                .filter(|c| {
                    ["suspend", "start-", "open", "resume"]
                        .iter()
                        .any(|w| c.starts_with(w))
                })
                .collect()
        }
    }

    const ALL: [&str; 3] = [
        "suspend --kitchen-id i1",
        "start-over --kitchen-id i1",
        "start-delivery a1 --kitchen-id i1",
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
            assert_eq!(f.changes(), ALL);
            assert!(!left_down(&f.rig.bridge, &f.p.kitchen));
            let log = crate::audit::read(f.rig.bridge.store().dir(), &f.p.id).unwrap();
            assert!(log.entries[0].action.starts_with("Started the Concierge"));
        }
    }

    #[test]
    fn one_that_failed_to_start_is_only_started_the_next_time() {
        let f = Fake::new(STUCK);
        let fails = f.rig.dir.path().join("start-fails");
        std::fs::write(&fails, "").unwrap();
        assert!(f.again().unwrap_err().contains("not logged in"));
        assert!(left_down(&f.rig.bridge, &f.p.kitchen));
        let log = crate::audit::read(f.rig.bridge.store().dir(), &f.p.id).unwrap();
        assert!(log.entries[0].action.contains("didn't start"));
        std::fs::remove_file(&fails).unwrap();
        assert_eq!(f.again(), Ok(()));
        assert_eq!(f.changes(), [ALL[0], ALL[1], ALL[1], ALL[2]]);
        // Suspended by someone else later, it isn't Yoke's to open.
        std::fs::write(f.rig.dir.path().join("down"), "").unwrap();
        assert!(f.again().unwrap_err().contains("is not open"));
        assert_eq!(f.changes().len(), 4);
    }

    #[test]
    fn where_kitchen_cant_start_it_over_nothing_is_suspended() {
        let f = Fake::new(STUCK);
        let old = f.rig.dir.path().join("old-kitchen");
        std::fs::write(&old, "").unwrap();
        assert!(!offered(&f.rig.bridge, &f.p).unwrap());
        assert!(f.again().unwrap_err().contains("File a ticket"));
        assert_eq!(f.changes(), Vec::<String>::new());
        assert!(!left_down(&f.rig.bridge, &f.p.kitchen));
        std::fs::remove_file(&old).unwrap();
        assert!(offered(&f.rig.bridge, &f.p).unwrap());
        assert_eq!(f.again(), Ok(()));
    }

    #[test]
    fn one_that_starts_at_a_prompt_is_up_and_its_messages_wait() {
        let f = Fake::new(STUCK);
        std::fs::write(f.rig.dir.path().join("at-prompt"), "").unwrap();
        assert_eq!(f.again(), Ok(()));
        assert_eq!(f.changes(), ALL[..2]);
        assert!(!left_down(&f.rig.bridge, &f.p.kitchen));
    }

    #[test]
    fn one_slow_to_be_ready_is_asked_to_start_once_and_then_gets_its_messages() {
        for says_starting in [false, true] {
            let f = Fake::new(STUCK);
            f.set("unready", "2");
            if says_starting {
                f.set("says-starting", "");
            }
            assert_eq!(f.again(), Ok(()));
            assert_eq!(f.changes(), ALL, "{says_starting}");
            assert!(f.logged().starts_with("Started the Concierge"));
        }
    }

    #[test]
    fn one_never_seen_ready_isnt_said_to_have_started() {
        let f = Fake::new(STUCK);
        f.set("unready", "1000");
        let wait = std::time::Duration::from_millis(100);
        assert!(again_within(&f.rig.bridge, &f.t, &f.stop, &f.p, wait).is_ok());
        assert_eq!(f.changes(), ALL[..2]);
        assert!(f.logged().starts_with("Asked the Concierge to start again"));
        assert!(left_down(&f.rig.bridge, &f.p.kitchen));
    }

    #[test]
    fn one_whose_start_couldnt_be_confirmed_isnt_said_to_have_failed() {
        let f = Fake::new(STUCK);
        f.set("unreadable", "");
        let wait = std::time::Duration::from_millis(100);
        let said = again_within(&f.rig.bridge, &f.t, &f.stop, &f.p, wait).unwrap_err();
        assert!(
            matches!(&said, BridgeError::Refused(w) if w.contains("couldn't confirm")),
            "{said}"
        );
        assert_eq!(f.changes(), ALL[..2]);
        assert!(f.logged().starts_with("Asked the Concierge to start again"));
        assert!(left_down(&f.rig.bridge, &f.p.kitchen));
    }

    #[test]
    fn a_stop_pressed_while_it_starts_doesnt_wait_and_ends_with_it_suspended() {
        let until = |what: &str, done: &dyn Fn() -> bool| {
            let since = std::time::Instant::now();
            while !done() {
                assert!(since.elapsed().as_secs() < 60, "{what}");
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        };
        for (suspends, says_starting) in
            [(true, false), (true, true), (false, false), (false, true)]
        {
            let f = Fake::new(STUCK);
            if says_starting {
                f.set("says-starting", "");
            }
            let kitchens = std::sync::Arc::new(f.rig.another_yoke());
            f.stop.set_kitchens(kitchens as _);
            f.set("block", "");
            let said = std::thread::scope(|s| {
                let press = s.spawn(|| f.again());
                until("it starts", &|| f.has("starting"));
                f.stop.stop("button");
                // The start goes on until `block` goes, and Stop is over before that.
                until("Stop settles", &|| f.stop.state().settled);
                assert!(!press.is_finished());
                if !suspends {
                    f.set("suspend-fails", "");
                }
                std::fs::remove_file(f.rig.dir.path().join("block")).unwrap();
                press.join().unwrap().unwrap_err()
            });
            assert!(!f.changes().iter().any(|c| c.starts_with("start-delivery")));
            assert_eq!(f.has("down"), suspends, "{said} {says_starting}");
            if suspends {
                assert!(said.contains("Everything is stopped"), "{said}");
            } else {
                assert!(said.contains("hasn't confirmed"), "{said}");
                assert!(f.logged().starts_with("Asked the Concierge to start again"));
            }
        }
    }

    #[test]
    fn one_held_while_it_runs_is_left_alone() {
        for reason in [
            "sous's Claude is still in a turn it began before kitchen's update, so it can't take tickets yet. Kitchen restarts it on the delivery mod, with its conversation, when the turn ends.",
            "sous's Claude has a turn that was released or interrupted, and kitchen hasn't seen it end, so it can't restart sous on the delivery mod.",
            "sous's Claude started before kitchen's delivery mod, and kitchen left it running because its folder /work/chef no longer exists. Recreate the folder and kitchen restarts it on the mod with its conversation, or run kitchen clock-out sous.",
        ] {
            let f = Fake::new(&format!(
                r#"{{"name":"sous","role":"sous","state":"blocked","active":null,"blocked":{{"kind":"startup","reason":"{reason}"}}}}"#
            ));
            assert!(f.again().unwrap_err().contains("It is up"), "{reason}");
            assert!(f.changes().is_empty(), "{reason}");
        }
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
        // Another test may hold the turn for as long as its start takes.
        let since = std::time::Instant::now();
        while since.elapsed().as_secs() < 300 {
            seen_open(b, &f.p);
            if !left_down(b, k) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("still left down");
    }

    #[test]
    fn a_read_from_before_a_failed_start_leaves_the_swarm_startable() {
        let f = Fake::new(STUCK);
        let (b, k) = (&f.rig.bridge, &f.p.kitchen);
        let fails = f.rig.dir.path().join("start-fails");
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
