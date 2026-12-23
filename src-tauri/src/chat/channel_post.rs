//! An outbox post that names the chat channel it goes in: `<!-- yoke:channel NAME -->` among the
//! markers a plain post starts with, or `"channel":"NAME"` in an agent-chat request.

use crate::channels::{View, GENERAL};

const OPEN: &str = "<!-- yoke:channel";
const CLOSE: &str = "-->";

/// The `<!-- yoke:… -->` markers `text` starts with, and the rest.
fn markers(text: &str) -> (&str, &str) {
    let mut end = 0;
    while let Some(close) = text[end..]
        .trim_start()
        .starts_with("<!-- yoke:")
        .then(|| text[end..].find(CLOSE))
        .flatten()
    {
        end += close + CLOSE.len();
    }
    text.split_at(end)
}

/// The channel a post names, and the post without that marker. A marker that is there but names
/// no channel gives an empty name, which no channel has, so its post isn't taken for one without.
pub(super) fn split(text: &str) -> (Option<String>, String) {
    let (mut head, body) = markers(text);
    let mut name = None;
    let mut kept = String::new();
    while let Some(close) = head.find(CLOSE) {
        let (marker, after) = head.split_at(close + CLOSE.len());
        match marker.trim_start().strip_prefix(OPEN) {
            Some(named) => {
                name = name.or_else(|| Some(named.trim_end_matches(CLOSE).trim().to_string()))
            }
            None => kept.push_str(marker),
        }
        head = after;
    }
    match name {
        Some(name) => (Some(name), (kept + body).trim_start().to_string()),
        None => (None, text.to_string()),
    }
}

/// An agent-chat request to `channel` as the plain post it is. The chat shows a post as the
/// Concierge's, so one from another agent says whose it is.
pub(super) fn plain(channel: &str, from: Option<&str>, text: &str) -> String {
    let channel = channel.split_whitespace().collect::<Vec<_>>().join(" ");
    let (head, body) = markers(text);
    let by = from.map_or(String::new(), |from| format!("**{from}:** "));
    format!(
        "{OPEN} {channel} {CLOSE}\n{head}\n{by}{}",
        body.trim_start()
    )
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
