//! A project's pull requests, the task ids each names, and how far each has got: open, merged, or
//! in what the project last shipped (docs/superpowers/specs/2026-12-22-ship-board-design.md).
use super::{
    api, github_repos, inner_origins, is_sha, origin_repo, own_origin, pick, plain_tag, Gh,
};
use crate::bridge::{BridgeError, KitchenBridge};
use crate::exec::{self, Spec};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

/// The most merged pull requests read, and the most when nothing is known to have shipped.
const MOST_MERGED: usize = 500;
const MOST_UNSHIPPED: usize = 100;
/// Pull requests in a page: `first:50` in the queries.
const PAGE: usize = 50;
/// The most pull requests shown as delivered.
const MOST_DELIVERED: usize = 100;
/// How long one call to GitHub may take.
const MOST_WAIT: Duration = Duration::from_secs(30);
/// Pages of 100 commits read of what hasn't shipped.
const COMPARE_PAGES: usize = 10;
/// Pull requests with more commits than a page whose rest one read fetches; the next read goes on.
const LONG_AT_ONCE: usize = 10;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShipBoard {
    pub repo: Option<String>,
    pub other_repos: Vec<String>,
    pub read_at: u64,
    pub shipped: Shipped,
    pub stage: Option<ShipStage>,
    pub choices: Vec<Choice>,
    pub merged_limit: Option<usize>,
    pub prs: Vec<ShipPr>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Known,
    /// The host has to pick.
    Ask,
    /// No deployment or release to pick from.
    Nothing,
    /// What the column follows has nothing Yoke can use.
    Failed,
    Unread,
    /// No GitHub repository could be chosen in the project's folder.
    NoRepo,
    ChoiceUnread,
    None,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Releases,
    Environment,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub kind: Kind,
    pub name: Option<String>,
}

