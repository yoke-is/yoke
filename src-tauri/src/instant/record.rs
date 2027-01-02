//! One message's saved record, `front-line/<message id>.json`: the decision about it, its one
//! reply and its handoff. It is changed only under that message's lock, and written whole before
//! the step it describes.

use std::fs::{File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::follow_up::FollowUp;
use super::scope::{Approved, Counted, Hold, Scope};
use crate::store::{read_json, write_json};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionState {
    Open,
    Held,
    Made,
    Refused,
}

/// What a front-line session decided on its first line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Choice {
    Answer,
    Handoff,
}

/// Made once. A later line from any session is thrown away.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub state: DecisionState,
    /// The session that made it; none when Yoke did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<Choice>,
}

/// Shown once. Streamed text goes to the window only and is never saved.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reply {
    /// The final text, saved before it is added to the thread as `front-<message id>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// `text` is a session's own words, not one of Yoke's fixed lines.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub written: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shown: bool,
    /// None will be shown: the author lost access, or the message was cancelled.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub closed: bool,
}

/// It waits for the host, or for its agent's next day: what the approval list and the line under
/// the message are drawn from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Waiting {
    /// The agent it would go to. An Approve covers this one only.
    pub target: String,
    pub why: Hold,
    pub line: String,
}

/// The thread's file name for message `id`'s front-line reply.
pub fn reply_file(id: &str) -> String {
    format!("front-{id}")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Recorded; nothing was sent. It waits here while everything is stopped, or the swarm or the
    /// agent's Mac can't be reached.
    Saved,
    /// Nothing was sent, and its target isn't allowed now.
    Held,
    /// Saved just before the ticket is asked for.
    Sending,
    Queued,
    /// It may have gone out. Never sent again.
    Unconfirmed,
    /// Kitchen said no, so nothing went out.
    Refused,
    Taken,
    /// A researcher answered; the lead owes the person the answer.
    FindingsIn,
    /// No agent has it or can take it.
    Withdrawn,
    Answered,
    Ended,
}

impl State {
    pub fn is_final(self) -> bool {
        matches!(self, State::Answered | State::Ended)
    }

    /// Whether a ticket is out, or may be.
    pub fn is_out(self) -> bool {
        use State::*;
        matches!(self, Sending | Queued | Unconfirmed | Taken | FindingsIn)
    }

    /// Whether `self` can become `to`. `words`: the ticket holds the message's own words, so no
    /// file shows who took it.
    pub fn may_become(self, to: State, words: bool) -> bool {
        use State::*;
        match (self, to) {
            (Answered | Ended, _) => false,
            (_, Ended) => true,
            // Words in a ticket that may have gone out can't be taken back.
            (Queued | Unconfirmed, Withdrawn) => !words,
            // They can only be sent again.
            (Unconfirmed, Queued) => words,
            (Saved | Held | Sending | Refused | Taken, Withdrawn) => true,
            (Saved, Held | Sending) | (Held, Saved) => true,
            (Sending, Queued | Unconfirmed | Refused | Saved) => true,
            (Queued | Unconfirmed, Taken) => !words,
            (Queued | Unconfirmed, FindingsIn | Answered) => words,
            (Taken, FindingsIn | Answered) | (FindingsIn, Answered) => true,
            _ => false,
        }
    }
}

/// How an ended handoff ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    Cancelled,
    /// The host said no.
    Denied,
    /// The author lost access, or the message was refused. The host sees that it is unanswered.
    Unanswered,
}

/// Who gets a handoff.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    pub name: String,
    /// It finds, and the lead answers.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub researcher: bool,
    /// It can't take a file, so its ticket holds the words.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub words: bool,
}

/// One attempt to hand the message on. Another attempt is a new one, with the next `n`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Handoff {
    pub n: u32,
    pub to: Target,
    pub state: State,
    /// When it was saved, in epoch ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// When it was given to kitchen, or may have been, which can be long after it was saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<u64>,
    /// The reply file its researcher writes findings in, apart from the lead's answer, which goes
    /// under the message's own id. Saved with the attempt, so a restart looks in the same place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ticket: Option<String>,
    /// Who was last reminded of it. A move off a usage limit can have given it to another agent
    /// than `to`, and the reminder's ticket, which `ticket` then is, has no route to say so.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminded: Option<String>,
    /// Saved before the take command is typed into the lead's session, and never typed again for
    /// this attempt. Only the file in `taken` says it worked.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub steered: bool,
    /// That line certainly went, so a person may be told so.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub steer_sent: bool,
    /// When Yoke saw that the agent has it.
    /// Where its file says when the agent took it, that time instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taken_at: Option<u64>,
    /// Where it goes next, saved before its file is withdrawn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<Target>,
    /// Saved just before the lead is asked to answer from the findings, so an ask that may have
    /// gone counts as asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_asked: Option<u64>,
    /// The ticket that asked it, when kitchen said which.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lead_ticket: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<Why>,
}

