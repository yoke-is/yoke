// Adapted from try-sparkle/sparkle @ 787cec14f52b7cc1556b948ac0055a43765f1f20
// Original path: apps/desktop/src-tauri/src/mic_permission.rs
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-sparkle
// at the repository root. "Sparkle" is a trademark of its owners; Yoke does not use it.
// Modified for Yoke: error strings name Yoke, logging uses eprintln instead of tracing, the
// frontend-contract tests were replaced, comments shortened, and `settings_has_entry` was added.

//! macOS microphone authorization (TCC): the runtime grant, which is not the entitlement.
//!
//! For a user who denied the microphone, every cpal/CoreAudio call still succeeds and the stream
//! delivers zeros forever. The only way to know is to ask TCC directly, which this module does.
//!
//! - NotDetermined: never asked. Show the OS prompt; System Settings has no entry for the app yet.
//! - Denied / Restricted: the OS will never prompt again; only System Settings can fix it.
//! - Authorized: proceed.

#![allow(dead_code)] // the non-macOS build reaches only part of this surface

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MicAuth {
    NotDetermined,
    Restricted,
    Denied,
    Authorized,
}

impl MicAuth {
    pub fn as_str(self) -> &'static str {
        match self {
            MicAuth::NotDetermined => "not-determined",
            MicAuth::Restricted => "restricted",
            MicAuth::Denied => "denied",
            MicAuth::Authorized => "authorized",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MicGate {
    /// Authorized: open the mic.
    Proceed,
    /// NotDetermined: trigger the OS prompt. Do not send the user to System Settings.
    Request,
    /// Denied/Restricted: the OS will never prompt again.
    Blocked(&'static str),
}

pub const DENIED_ERROR: &str =
    "Microphone access denied: macOS privacy settings are blocking Yoke's microphone.";

pub const RESTRICTED_ERROR: &str =
    "Microphone access restricted: Yoke is not authorized to use the microphone \
     because a device policy (Screen Time or MDM) blocks it.";

/// Still NotDetermined after the prompt timed out. Clicking again re-prompts, so it says that.
pub const NOT_ANSWERED_ERROR: &str =
    "The microphone prompt went unanswered. Click the mic to try again.";

pub fn decide(status: MicAuth) -> MicGate {
    match status {
        MicAuth::Authorized => MicGate::Proceed,
        MicAuth::NotDetermined => MicGate::Request,
        MicAuth::Denied => MicGate::Blocked(DENIED_ERROR),
        MicAuth::Restricted => MicGate::Blocked(RESTRICTED_ERROR),
    }
}

/// Whether System Settings' Microphone pane lists this app, so a link there leads somewhere.
/// The app appears once the user has answered the prompt; a policy restriction is not
/// something the user can switch on there.
pub fn settings_has_entry(status: MicAuth) -> bool {
    status == MicAuth::Denied
}

#[cfg(target_os = "macos")]
mod platform {
    use super::MicAuth;
    use objc2_av_foundation::{AVAuthorizationStatus, AVCaptureDevice, AVMediaTypeAudio};

    pub fn status() -> MicAuth {
        // SAFETY: `AVMediaTypeAudio` is an immortal framework constant and
        // `authorizationStatusForMediaType:` is a thread-safe class method that only reads state.
        let raw = unsafe {
            let Some(media_type) = AVMediaTypeAudio else {
                eprintln!(
                    "yoke voice: AVMediaTypeAudio unavailable; cannot read the microphone's TCC \
                     status, proceeding as if authorized"
                );
                return MicAuth::Authorized;
            };
            AVCaptureDevice::authorizationStatusForMediaType(media_type)
        };
        match raw {
            AVAuthorizationStatus::NotDetermined => MicAuth::NotDetermined,
            AVAuthorizationStatus::Restricted => MicAuth::Restricted,
            AVAuthorizationStatus::Denied => MicAuth::Denied,
            AVAuthorizationStatus::Authorized => MicAuth::Authorized,
            other => {
                eprintln!("yoke voice: unrecognized AVAuthorizationStatus {other:?}; proceeding as if authorized");
                MicAuth::Authorized
            }
        }
    }

    /// Trigger the OS prompt and block until the user answers (at most 120 s).
    /// Must never run on the main thread: the prompt is drawn by the main run loop.
    pub fn request_access_blocking() {
        use block2::RcBlock;
        use std::sync::mpsc;
        use std::time::Duration;

        let (tx, rx) = mpsc::channel::<()>();
        let handler = RcBlock::new(move |_granted: objc2::runtime::Bool| {
            let _ = tx.send(());
        });
        // SAFETY: immortal framework constant + a block AVFoundation retains for the request.
        unsafe {
            let Some(media_type) = AVMediaTypeAudio else {
                return;
            };
            AVCaptureDevice::requestAccessForMediaType_completionHandler(media_type, &handler);
        }
        let _ = rx.recv_timeout(Duration::from_secs(120));
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::MicAuth;
    pub fn status() -> MicAuth {
        MicAuth::Authorized
    }
    pub fn request_access_blocking() {}
}

/// The current TCC microphone status. Always `Authorized` off macOS.
pub fn status() -> MicAuth {
    platform::status()
}

/// Read the status, prompt if never asked, and answer whether the mic may be opened.
/// Blocking: callers must be off the main thread.
pub fn ensure_access_blocking() -> Result<(), String> {
    match decide(status()) {
        MicGate::Proceed => Ok(()),
        MicGate::Blocked(msg) => Err(msg.to_string()),
        MicGate::Request => {
            platform::request_access_blocking();
            // Re-read TCC rather than trusting the handler's bool (and there is none on timeout).
            match decide(status()) {
                MicGate::Proceed => Ok(()),
                MicGate::Blocked(msg) => Err(msg.to_string()),
                MicGate::Request => Err(NOT_ANSWERED_ERROR.to_string()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decide_maps_every_status_to_its_only_correct_remedy() {
        assert_eq!(decide(MicAuth::Authorized), MicGate::Proceed);
        assert_eq!(decide(MicAuth::NotDetermined), MicGate::Request);
        assert_eq!(decide(MicAuth::Denied), MicGate::Blocked(DENIED_ERROR));
        assert_eq!(
            decide(MicAuth::Restricted),
            MicGate::Blocked(RESTRICTED_ERROR)
        );
    }

    #[test]
    fn settings_link_only_when_the_pane_lists_the_app() {
        assert!(settings_has_entry(MicAuth::Denied));
        assert!(!settings_has_entry(MicAuth::NotDetermined));
        assert!(!settings_has_entry(MicAuth::Restricted));
        assert!(!settings_has_entry(MicAuth::Authorized));
    }

    #[test]
    fn error_strings_never_use_the_upstream_name() {
        for s in [DENIED_ERROR, RESTRICTED_ERROR, NOT_ANSWERED_ERROR] {
            assert!(!s.to_lowercase().contains("sparkle"), "{s}");
        }
    }
}