/// How much of the comparison with the default branch was read.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Compared {
    All,
    Cut,
    Unread,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Shipped {
    pub state: State,
    pub target: Option<Target>,
    pub chosen: Option<bool>,
    pub tag: Option<String>,
    pub sha: Option<String>,
    pub at: Option<u64>,
    pub compared: Option<Compared>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShipStage {
    pub state: State,
    pub name: String,
    pub sha: Option<String>,
    pub at: Option<u64>,
    pub compared: Option<Compared>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Choice {
    pub kind: Kind,
    pub name: Option<String>,
    pub at: Option<u64>,
    pub recommended: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Column {
    Open,
    Merged,
    Stage,
    Delivered,
}

/// A check that couldn't be made for a merged pull request.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Check {
    Delivered,
    Stage,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Place {
    Commit,
    Branch,
    Description,
}

/// A word shaped like a task id, and where it was first found.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TaskWord {
    pub id: String,
    pub from: Place,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShipPr {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub draft: bool,
    pub changed_at: u64,
    pub merged_at: Option<u64>,
    pub column: Column,
    pub unknown: Vec<Check>,
    pub tasks: Vec<TaskWord>,
    pub commits_all_read: bool,
}

/// What GitHub was asked once and needn't be again: a pull request's later commits at a head, and
/// whether a deployment's environment is marked as production.
#[derive(Default)]
struct Kept {
    later: HashMap<(String, u64, String), Messages>,
    marks: HashMap<(String, u64), bool>,
}

/// The board of project `id`, read now. `go` says whether to go on: false once everything is
/// stopped, after which nothing more is asked.
pub fn read(
    bridge: &KitchenBridge,
    id: &str,
    now: u64,
    go: &dyn Fn() -> bool,
) -> Result<ShipBoard, BridgeError> {
    read_with(bridge, id, now, go, &printed)
}

fn read_with(
    bridge: &KitchenBridge,
    id: &str,
    now: u64,
    go: &dyn Fn() -> bool,
    run: Gh,
) -> Result<ShipBoard, BridgeError> {
    static KEPT: LazyLock<Mutex<Kept>> = LazyLock::new(Mutex::default);
    let gh = |args: &[String]| if go() { run(args) } else { None };
    if !go() {
        return Err(stopped());
    }
    let (repo, others) = repos(bridge, id)?;
    let Some(repo) = repo else {
        return Ok(no_repo(others, now));
    };
    let board = board(&repo, others, now, &gh, &KEPT);
    if !go() {
        return Err(stopped());
    }
    board
}

/// Held only to look up or add an entry, never while GitHub is asked, so reads can overlap.
fn lock(kept: &Mutex<Kept>) -> MutexGuard<'_, Kept> {
    // Each entry is written whole, so a poisoned lock still holds good ones.
    kept.lock().unwrap_or_else(PoisonError::into_inner)
}

fn stopped() -> BridgeError {
    BridgeError::Failed("Everything is stopped, so pull requests weren't read.".into())
}

fn unread() -> BridgeError {
    BridgeError::Failed("Couldn't read pull requests from GitHub.".into())
}

/// What `gh` printed, whatever its exit code: it fails when any part of an answer is missing, and
/// each reader checks the parts it needs.
fn printed(args: &[String]) -> Option<String> {
    exec::run(Spec {
        program: "gh",
        args,
        cwd: Path::new("/"),
        path: &exec::path_for(&[]),
        stdin: None,
        timeout: MOST_WAIT,
    })
    .ok()
    .map(|o| o.stdout)
}

/// The repository the board follows, as a bare PR number in the project's chat means, and the other
/// GitHub repositories found in the folder.
fn repos(bridge: &KitchenBridge, id: &str) -> Result<(Option<String>, Vec<String>), BridgeError> {
    let project = bridge.store().get_project(id)?;
    let own = origin_repo(&own_origin(bridge, &project)?.stdout).ok();
    let inside = github_repos(&inner_origins(bridge, &project)?);
    let repo = own.or_else(|| pick(None, &project.folder, &inside));
    let mut others: Vec<String> = Vec::new();
    for r in inside {
        if !repo
            .iter()
            .chain(&others)
            .any(|o| o.eq_ignore_ascii_case(&r))
        {
            others.push(r);
        }
    }
    Ok((repo, others))
}

fn no_repo(other_repos: Vec<String>, read_at: u64) -> ShipBoard {
    ShipBoard {
        repo: None,
        other_repos,
        read_at,
        shipped: Shipped::without(State::NoRepo, None),
        stage: None,
        choices: vec![],
        merged_limit: None,
        prs: vec![],
    }
}

impl Shipped {
    fn without(state: State, target: Option<Target>) -> Shipped {
        Shipped {
            state,
            target,
            chosen: Some(false),
            tag: None,
            sha: None,
            at: None,
            compared: None,
        }
    }
}

fn board(
    repo: &str,
    other_repos: Vec<String>,
    read_at: u64,
    gh: Gh,
    kept: &Mutex<Kept>,
) -> Result<ShipBoard, BridgeError> {
    let facts = facts(repo, gh).ok_or_else(unread)?;
    let (mut shipped, choices) =
        shipment(repo, &facts, gh, kept).unwrap_or((Shipped::without(State::Unread, None), vec![]));
    let left = match (&shipped.sha, &facts.branch) {
        (Some(from), Some((_, tip))) => compare(repo, from, tip, gh),
        _ => None,
    };
    if shipped.state == State::Known {
        shipped.compared = Some(match &left {
            Some(l) if l.all => Compared::All,
            Some(_) => Compared::Cut,
            None => Compared::Unread,
        });
    }
    // Open ones first: one that merges meanwhile is then in both, and shows as merged.
    let open = open(repo, gh)?;
    let (mut merged, merged_limit) = match &facts.branch {
        Some((base, _)) => merged(repo, base, left.as_ref(), facts.at, gh)?,
        None => (vec![], None),
    };
    let numbers: HashSet<u64> = merged.iter().map(|p| p.number).collect();
    merged.extend(open.into_iter().filter(|p| !numbers.contains(&p.number)));
    let mut seen: Vec<Pull> = merged;
    seen.sort_by_key(|p| std::cmp::Reverse((p.merged_at.unwrap_or(p.created_at), p.number)));
    let mut delivered = 0;
    seen.retain(|p| {
        delivered += usize::from(p.delivered == Some(true));
        p.delivered != Some(true) || delivered <= MOST_DELIVERED
    });
    read_later(repo, &mut seen, gh, kept);
    Ok(ShipBoard {
        repo: Some(repo.into()),
        other_repos,
        read_at,
        shipped,
        stage: None,
        choices,
        merged_limit,
        prs: seen.into_iter().map(|p| p.shown(repo)).collect(),
    })
}

fn graphql(query: &str, vars: &[(&str, &str)]) -> Vec<String> {
    let mut args: Vec<String> = ["api", "--hostname", "github.com", "graphql", "-f"]
        .map(String::from)
        .to_vec();
    args.push(format!("query={query}"));
    for (name, value) in vars {
        args.extend(["-f".into(), format!("{name}={value}")]);
    }
    args
}

/// A GraphQL answer's repository, or none when any part of it failed.
fn repository(answer: &str) -> Option<Value> {
    let mut answer: Value = serde_json::from_str(answer).ok()?;
    let whole = answer["errors"].as_array().is_none_or(Vec::is_empty);
    let repo = answer["data"]["repository"].take();
    (whole && repo.is_object()).then_some(repo)
}

/// GitHub's `2026-12-23T22:24:46Z` in milliseconds.
pub(crate) fn time(v: &Value) -> Option<u64> {
    let (date, clock) = v.as_str()?.strip_suffix('Z')?.split_once('T')?;
    let (minute, seconds) = clock.rsplit_once(':')?;
    let seconds = seconds.parse::<u64>().ok().filter(|s| *s < 61)?;
    Some(crate::said::parse_stamp(&format!("{date} {minute} UTC"))? + seconds * 1000)
}

/// An HTTP `Date`, such as `Wed, 23 Dec 2026 23:19:24 GMT`, in milliseconds.
fn http_date(s: &str) -> Option<u64> {
    const MONTHS: &str = "JanFebMarAprMayJunJulAugSepOctNovDec";
    let words: Vec<&str> = s.split_whitespace().collect();
    let [_, day, month, year, clock, "GMT"] = words[..] else {
        return None;
    };
    let month = MONTHS
        .find(month)
        .filter(|i| i % 3 == 0 && month.len() == 3)?
        / 3
        + 1;
    time(&format!("{year}-{month:02}-{day}T{clock}Z").into())
}

/// The default branch, and what the repository has deployed and released. GitHub matches an
/// environment's name in any capitals. The latest deployments name environments that the
/// repository's own list leaves out, as it does where GitHub's plan has none.
const FACTS: &str = r#"query($owner:String!,$name:String!){repository(owner:$owner,name:$name){defaultBranchRef{name target{oid}} any:deployments(first:100,orderBy:{field:CREATED_AT,direction:DESC}){totalCount nodes{environment}} production:deployments(environments:["production"],first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{databaseId commitOid createdAt latestStatus{state}}} environments(first:100){nodes{name}} latestRelease{tagName isPrerelease publishedAt tagCommit{oid}} releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){nodes{isDraft}}}}"#;

struct Facts {
    /// The earliest GitHub can have read the branch's newest commit, by its own clock.
    at: Option<u64>,
    /// The default branch and its newest commit; none in an empty repository.
    branch: Option<(String, String)>,
    /// The rest of the answer, or none when part of it couldn't be read.
    shipping: Option<Value>,
}

fn facts(repo: &str, gh: Gh) -> Option<Facts> {
    let (owner, name) = repo.split_once('/')?;
    let mut args = graphql(FACTS, &[("owner", owner), ("name", name)]);
    args.push("-i".into());
    let answer = gh(&args)?.replace("\r\n", "\n");
    let (headers, body) = answer.split_once("\n\n")?;
    let at = headers.lines().find_map(|l| {
        let (name, value) = l.split_once(':')?;
        name.eq_ignore_ascii_case("date").then_some(value)
    });
    let all: Value = serde_json::from_str(body).ok()?;
    let found = &all["data"]["repository"];
    if !found.is_object() {
        return None;
    }
    let branch = &found["defaultBranchRef"];
    let named = branch["name"]
        .as_str()
        .zip(branch["target"]["oid"].as_str());
    if named.is_none() && all["errors"].as_array().is_some_and(|e| !e.is_empty()) {
        return None;
    }
    Some(Facts {
        // The header is written once the whole answer is ready, which took no longer than a call may.
        at: at
            .and_then(http_date)
            .map(|at| at.saturating_sub(MOST_WAIT.as_millis() as u64)),
        branch: named
            .filter(|(_, tip)| is_sha(tip))
            .map(|(name, tip)| (name.into(), tip.into())),
        shipping: repository(body),
    })
}

/// A deployment environment, by its latest 30 deployments.
struct Environment {
    name: String,
    /// Its newest deployment, whatever became of it.
    newest: Option<u64>,
    /// The commit and time of its newest successful one: a failed or unfinished deployment leaves
    /// the one before it live.
    live: Option<(String, u64)>,
}

impl Environment {
    fn of(name: &str, deployments: &Value) -> Option<Environment> {
        let nodes = deployments["nodes"].as_array()?;
        let live = nodes
            .iter()
            .find(|d| d["latestStatus"]["state"] == "SUCCESS");
        Some(Environment {
            name: name.into(),
            newest: match nodes.first() {
                Some(d) => Some(d["databaseId"].as_u64()?),
                None => None,
            },
            live: match live {
                Some(d) => Some((
                    d["commitOid"].as_str().filter(|s| is_sha(s))?.into(),
                    time(&d["createdAt"])?,
                )),
                None => None,
            },
        })
    }
}

/// Every environment with its latest deployments, `production` among them when it has any.
fn environments(repo: &str, found: &Value, gh: Gh) -> Option<Vec<Environment>> {
    let listed = found["environments"]["nodes"].as_array()?;
    let used = found["any"]["nodes"].as_array()?;
    let mut names: Vec<&str> = Vec::new();
    let all = (listed.iter().map(|e| &e["name"])).chain(used.iter().map(|d| &d["environment"]));
    for name in all.filter_map(Value::as_str) {
        if !names.iter().any(|n| n.eq_ignore_ascii_case(name)) {
            names.push(name);
        }
    }
    let production = |n: &str| n.eq_ignore_ascii_case("production");
    let first = names.iter().copied().find(|n| production(n));
    let mut out = vec![];
    let known = Environment::of(first.unwrap_or("production"), &found["production"])?;
    if first.is_some() || known.newest.is_some() {
        out.push(known);
    }
    names.retain(|n| !production(n));
    if names.is_empty() {
        return Some(out);
    }
    let (owner, name) = repo.split_once('/')?;
    let vars: Vec<String> = (0..names.len()).map(|i| format!("e{i}")).collect();
    let (mut declared, mut asked) = (String::new(), String::new());
    for v in &vars {
        declared += &format!(",${v}:String!");
        asked += &format!("{v}:deployments(environments:[${v}],first:30,orderBy:{{field:CREATED_AT,direction:DESC}}){{nodes{{databaseId commitOid createdAt latestStatus{{state}}}}}} ");
    }
    let query = format!("query($owner:String!,$name:String!{declared}){{repository(owner:$owner,name:$name){{{asked}}}}}");
    let mut given = vec![("owner", owner), ("name", name)];
    given.extend(vars.iter().map(String::as_str).zip(names.iter().copied()));
    let answer = repository(&gh(&graphql(&query, &given))?)?;
    for (v, name) in vars.iter().zip(names) {
        out.push(Environment::of(name, &answer[v])?);
    }
    Some(out)
}

/// What the project last shipped, where GitHub's records point one way, and what the host can pick
/// from. None when any of it couldn't be read.
fn shipment(
    repo: &str,
    facts: &Facts,
    gh: Gh,
    kept: &Mutex<Kept>,
) -> Option<(Shipped, Vec<Choice>)> {
    let found = facts.shipping.as_ref()?;
    let deployed = found["any"]["totalCount"].as_u64()? > 0;
    let published = (found["releases"]["nodes"].as_array()?.iter()).any(|r| r["isDraft"] == false);
    let release = Some(&found["latestRelease"]).filter(|r| r["isPrerelease"] == false);
    let released_at = match release {
        Some(r) => Some(time(&r["publishedAt"])?),
        None => None,
    };
    let environments = environments(repo, found, gh)?;
    let choices = choices(repo, &environments, published, released_at, gh, kept);
    let production = environments
        .iter()
        .find(|e| e.name.eq_ignore_ascii_case("production") && e.newest.is_some());
    let shipped = match (production, release) {
        // A site and an app can ship apart, so neither answers for the other.
        (Some(_), Some(_)) => Shipped::without(State::Ask, None),
        (Some(e), None) => {
            let target = Some(Target {
                kind: Kind::Environment,
                name: Some(e.name.clone()),
            });
            match &e.live {
                Some((sha, at)) => Shipped {
                    sha: Some(sha.clone()),
                    at: Some(*at),
                    ..Shipped::without(State::Known, target)
                },
                None => Shipped::without(State::Failed, target),
            }
        }
        (None, _) if !deployed && published => {
            let target = Some(Target {
                kind: Kind::Releases,
                name: None,
            });
            let usable = release.and_then(|r| {
                let tag = r["tagName"].as_str().filter(|t| plain_tag(t))?;
                let sha = r["tagCommit"]["oid"].as_str().filter(|s| is_sha(s))?;
                Some((tag.to_string(), sha.to_string()))
            });
            match usable {
                Some((tag, sha)) => Shipped {
                    tag: Some(tag),
                    sha: Some(sha),
                    at: released_at,
                    ..Shipped::without(State::Known, target)
                },
                None => Shipped::without(State::Failed, target),
            }
        }
        _ if choices.is_empty() => Shipped::without(State::Nothing, None),
        _ => Shipped::without(State::Ask, None),
    };
    Some((shipped, choices))
}

/// What the host can pick, the recommended one first: the environment GitHub marks as production
/// when there is exactly one, else Releases. Nothing is recommended when a mark couldn't be read.
fn choices(
    repo: &str,
    environments: &[Environment],
    published: bool,
    released_at: Option<u64>,
    gh: Gh,
    kept: &Mutex<Kept>,
) -> Vec<Choice> {
    let marks: Vec<Option<bool>> = environments
        .iter()
        .map(|e| match e.newest {
            Some(id) => production_mark(repo, id, gh, kept),
            None => Some(false),
        })
        .collect();
    let read = marks.iter().all(Option::is_some);
    let one = marks.iter().filter(|m| **m == Some(true)).count() == 1;
    let mut out: Vec<Choice> = environments
        .iter()
        .zip(&marks)
        .map(|(e, mark)| Choice {
            kind: Kind::Environment,
            name: Some(e.name.clone()),
            at: e.live.as_ref().map(|(_, at)| *at),
            recommended: read && one && *mark == Some(true),
        })
        .collect();
    if published {
        let releases = Choice {
            kind: Kind::Releases,
            name: None,
            at: released_at,
            recommended: read && !one,
        };
        out.insert(0, releases);
    }
    out.sort_by_key(|c| !c.recommended);
    out
}

fn production_mark(repo: &str, deployment: u64, gh: Gh, kept: &Mutex<Kept>) -> Option<bool> {
    let key = (repo.to_string(), deployment);
    if let Some(mark) = lock(kept).marks.get(&key) {
        return Some(*mark);
    }
    let endpoint = format!("repos/{repo}/deployments/{deployment}");
    let mark = match gh(&api(endpoint, ".production_environment"))?.trim() {
        "true" => true,
        "false" => false,
        _ => return None,
    };
    lock(kept).marks.insert(key, mark);
    Some(mark)
}

/// The default branch's commits that haven't shipped.
struct Left {
    shas: HashSet<String>,
    /// When the oldest of them was made.
    oldest: Option<u64>,
    /// Whether these are all of them.
    all: bool,
}

fn compare(repo: &str, from: &str, tip: &str, gh: Gh) -> Option<Left> {
    let mut left = Left {
        shas: HashSet::new(),
        oldest: None,
        all: from == tip,
    };
    for page in 1..=COMPARE_PAGES {
        if left.all {
            break;
        }
        let answer = gh(&api(
            format!("repos/{repo}/compare/{from}...{tip}?per_page=100&page={page}"),
            "{total:.total_commits,commits:[.commits[]|{sha,at:.commit.committer.date}]}",
        ))?;
        let answer: Value = serde_json::from_str(&answer).ok()?;
        let total = answer["total"].as_u64()?;
        let commits = answer["commits"].as_array()?;
        for c in commits {
            let at = time(&c["at"])?;
            left.oldest = Some(left.oldest.map_or(at, |o| o.min(at)));
            left.shas.insert(c["sha"].as_str()?.into());
        }
        left.all = left.shas.len() as u64 >= total;
        if commits.is_empty() {
            break;
        }
    }
    Some(left)
}

/// A pull request as read, before it is shown.
struct Pull {
    number: u64,
    title: String,
    draft: bool,
    created_at: u64,
    updated_at: u64,
    merged_at: Option<u64>,
    /// Whether it has shipped; none when that isn't known, or it isn't merged.
    delivered: Option<bool>,
    merge: Option<String>,
    head: String,
    branch: String,
    body: String,
    /// What its commits say, in order.
    said: Messages,
    /// Where its commits go on after the ones read.
    more: Option<String>,
}

impl Pull {
    fn of(v: &Value) -> Option<Pull> {
        let text = |k: &str| v[k].as_str().map(String::from);
        let (said, more) = messages(&v["commits"])?;
        Some(Pull {
            number: v["number"].as_u64()?,
            title: text("title")?,
            draft: v["isDraft"].as_bool()?,
            created_at: time(&v["createdAt"])?,
            updated_at: time(&v["updatedAt"])?,
            merged_at: match &v["mergedAt"] {
                Value::Null => None,
                at => Some(time(at)?),
            },
            delivered: None,
            merge: v["mergeCommit"]["oid"].as_str().map(String::from),
            head: text("headRefOid")?,
            branch: text("headRefName")?,
            body: text("body").unwrap_or_default(),
            said,
            more,
        })
    }

    fn shown(self, repo: &str) -> ShipPr {
        let mut tasks: Vec<TaskWord> = Vec::new();
        let mut had = HashSet::new();
        // A branch such as `sam/notes-a1b2` names its task after the slash.
        let branch = self.branch.split('/').flat_map(task_words);
        let found = (self.said.words.into_iter().map(|w| (w, Place::Commit)))
            .chain(branch.map(|w| (w, Place::Branch)))
            .chain(
                task_words(&self.body)
                    .into_iter()
                    .map(|w| (w, Place::Description)),
            );
        for (id, from) in found {
            if had.insert(id.clone()) {
                tasks.push(TaskWord { id, from });
            }
        }
        ShipPr {
            number: self.number,
            title: self.title,
            url: format!("https://github.com/{repo}/pull/{}", self.number),
            draft: self.draft,
            changed_at: self.merged_at.unwrap_or(self.created_at),
            merged_at: self.merged_at,
            column: match (self.merged_at, self.delivered) {
                (None, _) => Column::Open,
                (_, Some(true)) => Column::Delivered,
                _ => Column::Merged,
            },
            unknown: match (self.merged_at, self.delivered) {
                (Some(_), None) => vec![Check::Delivered],
                _ => vec![],
            },
            tasks,
            commits_all_read: self.more.is_none(),
        }
    }
}

/// One commit of a pull request, without its words but for its subject.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Commit {
    pub sha: String,
    /// Its author time in Unix seconds; none for one no clock would write.
    pub at: Option<u64>,
    pub subject: String,
    /// The Claude Code sessions its message links to, each once.
    pub links: Vec<String>,
}

impl Commit {
    pub fn new(sha: &str, at: Option<u64>, message: &str) -> Commit {
        Commit {
            sha: sha.into(),
            at,
            subject: message.lines().next().unwrap_or("").trim().into(),
            links: session_links(message),
        }
    }
}

/// What is kept of a run of commits: their task-shaped words, and the commits.
#[derive(Debug, Clone, Default)]
struct Messages {
    words: Vec<String>,
    commits: Vec<Commit>,
}

/// What a page of commits says, and where the next page starts.
fn messages(commits: &Value) -> Option<(Messages, Option<String>)> {
    let mut said = Messages::default();
    for c in commits["nodes"].as_array()? {
        let c = &c["commit"];
        let message = c["message"].as_str()?;
        said.words.extend(task_words(message));
        let at = time(&c["authoredDate"]).map(|ms| ms / 1000);
        said.commits
            .push(Commit::new(c["oid"].as_str()?, at, message));
    }
    let more = match commits["pageInfo"]["hasNextPage"].as_bool()? {
        true => Some(commits["pageInfo"]["endCursor"].as_str()?.into()),
        false => None,
    };
    Some((said, more))
}

/// The session ids on a message's `Claude-Session:` lines, each once.
fn session_links(message: &str) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for line in message.lines() {
        let Some(link) = line.trim().strip_prefix("Claude-Session:") else {
            continue;
        };
        if let Some(id) = session_id(link.trim()) {
            if !out.contains(&id) {
                out.push(id);
            }
        }
    }
    out
}