impl Handoff {
    /// Move to `to`, or say that nothing in the contract allows it.
    pub(super) fn go(&mut self, to: State) -> io::Result<()> {
        if !self.state.may_become(to, self.to.words) {
            return Err(io::Error::other(format!(
                "a handoff can't go from {:?} to {to:?}",
                self.state
            )));
        }
        self.state = to;
        Ok(())
    }
}

/// Telling an agent to stop, once: `Sending` found after a restart may have gone out.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tell {
    No,
    Due,
    Sending,
}

/// The `n` of a leftover for an agent that was never sent an attempt: another agent gave it the
/// message. Attempts count from 1.
pub const GIVEN_ON: u32 = 0;

/// An attempt that is over, whose file is still to be removed and whose agent may still have to
/// be told. Tried until it is done, after a restart too.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Leftover {
    pub n: u32,
    pub to: Target,
    pub tell: Tell,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub id: String,
    pub scope: Scope,
    /// Whom Yoke settled on before any model call.
    pub target: Target,
    /// The person named `target`, or a rule did: the model doesn't choose.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub settled: bool,
    pub decision: Decision,
    #[serde(default)]
    pub reply: Reply,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<Waiting>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<Handoff>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<Approved>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counted: Option<Counted>,
    /// Counts to give back.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub returning: Vec<Counted>,
    /// Its author was let in when it first passed, so not being let in now is lost access.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub was_let_in: bool,
    /// A model or an agent got it, or may have.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reached: bool,
    /// Its author lost access, or it was refused: nothing is sent for it again, and only a turn
    /// already under way may finish.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub last_turn: bool,
    /// It needs a person: Ask again or Cancel.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub attention: bool,
    /// An agent has had the message, in this attempt or one before.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub had: bool,
    /// The attempt a person last asked again at; `MAX_ATTEMPTS` counts from it.
    #[serde(default)]
    pub asked_again_at: u32,
    /// When a person last asked for it, by sending it or asking again, in epoch ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asked_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub leftovers: Vec<Leftover>,
    /// None while it has no handoff to follow up.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow: Option<FollowUp>,
}

/// How far a handoff has got, as a person is told it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Progress {
    /// Yoke has it, and no agent does.
    Saved,
    /// It waits for the host.
    Held,
    Sent,
    /// It may have been sent. Yoke doesn't send it again by itself.
    Unconfirmed,
    PickedUp,
    FindingsIn,
    Answered,
    Ended,
}

impl Record {
    pub fn state(&self) -> Option<State> {
        self.handoff.as_ref().map(|h| h.state)
    }

    /// How far its handoff has got; none while it has none.
    pub fn progress(&self) -> Option<Progress> {
        Some(match self.state()? {
            // A new attempt follows a refused or withdrawn one, and `Sending` lasts one call.
            State::Saved | State::Sending | State::Refused | State::Withdrawn => Progress::Saved,
            State::Held => Progress::Held,
            State::Queued => Progress::Sent,
            State::Unconfirmed => Progress::Unconfirmed,
            State::Taken => Progress::PickedUp,
            State::FindingsIn => Progress::FindingsIn,
            State::Answered => Progress::Answered,
            State::Ended => Progress::Ended,
        })
    }

    /// Nothing is left to do for it, now or after a restart.
    pub fn is_settled(&self) -> bool {
        matches!(
            self.decision.state,
            DecisionState::Made | DecisionState::Refused
        ) && self.state().is_none_or(State::is_final)
            && (self.reply.shown || self.reply.closed)
            && self.leftovers.is_empty()
            && self.returning.is_empty()
    }
}

/// The records, each behind its message's lock.
#[derive(Debug, Clone)]
pub struct Records {
    dir: PathBuf,
}

/// One message's lock, held across processes until dropped.
#[derive(Debug)]
pub struct Locked {
    path: PathBuf,
    id: String,
    _lock: File,
}

impl Records {
    /// In Yoke's data folder `dir`.
    pub fn new(dir: &Path) -> Records {
        Records {
            dir: dir.join("front-line"),
        }
    }

    /// Whether message `id` has a record: it goes by that, not by the older ways to send one.
    pub fn has(&self, id: &str) -> bool {
        id.parse::<ulid::Ulid>()
            .is_ok_and(|id| self.dir.join(format!("{id}.json")).exists())
    }

    /// The ids of the messages with a record.
    pub fn ids(&self) -> io::Result<Vec<String>> {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut ids = Vec::new();
        for entry in entries {
            let name = entry?.file_name();
            let id = name.to_str().and_then(|n| n.strip_suffix(".json"));
            ids.extend(
                id.filter(|id| id.parse::<ulid::Ulid>().is_ok())
                    .map(String::from),
            );
        }
        ids.sort();
        Ok(ids)
    }

