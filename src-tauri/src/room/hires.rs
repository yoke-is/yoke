//! An Owner's new agent from the host's Approve to its answer: queued behind the one now
//! starting, starting, then added, or failed and kept for the host's Retry or Deny.

use super::{Ack, Answer, Approval, Frame, Held, HostRoom, Member, OwnerAsk, RoomRole, Sous};
use super::{APPROVAL_NOT_LOGGED, OWNERS_HIRE};
use crate::seal::RoomKey;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

/// How long a start may go unanswered before the host is told and the next one goes. Each command
/// a start runs has its own, shorter limit, so one this late is most likely behind a slow Mac.
pub(super) const PATIENCE: Duration = Duration::from_secs(5 * 60);
/// How long the host's window shows that an agent was added.
const ADDED_FOR: u64 = 60_000;

/// A start that hadn't answered after `PATIENCE`.
pub const HIRE_NO_ANSWER: &str =
    "It hasn't answered for 5 minutes. It may still start, and Retry won't add a second one";
/// A start whose answer was lost: Yoke quit, or the room was opened again, meanwhile.
pub const HIRE_CUT_OFF: &str =
    "Yoke closed before it heard whether the agent started. Retry won't add a second one";
/// Why Deny, or its sender's cancel, can't stop a start that is under way.
pub const HIRE_UNDER_WAY: &str =
    "It's already starting, so it can't be stopped here. Once it's added, it can be retired in Agents";

/// Why a start that ran out of time before its agent was added wasn't let go on.
pub const HIRE_TOO_LATE: &str = "It took too long, so the agent wasn't started. Try again";
/// Why a start that everything was stopped under wasn't let go on.
pub const HIRE_STOPPED: &str = "Everything was stopped before the agent started. Try again";

/// Until when a start may still add its agent; None once whoever asked may no longer add one.
/// Its `Hiring` owns it, so a start the room has let go of may not either.
pub(super) type Permit = Mutex<Option<Instant>>;

fn may_start(permit: &Weak<Permit>) -> Result<(), String> {
    let permit = permit.upgrade().ok_or(super::HIRE_LOST)?;
    let until = *permit.lock().unwrap_or_else(|e| e.into_inner());
    match until {
        None => Err(OWNERS_HIRE.into()),
        Some(until) if Instant::now() >= until => Err(HIRE_TOO_LATE.into()),
        Some(_) => Ok(()),
    }
}

impl super::Hiring {
    fn permit_until(&self, until: Option<Instant>) {
        *self.permit.lock().unwrap_or_else(|e| e.into_inner()) = until;
    }
}

/// The start whose turn it is on this Mac: one at a time, so each counts the agents the one
/// before started.
struct Holder {
    permit: Weak<Permit>,
    /// It is adding its agent, so nobody takes its turn before it has finished.
    adding: bool,
}

fn holder() -> MutexGuard<'static, Option<Holder>> {
    static HOLDER: Mutex<Option<Holder>> = Mutex::new(None);
    HOLDER.lock().unwrap_or_else(|e| e.into_inner())
}

/// A start's turn, given up when dropped.
pub(super) struct Turn(Weak<Permit>);

