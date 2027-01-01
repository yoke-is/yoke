//! An Owner's new agent from their ask, or the host's Approve, to its answer: queued behind the one now
//! starting, starting, then added, or failed and kept for the host's Retry or Deny. One that finds
//! no room on the Mac waits for it and starts by itself.

use super::{Ack, Answer, Approval, Frame, Held, HostRoom, Member, OwnerAsk, RoomRole, Sous};
use super::{APPROVAL_NOT_LOGGED, OWNERS_HIRE};
use crate::seal::RoomKey;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

/// How long a start may go unanswered before the host is told and the next one goes. Each command
/// a start runs has its own, shorter limit, so one this late is most likely behind a slow Mac.
pub(super) const PATIENCE: Duration = Duration::from_secs(5 * 60);
/// How often a full Mac is looked at again while an approved agent waits for room on it.
pub(super) const LOOK_EVERY: Duration = Duration::from_secs(30);
/// What the asker's Yoke is told of one that waits for room: it knows it by these words.
pub const WAITS_FOR_ROOM: &str =
    "The owner's Mac has no room for another agent yet. It starts by itself when there is room";
/// Why nobody's new agent can start in a project with no agents of its own, for whoever asked.
pub const HIRE_NO_SWARM: &str = "This project has no agents yet, so one can't be added on the owner's Mac. Add your own on your Mac, or ask the owner to set up agents first";
/// The same, for the host who approved one asked for before.
pub(super) const APPROVED_NO_SWARM: &str = "This project has no agents yet, so this one can't start, and they've been told. Set up agents for the project first";
/// How long the host's window shows that an agent they approved was added.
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

/// An Owner's new agent that started, for the host's window.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AddedHire {
    pub member: String,
    pub id: String,
    pub name: String,
    /// When, in ms since the epoch.
    pub at: u64,
    /// The host didn't approve it, so it stays listed until they dismiss it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unasked: bool,
    /// Who asked, for one the host didn't approve: they may have left the room.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub who: String,
    /// It has been among the project's agents.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    seen: bool,
    /// It was, and is no longer: an agent by its name now is another one.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub left: bool,
}

/// What the asker's Yoke is told of one that needs no Approve: it knows it by these words.
pub const STARTS_ITSELF: &str = "It starts by itself, with nobody to ask";

/// A look at whether the Mac has room for the agents that wait for it.
pub(super) struct Look {
    at: Instant,
    /// What it found. The look holds the other end until it has finished.
    room: Arc<Mutex<Option<Result<(), String>>>>,
}

impl Held {
    /// Whether it is a new agent with nobody left to ask: starting, or in line to.
    pub(super) fn starts_itself(&self) -> bool {
        self.hire.is_some() && (self.is_starting() || self.approved.is_some())
    }

    pub(super) fn waits_for_room(&self) -> bool {
        self.hire.as_ref().is_some_and(|x| x.no_room)
    }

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
            x.entered = false;
            h.approved = None;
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
    /// only once approved, and not while it waits for room, another starts or everything is stopped.
    pub(super) fn hire_turn(&self, h: &Held) -> bool {
        h.hire.is_none()
            || (h.approved.is_some() && !h.waits_for_room() && !self.start_busy() && self.running())
    }

    fn set_start(&mut self, member: &str, id: &str, start: Option<HireStart>) {
        let held = self.room.held.iter_mut();
        for h in held.filter(|h| h.member == member && h.id == id) {
            if let Some(x) = &mut h.hire {
                // A start keeps its Approve, for when it finds no room after all.
                if start != Some(HireStart::Starting) {
                    h.approved = None;
                }
                match start {
                    Some(HireStart::Starting) => x.entered = true,
                    Some(HireStart::Failed { .. }) => x.entered = false,
                    None => {}
                }
                x.start = start.clone();
                x.no_room = false;
                self.hires_changed = true;
            }
        }
    }

    /// Whether one asked for before `h` waits for room, so `h` waits in line.
    fn in_line(&self, h: &Held) -> bool {
        let at = (self.room.held.iter()).position(|x| x.member == h.member && x.id == h.id);
        (self.room.held.iter().take(at.unwrap_or(0))).any(Held::waits_for_room)
    }

