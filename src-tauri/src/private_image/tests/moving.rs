use super::*;
use crate::private_image::move_in::{
    copy_in, copy_until, direct_sources, project_sources, Roots, Source, Step,
};
use std::collections::BTreeMap;

/// Everything in `dir`, by its path there: a file's bytes.
pub(super) fn read(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(at: &Path, base: &Path, all: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for e in std::fs::read_dir(at).into_iter().flatten().flatten() {
            let p = e.path();
            match p.is_dir() {
                true => walk(&p, base, all),
                false => {
                    let name = p.strip_prefix(base).unwrap().into();
                    all.insert(name, std::fs::read(&p).unwrap());
                }
            }
        }
    }
    let mut all = BTreeMap::new();
    walk(dir, dir, &mut all);
    all
}

/// The files that belong to project `p-1` alone, and where each is in the image.
pub(super) const OWN: [(&str, &str); 25] = [
    ("data/threads/p-1.jsonl", "app/threads/p-1.jsonl"),
    (
        "data/threads/agent-audit/p-1.json",
        "app/threads/agent-audit/p-1.json",
    ),
    ("data/library/p-1/items.json", "app/library/p-1/items.json"),
    (
        "data/library/p-1/files/a.pdf",
        "app/library/p-1/files/a.pdf",
    ),
    ("data/memory/p-1.json", "app/memory/p-1.json"),
    (
        "data/memory/transcripts-p-1.json",
        "app/memory/transcripts-p-1.json",
    ),
    (
        "data/memory-accounts/acct-1/memory/p-1.json",
        "app/memory-accounts/acct-1/memory/p-1.json",
    ),
    (
        "data/memory-accounts/acct-1/memory/transcripts-p-1.json",
        "app/memory-accounts/acct-1/memory/transcripts-p-1.json",
    ),
    (
        "data/saved-memories/p-1/KEY.md",
        "app/saved-memories/p-1/KEY.md",
    ),
    (
        "data/saved-memories/p-1.json",
        "app/saved-memories/p-1.json",
    ),
    ("data/rooms/p-1.json", "app/rooms/p-1.json"),
    ("data/item-rooms/p-1.json", "app/item-rooms/p-1.json"),
    ("data/channels/p-1.json", "app/channels/p-1.json"),
    ("data/channels/p-1.jsonl", "app/channels/p-1.jsonl"),
    ("data/audit/p-1.jsonl", "app/audit/p-1.jsonl"),
    ("data/ideas/p-1.jsonl", "app/ideas/p-1.jsonl"),
    ("data/urgent/p-1.json", "app/urgent/p-1.json"),
    ("data/bd-mirror/p-1.json", "app/bd-mirror/p-1.json"),
    (
        "data/autonomy-policy/p-1.json",
        "app/autonomy-policy/p-1.json",
    ),
    (
        "data/autonomy-policy/p-1.jsonl",
        "app/autonomy-policy/p-1.jsonl",
    ),
    ("yoke/outbox/p-1/sent/a.md", "yoke/outbox/p-1/sent/a.md"),
    (
        "yoke/sessions/p-1/ann/inbox/a.json",
        "yoke/sessions/p-1/ann/inbox/a.json",
    ),
    ("yoke/waiting/p-1/ann/1-a.md", "yoke/waiting/p-1/ann/1-a.md"),
    (
        "yoke/yoked/projects/room-1.jsonl",
        "yoke/yoked/projects/room-1.jsonl",
    ),
    (
        "code/.yoke/canvas/b-1/c.excalidraw",
        "folder/.yoke/canvas/b-1/c.excalidraw",
    ),
];

/// Files that must not go with it: another project's, another account's, code, a person's own, and
/// the queue of reply checks that Yoke now deletes.
const OTHERS: [&str; 8] = [
    "data/threads/p-2.jsonl",
    "data/library/p-2/items.json",
    "data/memory-accounts/acct-2/memory/p-1.json",
    "data/dm/p-1/bo.jsonl",
    "data/dm/p-2/bo.jsonl",
    "yoke/outbox/p-2/a.md",
    "code/src/main.rs",
    "data/reply-review-pending/p-1/a.json",
];

