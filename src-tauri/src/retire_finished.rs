//! Auto-retire's last look at an idle agent. The window keeps the clock (`src/autoRetire.ts`);
//! this decides whether the agent is finished: one waiting on a job it left running is not, nor is
//! a build agent while the work order has a task it could take, and
//! one that still has tasks in progress is asked for a short handoff first and retired once it
//! has answered: the swarm shows a report that ended its turn on that ask. The ask is a line in
//! the project's chat, and that line is also how the next look knows it was made. The window's clock starts over on a restart, a long sleep or a change to
//! auto-retire or Keep, so one of those an hour or more after the ask means asking once more.

use serde::Serialize;

use crate::beads;
use crate::bridge::{BridgeError, KitchenBridge, Result, YOKE_ASKS};
use crate::chat::{AgentActivity, Event, Role, Threads};
use crate::store::Project;

/// What a look at an idle agent came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Look {
    Retired,
    /// Asked for a handoff: it is retired after it has answered.
    Asked,
    /// Left alone for now, and looked at again later.
    Waiting,
}

/// How the ask starts, which is also how it is recognized in the chat.
const ASK: &str = "Yoke retires finished agents, and you have nothing queued.";

/// Whether an agent's ticket is the ask for a handoff.
pub(crate) fn is_ask(ticket: &str) -> bool {
    (ticket.strip_prefix(YOKE_ASKS)).is_some_and(|said| said.starts_with(ASK))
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

/// Whether `cook`'s last report says jobs it started still run. An earlier agent of its name
/// that left doesn't count.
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
            } if from.name == cook => Some(left_running(text)),
            Event::AgentChat {
                activity: Some(AgentActivity::Hired | AgentActivity::ClockedOut),
                to,
                ..
            } if to.name == cook => Some(false),
            _ => None,
        })
        .unwrap_or(false)
}

fn uncertain(cook: &str) -> String {
    format!("Yoke may not have told @{cook}: ")
}

/// One that went idle longer than this after the ask did something else in between, which the
/// thread may not show (another swarm's ticket), so it is asked again. An ask that may not have
/// arrived is sent again after this long too.
const ASK_COUNTS_MS: u64 = 60 * 60_000;

#[derive(PartialEq)]
enum Asked<'a> {
    No,
    /// The ask may not have arrived.
    Unsure,
    /// With the ticket it became, when the swarm said.
    Yes(Option<&'a str>),
}

/// Whether `cook` is an agent the idle check hands work to (`keep_busy`) and the work order has a
/// task it would claim.
fn has_work_to_take(b: &KitchenBridge, project: &Project, cook: &str) -> Result<bool> {
    let takes_work = (b.status(project)?.agents.iter())
        .any(|a| a.name == cook && !a.name.starts_with("improver") && crate::autoscale::builder(a));
    Ok(takes_work && crate::autoscale::ready(&beads::ready_work(b, project)?) > 0)
}

