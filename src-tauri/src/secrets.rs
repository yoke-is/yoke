//! Best-effort outbound screen: prefer hiding a suspicious word (including
//! hashes/paths) to leaking a key. This cannot recognize every secret. Keep the
//! policy in sync with secretRedaction.ts and the shared fixtures; only this side
//! looks past a terminal's codes so far.

use crate::redact::{terminal_codes, CODE_READ_AS};
use regex::Regex;
use std::ops::Range;
use std::sync::LazyLock;

pub const MARKER: &str = "[REDACTED SECRET]";
const PREFIXES: &[&str] = &[
    "sk-ant-",
    "sk-",
    "spk_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "xoxr-",
    "xoxs-",
    "AKIA",
    "ASIA",
];

/// Links anyone may open by design, so their ids aren't keys; only a known
/// prefix in the id is hidden. Only `<base><id>`, for the kinds of Chief share
/// link confirmed so far and with at most one trailing `/`, counts: anything
/// else is screened like any other word.
const PUBLIC_LINKS: &[&str] = &[
    "https://chief.bot/shared/capture/",
    "https://chief.bot/shared/chat/",
];

fn prefixed(word: &str) -> bool {
    PREFIXES.iter().any(|prefix| {
        word.match_indices(prefix).any(|(at, _)| {
            (at == 0 || !word.as_bytes()[at - 1].is_ascii_alphanumeric())
                && word.len() - at - prefix.len()
                    >= if matches!(*prefix, "AKIA" | "ASIA") {
                        16
                    } else {
                        8
                    }
        })
    })
}

fn suspicious(word: &str) -> bool {
    if prefixed(word) {
        return true;
    }
    if word.len() < 32 {
        return false;
    }
    let mut counts = [0usize; 128];
    for b in word.bytes() {
        counts[b as usize] += 1;
    }
    let entropy: f64 = counts
        .iter()
        .filter(|n| **n > 0)
        .map(|n| {
            let p = *n as f64 / word.len() as f64;
            -p * p.log2()
        })
        .sum();
    entropy >= 4.0
        || (word.len() >= 40 && word.bytes().all(|b| b.is_ascii_hexdigit()) && entropy >= 3.0)
}

/// The public link `rest` starts with, and its id: a base, then an id, then at most one `/`.
fn public_link(rest: &str) -> Option<(&str, &str)> {
    let base = PUBLIC_LINKS.iter().find(|base| rest.starts_with(**base))?;
    let id = &rest[base.len()..];
    let len = id
        .find(|c: char| !(c.is_ascii_alphanumeric() || "_-".contains(c)))
        .unwrap_or(id.len());
    let word = |c: char| c.is_ascii_alphanumeric() || "_+/=-".contains(c);
    let mut end = len;
    if id[len..].starts_with('/') && !id[len + 1..].starts_with(word) {
        end += 1;
    }
    if !(1..=64).contains(&len) || id[end..].starts_with(word) {
        return None;
    }
    Some((&rest[..base.len() + end], &id[..len]))
}

/// Prefixes only the strict screen knows: keys whose shape is common enough in
/// ordinary words that the outbound screen to agents leaves them alone. Each
/// counts only at the start of a word or after punctuation, not inside a
/// snake_case name, and only before a tail with a capital or a digit, as keys
/// have and `npm_package_version` doesn't.
const STRICT_PREFIXES: &[&str] = &[
    "sk_", "rk_", "pk_", "npm_", "glpat-", "AIza", "xapp-", "shpat_", "eyJ",
];

fn strict_prefixed(word: &str) -> bool {
    let telling = |b: &u8| b.is_ascii_uppercase() || b.is_ascii_digit();
    let last = word.as_bytes().iter().rposition(telling);
    STRICT_PREFIXES.iter().any(|prefix| {
        word.match_indices(prefix).any(|(at, _)| {
            let tail = at + prefix.len();
            (at == 0
                || !(word.as_bytes()[at - 1].is_ascii_alphanumeric()
                    || word.as_bytes()[at - 1] == b'_'))
                && word.len() - tail >= 8
                && last.is_some_and(|last| last >= tail)
        })
    })
}

/// A run of 24 or more hex digits anywhere in the word, or a UUID: a full SHA
/// or an id, whatever its entropy.
fn strict_hex(word: &str) -> bool {
    let mut run = 0;
    for b in word.bytes() {
        run = if b.is_ascii_hexdigit() { run + 1 } else { 0 };
        if run >= 24 {
            return true;
        }
    }
    static UUID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
            .expect("valid")
    });
    UUID.is_match(word)
}

/// A PEM block from its BEGIN line to its END line, or to the end of the text
/// when the END line is missing.
static PEM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"-----BEGIN [A-Z0-9 ]*-----(?s:.*?)(?:-----END [A-Z0-9 ]*-----|\z)").expect("valid")
});

/// The shortest tail a key is taken to have: each kind above has at least this.
const KEY_TAIL: usize = 16;

/// Byte ranges of the keys of a known kind in `text`, and of private keys, in order. For text that is
/// refused when it has one, so it leaves out what the screen hides only for looking random, such as a
/// hash, and a prefix before ordinary words (`sk-folding-cube`).
pub fn known_keys(text: &str) -> Vec<Range<usize>> {
    let mut all = past_codes(text, keys_as_written);
    all.sort_by_key(|r| (r.start, r.end));
    all.dedup();
    all
}

