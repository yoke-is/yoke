//! Resolve PR references through the project's origin, or the clones in its folder, and the host's
//! GitHub CLI.
use crate::bridge::{BridgeError, KitchenBridge};
use crate::exec::{self, Output, Spec};
use serde::Serialize;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Serialize, PartialEq)]
pub struct PullRequest {
    pub repo: String,
    pub url: String,
    pub state: Option<String>,
}

fn valid_repo(repo: &str) -> bool {
    let parts: Vec<_> = repo.split('/').collect();
    parts.len() == 2
        && parts.iter().all(|p| {
            p.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && p.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
}

fn origin_repo(origin: &str) -> Result<String, BridgeError> {
    let repo = origin
        .trim()
        .strip_prefix("git@github.com:")
        .or_else(|| origin.trim().strip_prefix("https://github.com/"))
        .or_else(|| origin.trim().strip_prefix("ssh://git@github.com/"))
        .map(|r| {
            r.trim_end_matches('/')
                .strip_suffix(".git")
                .unwrap_or(r.trim_end_matches('/'))
        });
    repo.filter(|r| valid_repo(r))
        .map(str::to_string)
        .ok_or_else(|| BridgeError::Invalid("No GitHub origin for this project".into()))
}

fn resolve_repo(repo: Option<&str>, origin: Option<&str>) -> Result<String, BridgeError> {
    let resolved = match repo {
        Some(repo) if repo.contains('/') => repo.to_string(),
        Some(repo) => format!(
            "{}/{}",
            origin
                .ok_or_else(|| BridgeError::Invalid("No project repository".into()))?
                .split('/')
                .next()
                .unwrap_or(""),
            repo
        ),
        None => origin
            .ok_or_else(|| BridgeError::Invalid("No project repository".into()))?
            .to_string(),
    };
    if !valid_repo(&resolved) {
        return Err(BridgeError::Invalid("Invalid GitHub repository".into()));
    }
    Ok(resolved)
}

fn from_json(repo: String, number: u64, json: &str) -> Result<PullRequest, BridgeError> {
    let value: serde_json::Value =
        serde_json::from_str(json).map_err(|_| BridgeError::Parse("GitHub pull request".into()))?;
    let state = match value["state"].as_str() {
        Some("OPEN") => "open",
        Some("MERGED") => "merged",
        Some("CLOSED") => "closed",
        _ => return Err(BridgeError::Parse("GitHub pull request state".into())),
    };
    Ok(PullRequest {
        url: format!("https://github.com/{repo}/pull/{number}"),
        repo,
        state: Some(state.into()),
    })
}

/// Which of the repositories cloned `inside` a project folder a reference means: the one it names
/// or, for a bare number, the one called what the folder is, or the only one there. None when two
/// fit, such as a repository and its fork.
fn pick(reference: Option<&str>, folder: &str, inside: &[String]) -> Option<String> {
    let only = |fits: Vec<&String>| {
        let first = *fits.first()?;
        fits.iter()
            .all(|r| r.eq_ignore_ascii_case(first))
            .then(|| first.clone())
    };
    let called = |name: &str| {
        let fits = |r: &&String| {
            r.split_once('/')
                .is_some_and(|(_, n)| n.eq_ignore_ascii_case(name))
        };
        only(inside.iter().filter(fits).collect())
    };
    match reference {
        Some(name) => called(name),
        None => Path::new(folder)
            .file_name()
            .and_then(|name| called(name.to_str()?))
            .or_else(|| only(inside.iter().collect())),
    }
}

/// The repository a reference means in project `id`. A folder of agents' work often isn't a
/// repository itself but holds clones of the ones they work on; those count when it has no
/// GitHub origin of its own.
fn repo_in_project(
    bridge: &KitchenBridge,
    id: Option<&str>,
    reference: Option<&str>,
) -> Result<String, BridgeError> {
    let project = bridge
        .store()
        .get_project(id.ok_or_else(|| BridgeError::Invalid("No project repository".into()))?)?;
    let run = |argv: &[&str]| -> Result<Output, BridgeError> {
        let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
        let (host, folder) = (&project.kitchen.host, &project.folder);
        bridge.run(host, Some(folder), &argv, Duration::from_secs(10))
    };
    let own = run(&["/usr/bin/git", "remote", "get-url", "origin"])?;
    let none = match origin_repo(&own.stdout) {
        Ok(origin) => return resolve_repo(reference, Some(&origin)),
        Err(none) => none,
    };
    let clones = run(&[
        "/bin/sh",
        "-c",
        r#"for c in */.git/config; do /usr/bin/git config -f "$c" remote.origin.url; done"#,
    ])?;
    let inside: Vec<String> = clones
        .stdout
        .lines()
        .filter_map(|origin| origin_repo(origin).ok())
        .collect();
    pick(reference, &project.folder, &inside).ok_or(none)
}

fn repo_for(
    bridge: &KitchenBridge,
    id: Option<&str>,
    repo: Option<&str>,
    number: u64,
) -> Result<String, BridgeError> {
    if number == 0 {
        return Err(BridgeError::Invalid("Invalid pull request number".into()));
    }
    match repo {
        Some(full) if full.contains('/') => resolve_repo(Some(full), None),
        short => repo_in_project(bridge, id, short),
    }
}

pub fn read(
    bridge: &KitchenBridge,
    id: Option<&str>,
    repo: Option<&str>,
    number: u64,
    destination_only: bool,
) -> Result<PullRequest, BridgeError> {
    let repo = repo_for(bridge, id, repo, number)?;
    Ok(lookup(repo, number, destination_only, gh_state))
}

/// How far a pull request has shipped: its GitHub state and, once merged, where it is live.
#[derive(Debug, Serialize, PartialEq)]
pub struct Stage {
    pub repo: String,
    pub url: String,
    /// open, merged or closed; none when GitHub couldn't be read.
    pub state: Option<String>,
    /// Where a merged pull request is live, such as "release v0.1.12". None unless GitHub shows
    /// its merge commit inside what the repository last shipped.
    pub live: Option<String>,
}

/// Runs `gh` with these arguments and gives its output, or none when it fails.
type Gh<'a> = &'a dyn Fn(&[String]) -> Option<String>;

pub fn stage(
    bridge: &KitchenBridge,
    id: Option<&str>,
    repo: Option<&str>,
    number: u64,
) -> Result<Stage, BridgeError> {
    let repo = repo_for(bridge, id, repo, number)?;
    Ok(stage_with(repo, number, &gh, &|repo, gh| {
        cached_point(repo, || shipped_point(repo, gh))
    }))
}

/// What a repository shipped last, kept a minute so a Board of merged tasks asks GitHub once.
fn cached_point(repo: &str, read: impl FnOnce() -> Option<Point>) -> Option<Point> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::Instant;
    type Read = (Instant, Option<Point>);
    static POINTS: Mutex<Option<HashMap<String, Read>>> = Mutex::new(None);
    // A poisoned lock still holds whole entries: each is written in one insert.
    let lock = || POINTS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, point)) = lock().get_or_insert_default().get(repo) {
        if at.elapsed() < Duration::from_secs(60) {
            return point.clone();
        }
    }
    let point = read();
    lock()
        .get_or_insert_default()
        .insert(repo.into(), (Instant::now(), point.clone()));
    point
}