fn roots(dir: &Path) -> [PathBuf; 4] {
    ["data", "yoke", "code", "temp"].map(|r| dir.join("mac").join(r))
}

fn with_roots<T>(dir: &Path, then: impl FnOnce(&Roots) -> T) -> T {
    let [app, yoke, folder, temp] = roots(dir);
    then(&Roots {
        app: &app,
        yoke: &yoke,
        folder: Some(&folder),
        temp: &temp,
    })
}

/// A Mac's files in `dir`, and the project's own among them.
pub(super) fn originals(dir: &Path) -> Vec<Source> {
    small_originals(dir);
    // Big enough to cross the image's bands, with a last line a kill cut short.
    let chat = "{\"text\":\"private words\"}\n".repeat(500_000) + "{\"text\":\"pri";
    std::fs::write(dir.join("mac/data/threads/p-1.jsonl"), chat).unwrap();
    listed(dir)
}

/// [`originals`] with a short chat, for where only which files are there matters.
pub(super) fn small_originals(dir: &Path) -> Vec<Source> {
    for path in OWN.iter().map(|(from, _)| *from).chain(OTHERS) {
        let at = dir.join("mac").join(path);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, format!("private words of {path}\n")).unwrap();
    }
    std::fs::create_dir_all(dir.join("mac/temp")).unwrap();
    listed(dir)
}

/// A Mac with Yoke's folders and none of the project's files, as they are listed.
pub(super) fn no_originals(dir: &Path) -> Vec<Source> {
    for root in roots(dir) {
        std::fs::create_dir_all(root).unwrap();
    }
    listed(dir)
}

fn listed(dir: &Path) -> Vec<Source> {
    with_roots(dir, |r| project_sources(r, "p-1", "acct-1", Some("room-1"))).unwrap()
}

/// What is in the Mac's files now.
pub(super) fn contents(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    read(&dir.join("mac"))
}

/// What the image must hold of them.
pub(super) fn as_copied(all: &BTreeMap<PathBuf, Vec<u8>>) -> BTreeMap<PathBuf, Vec<u8>> {
    OWN.iter()
        .map(|(from, to)| (PathBuf::from(to), all[Path::new(from)].clone()))
        .collect()
}

const STEPS: [Step; 5] = [
    Step::Opened,
    Step::Cleared,
    Step::Copied,
    Step::Closed,
    Step::Reopened,
];

#[test]
fn a_projects_own_files_are_copied_whole_and_nothing_elses() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let before = contents(d.path());
    let copied = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap();
    assert_eq!(copied.files, 25);
    let want = as_copied(&before);
    assert_eq!(
        copied.bytes,
        want.values().map(|b| b.len() as u64).sum::<u64>()
    );
    assert_eq!(read(&p.at.join("incoming/p-1")), want);
    assert_eq!(contents(d.path()), before);
}

#[test]
fn direct_messages_and_an_unsent_sketch_go_in_the_accounts_own_image() {
    let (d, keys, disk, p) = stand_ins();
    originals(d.path());
    let draft = format!("sketches/draft-{}.json", crate::canvas::scene_sha("p-1"));
    let app = d.path().join("mac/data");
    std::fs::create_dir(app.join("sketches")).unwrap();
    std::fs::write(app.join(&draft), "unsent").unwrap();
    std::fs::write(app.join("sketches/draft-other.json"), "another's").unwrap();
    let kept = format!(
        "sketches/history/{}/a.json",
        crate::canvas::scene_sha("p-1")
    );
    for path in [kept.as_str(), "sketches/history/other/a.json"] {
        std::fs::create_dir_all(app.join(path).parent().unwrap()).unwrap();
        std::fs::write(app.join(path), "drawn before").unwrap();
    }
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    // One image for every project: a second one's copy leaves the first's.
    for project in ["p-1", "p-2"] {
        let sources = with_roots(d.path(), |r| direct_sources(r, project, None)).unwrap();
        drop(copy_in(&direct, &keys, &disk, project, &sources).unwrap());
    }
    let held: Vec<_> = read(&direct.at.join("incoming")).into_keys().collect();
    let want = [
        "p-1/app/dm/p-1/bo.jsonl",
        &format!("p-1/app/{draft}"),
        &format!("p-1/app/{kept}"),
        "p-2/app/dm/p-2/bo.jsonl",
    ];
    assert_eq!(held, want.map(PathBuf::from));
    assert!(!p.bundle.exists());
}