    /// The ids of the messages whose record was saved since `since`, in epoch ms.
    pub fn saved_since(&self, since: u64) -> io::Result<Vec<String>> {
        let since = std::time::UNIX_EPOCH + std::time::Duration::from_millis(since);
        let mut ids = self.ids()?;
        ids.retain(|id| {
            let saved = std::fs::metadata(self.dir.join(format!("{id}.json")));
            saved.and_then(|m| m.modified()).is_ok_and(|at| at >= since)
        });
        Ok(ids)
    }

    /// Message `id`'s record as last saved, for a reader that changes nothing.
    pub fn peek(&self, id: &str) -> io::Result<Option<Record>> {
        let id = (id.parse::<ulid::Ulid>())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "bad message id"))?;
        read_json(&self.dir.join(format!("{id}.json")))
    }

    /// Lock message `id`, waiting for whoever holds it.
    pub fn lock(&self, id: &str) -> io::Result<Locked> {
        let ulid = id
            .parse::<ulid::Ulid>()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "bad message id"))?;
        std::fs::create_dir_all(&self.dir)?;
        // Apart from the record, which each save replaces with a new file.
        let lock = (OpenOptions::new().create(true).write(true).truncate(false))
            .open(self.dir.join(format!("{ulid}.lock")))?;
        lock.lock()?;
        Ok(Locked {
            path: self.dir.join(format!("{ulid}.json")),
            id: id.into(),
            _lock: lock,
        })
    }
}

impl Locked {
    /// The record, as last saved. One that can't be read is an error, never a fresh start.
    pub fn read(&self) -> io::Result<Option<Record>> {
        read_json(&self.path)
    }

    pub fn save(&self, record: &Record) -> io::Result<()> {
        if record.id != self.id {
            return Err(io::Error::other("that lock is another message's"));
        }
        write_json(&self.path, record)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use State::*;

    #[test]
    fn a_handoff_goes_only_where_the_contract_says() {
        let all = [
            Saved,
            Held,
            Sending,
            Queued,
            Unconfirmed,
            Refused,
            Taken,
            FindingsIn,
            Withdrawn,
            Answered,
            Ended,
        ];
        let next = |s: State, words: bool| -> Vec<State> {
            all.into_iter()
                .filter(|t| s.may_become(*t, words))
                .collect()
        };
        for (from, files, words) in [
            (Saved, vec![Held, Sending, Withdrawn, Ended], None),
            (Held, vec![Saved, Withdrawn, Ended], None),
            (
                Sending,
                vec![Saved, Queued, Unconfirmed, Refused, Withdrawn, Ended],
                None,
            ),
            (
                Queued,
                vec![Taken, Withdrawn, Ended],
                Some(vec![FindingsIn, Answered, Ended]),
            ),
            (
                Unconfirmed,
                vec![Taken, Withdrawn, Ended],
                Some(vec![Queued, FindingsIn, Answered, Ended]),
            ),
            (Refused, vec![Withdrawn, Ended], None),
            (Taken, vec![FindingsIn, Withdrawn, Answered, Ended], None),
            (FindingsIn, vec![Answered, Ended], None),
            // A new attempt, not a change of this one.
            (Withdrawn, vec![Ended], None),
            (Answered, vec![], None),
            (Ended, vec![], None),
        ] {
            assert_eq!(next(from, false), files, "{from:?}");
            assert_eq!(next(from, true), words.unwrap_or(files), "{from:?}, words");
        }
    }

    /// The record section 16.6 prints, so the page and the code can't drift apart unseen.
    #[test]
    fn the_spec_s_record_reads() {
        let text = r#"{"id":"01A","scope":{"project":"p1","channel":"general","author":{"role":"host"},"epoch":{"person":3,"channel":4}},
 "target":{"name":"sous"},
 "decision":{"state":"made","by":"fl-01","choice":"handoff"},
 "reply":{"text":"I'm passing the slow sidebar to a researcher now.","written":true,"shown":true},
 "handoff":{"n":1,"to":{"name":"researcher-1","researcher":true},"state":"queued","ticket":"9f2c"},
 "reached":true}"#;
        let r: Record = serde_json::from_str(text).unwrap();
        assert_eq!(r.state(), Some(Queued));
        assert!(r.handoff.as_ref().unwrap().to.researcher && !r.last_turn);
        assert_eq!(r.scope.guest(), None);
        let mut same: serde_json::Value = serde_json::from_str(text).unwrap();
        same["asked_again_at"] = 0.into();
        assert_eq!(serde_json::to_value(&r).unwrap(), same);
    }

    #[test]
    fn a_record_is_kept_by_its_own_message_s_lock_only() {
        let d = tempfile::tempdir().unwrap();
        let records = Records::new(d.path());
        assert!(records.lock("../x").is_err());
        let id = ulid::Ulid::new().to_string();
        let locked = records.lock(&id).unwrap();
        assert!(locked.read().unwrap().is_none());
        std::fs::write(d.path().join("front-line").join(format!("{id}.json")), "{").unwrap();
        assert!(locked.read().is_err(), "a torn record isn't a new message");
    }
}
