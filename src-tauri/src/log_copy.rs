//! Copy logs: Yoke's recent log, cleaned on this Mac so it can be pasted to a coding agent or a
//! helper. On top of `report::redact` (keys and tokens, the home folder), it hides at
//! `redact::Level::Full` (email addresses, phone numbers, street and IP addresses, home folder
//! names, the names of the people this Mac knows), shows each project's name as `project-N`, hides
//! member ids, and hides any run of words that a record on this Mac also holds: patterns can't
//! tell chat from a log line, but the records themselves can. Every redactor reads the
//! log as it was written and says which parts to hide, and all of them are replaced at once; only
//! then is each line cut, so a cut can't split something a pattern would have hidden.

use crate::redact::{self, Kind, Level, People};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, Read};
use std::ops::Range;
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
    /// The other Macs the projects run on, by the first part of their names, in the order
    /// `mac-N` numbers them.
    pub macs: Vec<String>,
}

impl Known {
    /// Projects whose name or folder has changed or which are gone: the log still has the old one.
    pub fn with_retired(mut self, retired: Vec<crate::store::Project>) -> Known {
        for p in retired {
            if let Some(folder) = folder_name(&p.folder) {
                self.folders.push((self.projects.len(), folder));
            }
            self.add_mac(&p);
            self.projects.push(p.name);
        }
        self
    }

    /// The Mac `p` runs on, once however it is reached: `studio` is `studio.tail1a2b.ts.net`.
    fn add_mac(&mut self, p: &crate::store::Project) {
        let host = p.kitchen.host.rsplit('@').next().unwrap_or("").trim();
        let first = match host.parse::<std::net::IpAddr>() {
            Ok(_) => host,
            Err(_) => host.split('.').next().unwrap_or(""),
        };
        if !p.is_local()
            && !first.is_empty()
            && !self.macs.iter().any(|m| m.eq_ignore_ascii_case(first))
        {
            self.macs.push(first.to_string());
        }
    }
}

fn folder_name(folder: &str) -> Option<String> {
    let name = Path::new(folder).file_name()?;
    Some(name.to_string_lossy().into_owned())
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
    let mut out = Vec::new();
    let mut from = 0;
    for piece in text.split(char::is_whitespace) {
        // Each piece is read once: a picture in a chat is one of several million letters.
        if !piece.contains('/') {
            let found = words(piece).into_iter();
            out.extend(found.map(|(start, end, w)| (from + start, from + end, w)));
        }
        from += piece.len();
        from += text[from..].chars().next().map_or(0, char::len_utf8);
    }
    out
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
        for run in ws.windows(RUN) {
            want.insert(hash(run));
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

    /// Each stretch of `log` that some record's runs cover.
    fn spans(&self, log: &str) -> Vec<Range<usize>> {
        let ws = chat_words(log);
        let lower: Vec<String> = ws.iter().map(|w| w.2.clone()).collect();
        let mut spans: Vec<Range<usize>> = Vec::new();
        for (i, run) in lower.windows(RUN).enumerate() {
            if self.found.contains(&hash(run)) {
                let (start, end) = (ws[i].0, ws[i + RUN - 1].1);
                match spans.last_mut() {
                    Some(last) if start < last.end => last.end = end,
                    _ => spans.push(start..end),
                }
            }
        }
        spans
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
            Some((at, folder_name(&p.folder)?))
        })
        .collect();
    let mut known = Known {
        people: tidy(people),
        agents: tidy(agents),
        projects: names,
        folders,
        macs: Vec::new(),
    };
    projects.iter().for_each(|p| known.add_mac(p));
    Ok(known)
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

/// What may stand between the words of a project's name: `moon-base` is also `moon_base`,
/// `moon.base`, `Moon\ Base`, `moon%20base` and `moonbase` in a log.
const BETWEEN: &str = r"(?:[-_.,+\\\s]|%20){0,3}";

fn between(c: char) -> bool {
    c.is_whitespace() || matches!(c, '-' | '_' | '.')
}

/// `pattern` compiled, even for a name thousands of letters long.
fn sized(pattern: &str) -> Regex {
    regex::RegexBuilder::new(pattern)
        .size_limit(1 << 30)
        .build()
        .expect("an escaped name is a valid pattern")
}

/// Where a project's `name` shows in a log, in any capitals. A name of INSIDE_WORDS characters or
/// more is found inside longer words too (a folder or repo named after it), with its words joined
/// or split; a shorter one only between characters that aren't letters, so it doesn't eat parts
/// of ordinary words.
fn project_pattern(name: &str) -> Regex {
    let chars: Vec<char> = name.chars().collect();
    let long = chars.len() >= INSIDE_WORDS;
    let mut pattern = String::from("(?i)");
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
    sized(&pattern)
}

/// `text` with some characters respelled, and for each of its bytes the offset of the character it
/// stands for in the log, so what a redactor finds in it can be hidden there.
struct View {
    text: String,
    at: Vec<usize>,
}

impl View {
    fn new(text: &str) -> View {
        View {
            text: text.to_string(),
            at: (0..=text.len()).collect(),
        }
    }

    /// The part of the log that `r` of this view stands for.
    fn log(&self, r: &Range<usize>) -> Range<usize> {
        self.at[r.start]..self.at[r.end]
    }

    /// One level of escaping taken off (`\"` is `"`, `\\` is `\`), as in JSON quoted inside JSON;
    /// None when nothing is escaped.
    fn unescaped(&self) -> Option<View> {
        let mut out = View {
            text: String::with_capacity(self.text.len()),
            at: Vec::with_capacity(self.at.len()),
        };
        let mut chars = self.text.char_indices().peekable();
        while let Some((i, mut c)) = chars.next() {
            if c == '\\' {
                if let Some((_, next)) =
                    chars.next_if(|(_, n)| matches!(n, '\\' | '"' | '\'' | '/'))
                {
                    c = next;
                }
            }
            out.text.push(c);
            out.at.extend(std::iter::repeat_n(self.at[i], c.len_utf8()));
        }
        out.at.push(self.at[self.text.len()]);
        (out.text.len() < self.text.len()).then_some(out)
    }

    /// Any mark another tool may quote with, as the `"` or `'` it stands for: backticks,
    /// guillemets, low and fullwidth quotes.
    fn plain_quotes(&self) -> View {
        let mut out = View {
            text: String::with_capacity(self.text.len()),
            at: Vec::with_capacity(self.at.len()),
        };
        for (i, c) in self.text.char_indices() {
            let c = match c {
                '`' | '«' | '»' | '‹' | '›' | '„' | '‟' | '“' | '”' | '＂' | '「' | '」' | '『'
                | '』' | '〝' | '〞' | '〟' => '"',
                '‚' | '‛' | '＇' => '\'',
                c => c,
            };
            out.text.push(c);
            out.at.extend(std::iter::repeat_n(self.at[i], c.len_utf8()));
        }
        out.at.push(self.at[self.text.len()]);
        out
    }
}

/// How deep escaping is read: JSON inside JSON inside a quoted log line is three.
const ESCAPES: usize = 6;

/// What one part of the log is shown as.
type Hit = (Range<usize>, String);

/// On each line, everything from its first quote mark to its last, both included, when that holds
/// more than one word: a log line that quotes a message, its own or inside another tool's error,
/// shows none of it, however short, and however the message nests quotes of its own. A line whose
/// quotes hold one word (a file name, an id, a status) stays readable, and so does one where the
/// chat match hides all of it. A `'` between two letters is an apostrophe (`it's`), not a quote
/// mark, unless it follows a Python string prefix (`u'`).
fn quoted(view: &View, chat: &[Range<usize>]) -> Vec<Hit> {
    let alnum = |c: Option<&(usize, char)>| c.is_some_and(|c| c.1.is_alphanumeric());
    let mut hits = Vec::new();
    let mut from = 0;
    for line in view.text.split('\n') {
        let chars: Vec<(usize, char)> = line.char_indices().map(|(i, c)| (from + i, c)).collect();
        from += line.len() + 1;
        let at = |i: usize, back: usize| i.checked_sub(back).and_then(|p| chars.get(p));
        let prefix =
            |i: usize| at(i, 1).is_some_and(|c| "ubrfUBRF".contains(c.1)) && !alnum(at(i, 2));
        let mark = |i: usize| match chars[i].1 {
            '"' => true,
            '\'' => !(alnum(at(i, 1)) && alnum(chars.get(i + 1))) || prefix(i),
            _ => false,
        };
        let marks: Vec<usize> = (0..chars.len()).filter(|&i| mark(i)).collect();
        let (Some(&a), Some(&b)) = (marks.first(), marks.last()) else {
            continue;
        };
        let inner: String = chars[a..=b]
            .iter()
            .skip(1)
            .take((b - a).saturating_sub(1))
            .filter(|(i, _)| {
                let at = view.at[*i];
                let next = chat.partition_point(|r| r.end <= at);
                chat.get(next).is_none_or(|r| at < r.start)
            })
            .map(|c| c.1)
            .collect();
        let several = inner.contains(char::is_whitespace)
            || inner.contains("\\n")
            || inner.contains("\\t")
            || unspaced(&inner);
        if several {
            let end = chars[b].0 + chars[b].1.len_utf8();
            hits.push((view.log(&(chars[a].0..end)), "\"[quoted]\"".to_string()));
        }
    }
    hits
}

/// What a placeholder of the full redactor reads as.
fn label(kind: Kind) -> &'static str {
    match kind {
        Kind::Email => "[email]",
        Kind::Person => "[name]",
        Kind::Path => "[user]",
        Kind::Phone => "[phone]",
        Kind::Address => "[address]",
        Kind::Ip => "[ip]",
        Kind::Link | Kind::Url => "[link]",
        Kind::Secret | Kind::Env | Kind::Card | Kind::Withheld => "[hidden]",
    }
}

