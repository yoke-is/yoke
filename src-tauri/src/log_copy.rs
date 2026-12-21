//! Copy logs: Yoke's recent log, cleaned on this Mac so it can be pasted to a coding agent or a
//! helper. On top of `report::redact` (keys and tokens, the home folder), it hides at
//! `redact::Level::Full` (email addresses, phone numbers, street and IP addresses, home folder
//! names, the names of the people this Mac knows), shows each project's name as `project-N`, hides
//! member ids, and hides any run of words that a chat message on this Mac also holds: patterns
//! can't tell chat from a log line, but the chat itself can.

use crate::redact::{self, Level, People, CLOSE, OPEN};
use regex::Regex;
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::Path;
use std::sync::LazyLock;

/// A run this many words long that a chat message also holds is hidden.
pub const RUN: usize = 5;
/// Longest a log line is kept, after the timestamp; the rest is often another tool's output.
pub const LINE_CHARS: usize = 300;
/// Files the chat scan reads at most, so one huge file can't stall a copy.
const FILE_BYTES: u64 = 64 << 20;
/// JSON fields that hold what people and agents wrote.
const TEXT_KEYS: [&str; 7] = [
    "text", "body", "words", "message", "title", "summary", "content",
];

/// What this Mac knows that the log must not show.
#[derive(Default)]
pub struct Known {
    /// People's names: room members, chat authors, this Mac's account.
    pub people: Vec<String>,
    /// Project names, in the order `project-N` numbers them.
    pub projects: Vec<String>,
}

fn words(text: &str) -> Vec<(usize, usize, String)> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+(?:'[\p{L}]+)?").unwrap());
    WORD.find_iter(text)
        .map(|m| (m.start(), m.end(), m.as_str().to_lowercase()))
        .collect()
}

fn hash(ws: &[String]) -> u64 {
    let mut h = DefaultHasher::new();
    ws.hash(&mut h);
    h.finish()
}

/// The runs of `log` that chat holds. `want` is every run the log has; the chat is read once,
/// keeping only those, so a large chat costs time and not memory.
pub struct ChatMatch {
    want: HashSet<u64>,
    found: HashSet<u64>,
}

impl ChatMatch {
    pub fn new(log: &str) -> Self {
        let ws: Vec<String> = words(log).into_iter().map(|w| w.2).collect();
        let mut want = HashSet::new();
        for n in 2..=RUN {
            for run in ws.windows(n) {
                want.insert(hash(run));
            }
        }
        ChatMatch {
            want,
            found: HashSet::new(),
        }
    }

    /// Note one message: each RUN-word run of it, or the whole of a message of 2 to RUN-1 words.
    pub fn message(&mut self, text: &str) {
        let ws: Vec<String> = words(text).into_iter().map(|w| w.2).collect();
        let runs: Vec<&[String]> = match ws.len() {
            0 | 1 => Vec::new(),
            n if n < RUN => vec![&ws[..]],
            _ => ws.windows(RUN).collect(),
        };
        for run in runs {
            let h = hash(run);
            if self.want.contains(&h) {
                self.found.insert(h);
            }
        }
    }

    /// `log` with each run some message held shown as `[chat]`.
    pub fn hide(&self, log: &str) -> String {
        let ws = words(log);
        let lower: Vec<String> = ws.iter().map(|w| w.2.clone()).collect();
        let mut spans: Vec<(usize, usize)> = Vec::new();
        for n in 2..=RUN {
            for (i, run) in lower.windows(n).enumerate() {
                if self.found.contains(&hash(run)) {
                    spans.push((ws[i].0, ws[i + n - 1].1));
                }
            }
        }
        spans.sort();
        let mut out = String::with_capacity(log.len());
        let mut at = 0;
        for (start, end) in spans {
            if end <= at {
                continue;
            }
            if start >= at {
                out.push_str(&log[at..start]);
                out.push_str("[chat]");
            }
            at = end;
        }
        out.push_str(&log[at..]);
        out
    }
}

/// Every text field of every JSON line or file under `dir` (threads, direct messages, a joined
/// project's copy, memory finds), given to `each`, with the names in its `author` fields.
pub fn read_chat(
    dir: &Path,
    each: &mut dyn FnMut(&str),
    people: &mut Vec<String>,
) -> std::io::Result<()> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for entry in std::fs::read_dir(&d)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            let path = entry.path();
            if kind.is_dir() {
                stack.push(path);
                continue;
            }
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if !kind.is_file()
                || !matches!(ext, "json" | "jsonl")
                || entry.metadata()?.len() > FILE_BYTES
            {
                continue;
            }
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            let values: Vec<serde_json::Value> = if ext == "json" {
                serde_json::from_str(&text).into_iter().collect()
            } else {
                text.lines()
                    .filter_map(|l| serde_json::from_str(l).ok())
                    .collect()
            };
            for v in &values {
                walk(v, each, people);
            }
        }
    }
    Ok(())
}

