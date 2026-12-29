//! The dock badge and Notification Center banners for what newly needs the person at this
//! Mac. The window decides what counts (src/attention.ts); this draws it.
//!
//! Banners go through `mac-notification-sys` directly, not `tauri-plugin-notification`,
//! because the plugin drops click events on desktop. Adapted from drodio/sparkle's
//! `apps/desktop/src-tauri/src/attention.rs` (Apache-2.0; see NOTICE-sparkle).

use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// `send` with click-waiting parks a thread until its banner is clicked or leaves
/// Notification Center, and each parked banner is polled for that. Past this many, a banner
/// still shows but a click only brings Yoke forward; the badge counts it either way.
const MAX_CLICKABLE: usize = 8;
/// A banner left in Notification Center can park its thread for days, so its slot is given
/// back after this long; the thread stays parked and a late click still opens the thread.
const PARKED_FOR: Duration = Duration::from_secs(10 * 60);
static CLICKABLE: Slots = Slots::new();

/// The clickable slots in use: an id and when it was taken.
struct Slots(Mutex<(u64, Vec<(u64, Instant)>)>);

/// One of the `MAX_CLICKABLE` slots; drop it to give it back.
struct Slot<'a> {
    slots: &'a Slots,
    id: u64,
}

impl Slots {
    const fn new() -> Slots {
        Slots(Mutex::new((0, Vec::new())))
    }

    /// A free slot, if any. Slots held longer than `PARKED_FOR` count as free.
    fn take(&self, now: Instant) -> Option<Slot<'_>> {
        let mut g = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let (next, held) = &mut *g;
        held.retain(|(_, at)| now.saturating_duration_since(*at) < PARKED_FOR);
        if held.len() >= MAX_CLICKABLE {
            return None;
        }
        *next += 1;
        held.push((*next, now));
        Some(Slot {
            slots: self,
            id: *next,
        })
    }

    /// A slot only when the banner can report a click at all.
    fn for_banner(&self, registered: bool, now: Instant) -> Option<Slot<'_>> {
        registered.then(|| self.take(now)).flatten()
    }
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        let mut g = self.slots.0.lock().unwrap_or_else(|e| e.into_inner());
        g.1.retain(|(id, _)| *id != self.id);
    }
}

/// What a click on a banner asks the window to open.
#[derive(Clone, serde::Serialize)]
struct Open {
    thread: String,
    /// The message the banner is about, to bring into view.
    message: Option<String>,
    /// The task the banner is about, whose chat to open.
    task: Option<String>,
    /// Open the Inbox instead: the banner is about something waiting there.
    inbox: bool,
}

