use super::*;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;

/// Stands in for the Keychain: nothing here reaches it, so no test can raise a password or Touch ID prompt.
#[derive(Default)]
struct FakeKeys {
    items: RefCell<HashMap<String, Vec<u8>>>,
    /// Set: reads give back other bytes than were saved.
    garbled: Cell<bool>,
}

impl Keys for FakeKeys {
    fn get(&self, id: &str) -> Result<Option<Vec<u8>>, String> {
        let got = self.items.borrow().get(id).cloned();
        Ok(got.map(|k| match self.garbled.get() {
            true => b"not the key".to_vec(),
            false => k,
        }))
    }
    fn set(&self, id: &str, key: &[u8]) -> Result<(), String> {
        self.items.borrow_mut().insert(id.into(), key.to_vec());
        Ok(())
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        self.items.borrow_mut().remove(id);
        Ok(())
    }
}

/// Stands in for `hdiutil`: an image is a folder holding its key and a `data` folder, which is moved
/// to the mount folder while open and back when closed. As a real mount does, it covers the folder it
/// opens at, which comes back when it closes just as it was left, mode and all.
#[derive(Default)]
struct FakeDisk {
    open: RefCell<HashMap<PathBuf, PathBuf>>,
    /// Set: a program holds a file open in every open image.
    busy: Cell<bool>,
    /// Set: opening an image says it failed, though it opened, as when it is given up on.
    late: Cell<bool>,
    /// Set: a program that opens its file afresh for each line, as chats are written, writes one
    /// the moment the image has closed, before `hdiutil` is done.
    reopens: Cell<bool>,
    /// Whether that line could be written.
    wrote: Cell<Option<bool>>,
    /// Set: such a program tries to write a line just before the image covers the folder.
    early: Cell<bool>,
    /// What closing an image does instead of closing it and saying so.
    closing: Cell<FakeClosing>,
    /// The images unlocked on the Mac, open in a folder or not.
    attached: RefCell<std::collections::HashSet<PathBuf>>,
    /// Set: an image left unlocked can't be ejected.
    stays: Cell<bool>,
    /// How many more times an image left unlocked is busy when it is ejected.
    held: Cell<u32>,
    /// Set: whether a key opens an image can't be told.
    untried: Cell<bool>,
}

#[derive(Clone, Copy, Default)]
enum FakeClosing {
    #[default]
    Honest,
    /// It closes, and says it timed out.
    LateButClosed,
    /// It says it timed out: nothing is open in the folder, but the image is still unlocked.
    LeftUnlocked,
    /// It says it timed out, and it is still open.
    Stuck,
    /// It says it closed, and it is still open.
    SaysSo,
    /// It says the volume is busy, which it took out of its folder all the same.
    BusyButOut,
}

fn covered(at: &Path) -> PathBuf {
    at.with_extension("covered")
}

impl Disk for FakeDisk {
    fn create(&self, bundle: &Path, key: &[u8]) -> Result<(), String> {
        std::fs::create_dir_all(bundle.join("data")).unwrap();
        std::fs::write(bundle.join("key"), key).unwrap();
        Ok(())
    }
    fn attach(&self, bundle: &Path, at: &Path, key: &[u8]) -> Result<(), String> {
        if std::fs::read(bundle.join("key")).unwrap() != key {
            return Err("Authentication error".into());
        }
        if self.early.get() {
            self.wrote.set(Some(append(at).is_ok()));
        }
        self.attached.borrow_mut().insert(bundle.into());
        std::fs::rename(at, covered(at)).unwrap();
        std::fs::rename(bundle.join("data"), at).unwrap();
        self.open.borrow_mut().insert(at.into(), bundle.into());
        match self.late.get() {
            true => Err("timed out".into()),
            false => Ok(()),
        }
    }
    fn detach(&self, at: &Path, force: bool) -> Result<(), Closing> {
        if self.busy.get() && !force {
            return Err(Closing::Busy);
        }
        // One still in its folder counts down the same, forced or not.
        if self.held.get() > 0 {
            self.held.set(self.held.get() - 1);
            return Err(Closing::Busy);
        }
        let timed_out = Err(Closing::Failed("timed out".into()));
        match self.closing.get() {
            FakeClosing::Stuck => return timed_out,
            FakeClosing::SaysSo => return Ok(()),
            _ => {}
        }
        let bundle = self.open.borrow_mut().remove(at).expect("open");
        std::fs::rename(at, bundle.join("data")).unwrap();
        std::fs::rename(covered(at), at).unwrap();
        if self.reopens.get() {
            self.wrote.set(Some(append(at).is_ok()));
        }
        match self.closing.get() {
            FakeClosing::LeftUnlocked => return timed_out,
            FakeClosing::BusyButOut => {
                self.held.set(2);
                return Err(Closing::Busy);
            }
            _ => self.attached.borrow_mut().remove(&bundle),
        };
        match self.closing.get() {
            FakeClosing::LateButClosed => timed_out,
            _ => Ok(()),
        }
    }
    fn eject(&self, bundle: &Path, force: bool) -> Result<(), Closing> {
        if self.attached.borrow().contains(bundle) {
            if self.busy.get() && !force {
                return Err(Closing::Busy);
            }
            if self.held.get() > 0 {
                self.held.set(self.held.get() - 1);
                return Err(Closing::Busy);
            }
            if self.stays.get() {
                return Err(Closing::Failed("couldn't eject".into()));
            }
        }
        self.attached.borrow_mut().remove(bundle);
        Ok(())
    }
    fn mounted(&self, at: &Path) -> bool {
        self.open.borrow().contains_key(at)
    }
    fn unlocks(&self, bundle: &Path, key: &[u8]) -> Result<bool, String> {
        match self.untried.get() {
            true => Err("timed out".into()),
            false => Ok(std::fs::read(bundle.join("key")).map_err(|e| e.to_string())? == key),
        }
    }
    fn busy_gap(&self) -> std::time::Duration {
        std::time::Duration::ZERO
    }
}

/// Adds a line to a chat in `at`, as `chat.rs` and `dm.rs` do: opening the file each time, and
/// making it when it isn't there.
fn append(at: &Path) -> std::io::Result<()> {
    use std::io::Write;
    (std::fs::OpenOptions::new().create(true).append(true))
        .open(at.join("thread.jsonl"))?
        .write_all(b"private words\n")
}

const EVERY: [Step; 9] = [
    Step::KeySaved,
    Step::Created,
    Step::Opened,
    Step::Marked,
    Step::Reopened,
    Step::Checked,
    Step::KeyKept,
    Step::Noted,
    Step::Named,
];

fn place(dir: &Path) -> Place {
    Place::project(dir, "p-1", "https://sign-in", "acct-1").unwrap()
}

/// A temp folder with the stand-ins and one project's place in it.
fn stand_ins() -> (tempfile::TempDir, FakeKeys, FakeDisk, Place) {
    let d = tempfile::tempdir().unwrap();
    let p = place(d.path());
    (d, FakeKeys::default(), FakeDisk::default(), p)
}

/// Leaves the folder an image opens at writable, as an older build could, killed partway.
fn unlock(at: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if !at.exists() {
        std::fs::create_dir(at).unwrap();
    }
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o700)).unwrap();
}

fn killed_at(at: Step) -> impl Fn(Step) -> Result<(), String> {
    move |s| match s == at {
        true => Err("killed".to_string()),
        false => Ok(()),
    }
}

