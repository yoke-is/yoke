//! Agents' terminal sessions as Memory turns, for projects whose host allowed it
//! (`KitchenBridge::sparkle_transcripts_allowed`). When Memory is read, each agent's screen
//! (`kitchen peek --full`) is cut down to the lines that are new since the last read, stripped
//! of control codes and the terminal UI's frame, and redacted like chat
//! (`secrets::redact_for_memory`) before it is kept in `memory/transcripts-<project>.json`, with
//! the runtime id of the swarm it was read from. Each chunk then goes once, as an agent turn of
//! the project's live Sparkle conversation, with the chat, and only while the project is in that
//! same swarm: one read from a swarm the project has since left, or kept before chunks named
//! theirs, never goes.
//! Unticking the project deletes the file (`sparkle::forget`).

use crate::chat::{AgentPeer, Event};
use crate::redact::{terminal_codes, CODE_READ_AS};
use crate::store::{read_json, write_json};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// Lines of the last read kept per agent, to find where the next read's new lines start.
const MAX_SEEN: usize = 400;
/// Lines in a row that must match to place the last read in the next one.
const WINDOW: usize = 3;
/// Longest text of one chunk, in characters: within one Memory turn (`sparkle::MAX_TEXT`),
/// with room for its header. A longer one keeps its newest lines.
const MAX_CHUNK_CHARS: usize = 7_900;
/// Least time between two reads of a project's screens, so opening Memory often doesn't keep
/// calling every agent's Mac.
pub const MIN_GAP_MS: u64 = 60_000;
/// Most chunks kept per project (its newest); older ones have gone or never will.
const MAX_CHUNKS: usize = 200;
/// Swarms a project left whose last screens are kept, for when it returns.
const MAX_LEFT: usize = 5;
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
    /// The swarm runtime's id for the swarm whose screen this was.
    #[serde(default)]
    pub swarm: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
struct Log {
    /// Each agent's screen at the last read (its last `MAX_SEEN` lines), redacted.
    #[serde(default)]
    seen: BTreeMap<String, Vec<String>>,
    /// Epoch ms of the last read.
    #[serde(default)]
    read_at: u64,
    #[serde(default)]
    chunks: Vec<Chunk>,
    /// The swarm runtime's id for the swarm `seen` is from. None in a log from before it was
    /// kept, whose `seen` is taken to be of the swarm read next.
    #[serde(default)]
    seen_of: Option<String>,
    /// The runtime id and `seen` of the last `MAX_LEFT` swarms the project left, latest last.
    #[serde(default)]
    left: Vec<(String, BTreeMap<String, Vec<String>>)>,
}

