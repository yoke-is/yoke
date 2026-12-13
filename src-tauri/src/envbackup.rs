//! Backing up a project's `.env` files to the 1Password vault the person chose.
//!
//! Each file is one Document item titled `<project id>/<path>`, tagged `yoke-env` and
//! `yoke-project:<project id>`, with two text fields: `yoke_path` (the path in the project, the
//! only place a path is read from) and `yoke_sha256` (the hash of what was sent, so a row can
//! say whether the file changed since). The project's name sits in the item's notes, for people.
//! Every `op` call goes through the `op` passed in, so the global stop and the timeout apply.

use crate::envfiles::{self, Found, GitState};
use crate::onepassword::{is_id, OpError, OpOutput};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

pub const ENV_TAG: &str = "yoke-env";
const PATH_FIELD: &str = "yoke_path";
const HASH_FIELD: &str = "yoke_sha256";

pub fn project_tag(project: &str) -> String {
    format!("yoke-project:{project}")
}

fn argv(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| s.to_string()).collect()
}

pub fn item_list_argv(vault: &str) -> Vec<String> {
    argv(&[
        "item", "list", "--vault", vault, "--tags", ENV_TAG, "--format", "json",
    ])
}

pub fn item_get_argv(item: &str, vault: &str) -> Vec<String> {
    argv(&["item", "get", item, "--vault", vault, "--format", "json"])
}

pub fn document_create_argv(file: &Path, title: &str, vault: &str, project: &str) -> Vec<String> {
    let tags = format!("{ENV_TAG},{}", project_tag(project));
    let file = file.to_string_lossy();
    argv(&[
        "document", "create", &file, "--title", title, "--vault", vault, "--tags", &tags,
        "--format", "json",
    ])
}

pub fn document_edit_argv(item: &str, file: &Path, vault: &str) -> Vec<String> {
    argv(&[
        "document",
        "edit",
        item,
        &file.to_string_lossy(),
        "--vault",
        vault,
    ])
}

/// Record the hash (and, on a new item, its path and the project's name) on the item.
pub fn stamp_argv(item: &str, vault: &str, hash: &str, new: Option<(&str, &str)>) -> Vec<String> {
    let mut a = argv(&["item", "edit", item, "--vault", vault]);
    a.push(format!("{HASH_FIELD}[text]={hash}"));
    if let Some((path, name)) = new {
        a.push(format!("{PATH_FIELD}[text]={path}"));
        a.push(format!("notesPlain={name}"));
    }
    a.extend(argv(&["--format", "json"]));
    a
}

pub fn archive_argv(item: &str, vault: &str) -> Vec<String> {
    argv(&["item", "delete", item, "--vault", vault, "--archive"])
}

/// A backup as 1Password holds it, read from `op item get`.
#[derive(Debug, Clone, PartialEq)]
pub struct Backup {
    pub item: String,
    /// `None` when the item has no readable path; such an item is never shown or restored.
    pub path: Option<String>,
    pub sha256: Option<String>,
    pub version: u64,
    pub tags: Vec<String>,
    pub updated_at: Option<String>,
}

#[derive(Deserialize)]
struct Listed {
    id: String,
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Deserialize)]
struct Got {
    id: String,
    version: u64,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    updated_at: Option<String>,
    #[serde(default)]
    fields: Vec<Field>,
}

#[derive(Deserialize)]
struct Field {
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    value: Option<String>,
}

fn unreadable(what: &str) -> OpError {
    OpError::Failed {
        code: None,
        message: format!("{what} wasn't readable"),
    }
}

/// One item from `op item get`'s answer. Its fields are only ever Yoke's own two and the
/// notes, never the document's contents, which only `op document get` returns.
fn parse_item(out: &OpOutput) -> Result<Backup, OpError> {
    let got: Got = serde_json::from_str(&out.stdout).map_err(|_| unreadable("an item"))?;
    let field = |name: &str| {
        got.fields
            .iter()
            .find(|f| f.label.as_deref() == Some(name))
            .and_then(|f| f.value.clone())
            .filter(|v| !v.is_empty())
    };
    Ok(Backup {
        path: field(PATH_FIELD).filter(|p| envfiles::is_env_path(p)),
        sha256: field(HASH_FIELD),
        item: got.id,
        version: got.version,
        tags: got.tags,
        updated_at: got.updated_at,
    })
}

