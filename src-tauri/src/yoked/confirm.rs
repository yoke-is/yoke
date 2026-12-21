//! The person's own confirm, with Touch ID or their account password, shown by macOS itself
//! (LocalAuthentication). The node asks it before pairing its key, before raising what a running
//! agent may do, every time, and before starting one above the level already confirmed
//! ([`Levels`]): nothing a caller sends can stand in for it, so an agent can never approve itself.

use super::agents::{self, Role, Start};
use crate::risk::Autonomy;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long the person has to answer: inside the app's 60 s wait for the node.
pub const WAIT: Duration = Duration::from_secs(50);

/// Asks the person to confirm `reason` ("Yoke wants to …"). `Ok(())` only when they did.
pub trait Confirm: Send + Sync {
    fn confirm(&self, reason: &str) -> Result<(), String>;
}

/// What a refused or unanswered confirm says.
pub const NOT_CONFIRMED: &str = "Not confirmed with Touch ID or your password.";

/// Who a confirmed level covers: agents in one role, in one project and folder.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Scope {
    project: String,
    folder: PathBuf,
    concierge: bool,
}

impl Scope {
    /// By the folder's real path, so a link that points somewhere else since isn't covered.
    pub fn new(project: &str, folder: &str, role: Role) -> Scope {
        Scope {
            project: project.into(),
            folder: std::fs::canonicalize(folder).unwrap_or_else(|_| folder.into()),
            concierge: role == Role::Concierge,
        }
    }
}

/// The highest level the person confirmed starting agents at, for each scope, since the node
/// started. Kept only in memory: an agent runs as the person's own account, so it could write any
/// file that said what they confirmed.
#[derive(Default)]
pub struct Levels(HashMap<Scope, Autonomy>);

impl Levels {
    /// Whether an agent may start at `level` without asking. The lowest level always may.
    pub fn cover(&self, scope: &Scope, level: Autonomy) -> bool {
        level == Autonomy::Intern || self.0.get(scope).is_some_and(|&upto| level <= upto)
    }

    pub fn raise(&mut self, scope: Scope, level: Autonomy) {
        let upto = self.0.entry(scope).or_insert(level);
        *upto = level.max(*upto);
    }

    /// The person lowered an agent in `scope` to `level`: starting one above it asks again.
    pub fn lower(&mut self, scope: &Scope, level: Autonomy) {
        if let Some(upto) = self.0.get_mut(scope) {
            *upto = level.min(*upto);
        }
    }
}

/// What the prompt for `start` at `level` says after "Yoke wants to". A yes covers later starts
/// too, so it says so, and names the folder they work in.
pub fn start_reason(start: &Start, level: Autonomy) -> String {
    let folder: String = Path::new(&start.folder)
        .file_name()
        .map_or(start.folder.clone(), |f| f.to_string_lossy().into_owned())
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(60)
        .collect();
    let what = match start.role {
        Role::Agent => format!(
            "let agents in \u{201c}{folder}\u{201d} act at {}",
            level.name()
        ),
        Role::Concierge if agents::may_start(Some(level)) => format!(
            "let a Concierge in \u{201c}{folder}\u{201d} act at {}, and start agents that do",
            level.name()
        ),
        Role::Concierge => {
            format!(
                "let a Concierge in \u{201c}{folder}\u{201d} act at {}",
                level.name()
            )
        }
    };
    format!(
        "{what}, with less asking you first, starting with {}",
        start.name
    )
}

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
