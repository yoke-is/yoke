use super::moving::{as_copied, contents, no_originals, read, small_originals as originals};
use super::*;
use crate::private_image::move_in::{copy_in, Source, Step};
use crate::private_image::second::{copy_twice, drop_second, Twice, Which};
use std::collections::BTreeMap;
use std::time::{Duration, SystemTime};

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

/// Seconds since 1970, some day in 2026.
const THEN: u64 = 1_790_000_000;

fn days_on(days: u64) -> SystemTime {
    SystemTime::UNIX_EPOCH + Duration::from_secs(THEN + days * 86_400)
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
    assert_eq!((both.first.files, both.second.files), (24, 24));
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

/// Both copies made, the first one's files in use and the originals' days counted from [`THEN`].
fn moved(d: &Path, keys: &FakeKeys, disk: &FakeDisk, p: &Place) {
    let both = twice(p, keys, disk, &originals(d)).unwrap();
    both.keep_from(days_on(0)).unwrap();
    drop(both);
    std::fs::rename(p.at.join("incoming/p-1"), p.at.join("files")).unwrap();
}

#[test]
fn the_second_copy_is_kept_30_days_from_when_the_originals_go_then_deleted_with_its_key() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    let (second, first_key) = (p.second(), p.id().unwrap());
    let early = days_on(30) - Duration::from_secs(1);
    // A clock set back isn't 30 days either.
    for now in [days_on(0), early, SystemTime::UNIX_EPOCH] {
        assert_eq!(drop_second(&p, &keys, &disk, now), Ok(false));
        assert_eq!(held(&second, &keys, &disk).len(), 24);
    }
    assert_eq!(drop_second(&p, &keys, &disk, days_on(30)), Ok(true));
    assert!(!second.bundle.exists());
    let left: Vec<String> = keys.items.borrow().keys().cloned().collect();
    assert_eq!(left, [first_key]);
    assert_eq!(read(&p.at.join("files")).len(), 24);
    assert_eq!(drop_second(&p, &keys, &disk, days_on(31)), Ok(false));
}

#[test]
fn a_second_copy_whose_originals_were_never_said_to_go_is_never_deleted() {
    let (d, keys, disk, p) = stand_ins();
    drop(twice(&p, &keys, &disk, &originals(d.path())).unwrap());
    std::fs::rename(p.at.join("incoming/p-1"), p.at.join("files")).unwrap();
    assert_eq!(drop_second(&p, &keys, &disk, days_on(9999)), Ok(false));
    assert_eq!(held(&p.second(), &keys, &disk).len(), 24);
}

#[test]
fn the_second_copy_stays_while_the_first_cant_be_seen_whole() {
    type Lose<'a> = &'a dyn Fn(&Place, &FakeKeys, &FakeDisk);
    let losses: [(&str, Lose); 5] = [
        ("closed", &|p, _, disk| close(p, disk, false).unwrap()),
        ("no key", &|p, keys, _| {
            keys.delete(&p.id().unwrap()).unwrap()
        }),
        ("no files in use", &|p, _, _| {
            std::fs::remove_dir_all(p.at.join("files")).unwrap()
        }),
        ("no mark", &|p, _, _| {
            std::fs::remove_file(p.at.join(MARK)).unwrap()
        }),
        ("gone", &|p, _, disk| {
            close(p, disk, false).unwrap();
            std::fs::remove_dir_all(&p.bundle).unwrap()
        }),
    ];
    for (what, lose) in losses {
        let (d, keys, disk, p) = stand_ins();
        moved(d.path(), &keys, &disk, &p);
        lose(&p, &keys, &disk);
        let done = drop_second(&p, &keys, &disk, days_on(40));
        assert_eq!(done, Ok(false), "{what}");
        assert_eq!(held(&p.second(), &keys, &disk).len(), 24, "{what}");
    }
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
    assert_eq!(held(&p.second(), &keys, &disk).len(), 24);
}