/// The words of a hidden `value` to look for again on its line, and whether each counts only as a
/// word of its own: a secret may stand there without its name too. A value can run to the end of
/// the line, ordinary words included, so past its first word only one with both letters and
/// digits counts, and a short word of letters only when it is the whole value.
fn repeated(value: &str) -> Vec<(&str, bool)> {
    // A mark such as `@` can part a name from the secret (`sid=…`) or be in the secret, so the
    // value is looked for both ways.
    let mut out = repeated_words(value, "\"'`");
    out.extend(repeated_words(value, "\"'`,;&{}()[]<>«»:=@"));
    // A passphrase, or a value with a quote mark in it, only as a whole.
    let value = value.trim();
    if value.chars().count() >= 6 && value.contains([' ', '"', '\'', '`']) {
        out.push((value, false));
    }
    out
}

fn repeated_words<'a>(value: &'a str, marks: &str) -> Vec<(&'a str, bool)> {
    let words: Vec<&str> = value
        .split(|c: char| c.is_whitespace() || marks.contains(c))
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()))
        .filter(|w| !w.is_empty())
        .collect();
    let mut out = Vec::new();
    for (i, &w) in words.iter().enumerate() {
        let len = w.chars().count();
        let letters = w.chars().all(char::is_alphabetic);
        let mixed = w.contains(char::is_alphabetic) && w.contains(|c: char| c.is_numeric());
        if (i == 0 && len >= if letters { 8 } else { 4 }) || (len >= 6 && mixed) {
            out.push((w, false));
        } else if words.len() == 1 && len >= 3 {
            out.push((w, true));
        }
    }
    out
}

/// Every secret in the log, and everything else `Level::Full` hides but names: found in the log
/// as written and with each level of its escaping taken off, since a redactor knows `"password":`
/// and not `\"password\":`.
fn redactions(text: &str, views: &[View]) -> (Vec<Hit>, Vec<Hit>) {
    let mut secrets: Vec<Range<usize>> = Vec::new();
    let mut others: Vec<Hit> = Vec::new();
    for view in views {
        for (r, kind) in redact::spans(&view.text, Level::Full, &People::default()) {
            match kind {
                Kind::Secret | Kind::Env => secrets.push(view.log(&r)),
                _ => others.push((view.log(&r), label(kind).to_string())),
            }
        }
        // Named another way than the redactors know: a command's flag, a URL-encoded `=`, a tag.
        static NAMED: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r#"(?i)(?:--[\w-]*(?:password|passwd|secret|token|key)[ \t]+|(?:password|passwd|secret|token|key)(?:%3D|%3A|>))(?:"((?:[^"\\\n]|\\.)+)|'((?:[^'\\\n]|\\.)+)|`([^`\n]+)|([^\s"'`&<]+))"#,
            )
            .unwrap()
        });
        let named = NAMED
            .captures_iter(&view.text)
            .filter_map(|c| (1..=4).find_map(|i| c.get(i)));
        secrets.extend(named.map(|m| view.log(&m.range())));
        // On the line after its name, all of that line, as when both are on one.
        static BELOW: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(
                r#"(?i)(?:password|passwd|pwd|secret|token|credential|dsn|api[_-]?key|private[_-]?key)[\w-]*["']?[ \t]*[:=][ \t]*\n([^\n]+)"#,
            )
            .unwrap()
        });
        let mut from = 0;
        while let Some(m) = BELOW.captures_at(&view.text, from).and_then(|c| c.get(1)) {
            secrets.push(view.log(&m.range()));
            // The line hidden can name the one below it in turn.
            from = m.start();
        }
        let shaped = crate::report::secrets(&view.text).into_iter();
        secrets.extend(shaped.map(|r| view.log(&r)));
    }
    secrets.sort_by_key(|r| (r.start, r.end));
    secrets.dedup();
    let found = secrets.clone();
    for r in &mut secrets {
        // A token's pattern can stop at a mark inside a password (`abcdefgh1!Rest`).
        if text[r.end..].starts_with(['!', '@', '#', '$', '%', '^', '*', '?', '~', '|']) {
            r.end += text[r.end..]
                .find(|c: char| c.is_whitespace() || "\"'`,;&{}()[]<>".contains(c))
                .unwrap_or(text.len() - r.end);
        }
    }
    let mut again = Vec::new();
    let mut looked: HashSet<(usize, &str, bool)> = HashSet::new();
    for r in found.iter().chain(&secrets) {
        let start = text[..r.start].rfind('\n').map_or(0, |i| i + 1);
        let end = text[r.start..]
            .find('\n')
            .map_or(text.len(), |i| r.start + i);
        let line = &text[start..end];
        for (word, whole) in repeated(&text[r.start..r.end.min(end)]) {
            if !looked.insert((start, word, whole)) {
                continue;
            }
            let re = Regex::new(&regex::escape(word)).expect("an escaped word is a pattern");
            again.extend(alone(&re, line, !whole).map(|m| start + m.start..start + m.end));
        }
    }
    let hidden = secrets.into_iter().chain(again);
    (
        hidden.map(|r| (r, "[hidden]".to_string())).collect(),
        others,
    )
}

/// Where `re` matches `text` as a word of its own, or anywhere when `inside`: with no letter right
/// before or after it, and no digit beside a digit.
fn alone<'a>(
    re: &'a Regex,
    text: &'a str,
    inside: bool,
) -> impl Iterator<Item = Range<usize>> + 'a {
    // `Dana` ends where another script begins (`DanaのAirPods`).
    let script = |c: Option<char>| c.is_some_and(|c| letters_run_on(c.encode_utf8(&mut [0; 4])));
    let goes_on = move |edge: Option<char>, beside: Option<char>| {
        (beside.is_some_and(char::is_alphabetic) && script(edge) == script(beside))
            || (edge.is_some_and(char::is_numeric) && beside.is_some_and(char::is_numeric))
    };
    let mut from = 0;
    std::iter::from_fn(move || {
        while let Some(m) = re.find_at(text, from) {
            let (r, mut found) = (m.range(), m.as_str().chars());
            let part = goes_on(found.clone().next(), text[..r.start].chars().next_back())
                || goes_on(found.next_back(), text[r.end..].chars().next());
            if inside || !part {
                from = r.end.max(r.start + 1);
                return Some(r);
            }
            from = r.start + text[r.start..].chars().next().map_or(1, char::len_utf8);
        }
        None
    })
}

/// `name` without its accents (`Zoë` as `Zoe`).
fn bare(name: &str) -> String {
    name.nfd()
        .filter(|c| !unicode_normalization::char::is_combining_mark(*c))
        .collect()
}

