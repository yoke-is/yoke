//! Auto-update. A check fetches the signed `latest.json`, downloads a newer release, makes sure
//! the bundle is signed by this app's own Developer ID team and notarized, and holds it in memory
//! until the user chooses "Restart to update".
//!
//! Installing replaces the bundle on disk, and macOS ties a microphone grant to the bundle the
//! process was launched from, so a running Yoke whose bundle was swapped underneath it loses the
//! mic. The install therefore happens only on the way into a restart, never in the background.
//! An update that is never applied costs one repeated download at the next launch.
//!
//! The plugin itself checks the minisign signature, installs only a strictly newer version, and
//! (with `requireSignedVersion`) only the version the signature was made for.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use serde::Serialize;
use tauri::async_runtime::Mutex;
use tauri::{AppHandle, Runtime, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// A downloaded, vetted update waiting for a restart, and a lock that makes overlapping checks
/// (a timer and a click) share one download. The update's own lock is held only briefly, so a
/// restart never waits for a check still downloading.
#[derive(Default)]
pub struct Staged {
    update: Mutex<Option<(Update, Vec<u8>)>>,
    checking: Mutex<()>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Outcome {
    UpToDate,
    Ready { version: String },
    Error { message: String },
}

/// How often to check in the background, and (test builds only) how long after showing the
/// update prompt the UI restarts by itself, standing in for the click on "Restart to update".
#[derive(Debug, PartialEq, Serialize)]
pub struct Schedule {
    check_ms: u64,
    e2e_restart_ms: Option<u64>,
}

#[tauri::command]
pub fn update_schedule() -> Schedule {
    if cfg!(feature = "update-e2e") {
        Schedule { check_ms: 15_000, e2e_restart_ms: Some(5_000) }
    } else {
        Schedule { check_ms: 3_600_000, e2e_restart_ms: None }
    }
}

#[tauri::command]
pub async fn app_version<R: Runtime>(app: AppHandle<R>) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub async fn update_check<R: Runtime>(app: AppHandle<R>, staged: State<'_, Staged>) -> Result<Outcome, ()> {
    Ok(check(&app, &staged).await)
}

/// Checks in the background while `auto()` says automatic updates are on: about hourly, a few
/// minutes after a failed check (three in a row at most) and right after a wake. A ready update
/// reaches the window as `update-ready`. This runs here, not in the web view, because the web
/// view stops its timers while the window is hidden.
pub fn spawn_checks<R: Runtime>(app: AppHandle<R>, auto: impl Fn() -> bool + Send + 'static) {
    use tauri::{Emitter, Manager};
    let every = Duration::from_millis(update_schedule().check_ms);
    let tick = (every / 4).min(Duration::from_secs(60));
    std::thread::spawn(move || {
        let (mut last_check, mut last_tick, mut failures) = (SystemTime::now(), SystemTime::now(), 0);
        loop {
            std::thread::sleep(tick);
            let now = SystemTime::now();
            let since = |t: SystemTime| now.duration_since(t).unwrap_or_default();
            let woke = since(last_tick) > 3 * tick;
            last_tick = now;
            if woke {
                failures = 0;
            }
            if !(woke || since(last_check) >= every) || !auto() {
                continue;
            }
            last_check = now;
            match tauri::async_runtime::block_on(check(&app, app.state::<Staged>().inner())) {
                Outcome::Error { .. } => {
                    failures += 1;
                    last_check = retry_from(now, every, failures);
                }
                ready @ Outcome::Ready { .. } => {
                    failures = 0;
                    let _ = app.emit("update-ready", ready);
                }
                Outcome::UpToDate => failures = 0,
            }
        }
    });
}

/// The "last check" to count from after the `failures`-th failed check in a row, so the next
/// comes five minutes later rather than a whole interval (just after a wake, the network may
/// not be back yet). From the fourth, the full interval, so a broken release isn't downloaded
/// every few minutes.
fn retry_from(now: SystemTime, every: Duration, failures: u32) -> SystemTime {
    if failures > 3 { now } else { now - every + Duration::from_secs(300).min(every) }
}

async fn check<R: Runtime>(app: &AppHandle<R>, staged: &Staged) -> Outcome {
    let _one_at_a_time = staged.checking.lock().await;
    let held = staged.update.lock().await.as_ref().map(|(update, _)| update.version.clone());
    let found = match fetch(app, held.as_deref()).await {
        Ok(Some((update, bytes))) => {
            let version = update.version.clone();
            *staged.update.lock().await = Some((update, bytes));
            Ok(Some(version))
        }
        other => other.map(|_| None),
    };
    report(held, found)
}

/// What a check says, given the version already staged and what this check newly staged: a
/// staged update stays ready unless the feed offers a different release (newer, or a rollback).
fn report(held: Option<String>, found: Result<Option<String>, String>) -> Outcome {
    match (found, held) {
        (Ok(Some(version)), _) | (Ok(None) | Err(_), Some(version)) => Outcome::Ready { version },
        (Ok(None), None) => Outcome::UpToDate,
        (Err(message), None) => Outcome::Error { message },
    }
}

/// Replace the bundle with the staged update and start it.
#[tauri::command]
pub async fn update_restart<R: Runtime>(app: AppHandle<R>, staged: State<'_, Staged>) -> Result<(), String> {
    let slot = staged.update.lock().await;
    let (update, bytes) = slot.clone().ok_or("no update is ready")?;
    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    app.restart()
}

/// Download and vet a release newer than this app, unless it is the one already staged.
async fn fetch<R: Runtime>(app: &AppHandle<R>, held: Option<&str>) -> Result<Option<(Update, Vec<u8>)>, String> {
    let s = |e: &dyn std::fmt::Display| e.to_string();
    let own = tauri::async_runtime::spawn_blocking(|| {
        let exe = std::env::current_exe().ok()?;
        team_of(&codesign_info(&bundle_of(&exe)?))
    });
    let team = own
        .await
        .map_err(|e| s(&e))?
        .ok_or("this copy of Yoke isn't signed with a Developer ID, so it doesn't update itself")?;
    // A stalled connection (a Mac asleep mid-download) must not block later checks forever.
    let limit = std::time::Duration::from_secs(600);
    let updater = app.updater_builder().timeout(limit).build().map_err(|e| s(&e))?;
    let Some(mut update) = updater.check().await.map_err(|e| s(&e))? else {
        return Ok(None);
    };
    if held == Some(update.version.as_str()) {
        return Ok(None);
    }
    // The check's timeout doesn't carry over to the download.
    update.timeout = Some(limit);
    let bytes = update.download(|_, _| {}, || {}).await.map_err(|e| s(&e))?;
    let copy = bytes.clone();
    tauri::async_runtime::spawn_blocking(move || vet(&copy, &team))
        .await
        .map_err(|e| s(&e))??;
    Ok(Some((update, bytes)))
}

/// The app bundle holding `exe` (`X.app/Contents/MacOS/exe`), if it is in one.
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let app = exe.ancestors().nth(3)?;
    (app.extension()? == "app").then(|| app.to_path_buf())
}

/// The app at the top of an unpacked update.
fn app_in(dir: &Path) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .find(|p| p.extension().is_some_and(|x| x == "app") && p.is_dir())
}

