//! `bd` on a Mac once its project's tasks live on the server: a copy to read, which only the node
//! writes, from the server's log.
//!
//! [`Mirror::lock`] sets bd's own `readonly` for the project, so every bd there, whoever runs it,
//! refuses to write. The node's writes pass `--readonly=false`. bd's setting doesn't cover `bd
//! import`, `bd rename` or `bd dolt pull`, and anyone can pass that flag, so [`Mirror::refresh`]
//! compares every task with the server's, adds what the server didn't write to a file, which the
//! node tells the person about, and puts the server's back.

use crate::exec::{self, Spec};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Writing thousands of tasks the first time takes bd about 10 ms each.
const CALL_TIMEOUT: Duration = Duration::from_secs(600);
/// Taking one task out can change others in bd, which the next pass puts back. The last only looks.
const PASSES: usize = 4;
/// How many tasks one `bd delete` names, well inside the longest command macOS runs.
const DELETE_MAX: usize = 500;

pub struct Mirror<'a> {
    /// The project's folder.
    pub folder: &'a Path,
    /// The `PATH` bd is found on.
    pub path: &'a str,
    /// Where what the server didn't write is kept, a JSON task per line. Outside the project, so
    /// nobody commits it.
    pub kept: &'a Path,
}

impl Mirror<'_> {
    fn bd(&self, args: &[&str], stdin: Option<&str>) -> Result<String, String> {
        // These would point bd at another project than the folder's.
        let here = ["-u", "BEADS_DIR", "-u", "BEADS_DB", "bd"];
        let args: Vec<String> = here.iter().chain(args).map(|a| a.to_string()).collect();
        let out = exec::run(Spec {
            program: "env",
            args: &args,
            cwd: self.folder,
            path: self.path,
            stdin,
            timeout: CALL_TIMEOUT,
        })
        .map_err(|e| format!("bd: {e}"))?;
        if out.success() {
            Ok(out.stdout)
        } else {
            Err(format!("bd: {}", out.stderr.trim()))
        }
    }

    /// A write of the node's own. `--sandbox` keeps bd from pushing the copy to a remote.
    fn write(&self, args: &[&str], stdin: Option<&str>) -> Result<(), String> {
        self.bd(&[&["--readonly=false", "--sandbox"], args].concat(), stdin)
            .map(drop)
    }

    /// Make `bd` here read-only, and prove that it is. Called before the tasks are read for the
    /// import, so nothing written in between is missed.
    pub fn lock(&self) -> Result<(), String> {
        self.set_readonly(true)?;
        self.locked().or_else(|e| self.unlock().and(Err(e)))
    }

    fn locked(&self) -> Result<(), String> {
        // A write that would change nothing even if bd let it through.
        match self.bd(&["update", "no-such-task", "--title", "x"], None) {
            Err(e) if e.contains("read-only mode") => Ok(()),
            said => Err(format!(
                "bd doesn't keep this project read-only. {}",
                said.err().unwrap_or_default()
            )),
        }
    }

    /// Let `bd` write here again: only for an import the server refused.
    pub fn unlock(&self) -> Result<(), String> {
        self.set_readonly(false)
    }

    /// In bd's settings for this Mac alone, so the project's own `config.yaml` isn't changed.
    fn set_readonly(&self, on: bool) -> Result<(), String> {
        let said: Value = serde_json::from_str(&self.bd(&["where", "--json"], None)?)
            .map_err(|e| format!("bd where: {e}"))?;
        let beads = PathBuf::from(said["path"].as_str().ok_or("bd where named no folder")?);
        let file = beads.join("config.local.yaml");
        let old = match std::fs::read_to_string(&file) {
            Ok(s) => s,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(format!("couldn't read bd's settings: {e}")),
        };
        let tmp = file.with_extension("yaml.tmp");
        std::fs::write(&tmp, with_readonly(&old, on))
            .and_then(|_| std::fs::rename(&tmp, &file))
            .map_err(|e| format!("couldn't change bd's settings: {e}"))
    }

    /// Make `bd` here say what the server does, writing only the tasks that differ. `tasks` is
    /// every task the server has, in its own fields, each with its `comments` as `{author, text,
    /// created_at}`. What the server didn't write is in [`Mirror::kept`] before it is undone here,
    /// but for a change that left the task's time older than the server's: that reads as one the
    /// server has since changed. Only for a locked project: in any other, bd's tasks are its own.
    pub fn refresh(&self, tasks: &[Value]) -> Result<(), String> {
        self.locked()?;
        let ids: BTreeSet<&str> = tasks.iter().filter_map(|t| t["id"].as_str()).collect();
        if ids.len() != tasks.len() {
            return Err("The server's tasks don't each have an id of their own.".into());
        }
        // Each task as first read, for the fields the server doesn't hold.
        let mut first = BTreeMap::new();
        for pass in 0..PASSES {
            let here = rows(&self.bd(&["export"], None)?);
            if pass == 0 {
                first = here.clone();
                if tasks.is_empty() && !here.is_empty() {
                    return Err("The server has none of this project's tasks, and bd has.".into());
                }
            }
            let differ: Vec<(&Value, Option<&Value>)> = tasks
                .iter()
                .map(|t| (t, here.get(t["id"].as_str().unwrap_or_default())))
                .filter(|(t, h)| h.is_none_or(|h| seen(h, &ids) != seen(t, &ids)))
                .collect();
            // bd can't take a comment off a task, so a task with one too many is made again.
            let mut remove: Vec<&Value> = here
                .iter()
                .filter(|(id, _)| !ids.contains(id.as_str()))
                .map(|(_, h)| h)
                .collect();
            let again = |t: &Value, h: &Value| !extra(h, t, comments).is_empty();
            remove.extend(differ.iter().filter_map(|(t, h)| h.filter(|h| again(t, h))));
            if pass == 0 {
                // The server's every change moves a task's time on, but for a new comment's.
                let ours = |t: &Value, h: &Value| {
                    time(h) > time(t) || time(h) == time(t) && fields(h, &ids) != fields(t, &ids)
                };
                let changed = differ
                    .iter()
                    .filter_map(|(t, h)| h.filter(|h| !again(t, h) && ours(t, h)));
                self.keep(remove.iter().copied().chain(changed))?;
            }
            if differ.is_empty() && remove.is_empty() {
                return Ok(());
            }
            if pass + 1 == PASSES {
                break;
            }
            let gone: Vec<&str> = remove.iter().filter_map(|h| h["id"].as_str()).collect();
            for ids in gone.chunks(DELETE_MAX) {
                self.write(&[&["delete", "--force", "--"], ids].concat(), None)?;
            }
            // An import adds to a task's labels and links and never takes one away.
            let mut unlink = String::new();
            for (t, h) in &differ {
                let Some(h) = h.filter(|h| !again(t, h)) else {
                    continue;
                };
                let id = h["id"].as_str().unwrap_or_default();
                let labels = extra(h, t, labels);
                if !labels.is_empty() {
                    let off: Vec<String> = labels
                        .iter()
                        .map(|l| format!("--remove-label={l}"))
                        .collect();
                    let off = off.iter().map(String::as_str);
                    let args: Vec<&str> = ["update", id].into_iter().chain(off).collect();
                    self.write(&args, None)?;
                }
                for (_, to) in extra(h, t, |v| links(v, &ids)) {
                    unlink += &format!("dep remove {id} {to}\n");
                }
            }
            if !unlink.is_empty() {
                self.write(&["batch"], Some(&unlink))?;
            }
            let lines: String = differ
                .iter()
                .map(|(t, _)| {
                    let was = first.get(t["id"].as_str().unwrap_or_default());
                    format!("{}\n", for_bd(t, was, &ids))
                })
                .collect();
            if !lines.is_empty() {
                self.write(&["import", "--allow-stale", "-"], Some(&lines))?;
            }
        }
        Err("bd's copy of this project's tasks still differs from the server's.".into())
    }

    /// Adds `strays` to the file, but for any already there from a refresh that didn't finish.
    fn keep<'v>(&self, strays: impl Iterator<Item = &'v Value>) -> Result<(), String> {
        let strays: Vec<String> = strays.map(Value::to_string).collect();
        if strays.is_empty() {
            return Ok(());
        }
        let add = || {
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .read(true)
                .append(true)
                .open(self.kept)?;
            let mut had = String::new();
            file.read_to_string(&mut had)?;
            let had: BTreeSet<&str> = had.lines().collect();
            let new: String = strays
                .iter()
                .filter(|l| !had.contains(l.as_str()))
                .map(|l| format!("{l}\n"))
                .collect();
            file.write_all(new.as_bytes())?;
            file.sync_all()
        };
        add().map_err(|e: std::io::Error| format!("couldn't keep what bd had: {e}"))
    }
}

