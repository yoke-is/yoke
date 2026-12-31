//! `yoked commit-sessions`, as another Mac's Yoke runs it over SSH: the commits on stdin, one
//! answer on stdout, and an end soon after nobody listens.

use std::fs;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const ASKED: &str = r#"[[5,{"sha":"c1","at":1798027201,"subject":"Keep the tab","links":[]}],[5,{"sha":"c2","at":1798027200,"subject":"","links":["session_01A"]}]]"#;

fn start(home: &Path) -> Child {
    let mut child = Command::new(env!("CARGO_BIN_EXE_yoked"))
        .arg("commit-sessions")
        .env_clear()
        .env("HOME", home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(ASKED.as_bytes()).unwrap();
    child
}

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

#[test]
fn it_answers_with_the_lines_alone_from_every_login_and_the_nodes_agents() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    let login = home.join("a login");
    let config = serde_json::json!({ "accounts": { "work": { "config_dir": login } } });
    write(&home.join(".kitchen/kitchen.json"), &config.to_string());
    let call = r#"{"type":"assistant","timestamp":"2026-12-23T12:00:00.000Z","message":{"content":[{"type":"tool_use","id":"a","input":{"command":"git commit -m 'Keep the tab' # zqxv"}}]}}"#;
    let done = r#"{"type":"user","timestamp":"2026-12-23T12:00:02.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"a","content":"done"}]}}"#;
    write(
        &login.join("projects/p/s1.jsonl"),
        &format!("{call}\n{done}\n"),
    );
    let link =
        r#"{"type":"system","subtype":"bridge_status","url":"https://claude.ai/code/session_01A"}"#;
    let other = link.replace("01A", "01Other");
    write(
        &home.join(".claude/projects/p/s2.jsonl"),
        &format!("{link}\n{other}\n"),
    );
    let agent = r#"{"a1":{"id":"a1","name":"wren","project":"p","folder":"/w","runtime":"claude","life":"stopped","session":"s1","at":1}}"#;
    write(&home.join(".yoke/yoked/agents/agents.json"), agent);
    let out = start(home).wait_with_output().unwrap();
    assert!(out.status.success(), "{out:?}");
    let said = String::from_utf8(out.stdout).unwrap();
    assert_eq!(
        said.trim(),
        r#"{"lines":[{"v":1,"commit":"c1","pr":5,"at":1798027201,"mac":null,"missing":[],"sessions":[{"cli":"claude","session":"s1","agent":"wren","how":"time"}]},{"v":1,"commit":"c2","pr":5,"at":1798027200,"mac":null,"missing":[],"found":["session_01A"],"sessions":[{"cli":"claude","session":"s2","agent":null,"how":"link"}]}],"read":2,"unread":[]}"#
    );
}

#[test]
fn it_ends_soon_after_nobody_listens() {
    let dir = tempfile::tempdir().unwrap();
    let projects = dir.path().join(".claude/projects/p");
    fs::create_dir_all(&projects).unwrap();
    // A conversation it can never finish: a pipe whose other end stays open.
    let endless = projects.join("s1.jsonl");
    let made = Command::new("mkfifo").arg(&endless).status().unwrap();
    assert!(made.success());
    let mut child = start(dir.path());
    let mut feed = fs::OpenOptions::new().write(true).open(&endless).unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut first = [0];
    stdout.read_exact(&mut first).unwrap();
    assert_eq!(first, *b"\n", "it says it still runs");
    drop(stdout);
    let began = Instant::now();
    let line = b"{}\n".repeat(4096);
    while child.try_wait().unwrap().is_none() {
        assert!(began.elapsed() < Duration::from_secs(60), "it still reads");
        let _ = feed.write_all(&line);
    }
    assert!(!child.wait().unwrap().success());
}