fn keys_as_written(text: &str) -> Vec<Range<usize>> {
    static PREFIX: LazyLock<Regex> = LazyLock::new(|| {
        let all: Vec<String> = (PREFIXES.iter().chain(STRICT_PREFIXES))
            .map(|p| regex::escape(p))
            .collect();
        Regex::new(&all.join("|")).expect("valid")
    });
    static PRIVATE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----").expect("valid")
    });
    let bytes = text.as_bytes();
    let mut out: Vec<Range<usize>> = Vec::new();
    let mut from = 0;
    while let Some(m) = PREFIX.find_at(text, from) {
        from = m.start() + 1;
        let prefix = m.as_str();
        // The `n` of a line break written out isn't part of the word after it.
        let escape = m.start() > 1
            && bytes[m.start() - 2] == b'\\'
            && matches!(bytes[m.start() - 1], b'n' | b'r' | b't');
        let before = m.start().checked_sub(1).map(|i| bytes[i]);
        let inside = before.is_some_and(|b| {
            b.is_ascii_alphanumeric() || (b == b'_' && STRICT_PREFIXES.contains(&prefix))
        });
        if inside && !escape {
            continue;
        }
        // A web token's parts are joined by dots, and its first is the same in most of them.
        let more: &[u8] = if prefix == "eyJ" { b"_-.+/=" } else { b"_-" };
        let aws = matches!(prefix, "AKIA" | "ASIA");
        let is_key = |b: &&u8| match aws {
            true => b.is_ascii_uppercase() || b.is_ascii_digit(),
            false => b.is_ascii_alphanumeric() || more.contains(b),
        };
        let tail = &bytes[m.end()..];
        // Enough of it to judge by, so a long run of near misses isn't read over and over. A web
        // token's first part can be long, and what tells it comes after that.
        let enough = if prefix == "eyJ" { 8192 } else { 200 };
        let start = tail.iter().take(enough).take_while(is_key);
        let (mut len, mut telling) = (0, false);
        for b in start {
            len += 1;
            telling |= b.is_ascii_uppercase() || b.is_ascii_digit();
        }
        if len < KEY_TAIL || !telling || !like_a_key(prefix, &text[m.end()..m.end() + len]) {
            continue;
        }
        from = m.end() + tail.iter().take_while(is_key).count();
        // OpenSSH names its kinds of security key this way.
        if text[from..].starts_with("@openssh.com") {
            continue;
        }
        out.push(m.start()..from);
    }
    for m in PRIVATE.find_iter(text) {
        if let Some(len) = private_key(&text[m.end()..]) {
            out.push(m.start()..m.end() + len);
        }
    }
    out
}

/// Whether `tail` is what follows `prefix` in a key of that kind, and not in a name that starts alike,
/// as a database's `pk_OrderLineItems_OrderId` does.
fn like_a_key(prefix: &str, tail: &str) -> bool {
    static PARTS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("[A-Z][a-z]+|[a-z]+|[A-Z]+").expect("valid"));
    match prefix {
        // Other data in base64 starts alike. Only a web token has a dot and more after it.
        "eyJ" => tail
            .split_once('.')
            .is_some_and(|(_, more)| more.len() >= 8),
        "sk_" | "rk_" | "pk_" | "npm_" | "shpat_" => tail.split(['_', '-']).any(|run| {
            // Letters by chance change case more often than words do.
            let short = || PARTS.find_iter(run).count() * 10 >= run.len() * 3;
            run.len() >= KEY_TAIL && (run.bytes().any(|b| b.is_ascii_digit()) || short())
        }),
        _ => true,
    }
}

/// How much of `rest`, which follows a private key's BEGIN line, is that key, or `None` when none is,
/// as where code only names the line.
fn private_key(rest: &str) -> Option<usize> {
    let marked = rest.find("-----");
    let end = marked.unwrap_or(rest.len());
    let in_key = |b: &u8| b.is_ascii_alphanumeric() || b"+/=".contains(b);
    let mut at = 0;
    for run in rest.as_bytes()[..end].split(|b| !in_key(b)) {
        // Settings of an encrypted key come first, and take a line or two.
        if at > 300 {
            return None;
        }
        let random = run.iter().any(u8::is_ascii_uppercase)
            && run.iter().any(u8::is_ascii_lowercase)
            && run.iter().any(|b| b.is_ascii_digit() || b"+/=".contains(b));
        if run.len() >= 32 && random {
            // With no END line it goes on for as long as a key could, line breaks in code included.
            let broken = |b: &u8| !(in_key(b) || b.is_ascii_whitespace() || b"\\\"',".contains(b));
            let on = || rest.as_bytes()[at..].iter().position(broken);
            return marked.or_else(|| Some(on().map_or(end, |n| at + n)));
        }
        at += run.len() + 1;
    }
    None
}

/// Byte ranges of `text` the screen hides. `strict` is the screen for text that
/// leaves the project: no public-link exemption, more prefixes, JWTs whole
/// (dots joined into the word), every long hex run, UUIDs and PEM blocks.
pub fn spans(text: &str, strict: bool) -> Vec<Range<usize>> {
    let mut out: Vec<Range<usize>> = Vec::new();
    let pem: Vec<Range<usize>> = if strict {
        PEM.find_iter(text).map(|m| m.range()).collect()
    } else {
        Vec::new()
    };
    // Each is dropped as it is passed.
    let mut pem = pem.into_iter().peekable();
    let is_word = |c: char| c.is_ascii_alphanumeric() || "_+/=-".contains(c);
    let mut at = 0;
    while let Some(c) = text[at..].chars().next() {
        if let Some(block) = pem.next_if(|r| r.start == at) {
            at = block.end;
            out.push(block);
            continue;
        }
        let rest = &text[at..];
        let stop = pem.peek().map_or(text.len(), |r| r.start) - at;
        let (len, hide) = match public_link(rest).filter(|_| !strict) {
            Some((link, id)) => (link.len(), prefixed(id)),
            None if is_word(c) => {
                let mut len = rest.find(|c| !is_word(c)).unwrap_or(rest.len()).min(stop);
                let jwt = strict && rest.starts_with("eyJ");
                if jwt {
                    len = rest
                        .find(|c: char| !(is_word(c) || c == '.'))
                        .unwrap_or(rest.len())
                        .min(stop);
                    len = rest[..len].trim_end_matches('.').len();
                }
                let word = &rest[..len];
                let hide = suspicious(word)
                    || (strict
                        && ((jwt && len >= 11) || strict_prefixed(word) || strict_hex(word)));
                (len, hide)
            }
            None => (c.len_utf8(), false),
        };
        if hide {
            out.push(at..at + len);
        }
        at += len;
    }
    out
}

