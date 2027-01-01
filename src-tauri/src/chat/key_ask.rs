//! An agent's request for a key, by name and never with its value, and the answers it hears. Every
//! word here is Yoke's own: only the key's and the app's names are put in, a refusal quotes nothing
//! of the request, and none depends on a saved key. What is kept and limited is in `key_asks.rs`.

use super::*;
use crate::bridge::{not_open, CHIEF_OF_STAFF};
use crate::key_asks::{self, New, Refused, State};
use crate::redact::is_invisible;
use regex::{Captures, Regex};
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

/// What Yoke leaves of a request it has dealt with: read again after a quit, it only has to be moved.
const CLEARED: &str = "<!-- yoke:key cleared -->";
const UNREADABLE: &str = "Yoke took it for a request it can't read. If it was a chat post, write it again in a new file, with yoke:key only in the middle of a sentence and not as a comment, no fields named key with service, why or value, and each id or file name inside a sentence. In a request, the first line is <!-- yoke:key --> and nothing else. The JSON after it takes \"from\", \"key\" (the key's name), \"service\" and \"why\", may take \"app\", and takes nothing else";
/// Ends every refusal: a key can be in any field, and not every one can be told from a name.
const NEVER: &str = "Never write a key itself in a file or a chat. Yoke clears this file in the outbox, in case it holds one: delete any copy of your own";
const NOT_A_MEMBER: &str =
    "\"from\" must be the name of an agent of this project, or of a session connected to it";

/// What follows the marker of an outbox file that asks for a key, and whether that is the marker. A
/// file that only looks like a request is one too, to refuse: posted to the chat instead, it would
/// show whatever the agent put in it. It looks like one when it has the marker's two words where a
/// marker goes or, however its marker is spelled, when it has a request's fields or is one long word.
/// `from` is the agent whose name Yoke put above the text, if it did.
pub(super) fn request<'a>(text: &'a str, from: Option<&str>) -> Option<(&'a str, bool)> {
    static MARKER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^[\s\p{Cf}\p{Cc}]*<!--\s*yoke:key\s*-->").unwrap());
    // In a tag or comment, or at the start of a line. `keyboard` and `monkey` aren't the word.
    static NEAR: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?im)(?:<[\W_]*yoke|^[\W_]*yoke:)[\W_]*(?:[\w-]*[_-])?keys?(?:[^a-z]|$)")
            .unwrap()
    });
    // The comments a chat post can have.
    static KNOWN: LazyLock<Regex> = LazyLock::new(|| {
        let names = "quiet|attention|urgent|needs-answer|resolved|channel|answers|thread-name|meet";
        Regex::new(&format!(r"<!-- yoke:(?:{names})\b[^>]*-->")).unwrap()
    });
    if text.trim() == CLEARED {
        return Some((CLEARED, false));
    }
    if let Some(marker) = MARKER.find(text) {
        return Some((&text[marker.end()..], true));
    }
    let seen = |c: &char| c.is_whitespace() || !is_invisible(*c);
    let plain: String = text.chars().filter(seen).collect();
    let by = from.map_or(String::new(), |from| format!("**{from}:**"));
    let own = KNOWN.replace_all(&plain, "").replacen(&by, "", 1);
    // A comment Yoke doesn't know, or talk of a `yoke:` one, can be a misspelled marker.
    let odd = own.contains("<!--") || own.to_ascii_lowercase().contains("yoke:");
    let near = NEAR.is_match(&plain) || has_fields(&own, odd) || is_one_word(&own, odd);
    near.then(|| (text.find('{').map_or("", |at| &text[at..]), false))
}

/// Whether `text` has a field `key` and another of a request's, in JSON, YAML or the like. Settings
/// and translations have `key` and `value` too: below no `odd` marker, only a value like a key counts.
fn has_fields(text: &str, odd: bool) -> bool {
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        let name = r#"(?im)(?:^|[{,])[^\w\n{,]*(?:(key)|(service|why)|value)["'”’`*]*\s*[:=]"#;
        let word = r#"(?:[ \t]*["'`]*([^\s"'`,}]{12,}))?"#;
        Regex::new(&format!("{name}{word}")).unwrap()
    });
    let digit = |v: &str| v.contains(|c: char| c.is_ascii_digit()) && !v.contains("://");
    let asks = |f: &Captures| {
        let holds = f.get(3).is_some_and(|v| digit(v.as_str()));
        f.get(1).is_none() && (f.get(2).is_some() || holds || odd)
    };
    let fields: Vec<_> = FIELD.captures_iter(text).collect();
    fields.iter().any(|f| f.get(1).is_some()) && fields.iter().any(asks)
}

