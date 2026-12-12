//! Text replacements: words the speech model keeps getting wrong (a name, a product), rewritten
//! in every transcription before it reaches the composer. The table is `replacements.json` in
//! the app's folder, edited in Settings or by hand; it starts empty.
//!
//! Matching is per transcription event, and each event is one stretch of speech: a phrase split
//! across a pause long enough to close the segment is not matched.

use serde::{Deserialize, Serialize};
use std::io;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

pub const FILE: &str = "replacements.json";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Replacement {
    /// What the transcriber writes: whole words, any capitalization.
    pub heard: String,
    /// What to write instead, exactly as typed.
    pub write: String,
}

#[derive(Serialize, Deserialize)]
struct ReplacementsFile {
    replacements: Vec<Replacement>,
}

/// Trimmed rows, without any whose heard text is blank.
fn clean(rows: Vec<Replacement>) -> Vec<Replacement> {
    rows.into_iter()
        .map(|r| Replacement {
            heard: r.heard.trim().to_string(),
            write: r.write.trim().to_string(),
        })
        .filter(|r| !r.heard.is_empty())
        .collect()
}

/// The saved table; empty when there is no file yet.
pub fn load(dir: &Path) -> io::Result<Vec<Replacement>> {
    Ok(
        crate::store::read_json::<ReplacementsFile>(&dir.join(FILE))?
            .map(|f| clean(f.replacements))
            .unwrap_or_default(),
    )
}

/// Like `load`, but a file that can't be parsed (a hand edit gone wrong) is moved aside to
/// `replacements.json.<time>.bad`, kept for the user, so saving from Settings can't overwrite
/// it. Returns the table and where the bad file went.
pub fn load_or_move_aside(dir: &Path) -> io::Result<(Vec<Replacement>, Option<PathBuf>)> {
    match load(dir) {
        Err(e) if e.kind() == io::ErrorKind::InvalidData => {
            let stamp = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let bad = dir.join(format!("{FILE}.{stamp}.bad"));
            eprintln!("yoke: {e}; moved aside to {}", bad.display());
            std::fs::rename(dir.join(FILE), &bad)?;
            Ok((Vec::new(), Some(bad)))
        }
        other => other.map(|rows| (rows, None)),
    }
}

/// Save the table; returns it as saved.
pub fn save(dir: &Path, rows: Vec<Replacement>) -> io::Result<Vec<Replacement>> {
    let replacements = clean(rows);
    crate::store::write_json(
        &dir.join(FILE),
        &ReplacementsFile {
            replacements: replacements.clone(),
        },
    )?;
    Ok(replacements)
}

/// The table compiled for matching. `any` finds where some row might start; each row's own
/// pattern then decides, longest first. Matching runs over the original text in one pass, so a
/// row's written text is never matched again by another row.
pub struct Matcher {
    any: Option<regex::Regex>,
    rows: Vec<(regex::Regex, String)>,
}

impl Matcher {
    pub fn new(rows: &[Replacement]) -> Self {
        let build = |pattern: &str| {
            regex::RegexBuilder::new(pattern)
                .case_insensitive(true)
                .build()
                .map_err(|e| eprintln!("yoke: a text replacement won't compile: {e}"))
                .ok()
        };
        let mut live: Vec<(Vec<&str>, &str)> = rows
            .iter()
            .map(|r| {
                (
                    r.heard.split_whitespace().collect::<Vec<_>>(),
                    r.write.as_str(),
                )
            })
            .filter(|(words, _)| !words.is_empty())
            .collect();
        // Longer phrases first: "Drew Dio" wins over "Drew" where both could match.
        live.sort_by_key(|(words, _)| std::cmp::Reverse(words.join(" ").chars().count()));
        let bodies: Vec<String> = live
            .iter()
            .map(|(words, _)| {
                let escaped: Vec<_> = words.iter().map(|w| regex::escape(w)).collect();
                escaped.join(r"\s+")
            })
            .collect();
        // Each row is anchored, and tried only at a start `any` found. A row that won't compile
        // is left out of both, so it can't turn off the others.
        let (rows, kept): (Vec<_>, Vec<_>) = bodies
            .iter()
            .zip(&live)
            .filter_map(|(body, (_, write))| {
                let re = build(&format!("^(?:{body})"))?;
                Some(((re, write.to_string()), format!("(?:{body})")))
            })
            .unzip();
        let any = if rows.is_empty() {
            None
        } else {
            build(&kept.join("|"))
        };
        Matcher { any, rows }
    }

