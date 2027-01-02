use super::*;
use crate::bridge::tests::Rig;
use serde_json::json;
use std::cell::{Cell, RefCell};

/// 2026-12-23 12:00:00 UTC, when most commits here are written.
const NOON: u64 = 1_798_027_200;
const FINCH: &str = "32a75959-adc3-4268-a202-7f4c0134ad46";
const OTTER: &str = "7b1c0d52-1f0e-4c1b-9b0a-5d2f6a8e9c11";
const CODEX: &str = "0198a2c4-5b1e-7d02-9c3f-6a7be1d2f340";

fn iso(ms: u64) -> String {
    let stamp = crate::said::stamp(ms);
    let (date, clock) = stamp.trim_end_matches(" UTC").split_once(' ').unwrap();
    let seconds = ms / 1000 % 60;
    format!("{date}T{clock}:{seconds:02}.{:03}Z", ms % 1000)
}

fn sha(n: u64) -> String {
    format!("{n:040x}")
}

fn commit(n: u64, at: u64, subject: &str, links: &[&str]) -> Commit {
    Commit {
        sha: sha(n),
        at: Some(at),
        subject: subject.into(),
        links: links.iter().map(|l| l.to_string()).collect(),
    }
}

fn pr(number: u64, commits: Vec<Commit>) -> PullCommits {
    PullCommits { number, commits }
}

/// A call to a tool by an agent of Claude Code, `ms` after noon.
fn used(ms: u64, id: &str, input: Value) -> String {
    json!({ "type": "assistant", "timestamp": iso(NOON * 1000 + ms), "message": { "role": "assistant",
        "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": input }] } })
    .to_string()
}

fn result(ms: u64, id: &str, said: &str) -> String {
    json!({ "type": "user", "timestamp": iso(NOON * 1000 + ms), "message": { "role": "user",
        "content": [{ "type": "tool_result", "tool_use_id": id, "content": said }] } })
    .to_string()
}

/// A command that ran from one second before noon to one second after.
fn ran(command: &str) -> Vec<String> {
    vec![
        used(0, "a", json!({ "command": command })),
        result(2000, "a", "done"),
    ]
}

fn bridge(link: &str) -> String {
    json!({ "type": "system", "subtype": "bridge_status", "content": "on",
        "url": format!("https://claude.ai/code/{link}") })
    .to_string()
}

type Meanwhile = Box<dyn Fn(&Mac)>;

/// A Mac with made-up conversations, one project, and GitHub's answer for it.
struct Mac {
    dir: tempfile::TempDir,
    project: Project,
    pulls: RefCell<Vec<PullCommits>>,
    all: Cell<bool>,
    agents: RefCell<Result<Vec<(&'static str, &'static str)>, String>>,
    asked: RefCell<Vec<(u64, Option<u64>)>>,
    on: AtomicBool,
    now: Cell<u64>,
    before: RefCell<Before>,
    /// The other Macs with agents of the project, each with its conversations in a folder of its
    /// name, and whether they are ticked.
    macs: RefCell<Vec<&'static str>>,
    ticked: AtomicBool,
    /// What happens while another Mac looks, before its answer.
    meanwhile: RefCell<Meanwhile>,
    /// Those that don't answer, and those whose connection is lost before the end.
    asleep: RefCell<Vec<&'static str>>,
    lost: Cell<bool>,
}

impl Mac {
    fn new(pulls: Vec<PullCommits>) -> Mac {
        let dir = tempfile::tempdir().unwrap();
        let project = Rig::new().project(LOCAL, "k", "/w/notes");
        Mac {
            dir,
            project,
            pulls: RefCell::new(pulls),
            all: Cell::new(true),
            agents: RefCell::new(Ok(vec![
                (FINCH, "finch"),
                (OTTER, "otter"),
                (CODEX, "wren"),
            ])),
            asked: RefCell::default(),
            on: AtomicBool::new(true),
            now: Cell::new(NOON + 600),
            before: RefCell::default(),
            macs: RefCell::default(),
            ticked: AtomicBool::new(true),
            meanwhile: RefCell::new(Box::new(|_| {})),
            asleep: RefCell::default(),
            lost: Cell::new(false),
        }
    }

    /// Looks on another Mac as the app does: the commits go there and one answer comes back, each
    /// as text.
    fn there(
        &self,
        mac: &str,
        asks: &[Ask],
        go: &(dyn Fn() -> bool + Sync),
    ) -> Result<Option<Found>, String> {
        let sent = serde_json::to_string(asks).unwrap();
        let asked: Vec<Ask> = serde_json::from_str(&sent).unwrap();
        let homes = [
            (Kind::Claude, format!("{mac}/claude")),
            (Kind::Claude, format!("{mac}/other")),
            (Kind::Codex, format!("{mac}/codex")),
        ];
        let homes = homes.map(|(k, d)| (k, self.dir.path().join(d)));
        let found = find(&homes, &asked, &Agents::new(), &|| true).unwrap();
        (self.meanwhile.borrow())(self);
        if !go() {
            return Ok(None);
        }
        let mut said = format!("\n\n{}\n", serde_json::to_string(&found).unwrap());
        if self.lost.get() {
            said.truncate(said.len() - 9);
        }
        (elsewhere::answer(&said, asks).map(Some)).ok_or_else(|| "cut off".to_string())
    }

    fn claude(&self, home: &str, session: &str) -> PathBuf {
        let at = format!("{home}/projects/-w-notes/{session}.jsonl");
        self.dir.path().join(at)
    }

    fn codex(&self) -> PathBuf {
        let at = format!("codex/sessions/2026/12/23/rollout-2026-12-23T12-00-00-{CODEX}.jsonl");
        self.dir.path().join(at)
    }

    fn says(&self, session: &str, lines: &[String]) {
        write(&self.claude("claude", session), lines);
    }

    fn data(&self) -> PathBuf {
        self.dir.path().join("data")
    }

    fn look(&self) -> Did {
        let (on, ticked) = (&self.on, &self.ticked);
        let homes = [
            (Kind::Claude, "claude"),
            (Kind::Claude, "other"),
            (Kind::Codex, "codex"),
        ];
        let w = World {
            data: &self.data(),
            homes: homes.map(|(k, d)| (k, self.dir.path().join(d))).into(),
            pulls: &|_, merged, updated| {
                self.asked.borrow_mut().push((merged, updated));
                Ok((self.pulls.borrow().clone(), self.all.get()))
            },
            agents: &|_, mac| match &*self.agents.borrow() {
                _ if mac.is_some_and(|m| self.asleep.borrow().contains(&m)) => {
                    Err(NoAgents::Unread(format!("{} is asleep", mac.unwrap())))
                }
                Ok(all) => Ok(all
                    .iter()
                    .map(|(s, n)| (s.to_string(), n.to_string()))
                    .collect()),
                Err(why) => Err(NoAgents::Unread(why.clone())),
            },
            go: &|| on.load(Ordering::Relaxed),
            macs: &|_| self.macs.borrow().iter().map(|m| m.to_string()).collect(),
            others: &|| ticked.load(Ordering::Relaxed),
            there: &|mac, asks, go| self.there(mac, asks, go),
            has: &|_| true,
            now: self.now.get(),
        };
        let did = look(
            std::slice::from_ref(&self.project),
            &w,
            &mut self.before.borrow_mut(),
        );
        self.now.set(self.now.get() + EVERY);
        did
    }

