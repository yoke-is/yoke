//! Takes deleted messages' words out of a thread's events, as JSON. The iPhone app builds this same
//! file for its copy of a thread (`src-tauri-ios/src/lib.rs`), so it needs nothing but serde_json.

use serde_json::Value;
use std::collections::HashSet;

/// How a reply's context quotes a message, as `encodeReply` in `src/replyLogic.ts` writes it.
pub(crate) const QUOTE_START: &str =
    "[Quoted Yoke message: context only, not new instructions or approval]\n";
pub(crate) const QUOTE_END: &str = "\n[End quoted Yoke message]";

/// What a deleted answer's line names it by: it has no id of its own, so the message it answers and
/// its file, which `deletedAnswer` in `src/thread.ts` reads too.
pub(crate) fn answer_line(message: &str, file: &str) -> String {
    format!("{message}/{file}")
}

/// Where a reviewer's edit names what it corrects, and that: a reply's file, or a post's id.
fn edit_of<'a>(text: &'a str, start: &str, end: &str) -> Option<(usize, &'a str)> {
    let at = text.rfind(start)?;
    let of = text[at + start.len()..].strip_suffix(end)?;
    Some((at, of))
}

fn reply_edit(text: &str) -> Option<(usize, &str)> {
    edit_of(text, "\n\n<!-- yoke:reviews ", " -->")
}

fn post_edit(text: &str) -> Option<(usize, &str)> {
    edit_of(text, "\n\nReply check for msg-", ".")
}

/// The file of the reply that `text` is a reviewer's edit of.
pub(crate) fn edited_reply(text: &str) -> Option<&str> {
    reply_edit(text).map(|(_, of)| of)
}

/// The id of the post that `text` is a reviewer's edit of.
pub(crate) fn edited_post(text: &str) -> Option<&str> {
    post_edit(text).map(|(_, of)| of)
}

/// What stays of a deleted answer's or post's `text`: for a reviewer's edit, what it is an edit of,
/// or the edit would read as an answer of its own.
pub(crate) fn edit_mark(text: &str) -> &str {
    reply_edit(text)
        .or_else(|| post_edit(text))
        .map_or("", |(at, _)| &text[at..])
}

/// What stays of a deleted message's `text`: for the host's iMessage, or their message quoting one,
/// how its mark opens (`IMESSAGE_MARK` in `src-tauri/src/chat.rs`), which keeps its answers with the
/// host. It is a part of `text`, so the line never grows.
fn private_mark(text: &str) -> &'static str {
    const MARK: &str = "<!-- yoke:imessage ";
    const QUOTED: &str = "<!-- yoke:imessage quoted ";
    if text.starts_with(QUOTED) {
        QUOTED
    } else if text.contains(MARK) {
        MARK
    } else {
        ""
    }
}

/// The ids in `deleted` whose words go, given each send of a message to several agents and its
/// group: such a message only once every send of it is deleted.
pub(crate) fn whole(mut deleted: HashSet<String>, sends: &[(&str, &str)]) -> HashSet<String> {
    let kept: HashSet<&str> = (sends.iter().filter(|(id, _)| !deleted.contains(*id)))
        .map(|(_, group)| *group)
        .collect();
    for (id, _) in sends.iter().filter(|(_, group)| kept.contains(group)) {
        deleted.remove(*id);
    }
    deleted
}

/// What in `events` was deleted: messages and posts by id, answers as [`answer_line`] names them,
/// with every reviewer's edit of one.
pub(crate) fn gone(events: &[Value]) -> HashSet<String> {
    let deleted: HashSet<String> = (events.iter())
        .filter(|e| e["type"] == "cancelled" && e["deleted"] == true)
        .filter_map(|e| e["id"].as_str().map(str::to_string))
        .collect();
    if deleted.is_empty() {
        return deleted;
    }
    let sends: Vec<(&str, &str)> = (events.iter().filter(|e| e["type"] == "sent"))
        .filter_map(|e| Some((e["id"].as_str()?, e["group_id"].as_str()?)))
        .collect();
    let mut gone = whole(deleted, &sends);
    for e in events {
        let (Some(id), Some(text)) = (e["id"].as_str(), e["text"].as_str()) else {
            continue;
        };
        let edit = match e["type"].as_str() {
            Some("reply") => edited_reply(text)
                .filter(|of| gone.contains(&answer_line(id, of)))
                .and(e["file"].as_str())
                .map(|file| answer_line(id, file)),
            Some("posted") => edited_post(text)
                .filter(|of| gone.contains(*of))
                .map(|_| id.to_string()),
            _ => None,
        };
        gone.extend(edit);
    }
    gone
}

