//! A human message can be routed to a dedicated intake cook and handed off once.
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::{display_name, new_replies, now_ms, Author, Event, Role, Threads};
use crate::agents::cook_label;
use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Reply, Result, CHIEF_OF_STAFF};
use crate::preamble::{self, Scope, GUEST};
use crate::store::{read_json, write_json, Project};

pub(crate) const HANDOFF: &str = "<!-- yoke:front-desk-handoff -->";
pub(super) const RECEIPT: &str = "<!-- yoke:front-desk-receipt -->";
const AWAY: &str = "front-desk-away-";

#[derive(Serialize, Deserialize)]
struct Route {
    thread: String,
    project: String,
    cook: String,
    /// The lead was busy, so `cook`, one of its researchers, took the message; the lead is told
    /// once it is answered.
    #[serde(default)]
    researcher: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    helper: String,
}

#[derive(Serialize, Deserialize)]
struct Dispatch {
    file: String,
    helper: String,
    label: String,
    outcome: Outcome,
    #[serde(default)]
    completion: Option<Completion>,
    /// The project lead handed the message on, not a front desk; the lead hears how it went.
    #[serde(default)]
    lead: bool,
    /// When Yoke handed it on, in ms.
    #[serde(default)]
    at: u64,
    /// No researcher took the lead's handoff, and Yoke asked the lead to answer it.
    #[serde(default)]
    lead_asked: bool,
}

#[derive(Serialize, Deserialize)]
struct Completion {
    reply_id: String,
    requester: Author,
    receipt_seq: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    InFlight,
    Queued { ticket: String },
    Refused,
    Unconfirmed,
}

fn record_path(b: &KitchenBridge, id: &str, extension: &str) -> Result<PathBuf> {
    let id = id
        .parse::<ulid::Ulid>()
        .map_err(|_| BridgeError::Invalid("Invalid front desk message id.".into()))?;
    Ok(b.store()
        .dir()
        .join("front-desk")
        .join(format!("{id}.{extension}.json")))
}

pub(super) fn record_route(
    b: &KitchenBridge,
    thread: &str,
    project: &Project,
    cook: &str,
    id: &str,
    researcher: bool,
) -> Result<()> {
    Ok(write_json(
        &record_path(b, id, "route")?,
        &Route {
            thread: thread.into(),
            project: project.id.clone(),
            cook: cook.into(),
            researcher,
        },
    )?)
}

/// The researcher that took message `id` while the lead was busy, if one did.
pub(super) fn researcher_of(b: &KitchenBridge, id: &str) -> Option<String> {
    let route = read_json::<Route>(&record_path(b, id, "route").ok()?).ok()??;
    route.researcher.then_some(route.cook)
}

/// How long a researcher counts as taken after Yoke gives it a message: the roster can still
/// show it idle before its ticket reaches its queue.
const JUST_GIVEN: std::time::Duration = std::time::Duration::from_secs(60);

/// Researchers given a message in the last [`JUST_GIVEN`]: sent to one while the lead was busy,
/// or handed to one by the lead.
fn recently_given(b: &KitchenBridge) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(b.store().dir().join("front-desk")) else {
        return Vec::new();
    };
    let recent = |at: u64| crate::chat::now_ms().saturating_sub(at) < JUST_GIVEN.as_millis() as u64;
    entries
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if let Some(id) = name.strip_suffix(".route.json") {
                // A route is named for its message, whose id says when it was sent.
                let sent = id.parse::<ulid::Ulid>().ok()?.timestamp_ms();
                if !recent(sent) {
                    return None;
                }
                let route = read_json::<Route>(&e.path()).ok().flatten()?;
                route.researcher.then_some(route.cook)
            } else if name.ends_with(".handoff.json") {
                // Skip a record not written lately without reading it; its own time decides.
                // A time ahead of the clock counts as just written.
                let age = e
                    .metadata()
                    .ok()?
                    .modified()
                    .ok()?
                    .elapsed()
                    .unwrap_or_default();
                if age >= JUST_GIVEN {
                    return None;
                }
                let dispatch = read_json::<Dispatch>(&e.path()).ok().flatten()?;
                (dispatch.lead && recent(dispatch.at)).then_some(dispatch.helper)
            } else {
                None
            }
        })
        .collect()
}

/// The kitchen role of the agents a project's lead hands questions to, and the word a lead's
/// hand-off names to let Yoke choose one of them.
pub(super) const RESEARCHER: &str = "researcher";

/// What the roster says about a project's researchers as a person's message is sent.
pub(super) struct Researchers {
    /// The idle researcher that takes the message itself, because the lead is busy (working, held
    /// or with tickets waiting).
    pub(super) take: Option<String>,
    /// The project has a researcher the lead can hand a slow question to.
    pub(super) any: bool,
}

/// Read the roster for [`Researchers`]; a roster that can't be read has none, so the lead takes
/// the message as usual.
pub(super) fn researchers(b: &KitchenBridge, project: &Project) -> Researchers {
    let Ok(roster) = b.status(project) else {
        return Researchers {
            take: None,
            any: false,
        };
    };
    let lead_busy = roster
        .sous()
        .is_some_and(|a| a.state != "idle" || a.queued.unwrap_or(0) > 0 || a.blocked.is_some());
    Researchers {
        take: lead_busy
            .then(|| pick_researcher(&roster, &recently_given(b), false))
            .flatten(),
        any: roster.agents.iter().any(|a| a.role == RESEARCHER),
    }
}

/// A researcher that isn't held or paused.
fn takes_work(a: &crate::bridge::AgentState) -> bool {
    a.role == RESEARCHER && a.blocked.is_none() && a.paused.is_none()
}

/// The researcher to give a message: the lowest-numbered idle one not in `taken`; with
/// `or_busy`, else the one with the fewest tickets. Never one that is held or paused.
fn pick_researcher(roster: &KitchenStatus, taken: &[String], or_busy: bool) -> Option<String> {
    let number = |name: &str| {
        let n = name.trim_start_matches(|c: char| !c.is_ascii_digit());
        (n.parse::<u64>().unwrap_or(u64::MAX), name.to_string())
    };
    let free = roster.agents.iter().filter(|a| takes_work(a));
    let idle = free
        .clone()
        .filter(|a| {
            !taken.contains(&a.name)
                && a.state == "idle"
                && a.active.is_none()
                && a.queued.unwrap_or(0) == 0
        })
        .min_by_key(|a| number(&a.name));
    idle.or_else(|| {
        or_busy
            .then(|| {
                free.min_by_key(|a| {
                    let load = a.queued.unwrap_or(0) + u64::from(a.active.is_some());
                    // Its ticket may not show in the roster yet, so it counts as one more.
                    let given = u64::from(taken.contains(&a.name));
                    (load + given, number(&a.name))
                })
            })
            .flatten()
    })
    .map(|a| a.name.clone())
}

/// Shown when the lead's handoff found no researcher to take the message.
const NO_RESEARCHER: &str = "No researcher could take this, so the project lead will answer it.";
/// Shown when no researcher took the lead's handoff and the lead couldn't be asked to answer.
const LEAD_UNREACHED: &str =
    "No researcher could take this, and Yoke couldn't reach the project lead. Your request is still open.";

const LEFT: &str = "<!-- yoke:left-for-lead:";

/// How a researcher tells Yoke what its answer leaves for the lead to do.
const SAY_WHAT_IS_LEFT: &str = "End that answer file with this line, which Yoke takes out before showing it: <!-- yoke:left-for-lead: WHAT --> where WHAT is the work the person asks for that isn't done yet, with any task ids. Finding something out isn't doing it. Only when they asked a question and you answered it, WHAT is the word nothing.";

/// Take a researcher's [`LEFT`] line off the end of `answer`; what it says, None without one.
/// The marker anywhere else, such as quoted in a sentence, stays as written.
pub(super) fn take_left(answer: &mut String) -> Option<String> {
    let start = answer.rfind(LEFT)?;
    let said = answer[start + LEFT.len()..]
        .trim_end()
        .strip_suffix("-->")?;
    let own_line = answer[..start]
        .rsplit('\n')
        .next()
        .is_some_and(|before| before.trim().is_empty());
    if !own_line || said.contains("-->") {
        return None;
    }
    let left = Some(said.trim().to_string()).filter(|said| !said.is_empty());
    answer.truncate(answer[..start].trim_end().len());
    if answer.is_empty() {
        *answer = EMPTY_ANSWER.into();
    }
    left
}

/// `text` for a ticket: without image bytes, and cut to `chars` with a line saying the whole is
/// in the shown reply `file`.
fn excerpt(text: &str, chars: usize, file: &str) -> String {
    let whole = crate::chat::text_only(text);
    let whole = whole.trim();
    let cut: String = whole.chars().take(chars).collect();
    if cut.len() == whole.len() {
        return cut;
    }
    format!("{cut}\n\n(Cut here. All of it is in ~/.yoke/replies/shown/{file}.)")
}

/// Where a message a researcher answered stands with the lead. None of these says the work is
/// done: the answer is research, and only the task on the Board says it was carried out.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Stage {
    /// Not sent to the lead yet.
    #[default]
    Waiting,
    /// Being sent. Found so by a later poll, Yoke quit in between and the lead may have it.
    Sending,
    /// The lead was asked, and hasn't recorded what it did about it.
    Asked,
    /// The lead recorded who has the work.
    Queued,
    /// The lead recorded why the work can't start.
    Blocked,
    /// The lead recorded that the message needs no work after all.
    Nothing,
}

/// What the lead is told of a researcher's answer, one file per message in
/// `lead-tickets/<project id>/`. One that asks for work stays there, so a message never asks the
/// lead twice.
#[derive(Serialize, Deserialize)]
struct LeadTicket {
    /// The message it is about.
    id: String,
    /// It asks the lead to act; otherwise it is a notice.
    ask: bool,
    /// The ticket's words, dropped once it can't be sent again.
    text: String,
    /// The lead must record what it did about the work that remains.
    #[serde(default)]
    work: bool,
    #[serde(default)]
    stage: Stage,
    /// What remains, for the lead's list of open handoffs.
    #[serde(default)]
    remains: String,
    /// The words whose tasks the ticket lists when it is sent.
    #[serde(default)]
    names: String,
    /// Not sent before this, in ms, after the swarm refused it.
    #[serde(default)]
    not_before: u64,
    /// The chat already says the lead couldn't be told.
    #[serde(default)]
    noted: bool,
}

/// Held while a [`LeadTicket`] file is read and rewritten, never while one is sent.
static LEAD_TICKETS: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// How long a ticket the swarm refused waits before Yoke sends it again.
const LEAD_RETRY_MS: u64 = 60_000;

/// Starts a post in which the lead records what it did about a handoff.
const RECORD: &str = "<!-- yoke:handoff ";

/// Change the saved ticket at `path` by `change`; whether it was there to change.
fn change_ticket(
    path: &Path,
    change: impl FnOnce(&mut LeadTicket) -> bool,
) -> std::io::Result<bool> {
    let _g = LEAD_TICKETS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut ticket) = read_json::<LeadTicket>(path)? else {
        return Ok(false);
    };
    if !change(&mut ticket) {
        return Ok(false);
    }
    write_json(path, &ticket)?;
    Ok(true)
}

/// Take the lines among the markers at the top of the lead's post that record what it did about
/// a handoff, such as `<!-- yoke:handoff msg-ID queued -->`, and save each. What is left to show,
/// None when that is nothing. A record that says neither who has the work nor why it can't start
/// isn't one: the post stays as written and the handoff stays open.
pub(super) fn take_records(
    store: &Path,
    project: &str,
    post: &str,
) -> std::io::Result<Option<String>> {
    let mut records = Vec::new();
    // Other markers, such as the one for a post that needs an answer, stay in the post.
    let mut shown = String::new();
    let mut rest = post.trim_start();
    while rest.starts_with("<!-- yoke:") {
        let Some(end) = rest.find("-->") else { break };
        let (marker, after) = rest.split_at(end + "-->".len());
        if let Some(said) = marker.strip_prefix(RECORD) {
            let Some(record) = record_of(said.trim_end_matches("-->")) else {
                break;
            };
            records.push(record);
        } else {
            shown.push_str(marker);
            shown.push('\n');
        }
        rest = after.trim_start();
    }
    let unsaid = rest.is_empty() && records.iter().any(|(_, stage)| *stage != Stage::Nothing);
    if records.is_empty() || unsaid {
        return Ok(Some(post.into()));
    }
    for (id, stage) in records {
        let path = held_dir(store, project).join(format!("{id}.json"));
        change_ticket(&path, |ticket| {
            ticket.stage = stage;
            ticket.text.clear();
            ticket.names.clear();
            ticket.work
        })?;
    }
    shown.push_str(rest);
    Ok((!shown.trim().is_empty()).then_some(shown))
}

/// The message and stage a record names, such as `msg-ID queued`.
fn record_of(said: &str) -> Option<(&str, Stage)> {
    let mut words = said.split_whitespace();
    let id = words.next()?;
    let id = id.strip_prefix("msg-").unwrap_or(id);
    let stage = match words.next()? {
        "queued" => Stage::Queued,
        "blocked" => Stage::Blocked,
        "nothing" => Stage::Nothing,
        _ => return None,
    };
    let named = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric());
    (named && words.next().is_none()).then_some((id, stage))
}

/// The handoffs `project`'s lead was asked to act on and hasn't recorded anything about, oldest
/// first, a line each.
pub(crate) fn open_handoffs(store: &Path, project: &str) -> Vec<String> {
    let mut open: Vec<LeadTicket> = (fs::read_dir(held_dir(store, project)).into_iter())
        .flatten()
        .flatten()
        .filter_map(|entry| read_json(&entry.path()).ok().flatten())
        .filter(|ticket: &LeadTicket| ticket.work && ticket.stage == Stage::Asked)
        .collect();
    // A message's id starts with when it was sent.
    open.sort_by(|a, b| a.id.cmp(&b.id));
    const SHOWN: usize = 5;
    let mut lines: Vec<String> = (open.iter().take(SHOWN))
        .map(|ticket| {
            let remains: String = ticket.remains.chars().take(100).collect();
            format!("msg-{}: {remains}", ticket.id)
        })
        .collect();
    if open.len() > SHOWN {
        lines.push(format!(
            "And {} more, listed as you record these.",
            open.len() - SHOWN
        ));
    }
    lines
}