/// Whether the last thing `cook`, idle since `since`, was sent is the ask for a handoff. Work sent
/// since then means a new handoff.
fn asked<'a>(history: &'a [Event], cook: &str, now: u64, since: u64) -> Asked<'a> {
    let heard = |at: u64, ticket: Option<&'a str>| {
        if since.saturating_sub(at) < ASK_COUNTS_MS {
            Asked::Yes(ticket)
        } else {
            Asked::No
        }
    };
    history
        .iter()
        .rev()
        .find_map(|e| match e {
            Event::Sent {
                author,
                cook: None,
                text,
                at,
                ..
            } if author.role == Role::Notice => text.starts_with(&uncertain(cook)).then(|| {
                if now.saturating_sub(*at) < ASK_COUNTS_MS {
                    Asked::Unsure
                } else {
                    Asked::No
                }
            }),
            Event::Sent {
                author,
                cook: Some(to),
                text,
                at,
                ticket,
                ..
            } if to == cook => Some(if author.role == Role::Notice && text.contains(ASK) {
                heard(*at, ticket.as_deref())
            } else {
                Asked::No
            }),
            Event::Steered { cook: to, .. } if to == cook => Some(Asked::No),
            // An earlier message of the person's, asked again since: its words or a reminder.
            Event::AskedAgain { id, .. }
                if history.iter().any(|e| {
                    matches!(e, Event::Sent { id: sent, cook: Some(to), .. } if sent == id && to == cook)
                }) =>
            {
                Some(Asked::No)
            }
            // An unconfirmed ask that did arrive, read back from the swarm.
            Event::AgentChat {
                activity: Some(AgentActivity::Ticket),
                to,
                text,
                at,
                ..
            } if to.name == cook && is_ask(text) => Some(heard(*at, None)),
            Event::AgentChat {
                activity:
                    Some(AgentActivity::Ticket | AgentActivity::Hired | AgentActivity::ClockedOut),
                to,
                ..
            } if to.name == cook => Some(Asked::No),
            _ => None,
        })
        .unwrap_or(Asked::No)
}

/// Whether `cook` was ever asked for a handoff, or may have been, however long ago. An earlier
/// agent of its name doesn't count.
fn ever_asked(history: &[Event], cook: &str) -> bool {
    history
        .iter()
        .rev()
        .find_map(|e| match e {
            Event::Sent {
                author,
                cook: to,
                text,
                ..
            } if author.role == Role::Notice => match to {
                Some(to) => to == cook && text.contains(ASK),
                None => text.starts_with(&uncertain(cook)),
            }
            .then_some(true),
            Event::AgentChat {
                activity: Some(AgentActivity::Hired | AgentActivity::ClockedOut),
                to,
                ..
            } if to.name == cook => Some(false),
            _ => None,
        })
        .unwrap_or(false)
}

/// The ask, naming each task by its display id and title.
fn ask(tasks: &[&beads::Bead]) -> String {
    let named: Vec<String> = tasks
        .iter()
        .map(|t| {
            let title = t.title.split_whitespace().collect::<Vec<_>>().join(" ");
            format!(
                "task-{} ({title})",
                t.id.rsplit('-').next().unwrap_or(&t.id)
            )
        })
        .collect();
    format!(
        "{ASK} Still in progress under your name: {}. On each, leave one short comment so a fresh \
         agent can take over, review fixes included: the pull request and its head commit if there \
         is one, what is done, what is left, and any work not pushed. Start nothing new. Yoke \
         retires you once you are idle again.",
        named.join(", ")
    )
}

