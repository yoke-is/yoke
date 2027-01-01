//! An agent's request for a key, by name and never with its value, and the answers it hears. Every
//! word here is Yoke's own: only the key's and the app's names are put in, a refusal quotes nothing
//! of the request, and none depends on a saved key. What is kept and limited is in `key_asks.rs`.

use super::*;
use crate::bridge::CHIEF_OF_STAFF;
use crate::key_asks::{self, New, Refused, State};
use regex::Regex;
use std::sync::LazyLock;

/// A request, as its outbox file states it after the marker.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    from: String,
    key: String,
    #[serde(default)]
    app: Option<String>,
    service: String,
    why: String,
}

const UNREADABLE: &str = "Yoke can't read this request. It takes \"from\", \"key\" (the key's name), \"service\" and \"why\", may take \"app\", and takes nothing else. Never write a key itself in a file or a chat: if this file holds one, delete it from the outbox's sent folder";
const NOT_A_MEMBER: &str =
    "\"from\" must be the name of an agent of this project, or of a session connected to it";

/// What follows the marker of an outbox file that asks for a key. One with the marker slightly off
/// is one too: posted to the chat instead, it would show whatever the agent put in it.
pub(super) fn request(text: &str) -> Option<&str> {
    static MARKER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^[\s\p{Cf}\p{Cc}]*<!--\s*yoke:key\s*-->").unwrap());
    Some(&text[MARKER.find(text)?.end()..])
}

/// Keeps the request `body` of outbox file `file`, or leaves its sender the reason it was refused.
/// Whether the file is done with: not once everything is stopped. An error is "couldn't check", and
/// the file waits for the next read.
pub(super) fn take(
    bridge: &KitchenBridge,
    project: &Project,
    (file, body): (&str, &str),
    deliver: &dyn Fn() -> bool,
) -> Result<bool> {
    // Read by itself, so a session hears why even when the rest can't be read.
    let claimed = serde_json::from_str::<serde_json::Value>(body).ok();
    let from = claimed.as_ref().and_then(|v| v["from"].as_str());
    let from = from.unwrap_or_default().trim().to_string();
    let why = match serde_json::from_str::<Request>(body) {
        Err(_) => UNREADABLE.to_string(),
        Ok(_) if !is_member(agent::member(bridge, project, &from)?) => NOT_A_MEMBER.to_string(),
        Ok(r) => {
            let now = key_asks::time();
            let new = New {
                project: project.id.clone(),
                from: r.from.trim().into(),
                key: r.key,
                app: r.app,
                service: r.service,
                why: r.why,
            };
            if !deliver() {
                return Ok(false);
            }
            match key_asks::add(bridge.store(), new, now) {
                Ok(_) => return Ok(true),
                Err(refused) => refusal(&refused, now)?,
            }
        }
    };
    if !deliver() {
        return Ok(false);
    }
    let why = format!("The owner wasn't asked for a key: {why}.");
    agent::tell_session(bridge, project, &from, (file, None), &why, &|| true);
    Ok(true)
}

fn is_member(member: agent::Member) -> bool {
    matches!(member, agent::Member::Agent | agent::Member::Session)
}

/// Why an ask was refused, for its agent. An error when nothing was decided yet.
fn refusal(refused: &Refused, now: u64) -> Result<String> {
    let again = |at: &u64| match at.saturating_sub(now).div_ceil(60 * 60) {
        0 | 1 => "Ask again in an hour".to_string(),
        hours => format!("Ask again in {hours} hours"),
    };
    Ok(match refused {
        Refused::Form => "\"key\" must be a name code can read (letters, digits and _, at most 64) and never a key itself, \"service\" at most 40 characters and \"why\" at most 200. A long name that looks like a key is refused too: use a shorter one, in capitals".into(),
        Refused::NotHere => "this project isn't on the owner's Mac, where its keys are kept".into(),
        Refused::NoSuchApp => "no app of this project that is up has the name in \"app\". Leave \"app\" out for the project's own".into(),
        Refused::NoWorker => "this app's config names no Worker (\"main\"), and a static site can't use a key".into(),
        Refused::AlreadyAsked => "that key was already asked for, for that app, and that request hasn't ended yet. Whoever it is from hears when it is answered".into(),
        Refused::NotNow(at) => format!("the owner chose Not now for that key. {}", again(at)),
        Refused::TooManyOpen => "three requests of this project already wait for the owner, the most at once. Ask again once one is answered".into(),
        Refused::TooManyToday(at) => format!("this project made ten requests in 24 hours, the most it can. {}", again(at)),
        // What went wrong can name files, so it isn't passed on.
        Refused::Failed(_) => {
            let why = "a request for a key couldn't be checked or kept";
            return Err(BridgeError::Failed(why.into()));
        }
    })
}

/// What the agent hears when its ask comes into `state`; nothing while it waits for the owner.
fn words(state: State, key: &str, app: &str) -> Option<String> {
    Some(match state {
        State::Open => return None,
        State::Saved => format!("note that the owner saved {key} for {app}. The running app doesn't have it yet. It goes with the next deploy, which the owner starts in the Ship tab."),
        State::Sent => format!("check {app} now. A deploy just sent it the {key} saved in Yoke. Yoke can't tell whether the key works."),
        State::Declined => format!("don't ask for {key} for {app} again for 24 hours. The owner chose Not now."),
        State::Removed => format!("note that the owner removed {key} for {app} in Yoke. The running app may still have it until the next deploy."),
    })
}

/// Tells `project`'s agents the answers they haven't heard, each at most once: it is recorded as
/// told first, and only one that surely didn't go is tried again, at the next read.
pub(super) fn tell(
    bridge: &KitchenBridge,
    project: &Project,
    deliver: &dyn Fn() -> bool,
) -> Result<()> {
    let store = bridge.store();
    let unkept = |_| BridgeError::Failed("answers about keys couldn't be read or kept".into());
    let mut failed = None;
    for (ask, app) in key_asks::untold(store, &project.id, key_asks::time()).map_err(unkept)? {
        let Some(text) = words(ask.state, &ask.key, &app) else {
            continue;
        };
        let member = agent::member(bridge, project, &ask.from)?;
        if !deliver() {
            break;
        }
        if !key_asks::mark_told(store, &ask, true, key_asks::time()).map_err(unkept)? {
            continue;
        }
        let sent = match member {
            agent::Member::Session => {
                let id = format!("{}{:?}", ask.id, ask.state);
                let text = format!("Yoke, not a person, asks: {text}");
                crate::session_inbox::leave_key_answer(bridge, project, &ask.from, &id, &text)
            }
            agent::Member::Agent if ask.from == agent::chief(project) => bridge
                .send_yoke_ask(project, CHIEF_OF_STAFF, &text)
                .map(drop),
            agent::Member::Agent => bridge.send_yoke_ask(project, &ask.from, &text).map(drop),
            // It left the project: there is no one to tell.
            _ => Ok(()),
        };
        if let Err(error) = sent {
            if matches!(error, BridgeError::NotDelivered(_)) {
                key_asks::mark_told(store, &ask, false, key_asks::time()).map_err(unkept)?;
            }
            failed.get_or_insert(BridgeError::Failed(
                "an agent may not have heard what became of the key it asked for".into(),
            ));
        }
    }
    failed.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests;
