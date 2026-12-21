// Adapted from kitchen's `src/claude.rs` (https://github.com/plow-pbc/kitchen, commit
// c57def181a3c5e33d30e038e96dfc87331bd80d1), Copyright 2026 The Plow Collective, Inc.
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-kitchen.
//
// Changes from upstream: kept only the launch's arguments, settings and environment and the
// sign-in check (`launch`, `check_login`, `login_status`); the agent runs headless (`-p` with
// stream-json in and out) instead of in a terminal UI, so kitchen's plugins, status line, remote
// control, role prompt, mailbox and folder rules are left out; its messages go on stdin, read
// by `Talk`; the permission mode always comes from the agent's access (`default`, `acceptEdits`,
// or `bypassPermissions` for YOLO); and no user, project or local settings file loads
// (`--setting-sources ""`), so neither the person's nor the folder's mode, allow rules, deny
// rules, hooks, skills or subagents apply, and no configured MCP server starts
// (`--strict-mcp-config`).
// Only Yoke's own `--settings` file applies: at `acceptEdits` it turns on Claude Code's sandbox,
// so commands run unasked but write only to the folder (and temp folders) with no network: at
// Teammate and Senior an agent can't push, open a PR, fetch packages, write caches under `~`, or
// commit in a worktree whose git folder is outside it, as with Codex's writable folder. The
// folder's CLAUDE.md still loads, through `--add-dir`, but not a parent folder's or the
// person's own. A sign-in kept in a settings file (an `apiKeyHelper`, a provider's `env`)
// doesn't carry over: the agent uses Claude Code's own sign-in.

//! Claude Code, as `claude -p` with a JSON message per line each way.

use super::{Access, Adapter, Event, Launch, Outcome, Protocol, Step, Want};
use serde_json::{json, Value};
use std::io::{Read, Seek};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub struct Claude;

impl Adapter for Claude {
    fn name(&self) -> &'static str {
        "claude"
    }

    fn check(&self, path: &str) -> Result<(), String> {
        let mut command = Command::new("claude");
        command.env("PATH", path);
        login_status(command, Duration::from_secs(30))
    }

    fn launch(&self, dir: &Path, want: &Want) -> Result<Launch, String> {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        // A long command such as a review may take its Bash call up to an hour, as an explicit
        // timeout.
        let mut settings = json!({"env": {"BASH_MAX_TIMEOUT_MS": "3600000"}});
        if want.access == Access::Edit {
            // No settings file can allow a command, so without the sandbox an agent that may
            // edit couldn't run its tests: in it, a command runs unasked but can't write outside
            // the folder or reach the network, and one it refuses can't go again unsandboxed.
            settings["sandbox"] = json!({
                "enabled": true,
                "autoAllowBashIfSandboxed": true,
                "allowUnsandboxedCommands": false,
            });
        }
        let file = dir.join("settings.json");
        std::fs::write(&file, serde_json::to_vec_pretty(&settings).expect("json"))
            .map_err(|e| format!("couldn't write the agent's settings: {e}"))?;
        let mut args = vec![
            "-p".to_string(),
            "--input-format".into(),
            "stream-json".into(),
            "--output-format".into(),
            "stream-json".into(),
            "--verbose".into(),
        ];
        // Explicit, so no defaultMode in the person's or the folder's settings applies.
        args.extend(
            match want.access {
                Access::Ask => vec!["--permission-mode", "default"],
                Access::Edit => vec!["--permission-mode", "acceptEdits"],
                // Both, as Claude Code 2.1 takes them together: the mode, and the flag that lets
                // a session start in it.
                Access::Bypass => vec![
                    "--permission-mode",
                    "bypassPermissions",
                    "--dangerously-skip-permissions",
                ],
            }
            .into_iter()
            .map(String::from),
        );
        args.extend([
            // No one is at a terminal to answer it.
            "--disallowedTools".into(),
            "AskUserQuestion".into(),
        ]);
        match want.resume {
            Some(id) => args.extend(["--resume".into(), id.into()]),
            None => args.extend(["--session-id".into(), session_id(want.id)]),
        }
        // No user, project or local settings file loads, so neither the person's nor the
        // folder's allow rules, hooks, skills or subagents can let a tool run unasked, and no MCP
        // server from the person's config or the folder's `.mcp.json` starts. Claude Code still
        // reads `--settings` and the sign-in (OAuth in the Keychain). With no project source it
        // skips the folder's CLAUDE.md, so the folder is added for it to be read from there.
        args.extend([
            "--setting-sources".into(),
            String::new(),
            "--strict-mcp-config".into(),
            "--add-dir".into(),
            want.folder.display().to_string(),
            "--name".into(),
            want.name.into(),
            "--settings".into(),
            file.display().to_string(),
        ]);
        for (flag, value) in [("--model", want.model), ("--effort", want.effort)] {
            if let Some(value) = value {
                args.extend([flag.into(), value.into()]);
            }
        }
        let env = [
            ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"),
            ("CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION", "false"),
            ("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD", "1"),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
        Ok(Launch {
            program: "claude".into(),
            args,
            env,
            ..Launch::default()
        })
    }

    fn protocol(&self, _: &Want) -> Box<dyn Protocol> {
        Box::new(Talk::default())
    }
}

