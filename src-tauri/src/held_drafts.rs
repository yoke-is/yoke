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

#[derive(Default)]
pub struct Held {
    /// For the next window: drafts of projects it may show.
    open: Vec<Draft>,
    /// Drafts a window took and gave back unshown: kept apart, so a hand-over doesn't replace them.
    returned: Vec<Draft>,
    sealed: Vec<Sealed>,
}

impl Held {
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
        let closed = project_access::closed(dir);
        // Someone else is signed in now: a moved project open to them still keeps its words for
        // whoever wrote them.
        let someone_else = writer != project_access::account(dir).as_ref();
        let kept_for_writer = |p: &String| {
            closed.contains_key(p) || (someone_else && crate::server_move::moved(dir, p).is_some())
        };
        for d in drafts.into_iter().filter(|d| !d.text.trim().is_empty()) {
            let Some(project) = d.project.clone().filter(kept_for_writer) else {
                // The same piece handed over twice is kept once.
                let into = if returned {
                    &mut self.returned
                } else {
                    &mut self.open
                };
                if !into.contains(&d) {
                    into.push(d);
                }
                continue;
            };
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
            // Given back, it is older than any hand-over of the same piece.
            if returned && self.sealed.iter().any(same) {
                continue;
            }
            // A later copy of the same draft by the same account replaces it; another account's stays.
            self.sealed.retain(|s| {
                !(s.project == project
                    && s.place == d.place
                    && s.key == d.key
                    && s.account.as_ref() == writer)
            });
            self.sealed.push(Sealed {
                project,
                place: d.place,
                key: d.key,
                account: writer.cloned(),
                bytes,
                is_sealed,
            });
        }
    }

    /// What the window may show now: every draft of a project open to it, and the sealed ones of
    /// projects open again to the account that wrote them.
    pub fn take(&mut self, dir: &Path, now: Option<&Account>, seal: &dyn Seal) -> Vec<Draft> {
        let closed = project_access::closed(dir);
        let mut out = std::mem::take(&mut self.returned);
        out.append(&mut self.open);
        let mut kept = Vec::new();
        for s in std::mem::take(&mut self.sealed) {
            let ready = !closed.contains_key(&s.project) && s.account.as_ref() == now;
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
            .count()
    }
}

/// The app's held drafts.
pub static HELD: Mutex<Option<Held>> = Mutex::new(None);

/// Whose words the window holds: the account it showed when it loaded. A sign-in as someone else
/// since doesn't make what was typed before it theirs.
#[derive(Default)]
pub struct Shown(Mutex<Option<Option<Account>>>);

impl Shown {
    /// A window loaded, unless this one already said whom it showed: a later take by the same
    /// window doesn't change who wrote what it holds.
    pub fn first_load(&self, who: Option<Account>) {
        let mut shown = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if shown.is_none() {
            *shown = Some(who);
        }
    }

    /// The window handed over: the next one says whom it shows.
    pub fn handed_over(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Who wrote what the window hands over; `now` when no window said, or it showed nobody.
    pub fn writer(&self, now: Option<Account>) -> Option<Account> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
            .flatten()
            .or(now)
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
            1,
            "ada's later copy replaces her own"
        );
        member_here(d.path(), "p", &ada());
        assert_eq!(
            held.take(d.path(), Some(&ada()), &InMemory),
            [draft(Some("p"), "ada's, later")]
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
    fn a_closed_projects_draft_given_back_never_replaces_a_newer_hand_over() {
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
                [draft(Some("p"), "newer")],
                "{back_first}"
            );
            std::fs::remove_file(d.path().join("project-access.json")).unwrap();
        }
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