impl Turn {
    /// Wait for the turn while `permit` lasts. One whose holder may no longer start is taken over.
    pub(super) fn wait(permit: Weak<Permit>) -> Result<Turn, String> {
        loop {
            may_start(&permit)?;
            let mut now = holder();
            if (now.as_ref()).is_none_or(|h| !h.adding && may_start(&h.permit).is_err()) {
                *now = Some(Holder {
                    permit: permit.clone(),
                    adding: false,
                });
                return Ok(Turn(permit));
            }
            drop(now);
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Whether its agent may be added now, asked just before it is: still its turn, still
    /// allowed, and nothing stopped in the app's folder `dir`. From a yes on, the turn is kept.
    pub(super) fn add(&self, dir: &Path) -> Result<(), String> {
        let mut now = holder();
        may_start(&self.0)?;
        if !super::running_in(dir) {
            return Err(HIRE_STOPPED.into());
        }
        let mine = now.as_mut().filter(|h| h.permit.ptr_eq(&self.0));
        mine.ok_or(HIRE_TOO_LATE)?.adding = true;
        Ok(())
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let mut now = holder();
        if now.as_ref().is_some_and(|h| h.permit.ptr_eq(&self.0)) {
            *now = None;
        }
    }
}

/// Where an approved new agent's start is. One approved with none of these is queued.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum HireStart {
    Starting,
    /// It waits for the host again: Retry, or Deny.
    Failed {
        error: String,
    },
}

/// An Owner's new agent that started on the host's Approve, for the host's window.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AddedHire {
    pub member: String,
    pub id: String,
    pub name: String,
    /// When, in ms since the epoch.
    pub at: u64,
}

impl Held {
    pub(super) fn is_starting(&self) -> bool {
        (self.hire.as_ref()).is_some_and(|x| x.start == Some(HireStart::Starting))
    }
}

/// A start that was under way when the room was last saved has lost its answer.
pub(super) fn cut_off(held: &mut [Held]) {
    for h in held.iter_mut().filter(|h| h.is_starting()) {
        if let Some(x) = &mut h.hire {
            let error = HIRE_CUT_OFF.into();
            x.start = Some(HireStart::Failed { error });
        }
    }
}

impl HostRoom {
    /// Whether a new agent is starting, so the next one waits its turn. One that ran out of
    /// `PATIENCE` no longer holds up the rest.
    pub(super) fn start_busy(&self) -> bool {
        self.hiring.iter().any(|h| !h.late)
    }

    /// Whether `h` is a new agent whose start hasn't said how it went, late ones included.
    pub(super) fn hire_under_way(&self, h: &Held) -> bool {
        h.is_starting() || (self.hiring.iter()).any(|x| x.member == h.member && x.id == h.id)
    }

    /// Whether `h` may go without another Approve as far as new agents are concerned: one goes
    /// only once approved, and not while another starts or everything is stopped.
    pub(super) fn hire_turn(&self, h: &Held) -> bool {
        h.hire.is_none() || (h.approved.is_some() && !self.start_busy() && self.running())
    }

    fn set_start(&mut self, member: &str, id: &str, start: Option<HireStart>) {
        let held = self.room.held.iter_mut();
        for h in held.filter(|h| h.member == member && h.id == id) {
            if let Some(x) = &mut h.hire {
                x.start = start.clone();
                h.approved = None;
                self.hires_changed = true;
            }
        }
    }

    /// The host approved `h`, `m`'s new agent (or it is its turn): started now, or kept as
    /// approved until it can be. Approving one already queued or starting changes nothing.
    pub(super) fn approve_hire(
        &mut self,
        m: &Member,
        h: &Held,
        approval: Approval,
        sous: &dyn Sous,
    ) -> (Vec<Frame>, Result<(), String>) {
        let Some(x) = h.hire.as_ref().filter(|_| !h.is_starting()) else {
            return (Vec::new(), Ok(()));
        };
        // A late start may still finish: wait for it again rather than start another.
        let late = |s: &&mut super::Hiring| s.member == h.member && s.id == h.id;
        if let Some(s) = self.hiring.iter_mut().find(late) {
            (s.late, s.since) = (false, Instant::now());
            if m.role == RoomRole::Owner {
                s.permit_until(Some(s.since + self.hire_patience));
            }
            self.set_start(&h.member, &h.id, Some(HireStart::Starting));
            return (Vec::new(), Ok(()));
        }
        if self.start_busy() || !self.running() {
            self.set_start(&h.member, &h.id, None);
            self.set_approved(h, approval);
            return (Vec::new(), Ok(()));
        }
        if self.enter(h, &approval).is_err() {
            return (Vec::new(), Err(APPROVAL_NOT_LOGGED.into()));
        }
        let reply = RoomKey::decode(&x.reply);
        let (Some(reply), RoomRole::Owner) = (&reply, m.role) else {
            self.drop_held(&h.member, &h.id);
            let Some(reply) = reply else {
                let error = "the ask's reply key isn't one".to_string();
                return (
                    vec![self.finish(&m.id, &h.id, Ack::Refused { error })],
                    Ok(()),
                );
            };
            let ask = OwnerAsk::Hire {
                name: x.name.clone(),
                backend: x.backend.clone(),
            };
            let done = Err(OWNERS_HIRE.to_string());
            self.log_ask(&m.id, &ask, &done);
            return (vec![self.answer(&m.id, &h.id, &reply, done)], Ok(()));
        };
        self.set_start(&h.member, &h.id, Some(HireStart::Starting));
        // Saved before it starts, so a quit meanwhile leaves it listed.
        self.persist();
        let (name, backend) = (&x.name, &x.backend);
        let frames = self.start_hire(&m.id, &h.id, reply.clone(), name, backend, sous);
        (frames, Ok(()))
    }

