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

fn suspicious(word: &str) -> bool {
    if PREFIXES.iter().any(|prefix| {
        word.match_indices(prefix).any(|(at, _)| {
            (at == 0 || !word.as_bytes()[at - 1].is_ascii_alphanumeric())
                && word.len() - at - prefix.len()
                    >= if matches!(*prefix, "AKIA" | "ASIA") {
                        16
                    } else {
                        8
                    }
        })
    }) {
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

pub fn redact(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let is_word = |c: char| c.is_ascii_alphanumeric() || "_+/=-".contains(c);
    let mut start = 0;
    for (at, c) in text.char_indices() {
        if !is_word(c) {
            let word = &text[start..at];
            out.push_str(if suspicious(word) { MARKER } else { word });
            out.push(c);
            start = at + c.len_utf8();
        }
    }
    let word = &text[start..];
    out.push_str(if suspicious(word) { MARKER } else { word });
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
