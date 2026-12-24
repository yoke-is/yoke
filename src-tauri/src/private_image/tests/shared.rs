use super::moving::{contents, read};
use super::*;
use crate::private_image::move_in::{
    copy_in, copy_until, direct_sources, project_sources, take_out, take_out_until, Roots, Source,
    Step,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const M1: &str = "01M1AAAAAAAAAAAAAAAAAAAAAA";
const M2: &str = "01M2AAAAAAAAAAAAAAAAAAAAAA";
const R1: &str = "01R1AAAAAAAAAAAAAAAAAAAAAA";
const R2: &str = "01R2AAAAAAAAAAAAAAAAAAAAAA";
const U1: &str = "01V1AAAAAAAAAAAAAAAAAAAAAA";
const S1: &str = "01S1AAAAAAAAAAAAAAAAAAAAAA";
const S2: &str = "01S2AAAAAAAAAAAAAAAAAAAAAA";

/// The id of the ask for `project`'s task `b-1`, which nothing asks any more.
fn answered(project: &str) -> String {
    crate::asks::task_ask(project, "b-1", "Which one?").id
}

/// A shared file of lines: each line, and whether it is `p-1`'s.
fn lines() -> Vec<(&'static str, Vec<(Value, bool)>)> {
    let by_project = |extra: &str| {
        vec![
            (json!({"project": "p-1", extra: "one's words"}), true),
            (json!({"project": "p-2", extra: "two's words"}), false),
            // Another project that names this one is still another's.
            (json!({"project": "p-2", extra: "as in p-1"}), false),
            (
                json!({"project": "p-1", extra: "more of one's words"}),
                true,
            ),
        ]
    };
    let ev = |seq: u64, ev: Value| json!({"seq": seq, "at": 9, "ev": ev});
    vec![
        ("data/readings.jsonl", by_project("comment")),
        ("data/room-owner-actions.jsonl", by_project("ask")),
        ("data/jobs.jsonl", by_project("by")),
        (
            "data/prompt-screens.jsonl",
            vec![
                (
                    json!({"id": "pk1", "project": "p-1", "lines": ["one's screen"]}),
                    true,
                ),
                (
                    json!({"id": "pk2", "project": "p-2", "lines": ["two's screen"]}),
                    false,
                ),
            ],
        ),
        (
            "data/deploys.jsonl",
            vec![
                (json!({"project": "p-1", "at": 1}), true),
                (
                    json!({"project": "p-1.shop", "product": {"name": "one's shop"}}),
                    true,
                ),
                (
                    json!({"project": "p-2.shop", "product": {"name": "two's shop"}}),
                    false,
                ),
            ],
        ),
        (
            "data/phone-actions.jsonl",
            vec![
                (
                    json!({"command": {"op": "send", "project": "p-1", "text": "one's"}}),
                    true,
                ),
                (
                    json!({"command": {"op": "send", "project": "p-2", "text": "two's"}}),
                    false,
                ),
                (
                    json!({"command": {"op": "answer", "ask": "pk1", "text": "one's"}}),
                    true,
                ),
                (
                    json!({"command": {"op": "answer", "ask": "tk1", "text": "one's"}}),
                    true,
                ),
                (
                    json!({"command": {"op": "answer", "ask": "pk2", "text": "two's"}}),
                    false,
                ),
                (
                    json!({"command": {"op": "answer", "ask": answered("p-1"), "text": "one's"}}),
                    true,
                ),
                (
                    json!({"command": {"op": "answer", "ask": answered("p-2"), "text": "two's"}}),
                    false,
                ),
                (
                    json!({"project": "p-1", "command": {"op": "answer", "ask": "t", "text": "one's"}}),
                    true,
                ),
                (json!({"command": {"op": "stop"}}), false),
            ],
        ),
        (
            "yoke/yoked/log/2026-12-23.jsonl",
            vec![
                (
                    ev(
                        1,
                        json!({"kind": "outbox", "project": "p-1", "text": "one's post"}),
                    ),
                    true,
                ),
                (
                    ev(
                        2,
                        json!({"kind": "outbox", "project": "p-2", "text": "two's post"}),
                    ),
                    false,
                ),
                (
                    ev(
                        3,
                        json!({"kind": "reply", "project": null, "file": format!("{M1}.md"), "text": "one's reply"}),
                    ),
                    true,
                ),
                (
                    ev(
                        4,
                        json!({"kind": "reply", "project": null, "file": format!("{M2}.md"), "text": "two's reply"}),
                    ),
                    false,
                ),
            ],
        ),
        (
            "yoke/yoked/log/2026-12-24.jsonl",
            vec![
                (
                    ev(
                        5,
                        json!({"kind": "agent.stopped", "agent": "a-2", "name": "bo"}),
                    ),
                    false,
                ),
                (
                    ev(
                        6,
                        json!({"kind": "agent.said", "project": "room-1", "text": "one's"}),
                    ),
                    true,
                ),
                (
                    ev(
                        7,
                        json!({"kind": "agent.said", "agent": "a-1", "text": "one's"}),
                    ),
                    true,
                ),
            ],
        ),
    ]
}

/// A shared file that is one document: the whole, `p-1`'s part, and what is left without it.
fn documents() -> Vec<(&'static str, Value, Value, Value)> {
    let item = |p: &str| json!({"project": p, "source": format!("task/{p}/b-1"), "need": {"title": format!("{p}'s step")}});
    let change = |id: &str| json!({"id": id, "done": true, "reason": id});
    let review = |id: &str| json!({"signature": "s", "pending": id, "retired": [{"id": id}]});
    let entry = |p: &str| json!({"project": p, "body": format!("{p}'s message")});
    vec![
        (
            "data/hands.json",
            json!({"items": {"i1": item("p-1"), "i2": item("p-2")}, "warned": ["w"],
                "problem": "Try again.", "changes": [change("i1"), change("i2"), change("gone")]}),
            json!({"items": {"i1": item("p-1")}, "changes": [change("i1")]}),
            json!({"items": {"i2": item("p-2")}, "warned": ["w"], "problem": "Try again.",
                "changes": [change("i2"), change("gone")]}),
        ),
        (
            "data/project-actions.json",
            json!({"actions": [item("p-1"), item("p-2"), item("p-1")]}),
            json!({"actions": [item("p-1"), item("p-1")]}),
            json!({"actions": [item("p-2")]}),
        ),
        (
            "data/informed-notices.json",
            json!({"p-1": {"pending": ["one's"]}, "p-2": {"pending": ["two's"]}}),
            json!({"p-1": {"pending": ["one's"]}}),
            json!({"p-2": {"pending": ["two's"]}}),
        ),
        (
            "data/jobs.json",
            json!({"p-1": {"marketing": {"on": true}}, "p-2": {}}),
            json!({"p-1": {"marketing": {"on": true}}}),
            json!({"p-2": {}}),
        ),
        (
            "data/waiting-messages.json",
            json!({"last": [["p-1", "ann", "t1"], ["p-2", "bo", "t2"]],
                "entries": [entry("p-2"), entry("p-1")]}),
            json!({"last": [["p-1", "ann", "t1"]], "entries": [entry("p-1")]}),
            json!({"last": [["p-2", "bo", "t2"]], "entries": [entry("p-2")]}),
        ),
        (
            "data/unblock-reviews.json",
            json!({"projects": {"p-1": review(U1), "p-2": review(R2)}}),
            json!({"projects": {"p-1": review(U1)}}),
            json!({"projects": {"p-2": review(R2)}}),
        ),
    ]
}

/// Files that are the project's without its name on them.
fn unnamed() -> Vec<String> {
    vec![
        format!("data/reply-reviews/{}.json", "a".repeat(64)),
        format!("data/reply-reviews/{}.json.7.1.tmp", "a".repeat(64)),
        format!("data/reply-reviews/{}.json.7.1.tmp", "d".repeat(64)),
        "data/thumbnails/p-1/100.png".into(),
        "data/thumbnails/p-1.shop/100.png".into(),
        format!("data/sketches/Sketch-{S1}.png"),
        format!("data/sketches/Sketch-{S1}.excalidraw"),
        format!("temp/yoke-paste-{S1}.png"),
        format!("temp/yoke-attach-{S1}-notes.pdf"),
        format!("temp/yoke-shots/Screenshot-{S1}.png"),
        "yoke/yoked/agents/a-1/output.log".into(),
        // Joined through its room, the node knows the project by that.
        "yoke/yoked/agents/a-3/output.log".into(),
        format!("yoke/replies/{M1}.1.md"),
        format!("yoke/replies/shown/{M1}.md"),
        format!("yoke/replies/shown/{M1}.md.msg"),
        "yoke/replies/shown/notes.md".into(),
        "yoke/replies/shown/notes.md.msg".into(),
        format!("yoke/replies/late/{M1}.2.md"),
        format!("yoke/replies/shown/{R1}.md"),
        format!("yoke/replies/shown/{U1}.md"),
    ]
}

/// The same kinds of file, of another project or of nobody known.
fn left() -> Vec<String> {
    vec![
        format!("data/reply-reviews/{}.json", "b".repeat(64)),
        format!("data/reply-reviews/{}.json", "c".repeat(64)),
        format!("data/reply-reviews/{}.json.7.1.tmp", "b".repeat(64)),
        "data/reply-reviews/.DS_Store".into(),
        "data/thumbnails/p-2/100.png".into(),
        "data/thumbnails/p-10/100.png".into(),
        format!("data/sketches/Sketch-{S2}.png"),
        "data/sketches/draft-1.json".into(),
        format!("temp/yoke-paste-{S2}.png"),
        "temp/somebody-elses.png".into(),
        "yoke/yoked/agents/a-2/output.log".into(),
        format!("yoke/replies/{M2}.md"),
        format!("yoke/replies/shown/{R2}.md"),
        "yoke/replies/shown/plan.md".into(),
        "yoke/replies/shown/plan.md.msg".into(),
    ]
}

fn put(dir: &Path, path: &str, bytes: impl AsRef<[u8]>) {
    let at = dir.join("mac").join(path);
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    std::fs::write(at, bytes).unwrap();
}

fn text(lines: impl IntoIterator<Item = Value>) -> String {
    lines.into_iter().map(|l| format!("{l}\n")).collect()
}

fn a_mac(dir: &Path) -> Vec<Source> {
    for r in ["data", "yoke", "code", "temp"] {
        std::fs::create_dir_all(dir.join("mac").join(r)).unwrap();
    }
    for path in unnamed().into_iter().chain(left()) {
        put(dir, &path, format!("words of {path}"));
    }
    let pictures = format!(
        "See\n\nAttached:\n- /a/sketches/Sketch-{S1}.png\n- /t/yoke-paste-{S1}.png\n- /t/yoke-attach-{S1}-notes.pdf\n- /t/yoke-shots/Screenshot-{S1}.png"
    );
    put(
        dir,
        "data/threads/p-1.jsonl",
        text([
            json!({"type": "sent", "id": M1, "text": pictures}),
            // Words that quote another project's message don't make its reply this one's.
            json!({"type": "sent", "id": "x", "text": format!("as msg-{M2} says")}),
        ]),
    );
    put(
        dir,
        "data/threads/p-2.jsonl",
        text([json!({"type": "sent", "id": M2})]),
    );
    for (name, review) in [
        (
            "a",
            json!({"id": R1, "project": "p-1", "verdict": {"reason": "one's"}}),
        ),
        (
            "b",
            json!({"id": R2, "project": "p-2", "verdict": {"reason": "two's"}}),
        ),
        ("c", json!({"id": "old", "verdict": {"reason": "nobody's"}})),
    ] {
        let path = format!("data/reply-reviews/{}.json", name.repeat(64));
        put(dir, &path, review.to_string());
    }
    // Writes of them that were stopped partway: one before it came to the project, one after.
    for (name, bytes) in [
        (
            "a.json.7.1",
            r#"{"id": "r", "at": 1, "verdict": {"reason": "one's wor"#,
        ),
        (
            "b.json.7.1",
            r#"{"id": "r", "at": 1, "verdict": {"reason": "two's wor"#,
        ),
        (
            "d.json.7.1",
            r#"{"id": "r", "at": 1, "verdict": null, "project": "p-1", "earl"#,
        ),
    ] {
        let (name, rest) = name.split_at(1);
        put(
            dir,
            &format!("data/reply-reviews/{}{rest}.tmp", name.repeat(64)),
            bytes,
        );
    }
    put(
        dir,
        "yoke/replies/shown/notes.md.msg",
        format!("msg-{M1}\n"),
    );
    put(dir, "yoke/replies/shown/plan.md.msg", format!("msg-{M2}\n"));
    let agents =
        json!({"a-1": {"project": "p-1"}, "a-2": {"project": "p-2"}, "a-3": {"project": "room-1"}});
    put(dir, "yoke/yoked/agents/agents.json", agents.to_string());
    let control = json!({"key": "secret", "announced": [["tk1", "p-1"], ["tk2", "p-2"]]});
    put(dir, "data/control.json", control.to_string());
    for (path, all) in lines() {
        put(dir, path, text(all.into_iter().map(|(l, _)| l)));
    }
    for (path, all, ..) in documents() {
        put(dir, path, all.to_string());
    }
    listed(dir)
}

fn with_roots<T>(dir: &Path, then: impl FnOnce(&Roots) -> T) -> T {
    let [app, yoke, folder, temp] =
        ["data", "yoke", "code", "temp"].map(|r| dir.join("mac").join(r));
    then(&Roots {
        app: &app,
        yoke: &yoke,
        folder: Some(&folder),
        temp: &temp,
    })
}

fn listed(dir: &Path) -> Vec<Source> {
    with_roots(dir, |r| project_sources(r, "p-1", "acct-1", Some("room-1"))).unwrap()
}

/// Where the Mac's file `path` is in the image.
fn held(path: &str) -> PathBuf {
    path.strip_prefix("data/")
        .map_or_else(|| path.into(), |p| Path::new("app").join(p))
}

/// What a file holds, a document by its meaning.
fn meaning(path: &str, bytes: &[u8]) -> Value {
    match path.ends_with(".json") {
        true => serde_json::from_slice(bytes).unwrap(),
        false => String::from_utf8(bytes.into()).unwrap().into(),
    }
}

/// What the image must hold of each shared file, and what the original must be without it.
fn parts() -> BTreeMap<&'static str, (Value, Value)> {
    let of_lines = lines().into_iter().map(|(path, all)| {
        let mine = text(all.iter().filter(|(_, ours)| *ours).map(|(l, _)| l.clone()));
        let rest = text(all.into_iter().filter_map(|(l, ours)| match ours {
            false => Some(l),
            // The node's numbers stay.
            true if path.contains("yoked/log") => {
                Some(json!({"seq": l["seq"], "at": l["at"], "ev": {}}))
            }
            true => None,
        }));
        (path, (mine.into(), rest.into()))
    });
    of_lines
        .chain(
            documents()
                .into_iter()
                .map(|(path, _, mine, rest)| (path, (mine, rest))),
        )
        .collect()
}