#[test]
fn an_image_is_made_closed_and_opens_with_its_key_to_what_was_put_in_it() {
    let (_d, keys, disk, p) = stand_ins();
    assert_eq!(make(&p, &keys, &disk), Ok(State::Closed));
    assert!(p.bundle.is_dir());
    // Its own key alone: the making's is gone.
    assert_eq!(keys.items.borrow().len(), 1);
    assert!(keys.items.borrow().contains_key(&p.id().unwrap()));
    open(&p, &keys, &disk).unwrap();
    assert_eq!(settle(&p, &keys, &disk), Ok(State::Open));
    std::fs::write(p.at.join("thread.jsonl"), "hello\n").unwrap();
    close(&p, &disk, false).unwrap();
    assert!(!p.at.join("thread.jsonl").exists());
    open(&p, &keys, &disk).unwrap();
    assert_eq!(
        std::fs::read_to_string(p.at.join("thread.jsonl")).unwrap(),
        "hello\n"
    );
}

#[test]
fn a_making_killed_at_any_step_leaves_nothing_or_a_whole_image() {
    for at in EVERY {
        let (_d, keys, disk, p) = stand_ins();
        settle(&p, &keys, &disk).unwrap();
        // The steps so far, with no clean-up after them, as a kill leaves them.
        let done = steps(&p, &keys, &disk, &killed_at(at));
        assert_eq!(done, Err("killed".into()), "{at:?}");
        let state = settle(&p, &keys, &disk).unwrap();
        assert!(!p.making().exists(), "{at:?}");
        assert!(!disk.mounted(&p.at), "{at:?}");
        assert!(
            std::fs::write(p.at.join("leak.txt"), "x").is_err(),
            "{at:?}"
        );
        if at == Step::Named {
            assert_eq!(state, State::Closed);
        } else {
            assert_eq!(state, State::None, "{at:?}");
            assert!(keys.items.borrow().is_empty(), "{at:?}");
            assert_eq!(make(&p, &keys, &disk), Ok(State::Closed), "{at:?}");
        }
        assert_eq!(keys.items.borrow().len(), 1, "{at:?}");
        open(&p, &keys, &disk).unwrap();
    }
}

/// Fails its `n`th delete and every one after, as a kill during the clean-up would.
struct DiesDeleting<'a>(&'a FakeKeys, Cell<usize>);

impl Keys for DiesDeleting<'_> {
    fn get(&self, id: &str) -> Result<Option<Vec<u8>>, String> {
        self.0.get(id)
    }
    fn set(&self, id: &str, key: &[u8]) -> Result<(), String> {
        self.0.set(id, key)
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        match self.1.get() {
            0 => Err("killed".into()),
            n => {
                self.1.set(n - 1);
                self.0.delete(id)
            }
        }
    }
}

#[test]
fn a_clean_up_killed_partway_is_finished_by_the_next() {
    for at in EVERY {
        for deletes in 0..2 {
            let (_d, keys, disk, p) = stand_ins();
            settle(&p, &keys, &disk).unwrap();
            steps(&p, &keys, &disk, &killed_at(at)).unwrap_err();
            let _ = settle(&p, &DiesDeleting(&keys, Cell::new(deletes)), &disk);
            let state = settle(&p, &keys, &disk).unwrap();
            let made = at == Step::Named;
            let want = if made { State::Closed } else { State::None };
            assert_eq!(state, want, "{at:?}, {deletes}");
            let left = keys.items.borrow().len();
            assert_eq!(left, usize::from(made), "{at:?}, {deletes}");
        }
    }
}

#[test]
fn a_failed_step_clears_what_it_left_at_once() {
    let (_d, keys, disk, p) = stand_ins();
    for at in EVERY.into_iter().filter(|s| *s != Step::Named) {
        let made = make_until(&p, &keys, &disk, &killed_at(at));
        assert_eq!(made, Err("killed".into()));
        assert!(keys.items.borrow().is_empty(), "{at:?}");
        assert!(!p.making().exists(), "{at:?}");
    }
}

#[test]
fn a_key_the_keychain_gives_back_wrong_is_never_used() {
    let (_d, keys, disk, p) = stand_ins();
    keys.garbled.set(true);
    assert_eq!(
        make(&p, &keys, &disk),
        Err("the Keychain didn't give the key back as saved".into())
    );
    assert!(!p.making().exists() && !p.bundle.exists());
}

#[test]
fn a_key_is_only_said_to_open_an_image_when_a_wrong_one_is_refused() {
    let no = |said: &str| Err(said.to_string());
    let wrong = "hdiutil: imageinfo failed - Authentication error";
    let right_only = |k: &[u8]| if k == b"right" { Ok(()) } else { no(wrong) };
    assert_eq!(accepts(&right_only, b"right"), Ok(true));
    assert_eq!(accepts(&right_only, b"other"), Ok(false));
    assert_eq!(
        accepts(&|_| Ok(()), b"right"),
        Err("macOS took a wrong key too".into())
    );
    // Neither answer can be told from a failure to answer.
    assert_eq!(
        accepts(&|_| no("timed out"), b"right"),
        Err("timed out".into())
    );
    let then_fails = |k: &[u8]| {
        if k == b"right" {
            Ok(())
        } else {
            no("timed out")
        }
    };
    assert_eq!(accepts(&then_fails, b"right"), Err("timed out".into()));
}

#[test]
fn an_image_whose_key_is_gone_is_kept_and_not_opened() {
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    keys.delete(&p.id().unwrap()).unwrap();
    assert_eq!(settle(&p, &keys, &disk), Ok(State::KeyMissing));
    assert_eq!(
        open(&p, &keys, &disk),
        Err("the image's key isn't in the Keychain".into())
    );
    // Making one again neither replaces it nor makes a new key for it.
    assert_eq!(make(&p, &keys, &disk), Ok(State::KeyMissing));
    assert!(p.bundle.is_dir());
    assert!(keys.items.borrow().is_empty());
}

#[test]
fn a_making_key_beside_an_image_with_no_other_is_kept() {
    let (_d, keys, disk, p) = stand_ins();
    settle(&p, &keys, &disk).unwrap();
    steps(&p, &keys, &disk, &killed_at(Step::Named)).unwrap_err();
    keys.delete(&p.id().unwrap()).unwrap();
    assert_eq!(settle(&p, &keys, &disk), Ok(State::KeyMissing));
    assert!(keys.items.borrow().contains_key(&p.making_id().unwrap()));
}

#[test]
fn a_key_whose_image_cant_be_found_is_neither_deleted_nor_replaced() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let key = keys.items.borrow()[&p.id().unwrap()].clone();
    let away = d.path().join("away");
    std::fs::rename(&p.bundle, &away).unwrap();
    assert_eq!(make(&p, &keys, &disk), Ok(State::ImageMissing));
    assert_eq!(
        open(&p, &keys, &disk),
        Err("the image can't be found".into())
    );
    assert_eq!(keys.items.borrow().get(&p.id().unwrap()), Some(&key));
    assert!(!p.bundle.exists());
    std::fs::rename(&away, &p.bundle).unwrap();
    open(&p, &keys, &disk).unwrap();
}

#[test]
fn a_folder_that_cant_be_read_isnt_taken_for_an_image_that_is_gone() {
    use std::os::unix::fs::PermissionsExt;
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let folder = p.bundle.parent().unwrap();
    let mode = |m| std::fs::set_permissions(folder, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o000);
    let state = settled(&p, &keys, &disk);
    mode(0o700);
    assert!(state.unwrap_err().contains("couldn't look for"));
    assert_eq!(keys.items.borrow().len(), 1);
}

#[test]
fn an_image_that_is_already_there_is_left_as_it_is() {
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let key = keys.items.borrow()[&p.id().unwrap()].clone();
    assert_eq!(make(&p, &keys, &disk), Ok(State::Closed));
    assert_eq!(keys.items.borrow()[&p.id().unwrap()], key);
}

