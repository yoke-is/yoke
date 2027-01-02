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
// person's own; a bare agent isn't given the folder, so no CLAUDE.md loads at all. A sign-in kept
// in a settings file (an `apiKeyHelper`, a provider's `env`)
// doesn't carry over: the agent uses Claude Code's own sign-in.

//! Claude Code, as `claude -p` with a JSON message per line each way.

use super::{Access, Adapter, Event, Launch, Outcome, Protocol, Step, Tool, Want};
use serde_json::{json, Value};
use std::io::{ErrorKind, Read, Seek};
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
        // The caller's own tools, which no one is there to approve each time either.
        if !want.tools.is_empty() {
            let names: Vec<String> = want.tools.iter().map(|t| tool_name(t.name)).collect();
            args.extend(["--allowedTools".into(), names.join(",")]);
        }
        match want.resume {
            Some(id) => args.extend(["--resume".into(), id.into()]),
            None => args.extend(["--session-id".into(), session_id(want.id)]),
        }
        // No user, project or local settings file loads, so neither the person's nor the
        // folder's allow rules, hooks, skills or subagents can let a tool run unasked, and no MCP
        // server from the person's config or the folder's `.mcp.json` starts. Claude Code still
        // reads `--settings` and the sign-in (OAuth in the Keychain). With no project source it
        // skips the folder's CLAUDE.md, so the folder is added for it to be read from there, but
        // for a bare agent, which gets no built-in tool either.
        args.extend([
            "--setting-sources".into(),
            String::new(),
            "--strict-mcp-config".into(),
        ]);
        args.extend(if want.bare {
            ["--tools".into(), String::new()]
        } else {
            ["--add-dir".into(), want.folder.display().to_string()]
        });
        args.extend([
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
        if let Some(system) = want.system {
            // In a file, as every process on the Mac can read a command line.
            let file = dir.join("system-prompt.txt");
            std::fs::write(&file, system)
                .map_err(|e| format!("couldn't write the agent's system prompt: {e}"))?;
            args.extend([
                "--system-prompt-file".into(),
                file.display().to_string(),
                // On, the default, a resumed conversation keeps the prompt it began with and
                // drops this one without a word.
                "--system-prompt-snapshot".into(),
                "off".into(),
            ]);
        }
        if want.partial {
            args.push("--include-partial-messages".into());
        }
        if want.unsaved {
            args.push("--no-session-persistence".into());
        }
        let mut env = vec![
            ("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1"),
            ("CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION", "false"),
        ];
        env.extend(if want.bare {
            // With no tool at all, Claude Code itself still puts the file a message names as
            // `@path` into it, from anywhere on the Mac, and the folder's branch and latest
            // commits into its own system prompt.
            vec![
                ("CLAUDE_CODE_DISABLE_FILE_MENTIONS", "1"),
                ("CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS", "1"),
            ]
        } else {
            vec![("CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD", "1")]
        });
        let env = env
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Ok(Launch {
            program: "claude".into(),
            args,
            env,
            ..Launch::default()
        }
        .on(want.login))
    }

    fn protocol(&self, want: &Want) -> Box<dyn Protocol> {
        Box::new(Talk {
            tools: want.tools.to_vec(),
            ..Talk::default()
        })
    }
}

/// The request id of the `initialize` that opens the conversation.
const OPEN: &str = "open";
/// The request id of a `set_permission_mode` that brings a running agent down.
const LOWER: &str = "lower";

/// The MCP server that carries the caller's tools. Claude Code hosts it in its stream-json
/// protocol: it asks the server over stdout (`mcp_message`) and takes the answer on stdin, as the
/// Agent SDK's in-process tools work, so a tool needs no file, socket or process of its own.
const SERVER: &str = "yoke";

/// The name the model calls a caller's tool by.
fn tool_name(tool: &str) -> String {
    format!("mcp__{SERVER}__{tool}")
}