/// The id a link to a Claude Code session ends in, such as `session_01Ab`.
pub fn session_id(link: &str) -> Option<String> {
    let (_, id) = link.rsplit_once('/')?;
    let rest = id.strip_prefix("session_")?;
    (!rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric())).then(|| id.into())
}

/// A pull request's own commits.
#[derive(Debug, Clone, PartialEq)]
pub struct PullCommits {
    pub number: u64,
    pub commits: Vec<Commit>,
}

/// The commits of project `id`'s pull requests that are open or merged since `merged` and, when
/// `updated` is given, updated since then (both in milliseconds), and whether all of those were
/// read: one with more commits than this read could fetch is left out until a later one.
pub fn commits(
    bridge: &KitchenBridge,
    id: &str,
    merged: u64,
    updated: Option<u64>,
    go: &dyn Fn() -> bool,
) -> Result<(Vec<PullCommits>, bool), BridgeError> {
    // Its own, since each read drops what it doesn't list.
    static KEPT: LazyLock<Mutex<Kept>> = LazyLock::new(Mutex::default);
    let gh = |args: &[String]| if go() { printed(args) } else { None };
    if !go() {
        return Err(stopped());
    }
    let (Some(repo), _) = repos(bridge, id)? else {
        return Ok((vec![], true));
    };
    commits_with(&repo, merged, updated, &gh, &KEPT)
}