    /// Keep approved `id` in line for room on the Mac, and tell its asker.
    fn wait_for_room(&mut self, member: &str, id: &str) -> Frame {
        let held = self.room.held.iter_mut();
        for h in held.filter(|h| h.member == member && h.id == id) {
            if let Some(x) = &mut h.hire {
                (x.start, x.no_room, x.unchecked) = (None, true, false);
                self.hires_changed = true;
            }
        }
        let error = Some(WAITS_FOR_ROOM.into());
        self.ack(id, &Ack::Held { error })
    }

    /// While agents wait for room, look for it now and then: once there is some, the first asked
    /// for takes its turn to start, where the room and all else are checked again.
    pub(super) fn look_for_room(&mut self, sous: &dyn Sous) {
        if self.start_busy() || !self.running() {
            return;
        }
        let Some(first) = self.room.held.iter().position(Held::waits_for_room) else {
            self.look = None;
            return;
        };
        if sous.no_swarm() {
            // Room wouldn't help: each takes its turn now, and is turned down.
            let held = self.room.held.iter_mut().filter_map(|h| h.hire.as_mut());
            held.for_each(|x| x.no_room = false);
            return;
        }
        if let Some(l) = &self.look {
            let found = l.room.lock().unwrap_or_else(|e| e.into_inner()).take();
            if found == Some(Ok(())) {
                self.look = None;
                if let Some(x) = &mut self.room.held[first].hire {
                    x.no_room = false;
                    self.hires_changed = true;
                }
                return;
            }
            if let Some(Err(why)) = found {
                let unchecked = why != crate::autoscale::NO_ROOM;
                let held = self.room.held.iter_mut().filter(|h| h.waits_for_room());
                for x in held.filter_map(|h| h.hire.as_mut()) {
                    self.hires_changed |= x.unchecked != unchecked;
                    x.unchecked = unchecked;
                }
            }
            if l.at.elapsed() < self.look_every || Arc::strong_count(&l.room) > 1 {
                return;
            }
        }
        let (at, room) = (Instant::now(), Arc::default());
        let found = Arc::clone(&room);
        self.look = Some(Look { at, room });
        sous.room_then(Box::new(move |has| {
            *found.lock().unwrap_or_else(|e| e.into_inner()) = Some(has);
        }));
    }

