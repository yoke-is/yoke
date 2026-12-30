//! The Fn (Globe) key as the Push to talk key.
//!
//! WKWebView never hands Fn to the page: its `flagsChanged:` drops key code 63 before making a
//! DOM event. So an AppKit local monitor reads Fn's presses and releases inside Yoke and sends
//! each one to the page on [`EVENT`], which replays it as a key event the hold gesture hears.
//! While Fn is the talk key the monitor also keeps the press from AppKit, so holding Fn to talk
//! in Yoke doesn't open the emoji picker or start dictation. A local monitor sees only Yoke's own
//! events, so it needs no Accessibility permission and never touches Fn in other apps.

use std::sync::atomic::{AtomicBool, Ordering};

/// Fn's press (`true`) or release (`false`), as `{ "down": bool }`.
pub const EVENT: &str = "voice://talk-key";

/// Fn's virtual key code (`kVK_Function`).
const FN_KEY_CODE: u16 = 63;

/// Whether the UI has Fn as the talk key; until it says so, Fn behaves as macOS set it.
static FN_IS_TALK_KEY: AtomicBool = AtomicBool::new(false);

/// For a modifier-change event: `Some(down)` when it is Fn going down or up, else `None`.
fn fn_change(key_code: u16, fn_flag: bool) -> Option<bool> {
    (key_code == FN_KEY_CODE).then_some(fn_flag)
}

/// Whether Yoke keeps a modifier-change event from AppKit: only Fn, and only while it talks.
fn swallow(key_code: u16, fn_is_talk_key: bool) -> bool {
    fn_is_talk_key && key_code == FN_KEY_CODE
}

/// The UI's talk key is Fn (`true`) or another key (`false`).
pub fn set_fn_is_talk_key(on: bool) {
    FN_IS_TALK_KEY.store(on, Ordering::Relaxed);
}

#[cfg(target_os = "macos")]
#[derive(Clone, serde::Serialize)]
struct Change {
    down: bool,
}

/// Start forwarding Fn to the page. Call once, on the main thread (Tauri's setup).
#[cfg(target_os = "macos")]
pub fn watch(app: tauri::AppHandle) {
    use tauri::Emitter;
    match monitor(move |down| {
        let _ = app.emit(EVENT, Change { down });
    }) {
        // Kept for the app's life.
        Some(m) => std::mem::forget(m),
        None => eprintln!("voice: AppKit refused the Fn key monitor; Fn can't be the talk key"),
    }
}

/// Install the AppKit local monitor that calls `on_change` with each Fn press and release and
/// keeps Fn from AppKit while it is the talk key. `None` when AppKit refuses it. Dropping the
/// returned monitor leaves it installed; pass it to `NSEvent::removeMonitor` to take it out.
#[cfg(target_os = "macos")]
pub fn monitor(
    on_change: impl Fn(bool) + 'static,
) -> Option<objc2::rc::Retained<objc2::runtime::AnyObject>> {
    use objc2_app_kit::{NSEvent, NSEventMask};
    let block = handler(on_change);
    // SAFETY: the block returns the event it was given or null, as a local monitor must.
    unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::FlagsChanged, &block)
    }
}

/// A local monitor's block for modifier-change events.
#[cfg(target_os = "macos")]
pub type Handler = block2::RcBlock<
    dyn Fn(std::ptr::NonNull<objc2_app_kit::NSEvent>) -> *mut objc2_app_kit::NSEvent,
>;

/// The monitor's block: it reports each Fn change to `on_change` and returns null for an event
/// AppKit must not handle, else the event itself.
#[cfg(target_os = "macos")]
pub fn handler(on_change: impl Fn(bool) + 'static) -> Handler {
    use objc2_app_kit::{NSEvent, NSEventModifierFlags};
    use std::ptr::NonNull;
    block2::RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a live event for the length of the call.
        let e = unsafe { event.as_ref() };
        let code = e.keyCode();
        if let Some(down) = fn_change(
            code,
            e.modifierFlags().contains(NSEventModifierFlags::Function),
        ) {
            on_change(down);
        }
        if swallow(code, FN_IS_TALK_KEY.load(Ordering::Relaxed)) {
            std::ptr::null_mut()
        } else {
            event.as_ptr()
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fn_presses_and_releases_reach_the_page_and_other_modifiers_do_not() {
        assert_eq!(fn_change(63, true), Some(true));
        assert_eq!(fn_change(63, false), Some(false));
        // Left ⌘ (55), right ⌘ (54), Shift (56), Option (58), Control (59).
        for code in [55, 54, 56, 58, 59] {
            assert_eq!(fn_change(code, true), None, "key code {code}");
        }
    }

    #[test]
    fn only_fn_is_kept_from_appkit_and_only_while_it_is_the_talk_key() {
        assert!(swallow(63, true));
        // With another talk key, Fn opens the emoji picker or dictation as macOS set it.
        assert!(!swallow(63, false));
        assert!(!swallow(55, true));
    }
}
