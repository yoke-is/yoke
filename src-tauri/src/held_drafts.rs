//! Unsent text the window hands over before it reloads, so a reload never drops it. The window
//! takes back what it may show at once. A project closed to whoever is signed in keeps its drafts
//! sealed to the account that wrote them, and gives them back only once that account can open it
//! again. Nothing here is written to disk, so drafts are kept until Yoke quits.

use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::project_access::{self, Account};

/// One unsent piece of text, as the window keeps it: which of its stores (`place`), under which
/// key there, and the text itself, which the window alone reads. `project` is none for text no
/// project owns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Draft {
    pub project: Option<String>,
    pub place: String,
    pub key: String,
    pub text: String,
}

/// Seals a closed project's drafts to one account. ph-50's will keep them on disk, readable only
/// with that account's sign-in; `InMemory` keeps them as they are, in memory only.
pub trait Seal: Send + Sync {
    fn seal(&self, account: Option<&Account>, bytes: Vec<u8>) -> Result<Vec<u8>, String>;
    /// Only while `account` is signed in.
    fn open(&self, account: Option<&Account>, bytes: Vec<u8>) -> Result<Vec<u8>, String>;
}

pub struct InMemory;

impl Seal for InMemory {
    fn seal(&self, _: Option<&Account>, bytes: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(bytes)
    }
    fn open(&self, _: Option<&Account>, bytes: Vec<u8>) -> Result<Vec<u8>, String> {
        Ok(bytes)
    }
}

struct Sealed {
    project: String,
    place: String,
    key: String,
    /// Whoever was signed in when it was written, none if nobody was.
    account: Option<Account>,
    bytes: Vec<u8>,
    /// False when sealing failed and `bytes` is the draft as it was.
    is_sealed: bool,
}

/// A draft the next window may have, and who wrote it.
struct Open {
    writer: Option<Account>,
    draft: Draft,
}

#[derive(Default)]
pub struct Held {
    /// For the next window: drafts of projects it may show.
    open: Vec<Open>,
    /// Drafts a window took and gave back unshown: older than any it hands over.
    returned: Vec<Open>,
    sealed: Vec<Sealed>,
}

/// Which projects' drafts wait for their writer now: those closed to whoever is signed in, and
/// those that moved when that is someone else.
struct Waits<'a> {
    dir: &'a Path,
    closed: std::collections::BTreeMap<String, project_access::Why>,
    now: Option<Account>,
}

impl<'a> Waits<'a> {
    fn new(dir: &'a Path) -> Self {
        Waits {
            dir,
            closed: project_access::closed(dir),
            now: project_access::account(dir),
        }
    }

    fn holds(&self, project: &str, writer: Option<&Account>) -> bool {
        self.closed.contains_key(project)
            || (writer != self.now.as_ref()
                && crate::server_move::moved(self.dir, project).is_some())
    }
}

impl Held {
    /// `drafts_keep`: what the window `shown` tells of hands over before it reloads.
    pub fn hand_over(&mut self, dir: &Path, shown: &Shown, drafts: Vec<Draft>) {
        let writer = shown.writer(project_access::writer(dir));
        self.keep(dir, writer.as_ref(), drafts, &InMemory);
        shown.handed_over();
    }

    /// `drafts_take`: what that window may show now.
    pub fn take_back(&mut self, dir: &Path, shown: &Shown) -> Vec<Draft> {
        if !shown.load(dir) {
            return Vec::new();
        }
        self.take(dir, project_access::account(dir).as_ref(), &InMemory)
    }

    /// Keeps every draft the window holds, beside any no window has taken yet: a window can hand
    /// over before it took back what the last one did. `writer` is the account signed in when they
    /// were written; a project closed now seals its drafts to it.
    pub fn keep(
        &mut self,
        dir: &Path,
        writer: Option<&Account>,
        drafts: Vec<Draft>,
        seal: &dyn Seal,
    ) {
        self.hold(dir, writer, drafts, seal, false);
    }

