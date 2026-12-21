//! Task, epic and pull request references hidden from a link anyone can open with Hide sensitive
//! data on. Each task or epic the snapshot draws as a pill gets an alias of its own (`hidden-1`),
//! so the page still draws its status, priority and size and shows it as `task-•••`; one the
//! words name without a pill, and each PR or issue number, is masked in place.

use regex::Regex;
use std::sync::LazyLock;

/// What a hidden id or number shows instead.
pub const MASK: &str = "•••";

/// The aliases of one snapshot's tasks and epics, and the prefixes their ids start with.
pub struct Ids {
    aliases: Vec<(String, String)>,
    prefixes: Vec<String>,
    epics: Vec<String>,
}

impl Ids {
    /// Aliases for `ids`, in the order given, each once.
    pub fn new<'a>(ids: impl IntoIterator<Item = &'a str>) -> Ids {
        let mut aliases: Vec<(String, String)> = Vec::new();
        for id in ids {
            if !id.is_empty() && !aliases.iter().any(|(real, _)| real == id) {
                let alias = format!("hidden-{}", aliases.len() + 1);
                aliases.push((id.to_string(), alias));
            }
        }
        let mut prefixes: Vec<String> = aliases.iter().filter_map(|(id, _)| prefix(id)).collect();
        prefixes.sort();
        prefixes.dedup();
        Ids {
            aliases,
            prefixes,
            epics: Vec::new(),
        }
    }

    /// The same, knowing which of the ids are epics, for `masked`.
    pub fn with_epics<'a>(mut self, epics: impl IntoIterator<Item = &'a str>) -> Ids {
        self.epics = epics.into_iter().map(String::from).collect();
        self
    }

    /// The alias `id` is drawn under: its own when it has a pill, else a mask that names nothing.
    pub fn alias(&self, id: &str) -> String {
        self.aliases
            .iter()
            .find(|(real, _)| real == id)
            .map(|(_, alias)| alias.clone())
            .unwrap_or_else(|| format!("task-{MASK}"))
    }

    /// `text` with each task or epic id it spells, by id (`yoke-7k2.5`) or label (`task-7k2.5`),
    /// replaced by its alias or masked, and each PR or issue number masked.
    pub fn text(&self, text: &str) -> String {
        numbers(&self.ids(text, false))
    }

    /// `text` as `text` gives it, with every id masked by kind, even one with a pill: for words
    /// read where no pill is drawn, such as a link's card preview.
    pub fn masked(&self, text: &str) -> String {
        numbers(&self.ids(text, true))
    }

    fn ids(&self, text: &str, masked: bool) -> String {
        let mut words = vec!["task".to_string(), "epic".to_string()];
        words.extend(self.prefixes.iter().map(|p| regex::escape(p)));
        let pattern = Regex::new(&format!(
            r"(?i)(?:{})-[a-z0-9]{{3,}}(?:\.[0-9]+)*",
            words.join("|")
        ))
        .expect("valid pattern");
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        for m in pattern.find_iter(text) {
            let before = text[..m.start()].chars().next_back();
            let after = &text[m.end()..];
            // The same boundaries the page draws pills by (withPills in shared-item-client.js).
            if before.is_some_and(|c| c.is_alphanumeric() || "_./:-".contains(c))
                || after.starts_with(|c: char| c.is_alphanumeric() || "_-/".contains(c))
            {
                continue;
            }
            out.push_str(&text[at..m.start()]);
            out.push_str(&self.spelled(m.as_str(), masked));
            at = m.end();
        }
        out.push_str(&text[at..]);
        out
    }

    /// What one spelled id becomes: the alias of the task or epic it names, else its kind masked.
    fn spelled(&self, word: &str, masked: bool) -> String {
        let (head, tail) = word.split_once('-').unwrap_or((word, ""));
        let kind = head.to_ascii_lowercase();
        let real: Vec<String> = match kind.as_str() {
            "task" | "epic" => self
                .prefixes
                .iter()
                .map(|p| format!("{p}-{tail}"))
                .collect(),
            _ => vec![word.to_string()],
        };
        let known = self.aliases.iter().find(|(id, _)| real.contains(id));
        if let (Some((_, alias)), false) = (known, masked) {
            return alias.clone();
        }
        let epic = kind == "epic" || known.is_some_and(|(id, _)| self.epics.contains(id));
        let shown = if epic { "epic" } else { "task" };
        format!("{shown}-{MASK}")
    }
}

/// The part of a task or epic id before its last `-`: `yoke` for `yoke-7k2.5`.
fn prefix(id: &str) -> Option<String> {
    let (head, _) = id.rsplit_once('-')?;
    (!head.is_empty() && head.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .then(|| head.to_string())
}

/// `text` with each PR or issue number masked: `PR #1979`, `pull request 12`, `issue #4`,
/// `owner/repo#12` and a bare `#1979`.
fn numbers(text: &str) -> String {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(PRs?|pull requests?|issues?)(\s*#?\s*)[0-9]+\b").unwrap()
    });
    static REPO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b([\w.-]+/[\w.-]+)#[0-9]+\b").unwrap());
    static BARE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(^|[^\w&/#])#[0-9]{2,}\b").unwrap());
    let text = NAMED.replace_all(text, format!("${{1}}${{2}}{MASK}"));
    let text = REPO.replace_all(&text, format!("${{1}}#{MASK}"));
    BARE.replace_all(&text, format!("${{1}}#{MASK}"))
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> Ids {
        Ids::new(["yoke-0cajl.5", "yoke-0cajl", "yoke-0cajl.1"])
    }

    #[test]
    fn each_pill_gets_its_own_alias_in_order() {
        let ids = ids();
        assert_eq!(ids.alias("yoke-0cajl.5"), "hidden-1");
        assert_eq!(ids.alias("yoke-0cajl"), "hidden-2");
        assert_eq!(ids.alias("yoke-0cajl.1"), "hidden-3");
        assert_eq!(ids.alias("yoke-zzz"), "task-•••");
    }

    #[test]
    fn ids_and_labels_in_words_become_aliases_or_masks() {
        assert_eq!(
            ids().text(
                "See task-0cajl.1, epic-0cajl and yoke-0cajl.5; also task-squ.16 and yoke-zo7py."
            ),
            "See hidden-3, hidden-2 and hidden-1; also task-••• and task-•••."
        );
        assert_eq!(
            ids().text("epic-abcd stays an epic"),
            "epic-••• stays an epic"
        );
    }

    #[test]
    fn words_that_only_look_like_ids_stay() {
        let text = "re-use, covid-19, src/task-1.ts, https://x.test/yoke-0cajl, my-task-list, yoke-is/yoke, task-12";
        assert_eq!(ids().text(text), text);
    }

    #[test]
    fn pr_and_issue_numbers_are_masked() {
        assert_eq!(
            ids().text("Merged PR #1979, pull request 12, issue #4, yoke-is/yoke#2241 and #1830."),
            "Merged PR #•••, pull request •••, issue #•••, yoke-is/yoke#••• and #•••."
        );
    }

    #[test]
    fn masked_words_name_no_alias_and_keep_each_kind() {
        let ids = ids().with_epics(["yoke-0cajl"]);
        assert_eq!(
            ids.masked("yoke-0cajl.5 under yoke-0cajl, after task-0cajl.1 and PR #1979"),
            "task-••• under epic-•••, after task-••• and PR #•••"
        );
    }

    #[test]
    fn a_single_digit_after_a_hash_and_entities_stay() {
        assert_eq!(ids().text("#1 priority, &#39;"), "#1 priority, &#39;");
    }
}
