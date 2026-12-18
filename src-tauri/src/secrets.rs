//! Best-effort outbound screen: prefer hiding a suspicious word (including
//! hashes/paths) to leaking a key. This cannot recognize every secret. Keep the
//! policy in sync with secretRedaction.ts and the shared fixtures.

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

pub fn redact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let is_word = |c: char| c.is_ascii_alphanumeric() || "_+/=-".contains(c);
    let mut rest = text;
    while let Some(c) = rest.chars().next() {
        let (piece, hide) = if let Some((link, id)) = public_link(rest) {
            (link, prefixed(id))
        } else if is_word(c) {
            let word = &rest[..rest.find(|c| !is_word(c)).unwrap_or(rest.len())];
            (word, suspicious(word))
        } else {
            (&rest[..c.len_utf8()], false)
        };
        out.push_str(if hide { MARKER } else { piece });
        rest = &rest[piece.len()..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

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
