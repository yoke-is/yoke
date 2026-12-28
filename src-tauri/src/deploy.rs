//! Read-only evidence for how a project ships. Candidates never establish that a PR is live.
use crate::bridge::{BridgeError, KitchenBridge};
use crate::quote::{sh_join, sh_quote};
use crate::store::Project;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Serialize)]
pub struct Method {
    pub name: String,
    pub evidence: String,
    pub candidate: bool,
}
#[derive(Debug, Default, Serialize)]
pub struct Discovery {
    pub repository: Option<String>,
    pub methods: Vec<Method>,
    pub instructions: Option<String>,
    pub warnings: Vec<String>,
    /// A read failed, so something that ships may be missing here. Having no GitHub origin isn't
    /// a failed read.
    pub unread: bool,
    pub needs_instructions: bool,
    pub knightwatch: Vec<crate::knightwatch_reviews::Review>,
    pub open_pulls: Option<Vec<OpenPull>>,
    /// GitHub check runs on the commit the project folder has checked out.
    pub head_checks: Option<HeadChecks>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct OpenPull {
    pub number: u64,
    pub title: String,
    pub author: Option<String>,
    pub created_at: String,
    #[serde(skip_serializing)]
    head: String,
}

fn open_pulls(
    read: &dyn Fn(&[&str]) -> Result<String, String>,
    repo: &str,
) -> Option<Vec<OpenPull>> {
    let endpoint = format!("repos/{repo}/pulls?state=open&per_page=100");
    // Project Macs need return only the fields Deploy uses, not full PR bodies.
    let raw = read(&[
        "gh",
        "api",
        "--hostname",
        "github.com",
        "--paginate",
        "--jq",
        "[.[]|{number,title,author:.user.login,created_at,head:.head.sha}]",
        &endpoint,
    ])
    .ok()?;
    let mut pages = serde_json::Deserializer::from_str(&raw)
        .into_iter::<Vec<OpenPull>>()
        .peekable();
    pages.peek()?;
    let mut seen = HashSet::new();
    let mut pulls = Vec::new();
    for page in pages {
        pulls.extend(
            page.ok()?
                .into_iter()
                .filter(|pull| seen.insert(pull.number)),
        );
    }
    Some(pulls)
}

fn count_merged(
    read: &dyn Fn(&[&str]) -> Result<String, String>,
    repo: &str,
    since: &str,
) -> Option<u64> {
    // Only the UTC timestamp sent by Deploy can become a search qualifier.
    if since.len() != 20
        || !since
            .bytes()
            .zip(b"0000-00-00T00:00:00Z")
            .all(|(b, pattern)| {
                if *pattern == b'0' {
                    b.is_ascii_digit()
                } else {
                    b == *pattern
                }
            })
    {
        return None;
    }
    let query = format!("q=repo:{repo} is:pr is:merged merged:>={since}");
    let raw = read(&[
        "gh",
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        "search/issues",
        "-f",
        &query,
        "-f",
        "per_page=1",
        "--jq",
        "{total_count,incomplete_results}",
    ])
    .ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    if value["incomplete_results"] != false {
        return None;
    }
    value["total_count"].as_u64()
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChecksState {
    Passing,
    Failing,
    Pending,
    None,
    Unknown,
}
#[derive(Debug, PartialEq, Serialize)]
pub struct HeadChecks {
    pub sha: String,
    pub state: ChecksState,
    pub failing: Vec<String>,
    pub pending: Vec<String>,
}

/// Check runs and the commit statuses older CI services post. Pending is not failing: a run
/// counts as failing only once it completed without success. A failure or a running check is
/// reported even when a page is missing; passing and none need both lists read in full.
fn head_checks(sha: String, runs: Option<&Value>, statuses: Option<&Value>) -> HeadChecks {
    // The rows read, and whether that is the whole list (no more than its total_count).
    fn list<'a>(v: Option<&'a Value>, key: &str) -> (&'a [Value], bool) {
        match v.and_then(|v| v[key].as_array().map(|rows| (v, rows))) {
            Some((v, rows)) => (
                rows,
                v["total_count"]
                    .as_u64()
                    .is_none_or(|n| n as usize <= rows.len()),
            ),
            None => (&[], false),
        }
    }
    let name = |v: &Value, key: &str| match text(v, key).trim() {
        "" => "(unnamed check)".to_string(),
        n => n.to_string(),
    };
    let mut out = HeadChecks {
        sha,
        state: ChecksState::Unknown,
        failing: vec![],
        pending: vec![],
    };
    let ((runs, runs_complete), (statuses, statuses_complete)) =
        (list(runs, "check_runs"), list(statuses, "statuses"));
    for r in runs {
        if r["status"] != "completed" {
            out.pending.push(name(r, "name"));
        } else if !["success", "neutral", "skipped"].contains(&text(r, "conclusion")) {
            out.failing.push(name(r, "name"));
        }
    }
    for r in statuses {
        match text(r, "state") {
            "success" => {}
            "pending" => out.pending.push(name(r, "context")),
            _ => out.failing.push(name(r, "context")),
        }
    }
    out.state = if !out.failing.is_empty() {
        ChecksState::Failing
    } else if !out.pending.is_empty() {
        ChecksState::Pending
    } else if !(runs_complete && statuses_complete) {
        ChecksState::Unknown
    } else if runs.is_empty() && statuses.is_empty() {
        ChecksState::None
    } else {
        ChecksState::Passing
    };
    out
}

/// GitHub.com origins only; credentials, alternate hosts and shell syntax never become API paths.
pub(crate) fn github_repo(remote: &str) -> Option<String> {
    let remote = remote.trim();
    let slug = remote
        .strip_prefix("https://github.com/")
        .or_else(|| remote.strip_prefix("git@github.com:"))
        .or_else(|| remote.strip_prefix("ssh://git@github.com/"))?
        .trim_end_matches('/')
        .trim_end_matches(".git");
    let parts: Vec<_> = slug.split('/').collect();
    (parts.len() == 2
        && parts.iter().all(|p| {
            !p.is_empty()
                && *p != "."
                && *p != ".."
                && p.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
        }))
    .then(|| slug.into())
}

fn add(out: &mut Discovery, name: &str, evidence: String, candidate: bool) {
    if !out
        .methods
        .iter()
        .any(|m| m.name == name && m.evidence == evidence)
    {
        out.methods.push(Method {
            name: name.into(),
            evidence,
            candidate,
        });
    }
}
fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

fn interpret(out: &mut Discovery, kind: &str, value: &Value) {
    match kind {
        "releases" => {
            if let Some(rows) = value.as_array() {
                for r in rows
                    .iter()
                    .filter(|r| r["draft"] == false && r["prerelease"] == false)
                {
                    add(
                        out,
                        "GitHub Releases",
                        format!("Published release {}", text(r, "tag_name")),
                        false,
                    );
                }
            }
        }
        "deployments" => {
            if let Some(rows) = value.as_array() {
                for r in rows {
                    add(
                        out,
                        "GitHub Deployments",
                        format!("Deployment recorded for {}", text(r, "environment")),
                        false,
                    );
                }
            }
        }
        "environments" => {
            if let Some(rows) = value["environments"].as_array() {
                for r in rows {
                    add(
                        out,
                        "GitHub Environments",
                        format!("Configured environment {}", text(r, "name")),
                        true,
                    );
                }
            }
        }
        "workflows" => {
            if let Some(rows) = value["workflows"].as_array() {
                for r in rows {
                    let name = text(r, "name");
                    let search = format!("{name} {}", text(r, "path")).to_lowercase();
                    if r["state"] == "active"
                        && ["deploy", "release", "publish"]
                            .iter()
                            .any(|w| search.contains(w))
                    {
                        add(
                            out,
                            "GitHub Actions",
                            format!("Workflow candidate: {name}"),
                            true,
                        );
                    }
                }
            }
        }
        "checks" => {
            if let Some(rows) = value["check_runs"].as_array() {
                for r in rows {
                    provider(
                        out,
                        &format!("{} {}", text(&r["app"], "slug"), text(r, "name")),
                        "Check run",
                    );
                }
            }
        }
        "statuses" => {
            if let Some(rows) = value.as_array() {
                for r in rows {
                    provider(out, text(r, "context"), "Commit status");
                }
            }
        }
        _ => {}
    }
}
fn provider(out: &mut Discovery, name: &str, source: &str) {
    let low = name.to_lowercase();
    for (needle, label) in [
        ("vercel", "Vercel"),
        ("cloudflare", "Cloudflare"),
        ("fly.io", "Fly"),
        ("fly deploy", "Fly"),
    ] {
        if low.contains(needle) {
            add(out, label, format!("{source}: {name}"), true);
        }
    }
}

/// Injected reads make partial failure and an empty repository distinct in tests.
fn discover(
    read: &dyn Fn(&[&str]) -> Result<String, String>,
    instructions: Result<String, String>,
) -> Discovery {
    let mut out = Discovery::default();
    match &instructions {
        Ok(s) if s.len() > NOTE_MAX => out
            .warnings
            .push("The deployment note exceeds 32 KB.".into()),
        Err(_) => out
            .warnings
            .push("The deployment note could not be read.".into()),
        _ => {}
    }
    out.unread = !out.warnings.is_empty();
    out.instructions = usable(instructions);
    let remote = read(&["git", "remote", "get-url", "origin"]);
    // That fails with no origin and when git can't be run; this answers a blank line for no
    // origin, in a folder that isn't a repository too.
    let setting = [
        "git",
        "config",
        "--default",
        "",
        "--get",
        "remote.origin.url",
    ];
    let no_origin = remote.is_err() && read(&setting).is_ok_and(|url| url.trim().is_empty());
    out.repository = remote.as_deref().ok().and_then(github_repo);
    if let Some(repo) = out.repository.clone() {
        // Samples are bounded: absence in recent history is not evidence of no deployment process.
        for (kind, suffix) in [
            ("releases", "releases?per_page=10"),
            ("deployments", "deployments?per_page=10"),
            ("environments", "environments?per_page=30"),
            ("workflows", "actions/workflows?per_page=100"),
            ("checks", "commits/HEAD/check-runs?per_page=100"),
            ("statuses", "commits/HEAD/statuses?per_page=100"),
        ] {
            let endpoint = format!("repos/{repo}/{suffix}");
            match read(&["gh", "api", "--hostname", "github.com", &endpoint])
                .ok()
                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            {
                Some(v) if v.is_array() || v.is_object() => interpret(&mut out, kind, &v),
                _ => out.warnings.push(format!(
                    "Could not inspect GitHub {kind}; check GitHub access and try again."
                )),
            }
        }
        let sha = read(&["git", "rev-parse", "HEAD"])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() == 40 && s.chars().all(|c| c.is_ascii_hexdigit()));
        out.head_checks = sha.map(|sha| {
            let get = |suffix: &str| {
                let endpoint = format!("repos/{repo}/commits/{sha}/{suffix}");
                read(&["gh", "api", "--hostname", "github.com", &endpoint])
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            };
            let runs = get("check-runs?per_page=100");
            let statuses = get("status?per_page=100");
            head_checks(sha, runs.as_ref(), statuses.as_ref())
        });
        out.open_pulls = open_pulls(read, &repo);
        let saved =
            read(&["sh", "-c", &crate::knightwatch_reviews::script(&repo)]).unwrap_or_else(|_| {
                out.warnings
                    .push("Could not read saved Knightwatch reviews on this project's Mac.".into());
                String::new()
            });
        if !saved.trim().is_empty() {
            let heads = out.open_pulls.as_ref().map(|pulls| {
                pulls
                    .iter()
                    .map(|pull| (pull.number, pull.head.clone()))
                    .collect()
            });
            if heads.is_none() {
                out.warnings.push(
                    "Could not read open pull requests, so Knightwatch verdicts are shown unchecked.".into(),
                );
            }
            out.knightwatch = crate::knightwatch_reviews::parse(&saved, heads.as_ref());
        }
        out.unread = !out.warnings.is_empty() || out.open_pulls.is_none();
    } else if remote.is_err() && !no_origin {
        out.unread = true;
        out.warnings
            .push("Could not check for a GitHub.com origin. Refresh to try again.".into());
    } else {
        out.warnings.push(
            "No GitHub.com origin was detected. Other hosts and folders can use a deployment note."
                .into(),
        );
    }
    out.needs_instructions =
        out.instructions.is_none() && !out.methods.iter().any(|m| !m.candidate);
    out
}

