//! Whether the pictures in an agent's reply can be shown. An agent checks its own file with
//! [`CHECK`] before sending it; Yoke looks again as it publishes one, and says where a picture
//! should have been. Neither holds a reply back.
use crate::chat;

/// The check an agent runs, which Yoke keeps at `~/.yoke/check-pictures.pl` on its Mac.
pub(crate) const CHECK: &str = include_str!("../preamble/check-pictures.pl");

/// The longest data URL the window draws (`src/markdown.ts`).
const TOO_LARGE: usize = 6 * 1024 * 1024;

/// Why a picture line can't be shown as its sender meant it.
#[derive(Debug, PartialEq)]
enum Flaw {
    /// Its target is a path or web address, which Yoke never loads.
    Address,
    /// Its bytes aren't a picture in a format Yoke shows.
    Damaged,
    /// Its data URL is over [`TOO_LARGE`].
    TooLarge,
    /// It is a picture whose file ends early.
    CutShort,
}

/// The label and target of a line that is only `![label](target)`, or that starts a data URL
/// broken over several lines, whose target then has no end.
fn picture_line(line: &str) -> Option<(&str, &str)> {
    let (label, rest) = line.strip_prefix("![")?.split_once("](")?;
    match rest.strip_suffix(')') {
        Some(target) => Some((label, target)),
        None if rest.starts_with("data:image") => Some((label, rest)),
        None => None,
    }
}

/// `line` with each embedded picture cut to its label, and the first one's label, when a picture
/// shares it with words or another picture: the window draws only one alone on its line.
fn shared_line(line: &str) -> Option<(String, String)> {
    static PICTURE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    if !line.contains("](data:image") || line.contains('`') {
        return None;
    }
    let picture =
        PICTURE.get_or_init(|| regex::Regex::new(r"!\[([^\]]*)\]\(data:image[^)]*\)?").unwrap());
    let first = picture.captures(line)?;
    (first[0].len() < line.len())
        .then(|| (picture.replace_all(line, "$1").into(), first[1].to_string()))
}

/// Whether `line` can be the rest of a data URL broken over several lines.
fn goes_on(line: &str) -> bool {
    let body = line.strip_suffix(')').unwrap_or(line);
    !body.is_empty()
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
}

/// A picture's label as a note quotes it.
fn quoted(label: &str) -> String {
    let name: String = label
        .chars()
        .filter(|c| !"\\`*_[]<>\"".contains(*c))
        .take(120)
        .collect();
    match name.trim() {
        "" => "a picture".to_string(),
        name => format!("“{name}”"),
    }
}

fn flaw(line: &str, target: &str) -> Option<Flaw> {
    if target.starts_with("yoke-image:") {
        return None;
    }
    if !target.starts_with("data:") {
        return Some(Flaw::Address);
    }
    if target.len() > TOO_LARGE {
        return Some(Flaw::TooLarge);
    }
    let Some(bytes) = chat::image_line(line).and_then(|_| chat::image_bytes(target)) else {
        return Some(Flaw::Damaged);
    };
    if chat::image_size(target).is_none() {
        return Some(Flaw::Damaged);
    }
    let holds = |end: &[u8]| bytes.windows(end.len()).any(|w| w == end);
    let whole = if target.starts_with("data:image/png") {
        holds(b"IEND")
    } else if target.starts_with("data:image/jpeg") {
        holds(&[0xff, 0xd9])
    } else if target.starts_with("data:image/gif") {
        bytes.iter().rev().find(|b| **b != 0) == Some(&0x3b)
    } else {
        let said = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        bytes.len() as u64 >= u64::from(said) + 8
    };
    (!whole).then_some(Flaw::CutShort)
}