#[test]
fn a_copy_killed_at_any_step_leaves_the_originals_and_starts_again() {
    for at in STEPS {
        let (d, keys, disk, p) = stand_ins();
        let sources = originals(d.path());
        let before = contents(d.path());
        let kill = |s| {
            if s == at {
                Err("killed".into())
            } else {
                Ok(())
            }
        };
        let done = copy_until(&p, &keys, &disk, "p-1", &sources, &kill);
        assert_eq!(done.unwrap_err(), "killed", "{at:?}");
        assert_eq!(contents(d.path()), before, "{at:?}");
        // A file gone from the originals by then is gone from the copy too.
        std::fs::remove_file(d.path().join("mac/data/memory/p-1.json")).unwrap();
        let sources = listed(d.path());
        let copied = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap();
        assert_eq!(copied.files, 24, "{at:?}");
        assert!(!p.at.join("incoming/p-1/app/memory/p-1.json").exists());
    }
}

#[test]
fn an_original_that_changed_meanwhile_or_a_copy_that_came_out_wrong_fails_by_name() {
    type Change<'a> = &'a dyn Fn(&Path, &Place);
    let changes: [(&str, Change); 5] = [
        // As long as before, so only its bytes tell.
        ("app/channels/p-1.json", &|_, p| {
            let at = p.at.join("incoming/p-1/app/channels/p-1.json");
            let mut bytes = std::fs::read(&at).unwrap();
            bytes[0] ^= 1;
            std::fs::write(at, bytes).unwrap()
        }),
        ("app/threads/p-1.jsonl", &|mac, _| {
            std::fs::write(mac.join("data/threads/p-1.jsonl"), "one more line").unwrap()
        }),
        ("app/library/p-1/files/new.pdf", &|mac, _| {
            std::fs::write(mac.join("data/library/p-1/files/new.pdf"), "new").unwrap()
        }),
        // Gone from a folder that is still there, so only the copy has it.
        ("app/library/p-1/files/a.pdf", &|mac, _| {
            std::fs::remove_file(mac.join("data/library/p-1/files/a.pdf")).unwrap()
        }),
        ("app/audit/p-1.jsonl", &|_, p| {
            std::fs::write(p.at.join("incoming/p-1/app/audit/p-1.jsonl"), "bad").unwrap()
        }),
    ];
    for (name, change) in changes {
        let (d, keys, disk, p) = stand_ins();
        let sources = originals(d.path());
        let at = |s| {
            if s == Step::Reopened {
                change(&d.path().join("mac"), &p);
            }
            Ok(())
        };
        let why = copy_until(&p, &keys, &disk, "p-1", &sources, &at).unwrap_err();
        assert_eq!(
            why,
            format!("{name} in the image isn't the same as its original")
        );
    }
}

#[test]
fn a_file_in_use_in_the_image_is_never_copied_over() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
    std::fs::rename(p.at.join("incoming/p-1"), p.at.join("files")).unwrap();
    let held = read(&p.at);
    let why = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap_err();
    assert_eq!(why, "app/threads/p-1.jsonl is in the image already");
    assert_eq!(read(&p.at), held);
}

