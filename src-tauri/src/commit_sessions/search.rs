//! Looks through this Mac's Claude Code and Codex conversations for the ones that made given
//! commits. What was said is only compared here, never kept or returned.

use crate::agent_sessions::Kind;
use regex::bytes::Regex as Bytes;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{self, BufRead, BufReader, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, PoisonError};
use std::time::UNIX_EPOCH;

/// How long after it began a command may still be running when nothing says it ended, in
/// milliseconds: the longest an agent's command may take. One whose conversation died is over by
/// then.
const MOST_RUNNING: u64 = 60 * 60 * 1000;
/// How long before a commit its message can have been written, in milliseconds. Agents reuse a
/// subject such as "Merge main", so one written long before is another commit's.
const WRITTEN_WITHIN: u64 = 60 * 60 * 1000;
/// How many conversations are read at once.
const AT_ONCE: usize = 3;

/// A commit to find by when it was written, in Unix seconds, and its subject.
#[derive(Debug, Clone)]
pub struct Want {
    pub at: u64,
    pub subject: String,
}

/// One conversation that something was found in.
#[derive(Debug, Clone, PartialEq)]
pub struct Conversation {
    pub kind: Kind,
    pub session: String,
    /// The ids Claude Code recorded for its links.
    pub links: BTreeSet<String>,
    /// The commits it was making at their time with their subject, by their place in the wants.
    pub made: BTreeSet<usize>,
}

#[derive(Debug, Default)]
pub struct Searched {
    pub conversations: Vec<Conversation>,
    /// What couldn't be read, files and folders. One deleted meanwhile isn't among them.
    pub unread: Vec<PathBuf>,
    /// How many conversations were read.
    pub read: usize,
}

/// Reads the conversations in `homes` changed at `since` (Unix seconds) or later, for `wants`.
/// None when `go` said to stop, which it must go on saying from then on.
pub fn search(
    homes: &[(Kind, PathBuf)],
    since: u64,
    wants: &[Want],
    go: &(dyn Fn() -> bool + Sync),
) -> Option<Searched> {
    let mut out = Searched::default();
    let files = newest(homes, since, &mut out.unread);
    let wants = Wants::new(wants);
    let next = AtomicUsize::new(0);
    let found = Mutex::new(&mut out);
    // one-shot: reads the files listed and ends with them, or soon after a Stop
    std::thread::scope(|s| {
        for _ in 0..AT_ONCE.min(files.len()) {
            s.spawn(|| {
                while let Some((kind, session, path)) =
                    files.get(next.fetch_add(1, Ordering::Relaxed))
                {
                    if !go() {
                        return;
                    }
                    let read = Reading::new(&wants).file(*kind, path, go);
                    let mut found = found.lock().unwrap_or_else(PoisonError::into_inner);
                    match read {
                        Ok(r) => {
                            found.read += 1;
                            if !r.links.is_empty() || !r.made.is_empty() {
                                found.conversations.push(Conversation {
                                    kind: *kind,
                                    session: session.clone(),
                                    links: r.links,
                                    made: r.made,
                                });
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::NotFound => {}
                        Err(_) => found.unread.push(path.clone()),
                    }
                }
            });
        }
    });
    go().then_some(out)
}

/// Each session's newest file among those changed since `since`: moving an agent to another
/// account copies its conversation there. Claude Code names the file by the session; Codex ends
/// the name with it.
fn newest(
    homes: &[(Kind, PathBuf)],
    since: u64,
    unread: &mut Vec<PathBuf>,
) -> Vec<(Kind, String, PathBuf)> {
    let mut by_session: BTreeMap<(bool, String), (std::time::SystemTime, Kind, PathBuf)> =
        BTreeMap::new();
    for (kind, home) in homes {
        for path in files(*kind, home, unread) {
            let changed = match std::fs::metadata(&path).and_then(|m| m.modified()) {
                Ok(at) => at,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(_) => {
                    unread.push(path);
                    continue;
                }
            };
            let secs = changed
                .duration_since(UNIX_EPOCH)
                .map_or(0, |d| d.as_secs());
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if secs < since {
                continue;
            }
            let session = match kind {
                Kind::Claude => stem,
                Kind::Codex => stem
                    .len()
                    .checked_sub(36)
                    .and_then(|at| stem.get(at..))
                    .unwrap_or(stem),
            };
            let key = (*kind == Kind::Codex, session.to_string());
            if by_session.get(&key).is_none_or(|(at, ..)| *at < changed) {
                by_session.insert(key, (changed, *kind, path));
            }
        }
    }
    (by_session.into_iter())
        .map(|((_, session), (_, kind, path))| (kind, session, path))
        .collect()
}

/// The conversations kept under one CLI's folder, where [`crate::agent_sessions::transcripts`]
/// finds them, noting each folder that couldn't be listed.
fn files(kind: Kind, home: &Path, unread: &mut Vec<PathBuf>) -> Vec<PathBuf> {
    let (top, deepest) = match kind {
        Kind::Claude => ("projects", 1),
        Kind::Codex => ("sessions", usize::MAX),
    };
    let mut out = vec![];
    let mut dirs = vec![(home.join(top), 0)];
    while let Some((dir, depth)) = dirs.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(_) => {
                unread.push(dir);
                continue;
            }
        };
        for entry in entries {
            let Ok((path, kind)) = entry.and_then(|e| Ok((e.path(), e.file_type()?))) else {
                unread.push(dir.clone());
                continue;
            };
            // A link is neither, so one back up the tree can't make the walk go round for ever.
            if kind.is_dir() && depth < deepest {
                dirs.push((path, depth + 1));
            } else if kind.is_file()
                && (depth > 0 || deepest > 1)
                && path.extension().is_some_and(|e| e == "jsonl")
            {
                out.push(path);
            }
        }
    }
    out
}