/// `text` as the person reads it, with a note where a picture can't be shown. A damaged one's
/// bytes go, since they would show as a wall of letters; the agent's own file keeps them.
pub(crate) fn with_notes(text: &str) -> String {
    if !text.contains("![") {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut open: Option<String> = None;
    let mut wrapped = false;
    for raw in text.split_inclusive('\n') {
        let line = raw.trim();
        if let Some(marker) = &open {
            if line.starts_with(marker.as_str()) {
                open = None;
            }
            out.push_str(raw);
            continue;
        }
        if wrapped && goes_on(line) {
            continue;
        }
        wrapped = false;
        open = chat::fence_opening(raw).map(str::to_string);
        if let Some((words, label)) = shared_line(line) {
            let name = quoted(&label);
            out.push_str(&format!("{words}\n\n_Picture not shown: {name} wasn't on a line of its own. Ask for it again._\n"));
            if raw.ends_with('\n') {
                out.push('\n');
            }
            continue;
        }
        let found =
            picture_line(line).and_then(|(label, target)| Some((label, flaw(line, target)?)));
        let Some((label, flaw)) = found else {
            out.push_str(raw);
            continue;
        };
        let name = quoted(label);
        wrapped = flaw == Flaw::Damaged && !line.ends_with(')');
        let note = match flaw {
            Flaw::Address => format!("Picture not shown: {name} came as an address, not the picture itself. Ask for it again."),
            Flaw::Damaged => format!("Picture not shown: {name} arrived damaged. Ask for it again."),
            Flaw::TooLarge => {
                format!("Picture not shown: {name} is over 6 MiB. Ask for a smaller one.")
            }
            Flaw::CutShort => format!("The end of {name} is missing, so it may look cut off. Ask for it again if it does."),
        };
        if !matches!(flaw, Flaw::Damaged | Flaw::TooLarge) {
            out.push_str(raw.trim_end());
            out.push_str("\n\n");
        }
        out.push_str(&format!("_{note}_\n"));
        if raw.ends_with('\n') {
            out.push('\n');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn url(kind: &str, bytes: &[u8]) -> String {
        format!(
            "data:image/{kind};base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        )
    }

    fn png() -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x02\0\0\0\x03\x08\x06\0\0\0".to_vec();
        b.extend_from_slice(b"rest of it IEND\xaeB`\x82");
        b
    }

    fn jpeg() -> Vec<u8> {
        b"\xff\xd8\xff\xc0\0\x0b\x08\0\x03\0\x02\x01\x01\x11\0 data \xff\xd9".to_vec()
    }

    fn gif() -> Vec<u8> {
        b"GIF89a\x02\0\x03\0 data \x3b".to_vec()
    }

    fn webp() -> Vec<u8> {
        let mut b = b"RIFF\x1e\0\0\0WEBPVP8 ".to_vec();
        b.extend_from_slice(&[
            0, 0, 0, 0, 0, 0, 0, 0x9d, 0x01, 0x2a, 2, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        ]);
        b
    }

    /// What the agent's check says about `text`, as (passed, its words).
    fn check(text: &str) -> (bool, String) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("reply.md.tmp");
        std::fs::write(&file, text).unwrap();
        let script = dir.path().join("check-pictures.pl");
        std::fs::write(&script, CHECK).unwrap();
        let out = std::process::Command::new("perl")
            .args([&script, &file])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stderr), "", "{text:.80}");
        (out.status.success(), String::from_utf8(out.stdout).unwrap())
    }

    fn cut(bytes: Vec<u8>) -> Vec<u8> {
        let keep = bytes.len() - 6;
        bytes[..keep].to_vec()
    }

    #[test]
    fn the_agents_check_and_yokes_agree_on_every_kind_of_picture() {
        let whole = [
            ("png", png()),
            ("jpeg", jpeg()),
            ("gif", gif()),
            ("webp", webp()),
        ];
        for (kind, bytes) in &whole {
            let line = format!("![Inbox (actual)]({})", url(kind, bytes));
            assert_eq!(with_notes(&line), line, "{kind}");
            let (ok, said) = check(&line);
            assert!(
                ok && said.starts_with("1 readable: Inbox (actual)."),
                "{kind}: {said}"
            );
            let short = format!("![Inbox (actual)]({})", url(kind, &cut(bytes.clone())));
            assert!(
                with_notes(&short).starts_with(&format!(
                    "{short}\n\n_The end of “Inbox (actual)” is missing"
                )),
                "{kind}"
            );
            let (ok, said) = check(&short);
            assert!(
                !ok && said.contains("Line 1 (Inbox (actual)): it is cut short."),
                "{kind}: {said}"
            );
        }
        for (target, says) in [
            (
                "data:image/png;base64,abcde".to_string(),
                "aren't a png picture",
            ),
            (
                url("png", b"<html>not a picture at all, an error page</html>"),
                "aren't a png picture",
            ),
            (
                "data:image/png;base64,BASE64_BYTES".into(),
                "not base64 PNG",
            ),
            (url("svg+xml", b"<svg/>"), "not base64 PNG"),
        ] {
            let line = format!("![Inbox (actual)]({target})");
            assert_eq!(
                with_notes(&line),
                "_Picture not shown: “Inbox (actual)” arrived damaged. Ask for it again._\n"
            );
            let (ok, said) = check(&line);
            assert!(!ok && said.contains(says), "{target:.60}: {said}");
        }
        for target in ["/private/tmp/shot.png", "https://example.test/shot.png", ""] {
            let line = format!("![Inbox (actual)]({target})");
            assert_eq!(
                with_notes(&line),
                format!("{line}\n\n_Picture not shown: “Inbox (actual)” came as an address, not the picture itself. Ask for it again._\n")
            );
            let (ok, said) = check(&line);
            assert!(!ok && said.contains("it is an address or path"), "{said}");
        }
    }

    #[test]
    fn a_note_takes_the_damaged_pictures_place_and_leaves_the_rest_as_written() {
        let good = format!("![After (actual)]({})", url("png", &png()));
        let text = format!("Here it is.\n\n![Before *(actual)*](data:image/png;base64,abcde)\n{good}\nI'd ship it.");
        assert_eq!(
            with_notes(&text),
            format!("Here it is.\n\n_Picture not shown: “Before (actual)” arrived damaged. Ask for it again._\n\n{good}\nI'd ship it.")
        );
    }

    #[test]
    fn a_picture_over_the_limit_is_called_too_large_not_damaged() {
        let mut bytes = png();
        bytes.resize(5 * 1024 * 1024, 0);
        let line = format!("![Board (actual)]({})", url("png", &bytes));
        assert_eq!(
            with_notes(&line),
            "_Picture not shown: “Board (actual)” is over 6 MiB. Ask for a smaller one._\n"
        );
        let (ok, said) = check(&line);
        assert!(!ok && said.contains("it is over 6 MiB encoded"), "{said}");
    }

    #[test]
    fn pictures_that_share_a_line_keep_its_words_and_say_so() {
        let data = url("png", &png());
        let own_line = "Put each picture on a line of its own.";
        let both = format!("![Before (actual)]({data}) ![After (actual)]({data})");
        assert_eq!(
            with_notes(&both),
            "Before (actual) After (actual)\n\n_Picture not shown: “Before (actual)” wasn't on a line of its own. Ask for it again._\n"
        );
        let (ok, said) = check(&both);
        assert!(!ok && said.contains(own_line), "{said}");
        for words in [
            format!("![Board (concept)]({data}) the new layout (dark)"),
            format!("Here: ![Board (concept)]({data})"),
        ] {
            let kept = words.replace(&format!("![Board (concept)]({data})"), "Board (concept)");
            let shown = with_notes(&words);
            assert!(
                shown.starts_with(&format!("{kept}\n\n_Picture not shown")),
                "{shown}"
            );
            let (ok, said) = check(&words);
            assert!(!ok && said.contains(own_line), "{said}");
        }
    }

    #[test]
    fn a_picture_broken_over_lines_leaves_no_wall_of_letters() {
        let data = url("png", &png());
        let (a, b) = data.split_at(50);
        let (b, c) = b.split_at(20);
        let text = format!("![Board (actual)]({a}\n{b}\n{c})\nI'd ship it.");
        assert_eq!(
            with_notes(&text),
            "_Picture not shown: “Board (actual)” arrived damaged. Ask for it again._\n\nI'd ship it."
        );
        let (ok, said) = check(&text);
        assert!(
            !ok && said.contains("on one line. Encode it again"),
            "{said}"
        );
        assert_eq!(said.lines().count(), 1, "{said}");
    }

    #[test]
    fn a_page_preview_counts_as_the_picture() {
        let text =
            "```preview\n{\"id\":\"menu\",\"url\":\"http://localhost:3000/\"}\n```\nI'd ship it.\n";
        assert_eq!(with_notes(text), text);
        let (ok, said) = check(text);
        assert!(
            ok && said.starts_with("1 readable: a page preview."),
            "{said}"
        );
    }

    #[test]
    fn an_example_in_a_code_fence_is_not_a_picture() {
        let text = "Write it so:\n```text\n![Option A](/tmp/a.png)\n```\nThat's all.\n";
        assert_eq!(with_notes(text), text);
        let (ok, said) = check(text);
        assert!(!ok && said.starts_with("No picture."), "{said}");
    }

    #[test]
    fn a_text_answer_is_left_alone_by_yoke() {
        for text in [
            "The release went out at 3.",
            "Use `![label](path)` for one, see ![x](y) inline.",
        ] {
            assert_eq!(with_notes(text), text);
        }
    }

    #[test]
    fn the_agents_check_wants_a_labelled_picture_at_the_top_and_claims_no_delivery() {
        let picture = |label: &str| format!("![{label}]({})", url("png", &png()));
        let (ok, said) = check("I'd make the button amber.");
        assert!(
            !ok && said.contains("No picture. Put one on its own line"),
            "{said}"
        );
        let (ok, said) = check(&picture("Option A"));
        assert!(
            !ok && said.contains("Line 1 (Option A): its label doesn't say concept or actual"),
            "{said}"
        );
        let (ok, said) = check(&format!(
            "one\ntwo\nthree\nfour\n{}",
            picture("Option A (concept)")
        ));
        assert!(
            !ok && said.contains("The first picture comes late"),
            "{said}"
        );
        let (ok, said) = check(&format!(
            "<!-- yoke:needs-answer -->\nTwo options.\n\n{}\n{}\nI'd pick A.",
            picture("Option A (concept)"),
            picture("Option B (concept)")
        ));
        assert!(ok, "{said}");
        assert_eq!(said, "2 readable: Option A (concept); Option B (concept). Not sent yet: Yoke shows the reply once you rename it.\n");
    }
}
