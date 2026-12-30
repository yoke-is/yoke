use super::*;
use std::cell::{Cell, RefCell};

/// The project server's rules for an import, its log and its tasks, in memory.
#[derive(Default)]
pub(crate) struct Fake {
    staged: RefCell<Vec<Value>>,
    staged_memories: RefCell<Vec<Value>>,
    /// The id of the import the batches started, which its finish must name.
    run: RefCell<Option<String>>,
    runs: Cell<u32>,
    tasks: RefCell<Vec<Value>>,
    memories: RefCell<Vec<Value>>,
    events: RefCell<Vec<Value>>,
    moved: Cell<bool>,
    /// Damages what `GET /import` reads back.
    pub(crate) spoil: Cell<bool>,
    /// Takes nothing more, as when the network goes half way.
    offline: Cell<bool>,
    /// Finishes, and loses the answer.
    lose_answer: Cell<bool>,
    /// The code every write is refused with.
    refusing: RefCell<Option<String>>,
    /// How many more changes someone else makes to a task just before a change made from what it
    /// held reaches it.
    races: Cell<u32>,
}

impl Fake {
    pub(crate) fn change(&self, id: &str, fields: Value) {
        let mut tasks = self.tasks.borrow_mut();
        let seq = self.events.borrow().len() as u64 + 1;
        let at = match tasks.iter().position(|t| t["id"] == id) {
            Some(at) => at,
            None => {
                tasks.push(json!({ "id": id, "created_at": "2026-12-03T00:00:00Z", "created_by": "user_ada", "assignee": null, "labels": [], "parent": null, "dependencies": [] }));
                tasks.len() - 1
            }
        };
        for (k, v) in fields.as_object().unwrap() {
            tasks[at][k] = v.clone();
        }
        tasks[at]["seq"] = json!(seq);
        self.events
            .borrow_mut()
            .push(json!({ "seq": seq, "kind": "task", "ref": id, "data": fields }));
    }

    /// Refuses every write from now on with `code`, as the relay names its refusals.
    pub(crate) fn refuse(&self, code: &str) {
        *self.refusing.borrow_mut() = Some(code.into());
    }

    /// Has someone else change a task `n` times, each just before one of the next changes made
    /// from what the task held reaches it.
    pub(crate) fn race(&self, n: u32) {
        self.races.set(n);
    }

    /// Task `id` as the server holds it, with its newest change's seq.
    pub(crate) fn task(&self, id: &str) -> Value {
        let tasks = self.tasks.borrow();
        tasks
            .iter()
            .find(|t| t["id"] == id)
            .cloned()
            .unwrap_or_default()
    }

    /// The texts of task `id`'s comments, oldest first.
    pub(crate) fn comments(&self, id: &str) -> Vec<String> {
        let comments = self.about("comment", Some(id));
        comments
            .iter()
            .map(|c| c["data"]["text"].as_str().unwrap().to_string())
            .collect()
    }

    /// The memories the server holds, key to text.
    pub(crate) fn memories(&self) -> BTreeMap<String, String> {
        let memories = self.memories.borrow();
        let text = |m: &Value| m["text"].as_str().unwrap().to_string();
        memories
            .iter()
            .map(|m| (m["key"].as_str().unwrap().to_string(), text(m)))
            .collect()
    }

    /// Saves a memory, or forgets it without `text`.
    pub(crate) fn remember(&self, key: &str, text: Option<&str>) {
        let seq = self.events.borrow().len() + 1;
        let mut memories = self.memories.borrow_mut();
        memories.retain(|m| m["key"] != key);
        memories.extend(text.map(|t| json!({ "key": key, "seq": seq, "text": t })));
        self.events
            .borrow_mut()
            .push(json!({ "seq": seq, "kind": "memory", "ref": key, "data": { "text": text } }));
    }

    fn about(&self, kind: &str, id: Option<&str>) -> Vec<Value> {
        let is = |e: &&Value| e["kind"] == kind && id.is_none_or(|id| e["ref"] == id);
        self.events.borrow().iter().filter(is).cloned().collect()
    }

    fn comment(&self, id: &str, by: Value, data: Value) {
        let seq = self.events.borrow().len() + 1;
        let mut event = json!({ "seq": seq, "at": 1_796_342_400_500_u64, "kind": "comment", "ref": id, "data": data });
        event
            .as_object_mut()
            .unwrap()
            .extend(by.as_object().unwrap().clone());
        self.events.borrow_mut().push(event);
    }
}

/// A first import, with why it didn't go through.
fn import(bd: &Bd, server: &dyn Server) -> Result<Moved, String> {
    super::import(bd, server, false).map_err(|f| match f {
        Failed::Unmoved { why, .. } => why,
        end => format!("{end:?}"),
    })
}

/// A server that makes every write and answers it with something Yoke can't read.
pub(crate) struct Unread(pub std::rc::Rc<Fake>);

impl Server for Unread {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let said = self.0.ask(method, path, body)?;
        if method == "GET" {
            return Ok(said);
        }
        Err(Refusal {
            code: None,
            why: UNREAD_WRITE.into(),
        })
    }
}

/// A server that gives no answer to a read (`reads`) or to a write, after the first `answers`.
pub(crate) struct Silent {
    pub server: std::rc::Rc<Fake>,
    pub reads: bool,
    pub answers: std::cell::Cell<u32>,
}

impl Server for Silent {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if (method == "GET") == self.reads {
            if let Some(left) = self.answers.get().checked_sub(1) {
                self.answers.set(left);
                return self.server.ask(method, path, body);
            }
            return Err(Refusal {
                code: None,
                why: "Yoke can't reach the project server: timed out.".into(),
            });
        }
        self.server.ask(method, path, body)
    }
}

impl Server for Fake {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let refuse = |code: &str| {
            Err(Refusal {
                code: Some(code.into()),
                why: code.into(),
            })
        };
        if path.starts_with("/import") && self.moved.get() {
            return refuse("tasks_on_server");
        }
        if method != "GET" && !path.starts_with("/import") {
            if let Some(code) = self.refusing.borrow().clone() {
                return refuse(&code);
            }
        }
        let after = |name: &str| {
            path.split_once(name)
                .map(|(_, n)| n.parse::<usize>().unwrap())
        };
        let count = || {
            let staged = self.staged.borrow();
            let comments: usize = staged
                .iter()
                .map(|t| t["comments"].as_array().unwrap().len())
                .sum();
            json!({ "tasks": staged.len(), "comments": comments, "memories": self.staged_memories.borrow().len() })
        };
        match (method, path.split('?').next().unwrap()) {
            ("POST", "/import") => {
                let body = body.unwrap();
                if body["first"] == true {
                    self.staged.borrow_mut().clear();
                    self.staged_memories.borrow_mut().clear();
                    self.run.take();
                }
                if self.run.borrow().is_none() {
                    self.runs.set(self.runs.get() + 1);
                    *self.run.borrow_mut() = Some(format!("run-{}", self.runs.get()));
                }
                for (held, name) in [(&self.staged, "tasks"), (&self.staged_memories, "memories")] {
                    let sent = body[name].as_array().cloned().unwrap_or_default();
                    assert!(sent.len() <= BATCH_TASKS);
                    held.borrow_mut().extend(sent);
                }
                let mut held = count();
                held["import"] = json!(*self.run.borrow());
                Ok(held)
            }
            ("GET", "/import") if self.staged.borrow().is_empty() => {
                Ok(json!({ "tasks": [], "memories": *self.staged_memories.borrow(), "next": null }))
            }
            ("GET", "/import") => {
                if self.offline.get() {
                    return Err(Refusal {
                        code: None,
                        why: "offline".into(),
                    });
                }
                let at = after("after=").unwrap();
                let staged = self.staged.borrow();
                let mut page: Vec<Value> = staged.iter().skip(at).take(1).cloned().collect();
                if self.spoil.get() {
                    page[0]["title"] = json!("Something else");
                }
                let next = if at + 1 < staged.len() {
                    json!(at + 1)
                } else {
                    Value::Null
                };
                let mut answer = json!({ "tasks": page, "next": next });
                if next.is_null() {
                    answer["memories"] = json!(*self.staged_memories.borrow());
                }
                Ok(answer)
            }
            ("POST", "/import/finish") => {
                // As relay/src/projectLog.ts finishImport: a refused finish leaves the import as it was.
                let body = body.unwrap();
                let run = self.run.borrow().clone();
                if run.is_none() || body["import"] != json!(run) {
                    return refuse("import_unknown");
                }
                let held = count();
                if body["tasks"] != held["tasks"]
                    || body["comments"] != held["comments"]
                    || body["memories"] != held["memories"]
                {
                    return refuse("import_differs");
                }
                self.run.take();
                for mut t in self.staged.take() {
                    let id = t["id"].as_str().unwrap().to_string();
                    let comments = t.as_object_mut().unwrap().remove("comments").unwrap();
                    self.change(&id, t);
                    for mut c in comments.as_array().unwrap().clone() {
                        c["imported"] = json!(true);
                        self.comment(&id, json!({ "by": "user_host" }), c);
                    }
                }
                for m in self.staged_memories.take() {
                    self.remember(m["key"].as_str().unwrap(), m["text"].as_str());
                }
                self.moved.set(true);
                if self.lose_answer.get() {
                    return Err(Refusal {
                        code: None,
                        why: "lost".into(),
                    });
                }
                let mut done = held;
                done["seq"] = json!(self.events.borrow().len());
                Ok(done)
            }
            ("GET", "/members") => Ok(json!({ "members": [{ "id": "user_ada", "name": "Ada" }] })),
            ("GET", "/tasks") => {
                let mut comments = BTreeMap::<String, usize>::new();
                for e in self.about("comment", None) {
                    *comments
                        .entry(e["ref"].as_str().unwrap().into())
                        .or_default() += 1;
                }
                Ok(json!({ "tasks": *self.tasks.borrow(), "comments": comments }))
            }
            ("GET", "/memories") => Ok(json!({ "memories": *self.memories.borrow() })),
            // As relay/src/projectLog.ts task(): a task it doesn't have is refused.
            ("GET", one) if one.starts_with("/tasks/") => {
                let id = one.strip_prefix("/tasks/");
                let task = self.task(id.unwrap());
                if task.is_null() {
                    return refuse("no_task");
                }
                Ok(
                    json!({ "task": task, "changes": self.about("task", id), "comments": self.about("comment", id) }),
                )
            }
            // As relay/src/projectLog.ts changeTask, comment and remember.
            ("PATCH", one) if one.starts_with("/tasks/") => {
                let id = one.strip_prefix("/tasks/").unwrap();
                let mut body = body.unwrap();
                let if_seq = body.as_object_mut().unwrap().remove("if_seq");
                body.as_object_mut().unwrap().remove("id");
                if self.task(id).is_null() {
                    return refuse("no_task");
                }
                if if_seq.is_some() && self.races.get() > 0 {
                    self.races.set(self.races.get() - 1);
                    let mut labels = self.task(id)["labels"].as_array().cloned().unwrap();
                    labels.push(json!(format!("other-{}", labels.len())));
                    self.change(id, json!({ "labels": labels }));
                }
                if if_seq.is_some_and(|s| s != self.task(id)["seq"]) {
                    return refuse("changed");
                }
                self.change(id, body);
                Ok(json!({ "id": id, "seq": self.task(id)["seq"] }))
            }
            // As relay/src/projectLog.ts addTask.
            ("POST", "/tasks") => {
                let id = format!("t-{}", self.tasks.borrow().len());
                self.change(&id, body.unwrap());
                Ok(json!({ "id": id, "seq": self.events.borrow().len() }))
            }
            ("POST", one) if one.starts_with("/tasks/") && one.ends_with("/comments") => {
                let id = &one["/tasks/".len()..one.len() - "/comments".len()];
                if self.task(id).is_null() {
                    return refuse("no_task");
                }
                let text = body.unwrap()["text"].clone();
                self.comment(id, json!({ "by": "user_host" }), json!({ "text": text }));
                Ok(json!({ "id": id, "seq": self.events.borrow().len() }))
            }
            ("POST", "/memories") => {
                let body = body.unwrap();
                let key = body["key"].as_str().unwrap();
                if body["text"].is_null() && !self.memories().contains_key(key) {
                    return refuse("no_memory");
                }
                self.remember(key, body["text"].as_str());
                Ok(json!({ "key": key, "seq": self.events.borrow().len() }))
            }
            ("GET", "/events") => {
                let since = after("since=").unwrap();
                let events = self.events.borrow();
                let page: Vec<Value> = events.iter().skip(since).take(2).cloned().collect();
                let seq = since + page.len();
                Ok(json!({ "events": page, "seq": seq, "more": seq < events.len() }))
            }
            other => panic!("{other:?}"),
        }
    }
}