#[test]
fn one_at_a_time_makes_opens_or_closes_an_image() {
    let (_d, keys, disk, p) = stand_ins();
    let second = |s: Step| {
        if s == Step::Created {
            assert_eq!(settle(&p, &keys, &disk), Err(IN_USE.into()));
            assert_eq!(make(&p, &keys, &disk), Err(IN_USE.into()));
            assert_eq!(open(&p, &keys, &disk), Err(IN_USE.into()));
            let closing = close(&p, &disk, true);
            assert_eq!(closing, Err(Closing::InUse));
        }
        Ok(())
    };
    assert_eq!(make_until(&p, &keys, &disk, &second), Ok(State::Closed));
}

#[test]
fn letting_go_of_an_image_counts_for_a_childs_copy_too() {
    let (_d, _keys, _disk, p) = stand_ins();
    let held = p.hold().unwrap();
    // What a child forked by another thread has until it runs its own program.
    let copy = held.0.try_clone().unwrap();
    drop(held);
    assert!(p.hold().is_ok());
    drop(copy);
}

#[test]
fn each_project_and_account_has_an_image_of_its_own_and_so_do_direct_messages() {
    let d = tempfile::tempdir().unwrap();
    let of = |project, issuer, account| Place::project(d.path(), project, issuer, account).unwrap();
    let all = [
        of("p-1", "https://a", "acct-1"),
        of("p-2", "https://a", "acct-1"),
        of("p-1", "https://a", "acct-2"),
        // The same id at another sign-in service is someone else.
        of("p-1", "https://b", "acct-1"),
        of("p-1", "https://ba", "cct-1"),
        Place::direct(d.path(), "https://a", "acct-1").unwrap(),
        Place::direct(d.path(), "https://b", "acct-1").unwrap(),
    ];
    for (i, a) in all.iter().enumerate() {
        assert!(a.bundle.starts_with(d.path().join("private")));
        for b in &all[i + 1..] {
            assert!(
                a.whose != b.whose && a.bundle != b.bundle && a.at != b.at && a.mark() != b.mark()
            );
        }
    }
    for bad in ["", "..", "a/b", "a b"] {
        assert!(Place::project(d.path(), bad, "https://a", "acct-1").is_err());
    }
    assert!(Place::project(d.path(), "p-1", "https://a", "").is_err());
    assert!(Place::direct(d.path(), "", "acct-1").is_err());
}

#[test]
fn another_projects_image_is_closed_again_and_refused() {
    let (d, keys, disk, p) = stand_ins();
    let other = Place::project(d.path(), "p-2", "https://sign-in", "acct-1").unwrap();
    make(&p, &keys, &disk).unwrap();
    make(&other, &keys, &disk).unwrap();
    // The other project's image and key end up under this one's names.
    std::fs::rename(&p.bundle, d.path().join("away")).unwrap();
    std::fs::rename(&other.bundle, &p.bundle).unwrap();
    let key = keys.items.borrow()[&other.id().unwrap()].clone();
    keys.set(&p.id().unwrap(), &key).unwrap();
    let refused = Err("that image belongs to another project or account".into());
    assert_eq!(open(&p, &keys, &disk), refused);
    assert!(!disk.mounted(&p.at));
    assert!(std::fs::write(p.at.join("leak.txt"), "x").is_err());
    // One already open isn't taken for this project's either.
    unlock(&p.at);
    disk.attach(&p.bundle, &p.at, &key).unwrap();
    assert_eq!(open(&p, &keys, &disk), refused);
    assert!(!disk.mounted(&p.at));
}

#[test]
fn an_image_that_opened_after_it_was_given_up_on_is_closed_again() {
    let (_d, keys, disk, p) = stand_ins();
    disk.late.set(true);
    assert_eq!(make(&p, &keys, &disk), Err("timed out".into()));
    assert!(!disk.mounted(&p.at) && !p.making().exists());
    disk.late.set(false);
    make(&p, &keys, &disk).unwrap();
    disk.late.set(true);
    assert_eq!(open(&p, &keys, &disk), Err("timed out".into()));
    assert!(!disk.mounted(&p.at));
    assert!(std::fs::write(p.at.join("leak.txt"), "x").is_err());
}

#[test]
fn another_copy_of_yoke_on_this_mac_never_meets_these_keys() {
    let (d, keys, disk, p) = stand_ins();
    let other = tempfile::tempdir().unwrap();
    let theirs = place(other.path());
    assert_eq!(make(&p, &keys, &disk), Ok(State::Closed));
    let key = keys.items.borrow()[&p.id().unwrap()].clone();
    // The same project and account, in the same Keychain.
    assert_eq!(make(&theirs, &keys, &disk), Ok(State::Closed));
    assert_eq!(keys.items.borrow().len(), 2);
    assert_eq!(keys.items.borrow()[&p.id().unwrap()], key);
    open(&p, &keys, &disk).unwrap();
    close(&p, &disk, false).unwrap();
    // The data folder's id is kept, and moves with it.
    let moved = other.path().join("moved");
    std::fs::create_dir(&moved).unwrap();
    std::fs::rename(d.path().join("private"), moved.join("private")).unwrap();
    open(&place(&moved), &keys, &disk).unwrap();
}

#[test]
fn a_data_folders_id_isnt_made_anew_while_it_has_images() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    std::fs::remove_file(d.path().join("private/id")).unwrap();
    std::fs::remove_file(d.path().join("private/made")).unwrap();
    let gone = open(&p, &keys, &disk).unwrap_err();
    assert!(gone.contains("names the keys"), "{gone}");
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    make(&direct, &keys, &disk).unwrap_err();
    std::fs::write(d.path().join("private/id"), "").unwrap();
    let bad = open(&p, &keys, &disk).unwrap_err();
    assert!(bad.contains("can't be read as an id"), "{bad}");
    assert!(p.bundle.is_dir());
    assert_eq!(keys.items.borrow().len(), 1);
}

#[test]
fn with_the_id_and_the_only_image_gone_the_same_id_comes_back_and_no_image_is_made() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    open(&p, &keys, &disk).unwrap();
    append(&p.at).unwrap();
    close(&p, &disk, false).unwrap();
    let (id, away) = (d.path().join("private/id"), d.path().join("away"));
    let was = std::fs::read(&id).unwrap();
    std::fs::remove_file(&id).unwrap();
    std::fs::rename(&p.bundle, &away).unwrap();
    assert_eq!(make(&p, &keys, &disk), Ok(State::ImageMissing));
    assert!(!p.bundle.exists() && !p.making().exists());
    assert_eq!(std::fs::read(&id).unwrap(), was);
    assert_eq!(keys.items.borrow().len(), 1);
    // The account's other images can still be made.
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    assert_eq!(make(&direct, &keys, &disk), Ok(State::Closed));
    std::fs::rename(&away, &p.bundle).unwrap();
    open(&p, &keys, &disk).unwrap();
    let words = std::fs::read_to_string(p.at.join("thread.jsonl")).unwrap();
    assert_eq!(words, "private words\n");
}

#[test]
fn an_image_is_never_named_before_the_id_has_its_copy() {
    for at in EVERY {
        let (d, keys, disk, p) = stand_ins();
        settle(&p, &keys, &disk).unwrap();
        steps(&p, &keys, &disk, &killed_at(at)).unwrap_err();
        let copied = d.path().join("private/made").exists();
        assert_eq!(copied, matches!(at, Step::Noted | Step::Named), "{at:?}");
        assert_eq!(p.bundle.exists(), at == Step::Named, "{at:?}");
        // An id lost then stops nobody.
        std::fs::remove_file(d.path().join("private/id")).unwrap();
        assert_eq!(make(&p, &keys, &disk), Ok(State::Closed), "{at:?}");
        open(&p, &keys, &disk).unwrap();
    }
}

