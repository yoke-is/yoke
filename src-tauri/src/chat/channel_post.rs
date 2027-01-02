//! An outbox post that says where in the chat it goes. `<!-- yoke:channel NAME -->` among the
//! markers a plain post starts with, or `"channel":"NAME"` in an agent-chat request, names its
//! channel; `<!-- yoke:answers msg-ID -->`, or `"answers":"msg-ID"`, the message it answers.

use super::Event;
use crate::channels::View;

const CHANNEL: &str = "<!-- yoke:channel ";
const ANSWERS: &str = "<!-- yoke:answers ";
const CLOSE: &str = "-->";

/// Where a post goes, as it says itself.
#[derive(Debug, PartialEq)]
pub(super) enum Goes {
    General,
    To(String),
    /// In the thread and channel of the message with this id.
    Answers(String),
    /// Something at its start is meant to name a channel or message, but isn't one marker.
    Unreadable,
}

/// The `<!-- yoke:… -->` markers `text` starts with, each on one line, and the rest.
fn markers(text: &str) -> (&str, &str) {
    let mut end = 0;
    while text[end..].trim_start().starts_with("<!-- yoke:") {
        let from = text.len() - text[end..].trim_start().len();
        let line = text[from..].lines().next().unwrap_or_default();
        let Some(close) = line.find(CLOSE) else { break };
        end = from + close + CLOSE.len();
    }
    text.split_at(end)
}

/// Whether the comments `text` starts with, closed or not, speak of a `yoke:channel` or a
/// `yoke:answers`, however it is spelled.
fn speaks_of_one(text: &str) -> bool {
    let lines: usize = text
        .split_inclusive('\n')
        .take_while(|l| l.trim().is_empty() || l.trim_start().starts_with('<'))
        .map(str::len)
        .sum();
    let mut comments = 0;
    while text[comments..].trim_start().starts_with("<!") {
        match text[comments..].find(CLOSE) {
            Some(close) => comments += close + CLOSE.len(),
            None => comments = text.len(),
        }
    }
    let start = &text[..lines.max(comments)];
    let letters: String = start.chars().filter(|c| c.is_alphanumeric()).collect();
    let letters = letters.to_lowercase();
    letters.contains("yokechannel") || letters.contains("yokeanswer")
}

/// Where a post goes, and the post without the marker that says so. Only one marker, as written
/// down for agents, counts; a start that speaks of one any other way is never taken for a post
/// that names none, which General would show to everyone. A channel's stands alone on its line:
/// it ends at the first `-->`, so a channel's name that holds one, as people see it or as its #tag,
/// is cut short there, and always leaves the rest of itself on that line.
pub(super) fn split(text: &str) -> (Goes, String) {
    let (mut head, body) = markers(text);
    let mut goes = Goes::General;
    let mut rest = String::new();
    while let Some(close) = head.find(CLOSE) {
        let (marker, after) = head.split_at(close + CLOSE.len());
        let named = |open: &str| {
            let name = marker.trim_start().strip_prefix(open)?;
            let name = name.trim_end_matches(CLOSE).trim();
            (!name.is_empty()).then(|| name.to_string())
        };
        let place = named(CHANNEL).map(Goes::To);
        match place.or_else(|| named(ANSWERS).map(|m| Goes::Answers(message_id(&m).into()))) {
            Some(place) if goes == Goes::General => {
                let past = &text[text.len() - body.len() - after.len()..];
                let past = past.lines().next().unwrap_or_default();
                if matches!(place, Goes::To(_)) && !past.trim().is_empty() {
                    return (Goes::Unreadable, text.to_string());
                }
                goes = place;
            }
            _ => rest.push_str(marker),
        }
        head = after;
    }
    rest.push_str(body);
    if speaks_of_one(&rest) {
        return (Goes::Unreadable, text.to_string());
    }
    match goes {
        Goes::To(_) | Goes::Answers(_) => (goes, rest.trim_start().to_string()),
        _ => (goes, text.to_string()),
    }
}

/// The id a message is named by, with or without its `msg-`.
pub(super) fn message_id(name: &str) -> &str {
    name.strip_prefix("msg-").unwrap_or(name)
}

/// An agent-chat request's text as a post. The chat shows a post as the Concierge's, so one from
/// another agent says whose it is, on a line of its own so that a list or code block it starts
/// with still draws.
pub(super) fn signed(from: Option<&str>, text: &str) -> String {
    let (head, body) = markers(text);
    let by = from.map_or(String::new(), |from| format!("**{from}:**\n\n"));
    let body = body.trim_start();
    format!("{head}\n{by}{body}").trim_start().to_string()
}

