//! A human message can be routed to a dedicated intake cook and handed off once.
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::{display_name, Event, Role, Threads};
use crate::agents::cook_label;
use crate::bridge::{BridgeError, KitchenBridge, Reply, Result};
use crate::preamble::{self, Scope, GUEST};
use crate::store::{read_json, write_json, Project};

pub(super) const HANDOFF: &str = "<!-- yoke:front-desk-handoff -->";
pub(super) const RECEIPT: &str = "<!-- yoke:front-desk-receipt -->";

#[derive(Serialize, Deserialize)]
struct Route {
    thread: String,
    project: String,
    cook: String,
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
) -> Result<()> {
    Ok(write_json(
        &record_path(b, id, "route")?,
        &Route {
            thread: thread.into(),
            project: project.id.clone(),
            cook: cook.into(),
        },
    )?)
}

pub(super) fn forget_route(b: &KitchenBridge, id: &str) {
    if let Ok(path) = record_path(b, id, "route") {
        let _ = fs::remove_file(path);
    }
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
) -> String {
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
    let text = preamble::with_context(context.as_deref(), &text);
    format!(
        "[Yoke front desk · message {id}]\n        {name} wrote about {scope}. {guest}{help}\n        Triage this message only. Answer quick questions yourself in Markdown. For a direct         answer, write ~/.yoke/replies/{id}.md using a temporary file and atomic rename.\n        For work or deeper research, select one existing helper in this project's roster using         its swarm handle. Write the following two lines to ~/.yoke/replies/{id}.1.md using a         temporary file and atomic rename. Replace example-helper with that handle.\n\n        {HANDOFF}\n        {{\"helper\":\"example-helper\"}}\n\n        Yoke tickets the helper with the person's original message and publishes the dispatch         status. End your turn after leaving the handoff. Keep reports, timers, staffing,         reviews, and merges with the project lead.\n\n        [End Yoke front desk]\n{text}"
    )
}

impl Dispatch {
    fn receipt(&self) -> String {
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
        let invalid =
            || Some("Couldn't verify this front desk handoff. Your request is still open.".into());
        let Ok(path) = record_path(b, id, "route") else {
            return Ok(invalid());
        };
        let Some(route) = read_json::<Route>(&path)? else {
            return Ok(invalid());
        };
        let events = self.load(thread)?;
        let Some(Event::Sent {
            text,
            context,
            to,
            author,
            cook: Some(cook),
            ..
        }) = events
            .iter()
            .find(|e| matches!(e, Event::Sent { id: sent, .. } if sent == id))
        else {
            return Ok(invalid());
        };
        if route.thread != thread
            || route.project != project.id
            || to != &project.id
            || cook != &route.cook
            || reply.is_final
            || !matches!(author.role, Role::Host | Role::Guest)
        {
            return Ok(invalid());
        }
        if events.iter().any(|e| {
            matches!(e, Event::Cancelled { id: original, .. } |
            Event::Reply { id: original, is_final: true, .. } if original == id)
        }) {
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
        let helper = request.helper;
        if helper == route.cook
            || helper == "sous"
            || crate::agents::check_cook(&helper).is_err()
            || b.front_desk(project).as_deref() == Some(helper.as_str())
            || !b
                .status(project)?
                .agents
                .iter()
                .any(|a| a.name == helper && a.role != "sous")
        {
            return Ok(Some(
                "Couldn't hand this off. Choose another helper in this project.".into(),
            ));
        }
        let label = cook_label(b, project, &helper)?;
        let scope = Scope {
            id: project.id.clone(),
            name: project.name.clone(),
            folder: project.folder.clone(),
            ..Scope::default()
        };
        let original = crate::bridge::with_library(b.store().dir(), project, thread, author, text);
        let text = preamble::with_context(
            context.as_deref(),
            &format!("The front desk handed you the person's original request below. Write the answer in Yoke.\n\n{original}"),
        );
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
        write_json(&record, &dispatch)?;
        Ok(Some(dispatch.receipt()))
    }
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
    fn simulated_pickup_is_under_ten_seconds_with_forty_lead_reports_pending() {
        let r = rig();
        let p = r.project(LOCAL, "chef", "/work/chef");
        let t = Threads::new(r.bridge.store().dir());
        r.bridge.set_front_desk(&p, Some("desk")).unwrap();
        let reports = r.dir.path().join("lead-reports");
        let queued: String = (0..40).map(|n| format!("report {n}\n")).collect();
        fs::write(&reports, &queued).unwrap();
        let picked_up = r.dir.path().join("desk-pickup");
        fs::write(
            r.dir.path().join("ticket-hook"),
            format!(
                "if [ \"$5\" = desk ] && [ \"$(wc -l < '{}')\" -eq 40 ]; then touch '{}'; fi\n",
                reports.display(),
                picked_up.display()
            ),
        )
        .unwrap();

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

    fn progress(id: &str) -> Reply {
        Reply {
            file: format!("{id}.1.md"),
            seq: Some(1),
            is_final: false,
            text: format!("{HANDOFF}\n{{\"helper\":\"fern\"}}"),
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
        assert!(body.contains(&format!("~/.yoke/replies/{id}.md")));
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
        let p = r.project(LOCAL, "chef", "/work/chef");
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
        let fails = r.dir.path().join("ticket-fails");
        fs::write(
            r.dir.path().join("ticket-hook"),
            format!(
                "if [ \"$5\" = desk ]; then echo 'ERR_KITCHEN unknown cook desk; available: sous, fern.' > '{0}'; else rm -f '{0}'; fi\n",
                fails.display()
            ),
        )
        .unwrap();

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
}
