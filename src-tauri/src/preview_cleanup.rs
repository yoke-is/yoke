//! Finish taking down previews of projects explicitly forgotten on this Mac.

use crate::site_deploy::{self, Entry, Outcome};
use crate::store::Store;
use crate::{auth, products, stop, Bridge};
use sha2::{Digest, Sha256};
use std::io;
use std::sync::{Arc, Mutex, MutexGuard};

static CHANGES: Mutex<()> = Mutex::new(());
static RUN: Mutex<Run> = Mutex::new(Run::Idle);

enum Run {
    Idle,
    Running,
    Again,
}

struct Running(bool);

impl Drop for Running {
    fn drop(&mut self) {
        if self.0 {
            *RUN.lock().unwrap_or_else(|e| e.into_inner()) = Run::Idle;
        }
    }
}

/// Keep an upload that already started ahead of the cleanup for its project.
pub fn changing() -> MutexGuard<'static, ()> {
    CHANGES.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn start(bridge: Bridge, stop: Arc<stop::Stop>) {
    if stop.is_stopped() {
        return;
    }
    {
        let mut run = RUN.lock().unwrap_or_else(|e| e.into_inner());
        if !matches!(*run, Run::Idle) {
            *run = Run::Again;
            return;
        }
        *run = Run::Running;
    }
    // one-shot: finishes the preview takedowns already requested by Forget
    let spawned = std::thread::Builder::new().spawn(move || {
        let mut running = Running(true);
        loop {
            let stopped = || stop.is_stopped();
            let send = |relay: &str, entry: &Entry| {
                // A pass can span several requests. Refresh between previews, but
                // keep the identity steady across a legacy meter read and its DELETE.
                let account = site_deploy::DeployAccount::default();
                let token = account.token();
                let user = auth::sub_claim(&token(relay).ok()?)?;
                let active = || {
                    !stopped() && auth::local_user_of(relay) == auth::LocalUser::Known(user.clone())
                };
                if !active() {
                    return None;
                }
                if !belongs_to(entry, &user) {
                    return Some(Outcome::Refused {
                        reason:
                            "Log in with the account that deployed this preview to take it down."
                                .into(),
                    });
                }
                // Without a recorded relay, require evidence that this relay knows the
                // preview before using its idempotent DELETE.
                if entry.relay.is_none()
                    && !site_deploy::pack_at(relay, &token, &entry.project)
                        .is_some_and(|pack| pack.state != "none")
                {
                    return Some(Outcome::Refused {
                        reason: "Couldn't verify the server that published this older preview."
                            .into(),
                    });
                }
                active().then(|| site_deploy::take_down_at(relay, &token, &entry.project))
            };
            if let Err(e) = retry(bridge.store(), &stopped, &send) {
                eprintln!("yoke: couldn't finish taking down forgotten previews: {e}");
            }
            let mut run = RUN.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(*run, Run::Again) && !stopped() {
                *run = Run::Running;
            } else {
                *run = Run::Idle;
                running.0 = false;
                break;
            }
        }
    });
    if let Err(e) = spawned {
        *RUN.lock().unwrap_or_else(|e| e.into_inner()) = Run::Idle;
        eprintln!("yoke: couldn't start forgotten preview cleanup: {e}");
    }
}

/// DELETE is idempotent even under a different account. Before the deploy log recorded
/// the account, only the relay's Worker name in the preview address identified it.
fn belongs_to(entry: &Entry, user: &str) -> bool {
    if let Some(account) = &entry.account {
        return account == user;
    }
    let digest = format!("{:x}", Sha256::digest(format!("{user}\n{}", entry.project)));
    let name = format!("ydp-{}", &digest[..20]);
    let Some(url) = entry.url.as_deref().and_then(|u| tauri::Url::parse(u).ok()) else {
        return false;
    };
    let Some((label, domain)) = url.host_str().and_then(|host| host.split_once('.')) else {
        return false;
    };
    let hosted = label.strip_suffix("--staging").unwrap_or(label);
    url.scheme() == "https"
        && ((domain.ends_with(".workers.dev") && label == name)
            || hosted
                .rsplit_once("--")
                .is_some_and(|(_, worker)| worker == name))
}