    /// Starts asked for by anyone no longer an admitted Owner add no agent, unless already adding.
    pub(super) fn withdraw_starts(&mut self) {
        for s in &self.hiring {
            let owner = |m: &Member| m.id == s.member && m.admitted && m.role == RoomRole::Owner;
            if !self.room.members.iter().any(owner) {
                s.permit_until(None);
            }
        }
    }

    fn drop_held(&mut self, member: &str, id: &str) {
        (self.room.held).retain(|x| !(x.member == member && x.id == id));
        self.hires_changed = true;
    }

    /// Settle the new agents whose start has finished or run out of `PATIENCE`. One the host
    /// approved that didn't start goes back to the host; any other is answered.
    pub(super) fn hired(&mut self) -> Vec<Frame> {
        let mut frames = Vec::new();
        for mut h in std::mem::take(&mut self.hiring) {
            let outcome = h.outcome.lock().unwrap_or_else(|e| e.into_inner()).take();
            let held = (self.room.held.iter()).any(|x| x.member == h.member && x.id == h.id);
            let unanswered = outcome.is_none();
            let done = match outcome {
                None if h.late || h.since.elapsed() < self.hire_patience => {
                    self.hiring.push(h);
                    continue;
                }
                None => Err(HIRE_NO_ANSWER.to_string()),
                Some(done) => done,
            };
            match done {
                Err(error) if held => {
                    let failed = HireStart::Failed {
                        error: error.clone(),
                    };
                    self.set_start(&h.member, &h.id, Some(failed));
                    frames.push(self.ack(&h.id, &Ack::Held { error: Some(error) }));
                    // Unanswered yet: what it says later still counts.
                    if unanswered {
                        h.late = true;
                        h.permit_until(Some(Instant::now()));
                        self.hiring.push(h);
                    }
                }
                done => {
                    if held {
                        self.drop_held(&h.member, &h.id);
                    }
                    if done.is_ok() {
                        // Everyone in the room sees the new agent at the next round.
                        self.room.snapshots.remove("agents");
                        if held {
                            self.added.push(AddedHire {
                                member: h.member.clone(),
                                id: h.id.clone(),
                                name: h.name.clone(),
                                at: crate::chat::now_ms(),
                            });
                        }
                    }
                    let done = done.map(|()| Answer::Hired(h.name.clone()));
                    // Logged already, as the start finished.
                    frames.push(self.answer(&h.member, &h.id, &h.reply, done));
                }
            }
        }
        if !frames.is_empty() {
            self.persist();
        }
        frames
    }

    /// The new agents added on the host's Approve within the last minute.
    pub fn added_hires(&self) -> Vec<AddedHire> {
        let since = crate::chat::now_ms().saturating_sub(ADDED_FOR);
        (self.added.iter().filter(|a| a.at > since).cloned()).collect()
    }