#[derive(Default)]
struct Talk {
    session: Option<String>,
    /// This turn was told to end, so an error is how it ended, not a failure.
    interrupted: bool,
    tools: Vec<Tool>,
    /// Each tool call not yet answered: its control request's id, and its JSON-RPC id.
    calls: std::collections::HashMap<String, Value>,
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

impl Talk {
    /// One message to the tool server: answered here, but for a call of one of the tools, which
    /// the caller answers.
    fn mcp(&mut self, v: &Value) -> (Vec<Event>, Vec<String>) {
        let request = v["request_id"].as_str().unwrap_or_default().to_string();
        let message = &v["request"]["message"];
        // A notification has no id; Claude Code still waits for an answer to its control request.
        let rpc = message.get("id").cloned().unwrap_or(json!(0));
        let reply = |result: Result<Value, (i64, &str)>| {
            let mut r = json!({"jsonrpc": "2.0", "id": rpc});
            match result {
                Ok(v) => r["result"] = v,
                Err((code, why)) => r["error"] = json!({"code": code, "message": why}),
            }
            vec![mcp_response(&request, r)]
        };
        if v["request"]["server_name"] != SERVER {
            return (Vec::new(), reply(Err((-32601, "no such server"))));
        }
        match message["method"].as_str().unwrap_or_default() {
            "initialize" => {
                let version = message["params"]["protocolVersion"].clone();
                let version = if version.is_string() {
                    version
                } else {
                    json!("2025-06-18")
                };
                let init = json!({"protocolVersion": version, "capabilities": {"tools": {}},
                                  "serverInfo": {"name": SERVER, "version": "1"}});
                (Vec::new(), reply(Ok(init)))
            }
            "tools/list" => {
                let tools: Vec<Value> = self
                    .tools
                    .iter()
                    .map(|t| {
                        let input: Value =
                            serde_json::from_str(t.input).unwrap_or(json!({"type": "object"}));
                        json!({"name": t.name, "description": t.description, "inputSchema": input})
                    })
                    .collect();
                (Vec::new(), reply(Ok(json!({"tools": tools}))))
            }
            "tools/call" => {
                let tool = message["params"]["name"].as_str().unwrap_or_default();
                if !self.tools.iter().any(|t| t.name == tool) {
                    return (
                        Vec::new(),
                        reply(Ok(text_result(Err(format!("{tool:?} isn't a tool here."))))),
                    );
                }
                // Each call is answered once, by its own id: a second one under an id still in
                // flight would take the first one's answer.
                if self.calls.contains_key(&request) {
                    let busy = reply(Err((-32600, "that request id is already in flight")));
                    return (Vec::new(), busy);
                }
                let args = message["params"]["arguments"]
                    .as_object()
                    .cloned()
                    .unwrap_or_default();
                self.calls.insert(request.clone(), rpc.clone());
                let call = Event::Call {
                    id: request,
                    tool: tool.into(),
                    args,
                };
                (vec![call], Vec::new())
            }
            m if m.starts_with("notifications/") => (Vec::new(), reply(Ok(json!({})))),
            _ => (Vec::new(), reply(Err((-32601, "method not found")))),
        }
    }
}

/// A tool's answer as MCP's `tools/call` result.
fn text_result(reply: Result<String, String>) -> Value {
    let (text, failed) = match reply {
        Ok(t) => (t, false),
        Err(e) => (e, true),
    };
    json!({"content": [{"type": "text", "text": text}], "isError": failed})
}

/// The answer to control request `request`, carrying the tool server's JSON-RPC answer.
fn mcp_response(request: &str, rpc: Value) -> String {
    json!({"type": "control_response", "response": {"subtype": "success", "request_id": request,
           "response": {"mcp_response": rpc}}})
    .to_string()
}

impl Protocol for Talk {
    fn open(&mut self) -> Vec<String> {
        if self.tools.is_empty() {
            return vec![control(OPEN, "initialize")];
        }
        let open = json!({"type": "control_request", "request_id": OPEN,
                          "request": {"subtype": "initialize", "sdkMcpServers": [SERVER]}});
        vec![open.to_string()]
    }