/// Whether `text` is a single word a key could be: a long one with a digit or a capital inside, and
/// no link or `#`. Alone it is. Below a line of words it is only when something says it is a key: a
/// label such as `key:` before it, an `odd` marker, or those words. Else it is an id or a name.
fn is_one_word(text: &str, odd: bool) -> bool {
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)<[^>]*>|```\w*").unwrap());
    const NAMED: &str = "(?:key|value|secret|token|credential|password)s?";
    static WORD: LazyLock<Regex> = LazyLock::new(|| {
        let label = format!(r"[\w-]*{NAMED}\W*[:=]\W*");
        Regex::new(&format!(r"(?i)^\W*({label})?([^\s#]{{12,}})\W*$")).unwrap()
    });
    static SAYS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(&format!(r"(?i)(?:^|[^a-z]|api){NAMED}(?:[^a-z]|$)")).unwrap());
    let bare = TAG.replace_all(text, "\n");
    let lines: Vec<&str> = bare.lines().filter(|l| !l.trim().is_empty()).collect();
    let (Some(line), true) = (lines.last(), lines.len() < 3) else {
        return false;
    };
    WORD.captures(line).is_some_and(|found| {
        let word = &found[2];
        let capital = |p: &[u8]| p[0].is_ascii_lowercase() && p[1].is_ascii_uppercase();
        let digit = word.contains(|c: char| c.is_ascii_digit());
        // Chinese, Japanese and Thai put no spaces between words, so a sentence of theirs is one.
        let sentence = word.contains(|c: char| c.is_alphabetic() && !c.is_ascii());
        let named = found.get(1).is_some() || SAYS.is_match(lines[0]) || odd;
        (digit || word.as_bytes().windows(2).any(capital))
            && !(sentence || word.contains("://") || line.contains("]("))
            && (lines.len() == 1 || named)
    })
}

/// Keeps the request `body` of outbox file `file`, or leaves its sender the reason it was refused, and
/// clears the file either way: one that is kept can hold a key too. The sender is `known`, or else who
/// the request says it is. Whether the file is done with: not once everything is stopped. An error is
/// "couldn't check" or "couldn't clear", and the file waits for the next read.
pub(super) fn take(
    bridge: &KitchenBridge,
    project: &Project,
    (file, body, marked): (&str, &str, bool),
    known: Option<&str>,
    deliver: &dyn Fn() -> bool,
) -> Result<bool> {
    let store = bridge.store();
    let unkept = |_| BridgeError::Failed("a request for a key couldn't be checked or kept".into());
    let clear = || -> Result<bool> {
        bridge.replace_outbox(project, file, CLEARED)?;
        key_asks::came_in(store, &project.id, file, true).map_err(unkept)?;
        Ok(true)
    };
    // Kept or refused already, before Yoke quit or the file couldn't be cleared.
    if body == CLEARED || key_asks::came_in(store, &project.id, file, false).map_err(unkept)? {
        return clear();
    }
    // Read by itself, so a session hears why even when the rest can't be read.
    let mut read = serde_json::Deserializer::from_str(body).into_iter::<serde_json::Value>();
    let claimed = read.next().and_then(|v| v.ok());
    let from = claimed.as_ref().and_then(|v| v["from"].as_str());
    let from = from.unwrap_or_default().trim().to_string();
    let why = match serde_json::from_str::<Request>(body) {
        Err(_) => UNREADABLE.to_string(),
        Ok(_) if !marked => UNREADABLE.to_string(),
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
                file: Some(file.into()),
            };
            if !deliver() {
                return Ok(false);
            }
            match key_asks::add(store, new, now) {
                Ok(_) => return clear(),
                Err(refused) => refusal(&refused, now)?,
            }
        }
    };
    if !deliver() {
        return Ok(false);
    }
    let why =
        format!("Nobody saw this post, and the owner wasn't asked for a key: {why}. {NEVER}.");
    let from = known.unwrap_or(&from);
    agent::tell_session(bridge, project, from, (file, None), &why, &|| true);
    clear()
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
/// told first, and only one that surely didn't go is tried again, at the next read. One for an agent
/// waits while its swarm isn't open, as after a Resume until the swarm is back.
pub(super) fn tell(
    bridge: &KitchenBridge,
    project: &Project,
    deliver: &dyn Fn() -> bool,
) -> Result<()> {
    let store = bridge.store();
    let unkept = |_| BridgeError::Failed("answers about keys couldn't be read or kept".into());
    let mut failed = None;
    // Asked once for all the answers, and not at all for a session's.
    let mut open = None;
    for (ask, app) in key_asks::untold(store, &project.id, key_asks::time()).map_err(unkept)? {
        let Some(text) = words(ask.state, &ask.key, &app) else {
            continue;
        };
        if !deliver() {
            break;
        }
        let lead = ask.from == agent::chief(project);
        if !crate::session_members::connected(store, &project.id, &ask.from) {
            let status = || bridge.status(project).map_err(|e| failed = Some(e)).is_ok();
            if !*open.get_or_insert_with(status) {
                continue;
            }
        }
        let member = match agent::member(bridge, project, &ask.from) {
            Ok(member) => member,
            Err(error) => {
                failed.get_or_insert(error);
                continue;
            }
        };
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
            agent::Member::Agent if lead => bridge
                .send_yoke_ask(project, CHIEF_OF_STAFF, &text)
                .map(drop),
            agent::Member::Agent => bridge.send_yoke_ask(project, &ask.from, &text).map(drop),
            // It left the project: there is no one to tell.
            _ => Ok(()),
        };
        if let Err(error) = sent {
            if matches!(error, BridgeError::NotDelivered(_)) || not_open(&error) {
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
