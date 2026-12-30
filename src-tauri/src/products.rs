//! Products: everything deployed from Yoke that is out now. Each live preview in
//! `deploys.jsonl` is one, with a screenshot of its page that this Mac takes after each deploy and
//! rollback, kept in `thumbnails/<preview id>/<at>.png` beside the log. A thumbnail is named after
//! the deploy it shows, so a newer deploy never shows an older page: until its own screenshot
//! lands, or when it can't be taken, the product has none and the UI shows a placeholder.
use crate::library::{Artifact, Library};
use crate::site_deploy::{self, Entry};
use crate::store::{Project, Store};
use base64::Engine;
use serde::Serialize;
use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DIR: &str = "thumbnails";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Product {
    /// Its preview's id: the project's, or a named product's (`site_deploy::project_of`).
    pub id: String,
    pub project: String,
    pub name: String,
    pub url: String,
    /// Who can open it, as the relay answers: `public` (anyone with the address) or `private`
    /// (signed-in project members, and whoever used one of its `product_links`); None when it
    /// can't say.
    pub visibility: Option<&'static str>,
    /// A private one that, of the project's people, only its owner and Admins can open.
    pub admins_only: bool,
    /// Whether that can be changed now: the preview is live and has a sign-in gate.
    pub can_switch: bool,
    /// The relay's word on the preview: `live`, `paused` or `down`; `unknown` when it can't say
    /// (signed out, offline, everything stopped, or deployed by another account), so nothing reads
    /// as live unless the relay says so.
    pub state: String,
    pub description: Option<String>,
    /// Who pressed Deploy for the upload that is live.
    pub built_by: Option<String>,
    /// When the preview took its current state (a deploy or a rollback), in seconds.
    pub deployed_at: i64,
    /// The screenshot's path on this Mac; `None` shows a placeholder.
    pub thumbnail: Option<String>,
}

fn folder(store: &Store, id: &str) -> Option<PathBuf> {
    site_deploy::valid_id(id).then(|| store.dir().join(DIR).join(id))
}

/// Where the screenshot of the preview that `entry` put live goes.
pub fn thumbnail_path(store: &Store, entry: &Entry) -> Option<PathBuf> {
    folder(store, &entry.project).map(|d| d.join(format!("{}.png", entry.at)))
}

/// Takes a screenshot of `url` into the file at the given path; true when it wrote one.
pub type Shoot<'a> = &'a dyn Fn(&str, &Path) -> bool;

/// `shoot`, given the page as the host opens it: for a Permissioned preview that is the one-use
/// link from `open`, because its bare address shows a fresh browser the sign-in page. Takes no
/// screenshot when `open` has no address to give.
pub fn shoot_as_host<'a>(
    open: &'a dyn Fn(&str) -> Option<String>,
    shoot: Shoot<'a>,
) -> impl Fn(&str, &Path) -> bool + 'a {
    move |url, out| open(url).is_some_and(|page| shoot(&page, out))
}

/// One screenshot at a time: a deploy and a quick rollback never race over a preview's folder,
/// and the Mac runs at most one headless browser for them.
static SHOOTING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Keep a new deploy's screenshot in its Library only when the browser used the public address.
/// A screenshot taken with the host's access grant stays in Shipped.
pub(crate) fn refresh_preview(
    store: &Store,
    entry: &Entry,
    by: &str,
    stopped: &dyn Fn() -> bool,
    open: &dyn Fn(&str) -> Option<String>,
    shoot: Shoot<'_>,
) {
    let bare_address = Cell::new(false);
    let open = |url: &str| {
        let page = open(url)?;
        bare_address.set(page == url);
        Some(page)
    };
    let _ = refresh_with(
        store,
        entry,
        stopped,
        &shoot_as_host(&open, shoot),
        |path| {
            if entry.action != "deploy" || !bare_address.get() || stopped() {
                return;
            }
            let title = entry
                .product
                .as_ref()
                .map(|product| format!("{} preview screenshot", product.name));
            let picture = Artifact::Picture {
                path,
                source: &entry.project,
                title: title.as_deref().unwrap_or("Preview screenshot"),
                limit: MAX_THUMBNAIL,
            };
            if let Err(error) = Library::keep_artifact(
                store,
                site_deploy::project_of(&entry.project),
                picture,
                by,
                crate::chat::now_ms(),
            ) {
                eprintln!("yoke: couldn't keep the preview screenshot in the Library: {error}");
            }
        },
    );
}