/// The commit or tag a repository has in production, and how to say so.
#[derive(Debug, Clone, PartialEq)]
struct Point {
    at: String,
    words: String,
}

fn api(endpoint: String, jq: &str) -> Vec<String> {
    ["api", "--hostname", "github.com", &endpoint, "--jq", jq]
        .map(String::from)
        .to_vec()
}

fn is_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The latest production deployment when the repository records deployments, else its latest
/// published release. Recent deployments with no production one among them, or a production one
/// that didn't succeed, leave it unknown: the release says nothing of what is deployed.
fn shipped_point(repo: &str, gh: Gh) -> Option<Point> {
    let latest = gh(&api(
        format!("repos/{repo}/deployments?per_page=30"),
        r#"if length == 0 then null else ([.[] | select(.environment | ascii_downcase == "production")][0] | if . then {sha, id} else {} end) end"#,
    ))?;
    let latest: serde_json::Value = serde_json::from_str(latest.trim()).ok()?;
    if let (Some(sha), Some(id)) = (latest["sha"].as_str(), latest["id"].as_u64()) {
        let state = gh(&api(
            format!("repos/{repo}/deployments/{id}/statuses?per_page=1"),
            ".[0].state",
        ))?;
        return (is_sha(sha) && state.trim() == "success").then(|| Point {
            at: sha.into(),
            words: "the latest production deployment".into(),
        });
    }
    if !latest.is_null() {
        return None;
    }
    let tag = gh(&api(format!("repos/{repo}/releases/latest"), ".tag_name"))?;
    let tag = tag.trim();
    // Only a tag that goes into the compare path as it is; another (`release/1.0`, `v1+b`) leaves
    // the stage at Merged, which stays true.
    let plain = !tag.is_empty()
        && !tag.starts_with(['-', '.'])
        && !tag.contains("..")
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    plain.then(|| Point {
        at: tag.into(),
        words: format!("release {tag}"),
    })
}

