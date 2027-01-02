//! Whether a pull request is in people's hands: in the repository's latest release, else in its
//! latest production deployment, else, where a repository makes neither, merged.
//!
//! The Board's stage (`super::stage`) goes by deployments alone when there are any. Here a release
//! comes first, since a repository can deploy its server many times between releases of its app.

use super::{api, gh, github_state, is_sha, live_deployment, repo_for, Gh};
use crate::bridge::KitchenBridge;

/// A release this old, in a repository that deploys, is no longer how it ships.
const RELEASES_STOPPED_MS: u64 = 60 * 24 * 60 * 60 * 1000;

/// How a repository gets its work to people.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum How {
    Release {
        tag: String,
        url: String,
    },
    Deployed,
    /// It has no release and no production deployment.
    Merged,
}

/// What a repository shipped last.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Latest {
    pub how: How,
    /// The commit it holds; none for `How::Merged`.
    pub at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Landed {
    Yes,
    NotYet,
    /// Closed without merging.
    Dropped,
}

/// What is asked of GitHub. None is an answer it didn't give.
pub(crate) trait Source {
    /// The repository a reference in the project's own words means.
    fn repo(&self, repo: Option<&str>, number: u64) -> Option<String>;
    fn latest(&self, repo: &str) -> Option<Latest>;
    fn landed(&self, repo: &str, number: u64, latest: &Latest) -> Option<Landed>;
    fn title(&self, repo: &str, number: u64) -> Option<String>;
}

/// GitHub, through this Mac's own `gh` sign-in, for one project.
pub(crate) struct Live<'a> {
    pub bridge: &'a KitchenBridge,
    pub project: &'a str,
}

impl Source for Live<'_> {
    fn repo(&self, repo: Option<&str>, number: u64) -> Option<String> {
        repo_for(self.bridge, Some(self.project), repo, number).ok()
    }

    fn latest(&self, repo: &str) -> Option<Latest> {
        latest_with(repo, crate::chat::now_ms(), &gh)
    }

    fn landed(&self, repo: &str, number: u64, latest: &Latest) -> Option<Landed> {
        let found = github_state(repo, number)?;
        landed_with(repo, found.state, found.merge.as_deref(), latest, &gh)
    }

    fn title(&self, repo: &str, number: u64) -> Option<String> {
        let title = gh(&api(format!("repos/{repo}/pulls/{number}"), ".title"))?;
        Some(title.trim().to_string()).filter(|t| !t.is_empty())
    }
}

const LATEST: &str = r#"query($owner:String!,$name:String!){repository(owner:$owner,name:$name){latestRelease{tagName url publishedAt tagCommit{oid}} production:deployments(environments:["production"],first:30,orderBy:{field:CREATED_AT,direction:DESC}){nodes{commitOid latestStatus{state}}}}}"#;

/// None when GitHub didn't answer, or no production deployment is known to work now.
fn latest_with(repo: &str, now: u64, gh: Gh) -> Option<Latest> {
    let (owner, name) = repo.split_once('/')?;
    let args = [
        "api",
        "--hostname",
        "github.com",
        "graphql",
        "-f",
        &format!("query={LATEST}"),
        "-f",
        &format!("owner={owner}"),
        "-f",
        &format!("name={name}"),
    ]
    .map(String::from);
    let said: serde_json::Value = serde_json::from_str(&gh(&args)?).ok()?;
    let found = said["data"]["repository"].as_object()?;
    let production = found.get("production")?["nodes"].as_array()?;
    let deployed = live_deployment(production).map(|(_, sha)| Latest {
        how: How::Deployed,
        at: Some(sha.to_string()),
    });
    let release = found.get("latestRelease")?;
    if release.is_null() {
        let never = production.is_empty().then_some(Latest {
            how: How::Merged,
            at: None,
        });
        return deployed.or(never);
    }
    let text = |key: &str| release[key].as_str().map(str::to_string);
    let published = release["publishedAt"]
        .as_str()
        .and_then(crate::front_facts::epoch_ms);
    if published.is_some_and(|at| now.saturating_sub(at) > RELEASES_STOPPED_MS)
        && deployed.is_some()
    {
        return deployed;
    }
    let at = release["tagCommit"]["oid"].as_str().filter(|s| is_sha(s))?;
    Some(Latest {
        how: How::Release {
            tag: text("tagName")?,
            url: text("url").filter(|u| u.starts_with("https://github.com/"))?,
        },
        at: Some(at.to_string()),
    })
}