impl Server for std::rc::Rc<Fake> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        self.as_ref().ask(method, path, body)
    }
}

impl Bd {
    /// The title bd holds for task `id`.
    pub(crate) fn title(&self, id: &str) -> String {
        self.tasks().unwrap()[id].fields["title"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    }

    fn tasks(&self) -> Result<BTreeMap<String, Task>, String> {
        Ok(self.export()?.0)
    }
}

/// The relay's own answers to an import, which relay/test/importContract.test.ts checks against the
/// real relay: the stand-in must give the same ones, so a change to the relay's rules fails here too.
#[test]
fn the_stand_in_answers_an_import_as_the_relay_does() {
    let text = include_str!("../../../relay/test/fixtures/import-contract.json");
    let contract: Value = serde_json::from_str(text).unwrap();
    // "$import" is the latest import's id, "$previous" the one before.
    fn fill(v: &Value, runs: &[Value]) -> Value {
        let back = |n: usize| {
            runs.len()
                .checked_sub(n)
                .map_or(Value::Null, |i| runs[i].clone())
        };
        match v {
            Value::String(s) if s == "$import" => back(1),
            Value::String(s) if s == "$previous" => back(2),
            Value::Array(a) => a.iter().map(|v| fill(v, runs)).collect(),
            Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), fill(v, runs))).collect(),
            v => v.clone(),
        }
    }
    let server = Fake::default();
    let mut runs = Vec::new();
    for step in contract["steps"].as_array().unwrap() {
        let body = step.get("body").map(|b| fill(b, &runs));
        let got = match server.ask(
            step["method"].as_str().unwrap(),
            step["path"].as_str().unwrap(),
            body,
        ) {
            Ok(answer) => answer,
            Err(refusal) => json!({ "error": refusal.code }),
        };
        if step.get("starts").is_some() {
            runs.push(got["import"].clone());
        }
        assert_eq!(got, fill(&step["answer"], &runs), "{}", step["say"]);
    }
    assert_eq!(runs.len(), 2);
    assert_ne!(runs[0], runs[1]);
}

fn row(v: Value) -> Row {
    v.as_object().unwrap().clone()
}

#[test]
fn a_bd_task_is_carried_over_whole_or_refused() {
    let bd = json!({
        "_type": "issue", "id": "y-1.2", "title": "T", "description": "", "status": "open", "priority": 0,
        "owner": "someone@example.com", "labels": ["b", "a"], "comment_count": 1, "dependency_count": 2,
        "dependencies": [
            { "issue_id": "y-1.2", "depends_on_id": "y-9", "type": "blocks", "metadata": "{}" },
            { "issue_id": "y-1.2", "depends_on_id": "y-1", "type": "parent-child", "metadata": "{}" },
        ],
        "comments": [{ "id": "c", "issue_id": "y-1.2", "author": "moss", "text": "Hi", "created_at": "2026-12-01T00:00:00Z" }],
    });
    let sent = Task::from_bd(row(bd.clone())).unwrap().to_send();
    assert_eq!(
        sent,
        json!({
            "id": "y-1.2", "title": "T", "status": "open", "priority": 0, "labels": ["a", "b"], "parent": "y-1",
            "dependencies": [{ "depends_on_id": "y-9", "type": "blocks" }],
            "comments": [{ "author": "moss", "text": "Hi", "created_at": "2026-12-01T00:00:00Z" }],
        })
    );
    let mut new = bd.clone();
    new["estimated_minutes"] = json!(5);
    assert!(Task::from_bd(row(new))
        .unwrap_err()
        .contains("estimated_minutes"));
    let mut two = bd;
    two["dependencies"][0]["type"] = json!("parent-child");
    assert!(Task::from_bd(row(two)).unwrap_err().contains("two epics"));
}

#[test]
fn only_a_comment_too_long_for_the_server_loses_its_pictures() {
    let picture = format!("![x](data:image/png;base64,{})", "A".repeat(COMMENT_MAX));
    let small =
        json!({ "author": "a", "text": "![x](data:image/png;base64,AAAA)", "created_at": "t" });
    assert_eq!(with_room(&small), small);
    let big = with_room(
        &json!({ "author": "a", "text": format!("before {picture} after"), "created_at": "t" }),
    );
    assert_eq!(
        big["text"],
        "before ![x]([picture: kept in bd on the Mac this project came from]) after"
    );
}

#[test]
fn batches_stay_within_what_the_server_takes() {
    let small: Vec<Value> = (0..401).map(|n| json!({ "id": n })).collect();
    assert_eq!(
        batches(&small).iter().map(Vec::len).collect::<Vec<_>>(),
        [200, 200, 1]
    );
    let big: Vec<Value> = (0..3).map(|_| json!("x".repeat(BATCH_BYTES / 2))).collect();
    assert_eq!(
        batches(&big).iter().map(Vec::len).collect::<Vec<_>>(),
        [1, 1, 1]
    );
    assert_eq!(batches(&[]).len(), 1);
}

#[test]
fn the_lock_never_overrides_a_setting_someone_made() {
    let locked_once = locked("actor: x", "r1").unwrap().unwrap();
    assert_eq!(locked_once, format!("actor: x\n{LOCK} (room r1)\n"));
    assert_eq!(locked(&locked_once, "r1").unwrap(), None);
    assert_eq!(locked(&locked_once, "r2").unwrap_err(), TAKEN);
    assert!(locked("# readonly: false\nreadonly: true # mine\n", "r1").is_err());
    assert!(locked("readonly: false\n", "r1").is_err());
}

#[test]
fn a_time_reads_as_bd_writes_it() {
    assert_eq!(utc(1_709_251_199_900), "2024-02-29T23:59:59Z");
}