    /// Keeps drafts a window took but didn't show, beside what it hands over.
    pub fn give_back(
        &mut self,
        dir: &Path,
        writer: Option<&Account>,
        drafts: Vec<Draft>,
        seal: &dyn Seal,
    ) {
        self.hold(dir, writer, drafts, seal, true);
    }

    fn hold(
        &mut self,
        dir: &Path,
        writer: Option<&Account>,
        drafts: Vec<Draft>,
        seal: &dyn Seal,
        returned: bool,
    ) {
        let waits = Waits::new(dir);
        self.recheck(&waits, seal);
        for d in drafts.into_iter().filter(|d| !d.text.trim().is_empty()) {
            match d.project.clone().filter(|p| waits.holds(p, writer)) {
                Some(project) => self.seal(project, writer, d, seal, returned),
                None => {
                    let into = if returned {
                        &mut self.returned
                    } else {
                        &mut self.open
                    };
                    // The same piece handed over twice is kept once.
                    if !into
                        .iter()
                        .any(|o| o.draft == d && o.writer.as_ref() == writer)
                    {
                        into.push(Open {
                            writer: writer.cloned(),
                            draft: d,
                        });
                    }
                }
            }
        }
    }

    /// Seals the drafts no window has taken whose project closed, or that someone else would see,
    /// since they were handed over.
    fn recheck(&mut self, waits: &Waits, seal: &dyn Seal) {
        for returned in [true, false] {
            let list = if returned {
                &mut self.returned
            } else {
                &mut self.open
            };
            for o in std::mem::take(list) {
                match (o.draft.project.clone()).filter(|p| waits.holds(p, o.writer.as_ref())) {
                    Some(project) => self.seal(project, o.writer.as_ref(), o.draft, seal, returned),
                    None if returned => self.returned.push(o),
                    None => self.open.push(o),
                }
            }
        }
    }

    /// Seals `d` to `writer`, beside any other words of theirs for the same place: no window had
    /// those, so `d` doesn't include them. Given back, it is older, and goes before them.
    fn seal(
        &mut self,
        project: String,
        writer: Option<&Account>,
        d: Draft,
        seal: &dyn Seal,
        returned: bool,
    ) {
        let plain = serde_json::to_vec(&d).unwrap_or_default();
        let (bytes, is_sealed) = match seal.seal(writer, plain.clone()) {
            Ok(b) => (b, true),
            Err(e) => {
                // Kept as it is, still out of the window's reach until the project opens.
                crate::applog::write(&format!("a draft couldn't be sealed: {e}"));
                (plain, false)
            }
        };
        let same = |s: &Sealed| {
            s.project == project
                && s.place == d.place
                && s.key == d.key
                && s.account.as_ref() == writer
        };
        if self.sealed.iter().any(|s| same(s) && s.bytes == bytes) {
            return;
        }
        let at = (self.sealed.iter().position(same))
            .filter(|_| returned)
            .unwrap_or(self.sealed.len());
        self.sealed.insert(
            at,
            Sealed {
                project,
                place: d.place,
                key: d.key,
                account: writer.cloned(),
                bytes,
                is_sealed,
            },
        );
    }

    /// What the window may show now: every draft of a project open to it, and the sealed ones of
    /// projects open again to the account that wrote them.
    pub fn take(&mut self, dir: &Path, now: Option<&Account>, seal: &dyn Seal) -> Vec<Draft> {
        let waits = Waits::new(dir);
        self.recheck(&waits, seal);
        let mut out: Vec<Draft> = std::mem::take(&mut self.returned)
            .into_iter()
            .chain(std::mem::take(&mut self.open))
            .map(|o| o.draft)
            .collect();
        let mut kept = Vec::new();
        for s in std::mem::take(&mut self.sealed) {
            let ready = !waits.closed.contains_key(&s.project) && s.account.as_ref() == now;
            let opened = ready
                .then(|| match s.is_sealed {
                    true => seal.open(now, s.bytes.clone()).ok(),
                    false => Some(s.bytes.clone()),
                })
                .flatten()
                .and_then(|b| serde_json::from_slice::<Draft>(&b).ok());
            match opened {
                Some(d) => out.push(d),
                None => kept.push(s),
            }
        }
        self.sealed = kept;
        out
    }