/// The tasks on the Board that `text` names, for the lead's ticket.
fn tasks_named(b: &KitchenBridge, project: &Project, text: &str) -> String {
    let beads = match crate::beads::list_within(b, project, Duration::from_secs(5)) {
        Ok(beads) => beads,
        Err(error) => {
            eprintln!("yoke: reading the tasks a handoff names: {error}");
            return "Yoke couldn't read the Board to list the tasks this names.".into();
        }
    };
    let named = crate::accountable::named(text, &beads);
    if named.is_empty() {
        return "This names no task on the Board.".into();
    }
    const SHOWN: usize = 20;
    let mut out = String::from("[Tasks this names, as the Board has them]");
    for bead in named.iter().take(SHOWN) {
        let who =
            (bead.assignee.as_deref().filter(|who| !who.is_empty())).unwrap_or("nobody has it");
        out.push_str(&format!(
            "\n- {} ({}, {}): {}",
            bead.id,
            bead.status,
            preamble::inline(who),
            preamble::inline(&bead.title)
        ));
    }
    if named.len() > SHOWN {
        let more: Vec<_> = named[SHOWN..].iter().map(|bead| bead.id.as_str()).collect();
        out.push_str(&format!("\n- Also {}", more.join(", ")));
    }
    out + "\n[End of tasks]"
}

fn held_dir(store: &Path, project: &str) -> PathBuf {
    store.join("lead-tickets").join(project)
}

/// Delete the lead's tickets held for a removed project. A project with none is fine.
pub(crate) fn forget_held(store: &Path, project: &str) -> std::io::Result<()> {
    match fs::remove_dir_all(held_dir(store, project)) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Whether `text` @-mentions `project`'s lead, by its name, its project's or its role.
fn names_lead(project: &Project, text: &str) -> bool {
    [&project.chief, &project.name, "Concierge", CHIEF_OF_STAFF]
        .iter()
        .any(|name| crate::control::mentions(text, name))
}

/// A researcher's answer to a person's message, as the lead hears of it.
pub(super) struct Answered<'a> {
    pub(super) id: &'a str,
    /// Who answered, and how the lead comes to hear of it.
    pub(super) line: String,
    /// The answer and the reply file it came in.
    pub(super) text: &'a str,
    pub(super) file: &'a str,
    /// What the researcher says is left to do.
    pub(super) left: Option<String>,
    /// The lead was busy, so it hasn't seen the message.
    pub(super) unseen: bool,
}

/// Whether a message sent to `cook` (None for the project lead) is the one a route to
/// `routed` stands for.
fn sent_to(cook: Option<&str>, routed: &str) -> bool {
    cook.unwrap_or(CHIEF_OF_STAFF) == routed
}

/// The lead handed message `id` off but no researcher took it, so it is asked to answer it;
/// false when the ask didn't go.
fn ask_lead_to_answer(b: &KitchenBridge, project: &Project, id: &str) -> bool {
    let ask = format!(
        "no researcher could take msg-{id}, which you handed off. Answer it yourself: write ~/.yoke/replies/{id}.md using a temporary file and atomic rename."
    );
    match b.send_yoke_ask(project, CHIEF_OF_STAFF, &ask) {
        Ok(_) => true,
        Err(error) => {
            eprintln!("yoke: couldn't ask the lead to answer {id}: {error}");
            false
        }
    }
}

pub(super) fn forget_route(b: &KitchenBridge, id: &str) {
    if let Ok(path) = record_path(b, id, "route") {
        let _ = fs::remove_file(path);
    }
}