/// The dock badge: a count, or none to clear it.
#[tauri::command]
pub async fn set_badge<R: Runtime>(app: AppHandle<R>, count: Option<i64>) -> Result<(), String> {
    let count = count.filter(|n| *n > 0);
    match app.get_webview_window("main") {
        Some(w) => w.set_badge_count(count).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// The window's title: the project on screen (src/windowTitle.ts).
#[tauri::command]
pub async fn set_title<R: Runtime>(app: AppHandle<R>, title: String) -> Result<(), String> {
    match app.get_webview_window("main") {
        Some(w) => w.set_title(&title).map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Light, dark, or the Mac's own setting, for the window's title bar, menus and dialogs
/// (src/theme.ts draws the page).
#[tauri::command]
pub async fn set_theme<R: Runtime>(app: AppHandle<R>, theme: String) -> Result<(), String> {
    match app.get_webview_window("main") {
        Some(w) => w
            .set_theme(window_theme(&theme)?)
            .map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// The window's theme for a choice; none follows the Mac.
fn window_theme(theme: &str) -> Result<Option<tauri::Theme>, String> {
    match theme {
        "system" => Ok(None),
        "light" => Ok(Some(tauri::Theme::Light)),
        "dark" => Ok(Some(tauri::Theme::Dark)),
        other => Err(format!("no theme is called {other}")),
    }
}

/// A banner for `thread`. A click brings Yoke forward and asks the window to open the thread,
/// and `message` in it when given, or the chat of `task`, or the Inbox with `inbox`.
#[tauri::command]
pub async fn notify<R: Runtime>(
    app: AppHandle<R>,
    thread: String,
    title: String,
    body: String,
    message: Option<String>,
    task: Option<String>,
    inbox: Option<bool>,
) {
    let identifier = banner_app(&app.config().identifier, tauri::is_dev()).map(str::to_owned);
    // one-shot: shows one notification
    std::thread::spawn(move || {
        let registered = identifier.as_deref().is_some_and(registered);
        let slot = CLICKABLE.for_banner(registered, Instant::now());
        if deliver(&title, &body, slot.is_some()) {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
            let _ = app.emit(
                "attention://open",
                Open {
                    thread,
                    message,
                    task,
                    inbox: inbox.unwrap_or(false),
                },
            );
        }
        drop(slot);
    });
}

/// The app id to send banners as, if any. A dev build shares the installed app's id, so its
/// banners would be credited to that app and a click would open it; they go out unclickable.
fn banner_app(identifier: &str, dev: bool) -> Option<&str> {
    (!dev).then_some(identifier)
}

/// Whether banners are sent as this app, which a click needs. Settable only once per process,
/// so a failure (an app id Launch Services doesn't know) is final.
#[cfg(target_os = "macos")]
fn registered(identifier: &str) -> bool {
    static APP: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *APP.get_or_init(|| match mac_notification_sys::set_application(identifier) {
        Ok(()) => true,
        Err(e) => {
            eprintln!("yoke: banners not clickable: {e}");
            false
        }
    })
}

#[cfg(not(target_os = "macos"))]
fn registered(_identifier: &str) -> bool {
    false
}

/// Shows the banner; true when it was clicked (only waited for when `clickable`).
#[cfg(target_os = "macos")]
fn deliver(title: &str, body: &str, clickable: bool) -> bool {
    use mac_notification_sys::{Notification, NotificationResponse};
    match Notification::new()
        .title(title)
        .message(body)
        .wait_for_click(clickable)
        .send()
    {
        Ok(NotificationResponse::Click) | Ok(NotificationResponse::ActionButton(_)) => true,
        Ok(_) => false,
        Err(e) => {
            eprintln!("yoke: banner not shown: {e}");
            false
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn deliver(_title: &str, _body: &str, _clickable: bool) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dev_build_never_sends_banners_as_the_installed_app() {
        assert_eq!(banner_app("is.yoke.app", false), Some("is.yoke.app"));
        assert_eq!(banner_app("is.yoke.app", true), None);
    }

    #[test]
    fn clickable_slots_run_out_and_come_back() {
        let slots = Slots::new();
        let now = Instant::now();
        let held: Vec<Slot> = std::iter::from_fn(|| slots.take(now))
            .take(MAX_CLICKABLE + 1)
            .collect();
        assert_eq!(held.len(), MAX_CLICKABLE);
        assert!(slots.take(now).is_none());
        drop(held);
        assert!(slots.take(now).is_some());
    }

    #[test]
    fn the_window_follows_the_mac_unless_a_theme_was_chosen() {
        assert_eq!(window_theme("system"), Ok(None));
        assert_eq!(window_theme("light"), Ok(Some(tauri::Theme::Light)));
        assert_eq!(window_theme("dark"), Ok(Some(tauri::Theme::Dark)));
        assert!(window_theme("sepia").is_err());
    }

    #[test]
    fn a_slot_parked_on_an_unanswered_banner_is_given_back() {
        let slots = Slots::new();
        let then = Instant::now();
        let parked: Vec<Slot> = (0..MAX_CLICKABLE)
            .filter_map(|_| slots.take(then))
            .collect();
        assert_eq!(parked.len(), MAX_CLICKABLE);
        let almost = then + PARKED_FOR - Duration::from_secs(1);
        assert!(slots.take(almost).is_none());
        assert!(slots.take(then + PARKED_FOR).is_some());
        drop(parked);
    }

    #[test]
    fn a_banner_that_cannot_report_clicks_takes_no_slot() {
        let slots = Slots::new();
        let now = Instant::now();
        assert!(slots.for_banner(false, now).is_none());
        let held: Vec<Slot> = (0..MAX_CLICKABLE)
            .filter_map(|_| slots.for_banner(true, now))
            .collect();
        assert_eq!(held.len(), MAX_CLICKABLE, "the refused banner held nothing");
    }
}