fn commits_with(
    repo: &str,
    merged: u64,
    updated: Option<u64>,
    gh: Gh,
    kept: &Mutex<Kept>,
) -> Result<(Vec<PullCommits>, bool), BridgeError> {
    let (owner, name) = repo.split_once('/').ok_or_else(unread)?;
    let updated = updated.unwrap_or(0);
    let mut pulls: Vec<Pull> = vec![];
    let mut had = HashSet::new();
    // Open ones first, so one that merges meanwhile is in both, never in neither. A push or a
    // merge is an update, so past `from` nothing is left to find. No limit but that: later looks
    // ask only for what changed, so one passed over here would never be read.
    for (state, from) in [("OPEN", updated), ("MERGED", updated.max(merged))] {
        let query = format!("query($owner:String!,$name:String!,$after:String){{repository(owner:$owner,name:$name){{pullRequests(states:{state},first:50,after:$after,orderBy:{{field:UPDATED_AT,direction:DESC}}){{pageInfo{{hasNextPage endCursor}} nodes{{{FIELDS}}}}}}}}}");
        let mut after: Option<String> = None;
        loop {
            let mut vars = vec![("owner", owner), ("name", name)];
            vars.extend(after.as_deref().map(|a| ("after", a)));
            let (found, next) = page(&query, &vars, gh).ok_or_else(unread)?;
            let past = found.last().is_none_or(|p| p.updated_at < from);
            pulls.extend(found.into_iter().filter(|p| {
                p.updated_at >= from
                    && p.merged_at.is_none_or(|at| at >= merged)
                    && had.insert(p.number)
            }));
            if past || next.is_none() || next == after {
                break;
            }
            after = next;
        }
    }
    read_later(repo, &mut pulls, gh, kept);
    let listed = pulls.len();
    pulls.retain(|p| p.more.is_none());
    let all = pulls.len() == listed;
    let commits = |p: Pull| PullCommits {
        number: p.number,
        commits: p.said.commits,
    };
    Ok((pulls.into_iter().map(commits).collect(), all))
}

