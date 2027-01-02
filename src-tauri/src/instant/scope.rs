//! What every message carries from the moment it is saved, and the answer to "may this go on?".
//!
//! The question itself is asked in one place, [`authorize`]. For an invited person it runs the
//! checks a room message meets (`HostRoom::take_send`), through the same code.

use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::audit;
use crate::room::{HostRoom, Members, Sous};
use crate::store::{read_json, write_json};

/// The project's lead, as messages name it.
pub const LEAD: &str = "sous";

/// Who wrote a message, for as long as it lives. A handoff, retry, fallback or steer of an
/// invited person's message never goes out as the host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "snake_case")]
pub enum Writer {
    Host,
    Guest { id: String, name: String },
}

/// The versions of a person's access and a channel's readers and agents that a scope was made
/// under. They decide only which sessions may go on (`session::Bound`); whether a message may go
/// is always checked against access as it is now.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Epoch {
    pub person: u64,
    pub channel: u64,
}

/// Made when the message is saved and never rebuilt from an agent's name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scope {
    pub project: String,
    pub channel: String,
    pub author: Writer,
    pub epoch: Epoch,
}

impl Scope {
    /// The invited person who wrote it, by member id.
    pub fn guest(&self) -> Option<&str> {
        match &self.author {
            Writer::Host => None,
            Writer::Guest { id, .. } => Some(id),
        }
    }
}

/// The host's Approve of one message for one target. Another target needs its own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Approved {
    pub by: String,
    pub target: String,
    pub at: u64,
}

/// What a message was counted against in the daily limit on other people's requests.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Counted {
    pub agent: String,
    pub day: String,
}

/// What Yoke is about to do for a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    /// Give it to a model on the front line.
    Infer,
    Handoff,
    /// A new attempt at the same agent.
    Retry,
    /// A new attempt at another agent.
    Fallback,
    Steer,
    /// Ask the lead to answer from another agent's findings. The message was counted against
    /// that agent, so this counts nothing.
    Answer,
    /// Show the front line's own text.
    Publish,
}

impl Act {
    /// It uses the front line itself, which AI Enabled covers.
    fn front_line(self) -> bool {
        matches!(self, Act::Infer | Act::Publish)
    }
}

/// Why a message waits. Nothing is sent and no model is called meanwhile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Hold {
    /// Whether they left, or who can read the channel, can't be checked now.
    Unchecked,
    /// The host hasn't let them in.
    Admit,
    Approve,
    /// The agent took its day's requests from other people.
    Cap,
}

/// What a refusal is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Refusal {
    /// The author lost access: they were removed, are a Viewer or can't read the channel.
    Author,
    /// The message can go to no one: the project's chat moved, say.
    Message,
    /// Only this agent can't have it. The lead still may.
    Target,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    Go {
        /// What it was counted against just now; `None` when nothing new was counted.
        counted: Option<Counted>,
        /// Why it needs no more approval, for the project's audit log.
        approval: audit::Approval,
    },
    /// Everything is stopped, or AI is off for something the front line does itself. It needs no
    /// approval; the cap isn't checked, as nothing is counted meanwhile.
    Paused,
    Held {
        why: Hold,
        /// The cap's own words, when that is why.
        words: Option<String>,
    },
    Refused {
        of: Refusal,
        words: String,
    },
}

/// The host's switches, read just before the question is asked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Switches {
    pub stopped: bool,
    pub ai: bool,
}

/// One question for [`authorize`].
#[derive(Debug, Clone, Copy)]
pub struct Ask<'a> {
    pub id: &'a str,
    pub scope: &'a Scope,
    pub target: &'a str,
    pub act: Act,
    pub approval: Option<&'a Approved>,
    pub counted: Option<&'a Counted>,
}

/// What [`authorize`] reads. `room` is the project's own when it is shared: without it an
/// invited person's access can't be checked, so their message waits.
pub struct Desk<'a> {
    pub dir: &'a Path,
    pub switches: Switches,
    pub sous: &'a dyn Sous,
    pub room: Option<(&'a mut HostRoom, &'a dyn Members)>,
}

fn unchecked() -> Verdict {
    Verdict::Held {
        why: Hold::Unchecked,
        words: None,
    }
}

/// Whether the message may still go to `target` as access is now, before approval and the cap:
/// `Err` is the answer when it may not. Nothing is counted.
pub fn standing(scope: &Scope, id: &str, target: &str, desk: &mut Desk) -> Result<(), Verdict> {
    match &scope.author {
        Writer::Guest { id: member, .. } => {
            let Some((room, members)) = desk.room.as_mut() else {
                return Err(unchecked());
            };
            if room.project() != scope.project {
                return Err(unchecked());
            }
            room.standing(member, id, &scope.channel, target, desk.sous, *members)
        }
        Writer::Host => host_channel(desk.dir, scope, target),
    }
}

