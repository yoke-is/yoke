//! The host's answers to one-reading cards: two people's asks that conflict, settled as one
//! reading (Agree, Pick A, Pick B) or kept apart as different work.
//!
//! An answer is a comment on the bead, a message to the Concierge, and the `one-reading` label
//! coming off, in that order: no agent can claim the bead before the Concierge knows the reading.
//! Each step is saved in `readings.jsonl` as it is done, a line holding the whole answer and the
//! last line of an answer winning. While everything is stopped the message waits and the label
//! stays on; `settle` goes on from the saved step on Resume and when Yoke starts.

use std::collections::BTreeSet;
use std::io::Write as _;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::asks::ONE_READING;
use crate::beads::{self, Bead};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::chat::{Event, Threads};
use crate::stop::Stop;
use crate::store::Project;

pub const LOG: &str = "readings.jsonl";

// The answer log and the one-reading label are specific to Beads. Do not
// interpret entries from that log against a different task destination.
fn require_beads(bridge: &KitchenBridge, project: &Project) -> Result<()> {
    if bridge.store().storage(&project.id)?.tasks != crate::storage::Tasks::Beads {
        return Err(BridgeError::Refused(
            "Resolve the conflicting requests in this project's task tracker.".into(),
        ));
    }
    Ok(())
}

/// Held across an answer, an Undo and `settle`, so no step of one answer runs twice or beside
/// another answer's.
static WORKING: Mutex<()> = Mutex::new(());

pub(crate) fn working() -> MutexGuard<'static, ()> {
    WORKING.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Choice {
    Agree,
    PickA,
    PickB,
    KeepBoth,
}

impl Choice {
    fn label(self) -> &'static str {
        match self {
            Choice::Agree => "Agree",
            Choice::PickA => "Pick A",
            Choice::PickB => "Pick B",
            Choice::KeepBoth => "Keep both",
        }
    }
}

/// Where the message to the Concierge is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Notice {
    Pending,
    /// Saved just before sending: after a quit or a failure here it may have arrived.
    Sending,
    Sent,
    /// Nothing to say: an Undo of an answer the Concierge never heard of.
    None,
}

impl Notice {
    fn waits(self) -> bool {
        matches!(self, Notice::Pending | Notice::Sending)
    }
}

/// The card an answer is for, as the window drew it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Card {
    /// The message whose reply carries the marker, and when that reply came (epoch ms).
    pub message: String,
    pub card_at: u64,
    /// The bead's id.
    pub bead: String,
    /// The two asks' message ids, without `msg-`.
    pub a: String,
    pub b: String,
}

/// One answer, as far as it has got. A line of `readings.jsonl`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Answer {
    pub id: String,
    pub project: String,
    #[serde(flatten)]
    pub card: Card,
    pub choice: Choice,
    pub by: String,
    pub at: u64,
    /// The bead as people read it: `task-x` or `epic-x`.
    pub shown: String,
    /// The comment this answer puts on the bead.
    pub comment: String,
    /// What the Concierge is told.
    pub tell: String,
    /// The beads that carried the label before the answer; Undo puts it back on these.
    pub held: Vec<String>,
    pub commented: bool,
    pub notice: Notice,
    pub released: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo: Option<Undo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Undo {
    pub by: String,
    pub at: u64,
    pub held: bool,
    pub commented: bool,
    pub notice: Notice,
}

impl Answer {
    /// Whether a step is still to be done.
    fn unfinished(&self) -> bool {
        match &self.undo {
            None => !self.commented || self.notice.waits() || !self.released,
            Some(u) => !u.held || !u.commented || u.notice.waits(),
        }
    }

    /// Whether a step other than the message, which Stop holds back, is still to be done.
    fn stuck(&self) -> bool {
        match &self.undo {
            None => !self.commented,
            Some(u) => !u.held || !u.commented,
        }
    }
}

/// An answer as the window shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct View {
    pub id: String,
    #[serde(flatten)]
    pub card: Card,
    pub choice: Choice,
    pub by: String,
    pub at: u64,
    /// Who took it back, and when.
    pub undone: Option<(String, u64)>,
    /// The first step still to be done.
    pub waits: Option<Waits>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Waits {
    /// The comment isn't on the bead yet.
    Comment,
    /// The Concierge hasn't been told yet.
    Notice,
    /// The label is still to come off, or go back on.
    Label,
}

fn view(a: &Answer) -> View {
    let steps = match &a.undo {
        None => [
            (!a.commented, Waits::Comment),
            (a.notice.waits(), Waits::Notice),
            (!a.released, Waits::Label),
        ],
        Some(u) => [
            (!u.held, Waits::Label),
            (!u.commented, Waits::Comment),
            (u.notice.waits(), Waits::Notice),
        ],
    };
    View {
        id: a.id.clone(),
        card: a.card.clone(),
        choice: a.choice,
        by: a.by.clone(),
        at: a.at,
        undone: a.undo.as_ref().map(|u| (u.by.clone(), u.at)),
        waits: steps.into_iter().find(|(due, _)| *due).map(|(_, w)| w),
    }
}