/// Unpack the update and check what Gatekeeper and codesign say about it.
fn vet(tar_gz: &[u8], team: &str) -> Result<(), String> {
    struct Gone(PathBuf);
    impl Drop for Gone {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = Gone(std::env::temp_dir().join(format!("yoke-update-{}", std::process::id())));
    let _ = std::fs::remove_dir_all(&dir.0);
    std::fs::create_dir_all(&dir.0).map_err(|e| e.to_string())?;
    let archive = dir.0.join("update.tar.gz");
    std::fs::write(&archive, tar_gz).map_err(|e| e.to_string())?;
    let untar = Command::new("/usr/bin/tar").arg("-xzf").arg(&archive).arg("-C").arg(&dir.0).status();
    if !untar.is_ok_and(|s| s.success()) {
        return Err("the update could not be unpacked".into());
    }
    let app = app_in(&dir.0).ok_or("the update holds no app")?;
    let verified = Command::new("/usr/bin/codesign").args(["--verify", "--strict", "--deep"]).arg(&app).status();
    if !verified.is_ok_and(|s| s.success()) {
        return Err("the update's signature is not valid".into());
    }
    match team_of(&codesign_info(&app)) {
        Some(t) if t == team => {}
        other => return Err(format!("the update is signed by {}, not by this app's team {team}", other.as_deref().unwrap_or("no team"))),
    }
    let spctl = Command::new("/usr/sbin/spctl").args(["-a", "-t", "exec", "-vv"]).arg(&app).output();
    let said = spctl.map(|o| String::from_utf8_lossy(&o.stderr).into_owned()).unwrap_or_default();
    if !notarized(&said) {
        return Err("Gatekeeper doesn't accept the update as notarized".into());
    }
    Ok(())
}

fn codesign_info(app: &Path) -> String {
    Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=2"])
        .arg(app)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stderr).into_owned())
        .unwrap_or_default()
}