fn project_read(
    bridge: &KitchenBridge,
    project: &Project,
    args: &[&str],
) -> Result<String, String> {
    let args: Vec<String> = args.iter().map(|s| (*s).into()).collect();
    let script = format!("cd {} && {}", sh_quote(&project.folder), sh_join(&args));
    let result = bridge
        .run_script(&project.kitchen.host, &script)
        .map_err(|e| e.to_string())?;
    if result.success() {
        Ok(result.stdout)
    } else {
        Err("read failed".into())
    }
}

pub fn merged_count(
    bridge: &KitchenBridge,
    project: &Project,
    repository: &str,
    since: &str,
) -> Option<u64> {
    let read = |args: &[&str]| project_read(bridge, project, args);
    let origin = read(&["git", "remote", "get-url", "origin"]).ok()?;
    let repo = github_repo(&origin)?;
    if repo != repository {
        return None;
    }
    count_merged(&read, &repo, since)
}

pub fn inspect(bridge: &KitchenBridge, project: &Project) -> Discovery {
    discover(
        &|args| project_read(bridge, project, args),
        read_note(bridge, project),
    )
}

/// The project's `.yoke/deploy.md` as `inspect` shows it, read alone: none when it is missing,
/// blank, over `NOTE_MAX` or can't be read. Nothing else is asked, of the folder or of GitHub.
pub fn note(bridge: &KitchenBridge, project: &Project) -> Option<String> {
    usable(read_note(bridge, project))
}