/// The request id of the `initialize` that opens the conversation.
const OPEN: &str = "open";
/// The request id of a `set_permission_mode` that brings a running agent down.
const LOWER: &str = "lower";

#[derive(Default)]
struct Talk {
    session: Option<String>,
    /// This turn was told to end, so an error is how it ended, not a failure.
    interrupted: bool,
}

impl Talk {
    fn ended(&mut self, v: &Value) -> Vec<Event> {
        let interrupted = std::mem::take(&mut self.interrupted);
        let denied = v["permission_denials"].as_array().into_iter().flatten();
        let mut events: Vec<Event> = denied
            .filter_map(|d| d["tool_name"].as_str())
            .map(|tool| Event::Refused(tool.into()))
            .collect();
        let failed = v["is_error"] == true || v["subtype"] != "success";
        let errors = || {
            let all = v["errors"].as_array().into_iter().flatten();
            all.filter_map(Value::as_str).collect::<Vec<_>>().join("\n")
        };
        events.push(Event::TurnEnded {
            outcome: match (failed, interrupted) {
                (false, _) => Outcome::Completed,
                (true, true) => Outcome::Interrupted,
                (true, false) => Outcome::Failed,
            },
            text: v["result"].as_str().map_or_else(errors, String::from),
        });
        events
    }
}

impl Protocol for Talk {
    fn open(&mut self) -> Vec<String> {
        vec![control(OPEN, "initialize")]
    }

    fn turn(&mut self, text: &str) -> Vec<String> {
        vec![json!({"type": "user", "message": {"role": "user", "content": text}}).to_string()]
    }

    fn interrupt(&mut self) -> Vec<String> {
        self.interrupted = true;
        vec![control("interrupt", "interrupt")]
    }

    /// Claude Code switches a running session's permission mode on a control request, for the
    /// tool calls that follow, the running turn's too.
    fn lower(&mut self, to: Access) -> Option<Vec<String>> {
        let mode = match to {
            Access::Ask => "default",
            Access::Edit => "acceptEdits",
            Access::Bypass => "bypassPermissions",
        };
        let request = json!({"type": "control_request", "request_id": LOWER,
            "request": {"subtype": "set_permission_mode", "mode": mode}});
        Some(vec![request.to_string()])
    }

    fn read(&mut self, line: &str) -> Step {
        let v: Value = serde_json::from_str(line).unwrap_or_default();
        let events = match v["type"].as_str() {
            // A refused lower leaves it with more than its level allows: the node stops it.
            Some("control_response") if v["response"]["request_id"] == LOWER => {
                match (
                    v["response"]["subtype"].as_str(),
                    v["response"]["error"].as_str(),
                ) {
                    (Some("success"), None) => Vec::new(),
                    (_, why) => vec![Event::Broken(format!(
                        "{}: {}",
                        super::LOWER_REFUSED,
                        why.unwrap_or("no answer it understood")
                    ))],
                }
            }
            Some("control_response") if v["response"]["request_id"] == OPEN => {
                match v["response"]["error"].as_str() {
                    Some(e) => vec![Event::Broken(e.into())],
                    None => vec![Event::Ready],
                }
            }
            // Each turn opens with one, not only the first.
            Some("system") if v["subtype"] == "init" => {
                let id = v["session_id"].as_str().map(String::from);
                let mut events = Vec::new();
                if id != self.session {
                    events.extend(id.clone().map(Event::Session));
                    self.session = id;
                }
                events.push(Event::TurnStarted);
                events
            }
            // One with a parent is a subagent talking to this agent.
            Some("assistant") if v["parent_tool_use_id"].is_null() => {
                let blocks = v["message"]["content"].as_array().into_iter().flatten();
                blocks
                    .filter(|b| b["type"] == "text")
                    .filter_map(|b| b["text"].as_str())
                    .map(|t| Event::Text(t.into()))
                    .collect()
            }
            Some("result") => self.ended(&v),
            _ => Vec::new(),
        };
        Step {
            events,
            write: Vec::new(),
        }
    }
}

