//! Copy logs: Yoke's recent log, cleaned on this Mac so it can be pasted to a coding agent or a
//! helper. On top of `report::redact` (keys and tokens, the home folder), it hides at
//! `redact::Level::Full` (email addresses, phone numbers, street and IP addresses, home folder
//! names, the names of the people this Mac knows), shows each project's name as `project-N`, hides
//! member ids, and hides any run of words that a record on this Mac also holds: patterns can't
//! tell chat from a log line, but the records themselves can. Each line is cleaned whole and only
//! then cut, so a cut can't split something a pattern would have hidden.

use crate::redact::{self, Level, People, CLOSE, OPEN};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, Read};
use std::path::Path;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

/// A run this many words long that a record also holds is hidden; shorter messages are hidden
/// where a log line quotes them (`quotes_hidden`).
pub const RUN: usize = 5;
/// Longest a log line is kept, after cleaning; the rest is often another tool's output.
pub const LINE_CHARS: usize = 300;
/// A project name this long or longer is hidden inside longer words too (`moonbase_app`).
const INSIDE_WORDS: usize = 4;
/// Who speaks for Yoke itself in its records: its notices, the Concierge's notes, the Help bot.
/// They aren't people, and their names are in nearly every log line.
const OWN_SPEAKERS: [&str; 3] = ["Yoke", "Concierge", "Help"];

/// What this Mac knows that the log must not show.
#[derive(Default)]
pub struct Known {
    /// People's names, with each one's longer words.
    pub people: Vec<String>,
    /// Agents' names, which stay readable: they are much of what makes a log useful.
    pub agents: Vec<String>,
    /// Project names, in the order `project-N` numbers them.
    pub projects: Vec<String>,
    /// Each project's folder name, with that project's place in `projects`.
    pub folders: Vec<(usize, String)>,
}

/// One spelling for text that reads the same: composed accents, plain apostrophes and quotes,
/// and no invisible characters, so a log line and a record that differ only there still match.
pub fn plain(text: &str) -> String {
    text.nfc()
        .filter(|c| {
            !matches!(c, '\u{AD}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206F}' | '\u{FEFF}')
        })
        .map(|c| match c {
            '\u{2018}' | '\u{2019}' | '\u{02BC}' => '\'',
            '\u{201C}' | '\u{201D}' => '"',
            c => c,
        })
        .collect()
}

/// Scripts written without spaces between words, where each character counts as a word.
const UNSPACED: &str = r"\p{Han}\p{Hiragana}\p{Katakana}\p{Thai}\p{Lao}\p{Khmer}\p{Myanmar}";

fn unspaced(text: &str) -> bool {
    static ANY: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("[{UNSPACED}]")).unwrap());
    ANY.is_match(text)
}

fn words(text: &str) -> Vec<(usize, usize, String)> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            r"[{UNSPACED}]|[[\p{{L}}\p{{N}}]--[{UNSPACED}]]+(?:'[\p{{L}}]+)?"
        ))
        .unwrap()
    });
    WORD.find_iter(text)
        .map(|m| (m.start(), m.end(), m.as_str().to_lowercase()))
        .collect()
}

/// The words the chat match reads, the same way in the log and in a record: every word but those
/// of a path or a link (a stretch without spaces holding a `/`), whose words name folders and
/// sites a log needs to show and which a link in a message would otherwise break runs across.
fn chat_words(text: &str) -> Vec<(usize, usize, String)> {
    words(text)
        .into_iter()
        .filter(|(start, end, _)| {
            let from = text[..*start]
                .rfind(char::is_whitespace)
                .map_or(0, |i| i + 1);
            let to = text[*end..]
                .find(char::is_whitespace)
                .map_or(text.len(), |i| end + i);
            !text[from..to].contains('/')
        })
        .collect()
}

fn hash(ws: &[String]) -> u64 {
    let mut h = DefaultHasher::new();
    ws.hash(&mut h);
    h.finish()
}

/// The runs of `log` that records hold. `want` is every run the log has; the records are read
/// once, keeping only those, so a large data folder costs time and not memory.
pub struct ChatMatch {
    want: HashSet<u64>,
    found: HashSet<u64>,
}

impl ChatMatch {
    pub fn new(log: &str) -> Self {
        let ws: Vec<String> = chat_words(log).into_iter().map(|w| w.2).collect();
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

    /// Note one record: each RUN-word run of it. A value with no space in it (an id, a status, a
    /// date) adds none, unless it is in a script written without spaces; nor does a word with a
    /// `/` in it (a path or a link), whose words name folders and sites a log needs to show.
    /// Shorter messages are hidden where a log quotes them (`clean`).
    pub fn message(&mut self, text: &str) {
        if !text.trim().contains(char::is_whitespace) && !unspaced(text) {
            return;
        }
        let ws: Vec<String> = chat_words(&plain(text)).into_iter().map(|w| w.2).collect();
        for run in ws.windows(RUN) {
            let h = hash(run);
            if self.want.contains(&h) {
                self.found.insert(h);
            }
        }
    }

    /// `log` with each run some record held shown as `[chat]`, once on each line it spans, so the
    /// copy keeps its lines.
    pub fn hide(&self, log: &str) -> String {
        let ws = chat_words(log);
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
                let lines = log[start..end].matches('\n').count();
                out.push_str(&vec!["[chat]"; lines + 1].join("\n"));
            } else {
                out.push_str(&"\n[chat]".repeat(log[at..end].matches('\n').count()));
            }
            at = end;
        }
        out.push_str(&log[at..]);
        out
    }
}

/// The names the data folder's records show to be people's, agents' or projects'.
#[derive(Default)]
pub struct Found {
    pub people: Vec<String>,
    pub agents: Vec<String>,
    pub projects: Vec<String>,
}