fn retry(
    store: &Store,
    stopped: &dyn Fn() -> bool,
    send: &dyn Fn(&str, &Entry) -> Option<Outcome>,
) -> io::Result<()> {
    let queued = store.pending_preview_cleanup()?;
    if queued.is_empty() || stopped() {
        return Ok(());
    }
    let previews = {
        let _changes = changing();
        site_deploy::live_previews(store)?
    };
    for (project, relay) in queued {
        let mut complete = true;
        for entry in previews
            .iter()
            .filter(|entry| site_deploy::project_of(&entry.project) == project)
        {
            if stopped() {
                return Ok(());
            }
            let source = entry.relay.as_deref().unwrap_or(&relay);
            let Some(outcome) = send(source, entry) else {
                complete = false;
                continue;
            };
            site_deploy::log_forgotten(store, entry, source, &outcome)?;
            if outcome == Outcome::TakenDown {
                products::forget(store, &entry.project);
            } else {
                complete = false;
            }
        }
        if complete {
            store.finish_preview_cleanup(&project)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{KitchenRef, Project};
    use std::cell::RefCell;

    fn project(store: &Store, name: &str) -> Project {
        store
            .add_project(
                name,
                &format!("/tmp/{name}"),
                KitchenRef {
                    host: "local".into(),
                    name: name.into(),
                },
            )
            .unwrap()
    }

    fn deploy(store: &Store, preview: &str) {
        site_deploy::log(
            store,
            preview,
            "deploy",
            &Outcome::Deployed {
                url: "https://preview.example".into(),
                skipped: vec![],
            },
            1,
        );
    }

    #[test]
    fn forgetting_takes_down_each_preview_and_keeps_history() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let gone = project(&store, "gone");
        let kept = project(&store, "kept");
        let named = format!("{}.named", gone.id);
        for preview in [&gone.id, &named, &kept.id] {
            deploy(&store, preview);
        }

        store
            .remove_project_with_preview_cleanup(&gone.id, "https://relay.example")
            .unwrap();
        assert!(store.get_project(&gone.id).is_err());
        let calls = RefCell::new(Vec::new());
        retry(&store, &|| false, &|relay, entry| {
            assert_eq!(relay, "https://relay.example");
            calls.borrow_mut().push(entry.project.clone());
            Some(Outcome::TakenDown)
        })
        .unwrap();

        let mut actual = calls.into_inner();
        actual.sort();
        assert_eq!(actual, [gone.id.clone(), named.clone()]);
        for preview in [&gone.id, &named] {
            let history = site_deploy::history(&store, preview);
            assert_eq!(history[0].action, "take_down");
            assert_eq!(history[1].action, "deploy");
        }
        assert!(site_deploy::live(&store, &kept.id).is_some());
    }

    #[test]
    fn a_refused_takedown_retries_after_reopening_the_store() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let gone = project(&store, "gone");
        deploy(&store, &gone.id);
        store
            .remove_project_with_preview_cleanup(&gone.id, "https://relay.example")
            .unwrap();
        for _ in 0..2 {
            retry(&store, &|| false, &|_, _| {
                Some(Outcome::Refused {
                    reason: "relay is away".into(),
                })
            })
            .unwrap();
        }
        let log = std::fs::read_to_string(store.dir().join("deploys.jsonl")).unwrap();
        assert_eq!(
            log.lines()
                .filter(|line| line.contains("relay is away"))
                .count(),
            1
        );
        assert!(site_deploy::live(&store, &gone.id).is_some());

        let reopened = Store::new(dir.path().to_owned());
        retry(&reopened, &|| true, &|_, _| panic!("stopped")).unwrap();
        retry(&reopened, &|| false, &|_, entry| {
            assert_eq!(entry.project, gone.id);
            Some(Outcome::TakenDown)
        })
        .unwrap();
        assert!(site_deploy::live(&reopened, &gone.id).is_none());
        retry(&reopened, &|| false, &|_, _| panic!("already down")).unwrap();
    }

    #[test]
    fn a_missing_project_without_a_saved_forget_request_is_not_taken_down() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let unknown = project(&store, "unknown");
        deploy(&store, &unknown.id);
        store.remove_project(&unknown.id).unwrap();
        retry(&store, &|| false, &|_, _| panic!("no Forget request")).unwrap();
        assert!(site_deploy::live(&store, &unknown.id).is_some());
    }

    #[test]
    fn a_forgotten_preview_requires_its_original_signed_in_account() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let mut entry = site_deploy::log(
            &store,
            "project.named",
            "deploy",
            &Outcome::Deployed {
                url: "https://ydp-fe0b4ebb0d8df1598616.account.workers.dev".into(),
                skipped: vec![],
            },
            1,
        );
        assert!(belongs_to(&entry, "user_A"));
        assert!(!belongs_to(&entry, "user_B"));
        entry.account = Some("user_A".into());
        entry.url = Some("https://another-preview-host.example.org".into());
        assert!(belongs_to(&entry, "user_A"));
        assert!(!belongs_to(&entry, "user_B"));
        entry.url =
            Some("https://project-named--ydp-fe0b4ebb0d8df1598616--staging.example.org".into());
        assert!(belongs_to(&entry, "user_A"));
        assert!(!belongs_to(&entry, "user_B"));
    }

    #[test]
    fn forget_uses_a_named_products_relay_and_account_after_rollback() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let gone = project(&store, "gone");
        let id = format!("{}.menu", gone.id);
        let product = site_deploy::Named {
            name: "Menu".into(),
            folder: "sites/menu".into(),
        };
        let relay = "https://publisher.example";
        let origin = || site_deploy::Origin {
            relay,
            account: Some("user_A".into()),
        };
        let url = "https://menu-preview.example";
        site_deploy::log_on(
            &store,
            &id,
            "deploy",
            &Outcome::Deployed {
                url: url.into(),
                skipped: vec![],
            },
            1,
            &site_deploy::Who {
                product: Some(product.clone()),
                ..Default::default()
            },
            origin(),
        );
        let rolled_back = site_deploy::log_on(
            &store,
            &id,
            "roll_back",
            &Outcome::RolledBack { url: url.into() },
            2,
            &site_deploy::Who::default(),
            origin(),
        );
        assert_eq!(rolled_back.product.as_ref(), Some(&product));
        assert_eq!(rolled_back.relay.as_deref(), Some(relay));
        assert_eq!(rolled_back.account.as_deref(), Some("user_A"));
        store
            .remove_project_with_preview_cleanup(&gone.id, "https://current.example")
            .unwrap();
        retry(&store, &|| false, &|source, entry| {
            assert_eq!(source, relay);
            assert_eq!(entry.project, id);
            assert_eq!(entry.product.as_ref(), Some(&product));
            assert!(belongs_to(entry, "user_A"));
            assert!(!belongs_to(entry, "user_B"));
            Some(Outcome::TakenDown)
        })
        .unwrap();
        let history = site_deploy::history(&store, &id);
        assert_eq!(history[0].action, "take_down");
        assert_eq!(history[0].product.as_ref(), Some(&product));
        assert!(store.pending_preview_cleanup().unwrap().is_empty());
    }

    #[test]
    fn retries_each_active_address_on_the_relay_that_published_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let gone = project(&store, "gone");
        let first = "https://first.example";
        let second = "https://second.example";
        for (at, url, relay) in [
            (1, first, "https://primary.example"),
            (2, second, "https://other.example"),
        ] {
            site_deploy::log_on(
                &store,
                &gone.id,
                "deploy",
                &Outcome::Deployed {
                    url: url.into(),
                    skipped: vec![],
                },
                at,
                &site_deploy::Who::default(),
                site_deploy::Origin {
                    relay,
                    account: None,
                },
            );
        }
        store
            .remove_project_with_preview_cleanup(&gone.id, "https://current.example")
            .unwrap();
        retry(&store, &|| false, &|relay, entry| {
            let url = entry.url.as_deref().unwrap();
            if url == first {
                assert_eq!(relay, "https://primary.example");
                Some(Outcome::TakenDown)
            } else {
                assert_eq!(url, second);
                assert_eq!(relay, "https://other.example");
                None
            }
        })
        .unwrap();
        retry(&store, &|| false, &|relay, entry| {
            assert_eq!(entry.url.as_deref(), Some(second));
            assert_eq!(relay, "https://other.example");
            Some(Outcome::TakenDown)
        })
        .unwrap();
        assert!(site_deploy::live_previews(&store).unwrap().is_empty());
    }
}