/// Puts the copy in use, as the piece that comes after it will.
fn put_in_use(p: &Place) {
    std::fs::rename(p.at.join("incoming/p-1"), p.at.join("files")).unwrap();
}

#[test]
fn of_each_shared_file_the_projects_part_is_copied_and_every_file_without_its_name() {
    let (d, keys, disk, p) = stand_ins();
    let sources = a_mac(d.path());
    let before = contents(d.path());
    let copied = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap();
    let image = read(&p.at.join("incoming/p-1"));
    for (path, (mine, _)) in parts() {
        assert_eq!(meaning(path, &image[&held(path)]), mine, "{path}");
    }
    for path in unnamed() {
        assert_eq!(image[&held(&path)], before[Path::new(&path)], "{path}");
    }
    // Those, its thread, and nothing else.
    assert_eq!(image.len(), parts().len() + unnamed().len() + 1);
    assert_eq!(copied.files, image.len());
    assert_eq!(contents(d.path()), before);
}

#[test]
fn taking_a_projects_part_out_leaves_every_other_line_and_every_whole_file() {
    let (d, keys, disk, p) = stand_ins();
    let sources = a_mac(d.path());
    use std::os::unix::fs::PermissionsExt;
    let screens = d.path().join("mac/data/prompt-screens.jsonl");
    std::fs::set_permissions(&screens, std::fs::Permissions::from_mode(0o600)).unwrap();
    let before = contents(d.path());
    drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
    put_in_use(&p);
    take_out(&p, &disk, &sources).unwrap();
    let after = contents(d.path());
    let parts = parts();
    assert!(before.keys().eq(after.keys()));
    for (path, bytes) in &after {
        let name = path.to_str().unwrap();
        match parts.get(name) {
            Some((_, rest)) => assert_eq!(meaning(name, bytes), *rest, "{name}"),
            None => assert_eq!(*bytes, before[path], "{name}"),
        }
    }
    let mode = std::fs::metadata(&screens).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    // Again there is nothing to take, and nothing changes.
    take_out(&p, &disk, &listed(d.path())).unwrap();
    assert_eq!(contents(d.path()), after);
}

