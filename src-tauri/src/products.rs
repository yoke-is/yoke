//! Products: everything deployed from Yoke that is out now. Each live preview in
//! `deploys.jsonl` is one, with a screenshot of its page that this Mac takes after each deploy and
//! rollback, kept in `thumbnails/<project>/<at>.png` beside the log. A thumbnail is named after
//! the deploy it shows, so a newer deploy never shows an older page: until its own screenshot
//! lands, or when it can't be taken, the product has none and the UI shows a placeholder.
use crate::site_deploy::{self, Entry};
use crate::store::{Project, Store};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

const DIR: &str = "thumbnails";

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Product {
    /// The project's Yoke id.
    pub project: String,
    pub name: String,
    pub url: String,
    /// `public`: every preview today is a public address.
    pub visibility: &'static str,
    pub description: Option<String>,
    /// Who pressed Deploy for the upload that is live.
    pub built_by: Option<String>,
    /// When the preview took its current state (a deploy or a rollback), in seconds.
    pub deployed_at: i64,
    /// The screenshot's path on this Mac; `None` shows a placeholder.
    pub thumbnail: Option<String>,
}

/// Yoke ids are ULIDs; anything else never becomes part of a path.
fn safe(project: &str) -> bool {
    !project.is_empty()
        && project
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn folder(store: &Store, project: &str) -> Option<PathBuf> {
    safe(project).then(|| store.dir().join(DIR).join(project))
}

/// Where the screenshot of the preview that `entry` put live goes.
pub fn thumbnail_path(store: &Store, entry: &Entry) -> Option<PathBuf> {
    folder(store, &entry.project).map(|d| d.join(format!("{}.png", entry.at)))
}

/// Takes a screenshot of `url` into the file at the given path; true when it wrote one.
pub type Shoot<'a> = &'a dyn Fn(&str, &Path) -> bool;

/// Screenshot the page a deploy or rollback that went through put live, replacing the project's
/// older thumbnails. A screenshot that fails leaves none; the deploy is untouched either way.
pub fn refresh(store: &Store, entry: &Entry, shoot: Shoot) -> Option<PathBuf> {
    let url = entry.url.as_deref().filter(|_| entry.ok)?;
    let path = thumbnail_path(store, entry)?;
    let dir = path.parent()?;
    std::fs::create_dir_all(dir).ok()?;
    let part = path.with_extension("png.part");
    let _ = std::fs::remove_file(&part);
    let shot = shoot(url, &part) && is_png(&part);
    for old in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = old.path();
        if p != path && p != part {
            let _ = std::fs::remove_file(p);
        }
    }
    if shot && std::fs::rename(&part, &path).is_ok() {
        Some(path)
    } else {
        let _ = std::fs::remove_file(&part);
        None
    }
}

fn is_png(path: &Path) -> bool {
    let mut head = [0u8; 8];
    std::fs::File::open(path)
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut head))
        .is_ok()
        && head == *b"\x89PNG\r\n\x1a\n"
}

/// Delete a project's thumbnails: its preview was taken down.
pub fn forget(store: &Store, project: &str) {
    if let Some(d) = folder(store, project) {
        let _ = std::fs::remove_dir_all(d);
    }
}

