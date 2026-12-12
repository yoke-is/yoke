//! Text replacements: words the speech model keeps getting wrong ("Drodeo" for "DROdio"),
//! rewritten in every transcription before it reaches the composer. The table is
//! `replacements.json` in the app's folder, edited in Settings or by hand.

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

/// The table before anyone edits it.
pub fn defaults() -> Vec<Replacement> {
    [
        ("Drodeo", "DROdio"),
        ("Judeo", "DROdio"),
        ("Drodio", "DROdio"),
    ]
    .into_iter()
    .map(|(heard, write)| Replacement {
        heard: heard.into(),
        write: write.into(),
    })
    .collect()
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

/// The saved table, or the defaults when there is no file yet.
pub fn load(dir: &Path) -> io::Result<Vec<Replacement>> {
    Ok(
        match crate::store::read_json::<ReplacementsFile>(&dir.join(FILE))? {
            Some(f) => clean(f.replacements),
            None => defaults(),
        },
    )
}

/// Save the table; returns it as saved. An empty table stays empty (no defaults come back).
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

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric()
}

/// `text` with each heard phrase, as whole words in any capitalization and any spacing between
/// its words, written as the table says. Longer phrases go first, so "Drew Dio" wins over "Drew".
pub fn apply(text: &str, rows: &[Replacement]) -> String {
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
    live.sort_by_key(|(words, _)| std::cmp::Reverse(words.join(" ").chars().count()));
    let mut out = text.to_string();
    for (words, write) in live {
        let pattern = words
            .iter()
            .map(|w| regex::escape(w))
            .collect::<Vec<_>>()
            .join(r"\s+");
        let Ok(re) = regex::RegexBuilder::new(&pattern)
            .case_insensitive(true)
            .build()
        else {
            continue;
        };
        let mut next = String::with_capacity(out.len());
        let mut last = 0;
        let mut from = 0;
        while let Some(m) = re.find_at(&out, from) {
            let before = out[..m.start()].chars().next_back();
            let after = out[m.end()..].chars().next();
            if before.is_some_and(is_word_char) || after.is_some_and(is_word_char) {
                // Inside a longer word: try again one character on.
                from = m.start() + out[m.start()..].chars().next().map_or(1, char::len_utf8);
                continue;
            }
            next.push_str(&out[last..m.start()]);
            next.push_str(write);
            last = m.end();
            from = if m.end() > m.start() {
                m.end()
            } else {
                m.end() + 1
            };
            if from > out.len() {
                break;
            }
        }
        next.push_str(&out[last..]);
        out = next;
    }
    out
}

/// The table for the transcriber, read again whenever the file changes.
pub struct Live {
    path: PathBuf,
    seen: Option<SystemTime>,
    rows: Vec<Replacement>,
}

impl Live {
    pub fn new(dir: &Path) -> Self {
        let mut live = Live {
            path: dir.to_path_buf(),
            seen: None,
            rows: Vec::new(),
        };
        live.refresh();
        live
    }

    fn refresh(&mut self) {
        let stamp = std::fs::metadata(self.path.join(FILE))
            .and_then(|m| m.modified())
            .ok();
        if stamp.is_some() && stamp == self.seen {
            return;
        }
        self.seen = stamp;
        self.rows = load(&self.path).unwrap_or_else(|e| {
            eprintln!("yoke voice: {FILE} unreadable, using the defaults: {e}");
            defaults()
        });
    }

    /// `text` with the current table applied.
    pub fn apply(&mut self, text: &str) -> String {
        self.refresh();
        apply(text, &self.rows)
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
            ("", ""),
        ] {
            assert_eq!(apply(text, &t), want, "{text:?}");
        }
    }

    #[test]
    fn longer_phrases_first_and_heard_text_is_literal() {
        let t = rows(&[("Drew", "Andrew"), ("Drew Dio", "DROdio"), ("a.b", "A-B")]);
        assert_eq!(apply("Drew Dio said a.b", &t), "DROdio said A-B");
        assert_eq!(apply("axb", &t), "axb");
        assert_eq!(apply("hello", &rows(&[("  ", "x")])), "hello");
    }

    #[test]
    fn starts_with_drodios_name_and_saves_what_is_edited() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(load(d.path()).unwrap(), defaults());
        assert_eq!(
            apply("Hi Drodeo and Judeo", &load(d.path()).unwrap()),
            "Hi DROdio and DROdio"
        );
        let saved = save(d.path(), rows(&[(" Drodeo ", " DROdio "), ("", "x")])).unwrap();
        assert_eq!(saved, rows(&[("Drodeo", "DROdio")]));
        assert_eq!(load(d.path()).unwrap(), saved);
        save(d.path(), vec![]).unwrap();
        assert_eq!(load(d.path()).unwrap(), vec![]);
    }

    #[test]
    fn the_live_table_follows_edits_to_the_file() {
        let d = tempfile::tempdir().unwrap();
        let mut live = Live::new(d.path());
        assert_eq!(live.apply("Drodeo"), "DROdio");
        save(d.path(), rows(&[("Yolk", "Yoke")])).unwrap();
        // A second write in the same clock tick could keep the old stamp; nudge it.
        let f = std::fs::File::options()
            .write(true)
            .open(d.path().join(FILE))
            .unwrap();
        f.set_modified(SystemTime::now() + std::time::Duration::from_secs(5))
            .unwrap();
        assert_eq!(live.apply("Drodeo's yolk"), "Drodeo's Yoke");
    }

    #[test]
    fn an_unreadable_file_falls_back_to_the_defaults() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{not json").unwrap();
        assert!(load(d.path()).is_err());
        assert_eq!(Live::new(d.path()).apply("Drodeo"), "DROdio");
    }
}
