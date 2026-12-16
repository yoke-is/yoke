//! Agents' terminal sessions as Memory turns, for projects whose host allowed it
//! (`Config::sparkle_transcripts_allowed`). When Memory is read, each agent's screen
//! (`kitchen peek --full`) is cut down to the lines that are new since the last read, stripped
//! of control codes and the terminal UI's frame, and redacted like chat (`secrets::redact`)
//! before it is kept in `memory/transcripts-<project>.json`. Each chunk then goes once, as an
//! agent turn of the project's live Sparkle conversation, with the chat. Unticking the project
//! deletes the file (`sparkle::forget`).

use crate::chat::{AgentPeer, Event};
use crate::store::{read_json, write_json};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Lines kept from the last read, to find where the next read's new lines start.
const ANCHOR: usize = 6;
/// Most lines one chunk keeps (its newest).
const MAX_CHUNK_LINES: usize = 200;
/// Most chunks kept per project (its newest); older ones have gone or never will.
const MAX_CHUNKS: usize = 200;
/// What a session turn's id starts with, so the turn builder can cap these apart from the
/// agents' conversation.
pub const ID_PREFIX: &str = "session-";

/// One read's new lines of one agent's screen, already redacted.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Chunk {
    pub id: String,
    /// Epoch ms of the read.
    pub at: u64,
    pub cook: String,
    pub lines: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Log {
    /// Each agent's last lines taken, oldest first.
    #[serde(default)]
    seen: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    chunks: Vec<Chunk>,
}

fn path(dir: &Path, project: &str) -> PathBuf {
    dir.join("memory")
        .join(format!("transcripts-{project}.json"))
}