fn control(id: &str, subtype: &str) -> String {
    json!({"type": "control_request", "request_id": id, "request": {"subtype": subtype}})
        .to_string()
}

/// Claude Code takes a UUID for a session: one made from the agent's id, so the same agent
/// always names the same session.
fn session_id(agent: &str) -> String {
    let d = ring::digest::digest(&ring::digest::SHA256, agent.as_bytes());
    let mut b = [0u8; 16];
    b.copy_from_slice(&d.as_ref()[..16]);
    // Version 8 (custom), RFC 9562 variant.
    b[6] = (b[6] & 0x0f) | 0x80;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

/// Runs `claude auth status`, killing it if it hasn't finished within `timeout`.
fn login_status(mut command: Command, timeout: Duration) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    // A file, not a pipe: a descendant that keeps its output open can't hold up the read.
    let mut output = tempfile::tempfile().map_err(|e| e.to_string())?;
    let mut child = command
        .args(["auth", "status"])
        .stdin(Stdio::null())
        .stdout(output.try_clone().map_err(|e| e.to_string())?)
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Claude Code isn't installed on this Mac's PATH.".to_string())?;
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("claude auth status didn't finish in time".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut stdout = Vec::new();
    output.rewind().map_err(|e| e.to_string())?;
    output.read_to_end(&mut stdout).map_err(|e| e.to_string())?;
    // Nothing written (killed, or exited with at most an error on stderr): no answer about the
    // sign-in at all, so it isn't reported as an answer Yoke couldn't read.
    if stdout.iter().all(u8::is_ascii_whitespace) {
        return Err("Claude Code's sign-in check ended without an answer.".into());
    }
    let v: Value = serde_json::from_slice(&stdout)
        .map_err(|_| "Can't read Claude Code's sign-in status.".to_string())?;
    if !status.success() || v["loggedIn"] != true {
        return Err("Claude Code isn't signed in on this Mac.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What each access puts on the command line, and the flags none but bypass has.
    fn mode_args(access: Access) -> Vec<String> {
        let d = tempfile::tempdir().unwrap();
        let want = Want {
            id: "a1",
            name: "Atlas",
            folder: d.path(),
            model: None,
            effort: None,
            resume: None,
            access,
        };
        let l = Claude.launch(d.path(), &want).unwrap();
        let at = l
            .args
            .iter()
            .position(|a| a == "--permission-mode")
            .unwrap();
        let mut got = vec![l.args[at + 1].clone()];
        got.extend(
            l.args
                .iter()
                .filter(|a| *a == "--dangerously-skip-permissions")
                .cloned(),
        );
        got
    }

    #[test]
    fn each_access_launches_in_its_own_permission_mode() {
        assert_eq!(mode_args(Access::Ask), ["default"]);
        assert_eq!(mode_args(Access::Edit), ["acceptEdits"]);
        assert_eq!(
            mode_args(Access::Bypass),
            ["bypassPermissions", "--dangerously-skip-permissions"]
        );
    }

    #[test]
    fn no_access_loads_the_persons_or_the_folders_own_settings() {
        for access in [Access::Ask, Access::Edit, Access::Bypass] {
            let d = tempfile::tempdir().unwrap();
            let work = tempfile::tempdir().unwrap();
            let want = Want {
                id: "a1",
                name: "Atlas",
                folder: work.path(),
                model: None,
                effort: None,
                resume: None,
                access,
            };
            let l = Claude.launch(d.path(), &want).unwrap();
            assert!(
                l.args.windows(2).any(|w| w == ["--setting-sources", ""]),
                "{access:?}: {:?}",
                l.args
            );
            assert!(
                l.args.iter().any(|a| a == "--strict-mcp-config"),
                "{access:?}"
            );
            assert!(!l.args.iter().any(|a| a == "--mcp-config"), "{access:?}");
            // Yoke's own file still applies: Claude Code reads --settings whatever the sources.
            let file = d.path().join("settings.json").display().to_string();
            assert!(l
                .args
                .windows(2)
                .any(|w| w == ["--settings", file.as_str()]));
            // The folder's CLAUDE.md still loads, through the one folder the agent works in.
            let folder = work.path().display().to_string();
            let added: Vec<_> = l
                .args
                .windows(3)
                .filter(|w| w[0] == "--add-dir")
                .map(|w| w[1..].to_vec())
                .collect();
            assert_eq!(added.len(), 1, "{access:?}: {:?}", l.args);
            assert_eq!(added[0][0], folder, "{access:?}");
            // --add-dir takes every value up to the next flag, so a flag must follow the folder.
            assert!(added[0][1].starts_with("--"), "{access:?}: {:?}", l.args);
            assert_eq!(
                l.env
                    .get("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD")
                    .map(String::as_str),
                Some("1"),
                "{access:?}"
            );
        }
    }

    /// Yoke's own settings file, as a launch at `access` writes it.
    fn settings_at(access: Access) -> Value {
        let d = tempfile::tempdir().unwrap();
        let want = Want {
            id: "a1",
            name: "Atlas",
            folder: d.path(),
            model: None,
            effort: None,
            resume: None,
            access,
        };
        Claude.launch(d.path(), &want).unwrap();
        serde_json::from_slice(&std::fs::read(d.path().join("settings.json")).unwrap()).unwrap()
    }

    #[test]
    fn only_an_agent_that_may_edit_runs_commands_unasked_and_only_in_the_sandbox() {
        let edit = settings_at(Access::Edit);
        assert_eq!(
            edit["sandbox"],
            json!({
                "enabled": true,
                "autoAllowBashIfSandboxed": true,
                "allowUnsandboxedCommands": false,
            })
        );
        assert_eq!(edit["env"]["BASH_MAX_TIMEOUT_MS"], "3600000");
        for access in [Access::Ask, Access::Bypass] {
            let s = settings_at(access);
            assert!(s.get("sandbox").is_none(), "{access:?}: {s}");
            assert!(s.get("permissions").is_none(), "{access:?}: {s}");
        }
    }

    #[test]
    fn a_launch_is_headless_with_no_permission_beyond_the_defaults() {
        let d = tempfile::tempdir().unwrap();
        let want = Want {
            id: "a1",
            name: "Atlas",
            folder: d.path(),
            model: Some("opus"),
            effort: None,
            resume: None,
            access: Access::Ask,
        };
        let l = Claude.launch(d.path(), &want).unwrap();
        assert_eq!(l.program, "claude");
        assert_eq!(&l.args[..3], ["-p", "--input-format", "stream-json"]);
        assert!(l
            .args
            .windows(2)
            .any(|w| w == ["--session-id", &session_id("a1")]));
        assert!(l.args.windows(2).any(|w| w == ["--model", "opus"]));
        // Never the person's own default mode, whatever their settings say.
        assert!(l
            .args
            .windows(2)
            .any(|w| w == ["--permission-mode", "default"]));
        assert!(!l.args.iter().any(|a| a == "--dangerously-skip-permissions"));
        assert!(d.path().join("settings.json").is_file());
        let s = session_id("a1");
        assert_eq!(s, session_id("a1"));
        assert_eq!(s.len(), 36);
        assert_ne!(s, session_id("a2"));
    }

    #[test]
    fn the_sign_in_check_reads_claudes_own_answer() {
        let d = tempfile::tempdir().unwrap();
        let fake = |out: &str| {
            let p = d.path().join("claude");
            std::fs::write(&p, format!("#!/bin/sh\necho '{out}'\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            let mut c = Command::new(&p);
            c.env("PATH", "/usr/bin:/bin");
            c
        };
        assert!(login_status(fake(r#"{"loggedIn": true}"#), Duration::from_secs(5)).is_ok());
        let e = login_status(fake(r#"{"loggedIn": false}"#), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), "Claude Code isn't signed in on this Mac.");
    }

    #[test]
    fn a_sign_in_check_that_ends_without_answering_says_so() {
        let d = tempfile::tempdir().unwrap();
        let n = std::cell::Cell::new(0);
        // Each script has its own path, so a later write can't change one already run.
        let fake = |body: &str| {
            n.set(n.get() + 1);
            let p = d.path().join(format!("claude-{}", n.get()));
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            let mut c = Command::new(&p);
            c.env("PATH", "/usr/bin:/bin");
            c
        };
        let none = "Claude Code's sign-in check ended without an answer.";
        // Killed partway, as a check another process ends, or one whose shell can't fork, does.
        let e = login_status(fake("kill -9 $$"), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), none);
        // Exited with nothing written, cleanly or with an error only on stderr.
        let e = login_status(fake("exit 0"), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), none);
        let e = login_status(fake("echo broken >&2; exit 1"), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), none);
        // Signed out, said with a failing exit, is still an answer.
        let e = login_status(
            fake(r#"echo '{"loggedIn": false}'; exit 1"#),
            Duration::from_secs(5),
        );
        assert_eq!(e.unwrap_err(), "Claude Code isn't signed in on this Mac.");
        // An answer that isn't Claude Code's JSON is still a different failure.
        let e = login_status(fake("echo not json"), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), "Can't read Claude Code's sign-in status.");
    }

    /// Run with `cargo-slot.sh test --lib -- --ignored the_agent_runs_in`.
    #[test]
    #[ignore = "runs this Mac's real Claude Code, pointed at an address that refuses, so no model is called"]
    fn the_agent_runs_in_its_access_mode_whatever_the_persons_settings_say() {
        // Each time the person's and the folder's settings name another mode.
        for (access, theirs, expected) in [
            (Access::Ask, "bypassPermissions", "default"),
            (Access::Edit, "bypassPermissions", "acceptEdits"),
            (Access::Bypass, "plan", "bypassPermissions"),
        ] {
            assert_eq!(mode_with_settings(access, theirs), expected, "{access:?}");
        }
    }

    /// The mode real Claude Code says it runs in, at `access`, with `theirs` as the default mode in
    /// the person's settings and `dontAsk` in the folder's.
    fn mode_with_settings(access: Access, theirs: &str) -> Value {
        use std::io::{BufRead, Write};
        let home = tempfile::tempdir().unwrap();
        let work = home.path().join("work");
        std::fs::create_dir_all(work.join(".claude")).unwrap();
        std::fs::create_dir_all(home.path().join(".claude")).unwrap();
        let mode = |m: &str| format!(r#"{{"permissions":{{"defaultMode":"{m}"}}}}"#);
        std::fs::write(home.path().join(".claude/settings.json"), mode(theirs)).unwrap();
        std::fs::write(work.join(".claude/settings.local.json"), mode("dontAsk")).unwrap();
        let trusted = json!({"projects": {work.canonicalize().unwrap().display().to_string():
            {"hasTrustDialogAccepted": true}}});
        std::fs::write(home.path().join(".claude.json"), trusted.to_string()).unwrap();
        let want = Want {
            id: "a1",
            name: "Atlas",
            folder: &work,
            model: None,
            effort: None,
            resume: None,
            access,
        };
        let l = Claude.launch(&home.path().join("agent"), &want).unwrap();
        let mut child = Command::new(&l.program)
            .env_clear()
            .args(&l.args)
            .envs(&l.env)
            .env("PATH", std::env::var("PATH").unwrap())
            .env("HOME", home.path())
            .env("ANTHROPIC_API_KEY", "x")
            .env("ANTHROPIC_BASE_URL", "http://127.0.0.1:9")
            .current_dir(&work)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut talk = Claude.protocol(&want);
        let mut stdin = child.stdin.take().unwrap();
        for line in talk.open().into_iter().chain(talk.turn("hi")) {
            writeln!(stdin, "{line}").unwrap();
        }
        let out = child.stdout.take().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        // one-shot: ends with the child's stdout.
        std::thread::spawn(move || {
            for line in std::io::BufReader::new(out).lines().map_while(Result::ok) {
                let v: Value = serde_json::from_str(&line).unwrap_or_default();
                if v["type"] == "system" && v["subtype"] == "init" {
                    let _ = tx.send(v["permissionMode"].clone());
                    return;
                }
            }
        });
        let got = rx.recv_timeout(Duration::from_secs(60));
        drop(stdin);
        let _ = child.kill();
        let _ = child.wait();
        got.expect("no init line from claude")
    }
}
