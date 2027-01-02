//! Resolve PR references through the project's origin, or the clones in its folder, and the host's
//! GitHub CLI.
use crate::bridge::{BridgeError, KitchenBridge};
use crate::exec::{self, Output, Spec};
use crate::store::Project;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::Duration;

mod states;
use states::{Found, States};

static STATES: States = States::new();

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

fn run_in(bridge: &KitchenBridge, project: &Project, argv: &[&str]) -> Result<Output, BridgeError> {
    let argv: Vec<String> = argv.iter().map(|a| a.to_string()).collect();
    let (host, folder) = (&project.kitchen.host, &project.folder);
    bridge.run(host, Some(folder), &argv, Duration::from_secs(10))
}

/// What git says the origin of the project's folder is.
fn own_origin(bridge: &KitchenBridge, project: &Project) -> Result<Output, BridgeError> {
    let argv = ["/usr/bin/git", "remote", "get-url", "origin"];
    run_in(bridge, project, &argv)
}

/// The origins of the repositories cloned inside the project's folder, one a line. It exits 1 when
/// git failed on any of them, other than one with no origin (git's exit 1), and still lists the
/// rest.
fn inner_origins(bridge: &KitchenBridge, project: &Project) -> Result<Output, BridgeError> {
    run_in(
        bridge,
        project,
        &[
            "/bin/sh",
            "-c",
            r#"bad=0; for c in */.git/config; do [ ! -e "$c" ] || /usr/bin/git config -f "$c" remote.origin.url || [ $? -eq 1 ] || bad=1; done; exit $bad"#,
        ],
    )
}

fn github_repos(origins: &Output) -> Vec<String> {
    let origins = origins.stdout.lines();
    origins.filter_map(|o| origin_repo(o).ok()).collect()
}

/// An open pull request, as `gh pr list --json number,headRefName` reports it.
#[derive(Debug, Clone, Deserialize)]
pub struct OpenPr {
    pub number: u64,
    #[serde(rename = "headRefName")]
    pub head: String,
}

/// The most open pull requests read from one repository. A list this long may be cut short, so it
/// counts as unread.
const MOST_OPEN: usize = 1000;

/// Every open pull request of the GitHub repositories in the project's folder, or an error when one can't be
/// read whole. A project with no such repository has none.
pub fn open_in(bridge: &KitchenBridge, project: &Project) -> Result<Vec<OpenPr>, BridgeError> {
    let mut open = Vec::new();
    for repo in &repos_in(bridge, project)? {
        open.extend(open_lately(repo, open_prs)?);
    }
    Ok(open)
}

/// The project folder's own GitHub repository and the ones cloned inside it, each once. An error
/// when git can't say, which isn't the same as there being none.
fn repos_in(bridge: &KitchenBridge, project: &Project) -> Result<Vec<String>, BridgeError> {
    let (own, inner) = (
        own_origin(bridge, project)?,
        inner_origins(bridge, project)?,
    );
    let none = |o: &Output| {
        ["not a git repository", "No such remote"]
            .iter()
            .any(|said| o.stderr.contains(said))
    };
    if let Some(failed) = [&own, &inner]
        .into_iter()
        .find(|o| !o.success() && !none(o))
    {
        return Err(BridgeError::Failed(failed.stderr.trim().into()));
    }
    let mut repos = github_repos(&inner);
    repos.extend(github_repos(&own));
    repos.sort_by_key(|r| r.to_lowercase());
    repos.dedup_by(|a, b| a.eq_ignore_ascii_case(b));
    Ok(repos)
}

fn open_prs(repo: &str) -> Result<Vec<OpenPr>, BridgeError> {
    let args = ["pr", "list", "--repo", &format!("github.com/{repo}")]
        .into_iter()
        .chain(["--state", "open", "--json", "number,headRefName"])
        .chain(["--limit", &MOST_OPEN.to_string()])
        .map(String::from)
        .collect::<Vec<_>>();
    whole_list(gh(&args).as_deref())
        .ok_or_else(|| BridgeError::Failed(format!("Couldn't read {repo}'s open pull requests.")))
}

