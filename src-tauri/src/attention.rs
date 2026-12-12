//! The dock badge and Notification Center banners for what newly needs the person at this
//! Mac. The window decides what counts (src/attention.ts); this draws it.
//!
//! Banners go through `mac-notification-sys` directly, not `tauri-plugin-notification`,
//! because the plugin drops click events on desktop. Adapted from drodio/sparkle's
//! `apps/desktop/src-tauri/src/attention.rs` (Apache-2.0; see NOTICE-sparkle).

use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// `send` with click-waiting parks a thread until its banner is clicked or leaves
/// Notification Center, and each parked banner is polled for that. Past this many, a banner
/// still shows but a click only brings Yoke forward; the badge counts it either way.
const MAX_CLICKABLE: usize = 8;
static CLICKABLE: AtomicUsize = AtomicUsize::new(0);

/// Takes one of the `MAX_CLICKABLE` slots, if one is free; drop it to give it back.
struct Slot;

impl Slot {
    fn take() -> Option<Slot> {
        let was = CLICKABLE.fetch_add(1, Ordering::SeqCst);
        if was < MAX_CLICKABLE {
            Some(Slot)
        } else {
            CLICKABLE.fetch_sub(1, Ordering::SeqCst);
            None
        }
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        CLICKABLE.fetch_sub(1, Ordering::SeqCst);
    }
}

/// What a click on a banner asks the window to open.
#[derive(Clone, serde::Serialize)]
struct Open {
    thread: String,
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

/// A banner for `thread`. A click brings Yoke forward and asks the window to open the thread.
#[tauri::command]
pub async fn notify<R: Runtime>(app: AppHandle<R>, thread: String, title: String, body: String) {
    std::thread::spawn(move || {
        let slot = Slot::take();
        if deliver(&title, &body, slot.is_some()) {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
            let _ = app.emit("attention://open", Open { thread });
        }
        drop(slot);
    });
}

/// Shows the banner; true when it was clicked (only waited for when `clickable`).
#[cfg(target_os = "macos")]
fn deliver(title: &str, body: &str, clickable: bool) -> bool {
    use mac_notification_sys::{Notification, NotificationResponse};
    static APP: std::sync::Once = std::sync::Once::new();
    APP.call_once(|| {
        if let Err(e) = mac_notification_sys::set_application("is.yoke.app") {
            eprintln!("yoke: banners: {e}");
        }
    });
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
    fn clickable_slots_run_out_and_come_back() {
        let held: Vec<Slot> = std::iter::from_fn(Slot::take)
            .take(MAX_CLICKABLE + 1)
            .collect();
        assert_eq!(held.len(), MAX_CLICKABLE);
        assert!(Slot::take().is_none());
        drop(held);
        assert!(Slot::take().is_some());
    }
}