/// Every word shaped like a task id, as `referenceTokens` in `src/beadReferenceLogic.ts` finds
/// them: whole words only, never part of a path or of a longer name.
fn task_words(text: &str) -> Vec<String> {
    let b = text.as_bytes();
    let word = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'-';
    let mut out = vec![];
    let mut i = 0;
    while i < b.len() {
        if !word(b[i]) {
            i += 1;
            continue;
        }
        let start = i;
        while i < b.len() && word(b[i]) {
            i += 1;
        }
        let core = &text[start..i];
        while b.get(i) == Some(&b'.') && b.get(i + 1).is_some_and(u8::is_ascii_digit) {
            i += 1;
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
        }
        let inside = start > 0 && matches!(b[start - 1], b'.' | b'/');
        let goes_on = b.get(i).is_some_and(|c| word(*c))
            || (b.get(i) == Some(&b'.') && b.get(i + 1).is_some_and(u8::is_ascii_alphanumeric));
        let shaped = b[start].is_ascii_alphanumeric()
            && core.rsplit_once('-').is_some_and(|(_, last)| {
                !last.is_empty() && last.bytes().all(|c| c.is_ascii_alphanumeric())
            });
        if shaped && !inside && !goes_on {
            out.push(text[start..i].into());
        }
    }
    out
}

