//! An outbox post that names the chat channel it goes in: `<!-- yoke:channel NAME -->` among the
//! markers a plain post starts with, or `"channel":"NAME"` in an agent-chat request.

use crate::channels::View;

const OPEN: &str = "<!-- yoke:channel ";
const CLOSE: &str = "-->";

/// Where a post goes, as it says itself.
#[derive(Debug, PartialEq)]
pub(super) enum Goes {
    General,
    To(String),
    /// Something at its start is meant to name a channel, but isn't the marker.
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

/// Whether the comments `text` starts with, closed or not, speak of a `yoke:channel`, however it
/// is spelled.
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
    letters.to_lowercase().contains("yokechannel")
}

/// Where a post goes, and the post without the marker that says so. Only the marker as written
/// down for agents counts; a start that speaks of a channel any other way is never taken for a
/// post that names none, which General would show to everyone. The marker stands alone on its line:
/// it ends at the first `-->`, so a channel's name that holds one, as people see it or as its #tag,
/// is cut short there, and always leaves the rest of itself on that line.
pub(super) fn split(text: &str) -> (Goes, String) {
    let (mut head, body) = markers(text);
    let mut goes = Goes::General;
    let mut rest = String::new();
    while let Some(close) = head.find(CLOSE) {
        let (marker, after) = head.split_at(close + CLOSE.len());
        let name = marker
            .trim_start()
            .strip_prefix(OPEN)
            .map(|m| m.trim_end_matches(CLOSE).trim());
        match name {
            Some(name) if goes == Goes::General && !name.is_empty() => {
                let past = &text[text.len() - body.len() - after.len()..];
                if !past.lines().next().unwrap_or_default().trim().is_empty() {
                    return (Goes::Unreadable, text.to_string());
                }
                goes = Goes::To(name.to_string());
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
        Goes::To(_) => (goes, rest.trim_start().to_string()),
        _ => (goes, text.to_string()),
    }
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
        let who = cook.map_or("the project's lead".into(), |cook| format!("@{cook}"));
        return Err(format!("{who} isn't in the channel \"{name}\""));
    }
    Ok(&channel.id)
}