/// Every known project's name and folder name, as `project-N`.
fn project_hits(text: &str, known: &Known) -> Vec<Hit> {
    let names = known.projects.iter().enumerate();
    let folders = known.folders.iter().map(|(i, f)| (*i, f));
    // Each spelling, and whether it is the whole name: what is left of one stands only as words
    // of its own.
    let mut spelled: Vec<(usize, String, bool)> = names
        .chain(folders)
        // Yoke makes ids and handles of a name's letters and digits (`dana-s-site`).
        .flat_map(|(i, p)| {
            let p = plain(p);
            let count = |s: &str| s.chars().filter(|c| c.is_alphanumeric()).count();
            // A slug keeps ASCII only. `Forêt` is `for-t`, which is in `for the` too, and what is
            // left of `Проект 1` is every 1.
            let slugs = [p.clone(), bare(&p)].map(|p| {
                let slug = crate::chat::agent::slug(&p);
                let whole = count(&slug) == count(&p);
                (slug, whole)
            });
            let slugs = slugs
                .into_iter()
                .filter(move |(s, whole)| *whole || count(s) >= INSIDE_WORDS);
            let names = [(bare(&p), true), (p, true)];
            names
                .into_iter()
                .chain(slugs)
                .map(move |(p, whole)| (i, p, whole))
        })
        .map(|(i, p, whole)| (i, p.trim_matches(between).to_string(), whole))
        .filter(|(_, p, _)| !p.is_empty())
        .collect();
    // Shortest first: a later hit is shown over an earlier one, so a project named inside
    // another's name doesn't split it.
    spelled.sort_by_key(|(i, p, _)| (p.chars().count(), std::cmp::Reverse(*i)));
    spelled.dedup();
    spelled
        .iter()
        .flat_map(|(i, name, whole)| {
            let re = project_pattern(name);
            let inside = *whole && name.chars().count() >= INSIDE_WORDS;
            alone(&re, text, inside)
                .map(|r| (r, format!("project-{}", i + 1)))
                .collect::<Vec<_>>()
        })
        .collect()
}

/// `name` in the plain letters an account or a Mac's network name has: `pawel`, `aydin`, `soren`.
fn latin(name: &str) -> String {
    crate::mention::mention_key(name)
        .replace('ı', "i")
        .replace('ß', "ss")
        .replace('æ', "ae")
        .replace('œ', "oe")
        .replace('þ', "th")
        .replace('ð', "d")
}

/// The same, as German and the Nordic languages spell it out: `mueller`, `soeren`.
fn spelled_out(name: &str) -> String {
    let name = name.to_lowercase();
    let name = name.replace(['ä', 'æ'], "ae").replace(['ö', 'ø'], "oe");
    latin(&name.replace('ü', "ue").replace('å', "aa"))
}

/// Whether `text` holds a letter of a script that puts endings or whole words right after a name.
fn letters_run_on(text: &str) -> bool {
    static HANGUL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\p{Hangul}").unwrap());
    unspaced(text) || HANGUL.is_match(text)
}

/// Whether words run on without spaces in `name`'s script, so a letter beside it doesn't mean it
/// is part of another word (`山田さん`, `김철수가`).
fn runs_on(name: &str) -> bool {
    name.chars().count() >= 2 && letters_run_on(name)
}

/// Words a short name and an s spell, which start many a log line.
const ORDINARY: [&str; 14] = [
    "as", "does", "gets", "has", "is", "its", "lets", "os", "runs", "says", "sees", "this", "uses",
    "was",
];

/// Words that name a device wherever they stand; `mac`, `mini`, `mba` and `air` need both ends.
const DEVICES: &str = "airpods|macbook|mac-?mini|mac-?studio|mac-?pro|imac|iphone|ipad|laptop|mbp";

/// Where the name `re` finds is followed by an s: before a device (`dana's airpods`), or with a
/// capital before anything (`Danas Beats`). `Thi` and an s are `This`, so ordinary words stay.
/// Also where a name of three letters or more runs into a short device word, which ends too many
/// other words to be looked for alone (`danasmac`, but `repair`).
fn owners<'a>(re: &'a Regex, text: &'a str) -> impl Iterator<Item = Range<usize>> + 'a {
    static DEVICE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            r"(?i)^'?s\s(?:{DEVICES}|(?:mac|mini|mba|air)(?:[^a-z]|$))"
        ))
        .unwrap()
    });
    static JOINED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^([a-z]{0,3}?)(?:mac|mini|mba|air)(?:[^a-z]|$)").unwrap()
    });
    re.find_iter(text).filter_map(|m| {
        if text[..m.start()].ends_with(char::is_alphabetic) {
            return None;
        }
        let after = &text[m.end()..];
        let s = m.end() + usize::from(after.starts_with(['s', 'S']));
        if ORDINARY.contains(&text[m.start()..s].to_lowercase().as_str()) {
            return None;
        }
        let capital = !m.as_str().starts_with(char::is_lowercase)
            && s > m.end()
            && !text[s..].starts_with(char::is_alphabetic);
        if capital || DEVICE.is_match(after) {
            return Some(m.start()..s);
        }
        let long = m.as_str().chars().count() >= 3;
        let ending = JOINED.captures(after).and_then(|c| c.get(1));
        ending
            .filter(|_| long)
            .map(|e| m.start()..m.end() + e.len())
    })
}

/// The parts of a device's name and its network's, which stay readable even when someone is
/// called that.
const DEVICE_PARTS: [&str; 20] = [
    "air",
    "airpods",
    "imac",
    "ipad",
    "iphone",
    "laptop",
    "local",
    "mac",
    "macbook",
    "macmini",
    "macos",
    "macpro",
    "macstudio",
    "mba",
    "mbp",
    "mini",
    "net",
    "pro",
    "studio",
    "ts",
];

/// What else stays readable in a word that names a device: models and agents, and the small words
/// between them, unless someone is called that (`Max`).
const PLAIN_WORDS: [&str; 81] = [
    "github",
    "localhost",
    "array",
    "audio",
    "beats",
    "buds",
    "built",
    "default",
    "display",
    "external",
    "headphones",
    "headset",
    "input",
    "internal",
    "mic",
    "microphone",
    "usb",
    "in",
    "arm",
    "dmg",
    "env",
    "json",
    "log",
    "md",
    "rs",
    "settings",
    "sh",
    "toml",
    "zip",
    "a",
    "an",
    "and",
    "antigravity",
    "app",
    "book",
    "chatgpt",
    "claude",
    "codex",
    "com",
    "da",
    "de",
    "del",
    "des",
    "desktop",
    "di",
    "du",
    "fable",
    "flash",
    "for",
    "gemini",
    "gpt",
    "grok",
    "haiku",
    "home",
    "inch",
    "ip",
    "is",
    "la",
    "lan",
    "lite",
    "max",
    "my",
    "new",
    "no",
    "not",
    "of",
    "office",
    "old",
    "on",
    "opus",
    "other",
    "plus",
    "preview",
    "sonnet",
    "the",
    "this",
    "to",
    "van",
    "von",
    "work",
    "yoke",
];