/// A tracker of its own in a temporary folder, or none on a machine without bd. CI installs bd
/// and sets `CI`, so there a missing bd fails the test rather than skipping what it checks.
pub(crate) fn tracker() -> Option<(tempfile::TempDir, Bd)> {
    tracker_with(&[
        &["create", "Epic", "--id", "tt-1", "-t", "epic"],
        &[
            "create", "Task", "--id", "tt-2", "-l", "a,b", "-d", "body", "-a", "moss",
        ],
        &["create", "Other", "--id", "tt-3"],
        &["dep", "add", "tt-2", "tt-3"],
        &["dep", "add", "tt-2", "tt-1", "--type", "parent-child"],
        &[
            "update",
            "tt-2",
            "--due",
            "2027-02-01",
            "--notes",
            "n",
            "--set-metadata",
            "rank=2",
        ],
        &["comment", "tt-2", "Log: began"],
    ])
}

pub(crate) fn tracker_with(made: &[&[&str]]) -> Option<(tempfile::TempDir, Bd)> {
    let Some(tool) = std::env::var("PATH").ok().and_then(|p| {
        std::env::split_paths(&p)
            .map(|d| d.join("bd"))
            .find(|f| f.is_file())
    }) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "CI must have bd on PATH (ci.yml's Install bd step): these tests would otherwise pass without checking anything"
        );
        eprintln!("skipped: this machine has no bd");
        return None;
    };
    let dir = tempfile::tempdir().unwrap();
    let bd = Bd {
        folder: dir.path().into(),
        path: exec::path_for(&[tool.to_str().unwrap()]),
        room: "r1".into(),
    };
    let git = std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(dir.path())
        .status();
    assert!(git.unwrap().success());
    bd.run(
        &[
            "init",
            "--prefix",
            "tt",
            "--non-interactive",
            "--skip-hooks",
            "--skip-agents",
        ],
        None,
    )
    .unwrap();
    // Never a tracker that isn't this test's.
    let config = bd.config().unwrap().canonicalize().unwrap();
    assert!(
        config.starts_with(dir.path().canonicalize().unwrap()),
        "{}",
        config.display()
    );
    for args in made {
        bd.run(args, None).unwrap();
    }
    Some((dir, bd))
}

#[test]
fn after_the_import_bd_refuses_writes_and_follows_the_server() {
    let Some((_dir, bd)) = tracker() else { return };
    let before = bd.tasks().unwrap();
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    assert_eq!((moved.tasks, moved.comments, moved.seq), (3, 1, 4));
    assert_eq!(bd.tasks().unwrap(), before);

    for write in [
        &["update", "tt-2", "--claim"][..],
        &["close", "tt-2"],
        &["comment", "tt-2", "hi"],
        &["create", "New"],
    ] {
        let refused = bd.run(write, None).unwrap_err();
        assert!(refused.contains("read-only"), "{write:?}: {refused}");
    }
    assert_eq!(bd.tasks().unwrap(), before);
    assert_eq!(
        mirror(&bd, &server, moved.seq).unwrap(),
        Mirrored {
            seq: 4,
            ..Default::default()
        }
    );

    // Everything a task can lose, a new task and a comment reach bd.
    server.change("tt-2", json!({ "title": "Renamed", "status": "closed", "closed_at": "2026-12-04T00:00:00Z", "updated_at": "2026-12-04T00:00:00Z", "description": "", "notes": "", "assignee": null, "labels": ["b"], "parent": null, "dependencies": [], "due_at": null, "metadata": {} }));
    server.change("t-0a1b", json!({ "title": "Made there", "status": "open", "priority": 1, "issue_type": "bug", "updated_at": "2026-12-03T00:00:00Z", "parent": "tt-1" }));
    server.comment(
        "tt-3",
        json!({ "by": "user_ada", "agent": "fern" }),
        json!({ "text": "By an agent" }),
    );
    server.comment(
        "tt-3",
        json!({ "by": "user_ada" }),
        json!({ "text": "By a person" }),
    );
    let done = mirror(&bd, &server, moved.seq).unwrap();
    assert_eq!(
        done,
        Mirrored {
            seq: 8,
            ..Default::default()
        }
    );
    let now = bd.tasks().unwrap();
    assert_eq!(now["tt-2"].labels(), BTreeSet::from(["b".to_string()]));
    assert!(now["tt-2"].links().is_empty() && !now["tt-2"].fields.contains_key("due_at"));
    assert_eq!(now["tt-2"].comments, before["tt-2"].comments);
    assert_eq!(
        (
            &now["t-0a1b"].fields["parent"],
            &now["t-0a1b"].fields["created_by"]
        ),
        (&json!("tt-1"), &json!("Ada"))
    );
    let said: BTreeSet<_> = now["tt-3"]
        .comments
        .iter()
        .map(|c| {
            (
                c["author"].to_string(),
                c["text"].to_string(),
                c["created_at"].to_string(),
            )
        })
        .collect();
    let at = "\"2026-12-04T00:00:00Z\"".to_string();
    assert_eq!(
        said,
        BTreeSet::from([
            ("\"fern\"".into(), "\"By an agent\"".into(), at.clone()),
            ("\"Ada\"".into(), "\"By a person\"".into(), at)
        ])
    );
    // Getting the same events again, as after a crash, adds nothing.
    mirror(&bd, &server, moved.seq).unwrap();
    assert_eq!(bd.tasks().unwrap(), now);

    // Every other field a task can lose is lost in bd too, and one closed can be opened again.
    let full = json!({ "design": "d", "acceptance_criteria": "a", "external_ref": "gh-9", "due_at": "2027-01-01T09:30:00Z", "defer_until": "2027-01-01T09:30:00Z", "status": "closed", "started_at": "2026-12-04T00:00:00Z", "closed_at": "2026-12-04T00:00:00Z", "close_reason": "done", "updated_at": "2026-12-05T00:00:00Z" });
    server.change("tt-2", full);
    mirror(&bd, &server, 8).unwrap();
    assert_eq!(bd.tasks().unwrap()["tt-2"].fields["external_ref"], "gh-9");
    server.change("tt-2", json!({ "design": "", "acceptance_criteria": "", "external_ref": null, "due_at": null, "defer_until": null, "status": "open", "started_at": null, "closed_at": null, "close_reason": null, "updated_at": "2026-12-06T00:00:00Z" }));
    let done = mirror(&bd, &server, 9).unwrap();
    assert_eq!(
        done,
        Mirrored {
            seq: 10,
            ..Default::default()
        }
    );

    // A Mac whose bd never held these tasks gets them all, and the comments from before the import.
    let Some((_other, fresh)) = tracker_with(&[]) else {
        return;
    };
    mirror(&fresh, &server, 0).unwrap();
    let (here, there) = (bd.tasks().unwrap(), fresh.tasks().unwrap());
    assert!(here.keys().eq(there.keys()) && here.iter().all(|(id, t)| t.same(&there[id])));
    let words = |t: &Task| {
        t.comments
            .iter()
            .map(|c| c.to_string())
            .collect::<BTreeSet<_>>()
    };
    assert!(here.iter().all(|(id, t)| words(t) == words(&there[id])));

    // Someone gets past the refusal: it is put back, and said.
    bd.write(
        &["update", "tt-3", "--title", "Forced", "--add-label", "z"],
        None,
    )
    .unwrap();
    bd.write(&["create", "Stray", "--id", "tt-9"], None)
        .unwrap();
    let done = mirror(&bd, &server, done.seq).unwrap();
    assert_eq!(
        done,
        Mirrored {
            seq: 10,
            put_back: vec!["tt-3".into()],
            only_in_bd: vec!["tt-9".into()],
            ..Default::default()
        }
    );
    assert_eq!(bd.tasks().unwrap()["tt-3"], now["tt-3"]);
}

#[test]
fn a_task_made_ephemeral_moves_too_and_is_an_ordinary_one_from_then_on() {
    let Some((_dir, bd)) = tracker() else { return };
    if too_old(&bd) {
        return;
    }
    for args in [
        &[
            "create",
            "Scratch",
            "--id",
            "tt-4",
            "--ephemeral",
            "-l",
            "red",
            "-d",
            "words",
        ][..],
        &["dep", "add", "tt-4", "tt-1", "--type", "parent-child"],
        &["dep", "add", "tt-3", "tt-4"],
        &["comment", "tt-4", "Said on it"],
        &[
            "create",
            "Over",
            "--id",
            "tt-5",
            "--ephemeral",
            "--wisp-type",
            "ping",
        ],
        &["close", "tt-5"],
        &[
            "create",
            "bd's own",
            "--id",
            "tt-6",
            "--ephemeral",
            "-t",
            "message",
        ],
    ] {
        bd.run(args, None).unwrap();
    }
    let ids = |bd: &Bd| bd.tasks().unwrap().into_keys().collect::<Vec<_>>();
    assert_eq!(ids(&bd), ["tt-1", "tt-2", "tt-3"], "bd's export omits them");

    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    assert_eq!((moved.tasks, moved.comments), (5, 2));
    let there = server.task("tt-4");
    assert_eq!(
        [
            &there["title"],
            &there["description"],
            &there["parent"],
            &there["labels"][0]
        ],
        ["Scratch", "words", "tt-1", "red"]
    );
    assert_eq!(server.task("tt-5")["status"], "closed");
    assert_eq!(server.task("tt-6"), Value::Null);

    // bd's copy gets them as ordinary tasks, which nobody put back.
    let quiet = |seq| Mirrored {
        seq,
        ..Default::default()
    };
    assert_eq!(mirror(&bd, &server, moved.seq).unwrap(), quiet(moved.seq));
    assert_eq!(ids(&bd), ["tt-1", "tt-2", "tt-3", "tt-4", "tt-5"]);
    let now = bd.tasks().unwrap();
    assert_eq!(now["tt-4"].fields["title"], "Scratch");
    assert_eq!(now["tt-4"].comments[0]["text"], "Said on it");
    assert_eq!(mirror(&bd, &server, moved.seq).unwrap(), quiet(moved.seq));
    assert_eq!(bd.tasks().unwrap(), now);

    server.change(
        "tt-4",
        json!({ "title": "Kept", "labels": [], "updated_at": "2099-01-01T00:00:00Z" }),
    );
    let seq = moved.seq + 1;
    assert_eq!(mirror(&bd, &server, moved.seq).unwrap(), quiet(seq));
    let now = bd.tasks().unwrap();
    assert_eq!(now["tt-4"].fields["title"], "Kept");
    assert!(now["tt-4"].labels().is_empty());
}