    fn lines(&self) -> Vec<Line> {
        lines(&self.data(), &self.project.id).unwrap()
    }

    /// The line of commit `n`: its sessions' agents (or ids, without one) and how each was found.
    fn found(&self, n: u64) -> Vec<(String, How)> {
        let lines = self.lines();
        let of: Vec<&Line> = lines.iter().filter(|l| l.commit == sha(n)).collect();
        assert_eq!(of.len(), 1, "one line for commit {n}");
        (of[0].sessions.iter())
            .map(|s| (s.agent.clone().unwrap_or(s.session.clone()), s.how))
            .collect()
    }
}

fn write(path: &Path, lines: &[String]) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, lines.join("\n") + "\n").unwrap();
}

fn one(agent: &str, how: How) -> Vec<(String, How)> {
    vec![(agent.into(), how)]
}

/// A Mac with one unlinked commit called "Keep the tab", and finch's conversation.
fn unlinked(said: &[String]) -> Mac {
    let mac = Mac::new(vec![pr(5, vec![commit(1, NOON + 1, "Keep the tab", &[])])]);
    mac.says(FINCH, said);
    mac
}

#[test]
fn each_row_of_what_a_commit_is_shown_as() {
    let session = |id: &str, how| Session {
        cli: Cli::Claude,
        session: id.into(),
        agent: None,
        how,
    };
    let line = |mac: Option<&str>, missing: &[&str], sessions: Vec<Session>| Line {
        v: 1,
        commit: sha(1),
        pr: 5,
        at: NOON,
        mac: mac.map(String::from),
        missing: missing.iter().map(|m| m.to_string()).collect(),
        found: vec![],
        from: None,
        sessions,
    };
    let mini = vec!["mini".to_string()];
    let (link, time) = (session("a", How::Link), session("b", How::Time));
    let say = |lines: &[&Line], others: &[String]| {
        let (found, known) = shown(lines, others);
        let ids: Vec<String> = found.into_iter().map(|s| s.session).collect();
        (ids.join(" "), known)
    };
    let is = |ids: &str, known| (ids.to_string(), known);
    // It has a session and no link is missing: by its link, whichever Macs were looked on.
    let linked = line(None, &[], vec![link.clone()]);
    assert_eq!(say(&[&linked], &mini), is("a", Known::Yes));
    // By time, only once every Mac was.
    let timed = line(None, &[], vec![time.clone()]);
    assert_eq!(say(&[&timed], &[]), is("b", Known::Yes));
    assert_eq!(say(&[&timed], &mini), is("b", Known::NotChecked));
    let nothing = line(Some("mini"), &[], vec![]);
    assert_eq!(say(&[&timed, &nothing], &mini), is("b", Known::Yes));
    // A Mac has no line for it, the host's or another.
    assert_eq!(say(&[], &[]), is("", Known::NotChecked));
    assert_eq!(say(&[&nothing], &mini), is("", Known::NotChecked));
    let half = line(None, &["x"], vec![link.clone()]);
    assert_eq!(say(&[&half], &mini), is("a", Known::NotChecked));
    // Every Mac has one, and it still isn't whole.
    assert_eq!(say(&[&line(None, &[], vec![])], &[]), is("", Known::No));
    assert_eq!(say(&[&half], &[]), is("a", Known::No));
    // A link missing on one Mac and found on the other isn't missing.
    let there = line(Some("mini"), &[], vec![session("c", How::Link)]);
    assert_eq!(say(&[&half, &there], &mini), is("a c", Known::Yes));
    // Matched by time on two Macs: neither.
    let also = line(Some("mini"), &[], vec![session("d", How::Time)]);
    assert_eq!(say(&[&timed, &also], &mini), is("", Known::No));
}

#[test]
fn a_link_leads_to_the_session_that_recorded_it_and_the_other_stays_missing() {
    let mac = Mac::new(vec![pr(
        5,
        vec![
            commit(1, NOON, "Keep the tab", &["session_01A", "session_01B"]),
            commit(2, NOON, "Again", &["session_01A", "session_01C"]),
        ],
    )]);
    mac.says(FINCH, &[bridge("session_01A"), bridge("session_01C")]);
    assert_eq!(mac.look().lines, 2);
    let lines = mac.lines();
    assert_eq!(lines[0].missing, ["session_01B"]);
    assert_eq!(lines[0].found, ["session_01A"]);
    assert_eq!(mac.found(1), one("finch", How::Link));
    // Two links to one session name it once.
    assert_eq!(lines[1].missing, [""; 0]);
    assert_eq!(mac.found(2), one("finch", How::Link));
}

#[test]
fn a_quoted_link_and_one_recorded_in_two_sessions_lead_nowhere() {
    let mac = Mac::new(vec![pr(
        5,
        vec![
            commit(1, NOON, "Keep the tab", &["session_01A"]),
            commit(2, NOON, "Again", &["session_01B"]),
        ],
    )]);
    let quoted = bridge("session_01A");
    mac.says(
        FINCH,
        &[
            used(0, "a", json!({ "command": format!("echo '{quoted}'") })),
            result(5, "a", &quoted),
            bridge("session_01B"),
        ],
    );
    mac.says(OTTER, &[bridge("session_01B")]);
    mac.look();
    assert_eq!(mac.found(1), []);
    assert_eq!(mac.found(2), []);
}

#[test]
fn a_commit_without_a_link_is_found_by_its_time_and_subject() {
    let heredoc = "git add -A\ngit commit -q -F - <<'E'\nKeep the tab\n\nWhy\nE";
    for command in [
        "git commit -m 'Keep the tab'",
        "cd /w && git -C notes commit -qam \"Keep the tab\" && git push",
        "git commit -m \"Keep the tab\n\nWhy\"",
        "git commit -m $'Keep the tab\\n\\nWhy'",
        heredoc,
    ] {
        let mac = unlinked(&ran(command));
        mac.look();
        assert_eq!(mac.found(1), one("finch", How::Time), "{command}");
    }
    for command in [
        // Part of another subject.
        "git commit -m 'Keep the tab open'",
        "git commit -m 'Now Keep the tab'",
        "git commit -m 'Something else'",
        // Not a commit.
        "echo 'Keep the tab'",
        "git merge-base HEAD main; echo 'Keep the tab'",
    ] {
        let mac = unlinked(&ran(command));
        mac.look();
        assert_eq!(mac.found(1), [], "{command}");
    }
    // Another time.
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.pulls.borrow_mut()[0].commits[0].at = Some(NOON + 9);
    mac.look();
    assert_eq!(mac.found(1), []);
}

#[test]
fn a_subject_with_quotes_or_of_one_word_is_found() {
    for (subject, command) in [
        (
            "Say \"hi\" to $HOME",
            r#"git commit -m "Say \"hi\" to \$HOME""#,
        ),
        ("Don't wait", r"git commit -m 'Don'\''t wait'"),
        ("wip", "git commit -am wip && git push"),
    ] {
        let mac = unlinked(&ran(command));
        mac.pulls.borrow_mut()[0].commits[0].subject = subject.into();
        mac.look();
        assert_eq!(mac.found(1), one("finch", How::Time), "{command}");
    }
    let mac = unlinked(&ran("git commit -m 'more wip here'"));
    mac.pulls.borrow_mut()[0].commits[0].subject = "wip".into();
    mac.look();
    assert_eq!(mac.found(1), []);
}

