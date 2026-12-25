//! Share a successfully deployed build through the existing sealed project thread.
use crate::bridge::{BridgeError, Result};
use crate::chat::{Event, Threads};
use crate::store::{Store, LOCAL};
use crate::{page_preview, site_deploy};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Source {
    pub id: String,
    pub url: String,
    pub title: String,
    pub revision: Option<String>,
}

/// The UI supplies an expected URL, not authority to publish an arbitrary destination.
/// The host's deploy log decides which built preview belongs to this project.
pub fn share(
    store: &Store,
    threads: &Threads,
    project: &str,
    mut source: Source,
    expected: &str,
    stopped: &dyn Fn() -> bool,
) -> Result<Event> {
    let invalid = |message: &str| BridgeError::Invalid(message.into());
    if stopped() {
        return Err(invalid("Stopped. Resume before sharing a preview."));
    }
    if store.get_project(project)?.kitchen.host != LOCAL {
        return Err(invalid("Share this preview from its owner's Mac."));
    }
    if source.id.trim().is_empty()
        || source.id.len() > 4096
        || source.title.chars().count() > 300
        || source
            .revision
            .as_ref()
            .is_some_and(|r| r.chars().count() > 80)
        || !page_preview::local_page(&source.url)
    {
        return Err(invalid("This isn't a valid owner-only preview reference."));
    }
    source.url = tauri::Url::parse(&source.url).unwrap().to_string();
    let url = site_deploy::live(store, project)
        .filter(|url| {
            url == expected
                && url.starts_with("https://")
                && page_preview::public_page(url)
                && tauri::Url::parse(url)
                    .is_ok_and(|u| u.query().is_none() && u.fragment().is_none())
        })
        .ok_or_else(|| {
            invalid("The published preview changed or was taken down. Refresh before sharing.")
        })?;
    let mut data = serde_json::json!({ "id": source.id, "url": url, "title": source.title, "publishedFrom": source.url });
    if let Some(revision) = source.revision {
        data["revision"] = revision.into();
    }
    let text = format!("The owner published a built preview. Newer changes need another deploy.\n\n```preview\n{data}\n```");
    if stopped() {
        return Err(invalid("Stopped. Resume before sharing a preview."));
    }
    Ok(threads.publish_preview(project, text)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site_deploy::{log, Outcome};
    use crate::store::KitchenRef;
    const URL: &str = "https://built.example.test/";

    fn setup(host: &str) -> (tempfile::TempDir, Store, Threads, String) {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let project = store
            .add_project(
                "Demo",
                dir.path().to_str().unwrap(),
                KitchenRef {
                    host: host.into(),
                    name: "demo".into(),
                },
            )
            .unwrap();
        let threads = Threads::new(dir.path());
        (dir, store, threads, project.id)
    }
    fn source() -> Source {
        Source {
            id: "landing".into(),
            url: "http://localhost:3000/".into(),
            title: "Landing page".into(),
            revision: Some("r1".into()),
        }
    }
    fn deployed(store: &Store, id: &str, url: &str) {
        log(
            store,
            id,
            "deploy",
            &Outcome::Deployed {
                url: url.into(),
                skipped: vec![],
            },
            1,
        );
    }

    #[test]
    fn persisted_share_reloads_as_an_ordinary_preview_post_and_retries_do_not_duplicate_it() {
        let (dir, store, threads, id) = setup(LOCAL);
        deployed(&store, &id, URL);
        let first = share(&store, &threads, &id, source(), URL, &|| false).unwrap();
        let retry = share(&store, &threads, &id, source(), URL, &|| false).unwrap();
        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::to_value(retry).unwrap()
        );
        let reloaded = Threads::new(dir.path()).history(&id).unwrap();
        if let Ok(path) = std::env::var("YOKE_PUBLISHED_PREVIEW_FIXTURE") {
            std::fs::write(path, serde_json::to_vec(&reloaded[0]).unwrap()).unwrap();
        }
        assert_eq!(reloaded.len(), 1);
        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::to_value(&reloaded[0]).unwrap()
        );
        let Event::Posted { file, text, .. } = &reloaded[0] else {
            panic!("ordinary post expected")
        };
        assert!(file.starts_with("yoke-preview/"));
        let data: serde_json::Value = serde_json::from_str(
            text.split("```preview\n")
                .nth(1)
                .unwrap()
                .trim_end_matches("\n```"),
        )
        .unwrap();
        assert_eq!(data["url"], URL);
        assert_eq!(data["publishedFrom"], "http://localhost:3000/");
        assert_eq!(data["id"], "landing");
        assert_eq!(data["revision"], "r1");
    }

    #[test]
    fn refused_missing_other_project_and_taken_down_deployments_cannot_be_shared() {
        let (_dir, store, threads, id) = setup(LOCAL);
        assert!(share(&store, &threads, &id, source(), URL, &|| false).is_err());
        log(
            &store,
            &id,
            "deploy",
            &Outcome::Refused {
                reason: "no credits".into(),
            },
            1,
        );
        assert!(share(&store, &threads, &id, source(), URL, &|| false).is_err());
        deployed(&store, "other-project", URL);
        assert!(share(&store, &threads, &id, source(), URL, &|| false).is_err());
        deployed(&store, &id, URL);
        assert!(share(
            &store,
            &threads,
            &id,
            source(),
            "https://elsewhere.test/",
            &|| false
        )
        .is_err());
        log(&store, &id, "take_down", &Outcome::TakenDown, 2);
        assert!(share(&store, &threads, &id, source(), URL, &|| false).is_err());
        assert!(threads.history(&id).unwrap().is_empty());
    }

    #[test]
    fn stop_remote_projects_invalid_sources_and_nonpublic_or_credential_urls_are_refused() {
        let (_dir, store, threads, id) = setup("worker");
        deployed(&store, &id, URL);
        assert!(share(&store, &threads, &id, source(), URL, &|| false).is_err());
        let (_dir, store, threads, id) = setup(LOCAL);
        deployed(&store, &id, URL);
        assert!(share(&store, &threads, &id, source(), URL, &|| true).is_err());
        for invalid in [
            "https://public.example.test/",
            "http://user:pass@localhost:3000/",
            "http://yoke-preview.localhost/",
            "file:///private/file",
        ] {
            let mut s = source();
            s.url = invalid.into();
            assert!(
                share(&store, &threads, &id, s, URL, &|| false).is_err(),
                "{invalid}"
            );
        }
        for url in [
            "http://built.example.test/",
            "https://127.0.0.1/",
            "https://built.example.test/?grant=private",
            "https://built.example.test/#secret",
        ] {
            deployed(&store, &id, url);
            assert!(
                share(&store, &threads, &id, source(), url, &|| false).is_err(),
                "{url}"
            );
        }
        assert!(threads.history(&id).unwrap().is_empty());
    }
}