/// The agent `signed` says a post is from. A post of the lead's own from before `unsigned` can look
/// the same. `postedBy` in src/thread.ts reads it likewise.
pub(crate) fn signer(text: &str) -> Option<&str> {
    let (by, _) = markers(text).1.trim_start().split_once("\n\n")?;
    let name = by.strip_prefix("**")?.strip_suffix(":**")?;
    (!name.contains(['*', '\n'])).then_some(name)
}

/// The lead's own post, which `signer` must not take for another agent's: a bold label alone on its
/// first line gets a space after it, which Markdown doesn't draw.
pub(super) fn unsigned(text: String) -> String {
    let Some(line) = signer(&text).map(|name| format!("**{name}:**")) else {
        return text;
    };
    text.replacen(&line, &format!("{line} "), 1)
}

/// Posts from before this moment (2026-12-25 UTC) may lack `by_concierge` though the Concierge wrote
/// them: Yoke 0.1.34, out on 2026-12-23, was the first to record it.
const MARKED_SINCE: u64 = 1_798_156_800_000;

/// Who a post is from: the agent that signed it, else `lead`, or None for a note of Yoke's own.
pub(crate) fn author<'a>(
    at: u64,
    by_concierge: bool,
    text: &'a str,
    lead: &'a str,
) -> Option<&'a str> {
    match by_concierge {
        true => Some(signer(text).unwrap_or(lead)),
        false => (at < MARKED_SINCE).then_some(lead),
    }
}

/// Who a post by `cook` is from, in a reason it isn't posted.
fn who(cook: Option<&str>) -> String {
    cook.map_or("the project's lead".into(), |cook| format!("@{cook}"))
}

/// The id of the channel that message `id` of the chat `events` is in (none for General), for a
/// post by `cook` that answers it, or why it isn't posted. The rule is `find`'s: an agent posts
/// only in a channel that holds it, and never in answer to a message only the host sees
/// (`private_to_host`). The reason names only the message, as the sender did.
pub(super) fn answered<'a>(
    view: &'a View,
    events: &[Event],
    id: &str,
    cook: Option<&str>,
) -> std::result::Result<Option<&'a str>, String> {
    let deleted =
        |e: &Event| matches!(e, Event::Cancelled { id: gone, deleted: true, .. } if gone == id);
    // Help's talk is the host's own and has no threads.
    let message = events.iter().find(|e| match e {
        // A note that a send may not have arrived is a detail of that message, and says neither who
        // may see it nor its channel.
        Event::Posted { file, .. } if super::is_unconfirmed_file(file) => false,
        Event::Sent { id: m, .. } | Event::Posted { id: m, .. } | Event::Steered { id: m, .. } => {
            m == id
        }
        Event::Bot {
            id: m, role, alias, ..
        } => m == id && role == "me" && alias != "help",
        _ => false,
    });
    let message = message.filter(|_| !events.iter().any(deleted));
    let Some(message) = message else {
        return Err(format!(
            "there is no message \"msg-{id}\" in this project's chat"
        ));
    };
    // A post goes to everyone in its channel, and an older Yoke doesn't read what it answers.
    if super::private_to_host(message) {
        return Err(format!(
            "only the project's owner sees \"msg-{id}\", so only a reply to it can answer it"
        ));
    }
    let Some(channel) = crate::channels::added_of(view, message) else {
        return Ok(None);
    };
    if channel.refusal(cook).is_some() {
        let who = who(cook);
        return Err(format!("{who} isn't in the channel \"msg-{id}\" is in"));
    }
    Ok(Some(&channel.id))
}

/// A channel's name as a message's #tag writes it.
fn tag(name: &str) -> String {
    let words: Vec<_> = name
        .trim()
        .trim_start_matches('#')
        .split_whitespace()
        .collect();
    words.join("-").to_lowercase()
}

/// The id of the channel a post by `cook` (the project's lead when None) that names `name` goes
/// in, or why it isn't posted. A channel is named by its id, or by its name as a message's #tag
/// is, whatever its case. An agent posts only in a channel that holds it. The reason names the
/// channel only as the sender did.
pub(super) fn find<'a>(
    view: &'a View,
    name: &str,
    cook: Option<&str>,
) -> std::result::Result<&'a str, String> {
    let by_id = view.channels.iter().find(|c| c.id == name);
    let mut named = view.channels.iter().filter(|c| tag(&c.name) == tag(name));
    let channel = match (by_id, named.next(), named.next()) {
        (Some(c), ..) | (None, Some(c), None) => c,
        (None, Some(_), Some(_)) => return Err(format!("two channels share the name \"{name}\"")),
        (None, None, _) => return Err(format!("there is no channel \"{name}\" in this project")),
    };
    if channel.refusal(cook).is_some() {
        let who = who(cook);
        return Err(format!("{who} isn't in the channel \"{name}\""));
    }
    Ok(&channel.id)
}
