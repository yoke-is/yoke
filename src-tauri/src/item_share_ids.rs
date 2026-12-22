//! Task, epic and pull request references hidden from a link anyone can open with Hide sensitive
//! data on. Each task or epic the snapshot draws as a pill gets an alias of its own (`hidden-1`),
//! so the page still draws its status, priority and size and shows it as `task-•••`; one the
//! words name without a pill, and each PR or issue number, is masked in place.

use regex::Regex;
use std::sync::LazyLock;

/// What a hidden id or number shows instead.
pub const MASK: &str = "•••";

/// The aliases of one snapshot's tasks and epics, and how it finds an id in words.
pub struct Ids {
    aliases: Vec<(String, String)>,
    prefixes: Vec<String>,
    epics: Vec<String>,
    pattern: Regex,
}

/// A head any id could have: it may run over hyphens, so `non-blocking-yoke-zo7py` and a
/// hyphenated prefix are one id-shaped word.
const ANY_HEAD: &str = r"[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*";

/// Words shaped like an id with one of `heads`.
fn shaped(heads: &str) -> Regex {
    Regex::new(&format!(r"(?i)(?:{heads})-[a-z0-9]{{3,}}(?:\.[0-9]+)*")).expect("valid pattern")
}

/// The distinct prefixes of `ids` (`yoke` for `yoke-7k2.5`).
pub fn prefixes<'a>(ids: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = ids.into_iter().filter_map(prefix).collect();
    out.sort();
    out.dedup();
    out
}