    /// Whether a new agent's state changed since this was last asked, so the window reads it.
    pub fn take_hires_changed(&mut self) -> bool {
        std::mem::take(&mut self.hires_changed)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{host_room, FakeMembers, FakeSous};
    use super::super::{AppSous, HeldHire, HIRE_LOST};
    use super::*;
    use std::path::Path;

    /// A room with an admitted Owner `m1`, whose new agents `names` wait for the host's Approve,
    /// and a host's Mac on which a start finishes only when the test says so.
    fn waiting(dir: &Path, names: &[&str]) -> (HostRoom, FakeSous) {
        let sous = FakeSous::default();
        let mut h = host_room(dir);
        let nadia = Member {
            id: "m1".into(),
            name: "Nadia".into(),
            role: RoomRole::Owner,
            ..Default::default()
        };
        h.admit("m1", &sous, &FakeMembers(vec![nadia])).1.unwrap();
        h.room.members[0].role = RoomRole::Owner;
        *sous.later.borrow_mut() = Some(Vec::new());
        for name in names {
            let reply = RoomKey::random();
            h.hold_hire("m1", &format!("ask-{name}"), &reply, name, "claude")
                .unwrap();
        }
        (h, sous)
    }

    /// One round of the room's polling, as the relay connection makes it.
    fn round(h: &mut HostRoom, sous: &FakeSous) -> Vec<Frame> {
        let mut frames = h.tick(sous, false);
        frames.extend(h.release_passing(sous));
        frames
    }

    fn approve(h: &mut HostRoom, sous: &FakeSous, name: &str) -> Result<(), String> {
        h.approve("m1", &format!("ask-{name}"), sous).1
    }

    /// The `n`th start still under way says how it went.
    fn answer(sous: &FakeSous, n: usize, done: Result<(), String>) {
        let start = sous.later.borrow_mut().as_mut().unwrap().remove(n);
        start(done);
    }

    fn started(sous: &FakeSous) -> Vec<String> {
        sous.hired.borrow().iter().map(|(n, _)| n.clone()).collect()
    }

    /// What the host's window is shown of each new agent still listed.
    fn shown(h: &HostRoom) -> Vec<(String, String)> {
        let state = |x: &Held| match x.hire.as_ref().unwrap().start.clone() {
            None if x.approved.is_some() => "queued".to_string(),
            None => "waiting".into(),
            Some(HireStart::Starting) => "starting".into(),
            Some(HireStart::Failed { error }) => format!("failed: {error}"),
        };
        (h.room.held.iter())
            .map(|x| (x.hire.as_ref().unwrap().name.clone(), state(x)))
            .collect()
    }

    fn row(name: &str, state: &str) -> (String, String) {
        (name.into(), state.into())
    }

    fn added(h: &HostRoom) -> Vec<String> {
        h.added_hires().into_iter().map(|a| a.name).collect()
    }

    #[test]
    fn one_approve_is_enough_while_another_agent_starts_and_more_change_nothing() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch", "wren"]);
        approve(&mut h, &sous, "finch").unwrap();
        assert_eq!(
            shown(&h),
            [row("finch", "starting"), row("wren", "waiting")]
        );
        for _ in 0..3 {
            approve(&mut h, &sous, "wren").unwrap();
            approve(&mut h, &sous, "finch").unwrap();
            round(&mut h, &sous);
        }
        assert_eq!(shown(&h), [row("finch", "starting"), row("wren", "queued")]);
        assert_eq!(started(&sous), ["finch"]);
        h.take_hires_changed();
        answer(&sous, 0, Ok(()));
        // Wren goes on its own, and the window is told to look again.
        round(&mut h, &sous);
        assert!(h.take_hires_changed());
        assert_eq!(started(&sous), ["finch", "wren"]);
        assert_eq!(shown(&h), [row("wren", "starting")]);
        assert_eq!(added(&h), ["finch"]);
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        round(&mut h, &sous);
        assert!(h.room.held.is_empty());
        assert_eq!(added(&h), ["finch", "wren"]);
        assert_eq!(started(&sous), ["finch", "wren"], "one agent of each name");
        // Each approval is in the project's audit log once.
        let log = crate::audit::read(d.path(), "P").unwrap();
        let approvals = log.entries.iter().filter(|e| e.kind == "approval").count();
        assert_eq!(approvals, 2);
    }

