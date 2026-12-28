// Adapted from kitchen's `src/codex.rs` (https://github.com/plow-pbc/kitchen, commit
// c57def181a3c5e33d30e038e96dfc87331bd80d1), Copyright 2026 The Plow Collective, Inc.
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-kitchen.
//
// Changes from upstream: kept the sign-in check, the requests that open a thread and run a turn,
// and how a turn's answer is read; one server per agent over stdio instead of Codex's shared
// daemon, so everything an agent starts is in its own process tree; every thread runs under a
// permission profile limited to its folder; and the caller's own tools are declared on the thread.

//! Codex, as `codex app-server`: JSON-RPC, a message per line each way.

use super::{status, Access, Adapter, Event, Launch, Outcome, Protocol, Ran, Step, Tool, Want};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const INITIALIZE: u64 = 1;
const CONFIG: u64 = 2;
const THREAD: u64 = 3;
const TURN: u64 = 4;
const INTERRUPT: u64 = 5;

/// The permission profile every agent runs under. Codex's read-only sandbox reads the whole home
/// folder; a profile reads only what it names. `:minimal` is the system's own files, and takes in
/// the temp folders, which hold other agents' files.
const PROFILE: &str = "yoke-folder";

/// What Codex sets for the commands it runs. A node started from one of them would hand its
/// session, and its sandbox's limits, to every Codex agent it starts.
const OUTER_SESSION: &[&str] = &[
    "CODEX_SESSION_ID",
    "CODEX_THREAD_ID",
    "CODEX_TOOL_CALL_ID",
    "CODEX_SANDBOX",
    "CODEX_SANDBOX_NETWORK_DISABLED",
];

pub struct Codex;

impl Adapter for Codex {
    fn name(&self) -> &'static str {
        "codex"
    }

    /// Refuses only what is certain: Codex missing, or its own word that it isn't signed in.
    fn check(&self, path: &str) -> Result<(), String> {
        let mut command = Command::new("codex");
        command.env("PATH", path).args(["login", "status"]);
        match status(command, Duration::from_secs(30)) {
            Ok(Ran::Done(false, said)) if said.contains("Not logged in") => {
                Err("Codex isn't signed in on this Mac.".into())
            }
            Ok(Ran::Missing) => Err("Codex isn't installed on this Mac's PATH.".into()),
            _ => Ok(()),
        }
    }

    fn launch(&self, _: &Path, want: &Want) -> Result<Launch, String> {
        let cant: Vec<&str> = [
            (want.bare, "a bare session"),
            (want.system.is_some(), "a system prompt"),
            (want.partial, "partial text"),
            (want.unsaved, "a conversation it doesn't save"),
        ]
        .into_iter()
        .filter_map(|(asked, what)| asked.then_some(what))
        .collect();
        if !cant.is_empty() {
            return Err(format!(
                "Yoke's Codex adapter can't do this yet: {}.",
                cant.join(", ")
            ));
        }
        Ok(Launch {
            program: "codex".into(),
            args: vec!["app-server".into()],
            env_remove: OUTER_SESSION.iter().map(|v| v.to_string()).collect(),
            ..Launch::default()
        }
        .on(want.login))
    }

    fn protocol(&self, want: &Want) -> Box<dyn Protocol> {
        Box::new(Talk {
            folder: want.folder.into(),
            model: want.model.map(String::from),
            effort: want.effort.map(String::from),
            resume: want.resume.map(String::from),
            access: want.access,
            tools: want.tools.to_vec(),
            calls: Default::default(),
            thread: None,
            turn: None,
            said: Default::default(),
        })
    }
}

struct Talk {
    folder: PathBuf,
    model: Option<String>,
    effort: Option<String>,
    resume: Option<String>,
    access: Access,
    tools: Vec<Tool>,
    /// The JSON-RPC id of each tool call not yet answered, a number or text, by its text.
    calls: std::collections::HashMap<String, Value>,
    thread: Option<String>,
    turn: Option<String>,
    /// The last thing it said this turn, and whether that was marked as its answer.
    said: (String, bool),
}