fn read_note(bridge: &KitchenBridge, project: &Project) -> Result<String, String> {
    let cwd = sh_quote(&project.folder);
    // Never execute the note; keep it bounded and don't follow either symlink out of the project.
    let script = format!("cd {cwd} && if [ -L .yoke ] || [ -L .yoke/deploy.md ]; then exit 1; elif [ -f .yoke/deploy.md ]; then head -c {} .yoke/deploy.md; fi", NOTE_MAX + 1);
    bridge
        .run_script(&project.kitchen.host, &script)
        .and_then(|o| {
            if o.success() {
                Ok(o.stdout)
            } else {
                Err(BridgeError::Failed("deployment note unavailable".into()))
            }
        })
        .map_err(|e| e.to_string())
}

/// A note read, if it is one to show.
fn usable(note: Result<String, String>) -> Option<String> {
    note.ok()
        .filter(|s| !s.trim().is_empty() && s.len() <= NOTE_MAX)
}

/// The longest deployment note the person can write here: `inspect` reads no more than this.
pub const NOTE_MAX: usize = 32 * 1024;

/// The script that writes `text` as the project's `.yoke/deploy.md`, never through a link out of
/// the project. Without `previous` it writes only while the project has no note. With `previous`,
/// the note the person was shown, it replaces that note, or removes it when `text` is empty, and
/// only while the file still holds exactly `previous`: a note changed meanwhile stays. Both texts
/// travel base64-encoded, so nothing in them reaches the shell.
pub fn save_note_script(
    folder: &str,
    text: &str,
    previous: Option<&str>,
) -> Result<String, String> {
    let text = text.trim();
    if text.is_empty() && previous.is_none() {
        return Err("Write how this project ships first.".into());
    }
    if text.len() > NOTE_MAX {
        return Err("That note is too long: keep it under 32 KB.".into());
    }
    let new = if text.is_empty() {
        String::new()
    } else {
        format!("{text}\n")
    };
    let cd = format!("cd {} || exit 4", sh_quote(folder));
    let Some(previous) = previous else {
        // Published with `ln`, which never replaces a file: a note the Concierge wrote meanwhile stays.
        return Ok(format!(
            "{cd}; if [ -L .yoke ] || [ -e .yoke/deploy.md ] || [ -L .yoke/deploy.md ]; then exit 3; fi; mkdir -p .yoke || exit 4; t=.yoke/deploy.md.yoke-new; rm -f \"$t\" || exit 4; {} > \"$t\" 2>/dev/null || {{ rm -f \"$t\"; exit 4; }}; ln \"$t\" .yoke/deploy.md 2>/dev/null; r=$?; rm -f \"$t\"; [ $r -eq 0 ] && exit 0; if [ -e .yoke/deploy.md ] || [ -L .yoke/deploy.md ]; then exit 3; fi; exit 4",
            decode(&new)
        ));
    };
    let write = if new.is_empty() {
        "rm -f .yoke/deploy.md || exit 4".to_string()
    } else {
        format!(
            "{} > \"$t\" 2>/dev/null || exit 4; mv -f \"$t\" .yoke/deploy.md || exit 4",
            decode(&new)
        )
    };
    // The file must be the one the person saw: still there, not a link, and byte for byte the same.
    Ok(format!(
        "{cd}; if [ -L .yoke ] || [ -L .yoke/deploy.md ] || [ ! -f .yoke/deploy.md ]; then exit 5; fi; p=.yoke/deploy.md.yoke-was; t=.yoke/deploy.md.yoke-new; trap 'rm -f \"$p\" \"$t\"' EXIT; {} > \"$p\" 2>/dev/null || exit 4; cmp -s \"$p\" .yoke/deploy.md || exit 5; {write}",
        decode(previous)
    ))
}

