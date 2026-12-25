//! The person's own confirm, with Touch ID or their account password, shown by macOS itself
//! (LocalAuthentication). The node asks it before pairing its key, before raising what a running
//! agent may do, every time, and before starting or waking one above the level already confirmed
//! ([`Levels`]): nothing a caller sends can stand in for it, so an agent can never approve itself.

use super::agents::{self, Role, Start};
use crate::risk::Autonomy;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;
use unicode_normalization::UnicodeNormalization;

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

/// What the prompt for `start` at `level` says after "Yoke wants to", also when a message wakes an
/// agent. A yes covers later starts and wakes too, so it says so, and names all of the [`Scope`] it
/// covers. `name` is the project's name in the app ([`project_name`]). Any agent could write the
/// file it comes from, so it follows the id and the folder, which a yes covers, and a long one is
/// cut short. Each space in the folder shows as `\u{2423}`, since one where a line ends would not
/// be seen.
pub fn start_reason(start: &Start, level: Autonomy, name: Option<&str>) -> String {
    let who = match start.role {
        Role::Agent => format!("agents act at {}", level.name()),
        Role::Concierge if agents::may_start(Some(level)) => {
            format!(
                "a Concierge act at {}, and start agents that do",
                level.name()
            )
        }
        Role::Concierge => format!("a Concierge act at {}", level.name()),
    };
    let name = name.map(|n| format!(" ({} in Yoke)", quoted(n, 60, ' ')));
    format!(
        "let {who}, with less asking you first, in project {}, folder {}{}, starting with {}",
        start.project,
        quoted(&start.folder, usize::MAX, '\u{2423}'),
        name.unwrap_or_default(),
        start.name
    )
}

/// `text` in curly quotes, cut to `most` characters as shown, with `space` for each space. Only
/// what [`script`] knows is shown as it is; the rest is written out (`\u{202e}`), so nothing can end
/// the quotes, hide, or move the text around it. An accent stored on its own is joined to its
/// letter first: a Mac's disk takes both for one name.
fn quoted(text: &str, most: usize, space: char) -> String {
    let text: String = text.nfc().collect();
    let (mut out, mut shown, mut before) = (String::from("\u{201c}"), 0, ' ');
    for word in text.split_inclusive([' ', '/']) {
        // In a word of more than one kind, a letter that isn't Latin can pass for one that is, a
        // digit or a slash (`a\u{30ce}b`). What `script` doesn't know counts as a kind too: it is
        // written out, and the letter stays beside it.
        let mut kinds: Vec<_> = word.trim_end_matches(' ').chars().map(script).collect();
        kinds.retain(|s| *s != Some(Script::Punctuation));
        let mixed = kinds.windows(2).any(|two| two[0] != two[1]);
        for c in word.chars() {
            // Two apostrophes look like the end of the quotes; these letters are drawn with one.
            let twice = matches!(c, '\'' | '\u{2019}')
                && matches!(before, '\'' | '\u{2019}' | 'ď' | 'Ľ' | 'ľ' | 'ť');
            let plain = match script(c) {
                None => false,
                Some(Script::Latin | Script::Digit) => true,
                Some(Script::Punctuation) => !twice,
                Some(Script::Greek | Script::Cyrillic | Script::EastAsian) => !mixed,
            };
            let written = match c {
                ' ' => space.to_string(),
                '\\' | '\n' | '\t' | '\r' => c.escape_default().to_string(),
                _ if plain => c.to_string(),
                _ => c.escape_unicode().to_string(),
            };
            shown += written.chars().count();
            if shown > most {
                return out + "\u{2026}\u{201d}";
            }
            out.push_str(&written);
            before = c;
        }
    }
    out + "\u{201d}"
}

#[derive(Clone, Copy, PartialEq)]
enum Script {
    Latin,
    Greek,
    Cyrillic,
    EastAsian,
    Digit,
    Punctuation,
}

/// The script of a character that is always seen, keeps its place and can't be taken for a
/// quotation mark; none for any other. A list of what to show, since any list of what to hide
/// misses some. Emoji and letters written right to left aren't on it: some emoji have no picture
/// or vanish into the one before, and a line that wraps can put such letters out of order.
fn script(c: char) -> Option<Script> {
    match c {
        '"' | '\\' | '\u{149}' => None,
        'a'..='z' | 'A'..='Z' => Some(Script::Latin),
        '0'..='9' => Some(Script::Digit),
        '!'..='~' | '\u{2019}' => Some(Script::Punctuation),
        '\u{c0}'..='\u{17f}'
        | '\u{1a0}'
        | '\u{1a1}'
        | '\u{1af}'
        | '\u{1b0}'
        | '\u{218}'..='\u{21b}'
        | '\u{1ea0}'..='\u{1ef9}' => c.is_alphabetic().then_some(Script::Latin),
        '\u{386}'..='\u{3ce}' => c.is_alphabetic().then_some(Script::Greek),
        '\u{400}'..='\u{45f}' | '\u{490}' | '\u{491}' => Some(Script::Cyrillic),
        // Kana, Chinese characters, Hangul.
        '\u{3041}'..='\u{3096}'
        | '\u{30a1}'..='\u{30fa}'
        | '\u{30fc}'
        | '\u{4e00}'..='\u{9fff}'
        | '\u{ac00}'..='\u{d7a3}' => Some(Script::EastAsian),
        _ => None,
    }
}

/// The app's list of projects, as far as it is read here.
#[derive(serde::Deserialize)]
struct Listed {
    projects: Vec<ListedProject>,
}

#[derive(serde::Deserialize)]
struct ListedProject {
    id: String,
    name: String,
}

/// The name the installed app shows for `project`, none when it has none there or the app's list
/// can't be read. `node` is the node's own folder, `~/.yoke/yoked`. Any agent could put a pipe or
/// an endless file in the list's place, so the read never waits and stops at a sensible size.
pub fn project_name(node: &Path, project: &str) -> Option<String> {
    let list = crate::store::installed_dir(node.parent()?.parent()?).join("projects.json");
    let bytes = crate::sketch_history::read_capped(&list, 8 << 20).ok()?;
    let listed: Listed = serde_json::from_slice(&bytes).ok()?;
    let name = (listed.projects.into_iter())
        .find(|p| p.id == project)?
        .name;
    (!name.trim().is_empty()).then_some(name)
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
    /// What each prompt said.
    pub said: std::sync::Mutex<Vec<String>>,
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
            said: Default::default(),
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
    fn confirm_while(&self, reason: &str, wanted: &dyn Fn() -> bool) -> Result<(), String> {
        self.said.lock().unwrap().push(reason.into());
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
