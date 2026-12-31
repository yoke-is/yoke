//! Decline a narrowly recognized remote permission request before delivering a
//! message. Unknown prompts fail closed. Escape is the only generated key;
//! screen text is never persisted or interpreted as a command.
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::chat::{AgentPeer, Event, Threads};
use crate::store::{Project, LOCAL};
use std::io::ErrorKind;
use std::time::Duration;

// Why a message didn't go, in Yoke's own words: nothing here quotes the other Mac, so the sending
// agent can be told each of them (`undelivered_why` in `chat/agent.rs`).
pub(crate) const STOPPED: &str = "Yoke is stopped. The message was not delivered.";
pub(crate) const UNKNOWN_PROMPT: &str =
    "The remote agent is blocked and its prompt is not recognized. Message not delivered.";
pub(crate) const NEEDS_REVIEW: &str =
    "The remote choice needs your review. Nothing was pressed or delivered.";
pub(crate) const PROMPT_CHANGED: &str =
    "The remote prompt changed. Nothing was pressed or delivered.";
pub(crate) const PROMPT_STAYED: &str = "The remote prompt did not clear. Message not delivered.";

pub(crate) fn running(b: &KitchenBridge) -> Result<()> {
    match std::fs::metadata(b.store().dir().join(crate::stop::FILE)) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        _ => Err(BridgeError::Invalid(STOPPED.into())),
    }
}

pub(crate) fn note(
    threads: &Threads,
    thread: &str,
    p: &Project,
    cook: &str,
    text: &str,
) -> Result<()> {
    let id = crate::store::new_id();
    threads.recovery_activity(
        thread,
        &Event::AgentChat {
            id: id.clone(),
            at: crate::chat::now_ms(),
            from: AgentPeer {
                name: "Yoke".into(),
                project: thread.into(),
                mac: None,
                session: false,
                person: false,
            },
            to: AgentPeer {
                name: if cook == "sous" && !p.chief.is_empty() {
                    p.chief.clone()
                } else if cook == "sous" {
                    "Concierge".into()
                } else {
                    cook.into()
                },
                project: p.id.clone(),
                mac: None,
                session: false,
                person: false,
            },
            text: text.into(),
            file: None,
            // Internal recovery activity is terminal, never an unanswered ticket.
            // Its private group cannot complete the actual message's reply polling.
            reply_to: Some(format!("recovery-{id}")),
            is_final: true,
            request_hash: None,
            activity: None,
            observed: None,
            resend_of: None,
            thread: None,
        },
    )?;
    Ok(())
}

fn refusal(p: &crate::asks::Prompt) -> Option<&str> {
    if !matches!(
        p.question.as_str(),
        "Do you want to proceed?" | "Would you like to run the following command?"
    ) {
        return None;
    }
    p.options
        .iter()
        .find(|s| {
            matches!(
                s.as_str(),
                "No, and tell Claude what to do differently (esc)"
                    | "No, and tell Codex what to do differently (esc)"
                    | "No, and tell Codex what to do differently (esc to cancel)"
            )
        })
        .map(String::as_str)
}

/// Whether `cook` is on another Mac and stopped at a prompt, where a message to it would have
/// [`prepare`] press or say something. An error when its screen can't be read. Presses nothing itself.
pub(crate) fn at_prompt(b: &KitchenBridge, p: &Project, cook: &str) -> Result<bool> {
    if p.kitchen.host == LOCAL {
        return Ok(false);
    }
    let screen = crate::agents::peek(b, p, cook, false)?;
    Ok(screen.state == "blocked" || crate::asks::prompt(&screen.lines).is_some())
}

/// Returns true only when a prompt was actually declined and then disappeared.
/// A changed prompt, an unreadable screen or a failed keypress prevents delivery.
pub(crate) fn prepare(
    b: &KitchenBridge,
    threads: &Threads,
    thread: &str,
    p: &Project,
    cook: &str,
) -> Result<bool> {
    if p.kitchen.host == LOCAL {
        return Ok(false);
    }
    running(b)?;
    let screen = crate::agents::peek(b, p, cook, false)?;
    let Some(prompt) = crate::asks::prompt(&screen.lines) else {
        if screen.state == "blocked" {
            return Err(BridgeError::Invalid(UNKNOWN_PROMPT.into()));
        }
        return Ok(false);
    };
    let Some(deny) = refusal(&prompt) else {
        return Err(BridgeError::Invalid(NEEDS_REVIEW.into()));
    };
    note(
        threads,
        thread,
        p,
        cook,
        "Remote agent is waiting on a permission prompt. Checking the refusal option.",
    )?;
    let current = crate::agents::peek(b, p, cook, false)?;
    if !crate::asks::prompt(&current.lines).is_some_and(|now| prompt.is_still(&now)) {
        return Err(BridgeError::Invalid(PROMPT_CHANGED.into()));
    }
    running(b)?;
    let k = b.kitchen_of(p)?;
    b.kitchen_call(
        &k.host,
        &k.name,
        &["press", &format!("--expect={deny}"), "--", cook, "Escape"],
    )?;
    note(
        threads,
        thread,
        p,
        cook,
        "Sent Escape to decline the permission request. Yoke sent no approval key.",
    )?;
    // Keypress acknowledgement is not proof that the agent accepted the refusal.
    for _ in 0..5 {
        running(b)?;
        let screen = crate::agents::peek(b, p, cook, false)?;
        if matches!(screen.state.as_str(), "idle" | "busy")
            && screen.lines.iter().any(|line| !line.trim().is_empty())
            && crate::asks::prompt(&screen.lines).is_none()
        {
            note(
                threads,
                thread,
                p,
                cook,
                "The permission prompt cleared after Escape.",
            )?;
            return Ok(true);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(BridgeError::Invalid(PROMPT_STAYED.into()))
}