/// The most codes after one that a stretch of text read from it goes on past, within its line, so what
/// reading a line of many colours costs stays bounded.
const CODES_READ: usize = 8;

/// What `find` finds in `text`, however a terminal's codes in it are read, as byte ranges of it, not
/// sorted. A colour's code ends in a letter, which joins a key after it, and one inside a key splits
/// it. So the text is read as written, with each code as the end of a word, and with the codes left
/// out: whole, and from each code between two parts of a word on, for a key with one on both sides.
pub(crate) fn past_codes(
    text: &str,
    find: impl Fn(&str) -> Vec<Range<usize>>,
) -> Vec<Range<usize>> {
    let mut hits = find(text);
    let Some((coded, map)) = terminal_codes(text) else {
        return hits;
    };
    let original = |r: Range<usize>| map[r.start].start..map[r.end - 1].end;
    hits.extend(find(&coded).into_iter().map(original));
    let mut without = |stretch: Range<usize>| {
        let mut left = String::with_capacity(stretch.len());
        let mut went = Vec::with_capacity(stretch.len());
        for (at, c) in coded[stretch.clone()].char_indices() {
            if c != CODE_READ_AS {
                left.push(c);
                went.extend((0..c.len_utf8()).map(|b| stretch.start + at + b));
            }
        }
        let found = find(&left).into_iter();
        hits.extend(found.map(|r| original(went[r.start]..went[r.end - 1] + 1)));
    };
    without(0..coded.len());
    let mut before = false;
    for (at, c) in coded.char_indices() {
        if c != CODE_READ_AS {
            before = c.is_ascii_alphanumeric() || c == '_';
            continue;
        }
        let from = at + c.len_utf8();
        if before && !coded[from..].starts_with(CODE_READ_AS) {
            let mut codes = 0;
            let end = coded[from..].find(|c: char| {
                codes += usize::from(c == CODE_READ_AS);
                c == '\n' || codes > CODES_READ
            });
            without(from..end.map_or(coded.len(), |len| from + len));
        }
    }
    hits
}

/// `text` with each of `hide`, byte ranges of it in any order, as one `mark`. A part of what
/// another one hid adds no second marker.
pub(crate) fn marked(text: &str, mut hide: Vec<Range<usize>>, mark: &str) -> String {
    hide.sort_by_key(|r| r.start);
    let mut out = String::with_capacity(text.len());
    let mut done = 0;
    for r in hide {
        if r.end <= done {
            continue;
        }
        if r.start >= done {
            out.push_str(&text[done..r.start]);
            out.push_str(mark);
        }
        done = r.end;
    }
    out.push_str(&text[done..]);
    out
}

pub fn redact(text: &str) -> String {
    marked(text, past_codes(text, |t| spans(t, false)), MARKER)
}

/// The groups a shape in [`LABELLED`] names its value with; `o` follows an option, and
/// `p` follows "the password is".
const GROUPS: [&str; 7] = ["u", "v", "w", "x", "y", "o", "p"];
/// What follows an option when it is only written about: "the --token option".
const PROSE: [&str; 17] = [
    "a",
    "and",
    "argument",
    "as",
    "field",
    "flag",
    "for",
    "from",
    "in",
    "is",
    "option",
    "or",
    "parameter",
    "setting",
    "to",
    "value",
    "with",
];
/// What follows "the password is" when a sentence goes on. Any other word there is taken for the
/// password, so one people do use as a password ("secret", "correct") isn't here.
const SENTENCE: &str = "
    a about against allowed already also always an and any asked at available being below blank
    by case-sensitive changed checked copied created currently empty encrypted entered expired
    expiring for from generated given good handled hashed here hidden in incorrect invalid it
    just kept left loaded longer masked missing needed never no not now of off ok okay on only
    optional or out passed printed read redacted refused rejected required reset revoked rotated
    safe saved sent set shared shown still stored that the there this to too typed typically
    unchanged unknown unset used valid what when where wrong yours";
