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

pub fn read(
    bridge: &KitchenBridge,
    id: Option<&str>,
    repo: Option<&str>,
    number: u64,
    destination_only: bool,
) -> Result<PullRequest, BridgeError> {
    if number == 0 {
        return Err(BridgeError::Invalid("Invalid pull request number".into()));
    }
    let repo = match repo {
        Some(full) if full.contains('/') => resolve_repo(Some(full), None)?,
        short => repo_in_project(bridge, id, short)?,
    };
    Ok(lookup(repo, number, destination_only, gh_state))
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
    let args = vec![
        "pr".into(),
        "view".into(),
        number.to_string(),
        "--repo".into(),
        format!("github.com/{repo}"),
        "--json".into(),
        "state".into(),
    ];
    let output = exec::run(Spec {
        program: "gh",
        args: &args,
        cwd: Path::new("/"),
        path: &exec::path_for(&[]),
        stdin: None,
        timeout: Duration::from_secs(15),
    });
    output.ok().filter(|o| o.success()).map(|o| o.stdout)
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
}