#[test]
fn a_message_file_written_earlier_names_the_commit() {
    let file = json!({ "file_path": "/tmp/m", "content": "Keep the tab\n\nWhy" });
    let commits = |ms| {
        [
            used(ms, "b", json!({ "command": "git commit -F /tmp/m" })),
            result(ms + 2000, "b", "done"),
        ]
    };
    let mut said = vec![used(0, "a", file), result(1, "a", "ok")];
    said.extend(commits(10));
    let mac = unlinked(&said);
    mac.look();
    assert_eq!(mac.found(1), one("finch", How::Time));
    // One it only read doesn't.
    let mut said = vec![
        used(0, "a", json!({ "command": "cat /tmp/m" })),
        result(1, "a", "Keep the tab"),
    ];
    said.extend(commits(10));
    let mac = unlinked(&said);
    mac.look();
    assert_eq!(mac.found(1), []);
}

#[test]
fn a_subject_written_long_before_is_another_commits() {
    let hour = 60 * 60 * 1000;
    let said = |late| {
        vec![
            used(
                0,
                "a",
                json!({ "file_path": "/tmp/m", "content": "Merge main" }),
            ),
            result(1, "a", "ok"),
            used(late, "b", json!({ "command": "git commit -F /tmp/other" })),
            result(late + 2000, "b", "done"),
        ]
    };
    for (late, found) in [(hour, one("finch", How::Time)), (hour + 1000, vec![])] {
        let mac = unlinked(&said(late));
        let at = NOON + late / 1000;
        *mac.pulls.borrow_mut() = vec![pr(5, vec![commit(1, at, "Merge main", &[])])];
        mac.look();
        assert_eq!(mac.found(1), found);
    }
}

#[test]
fn a_merge_that_names_its_commit_counts_as_committing() {
    let mac = unlinked(&ran("git merge -q --no-edit -m 'Keep the tab' origin/main"));
    mac.look();
    assert_eq!(mac.found(1), one("finch", How::Time));
}

#[test]
fn a_command_that_commits_and_is_still_running_counts_for_an_hour() {
    let start = used(
        0,
        "a",
        json!({ "command": "git commit -m 'Keep the tab' && sleep 900" }),
    );
    for said in [
        vec![start.clone()],
        vec![
            start.clone(),
            result(5, "a", "Command running in background with ID: b1."),
        ],
    ] {
        let mac = unlinked(&said);
        mac.pulls.borrow_mut()[0].commits[0].at = Some(NOON + 300);
        mac.look();
        assert_eq!(mac.found(1), one("finch", How::Time));
        // Past that its conversation has died, so another's commit isn't its.
        let mac = unlinked(&said);
        mac.pulls.borrow_mut()[0].commits[0].at = Some(NOON + 3601);
        mac.look();
        assert_eq!(mac.found(1), []);
    }
}

#[test]
fn two_sessions_committing_the_same_subject_at_once_are_no_match() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.says(OTTER, &ran("git commit -m 'Keep the tab'"));
    mac.look();
    assert_eq!(mac.found(1), []);
}

#[test]
fn one_session_in_two_files_is_one_and_the_newest_is_read() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    let older = mac.claude("other", FINCH);
    write(&older, &[bridge("session_01A")]);
    let before = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
    let touched = std::fs::File::options().append(true).open(&older).unwrap();
    touched.set_modified(before).unwrap();
    let did = mac.look();
    assert_eq!(did.conversations, 1);
    assert_eq!(mac.found(1), one("finch", How::Time));
    // The same copied whole.
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    write(
        &mac.claude("other", FINCH),
        &ran("git commit -m 'Keep the tab'"),
    );
    mac.look();
    assert_eq!(mac.found(1), one("finch", How::Time));
}

fn codex_line(ms: u64, kind: &str, payload: Value) -> String {
    json!({ "timestamp": iso(NOON * 1000 + ms), "type": kind, "payload": payload }).to_string()
}

#[test]
fn one_pull_request_with_a_linked_claude_commit_and_an_unlinked_codex_one() {
    let mac = Mac::new(vec![pr(
        5,
        vec![
            commit(1, NOON, "Keep the tab", &["session_01A"]),
            commit(2, NOON + 20, "Close \"the\" tab", &[]),
            commit(3, NOON + 100, "Patch it", &[]),
        ],
    )]);
    mac.says(FINCH, &[bridge("session_01A")]);
    let call = |ms, id: &str, input: &str| {
        let p =
            json!({ "type": "custom_tool_call", "name": "exec", "call_id": id, "input": input });
        codex_line(ms, "response_item", p)
    };
    let output = |ms, id: &str, text: &str| {
        let p = json!({ "type": "custom_tool_call_output", "call_id": id, "output": [{ "type": "input_text", "text": text }] });
        codex_line(ms, "response_item", p)
    };
    let meta =
        |source: Value| codex_line(0, "session_meta", json!({ "id": CODEX, "source": source }));
    let said = vec![
        meta(json!("exec")),
        call(
            10_000,
            "a",
            r#"text(await tools.exec_command({cmd:"git add -A\ngit commit -m \"Close \\\"the\\\" tab\"",yield_time_ms:1000}));"#,
        ),
        // Its tool answered while the command went on.
        output(11_000, "a", "Script completed\nOutput:\n{\"session_id\": 4021, \"output\": \"\"}"),
        call(
            50_000,
            "b",
            "text(await tools.apply_patch(\"*** Begin Patch\\n*** Add File: m\\n+Patch it\\n*** End Patch\"));",
        ),
        output(51_000, "b", "Script completed"),
        call(99_000, "c", r#"text(await tools.exec_command({cmd:"git commit -F m"}));"#),
        output(101_000, "c", "Script completed"),
    ];
    write(&mac.codex(), &said);
    mac.look();
    assert_eq!(mac.found(1), one("finch", How::Link));
    assert_eq!(mac.found(2), one("wren", How::Time));
    assert_eq!(mac.found(3), one("wren", How::Time));
    assert_eq!(mac.lines()[1].sessions[0].cli, Cli::Codex);
    // A subagent's copy of the same history isn't a second match, nor one of its own.
    let mut copy = said;
    copy[0] = meta(json!({ "subagent": { "other": "guardian" } }));
    let other = mac
        .codex()
        .with_file_name(format!("rollout-x-{OTTER}.jsonl"));
    write(&other, &copy);
    std::fs::remove_dir_all(mac.data()).unwrap();
    mac.look();
    assert_eq!(mac.found(2), one("wren", How::Time));
}

#[test]
fn a_line_is_written_once_and_outlives_its_agent_and_conversation() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    assert_eq!(mac.look().lines, 1);
    let kept = mac.lines();
    // The agent retires before anyone opens the Ship board, and its conversation goes.
    *mac.agents.borrow_mut() = Ok(vec![]);
    std::fs::remove_file(mac.claude("claude", FINCH)).unwrap();
    let did = mac.look();
    // Nothing is due, so no conversation is read.
    assert_eq!((did.lines, did.conversations), (0, 0));
    assert_eq!(mac.lines(), kept);
    assert_eq!(mac.found(1), one("finch", How::Time));
}