/// Whatever else stands in a word that names a device, as `[name]`: a Mac's network name says
/// whose it is in more ways than names can be looked for (`DananoMacBook-Pro`, `jsmith-mbp`,
/// `macbook-pro-de-dana`), so all but `DEVICE_PARTS`, `PLAIN_WORDS`, single letters and an agent's name goes.
fn device_hits(text: &str, known: &Known) -> Vec<Hit> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}\p{M}._-]+").unwrap());
    static NAMES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!(
            r"(?i){DEVICES}|(?:^|[^a-z])(?:mac|mini|mba|air|studio)(?:[^a-z]|$)|\.(?:local|lan|ts\.net)\.*$"
        ))
        .unwrap()
    });
    // A tailnet's own label, then a run of letters; in a run, a device word joined to a name.
    static RUN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\btail[0-9a-f]+\b|[\p{L}\p{M}]+").unwrap());
    static JOINED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i:airpods|macbook(?:pro|air)?|macmini|imac|iphone|ipad|laptop)|MBP|MBA|Mac$")
            .unwrap()
    });
    let agents: HashSet<String> = known
        .agents
        .iter()
        .map(|a| a.trim().to_lowercase())
        .collect();
    let people: HashSet<String> = known
        .people
        .iter()
        .flat_map(|n| [bare(n), latin(n), n.clone()])
        .flat_map(|n| words(&n).into_iter().map(|w| w.2))
        .collect();
    // The voice log names the microphone to the end of the line, and errors of ssh's and Yoke's
    // name the host.
    let line = |at: usize| &text[text[..at].rfind('\n').map_or(0, |i| i + 1)..at];
    let microphone = |w: &Range<usize>| line(w.start).contains("yoke voice: listening on ");
    static HOST: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?:connect to host|resolve hostname|can't reach|Timeout, server|Connection to|check failed on) (?:[^\s@]+@)?$",
        )
        .unwrap()
    });
    let told = |w: &Range<usize>| {
        let after = &text[w.end..];
        // `Yoke can't reach its server` names none.
        let named = after.is_empty()
            || after.starts_with([':', '\n'])
            || !line(w.start).ends_with("can't reach ");
        (named && HOST.is_match(line(w.start)))
            || (text[..w.start].ends_with('@') && text[w.end..].starts_with(": Permission denied"))
    };
    // A host an error names once is hidden wherever the log has it, with a domain or without.
    let host = |w: &str| w.split('.').next().unwrap_or(w).to_lowercase();
    let hosts: HashSet<String> = WORD
        .find_iter(text)
        .filter(|w| told(&w.range()))
        .map(|w| host(w.as_str()))
        .collect();
    let mut hits = Vec::new();
    for word in WORD.find_iter(text) {
        if !NAMES.is_match(word.as_str())
            && !microphone(&word.range())
            && !hosts.contains(&host(word.as_str()))
        {
            continue;
        }
        if agents.contains(&word.as_str().to_lowercase()) {
            continue;
        }
        for run in RUN.find_iter(word.as_str()) {
            let lower = run.as_str().to_lowercase();
            if run.as_str().contains(|c: char| c.is_ascii_digit())
                || lower.chars().count() == 1
                || DEVICE_PARTS.contains(&lower.as_str())
                || (PLAIN_WORDS.contains(&lower.as_str()) && !people.contains(&lower))
                || agents.contains(&lower)
            {
                continue;
            }
            let from = word.start() + run.start();
            let mut at = 0;
            for d in JOINED.find_iter(run.as_str()) {
                if d.start() > at {
                    hits.push((from + at..from + d.start(), "[name]".to_string()));
                }
                at = d.end();
            }
            if run.len() > at {
                hits.push((from + at..from + run.len(), "[name]".to_string()));
            }
        }
    }
    hits
}

/// The other Macs the projects run on as `mac-N`, with whatever domain follows the name.
fn mac_hits(text: &str, known: &Known) -> Vec<Hit> {
    let joined = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric() || "-_".contains(c));
    let mut hits = Vec::new();
    for (i, first) in known.macs.iter().enumerate() {
        let re = sized(&format!(r"(?i){}(?:\.[\w-]+)*", regex::escape(first)));
        for m in re.find_iter(text) {
            let before = text[..m.start()].chars().next_back();
            if !joined(before) && before != Some('.') && !joined(text[m.end()..].chars().next()) {
                hits.push((m.range(), format!("mac-{}", i + 1)));
            }
        }
    }
    hits
}

/// The people this Mac knows, as `[name]`. A full name is hidden however it is written: in any
/// capitals, its words joined or split, first or last name first. One word of it (`May`, `Will`,
/// a surname) is hidden only where it starts with a capital, follows an `@` or has
/// something (`Danas Beats`), so the words it also is stay readable, however it was recorded; only
/// a full name's first word, recorded in lower case, is hidden in lower case. An agent's name stays.
fn name_hits(text: &str, known: &Known) -> Vec<Hit> {
    let agent = |n: &str| {
        let n = n.to_lowercase();
        known.agents.iter().any(|a| a.trim().to_lowercase() == n)
    };
    let pattern = |words: &[&str]| {
        // An account name drops an apostrophe (`oneil`).
        let words: Vec<String> = words
            .iter()
            // `İ` in lower case is an `i` and a dot of its own.
            .map(|w| {
                regex::escape(w)
                    .replace('\'', "'?")
                    .replace("i\u{307}", "(?:i\u{307}|İ)")
            })
            .collect();
        sized(&format!("(?i){}", words.join(BETWEEN)))
    };
    let mut hits: Vec<Range<usize>> = Vec::new();
    let mut one: HashMap<String, bool> = HashMap::new();
    let mut forms: HashSet<Vec<String>> = HashSet::new();
    for name in &known.people {
        let name = plain(name.trim());
        let recorded_lower = name.starts_with(char::is_lowercase);
        // Accounts and branches have plain letters (`pawel` for Paweł).
        for name in [bare(&name), latin(&name), spelled_out(&name), name] {
            let words: Vec<&str> = name
                .split(|c: char| c.is_whitespace() || c == '-')
                .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()))
                .filter(|w| !w.is_empty())
                .collect();
            // `Mary-Jane` alone is a name in full too.
            for part in name.split_whitespace().filter(|p| !agent(p)) {
                let part: Vec<String> = part
                    .split('-')
                    .map(|w| {
                        w.trim_matches(|c: char| !c.is_alphanumeric())
                            .to_lowercase()
                    })
                    .filter(|w| !w.is_empty())
                    .collect();
                if part.len() > 1 {
                    forms.insert(part);
                }
            }
            let Some(first) = words.first() else {
                continue;
            };
            if words.len() > 1 && !agent(&name) {
                // With its last word, and each other but an initial (`mark a` is ordinary words).
                let last = words.len() - 1;
                let pairs = words
                    .iter()
                    .enumerate()
                    .skip(1)
                    .filter(|(i, w)| *i == last || w.chars().count() >= 3 || runs_on(w));
                let pairs = pairs.flat_map(|(_, w)| [vec![*first, *w], vec![*w, *first]]);
                for form in pairs.chain([words.clone()]) {
                    forms.insert(form.iter().map(|w| w.to_lowercase()).collect());
                }
            }
            let lower = words.len() > 1 && recorded_lower;
            // The first name up to its first mark, as an @mention has it, and without ł and ø.
            let handle = crate::mention::handles(&name).pop().unwrap_or_default();
            let firsts = [first.to_string(), handle].into_iter().map(|w| (w, lower));
            let rest = words[1..]
                .iter()
                .filter(|w| w.chars().count() >= 3 || runs_on(w))
                .map(|w| (w.to_string(), false));
            for (w, lower) in firsts.chain(rest) {
                if !agent(&w) && !w.contains('-') && !w.is_empty() {
                    *one.entry(w.to_lowercase()).or_default() |= lower;
                }
            }
        }
    }
    for form in &forms {
        let words: Vec<&str> = form.iter().map(String::as_str).collect();
        let re = pattern(&words);
        hits.extend(owners(&re, text));
        hits.extend(alone(&re, text, runs_on(&words.concat())));
    }
    for (word, lower) in &one {
        let re = pattern(&[word]);
        hits.extend(alone(&re, text, runs_on(word)).filter(|r| {
            *lower
                || !text[r.clone()].starts_with(char::is_lowercase)
                || text[..r.start].ends_with('@')
        }));
        hits.extend(owners(&re, text));
    }
    hits.into_iter()
        .map(|r| (r, "[name]".to_string()))
        .collect()
}

/// `text` with every hit shown as its label, a later hit over an earlier one. What a later hit
/// leaves of an earlier one is still hidden, under its own label; the space around it and the
/// line breaks inside it stay.
fn replaced(text: &str, hits: &[Hit]) -> String {
    let mut owner: Vec<Option<&str>> = vec![None; text.len()];
    for (r, label) in hits {
        owner[r.clone()].fill(Some(label));
    }
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    while at < text.len() {
        let len = owner[at..].iter().take_while(|o| **o == owner[at]).count();
        let part = &text[at..at + len];
        match owner[at] {
            None => out.push_str(part),
            Some(label) => {
                let lines: Vec<String> = part
                    .split('\n')
                    .map(|l| {
                        let inner = l.trim();
                        if inner.is_empty() {
                            return l.to_string();
                        }
                        let start = l.len() - l.trim_start().len();
                        format!("{}{label}{}", &l[..start], &l[start + inner.len()..])
                    })
                    .collect();
                out.push_str(&lines.join("\n"));
            }
        }
        at += len;
    }
    out
}