impl Talk {
    /// Open the thread, limited to its folder: read-only at [`Access::Ask`], writable at
    /// [`Access::Edit`]; at [`Access::Bypass`], with no sandbox at all. `config` is the person's
    /// own, as `config/read` with the folder as `cwd` gives it: their config merged with a
    /// trusted folder's `.codex/config.toml`, so it names the folder's tool servers too. The
    /// sandbox covers commands only, so each tool server in it is turned off, with apps
    /// and plugins, which add more, and hooks, which an agent could write into its folder for a
    /// later one to run.
    fn open_thread(&self, config: &Value) -> String {
        let servers = config["mcp_servers"].as_object().into_iter().flatten();
        let off: Map<String, Value> = servers
            .map(|(name, _)| (name.clone(), json!({"enabled": false})))
            .collect();
        let mut config = json!({
            "mcp_servers": off,
            "features.apps": false,
            "features.plugins": false,
            "features.hooks": false,
        });
        let mut params = json!({"cwd": self.folder, "approvalPolicy": "never"});
        if self.access == Access::Bypass {
            // Codex takes a sandbox or a profile: this one runs commands as the person does.
            params["sandbox"] = json!("danger-full-access");
        } else {
            let roots = if self.access == Access::Ask {
                "read"
            } else {
                "write"
            };
            params["permissions"] = json!(PROFILE);
            config["default_permissions"] = json!(PROFILE);
            config[format!("permissions.{PROFILE}.filesystem")] = json!({
                ":minimal": "read",
                ":slash_tmp": "deny",
                ":tmpdir": "deny",
                ":project_roots": {".": roots},
            });
            config[format!("permissions.{PROFILE}.network")] = json!({"enabled": false});
        }
        params["config"] = config;
        if let Some(model) = &self.model {
            params["model"] = json!(model);
        }
        match &self.resume {
            Some(id) => {
                params["threadId"] = json!(id);
                params["excludeTurns"] = json!(true);
                // Codex keeps a thread's tools with it, and takes none here.
                request(THREAD, "thread/resume", params)
            }
            None => {
                if !self.tools.is_empty() {
                    params["dynamicTools"] = self.tools.iter().map(declared).collect();
                }
                request(THREAD, "thread/start", params)
            }
        }
    }

    fn answered(&mut self, id: u64, v: &Value) -> Step {
        let error = v.get("error");
        let mut step = Step::default();
        match (id, error) {
            (INITIALIZE, None) => {
                step.write = vec![
                    json!({"method": "initialized", "params": {}}).to_string(),
                    request(CONFIG, "config/read", json!({"cwd": self.folder})),
                ];
            }
            (CONFIG, None) if v["result"]["config"].is_object() => {
                step.write = vec![self.open_thread(&v["result"]["config"])];
            }
            // Without it there is no telling which tool servers to turn off.
            (CONFIG, None) => {
                step.events = vec![Event::Broken("Codex didn't give its settings".into())];
            }
            (THREAD, None) => match v["result"]["thread"]["id"].as_str() {
                Some(id) => {
                    self.thread = Some(id.into());
                    step.events = vec![Event::Session(id.into()), Event::Ready];
                }
                None => step.events = vec![Event::Broken("Codex gave no thread id".into())],
            },
            // Codex's message here can quote config values, which may be secrets.
            (INITIALIZE | CONFIG | THREAD, Some(e)) => {
                let text = format!("Codex refused to start (error {})", e["code"]);
                step.events = vec![Event::Broken(text)];
            }
            (TURN, Some(e)) => step.events = vec![ended(Outcome::Failed, message(e))],
            // A refused interrupt means the turn just ended, which Codex reports by itself.
            _ => {}
        }
        step
    }

    /// Codex asks its client to run one of the tools it declared; the caller answers.
    fn called(&mut self, id: &Value, params: &Value) -> Step {
        let tool = params["tool"].as_str().unwrap_or_default();
        if !self.tools.iter().any(|t| t.name == tool) {
            let why = Err(format!("{tool:?} isn't a tool here."));
            return Step {
                events: Vec::new(),
                write: vec![tool_response(id, why)],
            };
        }
        let call = id.as_str().map_or_else(|| id.to_string(), String::from);
        self.calls.insert(call.clone(), id.clone());
        Step {
            events: vec![Event::Call {
                id: call,
                tool: tool.into(),
                args: params["arguments"].as_object().cloned().unwrap_or_default(),
            }],
            write: Vec::new(),
        }
    }