    /// `text` with each heard phrase, as whole words in any capitalization and any spacing
    /// between its words, written as the table says.
    pub fn apply(&self, text: &str) -> String {
        let Some(any) = &self.any else {
            return text.to_string();
        };
        let word = |c: Option<char>| c.is_some_and(char::is_alphanumeric);
        let whole = |at: usize, end: usize| {
            end > at && !word(text[..at].chars().next_back()) && !word(text[end..].chars().next())
        };
        let mut out = String::with_capacity(text.len());
        let mut last = 0;
        let mut from = 0;
        while let Some(m) = any.find_at(text, from) {
            let at = m.start();
            let hit = self.rows.iter().find_map(|(re, write)| {
                let end = at + re.find(&text[at..])?.end();
                whole(at, end).then_some((end, write))
            });
            match hit {
                Some((end, write)) => {
                    out.push_str(&text[last..at]);
                    out.push_str(write);
                    last = end;
                    from = end;
                }
                // Inside a longer word: look again one character on.
                None => from = at + text[at..].chars().next().map_or(1, char::len_utf8),
            }
            if from > text.len() {
                break;
            }
        }
        out.push_str(&text[last..]);
        out
    }
}

/// `text` with `rows` applied; see [`Matcher::apply`].
pub fn apply(text: &str, rows: &[Replacement]) -> String {
    Matcher::new(rows).apply(text)
}

/// The table for the transcriber, compiled again only when the file changes.
pub struct Live {
    dir: PathBuf,
    /// The file's modification time when last read; `Some(None)` once read with no file there.
    seen: Option<Option<SystemTime>>,
    matcher: Matcher,
}

impl Live {
    pub fn new(dir: &Path) -> Self {
        let mut live = Live {
            dir: dir.to_path_buf(),
            seen: None,
            matcher: Matcher::new(&[]),
        };
        live.refresh();
        live
    }

    fn refresh(&mut self) {
        let stamp = std::fs::metadata(self.dir.join(FILE))
            .and_then(|m| m.modified())
            .ok();
        if self.seen == Some(stamp) {
            return;
        }
        self.seen = Some(stamp);
        match load(&self.dir) {
            Ok(rows) => self.matcher = Matcher::new(&rows),
            // Mid-edit or hand-broken: keep the last good table until the file reads again.
            Err(e) => eprintln!("yoke voice: {FILE} unreadable, keeping the last table: {e}"),
        }
    }