/// The host reads every channel, so only the channel's agents, or its being gone, can refuse.
fn host_channel(dir: &Path, scope: &Scope, target: &str) -> Result<(), Verdict> {
    if scope.channel == crate::channels::GENERAL {
        return Ok(());
    }
    let view = crate::channels::view(dir, &scope.project).map_err(|e| {
        eprintln!("yoke: a message waits on the project's channels: {e}");
        unchecked()
    })?;
    let Some(channel) = view.channels.iter().find(|c| c.id == scope.channel) else {
        return Err(Verdict::Refused {
            of: Refusal::Message,
            words: crate::room::CHANNEL_GONE.into(),
        });
    };
    match channel.refusal(Some(target)) {
        Some(words) => Err(Verdict::Refused {
            of: Refusal::Target,
            words,
        }),
        None => Ok(()),
    }
}

/// Whether `ask.act` may be done for the message now. The one place that says so. It counts the
/// message against the day's limit when it first passes for a target, once however often it is
/// asked: save what it counted with the message.
pub fn authorize(ask: &Ask, desk: &mut Desk) -> Verdict {
    if let Err(no) = standing(ask.scope, ask.id, ask.target, desk) {
        return no;
    }
    // Shown text goes to no agent, and reading the swarm for each piece of it would slow it.
    if !ask.act.front_line() && desk.sous.has_agent(ask.target) == Some(false) {
        return Verdict::Refused {
            of: Refusal::Target,
            words: AGENT_GONE.into(),
        };
    }
    let paused = desk.switches.stopped || (ask.act.front_line() && !desk.switches.ai);
    match (&ask.scope.author, desk.room.as_mut()) {
        (Writer::Host, _) if paused => Verdict::Paused,
        (Writer::Host, _) => Verdict::Go {
            counted: None,
            approval: audit::Approval::NotRequired,
        },
        (Writer::Guest { id, .. }, Some((room, _))) => room.pass(id, ask, paused, desk.sous),
        (Writer::Guest { .. }, None) => unchecked(),
    }
}

const AGENT_GONE: &str = "That agent isn't in this project any more.";

/// One project's epochs, saved before any session bound to an older one is ended.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Epochs {
    /// Member id → how often their access changed.
    #[serde(default)]
    people: BTreeMap<String, u64>,
    /// Channel id, General included → how often its readers or agents changed.
    #[serde(default)]
    channels: BTreeMap<String, u64>,
}