    /// Codex asks its client what to allow. No person is here to ask, so the answer is no.
    fn asked(&self, id: &Value, method: &str, params: &Value) -> Step {
        let answer = match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                json!({"id": id, "result": {"decision": "decline"}})
            }
            _ => json!({"id": id, "error": {"code": -32601, "message": "not supported"}}),
        };
        let what = params["command"].as_str().unwrap_or(method);
        Step {
            events: vec![Event::Refused(what.into())],
            write: vec![answer.to_string()],
        }
    }

    fn told(&mut self, method: &str, params: &Value) -> Vec<Event> {
        // A subagent has a thread of its own on the same connection.
        if self.thread.is_none() || params["threadId"].as_str() != self.thread.as_deref() {
            return Vec::new();
        }
        match method {
            "turn/started" => {
                self.turn = params["turn"]["id"].as_str().map(String::from);
                self.said = Default::default();
                vec![Event::TurnStarted]
            }
            "item/completed" if params["item"]["type"] == "agentMessage" => {
                let item = &params["item"];
                let text = item["text"].as_str().unwrap_or("").to_string();
                let answer = item["phase"] == "final_answer";
                if answer || !self.said.1 {
                    self.said = (text.clone(), answer);
                }
                vec![Event::Text(text)]
            }
            "turn/completed" => {
                self.turn = None;
                let (said, _) = std::mem::take(&mut self.said);
                let turn = &params["turn"];
                vec![match turn["status"].as_str() {
                    Some("completed") => ended(Outcome::Completed, said),
                    Some("interrupted") => ended(Outcome::Interrupted, said),
                    _ => ended(Outcome::Failed, message(&turn["error"])),
                }]
            }
            _ => Vec::new(),
        }
    }
}

impl Protocol for Talk {
    fn open(&mut self) -> Vec<String> {
        let params = json!({
            "clientInfo": {"name": "yoke", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi": true},
        });
        vec![request(INITIALIZE, "initialize", params)]
    }

    fn answer(&mut self, id: &str, reply: Result<String, String>) -> Vec<String> {
        // Answered once: a second answer, or one to a call it never made, has nowhere to go.
        let call = self.calls.remove(id);
        call.map(|id| tool_response(&id, reply))
            .into_iter()
            .collect()
    }

    fn turn(&mut self, text: &str) -> Vec<String> {
        let params = json!({
            "threadId": self.thread,
            "input": [{"type": "text", "text": text}],
            "effort": self.effort,
        });
        vec![request(TURN, "turn/start", params)]
    }

    fn interrupt(&mut self) -> Vec<String> {
        let params = json!({"threadId": self.thread, "turnId": self.turn});
        vec![request(INTERRUPT, "turn/interrupt", params)]
    }

    fn read(&mut self, line: &str) -> Step {
        let v: Value = serde_json::from_str(line).unwrap_or_default();
        match (v.get("id"), v["method"].as_str()) {
            (Some(id), Some("item/tool/call")) => self.called(id, &v["params"]),
            (Some(id), Some(method)) => self.asked(id, method, &v["params"]),
            (Some(id), None) => self.answered(id.as_u64().unwrap_or(0), &v),
            (None, Some(method)) => Step {
                events: self.told(method, &v["params"]),
                write: Vec::new(),
            },
            (None, None) => Step::default(),
        }
    }
}

fn request(id: u64, method: &str, params: Value) -> String {
    json!({"id": id, "method": method, "params": params}).to_string()
}

/// A caller's tool as `thread/start` takes it.
fn declared(t: &Tool) -> Value {
    let input: Value = serde_json::from_str(t.input).unwrap_or(json!({"type": "object"}));
    json!({"type": "function", "name": t.name, "description": t.description, "inputSchema": input})
}

/// The answer to Codex's `item/tool/call` request `id`.
fn tool_response(id: &Value, reply: Result<String, String>) -> String {
    let success = reply.is_ok();
    let text = reply.unwrap_or_else(|e| e);
    json!({"id": id, "result": {"contentItems": [{"type": "inputText", "text": text}], "success": success}})
        .to_string()
}

fn message(error: &Value) -> String {
    let text = error["message"].as_str();
    text.unwrap_or("Codex gave no reason").into()
}

fn ended(outcome: Outcome, text: String) -> Event {
    Event::TurnEnded { outcome, text }
}
