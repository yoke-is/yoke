use super::moving::{as_copied, contents, read, small_originals as originals};
use super::*;
use crate::private_image::move_in::{copy_in, Source, Step};
use crate::private_image::second::{copy_twice, Twice, Which};
use std::collections::BTreeMap;
use std::time::SystemTime;

const STEPS: [Step; 5] = [
    Step::Opened,
    Step::Cleared,
    Step::Copied,
    Step::Closed,
    Step::Reopened,
];

fn twice(p: &Place, keys: &FakeKeys, disk: &FakeDisk, sources: &[Source]) -> Result<Twice, String> {
    copy_twice(p, keys, disk, "p-1", sources, &|_, _| Ok(()))
}

/// What the image at `p` holds of project `p-1`, opened for it and closed again.
fn held(p: &Place, keys: &FakeKeys, disk: &FakeDisk) -> BTreeMap<PathBuf, Vec<u8>> {
    open(p, keys, disk).unwrap();
    let all = read(&p.at.join("incoming/p-1"));
    close(p, disk, false).unwrap();
    all
}

#[test]
fn both_copies_are_whole_each_in_an_image_and_with_a_key_of_its_own() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let before = contents(d.path());
    let both = twice(&p, &keys, &disk, &sources).unwrap();
    assert_eq!((both.first.files, both.second.files), (20, 20));
    assert_eq!(both.first.bytes, both.second.bytes);
    let second = p.second();
    assert!(disk.mounted(&p.at));
    assert!(!disk.mounted(&second.at));
    assert_eq!(held(&second, &keys, &disk), as_copied(&before));
    assert_eq!(read(&p.at.join("incoming/p-1")), as_copied(&before));
    assert_eq!(contents(d.path()), before);
    let of = |p: &Place| keys.items.borrow()[&p.id().unwrap()].clone();
    assert_ne!(of(&p), of(&second));
    // Neither image is taken for the other, or for direct messages' second one.
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    let bundles = [&p, &second, &direct, &direct.second()].map(|p| p.bundle.clone());
    let different: std::collections::HashSet<_> = bundles.iter().collect();
    assert_eq!(different.len(), 4);
}

#[test]
fn either_copy_opens_with_the_other_and_its_key_gone() {
    for gone in [Which::First, Which::Second] {
        let (d, keys, disk, p) = stand_ins();
        let sources = originals(d.path());
        let want = as_copied(&contents(d.path()));
        drop(twice(&p, &keys, &disk, &sources).unwrap());
        close(&p, &disk, false).unwrap();
        let (lost, left) = match gone {
            Which::First => (place(d.path()), p.second()),
            Which::Second => (p.second(), place(d.path())),
        };
        std::fs::remove_dir_all(&lost.bundle).unwrap();
        keys.delete(&lost.id().unwrap()).unwrap();
        assert_eq!(held(&left, &keys, &disk), want, "{gone:?}");
    }
}

#[test]
fn a_kill_at_any_step_of_either_copy_leaves_the_originals_and_starts_again() {
    for which in [Which::First, Which::Second] {
        for at in STEPS {
            let (d, keys, disk, p) = stand_ins();
            let sources = originals(d.path());
            let before = contents(d.path());
            let done = copy_twice(&p, &keys, &disk, "p-1", &sources, &|w, s| match (w, s)
                == (which, at)
            {
                true => Err("killed".into()),
                false => Ok(()),
            });
            assert!(done.unwrap_err().ends_with("killed"), "{which:?} {at:?}");
            assert_eq!(contents(d.path()), before, "{which:?} {at:?}");
            assert!(!disk.mounted(&p.second().at), "{which:?} {at:?}");
            // A real kill closes nothing.
            if which == Which::Second {
                open(&p.second(), &keys, &disk).unwrap();
            }
            drop(twice(&p, &keys, &disk, &sources).unwrap());
            assert_eq!(held(&p.second(), &keys, &disk), as_copied(&before));
        }
    }
}