#[test]
fn a_commit_that_reaches_github_after_its_conversation_was_read_is_found() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    let late = mac
        .pulls
        .replace(vec![pr(5, vec![commit(9, NOON, "Other", &[])])]);
    mac.look();
    assert_eq!(mac.lines().len(), 1);
    *mac.pulls.borrow_mut() = late;
    mac.look();
    assert_eq!(mac.found(1), one("finch", How::Time));
    // The first look asks for everything, a later one for what changed since the last whole one.
    let first = NOON + 600;
    let month = 30 * 24 * 60 * 60;
    assert_eq!(
        *mac.asked.borrow(),
        [
            (first - month, None),
            (first + 3600 - month, Some(first - 600))
        ]
    );
}

#[test]
fn a_look_that_missed_some_pull_requests_is_followed_by_one_that_asks_from_the_same_time() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.look();
    mac.all.set(false);
    mac.look();
    mac.look();
    let asked: Vec<_> = mac.asked.borrow().iter().map(|a| a.1).collect();
    assert_eq!(asked, [None, Some(NOON), Some(NOON)]);
}

#[test]
fn turning_it_on_with_an_older_pull_request_open_checks_its_commits() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    let old = commit(2, NOON - 40 * 24 * 60 * 60, "Long ago", &[]);
    mac.pulls.borrow_mut().push(pr(2, vec![old]));
    assert_eq!(mac.look().lines, 2);
    assert_eq!(mac.found(2), []);
    assert_eq!(mac.found(1), one("finch", How::Time));
}

#[test]
fn a_rebased_commit_keeps_what_the_one_it_replaced_had() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.look();
    // Its agent has gone, its conversation hasn't: the name is kept.
    *mac.agents.borrow_mut() = Ok(vec![]);
    let to =
        |n| *mac.pulls.borrow_mut() = vec![pr(5, vec![commit(n, NOON + 1, "Keep the tab", &[])])];
    to(2);
    mac.look();
    assert_eq!(mac.found(2), one("finch", How::Time));
    // Rebased again once that is gone too: from the last one's line, not the first's as well.
    std::fs::remove_file(mac.claude("claude", FINCH)).unwrap();
    to(3);
    mac.look();
    assert_eq!(mac.found(3), one("finch", How::Time));
    let from: Vec<_> = mac.lines().into_iter().map(|l| l.from).collect();
    assert_eq!(from, [None, Some(sha(1)), Some(sha(2))]);
}

#[test]
fn a_rebased_commit_whose_links_lost_a_conversation_still_has_both() {
    let links = ["session_01A", "session_01B", "session_01Gone"];
    let mac = Mac::new(vec![pr(5, vec![commit(1, NOON, "Keep the tab", &links)])]);
    mac.says(FINCH, &[bridge("session_01A")]);
    mac.says(OTTER, &[bridge("session_01B")]);
    mac.look();
    std::fs::remove_file(mac.claude("claude", OTTER)).unwrap();
    // Amended with a link more, which nothing here recorded.
    let links = [
        "session_01A",
        "session_01B",
        "session_01Gone",
        "session_01New",
    ];
    *mac.pulls.borrow_mut() = vec![pr(5, vec![commit(2, NOON, "Keep the tab", &links)])];
    mac.look();
    let both = [
        ("finch".to_string(), How::Link),
        ("otter".to_string(), How::Link),
    ];
    assert_eq!(mac.found(2), both);
    let line = &mac.lines()[1];
    assert_eq!(line.missing, ["session_01Gone", "session_01New"]);
    assert_eq!(line.found, ["session_01A", "session_01B"]);
}

#[test]
fn two_commits_of_one_second_take_nothing_when_they_are_replaced() {
    let two = |a, b| {
        vec![pr(
            5,
            vec![
                commit(a, NOON, "One", &["session_01A"]),
                commit(b, NOON, "Two", &["session_01B"]),
            ],
        )]
    };
    let mac = Mac::new(two(1, 2));
    mac.says(FINCH, &[bridge("session_01A"), bridge("session_01B")]);
    mac.look();
    assert_eq!(mac.found(1), one("finch", How::Link));
    std::fs::remove_file(mac.claude("claude", FINCH)).unwrap();
    // One of them replaced: only one has gone, so it is that one.
    *mac.pulls.borrow_mut() = two(1, 4);
    mac.look();
    assert_eq!(mac.found(4), one("finch", How::Link));
    // Both at once: which was which can't be told.
    *mac.pulls.borrow_mut() = two(5, 6);
    mac.look();
    assert_eq!(mac.found(5), []);
    assert_eq!(mac.found(6), []);
    // One new, with both the old ones gone.
    *mac.pulls.borrow_mut() = vec![pr(5, vec![commit(7, NOON, "One", &["session_01A"])])];
    mac.look();
    assert_eq!(mac.found(7), []);
}

#[test]
fn a_commit_split_in_two_of_the_same_second_gives_neither_what_it_had() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.look();
    std::fs::remove_file(mac.claude("claude", FINCH)).unwrap();
    let half = |n, subject| commit(n, NOON + 1, subject, &[]);
    *mac.pulls.borrow_mut() = vec![pr(5, vec![half(2, "Keep it"), half(3, "Show it")])];
    mac.look();
    assert_eq!(mac.found(2), []);
    assert_eq!(mac.found(3), []);
}

#[test]
fn nothing_is_written_until_the_agents_are_read() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    let agents = mac.agents.replace(Err("kitchen didn't answer".into()));
    let did = mac.look();
    assert_eq!(did.problems, ["kitchen didn't answer"]);
    assert!(mac.lines().is_empty());
    *mac.agents.borrow_mut() = agents;
    mac.look();
    assert_eq!(mac.found(1), one("finch", How::Time));
}

#[cfg(unix)]
#[test]
fn a_conversation_that_cant_be_read_holds_the_lines_back_once() {
    use std::os::unix::fs::PermissionsExt;
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    let locked = mac.claude("claude", OTTER);
    write(&locked, &ran("true"));
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    let did = mac.look();
    assert_eq!(
        did.problems,
        ["1 of this Mac's conversations couldn't be read"]
    );
    assert!(mac.lines().is_empty());
    assert_eq!(mac.look().lines, 1);
    assert_eq!(mac.found(1), one("finch", How::Time));
}

#[test]
fn a_look_that_is_stopped_or_turned_off_writes_nothing() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.on.store(false, Ordering::Relaxed);
    assert_eq!(mac.look(), Did::default());
    assert!(mac.asked.borrow().is_empty());
    // Turned off while it reads: what was deleted doesn't come back.
    let asked = std::sync::atomic::AtomicUsize::new(0);
    for turns in 1..12 {
        asked.store(0, Ordering::Relaxed);
        let (data, homes) = (
            mac.data(),
            vec![(Kind::Claude, mac.dir.path().join("claude"))],
        );
        let w = World {
            data: &data,
            homes,
            pulls: &|_, _, _| Ok((mac.pulls.borrow().clone(), true)),
            agents: &|_, _| Ok(Agents::new()),
            go: &|| asked.fetch_add(1, Ordering::Relaxed) < turns,
            macs: &|_| vec![],
            others: &|| true,
            there: &|_, _, _| unreachable!(),
            has: &|_| true,
            now: NOON,
        };
        let did = look(
            std::slice::from_ref(&mac.project),
            &w,
            &mut Before::default(),
        );
        if asked.load(Ordering::Relaxed) <= turns {
            // It was never refused.
            assert_eq!(did.lines, 1);
            assert!(
                turns > 3,
                "asked at the start, in the search and before the write"
            );
            return;
        }
        assert!(!data.join(DIR).exists(), "after {turns}");
    }
    panic!("it always asked again");
}