/// A tracker whose bd answers the reads of a move with `plain`, `all`, `infra` and `listed`: what bd
/// 1.2.2 printed for two records under one id. bd 1.4 makes no second one, but keeps those it finds
/// when it upgrades a tracker.
fn answering([plain, all, infra, listed]: [&str; 4]) -> Option<(tempfile::TempDir, Bd)> {
    use std::os::unix::fs::PermissionsExt;
    let (dir, mut bd) = tracker_with(&[])?;
    let real = std::env::split_paths(&bd.path)
        .map(|d| d.join("bd"))
        .find(|f| f.is_file())
        .unwrap();
    let stub = dir.path().join("stub");
    std::fs::create_dir(&stub).unwrap();
    for (name, said) in [
        ("plain", plain),
        ("all", all),
        ("infra", infra),
        ("listed", listed),
        ("version", "bd version 1.2.2 (6c124203e: 6c124203e771)\n"),
    ] {
        std::fs::write(stub.join(name), said).unwrap();
    }
    let script = format!(
        r#"#!/bin/sh
case "$*" in
"export --include-memories") cat '{0}/plain' ;;
"export --all") cat '{0}/all' ;;
"export --include-infra") cat '{0}/infra' ;;
"list --include-templates --all --limit 0 --json") cat '{0}/listed' ;;
version) cat '{0}/version' ;;
*) exec '{1}' "$@" ;;
esac
"#,
        stub.display(),
        real.display()
    );
    let file = stub.join("bd");
    std::fs::write(&file, script).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    bd.path = format!("{}:{}", stub.display(), bd.path);
    Some((dir, bd))
}

const ORDINARY: &str = r#"{"_type":"issue","id":"tt-4","title":"Ordinary","status":"open","priority":2,"issue_type":"task","created_at":"2026-12-25T10:44:14Z","created_by":"fern","updated_at":"2026-12-25T10:44:14Z"}"#;
const SCRATCH: &str = r#"{"_type":"issue","id":"tt-4","title":"Scratch","status":"open","priority":2,"issue_type":"task","created_at":"2026-12-25T10:44:28Z","created_by":"fern","updated_at":"2026-12-25T10:44:28Z","ephemeral":true}"#;

fn moves_nothing_for_tt_4(said: [&str; 4]) {
    let Some((_dir, bd)) = answering(said) else {
        return;
    };
    let server = Fake::default();
    assert_eq!(
        import(&bd, &server).unwrap_err(),
        "bd has both an ordinary and an ephemeral record under the same id: tt-4. Nothing was moved. Leave one under each id, then try again."
    );
    assert!(server.staged.borrow().is_empty(), "nothing was sent");
    bd.run(&["create", "Still open"], None).unwrap();
}

#[test]
fn an_id_an_ordinary_task_shares_with_an_ephemeral_record_moves_nothing() {
    let message = r#"{"_type":"issue","id":"tt-4","title":"Note","status":"open","priority":2,"issue_type":"message","created_at":"2026-12-25T10:44:09Z","created_by":"fern","updated_at":"2026-12-25T10:44:09Z","ephemeral":true}"#;
    for ephemeral in [SCRATCH, message] {
        moves_nothing_for_tt_4([ORDINARY, ephemeral, ORDINARY, "[]"]);
    }
}

#[test]
fn an_id_an_ephemeral_task_shares_with_a_hidden_ordinary_message_moves_nothing() {
    let hidden = r#"{"_type":"issue","id":"tt-4","title":"Original","status":"open","priority":2,"issue_type":"message","created_at":"2026-12-25T10:44:26Z","created_by":"fern","updated_at":"2026-12-25T10:44:27Z"}"#;
    moves_nothing_for_tt_4(["", SCRATCH, hidden, "[]"]);
}

#[test]
fn an_id_an_ephemeral_task_shares_with_a_template_moves_nothing() {
    let template = r#"[{"id":"tt-4","title":"Pattern","status":"open","priority":2,"issue_type":"task","created_at":"2026-12-25T10:44:35Z","updated_at":"2026-12-25T10:44:35Z","is_template":true}]"#;
    moves_nothing_for_tt_4(["", SCRATCH, "", template]);
}

#[test]
fn a_bd_that_cant_make_an_ephemeral_task_ordinary_moves_nothing() {
    let Some((_dir, bd)) = answering(["", SCRATCH, "", "[]"]) else {
        return;
    };
    let server = Fake::default();
    assert_eq!(
        import(&bd, &server).unwrap_err(),
        "This bd can't make a task created with --ephemeral an ordinary one: tt-4. Nothing was moved. Update bd, then try again."
    );
    assert!(server.staged.borrow().is_empty(), "nothing was sent");
    bd.run(&["create", "Still open"], None).unwrap();
}

/// Whether this machine's bd is too old for a move with ephemeral tasks. CI's never is.
fn too_old(bd: &Bd) -> bool {
    let old = !bd.keeps_ephemeral().unwrap();
    assert!(
        !old || std::env::var_os("CI").is_none(),
        "CI's bd is too old"
    );
    if old {
        eprintln!("skipped: this machine's bd is older than 1.4");
    }
    old
}

#[test]
fn a_repeat_move_takes_what_the_last_one_left_of_an_ephemeral_task() {
    let Some((_dir, bd)) = tracker_with(&[
        &["create", "Scratch", "--id", "tt-4", "--ephemeral"],
        &["comment", "tt-4", "Said on it"],
    ]) else {
        return;
    };
    if too_old(&bd) {
        return;
    }
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    server.change(
        "tt-4",
        json!({ "title": "Kept", "updated_at": "2099-01-01T00:00:00Z" }),
    );
    let mirrored = mirror(&bd, &server, moved.seq).unwrap();
    assert!(mirrored.put_back.is_empty(), "{mirrored:?}");
    let left = bd.ephemeral().unwrap().0;
    assert!(left.is_empty(), "one record under the id: {left:?}");

    let again = Fake::default();
    let moved = import(&bd, &again).unwrap();
    assert_eq!((moved.tasks, moved.comments), (1, 1));
    assert_eq!(again.task("tt-4")["title"], "Kept");
    assert_eq!(again.comments("tt-4"), ["Said on it"]);
}

/// Gets a task into a locked bd behind Yoke's back, as `bd dolt pull` or an older bd's plain
/// `bd import` can.
fn slip_in(bd: &Bd, task: &Task, comments: &[Value]) {
    let row = task.to_bd(comments).to_string();
    bd.run(
        &["--readonly=false", "import", "--allow-stale", "-"],
        Some(&row),
    )
    .unwrap();
}

#[test]
fn nothing_that_is_only_in_bd_goes_unnamed() {
    let Some((_dir, bd)) = tracker() else { return };
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    let before = bd.tasks().unwrap();
    let extra =
        json!({ "author": "fern", "text": "Only here", "created_at": "2026-12-05T00:00:00Z" });

    // Changed in bd, and then on the server too, which is the later of the two.
    bd.write(&["update", "tt-3", "--title", "Forced"], None)
        .unwrap();
    server.change(
        "tt-3",
        json!({ "title": "Server's", "updated_at": "2099-01-01T00:00:00Z" }),
    );
    let done = mirror(&bd, &server, moved.seq).unwrap();
    assert_eq!(
        done,
        Mirrored {
            seq: 5,
            put_back: vec!["tt-3".into()],
            ..Default::default()
        }
    );
    // A change only the server made isn't anyone's in bd.
    server.change(
        "tt-3",
        json!({ "title": "Again", "updated_at": "2099-01-02T00:00:00Z" }),
    );
    let done = mirror(&bd, &server, 5).unwrap();
    assert_eq!(
        done,
        Mirrored {
            seq: 6,
            ..Default::default()
        }
    );

    // A comment that got in is named for as long as it is only here.
    slip_in(&bd, &before["tt-2"], &[extra]);
    for _ in 0..2 {
        let done = mirror(&bd, &server, 6).unwrap();
        assert_eq!(
            done,
            Mirrored {
                seq: 6,
                comments_only_in_bd: vec!["tt-2".into()],
                ..Default::default()
            }
        );
    }

    // A renamed task comes back with its comments.
    bd.run(&["--readonly=false", "rename", "tt-2", "tt-22"], None)
        .unwrap();
    let done = mirror(&bd, &server, 6).unwrap();
    assert_eq!(
        (done.put_back, done.only_in_bd),
        (vec!["tt-2".to_string()], vec!["tt-22".to_string()])
    );
    assert_eq!(
        bd.tasks().unwrap()["tt-2"].comments,
        before["tt-2"].comments
    );
    // Renamed again, it comes back again: its comments' ids are taken twice over now.
    bd.run(&["--readonly=false", "rename", "tt-2", "tt-23"], None)
        .unwrap();
    let done = mirror(&bd, &server, 6).unwrap();
    assert_eq!(
        (done.put_back, done.only_in_bd),
        (
            vec!["tt-2".to_string()],
            vec!["tt-22".to_string(), "tt-23".to_string()]
        )
    );
    assert_eq!(
        bd.tasks().unwrap()["tt-2"].comments,
        before["tt-2"].comments
    );
    // And the next pass leaves it be.
    assert!(mirror(&bd, &server, 6).unwrap().put_back.is_empty());
}