fn walk(v: &serde_json::Value, each: &mut dyn FnMut(&str), people: &mut Vec<String>) {
    match v {
        serde_json::Value::Array(a) => a.iter().for_each(|v| walk(v, each, people)),
        serde_json::Value::Object(o) => {
            for (k, v) in o {
                match v {
                    serde_json::Value::String(s) if TEXT_KEYS.contains(&k.as_str()) => each(s),
                    serde_json::Value::Object(a) if k == "author" => {
                        if let Some(name) = a.get("name").and_then(|n| n.as_str()) {
                            let agent = a.get("role").and_then(|r| r.as_str()) == Some("agent");
                            if !agent && !name.trim().is_empty() {
                                people.push(name.trim().to_string());
                            }
                        }
                        walk(v, each, people)
                    }
                    _ => walk(v, each, people),
                }
            }
        }
        _ => {}
    }
}

/// What the copy must hide, from this Mac's own records: each project's name, its room's
/// members, everyone who wrote in its chat, the host's name and this Mac's account name.
pub fn gather(
    dir: &Path,
    projects: &[crate::store::Project],
    members: &dyn Fn(&str) -> Vec<String>,
    host: Option<String>,
) -> std::io::Result<Known> {
    let mut people: Vec<String> = projects.iter().flat_map(|p| members(&p.id)).collect();
    people.extend(host);
    people.extend(account_name());
    read_chat(dir, &mut |_| {}, &mut people)?;
    people.sort();
    people.dedup();
    Ok(Known {
        people,
        projects: projects.iter().map(|p| p.name.clone()).collect(),
    })
}

/// The copy, compared with every message under `dir`. A chat that can't be read stops it.
pub fn copy_text(
    version: &str,
    os: &str,
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    dir: &Path,
) -> std::io::Result<String> {
    let mut failed = None;
    let out = text(version, os, lines, known, home, &mut |m| {
        if let Err(e) = read_chat(dir, &mut |t| m.message(t), &mut Vec::new()) {
            failed = Some(e);
        }
    });
    failed.map_or(Ok(out), Err)
}

/// This Mac's account's full name, as macOS has it.
pub fn account_name() -> Option<String> {
    // SAFETY: getpwuid returns a pointer into static storage or null; it is read at once.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_gecos.is_null() {
            return None;
        }
        let name = std::ffi::CStr::from_ptr((*pw).pw_gecos).to_string_lossy();
        let name = name.split(',').next().unwrap_or("").trim().to_string();
        (!name.is_empty()).then_some(name)
    }
}

/// Each placeholder the redactor leaves as a word a reader understands.
fn readable(text: &str) -> String {
    static MARK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(&format!("{OPEN}([a-z])[0-9]+{CLOSE}")).unwrap());
    MARK.replace_all(text, |c: &regex::Captures| {
        match &c[1] {
            "e" => "[email]",
            "n" => "[name]",
            "h" => "[user]",
            "p" => "[phone]",
            "a" => "[address]",
            "i" => "[ip]",
            "k" | "u" => "[link]",
            _ => "[hidden]",
        }
        .to_string()
    })
    .into_owned()
}

/// `name` in any capitals, as a whole word where it starts or ends with a letter or digit. A
/// name of one character is left alone, as it would hide parts of other words.
fn whole(name: &str) -> Option<Regex> {
    let name = name.trim();
    let edge = |c: Option<char>| {
        if c.is_some_and(char::is_alphanumeric) {
            r"\b"
        } else {
            ""
        }
    };
    (name.chars().count() > 1).then(|| {
        let (start, end) = (edge(name.chars().next()), edge(name.chars().last()));
        Regex::new(&format!("(?i){start}{}{end}", regex::escape(name)))
            .expect("an escaped name is a valid pattern")
    })
}

