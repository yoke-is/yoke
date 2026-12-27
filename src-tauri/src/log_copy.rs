//! Copy logs: Yoke's recent log, for a coding agent or a helper. The copy holds only what is known
//! to be safe, and says `[hidden]` for the rest: a line keeps the fixed words of the log call that
//! wrote it (`log-formats` reads every call's as the app compiles), and of its fields only a count,
//! a duration, one of Yoke's own ids, the call's own words and the kind of an error. A line no
//! call is known to write is hidden whole, but for its time and level. Nothing looks for private
//! details, so nothing has to recognize one.

use regex::Regex;
use std::sync::LazyLock;

#[cfg(test)]
#[path = "../log-formats/src/scan.rs"]
mod scan;

/// What a log call puts in one place of its line; see `log-formats/src/scan.rs`.
#[derive(Debug)]
enum Field {
    Number,
    Id,
    Words(&'static [&'static str]),
    Error,
    Hidden,
}

/// One log call: its fixed words, and the fields between them.
#[derive(Debug)]
struct Format {
    words: &'static [&'static str],
    fields: &'static [Field],
}

/// The line of every log call in this crate.
const FORMATS: &[Format] = log_formats::formats!();
/// Its source files, which a panic names.
const FILES: &[&str] = log_formats::files!();

/// Lines Yoke logs through a function of its own, which the build can't read from the call.
const OTHERS: &[Format] = &[
    Format {
        words: &["(earlier, from the log file)"],
        fields: &[],
    },
    Format {
        words: &["(this run)"],
        fields: &[],
    },
    Format {
        words: &["yoke ui: ", ""],
        fields: &[Field::Error],
    },
    Format {
        words: &[
            "yoke ui: slow redraw: ",
            " ms, ",
            " events in the thread on screen",
        ],
        fields: &[Field::Number, Field::Number],
    },
    Format {
        words: &[
            "yoke ui: slow redraw: ",
            " ms, ",
            " events in the thread on screen, ",
            " ms building it, window ",
            "",
        ],
        fields: &[
            Field::Number,
            Field::Number,
            Field::Number,
            Field::Words(&["showing", "hidden"]),
        ],
    },
];

const HIDDEN: &str = "[hidden]";

/// The kinds of error a hidden error text may still name: the system's and the network's own
/// words, which say nothing of what was being done or to whom.
const KINDS: &str = r"(?i)\b(?:connection (?:refused|reset|closed|aborted)|timed out|no such file or directory|permission denied|broken pipe|network is unreachable|no route to host|host key verification failed|could not resolve host(?:name)?|address already in use|file exists|directory not empty|no space left on device|too many open files|operation not permitted|unexpected end of file|EOF while parsing|invalid utf-8|os error \d{1,3}|exit (?:status|code):? \d{1,3}|status code \d{3})\b";

/// The log lines as the copy shows them.
pub fn clean(lines: &[String]) -> String {
    lines
        .iter()
        // A line in the ring can hold breaks of its own; each part is a line to judge.
        .flat_map(|l| l.split(['\n', '\r']))
        .map(line)
        .collect::<Vec<_>>()
        .join("\n")
}

/// One line: its time and level as they are, then what is known of the rest.
fn line(text: &str) -> String {
    static START: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,9})?(?: ?[+-]\d{4}|Z)? +)?(?:(?:ERROR|WARN|INFO|DEBUG|TRACE):? +)?").unwrap()
    });
    let start = START.find(text).map_or(0, |m| m.end());
    let (kept, rest) = text.split_at(start);
    if rest.is_empty() {
        return kept.to_string();
    }
    let known = panic_place(rest).or_else(|| {
        // The call whose fixed words cover most of the line is the one that wrote it.
        let all = FORMATS.iter().chain(OTHERS);
        let fits = all.filter_map(|f| Some((fixed(f), shown(f, rest)?)));
        fits.max_by_key(|(fixed, _)| *fixed).map(|(_, text)| text)
    });
    format!("{kept}{}", known.unwrap_or_else(|| HIDDEN.to_string()))
}

