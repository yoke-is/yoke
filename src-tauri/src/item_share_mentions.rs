//! Who a shared item's @-mentions name, so its page can draw them as the app does: an agent with
//! the mark of what runs it, a person with their photo. The window says who the project's names
//! are; only those the snapshot's text mentions go into it, sealed with the rest of the item.

use serde::{Deserialize, Serialize};

/// The kinds of agent the shared page has a mark for: `KINDS` in `src/agentLogic.ts` but Hermes,
/// whose agents the window sends as `""` (`shareMentionTable`).
const AGENT_KINDS: [&str; 5] = ["claude", "codex", "gemini", "antigravity", "grok"];
const NAME_MAX: usize = 64;
/// More names than any project has: a bound on what a window can make the Mac keep.
const TABLE_MAX: usize = 200;

/// One name the project answers to. An agent's `agent` is the kind that runs it; a person has
/// none, and `photo` when they have one (an address on Clerk's image host, nothing else).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mention {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo: Option<String>,
}

/// Whether `c` is in a character class the page also uses, so the Mac and the page agree.
fn in_class(class: &'static std::sync::OnceLock<regex::Regex>, pattern: &str, c: char) -> bool {
    class
        .get_or_init(|| regex::Regex::new(pattern).unwrap())
        .is_match(c.encode_utf8(&mut [0; 4]))
}

/// A character a name can hold, as the page reads one: a letter, a mark (a vowel sign in
/// Devanagari), a digit, `_` or `-`.
fn name_char(c: char) -> bool {
    static NAME: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    in_class(&NAME, r"^[\p{L}\p{M}\p{N}_-]$", c)
}

/// What carries a word on either side of a mention, as on the page: a letter, a digit or `_`.
fn word_char(c: char) -> bool {
    static WORD: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    in_class(&WORD, r"^[\p{L}\p{N}_]$", c)
}

/// The window's table, as the Mac keeps it: names a mention can hold, agents of a kind the page
/// knows, photos only on Clerk's image host. A name given twice means no one.
pub fn known(table: Vec<Mention>) -> Vec<Mention> {
    let mut kept: Vec<Mention> = Vec::new();
    let mut twice: Vec<String> = Vec::new();
    for mut m in table.into_iter().take(TABLE_MAX) {
        let count = m.name.chars().count();
        if count == 0 || count > NAME_MAX || !m.name.chars().all(name_char) {
            continue;
        }
        // "" is an agent of a kind the page has no mark for: a pill without one.
        if m.agent
            .as_deref()
            .is_some_and(|k| !k.is_empty() && !AGENT_KINDS.contains(&k))
        {
            continue;
        }
        m.photo = match (&m.agent, m.photo.as_deref()) {
            (None, Some(photo)) => crate::photo::address(photo),
            _ => None,
        };
        let key = m.name.to_lowercase();
        if let Some(at) = kept.iter().position(|k| k.name.to_lowercase() == key) {
            if kept[at] != m {
                kept.remove(at);
                twice.push(key);
            }
        } else if !twice.contains(&key) {
            kept.push(m);
        }
    }
    kept
}

/// The window's table (`mentionTable` in `src/itemSharePublisher.ts`), for a link made without it:
/// each agent's names with the kind that runs it, then the handles of `people` (a name and a
/// photo's address), leaving out one an agent goes by and a first name two people share.
pub fn table(
    agents: Vec<(Vec<String>, Option<String>)>,
    people: &[(String, Option<String>)],
) -> Vec<Mention> {
    let mut out: Vec<Mention> = Vec::new();
    let mut add = |m: Mention| {
        let key = m.name.to_lowercase();
        if !key.is_empty() && !out.iter().any(|k| k.name.to_lowercase() == key) {
            out.push(m);
        }
    };
    for (names, backend) in agents {
        let backend = backend.unwrap_or_default().trim().to_lowercase();
        let kind = (AGENT_KINDS.into_iter())
            .find(|k| {
                (backend.strip_prefix(k)).is_some_and(|r| r.is_empty() || r.starts_with(['-', ' ']))
            })
            .unwrap_or_default();
        for name in names {
            add(Mention {
                name,
                agent: Some(kind.into()),
                photo: None,
            });
        }
    }
    // Each one's whole name, then their first name. A whole name comes before anyone's first name.
    let handles: Vec<Vec<String>> = (people.iter())
        .map(|(name, _)| crate::mention::handles(name))
        .collect();
    for part in 0..2 {
        for ((_, photo), own) in people.iter().zip(&handles) {
            let Some(handle) = own.get(part) else {
                continue;
            };
            let same = handles.iter().filter(|h| h.get(part) == Some(handle));
            if same.count() == 1 {
                add(Mention {
                    name: handle.clone(),
                    agent: None,
                    photo: photo.clone(),
                });
            }
        }
    }
    out
}

