//! Hides what a share link's audience must not see, on the host, before the
//! text is sealed. A hidden span becomes a placeholder that carries its kind
//! and a coarsened length, never one of its characters: `U+E000`, the kind's
//! letter, the length in decimal, `U+E001`.
//!
//! Detection is regular expressions and small checks, no model. It errs toward
//! hiding: a harmless word blurred costs a reader a word, a leaked key can't be
//! taken back. Detectors run on a copy without Unicode format characters, so a
//! key split by a zero-width space is still one word, and on others where each
//! kind of unseen character (format, control, or another such as a private-use
//! one) is left out or ends a word, whole and in the stretches between them; each
//! span is mapped back to the original and covers every character between its ends.
//! Known limit: on a line with more than `GAPS_READ` gaps, a key that has a format
//! character both inside it and right beside it, or one of the last kind in both
//! places, can still show.

use crate::secrets;
use regex::{Captures, Regex, RegexBuilder};
use std::borrow::Cow;
use std::collections::{HashSet, VecDeque};
use std::net::Ipv6Addr;
use std::ops::Range;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

pub const OPEN: char = '\u{E000}';
pub const CLOSE: char = '\u{E001}';

/// What a span is. The order is the precedence when spans overlap: the merged
/// span takes the earliest kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    Secret,
    Env,
    Link,
    Url,
    Email,
    Phone,
    Address,
    Path,
    Ip,
    Card,
    Person,
    Withheld,
}

impl Kind {
    pub fn letter(self) -> char {
        match self {
            Kind::Secret => 's',
            Kind::Env => 'v',
            Kind::Link => 'k',
            Kind::Url => 'u',
            Kind::Email => 'e',
            Kind::Phone => 'p',
            Kind::Address => 'a',
            Kind::Path => 'h',
            Kind::Ip => 'i',
            Kind::Card => 'c',
            Kind::Person => 'n',
            Kind::Withheld => 'x',
        }
    }
}

/// How much is hidden. `Floor` is what no outside audience ever gets: keys,
/// settings' values, capability links and private URLs. `Full` adds every
/// other kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Level {
    None,
    Floor,
    Full,
}

impl Level {
    pub fn as_str(self) -> &'static str {
        match self {
            Level::None => "none",
            Level::Floor => "floor",
            Level::Full => "full",
        }
    }
}

/// The people the host's Mac knows by name. `names` are hidden at `Full`,
/// by full and first name; `whole` only whole, its words joined by a space, `.`,
/// `_` or `-`, as handles that may be a person's or an agent's (`yoke-old` hides
/// `yoke old`, but neither `yoke` nor `yoke-26fvy`);
/// the host's own name and the agents' names are not.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct People {
    pub host: Option<String>,
    pub names: Vec<String>,
    pub agents: Vec<String>,
    pub whole: Vec<String>,
}

impl People {
    /// The same people, and each name that holds unseen characters also without them, as some join
    /// two parts of one word, and, whole, with a space for them, as some stand between two words.
    /// Not one that is then the host's or an agent's.
    fn seen(&self) -> Cow<'_, People> {
        let unseen = |n: &&String| n.contains(is_invisible);
        if !self.names.iter().chain(&self.whole).any(|n| unseen(&n)) {
            return Cow::Borrowed(self);
        }
        let bare = |n: &String| n.replace(is_invisible, "");
        // A name's own joiners, as Persian has, are part of the word.
        let spaced = |n: &String| {
            n.replace(['\u{200C}', '\u{200D}'], "")
                .replace(is_invisible, " ")
        };
        let shown: Vec<String> = (self.host.iter().chain(&self.agents))
            .flat_map(|n| [bare(n), spaced(n)])
            .collect();
        let more = |names: &[String], written: &dyn Fn(&String) -> String| -> Vec<String> {
            (names.iter().filter(unseen).map(written))
                .filter(|n| !shown.iter().any(|s| same_name(s, n)))
                .collect()
        };
        let mut people = self.clone();
        people.names.extend(more(&self.names, &bare));
        people.whole.extend(more(&self.whole, &bare));
        // No first name is taken from one: `A lex` would hide every `a`.
        people.whole.extend(more(&self.names, &spaced));
        Cow::Owned(people)
    }

    /// Whether `name`, or the @mention of it, is one of the agents.
    pub fn is_agent(&self, name: &str) -> bool {
        self.agents.iter().any(|a| same_name(a, name))
    }

    /// Whether `name`, or the @mention of it, is the host.
    pub fn is_host(&self, name: &str) -> bool {
        self.host.as_deref().is_some_and(|h| same_name(h, name))
    }
}

fn same_name(known: &str, name: &str) -> bool {
    let bare = |s: &str| s.trim().trim_start_matches('@').trim().to_lowercase();
    !bare(known).is_empty() && bare(known) == bare(name)
}

/// The placeholder for `chars` hidden characters of `kind`. The length is
/// rounded up to a multiple of 4, at least 4 and at most 48, so a blur doesn't
/// tell a 4-digit PIN from a 6-digit one.
pub fn placeholder(kind: Kind, chars: usize) -> String {
    let len = chars.div_ceil(4).saturating_mul(4).clamp(4, 48);
    format!("{OPEN}{}{len}{CLOSE}", kind.letter())
}

/// The text with every span replaced by its placeholder, and the placeholder
/// delimiters dropped from everything else, so a placeholder in the result
/// can only have come from here.
fn apply(text: &str, spans: &[(Range<usize>, Kind)]) -> String {
    let mut out = String::with_capacity(text.len());
    let keep =
        |out: &mut String, s: &str| out.extend(s.chars().filter(|c| !matches!(*c, OPEN | CLOSE)));
    let mut at = 0;
    for (range, kind) in spans {
        keep(&mut out, &text[at..range.start]);
        out.push_str(&placeholder(*kind, text[range.clone()].chars().count()));
        at = range.end;
    }
    keep(&mut out, &text[at..]);
    out
}

pub fn redact(text: &str, level: Level, people: &People) -> String {
    if level == Level::None {
        return text.to_string();
    }
    apply(text, &spans(text, level, people))
}

/// Sorted, non-overlapping byte ranges of `text` to hide at `level`.
pub fn spans(text: &str, level: Level, people: &People) -> Vec<(Range<usize>, Kind)> {
    let people = &*people.seen();
    if level == Level::None {
        return Vec::new();
    }
    let mut hits = found(text, is_format, level, people);
    // An unseen character can be inside a key or next to one, so the text is read both ways.
    if text.contains(is_invisible) {
        if text.contains(is_control) {
            hits.extend(found(
                text,
                |c| is_format(c) || is_control(c),
                level,
                people,
            ));
        }
        let kinds: Vec<fn(char) -> bool> = [is_format, is_control, is_other]
            .into_iter()
            .filter(|kind| text.contains(kind))
            .collect();
        for dropped in 0..1usize << kinds.len() {
            let out = |c| (0..kinds.len()).any(|k| dropped & (1 << k) != 0 && kinds[k](c));
            hits.extend(found_apart(text, out, level, people));
        }
        // Leaving out only a control character finds a key that starts after one of the others.
        let twice = text.contains(is_control) && text.contains(is_other);
        let mut at = 0;
        for line in text.split_inclusive('\n') {
            let mut gaps = gaps(line);
            let controls = gaps.iter().filter(|(_, control)| *control).count();
            if controls > GAPS_READ {
                hits.push((at..at + line.trim_end().len(), Kind::Withheld));
                at += line.len();
                continue;
            }
            // The others are part of how some text is written, so many of them hide nothing.
            if gaps.len() > GAPS_READ {
                gaps.retain(|(_, control)| *control);
            }
            let letters = letter_gaps(line);
            if gaps.len() + letters.len() <= GAPS_READ {
                gaps.extend(letters);
                gaps.sort_by_key(|(g, _)| g.start);
            }
            if !gaps.is_empty() {
                // Or both, so each stretch between two of them is also read as if alone.
                let starts = std::iter::once(0).chain(gaps.iter().map(|(g, _)| g.end));
                for (i, from) in starts.enumerate() {
                    let ends = gaps[i..].iter().map(|(g, _)| g.start);
                    for to in ends.chain([line.len()]) {
                        let stretch = &line[from..to];
                        let mut part = found(stretch, is_invisible, level, people);
                        if twice {
                            let out = |c| is_format(c) || is_control(c);
                            part.extend(found(stretch, out, level, people));
                        }
                        let from = at + from;
                        hits.extend(
                            part.into_iter()
                                .map(|(r, k)| (from + r.start..from + r.end, k)),
                        );
                    }
                }
            }
            at += line.len();
        }
    }
    hits.extend(tag_runs(text).into_iter().map(|r| (r, Kind::Withheld)));
    hits.sort_by_key(|(r, kind)| (r.start, *kind));
    let mut merged: Vec<(Range<usize>, Kind)> = Vec::new();
    for (r, kind) in hits {
        match merged.last_mut() {
            Some((last, k)) if r.start < last.end => {
                last.end = last.end.max(r.end);
                *k = (*k).min(kind);
            }
            _ => merged.push((r, kind)),
        }
    }
    merged
}

/// The most gaps a line may have to be read between every two of them, so what
/// reading a line costs stays bounded. One with more that hold a control
/// character is hidden whole.
const GAPS_READ: usize = 8;

/// Where `line` has unseen characters that dropping would join to a letter,
/// digit or `_` after them, or to a phone number's `+` or `(` with a digit after
/// it, and whether a control character is among them. Those
/// without one count only before an ASCII one, as some scripts have them between
/// letters. A terminal's colour code isn't one: its `[` already ends a word.
fn gaps(line: &str) -> Vec<(Range<usize>, bool)> {
    (unseen_runs(line).into_iter())
        .filter_map(|(run, before)| {
            let (unseen, rest) = (&line[run.clone()], &line[run.end..]);
            // Many boxes on a line are ordinary, so their codes don't hide it whole.
            let control = unseen.contains(is_control) && !names_charset(unseen, rest);
            let joins =
                |c: char| c == '_' || c.is_ascii_alphanumeric() || (control && c.is_alphanumeric());
            // An icon shows, so a control character beside one stands between it and what is next.
            let shows = before || (control && unseen.contains(is_icon));
            (shows && (rest.starts_with(joins) || starts_number(rest))).then_some((run, control))
        })
        .collect()
}