/// How many characters of a format are fixed.
fn fixed(format: &Format) -> usize {
    format.words.iter().map(|w| w.len()).sum()
}

/// `text` as `format` lets it be shown, or None when the format can't have written it.
fn shown(format: &Format, text: &str) -> Option<String> {
    let first = format.words[0];
    // A format that starts with a field, or hardly has words, would claim any line.
    if first.chars().filter(|c| c.is_alphabetic()).count() < 4 {
        return None;
    }
    if format.fields.is_empty() {
        return (text == first).then(|| text.to_string());
    }
    let early = values(format.words, text)?;
    // Where a field's text repeats the fixed words, the fields could be cut in more than one
    // way. One that isn't the same both ways may be a piece of another, so it is hidden.
    let late = values_from_the_end(format.words, text)?;
    let mut out = first.to_string();
    for (i, field) in format.fields.iter().enumerate() {
        // The same place, not only the same text: another place can hold an equal number.
        let sure = std::ptr::eq(early[i], late[i]);
        out += &value(field, early[i], sure);
        out += format.words[i + 1];
    }
    Some(out)
}

/// What stands between the first and last of `words` in `text`, and the words that part it.
fn inside<'a, 'w>(words: &'w [&'w str], text: &'a str) -> Option<(&'a str, &'w [&'w str])> {
    let (first, rest) = words.split_first()?;
    let (last, middle) = rest.split_last()?;
    let text = text.strip_prefix(first)?.strip_suffix(last)?;
    Some((text, middle))
}

/// The text of each field, with every fixed word at the first place it can stand.
fn values<'a>(words: &[&str], text: &'a str) -> Option<Vec<&'a str>> {
    let (mut text, middle) = inside(words, text)?;
    let mut out = Vec::new();
    for word in middle {
        let (value, after) = text.split_once(word)?;
        out.push(value);
        text = after;
    }
    out.push(text);
    Some(out)
}

/// The same, with every fixed word at the last place it can stand.
fn values_from_the_end<'a>(words: &[&str], text: &'a str) -> Option<Vec<&'a str>> {
    let (mut text, middle) = inside(words, text)?;
    let mut out = Vec::new();
    for word in middle.iter().rev() {
        let (before, value) = text.rsplit_once(word)?;
        out.push(value);
        text = before;
    }
    out.push(text);
    out.reverse();
    Some(out)
}

/// What `text` may show in `field`: all of it when it is what the field is known to hold.
fn value(field: &Field, text: &str, sure: bool) -> String {
    static NUMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\d{1,6}(?:\.\d{1,9})?(?:ns|µs|ms|s)?$").unwrap());
    static ID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[0-7][0-9A-HJKMNP-TV-Z]{25}$").unwrap());
    static KIND: LazyLock<Regex> = LazyLock::new(|| Regex::new(KINDS).unwrap());
    let safe = match field {
        Field::Number => NUMBER.is_match(text),
        Field::Id => ID.is_match(text),
        Field::Words(said) => said.contains(&text),
        Field::Error => {
            let mut kinds: Vec<String> = Vec::new();
            for kind in KIND.find_iter(text) {
                let kind = kind.as_str().to_lowercase();
                if !kinds.contains(&kind) {
                    kinds.push(kind);
                }
            }
            return match kinds.is_empty() {
                true => HIDDEN.to_string(),
                false => format!("{HIDDEN} ({})", kinds.join(", ")),
            };
        }
        Field::Hidden => false,
    };
    if safe && sure {
        text.to_string()
    } else {
        HIDDEN.to_string()
    }
}