#[test]
fn an_id_and_a_copy_that_disagree_are_both_left_as_they_are() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let (id, copy) = (d.path().join("private/id"), d.path().join("private/made"));
    let first = std::fs::read(&id).unwrap();
    // Another data folder's, from a backup say.
    let other = "0123456789abcdef0123456789abcdef";
    std::fs::write(&id, other).unwrap();
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    let why = make(&direct, &keys, &disk).unwrap_err();
    assert!(why.contains("names different keys"), "{why}");
    let may = format!("The right id may still be in {}", copy.display());
    assert!(why.contains(&may), "{why}");
    assert!(!direct.bundle.exists());
    assert_eq!(std::fs::read_to_string(&id).unwrap(), other);
    assert_eq!(std::fs::read(&copy).unwrap(), first);
    // The copy still leads to the first image's key.
    std::fs::remove_file(&id).unwrap();
    open(&p, &keys, &disk).unwrap();
}

#[test]
fn a_copy_that_cant_be_read_or_ends_in_a_line_break_is_never_written_over() {
    use std::os::unix::fs::PermissionsExt;
    let mode = |at: &Path, mode| {
        std::fs::set_permissions(at, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    for (after, readable) in [("", false), ("\n", true)] {
        let (d, keys, disk, p) = stand_ins();
        make(&p, &keys, &disk).unwrap();
        let (id, copy) = (d.path().join("private/id"), d.path().join("private/made"));
        let first = std::fs::read_to_string(&id).unwrap() + after;
        std::fs::write(&copy, &first).unwrap();
        std::fs::write(&id, "0123456789abcdef0123456789abcdef").unwrap();
        if !readable {
            mode(&copy, 0o000);
        }
        let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
        let why = make(&direct, &keys, &disk).unwrap_err();
        let may = format!("The right id may still be in {}", copy.display());
        assert!(why.contains(&may), "{why}");
        mode(&copy, 0o600);
        assert_eq!(std::fs::read_to_string(&copy).unwrap(), first);
        // It still leads to the first image's key.
        std::fs::remove_file(&id).unwrap();
        open(&p, &keys, &disk).unwrap();
    }
}

#[test]
fn a_making_refused_for_its_id_never_saves_a_key() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let was = keys.items.borrow().clone();
    let other = "0123456789abcdef0123456789abcdef";
    std::fs::write(d.path().join("private/id"), other).unwrap();
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    settle(&direct, &keys, &disk).unwrap();
    // Without the clean-up that follows, as if killed before it.
    steps(&direct, &keys, &disk, &|_| Ok(())).unwrap_err();
    assert_eq!(*keys.items.borrow(), was);
    assert!(!direct.making().exists());
}

#[test]
fn a_copy_of_another_id_that_comes_while_an_image_is_made_is_left_as_it_is() {
    let (d, keys, disk, p) = stand_ins();
    let copy = d.path().join("private/made");
    let other = "0123456789abcdef0123456789abcdef";
    let comes = |s: Step| {
        if s == Step::KeyKept {
            std::fs::write(&copy, other).unwrap();
        }
        Ok(())
    };
    let why = make_until(&p, &keys, &disk, &comes).unwrap_err();
    assert!(why.contains("names different keys"), "{why}");
    assert_eq!(std::fs::read_to_string(&copy).unwrap(), other);
    assert!(!p.bundle.exists());
}

#[test]
fn a_damaged_copy_is_never_taken_for_an_id_nor_written_over() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let (id, copy) = (d.path().join("private/id"), d.path().join("private/made"));
    let good = std::fs::read(&id).unwrap();
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    // The last still holds the right id, after the byte-order mark an editor added.
    let marked = [b"\xef\xbb\xbf", &good[..]].concat();
    for damaged in [b"cut sh".to_vec(), vec![0xff; 32], marked] {
        std::fs::write(&copy, &damaged).unwrap();
        std::fs::remove_file(&id).unwrap();
        let why = open(&p, &keys, &disk).unwrap_err();
        assert!(why.contains("can't be read as an id"), "{why}");
        assert!(!id.exists());
        for held in [b"0123456789abcdef0123456789abcdef", &good[..]] {
            std::fs::write(&id, held).unwrap();
            let why = make(&direct, &keys, &disk).unwrap_err();
            let may = format!("The right id may still be in {}", copy.display());
            assert!(why.contains(&may), "{why}");
            assert_eq!(std::fs::read(&copy).unwrap(), damaged);
        }
    }
    std::fs::write(&copy, &good).unwrap();
    assert_eq!(make(&direct, &keys, &disk), Ok(State::Closed));
}

#[test]
fn an_unfinished_image_is_kept_while_the_id_is_not_the_one_its_copy_holds() {
    for at in [Step::KeyKept, Step::Noted] {
        let (d, keys, disk, p) = stand_ins();
        // Another image, so the id has its copy before this one's making reaches it.
        let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
        make(&direct, &keys, &disk).unwrap();
        settle(&p, &keys, &disk).unwrap();
        steps(&p, &keys, &disk, &killed_at(at)).unwrap_err();
        let id = d.path().join("private/id");
        let (first, saved) = (std::fs::read(&id).unwrap(), keys.items.borrow().clone());
        std::fs::write(&id, "0123456789abcdef0123456789abcdef").unwrap();
        let why = settle(&p, &keys, &disk).unwrap_err();
        assert!(why.contains("names different keys"), "{at:?}: {why}");
        assert!(p.making().exists(), "{at:?}");
        assert_eq!(*keys.items.borrow(), saved, "{at:?}");
        // With the right id back, what was left is cleared and the image can be made.
        std::fs::write(&id, &first).unwrap();
        assert_eq!(make(&p, &keys, &disk), Ok(State::Closed), "{at:?}");
        assert_eq!(keys.items.borrow().len(), 2, "{at:?}");
        open(&p, &keys, &disk).unwrap();
    }
}

#[test]
fn an_id_lost_while_an_image_is_made_doesnt_part_it_from_its_key() {
    for at in EVERY {
        let (d, keys, disk, p) = stand_ins();
        let lost = |s: Step| {
            if s == at {
                std::fs::remove_file(d.path().join("private/id")).unwrap();
            }
            Ok(())
        };
        let _ = make_until(&p, &keys, &disk, &lost);
        make(&p, &keys, &disk).unwrap();
        open(&p, &keys, &disk).unwrap_or_else(|e| panic!("{at:?}: {e}"));
    }
}

#[test]
fn a_link_in_place_of_the_ids_copy_is_replaced_not_written_through() {
    let (d, keys, disk, p) = stand_ins();
    settle(&p, &keys, &disk).unwrap();
    let theirs = d.path().join("theirs.txt");
    // The right id, with a line break that writing through the link would drop.
    let held = std::fs::read_to_string(d.path().join("private/id")).unwrap() + "\n";
    std::fs::write(&theirs, &held).unwrap();
    let copy = d.path().join("private/made");
    std::os::unix::fs::symlink(&theirs, &copy).unwrap();
    make(&p, &keys, &disk).unwrap();
    assert_eq!(std::fs::read_to_string(&theirs).unwrap(), held);
    assert!(copy.symlink_metadata().unwrap().is_file());
}

#[test]
fn a_look_or_a_close_before_any_image_doesnt_stop_one_being_made() {
    let (_d, keys, disk, p) = stand_ins();
    close(&p, &disk, true).unwrap();
    assert_eq!(make(&p, &keys, &disk), Ok(State::Closed));
}

#[test]
fn an_open_image_can_be_closed_with_the_data_folders_id_gone() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    open(&p, &keys, &disk).unwrap();
    std::fs::remove_file(d.path().join("private/id")).unwrap();
    close(&place(d.path()), &disk, false).unwrap();
    assert!(!disk.mounted(&p.at));
}