fn landed_with(
    repo: &str,
    state: &str,
    merge: Option<&str>,
    latest: &Latest,
    gh: Gh,
) -> Option<Landed> {
    match state {
        "closed" => return Some(Landed::Dropped),
        "merged" => {}
        _ => return Some(Landed::NotYet),
    }
    let Some(at) = &latest.at else {
        return Some(Landed::Yes);
    };
    let merge = merge.filter(|sha| is_sha(sha))?;
    let status = gh(&api(
        format!("repos/{repo}/compare/{at}...{merge}"),
        ".status",
    ))?;
    match status.trim() {
        // The merge commit is in what shipped.
        "behind" | "identical" => Some(Landed::Yes),
        "ahead" | "diverged" => Some(Landed::NotYet),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    const NOW: &str = "2026-12-28T12:00:00Z";

    fn latest(release: Value, production: Value) -> Option<Latest> {
        let answer = json!({"data": {"repository": {
            "latestRelease": release, "production": {"nodes": production},
        }}});
        let now = crate::front_facts::epoch_ms(NOW).unwrap();
        latest_with("team/app", now, &|_| Some(answer.to_string()))
    }

    fn release(published: &str) -> Value {
        json!({"tagName": "app/v1.2+b", "publishedAt": published, "tagCommit": {"oid": "1".repeat(40)},
            "url": "https://github.com/team/app/releases/tag/app%2Fv1.2%2Bb"})
    }

    fn deployment(state: &str) -> Value {
        json!([{"commitOid": "2".repeat(40), "latestStatus": {"state": state}}])
    }

    #[test]
    fn a_release_comes_first_unless_the_repository_stopped_making_them() {
        let recent = release("2026-12-20T00:00:00Z");
        let old = release("2026-01-01T00:00:00Z");
        let how = |r: &Value, d: Value| latest(r.clone(), d).map(|l| (l.how, l.at));
        let released = Some((
            How::Release {
                tag: "app/v1.2+b".into(),
                url: "https://github.com/team/app/releases/tag/app%2Fv1.2%2Bb".into(),
            },
            Some("1".repeat(40)),
        ));
        assert_eq!(how(&recent, deployment("SUCCESS")), released);
        assert_eq!(how(&old, json!([])), released, "nothing else ships it");
        let deployed = Some((How::Deployed, Some("2".repeat(40))));
        assert_eq!(how(&old, deployment("SUCCESS")), deployed);
        assert_eq!(how(&Value::Null, deployment("SUCCESS")), deployed);
        let merged = Some((How::Merged, None));
        assert_eq!(how(&Value::Null, json!([])), merged);
    }

    #[test]
    fn what_github_doesnt_say_is_never_taken_for_merged_is_enough() {
        assert_eq!(latest(Value::Null, deployment("FAILURE")), None);
        for said in [
            "",
            "{}",
            r#"{"data":{"repository":null}}"#,
            r#"{"data":{"repository":{"production":{"nodes":[]}}}}"#,
            r#"{"data":{"repository":{"latestRelease":null,"production":null}}}"#,
        ] {
            assert_eq!(latest_with("team/app", 0, &|_| Some(said.into())), None);
        }
        assert_eq!(latest_with("team/app", 0, &|_| None), None);
    }

    #[test]
    fn a_pull_request_landed_when_what_shipped_holds_its_merge() {
        let sha = "3".repeat(40);
        let shipped = Latest {
            how: How::Deployed,
            at: Some("2".repeat(40)),
        };
        let landed = |state, status: Option<&str>| {
            landed_with("team/app", state, Some(&sha), &shipped, &|args| {
                assert!(args[3].ends_with(&format!("/compare/{}...{sha}", "2".repeat(40))));
                status.map(String::from)
            })
        };
        assert_eq!(landed("merged", Some("behind\n")), Some(Landed::Yes));
        assert_eq!(landed("merged", Some("identical")), Some(Landed::Yes));
        assert_eq!(landed("merged", Some("ahead")), Some(Landed::NotYet));
        assert_eq!(landed("merged", Some("diverged")), Some(Landed::NotYet));
        assert_eq!(landed("merged", None), None, "unread isn't not yet");
        assert_eq!(landed("open", Some("behind")), Some(Landed::NotYet));
        assert_eq!(landed("closed", Some("behind")), Some(Landed::Dropped));
        let never = Latest {
            how: How::Merged,
            at: None,
        };
        let merged = |state| landed_with("team/app", state, None, &never, &|_| None);
        assert_eq!(merged("merged"), Some(Landed::Yes));
        assert_eq!(merged("open"), Some(Landed::NotYet));
    }
}