#[test]
fn a_kill_at_any_step_leaves_each_part_in_the_original_or_in_the_image() {
    let steps = [
        Step::Opened,
        Step::Cleared,
        Step::Copied,
        Step::Closed,
        Step::Reopened,
    ];
    let parts = parts();
    for at in steps {
        let (d, keys, disk, p) = stand_ins();
        let sources = a_mac(d.path());
        let before = contents(d.path());
        let kill = |s| {
            if s == at {
                Err("killed".into())
            } else {
                Ok(())
            }
        };
        copy_until(&p, &keys, &disk, "p-1", &sources, &kill).unwrap_err();
        assert_eq!(contents(d.path()), before, "{at:?}");
    }
    for at in 0..parts.len() {
        let (d, keys, disk, p) = stand_ins();
        let sources = a_mac(d.path());
        let before = contents(d.path());
        drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
        put_in_use(&p);
        let image = read(&p.at.join("files"));
        let done = std::cell::Cell::new(0);
        let kill = |_: &Path| match done.replace(done.get() + 1) == at {
            true => Err("killed".to_string()),
            false => Ok(()),
        };
        assert_eq!(
            take_out_until(&p, &disk, &sources, &kill).unwrap_err(),
            "killed"
        );
        let now = contents(d.path());
        let mut whole = 0;
        for (path, (_, rest)) in &parts {
            let bytes = &now[Path::new(path)];
            if *bytes == before[Path::new(path)] {
                whole += 1;
            } else {
                assert_eq!(meaning(path, bytes), *rest, "{path}");
            }
        }
        assert_eq!(whole, parts.len() - at);
        assert_eq!(read(&p.at.join("files")), image);
        // The next run, listing afresh, takes the rest.
        take_out(&p, &disk, &listed(d.path())).unwrap();
        let now = contents(d.path());
        for (path, (_, rest)) in &parts {
            assert_eq!(
                meaning(path, &now[Path::new(path)]),
                *rest,
                "{path} after {at}"
            );
        }
    }
}