const READONLY_NOTE: &str =
    "# This project's tasks live on its Yoke server. bd here is a copy to read.\n";

/// bd's settings with the top-level `readonly` on, or gone.
fn with_readonly(old: &str, on: bool) -> String {
    let mut new: String = old
        .split_inclusive('\n')
        .filter(|l| !l.starts_with("readonly:") && *l != READONLY_NOTE)
        .collect();
    if on {
        if !new.is_empty() && !new.ends_with('\n') {
            new.push('\n');
        }
        new.push_str(READONLY_NOTE);
        new.push_str("readonly: true\n");
    }
    new
}

/// The tasks in `bd export`'s lines, by id.
fn rows(jsonl: &str) -> BTreeMap<String, Value> {
    jsonl
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|v| Some((v["id"].as_str()?.to_string(), v)))
        .collect()
}

/// The fields the server and bd both hold under one name, as one value each.
const FIELDS: [&str; 8] = [
    "title",
    "description",
    "status",
    "issue_type",
    "priority",
    "assignee",
    "close_reason",
    "defer_until",
];

/// A time to the second, which is all bd keeps. Both write UTC, the server with a fraction.
fn seconds(v: &Value) -> Option<String> {
    Some(format!("{}Z", v.as_str()?.get(..19)?))
}

fn time(task: &Value) -> Option<String> {
    seconds(&task["updated_at"])
}