#[test]
fn an_open_image_whose_mark_cant_be_read_just_now_stays_open() {
    use std::os::unix::fs::PermissionsExt;
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    open(&p, &keys, &disk).unwrap();
    let mark = p.at.join(MARK);
    let mode = |m| std::fs::set_permissions(&mark, std::fs::Permissions::from_mode(m)).unwrap();
    mode(0o000);
    let unread = open(&p, &keys, &disk).unwrap_err();
    assert!(
        unread.contains("couldn't read the image's mark"),
        "{unread}"
    );
    assert!(disk.mounted(&p.at));
    mode(0o600);
    open(&p, &keys, &disk).unwrap();
    // Nor does one that isn't there say whose the image is.
    std::fs::remove_file(&mark).unwrap();
    open(&p, &keys, &disk).unwrap_err();
    assert!(disk.mounted(&p.at));
    // One that was read and isn't text is another's.
    std::fs::write(&mark, [0xff, 0xfe]).unwrap();
    open(&p, &keys, &disk).unwrap_err();
    assert!(!disk.mounted(&p.at));
}

#[test]
fn an_image_from_a_newer_yoke_is_left_alone() {
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    open(&p, &keys, &disk).unwrap();
    let newer = p.mark().replace("yoke-image 1", "yoke-image 2");
    std::fs::write(p.at.join(MARK), &newer).unwrap();
    close(&p, &disk, false).unwrap();
    assert_eq!(
        open(&p, &keys, &disk),
        Err("that image was made by a newer Yoke".into())
    );
    assert!(!disk.mounted(&p.at) && p.bundle.is_dir());
    // One already open is its own, and may be in use: it stays open.
    unlock(&p.at);
    let key = keys.items.borrow()[&p.id().unwrap()].clone();
    disk.attach(&p.bundle, &p.at, &key).unwrap();
    assert_eq!(
        open(&p, &keys, &disk),
        Err("that image was made by a newer Yoke".into())
    );
    assert!(disk.mounted(&p.at));
}

#[test]
fn an_image_in_use_closes_only_when_forced() {
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    open(&p, &keys, &disk).unwrap();
    disk.busy.set(true);
    assert_eq!(close(&p, &disk, false), Err(Closing::Busy));
    assert!(disk.mounted(&p.at));
    assert_eq!(close(&p, &disk, true), Ok(()));
    assert!(!disk.mounted(&p.at));
}

#[test]
fn an_image_left_unlocked_and_busy_for_a_moment_still_opens_and_is_still_found_made() {
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let left_unlocked = || {
        disk.attached.borrow_mut().insert(p.bundle.clone());
        disk.held.set(5);
    };
    left_unlocked();
    assert_eq!(make(&p, &keys, &disk), Ok(State::Closed));
    assert!(disk.attached.borrow().is_empty());
    left_unlocked();
    assert_eq!(open(&p, &keys, &disk), Ok(()));
    close(&p, &disk, false).unwrap();
    // For longer than macOS was seen to hold one, 10 seconds.
    disk.attached.borrow_mut().insert(p.bundle.clone());
    disk.held.set(40);
    assert_eq!(open(&p, &keys, &disk), Ok(()));
    assert_eq!(disk.held.get(), 0);
    close(&p, &disk, false).unwrap();
    // One that stays busy is a program's.
    disk.attached.borrow_mut().insert(p.bundle.clone());
    disk.busy.set(true);
    let said = "a program is using the image outside its folder";
    assert_eq!(open(&p, &keys, &disk), Err(said.into()));
    assert!(disk.attached.borrow().contains(&p.bundle));
}

#[test]
fn nothing_can_be_written_where_a_closed_image_opens() {
    let (_d, keys, disk, p) = stand_ins();
    let refused = || {
        let wrote = std::fs::write(p.at.join("leak.txt"), "readable");
        assert_eq!(
            wrote.unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied
        );
    };
    make(&p, &keys, &disk).unwrap();
    refused();
    unlock(&p.at);
    close(&p, &disk, false).unwrap();
    refused();
    // The Mac died between unlocking the folder and opening the image: the next look locks it,
    // with the key there or gone.
    unlock(&p.at);
    settle(&p, &keys, &disk).unwrap();
    refused();
    unlock(&p.at);
    keys.delete(&p.id().unwrap()).unwrap();
    settle(&p, &keys, &disk).unwrap();
    refused();
    unlock(&p.at);
    std::fs::write(p.private.join("id"), "").unwrap();
    settle(&p, &keys, &disk).unwrap_err();
    refused();
}

#[test]
fn a_line_written_as_an_image_closes_never_lands_outside_it() {
    for force in [false, true] {
        let (_d, keys, disk, p) = stand_ins();
        make(&p, &keys, &disk).unwrap();
        open(&p, &keys, &disk).unwrap();
        append(&p.at).unwrap();
        disk.reopens.set(true);
        assert_eq!(close(&p, &disk, force), Ok(()));
        assert_eq!(disk.wrote.get(), Some(false), "forced: {force}");
        assert!(!p.at.join("thread.jsonl").exists());
    }
    // Nor while one is made, or one that isn't this project's is closed again.
    let (_d, keys, disk, p) = stand_ins();
    disk.reopens.set(true);
    make(&p, &keys, &disk).unwrap();
    assert_eq!(disk.wrote.take(), Some(false));
    disk.late.set(true);
    open(&p, &keys, &disk).unwrap_err();
    assert_eq!(disk.wrote.get(), Some(false));
}

#[test]
fn closing_goes_by_what_happened_not_by_what_hdiutil_says() {
    let opened = || {
        let (d, keys, disk, p) = stand_ins();
        make(&p, &keys, &disk).unwrap();
        open(&p, &keys, &disk).unwrap();
        (d, keys, disk, p)
    };
    // Given up on, but closed: it is locked, and said to be closed.
    let (_d, keys, disk, p) = opened();
    disk.closing.set(FakeClosing::LateButClosed);
    assert_eq!(close(&p, &disk, true), Ok(()));
    assert!(append(&p.at).is_err());
    assert_eq!(settle(&p, &keys, &disk), Ok(State::Closed));
    // Out of its folder but still unlocked, so it could be opened without its key: it is ejected.
    let (_d, _keys, disk, p) = opened();
    disk.closing.set(FakeClosing::LeftUnlocked);
    assert_eq!(close(&p, &disk, true), Ok(()));
    assert!(disk.attached.borrow().is_empty());
    // And isn't said to be closed while it can't be, however often it is asked for.
    let (_d, _keys, disk, p) = opened();
    disk.closing.set(FakeClosing::LeftUnlocked);
    disk.stays.set(true);
    for _ in 0..2 {
        let closed = close(&p, &disk, true);
        assert_eq!(closed, Err(Closing::Failed("couldn't eject".into())));
        assert!(append(&p.at).is_err());
    }
    disk.stays.set(false);
    assert_eq!(close(&p, &disk, true), Ok(()));
    // Nor is it by the next look, at launch say, which ejects it once it can.
    let (_d, keys, disk, p) = opened();
    disk.closing.set(FakeClosing::LeftUnlocked);
    disk.stays.set(true);
    close(&p, &disk, true).unwrap_err();
    let looked = settle(&p, &keys, &disk).unwrap_err();
    assert!(looked.contains("couldn't make sure"), "{looked}");
    disk.stays.set(false);
    assert_eq!(settle(&p, &keys, &disk), Ok(State::Closed));
    assert!(disk.attached.borrow().is_empty());
    // One a program is using somewhere else is ejected only when forced.
    disk.attached.borrow_mut().insert(p.bundle.clone());
    disk.busy.set(true);
    let looked = settle(&p, &keys, &disk).unwrap_err();
    assert!(looked.contains("a program is using"), "{looked}");
    assert_eq!(close(&p, &disk, false), Err(Closing::Busy));
    assert!(disk.attached.borrow().contains(&p.bundle));
    assert_eq!(close(&p, &disk, true), Ok(()));
    // Still open: that is an error, whatever it said.
    let (_d, _keys, disk, p) = opened();
    disk.closing.set(FakeClosing::SaysSo);
    let closed = close(&p, &disk, true);
    assert!(matches!(closed, Err(Closing::Failed(_))), "{closed:?}");
    disk.closing.set(FakeClosing::Stuck);
    assert_eq!(
        close(&p, &disk, true),
        Err(Closing::Failed("timed out".into()))
    );
    // It closes later all the same: nothing can be written there then either.
    disk.closing.set(FakeClosing::Honest);
    disk.detach(&p.at, true).unwrap();
    assert!(append(&p.at).is_err());
}