/// What [`redact_for_memory`] hides by its shape: a labelled value, a sign-in in a link, a
/// header or option that carries one, and a link that opens something for whoever holds it. The
/// value is the group with a name in [`GROUPS`], else the match.
static LABELLED: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    // `password: x`, `DB_PASSWORD=x`, `"apiKey": "x"`, `**Token:** x`, `secret_key_base => 'x'`.
    let label = [
        r"pass(?:word|wd|code|phrase)|(?:\b|_)pass",
        r"secret(?:[_\- ]?(?:access[_\- ]?)?key)?(?:[_\- ]?base)?",
        r"(?:api|access|private|signing|encryption|webhook)[_\- ]?key(?:[_\- ]?id)?|token",
    ]
    .join("|");
    // Quoted in escaped JSON, in quotes (a backslash keeps the next character in), or bare.
    let quoted = r#"\\"(?P<u>(?:\\\\(?:\\.)?|[^"\\\n])+)|"(?P<v>(?:\\.|[^"\\\n])+)|'(?P<w>(?:\\.|[^'\\\n])+)|`(?P<x>[^`\n]+)"#;
    // After "the password is", a quote before a space closes one opened earlier.
    let opened = r#"\\"(?P<u>(?:\\\\(?:\\.)?|[^"\\\s])(?:\\\\(?:\\.)?|[^"\\\n])*)|"(?P<v>(?:\\.|[^"\\\s])(?:\\.|[^"\\\n])*)|'(?P<w>(?:\\.|[^'\\\s])(?:\\.|[^'\\\n])*)|`(?P<x>[^`\s][^`\n]*)"#;
    let said =
        r"(?i)\b(?:password|passcode|passphrase|api key|secret key|access token)\s+(?:is|was)\b";
    let filler = r"(?:now|still|currently|just|set\s+to|changed\s+to|reset\s+to)";
    let bare = r#"(?:[^\s"'`*]|\*+[^\s"'`*])+(?:["'`][^\s"'`*,;]+)*"#;
    let value = &format!(r#"(?:{quoted}|(?P<y>[^\s"'`,;]+(?:["'`][^\s"'`,;]+)*))"#);
    let user = r"(?:-[a-z]{0,6}u|--user)[\s=]*";
    let sep = r#"(?:\\?["'`*_]){0,4}\s*(?::=|=>|=|:)[*_]{0,3}\s*"#;
    [
        &format!("(?i)(?:{label}){sep}{value}"),
        // `PWD=/folder` is where a shell is.
        r#"(?i)(?:\b|_)pwd["']?\s*(?::=|=>|=|:)\s*["']?(?P<v>[^\s"'/~=>][^\s"']*)"#,
        // `the password is x`, `the API key was changed to x`.
        &format!(
            r#"{said}\s*(?:{filler}\s+)*\**(?:{opened}|["'`*]*(?P<p>{bare}))"#
        ),
        // `the password is: x`, `the password is as follows: x`: a colon names the value,
        // even where it hides a word of an ordinary sentence. After other words the colon needs a
        // space, or it is a link's or a time's.
        &format!(
            r#"{said}(?:(?:[\s*_]+{filler})*[\s*_]*:|(?:[ \t*_]+[^\s:"'`.,;!?]+){{1,5}}[ \t*_]*:[*_]*\s)[\s*_]*(?:{opened}|["'`*]*(?P<y>{bare}))"#
        ),
        &format!(
            r#"(?i)--(?:password|passwd|token|secret|api-?key)\s+(?:{quoted}|(?P<o>[^\s"'`-]\S*))"#
        ),
        // `curl -u name:password`.
        &format!(
            r#"(?i)(?:^|\s){user}(?P<n>(?:[^\s:"'+)]|\+[0-9])[^\s:"']*):(?:{quoted}|(?P<y>(?:[^\s"'`/]|/[^\s/])\S*))"#
        ),
        &format!(
            r#"(?i)(?:^|\s){user}(?:"(?P<n>(?:[^\s:"+]|\+[0-9])[^\s:"]*):(?P<v>(?:\\.|[^"\\\n])+)|'(?P<m>(?:[^\s:'+]|\+[0-9])[^\s:']*):(?P<w>[^'\n]+))"#
        ),
        r"(?i)\b(?:authorization\s*:\s*)?(?:bearer|basic)\s+(?P<v>[A-Za-z0-9._~+/=-]{16,})",
        r"(?i)\b(?:set-)?cookie\s*:\s*(?P<v>[^\s=:;,]+=[^\n]+)",
        r"[A-Za-z][A-Za-z0-9+.-]*://[^\s/@:]*:(?P<v>[^\s/@]+)@",
        // Yoke's invites, and any link whose fragment holds a key: it opens for whoever has it.
        r"(?i)https?://[^\s<>()/]+/join/[^\s<>()]+|yoke://join/[^\s<>()]+",
        r"(?i)[a-z][a-z0-9+.-]*://[^\s<>()#]+#(?:[^\s<>()]*&)?(?:(?:k|i|w|key|token)=[^\s<>()]+|[a-z_]+=[a-z0-9_-]{16,}[^\s<>()]*)",
        r"(?i)[?&](?:key|(?:x-(?:amz|goog)-)?(?:sig|signature)|auth|code)=(?P<v>[^\s&#<>()]{8,})",
        r"(?i)https://(?:hooks\.slack\.com/(?:services|workflows|triggers)|(?:\w+\.)?discord(?:app)?\.com/api/webhooks)/[^\s<>()]+",
    ]
    .iter()
    .map(|r| Regex::new(r).expect("valid"))
    .collect()
});

/// A random key with no known prefix: it changes between letters and digits, or upper and lower
/// case, more often than words, names and file paths do. Hashes, UUIDs, other all-hex ids and
/// Yoke's own message ids aren't one, and a path is judged a part at a time too.
fn random_key(word: &str) -> bool {
    static IDS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}",
            r"|[0-9a-f]{16,}|[0-9A-F]{16,}",
            // A ULID made since 2004 and for centuries yet.
            r"|\b01[0-9A-HJKMNP-TV-Z]{24}\b|\b01[0-9a-hjkmnp-tv-z]{24}\b",
        ))
        .expect("valid")
    });
    static PARTS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("[A-Z][a-z]+|[a-z]+|[A-Z]+|[0-9]+").expect("valid"));
    let word = &IDS.replace_all(word, "");
    let changes = |kinds: &[u8]| kinds.windows(2).filter(|p| p[0] != p[1]).count();
    // Upper case, lower case and digits, broken by the few other characters a key may have. It
    // changes among them often, and in short parts: "iPhone15ProMax" changes as often, but its
    // parts are words, and "linux-x64-1-2" has short parts, but changes seldom. A short name packed
    // with initials, "OAuth2PKCEFlowWithS256", comes close, so fewer than 32 characters must change
    // more. Of random keys in both cases, about 4 in 100 of 20 characters slip by, and fewer than
    // 1 in 100 of 32.
    let mixed = |w: &str| {
        let kinds: Vec<u8> = w
            .bytes()
            .filter(u8::is_ascii_alphanumeric)
            .map(|b| b.is_ascii_uppercase() as u8 + 2 * b.is_ascii_digit() as u8)
            .collect();
        let changed = if w.len() < 32 { 4 } else { 3 };
        kinds.contains(&2)
            && changes(&kinds) * 10 >= kinds.len() * changed
            && PARTS.find_iter(w).count() * 10 >= kinds.len() * 3
    };
    // One unbroken run. In one case, digits all through it are enough: "base64Sha256Digest" has
    // as many, so a run in both cases needs the short parts too.
    let run = |w: &str| {
        let digits: Vec<u8> = w.bytes().map(|b| b.is_ascii_digit() as u8).collect();
        let one_case = !(w.bytes().any(|b| b.is_ascii_lowercase())
            && w.bytes().any(|b| b.is_ascii_uppercase()));
        let short = PARTS.find_iter(w).count() * 10 >= w.len() * 3;
        w.len() >= 20 && ((changes(&digits) >= 4 && (one_case || short)) || mixed(w))
    };
    word.split(['/', '-', '_', '+', '=']).any(run)
        || word.split('/').any(|w| w.len() >= 32 && mixed(w))
        || (word.len() >= 40 && mixed(word))
}

