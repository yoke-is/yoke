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
        Schedule {
            check_ms: 15_000,
            e2e_restart_ms: Some(5_000),
        }
    } else {
        Schedule {
            check_ms: 3_600_000,
            e2e_restart_ms: None,
        }
    }
}

#[tauri::command]
pub async fn app_version<R: Runtime>(app: AppHandle<R>) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub async fn update_check<R: Runtime>(
    app: AppHandle<R>,
    stop: State<'_, std::sync::Arc<crate::stop::Stop>>,
) -> Result<Outcome, String> {
    let stop = std::sync::Arc::clone(stop.inner());
    // one-shot: one update check the person asked for
    let checked = tauri::async_runtime::spawn_blocking(move || {
        unless_stopped(
            async move {
                use tauri::Manager;
                check(&app, app.state::<Staged>().inner()).await
            },
            move || stop.is_stopped(),
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(match checked {
        Ran::Done(outcome) => outcome,
        Ran::Stopped => Outcome::Error {
            message: "Everything was stopped, so the check was cancelled.".into(),
        },
        Ran::Failed(message) => Outcome::Error { message },
    })
}

/// How `unless_stopped` ended.
#[derive(Debug, PartialEq)]
enum Ran<T> {
    Done(T),
    Stopped,
    /// The work panicked; never confused with a stop.
    Failed(String),
}

/// Run `work` until it finishes, or until `stopped()` (checked every tenth of a second), when
/// it is dropped: a download in progress ends there, and nothing it would have staged is kept.
fn unless_stopped<T: Send + 'static>(
    work: impl std::future::Future<Output = T> + Send + 'static,
    stopped: impl Fn() -> bool,
) -> Ran<T> {
    // one-shot: one update check, aborted on the stop
    let task = tauri::async_runtime::spawn(work);
    loop {
        if task.inner().is_finished() {
            return match tauri::async_runtime::block_on(task) {
                Ok(t) => Ran::Done(t),
                Err(e) => {
                    eprintln!("yoke: the update check failed: {e}");
                    Ran::Failed("The update check failed unexpectedly.".into())
                }
            };
        }
        if stopped() {
            task.abort();
            return Ran::Stopped;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Checks in the background while `auto()` says automatic updates are on: soon after launch,
/// then about hourly, right after a wake, and a few minutes after a failed check. A ready update
/// reaches the window as `update-ready`. This runs here, not in the web view, because the web
/// view stops its timers while the window is hidden. While `stopped()` it doesn't check, and a
/// check in progress when the stop lands is cancelled.
pub fn spawn_checks<R: Runtime>(
    app: AppHandle<R>,
    auto: impl Fn() -> bool + Send + 'static,
    stopped: impl Fn() -> bool + Send + 'static,
) {
    use tauri::{Emitter, Manager};
    let every = Duration::from_millis(update_schedule().check_ms);
    crate::stop::spawn("update-checks", move || {
        let mut due = Due::new(every, SystemTime::now());
        loop {
            std::thread::sleep(due.tick);
            if !due.tick(SystemTime::now()) || !auto() || stopped() {
                continue;
            }
            let a = app.clone();
            let checking = async move { check(&a, a.state::<Staged>().inner()).await };
            let outcome = match unless_stopped(checking, &stopped) {
                Ran::Done(outcome) => outcome,
                Ran::Stopped => continue,
                Ran::Failed(message) => Outcome::Error { message },
            };
            due.checked(SystemTime::now(), matches!(outcome, Outcome::Error { .. }));
            if let Outcome::Ready { .. } = outcome {
                let _ = app.emit("update-ready", outcome);
            }
        }
    });
}

/// When the background loop checks: at its first tick, then every `every`, right after a wake
/// (the wall clock jumped past several ticks), and five minutes after a failed check. From the
/// fourth failure in a row (counted afresh from each wake) it waits the full interval, so a
/// broken release isn't downloaded every few minutes.
struct Due {
    every: Duration,
    tick: Duration,
    last_check: SystemTime,
    last_tick: SystemTime,
    failures: u32,
}

impl Due {
    fn new(every: Duration, now: SystemTime) -> Self {
        let tick = (every / 4).min(Duration::from_secs(60));
        Due {
            every,
            tick,
            last_check: now - every,
            last_tick: now,
            failures: 0,
        }
    }

    /// One tick of the timer at `now`: whether to check.
    fn tick(&mut self, now: SystemTime) -> bool {
        let since = |t: SystemTime| now.duration_since(t).unwrap_or_default();
        let woke = since(self.last_tick) > 3 * self.tick;
        self.last_tick = now;
        if woke {
            self.failures = 0;
        }
        woke || since(self.last_check) >= self.every
    }

    /// A check ended at `now`. Its own length is neither a wake nor part of the wait.
    fn checked(&mut self, now: SystemTime, failed: bool) {
        self.last_tick = now;
        self.failures = if failed { self.failures + 1 } else { 0 };
        let retry = Duration::from_secs(300).min(self.every);
        self.last_check = if (1..=3).contains(&self.failures) {
            now - self.every + retry
        } else {
            now
        };
    }
}

async fn check<R: Runtime>(app: &AppHandle<R>, staged: &Staged) -> Outcome {
    let _one_at_a_time = staged.checking.lock().await;
    let held = staged
        .update
        .lock()
        .await
        .as_ref()
        .map(|(update, _)| update.version.clone());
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
pub async fn update_restart<R: Runtime>(
    app: AppHandle<R>,
    staged: State<'_, Staged>,
) -> Result<(), String> {
    let slot = staged.update.lock().await;
    let (update, bytes) = slot.clone().ok_or("no update is ready")?;
    crate::whatsnew::save(
        &crate::store::Store::default_dir(),
        &update.version,
        update.body.as_deref(),
    );
    // one-shot: installs the ready update, then restarts
    tauri::async_runtime::spawn_blocking(move || update.install(bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let bundle = std::env::current_exe().ok().and_then(|exe| bundle_of(&exe));
    match bundle.map(|b| reopen_after(std::process::id(), &b, OPEN).spawn()) {
        Some(Ok(_)) => app.exit(0),
        _ => app.restart(),
    }
    Ok(())
}

const OPEN: &str = "/usr/bin/open";

/// Opens `app` with `open` once process `pid` has quit. `AppHandle::restart` opens the new copy
/// while the old one still runs; the Dock then has two Yokes, and gives the new one an icon of
/// its own at the end instead of the one the person keeps there.
fn reopen_after(pid: u32, app: &Path, open: &str) -> Command {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;
    // A second try, in case macOS still counts the old copy as running.
    const WAIT: &str = r#"while kill -0 "$1" 2>/dev/null; do sleep 0.1; done
"$2" -g "$3" || { sleep 1; "$2" -g "$3"; }"#;
    let mut sh = Command::new("/bin/sh");
    sh.args(["-c", WAIT, "sh", &pid.to_string(), open])
        .arg(app)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Outlives the app's own process group.
        .process_group(0);
    sh
}

/// Download and vet a release newer than this app, unless it is the one already staged.
async fn fetch<R: Runtime>(
    app: &AppHandle<R>,
    held: Option<&str>,
) -> Result<Option<(Update, Vec<u8>)>, String> {
    let s = |e: &dyn std::fmt::Display| e.to_string();
    // one-shot: reads this app's own signature
    let own = tauri::async_runtime::spawn_blocking(own_team);
    let team = own
        .await
        .map_err(|e| s(&e))?
        .ok_or("this copy of Yoke isn't signed with a Developer ID, so it doesn't update itself")?;
    // A stalled connection (a Mac asleep mid-download) must not block later checks forever.
    let limit = std::time::Duration::from_secs(600);
    let updater = app
        .updater_builder()
        .timeout(limit)
        .build()
        .map_err(|e| s(&e))?;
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
    // one-shot: checks one download's signature
    tauri::async_runtime::spawn_blocking(move || vet(&copy, &team))
        .await
        .map_err(|e| s(&e))??;
    Ok(Some((update, bytes)))
}

/// The Developer ID team this copy of Yoke is signed by; none for a dev build.
pub(crate) fn own_team() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    team_of(&codesign_info(&bundle_of(&exe)?))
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
pub(crate) fn vet(tar_gz: &[u8], team: &str) -> Result<(), String> {
    struct Gone(PathBuf);
    impl Drop for Gone {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = Gone(std::env::temp_dir().join(format!("yoke-update-{}", ulid::Ulid::new())));
    let _ = std::fs::remove_dir_all(&dir.0);
    std::fs::create_dir_all(&dir.0).map_err(|e| e.to_string())?;
    let archive = dir.0.join("update.tar.gz");
    std::fs::write(&archive, tar_gz).map_err(|e| e.to_string())?;
    let untar = Command::new("/usr/bin/tar")
        .arg("-xzf")
        .arg(&archive)
        .arg("-C")
        .arg(&dir.0)
        .status();
    if !untar.is_ok_and(|s| s.success()) {
        return Err("the update could not be unpacked".into());
    }
    let app = app_in(&dir.0).ok_or("the update holds no app")?;
    let verified = Command::new("/usr/bin/codesign")
        .args(["--verify", "--strict", "--deep"])
        .arg(&app)
        .status();
    if !verified.is_ok_and(|s| s.success()) {
        return Err("the update's signature is not valid".into());
    }
    match team_of(&codesign_info(&app)) {
        Some(t) if t == team => {}
        other => {
            return Err(format!(
                "the update is signed by {}, not by this app's team {team}",
                other.as_deref().unwrap_or("no team")
            ))
        }
    }
    let spctl = Command::new("/usr/sbin/spctl")
        .args(["-a", "-t", "exec", "-vv"])
        .arg(&app)
        .output();
    let said = spctl
        .map(|o| String::from_utf8_lossy(&o.stderr).into_owned())
        .unwrap_or_default();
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
    lines
        .clone()
        .next()
        .is_some_and(|l| l.ends_with(": accepted"))
        && lines.any(|l| l == "source=Notarized Developer ID")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_check_in_progress_is_dropped_within_a_tick_of_the_stop() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        struct Dropped(Arc<AtomicBool>);
        impl Drop for Dropped {
            fn drop(&mut self) {
                self.0.store(true, Ordering::SeqCst);
            }
        }
        let (stopped, dropped) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let held = Dropped(Arc::clone(&dropped));
        let s = Arc::clone(&stopped);
        let at = std::time::Instant::now();
        let stopper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            s.store(true, Ordering::SeqCst);
        });
        let never = async move {
            let _held = held;
            std::future::pending::<()>().await
        };
        assert_eq!(
            unless_stopped(never, || stopped.load(Ordering::SeqCst)),
            Ran::Stopped
        );
        assert!(
            at.elapsed() < Duration::from_millis(600),
            "within a tick of the stop"
        );
        stopper.join().unwrap();
        let until = std::time::Instant::now() + Duration::from_secs(2);
        while !dropped.load(Ordering::SeqCst) && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(
            dropped.load(Ordering::SeqCst),
            "the download's future is dropped, not left running"
        );
    }

    #[test]
    fn a_check_that_finishes_gives_its_outcome() {
        assert_eq!(unless_stopped(async { 7 }, || false), Ran::Done(7));
    }

    #[test]
    fn a_check_that_fails_is_a_failure_not_a_stop() {
        let ran = unless_stopped(async { panic!("broken release") }, || false);
        assert!(matches!(ran, Ran::Failed(_)), "{ran:?}");
    }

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
        assert!(!notarized(
            "/t/Yoke.app: accepted\nsource=Unnotarized Developer ID"
        ));
        assert!(!notarized(
            "/t/Yoke.app: rejected\nsource=Notarized Developer ID"
        ));
        assert!(!notarized(""));
    }

    #[test]
    fn the_bundle_is_three_levels_above_the_binary() {
        let p = |s: &str| bundle_of(Path::new(s));
        assert_eq!(
            p("/Applications/Yoke.app/Contents/MacOS/yoke"),
            Some(PathBuf::from("/Applications/Yoke.app"))
        );
        assert_eq!(p("/repo/src-tauri/target/debug/yoke"), None);
        assert_eq!(p("/yoke"), None);
    }

    #[test]
    fn the_updated_app_opens_only_once_the_old_copy_has_quit() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("yoke-reopen-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Stands in for `open`: refuses the first time, and notes what it was asked each time.
        let (open, opened) = (dir.join("open"), dir.join("opened"));
        let script = "#!/bin/sh\necho \"$@\" >> \"$(dirname \"$0\")/opened\"\n[ $(wc -l < \"$(dirname \"$0\")/opened\") -gt 1 ]\n";
        std::fs::write(&open, script).unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut old = Command::new("/bin/sleep").arg("60").spawn().unwrap();
        let app = Path::new("/Applications/My Yoke.app");
        let mut waiting = reopen_after(old.id(), app, open.to_str().unwrap())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(700));
        let early = opened.exists();
        old.kill().unwrap();
        old.wait().unwrap();
        assert!(!early, "opened while the old copy was still running");
        assert!(waiting.wait().unwrap().success());
        assert_eq!(
            std::fs::read_to_string(&opened).unwrap(),
            "-g /Applications/My Yoke.app\n-g /Applications/My Yoke.app\n"
        );
        std::fs::remove_dir_all(&dir).unwrap();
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
            assert_eq!(
                s,
                Schedule {
                    check_ms: 15_000,
                    e2e_restart_ms: Some(5_000)
                }
            );
        } else {
            assert_eq!(
                s,
                Schedule {
                    check_ms: 3_600_000,
                    e2e_restart_ms: None
                }
            );
        }
    }

    #[test]
    fn the_loop_checks_at_its_first_tick_then_hourly() {
        let (t0, hour, min) = (
            SystemTime::UNIX_EPOCH + Duration::from_secs(86_400),
            Duration::from_secs(3600),
            Duration::from_secs(60),
        );
        let mut due = Due::new(hour, t0);
        assert!(due.tick(t0 + min));
        due.checked(t0 + min, false);
        assert!(!due.tick(t0 + 2 * min));
        assert!(due.tick(t0 + min + hour));
    }

    #[test]
    fn a_slow_failed_check_is_not_a_wake_and_retries_are_capped() {
        let (t0, hour, min) = (
            SystemTime::UNIX_EPOCH + Duration::from_secs(86_400),
            Duration::from_secs(3600),
            Duration::from_secs(60),
        );
        let mut due = Due::new(hour, t0);
        // Minutes from `t` until the once-a-minute timer says to check.
        let wait =
            |due: &mut Due, t: SystemTime| (1..=60).find(|m| due.tick(t + *m * min)).unwrap_or(99);
        let mut t = t0;
        assert_eq!(wait(&mut due, t), 1);
        t += min;
        for _ in 0..3 {
            t += 9 * min; // a download that stalls, then fails
            due.checked(t, true);
            assert_eq!(
                wait(&mut due, t),
                5,
                "retried after 5 minutes; the slow check is not a wake"
            );
            t += 5 * min;
        }
        t += 9 * min;
        due.checked(t, true);
        assert_eq!(
            wait(&mut due, t),
            60,
            "the fourth failure waits the full interval"
        );
        t += 60 * min;
        due.checked(t, true);
        assert!(due.tick(t + 30 * min), "a wake checks at once");
        due.checked(t + 30 * min, true);
        assert_eq!(
            wait(&mut due, t + 30 * min),
            5,
            "and gets quick retries again"
        );
    }

    #[test]
    fn a_staged_update_gives_way_only_to_another_release_from_the_feed() {
        let ready = |v: &str| Outcome::Ready { version: v.into() };
        assert_eq!(
            report(Some("0.2.0".into()), Ok(Some("0.3.0".into()))),
            ready("0.3.0")
        );
        assert_eq!(report(Some("0.2.0".into()), Ok(None)), ready("0.2.0"));
        assert_eq!(
            report(Some("0.2.0".into()), Err("offline".into())),
            ready("0.2.0")
        );
        assert_eq!(report(None, Ok(Some("0.2.0".into()))), ready("0.2.0"));
        assert_eq!(report(None, Ok(None)), Outcome::UpToDate);
        assert_eq!(
            report(None, Err("offline".into())),
            Outcome::Error {
                message: "offline".into()
            }
        );
    }

    #[test]
    fn outcomes_reach_the_ui_tagged() {
        let json = |o: Outcome| serde_json::to_string(&o).unwrap();
        assert_eq!(json(Outcome::UpToDate), r#"{"kind":"up-to-date"}"#);
        assert_eq!(
            json(Outcome::Ready {
                version: "0.2.0".into()
            }),
            r#"{"kind":"ready","version":"0.2.0"}"#
        );
        assert_eq!(
            json(Outcome::Error {
                message: "x".into()
            }),
            r#"{"kind":"error","message":"x"}"#
        );
    }
}
