use super::*;
use crate::private_image::power_loss::{check, run, FileKeys};

/// Runs in `d` until it says `end`, and gives what it said.
fn until(d: &Path, keys: &dyn Keys, disk: &FakeDisk, end: &str) -> String {
    let log = RefCell::new(String::new());
    let done = run(d, 0, keys, disk, &|line| {
        log.borrow_mut().push_str(&format!("{line}\n"));
        match line == end {
            true => Err("cut".into()),
            false => Ok(()),
        }
    });
    assert!(done.unwrap_err().ends_with("cut"), "{end}");
    log.into_inner()
}

fn round(d: &Path, n: u32) -> Place {
    Place::project(&d.join(format!("round-{n}")), "p-1", "power-loss", "acct-1").unwrap()
}

fn passed(images: u32, whole: u32) -> Result<String, String> {
    Ok(format!(
        "PASS: the originals are as they were, {images} images opened, {whole} copies are whole"
    ))
}

#[test]
fn a_run_cut_at_any_step_passes_and_the_next_goes_on_from_there() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk) = (FileKeys::new(d.path()).unwrap(), FakeDisk::default());
    let mut log = String::new();
    // The images opened, and the copies whole, in this round. Every one before it was cut too.
    let steps = [
        ("First Opened", 1, 0),
        ("First Cleared", 1, 0),
        ("First Copied", 1, 1),
        ("First Closed", 1, 1),
        ("First Reopened", 1, 1),
        ("Second Opened", 2, 1),
        ("Second Cleared", 2, 1),
        ("Second Copied", 2, 2),
        ("Second Closed", 2, 2),
        ("Second Reopened", 2, 2),
    ];
    let mut before = (0, 0);
    for (n, (step, images, whole)) in (1..).zip(steps) {
        log += &until(d.path(), &keys, &disk, &format!("round {n} {step}"));
        let found = check(d.path(), &log, &keys, &disk);
        assert_eq!(found, passed(before.0 + images, before.1 + whole), "{step}");
        assert!(!disk.mounted(&round(d.path(), n).at), "{step}");
        before = (images, whole);
    }
}

#[test]
fn a_run_goes_on_round_after_round_and_keeps_the_last_few() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk) = (FakeKeys::default(), FakeDisk::default());
    let log = until(d.path(), &keys, &disk, "round 6 Second Copied");
    assert_eq!(log.lines().count(), 1 + 5 * 10 + 8);
    let there: Vec<u32> = (1..=6)
        .filter(|n| d.path().join(format!("round-{n}")).exists())
        .collect();
    assert_eq!(there, [3, 4, 5, 6]);
    assert_eq!(check(d.path(), &log, &keys, &disk), passed(4, 4));
}

#[test]
fn a_check_goes_by_what_was_said_even_when_more_was_done() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk) = (FakeKeys::default(), FakeDisk::default());
    let log = until(d.path(), &keys, &disk, "round 3 First Copied");
    let end = log.find("round 2 First Closed").unwrap();
    // The last line was cut off, so it counts for nothing.
    let behind = format!("{}round 2 First Clo", &log[..end]);
    assert_eq!(check(d.path(), &behind, &keys, &disk), passed(3, 3));
}

#[test]
fn a_check_names_whatever_was_lost() {
    type Lose<'a> = &'a dyn Fn(&Path, &FakeKeys);
    let wrong = |p: &Path| std::fs::write(p, "other bytes").unwrap();
    let kept = "data/incoming/p-1";
    let losses: [(&str, Lose); 8] = [
        (
            "originals/app/threads/p-1.jsonl isn't as it was",
            &|d, _| wrong(&d.join("originals/app/threads/p-1.jsonl")),
        ),
        ("outbox/p-1/sent/7.md isn't as it was", &|d, _| {
            let at = round(d, 2).bundle.join(kept);
            wrong(&at.join("yoke/outbox/p-1/sent/7.md"))
        }),
        ("a.pdf isn't as it was", &|d, _| {
            let at = round(d, 1).second().bundle.join(kept);
            std::fs::remove_file(at.join("app/library/p-1/files/a.pdf")).unwrap()
        }),
        ("extra isn't as it was", &|d, _| {
            wrong(&round(d, 1).bundle.join(kept).join("extra"))
        }),
        ("round 2, First copy: the image can't be found", &|d, _| {
            std::fs::remove_dir_all(round(d, 2).bundle).unwrap()
        }),
        (
            "round 1, Second copy: the image's key isn't in the Keychain",
            &|d, keys| keys.delete(&round(d, 1).second().id().unwrap()).unwrap(),
        ),
        ("round 2, First copy: there is no image to open", &|d, _| {
            std::fs::remove_dir_all(d.join("round-2")).unwrap()
        }),
        ("round 3, First copy: ImageMissing", &|d, keys| {
            // One nothing was said of has to be whole or gone too.
            keys.set(&round(d, 3).id().unwrap(), b"a key").unwrap()
        }),
    ];
    for (why, lose) in losses {
        let d = tempfile::tempdir().unwrap();
        let (keys, disk) = (FakeKeys::default(), FakeDisk::default());
        let log = until(d.path(), &keys, &disk, "round 2 First Copied");
        assert_eq!(check(d.path(), &log, &keys, &disk), passed(3, 3));
        lose(d.path(), &keys);
        let found = check(d.path(), &log, &keys, &disk).unwrap_err();
        assert!(found.ends_with(why), "{found}, not {why}");
    }
}

#[test]
fn a_log_that_says_nothing_or_something_else_is_no_pass() {
    let d = tempfile::tempdir().unwrap();
    let (keys, disk) = (FakeKeys::default(), FakeDisk::default());
    until(d.path(), &keys, &disk, "round 1 First Copied");
    let none = "the log has no step in it, so there is nothing to check";
    for (log, why) in [
        ("", none),
        ("originals 0\n", none),
        ("originals 0\nround 1 First Opened", none),
        (
            "originals 0\nround 1 Third Opened\n",
            "the log has a line this doesn't know: \"round 1 Third Opened\"",
        ),
    ] {
        assert_eq!(check(d.path(), log, &keys, &disk), Err(why.into()));
    }
}

#[test]
fn a_key_in_a_file_is_there_for_the_next_run_until_its_deleted() {
    let d = tempfile::tempdir().unwrap();
    let (one, id) = (FileKeys::new(d.path()).unwrap(), "a/project/p-1/b");
    assert_eq!(one.get(id), Ok(None));
    one.set(id, b"key").unwrap();
    let next = FileKeys::new(d.path()).unwrap();
    assert_eq!(next.get(id), Ok(Some(b"key".to_vec())));
    next.delete(id).unwrap();
    next.delete(id).unwrap();
    assert_eq!(one.get(id), Ok(None));
}
