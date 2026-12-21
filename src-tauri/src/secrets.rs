//! Best-effort outbound screen: prefer hiding a suspicious word (including
//! hashes/paths) to leaking a key. This cannot recognize every secret. Keep the
//! policy in sync with secretRedaction.ts and the shared fixtures.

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
    STRICT_PREFIXES.iter().any(|prefix| {
        word.match_indices(prefix).any(|(at, _)| {
            let tail = &word[at + prefix.len()..];
            (at == 0
                || !(word.as_bytes()[at - 1].is_ascii_alphanumeric()
                    || word.as_bytes()[at - 1] == b'_'))
                && tail.len() >= 8
                && tail
                    .bytes()
                    .any(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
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
    let is_word = |c: char| c.is_ascii_alphanumeric() || "_+/=-".contains(c);
    let mut at = 0;
    while let Some(c) = text[at..].chars().next() {
        if let Some(block) = pem.iter().find(|r| r.start == at) {
            out.push(block.clone());
            at = block.end;
            continue;
        }
        let rest = &text[at..];
        let stop = pem
            .iter()
            .find(|r| r.start > at)
            .map_or(text.len(), |r| r.start)
            - at;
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

pub fn redact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for span in spans(text, false) {
        out.push_str(&text[at..span.start]);
        out.push_str(MARKER);
        at = span.end;
    }
    out.push_str(&text[at..]);
    out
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
    let across = spans(&glued, false);
    lines
        .iter()
        .zip(&cores)
        .map(|(l, (core, at))| {
            let end = at + core.len();
            let mut hide = spans(l, false);
            hide.extend(
                across
                    .iter()
                    .filter(|s| s.start < end && s.end > *at)
                    .map(|s| core.start + s.start.max(*at) - at..core.start + s.end.min(end) - at),
            );
            hide.sort_by_key(|r| r.start);
            let mut out = String::with_capacity(l.len());
            let mut done = 0;
            for r in hide {
                if r.end <= done {
                    continue;
                }
                out.push_str(&l[done..r.start.max(done)]);
                out.push_str(MARKER);
                done = r.end;
            }
            out.push_str(&l[done..]);
            out
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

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