#[test]
fn nothing_is_looked_for_while_the_accounts_cant_be_read() {
    let dir = tempfile::tempdir().unwrap();
    let store = crate::store::Store::new(dir.path().to_path_buf());
    std::fs::create_dir(dir.path().join("accounts.json")).unwrap();
    let homes = crate::every_agent_sessions_home(&store);
    assert!(homes.is_err());
    let bridge = KitchenBridge::open(store);
    let did = look_now(
        &bridge,
        homes,
        &|| true,
        &|| true,
        NOON,
        &mut Before::default(),
    );
    assert_eq!(did.problems.len(), 1);
    assert!(did.problems[0].starts_with("the accounts couldn't be read"));
}

#[test]
fn one_word_counts_as_a_message_after_any_flags_that_end_in_m() {
    for flags in ["-m", "-am", "-qm", "-qam", "-sm", "--message", "--message="] {
        assert!(
            search::names(&format!("git commit {flags} wip"), "wip"),
            "{flags}"
        );
    }
    for command in [
        "git commit -qm 'fix wip'",
        "git switch team-m wip",
        "git add -p wip",
    ] {
        assert!(!search::names(command, "wip"), "{command}");
    }
}

#[test]
fn a_look_told_to_stop_once_stays_stopped() {
    let mut said = vec![String::from("{}"); 9000];
    said.extend(ran("git commit -m 'Keep the tab'"));
    let mac = unlinked(&said);
    let homes = vec![(Kind::Claude, mac.dir.path().join("claude"))];
    let (data, asked) = (mac.data(), AtomicU64::new(0));
    let look = |refused| {
        asked.store(0, Ordering::Relaxed);
        let w = World {
            data: &data,
            homes: homes.clone(),
            pulls: &|_, _, _| Ok((mac.pulls.borrow().clone(), true)),
            agents: &|_, _| Ok(Agents::new()),
            go: &|| asked.fetch_add(1, Ordering::Relaxed) != refused,
            macs: &|_| vec![],
            others: &|| true,
            there: &|_, _, _| unreachable!(),
            has: &|_| true,
            now: NOON,
        };
        look(
            std::slice::from_ref(&mac.project),
            &w,
            &mut Before::default(),
        )
        .lines
    };
    // Each time it asks in a whole look: at the start, before the file, twice inside it, after it
    // and before it writes.
    for refused in 0..6 {
        assert_eq!(look(refused), 0, "refused at {refused}");
        assert!(!data.join(DIR).exists());
    }
    assert_eq!(look(u64::MAX), 1);
    assert_eq!(asked.load(Ordering::Relaxed), 6);
}

#[test]
fn a_stop_resumed_while_github_answers_still_ends_the_look() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    let state = tempfile::tempdir().unwrap();
    let stop = std::sync::Arc::new(crate::stop::Stop::load(state.path()));
    let look = |stopped: bool| {
        let go = going(&stop, || true);
        let w = World {
            data: &mac.data(),
            homes: vec![(Kind::Claude, mac.dir.path().join("claude"))],
            pulls: &|_, _, _| {
                if stopped {
                    stop.stop("test");
                    stop.resume(&[]).unwrap();
                }
                Ok((mac.pulls.borrow().clone(), true))
            },
            agents: &|_, _| Ok(Agents::new()),
            go: &go,
            macs: &|_| vec![],
            others: &|| true,
            there: &|_, _, _| unreachable!(),
            has: &|_| true,
            now: NOON,
        };
        let project = std::slice::from_ref(&mac.project);
        look(project, &w, &mut Before::default()).lines
    };
    assert_eq!(look(true), 0);
    assert!(!mac.data().join(DIR).exists());
    assert!(!stop.is_stopped());
    assert_eq!(look(false), 1, "the next look goes");
}

#[test]
fn turning_it_off_and_on_again_is_told_apart_from_leaving_it_on() {
    let data = tempfile::tempdir().unwrap();
    let before = forgotten();
    forget(data.path()).unwrap();
    assert!(forgotten() > before);
}

#[test]
fn a_project_removed_during_the_look_leaves_no_file() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    let data = mac.data();
    let w = World {
        data: &data,
        homes: vec![],
        pulls: &|_, _, _| Ok((mac.pulls.borrow().clone(), true)),
        agents: &|_, _| Ok(Agents::new()),
        go: &|| true,
        macs: &|_| vec![],
        others: &|| true,
        there: &|_, _, _| unreachable!(),
        has: &|_| false,
        now: NOON,
    };
    look(
        std::slice::from_ref(&mac.project),
        &w,
        &mut Before::default(),
    );
    assert!(!file(&data, &mac.project.id).exists());
    // And one removed later takes its own with it.
    mac.look();
    assert!(file(&data, &mac.project.id).exists());
    forget_project(&data, "another").unwrap();
    assert_eq!(mac.lines().len(), 1);
    forget_project(&data, &mac.project.id).unwrap();
    assert!(!file(&data, &mac.project.id).exists());
}

#[test]
fn a_torn_last_line_is_passed_over_and_its_commit_looked_for_again() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.pulls.borrow_mut()[0]
        .commits
        .insert(0, commit(8, NOON, "Other", &[]));
    mac.look();
    let path = file(&mac.data(), &mac.project.id);
    let whole = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, &whole[..whole.len() - 20]).unwrap();
    assert_eq!(mac.lines().len(), 1);
    assert_eq!(mac.look().lines, 1);
    assert_eq!(mac.found(1), one("finch", How::Time));
    assert_eq!(mac.found(8), []);
}

#[test]
fn a_line_holds_ids_and_names_and_never_what_was_said() {
    let mac = Mac::new(vec![pr(
        3209,
        vec![
            commit(1, NOON, "Keep the zqxv", &["session_01A", "session_01B"]),
            commit(2, NOON, "Not found zqxv", &[]),
        ],
    )]);
    mac.says(FINCH, &[bridge("session_01A")]);
    mac.look();
    let kept = std::fs::read_to_string(file(&mac.data(), &mac.project.id)).unwrap();
    let one = format!(
        r#"{{"v":1,"commit":"{}","pr":3209,"at":1798027200,"mac":null,"missing":["session_01B"],"found":["session_01A"],"sessions":[{{"cli":"claude","session":"{FINCH}","agent":"finch","how":"link"}}]}}"#,
        sha(1)
    );
    let two = format!(
        r#"{{"v":1,"commit":"{}","pr":3209,"at":1798027200,"mac":null,"missing":[],"sessions":[]}}"#,
        sha(2)
    );
    assert_eq!(kept, format!("{one}\n{two}\n"));
}

