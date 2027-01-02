//! What the window shows under a message the front line took, while it isn't answered: one line on
//! how its handoff stands, read from its saved record, and the reply's text while it is written.
//! That text goes to the window alone: the thread gets only the finished reply.

use super::*;
use crate::instant::record::{DecisionState, Progress, Record, Waiting};
use crate::instant::said::{can_show, may_become_decision};
use crate::instant::scope::{Hold, Writer, LEAD};
use crate::limit_move::ticket_route;

/// How far a message has got, as the line under it says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    /// The front line has it, and its reply isn't whole yet.
    Replying,
    /// Its agent doesn't have it yet, and Yoke will send it.
    Saved,
    /// It waits for the host.
    Held,
    Sent,
    /// It may have been sent.
    Unconfirmed,
    PickedUp,
    FindingsIn,
    /// Its agents had it and didn't answer, and a person has to ask again.
    Unanswered,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct HandoffLine {
    pub id: String,
    pub stage: Stage,
    /// The agent that has it, or gets it next, by name. None for `Unanswered` when that one never
    /// had it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Who the lead gave it on to itself. The record still names the lead then.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub given: Option<GivenOn>,
    /// Its ticket holds the words, so nothing says when it is picked up.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub unseen: bool,
    /// When its agent picked it up. None once a usage limit moved it to another agent,
    /// unless the pickup is known to be that one's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// When the agent it waits on was given it. None while none has it, so nobody is late.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<u64>,
    /// The ticket that asks the lead to answer from the findings: the lead is on it while this is
    /// its active one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lead_ticket: Option<String>,
    /// What it waits for, when it is held.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub words: Option<String>,
    /// Yoke does nothing more by itself, so the person can ask again.
    pub ask: bool,
}

/// The agent the lead gave a message on to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct GivenOn {
    pub to: String,
    /// When it was given it.
    pub since: u64,
    /// A usage limit moved it to this one, which the lead didn't pick.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub moved: bool,
}

/// The next piece of a front-line reply, for the window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FrontText {
    pub thread: String,
    pub id: String,
    /// All of it so far; none takes back what was shown.
    pub text: Option<String>,
}

pub(super) type FrontTextSink = Box<dyn Fn(FrontText) + Send + Sync>;

/// `text` up to a comment that has begun at its end and not closed, so none shows half written.
fn before_open_mark(text: &str) -> &str {
    const OPEN: &str = "<!--";
    if let Some(at) = text.rfind(OPEN).filter(|at| !text[*at..].contains("-->")) {
        return &text[..at];
    }
    (1..OPEN.len())
        .rev()
        .find_map(|n| text.strip_suffix(&OPEN[..n]))
        .unwrap_or(text)
}

/// `text` up to a last line that may turn out to be a second decision.
fn before_half_decision(text: &str) -> &str {
    let last = text.rfind('\n').map_or(0, |at| at + 1);
    match may_become_decision(&text[last..]) {
        true => &text[..last],
        false => text,
    }
}

/// What a held message waits for, as the host reads it. The record's own line is for its writer.
fn waits_for(w: &Waiting, author: &Writer) -> String {
    match (w.why, author) {
        (Hold::Admit, Writer::Guest { name, .. }) => {
            format!("This waits until you let {} in.", display_name(name))
        }
        (Hold::Approve, _) => "This waits for your Approve.".into(),
        _ => w.line.clone(),
    }
}

impl HandoffLine {
    fn waits_on_lead(&self) -> bool {
        match self.stage {
            Stage::Sent | Stage::PickedUp => self.to.as_deref() == Some(LEAD),
            Stage::FindingsIn => true,
            _ => false,
        }
    }

    /// None once it is answered or ended, and for one that never went: the thread says those.
    pub(super) fn of(r: &Record) -> Option<HandoffLine> {
        let line = |stage, to: Option<String>| HandoffLine {
            id: r.id.clone(),
            stage,
            to,
            given: None,
            unseen: false,
            at: None,
            since: None,
            lead_ticket: None,
            words: None,
            ask: r.attention,
        };
        if r.waits_on_session() {
            return Some(line(Stage::Replying, None));
        }
        if r.decision.state == DecisionState::Held {
            let waiting = r.waiting.as_ref();
            return Some(HandoffLine {
                words: waiting.map(|w| waits_for(w, &r.scope.author)),
                ..line(Stage::Held, waiting.map(|w| w.target.clone()))
            });
        }
        let a = r.handoff.as_ref()?;
        let to = Some(a.to.name.clone());
        Some(match r.progress()? {
            // An agent before this one may be who had it.
            Progress::Saved if r.attention && r.had => {
                line(Stage::Unanswered, to.filter(|_| a.taken_at.is_some()))
            }
            Progress::Saved if r.attention => return None,
            Progress::Saved => line(Stage::Saved, to),
            Progress::Held => HandoffLine {
                words: (r.waiting.as_ref()).map(|w| waits_for(w, &r.scope.author)),
                ..line(Stage::Held, to)
            },
            Progress::Sent => HandoffLine {
                unseen: a.to.words,
                since: a.sent_at.or(a.at),
                ..line(Stage::Sent, to)
            },
            Progress::Unconfirmed => HandoffLine {
                unseen: a.to.words,
                since: a.sent_at.or(a.at),
                ask: true,
                ..line(Stage::Unconfirmed, to)
            },
            Progress::PickedUp => HandoffLine {
                at: a.taken_at,
                since: a.taken_at.or(a.sent_at).or(a.at),
                ..line(Stage::PickedUp, to)
            },
            Progress::FindingsIn => HandoffLine {
                lead_ticket: a.lead_ticket.clone(),
                since: a.lead_asked,
                ..line(Stage::FindingsIn, to)
            },
            Progress::Answered | Progress::Ended => return None,
        })
    }
}

