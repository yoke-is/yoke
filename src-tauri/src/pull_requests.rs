//! Resolve PR references through the project's origin and the host's GitHub CLI.
use crate::bridge::{BridgeError, KitchenBridge};
use crate::exec::{self, Spec};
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
    let origin = if repo.is_none_or(|r| !r.contains('/')) {
        let project = bridge
            .store()
            .get_project(id.ok_or_else(|| BridgeError::Invalid("No project repository".into()))?)?;
        let output = bridge.run(
            &project.kitchen.host,
            Some(&project.folder),
            &[
                "/usr/bin/git".into(),
                "remote".into(),
                "get-url".into(),
                "origin".into(),
            ],
            Duration::from_secs(10),
        )?;
        if !output.success() {
            return Err(BridgeError::Failed("Project origin unavailable".into()));
        }
        Some(origin_repo(&output.stdout)?)
    } else {
        None
    };
    let repo = resolve_repo(repo, origin.as_deref())?;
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
