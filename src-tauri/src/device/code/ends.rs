//! The two Macs' ends of Link a device's code exchange (K3), over frames that can come late.
//!
//! The pairing mailbox numbers a frame when it lands, so one of an exchange the member cancelled
//! can come after the next one began. Each answer and reveal therefore names the commit it
//! belongs to, and an end ignores one for any other: it stops nothing and shows no code. A new
//! commit ends the exchange the old Mac had open, its code on screen included.
//!
//! A relay that commits knows the old Mac's code from the answer, before it reveals, so every
//! commit answered is one guess at the code the new Mac shows. [`OldEnd`] answers at most
//! [`COMMITS_MAX`] in its life; keep one for as long as the person has Link a device open.

use super::{Answer, Answerer, Commit, Compared, Count, Newcomer, Refused, Reveal, Shown};
use crate::device::DevicePublic;
use serde::{Deserialize, Serialize};

/// The most commits one [`OldEnd`] answers.
pub const COMMITS_MAX: usize = 3;

/// An answer or a reveal with the commit it belongs to, as the mailbox carries it. The commit is
/// a hash already, so it goes in as it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Named<T> {
    pub commit: String,
    #[serde(flatten)]
    pub frame: T,
}

/// The new Mac's end: one exchange. Cancelling drops it.
pub struct NewEnd {
    subject: String,
    commit: String,
    waiting: Option<Newcomer>,
}

impl NewEnd {
    /// `subject` is the person whose mismatches count, and `keys` are this Mac's own.
    pub fn start(context: &str, subject: &str, keys: DevicePublic) -> (NewEnd, Commit) {
        let (newcomer, commit) = Newcomer::start(context, keys);
        let me = NewEnd {
            subject: subject.into(),
            commit: commit.commit.clone(),
            waiting: Some(newcomer),
        };
        (me, commit)
    }

    /// Takes an answer: what to reveal, and the code this screen shows, which gives the old Mac's
    /// keys only once the person says it matches ([`Shown::confirmed`]). `None` for an answer to
    /// another commit, and for any after the first, which could be made to fit the nonce revealed.
    pub fn answer(
        &mut self,
        answer: &Named<Answer>,
    ) -> Result<Option<(Named<Reveal>, Shown)>, Refused> {
        if answer.commit != self.commit {
            return Ok(None);
        }
        let Some(newcomer) = self.waiting.take() else {
            return Ok(None);
        };
        let (frame, shown) = newcomer.answered(&answer.frame, &self.subject)?;
        let reveal = Named {
            commit: self.commit.clone(),
            frame,
        };
        Ok(Some((reveal, shown)))
    }
}

enum Step {
    Answered(Answerer),
    Shown(Shown),
}

/// The old Mac's end: the newest commit's exchange, and no other.
pub struct OldEnd {
    context: String,
    subject: String,
    keys: DevicePublic,
    /// Every commit answered, oldest first.
    answered: Vec<String>,
    /// How far the last of `answered` has come.
    step: Option<Step>,
}

impl OldEnd {
    /// `subject` is the person whose mismatches count, and `keys` are this Mac's own.
    pub fn new(context: &str, subject: &str, keys: DevicePublic) -> OldEnd {
        OldEnd {
            context: context.into(),
            subject: subject.into(),
            keys,
            answered: Vec::new(),
            step: None,
        }
    }

    /// Answers a commit and drops the exchange before it. `None` for a commit answered before,
    /// which is a repeat or a late one.
    pub fn commit(
        &mut self,
        commit: &Commit,
        count: &dyn Count,
        now: u64,
    ) -> Result<Option<Named<Answer>>, Refused> {
        if self.answered.contains(&commit.commit) {
            return Ok(None);
        }
        self.step = None;
        if self.answered.len() >= COMMITS_MAX {
            return Err(Refused::TooMany);
        }
        let (answerer, frame) = Answerer::answer(
            &self.context,
            &self.subject,
            commit,
            self.keys.clone(),
            count,
            now,
        )?;
        self.answered.push(commit.commit.clone());
        self.step = Some(Step::Answered(answerer));
        Ok(Some(Named {
            commit: commit.commit.clone(),
            frame,
        }))
    }

    /// Takes a reveal: the code this screen shows. `None` for a reveal of another commit, and for
    /// a repeat.
    pub fn reveal(&mut self, reveal: &Named<Reveal>) -> Result<Option<&str>, Refused> {
        if self.answered.last() != Some(&reveal.commit) {
            return Ok(None);
        }
        match self.step.take() {
            Some(Step::Answered(answerer)) => {
                self.step = Some(Step::Shown(answerer.revealed(&reveal.frame)?));
                Ok(self.code())
            }
            step => {
                self.step = step;
                Ok(None)
            }
        }
    }

    /// The code to show now, if there is one.
    pub fn code(&self) -> Option<&str> {
        match &self.step {
            Some(Step::Shown(shown)) => Some(shown.code()),
            _ => None,
        }
    }

    /// The person said `code`, the one they were looking at, matches. `None` when a newer commit
    /// has ended that exchange: what they compared is not what is open now.
    pub fn confirmed(
        &mut self,
        code: &str,
        count: &dyn Count,
        now: u64,
    ) -> Result<Option<Compared>, Refused> {
        self.take_shown(code)
            .map(|shown| shown.confirmed(count, now))
            .transpose()
    }

    /// The person said `code` doesn't match. It counts against them unless a newer commit has
    /// ended that exchange, since the new Mac then shows another code or none.
    pub fn mismatched(
        &mut self,
        code: &str,
        count: &mut dyn Count,
        now: u64,
    ) -> Result<(), Refused> {
        match self.take_shown(code) {
            Some(shown) => shown.mismatched(count, now),
            None => Ok(()),
        }
    }

    /// Gives `code`'s exchange over to the hand-over transfer ([`crate::device::link::old`]),
    /// which counts it from there. `None` when a newer commit has ended it.
    pub fn take_shown(&mut self, code: &str) -> Option<Shown> {
        if self.code() != Some(code) {
            return None;
        }
        match self.step.take() {
            Some(Step::Shown(shown)) => Some(shown),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests;
