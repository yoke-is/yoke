//! Keeps macOS from napping Yoke while it hosts projects. App Nap gives a hidden app almost no
//! processor time on a busy Mac, and Yoke carries its agents' messages with nobody looking.

use std::sync::Mutex;

/// The request that this app not be napped, held or not. The Mac can still sleep.
#[derive(Default)]
pub struct Awake(Mutex<Option<Activity>>);

impl Awake {
    /// Hold the request while `wanted`, asked under the lock so the latest answer stands.
    pub fn set(&self, wanted: impl FnOnce() -> bool) {
        let mut held = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if !wanted() {
            *held = None;
        } else if held.is_none() {
            *held = Some(Activity::begin());
        }
    }

    #[cfg(test)]
    fn held(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }
}

#[cfg(target_os = "macos")]
struct Activity(
    objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>>,
);

// SAFETY: the token is opaque, and only handed back to NSProcessInfo, which is thread-safe.
#[cfg(target_os = "macos")]
unsafe impl Send for Activity {}

#[cfg(target_os = "macos")]
impl Activity {
    fn begin() -> Self {
        use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
        Activity(
            NSProcessInfo::processInfo().beginActivityWithOptions_reason(
                NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                &NSString::from_str("Carrying messages for this Mac's agents"),
            ),
        )
    }
}

#[cfg(target_os = "macos")]
impl Drop for Activity {
    fn drop(&mut self) {
        // SAFETY: the token came from `beginActivityWithOptions_reason`.
        unsafe { objc2_foundation::NSProcessInfo::processInfo().endActivity(&self.0) }
    }
}

#[cfg(not(target_os = "macos"))]
struct Activity;

#[cfg(not(target_os = "macos"))]
impl Activity {
    fn begin() -> Self {
        Activity
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_request_is_held_only_while_wanted() {
        let awake = Awake::default();
        awake.set(|| false);
        assert!(!awake.held());
        awake.set(|| true);
        awake.set(|| true);
        assert!(awake.held());
        // Stop, which can come from another thread.
        std::thread::scope(|s| {
            // one-shot: lets the request go
            s.spawn(|| awake.set(|| false));
        });
        assert!(!awake.held());
    }
}