#[test]
fn a_forced_close_told_the_volume_is_busy_goes_on_until_it_is_closed() {
    for closing in [FakeClosing::Honest, FakeClosing::BusyButOut] {
        let (_d, keys, disk, p) = stand_ins();
        make(&p, &keys, &disk).unwrap();
        open(&p, &keys, &disk).unwrap();
        disk.closing.set(closing);
        disk.held.set(2);
        // One not forced doesn't wait.
        assert_eq!(close(&p, &disk, false), Err(Closing::Busy));
        assert_eq!(disk.held.get(), 1);
        assert_eq!(close(&p, &disk, true), Ok(()));
        assert!(!disk.mounted(&p.at) && disk.attached.borrow().is_empty());
        assert!(append(&p.at).is_err());
    }
}

/// macOS kept a disk busy for 15 tries on a CI Mac, with the volume out of its folder already.
#[test]
fn a_forced_close_outlasts_macos_being_busy_and_says_which_part_stayed_busy() {
    let opened = || {
        let (d, keys, disk, p) = stand_ins();
        make(&p, &keys, &disk).unwrap();
        open(&p, &keys, &disk).unwrap();
        (d, disk, p)
    };
    let (_d, disk, p) = opened();
    disk.held.set(15);
    assert_eq!(close(&p, &disk, true), Ok(()));
    assert!(!disk.mounted(&p.at) && disk.attached.borrow().is_empty());

    let failed = |disk: &FakeDisk, p: &Place| match close(p, disk, true) {
        Err(Closing::Failed(why)) => why,
        other => panic!("{other:?}"),
    };
    // Never let go of: it ends, still in its folder.
    let (_d, disk, p) = opened();
    disk.held.set(u32::MAX);
    let why = failed(&disk, &p);
    assert!(why.contains("still busy after"), "{why}");
    assert!(
        why.ends_with("when taking the volume out of its folder"),
        "{why}"
    );
    // Or out of it, and the next close finishes the job.
    let (_d, disk, p) = opened();
    disk.closing.set(FakeClosing::LeftUnlocked);
    let _ = disk.detach(&p.at, true);
    disk.held.set(u32::MAX);
    let why = failed(&disk, &p);
    assert!(why.ends_with("when ejecting its disk"), "{why}");
    disk.held.set(0);
    assert_eq!(close(&p, &disk, true), Ok(()));
    assert!(disk.attached.borrow().is_empty());
}

#[test]
fn an_image_that_opens_after_its_opening_was_given_up_on_still_covers_a_locked_folder() {
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    disk.late.set(true);
    disk.closing.set(FakeClosing::Stuck);
    let why = open(&p, &keys, &disk).unwrap_err();
    assert!(why.contains("couldn't be closed"), "{why}");
    disk.closing.set(FakeClosing::Honest);
    disk.detach(&p.at, true).unwrap();
    assert!(append(&p.at).is_err());
}

#[test]
fn nothing_can_be_written_where_an_image_opens_before_during_or_after() {
    let (_d, keys, disk, p) = stand_ins();
    disk.early.set(true);
    disk.reopens.set(true);
    // Making opens it twice; the last write tried is the one as it closes.
    let opening = Cell::new(0);
    let each = |s: Step| {
        if matches!(s, Step::Opened | Step::Reopened) {
            assert_eq!(disk.wrote.take(), Some(false), "{s:?}");
            opening.set(opening.get() + 1);
        }
        Ok(())
    };
    assert_eq!(make_until(&p, &keys, &disk, &each), Ok(State::Closed));
    assert_eq!(opening.get(), 2);
    for _ in 0..2 {
        assert!(append(&p.at).is_err());
        open(&p, &keys, &disk).unwrap();
        assert_eq!(disk.wrote.take(), Some(false));
        append(&p.at).unwrap();
        close(&p, &disk, false).unwrap();
        assert_eq!(disk.wrote.take(), Some(false));
        assert!(append(&p.at).is_err());
    }
}

#[test]
fn a_file_left_where_an_image_opens_is_never_hidden_under_it() {
    let (_d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    unlock(&p.at);
    append(&p.at).unwrap();
    std::fs::write(p.at.join(".DS_Store"), "Finder's").unwrap();
    let why = open(&p, &keys, &disk).unwrap_err();
    assert!(why.contains("thread.jsonl"), "{why}");
    assert!(!disk.mounted(&p.at) && disk.attached.borrow().is_empty());
    // It may be the only copy: it is left there, and nothing opens over it until it is moved.
    let words = std::fs::read_to_string(p.at.join("thread.jsonl")).unwrap();
    assert_eq!(words, "private words\n");
    unlock(&p.at);
    std::fs::remove_file(p.at.join("thread.jsonl")).unwrap();
    open(&p, &keys, &disk).unwrap();
}

#[test]
#[cfg(target_os = "macos")]
fn an_unlocked_image_is_found_in_what_hdiutil_lists() {
    let d = tempfile::tempdir().unwrap();
    let (ours, other) = (
        d.path().join("a.sparsebundle"),
        d.path().join("b.sparsebundle"),
    );
    std::fs::create_dir(&ours).unwrap();
    // As `hdiutil info -plist` writes it, with the real path of a folder reached through a link.
    let real = ours.canonicalize().unwrap();
    let list = |images: &str| {
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict>\
             <key>framework</key><string>1</string><key>images</key><array>{images}</array>\
             </dict></plist>"
        )
    };
    let image = |path: &Path, dev: &str| {
        format!(
            "<dict><key>image-path</key><string>{}</string><key>image-encrypted</key><true/>\
             <key>system-entities</key><array><dict><key>dev-entry</key><string>{dev}</string>\
             </dict><dict><key>dev-entry</key><string>{dev}s1</string></dict></array></dict>",
            path.display()
        )
    };
    let both = list(&(image(&other, "/dev/disk7") + &image(&real, "/dev/disk9")));
    let found = |text: &str, of: &Path| device_of(text, of);
    assert_eq!(found(&both, &ours), Ok(Some("/dev/disk9".into())));
    assert_eq!(found(&both, &other), Ok(Some("/dev/disk7".into())));
    assert_eq!(found(&both, &d.path().join("c.sparsebundle")), Ok(None));
    assert_eq!(found(&list(""), &ours), Ok(None));
    // Not being able to tell isn't "no".
    assert!(found("", &ours).is_err());
    assert!(found("<plist version=\"1.0\"><dict/></plist>", &ours).is_err());
}