#[test]
fn nothing_is_taken_out_that_the_image_doesnt_have_just_so() {
    type Change<'a> = &'a dyn Fn(&Path, &Place);
    let changes: [(&str, Change); 3] = [
        (
            "app/unblock-reviews.json isn't in the image yet",
            &|_, p| std::fs::remove_file(p.at.join("files/app/unblock-reviews.json")).unwrap(),
        ),
        (
            "app/jobs.jsonl in the image isn't the same as its original",
            &|_, p| std::fs::write(p.at.join("files/app/jobs.jsonl"), "cut").unwrap(),
        ),
        // Written since it was copied.
        (
            "app/readings.jsonl in the image isn't the same as its original",
            &|mac, _| {
                let at = mac.join("data/readings.jsonl");
                let more = std::fs::read_to_string(&at).unwrap() + "{\"project\":\"p-1\"}\n";
                std::fs::write(at, more).unwrap()
            },
        ),
    ];
    for (why, change) in changes {
        let (d, keys, disk, p) = stand_ins();
        let sources = a_mac(d.path());
        drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
        put_in_use(&p);
        change(&d.path().join("mac"), &p);
        let before = contents(d.path());
        assert_eq!(take_out(&p, &disk, &sources).unwrap_err(), why);
        assert_eq!(contents(d.path()), before, "{why}");
    }
    let (d, keys, disk, p) = stand_ins();
    let sources = a_mac(d.path());
    let before = contents(d.path());
    let copied = copy_in(&p, &keys, &disk, "p-1", &sources).unwrap();
    let why = take_out(&p, &disk, &sources).unwrap_err();
    assert_eq!(why, "files are being copied into the image already");
    drop(copied);
    close(&p, &disk, false).unwrap();
    assert_eq!(
        take_out(&p, &disk, &sources).unwrap_err(),
        "the image isn't open"
    );
    assert_eq!(contents(d.path()), before);
}