/// The log lines cleaned: chat and quoted phrases hidden, projects numbered, and member ids,
/// names and everything `Level::Full` hides removed, then each line cut. `chat` gives the records
/// to compare with. Every redactor reads the log as it was written and says which parts to hide;
/// they are all replaced at once, so none can take away what another looks for.
pub fn clean(
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    chat: &mut dyn FnMut(&mut ChatMatch),
) -> String {
    static MEMBER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?:^|[^A-Za-z0-9])((?:user|org|sess|client)_[A-Za-z0-9]{8,})").unwrap()
    });
    static COLOUR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|[()*+][0-9A-Za-z])").unwrap());
    let text = plain(&lines.join("\n"));
    let mut text = COLOUR.replace_all(&text, "").into_owned();
    if let Some(home) = home.filter(|h| h.len() > 1) {
        text = text.replace(home, "~");
    }
    let mut matcher = ChatMatch::new(&text);
    chat(&mut matcher);
    let chat = matcher.spans(&text);
    let mut views = vec![View::new(&text)];
    while let Some(next) = views.last().and_then(View::unescaped) {
        views.push(next);
        if views.len() > ESCAPES {
            break;
        }
    }
    views.extend(views.last().map(View::plain_quotes));
    let quotes = views.last().map_or(Vec::new(), |v| quoted(v, &chat));
    let (secrets, others) = redactions(&text, &views);
    // The report redactor's own mark, in a line redacted before it was logged.
    let marks = text
        .match_indices("«redacted»")
        .map(|(i, m)| (i..i + m.len(), "[hidden]".to_string()));
    // An account on another Mac (`dwhitfield@mac-mini`; a package's version isn't one), and this
    // Mac's own.
    static ACCOUNT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"([\p{L}\p{N}._%+-]+)@(?:[A-Za-uw-z_-]|v[A-Za-z_-]|v?\d+[A-Za-z_-]|\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9A-Fa-f]{0,4}:[0-9A-Fa-f:]+)").unwrap()
    });
    let own = home.and_then(folder_name).filter(|n| n.len() >= 3);
    let own = own.map(|n| Regex::new(&format!("(?i){}", regex::escape(&n))).expect("escaped"));
    let accounts: Vec<Hit> = ACCOUNT
        .captures_iter(&text)
        .filter_map(|c| c.get(1).map(|m| m.range()))
        .chain(own.iter().flat_map(|re| alone(re, &text, false)))
        .map(|r| (r, "[user]".to_string()))
        .collect();
    let members = MEMBER
        .captures_iter(&text)
        .filter_map(|c| c.get(1))
        .map(|m| (m.range(), "[member]".to_string()));
    let hits: Vec<Hit> = accounts
        .into_iter()
        .chain(device_hits(&text, known))
        .chain(project_hits(&text, known))
        .chain(name_hits(&text, known))
        .chain(mac_hits(&text, known))
        .chain(marks)
        .chain(secrets)
        .chain(others)
        .chain(members)
        .chain(chat.iter().map(|r| (r.clone(), "[chat]".to_string())))
        .chain(quotes)
        .collect();
    replaced(&text, &hits)
        .lines()
        .map(|l| match l.char_indices().nth(LINE_CHARS) {
            Some((at, _)) => format!("{}…", &l[..at]),
            None => l.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n")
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
         projects are shown as project-1, project-2 and so on, and the Macs they run on as mac-1, mac-2.\n\n",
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
            "yoke: project-2: swarm reopened; project-1: ok",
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
            people: tidy(vec![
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
            "yoke: cfg {\"[quoted]\": [hidden]\nyoke: error \"[quoted]\": [hidden]\nyoke: opts \"[quoted]\": [hidden]"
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
            people: tidy(vec!["Will May".into(), "Ångström".into()]),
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
            "yoke: at [hidden] and `[hidden]`"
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
        assert!(out.contains("the Macs they run on as mac-1"), "{out}");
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
            // The same again on the next line.
            format!("yoke: tried {pw}; password: {pw}\nyoke: tried {pw}; password: {pw}"),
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

    /// Lines a log could hold, each with a word that must not reach the copy.
    fn none_left(known: &Known, lines: &[(String, &str)]) {
        for (line, gone) in lines {
            let out = cleaned(line, known);
            let out = out.to_lowercase();
            assert!(!out.contains(&gone.to_lowercase()), "{gone} in {out}");
        }
    }

    #[test]
    fn a_full_name_is_hidden_however_its_words_are_joined() {
        let known = from_records(
            "Odum",
            "/tmp/x9",
            &["Dana Whitfield", "Rafe Odum", "Zoë O'Neil"],
        );
        assert_eq!(cleaned("yoke: zoe.oneil left", &known), "yoke: [name] left");
        let lines = [
            "dana.whitfield@macmini: denied",
            "dana  whitfield",
            r"dana\ whitfield",
            "dana%20whitfield",
            "whitfield, dana",
            "danawhitfield",
            "DanaWhitfield2",
            "user_dana_whitfield",
        ]
        .map(|l| (format!("yoke: {l} failed"), "whitfield"));
        none_left(&known, &lines);
        assert_eq!(
            cleaned(
                "yoke: rafe odum left; rafe-odum; danas-macbook-pro.local",
                &known
            ),
            "yoke: [name] left; [name]; [name]-macbook-pro.local"
        );
    }

    #[test]
    fn a_name_in_a_script_without_spaces_is_hidden_as_it_is_written() {
        let known = from_records("Moonbase", "/tmp/x9", &["山田 太郎", "王小明", "김 철수"]);
        assert_eq!(
            cleaned(
                "yoke: 山田太郎 joined; 山田さんが参加; 王小明离开了; 김철수가 left",
                &known
            ),
            "yoke: [name] joined; [name]さんが参加; [name]离开了; [name]가 left"
        );
    }

    #[test]
    fn a_secret_is_hidden_at_any_depth_of_escaping_and_whatever_it_starts_or_ends_with() {
        let pw = ["hunter", "2xq"].concat();
        let run: String = "aB3".repeat(14).chars().take(40).collect();
        let lines = [
            (
                format!(r#"yoke: body={{\\\"password\\\":\\\"{pw}\\\"}} sent"#),
                pw.as_str(),
            ),
            (
                format!(r#"yoke: said "{{\"body\":\"{{\\\"password\\\":\\\"{pw}\\\"}}\"}}""#),
                pw.as_str(),
            ),
            (
                format!(r#"yoke: body={{\\\"password\\\":\\\"a\\\\\\\"{pw}\\\"}}"#),
                pw.as_str(),
            ),
            (
                format!(r#"yoke: cfg {{"label": "two words", "password": $Winter77!{run}}}"#),
                "winter77",
            ),
            (
                "yoke: token abcdefgh1!Rest99word sent".to_string(),
                "rest99",
            ),
            (
                r"yoke: tried correcthorse\nthen; password: correcthorse".to_string(),
                "correcthorse",
            ),
            (
                format!("yoke: tried ab12/{pw}\\nthen; password: ab12/{pw}"),
                pw.as_str(),
            ),
            (format!("yoke: ran op --db-password {pw} --ok"), pw.as_str()),
            (
                format!("yoke: ran op --db-password \"{pw}\" --ok"),
                pw.as_str(),
            ),
            (
                format!("yoke: ran op --db-password '{pw}' --ok"),
                pw.as_str(),
            ),
            (
                r#"yoke: ran op --db-password "hunter&2xq9z" --ok"#.to_string(),
                "2xq9z",
            ),
            (
                r#"yoke: ran op --db-password "hunter'2xq9z" --ok"#.to_string(),
                "2xq9z",
            ),
            (
                r#"yoke: ran op --db-password "ab\"hunter2xq" --ok"#.to_string(),
                "hunter2",
            ),
            (
                format!(r#"yoke: relay body={{"db":"postgres:\/\/u:{pw}@db\/x"}}"#),
                pw.as_str(),
            ),
            (format!("yoke: op said password:\n  {pw}"), pw.as_str()),
            ("yoke: op said password:\n  hunter&2xq9z".to_string(), "2xq9z"),
            (format!("yoke: op said pwd:\n  {pw}"), pw.as_str()),
            (
                "yoke: credentials:\n  password:\n    correct horse battery".to_string(),
                "battery",
            ),
            ("yoke: op said password:\n  correct horse battery".to_string(), "battery"),
            (format!("yoke: \u{1b}[31mpassword\u{1b}[m\u{1b}[K: {pw}"), pw.as_str()),
            (
                format!("yoke: \u{1b}[31mpassword\u{1b}[0m: {pw}"),
                pw.as_str(),
            ),
            (
                format!("yoke: tried {pw}; redis://:{pw}@cache:6379/0 refused"),
                pw.as_str(),
            ),
            // Another copy of it on the line, without its name.
            (
                "yoke: tried swordf; postgres://u:swordf@db/x failed".to_string(),
                "swordf",
            ),
            (
                r#"yoke: tried correct horse battery; ran op --db-password "correct horse battery" --ok"#
                    .to_string(),
                "horse",
            ),
            (
                r#"yoke: tried hunter'2xq9z; ran op --db-password "hunter'2xq9z" --ok"#.to_string(),
                "2xq9z",
            ),
            (
                "yoke: tried hunter&2xq9z; password: hunter&2xq9z rejected".to_string(),
                "2xq9z",
            ),
            (
                r#"yoke: tried hunter&2xq9z; ran op --db-password "hunter&2xq9z" --ok"#.to_string(),
                "2xq9z",
            ),
            (
                "yoke: tried P@ssword; password: P@ssword".to_string(),
                "ssword;",
            ),
            (
                "yoke: tried swordf@xyz; password: swordf@xyz".to_string(),
                "swordf",
            ),
            (
                "yoke: tried abcdefgh1!Rest99word; token abcdefgh1!Rest99word".to_string(),
                "rest99",
            ),
            ("yoke: tried swordf; password: swordf".to_string(), "swordf"),
            (
                format!("yoke: retry {pw} after cookie: sid={pw}"),
                pw.as_str(),
            ),
            (
                format!("yoke: tried {pw}; postgres://u:{pw}@db/x failed"),
                pw.as_str(),
            ),
            (format!("yoke: body password%3D{pw}&a"), pw.as_str()),
            (format!("yoke: body <password>{pw}</password>"), pw.as_str()),
        ];
        none_left(&Known::default(), &lines);
        assert_eq!(
            cleaned("yoke: unlocked; auth: locked", &Known::default()),
            "yoke: unlocked; auth: [hidden]"
        );
        assert_eq!(
            cleaned(
                r"yoke: GET https:\/\/acme.example.com\/dana ok",
                &Known::default()
            ),
            "yoke: GET [link] ok"
        );
        // The digits of a link aren't a secret to look for again.
        assert_eq!(
            cleaned(
                "yoke: task-2468 started; GET https://api.example.com/pull?n=2468 failed",
                &Known::default()
            ),
            "yoke: task-2468 started; GET [link] failed"
        );
    }

    #[test]
    fn no_part_of_a_projects_name_is_left_where_another_redactor_takes_the_rest() {
        for (name, line, want) in [
            (
                "55 Oak Street Remodel",
                "for 55 Oak Street Remodel: late",
                "for [address] project-1: late",
            ),
            (
                "Token Exchange",
                "Token Exchange: reopened",
                "project-1 [hidden]: reopened",
            ),
            (
                "Harbor Lights",
                "Harbor Lights: GET https://a.example.com/x?name=Lights failed",
                "project-1: GET [link] failed",
            ),
            (
                "Dana's Site & Shop",
                "~/dana-s-site-shop/a",
                "~/project-1/a",
            ),
            ("Zoë's Shop", "~/zoe-s-shop/a", "~/project-1/a"),
            ("Проект Test", "latest test ok", "latest project-1 ok"),
            ("Globex Café 東京", "Globex_Cafe ok", "project-1 ok"),
            (
                "Globex Merger 東京",
                "Globex_Merger ok; globex-merger ok",
                "project-1 ok; project-1 ok",
            ),
            (
                "Müller Umbau",
                "@m-ller-umbau ok; muller-umbau ok",
                "@project-1 ok; project-1 ok",
            ),
            ("Αθήνα", "ΑΘΗΝΑ ok", "project-1 ok"),
            (
                "Café Olé",
                "Cafe Ole ok; Café Olé ok",
                "project-1 ok; project-1 ok",
            ),
        ] {
            let known = from_records(name, "/tmp/x9", &[]);
            assert_eq!(
                cleaned(&format!("yoke: {line}"), &known),
                format!("yoke: {want}")
            );
        }
    }

    #[test]
    fn a_project_named_in_another_script_doesnt_take_every_digit() {
        let line = "2026-12-21 10:02:11 yoke: AI v2 ok; Проект 1 ok; 日本 AI ok";
        let known = from_records("Проект 1", "/tmp/x9", &[]);
        assert_eq!(cleaned(line, &known), line.replace("Проект 1", "project-1"));
        let known = from_records("日本 AI", "/tmp/x9", &[]);
        assert_eq!(cleaned(line, &known), line.replace("日本 AI", "project-1"));
        // The handle Yoke makes of it (`for-t`) isn't part of other words.
        let known = from_records("Forêt", "/tmp/x9", &[]);
        assert_eq!(
            cleaned("yoke: waiting for the lock of @for-t in Forêt", &known),
            "yoke: waiting for the lock of @project-1 in project-1"
        );
        // Named with a digit alone, it isn't part of a longer number.
        let known = from_records("1", "/tmp/x9", &[]);
        assert_eq!(
            cleaned("yoke: 10:21:11 in 1", &known),
            "yoke: 10:21:11 in project-1"
        );
    }

    #[test]
    fn a_renamed_and_a_removed_project_are_hidden_under_their_old_names() {
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().to_path_buf());
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            name: String::new(),
        };
        let a = store
            .add_project("Globex Merger", "/tmp/gm", kitchen.clone())
            .unwrap();
        let b = store
            .add_project("Falcon Heavyside", "/tmp/secret-falcon", kitchen)
            .unwrap();
        store.rename_project(&a.id, "Quiet", None).unwrap();
        store.remove_project(&b.id).unwrap();
        let projects = store.load_projects().unwrap().unwrap();
        let known = gather(d.path(), &projects, &|_| Vec::new(), None)
            .unwrap()
            .with_retired(store.retired_projects());
        assert_eq!(
            cleaned(
                "yoke: Globex Merger timed out; Falcon Heavyside in ~/secret-falcon; Quiet",
                &known
            ),
            "yoke: project-2 timed out; project-3 in ~/project-3; project-1"
        );
    }

    #[test]
    fn an_ordinary_log_stays_readable() {
        let known = from_records(
            "Moonbase",
            "/tmp/moonbase",
            &["Dana Whitfield", "Will Carter"],
        );
        for line in [
            "2026-12-21 10:02:14 -0800 yoke: kitchen status for otter: ok (exit 0)",
            "yoke: task-7k2.5 in_progress; model claude-opus-5-6; v0.1.30",
            "yoke: message to AP was unconfirmed: connection reset by peer (os error 54)",
            "yoke: git: fatal: not a git repository; bd: no issue found",
            "yoke: reading ~/Library/Application Support/x.json failed: No such file",
            "yoke: wrote `config.json`; it will retry and may fail",
        ] {
            assert_eq!(cleaned(line, &known), line);
        }
    }

    #[test]
    fn any_kind_of_space_in_a_line_or_a_record_is_read() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(
            d.path().join("t.jsonl"),
            "{\"text\":\"meet me at 10:02\u{202F}AM by\u{A0}the old dock\"}\n{\"text\":\"明日\u{3000}会議\"}",
        )
        .unwrap();
        let lines = [
            "yoke: said\u{A0}hello",
            "yoke: kitchen said by the old dock\u{202F}AM; at 10:02 AM by the\u{3000}old",
        ]
        .map(String::from);
        let out = copy_text("1", "mac", &lines, &Known::default(), None, d.path()).unwrap();
        assert!(
            out.ends_with(
                "yoke: said\u{A0}hello\nyoke: kitchen said by the old dock\u{202F}AM; [chat]"
            ),
            "{out}"
        );
    }

    #[test]
    fn a_picture_in_a_record_doesnt_hold_up_the_copy() {
        let picture = format!(
            "Done, see: ![shot](data:image/png;base64,{})",
            "aB3/".repeat(64 * 1024)
        );
        let unbroken = format!("so {}", "会".repeat(20_000));
        let from = std::time::Instant::now();
        let mut m = ChatMatch::new("yoke: ok");
        m.message(&picture);
        m.message(&unbroken);
        // Reading back over the picture for each of its words took a minute.
        assert!(from.elapsed().as_secs() < 15, "{:?}", from.elapsed());
    }

    #[test]
    fn a_name_is_hidden_in_the_plain_letters_an_account_or_a_branch_has() {
        let known = from_records(
            "Moonbase",
            "/tmp/x9",
            &["Paweł Małecki", "María José García López"],
        );
        assert_eq!(
            cleaned(
                "yoke: @pawel-malecki; branch pawel-malecki/fix; author Pawel Malecki; Malecki; maria-garcia; danas-mini",
                &known
            ),
            "yoke: @[name]; branch [name]/fix; author [name]; [name]; [name]; [name]-mini"
        );
        let known = from_records("Moonbase", "/tmp/x9", &["Dana Whitfield"]);
        assert_eq!(
            cleaned(
                "yoke: Danas-Mini and danas-mbp; \u{1b}[1mDana\u{1b}[0m left",
                &known
            ),
            "yoke: [name]-Mini and [name]-mbp; [name] left"
        );
        assert_eq!(
            cleaned(
                "yoke: danas-macbookpro, Danas-MacBookAir, danas-macmini; \u{1b}(BDana",
                &known
            ),
            "yoke: [name]-macbookpro, [name]-MacBookAir, [name]-macmini; [name]"
        );
        let known = from_records("Moonbase", "/tmp/x9", &["Zoe Park"]);
        assert_eq!(
            cleaned("yoke: zoes-macbook-pro.local", &known),
            "yoke: [name]-macbook-pro.local"
        );
        let known = from_records("Moonbase", "/tmp/x9", &["Cecil Day-Lewis"]);
        assert_eq!(cleaned("yoke: day-lewis left", &known), "yoke: [name] left");
    }

    #[test]
    fn an_initial_or_a_longer_word_doesnt_make_ordinary_words_a_name() {
        let known = from_records("Moonbase", "/tmp/x9", &["Mark A. Jones", "Grant Lowe"]);
        let line = "yoke: mark a task done; grants minimum access";
        assert_eq!(cleaned(line, &known), line);
        let known = from_records(
            "Moonbase",
            "/tmp/x9",
            &["Nguyen Thi Ha", "John Doe", "Ha Nguyen", "O. Khan"],
        );
        let line = "yoke: This Mac's node didn't answer; Has it? Does it? OS 15";
        assert_eq!(cleaned(line, &known), line);
    }

    #[test]
    fn an_account_on_another_mac_and_this_macs_own_are_hidden() {
        let lines = [
            "stop: reopened kitchen moonbase on dwhitfield@mac-mini",
            "yoke: dwhitfield@100.64.0.3: denied; pat@[fd7a:115c::1]",
            "yoke: dwhitfield@3090-box, dwhitfield@16-inch-mbp and dwhitfield@v2box",
            "yoke: dwhit is denied; actions/checkout@v4 and vite@5.1 ok; asked @otter",
        ]
        .map(String::from);
        assert_eq!(
            clean(&lines, &Known::default(), Some("/Users/dwhit"), &mut |_| {}),
            "stop: reopened kitchen moonbase on [user]@mac-mini\nyoke: [user]@[ip]: denied; [user]@[[ip]]\nyoke: [user]@3090-box, [user]@16-inch-mbp and [user]@v2box\nyoke: [user] is denied; actions/checkout@v4 and vite@5.1 ok; asked @otter"
        );
    }

    #[test]
    fn a_microphone_named_after_its_owner_doesnt_show_the_name() {
        let known = from_records(
            "Moonbase",
            "/tmp/x9",
            &["Dana Whitfield", "İrem Yıldız", "Zoe Park", "Ben Carter"],
        );
        assert_eq!(
            cleaned("yoke: İREM left; Danas Beats is on", &known),
            "yoke: [name] left; [name] Beats is on"
        );
        for (device, want) in [
            ("DanaのAirPods Pro", "[name]AirPods Pro"),
            ("Dana的AirPods Pro", "[name]AirPods Pro"),
            ("Dana의 AirPods Pro", "[name] AirPods Pro"),
            ("Dana Whitfield的AirPods", "[name]AirPods"),
            ("Danas AirPods Pro", "[name] AirPods Pro"),
            ("dana\u{2019}s AirPods", "[name]'s AirPods"),
            // Nobody on record, any order, any brand.
            ("Dan\u{2019}s AirPods Pro", "[name]'s AirPods Pro"),
            ("AirPods de Dani", "AirPods de [name]"),
            ("dana's Beats Studio Buds", "[name]'s Beats Studio Buds"),
            ("danas Headphones", "[name] Headphones"),
            ("iPhone de dana Microphone", "iPhone de [name] Microphone"),
            ("MacBook Pro Microphone", "MacBook Pro Microphone"),
            ("Danas Beats Studio Pro", "[name] Beats Studio Pro"),
            ("Zoes AirPods Pro", "[name] AirPods Pro"),
            ("Bens Beats Studio Pro", "[name] Beats Studio Pro"),
            ("danas\u{A0}airpods", "[name]\u{A0}airpods"),
            (
                "İrem\u{2019}s AirPods; İREM; Irem",
                "[name]'s AirPods; [name]; [name]",
            ),
        ] {
            let line = format!("yoke voice: listening on {device}");
            assert_eq!(
                cleaned(&line, &known),
                format!("yoke voice: listening on {want}")
            );
        }
    }

    #[test]
    fn an_odd_letter_or_a_huge_name_doesnt_stop_the_copy() {
        let known = from_records("Moonbase", "/tmp/x9", &["Dana Whitfield"]);
        cleaned("yoke: Dana\u{17F}-macbook", &known);
        let huge = "Harbor".repeat(2_000);
        let known = Known {
            projects: vec![huge.clone()],
            ..Known::default()
        };
        assert_eq!(
            cleaned(&format!("yoke: {huge} ok"), &known),
            "yoke: project-1 ok"
        );
    }

    #[test]
    fn a_macs_network_name_doesnt_show_whose_it_is() {
        let known = from_records(
            "Moonbase",
            "/tmp/x9",
            &[
                "Dana Whitfield",
                "Emma Laurent",
                "Aydın Yıldız",
                "Işıl Kaya",
                "Jürgen Weiß",
                "Søren Kjær",
            ],
        );
        for (host, want) in [
            ("DananoMacBook-Pro.local", "[name]MacBook-Pro.local"),
            ("Danaui-MacBookPro.local", "[name]-MacBookPro.local"),
            ("DanadeMacBook-Pro.local", "[name]MacBook-Pro.local"),
            (
                "danaui-macbookpro.tail1a2b.ts.net",
                "[name]-macbookpro.tail1a2b.ts.net",
            ),
            ("DanaWhitfielddeMac-mini.local", "[name]Mac-mini.local"),
            ("dana-whitfields-macbook-pro", "[name]-[name]-macbook-pro"),
            ("DanasMBP.local", "[name]MBP.local"),
            (
                "macbook-pro-de-dana.tail1a2b.ts.net",
                "macbook-pro-de-[name].tail1a2b.ts.net",
            ),
            (
                "macbook-pro-van-dana.ts.net",
                "macbook-pro-van-[name].ts.net",
            ),
            ("imac-de-jurgen", "imac-de-[name]"),
            ("macbook-pro-dana", "macbook-pro-[name]"),
            ("MacBook-Pro-dEmma.local", "MacBook-Pro-[name].local"),
            ("macbook-pro-demma.ts.net", "macbook-pro-[name].ts.net"),
            ("dana-work-mbp", "[name]-work-mbp"),
            ("danas-14-macbook-pro", "[name]-14-macbook-pro"),
            ("dana-laptop", "[name]-laptop"),
            ("macmini-de-dana", "macmini-de-[name]"),
            ("jweiss-mbp", "[name]-mbp"),
            ("JWeiss-MBP.local", "[name]-MBP.local"),
            ("wkjaers-macbook-pro.ts.net", "[name]-macbook-pro.ts.net"),
            ("mjkaya-mba", "[name]-mba"),
            ("weissj-mbp", "[name]-mbp"),
            ("dana-work-macmini", "[name]-work-macmini"),
            // Joined to a short device word, and network names with none.
            ("danasmac.local", "[name].local"),
            ("DanasMac-2", "[name]Mac-2"),
            ("danamini", "[name]mini"),
            ("DanasMBA", "[name]MBA"),
            ("dana-studio", "[name]-studio"),
            ("dana-server.local", "[name]-[name].local"),
            (
                "dana-server.tail1a2b.ts.net",
                "[name]-[name].tail1a2b.ts.net",
            ),
            // Nobody on record, and every other way to write an owner.
            ("tvandyke-mbp.local", "[name]-mbp.local"),
            ("TVanDyke-MacBook-Pro.local", "[name]-MacBook-Pro.local"),
            ("jvdberg-mbp", "[name]-mbp"),
            ("bogdana-macbook", "[name]-macbook"),
            ("macbookdana", "macbook[name]"),
            ("jsmithmbp.local", "[name].local"),
            ("LisMBP", "[name]MBP"),
            ("zos-macbook-pro", "[name]-macbook-pro"),
            ("imac-de-dana-whitfields", "imac-de-[name]-[name]"),
            ("dana whitfields airpods", "[name] airpods"),
            ("Aydin-MacBook-Prosu.local", "[name]-MacBook-[name].local"),
            ("Isils-MacBook-Pro.local", "[name]-MacBook-Pro.local"),
            ("AYDIN", "[name]"),
            ("Juergen and Jurgen Weiss", "[name] and [name]"),
            ("Soren Kjaer", "[name]"),
        ] {
            let line = format!("stop: reopened kitchen k on {host}");
            assert_eq!(
                cleaned(&line, &known),
                format!("stop: reopened kitchen k on {want}")
            );
        }
        let line = "yoke: danger: this machine and that airflow macro may act; dana on this mac";
        assert_eq!(cleaned(line, &known), line);
        let known = from_records(
            "Moonbase",
            "/tmp/x9",
            &["P. Khan", "Ge Wang", "Ma Jun", "Li Wei"],
        );
        let line = "yoke: pair this Mac again; gemini on mac-mini.local";
        assert_eq!(cleaned(line, &known), line);
        assert_eq!(
            cleaned("yoke: li-mbp and macbook-pro-de-li", &known),
            "yoke: [name]-mbp and macbook-pro-de-[name]"
        );
        let known3 = from_records(
            "Moonbase",
            "/tmp/x9",
            &[
                "Min Seo", "Loc Tran", "Cal Reed", "Udi Bar", "Hon Lee", "Emi Ito",
            ],
        );
        let line = "yoke: gpt-5-mini on mac-mini.local, mac-studio, iphone-15 and gemini-mac";
        assert_eq!(cleaned(line, &known3), line);
        assert_eq!(
            cleaned("yoke: LinoMacBook-Pro", &known),
            "yoke: [name]MacBook-Pro"
        );
    }

    #[test]
    fn a_projects_mac_is_numbered_wherever_the_log_names_it() {
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().to_path_buf());
        for (name, host) in [
            ("One", "local"),
            ("Two", "dana-server"),
            ("Three", "pat@studio.tail1a2b.ts.net"),
            ("Four", "Dana-Server"),
        ] {
            let kitchen = crate::store::KitchenRef {
                host: host.into(),
                name: String::new(),
            };
            store.add_project(name, "/tmp/x9", kitchen).unwrap();
        }
        let projects = store.load_projects().unwrap().unwrap();
        let known = gather(d.path(), &projects, &|_| Vec::new(), None).unwrap();
        assert_eq!(
            cleaned(
                "stop: k on dana-server; ssh: connect to host DANA-SERVER.local port 22; pat@studio.tail1a2b.ts.net; studio: down; local dana-server2 studios",
                &known
            ),
            "stop: k on mac-1; ssh: connect to host mac-1 port 22; [email]; mac-2: down; local dana-server2 studios"
        );
    }

    #[test]
    fn a_plain_word_that_is_someones_name_isnt_plain() {
        let mut known = from_records("Moonbase", "/tmp/x9", &["Max Weber", "Claude Van Pro"]);
        assert_eq!(
            cleaned(
                "yoke: max-mbp.local; macbook-pro-de-max; claude-mac-mini",
                &known
            ),
            "yoke: [name]-mbp.local; macbook-pro-de-[name]; [name]-mac-mini"
        );
        known.agents = vec!["otter".into(), "mini-moss".into()];
        let line = "yoke: o4-mini and otter-mac-mini and mini-moss ok; bogmaxs airpods";
        assert_eq!(cleaned(line, &known), line);
    }

    #[test]
    fn the_macs_of_a_removed_project_and_of_one_name_are_numbered_too() {
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().to_path_buf());
        let mut gone = String::new();
        for (name, host) in [
            ("One", "studio"),
            ("Two", "studio.tail1a2b.ts.net"),
            ("Three", "pat@dana-server"),
        ] {
            let kitchen = crate::store::KitchenRef {
                host: host.into(),
                name: String::new(),
            };
            gone = store.add_project(name, "/tmp/x9", kitchen).unwrap().id;
        }
        store.remove_project(&gone).unwrap();
        let projects = store.load_projects().unwrap().unwrap();
        let known = gather(d.path(), &projects, &|_| Vec::new(), None)
            .unwrap()
            .with_retired(store.retired_projects());
        assert_eq!(
            cleaned(
                "yoke: k on studio; k on dana-server; my-studio, a.studio",
                &known
            ),
            "yoke: k on mac-1; k on mac-2; my-studio, a.studio"
        );
    }

    #[test]
    fn the_host_an_ssh_error_names_is_hidden_and_ordinary_files_arent() {
        let known = Known::default();
        assert_eq!(
            cleaned(
                "yoke: ssh: connect to host danaserver port 22: refused; ssh: Could not resolve hostname pats: unknown",
                &known
            ),
            "yoke: ssh: connect to host [name] port 22: refused; ssh: Could not resolve hostname [name]: unknown"
        );
        assert_eq!(
            cleaned(
                "yoke: can't reach danaserver: gone; at Dana-Server.local.:22",
                &known
            ),
            "yoke: can't reach [name]: gone; at [name]-[name].local.:22"
        );
        assert_eq!(
            cleaned(
                "yoke: Timeout, server danabox not responding; Connection to danabox closed; pat@danabox: Permission denied; check failed on DanaBox: no",
                &known
            ),
            "yoke: Timeout, server [name] not responding; Connection to [name] closed; [user]@[name]: Permission denied; check failed on [name]: no"
        );
        assert_eq!(
            cleaned(
                "yoke: can't reach pat@danaserver: this Mac knows as DanaServer. Run `ssh danaserver`\nyoke: next on danaserver; danaserver2",
                &known
            ),
            "yoke: can't reach [user]@[name]: this Mac knows as [name]. Run \"[quoted]\"\nyoke: next on [name]; danaserver2"
        );
        assert_eq!(
            cleaned("yoke voice: listening on Jabra Link\nyoke: link ok", &known),
            "yoke voice: listening on [name] [name]\nyoke: link ok"
        );
        assert_eq!(
            cleaned(
                "yoke: ssh: pat@danaserver: Permission denied (publickey)",
                &known
            ),
            "yoke: ssh: [user]@[name]: Permission denied (publickey)"
        );
        assert_eq!(
            cleaned(
                "yoke: can't reach danaserver\nyoke: git@github.com: Permission denied; GitHub ok",
                &known
            ),
            "yoke: can't reach [name]\nyoke: [email]: Permission denied; GitHub ok"
        );
        let line = "yoke: Yoke can't reach its server.\nyoke: its turn; root ok";
        assert_eq!(cleaned(line, &known), line);
        assert_eq!(
            cleaned(
                "yoke: can't reach root@danaserver: no; connect to host localhost port 1\nyoke: root on danaserver.example.com, localhost",
                &known
            ),
            "yoke: can't reach [user]@[name]: no; connect to host localhost port 1\nyoke: root on [name].[name].com, localhost"
        );
        let line = "yoke: Host key verification failed; host is up; yoke-mac-arm64.dmg; .env.local; repair the pair; chair";
        assert_eq!(cleaned(line, &known), line);
    }
}