const FIELDS: &str = "number title body isDraft createdAt updatedAt mergedAt headRefName headRefOid mergeCommit{oid} commits(first:100){pageInfo{hasNextPage endCursor} nodes{commit{oid authoredDate message}}}";

/// One page of 50 pull requests from a query, and where the next starts.
fn page(query: &str, vars: &[(&str, &str)], gh: Gh) -> Option<(Vec<Pull>, Option<String>)> {
    let found = repository(&gh(&graphql(query, vars))?)?;
    let found = &found["pullRequests"];
    let pulls = found["nodes"].as_array()?.iter().map(Pull::of);
    let next = match found["pageInfo"]["hasNextPage"].as_bool()? {
        true => Some(found["pageInfo"]["endCursor"].as_str()?.into()),
        false => None,
    };
    Some((pulls.collect::<Option<_>>()?, next))
}

/// Every open pull request.
fn open(repo: &str, gh: Gh) -> Result<Vec<Pull>, BridgeError> {
    let (owner, name) = repo.split_once('/').ok_or_else(unread)?;
    let query = format!("query($owner:String!,$name:String!,$after:String){{repository(owner:$owner,name:$name){{pullRequests(states:OPEN,first:50,after:$after,orderBy:{{field:CREATED_AT,direction:DESC}}){{pageInfo{{hasNextPage endCursor}} nodes{{{FIELDS}}}}}}}}}");
    let mut out: Vec<Pull> = vec![];
    let mut had = HashSet::new();
    let mut after: Option<String> = None;
    loop {
        let mut vars = vec![("owner", owner), ("name", name)];
        vars.extend(after.as_deref().map(|a| ("after", a)));
        let (pulls, next) = page(&query, &vars, gh).ok_or_else(unread)?;
        out.extend(pulls.into_iter().filter(|p| had.insert(p.number)));
        if next.is_none() || next == after {
            return Ok(out);
        }
        after = next;
    }
}