#[test]
fn a_file_written_while_its_part_is_taken_out_keeps_what_was_written() {
    let (d, keys, disk, p) = stand_ins();
    let sources = a_mac(d.path());
    drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
    put_in_use(&p);
    let log = d.path().join("mac/data/readings.jsonl");
    let late = std::fs::read_to_string(&log).unwrap() + "{\"project\":\"p-2\",\"late\":1}\n";
    let write = |at: &Path| {
        if at == log {
            std::fs::write(at, &late).unwrap();
        }
        Ok(())
    };
    let why = take_out_until(&p, &disk, &sources, &write).unwrap_err();
    assert_eq!(why, format!("{} is still being written", log.display()));
    assert_eq!(std::fs::read_to_string(&log).unwrap(), late);
}

#[test]
fn the_nodes_log_still_counts_on_from_its_last_number() {
    use crate::yoked::log::Log;
    let (d, keys, disk, p) = stand_ins();
    let sources = a_mac(d.path());
    drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
    put_in_use(&p);
    take_out(&p, &disk, &sources).unwrap();
    let mut log = Log::open(&d.path().join("mac/yoke/yoked/log")).unwrap();
    // Its last two events were the project's.
    assert_eq!(log.last(), 7);
    let numbers: Vec<u64> = log.since(0).unwrap().into_iter().map(|(n, _)| n).collect();
    assert_eq!(numbers, [1, 2, 3, 4, 5, 6, 7]);
    assert_eq!(log.append(json!({"kind": "outbox"})).unwrap(), 8);
}