#[test]
fn an_open_image_that_hdiutil_leaves_out_for_a_moment_still_counts_as_attached() {
    let dev = || Ok(Some("/dev/disk9".to_string()));
    let cant = || Err("couldn't list".to_string());
    // What each look answers, then what they say together, and how many looks that took.
    let said = |looks: Vec<Result<Option<String>, String>>| {
        let taken = std::cell::Cell::new(0);
        let look = || {
            taken.set(taken.get() + 1);
            looks[taken.get() - 1].clone()
        };
        (seen_attached(look, Duration::ZERO), taken.get())
    };
    assert_eq!(said(vec![dev()]), (dev(), 1));
    assert_eq!(said(vec![Ok(None), dev()]), (dev(), 2));
    assert_eq!(said(vec![Ok(None), Ok(None), dev()]), (dev(), 3));
    assert_eq!(said(vec![Ok(None), Ok(None), Ok(None)]), (Ok(None), 3));
    // Not being able to tell isn't "no".
    assert_eq!(said(vec![Ok(None), cant()]), (cant(), 2));
}

#[test]
fn a_copied_data_folder_never_replaces_the_first_ones_key() {
    let (d, keys, disk, p) = stand_ins();
    settle(&p, &keys, &disk).unwrap();
    // Copied with its id, so both name the same key.
    let copy = tempfile::tempdir().unwrap();
    std::fs::create_dir(copy.path().join("private")).unwrap();
    let id = Path::new("private/id");
    std::fs::copy(d.path().join(id), copy.path().join(id)).unwrap();
    let theirs = place(copy.path());
    let meanwhile = |s: Step| {
        if s == Step::Checked {
            assert_eq!(make(&p, &keys, &disk), Ok(State::Closed));
        }
        Ok(())
    };
    let refused = make_until(&theirs, &keys, &disk, &meanwhile).unwrap_err();
    assert!(refused.contains("already has a key"), "{refused}");
    assert!(!theirs.bundle.exists() && !theirs.making().exists());
    open(&p, &keys, &disk).unwrap();
}

#[test]
#[cfg(target_os = "macos")]
fn a_link_to_another_volume_isnt_an_open_image() {
    let (_d, keys, disk, p) = stand_ins();
    settle(&p, &keys, &disk).unwrap();
    // `/dev` is a volume of its own.
    std::os::unix::fs::symlink("/dev", &p.at).unwrap();
    assert!(!Hdiutil.mounted(&p.at));
}

#[test]
fn a_link_where_an_image_opens_is_refused() {
    let (d, keys, disk, p) = stand_ins();
    make(&p, &keys, &disk).unwrap();
    let elsewhere = d.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    std::fs::remove_dir(&p.at).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &p.at).unwrap();
    assert!(open(&p, &keys, &disk)
        .unwrap_err()
        .contains("isn't a folder"));
    assert!(std::fs::write(elsewhere.join("mine.txt"), "x").is_ok());
}

mod moving;
mod shared;
mod tracker;

mod power_loss;
mod second;

#[test]
#[cfg(target_os = "macos")]
fn the_real_hdiutil_tests_run_on_ci_alone_and_only_when_asked() {
    let with = |set: &'static [(&str, &str)]| {
        super::power_loss::real_allowed(|k| {
            (set.iter())
                .find(|(n, _)| *n == k)
                .map(|(_, v)| v.to_string())
        })
    };
    assert!(with(&[
        ("GITHUB_ACTIONS", "true"),
        ("YOKE_REAL_HDIUTIL", "1")
    ]));
    assert!(!with(&[("YOKE_REAL_HDIUTIL", "1")]));
    assert!(!with(&[("GITHUB_ACTIONS", "true")]));
    assert!(!with(&[]));
}

/// The real `hdiutil`, on throwaway images in a temp folder. Its key goes in on standard input, so
/// nothing asks for a password; the Keychain is still the stand-in. These mount volumes, so they run
/// only in ci.yml's macOS job ([`real_allowed`](super::power_loss::real_allowed)).
#[cfg(target_os = "macos")]
mod real {
    use super::*;

    /// Refuses to go on anywhere else, so `--ignored` alone mounts nothing.
    fn asked() {
        assert!(
            crate::private_image::power_loss::real_allowed(|k| std::env::var(k).ok()),
            "mounts disk images: runs only in ci.yml's macOS job"
        );
    }