/// The commits to find, by when they were written and by their subject.
struct Wants<'a> {
    by_time: Vec<(u64, usize)>,
    by_subject: HashMap<&'a str, Vec<usize>>,
    all: &'a [Want],
}

impl<'a> Wants<'a> {
    fn new(all: &'a [Want]) -> Wants<'a> {
        let mut by_time = vec![];
        let mut by_subject: HashMap<&str, Vec<usize>> = HashMap::new();
        for (i, w) in all.iter().enumerate() {
            if !w.subject.is_empty() {
                by_time.push((w.at, i));
                by_subject.entry(&w.subject).or_default().push(i);
            }
        }
        by_time.sort_unstable();
        Wants {
            by_time,
            by_subject,
            all,
        }
    }
}

/// A `git commit` or `git merge` call whose end hasn't been read.
struct Running {
    from: u64,
    text: String,
}

/// One conversation, read from its start.
struct Reading<'a> {
    wants: &'a Wants<'a>,
    links: BTreeSet<String>,
    made: BTreeSet<usize>,
    /// The commits whose subject was a whole line of something the agent wrote, and when it last
    /// was, in milliseconds.
    wrote: HashMap<usize, u64>,
    running: HashMap<String, Running>,
}

impl<'a> Reading<'a> {
    fn new(wants: &'a Wants<'a>) -> Reading<'a> {
        Reading {
            wants,
            links: BTreeSet::new(),
            made: BTreeSet::new(),
            wrote: HashMap::new(),
            running: HashMap::new(),
        }
    }

    fn file(
        mut self,
        kind: Kind,
        path: &Path,
        go: &(dyn Fn() -> bool + Sync),
    ) -> io::Result<Reading<'a>> {
        // Most lines hold none of these: skip parsing them.
        static CLAUDE: LazyLock<Bytes> = LazyLock::new(|| {
            Bytes::new(r#""bridge_status"|"tool_use"|"tool_result""#).expect("a fixed pattern")
        });
        static CODEX: LazyLock<Bytes> = LazyLock::new(|| {
            Bytes::new(r#""session_meta"|"custom_tool_call|"function_call"#)
                .expect("a fixed pattern")
        });
        let mut lines = BufReader::with_capacity(1 << 18, File::open(path)?);
        let mut buf = Vec::new();
        for n in 0u64.. {
            if n % 4096 == 4095 && !go() {
                return Err(ErrorKind::Interrupted.into());
            }
            buf.clear();
            if lines.read_until(b'\n', &mut buf)? == 0 {
                break;
            }
            let worth = match kind {
                Kind::Claude => CLAUDE.is_match(&buf),
                Kind::Codex => CODEX.is_match(&buf),
            };
            if !worth {
                continue;
            }
            // The last line can be half written.
            let Ok(line) = serde_json::from_slice::<Value>(&buf) else {
                continue;
            };
            match kind {
                Kind::Claude => self.claude(&line),
                Kind::Codex => {
                    if line["type"] == "session_meta"
                        && line["payload"]["source"]["subagent"].is_object()
                    {
                        // Its history can repeat what the agent that started it did.
                        return Ok(Reading::new(self.wants));
                    }
                    self.codex(&line);
                }
            }
        }
        for (_, call) in std::mem::take(&mut self.running) {
            let to = call.from + MOST_RUNNING;
            self.over(&call, to);
        }
        Ok(self)
    }

    fn claude(&mut self, line: &Value) {
        if line["type"] == "system" && line["subtype"] == "bridge_status" {
            let id = line["url"]
                .as_str()
                .and_then(crate::pull_requests::ship_board::session_id);
            self.links.extend(id);
            return;
        }
        let Some(at) = millis(&line["timestamp"]) else {
            return;
        };
        for part in line["message"]["content"].as_array().into_iter().flatten() {
            if part["type"] == "tool_use" {
                let id = part["id"].as_str().unwrap_or_default();
                let mut text = String::new();
                strings(&part["input"], &mut text);
                self.call(id, at, text);
            } else if part["type"] == "tool_result" {
                let id = part["tool_use_id"].as_str().unwrap_or_default();
                let mut said = String::new();
                if self.running.contains_key(id) {
                    strings(&part["content"], &mut said);
                }
                self.answered(id, at, &said);
            }
        }
    }

    fn codex(&mut self, line: &Value) {
        let Some(at) = millis(&line["timestamp"]) else {
            return;
        };
        let p = &line["payload"];
        let id = p["call_id"].as_str().unwrap_or_default();
        match p["type"].as_str() {
            // A script that calls its tools, with each command in a string of its own.
            Some("custom_tool_call") => {
                self.call(id, at, unescaped(p["input"].as_str().unwrap_or_default()));
            }
            Some("function_call") => {
                let given = p["arguments"].as_str().unwrap_or_default();
                let mut text = String::new();
                strings(
                    &serde_json::from_str(given).unwrap_or(Value::Null),
                    &mut text,
                );
                self.call(id, at, text);
            }
            Some("custom_tool_call_output" | "function_call_output") => {
                let mut said = String::new();
                if self.running.contains_key(id) {
                    strings(&p["output"], &mut said);
                }
                self.answered(id, at, &said);
            }
            _ => {}
        }
    }

    /// The agent called a tool with these words.
    fn call(&mut self, id: &str, at: u64, text: String) {
        static COMMITS: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(r"\bgit\b[^\n;|&]*\b(commit|merge)([^\w-]|$)")
                .expect("a fixed pattern")
        });
        for line in text.lines() {
            // A patch marks each line it adds.
            let line = line.strip_prefix('+').unwrap_or(line).trim();
            if let Some(of) = self.wants.by_subject.get(line) {
                self.wrote.extend(of.iter().map(|i| (*i, at)));
            }
        }
        if COMMITS.is_match(&text) {
            let text = unquoted(&text);
            self.running
                .insert(id.to_string(), Running { from: at, text });
        }
    }

    /// The tool a call named answered, and whether what it ran is over.
    fn answered(&mut self, id: &str, at: u64, said: &str) {
        static GOES_ON: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(
                r#"^Command running in background|^Script running with cell ID|Process running with session ID \d|"session_id":\s*\d"#,
            )
            .expect("a fixed pattern")
        });
        if GOES_ON.is_match(said) {
            return;
        }
        if let Some(call) = self.running.remove(id) {
            self.over(&call, at);
        }
    }

    /// Takes the commits written while `call` ran, until `to`, that carry a subject of its own.
    fn over(&mut self, call: &Running, to: u64) {
        let to = to.min(call.from + MOST_RUNNING) / 1000;
        let wants = self.wants;
        let from = wants
            .by_time
            .partition_point(|(at, _)| *at < call.from / 1000);
        for (_, i) in wants.by_time[from..].iter().take_while(|(at, _)| *at <= to) {
            let lately = |at: &u64| call.from.saturating_sub(*at) <= WRITTEN_WITHIN;
            if self.wrote.get(i).is_some_and(lately) || names(&call.text, &wants.all[*i].subject) {
                self.made.insert(*i);
            }
        }
    }
}