/// Direct messages' image with p-1 and p-2 in both copies, and the days of each since its originals
/// went. Neither is in use yet.
fn moved_direct(d: &Path, keys: &FakeKeys, disk: &FakeDisk) -> Place {
    let direct = Place::direct(d, "https://sign-in", "acct-1").unwrap();
    let mut sources = originals(d);
    for (project, day) in [("p-1", 0), ("p-2", 20)] {
        let both = copy_twice(&direct, keys, disk, project, &sources, &|_, _| Ok(())).unwrap();
        both.keep_from(days_on(day)).unwrap();
        for s in &mut sources {
            s.to = Path::new("of-p-2").join(&s.to);
        }
    }
    direct
}

fn use_files(p: &Place, project: &str) {
    let files = p.at.join("files");
    std::fs::create_dir_all(&files).unwrap();
    for e in std::fs::read_dir(p.at.join("incoming").join(project)).unwrap() {
        let e = e.unwrap();
        std::fs::rename(e.path(), files.join(e.file_name())).unwrap();
    }
    std::fs::remove_dir(p.at.join("incoming").join(project)).unwrap();
}

#[test]
fn keeping_one_projects_copy_leaves_the_others_kept() {
    let (d, keys, disk, _) = stand_ins();
    let direct = moved_direct(d.path(), &keys, &disk);
    assert_eq!(
        twice(&direct, &keys, &disk, &[]).unwrap_err(),
        "the second copy is being kept, and can't be made again"
    );
}

#[test]
fn one_image_of_several_projects_is_kept_until_the_last_ones_days_are_over() {
    let (d, keys, disk, _) = stand_ins();
    let direct = moved_direct(d.path(), &keys, &disk);
    use_files(&direct, "p-1");
    use_files(&direct, "p-2");
    assert_eq!(drop_second(&direct, &keys, &disk, days_on(49)), Ok(false));
    assert_eq!(held(&direct.second(), &keys, &disk).len(), 24);
    assert_eq!(drop_second(&direct, &keys, &disk, days_on(50)), Ok(true));
}

#[test]
fn one_image_of_several_projects_is_kept_until_the_files_of_each_are_in_use() {
    let (d, keys, disk, _) = stand_ins();
    let direct = moved_direct(d.path(), &keys, &disk);
    let dropped = || drop_second(&direct, &keys, &disk, days_on(99));
    use_files(&direct, "p-1");
    // The other's only copy in this image is one the next copy would clear.
    assert_eq!(dropped(), Ok(false));
    // Or it is gone, as from an image made again with only p-1 in it.
    let (waits, aside) = (direct.at.join("incoming/p-2"), d.path().join("aside"));
    std::fs::rename(&waits, &aside).unwrap();
    assert_eq!(dropped(), Ok(false));
    assert_eq!(held(&direct.second(), &keys, &disk).len(), 24);
    std::fs::rename(&aside, &waits).unwrap();
    // Taking them into use stopped partway: some are there, and the rest still wait.
    use_files(&direct, "p-2");
    std::fs::create_dir_all(waits.join("of-p-2")).unwrap();
    assert_eq!(dropped(), Ok(false));
    std::fs::remove_dir_all(&waits).unwrap();
    // What a person deleted since doesn't keep it.
    std::fs::remove_dir_all(direct.at.join("files/of-p-2/app/library")).unwrap();
    assert_eq!(dropped(), Ok(true));
}

#[test]
fn a_project_with_no_files_keeps_the_second_copy_only_until_it_is_in_use() {
    let (d, keys, disk, _) = stand_ins();
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    let sources = no_originals(d.path());
    assert!(!sources.is_empty());
    let both = copy_twice(&direct, &keys, &disk, "p-1", &sources, &|_, _| Ok(())).unwrap();
    both.keep_from(days_on(0)).unwrap();
    drop(both);
    assert_eq!(drop_second(&direct, &keys, &disk, days_on(30)), Ok(false));
    use_files(&direct, "p-1");
    assert_eq!(drop_second(&direct, &keys, &disk, days_on(30)), Ok(true));
}

