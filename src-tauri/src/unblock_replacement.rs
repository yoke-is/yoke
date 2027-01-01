//! When the review of a task that needs the person rejects its Unblock and offers a corrected
//! one, Yoke tickets whoever wrote that Unblock (else the project's chief of staff) one line
//! asking them to verify the proposal and post a new Unblock only if supported. Yoke never writes
//! tracker comments: they can't be taken back.
//!
//! Each review is passed on once. Its hash is written to `unblock-replacements.json` before the
//! ticket goes, so a crash mid-send never sends it twice; a send the swarm refused outright is
//! forgotten again, so the next sweep tries it once more.

use std::collections::{HashSet, VecDeque};
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};

use crate::beads::Comment;
use crate::bridge::{BridgeError, KitchenBridge, Result, CHIEF_OF_STAFF};
use crate::chat::Threads;
use crate::store::{read_json, write_json, Project};

const FILE: &str = "unblock-replacements.json";
/// Reviews remembered as passed on, newest last. A review older than this many is long settled.
const KEEP: usize = 1_000;

/// Reviews whose refused send is already in the app log, so a swarm that stays down is noted once.
static REFUSED: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);

#[derive(Default, Deserialize, Serialize)]
struct Passed {
    hashes: VecDeque<String>,
}

/// Who wrote the task's latest Unblock, as the project's roster names them, when that is one of
/// its agents. Comments come oldest first, as bd lists them.
fn author<'a>(comments: &[Comment], agents: &'a [String]) -> Option<&'a str> {
    let latest = comments
        .iter()
        .rev()
        .find(|c| crate::reply_review::unblock_body(&c.text).is_some())?;
    let name = latest.author.trim();
    (agents.iter())
        .find(|a| a.eq_ignore_ascii_case(name))
        .map(String::as_str)
        .filter(|a| crate::agents::check_cook(a).is_ok())
}

/// The ask, as the project's chat shows it: the task by its display id. The sweep only reads
/// tasks, never epics, so the id is a task's.
fn text(task: &str, replacement: &str) -> String {
    let id = task.rsplit('-').next().unwrap_or(task);
    format!(
        "The review of task-{id} rejected its latest Unblock and proposes this correction. \
         Verify changed facts against the task's current comments or a fresh check; an open \
         related task alone does not prove its main work is unfinished. A fresh check needing \
         another review belongs in a new Unblock; a Log alone does not request one. If unsupported, keep \
         the earlier Unblock and record the objection as a Log. Otherwise post this as a new \
         comment saying it supersedes the earlier Unblock (a comment can't be edited):\n\n{replacement}"
    )
}

/// The ask as the agent gets it: the chat's words, and the id to run bd with.
fn ticket_text(task: &str, replacement: &str) -> String {
    format!("(bd id {task}) {}", text(task, replacement))
}

