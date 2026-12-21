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
/// to the mount folder while open and back when closed.
#[derive(Default)]
struct FakeDisk {
    open: RefCell<HashMap<PathBuf, PathBuf>>,
    /// Set: a program holds a file open in every open image.
    busy: Cell<bool>,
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
        std::fs::remove_dir(at).unwrap();
        std::fs::rename(bundle.join("data"), at).unwrap();
        self.open.borrow_mut().insert(at.into(), bundle.into());
        Ok(())
    }
    fn detach(&self, at: &Path, force: bool) -> Result<(), Closing> {
        if self.busy.get() && !force {
            return Err(Closing::Busy);
        }
        let bundle = self.open.borrow_mut().remove(at).expect("open");
        std::fs::rename(at, bundle.join("data")).unwrap();
        std::fs::create_dir(at).unwrap();
        Ok(())
    }
    fn mounted(&self, at: &Path) -> bool {
        self.open.borrow().contains_key(at)
    }
}

fn place(dir: &Path) -> Place {
    Place::new(dir, "p-1", "acct-1")
}

#[test]
fn an_image_is_made_closed_and_opens_with_its_key_to_what_was_put_in_it() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    assert_eq!(make(&p, "p-1", "acct-1", &keys, &disk), Ok(State::Closed));
    assert!(d.path().join("private/p-1/acct-1.sparsebundle").is_dir());
    assert!(keys.items.borrow().contains_key("p-1/acct-1"));
    open(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    std::fs::write(p.at.join("thread.jsonl"), "hello\n").unwrap();
    close(&p, &disk, false).unwrap();
    assert!(!p.at.join("thread.jsonl").exists());
    open(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    assert_eq!(
        std::fs::read_to_string(p.at.join("thread.jsonl")).unwrap(),
        "hello\n"
    );
}

#[test]
fn a_making_stopped_after_any_step_leaves_nothing_and_can_be_made_again() {
    for at in [Step::KeySaved, Step::Created, Step::Marked, Step::Checked] {
        let d = tempfile::tempdir().unwrap();
        let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
        let stop = |s: Step| match s == at {
            true => Err("killed".to_string()),
            false => Ok(()),
        };
        // What a kill leaves: the steps so far, with no clean-up after them.
        let _ = settle(&p, &keys, &disk);
        assert_eq!(
            steps(&p, "p-1", "acct-1", &keys, &disk, &stop),
            Err("killed".into()),
            "{at:?}"
        );
        assert_eq!(settle(&p, &keys, &disk), Ok(State::None), "{at:?}");
        assert!(keys.items.borrow().is_empty(), "{at:?}");
        assert!(
            !d.path()
                .join("private/p-1/acct-1.making.sparsebundle")
                .exists(),
            "{at:?}"
        );
        assert!(
            !d.path().join("private/p-1/acct-1.sparsebundle").exists(),
            "{at:?}"
        );
        assert!(!disk.mounted(&p.at), "{at:?}");
        assert_eq!(
            make(&p, "p-1", "acct-1", &keys, &disk),
            Ok(State::Closed),
            "{at:?}"
        );
    }
}

#[test]
fn a_failed_step_clears_what_it_left_at_once() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    let stop = |s: Step| match s {
        Step::Marked => Err("the disk is full".to_string()),
        _ => Ok(()),
    };
    assert_eq!(
        make_until(&p, "p-1", "acct-1", &keys, &disk, &stop),
        Err("the disk is full".into())
    );
    assert!(keys.items.borrow().is_empty());
    assert!(!d
        .path()
        .join("private/p-1/acct-1.making.sparsebundle")
        .exists());
}

#[test]
fn a_key_the_keychain_gives_back_wrong_is_never_used() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    keys.garbled.set(true);
    assert_eq!(
        make(&p, "p-1", "acct-1", &keys, &disk),
        Err("the Keychain didn't give the key back as saved".into())
    );
    assert!(!d
        .path()
        .join("private/p-1/acct-1.making.sparsebundle")
        .exists());
    assert!(!d.path().join("private/p-1/acct-1.sparsebundle").exists());
}