#[test]
fn a_shared_file_with_nothing_of_the_projects_isnt_waited_for() {
    let (d, keys, disk, _) = stand_ins();
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    no_originals(d.path());
    std::fs::write(
        d.path().join("mac/data/jobs.jsonl"),
        "{\"project\":\"p-2\"}\n",
    )
    .unwrap();
    let sources = no_originals(d.path());
    let both = copy_twice(&direct, &keys, &disk, "p-1", &sources, &|_, _| Ok(())).unwrap();
    assert_eq!(both.first.files, 0);
    both.keep_from(days_on(0)).unwrap();
    drop(both);
    use_files(&direct, "p-1");
    assert_eq!(drop_second(&direct, &keys, &disk, days_on(30)), Ok(true));
}

#[test]
fn days_that_start_just_before_a_copy_holds_the_image_stop_it() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let before = {
        let both = twice(&p, &keys, &disk, &sources).unwrap();
        both.keep_from(days_on(0)).unwrap();
        held(&p.second(), &keys, &disk)
    };
    let note = p.second().bundle.with_extension("kept");
    let days = std::fs::read(&note).unwrap();
    std::fs::remove_file(&note).unwrap();
    let done = copy_twice(&p, &keys, &disk, "p-1", &sources, &|w, s| {
        assert_eq!((w, s), (Which::First, Step::Opened));
        std::fs::write(&note, &days).unwrap();
        Ok(())
    });
    assert_eq!(
        done.unwrap_err(),
        "the second copy is being kept, and can't be made again"
    );
    assert_eq!(held(&p.second(), &keys, &disk), before);
}

#[test]
fn a_note_of_the_days_that_cant_be_read_deletes_nothing_and_copies_over_nothing() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    let note = p.second().bundle.with_extension("kept");
    std::fs::write(&note, "{\"p-1\":17").unwrap();
    let want = format!("couldn't read {}: ", note.display());
    let dropped = drop_second(&p, &keys, &disk, days_on(40)).unwrap_err();
    let copied = twice(&p, &keys, &disk, &originals(d.path())).unwrap_err();
    assert!(dropped.starts_with(&want), "{dropped}");
    assert!(copied.starts_with(&want), "{copied}");
    assert_eq!(held(&p.second(), &keys, &disk).len(), 24);
}

#[test]
fn a_deletion_stopped_partway_is_finished_by_the_next() {
    type Left<'a> = &'a dyn Fn(&Place, &FakeKeys);
    let stops: [Left; 3] = [
        &|second, _| std::fs::remove_dir_all(second.bundle.join("data")).unwrap(),
        &|second, _| std::fs::remove_dir_all(&second.bundle).unwrap(),
        &|second, keys| {
            std::fs::remove_dir_all(&second.bundle).unwrap();
            keys.delete(&second.id().unwrap()).unwrap()
        },
    ];
    for stop in stops {
        let (d, keys, disk, p) = stand_ins();
        moved(d.path(), &keys, &disk, &p);
        stop(&p.second(), &keys);
        assert_eq!(drop_second(&p, &keys, &disk, days_on(30)), Ok(true));
        assert!(!p.second().bundle.exists());
        assert_eq!(keys.items.borrow().len(), 1);
    }
}

#[test]
fn a_second_copy_in_use_isnt_deleted() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    open(&p.second(), &keys, &disk).unwrap();
    disk.busy.set(true);
    let why = drop_second(&p, &keys, &disk, days_on(30)).unwrap_err();
    assert_eq!(why, "the second copy couldn't be closed: Busy");
    disk.busy.set(false);
    close(&p.second(), &disk, false).unwrap();
    assert_eq!(held(&p.second(), &keys, &disk).len(), 24);
}