/// Pull requests merged into the default branch, by last update, and the limit that cut them off
/// if one did. `asked` is the earliest GitHub can have named the branch's newest commit: one merged
/// from then on may be missing from the comparison without having shipped.
fn merged(
    repo: &str,
    base: &str,
    left: Option<&Left>,
    asked: Option<u64>,
    gh: Gh,
) -> Result<(Vec<Pull>, Option<usize>), BridgeError> {
    let (owner, name) = repo.split_once('/').ok_or_else(unread)?;
    let query = format!("query($owner:String!,$name:String!,$base:String!,$after:String){{repository(owner:$owner,name:$name){{pullRequests(states:MERGED,baseRefName:$base,first:50,after:$after,orderBy:{{field:UPDATED_AT,direction:DESC}}){{pageInfo{{hasNextPage endCursor}} nodes{{{FIELDS}}}}}}}}}");
    let limit = left.map_or(MOST_UNSHIPPED, |_| MOST_MERGED);
    let shipped = |p: &Pull| -> Option<bool> {
        let left = left?;
        let sha = p.merge.as_ref()?;
        if left.shas.contains(sha) {
            return Some(false);
        }
        (p.merged_at? < asked? && left.all).then_some(true)
    };
    let mut out: Vec<Pull> = vec![];
    let mut had = HashSet::new();
    let mut after: Option<String> = None;
    let mut pages = 0;
    loop {
        let mut vars = vec![("owner", owner), ("name", name), ("base", base)];
        vars.extend(after.as_deref().map(|a| ("after", a)));
        let (pulls, next) = page(&query, &vars, gh).ok_or_else(unread)?;
        let last = pulls.last().map(|p| p.updated_at);
        for mut p in pulls {
            p.delivered = shipped(&p);
            if had.insert(p.number) {
                out.push(p);
            }
        }
        if next.is_none() || next == after {
            return Ok((out, None));
        }
        // A pull request's last update is never before its merge. So past the oldest commit that
        // hasn't shipped, no unshipped one is left to find; and past the merge of the 100th newest
        // delivered one, none that would show in its place.
        let past = left.is_some_and(|l| {
            l.oldest
                .is_none_or(|oldest| last.is_some_and(|at| at < oldest))
        });
        let mut delivered: Vec<_> = (out.iter().filter(|p| p.delivered == Some(true)))
            .map(|p| p.merged_at)
            .collect();
        delivered.sort_by_key(|at| std::cmp::Reverse(*at));
        let full = (delivered.get(MOST_DELIVERED - 1)).is_some_and(|at| *at >= last);
        if past && full {
            return Ok((out, None));
        }
        // By pages read, not by what was kept: one updated between two pages is in both.
        pages += 1;
        if pages * PAGE >= limit {
            return Ok((out, Some(limit)));
        }
        after = next;
    }
}

