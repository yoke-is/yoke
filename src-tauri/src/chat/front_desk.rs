//! A human message can be routed to a dedicated intake cook and handed off once.
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use super::{display_name, new_replies, now_ms, private_to_host, Author, Event, Role, Threads};
use crate::agents::cook_label;
use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Reply, Result, CHIEF_OF_STAFF};
use crate::preamble::{self, Scope, GUEST};
use crate::reserved::{Reserved, MESSAGE_WAITS};
use crate::store::{read_json, write_json, Project};

pub(crate) const HANDOFF: &str = "<!-- yoke:front-desk-handoff -->";
pub(super) const RECEIPT: &str = "<!-- yoke:front-desk-receipt -->";
const AWAY: &str = "front-desk-away-";

#[derive(Serialize, Deserialize)]
struct Route {
    thread: String,
    project: String,
    cook: String,
    /// `cook` is a researcher an earlier Yoke gave the message to because the lead was busy. No
    /// new route says so; one saved before an update can still be answered after it.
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

#[derive(Clone, Serialize, Deserialize)]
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
    record_in(b.store().dir(), id, extension)
}

fn record_in(app_dir: &std::path::Path, id: &str, extension: &str) -> Result<PathBuf> {
    let id = id
        .parse::<ulid::Ulid>()
        .map_err(|_| BridgeError::Invalid("Invalid front desk message id.".into()))?;
    Ok(app_dir
        .join("front-desk")
        .join(format!("{id}.{extension}.json")))
}

pub(super) fn record_route(
    b: &KitchenBridge,
    thread: &str,
    project: &Project,
    cook: &str,
    id: &str,
) -> Result<()> {
    Ok(write_json(
        &record_path(b, id, "route")?,
        &Route {
            thread: thread.into(),
            project: project.id.clone(),
            cook: cook.into(),
            researcher: false,
        },
    )?)
}

/// The researcher an earlier Yoke gave message `id` to while the lead was busy, if it did.
pub(super) fn researcher_of(b: &KitchenBridge, id: &str) -> Option<String> {
    let route = read_json::<Route>(&record_path(b, id, "route").ok()?).ok()??;
    route.researcher.then_some(route.cook)
}

/// How long a researcher counts as taken after Yoke gives it a message: the roster can still
/// show it idle before its ticket reaches its queue.
const JUST_GIVEN: std::time::Duration = std::time::Duration::from_secs(60);

/// Researchers handed a message in the last [`JUST_GIVEN`], by the lead or by Yoke.
fn recently_given(b: &KitchenBridge) -> Vec<String> {
    let mut given = super::saved_handoff::given_since(
        b.store().dir(),
        now_ms().saturating_sub(JUST_GIVEN.as_millis() as u64),
    );
    let Ok(entries) = std::fs::read_dir(b.store().dir().join("front-desk")) else {
        return given;
    };
    let recent = |at: u64| crate::chat::now_ms().saturating_sub(at) < JUST_GIVEN.as_millis() as u64;
    let by_lead = entries.flatten().filter_map(|e| {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.ends_with(".handoff.json") {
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
    });
    given.extend(by_lead);
    given
}

/// The kitchen role of the agents a project's lead hands questions to, and the word a lead's
/// hand-off names to let Yoke choose one of them.
pub(crate) const RESEARCHER: &str = "researcher";

/// Whether `project` has a researcher its lead can hand a message to, not one reserved for one
/// person; one whose agents can't be read, or not soon enough who is reserved, has none.
pub(super) fn has_researcher(b: &KitchenBridge, project: &Project) -> bool {
    let Ok(mut roster) = b.status(project) else {
        return false;
    };
    roster.agents.retain(|a| a.role == RESEARCHER);
    if roster.agents.is_empty() {
        return false;
    }
    let host = &project.kitchen.host;
    match Reserved::read_within(b, host, MESSAGE_WAITS) {
        Ok(kept) => (roster.agents.iter()).any(|a| !kept.has(&roster.kitchen_id, &a.name)),
        Err(e) => {
            crate::applog::write(&format!("The lead gets no researcher to hand to: {e}"));
            false
        }
    }
}

/// A researcher that isn't held or paused.
fn takes_work(a: &crate::bridge::AgentState) -> bool {
    a.role == RESEARCHER && a.blocked.is_none() && a.paused.is_none()
}

/// The researcher to give a message: the lowest-numbered idle one not in `taken`, else the one
/// with the fewest tickets. Never one that is held or paused.
pub(crate) fn pick_researcher(roster: &KitchenStatus, taken: &[String]) -> Option<String> {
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
        free.min_by_key(|a| {
            let load = a.queued.unwrap_or(0) + u64::from(a.active.is_some());
            // Its ticket may not show in the roster yet, so it counts as one more.
            let given = u64::from(taken.contains(&a.name));
            (load + given, number(&a.name))
        })
    })
    .map(|a| a.name.clone())
}

/// Shown when the lead's handoff found no researcher to take the message.
const NO_RESEARCHER: &str = "No researcher could take this, so the project lead will answer it.";
/// Shown when no researcher took the lead's handoff and the lead couldn't be asked to answer.
const LEAD_UNREACHED: &str =
    "No researcher could take this, and Yoke couldn't reach the project lead. Your request is still open.";

/// Whether a message sent to `cook` (None for the project lead) is the one a route to
/// `routed` stands for.
pub(super) fn sent_to(cook: Option<&str>, routed: &str) -> bool {
    cook.unwrap_or(CHIEF_OF_STAFF) == routed
}

/// The lead handed message `id` off but no researcher took it, so it is asked to answer it;
/// false when the ask didn't go.
fn ask_lead_to_answer(b: &KitchenBridge, project: &Project, id: &str) -> bool {
    let ask = format!(
        "no researcher could take msg-{id}, which you handed off. Answer it yourself: write ~/.yoke/replies/{id}.md using a temporary file and atomic rename.{}",
        preamble::NAME_THREAD_ASK
    );
    match b.send_yoke_ask(project, CHIEF_OF_STAFF, &ask) {
        Ok(_) => true,
        Err(error) => {
            eprintln!("yoke: couldn't ask the lead to answer {id}: {error}");
            false
        }
    }
}

/// How long before an ask for the lead's answer that didn't go is tried again.
const ASK_AGAIN: std::time::Duration = std::time::Duration::from_secs(60);

/// The answer the lead owes a message a researcher left findings on, saved as
/// `<id>.follow-up.json` before they show. The message stays open until that answer.
#[derive(Serialize, Deserialize)]
struct FollowUp {
    /// The reply file the findings came in.
    findings: String,
    /// The researcher's name in the chat.
    label: String,
    /// The reply id the lead answers under: the message's own, or one just for the lead when the
    /// researcher answered in the message's, as an earlier Yoke told it to.
    answer: String,
    #[serde(default)]
    lead_asked: bool,
    /// When Yoke last tried to ask the lead, in ms.
    #[serde(default)]
    ask_tried: u64,
    /// The project whose lead records what it did about this handoff. Empty in one an earlier
    /// Yoke saved, until the lead is asked, since nothing told that lead to record it.
    #[serde(default)]
    project: String,
    #[serde(default)]
    outcome: Option<Recorded>,
}

/// What the lead recorded about a handoff. None of these says the work is done: only the task on
/// the Board does.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Recorded {
    /// Someone has the work.
    Queued,
    /// The work can't start.
    Blocked,
    /// The message needs no work.
    Nothing,
}

/// Held while a [`FollowUp`] file is read and rewritten, never while the lead is asked.
static FOLLOW_UPS: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Change the saved follow-up at `path`, if there is one.
fn change_follow_up(path: &Path, change: impl FnOnce(&mut FollowUp)) -> std::io::Result<()> {
    let _g = FOLLOW_UPS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut owed) = read_json::<FollowUp>(path)? else {
        return Ok(());
    };
    change(&mut owed);
    write_json(path, &owed)
}

/// Starts a line in which the lead records what it did about a handoff.
const RECORD: &str = "<!-- yoke:handoff ";

