//! Codex, as `codex app-server` over stdio: JSON-RPC, a message per line each way. One server
//! per agent, not Codex's shared daemon, so everything an agent starts is in its own process
//! tree. Portions ported from Kitchen (Apache-2.0, see `NOTICE-kitchen`).

use super::{Access, Adapter, Event, Launch, Outcome, Spec, Step};
use serde_json::{json, Value};

const UNSET: &[&str] = &["CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID"];

const INITIALIZE: u64 = 1;
const THREAD: u64 = 2;
const TURN: u64 = 3;
const INTERRUPT: u64 = 4;

/// The permission profile of an [`Access::Folder`] agent. Codex's read-only sandbox reads the
/// whole home folder; a profile reads only what it names. `:minimal` is the system's own files,
/// and takes in the temp folders, which hold other agents' files.
const FOLDER: &str = "yoke-folder";

pub struct Codex {
    spec: Spec,
    thread: Option<String>,
    turn: Option<String>,
    /// The last thing it said this turn, and whether that was marked as its answer.
    said: (String, bool),
}

impl Codex {
    pub fn new(spec: Spec) -> Codex {
        Codex {
            spec,
            thread: None,
            turn: None,
            said: Default::default(),
        }
    }

    fn open_thread(&self) -> String {
        let mut params = match self.spec.access {
            Access::Folder => json!({
                "approvalPolicy": "never",
                "permissions": FOLDER,
                "config": {
                    format!("permissions.{FOLDER}.filesystem"): {
                        ":minimal": "read",
                        ":slash_tmp": "deny",
                        ":tmpdir": "deny",
                        ":project_roots": {".": "write"},
                    },
                    format!("permissions.{FOLDER}.network"): {"enabled": false},
                },
            }),
            Access::Auto => json!({
                "approvalPolicy": "on-request",
                "approvalsReviewer": "auto_review",
                "sandbox": "workspace-write",
            }),
            Access::Full => json!({
                "approvalPolicy": "never",
                "sandbox": "danger-full-access",
            }),
        };
        params["cwd"] = json!(self.spec.folder);
        if let Some(model) = &self.spec.model {
            params["model"] = json!(model);
        }
        match &self.spec.resume {
            Some(id) => {
                params["threadId"] = json!(id);
                params["excludeTurns"] = json!(true);
                request(THREAD, "thread/resume", params)
            }
            None => request(THREAD, "thread/start", params),
        }
    }

    fn answered(&mut self, id: u64, v: &Value) -> Step {
        let error = v.get("error");
        let mut step = Step::default();
        match (id, error) {
            (INITIALIZE, None) => {
                step.write = vec![
                    json!({"method": "initialized", "params": {}}).to_string(),
                    self.open_thread(),
                ];
            }
            (THREAD, None) => match v["result"]["thread"]["id"].as_str() {
                Some(id) => {
                    self.thread = Some(id.into());
                    step.events = vec![Event::Session(id.into()), Event::Ready];
                }
                None => step.events = vec![Event::Broken("Codex gave no thread id".into())],
            },
            // Codex's message here can quote config values, which may be secrets.
            (INITIALIZE | THREAD, Some(e)) => {
                let text = format!("Codex refused to start (error {})", e["code"]);
                step.events = vec![Event::Broken(text)];
            }
            (TURN, Some(e)) => step.events = vec![ended(Outcome::Failed, message(e))],
            // A refused interrupt means the turn just ended, which Codex reports by itself.
            _ => {}
        }
        step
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

impl Adapter for Codex {
    fn launch(&self) -> Launch {
        Launch {
            program: "codex",
            args: vec!["app-server".into()],
            unset: UNSET,
        }
    }

    fn open(&mut self) -> Vec<String> {
        let params = json!({
            "clientInfo": {"name": "yoke", "version": env!("CARGO_PKG_VERSION")},
            "capabilities": {"experimentalApi": true},
        });
        vec![request(INITIALIZE, "initialize", params)]
    }

    fn turn(&mut self, text: &str) -> Vec<String> {
        let params = json!({
            "threadId": self.thread,
            "input": [{"type": "text", "text": text}],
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

fn message(error: &Value) -> String {
    let text = error["message"].as_str();
    text.unwrap_or("Codex gave no reason").into()
}

fn ended(outcome: Outcome, text: String) -> Event {
    Event::TurnEnded { outcome, text }
}