/// Retire `cook`, idle for `idle` ms, if it is finished. `waited`: it has been idle for the long
/// wait too, so a job still running, a task it could take, or a Board that can't be read, no
/// longer keeps it. Such a
/// Board still keeps one that was ever asked for a handoff, unless its answer to that ask counts.
/// Nothing is asked or retired once `stopped`, however long the reads before it took.
pub fn look(
    b: &KitchenBridge,
    threads: &Threads,
    project: &Project,
    cook: &str,
    waited: bool,
    idle: u64,
    stopped: &dyn Fn() -> bool,
) -> Result<Look> {
    let history = threads.load(&project.id)?;
    let now = crate::chat::now_ms();
    let asked = asked(&history, cook, now, now.saturating_sub(idle));
    // It may never have heard the ask, so it isn't retired on it: it is asked again once that
    // no longer counts.
    if asked == Asked::Unsure {
        return Ok(Look::Waiting);
    }
    // While the agents' reports can't be read, a running job wouldn't show. Its handoff can leave
    // one too, such as a push.
    if !waited
        && (threads.activity_unread(&project.id)
            || (threads.job_left(&project.id, cook))
                .unwrap_or_else(|| has_job_running(&history, cook)))
    {
        return Ok(Look::Waiting);
    }
    // The next idle check gives it that task. One still idle after the long wait isn't getting it:
    // the Mac has no room, or its idle check isn't running or doesn't read this project's tracker.
    if !waited && has_work_to_take(b, project, cook).unwrap_or(true) {
        return Ok(Look::Waiting);
    }
    let ask_now = match asked {
        // Interrupted, or its report isn't in yet. After the long wait it is asked again, unless
        // that report could be one Yoke can't read.
        Asked::Yes(ticket) if !threads.handed_off(&project.id, cook, ticket) => {
            if !waited || threads.activity_unread(&project.id) {
                return Ok(Look::Waiting);
            }
            true
        }
        Asked::Yes(_) => false,
        _ => true,
    };
    if ask_now {
        let beads = match beads::list(b, project) {
            Ok(beads) => beads,
            // One ever asked had tasks in progress, and may have them again.
            Err(_) if !waited || ever_asked(&history, cook) => return Ok(Look::Waiting),
            Err(_) => Vec::new(),
        };
        let mine: Vec<_> = beads
            .iter()
            .filter(|t| {
                t.status == "in_progress"
                    && t.issue_type != "epic"
                    && (t.assignee.as_deref()).is_some_and(|a| a.eq_ignore_ascii_case(cook))
            })
            .collect();
        if !mine.is_empty() {
            // Never a ticket on top of work it picked up since the window's read.
            crate::agents::check_idle(b, project, cook)?;
            if stopped() {
                return Ok(Look::Waiting);
            }
            let text = ask(&mine);
            return match b.send_yoke_ask(project, cook, &text) {
                Ok(ticket) => {
                    threads.record_notice(project, Some(cook), ticket, &text)?;
                    Ok(Look::Asked)
                }
                // It may be queued, so it isn't sent again for now.
                Err(BridgeError::Unconfirmed(why)) => {
                    let said = format!("{}{text}", uncertain(cook));
                    threads.record_notice(project, None, None, &said)?;
                    crate::applog::write(&format!("Handoff from {cook}: {why}"));
                    Ok(Look::Asked)
                }
                Err(e) => Err(e),
            };
        }
    }
    crate::agents::check_idle(b, project, cook)?;
    if stopped() {
        return Ok(Look::Waiting);
    }
    crate::agents::clock_out_checked(b, project, cook)?;
    Ok(Look::Retired)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;
    use std::io::Write;

    const JOBS: &str = "Checks are running.\n\nSTATUS: DONE\n\nBackground work remains: [{\"command\":\"npm test\",\"id\":\"b1\",\"status\":\"running\",\"type\":\"shell\"}]. The turn has finished; these tasks are not awaited.";
    const EMPTY: &str = "[]";
    const TASK: &str = r#"[
        {"id":"my-project-run","title":"Draw the\nmap","issue_type":"task","status":"in_progress","assignee":"eng"},
        {"id":"my-project-epic","title":"Maps","issue_type":"epic","status":"in_progress","assignee":"eng"},
        {"id":"my-project-done","title":"Old","issue_type":"task","status":"closed","assignee":"eng"},
        {"id":"my-project-qa","title":"Theirs","issue_type":"task","status":"in_progress","assignee":"qa"}
    ]"#;

    struct Swarm {
        rig: Rig,
        threads: Threads,
        project: Project,
    }

    impl Swarm {
        fn write(&self, event: &Event) {
            let dir = self.rig.bridge.store().dir().join("threads");
            std::fs::create_dir_all(&dir).unwrap();
            let mut log = std::fs::File::options()
                .create(true)
                .append(true)
                .open(dir.join(format!("{}.jsonl", self.project.id)))
                .unwrap();
            writeln!(log, "{}", serde_json::to_string(event).unwrap()).unwrap();
        }

        /// Makes everything the thread holds `ms` older.
        fn age(&self, ms: u64) {
            let events = self.threads.load(&self.project.id).unwrap();
            let dir = self.rig.bridge.store().dir().join("threads");
            std::fs::remove_file(dir.join(format!("{}.jsonl", self.project.id))).unwrap();
            for e in events {
                let mut e = serde_json::to_value(&e).unwrap();
                e["at"] = (e["at"].as_u64().unwrap() - ms).into();
                self.write(&serde_json::from_value(e).unwrap());
            }
        }

        /// `eng` idle in a swarm on this Mac, with `board` as the project's tasks.
        fn new(board: &str) -> Swarm {
            Swarm::with(board, r#"{"name":"eng","role":"eng","state":"idle"}"#)
        }

        fn with(board: &str, eng: &str) -> Swarm {
            let rig = Rig::with_status(&format!(
                r#"{{"kitchen_id":"i1","agents":[{{"name":"sous","role":"sous","state":"idle"}},{eng}]}}"#
            ));
            let folder = rig.dir.path().join("project");
            std::fs::create_dir_all(folder.join(".beads")).unwrap();
            std::fs::write(rig.dir.path().join("list.json"), board).unwrap();
            let project = rig.project(LOCAL, "chef", folder.to_str().unwrap());
            let threads = Threads::new(rig.bridge.store().dir());
            Swarm {
                rig,
                threads,
                project,
            }
        }

        /// What the tracker says is ready.
        fn ready(&self, tasks: &str) {
            std::fs::write(self.rig.dir.path().join("ready.json"), tasks).unwrap();
        }

        fn look(&self, waited: bool) -> Result<Look> {
            self.look_idle(waited, if waited { 2 * 3_600_000 } else { 120_000 })
        }

        fn look_idle(&self, waited: bool, idle: u64) -> Result<Look> {
            self.look_until(waited, idle, &|| false)
        }

        /// `eng`'s turn on the ask ended with `outcome`.
        fn answered(&self, outcome: &str) {
            let ask = format!("{YOKE_ASKS}{ASK} …");
            self.threads.note_activity(
                &self.project,
                serde_json::json!({"kitchen_id":"i1", "cursor":"c.1",
                    "agents":[{"agent":{"name":"eng","execution":"e1","ready":true}}],
                    "tickets":[{"id":"t1","cook":"eng","text":ask}],
                    "reports":[{"id":"r1","cook":"eng","ticket":"t1","text":"Said so.","outcome":outcome}]}),
            );
        }

        fn look_until(&self, waited: bool, idle: u64, stopped: &dyn Fn() -> bool) -> Result<Look> {
            look(
                &self.rig.bridge,
                &self.threads,
                &self.project,
                "eng",
                waited,
                idle,
                stopped,
            )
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
                ("eng", "Concierge")
            } else {
                ("Concierge", "eng")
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
            self.write(&event);
        }
    }

    #[test]
    fn a_finished_agent_is_retired_without_an_ask() {
        let s = Swarm::new(EMPTY);
        s.heard(AgentActivity::Report, "All done.\n\nSTATUS: DONE");
        assert_eq!(s.look(false).unwrap(), Look::Retired);
        assert_eq!(s.calls("clock-out").len(), 1);
        assert!(s.calls("ticket").is_empty());
    }

    #[test]
    fn a_build_agent_is_kept_while_the_work_order_has_a_task_it_can_take() {
        let free = r#"{"id":"p-1","title":"Next","issue_type":"task","status":"open"}"#;
        // With a task of its own in progress too, it isn't asked to hand that off.
        for board in [EMPTY, TASK] {
            let s = Swarm::new(board);
            s.ready(&format!("[{free}]"));
            assert_eq!(s.look(false).unwrap(), Look::Waiting);
            assert!(s.calls("clock-out").is_empty());
            assert!(s.calls("ticket").is_empty());
        }
        // Two hours of idle checks never gave it the task, so the task no longer keeps it.
        let s = Swarm::new(EMPTY);
        s.ready(&format!("[{free}]"));
        assert_eq!(s.look(true).unwrap(), Look::Retired);
        // Once another agent takes that task, the usual two minutes apply.
        let s = Swarm::new(EMPTY);
        s.ready(&format!("[{free}]"));
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        s.ready("[]");
        assert_eq!(s.look(false).unwrap(), Look::Retired);
    }

    #[test]
    fn work_no_agent_can_take_doesnt_keep_one() {
        for label in ["one-reading", "needs-you", "needs-access", "risk:very-high"] {
            let s = Swarm::new(EMPTY);
            s.ready(&format!(
                r#"[{{"id":"p-1","title":"Held","issue_type":"task","status":"open","labels":["{label}"]}}]"#
            ));
            assert_eq!(s.look(false).unwrap(), Look::Retired, "{label}");
        }
        // The hold may sit on the epic above it alone.
        let s = Swarm::new(
            r#"[{"id":"p-e","title":"Held","issue_type":"epic","status":"open","labels":["one-reading"]}]"#,
        );
        s.ready(
            r#"[{"id":"p-1","title":"Next","issue_type":"task","status":"open","parent":"p-e"}]"#,
        );
        assert_eq!(s.look(false).unwrap(), Look::Retired);
    }

    #[test]
    fn a_task_for_build_agents_doesnt_keep_a_reviewer_or_the_improver() {
        let ready = r#"[{"id":"p-1","title":"Next","issue_type":"task","status":"open"}]"#;
        let s = Swarm::with(EMPTY, r#"{"name":"eng","role":"reviewer","state":"idle"}"#);
        s.ready(ready);
        assert_eq!(s.look(false).unwrap(), Look::Retired);
        let s = Swarm::with(EMPTY, r#"{"name":"improver","role":"cook","state":"idle"}"#);
        s.ready(ready);
        let look = look(
            &s.rig.bridge,
            &s.threads,
            &s.project,
            "improver",
            false,
            120_000,
            &|| false,
        );
        assert_eq!(look.unwrap(), Look::Retired);
    }

    #[test]
    fn a_work_order_that_cant_be_read_keeps_the_agent_until_the_long_wait() {
        let s = Swarm::new(EMPTY);
        s.ready("not json");
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert!(s.calls("clock-out").is_empty());
        assert_eq!(s.look(true).unwrap(), Look::Retired);
    }

    #[test]
    fn a_job_left_running_keeps_the_agent_until_the_long_wait_or_its_next_report() {
        let s = Swarm::new(EMPTY);
        s.heard(AgentActivity::Report, JOBS);
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert!(s.calls("clock-out").is_empty());
        assert_eq!(s.look(true).unwrap(), Look::Retired);
        // The job ended, woke the agent, and its next report has none left.
        s.heard(AgentActivity::Report, "The tests passed.");
        assert_eq!(s.look(false).unwrap(), Look::Retired);
        // An earlier agent of the same name doesn't hold back a new one.
        s.heard(AgentActivity::Report, JOBS);
        s.heard(AgentActivity::Hired, "Joined.");
        assert_eq!(s.look(false).unwrap(), Look::Retired);
    }

    #[test]
    fn an_agent_with_a_task_in_progress_hands_it_off_once_and_then_retires() {
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        assert!(s.calls("clock-out").is_empty());
        let asks = s.calls("ticket");
        assert_eq!(asks.len(), 1);
        let ask = asks[0].last().unwrap();
        assert!(ask.starts_with("Yoke, not a person, asks: "), "{ask}");
        assert!(
            ask.contains("Still in progress under your name: task-run (Draw the map). On each"),
            "only its own tasks: {ask}"
        );
        // Idle again, with no word on the ask yet, and then answered.
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert!(s.calls("clock-out").is_empty());
        s.answered("completed");
        assert_eq!(s.look(false).unwrap(), Look::Retired);
        assert_eq!(s.calls("ticket").len(), 1);
        assert_eq!(s.calls("clock-out").len(), 1);
        // Work it was given after an ask needs a handoff of its own.
        s.heard(AgentActivity::Ticket, "Fix the review findings");
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        assert_eq!(s.calls("ticket").len(), 2);
    }

    #[test]
    fn a_handoff_cut_short_never_retires_the_agent_and_is_asked_for_again() {
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        s.write(&Event::Interrupted {
            id: "i1".into(),
            at: crate::chat::now_ms(),
            to: s.project.id.clone(),
            label: "eng".into(),
            cook: "eng".into(),
            author: Default::default(),
        });
        // No report at first, then one that says how the turn ended.
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        s.answered("interrupted");
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert_eq!(s.calls("ticket").len(), 1);
        assert_eq!(s.look(true).unwrap(), Look::Asked);
        assert_eq!(s.calls("ticket").len(), 2);
        assert!(s.calls("clock-out").is_empty());
        s.answered("completed");
        assert_eq!(s.look(false).unwrap(), Look::Retired);
    }

    #[test]
    fn an_answer_counts_when_it_comes_in_a_later_read_than_its_ask() {
        let read = |s: &Swarm, tickets: serde_json::Value, reports: serde_json::Value| {
            s.threads.note_activity(
                &s.project,
                serde_json::json!({"kitchen_id":"i1", "cursor":"c.1",
                    "agents":[{"agent":{"name":"eng","execution":"e1","ready":true}}],
                    "tickets":tickets, "reports":reports}),
            );
        };
        let none = || serde_json::json!([]);
        let ask =
            || serde_json::json!([{"id":"t1","cook":"eng","text":format!("{YOKE_ASKS}{ASK} …")}]);
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        read(&s, ask(), none());
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        // An older runtime's report doesn't say how the turn ended.
        let report = serde_json::json!([{"id":"r1","cook":"eng","ticket":"t1","text":"Done."}]);
        read(&s, none(), report);
        read(&s, ask(), none());
        read(&s, none(), none());
        assert_eq!(s.look(false).unwrap(), Look::Retired);
    }

    #[test]
    fn an_agent_whose_answer_cant_be_read_is_kept_and_not_asked_over_and_over() {
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        // This swarm's status isn't one the activity read understands.
        s.threads
            .poll_every_activity(&s.rig.bridge, &s.project.id, &|| false);
        assert!(s.threads.activity_unread(&s.project.id));
        assert_eq!(s.look(true).unwrap(), Look::Waiting);
        assert_eq!(s.calls("ticket").len(), 1);
        assert!(s.calls("clock-out").is_empty());
    }

    #[test]
    fn an_answer_to_an_earlier_ask_doesnt_stand_for_the_next() {
        let s = Swarm::new(TASK);
        s.answered("completed");
        let ask = format!("{ASK} …");
        s.threads
            .record_notice(&s.project, Some("eng"), Some("t2".into()), &ask)
            .unwrap();
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert!(s.calls("clock-out").is_empty());
    }

    #[test]
    fn a_stop_during_the_reads_leaves_the_agent_unasked_and_in_place() {
        for board in [EMPTY, TASK] {
            let s = Swarm::new(board);
            // Pressed while the last read before the ticket or the clock-out is out.
            let stopped = || !s.calls("status").is_empty();
            let look = s.look_until(false, 120_000, &stopped).unwrap();
            assert_eq!(look, Look::Waiting);
            assert!(stopped(), "the read ran");
            assert!(s.calls("ticket").is_empty());
            assert!(s.calls("clock-out").is_empty());
            assert!(s.threads.load(&s.project.id).unwrap().is_empty());
        }
    }

    #[test]
    fn a_steer_or_an_old_ask_means_asking_again() {
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        s.write(&Event::Steered {
            id: "s1".into(),
            at: crate::chat::now_ms(),
            text: "Use the other map".into(),
            to: s.project.id.clone(),
            label: "eng".into(),
            cook: "eng".into(),
            entered: true,
            author: Default::default(),
        });
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        s.age(63 * 60_000);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        assert_eq!(s.calls("ticket").len(), 3);
        assert!(s.calls("clock-out").is_empty());
    }

    #[test]
    fn an_ask_counts_however_long_the_agent_then_idles() {
        for hours in [1, 2, 8] {
            let s = Swarm::new(TASK);
            assert_eq!(s.look(true).unwrap(), Look::Asked);
            s.answered("completed");
            // Idle again five minutes after the ask, then for the whole delay.
            s.age(hours * 3_600_000 + 300_000);
            let look = s.look_idle(hours >= 2, hours * 3_600_000);
            assert_eq!(look.unwrap(), Look::Retired, "{hours} h");
            assert_eq!(s.calls("ticket").len(), 1);
        }
    }

    #[test]
    fn a_job_the_handoff_left_running_holds_the_agent_too() {
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        // Its report is on Yoke's own ask, so the thread leaves it out and only the checkpoint has it.
        let audit = s.rig.bridge.store().dir().join("threads/agent-audit");
        std::fs::create_dir_all(&audit).unwrap();
        let read = |left: bool| {
            let eng = serde_json::json!({"execution":"e1","ready":true,"baseline":true,"job_left":left,
                    "handoff":{"ticket":["t1"],"done":true}});
            let checkpoint =
                serde_json::json!({"kitchen":"i1","cursor":"c.1","roster":{"eng":eng}});
            std::fs::write(
                audit.join(format!("{}.json", s.project.id)),
                checkpoint.to_string(),
            )
            .unwrap();
        };
        read(true);
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert!(s.calls("clock-out").is_empty());
        read(false);
        assert_eq!(s.look(false).unwrap(), Look::Retired);
    }

    #[test]
    fn a_ticket_that_only_quotes_the_ask_is_work_of_its_own() {
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        s.heard(AgentActivity::Ticket, &format!("Reword \"{ASK}\""));
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        assert!(s.calls("clock-out").is_empty());
    }

    #[test]
    fn an_unconfirmed_ask_the_swarm_shows_did_arrive_counts() {
        let s = Swarm::new(TASK);
        std::fs::write(s.rig.dir.path().join("ticket-disconnect"), "").unwrap();
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        std::fs::remove_file(s.rig.dir.path().join("ticket-disconnect")).unwrap();
        s.answered("completed");
        assert_eq!(s.look(false).unwrap(), Look::Retired);
        assert_eq!(s.calls("ticket").len(), 1);
    }

    #[test]
    fn a_job_shows_through_the_note_on_a_report_with_no_time() {
        let noted = format!("{JOBS}{}", crate::chat::OBSERVED_NOTE);
        assert!(left_running(&noted));
        assert!(!left_running("All done."));
    }

    #[test]
    fn an_ask_that_may_have_gone_isnt_sent_again_and_one_refused_is() {
        let s = Swarm::new(TASK);
        std::fs::write(s.rig.dir.path().join("ticket-disconnect"), "").unwrap();
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        std::fs::remove_file(s.rig.dir.path().join("ticket-disconnect")).unwrap();
        for waited in [false, true] {
            assert_eq!(s.look(waited).unwrap(), Look::Waiting);
        }
        assert_eq!(s.calls("ticket").len(), 1);
        s.age(61 * 60_000);
        assert_eq!(s.look(true).unwrap(), Look::Asked);
        assert_eq!(s.calls("ticket").len(), 2);

        let s = Swarm::new(TASK);
        std::fs::write(s.rig.dir.path().join("ticket-refused"), "ERR_USAGE bad").unwrap();
        assert!(s.look(false).is_err());
        assert!(s.look(true).is_err());
        assert_eq!(s.calls("ticket").len(), 2);
        assert!(s.calls("clock-out").is_empty());
    }

    #[test]
    fn work_that_arrived_since_the_windows_read_is_never_asked_about_or_lost() {
        for board in [EMPTY, TASK] {
            for busy in [
                r#"{"name":"eng","role":"eng","state":"idle","queued":1}"#,
                r#"{"name":"eng","role":"eng","state":"busy","active":"t9"}"#,
            ] {
                let s = Swarm::with(board, busy);
                for waited in [false, true] {
                    assert!(matches!(s.look(waited), Err(BridgeError::Invalid(_))));
                }
                assert!(s.calls("clock-out").is_empty());
                assert!(s.calls("ticket").is_empty());
            }
        }
    }

    #[test]
    fn a_handoff_cut_short_keeps_the_agent_while_the_board_cant_be_read() {
        let s = Swarm::new(TASK);
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        s.answered("interrupted");
        std::fs::write(s.rig.dir.path().join("list.json"), "not json").unwrap();
        assert_eq!(s.look(true).unwrap(), Look::Waiting);
        assert!(s.calls("clock-out").is_empty());
        std::fs::write(s.rig.dir.path().join("list.json"), TASK).unwrap();
        assert_eq!(s.look(true).unwrap(), Look::Asked);
    }

    #[test]
    fn an_old_ask_that_was_never_answered_keeps_the_agent_while_the_board_cant_be_read() {
        // One that may not have arrived, and one the agent did something else after.
        for lost in [true, false] {
            let s = Swarm::new(TASK);
            let gone = s.rig.dir.path().join("ticket-disconnect");
            if lost {
                std::fs::write(&gone, "").unwrap();
            }
            assert_eq!(s.look(false).unwrap(), Look::Asked);
            let _ = std::fs::remove_file(&gone);
            s.age(4 * 3_600_000);
            std::fs::write(s.rig.dir.path().join("list.json"), "not json").unwrap();
            assert_eq!(s.look(true).unwrap(), Look::Waiting, "lost: {lost}");
            assert!(s.calls("clock-out").is_empty());
            // Nor does an answer to it cover the work since.
            s.answered("completed");
            s.heard(AgentActivity::Ticket, "Fix the map");
            assert_eq!(s.look(true).unwrap(), Look::Waiting, "lost: {lost}");
            // A new agent of its name was never asked.
            s.heard(AgentActivity::Hired, "Joined.");
            assert_eq!(s.look(true).unwrap(), Look::Retired);
        }
    }

    #[test]
    fn an_earlier_message_asked_again_since_the_handoff_is_new_work() {
        for resent in [true, false] {
            let s = Swarm::new(TASK);
            let sent = |id: &str, cook: &str| Event::Sent {
                id: id.into(),
                at: crate::chat::now_ms(),
                text: "Fix the map".into(),
                to: s.project.id.clone(),
                label: cook.into(),
                cook: Some(cook.into()),
                context: None,
                author: Default::default(),
                ticket: Some("t0".into()),
                group_id: None,
                unwatched: false,
            };
            let again = |id: &str| Event::AskedAgain {
                id: id.into(),
                at: crate::chat::now_ms(),
                resent,
                ticket: Some("t9".into()),
                retry: Some(1),
                author: Default::default(),
            };
            s.write(&sent("m1", "eng"));
            s.write(&sent("m2", "qa"));
            assert_eq!(s.look(false).unwrap(), Look::Asked);
            s.answered("completed");
            s.write(&again("m1"));
            assert_eq!(s.look(false).unwrap(), Look::Asked, "resent: {resent}");
            assert!(s.calls("clock-out").is_empty());
            // Another agent's message says nothing about this one.
            s.write(&again("m2"));
            assert_eq!(s.look(false).unwrap(), Look::Retired);
        }
    }

    #[test]
    fn a_board_that_cant_be_read_keeps_the_agent_until_the_long_wait() {
        let s = Swarm::new("not json");
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert_eq!(s.look(true).unwrap(), Look::Retired);
    }
}
