//! The person's own confirm, with Touch ID or their account password, shown by macOS itself
//! (LocalAuthentication). The node asks it before pairing its key and before raising what an
//! agent may do, every time: nothing a caller sends can stand in for it, so an agent can never
//! approve itself.

use std::time::Duration;

/// How long the person has to answer: inside the app's 60 s wait for the node.
pub const WAIT: Duration = Duration::from_secs(50);

/// Asks the person to confirm `reason` ("Yoke wants to …"). `Ok(())` only when they did.
pub trait Confirm: Send + Sync {
    fn confirm(&self, reason: &str) -> Result<(), String>;
}

/// What a refused or unanswered confirm says.
pub const NOT_CONFIRMED: &str = "Not confirmed with Touch ID or your password.";

/// macOS's own prompt.
pub struct Owner;

impl Confirm for Owner {
    fn confirm(&self, reason: &str) -> Result<(), String> {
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
    /// Run once, as if while the person's prompt is open, before the answer.
    pub during: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

#[cfg(test)]
impl StandIn {
    pub fn new(yes: bool) -> StandIn {
        StandIn {
            yes: yes.into(),
            asked: Default::default(),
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
    fn confirm(&self, _: &str) -> Result<(), String> {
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