fn stage_with(
    repo: String,
    number: u64,
    gh: Gh,
    point: &dyn Fn(&str, Gh) -> Option<Point>,
) -> Stage {
    let url = format!("https://github.com/{repo}/pull/{number}");
    let view = gh(&[
        "pr".into(),
        "view".into(),
        number.to_string(),
        "--repo".into(),
        format!("github.com/{repo}"),
        "--json".into(),
        "state,mergeCommit".into(),
    ]);
    let value: Option<serde_json::Value> = view.and_then(|v| serde_json::from_str(&v).ok());
    let state = value.as_ref().and_then(|v| match v["state"].as_str() {
        Some("OPEN") => Some("open"),
        Some("MERGED") => Some("merged"),
        Some("CLOSED") => Some("closed"),
        _ => None,
    });
    let merge = value
        .as_ref()
        .and_then(|v| v["mergeCommit"]["oid"].as_str())
        .filter(|sha| is_sha(sha));
    let live = match (state, merge) {
        (Some("merged"), Some(sha)) => point(&repo, gh).filter(|p| {
            // "behind" or "identical": the merge commit is in what shipped.
            gh(&api(
                format!("repos/{repo}/compare/{}...{sha}", p.at),
                ".status",
            ))
            .is_some_and(|s| matches!(s.trim(), "behind" | "identical"))
        }),
        _ => None,
    };
    Stage {
        repo,
        url,
        state: state.map(String::from),
        live: live.map(|p| p.words),
    }
}

/// How many pull requests wait in the merge queue of project `id`'s repository, and its latest
/// published release. None when GitHub couldn't be read.
pub(crate) fn shipping(bridge: &KitchenBridge, id: &str) -> Option<crate::front_facts::Shipping> {
    shipping_with(&repo_in_project(bridge, Some(id), None).ok()?, &gh)
}

fn shipping_with(repo: &str, gh: Gh) -> Option<crate::front_facts::Shipping> {
    let (owner, name) = repo.split_once('/')?;
    let query = "query($owner:String!,$name:String!){repository(owner:$owner,name:$name)\
        {mergeQueue{entries{totalCount}} latestRelease{tagName}}}";
    let args = [
        "api".into(),
        "graphql".into(),
        "--hostname".into(),
        "github.com".into(),
        "-f".into(),
        format!("query={query}"),
        "-f".into(),
        format!("owner={owner}"),
        "-f".into(),
        format!("name={name}"),
    ];
    let said: serde_json::Value = serde_json::from_str(&gh(&args)?).ok()?;
    let repo = &said["data"]["repository"];
    Some(crate::front_facts::Shipping {
        queue: repo["mergeQueue"]["entries"]["totalCount"].as_u64(),
        release: repo["latestRelease"]["tagName"].as_str().map(String::from),
    })
}

fn gh(args: &[String]) -> Option<String> {
    let output = exec::run(Spec {
        program: "gh",
        args,
        cwd: Path::new("/"),
        path: &exec::path_for(&[]),
        stdin: None,
        timeout: Duration::from_secs(15),
    });
    output.ok().filter(|o| o.success()).map(|o| o.stdout)
}

fn lookup(
    repo: String,
    number: u64,
    destination_only: bool,
    read_state: impl FnOnce(&str, u64) -> Option<String>,
) -> PullRequest {
    let json = if destination_only {
        None
    } else {
        read_state(&repo, number)
    };
    with_state(repo, number, json.as_deref())
}

