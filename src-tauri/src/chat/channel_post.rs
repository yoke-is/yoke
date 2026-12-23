//! An outbox post that names the chat channel it goes in: `<!-- yoke:channel NAME -->` among the
//! markers a plain post starts with, or `"channel":"NAME"` in an agent-chat request.

use crate::channels::{View, GENERAL};

const OPEN: &str = "<!--";
const CLOSE: &str = "-->";
const NAMES: &str = "yoke:channel";

/// The comments `text` starts with, such as Yoke's own markers, and the rest.
fn comments(text: &str) -> (&str, &str) {
    let mut end = 0;
    while text[end..].trim_start().starts_with(OPEN) {
        let Some(close) = text[end..].find(CLOSE) else {
            break;
        };
        end += close + CLOSE.len();
    }
    text.split_at(end)
}

/// What a `yoke:channel` comment, or one left open, says after those words.
fn named(comment: &str) -> Option<&str> {
    let said = comment.trim_start().strip_prefix(OPEN)?.trim_start();
    let is = said.get(..NAMES.len())?.eq_ignore_ascii_case(NAMES);
    is.then(|| said[NAMES.len()..].trim_end_matches(CLOSE).trim())
}

/// The channel a post names, and the post without that marker. A marker Yoke can't read gives a
/// name no channel has, so its post is never taken for one that names none and shown in General.
pub(super) fn split(text: &str) -> (Option<String>, String) {
    let (mut head, body) = comments(text);
    let mut name = None;
    let mut kept = String::new();
    while let Some(close) = head.find(CLOSE) {
        let (comment, after) = head.split_at(close + CLOSE.len());
        match named(comment) {
            Some(channel) => name = name.or_else(|| Some(channel.to_string())),
            None => kept.push_str(comment),
        }
        head = after;
    }
    // Left open, it has no end to read a name up to.
    if named(body).is_some() {
        name = Some(String::new());
    }
    match name {
        Some(name) => (Some(name), (kept + body).trim_start().to_string()),
        None => (None, text.to_string()),
    }
}

/// An agent-chat request to `channel` as the plain post it is. The chat shows a post as the
/// Concierge's, so one from another agent says whose it is, on a line of its own so that a list
/// or code block it starts with still draws.
pub(super) fn plain(channel: &str, from: Option<&str>, text: &str) -> String {
    let channel = channel.split_whitespace().collect::<Vec<_>>().join(" ");
    let (head, body) = comments(text);
    let by = from.map_or(String::new(), |from| format!("**{from}:**\n\n"));
    let body = body.trim_start();
    format!("{OPEN} {NAMES} {channel} {CLOSE}\n{head}\n{by}{body}")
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
    let tag = |s: &str| {
        let words: Vec<_> = s
            .trim()
            .trim_start_matches('#')
            .split_whitespace()
            .collect();
        words.join("-").to_lowercase()
    };
    let by_id = view.channels.iter().find(|c| c.id == name);
    let mut named = view.channels.iter().filter(|c| tag(&c.name) == tag(name));
    let channel = match (by_id, named.next(), named.next()) {
        (Some(c), ..) | (None, Some(c), None) => c,
        (None, Some(_), Some(_)) => return Err(format!("two channels share the name \"{name}\"")),
        (None, None, _) => return Err(format!("there is no channel \"{name}\" in this project")),
    };
    if channel.refusal(cook).is_some() {
        let who = cook.map_or("the project's lead".into(), |cook| format!("@{cook}"));
        return Err(format!("{who} isn't in the channel \"{name}\""));
    }
    Ok(&channel.id)
}

/// Whether `events` hold a post kept outside General.
pub fn any_placed(view: &View, events: &[super::Event]) -> bool {
    events.iter().any(|e| {
        matches!(e, super::Event::Posted { id, .. } if view.placed.get(id).is_some_and(|c| c != GENERAL))
    })
}
