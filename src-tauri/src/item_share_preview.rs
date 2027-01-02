//! The card preview every message's secret link is made with: who sent it and its opening words.
//! Unlike the sealed snapshot, the relay stores this in plain text and shows it to anyone who
//! pastes or opens the link, so it is built here, on the Mac, with every sensitive kind hidden
//! (Hide sensitive data at its fullest, whatever the link's audience) and then cut short.

use crate::item_share_ids::Ids;
use crate::item_shares::Mention;
use crate::redact::{self, Level, People};
use crate::share_privacy::{Audience, Redaction};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::ops::Range;
use std::sync::LazyLock;

/// The most characters of the message the card shows, an ellipsis included.
pub const TEXT_MAX: usize = 140;
/// The most characters of the sender's name the card shows.
pub const NAME_MAX: usize = 80;
/// What a hidden span reads as on the card.
const HIDDEN: &str = "[hidden]";
/// What stands for a hidden span until the numbers beside it are masked: shaped as the redactor's
/// own placeholder, whose letter `Ids` needs to find where a repo's hidden owner starts.
const MARK: [char; 3] = [redact::OPEN, 'n', redact::CLOSE];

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
    let level = Redaction::for_link(&Audience::Anyone, true).level();
    // Only a key, address or the like is hidden in the name, never the name itself.
    let name = plain(author, level, &People::default(), |_| vec![]);
    let name = cut(&unmarked(&name), NAME_MAX);
    // The whole text is redacted before it is cut, so a key that straddles the cut is still caught.
    // Numbers are masked while a hidden name still has its marks: one beside it is hidden too.
    let shown = plain(text, level, &people, |text| ids.spans(text, true));
    let text = cut(&unmarked(&ids.masked(&shown)), TEXT_MAX);
    (!name.is_empty() && !text.is_empty()).then_some(Preview { name, text })
}