/// A screen line as text a person would read, or None when nothing is left: escape sequences
/// and other control codes removed, the frame's box-drawing edges and rules dropped.
pub fn clean(line: &str) -> Option<String> {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            // CSI (`ESC [ … final`) or OSC (`ESC ] … BEL|ESC \`); any other escape is two chars.
            match chars.next() {
                Some('[') => {
                    for c in chars.by_ref() {
                        if ('@'..='~').contains(&c) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else if c == '\t' {
            out.push(' ');
        } else if !c.is_control() {
            out.push(c);
        }
    }
    let frame = |c: char| ('\u{2500}'..='\u{257f}').contains(&c) || c.is_whitespace();
    let text = out.trim_matches(frame);
    (!text.is_empty()).then(|| text.to_string())
}

/// The lines of `screen` after the last place `seen` ends in it. When only its end is left at
/// the top of the screen (scrolled), after that; it counts from two lines on, so one common
/// line doesn't hide new ones. All of them when neither (a new session, or more scrolled past
/// than the screen keeps).
pub fn new_lines(seen: &[String], screen: &[String]) -> Vec<String> {
    let n = seen.len();
    if n == 0 {
        return screen.to_vec();
    }
    if let Some(end) = (n..=screen.len())
        .rev()
        .find(|&end| screen[end - n..end] == *seen)
    {
        return screen[end..].to_vec();
    }
    (2..n)
        .rev()
        .find(|&k| screen.len() >= k && screen[..k] == seen[n - k..])
        .map_or_else(|| screen.to_vec(), |k| screen[k..].to_vec())
}

/// Take what is new on each agent's screen (`screens`: agent name and raw screen lines) into
/// the project's log, redacted. The caller has checked the project's consent.
pub fn capture(
    dir: &Path,
    project: &str,
    screens: impl IntoIterator<Item = (String, Vec<String>)>,
    now: u64,
) -> std::io::Result<()> {
    let file = path(dir, project);
    let mut log = read_json::<Log>(&file)?.unwrap_or_default();
    let before = log.clone();
    for (cook, raw) in screens {
        // Redacted first, so neither the kept anchor nor a chunk ever holds a secret.
        let screen: Vec<String> = raw
            .iter()
            .filter_map(|l| clean(l))
            .map(|l| crate::secrets::redact(&l))
            .collect();
        let seen = log.seen.get(&cook).cloned().unwrap_or_default();
        let fresh = new_lines(&seen, &screen);
        log.seen.insert(
            cook.clone(),
            screen[screen.len().saturating_sub(ANCHOR)..].to_vec(),
        );
        if fresh.is_empty() {
            continue;
        }
        let lines = fresh[fresh.len().saturating_sub(MAX_CHUNK_LINES)..].to_vec();
        log.chunks.push(Chunk {
            id: crate::store::new_id(),
            at: now,
            cook,
            lines,
        });
    }
    let drop = log.chunks.len().saturating_sub(MAX_CHUNKS);
    log.chunks.drain(..drop);
    if log != before {
        write_json(&file, &log)?;
    }
    Ok(())
}

/// The project's chunks as agent turns for Memory, oldest first.
pub fn events(dir: &Path, project: &str) -> Vec<Event> {
    let log = read_json::<Log>(&path(dir, project))
        .ok()
        .flatten()
        .unwrap_or_default();
    log.chunks
        .into_iter()
        .map(|c| Event::AgentChat {
            id: format!("{ID_PREFIX}{}", c.id),
            at: c.at,
            from: AgentPeer {
                name: c.cook,
                project: project.to_string(),
                mac: None,
            },
            to: AgentPeer {
                name: String::new(),
                project: project.to_string(),
                mac: None,
            },
            text: format!("(terminal session)\n{}", c.lines.join("\n")),
            file: None,
            reply_to: None,
            is_final: true,
            request_hash: None,
            activity: None,
            observed: None,
            resend_of: None,
        })
        .collect()
}

pub fn forget(dir: &Path, project: &str) {
    let _ = std::fs::remove_file(path(dir, project));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(s: &[&str]) -> Vec<String> {
        s.iter().map(|l| l.to_string()).collect()
    }

    #[test]
    fn a_screen_line_loses_its_control_codes_and_its_frame() {
        assert_eq!(
            clean("\u{1b}[1;32m│ cargo test\u{1b}[0m   │").as_deref(),
            Some("cargo test")
        );
        assert_eq!(
            clean("\u{1b}]0;title\u{7}done\tok").as_deref(),
            Some("done ok")
        );
        assert_eq!(clean("╭──────────╮"), None);
        assert_eq!(clean("   \u{1b}[2K  "), None);
    }

    #[test]
    fn only_what_is_new_since_the_last_read_is_taken() {
        let seen = lines(&["b", "c"]);
        assert_eq!(
            new_lines(&seen, &lines(&["a", "b", "c", "d", "e"])),
            lines(&["d", "e"])
        );
        // The last match counts: a repeated line doesn't resend what followed it before.
        assert_eq!(
            new_lines(&seen, &lines(&["b", "c", "x", "b", "c", "y"])),
            lines(&["y"])
        );
        assert_eq!(
            new_lines(&seen, &lines(&["a", "b", "c"])),
            Vec::<String>::new()
        );
        // Scrolled so only the end of what was seen is left at the top.
        assert_eq!(
            new_lines(&lines(&["a", "b", "c"]), &lines(&["b", "c", "d"])),
            lines(&["d"])
        );
        // One line in common isn't enough to trust.
        assert_eq!(
            new_lines(&lines(&["a", "b", "c"]), &lines(&["c", "d"])),
            lines(&["c", "d"])
        );
        // Scrolled past, or a new session: the whole screen.
        assert_eq!(new_lines(&seen, &lines(&["p", "q"])), lines(&["p", "q"]));
        assert_eq!(new_lines(&[], &lines(&["p"])), lines(&["p"]));
    }

    #[test]
    fn a_capture_keeps_new_lines_redacted_and_a_second_read_adds_only_the_rest() {
        let d = tempfile::tempdir().unwrap();
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
        let first = vec![("eng1".to_string(), lines(&["$ export KEY=", key, "ok"]))];
        capture(d.path(), "P", first, 1_000).unwrap();
        let second = vec![(
            "eng1".to_string(),
            lines(&["$ export KEY=", key, "ok", "$ cargo test", "passed"]),
        )];
        capture(d.path(), "P", second, 2_000).unwrap();
        let raw = std::fs::read_to_string(path(d.path(), "P")).unwrap();
        assert!(!raw.contains(key), "the key is never kept: {raw}");
        let ev = events(d.path(), "P");
        let texts: Vec<_> = ev
            .iter()
            .map(|e| match e {
                Event::AgentChat { text, from, id, .. } => {
                    assert!(id.starts_with(ID_PREFIX));
                    assert_eq!(from.name, "eng1");
                    text.clone()
                }
                _ => unreachable!(),
            })
            .collect();
        assert_eq!(
            texts,
            [
                format!(
                    "(terminal session)\n$ export KEY=\n{}\nok",
                    crate::secrets::MARKER
                ),
                "(terminal session)\n$ cargo test\npassed".to_string()
            ]
        );
        // Nothing new: nothing added.
        let same = vec![("eng1".to_string(), lines(&["$ cargo test", "passed"]))];
        capture(d.path(), "P", same, 3_000).unwrap();
        assert_eq!(events(d.path(), "P").len(), 2);
        forget(d.path(), "P");
        assert!(events(d.path(), "P").is_empty());
    }
}