/// Whether `text` holds `@name` as a mention, in any case: not inside a word, a path or an
/// address, and not followed by more of a name (a `.` that goes on into a word included).
fn mentions(text: &str, name: &str) -> bool {
    let wanted: Vec<char> = name.chars().flat_map(char::to_lowercase).collect();
    let chars: Vec<char> = text.chars().collect();
    for (at, &c) in chars.iter().enumerate() {
        if c != '@' {
            continue;
        }
        if at > 0 && {
            let before = chars[at - 1];
            word_char(before) || matches!(before, '@' | '/' | '.' | '-')
        } {
            continue;
        }
        let mut end = at + 1;
        let mut said = Vec::new();
        while end < chars.len() && said.len() < wanted.len() {
            said.extend(chars[end].to_lowercase());
            end += 1;
        }
        if said != wanted {
            continue;
        }
        let next = chars.get(end).copied();
        let goes_on = next.is_some_and(|n| word_char(n) || matches!(n, '-' | '/'))
            || (next == Some('.') && chars.get(end + 1).is_some_and(|&n| word_char(n)));
        if !goes_on {
            return true;
        }
    }
    false
}

/// The names in `table` that `text` mentions, in the table's order.
pub fn mentioned(text: &str, table: &[Mention]) -> Vec<Mention> {
    table
        .iter()
        .filter(|m| mentions(text, &m.name))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(name: &str, kind: &str) -> Mention {
        Mention {
            name: name.into(),
            agent: Some(kind.into()),
            photo: None,
        }
    }

    fn person(name: &str, photo: Option<&str>) -> Mention {
        Mention {
            name: name.into(),
            agent: None,
            photo: photo.map(Into::into),
        }
    }

    #[test]
    fn a_table_made_here_names_agents_and_people_as_the_windows_does() {
        let agents = vec![
            (
                vec!["eng1".to_string(), "Sam".into()],
                Some("Claude-Code".to_string()),
            ),
            (vec!["eng2".to_string()], Some("something".into())),
        ];
        let photo = Some("https://img.clerk.com/a".to_string());
        let people = [
            ("Dana Whitfield".to_string(), photo.clone()),
            ("Kim Lee".into(), None),
            ("Kim Roe".into(), None),
            ("Sam".into(), None),
        ];
        let got: Vec<_> = (table(agents, &people).into_iter())
            .map(|m| (m.name, m.agent, m.photo))
            .collect();
        // Someone whose whole name is Kim is @kim, whoever else's first name it is.
        let two = [("Kim Lee".to_string(), None), ("Kim".into(), None)];
        let names: Vec<_> = table(Vec::new(), &two)
            .into_iter()
            .map(|m| m.name)
            .collect();
        assert_eq!(names, ["kim-lee", "kim"]);
        let person = |name: &str, photo: &Option<String>| (name.to_string(), None, photo.clone());
        let agent = |name: &str, kind: &str| (name.to_string(), Some(kind.to_string()), None);
        assert_eq!(
            got,
            [
                agent("eng1", "claude"),
                agent("Sam", "claude"),
                agent("eng2", ""),
                // Two people's first name is Kim, and Sam is an agent.
                person("dana-whitfield", &photo),
                person("kim-lee", &None),
                person("kim-roe", &None),
                person("dana", &photo),
            ]
        );
    }

    #[test]
    fn only_names_the_text_mentions_go_into_the_snapshot() {
        let table = vec![
            agent("Dragon", "claude"),
            person("Mary", None),
            person("Mark", None),
        ];
        let text =
            "@dragon, please pair with @Mary. mark@example.com and @Mark.Smith and /@Mark aren't.";
        let names: Vec<_> = mentioned(text, &table)
            .into_iter()
            .map(|m| m.name)
            .collect();
        assert_eq!(names, ["Dragon", "Mary"]);
        assert!(mentions("Thanks @Mark.", "Mark"));
        assert!(mentions("(@Mark)", "Mark"));
        assert!(!mentions("@Marked", "Mark"));
        assert!(!mentions("@Mark-Smith", "Mark"));
        assert!(mentions("@Mark-Smith", "Mark-Smith"));
        assert!(mentions("नमस्ते @प्रिया!", "प्रिया"));
        // A vowel sign right before the @ ends the word before it, as it does on the page.
        assert!(mentions("नमस्ते@प्रिया", "प्रिया"));
        // Nor does a symbol Rust counts as alphabetic but the page doesn't (a circled letter).
        assert!(mentions("\u{24B6}@Sam", "Sam"));
    }

    #[test]
    fn the_table_keeps_only_names_kinds_and_photos_the_page_can_show() {
        let table = known(vec![
            agent("Dragon", "claude"),
            agent("Nope", "something-else"),
            agent("Plain", ""),
            person("Mary", Some("https://img.clerk.com/mary")),
            person("Eve", Some("https://evil.example/eve")),
            person("Has space", None),
            person("प्रिया", None),
            person("", None),
            person(&"x".repeat(65), None),
            // An agent carries no photo.
            Mention {
                photo: Some("https://img.clerk.com/dragon".into()),
                ..agent("Kite", "codex")
            },
            // Two different people under one name: neither.
            person("Sam", None),
            person("sam", Some("https://img.clerk.com/sam")),
            person("Sam", None),
        ]);
        assert_eq!(
            table,
            vec![
                agent("Dragon", "claude"),
                agent("Plain", ""),
                person(
                    "Mary",
                    Some("https://img.clerk.com/mary?width=192&height=192&fit=crop")
                ),
                person("Eve", None),
                person("प्रिया", None),
                agent("Kite", "codex"),
            ]
        );
        assert_eq!(
            known((0..300).map(|n| person(&format!("p{n}"), None)).collect()).len(),
            TABLE_MAX
        );
    }
}
