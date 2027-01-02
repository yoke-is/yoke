//! Auto-retire's last look at an idle agent. The window keeps the clock (`src/autoRetire.ts`) and
//! knows which projects opted in; this decides whether the agent is finished. One with a job still
//! running, a task in progress or an open pull request is not, however long it has been idle. Nor
//! is one that `Threads::holds_message` says a person's message waits for, for up to a day, or one
//! for which any of these can't be read. A build agent is also kept while the work order has a task
//! it could take. The swarm's lead is told of each retirement.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::beads::{self, Bead};
use crate::bridge::{AgentState, BridgeError, KitchenBridge, Result, CHIEF_OF_STAFF};
use crate::chat::{AgentActivity, Event, Threads};
use crate::pull_requests::OpenPr;
use crate::store::Project;

/// What a look at an idle agent came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Look {
    Retired,
    /// Not finished, or it can't be told: left alone and looked at again later.
    Waiting,
}

/// The swarm runtime ends a turn's report with this when jobs the agent started still run.
const RUNNING: &str = "\nBackground work remains: [";
const RUNNING_END: &str = "these tasks are not awaited.";

pub(crate) fn left_running(report: &str) -> bool {
    let report = report
        .strip_suffix(crate::chat::OBSERVED_NOTE)
        .unwrap_or(report);
    report.contains(RUNNING) && report.trim_end().ends_with(RUNNING_END)
}

/// Whether the swarm runtime filed `report` because something the agent runs waits at a permission
/// prompt, as in "Claude blocked, needs approval: Bash". It says nothing about the agent's jobs.
pub(crate) fn at_prompt(report: &str) -> bool {
    report
        .split_once(" blocked, needs approval: ")
        .is_some_and(|(runtime, _)| !runtime.contains(char::is_whitespace))
}

/// Whether `cook`'s last report of its own says jobs it started still run ([`at_prompt`] ones are
/// passed over). An earlier agent of its name that left doesn't count.
fn has_job_running(history: &[Event], cook: &str) -> bool {
    history
        .iter()
        .rev()
        .find_map(|e| match e {
            Event::AgentChat {
                activity: Some(AgentActivity::Report),
                from,
                text,
                ..
            } if from.name == cook && !at_prompt(text) => Some(left_running(text)),
            Event::AgentChat {
                activity: Some(AgentActivity::Hired | AgentActivity::ClockedOut),
                to,
                ..
            } if to.name == cook => Some(false),
            _ => None,
        })
        .unwrap_or(false)
}

/// The names an agent signs its work with: its own and the one the person gave it, alone or with
/// something in front, such as its Mac's name (`imac-ph-74` for `ph-74`).
struct Names {
    own: Vec<String>,
    /// The swarm's other agents, whose names can end in this one's.
    others: Vec<String>,
}

impl Names {
    fn signed(&self, by: &str) -> bool {
        let by = by.trim().to_lowercase();
        self.own.contains(&by)
            || !self.others.contains(&by)
                && self.own.iter().any(|own| {
                    by.strip_suffix(own.as_str())
                        .is_some_and(|front| front.ends_with(|c: char| !c.is_alphanumeric()))
                })
    }

    /// Whether a branch is named for it, as in `ph-74/fix`, or `ph74/fix`.
    fn branch(&self, head: &str) -> bool {
        let Some((by, _)) = head.split_once('/') else {
            return false;
        };
        let bare = |s: &str| -> String { s.chars().filter(|c| c.is_alphanumeric()).collect() };
        let squeezed = bare(&by.to_lowercase());
        self.signed(by)
            || !self.others.iter().any(|o| bare(o) == squeezed)
                && self.own.iter().any(|own| bare(own) == squeezed)
    }
}

/// The pull request numbers `text` names, as `#12` or in an address.
fn numbers(text: &str) -> Vec<u64> {
    text.match_indices('#')
        .chain(text.match_indices("/pull/"))
        .filter_map(|(at, mark)| {
            let rest = &text[at + mark.len()..];
            let end = rest
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(rest.len());
            rest[..end].parse().ok()
        })
        .collect()
}

/// The pull requests `cook` has named in the project's chat since it joined, its answers to people
/// included. `moved` is the tickets that moves gave it: their messages were first sent to another agent.
fn named(history: &[Event], cook: &str, moved: &BTreeSet<String>) -> Vec<u64> {
    let asked: HashSet<&str> = history
        .iter()
        .filter_map(|e| match e {
            Event::Sent {
                id,
                cook: to,
                ticket,
                ..
            } if to.as_deref() == Some(cook)
                || ticket.as_ref().is_some_and(|t| moved.contains(t)) =>
            {
                Some(id.as_str())
            }
            Event::AskedAgain {
                id,
                ticket: Some(t),
                ..
            }
            | Event::Delivery {
                id,
                ticket: Some(t),
                ..
            } if moved.contains(t) => Some(id.as_str()),
            _ => None,
        })
        .collect();
    let mut named = Vec::new();
    for e in history.iter().rev() {
        match e {
            Event::AgentChat {
                activity: Some(AgentActivity::Hired | AgentActivity::ClockedOut),
                to,
                ..
            } if to.name == cook => break,
            Event::AgentChat { from, text, .. } if from.name == cook => named.extend(numbers(text)),
            Event::Reply { id, text, .. } if asked.contains(id.as_str()) => {
                named.extend(numbers(text))
            }
            _ => {}
        }
    }
    named
}

/// How long another Mac's Board is waited for.
const AWAY_TIMEOUT: Duration = Duration::from_secs(20);

/// How long another Mac's Board counts as read, under the shortest wait so that a task its agent
/// took before going idle shows; and how long one that couldn't be read is left alone.
const AWAY_FRESH: Duration = Duration::from_secs(60);
const AWAY_RETRY: Duration = Duration::from_secs(5 * 60);

/// Whether a tracker read failed because the project has none.
fn no_tracker(e: &BridgeError) -> bool {
    matches!(e, BridgeError::Failed(why) | BridgeError::Parse(why) if why.contains("no beads database"))
}