/// Every string in a tool's input, each on lines of its own.
fn strings(v: &Value, out: &mut String) {
    match v {
        Value::String(s) => {
            out.push_str(s);
            out.push('\n');
        }
        Value::Array(all) => all.iter().for_each(|v| strings(v, out)),
        Value::Object(all) => all.values().for_each(|v| strings(v, out)),
        _ => {}
    }
}

/// A script's text with the escapes in its strings undone.
fn unescaped(script: &str) -> String {
    let mut out = String::with_capacity(script.len());
    let mut chars = script.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('t') => out.push('\t'),
            Some('r') => out.push('\r'),
            Some('u') => {
                let hex: String = chars.clone().take(4).collect();
                match u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                    Some(c) if hex.len() == 4 => {
                        out.push(c);
                        chars.nth(3);
                    }
                    _ => out.push('u'),
                }
            }
            Some(c) => out.push(c),
            None => {}
        }
    }
    out
}

/// A command with the shell's ways to write a quote inside quotes undone.
fn unquoted(command: &str) -> String {
    command
        .replace(r"'\''", "'")
        .replace("\\\"", "\"")
        .replace("\\`", "`")
        .replace("\\$", "$")
}

/// Whether a command gives `subject` as a message's whole first line: between quotes, on a line
/// of its own, or as the one bare word after `-m`. A subject that is only part of another one
/// doesn't count.
fn names(command: &str, subject: &str) -> bool {
    let quote = |c: char| matches!(c, '"' | '\'' | '`');
    command.match_indices(subject).any(|(at, _)| {
        let (before, after) = (&command[..at], &command[at + subject.len()..]);
        let bare = !subject.contains(char::is_whitespace)
            && ["-m", "-am", "--message", "--message="]
                .iter()
                .any(|f| before.trim_end_matches(' ').ends_with(f));
        let starts = bare
            || before.ends_with(quote)
            || before.trim_end_matches([' ', '\t']).ends_with('\n')
            || before.is_empty();
        let rest = after.trim_start_matches([' ', '\t', '\r']);
        let ends = rest.is_empty()
            || rest.starts_with(quote)
            || rest.starts_with(['\n', '\\'])
            || (bare && after.starts_with([' ', ';', '&', '|', ')']));
        starts && ends
    })
}

/// A transcript's `2026-12-23T22:24:46.123Z` in milliseconds.
fn millis(v: &Value) -> Option<u64> {
    let (seconds, part) = v.as_str()?.strip_suffix('Z')?.split_at_checked(19)?;
    let whole = crate::pull_requests::ship_board::time(&format!("{seconds}Z").into())?;
    let part: String = part
        .trim_start_matches('.')
        .chars()
        .chain("000".chars())
        .take(3)
        .collect();
    Some(whole + part.parse::<u64>().ok()?)
}