/// Every answer in the log as it last stood, oldest first.
fn load(dir: &Path) -> Result<Vec<Answer>> {
    let text = match std::fs::read_to_string(dir.join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.into()),
    };
    let mut all: Vec<Answer> = Vec::new();
    for line in text.lines().filter(|l| !l.is_empty()) {
        let Ok(answer) = serde_json::from_str::<Answer>(line) else {
            eprintln!("yoke: a line of {LOG} can't be read");
            continue;
        };
        match all.iter_mut().find(|a| a.id == answer.id) {
            Some(a) => *a = answer,
            None => all.push(answer),
        }
    }
    Ok(all)
}

fn save(dir: &Path, a: &Answer) -> Result<()> {
    let line = serde_json::to_string(a).map_err(|e| BridgeError::Failed(e.to_string()))?;
    // Led by a newline, so a line a crash cut short can't swallow this one.
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join(LOG))
        .and_then(|mut f| f.write_all(format!("\n{line}\n").as_bytes()))?;
    Ok(())
}

/// `project`'s answers, oldest first.
pub fn list(dir: &Path, project: &str) -> Result<Vec<View>> {
    Ok(load(dir)?
        .iter()
        .filter(|a| a.project == project)
        .map(view)
        .collect())
}

/// What an answer and an Undo work with.
pub struct Desk<'a> {
    pub bridge: &'a KitchenBridge,
    pub threads: &'a Threads,
    pub stopped: &'a dyn Fn() -> bool,
}