/// Shell that prints `text`, sent as base64 so none of it is read as shell.
fn decode(text: &str) -> String {
    use base64::Engine;
    let b64 = sh_quote(&base64::engine::general_purpose::STANDARD.encode(text));
    format!("{{ printf %s {b64} | base64 -D 2>/dev/null || printf %s {b64} | base64 -d; }}")
}

/// Write the deployment note the person typed, on the project's host: a new one when it has none,
/// or, given the note they were shown, a replacement for it or (with empty text) its removal. It
/// needs no log of its own: it is a plain file in the person's project, typed by them and visible to
/// git, and the tab offers Undo after a change or a removal.
pub fn save_note(
    bridge: &KitchenBridge,
    project: &Project,
    text: &str,
    previous: Option<&str>,
) -> Result<(), String> {
    let script = save_note_script(&project.folder, text, previous)?;
    let out = bridge
        .run_script(&project.kitchen.host, &script)
        .map_err(|_| {
            "Couldn't reach the Mac that holds this project. Check its connection, then try again."
                .to_string()
        })?;
    match out.code {
        Some(0) => Ok(()),
        Some(3) => Err("This project already has .yoke/deploy.md, or its .yoke folder is a link. Refresh to see it.".into()),
        Some(5) => Err("The deployment note changed since it was shown here, so it was left as it is. Refresh to see it.".into()),
        _ => Err("Couldn't write .yoke/deploy.md in the project folder. Check that the folder is there and has room, then try again.".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(script: &str) -> bool {
        std::process::Command::new("sh")
            .args(["-c", script])
            .status()
            .unwrap()
            .success()
    }

    #[test]
    fn a_typed_note_is_written_once_and_never_over_one_or_through_a_link() {
        let d = tempfile::tempdir().unwrap();
        let folder = d.path().to_str().unwrap();
        let text =
            "Ships through https://github.com/o/r/actions/workflows/release.yml '$(rm -rf ~)' `x`";
        assert!(sh(&save_note_script(folder, text, None).unwrap()));
        let note = std::fs::read_to_string(d.path().join(".yoke/deploy.md")).unwrap();
        assert_eq!(note, format!("{text}\n"), "written as typed, nothing run");
        assert!(
            !sh(&save_note_script(folder, "other", None).unwrap()),
            "never over a note"
        );
        assert_eq!(
            std::fs::read_to_string(d.path().join(".yoke/deploy.md")).unwrap(),
            note
        );
        let e = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), e.path().join(".yoke")).unwrap();
        assert!(!sh(&save_note_script(
            e.path().to_str().unwrap(),
            "x",
            None
        )
        .unwrap()));
        assert!(
            !outside.path().join("deploy.md").exists(),
            "never through a link"
        );
    }

    fn code(script: &str) -> Option<i32> {
        std::process::Command::new("sh")
            .args(["-c", script])
            .status()
            .unwrap()
            .code()
    }

    #[test]
    fn only_an_existing_note_or_a_link_says_so() {
        let d = tempfile::tempdir().unwrap();
        let gone = d.path().join("gone");
        assert_eq!(
            code(&save_note_script(gone.to_str().unwrap(), "x", None).unwrap()),
            Some(4)
        );
        std::fs::write(d.path().join(".yoke"), "a file").unwrap();
        assert_eq!(
            code(&save_note_script(d.path().to_str().unwrap(), "x", None).unwrap()),
            Some(4)
        );
        let e = tempfile::tempdir().unwrap();
        assert_eq!(
            code(&save_note_script(e.path().to_str().unwrap(), "x", None).unwrap()),
            Some(0)
        );
        assert_eq!(
            code(&save_note_script(e.path().to_str().unwrap(), "y", None).unwrap()),
            Some(3)
        );
        assert!(
            !e.path().join(".yoke/deploy.md.yoke-new").exists(),
            "no temp file left"
        );
    }

    #[test]
    fn an_empty_or_oversized_note_is_refused_before_anything_runs() {
        assert!(save_note_script("/p", "  \n ", None).is_err());
        assert!(save_note_script("/p", &"a".repeat(NOTE_MAX + 1), None).is_err());
        assert!(save_note_script("/p", &"a".repeat(NOTE_MAX + 1), Some("x")).is_err());
    }

    #[test]
    fn a_shown_note_is_replaced_or_cleared_only_while_it_is_unchanged() {
        let d = tempfile::tempdir().unwrap();
        let folder = d.path().to_str().unwrap();
        let file = d.path().join(".yoke/deploy.md");
        assert_eq!(
            code(&save_note_script(folder, "first", Some("first\n")).unwrap()),
            Some(5),
            "no note to replace"
        );
        assert!(sh(&save_note_script(folder, "first", None).unwrap()));
        let text = "Ships via https://github.com/o/r/actions '$(touch pwned)' `x`";
        assert_eq!(
            code(&save_note_script(folder, text, Some("stale\n")).unwrap()),
            Some(5),
            "changed meanwhile"
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "first\n");
        assert!(sh(&save_note_script(folder, text, Some("first\n")).unwrap()));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), format!("{text}\n"));
        assert!(!d.path().join("pwned").exists(), "nothing in the text ran");
        assert!(sh(&save_note_script(
            folder,
            " ",
            Some(&format!("{text}\n"))
        )
        .unwrap()));
        assert!(!file.exists(), "cleared");
        let left: Vec<_> = std::fs::read_dir(d.path().join(".yoke")).unwrap().collect();
        assert!(left.is_empty(), "no temp file left");
        // Undo of the clear is a new note again.
        assert!(sh(&save_note_script(folder, text, None).unwrap()));
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("deploy.md"), "x\n").unwrap();
        let e = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), e.path().join(".yoke")).unwrap();
        assert_eq!(
            code(&save_note_script(e.path().to_str().unwrap(), "", Some("x\n")).unwrap()),
            Some(5)
        );
        assert!(
            outside.path().join("deploy.md").exists(),
            "never through a link"
        );
    }
    use serde_json::json;

    #[test]
    fn open_pulls_read_every_page_without_repeating_a_pull() {
        let raw = r#"[{"number":42,"title":"Add tests","author":"alice","created_at":"2026-12-10T08:00:00Z","head":"a"}]
[{"number":42,"title":"Add tests","author":"alice","created_at":"2026-12-10T08:00:00Z","head":"a"},{"number":41,"title":"Update docs","author":null,"created_at":"2026-12-09T08:00:00Z","head":"b"}]"#;
        let read = |args: &[&str]| {
            assert!(args.contains(&"--paginate"));
            assert_eq!(
                args.last(),
                Some(&"repos/team/repo/pulls?state=open&per_page=100")
            );
            Ok(raw.into())
        };
        let pulls = open_pulls(&read, "team/repo").unwrap();
        assert_eq!(pulls.iter().map(|p| p.number).collect::<Vec<_>>(), [42, 41]);
        assert_eq!(pulls[0].author.as_deref(), Some("alice"));
        assert!(pulls[1].author.is_none());
        assert!(open_pulls(&|_| Ok("[]".into()), "team/repo")
            .unwrap()
            .is_empty());
        assert!(open_pulls(&|_| Ok("[]\n{}".into()), "team/repo").is_none());
    }

    #[test]
    fn merged_counts_use_the_repo_and_cutoff_and_distinguish_zero_from_unknown() {
        let since = "2026-12-01T00:00:00Z";
        let read = |args: &[&str]| {
            assert!(args.contains(&"GET"));
            assert!(
                args.contains(&"q=repo:team/repo is:pr is:merged merged:>=2026-12-01T00:00:00Z")
            );
            Ok(r#"{"total_count": 1042, "incomplete_results": false}"#.into())
        };
        assert_eq!(count_merged(&read, "team/repo", since), Some(1042));
        let zero = |_: &[&str]| Ok(r#"{"total_count":0,"incomplete_results":false}"#.into());
        assert_eq!(count_merged(&zero, "team/repo", since), Some(0));
        let incomplete = |_: &[&str]| Ok(r#"{"total_count":4,"incomplete_results":true}"#.into());
        assert_eq!(count_merged(&incomplete, "team/repo", since), None);
        assert_eq!(
            count_merged(
                &|_| panic!("invalid cutoff made a request"),
                "team/repo",
                "yesterday"
            ),
            None
        );
    }

    #[test]
    fn parses_only_credential_free_github_origins() {
        for s in [
            "git@github.com:team/repo.git",
            "https://github.com/team/repo",
            "ssh://git@github.com/team/repo.git",
        ] {
            assert_eq!(github_repo(s).as_deref(), Some("team/repo"));
        }
        for s in [
            "https://token@github.com/team/repo",
            "https://github.com.evil/team/repo",
            "git@github.com:team/../repo",
            "git@github.com:team/$(touch p)",
            "https://gitlab.com/team/repo",
        ] {
            assert!(github_repo(s).is_none());
        }
    }
    #[test]
    fn preserves_all_shipping_evidence_without_claiming_live() {
        let mut out = Discovery::default();
        interpret(
            &mut out,
            "releases",
            &json!([{"tag_name":"v1", "draft":false,"prerelease":false},{"tag_name":"v2-beta","draft":false,"prerelease":true}]),
        );
        interpret(
            &mut out,
            "deployments",
            &json!([{"environment":"production"}]),
        );
        interpret(
            &mut out,
            "environments",
            &json!({"environments":[{"name":"staging"}]}),
        );
        interpret(
            &mut out,
            "workflows",
            &json!({"workflows":[{"name":"Deploy website","state":"active"},{"name":"Unit tests","state":"active"},{"name":"Release old","state":"disabled_manually"}]}),
        );
        interpret(
            &mut out,
            "checks",
            &json!({"check_runs":[{"name":"Vercel preview","app":{"slug":"vercel"}},{"name":"Cloudflare Pages","app":{"slug":"cloudflare-pages"}}]}),
        );
        interpret(
            &mut out,
            "statuses",
            &json!([{"context":"Fly.io deployment"}]),
        );
        assert_eq!(out.methods.len(), 7);
        assert!(out
            .methods
            .iter()
            .any(|m| m.name == "GitHub Releases" && m.evidence == "Published release v1"));
        for name in [
            "GitHub Deployments",
            "GitHub Environments",
            "GitHub Actions",
            "Vercel",
            "Cloudflare",
            "Fly",
        ] {
            assert!(out.methods.iter().any(|m| m.name == name));
        }
        assert_eq!(out.methods.iter().filter(|m| !m.candidate).count(), 2);
        assert!(!out.methods.iter().any(|m| m.evidence.contains("v2-beta")));
    }
    #[test]
    fn partial_api_failure_is_visible_and_candidates_still_need_a_note() {
        let read = |a: &[&str]| {
            if a[0] == "git" {
                Ok("git@github.com:team/repo.git".into())
            } else if a.last().unwrap().contains("workflows") {
                Ok(r#"{"workflows":[{"name":"Deploy","state":"active"}]}"#.into())
            } else {
                Err("403".into())
            }
        };
        let out = discover(&read, Ok(String::new()));
        assert_eq!(out.warnings.len(), 6);
        assert!(out.unread);
        assert_eq!(out.methods.len(), 1);
        assert!(out.needs_instructions);
        assert!(
            !discover(&read, Ok("Ship using our internal build service.".into()))
                .needs_instructions
        );
    }
    #[test]
    fn knightwatch_reviews_show_unchecked_when_open_prs_cant_be_read() {
        let saved = "V\t/h/.knightwatch/repos/team/repo/pr-7/abc1/1/verdict.json\t{\"head_sha\":\"abc1\",\"verdict\":\"APPROVED\",\"at\":\"t\"}\n";
        let read = |a: &[&str]| -> Result<String, String> {
            match (a[0], a.last().copied().unwrap_or_default()) {
                ("git", _) => Ok("git@github.com:team/repo.git".into()),
                ("sh", _) => Ok(saved.into()),
                (_, last) if last.contains("pulls") => {
                    Ok(r#"{"message":"Bad credentials"}"#.into())
                }
                _ => Ok("[]".into()),
            }
        };
        let out = discover(&read, Ok(String::new()));
        assert!(out
            .warnings
            .iter()
            .any(|w| w.contains("Knightwatch verdicts are shown unchecked")));
        assert_eq!(out.knightwatch.len(), 1);
        assert!(out.knightwatch[0].unchecked);
    }
    #[test]
    fn a_failed_read_is_told_apart_from_a_project_with_no_github_origin() {
        let github = |broken: &'static str| {
            move |a: &[&str]| -> Result<String, String> {
                match a[0] {
                    "git" => Ok("git@github.com:team/repo.git".into()),
                    "sh" => Ok(String::new()),
                    _ if !broken.is_empty() && a.last().unwrap().contains(broken) => {
                        Err("offline".into())
                    }
                    _ => Ok("[]".into()),
                }
            }
        };
        let note = || Ok(String::new());
        assert!(!discover(&github(""), note()).unread);
        assert!(discover(&github("releases"), note()).unread);
        let no_pulls = discover(&github("pulls?"), note());
        assert!(no_pulls.warnings.is_empty() && no_pulls.unread);

        // git answers that the setting is empty; a git that can't run answers nothing.
        let no_origin = |a: &[&str]| match a.last() {
            Some(&"remote.origin.url") => Ok("\n".into()),
            _ => Err("no such remote".into()),
        };
        let out = discover(&no_origin, note());
        assert!(out.warnings.len() == 1 && !out.unread);
        assert!(discover(&no_origin, Err("read failed".into())).unread);
        assert!(discover(&no_origin, Ok("a".repeat(NOTE_MAX + 1))).unread);
        let unchecked = ["Could not check for a GitHub.com origin. Refresh to try again."];
        let out = discover(&|_| Err("timed out".into()), note());
        assert!(out.unread && out.warnings == unchecked);
        // Only the first of the two reads was lost.
        let lost_one = |a: &[&str]| match a.last() {
            Some(&"remote.origin.url") => Ok("git@github.com:team/repo.git\n".into()),
            _ => Err("dropped".into()),
        };
        let out = discover(&lost_one, note());
        assert!(out.unread && out.warnings == unchecked);
    }
    #[test]
    fn a_failed_read_of_saved_reviews_is_a_warning_not_an_empty_section() {
        let read = |a: &[&str]| -> Result<String, String> {
            match a[0] {
                "git" => Ok("git@github.com:team/repo.git".into()),
                "sh" => Err("ssh: connection refused".into()),
                _ => Ok("[]".into()),
            }
        };
        let out = discover(&read, Ok(String::new()));
        assert_eq!(
            out.warnings,
            ["Could not read saved Knightwatch reviews on this project's Mac."]
        );
    }
    #[test]
    fn head_checks_tell_failing_pending_none_and_unreadable_apart() {
        let sha = || "a".repeat(40);
        let run = |name: &str, status: &str, conclusion: Value| json!({"name": name, "status": status, "conclusion": conclusion});
        let runs = |rows: Vec<Value>| json!({"total_count": rows.len(), "check_runs": rows});
        let no_statuses = json!({"state": "pending", "total_count": 0, "statuses": []});
        let failing = head_checks(
            sha(),
            Some(&runs(vec![
                run("test", "completed", json!("failure")),
                run("build", "in_progress", Value::Null),
                run("lint", "completed", json!("success")),
                run("docs", "completed", json!("skipped")),
                run("deploy", "completed", json!("timed_out")),
                run(" ", "completed", json!("cancelled")),
            ])),
            Some(
                &json!({"total_count": 2, "statuses": [{"context": "ci/jenkins", "state": "error"}, {"context": "ci/circle", "state": "pending"}]}),
            ),
        );
        assert_eq!(failing.state, ChecksState::Failing);
        assert_eq!(
            failing.failing,
            ["test", "deploy", "(unnamed check)", "ci/jenkins"]
        );
        assert_eq!(failing.pending, ["build", "ci/circle"]);
        let pending = head_checks(
            sha(),
            Some(&runs(vec![
                run("build", "queued", Value::Null),
                run("lint", "completed", json!("neutral")),
            ])),
            Some(&no_statuses),
        );
        assert_eq!(pending.state, ChecksState::Pending);
        assert!(pending.failing.is_empty());
        let green = runs(vec![run("lint", "completed", json!("success"))]);
        assert_eq!(
            head_checks(sha(), Some(&green), Some(&no_statuses)).state,
            ChecksState::Passing
        );
        let red_status =
            json!({"total_count": 1, "statuses": [{"context": "ci/jenkins", "state": "failure"}]});
        assert_eq!(
            head_checks(sha(), Some(&runs(vec![])), Some(&red_status)).state,
            ChecksState::Failing
        );
        assert_eq!(
            head_checks(sha(), Some(&runs(vec![])), Some(&no_statuses)).state,
            ChecksState::None
        );
        assert_eq!(
            head_checks(
                sha(),
                Some(&json!({"message": "No commit found for SHA"})),
                Some(&no_statuses)
            )
            .state,
            ChecksState::Unknown
        );
        assert_eq!(
            head_checks(sha(), None, Some(&no_statuses)).state,
            ChecksState::Unknown
        );
        assert_eq!(
            head_checks(sha(), Some(&green), None).state,
            ChecksState::Unknown
        );
        // A second page could hold a failure, so a green first page of a longer list proves nothing.
        let partial =
            json!({"total_count": 150, "check_runs": [run("lint", "completed", json!("success"))]});
        assert_eq!(
            head_checks(sha(), Some(&partial), Some(&no_statuses)).state,
            ChecksState::Unknown
        );
        let partial_statuses = |state: &str| json!({"total_count": 120, "statuses": [{"context": "ci/a", "state": state}]});
        assert_eq!(
            head_checks(sha(), Some(&green), Some(&partial_statuses("success"))).state,
            ChecksState::Unknown
        );
        assert_eq!(
            head_checks(sha(), Some(&green), Some(&partial_statuses("failure"))).state,
            ChecksState::Failing
        );
        assert_eq!(
            head_checks(sha(), None, Some(&red_status)).state,
            ChecksState::Failing
        );
        // What was read is still true: a running check shows as running, not as unreadable.
        let running = runs(vec![run("build", "in_progress", Value::Null)]);
        assert_eq!(
            head_checks(sha(), Some(&running), None).state,
            ChecksState::Pending
        );
    }
    #[test]
    fn checks_are_read_for_the_commit_the_folder_has_checked_out() {
        let sha = "0123456789abcdef0123456789abcdef01234567";
        let read = |a: &[&str]| -> Result<String, String> {
            match (a[0], a[1], a.last().copied().unwrap_or_default()) {
                ("git", "remote", _) => Ok("git@github.com:team/repo.git".into()),
                ("git", "rev-parse", _) => Ok(format!("{sha}\n")),
                (_, _, last) if last == format!("repos/team/repo/commits/{sha}/check-runs?per_page=100") => {
                    Ok(r#"{"check_runs":[{"name":"test","status":"completed","conclusion":"failure"}]}"#.into())
                }
                (_, _, last) if last.contains("check-runs") => Ok(r#"{"check_runs":[]}"#.into()),
                (_, _, last) if last == format!("repos/team/repo/commits/{sha}/status?per_page=100") => {
                    Ok(r#"{"total_count":0,"statuses":[]}"#.into())
                }
                _ => Ok("[]".into()),
            }
        };
        let checks = discover(&read, Ok(String::new())).head_checks.unwrap();
        assert_eq!(checks.sha, sha);
        assert_eq!(checks.state, ChecksState::Failing);
        assert_eq!(checks.failing, ["test"]);
        let detached = |a: &[&str]| -> Result<String, String> {
            if a[1] == "rev-parse" {
                Err("no commits yet".into())
            } else {
                read(a)
            }
        };
        assert!(discover(&detached, Ok(String::new())).head_checks.is_none());
    }
    #[test]
    fn a_note_read_alone_shows_only_when_inspect_would() {
        assert_eq!(
            usable(Ok("Ships by hand.".into())).as_deref(),
            Some("Ships by hand.")
        );
        assert_eq!(usable(Ok(" \n".into())), None);
        assert_eq!(
            usable(Ok("x".repeat(NOTE_MAX))).map(|s| s.len()),
            Some(NOTE_MAX)
        );
        assert_eq!(usable(Ok("x".repeat(NOTE_MAX + 1))), None);
        assert_eq!(usable(Err("unavailable".into())), None);
    }
    #[test]
    fn plain_folders_use_the_note_without_api_calls() {
        let out = discover(
            &|a| {
                assert_eq!(a[0], "git");
                Err("not a repo".into())
            },
            Ok("Run the internal release playbook; verify the production version.".into()),
        );
        assert!(out.repository.is_none());
        assert!(out.instructions.is_some());
        assert!(!out.needs_instructions);
    }
}
