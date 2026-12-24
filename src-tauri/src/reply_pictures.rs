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

/// The label and target of a line that is only `![label](target)`.
fn picture_line(line: &str) -> Option<(&str, &str)> {
    line.strip_prefix("![")?.strip_suffix(')')?.split_once("](")
}

/// The label of an embedded picture on a line the window doesn't read as one (`src/markdown.ts`):
/// it shares the line, a table row included, or goes on over the next, or its label holds a `]`.
/// A quote may hold one alone, and code is only an example.
fn unread(line: &str) -> Option<String> {
    static CODE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    const DATA: &str = "](data:image";
    if !line.contains(DATA) {
        return None;
    }
    if picture_line(line.strip_prefix("> ").unwrap_or(line))
        .is_some_and(|(label, target)| !label.contains(']') && !target.contains(')'))
    {
        return None;
    }
    let code = CODE.get_or_init(|| regex::Regex::new("`[^`]*`").unwrap());
    let plain = code.replace_all(line, "");
    let (before, _) = plain.split_once(DATA)?;
    let (_, label) = before
        .rsplit_once("![")
        .or_else(|| before.rsplit_once('['))?;
    Some(label.to_string())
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

/// Adds the notes `waiting` for a block of lines after it, so one never splits a table.
fn place(out: &mut String, waiting: &mut Vec<String>) {
    for note in waiting.drain(..) {
        let end = out.trim_end().len();
        out.truncate(end);
        out.push_str(&format!("\n\n{note}\n"));
    }
}

/// `text` as the person reads it, with a note where a picture can't be shown. A damaged one's
/// bytes go, since they would show as a wall of letters; the agent's own file keeps them.
pub(crate) fn with_notes(text: &str) -> String {
    if !text.contains("](") {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let mut open: Option<String> = None;
    let mut waiting = Vec::new();
    for raw in text.split_inclusive('\n') {
        let line = raw.trim();
        if let Some(marker) = &open {
            if line.starts_with(marker.as_str()) {
                open = None;
            }
            out.push_str(raw);
            continue;
        }
        open = chat::fence_opening(raw).map(str::to_string);
        if line.is_empty() {
            place(&mut out, &mut waiting);
        }
        if let Some(label) = unread(line) {
            let name = quoted(&label);
            waiting.push(format!(
                "_Picture not shown: {name} wasn't written in a way Yoke can read. Ask for it again._"
            ));
            out.push_str(raw);
            continue;
        }
        let found =
            picture_line(line).and_then(|(label, target)| Some((label, flaw(line, target)?)));
        let Some((label, flaw)) = found else {
            out.push_str(raw);
            continue;
        };
        let name = quoted(label);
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
    place(&mut out, &mut waiting);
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

    /// Real 2 by 3 pictures, which browsers decode.
    fn bytes(b64: &str) -> Vec<u8> {
        base64::engine::general_purpose::STANDARD
            .decode(b64)
            .unwrap()
    }

    fn png() -> Vec<u8> {
        bytes("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEklEQVR4nGP8u5QBCFgYGJAoACCBAaw00UvWAAAAAElFTkSuQmCC")
    }

    fn jpeg() -> Vec<u8> {
        bytes("/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMgD/2wBDAAg+Pkk+SVVVVVVVVWRdZGhoaGRkZGRoaGhwcHCDg4NwcHBoaHBwfHyDg4+Tj4eHg4eTk5ubm7q6srLZ2eD/////xABNAAEBAAAAAAAAAAAAAAAAAAAABgEBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAwACAwESAAISAAMSAP/aAAwDAQACEQMRAD8ArBjouR//2Q==")
    }

    fn gif() -> Vec<u8> {
        bytes("R0lGODlhAgADAIAAAP+wAAAAACwAAAAAAgADAAACBAQAgAIAOw==")
    }

    fn webp() -> Vec<u8> {
        bytes("UklGRjIAAABXRUJQVlA4ICYAAABwAQCdASoCAAMADMDOJaACdAFAAAD+0u18V/Kr1lL3dJ+p/KAAAA==")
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
    fn a_picture_the_window_cannot_read_is_noted_after_its_block_and_no_word_is_removed() {
        let data = url("png", &png());
        let picture = format!("![Board (actual)]({data})");
        let (a, b) = data.split_at(50);
        let note = |label: &str| {
            format!("_Picture not shown: “{label}” wasn't written in a way Yoke can read. Ask for it again._")
        };
        for block in [
            format!("{picture} ![After (actual)]({data})"),
            format!("{picture} the new layout (dark)"),
            format!("{picture} uses `amber`\nShip"),
            format!("Here: {picture}"),
            format!("> Here: {picture}"),
            format!("[Board (actual)]({data})"),
            format!("![Board (actual)]({a}\n{b})\nShip\nThanks"),
            format!("| Now | Then |\n| --- | --- |\n| {picture} | none |\n| a | b |"),
            format!("Now | Then\n--- | ---\n{picture} | none\na | b"),
        ] {
            let text = format!("{block}\n\nI'd ship it.");
            assert_eq!(
                with_notes(&text),
                format!("{block}\n\n{}\n\nI'd ship it.", note("Board (actual)"))
            );
            assert_eq!(
                with_notes(&block),
                format!("{block}\n\n{}\n", note("Board (actual)"))
            );
            let (ok, said) = check(&format!("{picture}\n{block}"));
            assert!(
                !ok && said.contains("(Board (actual)): Yoke can't read it as a picture"),
                "{said}"
            );
        }
        let bracket = format!("![Board [v2] (concept)]({data})");
        assert_eq!(
            with_notes(&bracket),
            format!("{bracket}\n\n{}\n", note("Board v2 (concept)"))
        );
        let (ok, said) = check(&bracket);
        assert!(!ok && said.contains("with no ] in the label"), "{said}");
    }

    #[test]
    fn a_picture_alone_in_a_quote_or_in_code_gets_no_note() {
        let picture = format!("![Board (actual)]({})", url("png", &png()));
        for text in [
            format!("> {picture}"),
            format!("Write `{picture}` for one."),
        ] {
            assert_eq!(with_notes(&text), text);
            let (ok, said) = check(&text);
            assert!(!ok && said.starts_with("No picture."), "{said}");
        }
    }

    #[test]
    fn a_page_preview_the_window_can_draw_counts_as_the_picture() {
        let fence = |lang: &str, body: &str| format!("```{lang}\n{body}\n```\nI'd ship it.\n");
        let page = r#"{"id":"menu","url":"http://localhost:3000/"}"#;
        let text = fence("preview", page);
        assert_eq!(with_notes(&text), text);
        let (ok, said) = check(&text);
        assert!(
            ok && said.starts_with("1 readable: a page preview."),
            "{said}"
        );
        for text in [
            fence("preview", ""),
            fence("preview", r#"{"id":"menu"}"#),
            fence("preview", "http://localhost:3000/"),
            fence(
                "preview",
                r#"{"id":"menu","url":"http://localhost:3000/",}"#,
            ),
            fence("preview", r#"{"page":{"url":"http://localhost:3000/"}}"#),
            fence("preview-old", page),
        ] {
            let (ok, said) = check(&text);
            assert!(!ok && said.starts_with("No picture."), "{text}: {said}");
        }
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

    const DAMAGED: &str = "![New board (actual)](data:image/png;base64,abcde)\n\nIt shipped.";
    const NOTED: &str = "_Picture not shown: “New board (actual)” arrived damaged. Ask for it again._\n\n\nIt shipped.";

    #[test]
    fn a_posts_broken_picture_is_named_in_the_channel_it_goes_to_and_sends_no_ticket() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project("box", "chef", "/work/chef");
        let outbox = rig.dir.path().join(".yoke/outbox").join(&project.id);
        std::fs::create_dir_all(&outbox).unwrap();
        let data = rig.bridge.store().dir();
        crate::channels::add(data, &project.id, "Product", None, None, "Ana").unwrap();
        let threads = chat::Threads::new(data);
        for (file, first_line, channel) in [
            ("general.md", "", None),
            (
                "named.md",
                "<!-- yoke:channel product -->\n",
                Some("Product"),
            ),
        ] {
            let post = format!("{first_line}{DAMAGED}");
            std::fs::write(outbox.join(file), &post).unwrap();
            let events = threads.outbox(&rig.bridge, &project.id).unwrap().events;
            let posted = events.last().unwrap();
            assert!(
                matches!(posted, chat::Event::Posted { text, .. } if text == NOTED),
                "{posted:?}"
            );
            let view = crate::channels::view(data, &project.id).unwrap();
            let found = crate::channels::added_of(&view, posted).map(|c| c.name.as_str());
            assert_eq!(found, channel);
            let kept = std::fs::read_to_string(outbox.join("sent").join(file)).unwrap();
            assert_eq!(kept, post);
        }
        assert!(!rig.calls().iter().any(|call| call[0] == "ticket"));
    }

    #[test]
    fn an_answers_broken_picture_is_named_to_a_person_and_left_as_written_for_an_agent() {
        let rig = crate::bridge::tests::Rig::new();
        let asking = rig.project("box", "ad", "/");
        let asked = rig.project("box", "ap", "/");
        let asking = rig.bridge.store().set_chief(&asking.id, "AD").unwrap();
        rig.bridge.store().set_chief(&asked.id, "AP").unwrap();
        let threads = chat::Threads::new(rig.bridge.store().dir());
        let replies = rig.dir.path().join(".yoke/replies");
        std::fs::create_dir_all(&replies).unwrap();
        let answered = |id: &str| {
            std::fs::write(replies.join(format!("{id}.md")), DAMAGED).unwrap();
            let events = threads.poll(&rig.bridge, &asking.id).unwrap().events;
            events.last().unwrap().clone()
        };

        let sent = threads.send(&rig.bridge, &asking.id, &asking, "Show me the board.");
        let chat::Event::Sent { id, .. } = sent.unwrap() else {
            panic!("expected a sent message");
        };
        let answer = answered(&id);
        assert!(
            matches!(&answer, chat::Event::Reply { text, is_final: true, .. } if text == NOTED),
            "{answer:?}"
        );

        let outbox = rig.dir.path().join(".yoke/outbox").join(&asking.id);
        std::fs::create_dir_all(&outbox).unwrap();
        let request =
            "<!-- yoke:agent-chat -->\n{\"from\":\"AD\",\"text\":\"@AP show me the board\"}";
        std::fs::write(outbox.join("ask.md"), request).unwrap();
        let events = threads.outbox(&rig.bridge, &asking.id).unwrap().events;
        let Some(chat::Event::AgentChat { id, .. }) = events.last() else {
            panic!("expected an agent's request: {events:?}");
        };
        let answer = answered(id);
        assert!(
            matches!(&answer, chat::Event::AgentChat { text, reply_to: Some(_), .. } if text == DAMAGED),
            "{answer:?}"
        );
    }
}