#[test]
fn another_macs_unsynced_work_is_named_when_it_first_follows() {
    let Some((_dir, bd)) = tracker() else { return };
    let Some((_other, second)) = tracker_with(&[]) else {
        return;
    };
    let tasks = bd.tasks().unwrap();
    let rows: String = tasks
        .values()
        .map(|t| format!("{}\n", t.to_bd(&t.comments)))
        .collect();
    second.run(&["import", "-"], Some(&rows)).unwrap();
    second
        .run(&["update", "tt-1", "--title", "Unsynced"], None)
        .unwrap();
    second.run(&["comment", "tt-3", "Unsynced"], None).unwrap();
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    let done = mirror(&second, &server, 0).unwrap();
    assert_eq!(done.seq, moved.seq);
    assert_eq!(done.put_back, ["tt-1"]);
    assert_eq!(done.comments_only_in_bd, ["tt-3"]);
    assert_eq!(done.only_in_bd, Vec::<String>::new());
}

/// Runs itself again with bd pointed at another tracker, so no other test sees those variables.
#[test]
fn bd_stays_in_the_projects_folder_whatever_the_environment_says() {
    if let Ok(folder) = std::env::var("YOKE_TEST_TRACKER") {
        let bd = Bd {
            folder: folder.into(),
            path: var_path(),
            room: "r1".into(),
        };
        assert_eq!(
            bd.tasks().unwrap().into_keys().collect::<Vec<_>>(),
            ["tt-1", "tt-2", "tt-3"]
        );
        return;
    }
    let Some((dir, bd)) = tracker() else { return };
    let Some((other, _)) = tracker_with(&[]) else {
        return;
    };
    for (name, at) in [("BEADS_DIR", ".beads"), ("BEADS_DB", ".beads/embeddeddolt")] {
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "project_tasks::tests::bd_stays_in_the_projects_folder_whatever_the_environment_says"])
            .env("YOKE_TEST_TRACKER", dir.path())
            .env("PATH", &bd.path)
            .env(name, other.path().join(at))
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success() && said.contains("1 passed"),
            "{name}: {said}"
        );
    }
}

fn var_path() -> String {
    std::env::var("PATH").unwrap()
}

#[test]
fn an_import_that_does_not_match_moves_nothing_and_leaves_bd_open() {
    let Some((_dir, bd)) = tracker() else { return };
    let config = std::fs::read_to_string(bd.config().unwrap()).unwrap();
    let server = Fake::default();
    server.spoil.set(true);
    let why = import(&bd, &server).unwrap_err();
    assert!(
        why.contains("doesn't match bd for tt-1, tt-2, tt-3."),
        "{why}"
    );
    assert!(!server.moved.get());
    assert_eq!(
        std::fs::read_to_string(bd.config().unwrap()).unwrap(),
        config
    );
    bd.run(&["update", "tt-3", "--title", "Still mine"], None)
        .unwrap();

    server.spoil.set(false);
    server.offline.set(true);
    server.staged.borrow_mut().clear();
    assert_eq!(import(&bd, &server).unwrap_err(), "offline");
    assert_eq!(
        std::fs::read_to_string(bd.config().unwrap()).unwrap(),
        config
    );
    server.offline.set(false);

    // An answer that doesn't say whether one write was made says what became of the move instead.
    let unsure = format!("{UNSURE}. {SIGN_IN_AGAIN}");
    for (why, said) in [
        (UNREAD_WRITE, "Yoke couldn't read the project server's answer, so nothing was moved. Try again in a moment."),
        (&unsure, "The project server didn't accept your sign-in. Sign out, log in again, then try again."),
    ] {
        let unread = UnreadBatch(&server, Cell::new(false), why);
        assert_eq!(import(&bd, &unread).unwrap_err(), said);
        assert!(unread.1.get() && !server.moved.get());
        assert_eq!(
            std::fs::read_to_string(bd.config().unwrap()).unwrap(),
            config
        );
    }

    // Run again, it moves. When the answer to that is lost, bd stays shut.
    server.lose_answer.set(true);
    assert_eq!(import(&bd, &server).unwrap_err(), "OnServer");
    assert!(server.moved.get());
    assert!(bd
        .run(&["close", "tt-3"], None)
        .unwrap_err()
        .contains("read-only"));
}

#[test]
fn every_memory_moves_and_bd_follows_the_servers_from_then_on() {
    let Some((_dir, bd)) = tracker_with(&[&["create", "Task", "--id", "tt-1"]]) else {
        return;
    };
    // As many as Yoke's own tracker holds, and one as long as bd takes.
    let mut held: BTreeMap<String, String> = (0..360)
        .map(|n| (format!("memory-{n}"), format!("Line {n}: \"é\"\n  then\n")))
        .collect();
    held.insert("-Odd key/é".into(), "x".repeat(65_535));
    let rows: String = held
        .iter()
        .map(|(k, v)| format!("{}\n", json!({ "_type": "memory", "key": k, "value": v })))
        .collect();
    bd.write(&["import", "-"], Some(&rows)).unwrap();

    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    assert_eq!((moved.tasks, moved.memories), (1, 361));
    let there: BTreeMap<String, String> = (server.memories.borrow().iter())
        .map(|m| {
            let text = |k: &str| m[k].as_str().unwrap().to_string();
            (text("key"), text("text"))
        })
        .collect();
    assert_eq!(there, held);
    let refused = bd.run(&["remember", "new", "--key", "n"], None);
    assert!(refused.unwrap_err().contains("read-only"));

    // One saved, one changed and one forgotten on the server; one changed and one added by force in bd.
    server.remember("saved-there", Some("by an agent"));
    server.remember("memory-1", Some("changed"));
    server.remember("-Odd key/é", None);
    for (key, text) in [("memory-2", "forced"), ("stray", "only here")] {
        bd.write(&["remember", text, "--key", key], None).unwrap();
    }
    let done = mirror(&bd, &server, moved.seq).unwrap();
    assert_eq!(done.put_back, ["memory-2"]);
    assert_eq!(done.only_in_bd, ["stray"]);
    held.insert("saved-there".into(), "by an agent".into());
    held.insert("memory-1".into(), "changed".into());
    held.insert("stray".into(), "only here".into());
    held.remove("-Odd key/é");
    assert_eq!(bd.export().unwrap().1, held);
}

#[test]
fn a_memory_the_server_holds_differently_moves_nothing() {
    let Some((_dir, bd)) = tracker_with(&[&["remember", "a fact", "--key", "fact"]]) else {
        return;
    };
    /// Holds each memory with something changed in it.
    struct Garbles(Fake);
    impl Server for Garbles {
        fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
            let mut answer = self.0.ask(method, path, body)?;
            if let Some(m) = answer["memories"]
                .as_array_mut()
                .and_then(|m| m.first_mut())
            {
                m["text"] = json!("another fact");
            }
            Ok(answer)
        }
    }
    let server = Garbles(Fake::default());
    let why = import(&bd, &server).unwrap_err();
    assert!(why.contains("doesn't match bd for fact."), "{why}");
    assert!(!server.0.moved.get());
    bd.run(&["remember", "still mine", "--key", "fact"], None)
        .unwrap();
}

/// Moves a throwaway copy of a tracker to a running project server over HTTP. YOKE_LIVE_TRACKER is the
/// copy's folder, which is left read-only; YOKE_LIVE_RELAY, YOKE_LIVE_ROOM and YOKE_LIVE_TOKEN are a server's
/// address, a new project on it and its creator's token.
#[test]
#[ignore]
fn a_whole_tracker_moves_to_a_live_server() {
    let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("set {k}"));
    let token = var("YOKE_LIVE_TOKEN");
    let server = Project::new(
        &var("YOKE_LIVE_RELAY"),
        &var("YOKE_LIVE_ROOM"),
        std::sync::Arc::new(move |_| Ok(token.clone())),
    );
    let bd = Bd {
        folder: var("YOKE_LIVE_TRACKER").into(),
        path: var("PATH"),
        room: var("YOKE_LIVE_ROOM"),
    };
    let start = std::time::Instant::now();
    let memories = bd.export().unwrap().1;
    let moved = import(&bd, &server).unwrap();
    eprintln!("{moved:?} in {:?}", start.elapsed());
    let there = server.ask("GET", "/memories", None).unwrap();
    let there: BTreeMap<_, _> = (there["memories"].as_array().unwrap().iter())
        .map(|m| (m["key"].as_str().unwrap(), m["text"].as_str().unwrap()))
        .collect();
    assert!(memories
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .eq(there));
    let start = std::time::Instant::now();
    let done = mirror(&bd, &server, moved.seq).unwrap();
    eprintln!("{done:?} in {:?}", start.elapsed());
    let nothing = Mirrored {
        seq: moved.seq,
        ..Default::default()
    };
    assert_eq!(done, nothing);
    let again = import(&bd, &server).unwrap_err();
    assert_eq!(again, "OnServer");
    let refused = bd.run(&["create", "x"], None).unwrap_err();
    assert!(refused.contains("read-only"), "{refused}");
}