fn whole_list(json: Option<&str>) -> Option<Vec<OpenPr>> {
    let list: Vec<OpenPr> = serde_json::from_str(json?).ok()?;
    (list.len() < MOST_OPEN).then_some(list)
}

/// A repository's open pull requests, kept a minute so looking at several agents asks GitHub once.
fn open_lately(
    repo: &str,
    read: impl FnOnce(&str) -> Result<Vec<OpenPr>, BridgeError>,
) -> Result<Vec<OpenPr>, BridgeError> {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::time::Instant;
    type Read = (Instant, Vec<OpenPr>);
    static LISTS: Mutex<Option<HashMap<String, Read>>> = Mutex::new(None);
    // A poisoned lock still holds whole entries: each is written in one insert.
    let lock = || LISTS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, list)) = lock().get_or_insert_default().get(repo) {
        if at.elapsed() < Duration::from_secs(60) {
            return Ok(list.clone());
        }
    }
    let list = read(repo)?;
    lock()
        .get_or_insert_default()
        .insert(repo.into(), (Instant::now(), list.clone()));
    Ok(list)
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
    let none = match origin_repo(&own_origin(bridge, &project)?.stdout) {
        Ok(origin) => return resolve_repo(reference, Some(&origin)),
        Err(none) => none,
    };
    let inside = github_repos(&inner_origins(bridge, &project)?);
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
    Ok(lookup(repo, number, destination_only, github_state))
}