/// The project's backups in `vault`. `op item list --tags` matches any of the tags, so the
/// project's tag is checked here.
pub fn backups(
    op: &dyn Fn(Vec<String>) -> Result<OpOutput, OpError>,
    vault: &str,
    project: &str,
) -> Result<Vec<Backup>, OpError> {
    let tag = project_tag(project);
    let listed: Vec<Listed> = serde_json::from_str(op(item_list_argv(vault))?.stdout.trim())
        .map_err(|_| unreadable("the item list"))?;
    let mut out = Vec::new();
    for item in listed.into_iter().filter(|i| i.tags.contains(&tag)) {
        if !is_id(&item.id) {
            continue;
        }
        let b = parse_item(&op(item_get_argv(&item.id, vault))?)?;
        if b.path.is_some() {
            out.push(b);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EnvState {
    BackedUp,
    /// Different from what was backed up.
    Changed,
    NeverBackedUp,
    /// In the vault, not on this Mac: the case on a new Mac.
    OnlyInVault,
    /// git tracks it, so it's never backed up or restored over.
    TrackedByGit,
    /// A backup without a hash Yoke can read.
    Unknown,
    /// Two items for one file; both are refused until one is gone.
    TwoBackups,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EnvRow {
    pub path: String,
    pub state: EnvState,
    /// An ignore rule covers the file. `None` when there's no file or git can't tell.
    pub ignored: Option<bool>,
    /// When the backup last changed in 1Password.
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EnvList {
    pub git: GitState,
    pub rows: Vec<EnvRow>,
}

/// Rows for the files on disk and the backups in the vault, joined on the path in the project.
pub fn rows(
    git: GitState,
    found: &[Found],
    hash: &dyn Fn(&str) -> Option<String>,
    backups: &[Backup],
) -> Vec<EnvRow> {
    let mut by_path: BTreeMap<&str, Vec<&Backup>> = BTreeMap::new();
    for b in backups {
        if let Some(p) = &b.path {
            by_path.entry(p).or_default().push(b);
        }
    }
    let mut rows = Vec::new();
    for f in found {
        let saved = by_path.remove(f.path.as_str()).unwrap_or_default();
        let state = if f.tracked {
            EnvState::TrackedByGit
        } else {
            match saved.as_slice() {
                [] => EnvState::NeverBackedUp,
                [b] => match (&b.sha256, hash(&f.path)) {
                    (Some(saved), Some(now)) if *saved == now => EnvState::BackedUp,
                    (Some(_), Some(_)) => EnvState::Changed,
                    _ => EnvState::Unknown,
                },
                _ => EnvState::TwoBackups,
            }
        };
        rows.push(EnvRow {
            path: f.path.clone(),
            state,
            ignored: (git == GitState::Repo).then_some(f.ignored),
            updated_at: newest(&saved),
        });
    }
    for (path, saved) in by_path {
        rows.push(EnvRow {
            path: path.to_string(),
            state: if saved.len() > 1 {
                EnvState::TwoBackups
            } else {
                EnvState::OnlyInVault
            },
            ignored: None,
            updated_at: newest(&saved),
        });
    }
    rows.sort_by(|a, b| a.path.cmp(&b.path));
    rows
}

fn newest(saved: &[&Backup]) -> Option<String> {
    saved.iter().filter_map(|b| b.updated_at.clone()).max()
}

/// What backing up one file did.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
    /// A new item; Undo may archive it while its version is still this one.
    Created {
        item: String,
        version: u64,
    },
    /// An existing item got the file. 1Password keeps its earlier version.
    Updated,
    /// The file reached 1Password but its hash didn't, so the row reads changed or unknown.
    /// `item` names a new item when its id came back, so the log can say which to remove.
    Unfinished {
        new_item: bool,
        item: Option<String>,
    },
    Failed {
        message: String,
    },
}

/// Where and what to back up: the project's own folder and id, the name people know it by, and
/// the vault chosen in Settings.
pub struct Target<'a> {
    pub root: &'a Path,
    pub project: &'a str,
    pub name: &'a str,
    pub vault: &'a str,
}

/// Back up the file at `path` in the project. `found` is a fresh scan, `saved` the project's
/// backups: a path that isn't in the scan, that git tracks, or that has two backups is refused.
pub fn back_up(
    op: &dyn Fn(Vec<String>) -> Result<OpOutput, OpError>,
    t: &Target,
    found: &[Found],
    saved: &[Backup],
    path: &str,
) -> Outcome {
    let failed = |m: &str| Outcome::Failed {
        message: m.to_string(),
    };
    let Some(f) = found.iter().find(|f| f.path == path) else {
        return failed("it isn't a .env file in the project now");
    };
    if f.tracked {
        return failed("git tracks it, so it isn't backed up");
    }
    let items: Vec<&Backup> = saved
        .iter()
        .filter(|b| b.path.as_deref() == Some(path))
        .collect();
    if items.len() > 1 {
        return failed("there are two backups of it in 1Password: keep one there first");
    }
    let file = match envfiles::inside(t.root, path) {
        Ok(f) => f,
        Err(e) => return failed(&e.to_string()),
    };
    let hash = match envfiles::sha256_file(&file) {
        Ok(h) => h,
        Err(_) => return failed("Yoke couldn't read it"),
    };
    let version = |out: OpOutput| -> Option<u64> {
        serde_json::from_str::<serde_json::Value>(&out.stdout)
            .ok()?
            .get("version")?
            .as_u64()
    };
    if let [b] = items.as_slice() {
        if let Err(e) = op(document_edit_argv(&b.item, &file, t.vault)) {
            return failed(&e.to_string());
        }
        return match op(stamp_argv(&b.item, t.vault, &hash, None)) {
            Ok(_) => Outcome::Updated,
            Err(_) => Outcome::Unfinished {
                new_item: false,
                item: None,
            },
        };
    }
    let title = format!("{}/{}", t.project, path);
    let created = match op(document_create_argv(&file, &title, t.vault, t.project)) {
        Ok(out) => out,
        Err(e) => return failed(&e.to_string()),
    };
    let Some(item) = serde_json::from_str::<serde_json::Value>(&created.stdout)
        .ok()
        .and_then(|v| v.get("uuid").and_then(|u| u.as_str()).map(str::to_string))
        .filter(|id| is_id(id))
    else {
        return Outcome::Unfinished {
            new_item: true,
            item: None,
        };
    };
    match op(stamp_argv(&item, t.vault, &hash, Some((path, t.name)))).map(version) {
        Ok(Some(version)) => Outcome::Created { item, version },
        _ => Outcome::Unfinished {
            new_item: true,
            item: Some(item),
        },
    }
}

/// `paths` once each, in order: the same path twice would create two items, and two backups
/// block both.
pub fn once_each(paths: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::BTreeSet::new();
    paths
        .into_iter()
        .filter(|p| seen.insert(p.clone()))
        .collect()
}

/// Undo a first backup: archive the item, but only while it is still the project's and still
/// the version Yoke left, so a backup changed since, by anyone, is never removed.
pub fn undo_first(
    op: &dyn Fn(Vec<String>) -> Result<OpOutput, OpError>,
    vault: &str,
    project: &str,
    item: &str,
    version: u64,
) -> Result<(), String> {
    if !is_id(item) {
        return Err("that isn't a 1Password item".into());
    }
    let now = parse_item(&op(item_get_argv(item, vault)).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    if !now.tags.iter().any(|t| *t == project_tag(project))
        || !now.tags.iter().any(|t| t == ENV_TAG)
    {
        return Err("that item isn't this project's backup".into());
    }
    if now.version != version {
        return Err("it changed in 1Password since Yoke backed it up, so it stays. Remove it there if you don't want it.".into());
    }
    op(archive_argv(item, vault)).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::fs;

    /// A scripted `op`: each call takes the next answer and is recorded.
    struct Script {
        calls: RefCell<Vec<Vec<String>>>,
        answers: RefCell<Vec<Result<String, OpError>>>,
    }

    impl Script {
        fn new(answers: Vec<Result<&str, OpError>>) -> Self {
            Script {
                calls: RefCell::new(Vec::new()),
                answers: RefCell::new(
                    answers
                        .into_iter()
                        .rev()
                        .map(|a| a.map(str::to_string))
                        .collect(),
                ),
            }
        }
        fn op(&self, args: Vec<String>) -> Result<OpOutput, OpError> {
            self.calls.borrow_mut().push(args);
            let next = self
                .answers
                .borrow_mut()
                .pop()
                .expect("an answer for every call");
            next.map(|stdout| OpOutput { stdout })
        }
        fn calls(&self) -> Vec<Vec<String>> {
            self.calls.borrow().clone()
        }
    }

    fn timed_out() -> OpError {
        OpError::TimedOut
    }

    fn item_json(id: &str, version: u64, project: &str, path: &str, hash: &str) -> String {
        serde_json::json!({
            "id": id, "version": version, "updated_at": "2026-12-13T01:00:00Z",
            "tags": [ENV_TAG, project_tag(project)],
            "fields": [
                {"label": "notesPlain", "value": "My project"},
                {"label": PATH_FIELD, "value": path},
                {"label": HASH_FIELD, "value": hash},
            ],
            "files": [{"id": "f", "name": ".env", "size": 9, "content_path": "/v1/x"}],
        })
        .to_string()
    }

    fn backup(item: &str, path: &str, hash: Option<&str>) -> Backup {
        Backup {
            item: item.into(),
            path: Some(path.into()),
            sha256: hash.map(str::to_string),
            version: 2,
            tags: vec![ENV_TAG.into(), project_tag("P1")],
            updated_at: Some("2026-12-13T01:00:00Z".into()),
        }
    }

    fn found(path: &str, tracked: bool) -> Found {
        Found {
            path: path.into(),
            tracked,
            ignored: !tracked,
        }
    }

    #[test]
    fn only_this_projects_items_with_a_valid_path_are_read() {
        let list = serde_json::json!([
            {"id": "AAA", "tags": [ENV_TAG, project_tag("P1")]},
            {"id": "BBB", "tags": [ENV_TAG, project_tag("P2")]},
            {"id": "CCC", "tags": [ENV_TAG, project_tag("P1")]},
            {"id": "--x", "tags": [ENV_TAG, project_tag("P1")]},
        ])
        .to_string();
        let a = item_json("AAA", 2, "P1", "web/.env", "h1");
        let c = item_json("CCC", 3, "P1", ".git/hooks/pre-commit", "h2");
        let s = Script::new(vec![Ok(&list), Ok(&a), Ok(&c)]);
        let got = backups(&|a| s.op(a), "V1", "P1").unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].path.as_deref(), Some("web/.env"));
        assert_eq!(got[0].sha256.as_deref(), Some("h1"));
        assert_eq!(
            s.calls(),
            [
                item_list_argv("V1"),
                item_get_argv("AAA", "V1"),
                item_get_argv("CCC", "V1")
            ]
        );
    }

    #[test]
    fn each_row_has_the_state_its_file_and_backups_give_it() {
        let found = [
            found(".env", false),
            found(".env.local", false),
            found(".env.prod", false),
            found("web/.env", true),
            found("api/.env", false),
            found("two/.env", false),
        ];
        let hash = |p: &str| Some(format!("hash-of-{p}"));
        let saved = [
            backup("A", ".env", Some("hash-of-.env")),
            backup("B", ".env.local", Some("old")),
            backup("C", "api/.env", None),
            backup("D", "two/.env", Some("x")),
            backup("E", "two/.env", Some("y")),
            backup("F", "new-mac/.env", Some("z")),
            backup("G", "web/.env", Some("hash-of-web/.env")),
        ];
        let got = rows(GitState::Repo, &found, &hash, &saved);
        let states: Vec<(&str, EnvState)> =
            got.iter().map(|r| (r.path.as_str(), r.state)).collect();
        assert_eq!(
            states,
            [
                (".env", EnvState::BackedUp),
                (".env.local", EnvState::Changed),
                (".env.prod", EnvState::NeverBackedUp),
                ("api/.env", EnvState::Unknown),
                ("new-mac/.env", EnvState::OnlyInVault),
                ("two/.env", EnvState::TwoBackups),
                ("web/.env", EnvState::TrackedByGit),
            ]
        );
        let row = |p: &str| got.iter().find(|r| r.path == p).unwrap();
        assert_eq!(row(".env").ignored, Some(true));
        assert_eq!(row("new-mac/.env").ignored, None);
        assert_eq!(row(".env.prod").updated_at, None);
        assert!(rows(GitState::NotRepo, &found[..1], &hash, &[])
            .iter()
            .all(|r| r.ignored.is_none()));
    }

    fn project() -> (tempfile::TempDir, String) {
        let d = tempfile::tempdir().unwrap();
        fs::write(d.path().join(".env"), "SECRET_VALUE=hunter2\n").unwrap();
        let hash = envfiles::sha256_file(&d.path().join(".env")).unwrap();
        (d, hash)
    }

    fn target(root: &Path) -> Target<'_> {
        Target {
            root,
            project: "P1",
            name: "My project",
            vault: "V1",
        }
    }

    #[test]
    fn a_first_backup_creates_a_tagged_item_and_stamps_its_hash_and_path() {
        let (d, hash) = project();
        let edited = item_json("NEW1", 2, "P1", ".env", &hash);
        let s = Script::new(vec![Ok(r#"{"uuid":"NEW1","vaultUuid":"V1"}"#), Ok(&edited)]);
        let out = back_up(
            &|a| s.op(a),
            &target(d.path()),
            &[found(".env", false)],
            &[],
            ".env",
        );
        assert_eq!(
            out,
            Outcome::Created {
                item: "NEW1".into(),
                version: 2
            }
        );
        let file = d.path().canonicalize().unwrap().join(".env");
        assert_eq!(
            s.calls(),
            [
                document_create_argv(&file, "P1/.env", "V1", "P1"),
                stamp_argv("NEW1", "V1", &hash, Some((".env", "My project"))),
            ]
        );
        let all = s.calls().concat().join(" ");
        assert!(all.contains("--tags yoke-env,yoke-project:P1"), "{all}");
        assert!(
            !all.contains("hunter2"),
            "no argv carries the file's contents"
        );
    }

    #[test]
    fn a_backup_over_an_item_edits_it_and_restamps_the_hash() {
        let (d, hash) = project();
        let s = Script::new(vec![Ok(""), Ok("{}")]);
        let saved = [backup("OLD1", ".env", Some("old"))];
        let out = back_up(
            &|a| s.op(a),
            &target(d.path()),
            &[found(".env", false)],
            &saved,
            ".env",
        );
        assert_eq!(out, Outcome::Updated);
        let file = d.path().canonicalize().unwrap().join(".env");
        assert_eq!(
            s.calls(),
            [
                document_edit_argv("OLD1", &file, "V1"),
                stamp_argv("OLD1", "V1", &hash, None)
            ]
        );
    }

    #[test]
    fn a_hash_that_times_out_after_the_upload_is_unfinished_and_reads_changed() {
        let (d, hash) = project();
        let s = Script::new(vec![Ok(""), Err(timed_out())]);
        let saved = [backup("OLD1", ".env", Some("old"))];
        let out = back_up(
            &|a| s.op(a),
            &target(d.path()),
            &[found(".env", false)],
            &saved,
            ".env",
        );
        assert_eq!(
            out,
            Outcome::Unfinished {
                new_item: false,
                item: None
            }
        );
        // The item still holds the old hash, so the row says changed, never backed up.
        let got = rows(
            GitState::Repo,
            &[found(".env", false)],
            &|_| Some(hash.clone()),
            &saved,
        );
        assert_eq!(got[0].state, EnvState::Changed);

        let s = Script::new(vec![Ok(r#"{"uuid":"NEW1"}"#), Err(timed_out())]);
        let out = back_up(
            &|a| s.op(a),
            &target(d.path()),
            &[found(".env", false)],
            &[],
            ".env",
        );
        assert_eq!(
            out,
            Outcome::Unfinished {
                new_item: true,
                item: Some("NEW1".into())
            }
        );
    }

    #[test]
    fn tracked_unlisted_and_doubled_files_are_refused_before_any_call() {
        let (d, _) = project();
        let s = Script::new(vec![]);
        let t = target(d.path());
        let refused = |o: Outcome| matches!(o, Outcome::Failed { .. });
        assert!(refused(back_up(
            &|a| s.op(a),
            &t,
            &[found(".env", true)],
            &[],
            ".env"
        )));
        assert!(refused(back_up(&|a| s.op(a), &t, &[], &[], ".env")));
        assert!(refused(back_up(
            &|a| s.op(a),
            &t,
            &[found("../x/.env", false)],
            &[],
            "../x/.env"
        )));
        let two = [backup("A", ".env", None), backup("B", ".env", None)];
        assert!(refused(back_up(
            &|a| s.op(a),
            &t,
            &[found(".env", false)],
            &two,
            ".env"
        )));
        assert!(s.calls().is_empty());
    }

    #[test]
    fn a_failed_upload_says_why_without_op_stdout() {
        let (d, _) = project();
        let s = Script::new(vec![Err(OpError::Failed {
            code: Some(1),
            message: "[ERROR] vault not found".into(),
        })]);
        let out = back_up(
            &|a| s.op(a),
            &target(d.path()),
            &[found(".env", false)],
            &[],
            ".env",
        );
        assert_eq!(
            out,
            Outcome::Failed {
                message: "1Password: [ERROR] vault not found".into()
            }
        );
    }

    #[test]
    fn a_path_sent_twice_is_backed_up_once() {
        let p = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            once_each(p(&[".env", "web/.env", ".env"])),
            p(&[".env", "web/.env"])
        );
    }

    #[test]
    fn undo_archives_a_first_backup_only_while_it_is_unchanged_and_this_projects() {
        let same = item_json("NEW1", 2, "P1", ".env", "h");
        let s = Script::new(vec![Ok(&same), Ok("")]);
        assert_eq!(undo_first(&|a| s.op(a), "V1", "P1", "NEW1", 2), Ok(()));
        assert_eq!(s.calls()[1], archive_argv("NEW1", "V1"));

        let changed = item_json("NEW1", 3, "P1", ".env", "h2");
        let s = Script::new(vec![Ok(&changed)]);
        assert!(undo_first(&|a| s.op(a), "V1", "P1", "NEW1", 2)
            .unwrap_err()
            .contains("changed in 1Password"));
        assert_eq!(s.calls().len(), 1, "nothing archived");

        let other = item_json("NEW1", 2, "P2", ".env", "h");
        let s = Script::new(vec![Ok(&other)]);
        assert!(undo_first(&|a| s.op(a), "V1", "P1", "NEW1", 2).is_err());
        assert_eq!(s.calls().len(), 1);

        let s = Script::new(vec![]);
        assert!(undo_first(&|a| s.op(a), "V1", "P1", "--vault", 2).is_err());
        assert!(s.calls().is_empty());
    }
}