/// The message and outcome a record names, such as `msg-ID queued`.
fn record_of(said: &str) -> Option<(String, Recorded)> {
    let mut words = said.split_whitespace();
    let id = words.next()?;
    let id = id.strip_prefix("msg-").unwrap_or(id);
    let outcome = match words.next()? {
        "queued" => Recorded::Queued,
        "blocked" => Recorded::Blocked,
        "nothing" => Recorded::Nothing,
        _ => return None,
    };
    (id.parse::<ulid::Ulid>().is_ok() && words.next().is_none()).then(|| (id.into(), outcome))
}

/// Takes the lines that record handoffs, such as `<!-- yoke:handoff msg-ID queued -->`, from the
/// markers at the top of the lead's own answer to a message, saves each, and returns the words left
/// to show. The lines can be about earlier messages too. In an answer with no words, which the
/// person waits for, they record nothing: it stays as written and the handoff stays open. A record
/// that can't be saved never holds the words back.
pub(super) fn take_records(b: &KitchenBridge, project: &Project, text: &str) -> String {
    let mut records = Vec::new();
    // Other markers, such as the one for an answer that asks something, stay.
    let mut shown = String::new();
    let mut rest = text.trim_start();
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
    if records.is_empty() || rest.is_empty() {
        return text.into();
    }
    for (id, outcome) in records {
        let saved = record_path(b, &id, "follow-up").and_then(|path| {
            Ok(change_follow_up(&path, |owed| {
                if owed.project == project.id {
                    owed.outcome = Some(outcome);
                }
            })?)
        });
        if let Err(error) = saved {
            eprintln!("yoke: saving what the lead recorded about {id}: {error}");
        }
    }
    shown.push_str(rest);
    shown
}

/// The most open handoffs one message to the lead lists.
const OPEN_SHOWN: usize = 5;

/// The handoffs whose findings `project`'s lead has and hasn't recorded anything about, oldest
/// first, a line each.
pub(crate) fn open_handoffs(store: &Path, project: &str) -> Vec<String> {
    let mut open: Vec<(String, FollowUp)> = fs::read_dir(store.join("front-desk"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let id = name.strip_suffix(".follow-up.json")?;
            let owed = read_json::<FollowUp>(&entry.path()).ok().flatten()?;
            (owed.project == project && owed.outcome.is_none()).then(|| (id.to_string(), owed))
        })
        .collect();
    // A message's id starts with when it was sent.
    open.sort_by(|a, b| a.0.cmp(&b.0));
    let mut lines: Vec<String> = open
        .iter()
        .take(OPEN_SHOWN)
        .map(|(id, owed)| format!("msg-{id}, from @{}", owed.label))
        .collect();
    if open.len() > OPEN_SHOWN {
        lines.push(format!("And {} more.", open.len() - OPEN_SHOWN));
    }
    lines
}

/// The person cancelled message `id`, so its lead owes nothing on it.
pub(super) fn forget_follow_up(b: &KitchenBridge, id: &str) {
    if let Ok(path) = record_path(b, id, "follow-up") {
        let _g = FOLLOW_UPS.lock().unwrap_or_else(|e| e.into_inner());
        let _ = fs::remove_file(path);
    }
}

/// Save that the lead owes message `id` an answer, unless that is saved already.
fn owe_answer(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    findings: &str,
    label: &str,
    answer: String,
) -> Result<()> {
    let path = record_path(b, id, "follow-up")?;
    if read_json::<FollowUp>(&path)?.is_some() {
        return Ok(());
    }
    let follow_up = FollowUp {
        findings: findings.into(),
        label: label.into(),
        answer,
        lead_asked: false,
        ask_tried: 0,
        project: project.id.clone(),
        outcome: None,
    };
    Ok(write_json(&path, &follow_up)?)
}

/// The name to show the findings in `file` under, which `researcher` left on message `id` that an
/// earlier Yoke gave it, once the lead's answer is saved as owed.
pub(super) fn owe_answer_to_earlier(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    researcher: &str,
    file: &str,
) -> Result<String> {
    let label = crate::agents::cook_label(b, project, researcher)
        .unwrap_or_else(|_| researcher.to_string());
    owe_answer(b, project, id, file, &label, crate::store::new_id())?;
    Ok(label)
}

/// What the lead is asked once `label`'s findings on message `id`, from the reply file `findings`,
/// show: to answer under the reply id `answer`.
pub(super) fn ask_to_answer(id: &str, label: &str, findings: &str, answer: &str) -> String {
    format!(
        "@{label}'s findings on msg-{id} now show under it in the project chat, and are in ~/.yoke/replies/shown/{findings}. The message is still open and yours to answer. Read them, start or queue any work it asks for, then write your answer, with who has the work, to ~/.yoke/replies/{answer}.md using a temporary file and atomic rename."
    )
}

/// Ask the lead, once, for the answer it owes message `id`; an ask that didn't go is tried again
/// on a later poll, and none goes while everything is stopped.
fn ask_lead_to_follow_up(
    b: &KitchenBridge,
    project: &Project,
    id: &str,
    owed: FollowUp,
) -> Result<()> {
    let now = now_ms();
    if owed.lead_asked
        || now.saturating_sub(owed.ask_tried) < ASK_AGAIN.as_millis() as u64
        || crate::remote_recovery::running(b).is_err()
    {
        return Ok(());
    }
    let record = record_path(b, id, "follow-up")?;
    change_follow_up(&record, |owed| {
        owed.ask_tried = now;
        owed.project = project.id.clone();
    })?;
    let ask = format!(
        "{} Make the answer's first line {RECORD}msg-{id} queued -->, which Yoke takes out before showing it. If the work can't start, put blocked in place of queued and say why; if the message needs no work, put nothing. Until you record one of these, Yoke keeps this on your list of open handoffs.{}",
        ask_to_answer(id, &owed.label, &owed.findings, &owed.answer),
        preamble::NAME_THREAD_ASK
    );
    match b.send_yoke_ask(project, CHIEF_OF_STAFF, &ask) {
        // One that may have gone isn't sent again: the message still shows as waiting for the lead.
        Ok(_) | Err(BridgeError::Unconfirmed(_) | BridgeError::Timeout(_)) => {
            change_follow_up(&record, |owed| owed.lead_asked = true)?;
        }
        Err(error) => eprintln!("yoke: couldn't ask the lead to answer {id}: {error}"),
    }
    Ok(())
}

pub(super) fn forget_route(b: &KitchenBridge, id: &str) {
    if let Ok(path) = record_path(b, id, "route") {
        let _ = fs::remove_file(path);
    }
}

/// The route file stays in place for the life of the message. Lock it across
/// processes when publishing a reply, handing off, or cancelling.
///
/// Lock order: `take_turn` or `agent_enter` for the message (when the caller takes it), then this route lock,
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
        Event::Sent {
            id, cook: Some(c), ..
        } if c == desk && super::deliver::went(events, id) => Some(false),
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
        ), by_concierge: false, answers: None, })
}