#[cfg(test)]
fn refresh(
    store: &Store,
    entry: &Entry,
    stopped: &dyn Fn() -> bool,
    shoot: Shoot<'_>,
) -> Option<PathBuf> {
    refresh_with(store, entry, stopped, shoot, |_| {})
}

/// Screenshot the page a deploy or rollback that went through put live, replacing the preview's
/// older thumbnails. A screenshot that fails leaves none, and one of a page that stopped being
/// live while it was taken (a newer deploy, a rollback, a takedown) is dropped. The deploy is
/// untouched either way. Run `keep` while the screenshot is still locked so that a later capture
/// cannot replace its bytes before they are kept.
fn refresh_with(
    store: &Store,
    entry: &Entry,
    stopped: &dyn Fn() -> bool,
    shoot: Shoot<'_>,
    keep: impl FnOnce(&Path),
) -> Option<PathBuf> {
    let url = entry.url.as_deref().filter(|_| entry.ok && !stopped())?;
    let path = thumbnail_path(store, entry)?;
    let dir = path.parent()?;
    let live = || site_deploy::live_deploy(store, &entry.project).as_ref() == Some(entry);
    let _one = SHOOTING.lock().unwrap_or_else(|e| e.into_inner());
    let part = path.with_extension("png.part");
    let kept = live()
        && !stopped()
        && std::fs::create_dir_all(dir).is_ok()
        && shoot(url, &part)
        && is_png(&part)
        && live()
        && std::fs::rename(&part, &path).is_ok();
    prune(store, &entry.project);
    if kept && live() {
        keep(&path);
    }
    kept.then_some(path)
}

/// Delete everything in preview `id`'s thumbnail folder but the screenshot of what is live: older
/// thumbnails, a half-written one, a browser profile a quit or crash left behind.
fn prune(store: &Store, id: &str) {
    let Some(dir) = folder(store, id) else {
        return;
    };
    let keep = site_deploy::live_deploy(store, id).and_then(|e| thumbnail_path(store, &e));
    for old in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let p = old.path();
        if Some(&p) != keep.as_ref() {
            let _ = if p.is_dir() {
                std::fs::remove_dir_all(p)
            } else {
                std::fs::remove_file(p)
            };
        }
    }
    let _ = std::fs::remove_dir(dir);
}

/// The largest screenshot the page is sent.
const MAX_THUMBNAIL: u64 = 8 * 1024 * 1024;

/// The live product's screenshot as a `data:` URL the page can show; None without one.
pub fn thumbnail_data(store: &Store, id: &str) -> Option<String> {
    let live = site_deploy::live_deploy(store, id)?;
    let path = thumbnail_path(store, &live)?;
    let mut bytes = Vec::new();
    std::io::Read::read_to_end(
        &mut std::io::Read::take(std::fs::File::open(&path).ok()?, MAX_THUMBNAIL + 1),
        &mut bytes,
    )
    .ok()?;
    let png = bytes.len() as u64 <= MAX_THUMBNAIL && bytes.starts_with(b"\x89PNG\r\n\x1a\n");
    if !png {
        return None;
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some(format!("data:image/png;base64,{b64}"))
}

fn is_png(path: &Path) -> bool {
    let mut head = [0u8; 8];
    std::fs::File::open(path)
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut head))
        .is_ok()
        && head == *b"\x89PNG\r\n\x1a\n"
}