#[test]
fn a_link_is_refused_by_name_not_followed_or_left_out() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let link = d.path().join("mac/data/library/p-1/files/link");
    std::os::unix::fs::symlink(d.path().join("mac/code/src/main.rs"), &link).unwrap();
    let why = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap_err();
    assert_eq!(why, format!("{} isn't a file or a folder", link.display()));
}

#[test]
fn an_image_a_program_is_using_isnt_closed_under_it() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let busy = |s| {
        disk.busy.set(s == Step::Copied);
        Ok(())
    };
    let why = copy_until(&p, &keys, &disk, "p-1", &sources, &busy).unwrap_err();
    assert_eq!(why, "a program is using the image");
    assert!(disk.mounted(&p.at));
}

/// 40 tries are 12 seconds of macOS holding the disk by itself.
#[test]
fn an_image_macos_holds_after_the_copy_is_waited_for() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let held = |s| {
        if s == Step::Copied {
            disk.held.set(40);
        }
        Ok(())
    };
    assert!(copy_until(&p, &keys, &disk, "p-1", &sources, &held).is_ok());
    assert_eq!(disk.held.get(), 0);
    assert!(disk.mounted(&p.at));
}

#[test]
fn an_id_that_could_name_a_whole_folder_is_refused() {
    let (d, keys, disk, p) = stand_ins();
    originals(d.path());
    with_roots(d.path(), |r| {
        for bad in ["", "..", "a/b", ".hidden"] {
            let all = [
                project_sources(r, bad, "acct-1", None).unwrap_err(),
                project_sources(r, "p-1", bad, None).unwrap_err(),
                project_sources(r, "p-1", "acct-1", Some(bad)).unwrap_err(),
                direct_sources(r, bad, None).unwrap_err(),
                direct_sources(r, "p-1", Some(bad)).unwrap_err(),
                copy_in(&p, &keys, &disk, bad, &[]).unwrap_err(),
            ];
            assert_eq!(all, [(); 6].map(|_| format!("{bad:?} can't name a file")));
        }
    });
}

#[test]
fn a_folder_that_isnt_there_is_an_error_not_a_project_with_no_files() {
    for missing in ["data", "yoke", "code", "temp"] {
        let d = tempfile::tempdir().unwrap();
        originals(d.path());
        let gone = d.path().join("mac").join(missing);
        std::fs::remove_dir_all(&gone).unwrap();
        let why = with_roots(d.path(), |r| project_sources(r, "p-1", "acct-1", None)).unwrap_err();
        assert_eq!(why, format!("{} isn't a folder", gone.display()));
    }
    // One on another Mac is left to that Mac.
    let d = tempfile::tempdir().unwrap();
    originals(d.path());
    let [app, yoke, _, temp] = roots(d.path());
    let roots = Roots {
        app: &app,
        yoke: &yoke,
        folder: None,
        temp: &temp,
    };
    let sources = project_sources(&roots, "p-1", "acct-1", None).unwrap();
    assert!(!sources.iter().any(|s| s.to.starts_with("folder")));
}

#[test]
fn a_link_on_the_way_to_a_file_is_refused_by_name() {
    let d = tempfile::tempdir().unwrap();
    originals(d.path());
    let linked = d.path().join("mac/code/.yoke");
    let elsewhere = d.path().join("elsewhere");
    std::fs::rename(&linked, &elsewhere).unwrap();
    std::os::unix::fs::symlink(&elsewhere, &linked).unwrap();
    let why = with_roots(d.path(), |r| project_sources(r, "p-1", "acct-1", None)).unwrap_err();
    assert_eq!(why, format!("{} isn't a folder", linked.display()));
}

