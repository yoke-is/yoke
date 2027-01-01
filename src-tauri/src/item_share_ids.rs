//! Task, epic and pull request references hidden from a link anyone can open with Hide sensitive
//! data on. Each task or epic the snapshot draws as a pill gets an alias of its own (`hidden-1`),
//! so the page still draws its status, priority and size and shows it as `task-•••`; one the
//! words name without a pill, and each PR or issue number, is masked in place.

use crate::redact;
use regex::Regex;
use std::ops::Range;
use std::sync::LazyLock;

/// What a hidden id or number shows instead.
pub const MASK: &str = "•••";

/// The aliases of one snapshot's tasks and epics, and how it finds an id in words.
pub struct Ids {
    aliases: Vec<(String, String)>,
    prefixes: Vec<String>,
    epics: Vec<String>,
    pattern: Regex,
    /// The project may have ids of a prefix not in `prefixes` (`or_any`).
    incomplete: bool,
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
    /// With none known at all, any word shaped like an id is masked, since hiding a harmless word
    /// costs less than sealing an id: a hyphenated phrase such as `well-known` or `end-to-end`
    /// reads as `task-•••` then (`read_file-tool` as `read_task-•••`), a known cost. When the
    /// tracker couldn't be read, or may hold more, `or_any` also takes each such word whole.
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
        // With no prefix known, a head may run over hyphens, so `non-blocking-yoke-zo7py` and a
        // hyphenated prefix are one id-shaped word.
        let heads = if known.is_empty() {
            r"[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*".to_string()
        } else {
            let mut words = vec!["task".to_string(), "epic".to_string()];
            words.extend(known.iter().map(|p| regex::escape(p)));
            words.join("|")
        };
        let pattern = Regex::new(&format!(r"(?i)(?:{heads})-[a-z0-9]{{3,}}(?:\.[0-9]+)*"))
            .expect("valid pattern");
        Ids {
            aliases,
            prefixes: known,
            epics: Vec::new(),
            pattern,
            incomplete: false,
        }
    }

    /// The same, masking any word shaped like an id as with no prefix known, when the project may
    /// have ids of a prefix not given (`incomplete`). Those with a pill keep their alias.
    pub fn or_any(mut self, incomplete: bool) -> Ids {
        self.incomplete = incomplete;
        self
    }

    /// Whether the hyphenated word `run` could hold an id of any prefix: a part that starts with a
    /// letter, then a later one of three or more characters. Or it holds one of a known prefix.
    fn could_be(&self, run: &str) -> bool {
        let parts = run.split('-');
        let mut after_head = parts.skip_while(|p| !p.starts_with(char::is_alphabetic));
        after_head.next().is_some() && after_head.any(|p| p.chars().count() >= 3)
            || self.pattern.is_match(run)
    }

    /// `ids` for `incomplete`: each hyphenated word is taken whole, so no part of an id is left
    /// beside a masked one, whichever part of the word its prefix is.
    fn any_ids(&self, text: &str, masked: bool) -> Vec<(Range<usize>, String)> {
        static RUN: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)+(?:\.[0-9]+)*").unwrap());
        RUN.find_iter(text)
            .filter(|m| self.could_be(m.as_str()))
            .map(|m| {
                let bare = !drawn(text, m.start(), m.end());
                (m.range(), self.spelled(m.as_str(), masked || bare))
            })
            .collect()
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
        self.hidden(text, false)
    }

    /// `text` as `text` gives it, with every id masked by kind, even one with a pill: for words
    /// read where no pill is drawn, such as a link's card preview.
    pub fn masked(&self, text: &str) -> String {
        self.hidden(text, true)
    }

    /// `text` with its ids and numbers hidden. Both are looked for in `text` as written: a mask in
    /// place of `yoke-site` would leave the `#4` of `acme/yoke-site#4` with no repo before it, and
    /// one in place of the number of `pr-482.5`, an id where `pr` is a prefix, would leave the `.5`.
    fn hidden(&self, text: &str, masked: bool) -> String {
        let mut spans = self.spans(text, masked);
        // A stable sort: an id comes before the number it starts with, which it hides too.
        spans.sort_by_key(|(span, _)| span.start);
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        for (span, shown) in spans {
            if span.start < at {
                continue;
            }
            out.push_str(&text[at..span.start]);
            out.push_str(&shown);
            at = span.end;
        }
        out.push_str(&text[at..]);
        // Again, for a number that only follows a mask: the `#34` of `PR #12#34`.
        chained(&numbers(&out))
    }

    /// Each id `text` spells, then each PR or issue number, with what it becomes.
    pub fn spans(&self, text: &str, masked: bool) -> Vec<(Range<usize>, String)> {
        let mut spans = self.ids(text, masked);
        spans.extend(number_spans(text).map(|digits| (digits, MASK.to_string())));
        spans
    }

    /// Each id `text` spells, in order, with what it becomes.
    fn ids(&self, text: &str, masked: bool) -> Vec<(Range<usize>, String)> {
        if self.incomplete {
            return self.any_ids(text, masked);
        }
        let mut out = Vec::new();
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
            let pill = drawn(text, m.start(), m.end());
            out.push((m.range(), self.spelled(m.as_str(), masked || !pill)));
        }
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