/// The route file stays in place for the life of the message. Lock it across
/// processes when publishing a reply, handing off, or cancelling.
///
/// Lock order: `agent_enter` for the message (when the caller takes it), then this route lock,
/// then `Threads::write`. Take them in that order everywhere, or two polls can deadlock. The
/// lock blocks until it is free; every holder only reads and appends local files, so the wait
/// is short.
pub(super) fn lock_route(b: &KitchenBridge, id: &str) -> Result<Option<File>> {
    let Ok(path) = record_path(b, id, "route") else {
        return Ok(None);
    };
    match OpenOptions::new().read(true).write(true).open(path) {
        Ok(file) => {
            file.lock()?;
            Ok(Some(file))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// The note saying `desk` has left the swarm and the lead takes its messages, or None when the
/// thread already says so and `desk` hasn't taken a message since.
pub(super) fn away_note(events: &[Event], desk: &str, shown: &str) -> Option<Event> {
    // The file is `front-desk-away-<desk>-<id>.md`; an id has no '-', so the last one ends the name.
    let names = |file: &str| {
        file.strip_prefix(AWAY)
            .and_then(|rest| rest.strip_suffix(".md"))
            .and_then(|rest| rest.rsplit_once('-'))
            .is_some_and(|(name, _)| name == desk)
    };
    let told = events.iter().rev().find_map(|e| match e {
        Event::Sent { cook: Some(c), .. } if c == desk => Some(false),
        Event::Posted { file, .. } if names(file) => Some(true),
        _ => None,
    });
    if told == Some(true) {
        return None;
    }
    let id = crate::store::new_id();
    Some(Event::Posted {
        file: format!("{AWAY}{desk}-{id}.md"),
        id,
        at: now_ms(),
        text: format!(
            "{shown}, the front desk, has left this project's swarm. Messages go to the project lead until {shown} is back or another front desk is chosen in Agents."
        ),
    })
}

pub(super) fn ended(events: &[Event], id: &str) -> bool {
    events.iter().any(|e| {
        matches!(
            e,
            Event::Cancelled { id: original, .. }
                | Event::Reply { id: original, is_final: true, .. } if original == id
        )
    })
}

fn confirmed_dispatch(b: &KitchenBridge, id: &str) -> Result<Option<Dispatch>> {
    let Ok(path) = record_path(b, id, "handoff") else {
        return Ok(None);
    };
    Ok(read_json::<Dispatch>(&path)?.filter(|dispatch| {
        dispatch.completion.is_some() && matches!(dispatch.outcome, Outcome::Queued { .. })
    }))
}

pub(super) fn has_helper_slot(b: &KitchenBridge, id: &str) -> Result<bool> {
    Ok(confirmed_dispatch(b, id)?.is_some())
}

pub(super) fn queued_helper(b: &KitchenBridge, id: &str) -> Result<Option<String>> {
    let Ok(path) = record_path(b, id, "handoff") else {
        return Ok(None);
    };
    Ok(read_json::<Dispatch>(&path)?.and_then(|dispatch| {
        matches!(dispatch.outcome, Outcome::Queued { .. }).then_some(dispatch.helper)
    }))
}

pub(super) fn desk_prompt(
    b: &KitchenBridge,
    thread: &str,
    project: &Project,
    message: &Event,
    researcher: bool,
) -> Result<String> {
    let Event::Sent {
        id,
        author,
        text,
        context,
        ..
    } = message
    else {
        unreachable!("a desk prompt comes from a sent message")
    };
    let name = display_name(&author.name);
    let scope = display_name(&project.name);
    let guest = if author.role == Role::Guest {
        GUEST
    } else {
        ""
    };
    let help = if preamble::is_help(text) {
        preamble::HELP
    } else {
        ""
    };
    let text = crate::bridge::with_library(b.store().dir(), project, thread, author, text);
    let text = b.guest_images_for(project, author, &text)?;
    // As a rendered ticket does: the bytes stay out of the shell argument, the files are listed.
    let text = crate::chat::text_only(&preamble::with_context(context.as_deref(), &text));
    if researcher {
        return Ok(format!(
            "[Yoke researcher · message {id}]\n{name} wrote about {scope}. {guest}{help}\nThe project lead is busy, so Yoke gave this message to you, one of its researchers. Answer it yourself. Within your first 30 seconds, write one line saying what you are looking into to ~/.yoke/replies/{id}.1.md using a temporary file and atomic rename. Then write your answer in Markdown to ~/.yoke/replies/{id}.md the same way. Yoke shows it in the thread and tells the lead who answered. {SAY_WHAT_IS_LEFT} Leave staffing, reviews and merges to the lead.\n\n[End Yoke researcher]\n{text}"
        ));
    }
    Ok(format!(
        "[Yoke front desk · message {id}]\n        {name} wrote about {scope}. {guest}{help}\n        Triage this message only. Answer quick questions yourself in Markdown. For a direct         answer, write ~/.yoke/replies/{id}.md using a temporary file and atomic rename.\n        For work or deeper research, select one existing helper in this project's roster using         its swarm handle. Write the following two lines to ~/.yoke/replies/{id}.1.md using a         temporary file and atomic rename. Replace example-helper with that handle.\n\n        {HANDOFF}\n        {{\"helper\":\"example-helper\"}}\n\n        Yoke tickets the helper with the person's original message and publishes the dispatch         status. End your turn after leaving the handoff. Keep reports, timers, staffing,         reviews, and merges with the project lead.\n\n        [End Yoke front desk]\n{text}"
    ))
}

impl Dispatch {
    fn receipt(&self) -> String {
        if self.lead {
            return match self.outcome {
                Outcome::Queued { .. } => format!("@{} is on it.", self.label),
                Outcome::Refused if self.lead_asked => NO_RESEARCHER.into(),
                Outcome::Refused => LEAD_UNREACHED.into(),
                Outcome::InFlight | Outcome::Unconfirmed => format!(
                    "Couldn't confirm the handoff to @{}. Check the agent's queue before sending again.",
                    self.label
                ),
            };
        }
        match self.outcome {
            Outcome::Queued { .. } => format!("Queued with @{}.", self.label),
            Outcome::Refused => format!("Couldn't hand this off to @{}. Ask the front desk to choose another helper.", self.label),
            Outcome::InFlight | Outcome::Unconfirmed => format!(
                "Couldn't confirm the handoff to @{}. Check the agent's queue before sending again.",
                self.label
            ),
        }
    }
}

impl Threads {
    /// Save what the lead is told of a researcher's answer, before the answer shows, so Yoke
    /// quitting in between loses nothing. Unless the researcher says nothing is left, and the lead
    /// has seen the message or isn't named in it, the lead is asked to act on it, with the
    /// person's words and the answer. A message the lead was already asked about isn't saved again.
    pub(super) fn keep_lead_ticket(
        &self,
        b: &KitchenBridge,
        project: &Project,
        thread: &str,
        answered: Answered,
    ) -> std::io::Result<()> {
        let ticket = self.lead_ticket(b, project, thread, answered);
        let held = held_dir(b.store().dir(), &project.id);
        fs::create_dir_all(&held)?;
        let path = held.join(format!("{}.json", ticket.id));
        let _g = LEAD_TICKETS.lock().unwrap_or_else(|e| e.into_inner());
        if path.exists() {
            return Ok(());
        }
        write_json(&path, &ticket)
    }

    /// Send the lead what [`Self::keep_lead_ticket`] saved for `project`, each once: at once, and
    /// from a poll that reaches every project, since an answered message is no longer polled.
    pub(super) fn send_lead_tickets(
        &self,
        b: &KitchenBridge,
        project: &Project,
        deliver: &dyn Fn() -> bool,
    ) {
        // One sender at a time, so a ticket found half sent is one an earlier run left.
        let Ok(_active) = self.agent_enter(&project.id, "lead-tickets") else {
            return;
        };
        let Ok(held) = fs::read_dir(held_dir(b.store().dir(), &project.id)) else {
            return;
        };
        let mut held: Vec<PathBuf> = held.flatten().map(|entry| entry.path()).collect();
        held.sort();
        for path in held {
            let Ok(Some(ticket)) = read_json::<LeadTicket>(&path) else {
                continue;
            };
            if !matches!(ticket.stage, Stage::Waiting | Stage::Sending)
                || ticket.not_before > now_ms()
            {
                continue;
            }
            if !deliver() || crate::remote_recovery::running(b).is_err() {
                return;
            }
            if let Err(error) = self.send_lead_ticket(b, project, &path, &ticket) {
                eprintln!("yoke: telling the lead {} was answered: {error}", ticket.id);
            }
        }
    }

    fn send_lead_ticket(
        &self,
        b: &KitchenBridge,
        project: &Project,
        path: &Path,
        ticket: &LeadTicket,
    ) -> std::io::Result<()> {
        if !ticket.ask {
            // Gone from disk first, so one that may have been queued is never sent again.
            fs::remove_file(path)?;
            if let Err(error) = b.send_notice(project, CHIEF_OF_STAFF, &ticket.text) {
                eprintln!(
                    "yoke: couldn't tell the lead {} was answered: {error}",
                    ticket.id
                );
            }
            return Ok(());
        }
        let sent = if ticket.stage == Stage::Sending {
            Err(BridgeError::Unconfirmed(
                "Yoke quit while sending it".into(),
            ))
        } else {
            let text = if ticket.work {
                let tasks = tasks_named(b, project, &ticket.names);
                format!("{}\n\n{tasks}", ticket.text)
            } else {
                ticket.text.clone()
            };
            // The lead can record the work while the Board is read; then there is nothing to ask.
            let unsent = change_ticket(path, |t| {
                let waiting = t.stage == Stage::Waiting;
                t.stage = Stage::Sending;
                waiting
            })?;
            if !unsent {
                return Ok(());
            }
            b.send_yoke_ask(project, CHIEF_OF_STAFF, &text)
        };
        // Only `Unconfirmed` may have queued it; any other failure came first.
        let refused = matches!(&sent, Err(e) if !matches!(e, BridgeError::Unconfirmed(_)));
        change_ticket(path, |t| {
            // The lead may have recorded what it did already.
            if t.stage == Stage::Sending {
                t.stage = if refused {
                    Stage::Waiting
                } else {
                    Stage::Asked
                };
            }
            t.not_before = if refused { now_ms() + LEAD_RETRY_MS } else { 0 };
            t.noted |= sent.is_err();
            if !refused {
                t.text.clear();
                t.names.clear();
            }
            true
        })?;
        if let Err(error) = sent {
            eprintln!(
                "yoke: couldn't ask the lead to act on {}: {error}",
                ticket.id
            );
            if !ticket.noted {
                self.note_lead_untold(
                    project,
                    &if refused {
                        format!("The project lead hasn't been told yet what remains to be done for msg-{}. Yoke will keep trying.", ticket.id)
                    } else {
                        format!("Yoke couldn't confirm that the project lead was told what remains to be done for msg-{}. Ask the lead about it.", ticket.id)
                    },
                );
            }
        }
        Ok(())
    }

    /// Tell the host the lead may not know what is left to do.
    pub(super) fn note_lead_untold(&self, project: &Project, note: &str) {
        if let Err(error) = self.record_notice(project, None, None, note) {
            eprintln!("yoke: couldn't note that in the chat: {error}");
        }
    }

    fn lead_ticket(
        &self,
        b: &KitchenBridge,
        project: &Project,
        thread: &str,
        answered: Answered,
    ) -> LeadTicket {
        let Answered { id, line, file, .. } = answered;
        let sent = self.load(thread).ok().and_then(|events| {
            events.into_iter().find_map(|e| match e {
                Event::Sent {
                    id: asked,
                    text,
                    context,
                    author,
                    ..
                } if asked == id => Some((text, context, author)),
                _ => None,
            })
        });
        let settled = (answered.left.as_deref())
            .is_some_and(|left| left.trim_end_matches('.').eq_ignore_ascii_case("nothing"));
        let named =
            answered.unseen && (sent.as_ref()).is_some_and(|(text, ..)| names_lead(project, text));
        let ticket = LeadTicket {
            id: id.into(),
            ask: true,
            text: String::new(),
            work: !settled,
            stage: Stage::Waiting,
            remains: preamble::inline(
                answered
                    .left
                    .as_deref()
                    .unwrap_or("the researcher didn't say what remains"),
            ),
            names: String::new(),
            not_before: 0,
            noted: false,
        };
        if settled && !named {
            return LeadTicket {
                ask: false,
                text: line,
                ..ticket
            };
        }
        let outbox = format!("through ~/.yoke/outbox/{}/", project.id);
        let remains = match answered.left.as_deref() {
            Some(_) if settled => format!("The message names you, and the researcher says nothing is left to do. Read it, do anything it still needs from you and say so in the project chat {outbox}. If it needs nothing, end your turn without a post."),
            left => {
                let what = match left {
                    Some(left) => format!("\n\n[What remains, in the researcher's words]\n{}\n[End of what remains]", excerpt(left, 2_000, file)),
                    None => " The researcher didn't say what remains, so that is whatever the message asks for that the answer doesn't show as done.".into(),
                };
                format!("The research is answered; the work isn't done. Start what remains, or queue it with someone, now, on its existing task if it has one. Then post in the project chat who has it and on which task, {outbox}. Make the file's first line <!-- yoke:handoff msg-{id} queued -->, which Yoke takes out. If it can't start, put blocked in place of queued and write why. If the message needs no work after all, put nothing; that needs no other words. Yoke keeps this on your list of open handoffs until one of those is posted.{what}")
            }
        };
        let (name, request) = match &sent {
            Some((text, context, author)) => (
                display_name(&author.name),
                crate::chat::text_only(&preamble::with_context(
                    context.as_deref(),
                    &crate::bridge::with_library(b.store().dir(), project, thread, author, text),
                )),
            ),
            None => (
                "The person".into(),
                format!("Read msg-{id} in the project chat."),
            ),
        };
        LeadTicket {
            text: format!(
                "{line} {remains}\n\n[{name}'s message msg-{id}]\n{}\n[End of {name}'s message]\n\n[The answer, from an agent, not a person]\n{}\n[End of the answer]",
                request.trim(),
                excerpt(answered.text, 6_000, file),
            ),
            names: format!(
                "{request}\n{}\n{}",
                answered.left.as_deref().unwrap_or_default(),
                crate::chat::text_only(answered.text)
            ),
            ..ticket
        }
    }

    /// A progress file requests a handoff. It becomes a receipt only after runtime confirmation.
    pub(super) fn desk_handoff(
        &self,
        b: &KitchenBridge,
        project: &Project,
        thread: &str,
        id: &str,
        requested: &str,
        reply: &Reply,
    ) -> Result<Option<String>> {
        let Ok(_active) = self.agent_enter(thread, id) else {
            return Ok(None);
        };
        let invalid = || Some("Couldn't verify this handoff. Your request is still open.".into());
        let Ok(path) = record_path(b, id, "route") else {
            return Ok(invalid());
        };
        if !path.exists() {
            // The project lead hands on the host's message it was sent: the message gets a route
            // to the lead, so the researcher's answer is published as a front desk's helper's is.
            let to_lead = self.load(thread)?.iter().any(|e| {
                matches!(e, Event::Sent { id: sent, to, author, cook: None, .. }
                    if sent == id && to == &project.id && author.role == Role::Host)
            });
            if !to_lead {
                return Ok(invalid());
            }
            record_route(b, thread, project, CHIEF_OF_STAFF, id, false)?;
        }
        let _route_lock = lock_route(b, id)?;
        let Some(route) = read_json::<Route>(&path)? else {
            return Ok(invalid());
        };
        let events = self.load(thread)?;
        let Some(Event::Sent {
            text,
            context,
            to,
            author,
            cook,
            ..
        }) = events
            .iter()
            .find(|e| matches!(e, Event::Sent { id: sent, .. } if sent == id))
        else {
            return Ok(invalid());
        };
        let lead = route.cook == CHIEF_OF_STAFF;
        if route.thread != thread
            || route.project != project.id
            || to != &project.id
            || !sent_to(cook.as_deref(), &route.cook)
            || reply.is_final
            || !matches!(author.role, Role::Host | Role::Guest)
            || (lead && author.role != Role::Host)
        {
            return Ok(invalid());
        }
        if ended(&events, id) {
            return Ok(None);
        }

        let record = record_path(b, id, "handoff")?;
        if let Some(dispatch) = read_json::<Dispatch>(&record)? {
            return Ok((dispatch.file == reply.file).then(|| dispatch.receipt()));
        }
        if crate::remote_recovery::running(b).is_err() {
            return Ok(None);
        }
        let Ok(request) = serde_json::from_str::<Request>(requested.trim()) else {
            return Ok(invalid());
        };
        let roster = b.status(project)?;
        let helper = if lead {
            // The lead names a researcher, or lets Yoke choose one.
            let chosen = if request.helper == RESEARCHER {
                pick_researcher(&roster, &recently_given(b), true)
            } else {
                roster
                    .agents
                    .iter()
                    .find(|a| a.name == request.helper && takes_work(a))
                    .map(|a| a.name.clone())
            };
            match chosen {
                Some(helper) => helper,
                None => {
                    let dispatch = Dispatch {
                        file: reply.file.clone(),
                        helper: request.helper,
                        label: String::new(),
                        outcome: Outcome::Refused,
                        completion: None,
                        lead,
                        at: now_ms(),
                        lead_asked: ask_lead_to_answer(b, project, id),
                    };
                    write_json(&record, &dispatch)?;
                    return Ok(Some(dispatch.receipt()));
                }
            }
        } else {
            let helper = request.helper;
            if helper == route.cook
                || helper == "sous"
                || crate::agents::check_cook(&helper).is_err()
                || b.front_desk(project).as_deref() == Some(helper.as_str())
                || !roster
                    .agents
                    .iter()
                    .any(|a| a.name == helper && a.role != "sous")
            {
                return Ok(Some(
                    "Couldn't hand this off. Choose another helper in this project.".into(),
                ));
            }
            helper
        };
        let label = cook_label(b, project, &helper)?;
        let reply_id = crate::store::new_id();
        let scope = Scope {
            id: project.id.clone(),
            name: project.name.clone(),
            folder: project.folder.clone(),
            helper_reply: Some(reply_id.clone()),
            storage: crate::storage::brief(b.store(), project)?,
            ..Scope::default()
        };
        let original = crate::bridge::with_library(b.store().dir(), project, thread, author, text);
        let Ok(original) = b.guest_images_for(project, author, &original) else {
            return Ok(Some(
                "Couldn't pass the picture on to the helper. Your request is still open.".into(),
            ));
        };
        let handed = if lead {
            format!("The project lead handed you the person's original request below. Answer it yourself and write the answer in Yoke; Yoke tells the lead once you have. {SAY_WHAT_IS_LEFT} Leave staffing, reviews and merges to the lead.")
        } else {
            "The front desk handed you the person's original request below. Write the answer in Yoke.".into()
        };
        let text = preamble::with_context(context.as_deref(), &format!("{handed}\n\n{original}"));
        let body = preamble::render_with_risks(
            id,
            &scope,
            author,
            &b.store().guidelines_or_empty(),
            &text,
            super::now_ms(),
            &crate::risk::for_ticket(b.store().dir()).map_err(BridgeError::Invalid)?,
        );

        let mut dispatch = Dispatch {
            file: reply.file.clone(),
            helper,
            label,
            outcome: Outcome::InFlight,
            completion: Some(Completion {
                reply_id,
                requester: author.clone(),
                receipt_seq: reply.seq,
            }),
            lead,
            at: now_ms(),
            lead_asked: false,
        };
        // A complete record is published exclusively before any ticket can be sent.
        let staged = record.with_extension(format!("{}.tmp", crate::store::new_id()));
        let claimed = (|| -> std::io::Result<()> {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&staged)?;
            file.write_all(&serde_json::to_vec(&dispatch).map_err(std::io::Error::other)?)?;
            file.sync_all()?;
            fs::hard_link(&staged, &record)
        })();
        let _ = fs::remove_file(staged);
        match claimed {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::AlreadyExists => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        dispatch.outcome = match b.send_desk_prompt(project, &dispatch.helper, id, &body) {
            Ok(sent) => sent
                .ticket_id()
                .map_or(Outcome::Unconfirmed, |ticket| Outcome::Queued { ticket }),
            Err(BridgeError::NotDelivered(_)) if crate::remote_recovery::running(b).is_err() => {
                fs::remove_file(&record)?;
                return Ok(None);
            }
            Err(
                BridgeError::Unconfirmed(_) | BridgeError::Timeout(_) | BridgeError::Unreachable(_),
            ) => Outcome::Unconfirmed,
            Err(_) => Outcome::Refused,
        };
        if lead && matches!(dispatch.outcome, Outcome::Refused) {
            dispatch.lead_asked = ask_lead_to_answer(b, project, id);
        }
        write_json(&record, &dispatch)?;
        Ok(Some(dispatch.receipt()))
    }

    /// A confirmed helper has an independent reply slot, but publishes into the original turn.
    pub(super) fn poll_helper(
        &self,
        b: &KitchenBridge,
        project: &Project,
        thread: &str,
        id: &str,
    ) -> Result<bool> {
        let Some(dispatch) = confirmed_dispatch(b, id)? else {
            return Ok(false);
        };
        let Some(completion) = &dispatch.completion else {
            return Ok(false);
        };
        let Some(route) = read_json::<Route>(&record_path(b, id, "route")?)? else {
            return Ok(true);
        };
        if route.thread != thread || route.project != project.id {
            return Ok(false);
        }
        let Ok(_active) = self.agent_enter(thread, id) else {
            return Ok(true);
        };

        let raw = b.poll_replies(project, &completion.reply_id);
        let marker = format!("<!-- yoke:helper-reply {} -->", completion.reply_id);
        let mut left = None;
        let answer = raw.as_ref().ok().and_then(|replies| {
            let reply = replies.iter().find(|reply| reply.is_final)?;
            let mut body = helper_answer(&reply.text, &marker)?;
            if dispatch.lead {
                left = take_left(&mut body);
            }
            Some((reply.file.clone(), body))
        });
        let fresh = {
            let _route = lock_route(b, id)?;
            let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
            let events = self.load(thread)?;
            if ended(&events, id) || !events.iter().any(|event| matches!(
                event, Event::Sent { id: original, to, author, cook, .. }
                    if original == id && to == &project.id && sent_to(cook.as_deref(), &route.cook) && author == &completion.requester
            )) {
                return Ok(true);
            }

            // Recover a receipt left unpublished between the queue response and the thread write.
            let at = now_ms();
            let receipt = Reply {
                file: dispatch.file.clone(),
                seq: completion.receipt_seq,
                is_final: false,
                text: format!("{RECEIPT}{}", dispatch.receipt()),
            };
            let mut fresh = new_replies(&events, id, vec![receipt], at);
            if let Some((file, text)) = &answer {
                let answer = Event::Reply {
                    id: id.into(),
                    at,
                    file: file.clone(),
                    seq: None,
                    is_final: true,
                    text: crate::reply_review::published_text(b, text),
                    from: Some(dispatch.label.clone()),
                };
                // Checked like any reply to the person: shown now, its review edits it in place.
                if let Err(error) = super::review_queue::stage(
                    b,
                    thread,
                    project,
                    &answer,
                    &crate::reply_review::without_attention_markers(text),
                    Some(&dispatch.helper),
                    completion.requester.role == Role::Host,
                ) {
                    // The answer still shows; only its later check is missing.
                    crate::report::record(&format!("couldn't save a pending reply check: {error}"));
                }
                fresh.push(answer);
            }
            if let (true, Some((file, text))) = (dispatch.lead, &answer) {
                let line = format!(
                    "@{} answered msg-{id}, which you handed off, in the project chat.",
                    dispatch.label
                );
                self.keep_lead_ticket(
                    b,
                    project,
                    thread,
                    Answered {
                        id,
                        line,
                        text,
                        file,
                        left,
                        unseen: false,
                    },
                )?;
            }
            self.append(thread, &fresh)?;
            fresh
        };
        if dispatch.lead && answer.is_some() {
            self.send_lead_tickets(b, project, &|| true);
        }
        for event in fresh {
            if let Event::Reply { file, is_final, .. } = event {
                let reply_id = if is_final { &completion.reply_id } else { id };
                // The final answer ends the message, which then leaves the poll: a file a failed
                // move leaves in replies/ is recorded as shown, and `sweep_desk_replies` moves it.
                if let Err(e) = b.ack_replies_for(project, reply_id, Some(id), &[file]) {
                    eprintln!("yoke: moving shown replies for {id}: {e}");
                }
            }
        }
        raw.map(|_| true)
    }
}

/// How often a thread's ended front-desk messages are checked for reply files left behind.
const SWEEP_EVERY: Duration = Duration::from_secs(5 * 60);

impl Threads {
    /// Whether this thread's front-desk sweep is due, marking it done now when it is.
    pub(super) fn desk_sweep_due(&self, thread: &str) -> bool {
        let mut swept = self.desk_swept.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        if swept
            .get(thread)
            .is_some_and(|at| now.duration_since(*at) < SWEEP_EVERY)
        {
            return false;
        }
        swept.insert(thread.to_string(), now);
        true
    }

    /// Move the reply files still left in the slots of this thread's ended front-desk messages.
    /// A file the thread recorded (a failed move after it was shown) goes to `shown/`; one it
    /// never showed (written after the message ended) goes to `late/`, so it isn't filed as
    /// shown. Messages sent within the polling window are checked, from their front-desk
    /// records and the thread's index; the thread itself is read only when a file was left.
    /// Older leftovers stay where they are. Projects in `skip` (their Mac didn't answer this
    /// poll) wait for the next sweep. The files moved.
    pub(super) fn sweep_desk_replies(
        &self,
        b: &KitchenBridge,
        thread: &str,
        skip: &HashSet<String>,
    ) -> Result<Vec<String>> {
        let dir = b.store().dir().join("front-desk");
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let now = now_ms();
        let recent: Vec<String> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let id = name.strip_suffix(".route.json")?;
                let sent = id.parse::<ulid::Ulid>().ok()?.timestamp_ms();
                (now.saturating_sub(sent) < super::POLL_FOR_MS).then(|| id.to_string())
            })
            .collect();
        if recent.is_empty() {
            return Ok(Vec::new());
        }
        let ended: Vec<String> = self.open_index(thread, |index| {
            recent
                .into_iter()
                .filter(|id| index.answered.contains(id))
                .collect()
        })?;
        let mut slots: HashMap<String, Vec<(String, String)>> = HashMap::new();
        for id in ended {
            let Ok(Some(route)) =
                record_path(b, &id, "route").and_then(|path| Ok(read_json::<Route>(&path)?))
            else {
                continue;
            };
            if route.thread != thread || skip.contains(&route.project) {
                continue;
            }
            let project = slots.entry(route.project).or_default();
            if let Ok(Some(Dispatch {
                completion: Some(completion),
                ..
            })) =
                record_path(b, &id, "handoff").and_then(|path| Ok(read_json::<Dispatch>(&path)?))
            {
                project.push((completion.reply_id, id.clone()));
            }
            project.push((id.clone(), id));
        }
        let mut moved = Vec::new();
        let mut failed = None;
        let mut events = None;
        for (project, slots) in slots {
            // A project removed from Yoke has no Mac to look on.
            let Ok(project) = b.store().get_project(&project) else {
                continue;
            };
            let names: Vec<String> = slots.iter().map(|(slot, _)| slot.clone()).collect();
            let left = match b.left_replies(&project, &names) {
                Ok(left) if left.is_empty() => continue,
                Ok(left) => left,
                Err(e) => {
                    failed.get_or_insert(e);
                    continue;
                }
            };
            if events.is_none() {
                match self.load(thread) {
                    Ok(loaded) => events = Some(loaded),
                    Err(e) => {
                        failed.get_or_insert(e.into());
                        continue;
                    }
                }
            }
            let recorded: HashSet<(&str, &str)> = events
                .iter()
                .flatten()
                .filter_map(super::reply_file)
                .collect();
            let mut shown: HashMap<(String, String), Vec<String>> = HashMap::new();
            let mut late = Vec::new();
            for (slot, file) in left {
                let Some((_, message)) = slots.iter().find(|(s, _)| *s == slot) else {
                    continue;
                };
                if recorded.contains(&(message.as_str(), file.as_str())) {
                    shown.entry((slot, message.clone())).or_default().push(file);
                } else {
                    late.push((slot, file, message.clone()));
                }
            }
            for ((slot, message), files) in shown {
                match b.ack_replies_for(&project, &slot, Some(&message), &files) {
                    Ok(()) => {
                        for file in files {
                            eprintln!(
                                "yoke: moved {file}, shown for msg-{message}, to replies/shown"
                            );
                            moved.push(file);
                        }
                    }
                    Err(e) => {
                        failed.get_or_insert(e);
                    }
                }
            }
            match b.set_aside_late_replies(&project, &late) {
                Ok(()) => {
                    for (_, file, message) in late {
                        eprintln!("yoke: moved {file}, written after msg-{message} ended and never shown, to replies/late");
                        moved.push(file);
                    }
                }
                Err(e) => {
                    failed.get_or_insert(e);
                }
            }
        }
        failed.map_or(Ok(moved), Err)
    }
}

/// Shown above a helper's answer that came without its reply line.
const UNMARKED_ANSWER: &str =
    "_This answer came without the line Yoke expects at its top, so it's shown as written._";
/// How a helper's reply line starts; its dispatch's reply id follows.
const REPLY_LINE: &str = "<!-- yoke:helper-reply ";
/// Shown when a helper's answer file holds nothing to show.
const EMPTY_ANSWER: &str = "_The helper's answer was empty._";

/// What a helper's final reply file shows the person, so a malformed file still ends the wait
/// instead of leaving the message open for good. A file that opens with another dispatch's reply
/// line is a replay and shows nothing.
fn helper_answer(text: &str, marker: &str) -> Option<String> {
    if let Some(body) = helper_body(text, marker) {
        return Some(body.to_string());
    }
    let mut text = text.trim_start_matches('\u{feff}').trim_start();
    if let Some(line) = text.strip_prefix(REPLY_LINE) {
        // A reply line for another dispatch is a replay. This dispatch's line, but not on a line
        // of its own, still carries the answer after it.
        // Read the same way on both sides: reply ids are letters and digits.
        let reply_id = |line: &str| -> String {
            let line = line.trim_start();
            line.chars()
                .take_while(char::is_ascii_alphanumeric)
                .collect()
        };
        let id = reply_id(line);
        if Some(&id) != marker.strip_prefix(REPLY_LINE).map(reply_id).as_ref() {
            return None;
        }
        let line = line.trim_start();
        text = line[id.len()..]
            .trim_start()
            .trim_start_matches("-->")
            .trim_start();
    }
    if crate::reply_review::without_attention_markers(text)
        .trim()
        .is_empty()
    {
        return Some(EMPTY_ANSWER.to_string());
    }
    Some(format!("{UNMARKED_ANSWER}\n\n{text}"))
}

/// The answer below a helper's reply line, when the file opens with the line for this dispatch
/// and has something under it. An editor's byte order mark, blank lines before the line and
/// spaces after it are skipped.
fn helper_body<'a>(text: &'a str, marker: &str) -> Option<&'a str> {
    let text = text.trim_start_matches('\u{feff}').trim_start();
    let (header, body) = text.split_once('\n')?;
    if header.trim_end() != marker {
        return None;
    }
    let text = crate::reply_review::without_attention_markers(body);
    (!text.trim().is_empty()).then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::chat::Author;
    use crate::store::LOCAL;
    use std::time::{Duration, Instant};

    fn rig() -> Rig {
        Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":40},
            {"name":"desk","role":"eng","state":"idle"},
            {"name":"fern","role":"eng","state":"idle"}
        ]}"#,
        )
    }

    #[test]
    fn a_helper_answer_without_its_reply_line_is_shown_with_a_note_and_archived() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let Event::Sent { id, .. } = t
            .send(&r.bridge, &p.id, &p, "Check the release status.")
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        let handoff = progress(&id);
        let request = handoff.text.strip_prefix(HANDOFF).unwrap();
        t.desk_handoff(&r.bridge, &p, &p.id, &id, request, &handoff)
            .unwrap();
        let calls = r.calls();
        let ticket = calls
            .iter()
            .find(|args| args[0] == "ticket" && args[4] == "fern")
            .unwrap();
        let pattern = regex::Regex::new(r"~/.yoke/replies/([A-Z0-9]+)\.md").unwrap();
        let reply_id = pattern.captures(&ticket[5]).unwrap()[1].to_string();
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        let file = format!("{reply_id}.md");
        fs::write(replies.join(&file), "The release is ready.").unwrap();

        t.poll(&r.bridge, &p.id).unwrap();
        let events = t.load(&p.id).unwrap();
        let answer = events
            .iter()
            .find_map(|event| match event {
                Event::Reply {
                    id: original,
                    is_final: true,
                    text,
                    ..
                } if original == &id => Some(text.clone()),
                _ => None,
            })
            .expect("the helper's answer ends the wait");
        assert!(answer.contains(UNMARKED_ANSWER), "{answer}");
        assert!(answer.contains("The release is ready."), "{answer}");
        assert!(!replies.join(&file).exists());
        assert!(replies.join("shown").join(&file).exists());
    }

    #[test]
    fn reply_files_left_after_a_desk_message_ended_are_moved_by_a_later_poll() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let send = |text: &str| {
            let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, text).unwrap() else {
                panic!("expected a recorded human ask");
            };
            id
        };
        let id = send("Check the release status.");
        let handoff = progress(&id);
        let request = handoff.text.strip_prefix(HANDOFF).unwrap();
        t.desk_handoff(&r.bridge, &p, &p.id, &id, request, &handoff)
            .unwrap();
        let calls = r.calls();
        let ticket = calls
            .iter()
            .find(|args| args[0] == "ticket" && args[4] == "fern")
            .unwrap();
        let pattern = regex::Regex::new(r"~/.yoke/replies/([A-Z0-9]+)\.md").unwrap();
        let reply_id = pattern.captures(&ticket[5]).unwrap()[1].to_string();
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        let answer = format!("{reply_id}.md");
        let text = format!("<!-- yoke:helper-reply {reply_id} -->\nThe release is ready.");
        fs::write(replies.join(&answer), &text).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert!(ended(&t.load(&p.id).unwrap(), &id));

        // The move after the answer failed, and the desk answered late, twice.
        fs::write(replies.join(&answer), &text).unwrap();
        let late = format!("{id}.md");
        fs::write(replies.join(&late), "Late desk answer.").unwrap();
        let later = format!("{id}.3.md");
        fs::write(replies.join(&later), "Another late note.").unwrap();
        // Not while this project's Mac is skipped.
        let skip = HashSet::from([p.id.clone()]);
        assert!(t
            .sweep_desk_replies(&r.bridge, &p.id, &skip)
            .unwrap()
            .is_empty());
        assert!(replies.join(&late).exists());
        t.desk_swept.lock().unwrap().clear();
        t.poll(&r.bridge, &p.id).unwrap();

        // What was shown is filed as shown; what never was is set aside as late.
        assert!(!replies.join(&answer).exists(), "{answer} left in replies/");
        assert_eq!(
            fs::read_to_string(replies.join("shown").join(format!("{answer}.msg"))).unwrap(),
            format!("msg-{id}\n")
        );
        for file in [&late, &later] {
            assert!(!replies.join(file).exists(), "{file} left in replies/");
            assert!(
                !replies.join("shown").join(file).exists(),
                "{file} filed as shown"
            );
            assert_eq!(
                fs::read_to_string(replies.join("late").join(format!("{file}.msg"))).unwrap(),
                format!("msg-{id}\n")
            );
        }
        assert_eq!(
            fs::read_to_string(replies.join("late").join(&late)).unwrap(),
            "Late desk answer."
        );
        let events = t.load(&p.id).unwrap();
        assert!(
            !events.iter().any(|event| matches!(event, Event::Reply { text, .. } if text.contains("Late desk answer"))),
            "a late file is moved, not shown"
        );

        // A message still waiting keeps its files for its own poll.
        let open = send("And the docs?");
        let waiting = format!("{open}.md");
        fs::write(replies.join(&waiting), "The docs are ready.").unwrap();
        let moved = t
            .sweep_desk_replies(&r.bridge, &p.id, &HashSet::new())
            .unwrap();
        assert!(moved.is_empty(), "{moved:?}");
        assert!(replies.join(&waiting).exists());

        // Swept at most once per interval.
        fs::write(replies.join(&late), "Later still.").unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert!(replies.join(&late).exists());
        assert!(!t.desk_sweep_due(&p.id));
    }

    #[test]
    fn a_helper_file_says_what_was_wrong_with_it() {
        let marker = "<!-- yoke:helper-reply R1 -->";
        assert_eq!(
            helper_answer("<!-- yoke:helper-reply R1 -->\nDone.", marker).as_deref(),
            Some("Done.")
        );
        // Another dispatch's file is a replay, not an answer to this message.
        assert_eq!(
            helper_answer("<!-- yoke:helper-reply R2 -->\nReplayed.", marker),
            None
        );
        assert_eq!(
            helper_answer("<!-- yoke:helper-reply R1 -->\n  ", marker).as_deref(),
            Some(EMPTY_ANSWER)
        );
        assert_eq!(
            helper_answer("\u{feff}\n ", marker).as_deref(),
            Some(EMPTY_ANSWER)
        );
        assert_eq!(
            helper_answer("Done without the line.", marker),
            Some(format!("{UNMARKED_ANSWER}\n\nDone without the line."))
        );
        // This dispatch's line with the answer on the same line, or spaced oddly, still answers.
        for text in [
            "<!-- yoke:helper-reply R1 --> Done.",
            "<!-- yoke:helper-reply R1-->\nDone.",
            "<!-- yoke:helper-reply R1  -->Done.",
            "<!-- yoke:helper-reply  R1 -->\nDone.",
        ] {
            assert_eq!(
                helper_answer(text, marker),
                Some(format!("{UNMARKED_ANSWER}\n\nDone.")),
                "{text:?}"
            );
        }
        assert_eq!(
            helper_answer("<!-- yoke:helper-reply R2 --> Done.", marker),
            None
        );
        assert_eq!(
            helper_answer("<!-- yoke:helper-reply R12 -->\nDone.", marker),
            None
        );
    }

    #[test]
    fn a_helper_answer_is_read_after_a_byte_order_mark_or_blank_lines() {
        let marker = "<!-- yoke:helper-reply R1 -->";
        assert_eq!(
            helper_body("<!-- yoke:helper-reply R1 -->\nDone.", marker),
            Some("Done.")
        );
        assert_eq!(
            helper_body("\u{feff}\n  <!-- yoke:helper-reply R1 -->\r\nDone.", marker),
            Some("Done.")
        );
        assert_eq!(
            helper_body("<!-- yoke:helper-reply R2 -->\nReplayed.", marker),
            None
        );
        assert_eq!(helper_body("Done without the line.", marker), None);
        assert_eq!(
            helper_body("<!-- yoke:helper-reply R1 -->\n  ", marker),
            None
        );
        assert_eq!(
            helper_body("<!-- yoke:helper-reply R1 --> \t\nDone.", marker),
            Some("Done.")
        );
    }

    #[test]
    fn simulated_pickup_is_under_ten_seconds_with_forty_lead_reports_pending() {
        let r = rig();
        let p = r.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let reports = r.dir.path().join("lead-reports");
        let queued: String = (0..40).map(|n| format!("report {n}\n")).collect();
        fs::write(&reports, &queued).unwrap();
        let picked_up = r.dir.path().join("desk-pickup");
        r.kitchen_cases(&format!(
            "  ticket) if [ \"$5\" = desk ] && [ \"$(wc -l < '{}')\" -eq 40 ]; then touch '{}'; fi; exit 99 ;;",
            reports.display(),
            picked_up.display()
        ));

        let started = Instant::now();
        let sent = t
            .send(&r.bridge, &p.id, &p, "What is the release status?")
            .unwrap();
        assert!(
            picked_up.exists(),
            "the simulated front desk did not accept the ticket"
        );
        let pickup = started.elapsed();
        println!("Simulated front desk pickup with 40 lead reports: {pickup:?}");
        assert!(pickup < Duration::from_secs(10));
        assert_eq!(fs::read_to_string(reports).unwrap(), queued);
        assert!(
            matches!(sent, Event::Sent { cook: Some(c), ticket: Some(ref tid), .. } if c == "desk" && tid == "t1")
        );
        t.send_with(
            &r.bridge,
            &p.id,
            &p,
            "Run the timer action",
            None,
            &Author::default(),
        )
        .unwrap();
        r.bridge
            .send_background_review(&p, &crate::store::new_id(), "Review a change", &t)
            .unwrap();
        let calls = r.calls();
        let tickets: Vec<_> = calls.iter().filter(|args| args[0] == "ticket").collect();
        assert_eq!(
            tickets.iter().map(|a| a[4].as_str()).collect::<Vec<_>>(),
            ["desk", "sous", "sous"]
        );
        let body = tickets[0].last().unwrap();
        assert!(body.contains("[Yoke front desk"));
        assert!(body.contains(HANDOFF));
        assert!(!body.contains("{{work_order}}") && !body.contains("Work order:"));
    }

    fn researcher_rig(lead: &str) -> Rig {
        Rig::with_status(&format!(
            r#"{{"kitchen_id":"i1","agents":[
            {lead},
            {{"name":"researcher-2","role":"researcher","state":"busy","active":"q1","queued":0}},
            {{"name":"researcher-1","role":"researcher","state":"idle","queued":0}},
            {{"name":"fern","role":"eng","state":"idle","queued":0}}
        ]}}"#
        ))
    }

    fn ticketed(r: &Rig) -> Vec<(String, String)> {
        r.calls()
            .into_iter()
            .filter(|args| args[0] == "ticket")
            .map(|args| (args[4].clone(), args.last().unwrap().clone()))
            .collect()
    }

    #[test]
    fn while_the_lead_is_busy_a_researcher_answers_within_thirty_seconds_and_tells_the_lead() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":40}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let started = Instant::now();
        let Event::Sent { id, cook, .. } = t
            .send(&r.bridge, &p.id, &p, "When did the last release ship?")
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        // The idle researcher has it at once; the busy one and the lead get nothing.
        assert_eq!(cook.as_deref(), Some("researcher-1"));
        let sent = ticketed(&r);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "researcher-1");
        assert!(sent[0].1.contains("[Yoke researcher"), "{}", sent[0].1);
        assert!(sent[0].1.contains("The project lead is busy"));
        assert!(sent[0].1.contains(&format!("~/.yoke/replies/{id}.md")));
        assert!(sent[0].1.contains("When did the last release ship?"));
        assert!(!sent[0].1.to_lowercase().contains("front desk"));

        // Its first line, what it is looking into, shows while it works; the lead hears nothing yet.
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(
            replies.join(format!("{id}.1.md")),
            "Checking the release notes.",
        )
        .unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        let first = t.load(&p.id).unwrap().into_iter().find_map(|e| match e {
            Event::Reply {
                id: original,
                is_final: false,
                text,
                ..
            } if original == id => Some(text),
            _ => None,
        });
        assert_eq!(first.as_deref(), Some("Checking the release notes."));
        assert!(started.elapsed() < Duration::from_secs(30));
        assert_eq!(ticketed(&r).len(), 1);

        // Its answer shows in the thread.
        fs::write(
            replies.join(format!("{id}.md")),
            "It shipped on 18 December.",
        )
        .unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        let answer = t.load(&p.id).unwrap().into_iter().find_map(|e| match e {
            Event::Reply {
                id: original,
                is_final: true,
                text,
                ..
            } if original == id => Some(text),
            _ => None,
        });
        assert_eq!(answer.as_deref(), Some("It shipped on 18 December."));
        let answered = started.elapsed();
        println!("Researcher answer shown with the lead busy and 40 queued: {answered:?}");
        assert!(answered < Duration::from_secs(30));

        // Then, and only then, the lead hears who answered which message, once.
        let sent = ticketed(&r);
        assert_eq!(
            sent.iter().map(|(to, _)| to.as_str()).collect::<Vec<_>>(),
            ["researcher-1", "sous"]
        );
        assert!(sent[1].1.contains("researcher-1"), "{}", sent[1].1);
        assert!(sent[1].1.contains(&format!("msg-{id}")), "{}", sent[1].1);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(ticketed(&r).len(), 2);
    }

    /// Sends `ask` while the lead is busy, has the researcher write `answer`, and returns the
    /// message id, the lead's tickets and the answer as the thread shows it.
    fn answered_for_a_busy_lead(ask: &str, answer: &str) -> (String, Vec<String>, Vec<String>) {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let p = r.bridge.store().set_chief(&p.id, "Dragon").unwrap();
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, cook, .. } = t.send(&r.bridge, &p.id, &p, ask).unwrap() else {
            panic!("expected a recorded human ask");
        };
        assert_eq!(cook.as_deref(), Some("researcher-1"));
        write_reply(&r, &format!("{id}.md"), answer);
        t.poll(&r.bridge, &p.id).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        let shown = reply_text(&t, &p.id, &id, true);
        (id, tickets_to(&r, "sous"), shown)
    }

    #[test]
    fn a_busy_lead_gets_the_persons_request_the_answer_and_the_work_that_remains() {
        let (id, lead, shown) = answered_for_a_busy_lead(
            "Let's get these issues fixed along with anything else you've found",
            "The save button and the login page are both broken.\n\n<!-- yoke:left-for-lead: fix the save button (task-7) and the login page -->\n",
        );
        assert_eq!(lead.len(), 1, "told once: {lead:?}");
        let told = &lead[0];
        assert!(told.contains(&format!("answered msg-{id}")), "{told}");
        assert!(
            told.contains("[What remains, in the researcher's words]\nfix the save button (task-7) and the login page\n[End"),
            "{told}"
        );
        assert!(
            told.contains("Let's get these issues fixed along with anything else you've found"),
            "{told}"
        );
        assert!(
            told.contains("The save button and the login page are both broken."),
            "{told}"
        );
        assert!(
            !told.contains("No action is needed") && !told.contains("SILENT"),
            "{told}"
        );
        // The line for the lead isn't shown to the person.
        assert_eq!(
            shown,
            ["The save button and the login page are both broken."]
        );
    }

    #[test]
    fn a_busy_lead_must_act_when_the_researcher_doesnt_say_what_remains() {
        let (_, lead, _) = answered_for_a_busy_lead("Fix the login page", "It fails on Safari.");
        assert_eq!(lead.len(), 1);
        assert!(
            lead[0].contains("The researcher didn't say what remains"),
            "{}",
            lead[0]
        );
        assert!(lead[0].contains("Fix the login page"), "{}", lead[0]);
        assert!(!lead[0].contains("SILENT"), "{}", lead[0]);
    }

    #[test]
    fn an_answer_shown_while_everything_is_stopped_reaches_the_lead_once_after_resume() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, "Fix the login page").unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        let stop = r.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stop, "{}").unwrap();
        write_reply(&r, &format!("{id}.md"), "It fails on Safari.");
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["It fails on Safari."]);
        t.poll(&r.bridge, &p.id).unwrap();
        assert!(tickets_to(&r, "sous").is_empty());

        t.outbox_with_delivery(&r.bridge, &p.id, false).unwrap();
        t.outbox(&r.bridge, &p.id).unwrap();
        assert!(tickets_to(&r, "sous").is_empty());

        // Yoke was quit while stopped. The message is answered, so after the next start only the
        // outbox poll, which reaches every project, still runs for it.
        fs::remove_file(&stop).unwrap();
        let t = Threads::new(r.bridge.store().dir());
        assert!(t.open_messages(&p.id).unwrap().is_empty());
        t.outbox_with_delivery(&r.bridge, &p.id, false).unwrap();
        assert!(tickets_to(&r, "sous").is_empty());
        t.outbox(&r.bridge, &p.id).unwrap();
        t.outbox(&r.bridge, &p.id).unwrap();
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), 1, "{lead:?}");
        assert!(lead[0].contains("Fix the login page"), "{}", lead[0]);
    }

    #[test]
    fn a_removed_projects_held_tickets_go_with_it_and_no_other_projects() {
        let dir = tempfile::tempdir().unwrap();
        for project in ["gone", "kept"] {
            fs::create_dir_all(dir.path().join("lead-tickets").join(project)).unwrap();
            fs::write(
                dir.path().join("lead-tickets").join(project).join("m.json"),
                "{}",
            )
            .unwrap();
        }
        forget_held(dir.path(), "gone").unwrap();
        forget_held(dir.path(), "never-had-any").unwrap();
        assert!(!dir.path().join("lead-tickets/gone").exists());
        assert!(dir.path().join("lead-tickets/kept/m.json").exists());
    }

    #[test]
    fn a_handed_off_question_that_is_settled_is_a_quiet_notice_even_when_it_names_the_lead() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"idle","queued":0},
            {"name":"researcher-1","role":"researcher","state":"idle","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let p = r.bridge.store().set_chief(&p.id, "Dragon").unwrap();
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t
            .send(&r.bridge, &p.id, &p, "@Dragon when did it ship?")
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        lead_hand_off(&r, &id);
        t.poll(&r.bridge, &p.id).unwrap();
        let handed = tickets_to(&r, "researcher-1");
        let marker = regex::Regex::new(r"<!-- yoke:helper-reply ([A-Z0-9]+) -->")
            .unwrap()
            .captures(&handed[0])
            .unwrap();
        write_reply(
            &r,
            &format!("{}.md", &marker[1]),
            &format!(
                "{}\nOn 18 December.\n<!-- yoke:left-for-lead: nothing -->",
                &marker[0]
            ),
        );
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["On 18 December."]);
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), 2);
        assert!(lead[1].ends_with("exactly SILENT."), "{}", lead[1]);
    }

    #[test]
    fn the_chat_says_so_when_the_lead_may_not_have_heard_what_remains() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, "Fix the login page").unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        fs::write(
            r.dir.path().join("ticket-refused"),
            "ERR_KITCHEN unknown cook sous",
        )
        .unwrap();
        write_reply(&r, &format!("{id}.md"), "It fails on Safari.");
        t.poll(&r.bridge, &p.id).unwrap();
        retry_now(&r, &p, &id);
        t.outbox(&r.bridge, &p.id).unwrap();
        assert_eq!(notes(&t, &p), [format!("The project lead hasn't been told yet what remains to be done for msg-{id}. Yoke will keep trying.")]);
        let tried = tickets_to(&r, "sous").len();
        assert_eq!(tried, 2);

        // The swarm takes it the next time, and once.
        fs::remove_file(r.dir.path().join("ticket-refused")).unwrap();
        t.outbox(&r.bridge, &p.id).unwrap();
        assert_eq!(tickets_to(&r, "sous").len(), tried, "waits before a retry");
        retry_now(&r, &p, &id);
        for _ in 0..3 {
            t.outbox(&r.bridge, &p.id).unwrap();
        }
        assert_eq!(tickets_to(&r, "sous").len(), tried + 1);
        assert_eq!(notes(&t, &p).len(), 1);
    }

    fn notes(t: &Threads, p: &Project) -> Vec<String> {
        (t.load(&p.id).unwrap().into_iter())
            .filter_map(|e| match e {
                Event::Sent { author, text, .. } if author.role == Role::Notice => Some(text),
                _ => None,
            })
            .collect()
    }

    fn saved(r: &Rig, p: &Project, id: &str) -> PathBuf {
        held_dir(r.bridge.store().dir(), &p.id).join(format!("{id}.json"))
    }

    fn retry_now(r: &Rig, p: &Project, id: &str) {
        assert!(change_ticket(&saved(r, p, id), |t| {
            t.not_before = 0;
            true
        })
        .unwrap());
    }

    /// What the saved ticket's file says of where it stands.
    fn stage(r: &Rig, p: &Project, id: &str) -> String {
        let text = fs::read_to_string(saved(r, p, id)).unwrap();
        let json: serde_json::Value = serde_json::from_str(&text).unwrap();
        json["stage"].as_str().unwrap().into()
    }

    /// The lead posts `text` in the project chat; what the chat shows of all its posts.
    fn lead_posts(r: &Rig, t: &Threads, p: &Project, file: &str, text: &str) -> Vec<String> {
        let outbox = r.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&outbox).unwrap();
        fs::write(outbox.join(file), text).unwrap();
        t.outbox(&r.bridge, &p.id).unwrap();
        assert!(!outbox.join(file).exists(), "{file} was read");
        (t.load(&p.id).unwrap().into_iter())
            .filter_map(|e| match e {
                Event::Posted { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    /// DROdio's message named the lead and the researcher, went to the researcher alone, and
    /// nobody did the work (2026-12-22).
    #[test]
    fn a_message_to_dragon_that_reached_a_researcher_stays_open_until_dragon_records_the_work() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let p = r.bridge.store().set_chief(&p.id, "Dragon").unwrap();
        let t = Threads::new(r.bridge.store().dir());
        let ask = "@Dragon and @researcher-1 Let's get these issues fixed along with anything else you've found";
        let Event::Sent { id, cook, .. } = t.send(&r.bridge, &p.id, &p, ask).unwrap() else {
            panic!("expected a recorded human ask");
        };
        assert_eq!(cook.as_deref(), Some("researcher-1"));
        assert!(tickets_to(&r, "sous").is_empty());
        write_reply(
            &r,
            &format!("{id}.md"),
            "The save button is broken.\n<!-- yoke:left-for-lead: fix the save button -->",
        );
        t.poll(&r.bridge, &p.id).unwrap();
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), 1, "{lead:?}");
        for part in [
            ask,
            "The save button is broken.",
            "fix the save button\n[End of what remains]",
            "The research is answered; the work isn't done.",
            &format!("<!-- yoke:handoff msg-{id} queued -->"),
        ] {
            assert!(lead[0].contains(part), "{part}: {}", lead[0]);
        }
        assert!(!lead[0].contains("SILENT"), "{}", lead[0]);

        // Answered in the chat, and still open, after a restart too; never sent twice.
        assert_eq!(
            reply_text(&t, &p.id, &id, true),
            ["The save button is broken."]
        );
        let t = Threads::new(r.bridge.store().dir());
        for _ in 0..3 {
            t.poll(&r.bridge, &p.id).unwrap();
            t.outbox(&r.bridge, &p.id).unwrap();
        }
        assert_eq!(tickets_to(&r, "sous").len(), 1);
        assert_eq!(stage(&r, &p, &id), "asked");
        // The person's words aren't kept here once they can't be sent again.
        let kept = fs::read_to_string(saved(&r, &p, &id)).unwrap();
        assert!(!kept.contains("anything else you've found"), "{kept}");
        let dir = r.bridge.store().dir();
        let open = [format!("msg-{id}: fix the save button")];
        assert_eq!(open_handoffs(dir, &p.id), open);

        // A post that records nothing leaves it open.
        lead_posts(&r, &t, &p, "a.md", "Looking at it.");
        assert_eq!(open_handoffs(dir, &p.id), open);

        let shown = lead_posts(
            &r,
            &t,
            &p,
            "b.md",
            &format!("<!-- yoke:handoff msg-{id} queued -->\nfern has the save button, on task-7."),
        );
        assert_eq!(
            shown,
            ["Looking at it.", "fern has the save button, on task-7."]
        );
        // Queued is its own state: neither the answer nor the post says the work is done.
        assert_eq!(stage(&r, &p, &id), "queued");
        assert!(open_handoffs(dir, &p.id).is_empty());
        t.outbox(&r.bridge, &p.id).unwrap();
        assert_eq!(tickets_to(&r, "sous").len(), 1);
    }

    #[test]
    fn the_leads_ticket_lists_the_tasks_the_handoff_names_as_the_board_has_them() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let folder = r.dir.path().join("proj");
        fs::create_dir_all(&folder).unwrap();
        let p = r.project("box", "chef", folder.to_str().unwrap());
        let t = Threads::new(r.bridge.store().dir());
        let bead = crate::beads::list(&r.bridge, &p).unwrap().remove(0);
        let tail = bead.id.rsplit_once('-').unwrap().1.to_string();
        for (ask, listed) in [
            (format!("Finish task-{tail} and task-zz9"), true),
            ("Fix the login page".to_string(), false),
        ] {
            let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, &ask).unwrap() else {
                panic!("expected a recorded human ask");
            };
            let ticket = LeadTicket {
                text: ask.clone(),
                names: ask,
                ..serde_json::from_str(&format!(
                    r#"{{"id":"{id}","ask":true,"text":"","work":true}}"#
                ))
                .unwrap()
            };
            fs::create_dir_all(saved(&r, &p, &id).parent().unwrap()).unwrap();
            write_json(&saved(&r, &p, &id), &ticket).unwrap();
            t.outbox(&r.bridge, &p.id).unwrap();
            let told = tickets_to(&r, "sous").pop().unwrap();
            assert_eq!(
                told.contains(&format!("as the Board has them]\n- {} (", bead.id))
                    && told.contains("): Remote bead\n[End of tasks]"),
                listed,
                "{told}"
            );
            assert_eq!(told.contains("This names no task on the Board."), !listed);
            assert!(!told.contains("zz9 ("), "{told}");
        }
    }

    #[test]
    fn an_answer_that_couldnt_be_saved_for_the_lead_isnt_shown_until_it_is() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, "Fix the login page").unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        // A file where the folder goes: nothing can be saved there.
        let blocked = r.bridge.store().dir().join("lead-tickets");
        fs::write(&blocked, "").unwrap();
        write_reply(&r, &format!("{id}.md"), "It fails on Safari.");
        t.poll(&r.bridge, &p.id).unwrap();
        assert!(reply_text(&t, &p.id, &id, true).is_empty());
        fs::remove_file(&blocked).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["It fails on Safari."]);
        assert_eq!(tickets_to(&r, "sous").len(), 1);
    }

    #[test]
    fn an_answer_read_again_after_yoke_quit_before_showing_it_doesnt_ask_the_lead_again() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, "Fix the login page").unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        // The earlier run asked the lead, who recorded the work, before the answer showed.
        let path = saved(&r, &p, &id);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            format!(r#"{{"id":"{id}","ask":true,"text":"","work":true,"stage":"queued"}}"#),
        )
        .unwrap();
        write_reply(&r, &format!("{id}.md"), "It fails on Safari.");
        t.poll(&r.bridge, &p.id).unwrap();
        t.outbox(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["It fails on Safari."]);
        assert!(tickets_to(&r, "sous").is_empty());
        assert_eq!(stage(&r, &p, &id), "queued");
    }

    #[test]
    fn the_leads_next_message_lists_the_handoffs_it_left_open() {
        let r = researcher_rig(r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let held = held_dir(r.bridge.store().dir(), &p.id);
        fs::create_dir_all(&held).unwrap();
        let save = |id: &str, stage: &str, work: bool| {
            let json = format!(
                r#"{{"id":"{id}","ask":true,"text":"x","work":{work},"stage":"{stage}","remains":"fix {id}"}}"#
            );
            fs::write(held.join(format!("{id}.json")), json).unwrap();
        };
        save("01B", "asked", true);
        save("01A", "asked", true);
        save("01C", "blocked", true);
        save("01D", "asked", false);
        t.send(&r.bridge, &p.id, &p, "Morning").unwrap();
        let lead = tickets_to(&r, "sous");
        assert!(
            lead[0].contains("researcher's words:\n  - msg-01A: fix 01A\n  - msg-01B: fix 01B\n"),
            "{}",
            lead[0]
        );
        assert!(!lead[0].contains("01C") && !lead[0].contains("01D"));
    }

    #[test]
    fn a_handoff_recorded_while_its_ticket_was_being_made_is_not_sent_or_reopened() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let path = saved(&r, &p, "01A");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"id":"01A","ask":true,"text":"x","work":true,"stage":"waiting"}"#,
        )
        .unwrap();
        let read = read_json::<LeadTicket>(&path).unwrap().unwrap();
        take_records(
            r.bridge.store().dir(),
            &p.id,
            "<!-- yoke:handoff msg-01A queued -->\nfern",
        )
        .unwrap();
        t.send_lead_ticket(&r.bridge, &p, &path, &read).unwrap();
        assert!(tickets_to(&r, "sous").is_empty());
        assert_eq!(stage(&r, &p, "01A"), "queued");
    }

    #[test]
    fn a_long_list_of_open_handoffs_is_cut_to_the_oldest_five_and_a_count() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(held_dir(dir.path(), "p")).unwrap();
        for n in 10..40 {
            let json = format!(
                r#"{{"id":"{n}","ask":true,"text":"","work":true,"stage":"asked","remains":"{}"}}"#,
                "x".repeat(900)
            );
            fs::write(held_dir(dir.path(), "p").join(format!("{n}.json")), json).unwrap();
        }
        let lines = open_handoffs(dir.path(), "p");
        assert_eq!(lines.len(), 6);
        assert_eq!(lines[0], format!("msg-10: {}", "x".repeat(100)));
        assert_eq!(lines[5], "And 25 more, listed as you record these.");
    }

    #[test]
    fn a_ticket_yoke_quit_while_sending_is_not_sent_again_and_the_chat_says_so() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":3}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let path = saved(&r, &p, "01A");
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(
            &path,
            r#"{"id":"01A","ask":true,"text":"x","work":true,"stage":"sending","remains":"fix it"}"#,
        )
        .unwrap();
        t.outbox(&r.bridge, &p.id).unwrap();
        t.outbox(&r.bridge, &p.id).unwrap();
        assert!(tickets_to(&r, "sous").is_empty());
        assert_eq!(notes(&t, &p), ["Yoke couldn't confirm that the project lead was told what remains to be done for msg-01A. Ask the lead about it."]);
        // The lead still sees it with its next message.
        assert_eq!(
            open_handoffs(r.bridge.store().dir(), &p.id),
            ["msg-01A: fix it"]
        );
    }

    #[test]
    fn a_post_records_a_handoff_only_when_it_says_who_has_the_work_or_why_not() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let dir = r.bridge.store().dir();
        fs::create_dir_all(held_dir(dir, &p.id)).unwrap();
        for (post, shown, after) in [
            (
                "<!-- yoke:handoff msg-01A queued -->\nfern",
                Some("fern"),
                "queued",
            ),
            (
                "<!-- yoke:handoff msg-01A blocked -->\n<!-- yoke:needs-answer -->\nWhich one?",
                Some("<!-- yoke:needs-answer -->\nWhich one?"),
                "blocked",
            ),
            ("<!-- yoke:handoff msg-01A nothing -->\n", None, "nothing"),
            (
                "<!-- yoke:needs-answer -->\n<!-- yoke:handoff msg-01A blocked -->\nWhich one?",
                Some("<!-- yoke:needs-answer -->\nWhich one?"),
                "blocked",
            ),
            (
                "<!-- yoke:handoff msg-01B queued -->\n<!-- yoke:handoff msg-01A queued -->\nfern",
                Some("fern"),
                "queued",
            ),
            (
                "<!-- yoke:handoff msg-01A queued -->",
                Some("<!-- yoke:handoff msg-01A queued -->"),
                "asked",
            ),
            (
                "<!-- yoke:handoff msg-01A done -->\nfern",
                Some("<!-- yoke:handoff msg-01A done -->\nfern"),
                "asked",
            ),
            (
                "<!-- yoke:handoff ../01A queued -->\nfern",
                Some("<!-- yoke:handoff ../01A queued -->\nfern"),
                "asked",
            ),
            (
                "See <!-- yoke:handoff msg-01A queued -->",
                Some("See <!-- yoke:handoff msg-01A queued -->"),
                "asked",
            ),
        ] {
            fs::write(
                saved(&r, &p, "01A"),
                r#"{"id":"01A","ask":true,"text":"x","work":true,"stage":"asked"}"#,
            )
            .unwrap();
            let left = take_records(dir, &p.id, post).unwrap();
            assert_eq!(left.as_deref(), shown, "{post}");
            assert_eq!(stage(&r, &p, "01A"), after, "{post}");
        }
    }

    #[test]
    fn a_line_left_blank_isnt_read_as_nothing_left_and_never_shows_an_empty_answer() {
        for (file, left, shown) in [
            ("Done.\n<!-- yoke:left-for-lead: -->", None, "Done."),
            (
                "<!-- yoke:left-for-lead:  -->",
                None,
                "_The helper's answer was empty._",
            ),
            (
                "Broken.\n<!-- yoke:left-for-lead: fix\ntask-7 -->\n",
                Some("fix\ntask-7"),
                "Broken.",
            ),
            // Only the line at the end counts; one quoted in the answer stays.
            (
                "Write <!-- yoke:left-for-lead: X --> last.\n<!-- yoke:left-for-lead: nothing -->",
                Some("nothing"),
                "Write <!-- yoke:left-for-lead: X --> last.",
            ),
            (
                "It starts <!-- yoke:left-for-lead: and goes on.\n<!-- yoke:left-for-lead: fix it -->",
                Some("fix it"),
                "It starts <!-- yoke:left-for-lead: and goes on.",
            ),
            (
                "Write <!-- yoke:left-for-lead: X -->",
                None,
                "Write <!-- yoke:left-for-lead: X -->",
            ),
            (
                "Unclosed <!-- yoke:left-for-lead: x",
                None,
                "Unclosed <!-- yoke:left-for-lead: x",
            ),
        ] {
            let mut answer = file.to_string();
            assert_eq!(take_left(&mut answer).as_deref(), left, "{file}");
            assert_eq!(answer.trim(), shown, "{file}");
        }
    }

    #[test]
    fn a_question_a_researcher_settled_is_a_quiet_notice_unless_it_named_the_lead() {
        let answer = "On 18 December.\n<!-- yoke:left-for-lead: nothing -->";
        let (id, lead, shown) = answered_for_a_busy_lead("When did it ship?", answer);
        assert_eq!(shown, ["On 18 December."]);
        assert_eq!(lead, [format!("Yoke notice, not from a person: While you were busy, researcher-1 answered msg-{id} in the project chat. No action is needed. Make your entire final message exactly SILENT.")]);

        let (_, lead, _) = answered_for_a_busy_lead("@dragon, when did it ship?", answer);
        assert_eq!(lead.len(), 1);
        assert!(
            lead[0].contains("@dragon, when did it ship?"),
            "{}",
            lead[0]
        );
        assert!(!lead[0].contains("SILENT"), "{}", lead[0]);
        assert!(
            lead[0].contains("The message names you") && !lead[0].contains("What remains"),
            "{}",
            lead[0]
        );
    }

    #[test]
    fn a_picture_or_a_long_answer_doesnt_go_whole_into_the_leads_ticket() {
        let picture = format!(
            "![shot](data:image/png;base64,{})",
            "iVBORw0KGgo".repeat(40)
        );
        let (id, lead, _) = answered_for_a_busy_lead(
            &format!("Fix this {picture}"),
            &format!("{picture}\n{}THE END", "é".repeat(9_000)),
        );
        let told = &lead[0];
        assert!(!told.contains("iVBORw0KGgo"), "{told}");
        assert!(!told.contains("THE END"));
        assert!(
            told.contains(&format!("~/.yoke/replies/shown/{id}.md")),
            "{told}"
        );
    }

    #[test]
    fn an_invited_persons_message_stays_with_the_busy_lead_that_admitted_it() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":40}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { cook, .. } = t
            .send_from_room(
                &r.bridge,
                &p.id,
                &p,
                None,
                "When did the last release ship?",
                None,
                &Author::guest("m_7f3a", "Sam"),
                true,
                None,
            )
            .unwrap()
        else {
            panic!("expected a recorded guest ask");
        };
        assert_eq!(cook, None);
        assert_eq!(ticketed(&r)[0].0, "sous");
    }

    #[test]
    fn a_route_saved_before_researchers_is_not_a_researchers() {
        let r = rig();
        let id = crate::store::new_id();
        let path = record_path(&r.bridge, &id, "route").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, r#"{"thread":"t","project":"p","cook":"desk"}"#).unwrap();
        let route = read_json::<Route>(&path)
            .unwrap()
            .expect("an older route still reads");
        assert_eq!(route.cook, "desk");
        assert_eq!(researcher_of(&r.bridge, &id), None);
    }

    #[test]
    fn a_second_quick_message_goes_to_the_next_idle_researcher_not_the_one_just_given_one() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":40},
            {"name":"researcher-1","role":"researcher","state":"idle","queued":0},
            {"name":"researcher-2","role":"researcher","state":"idle","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        t.send(&r.bridge, &p.id, &p, "When did the last release ship?")
            .unwrap();
        t.send(&r.bridge, &p.id, &p, "Which PRs are queued?")
            .unwrap();
        // The roster still says both are idle; the second goes to the one not just given one.
        let to: Vec<String> = ticketed(&r).into_iter().map(|(to, _)| to).collect();
        assert_eq!(to, ["researcher-1", "researcher-2"]);
        // With both just given one, a third waits for the lead.
        t.send(&r.bridge, &p.id, &p, "Is CI green?").unwrap();
        assert_eq!(ticketed(&r)[2].0, "sous");
    }

    #[test]
    fn a_researcher_given_a_message_over_a_minute_ago_is_picked_again() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":40}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let old = ulid::Ulid::from_parts(crate::chat::now_ms() - 61_000, 7).to_string();
        let recent = ulid::Ulid::from_parts(crate::chat::now_ms() - 30_000, 7).to_string();
        record_route(&r.bridge, "t", &p, "researcher-1", &old, true).unwrap();
        assert_eq!(
            researchers(&r.bridge, &p).take.as_deref(),
            Some("researcher-1")
        );
        record_route(&r.bridge, "t", &p, "researcher-1", &recent, true).unwrap();
        assert_eq!(researchers(&r.bridge, &p).take, None);
    }

    /// Ticket bodies sent to `to`, oldest first.
    fn tickets_to(r: &Rig, to: &str) -> Vec<String> {
        ticketed(r)
            .into_iter()
            .filter(|(name, _)| name == to)
            .map(|(_, body)| body)
            .collect()
    }

    fn write_reply(r: &Rig, file: &str, text: &str) {
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(replies.join(file), text).unwrap();
    }

    fn lead_hand_off(r: &Rig, id: &str) {
        write_reply(
            r,
            &format!("{id}.1.md"),
            "<!-- yoke:front-desk-handoff -->\n{\"helper\":\"researcher\"}\n",
        );
    }

    fn reply_text(t: &Threads, thread: &str, id: &str, last: bool) -> Vec<String> {
        t.load(thread)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e {
                Event::Reply {
                    id: original,
                    is_final,
                    text,
                    ..
                } if original == id && is_final == last => Some(text),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn the_lead_hands_a_slow_question_to_a_researcher_which_answers_and_the_lead_hears_of_it() {
        // Every researcher is busy, so the lead takes the message, with 40 reports queued.
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":40},
            {"name":"researcher-2","role":"researcher","state":"busy","active":"q2","queued":2},
            {"name":"researcher-1","role":"researcher","state":"busy","active":"q1","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let started = Instant::now();
        let Event::Sent { id, cook, .. } = t
            .send(
                &r.bridge,
                &p.id,
                &p,
                "Why did last night's release build fail?",
            )
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        assert_eq!(cook, None);
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), 1);
        assert!(
            lead[0].contains("This project has researchers."),
            "{}",
            lead[0]
        );
        assert!(
            lead[0].contains(&format!(
                "write these two lines to {id}.1.md (same tmp-then-rename) and end your\n  turn without writing {id}.md:\n  <!-- yoke:front-desk-handoff -->\n  {{\"helper\":\"researcher\"}}"
            )),
            "{}",
            lead[0]
        );

        // The lead hands it off; the researcher with the shortest queue gets it, and the person
        // sees who has it.
        lead_hand_off(&r, &id);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(
            reply_text(&t, &p.id, &id, false),
            [format!("{RECEIPT}@researcher-1 is on it.")]
        );
        let receipt_after = started.elapsed();
        println!("Receipt shown with the lead holding 40 reports: {receipt_after:?}");
        assert!(receipt_after < Duration::from_secs(10));
        let handed = tickets_to(&r, "researcher-1");
        assert_eq!(handed.len(), 1);
        assert!(tickets_to(&r, "researcher-2").is_empty());
        assert!(
            handed[0].contains("The project lead handed you the person's original request below."),
            "{}",
            handed[0]
        );
        assert!(handed[0].contains("Why did last night's release build fail?"));
        assert!(
            !handed[0].to_lowercase().contains("front desk"),
            "{}",
            handed[0]
        );
        let reply_id = regex::Regex::new(r"<!-- yoke:helper-reply ([A-Z0-9]+) -->")
            .unwrap()
            .captures(&handed[0])
            .unwrap()[1]
            .to_string();
        assert_eq!(tickets_to(&r, "sous").len(), 1);

        // Its answer ends the wait, and the lead is told once.
        write_reply(
            &r,
            &format!("{reply_id}.md"),
            &format!("<!-- yoke:helper-reply {reply_id} -->\nA test timed out on the build Mac.\n<!-- yoke:left-for-lead: raise that test's timeout -->"),
        );
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(
            reply_text(&t, &p.id, &id, true),
            ["A test timed out on the build Mac."]
        );
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), 2);
        assert!(
            lead[1].contains(&format!(
                "@researcher-1 answered msg-{id}, which you handed off, in the project chat."
            )),
            "{}",
            lead[1]
        );
        assert!(
            lead[1].contains("raise that test's timeout\n[End of what remains]"),
            "{}",
            lead[1]
        );
        assert!(!lead[1].contains("SILENT"), "{}", lead[1]);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(tickets_to(&r, "sous").len(), 2);
        let shown: String = t
            .load(&p.id)
            .unwrap()
            .iter()
            .map(|e| format!("{e:?}"))
            .collect();
        assert!(!shown.to_lowercase().contains("front desk"), "{shown}");
    }

    #[test]
    fn a_lead_handoff_with_no_researcher_free_is_given_back_to_the_lead() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"idle","queued":0},
            {"name":"researcher-1","role":"researcher","state":"idle","queued":0,"paused":{"reason":"limit"}}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t
            .send(&r.bridge, &p.id, &p, "Why did the build fail?")
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        lead_hand_off(&r, &id);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(
            reply_text(&t, &p.id, &id, false),
            [format!(
                "{RECEIPT}No researcher could take this, so the project lead will answer it."
            )]
        );
        assert!(tickets_to(&r, "researcher-1").is_empty());
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), 2);
        assert!(
            lead[1].contains(&format!(
                "no researcher could take msg-{id}, which you handed off. Answer it yourself: write ~/.yoke/replies/{id}.md"
            )),
            "{}",
            lead[1]
        );
        // The lead's own answer still ends the wait, and it isn't asked again.
        write_reply(&r, &format!("{id}.md"), "It ran out of disk.");
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["It ran out of disk."]);
        assert_eq!(tickets_to(&r, "sous").len(), 2);
    }

    #[test]
    fn a_lead_handoff_no_researcher_takes_says_so_when_the_lead_cant_be_asked_either() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"idle","queued":0},
            {"name":"researcher-1","role":"researcher","state":"idle","queued":0,"blocked":{"reason":"held"}}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t
            .send(&r.bridge, &p.id, &p, "Why did the build fail?")
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        fs::write(
            r.dir.path().join("ticket-refused"),
            "ERR_KITCHEN unknown cook sous",
        )
        .unwrap();
        // Naming the held researcher is refused as choosing one would be.
        write_reply(
            &r,
            &format!("{id}.1.md"),
            "<!-- yoke:front-desk-handoff -->\n{\"helper\":\"researcher-1\"}\n",
        );
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(
            reply_text(&t, &p.id, &id, false),
            [format!("{RECEIPT}No researcher could take this, and Yoke couldn't reach the project lead. Your request is still open.")]
        );
        assert!(tickets_to(&r, "researcher-1").is_empty());
    }

    #[test]
    fn with_every_researcher_busy_one_just_given_a_message_counts_one_ticket_busier() {
        let roster = crate::bridge::parse_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"researcher-1","role":"researcher","state":"idle","queued":0},
            {"name":"researcher-2","role":"researcher","state":"busy","active":"q2","queued":0}
        ]}"#,
        )
        .unwrap();
        // researcher-1 still shows idle with nothing queued, but was just given a message.
        let taken = ["researcher-1".to_string()];
        assert_eq!(pick_researcher(&roster, &taken, false), None);
        let taken = ["researcher-1".to_string(), "researcher-3".to_string()];
        let roster = crate::bridge::parse_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"researcher-1","role":"researcher","state":"busy","active":"q1","queued":0},
            {"name":"researcher-2","role":"researcher","state":"busy","active":"q2","queued":0}
        ]}"#,
        )
        .unwrap();
        assert_eq!(
            pick_researcher(&roster, &taken, true).as_deref(),
            Some("researcher-2")
        );
    }

    #[test]
    fn a_lead_without_researchers_or_with_an_invited_persons_message_is_not_offered_a_handoff() {
        let none = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","queued":0}]}"#,
        );
        let p = none.project("box", "chef", "/work/chef");
        let t = Threads::new(none.bridge.store().dir());
        t.send(&none.bridge, &p.id, &p, "Why did the build fail?")
            .unwrap();
        assert!(!tickets_to(&none, "sous")[0].contains("This project has researchers."));

        let r = researcher_rig(r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t
            .send_from_room(
                &r.bridge,
                &p.id,
                &p,
                None,
                "Why did the build fail?",
                None,
                &Author::guest("m_7f3a", "Sam"),
                true,
                None,
            )
            .unwrap()
        else {
            panic!("expected a recorded guest ask");
        };
        assert!(!tickets_to(&r, "sous")[0].contains("This project has researchers."));
        // Nor does Yoke act on a handoff file for it.
        lead_hand_off(&r, &id);
        t.poll(&r.bridge, &p.id).unwrap();
        assert!(tickets_to(&r, "researcher-1").is_empty());
    }

    #[test]
    fn an_idle_lead_takes_a_message_while_a_researcher_waits() {
        let r = researcher_rig(r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { cook, .. } = t
            .send(&r.bridge, &p.id, &p, "When did the last release ship?")
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        assert_eq!(cook, None);
        let sent = ticketed(&r);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "sous");
    }

    #[test]
    fn a_busy_lead_with_no_idle_researcher_still_takes_the_message() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":3},
            {"name":"researcher-1","role":"researcher","state":"busy","active":"q1","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        t.send(&r.bridge, &p.id, &p, "When did the last release ship?")
            .unwrap();
        assert_eq!(ticketed(&r)[0].0, "sous");
    }

    fn progress(id: &str) -> Reply {
        Reply {
            file: format!("{id}.1.md"),
            seq: Some(1),
            is_final: false,
            text: format!("{HANDOFF}\n{{\"helper\":\"fern\"}}"),
        }
    }

    #[test]
    fn an_invited_persons_picture_reaches_the_front_desk_and_its_helper_as_a_file() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        r.review_replies();
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let guest = Author::guest("member-a", "Fran");
        let text = "The mockup\n\n![Inbox](data:image/png;base64,aGVsbG8=)";
        let Event::Sent { id, .. } = t
            .send_intake_with(&r.bridge, &p.id, &p, text, None, &guest)
            .unwrap()
        else {
            panic!("expected a recorded human ask")
        };
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        let reply = progress(&id);
        fs::write(replies.join(&reply.file), &reply.text).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        let calls = r.calls();
        let tickets: Vec<_> = calls.iter().filter(|args| args[0] == "ticket").collect();
        assert_eq!(
            (tickets[0][4].as_str(), tickets[1][4].as_str()),
            ("desk", "fern")
        );
        for body in [&tickets[0][5], &tickets[1][5]] {
            assert!(
                !body.contains("aGVsbG8="),
                "image bytes in a ticket: {body}"
            );
            let file = body
                .lines()
                .skip_while(|l| *l != "Attached:")
                .nth(1)
                .and_then(|l| l.strip_prefix("- "))
                .unwrap_or_else(|| panic!("no attached file: {body}"));
            assert_eq!(fs::read(file).unwrap(), b"hello");
            let _ = fs::remove_file(file);
        }
    }

    #[test]
    fn a_confirmed_handoff_preserves_the_original_request_and_does_not_redispatch() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        r.review_replies();
        let t = Threads::new(r.bridge.store().dir());
        assert!(r.bridge.set_front_desk(&p, Some("sous")).is_err());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let guest = Author::guest("member-a", "Fran");
        let started = Instant::now();
        let Event::Sent { id, .. } = t
            .send_intake_with(
                &r.bridge,
                &p.id,
                &p,
                "Find the open release tasks.",
                Some("Only include this project."),
                &guest,
            )
            .unwrap()
        else {
            panic!("expected a recorded human ask")
        };
        let reply = progress(&id);
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(replies.join(&reply.file), &reply.text).unwrap();

        let first = t.poll(&r.bridge, &p.id).unwrap();
        println!(
            "Simulated human send to visible helper receipt: {:?}",
            started.elapsed()
        );
        assert!(first.events.iter().any(|event| matches!(
            event,
            Event::Reply { text, is_final: false, .. } if text.strip_prefix(RECEIPT) == Some("Queued with @fern.")
        )));
        assert!(!super::super::open_messages(&first.events, super::super::now_ms()).is_empty());
        assert_eq!(
            queued_helper(&r.bridge, &id).unwrap().as_deref(),
            Some("fern")
        );

        // Another copy of the marker, even after a restart, cannot queue a second ticket.
        fs::write(replies.join(format!("{id}.2.md")), &reply.text).unwrap();
        let restarted = Threads::new(r.bridge.store().dir());
        let polled = restarted.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(
            polled
                .events
                .iter()
                .filter(|event| matches!(
                    event, Event::Reply { text, .. } if text.strip_prefix(RECEIPT) == Some("Queued with @fern.")
                ))
                .count(),
            1
        );
        let calls = r.calls();
        let tickets: Vec<_> = calls.iter().filter(|args| args[0] == "ticket").collect();
        assert_eq!(tickets.len(), 2);
        assert_eq!(tickets[1][4], "fern");
        let body = &tickets[1][5];
        assert!(body.contains("the invited person \"Fran\""));
        assert!(
            body.contains("Find the open release tasks.")
                && body.contains("Only include this project.")
        );
        assert!(body.contains(&format!("msg-{id}")));
        assert!(!body.contains(&format!("~/.yoke/replies/{id}.md")));
    }

    #[test]
    fn a_helper_answers_the_original_thread_as_itself_without_another_concierge_turn() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","queued":40},
            {"name":"desk","role":"eng","state":"busy"},
            {"name":"fern","role":"eng","state":"idle"}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        r.review_replies();
        crate::agents::set_alias(r.bridge.store(), &p.id, "fern", "Fern Helper").unwrap();
        let Event::Sent { id, .. } = t
            .send(&r.bridge, &p.id, &p, "Check the release status.")
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        let handoff = progress(&id);
        // Kitchen confirmed the helper just before the app could save the receipt.
        let request = handoff.text.strip_prefix(HANDOFF).unwrap();
        t.desk_handoff(&r.bridge, &p, &p.id, &id, request, &handoff)
            .unwrap();
        assert_eq!(t.load(&p.id).unwrap().len(), 1);
        crate::agents::set_alias(r.bridge.store(), &p.id, "fern", "New alias").unwrap();

        let calls = r.calls();
        let ticket = calls
            .iter()
            .find(|args| args[0] == "ticket" && args[4] == "fern")
            .unwrap();
        let pattern = regex::Regex::new(r"~/.yoke/replies/([A-Z0-9]+)\.md").unwrap();
        let reply_id = &pattern.captures(&ticket[5]).unwrap()[1];
        assert_ne!(
            reply_id, id,
            "the helper and desk need distinct reply files"
        );

        fs::write(
            replies.join(format!("{id}.md")),
            "A late answer from the desk.",
        )
        .unwrap();
        let file = format!("{reply_id}.md");
        let text = format!("<!-- yoke:helper-reply {reply_id} -->\nThe release is ready.");
        fs::write(
            replies.join(&file),
            format!("<!-- yoke:helper-reply {id} -->\nReplayed answer."),
        )
        .unwrap();
        let restarted = Threads::new(r.bridge.store().dir());
        let got = restarted.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(got.events.len(), 2);
        assert!(
            matches!(&got.events[1], Event::Reply { id: original, text, is_final: false, .. }
            if original == &id && text.ends_with("Queued with @Fern Helper."))
        );

        fs::write(replies.join(&file), &text).unwrap();
        std::thread::scope(|scope| {
            let other = scope.spawn(|| t.poll(&r.bridge, &p.id).unwrap());
            restarted.poll(&r.bridge, &p.id).unwrap();
            other.join().unwrap();
        });
        let events = restarted.load(&p.id).unwrap();
        assert_eq!(events.len(), 3);
        let answer = serde_json::to_value(&events[2]).unwrap();
        assert_eq!(answer["id"], id);
        assert_eq!(answer["from"], "Fern Helper");
        // The helper's answer to the person is shown and checked like any other reply to them.
        assert_eq!(
            answer["text"],
            "_Shown before review._\n\nThe release is ready."
        );
        assert_eq!(answer["is_final"], true);
        let pending: Vec<_> = fs::read_dir(
            r.bridge
                .store()
                .dir()
                .join("reply-review-pending")
                .join(&p.id),
        )
        .unwrap()
        .map(|e| fs::read_to_string(e.unwrap().path()).unwrap())
        .collect();
        assert_eq!(pending.len(), 1, "{pending:?}");
        let staged: serde_json::Value = serde_json::from_str(&pending[0]).unwrap();
        assert_eq!(staged["text"], "The release is ready.");
        assert_eq!(staged["sender"], "fern");
        assert_eq!(staged["owner"], true);
        assert_eq!(
            fs::read_to_string(replies.join("shown").join(format!("{file}.msg")))
                .unwrap()
                .trim(),
            format!("msg-{id}")
        );

        fs::write(replies.join(&file), &text).unwrap();
        assert_eq!(t.poll(&r.bridge, &p.id).unwrap().events.len(), 3);
        assert_eq!(
            r.calls().iter().filter(|args| args[0] == "ticket").count(),
            2
        );
    }

    #[test]
    fn an_answer_already_on_disk_takes_precedence_over_an_unsent_handoff() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let Event::Sent { id, .. } = t
            .send(&r.bridge, &p.id, &p, "Check the release status")
            .unwrap()
        else {
            panic!("expected a recorded human ask")
        };
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        let request = progress(&id);
        fs::write(replies.join(request.file), request.text).unwrap();
        fs::write(replies.join(format!("{id}.md")), "The release is ready.").unwrap();

        let result = t.poll(&r.bridge, &p.id).unwrap();
        assert!(result.events.iter().any(|event| matches!(
            event,
            Event::Reply { text, is_final: true, .. } if text == "The release is ready."
        )));
        assert_eq!(
            r.calls().iter().filter(|args| args[0] == "ticket").count(),
            1
        );
    }

    #[test]
    fn a_lost_remote_receipt_keeps_the_original_message_in_chat() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        fs::write(r.dir.path().join("ticket-disconnect"), "").unwrap();
        let Event::Sent { id, ticket, .. } = t
            .send(&r.bridge, &p.id, &p, "Check the release status")
            .unwrap()
        else {
            panic!("expected a recorded human ask")
        };
        assert!(ticket.is_none());
        assert!(record_path(&r.bridge, &id, "route").unwrap().exists());
        assert!(t.load(&p.id).unwrap().iter().any(|event| matches!(
            event,
            Event::Posted { text, .. } if text.contains("couldn't confirm")
        )));
        assert_eq!(
            r.calls().iter().filter(|args| args[0] == "ticket").count(),
            1
        );
    }

    #[test]
    fn an_uncertain_handoff_is_not_reported_as_queued_or_retried() {
        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, "Investigate").unwrap() else {
            panic!("expected a recorded human ask")
        };
        let reply = progress(&id);
        let request = reply.text.strip_prefix(HANDOFF).unwrap();
        fs::write(r.dir.path().join("ticket-reply-unreadable"), "").unwrap();
        let first = t
            .desk_handoff(&r.bridge, &p, &p.id, &id, request, &reply)
            .unwrap()
            .unwrap();
        assert!(first.starts_with("Couldn't confirm the handoff to @fern."));
        fs::remove_file(r.dir.path().join("ticket-reply-unreadable")).unwrap();
        assert_eq!(
            t.desk_handoff(&r.bridge, &p, &p.id, &id, request, &reply)
                .unwrap()
                .unwrap(),
            first
        );
        let dispatch: Dispatch = read_json(&record_path(&r.bridge, &id, "handoff").unwrap())
            .unwrap()
            .unwrap();
        let reply_id = dispatch.completion.unwrap().reply_id;
        let replies = r.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(
            replies.join(format!("{reply_id}.md")),
            format!("<!-- yoke:helper-reply {reply_id} -->\nUnconfirmed answer."),
        )
        .unwrap();
        let snapshot = t.poll(&r.bridge, &p.id).unwrap();
        assert!(snapshot
            .events
            .iter()
            .all(|e| !matches!(e, Event::Reply { is_final: true, .. })));
        assert_eq!(
            r.calls().iter().filter(|args| args[0] == "ticket").count(),
            2
        );
    }

    #[test]
    fn a_front_desk_clocked_out_of_the_swarm_hands_the_message_to_the_lead() {
        let r = rig();
        let p = r.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        r.kitchen_cases(
            "  ticket) if [ \"$5\" = desk ]; then echo 'ERR_KITCHEN unknown cook desk; available: sous, fern.' >&2; exit 1; fi; exit 99 ;;",
        );

        let sent = t
            .send(&r.bridge, &p.id, &p, "What is the release status?")
            .unwrap();
        let Event::Sent {
            id, cook, ticket, ..
        } = &sent
        else {
            panic!("expected a recorded human ask, got {sent:?}")
        };
        assert_eq!(cook.as_deref(), None);
        assert_eq!(ticket.as_deref(), Some("t1"));
        assert!(!record_path(&r.bridge, id, "route").unwrap().exists());
        let calls = r.calls();
        let tickets: Vec<_> = calls.iter().filter(|args| args[0] == "ticket").collect();
        assert_eq!(
            tickets.iter().map(|a| a[4].as_str()).collect::<Vec<_>>(),
            ["desk", "sous"]
        );
        assert_eq!(
            t.load(&p.id)
                .unwrap()
                .iter()
                .filter(|e| matches!(e, Event::Sent { .. }))
                .count(),
            1
        );
    }

    #[test]
    fn a_message_handed_from_a_departed_desk_to_the_lead_keeps_its_chosen_id() {
        let r = rig();
        let p = r.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        r.kitchen_cases(
            "  ticket) if [ \"$5\" = desk ]; then echo 'ERR_KITCHEN unknown cook desk; available: sous, fern.' >&2; exit 1; fi; exit 99 ;;",
        );
        // Its channel is recorded under this id before it goes (`channels::send_placed`).
        let chosen = crate::store::new_id();
        let sent = t
            .send_from_host(
                &r.bridge,
                &p.id,
                &p,
                None,
                "What is the release status?",
                None,
                None,
                &[],
                true,
                Some(chosen.clone()),
            )
            .unwrap();
        assert!(
            matches!(&sent, Event::Sent { id, .. } if *id == chosen),
            "{sent:?}"
        );
        let tickets = r.calls().into_iter().filter(|a| a[0] == "ticket").count();
        assert_eq!(tickets, 2, "the desk, then the lead");
    }

    #[test]
    fn a_note_about_one_desk_doesn_t_stand_for_a_desk_whose_name_it_begins() {
        let told = away_note(&[], "sage-2", "sage-2").unwrap();
        assert!(away_note(std::slice::from_ref(&told), "sage", "sage").is_some());
        assert!(away_note(&[told], "sage-2", "sage-2").is_none());
        let told = away_note(&[], "sage", "sage").unwrap();
        assert!(away_note(std::slice::from_ref(&told), "sage-2", "sage-2").is_some());
        assert!(away_note(&[told], "sage", "sage").is_none());
    }

    #[test]
    fn the_thread_says_once_that_a_departed_front_desk_s_messages_go_to_the_lead() {
        let r = rig();
        let p = r.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let away = r.dir.path().join("desk-away");
        // While `desk-away` exists, kitchen has no cook called desk.
        r.kitchen_cases(&format!(
            "  ticket) if [ \"$5\" = desk ] && [ -e '{0}' ]; then echo 'ERR_KITCHEN unknown cook desk; available: sous.' >&2; exit 1; fi; exit 99 ;;",
            away.display()
        ));
        let notes = || {
            t.load(&p.id)
                .unwrap()
                .into_iter()
                .filter_map(|e| match e {
                    Event::Posted { file, text, .. } if file.starts_with("front-desk-away-") => {
                        Some(text)
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
        };

        fs::write(&away, "").unwrap();
        t.send(&r.bridge, &p.id, &p, "First question").unwrap();
        assert_eq!(
            notes(),
            ["desk, the front desk, has left this project's swarm. Messages go to the project lead until desk is back or another front desk is chosen in Agents."]
        );
        let last = t.load(&p.id).unwrap();
        assert!(
            matches!(&last[last.len() - 2], Event::Sent { text, .. } if text == "First question"),
            "the note follows the message it explains"
        );
        t.send(&r.bridge, &p.id, &p, "Second question").unwrap();
        assert_eq!(notes().len(), 1, "said once, not on every message");

        fs::remove_file(&away).unwrap();
        t.send(&r.bridge, &p.id, &p, "Desk is back").unwrap();
        fs::write(&away, "").unwrap();
        t.send(&r.bridge, &p.id, &p, "Gone again").unwrap();
        assert_eq!(
            notes().len(),
            2,
            "a desk that came back and left again is reported again"
        );
    }
}