#[test]
fn a_line_cut_short_goes_with_the_project_it_names_and_any_other_stays() {
    for (torn, ours) in [
        (r#"{"project":"p-1","comment":"one's wo"#, true),
        (r#"{"project":"p-10","comment":"p-1"#, false),
        (r#"{"comment":"wor"#, false),
    ] {
        let (d, keys, disk, p) = stand_ins();
        a_mac(d.path());
        let whole = "{\"project\":\"p-2\"}\n";
        put(d.path(), "data/readings.jsonl", format!("{whole}{torn}"));
        let sources = listed(d.path());
        drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
        put_in_use(&p);
        take_out(&p, &disk, &sources).unwrap();
        let image = std::fs::read_to_string(p.at.join("files/app/readings.jsonl"));
        let left = std::fs::read_to_string(d.path().join("mac/data/readings.jsonl")).unwrap();
        match ours {
            true => assert_eq!((image.unwrap().as_str(), left.as_str()), (torn, whole)),
            false => assert_eq!((image.is_err(), left), (true, format!("{whole}{torn}"))),
        }
    }
}

#[test]
fn a_file_that_says_whose_things_are_and_doesnt_read_is_an_error_by_name() {
    for path in [
        "data/hands.json",
        "data/control.json",
        "data/unblock-reviews.json",
        "data/reply-reviews/damaged.json",
        "yoke/yoked/agents/agents.json",
    ] {
        let d = tempfile::tempdir().unwrap();
        a_mac(d.path());
        put(d.path(), path, "{\"items\": {\"i1\"");
        let why = with_roots(d.path(), |r| {
            project_sources(r, "p-1", "acct-1", Some("room-1")).unwrap_err()
        });
        let at = d.path().join("mac").join(path);
        assert!(
            why.starts_with(&format!("couldn't read {}: ", at.display())),
            "{why}"
        );
    }
    // One read only when it is cut fails the copy.
    let (d, keys, disk, p) = stand_ins();
    a_mac(d.path());
    put(d.path(), "data/jobs.json", "{");
    let why = copy_in(&p, &keys, &disk, "p-1", &listed(d.path())).unwrap_err();
    let at = d.path().join("mac/data/jobs.json");
    assert!(
        why.starts_with(&format!("couldn't read {}: ", at.display())),
        "{why}"
    );
}

#[test]
fn unsent_words_in_joined_projects_go_in_the_accounts_own_image_without_their_keys() {
    let (d, keys, disk, _) = stand_ins();
    a_mac(d.path());
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    let joined = |room: &str, outbox: Value| json!({"room": room, "key": "secret", "outbox": outbox, "events": {}});
    let sources =
        |room: &str| with_roots(d.path(), |r| direct_sources(r, room, Some(room))).unwrap();
    std::fs::create_dir_all(d.path().join("mac/data")).unwrap();
    // One after the other: a Mac is in one joined project at a time.
    for room in ["room-1", "room-2"] {
        let unsent = json!([{"id": "m", "text": format!("not sent yet in {room}")}]);
        put(
            d.path(),
            "data/guest.json",
            joined(room, unsent.clone()).to_string(),
        );
        // Nothing of it is another room's.
        let other = copy_in(&direct, &keys, &disk, "room-3", &sources("room-3")).unwrap();
        assert_eq!(other.files, 0);
        drop(other);
        drop(copy_in(&direct, &keys, &disk, room, &sources(room)).unwrap());
        let to = format!("app/guest/{room}.json");
        let kept = std::fs::read(direct.at.join("incoming").join(room).join(&to)).unwrap();
        let kept: Value = serde_json::from_slice(&kept).unwrap();
        assert_eq!(kept, json!({"room": room, "outbox": unsent}));
        let used = direct.at.join("files").join(&to);
        std::fs::create_dir_all(used.parent().unwrap()).unwrap();
        std::fs::rename(direct.at.join("incoming").join(room).join(&to), used).unwrap();
        take_out(&direct, &disk, &sources(room)).unwrap();
        let left = std::fs::read(d.path().join("mac/data/guest.json")).unwrap();
        let left: Value = serde_json::from_slice(&left).unwrap();
        assert_eq!(left, joined(room, json!([])));
    }
}