    /// `text` with the current table applied.
    pub fn apply(&mut self, text: &str) -> String {
        self.refresh();
        self.matcher.apply(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(pairs: &[(&str, &str)]) -> Vec<Replacement> {
        pairs
            .iter()
            .map(|(h, w)| Replacement {
                heard: h.to_string(),
                write: w.to_string(),
            })
            .collect()
    }

    /// Give the file a modification time the live table hasn't seen, as a later edit would.
    fn touch(dir: &Path, secs: u64) {
        std::fs::File::options()
            .write(true)
            .open(dir.join(FILE))
            .unwrap()
            .set_modified(SystemTime::now() + std::time::Duration::from_secs(secs))
            .unwrap();
    }

    #[test]
    fn rewrites_whole_words_in_any_case_and_spacing() {
        let t = rows(&[
            ("Drodeo", "DROdio"),
            ("Judeo", "DROdio"),
            ("Drew Dio", "DROdio"),
            ("yolk", "Yoke"),
        ]);
        for (text, want) in [
            (
                "Tell Drodeo the build is green.",
                "Tell DROdio the build is green.",
            ),
            ("judeo, are you there?", "DROdio, are you there?"),
            ("Is that Drodeo's branch?", "Is that DROdio's branch?"),
            ("Ask drew  dio about it", "Ask DROdio about it"),
            ("Judeo Judeo", "DROdio DROdio"),
            ("The yolk app", "The Yoke app"),
            ("The yolks are fine", "The yolks are fine"),
            ("Drodeoish and éJudeo", "Drodeoish and éJudeo"),
            ("ayolk yolk", "ayolk Yoke"),
            ("", ""),
        ] {
            assert_eq!(apply(text, &t), want, "{text:?}");
        }
    }

    #[test]
    fn longer_phrases_first_and_heard_text_is_literal() {
        let t = rows(&[("Drew", "Andrew"), ("Drew Dio", "DROdio"), ("a.b", "A-B")]);
        assert_eq!(
            apply("Drew Dio said a.b to Drew", &t),
            "DROdio said A-B to Andrew"
        );
        assert_eq!(apply("axb", &t), "axb");
        assert_eq!(apply("hello", &rows(&[("  ", "x")])), "hello");
    }

    #[test]
    fn a_shorter_row_still_matches_where_a_longer_one_runs_into_a_word() {
        let t = rows(&[("Drew", "Andrew"), ("Drew Dio", "DROdio")]);
        assert_eq!(apply("Drew Dioxide", &t), "Andrew Dioxide");
        assert_eq!(apply("Drew Dio, yes", &t), "DROdio, yes");
        let t = rows(&[
            ("Drew", "Andrew"),
            ("Drew Dio", "DROdio"),
            ("Drew Dio Sr", "Senior"),
        ]);
        assert_eq!(
            apply("DREW  dio srx and drew  DIOX", &t),
            "DROdio srx and Andrew  DIOX"
        );
    }

    #[test]
    fn of_two_rows_hearing_the_same_words_the_first_wins() {
        let t = rows(&[("yolk", "Yoke"), ("Yolk", "YOLK")]);
        assert_eq!(apply("the yolk app", &t), "the Yoke app");
    }

    #[test]
    fn written_text_is_not_rewritten_again() {
        let t = rows(&[("alpha", "beta"), ("beta", "gamma")]);
        assert_eq!(apply("alpha beta", &t), "beta gamma");
    }

    #[test]
    fn starts_empty_and_saves_what_is_edited() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(load(d.path()).unwrap(), vec![]);
        let saved = save(d.path(), rows(&[(" Drodeo ", " DROdio "), ("", "x")])).unwrap();
        assert_eq!(saved, rows(&[("Drodeo", "DROdio")]));
        assert_eq!(load(d.path()).unwrap(), saved);
        save(d.path(), vec![]).unwrap();
        assert_eq!(load(d.path()).unwrap(), vec![]);
    }

    #[test]
    fn an_unreadable_file_is_moved_aside_for_settings_not_overwritten() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{hand edit gone wrong").unwrap();
        let (table, bad) = load_or_move_aside(d.path()).unwrap();
        assert_eq!(table, vec![]);
        let bad = bad.expect("moved aside");
        assert_eq!(
            std::fs::read_to_string(bad).unwrap(),
            "{hand edit gone wrong"
        );
        assert!(!d.path().join(FILE).exists());
        assert_eq!(load_or_move_aside(d.path()).unwrap(), (vec![], None));
    }

    #[test]
    fn the_live_table_follows_edits_and_keeps_the_last_good_one() {
        let d = tempfile::tempdir().unwrap();
        let mut live = Live::new(d.path());
        assert_eq!(live.apply("Drodeo"), "Drodeo");
        save(d.path(), rows(&[("Drodeo", "DROdio")])).unwrap();
        touch(d.path(), 5);
        assert_eq!(live.apply("Drodeo's yolk"), "DROdio's yolk");
        std::fs::write(d.path().join(FILE), "{not json").unwrap();
        touch(d.path(), 10);
        assert_eq!(live.apply("Drodeo"), "DROdio");
        // Moved aside by Settings: no file means no replacements.
        std::fs::remove_file(d.path().join(FILE)).unwrap();
        assert_eq!(live.apply("Drodeo"), "Drodeo");
    }
}
