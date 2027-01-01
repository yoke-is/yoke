//! What Yoke does when the page in its window crashes: loads it again, as Tauri would by itself, but
//! logs it, and asks the person once it keeps crashing instead of trying without end.

use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, Webview};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

/// Whether to load the page again after a crash at `now`: not after the fourth within a minute.
/// `crashes`, the ones before it, start over then, so the person's own Reload gets as many tries.
fn again(crashes: &mut Vec<Instant>, now: Instant) -> bool {
    crashes.retain(|at| now.duration_since(*at) < Duration::from_secs(60));
    crashes.push(now);
    if crashes.len() > 3 {
        crashes.clear();
    }
    !crashes.is_empty()
}

pub fn crashed(page: &Webview) {
    static CRASHES: Mutex<Vec<Instant>> = Mutex::new(Vec::new());
    if again(&mut CRASHES.lock().unwrap(), Instant::now()) {
        eprintln!("yoke: the page in the window crashed; loading it again");
        let _ = page.reload();
        return;
    }
    eprintln!("yoke: the page in the window keeps crashing; asking whether to reload it");
    let page = page.clone();
    let buttons = MessageDialogButtons::OkCancelCustom("Reload".into(), "Quit Yoke".into());
    let dialog = page.dialog().message("Reloading it didn't help.");
    let dialog = dialog
        .title("Yoke's window keeps crashing")
        .buttons(buttons);
    dialog.show(move |reload| {
        if reload {
            let _ = page.reload();
        } else {
            page.app_handle().exit(0);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_that_keeps_crashing_is_not_reloaded_without_end() {
        let (mut crashes, start) = (Vec::new(), Instant::now());
        let mut at = |secs| again(&mut crashes, start + Duration::from_secs(secs));
        // One now and then is always reloaded.
        assert!((0..10).all(|n| at(n * 30)));
        // The fourth within a minute isn't; the person's Reload then starts over.
        assert_eq!([400, 401, 402, 459].map(&mut at), [true, true, true, false]);
        assert_eq!([460, 461, 462, 463].map(&mut at), [true, true, true, false]);
        // One a minute old no longer counts.
        assert_eq!([500, 501, 502, 560].map(&mut at), [true; 4]);
    }
}