    /// Closes the image whatever the test did, so no test leaves a volume open on the Mac.
    struct Opened<'a>(&'a Place);
    impl Drop for Opened<'_> {
        fn drop(&mut self) {
            if Hdiutil.mounted(&self.0.at) {
                let _ = Hdiutil.detach(&self.0.at, true);
            }
        }
    }

    /// Copies the image's files as they are on the disk at this moment, open or not: what a Mac that
    /// lost power now would start from, but for what the disk itself hadn't written yet.
    fn as_cut_off(bundle: &Path, to: &Path) {
        let done = std::process::Command::new("/bin/cp")
            .arg("-R")
            .args([bundle, to])
            .status();
        assert!(done.unwrap().success());
    }

    #[test]
    #[ignore = "mounts throwaway disk images: runs only in ci.yml's macOS job"]
    fn hdiutil_opens_an_image_cut_off_at_any_step_of_copying_files_in() {
        use super::move_in::Step;
        use crate::private_image::second::{copy_twice, Which};
        asked();
        let d = tempfile::tempdir().unwrap();
        let (keys, p) = (FakeKeys::default(), place(d.path()));
        let _guard = Opened(&p);
        let sources = moving::originals(d.path());
        let words = moving::contents(d.path());
        let cuts = RefCell::new(Vec::new());
        let second = p.second();
        let _second = Opened(&second);
        let of = |which| match which {
            Which::First => &p,
            Which::Second => &second,
        };
        let copied = copy_twice(&p, &keys, &Hdiutil, "p-1", &sources, &|which, step| {
            let to = d.path().join(format!("{which:?}-{step:?}.sparsebundle"));
            as_cut_off(&of(which).bundle, &to);
            cuts.borrow_mut().push((which, step, to));
            Ok(())
        });
        drop(copied.unwrap());
        assert!(!Hdiutil.mounted(&second.at));
        close(&p, &Hdiutil, false).unwrap();
        assert!(!contains(&d.path().join("private"), b"private words"));
        assert_eq!(moving::contents(d.path()), words, "the originals changed");
        assert_eq!(cuts.borrow().len(), 10);
        for (which, step, bundle) in cuts.into_inner() {
            let key = keys.items.borrow()[&of(which).id().unwrap()].clone();
            let cut = Place {
                at: bundle.with_extension("open"),
                bundle,
                ..place(d.path())
            };
            let _guard = Opened(&cut);
            std::fs::create_dir(&cut.at).unwrap();
            (Hdiutil.attach(&cut.bundle, &cut.at, &key))
                .unwrap_or_else(|e| panic!("cut off at {which:?} {step:?}: {e}"));
            // Once the copy is said to be flushed, every file is there whole.
            if !matches!(step, Step::Opened | Step::Cleared) {
                let kept = cut.at.join("incoming/p-1");
                assert_eq!(
                    moving::read(&kept),
                    moving::as_copied(&words),
                    "{which:?} {step:?}"
                );
            }
            unmount(&cut, &Hdiutil, &cut.bundle, true).unwrap();
        }
    }

    fn contains(dir: &Path, needle: &[u8]) -> bool {
        walk(dir)
            .iter()
            .any(|f| std::fs::read(f).is_ok_and(|b| b.windows(needle.len()).any(|w| w == needle)))
    }

    fn walk(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let p = e.path();
            match p.is_dir() {
                true => out.extend(walk(&p)),
                false => out.push(p),
            }
        }
        out
    }

    #[test]
    #[ignore = "mounts throwaway disk images: runs only in ci.yml's macOS job"]
    fn hdiutil_keeps_a_linked_tracker_readable_only_while_open() {
        asked();
        let d = tempfile::tempdir().unwrap();
        let (keys, p) = (FakeKeys::default(), place(d.path()));
        let _guard = Opened(&p);
        let probe = |phase: &str| {
            let output = std::process::Command::new("python3")
                .arg("-I")
                .arg(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../scripts/private-image-tracker-probe.py"
                ))
                .arg("--output")
                .arg(d.path().join("tracker-probe"))
                .arg("--image-root")
                .arg(&p.at)
                .args(["--bd", "bd", "--phase", phase])
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            println!("{phase}: {}", String::from_utf8_lossy(&output.stdout));
        };
        make(&p, &keys, &Hdiutil).unwrap();
        open(&p, &keys, &Hdiutil).unwrap();
        probe("prepare");
        close(&p, &Hdiutil, false).unwrap();
        probe("closed");
        open(&p, &keys, &Hdiutil).unwrap();
        probe("reopened");
        close(&p, &Hdiutil, false).unwrap();
    }

    #[test]
    #[ignore = "mounts throwaway disk images: runs only in ci.yml's macOS job"]
    fn hdiutil_makes_opens_and_closes_an_image_that_hides_its_text_and_refuses_a_wrong_key() {
        asked();
        let d = tempfile::tempdir().unwrap();
        let (keys, p) = (FakeKeys::default(), place(d.path()));
        let _guard = Opened(&p);
        assert_eq!(make(&p, &keys, &Hdiutil), Ok(State::Closed));
        open(&p, &keys, &Hdiutil).unwrap();
        assert!(Hdiutil.mounted(&p.at));
        let marker = b"zebra-marker-7731";
        std::fs::write(p.at.join("thread.jsonl"), marker).unwrap();
        close(&p, &Hdiutil, false).unwrap();
        assert!(!Hdiutil.mounted(&p.at));
        assert!(!contains(&d.path().join("private"), marker));
        assert_eq!(
            std::fs::write(p.at.join("leak.txt"), "x")
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );
        std::fs::set_permissions(&p.at, std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .unwrap();
        assert!(Hdiutil.attach(&p.bundle, &p.at, b"not-the-key").is_err());
        assert!(!Hdiutil.mounted(&p.at));
        open(&p, &keys, &Hdiutil).unwrap();
        assert_eq!(std::fs::read(p.at.join("thread.jsonl")).unwrap(), marker);
        assert!(Hdiutil::attached(&p.bundle).unwrap().is_some());
        // Which key opens it is told while it is open, and leaves it open.
        let key = keys.items.borrow()[&p.id().unwrap()].clone();
        assert_eq!(Hdiutil.unlocks(&p.bundle, &key), Ok(true));
        assert_eq!(Hdiutil.unlocks(&p.bundle, b"not-the-key"), Ok(false));
        assert_eq!(std::fs::read(p.at.join("thread.jsonl")).unwrap(), marker);
        // An open image also hides that what its key unlocks is gone from the disk.
        let (token, aside) = (p.bundle.join("token"), d.path().join("token"));
        std::fs::rename(&token, &aside).unwrap();
        assert_ne!(Hdiutil.unlocks(&p.bundle, &key), Ok(true));
        std::fs::rename(&aside, &token).unwrap();
        close(&p, &Hdiutil, true).unwrap();
        // Unlocked, but open in no folder: closing ejects it. Attached that way from the start, since
        // macOS can let go of an image by itself once its folder is unmounted.
        let unlock = ["attach", "-quiet", "-stdinpass", "-nomount"];
        Hdiutil::run(&unlock, &[&p.bundle], &[], Some(&key)).unwrap();
        assert!(!Hdiutil.mounted(&p.at));
        assert!(Hdiutil::attached(&p.bundle).unwrap().is_some());
        // macOS can be using a disk for a moment after it is attached, so busy is asked again.
        let mut closed = close(&p, &Hdiutil, false);
        for _ in 0..50 {
            if closed != Err(Closing::Busy) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
            closed = close(&p, &Hdiutil, false);
        }
        assert_eq!(closed, Ok(()));
        assert_eq!(Hdiutil::attached(&p.bundle), Ok(None));
    }

    #[test]
    #[ignore = "mounts throwaway disk images: runs only in ci.yml's macOS job"]
    fn hdiutil_cuts_off_a_writer_only_when_forced_and_cuts_at_most_its_last_line() {
        use std::io::Write;
        asked();
        let d = tempfile::tempdir().unwrap();
        let (keys, p) = (FakeKeys::default(), place(d.path()));
        let _guard = Opened(&p);
        make(&p, &keys, &Hdiutil).unwrap();
        open(&p, &keys, &Hdiutil).unwrap();
        let log = p.at.join("thread.jsonl");
        let mut file = std::fs::File::create(&log).unwrap();
        // one-shot: writes until the image is cut off under it, or 20 s
        let writer = std::thread::spawn(move || {
            let start = std::time::Instant::now();
            let mut n = 0u64;
            while start.elapsed() < std::time::Duration::from_secs(20) {
                if writeln!(file, "{{\"n\":{n}}}")
                    .and_then(|()| file.flush())
                    .is_err()
                {
                    return (n, true);
                }
                n += 1;
            }
            (n, false)
        });
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert_eq!(close(&p, &Hdiutil, false), Err(Closing::Busy));
        assert!(Hdiutil.mounted(&p.at));
        assert_eq!(close(&p, &Hdiutil, true), Ok(()));
        let (written, cut_off) = writer.join().unwrap();
        assert!(cut_off, "the writer never got an error");
        std::fs::set_permissions(&p.at, std::os::unix::fs::PermissionsExt::from_mode(0o700))
            .unwrap();
        open(&p, &keys, &Hdiutil).unwrap();
        let text = std::fs::read_to_string(&log).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert!(lines.len() > 100, "only {} lines", lines.len());
        // Every line kept is whole and in order, apart from the last, which a forced close can cut
        // short as a kill would: readers of these files already skip a last line that doesn't parse.
        let (last, whole) = lines.split_last().unwrap();
        for (i, l) in whole.iter().enumerate() {
            assert_eq!(*l, format!("{{\"n\":{i}}}"));
        }
        assert!(
            format!("{{\"n\":{}}}", whole.len()).starts_with(last),
            "{last}"
        );
        // The torn line, if any, is the write that failed, which `written` doesn't count.
        assert!(whole.len() as u64 <= written);
        close(&p, &Hdiutil, false).unwrap();
    }

    #[test]
    #[ignore = "mounts throwaway disk images: runs only in ci.yml's macOS job"]
    fn hdiutil_opens_over_a_locked_folder_and_leaves_a_writer_nothing_to_write_to_outside() {
        asked();
        let d = tempfile::tempdir().unwrap();
        let (keys, p) = (FakeKeys::default(), place(d.path()));
        let _guard = Opened(&p);
        make(&p, &keys, &Hdiutil).unwrap();
        for _ in 0..3 {
            let at = p.at.clone();
            let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop = std::sync::Arc::clone(&done);
            // one-shot: writes until the image has been closed under it, or 20 s
            let writer = std::thread::spawn(move || {
                let start = std::time::Instant::now();
                let mut wrote = 0;
                while !stop.load(std::sync::atomic::Ordering::SeqCst)
                    && start.elapsed() < std::time::Duration::from_secs(20)
                {
                    wrote += usize::from(append(&at).is_ok());
                }
                wrote
            });
            // It has tried before the image opens: the folder it opens at is locked the whole time.
            std::thread::sleep(std::time::Duration::from_millis(100));
            open(&p, &keys, &Hdiutil).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(200));
            let closed = close(&p, &Hdiutil, true);
            std::thread::sleep(std::time::Duration::from_millis(100));
            done.store(true, std::sync::atomic::Ordering::SeqCst);
            assert!(writer.join().unwrap() > 0, "the writer never wrote");
            assert_eq!(closed, Ok(()));
            assert!(!Hdiutil.mounted(&p.at));
            assert!(!p.at.join("thread.jsonl").exists());
            assert!(!contains(&d.path().join("private"), b"private words"));
        }
    }
}
