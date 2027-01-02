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
//! one) is left out or ends a word, whole and in the stretches between them. A
//! terminal's code, such as a colour's, is also read as one unseen character, and a
//! written-out line break or tab (`\n`) also as a space. Some codes, copied out, look like the start
//! of a word, so they are read as both. Each
//! span is mapped back to the original and covers every character between its ends.
//! Known limit: on a line with more than `GAPS_READ` gaps, a key that has a format
//! character both inside it and right beside it, or one of the last kind in both
//! places, can still show. A terminal's code counts as one of the last kind.

use crate::secrets;
use regex::{Captures, Regex, RegexBuilder};
use std::borrow::Cow;
use std::collections::{HashSet, VecDeque};
use std::net::Ipv6Addr;
use std::ops::Range;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};
use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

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
/// `yoke old`, but neither `yoke` nor `yoke-26fvy`), and an email address by what
/// is before its `@` too; the host's own name and the agents' names are not. A
/// name is found whatever its case, accents or letter width.
/// Known limit: a handle that is also an ordinary phrase (`code-review`) hides
/// the phrase, as nothing tells it from a person's `first-last`, unless an agent
/// has that name.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct People {
    pub host: Option<String>,
    pub names: Vec<String>,
    pub agents: Vec<String>,
    pub whole: Vec<String>,
}