/// Whether the page draws the id at `start..end` of `text` as a pill: only within withPills'
/// bounds in shared-item-client.js, `(?<![\w./:-])` and `(?![\w-]|\.[A-Za-z0-9])`. Outside them
/// an alias would show as bare text, so its kind's mask shows instead.
fn drawn(text: &str, start: usize, end: usize) -> bool {
    let (before, after) = (text[..start].chars().next_back(), &text[end..]);
    let mut next = after.chars();
    !before.is_some_and(|c| "_./:-".contains(c))
        && !after.starts_with(['_', '-'])
        && !(next.next() == Some('.') && next.next().is_some_and(|c| c.is_ascii_alphanumeric()))
}

/// The part of a task or epic id before its last `-`: `yoke` for `yoke-7k2.5`.
fn prefix(id: &str) -> Option<String> {
    let (head, _) = id.rsplit_once('-')?;
    (!head.is_empty() && head.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .then(|| head.to_string())
}

/// How a PR or issue number is written, its digits last: `PR #1979`, `PR-12`, `PR:12`,
/// `pull request 12`, `issue #4`, `pull/12`, `owner/repo#12`, `repo#4` and a bare `#1979`. An
/// underscore may stand on either side, as in `_PR 12_`.
static NUMBERS: LazyLock<[Regex; 5]> = LazyLock::new(|| {
    [
        r"(?i)((?:\b|_)(?:PRs?|pull requests?|issues?)[\s:#-]*)([0-9]+)(\b|_)",
        // Before the next: once that has masked `pull/123`, the `#4` after it is no longer a repo's.
        // The owner or repo may be a name already hidden: U+E000 and U+E001 bound a placeholder.
        r"\b([\w.\x{E000}\x{E001}-]+/[\w.\x{E000}\x{E001}-]+#)([0-9]+)(\b|_)",
        // A repo with no owner. `C#9` and `F#4` stay: two characters come before the `#`.
        r"(\w{2}#)([0-9]+)(\b|_)",
        // Also a route such as `docs/pr/2024`: hiding a number costs less than sealing one.
        r"(?i)((?:\b|_)(?:pulls?|issues?|prs?)/)([0-9]+)(\b|_)",
        // `/` may precede a bare number: `owner/repo#12` is already taken.
        r"((?:^|[^\w&#])#)([0-9]{2,})(\b|_)",
    ]
    .map(|shape| Regex::new(shape).unwrap())
});

/// Numbers listed after a plural: `PRs 8 and 9`, `PRs #8, #9`. After one PR a list isn't followed,
/// so `PR #12, #1 priority` keeps its `#1`.
static LISTS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)(?:\b|_)(?:PRs|pull requests|issues)[\s:#-]*[0-9]+(?:\b|_)",
        r"(?:\s*(?:[,/&+-]\s*(?:(?:and|or)\s+)?|(?:and|or|to)\s+)#?[0-9]+(?:\b|_))+",
    ))
    .unwrap()
});

/// `text` with the digits of each PR or issue number masked.
fn numbers(text: &str) -> String {
    NUMBERS.iter().fold(text.to_string(), |text, shape| {
        shape
            .replace_all(&text, format!("${{1}}{MASK}${{3}}"))
            .into_owned()
    })
}