#[test]
fn closing_with_a_reason_puts_back_what_a_reopen_cleared() {
    let server = Fake::default();
    server.change(
        "p-1",
        json!({ "status": "closed", "close_reason": "Merged in #12", "labels": ["bug", "needs-you"] }),
    );
    let status = |s: &str| {
        let w = crate::beads::Write::Status { status: s.into() };
        board::write(&server, "p-1", &w).unwrap();
        server.task("p-1")["close_reason"].clone()
    };
    // Closed again with no reason, it must not still name the pull request that didn't work.
    assert_eq!(status("open"), Value::Null);
    assert_eq!(status("closed"), Value::Null);
    server.change("p-1", json!({ "close_reason": "Merged in #12" }));
    assert_eq!(status("blocked"), Value::Null);
    status("open");
    let close = crate::beads::Write::Close {
        reason: " Merged in #12 ".into(),
    };
    board::write(&server, "p-1", &close).unwrap();
    let task = server.task("p-1");
    assert_eq!(task["status"], "closed");
    assert_eq!(task["close_reason"], "Merged in #12");
    assert_eq!(task["labels"], json!(["bug"]));

    // Someone else's change, whatever the bd copy still says, is left as it is.
    let changed = |w: &crate::beads::Write| {
        let before = server.task("p-1");
        let e = board::write(&server, "p-1", w).unwrap_err();
        assert!(matches!(e, crate::bridge::BridgeError::Changed(_)), "{e:?}");
        assert_eq!(server.task("p-1"), before);
    };
    server.change("p-1", json!({ "close_reason": "Not needed" }));
    changed(&close);
    server.change(
        "p-1",
        json!({ "status": "in_progress", "close_reason": null }),
    );
    changed(&close);
    changed(&crate::beads::Write::Reopen);
}

#[test]
fn an_answer_the_app_cant_read_is_said_in_its_own_words() {
    use crate::site_deploy::tests::{relay, token};
    for body in ["<html>not json</html>", ""] {
        let (url, _) = relay(vec![("200 OK", body)]);
        let server = Project::new(&url, "r1", token());
        assert_eq!(
            board::priority(&server, "p-1", 1),
            Err(crate::bridge::BridgeError::Unconfirmed("Yoke couldn't read the project server's answer, so it can't tell whether that change was made.".into())),
            "{body:?}"
        );
        // A memory says so too, and is still worth asking again: the write's id is run once.
        let (url, _) = relay(vec![("200 OK", body)]);
        let server = Project::new(&url, "r1", token());
        let r = remember(&server, "w-1", None, "k", Some("t")).unwrap_err();
        assert_eq!(r.code, None);
        assert_eq!(
            r.why,
            "Yoke couldn't read the project server's answer, so it can't tell whether that change was made."
        );
        // A read changes nothing, so it says only that the answer couldn't be read.
        let (url, _) = relay(vec![("200 OK", body)]);
        let server = Project::new(&url, "r1", token());
        let r = server.ask("GET", "/memories", None).unwrap_err();
        assert_eq!(
            (r.code, r.why.as_str()),
            (
                None,
                "Yoke couldn't read the project server's answer. Try again in a moment."
            )
        );
    }
}