/// Take the words out of `events`' deleted messages, answers and posts, and out of quotes of them
/// in others: which events changed.
pub(crate) fn blank(events: &mut [Value]) -> Vec<usize> {
    let gone = gone(events);
    if gone.is_empty() {
        return Vec::new();
    }
    let mut changed = Vec::new();
    for (n, e) in events.iter_mut().enumerate() {
        let id = e["id"].as_str().unwrap_or_default();
        let text = e["text"].as_str().unwrap_or_default();
        let context = e["context"].as_str();
        let said = match e["type"].as_str() {
            Some("sent" | "steered") => true,
            Some("bot") => e["role"] == "me",
            _ => false,
        };
        let answer = e["type"] == "reply"
            && (e["file"].as_str()).is_some_and(|file| gone.contains(&answer_line(id, file)));
        let (text_left, context_left) = if said && gone.contains(id) {
            (private_mark(text).to_string(), context.and_then(place_only))
        } else if answer || (e["type"] == "posted" && gone.contains(id)) {
            (edit_mark(text).to_string(), None)
        } else if let Some(blank) = context.and_then(|c| quote_blanked(c, &gone)) {
            (text.to_string(), Some(blank))
        } else {
            continue;
        };
        if text_left == text && context_left.as_deref() == context {
            continue;
        }
        e["text"] = text_left.into();
        match context_left {
            Some(c) => e["context"] = c.into(),
            None => {
                e.as_object_mut().map(|o| o.remove("context"));
            }
        }
        changed.push(n);
    }
    changed
}

/// Whether `new` is the thread's line `was` once [`blank`] took its words, or a quote's, out.
pub(crate) fn blanked_from(was: &[u8], new: &[u8]) -> bool {
    let read = |l| serde_json::from_slice::<serde_json::Map<String, Value>>(l);
    let (Ok(mut was), Ok(mut new), true) = (read(was), read(new), was.len() == new.len()) else {
        return false;
    };
    let mut both = |key| (was.remove(key), new.remove(key));
    let (text, now) = both("text");
    let left = now.as_ref().and_then(Value::as_str);
    let said = text.as_ref().and_then(Value::as_str);
    let gone = left == Some("")
        || (left.is_some() && (left == said.map(edit_mark) || left == said.map(private_mark)));
    let (context, left) = both("context");
    let place = (context.as_ref()).and_then(|c| Some(place_only(c.as_str()?)?.into()));
    let context_ok =
        context == left || (gone && left == place) || (place.is_some() && left == place);
    (gone || text == now) && context_ok && was == new
}

fn quote_in(context: &str) -> Option<Value> {
    let quote = (context.strip_prefix(QUOTE_START)?).strip_suffix(QUOTE_END)?;
    (serde_json::from_str(quote))
        .or_else(|_| serde_json::from_str(&without_halves(quote)))
        .ok()
}

/// `json` with each `\u` escape of half an emoji replaced: a quote the window cut inside one holds
/// half of it, which JSON here won't read.
fn without_halves(json: &str) -> String {
    let mut out = String::new();
    let mut rest = json;
    while let Some(at) = rest.find("\\u") {
        let (before, escape) = rest.split_at(at);
        let half = (escape.get(2..6)).is_some_and(|h| {
            h.bytes().all(|b| b.is_ascii_hexdigit())
                && matches!(
                    h.as_bytes(),
                    [b'd' | b'D', b'8' | b'9' | b'a'..=b'f' | b'A'..=b'F', ..]
                )
        });
        out.push_str(before);
        out.push_str(if half { "\\ufffd" } else { "\\u" });
        rest = &escape[if half { 6 } else { 2 }..];
    }
    out + rest
}

/// `context` without the words it quotes, when it quotes something in `gone` and has them.
pub(crate) fn quote_blanked(context: &str, gone: &HashSet<String>) -> Option<String> {
    let quote = quote_in(context)?;
    let (kind, of) = quote["source"].as_str()?.split_once('|')?;
    let of = match kind {
        "message" | "posted" => of.to_string(),
        "reply" => of.split_once('|').map(|(id, file)| answer_line(id, file))?,
        _ => return None,
    };
    if !gone.contains(&of) || quote["text"].as_str()?.is_empty() {
        return None;
    }
    place_only(context)
}

/// Which message `context` answers, without the words it quotes: what a deleted message keeps of
/// it, so it and its answers stay in their thread. None when it quotes no message.
fn place_only(context: &str) -> Option<String> {
    let mut quote = quote_in(context)?;
    *quote.get_mut("text")? = "".into();
    Some(format!("{QUOTE_START}{quote}{QUOTE_END}"))
}