    fn answer(&mut self, id: &str, reply: Result<String, String>) -> Vec<String> {
        // Answered once: a second answer, or one to a call it never made, has nowhere to go.
        let Some(rpc) = self.calls.remove(id) else {
            return Vec::new();
        };
        vec![mcp_response(
            id,
            json!({"jsonrpc": "2.0", "id": rpc, "result": text_result(reply)}),
        )]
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
        if v["type"] == "control_request" && v["request"]["subtype"] == "mcp_message" {
            let (events, write) = self.mcp(&v);
            return Step { events, write };
        }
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
            // Sent only when asked for; its thinking and a tool's arguments come this way too.
            Some("stream_event") if v["parent_tool_use_id"].is_null() => {
                let delta = &v["event"]["delta"];
                let text = delta["text"].as_str();
                text.filter(|_| delta["type"] == "text_delta")
                    .map(|t| Event::Delta(t.into()))
                    .into_iter()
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
        .map_err(|e| match e.kind() {
            ErrorKind::NotFound => "Claude Code isn't installed on this Mac's PATH.".to_string(),
            _ => format!("Couldn't start Claude Code's sign-in check: {e}."),
        })?;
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
    // sign-in at all, so it isn't reported as an answer Yoke couldn't read. How it ended tells a kill
    // (a signal) from a shell this Mac wouldn't let start another process (exit status 128).
    if stdout.iter().all(u8::is_ascii_whitespace) {
        return Err(format!(
            "Claude Code's sign-in check ended without an answer ({status})."
        ));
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
            tools: &[],
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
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
                tools: &[],
                bare: false,
                system: None,
                partial: false,
                unsaved: false,
                login: None,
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
            tools: &[],
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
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
            tools: &[],
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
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
        let none =
            |how: &str| format!("Claude Code's sign-in check ended without an answer ({how}).");
        // Killed partway, as a check another process ends is.
        let e = login_status(fake("kill -9 $$"), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), none("signal: 9 (SIGKILL)"));
        // Its shell refused another process, as when this account runs as many as it may.
        #[cfg(target_os = "macos")]
        {
            let e = login_status(
                fake("ulimit -u 1; sleep 0; echo '{\"loggedIn\": true}'"),
                Duration::from_secs(5),
            );
            assert_eq!(e.unwrap_err(), none("exit status: 128"));
        }
        // Exited with nothing written, cleanly or with an error only on stderr.
        let e = login_status(fake("exit 0"), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), none("exit status: 0"));
        let e = login_status(fake("echo broken >&2; exit 1"), Duration::from_secs(5));
        assert_eq!(e.unwrap_err(), none("exit status: 1"));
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

    #[test]
    fn only_a_missing_claude_code_is_said_not_to_be_installed() {
        let d = tempfile::tempdir().unwrap();
        let claude = d.path().join("claude");
        let check = || login_status(Command::new(&claude), Duration::from_secs(5)).unwrap_err();
        assert_eq!(check(), "Claude Code isn't installed on this Mac's PATH.");
        // Installed, but this Mac won't run it.
        std::fs::write(&claude, "#!/bin/sh\n").unwrap();
        assert_eq!(
            check(),
            "Couldn't start Claude Code's sign-in check: Permission denied (os error 13)."
        );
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
            tools: &[],
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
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

    const WHO: Tool = Tool {
        name: "whoami",
        description: "Who you are.",
        input: r#"{"type":"object","properties":{}}"#,
    };

    fn line(v: Value) -> String {
        v.to_string()
    }

    fn parsed(lines: &[String]) -> Vec<Value> {
        lines
            .iter()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn a_callers_tools_go_over_the_agents_own_stdin_and_stdout() {
        let d = tempfile::tempdir().unwrap();
        let tools = [WHO];
        let want = Want {
            id: "a1",
            name: "Atlas",
            folder: d.path(),
            model: None,
            effort: None,
            resume: None,
            access: Access::Ask,
            tools: &tools,
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
        };
        // No one is there to approve each call, so the launch allows exactly these.
        let l = Claude.launch(d.path(), &want).unwrap();
        assert!(l
            .args
            .windows(2)
            .any(|w| w == ["--allowedTools", "mcp__yoke__whoami"]));
        let none = Want {
            tools: &[],
            ..want.clone()
        };
        assert!(!Claude
            .launch(d.path(), &none)
            .unwrap()
            .args
            .iter()
            .any(|a| a == "--allowedTools"));

        let mut talk = Claude.protocol(&want);
        assert_eq!(
            parsed(&talk.open()),
            [json!({"type": "control_request", "request_id": "open",
                    "request": {"subtype": "initialize", "sdkMcpServers": ["yoke"]}})]
        );
        // Claude Code asks the server over stdout; each answer goes back on stdin.
        let ask = |id: &str, message: Value| {
            line(json!({"type": "control_request", "request_id": id,
                        "request": {"subtype": "mcp_message", "server_name": "yoke", "message": message}}))
        };
        let answered = |id: &str, rpc: Value| {
            json!({"type": "control_response", "response": {"subtype": "success", "request_id": id,
                   "response": {"mcp_response": rpc}}})
        };
        let init = talk.read(&ask("c1", json!({"method": "initialize", "params": {"protocolVersion": "2025-11-25"}, "jsonrpc": "2.0", "id": 0})));
        assert!(init.events.is_empty());
        assert_eq!(
            parsed(&init.write),
            [answered(
                "c1",
                json!({"jsonrpc": "2.0", "id": 0, "result": {"protocolVersion": "2025-11-25",
                "capabilities": {"tools": {}}, "serverInfo": {"name": "yoke", "version": "1"}}})
            )]
        );
        let note = talk.read(&ask(
            "c2",
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        ));
        assert_eq!(
            parsed(&note.write),
            [answered(
                "c2",
                json!({"jsonrpc": "2.0", "id": 0, "result": {}})
            )]
        );
        let list = talk.read(&ask(
            "c3",
            json!({"method": "tools/list", "jsonrpc": "2.0", "id": 1}),
        ));
        assert_eq!(
            parsed(&list.write),
            [answered(
                "c3",
                json!({"jsonrpc": "2.0", "id": 1, "result": {"tools": [
                {"name": "whoami", "description": "Who you are.", "inputSchema": {"type": "object", "properties": {}}}]}})
            )]
        );
        // A call is the caller's to answer.
        let call = talk.read(&ask("c4", json!({"method": "tools/call", "params": {"name": "whoami", "arguments": {}}, "jsonrpc": "2.0", "id": 2})));
        assert_eq!(
            call.events,
            [Event::Call {
                id: "c4".into(),
                tool: "whoami".into(),
                args: Default::default()
            }]
        );
        assert!(call.write.is_empty());
        assert_eq!(
            parsed(&talk.answer("c4", Ok(r#"{"agent":"a1"}"#.into()))),
            [answered(
                "c4",
                json!({"jsonrpc": "2.0", "id": 2, "result": {
                "content": [{"type": "text", "text": "{\"agent\":\"a1\"}"}], "isError": false}})
            )]
        );
        // Answered once.
        assert!(talk.answer("c4", Ok("again".into())).is_empty());
        // A tool it wasn't offered is refused here, without the caller.
        let other = talk.read(&ask("c5", json!({"method": "tools/call", "params": {"name": "rm", "arguments": {}}, "jsonrpc": "2.0", "id": 3})));
        assert!(other.events.is_empty());
        assert_eq!(
            parsed(&other.write),
            [answered(
                "c5",
                json!({"jsonrpc": "2.0", "id": 3, "result": {
                "content": [{"type": "text", "text": "\"rm\" isn't a tool here."}], "isError": true}})
            )]
        );
        // A second call under an id still in flight is refused, and the first keeps its answer.
        talk.read(&ask("c7", json!({"method": "tools/call", "params": {"name": "whoami", "arguments": {}}, "jsonrpc": "2.0", "id": 5})));
        let again = talk.read(&ask("c7", json!({"method": "tools/call", "params": {"name": "whoami", "arguments": {}}, "jsonrpc": "2.0", "id": 6})));
        assert!(again.events.is_empty());
        assert_eq!(
            parsed(&again.write),
            [answered(
                "c7",
                json!({"jsonrpc": "2.0", "id": 6, "error": {
                "code": -32600, "message": "that request id is already in flight"}})
            )]
        );
        assert_eq!(
            parsed(&talk.answer("c7", Ok("first".into()))),
            [answered(
                "c7",
                json!({"jsonrpc": "2.0", "id": 5, "result": {
                "content": [{"type": "text", "text": "first"}], "isError": false}})
            )]
        );
        // A failed call says why.
        talk.read(&ask("c6", json!({"method": "tools/call", "params": {"name": "whoami", "arguments": {}}, "jsonrpc": "2.0", "id": 4})));
        assert_eq!(
            parsed(&talk.answer("c6", Err("no".into()))),
            [answered(
                "c6",
                json!({"jsonrpc": "2.0", "id": 4, "result": {
                "content": [{"type": "text", "text": "no"}], "isError": true}})
            )]
        );
    }

    #[test]
    fn an_agent_offered_no_tools_opens_as_before() {
        let d = tempfile::tempdir().unwrap();
        let want = Want {
            id: "a1",
            name: "Atlas",
            folder: d.path(),
            model: None,
            effort: None,
            resume: None,
            access: Access::Ask,
            tools: &[],
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
        };
        assert_eq!(
            parsed(&Claude.protocol(&want).open()),
            [
                json!({"type": "control_request", "request_id": "open", "request": {"subtype": "initialize"}})
            ]
        );
    }
}