/// `text`, its ids and numbers hidden, with each number that goes straight on from one masked too,
/// though it has a single digit: the `#2` of `a/b#1/c#2`, the `#9` of `PR #8/#9`, or the `#4` of
/// `yoke-7k2.5#4`. So is one straight after a placeholder: the `#4` of `@dana#4`, `dana` hidden.
/// Punctuation may join them (`PR #12,#3`), but not a space: `PR #12, #1 priority` keeps its `#1`.
/// Nor `&`, since `&#39;` is an apostrophe. After a hidden number, not a hidden id, `/`, `-` or `,`
/// joins the next with no `#`: `PR #2264/2265`, `PR #8-9`.
fn chained(text: &str) -> String {
    static NEXT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"((?:(?:/[\w.-]*)+|[-,+:;)]*)#|[-/,])([0-9]+)(?:\b|_)").unwrap()
    });
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for found in NEXT.captures_iter(text) {
        let (link, digits) = (found.get(1).unwrap(), found.get(2).unwrap());
        out.push_str(&text[at..link.start()]);
        let hidden = if link.as_str().ends_with('#') {
            ends_hidden(&out)
        } else {
            ends_number(&out)
        };
        out.push_str(link.as_str());
        out.push_str(if hidden { MASK } else { digits.as_str() });
        at = digits.end();
    }
    out.push_str(&text[at..]);
    out
}

/// Whether `text` ends with a mask, a pill's alias or a redaction's placeholder.
fn ends_hidden(text: &str) -> bool {
    let name = text.trim_end_matches(|c: char| c.is_ascii_digit());
    text.ends_with(MASK)
        || text.ends_with(redact::CLOSE)
        || name.len() < text.len() && name.ends_with("hidden-")
}

/// Whether `text` ends with a masked number: a mask that isn't a task's or an epic's.
fn ends_number(text: &str) -> bool {
    text.strip_suffix(MASK)
        .is_some_and(|before| !before.ends_with("task-") && !before.ends_with("epic-"))
}

