//! The card preview every message's secret link is made with: who sent it and its opening words.
//! Unlike the sealed snapshot, the relay stores this in plain text and shows it to anyone who
//! pastes or opens the link, so it is built here, on the Mac, with every sensitive kind hidden
//! (Hide sensitive data at its fullest, whatever the link's audience) and then cut short.

use crate::item_share_ids::Ids;
use crate::item_shares::Mention;
use crate::redact::{self, People};
use crate::share_privacy::{Audience, Redaction};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::LazyLock;

/// The most characters of the message the card shows, an ellipsis included.
pub const TEXT_MAX: usize = 140;
/// The most characters of the sender's name the card shows.
pub const NAME_MAX: usize = 80;
/// What a hidden span reads as on the card.
const HIDDEN: &str = "[hidden]";

/// Exactly what the relay is sent and keeps for the card: nothing else of the item goes with it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Preview {
    pub name: String,
    pub text: String,
}

/// What of `text` the card of the link to message `id` may show: a whole thread's (`thread-` and its
/// first message's id) shows only the first message, up to the line `threadText` in
/// src/threadLogic.ts puts between two, so later ones never leave this Mac unencrypted.
pub fn first_message<'a>(id: &str, text: &'a str) -> &'a str {
    match text.split_once("\n\n---\n\n") {
        Some((first, _)) if id.starts_with("thread-") => first,
        _ => text,
    }
}

/// Who the text names, from what the window sends: the project's mention table `who` (agents'
/// names and people's handles) and its members' full names, from which the redactor also finds
/// their first names and handles.
pub fn people(host: String, who: &[Mention], names: Vec<String>) -> People {
    let (agents, handles): (Vec<&Mention>, Vec<&Mention>) =
        who.iter().partition(|m| m.agent.is_some());
    People {
        host: Some(host),
        agents: agents.into_iter().map(|m| m.name.clone()).collect(),
        names: names
            .into_iter()
            .chain(handles.into_iter().map(|m| m.name.clone()))
            .collect(),
        ..People::default()
    }
}

/// The preview of a message by `author` that reads `text`, or None when either comes out empty.
/// The sender is named whoever they are; in the text, `people` names the host and the project's
/// agents (both shown) and its people (hidden), and the task, epic and PR numbers it names are
/// masked, with `ids` the message's tasks and epics.
pub fn build(author: &str, text: &str, people: People, ids: &Ids) -> Option<Preview> {
    let redaction = Redaction::for_link(&Audience::Anyone, true);
    // Only a key, address or the like is hidden in the name, never the name itself.
    let name = cut(&plain(&redaction.text(author)), NAME_MAX);
    // The text is redacted as written, before `plain` drops unseen characters: the redactor reads
    // it with and without them, and dropping one first would join a key to the word before it.
    // Ids are masked after that, since one split by such a character is whole only then. All of it
    // comes before the cut, so a key that straddles the cut is still caught.
    let redaction = redaction.with_people(people);
    let text = cut(&ids.masked(&plain(&redaction.text(text))), TEXT_MAX);
    (!name.is_empty() && !text.is_empty()).then_some(Preview { name, text })
}

/// One line of readable text: each placeholder as `[hidden]`, each run of whitespace one space,
/// and no control, format or private-use character, which a card could use to hide words.
fn plain(text: &str) -> String {
    static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(&format!("{}[a-z][0-9]+{}", redact::OPEN, redact::CLOSE)).unwrap()
    });
    static UNSEEN: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[[\p{Cc}\p{Cf}\p{Co}]--\s]").unwrap());
    let shown = PLACEHOLDER.replace_all(text, format!(" {HIDDEN} "));
    let seen = UNSEEN.replace_all(&shown, "");
    let words: Vec<&str> = seen.split_whitespace().collect();
    words.join(" ")
}