/// A Board, None when it can't be read. Another Mac's is kept for a moment, so a look at each of
/// several agents doesn't wait on the same Mac again.
fn board(b: &KitchenBridge, p: &Project, timeout: Option<Duration>) -> Option<Vec<Bead>> {
    type Read = (Instant, Option<Vec<Bead>>);
    static AWAY: Mutex<Option<HashMap<String, Read>>> = Mutex::new(None);
    // A poisoned lock still holds whole entries: each is written in one insert.
    let lock = || AWAY.lock().unwrap_or_else(|e| e.into_inner());
    if !p.is_local() {
        if let Some((at, read)) = lock().get_or_insert_default().get(&p.id) {
            // One the agent works from is tried again each time.
            let fresh = match (read, timeout) {
                (Some(_), _) => AWAY_FRESH,
                (None, Some(_)) => AWAY_RETRY,
                (None, None) => Duration::ZERO,
            };
            if at.elapsed() < fresh {
                return read.clone();
            }
        }
    }
    let read = match timeout {
        Some(timeout) => beads::list_within(b, p, timeout),
        None => beads::list(b, p),
    };
    let read = match read {
        Ok(board) => Some(board),
        Err(e) if no_tracker(&e) => Some(Vec::new()),
        Err(e) => {
            let why = format!("Reading {}'s Board to see who is finished: {e}", p.name);
            crate::applog::write(&why);
            None
        }
    };
    if !p.is_local() {
        let kept = (Instant::now(), read.clone());
        lock().get_or_insert_default().insert(p.id.clone(), kept);
    }
    read
}

/// The unfinished tasks `names` has on every Board Yoke knows, since an agent may work from
/// another project's. None when one on the agent's own Mac, where its tracker is, can't be read.
fn tasks(b: &KitchenBridge, project: &Project, names: &Names) -> Option<Vec<Bead>> {
    let all = b.store().load_projects().ok()?.unwrap_or_default();
    // One with no folder has no Board.
    let others = (all.iter()).filter(|p| p.id != project.id && !p.folder.is_empty());
    let mut mine = Vec::new();
    for p in std::iter::once(project).chain(others) {
        let here = p.kitchen.host == project.kitchen.host;
        let board = match board(b, p, (!here).then_some(AWAY_TIMEOUT)) {
            Some(board) => board,
            None if here => return None,
            None => continue,
        };
        mine.extend(board.into_iter().filter(|t| {
            t.status != "closed"
                && t.issue_type != "epic"
                && t.assignee.as_deref().is_some_and(|a| names.signed(a))
        }));
    }
    // Two projects can show one tracker.
    mine.sort_by(|a, b| a.id.cmp(&b.id));
    mine.dedup_by(|a, b| a.id == b.id);
    Some(mine)
}

/// Whether `agent` is one the idle check hands work to (`keep_busy`) and the work order has a task
/// it would claim. A work order that can't be read may have one.
fn has_work_to_take(b: &KitchenBridge, project: &Project, agent: &AgentState) -> bool {
    // An older swarm leaves the count out; the idle check reads that as none.
    let agent = AgentState {
        queued: agent.queued.or(Some(0)),
        ..agent.clone()
    };
    if agent.name.starts_with("improver") || !crate::autoscale::free(&agent) {
        return false;
    }
    match beads::ready_work(b, project) {
        Ok(ready) => crate::autoscale::ready(&ready) > 0,
        Err(e) if no_tracker(&e) => false,
        Err(e) => {
            crate::applog::write(&format!(
                "Reading {}'s work order to see who is finished: {e}",
                project.name
            ));
            true
        }
    }
}

fn idle_for(ms: u64) -> String {
    let m = ms / 60_000;
    match (m / 60, m % 60) {
        (0, m) => format!("{m} min"),
        (h, 0) => format!("{h} h"),
        (h, m) => format!("{h} h {m} min"),
    }
}

/// What the lead is told, naming each task still assigned to `cook` by its display id and title.
fn news(cook: &str, idle: u64, left: &[Bead]) -> String {
    let held = if left.is_empty() {
        "It had no unfinished tasks".to_string()
    } else {
        let named: Vec<String> = left
            .iter()
            .map(|t| {
                let title = t.title.split_whitespace().collect::<Vec<_>>().join(" ");
                let id = t.id.rsplit('-').next().unwrap_or(&t.id);
                format!("task-{id} ({title}), {}", t.status)
            })
            .collect();
        format!("Still assigned to it: {}", named.join("; "))
    };
    format!(
        "Yoke retired {cook}, idle for {}. {held}. Yoke found no open pull request or running job of its.",
        idle_for(idle)
    )
}

/// Tells the swarm's lead that `cook` is gone. It already is, so a failure is only recorded.
fn tell_lead(b: &KitchenBridge, threads: &Threads, project: &Project, text: &str) {
    let recorded = match b.send_notice(project, CHIEF_OF_STAFF, text) {
        Ok(ticket) => threads.record_notice(project, Some(CHIEF_OF_STAFF), ticket, text),
        Err(e) => {
            crate::applog::write(&format!("Telling the lead about a retirement: {e}"));
            let said = match e {
                BridgeError::Unconfirmed(_) => "Yoke may not have told the Concierge",
                _ => "Yoke couldn't tell the Concierge",
            };
            threads.record_notice(project, None, None, &format!("{said}: {text}"))
        }
    };
    if let Err(e) = recorded {
        crate::applog::write(&format!("Recording a retirement: {e}"));
    }
}

