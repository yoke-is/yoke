//! The Board's own writes to a project that moved to its server. bd there refuses writes, so each
//! goes to the server, and the caller then brings the bd copy up to date (`beads::catch_up`). Each ask
//! carries a request id (`Project::ask`), so one whose answer was lost runs once when sent again.

use super::{Refusal, Server};
use crate::beads::{NewKind, Write};
use crate::bridge::BridgeError;
use serde_json::{json, Value};

/// How many times a change worked out from what the task held is tried when someone else changed
/// the task first.
const TRIES: usize = 3;

pub fn priority(server: &dyn Server, id: &str, priority: u8) -> Result<(), BridgeError> {
    patch(server, id, json!({ "priority": priority }))
}

/// Adds an open task with `labels` on it from the start; returns the id the server gave it. An ask
/// the server didn't refuse in so many words may have been taken, so it is `Unconfirmed`.
pub fn add_labelled(
    server: &dyn Server,
    title: &str,
    words: &str,
    labels: &[&str],
) -> Result<String, BridgeError> {
    let body = json!({ "title": title, "description": words, "labels": labels });
    let made = server.ask("POST", "/tasks", Some(body)).map_err(|r| {
        if r.code.is_some() || r.why == super::SIGN_IN_AGAIN {
            BridgeError::Refused(self::words(r))
        } else {
            BridgeError::Unconfirmed(r.why)
        }
    })?;
    made["id"].as_str().map(str::to_string).ok_or_else(|| {
        BridgeError::Unconfirmed("the project server didn't say what it added".into())
    })
}

/// Adds an open task or epic called `title`; returns the id the server gave it. An ask whose
/// answer never came is `Unconfirmed`: a second one carries a new request id, so it could add two.
pub fn create(server: &dyn Server, kind: NewKind, title: &str) -> Result<String, BridgeError> {
    let made = server
        .ask(
            "POST",
            "/tasks",
            Some(json!({ "title": title, "issue_type": kind.name() })),
        )
        .map_err(not_done)?;
    made["id"].as_str().map(str::to_string).ok_or_else(|| {
        BridgeError::Unconfirmed("the project server didn't say what it added".into())
    })
}

/// Applies `w`, as `beads::write` would to bd, to task `id`. `w` was checked by then.
pub fn write(server: &dyn Server, id: &str, w: &Write) -> Result<(), BridgeError> {
    match w {
        Write::Title { title } => patch(server, id, json!({ "title": title.trim() })),
        Write::Comment { text } => server
            .ask(
                "POST",
                &format!("{}/comments", path(id)),
                Some(json!({ "text": text.trim() })),
            )
            .map(drop)
            .map_err(not_done),
        Write::Status { status } if status == "blocked" => patch(
            server,
            id,
            json!({ "status": status, "close_reason": null }),
        ),
        // Any other status settles whatever the task asked of a person, as bd's writes do.
        Write::Status { .. } | Write::Reopen | Write::Close { .. } => {
            // Judged on the task `if_seq` then holds the write to, so no change slips in between.
            let moved_on = std::cell::RefCell::new(None);
            change(server, id, |task| {
                let status = task["status"].as_str().unwrap_or_default();
                match w.still_applies(status, task["close_reason"].as_str()) {
                    Ok(true) => {}
                    Ok(false) => return None,
                    Err(e) => {
                        moved_on.replace(Some(e));
                        return None;
                    }
                }
                let mut body = json!({ "status": w.status() });
                match w {
                    Write::Close { reason } => body["close_reason"] = json!(reason.trim()),
                    // As bd does: a task that isn't closed has no reason it was.
                    _ if w.status() != Some("closed") => body["close_reason"] = Value::Null,
                    _ => {}
                }
                let labels = labels(task);
                if labels.iter().any(|l| l == "needs-you") {
                    body["labels"] = json!(labels
                        .into_iter()
                        .filter(|l| l != "needs-you")
                        .collect::<Vec<_>>());
                }
                Some(body)
            })?;
            moved_on.into_inner().map_or(Ok(()), Err)
        }
        Write::Label { label: l } => label(server, id, l, true),
        Write::Rank { rank } => change(server, id, |task| {
            let mut metadata = task["metadata"].as_object().cloned().unwrap_or_default();
            match rank {
                Some(n) => {
                    metadata.insert("rank".into(), json!(n));
                }
                None => {
                    metadata.remove("rank")?;
                }
            }
            Some(json!({ "metadata": metadata }))
        }),
        Write::Assignee { assignee } => patch(
            server,
            id,
            json!({ "assignee": Some(assignee.trim()).filter(|a| !a.is_empty()) }),
        ),
    }
}

/// Puts `label` on task `id`, or takes it off, keeping any other label someone gives it meanwhile.
pub fn label(server: &dyn Server, id: &str, label: &str, on: bool) -> Result<(), BridgeError> {
    change(server, id, |task| {
        let mut labels = labels(task);
        if labels.iter().any(|l| l == label) == on {
            return None;
        }
        if on {
            labels.push(label.to_string());
        } else {
            labels.retain(|l| l != label);
        }
        Some(json!({ "labels": labels }))
    })
}

