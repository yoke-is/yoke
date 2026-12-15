//! Starter CI: a test-and-build GitHub Actions workflow that Yoke proposes for a project's
//! GitHub repo. The person sees the whole file first (`plan`); only their Open pull request
//! click writes anything (`open`), and then only to a new branch and a pull request in their
//! repo, through their own `gh` sign-in. Nothing lands on the default branch until they merge
//! it. Close pull request (`close`) is the undo. Each attempt is logged in `starter-ci.jsonl`.
use crate::store::Store;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Write;

pub const PATH: &str = ".github/workflows/yoke-ci.yml";
pub const BRANCH: &str = "yoke/starter-ci";
const LOG: &str = "starter-ci.jsonl";
const TITLE: &str = "Add a starter CI workflow (test and build)";

/// Files that tell what kind of project this is, as `detect` reads them.
pub const MARKERS: [&str; 13] = [
    "package.json",
    ".yarnrc.yml",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "Cargo.toml",
    "src-tauri/tauri.conf.json",
    "src-tauri/Cargo.toml",
    "Package.swift",
    "go.mod",
    "pyproject.toml",
    "requirements.txt",
    PATH,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Tauri,
    Swift,
    Node,
    Rust,
    Go,
    Python,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Plan {
    pub repo: String,
    pub path: String,
    pub kind: Kind,
    /// The runner the workflow asks for: `macos-latest` for a Mac app, else `ubuntu-latest`.
    pub runner: String,
    pub content: String,
    /// sha256 of `repo` and `content`: `open` writes only the file the person saw, to the repo
    /// they saw.
    pub digest: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Opened {
        repo: String,
        pr: u64,
        url: String,
    },
    Closed {
        repo: String,
        pr: u64,
    },
    /// The person merged it on GitHub.
    Merged {
        repo: String,
        pr: u64,
    },
    Refused {
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub at: i64,
    pub project: String,
    /// `open` or `close`.
    pub action: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// How to undo it, for a pull request that was opened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo: Option<String>,
    /// A Terminal command the refusal asks the person to run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

fn script(pkg: &Value, name: &str) -> bool {
    pkg["scripts"][name]
        .as_str()
        // npm init's placeholder test fails on purpose; it isn't a test suite.
        .is_some_and(|s| !s.trim().is_empty() && !s.contains("no test specified"))
}

/// Package manager steps for a Node project: (setup-node cache, install, run prefix). pnpm and
/// yarn come from corepack after setup-node, so setup-node can't cache them.
fn node_tool(has: &dyn Fn(&str) -> bool) -> (&'static str, &'static str, &'static str) {
    if has("pnpm-lock.yaml") {
        (
            "",
            "corepack enable && pnpm install --frozen-lockfile",
            "pnpm",
        )
    } else if has("yarn.lock") && has(".yarnrc.yml") {
        // Yarn 2+ (it has a .yarnrc.yml) refuses Yarn 1's --frozen-lockfile.
        ("", "corepack enable && yarn install --immutable", "yarn")
    } else if has("yarn.lock") {
        (
            "",
            "corepack enable && yarn install --frozen-lockfile",
            "yarn",
        )
    } else if has("package-lock.json") {
        ("npm", "npm ci", "npm run")
    } else {
        ("", "npm install", "npm run")
    }
}

fn node_steps(has: &dyn Fn(&str) -> bool, pkg: &Value) -> Vec<String> {
    let (cache, install, run) = node_tool(has);
    let mut setup =
        "      - uses: actions/setup-node@v4\n        with:\n          node-version: lts/*\n"
            .to_string();
    if !cache.is_empty() {
        setup.push_str(&format!("          cache: {cache}\n"));
    }
    let mut out = vec![setup, format!("      - run: {install}\n")];
    if script(pkg, "test") {
        out.push(format!("      - run: {run} test\n"));
    }
    if script(pkg, "build") {
        out.push(format!("      - run: {run} build\n"));
    }
    out
}

/// What kind of project the folder holds, from its marker files (`has`) and `package.json`.
pub fn detect(has: &dyn Fn(&str) -> bool, package_json: Option<&str>) -> Option<Kind> {
    let pkg = package_json.and_then(|s| serde_json::from_str::<Value>(s).ok());
    if has("src-tauri/tauri.conf.json") && has("src-tauri/Cargo.toml") {
        Some(Kind::Tauri)
    } else if has("Package.swift") {
        Some(Kind::Swift)
    } else if pkg
        .as_ref()
        .is_some_and(|p| script(p, "test") || script(p, "build"))
    {
        Some(Kind::Node)
    } else if has("Cargo.toml") {
        Some(Kind::Rust)
    } else if has("go.mod") {
        Some(Kind::Go)
    } else if has("pyproject.toml") || has("requirements.txt") {
        Some(Kind::Python)
    } else {
        None
    }
}

/// The workflow file for `kind`. A Mac app runs on `macos-latest` (about 10x the minutes of
/// Linux on a private repo); everything else on `ubuntu-latest`.
pub fn workflow(kind: Kind, has: &dyn Fn(&str) -> bool, package_json: Option<&str>) -> String {
    let pkg = package_json
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
        .unwrap_or(Value::Null);
    let runner = runner(kind);
    let mut steps = vec!["      - uses: actions/checkout@v4\n".to_string()];
    match kind {
        Kind::Tauri => {
            if package_json.is_some() {
                steps.extend(node_steps(has, &pkg));
            }
            steps.push("      - run: cargo test --manifest-path src-tauri/Cargo.toml\n".into());
        }
        Kind::Swift => {
            steps.push("      - run: swift build\n".into());
            steps.push("      - run: swift test\n".into());
        }
        Kind::Node => steps.extend(node_steps(has, &pkg)),
        Kind::Rust => {
            steps.push("      - run: cargo build\n".into());
            steps.push("      - run: cargo test\n".into());
        }
        Kind::Go => {
            steps.push("      - uses: actions/setup-go@v5\n        with:\n          go-version-file: go.mod\n".into());
            steps.push("      - run: go build ./...\n".into());
            steps.push("      - run: go test ./...\n".into());
        }
        Kind::Python => {
            steps.push("      - uses: actions/setup-python@v5\n        with:\n          python-version: \"3.x\"\n".into());
            steps.push(if has("pyproject.toml") {
                "      - run: pip install . pytest\n".into()
            } else {
                "      - run: pip install -r requirements.txt pytest\n".into()
            });
            steps.push("      - run: python -m pytest\n".into());
        }
    }
    format!(
        "# Starter CI from Yoke: runs this project's tests and build on every push and pull request,\n\
         # on GitHub's runners and your account's Actions minutes. Edit it freely.\n\
         name: CI\n\
         on:\n  push:\n  pull_request:\n\
         permissions:\n  contents: read\n\
         concurrency:\n  group: ci-${{{{ github.ref }}}}\n  cancel-in-progress: true\n\
         jobs:\n  test-and-build:\n    runs-on: {runner}\n    steps:\n{}",
        steps.concat()
    )
}

fn runner(kind: Kind) -> &'static str {
    match kind {
        Kind::Tauri | Kind::Swift => "macos-latest",
        _ => "ubuntu-latest",
    }
}

/// sha256 of the repo and the file together, so a click opens the pull request only in the repo
/// the person was shown: if the project's origin changes in between, the digests differ.
pub fn digest(repo: &str, content: &str) -> String {
    let mut h = Sha256::new();
    h.update(repo.as_bytes());
    h.update([0]);
    h.update(content.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// The workflow Yoke would propose for `repo`, or why it can't.
pub fn plan(
    repo: Option<&str>,
    has: &dyn Fn(&str) -> bool,
    package_json: Option<&str>,
) -> Result<Plan, String> {
    let repo = repo.ok_or("Starter CI needs the project's origin on GitHub.com.")?;
    if has(PATH) {
        return Err(format!("This project already has {PATH}."));
    }
    let kind = detect(has, package_json).ok_or(
        "Yoke couldn't tell how this project builds and tests (no package.json scripts, Cargo.toml, Package.swift, go.mod or pyproject.toml).",
    )?;
    let content = workflow(kind, has, package_json);
    Ok(Plan {
        repo: repo.into(),
        path: PATH.into(),
        kind,
        runner: runner(kind).into(),
        digest: digest(repo, &content),
        content,
    })
}

/// Runs `gh` with these arguments in the project's folder: Ok(stdout), or Err(what gh said).
pub type Gh<'a> = &'a dyn Fn(&[&str]) -> Result<String, String>;

fn json(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or(Value::Null)
}

/// Why GitHub refused, in words a person can act on (never gh's raw output).
/// Said when GitHub CLI's sign-in can't write workflow files; the log carries `SCOPE_COMMAND`
/// with it, which the Deploy tab shows with a copy button.
pub const NO_WORKFLOW_SCOPE: &str = "GitHub refused to add a workflow file: GitHub CLI's sign-in lacks the workflow permission. Run this in Terminal, then try again.";
pub const SCOPE_COMMAND: &str = "gh auth refresh -h github.com -s workflow";

fn why(step: &str, err: &str) -> String {
    if err.contains("workflow` scope") || err.contains("workflow scope") {
        NO_WORKFLOW_SCOPE.into()
    } else if err.contains("Reference already exists") {
        "An earlier starter-CI pull request from Yoke may still be open in the repo. Close it, or delete its branch, on GitHub, then try again.".into()
    } else if err.contains("HTTP 403") || err.contains("HTTP 404") {
        format!("GitHub refused to {step}. Check that your GitHub sign-in can push to this repo.")
    } else {
        format!("Couldn't {step}. Check the GitHub sign-in and try again.")
    }
}

fn already(on: &str) -> String {
    format!("This project already has {PATH} on {on}.")
}

/// Whether the workflow file is already in the repo on GitHub (`at` a branch, else the default
/// branch). Unknown (GitHub didn't answer) counts as no: `open` checks again before writing.
pub fn on_github(gh: Gh, repo: &str, at: Option<&str>) -> bool {
    let path = match at {
        Some(b) => format!("repos/{repo}/contents/{PATH}?ref={}", encode(b)),
        None => format!("repos/{repo}/contents/{PATH}"),
    };
    gh(&["api", &path, "--jq", ".path"]).is_ok_and(|p| p.trim() == PATH)
}

/// The plan, unless the file is already on GitHub's default branch.
pub fn plan_on_github(gh: Gh, found: &Found) -> Result<Plan, String> {
    let plan = found.plan()?;
    if on_github(gh, &plan.repo, None) {
        return Err(already("GitHub"));
    }
    Ok(plan)
}

/// How many open pull requests come from Yoke's branch, if GitHub says.
fn open_prs(gh: Gh, repo: &str) -> Option<usize> {
    let owner = repo.split('/').next().unwrap_or_default();
    gh(&[
        "api",
        &format!(
            "repos/{repo}/pulls?state=open&head={owner}:{}",
            encode(BRANCH)
        ),
        "--jq",
        "length",
    ])
    .ok()?
    .trim()
    .parse()
    .ok()
}

/// Whether the branch's newest commit is the one Yoke wrote (its message is `TITLE`).
fn yokes_own(gh: Gh, repo: &str) -> bool {
    gh(&[
        "api",
        &format!("repos/{repo}/commits/{BRANCH}"),
        "--jq",
        ".commit.message",
    ])
    .is_ok_and(|m| m.trim() == TITLE)
}

/// Percent-encodes a query value (a branch name can hold `#`, `&`, `+` or `?`).
fn encode(v: &str) -> String {
    v.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// What happened on GitHub to the pull request Yoke opened: merged or closed there, or None
/// while it is still open (or GitHub can't say).
pub fn settled(gh: Gh, repo: &str, pr: u64) -> Option<Outcome> {
    let state = gh(&[
        "api",
        &format!("repos/{repo}/pulls/{pr}"),
        "--jq",
        "[.state, .merged] | @tsv",
    ])
    .ok()?;
    let (repo, pr) = (repo.to_string(), pr);
    match state.trim() {
        "closed\ttrue" => Some(Outcome::Merged { repo, pr }),
        "closed\tfalse" => Some(Outcome::Closed { repo, pr }),
        _ => None,
    }
}

/// Open the pull request with exactly the file the person was shown (`seen` is its digest).
pub fn open(gh: Gh, plan: &Plan, seen: &str) -> Outcome {
    let refused = |reason: String| Outcome::Refused { reason };
    if plan.digest != seen {
        return refused("The proposed workflow changed since it was shown. Look at it again before opening the pull request.".into());
    }
    let repo = &plan.repo;
    let base = match gh(&["api", &format!("repos/{repo}"), "--jq", ".default_branch"]) {
        Ok(b) if !b.trim().is_empty() => b.trim().to_string(),
        Ok(_) => return refused("Couldn't read the repo's default branch.".into()),
        Err(e) => return refused(why("read the repo", &e)),
    };
    if on_github(gh, repo, Some(&base)) {
        return refused(already(&base));
    }
    let sha = match gh(&[
        "api",
        &format!("repos/{repo}/git/ref/heads/{base}"),
        "--jq",
        ".object.sha",
    ]) {
        Ok(s) if !s.trim().is_empty() => s.trim().to_string(),
        Ok(_) => return refused(format!("Couldn't read the head of {base}.")),
        Err(e) => return refused(why(&format!("read the head of {base}"), &e)),
    };
    let create = || {
        gh(&[
            "api",
            "-X",
            "POST",
            &format!("repos/{repo}/git/refs"),
            "-f",
            &format!("ref=refs/heads/{BRANCH}"),
            "-f",
            &format!("sha={sha}"),
        ])
    };
    let delete_branch = || {
        gh(&[
            "api",
            "-X",
            "DELETE",
            &format!("repos/{repo}/git/refs/heads/{BRANCH}"),
        ])
        .is_ok()
    };
    let mut made = create();
    // A branch left from an earlier proposal that was closed or merged on GitHub, with no open
    // pull request and still only Yoke's own commit on top: take it back and start again. A
    // branch with an open pull request, or with someone's commits on it, is left alone.
    if made
        .as_ref()
        .is_err_and(|e| e.contains("Reference already exists"))
        && open_prs(gh, repo) == Some(0)
        && yokes_own(gh, repo)
        && delete_branch()
    {
        made = create();
    }
    if let Err(e) = made {
        return refused(why("create a branch", &e));
    }
    let content = base64::engine::general_purpose::STANDARD.encode(&plan.content);
    if let Err(e) = gh(&[
        "api",
        "-X",
        "PUT",
        &format!("repos/{repo}/contents/{}", plan.path),
        "-f",
        &format!("message={TITLE}"),
        "-f",
        &format!("content={content}"),
        "-f",
        &format!("branch={BRANCH}"),
    ]) {
        let _ = delete_branch();
        return refused(why("add the workflow file", &e));
    }
    let body = format!(
        "Adds `{}`: runs this project's tests and build on every push and pull request, on `{}` with your account's GitHub Actions minutes. Proposed from Yoke's Deploy tab; nothing runs until this is merged.",
        plan.path, plan.runner
    );
    match gh(&[
        "api",
        "-X",
        "POST",
        &format!("repos/{repo}/pulls"),
        "-f",
        &format!("title={TITLE}"),
        "-f",
        &format!("head={BRANCH}"),
        "-f",
        &format!("base={base}"),
        "-f",
        &format!("body={body}"),
    ])
    .map(|s| json(&s))
    {
        Ok(v) => match (v["number"].as_u64(), v["html_url"].as_str()) {
            (Some(pr), Some(url)) => Outcome::Opened {
                repo: repo.clone(),
                pr,
                url: url.into(),
            },
            _ => {
                // Without its number the pull request can't be undone from here, so take it back.
                refused(if delete_branch() {
                    "GitHub didn't confirm the pull request, so Yoke took its branch back. Try again.".into()
                } else {
                    "GitHub didn't confirm the pull request. Look for it in the repo's pull requests before trying again.".into()
                })
            }
        },
        Err(e) => {
            let _ = delete_branch();
            refused(why("open the pull request", &e))
        }
    }
}

/// Undo `open`: close the pull request and delete its branch. A merged one isn't undone here.
pub fn close(gh: Gh, repo: &str, pr: u64) -> Outcome {
    match settled(gh, repo, pr) {
        Some(Outcome::Merged { .. }) => {
            return Outcome::Refused {
                reason: format!("Pull request #{pr} is already merged. Remove {PATH} in a new pull request to undo it."),
            }
        }
        Some(_) => {}
        None => {
            if let Err(e) = gh(&[
                "api",
                "-X",
                "PATCH",
                &format!("repos/{repo}/pulls/{pr}"),
                "-f",
                "state=closed",
            ]) {
                return Outcome::Refused {
                    reason: why("close the pull request", &e),
                };
            }
        }
    }
    // Gone already is fine: the branch only held the proposal. A branch someone pushed
    // commits to is theirs now and stays, as it does when `open` finds one left over.
    if yokes_own(gh, repo) {
        let _ = gh(&[
            "api",
            "-X",
            "DELETE",
            &format!("repos/{repo}/git/refs/heads/{BRANCH}"),
        ]);
    }
    Outcome::Closed {
        repo: repo.into(),
        pr,
    }
}

pub fn log(store: &Store, project: &str, action: &str, outcome: &Outcome, at: i64) -> Entry {
    let (repo, pr, url) = match outcome {
        Outcome::Opened { repo, pr, url } => (Some(repo.clone()), Some(*pr), Some(url.clone())),
        Outcome::Closed { repo, pr } | Outcome::Merged { repo, pr } => {
            (Some(repo.clone()), Some(*pr), None)
        }
        Outcome::Refused { .. } => (None, None, None),
    };
    let entry = Entry {
        at,
        project: project.into(),
        action: action.into(),
        ok: !matches!(outcome, Outcome::Refused { .. }),
        repo,
        pr,
        url,
        reason: match outcome {
            Outcome::Refused { reason } => Some(reason.clone()),
            _ => None,
        },
        undo: matches!(outcome, Outcome::Opened { .. }).then(|| "close the pull request".into()),
        command: matches!(outcome, Outcome::Refused { reason } if reason == NO_WORKFLOW_SCOPE)
            .then(|| SCOPE_COMMAND.into()),
    };
    let _g = store.lock();
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))
    {
        let _ = writeln!(f, "{}", serde_json::to_string(&entry).unwrap_or_default());
    }
    entry
}

/// The project's open starter-CI pull request, as Yoke last left it: its newest successful
/// open, unless a close (Yoke's, or one `settled` found on GitHub) or a merge came after it.
pub fn pending(store: &Store, project: &str) -> Option<Entry> {
    let text = std::fs::read_to_string(store.dir().join(LOG)).unwrap_or_default();
    let last = text
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
        .find(|e| e.project == project && e.ok)?;
    (last.action == "open").then_some(last)
}

/// What `plan` needs from a project's folder.
pub struct Found {
    /// `owner/name` of its GitHub.com origin.
    pub repo: Option<String>,
    /// Which of `MARKERS` it has.
    pub files: Vec<String>,
    pub package_json: Option<String>,
}

impl Found {
    pub fn plan(&self) -> Result<Plan, String> {
        plan(
            self.repo.as_deref(),
            &|f| self.files.iter().any(|x| x == f),
            self.package_json.as_deref(),
        )
    }
}

/// Reads the project's marker files, `package.json` and GitHub origin through the bridge, so a
/// project on another Mac works the same way.
pub fn read_project(
    bridge: &crate::bridge::KitchenBridge,
    project: &crate::store::Project,
) -> Result<Found, String> {
    use crate::quote::sh_quote;
    let cwd = sh_quote(&project.folder);
    let list = MARKERS.map(sh_quote).join(" ");
    // Only files git tracks count (an ignored lockfile isn't in the repo CI checks out), and
    // links (mode 120000) are skipped: a linked package.json could point anywhere on that Mac.
    let script = format!(
        "cd {cwd} || exit 1; git remote get-url origin 2>/dev/null; echo '--yoke--'; git ls-files -s -- {list} | awk '$1 != \"120000\" {{ print $4 }}'; echo '--yoke--'; git ls-files --error-unmatch package.json >/dev/null 2>&1 && [ -f package.json ] && [ ! -L package.json ] && head -c 1048576 package.json; exit 0"
    );
    let out = bridge
        .run_script(&project.kitchen.host, &script)
        .map_err(|_| "Couldn't read the project's folder.".to_string())?;
    if !out.success() {
        return Err("Couldn't read the project's folder.".into());
    }
    Ok(found(&out.stdout))
}

/// Parses `read_project`'s script output: origin, then marker files, then `package.json`,
/// separated by `--yoke--` lines.
fn found(stdout: &str) -> Found {
    let mut parts = stdout.splitn(3, "--yoke--\n");
    let remote = parts.next().unwrap_or("").trim();
    let files = parts
        .next()
        .unwrap_or("")
        .lines()
        .map(str::to_string)
        .collect();
    let package_json = parts
        .next()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    Found {
        repo: crate::deploy::github_repo(remote),
        files,
        package_json,
    }
}

/// `gh` on the project's Mac, in its folder, always against github.com.
pub fn gh_on<'a>(
    bridge: &'a crate::bridge::KitchenBridge,
    project: &'a crate::store::Project,
) -> impl Fn(&[&str]) -> Result<String, String> + 'a {
    move |args: &[&str]| {
        let mut argv = vec!["gh"];
        if args.first() == Some(&"api") {
            argv.extend(["api", "--hostname", "github.com"]);
            argv.extend(&args[1..]);
        } else {
            argv.extend(args);
        }
        let script = format!(
            "cd {} && {}",
            crate::quote::sh_quote(&project.folder),
            crate::quote::sh_join(&argv)
        );
        match bridge.run_script(&project.kitchen.host, &script) {
            Ok(o) if o.success() => Ok(o.stdout),
            Ok(o) => Err(format!("{}\n{}", o.stderr, o.stdout)),
            Err(e) => Err(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn files(list: &'static [&'static str]) -> impl Fn(&str) -> bool {
        move |f| list.contains(&f)
    }
    const PKG: &str = r#"{"scripts":{"test":"vitest run","build":"vite build"}}"#;

    #[test]
    fn a_tauri_app_runs_on_macos_with_its_node_and_rust_tests() {
        let has = files(&[
            "package.json",
            "package-lock.json",
            "src-tauri/tauri.conf.json",
            "src-tauri/Cargo.toml",
        ]);
        let p = plan(Some("o/r"), &has, Some(PKG)).unwrap();
        assert_eq!(p.kind, Kind::Tauri);
        assert!(p.content.contains("runs-on: macos-latest"));
        for step in [
            "npm ci",
            "npm run test",
            "npm run build",
            "cargo test --manifest-path src-tauri/Cargo.toml",
        ] {
            assert!(p.content.contains(step), "{step} in\n{}", p.content);
        }
    }

    #[test]
    fn each_kind_gets_its_runner_and_commands() {
        type Case = (
            &'static [&'static str],
            Option<&'static str>,
            Kind,
            &'static str,
            &'static str,
        );
        let cases: [Case; 6] = [
            (
                &["Package.swift"],
                None,
                Kind::Swift,
                "macos-latest",
                "swift test",
            ),
            (
                &["package.json", "pnpm-lock.yaml"],
                Some(PKG),
                Kind::Node,
                "ubuntu-latest",
                "pnpm install --frozen-lockfile",
            ),
            (
                &["package.json", "yarn.lock"],
                Some(PKG),
                Kind::Node,
                "ubuntu-latest",
                "yarn test",
            ),
            (
                &["Cargo.toml"],
                None,
                Kind::Rust,
                "ubuntu-latest",
                "cargo test",
            ),
            (
                &["go.mod"],
                None,
                Kind::Go,
                "ubuntu-latest",
                "go test ./...",
            ),
            (
                &["requirements.txt"],
                None,
                Kind::Python,
                "ubuntu-latest",
                "pip install -r requirements.txt pytest",
            ),
        ];
        for (list, pkg, kind, runner, step) in cases {
            let p = plan(Some("o/r"), &files(list), pkg).unwrap();
            assert_eq!((p.kind, p.runner.as_str()), (kind, runner), "{list:?}");
            assert!(
                p.content.contains(step),
                "{step} for {list:?} in\n{}",
                p.content
            );
        }
    }

    #[test]
    fn pnpm_and_yarn_get_no_setup_node_cache_since_corepack_installs_them_later() {
        for lock in ["pnpm-lock.yaml", "yarn.lock"] {
            let list: &'static [&'static str] = if lock == "yarn.lock" {
                &["package.json", "yarn.lock"]
            } else {
                &["package.json", "pnpm-lock.yaml"]
            };
            let p = plan(Some("o/r"), &files(list), Some(PKG)).unwrap();
            assert!(!p.content.contains("cache:"), "{lock}:\n{}", p.content);
            assert!(p.content.contains("--frozen-lockfile"), "{lock}");
        }
    }

    #[test]
    fn npms_placeholder_test_is_not_a_test_suite() {
        let pkg = r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}"#;
        let has = files(&["package.json"]);
        assert_eq!(detect(&has, Some(pkg)), None);
        let has = files(&["package.json", "Cargo.toml"]);
        let p = plan(Some("o/r"), &has, Some(pkg)).unwrap();
        assert_eq!(p.kind, Kind::Rust);
        assert!(!p.content.contains("npm"));
    }

    #[test]
    fn no_plan_without_a_github_repo_a_known_build_or_when_the_file_exists() {
        assert!(plan(None, &files(&["Cargo.toml"]), None).is_err());
        assert!(plan(Some("o/r"), &files(&["README.md"]), None).is_err());
        let err = plan(Some("o/r"), &files(&["Cargo.toml", PATH]), None).unwrap_err();
        assert!(err.contains("already has"), "{err}");
    }

    #[test]
    fn reads_the_origin_marker_files_and_package_json_from_the_script_output() {
        let f = found("git@github.com:hooli/search.git\n--yoke--\npackage.json\nCargo.toml\n--yoke--\n{\"scripts\":{\"test\":\"vitest\"}}");
        assert_eq!(f.repo.as_deref(), Some("hooli/search"));
        assert_eq!(f.files, vec!["package.json", "Cargo.toml"]);
        assert_eq!(f.plan().unwrap().kind, Kind::Node);
        let none = found("\n--yoke--\nCargo.toml\n--yoke--\n");
        assert_eq!((none.repo, none.package_json), (None, None));
    }

    #[test]
    fn the_workflow_only_reads_the_repo() {
        let p = plan(Some("o/r"), &files(&["go.mod"]), None).unwrap();
        assert!(p.content.contains("permissions:\n  contents: read\n"));
        assert!(
            p.content.contains("group: ci-${{ github.ref }}"),
            "{}",
            p.content
        );
    }

    /// A fake gh: answers by the endpoint in the call, records every call.
    type Answer = Box<dyn Fn(&[&str]) -> Result<String, String>>;
    struct Fake {
        calls: RefCell<Vec<Vec<String>>>,
        answer: Answer,
    }
    impl Fake {
        fn new(answer: impl Fn(&[&str]) -> Result<String, String> + 'static) -> Self {
            Fake {
                calls: RefCell::new(Vec::new()),
                answer: Box::new(answer),
            }
        }
        fn gh(&self, a: &[&str]) -> Result<String, String> {
            self.calls
                .borrow_mut()
                .push(a.iter().map(|s| s.to_string()).collect());
            (self.answer)(a)
        }
        fn wrote(&self, method: &str) -> Vec<String> {
            self.calls
                .borrow()
                .iter()
                .filter(|c| c.get(1).map(String::as_str) == Some("-X") && c[2] == method)
                .map(|c| c[3].clone())
                .collect()
        }
    }
    fn github(a: &[&str]) -> Result<String, String> {
        let ep = a
            .iter()
            .find(|s| s.starts_with("repos/"))
            .copied()
            .unwrap_or("");
        Ok(match ep {
            "repos/o/r" => "main\n".into(),
            "repos/o/r/git/ref/heads/main" => "abc123\n".into(),
            "repos/o/r/pulls" => {
                r#"{"number":7,"html_url":"https://github.com/o/r/pull/7"}"#.into()
            }
            _ => "{}".into(),
        })
    }
    fn sample() -> Plan {
        plan(Some("o/r"), &files(&["Cargo.toml"]), None).unwrap()
    }

    #[test]
    fn open_writes_the_shown_file_to_a_new_branch_and_opens_a_pull_request() {
        let p = sample();
        let fake = Fake::new(github);
        let out = open(&|a| fake.gh(a), &p, &p.digest);
        assert_eq!(
            out,
            Outcome::Opened {
                repo: "o/r".into(),
                pr: 7,
                url: "https://github.com/o/r/pull/7".into()
            }
        );
        let calls = fake.calls.borrow();
        let put = calls
            .iter()
            .find(|c| c.contains(&"PUT".to_string()))
            .unwrap();
        let sent = put.iter().find_map(|s| s.strip_prefix("content=")).unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(sent)
            .unwrap();
        assert_eq!(String::from_utf8(decoded).unwrap(), p.content);
        assert!(put.contains(&format!("branch={BRANCH}")));
        assert!(calls.iter().any(|c| c.contains(&"base=main".to_string())));
        assert!(fake
            .wrote("POST")
            .contains(&"repos/o/r/git/refs".to_string()));
        assert!(fake.wrote("DELETE").is_empty());
    }

    #[test]
    fn open_refuses_a_file_other_than_the_one_shown_before_touching_github() {
        let p = sample();
        let fake = Fake::new(github);
        let out = open(&|a| fake.gh(a), &p, &digest("o/r", "something else"));
        assert!(matches!(out, Outcome::Refused { .. }));
        assert!(fake.calls.borrow().is_empty());
    }

    #[test]
    fn a_refused_workflow_file_deletes_the_branch_and_says_how_to_grant_the_permission() {
        let p = sample();
        let fake = Fake::new(|a| {
            if a.contains(&"PUT") {
                Err("gh: refusing to allow an OAuth App to create or update workflow `.github/workflows/yoke-ci.yml` without `workflow` scope (HTTP 404)".into())
            } else {
                github(a)
            }
        });
        let Outcome::Refused { reason } = open(&|a| fake.gh(a), &p, &p.digest) else {
            panic!("opened")
        };
        assert_eq!(reason, NO_WORKFLOW_SCOPE);
        let dir = tempfile::tempdir().unwrap();
        let e = log(
            &Store::new(dir.path().to_path_buf()),
            "p",
            "open",
            &Outcome::Refused { reason },
            1,
        );
        assert_eq!(e.command.as_deref(), Some(SCOPE_COMMAND));
        let reason = e.reason.unwrap();
        assert!(!reason.contains("OAuth App"), "no raw gh output: {reason}");
        assert_eq!(
            fake.wrote("DELETE"),
            vec![format!("repos/o/r/git/refs/heads/{BRANCH}")]
        );
    }

    #[test]
    fn a_branch_with_an_open_pull_request_is_left_alone() {
        let p = sample();
        let fake = Fake::new(|a| {
            if a.contains(&"repos/o/r/git/refs") {
                Err("gh: Reference already exists (HTTP 422)".into())
            } else if a
                .iter()
                .any(|s| s.starts_with("repos/o/r/pulls?state=open"))
            {
                Ok("1\n".into())
            } else {
                github(a)
            }
        });
        let Outcome::Refused { reason } = open(&|a| fake.gh(a), &p, &p.digest) else {
            panic!("opened")
        };
        assert!(
            reason.contains("starter-CI pull request") && !reason.contains(BRANCH),
            "{reason}"
        );
        assert!(
            fake.wrote("DELETE").is_empty(),
            "someone else's branch is never deleted"
        );
        assert!(fake.wrote("PUT").is_empty());
    }

    #[test]
    fn a_leftover_branch_without_an_open_pull_request_is_taken_back_once() {
        let p = sample();
        let tries = RefCell::new(0);
        let fake = Fake::new(github);
        let gh = |a: &[&str]| -> Result<String, String> {
            if a.contains(&"repos/o/r/git/refs") {
                *tries.borrow_mut() += 1;
                if *tries.borrow() == 1 {
                    fake.gh(a)?;
                    return Err("gh: Reference already exists (HTTP 422)".into());
                }
            }
            if a.iter()
                .any(|s| s.starts_with("repos/o/r/pulls?state=open"))
            {
                fake.gh(a)?;
                return Ok("0\n".into());
            }
            if a.iter().any(|s| s.starts_with("repos/o/r/commits/")) {
                fake.gh(a)?;
                return Ok(format!("{TITLE}\n"));
            }
            fake.gh(a)
        };
        assert!(matches!(open(&gh, &p, &p.digest), Outcome::Opened { .. }));
        assert_eq!(*tries.borrow(), 2);
        assert_eq!(
            fake.wrote("DELETE"),
            vec![format!("repos/o/r/git/refs/heads/{BRANCH}")]
        );
    }

    #[test]
    fn a_leftover_branch_with_someone_elses_commit_on_top_is_left_alone() {
        let p = sample();
        let fake = Fake::new(|a| {
            if a.contains(&"repos/o/r/git/refs") {
                Err("gh: Reference already exists (HTTP 422)".into())
            } else if a
                .iter()
                .any(|s| s.starts_with("repos/o/r/pulls?state=open"))
            {
                Ok("0\n".into())
            } else if a.iter().any(|s| s.starts_with("repos/o/r/commits/")) {
                Ok("Tweak the workflow\n".into())
            } else {
                github(a)
            }
        });
        assert!(matches!(
            open(&|a| fake.gh(a), &p, &p.digest),
            Outcome::Refused { .. }
        ));
        assert!(
            fake.wrote("DELETE").is_empty(),
            "someone's commits are never deleted"
        );
    }

    #[test]
    fn encode_escapes_what_a_query_would_misread() {
        assert_eq!(encode("release/1.0"), "release/1.0");
        assert_eq!(encode("a#b&c+d?"), "a%23b%26c%2Bd%3F");
    }

    #[test]
    fn close_closes_an_open_pull_request_and_deletes_its_branch() {
        let fake = Fake::new(|a| closing(a, "open\tfalse", TITLE));
        assert_eq!(
            close(&|a| fake.gh(a), "o/r", 7),
            Outcome::Closed {
                repo: "o/r".into(),
                pr: 7
            }
        );
        assert_eq!(fake.wrote("PATCH"), vec!["repos/o/r/pulls/7".to_string()]);
        assert_eq!(
            fake.wrote("DELETE"),
            vec![format!("repos/o/r/git/refs/heads/{BRANCH}")]
        );
    }

    /// GitHub for `close`: the pull request's state, and the message of the branch's newest commit.
    fn closing(a: &[&str], state: &str, newest: &str) -> Result<String, String> {
        Ok(if a.iter().any(|s| s.starts_with("repos/o/r/commits/")) {
            format!("{newest}\n")
        } else if a.contains(&"--jq") {
            format!("{state}\n")
        } else {
            "{}".into()
        })
    }

    #[test]
    fn close_keeps_a_branch_someone_pushed_commits_to() {
        let fake = Fake::new(|a| closing(a, "open\tfalse", "Fix the test step"));
        assert_eq!(
            close(&|a| fake.gh(a), "o/r", 7),
            Outcome::Closed {
                repo: "o/r".into(),
                pr: 7
            }
        );
        assert_eq!(fake.wrote("PATCH"), vec!["repos/o/r/pulls/7".to_string()]);
        assert!(
            fake.wrote("DELETE").is_empty(),
            "someone's commits are never deleted"
        );
    }

    #[test]
    fn open_refuses_when_the_repo_changed_since_the_file_was_shown() {
        let shown = sample();
        let now = plan(Some("o/other"), &files(&["Cargo.toml"]), None).unwrap();
        assert_eq!(shown.content, now.content);
        let fake = Fake::new(github);
        let out = open(&|a| fake.gh(a), &now, &shown.digest);
        assert!(matches!(out, Outcome::Refused { .. }), "{out:?}");
        assert!(fake.calls.borrow().is_empty(), "nothing reaches GitHub");
    }

    #[test]
    fn close_leaves_a_merged_pull_request_and_its_branch() {
        let fake = Fake::new(|_| Ok("closed\ttrue\n".into()));
        let Outcome::Refused { reason } = close(&|a| fake.gh(a), "o/r", 7) else {
            panic!("closed")
        };
        assert!(reason.contains("already merged"), "{reason}");
        assert!(fake.wrote("PATCH").is_empty() && fake.wrote("DELETE").is_empty());
    }

    #[test]
    fn open_refuses_when_the_file_is_already_on_the_default_branch_without_making_a_branch() {
        let p = sample();
        let fake = Fake::new(|a| {
            if a.iter().any(|s| s.starts_with("repos/o/r/contents/")) {
                Ok(format!("{PATH}\n"))
            } else {
                github(a)
            }
        });
        let Outcome::Refused { reason } = open(&|a| fake.gh(a), &p, &p.digest) else {
            panic!("opened")
        };
        assert_eq!(reason, already("main"));
        assert!(fake.wrote("POST").is_empty() && fake.wrote("PUT").is_empty());
        let found = found("https://github.com/o/r\n--yoke--\nCargo.toml\n--yoke--\n");
        assert_eq!(
            plan_on_github(&|a| fake.gh(a), &found).unwrap_err(),
            already("GitHub")
        );
    }

    #[test]
    fn a_refused_pull_request_deletes_the_branch_it_made() {
        let p = sample();
        let fake = Fake::new(|a| {
            if a.contains(&"repos/o/r/pulls") {
                Err("gh: Validation Failed (HTTP 422)".into())
            } else {
                github(a)
            }
        });
        assert!(matches!(
            open(&|a| fake.gh(a), &p, &p.digest),
            Outcome::Refused { .. }
        ));
        assert_eq!(
            fake.wrote("DELETE"),
            vec![format!("repos/o/r/git/refs/heads/{BRANCH}")]
        );
    }

    #[test]
    fn an_unconfirmed_pull_request_takes_its_branch_back() {
        let p = sample();
        let fake = Fake::new(|a| {
            if a.contains(&"repos/o/r/pulls") {
                Ok("not json".into())
            } else {
                github(a)
            }
        });
        assert!(matches!(
            open(&|a| fake.gh(a), &p, &p.digest),
            Outcome::Refused { .. }
        ));
        assert_eq!(
            fake.wrote("DELETE"),
            vec![format!("repos/o/r/git/refs/heads/{BRANCH}")]
        );
    }

    #[test]
    fn an_unconfirmed_pull_request_whose_branch_cant_be_deleted_says_so() {
        let p = sample();
        let fake = Fake::new(|a| {
            if a.contains(&"repos/o/r/pulls") {
                Ok(r#"{"number":7}"#.into())
            } else if a.contains(&"DELETE") {
                Err("gh: HTTP 403".into())
            } else {
                github(a)
            }
        });
        let Outcome::Refused { reason } = open(&|a| fake.gh(a), &p, &p.digest) else {
            panic!("opened")
        };
        assert!(!reason.contains("took its branch back"), "{reason}");
    }

    #[test]
    fn settled_reads_merged_and_closed_on_github_and_nothing_while_open_or_unknown() {
        let ask = |answer: Result<&'static str, &'static str>| {
            settled(
                &move |_| answer.map(String::from).map_err(String::from),
                "o/r",
                7,
            )
        };
        assert_eq!(
            ask(Ok("closed\ttrue\n")),
            Some(Outcome::Merged {
                repo: "o/r".into(),
                pr: 7
            })
        );
        assert_eq!(
            ask(Ok("closed\tfalse\n")),
            Some(Outcome::Closed {
                repo: "o/r".into(),
                pr: 7
            })
        );
        assert_eq!(ask(Ok("open\tfalse\n")), None);
        assert_eq!(ask(Err("gh: offline")), None);
    }

    #[test]
    fn close_of_a_pull_request_closed_on_github_only_deletes_the_branch() {
        let fake = Fake::new(|a| closing(a, "closed\tfalse", TITLE));
        assert_eq!(
            close(&|a| fake.gh(a), "o/r", 7),
            Outcome::Closed {
                repo: "o/r".into(),
                pr: 7
            }
        );
        assert!(fake.wrote("PATCH").is_empty());
        assert_eq!(fake.wrote("DELETE").len(), 1);
    }

    #[test]
    fn a_merge_on_github_ends_the_pending_pull_request() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let opened = Outcome::Opened {
            repo: "o/r".into(),
            pr: 7,
            url: "u".into(),
        };
        log(&store, "p1", "open", &opened, 1);
        let merged = Outcome::Merged {
            repo: "o/r".into(),
            pr: 7,
        };
        let e = log(&store, "p1", "merged", &merged, 2);
        assert!(e.ok && e.undo.is_none());
        assert!(pending(&store, "p1").is_none());
    }

    #[test]
    fn yarn_2_gets_immutable() {
        let has = files(&["package.json", "yarn.lock", ".yarnrc.yml"]);
        let p = plan(Some("o/r"), &has, Some(PKG)).unwrap();
        assert!(
            p.content.contains("yarn install --immutable"),
            "{}",
            p.content
        );
    }

    #[test]
    fn the_log_tracks_the_pending_pull_request_until_it_is_closed() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let opened = Outcome::Opened {
            repo: "o/r".into(),
            pr: 7,
            url: "https://github.com/o/r/pull/7".into(),
        };
        let e = log(&store, "p1", "open", &opened, 1);
        assert_eq!(e.undo.as_deref(), Some("close the pull request"));
        log(
            &store,
            "p1",
            "close",
            &Outcome::Refused {
                reason: "offline".into(),
            },
            2,
        );
        assert_eq!(
            pending(&store, "p1").and_then(|e| e.pr),
            Some(7),
            "a failed close keeps it pending"
        );
        assert!(pending(&store, "p2").is_none());
        log(
            &store,
            "p1",
            "close",
            &Outcome::Closed {
                repo: "o/r".into(),
                pr: 7,
            },
            3,
        );
        assert!(pending(&store, "p1").is_none());
    }
}