/// Retire `cook`, idle for `idle` ms, if it is finished, and tell its lead. `open_prs` reads the
/// open pull requests of the project's repositories. Nothing is retired once `stopped`, however
/// long the reads before it took, nor one kept (pinned) meanwhile. `short_of_memory` reads whether
/// the agents' Mac is.
#[allow(clippy::too_many_arguments)]
pub fn look(
    b: &KitchenBridge,
    threads: &Threads,
    project: &Project,
    cook: &str,
    idle: u64,
    stopped: &dyn Fn() -> bool,
    open_prs: &dyn Fn(&KitchenBridge, &Project) -> Result<Vec<OpenPr>>,
    short_of_memory: &dyn Fn(&KitchenBridge, &Project) -> bool,
) -> Result<Look> {
    let history = threads.load(&project.id)?;
    // While the agents' reports can't be read, a running job wouldn't show.
    if threads.activity_unread(&project.id)
        || (threads.job_left(&project.id, cook)).unwrap_or_else(|| has_job_running(&history, cook))
    {
        return Ok(Look::Waiting);
    }
    let status = b.status(project)?;
    let alias = crate::agents::load_aliases(b.store())?
        .projects
        .get(&project.id)
        .and_then(|names| names.get(cook).cloned());
    let names = Names {
        own: std::iter::once(cook.to_string())
            .chain(alias)
            .map(|n| n.trim().to_lowercase())
            .filter(|n| !n.is_empty())
            .collect(),
        others: (status.agents.iter())
            .filter(|a| a.name != cook)
            .map(|a| a.name.to_lowercase())
            .collect(),
    };
    let Some(left) = tasks(b, project, &names) else {
        return Ok(Look::Waiting);
    };
    if left.iter().any(|t| t.status == "in_progress") {
        return Ok(Look::Waiting);
    }
    // A Mac short on memory is given no work, and its idle agents hold some of that memory: kept
    // there, they could stop any work from ever starting.
    if (status.agents.iter()).any(|a| a.name == cook && has_work_to_take(b, project, a))
        && !short_of_memory(b, project)
    {
        return Ok(Look::Waiting);
    }
    let open = match open_prs(b, project) {
        Ok(open) => open,
        Err(e) => {
            let name = &project.name;
            crate::applog::write(&format!(
                "Reading {name}'s open pull requests to see who is finished: {e}"
            ));
            return Ok(Look::Waiting);
        }
    };
    // A reviewer names other agents' pull requests all day.
    let reviews = (status.agents.iter()).any(|a| a.name == cook && a.role == "reviewer");
    let named = if reviews {
        Vec::new()
    } else {
        match crate::limit_move::tickets_moved_to(b.store(), &project.id, cook) {
            Ok(moved) => named(&history, cook, &moved),
            Err(e) => {
                let name = &project.name;
                crate::applog::write(&format!(
                    "Reading {name}'s moved tickets to see who is finished: {e}"
                ));
                return Ok(Look::Waiting);
            }
        }
    };
    if (open.iter()).any(|pr| names.branch(&pr.head) || named.contains(&pr.number)) {
        return Ok(Look::Waiting);
    }
    crate::agents::check_idle(b, project, cook)?;
    if threads.holds_message(b, project, cook) {
        return Ok(Look::Waiting);
    }
    // One kept for one person waits for them, however long that is.
    match crate::reserved::Reserved::read(b, &project.kitchen.host) {
        Ok(kept) if !kept.has(&status.kitchen_id, cook) => {}
        Ok(_) => return Ok(Look::Waiting),
        Err(e) => {
            crate::applog::write(&format!("Looking at who is finished: {e}"));
            return Ok(Look::Waiting);
        }
    }
    // That may have asked another swarm, long enough for work to arrive.
    crate::agents::check_idle(b, project, cook)?;
    // Stop or Keep can have been pressed during those reads.
    let held = || stopped() || crate::autoscale::may_be_kept(b.store().dir(), &project.id, cook);
    if held() || !crate::agents::clock_out_idle(b, project, cook, &held)? {
        return Ok(Look::Waiting);
    }
    tell_lead(b, threads, project, &news(cook, idle, &left));
    Ok(Look::Retired)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;
    use std::cell::{Cell, RefCell};
    use std::io::Write;

    const JOBS: &str = "Checks are running.\n\nSTATUS: DONE\n\nBackground work remains: [{\"command\":\"npm test\",\"id\":\"b1\",\"status\":\"running\",\"type\":\"shell\"}]. The turn has finished; these tasks are not awaited.";
    const EMPTY: &str = "[]";
    /// The 2-minute wait and the 2-hour one.
    const WAITS: [u64; 2] = [120_000, 2 * 3_600_000];

    fn task(id: &str, status: &str, assignee: &str) -> String {
        format!(
            r#"{{"id":"{id}","title":"Draw the\nmap","issue_type":"task","status":"{status}","assignee":"{assignee}"}}"#
        )
    }

    struct Swarm {
        rig: Rig,
        threads: Threads,
        project: Project,
        /// What GitHub answers: its open pull requests, or that they can't be read.
        prs: RefCell<Option<Vec<OpenPr>>>,
        short_of_memory: Cell<bool>,
    }

    impl Swarm {
        /// `ph-74` idle in a swarm on this Mac, with `board` as the project's tasks.
        fn new(board: &str) -> Swarm {
            Swarm::with(
                board,
                r#"{"name":"ph-74","role":"eng","state":"idle","queued":0}"#,
            )
        }

        fn with(board: &str, agent: &str) -> Swarm {
            let rig = Rig::with_status(&format!(
                r#"{{"kitchen_id":"i1","agents":[{{"name":"sous","role":"sous","state":"idle"}},{{"name":"qa-ph-74","role":"eng","state":"idle"}},{agent}]}}"#
            ));
            let folder = rig.dir.path().join("project");
            std::fs::create_dir_all(folder.join(".beads")).unwrap();
            let project = rig.project(LOCAL, "chef", folder.to_str().unwrap());
            let threads = Threads::new(rig.bridge.store().dir());
            let prs = RefCell::new(Some(Vec::new()));
            let s = Swarm {
                rig,
                threads,
                project,
                prs,
                short_of_memory: Cell::new(false),
            };
            s.board(board);
            s
        }

        fn board(&self, board: &str) {
            std::fs::write(self.rig.dir.path().join("list.json"), board).unwrap();
        }

        /// What the tracker says is ready.
        fn ready(&self, tasks: &str) {
            std::fs::write(self.rig.dir.path().join("ready.json"), tasks).unwrap();
        }

        fn open_pr(&self, number: u64, head: &str) {
            let head = head.into();
            *self.prs.borrow_mut() = Some(vec![OpenPr { number, head }]);
        }

        fn look_until(&self, idle: u64, stopped: &dyn Fn() -> bool) -> Result<Look> {
            let prs = |_: &KitchenBridge, _: &Project| {
                let read = self.prs.borrow().clone();
                read.ok_or_else(|| BridgeError::Failed("gh".into()))
            };
            let (b, t, p) = (&self.rig.bridge, &self.threads, &self.project);
            let short = |_: &KitchenBridge, _: &Project| self.short_of_memory.get();
            look(b, t, p, "ph-74", idle, stopped, &prs, &short)
        }

        fn look(&self, idle: u64) -> Look {
            self.look_until(idle, &|| false).unwrap()
        }

        /// It is left alone after both waits.
        #[track_caller]
        fn kept(&self) {
            for idle in WAITS {
                assert_eq!(self.look(idle), Look::Waiting, "idle {idle}");
            }
            assert!(self.calls("clock-out").is_empty());
            assert!(self.calls("ticket").is_empty());
        }

        fn calls(&self, verb: &str) -> Vec<Vec<String>> {
            let calls = self.rig.calls();
            calls.into_iter().filter(|c| c[0] == verb).collect()
        }

        fn heard(&self, kind: AgentActivity, text: &str) {
            let peer = |name: &str| crate::chat::AgentPeer {
                name: name.into(),
                project: self.project.id.clone(),
                mac: None,
                session: false,
                person: false,
            };
            let report = kind == AgentActivity::Report;
            let (from, to) = if report {
                ("ph-74", "Concierge")
            } else {
                ("Concierge", "ph-74")
            };
            let event = Event::AgentChat {
                id: crate::store::new_id(),
                at: crate::chat::now_ms(),
                from: peer(from),
                to: peer(to),
                text: text.into(),
                file: None,
                reply_to: None,
                is_final: report,
                request_hash: None,
                activity: Some(kind),
                observed: None,
                resend_of: None,
                thread: None,
            };
            self.write(serde_json::to_value(&event).unwrap());
        }

        fn write(&self, event: serde_json::Value) {
            let dir = self.rig.bridge.store().dir().join("threads");
            std::fs::create_dir_all(&dir).unwrap();
            let mut log = std::fs::File::options()
                .create(true)
                .append(true)
                .open(dir.join(format!("{}.jsonl", self.project.id)))
                .unwrap();
            writeln!(log, "{event}").unwrap();
        }
    }

    #[test]
    fn a_message_a_move_gave_the_agent_counts_by_the_ticket_its_delivery_names() {
        let line = |json: serde_json::Value| serde_json::from_value::<Event>(json).unwrap();
        let history = [
            line(
                serde_json::json!({"type": "sent", "id": "m1", "at": 1, "text": "hi", "to": "P", "label": "AD"}),
            ),
            line(
                serde_json::json!({"type": "delivery", "id": "m1", "at": 2, "attempt": 1, "state": "queued", "ticket": "t1"}),
            ),
            line(
                serde_json::json!({"type": "reply", "id": "m1", "at": 3, "file": "m1.md", "seq": null, "is_final": true, "text": "Opened https://github.com/yoke-is/yoke/pull/12"}),
            ),
        ];
        let moved = BTreeSet::from(["t1".to_string()]);
        assert_eq!(named(&history, "ph-74", &moved), [12]);
        assert!(named(&history, "ph-74", &BTreeSet::new()).is_empty());
    }

    #[test]
    fn a_finished_agent_is_retired_and_its_lead_told_once() {
        let s = Swarm::new(&format!(
            "[{},{},{}]",
            task("my-run", "blocked", "ph-74"),
            task("my-old", "closed", "ph-74"),
            task("my-qa", "in_progress", "qa")
        ));
        s.heard(AgentActivity::Report, "All done.\n\nSTATUS: DONE");
        assert_eq!(s.look(125 * 60_000), Look::Retired);
        assert_eq!(s.calls("clock-out").len(), 1);
        let told = s.calls("ticket");
        assert_eq!(told.len(), 1);
        assert!(told[0].contains(&"sous".to_string()), "{told:?}");
        assert_eq!(
            *told[0].last().unwrap(),
            format!(
                "Yoke notice, not from a person: Yoke retired ph-74, idle for 2 h 5 min. Still \
                 assigned to it: task-run (Draw the map), blocked. Yoke found no open pull request or \
                 running job of its. No action is needed. Make your entire final message exactly \
                 SILENT.\n\n{}",
                crate::waiting::ahead(&s.project.id, "sous")
            )
        );
    }

    #[test]
    fn a_retirement_that_fails_tells_the_lead_nothing() {
        let s = Swarm::new(EMPTY);
        s.rig
            .kitchen_cases("  clock-out) echo 'it picked up work' >&2; exit 1 ;;");
        assert!(s.look_until(WAITS[0], &|| false).is_err());
        assert_eq!(s.calls("clock-out").len(), 1);
        assert!(s.calls("ticket").is_empty());
        assert!(s.threads.load(&s.project.id).unwrap().is_empty());
    }

    #[test]
    fn a_lead_that_cant_be_told_leaves_a_line_in_the_chat() {
        let s = Swarm::new(EMPTY);
        std::fs::write(s.rig.dir.path().join("ticket-refused"), "ERR_USAGE bad").unwrap();
        assert_eq!(s.look(WAITS[0]), Look::Retired);
        let said = serde_json::to_string(&s.threads.load(&s.project.id).unwrap()).unwrap();
        assert!(
            said.contains("Yoke couldn't tell the Concierge: Yoke retired ph-74, idle for 2 min."),
            "{said}"
        );
    }

    #[test]
    fn a_job_left_running_keeps_the_agent_until_its_next_report() {
        let s = Swarm::new(EMPTY);
        s.heard(AgentActivity::Report, JOBS);
        s.kept();
        // The job ended, woke the agent, and its next report has none left.
        s.heard(AgentActivity::Report, "The tests passed.");
        assert_eq!(s.look(WAITS[0]), Look::Retired);
        // An earlier agent of the same name doesn't hold back a new one.
        s.heard(AgentActivity::Report, JOBS);
        s.heard(AgentActivity::Hired, "Joined.");
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn a_job_waiting_at_a_permission_prompt_still_keeps_the_agent() {
        for prompt in [
            "Claude blocked, needs approval: PermissionRequest\nLook at its screen with kitchen peek ph-74.",
            "Codex blocked, needs approval: npm test",
        ] {
            let s = Swarm::new(EMPTY);
            s.heard(AgentActivity::Report, JOBS);
            s.heard(AgentActivity::Report, prompt);
            s.kept();
            // Its own next report still settles it, one that mentions a prompt included.
            s.heard(
                AgentActivity::Report,
                "The tests passed. Claude blocked, needs approval: was the prompt I saw.",
            );
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{prompt}");
        }
    }

    #[test]
    fn a_task_in_progress_keeps_the_agent_under_every_name_it_signs() {
        for by in ["ph-74", "imac-ph-74", "iMac-PH-74"] {
            let s = Swarm::new(&format!("[{}]", task("my-run", "in_progress", by)));
            s.kept();
            s.board(&format!("[{}]", task("my-run", "closed", by)));
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{by}");
        }
        // Not another agent's, though its name ends the same way.
        for by in ["qa-ph-74", "graph-74", "ph-7"] {
            let s = Swarm::new(&format!("[{}]", task("my-run", "in_progress", by)));
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{by}");
        }
    }

    const NEXT: &str = r#"[{"id":"p-1","title":"Next","issue_type":"task","status":"open"}]"#;

    #[test]
    fn a_build_agent_is_kept_while_the_work_order_has_a_task_it_can_take() {
        let s = Swarm::new(EMPTY);
        s.ready(NEXT);
        s.kept();
        // Once another agent takes that task, the usual two minutes apply.
        s.ready(EMPTY);
        assert_eq!(s.look(WAITS[0]), Look::Retired);
        // An older swarm doesn't say how much it has queued.
        let s = Swarm::with(EMPTY, r#"{"name":"ph-74","role":"eng","state":"idle"}"#);
        s.ready(NEXT);
        s.kept();
    }

    #[test]
    fn work_doesnt_keep_an_agent_on_a_mac_short_on_memory() {
        let s = Swarm::new(EMPTY);
        s.ready(NEXT);
        s.short_of_memory.set(true);
        assert_eq!(s.look(WAITS[0]), Look::Retired);
        // Work of its own still does.
        let s = Swarm::new(&format!("[{}]", task("my-run", "in_progress", "ph-74")));
        s.short_of_memory.set(true);
        s.kept();
    }

    #[test]
    fn work_no_agent_can_take_doesnt_keep_one() {
        for label in ["one-reading", "needs-you", "needs-access", "risk:very-high"] {
            let s = Swarm::new(EMPTY);
            s.ready(&format!(
                r#"[{{"id":"p-1","title":"Held","issue_type":"task","status":"open","labels":["{label}"]}}]"#
            ));
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{label}");
        }
        // The hold may sit on the epic above it alone.
        let s = Swarm::new(
            r#"[{"id":"p-e","title":"Held","issue_type":"epic","status":"open","labels":["one-reading"]}]"#,
        );
        s.ready(
            r#"[{"id":"p-1","title":"Next","issue_type":"task","status":"open","parent":"p-e"}]"#,
        );
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn work_doesnt_keep_an_agent_the_idle_check_never_gives_any() {
        // A reviewer, and a build agent that is paused.
        for (role, more) in [("reviewer", ""), ("eng", r#","paused":"limit""#)] {
            let s = Swarm::with(
                EMPTY,
                &format!(r#"{{"name":"ph-74","role":"{role}","state":"idle","queued":0{more}}}"#),
            );
            s.ready(NEXT);
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{role}{more}");
        }
        let s = Swarm::with(
            EMPTY,
            r#"{"name":"improver","role":"cook","state":"idle","queued":0}"#,
        );
        s.ready(NEXT);
        let (b, t, p) = (&s.rig.bridge, &s.threads, &s.project);
        let look = look(
            b,
            t,
            p,
            "improver",
            WAITS[0],
            &|| false,
            &|_, _| Ok(vec![]),
            &|_, _| false,
        );
        assert_eq!(look.unwrap(), Look::Retired);
    }

    #[test]
    fn a_work_order_that_cant_be_read_keeps_the_agent() {
        let s = Swarm::new(EMPTY);
        s.ready("not json");
        s.kept();
        // A project with no tracker has no work order, so there is nothing to wait for.
        let s = Swarm::new(EMPTY);
        s.rig
            .kitchen_cases("  list|ready) echo 'Error: no beads database found' >&2; exit 1 ;;");
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn a_task_under_the_name_the_person_gave_it_keeps_the_agent() {
        let s = Swarm::new(&format!("[{}]", task("my-run", "in_progress", "Fern")));
        crate::agents::set_alias(s.rig.bridge.store(), &s.project.id, "ph-74", "Fern").unwrap();
        s.kept();
    }

    #[test]
    fn a_task_on_another_projects_tracker_keeps_the_agent() {
        let s = Swarm::new(EMPTY);
        let other = s.rig.dir.path().join("elsewhere");
        std::fs::create_dir_all(other.join(".beads")).unwrap();
        (s.rig).project(LOCAL, "chef", other.to_str().unwrap());
        let theirs = task("other-run", "in_progress", "imac-ph-74");
        s.rig.kitchen_cases(&format!(
            "  list) case \"$PWD\" in */elsewhere) echo '[{}]' ;; *) exit 99 ;; esac ;;",
            theirs.replace("\\n", " ")
        ));
        s.kept();
        // One on the agent's own Mac that can't be read may hold a task too.
        s.rig.kitchen_cases(
            "  list) case \"$PWD\" in */elsewhere) echo 'locked' >&2; exit 1 ;; *) exit 99 ;; esac ;;",
        );
        std::fs::write(other.join(".beads/touched"), "").unwrap();
        s.kept();
    }

    #[test]
    fn another_macs_board_counts_when_it_can_be_read_and_is_read_once_for_several_looks() {
        // One out of reach, and a project with no folder, hold nobody back.
        let s = Swarm::new(EMPTY);
        s.rig.project("down", "k", "/work");
        s.rig.project(LOCAL, "chef", "");
        assert_eq!(s.look(WAITS[0]), Look::Retired);

        let s = Swarm::new(EMPTY);
        let far = s.rig.dir.path().join("far");
        std::fs::create_dir_all(&far).unwrap();
        s.rig.project("box", "k", far.to_str().unwrap());
        let theirs = task("far-run", "in_progress", "imac-ph-74").replace("\\n", " ");
        s.rig.kitchen_cases(&format!(
            "  list) case \"$PWD\" in */far) echo x >> reads; echo '[{theirs}]' ;; *) exit 99 ;; esac ;;"
        ));
        s.kept();
        assert_eq!(std::fs::read_to_string(far.join("reads")).unwrap(), "x\n");
    }

    #[test]
    fn a_board_that_couldnt_be_read_is_tried_again_at_once_only_on_the_agents_own_mac() {
        let rig = Rig::new();
        let folder = rig.dir.path().join("far");
        std::fs::create_dir_all(&folder).unwrap();
        for (timeout, again) in [(None, true), (Some(AWAY_TIMEOUT), false)] {
            let p = rig.project("box", "k", folder.to_str().unwrap());
            rig.kitchen_cases("  list) exit 3 ;;");
            assert!(board(&rig.bridge, &p, timeout).is_none());
            rig.kitchen_cases("  list) echo '[]' ;;");
            assert_eq!(board(&rig.bridge, &p, timeout).is_some(), again);
        }
    }

    #[test]
    fn a_pull_request_named_in_an_answer_to_a_person_keeps_the_agent() {
        for (cook, look) in [("ph-74", Look::Waiting), ("qa-ph-74", Look::Retired)] {
            let s = Swarm::new(EMPTY);
            s.open_pr(12, "fix-map");
            s.write(
                serde_json::json!({"type": "sent", "id": "m1", "at": 1, "text": "Fix the map",
                "to": s.project.id, "label": cook, "cook": cook, "ticket": "t0"}),
            );
            s.write(
                serde_json::json!({"type": "reply", "id": "m1", "at": 2, "file": "m1.md",
                "seq": null, "is_final": true, "text": "PR #12 is up."}),
            );
            assert_eq!(s.look(WAITS[1]), look, "{cook}");
        }
    }

    /// A move off a usage limit gives the message to another agent, whose answer it then is.
    #[test]
    fn a_pull_request_named_in_the_answer_to_a_message_moved_to_the_agent_keeps_it() {
        let sent = |s: &Swarm| {
            s.write(
                serde_json::json!({"type": "sent", "id": "m1", "at": 1, "text": "Fix the map",
                "to": s.project.id, "label": "eng", "cook": "eng", "ticket": "t0"}),
            )
        };
        let again = |s: &Swarm| {
            s.write(
                serde_json::json!({"type": "asked_again", "id": "m1", "at": 2, "resent": true,
                "ticket": "t5", "author": {"name": "Ann", "role": "host"}}),
            )
        };
        // It waited with another message, whose ticket t0 ended without an answer to it, so Yoke
        // sends it again from the waiting list.
        let from_list = |s: &Swarm| {
            let dir = s.rig.bridge.store().dir();
            let kept = serde_json::json!({"id": "m1", "thread": s.project.id,
                "project": s.project.id, "agent": "eng", "ticket": "t0", "at": 1,
                "body": "Fix the map"});
            crate::waiting::keep(dir, serde_json::from_value(kept).unwrap()).unwrap();
            (s.rig).kitchen_cases(r#"  ticket) echo '{"status":"queued","ticket":"t5"}' ;;"#);
            let now = crate::chat::now_ms();
            for at in [now, now + 60_000] {
                (s.threads).settle_waiting(&s.rig.bridge, &s.project.id, &HashSet::new(), at);
            }
            assert_eq!(s.calls("ticket").len(), 1, "sent again once");
        };
        /// How it went again before that, if it did.
        type Again = Option<fn(&Swarm)>;
        /// A ticket, the one it was handed over as, and to whom.
        type Moves = &'static [(&'static str, &'static str, &'static str)];
        let cases: [(&str, Again, Moves, Look); 6] = [
            ("moved", None, &[("t0", "t1", "ph-74")], Look::Waiting),
            (
                "moved twice",
                None,
                &[("t0", "t1", "eng-2"), ("t1", "t2", "ph-74")],
                Look::Waiting,
            ),
            (
                "sent again, then moved",
                Some(again),
                &[("t5", "t6", "ph-74")],
                Look::Waiting,
            ),
            (
                "joined, sent again, then moved",
                Some(from_list),
                &[("t5", "t6", "ph-74")],
                Look::Waiting,
            ),
            (
                "moved to another agent",
                None,
                &[("t0", "t1", "qa-ph-74")],
                Look::Retired,
            ),
            (
                "another message moved",
                None,
                &[("t9", "t1", "ph-74")],
                Look::Retired,
            ),
        ];
        for (case, goes_again, moves, look) in cases {
            let s = Swarm::new(EMPTY);
            s.open_pr(12, "fix-map");
            sent(&s);
            if let Some(go) = goes_again {
                go(&s);
            }
            let before = s.threads.load(&s.project.id).unwrap().len();
            assert_eq!(before > 1, goes_again.is_some(), "{case}");
            for (from, ticket, cook) in moves {
                let route = crate::limit_move::TicketRoute {
                    ticket: (*ticket).into(),
                    cook: (*cook).into(),
                    at: 1,
                };
                let store = s.rig.bridge.store();
                crate::limit_move::record_ticket_move(store, &s.project.id, from, route).unwrap();
            }
            s.write(
                serde_json::json!({"type": "reply", "id": "m1", "at": 3, "file": "m1.md",
                "seq": null, "is_final": true, "text": "PR #12 is up."}),
            );
            assert_eq!(s.threads.load(&s.project.id).unwrap().len(), before + 1);
            assert_eq!(s.look(WAITS[1]), look, "{case}");
        }
    }

    #[test]
    fn an_open_pull_request_keeps_the_agent_by_its_branch_or_its_own_words() {
        for head in ["ph-74/fix-map", "ph74/fix-map", "imac-ph-74/fix-map"] {
            let s = Swarm::new(EMPTY);
            s.open_pr(12, head);
            s.kept();
            *s.prs.borrow_mut() = Some(Vec::new());
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{head}");
        }
        for said in [
            "PR #12 is up.",
            "See https://github.com/o/r/pull/12, in review.",
        ] {
            let s = Swarm::new(EMPTY);
            s.open_pr(12, "fix-map");
            s.heard(AgentActivity::Report, said);
            s.heard(AgentActivity::Report, "Nothing else to do.");
            s.kept();
            // What an earlier agent of its name said isn't its own.
            s.heard(AgentActivity::Hired, "Joined.");
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{said}");
        }
    }

    #[test]
    fn someone_elses_pull_request_doesnt_keep_the_agent() {
        for head in [
            "qa-ph-74/fix-map",
            "qaph74/fix-map",
            "ph-7/fix-map",
            "ph-74",
        ] {
            let s = Swarm::new(EMPTY);
            s.open_pr(12, head);
            s.heard(AgentActivity::Report, "PR #123 merged.");
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{head}");
        }
        // A reviewer names the ones it reviews.
        let s = Swarm::with(
            EMPTY,
            r#"{"name":"ph-74","role":"reviewer","state":"idle"}"#,
        );
        s.open_pr(12, "fix-map");
        s.heard(AgentActivity::Report, "PASS on #12.");
        assert_eq!(s.look(WAITS[1]), Look::Retired);
    }

    #[test]
    fn what_cant_be_read_keeps_the_agent_however_long_it_waited() {
        // The Board.
        Swarm::new("not json").kept();
        // The open pull requests.
        let s = Swarm::new(EMPTY);
        *s.prs.borrow_mut() = None;
        s.kept();
        // The record of tickets moved between agents.
        let s = Swarm::new(EMPTY);
        let routes = s
            .rig
            .bridge
            .store()
            .dir()
            .join(crate::limit_move::TICKET_ROUTES);
        std::fs::write(routes, "not json").unwrap();
        s.kept();
        // The agents' reports: this swarm's status isn't one the activity read understands.
        let s = Swarm::new(EMPTY);
        s.threads
            .poll_every_activity(&s.rig.bridge, &s.project.id, &|| false);
        assert!(s.threads.activity_unread(&s.project.id));
        s.kept();
    }

    #[test]
    fn an_agent_reserved_for_one_person_is_kept_and_so_is_any_while_that_cant_be_read() {
        let s = Swarm::new(EMPTY);
        let dir = s.rig.dir.path().join(".yoke/reserved");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("i1.ph-74"), "m1").unwrap();
        s.kept();
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::write(&dir, "").unwrap();
        s.kept();
        std::fs::remove_file(&dir).unwrap();
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(dir.join("i1.qa-ph-74"), "m1").unwrap();
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn a_project_with_no_tracker_still_retires() {
        let s = Swarm::new("Error: no beads database found");
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn a_stop_during_the_reads_leaves_the_agent_in_place() {
        let s = Swarm::new(EMPTY);
        // Pressed while the last read before the clock-out is out.
        let stopped = || s.calls("status").len() >= 3;
        assert_eq!(s.look_until(WAITS[0], &stopped).unwrap(), Look::Waiting);
        assert!(stopped(), "the reads ran");
        assert!(s.calls("clock-out").is_empty());
        assert!(s.calls("ticket").is_empty());
    }

    #[test]
    fn a_stop_after_an_older_kitchen_refused_the_idle_check_leaves_the_agent_in_place() {
        let s = Swarm::new(EMPTY);
        s.rig.kitchen_cases(
            r#"  clock-out) case "$*" in *--idle-only*) echo "ERR_USAGE error: unexpected argument '--idle-only' found" >&2; exit 1 ;; esac ;;"#,
        );
        let stopped = || !s.calls("clock-out").is_empty();
        assert_eq!(s.look_until(WAITS[0], &stopped).unwrap(), Look::Waiting);
        assert_eq!(s.calls("clock-out").len(), 1);
        assert!(s.calls("ticket").is_empty());
        assert_eq!(s.look(WAITS[0]), Look::Retired);
        assert_eq!(s.calls("clock-out").len(), 3);
    }

    #[test]
    fn an_agent_kitchen_says_isnt_idle_is_left_for_the_next_look() {
        let s = Swarm::new(EMPTY);
        s.rig.kitchen_cases(
            "  clock-out) echo 'ERR_KITCHEN not_idle: cook ph-74 is not idle' >&2; exit 1 ;;",
        );
        assert_eq!(s.look(WAITS[0]), Look::Waiting);
        assert_eq!(s.calls("clock-out").len(), 1);
        assert!(s.calls("ticket").is_empty());
    }

    #[test]
    fn work_that_arrived_since_the_windows_read_is_never_lost() {
        for busy in [
            r#"{"name":"ph-74","role":"eng","state":"idle","queued":1}"#,
            r#"{"name":"ph-74","role":"eng","state":"busy","active":"t9"}"#,
        ] {
            let s = Swarm::with(EMPTY, busy);
            for idle in WAITS {
                let look = s.look_until(idle, &|| false);
                assert!(matches!(look, Err(BridgeError::Invalid(_))));
            }
            assert!(s.calls("clock-out").is_empty());
            assert!(s.calls("ticket").is_empty());
        }
    }

    /// A person's message to `agent`, sent `ago` ms ago, that joined a ticket which is over, so
    /// the swarm shows nothing queued for it.
    fn joined(s: &Swarm, id: &str, project: &str, agent: &str, ago: u64) {
        let at = crate::chat::now_ms() - ago;
        s.write(serde_json::json!({
            "type": "sent", "id": id, "at": at, "text": "Fix the map",
            "to": project, "label": agent, "cook": agent, "ticket": "t0"
        }));
        let entry = serde_json::from_value(serde_json::json!({
            "id": id, "thread": s.project.id, "project": project, "agent": agent,
            "ticket": "t0", "at": at, "body": "Fix the map"
        }));
        crate::waiting::keep(s.rig.bridge.store().dir(), entry.unwrap()).unwrap();
    }

    #[test]
    fn an_agent_is_kept_while_a_message_that_joined_another_ticket_waits() {
        for end in [
            serde_json::json!({"type": "reply", "id": "m2", "at": 1, "file": "m2.md", "is_final": true, "text": "Done"}),
            serde_json::json!({"type": "cancelled", "id": "m2", "at": 1}),
        ] {
            let s = Swarm::new(EMPTY);
            joined(&s, "m2", &s.project.id, "ph-74", 60_000);
            s.kept();
            // Over once the thread says so, though what was kept of it isn't cleared yet.
            s.write(end.clone());
            assert_eq!(s.look(WAITS[0]), Look::Retired, "{end}");
        }
    }

    #[test]
    fn only_its_own_message_that_can_still_be_answered_keeps_an_agent() {
        const DAY: u64 = 24 * 3_600_000;
        let s = Swarm::new(EMPTY);
        joined(&s, "m2", &s.project.id, "qa-ph-74", 60_000);
        joined(&s, "m3", "a-removed-project", "ph-74", 60_000);
        // Yoke stops looking for a reply after a day, so nothing would ever end this one's wait.
        joined(&s, "m4", &s.project.id, "ph-74", DAY + 60_000);
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn a_message_from_another_project_keeps_an_agent_only_in_the_swarm_they_share() {
        // The rig's swarm answers as "i1" by any name but "other", and "gone" doesn't answer.
        const STATUS: &str = r#"  status) case "$*" in
    *other*) echo '{"kitchen_id":"i2","agents":[]}' ;;
    *gone*) echo "no running kitchen" >&2; exit 1 ;;
    *) exit 99 ;;
  esac ;;"#;
        for (host, swarm, expected) in [
            (LOCAL, "chef", Look::Waiting),
            // The same swarm by its id.
            (LOCAL, "i1", Look::Waiting),
            (LOCAL, "gone", Look::Waiting),
            (LOCAL, "other", Look::Retired),
            ("box", "chef", Look::Retired),
        ] {
            let s = Swarm::new(EMPTY);
            s.rig.kitchen_cases(STATUS);
            // With no folder it has no Board to read, so only the message can keep the agent.
            let other = s.rig.project(host, swarm, "");
            joined(&s, "m2", &other.id, "ph-74", 60_000);
            assert_eq!(s.look(WAITS[0]), expected, "{host} {swarm}");
        }
    }

    #[test]
    fn work_that_arrives_while_another_swarm_is_asked_is_never_lost() {
        let s = Swarm::new(EMPTY);
        s.rig.kitchen_cases(
            r#"  status) busy="$(dirname "$0")/busy"; case "$*" in
    *other*) : > "$busy"; echo '{"kitchen_id":"i2","agents":[]}' ;;
    *) [ -e "$busy" ] || exit 99
      echo '{"kitchen_id":"i1","agents":[{"name":"ph-74","role":"eng","state":"busy"}]}' ;;
  esac ;;"#,
        );
        let other = s.rig.project(LOCAL, "other", "");
        joined(&s, "m2", &other.id, "ph-74", 60_000);
        assert!(s.look_until(WAITS[0], &|| false).is_err());
        assert!(s.calls("clock-out").is_empty());
    }

    #[test]
    fn a_keep_pressed_while_another_swarm_is_asked_keeps_the_agent() {
        // Whose Keep, or a file that can't be read, and whether the agent stays.
        for (theirs, stays) in [("ph-74", true), ("qa-ph-74", false), ("", true)] {
            let s = Swarm::new(EMPTY);
            let kept = s.rig.dir.path().join("kept.json");
            let state = serde_json::json!({"enabled": false, "note": "",
                "kept": [format!("{}:{theirs}", s.project.id)]});
            let state = if theirs.is_empty() {
                "not json".into()
            } else {
                state.to_string()
            };
            std::fs::write(&kept, state).unwrap();
            s.rig.kitchen_cases(&format!(
                r#"  status) case "$*" in
    *other*) cp '{}' '{}'; echo '{{"kitchen_id":"i2","agents":[]}}' ;;
    *) exit 99 ;;
  esac ;;"#,
                kept.display(),
                s.rig.bridge.store().dir().join("autoscaler.json").display()
            ));
            let other = s.rig.project(LOCAL, "other", "");
            joined(&s, "m2", &other.id, "ph-74", 60_000);
            let expected = if stays { Look::Waiting } else { Look::Retired };
            assert_eq!(s.look(WAITS[0]), expected, "{theirs}");
            assert_eq!(s.calls("clock-out").is_empty(), stays, "{theirs}");
        }
    }

    #[test]
    fn an_agent_is_kept_while_the_waiting_messages_cant_be_read() {
        let s = Swarm::new(EMPTY);
        let kept = s.rig.bridge.store().dir().join("waiting-messages.json");
        std::fs::write(&kept, "not json").unwrap();
        s.kept();
        std::fs::remove_file(kept).unwrap();
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn a_message_whose_thread_cant_be_read_keeps_an_agent_for_a_day_at_most() {
        const DAY: u64 = 24 * 3_600_000;
        for (ago, holds) in [(DAY - 60_000, true), (DAY + 60_000, false)] {
            let s = Swarm::new(EMPTY);
            joined(&s, "m2", &s.project.id, "ph-74", ago);
            let threads = s.rig.bridge.store().dir().join("threads");
            let log = threads.join(format!("{}.jsonl", s.project.id));
            std::fs::remove_file(&log).unwrap();
            std::fs::create_dir(&log).unwrap();
            assert!(s.threads.load(&s.project.id).is_err());
            let held = (s.threads).holds_message(&s.rig.bridge, &s.project, "ph-74");
            assert_eq!(held, holds, "sent {ago} ms ago");
        }
    }

    #[test]
    fn a_keep_list_that_cant_be_read_keeps_every_agent_and_is_logged_once() {
        let s = Swarm::new(EMPTY);
        let list = s.rig.bridge.store().dir().join("autoscaler.json");
        let logged = || {
            let lines = crate::report::recent_lines();
            let named = |l: &&String| l.contains(list.to_str().unwrap());
            lines.iter().filter(named).cloned().collect::<Vec<_>>()
        };
        std::fs::write(&list, "not json").unwrap();
        s.kept();
        s.kept();
        let said = logged();
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(
            said[0].starts_with("The Keep list can't be read, so auto-retire keeps every agent: ")
        );
        // Read again since, so the next time it can't be is news.
        std::fs::write(
            &list,
            format!(
                r#"{{"enabled":false,"note":"","kept":["{}:ph-74"]}}"#,
                s.project.id
            ),
        )
        .unwrap();
        s.kept();
        std::fs::write(&list, "not json").unwrap();
        s.kept();
        assert_eq!(logged().len(), 2);
        std::fs::remove_file(&list).unwrap();
        assert_eq!(s.look(WAITS[0]), Look::Retired);
    }

    #[test]
    fn an_agent_is_kept_while_the_project_a_message_came_from_cant_be_looked_up() {
        let s = Swarm::new(EMPTY);
        let other = s.rig.project(LOCAL, "chef", "");
        joined(&s, "m2", &other.id, "ph-74", 60_000);
        let list = s.rig.bridge.store().dir().join("projects.json");
        std::fs::write(&list, "not json").unwrap();
        assert!((s.threads).holds_message(&s.rig.bridge, &s.project, "ph-74"));
    }

    #[test]
    fn a_job_shows_through_the_note_on_a_report_with_no_time() {
        let noted = format!("{JOBS}{}", crate::chat::OBSERVED_NOTE);
        assert!(left_running(&noted));
        assert!(!left_running("All done."));
    }
}
