//! Read-only view of the local Knightwatch CLI's saved reviews for one repository.
//!
//! The CLI saves each review at
//! `~/.knightwatch/repos/<owner>/<repo>/pr-<N>/<head sha>/<review id>/verdict.json`, with the
//! final editor's review in `accepted/aggregator.md` beside it, where each answered probe is a
//! numbered line: `1. [blocking] [from: security] [bug] <outcome>. Files: <path:line>. Edit: …`.
//! Open probes don't print a severity, so only the `[blocking]` lines are shown.
//!
//! Nothing here runs a review; an incomplete run is reported as failed, never approved.
use crate::quote::sh_quote;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Approved,
    ChangesRequested,
    Failed,
}

#[derive(Debug, Serialize)]
pub struct Review {
    pub pr: u64,
    pub state: State,
    pub reviewed_sha: String,
    pub at: String,
    /// The PR's head now; a different value makes the verdict stale.
    pub current_head: Option<String>,
    pub stale: bool,
    /// The open PRs couldn't be read, so nobody knows whether this verdict is still current.
    pub unchecked: bool,
    pub reasons: Vec<String>,
    pub probes: Vec<String>,
}

#[derive(Deserialize)]
struct Saved {
    head_sha: String,
    verdict: String,
    #[serde(default)]
    reasons: Vec<Reason>,
    #[serde(default)]
    at: String,
}
#[derive(Deserialize)]
struct Reason {
    #[serde(default)]
    code: String,
    #[serde(default)]
    message: String,
}

/// Prints `V<TAB>path<TAB>verdict json` and `P<TAB>path<TAB>probe heading` lines for `repo`.
pub fn script(repo: &str) -> String {
    let dir = format!("/.knightwatch/repos/{}", repo.to_lowercase());
    format!(
        r#"d="$HOME"{}; [ -d "$d" ] || exit 0; for f in "$d"/pr-*/*/*/verdict.json; do [ -f "$f" ] && [ ! -L "$f" ] || continue; printf 'V\t%s\t' "$f"; head -c 65536 "$f" | tr '\n\t' '  '; printf '\n'; a="${{f%/verdict.json}}/accepted/aggregator.md"; [ -f "$a" ] && grep -E '^[0-9]+\. \[blocking\]' "$a" | head -n 20 | while IFS= read -r l; do printf 'P\t%s\t%s\n' "$f" "$l"; done; done; exit 0"#,
        sh_quote(&dir)
    )
}

/// A blocking probe's outcome, without its number, tags, files and edit.
fn probe_text(line: &str) -> String {
    let mut rest = line.trim().trim_start_matches(|c: char| c.is_ascii_digit());
    rest = rest.strip_prefix('.').unwrap_or(rest).trim_start();
    // The template's three tags: severity, `from:` and class.
    for _ in 0..3 {
        let Some(end) = rest.strip_prefix('[').and_then(|t| t.find(']')) else {
            break;
        };
        rest = rest[end + 2..].trim_start();
    }
    let end = [" Files: ", " Edit: "]
        .iter()
        .filter_map(|m| rest.find(m))
        .min()
        .unwrap_or(rest.len());
    let outcome = rest[..end].trim();
    let mut out: String = outcome.chars().take(MAX_PROBE_CHARS).collect();
    if outcome.chars().count() > MAX_PROBE_CHARS {
        out.push('…');
    }
    out
}

const MAX_PROBE_CHARS: usize = 240;

/// `pr-N/<sha>/<id>` from a verdict path, as (N, sha, id).
fn key(path: &str) -> Option<(u64, &str, &str)> {
    let mut parts = path.rsplit('/').skip(1);
    let id = parts.next()?;
    let sha = parts.next()?;
    let pr = parts.next()?.strip_prefix("pr-")?.parse().ok()?;
    Some((pr, sha, id))
}