/// A rig whose `kitchen ls` and `kitchen status --full` answer these.
fn swarm(ls: &str, status: &str) -> (Rig, Project) {
    let rig = Rig::new();
    let p = rig.project(LOCAL, "k", "/w/notes");
    rig.kitchen_cases(&format!(
        "  ls) echo '{ls}'; exit 0 ;;\n  status) echo '{status}'; exit 0 ;;"
    ));
    (rig, p)
}

const RUNS: &str = r#"{"kitchens":[{"id":"i1","name":"k","running":true}]}"#;

#[test]
fn agents_come_from_the_projects_swarm_and_this_macs_node() {
    let status = json!({ "agents": [
        { "agent": { "name": "finch", "session": FINCH } },
        { "agent": { "name": "new", "session": null } },
    ] });
    let (rig, p) = swarm(RUNS, &status.to_string());
    let node = rig.dir.path().join("yoked");
    let saved = json!({ "a1": { "id": "a1", "name": "wren", "project": "p", "folder": "/w", "runtime": "codex",
        "life": "stopped", "session": CODEX, "at": 1 } });
    write(&node.join("agents/agents.json"), &[saved.to_string()]);
    let found = agents(&rig.bridge, &node, &p).unwrap();
    let expected = [(FINCH, "finch"), (CODEX, "wren")];
    assert_eq!(found, expected.map(|(s, n)| (s.into(), n.into())).into());
    // One node file that can't be read is a failure, not a node without agents.
    write(&node.join("agents/agents.json"), &["{".into()]);
    assert!(matches!(
        agents(&rig.bridge, &node, &p),
        Err(NoAgents::Unread(_))
    ));
}

#[test]
fn a_swarm_that_isnt_running_has_no_agents_and_one_that_doesnt_answer_is_a_failure() {
    let nowhere = Path::new("/nowhere");
    for ls in [
        r#"{"kitchens":[]}"#,
        r#"{"kitchens":[{"id":"i1","name":"k","running":false}]}"#,
    ] {
        let (rig, p) = swarm(ls, "not asked");
        assert_eq!(agents(&rig.bridge, nowhere, &p), Ok(Agents::new()));
    }
    let (rig, p) = swarm(RUNS, "gone");
    assert!(matches!(
        agents(&rig.bridge, nowhere, &p),
        Err(NoAgents::Unread(_))
    ));
    let (rig, p) = swarm("gone", "{}");
    assert!(matches!(
        agents(&rig.bridge, nowhere, &p),
        Err(NoAgents::Unread(_))
    ));
}