fn list(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten()
}

fn string(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn labels(task: &Value) -> BTreeSet<String> {
    list(&task["labels"]).map(string).collect()
}

/// A task's links as (type, the task it names), its parent among them. bd drops a link to a task
/// it doesn't have, so one the server doesn't have either is left out.
fn links(task: &Value, ids: &BTreeSet<&str>) -> BTreeSet<(String, String)> {
    let parent = task["parent"].as_str();
    list(&task["dependencies"])
        .filter(|d| parent.is_none() || d["type"] != "parent-child")
        .map(|d| (string(&d["type"]), string(&d["depends_on_id"])))
        .chain(parent.map(|p| ("parent-child".to_string(), p.to_string())))
        .filter(|(_, to)| ids.contains(to.as_str()))
        .collect()
}

fn comments(task: &Value) -> BTreeSet<(Option<String>, String, String)> {
    list(&task["comments"])
        .map(|c| {
            (
                seconds(&c["created_at"]),
                string(&c["author"]),
                string(&c["text"]),
            )
        })
        .collect()
}

/// What `here` has of something that `server` doesn't.
fn extra<T: Ord>(here: &Value, server: &Value, of: impl Fn(&Value) -> BTreeSet<T>) -> Vec<T> {
    let wanted = of(server);
    of(here)
        .into_iter()
        .filter(|x| !wanted.contains(x))
        .collect()
}

/// An epic's place, which the server keeps as `rank` and bd in its metadata.
fn rank(task: &Value) -> &Value {
    match &task["metadata"]["rank"] {
        Value::Null => &task["rank"],
        r => r,
    }
}

/// Everything the server holds about a task, written alike for the server's copy and bd's.
fn seen(task: &Value, ids: &BTreeSet<&str>) -> Value {
    json!([fields(task, ids), time(task), comments(task)])
}

fn fields(task: &Value, ids: &BTreeSet<&str>) -> Value {
    let one = |f: &str| match &task[f] {
        Value::String(s) if s.is_empty() => Value::Null,
        v if f == "defer_until" => json!(seconds(v)),
        v => v.clone(),
    };
    json!([FIELDS.map(one), rank(task), labels(task), links(task, ids)])
}

/// The server's `task` as a line `bd import` takes. An import empties a field its line leaves out,
/// so what only bd holds, such as notes and design, comes from `was`, the task as bd had it.
fn for_bd(task: &Value, was: Option<&Value>, ids: &BTreeSet<&str>) -> Value {
    let mut t = was
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_else(Map::new);
    for f in FIELDS.iter().chain(&["created_at", "created_by"]) {
        t.insert(f.to_string(), task[*f].clone());
    }
    for f in ["updated_at", "closed_at"] {
        t.insert(f.into(), json!(seconds(&task[f])));
    }
    let mut metadata = t
        .get("metadata")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    metadata.remove("rank");
    if !task["rank"].is_null() {
        metadata.insert("rank".into(), task["rank"].clone());
    }
    t.insert("metadata".into(), metadata.into());
    t.insert("id".into(), task["id"].clone());
    t.insert("labels".into(), json!(labels(task)));
    let links = links(task, ids)
        .into_iter()
        .map(|(kind, to)| json!({"issue_id": task["id"], "depends_on_id": to, "type": kind}));
    t.insert("dependencies".into(), links.collect());
    // bd knows a comment it already has by its author, words and time.
    let comments = comments(task).into_iter().map(|(at, author, text)| {
        json!({"issue_id": task["id"], "author": author, "text": text, "created_at": at})
    });
    t.insert("comments".into(), comments.collect());
    t.retain(|_, v| !v.is_null());
    t.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_readonly_setting_replaces_one_already_there() {
        let old = "actor: me\nreadonly: false\n  readonly: nested";
        let on = with_readonly(old, true);
        assert!(on.starts_with("actor: me\n  readonly: nested\n"));
        assert!(on.ends_with("\nreadonly: true\n"), "{on}");
        assert_eq!(with_readonly(&on, true), on);
        assert_eq!(with_readonly(&on, false), "actor: me\n  readonly: nested\n");
    }

    #[test]
    fn a_line_for_bd_says_what_the_server_does_and_keeps_what_only_bd_holds() {
        let server = server();
        let ids: BTreeSet<&str> = server.iter().filter_map(|t| t["id"].as_str()).collect();
        let was = json!({"id": "zz-1", "notes": "mine", "title": "old", "assignee": "Ben",
            "labels": ["old"], "metadata": {"team": "web", "rank": 9}});
        for t in &server {
            assert_eq!(seen(&for_bd(t, None, &ids), &ids), seen(t, &ids));
            assert_eq!(seen(&for_bd(t, Some(&was), &ids), &ids), seen(t, &ids));
        }
        let one = for_bd(&server[0], Some(&was), &ids);
        assert_eq!(one["notes"], "mine");
        assert_eq!(one["metadata"], json!({"team": "web", "rank": 3}));
        assert!(one.get("assignee").is_none());
        assert_eq!(extra(&was, &server[0], labels), ["old"]);
    }

    #[test]
    fn what_is_kept_is_kept_once() {
        let dir = tempfile::tempdir().unwrap();
        let kept = dir.path().join("kept.jsonl");
        let m = Mirror {
            folder: dir.path(),
            path: "",
            kept: &kept,
        };
        let (a, b) = (json!({"id": "a"}), json!({"id": "b"}));
        m.keep([&a].into_iter()).unwrap();
        m.keep([&a, &b].into_iter()).unwrap();
        assert_eq!(std::fs::read_to_string(&kept).unwrap().lines().count(), 2);
    }

    /// A folder with a real `bd` project in it.
    struct Place {
        dir: tempfile::TempDir,
        folder: PathBuf,
        kept: PathBuf,
        path: String,
    }

    impl Place {
        /// `None` where bd isn't installed, as on CI.
        fn new() -> Option<Place> {
            let dir = tempfile::tempdir().unwrap();
            let p = Place {
                folder: dir.path().join("project"),
                kept: dir.path().join("kept.jsonl"),
                path: std::env::var("PATH").unwrap_or_default(),
                dir,
            };
            std::fs::create_dir(&p.folder).unwrap();
            if p.bd(&["--version"]).is_err() {
                eprintln!("skipped: bd isn't installed");
                return None;
            }
            git(&p.folder, &["init", "-q"]);
            p.bd(&["init", "--prefix", "zz", "--non-interactive"])
                .unwrap();
            // Not whatever project `BEADS_DIR` names.
            let at: Value = serde_json::from_str(&p.bd(&["where", "--json"]).unwrap()).unwrap();
            let at = std::fs::canonicalize(at["path"].as_str().unwrap()).unwrap();
            assert!(at.starts_with(std::fs::canonicalize(&p.folder).unwrap()));
            Some(p)
        }

        fn mirror(&self) -> Mirror<'_> {
            Mirror {
                folder: &self.folder,
                path: &self.path,
                kept: &self.kept,
            }
        }

        fn bd(&self, args: &[&str]) -> Result<String, String> {
            self.mirror().bd(args, None)
        }

        fn all(&self) -> BTreeMap<String, Value> {
            rows(&self.bd(&["export"]).unwrap())
        }

        fn kept(&self) -> Vec<Value> {
            let kept = std::fs::read_to_string(&self.kept).unwrap_or_default();
            kept.lines()
                .map(|l| serde_json::from_str(l).unwrap())
                .collect()
        }

        /// Refresh, and check that bd then reads as the server does. Returns what it kept.
        fn refresh(&self, server: &[Value]) -> Vec<String> {
            let before = self.kept().len();
            self.mirror().refresh(server).unwrap();
            let found = self.kept().split_off(before);
            let (all, ids) = (self.all(), server.iter().map(|t| t["id"].as_str().unwrap()));
            let ids: BTreeSet<&str> = ids.collect();
            assert_eq!(all.len(), server.len());
            for t in server {
                let id = t["id"].as_str().unwrap();
                assert_eq!(seen(&all[id], &ids), seen(t, &ids));
            }
            let mut titles: Vec<_> = found.iter().map(|t| string(&t["title"])).collect();
            titles.sort();
            titles
        }
    }

    fn git(folder: &Path, args: &[&str]) {
        let who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
        let ran = std::process::Command::new("git")
            .args(who.iter().chain(args))
            .current_dir(folder)
            .status();
        assert!(ran.unwrap().success());
    }

    fn task(id: &str, title: &str, at: &str) -> Value {
        json!({"id": id, "title": title, "description": "", "status": "open", "issue_type": "task",
            "priority": 2, "assignee": null, "labels": [], "parent": null, "dependencies": [],
            "closed_at": null, "seq": 4, "created_at": "2026-01-01T00:00:00Z", "created_by": "Ana",
            "updated_at": at})
    }

    /// An epic with a comment and a rank, and its task, which waits for another.
    fn server() -> Vec<Value> {
        let mut one = task("zz-1", "One", "2026-01-02T00:00:00.900Z");
        one["labels"] = json!(["kept", "soon off"]);
        one["rank"] = json!(3);
        one["comments"] = json!([{"author": "Ana", "text": "hello",
            "created_at": "2026-01-02T00:00:00.700Z"}]);
        let mut two = task("zz-2", "Two, after zz-3", "2026-01-02T00:00:00Z");
        two["parent"] = json!("zz-1");
        two["dependencies"] = json!([{"depends_on_id": "zz-3", "type": "blocks"}]);
        vec![one, two, task("zz-3", "Three", "2026-01-02T00:00:00Z")]
    }

    #[test]
    fn a_direct_bd_write_is_refused() {
        let Some(p) = Place::new() else { return };
        let config = p.folder.join(".beads/config.yaml");
        let before = std::fs::read(&config).unwrap();
        p.mirror().lock().unwrap();
        p.refresh(&server());
        for write in [
            &["create", "mine"][..],
            &["update", "zz-1", "--claim"],
            &["close", "zz-1"],
            &["comment", "zz-1", "hi"],
            &["label", "add", "zz-1", "x"],
            &["dep", "add", "zz-1", "zz-3"],
            &["delete", "zz-1", "--force"],
        ] {
            let e = p.bd(write).unwrap_err();
            assert!(e.contains("read-only mode"), "{write:?}: {e}");
        }
        assert!(p.refresh(&server()).is_empty());
        assert_eq!(std::fs::read(&config).unwrap(), before);
        p.mirror().unlock().unwrap();
        p.bd(&["create", "allowed again"]).unwrap();
    }

    #[test]
    fn a_write_bd_lets_through_is_kept_and_undone() {
        let Some(p) = Place::new() else { return };
        // Another copy of the project to pull from, with a task of its own.
        let remote = p.dir.path().join("remote.git");
        std::fs::create_dir(&remote).unwrap();
        git(&remote, &["init", "-q", "--bare"]);
        git(&p.folder, &["commit", "-q", "--allow-empty", "-m", "x"]);
        let url = remote.to_str().unwrap();
        git(&p.folder, &["push", "-q", url, "HEAD:main"]);
        p.bd(&[
            "dolt",
            "remote",
            "add",
            "origin",
            &format!("git+file://{url}"),
        ])
        .unwrap();
        p.bd(&["dolt", "push"]).unwrap();
        let other = Place {
            folder: p.dir.path().join("other"),
            kept: p.kept.clone(),
            path: p.path.clone(),
            dir: tempfile::tempdir().unwrap(),
        };
        git(p.dir.path(), &["clone", "-q", url, "other"]);
        other
            .bd(&["init", "--prefix", "zz", "--non-interactive"])
            .unwrap();
        other.bd(&["create", "pulled"]).unwrap();
        other.bd(&["dolt", "push"]).unwrap();

        p.mirror().lock().unwrap();
        assert!(p.refresh(&server()).is_empty());
        p.bd(&["dolt", "pull"]).unwrap();
        assert_eq!(p.refresh(&server()), ["pulled"]);

        p.bd(&["rename", "zz-3", "zz-9"]).unwrap();
        // bd also renames it in the words of tasks that name it.
        assert_eq!(p.refresh(&server()), ["Three", "Two, after zz-9"]);

        let mut mine = task("zz-1", "Mine now", "2027-01-01T00:00:00Z");
        mine["labels"] = json!(["extra"]);
        mine["comments"] = json!([{"author": "me", "text": "only here",
            "created_at": "2026-01-03T00:00:00Z"}]);
        let import = Some(format!("{mine}\n"));
        p.mirror().bd(&["import", "-"], import.as_deref()).unwrap();
        p.bd(&["--readonly=false", "create", "flagged"]).unwrap();
        assert_eq!(p.refresh(&server()), ["Mine now", "flagged"]);

        // Changes that keep the task's own time.
        let mut same = server().remove(2);
        same["labels"] = json!(["--sneaked in"]);
        same["dependencies"] =
            json!([{"issue_id": "zz-3", "depends_on_id": "zz-1", "type": "related"}]);
        let import = Some(format!("{same}\n"));
        p.mirror()
            .bd(&["import", "--allow-stale", "-"], import.as_deref())
            .unwrap();
        assert_eq!(p.refresh(&server()), ["Three"]);

        let words = |t: &Value| list(&t["comments"]).any(|c| c["text"] == "only here");
        assert!(p.kept().iter().any(words));
        // Nothing from the server is far likelier a fault than a project with no tasks left.
        assert!(p.mirror().refresh(&[]).is_err());
        assert_eq!(p.all().len(), 3);
    }

    #[test]
    fn the_servers_changes_arrive_and_what_only_bd_holds_stays() {
        let Some(p) = Place::new() else { return };
        // Unlocked, bd's tasks are the project's own, and a refresh would delete them.
        p.bd(&["create", "its own"]).unwrap();
        assert!(p.mirror().refresh(&server()).is_err());
        assert_eq!(p.all().len(), 1);
        p.mirror().lock().unwrap();
        p.refresh(&server());
        let write = ["--readonly=false", "update", "zz-1"];
        let notes = ["--notes", "my notes", "--design", "mine"];
        p.bd(&[&write[..], &notes].concat()).unwrap();
        p.bd(&[&write[..], &["--set-metadata", "team=web"]].concat())
            .unwrap();
        let mut now = server();
        now[0]["title"] = json!("One, renamed");
        now[0]["labels"] = json!(["kept"]);
        now[0]["rank"] = json!(1);
        now[0]["updated_at"] = json!("2099-01-01T00:00:00.100Z");
        now[1]["parent"] = Value::Null;
        now[1]["dependencies"] = json!([]);
        now[1]["status"] = json!("closed");
        now[1]["closed_at"] = json!("2099-01-01T00:00:00Z");
        now[1]["updated_at"] = json!("2099-01-01T00:00:00Z");
        assert!(p.refresh(&now).is_empty());
        let one = &p.all()["zz-1"];
        assert_eq!(one["notes"], "my notes");
        assert_eq!(one["design"], "mine");
        assert_eq!(one["metadata"], json!({"team": "web", "rank": 1}));
        // Reopened, and a comment, which doesn't change the task's own time.
        now[1]["status"] = json!("open");
        now[1]["closed_at"] = Value::Null;
        now[1]["updated_at"] = json!("2099-01-02T00:00:00Z");
        now[0]["comments"]
            .as_array_mut()
            .unwrap()
            .push(json!({"author": "Ben", "text": "new", "created_at": "2099-01-02T00:00:00Z"}));
        assert!(p.refresh(&now).is_empty());
        now[0]["rank"] = Value::Null;
        now[0]["updated_at"] = json!("2099-01-03T00:00:00Z");
        assert!(p.refresh(&now).is_empty());
        assert_eq!(p.all()["zz-1"]["notes"], "my notes");
    }
}