/// The rest of the unseen characters in `line` that are between other text and a letter or digit
/// outside ASCII. No key starts there, but a phone number, a name or an address can end or start.
fn letter_gaps(line: &str) -> Vec<(Range<usize>, bool)> {
    let letter = |c: char| !c.is_ascii() && c.is_alphanumeric();
    (unseen_runs(line).into_iter())
        .filter(|(run, before)| {
            *before
                && line[run.end..].starts_with(letter)
                && !line[run.clone()].contains(is_control)
        })
        .map(|(run, _)| (run, false))
        .collect()
}

/// The runs of unseen characters in `line` that other text follows, and whether what is before
/// each one shows and is no space.
fn unseen_runs(line: &str) -> Vec<(Range<usize>, bool)> {
    let mut out = Vec::new();
    let mut run: Option<usize> = None;
    let mut before = false;
    for (at, c) in line.char_indices() {
        if is_invisible(c) {
            run.get_or_insert(at);
            continue;
        }
        if let Some(start) = run.take() {
            out.push((start..at, before));
        }
        before = !c.is_whitespace();
    }
    out
}

/// Whether `text` starts with a phone number's `+` or `(` and a digit, whatever unseen is between.
fn starts_number(text: &str) -> bool {
    let digits = text.strip_prefix(['+', '(']);
    digits.is_some_and(|d| {
        (d.trim_start_matches(is_invisible)).starts_with(|c: char| c.is_ascii_digit())
    })
}

/// Whether `unseen` and the `text` after it are a terminal's code for a character set named by a
/// digit, as `ESC (0` before the lines of a box.
fn names_charset(unseen: &str, text: &str) -> bool {
    let set = text.strip_prefix('(');
    unseen.ends_with('\u{1b}') && set.is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit()))
}

/// What the detectors find in `text` read without the characters `dropped`
/// names and with every other unseen one as the end of a word, as byte ranges
/// of `text`.
fn found_apart(
    text: &str,
    dropped: impl Fn(char) -> bool,
    level: Level,
    people: &People,
) -> Vec<(Range<usize>, Kind)> {
    let mut apart = String::with_capacity(text.len());
    let mut map = Vec::with_capacity(text.len());
    for (at, c) in text.char_indices() {
        if dropped(c) {
            continue;
        }
        if is_invisible(c) {
            apart.push('\0');
            map.push(at..at + c.len_utf8());
        } else {
            apart.push(c);
            map.extend((at..at + c.len_utf8()).map(|b| b..b + 1));
        }
    }
    found(&apart, |_| false, level, people)
        .into_iter()
        .map(|(r, kind)| (map[r.start].start..map[r.end - 1].end, kind))
        .collect()
}

/// What the detectors for `level` find in `text` read without the characters
/// `dropped` names, as byte ranges of `text`.
fn found(
    text: &str,
    dropped: impl Fn(char) -> bool,
    level: Level,
    people: &People,
) -> Vec<(Range<usize>, Kind)> {
    let (norm, map) = normalize(text, dropped);
    let mut hits: Vec<(Range<usize>, Kind)> = Vec::new();
    for r in secrets::spans(&norm, true) {
        hits.push((r, Kind::Secret));
    }
    env(&norm, &mut hits);
    for (r, kind, floor) in urls(&norm) {
        if floor || level == Level::Full {
            hits.push((r, kind));
        }
    }
    if level == Level::Full {
        full_only(&norm, people, &mut hits);
    }
    hits.into_iter()
        .filter(|(r, _)| !r.is_empty())
        .map(|(r, kind)| (map[r.start]..map[r.end - 1] + 1, kind))
        .collect()
}

/// Runs of more than 7 Unicode tag characters. A flag such as England's uses
/// a few; a longer run can spell out hidden ASCII, a key included. Other
/// unseen characters inside a run are part of it.
fn tag_runs(text: &str) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    let mut run: Option<(usize, usize, usize)> = None;
    for (at, c) in text.char_indices() {
        if ('\u{E0020}'..='\u{E007F}').contains(&c) {
            let (start, _, n) = run.unwrap_or((at, at, 0));
            run = Some((start, at + c.len_utf8(), n + 1));
        } else if is_invisible(c) {
            // Other invisible characters between tags don't break the run.
        } else if let Some((start, end, n)) = run.take() {
            if n > 7 {
                out.push(start..end);
            }
        }
    }
    if let Some((start, end, _)) = run.filter(|r| r.2 > 7) {
        out.push(start..end);
    }
    out
}

fn is_format(c: char) -> bool {
    matches!(c,
        '\u{AD}' | '\u{61C}' | '\u{180E}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
        | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206F}' | '\u{FEFF}' | '\u{FFF9}'..='\u{FFFB}'
        | '\u{E0001}' | '\u{E0020}'..='\u{E007F}' | '\u{34F}' | '\u{115F}' | '\u{1160}'
        | '\u{3164}' | '\u{FFA0}' | '\u{FE00}'..='\u{FE0F}' | '\u{E0100}'..='\u{E01EF}'
        | OPEN | CLOSE)
}

/// A control character other than a tab or a line break.
fn is_control(c: char) -> bool {
    c.is_control() && !matches!(c, '\t' | '\n' | '\r')
}

/// Any other character that shows as nothing, or, if a private-use one, as whatever a font
/// has for it: the rest of those Unicode calls format, private-use or ignorable, and the blank
/// Braille pattern. A combining mark isn't one: it shows, and splits a key as a typed `É` does.
fn is_other(c: char) -> bool {
    !is_format(c)
        && matches!(c,
            '\u{600}'..='\u{605}' | '\u{6DD}' | '\u{70F}' | '\u{890}' | '\u{891}' | '\u{8E2}'
            | '\u{17B4}' | '\u{17B5}' | '\u{180B}'..='\u{180F}' | '\u{2065}' | '\u{2800}'
            | '\u{E000}'..='\u{F8FF}' | '\u{FFF0}'..='\u{FFF8}' | '\u{110BD}' | '\u{110CD}'
            | '\u{13430}'..='\u{1343F}' | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}'
            | '\u{E0000}'..='\u{E0FFF}' | '\u{F0000}'..='\u{FFFFD}' | '\u{100000}'..='\u{10FFFD}')
}

/// A private-use character, which a font may draw as an icon.
fn is_icon(c: char) -> bool {
    is_other(c) && matches!(c, '\u{E000}'..='\u{F8FF}' | '\u{F0000}'..)
}

fn is_invisible(c: char) -> bool {
    is_format(c) || is_control(c) || is_other(c)
}

/// `text` without the characters `dropped` names, and for each byte left the
/// offset of the same byte in `text`.
fn normalize(text: &str, dropped: impl Fn(char) -> bool) -> (String, Vec<usize>) {
    let mut norm = String::with_capacity(text.len());
    let mut map = Vec::with_capacity(text.len());
    for (at, c) in text.char_indices() {
        if !dropped(c) {
            norm.push(c);
            map.extend(at..at + c.len_utf8());
        }
    }
    (norm, map)
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("valid pattern")
}

fn group(caps: &Captures, names: &[&str]) -> Option<Range<usize>> {
    names.iter().find_map(|n| caps.name(n)).map(|m| m.range())
}

/// Settings' values: `NAME=value` and `NAME_PART: value` lines, inline
/// `NAME_PART=value`, and any key named like a credential, in prose, JSON,
/// YAML or a URL's query. The name stays; the value is hidden.
fn env(text: &str, hits: &mut Vec<(Range<usize>, Kind)>) {
    static LINE: LazyLock<Regex> = LazyLock::new(|| {
        re(
            r"(?m)^[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*[ \t]*=|[A-Z][A-Z0-9]*_[A-Z0-9_]*[ \t]*:)[ \t]*(?P<v>[^\r\n]*[^\s])",
        )
    });
    static INLINE: LazyLock<Regex> =
        LazyLock::new(|| re(r#"\b[A-Z][A-Z0-9]*_[A-Z0-9_]*=(?P<v>[^\s"'`]+)"#));
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        re(
            r#"(?i)(?P<pre>[?&#;])?(?P<k>[\w.-]*(?:key|token|secret|password|passwd|pwd|auth|credential|dsn|private)[\w.-]*)["']?[ \t]*[:=][ \t]*(?:"(?P<q>(?:[^"\\\r\n]|\\.)+)"|'(?P<s>(?:[^'\\\r\n]|\\.)+)'|(?P<v>[^\s:][^\r\n]*))"#,
        )
    });
    for regex in [&*LINE, &*INLINE] {
        for caps in regex.captures_iter(text) {
            if let Some(r) = group(&caps, &["v"]) {
                hits.push((r, Kind::Env));
            }
        }
    }
    const WORDS: &[&str] = &[
        "key",
        "token",
        "secret",
        "password",
        "passwd",
        "pwd",
        "auth",
        "credential",
        "dsn",
        "private",
    ];
    let mut at = 0;
    while let Some(caps) = NAMED.captures_at(text, at) {
        // A match can run to the end of the line; the next search starts
        // where this one's hidden value ends, so a second credential on the
        // line is still found.
        // The key is never empty, so each search starts further on.
        at = caps.name("k").map_or(text.len(), |k| k.end());
        // `author` names a person, not a credential; `authorization` still counts.
        let name = caps["k"]
            .to_lowercase()
            .replace("authoriz", "auth")
            .replace("authoris", "auth")
            .replace("author", "");
        if !WORDS.iter().any(|w| name.contains(w)) {
            continue;
        }
        let Some(mut r) = group(&caps, &["q", "s", "v"]) else {
            continue;
        };
        if caps.name("v").is_some() {
            // In a URL's query or fragment the value ends at the next parameter;
            // anywhere else it is the rest of the line, spaces and all.
            let value = &text[r.clone()];
            let len = if caps.name("pre").is_some() {
                value.find(|c: char| c.is_whitespace() || "&#\"'<>`".contains(c))
            } else {
                None
            }
            .unwrap_or(value.trim_end().len());
            r.end = r.start + len;
        }
        at = at.max(r.end);
        hits.push((r, Kind::Env));
    }
}

