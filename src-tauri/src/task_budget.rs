//! Each task's budget: how many tries and how many dollars it may take before its agent stops,
//! says why it gave up and hands the task back, instead of trying the same thing again.
//!
//! The budget is a script (`task_budget.sh`) that `keep_busy::install` writes to each agent Mac
//! as `~/.yoke/keep-busy/budget.sh`. The ticket for a claimed task names it. The agent runs it
//! before each try, so a budget holds only for an agent that follows its ticket. The dollars are the agent's own
//! use, read from its CLI's transcript on that Mac, at API list prices: a measure of the work, not
//! what a subscription bills. The task keeps its limits and what it used in its own metadata.

/// `budget.sh`, writing to the tracker under the name and in the folder the swarm claims with.
pub fn script() -> String {
    format!(
        "me=${{KITCHEN_AGENT:-agent}}; {}cd \"${{d:-.}}\" || exit 2\n{}",
        crate::preamble::CLAIM_AS,
        include_str!("task_budget.sh")
    )
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use serde_json::Value;

    struct Rig {
        folder: tempfile::TempDir,
        home: tempfile::TempDir,
        path: String,
    }

    /// A throwaway tracker holding tt-1, and a home with the script in it.
    fn rig(metadata: &[&str]) -> Option<Rig> {
        let mut create = vec!["update", "tt-1", "--claim"];
        for m in metadata {
            create.extend(["--set-metadata", m]);
        }
        let (folder, bd) = crate::project_tasks::tests::tracker_with(&[
            &["create", "Water", "--id", "tt-1"],
            &create,
        ])?;
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join("budget.sh"), super::script()).unwrap();
        Some(Rig {
            folder,
            home,
            path: bd.path,
        })
    }

    impl Rig {
        /// Runs the script as nova in Claude Code session `s1`, or Codex session `s1` with `codex`.
        fn run(&self, codex: bool, args: &[&str]) -> (i32, String) {
            let session = if codex {
                "CODEX_THREAD_ID"
            } else {
                "CLAUDE_CODE_SESSION_ID"
            };
            let out = std::process::Command::new("/bin/sh")
                .arg(self.home.path().join("budget.sh"))
                .args(args)
                .current_dir(self.folder.path())
                .env_clear()
                .env("PATH", &self.path)
                .env("HOME", self.home.path())
                .env("KITCHEN_AGENT", "nova")
                .env(session, "s1")
                .output()
                .unwrap();
            let said =
                String::from_utf8(out.stdout).unwrap() + &String::from_utf8(out.stderr).unwrap();
            (out.status.code().unwrap(), said)
        }

        fn bd(&self, args: &[&str]) -> Value {
            let out = std::process::Command::new("bd")
                .args(args)
                .current_dir(self.folder.path())
                .env("PATH", &self.path)
                .output()
                .unwrap();
            serde_json::from_slice(&out.stdout).unwrap()
        }

        fn task(&self) -> Value {
            self.bd(&["show", "tt-1", "--json"])[0].clone()
        }

        fn comments(&self) -> Vec<String> {
            let all = self.bd(&["comments", "tt-1", "--json"]);
            all.as_array()
                .unwrap()
                .iter()
                .map(|c| c["text"].as_str().unwrap().to_string())
                .collect()
        }

        fn transcript(&self, file: &str, lines: &[String]) {
            let f = self.home.path().join(file);
            std::fs::create_dir_all(Path::new(&f).parent().unwrap()).unwrap();
            std::fs::write(f, lines.join("\n") + "\n").unwrap();
        }
    }

    /// One Claude message of `output` tokens and nothing else.
    fn said(id: &str, model: &str, output: u64) -> String {
        format!(
            r#"{{"type":"assistant","requestId":"r","message":{{"id":"{id}","model":"{model}","usage":{{"input_tokens":0,"output_tokens":{output}}}}}}}"#
        )
    }

    const MAIN: &str = ".claude/projects/-p/s1.jsonl";

    #[test]
    fn the_fourth_try_is_refused_and_giving_up_hands_the_task_back_with_the_reason() {
        let Some(t) = rig(&[]) else { return };
        for n in 1..=3 {
            let (code, out) = t.run(false, &["tt-1", "Pour it slower"]);
            assert_eq!(code, 0, "{out}");
            assert!(out.contains(&format!("tt-1: try {n} of 3")), "{out}");
        }
        let (code, out) = t.run(false, &["tt-1", "Pour it again"]);
        assert_eq!(code, 3, "{out}");
        assert!(
            out.contains("The budget for tt-1 is out of tries: 3 of 3 tries"),
            "{out}"
        );
        assert!(out.contains("budget.sh\" tt-1 --gave-up"), "{out}");
        assert_eq!(t.comments().len(), 3, "a refused try leaves no note");

        let (code, out) = t.run(false, &["tt-1", "--gave-up", "The tap is shut."]);
        assert_eq!(code, 0, "{out}");
        assert_eq!(
            t.comments().last().unwrap(),
            "Unblock: Gave up after 3 tries and an unknown amount. The tap is shut."
        );
        let task = t.task();
        assert_eq!(task["labels"], serde_json::json!(["blocked"]));
        assert_eq!(task["status"], "open");
        assert_eq!(task["assignee"].as_str().unwrap_or(""), "");
        // Whoever takes it once the lead has changed the plan starts afresh.
        let (code, out) = t.run(false, &["tt-1", "Open the tap"]);
        assert!(code == 0 && out.contains("try 1 of 3"), "{out}");
    }

    #[test]
    fn money_spent_on_the_task_runs_the_budget_out_before_the_tries_do() {
        let Some(t) = rig(&["budget_usd=2"]) else {
            return;
        };
        // $20 before the task began, which isn't the task's.
        let before = said("m1", "claude-opus-5-6", 1_000_000);
        t.transcript(MAIN, std::slice::from_ref(&before));
        let (code, out) = t.run(false, &["tt-1", "First"]);
        assert_eq!(code, 0, "{out}");
        assert!(out.contains("try 1 of 3, about $0.00 of $2"), "{out}");
        // A streamed message counts once, by its last line; a subagent's counts too.
        t.transcript(
            MAIN,
            &[
                before.clone(),
                said("m2", "claude-opus-5-6", 20_000),
                said("m2", "claude-opus-5-6", 50_000),
            ],
        );
        t.transcript(
            ".claude/projects/-p/s1/subagents/a.jsonl",
            &[said("m3", "claude-sonnet-5-6", 50_000)],
        );
        let (code, out) = t.run(false, &["tt-1", "--check"]);
        assert_eq!(code, 0, "{out}");
        assert!(
            out.contains("tt-1: 1 of 3 tries, about $1.50 of $2 at API list prices."),
            "{out}"
        );
        t.transcript(
            MAIN,
            &[
                before,
                said("m2", "claude-opus-5-6", 50_000),
                said("m4", "claude-opus-5-6", 25_000),
            ],
        );
        for args in [["tt-1", "--check"], ["tt-1", "Second"]] {
            let (code, out) = t.run(false, &args);
            assert_eq!(code, 3, "{out}");
            assert!(
                out.contains("is out of money: 1 of 3 tries, about $2.00 of $2"),
                "{out}"
            );
        }
    }

    #[test]
    fn a_codex_agents_use_counts_and_a_repeated_count_doesnt() {
        let Some(t) = rig(&[]) else { return };
        let file = ".codex/sessions/2026/12/25/rollout-2026-12-25T00-00-00-s1.jsonl";
        let model = r#"{"type":"turn_context","payload":{"model":"gpt-6.3-astra"}}"#.to_string();
        let count = |total: u64| {
            format!(
                r#"{{"type":"event_msg","payload":{{"type":"token_count","info":{{"total_token_usage":{{"total_tokens":{total}}},"last_token_usage":{{"input_tokens":1000000,"cached_input_tokens":500000,"output_tokens":100000}}}}}}}}"#
            )
        };
        t.transcript(file, &[model.clone(), count(1)]);
        assert_eq!(t.run(true, &["tt-1", "First"]).0, 0);
        t.transcript(file, &[model, count(1), count(2), count(2)]);
        // Half a million fresh ($4), half a million cached ($0.20) and 100,000 out ($4).
        let (_, out) = t.run(true, &["tt-1", "--check"]);
        assert!(out.contains("about $8.20 of $25"), "{out}");
    }

    #[test]
    fn use_with_no_known_price_is_said_and_never_shown_as_nothing() {
        let Some(t) = rig(&[]) else { return };
        let (_, out) = t.run(false, &["tt-1", "First"]);
        assert!(out.contains("an unknown amount of $25"), "{out}");
        assert!(
            out.contains("This agent's cost can't be read here, so only its tries count."),
            "{out}"
        );
        t.transcript(MAIN, &[said("m1", "claude-next-9", 5)]);
        let (_, out) = t.run(false, &["tt-1", "Second"]);
        assert!(
            out.contains("try 2 of 3, an unknown amount of $25")
                && out.contains("model calls in this session with no known price here (1)"),
            "{out}"
        );
    }

    #[test]
    fn a_task_it_cant_read_counts_nothing_and_isnt_called_out_of_budget() {
        let Some(t) = rig(&[]) else { return };
        let (code, out) = t.run(false, &["tt-9", "First"]);
        assert_eq!(code, 2, "{out}");
        assert!(out.contains("Couldn't read the budget of tt-9"), "{out}");
        // Giving up needs the reason: without it the task stays as it was.
        let (code, _) = t.run(false, &["tt-1", "--gave-up"]);
        assert_eq!(code, 2);
        assert_eq!(t.task()["status"], "in_progress");
    }
}