fn gh_state(repo: &str, number: u64) -> Option<String> {
    gh(&[
        "pr".into(),
        "view".into(),
        number.to_string(),
        "--repo".into(),
        format!("github.com/{repo}"),
        "--json".into(),
        "state".into(),
    ])
}

fn with_state(repo: String, number: u64, json: Option<&str>) -> PullRequest {
    json.and_then(|json| from_json(repo.clone(), number, json).ok())
        .unwrap_or_else(|| PullRequest {
            url: format!("https://github.com/{repo}/pull/{number}"),
            repo,
            state: None,
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    #[test]
    fn shipping_reads_the_queue_and_the_release_in_one_query() {
        let asked = std::cell::RefCell::new(Vec::new());
        let says = |answer: &'static str| {
            let asked = &asked;
            move |args: &[String]| {
                asked.borrow_mut().push(args.to_vec());
                Some(answer.to_string())
            }
        };
        let both = says(
            r#"{"data":{"repository":{"mergeQueue":{"entries":{"totalCount":12}},"latestRelease":{"tagName":"v0.1.33"}}}}"#,
        );
        let s = shipping_with("team/app", &both).unwrap();
        assert_eq!((s.queue, s.release.as_deref()), (Some(12), Some("v0.1.33")));
        let sent = asked.borrow();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].contains(&"owner=team".into()) && sent[0].contains(&"name=app".into()));
        drop(sent);
        let neither = says(r#"{"data":{"repository":{"mergeQueue":null,"latestRelease":null}}}"#);
        let s = shipping_with("team/app", &neither).unwrap();
        assert_eq!((s.queue, s.release), (None, None));
        assert!(shipping_with("team/app", &|_| None).is_none());
    }

    /// A project folder called `yoke` that holds these clones. It is a repository itself only when
    /// one is named "".
    fn folder_with(clones: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (name, origin) in clones {
            let clone = dir.path().join("yoke").join(name);
            for args in [
                &["init", "-q", clone.to_str().unwrap()][..],
                &[
                    "-C",
                    clone.to_str().unwrap(),
                    "remote",
                    "add",
                    "origin",
                    origin,
                ],
            ] {
                let git = std::process::Command::new("/usr/bin/git")
                    .args(args)
                    .status();
                assert!(git.unwrap().success());
            }
        }
        dir
    }

    /// The repository `reference` resolves to in a project on `host` with that folder.
    fn found(host: &str, dir: &tempfile::TempDir, reference: Option<&str>) -> Option<String> {
        let rig = Rig::new();
        let project = rig.project(host, "k", dir.path().join("yoke").to_str().unwrap());
        read(&rig.bridge, Some(&project.id), reference, 952, true)
            .ok()
            .map(|pr| pr.url)
    }

    #[test]
    fn a_folder_without_an_origin_uses_the_clones_inside_it() {
        let dir = folder_with(&[
            ("app", "https://github.com/yoke-is/yoke.git"),
            ("another app", "git@github.com:Yoke-is/Yoke.git"),
            ("site", "https://github.com/yoke-is/yoke-site.git"),
            ("elsewhere", "https://example.com/yoke-is/tools.git"),
        ]);
        let yoke = Some("https://github.com/yoke-is/yoke/pull/952".to_string());
        let site = Some("https://github.com/yoke-is/yoke-site/pull/952".to_string());
        for host in [LOCAL, "box"] {
            let found = |reference| found(host, &dir, reference).map(|url| url.to_lowercase());
            assert_eq!(found(Some("yoke")), yoke, "{host}");
            assert_eq!(found(Some("yoke-site")), site, "{host}");
            // A bare number is the repository called what the folder is.
            assert_eq!(found(None), yoke, "{host}");
            // Not a repository there, so its owner would be a guess.
            assert_eq!(found(Some("tools")), None, "{host}");
        }
    }

    #[test]
    fn a_folders_own_github_origin_wins_over_the_clones_inside_it() {
        let dir = folder_with(&[
            ("", "https://github.com/team/app.git"),
            ("clone", "https://github.com/someone/app.git"),
        ]);
        let own = |repo| Some(format!("https://github.com/{repo}/pull/952"));
        assert_eq!(found(LOCAL, &dir, None), own("team/app"));
        assert_eq!(found(LOCAL, &dir, Some("app")), own("team/app"));
        // An origin somewhere other than GitHub has no pull requests to open.
        let dir = folder_with(&[
            ("", "https://example.com/team/app.git"),
            ("clone", "https://github.com/someone/app.git"),
        ]);
        assert_eq!(found(LOCAL, &dir, Some("app")), own("someone/app"));
    }

    #[test]
    fn an_ambiguous_reference_stays_unresolved() {
        let forks = folder_with(&[
            ("ours", "https://github.com/yoke-is/tools.git"),
            ("theirs", "https://github.com/someone/tools.git"),
        ]);
        assert_eq!(found(LOCAL, &forks, Some("tools")), None);
        assert_eq!(found(LOCAL, &forks, None), None);
        let one = folder_with(&[("ours", "https://github.com/yoke-is/tools.git")]);
        let only = Some("https://github.com/yoke-is/tools/pull/952".to_string());
        assert_eq!(found(LOCAL, &one, None), only);
        assert_eq!(found(LOCAL, &folder_with(&[]), None), None);
    }

    #[test]
    fn resolves_project_and_sibling_refs_without_guessing_an_owner() {
        for origin in [
            "git@github.com:yoke-is/yoke.git",
            "https://github.com/yoke-is/yoke.git",
            "ssh://git@github.com/yoke-is/yoke.git",
        ] {
            assert_eq!(origin_repo(origin).unwrap(), "yoke-is/yoke");
        }
        assert_eq!(resolve_repo(None, Some("team/app")).unwrap(), "team/app");
        assert_eq!(
            resolve_repo(Some("site"), Some("team/app")).unwrap(),
            "team/site"
        );
        assert_eq!(
            resolve_repo(Some("other/repo"), None).unwrap(),
            "other/repo"
        );
        assert!(resolve_repo(Some("site"), None).is_err());
        for bad in [
            "https://github.com.evil/team/app",
            "file:///team/app",
            "git@github.com:team/app/extra",
            "https://github.com/team/app?token=secret",
        ] {
            assert!(origin_repo(bad).is_err());
        }
        for bad in ["--help/repo", "a/../b", "a/b;echo", "a/b\n", "a/$(id)"] {
            assert!(resolve_repo(Some(bad), None).is_err());
        }
    }
    #[test]
    fn a_resolved_destination_survives_a_failed_state_lookup() {
        for missing in [None, Some("not json"), Some(r#"{"state":"unknown"}"#)] {
            let pr = with_state("team/app".into(), 42, missing);
            assert_eq!(pr.url, "https://github.com/team/app/pull/42");
            assert_eq!(pr.state, None);
        }
    }

    #[test]
    fn resolving_only_the_destination_does_not_read_github_state() {
        let pr = lookup("team/app".into(), 42, true, |_, _| {
            panic!("destination resolution must skip the state lookup");
        });
        assert_eq!(pr.url, "https://github.com/team/app/pull/42");
        assert_eq!(pr.state, None);
    }

    #[test]
    fn uses_reported_state_and_never_labels_a_failed_read_open() {
        for (raw, state) in [("OPEN", "open"), ("MERGED", "merged"), ("CLOSED", "closed")] {
            let pr = from_json("team/app".into(), 42, &format!(r#"{{"state":"{raw}"}}"#)).unwrap();
            assert_eq!(pr.state.as_deref(), Some(state));
            assert_eq!(pr.url, "https://github.com/team/app/pull/42");
        }
        for bad in ["null", "{}", r#"{"state":"unknown"}"#, "invalid"] {
            assert!(from_json("team/app".into(), 1, bad).is_err());
        }
    }

    /// A GitHub that answers each request whose arguments contain a key with its value, and
    /// fails every other one.
    fn github<'a>(answers: &'a [(&'a str, &'a str)]) -> impl Fn(&[String]) -> Option<String> + 'a {
        move |args: &[String]| {
            let asked = args.join(" ");
            answers
                .iter()
                .find(|(key, _)| asked.contains(key))
                .map(|(_, v)| (*v).to_string())
        }
    }

    fn staged(answers: &[(&str, &str)]) -> Stage {
        let gh = github(answers);
        stage_with("team/app".into(), 7, &gh, &shipped_point)
    }

    const MERGED: (&str, &str) = (
        "pr view 7",
        r#"{"state":"MERGED","mergeCommit":{"oid":"1111111111111111111111111111111111111111"}}"#,
    );
    const NO_DEPLOYS: (&str, &str) = ("deployments?per_page", "null");

    #[test]
    fn a_merged_pr_inside_the_latest_release_is_live_there() {
        for status in ["behind", "identical"] {
            let s = staged(&[
                MERGED,
                NO_DEPLOYS,
                ("releases/latest", "v0.1.12\n"),
                (
                    "compare/v0.1.12...1111111111111111111111111111111111111111",
                    status,
                ),
            ]);
            assert_eq!(s.state.as_deref(), Some("merged"));
            assert_eq!(s.live.as_deref(), Some("release v0.1.12"), "{status}");
        }
    }

    #[test]
    fn a_merged_pr_after_the_latest_release_is_only_merged() {
        for status in ["ahead", "diverged"] {
            let s = staged(&[
                MERGED,
                NO_DEPLOYS,
                ("releases/latest", "v0.1.12"),
                ("compare/", status),
            ]);
            assert_eq!(s.state.as_deref(), Some("merged"));
            assert_eq!(s.live, None);
        }
    }

    #[test]
    fn without_a_release_or_deployment_nothing_is_live() {
        // No release answers: GitHub's 404 for a repository that never published one.
        let s = staged(&[MERGED, NO_DEPLOYS, ("compare/", "behind")]);
        assert_eq!(s.state.as_deref(), Some("merged"));
        assert_eq!(s.live, None);
    }

    #[test]
    fn a_production_deployment_wins_over_the_release_only_when_it_succeeded() {
        let deployment = (
            "deployments?per_page",
            r#"{"sha":"2222222222222222222222222222222222222222","id":5}"#,
        );
        let release = ("releases/latest", "v0.1.12");
        let compare = (
            "compare/2222222222222222222222222222222222222222...1111111111111111111111111111111111111111",
            "behind",
        );
        // Deployments, none of them to production: neither they nor the release say it is live.
        let elsewhere = staged(&[
            MERGED,
            ("deployments?per_page", "{}"),
            release,
            ("compare/", "behind"),
        ]);
        assert_eq!(elsewhere.live, None);
        let ok = staged(&[
            MERGED,
            deployment,
            ("deployments/5/statuses", "success"),
            release,
            compare,
        ]);
        assert_eq!(ok.live.as_deref(), Some("the latest production deployment"));
        // Production is somewhere GitHub can't say; the release says nothing about it.
        for state in ["failure", "in_progress", ""] {
            let s = staged(&[
                MERGED,
                deployment,
                ("deployments/5/statuses", state),
                release,
                ("compare/", "behind"),
            ]);
            assert_eq!(s.live, None, "{state}");
        }
    }

    #[test]
    fn only_a_merged_pr_is_asked_where_it_shipped() {
        for (raw, state) in [("OPEN", "open"), ("CLOSED", "closed")] {
            let view = format!(r#"{{"state":"{raw}","mergeCommit":null}}"#);
            let s = staged(&[
                ("pr view 7", &view),
                NO_DEPLOYS,
                ("releases/latest", "v1"),
                ("compare/", "behind"),
            ]);
            assert_eq!((s.state.as_deref(), s.live), (Some(state), None));
        }
        let unread = staged(&[
            NO_DEPLOYS,
            ("releases/latest", "v1"),
            ("compare/", "behind"),
        ]);
        assert_eq!((unread.state, unread.live), (None, None));
        assert_eq!(unread.url, "https://github.com/team/app/pull/7");
    }

    #[test]
    fn a_tag_that_could_bend_the_api_path_is_not_used() {
        for tag in ["../x", "a/b", "-x", "v1?x=1", "v1..2", ""] {
            let s = staged(&[
                MERGED,
                NO_DEPLOYS,
                ("releases/latest", tag),
                ("compare/", "behind"),
            ]);
            assert_eq!(s.live, None, "{tag:?}");
        }
    }
}