impl Log {
    /// Make `seen` that of `swarm`: an agent there can share its name with one in another swarm,
    /// and its screen can still show what was taken from it before the project left.
    fn look_at(&mut self, swarm: &str) {
        let before = self.seen_of.replace(swarm.to_string());
        if let Some(before) = before.filter(|b| b != swarm) {
            let at = self.left.iter().position(|(s, _)| s == swarm);
            let back = at.map(|at| self.left.remove(at).1).unwrap_or_default();
            self.left
                .push((before, std::mem::replace(&mut self.seen, back)));
            let drop = self.left.len().saturating_sub(MAX_LEFT);
            self.left.drain(..drop);
        }
    }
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

/// What `screen` shows that the last read (`seen`) didn't. Past the bottom lines both end with,
/// the last read is placed by the
/// latest `WINDOW` lines of it that the screen still shows; after that, the lines the last read
/// already had after the same place (output then, and a terminal UI's input box and footer,
/// which stay at the bottom) are passed over in order, and the rest is new. A footer line that
/// changes, such as a timer, comes through as new. When nothing of the last read is left (a new
/// session, or more scrolled past than the screen keeps), the whole screen is new.
pub fn new_lines(seen: &[String], screen: &[String]) -> Vec<String> {
    // The bottom lines both reads end with (a terminal UI's footer that didn't change) are
    // neither new nor where the last read can be placed.
    let same = seen
        .iter()
        .rev()
        .zip(screen.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (full_seen, full_screen) = (seen, screen);
    let (seen, screen) = (&seen[..seen.len() - same], &screen[..screen.len() - same]);
    let w = WINDOW.min(seen.len());
    if w == 0 {
        return screen.to_vec();
    }
    let placed = (0..=seen.len() - w).rev().find_map(|start| {
        let window = &seen[start..start + w];
        (w..=screen.len())
            .rev()
            .find(|&end| screen[end - w..end] == *window)
            .map(|end| (start + w, end))
    });
    let Some((seen_after, screen_after)) = placed else {
        return screen.to_vec();
    };
    let mut before = seen[seen_after..].iter().peekable();
    let mut fresh: Vec<String> = screen[screen_after..]
        .iter()
        .filter(|line| before.next_if(|b| b == line).is_none())
        .cloned()
        .collect();
    // The bottom lines set aside were output after all, not a footer, when the screen shows them
    // again right after the last read: then they aren't new, and the screen's own last lines are.
    let (seen_tail, screen_tail) = (
        &full_seen[full_seen.len() - same..],
        &full_screen[full_screen.len() - same..],
    );
    if same > 0 && fresh.starts_with(seen_tail) {
        fresh.drain(..same);
        fresh.extend_from_slice(screen_tail);
    }
    fresh
}

/// A project's log can't be read, or was not written at the last try, so what its screens show
/// couldn't be kept.
#[derive(Debug, PartialEq)]
pub struct CantKeep;

/// Each log whose last write failed, and when (epoch ms).
static UNWRITTEN: Mutex<BTreeMap<PathBuf, u64>> = Mutex::new(BTreeMap::new());

fn unwritten() -> MutexGuard<'static, BTreeMap<PathBuf, u64>> {
    UNWRITTEN.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether a project's screens may be read again: `MIN_GAP_MS` after the last read. An error
/// while its log can't be read at all (one that doesn't parse is started again by `capture`), and
/// for `MIN_GAP_MS` after it couldn't be written; the app log gets the reason once, not on every
/// look at Memory.
pub fn due(dir: &Path, project: &str, now: u64) -> Result<bool, CantKeep> {
    due_telling(dir, project, now, &crate::applog::write)
}

/// `due`, with `tell` in the app log's place.
fn due_telling(dir: &Path, project: &str, now: u64, tell: &dyn Fn(&str)) -> Result<bool, CantKeep> {
    let file = path(dir, project);
    let read = read_json::<Log>(&file);
    let broken = match &read {
        Err(e) if e.kind() != std::io::ErrorKind::InvalidData => Some(e),
        _ => None,
    };
    if newly_broken(&file, broken.is_some()) {
        tell(&format!(
            "Memory: {project}'s session log can't be read, so no screen is read: {}",
            broken.map(ToString::to_string).unwrap_or_default()
        ));
    }
    let failed = unwritten().get(&file).copied();
    if broken.is_some() || failed.is_some_and(|at| now.saturating_sub(at) < MIN_GAP_MS) {
        return Err(CantKeep);
    }
    Ok(match read {
        Ok(Some(log)) => now.saturating_sub(log.read_at) >= MIN_GAP_MS,
        Ok(None) | Err(_) => true,
    })
}

/// Whether log `file` has just become unreadable: true once, until it has been readable again.
fn newly_broken(file: &Path, broken: bool) -> bool {
    static BROKEN: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());
    let mut known = BROKEN.lock().unwrap_or_else(|e| e.into_inner());
    if broken {
        known.insert(file.to_path_buf())
    } else {
        known.remove(file);
        false
    }
}

/// After a line that already ends in a key, the next line's first word is taken as the rest of
/// it only from this long.
const MIN_REST: usize = 8;

/// The word two lines may share, in their text `joined` at `cut`, however a terminal's codes are
/// in it, beside it or cut themselves.
struct Shared {
    word: Range<usize>,
    /// Where the first line ends without the codes after its last character.
    end: usize,
    /// How many characters the second line's part has without its codes.
    rest: usize,
}

fn shared(joined: &str, cut: usize) -> Shared {
    let code = |c: char| c == CODE_READ_AS;
    // A sign-in token has dots.
    let word = |c: char| in_word(c) || c == '.' || code(c);
    let coded = terminal_codes(joined);
    let (text, map) = coded.as_ref().map_or((joined, None), |(t, m)| (t, Some(m)));
    let at = |i: usize| map.map_or(i, |m| m.get(i).map_or(joined.len(), |r| r.start));
    // A code that is cut itself goes with the second line.
    let (before, after) = text.split_at(map.map_or(cut, |m| m.partition_point(|r| r.end <= cut)));
    let rest = after.len() - after.trim_start_matches(word).len();
    Shared {
        word: at(before.trim_end_matches(word).len())..at(before.len() + rest),
        end: at(before.trim_end_matches(code).len()),
        rest: after[..rest].chars().filter(|c| !code(*c)).count(),
    }
}

fn in_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || "_+/=-".contains(c)
}