    /// How many of `account`'s drafts `project` holds.
    pub fn sealed_in(&self, project: &str, account: Option<&Account>) -> usize {
        self.sealed
            .iter()
            .filter(|s| s.project == project && s.account.as_ref() == account)
            // Which channels the words were written in, which goes with them.
            .filter(|s| !s.key.ends_with("#channels"))
            .count()
    }
}

/// The app's held drafts.
pub static HELD: Mutex<Option<Held>> = Mutex::new(None);

/// Whose words the window holds: the account signed in when its page began, or the first to sign in
/// after it loaded with nobody signed in. A later sign-in as someone else doesn't make them theirs.
#[derive(Default)]
pub struct Shown(Mutex<Option<Window>>);

struct Window {
    who: Option<Account>,
    /// It gave what it holds to the core and is about to go: the next one says whom it shows.
    handed_over: bool,
}

impl Shown {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Window>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A page began in the window, before anything can be typed in it, with `who` signed in.
    pub fn page_began(&self, who: Option<Account>) {
        *self.lock() = Some(Window {
            who,
            handed_over: false,
        });
    }

    /// The window asked for its drafts, with the data folder `dir`: whether it may have them. Not
    /// while it still shows someone else than who is signed in: the next window gets them.
    pub fn load(&self, dir: &Path) -> bool {
        // Whoever was last signed in is nobody here: what is typed next isn't theirs.
        let now = project_access::account(dir);
        self.first_load(now.clone());
        now.is_none_or(|now| !self.shows_someone_else(&now))
    }

    /// A window loaded, unless this one already said whom it showed: a later take by the same
    /// window doesn't change who wrote what it holds.
    fn first_load(&self, who: Option<Account>) {
        let mut shown = self.lock();
        match shown.as_mut() {
            Some(w) if !w.handed_over => w.who = w.who.take().or(who),
            _ => {
                *shown = Some(Window {
                    who,
                    handed_over: false,
                })
            }
        }
    }

    /// `who` signed in: whether the window shows someone else, so it has to hand over what it holds
    /// and reload before `who` types in it.
    pub fn signed_in(&self, who: &Account) -> bool {
        if let Some(w) = self.lock().as_mut().filter(|w| !w.handed_over) {
            w.who.get_or_insert_with(|| who.clone());
        }
        self.shows_someone_else(who)
    }

    fn shows_someone_else(&self, now: &Account) -> bool {
        (self.lock().as_ref())
            .is_some_and(|w| !w.handed_over && w.who.as_ref().is_some_and(|who| who != now))
    }

    /// The window handed over, or is reloaded without: the next one says whom it shows. What this
    /// one still gives back stays its account's.
    pub fn handed_over(&self) {
        if let Some(w) = self.lock().as_mut() {
            w.handed_over = true;
        }
    }

    /// Who wrote what the window hands over; `now` when no window said, or it showed nobody.
    pub fn writer(&self, now: Option<Account>) -> Option<Account> {
        (self.lock().as_ref()).and_then(|w| w.who.clone()).or(now)
    }
}

/// Whom the app's window showed when it loaded.
pub static SHOWN: Shown = Shown(Mutex::new(None));