    #[test]
    fn a_start_that_fails_says_why_and_waits_for_retry_or_deny() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch", "wren"]);
        approve(&mut h, &sous, "finch").unwrap();
        approve(&mut h, &sous, "wren").unwrap();
        answer(&sous, 0, Err("no room".into()));
        round(&mut h, &sous);
        // The next one goes meanwhile, and nothing retries by itself.
        assert_eq!(
            shown(&h),
            [row("finch", "failed: no room"), row("wren", "starting")]
        );
        round(&mut h, &sous);
        assert_eq!(started(&sous), ["finch", "wren"]);
        // Retry waits its turn like any other.
        approve(&mut h, &sous, "finch").unwrap();
        assert_eq!(shown(&h), [row("finch", "queued"), row("wren", "starting")]);
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("finch", "starting")]);
        // A start whose thread ended without a word has failed too.
        drop(sous.later.borrow_mut().as_mut().unwrap().remove(0));
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("finch", &format!("failed: {HIRE_LOST}"))]);
        // Given up on: its asker hears why it didn't start, not that the host declined it.
        h.discard("m1", "ask-finch", &sous).1.unwrap();
        assert!(h.room.held.is_empty());
        let told = &h
            .room
            .done
            .iter()
            .find(|d| d.id == "ask-finch")
            .unwrap()
            .ack;
        let error = HIRE_LOST.to_string();
        assert_eq!(told, &Ack::Refused { error });
        assert_eq!(added(&h), ["wren"]);
    }

    #[test]
    fn a_start_that_never_answers_lets_the_next_go_and_retry_adds_no_second_agent() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch", "wren"]);
        approve(&mut h, &sous, "finch").unwrap();
        approve(&mut h, &sous, "wren").unwrap();
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("finch", "starting"), row("wren", "queued")]);
        h.hire_patience = Duration::ZERO;
        h.tick(&sous, false);
        h.hire_patience = PATIENCE;
        h.release_passing(&sous);
        let late = format!("failed: {HIRE_NO_ANSWER}");
        assert_eq!(shown(&h), [row("finch", &late), row("wren", "starting")]);
        // It may still start, so Deny can't promise it won't.
        let denied = h.discard("m1", "ask-finch", &sous).1;
        assert_eq!(denied, Err(HIRE_UNDER_WAY.to_string()));
        // Retry waits for the same start again.
        approve(&mut h, &sous, "finch").unwrap();
        assert_eq!(
            shown(&h),
            [row("finch", "starting"), row("wren", "starting")]
        );
        assert_eq!(started(&sous), ["finch", "wren"]);
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("wren", "starting")]);
        assert_eq!(added(&h), ["finch"]);
        assert_eq!(started(&sous), ["finch", "wren"]);
    }

    /// Approves finch through the app's own starter, on a Mac that doesn't answer its room check
    /// until the test says so, and runs `then` meanwhile. Gives the agents kitchen was asked to
    /// start by the time every start has said how it went.
    fn stalled(
        then: impl FnOnce(&mut HostRoom, &AppSous, &dyn Fn() -> Vec<String>),
    ) -> Vec<String> {
        use std::os::unix::fs::PermissionsExt;
        let crate::bridge::tests::Rig { dir, bridge } = crate::bridge::tests::Rig::new();
        let d = dir.path().to_path_buf();
        let script = |name: &str, body: &str| {
            let (path, new) = (d.join(name), d.join(format!("{name}.new")));
            std::fs::write(&new, body).unwrap();
            std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::rename(new, path).unwrap();
        };
        script("claude", "#!/bin/sh\necho '{\"loggedIn\": true}'\n");
        std::fs::rename(d.join("ssh"), d.join("ssh-rig")).unwrap();
        // The first room check waits for `go`; each says there is room.
        script(
            "ssh",
            r#"#!/bin/sh
d=$(dirname "$0")
in=$(mktemp "$d/in.XXXXXX")
cat > "$in"
if grep -q iostat "$in"; then
  if mkdir "$d/stalled" 2>/dev/null; then while [ ! -e "$d/go" ]; do sleep 0.05; done; fi
  echo "10 68719476736 90 90 100 20"; exit 0
fi
exec "$d/ssh-rig" "$@" < "$in"
"#,
        );
        let folder = d.to_str().unwrap();
        let kitchen = crate::store::KitchenRef {
            host: "box".into(),
            name: "chef".into(),
        };
        let p = bridge.store().add_project("P", folder, kitchen).unwrap();
        let bridge = std::sync::Arc::new(bridge);
        let threads = crate::chat::Threads::new(bridge.store().dir());
        let app = AppSous {
            bridge: &bridge,
            threads: &threads,
            project: p.id,
            tickets: Default::default(),
            read: Default::default(),
            shared: Some(std::sync::Arc::clone(&bridge)),
            halted: None,
        };
        let asked = || -> Vec<String> {
            let log = std::fs::read_to_string(d.join("kitchen.log")).unwrap_or_default();
            (log.split('\x1e').filter(|c| c.starts_with("hire\0")))
                .filter_map(|c| c.trim_end_matches('\0').rsplit('\0').next())
                .map(str::to_string)
                .collect()
        };
        let (mut h, _) = waiting(bridge.store().dir(), &["finch", "wren"]);
        h.approve("m1", "ask-finch", &app).1.unwrap();
        until("finch's room check", || d.join("stalled").exists());
        then(&mut h, &app, &asked);
        std::fs::write(d.join("go"), "").unwrap();
        until("every start's answer", || {
            h.hired();
            h.hiring.is_empty()
        });
        asked()
    }

    fn until(what: &str, mut done: impl FnMut() -> bool) {
        // Under the 10 s the room check has, so a stalled one is still stalled.
        let end = Instant::now() + Duration::from_secs(8);
        while !done() {
            assert!(Instant::now() < end, "waited too long for {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    // One test, since every start on this Mac shares one turn.
    #[test]
    fn a_stalled_start_gives_up_its_turn_and_starts_nothing_once_it_may_not() {
        // Out of time: the next one is added meanwhile, and the stalled one never is.
        let started = stalled(|h, app, asked| {
            h.hire_patience = Duration::ZERO;
            h.hired();
            h.hire_patience = PATIENCE;
            h.approve("m1", "ask-wren", app).1.unwrap();
            until("wren", || asked() == ["wren"]);
        });
        assert_eq!(started, ["wren"]);
        // Everything stopped meanwhile.
        let started = stalled(|_, app, _| {
            std::fs::write(app.bridge.store().dir().join(crate::stop::FILE), "{}").unwrap();
        });
        assert_eq!(started, [""; 0]);
        // Whoever asked was removed, or is no longer an Owner.
        let started = stalled(|h, _, _| h.revoke("m1", &FakeMembers(vec![])).unwrap());
        assert_eq!(started, [""; 0]);
        let started = stalled(|h, _, _| h.joined("m1", "Nadia", None, RoomRole::Viewer));
        assert_eq!(started, [""; 0]);
        // Nothing changed: it is added.
        assert_eq!(stalled(|_, _, _| {}), ["finch"]);
        // One already adding its agent keeps its turn, even out of time.
        let permit = |wait| std::sync::Arc::new(Permit::new(Some(Instant::now() + wait)));
        let adding = permit(PATIENCE);
        let turn = Turn::wait(std::sync::Arc::downgrade(&adding)).unwrap();
        turn.add(tempfile::tempdir().unwrap().path()).unwrap();
        *adding.lock().unwrap() = None;
        let next = permit(Duration::from_millis(300));
        let waited = Turn::wait(std::sync::Arc::downgrade(&next)).map(drop);
        assert_eq!(waited, Err(HIRE_TOO_LATE.to_string()));
    }

    #[test]
    fn a_late_start_that_answers_after_all_is_added() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch"]);
        approve(&mut h, &sous, "finch").unwrap();
        h.hire_patience = Duration::ZERO;
        round(&mut h, &sous);
        round(&mut h, &sous);
        assert_eq!(
            shown(&h),
            [row("finch", &format!("failed: {HIRE_NO_ANSWER}"))]
        );
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        assert!(h.room.held.is_empty());
        assert_eq!(
            (added(&h), started(&sous)),
            (vec!["finch".into()], vec!["finch".to_string()])
        );
    }

    #[test]
    fn stop_and_deny_work_on_a_queued_agent() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch", "wren", "robin"]);
        for name in ["finch", "wren", "robin"] {
            approve(&mut h, &sous, name).unwrap();
        }
        h.discard("m1", "ask-robin", &sous).1.unwrap();
        // Everything stopped: the one starting is settled, and the queued one doesn't start.
        let stopped = d.path().join(crate::stop::FILE);
        std::fs::write(&stopped, "{}").unwrap();
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        round(&mut h, &sous);
        approve(&mut h, &sous, "wren").unwrap();
        assert_eq!(shown(&h), [row("wren", "queued")]);
        assert_eq!(started(&sous), ["finch"]);
        // After Resume the approved one starts, once, and the denied one never does.
        std::fs::remove_file(&stopped).unwrap();
        round(&mut h, &sous);
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("wren", "starting")]);
        assert_eq!(started(&sous), ["finch", "wren"]);
        let denied = h.discard("m1", "ask-wren", &sous).1;
        assert_eq!(denied, Err(HIRE_UNDER_WAY.to_string()));
    }

    #[test]
    fn a_restart_keeps_the_queue_and_says_a_start_was_cut_off() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch", "wren"]);
        approve(&mut h, &sous, "finch").unwrap();
        approve(&mut h, &sous, "wren").unwrap();
        let project = h.room.project.clone();
        drop(h);
        let mut h = HostRoom::load(d.path(), &project).unwrap().unwrap();
        let cut = format!("failed: {HIRE_CUT_OFF}");
        assert_eq!(shown(&h), [row("finch", &cut), row("wren", "queued")]);
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("finch", &cut), row("wren", "starting")]);
        assert_eq!(started(&sous), ["finch", "wren"]);
    }

    #[test]
    fn a_queued_agent_whose_asker_is_no_longer_an_owner_is_turned_down() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch", "wren"]);
        approve(&mut h, &sous, "finch").unwrap();
        approve(&mut h, &sous, "wren").unwrap();
        h.room.members[0].role = RoomRole::Viewer;
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        assert!(h.room.held.is_empty());
        assert_eq!(started(&sous), ["finch"]);
        let told = &h.room.done.iter().find(|d| d.id == "ask-wren").unwrap().ack;
        let error = OWNERS_HIRE.to_string();
        assert_eq!(told, &Ack::Refused { error });
    }

    #[test]
    fn a_room_saved_before_starts_were_recorded_still_reads() {
        let old = r#"{"name":"finch","backend":"claude","reply":"k"}"#;
        let hire: HeldHire = serde_json::from_str(old).unwrap();
        assert_eq!(hire.start, None);
        assert_eq!(serde_json::to_string(&hire).unwrap(), old);
    }
}