impl Desk<'_> {
    fn dir(&self) -> &Path {
        self.bridge.store().dir()
    }

    /// Answer `card` as the host. `proposal` is the Concierge's reading as the card shows it,
    /// which Agree records. A step that fails after the answer is saved isn't an error: the answer
    /// stands, its view says what still waits, and `settle` goes on from there.
    pub fn answer(
        &self,
        project: &Project,
        card: Card,
        choice: Choice,
        proposal: &str,
    ) -> Result<Vec<View>> {
        let host = self.bridge.host_author().name;
        self.answer_by(project, card, choice, proposal, &host)
    }

    /// `answer`, given by `by`: the host, or room members the host's app let settle it, named
    /// as the host knows them. The bead's comment, the message and the log all name `by`.
    pub fn answer_by(
        &self,
        project: &Project,
        card: Card,
        choice: Choice,
        proposal: &str,
        by: &str,
    ) -> Result<Vec<View>> {
        let _working = working();
        require_beads(self.bridge, project)?;
        let dir = self.dir();
        let refused = |why: &str| Err(BridgeError::Refused(why.into()));
        for earlier in load(dir)? {
            if earlier.project != project.id || earlier.card.bead != card.bead {
                continue;
            }
            let same = (&earlier.card.a, &earlier.card.b) == (&card.a, &card.b);
            if same && earlier.undo.is_none() && earlier.at >= card.card_at {
                return refused("This is answered already. Undo that answer to choose again.");
            }
            // Its late steps would land on top of this answer: the label back on, or the
            // Concierge told to hold. Only a message that waits for Resume may follow in turn.
            if earlier.unfinished() {
                let earlier = self.advance(project, earlier, true)?;
                if earlier.stuck() || (earlier.unfinished() && !(self.stopped)()) {
                    return refused(
                        "An earlier answer for this task isn't finished. Try again in a moment.",
                    );
                }
            }
        }
        let all = beads::list(self.bridge, project)?;
        let Some(bead) = all.iter().find(|b| b.id == card.bead) else {
            return refused("That task isn't on the Board any more.");
        };
        if bead.status == "closed" {
            return refused("That task is closed, so there's nothing left to settle.");
        }
        let events = self.threads.load(&project.id)?;
        let reading = match choice {
            Choice::Agree => proposal.trim(),
            Choice::PickA => ask(&events, &card.a),
            Choice::PickB => ask(&events, &card.b),
            Choice::KeepBoth => "",
        };
        if choice != Choice::KeepBoth && reading.is_empty() {
            return refused(
                "That ask's own words aren't in this chat, so they can't be recorded as the reading.",
            );
        }
        let shown = shown(bead);
        let held = held(bead, &all, &events);
        let answer = Answer {
            id: crate::store::new_id(),
            project: project.id.clone(),
            choice,
            by: by.to_string(),
            at: crate::chat::now_ms(),
            comment: comment(choice, reading, by, &card),
            tell: tell(choice, &shown, by, &card, !held.is_empty()),
            shown,
            held,
            card,
            commented: false,
            notice: Notice::Pending,
            released: false,
            undo: None,
        };
        save(dir, &answer)?;
        self.advance(project, answer, false)?;
        list(dir, &project.id)
    }

    /// Take answer `id` back as the host: the label goes back on, the bead says the reading is
    /// withdrawn, and the Concierge is told to hold the work, if it was told of the answer.
    pub fn undo(&self, project: &Project, id: &str) -> Result<Vec<View>> {
        let _working = working();
        require_beads(self.bridge, project)?;
        let dir = self.dir();
        let found = load(dir)?
            .into_iter()
            .find(|a| a.project == project.id && a.id == id);
        let Some(mut answer) = found.filter(|a| a.undo.is_none()) else {
            return Err(BridgeError::Refused(
                "That answer was taken back already.".into(),
            ));
        };
        let told = answer.notice != Notice::Pending;
        answer.undo = Some(Undo {
            by: self.bridge.host_author().name,
            at: crate::chat::now_ms(),
            // The label comes off only once the Concierge is told.
            held: !told || answer.held.is_empty(),
            commented: false,
            notice: if told { Notice::Pending } else { Notice::None },
        });
        save(dir, &answer)?;
        self.advance(project, answer, false)?;
        list(dir, &project.id)
    }

    /// Go on with every answer that has a step left, in the order they were given.
    /// `only`: one project's.
    pub fn settle(&self, only: Option<&str>) -> Result<()> {
        let _working = working();
        // Beads whose earlier answer is still unfinished: a later one mustn't overtake it.
        let mut behind = BTreeSet::new();
        for answer in load(self.dir())? {
            if !answer.unfinished()
                || only.is_some_and(|id| id != answer.project)
                || behind.contains(&(answer.project.clone(), answer.card.bead.clone()))
            {
                continue;
            }
            // Removed from Yoke since: nobody is left to tell.
            let Ok(project) = self.bridge.store().get_project(&answer.project) else {
                continue;
            };
            if require_beads(self.bridge, &project).is_err() {
                continue;
            }
            let answer = self.advance(&project, answer, true)?;
            if answer.unfinished() {
                behind.insert((answer.project, answer.card.bead));
            }
        }
        Ok(())
    }

    /// Do `answer`'s remaining steps in order, saving each, until one fails or Stop holds the
    /// message back. `again`: a step may have been done already without being saved, so the bead's
    /// comments are read before adding one. An error is the log's: it couldn't be written.
    fn advance(&self, project: &Project, mut answer: Answer, again: bool) -> Result<Answer> {
        while answer.unfinished() {
            match self.step(project, &mut answer, again) {
                Ok(true) => save(self.dir(), &answer)?,
                Ok(false) => break,
                Err(e) => {
                    crate::applog::write(&format!("reading for {}: {e}", answer.card.bead));
                    break;
                }
            }
        }
        Ok(answer)
    }

    /// The next step of `answer`; false when it waits for Resume.
    fn step(&self, project: &Project, answer: &mut Answer, again: bool) -> Result<bool> {
        // A moved project's every step goes to its server, which Stop doesn't reach.
        if (self.stopped)() && crate::bd_mirror::kept_here(project) {
            return Ok(false);
        }
        let (bead, held) = (answer.card.bead.clone(), answer.held.clone());
        let hold = |on: bool, by: &str| beads::hold(self.bridge, project, &held, on, by);
        if let Some(undo) = answer.undo.clone() {
            let next = answer.undo.as_mut().expect("checked above");
            if !undo.held {
                hold(true, &undo.by)?;
                next.held = true;
            } else if !undo.commented {
                // The answer's own comment may never have reached the bead.
                let text = withdrawn(answer.choice, &undo.by);
                if answer.commented || self.says(project, &bead, &answer.comment)? {
                    self.comment(project, &bead, &text, &undo.by, again)?;
                }
                next.commented = true;
            } else {
                let text = format!(
                    "{by} took back the answer on {shown} ({choice}, msg-{a} and msg-{b}).{label} Hold the work: tell any agent on it to stop at the next safe point, open no PR and merge nothing for it until a reading is agreed. Yoke doesn't undo work already done under that answer; say in your reply what was.",
                    by = undo.by,
                    shown = answer.shown,
                    choice = answer.choice.label(),
                    a = answer.card.a,
                    b = answer.card.b,
                    label = if held.is_empty() { "" } else { " The one-reading label is back on." },
                );
                if (self.stopped)() {
                    return Ok(false);
                }
                next.notice = Notice::Sending;
                save(self.dir(), answer)?;
                self.send(project, &text)?;
                answer.undo.as_mut().expect("checked above").notice = Notice::Sent;
            }
            return Ok(true);
        }
        if !answer.commented {
            self.comment(project, &bead, &answer.comment, &answer.by, again)?;
            answer.commented = true;
        } else if answer.notice.waits() {
            if (self.stopped)() {
                return Ok(false);
            }
            answer.notice = Notice::Sending;
            save(self.dir(), answer)?;
            self.send(project, &answer.tell)?;
            answer.notice = Notice::Sent;
        } else {
            hold(false, &answer.by)?;
            answer.released = true;
        }
        Ok(true)
    }

    /// Tell the Concierge. A message whose arrival the swarm didn't confirm counts as not told:
    /// hearing it twice does no harm, and letting the bead go unheard would.
    fn send(&self, project: &Project, text: &str) -> Result<()> {
        let sent = self.threads.send_from_host(
            self.bridge,
            &project.id,
            project,
            None,
            text,
            None,
            None,
            &[],
            false,
            None,
        )?;
        let Event::Sent { id, .. } = &sent else {
            return Ok(());
        };
        let note = crate::chat::unconfirmed_file(id);
        let unconfirmed = self
            .threads
            .load(&project.id)?
            .iter()
            .any(|e| matches!(e, Event::Posted { file, .. } if *file == note));
        if unconfirmed {
            return Err(BridgeError::Failed("the message wasn't confirmed".into()));
        }
        Ok(())
    }

    fn comment(
        &self,
        project: &Project,
        bead: &str,
        text: &str,
        by: &str,
        again: bool,
    ) -> Result<()> {
        if again && self.says(project, bead, text)? {
            return Ok(());
        }
        let write = beads::Write::Comment { text: text.into() };
        beads::write(self.bridge, project, bead, &write, by)
    }

    /// Whether `text` is the latest word on `bead`'s reading.
    fn says(&self, project: &Project, bead: &str, text: &str) -> Result<bool> {
        const WORDS: [&str; 4] = [
            "Reading:",
            "Readings kept apart:",
            WITHDRAWN,
            APART_WITHDRAWN,
        ];
        let comments = beads::comments(self.bridge, project, bead)?;
        Ok(comments
            .iter()
            .rev()
            .map(|c| c.text.trim())
            .find(|c| WORDS.iter().any(|w| c.starts_with(w)))
            == Some(text.trim()))
    }
}