/// The newest saved review of each open PR, newest PR first. `open_heads` maps every open PR to
/// its head; without it, every PR's review is returned, marked unchecked.
pub fn parse(listing: &str, open_heads: Option<&HashMap<u64, String>>) -> Vec<Review> {
    let mut probes: HashMap<&str, Vec<String>> = HashMap::new();
    let mut newest: HashMap<u64, (&str, &str, &str, Saved)> = HashMap::new();
    for line in listing.lines() {
        let mut cols = line.splitn(3, '\t');
        let (Some(kind), Some(path), Some(rest)) = (cols.next(), cols.next(), cols.next()) else {
            continue;
        };
        if kind == "P" {
            let text = probe_text(rest);
            if !text.is_empty() {
                probes.entry(path).or_default().push(text);
            }
            continue;
        }
        let (Some((pr, sha, id)), Ok(saved)) = (key(path), serde_json::from_str::<Saved>(rest))
        else {
            continue;
        };
        // The CLI refuses a record filed under another commit; so does this view.
        if saved.head_sha != sha {
            continue;
        }
        // Same order as the CLI's history: review id, then sha.
        if newest
            .get(&pr)
            .is_none_or(|(_, s, i, _)| (*i, *s) < (id, sha))
        {
            newest.insert(pr, (path, sha, id, saved));
        }
    }
    let mut out: Vec<Review> = newest
        .into_iter()
        .filter(|(pr, _)| open_heads.is_none_or(|h| h.contains_key(pr)))
        .map(|(pr, (path, _, _, saved))| {
            let incomplete = saved
                .reasons
                .iter()
                .any(|r| r.code == "review_incomplete" || r.code == "review_infra_failed");
            let state = if incomplete {
                State::Failed
            } else if saved.verdict == "APPROVED" {
                State::Approved
            } else {
                State::ChangesRequested
            };
            let current_head = open_heads.and_then(|h| h.get(&pr)).cloned();
            Review {
                pr,
                stale: current_head.as_deref().is_some_and(|h| h != saved.head_sha),
                current_head,
                unchecked: open_heads.is_none(),
                state,
                reviewed_sha: saved.head_sha,
                at: saved.at,
                reasons: saved.reasons.into_iter().map(|r| r.message).collect(),
                probes: probes.remove(path).unwrap_or_default(),
            }
        })
        .collect();
    out.sort_by_key(|a| std::cmp::Reverse(a.pr));
    out
}