/// `text` in at most `max` characters: whole when it fits, else cut at a word where one ends near
/// the limit, with an ellipsis.
fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let kept: String = text.chars().take(max - 1).collect();
    let at_word = kept
        .rfind(' ')
        .filter(|&space| kept[..space].chars().count() >= max * 3 / 4)
        .map_or(kept.as_str(), |space| &kept[..space]);
    format!("{}…", at_word.trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_ids() -> Ids {
        Ids::new([], ["yoke"])
    }

    fn people() -> People {
        People {
            host: Some("Dragon".into()),
            names: vec!["Dana Whitfield".into()],
            agents: vec!["AP".into()],
            ..People::default()
        }
    }

    #[test]
    fn hides_every_sensitive_kind_before_cutting_to_140_characters() {
        let key = format!("ghp_{}", "ABCDEFGHIJKLMNOPQRSTUVWX");
        let text = format!(
            "Ask Dana Whitfield at dana@example.com, call +1 415 555 0134, key {key}, \
             see https://internal.example.com/x?token=abc and /Users/dana/notes.md before Friday's demo, then ship."
        );
        let preview = build("Dragon", &text, people(), &no_ids()).unwrap();
        assert_eq!(preview.name, "Dragon");
        assert!(preview.text.chars().count() <= TEXT_MAX, "{}", preview.text);
        for secret in [
            "Dana",
            "Whitfield",
            "dana@example.com",
            "555",
            "ghp_",
            "internal.example.com",
            "token=abc",
            "/Users/dana",
        ] {
            assert!(
                !preview.text.contains(secret),
                "{secret} in {}",
                preview.text
            );
        }
        assert!(
            preview.text.starts_with("Ask [hidden] at [hidden]"),
            "{}",
            preview.text
        );
    }

    #[test]
    fn a_threads_card_shows_only_its_first_message() {
        let text = "Ship it?\n\n---\n\n**Dana** · Dec 23\n\nNot yet";
        assert_eq!(first_message("thread-01A", text), "Ship it?");
        assert_eq!(first_message("thread-01A", "Ship it?"), "Ship it?");
        assert_eq!(first_message("01A", text), text);
    }

    #[test]
    fn a_secret_cut_by_the_limit_is_still_hidden() {
        let key = format!("sk-ant-api03-{}", "a1B2c3D4e5F6g7H8i9J0".repeat(4));
        let text = format!("{} {key}", "word ".repeat(26).trim_end());
        assert!(text.chars().count() > TEXT_MAX);
        let preview = build("AP", &text, people(), &no_ids()).unwrap();
        assert!(!preview.text.contains("sk-ant"), "{}", preview.text);
        assert!(!preview.text.contains("a1B2"), "{}", preview.text);
        assert!(preview.text.chars().count() <= TEXT_MAX);
    }

    #[test]
    fn names_the_sender_whoever_sent_it() {
        assert_eq!(
            build("AP", "Done.", people(), &no_ids()).unwrap().name,
            "AP"
        );
        assert_eq!(
            build("Dragon", "Done.", people(), &no_ids()).unwrap().name,
            "Dragon"
        );
        // An invited person, an agent that has since retired, and one shown with its handle.
        let invited = build("Dana Whitfield", "Done.", people(), &no_ids()).unwrap();
        assert_eq!(invited.name, "Dana Whitfield");
        assert_eq!(
            build("Lark", "Done.", people(), &no_ids()).unwrap().name,
            "Lark"
        );
        assert_eq!(
            build("AP (@ap)", "Done.", people(), &no_ids())
                .unwrap()
                .name,
            "AP (@ap)"
        );
        // A key or address in a name is still hidden.
        let mailed = build("dana@example.com", "Done.", people(), &no_ids()).unwrap();
        assert_eq!(mailed.name, HIDDEN);
    }

    #[test]
    fn hides_a_members_full_name_from_the_table_the_window_sends() {
        // The window's mention table holds handles; its names hold each member's full name.
        let who: Vec<Mention> = serde_json::from_value(serde_json::json!([
            {"name": "AP", "agent": "claude"},
            {"name": "Dana"},
            {"name": "Dana-Whitfield"},
        ]))
        .unwrap();
        let people = super::people("Dragon".into(), &who, vec!["Dana Whitfield".into()]);
        let preview = build(
            "Dragon",
            "Ask Dana Whitfield about her offer.",
            people,
            &no_ids(),
        )
        .unwrap();
        assert_eq!(preview.text, "Ask [hidden] about her offer.");
    }

    #[test]
    fn a_key_split_by_a_control_character_is_still_hidden() {
        for split in ['\u{1}', '\u{7f}', '\u{F8FF}', '\u{600}'] {
            let key = format!("ghp_ABCD{split}EFGHIJKLMNOPQRSTUVWXYZ0123");
            let preview = build("AP", &format!("key {key} here"), people(), &no_ids()).unwrap();
            assert!(
                !preview.text.contains("ghp_"),
                "{split:?}: {}",
                preview.text
            );
            assert!(
                !preview.text.contains("EFGH"),
                "{split:?}: {}",
                preview.text
            );
        }
    }

    #[test]
    fn a_secret_just_after_an_unseen_character_is_still_hidden() {
        // Short keys: a pattern that needs no word boundary before it finds a long one anyway.
        let secrets = [
            format!("ghp_{}", "ABCDEFGHIJKLMNOPQRST"),
            format!("AKIA{}", "ABCDEFGHIJKLMNOP"),
            format!("glpat-{}", "ABCDEFGHIJKLMNOPQRST"),
            "+1 415 555 0134".to_string(),
            "Dana Whitfield".to_string(),
        ];
        for unseen in ['\u{200b}', '\u{F8FF}', '\u{1}'] {
            for secret in &secrets {
                let text = format!("so{unseen}{secret} is it");
                let preview = build("AP", &text, people(), &no_ids()).unwrap();
                assert_eq!(preview.text, "so [hidden] is it", "{unseen:?} {secret}");
            }
            let author = format!("so{unseen}{}", secrets[0]);
            let preview = build(&author, "Done.", people(), &no_ids()).unwrap();
            assert_eq!(preview.name, "so [hidden]", "{unseen:?}");
        }
    }

    #[test]
    fn an_id_split_by_an_unseen_character_is_still_masked() {
        let ids = Ids::new(["yoke-0cajl.1"], []);
        for unseen in ['\u{200b}', '\u{F8FF}', '\u{1}'] {
            let text = format!("Shipped task-0c{unseen}ajl.1 in PR #19{unseen}79.");
            let preview = build("AP", &text, people(), &ids).unwrap();
            assert_eq!(preview.text, "Shipped task-••• in PR #•••.", "{unseen:?}");
        }
    }

    #[test]
    fn hides_task_epic_and_pr_numbers_before_cutting() {
        let ids = Ids::new(["yoke-0cajl.1", "yoke-0cajl"], []).with_epics(["yoke-0cajl"]);
        let text = "Shipped task-0cajl.1 for epic-0cajl in PR #1979; next yoke-squ.16.";
        let preview = build("Dragon", text, people(), &ids).unwrap();
        assert_eq!(
            preview.text,
            "Shipped task-••• for epic-••• in PR #•••; next task-•••."
        );
    }

    #[test]
    fn with_no_prefix_known_an_id_shaped_word_is_still_hidden() {
        let preview = build(
            "Dragon",
            "Fixed non-blocking-yoke-zo7py.",
            people(),
            &Ids::new([], []),
        )
        .unwrap();
        assert_eq!(preview.text, "Fixed task-•••.");
    }

    #[test]
    fn is_one_readable_line_with_nothing_unseen() {
        let preview = build(
            "AP",
            "First line\n\n  second\tline \u{202e}reversed\u{200b} end \u{E000}n8\u{E001} kept",
            people(),
            &no_ids(),
        )
        .unwrap();
        // A placeholder typed into the message is no placeholder: its delimiters are dropped.
        assert_eq!(preview.text, "First line second line reversed end n8 kept");
    }

    #[test]
    fn cuts_long_text_at_a_word_with_an_ellipsis() {
        let text = "alpha beta gamma delta ".repeat(10);
        let preview = build("AP", &text, people(), &no_ids()).unwrap();
        assert!(preview.text.ends_with('…'));
        assert!(preview.text.chars().count() <= TEXT_MAX);
        assert!(!preview.text.trim_end_matches('…').ends_with(' '));
        let word = "x".repeat(300);
        let long = build("AP", &word, people(), &no_ids()).unwrap();
        assert_eq!(long.text.chars().count(), TEXT_MAX);
        assert_eq!(
            build("AP", "short", people(), &no_ids()).unwrap().text,
            "short"
        );
    }

    #[test]
    fn an_empty_message_has_no_preview() {
        assert!(build("AP", " \n\t", people(), &no_ids()).is_none());
        assert!(build("", "words", people(), &no_ids()).is_none());
    }
}