    /// Let `member`'s new agent `id`, just held, go without the host's Approve. One whose approval
    /// can't be entered in the audit log stays for the host.
    pub(super) fn start_unasked(&mut self, member: &str, id: &str, sous: &dyn Sous) -> Vec<Frame> {
        let at = (self.room.held.iter()).position(|h| h.member == member && h.id == id);
        let (Some(at), Some(m)) = (at, self.member(member).cloned()) else {
            return Vec::new();
        };
        if let Some(x) = &mut self.room.held[at].hire {
            x.unasked = true;
        }
        let h = self.room.held[at].clone();
        let approval = Approval::Rule {
            by: sous.host_name(),
            rule: "an Admin asked to add it".into(),
        };
        let (sent, done) = self.approve_hire(&m, &h, approval, sous);
        self.persist();
        let error = done.is_ok().then(|| STARTS_ITSELF.to_string());
        let mut frames = vec![self.ack(id, &Ack::Held { error })];
        frames.extend(sent);
        frames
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
        let by_host = matches!(approval, Approval::ApprovedBy { .. });
        if by_host {
            let held = self.room.held.iter_mut();
            for x in held.filter(|x| x.member == h.member && x.id == h.id) {
                x.hire.iter_mut().for_each(|x| x.unasked = false);
            }
        }
        // A late start may still finish: wait for it again rather than start another.
        let late = |s: &&mut super::Hiring| s.member == h.member && s.id == h.id;
        if let Some(s) = self.hiring.iter_mut().find(late) {
            (s.late, s.since) = (false, Instant::now());
            s.unasked &= !by_host;
            if m.role == RoomRole::Owner {
                s.permit_until(Some(s.since + self.hire_patience));
            }
            self.set_start(&h.member, &h.id, Some(HireStart::Starting));
            self.set_approved(h, approval);
            return (Vec::new(), Ok(()));
        }
        let no_swarm = sous.no_swarm();
        if !no_swarm && (self.start_busy() || !self.running() || self.in_line(h)) {
            let line = self.in_line(h);
            self.set_start(&h.member, &h.id, None);
            self.set_approved(h, approval);
            let told = line.then(|| self.wait_for_room(&h.member, &h.id));
            return (told.into_iter().collect(), Ok(()));
        }
        // One that found no room was entered as it first started.
        if !x.entered && self.enter(h, &approval).is_err() {
            return (Vec::new(), Err(APPROVAL_NOT_LOGGED.into()));
        }
        let reply = RoomKey::decode(&x.reply);
        let owner = m.role == RoomRole::Owner;
        let (Some(reply), true, false) = (&reply, owner, no_swarm) else {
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
            let (why, told) = match owner {
                true => (HIRE_NO_SWARM, Err(APPROVED_NO_SWARM.into())),
                false => (OWNERS_HIRE, Ok(())),
            };
            let done = Err(why.to_string());
            self.log_ask(&m.id, &ask, &done);
            return (vec![self.answer(&m.id, &h.id, &reply, done)], told);
        };
        self.set_start(&h.member, &h.id, Some(HireStart::Starting));
        self.set_approved(h, approval);
        // Saved before it starts, so a quit meanwhile leaves it listed.
        self.persist();
        let (name, backend) = (&x.name, &x.backend);
        let frames = self.start_hire(
            &m.id,
            &h.id,
            reply.clone(),
            name,
            backend,
            x.unasked && !by_host,
            sous,
        );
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
    /// approved that didn't start goes back to the host, as does one that hasn't answered; any
    /// other is answered.
    pub(super) fn hired(&mut self) -> Vec<Frame> {
        let mut frames = Vec::new();
        for mut h in std::mem::take(&mut self.hiring) {
            let outcome = h.outcome.lock().unwrap_or_else(|e| e.into_inner()).take();
            let kept = (self.room.held.iter()).find(|x| x.member == h.member && x.id == h.id);
            let (held, approved) = (kept.is_some(), kept.is_some_and(|x| x.approved.is_some()));
            let unasked = h.unasked;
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
                Err(error) if approved && error == crate::autoscale::NO_ROOM => {
                    frames.push(self.wait_for_room(&h.member, &h.id));
                    // Just looked: the next look is a while off.
                    let (at, room) = (Instant::now(), Arc::default());
                    self.look = Some(Look { at, room });
                }
                Err(error) if held && (unanswered || !unasked) => {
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
                        let added = AddedHire {
                            member: h.member.clone(),
                            id: h.id.clone(),
                            name: h.name.clone(),
                            at: crate::chat::now_ms(),
                            unasked,
                            who: if unasked { h.who } else { String::new() },
                            seen: false,
                            left: false,
                        };
                        if unasked {
                            let named = self.room.added.iter_mut();
                            for a in named.filter(|a| a.name.eq_ignore_ascii_case(&added.name)) {
                                a.left = true;
                            }
                            self.room.added.push(added);
                        } else if held {
                            self.added.push(added);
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

    /// The new agents added on the host's Approve within the last minute, and those that started
    /// without it and the host hasn't dismissed.
    pub fn added_hires(&self) -> Vec<AddedHire> {
        let since = crate::chat::now_ms().saturating_sub(ADDED_FOR);
        let approved = self.added.iter().filter(|a| a.at > since);
        approved.chain(&self.room.added).cloned().collect()
    }

    /// Mark each listed agent that has left the project's agents, as `status` now has them.
    pub(super) fn note_agents(&mut self, status: &serde_json::Value) {
        let Some(agents) = status["agents"].as_array().filter(|a| !a.is_empty()) else {
            return;
        };
        let mut changed = false;
        for a in self.room.added.iter_mut().filter(|a| !a.left) {
            let here = agents.iter().any(|x| x["name"] == a.name.as_str());
            changed |= here != a.seen;
            (a.seen, a.left) = (a.seen || here, a.seen && !here);
        }
        if changed {
            self.hires_changed = true;
            self.persist();
        }
    }

    /// Take `member`'s agent `id`, which started unasked, off the host's list; false when it
    /// isn't on it.
    pub(super) fn dismiss_added(&mut self, member: &str, id: &str) -> bool {
        let before = self.room.added.len();
        (self.room.added).retain(|a| !(a.member == member && a.id == id));
        let gone = self.room.added.len() < before;
        if gone {
            self.persist();
        }
        gone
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
            None if x.hire.as_ref().unwrap().unchecked => "unchecked".to_string(),
            None if x.waits_for_room() => "room".into(),
            None if x.approved.is_some() => "queued".into(),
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

    /// The Mac is full, and `names` are approved and wait for room, looked for at each round.
    fn full(dir: &Path, names: &[&str]) -> (HostRoom, FakeSous) {
        let (mut h, sous) = waiting(dir, names);
        h.look_every = Duration::ZERO;
        sous.full.set(Some(crate::autoscale::NO_ROOM));
        for name in names {
            approve(&mut h, &sous, name).unwrap();
        }
        assert!(shown(&h).iter().all(|(_, state)| state == "room"));
        (h, sous)
    }

    fn told(h: &HostRoom, name: &str) -> Option<Ack> {
        let id = format!("ask-{name}");
        let done = h.room.done.iter().find(|d| d.id == id);
        done.map(|d| d.ack.clone())
    }

    #[test]
    fn a_full_mac_keeps_an_approved_agent_in_line_and_starts_it_once_when_room_frees() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = full(d.path(), &["finch"]);
        for _ in 0..3 {
            round(&mut h, &sous);
            // Approve again changes nothing.
            approve(&mut h, &sous, "finch").unwrap();
        }
        // The Mac can't be looked at for a while: it goes on waiting, and says so.
        for (why, state) in [
            (crate::autoscale::ROOM_UNKNOWN, "unchecked"),
            (crate::autoscale::NO_ROOM, "room"),
        ] {
            sous.full.set(Some(why));
            (0..2).for_each(|_| drop(round(&mut h, &sous)));
            assert_eq!(shown(&h), [row("finch", state)]);
        }
        // It just looked, so the next look is a while off.
        h.look_every = LOOK_EVERY;
        let looks = sous.looks.get();
        round(&mut h, &sous);
        assert_eq!((looks, sous.looks.get()), (7, 7));
        assert_eq!(shown(&h), [row("finch", "room")]);
        assert!(started(&sous).is_empty() && told(&h, "finch").is_none());
        // Yoke restarts while it waits, and room frees: no Retry.
        let project = h.room.project.clone();
        drop(h);
        let mut h = HostRoom::load(d.path(), &project).unwrap().unwrap();
        assert_eq!(shown(&h), [row("finch", "room")]);
        sous.full.set(None);
        h.look_every = Duration::ZERO;
        for _ in 0..3 {
            round(&mut h, &sous);
        }
        assert_eq!(shown(&h), [row("finch", "starting")]);
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        round(&mut h, &sous);
        assert_eq!(
            (added(&h), started(&sous)),
            (vec!["finch".into()], vec!["finch".to_string()])
        );
        let log = crate::audit::read(d.path(), "P").unwrap();
        let approvals = log.entries.iter().filter(|e| e.kind == "approval").count();
        assert_eq!(approvals, 1);
    }

    #[test]
    fn in_a_project_with_no_agents_an_approved_one_is_turned_down_and_never_waits_for_room() {
        let refused = Some(Ack::Refused {
            error: HIRE_NO_SWARM.into(),
        });
        // Asked for before, and approved now, on a full Mac or not.
        for full in [None, Some(crate::autoscale::NO_ROOM)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, sous) = waiting(d.path(), &["finch", "wren"]);
            sous.full.set(full);
            sous.swarmless.set(true);
            let approved = approve(&mut h, &sous, "finch");
            assert_eq!(approved, Err(APPROVED_NO_SWARM.to_string()));
            assert_eq!(told(&h, "finch"), refused);
            // One the host hasn't answered is still theirs to answer.
            round(&mut h, &sous);
            assert_eq!(shown(&h), [row("wren", "waiting")]);
            assert!(started(&sous).is_empty());
        }
        // Already in line for room: the next round turns each down.
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = full(d.path(), &["finch", "wren"]);
        sous.swarmless.set(true);
        round(&mut h, &sous);
        assert_eq!(shown(&h), []);
        assert_eq!(
            (told(&h, "finch"), told(&h, "wren")),
            (refused.clone(), refused)
        );
    }

    #[test]
    fn room_goes_to_the_oldest_and_one_that_cant_start_lets_the_next_go() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch", "wren", "robin"]);
        h.look_every = Duration::ZERO;
        sous.full.set(Some(crate::autoscale::NO_ROOM));
        // Approved out of order: they still go in the order they were asked for.
        approve(&mut h, &sous, "wren").unwrap();
        approve(&mut h, &sous, "finch").unwrap();
        // Room for all by now, but robin doesn't pass those before it.
        sous.full.set(None);
        approve(&mut h, &sous, "robin").unwrap();
        assert!(started(&sous).is_empty());
        let rounds = |h: &mut HostRoom| (0..3).for_each(|_| drop(round(h, &sous)));
        rounds(&mut h);
        assert_eq!(started(&sous), ["finch"], "one at a time");
        answer(&sous, 0, Err("signed out".into()));
        rounds(&mut h);
        let states = ["failed: signed out", "starting", "room"];
        let names = ["finch", "wren", "robin"];
        let rows = |s: [&str; 3]| [0, 1, 2].map(|i| row(names[i], s[i]));
        assert_eq!(shown(&h), rows(states));
        answer(&sous, 0, Ok(()));
        rounds(&mut h);
        assert_eq!(started(&sous), names);
    }

    #[test]
    fn whoever_asked_and_stop_are_checked_again_when_room_frees() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = full(d.path(), &["finch", "wren", "robin"]);
        // Denied by the host, and cancelled by whoever asked.
        h.discard("m1", "ask-finch", &sous).1.unwrap();
        h.cancel_send("m1", "ask-wren", &sous).1.unwrap();
        let stopped = d.path().join(crate::stop::FILE);
        std::fs::write(&stopped, "{}").unwrap();
        sous.full.set(None);
        round(&mut h, &sous);
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("robin", "room")]);
        // No longer an Owner by the time everything runs again.
        std::fs::remove_file(&stopped).unwrap();
        h.room.members[0].role = RoomRole::Viewer;
        round(&mut h, &sous);
        round(&mut h, &sous);
        assert!(h.room.held.is_empty() && started(&sous).is_empty());
        let error = OWNERS_HIRE.to_string();
        assert_eq!(told(&h, "robin"), Some(Ack::Refused { error }));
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
  if [ -e "$d/full" ]; then echo "1 1 90 0 100 20"; else echo "10 68719476736 90 90 100 20"; fi; exit 0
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
        // A full Mac: it waits, and room frees when the login it would use has signed out.
        let started = stalled(|h, app, _| {
            let d = app.bridge.store().dir().parent().unwrap();
            h.look_every = Duration::ZERO;
            std::fs::write(d.join("full"), "").unwrap();
            std::fs::write(d.join("go"), "").unwrap();
            until("no room", || !h.hired().is_empty());
            assert_eq!(shown(h)[0], row("finch", "room"));
            let signed_out = "#!/bin/sh\necho '{\"loggedIn\": false}'\n";
            std::fs::write(d.join("claude"), signed_out).unwrap();
            std::fs::remove_file(d.join("full")).unwrap();
            until("the start to fail", || {
                h.release_passing(app);
                h.hired();
                shown(h)[0].1.starts_with("failed")
            });
            let out = "Claude Code isn't signed in on the owner's Mac, so finch couldn't start";
            assert_eq!(shown(h)[0], row("finch", &format!("failed: {out}")));
        });
        assert_eq!(started, [""; 0]);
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

    /// `m1` asks for a new agent `name`, as `on_ask` takes it in.
    fn ask(h: &mut HostRoom, sous: &FakeSous, name: &str) -> Vec<Frame> {
        let id = format!("ask-{name}");
        let reply = RoomKey::random();
        h.hold_hire("m1", &id, &reply, name, "claude").unwrap();
        h.start_unasked("m1", &id, sous)
    }

    #[test]
    fn an_admins_new_agents_start_unasked_and_stay_listed_until_the_host_dismisses_them() {
        let d = tempfile::tempdir().unwrap();
        // Robin was asked for before, and waits for the host's Approve.
        let (mut h, sous) = waiting(d.path(), &["robin"]);
        ask(&mut h, &sous, "finch");
        ask(&mut h, &sous, "wren");
        let robin = row("robin", "waiting");
        assert_eq!(
            shown(&h),
            [
                robin.clone(),
                row("finch", "starting"),
                row("wren", "queued")
            ]
        );
        for _ in 0..2 {
            answer(&sous, 0, Ok(()));
            round(&mut h, &sous);
        }
        round(&mut h, &sous);
        assert_eq!(shown(&h), [robin], "the one held before still waits");
        assert_eq!(started(&sous), ["finch", "wren"]);
        // Listed after a restart too, however long ago it was.
        h.room.added[0].at = 1;
        h.persist();
        let project = h.room.project.clone();
        drop(h);
        let mut h = HostRoom::load(d.path(), &project).unwrap().unwrap();
        assert_eq!(added(&h), ["finch", "wren"]);
        assert!(h
            .added_hires()
            .iter()
            .all(|a| a.unasked && a.member == "m1"));
        h.discard("m1", "ask-finch", &sous).1.unwrap();
        assert_eq!(added(&h), ["wren"]);
        let again = h.discard("m1", "ask-finch", &sous).1;
        assert_eq!(again, Err(super::super::NO_LONGER_WAITING.to_string()));
        // The audit log has who asked, and that nobody pressed Approve.
        let log = crate::audit::read(d.path(), "P").unwrap();
        let said: Vec<_> = (log.entries.iter())
            .filter(|e| e.agent.as_deref() == Some("finch"))
            .map(|e| e.action.as_str())
            .collect();
        assert_eq!(
            said,
            [
                "Nadia asked to add finch",
                "Approved automatically: an Admin asked to add it"
            ]
        );
    }

    #[test]
    fn every_agent_that_started_unasked_stays_listed_however_many_came_after() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &[]);
        let names: Vec<_> = (0..60).map(|i| format!("finch{i}")).collect();
        for name in &names {
            ask(&mut h, &sous, name);
            answer(&sous, 0, Ok(()));
            round(&mut h, &sous);
        }
        assert_eq!(added(&h), names);
    }

    #[test]
    fn an_unasked_agent_that_left_is_not_taken_for_a_later_one_by_its_name() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &[]);
        ask(&mut h, &sous, "finch");
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        let left = |h: &HostRoom| h.added_hires().iter().map(|a| a.left).collect::<Vec<_>>();
        let status = |names: &[&str]| {
            let agents: Vec<_> = (names.iter())
                .map(|n| serde_json::json!({ "name": n }))
                .collect();
            serde_json::json!({ "agents": agents })
        };
        // Not on the list yet, then there, then a list that couldn't be read.
        for names in [&["sous"][..], &["sous", "finch"], &[]] {
            h.snapshot("agents", &status(names));
            assert_eq!(left(&h), [false], "{names:?}");
        }
        h.take_hires_changed();
        h.snapshot("agents", &status(&["sous"]));
        assert_eq!((left(&h), h.take_hires_changed()), (vec![true], true));
        h.snapshot("agents", &status(&["sous", "finch"]));
        assert_eq!(left(&h), [true], "another agent by that name");
        // One the room starts under the name, before any list without the old one.
        h.room.added[0].left = false;
        h.hold_hire("m1", "ask-2", &RoomKey::random(), "Finch", "claude")
            .unwrap();
        h.start_unasked("m1", "ask-2", &sous);
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        assert_eq!(left(&h), [true, false]);
    }

    #[test]
    fn an_unasked_agent_is_listed_though_whoever_asked_left_while_it_started() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &[]);
        ask(&mut h, &sous, "finch");
        h.revoke("m1", &FakeMembers(vec![])).unwrap();
        assert!(h.room.held.is_empty());
        answer(&sous, 0, Ok(()));
        round(&mut h, &sous);
        let listed = h.added_hires();
        assert_eq!(listed.len(), 1);
        assert_eq!((&*listed[0].name, &*listed[0].who), ("finch", "Nadia"));
    }

    #[test]
    fn a_full_mac_keeps_an_unasked_agent_in_line_and_starts_it_when_room_frees() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &[]);
        h.look_every = Duration::ZERO;
        sous.full.set(Some(crate::autoscale::NO_ROOM));
        ask(&mut h, &sous, "finch");
        (0..3).for_each(|_| drop(round(&mut h, &sous)));
        assert_eq!(shown(&h), [row("finch", "room")]);
        assert!(started(&sous).is_empty());
        sous.full.set(None);
        (0..3).for_each(|_| drop(round(&mut h, &sous)));
        assert_eq!(shown(&h), [row("finch", "starting")]);
        assert_eq!(started(&sous), ["finch"]);
    }

    #[test]
    fn an_unasked_agent_is_turned_down_once_the_project_has_no_agents() {
        // Waiting for room, and queued behind another's start.
        for full in [Some(crate::autoscale::NO_ROOM), None] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, sous) = waiting(d.path(), &[]);
            h.look_every = Duration::ZERO;
            sous.full.set(full);
            ask(&mut h, &sous, "finch");
            round(&mut h, &sous);
            ask(&mut h, &sous, "wren");
            let (before, state) = match full {
                Some(_) => (vec![], "room"),
                None => (vec!["finch".to_string()], "queued"),
            };
            assert_eq!(shown(&h)[1], row("wren", state));
            sous.swarmless.set(true);
            if full.is_none() {
                answer(&sous, 0, Ok(()));
            }
            round(&mut h, &sous);
            assert_eq!(shown(&h), []);
            assert_eq!((started(&sous), added(&h)), (before.clone(), before));
            let error = HIRE_NO_SWARM.to_string();
            assert_eq!(told(&h, "wren"), Some(Ack::Refused { error }));
        }
    }

    #[test]
    fn an_unasked_start_that_fails_is_answered_and_one_that_says_nothing_is_the_hosts() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &[]);
        ask(&mut h, &sous, "finch");
        answer(&sous, 0, Err("signed out".into()));
        round(&mut h, &sous);
        assert!(h.room.held.is_empty() && added(&h).is_empty());
        let error = "signed out".to_string();
        assert_eq!(told(&h, "finch"), Some(Ack::Refused { error }));
        // Unanswered: the host sees it, and their Retry makes it one they approved.
        ask(&mut h, &sous, "wren");
        h.hire_patience = Duration::ZERO;
        h.tick(&sous, false);
        h.hire_patience = PATIENCE;
        let late = format!("failed: {HIRE_NO_ANSWER}");
        assert_eq!(shown(&h), [row("wren", &late)]);
        approve(&mut h, &sous, "wren").unwrap();
        answer(&sous, 0, Err("signed out".into()));
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("wren", "failed: signed out")]);
    }

    #[test]
    fn everything_stopped_or_a_lost_role_keeps_an_unasked_agent_from_starting() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &[]);
        let stopped = d.path().join(crate::stop::FILE);
        std::fs::write(&stopped, "{}").unwrap();
        ask(&mut h, &sous, "finch");
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("finch", "queued")]);
        h.room.members[0].role = RoomRole::Collaborator;
        std::fs::remove_file(&stopped).unwrap();
        round(&mut h, &sous);
        assert!(h.room.held.is_empty() && started(&sous).is_empty());
    }

    #[test]
    fn an_unasked_agent_whose_approval_cant_be_logged_waits_for_the_host() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, sous) = waiting(d.path(), &["finch"]);
        let log = crate::audit::path(d.path(), "P").unwrap();
        std::fs::rename(&log, d.path().join("aside")).unwrap();
        std::fs::create_dir(&log).unwrap();
        h.start_unasked("m1", "ask-finch", &sous);
        round(&mut h, &sous);
        assert_eq!(shown(&h), [row("finch", "waiting")]);
        assert!(started(&sous).is_empty());
    }

    #[test]
    fn a_room_saved_before_starts_were_recorded_still_reads() {
        let old = r#"{"name":"finch","backend":"claude","reply":"k"}"#;
        let hire: HeldHire = serde_json::from_str(old).unwrap();
        assert_eq!(hire.start, None);
        assert_eq!(serde_json::to_string(&hire).unwrap(), old);
    }
}