/// Held across each read, change and write, so two changes can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl Epochs {
    fn path(dir: &Path, project: &str) -> io::Result<PathBuf> {
        if project.is_empty() || !project.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("bad project id: {project:?}"),
            ));
        }
        Ok(dir
            .join("front-line-epochs")
            .join(format!("{project}.json")))
    }

    pub fn load(dir: &Path, project: &str) -> io::Result<Epochs> {
        Ok(read_json(&Self::path(dir, project)?)?.unwrap_or_default())
    }

    /// What a message `author` writes in `channel` now is made under.
    pub fn now(&self, author: &Writer, channel: &str) -> Epoch {
        let person = match author {
            Writer::Host => "",
            Writer::Guest { id, .. } => id,
        };
        Epoch {
            person: self.people.get(person).copied().unwrap_or(0),
            channel: self.channels.get(channel).copied().unwrap_or(0),
        }
    }

    fn change(
        dir: &Path,
        project: &str,
        bump: impl FnOnce(&mut Epochs) -> &mut u64,
    ) -> io::Result<Epochs> {
        let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = Self::load(dir, project)?;
        *bump(&mut all) += 1;
        write_json(&Self::path(dir, project)?, &all)?;
        Ok(all)
    }

    /// `member` was removed, left, or had their role, admission or approval changed.
    pub fn person_changed(dir: &Path, project: &str, member: &str) -> io::Result<Epochs> {
        Self::change(dir, project, |e| e.people.entry(member.into()).or_default())
    }

    /// `channel`'s readers or agents changed, either way. Someone let in counts too: a session
    /// that knew what only the earlier readers might see can't go on.
    pub fn channel_changed(dir: &Path, project: &str, channel: &str) -> io::Result<Epochs> {
        Self::change(dir, project, |e| {
            e.channels.entry(channel.into()).or_default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::risk::Autonomy;
    use crate::room::tests::{autonomy, host_room, leave_unchecked, FakeMembers, FakeSous};
    use crate::room::{Member, RoomRole};

    const ACTS: [Act; 7] = [
        Act::Infer,
        Act::Handoff,
        Act::Retry,
        Act::Fallback,
        Act::Steer,
        Act::Answer,
        Act::Publish,
    ];
    const ON: Switches = Switches {
        stopped: false,
        ai: true,
    };

    fn sam(role: RoomRole, admitted: bool) -> Member {
        Member {
            id: "m7".into(),
            name: "Sam".into(),
            photo: None,
            admitted,
            role,
            returning: false,
            asked_again: false,
            joined: None,
            addressed: None,
        }
    }

    /// A project shared with Sam, with agents `app` (which lets everyone through) and `rev`.
    struct Rig {
        dir: tempfile::TempDir,
        room: HostRoom,
        sous: FakeSous,
        members: FakeMembers,
        switches: Switches,
        approval: Option<Approved>,
        counted: Option<Counted>,
        author: Writer,
        channel: String,
    }

    fn rig() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let mut room = host_room(dir.path());
        room.room.auto_approve = false;
        room.room.members = vec![sam(RoomRole::Collaborator, true)];
        autonomy(dir.path(), "app", Autonomy::Yolo);
        let sous = FakeSous::default();
        for agent in ["app", "rev", "sous"] {
            (sous.backends.borrow_mut()).insert(agent.into(), "claude".into());
        }
        *sous.roster.borrow_mut() = Some(vec!["app".into(), "rev".into()]);
        Rig {
            dir,
            room,
            sous,
            // The relay can't be asked, so only what the host knows counts.
            members: FakeMembers(Vec::new()),
            switches: ON,
            approval: None,
            counted: None,
            author: Writer::Guest {
                id: "m7".into(),
                name: "Sam".into(),
            },
            channel: crate::channels::GENERAL.into(),
        }
    }

    impl Rig {
        fn asks(&mut self, target: &str, act: Act) -> Verdict {
            self.asks_as("P", "01A", target, act)
        }

        fn asks_as(&mut self, project: &str, id: &str, target: &str, act: Act) -> Verdict {
            let scope = Scope {
                project: project.into(),
                channel: self.channel.clone(),
                author: self.author.clone(),
                epoch: Epoch::default(),
            };
            let ask = Ask {
                id,
                scope: &scope,
                target,
                act,
                approval: self.approval.as_ref(),
                counted: self.counted.as_ref(),
            };
            let mut desk = Desk {
                dir: self.dir.path(),
                switches: self.switches,
                sous: &self.sous,
                room: Some((&mut self.room, &self.members)),
            };
            authorize(&ask, &mut desk)
        }

        /// Every act for `target` is answered as `is` says.
        fn all(&mut self, target: &str, what: &str, is: impl Fn(&Verdict) -> bool) {
            for act in ACTS {
                let v = self.asks(target, act);
                assert!(is(&v), "{what}, {act:?}: {v:?}");
            }
        }

        fn channel(&mut self, agents: Option<&[&str]>, people: Option<&[&str]>) {
            let all = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            let (c, _) = crate::channels::add(
                self.dir.path(),
                "P",
                "design",
                agents.map(all),
                people.map(all),
                "Dan",
            )
            .unwrap();
            self.channel = c.id;
        }

        fn limit(&self, n: u32, expect: usize) {
            let limit = crate::request_cap::Limit {
                per_day: Some(n),
                ..Default::default()
            };
            crate::request_cap::set(self.dir.path(), "P", limit, "Dan", expect).unwrap();
        }
    }

    fn held(why: Hold) -> impl Fn(&Verdict) -> bool {
        move |v| matches!(v, Verdict::Held { why: w, .. } if *w == why)
    }

    fn refused(of: Refusal) -> impl Fn(&Verdict) -> bool {
        move |v| matches!(v, Verdict::Refused { of: o, words } if *o == of && !words.is_empty())
    }

    fn goes(v: &Verdict) -> bool {
        matches!(v, Verdict::Go { .. })
    }

    #[test]
    fn every_act_gets_the_table_s_answer_for_an_invited_person() {
        let mut r = rig();
        r.all("app", "let through", goes);
        r.all("rev", "not approved", held(Hold::Approve));
        r.all("sous", "the lead, not approved", held(Hold::Approve));

        leave_unchecked(&mut r.room, "m7");
        r.all(
            "app",
            "a leave that can't be checked",
            held(Hold::Unchecked),
        );

        let mut r = rig();
        r.room.room.members.clear();
        r.all("app", "not a known member", held(Hold::Admit));

        let mut r = rig();
        r.room.room.members = vec![sam(RoomRole::Viewer, true)];
        r.all("app", "a Viewer", refused(Refusal::Author));

        let mut r = rig();
        r.room.room.members = vec![sam(RoomRole::Collaborator, false)];
        r.all("app", "not admitted", held(Hold::Admit));

        // Removed on this Mac, though the relay's list may still have them, admitted.
        let mut r = rig();
        r.room.room.revoked.push("m7".into());
        r.members = FakeMembers(vec![sam(RoomRole::Collaborator, true)]);
        r.all("app", "removed", refused(Refusal::Author));

        let mut r = rig();
        r.sous.moved.set(true);
        r.all("app", "the chat moved", refused(Refusal::Message));

        let mut r = rig();
        r.channel(None, Some(&["m8"]));
        r.all("app", "a channel closed to them", refused(Refusal::Author));
        r.channel = "gone".into();
        r.all("app", "a channel that is gone", refused(Refusal::Author));

        let mut r = rig();
        r.channel(Some(&["rev"]), None);
        r.all("app", "not in the channel", refused(Refusal::Target));

        let mut r = rig();
        r.channel(None, None);
        r.all("app", "a channel they read", goes);
        let file = (std::fs::read_dir(r.dir.path().join("channels")).unwrap())
            .map(|f| f.unwrap().path())
            .find(|p| p.ends_with("P.json"))
            .expect("the channels file");
        std::fs::write(file, "not json").unwrap();
        r.all("app", "channels that can't be read", held(Hold::Unchecked));
    }

    #[test]
    fn a_room_that_isn_t_the_message_s_project_settles_nothing() {
        let mut r = rig();
        for act in ACTS {
            let v = r.asks_as("Q", "01A", "app", act);
            assert!(held(Hold::Unchecked)(&v), "{act:?}: {v:?}");
        }
        let scope = Scope {
            project: "P".into(),
            channel: crate::channels::GENERAL.into(),
            author: r.author.clone(),
            epoch: Epoch::default(),
        };
        for act in ACTS {
            let ask = Ask {
                id: "01A",
                scope: &scope,
                target: "app",
                act,
                approval: None,
                counted: None,
            };
            let mut desk = Desk {
                dir: r.dir.path(),
                switches: ON,
                sous: &r.sous,
                room: None,
            };
            let v = authorize(&ask, &mut desk);
            assert!(held(Hold::Unchecked)(&v), "no room, {act:?}: {v:?}");
        }
    }

    #[test]
    fn the_host_is_stopped_only_by_the_switches_the_channel_and_a_gone_agent() {
        for author in [Writer::Host, rig().author] {
            let mut r = rig();
            r.author = author;
            r.all("app", "nothing in the way", goes);
            r.switches.ai = false;
            for act in ACTS {
                let v = r.asks("app", act);
                let paused = matches!(act, Act::Infer | Act::Publish);
                assert_eq!(v == Verdict::Paused, paused, "AI off, {act:?}: {v:?}");
            }
            r.switches = Switches {
                stopped: true,
                ai: true,
            };
            r.all("app", "stopped", |v| *v == Verdict::Paused);
            if r.author != Writer::Host {
                r.all("rev", "stopped, not approved", held(Hold::Approve));
            }
            r.switches = ON;
            *r.sous.roster.borrow_mut() = Some(vec!["rev".into()]);
            for act in ACTS {
                let v = r.asks("app", act);
                match act {
                    Act::Infer | Act::Publish => assert!(goes(&v), "{act:?}: {v:?}"),
                    _ => assert!(refused(Refusal::Target)(&v), "{act:?}: {v:?}"),
                }
            }
        }
        let mut r = rig();
        r.author = Writer::Host;
        r.all("rev", "no approval of their own", goes);
        r.channel(Some(&["rev"]), Some(&["m8"]));
        r.all("rev", "the host reads every channel", goes);
        r.all("app", "not in the channel", refused(Refusal::Target));
        r.channel = "gone".into();
        r.all("app", "a channel that is gone", refused(Refusal::Message));
    }

    #[test]
    fn an_approval_is_kept_for_its_target_only_and_lifts_no_cap() {
        let mut r = rig();
        r.approval = Some(Approved {
            by: "Dan".into(),
            target: "rev".into(),
            at: 1,
        });
        r.all("rev", "approved", |v| {
            let by = |a: &audit::Approval| {
                matches!(a, audit::Approval::ApprovedBy { name } if name == "Dan")
            };
            matches!(v, Verdict::Go { approval, .. } if by(approval))
        });
        r.all("sous", "approved for another", held(Hold::Approve));
        r.limit(1, 0);
        let other = r.asks_as("P", "01B", "rev", Act::Handoff);
        assert!(goes(&other), "the day's one: {other:?}");
        for act in ACTS.into_iter().filter(|a| *a != Act::Answer) {
            let v = r.asks("rev", act);
            let Verdict::Held {
                why: Hold::Cap,
                words: Some(w),
            } = &v
            else {
                panic!("approved, over the cap, {act:?}: {v:?}")
            };
            assert!(w.contains("rev has taken 1"), "{w}");
        }
        // Removed since: an approval doesn't outlive access.
        r.room.room.revoked.push("m7".into());
        r.all("rev", "approved, then removed", refused(Refusal::Author));
    }

    #[test]
    fn a_message_is_counted_once_whoever_asks_again() {
        let mut r = rig();
        r.limit(1, 0);
        let first = r.asks("app", Act::Infer);
        let Verdict::Go { counted, .. } = first else {
            panic!("{first:?}")
        };
        let on_app = Counted {
            agent: "app".into(),
            day: "2026-12-20".into(),
        };
        assert_eq!(counted, Some(on_app.clone()));
        // Yoke stopped before the message's record had it: asked again, it is the same count.
        let again = r.asks("app", Act::Handoff);
        assert!(matches!(&again, Verdict::Go { counted: Some(c), .. } if *c == on_app));
        // Once the record has it, nothing is counted, on a later day either.
        r.counted = Some(on_app);
        *r.sous.day.borrow_mut() = Some("2026-12-21".into());
        r.all("app", "counted", |v| {
            matches!(v, Verdict::Go { counted: None, .. })
        });
        *r.sous.day.borrow_mut() = None;
        r.counted = None;
        let other = r.asks_as("P", "01B", "app", Act::Infer);
        assert!(held(Hold::Cap)(&other), "another message: {other:?}");
    }

    #[test]
    fn a_limit_on_the_writer_s_role_counts_a_message_once_and_holds_the_next() {
        let mut r = rig();
        let one = crate::request_cap::Limit {
            collaborators: Some(1),
            ..Default::default()
        };
        crate::request_cap::set(r.dir.path(), "P", one, "Dan", 0).unwrap();
        for act in [Act::Infer, Act::Handoff] {
            let v = r.asks("app", act);
            assert!(
                matches!(
                    v,
                    Verdict::Go {
                        counted: Some(_),
                        ..
                    }
                ),
                "{v:?}"
            );
        }
        let next = r.asks_as("P", "01B", "app", Act::Infer);
        let Verdict::Held {
            why: Hold::Cap,
            words: Some(words),
        } = &next
        else {
            panic!("{next:?}")
        };
        assert!(words.contains("1 request from Collaborators"), "{words}");
        // An Admin's has no limit here, so it isn't counted.
        r.room.room.members = vec![sam(RoomRole::Owner, true)];
        let v = r.asks_as("P", "01C", "app", Act::Infer);
        assert!(matches!(v, Verdict::Go { counted: None, .. }), "{v:?}");
    }

    #[test]
    fn answering_from_findings_needs_approval_and_counts_nothing() {
        let mut r = rig();
        r.limit(1, 0);
        let counted = r.asks("app", Act::Handoff);
        assert!(matches!(
            counted,
            Verdict::Go {
                counted: Some(_),
                ..
            }
        ));
        let v = r.asks("sous", Act::Answer);
        assert!(held(Hold::Approve)(&v), "{v:?}");
        r.approval = Some(Approved {
            by: "Dan".into(),
            target: "sous".into(),
            at: 1,
        });
        for _ in 0..2 {
            let v = r.asks("sous", Act::Answer);
            assert!(matches!(v, Verdict::Go { counted: None, .. }), "{v:?}");
        }
        // The lead's one for the day is still there.
        let other = r.asks_as("P", "01A", "sous", Act::Handoff);
        assert!(matches!(
            other,
            Verdict::Go {
                counted: Some(_),
                ..
            }
        ));
    }

    #[test]
    fn standing_counts_nothing() {
        let mut r = rig();
        r.limit(1, 0);
        let scope = Scope {
            project: "P".into(),
            channel: r.channel.clone(),
            author: r.author.clone(),
            epoch: Epoch::default(),
        };
        for _ in 0..3 {
            let mut desk = Desk {
                dir: r.dir.path(),
                switches: ON,
                sous: &r.sous,
                room: Some((&mut r.room, &r.members)),
            };
            assert_eq!(standing(&scope, "01B", "app", &mut desk), Ok(()));
        }
        assert!(goes(&r.asks("app", Act::Infer)));
    }
}