/// `text` for Memory, whose people chose to send their chat to Sparkle: passwords, API keys,
/// tokens and invite links are hidden, and ordinary ids, hashes, links and file paths stay, which
/// [`redact`] would hide.
pub fn redact_for_memory(text: &str) -> String {
    let mut hide: Vec<Range<usize>> = PEM.find_iter(text).map(|m| m.range()).collect();
    for shape in LABELLED.iter() {
        for c in shape.captures_iter(text) {
            let value = GROUPS.iter().find_map(|n| c.name(n));
            if c.name("o").is_some_and(|o| {
                PROSE.contains(&o.as_str().trim_end_matches(|c: char| !c.is_alphanumeric()))
            }) {
                continue;
            }
            // "The password is required." goes on with a sentence, not a password.
            if c.name("p").is_some_and(|p| {
                let ends = |c: char| ".,;:?)]…—_\"'`".contains(c);
                let word = p.as_str().trim_matches(ends).to_lowercase();
                word.is_empty()
                    || SENTENCE
                        .split_whitespace()
                        .any(|w| w == word.trim_end_matches('!'))
            }) {
                continue;
            }
            // `docker run -u 1000:1000` and `-u node:node` name a user and a group.
            let number = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
            if c.name("n")
                .or(c.name("m"))
                .zip(value)
                .is_some_and(|(n, v)| {
                    let closing = ['`', '"', '\'', '.', ',', ';', ')', ']'];
                    let (n, v) = (n.as_str(), v.as_str().trim_end_matches(closing));
                    n == v || (number(n) && number(v)) || (n.starts_with('$') && v.starts_with('$'))
                })
            {
                continue;
            }
            hide.push(value.or_else(|| c.get(0)).expect("a match").range());
        }
    }
    let is_word = |c: char| c.is_ascii_alphanumeric() || "_+/=-".contains(c);
    let mut at = 0;
    while let Some(c) = text[at..].chars().next() {
        let rest = &text[at..];
        if !is_word(c) {
            at += c.len_utf8();
            continue;
        }
        // A link anyone may open by design; only a known prefix in its id is hidden.
        if let Some((link, id)) = public_link(rest) {
            if prefixed(id) {
                hide.push(at..at + link.len());
            }
            at += link.len();
            continue;
        }
        let end = |ok: &dyn Fn(char) -> bool| rest.find(|c| !ok(c)).unwrap_or(rest.len());
        let jwt = rest.starts_with("eyJ");
        let len = if jwt {
            rest[..end(&|c| is_word(c) || c == '.')]
                .trim_end_matches('.')
                .len()
        } else {
            end(&is_word)
        };
        let word = &rest[..len];
        if (jwt && len >= 11) || prefixed(word) || strict_prefixed(word) || random_key(word) {
            hide.push(at..at + len);
        }
        at += len;
    }
    marked(text, hide, MARKER)
}

/// `lines` with each secret-looking word replaced by [`MARKER`], a word a terminal wrapped onto
/// the next line included, gluing each line trimmed of its spaces, the way a wrap pads it (see
/// [`redact_lines_glued`]).
pub fn redact_lines(lines: &[&str]) -> Vec<String> {
    redact_lines_glued(lines, str::trim)
}