const WITHDRAWN: &str = "Reading withdrawn";
const APART_WITHDRAWN: &str = "Kept apart withdrawn";

fn withdrawn(choice: Choice, by: &str) -> String {
    let what = match choice {
        Choice::KeepBoth => APART_WITHDRAWN,
        _ => WITHDRAWN,
    };
    format!("{what} by {by}.")
}

/// The words of message `id` in the thread, as its author sent them.
fn ask<'a>(events: &'a [Event], id: &str) -> &'a str {
    events
        .iter()
        .find_map(|e| match e {
            Event::Sent { id: i, text, .. } if i == id => Some(text.trim()),
            _ => None,
        })
        .unwrap_or_default()
}

fn is_epic(bead: &Bead) -> bool {
    bead.issue_type == "epic"
}

/// The bead's id as people read it.
fn shown(bead: &Bead) -> String {
    let kind = if is_epic(bead) { "epic" } else { "task" };
    format!("{kind}-{}", bead.id.rsplit('-').next().unwrap_or(&bead.id))
}

/// The beads an answer about `bead` lets go: `bead`, and for an epic the open tasks under it the
/// Concierge labelled with it. A task with a card of its own waits for that one.
fn held(bead: &Bead, all: &[Bead], events: &[Event]) -> Vec<String> {
    let labelled = |b: &&Bead| b.labels.iter().any(|l| l == ONE_READING);
    let mut out: Vec<String> = Some(bead)
        .filter(labelled)
        .map(|b| b.id.clone())
        .into_iter()
        .collect();
    if !is_epic(bead) {
        return out;
    }
    let mut under = BTreeSet::from([bead.id.as_str()]);
    loop {
        let before = under.len();
        for b in all {
            if b.parent.as_deref().is_some_and(|p| under.contains(p)) {
                under.insert(&b.id);
            }
        }
        if under.len() == before {
            break;
        }
    }
    let carded: BTreeSet<&str> = events.iter().flat_map(named).collect();
    out.extend(
        all.iter()
            .filter(|b| b.id != bead.id && under.contains(b.id.as_str()) && b.status != "closed")
            .filter(labelled)
            .filter(|b| !carded.contains(b.id.as_str()) && !carded.contains(shown(b).as_str()))
            .map(|b| b.id.clone()),
    );
    out
}