/// Each line redacted, and a key the terminal wrapped onto the next line too: where a line ends
/// in a word that, with the next line's first word, looks like a secret, both parts go. Which
/// lines the terminal wrapped can't be told once indents are trimmed, so every pair is tried.
/// What to hide is collected as byte ranges of the lines as they came, and each line is marked
/// once at the end: one already marked can't tell which part of a word is still in view.
fn redacted(lines: Vec<String>) -> Vec<String> {
    use crate::secrets::{marked, memory_hides, MARKER};
    let mut hide: Vec<_> = lines.iter().map(|l| memory_hides(l)).collect();
    for i in 1..lines.len() {
        let (a, b) = (&lines[i - 1], &lines[i]);
        let (joined, cut) = (format!("{a}{b}"), a.len());
        let Shared { word, end, rest } = shared(&joined, cut);
        if a.ends_with(MARKER) || hide[i - 1].iter().any(|r| r.end >= end) {
            // A hidden link or password that reaches the end of its line: the rest of it, from the
            // next line's start to its first space.
            let next = b.split(char::is_whitespace).next().unwrap_or_default();
            if next.len() >= MIN_REST
                && (next.bytes()).any(|c| c.is_ascii_digit() || c.is_ascii_uppercase())
            {
                hide[i].push(0..next.len());
            }
            // One in quotes goes on to the closing one, whatever it is made of.
            let quoted = |r: &Range<usize>| {
                let close = joined[r.end..].trim_start_matches('\\').chars().next();
                r.start < cut
                    && r.end > cut
                    && close.is_some_and(|q| "\"'`".contains(q) && joined[..r.start].ends_with(q))
            };
            let value = memory_hides(&joined).into_iter().find(quoted);
            hide[i].extend(value.map(|r| 0..r.end - cut));
        }
        let tail = &a[a.trim_end_matches(in_word).len()..];
        let head = &b[..b.len() - b.trim_start_matches(in_word).len()];
        // After a key that was one on its own, a short word is the next word, not the key's rest.
        let next = |tail: &str, len: usize| len < MIN_REST && !memory_hides(tail).is_empty();
        if !tail.is_empty()
            && !head.is_empty()
            && !memory_hides(&format!("{tail}{head}")).is_empty()
            && !next(tail, head.len())
        {
            hide[i - 1].push(cut - tail.len()..cut);
            hide[i].push(0..head.len());
        }
        // The same past a terminal's codes.
        if !next(&joined[word.start..cut], rest) {
            for r in memory_hides(&joined[word.clone()]) {
                let r = word.start + r.start..word.start + r.end;
                if r.start < cut && r.end > cut {
                    hide[i - 1].push(r.start..cut);
                }
                if r.end > cut {
                    hide[i].push(r.start.max(cut) - cut..r.end - cut);
                }
            }
        }
    }
    (lines.iter().zip(hide))
        .map(|(l, hide)| marked(l, hide, MARKER))
        .collect()
}

/// Take what is new on each agent's screen (`screens`: agent name and raw screen lines, read
/// from the swarm whose runtime id is `swarm`) into the project's log, redacted. The caller has
/// checked the project's consent. When the log can't be kept, the app log gets the reason once,
/// until a capture works again.
pub fn capture(
    dir: &Path,
    project: &str,
    swarm: &str,
    screens: impl IntoIterator<Item = (String, Vec<String>)>,
    now: u64,
) -> Result<(), CantKeep> {
    capture_telling(dir, project, swarm, screens, now, &crate::applog::write)
}

/// `capture`, with `tell` in the app log's place.
fn capture_telling(
    dir: &Path,
    project: &str,
    swarm: &str,
    screens: impl IntoIterator<Item = (String, Vec<String>)>,
    now: u64,
    tell: &dyn Fn(&str),
) -> Result<(), CantKeep> {
    // Two reads at once would both take the same new lines.
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let file = path(dir, project);
    match add(&file, project, swarm, screens, now) {
        Ok(()) => {
            unwritten().remove(&file);
            Ok(())
        }
        Err(e) => {
            if unwritten().insert(file, now).is_none() {
                tell(&format!(
                    "Memory: {project}'s agents' sessions can't be kept: {e}"
                ));
            }
            Err(CantKeep)
        }
    }
}

