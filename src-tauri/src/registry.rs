//! The same allowlisted record feeds the sealed room and agent tickets.
//! Never serialize Project, room keys, raw remotes or provider credentials into it.
use crate::storage::{Chat, Plan};
use serde::{Deserialize, Serialize};
use std::io;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Registry {
    pub project_id: String,
    pub repositories: Vec<String>,
    pub storage: Plan,
    pub revision: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Change {
    pub at: u64,
    pub repositories: Vec<String>,
}

pub(crate) fn repositories(input: &[String]) -> io::Result<Vec<String>> {
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Use up to 64 GitHub repositories in owner/repo form, without credentials.",
        )
    };
    let mut repos: Vec<String> = Vec::new();
    for value in input {
        let repo = value.trim();
        if repo.is_empty() {
            continue;
        }
        if repo.len() > 141
            || repo.ends_with('/')
            || repo.ends_with(".git")
            || crate::deploy::github_repo(&format!("https://github.com/{repo}")).as_deref()
                != Some(repo)
        {
            return Err(invalid());
        }
        if !repos.iter().any(|r| r.eq_ignore_ascii_case(repo)) {
            if repos.len() == 64 {
                return Err(invalid());
            }
            repos.push(repo.to_owned());
        }
    }
    Ok(repos)
}

/// A stopped or disconnected room still has an identity. Read just its binding,
/// never the key or an unrelated room used only for shared item links.
pub(crate) fn saved_room(dir: &std::path::Path, id: &str) -> Option<String> {
    #[derive(Deserialize)]
    struct Binding {
        room: String,
        project: String,
        #[serde(default)]
        item_shares_only: bool,
    }
    crate::store::read_json::<Binding>(&crate::room::path(dir, id))
        .ok()
        .flatten()
        .filter(|b| {
            !b.item_shares_only
                && b.project == *id
                && b.room.chars().all(|c| c.is_ascii_alphanumeric())
        })
        .map(|b| b.room)
}

impl Registry {
    pub(crate) fn instructions(&self, room: Option<&str>) -> String {
        let repos = if self.repositories.is_empty() {
            "none listed".into()
        } else {
            self.repositories.join(", ")
        };
        let chat = match self.storage.chat {
            Chat::Jsonl => "host JSONL",
            Chat::Postgres => "host JSONL with a Postgres archive",
            Chat::WebDav => "host JSONL with a WebDAV archive",
        };
        format!("- Yoke project ID {}, room {}, repository revision {}. Environment {:?}. GitHub repositories: {}. Tasks: {:?}. Saved memories: {:?}. Chat: {}. If a supplied project or room ID differs, pause and report the mismatch before writing.\n",
            self.project_id, room.unwrap_or("unavailable"), self.revision, self.storage.environment, repos, self.storage.tasks, self.storage.memories, chat)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{KitchenRef, Store};
    #[test]
    fn registry_reads_the_latest_saved_repos_and_refuses_a_bad_list() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let project = store
            .add_project(
                "Secret",
                "/private/work",
                KitchenRef {
                    host: "local".into(),
                    name: "private".into(),
                },
            )
            .unwrap();
        let id = &project.id;
        assert!(store.registry("missing").is_err());
        let new = store.registry(id).unwrap();
        assert!(new.repositories.is_empty());
        assert_eq!(new.revision, 0);
        for bad in [
            "https://token@github.com/a/b",
            "x/..",
            "a/b#token",
            "a/b\nhello",
            "a/b/c",
            "git@github.com:a/b",
        ] {
            assert!(repositories(&[bad.to_owned()]).is_err());
        }
        store.save_repositories(id, &["old/list"]);
        store.save_repositories(id, &["one/a", "One/A", "two/b"]);
        let reg = store.registry(id).unwrap();
        assert_eq!(reg.repositories, ["one/a", "two/b"]);
        assert_eq!(reg.revision, 2);
        assert!(!serde_json::to_string(&reg).unwrap().contains("private"));
        let brief = crate::storage::brief(&store, &project).unwrap();
        for item in [id.as_str(), "one/a", "two/b", "host JSONL", "Beads"] {
            assert!(brief.registry.contains(item));
        }
        store.save_repositories(id, &["a/b/c"]);
        assert!(store.registry(id).is_err());
        store.remove_project(id).unwrap();
        assert!(!std::fs::read_to_string(dir.path().join("projects.json"))
            .unwrap()
            .contains("one/a"));
    }
}
