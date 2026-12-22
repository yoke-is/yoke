//! Auto-retire's last look at an idle agent. The window keeps the clock (`src/autoRetire.ts`);
//! this decides whether the agent is finished: one waiting on a job it left running is not, and
//! one that still has tasks in progress is asked for a short handoff first and retired once it
//! has answered. The ask is a line in the project's chat, and that line is also how the next look
//! knows it was made, so a restart never loses it.

use serde::Serialize;

use crate::beads;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::chat::{AgentActivity, Event, Role, Threads};
use crate::store::Project;

/// What a look at an idle agent came to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Look {
    Retired,
    /// Asked for a handoff: it is retired after it has answered.
    Asked,
    /// Left alone until it has been idle for the long wait.
    Waiting,
}

/// How the ask starts, which is also how it is recognized in the chat.
const ASK: &str = "Yoke retires finished agents, and you have nothing queued.";

/// The swarm runtime ends a turn's report with this when jobs the agent started still run.
const RUNNING: &str = "\nBackground work remains: [";
const RUNNING_END: &str = "these tasks are not awaited.";

fn left_running(report: &str) -> bool {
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

/// Whether the last thing `cook` was sent is the ask for a handoff. Work sent since then means a
/// new handoff.
fn asked(history: &[Event], cook: &str) -> bool {
    history
        .iter()
        .rev()
        .find_map(|e| match e {
            Event::Sent {
                author,
                cook: None,
                text,
                ..
            } if author.role == Role::Notice => text.starts_with(&uncertain(cook)).then_some(true),
            Event::Sent {
                author,
                cook: Some(to),
                text,
                ..
            } if to == cook => Some(author.role == Role::Notice && text.contains(ASK)),
            Event::AgentChat {
                activity:
                    Some(AgentActivity::Ticket | AgentActivity::Hired | AgentActivity::ClockedOut),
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

/// Retire `cook` if it is finished. `waited`: it has been idle for the long wait too, so a job
/// still running, or a Board that can't be read, no longer keeps it.
pub fn look(
    b: &KitchenBridge,
    threads: &Threads,
    project: &Project,
    cook: &str,
    waited: bool,
) -> Result<Look> {
    let history = threads.load(&project.id)?;
    if !asked(&history, cook) {
        // While the agents' reports can't be read, a running job wouldn't show.
        if !waited && (threads.activity_unread(&project.id) || has_job_running(&history, cook)) {
            return Ok(Look::Waiting);
        }
        let beads = match beads::list(b, project) {
            Ok(beads) => beads,
            Err(_) if !waited => return Ok(Look::Waiting),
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
            let text = ask(&mine);
            return match b.send_yoke_ask(project, cook, &text) {
                Ok(ticket) => {
                    threads.record_notice(project, Some(cook), ticket, &text)?;
                    Ok(Look::Asked)
                }
                // It may be queued, so it counts as asked and isn't sent again.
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
    crate::agents::clock_out(b, project, cook, false)?;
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

        fn look(&self, waited: bool) -> Result<Look> {
            look(
                &self.rig.bridge,
                &self.threads,
                &self.project,
                "eng",
                waited,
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
            let dir = self.rig.bridge.store().dir().join("threads");
            std::fs::create_dir_all(&dir).unwrap();
            let mut log = std::fs::File::options()
                .create(true)
                .append(true)
                .open(dir.join(format!("{}.jsonl", self.project.id)))
                .unwrap();
            writeln!(log, "{}", serde_json::to_string(&event).unwrap()).unwrap();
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
        // Answered and idle again.
        assert_eq!(s.look(false).unwrap(), Look::Retired);
        assert_eq!(s.calls("ticket").len(), 1);
        assert_eq!(s.calls("clock-out").len(), 1);
        // Work it was given after an ask needs a handoff of its own.
        s.heard(AgentActivity::Ticket, "Fix the review findings");
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        assert_eq!(s.calls("ticket").len(), 2);
    }

    #[test]
    fn an_ask_that_may_have_gone_isnt_sent_again_and_one_refused_is() {
        let s = Swarm::new(TASK);
        std::fs::write(s.rig.dir.path().join("ticket-disconnect"), "").unwrap();
        assert_eq!(s.look(false).unwrap(), Look::Asked);
        std::fs::remove_file(s.rig.dir.path().join("ticket-disconnect")).unwrap();
        assert_eq!(s.look(false).unwrap(), Look::Retired);
        assert_eq!(s.calls("ticket").len(), 1);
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
    fn a_board_that_cant_be_read_keeps_the_agent_until_the_long_wait() {
        let s = Swarm::new("not json");
        assert_eq!(s.look(false).unwrap(), Look::Waiting);
        assert_eq!(s.look(true).unwrap(), Look::Retired);
    }
}