fn add(
    file: &Path,
    project: &str,
    swarm: &str,
    screens: impl IntoIterator<Item = (String, Vec<String>)>,
    now: u64,
) -> std::io::Result<()> {
    // A log that doesn't parse is started again rather than stopping every later read; any
    // other error leaves it as it is.
    let mut log = match read_json::<Log>(file) {
        Ok(log) => log.unwrap_or_default(),
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            crate::applog::write(&format!(
                "Memory: started {project}'s session log again: {e}"
            ));
            Log::default()
        }
        Err(e) => return Err(e),
    };
    log.look_at(swarm);
    log.read_at = now;
    for (cook, raw) in screens {
        // Redacted first, so neither what is kept to compare with nor a chunk holds a secret.
        let screen = redacted(raw.iter().filter_map(|l| clean(l)).collect());
        let seen = log.seen.get(&cook).cloned().unwrap_or_default();
        let fresh = new_lines(&seen, &screen);
        log.seen.insert(
            cook.clone(),
            screen[screen.len().saturating_sub(MAX_SEEN)..].to_vec(),
        );
        let mut chars = 0;
        let keep = fresh
            .iter()
            .rev()
            .take_while(|l| {
                chars += l.chars().count() + 1;
                chars <= MAX_CHUNK_CHARS
            })
            .count();
        let lines = match (keep, fresh.last()) {
            (_, None) => continue,
            // The newest line alone is too long: its end.
            (0, Some(last)) => {
                let n = last.chars().count();
                vec![last.chars().skip(n - MAX_CHUNK_CHARS).collect()]
            }
            _ => fresh[fresh.len() - keep..].to_vec(),
        };
        log.chunks.push(Chunk {
            id: crate::store::new_id(),
            at: now,
            cook,
            lines,
            swarm: Some(swarm.to_string()),
        });
    }
    let drop = log.chunks.len().saturating_sub(MAX_CHUNKS);
    log.chunks.drain(..drop);
    write_json(file, &log)
}

/// The project's chunks read from swarm `swarm` (a runtime id) as agent turns for Memory,
/// oldest first. A chunk from another swarm, or one that names none, is left out.
pub fn events(dir: &Path, project: &str, swarm: &str) -> Vec<Event> {
    let log = read_json::<Log>(&path(dir, project))
        .ok()
        .flatten()
        .unwrap_or_default();
    log.chunks
        .into_iter()
        .filter(|c| c.swarm.as_deref() == Some(swarm))
        .map(|c| Event::AgentChat {
            id: format!("{ID_PREFIX}{}", c.id),
            at: c.at,
            from: AgentPeer {
                name: c.cook,
                project: project.to_string(),
                mac: None,
                session: false,
                person: false,
            },
            to: AgentPeer {
                name: String::new(),
                project: project.to_string(),
                mac: None,
                session: false,
                person: false,
            },
            text: format!("(terminal session)\n{}", c.lines.join("\n")),
            file: None,
            reply_to: None,
            is_final: true,
            request_hash: None,
            activity: None,
            observed: None,
            resend_of: None,
            thread: None,
        })
        .collect()
}

/// The event id of every chunk in the project's log, whichever swarm it was read from; None when
/// the log can't be read.
pub fn ids(dir: &Path, project: &str) -> Option<BTreeSet<String>> {
    let log = read_json::<Log>(&path(dir, project)).ok()?;
    let chunks = log.unwrap_or_default().chunks;
    Some(
        (chunks.iter())
            .map(|c| format!("{ID_PREFIX}{}", c.id))
            .collect(),
    )
}