/// The Concierge's proposed reading on `card`, as its final word in `events` gives it: that word
/// without Yoke's markers. None when the thread holds no such word: none for that message at that
/// time, or one whose marker doesn't name the card's two asks and bead.
pub fn proposal_of(events: &[Event], card: &Card) -> Option<String> {
    let text = events.iter().find_map(|e| match e {
        Event::Posted { id, at, text, .. }
        | Event::Reply {
            id,
            at,
            text,
            is_final: true,
            ..
        } if *id == card.message && *at == card.card_at => Some(text.as_str()),
        _ => None,
    })?;
    let suffix = card.bead.rsplit('-').next().unwrap_or(&card.bead);
    let marks = text
        .lines()
        .filter_map(|l| l.trim().strip_prefix("<!-- yoke:one-reading "))
        .any(|m| {
            let fields: Vec<&str> = m.trim_end_matches("-->").split_whitespace().collect();
            let bead = fields.iter().find_map(|f| f.strip_prefix("bead="));
            fields.contains(&format!("a=msg-{}", card.a).as_str())
                && fields.contains(&format!("b=msg-{}", card.b).as_str())
                && bead.is_some_and(|b| {
                    b == card.bead || b == format!("task-{suffix}") || b == format!("epic-{suffix}")
                })
        });
    if !marks {
        return None;
    }
    let mut shown = String::new();
    let mut rest = text;
    while let Some(start) = rest.find("<!--") {
        shown.push_str(&rest[..start]);
        let marker = &rest[start + 4..];
        if !marker.trim_start().starts_with("yoke:") {
            shown.push_str("<!--");
            rest = marker;
            continue;
        }
        // An unended ticket block runs to the end, as the window shows it.
        rest = marker.find("-->").map_or("", |end| &marker[end + 3..]);
    }
    shown.push_str(rest);
    let mut out = String::new();
    for line in shown.trim().lines() {
        if line.trim().is_empty() && out.ends_with("\n\n") {
            continue;
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    Some(out.trim().to_string()).filter(|p| !p.is_empty())
}

/// The beads the one-reading markers of an agent's final word name, as it wrote them.
fn named(e: &Event) -> Vec<&str> {
    let text = match e {
        Event::Posted { text, .. }
        | Event::Reply {
            text,
            is_final: true,
            ..
        } => text,
        _ => return Vec::new(),
    };
    text.lines()
        .filter_map(|l| l.trim().strip_prefix("<!-- yoke:one-reading "))
        .flat_map(str::split_whitespace)
        .filter_map(|f| f.strip_prefix("bead="))
        .collect()
}

fn comment(choice: Choice, reading: &str, host: &str, card: &Card) -> String {
    let (a, b) = (&card.a, &card.b);
    if choice == Choice::KeepBoth {
        return format!("Readings kept apart: msg-{a} and msg-{b} are different work.");
    }
    let end = if reading.ends_with(['.', '!', '?']) {
        ""
    } else {
        "."
    };
    let gap = if reading.contains('\n') { "\n\n" } else { " " };
    format!(
        "Reading: {reading}{end}{gap}Agreed by {host} ({}), from msg-{a} and msg-{b}.",
        choice.label()
    )
}

/// What the Concierge is told of an answer. It names the asks by id and points at the comment:
/// this goes out as the host's message, so nothing an invited person wrote is in it but the names
/// of who answered, as the host knows them.
fn tell(choice: Choice, shown: &str, host: &str, card: &Card, held: bool) -> String {
    let (a, b) = (&card.a, &card.b);
    let recorded = format!("It's the latest \"Reading: \" comment on {shown}.");
    let picked = |won: &str, lost: &str| {
        format!(
            "{host} picked the ask in msg-{won} as the reading for {shown}, over msg-{lost}. {recorded} Ticket the work under it, tell both askers with [I] what was agreed, and tell the asker of msg-{lost} that their ask wasn't taken."
        )
    };
    let said = match choice {
        Choice::Agree => format!(
            "{host} agreed the reading you proposed for {shown}, from msg-{a} and msg-{b}. {recorded} Ticket the work under it, and tell both askers with [I] what was agreed."
        ),
        Choice::PickA => picked(a, b),
        Choice::PickB => picked(b, a),
        Choice::KeepBoth => format!(
            "{host} says msg-{a} and msg-{b} are different work, so {shown} needs no single reading. Ticket both asks as separate work, and tell both askers with [I]."
        ),
    };
    let label = if held {
        " Yoke takes the one-reading label off right after this message."
    } else {
        ""
    };
    format!("{said}{label} This settles what to build; anything that needs approval still needs it. In your reply, mark msg-{} resolved.", card.message)
}

/// Go on with saved answers now, and again on each Resume, after the swarms are open again.
/// `changed` runs after each pass.
pub fn start(
    bridge: Arc<KitchenBridge>,
    threads: Arc<Threads>,
    stop: &Arc<Stop>,
    changed: Arc<dyn Fn() + Send + Sync>,
) {
    let held_by = Arc::downgrade(stop);
    let pass = move || {
        let (bridge, threads, changed) = (
            Arc::clone(&bridge),
            Arc::clone(&threads),
            Arc::clone(&changed),
        );
        let Some(stop) = held_by.upgrade() else {
            return;
        };
        // one-shot: finishes the answers saved before a quit or while everything was stopped
        std::thread::spawn(move || {
            stop.wait_for_reopens();
            let waits = load(bridge.store().dir()).is_ok_and(|a| a.iter().any(Answer::unfinished));
            if !waits || stop.is_stopped() {
                return;
            }
            // At start the tools may not have been looked up yet.
            bridge.resolve_tools();
            let desk = Desk {
                bridge: &bridge,
                threads: &threads,
                stopped: &|| stop.is_stopped(),
            };
            if let Err(e) = desk.settle(None) {
                crate::applog::write(&format!("readings: {e}"));
            }
            changed();
        });
    };
    pass();
    stop.subscribe(move |stopped| {
        if !stopped {
            pass();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::chat::Author;
    use std::sync::atomic::{AtomicBool, Ordering};

    const A: &str = "01MA2R7PVQZH4EQDN36ZJBBQ8H";
    const B: &str = "01MA2R7PVQZH4EQDN36ZJBBQ8J";

    /// A project with Ana's ask A, the host's ask B and task `p-x` held for one reading.
    struct Table {
        rig: Rig,
        project: Project,
        threads: Threads,
        stopped: AtomicBool,
    }

    impl Table {
        fn new() -> Table {
            let rig = Rig::new();
            let folder = rig.dir.path().join("project");
            std::fs::create_dir_all(folder.join(".beads")).unwrap();
            let project = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
            let threads = Threads::new(rig.bridge.store().dir());
            let sent = |id: &str, text: &str, author: Author| Event::Sent {
                id: id.into(),
                at: 1,
                text: text.into(),
                to: project.id.clone(),
                label: "AD".into(),
                cook: None,
                context: None,
                author,
                ticket: None,
                group_id: None,
                unwatched: false,
            };
            let asks = [
                sent(A, "Make the export a CSV", Author::guest("m1", "Ana")),
                sent(B, "A PDF summary, please.", Author::default()),
            ];
            post(&rig, &project, &asks);
            let t = Table {
                rig,
                project,
                threads,
                stopped: AtomicBool::new(false),
            };
            t.beads(
                r#"[{"id":"p-x","issue_type":"task","status":"open","labels":["one-reading"]}]"#,
            );
            t
        }

        fn beads(&self, json: &str) {
            std::fs::write(self.rig.dir.path().join("list.json"), json).unwrap();
        }

        fn on<T>(&self, f: impl FnOnce(&Desk) -> T) -> T {
            f(&Desk {
                bridge: &self.rig.bridge,
                threads: &self.threads,
                stopped: &|| self.stopped.load(Ordering::SeqCst),
            })
        }

        fn answer(&self, choice: Choice) -> Result<Vec<View>> {
            self.on(|d| d.answer(&self.project, card("p-x"), choice, "CSV, with a PDF cover."))
        }

        fn undo(&self, id: &str) -> Vec<View> {
            self.on(|d| d.undo(&self.project, id)).unwrap()
        }

        /// What reached bd and the swarm, in order: comments, labels and messages.
        fn done(&self) -> Vec<String> {
            self.rig
                .calls()
                .into_iter()
                .filter_map(|c| match c[0].as_str() {
                    "comment" => Some(format!("comment {}: {}", c[1], c.last().unwrap())),
                    "update" => Some(c[..c.len() - 2].join(" ")),
                    "ticket" => Some("ticket".into()),
                    _ => None,
                })
                .collect()
        }

        /// What the Concierge was told, oldest first.
        fn told(&self) -> Vec<String> {
            let sent = self.threads.load(&self.project.id).unwrap();
            sent.into_iter()
                .filter_map(|e| match e {
                    Event::Sent { id, text, .. } if id != A && id != B => Some(text),
                    _ => None,
                })
                .collect()
        }
    }

    /// Add `events` to the project's saved thread.
    fn post(rig: &Rig, project: &Project, events: &[Event]) {
        let dir = rig.bridge.store().dir().join("threads");
        std::fs::create_dir_all(&dir).unwrap();
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(format!("{}.jsonl", project.id)))
            .unwrap();
        for e in events {
            writeln!(file, "{}", serde_json::to_string(e).unwrap()).unwrap();
        }
    }

    fn card(bead: &str) -> Card {
        Card {
            message: B.into(),
            card_at: 2,
            bead: bead.into(),
            a: A.into(),
            b: B.into(),
        }
    }

    #[test]
    fn an_answer_given_for_room_members_names_them_on_the_task_and_to_the_concierge() {
        let t = Table::new();
        let card = card("p-x");
        let given = t.on(|d| d.answer_by(&t.project, card, Choice::PickA, "", "Ana and Ben"));
        assert_eq!(given.unwrap()[0].by, "Ana and Ben");
        let comment = format!(
            "comment p-x: Reading: Make the export a CSV. Agreed by Ana and Ben (Pick A), from msg-{A} and msg-{B}."
        );
        assert_eq!(t.done(), [comment, "ticket".into(), OFF.into()]);
        assert!(
            t.told()[0].starts_with("Ana and Ben picked the ask in msg-"),
            "{:?}",
            t.told()
        );
    }

    #[test]
    fn the_proposal_is_the_concierges_marked_word_without_yokes_markers() {
        let word = |id: &str, at: u64, text: &str| Event::Reply {
            id: id.into(),
            at,
            file: "f".into(),
            seq: None,
            is_final: true,
            text: text.into(),
            from: None,
        };
        let card = card("p-x");
        let marker = format!("<!-- yoke:one-reading bead=task-x a=msg-{A} b=msg-{B} -->");
        let text = format!(
            "{marker}\nOne export: the CSV.\n\n\n\nWith a PDF <!-- yoke:mention ana --> on top.\n<!-- note -->\n<!-- yoke:ticket\nsubject: x"
        );
        let found = proposal_of(&[word(B, 2, &text)], &card);
        assert_eq!(
            found.as_deref(),
            Some("One export: the CSV.\n\nWith a PDF  on top.\n<!-- note -->")
        );
        // By id too, and from a post.
        let posted = Event::Posted {
            id: B.into(),
            at: 2,
            file: "f".into(),
            text: format!("<!-- yoke:one-reading bead=p-x a=msg-{A} b=msg-{B} -->\nKeep both."),
            by_concierge: true,
            answers: None,
        };
        assert_eq!(proposal_of(&[posted], &card).as_deref(), Some("Keep both."));
        for (id, at, text) in [
            (B, 3, text.clone()),
            (A, 2, text.clone()),
            (B, 2, text.replace(&format!("b=msg-{B}"), "b=msg-C")),
            (B, 2, text.replace("task-x", "task-y")),
            (B, 2, text.replace(&marker, "")),
            (B, 2, marker.clone()),
        ] {
            let found = proposal_of(&[word(id, at, &text)], &card);
            assert_eq!(found, None, "{id} {at} {text}");
        }
        let progress = Event::Reply {
            id: B.into(),
            at: 2,
            file: "f".into(),
            seq: Some(1),
            is_final: false,
            text: text.clone(),
            from: None,
        };
        assert_eq!(proposal_of(&[progress], &card), None, "only a final word");
    }

    const OFF: &str = "update p-x --remove-label one-reading";
    const ON: &str = "update p-x --add-label one-reading";

    #[test]
    fn each_choice_comments_then_tells_the_concierge_then_lets_the_task_go() {
        let from = format!("from msg-{A} and msg-{B}.");
        for (choice, comment, told) in [
            (
                Choice::Agree,
                format!("Reading: CSV, with a PDF cover. Agreed by Pat (Agree), {from}"),
                "Pat agreed the reading you proposed for task-x".to_string(),
            ),
            (
                Choice::PickA,
                format!("Reading: Make the export a CSV. Agreed by Pat (Pick A), {from}"),
                format!("picked the ask in msg-{A} as the reading for task-x, over msg-{B}."),
            ),
            (
                Choice::PickB,
                format!("Reading: A PDF summary, please. Agreed by Pat (Pick B), {from}"),
                format!("tell the asker of msg-{A} that their ask wasn't taken"),
            ),
            (
                Choice::KeepBoth,
                format!("Readings kept apart: msg-{A} and msg-{B} are different work."),
                "Ticket both asks as separate work".to_string(),
            ),
        ] {
            let t = Table::new();
            let views = t.answer(choice).unwrap();
            assert_eq!(
                t.done(),
                [
                    format!("comment p-x: {comment}"),
                    "ticket".into(),
                    OFF.into()
                ]
            );
            let said = t.told();
            assert!(said.len() == 1 && said[0].contains(&told), "{said:?}");
            assert!(
                !said[0].contains("CSV") && !said[0].contains("Ana"),
                "nothing an invited person wrote: {said:?}"
            );
            assert_eq!((views.len(), views[0].waits), (1, None));
            let logged = &load(t.rig.bridge.store().dir()).unwrap()[0];
            assert_eq!((logged.by.as_str(), logged.choice), ("Pat", choice));
            assert_eq!(
                (&logged.card, &logged.held[..]),
                (&card("p-x"), &["p-x".to_string()][..])
            );

            let views = t.undo(&views[0].id);
            assert_eq!(
                t.done()[3..],
                [
                    ON.to_string(),
                    format!("comment p-x: {}", withdrawn(choice, "Pat")),
                    "ticket".into()
                ]
            );
            assert!(t.told()[1].contains("Hold the work"));
            assert_eq!((views[0].undone.is_some(), views[0].waits), (true, None));
            // The card can be answered again.
            assert_eq!(t.answer(Choice::KeepBoth).unwrap().len(), 2);
        }
    }

    #[test]
    fn under_stop_agents_are_told_only_after_resume_even_when_yoke_quit_between() {
        let t = Table::new();
        t.stopped.store(true, Ordering::SeqCst);
        let views = t.answer(Choice::PickA).unwrap();
        assert_eq!(views[0].waits, Some(Waits::Notice));
        assert!(
            std::fs::read_to_string(t.rig.bridge.store().dir().join(LOG))
                .unwrap()
                .contains(r#""notice":"pending""#)
        );
        t.on(|d| d.settle(None)).unwrap();
        assert_eq!(t.done().len(), 1, "only the comment: {:?}", t.done());

        // All that is kept is the log: a new Yoke goes on from it.
        let stop = Arc::new(Stop::load(&t.rig.dir.path().join("stop")));
        stop.stop("key");
        let (tx, rx) = std::sync::mpsc::channel();
        let tx = Mutex::new(tx);
        let dir = t.rig.bridge.store().dir().to_path_buf();
        let Table { rig, project, .. } = t;
        let Rig { dir: home, bridge } = rig;
        start(
            Arc::new(bridge),
            Arc::new(Threads::new(&dir)),
            &stop,
            Arc::new(move || {
                let _ = tx.lock().unwrap().send(());
            }),
        );
        stop.resume(&[]).unwrap();
        rx.recv_timeout(std::time::Duration::from_secs(30)).unwrap();
        let calls = std::fs::read_to_string(home.path().join("kitchen.log")).unwrap();
        let (told, off) = (calls.find("ticket\0"), calls.find("--remove-label\0"));
        assert!(told.is_some() && told < off, "told first: {told:?} {off:?}");
        assert_eq!(list(&dir, &project.id).unwrap()[0].waits, None);
    }

    #[test]
    fn under_stop_a_moved_projects_answer_waits_for_resume_without_reaching_its_server() {
        let t = Table::new();
        std::fs::write(
            t.rig.dir.path().join("project/.beads/config.yaml"),
            format!("{}\n", crate::project_tasks::LOCK),
        )
        .unwrap();
        t.stopped.store(true, Ordering::SeqCst);
        let views = t.answer(Choice::PickA).unwrap();
        assert_eq!(views[0].waits, Some(Waits::Comment));
        assert!(t.done().is_empty(), "{:?}", t.done());
        assert!(t.told().is_empty());
        // The step says it waits for Resume, rather than failing into the app log.
        let mut answer = load(t.rig.bridge.store().dir()).unwrap().remove(0);
        let step = t.on(|d| d.step(&t.project, &mut answer, false));
        assert!(matches!(step, Ok(false)), "{step:?}");
    }

    #[test]
    fn an_answer_taken_back_before_resume_tells_agents_nothing() {
        let t = Table::new();
        t.stopped.store(true, Ordering::SeqCst);
        let id = t.answer(Choice::Agree).unwrap()[0].id.clone();
        assert_eq!(t.undo(&id)[0].waits, None);
        t.stopped.store(false, Ordering::SeqCst);
        t.on(|d| d.settle(None)).unwrap();
        assert!(t.told().is_empty());
        assert!(
            t.done().iter().all(|c| c.starts_with("comment ")),
            "{:?}",
            t.done()
        );
    }

    #[test]
    fn a_message_that_fails_keeps_the_hold_until_it_is_tried_again() {
        let t = Table::new();
        let fails = t.rig.dir.path().join("ticket-fails");
        std::fs::write(&fails, "no running kitchen").unwrap();
        let views = t.answer(Choice::Agree).unwrap();
        assert_eq!(views[0].waits, Some(Waits::Notice));
        assert!(!t.done().contains(&OFF.to_string()));
        std::fs::remove_file(&fails).unwrap();
        t.on(|d| d.settle(Some(&t.project.id))).unwrap();
        let done = t.done();
        assert_eq!(done.last().unwrap(), OFF);
        assert_eq!(done.iter().filter(|c| c.starts_with("comment")).count(), 1);
    }

    /// Yoke quit while sending: the Concierge may or may not have the message.
    #[test]
    fn a_quit_while_telling_tells_again_and_an_undo_then_says_to_hold() {
        for undone in [false, true] {
            let t = Table::new();
            t.answer(Choice::Agree).unwrap();
            let dir = t.rig.bridge.store().dir();
            let mut answer = load(dir).unwrap().remove(0);
            (answer.notice, answer.released) = (Notice::Sending, false);
            save(dir, &answer).unwrap();
            if undone {
                assert_eq!(t.undo(&answer.id)[0].waits, None);
                assert!(t.told()[1].contains("Hold the work"));
                assert_eq!(t.done()[3], ON);
            } else {
                t.on(|d| d.settle(None)).unwrap();
                assert_eq!(t.told()[0], t.told()[1]);
                assert_eq!(t.done()[3..], ["ticket".to_string(), OFF.into()]);
            }
        }
    }

    #[test]
    fn a_comment_saved_before_a_quit_is_not_written_twice() {
        let t = Table::new();
        t.answer(Choice::Agree).unwrap();
        let dir = t.rig.bridge.store().dir();
        let mut answer = load(dir).unwrap().remove(0);
        (answer.commented, answer.notice, answer.released) = (false, Notice::Pending, false);
        save(dir, &answer).unwrap();
        let comments = serde_json::json!([{"id": 1, "author": "Pat", "text": answer.comment}]);
        std::fs::write(
            t.rig.dir.path().join("comments-p-x.json"),
            comments.to_string(),
        )
        .unwrap();
        t.on(|d| d.settle(None)).unwrap();
        assert_eq!(t.done()[3..], ["ticket".to_string(), OFF.into()]);
    }

    #[test]
    fn an_epics_answer_lets_go_its_labelled_tasks_but_not_one_with_its_own_card() {
        let t = Table::new();
        t.beads(
            r#"[{"id":"p-e","issue_type":"epic","status":"open","labels":["one-reading"]},
            {"id":"p-e.1","issue_type":"task","status":"open","parent":"p-e","labels":["one-reading"]},
            {"id":"p-e.2","issue_type":"task","status":"open","parent":"p-e","labels":["one-reading"]},
            {"id":"p-e.3","issue_type":"task","status":"open","parent":"p-e"},
            {"id":"p-y","issue_type":"task","status":"open","labels":["one-reading"]}]"#,
        );
        post(
            &t.rig,
            &t.project,
            &[Event::Posted {
                id: "01C".into(),
                at: 3,
                file: "c.md".into(),
                text: format!("<!-- yoke:one-reading bead=task-e.2 a=msg-{A} b=msg-{B} -->\nTwo."),
                by_concierge: false,
                answers: None,
            }],
        );
        t.on(|d| d.answer(&t.project, card("p-e"), Choice::PickB, ""))
            .unwrap();
        assert_eq!(
            t.done().last().unwrap(),
            "update p-e p-e.1 --remove-label one-reading"
        );
    }

    #[test]
    fn an_answer_is_refused_when_given_already_or_when_there_is_nothing_to_record() {
        let t = Table::new();
        let refused = |r: Result<Vec<View>>| matches!(r, Err(BridgeError::Refused(_)));
        let missing = Card {
            a: "01NOPE".into(),
            ..card("p-x")
        };
        assert!(refused(t.on(|d| d.answer(
            &t.project,
            missing,
            Choice::PickA,
            ""
        ))));
        assert!(refused(t.on(|d| d.answer(
            &t.project,
            card("p-x"),
            Choice::Agree,
            " "
        ))));
        t.answer(Choice::PickA).unwrap();
        assert!(refused(t.answer(Choice::PickB)));
        // The Concierge flagged the same two asks again after that answer.
        let again = Card {
            card_at: crate::chat::now_ms() + 1_000,
            ..card("p-x")
        };
        t.on(|d| d.answer(&t.project, again, Choice::PickB, ""))
            .unwrap();
        let t = Table::new();
        t.beads(r#"[{"id":"p-x","issue_type":"task","status":"closed"}]"#);
        assert!(refused(t.answer(Choice::PickA)));
        assert!(t.done().is_empty() && t.told().is_empty());
    }
}