/// 40 tries are 12 seconds of macOS holding the disk by itself.
#[test]
fn a_second_copy_macos_holds_is_waited_for_and_then_goes_only_if_the_first_ones_key_is_good() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    let dropped = || {
        open(&p.second(), &keys, &disk).unwrap();
        disk.held.set(40);
        let done = drop_second(&p, &keys, &disk, days_on(30));
        assert_eq!(disk.held.get(), 0, "waited first: {done:?}");
        done
    };
    let id = p.id().unwrap();
    let good = keys.get(&id).unwrap().unwrap();
    keys.set(&id, b"other bytes").unwrap();
    let why = dropped().unwrap_err();
    assert!(why.ends_with("the second copy stays"), "{why}");
    assert_eq!(held(&p.second(), &keys, &disk).len(), 24);
    keys.set(&id, &good).unwrap();
    assert_eq!(dropped(), Ok(true));
    assert!(!p.second().bundle.exists());
}

/// The first image was opened with a key that has since gone bad in the Keychain: it stays readable
/// until it closes, and then never opens again.
#[test]
fn the_second_copy_stays_when_the_saved_key_no_longer_opens_the_first() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    let id = p.id().unwrap();
    let good = keys.get(&id).unwrap().unwrap();
    keys.set(&id, b"other bytes").unwrap();
    let why = drop_second(&p, &keys, &disk, days_on(40)).unwrap_err();
    assert_eq!(
        why,
        "the key in the Keychain doesn't open the first image: the second copy stays"
    );
    // Closing the first to find out would have locked away what was written in it since the move.
    assert!(disk.mounted(&p.at));
    assert_eq!(read(&p.at.join("files")).len(), 24);
    assert_eq!(held(&p.second(), &keys, &disk).len(), 24);
    keys.set(&id, &good).unwrap();
    assert_eq!(drop_second(&p, &keys, &disk, days_on(40)), Ok(true));
    close(&p, &disk, false).unwrap();
    open(&p, &keys, &disk).unwrap();
}

#[test]
fn the_second_copy_stays_when_the_first_ones_key_cant_be_tried() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    disk.untried.set(true);
    let why = drop_second(&p, &keys, &disk, days_on(40)).unwrap_err();
    assert_eq!(why, "couldn't try the first image's key: timed out");
    assert_eq!(held(&p.second(), &keys, &disk).len(), 24);
}

/// The first image is in use throughout: the proof neither needs it closed nor cuts anyone off.
#[test]
fn the_second_copy_goes_while_a_program_is_using_the_first() {
    let (d, keys, disk, p) = stand_ins();
    moved(d.path(), &keys, &disk, &p);
    disk.busy.set(true);
    assert_eq!(drop_second(&p, &keys, &disk, days_on(30)), Ok(true));
    assert!(disk.mounted(&p.at));
    assert_eq!(read(&p.at.join("files")).len(), 24);
}

/// One project's days are over while the copies of another, in the same image, are still vouched
/// for: its originals may be about to go.
#[test]
fn the_second_copy_stays_while_another_projects_copies_are_vouched_for() {
    let (d, keys, disk, _) = stand_ins();
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    let mut sources = originals(d.path());
    let one = copy_twice(&direct, &keys, &disk, "p-1", &sources, &|_, _| Ok(())).unwrap();
    one.keep_from(days_on(0)).unwrap();
    drop(one);
    use_files(&direct, "p-1");
    for s in &mut sources {
        s.to = Path::new("of-p-2").join(&s.to);
    }
    let other = copy_twice(&direct, &keys, &disk, "p-2", &sources, &|_, _| Ok(())).unwrap();
    assert_eq!(
        drop_second(&direct, &keys, &disk, days_on(30)),
        Err("files are being copied into the image already".into())
    );
    assert!(direct.second().bundle.exists());
    other.keep_from(days_on(30)).unwrap();
    drop(other);
    assert_eq!(held(&direct.second(), &keys, &disk).len(), 24);
    use_files(&direct, "p-2");
    assert_eq!(drop_second(&direct, &keys, &disk, days_on(59)), Ok(false));
    assert_eq!(drop_second(&direct, &keys, &disk, days_on(60)), Ok(true));
}