impl Threads {
    /// `line`, of the message `r` is about, with who has it now and since when, wherever usage
    /// limits have moved its tickets.
    fn after_moves(&self, r: &Record, mut line: HandoffLine) -> HandoffLine {
        let store = crate::store::Store::new(self.app_dir().into());
        let route = |ticket: &str| ticket_route(&store, &r.scope.project, ticket);
        if line.waits_on_lead() {
            line.given = match front_desk::given_on(self.app_dir(), &r.id) {
                Ok(given) => given.map(|(to, ticket, since)| match route(&ticket) {
                    Some(now) => GivenOn {
                        moved: now.cook != to,
                        to: now.cook,
                        since: now.at,
                    },
                    None => GivenOn {
                        to,
                        since,
                        moved: false,
                    },
                }),
                Err(e) => {
                    eprintln!("yoke: who has message {} can't be read: {e}", r.id);
                    None
                }
            };
        }
        match line.stage {
            Stage::FindingsIn => {
                if let Some(now) = line.lead_ticket.as_deref().and_then(route) {
                    (line.lead_ticket, line.since) = (Some(now.ticket), Some(now.at));
                }
            }
            Stage::Sent | Stage::PickedUp | Stage::Unanswered if line.to.is_some() => {
                let a = r.handoff.as_ref();
                let now = a.and_then(|a| a.ticket.as_deref()).and_then(route);
                let moved_at = now.as_ref().map(|now| now.at);
                let has = (now.map(|now| now.cook)).or_else(|| a.and_then(|a| a.reminded.clone()));
                if has.is_some() && has != line.to {
                    // Only a pickup since the move is the new agent's own.
                    line.at = (line.at).filter(|at| moved_at.is_some_and(|moved| *at > moved));
                    line.to = has;
                }
                line.since = line.since.map(|since| since.max(moved_at.unwrap_or(0)));
            }
            _ => {}
        }
        line
    }

    /// How each of `thread`'s handoffs that isn't settled stands, oldest message first.
    pub(super) fn handoff_lines(&self, thread: &str) -> Vec<HandoffLine> {
        let records = self.handoff_records();
        let ids = match self.open_in(thread) {
            Ok(ids) => ids,
            Err(e) => {
                eprintln!("yoke: the saved handoffs can't be read: {e}");
                return Vec::new();
            }
        };
        (ids.iter())
            .filter_map(|id| match records.peek(id) {
                Ok(r) => {
                    let r = r?;
                    Some(self.after_moves(&r, HandoffLine::of(&r)?))
                }
                Err(e) => {
                    eprintln!("yoke: the saved handoff of message {id} can't be read: {e}");
                    None
                }
            })
            .collect()
    }

    /// Call `f` with each piece of a front-line reply as it is written. Set once; a later call
    /// changes nothing. It runs while the message's record is locked, so it must only pass it on.
    pub fn on_front_text(&self, f: impl Fn(FrontText) + Send + Sync + 'static) {
        let _ = self.front_text.set(Box::new(f));
    }

    /// `session` has written `text` of its reply to message `id` so far, its decision line left
    /// out. The window shows it if it may be shown now. False: the session is to stop, and what was
    /// shown is taken back.
    pub fn front_line_text(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        id: &str,
        session: &str,
        text: &str,
    ) -> Result<bool> {
        // As the finished reply is judged. A mark still being written waits for its end.
        let text = crate::reply_review::without_attention_markers(before_open_mark(text));
        let text = before_half_decision(&text);
        let shown = self.front_line(bridge, thread, id, |r, h| {
            let may = r.publish(session, h)?;
            // Under the record's lock, so no piece comes after it was taken back.
            if may && can_show(text) {
                (self.writing.lock().unwrap_or_else(|e| e.into_inner())).insert(id.into());
                self.tell_front_text(thread, id, Some(text));
            }
            Ok(may)
        });
        if shown.is_err() {
            self.front_text_over(thread, id, false);
        }
        Ok(shown?.unwrap_or(false))
    }

    /// No more of message `id`'s reply comes. `whole`: it is finished, so what is shown stays until
    /// the thread's own copy takes its place.
    pub(super) fn front_text_over(&self, thread: &str, id: &str, whole: bool) {
        let had = (self.writing.lock().unwrap_or_else(|e| e.into_inner())).remove(id);
        if had && !whole {
            self.tell_front_text(thread, id, None);
        }
    }

    pub(super) fn tell_front_text(&self, thread: &str, id: &str, text: Option<&str>) {
        if let Some(tell) = self.front_text.get() {
            tell(FrontText {
                thread: thread.into(),
                id: id.into(),
                text: text.map(String::from),
            });
        }
    }
}