impl People {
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
    if level == Level::None {
        return Vec::new();
    }
    let broken = written_breaks(text);
    let mut hits = Vec::new();
    for text in std::iter::once(text).chain(broken.as_deref()) {
        hits.extend(read(text, level, people));
        if let Some((coded, map)) = terminal_codes(text) {
            hits.extend(
                read(&coded, level, people)
                    .into_iter()
                    .map(|(r, kind)| (map[r.start].start..map[r.end - 1].end, kind)),
            );
        }
    }
    hits.extend(tag_runs(text).into_iter().map(|r| (r, Kind::Withheld)));
    let mut before = None;
    for doubt in Doubt::ALL {
        let (rarer, doubtful) = rarer_codes(text, doubt);
        // Text with the same codes either way, as most has, is read once. The others are worked out
        // again, not kept: each takes many times the text's memory, which the relay has little of.
        let rarer = rarer.filter(|rarer| {
            terminal_codes(text).as_ref() != Some(rarer)
                && before.is_none_or(|doubt| rarer_codes(text, doubt).0.as_ref() != Some(rarer))
        });
        before = Some(doubt);
        let untitled = rarer.as_ref().and_then(|rarer| without_titles(text, rarer));
        for (coded, map) in [rarer, untitled].into_iter().flatten() {
            hits.extend(
                read(&coded, level, people)
                    .into_iter()
                    .map(|(r, kind)| (map[r.start].start..map[r.end - 1].end, kind)),
            );
        }
        if !doubtful {
            break;
        }
    }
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

/// What [`terminal_codes`] reads a code as. One of `is_other`: a line of many control characters is
/// hidden whole, and one of many colours is ordinary.
pub(crate) const CODE_READ_AS: char = '\u{FFF0}';

/// `text` with each whole terminal code in it, a colour's `ESC [31m` say, as one unseen character, and
/// for each byte the bytes of `text` it stands for. None without a code. Read as it is written, a code
/// ends in a letter, which joins the word after it.
pub(crate) fn terminal_codes(text: &str) -> Option<(String, Vec<Range<usize>>)> {
    // `ESC (B`, which names a character set, is half of what `tput sgr0` writes to end a colour. The
    // escape can be written out, as JSON, source code and `cat -v` do, and a copy can lose it: then
    // only a colour counts, with the `[K` that `grep --color` writes after each.
    static CODE: LazyLock<Regex> = LazyLock::new(|| {
        re(
            r"(?x) (?: (?: \x1b | \\+ (?: u001[bB] | u\{1[bB]\} | x1[bB] | 0?33 | [eE] ) | \^\[ )
                       (?: \[ [0-?]* [\x20-/]* [@-Z\\-~] | [()*+] [0-9A-Z] )
                     | (?: \x{9b} | \\+ (?: u009[bB] | u\{9[bB]\} | x9[bB] ) ) [0-?]* [\x20-/]* [@-Z\\-~]
                     | (?: \(B )? \[ [0-9;]* m )
                   (?: \[ [0-2]? K )*",
        )
    });
    let mut coded = String::with_capacity(text.len());
    let mut map = Vec::with_capacity(text.len());
    let mut at = 0;
    for code in CODE.find_iter(text) {
        coded.push_str(&text[at..code.start()]);
        map.extend((at..code.start()).map(|b| b..b + 1));
        coded.push(CODE_READ_AS);
        map.extend(std::iter::repeat_n(code.range(), CODE_READ_AS.len_utf8()));
        at = code.end();
    }
    if at == 0 {
        return None;
    }
    coded.push_str(&text[at..]);
    map.extend((at..text.len()).map(|b| b..b + 1));
    Some((coded, map))
}

/// `text` with each line break and tab that is written out, as JSON and escaped logs do, as spaces of
/// the same length in bytes. None without one. Read as it is written, its letter joins the word after it.
fn written_breaks(text: &str) -> Option<String> {
    static BREAK: LazyLock<Regex> = LazyLock::new(|| re(r"\\+[nrt]"));
    // A line break ends in a no-break space, which is two bytes and joins no address or setting.
    let spaces = |c: &Captures| match c[0].len() {
        len if c[0].ends_with('t') => " ".repeat(len),
        len => format!("{}\u{A0}", " ".repeat(len - 2)),
    };
    match BREAK.replace_all(text, spaces) {
        Cow::Owned(broken) => Some(broken),
        Cow::Borrowed(_) => None,
    }
}

/// What the detectors find in `text` however its unseen characters are read, as byte ranges of it.
fn read(text: &str, level: Level, people: &People) -> Vec<(Range<usize>, Kind)> {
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
            // Only where all of them fit, so that none of those above goes for a rarer one.
            let every = every_gap(line);
            if every.len() <= GAPS_READ {
                gaps = every;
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
    hits
}

/// Text with each code in it as one character, and for each byte the bytes it stands for.
type Coded = (String, Vec<Range<usize>>);

/// What [`rarer_codes`] takes for words, of what can be a code or one. Each hides what another
/// misses, so text is read in every one of these ways.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Doubt {
    /// Nothing: whatever can be a code is one.
    Nothing,
    /// A bell with no title open, as in `config\auth`.
    Bells,
    /// That, an erased line or a move to the line's start whose escape is lost, as in `map[Key`, and
    /// whatever in a title is written otherwise than its own ends, as in `C:\apps`.
    Words,
}

impl Doubt {
    const ALL: [Doubt; 3] = [Doubt::Nothing, Doubt::Bells, Doubt::Words];
}

/// As [`terminal_codes`], with the rarer ways a code is written, and both ends of a window's title and of
/// a link. Some of those start a word too, `\auth` or `[Key]`, which loses its first letters here unless
/// `doubt` takes it for one, so this is read as well as `terminal_codes`, never in its place. Also
/// whether another `doubt` could read `text` otherwise.
fn rarer_codes(text: &str, doubt: Doubt) -> (Option<Coded>, bool) {
    // The escape as JSON, source code, `cat -v`, `less` and a link's address write it. A copy can lose
    // it: then only what tools write most counts, a colour, an erased line and a move to the line's
    // start.
    const ESCAPE: &str = r"(?: \x1b | \x{241b} | ESC | \^\[ | %1[bB]
        | \\+ (?: u001[bB] | U0000001[bB] | x1[bB] | [ux]\{0*1[bB]\} | 0{0,2}33 | [eE] ) )";
    const EIGHT_BIT: &str = r"\\+ (?: u009[bB] | u\{9[bB]\} | x9[bB] )";
    static STARTS_CODE: LazyLock<Regex> = LazyLock::new(|| {
        re(&format!(
            r"(?x) ^ (?: {ESCAPE} [\[\]()*+\\] | {EIGHT_BIT} )"
        ))
    });
    const BELL: &str = r"(?: \x07 | \x{2407} | \^G | %07
        | \\+ (?: u0007 | U00000007 | x07 | [ux]\{0*7\} | 0{0,2}7 | a ) )";
    // A bell in a title, its other ends, or what it can't reach past.
    static BELL_OR_STOP: LazyLock<Regex> = LazyLock::new(|| {
        re(&format!(
            r"(?x) (?P<bell> {BELL} )
                 | (?P<end> {ESCAPE} (?: \\ | %5[cC] ) | \x{{9c}} | \\+ (?: u009[cC] | u\{{9[cC]\}} | x9[cC] ) )
                 | \n | {ESCAPE} (?: [\[\]()*+] | %5[bBdD] ) | \x{{9b}} | {EIGHT_BIT}"
        ))
    });
    static CODE: LazyLock<Regex> = LazyLock::new(|| {
        // A window's title and a link hold text of their own, up to a bell or an escape and a backslash.
        re(&format!(
            r"(?x) (?P<open> {ESCAPE} (?: \] | %5[dD] ) [0-9]+ (?: ; | %3[bB] ) )
                 | (?P<close> (?P<bell> {BELL} ) | %1[bB]%5[cC] | (?P<escape> {ESCAPE} ) (?P<slashes> \\+ ) )
                 | (?P<eight_bit_close> \x{{9c}} | \\+ (?: u009[cC] | u\{{9[cC]\}} | x9[cC] ) )
                 | {ESCAPE} (?: \[ [0-?]* [\x20-/]* [@-Z\\-~] | [()*+] [0-9A-Z] )
                 | %1[bB] (?: (?: \[ | %5[bB] ) (?: [0-?] | %3[a-fA-F] )* (?: [\x20-/] | %2[0-9a-fA-F] )* [@-Z\\-~] | %2[89abAB] [0-9A-Z] )
                 | (?: \x{{9b}} | {EIGHT_BIT} ) [0-?]* [\x20-/]* [@-Z\\-~]
                 | (?P<bare> (?: \(B )? \[ [0-9;]* m (?: \(B )? | (?P<word> \[ (?: [0-2]? K | 1G ) ) )"
        ))
    });
    let mut coded = String::with_capacity(text.len());
    let mut map = Vec::with_capacity(text.len());
    let mut at = 0;
    let mut read_as_one = |code: Range<usize>| {
        coded.push_str(&text[at..code.start]);
        map.extend((at..code.start).map(|b| b..b + 1));
        coded.push(CODE_READ_AS);
        at = code.end;
        map.extend(std::iter::repeat_n(code, CODE_READ_AS.len_utf8()));
    };
    let mut doubtful = false;
    // A title's start, and where the first bell that isn't just a word in it can be.
    let (mut open, mut from): (Option<(Range<usize>, usize)>, usize) = (None, 0);
    while let Some(found) = CODE.captures_at(text, from) {
        let mut code = found.get(0).map_or(0..0, |m| m.range());
        // A title doesn't go on past its line.
        if text[from..code.start].contains('\n') {
            open = None;
        }
        if let (Some(escape), Some(slashes)) = (found.name("escape"), found.name("slashes")) {
            // Written out, one backslash is as many as the escape has, twice that where its own were not
            // counted in. Any more start the next code or a word.
            let own = escape.as_str().bytes().take_while(|b| *b == b'\\').count();
            let one = own.max(1);
            let next = STARTS_CODE.is_match(&text[slashes.start()..]);
            code.end = escape.end()
                + match slashes.len() {
                    n if n > 2 * one || (n == 2 * one && !next) => 2 * one,
                    n if n == 2 * one || (n == one && !next) => one,
                    _ => {
                        from = escape.end();
                        continue;
                    }
                };
        }
        from = code.end;
        let written = &text[code.clone()];
        let bell = found.name("bell").is_some();
        doubtful |= (bell && written != "\u{7}")
            || found.name("eight_bit_close").is_some()
            || found.name("word").is_some()
            || (open.is_some() && found.name("bare").is_some());
        let a_word = match &open {
            _ if found.name("eight_bit_close").is_some() => {
                doubt == Doubt::Nothing || open.is_none()
            }
            None if bell => doubt != Doubt::Nothing,
            None => doubt == Doubt::Words && found.name("word").is_some(),
            Some((_, bells)) if bell => written != "\u{7}" && code.start < *bells,
            Some(_) => doubt == Doubt::Words && found.name("bare").is_some(),
        };
        if a_word {
            continue;
        }
        // Another code before its end cuts a title short: what follows is on the screen.
        let title = open.take();
        if found.name("open").is_some() {
            let bells = match doubt {
                // A bell written out can look like a word or a folder in it, so its end is taken to be
                // the last that doesn't, or else the last. Where that is wrong, as with a path after
                // the title that ends in `\a`, a key the title splits can show.
                Doubt::Words => {
                    let (mut last, mut sure) = (0, None);
                    for found in BELL_OR_STOP.captures_iter(&text[code.end..]) {
                        let at = found.get(0).map_or(0..0, |m| m.range());
                        let (start, after) = (code.end + at.start, &text[code.end + at.end..]);
                        if found.name("bell").is_some() && !text[start..].starts_with('\u{7}') {
                            last = start;
                            let word = |c: char| c.is_ascii_lowercase() || matches!(c, '\\' | '/');
                            if !after.starts_with(word) || STARTS_CODE.is_match(after) {
                                sure = Some(start);
                            }
                            continue;
                        }
                        if found.name("end").or(found.name("bell")).is_some() {
                            sure = Some(start);
                        }
                        break;
                    }
                    sure.unwrap_or(last)
                }
                _ => 0,
            };
            open = Some((code, bells));
            continue;
        }
        if found.name("close").is_some() || found.name("eight_bit_close").is_some() {
            // Its text stays: it can hold a secret, or be the value of the label before it. `without_titles`
            // leaves it out.
            if let Some((title, _)) = title {
                read_as_one(title);
            }
        }
        read_as_one(code);
    }
    if at == 0 {
        return (None, doubtful);
    }
    coded.push_str(&text[at..]);
    map.extend((at..text.len()).map(|b| b..b + 1));
    (Some((coded, map)), doubtful)
}

/// What [`rarer_codes`] makes of `text`, with each window's title and link's address left out along with
/// its two ends, since one can split a key. None without one.
fn without_titles(
    text: &str,
    (coded, map): &(String, Vec<Range<usize>>),
) -> Option<(String, Vec<Range<usize>>)> {
    // No other code ends so.
    let opens = |code: &str| [";", "%3b", "%3B"].iter().any(|end| code.ends_with(end));
    let mut left = String::with_capacity(coded.len());
    let mut went = Vec::with_capacity(coded.len());
    let (mut in_title, mut found) = (false, false);
    for (at, c) in coded.char_indices() {
        // Each byte of a code stands for all of it; `text` can hold the same character itself.
        let code = c == CODE_READ_AS && map[at] == map[at + 1];
        if !in_title && code && opens(&text[map[at].clone()]) {
            (in_title, found) = (true, true);
        } else if code || !in_title {
            in_title = false;
            left.push(c);
            went.extend_from_slice(&map[at..at + c.len_utf8()]);
        }
    }
    found.then_some((left, went))
}

/// The most gaps a line may have to be read between every two of them, so what
/// reading a line costs stays bounded. One with more that hold a control
/// character is hidden whole.
const GAPS_READ: usize = 8;

/// Where `line` has unseen characters that dropping would join to a letter,
/// digit or `_` after them, or to a phone number's `+` or `(` with a digit after
/// it, and whether a control character is among them. Those
/// without one count only before an ASCII one, as some scripts have them between
/// letters. A terminal's colour code as it is written isn't one: its `[` already
/// ends a word.
fn gaps(line: &str) -> Vec<(Range<usize>, bool)> {
    let mut out = Vec::new();
    let mut run: Option<(usize, bool)> = None;
    let mut before = false;
    for (at, c) in line.char_indices() {
        if is_invisible(c) {
            let (start, control) = run.unwrap_or((at, false));
            run = Some((start, control || is_control(c)));
            continue;
        }
        if let Some((start, control)) = run.take() {
            let joins = c == '_'
                || c.is_ascii_alphanumeric()
                || (control && c.is_alphanumeric())
                || (matches!(c, '+' | '(')
                    && line[at + 1..].starts_with(|d: char| d.is_ascii_digit()));
            if before && joins {
                out.push((start..at, control));
            }
        }
        before = !c.is_whitespace();
    }
    out
}

/// What `gaps` finds in `line`, and the rarer places where unseen characters can stand between a
/// phone number, a name, an address or a setting and what is beside it: before a letter of any
/// script, before a number's `+` or `(` whatever follows that, and, after a space, where one of
/// them may show, as an icon does, beside a control character.
fn every_gap(line: &str) -> Vec<(Range<usize>, bool)> {
    let mut out = Vec::new();
    let mut run: Option<usize> = None;
    let mut before = false;
    for (at, c) in line.char_indices() {
        if is_invisible(c) {
            run.get_or_insert(at);
            continue;
        }
        if let Some(start) = run.take() {
            let unseen = &line[start..at];
            let shows = before || (unseen.contains(is_other) && unseen.contains(is_control));
            if shows && (c.is_alphanumeric() || matches!(c, '_' | '+' | '(')) {
                out.push((start..at, unseen.contains(is_control)));
            }
        }
        before = !c.is_whitespace();
    }
    out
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

pub(crate) fn is_invisible(c: char) -> bool {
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
            r#"(?i)(?P<pre>[?&#;])?(?P<k>[\w.-]*(?:key|token|secret|password|passwd|pwd|auth|credential|dsn|private)[\w.-]*)["']?[ \t]*[:=][ \t]*(?:"(?P<q>(?:[^"\\\r\n]|\\.)+)"|'(?P<s>(?:[^'\\\r\n]|\\.)+)'|(?P<v>[^\s:]))"#,
        )
    });
    for regex in [&*LINE, &*INLINE] {
        for caps in regex.captures_iter(text) {
            if let Some(r) = group(&caps, &["v"]) {
                hits.push((r, Kind::Env));
            }
        }
    }
    env_after_written_breaks(text, hits);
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
        // The next search starts where this one's hidden value ends, so a second
        // credential on the line is still found.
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
            // anywhere else it is the rest of the line, spaces and all. The pattern
            // takes only its first character, so no part of a line is read again
            // for the next setting on it.
            let value = &text[r.start..];
            let end = if caps.name("pre").is_some() {
                value.find(|c: char| c.is_whitespace() || "&#\"'<>`".contains(c))
            } else {
                value.find(['\r', '\n'])
            };
            r.end = r.start + value[..end.unwrap_or(value.len())].trim_end().len();
        }
        at = at.max(r.end);
        hits.push((r, Kind::Env));
    }
}

/// `env`'s settings on a line of their own, for one that starts after a written-out line break: its
/// value ends at the next break, real or written out. Backslashes in the value, as in a Windows
/// path, are written with twice as many as that first break has: what they leave over is a break's.
fn env_after_written_breaks(text: &str, hits: &mut Vec<(Range<usize>, Kind)>) {
    static SETTING: LazyLock<Regex> = LazyLock::new(|| {
        // The pattern takes only the value's first character, so no part of a line is read again for
        // the next setting on it.
        re(
            r"(?P<b>\\+)[nr](?:[ \t]|\\+t)*(?:export(?:[ \t]|\\+t)+)?(?:[A-Z][A-Z0-9_]*(?:[ \t]|\\+t)*=|[A-Z][A-Z0-9]*_[A-Z0-9_]*(?:[ \t]|\\+t)*:)[ \t]*(?P<v>[^\s])",
        )
    });
    static END: LazyLock<Regex> = LazyLock::new(|| re(r"\\+[nr]|[\r\n]"));
    let mut at = 0;
    while let Some(caps) = SETTING.captures_at(text, at) {
        let start = caps.name("v").map_or(text.len(), |v| v.start());
        // Written once, twice or more times over, a break has 1, 2, 4 and so on. Any more here are the
        // line before's own.
        let depth = 1 << caps["b"].len().trailing_zeros();
        let end = END
            .find_iter(&text[start..])
            .find_map(|e| match (e.len() - 1) % (2 * depth) {
                0 if e.len() > 1 => None,
                over if over > depth => None,
                over => Some(start + e.end() - 1 - over),
            })
            .unwrap_or(text.len());
        at = start;
        let value = text[start..end].trim_end();
        if !value.is_empty() {
            hits.push((start..start + value.len(), Kind::Env));
            at += value.len();
        }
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
        // Counted once: trimming takes no `(`.
        let opened = url.matches('(').count();
        let mut closed = url.matches(')').count();
        loop {
            let trimmed =
                url.trim_end_matches(['.', ',', ';', ':', '!', '?', '*', '_', '\'', '"', ']', '}']);
            let trimmed = match trimmed.strip_suffix(')') {
                Some(t) if opened < closed => {
                    closed -= 1;
                    t
                }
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

/// Known people's full names and first names, matched without case, accents or
/// letter width at word boundaries, `@mentions` included. A span that is
/// exactly an agent's name is not a person.
fn people_spans(text: &str, people: &People, hits: &mut Vec<(Range<usize>, Kind)>) {
    people_spans_within(text, people, NAMES_LIMIT, hits);
}

/// The compiled size one names pattern may take (the `regex` crate's default).
const NAMES_LIMIT: usize = 10 * (1 << 20);

/// Stands in a name's form for any run of the characters that join a handle's
/// words, so `first.last` is one form and also finds that full name. No folded
/// name holds one of its own.
const JOINT: char = '\u{1}';

/// The zero-width non-joiner and joiner: part of a word in the scripts that use them, such as
/// Persian, and often typed as a space or left out.
const JOINERS: [char; 2] = ['\u{200C}', '\u{200D}'];

/// Stands in a name's form for a joiner, and finds nothing or what `JOINT` does. No folded name
/// holds one of its own.
const GAP: char = '\u{2}';

/// Stands in a folded text for a control character, which shows as nothing or as
/// a gap: it may be anywhere in a name, inside a word or between two.
const SPLIT: char = '\u{1}';

/// Whether `c` can stand between a handle's words.
fn joins(c: char) -> bool {
    c.is_whitespace() || matches!(c, '.' | '_' | '-')
}

/// A control character that isn't a space or a line break.
fn is_unseen(c: char) -> bool {
    c.is_control() && !c.is_whitespace()
}

/// Text as names are matched in it, with where each of its bytes came from.
struct Folded {
    text: String,
    starts: Vec<usize>,
    ends: Vec<usize>,
}

/// `text` in lowercase, with accents gone from Latin letters and full-width and
/// other compatibility letters as plain ones, however it was composed. Each run
/// of control characters becomes one `SPLIT`.
fn fold(text: &str) -> Folded {
    let mut out = Folded {
        text: String::with_capacity(text.len()),
        starts: Vec::with_capacity(text.len()),
        ends: Vec::with_capacity(text.len()),
    };
    // Letters that `mention_key` also writes plain, and the curly apostrophe; no
    // decomposition does.
    let plain = |c: char| match c {
        'ł' => 'l',
        'ø' => 'o',
        'đ' => 'd',
        'ς' => 'σ',
        '\u{2019}' => '\'',
        c => c,
    };
    let mut after_latin = false;
    for (at, c) in text.char_indices() {
        let end = at + c.len_utf8();
        if is_unseen(c) {
            if out.text.ends_with(SPLIT) {
                *out.ends.last_mut().expect("a byte for each in the text") = end;
            } else {
                out.text.push(SPLIT);
                out.starts.push(at);
                out.ends.push(end);
            }
            continue;
        }
        for d in std::iter::once(c).nfkd() {
            if is_combining_mark(d) && after_latin {
                // Part of the letter before it, so hidden with it.
                if let Some(last) = out.ends.last_mut() {
                    *last = end;
                }
                continue;
            }
            // A joiner doesn't part a letter from its accent.
            after_latin = matches!(d, 'A'..='Z' | 'a'..='z' | '\u{C0}'..='\u{24F}' | '\u{1E00}'..='\u{1EFF}')
                || after_latin && JOINERS.contains(&d);
            for l in d.to_lowercase().map(plain) {
                out.text.push(l);
                out.starts.resize(out.text.len(), at);
                out.ends.resize(out.text.len(), end);
            }
        }
    }
    out
}

/// A name folded as the text it is looked for in, without the `@` of a mention.
fn folded(name: &str) -> String {
    let name = fold(name).text.replace(SPLIT, "");
    name.trim().trim_start_matches('@').trim().to_string()
}

/// `name`'s words with `JOINT` between them.
fn joined(name: &str) -> String {
    name.split(joins)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(JOINT.encode_utf8(&mut [0; 4]))
}

fn several(form: &str) -> bool {
    form.contains(JOINT)
}

/// The forms of one folded name, whole: its words joined any way. One word stays
/// as written, and so does a sign at an edge: `yoke_` isn't `yoke`.
fn forms_of(name: &str) -> Vec<String> {
    let mut forms = Vec::new();
    // As an @mention, which leaves out signs such as the `/` in `first/last`.
    let mention = crate::mention::handles(name)
        .into_iter()
        .next()
        .unwrap_or_default();
    for written in [name, &mention] {
        let words = joined(written);
        if several(&words) {
            // An underscore at an edge is part of the word it touches, so the words alone
            // aren't found beside it.
            let tail = written.trim_end_matches('_');
            let lead = &tail[..tail.len() - tail.trim_start_matches('_').len()];
            let trail = &written[tail.len()..];
            if !lead.is_empty() || !trail.is_empty() {
                forms.push(format!("{lead}{words}{trail}"));
            }
            forms.push(words);
        }
    }
    let edge = |c: Option<char>| c.is_none_or(|c| !c.is_alphanumeric());
    if !several(&joined(name)) || edge(name.chars().next()) || edge(name.chars().next_back()) {
        forms.push(name.to_string());
        // `yoke-` as a mention is the bare word.
        if !several(&joined(&mention)) && !name.starts_with(joins) && !name.ends_with(joins) {
            forms.push(mention);
        }
    }
    forms
}

/// What an email address says of who has it: `first.last` of `first.last+tag@example.com`.
fn mailbox(name: &str) -> Option<&str> {
    let (local, domain) = name.split_once('@')?;
    let local = local.split('+').next()?;
    let address = !local.is_empty()
        && domain.contains('.')
        && !name.contains(char::is_whitespace)
        && !domain.contains('@');
    address.then_some(local)
}

/// The forms of the known people's names to hide: each full name and first
/// name.
fn name_forms(people: &People) -> Vec<String> {
    let mut forms: Vec<String> = Vec::new();
    for name in &people.names {
        if people.is_host(name) {
            continue;
        }
        let bare = folded(name);
        forms.extend(forms_of(&bare));
        if let Some(local) = mailbox(&bare) {
            forms.extend(forms_of(local));
        }
        if let Some(first) = bare.split_whitespace().next() {
            forms.push(first.to_string());
        }
        // How the thread writes them as an @mention: "Zoë Smith" is `zoe-smith` and `zoe`.
        forms.extend(crate::mention::handles(&bare).into_iter().skip(1));
        // As written too, so an `@` that is part of the name goes with it.
        let written = fold(name).text.replace(SPLIT, "");
        if written.trim_start().starts_with('@') {
            forms.push(written.trim().to_string());
        }
    }
    distinct(forms, people)
}

/// The forms of `whole` to hide: each with its words joined any way.
fn whole_forms(people: &People) -> Vec<String> {
    let mut forms: Vec<String> = Vec::new();
    // A handle of several words that are the host's or an agent's name is theirs.
    let kept: HashSet<String> = shown_names(people).collect();
    for name in &people.whole {
        let bare = folded(name);
        for name in std::iter::once(bare.as_str()).chain(mailbox(&bare)) {
            let of = forms_of(name);
            if !of.iter().any(|f| several(f) && kept.contains(f)) {
                forms.extend(of);
            }
        }
    }
    distinct(forms, people)
}

/// The host's and the agents' names, each as its words and as its mention's.
fn shown_names(people: &People) -> impl Iterator<Item = String> + '_ {
    people.host.iter().chain(&people.agents).flat_map(|n| {
        let name = folded(n);
        let mention = crate::mention::handles(&name).into_iter().next();
        [joined(&name), joined(&mention.unwrap_or_default())]
    })
}

/// The names that hold unseen characters, as a text without those spells them: with nothing in
/// their place, as some join two parts of one word, and with one space for each run, as some
/// stand between two words. The host's and the agents' own such spellings count as theirs.
/// Joiners stay in `names` and `whole`, for `gapped`, but for those at an edge, which would hide
/// the `@` of a mention from `folded`.
/// Known limit: a name with unseen characters of both uses isn't found with each written its way.
fn respelled(people: &People) -> People {
    let unseen = |names: &[String]| -> Vec<String> {
        let held = names.iter().filter(|n| n.contains(is_invisible));
        held.cloned().collect()
    };
    let other = |c| is_invisible(c) && !JOINERS.contains(&c);
    let trim = |n: String| {
        n.trim_matches(|c: char| c.is_whitespace() || JOINERS.contains(&c))
            .to_string()
    };
    let bare = |n: &String| trim(n.replace(other, ""));
    let spaced = |n: &String| {
        let words = n.split(other).filter(|w| !w.is_empty());
        trim(words.collect::<Vec<_>>().join(" "))
    };
    let both = |n: &String| [bare(n), spaced(n)];
    let mut more = People {
        host: people.host.clone(),
        agents: people.agents.clone(),
        names: unseen(&people.names).iter().map(bare).collect(),
        whole: unseen(&people.whole).iter().flat_map(both).collect(),
    };
    let own = people.host.iter().chain(&people.agents).flat_map(both);
    more.agents.extend(own.map(|n| n.replace(JOINERS, "")));
    for name in unseen(&people.names).iter().map(spaced) {
        let first = folded(&name);
        let first = first.split_whitespace().next().unwrap_or_default();
        // `A lex` has no first name to hide: that would hide every `a`.
        if first.chars().filter(|c| c.is_alphanumeric()).count() > 1 {
            more.names.push(name);
        } else {
            more.whole.push(name);
        }
    }
    more
}

/// The `forms` of `respelled` people with a `GAP` for each joiner, so a name is found with a space
/// there, with nothing, or with some of each. Neither part alone is a form, so a short one hides no
/// ordinary word. One that could then read as the host's or an agent's name has nothing there.
fn gapped(forms: Vec<String>, more: &People) -> Vec<String> {
    static RUN: LazyLock<Regex> = LazyLock::new(|| re(r"[\x01\u{200C}\u{200D}]+"));
    let run = |f: &str| f.replace(|c| joins(c) || c == JOINT || JOINERS.contains(&c), "");
    let own = more.host.iter().chain(&more.agents);
    let own: HashSet<String> = own.map(|n| run(&folded(n))).collect();
    let gap = |f: String| {
        let theirs = own.contains(&run(&f));
        let gap = if theirs { String::new() } else { GAP.into() };
        // At an edge, or after nothing but signs, one parts no word, and a gap there would match
        // from each sign of a long run.
        let put = |c: &Captures| {
            let m = c.get_match();
            match m.as_str().contains(JOINT) {
                _ if run(&f[..m.start()]).is_empty() || m.end() == f.len() => String::new(),
                true => JOINT.into(),
                false => gap.clone(),
            }
        };
        RUN.replace_all(&f, put).into_owned()
    };
    distinct(forms.into_iter().map(gap).collect(), more)
}

/// `forms`, longest first, without the host's or an agent's, without
/// duplicates and without any that hold no letter or digit.
fn distinct(mut forms: Vec<String>, people: &People) -> Vec<String> {
    // With its words joined and its edges kept, so `yoke_` isn't the agent `yoke`.
    let key = |f: &str| {
        let inner = f.trim_matches(|c| joins(c) || c == JOINT);
        let at = f.find(inner).unwrap_or(0);
        let words = joined(&inner.replace(JOINT, " "));
        format!("{}{words}{}", &f[..at], &f[at + inner.len()..])
    };
    let shown: HashSet<String> = people
        .host
        .iter()
        .chain(&people.agents)
        .map(|n| key(&folded(n)))
        .collect();
    forms.retain(|f| f.chars().any(char::is_alphanumeric) && !shown.contains(&key(f)));
    forms.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    forms.dedup();
    forms
}

/// One case-insensitive, word-bounded pattern for `forms`, within `limit`; with
/// `split`, one that finds them whatever `SPLIT`s a text has in them.
fn names_pattern(forms: &[String], limit: usize, split: bool) -> Result<Regex, regex::Error> {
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
            let form = if split {
                let each: Vec<String> = f
                    .chars()
                    .map(|c| match c {
                        JOINT => r"[\s\x01._-]+".into(),
                        GAP => r"[\s\x01._-]*".into(),
                        c => regex::escape(c.encode_utf8(&mut [0; 4])),
                    })
                    .collect();
                each.join(r"\x01?")
            } else {
                let form = regex::escape(f).replace(JOINT, r"[\s._-]+");
                form.replace(GAP, r"[\s._-]*")
            };
            format!("{start}{form}{end}")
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
    // Patterns that allow for control characters are larger and rarely needed, so
    // they are built, and kept, apart.
    let split = text.contains(is_unseen);
    let cache = if split { &SPLIT_NAMES } else { &NAMES };
    let kept = || cache.lock().unwrap_or_else(PoisonError::into_inner);
    let found = kept().find(people, limit);
    // Built outside the lock: a large set takes a while, and other threads
    // may be redacting for other people meanwhile.
    let names = found.unwrap_or_else(|| {
        let built = Arc::new(names(people, limit, split));
        kept().keep(people, limit, Arc::clone(&built));
        built
    });
    let Names::Patterns(patterns) = &*names else {
        hits.push((0..text.len(), Kind::Withheld));
        return;
    };
    let text = fold(text);
    for r in patterns.find(&text.text) {
        hits.push((text.starts[r.start]..text.ends[r.end - 1], Kind::Person));
    }
}

/// What finds one set of people's names in a text.
enum Names {
    Patterns(Patterns),
    /// The names can't be matched, so every text is withheld whole.
    Unmatchable,
}

/// The patterns to search a folded text with; none when there is no name to hide.
#[derive(Default)]
struct Patterns {
    names: Vec<Regex>,
    whole: Vec<Regex>,
    /// The host's and the agents' names of several words, which a handle that is
    /// only part of one leaves in view.
    shown: Vec<Regex>,
}

impl Patterns {
    fn find(&self, text: &str) -> Vec<Range<usize>> {
        let mut found = matches(&self.names, text);
        let mut whole = matches(&self.whole, text);
        if !whole.is_empty() {
            // By start, each with the furthest any up to it reaches, so a long text full of
            // both takes no longer than its length allows.
            let mut shown = matches(&self.shown, text);
            shown.sort_by_key(|s| s.start);
            let mut reach = 0;
            for s in &mut shown {
                reach = reach.max(s.end);
                s.end = reach;
            }
            whole.retain(|w| {
                let before = shown.partition_point(|s| s.start <= w.start);
                before == 0 || shown[before - 1].end < w.end
            });
        }
        found.extend(whole);
        found
    }
}

/// Every match of each of `regexes`, overlapping ones included: each search goes
/// on from just after the last match's start, not its end, since two people who
/// share a word can run together. `spans` merges what overlaps.
fn matches(regexes: &[Regex], text: &str) -> Vec<Range<usize>> {
    let mut found = Vec::new();
    for regex in regexes {
        let mut at = 0;
        while let Some(m) = regex.find_at(text, at) {
            found.push(m.range());
            at = m.start() + text[m.start()..].chars().next().map_or(1, char::len_utf8);
        }
    }
    found
}

/// Builds the patterns for `people`'s names, each kind apart, so a handle found
/// where a name starts doesn't leave the rest of the name in view.
fn names(people: &People, limit: usize, split: bool) -> Names {
    #[cfg(test)]
    tests::BUILT.with(|n| n.set(n.get() + 1));
    let mut shown: Vec<String> = shown_names(people).filter(|f| several(f)).collect();
    shown.sort_by_key(|f| std::cmp::Reverse(f.len()));
    shown.dedup();
    // In patterns of their own, so they take nothing from what the names as given find.
    let more = respelled(people);
    let both = |forms: fn(&People) -> Vec<String>| {
        let mut all = patterns(forms(people), limit, split)?;
        let (gaps, rest) = (gapped(forms(&more), &more).into_iter()).partition(|f| f.contains(GAP));
        all.extend(patterns(rest, limit, split)?);
        all.extend(patterns(gaps, limit, split)?);
        Ok::<_, regex::Error>(all)
    };
    let build = || {
        Ok::<_, regex::Error>(Patterns {
            names: both(name_forms)?,
            whole: both(whole_forms)?,
            shown: patterns(shown, limit, split)?,
        })
    };
    build().map_or(Names::Unmatchable, Names::Patterns)
}

/// One pattern for the `forms` of several words and one for the rest, since a
/// short form can match more text than a longer one (`jo.li` and `jo----` in
/// `jo----li`). Each is one per 64 forms if that is too big to build within `limit`.
fn patterns(forms: Vec<String>, limit: usize, split: bool) -> Result<Vec<Regex>, regex::Error> {
    let (words, written): (Vec<String>, Vec<String>) = forms.into_iter().partition(|f| several(f));
    let mut out = Vec::new();
    for forms in [words, written].iter().filter(|f| !f.is_empty()) {
        match names_pattern(forms, limit, split) {
            Ok(regex) => out.push(regex),
            Err(_) => {
                for some in forms.chunks(64) {
                    out.push(names_pattern(some, limit, split)?);
                }
            }
        }
    }
    Ok(out)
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

/// As `NAMES`, for texts with control characters in them.
static SPLIT_NAMES: LazyLock<Mutex<NamesCache>> =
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
pub(crate) mod tests {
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
        "\u{1b}[31mAKIAABCDEFGHIJKLMNOP\u{1b}[0m and ghp_ABCDEF\u{1b}[1mGHIJKLMNOPQRSTUVWX, \u{1b}[32mok\u{1b}(B\u{1b}[m",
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

    /// Terminal codes: colours short and long, a cursor move, and what `tput sgr0` writes.
    pub(crate) const CODES: [&str; 25] = [
        "\u{1b}[31m",
        "\u{1b}[0m",
        "\u{1b}[m",
        "\u{1b}[1;38;2;255;178;0m",
        "\u{1b}[2K",
        "\u{9b}32m",
        "\u{1b}(B\u{1b}[m",
        // Written out, or with the escape lost in a copy.
        r"\u001b[31m",
        r"\u001B[1;31m",
        r"\x1b[31m",
        r"\033[0;31m",
        r"\e[31m",
        r"\33[31m",
        r"\E[2K",
        r"\u{1b}[31m",
        r"\\u001b[31m",
        "\u{1b})0",
        "^[[31m",
        "[1;31m",
        // What `grep --color` writes before and after a match, whole and with the escapes lost.
        "\u{1b}[01;31m\u{1b}[K",
        "[01;31m[K",
        "\u{1b}[m[K",
        "[m[K",
        // What git and `tput sgr0` end a colour with, the escapes lost.
        "[m",
        "(B[m",
    ];

    /// Rarer codes, and rarer ways a copy writes one's escape.
    const RARER_CODES: [&str; 58] = [
        // `less` without `-R`, with grep's own colours.
        "ESC[01;31mESC[K",
        "ESC(BESC[m",
        "\u{241b}[31m",
        "\u{241b}[2K",
        r"\U0000001b[31m",
        r"\U0000001B[31m",
        r"\x{1b}[31m",
        r"\x{1B}[31m",
        r"\u{001b}[31m",
        r"\u{1B}[31m",
        r"\x1B[31m",
        r"\0033[31m",
        r"\\x9b31m",
        r"\\u009b31m",
        // In a link's address, where the rest can be written the same way.
        "%1B[31m",
        "%1b%5b1%3b31m",
        "%1B%5B2K",
        "%1B%5B%3F25l",
        "%1b%5b%3e4%3b2m",
        "%1B%5B!p",
        "%1B%28B%1B%5Bm",
        "%1B%5B2%20q",
        // The escapes lost.
        "[K",
        "[2K",
        "[1G",
        "[m(B",
        "[1;31m[K[K",
        "\u{1b}[m[K[2K",
        // Other character sets, and a cursor's shape, which has a space before its letter.
        "\u{1b}*0",
        "\u{1b}+B",
        "\u{1b}[2 q",
        "\u{9b}2 q",
        // A window's title and a link, ended by a bell or by an escape and a backslash.
        "\u{1b}]0;my window\u{7}",
        "\u{1b}]2;my window\u{1b}\\",
        "\u{1b}]8;;http://a.b/c\u{1b}\\",
        "\u{1b}]8;id=x;http://a.b/c\u{7}",
        r"\u001b]8;;http://a.b/c\u001b\\",
        r"\u001b]8;;http://a.b/c\u001b\",
        r"\\x1b]8;;http://a.b/c\\x1b\\",
        r"\u001b]0;my window\u0007",
        r"\U0000001b]0;my window\U00000007",
        r"\u{1b}]0;my window\u{7}",
        r"\x{1b}]0;my window\x{07}",
        r"\x1b]0;my window\x07",
        r"\033]0;my window\007",
        r"\e]0;my window\a",
        "^[]0;my window^G",
        "ESC]8;;http://a.b/cESC\\",
        "ESC]8;;http://a.b/cESC\\\\",
        r"^[]8;;http://a.b/c^[\\\u001b[3G",
        "\u{241b}]0;my window\u{2407}",
        "\u{1b}]0;my window\u{1b}\\\\x9b3G",
        "%1B]0;my%20window%07",
        "%1b%5d8%3b%3bhttp://a.b/c%1b%5c",
        "%1B%5D0%3Bmy%20window%07",
        "\u{1b}]8;;http://a.b/c\u{1b}\\\u{1b}[31m",
        r"\u001b]8;;http://a.b/c\u001b\\\u001b[3G",
        r"\\u001b]8;;http://a.b/c\\u001b\\\\\\u001b[3G",
    ];

    #[test]
    fn a_key_beside_a_terminal_code_is_hidden_whatever_code_is_inside_it() {
        for level in [Level::Floor, Level::Full] {
            let hide = |text: &str| redact(text, level, &People::default());
            for code in CODES {
                for (a, b) in [
                    ("ghp_ABCDEF", "GHIJKLMNOPQRSTUVWX"),
                    ("AKIAABCD", "EFGHIJKLMNOP"),
                ] {
                    let len = placeholder(Kind::Secret, a.len() + b.len());
                    assert_eq!(
                        hide(&format!("{code}{a}{b}\u{1b}[0m done")),
                        format!("{code}{len}\u{1b}[0m done"),
                        "{code:?} {level:?}"
                    );
                    for text in [
                        format!("so {a}{code}{b} done"),
                        format!("so{code}{a}{b}{code}more"),
                        format!("so{code}{a}\u{1b}[7m{b}{code}more"),
                        format!("so\u{200B}{a}{code}{b}\u{1}more"),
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

    #[test]
    fn a_key_after_a_written_out_break_is_hidden() {
        let key = "AKIAABCDEFGHIJKLMNOP";
        let hidden = placeholder(Kind::Secret, key.len());
        for level in [Level::Floor, Level::Full] {
            for br in r"\n \t \r \\n \\\\t \r\n \n\n\t \u001b[0m\n \n\u001b[1m".split(' ') {
                for (text, want) in [
                    (format!("{br}{key}"), format!("{br}{hidden}")),
                    (
                        format!(r#"{{"log":"so{br}{key}{br}{key}{br}ok"}}"#),
                        format!(r#"{{"log":"so{br}{hidden}{br}{hidden}{br}ok"}}"#),
                    ),
                ] {
                    assert_eq!(redact(&text, level, &People::default()), want, "{level:?}");
                }
                let split = format!(r"so{br}AKIAABCD\u001b[1mEFGHIJKLMNOP{br}ok");
                let out = redact(&split, level, &People::default());
                assert!(!out.contains("ABCD") && !out.contains("EFGH"), "{out:?}");
            }
            assert_eq!(
                redact(r"so\\nAPI_URL=abc\n ok", level, &People::default()),
                format!(r"so\\nAPI_URL={}\n ok", placeholder(Kind::Env, 3))
            );
            for sep in r"\t= =\t \t=\t \\t\t= \t: :\t \t:\t".split(' ') {
                let out = redact(
                    &format!(r#"{{"log":"password{sep} demoValue"}}"#),
                    level,
                    &People::default(),
                );
                assert!(!out.contains("demoValue"), "{sep} {level:?}: {out:?}");
            }
            // As with a real line break, a name isn't joined to what is on the next line.
            for said in [r"password\n= demoValue", r"password\r\n: demoValue"] {
                assert_eq!(redact(said, level, &People::default()), said);
            }
        }
    }

    #[test]
    fn a_written_out_break_in_ordinary_text_hides_nothing() {
        for said in [
            r"C:\new\tools\readme.txt and \\nas\team\reports",
            r"^\s*(\w+)\t(\d{4})\r?\n$",
            r#"{"note":"Ship it\n\n- one\n- two\tthree\r\n","at":"12\nMain Street"}"#,
            r#"{"note":"Left\nTODO: call\nNext: a = b\nDone","path":"D:\\New_Files\\notes"}"#,
        ] {
            assert_eq!(redact(said, Level::Full, &people()), said);
        }
    }

    #[test]
    fn a_setting_after_a_written_out_break_is_hidden_as_after_a_real_one() {
        for level in [Level::Floor, Level::Full] {
            let hide = |text: &str| redact(text, level, &People::default());
            for br in [r"\n", r"\\n", r"\r\n", r"\n\n", r"\n\t", r"\n  "] {
                for setting in [
                    "API_URL = ",
                    "API_URL= ",
                    "API_URL\t=",
                    r"API_URL\t=",
                    "DEBUG=",
                    "DEBUG = ",
                    "DB_NAME: ",
                    "export MODE = ",
                ] {
                    // A value can start with a backslash, or a written-out tab, which goes with it.
                    for value in [
                        "demoValue",
                        "demo value, two",
                        r"C:\temp",
                        r"\\team\\x",
                        r"\tx",
                    ] {
                        let hidden = placeholder(Kind::Env, value.len());
                        assert_eq!(
                            hide(&format!("so{br}{setting}{value}{br}ok")),
                            format!("so{br}{setting}{hidden}{br}ok"),
                            "{level:?}"
                        );
                    }
                }
            }
            // The rest of the line goes, as it does after a real break.
            let rest = placeholder(Kind::Env, r#"demoValue"}"#.len());
            for br in [r"\n", "\n"] {
                assert_eq!(
                    hide(&format!("{{\"log\":\"so{br}API_URL = demoValue\"}}\nok")),
                    format!("{{\"log\":\"so{br}API_URL = {rest}\nok")
                );
            }
            // More backslashes than the break before the setting has are part of its value.
            let path = r"C:\\Users\\runner\\new";
            let hidden = placeholder(Kind::Env, path.len());
            assert_eq!(
                hide(&format!(r"so\nBUILD_DIR = {path}\nok")),
                format!(r"so\nBUILD_DIR = {hidden}\nok")
            );
            // A value's own last backslash, written as two, comes before the break's.
            let path = r"C:\\build\\";
            let hidden = placeholder(Kind::Env, path.len());
            assert_eq!(
                hide(&format!(r"so\nOUT_DIR = {path}\nDone\nok")),
                format!(r"so\nOUT_DIR = {hidden}\nDone\nok")
            );
            // So can the line before the setting end in one.
            let path = r"C:\\Users\\runner";
            let hidden = placeholder(Kind::Env, path.len());
            assert_eq!(
                hide(&format!(r"to D:\\build\\\nOUT_DIR = {path}\nok")),
                format!(r"to D:\\build\\\nOUT_DIR = {hidden}\nok")
            );
            // One with no value takes nothing of the next line, and the next one is still found.
            let one = placeholder(Kind::Env, 1);
            assert_eq!(
                hide(r"\nEMPTY=\nMODE = x\nLAST: y\nA_B: z"),
                format!(r"\nEMPTY=\nMODE = {one}\nLAST: y\nA_B: {one}")
            );
        }
    }

    #[test]
    fn a_code_cut_short_takes_nothing_of_the_next_one() {
        for cut in ["\u{1b}[", "\u{1b}(", "\u{1b}[1;"] {
            assert_eq!(
                redact(
                    &format!(
                        "{cut}\u{1b}[31mAKIAABCDEFGHIJKLMNOP and {cut}[31mAKIAABCDEFGHIJKLMNOP"
                    ),
                    Level::Floor,
                    &People::default()
                ),
                format!("{cut}\u{1b}[31m\u{E000}s20\u{E001} and {cut}[31m\u{E000}s20\u{E001}")
            );
        }
    }

    #[test]
    fn a_key_beside_a_code_that_reads_as_a_word_is_hidden() {
        // Written out, an 8-bit code can be hidden along with the key.
        for text in [
            r"so \u009b31mAKIAABCDEFGHIJKLMNOP done",
            r"so AKIAABCD\u009B1mEFGHIJKLMNOP done",
            r"so \u{9b}31mAKIAABCDEFGHIJKLMNOP done",
            r"so \x9b31mAKIAABCDEFGHIJKLMNOP done",
            r"so AKIAABCD\x9b1mEFGHIJKLMNOP done",
        ] {
            let out = redact(text, Level::Floor, &People::default());
            assert!(!out.contains("ABCD") && !out.contains("EFGH"), "{out:?}");
        }
    }

    #[test]
    fn a_key_whose_first_letter_could_end_a_code_is_hidden() {
        for level in [Level::Floor, Level::Full] {
            for code in ["\u{1b}[", "\u{1b}("] {
                let out = redact(
                    &format!("{code}AKIAABCDEFGHIJKLMNOP \u{1b}[0m done"),
                    level,
                    &People::default(),
                );
                assert!(!out.contains("ABCDEFGH"), "{code:?} {level:?}: {out:?}");
            }
        }
    }

    #[test]
    fn a_key_beside_or_split_by_a_rarer_code_is_hidden() {
        for level in [Level::Floor, Level::Full] {
            for code in RARER_CODES {
                for (a, b) in [
                    ("ghp_ABCDEF", "GHIJKLMNOPQRSTUVWX"),
                    ("AKIAABCD", "EFGHIJKLMNOP"),
                ] {
                    for text in [
                        format!("so {code}{a}{b} done"),
                        format!("so {a}{code}{b} done"),
                        format!("so{code}{a}{b}{code}more"),
                        format!("so{code}{a}\u{1b}[7m{b}{code}more"),
                    ] {
                        let out = redact(&text, level, &People::default());
                        assert!(
                            !out.contains(a) && !out.contains(b),
                            "{level:?} {text:?}: {out:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn a_title_cut_short_hides_no_key_from_the_screen() {
        let key = "AKIAABCDEFGHIJKLMNOP";
        for text in [
            // Its end is missing, or comes only after another code or on another line.
            format!("\u{1b}]0;so\u{1b}[31m{key}"),
            format!("\u{1b}]0;so\u{1b}[31m{key}\u{1b}[0m\u{7}"),
            format!("\u{1b}]0;so[31m{key}\u{7}"),
            format!("\u{1b}]0;so\n\u{1b}]8;;x\u{7}{key}\u{7}"),
            format!(r"\x1b]0;so\x1b\x1b[3G{key}"),
            format!(r"\x1b]0;so\x1b\x9b31m{key}"),
            format!("\u{1b}]0;so\u{1b}\\x9b31m{key}"),
            // An escape and a backslash that end none.
            format!(r"so \u001b\\\u001b[31m{key}"),
            format!("so \u{1b}\\\\x9b31m{key}"),
            format!("\u{1b}]0;so\n\u{1b}\\x9b31m{key}"),
            // The key is in the title or the address itself.
            format!("\u{1b}]0;{key}\u{7}"),
            format!("\u{1b}]8;;http://a.b/{key}\u{1b}\\here"),
            format!("%1B%5D0%3B{key}%07"),
            format!("so %1b]0%3b{key}%1b%5c"),
        ] {
            let out = redact(&text, Level::Floor, &People::default());
            assert!(!out.contains(key), "{text:?}: {out:?}");
        }
        let ends = [
            "\u{7}", "\u{2407}", "^G", "%07", "%1b%5c", r"\u0007", r"\x07", r"\007", r"\a",
        ];
        for end in ends {
            let text = format!("\u{1b}]0;arr[K]{end}{key}");
            let out = redact(&text, Level::Floor, &People::default());
            assert!(!out.contains(key), "{text:?}: {out:?}");
        }
        // One line's title doesn't end on the next.
        let (a, b) = ("AKIAABCD", "EFGHIJKLMNOP");
        let said = format!("{a}\u{1b}]0;so\nand\u{7}{b}");
        assert_eq!(redact(&said, Level::Floor, &People::default()), said);
    }

    #[test]
    fn a_link_after_a_coloured_label_is_hidden_with_its_value() {
        let e = "\u{1b}";
        for (open, close) in [("8;;", "\u{7}"), ("8;;", "\u{1b}\\"), ("0;", "\u{7}")] {
            for label in ["token", "password"] {
                for text in [
                    format!("{e}[36m{label}{e}[39m: {e}]{open}vault:hunter2zqx{close}open"),
                    format!("{e}[36m{label}{e}[39m={e}[1m{e}]{open}vault:hunter2zqx{close}open"),
                ] {
                    for level in [Level::Floor, Level::Full] {
                        for text in [text.clone(), serde_json::json!(text).to_string()] {
                            let out = redact(&text, level, &People::default());
                            assert!(!out.contains("hunter2"), "{text:?}: {out:?}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn each_reading_knows_every_common_code() {
        let codes = [
            "\u{1b}[31m",
            "\u{1b}[?25l",
            "\u{1b}[0 q",
            "\u{1b}[200~",
            "\u{1b}(B",
            "\u{1b})0",
            "\u{1b}*0",
            "\u{1b}+0",
            "\u{9b}31m",
            "\u{9b}0 q",
            "^[[31m",
            "[31m",
            "[1;31m",
            "[m",
            "(B[m",
            r"\u001b[31m",
            r"\u001B[31m",
            r"\u{1b}[31m",
            r"\u{1B}[31m",
            r"\x1b[31m",
            r"\x1B[31m",
            r"\33[31m",
            r"\033[31m",
            r"\e[31m",
            r"\E[31m",
            r"\\u001b[31m",
            r"\u009b31m",
            r"\u009B31m",
            r"\u{9b}31m",
            r"\u{9B}31m",
            r"\x9b31m",
            r"\x9B31m",
            r"\\x9b31m",
        ];
        for code in codes {
            let text = format!("é {code}b");
            let read = format!("é {CODE_READ_AS}b");
            let mut map: Vec<_> = (0..3).map(|b| b..b + 1).collect();
            map.extend(std::iter::repeat_n(3..3 + code.len(), 3));
            map.push(3 + code.len()..text.len());
            let read = Some((read, map));
            assert_eq!(terminal_codes(&text), read, "{code:?}");
            for doubt in Doubt::ALL {
                assert_eq!(rarer_codes(&text, doubt).0, read, "{code:?} {doubt:?}");
            }
        }
        for erased in ["[K", "[0K", "[2K", "[K[K"] {
            let (coded, _) = terminal_codes(&format!("[31m{erased}b")).unwrap();
            assert_eq!(coded, format!("{CODE_READ_AS}b"), "{erased:?}");
        }
    }

    #[test]
    fn a_code_right_after_an_ending_is_read_whole() {
        let c = CODE_READ_AS;
        for next in [r"\u001b[31m", r"\x9b31m"] {
            // One backslash ends the title, and the other starts the colour.
            let text = format!(r"a\u001b]0;t\u001b\{next}b");
            let (coded, _) = rarer_codes(&text, Doubt::Nothing).0.unwrap();
            assert_eq!(coded, format!("a{c}t{c}{c}b"), "{next:?}");
            // An escape that ends nothing.
            let (coded, _) = rarer_codes(&format!(r"a\u001b{next}b"), Doubt::Nothing)
                .0
                .unwrap();
            assert_eq!(coded, format!(r"a\u001b{c}b"), "{next:?}");
        }
    }

    #[test]
    fn the_one_character_ending_ends_an_open_title_and_only_in_a_further_reading() {
        let c = CODE_READ_AS;
        for end in ["\u{9c}", r"\u009c"] {
            let title = format!("a\u{1b}]0;t{end}b");
            assert_eq!(rarer_codes(&title, Doubt::Nothing), (None, true));
            for doubt in [Doubt::Bells, Doubt::Words] {
                let (coded, _) = rarer_codes(&title, doubt).0.unwrap();
                assert_eq!(coded, format!("a{c}t{c}b"), "{end:?} {doubt:?}");
                assert_eq!(rarer_codes(&format!("a{end}b"), doubt).0, None, "{end:?}");
            }
        }
    }

    #[test]
    fn the_character_a_code_is_read_as_can_be_in_the_text() {
        let text = format!("{CODE_READ_AS}so \u{1b}]0;a{CODE_READ_AS}\u{7}b");
        let rarer = rarer_codes(&text, Doubt::Nothing).0.unwrap();
        let (left, map) = without_titles(&text, &rarer).unwrap();
        assert_eq!(left, format!("{CODE_READ_AS}so {CODE_READ_AS}b"));
        assert_eq!(map.len(), left.len());
    }

    #[test]
    fn a_coloured_word_that_starts_like_a_rarer_code_loses_no_cover() {
        let e = "\u{1b}";
        for label in [r"config\auth", r"config\authorization", "map[Key"] {
            for text in [
                format!("{e}[36m{label}{e}[39m: hunter2zqx"),
                format!("{e}[36m{label}{e}[0m=hunter2zqx"),
                format!("^[[36m{label}^[[39m: hunter2zqx"),
                format!(r"\u001b[36m{label}\u001b[39m: hunter2zqx"),
            ] {
                for level in [Level::Floor, Level::Full] {
                    let out = redact(&text, level, &People::default());
                    assert!(!out.contains("hunter2"), "{text:?}: {out:?}");
                }
            }
        }
        // As `grep --color=always Users` and a prompt print them.
        for text in [
            format!(r"src/log.txt:3:C:\{e}[01;31m{e}[KUsers{e}[m{e}[K\alicew\src"),
            format!(r"{e}[01;31m{e}[KC:{e}[m{e}[K\Users\alicew\src> "),
            format!(r"PS {e}[36mC:\Users{e}[39m\alicew> dir"),
        ] {
            let out = redact(&text, Level::Full, &People::default());
            assert!(!out.contains("alicew"), "{text:?}: {out:?}");
        }
    }

    #[test]
    fn a_word_like_a_rarer_code_in_a_label_coloured_in_a_rarer_way_loses_no_cover() {
        for (on, off) in [
            ("%1B[36m", "%1B[39m"),
            ("%1B%5B36m", "%1B%5B39m"),
            (r"\U0000001b[36m", r"\U0000001b[39m"),
            (r"\x{1b}[36m", r"\x{1b}[39m"),
            ("ESC[36m", "ESC[39m"),
            ("\u{241b}[36m", "\u{241b}[39m"),
        ] {
            for label in [r"config\auth", r"config\7auth", "map[Key", r"map[Key\auth"] {
                for sep in [": ", "="] {
                    let text = format!("{on}{label}{off}{sep}hunter2zqx");
                    for level in [Level::Floor, Level::Full] {
                        let out = redact(&text, level, &People::default());
                        assert!(!out.contains("hunter2"), "{text:?}: {out:?}");
                    }
                }
            }
        }
        let out = redact(
            r"[Kconfig\auth[K: hunter2zqx",
            Level::Floor,
            &People::default(),
        );
        assert!(!out.contains("hunter2"), "{out:?}");
        for text in [
            r"C:\ESC[01;31mESC[KUsersESC[mESC[K\alicew\src",
            r"PS %1B[36mC:\Users%1B[39m\alicew> dir",
        ] {
            let out = redact(text, Level::Full, &People::default());
            assert!(!out.contains("alicew"), "{text:?}: {out:?}");
        }
    }

    #[test]
    fn a_key_split_by_a_title_is_hidden_whatever_ends_it_or_is_in_it() {
        let titles = [
            // Ended by the one character that stands for an escape and a backslash.
            "\u{1b}]0;win\u{9c}",
            r"\u001b]0;win\u009c",
            r"\x1b]0;win\x9C",
            r"\u{1b}]0;win\u{9c}",
            // Something like a code inside.
            "\u{1b}]0;arr[K]\u{7}",
            "\u{1b}]0;a[1G] b[2K]\u{1b}\\",
            "\u{1b}]0;wait[5m] now\u{7}",
            "\u{1b}]0;C:\\apps - vim\u{7}",
            "\u{1b}]0;C:\\a\\7zip ^G %07\u{9c}",
            "\u{1b}]8;;http://a.b/c[K]\u{1b}\\",
            r"\e]0;C:\apps - vim\a",
            r"\033]0;arr[K]\007",
            r"\x1b]0;C:\apps\all - vim\x07",
            r"\u001b]0;C:\apps - vim\u001b\",
            r"\u001b]0;C:\apps - vim\u009c",
            "%1b]0;C:\\apps - vim%1b%5c",
            "ESC]0;C:\\apps - vim^G",
            "%1B]0;arr[K]%07",
        ];
        for title in titles {
            for (a, b) in [
                ("ghp_ABCDEF", "GHIJKLMNOPQRSTUVWX"),
                ("AKIAABCD", "EFGHIJKLMNOP"),
            ] {
                for level in [Level::Floor, Level::Full] {
                    for text in [
                        format!("so {a}{title}{b} done"),
                        // One title after another, and a path once they are over.
                        format!("{title}so {a}{title}{b}\u{1b}[0m C:\\apps"),
                    ] {
                        let out = redact(&text, level, &People::default());
                        assert!(
                            !out.contains(a) && !out.contains(b),
                            "{level:?} {text:?}: {out:?}"
                        );
                    }
                }
            }
        }
        // A path or a colour after the title doesn't keep it open.
        let (a, b) = ("AKIAABCD", "EFGHIJKLMNOP");
        for said in [
            format!("{a}\u{1b}]0;arr[K]\u{7}{b} C:\\apps"),
            format!(r"{a}\e]0;C:\apps - vim\a{b} C:\apps"),
            format!(r"{a}\e]0;C:\apps - vim\a{b} D:\a\repo"),
            format!("{a}\\e]0;arr[K] - vim\\a{b}\u{9b}31m C:\\7 \\a"),
        ] {
            let out = redact(&said, Level::Floor, &People::default());
            assert!(!out.contains(a) && !out.contains(b), "{said:?}: {out:?}");
        }
        // The key itself goes on with a small letter, as a word would.
        for title in [
            r"\e]0;C:\apps - vim\a",
            r"\e]0;D:\a\repo - vim\a",
            r"\e]0;D:\a - vim\a\e[0m",
            "\u{1b}]0;D:\\a - vim\u{7}",
        ] {
            let said = format!("ghp_abcdef{title}ghijklmnopqrstuvwx done");
            let out = redact(&said, Level::Floor, &People::default());
            let hidden = !out.contains("abcdef") && !out.contains("ghijkl");
            assert!(hidden, "{said:?}: {out:?}");
        }
        // One line's title doesn't end on the next, and with none open that character ends nothing.
        let said = format!("{a}\u{1b}]0;arr[K]\nand\u{9c}{b}");
        assert_eq!(redact(&said, Level::Floor, &People::default()), said);
    }

    #[test]
    fn a_value_split_by_a_title_is_hidden_whole() {
        for (a, b) in [
            ("ghp_", "ABCDEFGHIJKLMNOPQRSTUVWX"),
            ("sk-proj-", "ABCDEFGHIJKLMNOPQRSTUVWX"),
            ("dana@", "example.com"),
            ("dana.", "example@example.com"),
            ("dana+", "work@example.com"),
            ("https://yoke.is/j/", "AbCdEfGh12345678#k=AbCdEfGh12345678"),
            ("https://yoke.is/join/r1#k=", "AbCdEfGh12345678"),
            ("postgres://app:", "hunter2@db.internal"),
        ] {
            let level = Level::Full;
            assert!(!redact(&format!("so {a}{b}"), level, &People::default()).contains(b));
            let text = format!("so {a}\u{1b}]0;my window\u{7}{b}");
            let out = redact(&text, level, &People::default());
            assert_eq!(out.matches('\u{E000}').count(), 1, "{text:?}: {out:?}");
            assert!(!out.contains(a) && !out.contains(b), "{text:?}: {out:?}");
        }
    }

    #[test]
    fn ordinary_text_like_a_rarer_code_is_unchanged() {
        for said in [
            "impl<K, V> Index<K> for Map[K, V] and a[K] = b[2K], [1G] of disk, [Key]",
            "ORDER BY name DESC[0], press ESC[1] or ESC (B)",
            "100%1B[a] and %1Bx, [m(B)] and [m(Bar)]",
            r"C:\apps\events]8;;x and x];8;;y\z and \a \7 ^G",
            "\u{1b}]0;~/projects\u{7}$ make",
            r"\\x1b\é",
            // The character a code is read as.
            "a;\u{FFF0}b \u{1b}[1mc",
        ] {
            assert_eq!(redact(said, Level::Full, &people()), said, "{said:?}");
        }
    }

    #[test]
    fn a_key_in_a_line_of_many_colours_is_hidden_and_the_rest_stays() {
        let line =
            "\u{1b}[34msrc\u{1b}[0m/\u{1b}[1mmain\u{1b}[0m.\u{1b}[33mrs\u{1b}[0m ".repeat(12);
        let key = "ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
        for level in [Level::Floor, Level::Full] {
            assert_eq!(
                redact(
                    &format!("{line}\u{1b}[31m{key}\u{1b}[0m ok"),
                    level,
                    &People::default()
                ),
                format!("{line}\u{1b}[31m\u{E000}s28\u{E001}\u{1b}[0m ok"),
                "{level:?}"
            );
            for before in ["so\u{7}", "\u{1b}]0;my window\u{7}"] {
                let split = format!("{line}{before}AKIAABCD\u{1b}[7mEFGHIJKLMNOP");
                let out = redact(&split, level, &People::default());
                assert!(!out.contains("ABCD") && !out.contains("EFGH"), "{out:?}");
            }
        }
    }

    #[test]
    fn coloured_text_hides_what_it_hides_without_its_colours() {
        for sample in MIXED.iter().filter(|s| !s.contains('\u{1b}')) {
            // Each word in a colour of its own, and where each byte of the sample went.
            let (mut coloured, mut went) = (String::new(), Vec::new());
            for word in sample.split_inclusive(' ') {
                coloured.push_str("\u{1b}[32m");
                went.extend(coloured.len()..coloured.len() + word.len());
                coloured.push_str(word);
                coloured.push_str("\u{1b}[0m");
            }
            for level in [Level::Floor, Level::Full] {
                let hidden = spans(&coloured, level, &people());
                for (r, kind) in spans(sample, level, &people()) {
                    let shown: String = r
                        .clone()
                        .filter(|b| !hidden.iter().any(|(h, _)| h.contains(&went[*b])))
                        .map(|b| sample.as_bytes()[b] as char)
                        .collect();
                    assert_eq!(shown.trim(), "", "{kind:?} {level:?} {coloured:?}");
                }
            }
        }
    }

    #[test]
    fn coloured_output_with_no_key_is_unchanged() {
        let listing =
            "\u{1b}[34msrc\u{1b}[0m/\u{1b}[1mmain\u{1b}[0m.\u{1b}[33mrs\u{1b}[0m ".repeat(20);
        for said in [
            listing.as_str(),
            "\u{1b}[1m\u{1b}[32m    Finished\u{1b}[0m `dev` profile in 3.20s",
            "test redact::tests::x ... \u{1b}[32mok\u{1b}(B\u{1b}[m",
            "\u{1b}[31m-old\u{1b}[m\r\n\u{1b}[32m+new\u{1b}[m",
            "\u{1b}[2K\u{1b}[1G\u{1b}[?25l12 passed",
            "cut short \u{1b}[31",
            r"prompt '\[\e[32m\]\u@\h\[\e[0m\]:\w\$ '",
            r#"{"log":"\u001b[32mok\u001b[0m 12 passed"}"#,
            "rate(http_requests_total[5m]) > 3, done[2m]ago",
            "a[m[K], b[K] and c[m] of matrix[01]",
            "\u{1b}[",
        ] {
            assert_eq!(redact(said, Level::Full, &people()), said, "{said:?}");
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
                &format!("{line}so\u{200B}ghp_ABCD\u{200B}EFGHIJKL\u{200B}more"),
                level,
                &People::default(),
            );
            assert!(!out.contains("ABCD") && !out.contains("EFGH"), "{out:?}");
            assert!(out.starts_with(&line), "{out:?}");
        }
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
    fn a_number_with_an_unseen_character_after_its_first_sign_is_hidden() {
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
                    let shown = out.contains("415") || out.contains("012");
                    assert!(!shown, "{text:?}: {out:?}");
                }
            }
        }
    }

    /// What was hidden stays hidden because of this: every stretch between two of `gaps` is still read.
    #[test]
    fn every_gap_has_each_gap_a_line_is_read_between() {
        let unseen = [
            "\u{200B}",
            "\u{1}",
            "\u{1b}",
            "\u{F8FF}",
            "\u{F8FF}\u{1}",
            "\u{1}\u{200B}",
        ];
        let shown = [
            "a", "7", "_", "+4", "(4", "+", "(", "é", "语", ".", " ", "\t", "[31m",
        ];
        for run in unseen {
            for before in shown {
                for after in shown {
                    let line = format!("{run}{before}{run}{after}{run}{before}{run}");
                    let every = every_gap(&line);
                    for gap in gaps(&line) {
                        assert!(every.contains(&gap), "{line:?}: {gap:?} not in {every:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_line_of_many_box_drawing_codes_is_hidden_whole() {
        let key = "\u{1b}(0ghp_ABCDEFGHIJKL";
        let boxes = "ok\u{1b}(0lqqk ".repeat(12);
        for level in [Level::Floor, Level::Full] {
            let out = redact(&format!("{boxes}{key}\nnext"), level, &People::default());
            // Whichever kind it is hidden as, when something in it is found as well.
            let (line, next) = out.split_once('\n').unwrap();
            assert!(
                line.starts_with(OPEN) && line.ends_with("48\u{E001}"),
                "{level:?}: {out:?}"
            );
            assert_eq!(line.matches(OPEN).count(), 1, "{level:?}: {out:?}");
            assert_eq!(next, "next");
        }
    }

    #[test]
    fn a_crowded_line_loses_no_reading_to_a_rarer_gap() {
        // Eight gaps without each rarer one at the end, all of which the key's reading needs.
        for (rare, others) in [
            ("x\u{200B}(\u{200B}4", 4),
            ("x\u{200B}+\u{200B}4", 4),
            ("\u{F8FF}\u{1}ok", 5),
            ("x\u{200B}é", 5),
        ] {
            for before in 0..=others {
                let line = "a\u{200B}b ".repeat(before);
                let rest = "a\u{200B}b ".repeat(others - before);
                let text =
                    format!("{line}so\u{200B}ghp_ABCD\u{200B}EFGHIJKL\u{200B}more {rest}{rare}");
                for level in [Level::Floor, Level::Full] {
                    let out = redact(&text, level, &People::default());
                    let shown = out.contains("ABCD") || out.contains("EFGH");
                    assert!(!shown, "{text:?}: {out:?}");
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
        assert!(names_pattern(&all, limit, false).is_err(), "limit {limit}");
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
                cache.keep(
                    people,
                    limit,
                    Arc::new(Names::Patterns(Patterns::default())),
                );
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
    fn long_text_is_read_about_as_fast_as_plainer_text_of_its_length() {
        let all = |text: &str| spans(text, Level::Full, &People::default()).len();
        let keys = |text: &str| secrets::spans(text, true).len();
        type Read = fn(&str) -> usize;
        let time = |read: Read, text: &str| {
            let start = std::time::Instant::now();
            std::hint::black_box(read(text));
            start.elapsed()
        };
        let link = |rest: &str| format!("https://a.bc/{rest}");
        let blocks = format!("-----BEGIN A----------END A-----{}", ".".repeat(32)).repeat(4_000);
        let rows: [(Read, String, String); 4] = [
            (all, link(&")".repeat(20_000)), link(&")\n".repeat(10_000))),
            (all, "token: x ".repeat(4_000), "token: x\n".repeat(4_000)),
            (keys, "-sk_".repeat(8_000), "-sk\n".repeat(8_000)),
            (keys, blocks.clone(), blocks.to_lowercase()),
        ];
        for (read, text, plain) in rows {
            // A busy Mac can slow one try, not all.
            let fast = (0..5).any(|_| time(read, &text) < time(read, &plain) * 20);
            assert!(fast, "{}", &text[..40]);
        }
    }

    #[test]
    fn links_prefixed_keys_and_key_blocks_are_hidden_to_their_very_ends() {
        for (text, hidden) in [
            ("(https://a.bc/f(x)).)", "https://a.bc/f(x)"),
            ("https://a.bc/f(x", "https://a.bc/f(x"),
            ("so sk_1abcdefg", "sk_1abcdefg"),
            ("1-sk_abcdefgh", ""),
            (
                "a-----BEGIN A-----b-----END A-----c",
                "-----BEGIN A-----b-----END A-----",
            ),
        ] {
            let found = spans(text, Level::Full, &People::default());
            let found: String = found.into_iter().map(|(r, _)| &text[r]).collect();
            assert_eq!(found, hidden, "{text:?}");
        }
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

    fn hides(names: &[&str], whole: &[&str], said: &str) -> String {
        let people = People {
            host: Some("Hollis Quent Jr".into()),
            names: names.iter().map(|n| n.to_string()).collect(),
            agents: vec!["code-review".into(), "Zoë".into()],
            whole: whole.iter().map(|n| n.to_string()).collect(),
        };
        let out = redact(said, Level::Full, &people);
        out.replace(OPEN, "<").replace(CLOSE, ">")
    }

    #[test]
    fn a_name_is_hidden_in_every_spelling_a_reader_would_know() {
        for (said, want) in [
            ("ask Da\u{1}na Example now", "ask <n16> now"),
            ("ask Dana\u{1}Example now", "ask <n12> now"),
            ("so\u{1}Dana said", "so\u{1}<n4> said"),
            ("ask \u{FF24}\u{FF41}\u{FF4E}\u{FF41} now", "ask <n4> now"),
            ("ask Dana_Example now", "ask <n12> now"),
            ("ask Rene\u{301}e Pe\u{301}rez now", "ask <n16> now"),
            ("ask Ren\u{E9}e P\u{E9}rez now", "ask <n12> now"),
            ("ask Ren\u{E9}e Perez now", "ask <n12> now"),
            ("ask Rene\u{301} now", "ask Rene\u{301} now"),
            // Control characters between the words and inside one, together.
            ("ask Dana\u{1}Exa\u{1}mple now", "ask <n16> now"),
            (
                "so\u{1}Da\u{2}\u{1}na Exa\u{7f}mple\u{1}now",
                "so\u{1}<n16>\u{1}now",
            ),
            ("ask Rene\u{1}\u{301}e Per\u{1}ez now", "ask <n16> now"),
        ] {
            let got = hides(&["Dana Example", "Ren\u{E9}e P\u{E9}rez"], &[], said);
            assert_eq!(got, want, "{said:?}");
        }
        // The accent goes with the letter it is on.
        assert_eq!(hides(&["Jose"], &[], "Jose\u{301}, hi"), "<n8>, hi");
        // Letters of other scripts, composed or not.
        assert_eq!(
            hides(
                &["\u{419}\u{43E}\u{440}\u{434}"],
                &[],
                "\u{418}\u{306}\u{43E}\u{440}\u{434} said"
            ),
            "<n8> said"
        );
    }

    #[test]
    fn a_name_written_with_a_joiner_is_hidden_with_and_without_it() {
        // Made up, each with a ZWNJ or ZWJ inside its first name.
        for (name, first) in [
            ("گل\u{200C}نمونه آزمایشی", "گل\u{200C}نمونه"),
            ("Tes\u{200D}ta Fakename", "Tes\u{200D}ta"),
        ] {
            for (names, whole) in [(vec![name], vec![]), (vec![], vec![name, first])] {
                for said in [name, first] {
                    for said in [said.to_string(), said.replace(is_format, "")] {
                        let got = hides(&names, &whole, &format!("so {said} said"));
                        let hidden = placeholder(Kind::Person, said.chars().count());
                        let want = hidden.replace(OPEN, "<").replace(CLOSE, ">");
                        assert_eq!(got, format!("so {want} said"), "{said:?} of {names:?}");
                    }
                }
            }
        }
        // It parts no words, so neither part is a name.
        let said = "گل و نمونه, tes and ta";
        let names = ["گل\u{200C}نمونه", "Tes\u{200D}ta"];
        assert_eq!(hides(&names, &names, said), said);
    }

    #[test]
    fn a_name_with_joiners_is_hidden_with_a_space_for_any_of_them() {
        let name = "Tes\u{200C}ta Fake\u{200D}name";
        for (said, want) in [
            ("so Tes ta Fake name said", "so <n16> said"),
            ("so Testa Fake name said", "so <n16> said"),
            ("so tes-ta Fake\u{200D}name said", "so <n16> said"),
            ("so T\u{1}es ta Fake name said", "so <n20> said"),
            // With no unseen character in the text, which is searched another way.
            ("so tes-ta Fake name said", "so <n16> said"),
            ("so Tes.ta Fake_name said", "so <n16> said"),
            ("so Tes\nta Fake name said", "so <n16> said"),
            // A line break that is written out, and a terminal's code.
            (r"so Tes\nta Fake name said", "so <n20> said"),
            ("so Tes ta\u{1b}[31m Fake name said", "so <n24> said"),
        ] {
            assert_eq!(hides(&[name], &[], said), want, "{said:?}");
            assert_eq!(hides(&[], &[name], said), want, "{said:?}");
        }
        // The first name too, and no part of it alone, however short.
        let names = [name, "A\u{200C}lex", "گل\u{200C}نمونه"];
        let said = "Tes ta, A lex, گل نمونه: a tes, ta, lex, گل, نمونه";
        let want = "<n8>, <n8>, <n8>: a tes, ta, lex, گل, نمونه";
        assert_eq!(hides(&names, &[], said), want);
        // An agent's name stays, and the spelling that isn't the agent's is still hidden.
        let said = "code review, codereview";
        let want = "code review, <n12>";
        assert_eq!(hides(&["Code\u{200C}review"], &[], said), want);
    }

    #[test]
    fn a_joiner_at_a_names_edge_or_before_an_accent_changes_nothing() {
        let said = "Testa, tes ta, a tes table, tes-table";
        let want = "<n8>, <n8>, a tes table, tes-table";
        for name in ["Tes\u{200C}ta\u{200C}", "\u{200D}Tes\u{200C}ta"] {
            assert_eq!(hides(&[name], &[], said), want, "{name:?}");
            assert_eq!(hides(&[], &[name], said), want, "{name:?}");
        }
        // Nor one at a word's edge, which must not hide the start of a longer word.
        let out = hides(
            &["Tes\u{200C} Fake"],
            &[],
            "tes, a tester, Tes Fake, tesfake",
        );
        assert_eq!(out, "<n4>, a tester, <n8>, tesfake");
        // Nor does one before the `@` of a mention.
        for name in ["\u{200C}@Testa Fake", "\u{200C} @Tes\u{200D}ta Fake"] {
            let want = "so <n8> and <n12> said";
            assert_eq!(hides(&[name], &[], "so Testa and @Testa Fake said"), want);
        }
        let name = "Rene\u{200C}\u{301} Fake";
        for said in ["Ren\u{E9} Fake", "Rene Fake", "Rene\u{200D}\u{301} Fake"] {
            let out = hides(&[name], &[], said);
            assert!(
                out.starts_with('<') && out.ends_with('>'),
                "{said:?}: {out}"
            );
        }
    }

    #[test]
    fn a_name_whose_words_an_unseen_character_parts_is_hidden_in_each_spelling() {
        for part in [
            "\u{200B}",
            "\u{2800}",
            "\u{AD}",
            "\u{F8FF}",
            "\u{1}",
            "\u{2800}\u{2800}",
            "\u{200B}\u{1}\u{2060}",
        ] {
            let of = |name: &str| name.replace('|', part);
            let (dana, zoe, jean) = (of("Dana|Example"), of("Zoë|Smithson"), of("Jean-Luc|Test"));
            let junior = of("Dana|Example Jr.");
            for said in [dana.as_str(), "DanaExample", "Dana Example", "dana.example"] {
                for (names, whole) in [(vec![&*dana], vec![]), (vec![], vec![&*dana])] {
                    let got = hides(&names, &whole, &format!("so {said} said"));
                    let hidden = got.starts_with("so <n") && got.ends_with("> said");
                    assert!(hidden && !got.contains("xample"), "{said:?}: {got:?}");
                }
            }
            for (name, said, want) in [
                (&dana, "Dana said", "<n4> said"),
                (&zoe, "Zoë and Zoe Smithson", "Zoë and <n12>"),
                (&jean, "Jean-Luc said", "<n8> said"),
                (&junior, "Dana Example Jr. said", "<n16> said"),
            ] {
                assert_eq!(hides(&[name], &[], said), want, "{name:?}");
            }
            // `hides` has an agent Zoë; without one, the first name is hidden too.
            let people = People {
                names: vec![zoe],
                ..Default::default()
            };
            let out = redact("Zoë, Zoe", Level::Full, &people);
            assert_eq!(out, "\u{E000}n4\u{E001}, \u{E000}n4\u{E001}", "{part:?}");
            // One letter is no first name, and a handle hides none of its words.
            let alex = of("A|lex");
            let got = hides(&[&alex], &[&dana], "a plan by Alex, A lex and Dana");
            assert_eq!(got, "a plan by <n4>, <n8> and Dana", "{part:?}");
        }
    }

    #[test]
    fn a_name_with_an_unseen_character_never_hides_the_hosts_or_an_agents() {
        let said = "Hollis Quent Jr and code-review, codereviewer";
        let names = ["code\u{200B}review", "Hollis Quent\u{2800}Jr"];
        assert_eq!(hides(&[], &names, said), said);
        // Nor when it is theirs that holds one, another or none.
        let people = People {
            host: Some("Hollis\u{200B}Quent".into()),
            agents: vec!["ot\u{AD}ter".into(), "fe\u{200C}rn".into()],
            names: vec!["Ott\u{200D}er".into(), "Fer\u{AD}n".into()],
            whole: vec!["hollis\u{2800}quent".into()],
        };
        let said = "Hollis Quent, HollisQuent, fern and otter";
        assert_eq!(redact(said, Level::Full, &people), said);
    }

    #[test]
    fn a_plain_handle_or_an_address_hides_the_accented_full_name() {
        for (handle, said, want) in [
            ("jose.garcia", "Jos\u{E9} Garc\u{ED}a said", "<n12> said"),
            (
                "priya.natarajan@example.com",
                "Priya Natarajan said",
                "<n16> said",
            ),
            (
                "priya.natarajan+work@example.com",
                "priya_natarajan.1",
                "<n16>.1",
            ),
            ("priya@example.com", "Priya said", "<n8> said"),
            // The host's own address, and a mention that isn't one.
            (
                "hollis.quent.jr@example.com",
                "Hollis Quent Jr said",
                "Hollis Quent Jr said",
            ),
            ("a@b", "a said b", "a said b"),
        ] {
            assert_eq!(hides(&[], &[handle], said), want, "{handle}");
        }
        assert_eq!(
            hides(&["dana.example@example.com"], &[], "Dana Example said"),
            "<n12> said"
        );
    }

    #[test]
    fn a_name_with_an_apostrophe_is_hidden_as_written() {
        for (names, whole) in [
            (vec![], vec!["O'Neil"]),
            (vec![], vec!["o'neil@example.com"]),
            (vec!["O'Neil@example.com"], vec![]),
            (vec!["O\u{2019}Neil"], vec![]),
        ] {
            for said in ["O'Neil", "O\u{2019}Neil", "o-neil"] {
                let got = hides(&names, &whole, &format!("Ask {said} now"));
                assert_eq!(got, "Ask <n8> now", "{said} for {names:?} {whole:?}");
            }
        }
        assert_eq!(hides(&["Mary O'Neil"], &[], "Mary O'Neil"), "<n12>");
    }

    #[test]
    fn a_handle_that_is_part_of_a_shown_name_leaves_that_name_in_view() {
        let said = "Hollis Quent Jr and code-review; Hollis Quent, Quent Jr Li, code";
        assert_eq!(
            hides(&[], &["hollis.quent", "jr.li", "code"], said),
            "Hollis Quent Jr and code-review; <n12>, Quent <n8>, <n4>"
        );
        // An accent apart, a name is still the agent's.
        assert_eq!(hides(&[], &["zoe"], "Zo\u{EB} and zoe"), "Zo\u{EB} and zoe");
    }

    #[test]
    fn a_sign_at_a_handles_edge_is_neither_dropped_nor_in_the_way() {
        for handle in ["yoke-", "-yoke", "yoke.", "yoke_", "_yoke"] {
            assert_eq!(hides(&[], &[handle], "the yoke code"), "the yoke code");
            assert_eq!(hides(&[], &[handle], &format!("({handle})")), "(<n8>)");
        }
        for said in [
            "_ana_reyes",
            "_Ana Reyes",
            "_ana.reyes",
            "Ana Reyes_",
            "_ana-reyes_",
        ] {
            let got = hides(&[], &["_ana.reyes", "ana.reyes_", "_ana.reyes_"], said);
            assert_eq!(got, "<n12>", "{said}");
        }
        assert_eq!(
            hides(&["@Maria Lopez"], &[], "Maria Lopez and Maria"),
            "<n12> and <n8>"
        );
        // The longer match wins, whichever form is the longer to write.
        assert_eq!(hides(&[], &["jo----", "jo.li"], "so jo----li"), "so <n8>");
    }

    #[test]
    fn a_name_that_starts_with_a_control_character_is_searched_for_in_linear_time() {
        let text = format!("{}x", "-".repeat(65_000));
        let start = std::time::Instant::now();
        assert!(hides(&["\u{1}x y"], &["\u{1}x", "\u{1}.x.y"], &text).ends_with("-<n4>"));
        assert!(start.elapsed().as_secs() < 5, "{:?}", start.elapsed());
    }

    #[test]
    fn a_sign_and_a_joiner_in_a_name_dont_match_from_each_of_a_run_of_signs() {
        for sign in ["-", ".", "_"] {
            let text = sign.repeat(2_000) + "x";
            for name in ["-~x", "-~ x", "/~ x", "-~-~x", "~-~x y", "-~"] {
                let name = name.replace('-', sign).replace('~', "\u{200C}");
                let people = People {
                    names: vec![name.clone()],
                    whole: vec![name.clone()],
                    ..People::default()
                };
                for split in [false, true] {
                    let Names::Patterns(patterns) = names(&people, NAMES_LIMIT, split) else {
                        panic!("{name:?} can't be matched");
                    };
                    let read: usize = patterns.find(&text).iter().map(Range::len).sum();
                    assert!(read <= 2 * text.len(), "{name:?} read {read}");
                }
            }
        }
    }

    #[test]
    fn a_long_line_of_settings_is_read_about_as_fast_as_short_lines() {
        let read = |text: &str| spans(text, Level::Full, &People::default());
        let time = |text: &str| {
            let start = std::time::Instant::now();
            read(text);
            start.elapsed()
        };
        for setting in [";token=x", "author=x"] {
            let [line, lines] = [" ", "\n"].map(|end| format!("{setting}{end}").repeat(2_000));
            assert_eq!(read(&line), read(&lines), "{setting}");
            // A busy Mac can slow one try, not all.
            let fast = (0..5).any(|_| time(&line) < time(&lines) * 20);
            assert!(fast, "{setting}");
        }
    }

    #[test]
    fn a_settings_value_ends_where_its_line_or_parameter_does() {
        for (text, hidden) in [
            ("token: a b \u{2003}\rso", "a b"),
            ("token: a b\u{2028}c \r\nso", "a b\u{2028}c"),
            ("token: é", "é"),
            ("?token=é\u{2003}so", "é"),
            ("?token=a;b\rso", "a;b"),
            ("?token=a&so", "a"),
            ("?token=a", "a"),
        ] {
            let found = spans(text, Level::Floor, &People::default());
            let found: Vec<&str> = found.into_iter().map(|(r, _)| &text[r]).collect();
            assert_eq!(found, [hidden], "{text:?}");
        }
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