#[test]
fn an_image_whose_key_is_gone_is_kept_and_not_opened() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    make(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    keys.delete("p-1/acct-1").unwrap();
    assert_eq!(settle(&p, &keys, &disk), Ok(State::KeyMissing));
    assert_eq!(
        open(&p, "p-1", "acct-1", &keys, &disk),
        Err("the image's key isn't in the Keychain".into())
    );
    // Making one again neither replaces it nor makes a new key for it.
    assert_eq!(
        make(&p, "p-1", "acct-1", &keys, &disk),
        Ok(State::KeyMissing)
    );
    assert!(d.path().join("private/p-1/acct-1.sparsebundle").is_dir());
    assert!(keys.items.borrow().is_empty());
}

#[test]
fn an_image_that_is_already_there_is_left_as_it_is() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    make(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    let key = keys.items.borrow()["p-1/acct-1"].clone();
    assert_eq!(make(&p, "p-1", "acct-1", &keys, &disk), Ok(State::Closed));
    assert_eq!(keys.items.borrow()["p-1/acct-1"], key);
}

#[test]
fn another_projects_image_is_closed_again_and_refused() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    make(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    assert_eq!(
        open(&p, "p-2", "acct-1", &keys, &disk),
        Err("that image isn't this project's".into())
    );
    assert!(!disk.mounted(&p.at));
}

#[test]
fn an_image_in_use_closes_only_when_forced() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    make(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    open(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    disk.busy.set(true);
    assert_eq!(close(&p, &disk, false), Err(Closing::Busy));
    assert!(disk.mounted(&p.at));
    assert_eq!(close(&p, &disk, true), Ok(()));
    assert!(!disk.mounted(&p.at));
}

#[test]
fn nothing_can_be_written_where_a_closed_image_opens() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk, p) = (FakeKeys::default(), FakeDisk::default(), place(d.path()));
    make(&p, "p-1", "acct-1", &keys, &disk).unwrap();
    let wrote = std::fs::write(p.at.join("leak.txt"), "readable");
    assert_eq!(
        wrote.unwrap_err().kind(),
        std::io::ErrorKind::PermissionDenied
    );
}

/// The real `hdiutil`, on throwaway images in a temp folder. Its key goes in on standard input, so
/// nothing asks for a password; the Keychain is still the stand-in. These mount volumes, so they run
/// only by hand on a Mac, never on CI:
/// `YOKE_REAL_HDIUTIL=1 ../scripts/cargo-slot.sh test --features dev-tools,update-e2e --lib -- private_image::tests::real --ignored`
#[cfg(target_os = "macos")]
mod real {
    use super::*;

    const ASK: &str =
        "mounts throwaway disk images: run by hand with YOKE_REAL_HDIUTIL=1 and --ignored";

    /// Refuses to go on unless asked for by name, so `--include-ignored` alone mounts nothing.
    fn asked() {
        assert_eq!(
            std::env::var("YOKE_REAL_HDIUTIL").as_deref(),
            Ok("1"),
            "{ASK}"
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
    #[ignore = "mounts throwaway disk images: run by hand with YOKE_REAL_HDIUTIL=1 and --ignored"]
    fn hdiutil_makes_opens_and_closes_an_image_that_hides_its_text_and_refuses_a_wrong_key() {
        asked();
        let d = tempfile::tempdir().unwrap();
        let (keys, p) = (FakeKeys::default(), place(d.path()));
        let _guard = Opened(&p);
        assert_eq!(
            make(&p, "p-1", "acct-1", &keys, &Hdiutil),
            Ok(State::Closed)
        );
        open(&p, "p-1", "acct-1", &keys, &Hdiutil).unwrap();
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
        open(&p, "p-1", "acct-1", &keys, &Hdiutil).unwrap();
        assert_eq!(std::fs::read(p.at.join("thread.jsonl")).unwrap(), marker);
        close(&p, &Hdiutil, false).unwrap();
    }

    #[test]
    #[ignore = "mounts throwaway disk images: run by hand with YOKE_REAL_HDIUTIL=1 and --ignored"]
    fn hdiutil_cuts_off_a_writer_only_when_forced_and_cuts_at_most_its_last_line() {
        use std::io::Write;
        asked();
        let d = tempfile::tempdir().unwrap();
        let (keys, p) = (FakeKeys::default(), place(d.path()));
        let _guard = Opened(&p);
        make(&p, "p-1", "acct-1", &keys, &Hdiutil).unwrap();
        open(&p, "p-1", "acct-1", &keys, &Hdiutil).unwrap();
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
        open(&p, "p-1", "acct-1", &keys, &Hdiutil).unwrap();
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
}