impl Ids {
    /// Aliases for `ids`, in the order given, each once. `project` is the prefixes of the
    /// project's ids as its tracker read them: an id the words name needs no alias to be found.
    /// With none known at all (the tracker couldn't be read), any word shaped like an id is
    /// masked, since hiding a harmless word costs less than sealing an id: a hyphenated phrase
    /// such as `well-known` or `end-to-end` reads as `task-•••` then (`read_file-tool` as
    /// `read_task-•••`), a known cost.
    pub fn new<'a>(
        ids: impl IntoIterator<Item = &'a str>,
        project: impl IntoIterator<Item = &'a str>,
    ) -> Ids {
        let mut aliases: Vec<(String, String)> = Vec::new();
        for id in ids {
            if !id.is_empty() && !aliases.iter().any(|(real, _)| real == id) {
                let alias = format!("hidden-{}", aliases.len() + 1);
                aliases.push((id.to_string(), alias));
            }
        }
        let mut known = prefixes(aliases.iter().map(|(id, _)| id.as_str()));
        known.extend(
            project
                .into_iter()
                .filter(|p| !p.is_empty())
                .map(String::from),
        );
        known.sort();
        known.dedup();
        let heads = if known.is_empty() {
            ANY_HEAD.to_string()
        } else {
            let mut words = vec!["task".to_string(), "epic".to_string()];
            words.extend(known.iter().map(|p| regex::escape(p)));
            words.join("|")
        };
        let pattern = shaped(&heads);
        Ids {
            aliases,
            prefixes: known,
            epics: Vec::new(),
            pattern,
        }
    }

    /// The same, masking any word shaped like an id as with no prefix known, when the project may
    /// have ids of a prefix not given (`incomplete`). Those with a pill keep their alias.
    pub fn or_any(mut self, incomplete: bool) -> Ids {
        if incomplete && !self.prefixes.is_empty() {
            let known: Vec<String> = self.prefixes.iter().map(|p| regex::escape(p)).collect();
            // The longest head first: a known `yoke` must not end the match inside `yoke-app-1ab`.
            self.pattern = shaped(&format!("{ANY_HEAD}|{}", known.join("|")));
        }
        self
    }

    /// The same, knowing which of the ids are epics, for `masked`.
    pub fn with_epics<'a>(mut self, epics: impl IntoIterator<Item = &'a str>) -> Ids {
        self.epics = epics.into_iter().map(String::from).collect();
        self
    }

    /// Whether `id` has a pill, and so an alias of its own.
    pub fn has_alias(&self, id: &str) -> bool {
        self.aliases.iter().any(|(real, _)| real == id)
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
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        for m in self.pattern.find_iter(text) {
            let before = text[..m.start()].chars().next_back();
            let after = &text[m.end()..];
            let word = |c: char| c.is_alphanumeric();
            // An id or label is hidden wherever it stands outside letters and digits: beside an
            // underscore (`_yoke-zo7py_`, `fix_task-0cajl.1`), in a path or branch
            // (`fix/task-0cajl.1`) or before a suffix (`task-0cajl.1-done`), since a missed one
            // leaks and no shape tells a real id from a word. So `my-task-list` reads as
            // `my-task-•••`, a known cost.
            if before.is_some_and(word) || after.starts_with(word) {
                continue;
            }
            out.push_str(&text[at..m.start()]);
            // The page draws a pill only within withPills' bounds in shared-item-client.js,
            // `(?<![\w./:-])` and `(?![\w-]|\.[A-Za-z0-9])`; outside them an alias would show
            // as bare text, so its kind's mask shows instead.
            let mut next = after.chars();
            let pill = !before.is_some_and(|c| "_./:-".contains(c))
                && !after.starts_with(['_', '-'])
                && !(next.next() == Some('.')
                    && next.next().is_some_and(|c| c.is_ascii_alphanumeric()));
            out.push_str(&self.spelled(m.as_str(), masked || !pill));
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

/// `text` with each PR or issue number masked: `PR #1979`, `PR-12`, `PR:12`, `pull request 12`,
/// `issue #4`, `pull/12`, `owner/repo#12` and a bare `#1979`.
fn numbers(text: &str) -> String {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\b(PRs?|pull requests?|issues?)([\s:#-]*)[0-9]+\b").unwrap()
    });
    // Also a route such as `docs/pr/2024`: hiding a number costs less than sealing one.
    static PATH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)\b(pulls?|issues?|prs?)/[0-9]+\b").unwrap());
    static REPO: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b([\w.-]+/[\w.-]+)#[0-9]+\b").unwrap());
    // `/` may precede a bare number: REPO has already taken `owner/repo#12`.
    static BARE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(^|[^\w&#])#[0-9]{2,}\b").unwrap());
    let text = NAMED.replace_all(text, format!("${{1}}${{2}}{MASK}"));
    // REPO first: once PATH has masked `pull/123`, the `#4` after it is no longer REPO's.
    let text = REPO.replace_all(&text, format!("${{1}}#{MASK}"));
    let text = PATH.replace_all(&text, format!("${{1}}/{MASK}"));
    BARE.replace_all(&text, format!("${{1}}#{MASK}"))
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids() -> Ids {
        Ids::new(["yoke-0cajl.5", "yoke-0cajl", "yoke-0cajl.1"], ["yoke"])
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
    fn an_id_of_a_prefix_not_given_is_masked_when_there_may_be_one() {
        let text = "yoke-0cajl.5, task-0cajl.1, newapp-zo7py, yoke-app-1ab.2 and yoke-squ";
        assert_eq!(
            ids().or_any(true).text(text),
            "hidden-1, hidden-3, task-•••, task-••• and task-•••"
        );
        assert!(ids().or_any(false).text(text).contains("newapp-zo7py"));
    }

    #[test]
    fn words_that_only_look_like_ids_stay() {
        let text = "re-use, covid-19, src/task-1.ts, yoke-is/yoke, task-12";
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
    fn an_id_with_no_pill_is_masked_by_the_projects_own_prefix() {
        // A message whose words name a task the tracker didn't resolve to a pill.
        let ids = Ids::new([], ["yoke"]);
        assert_eq!(
            ids.text("see yoke-zo7py and task-squ.16"),
            "see task-••• and task-•••"
        );
        assert_eq!(ids.text("a follow-up re-run"), "a follow-up re-run");
    }

    #[test]
    fn with_no_prefix_known_any_word_shaped_like_an_id_is_masked() {
        let ids = Ids::new([], []);
        assert_eq!(
            ids.text("see yoke-zo7py, then a sign-off"),
            "see task-•••, then a task-•••"
        );
    }

    #[test]
    fn an_id_after_a_hyphenated_word_or_with_a_hyphenated_prefix_is_hidden() {
        assert_eq!(
            Ids::new([], ["yoke"]).text("a non-blocking-yoke-zo7py fix"),
            "a non-blocking-task-••• fix"
        );
        assert_eq!(
            Ids::new([], ["my-proj"]).text("see my-proj-abc12."),
            "see task-•••."
        );
        assert_eq!(
            Ids::new([], []).text("a non-blocking-yoke-zo7py fix"),
            "a task-••• fix"
        );
        assert_eq!(Ids::new([], []).text("see my-proj-abc12."), "see task-•••.");
    }

    #[test]
    fn a_path_or_address_with_a_project_form_word_is_masked_too() {
        // Over-masking is the safe side: at Full a whole address is a placeholder anyway.
        let ids = Ids::new([], ["yoke"]);
        assert_eq!(
            ids.text("src/yoke-config.json and github.com/yoke-is/yoke-site"),
            "src/task-•••.json and github.com/yoke-is/task-•••"
        );
    }

    #[test]
    fn an_id_is_hidden_beside_anything_but_letters_and_digits() {
        let cases = [
            ("Fixed _yoke-zo7py_ today", "Fixed _task-•••_ today"),
            ("Fixed __yoke-zo7py__ today", "Fixed __task-•••__ today"),
            ("branch yoke-zo7py_fix", "branch task-•••_fix"),
            ("_task-0cajl.1_", "_task-•••_"),
            ("task-0cajl.1_done", "task-•••_done"),
            ("epic-zo7py_fix", "epic-•••_fix"),
        ];
        // The tracker read, with no pill for these; the tracker unread; and a card preview.
        let read = Ids::new([], ["yoke"]);
        let unread = Ids::new([], []);
        for (text, want) in cases {
            assert_eq!(read.text(text), want, "prefixes known: {text}");
            assert_eq!(unread.text(text), want, "tracker unread: {text}");
            assert_eq!(read.masked(text), want, "card preview: {text}");
        }
        // Nor beside a snake_case word, in a path or branch, or before a suffix: hiding a word
        // there costs less than sealing an id.
        for (text, want) in [
            ("fix_task-0cajl.1", "fix_task-•••"),
            ("x_epic-zo7py_y", "x_epic-•••_y"),
            ("my_task-list", "my_task-•••"),
            ("fix/task-0cajl.1", "fix/task-•••"),
            ("epic-zo7py/notes", "epic-•••/notes"),
            ("task-0cajl.1-done", "task-•••-done"),
            ("docs:task-0cajl.1", "docs:task-•••"),
        ] {
            assert_eq!(read.text(text), want, "prefixes known: {text}");
            assert_eq!(unread.text(text), want, "tracker unread: {text}");
            assert_eq!(read.masked(text), want, "card preview: {text}");
        }
        // A hyphenated head is one id-shaped word when the tracker is unread.
        assert_eq!(read.text("fix-task-zo7py"), "fix-task-•••");
        assert_eq!(unread.text("fix-task-zo7py"), "task-•••");
        assert_eq!(read.text("my-task-list"), "my-task-•••");
        assert_eq!(unread.text("read_file-tool"), "read_task-•••");
        // A pill's id beside an underscore shows as its kind's mask, not its bare alias.
        assert_eq!(
            ids()
                .with_epics(["yoke-0cajl"])
                .text("_yoke-0cajl.5_ and __yoke-0cajl__"),
            "_task-•••_ and __epic-•••__"
        );
        assert_eq!(ids().text("yoke-0cajl.5 done"), "hidden-1 done");
        assert_eq!(
            ids().text("fix/yoke-0cajl.5, yoke-0cajl.5.txt and yoke-0cajl.5."),
            "fix/task-•••, task-•••.txt and hidden-1."
        );
    }

    #[test]
    fn pr_numbers_in_other_common_spellings_are_masked() {
        assert_eq!(
            ids().text(
                "PR-2264 and PR:2265, #2264/#2266, see pull/2267, pulls/8, issues/12, issue/13 and pr/14"
            ),
            "PR-••• and PR:•••, #•••/#•••, see pull/•••, pulls/•••, issues/•••, issue/••• and pr/•••"
        );
        assert_eq!(ids().text("see pull/123#4"), "see pull/•••#•••");
    }

    #[test]
    fn a_single_digit_after_a_hash_and_entities_stay() {
        assert_eq!(ids().text("#1 priority, &#39;"), "#1 priority, &#39;");
    }
}