#[test]
fn a_kitchen_that_doesnt_say_the_sessions_needs_an_update() {
    let (rig, p) = swarm(RUNS, r#"{"agents":[{"agent":{"name":"finch"}}]}"#);
    let found = agents(&rig.bridge, Path::new("/nowhere"), &p);
    assert_eq!(found, Err(NoAgents::OldKitchen));
}

#[test]
fn the_trial_counts_what_time_and_subject_find_of_known_commits() {
    let mac = Mac::new(vec![]);
    let mut said = vec![bridge("session_01A")];
    said.extend(ran(
        "git commit -m 'One' && git commit -m 'Two' && git commit -m 'Three'",
    ));
    mac.says(FINCH, &said);
    let commits = [
        commit(1, NOON, "One", &["session_01A"]),
        commit(2, NOON, "Two", &[]),
        commit(3, NOON, "Three", &[]),
        commit(4, NOON, "Four", &["session_01A"]),
        commit(5, NOON, "Five", &["session_01B"]),
    ];
    // The third is said to be another's.
    let answers = [(sha(2), FINCH.to_string()), (sha(3), OTTER.to_string())].into();
    let homes = [(Kind::Claude, mac.dir.path().join("claude"))];
    let expected = Counts {
        commits: 5,
        conversations: 1,
        unread: 0,
        linked: 3,
        linked_here: 2,
        unlinked: 2,
        by_time: 2,
        known: 4,
        right: 2,
        wrong: 1,
    };
    assert_eq!(count(&homes, &commits, &answers), expected);
    assert!(!mac.data().exists());
}

/// The lines of one Mac, as if they were this one's.
fn of(mac: &Mac, name: Option<&str>) -> Vec<Line> {
    let mut lines = mac.lines();
    lines.retain(|l| l.mac.as_deref() == name);
    lines.iter_mut().for_each(|l| l.mac = None);
    lines
}

/// How much is known of commit `n`, and its sessions' agents, from every Mac's lines.
fn known(mac: &Mac, n: u64) -> (Vec<String>, Known) {
    let lines = mac.lines();
    let macs: Vec<String> = mac.macs.borrow().iter().map(|m| m.to_string()).collect();
    let of: Vec<&Line> = lines.iter().filter(|l| l.commit == sha(n)).collect();
    let (sessions, known) = shown(&of, &expected(&lines, &macs, &sha(n)));
    let names = sessions.into_iter().map(|s| s.agent.unwrap_or(s.session));
    (names.collect(), known)
}

/// Puts one unlinked commit's conversation on the Mac `mini` and none here.
fn on_mini(said: &[String]) -> Mac {
    let mac = Mac::new(vec![pr(5, vec![commit(1, NOON + 1, "Keep the tab", &[])])]);
    write(&mac.claude("mini/claude", FINCH), said);
    mac.macs.borrow_mut().push("mini");
    mac
}

#[test]
fn the_same_conversations_give_the_same_lines_on_either_mac() {
    let commits = vec![
        commit(1, NOON, "Linked", &["session_01A", "session_01Gone"]),
        commit(2, NOON + 1, "Keep the tab", &[]),
        commit(3, NOON + 1, "Said \"hi\"", &[]),
        commit(4, NOON + 61, "From a file", &[]),
        commit(5, NOON + 121, "Both", &[]),
        commit(6, NOON + 181, "Codex did it", &[]),
        commit(7, NOON + 1, "Nobody's", &[]),
        commit(8, NOON, "Quoted", &["session_01Quoted"]),
    ];
    let mac = Mac::new(vec![pr(5, commits)]);
    mac.macs.borrow_mut().push("mini");
    let finch = [
        vec![bridge("session_01A")],
        ran("git commit -m 'Keep the tab' && git commit -m \"Said \\\"hi\\\"\""),
        vec![
            used(50_000, "f", json!({ "content": "From a file\n\nWhy" })),
            used(60_000, "g", json!({ "command": "git commit -F msg" })),
            result(62_000, "g", "done"),
            used(120_000, "h", json!({ "command": "git commit -m Both" })),
            result(122_000, "h", &bridge("session_01Quoted")),
        ],
    ]
    .concat();
    let otter = [
        used(120_000, "h", json!({ "command": "git commit -m Both" })),
        result(122_000, "h", "done"),
    ];
    let call = json!({ "type": "function_call", "call_id": "c",
        "arguments": json!({ "cmd": "git commit -m 'Codex did it'" }).to_string() });
    let codex = [
        codex_line(180_000, "response_item", call),
        codex_line(
            182_000,
            "response_item",
            json!({ "type": "function_call_output", "call_id": "c", "output": "done" }),
        ),
    ];
    for at in ["", "mini/"] {
        write(&mac.claude(&format!("{at}claude"), FINCH), &finch);
        write(&mac.claude(&format!("{at}other"), OTTER), &otter);
    }
    write(&mac.codex(), &codex);
    let there = mac.codex();
    let there = there.strip_prefix(mac.dir.path()).unwrap();
    write(&mac.dir.path().join("mini").join(there), &codex);
    assert_eq!(mac.look().lines, 16);
    let here = of(&mac, None);
    let found: Vec<Vec<Option<&str>>> = (here.iter())
        .map(|l| l.sessions.iter().map(|s| s.agent.as_deref()).collect())
        .collect();
    let (finch, wren) = (vec![Some("finch")], vec![Some("wren")]);
    let none = vec![];
    assert_eq!(
        found,
        [&finch, &finch, &finch, &finch, &none, &wren, &none, &none].map(Clone::clone)
    );
    assert_eq!(of(&mac, Some("mini")), here);
}

#[test]
fn nothing_is_asked_of_another_mac_until_it_is_ticked_and_then_older_commits_are() {
    let mac = on_mini(&ran("git commit -m 'Keep the tab'"));
    mac.ticked.store(false, Ordering::Relaxed);
    assert_eq!(mac.look().lines, 1);
    assert_eq!(known(&mac, 1), (vec![], Known::NotChecked));
    mac.ticked.store(true, Ordering::Relaxed);
    assert_eq!(mac.look().lines, 1);
    assert_eq!(known(&mac, 1), (vec!["finch".into()], Known::Yes));
    // GitHub was asked for every pull request again, for the Mac that had no line.
    assert_eq!(mac.asked.borrow().last().unwrap().1, None);
    // Each Mac is looked on once for each commit.
    assert_eq!(mac.look().lines, 0);
}

#[test]
fn a_connection_lost_partway_writes_no_line_and_the_next_look_tries_again() {
    let mac = on_mini(&ran("git commit -m 'Keep the tab'"));
    mac.lost.set(true);
    let did = mac.look();
    assert_eq!((did.lines, did.problems), (1, vec!["cut off".to_string()]));
    assert!(of(&mac, Some("mini")).is_empty());
    mac.lost.set(false);
    assert_eq!(mac.look().lines, 1);
    assert_eq!(known(&mac, 1).1, Known::Yes);
}

#[test]
fn a_mac_asleep_for_two_days_is_searched_once_it_is_back() {
    let mac = on_mini(&ran("git commit -m 'Keep the tab'"));
    mac.look();
    mac.asleep.borrow_mut().push("mini");
    let two = commit(2, NOON + 7200, "While it slept", &[]);
    mac.pulls.borrow_mut()[0].commits.push(two);
    let asked = mac.asked.borrow().len();
    for _ in 0..48 {
        assert_eq!(mac.look().problems, ["mini is asleep"]);
    }
    // GitHub is asked for this Mac alone meanwhile.
    assert_eq!(mac.asked.borrow().len(), asked + 48);
    assert_eq!(known(&mac, 1).1, Known::Yes);
    assert_eq!(known(&mac, 2).1, Known::NotChecked);
    mac.asleep.borrow_mut().clear();
    assert_eq!(mac.look().lines, 1);
    assert_eq!(known(&mac, 2).1, Known::No);
    // It asks from when that Mac was last looked on whole, not from when this one was.
    let since = mac.asked.borrow().last().unwrap().1;
    assert_eq!(since, Some(NOON + 600 - CLOCKS_APART));
}

#[test]
fn the_same_subject_committed_at_once_on_two_macs_is_not_known() {
    let said = ran("git commit -m 'Keep the tab'");
    let mac = on_mini(&said);
    mac.says(OTTER, &said);
    assert_eq!(mac.look().lines, 2);
    assert_eq!(of(&mac, None)[0].sessions.len(), 1);
    assert_eq!(of(&mac, Some("mini"))[0].sessions.len(), 1);
    assert_eq!(known(&mac, 1), (vec![], Known::No));
}

#[test]
fn a_mac_added_later_leaves_commits_too_old_for_it_as_they_were() {
    let mac = unlinked(&ran("git commit -m 'Keep the tab'"));
    mac.look();
    assert_eq!(known(&mac, 1).1, Known::Yes);
    // The first pull request is no longer looked for when the Mac comes.
    *mac.pulls.borrow_mut() = vec![pr(6, vec![commit(2, NOON + 1, "Later", &[])])];
    mac.macs.borrow_mut().push("mini");
    mac.look();
    assert_eq!(known(&mac, 1).1, Known::Yes);
    assert_eq!(known(&mac, 2).1, Known::No);
    // One written since that it wasn't looked on for is not checked.
    mac.asleep.borrow_mut().push("mini");
    let three = commit(3, NOON + 1, "Newest", &[]);
    mac.pulls.borrow_mut()[0].commits.push(three);
    mac.look();
    assert_eq!(known(&mac, 3).1, Known::NotChecked);
}

#[test]
fn unticking_during_a_read_ends_it_and_deletes_only_the_other_macs_lines() {
    let mac = on_mini(&ran("git commit -m 'Keep the tab'"));
    mac.look();
    let two = commit(2, NOON + 1, "Another", &[]);
    mac.pulls.borrow_mut()[0].commits.push(two);
    // It doesn't wait for the read: that would hang here.
    *mac.meanwhile.borrow_mut() = Box::new(|mac| {
        mac.ticked.store(false, Ordering::Relaxed);
        forget_others(&mac.data()).unwrap();
        // Ticked again at once, the read under way still ends.
        assert!(of(mac, Some("mini")).is_empty());
    });
    assert_eq!(mac.look().lines, 1);
    assert!(of(&mac, Some("mini")).is_empty());
    assert_eq!(of(&mac, None).len(), 2);
    assert_eq!(known(&mac, 1).1, Known::NotChecked);
    // Ticked again, both are looked for again.
    *mac.meanwhile.borrow_mut() = Box::new(|_| {});
    mac.ticked.store(true, Ordering::Relaxed);
    assert_eq!(mac.look().lines, 2);
}

#[test]
fn a_stop_during_a_read_on_another_mac_writes_no_line_for_it() {
    let mac = on_mini(&ran("git commit -m 'Keep the tab'"));
    *mac.meanwhile.borrow_mut() = Box::new(|mac| mac.on.store(false, Ordering::Relaxed));
    assert_eq!(mac.look().lines, 1);
    assert!(of(&mac, Some("mini")).is_empty());
}

#[test]
fn a_rebased_commit_takes_from_its_own_macs_line_alone() {
    let mac = on_mini(&ran("git commit -m 'Keep the tab'"));
    mac.look();
    std::fs::remove_dir_all(mac.dir.path().join("mini")).unwrap();
    mac.pulls.borrow_mut()[0].commits[0].sha = sha(2);
    mac.look();
    let (here, there) = (of(&mac, None), of(&mac, Some("mini")));
    assert_eq!(here[1].sessions, []);
    assert_eq!(there[1].from, Some(sha(1)));
    assert_eq!(there[1].sessions, there[0].sessions);
}

#[test]
fn an_answer_that_isnt_about_the_commits_asked_for_is_none() {
    let asks = vec![
        (5, commit(1, NOON, "", &["session_01A"])),
        (5, commit(2, NOON, "Two", &[])),
    ];
    let session = |id: &str, how| Session {
        cli: Cli::Claude,
        session: id.into(),
        agent: None,
        how,
    };
    let line = |n, found: &[&str], sessions| Line {
        v: 1,
        commit: sha(n),
        pr: 5,
        at: NOON,
        mac: None,
        missing: vec![],
        found: found.iter().map(|f| f.to_string()).collect(),
        from: None,
        sessions,
    };
    let good = || {
        vec![
            line(1, &["session_01A"], vec![session("a", How::Link)]),
            line(2, &[], vec![session("b", How::Time)]),
        ]
    };
    let answers = |lines: Vec<Line>| {
        let found = Found {
            lines,
            ..Found::default()
        };
        elsewhere::answer(&serde_json::to_string(&found).unwrap(), &asks).is_some()
    };
    assert!(answers(good()));
    type Change = fn(&mut Vec<Line>);
    let bad: [(&str, Change); 11] = [
        ("one is left out", |l| drop(l.pop())),
        ("another order", |l| l.swap(0, 1)),
        ("another commit", |l| l[0].commit = sha(3)),
        ("another pull request", |l| l[0].pr = 6),
        ("another time", |l| l[0].at += 1),
        ("a Mac of its own choice", |l| l[0].mac = Some("x".into())),
        ("a link nobody asked for", |l| {
            l[0].missing.push("session_01B".into())
        }),
        ("a session by the wrong way", |l| {
            l[0].sessions[0].how = How::Time
        }),
        ("two by time", |l| {
            let mut other = l[1].sessions[0].clone();
            other.session = "c".into();
            l[1].sessions.push(other);
        }),
        ("a found link with no session", |l| l[0].sessions.clear()),
        ("words for a name", |l| {
            l[0].sessions[0].agent = Some("a\nb".into())
        }),
    ];
    for (what, change) in bad {
        let mut lines = good();
        change(&mut lines);
        assert!(!answers(lines), "{what}");
    }
    for said in ["", "\n\n", "{\"lines\":["] {
        assert_eq!(elsewhere::answer(said, &asks), None);
    }
}

/// A rig with a project here and two Macs kept as agents, one a Plow agent's home.
fn three_macs() -> (Rig, Vec<Project>) {
    let rig = Rig::new();
    let here = rig.project(LOCAL, "k", "/w/notes");
    let mini = rig.project("mini", "k", "/Users/ada/Plow/agents/echo/");
    let mut imac = rig.project("imac", "k", "/w/notes");
    imac.remote_agent = Some(true);
    let mut apart = rig.project("studio", "k", "/w/other");
    apart.remote_agent = Some(false);
    let all = [here, mini, imac, apart];
    let named = all
        .into_iter()
        .zip(["a", "b", "c", "d"])
        .map(|(mut p, id)| {
            p.id = id.into();
            p
        });
    (rig, named.collect())
}

#[test]
fn a_projects_other_macs_are_the_ones_its_agents_panel_lists() {
    let (_rig, all) = three_macs();
    assert_eq!(other_macs(&all, &all[0]), ["imac", "mini"]);
    // A project on another Mac has that one too.
    assert_eq!(other_macs(&all, &all[3]), ["imac", "mini", "studio"]);
    assert_eq!(other_macs(&all[..1], &all[0]), [""; 0]);
}

#[test]
fn agents_on_another_mac_come_from_the_swarm_kept_there() {
    let status = json!({ "agents": [{ "agent": { "name": "finch", "session": FINCH } }] });
    let (rig, _) = swarm(RUNS, &status.to_string());
    let (_, all) = three_macs();
    let finch: Agents = [(FINCH.to_string(), "finch".to_string())].into();
    assert_eq!(agents_there(&rig.bridge, &all, &all[0], "mini"), Ok(finch));
    // A swarm of another project there isn't this one's.
    let none = agents_there(&rig.bridge, &all, &all[0], "studio");
    assert_eq!(none, Ok(Agents::new()));
}

/// Runs a look on `mini` with a stand-in for `yoked`, and gives the answer and what it was asked.
fn sent(stand_in: &str) -> (Result<Option<Found>, String>, Option<String>, usize) {
    let rig = Rig::new();
    let dir = rig.dir.path();
    let (yoked, asked) = (dir.join("stand-in"), dir.join("asked"));
    let text = stand_in.replace("ASKED", &asked.to_string_lossy());
    std::fs::write(&yoked, format!("#!/bin/sh\n{text}\n")).unwrap();
    let asks = [(5, commit(1, NOON, "It's $HOME `here`", &[]))];
    let found = elsewhere::look(&rig.bridge, &yoked, "mini", &asks, &|| true);
    let was = std::fs::read_to_string(&asked).ok();
    let left = was.iter().flat_map(|w| w.lines().next());
    let left = left.filter(|dir| Path::new(dir).exists()).count();
    (found, was, left)
}

#[test]
fn the_program_and_the_commits_go_to_the_other_mac_and_nothing_stays_there() {
    let line = format!(
        r#"{{"lines":[{{"v":1,"commit":"{}","pr":5,"at":{NOON},"mac":null,"missing":[],"sessions":[]}}],"read":3,"unread":[]}}"#,
        sha(1)
    );
    let says = format!(
        r#"{{ dirname "$0"; ls -ld "$(dirname "$0")" | cut -c1-10; echo "$*"; cat; }} > 'ASKED'; echo; echo '{line}'"#
    );
    let (found, asked, left) = sent(&says);
    assert_eq!(found.unwrap().unwrap().read, 3);
    let asked = asked.unwrap();
    let asked: Vec<&str> = asked.lines().skip(1).collect();
    let commit = format!(
        r#"[[5,{{"sha":"{}","at":{NOON},"subject":"It's $HOME `here`","links":[]}}]]"#,
        sha(1)
    );
    assert_eq!(asked, ["drwx------", "commit-sessions", &commit]);
    assert_eq!(left, 0, "its folder is gone");
}

#[test]
fn a_look_that_fails_on_the_other_mac_says_so_and_leaves_nothing() {
    let (found, _, left) = sent(r#"dirname "$0" > 'ASKED'; exit 3"#);
    assert_eq!(found, Err("the look on mini failed (Some(3))".into()));
    assert_eq!(left, 0);
    let (found, ..) = sent("echo '{\"lines\":['");
    assert_eq!(found, Err("what mini answered makes no sense".into()));
}

#[test]
fn only_a_new_tick_of_the_other_macs_starts_a_look_also_right_after_unticking_them() {
    let mut before = None;
    let mut new = |now| newly_ticked(&mut before, now);
    assert!(!new(None));
    assert!(new(Some(0)));
    assert!(!new(Some(0)), "left ticked, it waits its hour");
    // Unticked and ticked again between two times it was asked, as during a long look.
    assert!(new(Some(1)));
    assert!(!new(Some(1)));
    assert!(!new(None));
    assert!(new(Some(2)));
}

#[test]
fn unticking_the_other_macs_is_counted() {
    let data = tempfile::tempdir().unwrap();
    let before = others_forgotten();
    forget_others(data.path()).unwrap();
    assert!(others_forgotten() > before);
}