#[test]
fn a_projects_folder_that_is_itself_a_link_is_followed_and_a_broken_one_refused() {
    let (d, keys, disk, p) = stand_ins();
    originals(d.path());
    let (code, disk2) = (d.path().join("mac/code"), d.path().join("other-disk"));
    std::fs::rename(&code, &disk2).unwrap();
    std::os::unix::fs::symlink(&disk2, &code).unwrap();
    let sources = || with_roots(d.path(), |r| project_sources(r, "p-1", "acct-1", None));
    drop(copy_in(&p, &keys, &disk, "p-1", &sources().unwrap()).unwrap());
    let canvas = "incoming/p-1/folder/.yoke/canvas/b-1/c.excalidraw";
    assert!(p.at.join(canvas).exists());
    std::fs::rename(&disk2, d.path().join("unplugged")).unwrap();
    let why = sources().unwrap_err();
    assert_eq!(why, format!("{} isn't a folder", code.display()));
}

#[test]
fn files_that_vanish_after_they_were_listed_fail_the_copy_and_keep_an_earlier_one() {
    for at in [
        None,
        Some(Step::Opened),
        Some(Step::Copied),
        Some(Step::Reopened),
    ] {
        let (d, keys, disk, p) = stand_ins();
        let sources = originals(d.path());
        drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
        let earlier = read(&p.at.join("incoming/p-1"));
        let (code, away) = (d.path().join("mac/code"), d.path().join("unplugged"));
        let unplug = |s: Option<Step>| {
            if s == at {
                std::fs::rename(&code, &away).unwrap();
            }
        };
        unplug(None);
        let done = copy_until(&p, &keys, &disk, "p-1", &sources, &|s| {
            unplug(Some(s));
            Ok(())
        });
        let gone = code.join(".yoke/canvas");
        let why = format!(
            "{} came or went after the files were listed",
            gone.display()
        );
        assert_eq!(done.unwrap_err(), why, "{at:?}");
        if matches!(at, None | Some(Step::Opened)) {
            assert_eq!(read(&p.at.join("incoming/p-1")), earlier, "{at:?}");
        }
    }
}

#[test]
fn a_file_that_comes_after_they_were_listed_fails_the_copy() {
    let (d, keys, disk, p) = stand_ins();
    originals(d.path());
    let late = d.path().join("mac/data/item-rooms/p-1.json");
    std::fs::remove_file(&late).unwrap();
    let sources = listed(d.path());
    std::fs::write(&late, "late").unwrap();
    let why = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap_err();
    let want = format!(
        "{} came or went after the files were listed",
        late.display()
    );
    assert_eq!(why, want);
}

#[test]
fn no_second_copy_starts_in_an_image_while_a_first_is_vouched_for() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let first = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap();
    for project in ["p-1", "p-2"] {
        let why = copy_in(&p, &keys, &disk, project, &sources).unwrap_err();
        assert_eq!(why, "files are being copied into the image already");
    }
    assert_eq!(read(&p.at.join("incoming/p-1")).len(), first.files);
    // Opening and closing it is still free to happen.
    close(&p, &disk, false).unwrap();
    open(&p, &keys, &disk).unwrap();
    drop(first);
    drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
}

#[test]
#[cfg(target_os = "macos")]
fn a_file_locked_in_finder_doesnt_stop_the_next_copy() {
    let (d, keys, disk, p) = stand_ins();
    let sources = originals(d.path());
    let locked = d.path().join("mac/data/library/p-1/files/a.pdf");
    let flags = |flag: &str| {
        let done = std::process::Command::new("/usr/bin/chflags")
            .arg(flag)
            .arg(&locked)
            .status();
        assert!(done.unwrap().success());
    };
    flags("uchg");
    // A kill can leave a copy with the lock still on it.
    drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
    let left = p.at.join("incoming/p-1/app/library/p-1/files/a.pdf");
    let done = std::process::Command::new("/usr/bin/chflags")
        .arg("uchg")
        .arg(left)
        .status();
    assert!(done.unwrap().success());
    let twice = [(); 2].map(|_| copy_in(&p, &keys, &disk, "p-1", &sources).map(|c| c.files));
    // Still locked itself.
    let kept = std::fs::write(&locked, "x").is_err();
    flags("nouchg");
    assert_eq!(twice, [Ok(25), Ok(25)]);
    assert!(kept);
}