#[test]
fn a_second_copy_that_came_out_wrong_or_whose_original_changed_fails_by_name() {
    type Change<'a> = &'a dyn Fn(&Path, &Place);
    let wrong = "in the image isn't the same as its original";
    let changes: [(Step, String, Change); 5] = [
        // As long as before, so only its bytes tell.
        (
            Step::Reopened,
            format!("app/channels/p-1.json {wrong}"),
            &|_, p| {
                let at = p.at.join("incoming/p-1/app/channels/p-1.json");
                let mut bytes = std::fs::read(&at).unwrap();
                bytes[0] ^= 1;
                std::fs::write(at, bytes).unwrap()
            },
        ),
        (
            Step::Reopened,
            format!("app/audit/p-1.jsonl {wrong}"),
            &|_, p| std::fs::remove_file(p.at.join("incoming/p-1/app/audit/p-1.jsonl")).unwrap(),
        ),
        (
            Step::Reopened,
            format!("app/threads/p-1.jsonl {wrong}"),
            &|mac, _| std::fs::write(mac.join("data/threads/p-1.jsonl"), "one more line").unwrap(),
        ),
        (
            Step::Reopened,
            format!("app/library/p-1/files/new.pdf {wrong}"),
            &|mac, _| std::fs::write(mac.join("data/library/p-1/files/new.pdf"), "new").unwrap(),
        ),
        // Before the second copy reads it, so that one is right and the first isn't any more.
        (
            Step::Cleared,
            "app/memory/p-1.json changed between the copies".into(),
            &|mac, _| std::fs::write(mac.join("data/memory/p-1.json"), "newer").unwrap(),
        ),
    ];
    for (when, why, change) in changes {
        let (d, keys, disk, p) = stand_ins();
        let sources = originals(d.path());
        let second = p.second();
        let done = copy_twice(&p, &keys, &disk, "p-1", &sources, &|w, s| {
            if (w, s) == (Which::Second, when) {
                change(&d.path().join("mac"), &second);
            }
            Ok(())
        });
        assert_eq!(done.unwrap_err(), format!("the second copy: {why}"));
        assert!(!disk.mounted(&second.at), "{why}");
    }
}

#[test]
fn a_second_image_a_program_is_using_isnt_vouched_for_and_is_closed() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let done = copy_twice(&p, &keys, &disk, "p-1", &sources, &|w, s| {
        disk.busy.set((w, s) == (Which::Second, Step::Copied));
        Ok(())
    });
    assert_eq!(
        done.unwrap_err(),
        "the second copy: a program is using the image"
    );
    assert!(!disk.mounted(&p.second().at));
}

#[test]
fn no_copy_starts_in_either_image_while_both_are_vouched_for() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let both = twice(&p, &keys, &disk, &sources).unwrap();
    for p in [place(d.path()), p.second()] {
        let why = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap_err();
        assert_eq!(why, "files are being copied into the image already");
    }
    drop(both);
    drop(twice(&p, &keys, &disk, &sources).unwrap());
}

/// Both copies made, the first one's files in use and the originals noted as going.
fn moved(d: &Path, keys: &FakeKeys, disk: &FakeDisk, p: &Place) {
    let both = twice(p, keys, disk, &originals(d)).unwrap();
    both.keep_from(SystemTime::now()).unwrap();
    drop(both);
    std::fs::rename(p.at.join("incoming/p-1"), p.at.join("files")).unwrap();
}

#[test]
fn a_kept_second_copy_is_never_copied_over() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    // The first is lost, key and all, and so are the originals: a new copy would find no files.
    close(&p, &disk, false).unwrap();
    std::fs::remove_dir_all(&p.bundle).unwrap();
    keys.delete(&p.id().unwrap()).unwrap();
    let why = twice(&p, &keys, &disk, &[]).unwrap_err();
    assert_eq!(
        why,
        "the second copy is being kept, and can't be made again"
    );
    assert_eq!(held(&p.second(), &keys, &disk).len(), 20);
}

#[test]
fn originals_noted_as_going_just_before_a_copy_holds_the_image_stop_it() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let before = {
        let both = twice(&p, &keys, &disk, &sources).unwrap();
        both.keep_from(SystemTime::now()).unwrap();
        held(&p.second(), &keys, &disk)
    };
    let note = p.second().bundle.with_extension("kept");
    let noted = std::fs::read(&note).unwrap();
    std::fs::remove_file(&note).unwrap();
    let done = copy_twice(&p, &keys, &disk, "p-1", &sources, &|w, s| {
        assert_eq!((w, s), (Which::First, Step::Opened));
        std::fs::write(&note, &noted).unwrap();
        Ok(())
    });
    assert_eq!(
        done.unwrap_err(),
        "the second copy is being kept, and can't be made again"
    );
    assert_eq!(held(&p.second(), &keys, &disk), before);
}

#[test]
fn a_note_of_what_went_that_cant_be_read_lets_nothing_be_copied_over() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    let note = p.second().bundle.with_extension("kept");
    std::fs::write(&note, "{\"p-1\":17").unwrap();
    let want = format!("couldn't read {}: ", note.display());
    let copied = twice(&p, &keys, &disk, &originals(d.path())).unwrap_err();
    assert!(copied.starts_with(&want), "{copied}");
    assert_eq!(held(&p.second(), &keys, &disk).len(), 20);
}