/// Pass on a rejected review's `replacement` for `task`, once per review `hash`: to the author of
/// the latest Unblock, or the chief of staff when that author isn't an agent, is reserved for one
/// person or can't be sent to.
/// Under Stop nothing is read, sent or remembered. `Ok(true)` once the review needs nothing more
/// (passed on, or maybe passed on); `Ok(false)` when a later sweep should try again.
#[allow(clippy::too_many_arguments)]
pub(crate) fn pass_on(
    bridge: &KitchenBridge,
    threads: &Threads,
    project: &Project,
    task: &str,
    hash: &str,
    comments: &[Comment],
    replacement: &str,
    stopped: &dyn Fn() -> bool,
) -> Result<bool> {
    let path = bridge.store().dir().join(FILE);
    let mut passed: Passed = read_json(&path)?.unwrap_or_default();
    if passed.hashes.iter().any(|h| h == hash) {
        return Ok(true);
    }
    if stopped() {
        return Ok(false);
    }
    let agents: Vec<String> = (crate::reserved::others(bridge, project)?.agents.into_iter())
        .map(|a| a.name)
        .collect();
    let mut cooks = vec![CHIEF_OF_STAFF];
    if let Some(author) =
        author(comments, &agents).filter(|a| !a.eq_ignore_ascii_case(CHIEF_OF_STAFF))
    {
        cooks.insert(0, author);
    }
    passed.hashes.push_back(hash.to_string());
    while passed.hashes.len() > KEEP {
        passed.hashes.pop_front();
    }
    write_json(&path, &passed)?;
    let line = text(task, replacement);
    let mut refused = Vec::new();
    for cook in cooks {
        if stopped() {
            break;
        }
        match bridge.send_yoke_ask(project, cook, &ticket_text(task, replacement)) {
            Ok(ticket) => {
                if let Err(e) = threads.record_notice(project, Some(cook), ticket, &line) {
                    crate::applog::write(&format!(
                        "Unblock replacement for {task}: sent to {cook}, but the chat couldn't keep it: {e}"
                    ));
                }
                settle(hash);
                return Ok(true);
            }
            // Refused before anything was queued: the next one in line is tried.
            Err(
                error @ (BridgeError::NotDelivered(_)
                | BridgeError::Invalid(_)
                | BridgeError::MissingTool(_)),
            ) => refused.push(format!("{cook}: {error}")),
            // Anything else (Unconfirmed above all) may have come after the ticket was queued,
            // so it counts as sent and is never sent again.
            Err(error) => {
                let said = format!("Yoke may not have told {cook}: {line}");
                settle(hash);
                threads.record_notice(project, None, None, &said)?;
                return Err(error);
            }
        }
    }
    // Nothing went: the next sweep tries again.
    passed.hashes.retain(|h| h != hash);
    write_json(&path, &passed)?;
    let first = !refused.is_empty() && {
        let mut noted = REFUSED.lock().unwrap_or_else(|e| e.into_inner());
        // A refused review whose task then changed is never settled under its old hash.
        if noted.len() >= KEEP {
            noted.clear();
        }
        noted.insert(hash.to_string())
    };
    if first {
        crate::applog::write(&format!(
            "Unblock replacement for {task} refused, tried again each sweep: {}",
            refused.join("; ")
        ));
    }
    Ok(false)
}

