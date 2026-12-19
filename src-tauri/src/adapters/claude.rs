//! Claude Code, as `claude -p` with a JSON message per line each way. Portions ported from
//! Kitchen (Apache-2.0, see `NOTICE-kitchen`).

use super::{Access, Adapter, Event, Launch, Outcome, Spec, Step};
use serde_json::{json, Value};

const UNSET: &[&str] = &[
    "CLAUDECODE",
    "CLAUDE_CODE_CHILD_SESSION",
    "CLAUDE_CODE_PARENT_SESSION_ID",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_CODE_SESSION_KIND",
    "CLAUDE_CODE_SESSION_NAME",
    "CLAUDE_CODE_MESSAGING_SOCKET",
    "CLAUDE_CODE_MESSAGING_TOKEN",
];

const OPEN: &str = "open";

pub struct Claude {
    spec: Spec,
    session: Option<String>,
    /// This turn was told to end, so an error is how it ended, not a failure.
    interrupted: bool,
}

impl Claude {
    pub fn new(spec: Spec) -> Claude {
        Claude {
            spec,
            session: None,
            interrupted: false,
        }
    }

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

impl Adapter for Claude {
    fn launch(&self) -> Launch {
        let mut args: Vec<&str> = vec![
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--disallowedTools",
            "AskUserQuestion",
        ];
        args.extend_from_slice(match self.spec.access {
            Access::Folder => &[
                "--restricted",
                "--strict-mcp-config",
                "--permission-mode",
                "acceptEdits",
            ],
            Access::Auto => &["--permission-mode", "auto"],
            Access::Full => &["--dangerously-skip-permissions"],
        });
        for (flag, value) in [
            ("--model", &self.spec.model),
            ("--resume", &self.spec.resume),
        ] {
            if let Some(value) = value {
                args.extend([flag, value]);
            }
        }
        Launch {
            program: "claude",
            args: args.into_iter().map(String::from).collect(),
            unset: UNSET,
        }
    }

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

    fn read(&mut self, line: &str) -> Step {
        let v: Value = serde_json::from_str(line).unwrap_or_default();
        let events = match v["type"].as_str() {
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