/// `lines` with each secret-looking word replaced by [`MARKER`], a word a terminal wrapped onto
/// the next line included. A word is hidden when it looks like a secret in its own line or in the
/// lines' text glued end to end, where `part` picks the slice of each line that is glued (its text
/// trimmed of spaces, the inside of a box, or the whole line), and a glued word is hidden on each
/// line it crosses. Gluing can also join two unrelated words at a break and hide both: hiding too
/// much is the safe side.
pub fn redact_lines_glued(lines: &[&str], part: impl Fn(&str) -> &str) -> Vec<String> {
    // Each line's glued part, as a range of the line, and where it starts in `glued`.
    let mut glued = String::new();
    let cores: Vec<(Range<usize>, usize)> = lines
        .iter()
        .map(|l| {
            let core = part(l);
            let start = (core.as_ptr() as usize).wrapping_sub(l.as_ptr() as usize);
            assert!(
                core.len() <= l.len() && start <= l.len() - core.len(),
                "part must return a slice of its line"
            );
            let at = glued.len();
            glued.push_str(core);
            (start..start + core.len(), at)
        })
        .collect();
    let across = past_codes(&glued, |t| spans(t, false));
    lines
        .iter()
        .zip(&cores)
        .map(|(l, (core, at))| {
            let end = at + core.len();
            let mut hide = past_codes(l, |t| spans(t, false));
            hide.extend(
                across
                    .iter()
                    .filter(|s| s.start < end && s.end > *at)
                    .map(|s| core.start + s.start.max(*at) - at..core.start + s.end.min(end) - at),
            );
            marked(l, hide, MARKER)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_push_is_stopped_by_keys_of_a_known_kind_and_not_by_what_only_looks_like_one() {
        let tail = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
        let key = |prefix: [&str; 2]| format!("{}{tail}", prefix.concat());
        let token = key(["gh", "p_"]);
        let long = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7";
        let (begin, end) = (["-----BEGIN PRI", "VATE KEY-----"].concat(), "-----END");
        let aws = ["AKI", "A1B2C3D4E5F6G7H8J"].concat();
        let web = ["eyJhbGciOiJIUzI1NiJ9", ".eyJzdWIiOiIxMjM0In0.abc_DEF-123"].concat();
        let long_web = ["eyJ", &tail.repeat(100), ".eyJzdWIiOiIxMjM0In0.abc_DEF"].concat();
        for (text, found) in [
            (format!("TOKEN={token}\n"), token.clone()),
            (format!("\"a\\n{token}\""), token.clone()),
            (format!("\u{1b}[32m{token}\u{1b}[0m"), token.clone()),
            (format!("https://me:{token}@host/x"), token.clone()),
            (key(["sk-an", "t-"]), key(["sk-an", "t-"])),
            (key(["glp", "at-"]), key(["glp", "at-"])),
            (format!("id: {aws};"), aws.clone()),
            (format!("'{web}'"), web.clone()),
            (format!("'{long_web}'"), long_web.clone()),
            (key(["sk_li", "ve_"]), key(["sk_li", "ve_"])),
            (key(["np", "m_"]), key(["np", "m_"])),
            (
                format!("x{begin}\n{long}\n{end}"),
                format!("{begin}\n{long}\n"),
            ),
            (
                format!("{begin}\\n{long}\");é"),
                format!("{begin}\\n{long}\""),
            ),
        ] {
            let all: Vec<&str> = known_keys(&text).into_iter().map(|r| &text[r]).collect();
            assert_eq!(all, [found.as_str()], "{text:?}");
        }
        for text in [
            "0123456789abcdef0123456789abcdef01234567".into(),
            "sk-folding-cube-spinner { } .task-A1b2C3d4E5f6G7h8I9j0 {}".into(),
            "i18n/sk-SK/LC_MESSAGES/strings-2024.po npm_config_registry_url".into(),
            format!(
                "if text.contains(\"{begin}\") {{ return aFunctionWithAVeryLongNameIndeedYes() }}"
            ),
            format!("{}{long}\n{end}", begin.replace("PRIVATE", "PUBLIC")),
            tail.to_string(),
            "CONSTRAINT pk_OrderLineItems_OrderId npm_package_devDependencies_typescript".into(),
            "pk_OrganizationMembershipInvitations".into(),
            "data:application/json;base64,eyJ2ZXJzaW9uIjozLCJzb3VyY2VzIjpbXX0=".into(),
            "sk-ecdsa-sha2-nistp256@openssh.com,sk-ssh-ed25519-cert-v01@openssh.com".into(),
        ] {
            assert!(known_keys(&text).is_empty(), "{text:?}");
        }
    }

    #[test]
    fn memory_hides_passwords_keys_and_invite_links() {
        let key = ["b4Rk9TqZ2wLmX7vNcP3s", "YhG8jD5fKa1eU6oVi0Bz"].concat();
        let slashed = ["wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYEXAMPLEKEY"].concat();
        let hex = "9f86d081884c7d659a2feaa0c55ad015";
        for (text, secret) in [
            ("password: hunter2".to_string(), "hunter2"),
            ("DB_PASSWORD=s3cr.t! next".into(), "s3cr.t!"),
            (r#"{"apiKey": "two words"}"#.into(), "two words"),
            ("the password is Tr0ub4dor&3".into(), "Tr0ub4dor"),
            (format!("API key: {hex}"), hex),
            ("GH_TOKEN=abc123".into(), "abc123"),
            (["ghp_", "abcdefghijklmnop1234"].concat(), "ghp_"),
            (["sk-ant-", "api03-abcdefgh12345678"].concat(), "sk-ant"),
            (format!("sk_live_{}", "a1".repeat(12)), "sk_live"),
            (["AKIA", "IOSFODNN7EXAMPLE"].concat(), "AKIA"),
            (format!("use {key} here"), &key[..]),
            (format!("aws {slashed}"), &slashed[..]),
            (
                ["eyJ", "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-def_1"].concat(),
                "eyJ",
            ),
            (
                "Authorization: Bearer abcdefghijklmnop".into(),
                "abcdefghijklmnop",
            ),
            (["postgres://me:", "pa55@db.host/x"].concat(), "pa55"),
            (
                "-----BEGIN KEY-----\nMIIabc\n-----END KEY-----".into(),
                "MIIabc",
            ),
            (
                "join https://yoke.is/join/acme/0123456789abcdef#i=abc&w=def ok".into(),
                "0123456789abcdef",
            ),
            ("yoke://join/0123456789abcdef#k=xyz&i=abc".into(), "xyz"),
            ("https://yoke.is/s/item#k=abcdefgh".into(), "abcdefgh"),
        ] {
            let out = redact_for_memory(&text);
            assert!(
                out.contains(MARKER) && !out.contains(secret),
                "{text} -> {out}"
            );
        }
        for text in [
            "password => 'hunter2'",
            "password := hunter2",
            "\"password\" => \"hunter2\"",
            "SECRET_KEY=hunter2",
            "secretKey: 'hunter2'",
            "secret_key_base: hunter2",
            "AWS_SECRET_ACCESS_KEY=hunter2",
            "MYSQL_PWD=hunter2",
            "**Password:** hunter2",
            "**Password**: hunter2",
            r#"{\"password\": \"hunter2\"}"#,
            "the password is **hunter2**",
            "login --password hunter2",
            "curl -u me:hunter2 host",
            "Cookie: session=hunter2",
            "https://api.test/v1?key=hunter2hunter2",
            r#"password="abc\hunter2""#,
            r#"password="\hunter2""#,
            r#"{"password": "p@ss\"hunter2"}"#,
            r#"{\"password\": \"p@ss\\\"hunter2\"}"#,
            "password=abc\"hunter2",
            r#"login --password "correct horse hunter2""#,
            "login --password 'correct horse hunter2'",
            "login --password abchunter2",
            r#"curl -s -u "me:two hunter2" host"#,
            "curl -s \\\n  --user me:hunter2 host",
            "the password is ab*hunter2",
            "curl -u me+ci@example.com:hunter2 host",
            "curl -fsSu me:hunter2 host",
            "curl -u 12345:hunter2 host",
            "curl -u $USER:hunter2 host",
            "curl -u `whoami`:hunter2 host",
            "curl -u 'me:two hunter2' host",
            "curl -u +15551234567:hunter2 host",
            r#"curl -u "+15551234567:hunter2" host"#,
            r#"curl -u 12345:"two hunter2" host"#,
            "curl https://api.test/v1/items\n    -u me:hunter2",
            r#"curl -u me:"two hunter2" host"#,
            "curl --user=me:/hunter2 host",
        ] {
            let out = redact_for_memory(text);
            assert!(!out.contains("hunter2"), "{text} -> {out}");
        }
        for text in [
            "the password is swordfish",
            "The password is Swordfish.",
            "the passcode was swordfish, then log in",
            "my passphrase is: swordfish",
            "the password is \"swordfish\"",
            "the password is 'blue swordfish'",
            "the password is **`swordfish`**",
            "the password is ab\"swordfish",
            "the password is now swordfish",
            "the password was changed to swordfish",
            "the password was changed to: swordfish",
            "the password is set to: swordfish",
            "the password is set to:swordfish",
            "the password was changed to:swordfish",
            "the password is kept in the vault: swordfish",
            "**The password is:** swordfish",
            "**The password is now:** swordfish",
            "The password is here: swordfish",
            "the password is as follows:\nswordfish",
            r#"the password is \"blue swordfish\""#,
            "the password is now: swordfish",
            r#"{\"text\": \"the password is \\\"swordfish\\\"\"}"#,
            "the api key is swordfish",
            "the access token is swordfish",
        ] {
            let out = redact_for_memory(text);
            assert!(
                out.contains(MARKER) && !out.to_lowercase().contains("swordfish"),
                "{text} -> {out}"
            );
        }
        // A colon or quotes name the value, even one that is an ordinary word.
        for text in ["the password is: required", "the password is \"required\""] {
            let out = redact_for_memory(text);
            assert!(!out.contains("required"), "{text} -> {out}");
        }
        let hex = "9f86d081884c7d65".repeat(4);
        for link in [
            format!("https://yoke.is/preview/site#link={hex}"),
            format!("https://yoke.is/live/room/stream#t={hex}"),
            ["https://hooks.slack.com/", "services/T0AAA/B0BBB/CcDdEe"].concat(),
            ["https://discord.com/", "api/webhooks/123/abc"].concat(),
        ] {
            assert_eq!(redact_for_memory(&link), MARKER, "{link}");
        }
        for name in ["X-Amz-Signature", "X-Goog-Signature", "sig"] {
            assert_eq!(
                redact_for_memory(&format!("https://files.test/a.zip?part=1&{name}={hex}")),
                format!("https://files.test/a.zip?part=1&{name}={MARKER}")
            );
        }
        // Unlabelled keys: 20 characters in both cases, lower case and digits, upper-case base32, and base64 with slashes.
        for key in [
            ["kQvT7bXw", "RzLmPq3YdNsG"].concat(),
            ["q7x2mz9k4w", "b8n3v6c1r5t0y2p9j4", "h7g1d8"].concat(),
            ["MZ2XG4DB", "OJRHA3DF", "NZ2GKY3U", "MFZWK5DP"].concat(),
            ["Zk9/aB3xQ7+mN2pR5", "/tY8uW1sD4fG6hJ0kL", "cV7bE2qX=="].concat(),
        ] {
            assert_eq!(redact_for_memory(&key), MARKER);
        }
        assert_eq!(
            redact_for_memory("password: hunter2, then log in"),
            format!("password: {MARKER}, then log in")
        );
    }

    #[test]
    fn memory_keeps_ordinary_ids_hashes_links_and_paths() {
        for text in [
            "merged 82bc9c3e2301086344716d98e2ae750fb59402b6 to main",
            "e2b6cf19-0e03-4c30-9772-bf2f70dd2aa0",
            "msg-01MAFH0EKRFX7SSBBR01N179Q2 and yoke-sdvir",
            "/Users/ana/Library/Application Support/is.yoke.app/memory-accounts/projects.json",
            "src-tauri/src/components/memoryView/MemoryTimelineAndGraph2.test.ts",
            "https://github.com/yoke-is/yoke/pull/2607/files#diff-9f86d081884c7d659a2feaa0c55ad015",
            "https://chief.bot/shared/capture/c0b76988465fcafc8d70da9b8ee6f5dbc9c02455156d0f4d",
            "wt.noindex/kitchen-174-142bb490/yoke-app/src-tauri/target/debug/deps",
            "The password field wraps. A token costs money, and the secret is patience.",
            "https://example.com/rejoin/x and src/thread/join/mod.rs",
            "https://github.com/acme/app/blob/main/join/mod.rs#L10-L20",
            "https://videos.test/watch?v=abc#t=120",
            "projects/01m9vshhsr4wah1kks03jh3sk4/memory/account.json",
            "HTTPSConnectionPoolManagerFactoryBean2 and iPhone15ProMaxSimulatorScreenshot",
            "PWD=/Users/ana/work and the compass: north",
            "v0-rust-linux-clippy-Linux-x64-5711143c-355cd422",
            "yoke/canvas/b-1/sends/19700101T000000Z-c1",
            "date -u +%Y-%m-%dT%H:%M:%SZ and docker run -u 1000:1000 app",
            r#"date -u "+%Y-%m-%dT%H:%M:%SZ" and docker run -u node:node app"#,
            r#"`docker run -u 1000:1000`, (docker run -u 1000:1000) or -u "node:node"."#,
            "docker run -u $(id -u):$(id -g) app, -u $UID:$GID or -u 'node:node'",
            "date -u +[%H:%M:%S] or date -u +T%H:%M",
            "use cookie::Cookie; then the cookie: the banner that asks",
            "the --token option, or --password for a prompt",
            "`--token option`, the --token option? and the --secret parameter;",
            "open -u https://example.com/a and useOAuth2PKCEFlowWithS256",
            "the password is **required**",
            "The password is wrong, and the API key is not set.",
            "the access token is expired; the password was changed and sent",
            "the password isn't saved, and the password is.",
            "the password is at https://example.com/a and was set at 10:30",
            "tell me what the password is now? The password is here, and that password is wrong!",
            r#"let s = "the password is " + pw; the label "Your password is" appears twice"#,
            "the passphrase is stored in the Keychain and the password is never sent",
            "base64EncodeSha256Digest and sha256WithRsa2048Signature",
            "a_long_snake_case_function_name_that_keeps_every_word_readable_v2",
        ] {
            assert_eq!(redact_for_memory(text), text);
        }
    }

    #[test]
    fn redact_lines_hides_a_key_wrapped_over_lines_and_keeps_the_rest() {
        // Built here so no raw text in the file matches a provider's key pattern.
        let key = format!("gh{}_Q7xZ9kLmP2wR8tY4uN6v", 'p');
        let (a, b, c) = (&key[..4], &key[4..12], &key[12..]);
        // Three lines, indented and padded the way a terminal wraps, with accents beside the key
        // and a CR left by a CRLF line ending.
        let lines = [
            format!("  café token: {a}   \r"),
            format!("   {b}"),
            format!("   {c} — naïve"),
            String::new(),
            "after".to_string(),
        ];
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        assert_eq!(
            redact_lines(&lines),
            [
                "  café token: [REDACTED SECRET]   \r",
                "   [REDACTED SECRET]",
                "   [REDACTED SECRET] — naïve",
                "",
                "after",
            ]
        );
        // A key whole on one line is hidden there; a line with none is kept as written.
        let one = format!("x {key} y");
        assert_eq!(
            redact_lines(&[&one, "plain words here"]),
            ["x [REDACTED SECRET] y", "plain words here"]
        );
        assert!(redact_lines(&[]).is_empty());
    }

    /// The ways a text is screened here past a terminal's codes: whole, and its lines glued trimmed or whole.
    fn screens(text: &str) -> [(&'static str, String); 3] {
        let lines: Vec<&str> = text.split('\n').collect();
        fn whole(line: &str) -> &str {
            line
        }
        [
            ("redact", redact(text)),
            ("redact_lines", redact_lines(&lines).join("\n")),
            ("whole lines", redact_lines_glued(&lines, whole).join("\n")),
        ]
    }

    #[test]
    fn a_key_beside_a_terminal_code_or_split_by_one_is_hidden_on_every_screen() {
        for code in crate::redact::tests::CODES {
            for (a, b) in [
                ("ghp_ABCDEF", "GHIJKLMNOPQRSTUVWX"),
                ("AKIAABCD", "EFGHIJKLMNOP"),
            ] {
                for (screen, out) in screens(&format!("see {code}{a}{b}\u{1b}[0m done")) {
                    assert_eq!(
                        out,
                        format!("see {code}{MARKER}\u{1b}[0m done"),
                        "{screen} {code:?}"
                    );
                }
                for text in [
                    format!("see {a}{code}{b} done"),
                    format!("so{code}{a}{b}{code}more"),
                    format!("so{code}{a}\u{1b}[7m{b}{code}more"),
                ] {
                    for (screen, out) in screens(&text) {
                        assert!(
                            !out.contains(a) && !out.contains(b),
                            "{screen} {text:?}: {out:?}"
                        );
                        assert!(out.ends_with("done") || out.ends_with(MARKER), "{out:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_coloured_key_wrapped_onto_the_next_line_is_hidden_on_both() {
        for code in crate::redact::tests::CODES {
            for text in [
                format!("see {code}AKIAABCD\nEFGHIJKLMNOP{code} done"),
                format!("see AKIAABCD{code}\n{code}EFGHIJKLMNOP done"),
            ] {
                // Only these two glue lines.
                for (screen, out) in &screens(&text)[1..] {
                    assert!(
                        !out.contains("ABCD") && !out.contains("EFGH"),
                        "{screen} {text:?}: {out:?}"
                    );
                    assert!(out.starts_with("see ") && out.ends_with(" done"), "{out:?}");
                }
            }
        }
    }

    #[test]
    fn a_coloured_key_that_starts_a_line_is_hidden_though_the_line_before_ends_in_a_word() {
        for code in crate::redact::tests::CODES {
            let text = format!("and so\nAKIAABCD{code}EFGHIJKLMNOP done");
            for (screen, out) in screens(&text) {
                assert_eq!(out, format!("and so\n{MARKER} done"), "{screen} {code:?}");
            }
        }
    }

    #[test]
    fn a_key_whose_first_letter_could_end_a_code_is_hidden_on_every_screen() {
        for cut in ["\u{1b}[", "\u{1b}("] {
            for (screen, out) in screens(&format!("{cut}AKIAABCDEFGHIJKLMNOP done")) {
                assert_eq!(out, format!("{cut}{MARKER} done"), "{screen}");
            }
        }
    }

    #[test]
    fn a_key_in_a_line_of_many_colours_is_hidden_and_the_rest_stays() {
        let line =
            "\u{1b}[34msrc\u{1b}[0m/\u{1b}[1mmain\u{1b}[0m.\u{1b}[33mrs\u{1b}[0m ".repeat(12);
        let key = "so\u{1b}[31mghp_ABCDEF\u{1b}[1mGHIJKLMNOPQRSTUVWX\u{1b}[0m";
        for (screen, out) in screens(&format!("{line}{key} ok")) {
            assert_eq!(
                out,
                format!("{line}so\u{1b}[31m{MARKER}\u{1b}[0m ok"),
                "{screen}"
            );
        }
    }

    #[test]
    fn coloured_text_with_no_key_is_unchanged_on_every_screen() {
        let listing =
            "\u{1b}[34msrc\u{1b}[0m/\u{1b}[1mmain\u{1b}[0m.\u{1b}[33mrs\u{1b}[0m ".repeat(20);
        for said in [
            listing.as_str(),
            "\u{1b}[1m\u{1b}[32m    Finished\u{1b}[0m `dev` profile in 3.20s",
            "test redact::tests::x ... \u{1b}[32mok\u{1b}(B\u{1b}[m",
            "\u{1b}[31m-old\u{1b}[m\n\u{1b}[32m+new\u{1b}[m",
            "rate(http_requests_total[5m]) > 3, left[mid:hi] and a[m[K]",
            "cut short \u{1b}[31",
            "\u{1b}[31",
        ] {
            for (screen, out) in screens(said) {
                assert_eq!(out, said, "{screen}");
            }
        }
    }

    #[test]
    fn shared_outbound_redaction_cases() {
        let cases: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../test-fixtures/secret-redaction.json"))
                .unwrap();
        for case in cases {
            let text = case["input"].as_str().unwrap();
            assert_eq!(
                redact(text),
                case["output"].as_str().unwrap(),
                "{}",
                case["name"]
            );
        }
    }
}