/// Where the digits of each PR or issue number in `text` are; one found two ways comes twice.
fn number_spans(text: &str) -> impl Iterator<Item = Range<usize>> + '_ {
    static DIGITS: LazyLock<Regex> = LazyLock::new(|| Regex::new("[0-9]+").unwrap());
    let listed = LISTS.find_iter(text).flat_map(|list| {
        (DIGITS.find_iter(list.as_str()))
            .map(move |d| list.start() + d.start()..list.start() + d.end())
    });
    NUMBERS
        .iter()
        .flat_map(|shape| shape.captures_iter(text))
        .map(|found| found.get(2).unwrap().range())
        .chain(listed)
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
        // No part of an id stays beside what is masked, whatever its word goes on with.
        let odd = "yoke-zo7py-café, app-2024-ab1cd, _yoke-zo7py_, fix/yoke-0cajl.1 on 2026-12-22";
        let ids = Ids::new(["yoke-0cajl.1"], ["yoke", "app", "3d"]).or_any(true);
        assert_eq!(
            ids.text(odd),
            "task-•••, task-•••, _task-•••_, fix/task-••• on 2026-12-22"
        );
        assert_eq!(ids.text("3d-abc and 10-12"), "task-••• and 10-12");
        assert_eq!(ids.masked("See yoke-0cajl.1."), "See task-•••.");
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
    fn a_number_is_masked_though_the_name_before_it_is_masked_as_an_id() {
        let read = Ids::new([], ["yoke"]);
        let stale = Ids::new([], ["yoke"]).or_any(true);
        let unread = Ids::new([], []).or_any(true);
        for ids in [&read, &stale, &unread] {
            assert_eq!(ids.text("see acme/yoke-site#4"), "see acme/task-•••#•••");
            assert_eq!(ids.masked("see acme/yoke-site#4"), "see acme/task-•••#•••");
        }
        for ids in [&stale, &unread] {
            assert_eq!(ids.text("my-org/my-repo#4"), "task-•••/task-•••#•••");
            assert_eq!(ids.text("follow-up-issues 4"), "task-••• •••");
            assert_eq!(ids.text("the-old-pull/4"), "task-•••/•••");
        }
    }

    #[test]
    fn an_id_of_a_prefix_that_reads_as_a_pr_or_issue_is_hidden_whole() {
        let read = Ids::new(["pr-482.5"], ["pr", "issue"]);
        assert_eq!(
            read.text("pr-482.5 and issue-731.2"),
            "hidden-1 and task-•••"
        );
        let unread = Ids::new([], []).or_any(true);
        assert_eq!(
            unread.text("pr-482.5, pr-2024-ab1cd and PR-12"),
            "task-•••, task-••• and PR-•••"
        );
        // A number beside another masked one is still found.
        assert_eq!(read.text("PR #12#34"), "PR #•••#•••");
    }

    #[test]
    fn each_number_in_a_chain_of_repos_is_masked() {
        for (text, want) in [
            ("a/b#1/c#2", "a/b#•••/c#•••"),
            ("a/b#1/c#2/d#3, a/b#4#5", "a/b#•••/c#•••/d#•••, a/b#•••#•••"),
            ("PR #1#2#34", "PR #•••#•••#•••"),
            ("PR #8/#9/#10", "PR #•••/#•••/#•••"),
        ] {
            assert_eq!(ids().text(text), want);
            assert_eq!(ids().masked(text), want);
        }
    }

    #[test]
    fn a_number_right_after_a_hidden_id_is_masked() {
        for ids in [Ids::new([], []), Ids::new([], ["yoke"])] {
            assert_eq!(ids.or_any(true).text("pr-ab1cd.12#4"), "task-•••#•••");
        }
        assert_eq!(ids().text("yoke-0cajl.5#4"), "hidden-1#•••");
        assert_eq!(ids().masked("yoke-0cajl.5#4"), "task-•••#•••");
    }

    #[test]
    fn a_number_beside_a_hidden_name_is_masked() {
        for (text, want) in [
            ("\u{E000}n4\u{E001}/app#4", "\u{E000}n4\u{E001}/app#•••"),
            ("acme/\u{E000}n4\u{E001}#4", "acme/\u{E000}n4\u{E001}#•••"),
            (
                "acme/my-\u{E000}n4\u{E001}-app#4",
                "acme/my-\u{E000}n4\u{E001}-app#•••",
            ),
            ("\u{E000}n4\u{E001}#4#5", "\u{E000}n4\u{E001}#•••#•••"),
            (
                "\u{E000}n4\u{E001} #1 priority",
                "\u{E000}n4\u{E001} #1 priority",
            ),
        ] {
            for ids in [ids(), ids().or_any(true)] {
                assert_eq!(ids.text(text), want);
                assert_eq!(ids.masked(text), want);
            }
        }
    }

    #[test]
    fn numbers_joined_or_listed_after_a_hidden_one_are_masked() {
        for (text, want) in [
            // No second `#`.
            ("PR #2264/2265", "PR #•••/•••"),
            ("PRs 12/13", "PRs •••/•••"),
            ("PR #8-9", "PR #•••-•••"),
            // Another joiner before it.
            ("PR #12-#3", "PR #•••-#•••"),
            ("PR #12,#3", "PR #•••,#•••"),
            ("PR #12+#3", "PR #•••+#•••"),
            ("a/b#1:#2", "a/b#•••:#•••"),
            ("(a/b#1)#2", "(a/b#•••)#•••"),
            ("a/b#1/c/#2", "a/b#•••/c/#•••"),
            // A list after a plural.
            ("PRs 8 and 9", "PRs ••• and •••"),
            ("PRs #8, #9", "PRs #•••, #•••"),
            ("issues 1234, 1235, and 1236", "issues •••, •••, and •••"),
        ] {
            assert_eq!(ids().text(text), want);
            assert_eq!(ids().masked(text), want);
        }
    }

    #[test]
    fn a_number_after_a_repo_with_no_owner_or_beside_an_underscore_is_masked() {
        for (text, want) in [
            ("yoke#1979", "yoke#•••"),
            ("yoke#4", "yoke#•••"),
            ("yoke-zo7py-done#4", "task-•••-done#•••"),
            ("a/b#12_x", "a/b#•••_x"),
            ("_PR 12_ and _pull/12_", "_PR •••_ and _pull/•••_"),
        ] {
            assert_eq!(ids().text(text), want);
            assert_eq!(ids().masked(text), want);
        }
    }

    #[test]
    fn ordinary_numbers_near_a_hidden_one_stay() {
        for (text, want) in [
            ("#1 priority", "#1 priority"),
            ("PR #12, #1 priority", "PR #•••, #1 priority"),
            ("PR #12&#39;s tests", "PR #•••&#39;s tests"),
            ("PRs 12 took 3 days", "PRs ••• took 3 days"),
            ("yoke-zo7py/2 of 3", "task-•••/2 of 3"),
            ("C#9 on 2026-12-22, 3/4 done", "C#9 on 2026-12-22, 3/4 done"),
        ] {
            assert_eq!(ids().text(text), want);
        }
    }

    #[test]
    fn a_single_digit_after_a_hash_and_entities_stay() {
        assert_eq!(ids().text("#1 priority, &#39;"), "#1 priority, &#39;");
        let after = "PR #12, #1 priority; yoke-0cajl.5 is #2";
        assert_eq!(ids().text(after), "PR #•••, #1 priority; hidden-1 is #2");
    }
}