/// Read the commits past the first page of the pull requests that have more, once for each head.
fn read_later(repo: &str, pulls: &mut [Pull], gh: Gh, kept: &Mutex<Kept>) {
    let key = |p: &Pull| (repo.to_string(), p.number, p.head.clone());
    let long: HashSet<_> = pulls.iter().filter(|p| p.more.is_some()).map(key).collect();
    lock(kept)
        .later
        .retain(|k, _| k.0 != repo || long.contains(k));
    let known = |k: &(String, u64, String)| lock(kept).later.get(k).cloned();
    let mut reads = 0;
    for p in pulls.iter_mut().filter(|p| p.more.is_some()) {
        let k = key(p);
        let mut rest = known(&k);
        if rest.is_none() && reads < LONG_AT_ONCE {
            reads += 1;
            rest = later(repo, p, gh);
            if let Some(rest) = &rest {
                lock(kept).later.insert(k, rest.clone());
            }
        }
        if let Some(rest) = rest {
            p.said.words.extend(rest.words);
            p.said.commits.extend(rest.commits);
            p.more = None;
        }
    }
}

/// What a pull request's commits after its first page say. None when any page
/// fails, or commits were pushed since, which the next read starts over.
fn later(repo: &str, p: &Pull, gh: Gh) -> Option<Messages> {
    const QUERY: &str = "query($owner:String!,$name:String!,$after:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid commits(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{commit{oid authoredDate message}}}}}}";
    let (owner, name) = repo.split_once('/')?;
    let mut after = p.more.clone();
    let mut out = Messages::default();
    while let Some(from) = after {
        let vars = [("owner", owner), ("name", name), ("after", from.as_str())];
        let mut args = graphql(QUERY, &vars);
        // `-F` sends a number; GitHub refuses one sent as text.
        args.extend(["-F".into(), format!("number={}", p.number)]);
        let found = repository(&gh(&args)?)?;
        let found = &found["pullRequest"];
        if found["headRefOid"] != p.head.as_str() {
            return None;
        }
        let (said, more) = messages(&found["commits"])?;
        if more.as_ref() == Some(&from) {
            return None;
        }
        out.words.extend(said.words);
        out.commits.extend(said.commits);
        after = more;
    }
    Some(out)
}

#[cfg(test)]
mod tests;
