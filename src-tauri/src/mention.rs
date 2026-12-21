//! How Yoke turns a person's name into the handles an @mention can use. The relay's redactor
//! compiles this file with redact.rs, so it uses nothing else from the app.

use unicode_normalization::char::is_combining_mark;
use unicode_normalization::UnicodeNormalization;

/// The handles `personMentions` (src/peopleMentionLogic.ts) makes from `name`, as `mention_key`s:
/// the whole name with hyphens between its words ("Zoë Smith" is `zoe-smith`), and the first name
/// up to its first mark (`zoe`; "Jean-Luc" is `jean`) unless that leaves one letter.
/// Known limits: the first name is kept even when someone else in the room shares it, which the
/// app would drop, and the app's CJK space-joining and script-change hyphens (`scriptRuns`) and
/// its dropping of script-less letters (ʻokina) aren't ported, so those names don't match yet.
pub fn handles(name: &str) -> Vec<String> {
    let key = mention_key(name);
    let word = |c: char| {
        c.is_alphanumeric()
            || is_combining_mark(c)
            || c == '_'
            || c == '\u{200C}'
            || c == '\u{200D}'
    };
    let words: Vec<&str> = key
        .split(|c: char| !word(c))
        .map(|w| {
            w.trim_start_matches(|c: char| {
                is_combining_mark(c) || c == '\u{200C}' || c == '\u{200D}'
            })
        })
        .map(|w| w.trim_end_matches(['\u{200C}', '\u{200D}']))
        .filter(|w| !w.is_empty())
        .collect();
    let mut out = vec![words.join("-")];
    if words.len() > 1 && words[0].chars().count() > 1 {
        out.push(words[0].to_string());
    }
    out.retain(|h| !h.is_empty());
    out
}

/// `mentionKey` in src/thread.ts: lowercase, with accents gone from Latin letters ("Zoë" is
/// `zoe`) while other scripts keep their marks, and ł ø đ ς folded as there. "Latin" here is the
/// Basic, Latin-1, Extended-A/B and Extended Additional letters, not all of Script=Latin.
pub fn mention_key(s: &str) -> String {
    let latin = |c: char| matches!(c, 'A'..='Z' | 'a'..='z' | '\u{C0}'..='\u{24F}' | '\u{1E00}'..='\u{1EFF}');
    let mut out = String::new();
    let mut after_latin = false;
    for c in s.nfd() {
        if is_combining_mark(c) && after_latin {
            continue;
        }
        after_latin = latin(c);
        out.push(c);
    }
    out.nfc()
        .collect::<String>()
        .to_lowercase()
        .chars()
        .map(|c| match c {
            'ł' => 'l',
            'ø' => 'o',
            'đ' => 'd',
            'ς' => 'σ',
            c => c,
        })
        .collect()
}
