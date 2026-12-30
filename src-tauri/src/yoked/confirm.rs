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

/// How often an open prompt looks whether it is still wanted.
#[cfg(any(target_os = "macos", test))]
const LOOK: Duration = Duration::from_millis(50);

/// Asks the person to confirm `reason` ("Yoke wants to …"). `Ok(())` only when they did.
pub trait Confirm: Send + Sync {
    fn confirm(&self, reason: &str) -> Result<(), String> {
        self.confirm_while(reason, &|| true)
    }

    /// [`Confirm::confirm`], with the prompt taken away, unconfirmed, once `wanted` says no.
    fn confirm_while(&self, reason: &str, wanted: &dyn Fn() -> bool) -> Result<(), String>;
}

/// The person's answer from `rx`: none after `wait`, or once `wanted` says no.
#[cfg(any(target_os = "macos", test))]
pub(super) fn answer(
    rx: &std::sync::mpsc::Receiver<bool>,
    wait: Duration,
    wanted: &dyn Fn() -> bool,
) -> Option<bool> {
    use std::sync::mpsc::RecvTimeoutError::Timeout;
    let until = std::time::Instant::now() + wait;
    loop {
        let left = until.saturating_duration_since(std::time::Instant::now());
        match rx.recv_timeout(left.min(LOOK)) {
            Ok(yes) => return Some(yes),
            Err(Timeout) if !left.is_zero() && wanted() => {}
            Err(_) => return None,
        }
    }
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
    /// `folder` is the real path the agent starts in ([`agents::real_folder`]).
    pub fn new(project: &str, folder: &str, role: Role) -> Scope {
        Scope {
            project: project.into(),
            folder: folder.into(),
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
        level <= self.upto(scope)
    }

    /// The highest level an agent may start at without asking.
    pub fn upto(&self, scope: &Scope) -> Autonomy {
        self.0.get(scope).copied().unwrap_or(Autonomy::Intern)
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
    fn confirm_while(&self, reason: &str, wanted: &dyn Fn() -> bool) -> Result<(), String> {
        #[cfg(any(test, debug_assertions, feature = "dev-tools", feature = "update-e2e"))]
        may_ask(cfg!(test), std::env::var_os(REAL_PROMPT).as_deref())?;
        imp::confirm(reason, WAIT, wanted)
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

    pub fn confirm(reason: &str, wait: Duration, wanted: &dyn Fn() -> bool) -> Result<(), String> {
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
        let answered = super::answer(&rx, wait, wanted);
        if answered.is_none() {
            // SAFETY: invalidate takes no arguments; it dismisses a prompt still showing.
            let () = unsafe { msg_send![&context, invalidate] };
        }
        match answered {
            Some(true) => Ok(()),
            _ => Err(NOT_CONFIRMED.into()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod imp {
    pub fn confirm(_: &str, _: std::time::Duration, _: &dyn Fn() -> bool) -> Result<(), String> {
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
    /// While set, the prompt stays open, as when nobody answers it.
    pub open: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl StandIn {
    pub fn new(yes: bool) -> StandIn {
        StandIn {
            yes: yes.into(),
            asked: Default::default(),
            during: Default::default(),
            open: Default::default(),
        }
    }

    /// Answer yes or no from now on.
    pub fn answer(&self, yes: bool) {
        self.yes.store(yes, std::sync::atomic::Ordering::SeqCst);
    }

    /// Leave the next prompts unanswered, or answer them from now on.
    pub fn leave_open(&self, open: bool) {
        self.open.store(open, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn asked(&self) -> usize {
        self.asked.load(std::sync::atomic::Ordering::SeqCst)
    }
}

#[cfg(test)]
impl Confirm for StandIn {
    fn confirm_while(&self, _: &str, wanted: &dyn Fn() -> bool) -> Result<(), String> {
        self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Some(during) = self.during.lock().unwrap().take() {
            during();
        }
        // Longer than a test's client waits for an answer.
        let until = std::time::Instant::now() + Duration::from_secs(120);
        while self.open.load(std::sync::atomic::Ordering::SeqCst)
            && std::time::Instant::now() < until
        {
            if !wanted() {
                return Err(NOT_CONFIRMED.into());
            }
            std::thread::sleep(Duration::from_millis(10));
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