/// A panic's first line, with where in Yoke's own code it happened. Its message is a line of its
/// own, and hidden as one.
fn panic_place(text: &str) -> Option<String> {
    static PANIC: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(yoke: panic in thread|thread) '.*'(?: \(\d+\))?:? panicked at (src/[a-z0-9_/]+\.rs)(:\d{1,6}:\d{1,6}):$").unwrap()
    });
    let c = PANIC.captures(text)?;
    let place = match FILES.contains(&&c[2]) {
        true => format!("{}{}", &c[2], &c[3]),
        false => HIDDEN.to_string(),
    };
    Some(format!("{} {HIDDEN} panicked at {place}:", &c[1]))
}

/// The text Copy logs puts on the clipboard: what it holds, then the lines.
pub fn text(version: &str, os: &str, lines: &[String]) -> String {
    let mut body = clean(lines);
    let all = body.lines().count();
    let head = |lines: String| {
        format!(
            "Yoke {version}\n{os}\n\nYoke's recent log ({lines}). It keeps only what Yoke knows to be safe: the fixed words of its \
             own log lines, times, counts, durations, its own ids and the kinds of errors. Everything else reads \
             {HIDDEN}: chat, names, projects, file contents, paths, links, keys and tokens, email addresses, phone \
             numbers, street and IP addresses, the rest of an error, and any line Yoke doesn't recognize.\n\n"
        )
    };
    let whole = head(format!("{all} lines"));
    if whole.len() + body.len() <= crate::report::MAX_DIAGNOSTICS {
        return whole + &body;
    }
    let longest = head(format!("the newest {all} of {all} lines"));
    let room = crate::report::MAX_DIAGNOSTICS.saturating_sub(longest.len());
    // From the start of a line, so none is cut into something else.
    let cut = body.len().saturating_sub(room);
    let from = body.as_bytes()[cut..].iter().position(|b| *b == b'\n');
    body = from.map_or(String::new(), |at| body[cut + at + 1..].to_string());
    let kept = body.lines().count();
    head(format!("the newest {kept} of {all} lines")) + &body
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(line: &str) -> String {
        clean(&[line.to_string()])
    }

    /// What the review rounds got past the cleaner this replaced, each with the words that must
    /// not show: rounds 1 to 11 from the pull request's description, 12 on from its comments.
    fn leaks() -> Vec<(String, Vec<&'static str>)> {
        let key = ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].concat();
        let plain = [
            // 1 to 3: chat quoted in another tool's error, and a project's names.
            (
                "ticket \"please move the launch party to thursday\" wasn't confirmed",
                vec!["launch", "thursday"],
            ),
            ("agent said ship zeppelin", vec!["zeppelin"]),
            (
                "Harbor Lights in ~/dev/harbor-lights/a and HarborLights",
                vec!["arbor", "ights"],
            ),
            // 4 and 5: other quote marks, nested and unpaired.
            (
                r#"body={\"text\":\"fire bob quietly\"} sent"#,
                vec!["fire", "bob", "quietly"],
            ),
            (
                "`fire bob` and «the merger» and 'agents' plan' and 5\" of „rumour",
                vec!["bob", "merger", "plan", "rumour"],
            ),
            // 6 and 7: a message with a link, and scripts without spaces.
            (
                "see https://example.com/doc then fire bob and/or alice",
                vec!["example", "bob", "alice"],
            ),
            ("明日の取締役会でボブを解雇して", vec!["取締役", "ボブ"]),
            // 8 to 10: a key's name away from its value.
            (
                r#"cfg {"label": "two words", "password": hunter2xq}"#,
                vec!["hunter2", "label"],
            ),
            (
                r#"cfg {"password": $Winter77!aB3aB3aB3}"#,
                vec!["Winter77", "aB3"],
            ),
            // 11: short and folder project names, names that are words, a commit.
            (
                "zed-12 in ~/dev/zed for May and Will",
                vec!["zed", "May", "Will"],
            ),
            ("0a1b2c3d4e0a1b2c3d4e0a1b2c3d4e0a1b2c3d4e", vec!["0a1b"]),
            // 12: names joined any way, deeper escapes, part of a name.
            (
                "dana.whitfield@macmini and dana%20whitfield and danawhitfield",
                vec!["dana", "whitfield"],
            ),
            (
                r#"body={\\\"password\\\":\\\"hunter2xq\\\"}"#,
                vec!["hunter2", "password"],
            ),
            (
                "rafe odum of 55 Oak Street Remodel",
                vec!["rafe", "odum", "Oak", "Remodel"],
            ),
            (
                "Globex Merger, renamed Quiet",
                vec!["Globex", "Merger", "Quiet"],
            ),
            ("山田太郎 and 山田さん", vec!["山田"]),
            // Later rounds, the last design's.
            (
                "DananoMacBook-Pro.local, macbook-pro-de-dana, tvandyke-mbp",
                vec!["Dana", "dana", "dyke", "MacBook"],
            ),
            ("Dan\u{2019}s AirPods Pro", vec!["Dan", "AirPods"]),
            (
                "10:02\u{202F}AM\u{A0}lunch with priya",
                vec!["lunch", "priya"],
            ),
            // And the plain kinds.
            (
                "dana@example.com +1 415 555 0132 10.1.2.3 /Users/dwhit/x user_2xYzAbCdEfGh",
                vec!["dana", "example", "555", "10.1", "dwhit", "user_"],
            ),
        ];
        let mut all: Vec<_> = plain.map(|(t, w)| (t.to_string(), w)).into();
        all.push((format!("Authorization: Bearer {key}"), vec!["ghp", "AbCd"]));
        all
    }

    /// `format`'s line with `text` in every field.
    fn filled(format: &Format, text: &str) -> String {
        format.words.join(text)
    }

    #[test]
    fn no_leak_of_any_review_round_shows_in_any_field_of_any_line() {
        assert!(FORMATS.len() > 300, "the build found {}", FORMATS.len());
        for (text, private) in leaks() {
            let mut lines = vec![
                text.clone(),
                format!("yoke: {text}"),
                format!("yoke ui: {text}"),
            ];
            lines.push(format!("2026-12-21 10:02:14 -0800 {text}"));
            lines.extend(FORMATS.iter().chain(OTHERS).map(|f| filled(f, &text)));
            for l in lines {
                let out = one(&l);
                for word in &private {
                    // Yoke's own words can hold a short one (`will`); then it isn't the leak's.
                    let own = FORMATS
                        .iter()
                        .any(|f| f.words.iter().any(|w| w.contains(word)));
                    assert!(own || !out.contains(word), "{word} of {l}\nin {out}");
                }
            }
        }
    }

    #[test]
    fn each_private_word_of_the_leaks_is_checked_somewhere() {
        // The test above skips a word Yoke's own lines hold, so no case may be only such words.
        for (text, private) in leaks() {
            let own = |w: &&str| {
                FORMATS
                    .iter()
                    .any(|f| f.words.iter().any(|l| l.contains(*w)))
            };
            assert!(!private.iter().all(own), "{text}");
        }
    }

    #[test]
    fn real_lines_keep_their_useful_parts() {
        let id = "01MACVE3D5KQRQH3P5KS390JXC";
        for (line, want) in [
            (
                "2026-12-21 10:02:14 -0800 yoke: kitchen moonbase on dana-mbp is not open; starting it again".into(),
                "2026-12-21 10:02:14 -0800 yoke: kitchen [hidden] on [hidden] is not open; starting it again",
            ),
            (
                "stop: couldn't reach dana-mbp to reopen kitchen moonbase, trying again in 30s: ssh: connect to host dana-mbp.local port 22: Connection refused".into(),
                "stop: couldn't reach [hidden] to reopen kitchen [hidden], trying again in 30s: [hidden] (connection refused)",
            ),
            (
                format!("waiting messages: {id} went as its own ticket: No such file or directory (os error 2)"),
                "waiting messages: 01MACVE3D5KQRQH3P5KS390JXC went as its own ticket: [hidden] (no such file or directory, os error 2)",
            ),
            (
                "yoke: started a Plow chat abc-secret (new)".into(),
                "yoke: started a Plow chat [hidden] (new)",
            ),
            (
                "yoke voice: listening on Dana\u{2019}s AirPods Pro".into(),
                "yoke voice: listening on [hidden]",
            ),
            (
                "yoke ui: slow redraw: 412 ms, 2210 events in the thread on screen".into(),
                "yoke ui: slow redraw: 412 ms, 2210 events in the thread on screen",
            ),
            (
                "yoke ui: slow redraw: 412 ms, 2210 events in the thread on screen, 97 ms building it, window hidden".into(),
                "yoke ui: slow redraw: 412 ms, 2210 events in the thread on screen, 97 ms building it, window hidden",
            ),
            (
                "yoke ui: slow redraw: 412 ms, 2210 events in the thread on screen, 97 ms building it, window showing".into(),
                "yoke ui: slow redraw: 412 ms, 2210 events in the thread on screen, 97 ms building it, window showing",
            ),
            (
                "yoke: joined room: no word from the relay; reconnecting".into(),
                "yoke: joined room: no word from the relay; reconnecting",
            ),
            (
                "yoke: panic in thread 'poller': panicked at src/applog.rs:12:5:".into(),
                "yoke: panic in thread [hidden] panicked at src/applog.rs:12:5:",
            ),
            ("(this run)".into(), "(this run)"),
            // From files whose tests come before other code.
            (
                "Could not check held replies: dana's file: Permission denied (os error 13)".into(),
                "Could not check held replies: [hidden] (permission denied, os error 13)",
            ),
        ] {
            assert_eq!(one(&line), want);
        }
    }

    #[test]
    fn a_line_no_call_writes_keeps_only_its_time_and_level() {
        for (line, want) in [
            (
                "2026-12-21 10:02:14 -0800 called `unwrap()` on dana",
                "2026-12-21 10:02:14 -0800 [hidden]",
            ),
            (
                "2026-12-21T10:02:14.123Z  WARN tao: dana left",
                "2026-12-21T10:02:14.123Z  WARN [hidden]",
            ),
            ("ERROR dana left", "ERROR [hidden]"),
            ("ERRORS by dana", "[hidden]"),
            ("(this run) by dana", "[hidden]"),
            ("dana 2026-12-21 10:02:14 -0800", "[hidden]"),
            (
                "thread 'dana' panicked at src/dana.rs:1:2:",
                "thread [hidden] panicked at [hidden]:",
            ),
            ("", ""),
        ] {
            assert_eq!(one(line), want);
        }
        // A message with breaks in it is judged a line at a time.
        assert_eq!(
            one("yoke: dana\nis here\r\nWARN x"),
            "yoke: [hidden]\n[hidden]\n\nWARN [hidden]"
        );
    }

    #[test]
    fn a_safe_field_shows_only_what_it_is_known_to_hold() {
        use Field::*;
        for (field, text, want) in [
            (Number, "42", "42"),
            (Number, "1.5s", "1.5s"),
            (Number, "4155550132", HIDDEN),
            (Number, "42 dana", HIDDEN),
            (
                Id,
                "01MACVE3D5KQRQH3P5KS390JXC",
                "01MACVE3D5KQRQH3P5KS390JXC",
            ),
            (Id, "user_2xYzAbCdEfGh123", HIDDEN),
            (Id, "moonbase-7k2", HIDDEN),
            (Words(&["new", "existing"]), "new", "new"),
            (Words(&["new", "existing"]), "dana", HIDDEN),
            (Hidden, "42", HIDDEN),
            (
                Error,
                "dana: exit status: 1; Timed out, timed out",
                "[hidden] (exit status: 1, timed out)",
            ),
        ] {
            assert_eq!(value(&field, text, true), want, "{field:?} {text}");
        }
        assert_eq!(value(&Number, "42", false), HIDDEN);
    }

    #[test]
    fn a_value_that_could_be_part_of_another_is_hidden() {
        let format = Format {
            words: &["yoke: ", " tried ", " times"],
            fields: &[Hidden, Number],
        };
        use Field::*;
        assert_eq!(
            shown(&format, "yoke: x tried 3 times").unwrap(),
            "yoke: [hidden] tried 3 times"
        );
        // `dana tried 7 times` may be the name.
        let twice = "yoke: dana tried 7 tried 3 times";
        assert_eq!(
            shown(&format, twice).unwrap(),
            "yoke: [hidden] tried [hidden] times"
        );
        assert_eq!(shown(&format, "yoke: x tried 3 times!"), None);
        // Both 5 and 7 could be the count, and the one that isn't is someone's words.
        let format = Format {
            words: &["yoke: ", " tried ", " in ", ""],
            fields: &[Hidden, Number, Hidden],
        };
        assert_eq!(
            shown(&format, "yoke: a tried 5 in b tried 7 in c").unwrap(),
            "yoke: [hidden] tried [hidden] in [hidden]"
        );
        // The same number in two places is still two places.
        assert_eq!(
            shown(&format, "yoke: a tried 5 in b tried 3 in c tried 5 in d").unwrap(),
            "yoke: [hidden] tried [hidden] in [hidden]"
        );
        // The words come again in the last field, and twice in one format.
        let format = Format {
            words: &["yoke: ", " in ", ": ", ": ", ""],
            fields: &[Number, Hidden, Hidden, Error],
        };
        assert_eq!(
            shown(&format, "yoke: 7 in dana: rafe: timed out in room: x").unwrap(),
            "yoke: 7 in [hidden]: [hidden]: [hidden] (timed out)"
        );
    }

    #[test]
    fn a_format_with_hardly_any_words_of_its_own_claims_no_line() {
        for words in [&["", ": ", ""][..], &["a ", ""][..]] {
            let fields: &'static [Field] = &[Field::Number, Field::Number];
            let format = Format { words, fields };
            assert!(shown(&format, "a 5: 5").is_none());
        }
    }

    #[test]
    fn the_copy_says_what_it_keeps_and_fits_what_a_helper_can_paste() {
        let lines: Vec<String> = (0..400)
            .map(|i| {
                format!(
                    "yoke ui: slow redraw: {i} ms, {} events in the thread on screen",
                    i * 2
                )
            })
            .chain((0..2000).map(|_| "x".repeat(100)))
            .collect();
        let out = text("9.9.9", "macos 15 arm", &lines);
        assert!(out.len() <= crate::report::MAX_DIAGNOSTICS);
        assert!(out.starts_with("Yoke 9.9.9\nmacos 15 arm\n\n"), "{out}");
        assert!(out.contains("paths, links, keys and tokens"), "{out}");
        let long: Vec<String> = (0..3000).map(|_| lines[7].clone()).collect();
        let out = text("1", "mac", &long);
        assert!(out.len() <= crate::report::MAX_DIAGNOSTICS);
        let body = out.split("\n\n").last().unwrap();
        assert!(body.lines().all(|l| l == lines[7]), "a line was cut");
        let kept = body.lines().count();
        assert!(kept < 3000);
        assert!(
            out.contains(&format!("(the newest {kept} of 3000 lines)")),
            "{out}"
        );
        // A message with a break in it is two lines.
        let two = text("1", "mac", &["(this run)\n(this run)".to_string()]);
        assert!(two.contains("(2 lines)"), "{two}");
        assert!(text("1", "mac", &[]).contains("(0 lines)"));
        let mut ends_in_a_break = long;
        ends_in_a_break.push("(this run)\n".into());
        let out = text("1", "mac", &ends_in_a_break);
        let kept = out.split("\n\n").last().unwrap().lines().count();
        assert!(out.contains(&format!("(the newest {kept} of 3001 lines)")));
    }
}