/// Every live preview, newest first. A project no longer in Yoke still lists its preview, by id,
/// because the page is still out.
pub fn list(store: &Store, projects: &[Project]) -> Vec<Product> {
    let mut out: Vec<Product> = site_deploy::logged_projects(store)
        .into_iter()
        .filter_map(|id| {
            let live = site_deploy::live_deploy(store, &id)?;
            let url = live.url.clone()?;
            let built_by = site_deploy::history(store, &id)
                .into_iter()
                .take_while(|e| e.action != "take_down")
                .find(|e| e.action == "deploy")
                .and_then(|e| e.by);
            let thumbnail = thumbnail_path(store, &live)
                .filter(|p| p.is_file())
                .map(|p| p.display().to_string());
            Some(Product {
                name: projects
                    .iter()
                    .find(|p| p.id == id)
                    .map_or_else(|| id.clone(), |p| p.name.clone()),
                project: id,
                url,
                visibility: "public",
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

/// Screenshot an https page with the Mac's own Chromium-family browser, headless; false without
/// one, on a timeout, or once `stopped` says so.
pub fn shoot_with_browser(url: &str, out: &Path, stopped: &dyn Fn() -> bool) -> bool {
    let Some(program) = browser().filter(|_| url.starts_with("https://")) else {
        return false;
    };
    let Some(profile) = out.parent().map(|d| d.join(".browser-profile")) else {
        return false;
    };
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

    #[test]
    fn a_deploy_is_a_product_with_its_fields_and_thumbnail() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let who = Who {
            by: Some("Ada Lovelace".into()),
            commit: Some("aaaaaaa".into()),
        };
        let url = "https://p1.workers.dev";
        let up = log_by(&store, "P1", "deploy", &deployed(url), 100, &who);
        let shot = refresh(&store, &up, &writes(PNG)).expect("a screenshot");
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
        let list = list(&store, &[project("P1", "Metrics")]);
        assert_eq!(
            list,
            [Product {
                project: "P1".into(),
                name: "Metrics".into(),
                url: url.into(),
                visibility: "public",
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
        let up = log(&store, "P1", "deploy", &deployed(url), 100);
        assert_eq!(refresh(&store, &up, &|_, _| false), None);
        assert_eq!(refresh(&store, &up, &writes(b"<html>error</html>")), None);
        let products = list(&store, &[]);
        assert_eq!(products.len(), 1);
        assert_eq!(products[0].url, url);
        assert_eq!(
            products[0].name, "P1",
            "a removed project is named by its id"
        );
        assert_eq!(products[0].thumbnail, None);
        assert_eq!(site_deploy::live(&store, "P1").as_deref(), Some(url));
        let left: Vec<_> = std::fs::read_dir(dir.path().join("thumbnails/P1"))
            .unwrap()
            .collect();
        assert!(left.is_empty(), "no half-written file stays: {left:?}");
    }

    #[test]
    fn a_redeploy_or_rollback_refreshes_the_thumbnail_and_a_takedown_ends_the_product() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let url = "https://p1.workers.dev";
        let first = log(&store, "P1", "deploy", &deployed(url), 100);
        refresh(&store, &first, &writes(PNG)).unwrap();
        let second = log(&store, "P1", "deploy", &deployed(url), 200);
        assert_eq!(
            list(&store, &[])[0].thumbnail,
            None,
            "the older page's screenshot never stands for the new deploy"
        );
        let shot = refresh(&store, &second, &writes(PNG)).unwrap();
        assert_eq!(
            list(&store, &[])[0].thumbnail,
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
        let rolled = refresh(&store, &back, &writes(PNG)).unwrap();
        let p = &list(&store, &[])[0];
        assert_eq!(
            (p.deployed_at, p.thumbnail.clone()),
            (300, Some(rolled.display().to_string()))
        );
        log(&store, "P1", "take_down", &Outcome::TakenDown, 400);
        forget(&store, "P1");
        assert!(list(&store, &[]).is_empty());
        assert!(!dir.path().join("thumbnails/P1").exists());
    }

    #[test]
    fn lists_newest_first_and_never_puts_an_odd_id_in_a_path() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log(&store, "A", "deploy", &deployed("https://a.workers.dev"), 1);
        log(&store, "B", "deploy", &deployed("https://b.workers.dev"), 2);
        let ids: Vec<_> = list(&store, &[]).into_iter().map(|p| p.project).collect();
        assert_eq!(ids, ["B", "A"]);
        let odd = log(
            &store,
            "../x",
            "deploy",
            &deployed("https://c.workers.dev"),
            3,
        );
        assert_eq!(refresh(&store, &odd, &writes(PNG)), None);
        assert!(!dir.path().join("x").exists());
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
        assert!(!shoot_with_browser(
            "file:///etc/passwd",
            Path::new("/nonexistent/x.png"),
            &|| false
        ));
    }
}