pub(crate) mod out;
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
    let found = github_state(&repo, number);
    Ok(stage_with(repo, number, found, &gh, &|repo, gh| {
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

/// Of deployments listed newest first, the place and commit of the newest that works.
fn live_deployment(deployments: &[serde_json::Value]) -> Option<(usize, &str)> {
    let live = deployments
        .iter()
        .position(|d| d["latestStatus"]["state"] == "SUCCESS")?;
    let sha = deployments[live]["commitOid"].as_str()?;
    is_sha(sha).then_some((live, sha))
}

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
        let (live, sha) = live_deployment(production)?;
        let words = match live {
            0 => "the latest production deployment",
            _ => "the latest successful production deployment",
        };
        return Some(Point {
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
    found: Option<Found>,
    gh: Gh,
    point: &dyn Fn(&str, Gh) -> Option<Point>,
) -> Stage {
    let url = format!("https://github.com/{repo}/pull/{number}");
    let state = found.as_ref().map(|f| f.state);
    let merge = found
        .as_ref()
        .and_then(|f| f.merge.as_deref())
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
/// published release. None when GitHub couldn't be read, or wasn't asked because `stopped` by the
/// time the repository was found, which can take a while on another Mac.
pub(crate) fn shipping(
    bridge: &KitchenBridge,
    id: &str,
    stopped: &dyn Fn() -> bool,
    gh: Gh,
) -> Option<crate::front_facts::Shipping> {
    let repo = repo_in_project(bridge, Some(id), None).ok()?;
    if stopped() {
        return None;
    }
    shipping_with(&repo, gh)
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

pub(crate) fn gh(args: &[String]) -> Option<String> {
    run_gh("gh", args).filter(|o| o.success()).map(|o| o.stdout)
}

fn run_gh(program: &str, args: &[String]) -> Option<Output> {
    exec::run(Spec {
        program,
        args,
        cwd: Path::new("/"),
        path: &exec::path_for(&[]),
        stdin: None,
        timeout: Duration::from_secs(15),
    })
    .ok()
}

/// What GitHub says of a pull request now, read with the others asked for at the same time.
fn github_state(repo: &str, number: u64) -> Option<Found> {
    state_from("gh", &STATES, repo, number)
}

/// `gh` fails when one pull request of many is missing, and when GitHub refuses, so what it
/// printed counts whatever its exit code.
fn state_from(gh: &str, states: &States, repo: &str, number: u64) -> Option<Found> {
    states.read(repo, number, &|args| run_gh(gh, args).map(|o| o.stdout))
}

fn lookup(
    repo: String,
    number: u64,
    destination_only: bool,
    read_state: impl FnOnce(&str, u64) -> Option<Found>,
) -> PullRequest {
    let found = (!destination_only)
        .then(|| read_state(&repo, number))
        .flatten();
    PullRequest {
        url: format!("https://github.com/{repo}/pull/{number}"),
        repo,
        state: found.map(|f| f.state.into()),
    }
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
    fn github_isnt_asked_what_shipped_once_everything_is_stopped() {
        let dir = folder_with(&[("", "https://github.com/team/app.git")]);
        let rig = Rig::new();
        let p = rig.project("box", "k", dir.path().join("yoke").to_str().unwrap());
        let asked = std::cell::Cell::new(0);
        let gh = |_: &[String]| {
            asked.set(asked.get() + 1);
            Some(r#"{"data":{"repository":{}}}"#.to_string())
        };
        assert!(shipping(&rig.bridge, &p.id, &|| true, &gh).is_none());
        assert_eq!(asked.get(), 0);
        assert!(shipping(&rig.bridge, &p.id, &|| false, &gh).is_some());
        assert_eq!(asked.get(), 1);
    }

    #[test]
    fn a_projects_open_prs_come_from_its_own_repository_and_every_clone_inside() {
        let dir = folder_with(&[
            ("", "https://github.com/team/app.git"),
            ("one", "https://github.com/yoke-is/yoke.git"),
            ("again", "git@github.com:Yoke-is/Yoke.git"),
            ("elsewhere", "https://example.com/yoke-is/tools.git"),
        ]);
        let rig = Rig::new();
        for host in [LOCAL, "box"] {
            let project = rig.project(host, "k", dir.path().join("yoke").to_str().unwrap());
            let repos = repos_in(&rig.bridge, &project).unwrap();
            let repos: Vec<_> = repos.iter().map(|r| r.to_lowercase()).collect();
            assert_eq!(repos, ["team/app", "yoke-is/yoke"], "{host}");
        }
        let away = rig.project("down", "k", "/");
        assert!(repos_in(&rig.bridge, &away).is_err());
        // Nothing to list isn't a failure: no repository, or one with no origin, clones included.
        let bare = tempfile::tempdir().unwrap();
        for dir in ["yoke", "yoke/clone"] {
            let dir = bare.path().join(dir);
            std::fs::create_dir_all(&dir).unwrap();
            let project = rig.project(LOCAL, "k", bare.path().join("yoke").to_str().unwrap());
            assert!(repos_in(&rig.bridge, &project).unwrap().is_empty());
            let git = std::process::Command::new("/usr/bin/git")
                .args(["init", "-q", dir.to_str().unwrap()])
                .status();
            assert!(git.unwrap().success());
            assert!(repos_in(&rig.bridge, &project).unwrap().is_empty());
        }
    }

    #[test]
    fn a_git_that_fails_isnt_read_as_a_project_with_no_repository() {
        let rig = Rig::new();
        for broken in ["", "clone"] {
            let dir = folder_with(&[(broken, "https://github.com/team/app.git")]);
            let config = dir.path().join("yoke").join(broken).join(".git/config");
            std::fs::write(config, "[remote \"origin\nurl").unwrap();
            let project = rig.project(LOCAL, "k", dir.path().join("yoke").to_str().unwrap());
            assert!(repos_in(&rig.bridge, &project).is_err(), "{broken}");
        }
        // A reference to a clone that can be read still finds it.
        let dir = folder_with(&[
            ("a-broken", "https://github.com/team/app.git"),
            ("tools", "https://github.com/team/tools.git"),
        ]);
        let config = dir.path().join("yoke/a-broken/.git/config");
        std::fs::write(config, "[remote \"origin\nurl").unwrap();
        let project = rig.project(LOCAL, "k", dir.path().join("yoke").to_str().unwrap());
        assert!(repos_in(&rig.bridge, &project).is_err());
        assert_eq!(
            found(LOCAL, &dir, Some("tools")).unwrap(),
            "https://github.com/team/tools/pull/952"
        );
    }

    #[test]
    fn a_list_of_open_prs_that_may_be_cut_short_counts_as_unread() {
        let one = r#"{"headRefName":"ph-74/fix-map","number":12}"#;
        let read = |n: usize| whole_list(Some(&format!("[{}]", vec![one; n].join(","))));
        let list = read(999).unwrap();
        assert_eq!((list.len(), list[0].number), (999, 12));
        assert_eq!(list[0].head, "ph-74/fix-map");
        assert!(read(1000).is_none());
        assert!(whole_list(Some("not json")).is_none());
        assert!(whole_list(None).is_none());
    }

    #[test]
    fn open_prs_are_read_once_a_minute_and_a_failed_read_isnt_kept() {
        let unread = |_: &str| Err(BridgeError::Failed("gh".into()));
        assert!(open_lately("test/once", unread).is_err());
        let pr = OpenPr {
            number: 12,
            head: "fix".into(),
        };
        assert!(open_lately("test/once", |_| Ok(vec![pr])).is_ok());
        assert_eq!(open_lately("test/once", unread).unwrap()[0].number, 12);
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
        let pr = lookup("team/app".into(), 42, false, |_, _| None);
        assert_eq!(pr.url, "https://github.com/team/app/pull/42");
        assert_eq!(pr.state, None);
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
    fn uses_the_state_github_reports() {
        for state in ["open", "merged", "closed"] {
            let found = Found { state, merge: None };
            let pr = lookup("team/app".into(), 42, false, |repo, number| {
                assert_eq!((repo, number), ("team/app", 42));
                Some(found)
            });
            assert_eq!(pr.state.as_deref(), Some(state));
            assert_eq!(pr.url, "https://github.com/team/app/pull/42");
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
        // What GitHub answers for the pull request itself, in the shape `MERGED` has.
        let view = gh(&["pr view 7".into()])
            .and_then(|v| serde_json::from_str::<serde_json::Value>(&v).ok());
        let found = view.map(|v| Found {
            state: match v["state"].as_str() {
                Some("OPEN") => "open",
                Some("MERGED") => "merged",
                _ => "closed",
            },
            merge: v["mergeCommit"]["oid"].as_str().map(String::from),
        });
        stage_with("team/app".into(), 7, found, &gh, &shipped_point)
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

    #[test]
    fn a_gh_that_fails_still_says_what_it_printed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let gh = dir.path().join("gh");
        let prints = |said: &str| {
            std::fs::write(dir.path().join("said"), said).unwrap();
            let said = dir.path().join("said");
            let script = format!("#!/bin/sh\ncat '{}'\nexit 1\n", said.display());
            std::fs::write(&gh, script).unwrap();
            std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        let states = States::new();
        let read = |number| state_from(gh.to_str().unwrap(), &states, "team/app", number);
        let open = r#"{"data":{"r0":{"p7":{"state":"OPEN","mergeCommit":null}}}}"#;
        // Another pull request in the same call was missing.
        prints(&format!("HTTP/2.0 200 OK\r\n\r\n{open}"));
        assert_eq!(read(7).map(|f| f.state), Some("open"));
        prints(
            r#"HTTP/2.0 200 OK

{"errors":[{"type":"RATE_LIMITED"}]}"#,
        );
        assert_eq!(read(7), None);
        // Refused, so nothing is asked now, though it would answer.
        prints(&format!("HTTP/2.0 200 OK\r\n\r\n{open}"));
        assert_eq!(read(7), None);
    }
}