/// Every URL with its kind, and whether it is hidden at the floor too.
fn urls(text: &str) -> Vec<(Range<usize>, Kind, bool)> {
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        re(
            r#"(?i)\b(?:[a-z][a-z0-9+.-]*://[^\s<>"'`]+|www\.[^\s<>"'`]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+:[\w./~-]+|(?:[a-z0-9-]+\.)+[a-z]{2,24}/[^\s<>"'`]*)"#,
        )
    });
    let mut out = Vec::new();
    for m in URL.find_iter(text) {
        let mut url = m.as_str();
        loop {
            let trimmed =
                url.trim_end_matches(['.', ',', ';', ':', '!', '?', '*', '_', '\'', '"', ']', '}']);
            let trimmed = match trimmed.strip_suffix(')') {
                Some(t) if t.matches('(').count() < t.matches(')').count() + 1 => t,
                _ => trimmed,
            };
            if trimmed.len() == url.len() {
                break;
            }
            url = trimmed;
        }
        if let Some((kind, floor)) = url_kind(url) {
            out.push((m.start()..m.start() + url.len(), kind, floor));
        }
    }
    out
}

const SHARE_HOSTS: &[&str] = &[
    "zoom.us",
    "docs.google.com",
    "drive.google.com",
    "meet.google.com",
    "dropbox.com",
    "dropboxusercontent.com",
    "figma.com",
    "loom.com",
    "notion.so",
    "notion.site",
    "gist.github.com",
    "hooks.slack.com",
    "ngrok.app",
    "ngrok.io",
    "ngrok-free.app",
    "pages.dev",
    "vercel.app",
    "netlify.app",
    "workers.dev",
];

const PRIVATE_SUFFIXES: &[&str] = &[
    ".local",
    ".internal",
    ".lan",
    ".corp",
    ".home.arpa",
    ".localhost",
];

fn on_host(host: &str, domain: &str) -> bool {
    host == domain || host.strip_suffix(domain).is_some_and(|h| h.ends_with('.'))
}

/// `None` for a URL anyone may see (the docs pages of yoke.is).
fn url_kind(url: &str) -> Option<(Kind, bool)> {
    let lower = url.to_ascii_lowercase();
    let (scheme, rest) = match lower.split_once("://") {
        Some((s, r)) => (s, r),
        None if lower.starts_with("www.") => ("", lower.as_str()),
        // `user@host:path`, as git writes it, or a bare `host/path`.
        None => match lower
            .split_once('@')
            .filter(|(user, _)| !user.contains('/'))
        {
            Some((_, r)) => return Some((Kind::Url, url_kind(&format!("ssh://{r}"))?.1)),
            None => ("", lower.as_str()),
        },
    };
    let fragment = rest.split_once('#').map_or("", |(_, f)| f);
    let authority = &rest[..rest.find(['/', '?', '#']).unwrap_or(rest.len())];
    let path = &rest[authority.len()..];
    let userinfo = authority.contains('@');
    let hostport = authority.rsplit('@').next().unwrap_or("");
    let host = match hostport.strip_prefix('[') {
        Some(h) => h.split(']').next().unwrap_or(""),
        None => hostport.split(':').next().unwrap_or(""),
    }
    .trim_end_matches('.');
    let keyed = fragment
        .split('&')
        .any(|p| p.starts_with("k=") || p.starts_with("i=") || p.starts_with("w="));
    let yoke = on_host(host, "yoke.is");
    let capability = ["/join", "/s/", "/live"]
        .iter()
        .any(|p| path.starts_with(p));
    if scheme == "yoke"
        || keyed
        || (yoke && capability)
        || SHARE_HOSTS.iter().any(|d| on_host(host, d))
        || (on_host(host, "chief.bot") && path.starts_with("/shared"))
    {
        return Some((Kind::Link, true));
    }
    let private = userinfo
        || host == "localhost"
        || !host.contains('.')
        || dotted_quad(host).is_some()
        || host.parse::<Ipv6Addr>().is_ok()
        || PRIVATE_SUFFIXES.iter().any(|s| host.ends_with(s));
    if private {
        return Some((Kind::Url, true));
    }
    if (host == "yoke.is" || host == "www.yoke.is")
        && (path == "/docs" || path.starts_with("/docs/"))
    {
        return None;
    }
    Some((Kind::Url, false))
}

fn full_only(text: &str, people: &People, hits: &mut Vec<(Range<usize>, Kind)>) {
    static EMAIL: LazyLock<Regex> = LazyLock::new(|| {
        re(
            r"[\p{L}\p{N}._%+-]+@[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}",
        )
    });
    static PHONE: LazyLock<Regex> = LazyLock::new(|| {
        re(r"(?:\+\d{1,3}[ .-]?)?(?:\(\d{1,5}\)[ .-]?)?\d{1,5}(?:[ .-]?\d{1,5}){1,6}")
    });
    static CARD: LazyLock<Regex> = LazyLock::new(|| re(r"\d(?:[ -]?\d){12,18}"));
    static DATE: LazyLock<Regex> =
        LazyLock::new(|| re(r"^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})"));
    static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
        re(
            r"\b\d{1,6}[A-Za-z]?(?:[ \t]+[A-Z][A-Za-z'.-]*){1,4}[ \t]+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Way|Court|Ct|Place|Pl)\b\.?(?:,?[ \t]+(?:Apt|Apartment|Unit|Suite|Ste|Floor|Fl|#)\.?[ \t]*[A-Za-z0-9-]+)?(?:,[ \t]*[A-Z][A-Za-z]+(?:[ \t]+[A-Z][A-Za-z]+){0,3})?(?:,?[ \t]+[A-Z]{2}\b)?(?:,?[ \t]+\d{5}(?:-\d{4})?\b)?|\b\d{5}-\d{4}\b",
        )
    });
    static HOME: LazyLock<Regex> = LazyLock::new(|| {
        re(
            r#"(?:/Users/|/home/|[A-Za-z]:\\Users\\)(?P<n>[^/\\\s"'`)\]]+)|(?:^|[\s("'`\[])~(?P<t>[A-Za-z_][A-Za-z0-9_.-]*)"#,
        )
    });
    static IPV4: LazyLock<Regex> = LazyLock::new(|| re(r"\d{1,3}(?:\.\d{1,3}){3}"));
    static IPV6: LazyLock<Regex> =
        LazyLock::new(|| re(r"(?i)(?:[0-9a-f]{1,4}|:)(?::[0-9a-f]{0,4}){2,7}(?:\.\d{1,3}){0,3}"));

    for m in EMAIL.find_iter(text) {
        hits.push((m.range(), Kind::Email));
    }
    for m in CARD.find_iter(text) {
        if alone(text, m.range(), false) && luhn(m.as_str()) {
            hits.push((m.range(), Kind::Card));
        }
    }
    for m in PHONE.find_iter(text) {
        let digits = m.as_str().bytes().filter(u8::is_ascii_digit).count();
        let card = digits >= 13 && luhn(m.as_str());
        if (10..=15).contains(&digits)
            && !card
            && dotted_quad(m.as_str()).is_none()
            && alone(text, m.range(), false)
            && !DATE.is_match(m.as_str())
        {
            hits.push((m.range(), Kind::Phone));
        }
    }
    for m in ADDRESS.find_iter(text) {
        hits.push((m.range(), Kind::Address));
    }
    for caps in HOME.captures_iter(text) {
        if let Some(r) = group(&caps, &["n", "t"]) {
            hits.push((r, Kind::Path));
        }
    }
    for m in IPV4.find_iter(text) {
        if let Some([a, b, c, _]) = dotted_quad(m.as_str()) {
            let docs = matches!((a, b, c), (192, 0, 2) | (198, 51, 100) | (203, 0, 113));
            if !docs && alone(text, m.range(), true) {
                hits.push((m.range(), Kind::Ip));
            }
        }
    }
    for m in IPV6.find_iter(text) {
        let hex = m.as_str().bytes().filter(u8::is_ascii_hexdigit).count();
        let before = text[..m.start()].chars().next_back();
        let after = text[m.end()..].chars().next();
        let edge =
            |c: Option<char>| c.is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == ':'));
        if let Ok(ip) = m.as_str().parse::<Ipv6Addr>() {
            let docs = ip.segments()[..2] == [0x2001, 0x0db8];
            if hex >= 3 && !docs && edge(before) && edge(after) {
                hits.push((m.range(), Kind::Ip));
            }
        }
    }
    people_spans(text, people, hits);
}

/// Four numbers of 0 to 255 joined by dots, leading zeros allowed.
fn dotted_quad(s: &str) -> Option<[u8; 4]> {
    let parts: Option<Vec<u8>> = s
        .split('.')
        .map(|p| {
            p.parse()
                .ok()
                .filter(|_| p.bytes().all(|b| b.is_ascii_digit()))
        })
        .collect();
    <[u8; 4]>::try_from(parts?).ok()
}

/// Not part of a longer token. No letter, digit or `_` touches it, except an
/// extension written right after a number (`x45`, `Ext.45`). A `:` or `/` is
/// punctuation (`tel:`, a port, `Fax/`, a CIDR suffix, a path segment). An
/// address (`ip`) is joined only by a `.` and a digit, as in a longer version;
/// a number is joined by a `.` or `-` and a letter or digit, as in a bead id.
/// Anything else counts as alone: a blurred host name or path segment is the
/// safer mistake.
fn alone(text: &str, r: Range<usize>, ip: bool) -> bool {
    let mut before = text[..r.start].chars().rev();
    let mut after = text[r.end..].chars();
    let rest = &text[r.end..];
    let joined = |sep: char, next: Option<char>| match sep {
        '.' if ip => next.is_some_and(|c| c.is_ascii_digit()),
        '.' | '-' if !ip => next.is_some_and(|c| c.is_alphanumeric()),
        _ => false,
    };
    let left = match before.next() {
        None => true,
        Some(c) if c.is_alphanumeric() || c == '_' => false,
        Some(c) => !joined(c, before.next()),
    };
    let extension = !ip && {
        let b = rest.as_bytes();
        let marker = if b.len() >= 3 && b[..3].eq_ignore_ascii_case(b"ext") {
            Some(3)
        } else if b.first().is_some_and(|c| c.eq_ignore_ascii_case(&b'x')) {
            Some(1)
        } else {
            None
        };
        // The marker's bytes are ASCII, so slicing after them is safe.
        marker.map(|n| &rest[n..]).is_some_and(|tail| {
            tail.trim_start_matches(['.', ' '])
                .starts_with(|c: char| c.is_ascii_digit())
        })
    };
    let right = match after.next() {
        None => true,
        Some(_) if extension => true,
        Some(c) if c.is_alphanumeric() || c == '_' => false,
        Some(c) => !joined(c, after.next()),
    };
    left && right
}