#[test]
fn a_status_with_no_code_is_still_an_answer_but_a_busy_server_or_a_refused_sign_in_is_not() {
    use crate::site_deploy::tests::{relay, token};
    // The project server at a stand-in relay that answers each request in turn, and records it.
    let answering = |answers| {
        let (url, seen) = relay(answers);
        (Project::new(&url, "r1", token()), seen)
    };
    let asked =
        |seen: &std::sync::Arc<std::sync::Mutex<Vec<(String, String)>>>| seen.lock().unwrap().len();
    let (server, seen) = answering(vec![("403 Forbidden", "")]);
    let r = server
        .ask("POST", "/memories", Some(json!({})))
        .unwrap_err();
    assert_eq!(r.code.as_deref(), Some("http_403"));
    assert_eq!(asked(&seen), 1);

    // A sign-in it didn't take is like being signed out: not asked, so worth asking again.
    let (server, seen) = answering(vec![("401 Unauthorized", "")]);
    let r = server
        .ask("POST", "/memories", Some(json!({})))
        .unwrap_err();
    assert_eq!(r.code, None, "{r:?}");
    assert_eq!(asked(&seen), 1);

    // The person who made the change is told what to do about it, not the status.
    let (server, _) = answering(vec![("401 Unauthorized", r#"{"error":"unauthorized"}"#)]);
    assert_eq!(
        board::priority(&server, "p-1", 1),
        Err(crate::bridge::BridgeError::Refused(SIGN_IN_AGAIN.into()))
    );

    let (server, _) = answering(vec![("404 Not Found", r#"{"error":"no_memory"}"#)]);
    let r = server
        .ask("POST", "/memories", Some(json!({})))
        .unwrap_err();
    assert_eq!(r.code.as_deref(), Some("no_memory"));

    let busy = ("429 Too Many Requests", r#"{"error":"slow_down"}"#);
    let (server, seen) = answering(vec![busy, busy, busy]);
    let r = server
        .ask("POST", "/memories", Some(json!({})))
        .unwrap_err();
    assert_eq!(r.code, None, "{r:?}");
    assert_eq!(asked(&seen), 3);
}

#[test]
fn a_refusal_is_said_without_the_servers_code() {
    use crate::site_deploy::tests::{relay, token};
    const LOG: &str = "Yoke's log says why.";
    for (status, body, said) in [
        (
            "403 Forbidden",
            r#"{"error":"not_member"}"#,
            NOT_THEIRS.to_string(),
        ),
        (
            "403 Forbidden",
            r#"{"error":"host_only"}"#,
            NOT_THEIRS.to_string(),
        ),
        (
            "400 Bad Request",
            r#"{"error":"bad_labels","task":"tt-2"}"#,
            "The project server can't take the labels of tt-2. Change it in bd, then try again."
                .into(),
        ),
        (
            "400 Bad Request",
            r#"{"error":"bad_field","task":"tt-2"}"#,
            format!("The project server didn't take tt-2. {LOG}"),
        ),
        (
            "400 Bad Request",
            r#"{"error":"bad_text"}"#,
            "The project server can't take the text it was sent.".into(),
        ),
        (
            "409 Conflict",
            r#"{"error":"new_code","task":"tt-2"}"#,
            format!("The project server didn't take tt-2. {LOG}"),
        ),
        (
            "413 Payload Too Large",
            "",
            "What Yoke sent is too big for the project server.".into(),
        ),
        (
            "409 Conflict",
            r#"{"error":"import_differs"}"#,
            format!("The project server refused what Yoke asked. {LOG}"),
        ),
    ] {
        let (url, _) = relay(vec![(status, body)]);
        let server = Project::new(&url, "r1", token());
        let r = server.ask("POST", "/import", Some(json!({}))).unwrap_err();
        assert_eq!(r.why, said);
        assert!(r.code.is_some());
    }
}

/// Records each write and answers it as `answer` says.
struct Records {
    sent: RefCell<Vec<(String, String, Value)>>,
    answer: Result<Value, Refusal>,
}

impl Server for Records {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        self.sent
            .borrow_mut()
            .push((method.into(), path.into(), body.unwrap_or_default()));
        self.answer.clone()
    }
}

fn records(answer: Result<Value, Refusal>) -> Records {
    Records {
        sent: RefCell::default(),
        answer,
    }
}

#[test]
fn remember_saves_a_memory_on_the_server_as_the_agent_under_the_given_id() {
    let server = records(Ok(json!({ "key": "deploy-day", "seq": 7 })));
    remember(
        &server,
        "memory-0123456789abcdef",
        Some("atlas"),
        "deploy-day",
        Some("Fridays"),
    )
    .unwrap();
    let sent = server.sent.take();
    assert_eq!(sent.len(), 1);
    let (method, path, body) = &sent[0];
    assert_eq!((method.as_str(), path.as_str()), ("POST", "/memories"));
    assert_eq!(
        body,
        &json!({ "id": "memory-0123456789abcdef", "agent": "atlas", "key": "deploy-day", "text": "Fridays" })
    );
}

#[test]
fn the_person_signed_in_saves_a_memory_naming_no_agent() {
    let server = records(Ok(json!({ "key": "deploy-day", "seq": 7 })));
    board::remember(&server, "deploy-day", Some("Fridays")).unwrap();
    let body = &server.sent.take()[0].2;
    assert_eq!(body["key"], "deploy-day");
    assert_eq!(body["text"], "Fridays");
    assert!(body.get("agent").is_none(), "{body}");
    assert!(
        body["id"].as_str().is_some_and(|id| !id.is_empty()),
        "{body}"
    );
}

#[test]
fn remember_forgets_with_a_null_text_and_names_a_missing_memory() {
    let server = records(Err(Refusal {
        code: Some("no_memory".into()),
        why: "The project server refused (404 no_memory).".into(),
    }));
    let why = remember(
        &server,
        "memory-0123456789abcdef",
        Some("atlas"),
        "gone",
        None,
    )
    .unwrap_err();
    assert_eq!(why.why, "No memory is saved under mem-gone.");
    assert_eq!(why.code.as_deref(), Some("no_memory"));
    assert_eq!(server.sent.take()[0].2["text"], Value::Null);
}

#[test]
fn a_status_bd_lacks_is_named_and_every_other_task_still_follows_the_server() {
    let Some((_dir, bd)) = tracker() else { return };
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    let held = bd.tasks().unwrap()["tt-3"].clone();
    server.change(
        "tt-2",
        json!({ "status": "done", "updated_at": "2026-12-04T00:00:00Z" }),
    );
    server.change(
        "tt-3",
        json!({ "status": "in_review", "title": "Looked at", "updated_at": "2026-12-04T00:00:00Z" }),
    );
    server.change("t-0a1b", json!({ "title": "Made there", "status": "open", "priority": 1, "issue_type": "task", "updated_at": "2026-12-04T00:00:00Z" }));
    let done = mirror(&bd, &server, moved.seq).unwrap();
    assert_eq!(
        done,
        Mirrored {
            seq: moved.seq + 3,
            status_bd_lacks: vec![("tt-3".into(), "in_review".into())],
            ..Default::default()
        }
    );
    let now = bd.tasks().unwrap();
    // `done` is the server's word for bd's `closed`, closed when it last changed.
    assert_eq!(now["tt-2"].fields["status"], "closed");
    assert_eq!(now["tt-2"].fields["closed_at"], "2026-12-04T00:00:00Z");
    assert!(now.contains_key("t-0a1b"));
    // The task bd can't hold as it is now stays as bd had it.
    assert!(now["tt-3"].same(&held));
    // Read again, nothing is put back, and the same task is named.
    let again = mirror(&bd, &server, done.seq).unwrap();
    assert_eq!(again.status_bd_lacks, done.status_bd_lacks);
    assert!(again.put_back.is_empty(), "{again:?}");
    assert_eq!(bd.tasks().unwrap(), now);
}

#[test]
fn the_tasks_bd_doesnt_take_are_listed_and_the_others_still_named() {
    let Some((_dir, bd)) = tracker() else { return };
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    bd.write(&["update", "tt-3", "--title", "Forced"], None)
        .unwrap();
    // bd drops a link to a task it doesn't have.
    server.change(
        "tt-2",
        json!({ "dependencies": [{ "depends_on_id": "tt-99", "type": "blocks" }], "updated_at": "2026-12-04T00:00:00Z" }),
    );
    let done = mirror(&bd, &server, moved.seq).unwrap();
    assert_eq!(
        (done.not_taken, done.put_back),
        (vec!["tt-2".to_string()], vec!["tt-3".to_string()])
    );
    assert_ne!(bd.tasks().unwrap()["tt-3"].fields["title"], "Forced");
    // Nobody changed tt-2 in bd, so a later run doesn't say they did.
    let again = mirror(&bd, &server, done.seq).unwrap();
    assert_eq!(
        (again.not_taken, again.put_back),
        (vec!["tt-2".to_string()], vec![])
    );
}

#[test]
fn a_comment_held_by_another_task_gets_an_id_of_its_own() {
    let c = |text: &str| json!({ "author": "fern", "text": text, "created_at": "2026-12-05T00:00:00Z" });
    let task = |id: &str, comments: Vec<Value>| Task {
        id: id.into(),
        fields: Row::new(),
        comments,
    };
    let ids = |here: &[Task]| {
        let here: BTreeMap<String, Task> = here
            .iter()
            .map(|t| (t.id.clone(), task(&t.id, t.comments.clone())))
            .collect();
        let mut said = vec![c("moved"), c("new")];
        own_ids("tt-2", &mut said, &here);
        said.iter()
            .map(|c| c["id"].as_str().map(str::to_string))
            .collect::<Vec<_>>()
    };
    // Held by no other task (or only by its own): bd picks the id.
    assert_eq!(ids(&[task("tt-2", vec![c("moved")])]), [None, None]);
    // Held by a task it was renamed to: an id of its own, the same each time, shaped as a UUID.
    let once = ids(&[task("tt-22", vec![c("moved")])]);
    assert_eq!(once, ids(&[task("tt-22", vec![c("moved")])]));
    let id = once[0].clone().expect("an id");
    assert_eq!(once[1], None);
    let parts: Vec<usize> = id.split('-').map(str::len).collect();
    assert_eq!(parts, [8, 4, 4, 4, 12], "{id}");
    assert!(
        id.chars().all(|c| c == '-' || c.is_ascii_hexdigit()),
        "{id}"
    );
    // Renamed twice: a different id again.
    let twice = ids(&[
        task("tt-22", vec![c("moved")]),
        task("tt-23", vec![c("moved")]),
    ]);
    assert!(twice[0].is_some() && twice[0] != once[0]);
}

#[test]
fn a_mirror_told_to_stop_writes_nothing_to_bd() {
    let Some((_dir, bd)) = tracker() else { return };
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    server.change(
        "tt-3",
        json!({ "title": "Renamed", "updated_at": "2026-12-04T00:00:00Z" }),
    );
    let before = bd.tasks().unwrap();
    let stopped = mirror_while(&bd, &server, moved.seq, &|| false).unwrap_err();
    assert_eq!(stopped, NotMirrored::Stopped);
    assert_eq!(bd.tasks().unwrap(), before);
    // Going on, the change reaches bd.
    mirror_while(&bd, &server, moved.seq, &|| true).unwrap();
    assert_eq!(bd.title("tt-3"), "Renamed");
}

#[test]
fn a_mirror_stopped_after_reading_its_tasks_writes_nothing_to_bd() {
    let Some((_dir, bd)) = tracker() else { return };
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    // A label taken off on the server: bd's copy has its own label to remove before the import.
    server.change(
        "tt-2",
        json!({ "title": "Renamed", "labels": ["b"], "updated_at": "2026-12-04T00:00:00Z" }),
    );
    let before = bd.tasks().unwrap();
    // Going on through all three tasks and the memories, then told to stop before any write.
    let asked = Cell::new(0);
    let go_on = || {
        asked.set(asked.get() + 1);
        asked.get() <= 4
    };
    let stopped = mirror_while(&bd, &server, moved.seq, &go_on).unwrap_err();
    assert_eq!((stopped, asked.get()), (NotMirrored::Stopped, 5));
    assert_eq!(
        bd.tasks().unwrap()["tt-2"].labels(),
        before["tt-2"].labels()
    );
    assert_eq!(bd.tasks().unwrap(), before);
    // The next pass finds nothing anyone changed in bd.
    let done = mirror(&bd, &server, moved.seq).unwrap();
    assert!(done.put_back.is_empty(), "{done:?}");
    assert_eq!(bd.title("tt-2"), "Renamed");
}

#[test]
fn what_a_mirror_found_is_kept_when_bd_wont_take_a_memory() {
    let Some((_dir, bd)) = tracker() else { return };
    let server = Fake::default();
    let moved = import(&bd, &server).unwrap();
    bd.write(&["update", "tt-3", "--title", "Forced"], None)
        .unwrap();
    // bd keeps no empty memory.
    server.remember("empty", Some(""));
    let done = mirror(&bd, &server, moved.seq).unwrap();
    assert_eq!(done.put_back, ["tt-3"]);
    assert_eq!(bd.title("tt-3"), "Other");
    assert_eq!(
        done.error.as_deref(),
        Some("bd didn't take the project server's version of empty.")
    );
}

#[test]
fn an_ask_made_once_isnt_sent_again_when_no_answer_comes() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let at = format!("http://{}", listener.local_addr().unwrap());
    let seen = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let count = seen.clone();
    // one-shot: a stand-in server that ends with the test run.
    std::thread::spawn(move || {
        // More than an ask sent once makes, so a second would be counted.
        for connection in listener.incoming().take(3) {
            count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let mut connection = connection.unwrap();
            // Read, so the ask got there, and hung up on.
            let _ = std::io::Read::read(&mut connection, &mut [0; 1024]);
        }
    });
    let server = Project::new(&at, "r1", std::sync::Arc::new(|_| Ok("t".into())));
    let why = server.ask_once("POST", "/import/finish", Some(json!({})));
    assert_eq!(why.unwrap_err().code, None);
    assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 1);
}

/// Loses what it answers to the first batch with anything in it, for this reason, and nothing after.
struct UnreadBatch<'a>(&'a Fake, Cell<bool>, &'a str);

impl Server for UnreadBatch<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let batch = body.as_ref().is_some_and(|b| b.get("tasks").is_some());
        let said = self.0.ask(method, path, body)?;
        if batch && !self.1.replace(true) {
            return Err(Refusal {
                code: None,
                why: self.2.into(),
            });
        }
        Ok(said)
    }
}

/// Set for the copy of this test program that runs with no room to write.
const FULL: &str = "YOKE_TEST_FULL_DISK";

#[test]
fn a_full_disk_leaves_bds_settings_as_they_were() {
    let bd_in = |folder: &std::path::Path| Bd {
        folder: folder.into(),
        path: folder.join("bin").display().to_string() + ":/usr/bin:/bin",
        room: "r1".into(),
    };
    if let Some(folder) = std::env::var_os(FULL) {
        let bd = bd_in(folder.as_ref());
        let shut = bd.shut_here().unwrap();
        let why = if shut { bd.unlock() } else { bd.lock() }.unwrap_err();
        assert!(why.contains("bd's settings"), "{why}");
        assert!(!why.contains("os error"), "{why}");
        return;
    }
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (bin, config) = (dir.path().join("bin"), dir.path().join("config.yaml"));
    std::fs::create_dir(&bin).unwrap();
    // Says where its files are, which is all that is asked of it before the settings are written.
    let says = format!(
        "#!/bin/sh\necho '{}'\n",
        serde_json::json!({ "path": dir.path() })
    );
    std::fs::write(bin.join("bd"), says).unwrap();
    std::fs::set_permissions(bin.join("bd"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let theirs = "issue-prefix: tt\nsync.remote: theirs\n";
    for held in [theirs.to_string(), format!("{theirs}{}\n", lock_line("r1"))] {
        std::fs::write(&config, &held).unwrap();
        // No file this copy writes may hold a byte, as on a full disk.
        let out = std::process::Command::new("/bin/sh")
            .args(["-c", r#"trap "" XFSZ; ulimit -f 0; exec "$0" "$@""#])
            .arg(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "project_tasks::tests::a_full_disk_leaves_bds_settings_as_they_were",
            ])
            .env(FULL, dir.path())
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert_eq!(std::fs::read_to_string(&config).unwrap(), held, "{said}");
        assert!(out.status.success(), "{said}");
        assert!(said.contains("1 passed"), "{said}");
        let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().flatten().collect();
        assert_eq!(left.len(), 2, "only bin and config.yaml: {left:?}");
    }
}

#[test]
fn bds_settings_keep_their_mode_and_stay_a_link_where_they_were_one() {
    use std::os::unix::fs::PermissionsExt;
    let Some((dir, bd)) = tracker_with(&[]) else {
        return;
    };
    let config = dir.path().join(".beads/config.yaml");
    let real = dir.path().join("kept.yaml");
    std::fs::rename(&config, &real).unwrap();
    std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::os::unix::fs::symlink(&real, &config).unwrap();
    bd.lock().unwrap();
    assert!(std::fs::read_to_string(&real).unwrap().contains(LOCK));
    bd.unlock().unwrap();
    assert!(config.symlink_metadata().unwrap().is_symlink());
    let mode = real.metadata().unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[test]
fn a_bd_that_doesnt_refuse_writes_isnt_taken_for_one_that_does() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("read-only-api");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("config.yaml"), "a: b\n").unwrap();
    let at = folder.display();
    let script = format!(
        r#"#!/bin/sh
case $1 in
where) echo '{{"path":"{at}"}}' ;;
export) echo '{{"title":"Words of a task"}}'; echo 'Error: locked' >&2; exit 1 ;;
*) echo 'Error: no task in {at}' >&2; exit 1 ;;
esac
"#
    );
    std::fs::write(dir.path().join("bd"), script).unwrap();
    let mode = std::fs::Permissions::from_mode(0o755);
    std::fs::set_permissions(dir.path().join("bd"), mode).unwrap();
    let bd = Bd {
        folder: folder.clone(),
        path: format!("{}:/usr/bin:/bin", dir.path().display()),
        room: "r1".into(),
    };
    assert_eq!(
        bd.lock().unwrap_err(),
        "This bd can't be made read-only. Yoke's log says what it answered. Update bd, then try again."
    );
    // The log has why bd failed, never the tasks it gave, and once an hour while it stays the same.
    let out = bd.ask(&["export"], None).unwrap();
    assert!(out.stdout.contains("Words of a task"));
    assert_eq!(
        bd.failure("export", &out),
        format!("bd export in {at}: exit Some(1): Error: locked")
    );
    let (mut said, start) = (BTreeMap::new(), Instant::now());
    let mut at = |line, minutes: u64| {
        let now = start + Duration::from_secs(minutes * 60);
        say_again(&mut said, line, now)
    };
    assert!(at("one", 0) && at("two", 1));
    assert!(!at("one", 59));
    assert!(at("one", 61));
}

#[test]
fn a_bd_that_fails_is_told_in_plain_words() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let stand_in = |name: &str, script: &str| {
        let bin = dir.path().join(name);
        std::fs::create_dir(&bin).unwrap();
        std::fs::write(bin.join("bd"), format!("#!/bin/sh\n{script}\nexit 3\n")).unwrap();
        let mode = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(bin.join("bd"), mode).unwrap();
        bin
    };
    let fails = stand_in("fails", "echo 'Error: panic' >&2");
    let other = stand_in("other", r#"echo '{"error":"other"}'"#);
    let bd = Bd {
        folder: dir.path().into(),
        path: fails.to_str().unwrap().into(),
        room: String::new(),
    };
    assert_eq!(
        bd.export().err().unwrap(),
        format!(
            "bd couldn't do what Yoke asked in {}. Yoke's log says why.",
            dir.path().display()
        )
    );
    // One that fails, one that answers something else, and none at all.
    for path in [&fails, &other, &dir.path().join("none")] {
        let bd = Bd {
            folder: dir.path().into(),
            path: path.to_str().unwrap().into(),
            room: String::new(),
        };
        let whys = [
            bd.home().unwrap_err(),
            bd.shut_here().unwrap_err(),
            bd.lock().unwrap_err(),
            bd.unlock().unwrap_err(),
        ];
        let [why, ..] = &whys;
        assert!(whys.iter().all(|other| other == why), "{whys:?}");
        assert!(
            why.starts_with("Yoke couldn't ask bd where it keeps its files for "),
            "{why}"
        );
        assert!(
            why.ends_with(". Check that bd works there, then try again."),
            "{why}"
        );
    }
}

/// A real `Project` asked to add a task, over a server that gives each connection the next of
/// `answers` (an empty one hangs up); its sign-in works `tokens` times.
fn asked_over_http(answers: &'static [&'static str], tokens: usize) -> Refusal {
    let add = Some(json!({ "title": "Water" }));
    over_http("POST", add, answers, tokens)
}