pub(super) fn cancelled(events: &[Event], id: &str) -> bool {
    (events.iter()).any(|e| matches!(e, Event::Cancelled { id: original, .. } if original == id))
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

/// What a researcher is told above a message the lead handed it.
pub(super) const FIND_FOR_LEAD: &str = "The project lead handed you the person's original request below. Look into it and write your findings in Yoke. They show in the chat, and Yoke then asks the lead to answer from them. Leave any work it asks for, staffing, reviews and merges to the lead.";

/// Message `id`'s words `original` as an agent it was handed on to reads them, answering in the
/// reply file `reply_id`; `handed` says who handed it on and what for. `card_discussion` as in
/// [`Scope`]: only for an agent that answers the person, since whoever finds things out for the
/// lead leaves the discussion to it.
#[allow(clippy::too_many_arguments)]
pub(super) fn handed_on(
    b: &KitchenBridge,
    thread: &str,
    project: &Project,
    id: &str,
    reply_id: &str,
    author: &Author,
    context: Option<&str>,
    handed: &str,
    original: &str,
    card_discussion: bool,
) -> Result<String> {
    let scope = Scope {
        id: project.id.clone(),
        name: project.name.clone(),
        folder: project.folder.clone(),
        helper_reply: Some(reply_id.into()),
        storage: crate::storage::brief(b.store(), project)?,
        card_discussion,
        owner: b.asked_by_owner(project, author),
        next_task_script: b.next_task_script(&project.kitchen.host),
        // The lead's own answer names it, once it has the findings.
        names_thread: handed != FIND_FOR_LEAD,
        ..Scope::default()
    };
    let threads = Threads::new(b.store().dir());
    let context = super::context_for_agents(&threads, thread, context, author);
    Ok(preamble::render_with_risks(
        id,
        &scope,
        author,
        &b.store().guidelines_or_empty(),
        &preamble::with_context(context.as_deref(), &format!("{handed}\n\n{original}")),
        super::now_ms(),
        &crate::risk::for_ticket(b.store().dir()).map_err(BridgeError::Invalid)?,
    ))
}

/// Whether a front desk's helper answers message `id`, so only the desk's receipt shows from the
/// desk itself. A message the lead handed on is still answered by the lead.
pub(super) fn has_helper_slot(b: &KitchenBridge, id: &str) -> Result<bool> {
    Ok(confirmed_dispatch(b, id)?.is_some_and(|dispatch| !dispatch.lead))
}

/// Whether `reply`, one of message `id`'s files, is a request to hand it on that no poll will read:
/// the first such request decides, and a later one stays where it was written.
pub(super) fn never_read(b: &KitchenBridge, id: &str, reply: &Reply) -> bool {
    reply.text.trim_start().starts_with(HANDOFF)
        && record_path(b, id, "handoff")
            .and_then(|record| Ok(read_json::<Dispatch>(&record)?))
            .is_ok_and(|decided| decided.is_some_and(|dispatch| dispatch.file != reply.file))
}

pub(super) fn queued_helper(b: &KitchenBridge, id: &str) -> Result<Option<String>> {
    Ok(given_on(b.store().dir(), id)?.map(|(helper, _, _)| helper))
}

/// The agent message `id` was handed on to, by name, with its ticket and when, once its swarm
/// took it.
pub(super) fn given_on(
    app_dir: &std::path::Path,
    id: &str,
) -> Result<Option<(String, String, u64)>> {
    let Ok(path) = record_in(app_dir, id, "handoff") else {
        return Ok(None);
    };
    Ok(
        read_json::<Dispatch>(&path)?.and_then(|dispatch| match dispatch.outcome {
            Outcome::Queued { ticket } => Some((dispatch.helper, ticket, dispatch.at)),
            _ => None,
        }),
    )
}

/// The agent that has message `id`'s work now, if it was handed on in `project`: the helper, or
/// whoever a usage limit has moved its ticket to since.
pub(super) fn helper_now(b: &KitchenBridge, project: &str, id: &str) -> Result<Option<String>> {
    let Ok(path) = record_path(b, id, "handoff") else {
        return Ok(None);
    };
    Ok(read_json::<Dispatch>(&path)?.and_then(|dispatch| {
        let Outcome::Queued { ticket } = &dispatch.outcome else {
            return None;
        };
        let moved = crate::limit_move::ticket_route(b.store(), project, ticket);
        Some(moved.map_or(dispatch.helper, |route| route.cook))
    }))
}

pub(super) fn desk_prompt(
    b: &KitchenBridge,
    thread: &str,
    project: &Project,
    message: &Event,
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
    let threads = Threads::new(b.store().dir());
    let context = super::context_for_agents(&threads, thread, context.as_deref(), author);
    // As a rendered ticket does: the bytes stay out of the shell argument, the files are listed.
    let text = crate::chat::text_only(&preamble::with_context(context.as_deref(), &text));
    Ok(format!(
        "[Yoke front desk · message {id}]\n        {name} wrote about {scope}. {guest}{help}\n        Triage this message only. Answer quick questions yourself in Markdown. For a direct         answer, write ~/.yoke/replies/{id}.md using a temporary file and atomic rename.{}\n        For work or deeper research, select one existing helper in this project's roster using         its swarm handle. Write the following two lines to ~/.yoke/replies/{id}.1.md using a         temporary file and atomic rename. Replace example-helper with that handle.\n\n        {HANDOFF}\n        {{\"helper\":\"example-helper\"}}\n\n        Yoke tickets the helper with the person's original message and publishes the dispatch         status. End your turn after leaving the handoff. Keep reports, timers, staffing,         reviews, and merges with the project lead.\n\n        [End Yoke front desk]\n{text}",
        preamble::NAME_THREAD_ASK
    ))
}

impl Dispatch {
    /// What the person reads in the chat. `project` names the lead as its host does.
    fn receipt(&self, project: &Project) -> String {
        if self.lead {
            return match self.outcome {
                Outcome::Queued { .. } => {
                    format!(
                        "{} passed this to @{}.",
                        super::desk_label(project),
                        self.label
                    )
                }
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
        // The host's iMessage stays with the lead: its words never go into another agent's ticket.
        let private = self.load(thread)?.into_iter().find_map(|e| match &e {
            Event::Sent { id: sent, text, .. } if sent == id && private_to_host(&e) => {
                Some(text.starts_with(crate::chat::IMESSAGE_QUOTED))
            }
            _ => None,
        });
        if let Some(quoting) = private {
            let which = if quoting {
                "that quotes one of your iMessages"
            } else {
                "from your iMessages"
            };
            return Ok(Some(format!(
                "A message {which} isn't handed on to another agent. Your request is still open."
            )));
        }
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
            record_route(b, thread, project, CHIEF_OF_STAFF, id)?;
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
            return Ok((dispatch.file == reply.file).then(|| dispatch.receipt(project)));
        }
        if crate::remote_recovery::running(b).is_err() {
            return Ok(None);
        }
        let Ok(request) = serde_json::from_str::<Request>(requested.trim()) else {
            return Ok(invalid());
        };
        let mut roster = b.status(project)?;
        // One kept for one person takes no one else's message; nor does any while that can't be read.
        match Reserved::read_within(b, &project.kitchen.host, MESSAGE_WAITS) {
            Ok(kept) => (roster.agents).retain(|a| !kept.has(&roster.kitchen_id, &a.name)),
            Err(e) => {
                crate::applog::write(&format!("Handing off msg-{id}: {e}"));
                roster.agents.clear();
            }
        }
        let helper = if lead {
            // The lead names a researcher, or lets Yoke choose one.
            let chosen = if request.helper == RESEARCHER {
                pick_researcher(&roster, &recently_given(b))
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
                    return Ok(Some(dispatch.receipt(project)));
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
        let original = crate::bridge::with_library(b.store().dir(), project, thread, author, text);
        let Ok(original) = b.guest_images_for(project, author, &original) else {
            return Ok(Some(
                "Couldn't pass the picture on to the helper. Your request is still open.".into(),
            ));
        };
        let handed = if lead {
            FIND_FOR_LEAD
        } else {
            "The front desk handed you the person's original request below. Write the answer in Yoke."
        };
        let body = handed_on(
            b,
            thread,
            project,
            id,
            &reply_id,
            author,
            context.as_deref(),
            handed,
            &original,
            !lead && preamble::in_card_discussion(text),
        )?;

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
        Ok(Some(dispatch.receipt(project)))
    }

    /// Asks the lead for the answer it owes message `id` once the findings show, and publishes one
    /// written under a reply id of the lead's own, which ends the message.
    pub(super) fn poll_follow_up(
        &self,
        b: &KitchenBridge,
        project: &Project,
        thread: &str,
        id: &str,
    ) -> Result<()> {
        let Ok(record) = record_path(b, id, "follow-up") else {
            return Ok(());
        };
        let Some(owed) = read_json::<FollowUp>(&record)? else {
            return Ok(());
        };
        // An answer in the message's own reply file is read with the rest of its replies.
        let answer = if owed.answer == id {
            None
        } else {
            b.poll_replies(project, &owed.answer)?
                .into_iter()
                .find(|reply| reply.is_final)
        };
        let published = {
            let _route = lock_route(b, id)?;
            let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
            let events = self.load(thread)?;
            let shown = events.iter().any(|e| {
                matches!(e, Event::Reply { id: original, file, .. } if original == id && *file == owed.findings)
            });
            if ended(&events, id) || !shown {
                return Ok(());
            }
            match answer {
                Some(mut reply) => {
                    reply.text = take_records(b, project, &reply.text);
                    let event = Event::Reply {
                        id: id.into(),
                        at: now_ms(),
                        file: reply.file.clone(),
                        seq: None,
                        is_final: true,
                        text: crate::reply_pictures::with_notes(
                            &crate::reply_review::without_attention_markers(&reply.text),
                        ),
                        from: Some(super::desk_label(project)),
                    };
                    self.append(thread, &[event])?;
                    Some(reply.file)
                }
                None => None,
            }
        };
        if let Some(file) = published {
            if let Err(e) = b.ack_replies_for(project, &owed.answer, Some(id), &[file]) {
                eprintln!("yoke: moving the lead's answer to {id}: {e}");
            }
            return Ok(());
        }
        ask_lead_to_follow_up(b, project, id, owed)
    }

    /// A confirmed helper has an independent reply slot, but publishes into the original turn. What
    /// a researcher the lead handed the message to writes shows as a note under it, and the lead's
    /// answer ends it. Whether the message's own reply files need no look.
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
        let Some(completion) = dispatch.completion.clone() else {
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
        let answer = raw.as_ref().ok().and_then(|replies| {
            let reply = replies.iter().find(|reply| reply.is_final)?;
            let body = helper_answer(&reply.text, &marker)?;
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
                text: format!("{RECEIPT}{}", dispatch.receipt(project)),
            };
            let mut fresh = new_replies(&events, id, vec![receipt], at);
            let known = |file: &str| {
                events.iter().any(|e| {
                    matches!(e, Event::Reply { id: original, file: f, .. } if original == id && f == file)
                })
            };
            if let Some((file, text)) = answer.filter(|(file, _)| !known(file)) {
                if dispatch.lead {
                    owe_answer(b, project, id, &file, &dispatch.label, id.into())?;
                }
                let answer = Event::Reply {
                    id: id.into(),
                    at,
                    file,
                    seq: None,
                    is_final: !dispatch.lead,
                    text: crate::reply_pictures::with_notes(
                        &crate::reply_review::without_attention_markers(&text),
                    ),
                    from: Some(dispatch.label.clone()),
                };
                fresh.push(answer);
            }
            self.append(thread, &fresh)?;
            fresh
        };
        let findings = format!("{}.md", completion.reply_id);
        for event in fresh {
            if let Event::Reply { file, .. } = event {
                let reply_id = if file == findings {
                    &completion.reply_id
                } else {
                    id
                };
                // A helper's answer ends the message, which then leaves the poll: a file a failed
                // move leaves in replies/ is recorded as shown, and `sweep_desk_replies` moves it.
                if let Err(e) = b.ack_replies_for(project, reply_id, Some(id), &[file]) {
                    eprintln!("yoke: moving shown replies for {id}: {e}");
                }
            }
        }
        raw.map(|_| !dispatch.lead)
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
            match b.set_aside_late_replies(thread, &project, &late) {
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
pub(super) const REPLY_LINE: &str = "<!-- yoke:helper-reply ";
/// Shown when a helper's answer file holds nothing to show.
const EMPTY_ANSWER: &str = "_The helper's answer was empty._";

/// What a helper's final reply file shows the person, so a malformed file still ends the wait
/// instead of leaving the message open for good. A file that opens with another dispatch's reply
/// line is a replay and shows nothing.
pub(super) fn helper_answer(text: &str, marker: &str) -> Option<String> {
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
    fn the_hosts_message_reaches_the_busy_lead_and_no_researcher_unless_it_names_one() {
        let r = researcher_rig(
            r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":40}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let texts = [
            "Dragon I just updated to 0.1.32. @Mark tell me if you get a notification of this message.",
            "@Dragon why is @researcher-1 answering my message above which was to you?",
            "Let's get these issues fixed along with anything else you've found",
            "When did the last release ship?",
        ];
        for text in texts {
            let Event::Sent { cook, .. } = t.send(&r.bridge, &p.id, &p, text).unwrap() else {
                panic!("expected a recorded human ask");
            };
            assert_eq!(cook, None, "{text}");
        }
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), texts.len());
        for (body, text) in lead.iter().zip(texts) {
            assert!(body.contains(text), "{body}");
            assert!(body.contains("The message stays yours"), "{body}");
        }
        assert!(tickets_to(&r, "researcher-1").is_empty());

        // Sent to the researcher by name, it goes there.
        let host = Author::default();
        let (to, text) = (Some("researcher-1"), "Which PRs are queued?");
        t.send_from_room(&r.bridge, &p.id, &p, to, text, None, &host, true, None)
            .unwrap();
        assert!(tickets_to(&r, "researcher-1")[0].contains(text));
        assert_eq!(tickets_to(&r, "sous").len(), texts.len());
    }

    #[test]
    fn a_researcher_given_a_message_before_an_update_still_leaves_it_to_the_lead() {
        let r = researcher_rig(r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let host = Author::default();
        let (to, text) = (Some("researcher-1"), "Please fix the build.");
        let Event::Sent { id, .. } = t
            .send_from_room(&r.bridge, &p.id, &p, to, text, None, &host, true, None)
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        let route = serde_json::json!({"thread": p.id, "project": p.id, "cook": "researcher-1", "researcher": true});
        let path = record_path(&r.bridge, &id, "route").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, route.to_string()).unwrap();
        let refused = r.dir.path().join("ticket-refused");
        fs::write(&refused, "ERR_KITCHEN unknown cook sous").unwrap();
        write_reply(&r, &format!("{id}.md"), "The disk is full.");
        t.poll(&r.bridge, &p.id).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, false), ["The disk is full."]);
        assert!(reply_text(&t, &p.id, &id, true).is_empty());
        let tried = tickets_to(&r, "sous").len();
        assert!(tried > 0);

        // The lead is back a minute later, after Yoke started again: it is asked, once.
        fs::remove_file(&refused).unwrap();
        let owed = a_minute_passes(&r, &id);
        let t = Threads::new(r.bridge.store().dir());
        t.poll(&r.bridge, &p.id).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), tried + 1);
        let answer = &owed.answer;
        asked_to_follow_up(&lead[tried..], &id, &format!("{id}.md"), answer);

        // Its answer ends the message, under the name a hand-off's receipt gives a lead with none.
        write_reply(&r, &format!("{answer}.md"), "@fern is clearing it.");
        t.poll(&r.bridge, &p.id).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["@fern is clearing it."]);
        assert!(t.load(&p.id).unwrap().iter().any(|e| {
            matches!(e, Event::Reply { is_final: true, from: Some(from), .. } if from == "Concierge")
        }));
        assert_eq!(reply_text(&t, &p.id, &id, false), ["The disk is full."]);
        assert_eq!(tickets_to(&r, "sous").len(), tried + 1);

        // One the host sent the researcher by name still ends with its answer.
        let Event::Sent { id, .. } = t
            .send_from_room(&r.bridge, &p.id, &p, to, text, None, &host, true, None)
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        write_reply(&r, &format!("{id}.md"), "Done.");
        t.poll(&r.bridge, &p.id).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["Done."]);
        assert_eq!(tickets_to(&r, "sous").len(), tried + 1);
    }

    #[test]
    fn a_broken_picture_in_a_helpers_or_the_leads_answer_is_named_in_its_place() {
        let damaged = "![New board (actual)](data:image/png;base64,abcde)\n\nIt shipped.";
        let noted = "_Picture not shown: “New board (actual)” arrived damaged. Ask for it again._\n\n\nIt shipped.";

        let r = rig();
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let sent = t.send(&r.bridge, &p.id, &p, "Show me the board.");
        let Event::Sent { id, .. } = sent.unwrap() else {
            panic!("expected a recorded human ask");
        };
        let handoff = progress(&id);
        let request = handoff.text.strip_prefix(HANDOFF).unwrap();
        t.desk_handoff(&r.bridge, &p, &p.id, &id, request, &handoff)
            .unwrap();
        let pattern = regex::Regex::new(r"<!-- yoke:helper-reply ([A-Z0-9]+) -->").unwrap();
        let handed = &tickets_to(&r, "fern")[0];
        let reply_id = &pattern.captures(handed).unwrap()[1];
        let answer = format!("<!-- yoke:helper-reply {reply_id} -->\n{damaged}");
        write_reply(&r, &format!("{reply_id}.md"), &answer);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), [noted]);

        // The lead's own answer, after a researcher's findings.
        let r = researcher_rig(r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let (to, host) = (Some("researcher-1"), Author::default());
        let sent = t.send_from_room(
            &r.bridge, &p.id, &p, to, "Show me.", None, &host, true, None,
        );
        let Event::Sent { id, .. } = sent.unwrap() else {
            panic!("expected a recorded human ask");
        };
        let route = serde_json::json!({"thread": p.id, "project": p.id, "cook": "researcher-1", "researcher": true});
        let path = record_path(&r.bridge, &id, "route").unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, route.to_string()).unwrap();
        write_reply(&r, &format!("{id}.md"), "Here is what I found.");
        t.poll(&r.bridge, &p.id).unwrap();
        let record = record_path(&r.bridge, &id, "follow-up").unwrap();
        let owed = read_json::<FollowUp>(&record).unwrap().unwrap();
        assert_ne!(owed.answer, id);
        write_reply(&r, &format!("{}.md", owed.answer), damaged);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), [noted]);
    }

    /// Moves the last refused ask for the lead's answer to `id` a minute back.
    fn a_minute_passes(r: &Rig, id: &str) -> FollowUp {
        let record = record_path(&r.bridge, id, "follow-up").unwrap();
        let mut owed = read_json::<FollowUp>(&record).unwrap().unwrap();
        assert!(!owed.lead_asked);
        owed.ask_tried -= 61_000;
        write_json(&record, &owed).unwrap();
        owed
    }

    const NAME_LINE: &str = "<!-- yoke:thread-name The checkout page crashes when someone pays with an expired card -->";

    /// The one ticket in `lead` asks it to act on the findings in `file` and answer the person.
    fn asked_to_follow_up(lead: &[String], id: &str, file: &str, answer: &str) {
        let [ask] = lead else {
            panic!("expected one ticket: {lead:?}");
        };
        for part in [
            "Yoke, not a person, asks: @researcher-1's findings on msg-",
            id,
            "The message is still open and yours to answer.",
            NAME_LINE,
            "start or queue any work it asks for",
            &format!("~/.yoke/replies/shown/{file}"),
            &format!("~/.yoke/replies/{answer}.md"),
        ] {
            assert!(ask.contains(part), "no {part:?} in {ask}");
        }
        assert!(!ask.contains("No action is needed"), "{ask}");
        assert!(!ask.contains("SILENT"), "{ask}");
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
    fn a_second_quick_handoff_goes_to_the_next_idle_researcher_not_the_one_just_given_one() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":40},
            {"name":"researcher-1","role":"researcher","state":"idle","queued":0},
            {"name":"researcher-2","role":"researcher","state":"idle","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let hand = |text: &str| {
            let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, text).unwrap() else {
                panic!("expected a recorded human ask");
            };
            lead_hand_off(&r, &id);
            t.poll(&r.bridge, &p.id).unwrap();
            id
        };
        let given = || [1, 2].map(|n| tickets_to(&r, &format!("researcher-{n}")).len());
        let first = hand("When did the last release ship?");
        assert_eq!(given(), [1, 0]);
        // The roster still says both are idle; the second goes to the one not just given one.
        hand("Which PRs are queued?");
        assert_eq!(given(), [1, 1]);
        // Given one over a minute ago, the first counts as idle again.
        let record = record_path(&r.bridge, &first, "handoff").unwrap();
        let mut dispatch = read_json::<Dispatch>(&record).unwrap().unwrap();
        dispatch.at -= 61_000;
        write_json(&record, &dispatch).unwrap();
        hand("Is CI green?");
        assert_eq!(given(), [2, 1]);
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
    fn the_lead_cant_hand_the_hosts_imessage_to_a_researcher() {
        let from = crate::chat::FromImessage {
            chat: "cht_1".into(),
            message: "msg_1".into(),
            sent: None,
        };
        let quoting = format!("{} x -->\nPay it today", crate::chat::IMESSAGE_QUOTED);
        for (text, refusal) in [
            (
                crate::chat::imessage_text(&from, "My bank PIN is 4321, pay the invoice"),
                "A message from your iMessages isn't handed on to another agent. Your request is still open.",
            ),
            (
                quoting,
                "A message that quotes one of your iMessages isn't handed on to another agent. Your request is still open.",
            ),
        ] {
            let r = Rig::with_status(
                r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":0},
            {"name":"researcher-1","role":"researcher","state":"idle","queued":0}
        ]}"#,
            );
            let p = r.project("box", "chef", "/work/chef");
            let t = Threads::new(r.bridge.store().dir());
            // As Yoke sends the host's iMessage: to the lead, without intake.
            let Event::Sent { id, .. } = t
                .send_from_room(
                    &r.bridge,
                    &p.id,
                    &p,
                    None,
                    &text,
                    None,
                    &r.bridge.host_author(),
                    false,
                    None,
                )
                .unwrap()
            else {
                panic!("expected a recorded host message");
            };
            assert_eq!(tickets_to(&r, "sous").len(), 1);

            // The lead hands it off anyway: nothing reaches the researcher, and the host is told.
            lead_hand_off(&r, &id);
            t.poll(&r.bridge, &p.id).unwrap();
            assert_eq!(tickets_to(&r, "researcher-1"), Vec::<String>::new());
            assert_eq!(
                reply_text(&t, &p.id, &id, false),
                [format!("{RECEIPT}{refusal}")]
            );
        }
    }

    #[test]
    fn the_lead_hands_a_slow_question_to_a_researcher_which_answers_and_the_lead_is_asked_to_follow_up(
    ) {
        // The lead has 40 reports queued and every researcher is busy.
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":40},
            {"name":"researcher-2","role":"researcher","state":"busy","active":"q2","queued":2},
            {"name":"researcher-1","role":"researcher","state":"busy","active":"q1","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        r.bridge.store().set_chief(&p.id, "Dragon").unwrap();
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
            [format!("{RECEIPT}Dragon passed this to @researcher-1.")]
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
        // Its findings aren't the answer: the lead's names the thread.
        assert!(!handed[0].contains("yoke:thread-name"), "{}", handed[0]);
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

        // Its findings show under the message, which stays open. While everything is stopped the
        // lead isn't asked; an ask its swarm refused is tried again a minute later.
        let stopped = r.bridge.store().dir().join(crate::stop::FILE);
        fs::write(&stopped, "{}").unwrap();
        let refused = r.dir.path().join("ticket-refused");
        fs::write(&refused, "ERR_KITCHEN unknown cook sous").unwrap();
        write_reply(
            &r,
            &format!("{reply_id}.md"),
            &format!("<!-- yoke:helper-reply {reply_id} -->\nA test timed out on the build Mac."),
        );
        t.poll(&r.bridge, &p.id).unwrap();
        let findings = "A test timed out on the build Mac.";
        assert_eq!(
            reply_text(&t, &p.id, &id, false),
            [
                &format!("{RECEIPT}Dragon passed this to @researcher-1."),
                findings
            ]
        );
        assert!(reply_text(&t, &p.id, &id, true).is_empty());
        assert_eq!(tickets_to(&r, "sous").len(), 1);
        fs::remove_file(&stopped).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        fs::remove_file(&refused).unwrap();
        // The refused try is in the calls too.
        let tried = tickets_to(&r, "sous").len();
        assert!(tried > 1);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(tickets_to(&r, "sous").len(), tried);
        a_minute_passes(&r, &id);
        // A new start of Yoke picks it up from the files alone.
        let t = Threads::new(r.bridge.store().dir());
        t.poll(&r.bridge, &p.id).unwrap();
        let lead = tickets_to(&r, "sous");
        assert_eq!(lead.len(), tried + 1);
        asked_to_follow_up(&lead[tried..], &id, &format!("{reply_id}.md"), &id);
        let shown_file = format!(".yoke/replies/shown/{reply_id}.md");
        assert!(r.dir.path().join(shown_file).exists());

        // Asked once. Its answer goes under the message, wherever that was written, and ends it.
        t.poll(&r.bridge, &p.id).unwrap();
        let answer = "Known flake. @fern has the fix.";
        write_reply(&r, &format!("{id}.md"), answer);
        t.poll(&r.bridge, &p.id).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), [answer]);
        assert_eq!(reply_text(&t, &p.id, &id, false).len(), 2);
        assert_eq!(tickets_to(&r, "sous").len(), tried + 1);
        let shown: String = t
            .load(&p.id)
            .unwrap()
            .iter()
            .map(|e| format!("{e:?}"))
            .collect();
        assert!(!shown.to_lowercase().contains("front desk"), "{shown}");
    }

    /// Sends the lead a question it hands to a researcher, whose findings then show.
    fn handed_off(r: &Rig, t: &Threads, p: &Project, text: &str) -> String {
        let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, p, text).unwrap() else {
            panic!("expected a recorded human ask");
        };
        lead_hand_off(r, &id);
        t.poll(&r.bridge, &p.id).unwrap();
        let handed = tickets_to(r, "researcher-1");
        let slot = regex::Regex::new(r"<!-- yoke:helper-reply ([A-Z0-9]+) -->")
            .unwrap()
            .captures(handed.last().unwrap())
            .unwrap()[1]
            .to_string();
        write_reply(
            r,
            &format!("{slot}.md"),
            &format!("<!-- yoke:helper-reply {slot} -->\nThe disk is full."),
        );
        t.poll(&r.bridge, &p.id).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        id
    }

    const OPEN: &str = "- Handoffs still open:";

    /// The open handoffs listed in the next message the lead gets.
    fn listed(r: &Rig, t: &Threads, p: &Project, text: &str) -> Vec<String> {
        t.send(&r.bridge, &p.id, p, text).unwrap();
        let tickets = tickets_to(r, "sous");
        let (head, _) = tickets
            .last()
            .unwrap()
            .split_once("[End of Yoke preamble")
            .unwrap();
        let Some((_, open)) = head.split_once(OPEN) else {
            return Vec::new();
        };
        open.lines()
            .filter_map(|line| line.strip_prefix("  - "))
            .map(str::to_string)
            .collect()
    }

    fn posted(t: &Threads, thread: &str) -> Vec<String> {
        t.load(thread)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e {
                Event::Posted { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    fn write_post(r: &Rig, t: &Threads, p: &Project, file: &str, text: &str) {
        let outbox = r.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&outbox).unwrap();
        fs::write(outbox.join(file), text).unwrap();
        t.outbox_while(&r.bridge, &p.id, &|| true).unwrap();
        // Read and put away, whatever it showed.
        assert!(outbox.join("sent").join(file).exists());
    }

    const IDLE_LEAD: &str = r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#;

    #[test]
    fn the_leads_answer_records_who_has_the_work_and_the_handoff_leaves_its_list() {
        let r = researcher_rig(IDLE_LEAD);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let id = handed_off(&r, &t, &p, "Please fix the build.");
        let ask = tickets_to(&r, "sous").pop().unwrap();
        assert!(
            ask.contains(&format!("<!-- yoke:handoff msg-{id} queued -->")),
            "{ask}"
        );
        let open = listed(&r, &t, &p, "Anything else?");
        assert_eq!(open, [format!("msg-{id}, from @researcher-1")]);

        write_reply(
            &r,
            &format!("{id}.md"),
            &format!("<!-- yoke:handoff msg-{id} queued -->\n@fern has it."),
        );
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), ["@fern has it."]);
        assert!(listed(&r, &t, &p, "Thanks.").is_empty());
    }

    #[test]
    fn an_answer_that_also_names_the_thread_records_the_handoff_and_keeps_the_name() {
        let r = researcher_rig(IDLE_LEAD);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let id = handed_off(&r, &t, &p, "Please fix the build.");
        let words = format!("@fern has it.\n{NAME_LINE}");
        write_reply(
            &r,
            &format!("{id}.md"),
            &format!("<!-- yoke:handoff msg-{id} queued -->\n{words}"),
        );
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true), [words]);
        assert!(listed(&r, &t, &p, "Thanks.").is_empty());

        // With no words between the two lines, it records nothing.
        let id = handed_off(&r, &t, &p, "Please fix the tests.");
        let bare = format!("<!-- yoke:handoff msg-{id} queued -->\n{NAME_LINE}");
        write_reply(&r, &format!("{id}.md"), &bare);
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(
            listed(&r, &t, &p, "Thanks again."),
            [format!("msg-{id}, from @researcher-1")]
        );
    }

    #[test]
    fn an_answer_that_records_nothing_shows_and_only_a_later_answer_of_the_leads_closes_its_handoff(
    ) {
        let r = researcher_rig(IDLE_LEAD);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let first = handed_off(&r, &t, &p, "Please fix the build.");
        let second = handed_off(&r, &t, &p, "Is the disk full?");
        for id in [&first, &second] {
            write_reply(&r, &format!("{id}.md"), "The disk is full.");
        }
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &first, true), ["The disk is full."]);
        // After Yoke starts again too.
        let t = Threads::new(r.bridge.store().dir());
        let open = listed(&r, &t, &p, "One");
        assert_eq!(open.len(), 2, "{open:?}");
        assert!(open[0].contains(&first) && open[1].contains(&second));

        // A post in the outbox closes nothing.
        let record = format!("<!-- yoke:handoff msg-{first} blocked -->");
        write_post(
            &r,
            &t,
            &p,
            "a.md",
            &format!("{record}\nThe build Mac is off."),
        );
        assert_eq!(posted(&t, &p.id).len(), 1);
        assert_eq!(listed(&r, &t, &p, "Two").len(), 2);

        // Nor does an agent that isn't the lead, answering a message of its own.
        let (host, to) = (Author::default(), Some("fern"));
        let Event::Sent { id, .. } = t
            .send_from_room(&r.bridge, &p.id, &p, to, "Hi", None, &host, true, None)
            .unwrap()
        else {
            panic!("expected a recorded human ask");
        };
        write_reply(&r, &format!("{id}.md"), &format!("{record}\nHello."));
        t.poll(&r.bridge, &p.id).unwrap();
        assert_eq!(reply_text(&t, &p.id, &id, true).len(), 1);
        assert_eq!(listed(&r, &t, &p, "Three").len(), 2);

        let answer = |text: &str| {
            let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, "And now?").unwrap() else {
                panic!("expected a recorded human ask");
            };
            write_reply(&r, &format!("{id}.md"), text);
            t.poll(&r.bridge, &p.id).unwrap();
            reply_text(&t, &p.id, &id, true).pop().unwrap()
        };
        // Saying it is blocked without saying why records nothing.
        answer(&record);
        assert_eq!(listed(&r, &t, &p, "Four").len(), 2);

        // The lead's next answer records both, and another marker beside them stays with it.
        let needs = "<!-- yoke:needs-answer -->";
        let why = "The build Mac is off. Turn it on?";
        let nothing = format!("<!-- yoke:handoff msg-{second} nothing -->");
        let shown = answer(&format!("{record}\n{nothing}\n{needs}\n{why}"));
        assert!(shown.contains(needs) && shown.ends_with(why), "{shown}");
        assert!(!shown.contains("yoke:handoff"), "{shown}");
        assert!(listed(&r, &t, &p, "Five").is_empty());
    }

    #[test]
    fn a_cancelled_message_leaves_the_leads_open_handoffs() {
        let r = researcher_rig(IDLE_LEAD);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let id = handed_off(&r, &t, &p, "Please fix the build.");
        assert_eq!(listed(&r, &t, &p, "One").len(), 1);
        t.cancel_one(&r.bridge, &p.id, &id, None, None).unwrap();
        t.poll(&r.bridge, &p.id).unwrap();
        assert!(listed(&r, &t, &p, "Two").is_empty());
    }

    #[test]
    fn the_lead_is_told_of_five_open_handoffs_and_how_many_more_in_its_own_project_only() {
        let r = researcher_rig(IDLE_LEAD);
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let dir = r.bridge.store().dir().join("front-desk");
        fs::create_dir_all(&dir).unwrap();
        let save = |n: usize, project: Option<&str>| {
            let mut owed = serde_json::json!({
                "findings": format!("F{n}.md"), "label": "researcher-1", "answer": "A",
                "lead_asked": true
            });
            if let Some(project) = project {
                owed["project"] = project.into();
            }
            let file = format!("01K0000000000000000000000{n}.follow-up.json");
            fs::write(dir.join(file), owed.to_string()).unwrap();
        };
        // One an earlier Yoke saved, whose lead was never told to record it, and another project's.
        save(0, None);
        save(1, Some("another"));
        for n in (2..9).rev() {
            save(n, Some(&p.id));
        }
        let mut expected: Vec<String> = (2..7)
            .map(|n| format!("msg-01K0000000000000000000000{n}, from @researcher-1"))
            .collect();
        expected.push("And 2 more.".into());
        assert_eq!(listed(&r, &t, &p, "Hi"), expected);

        // Only the lead's messages list them.
        let host = Author::default();
        let to = Some("fern");
        t.send_from_room(&r.bridge, &p.id, &p, to, "Hi", None, &host, true, None)
            .unwrap();
        assert!(!tickets_to(&r, "fern")[0].contains(OPEN));
    }

    #[test]
    fn a_lead_with_no_name_is_called_concierge_when_it_hands_a_message_off() {
        let r = Rig::new();
        let mut p = r.project("box", "chef", "/work/chef");
        let dispatch = Dispatch {
            file: "m.1.md".into(),
            helper: "researcher-1".into(),
            label: "researcher-1".into(),
            outcome: Outcome::Queued {
                ticket: "t1".into(),
            },
            completion: None,
            lead: true,
            at: 0,
            lead_asked: false,
        };
        p.chief = " ".into();
        assert_eq!(
            dispatch.receipt(&p),
            "Concierge passed this to @researcher-1."
        );
    }

    #[test]
    fn a_cancel_names_the_agent_a_usage_limit_moved_the_researchers_work_to() {
        for moved in [false, true] {
            let r = Rig::with_status(
                r#"{"kitchen_id":"i1","agents":[
                {"name":"sous","role":"sous","state":"idle","queued":0},
                {"name":"researcher-1","role":"researcher","state":"idle","queued":0}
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
            let record = record_path(&r.bridge, &id, "handoff").unwrap();
            let given = read_json::<Dispatch>(&record).unwrap().unwrap();
            let Outcome::Queued { ticket } = given.outcome else {
                panic!("the researcher has it");
            };
            if moved {
                let route = crate::limit_move::TicketRoute {
                    ticket: "after-the-move".into(),
                    cook: "fern".into(),
                    at: now_ms(),
                };
                crate::limit_move::record_ticket_move(r.bridge.store(), &p.id, &ticket, route)
                    .unwrap();
            }
            t.cancel(&r.bridge, &p.id, &id).unwrap();
            let calls = r.calls();
            let notice = &calls.iter().rfind(|c| c[0] == "ticket").unwrap().join(" ");
            let has_it = if moved { "fern" } else { "researcher-1" };
            assert!(
                notice.contains(&format!("Tell {has_it} to drop it")),
                "{notice}"
            );
        }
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
        assert!(lead[1].contains(NAME_LINE), "{}", lead[1]);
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
    fn a_researcher_reserved_for_one_person_is_handed_no_one_elses_question() {
        for (unreadable, said, given) in [
            (false, "Dragon passed this to @researcher-2.", 1),
            (
                true,
                "No researcher could take this, so the project lead will answer it.",
                0,
            ),
        ] {
            let r = researcher_rig(r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#);
            let p = r.project("box", "chef", "/work/chef");
            r.bridge.store().set_chief(&p.id, "Dragon").unwrap();
            let t = Threads::new(r.bridge.store().dir());
            let Event::Sent { id, .. } = t
                .send(&r.bridge, &p.id, &p, "Why did the build fail?")
                .unwrap()
            else {
                panic!("expected a recorded human ask");
            };
            // researcher-1 is the idle one, so it would be chosen.
            let dir = r.dir.path().join(".yoke/reserved");
            if unreadable {
                fs::create_dir_all(dir.parent().unwrap()).unwrap();
                fs::write(&dir, "").unwrap();
                assert!(!has_researcher(&r.bridge, &p));
            } else {
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join("i1.researcher-1"), "m1").unwrap();
                assert!(has_researcher(&r.bridge, &p));
                fs::write(dir.join("i1.researcher-2"), "m1").unwrap();
                assert!(!has_researcher(&r.bridge, &p));
                fs::remove_file(dir.join("i1.researcher-2")).unwrap();
            }
            lead_hand_off(&r, &id);
            t.poll(&r.bridge, &p.id).unwrap();
            assert_eq!(
                reply_text(&t, &p.id, &id, false),
                [format!("{RECEIPT}{said}")]
            );
            assert!(tickets_to(&r, "researcher-1").is_empty());
            assert_eq!(tickets_to(&r, "researcher-2").len(), given);
        }
    }

    #[test]
    fn a_message_waits_only_briefly_to_learn_who_is_reserved_for_one_person() {
        let r = researcher_rig(r#"{"name":"sous","role":"sous","state":"idle","queued":0}"#);
        let p = r.project("box", "chef", "/work/chef");
        assert!(has_researcher(&r.bridge, &p));
        // The Mac answers everything else at once.
        let ssh = r.dir.path().join("ssh");
        let script = fs::read_to_string(&ssh).unwrap();
        let host = "host=\"$1\"\n";
        assert_eq!(script.matches(host).count(), 1);
        // A script comes on stdin: read, then given back.
        let slow = format!(
            "{host}said=$(cat); case \"$said\" in *yoke/reserved*) exec sleep 60 ;; esac\nprintf '%s\\n' \"$said\" >\"$0.in\"; exec <\"$0.in\"\n"
        );
        fs::write(&ssh, script.replacen(host, &slow, 1)).unwrap();
        let asked = Instant::now();
        assert!(!has_researcher(&r.bridge, &p));
        let took = asked.elapsed();
        assert!(took >= Duration::from_secs(5), "it was asked: {took:?}");
        assert!(took < Duration::from_secs(20), "{took:?}");
    }

    #[test]
    fn with_every_researcher_busy_one_just_given_a_message_counts_one_ticket_busier() {
        let taken = ["researcher-1".to_string(), "researcher-3".to_string()];
        let roster = crate::bridge::parse_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"researcher-1","role":"researcher","state":"busy","active":"q1","queued":0},
            {"name":"researcher-2","role":"researcher","state":"busy","active":"q2","queued":0}
        ]}"#,
        )
        .unwrap();
        assert_eq!(
            pick_researcher(&roster, &taken).as_deref(),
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
        r.bridge.publish_keep_busy(&p.kitchen.host).unwrap();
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
        assert!(
            body.contains(&format!("`{}`", crate::keep_busy::PULL_LINE)),
            "the helper's Mac has the next-task script, so its ticket names it"
        );
        // Whichever of the two answers names the thread.
        for ticket in &tickets {
            assert!(ticket[5].contains(NAME_LINE), "{}", ticket[5]);
        }
    }

    #[test]
    fn a_helper_handed_an_owners_message_at_yolo_is_told_their_merges_follow_the_threshold() {
        use crate::room::RoomRole;
        for (role, then, merges) in [
            (RoomRole::Owner, "", true),
            (RoomRole::Collaborator, "", false),
            (RoomRole::Owner, "removed, unsaved", false),
            (RoomRole::Owner, "left, unchecked", false),
            (RoomRole::Owner, "left, unchecked, still listed", true),
        ] {
            let r = rig();
            let p = r.project("box", "chef", "/work/chef");
            let dir = r.bridge.store().dir();
            let yolo = crate::risk::Definitions {
                autonomy: Some(crate::risk::Autonomy::Yolo),
                ask_before_merging_at: crate::risk::Level::VeryHigh,
                ..Default::default()
            };
            crate::risk::save(dir, &yolo).unwrap();
            let mut room = crate::room::new_room(&p.id, "https://relay.invalid", "r1", "org", 0);
            room.members.push(crate::room::Member {
                id: "member-a".into(),
                name: "Fran".into(),
                admitted: true,
                role,
                ..Default::default()
            });
            let mut room = crate::room::HostRoom::new(dir, room).unwrap();
            let relay = crate::room::tests::FakeMembers(room.room.members.clone());
            room.refresh(&relay).unwrap();
            let t = Threads::new(dir);
            r.bridge.set_front_desk(&p, Some("desk")).unwrap();
            let fran = Author::guest("member-a", "Fran");
            let text = "Fix the typo and merge it.";
            let Event::Sent { id, .. } = t
                .send_intake_with(&r.bridge, &p.id, &p, text, None, &fran)
                .unwrap()
            else {
                panic!("expected a recorded human ask")
            };
            if then == "removed, unsaved" {
                // Removed while the desk has their message, and the save fails: the file still
                // says they are a let-in Owner.
                let blocked = crate::room::path(dir, &p.id).with_extension("tmp");
                fs::create_dir(&blocked).unwrap();
                room.revoke("member-a", &relay).unwrap();
                let left = crate::room::HostRoom::load(dir, &p.id).unwrap().unwrap();
                assert!(left.room.members[0].admitted && left.room.revoked.is_empty());
            }
            if then.starts_with("left") {
                // The relay says they left, and its member list can't be read to check.
                let down = crate::room::tests::FakeMembers(vec![]);
                let sous = crate::room::tests::FakeSous::default();
                for seq in [1, 2] {
                    let member = if seq == 1 { "member-a" } else { "someone-else" };
                    let frame = serde_json::json!({"v": 1, "seq": seq, "from": "relay",
                        "type": "member", "body": "", "member": member, "left": true});
                    room.on_frame(serde_json::from_value(frame).unwrap(), &sous, &down);
                }
                let saved = crate::room::HostRoom::load(dir, &p.id).unwrap().unwrap();
                assert!(saved.room.last_seq == 2 && saved.room.members[0].admitted);
                if merges {
                    room.refresh(&relay).unwrap();
                }
            }
            let reply = progress(&id);
            write_reply(&r, &reply.file, &reply.text);
            t.poll(&r.bridge, &p.id).unwrap();
            let never = "never authorizes queueing or merging a PR";
            // The desk only passes work on and has no merge policy to follow.
            assert!(tickets_to(&r, "desk")[0].contains(never), "{role:?} {then}");
            let handed = &tickets_to(&r, "fern")[0];
            assert_eq!(handed.contains("They are an Admin"), merges, "{handed}");
            assert_eq!(handed.contains(never), !merges, "{handed}");
        }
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
        assert_eq!(crate::chat::shown(&t.load(&p.id).unwrap()).len(), 1);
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
        let got = crate::chat::shown(&restarted.poll(&r.bridge, &p.id).unwrap().events);
        assert_eq!(got.len(), 2);
        assert!(
            matches!(&got[1], Event::Reply { id: original, text, is_final: false, .. }
            if original == &id && text.ends_with("Queued with @Fern Helper."))
        );

        fs::write(replies.join(&file), &text).unwrap();
        std::thread::scope(|scope| {
            let other = scope.spawn(|| t.poll(&r.bridge, &p.id).unwrap());
            restarted.poll(&r.bridge, &p.id).unwrap();
            other.join().unwrap();
        });
        let events = crate::chat::shown(&restarted.load(&p.id).unwrap());
        assert_eq!(events.len(), 3);
        let answer = serde_json::to_value(&events[2]).unwrap();
        assert_eq!(answer["id"], id);
        assert_eq!(answer["from"], "Fern Helper");
        assert_eq!(answer["text"], "The release is ready.");
        assert_eq!(answer["is_final"], true);
        assert_eq!(
            fs::read_to_string(replies.join("shown").join(format!("{file}.msg")))
                .unwrap()
                .trim(),
            format!("msg-{id}")
        );

        fs::write(replies.join(&file), &text).unwrap();
        let polled = t.poll(&r.bridge, &p.id).unwrap().events;
        assert_eq!(crate::chat::shown(&polled).len(), 3);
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
        let last = crate::chat::shown(&t.load(&p.id).unwrap());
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

    const CARD_BRIEF: &str = "posted in a card's Discussion";

    #[test]
    fn a_discussion_post_the_busy_lead_gets_carries_the_card_brief_and_an_ordinary_one_does_not() {
        for (text, briefed) in [
            ("re: epic-x1 grill this plan", true),
            ("When did the last release ship?", false),
        ] {
            let r = researcher_rig(
                r#"{"name":"sous","role":"sous","state":"busy","active":"ops","queued":40}"#,
            );
            let p = r.project("box", "chef", "/work/chef");
            let t = Threads::new(r.bridge.store().dir());
            t.send(&r.bridge, &p.id, &p, text).unwrap();
            let sent = tickets_to(&r, "sous");
            assert_eq!(sent.len(), 1, "{text}");
            assert_eq!(sent[0].contains(CARD_BRIEF), briefed, "{}", sent[0]);
            assert!(tickets_to(&r, "researcher-1").is_empty(), "{text}");
        }
    }

    /// The lead takes `text` and hands it to a researcher; what that one is sent.
    fn handed_by_the_lead(text: &str) -> String {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"busy","active":"ops","queued":40},
            {"name":"researcher-1","role":"researcher","state":"busy","active":"q1","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, text).unwrap() else {
            panic!("expected a recorded human ask");
        };
        assert!(!tickets_to(&r, "sous")[0].is_empty());
        lead_hand_off(&r, &id);
        t.poll(&r.bridge, &p.id).unwrap();
        let handed = tickets_to(&r, "researcher-1");
        assert_eq!(handed.len(), 1);
        handed[0].clone()
    }

    #[test]
    fn a_discussion_post_the_lead_hands_off_leaves_the_discussion_to_the_lead() {
        // The lead, whose own ticket has the brief, holds the discussion with the person.
        let handed = handed_by_the_lead("re: task-x1.2 brainstorm this");
        assert!(handed.contains("re: task-x1.2 brainstorm this"), "{handed}");
        assert!(!handed.contains(CARD_BRIEF), "{handed}");
    }

    #[test]
    fn a_discussion_post_a_front_desk_hands_off_carries_the_card_brief() {
        for (text, briefed) in [
            ("re: task-x1.2 brainstorm this", true),
            ("Check the release status.", false),
        ] {
            let r = rig();
            let p = r.project("box", "chef", "/work/chef");
            let t = Threads::new(r.bridge.store().dir());
            r.bridge.set_front_desk(&p, Some("desk")).unwrap();
            let Event::Sent { id, .. } = t.send(&r.bridge, &p.id, &p, text).unwrap() else {
                panic!("expected a recorded human ask");
            };
            let handoff = progress(&id);
            let request = handoff.text.strip_prefix(HANDOFF).unwrap();
            t.desk_handoff(&r.bridge, &p, &p.id, &id, request, &handoff)
                .unwrap();
            let handed = tickets_to(&r, "fern");
            assert_eq!(handed.len(), 1, "{text}");
            assert_eq!(handed[0].contains(CARD_BRIEF), briefed, "{}", handed[0]);
        }
    }

    #[test]
    fn a_discussion_post_the_idle_lead_takes_itself_carries_the_card_brief() {
        let r = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[
            {"name":"sous","role":"sous","state":"idle","queued":0}
        ]}"#,
        );
        let p = r.project("box", "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        t.send(&r.bridge, &p.id, &p, "re: epic-x1 grill this plan")
            .unwrap();
        let sent = tickets_to(&r, "sous");
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains(CARD_BRIEF), "{}", sent[0]);
    }
}