fn luhn(number: &str) -> bool {
    let digits: Vec<u32> = number.chars().filter_map(|c| c.to_digit(10)).collect();
    if !(13..=19).contains(&digits.len()) {
        return false;
    }
    let sum: u32 = digits
        .iter()
        .rev()
        .enumerate()
        .map(|(i, d)| {
            if i % 2 == 1 {
                if d * 2 > 9 {
                    d * 2 - 9
                } else {
                    d * 2
                }
            } else {
                *d
            }
        })
        .sum();
    sum.is_multiple_of(10)
}

/// Known people's full names and first names, matched without case at word
/// boundaries, `@mentions` included. A span that is exactly an agent's name is
/// not a person.
fn people_spans(text: &str, people: &People, hits: &mut Vec<(Range<usize>, Kind)>) {
    people_spans_within(text, people, NAMES_LIMIT, hits);
}

/// The compiled size one names pattern may take (the `regex` crate's default).
const NAMES_LIMIT: usize = 10 * (1 << 20);

/// Stands in a name's form for any run of the characters that join a handle's
/// words, so `first.last` is one form and also finds that full name.
const JOINT: char = '\u{1}';

/// Whether `c` can stand between a handle's words.
fn joins(c: char) -> bool {
    c.is_whitespace() || matches!(c, '.' | '_' | '-')
}

/// `name`'s words with `JOINT` between them.
fn joined(name: &str) -> String {
    name.trim_start_matches('@')
        .split(joins)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(JOINT.encode_utf8(&mut [0; 4]))
}

/// The forms of the known people's names to hide: each full name and first
/// name.
fn name_forms(people: &People) -> Vec<String> {
    let mut forms: Vec<String> = Vec::new();
    for name in &people.names {
        let name = name.trim();
        if people.is_host(name) {
            continue;
        }
        forms.push(name.to_string());
        if let Some(first) = name.split_whitespace().next() {
            forms.push(first.to_string());
        }
        // How the thread writes them as an @mention: "Zoë Smith" is `zoe-smith` and `zoe`.
        forms.extend(crate::mention::handles(name));
    }
    distinct(forms, people)
}

/// The forms of `whole` to hide: each with its words joined any way.
fn whole_forms(people: &People) -> Vec<String> {
    let mut forms: Vec<String> = Vec::new();
    // A handle of several words that are the host's or an agent's name is theirs.
    let kept: HashSet<String> = people
        .host
        .iter()
        .chain(&people.agents)
        .flat_map(|n| {
            [
                joined(n).to_lowercase(),
                joined(&crate::mention::mention_key(n)),
            ]
        })
        .collect();
    for name in &people.whole {
        let name = name.trim().trim_start_matches('@');
        // Also as an @mention, without accents. Text with accents the handle leaves out isn't
        // matched.
        let mention = crate::mention::handles(name)
            .into_iter()
            .next()
            .unwrap_or_default();
        let words = [joined(name), joined(&mention)];
        let several = |f: &String| f.contains(JOINT);
        if words
            .iter()
            .any(|f| several(f) && kept.contains(&f.to_lowercase()))
        {
            continue;
        }
        // One word stays as written, and so does a sign at an edge: `yoke_` isn't `yoke`.
        if !several(&words[0])
            || !name.starts_with(char::is_alphanumeric)
            || !name.ends_with(char::is_alphanumeric)
        {
            forms.extend([name.to_string(), mention]);
        }
        forms.extend(words.into_iter().filter(several));
    }
    distinct(forms, people)
}

/// `forms`, longest first, without the host's or an agent's, without most case
/// duplicates and without any that hold no letter or digit.
fn distinct(mut forms: Vec<String>, people: &People) -> Vec<String> {
    forms.retain(|f| {
        f.chars().any(char::is_alphanumeric) && !people.is_agent(f) && !people.is_host(f)
    });
    forms.sort_by_cached_key(|f| (std::cmp::Reverse(f.len()), f.to_lowercase()));
    forms.dedup_by(|a, b| a.to_lowercase() == b.to_lowercase());
    forms
}

/// One case-insensitive, word-bounded pattern for `forms`, within `limit`.
fn names_pattern(forms: &[String], limit: usize) -> Result<Regex, regex::Error> {
    // A word boundary only at an edge that is a word character, by the regex
    // engine's own `\w`, so a name that ends in `Jr.` or `²` matches whole.
    static WORD: LazyLock<Regex> = LazyLock::new(|| re(r"^\w$"));
    let word = |c: Option<char>| c.is_some_and(|c| WORD.is_match(c.encode_utf8(&mut [0; 4])));
    let alternatives: Vec<String> = forms
        .iter()
        .map(|f| {
            let start = if word(f.chars().next()) { r"\b" } else { "" };
            let end = if word(f.chars().next_back()) {
                r"\b"
            } else {
                ""
            };
            format!(
                "{start}{}{end}",
                regex::escape(f).replace(JOINT, r"[\s\x01._-]+")
            )
        })
        .collect();
    RegexBuilder::new(&format!("(?:{})", alternatives.join("|")))
        .case_insensitive(true)
        .size_limit(limit)
        .build()
}

fn people_spans_within(
    text: &str,
    people: &People,
    limit: usize,
    hits: &mut Vec<(Range<usize>, Kind)>,
) {
    let kept = || NAMES.lock().unwrap_or_else(PoisonError::into_inner);
    let found = kept().find(people, limit);
    // Built outside the lock: a large set takes a while, and other threads
    // may be redacting for other people meanwhile.
    let names = found.unwrap_or_else(|| {
        let built = Arc::new(names(people, limit));
        kept().keep(people, limit, Arc::clone(&built));
        built
    });
    match &*names {
        Names::Patterns(regexes) => {
            for regex in regexes {
                // From just after each match's start, not its end: two people who share a word
                // can run together, and `spans` merges what overlaps.
                let mut at = 0;
                while let Some(m) = regex.find_at(text, at) {
                    hits.push((m.range(), Kind::Person));
                    at = m.start() + text[m.start()..].chars().next().map_or(1, char::len_utf8);
                }
            }
        }
        Names::Unmatchable => hits.push((0..text.len(), Kind::Withheld)),
    }
}

/// What finds one set of people's names in a text.
enum Names {
    /// Every pattern to search with; none when there is no name to hide.
    Patterns(Vec<Regex>),
    /// The names can't be matched, so every text is withheld whole.
    Unmatchable,
}

/// Builds the patterns for `people`'s names: one for every name and one for
/// every handle, or one per 64 of them if that is too big to build within
/// `limit`. Apart, so a handle found across the start of a name doesn't leave
/// the rest of the name in view.
fn names(people: &People, limit: usize) -> Names {
    #[cfg(test)]
    tests::BUILT.with(|n| n.set(n.get() + 1));
    let pattern = |forms: &[String]| names_pattern(forms, limit);
    let mut patterns = Vec::new();
    for forms in [name_forms(people), whole_forms(people)] {
        if forms.is_empty() {
            continue;
        }
        match pattern(&forms) {
            Ok(regex) => patterns.push(regex),
            Err(_) => match forms.chunks(64).map(pattern).collect::<Result<Vec<_>, _>>() {
                Ok(each) => patterns.extend(each),
                Err(_) => return Names::Unmatchable,
            },
        }
    }
    Names::Patterns(patterns)
}

/// How many sets of people are kept compiled, and about how many bytes of
/// names among them. Building a set's pattern costs far more than searching a
/// text with it (about 200 ms for 8,000 names), and a stream or a share link
/// redacts every one of its texts for the same set; a few more cover a server
/// redacting for several projects. The compiled patterns grow with the names,
/// and the Worker's memory never shrinks, so large sets are kept fewer at a
/// time, down to the newest alone.
const NAMES_KEPT: usize = 4;
const NAMES_KEPT_BYTES: usize = 256 * 1024;

static NAMES: LazyLock<Mutex<NamesCache>> =
    LazyLock::new(|| Mutex::new(NamesCache::new(NAMES_KEPT, NAMES_KEPT_BYTES)));

/// The most recently used sets of people with their compiled names, newest
/// first.
struct NamesCache {
    kept: VecDeque<(People, usize, Arc<Names>)>,
    cap: usize,
    bytes: usize,
}

/// What a set of people weighs against the cache's bytes: its names' length.
fn weight(people: &People) -> usize {
    people
        .names
        .iter()
        .chain(&people.whole)
        .map(String::len)
        .sum()
}

impl NamesCache {
    fn new(cap: usize, bytes: usize) -> Self {
        Self {
            kept: VecDeque::with_capacity(cap),
            cap,
            bytes,
        }
    }

    /// The names kept for `people` within `limit`, now the most recently used.
    fn find(&mut self, people: &People, limit: usize) -> Option<Arc<Names>> {
        let i = self
            .kept
            .iter()
            .position(|(p, l, _)| *l == limit && p == people)?;
        let entry = self.kept.remove(i)?;
        let names = Arc::clone(&entry.2);
        self.kept.push_front(entry);
        Some(names)
    }