pub fn forget(dir: &Path, project: &str) {
    let file = path(dir, project);
    let _ = std::fs::remove_file(&file);
    unwritten().remove(&file);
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
    fn a_log_that_cant_be_read_is_told_once_until_it_can_be_read_again() {
        let d = tempfile::tempdir().unwrap();
        let file = path(d.path(), "p1");
        std::fs::create_dir_all(&file).unwrap();
        assert_eq!(due(d.path(), "p1", 1_000), Err(CantKeep));
        assert!(!newly_broken(&file, true), "due has told the app log");
        // Another project's log is its own news.
        assert!(newly_broken(&path(d.path(), "p2"), true));
        // Readable again, whatever it holds: the next failure is news.
        std::fs::remove_dir(&file).unwrap();
        for text in [None, Some("not json"), Some("{}")] {
            if let Some(text) = text {
                std::fs::write(&file, text).unwrap();
            }
            newly_broken(&file, true);
            assert_eq!(due(d.path(), "p1", MIN_GAP_MS), Ok(true), "{text:?}");
            assert!(newly_broken(&file, true), "{text:?}");
        }
    }

    #[test]
    fn only_what_is_new_since_the_last_read_is_taken() {
        let new = |seen: &[&str], screen: &[&str]| new_lines(&lines(seen), &lines(screen));
        assert_eq!(
            new(&["a", "b", "c", "d"], &["a", "b", "c", "d", "e", "f"]),
            ["e", "f"]
        );
        assert!(new(&["a", "b", "c"], &["a", "b", "c"]).is_empty());
        // The last place counts: output that repeats doesn't resend what followed it before.
        assert_eq!(
            new(
                &["a", "b", "c", "d"],
                &["b", "c", "d", "x", "b", "c", "d", "y"]
            ),
            ["y"]
        );
        // Scrolled: the top of the last read is gone.
        assert_eq!(
            new(&["a", "b", "c", "d", "e"], &["c", "d", "e", "f"]),
            ["f"]
        );
        // New output that ends the way the old screen did isn't mistaken for a footer.
        assert_eq!(
            new(&["a", "b", "ok"], &["a", "b", "ok", "c", "ok"]),
            ["c", "ok"]
        );
        // Nothing of the last read is left (a new session): the whole screen.
        assert_eq!(new(&["a", "b", "c"], &["p", "q"]), ["p", "q"]);
        assert_eq!(new(&[], &["p"]), ["p"]);
    }

    #[test]
    fn a_terminal_uis_footer_neither_hides_new_output_nor_repeats_the_screen() {
        let new = |seen: &[&str], screen: &[&str]| new_lines(&lines(seen), &lines(screen));
        let (input, hint) = ("> Try \"fix the tests\"", "? for shortcuts");
        // A footer that stays as it is.
        assert_eq!(
            new(
                &["o1", "o2", "o3", input, hint],
                &["o1", "o2", "o3", "n1", "n2", input, hint]
            ),
            ["n1", "n2"]
        );
        // A footer whose last line changes (a timer): the new output, and that one line.
        assert_eq!(
            new(
                &["o1", "o2", "o3", input, "12s"],
                &["o1", "o2", "o3", "n1", input, "20s"]
            ),
            ["n1", "20s"]
        );
        assert_eq!(
            new(
                &["o1", "o2", "o3", input, "12s"],
                &["o1", "o2", "o3", input, "20s"]
            ),
            ["20s"]
        );
        // A status line above a fixed input box.
        assert_eq!(
            new(
                &["o1", "o2", "o3", "esc to interrupt 3s", input, hint],
                &["o1", "o2", "o3", "n1", "esc to interrupt 9s", input, hint]
            ),
            ["n1", "esc to interrupt 9s"]
        );
    }

    #[test]
    fn a_key_the_terminal_wrapped_onto_two_lines_is_redacted_on_both() {
        let m = crate::secrets::MARKER;
        let out = redacted(lines(&[
            "echo set up the deploy token now && export TOKEN=ghp_abcdefgh",
            "ijklmnopqrstuvwxyz0123456789 done",
        ]));
        let joined = out.join("");
        assert!(
            !joined.contains("ghp_abcdefgh") && !joined.contains("ijklmnop"),
            "{out:?}"
        );
        assert_eq!(
            out[0],
            format!("echo set up the deploy token now && export {m}")
        );
        assert_eq!(out[1], format!("{m} done"));
        // Neither half looks like a key alone.
        let out = redacted(lines(&[
            "the key the host pasted here was sk-ant-api0",
            "3abcdefghijklmnop",
        ]));
        assert_eq!(
            out,
            [
                format!("the key the host pasted here was {m}"),
                m.to_string()
            ]
        );
        // After a line that is a key on its own, the next line's short word stays.
        let out = redacted(lines(&[
            "a line that is wider than the others on this screen",
            "ghp_abcdefghijklmnopqrstuvwxyz",
            "ok",
        ]));
        assert_eq!(out[2], "ok");
        // A line that ends in a key: the next line's short word is left.
        let out = redacted(lines(&[
            "the deploy key here is ghp_abcdefghijklmnopqrstuvwxyz",
            "ok",
        ]));
        assert_eq!(out[1], "ok");
        // A one-word line that is a key only with each neighbour: the earlier pair already
        // rewrote it, and the later one leaves it alone instead of cutting at a stale offset.
        let out = redacted(vec![
            format!("{}ghp_ab", "x ".repeat(19)),
            "abcd".repeat(11),
            "EFGHIJKLMNOPQRSTUVWXYZ0123456789".into(),
        ]);
        assert!(
            out.iter()
                .all(|l| !l.contains("abcd") && !l.contains("EFGH")),
            "{out:?}"
        );
        assert_eq!(out[1], crate::secrets::MARKER);
        // A line that is one word, between two others: no offset goes wrong.
        let long = "ghp_".to_string() + &"a1".repeat(30);
        let out = redacted(vec![long.clone(), long.clone(), "tail".into()]);
        assert!(out.iter().all(|l| !l.contains("a1a1")), "{out:?}");
        // An invite link wrapped inside its secret.
        let out = redacted(lines(&[
            "join at https://yoke.is/join/acme/0123456789abcdef#i=ab",
            "c12&w=Zx81kQ then say hi",
        ]));
        assert_eq!(out, [format!("join at {m}"), format!("{m} then say hi")]);
        // Ordinary words split across lines are left alone.
        assert_eq!(redacted(lines(&["cargo", "test"])), ["cargo", "test"]);
    }

    #[test]
    fn a_wrapped_secret_is_hidden_on_both_lines_beside_a_code_or_another_secret() {
        let link = "https://yoke.is/join/acme/0123456789abcdef#i=ab";
        let jwt = "tok eyJhbGciOiJIUzI1NiJ9.eyJzdWIi";
        // `*` is what is hidden.
        for (first, second, hidden) in [
            (
                "see AKIAABCD",
                r"EFGHIJKLMNOP=https://yoke.is/j\u001b[1moin/abc then",
                ["see *", "* then"],
            ),
            (
                "-----BEGIN K[1mEY-----x-----END KEY-----AKIAABCD",
                "EFGHIJKLMNOP ok",
                ["*", "* ok"],
            ),
            (
                "see AKIAABCD",
                "EFGHIJKLMNOP-----BEGIN K[1mEY----- x",
                ["see *", "*"],
            ),
            (
                link,
                r"Zx81kQ9aa7B\u001b[1mc3D4e5F6g7H8\u001b[0m&w=Qp93kLm2 then",
                ["*", "* then"],
            ),
            (
                jwt,
                r"OiIx7fN5pQ8\u001b[1msT1vW4yZ7cF0iL.abcdefghij_1Q then",
                ["tok *", "* then"],
            ),
            (
                r#"{"password":"correcthorse"#,
                r#"battery","token":"hunterzqx"} done"#,
                [r#"{"password":"*"#, r#"*","token":"*"} done"#],
            ),
            (
                "see AKIAABCD",
                "EFGHIJKLMNOP/password=hunter22zqx done",
                ["see *", "* done"],
            ),
            // Codes in the first part, at the break and after the second.
            (
                r"see \u001b[31mAKIA\u001b[1mABCD\u001b[0m",
                r"\u001b[31mEFGHIJKLMNOP\u001b[0m done",
                [r"see \u001b[31m*", r"*\u001b[0m done"],
            ),
            // Codes in a row, before and inside it.
            (
                r"so\u001b[0m\u001b[1mAKIA\u001b[0m\u001b[1mABCD\u001b[0m",
                r"\u001b[1mEFGHIJKLMNOP done",
                [r"so\u001b[0m\u001b[1m*", "* done"],
            ),
            // A code that is cut itself.
            (
                r"see AKIAABCD\u001",
                r"b[1mEFGHIJKLMNOP done",
                ["see *", "* done"],
            ),
            (
                r"see \u001",
                r"b[1mAKIAABCDEFGHIJKLMNOP done",
                [r"see \u001", "b[1m* done"],
            ),
            (
                "see [3",
                "1mAKIAABCDEFGHIJKLMNOP done",
                ["see [3", "1m* done"],
            ),
            (
                "tok eyJhbGciOiJIUzI1NiJ9.^[[31",
                "meyJzdWIiOiIx7fN5pQ8.sT1vW4yZ7cF0iL done",
                ["tok *", "* done"],
            ),
            // A label cut itself, and a line another screen hid the end of.
            ("passwor", "d=me4xcV1 then", ["*", "* then"]),
            (
                "it was [REDACTED SECRET]",
                "EFGH5678ijkl done",
                ["it was *", "* done"],
            ),
            // A whole key's next word stays.
            (
                r"[31mghp_abcdefghijklmnopqrstuvwxyz[0m",
                "ok then",
                ["[31m*[0m", "ok then"],
            ),
            // Quotes that don't hold the hidden value don't stretch it.
            (
                r#"say "it" with password=correcthorse"#,
                r#"then "ok""#,
                [r#"say "it" with password=*"#, r#"then "ok""#],
            ),
            (
                r"\u001b[32mcargo\u001b[0m",
                r"\u001b[1mtest\u001b[0m",
                [r"\u001b[32mcargo\u001b[0m", r"\u001b[1mtest\u001b[0m"],
            ),
        ] {
            let hidden = hidden.map(|l| l.replace('*', crate::secrets::MARKER));
            assert_eq!(redacted(lines(&[first, second])), hidden);
        }
    }

    #[test]
    fn a_coloured_key_wrapped_over_three_lines_is_hidden_on_each() {
        let m = crate::secrets::MARKER;
        let out = redacted(lines(&[
            r"key \u001b[31mghp_Q7xZ9kLm",
            "P2wR8tY4",
            r"uN6vB1cD\u001b[0m done",
        ]));
        assert_eq!(
            out,
            [format!(r"key \u001b[31m{m}"), m.into(), format!("{m} done")]
        );
    }

    #[test]
    fn a_key_wrapped_inside_indented_output_is_redacted_beside_a_wider_line() {
        let d = tempfile::tempdir().unwrap();
        let key = ["b4Rk9TqZ2wLmX7vNcP3s", "YhG8jD5fKa1eU6oVi0Bz"].concat();
        assert_eq!(key.len(), 40);
        assert_ne!(
            crate::secrets::redact_for_memory(&key),
            key,
            "the whole key is one"
        );
        let (first, rest) = key.split_at(20);
        let screen = vec![(
            "eng1".to_string(),
            vec![
                format!("● {}", "y".repeat(78)),
                format!("  ⎿  aws_secret_access_key = {first}"),
                format!("     {rest}"),
                "● done".to_string(),
            ],
        )];
        capture(d.path(), "P", "i1", screen, 1).unwrap();
        let raw = std::fs::read_to_string(path(d.path(), "P")).unwrap();
        assert!(
            !raw.contains(first) && !raw.contains(rest),
            "neither half is kept: {raw}"
        );
    }

    #[test]
    fn a_long_chunk_keeps_its_newest_lines_within_one_turn() {
        let d = tempfile::tempdir().unwrap();
        let screen: Vec<String> = (0..400)
            .map(|i| format!("line {i:03} {}", "x".repeat(60)))
            .collect();
        capture(d.path(), "P", "i1", vec![("eng1".into(), screen)], 1).unwrap();
        let Event::AgentChat { text, .. } = &events(d.path(), "P", "i1")[0] else {
            unreachable!()
        };
        assert!(text.chars().count() <= 8_000, "{}", text.chars().count());
        assert!(text.ends_with(&format!("line 399 {}", "x".repeat(60))));
        assert!(!text.contains("line 000"));
    }

    #[test]
    fn a_single_line_longer_than_a_turn_keeps_its_end_and_a_broken_log_is_started_again() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("memory")).unwrap();
        std::fs::write(path(d.path(), "P"), "not json").unwrap();
        let line = format!("{}END", "word ".repeat(2_000));
        capture(d.path(), "P", "i1", vec![("eng1".into(), vec![line])], 1).unwrap();
        let Event::AgentChat { text, .. } = &events(d.path(), "P", "i1")[0] else {
            unreachable!()
        };
        assert!(text.ends_with("END") && text.chars().count() <= 8_000);
    }

    #[test]
    fn a_log_that_cant_be_read_at_all_is_left_as_it_is_and_no_screen_is_read() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(path(d.path(), "P")).unwrap();
        assert_eq!(due(d.path(), "P", 1), Err(CantKeep));
        assert!(capture(d.path(), "P", "i1", Vec::new(), 1).is_err());
        assert!(path(d.path(), "P").is_dir());
    }

    #[test]
    fn the_app_log_is_told_of_a_log_that_cant_be_read_only_when_that_is_news() {
        let d = tempfile::tempdir().unwrap();
        let file = path(d.path(), "P");
        let told = std::cell::RefCell::new(Vec::new());
        let look = || due_telling(d.path(), "P", 1, &|l| told.borrow_mut().push(l.to_string()));
        assert_eq!(look(), Ok(true));
        assert_eq!(told.borrow().len(), 0, "nothing is wrong yet");
        std::fs::create_dir_all(&file).unwrap();
        assert_eq!((look(), look()), (Err(CantKeep), Err(CantKeep)));
        assert_eq!(told.borrow().len(), 1, "{told:?}");
        assert!(told.borrow()[0].starts_with("Memory: P's session log can't be read"));
    }

    #[test]
    fn a_log_that_cant_be_written_is_told_once_and_tried_again_only_a_minute_later() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let memory = d.path().join("memory");
        std::fs::create_dir_all(&memory).unwrap();
        let mode =
            |m| std::fs::set_permissions(&memory, std::fs::Permissions::from_mode(m)).unwrap();
        let told = std::cell::RefCell::new(Vec::new());
        let take = |now| {
            capture_telling(d.path(), "P", "i1", Vec::new(), now, &|l| {
                told.borrow_mut().push(l.to_string())
            })
        };
        mode(0o555);
        assert_eq!(take(1_000), Err(CantKeep));
        assert_eq!(due(d.path(), "P", 60_999), Err(CantKeep));
        assert_eq!(due(d.path(), "Q", 60_999), Ok(true), "only this project's");
        assert_eq!(due(d.path(), "P", 61_000), Ok(true));
        assert_eq!(take(61_000), Err(CantKeep));
        assert_eq!(told.borrow().len(), 1, "{told:?}");
        assert!(told.borrow()[0].starts_with("Memory: P's agents' sessions can't be kept: "));
        // Turned off and on again: nothing is held against it.
        forget(d.path(), "P");
        assert_eq!(due(d.path(), "P", 61_001), Ok(true));
        assert_eq!(take(61_001), Err(CantKeep));
        // Written again, so the next failure is news.
        mode(0o755);
        assert_eq!(take(121_001), Ok(()));
        assert_eq!(due(d.path(), "P", 121_002), Ok(false));
        mode(0o555);
        assert_eq!(take(181_001), Err(CantKeep));
        assert_eq!(told.borrow().len(), 3, "{told:?}");
        mode(0o755);
    }

    #[test]
    fn screens_are_read_again_only_a_minute_after_the_last_read() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(due(d.path(), "P", 5), Ok(true));
        capture(d.path(), "P", "i1", Vec::new(), 1_000).unwrap();
        assert_eq!(due(d.path(), "P", 1_000 + MIN_GAP_MS - 1), Ok(false));
        assert_eq!(due(d.path(), "P", 1_000 + MIN_GAP_MS), Ok(true));
    }

    #[test]
    fn a_capture_keeps_new_lines_redacted_and_a_second_read_adds_only_the_rest() {
        let d = tempfile::tempdir().unwrap();
        let key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
        let wide = "$ cargo build --release --all-targets --features dev-tools,update-e2e";
        let first = vec![(
            "eng1".to_string(),
            lines(&[wide, "$ export KEY=", key, "ok"]),
        )];
        capture(d.path(), "P", "i1", first, 1_000).unwrap();
        let second = vec![(
            "eng1".to_string(),
            lines(&[wide, "$ export KEY=", key, "ok", "$ cargo test", "passed"]),
        )];
        capture(d.path(), "P", "i1", second, 2_000).unwrap();
        let raw = std::fs::read_to_string(path(d.path(), "P")).unwrap();
        assert!(!raw.contains(key), "the key is never kept: {raw}");
        let ev = events(d.path(), "P", "i1");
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
                // `KEY=` with the next line's key looks like one key, so it is hidden too.
                format!(
                    "(terminal session)\n{wide}\n$ export {m}\n{m}\nok",
                    m = crate::secrets::MARKER
                ),
                "(terminal session)\n$ cargo test\npassed".to_string()
            ]
        );
        // Nothing new: nothing added.
        let same = vec![("eng1".to_string(), lines(&["$ cargo test", "passed"]))];
        capture(d.path(), "P", "i1", same, 3_000).unwrap();
        assert_eq!(events(d.path(), "P", "i1").len(), 2);
        forget(d.path(), "P");
        assert!(events(d.path(), "P", "i1").is_empty());
    }

    #[test]
    fn a_chunk_goes_only_while_the_project_is_in_the_swarm_it_was_read_from() {
        let d = tempfile::tempdir().unwrap();
        // A log kept before chunks named their swarm.
        std::fs::create_dir_all(d.path().join("memory")).unwrap();
        std::fs::write(
            path(d.path(), "P"),
            r#"{"chunks":[{"id":"old","at":1,"cook":"eng1","lines":["from before"]}]}"#,
        )
        .unwrap();
        capture(
            d.path(),
            "P",
            "i1",
            vec![("eng1".into(), lines(&["in one"]))],
            2,
        )
        .unwrap();
        capture(
            d.path(),
            "P",
            "i2",
            vec![("eng1".into(), lines(&["in two"]))],
            3,
        )
        .unwrap();
        let text = |swarm: &str| -> Vec<String> {
            events(d.path(), "P", swarm)
                .into_iter()
                .map(|e| match e {
                    Event::AgentChat { text, .. } => text,
                    _ => unreachable!(),
                })
                .collect()
        };
        assert_eq!(text("i1"), ["(terminal session)\nin one"]);
        assert_eq!(text("i2"), ["(terminal session)\nin two"]);
        assert!(text("i3").is_empty());
    }

    #[test]
    fn a_swarm_left_for_long_is_compared_with_its_own_last_screens() {
        let d = tempfile::tempdir().unwrap();
        let read = |swarm: &str, screen: &[&str], now| {
            let screens = vec![("eng1".to_string(), lines(screen))];
            capture(d.path(), "P", swarm, screens, now).unwrap();
        };
        read("i1", &["one"], 1);
        for i in 0..=MAX_CHUNKS as u64 {
            read("i2", &[&format!("two {i}")], 2 + i);
        }
        assert!(events(d.path(), "P", "i1").is_empty());
        read("i1", &["one", "three"], 1_000);
        let back = events(d.path(), "P", "i1");
        let [Event::AgentChat { text, .. }] = &back[..] else {
            panic!("{back:?}")
        };
        assert_eq!(text, "(terminal session)\nthree");
        // Only the last few swarms are kept.
        for i in 3..20 {
            read(&format!("i{i}"), &["x"], 1_000 + i);
        }
        let log = read_json::<Log>(&path(d.path(), "P")).unwrap().unwrap();
        let left: Vec<_> = log.left.iter().map(|(s, _)| s.as_str()).collect();
        assert_eq!(left, ["i14", "i15", "i16", "i17", "i18"]);
    }
}