pub fn with<T>(f: impl FnOnce(&mut Held) -> T) -> T {
    let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
    f(held.get_or_insert_with(Held::default))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server_move::Binding;

    fn ada() -> Account {
        Account {
            issuer: "https://clerk.example".into(),
            id: "user_ada".into(),
        }
    }

    fn draft(project: Option<&str>, text: &str) -> Draft {
        Draft {
            project: project.map(str::to_string),
            place: "composer".into(),
            key: project.unwrap_or("none").into(),
            text: text.into(),
        }
    }

    fn moved(dir: &Path, project: &str) {
        let b = Binding {
            relay: "https://relay.example".into(),
            room: format!("room-{project}"),
            by: "Ada".into(),
            asked: 1,
            moved: Some(2),
            nothing_there: false,
            chat_from: None,
        };
        let path = dir.join("project-server").join(format!("{project}.json"));
        crate::store::write_json(&path, &b).unwrap();
    }

    /// `who` signed in on this Mac, as a launch that hasn't reached Clerk reads it, and a member
    /// of `project`.
    fn member_here(dir: &Path, project: &str, who: &Account) {
        project_access::heard(
            dir,
            "https://relay.example",
            &format!("room-{project}"),
            who,
            true,
        );
        let path = dir.join("project-access.json");
        let mut v: serde_json::Value = crate::store::read_json(&path).unwrap().unwrap();
        v["account"] = serde_json::to_value(who).unwrap();
        v["ended"] = false.into();
        crate::store::write_json(&path, &v).unwrap();
    }

    #[test]
    fn a_reload_gives_back_every_draft_of_a_project_still_open() {
        let d = tempfile::tempdir().unwrap();
        let mut held = Held::default();
        let drafts = vec![
            draft(Some("here"), "half a thought"),
            draft(None, "no project"),
        ];
        held.keep(d.path(), None, drafts.clone(), &InMemory);
        assert_eq!(held.take(d.path(), None, &InMemory), drafts);
        assert!(
            held.take(d.path(), None, &InMemory).is_empty(),
            "taken once"
        );
    }

    #[test]
    fn a_closed_projects_draft_waits_for_the_account_that_wrote_it() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        let mut held = Held::default();
        held.keep(
            d.path(),
            Some(&ada()),
            vec![draft(Some("p"), "unsent")],
            &InMemory,
        );
        assert_eq!(held.sealed_in("p", Some(&ada())), 1);
        assert!(
            held.take(d.path(), None, &InMemory).is_empty(),
            "closed: nothing shown"
        );
        // Open again to a member, but another account: still not shown.
        let bea = Account {
            id: "user_bea".into(),
            ..ada()
        };
        member_here(d.path(), "p", &bea);
        assert!(project_access::closed(d.path()).is_empty(), "open to bea");
        assert!(held.take(d.path(), Some(&bea), &InMemory).is_empty());
        assert_eq!(held.sealed_in("p", Some(&ada())), 1, "still held");
        // The account that wrote it signs in, and it comes back.
        member_here(d.path(), "p", &ada());
        assert_eq!(
            held.take(d.path(), Some(&ada()), &InMemory),
            [draft(Some("p"), "unsent")]
        );
        assert_eq!(held.sealed_in("p", Some(&ada())), 0);
    }

    #[test]
    fn two_accounts_drafts_in_one_closed_project_are_both_kept() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        let bea = Account {
            id: "user_bea".into(),
            ..ada()
        };
        let mut held = Held::default();
        held.keep(
            d.path(),
            Some(&ada()),
            vec![draft(Some("p"), "ada's")],
            &InMemory,
        );
        held.keep(
            d.path(),
            Some(&bea),
            vec![draft(Some("p"), "bea's")],
            &InMemory,
        );
        assert_eq!(
            (
                held.sealed_in("p", Some(&ada())),
                held.sealed_in("p", Some(&bea))
            ),
            (1, 1),
            "bea's doesn't replace ada's, and each counts only its own"
        );
        held.keep(
            d.path(),
            Some(&ada()),
            vec![draft(Some("p"), "ada's, later")],
            &InMemory,
        );
        assert_eq!(
            held.sealed_in("p", Some(&ada())),
            2,
            "ada's later words don't replace hers no window took"
        );
        member_here(d.path(), "p", &ada());
        assert_eq!(
            held.take(d.path(), Some(&ada()), &InMemory),
            [draft(Some("p"), "ada's"), draft(Some("p"), "ada's, later")]
        );
        assert_eq!(
            (
                held.sealed_in("p", Some(&ada())),
                held.sealed_in("p", Some(&bea))
            ),
            (0, 1),
            "bea's still waits for bea"
        );
    }

    #[test]
    fn words_typed_before_a_sign_in_as_someone_else_stay_with_whoever_typed_them() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        let bea = Account {
            id: "user_bea".into(),
            ..ada()
        };
        let shown = Shown::default();
        assert_eq!(
            shown.writer(Some(bea.clone())),
            Some(bea.clone()),
            "no window yet"
        );
        shown.first_load(Some(ada()));
        // A take after an access change in the same window doesn't make the words Bea's.
        shown.first_load(Some(bea.clone()));
        // Bea signed in over Ada before the window handed over.
        let writer = shown.writer(Some(bea.clone()));
        assert_eq!(writer, Some(ada()));
        let mut held = Held::default();
        held.keep(
            d.path(),
            writer.as_ref(),
            vec![draft(Some("p"), "ada's")],
            &InMemory,
        );
        member_here(d.path(), "p", &bea);
        assert!(held.take(d.path(), Some(&bea), &InMemory).is_empty());
        assert_eq!(held.sealed_in("p", Some(&ada())), 1);
        // The next window shows Bea.
        shown.handed_over();
        shown.first_load(Some(bea.clone()));
        assert_eq!(shown.writer(Some(ada())), Some(bea.clone()));
    }

    #[test]
    fn ada_s_words_handed_over_after_the_project_opened_to_bea_stay_ada_s() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        let bea = Account {
            id: "user_bea".into(),
            ..ada()
        };
        member_here(d.path(), "p", &bea);
        let mut held = Held::default();
        held.keep(
            d.path(),
            Some(&ada()),
            vec![draft(Some("p"), "ada's")],
            &InMemory,
        );
        assert!(held.take(d.path(), Some(&bea), &InMemory).is_empty());
        assert_eq!(held.sealed_in("p", Some(&ada())), 1);
    }

    #[test]
    fn a_window_that_loaded_with_nobody_signed_in_holds_whoever_signs_in_words() {
        let shown = Shown::default();
        shown.first_load(None);
        assert_eq!(shown.writer(Some(ada())), Some(ada()));
    }

    #[test]
    fn drafts_given_back_and_a_hand_over_are_both_kept_whichever_comes_first() {
        let d = tempfile::tempdir().unwrap();
        for back_first in [true, false] {
            let mut held = Held::default();
            let back = || vec![draft(Some("p"), "taken, not shown")];
            let over = vec![draft(Some("q"), "handed over")];
            if back_first {
                held.give_back(d.path(), Some(&ada()), back(), &InMemory);
            }
            held.keep(d.path(), Some(&ada()), over, &InMemory);
            if !back_first {
                held.give_back(d.path(), Some(&ada()), back(), &InMemory);
            }
            let mut texts: Vec<String> = (held.take(d.path(), Some(&ada()), &InMemory))
                .into_iter()
                .map(|d| d.text)
                .collect();
            texts.sort();
            assert_eq!(texts, ["handed over", "taken, not shown"], "{back_first}");
        }
    }

    #[test]
    fn a_hand_over_before_the_last_one_was_taken_keeps_both() {
        let d = tempfile::tempdir().unwrap();
        let mut held = Held::default();
        let first = draft(Some("p"), "from the first window");
        let second = draft(Some("q"), "from the second");
        held.keep(d.path(), Some(&ada()), vec![first.clone()], &InMemory);
        held.keep(
            d.path(),
            Some(&ada()),
            vec![second.clone(), first.clone()],
            &InMemory,
        );
        assert_eq!(
            held.take(d.path(), Some(&ada()), &InMemory),
            [first, second]
        );
    }

    #[test]
    fn a_closed_projects_draft_given_back_is_kept_before_a_newer_hand_over() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        for back_first in [true, false] {
            let mut held = Held::default();
            let older = || vec![draft(Some("p"), "older")];
            let newer = vec![draft(Some("p"), "newer")];
            if back_first {
                held.give_back(d.path(), Some(&ada()), older(), &InMemory);
            }
            held.keep(d.path(), Some(&ada()), newer, &InMemory);
            if !back_first {
                held.give_back(d.path(), Some(&ada()), older(), &InMemory);
            }
            member_here(d.path(), "p", &ada());
            assert_eq!(
                held.take(d.path(), Some(&ada()), &InMemory),
                [draft(Some("p"), "older"), draft(Some("p"), "newer")],
                "{back_first}"
            );
            std::fs::remove_file(d.path().join("project-access.json")).unwrap();
        }
    }

    fn bea() -> Account {
        Account {
            id: "user_bea".into(),
            ..ada()
        }
    }

    /// Nobody is signed in: the session of whoever was last ended.
    fn sign_out(dir: &Path) {
        let path = dir.join("project-access.json");
        let mut v: serde_json::Value = crate::store::read_json(&path).unwrap().unwrap();
        v["ended"] = true.into();
        crate::store::write_json(&path, &v).unwrap();
    }

    #[test]
    fn an_untaken_draft_is_checked_again_when_its_project_closes_or_someone_else_signs_in() {
        for given_back in [false, true] {
            for next in [None, Some(bea())] {
                let d = tempfile::tempdir().unwrap();
                moved(d.path(), "p");
                member_here(d.path(), "p", &ada());
                let mut held = Held::default();
                let words = vec![draft(Some("p"), "ada's")];
                match given_back {
                    true => held.give_back(d.path(), Some(&ada()), words, &InMemory),
                    false => held.keep(d.path(), Some(&ada()), words, &InMemory),
                }
                match &next {
                    Some(b) => member_here(d.path(), "p", b),
                    None => sign_out(d.path()),
                }
                assert!(
                    held.take(d.path(), next.as_ref(), &InMemory).is_empty(),
                    "given back: {given_back}, next: {next:?}"
                );
                assert_eq!(held.sealed_in("p", Some(&ada())), 1);
                member_here(d.path(), "p", &ada());
                assert_eq!(
                    held.take(d.path(), Some(&ada()), &InMemory),
                    [draft(Some("p"), "ada's")]
                );
            }
        }
    }

    #[test]
    fn a_closed_projects_words_no_window_took_are_kept_beside_later_ones() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        let mut held = Held::default();
        for text in ["A", "B", "B"] {
            held.keep(
                d.path(),
                Some(&ada()),
                vec![draft(Some("p"), text)],
                &InMemory,
            );
        }
        member_here(d.path(), "p", &ada());
        assert_eq!(
            held.take(d.path(), Some(&ada()), &InMemory),
            [draft(Some("p"), "A"), draft(Some("p"), "B")],
            "oldest first, and the same words once"
        );
    }

    #[test]
    fn what_a_window_gives_back_after_handing_over_is_still_its_accounts() {
        let shown = Shown::default();
        shown.first_load(Some(ada()));
        shown.handed_over();
        assert_eq!(shown.writer(Some(bea())), Some(ada()));
        shown.first_load(Some(bea()));
        assert_eq!(shown.writer(Some(ada())), Some(bea()));
    }

    #[test]
    fn words_typed_before_the_first_take_are_whoever_is_signed_in_then() {
        let shown = Shown::default();
        shown.page_began(Some(ada()));
        shown.handed_over();
        // Bea signed in, and types before the new page has listed its projects.
        shown.page_began(Some(bea()));
        assert_eq!(shown.writer(Some(ada())), Some(bea()));
        assert!(shown.signed_in(&ada()), "another sign-in then is seen too");
    }

    #[test]
    fn who_signs_in_after_a_sign_out_writes_their_own_words() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        member_here(d.path(), "p", &ada());
        sign_out(d.path());
        // The window that loaded after Ada's sign-out shows nobody.
        let shown = Shown::default();
        shown.load(d.path());
        member_here(d.path(), "p", &bea());
        assert!(!shown.signed_in(&bea()), "it holds nobody else's words");
        assert_eq!(shown.writer(None), Some(bea()));
        // Someone else after her: the window hands hers over first.
        assert!(shown.signed_in(&ada()));
        assert_eq!(shown.writer(Some(ada())), Some(bea()));
        member_here(d.path(), "p", &ada());
        assert!(!shown.load(d.path()), "ada's drafts wait for her window");
        assert!(!shown.signed_in(&bea()), "herself again");
        // Once it handed over, the next window says whom it shows.
        shown.handed_over();
        assert!(!shown.signed_in(&ada()));
        assert!(shown.load(d.path()));
        assert_eq!(shown.writer(None), Some(ada()));
    }

    #[test]
    fn two_people_signing_in_and_out_in_turn_each_get_only_their_own_words() {
        let d = tempfile::tempdir().unwrap();
        let (dir, shown, mut held) = (d.path(), Shown::default(), Held::default());
        moved(dir, "p");
        member_here(dir, "p", &ada());
        held.take_back(dir, &shown);
        // Ada signs out: p closes and the window reloads with nobody signed in.
        sign_out(dir);
        held.hand_over(dir, &shown, vec![draft(Some("p"), "ada's")]);
        assert!(held.take_back(dir, &shown).is_empty());
        // Bea signs in, which opens p without a reload, types, and signs out.
        member_here(dir, "p", &bea());
        assert!(held.take_back(dir, &shown).is_empty());
        sign_out(dir);
        held.hand_over(dir, &shown, vec![draft(Some("p"), "bea's")]);
        assert!(held.take_back(dir, &shown).is_empty());
        member_here(dir, "p", &ada());
        assert_eq!(
            held.take_back(dir, &shown),
            [draft(Some("p"), "ada's")],
            "ada gets hers alone"
        );
        sign_out(dir);
        held.hand_over(dir, &shown, vec![]);
        held.take_back(dir, &shown);
        member_here(dir, "p", &bea());
        assert_eq!(held.take_back(dir, &shown), [draft(Some("p"), "bea's")]);
    }

    #[test]
    fn the_channels_words_were_written_in_arent_counted_as_something_unsent() {
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        let mut held = Held::default();
        let channels = Draft {
            key: "p#channels".into(),
            ..draft(Some("p"), "[\"c1\"]")
        };
        let given = vec![channels, draft(Some("p"), "unsent")];
        held.keep(d.path(), Some(&ada()), given.clone(), &InMemory);
        assert_eq!(held.sealed_in("p", Some(&ada())), 1);
        member_here(d.path(), "p", &ada());
        assert_eq!(held.take(d.path(), Some(&ada()), &InMemory), given);
    }

    #[test]
    fn words_in_an_open_project_come_back_when_another_project_closes() {
        let d = tempfile::tempdir().unwrap();
        let (dir, shown, mut held) = (d.path(), Shown::default(), Held::default());
        moved(dir, "p");
        moved(dir, "q");
        member_here(dir, "p", &ada());
        // Yoke starts signed out, and Ada was the last person here.
        sign_out(dir);
        held.take_back(dir, &shown);
        member_here(dir, "q", &bea());
        member_here(dir, "p", &bea());
        held.take_back(dir, &shown);
        // Bea is taken out of q, and stays signed in.
        project_access::heard(dir, "https://relay.example", "room-q", &bea(), false);
        held.hand_over(dir, &shown, vec![draft(Some("p"), "bea's")]);
        assert_eq!(held.take_back(dir, &shown), [draft(Some("p"), "bea's")]);
    }

    #[test]
    fn a_draft_that_cant_be_sealed_is_still_held_not_dropped() {
        struct Broken;
        impl Seal for Broken {
            fn seal(&self, _: Option<&Account>, _: Vec<u8>) -> Result<Vec<u8>, String> {
                Err("no key".into())
            }
            fn open(&self, _: Option<&Account>, _: Vec<u8>) -> Result<Vec<u8>, String> {
                Err("nothing was sealed".into())
            }
        }
        let d = tempfile::tempdir().unwrap();
        moved(d.path(), "p");
        let mut held = Held::default();
        held.keep(
            d.path(),
            Some(&ada()),
            vec![draft(Some("p"), "unsent")],
            &Broken,
        );
        assert_eq!(held.sealed_in("p", Some(&ada())), 1);
        assert!(held.take(d.path(), None, &Broken).is_empty());
        // Back once ada can open it, without being opened as sealed.
        member_here(d.path(), "p", &ada());
        assert_eq!(
            held.take(d.path(), Some(&ada()), &Broken),
            [draft(Some("p"), "unsent")]
        );
    }
}