    /// Keeps `names` for `people` within `limit` as the newest, letting go of
    /// the least recently used until the rest fit.
    fn keep(&mut self, people: &People, limit: usize, names: Arc<Names>) {
        self.kept.retain(|(p, l, _)| !(*l == limit && p == people));
        self.kept.push_front((people.clone(), limit, names));
        let mut total = 0;
        let fit = self.kept.iter().enumerate().position(|(i, (p, _, _))| {
            total += weight(p);
            i >= self.cap || (i > 0 && total > self.bytes)
        });
        if let Some(n) = fit {
            self.kept.truncate(n);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::cell::Cell;

    thread_local! {
        /// How many times this thread has built a set of people's names.
        pub(super) static BUILT: Cell<usize> = const { Cell::new(0) };
    }

    fn people() -> People {
        People {
            host: Some("Hollis Quent".into()),
            names: vec![
                "Dana Example".into(),
                "Rowan Fakename".into(),
                "Maple Testperson".into(),
                "Zoë Smith".into(),
            ],
            agents: vec!["maple".into(), "otter".into()],
            ..People::default()
        }
    }

    /// The fixture's `expect` names each kind its input must be hidden as, in
    /// order, with the original length of each; the test checks the result has
    /// exactly those placeholders and none of the hidden text.
    #[test]
    fn corpus() {
        let corpus: Value =
            serde_json::from_str(include_str!("../../test-fixtures/stream-redaction.json"))
                .unwrap();
        let people = people();
        let mut failures = Vec::new();
        for case in corpus["positives"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let input = case["input"].as_str().unwrap();
            let level = if case["floor"].as_bool() == Some(true) {
                Level::Floor
            } else {
                Level::Full
            };
            let found = spans(input, level, &people);
            let want: Vec<(String, String)> = case["hidden"]
                .as_array()
                .unwrap()
                .iter()
                .map(|h| {
                    (
                        h[0].as_str().unwrap().to_string(),
                        h[1].as_str().unwrap().to_string(),
                    )
                })
                .collect();
            let got: Vec<(String, String)> = found
                .iter()
                .map(|(r, k)| (k.letter().to_string(), input[r.clone()].to_string()))
                .collect();
            if got != want {
                failures.push(format!("{name}: got {got:?}, want {want:?}"));
                continue;
            }
            let out = redact(input, level, &people);
            for (kind, hidden) in &want {
                let len = hidden
                    .chars()
                    .count()
                    .div_ceil(4)
                    .saturating_mul(4)
                    .clamp(4, 48);
                assert!(
                    out.contains(&format!("{OPEN}{kind}{len}{CLOSE}")),
                    "{name}: {out}"
                );
                assert!(!out.contains(hidden.as_str()), "{name}: {out}");
            }
        }
        for case in corpus["positives"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let input = case["input"].as_str().unwrap();
            let level = if case["floor"].as_bool() == Some(true) {
                Level::Floor
            } else {
                Level::Full
            };
            let kinds = |text: &str, level| -> Vec<Kind> {
                spans(text, level, &people)
                    .into_iter()
                    .map(|(_, k)| k)
                    .collect()
            };
            // An invisible character between every pair changes nothing found.
            let spread: String = input.chars().flat_map(|c| [c, '\u{200B}']).collect();
            if kinds(&spread, level) != kinds(input, level) {
                failures.push(format!("{name}: differs with format characters"));
            }
            // What the floor hides, everything hides.
            let full = redact(input, Level::Full, &people);
            for h in case["hidden"].as_array().unwrap() {
                if full.contains(h[1].as_str().unwrap()) {
                    failures.push(format!("{name}: shown at full: {full:?}"));
                }
            }
        }
        for case in corpus["negatives"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let input = case["input"].as_str().unwrap();
            let out = redact(input, Level::Full, &people);
            if out != input {
                failures.push(format!("{name}: changed to {out:?}"));
            }
        }
        for case in corpus["floor_negatives"].as_array().unwrap() {
            let name = case["name"].as_str().unwrap();
            let input = case["input"].as_str().unwrap();
            let out = redact(input, Level::Floor, &people);
            if out != input {
                failures.push(format!("{name}: changed at the floor to {out:?}"));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    /// Longer mixed samples beside the corpus: emoji and other astral
    /// characters, right-to-left text, keys split by invisible characters, and
    /// several kinds in one text.
    const MIXED: &[&str] = &[
        "Deploy 🚀 to https://staging.example.com/admin then ping Dana Example 👋🏽",
        "Family 👨‍👩‍👧 photo at /Users/rowan/Pictures, call +1 (555) 010-4477 x12",
        "مرحبا Dana Example، المفتاح ghp_ABCDEFGHIJKLMNOPQRSTUVWX هنا",
        "𝐁𝐨𝐥𝐝 text with dana@example.com and 𝓈𝒸𝓇𝒾𝓅𝓉 and 10.0.12.7",
        "split key ghp_ABCDEF\u{200B}GHIJKLMNOPQRSTUVWX and tag run \u{E0041}\u{E0042}\u{E0043}\u{E0044}\u{E0045}\u{E0046}\u{E0047}\u{E0048}\u{E0049}",
        "Zoë Smith (@zoe-smith) asked @maple to fix fe80::1ff:fe23:4567:890a and ::ffff:10.1.2.3",
        "PASSWORD: hunter2 hunter3\nexport API_TOKEN=abc123\nurl https://example.com/cb?token=xyz&page=2#k=frag",
        "Card 4111 1111 1111 1111, order 2026-12-19, version 1.2.3.4, bead yoke-26fvy.3",
        "Visit 1600 Pennsylvania Avenue NW, Washington, DC 20500 or 742 Evergreen Terrace Way",
        "git@github.com:acme/secret-repo.git and www.example.org/path) and (see https://yoke.is/docs/live)",
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY----- after",
        "forged \u{E000}e12\u{E001} placeholder and Maple Testperson with otter",
        "line one\nDEBUG=verbose mode on\nlast line",
        "TOKEN_A=abcd\u{85}next and NOTE: ok\u{85}",
        "Meet at \u{664}\u{662} Main Street today",
        "watch https://app.yoke.is/live/r1/s1#t=abc and https://yoke.is/live",
        "not addresses: 999.1.2.3, 300.0.0.1 and http://256.1.1.1/x",
        "split key ghp_ABCDEF\u{1}GHIJKLMNOPQRSTUVWX and API_TO\u{7f}KEN=abc123",
        "split key ghp_ABCDEF\u{F8FF}GHIJKLMNOPQRSTUVWX, so\u{200B}ghp_ABCDEF\u{600}GHIJKLMNOPQRSTUVWX",
    ];

    /// Each sample the server's redactor (this module built to WebAssembly,
    /// `relay/redact-wasm`) must answer exactly as it does here, with its level.
    fn golden_samples() -> Vec<(String, Level)> {
        let corpus: Value =
            serde_json::from_str(include_str!("../../test-fixtures/stream-redaction.json"))
                .unwrap();
        let mut inputs: Vec<String> = ["positives", "negatives", "floor_negatives"]
            .iter()
            .flat_map(|k| corpus[k].as_array().unwrap().iter())
            .map(|c| c["input"].as_str().unwrap().to_string())
            .collect();
        inputs.extend(MIXED.iter().map(|s| s.to_string()));
        let mut out = Vec::new();
        for input in inputs {
            let json = serde_json::json!({ "note": input, "id": 7 }).to_string();
            out.push((input.clone(), Level::Floor));
            out.push((input.clone(), Level::Full));
            out.push((
                format!("Before the call, {input} - and then we shipped it."),
                Level::Floor,
            ));
            out.push((
                format!("Before the call, {input} - and then we shipped it."),
                Level::Full,
            ));
            out.push((
                format!("## Notes\n\n- **{input}**\n\n> quoted line\n"),
                Level::Full,
            ));
            out.push((format!("```\n{input}\n```"), Level::Full));
            out.push((json, Level::Full));
        }
        out.push((MIXED[0].to_string(), Level::None));
        out
    }

    /// `redaction-golden.json` as `golden_samples` and this redactor make it. An
    /// underscore is written `\u005f`, so no raw key in it matches a provider's
    /// pattern; nothing outside its strings holds one.
    fn golden_file() -> String {
        let p = people();
        let people_json = serde_json::json!({
            "host": p.host,
            "names": p.names,
            "agents": p.agents,
        });
        let cases: Vec<String> = golden_samples()
            .into_iter()
            .map(|(input, level)| {
                serde_json::json!({
                    "level": level.as_str(),
                    "input": input,
                    "output": redact(&input, level, &p),
                })
                .to_string()
            })
            .collect();
        format!(
            "{{\"people\": {people_json},\n\"cases\": [\n{}\n]}}\n",
            cases.join(",\n")
        )
        .replace('_', "\\u005f")
    }

    /// The server redacts streams with this module built to WebAssembly; the
    /// relay's tests check that build against this file, so a difference
    /// between the native and WebAssembly builds fails them. Run with
    /// `YOKE_WRITE_GOLDEN=1` to write it after changing the rules here.
    #[test]
    fn golden_file_is_current() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../test-fixtures/redaction-golden.json"
        );
        let want = golden_file();
        if std::env::var_os("YOKE_WRITE_GOLDEN").is_some() {
            std::fs::write(path, &want).unwrap();
        }
        let have = std::fs::read_to_string(path).unwrap_or_default();
        assert!(
            have == want,
            "test-fixtures/redaction-golden.json is stale: run this test with YOKE_WRITE_GOLDEN=1 \
             (the relay's tests check its WebAssembly build against it)"
        );
        // The file parses back to what was written, escapes and all.
        let parsed: Value = serde_json::from_str(&have).unwrap();
        let first = &parsed["cases"][0];
        let input = first["input"].as_str().unwrap();
        assert_eq!(
            first["output"].as_str().unwrap(),
            redact(input, Level::Floor, &people())
        );
    }

    #[test]
    fn placeholder_length_is_coarsened() {
        assert_eq!(placeholder(Kind::Email, 0), "\u{E000}e4\u{E001}");
        assert_eq!(placeholder(Kind::Email, 4), "\u{E000}e4\u{E001}");
        assert_eq!(placeholder(Kind::Email, 6), "\u{E000}e8\u{E001}");
        assert_eq!(placeholder(Kind::Email, 12), "\u{E000}e12\u{E001}");
        assert_eq!(placeholder(Kind::Email, 13), "\u{E000}e16\u{E001}");
        assert_eq!(placeholder(Kind::Secret, 5000), "\u{E000}s48\u{E001}");
    }

    #[test]
    fn a_key_longer_than_any_frame_is_hidden_whole() {
        let key = format!("sk-ant-api03-{}", "Ab1Cd2Ef3Gh4".repeat(400));
        let out = redact(&format!("key {key} end"), Level::Floor, &People::default());
        assert_eq!(out, "key \u{E000}s48\u{E001} end");
    }

    #[test]
    fn source_delimiters_are_dropped_so_a_placeholder_cannot_be_forged() {
        let forged = "see \u{E000}e12\u{E001} here";
        assert_eq!(
            redact(forged, Level::Full, &People::default()),
            "see e12 here"
        );
        assert_eq!(redact(forged, Level::None, &People::default()), forged);
    }

    #[test]
    fn a_split_key_is_hidden_with_its_invisible_characters() {
        let text = "token ghp_ABCDEF\u{200B}GHIJKLMNOPQRSTUVWX done";
        assert_eq!(
            redact(text, Level::Floor, &People::default()),
            "token \u{E000}s32\u{E001} done"
        );
    }

    #[test]
    fn a_key_with_a_control_character_inside_is_hidden_at_every_level() {
        for c in [
            '\0', '\u{1}', '\u{b}', '\u{c}', '\u{1b}', '\u{7f}', '\u{85}', '\u{9f}',
        ] {
            for level in [Level::Floor, Level::Full] {
                let hide = |text: &str| redact(text, level, &People::default());
                assert_eq!(
                    hide(&format!("token ghp_ABCDEF{c}GHIJKLMNOPQRSTUVWX done")),
                    "token \u{E000}s32\u{E001} done",
                    "{c:?} {level:?}"
                );
                assert_eq!(
                    hide(&format!("set API_TO{c}KEN=abc123")),
                    format!("set API_TO{c}KEN=\u{E000}v8\u{E001}"),
                    "{c:?} {level:?}"
                );
                assert_eq!(
                    hide(&format!("join https://yoke.is/jo{c}in/r1")),
                    "join \u{E000}k24\u{E001}",
                    "{c:?} {level:?}"
                );
            }
        }
    }

    #[test]
    fn a_key_after_a_control_character_is_still_hidden() {
        for level in [Level::Floor, Level::Full] {
            assert_eq!(
                redact(
                    "so\u{1}ghp_ABCDEFGHIJKLMNOPQRSTUVWX",
                    level,
                    &People::default()
                ),
                "so\u{1}\u{E000}s28\u{E001}",
                "{level:?}"
            );
        }
    }

    #[test]
    fn a_key_with_control_characters_inside_and_beside_it_is_hidden() {
        for level in [Level::Floor, Level::Full] {
            let hide = |text: &str| redact(text, level, &People::default());
            assert_eq!(
                hide("so\u{1}ghp_ABCDEF\u{1}GHIJKLMNOPQRSTUVWX done"),
                "so\u{1}\u{E000}s32\u{E001} done"
            );
            // A key found by its mix of letters alone, with plain runs on both sides.
            let (a, b) = ("Zq7Lm2Xc9Vb4Nt6R", "w8Ks3Hd5Jf1Gp0Ya");
            let run = "a".repeat(90);
            let out = hide(&format!("{run}\u{1}{a}\u{1}{b}\u{1}{run}"));
            assert!(!out.contains(a) && !out.contains(b), "{level:?} {out}");
            // More of them than are read one by one: the line is hidden, the next one isn't.
            let many = "so\u{1}ghp_ABCDEFGHIJKL".to_string() + &"\u{1}MNOP".repeat(20);
            assert_eq!(hide(&format!("{many}\nnext")), "\u{E000}s48\u{E001}\nnext");
        }
    }

    #[test]
    fn a_control_character_in_plain_words_hides_nothing() {
        for said in ["Ship\u{1}it on Friday", "\u{1b}[32mok\u{1b}[0m 12 passed"] {
            assert_eq!(redact(said, Level::Full, &people()), said);
        }
    }

    #[test]
    fn a_key_with_any_unseen_character_inside_is_hidden_at_every_level() {
        for c in [
            '\u{F8FF}',
            '\u{F0000}',
            '\u{10FFFD}',
            '\u{600}',
            '\u{6DD}',
            '\u{1D173}',
            '\u{E0002}',
            '\u{2800}',
            '\u{180B}',
            '\u{200D}',
        ] {
            for level in [Level::Floor, Level::Full] {
                let hide = |text: &str| redact(text, level, &People::default());
                for key in [
                    format!("ghp_ABCDEF{c}GHIJKLMNOPQRSTUVWX"),
                    format!("ghp_ABC{c}DE{c}{c}FGHIJKLMNOPQRSTUV"),
                ] {
                    assert_eq!(
                        hide(&format!("token {key} done")),
                        "token \u{E000}s32\u{E001} done",
                        "{c:?} {level:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_key_beside_an_unseen_character_is_hidden_whatever_is_inside_it() {
        let unseen = [
            '\u{200B}', '\u{FEFF}', '\u{AD}', '\u{1}', '\u{F8FF}', '\u{600}', '\u{2800}',
        ];
        for level in [Level::Floor, Level::Full] {
            let hide = |text: &str| redact(text, level, &People::default());
            // A mark shows, and ends the word before the key.
            for c in unseen.into_iter().chain(['\u{301}', '\u{20E3}']) {
                for (a, b) in [
                    ("ghp_ABCDEF", "GHIJKLMNOPQRSTUVWX"),
                    ("AKIAABCD", "EFGHIJKLMNOP"),
                ] {
                    let out = hide(&format!("so{c}{a}{b} done"));
                    assert!(!out.contains(b), "{c:?} {level:?}: {out}");
                    for inside in unseen {
                        for text in [
                            format!("so{c}{a}{inside}{b} done"),
                            format!("so{c}{a}{inside}{b}{c}more"),
                        ] {
                            let out = hide(&text);
                            assert!(
                                !out.contains(a) && !out.contains(b),
                                "{level:?} {text:?}: {out:?}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn a_line_of_many_unseen_characters_is_read_and_only_control_ones_hide_it() {
        let key = |inside: &str| format!("ghp_ABCDEF{inside}GHIJKLMNOPQRSTUVWX");
        for (many, others) in [
            ('\u{200B}', ["", "\u{1}", "\u{F8FF}"]),
            ('\u{F8FF}', ["", "\u{1}", "\u{200B}"]),
            ('\u{2800}', ["", "\u{1}", "\u{200B}"]),
        ] {
            let line = format!("a{many}b ").repeat(20);
            for inside in others {
                let len = if inside.is_empty() { 28 } else { 32 };
                assert_eq!(
                    redact(
                        &format!("{line}so{many}{}", key(inside)),
                        Level::Floor,
                        &People::default()
                    ),
                    format!("{line}so{many}\u{E000}s{len}\u{E001}"),
                    "{many:?} {inside:?}"
                );
            }
        }
    }

    #[test]
    fn a_phone_number_beside_an_unseen_character_is_hidden_whatever_is_inside_it() {
        let unseen = ['\u{200B}', '\u{1}', '\u{F8FF}', '\u{F095}', '\u{2800}'];
        for before in unseen {
            for inside in unseen {
                for number in ["+1 415 555", "(415) 555"] {
                    let text = format!("Call me{before}{number}{inside}0123 now");
                    let out = redact(&text, Level::Full, &People::default());
                    let shown = out.contains("0123") || out.contains("415");
                    assert!(!shown, "{text:?}: {out:?}");
                }
            }
        }
        // A terminal's code that names a character set isn't the start of a number.
        let codes = "ok\u{1b}(B ".repeat(12);
        assert_eq!(redact(&codes, Level::Full, &People::default()), codes);
    }

    #[test]
    fn a_value_after_an_icon_and_a_control_character_is_hidden() {
        for level in [Level::Floor, Level::Full] {
            for icon in ['\u{F8FF}', '\u{E0B0}', '\u{F0001}'] {
                let out = redact(
                    &format!("server {icon}\u{1}DB_PASS = hunter2"),
                    level,
                    &People::default(),
                );
                assert_eq!(
                    out,
                    format!("server {icon}\u{1}DB_PASS = \u{E000}v8\u{E001}"),
                    "{level:?}"
                );
            }
        }
        // Neither alone starts a line.
        for said in ["server \u{1}DB_PASS = x", "server \u{F8FF}DB_PASS = x"] {
            assert_eq!(redact(said, Level::Full, &People::default()), said);
        }
    }

    #[test]
    fn a_number_name_or_address_split_beside_a_letter_of_any_script_is_hidden() {
        for unseen in ["\u{200B}", "\u{F8FF}", "\u{600}", "\u{2800}"] {
            for letter in ["é", "ж", "語", "م"] {
                for (a, b) in [
                    ("+1 415", "555 0123"),
                    ("Dana Ex", "ample"),
                    ("Zo", "ë Smith"),
                    ("dana@exam", "ple.com"),
                    ("10.1", "2.3.4"),
                    ("4 Priv", "et Drive"),
                ] {
                    for text in [
                        format!("so {a}{unseen}{b}{unseen}{letter} now"),
                        format!("so {letter}{unseen}{a}{unseen}{b} now"),
                        format!("so {letter}{unseen}{a}{unseen}{b}{unseen}{letter} now"),
                    ] {
                        let out = redact(&text, Level::Full, &people());
                        assert!(!out.contains(a) && !out.contains(b), "{text:?}: {out:?}");
                    }
                }
            }
        }
        // Names that start and end outside ASCII, between letters that do too.
        let people = People {
            names: vec!["Élodie Pérézé".into(), "Жанна".into()],
            ..People::default()
        };
        for (a, b) in [("Élodie Pé", "rézé"), ("Жан", "на")] {
            let out = redact(
                &format!("vu\u{200B}é\u{200B}{a}\u{200B}{b}\u{200B}ж"),
                Level::Full,
                &people,
            );
            assert!(!out.contains(a) && !out.contains(b), "{out:?}");
        }
    }

    #[test]
    fn a_line_with_many_letters_joined_in_another_script_still_hides_a_split_key() {
        let line = "می\u{200C}روم ".repeat(12);
        for level in [Level::Floor, Level::Full] {
            let out = redact(
                &format!("{line}so\u{200B}ghp_ABCDEF\u{200B}GHIJKLMNOPQRSTUVWX\u{200B}more"),
                level,
                &People::default(),
            );
            assert!(!out.contains("ABCDEF") && !out.contains("GHIJ"), "{out:?}");
            assert!(out.starts_with(&line), "{out:?}");
        }
    }

    #[test]
    fn a_known_name_with_an_unseen_character_in_it_is_hidden_however_it_is_written() {
        let of = |name: &str| People {
            host: Some("Ho\u{200C}llis".into()),
            names: vec![name.into(), "Ho\u{200C}llis".into()],
            agents: vec!["ot\u{200B}ter".into()],
            whole: vec!["ot\u{200D}ter".into(), "fa\u{200B}ke-hand\u{AD}le".into()],
        };
        for name in ["علی\u{200C}رضا", "Da\u{200B}na", "\u{F8FF}Dana\u{1}"] {
            let bare: String = name.chars().filter(|c| !is_invisible(*c)).collect();
            for written in [name, &bare] {
                let out = redact(&format!("ask {written} now"), Level::Full, &of(name));
                assert!(!out.contains(&bare) && !out.contains(name), "{out:?}");
                assert!(out.starts_with("ask ") && out.ends_with("now"), "{out:?}");
            }
        }
        // The host's and an agent's stay, and a handle is found too.
        assert_eq!(
            redact("Hollis, otter and fake handle", Level::Full, &of("Dana")),
            "Hollis, otter and \u{E000}n12\u{E001}"
        );
    }

    #[test]
    fn a_known_name_whose_words_an_unseen_character_parts_is_hidden_in_each_spelling() {
        let parts = [
            "\u{200B}",
            "\u{2800}",
            "\u{AD}",
            "\u{F8FF}",
            "\u{1}",
            "\u{2800}\u{2800}",
            "\u{200B}\u{2060}",
        ];
        for part in parts {
            let name = format!("Dana{part}Example");
            let of = |names: &[&str], whole: &[&str]| People {
                names: names.iter().map(|n| n.to_string()).collect(),
                whole: whole.iter().map(|n| n.to_string()).collect(),
                ..People::default()
            };
            let written = ["@Dana-Example", "DanaExample", &name];
            for said in written.into_iter().chain(["Dana Example", "Dana", "@Dana"]) {
                let out = redact(&format!("ask {said} now"), Level::Full, &of(&[&name], &[]));
                let shown = out.contains("Dana") || out.contains("Example");
                assert!(!shown, "{part:?} {said:?}: {out:?}");
            }
            for said in written {
                let out = redact(&format!("ask {said} now"), Level::Full, &of(&[], &[&name]));
                assert!(!out.contains("Dana"), "{part:?} {said:?}: {out:?}");
            }
        }
    }

    #[test]
    fn a_name_broken_after_its_first_letter_hides_no_other_letter() {
        let people = People {
            names: vec!["A\u{AD}lex".into()],
            ..People::default()
        };
        assert_eq!(
            redact("a plan for Alex, and a A\u{AD}lex", Level::Full, &people),
            "a plan for \u{E000}n4\u{E001}, and a \u{E000}n8\u{E001}"
        );
    }

    #[test]
    fn a_setting_glued_to_a_word_by_any_unseen_character_is_hidden() {
        // Also by one that says a word goes on, though a word may just hold capitals there.
        for glue in [
            "\u{AD}", "\u{200C}", "\u{200D}", "\u{2060}", "\u{200B}", "\u{1}",
        ] {
            let out = redact(
                &format!("so{glue}DB_PASS = hunter2"),
                Level::Floor,
                &People::default(),
            );
            assert!(!out.contains("hunter2"), "{glue:?}: {out:?}");
        }
    }

    #[test]
    fn a_character_set_named_by_a_digit_isnt_a_number_and_a_split_one_is() {
        // What a terminal writes to draw lines.
        for codes in ["\u{1b}(0lqqk ", "\u{1b}(0", "x\u{1b}(0\u{1b}(B "] {
            let line = format!("ok {}", codes.repeat(12));
            assert_eq!(redact(&line, Level::Full, &People::default()), line);
        }
        // What is before one is still read by itself.
        let out = redact(
            "at https://server\u{1b}(0x.example.com and on",
            Level::Floor,
            &People::default(),
        );
        assert!(!out.contains("server"), "{out:?}");
        for number in [
            "(\u{200B}415) 555 0123",
            "+\u{200B}1 415 555 0123",
            "(\u{1}0415) 555 012",
        ] {
            for before in ["\u{200B}", "\u{1}", "\u{1b}", "\u{F8FF}"] {
                for inside in ["", "\u{200B}"] {
                    let number = number.replacen(" 555", &format!(" 5{inside}55"), 1);
                    let text = format!("Call me{before}{number}{before}now");
                    let out = redact(&text, Level::Full, &People::default());
                    assert!(
                        !out.contains("415") && !out.contains("012"),
                        "{text:?}: {out:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn a_run_of_tag_characters_split_by_unseen_ones_is_hidden() {
        for c in ['\u{E0002}', '\u{1}', '\u{F8FF}', '\u{200B}'] {
            let run = format!("\u{E0041}\u{E0042}\u{E0043}\u{E0044}\u{E0045}{c}").repeat(4);
            let out = redact(&format!("x {run} y"), Level::Floor, &People::default());
            assert!(!out.contains('\u{E0041}'), "{c:?}: {out:?}");
        }
    }

    #[test]
    fn unseen_characters_and_marks_in_plain_words_hide_nothing() {
        let joined = "می\u{200C}روم و نمی\u{200C}خواهم ".repeat(12);
        let shy = "in\u{AD}ter\u{AD}na\u{AD}tion\u{AD}al ".repeat(6);
        let verses = "قل\u{6DD}١ ".repeat(12);
        let icons = "main\u{E0B0}src ".repeat(12);
        let blanks = "we\u{2800}all ".repeat(12);
        for said in [
            joined.as_str(),
            shy.as_str(),
            verses.as_str(),
            icons.as_str(),
            blanks.as_str(),
            "Ship\u{200B}it on \u{F8FF}Friday, main\u{E0B0}src",
            "नमस्ते, कैसे हैं आप? ปรับปรุงแล้ว",
            "cafe\u{301} re\u{301}sume\u{301} Vie\u{323}\u{302}t",
            "Projets/2026-Strate\u{301}gie-Marketing/Budget_Pre\u{301}visionnel_v3",
            "1\u{FE0F}\u{20E3} First 2\u{FE0F}\u{20E3} Second",
            "⠓⠑⠇⠇⠕\u{2800}⠺⠕⠗⠇⠙",
        ] {
            assert_eq!(redact(said, Level::Full, &people()), said);
        }
    }

    /// `is_invisible` names every character Unicode calls control, format, private-use or ignorable,
    /// and no other but the blank Braille pattern.
    #[test]
    fn unseen_characters_are_unicodes_own() {
        let all: String = ('\0'..=char::MAX).collect();
        let named = re(r"[\p{Cc}\p{Cf}\p{Co}\p{Default_Ignorable_Code_Point}\x{2800}--[\t\n\r]]+");
        let named: HashSet<char> = named
            .find_iter(&all)
            .flat_map(|m| m.as_str().chars())
            .collect();
        for c in all.chars() {
            assert_eq!(is_invisible(c), named.contains(&c), "{c:?}");
        }
    }

    #[test]
    fn the_floor_hides_keys_and_links_but_not_people_or_public_urls() {
        let text = "Mail dana@example.com, see https://example.com/page, key ghp_ABCDEFGHIJKLMNOPQRSTUVWX, \
                    join https://yoke.is/join/r1#k=abc&i=x, chat https://chief.bot/shared/chat/abc123, \
                    local http://localhost:3000/admin";
        let out = redact(text, Level::Floor, &People::default());
        assert!(out.contains("dana@example.com"), "{out}");
        assert!(out.contains("https://example.com/page"), "{out}");
        for gone in ["ghp_", "yoke.is/join", "chief.bot", "localhost"] {
            assert!(!out.contains(gone), "{gone}: {out}");
        }
    }

    fn member_names(n: usize) -> People {
        let mut names: Vec<String> = (0..n).map(|i| format!("Pérsön Number{i}")).collect();
        names.push("Dana Example".into());
        // A member whose first name is an agent's.
        names.push("Otter Fakename".into());
        People {
            names,
            agents: vec!["otter".into()],
            ..People::default()
        }
    }

    #[test]
    fn names_too_many_for_one_pattern_are_matched_in_groups() {
        let people = member_names(1000);
        let all = name_forms(&people);
        let text = "ask Dana Example or Pérsön Number999, then @otter";
        let spans_at = |limit: usize| {
            let mut hits = Vec::new();
            people_spans_within(text, &people, limit, &mut hits);
            hits
        };
        // The smallest limit at which the names are matched rather than the
        // text withheld; at it, one pattern for every name can't be built.
        let limit = (10..30)
            .map(|p| 1usize << p)
            .find(|l| spans_at(*l).iter().all(|(_, k)| *k != Kind::Withheld))
            .expect("a limit that fits each group");
        assert!(names_pattern(&all, limit).is_err(), "limit {limit}");
        let hits = spans_at(limit);
        let found: Vec<&str> = hits.iter().map(|(r, _)| &text[r.clone()]).collect();
        assert!(found.contains(&"Dana Example"), "{found:?}");
        assert!(found.contains(&"Pérsön Number999"), "{found:?}");
        assert!(!found.iter().any(|f| f.contains("otter")), "{found:?}");
    }

    #[test]
    fn a_set_of_names_is_built_once_while_it_is_kept() {
        let mut cache = NamesCache::new(2, NAMES_KEPT_BYTES);
        let built = Cell::new(0);
        let mut get = |people: &People, limit: usize| {
            if cache.find(people, limit).is_none() {
                built.set(built.get() + 1);
                cache.keep(people, limit, Arc::new(Names::Patterns(Vec::new())));
            }
            built.get()
        };
        let (a, b, c) = (member_names(1), member_names(2), member_names(3));
        assert_eq!(get(&a, NAMES_LIMIT), 1);
        assert_eq!(get(&a, NAMES_LIMIT), 1, "kept");
        assert_eq!(get(&b, NAMES_LIMIT), 2);
        assert_eq!(get(&a, NAMES_LIMIT), 2, "still kept, and now the newest");
        assert_eq!(get(&c, NAMES_LIMIT), 3, "drops b, the least recently used");
        assert_eq!(get(&a, NAMES_LIMIT), 3);
        assert_eq!(get(&b, NAMES_LIMIT), 4, "b was dropped");
        let mut renamed = b.clone();
        renamed.names[0] = "Pérsön Renamed".into();
        assert_eq!(get(&renamed, NAMES_LIMIT), 5, "changed people, a new set");
        assert_eq!(get(&renamed, 1 << 12), 6, "another limit, another pattern");
    }

    #[test]
    fn large_sets_of_names_are_kept_fewer_at_a_time() {
        // Names of 100 bytes each, against 250 bytes of names kept.
        let set = |tag: char, names: usize| People {
            names: (0..names)
                .map(|_| format!("{tag}{}", "x".repeat(99)))
                .collect(),
            ..People::default()
        };
        let mut cache = NamesCache::new(4, 250);
        let (a, b, c, huge) = (set('a', 1), set('b', 1), set('c', 1), set('h', 3));
        for p in [&a, &b] {
            cache.keep(p, NAMES_LIMIT, Arc::new(Names::Unmatchable));
        }
        assert_eq!(cache.kept.len(), 2, "200 bytes fit");
        cache.keep(&c, NAMES_LIMIT, Arc::new(Names::Unmatchable));
        let kept: Vec<&People> = cache.kept.iter().map(|(p, _, _)| p).collect();
        assert_eq!(kept, [&c, &b], "a, the oldest, no longer fits");
        cache.keep(&huge, NAMES_LIMIT, Arc::new(Names::Unmatchable));
        let kept: Vec<&People> = cache.kept.iter().map(|(p, _, _)| p).collect();
        assert_eq!(kept, [&huge], "the newest is kept, however large");
        cache.keep(&huge, NAMES_LIMIT, Arc::new(Names::Unmatchable));
        assert_eq!(cache.kept.len(), 1, "kept again, not twice");
    }

    #[test]
    fn a_thousand_texts_for_a_hundred_people_dont_build_their_names_each_time() {
        let people = People {
            host: Some("Hollis Quent".into()),
            names: (0..100)
                .map(|i| format!("Member{i:02} Surname{i:02}"))
                .collect(),
            agents: vec!["maple".into(), "otter".into()],
            ..People::default()
        };
        let filler = "The build on the staging branch passed after the retry; ".repeat(15);
        let before = BUILT.with(Cell::get);
        for i in 0..1000 {
            let text = format!(
                "{filler}Member{:02} Surname{:02} will check it.",
                i % 100,
                i % 100
            );
            assert!(text.len() > 850, "{}", text.len());
            let out = redact(&text, Level::Full, &people);
            assert!(!out.contains("Surname"), "{out}");
            assert!(out.ends_with("\u{E000}n20\u{E001} will check it."), "{out}");
        }
        // Other tests share the cache and can push this set out between two
        // texts, so a few more builds are allowed; one per text would be 1,000.
        assert!(BUILT.with(Cell::get) - before < 20);
    }

    #[test]
    fn names_that_cannot_be_matched_withhold_the_whole_text() {
        let mut hits = Vec::new();
        let text = "ask Dana Example";
        people_spans_within(text, &member_names(3), 1, &mut hits);
        assert_eq!(hits, vec![(0..text.len(), Kind::Withheld)]);
    }

    #[test]
    fn a_name_and_its_first_name_overlapping_become_one_placeholder() {
        let out = redact("Dana Example", Level::Full, &member_names(0));
        assert_eq!(out, "\u{E000}n12\u{E001}");
    }

    #[test]
    fn an_agent_mention_stays_and_an_empty_roster_entry_hides_nothing() {
        let mut people = member_names(0);
        people.names.push("@".into());
        people.names.push("  ".into());
        people.names.push("--".into());
        let text = "@otter and @Otter, with Dana, a@b and x--y";
        let dana = placeholder(Kind::Person, "Dana".len());
        assert_eq!(
            redact(text, Level::Full, &people),
            format!("@otter and @Otter, with {dana}, a@b and x--y")
        );
        // The member whose first name is an agent's is hidden by full name.
        let out = redact("Otter Fakename asked otter", Level::Full, &people);
        let full = placeholder(Kind::Person, "Otter Fakename".len());
        assert_eq!(out, format!("{full} asked otter"));
    }

    #[test]
    fn a_handle_named_whole_is_never_hidden_by_one_of_its_words() {
        let people = People {
            // An agent's name given whole is still the agent's.
            whole: vec!["yoke-old".into(), "maple".into()],
            ..people()
        };
        let out = redact(
            "@yoke-old and yoke-old on yoke-26fvy: yoke is fine; maple too",
            Level::Full,
            &people,
        );
        assert_eq!(
            out,
            format!(
                "@{0} and {0} on yoke-26fvy: yoke is fine; maple too",
                placeholder(Kind::Person, 8)
            )
        );
    }

    #[test]
    fn a_handle_of_several_words_is_hidden_however_they_are_joined() {
        let people = People {
            whole: vec![
                "priya.natarajan".into(),
                "yoke-old".into(),
                "hollis_q".into(),
            ],
            host: Some("Hollis Q".into()),
            ..people()
        };
        let hidden = placeholder(Kind::Person, "priya.natarajan".len());
        for said in [
            "Priya Natarajan",
            "priya_natarajan",
            "priya-natarajan",
            "@priya.natarajan",
        ] {
            let at = if said.starts_with('@') { "@" } else { "" };
            let out = redact(&format!("{said} said so"), Level::Full, &people);
            assert_eq!(out, format!("{at}{hidden} said so"), "{said}");
        }
        // An accented handle hides the plain spelling too.
        let accented = People {
            whole: vec!["zoë.smith".into()],
            ..self::people()
        };
        for said in ["Zoë Smith", "Zoe Smith", "zoe_smith"] {
            let out = redact(&format!("{said} said so"), Level::Full, &accented);
            assert_eq!(
                out,
                format!("{} said so", placeholder(Kind::Person, 9)),
                "{said}"
            );
        }
        // One of its words alone, a longer word and the host's own name stay.
        for said in ["yoke is fine", "yoke older", "Hollis Q said so"] {
            assert_eq!(redact(said, Level::Full, &people), said);
        }
    }

    #[test]
    fn a_handles_words_may_have_any_run_of_separators_between_them() {
        let people = People {
            whole: vec![
                "p.natarajan".into(),
                "ana--maria".into(),
                "tomas/reyes".into(),
            ],
            ..people()
        };
        for said in [
            "tomas-reyes",
            "P. Natarajan",
            "p  natarajan",
            "P\nNatarajan",
            "Ana Maria",
            "ana--maria",
        ] {
            let out = redact(&format!("{said} said so"), Level::Full, &people);
            let hidden = placeholder(Kind::Person, said.chars().count());
            assert_eq!(out, format!("{hidden} said so"), "{said:?}");
        }
    }

    #[test]
    fn a_handle_made_of_the_hosts_or_an_agents_name_hides_neither() {
        let people = People {
            host: Some("Hollis Quent".into()),
            agents: vec!["code-review".into()],
            whole: vec!["hollis_quent".into(), "code_review".into()],
            ..Default::default()
        };
        let said = "@hollis-quent and Hollis Quent asked code-review, a code review";
        assert_eq!(redact(said, Level::Full, &people), said);
        // Nor with the accents on either side left out.
        for (host, handle) in [
            ("Zoë Smith", "zoë.smith"),
            ("Zoë Smith", "zoe.smith"),
            ("Zoe Smith", "zoë.smith"),
        ] {
            let people = People {
                host: Some(host.into()),
                whole: vec![handle.into()],
                ..Default::default()
            };
            let said = "@zoe-smith, Zoe Smith and Zoë Smith";
            assert_eq!(redact(said, Level::Full, &people), said, "{handle}");
        }
    }

    #[test]
    fn a_handle_with_a_separator_at_its_edge_is_hidden_as_written() {
        let people = People {
            whole: vec!["_maple_".into(), "yoke_".into(), "priya.natarajan_".into()],
            ..Default::default()
        };
        for said in ["_maple_", "yoke_", "priya.natarajan_", "Priya Natarajan"] {
            let out = redact(&format!("{said} said so"), Level::Full, &people);
            let hidden = placeholder(Kind::Person, said.chars().count());
            assert_eq!(out, format!("{hidden} said so"), "{said}");
        }
        let said = "yoke and yoke-26fvy, by the maple";
        assert_eq!(redact(said, Level::Full, &people), said);
    }

    #[test]
    fn a_handle_that_runs_into_a_name_leaves_none_of_the_name_in_view() {
        let people = People {
            names: vec!["Martin Reyes".into()],
            whole: vec!["chris.martin".into()],
            ..Default::default()
        };
        for said in ["- Chris\n- Martin Reyes", "Chris Martin Reyes"] {
            let out = redact(said, Level::Full, &people);
            assert!(!out.contains("Reyes") && !out.contains("Chris"), "{out:?}");
        }
    }

    #[test]
    fn a_handle_is_hidden_as_written_whatever_its_letters_and_spaces() {
        for name in ["İpek.kaya", "İpek", "priya\u{85}n", "priya\u{1}n"] {
            let people = People {
                whole: vec![name.into()],
                ..Default::default()
            };
            let hidden = placeholder(Kind::Person, name.chars().count());
            assert_eq!(redact(name, Level::Full, &people), hidden, "{name:?}");
        }
    }

    #[test]
    fn a_handle_given_with_an_at_sign_is_hidden_like_one_without() {
        let people = People {
            whole: [
                "(_li.kim",
                "@_priya.natarajan",
                "_ana.reyes",
                "@maria",
                "@maria.lopez",
            ]
            .map(String::from)
            .to_vec(),
            ..Default::default()
        };
        for said in [
            "_li-kim",
            "_priya.natarajan",
            "_ana.reyes",
            "maria.lopez",
            "Maria Lopez",
            "maria",
        ] {
            let out = redact(&format!("ask @{said} now"), Level::Full, &people);
            let hidden = placeholder(Kind::Person, said.chars().count());
            assert_eq!(out, format!("ask @{hidden} now"), "{said}");
        }
    }

    #[test]
    fn people_who_share_a_word_are_each_hidden_where_they_run_together() {
        let (a, b) = ("chris.martin".to_string(), "martin.reyes".to_string());
        let handles = People {
            whole: vec![a, b],
            ..Default::default()
        };
        let names = People {
            names: vec!["Chris Martin".into(), "Martin Reyes".into()],
            ..Default::default()
        };
        for people in [handles, names] {
            let out = redact("so Chris Martin Reyes said", Level::Full, &people);
            assert_eq!(out, format!("so {} said", placeholder(Kind::Person, 18)));
        }
    }

    #[test]
    fn a_handle_costs_one_form_however_its_words_can_be_joined() {
        let people = People {
            whole: (0..200).map(|i| format!("first{i}.last{i}")).collect(),
            ..Default::default()
        };
        assert_eq!(whole_forms(&people).len(), 200);
    }

    #[test]
    fn a_name_ending_in_punctuation_is_hidden_whole() {
        let mut people = member_names(0);
        people.names.push("Rowan Fakename Jr.".into());
        let out = redact("Rowan Fakename Jr. said so", Level::Full, &people);
        let whole = placeholder(Kind::Person, "Rowan Fakename Jr.".len());
        assert_eq!(out, format!("{whole} said so"));
        // A form that starts with a word character still needs a boundary.
        let out = redact("Danaher and (Dana)", Level::Full, &people);
        let dana = placeholder(Kind::Person, "Dana".len());
        assert_eq!(out, format!("Danaher and ({dana})"));
        // Edges that aren't word characters to the regex: `@` and `²`.
        for name in ["@Rowan Fakename", "Rowan Fakename²"] {
            people.names = vec![name.into()];
            let out = redact(&format!("{name} said so"), Level::Full, &people);
            let whole = placeholder(Kind::Person, name.chars().count());
            assert_eq!(out, format!("{whole} said so"), "{name}");
        }
    }

    #[test]
    fn none_changes_nothing() {
        let text = "Mail dana@example.com with ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
        assert_eq!(redact(text, Level::None, &people()), text);
    }
}
