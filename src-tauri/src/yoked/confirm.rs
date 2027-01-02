//! The person's own confirm, with Touch ID or their account password, shown by macOS itself
//! (LocalAuthentication). The node asks it before pairing its key and before raising what a running
//! agent may do, every time: nothing a caller sends can stand in for it. Starting an agent never
//! asks, at any level.

use std::time::Duration;

/// How long the person has to answer: inside the app's 60 s wait for the node.
pub const WAIT: Duration = Duration::from_secs(50);

/// Asks the person to confirm `reason` ("Yoke wants to …"). `Ok(())` only when they did.
pub trait Confirm: Send + Sync {
    fn confirm(&self, reason: &str) -> Result<(), String>;
}

/// What a refused or unanswered confirm says.
pub const NOT_CONFIRMED: &str = "Not confirmed with Touch ID or your password.";

/// Whether this build refuses to ask: any but a release.
pub const DEVELOPMENT: bool = cfg!(any(
    test,
    debug_assertions,
    feature = "dev-tools",
    feature = "update-e2e"
));

/// Set to 1 by hand, it lets a development build ask with the real prompt.
#[cfg(any(test, debug_assertions, feature = "dev-tools", feature = "update-e2e"))]
pub const REAL_PROMPT: &str = "YOKE_REAL_PROMPT";

/// What any build but a release says instead of asking. `scripts/verify-bundle.sh` fails a release
/// whose node holds these words, and `tests/node_e2e.rs` looks for them.
#[cfg(any(test, debug_assertions, feature = "dev-tools", feature = "update-e2e"))]
pub const REFUSED: &str = "This development build of Yoke never asks for Touch ID or a password.";

/// Whether a build that isn't a release may ask: never in a unit test, else only when `by_hand`,
/// [`REAL_PROMPT`]'s value, is 1.
#[cfg(any(test, debug_assertions, feature = "dev-tools", feature = "update-e2e"))]
fn may_ask(unit_test: bool, by_hand: Option<&std::ffi::OsStr>) -> Result<(), String> {
    if !unit_test && by_hand.is_some_and(|v| v == "1") {
        return Ok(());
    }
    Err(REFUSED.into())
}

/// macOS's own prompt, which only a release opens unasked: a test that forgets its stand-in is
/// refused, so it fails instead of opening a window on someone's Mac.
pub struct Owner;

impl Confirm for Owner {
    fn confirm(&self, reason: &str) -> Result<(), String> {
        #[cfg(any(test, debug_assertions, feature = "dev-tools", feature = "update-e2e"))]
        may_ask(cfg!(test), std::env::var_os(REAL_PROMPT).as_deref())?;
        imp::confirm(reason, WAIT)
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::NOT_CONFIRMED;
    use block2::RcBlock;
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2_foundation::NSString;
    use std::time::Duration;

    #[link(name = "LocalAuthentication", kind = "framework")]
    extern "C" {}

    /// `LAPolicyDeviceOwnerAuthentication`: Touch ID, a watch, or the account password.
    const DEVICE_OWNER: isize = 2;

    pub fn confirm(reason: &str, wait: Duration) -> Result<(), String> {
        let class = AnyClass::get(c"LAContext").ok_or("LocalAuthentication isn't available")?;
        // SAFETY: `new` on an NSObject subclass returns a +1 instance.
        let context: Retained<AnyObject> = unsafe { msg_send![class, new] };
        let (tx, rx) = std::sync::mpsc::channel();
        let reply = RcBlock::new(move |ok: Bool, _error: *mut AnyObject| {
            let _ = tx.send(ok.as_bool());
        });
        let reason = NSString::from_str(reason);
        // SAFETY: evaluatePolicy:localizedReason:reply: takes an NSInteger, an NSString and a
        // block of (BOOL, NSError *); the block and the string outlive the call, and the
        // context is kept until the reply comes or the wait ends.
        let () = unsafe {
            msg_send![&context, evaluatePolicy: DEVICE_OWNER, localizedReason: &*reason, reply: &*reply]
        };
        let answered = rx.recv_timeout(wait);
        if answered.is_err() {
            // SAFETY: invalidate takes no arguments; it dismisses a prompt still showing.
            let () = unsafe { msg_send![&context, invalidate] };
        }
        match answered {
            Ok(true) => Ok(()),
            _ => Err(NOT_CONFIRMED.into()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn confirm(_: &str, _: std::time::Duration) -> Result<(), String> {
        Err(super::NOT_CONFIRMED.into())
    }
}

/// A confirm that answers as told, counting how often it was asked.
#[cfg(test)]
pub struct StandIn {
    pub yes: std::sync::atomic::AtomicBool,
    pub asked: std::sync::atomic::AtomicUsize,
    /// What each prompt said.
    pub said: std::sync::Mutex<Vec<String>>,
    /// Run once, as if while the person's prompt is open, before the answer.
    pub during: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

#[cfg(test)]
impl StandIn {
    pub fn new(yes: bool) -> StandIn {
        StandIn {
            yes: yes.into(),
            asked: Default::default(),
            said: Default::default(),
            during: Default::default(),
        }
    }

    /// Answer yes or no from now on.
    pub fn answer(&self, yes: bool) {
        self.yes.store(yes, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn asked(&self) -> usize {
        self.asked.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[cfg(test)]
impl Confirm for StandIn {
    fn confirm(&self, reason: &str) -> Result<(), String> {
        self.said.lock().unwrap().push(reason.into());
        self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Some(during) = self.during.lock().unwrap().take() {
            during();
        }
        if self.yes.load(std::sync::atomic::Ordering::SeqCst) {
            Ok(())
        } else {
            Err(NOT_CONFIRMED.into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn only_a_person_lets_a_development_build_ask() {
        assert_eq!(may_ask(false, None), Err(REFUSED.into()));
        for other in ["", "0", "true"] {
            assert_eq!(may_ask(false, Some(OsStr::new(other))), Err(REFUSED.into()));
        }
        assert_eq!(may_ask(false, Some(OsStr::new("1"))), Ok(()));
        assert_eq!(
            may_ask(true, Some(OsStr::new("1"))),
            Err(REFUSED.into()),
            "a unit test never asks"
        );
    }

    #[test]
    fn a_test_that_forgot_its_stand_in_is_refused() {
        assert_eq!(Owner.confirm("test this"), Err(REFUSED.into()));
    }

    #[test]
    fn the_release_check_looks_for_the_refusal() {
        let check = include_str!("../../../scripts/verify-bundle.sh");
        assert!(check.contains(&format!("grep -qaF '{REFUSED}'")));
    }
}