/// The log lines cleaned: cut, chat hidden, projects numbered, member ids and everything
/// `Level::Full` hides removed. `chat` gives the messages to compare with.
pub fn clean(
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    chat: &mut dyn FnMut(&mut ChatMatch),
) -> String {
    static MEMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\buser_[A-Za-z0-9]{8,}\b").unwrap());
    let cut: Vec<String> = lines
        .iter()
        .map(|l| {
            let l = crate::report::redact(l, home);
            match l.char_indices().nth(LINE_CHARS) {
                Some((at, _)) => format!("{}…", &l[..at]),
                None => l,
            }
        })
        .collect();
    let mut text = cut.join("\n");
    let mut matcher = ChatMatch::new(&text);
    chat(&mut matcher);
    text = matcher.hide(&text);
    // Longest first, so a project named inside another's name doesn't split it.
    let mut projects: Vec<(usize, &String)> = known.projects.iter().enumerate().collect();
    projects.sort_by_key(|(_, p)| std::cmp::Reverse(p.len()));
    for (i, name) in projects {
        if let Some(re) = whole(name) {
            text = re
                .replace_all(&text, format!("project-{}", i + 1))
                .into_owned();
        }
    }
    text = MEMBER.replace_all(&text, "[member]").into_owned();
    let people = People {
        host: None,
        names: known.people.clone(),
        agents: Vec::new(),
    };
    readable(&redact::redact(&text, Level::Full, &people))
}