fn over_http(
    method: &str,
    body: Option<Value>,
    answers: &'static [&'static str],
    tokens: usize,
) -> Refusal {
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    // An open connection keeps the port from every other test once the stand-in stops listening.
    let _near = std::net::TcpStream::connect(addr).unwrap();
    let (_far, _) = listener.accept().unwrap();
    let at = format!("http://{addr}");
    let end = if body.is_some() { "Water" } else { "\r\n\r\n" };
    // one-shot: a local stand-in with one response per expected request
    std::thread::spawn(move || {
        for answer in answers {
            let (mut c, _) = listener.accept().unwrap();
            let mut got = Vec::new();
            let mut part = [0; 1024];
            while !String::from_utf8_lossy(&got).contains(end) {
                match c.read(&mut part) {
                    Ok(n) if n > 0 => got.extend(&part[..n]),
                    _ => break,
                }
            }
            let _ = c.write_all(answer.as_bytes());
        }
    });
    let left = AtomicUsize::new(tokens);
    let server = at.clone();
    let token: crate::relay::Token = std::sync::Arc::new(move |asked: &str| {
        assert_eq!(asked, server, "asked for another server's token");
        if left.load(SeqCst) == 0 {
            return Err("Signed out.".to_string());
        }
        left.fetch_sub(1, SeqCst);
        Ok("token".to_string())
    });
    super::Project::new(&at, "room", token)
        .ask(method, "/tasks", body)
        .unwrap_err()
}

#[test]
fn a_write_the_server_may_have_taken_says_so() {
    const GARBLED: &str =
        "HTTP/1.1 201 Created\r\nContent-Length: 4\r\nConnection: close\r\n\r\noops";
    const REFUSED: &str =
        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}";
    assert!(asked_over_http(&[GARBLED], 1).maybe_done());
    assert!(asked_over_http(&[""], 1).maybe_done());
    assert!(asked_over_http(&["", "", ""], 3).maybe_done());
    let signed_out = asked_over_http(&["", REFUSED], 2);
    assert!(signed_out.maybe_done());
    assert_eq!(
        signed_out.why,
        "The project server may have done that already. The project server didn't accept your sign-in. Sign out, log in again, then try again."
    );
    assert!(over_http("DELETE", None, &["", REFUSED], 2).maybe_done());
    let read = over_http("GET", None, &[GARBLED], 1);
    assert!(!read.maybe_done());
    assert!(read
        .why
        .starts_with("Yoke couldn't read the project server's answer"));
    // Sent at the first try, and then nobody listens any more.
    assert!(asked_over_http(&[""], 3).maybe_done());
    const BUSY: &str = "HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    assert!(asked_over_http(&[BUSY], 3).maybe_done());
    // Nobody listens there, so no try sent it.
    let token: crate::relay::Token = std::sync::Arc::new(|_: &str| Ok("token".to_string()));
    let unsent = super::Project::new("http://127.0.0.1:9", "room", token)
        .ask("POST", "/tasks", Some(json!({ "title": "Water" })))
        .unwrap_err();
    assert!(!unsent.maybe_done(), "{unsent:?}");
    assert_eq!(
        unsent.why,
        "Yoke couldn't connect to the project server: Connection Failed."
    );
    assert!(super::no_answer(&unsent.why));
    // Nothing was sent, or it was turned away at the first try.
    assert!(!asked_over_http(&[], 0).maybe_done());
    assert!(!asked_over_http(&[REFUSED], 1).maybe_done());
}
