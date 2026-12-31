use super::moving::{contents, read};
use super::*;
use crate::private_image::move_in::{
    copy_in, copy_until, direct_sources, project_sources, take_out, take_out_until, Roots, Source,
    Step,
};
use crate::private_image::second::{copy_twice, Which};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::SystemTime;

pub(super) const M1: &str = "01M1AAAAAAAAAAAAAAAAAAAAAA";
const M2: &str = "01M2AAAAAAAAAAAAAAAAAAAAAA";
const R1: &str = "01R1AAAAAAAAAAAAAAAAAAAAAA";
const R2: &str = "01R2AAAAAAAAAAAAAAAAAAAAAA";
const U1: &str = "01V1AAAAAAAAAAAAAAAAAAAAAA";
pub(super) const S1: &str = "01S1AAAAAAAAAAAAAAAAAAAAAA";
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
            "data/deploy-access.jsonl",
            vec![
                (json!({"project": "p-1.shop", "for": "one's friend"}), true),
                (json!({"project": "p-2", "for": "two's friend"}), false),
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
                // Said before a message woke them.
                (
                    ev(
                        6,
                        json!({"kind": "agent.said", "agent": "a-9", "text": "one's"}),
                    ),
                    true,
                ),
                (
                    ev(
                        7,
                        json!({"kind": "agent.said", "agent": "a-8", "text": "two's"}),
                    ),
                    false,
                ),
                (
                    ev(
                        8,
                        json!({"kind": "agent.said", "agent": "a-7", "text": "two's"}),
                    ),
                    false,
                ),
                (
                    ev(
                        9,
                        json!({"kind": "agent.said", "project": "room-1", "text": "one's"}),
                    ),
                    true,
                ),
                (
                    ev(
                        10,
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
    let review = |id: &str| {
        let words = if id == U1 { "one's" } else { "two's" };
        json!({"signature": words, "pending": id, "retired": [{"id": id}]})
    };
    let entry = |p: &str| json!({"project": p, "body": format!("{p}'s message")});
    let route = |p: &str, why: &str| json!({"project": p, "route": {"escalated": {"why": why}}});
    let share = |p: &str| json!({"project": p, "names": [format!("{p}'s friend")]});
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
            json!({"p-1": {"marketing": {"rules": ["one's"]}}, "p-2": {}}),
            json!({"p-1": {"marketing": {"rules": ["one's"]}}}),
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
            "data/lead-audits.json",
            json!({"p-1": {"since": 1, "pending": {"answer": "one's"}}, "p-2": {"since": 2}}),
            json!({"p-1": {"since": 1, "pending": {"answer": "one's"}}}),
            json!({"p-2": {"since": 2}}),
        ),
        (
            "data/prompt-routes.json",
            json!({"h1": route("p-1", "one's"), "h2": route("p-2", "two's"), "h3": route("p-1", "")}),
            json!({"h1": route("p-1", "one's"), "h3": route("p-1", "")}),
            json!({"h2": route("p-2", "two's")}),
        ),
        (
            "data/item-shares.json",
            json!([share("p-2"), share("p-1"), share("p-2")]),
            json!([share("p-1")]),
            json!([share("p-2"), share("p-2")]),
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
pub(super) fn unnamed() -> Vec<String> {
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
        format!("temp/yoke-canvas-{S1}.png"),
        "yoke/yoked/agents/a-1/output.log".into(),
        // Its first run's, which a message woke it from.
        "yoke/yoked/agents/a-0/output.log".into(),
        "yoke/yoked/agents/a-0/system-prompt.txt".into(),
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
        "yoke/yoked/agents/a-1/system-prompt.txt".into(),
        "yoke/progress/one/ann.picture".into(),
        format!("yoke/standing/{}.md", "a".repeat(64)),
        format!("temp/yoke-events/{S1}.ics"),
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
        "yoke/yoked/agents/a-8/output.log".into(),
        format!("yoke/replies/{M2}.md"),
        format!("yoke/replies/shown/{R2}.md"),
        "yoke/replies/shown/plan.md".into(),
        "yoke/replies/shown/plan.md.msg".into(),
        "yoke/progress/two/bo.picture".into(),
        format!("yoke/standing/{}.md", "b".repeat(64)),
        format!("temp/yoke-events/{S2}.ics"),
    ]
}

pub(super) fn put(dir: &Path, path: &str, bytes: impl AsRef<[u8]>) {
    let at = dir.join("mac").join(path);
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    std::fs::write(at, bytes).unwrap();
}

fn text(lines: impl IntoIterator<Item = Value>) -> String {
    lines.into_iter().map(|l| format!("{l}\n")).collect()
}

pub(super) fn a_mac(dir: &Path) -> Vec<Source> {
    for r in ["data", "yoke", "code", "temp"] {
        std::fs::create_dir_all(dir.join("mac").join(r)).unwrap();
    }
    for path in unnamed().into_iter().chain(left()) {
        put(dir, &path, format!("words of {path}"));
    }
    // The second project's id starts as the first's does.
    for (name, project, rule) in [("a", "p-1", "one's rule"), ("b", "p-10", "ten's rule")] {
        put(
            dir,
            &format!("yoke/standing/{}.md", name.repeat(64)),
            format!("- write it to ~/.yoke/outbox/{project}/<name>.md\n- {rule}\n"),
        );
    }
    for (name, message, title) in [(S1, M1, "one's launch"), (S2, M2, "two's launch")] {
        put(
            dir,
            &format!("temp/yoke-events/{name}.ics"),
            format!("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:{message}-1798671600000@yoke.is\r\nSUMMARY:{title}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"),
        );
    }
    let pictures = format!(
        "See\n\nAttached:\n- /a/sketches/Sketch-{S1}.png\n- /t/yoke-paste-{S1}.png\n- /t/yoke-attach-{S1}-notes.pdf\n- /t/yoke-shots/Screenshot-{S1}.png\n- /t/yoke-canvas-{S1}.png"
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
    let agents = json!({
        "a-1": {"project": "p-1", "was": ["a-0", "a-9"]},
        "a-2": {"project": "p-2", "was": ["a-8", "a-7"]},
        "a-3": {"project": "room-1", "was": ["a-2", "a-7"]},
    });
    put(dir, "yoke/yoked/agents/agents.json", agents.to_string());
    let control = json!({"key": "secret", "announced": [["tk1", "p-1"], ["tk2", "p-2"]]});
    put(dir, "data/control.json", control.to_string());
    let projects = json!({"projects": [
        {"id": "p-1", "kitchen": {"host": "local", "name": "one"}},
        {"id": "p-2", "kitchen": {"host": "local", "name": "two"}},
    ]});
    put(dir, "data/projects.json", projects.to_string());
    for (path, all) in lines() {
        put(dir, path, text(all.into_iter().map(|(l, _)| l)));
    }
    for (path, all, ..) in documents() {
        put(dir, path, all.to_string());
    }
    listed(dir)
}

pub(super) fn with_roots<T>(dir: &Path, then: impl FnOnce(&Roots) -> T) -> T {
    let [app, yoke, folder, temp] =
        ["data", "yoke", "code", "temp"].map(|r| dir.join("mac").join(r));
    then(&Roots {
        app: &app,
        yoke: &yoke,
        folder: Some(&folder),
        temp: &temp,
    })
}

pub(super) fn listed(dir: &Path) -> Vec<Source> {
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
pub(super) fn parts() -> BTreeMap<&'static str, (Value, Value)> {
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
pub(super) fn put_in_use(p: &Place) {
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
fn a_picture_goes_with_the_project_only_when_its_swarm_works_on_no_other() {
    let d = tempfile::tempdir().unwrap();
    a_mac(d.path());
    let progress = |kitchens: Value| {
        put(d.path(), "data/projects.json", kitchens.to_string());
        let all = listed(d.path()).into_iter().map(|s| s.from);
        let at = d.path().join("mac/yoke/progress");
        let ours = all.filter(|p| p.starts_with(&at));
        ours.map(|p| p.file_name().unwrap().to_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    let swarm = |id: &str, host: &str, name: &str| json!({"id": id, "kitchen": {"host": host, "name": name}});
    let two = |a: Value, b: Value| json!({"projects": [a, b]});
    let one = swarm("p-1", "local", "one");
    assert_eq!(
        progress(two(one.clone(), swarm("p-2", "local", "two"))),
        ["one"]
    );
    // Another Mac's swarm of that name keeps its pictures there.
    assert_eq!(
        progress(two(one.clone(), swarm("p-2", "imac", "one"))),
        ["one"]
    );
    let away = swarm("p-1", "imac", "one");
    assert!(progress(two(away, swarm("p-2", "local", "one"))).is_empty());
    assert!(progress(two(one, swarm("p-2", "local", "one"))).is_empty());
    for name in ["", "..", "a/b"] {
        assert!(progress(json!({"projects": [swarm("p-1", "local", name)]})).is_empty());
    }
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

/// Adds a line of `project`'s to a shared file on the Mac.
fn add_reading(dir: &Path, project: &str) {
    use std::io::Write;
    let at = dir.join("mac/data/readings.jsonl");
    let mut file = std::fs::OpenOptions::new().append(true).open(at).unwrap();
    writeln!(file, "{}", json!({"project": project, "comment": "new"})).unwrap();
}

#[test]
fn the_second_copy_has_the_same_part_of_each_shared_file_and_keeps_it_once_its_taken_out() {
    let (d, keys, disk, p) = stand_ins();
    let sources = a_mac(d.path());
    // Another project's line that comes between the two copies is no change to this one's part.
    let both = copy_twice(&p, &keys, &disk, "p-1", &sources, &|w, s| {
        if (w, s) == (Which::Second, Step::Cleared) {
            add_reading(d.path(), "p-2");
        }
        Ok(())
    })
    .unwrap();
    both.keep_from(SystemTime::now()).unwrap();
    drop(both);
    put_in_use(&p);
    take_out(&p, &disk, &sources).unwrap();
    let second = p.second();
    open(&second, &keys, &disk).unwrap();
    let image = read(&second.at.join("incoming/p-1"));
    for (path, (mine, _)) in parts() {
        assert_eq!(meaning(path, &image[&held(path)]), mine, "{path}");
    }
    assert_eq!(image, read(&p.at.join("files")));
    let readings = std::fs::read(d.path().join("mac/data/readings.jsonl")).unwrap();
    let readings = String::from_utf8(readings).unwrap();
    assert!(!readings.contains("one's words") && readings.contains("\"new\""));
}

#[test]
fn a_line_of_the_projects_own_that_comes_between_the_copies_fails_by_name() {
    let (d, keys, disk, p) = stand_ins();
    let sources = a_mac(d.path());
    let done = copy_twice(&p, &keys, &disk, "p-1", &sources, &|w, s| {
        if (w, s) == (Which::Second, Step::Cleared) {
            add_reading(d.path(), "p-1");
        }
        Ok(())
    });
    assert_eq!(
        done.unwrap_err(),
        "the second copy: app/readings.jsonl changed between the copies"
    );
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
    assert_eq!(log.last(), 10);
    let numbers: Vec<u64> = log.since(0).unwrap().into_iter().map(|(n, _)| n).collect();
    assert_eq!(numbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert_eq!(log.append(json!({"kind": "outbox"})).unwrap(), 11);
}

/// What `take_out` leaves of the shared file `path` holding `was`, and what the image has of it.
fn cut_from(path: &str, was: &str) -> (String, String) {
    let (d, keys, disk, p) = stand_ins();
    a_mac(d.path());
    put(d.path(), path, was);
    let sources = listed(d.path());
    drop(copy_in(&p, &keys, &disk, "p-1", &sources).unwrap());
    put_in_use(&p);
    take_out(&p, &disk, &sources).unwrap();
    let image = std::fs::read_to_string(p.at.join("files").join(held(path)));
    let left = std::fs::read_to_string(d.path().join("mac").join(path)).unwrap();
    (left, image.unwrap_or_default())
}

const READINGS: &str = "data/readings.jsonl";
const DEPLOYS: &str = "data/deploys.jsonl";
const PHONE: &str = "data/phone-actions.jsonl";
const NODE: &str = "yoke/yoked/log/2026-12-23.jsonl";

#[test]
fn a_line_cut_short_goes_with_the_project_its_own_fields_name() {
    let reply = format!(
        r#"{{"at":9,"ev":{{"file":"{M1}.md","kind":"reply","project":null,"text":"one's wo"#
    );
    for (path, torn) in [
        (READINGS, r#"{"project":"p-1","comment":"one's wo"#),
        (
            READINGS,
            r#"{"project":"p-1","comment":"a \"p-2\" {\"project\":\"p-2\""#,
        ),
        (READINGS, r#"{"project":"p-1""#),
        (READINGS, r#"{"project":"p-1","comment"#),
        (READINGS, r#"{"project":"p-1","n":1"#),
        (READINGS, r#"{"project":"p-1","options":[{"a":[1,"b"#),
        (DEPLOYS, r#"{"project":"p-1.shop","product":"one's sh"#),
        (PHONE, r#"{"ack":null,"command":{"ask":"tk1","text":"one's"#),
        // Joined through its room, the node knows the project by that.
        (
            NODE,
            r#"{"seq":9,"ev":{"project":"room-1","text":"one's wo"#,
        ),
        (NODE, r#"{"at":9,"ev":{"agent":"a-1","text":"one's wo"#),
        (NODE, &reply),
    ] {
        // The node ends such a line when it next starts.
        for end in ["", "\n"] {
            let (whole, torn) = ("{\"project\":\"p-2\"}\n", format!("{torn}{end}"));
            assert_eq!(
                cut_from(path, &format!("{whole}{torn}")),
                (whole.into(), torn.clone()),
                "{torn}"
            );
        }
    }
}

#[test]
fn a_line_that_cant_be_tied_to_exactly_one_project_stays_and_goes_in_no_image() {
    for (path, line) in [
        // Another's, with this project's id in its words, a list or another field.
        (
            READINGS,
            r#"{"project":"p-2","comment":"p-1","tell":"two's wo"#,
        ),
        (
            READINGS,
            r#"{"project":"p-2","about":["p-1"],"tell":"two's wo"#,
        ),
        (READINGS, r#"{"project":"p-10","comment":"p-1"#),
        (
            NODE,
            r#"{"seq":9,"ev":{"project":"p-2","agent":"a-1","text":"two's wo"#,
        ),
        (
            DEPLOYS,
            r#"{"project":"p-2.shop","product":"p-1","by":"two's"#,
        ),
        // Stopped before it says whose it is, or partway through that.
        (READINGS, r#"{"comment":"p-1","tell":"wor"#),
        (READINGS, r#"{"comment":"wor"#),
        (READINGS, r#"{"comment":"wor","project":"p-1"#),
        (READINGS, r#"{"comment":"wor","project"#),
        (READINGS, r#"{"#),
        // With another record written straight onto it.
        (READINGS, r#"{"project":"p-1","comment":"one's wo{"at"#),
        (
            READINGS,
            r#"{"project":"p-1","comment":"one's wo{"project":"p-2","comment":"two's"}"#,
        ),
        (
            READINGS,
            r#"{"project":"p-1","comment":{"project":"p-2","comment":"two's"}"#,
        ),
        (
            READINGS,
            r#"{"project":"p-1","comment":{"at":3,"project":"p-2","comment":"two's"}"#,
        ),
        (
            READINGS,
            r#"{"project":"p-1","list":[{"at":3,"project":"p-2","comment":"two's"}"#,
        ),
        (
            READINGS,
            r#"{"project":"p-1"}{"project":"p-2","comment":"two's"}"#,
        ),
        (
            PHONE,
            r#"{"ack":1,"project":"p-1","x":{"ack":1,"command":{"ask":"tk2","text":"two's"}}"#,
        ),
        (
            NODE,
            r#"{"at":8,"ev":{"agent":"a-1","x":{"at":9,"ev":{"agent":"a-2","text":"two's"}}"#,
        ),
    ] {
        for end in ["", "\n"] {
            let was = format!("{{\"project\":\"p-2\"}}\n{line}{end}");
            assert_eq!(cut_from(path, &was), (was, String::new()), "{line}");
        }
    }
}

#[test]
fn an_event_that_names_its_project_is_that_ones_whichever_agent_it_was() {
    let was =
        "{\"at\":9,\"ev\":{\"agent\":\"a-1\",\"project\":\"p-2\",\"task\":\"two's\"},\"seq\":1}\n";
    assert_eq!(cut_from(NODE, was), (was.into(), String::new()));
}

#[test]
fn a_half_written_review_is_the_projects_only_by_its_own_field_or_its_reviews_name() {
    let d = tempfile::tempdir().unwrap();
    a_mac(d.path());
    let left = |name: &str, bytes: &str| {
        let path = format!("data/reply-reviews/{}.json.7.2.tmp", name.repeat(64));
        put(d.path(), &path, bytes);
        d.path().join("mac").join(path)
    };
    let ours = [
        left("e", r#"{"id": "r", "project": "p-1"}"#),
        left("a", r#"{"id": "r", "verdict": {"reason": "p-2"#),
    ];
    let others = [
        left(
            "f",
            r#"{"id": "r", "verdict": {"reason": "p-1"}, "project": "p-2", "ear"#,
        ),
        left("b", r#"{"id": "r", "verdict": {"reason": "p-1"}, "sent"#),
        left(
            "1",
            r#"{"id": "r", "verdict": {"reason": "p-1", "project": "p-1"}, "sent"#,
        ),
    ];
    let listed: Vec<PathBuf> = listed(d.path()).into_iter().map(|s| s.from).collect();
    assert!(ours.iter().all(|p| listed.contains(p)), "{listed:?}");
    assert!(!others.iter().any(|p| listed.contains(p)), "{listed:?}");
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
    // One after the other in the first joined project's file.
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

#[test]
fn unsent_words_in_every_file_a_joined_project_is_kept_in_go_in_the_image() {
    let (d, keys, disk, _) = stand_ins();
    a_mac(d.path());
    let direct = Place::direct(d.path(), "https://sign-in", "acct-1").unwrap();
    let joined = |from: &str, room: &str, key: &str, unsent: bool| {
        let outbox = match unsent {
            true => json!([{"id": "m", "text": from}]),
            false => json!([]),
        };
        json!({"room": room, "key": key, "outbox": outbox})
    };
    // The project's host moved it from room-old, so an older copy names that room, with its key.
    let ours = [
        ("guest-rooms/room-old.json", "room-2", "k2"),
        ("guest-unopened/room-old.json", "room-old", "k2"),
        ("guest-unopened/2-room-old.json", "room-2", "k2"),
        ("guest.unreadable.json", "room-old", "k2"),
    ];
    // One without a key yet is tied to another only by its room.
    let others = [
        ("guest.json", "room-1", "k1"),
        ("guest-rooms/room-3.json", "room-3", ""),
        ("guest-rooms/room-2-2.json", "room-2", ""),
    ];
    for (from, room, key) in ours.into_iter().chain(others) {
        let words = joined(from, room, key, from != "guest-rooms/room-2-2.json");
        put(d.path(), &format!("data/{from}"), words.to_string());
    }
    let sources = with_roots(d.path(), |r| direct_sources(r, "room-2", Some("room-2"))).unwrap();
    let copied = copy_in(&direct, &keys, &disk, "room-2", &sources).unwrap();
    assert_eq!(copied.files, 4);
    drop(copied);
    for (from, ..) in ours {
        let to = format!("app/guest/room-2/{from}");
        let incoming = direct.at.join("incoming/room-2").join(&to);
        let kept: Value = serde_json::from_slice(&std::fs::read(&incoming).unwrap()).unwrap();
        let words = json!([{"id": "m", "text": from}]);
        assert_eq!(kept, json!({"room": "room-2", "outbox": words}));
        let used = direct.at.join("files").join(to);
        std::fs::create_dir_all(used.parent().unwrap()).unwrap();
        std::fs::rename(incoming, used).unwrap();
    }
    take_out(&direct, &disk, &sources).unwrap();
    let left = |from: &str| -> Value {
        let at = d.path().join("mac/data").join(from);
        serde_json::from_slice(&std::fs::read(at).unwrap()).unwrap()
    };
    for (from, room, key) in ours {
        assert_eq!(left(from), joined(from, room, key, false));
    }
    for (from, room, key) in others {
        let words = joined(from, room, key, from != "guest-rooms/room-2-2.json");
        assert_eq!(left(from), words);
    }
}

#[test]
fn a_joined_project_set_aside_that_doesnt_read_stops_no_copy() {
    let d = tempfile::tempdir().unwrap();
    a_mac(d.path());
    let unsent = || with_roots(d.path(), |r| direct_sources(r, "room-2", Some("room-2")));
    // It names no project, and hosting set it aside because it couldn't be opened.
    put(
        d.path(),
        "data/guest.unreadable.json",
        "{\"room\": \"room-2\", \"out",
    );
    assert!(unsent().is_ok());
    // One Yoke still tries at each launch is an error by name.
    put(d.path(), "data/guest-rooms/room-2.json", "{");
    let why = unsent().unwrap_err();
    let at = d.path().join("mac/data/guest-rooms/room-2.json");
    assert!(
        why.starts_with(&format!("couldn't read {}: ", at.display())),
        "{why}"
    );
}