/// The Developer ID team in `codesign -dv` output; none for ad-hoc signatures.
pub fn team_of(info: &str) -> Option<String> {
    info.lines()
        .find_map(|l| l.strip_prefix("TeamIdentifier="))
        .map(str::trim)
        .filter(|t| !t.is_empty() && *t != "not set")
        .map(str::to_string)
}

/// Whether `spctl -a -vv` accepted the app as a notarized Developer ID app.
pub fn notarized(spctl: &str) -> bool {
    let mut lines = spctl.lines().map(str::trim);
    lines.clone().next().is_some_and(|l| l.ends_with(": accepted")) && lines.any(|l| l == "source=Notarized Developer ID")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn team_comes_from_codesign_and_ad_hoc_has_none() {
        let signed = "Executable=/A/Yoke.app/Contents/MacOS/yoke\nIdentifier=is.yoke.app\nTeamIdentifier=ABCDE12345\nSealed Resources version=2";
        assert_eq!(team_of(signed).as_deref(), Some("ABCDE12345"));
        assert_eq!(team_of("Signature=adhoc\nTeamIdentifier=not set"), None);
        assert_eq!(team_of("code object is not signed at all"), None);
    }

    #[test]
    fn only_a_notarized_developer_id_app_passes() {
        assert!(notarized("/t/Yoke.app: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: X (T)"));
        assert!(!notarized("/t/Yoke.app: accepted\nsource=Unnotarized Developer ID"));
        assert!(!notarized("/t/Yoke.app: rejected\nsource=Notarized Developer ID"));
        assert!(!notarized(""));
    }

    #[test]
    fn the_bundle_is_three_levels_above_the_binary() {
        let p = |s: &str| bundle_of(Path::new(s));
        assert_eq!(p("/Applications/Yoke.app/Contents/MacOS/yoke"), Some(PathBuf::from("/Applications/Yoke.app")));
        assert_eq!(p("/repo/src-tauri/target/debug/yoke"), None);
        assert_eq!(p("/yoke"), None);
    }

    #[test]
    fn the_unpacked_update_must_hold_an_app_folder() {
        let dir = std::env::temp_dir().join(format!("yoke-app-in-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("update.tar.gz"), b"x").unwrap();
        std::fs::write(dir.join("Fake.app"), b"a file, not a bundle").unwrap();
        assert_eq!(app_in(&dir), None);
        std::fs::create_dir_all(dir.join("Yoke.app/Contents")).unwrap();
        assert_eq!(app_in(&dir), Some(dir.join("Yoke.app")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_test_builds_shorten_the_check_or_restart_by_themselves() {
        let s = update_schedule();
        if cfg!(feature = "update-e2e") {
            assert_eq!(s, Schedule { check_ms: 15_000, e2e_restart_ms: Some(5_000) });
        } else {
            assert_eq!(s, Schedule { check_ms: 3_600_000, e2e_restart_ms: None });
        }
    }

    #[test]
    fn a_failed_check_is_retried_soon_three_times_then_hourly() {
        let (now, hour) = (SystemTime::UNIX_EPOCH + Duration::from_secs(86_400), Duration::from_secs(3600));
        assert_eq!(retry_from(now, hour, 1), now - hour + Duration::from_secs(300));
        assert_eq!(retry_from(now, hour, 3), now - hour + Duration::from_secs(300));
        assert_eq!(retry_from(now, hour, 4), now);
        assert_eq!(retry_from(now, Duration::from_secs(15), 1), now);
    }

    #[test]
    fn a_staged_update_gives_way_only_to_another_release_from_the_feed() {
        let ready = |v: &str| Outcome::Ready { version: v.into() };
        assert_eq!(report(Some("0.2.0".into()), Ok(Some("0.3.0".into()))), ready("0.3.0"));
        assert_eq!(report(Some("0.2.0".into()), Ok(None)), ready("0.2.0"));
        assert_eq!(report(Some("0.2.0".into()), Err("offline".into())), ready("0.2.0"));
        assert_eq!(report(None, Ok(Some("0.2.0".into()))), ready("0.2.0"));
        assert_eq!(report(None, Ok(None)), Outcome::UpToDate);
        assert_eq!(report(None, Err("offline".into())), Outcome::Error { message: "offline".into() });
    }

    #[test]
    fn outcomes_reach_the_ui_tagged() {
        let json = |o: Outcome| serde_json::to_string(&o).unwrap();
        assert_eq!(json(Outcome::UpToDate), r#"{"kind":"up-to-date"}"#);
        assert_eq!(json(Outcome::Ready { version: "0.2.0".into() }), r#"{"kind":"ready","version":"0.2.0"}"#);
        assert_eq!(json(Outcome::Error { message: "x".into() }), r#"{"kind":"error","message":"x"}"#);
    }
}