/// Every string of every JSON file and JSON line under `dir` (threads, direct messages, rooms, a
/// joined project's copy, memory finds, the Library's lists), whatever field holds it, given to
/// `each`; a line of a file that isn't JSON (the Library's pasted texts, `.md` and `.txt`) goes to
/// `each` as it is. Files are read whatever their size, and links are followed, each folder once.
/// A file or folder that can't be read is an error, so nothing it holds slips past; a link that
/// leads nowhere (to nothing, or round in a loop) holds nothing.
pub fn read_records(
    dir: &Path,
    each: &mut dyn FnMut(&str),
    found: &mut Found,
) -> std::io::Result<()> {
    let mut stack = vec![dir.to_path_buf()];
    let mut seen = HashSet::new();
    while let Some(d) = stack.pop() {
        if !seen.insert(std::fs::canonicalize(&d)?) {
            continue;
        }
        for entry in std::fs::read_dir(&d)? {
            let path = entry?.path();
            let linked = std::fs::symlink_metadata(&path)?.file_type().is_symlink();
            let meta = match std::fs::metadata(&path) {
                Err(e)
                    if linked
                        && (e.kind() == std::io::ErrorKind::NotFound
                            || e.raw_os_error() == Some(libc::ELOOP)) =>
                {
                    continue
                }
                m => m?,
            };
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            match path.extension().and_then(|e| e.to_str()) {
                Some("jsonl") => {
                    let mut lines = std::io::BufReader::new(std::fs::File::open(&path)?);
                    let mut line = Vec::new();
                    while lines.read_until(b'\n', &mut line)? > 0 {
                        let text = String::from_utf8_lossy(&line);
                        match serde_json::from_str::<serde_json::Value>(&text) {
                            Ok(v) => walk(&v, None, each, found),
                            Err(_) => each(&text),
                        }
                        line.clear();
                    }
                }
                Some("json") => {
                    let mut bytes = Vec::new();
                    std::fs::File::open(&path)?.read_to_end(&mut bytes)?;
                    let text = String::from_utf8_lossy(&bytes);
                    match serde_json::from_str::<serde_json::Value>(&text) {
                        Ok(v) => walk(&v, None, each, found),
                        Err(_) => text.lines().for_each(&mut *each),
                    }
                }
                Some("md" | "txt") => {
                    let mut bytes = Vec::new();
                    std::fs::File::open(&path)?.read_to_end(&mut bytes)?;
                    String::from_utf8_lossy(&bytes).lines().for_each(&mut *each);
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// Whether an object with a `name` is a person's (Some(false)) or an agent's (Some(true)): a chat
/// author, a room member, a joined project's own record.
fn named(o: &serde_json::Map<String, serde_json::Value>, key: Option<&str>) -> Option<bool> {
    let role = o.get("role").and_then(|r| r.as_str());
    if matches!(role, Some("agent" | "notice")) {
        return Some(true);
    }
    let person = key == Some("author")
        || ["admitted", "member", "photo", "email"]
            .iter()
            .any(|k| o.contains_key(*k))
        || matches!(
            role,
            Some("host" | "guest" | "owner" | "collaborator" | "viewer")
        );
    person.then_some(false)
}

fn walk(v: &serde_json::Value, key: Option<&str>, each: &mut dyn FnMut(&str), found: &mut Found) {
    match v {
        serde_json::Value::String(s) => each(s),
        serde_json::Value::Array(a) => a.iter().for_each(|v| walk(v, key, each, found)),
        serde_json::Value::Object(o) => {
            let text = |k: &str| o.get(k).and_then(|v| v.as_str()).map(str::trim);
            if let Some(name) = text("name").filter(|n| !n.is_empty()) {
                match named(o, key) {
                    Some(true) => found.agents.push(name.to_string()),
                    Some(false) => found.people.push(name.to_string()),
                    None => {}
                }
            }
            // A Plow chat's line names who said it.
            if text("type") == Some("bot") {
                if let Some(from) = text("from").filter(|f| !matches!(*f, "" | "me")) {
                    found.people.push(from.to_string());
                }
            }
            // A joined project's record names the project.
            if o.contains_key("member") {
                if let Some(p) = text("project").filter(|p| !p.is_empty()) {
                    found.projects.push(p.to_string());
                }
            }
            for (k, v) in o {
                walk(v, Some(k), each, found);
            }
        }
        _ => {}
    }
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

/// What the copy must hide, from this Mac's own records: each project's name, its room's
/// members, everyone who wrote in its chat, a joined project's name and people, the host's name
/// and this Mac's account name. A record that can't be read stops it.
pub fn gather(
    dir: &Path,
    projects: &[crate::store::Project],
    members: &dyn Fn(&str) -> Vec<String>,
    host: Option<String>,
) -> std::io::Result<Known> {
    let mut found = Found::default();
    read_records(dir, &mut |_| {}, &mut found)?;
    let mut people: Vec<String> = projects.iter().flat_map(|p| members(&p.id)).collect();
    people.extend(host);
    people.extend(account_name());
    people.extend(found.people);
    people.retain(|p| {
        !OWN_SPEAKERS
            .iter()
            .any(|o| o.eq_ignore_ascii_case(p.trim()))
    });
    let mut agents = found.agents;
    agents.extend(projects.iter().map(|p| p.chief.clone()));
    let mut names: Vec<String> = projects.iter().map(|p| p.name.clone()).collect();
    names.extend(found.projects);
    let mut seen = HashSet::new();
    let same = |n: &str| plain(n.trim()).to_lowercase();
    names.retain(|n| !n.trim().is_empty() && seen.insert(same(n)));
    let folders = projects
        .iter()
        .filter_map(|p| {
            let at = names.iter().position(|n| same(n) == same(&p.name))?;
            let folder = Path::new(&p.folder).file_name()?.to_string_lossy();
            Some((at, folder.into_owned()))
        })
        .collect();
    Ok(Known {
        people: spellings(people),
        agents: tidy(agents),
        projects: names,
        folders,
    })
}

fn tidy(names: Vec<String>) -> Vec<String> {
    let mut names: Vec<String> = names
        .into_iter()
        .map(|n| plain(n.trim()))
        .filter(|n| !n.is_empty())
        .collect();
    names.sort();
    names.dedup();
    names
}

/// Each name and each of its words of 3 letters or more (a surname alone). The redactor adds the
/// spellings without accents (`mention::handles`).
fn spellings(names: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for name in tidy(names) {
        let parts: Vec<String> = name
            .split(|c: char| c.is_whitespace() || c == '-')
            .filter(|p| p.chars().filter(|c| c.is_alphabetic()).count() >= 3)
            .map(str::to_string)
            .collect();
        out.push(name);
        out.extend(parts);
    }
    tidy(out)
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

/// What may stand between the words of a project's name: `moon-base` is also `moon_base`,
/// `moon.base`, `Moon\ Base`, `moon%20base` and `moonbase` in a log.
const BETWEEN: &str = r"(?:[-_.+\\\s]|%20){0,3}";

fn between(c: char) -> bool {
    c.is_whitespace() || matches!(c, '-' | '_' | '.')
}

/// Where a project's `name` shows in a log, in any capitals. A name of INSIDE_WORDS characters or
/// more is found inside longer words too (a folder or repo named after it), with its words joined
/// or split; a shorter one only between characters that aren't letters, so it doesn't eat parts
/// of ordinary words.
fn project_pattern(name: &str) -> Regex {
    let chars: Vec<char> = name.chars().collect();
    let long = chars.len() >= INSIDE_WORDS;
    let mut pattern = String::from(if long { "(?i)()" } else { r"(?i)(^|[^\p{L}])" });
    for (i, &c) in chars.iter().enumerate() {
        if between(c) {
            if !between(chars[i - 1]) {
                pattern.push_str(BETWEEN);
            }
            continue;
        }
        if long && i > 0 && !between(chars[i - 1]) {
            // `HarborLights` splits at its capitals; elsewhere a mark may still split a name
            // written as one word (`harborlights` in the folder `harbor-lights`).
            let capital = c.is_uppercase() && !chars[i - 1].is_uppercase();
            pattern.push_str(if capital { BETWEEN } else { "[-_]?" });
        }
        pattern.push_str(&regex::escape(&c.to_string()));
    }
    // The letter after a short name is checked by `project_marked` rather than matched, so
    // `Zed/Zed` gives both a match.
    Regex::new(&pattern).expect("an escaped name is a valid pattern")
}

/// Stands for project N while the others are looked for, so that one named `project` or `1`
/// isn't found inside a `project-1` already written.
const PROJECT_MARK: u32 = 0xF0000;

/// `text` with each match of `name`'s pattern as project `n`'s mark; a short name followed by a
/// letter is part of another word and stays.
fn project_marked(text: &str, name: &str, n: usize) -> String {
    let Some(mark) = char::from_u32(PROJECT_MARK + n as u32) else {
        return text.to_string();
    };
    let inside = name.chars().count() >= INSIDE_WORDS;
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    for c in project_pattern(name).captures_iter(text) {
        let (all, lead) = (c.get(0).unwrap(), c.get(1).unwrap());
        if !inside
            && text[all.end()..]
                .chars()
                .next()
                .is_some_and(char::is_alphabetic)
        {
            continue;
        }
        out.push_str(&text[from..lead.end()]);
        out.push(mark);
        from = all.end();
    }
    out.push_str(&text[from..]);
    out
}

/// `text` with every known project's name and folder name as `project-N`.
fn projects_numbered(text: &str, known: &Known) -> String {
    let names = known.projects.iter().enumerate();
    let folders = known.folders.iter().map(|(i, f)| (*i, f));
    let mut spelled: Vec<(usize, String)> = names
        .chain(folders)
        .map(|(i, p)| (i, plain(p).trim_matches(between).to_string()))
        .filter(|(_, p)| !p.is_empty())
        .collect();
    // Longest first, so a project named inside another's name doesn't split it.
    spelled.sort_by_key(|(_, p)| std::cmp::Reverse(p.chars().count()));
    // What a redactor wrote stays as it is, so a folder called `user` doesn't rewrite `[user]`.
    static MARK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\[(?:email|user|phone|address|ip|link|hidden|member|chat|quoted)\]").unwrap()
    });
    let marked = |part: &str| {
        spelled.iter().fold(part.to_string(), |t, (i, name)| {
            project_marked(&t, name, i + 1)
        })
    };
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for m in MARK.find_iter(text) {
        out.push_str(&marked(&text[at..m.start()]));
        out.push_str(m.as_str());
        at = m.end();
    }
    out.push_str(&marked(&text[at..]));
    let last = PROJECT_MARK + known.projects.len() as u32;
    out.chars().fold(String::new(), |mut out, c| {
        match c as u32 {
            m if m > PROJECT_MARK && m <= last => {
                out.push_str(&format!("project-{}", m - PROJECT_MARK))
            }
            _ => out.push(c),
        }
        out
    })
}

/// Any mark another tool may quote with, as the `"` or `'` it stands for: an escaped `\"` (a JSON
/// body inside a log line), backticks, guillemets, low and fullwidth quotes.
fn quote_marks(text: &str) -> String {
    text.replace("\\\"", "\"")
        .chars()
        .map(|c| match c {
            '`' | '«' | '»' | '‹' | '›' | '„' | '‟' | '“' | '”' | '＂' | '「' | '」' | '『'
            | '』' | '〝' | '〞' | '〟' => '"',
            '‚' | '‛' | '＇' => '\'',
            c => c,
        })
        .collect()
}

/// `text` with, on each line, everything from its first quote mark to its last shown as
/// `"[quoted]"` when that holds more than one word: a log line that quotes a message, its own or
/// inside another tool's error, shows none of it, however short, and however the message nests
/// quotes of its own. A line whose quotes hold one word (a file name, an id, a status) stays
/// readable. A `'` between two letters is an apostrophe (`it's`), not a quote mark, unless it
/// follows a Python string prefix (`u'`).
fn quotes_hidden(text: &str) -> String {
    let alnum = |c: Option<&char>| c.is_some_and(|c| c.is_alphanumeric());
    quote_marks(text)
        .split('\n')
        .map(|line| {
            let chars: Vec<char> = line.chars().collect();
            let at = |i: usize, back: usize| i.checked_sub(back).and_then(|p| chars.get(p));
            let prefix =
                |i: usize| at(i, 1).is_some_and(|c| "ubrfUBRF".contains(*c)) && !alnum(at(i, 2));
            let mark = |i: usize| match chars[i] {
                '"' => true,
                '\'' => !(alnum(at(i, 1)) && alnum(chars.get(i + 1))) || prefix(i),
                _ => false,
            };
            let marks: Vec<usize> = (0..chars.len()).filter(|&i| mark(i)).collect();
            match (marks.first(), marks.last()) {
                (Some(&a), Some(&b)) if a < b => {
                    let inner: String = chars[a + 1..b].iter().collect();
                    let several = inner.contains(char::is_whitespace)
                        || inner.contains("\\n")
                        || inner.contains("\\t")
                        || unspaced(&inner);
                    if several {
                        let head: String = chars[..a].iter().collect();
                        let tail: String = chars[b + 1..].iter().collect();
                        format!("{head}\"[quoted]\"{tail}")
                    } else {
                        line.to_string()
                    }
                }
                _ => line.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The log lines cleaned: chat hidden, projects numbered, member ids and everything
/// `Level::Full` hides removed, then each line cut. `chat` gives the records to compare with.
pub fn clean(
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    chat: &mut dyn FnMut(&mut ChatMatch),
) -> String {
    // Chat first, on the log as written: a redactor that takes a word for a token (`token
    // tomorrow`) would otherwise break a run the records hold.
    let text = plain(&lines.join("\n"));
    let mut matcher = ChatMatch::new(&text);
    chat(&mut matcher);
    // Quoted phrases go before the redactors, while the line's closing quote mark still stands (a
    // redactor whose value runs to the end of the line takes it). The chat match and a quoted
    // phrase can each take the name away from the secret after it (`password: …`), so the log is
    // also redacted as it was written, and any word that pass hid is hidden in the copy too. Then
    // once more with its escaped quote marks plain: the redactors don't know `\"password\": …`.
    let mut kept = redacted(&quotes_hidden(&matcher.hide(&text)), home);
    for text in [text.replace("\\\"", "\""), text] {
        kept = hidden_by_either(&text, &kept, &redacted(&text, home));
    }
    // Projects are numbered once ids, secrets, paths and links are hidden: a folder called `org`
    // or `user` would break up `org_…` or `/Users/…` before it was found. Names go last. The words
    // of either (`will may`) hide only there, not wherever the line has them.
    let both = names_hidden(&projects_numbered(&kept, known), known);
    // The report redactor's own mark, also as `quote_marks` spells one the log already held.
    both.replace("«redacted»", "[hidden]")
        .replace("\"redacted\"", "[hidden]")
        .lines()
        .map(|l| match l.char_indices().nth(LINE_CHARS) {
            Some((at, _)) => format!("{}…", &l[..at]),
            None => l.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `kept` with each word hidden that `cleaned` hid anywhere in `text`, line by line, so a word one
/// line's redactor took stays readable on the others; whole, if a redactor changed how many lines
/// there are.
fn hidden_by_either(text: &str, kept: &str, cleaned: &str) -> String {
    let lines = |t: &str| t.split('\n').count();
    if lines(text) != lines(kept) || lines(text) != lines(cleaned) {
        return line_hidden_by_either(text, kept, cleaned);
    }
    text.split('\n')
        .zip(kept.split('\n'))
        .zip(cleaned.split('\n'))
        .map(|((t, k), c)| line_hidden_by_either(t, k, c))
        .collect::<Vec<_>>()
        .join("\n")
}

/// A word is hidden when `cleaned` holds it fewer times than `text` does. Which of its places the
/// redactor hid isn't known, so every place goes.
fn line_hidden_by_either(text: &str, kept: &str, cleaned: &str) -> String {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"[^\s"'`,;:=&{}()\[\]<>«»]+"#).unwrap());
    fn count(t: &str) -> HashMap<&str, usize> {
        let mut n: HashMap<&str, usize> = HashMap::new();
        for w in WORD.find_iter(t) {
            *n.entry(w.as_str()).or_default() += 1;
        }
        n
    }
    fn bare(w: &str) -> &str {
        w.trim_matches(|c: char| !c.is_alphanumeric())
    }
    let (before, after) = (count(text), count(cleaned));
    let taken: HashSet<&str> = before
        .iter()
        .filter(|(w, n)| after.get(*w).copied().unwrap_or(0) < **n)
        .map(|(w, _)| bare(w))
        .filter(|w| !w.is_empty())
        .collect();
    // A word that may be part of a secret: it holds more than letters. A piece of a redacted path
    // (`Support/`) isn't one.
    let mixed =
        |w: &str| w.chars().count() >= 4 && !w.chars().all(char::is_alphabetic) && !w.contains('/');
    // The start of a hidden word that one pass left standing goes too (`Winter77!` before a
    // redacted run), and so does a word with a hidden one inside it (`hunter2\nthen`).
    let part = |w: &str| {
        taken
            .iter()
            .any(|g| (mixed(w) && g.starts_with(w)) || (mixed(g) && w.contains(g)))
    };
    WORD.replace_all(kept, |c: &regex::Captures| {
        if taken.contains(bare(&c[0])) || part(&c[0]) {
            "[hidden]".to_string()
        } else {
            c[0].to_string()
        }
    })
    .into_owned()
}

/// Every redactor but the chat match, projects and names: Yoke's report redactor, member ids and
/// everything else `Level::Full` hides.
fn redacted(text: &str, home: Option<&str>) -> String {
    static MEMBER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(^|[^A-Za-z0-9])(?:user|org|sess|client)_[A-Za-z0-9]{8,}").unwrap()
    });
    let text = text
        .split('\n')
        .map(|l| crate::report::redact(l, home))
        .collect::<Vec<_>>()
        .join("\n");
    let text = MEMBER.replace_all(&text, "${1}[member]");
    readable(&redact::redact(&text, Level::Full, &People::default()))
}

/// `text` with the names of the people this Mac knows as `[name]`.
fn names_hidden(text: &str, known: &Known) -> String {
    // A name of one word (a surname alone, `May`, `Will`) is hidden only where it starts with a
    // capital, so the words it also is stay readable; a full name is hidden however it is written.
    let (full, mut words): (Vec<String>, Vec<String>) = known
        .people
        .iter()
        .cloned()
        .partition(|n| n.contains(|c: char| c.is_whitespace() || c == '-'));
    // The redactor would hide a full name's first name however it is written (`may`, `will`), but
    // leaves an agent's name, so first names go to it as agents' and follow the capitals rule;
    // not those of a name recorded in lower case, which a log writes that way too.
    let first = |n: &str| n.split_whitespace().next().unwrap_or("").to_lowercase();
    let lower: HashSet<String> = full
        .iter()
        .filter(|n| n.starts_with(char::is_lowercase))
        .map(|n| first(n))
        .collect();
    let firsts: Vec<String> = full
        .iter()
        .filter(|n| !lower.contains(&first(n)))
        .flat_map(|n| {
            let first = n.split_whitespace().next().map(str::to_string);
            first.into_iter().chain(crate::mention::handles(n))
        })
        .filter(|f| !f.contains(|c: char| c.is_whitespace() || c == '-'))
        .collect();
    words.extend(firsts.iter().cloned());
    let people = People {
        host: None,
        names: full,
        agents: [known.agents.clone(), firsts].concat(),
    };
    // Full names first, so `Rafe Odum` is one `[name]`.
    let text = readable(&redact::redact(text, Level::Full, &people));
    capitalized_hidden(&text, &words, &known.agents)
}

/// `text` with each of `words` as `[name]` where it stands as a word starting with a capital or
/// after an `@`, spelled with or without its accents; an agent's name stays.
fn capitalized_hidden(text: &str, words: &[String], agents: &[String]) -> String {
    use unicode_normalization::char::is_combining_mark;
    let bare = |w: &str| -> String { w.nfd().filter(|c| !is_combining_mark(*c)).collect() };
    let mut forms: Vec<String> = Vec::new();
    for w in words {
        let w = plain(w.trim());
        if w.is_empty() || agents.iter().any(|a| a.trim().eq_ignore_ascii_case(&w)) {
            continue;
        }
        for f in [w.clone(), bare(&w)] {
            let mut cs = f.chars();
            let Some(first) = cs.next() else { continue };
            let head: String = first.to_uppercase().collect();
            forms.push(format!(
                r"\b{}(?i:{})\b",
                regex::escape(&head),
                regex::escape(cs.as_str())
            ));
            forms.push(format!(r"@(?i:{})\b", regex::escape(&f)));
        }
    }
    if forms.is_empty() {
        return text.to_string();
    }
    forms.sort_by_key(|f| std::cmp::Reverse(f.len()));
    forms.dedup();
    let hide = |re: &Regex, t: &str| {
        re.replace_all(t, |c: &regex::Captures| {
            if c[0].starts_with('@') {
                "@[name]"
            } else {
                "[name]"
            }
        })
        .into_owned()
    };
    match Regex::new(&forms.join("|")) {
        Ok(re) => hide(&re, text),
        // Too many names for one pattern: one at a time.
        Err(_) => forms.iter().fold(text.to_string(), |t, f| {
            Regex::new(f).map_or(t.clone(), |re| hide(&re, &t))
        }),
    }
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
    let mut body = clean(lines, known, home, chat);
    let head = format!(
        "Yoke {version}\n{os}\n\nYoke's recent log ({} lines), cleaned on this Mac before copying: keys and tokens, \
         email addresses, phone numbers, street and IP addresses, links, home folder names, the names of people \
         in your projects, member ids, quoted phrases, and runs of five or more words that match this Mac's chats are hidden; \
         projects are shown as project-1, project-2 and so on.\n\n",
        lines.len()
    );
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

/// The copy, compared with every record under `dir`. One that can't be read stops it.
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
        if let Err(e) = read_records(dir, &mut |t| m.message(t), &mut Found::default()) {
            failed = Some(e);
        }
    });
    failed.map_or(Ok(out), Err)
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
            ..Default::default()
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
            "yoke: agent said: \"ship it\"".into(),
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
            "yoke: agent said: \"[quoted]\"",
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
    fn the_scan_reads_every_field_of_every_record_and_who_wrote_it() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        std::fs::create_dir_all(d.path().join("dm/P1")).unwrap();
        std::fs::create_dir_all(d.path().join("guest")).unwrap();
        std::fs::write(
            d.path().join("threads/P1.jsonl"),
            concat!(
                r#"{"type":"sent","id":"A","at":1,"text":"move the launch party to thursday","context":"my bank pin is the usual one","author":{"name":"Rafe Odum","role":"guest"}}"#,
                "\n",
                r#"{"type":"bot","id":"B","at":2,"text":"done","author":{"name":"otter","role":"agent"}}"#,
                "\n",
                r#"{"type":"bot","from":"Petra Vance","text":"hi"}"#,
                "\nnot json\n"
            ),
        )
        .unwrap();
        std::fs::write(
            d.path().join("dm/P1/user_1.jsonl"),
            r#"{"id":"m","question":"approve deleting the staging database now"}"#,
        )
        .unwrap();
        std::fs::write(
            d.path().join("guest/guest.json"),
            r#"{"joined":[{"member":"user_x","name":"Guesty McGuest","project":"Skunkworks"}]}"#,
        )
        .unwrap();
        let mut seen = Vec::new();
        let mut found = Found::default();
        read_records(d.path(), &mut |t| seen.push(t.to_string()), &mut found).unwrap();
        for text in [
            "move the launch party to thursday",
            "my bank pin is the usual one",
            "approve deleting the staging database now",
            "not json\n",
        ] {
            assert!(seen.iter().any(|s| s == text), "{text} not in {seen:?}");
        }
        found.people.sort();
        assert_eq!(found.people, ["Guesty McGuest", "Petra Vance", "Rafe Odum"]);
        assert_eq!(found.agents, ["otter"]);
        assert_eq!(found.projects, ["Skunkworks"]);
    }

    #[test]
    fn a_record_that_cant_be_read_stops_the_copy_and_a_bad_line_doesnt_hide_the_rest() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        let mut bytes = b"\xff\xfe\n".to_vec();
        bytes.extend_from_slice(
            br#"{"text":"the divorce papers came today finally","author":{"name":"Lia Brandt"}}"#,
        );
        std::fs::write(d.path().join("threads/P2.jsonl"), bytes).unwrap();
        std::fs::write(
            d.path().join("rooms.json"),
            r#"{"note":"layoffs planned for the berlin office"#,
        )
        .unwrap();
        let lines = vec![
            "yoke: ticket the divorce papers came today finally from Lia Brandt".to_string(),
            "yoke: layoffs planned for the berlin office".to_string(),
        ];
        let known = gather(d.path(), &[], &|_| Vec::new(), None).unwrap();
        let out = copy_text("1", "mac", &lines, &known, None, d.path()).unwrap();
        for gone in ["divorce", "Lia", "Brandt", "layoffs", "berlin"] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        let locked = d.path().join("threads/P1.jsonl");
        std::fs::write(&locked, r#"{"text":"secret merger talks"}"#).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(gather(d.path(), &[], &|_| Vec::new(), None).is_err());
        assert!(copy_text("1", "mac", &lines, &known, None, d.path()).is_err());
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    #[test]
    fn a_name_is_hidden_by_its_surname_and_without_accents_and_a_project_inside_words() {
        let known = Known {
            people: spellings(vec![
                "Dana Whitfield".into(),
                "Zoë Ångström".into(),
                "Mary-Jane O'Neil".into(),
            ]),
            agents: vec!["otter".into()],
            projects: vec!["Moonbase".into(), "X".into(), "sky-port".into()],
            ..Known::default()
        };
        let lines = vec![
            "yoke: Whitfield asked otter".to_string(),
            "yoke: Zoe Angstrom joined; Ångström left".to_string(),
            "yoke: Mary-Jane O\u{2019}Neil and O'Neil".to_string(),
            "yoke: moonbase_app built; MoonbaseOps; moonbase2; X failed in X; Xavier".to_string(),
            "yoke: skyport ok; sky_port ok; SKY PORT ok; Sky-Port ok".to_string(),
            "yoke: client_2abcDEF1234567 signed in".to_string(),
        ];
        let out = clean(&lines, &known, None, &mut |_| {});
        for gone in [
            "Whitfield",
            "Zoe",
            "Angstrom",
            "Ångström",
            "Neil",
            "Mary",
            "oonbase",
            "kyport",
            "ky_port",
            "KY PORT",
            "ky-Port",
            "client_",
        ] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        assert!(out.contains("asked otter"), "{out}");
        assert!(
            out.contains("project-1_app built; project-1Ops; project-12"),
            "{out}"
        );
        assert!(
            out.contains("project-2 failed in project-2; Xavier"),
            "{out}"
        );
    }

    #[test]
    fn a_line_is_cleaned_whole_before_it_is_cut() {
        let tail = "mail rafe.odum@globex.com from 10.20.30.40";
        let lines = vec![format!("yoke: {}{tail}", "x".repeat(LINE_CHARS - 20))];
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        for gone in ["rafe", "odum", "globex", "10.", "10…"] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        assert!(out.ends_with('…'), "{out}");
        let lines = vec!["yoke: id=user_2xYzAbCdEfGh123x_y org_2abcdefghij".to_string()];
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        assert_eq!(out, "yoke: id=[member]_y [member]");
    }

    #[test]
    fn yokes_own_speakers_and_stored_values_stay_readable() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        std::fs::write(
            d.path().join("threads/P1.jsonl"),
            concat!(
                r#"{"type":"sent","text":"Stop is on","author":{"name":"Yoke","role":"notice"}}"#,
                "\n",
                r#"{"type":"bot","from":"Concierge","text":"noted","author":{"name":"Concierge"}}"#,
                "\n",
                r#"{"type":"bot","from":"Help","text":"hi there"}"#,
                "\n",
                r#"{"type":"sent","text":"ship it","state":"in_progress","author":{"name":"Rafe Odum","role":"guest"}}"#,
            ),
        )
        .unwrap();
        std::fs::write(
            d.path().join("board.json"),
            r#"{"status":"in_progress","label":"needs-you","day":"2026-12-21","model":"claude-opus-4","error":"connection refused","dir":"/Users/dwhit/Library/Application Support/is.yoke.app/threads"}"#,
        )
        .unwrap();
        let known = gather(d.path(), &[], &|_| Vec::new(), None).unwrap();
        let lines = vec![
            "yoke: Concierge brief sent; help menu opened; Yoke.app ok".to_string(),
            "yoke: task-1 in_progress needs-you on 2026-12-21 with claude-opus-4".to_string(),
            "yoke: kitchen said connection".to_string(),
            "refused by peer".to_string(),
            "yoke: reading ~/Library/Application Support/is.yoke.app/threads/P2.jsonl failed"
                .to_string(),
            "yoke: agent said ship it".to_string(),
            "yoke: kitchen failed: error: no such ticket \"ship it\" (exit 1); see 'move it now', \"config.json\" and 'P2'".to_string(),
        ];
        let out = copy_text("1", "mac", &lines, &known, None, d.path()).unwrap();
        let body = out.split("\n\n").last().unwrap();
        assert_eq!(
            body,
            [
                "yoke: Concierge brief sent; help menu opened; Yoke.app ok",
                "yoke: task-1 in_progress needs-you on 2026-12-21 with claude-opus-4",
                "yoke: kitchen said connection",
                "refused by peer",
                "yoke: reading ~/Library/Application Support/[link] failed",
                "yoke: agent said ship it",
                "yoke: kitchen failed: error: no such ticket \"[quoted]\"",
            ]
            .join("\n")
        );
    }

    #[test]
    fn quoted_words_are_hidden_wherever_a_log_quotes_them() {
        let lines = vec![
            "yoke: kitchen: error: pathspec 'fire bob quietly' did not match; wasn't sent",
            "yoke: ticket Some(\"please fire\\nbob\") and \"ok\" and \"a\" \"b c\"",
            "yoke: it's the agents' turn, isn't it",
            "yoke: relay said {\"error\":\"bad token\",\"code\":\"expired\"}",
            r#"yoke: relay body={\"text\":\"ship it now\"} sent"#,
            "yoke: unknown ticket `fire bob tomorrow` and «the merger is off» and ‹call me at five›",
            "yoke: „ship it now“ and ＂fire bob＂ and msg\"the merger is off\"",
            "yoke: msg text=u'call me at five' ok",
            "yoke: ticket \"tell bob \\\"the merger is off\\\" tomorrow\" failed",
            "yoke: ticket \"run `npm ci` then deploy staging\" failed",
            "yoke: ticket 'tell the agents' plan to bob' failed",
            "yoke: screen 5\" wide; ticket \"fire bob quietly\" failed",
            "yoke: wrote \"config.json\" and 'P2' ok",
            "yoke: ticket \"明日の会議\" failed",
            "yoke: ticket 「fire bob quietly」 sent",
            "yoke: ticket \"fire\\tbob\" sent",
        ]
        .into_iter()
        .map(String::from)
        .collect::<Vec<_>>();
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        assert_eq!(
            out,
            [
                "yoke: kitchen: error: pathspec \"[quoted]\" did not match; wasn't sent",
                "yoke: ticket Some(\"[quoted]\"",
                "yoke: it's the agents' turn, isn't it",
                "yoke: relay said {\"[quoted]\"}",
                "yoke: relay body={\"[quoted]\"} sent",
                "yoke: unknown ticket \"[quoted]\"",
                "yoke: \"[quoted]\"",
                "yoke: msg text=u\"[quoted]\" ok",
                "yoke: ticket \"[quoted]\" failed",
                "yoke: ticket \"[quoted]\" failed",
                "yoke: ticket \"[quoted]\" failed",
                "yoke: screen 5\"[quoted]\" failed",
                "yoke: wrote \"[quoted]\" ok",
                "yoke: ticket \"[quoted]\" failed",
                "yoke: ticket \"[quoted]\" sent",
                "yoke: ticket \"[quoted]\" sent",
            ]
            .join("\n")
        );
        let kept = vec!["yoke: wrote \"config.json\" ok".to_string()];
        assert_eq!(clean(&kept, &Known::default(), None, &mut |_| {}), kept[0]);
    }

    #[test]
    fn a_quoted_key_name_doesnt_free_the_secret_after_it() {
        let pw = ["hunter", "2xq"].concat();
        let lines: Vec<String> = [
            format!(r#"yoke: cfg {{"label": "two words", "password": {pw}}}"#),
            format!(r#"yoke: error "a b" for "DATABASE_PASSWORD": {pw}"#),
            format!("yoke: opts 'x y' 'pwd': {pw} done"),
        ]
        .into();
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        assert!(!out.contains(&pw), "{out}");
        assert_eq!(
            out,
            "yoke: cfg {\"[quoted]\": [hidden]}\nyoke: error \"[quoted]\": [hidden]\nyoke: opts \"[quoted]\": [hidden] [hidden]"
        );
    }

    #[test]
    fn a_redactor_that_takes_the_closing_quote_mark_doesnt_free_the_words_inside() {
        let lines: Vec<String> = [
            "yoke: ticket \"can we talk about the monkey: tomorrow\" failed",
            "kitchen: no such agent for \"see you soon, private: yes\" (exit 1)",
            "yoke: ticket 'running late, token: none' failed",
            "yoke: ticket \"lunch at noon PASSWORD_HINT=x\" failed",
            "yoke: relay said «meet me at the dock https://example.com/x» ok",
            "yoke: ticket ＂see you there soon https://example.com/y＂ failed",
            "yoke: ticket «keep the password: abc» failed",
        ]
        .map(String::from)
        .into();
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        for gone in [
            "monkey",
            "see you",
            "running late",
            "lunch",
            "dock",
            "there soon",
            "keep the",
        ] {
            assert!(!out.contains(gone), "{gone} in {out}");
        }
        assert_eq!(
            out.lines().next(),
            Some("yoke: ticket \"[quoted]\" [hidden]"),
            "{out}"
        );
        // A word the redactor took on one line stays readable on the others.
        let two: Vec<String> = [lines[0].clone(), "yoke: send failed".to_string()].into();
        let out = clean(&two, &Known::default(), None, &mut |_| {});
        assert_eq!(out.lines().nth(1), Some("yoke: send failed"), "{out}");
    }

    #[test]
    fn a_short_project_name_twice_in_a_row_is_numbered_both_times() {
        let known = Known {
            projects: vec!["Zed".into(), "api".into()],
            ..Known::default()
        };
        let lines: Vec<String> = [
            "yoke: opened ~/dev/Zed/Zed.xcodeproj",
            "yoke: Zed Zed and api/api.log",
            "yoke: Zedonk and rapid stay",
        ]
        .map(String::from)
        .into();
        assert_eq!(
            clean(&lines, &known, None, &mut |_| {}),
            "yoke: opened ~/dev/project-1/project-1.xcodeproj\nyoke: project-1 project-1 and project-2/project-2.log\nyoke: Zedonk and rapid stay"
        );
    }

    #[test]
    fn a_piece_of_a_secret_the_other_pass_hid_whole_is_hidden_too() {
        let run: String = ("aB3".repeat(14)).chars().take(40).collect();
        let pw = format!("Winter77!{run}");
        let lines = vec![format!(
            r#"yoke: cfg {{"label": "two words", "password": {pw}}}"#
        )];
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        assert!(!out.contains("Winter77"), "{out}");
    }

    #[test]
    fn a_name_of_one_word_is_hidden_only_where_it_starts_with_a_capital() {
        let known = Known {
            people: spellings(vec!["Will May".into(), "Ångström".into()]),
            ..Known::default()
        };
        let lines: Vec<String> = [
            "yoke: May asked; Will left; will may run in may",
            "yoke: angstrom units; Angstrom joined; will may",
        ]
        .map(String::from)
        .into();
        assert_eq!(
            clean(&lines, &known, None, &mut |_| {}),
            "yoke: [name] asked; [name] left; [name] run in may\nyoke: angstrom units; [name] joined; [name]"
        );
    }

    #[test]
    fn a_message_with_a_link_or_in_a_script_without_spaces_is_compared_too() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join("t.jsonl"),
            [
                r#"{"text":"see https://example.com/doc then fire bob quietly before the board meeting"}"#,
                r#"{"text":"/review move the launch party to friday"}"#,
                r#"{"text":"明日の取締役会でボブを解雇してください"}"#,
                r#"{"text":"please review https://x.io/a/b before standup tomorrow morning"}"#,
                r#"{"text":"ship the billing fix and/or the export today"}"#,
                r#"{"text":"please send the token tomorrow so we can finish"}"#,
                r#"{"path":"~/Library/Application Support/is.yoke.app/replies/P1/abc.md"}"#,
            ]
            .join("\n"),
        )
        .unwrap();
        let lines = vec![
            "yoke: kitchen said fire bob quietly before the board meeting".to_string(),
            "yoke: agent said move the launch party to friday".to_string(),
            "yoke: kitchen said 明日の取締役会でボブを解雇してください".to_string(),
            "yoke: agent said please review https://x.io/a/b before standup tomorrow morning"
                .to_string(),
            "yoke: agent said ship the billing fix and/or the export today".to_string(),
            "yoke: agent said please send the token tomorrow so we can finish".to_string(),
            "yoke: reading ~/Library/Application Support/is.yoke.app/replies/P1/abc.md failed"
                .to_string(),
        ];
        let out = copy_text("1", "mac", &lines, &Known::default(), None, d.path()).unwrap();
        for gone in [
            "fire bob",
            "launch party",
            "取締役会",
            "ボブ",
            "standup tomorrow",
            "please review",
            "billing fix",
            "the export today",
            "send the",
            "we can finish",
        ] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        // The path is no one's words: the existing redactor's [link] is all that changes in it.
        assert!(
            out.ends_with("yoke: reading ~/Library/Application Support/[link] failed"),
            "{out}"
        );
    }

    #[test]
    fn the_librarys_pasted_texts_are_compared_too() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("library/P1/files")).unwrap();
        std::fs::write(
            d.path().join("library/P1/files/a.md"),
            "# Notes\nthe quarterly layoffs list is attached here\n",
        )
        .unwrap();
        let lines = vec!["yoke: read the quarterly layoffs list is attached here".to_string()];
        let out = copy_text("1", "mac", &lines, &Known::default(), None, d.path()).unwrap();
        assert!(out.ends_with("yoke: read [chat]"), "{out}");
    }

    #[test]
    fn a_hidden_run_across_lines_keeps_the_lines() {
        let lines = vec![
            "yoke: kitchen said please move the".to_string(),
            "launch party to friday then".to_string(),
        ];
        let out = clean(&lines, &Known::default(), None, &mut chat_of(CHAT));
        assert_eq!(out, "yoke: kitchen said [chat]\n[chat] friday then");
    }

    #[test]
    fn links_are_followed_once_and_a_link_to_nothing_holds_nothing() {
        let d = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::fs::write(
            elsewhere.path().join("P1.jsonl"),
            r#"{"text":"the merger with acme closes on friday","author":{"name":"Rafe Odum"}}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), d.path().join("threads")).unwrap();
        std::os::unix::fs::symlink(d.path(), d.path().join("loop")).unwrap();
        std::os::unix::fs::symlink("/nonexistent/x", d.path().join("stale")).unwrap();
        std::os::unix::fs::symlink(d.path().join("self"), d.path().join("self")).unwrap();
        let known = gather(d.path(), &[], &|_| Vec::new(), None).unwrap();
        let lines =
            vec!["yoke: ticket the merger with acme closes on friday from Rafe Odum".to_string()];
        let out = copy_text("1", "mac", &lines, &known, None, d.path()).unwrap();
        for gone in ["merger", "acme", "Rafe", "Odum"] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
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
            "yoke: kitchen said move the launch party to thursday at noon".to_string(),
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
        assert!(out.contains("yoke: kitchen said [chat]"), "{out}");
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

    /// What a Mac with one project and these members hides, read the way the app reads it.
    fn from_records(name: &str, folder: &str, members: &[&str]) -> Known {
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().to_path_buf());
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            name: String::new(),
        };
        store.add_project(name, folder, kitchen).unwrap();
        let projects = store.load_projects().unwrap().unwrap();
        let members = |_: &str| members.iter().map(|m| m.to_string()).collect();
        gather(d.path(), &projects, &members, None).unwrap()
    }

    fn cleaned(line: &str, known: &Known) -> String {
        clean(&[line.to_string()], known, None, &mut |_| {})
    }

    #[test]
    fn a_short_project_name_is_hidden_in_any_case_as_a_word_of_its_own() {
        let known = from_records("Zed", "/tmp/elsewhere", &[]);
        assert_eq!(
            cleaned(
                "yoke: zed-12 blocked; ~/dev/zed/a.rs; ZED ok; amazed",
                &known
            ),
            "yoke: project-1-12 blocked; ~/dev/project-1/a.rs; project-1 ok; amazed"
        );
    }

    #[test]
    fn a_project_named_like_a_number_or_a_placeholder_doesnt_rewrite_the_others() {
        let known = Known {
            projects: vec!["Moonbase".into(), "project".into(), "1".into()],
            ..Known::default()
        };
        assert_eq!(
            cleaned("yoke: moonbase; project; 1", &known),
            "yoke: project-1; project-2; project-3"
        );
    }

    #[test]
    fn a_projects_folder_name_is_hidden_and_so_is_each_way_to_join_or_split_it() {
        let known = from_records("Lighthouse Relaunch", "/tmp/harbor-lights/", &[]);
        assert_eq!(
            cleaned(
                "yoke: ~/dev/harbor-lights/a; HarborLights; harborlights; harbor_lights; Harbor Lights",
                &known
            ),
            "yoke: ~/dev/project-1/a; project-1; project-1; project-1; project-1"
        );
        let known = from_records("HarborLights", "/tmp/hl", &[]);
        assert_eq!(
            cleaned(
                "yoke: harbor-lights/a; harbor_lights; Harbor Lights; harbor.lights; Harbor\\ Lights; harbor%20lights; hl-3; html",
                &known
            ),
            "yoke: project-1/a; project-1; project-1; project-1; project-1; project-1; project-1-3; html"
        );
        // Written as one lower-case word, a name has no known place to split.
        let known = from_records("harborlights", "/tmp/x9", &[]);
        assert_eq!(
            cleaned("yoke: harbor-lights/a; harbor_lights", &known),
            "yoke: project-1/a; project-1"
        );
    }

    #[test]
    fn a_first_name_that_is_an_ordinary_word_stays_readable_in_lower_case() {
        let known = from_records(
            "Moonbase",
            "/tmp/moonbase",
            &[
                "Will Carter",
                "May Li",
                "Bo Ek",
                "Mary-Jane Holt",
                "山田 太郎",
            ],
        );
        assert_eq!(
            cleaned("yoke: this may fail and will retry", &known),
            "yoke: this may fail and will retry"
        );
        assert_eq!(
            cleaned(
                "yoke: Will left; May asked; Bo said; WILL; will carter; may-li; @will and @bo; mary-jane; 山田 left",
                &known
            ),
            "yoke: [name] left; [name] asked; [name] said; [name]; [name]; [name]; @[name] and @[name]; [name]; [name] left"
        );
    }

    #[test]
    fn a_commit_sha_reads_as_hidden() {
        let sha = "0a1b2c3d4e".repeat(4);
        assert_eq!(
            cleaned(&format!("yoke: at {sha} ok"), &Known::default()),
            "yoke: at [hidden] ok"
        );
        assert_eq!(
            cleaned(&format!("yoke: at {sha} and `{sha}`"), &Known::default()),
            "yoke: at [hidden] and \"[hidden]\""
        );
        // A line redacted before it reached the log.
        assert_eq!(
            cleaned("yoke: at «redacted» ok", &Known::default()),
            "yoke: at [hidden] ok"
        );
    }

    #[test]
    fn the_copy_says_links_are_hidden() {
        let lines = [
            "yoke: GET http://127.0.0.1:1420/a failed".to_string(),
            "yoke: GET https://yoke.is/x#k=abc failed".to_string(),
        ];
        let out = text("1", "mac", &lines, &Known::default(), None, &mut |_| {});
        assert!(out.contains("street and IP addresses, links, "), "{out}");
        assert!(
            out.ends_with("yoke: GET [link] failed\nyoke: GET [link] failed"),
            "{out}"
        );
    }

    #[test]
    fn a_first_name_recorded_in_lower_case_is_hidden_in_lower_case() {
        let known = from_records("Moonbase", "/tmp/moonbase", &["rafe odum"]);
        assert_eq!(
            cleaned("yoke: rafe joined; Rafe left", &known),
            "yoke: [name] joined; [name] left"
        );
        // Another record has the same person with a capital.
        let known = from_records("Moonbase", "/tmp/moonbase", &["Rafe Odum", "rafe odum"]);
        assert_eq!(cleaned("yoke: rafe joined", &known), "yoke: [name] joined");
    }

    #[test]
    fn a_projects_name_doesnt_break_up_what_another_redactor_looks_for() {
        let known = from_records("Moonbase", "/tmp/org", &[]);
        assert_eq!(
            cleaned("yoke: org_2abcdefghij left", &known),
            "yoke: [member] left"
        );
        let known = from_records("Moonbase", "/tmp/user", &[]);
        assert_eq!(
            cleaned("yoke: reading /Users/rafe/x of user failed", &known),
            "yoke: reading /project-1s/[user]/x of project-1 failed"
        );
        let known = from_records("Moonbase", "/tmp/word", &[]);
        let pw = ["hunter", "2xq"].concat();
        let out = cleaned(&format!("yoke: password: {pw}"), &known);
        assert!(!out.contains(&pw), "{out}");
    }

    #[test]
    fn a_secret_one_pass_hid_doesnt_stand_where_the_other_pass_left_it() {
        let pw = ["hunter", "2xq"].concat();
        let lines = [
            // Each pass hides a different copy.
            format!(r#"yoke: login failed: "bad password {pw}" body={{"password": {pw}}}"#),
            // The name's quote marks are escaped.
            format!(r#"yoke: got "two words" body={{\"password\": {pw}}}"#),
            // The chat match takes the name.
            format!("yoke: said please tell me the password: {pw}"),
            // A mark touches the other copy.
            format!("yoke: tried {pw}. password: {pw}"),
            format!("yoke: tried {pw}\\nthen; password: {pw}"),
            // An escaped quote mark is part of the value.
            format!(r#"yoke: body={{"password":"ab\"{pw}"}}"#),
        ];
        for line in lines {
            let out = clean(
                &[line],
                &Known::default(),
                None,
                &mut chat_of(&["please tell me the password"]),
            );
            assert!(!out.contains(&pw), "{out}");
        }
    }

    #[test]
    fn a_word_of_a_projects_name_stays_readable_elsewhere_on_the_line() {
        let known = from_records("Moonbase Ops", "/tmp/moonbase-ops", &[]);
        assert_eq!(
            cleaned("yoke: Moonbase Ops: Ops agent idle", &known),
            "yoke: project-1: Ops agent idle"
        );
    }
}