/// `plain` words with each `MARK` as `[hidden]`, each run of whitespace one space.
fn unmarked(plain: &str) -> String {
    let shown = plain.replace(&MARK.iter().collect::<String>(), &format!(" {HIDDEN} "));
    shown.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `text` as one line: a `MARK` for what the redactor finds, each run of whitespace one space, and
/// no control, format or private-use character of its own, which a card could use to hide words.
///
/// The redactor reads `text` both as written and without those characters, and what either reading
/// finds is hidden. Dropping one can join a key to the word before it, so the second alone misses
/// that key; one inside a phone number can keep the first from seeing it whole. What `ids` finds is
/// hidden with them, by its masks: in the whole, and in each few pieces between such characters.
fn plain(
    text: &str,
    level: Level,
    people: &People,
    ids: impl Fn(&str) -> Vec<(Range<usize>, String)>,
) -> String {
    let (seen, at) = without(text, &UNSEEN);
    let spans = |text: &str| {
        redact::spans(text, level, people)
            .into_iter()
            .map(|(r, _)| (r, MARK.iter().collect()))
    };
    let mut hits: Vec<(Range<usize>, String)> = spans(&seen).collect();
    if seen.len() < text.len() {
        hits.extend(spans(text).map(|(r, mask)| (at[r.start]..at[r.end], mask)));
    }
    hits.extend(ids(&seen));
    // Ids are read for without the ignorable characters the card keeps, too.
    let (bare, to_bare) = without(text, &IGNORABLE);
    // A keycap emoji, such as 1️⃣, isn't split.
    let splits = |i: &usize| !text[*i..].starts_with("\u{FE0F}\u{20E3}");
    let dropped = IGNORABLE.find_iter(text).map(|m| m.start()).filter(splits);
    let mut edges = vec![0];
    edges.extend(dropped.map(|i| to_bare[i]).chain([bare.len()]));
    edges.dedup();
    for (i, &from) in edges.iter().enumerate() {
        // Up to 8 pieces, so long text stays quick, and the whole once.
        let whole = edges.last().filter(|_| i == 0);
        for &to in edges[i + 1..].iter().take(8).chain(whole) {
            for (r, mask) in ids(&bare[from..to]) {
                let start = to_bare.partition_point(|&b| b <= from + r.start) - 1;
                let end = to_bare.partition_point(|&b| b < from + r.end);
                hits.push((at[start]..at[end], mask));
            }
        }
    }
    // Spans that overlap are hidden as one, under the mask of the first.
    hits.sort_by_key(|(r, _)| r.start);
    let mut shown = String::with_capacity(seen.len());
    let mut from = 0;
    for (hit, mask) in hits.into_iter().filter(|(r, _)| !r.is_empty()) {
        if hit.start >= from {
            shown.push_str(&seen[from..hit.start]);
            shown.push_str(&mask);
        }
        from = from.max(hit.end);
    }
    shown.push_str(&seen[from..]);
    shown.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Control, format and private-use characters, other than whitespace: the card drops them.
static UNSEEN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[[\p{Cc}\p{Cf}\p{Co}]--\s]").unwrap());
/// Those and the rest of Unicode's Default_Ignorable_Code_Point, which emoji and some scripts need.
static IGNORABLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[[\p{Cc}\p{Cf}\p{Co}\p{DI}]--\s]").unwrap());

/// `text` without the characters `drop` matches, and for each byte offset of `text`, its end
/// included, the offset in what is left.
fn without(text: &str, drop: &Regex) -> (String, Vec<usize>) {
    let mut seen = String::with_capacity(text.len());
    let mut at = Vec::with_capacity(text.len() + 1);
    let mut from = 0;
    let mut keep = |kept: Range<usize>, dropped: usize| {
        at.extend(seen.len()..seen.len() + kept.len());
        seen.push_str(&text[kept]);
        at.extend(std::iter::repeat_n(seen.len(), dropped));
    };
    for unseen in drop.find_iter(text) {
        keep(from..unseen.start(), unseen.len());
        from = unseen.end();
    }
    keep(from..text.len(), 1);
    (seen, at)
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
    fn no_part_of_a_key_beside_or_split_by_a_terminal_code_shows() {
        for code in [
            "\u{1b}[31m",
            "\u{1b}[0m",
            "\u{1b}[1;38;2;255;178;0m",
            "\u{1b}[2K",
            "\u{1b}[K",
            "\u{1b}(B",
            "\u{9b}32m",
        ] {
            for (a, b) in [
                ("ghp_ABCDEF", "GHIJKLMNOPQRSTUVWX"),
                ("AKIAABCD", "EFGHIJKLMNOP"),
            ] {
                for text in [
                    format!("so{code}{a}{b} done"),
                    format!("so {a}{code}{b} done"),
                    format!("so{code}{a}{code}{b} done"),
                ] {
                    let Preview { name, text: shown } =
                        build(&text, &text, people(), &no_ids()).unwrap();
                    let key = format!("{a}{b}");
                    for card in [name, shown] {
                        let part = (4..=key.len()).find(|&end| card.contains(&key[end - 4..end]));
                        assert_eq!(part, None, "{text:?}: {card:?}");
                        assert!(card.ends_with("[hidden] done"), "{card:?}");
                    }
                }
            }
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
    fn a_secret_with_unseen_characters_inside_and_beside_it_is_still_hidden() {
        // The card drops the character inside each and keeps the one beside it.
        for (text, shown) in [
            (
                "call +1 415 55\u{200b}5 0134\u{fe0f}まで",
                "call [hidden] \u{fe0f}まで",
            ),
            (
                "at 10.20.3\u{200b}0.41\u{fe0f}まで",
                "at [hidden] \u{fe0f}まで",
            ),
            (
                "ask Dana Whit\u{200b}field\u{fe0f}まで",
                "ask [hidden] \u{fe0f}まで",
            ),
            ("see\u{85}~zqwe\u{1}rty/x", "see ~ [hidden] /x"),
        ] {
            let preview = build("AP", text, people(), &no_ids()).unwrap();
            assert_eq!(preview.text, shown, "{text:?}");
        }
        // More such characters on the line than the redactor reads between.
        let words = "a\u{ad}b ".repeat(7);
        let text = format!("{words}so\u{fe0f}ghp_ABCDEFGH\u{200b}IJKLMNOPQRST");
        let preview = build("AP", &text, people(), &no_ids()).unwrap();
        let shown = format!("{}so\u{fe0f} [hidden]", "ab ".repeat(7));
        assert_eq!(preview.text, shown);
        let author = "+1 415 55\u{200b}5 0134\u{fe0f}まで";
        let preview = build(author, "Done.", people(), &no_ids()).unwrap();
        assert_eq!(preview.name, "[hidden] \u{fe0f}まで");
    }

    #[test]
    fn a_number_beside_a_hidden_name_is_masked_though_an_unseen_character_is_between() {
        for unseen in ["", "\u{200b}", "\u{F8FF}", "\u{E001}", "\u{1}"] {
            let text = format!("See Dana{unseen}/app#1979, ask @Dana{unseen}#4, #1 priority");
            let preview = build("AP", &text, people(), &no_ids()).unwrap();
            let shown = "See [hidden] /app#•••, ask @ [hidden] #•••, #1 priority";
            assert_eq!(preview.text, shown, "{unseen:?}");
        }
        // The owner hidden, and part of the repo's name.
        let preview = build("AP", "See dana/dana-site#1979", people(), &no_ids()).unwrap();
        assert_eq!(preview.text, "See [hidden] / [hidden] -site#•••");
    }

    #[test]
    fn a_pull_request_number_is_masked_however_its_words_are_spaced() {
        for space in [" ", "\n", "\t", "   ", " \r\n ", "\u{a0}"] {
            let text = format!("Dana: pull{space}request #4, pull{space}requests{space}1979");
            let preview = build("AP", &text, people(), &no_ids()).unwrap();
            let shown = "[hidden] : pull request #•••, pull requests •••";
            assert_eq!(preview.text, shown, "{space:?}");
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
    fn an_id_or_number_beside_an_unseen_character_is_masked() {
        let ids = Ids::new(["yoke-0cajl.1"], []);
        let who = super::people("Dragon".into(), &[], vec!["Max Rowe".into()]);
        // `~` stands for the unseen character.
        for (text, shown) in [
            ("it~task-0cajl.1 is", "ittask-••• is"),
            ("task-0cajl.1~done", "task-•••done"),
            ("so~PR 1979 is", "soPR ••• is"),
            ("so~#1979 is", "so#••• is"),
            ("PR #1979~is", "PR #•••is"),
            ("é~task-0c~ajl.1~é PR #19~79~ok", "étask-•••é PR #•••ok"),
            ("PR #1~2~3~4~5~6~7~8~9", "PR #•••"),
            ("see yoke-max~7k", "see task-•••"),
            ("#1979#34~ok, a/b#1/c#2~ok", "#•••#•••ok, a/b#•••/c#•••ok"),
            ("👩~💻 می~خواهم re-~use", "👩💻 میخواهم re-use"),
        ] {
            for unseen in ["\u{200b}", "\u{F8FF}", "\u{1}"] {
                let text = text.replace('~', unseen);
                let preview = build("AP", &text, who.clone(), &ids).unwrap();
                assert_eq!(preview.text, shown, "{text:?}");
            }
        }
    }

    #[test]
    fn an_ignorable_character_the_card_keeps_hides_no_id_and_stays_in_words() {
        let ids = Ids::new(["yoke-0cajl.1"], []);
        for kept in ['\u{34F}', '\u{3164}', '\u{FE0F}', '\u{E0100}'] {
            let long = "123456789".replace("", &kept.to_string());
            let text = format!("task-0c{kept}ajl.1, PR #{long}, é{kept}PR 12{kept}é");
            let preview = build("AP", &text, people(), &ids).unwrap();
            let shown = format!("task-•••, PR #{kept}•••{kept}, é{kept}PR •••{kept}é");
            assert_eq!(preview.text, shown, "{kept:?}");
        }
        for text in [
            "❤️ PR 1️⃣ and #️⃣ 👍🏽 🇯🇵 ☎️-abc",
            "می‌خواهم हिन्दी क्‍ष 한국어ㅤ회의 日本語 葛󠄀城",
        ] {
            let preview = build("AP", text, people(), &ids).unwrap();
            assert_eq!(preview.text, text.replace(['\u{200c}', '\u{200d}'], ""));
        }
        // What only the reading with them in finds is hidden too.
        let any = Ids::new([], []).or_any(true);
        let preview = build("AP", "\u{3164}5521\u{115F}re-use", people(), &any).unwrap();
        assert_eq!(preview.text, "task-•••");
    }

    #[test]
    fn a_key_after_an_unseen_character_is_hidden_with_another_value_after_it() {
        let text = "so\u{200b}ghp_ABCDEFGHIJKLMNOPQRST or +1 415 555 0134";
        let preview = build("AP", text, people(), &no_ids()).unwrap();
        assert_eq!(preview.text, "so [hidden] or [hidden]");
    }

    #[test]
    fn a_hidden_run_of_only_unseen_characters_leaves_no_mark() {
        let text = format!("plain{} words", "\u{E0061}".repeat(8));
        let preview = build("AP", &text, people(), &no_ids()).unwrap();
        assert_eq!(preview.text, "plain words");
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
