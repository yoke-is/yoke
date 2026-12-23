//! Resolve PR references through the project's origin, or the clones in its folder, and the host's
//! GitHub CLI.
use crate::bridge::{BridgeError, KitchenBridge};
use crate::exec::{self, Output, Spec};
use crate::store::Project;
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
    let none = match own_repo(bridge, &project)? {
        Ok(origin) => return resolve_repo(reference, Some(&origin)),
        Err(none) => none,
    };
    pick(reference, &project.folder, &clones_in(bridge, &project)?).ok_or(none)
}

fn in_folder(
    bridge: &KitchenBridge,
    project: &Project,
    argv: &[&str],
) -> Result<Output, BridgeError> {
    let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
    let (host, folder) = (&project.kitchen.host, &project.folder);
    bridge.run(host, Some(folder), &argv, Duration::from_secs(10))
}

/// The project folder's own GitHub repository; the inner error when it has none.
fn own_repo(
    bridge: &KitchenBridge,
    project: &Project,
) -> Result<Result<String, BridgeError>, BridgeError> {
    let argv = ["/usr/bin/git", "remote", "get-url", "origin"];
    Ok(origin_repo(&in_folder(bridge, project, &argv)?.stdout))
}

/// The GitHub repositories cloned directly inside the project folder.
fn clones_in(bridge: &KitchenBridge, project: &Project) -> Result<Vec<String>, BridgeError> {
    let clones = in_folder(
        bridge,
        project,
        &[
            "/bin/sh",
            "-c",
            r#"for c in */.git/config; do /usr/bin/git config -f "$c" remote.origin.url; done"#,
        ],
    )?;
    let origins = clones.stdout.lines();
    Ok(origins.filter_map(|o| origin_repo(o).ok()).collect())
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

pub mod ship_board;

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

/// Whether a repository has any deployment, and its latest 30 to production, each with its newest
/// status. GitHub matches the environment's name in any capitals. Asking for that environment
/// alone keeps a run of staging deployments from pushing it out of the 30.
const DEPLOYMENTS: &str = r#"query($owner:String!,$name:String!){repository(owner:$owner,name:$name){any:deployments{totalCount} production:deployments(environments:["production"],first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{commitOid latestStatus{state}}}}}"#;

/// What a repository shipped last: its newest production deployment that GitHub still marks a
/// success, since a failed or unfinished one leaves the one before it live, and one that was
/// replaced or rolled back is marked inactive. Only a repository with no deployment anywhere is
/// known by its latest published release: beside deployments, a release says nothing of what is
/// deployed, so without a successful production one, or when the read fails, it is unknown.
fn shipped_point(repo: &str, gh: Gh) -> Option<Point> {
    let (owner, name) = repo.split_once('/')?;
    let answer = gh(&[
        "api".into(),
        "--hostname".into(),
        "github.com".into(),
        "graphql".into(),
        "-f".into(),
        format!("query={DEPLOYMENTS}"),
        "-f".into(),
        format!("owner={owner}"),
        "-f".into(),
        format!("name={name}"),
    ])?;
    let answer: serde_json::Value = serde_json::from_str(&answer).ok()?;
    let found = &answer["data"]["repository"];
    let production = found["production"]["nodes"].as_array()?;
    if found["any"]["totalCount"].as_u64()? > 0 {
        let live = production
            .iter()
            .position(|d| d["latestStatus"]["state"] == "SUCCESS")?;
        let sha = production[live]["commitOid"].as_str()?;
        let words = match live {
            0 => "the latest production deployment",
            _ => "the latest successful production deployment",
        };
        return is_sha(sha).then(|| Point {
            at: sha.into(),
            words: words.into(),
        });
    }
    let tag = gh(&api(format!("repos/{repo}/releases/latest"), ".tag_name"))?;
    let tag = tag.trim();
    // Another tag leaves the stage at Merged, which stays true.
    plain_tag(tag).then(|| Point {
        at: tag.into(),
        words: format!("release {tag}"),
    })
}

/// Whether a tag goes into a request's path as it is; `release/1.0` and `v1+b` don't.
fn plain_tag(tag: &str) -> bool {
    !tag.is_empty()
        && !tag.starts_with(['-', '.'])
        && !tag.contains("..")
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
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
    /// GitHub's answer for a repository with no deployment anywhere.
    const NO_DEPLOYS: (&str, &str) = (
        "deployments(environments",
        r#"{"data":{"repository":{"any":{"totalCount":0},"production":{"nodes":[]}}}}"#,
    );

    /// GitHub's answer with `any` deployments in all, and these to production, newest first: each
    /// one's commit, as a digit repeated, and its newest status.
    fn deploys(any: u64, production: &[(char, Option<&str>)]) -> String {
        let nodes: Vec<_> = production
            .iter()
            .map(|(c, state)| {
                serde_json::json!({
                    "commitOid": c.to_string().repeat(40),
                    "latestStatus": state.map(|s| serde_json::json!({ "state": s })),
                })
            })
            .collect();
        serde_json::json!({ "data": { "repository": {
            "any": { "totalCount": any }, "production": { "nodes": nodes },
        } } })
        .to_string()
    }

    /// Where PR 7 is live given that deployments answer, when every comparison but one with `at`
    /// fails, and there is a release that would hold it.
    fn live_with(answer: &str, at: &str) -> Option<String> {
        let compare = format!("compare/{at}...{}", "1".repeat(40));
        staged(&[
            MERGED,
            ("deployments(environments", answer),
            ("releases/latest", "v0.1.12"),
            (&compare, "behind"),
        ])
        .live
    }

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
    fn the_newest_production_deployment_that_succeeded_is_what_shipped() {
        let newest = Some("the latest production deployment".to_string());
        let earlier = Some("the latest successful production deployment".to_string());
        let two = "2".repeat(40);
        let live = |production: &[(char, Option<&str>)]| live_with(&deploys(40, production), &two);
        assert_eq!(
            live(&[('2', Some("SUCCESS")), ('3', Some("SUCCESS"))]),
            newest
        );
        // A failed or unfinished deployment leaves the one before it live, and one marked
        // inactive was replaced or rolled back.
        for state in ["FAILURE", "ERROR", "IN_PROGRESS", "QUEUED", "INACTIVE"] {
            let after = [('3', Some(state)), ('2', Some("SUCCESS"))];
            assert_eq!(live(&after), earlier, "{state}");
        }
        let started = [('3', None), ('4', Some("FAILURE")), ('2', Some("SUCCESS"))];
        assert_eq!(live(&started), earlier);
        // A rollback deploys an older commit again: what it left isn't live any more.
        let rollback = [
            ('2', Some("SUCCESS")),
            ('3', Some("INACTIVE")),
            ('2', Some("INACTIVE")),
        ];
        assert_eq!(live(&rollback), newest);
        assert_eq!(live_with(&deploys(3, &rollback), &"3".repeat(40)), None);
    }

    #[test]
    fn a_release_never_stands_in_for_what_is_deployed() {
        let none_worked = [('2', Some("FAILURE")), ('3', Some("INACTIVE")), ('4', None)];
        for (why, answer) in [
            (
                "every production deployment failed",
                deploys(3, &none_worked),
            ),
            (
                "only other environments have deployments",
                deploys(643, &[]),
            ),
            ("half an answer", r#"{"data":{"repository":null}}"#.into()),
            ("not an answer", "gh: rate limited".into()),
        ] {
            assert_eq!(live_with(&answer, "v0.1.12"), None, "{why}");
        }
        // A commit that isn't one never goes into a request.
        let odd = deploys(1, &[('x', Some("SUCCESS"))]);
        assert_eq!(live_with(&odd, &"x".repeat(40)), None);
        // The deployments couldn't be read at all.
        let s = staged(&[
            MERGED,
            ("releases/latest", "v0.1.12"),
            ("compare/", "behind"),
        ]);
        assert_eq!(s.live, None);
        // With no deployment anywhere, an empty production environment included, it is the release.
        let release = Some("release v0.1.12".to_string());
        assert_eq!(live_with(NO_DEPLOYS.1, "v0.1.12"), release);
    }

    #[test]
    fn production_is_asked_for_by_name_so_other_deployments_cant_hide_it() {
        let asked = std::cell::RefCell::new(Vec::new());
        let answer = deploys(16_320, &[('2', Some("SUCCESS"))]);
        let point = shipped_point("team/app", &|args| {
            asked.borrow_mut().push(args.to_vec());
            Some(answer.clone())
        });
        assert_eq!(point.unwrap().at, "2".repeat(40));
        let asked = asked.into_inner();
        // One request, of github.com, whatever the number of deployments before the one that worked.
        assert_eq!(asked.len(), 1);
        let args: Vec<&str> = asked[0].iter().map(String::as_str).collect();
        assert_eq!(args[..4], ["api", "--hostname", "github.com", "graphql"]);
        assert!(
            args.contains(&"owner=team") && args.contains(&"name=app"),
            "{args:?}"
        );
        let query = args.iter().find(|a| a.starts_with("query=")).unwrap();
        assert!(
            query.contains(r#"deployments(environments:["production"],first:30,orderBy:{field:CREATED_AT,direction:DESC})"#),
            "{query}"
        );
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