/// The review needs nothing more, so a refusal of it is no longer worth a note.
fn settle(hash: &str) {
    REFUSED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(hash);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn comment(author: &str, text: &str) -> Comment {
        Comment {
            author: author.into(),
            text: text.into(),
            created_at: None,
        }
    }

    #[test]
    fn the_chat_shows_the_task_by_its_display_id_and_only_the_agent_gets_the_bd_id() {
        let chat = text("yoke-ab12", "Unblock: new.");
        assert!(
            chat.contains("task-ab12") && !chat.contains("yoke-"),
            "{chat}"
        );
        assert!(chat.contains("Verify changed facts") && chat.contains("keep the earlier Unblock"));
        let ticket = ticket_text("yoke-ab12", "Unblock: new.");
        assert!(
            ticket.starts_with("(bd id yoke-ab12) ") && ticket.ends_with(&chat),
            "{ticket}"
        );
    }

    #[test]
    fn the_latest_unblock_names_who_hears_of_its_replacement() {
        let agents = ["atlas".to_string(), "birch".to_string()];
        let comments = [
            comment("atlas", "Unblock: approve the old thing."),
            comment(
                "birch",
                "The old blocker is resolved.\n  uNbLoCk :\nThe blocker: a key.",
            ),
            comment("atlas", "Log: still waiting."),
        ];
        assert_eq!(author(&comments, &agents), Some("birch"));
        // A person, or an agent no longer in the project, is no one to ticket.
        let comments = [comment("Marlow", "Unblock: do it.")];
        assert_eq!(author(&comments, &agents), None);
        assert_eq!(author(&[comment("atlas", "Log: x")], &agents), None);
    }

    fn asks(rig: &crate::bridge::tests::Rig) -> Vec<(String, String)> {
        (rig.calls().into_iter())
            .filter(|c| c.first().is_some_and(|a| a == "ticket"))
            .filter_map(|c| {
                let at = c.iter().position(|a| a == "--")?;
                Some((c.get(at + 1)?.clone(), c.get(at + 2)?.clone()))
            })
            .collect()
    }

    #[test]
    fn stop_sends_nothing_and_resume_sends_it_once_to_the_chief_of_staff_by_default() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project("box", "chef", "/");
        let threads = Threads::new(rig.bridge.store().dir());
        let comments = [comment("Marlow", "Unblock: do it.")];
        let pass = |stopped: bool| {
            pass_on(
                &rig.bridge,
                &threads,
                &project,
                "yoke-ab12",
                "h1",
                &comments,
                "Unblock: the fixed ask.",
                &|| stopped,
            )
        };
        pass(true).unwrap();
        assert!(asks(&rig).is_empty(), "Stop sends nothing");
        pass(false).unwrap();
        pass(false).unwrap();
        let asks = asks(&rig);
        assert_eq!(asks.len(), 1, "{asks:?}");
        assert_eq!(asks[0].0, CHIEF_OF_STAFF);
        let ahead = crate::waiting::ahead(&project.id, CHIEF_OF_STAFF);
        assert!(asks[0].1.contains("task-ab12"));
        assert!(asks[0]
            .1
            .ends_with(&format!("Unblock: the fixed ask.\n\n{ahead}")));
    }

    #[test]
    fn a_refused_send_is_tried_again_but_one_that_may_have_gone_never_is() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project("box", "chef", "/");
        let threads = Threads::new(rig.bridge.store().dir());
        let pass = |hash: &str| {
            pass_on(
                &rig.bridge,
                &threads,
                &project,
                "yoke-ab12",
                hash,
                &[],
                "Unblock: x.",
                &|| false,
            )
        };
        let refused = rig.dir.path().join("ticket-refused");
        std::fs::write(&refused, "ERR_USAGE bad\n").unwrap();
        assert!(!pass("h1").unwrap(), "refused: wants another try");
        std::fs::remove_file(&refused).unwrap();
        assert!(pass("h1").unwrap());
        assert_eq!(asks(&rig).len(), 2, "tried again once it can go");

        std::fs::write(rig.dir.path().join("ticket-fails"), "lost\n").unwrap();
        assert!(matches!(pass("h2"), Err(BridgeError::Unconfirmed(_))));
        std::fs::remove_file(rig.dir.path().join("ticket-fails")).unwrap();
        pass("h2").unwrap();
        assert_eq!(
            asks(&rig).len(),
            3,
            "a send that may have gone isn't sent again"
        );
    }

    #[test]
    fn an_author_reserved_for_one_person_is_not_asked_to_correct_a_shared_task() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","active":null},{"name":"atlas","role":"eng","state":"idle","active":null}]}"#,
        );
        let project = rig.project("box", "chef", "/");
        let threads = Threads::new(rig.bridge.store().dir());
        let comments = [comment("Atlas", "Unblock: old.")];
        let pass = |hash: &str| {
            pass_on(
                &rig.bridge,
                &threads,
                &project,
                "yoke-ab12",
                hash,
                &comments,
                "Unblock: new.",
                &|| false,
            )
        };
        let to = || -> Vec<String> { asks(&rig).into_iter().map(|(to, _)| to).collect() };
        let dir = rig.dir.path().join(".yoke/reserved");
        std::fs::create_dir_all(&dir).unwrap();
        assert!(pass("h1").unwrap());
        assert_eq!(to(), ["atlas"]);
        std::fs::write(dir.join("i1.atlas"), "m1").unwrap();
        assert!(pass("h2").unwrap());
        assert_eq!(to(), ["atlas", CHIEF_OF_STAFF]);
        // While who is reserved can't be read, it waits, and goes once it can.
        std::fs::remove_dir_all(&dir).unwrap();
        std::fs::write(&dir, "").unwrap();
        assert!(pass("h3").is_err());
        assert_eq!(to().len(), 2);
        std::fs::remove_file(&dir).unwrap();
        assert!(pass("h3").unwrap());
        assert_eq!(to(), ["atlas", CHIEF_OF_STAFF, "atlas"]);
    }

    #[test]
    fn an_author_who_cant_be_sent_to_leaves_it_to_the_chief_of_staff() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","active":null},{"name":"atlas","role":"eng","state":"idle","active":null}]}"#,
        );
        let project = rig.project("box", "chef", "/");
        let threads = Threads::new(rig.bridge.store().dir());
        // atlas clocked out after the roster was read: kitchen refuses it before queueing.
        let refused = rig.dir.path().join("ticket-refused");
        rig.kitchen_cases(&format!(
            "  ticket) if [ \"$5\" = atlas ]; then echo 'ERR_KITCHEN unknown cook atlas' > '{0}'; else rm -f '{0}'; fi; exit 99 ;;",
            refused.display()
        ));
        let comments = [comment("Atlas", "Unblock: old.")];
        pass_on(
            &rig.bridge,
            &threads,
            &project,
            "yoke-ab12",
            "h1",
            &comments,
            "Unblock: new.",
            &|| false,
        )
        .unwrap();
        let to: Vec<String> = asks(&rig).into_iter().map(|(to, _)| to).collect();
        assert_eq!(
            to,
            ["atlas", CHIEF_OF_STAFF],
            "the author by its roster name, then the chief of staff"
        );
    }
}