/// Gives task `id` to `to` only while the server still has it as an open task (not an epic) with
/// `from`; says whether it did. A task the server no longer has isn't handed over.
pub fn hand_over(server: &dyn Server, id: &str, from: &str, to: &str) -> Result<bool, BridgeError> {
    let handed = std::cell::Cell::new(false);
    let changed = change_or_refusal(server, id, |task| {
        handed.set(
            task["assignee"] == from && task["status"] != "closed" && task["issue_type"] != "epic",
        );
        handed.get().then(|| json!({ "assignee": to }))
    });
    match changed {
        Err(Unchanged::Read(r) | Unchanged::Write(r)) if r.code.as_deref() == Some("no_task") => {
            Ok(false)
        }
        Err(why) => Err(why.into()),
        Ok(()) => Ok(handed.get()),
    }
}

/// The project's memories as bd would print them (`bd memories --json`): key to text.
pub fn memories(server: &dyn Server) -> Result<String, String> {
    let saved = server.ask("GET", "/memories", None).map_err(words)?;
    let map: serde_json::Map<String, Value> = saved["memories"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|m| Some((m["key"].as_str()?.to_string(), m["text"].clone())))
        .collect();
    Ok(Value::Object(map).to_string())
}

/// Saves `text` under `key`, or forgets the memory under `key` when `text` is none, as the person
/// signed in.
pub fn remember(server: &dyn Server, key: &str, text: Option<&str>) -> Result<(), String> {
    super::remember(server, &crate::store::new_id(), None, key, text).map_err(|r| r.why)
}

fn path(id: &str) -> String {
    format!("/tasks/{id}")
}

fn patch(server: &dyn Server, id: &str, body: Value) -> Result<(), BridgeError> {
    server
        .ask("PATCH", &path(id), Some(body))
        .map(drop)
        .map_err(not_done)
}

/// Changes task `id` as `next` works it out from the task as the server holds it, only while that
/// is still its newest change, so a label someone adds meanwhile isn't lost. `next` answers none
/// when there is nothing to change.
fn change(
    server: &dyn Server,
    id: &str,
    next: impl Fn(&Value) -> Option<Value>,
) -> Result<(), BridgeError> {
    Ok(change_or_refusal(server, id, next)?)
}

const KEPT_CHANGING: &str =
    "Someone else kept changing this task at the same time. Try again in a moment.";

/// Why [`change_or_refusal`] didn't change a task.
enum Unchanged {
    /// The task couldn't be read, so no change was sent.
    Read(Refusal),
    Write(Refusal),
    /// Someone else kept changing it.
    Kept,
}

impl From<Unchanged> for BridgeError {
    fn from(why: Unchanged) -> BridgeError {
        match why {
            Unchanged::Read(r) => BridgeError::Refused(words(r)),
            Unchanged::Write(r) => not_done(r),
            Unchanged::Kept => BridgeError::Refused(KEPT_CHANGING.into()),
        }
    }
}

/// [`change`], failing with what went wrong and at which step.
fn change_or_refusal(
    server: &dyn Server,
    id: &str,
    next: impl Fn(&Value) -> Option<Value>,
) -> Result<(), Unchanged> {
    for _ in 0..TRIES {
        let task = server
            .ask("GET", &path(id), None)
            .map_err(Unchanged::Read)?["task"]
            .take();
        let Some(mut body) = next(&task) else {
            return Ok(());
        };
        body["if_seq"] = task["seq"].clone();
        match server.ask("PATCH", &path(id), Some(body)) {
            Err(r) if r.code.as_deref() == Some("changed") => continue,
            done => return done.map(drop).map_err(Unchanged::Write),
        }
    }
    Err(Unchanged::Kept)
}

fn labels(task: &Value) -> Vec<String> {
    task["labels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|l| l.as_str().map(str::to_string))
        .collect()
}

/// A write the server refused, or `Unconfirmed` when it may have made it all the same.
fn not_done(r: Refusal) -> BridgeError {
    if r.maybe_done() {
        BridgeError::Unconfirmed(r.why)
    } else {
        BridgeError::Refused(words(r))
    }
}

/// What to tell the person about a write the server didn't take. A refusal that names no code is
/// Yoke's own words, shown as they are: there was no sign-in to send, the server didn't take the
/// sign-in, it couldn't be reached, or its answer couldn't be read. A code is the relay's, so each
/// one gets words here and none reaches the person as it is.
pub(crate) fn words(r: Refusal) -> String {
    let Some(code) = r.code.as_deref() else {
        return r.why;
    };
    match code {
        "tasks_not_here" => "This project's tasks aren't on its server yet.",
        "viewer" => "Viewers can't change this project's tasks.",
        "no_task" => "The project server has no such task.",
        "not_member" => "You're no longer in this project on its server.",
        "host_only" | "owner_only" => "Only the project's owner can change that.",
        "no_change" => "There was nothing for the project server to change.",
        "not_found" => "The project server doesn't take that change. Update Yoke, then try again.",
        code if code.starts_with("bad_") => "The project server can't take that change.",
        // `id_used`, `changed` and any code added later.
        _ => "The project server didn't take that change. Try again in a moment.",
    }
    .into()
}