/// Delete the thumbnails of preview `id`, which was taken down.
pub fn forget(store: &Store, id: &str) {
    if let Some(d) = folder(store, id) {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// Asks the relay for a preview's state (`site_deploy::pack_at`) or who can open it
/// (`site_deploy::access_at`), by its id; None when it can't say.
pub type Relay<'a> = &'a dyn Fn(&str) -> Option<String>;

/// Every preview not taken down from Yoke, newest first, or only `project`'s: its own, by the
/// project's name, and its named products. A project no longer in Yoke still lists its preview, by
/// id, because the page may still be out.
pub fn list(
    store: &Store,
    projects: &[Project],
    project: Option<&str>,
    state: Relay,
    access: Relay,
) -> Vec<Product> {
    let mut out: Vec<Product> = site_deploy::logged_previews(store)
        .into_iter()
        .filter(|id| project.is_none_or(|p| p == site_deploy::project_of(id)))
        .filter_map(|id| {
            let live = site_deploy::live_deploy(store, &id)?;
            let url = live.url.clone()?;
            let built_by = built_by(&site_deploy::history(store, &id));
            let thumbnail = thumbnail_path(store, &live)
                .filter(|p| p.is_file())
                .map(|p| p.display().to_string());
            let state = match state(&id).as_deref() {
                Some(s @ ("live" | "paused" | "down")) => s.to_string(),
                _ => "unknown".to_string(),
            };
            let up = matches!(state.as_str(), "live" | "paused");
            let access = up.then(|| access(&id)).flatten();
            let name = match live.product {
                Some(named) => named.name,
                None => projects
                    .iter()
                    .find(|p| p.id == id)
                    .map_or_else(|| id.clone(), |p| p.name.clone()),
            };
            Some(Product {
                name,
                visibility: match access.as_deref() {
                    Some("public" | "ungated") => Some("public"),
                    Some("permissioned" | "admins") => Some("private"),
                    _ => None,
                },
                admins_only: access.as_deref() == Some("admins"),
                can_switch: state == "live"
                    && matches!(
                        access.as_deref(),
                        Some("public" | "permissioned" | "admins")
                    ),
                state,
                project: site_deploy::project_of(&id).into(),
                id,
                url,
                description: None,
                built_by,
                deployed_at: live.at,
                thumbnail,
            })
        })
        .collect();
    out.sort_by_key(|p| std::cmp::Reverse(p.deployed_at));
    out
}

/// Who pressed Deploy for the upload that is live, from the history newest first. Roll back
/// points the preview at the upload before the newest, and rolling back again undoes that, so
/// an odd number of rollbacks since the last deploy means the one before it.
fn built_by(history: &[Entry]) -> Option<String> {
    let since = history.iter().take_while(|e| e.action != "take_down");
    let backs = since.clone().take_while(|e| e.action != "deploy").count();
    let deploys: Vec<&Entry> = since.filter(|e| e.action == "deploy").collect();
    deploys
        .get(backs % 2)
        .or(deploys.first())
        .and_then(|e| e.by.clone())
}

/// Chromium-family browsers that can take a headless screenshot, in the order they're tried.
const BROWSERS: [&str; 4] = [
    "Google Chrome.app/Contents/MacOS/Google Chrome",
    "Chromium.app/Contents/MacOS/Chromium",
    "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "Brave Browser.app/Contents/MacOS/Brave Browser",
];

fn browser() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let roots = [
        Some(PathBuf::from("/Applications")),
        home.map(|h| h.join("Applications")),
    ];
    roots
        .into_iter()
        .flatten()
        .flat_map(|r| BROWSERS.map(|b| r.join(b)))
        .find(|p| p.is_file())
}

/// The arguments for a headless screenshot of `url` into `out`, with a throwaway profile, so no
/// cookies or sign-ins of the person's own browser go with the request.
fn browser_args(url: &str, out: &Path, profile: &Path) -> Vec<String> {
    [
        "--headless=new",
        "--hide-scrollbars",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--mute-audio",
        "--use-mock-keychain",
        "--window-size=1280,800",
    ]
    .map(String::from)
    .into_iter()
    .chain([
        format!("--user-data-dir={}", profile.display()),
        format!("--screenshot={}", out.display()),
        url.to_string(),
    ])
    .collect()
}

/// Only an https page whose address doesn't name this Mac or its network (a literal private
/// address, `.local` and the like); a public name that resolves privately still passes.
fn may_shoot(url: &str) -> bool {
    url.starts_with("https://") && crate::page_preview::public_page(url)
}

/// Screenshot an https page with the Mac's own Chromium-family browser, headless; false without
/// one, on a timeout, or once `stopped` says so.
pub fn shoot_with_browser(url: &str, out: &Path, stopped: &dyn Fn() -> bool) -> bool {
    let Some(program) = browser().filter(|_| may_shoot(url)) else {
        return false;
    };
    let profile = out.with_extension("profile");
    let _ = std::fs::remove_dir_all(&profile);
    let program = program.display().to_string();
    let args = browser_args(url, out, &profile);
    let cwd = std::env::temp_dir();
    let ran = crate::exec::run_until(
        crate::exec::Spec {
            program: &program,
            args: &args,
            cwd: &cwd,
            path: &crate::exec::path_for(&[]),
            stdin: None,
            timeout: Duration::from_secs(45),
        },
        stopped,
    );
    let _ = std::fs::remove_dir_all(&profile);
    matches!(ran, Ok(Some(o)) if o.success()) && out.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::site_deploy::{log, log_by, Outcome, Who};

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake";

    fn deployed(url: &str) -> Outcome {
        Outcome::Deployed {
            url: url.into(),
            skipped: vec![],
        }
    }

    fn listed(store: &Store) -> Vec<Product> {
        let access = |_: &str| Some("permissioned".to_string());
        list(store, &[], None, &|_| Some("live".into()), &access)
    }

    fn writes(bytes: &'static [u8]) -> impl Fn(&str, &Path) -> bool {
        move |_, out| std::fs::write(out, bytes).is_ok()
    }

    fn project(id: &str, name: &str) -> Project {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": name, "folder": "/tmp/x",
            "kitchen": {"host": "local", "name": "k"}
        }))
        .unwrap()
    }

    fn project_with_library(store: &Store) -> (String, Library) {
        let project = store
            .add_project(
                "Metrics",
                store.dir().to_str().unwrap(),
                crate::store::KitchenRef {
                    host: crate::store::LOCAL.into(),
                    name: "metrics".into(),
                },
            )
            .unwrap();
        let library = Library::of(store.dir(), &project.id).unwrap();
        (project.id, library)
    }

    #[test]
    fn a_public_deploy_screenshot_is_kept_under_the_hosts_name() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let (project, library) = project_with_library(&store);
        let url = "https://p1.workers.dev";
        let entry = log_by(
            &store,
            &project,
            "deploy",
            &deployed(url),
            100,
            &Who {
                by: Some("account@example.test".into()),
                ..Who::default()
            },
        );
        refresh_preview(
            &store,
            &entry,
            "Ada",
            &|| false,
            &|url| Some(url.into()),
            &writes(PNG),
        );
        let items = library.list().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].added_by, "Ada");
        assert_eq!(
            library.bytes(&items[0].id).unwrap(),
            ("image/png".into(), PNG.to_vec())
        );
    }

    #[test]
    fn named_previews_at_the_same_time_keep_separate_screenshots_in_one_library() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let (project, library) = project_with_library(&store);
        let captures = [
            ("docs", "Docs", b"\x89PNG\r\n\x1a\ndocs".as_slice()),
            ("status", "Status", b"\x89PNG\r\n\x1a\nstatus".as_slice()),
        ];
        for (key, name, png) in captures {
            let id = format!("{project}.{key}");
            let url = format!("https://{key}.workers.dev");
            let entry = log_by(
                &store,
                &id,
                "deploy",
                &deployed(&url),
                100,
                &Who {
                    product: Some(site_deploy::Named {
                        name: name.into(),
                        folder: key.into(),
                    }),
                    ..Who::default()
                },
            );
            refresh_preview(
                &store,
                &entry,
                "Ada",
                &|| false,
                &|url| Some(url.into()),
                &writes(png),
            );
            assert_eq!(
                thumbnail_path(&store, &entry).unwrap(),
                dir.path().join("thumbnails").join(id).join("100.png")
            );
        }
        let items = library.list().unwrap();
        assert_eq!(items.len(), 2);
        for (_, name, png) in captures {
            let title = format!("{name} preview screenshot");
            let item = items.iter().find(|item| item.title == title).unwrap();
            assert_eq!(library.bytes(&item.id).unwrap().1.as_slice(), png);
        }
    }

    #[test]
    fn granted_and_rollback_screenshots_stay_in_shipped() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let (project, library) = project_with_library(&store);
        let url = "https://p1.workers.dev";
        let granted = "https://p1.workers.dev/__yoke/access?grant=example";
        let deploy = log(&store, &project, "deploy", &deployed(url), 100);
        let shoot = |page: &str, out: &Path| {
            assert_eq!(page, granted);
            writes(PNG)(page, out)
        };
        refresh_preview(
            &store,
            &deploy,
            "Ada",
            &|| false,
            &|_| Some(granted.into()),
            &shoot,
        );
        assert!(thumbnail_data(&store, &project).is_some());
        assert!(library.list().unwrap().is_empty());

        let rollback = log(
            &store,
            &project,
            "roll_back",
            &Outcome::RolledBack { url: url.into() },
            200,
        );
        refresh_preview(
            &store,
            &rollback,
            "Ada",
            &|| false,
            &|url| Some(url.into()),
            &writes(PNG),
        );
        assert!(thumbnail_path(&store, &rollback).unwrap().is_file());
        assert!(library.list().unwrap().is_empty());
    }

    #[test]
    fn stopping_during_a_public_capture_prevents_keeping_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let (project, library) = project_with_library(&store);
        let entry = log(
            &store,
            &project,
            "deploy",
            &deployed("https://p1.workers.dev"),
            100,
        );
        let stopped = Cell::new(false);
        let shoot = |page: &str, out: &Path| {
            stopped.set(true);
            writes(PNG)(page, out)
        };
        refresh_preview(
            &store,
            &entry,
            "Ada",
            &|| stopped.get(),
            &|url| Some(url.into()),
            &shoot,
        );
        assert!(library.list().unwrap().is_empty());
    }

    #[test]
    fn a_deploy_is_a_product_with_its_fields_and_thumbnail() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let who = Who {
            by: Some("Ada Lovelace".into()),
            commit: Some("aaaaaaa".into()),
            product: None,
        };
        let url = "https://p1.workers.dev";
        let up = log_by(&store, "P1", "deploy", &deployed(url), 100, &who);
        let shot = refresh(&store, &up, &|| false, &writes(PNG)).expect("a screenshot");
        assert_eq!(shot, dir.path().join("thumbnails/P1/100.png"));
        log(
            &store,
            "P2",
            "deploy",
            &Outcome::Refused {
                reason: "no".into(),
            },
            101,
        );
        let products = list(
            &store,
            &[project("P1", "Metrics")],
            None,
            &|_| Some("live".into()),
            &|_| Some("permissioned".into()),
        );
        assert_eq!(
            products,
            [Product {
                id: "P1".into(),
                project: "P1".into(),
                name: "Metrics".into(),
                url: url.into(),
                visibility: Some("private"),
                admins_only: false,
                can_switch: true,
                state: "live".into(),
                description: None,
                built_by: Some("Ada Lovelace".into()),
                deployed_at: 100,
                thumbnail: Some(shot.display().to_string()),
            }],
            "a refused deploy is no product"
        );
    }

    #[test]
    fn a_failed_screenshot_leaves_the_deploy_live_without_a_thumbnail() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let url = "https://p1.workers.dev";
        let older = dir.path().join("thumbnails/P1");
        std::fs::create_dir_all(older.join("50.png.profile")).unwrap();
        std::fs::write(older.join("50.png.profile/Cookies"), "x").unwrap();
        std::fs::write(older.join("50.png"), PNG).unwrap();
        let up = log(&store, "P1", "deploy", &deployed(url), 100);
        assert_eq!(refresh(&store, &up, &|| false, &|_, _| false), None);
        assert!(
            !older.exists(),
            "an older shot and a left-behind profile go too"
        );
        assert_eq!(
            refresh(&store, &up, &|| false, &writes(b"<html>error</html>")),
            None
        );
        let products = listed(&store);
        assert_eq!(products.len(), 1);
        assert_eq!(products[0].url, url);
        assert_eq!(
            products[0].name, "P1",
            "a removed project is named by its id"
        );
        assert_eq!(products[0].thumbnail, None);
        assert_eq!(site_deploy::live(&store, "P1").as_deref(), Some(url));
        let left: Vec<_> = std::fs::read_dir(dir.path().join("thumbnails/P1"))
            .map(|d| d.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        assert!(left.is_empty(), "no half-written file stays: {left:?}");
    }

    #[test]
    fn a_redeploy_or_rollback_refreshes_the_thumbnail_and_a_takedown_ends_the_product() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let url = "https://p1.workers.dev";
        let first = log(&store, "P1", "deploy", &deployed(url), 100);
        refresh(&store, &first, &|| false, &writes(PNG)).unwrap();
        let second = log(&store, "P1", "deploy", &deployed(url), 200);
        assert_eq!(
            listed(&store)[0].thumbnail,
            None,
            "the older page's screenshot never stands for the new deploy"
        );
        let shot = refresh(&store, &second, &|| false, &writes(PNG)).unwrap();
        assert_eq!(
            listed(&store)[0].thumbnail,
            Some(shot.display().to_string())
        );
        assert!(
            !dir.path().join("thumbnails/P1/100.png").exists(),
            "the old one is gone"
        );
        let back = log(
            &store,
            "P1",
            "roll_back",
            &Outcome::RolledBack { url: url.into() },
            300,
        );
        let rolled = refresh(&store, &back, &|| false, &writes(PNG)).unwrap();
        let p = &listed(&store)[0];
        assert_eq!(
            (p.deployed_at, p.thumbnail.clone()),
            (300, Some(rolled.display().to_string()))
        );
        log(&store, "P1", "take_down", &Outcome::TakenDown, 400);
        forget(&store, "P1");
        assert!(listed(&store).is_empty());
        assert!(!dir.path().join("thumbnails/P1").exists());
    }

    #[test]
    fn a_screenshot_of_a_page_that_stopped_being_live_while_it_was_taken_is_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let url = "https://p1.workers.dev";
        let thumbs = dir.path().join("thumbnails/P1");
        let first = log(&store, "P1", "deploy", &deployed(url), 100);
        let newer = |_: &str, out: &Path| {
            log(&store, "P1", "deploy", &deployed(url), 200);
            std::fs::write(out, PNG).is_ok()
        };
        assert_eq!(
            refresh(&store, &first, &|| false, &newer),
            None,
            "a newer deploy came first"
        );
        let second = site_deploy::live_deploy(&store, "P1").unwrap();
        refresh(&store, &second, &|| false, &writes(PNG)).unwrap();
        assert_eq!(
            listed(&store)[0].thumbnail,
            Some(thumbs.join("200.png").display().to_string())
        );
        assert_eq!(
            std::fs::read_dir(&thumbs).unwrap().count(),
            1,
            "only the live one's file"
        );

        let back = log(
            &store,
            "P1",
            "roll_back",
            &Outcome::RolledBack { url: url.into() },
            200,
        );
        let taken_down = |_: &str, out: &Path| {
            log(&store, "P1", "take_down", &Outcome::TakenDown, 300);
            forget(&store, "P1");
            std::fs::write(out, PNG).is_ok()
        };
        assert_eq!(refresh(&store, &back, &|| false, &taken_down), None);
        assert!(!thumbs.exists(), "nothing of a taken-down page stays");
        assert_eq!(
            refresh(&store, &back, &|| false, &writes(PNG)),
            None,
            "no shot once it's down"
        );
        assert!(!thumbs.exists());
    }

    #[test]
    fn built_by_names_whoever_deployed_the_upload_a_rollback_left_live() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let url = "https://p1.workers.dev";
        let by = |n: &str| Who {
            by: Some(n.into()),
            ..Who::default()
        };
        let built = |s: &Store| listed(s)[0].built_by.clone();
        log_by(&store, "P1", "deploy", &deployed(url), 1, &by("Ada"));
        log_by(&store, "P1", "deploy", &deployed(url), 2, &by("Grace"));
        log_by(
            &store,
            "P1",
            "deploy",
            &Outcome::Refused {
                reason: "no".into(),
            },
            3,
            &by("Linus"),
        );
        assert_eq!(
            built(&store).as_deref(),
            Some("Grace"),
            "a refused deploy built nothing"
        );
        let back = Outcome::RolledBack { url: url.into() };
        log_by(&store, "P1", "roll_back", &back, 4, &by("Linus"));
        assert_eq!(
            built(&store).as_deref(),
            Some("Ada"),
            "the upload before is live"
        );
        log_by(&store, "P1", "roll_back", &back, 5, &by("Linus"));
        assert_eq!(
            built(&store).as_deref(),
            Some("Grace"),
            "rolling back again undoes it"
        );
    }

    #[test]
    fn state_is_the_relays_word_and_never_live_when_it_cant_say() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        for (id, at) in [("L", 1), ("P", 2), ("D", 3), ("U", 4), ("N", 5)] {
            log(&store, id, "deploy", &deployed("https://x.workers.dev"), at);
        }
        let relay = |id: &str| match id {
            "L" => Some("live".to_string()),
            "P" => Some("paused".to_string()),
            "D" => Some("down".to_string()),
            "N" => Some("none".to_string()),
            "U" => Some("deploying".to_string()),
            _ => None,
        };
        let states: Vec<_> = list(&store, &[], None, &relay, &|_| None)
            .into_iter()
            .map(|p| (p.id, p.state))
            .collect();
        let want = [
            // This account never deployed it; the one that did may still have it up.
            ("N", "unknown"),
            ("U", "unknown"),
            ("D", "down"),
            ("P", "paused"),
            ("L", "live"),
        ];
        assert_eq!(states, want.map(|(a, b)| (a.to_string(), b.to_string())));
        let one = list(&store, &[], Some("P"), &relay, &|_| None);
        assert_eq!(one.len(), 1, "one project's products");
        assert_eq!(one[0].state, "paused");
    }

    #[test]
    fn visibility_is_the_relays_word_and_is_asked_only_of_a_preview_that_is_up() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        // Project id, the relay's state, its access, then what the product says.
        let cases = [
            ("A", "live", Some("permissioned"), Some("private"), true),
            ("B", "live", Some("public"), Some("public"), true),
            ("I", "live", Some("admins"), Some("private"), true),
            ("C", "live", Some("ungated"), Some("public"), false),
            ("D", "paused", Some("permissioned"), Some("private"), false),
            ("E", "live", None, None, false),
            // The relay also calls a preview this account doesn't have ungated: no word on this one.
            ("F", "none", Some("ungated"), None, false),
            ("H", "down", Some("public"), None, false),
            ("G", "odd", Some("public"), None, false),
        ];
        for (at, case) in cases.iter().enumerate() {
            let up = deployed("https://x.workers.dev");
            log(&store, case.0, "deploy", &up, at as i64);
        }
        let case = |id: &str| *cases.iter().find(|c| c.0 == id).unwrap();
        let asked = std::cell::RefCell::new(Vec::new());
        let access = |id: &str| {
            asked.borrow_mut().push(id.to_string());
            case(id).2.map(String::from)
        };
        let state = |id: &str| Some(case(id).1.to_string());
        for p in list(&store, &[], None, &state, &access) {
            let want = case(&p.id);
            assert_eq!((p.visibility, p.can_switch), (want.3, want.4), "{want:?}");
            assert_eq!(p.admins_only, p.id == "I", "{want:?}");
        }
        asked.borrow_mut().sort();
        assert_eq!(*asked.borrow(), ["A", "B", "C", "D", "E", "I"]);
    }

    #[test]
    fn a_permissioned_page_is_shot_through_the_hosts_one_use_link() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let url = "https://p1.workers.dev";
        let link = "https://p1.workers.dev/__yoke/access?grant=once";
        let up = log(&store, "P1", "deploy", &deployed(url), 100);
        let shot = std::cell::RefCell::new(Vec::new());
        let shoot = |page: &str, out: &Path| {
            shot.borrow_mut().push(page.to_string());
            std::fs::write(out, PNG).is_ok()
        };
        let unopened = |_: &str| None;
        let none = refresh(&store, &up, &|| false, &shoot_as_host(&unopened, &shoot));
        assert_eq!(none, None, "no picture of the sign-in page instead");
        let opens = |page: &str| (page == url).then(|| link.to_string());
        refresh(&store, &up, &|| false, &shoot_as_host(&opens, &shoot)).expect("a screenshot");
        assert_eq!(*shot.borrow(), [link]);
    }

    #[test]
    fn no_screenshot_is_taken_while_everything_is_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let up = log(
            &store,
            "P1",
            "deploy",
            &deployed("https://p1.workers.dev"),
            1,
        );
        let called = std::cell::Cell::new(false);
        let shoot = |_: &str, _: &Path| {
            called.set(true);
            true
        };
        assert_eq!(refresh(&store, &up, &|| true, &shoot), None);
        assert!(!called.get(), "the browser never starts");
        assert_eq!(listed(&store)[0].thumbnail, None);
    }

    #[test]
    fn sends_only_the_live_products_screenshot() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let up = log(
            &store,
            "P1",
            "deploy",
            &deployed("https://p1.workers.dev"),
            1,
        );
        assert_eq!(thumbnail_data(&store, "P1"), None, "no screenshot yet");
        refresh(&store, &up, &|| false, &writes(PNG)).unwrap();
        let data = thumbnail_data(&store, "P1").unwrap();
        assert_eq!(data, "data:image/png;base64,iVBORw0KGgpmYWtl");
        log(&store, "P1", "take_down", &Outcome::TakenDown, 2);
        assert_eq!(
            thumbnail_data(&store, "P1"),
            None,
            "a taken-down product has none"
        );
        assert_eq!(thumbnail_data(&store, "../P1"), None);

        let up = log(
            &store,
            "P2",
            "deploy",
            &deployed("https://p2.workers.dev"),
            3,
        );
        let file = thumbnail_path(&store, &up).unwrap();
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let sized = |n: usize| [PNG, &vec![0u8; n - PNG.len()]].concat();
        std::fs::write(&file, sized(MAX_THUMBNAIL as usize)).unwrap();
        assert!(thumbnail_data(&store, "P2").is_some(), "at the cap");
        std::fs::write(&file, sized(MAX_THUMBNAIL as usize + 1)).unwrap();
        assert_eq!(thumbnail_data(&store, "P2"), None, "over the cap");
        std::fs::write(&file, b"<html>not a png</html>").unwrap();
        assert_eq!(thumbnail_data(&store, "P2"), None, "not a PNG");
    }

    #[test]
    fn lists_newest_first_and_never_puts_an_odd_id_in_a_path() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log(&store, "A", "deploy", &deployed("https://a.workers.dev"), 1);
        log(&store, "B", "deploy", &deployed("https://b.workers.dev"), 2);
        let ids: Vec<_> = listed(&store).into_iter().map(|p| p.id).collect();
        assert_eq!(ids, ["B", "A"]);
        let odd = log(
            &store,
            "../x",
            "deploy",
            &deployed("https://c.workers.dev"),
            3,
        );
        assert_eq!(refresh(&store, &odd, &|| false, &writes(PNG)), None);
        assert!(!dir.path().join("x").exists());
        for odd in ["", ".", "..", "A.", ".A", "A.b.c", "A.b/c"] {
            assert_eq!(folder(&store, odd), None, "{odd}");
        }
    }

    #[test]
    fn a_projects_products_are_listed_and_pictured_apart() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let who = Who {
            product: Some(site_deploy::Named {
                name: "Docs".into(),
                folder: "docs".into(),
            }),
            ..Who::default()
        };
        let own = log(
            &store,
            "P1",
            "deploy",
            &deployed("https://a.workers.dev"),
            1,
        );
        let url = deployed("https://b.workers.dev");
        let docs = log_by(&store, "P1.k1", "deploy", &url, 2, &who);
        log(
            &store,
            "P2",
            "deploy",
            &deployed("https://c.workers.dev"),
            3,
        );
        for up in [&own, &docs] {
            refresh(&store, up, &|| false, &writes(PNG)).unwrap();
        }
        let projects = [project("P1", "Metrics"), project("P2", "Other")];
        let shown = |of: Option<&str>| -> Vec<_> {
            let paused = |id: &str| Some(if id == "P1.k1" { "paused" } else { "live" }.into());
            list(&store, &projects, of, &paused, &|_| None)
                .into_iter()
                .map(|p| (p.id, p.project, p.name, p.state, p.thumbnail.is_some()))
                .collect()
        };
        let row = |id: &str, name: &str, state: &str| {
            (
                id.to_string(),
                "P1".to_string(),
                name.to_string(),
                state.to_string(),
                true,
            )
        };
        let metrics = row("P1", "Metrics", "live");
        assert_eq!(
            shown(Some("P1")),
            [row("P1.k1", "Docs", "paused"), metrics.clone()]
        );
        assert_eq!(shown(None).len(), 3);
        log(&store, "P1.k1", "take_down", &Outcome::TakenDown, 4);
        forget(&store, "P1.k1");
        assert_eq!(shown(Some("P1")), [metrics], "the other's picture stays");
    }

    #[test]
    fn the_browser_screenshot_uses_a_throwaway_profile_and_only_https() {
        let args = browser_args(
            "https://a.workers.dev",
            Path::new("/t/1.png.part"),
            Path::new("/t/prof"),
        );
        assert!(args.contains(&"--headless=new".to_string()));
        assert!(args.contains(&"--user-data-dir=/t/prof".to_string()));
        assert!(args.contains(&"--screenshot=/t/1.png.part".to_string()));
        assert_eq!(
            args.last().map(String::as_str),
            Some("https://a.workers.dev")
        );
        assert!(may_shoot("https://a.workers.dev/"));
        for url in [
            "https://192.168.1.4/",
            "https://nas.local/",
            "http://a.workers.dev/",
        ] {
            assert!(!may_shoot(url), "{url}");
        }
        assert!(!shoot_with_browser(
            "file:///etc/passwd",
            Path::new("/nonexistent/x.png"),
            &|| false
        ));
    }
}