/// Open PR numbers and heads from `gh api repos/.../pulls`; None when that isn't a list of PRs.
pub fn open_heads(pulls: &serde_json::Value) -> Option<HashMap<u64, String>> {
    Some(
        pulls
            .as_array()?
            .iter()
            .filter_map(|p| Some((p["number"].as_u64()?, p["head"]["sha"].as_str()?.into())))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: &str = "aaaaaaa1";
    const B: &str = "bbbbbbb2";

    fn line(pr: u64, sha: &str, id: &str, json: &str) -> String {
        format!("V\t/h/.knightwatch/repos/team/app/pr-{pr}/{sha}/{id}/verdict.json\t{json}\n")
    }

    #[test]
    fn newest_review_per_pr_with_its_blocking_probes() {
        let path = format!("/h/.knightwatch/repos/team/app/pr-7/{B}/2/verdict.json");
        let listing = line(
            7,
            A,
            "1",
            &format!(r#"{{"head_sha":"{A}","verdict":"APPROVED","reasons":[],"at":"t1"}}"#),
        ) + &line(
            7,
            B,
            "2",
            &format!(
                r#"{{"head_sha":"{B}","verdict":"NOT APPROVED","reasons":[{{"code":"needs_changes","message":"The final editor requested changes."}}],"at":"t2"}}"#
            ),
        ) + &format!("P\t{path}\t1. [blocking] [from: security] [bug] The session token reaches the query log. Files: src/log.rs:42. Edit: redact it.\n");
        let heads = HashMap::from([(7, B.to_string())]);
        let got = parse(&listing, Some(&heads));
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].state, State::ChangesRequested);
        assert_eq!(got[0].reviewed_sha, B);
        assert!(!got[0].stale);
        assert_eq!(got[0].probes, ["The session token reaches the query log."]);
        assert_eq!(got[0].reasons, ["The final editor requested changes."]);
    }

    #[test]
    fn a_moved_head_is_stale_and_an_incomplete_run_is_never_approved() {
        let listing = line(
            3,
            A,
            "1",
            &format!(r#"{{"head_sha":"{A}","verdict":"APPROVED","reasons":[],"at":"t"}}"#),
        ) + &line(
            4,
            A,
            "1",
            &format!(
                r#"{{"head_sha":"{A}","verdict":"APPROVED","reasons":[{{"code":"review_incomplete","message":"Missing accepted output for aggregator."}}],"at":"t"}}"#
            ),
        );
        let heads = HashMap::from([(3, B.to_string()), (4, A.to_string())]);
        let got = parse(&listing, Some(&heads));
        let pr3 = got.iter().find(|r| r.pr == 3).unwrap();
        assert!(pr3.stale);
        assert_eq!(pr3.current_head.as_deref(), Some(B));
        let pr4 = got.iter().find(|r| r.pr == 4).unwrap();
        assert_eq!(pr4.state, State::Failed);
        assert!(!pr4.stale);
        // Closed or merged: its old verdict isn't anything to act on.
        let open3 = HashMap::from([(3, A.to_string())]);
        assert_eq!(
            parse(&listing, Some(&open3))
                .iter()
                .map(|r| r.pr)
                .collect::<Vec<_>>(),
            [3]
        );
        // Open PRs unknown: every verdict is shown, none as current.
        let unknown = parse(&listing, None);
        assert_eq!(unknown.len(), 2);
        assert!(unknown.iter().all(|r| r.unchecked && !r.stale));
    }

    #[test]
    fn records_filed_under_another_commit_or_unreadable_are_skipped() {
        let listing = line(
            5,
            A,
            "1",
            &format!(r#"{{"head_sha":"{B}","verdict":"APPROVED","at":"t"}}"#),
        ) + &line(6, A, "1", "{not json")
            + "garbage line\n";
        assert!(parse(&listing, None).is_empty());
    }

    #[test]
    fn open_heads_reads_a_pull_list_and_refuses_anything_else() {
        let list = serde_json::json!([{"number": 7, "head": {"sha": A}}, {"number": 8}]);
        assert_eq!(open_heads(&list), Some(HashMap::from([(7, A.to_string())])));
        assert_eq!(
            open_heads(&serde_json::json!({"message": "Bad credentials"})),
            None
        );
    }

    #[test]
    fn probe_text_keeps_only_the_outcome() {
        for (line, want) in [
            (
                "1. [blocking] [from: security] [bug] Leaks. Files: a.rs:1. Edit: x.",
                "Leaks.",
            ),
            (
                "2. [blocking] [from: data] [bug] Drops rows. Edit: lock it.",
                "Drops rows.",
            ),
            (
                "3. [blocking] [from: x] [bug] [redacted] stays. Files: b.rs:2.",
                "[redacted] stays.",
            ),
            ("4. [blocking] [from: x] [bug]", ""),
        ] {
            assert_eq!(probe_text(line), want, "{line}");
        }
        let long = format!("1. [blocking] [from: x] [bug] {}", "é".repeat(300));
        let got = probe_text(&long);
        assert_eq!(got.chars().count(), MAX_PROBE_CHARS + 1);
        assert!(got.ends_with('…'));
    }

    #[test]
    fn script_reads_the_lowercased_repository_folder_and_quotes_odd_names() {
        assert!(script("Team/App").contains(r#"d="$HOME"/.knightwatch/repos/team/app;"#));
        assert!(script("team/a b").contains(r#"d="$HOME"'/.knightwatch/repos/team/a b';"#));
    }
}