/// The text Copy logs puts on the clipboard: what it holds, then the cleaned lines.
pub fn text(
    version: &str,
    os: &str,
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    chat: &mut dyn FnMut(&mut ChatMatch),
) -> String {
    let body = clean(lines, known, home, chat);
    let head = format!(
        "Yoke {version}\n{os}\n\nYoke's recent log ({} lines), cleaned on this Mac before copying: keys and tokens, \
         email addresses, phone numbers, street and IP addresses, home folder names, people's names, member ids \
         and words that match this Mac's chat are hidden; projects are shown as project-1, project-2 and so on.\n\n",
        lines.len()
    );
    let mut body = body;
    let room = crate::report::MAX_DIAGNOSTICS.saturating_sub(head.len());
    if body.len() > room {
        let mut cut = body.len() - room;
        while !body.is_char_boundary(cut) {
            cut += 1;
        }
        body = body[cut..].to_string();
    }
    head + &body
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> String {
        // Built here, so no provider's key pattern matches this file.
        format!("{}_{}", "ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")
    }

    fn known() -> Known {
        Known {
            people: vec!["Dana Whitfield".into(), "Hollis Quent".into()],
            projects: vec!["Moonbase".into(), "Moonbase Ops".into()],
        }
    }

    fn chat_of(messages: &'static [&'static str]) -> impl FnMut(&mut ChatMatch) {
        move |m: &mut ChatMatch| messages.iter().for_each(|t| m.message(t))
    }

    const CHAT: &[&str] = &[
        "please move the launch party to thursday at noon",
        "ship it",
        "Can you check the billing export for March",
    ];

    fn planted() -> Vec<String> {
        vec![
            format!("yoke: relay connect failed: token={}", key()),
            "yoke: kitchen said: ticket \"Please move the launch party to Thursday at noon\" wasn't confirmed".into(),
            "yoke: mail dana@example.com bounced; Dana Whitfield asked Hollis Quent".into(),
            "yoke: reading /Users/dwhit/Projects/moonbase/notes.md failed".into(),
            "yoke: Moonbase Ops: swarm reopened; Moonbase: ok".into(),
            "yoke: member user_2xYzAbCdEfGh123 left".into(),
            "yoke: agent said: ship it".into(),
        ]
    }

    #[test]
    fn nothing_planted_reaches_the_copied_text() {
        let out = text(
            "9.9.9",
            "macos 15 arm",
            &planted(),
            &known(),
            Some("/Users/dwhit"),
            &mut chat_of(CHAT),
        );
        for gone in [
            key().as_str(),
            "launch party",
            "thursday",
            "Thursday",
            "dana@example.com",
            "Dana",
            "Whitfield",
            "Hollis",
            "dwhit",
            "Moonbase",
            "moonbase",
            "user_2xYzAbCdEfGh123",
            "ship it",
        ] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        for kept in [
            "yoke: relay connect failed",
            "wasn't confirmed",
            "[email] bounced; [name] asked [name]",
            "project-2: swarm reopened; project-1: ok",
            "[member] left",
            "yoke: agent said: [chat]",
            "Yoke 9.9.9\nmacos 15 arm",
        ] {
            assert!(out.contains(kept), "{kept} missing in:\n{out}");
        }
    }

    #[test]
    fn a_chat_run_is_hidden_only_where_the_chat_holds_it() {
        let lines =
            vec!["yoke: the billing export for March is late; billing export failed".to_string()];
        let out = clean(&lines, &Known::default(), None, &mut chat_of(CHAT));
        assert_eq!(out, "yoke: [chat] is late; billing export failed");
        // Four words of a longer message aren't a run.
        let lines = vec!["yoke: the launch party moved".to_string()];
        assert_eq!(
            clean(&lines, &Known::default(), None, &mut chat_of(CHAT)),
            "yoke: the launch party moved"
        );
    }

    #[test]
    fn long_lines_are_cut() {
        let lines = vec![format!("yoke: {}", "word ".repeat(200))];
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        assert_eq!(out.chars().count(), LINE_CHARS + 1);
        assert!(out.ends_with('…'));
    }

    #[test]
    fn the_chat_scan_reads_threads_direct_messages_and_their_authors() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        std::fs::create_dir_all(d.path().join("dm/P1")).unwrap();
        std::fs::write(
            d.path().join("threads/P1.jsonl"),
            concat!(
                r#"{"type":"sent","id":"A","at":1,"text":"move the launch party to thursday","author":{"name":"Rafe Odum","role":"guest"}}"#,
                "\n",
                r#"{"type":"bot","id":"B","at":2,"text":"done","author":{"name":"otter","role":"agent"}}"#,
                "\nnot json\n"
            ),
        )
        .unwrap();
        std::fs::write(
            d.path().join("dm/P1/user_1.jsonl"),
            r#"{"id":"m","text":"lunch at the pier tomorrow"}"#,
        )
        .unwrap();
        let mut seen = Vec::new();
        let mut people = Vec::new();
        read_chat(d.path(), &mut |t| seen.push(t.to_string()), &mut people).unwrap();
        seen.sort();
        assert_eq!(
            seen,
            [
                "done",
                "lunch at the pier tomorrow",
                "move the launch party to thursday"
            ]
        );
        assert_eq!(people, ["Rafe Odum"]);
    }

    #[test]
    fn from_this_macs_own_records_nothing_planted_reaches_the_copy() {
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().to_path_buf());
        let p = store
            .add_project(
                "Moonbase",
                "/tmp/moonbase",
                crate::store::KitchenRef {
                    host: "local".into(),
                    name: String::new(),
                },
            )
            .unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        std::fs::write(
            d.path().join(format!("threads/{}.jsonl", p.id)),
            r#"{"type":"sent","id":"A","at":1,"text":"move the launch party to thursday at noon","author":{"name":"Rafe Odum","role":"guest"}}"#,
        )
        .unwrap();
        let projects = store.load_projects().unwrap().unwrap();
        let members = |_: &str| vec!["Dana Whitfield".to_string()];
        let known = gather(d.path(), &projects, &members, Some("Hollis Quent".into())).unwrap();
        let lines = vec![
            "yoke: Moonbase: ticket \"move the launch party to thursday at noon\" unconfirmed"
                .to_string(),
            "yoke: Rafe Odum, Dana Whitfield and Hollis Quent are in the room".to_string(),
        ];
        let out = copy_text("1", "mac", &lines, &known, None, d.path()).unwrap();
        for gone in ["Moonbase", "launch party", "Rafe", "Odum", "Dana", "Hollis"] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        assert!(
            out.contains("yoke: project-1: ticket \"[chat]\" unconfirmed"),
            "{out}"
        );
        assert!(
            out.contains("yoke: [name], [name] and [name] are in the room"),
            "{out}"
        );
    }

    #[test]
    fn a_chat_that_cant_be_read_stops_the_copy() {
        let d = tempfile::tempdir().unwrap();
        let gone = d.path().join("missing");
        assert!(copy_text(
            "1",
            "mac",
            &["yoke: x".into()],
            &Known::default(),
            None,
            &gone
        )
        .is_err());
    }

    #[test]
    fn the_whole_copy_fits_what_a_helper_can_paste() {
        let lines: Vec<String> = (0..2000)
            .map(|i| format!("yoke: line {i} {}", "x".repeat(100)))
            .collect();
        let out = text("1", "mac", &lines, &Known::default(), None, &mut |_| {});
        assert!(out.len() <= crate::report::MAX_DIAGNOSTICS);
        assert!(out.ends_with("line 1999 ".to_string().as_str()) || out.contains("line 1999"));
    }
}
