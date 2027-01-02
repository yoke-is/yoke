use super::*;
use crate::bridge::tests::Rig;
use crate::store::LOCAL;
use serde_json::{json, Value};
use std::cell::{Cell, RefCell};

const START: &str = "2026-12-28T10:00:00Z";
const CLOSED: &str = "2026-12-28T11:00:00Z";
const HOST: &str = "01HOSTMESSAGE0000000000000";
const ANA: &str = "01ANAMESSAGE00000000000000";

fn at(time: &str) -> u64 {
    epoch_ms(time).unwrap()
}

fn task(id: &str, title: &str, cites: &str, reason: &str) -> Value {
    json!({"id": id, "title": title, "status": "closed", "issue_type": "task",
        "closed_at": CLOSED, "description": format!("Asked for in {cites}."), "close_reason": reason})
}

fn beads(tasks: &[Value]) -> Vec<Bead> {
    serde_json::from_value(json!(tasks)).unwrap()
}

/// GitHub, with one repository unless a reference names another.
struct GitHub {
    latest: RefCell<Option<Latest>>,
    /// The pull requests in what shipped; the rest of those `merged` aren't yet.
    landed: RefCell<Vec<u64>>,
    dropped: Vec<u64>,
    unread: Cell<bool>,
    asked: Cell<usize>,
}

impl GitHub {
    fn new(latest: Option<Latest>, landed: &[u64]) -> GitHub {
        GitHub {
            latest: RefCell::new(latest),
            landed: RefCell::new(landed.to_vec()),
            dropped: Vec::new(),
            unread: Cell::new(false),
            asked: Cell::new(0),
        }
    }
}

impl Source for GitHub {
    fn repo(&self, repo: Option<&str>, _: u64) -> Option<String> {
        Some(repo.unwrap_or("team/app").to_string())
    }
    fn latest(&self, _: &str) -> Option<Latest> {
        self.latest.borrow().clone()
    }
    fn landed(&self, _: &str, number: u64, _: &Latest) -> Option<Landed> {
        self.asked.set(self.asked.get() + 1);
        if self.unread.get() {
            return None;
        }
        Some(if self.dropped.contains(&number) {
            Landed::Dropped
        } else if self.landed.borrow().contains(&number) {
            Landed::Yes
        } else {
            Landed::NotYet
        })
    }
    fn title(&self, _: &str, number: u64) -> Option<String> {
        if number == 98 {
            return Some("Why does export “time out”?".into());
        }
        (number != 99).then(|| format!("Export [CSV] for @everyone, part {number}"))
    }
}

fn release(tag: &str) -> Option<Latest> {
    Some(Latest {
        how: How::Release {
            tag: tag.into(),
            url: format!("https://github.com/team/app/releases/tag/{tag}"),
        },
        at: Some(format!("commit of {tag}")),
    })
}

fn deployed() -> Option<Latest> {
    Some(Latest {
        how: How::Deployed,
        at: Some("commit".into()),
    })
}

fn never_ships() -> Option<Latest> {
    Some(Latest {
        how: How::Merged,
        at: None,
    })
}

struct Room {
    rig: Rig,
    project: Project,
    threads: Threads,
}

impl Room {
    /// A project the host DROdio shares with Ana, who each wrote one message in it.
    fn new() -> Room {
        let rig = Rig::new();
        let project = rig.project(LOCAL, "chef", "/");
        let threads = Threads::new(rig.bridge.store().dir());
        let room = Room {
            rig,
            project,
            threads,
        };
        room.says(
            HOST,
            json!({"name": "DROdio", "role": "host"}),
            "A dark mode, please",
        );
        let ana = json!({"id": "m1", "name": "Ana López", "role": "guest"});
        room.says(ANA, ana, "Can I export this?");
        room
    }

    fn dir(&self) -> &Path {
        self.rig.bridge.store().dir()
    }

    fn says(&self, id: &str, author: Value, text: &str) {
        let line = json!({"type": "sent", "id": id, "at": 1, "text": text, "to": self.project.id,
            "label": "Concierge", "author": author});
        self.add(line);
    }

    fn add(&self, line: Value) {
        let event: Event = serde_json::from_value(line).unwrap();
        self.threads.append(&self.project.id, &[event]).unwrap();
    }

    fn look_at(&self, tasks: &[Value], github: &GitHub, seen: &mut Seen, now: u64) {
        let mac = Mac {
            dir: self.dir(),
            threads: &self.threads,
            host: "DROdio",
            running: &|| true,
        };
        mac.look(&self.project.id, &beads(tasks), github, seen, now)
            .unwrap();
    }

    /// Yoke's posts, each with the message it answers.
    fn posts(&self) -> Vec<(String, String)> {
        (self.threads.load(&self.project.id).unwrap().into_iter())
            .filter_map(|e| match e {
                Event::Posted { text, answers, .. } => Some((answers.unwrap_or_default(), text)),
                _ => None,
            })
            .collect()
    }

    fn once(tasks: &[Value], github: &GitHub) -> Vec<(String, String)> {
        let room = Room::new();
        room.look_at(tasks, github, &mut began(), at(CLOSED));
        room.posts()
    }
}

fn began() -> Seen {
    Seen {
        since: at(START),
        ..Seen::default()
    }
}

#[test]
fn the_host_and_an_invited_person_each_hear_once_in_their_own_thread_when_the_release_is_out() {
    let room = Room::new();
    let tasks = [
        task("p-1", "Dark mode", &format!("msg-{HOST}"), "Merged in #12"),
        task("p-2", "Export as CSV", &format!("msg-{ANA}"), "PR #13"),
    ];
    let github = GitHub::new(release("v1"), &[]);
    let mut seen = began();
    room.look_at(&tasks, &github, &mut seen, at(CLOSED));
    assert_eq!(room.posts(), [], "merged, but in no release yet");
    *github.latest.borrow_mut() = release("v2");
    *github.landed.borrow_mut() = vec![12, 13];
    for _ in 0..3 {
        room.look_at(&tasks, &github, &mut seen, at(CLOSED));
    }
    let post = |to: &str, name: &str, title: &str| {
        (
            to.to_string(),
            format!(
                "@{name}, what you asked for is out in v2: “{title}”.\n\n\
                 [What's new in v2](https://github.com/team/app/releases/tag/v2)"
            ),
        )
    };
    let told = [
        post(HOST, "DROdio", "Dark mode"),
        post(ANA, "Ana-López", "Export as CSV"),
    ];
    assert_eq!(room.posts(), told);
    // The ledger is lost, as when Yoke quits before saving it: the posts themselves say so.
    room.look_at(&tasks, &github, &mut began(), at(CLOSED));
    assert_eq!(room.posts(), told);
    // Reopened and done again in a later release: they were told.
    let mut again = tasks.clone();
    again[0]["closed_at"] = json!("2026-12-28T15:00:00Z");
    *github.latest.borrow_mut() = release("v3");
    room.look_at(&again, &github, &mut seen, at("2026-12-28T16:00:00Z"));
    assert_eq!(room.posts(), told);
}

#[test]
fn a_project_with_no_changelog_describes_what_changed() {
    let tasks = [task(
        "p-1",
        "Export as CSV",
        &format!("msg-{ANA}"),
        "Merged in #12 and #99",
    )];
    let changed = "What changed: \
        [“Export (CSV) for ＠everyone, part 12”](https://github.com/team/app/pull/12) and \
        [the pull request](https://github.com/team/app/pull/99).";
    for (latest, state) in [(deployed(), "live"), (never_ships(), "done and merged")] {
        let posts = Room::once(&tasks, &GitHub::new(latest, &[12, 99]));
        let text =
            format!("@Ana-López, what you asked for is {state}: “Export as CSV”.\n\n{changed}");
        assert_eq!(posts, [(ANA.to_string(), text)]);
    }
}

#[test]
fn nothing_is_said_until_every_pull_request_is_out() {
    let cites = format!("msg-{ANA}");
    let tasks = [task("p-1", "Export", &cites, "#12, then #13")];
    assert_eq!(Room::once(&tasks, &GitHub::new(release("v1"), &[12])), []);
    assert_eq!(Room::once(&tasks, &GitHub::new(None, &[12, 13])), []);
    let unread = GitHub::new(release("v1"), &[12, 13]);
    unread.unread.set(true);
    assert_eq!(Room::once(&tasks, &unread), []);
    // One closed without merging doesn't hold the other back, but it alone ships nothing.
    let mut dropped = GitHub::new(release("v1"), &[13]);
    dropped.dropped = vec![12];
    assert_eq!(Room::once(&tasks, &dropped).len(), 1);
    dropped.dropped = vec![12, 13];
    assert_eq!(Room::once(&tasks, &dropped), []);
}

#[test]
fn only_a_task_done_since_the_first_look_with_a_pull_request_and_a_persons_message_is_told_of() {
    let github = GitHub::new(release("v1"), &[12]);
    let cites = format!("msg-{ANA}");
    let good = task("p-1", "Export", &cites, "#12");
    assert_eq!(Room::once(std::slice::from_ref(&good), &github).len(), 1);
    for (field, value) in [
        ("closed_at", json!("2026-12-28T09:00:00Z")),
        ("closed_at", json!(null)),
        ("status", json!("open")),
        ("close_reason", json!("Not doing this")),
        ("close_reason", json!("Fixed issue #12")),
        ("description", json!("No one asked.")),
        ("description", json!("Asked for in msg-01NOTINTHISCHAT")),
    ] {
        let mut other = good.clone();
        other[field] = value.clone();
        assert_eq!(Room::once(&[other], &github), [], "{field}: {value}");
    }
}

#[test]
fn a_deleted_message_an_agents_and_one_yoke_sent_for_the_host_are_no_ones_ask() {
    let room = Room::new();
    let said = |id: &str, role: &str, unwatched: bool| {
        room.add(json!({"type": "sent", "id": id, "at": 1, "text": "x", "to": room.project.id,
            "label": "Concierge", "author": {"name": "fern", "role": role}, "unwatched": unwatched}));
    };
    said("01AGENT", "agent", false);
    said("01SETUP", "host", true);
    room.add(json!({"type": "cancelled", "id": HOST, "at": 2, "deleted": true}));
    let github = GitHub::new(release("v1"), &[12]);
    let cites = format!("msg-01AGENT, msg-01SETUP and msg-{HOST}");
    let tasks = [task("p-1", "Export", &cites, "#12")];
    let mut seen = began();
    room.look_at(&tasks, &github, &mut seen, at(CLOSED));
    assert_eq!(room.posts(), []);
    assert_eq!(github.asked.get(), 0, "GitHub isn't asked about it");
    assert!(seen.settled.contains_key("p-1"));
}

#[test]
fn a_message_written_to_another_person_is_an_ask_like_any_other() {
    let room = Room::new();
    let ana = json!({"id": "m1", "name": "Ana López", "role": "guest"});
    room.add(
        json!({"type": "sent", "id": "01TOPEOPLE", "at": 1, "text": "@DROdio can I export this?",
        "to": room.project.id, "label": "Concierge", "author": ana, "unwatched": true}),
    );
    let tasks = [task("p-1", "Export", "msg-01TOPEOPLE", "#12")];
    let github = GitHub::new(release("v1"), &[12]);
    room.look_at(&tasks, &github, &mut began(), at(CLOSED));
    assert_eq!(room.posts()[0].0, "01TOPEOPLE");
}

#[test]
fn a_task_that_cites_several_messages_tells_each_person_once() {
    let room = Room::new();
    room.says(
        "01HOSTAGAIN",
        json!({"name": "DROdio", "role": "host"}),
        "And soon",
    );
    let cites = format!("msg-{HOST}, msg-01HOSTAGAIN and msg-{ANA}");
    let tasks = [task("p-1", "Export", &cites, "#12")];
    let github = GitHub::new(release("v1"), &[12]);
    room.look_at(&tasks, &github, &mut began(), at(CLOSED));
    let to: Vec<String> = room.posts().into_iter().map(|(to, _)| to).collect();
    assert_eq!(to, [HOST, ANA]);
}

#[test]
fn tasks_one_message_asked_for_that_ship_together_share_a_post_and_a_later_one_gets_its_own() {
    let room = Room::new();
    let cites = format!("msg-{ANA}");
    let tasks = [
        task("p-1", "Export", &cites, "#1"),
        task("p-2", "Import", &cites, "#2"),
        task("p-3", "Print", &cites, "#3"),
    ];
    let github = GitHub::new(release("v1"), &[1, 2]);
    let mut seen = began();
    room.look_at(&tasks, &github, &mut seen, at(CLOSED));
    *github.latest.borrow_mut() = release("v2");
    github.landed.borrow_mut().push(3);
    room.look_at(&tasks, &github, &mut seen, at(CLOSED));
    // Each of the three is known from the names of the posts alone.
    room.look_at(&tasks, &github, &mut began(), at(CLOSED));
    let texts: Vec<String> = room.posts().into_iter().map(|(_, text)| text).collect();
    assert_eq!(
        texts,
        [
            "@Ana-López, what you asked for is out in v1:\n\n- “Export”.\n- “Import”.\n\n\
             [What's new in v1](https://github.com/team/app/releases/tag/v1)",
            "@Ana-López, what you asked for is out in v2: “Print”.\n\n\
             [What's new in v2](https://github.com/team/app/releases/tag/v2)",
        ]
    );
}

#[test]
fn an_epic_is_told_of_by_its_tasks_pull_requests_unless_a_task_answers_the_same_message() {
    let cites = format!("msg-{ANA}");
    let mut epic = task("p-1", "Exports", &cites, "All done");
    epic["issue_type"] = json!("epic");
    let mut child = task("p-2", "CSV", "no message", "#12");
    child["parent"] = json!("p-1");
    let github = GitHub::new(release("v1"), &[12]);
    let posts = Room::once(&[epic.clone(), child.clone()], &github);
    assert_eq!(posts.len(), 1);
    assert!(posts[0].1.contains("“Exports”"), "{posts:?}");
    child["description"] = json!(cites);
    let posts = Room::once(&[epic, child], &github);
    assert_eq!(posts.len(), 1);
    let text = &posts[0].1;
    assert!(
        text.contains("“CSV”") && !text.contains("“Exports”"),
        "{text}"
    );
}

#[test]
fn an_epic_is_told_of_when_the_task_that_cites_its_message_cant_be() {
    let cites = format!("msg-{ANA}");
    let mut epic = task("p-1", "Exports", &cites, "All done");
    epic["issue_type"] = json!("epic");
    let mut built = task("p-2", "CSV", "no message", "#12");
    let mut asked = task("p-3", "Pick a format", &cites, "#11");
    built["parent"] = json!("p-1");
    asked["parent"] = json!("p-1");
    let github = GitHub::new(release("v1"), &[11, 12]);
    let told = |asked: &Value| {
        let posts = Room::once(&[epic.clone(), built.clone(), asked.clone()], &github);
        assert_eq!(posts.len(), 1);
        posts[0].1.lines().next().unwrap().to_string()
    };
    assert!(told(&asked).ends_with("“Pick a format”."));
    for (field, value) in [
        ("close_reason", json!("Done")),
        ("closed_at", json!("2026-12-28T09:00:00Z")),
        ("status", json!("open")),
    ] {
        let mut other = asked.clone();
        other[field] = value;
        assert!(told(&other).ends_with("“Exports”."), "{field}");
    }
    // An epic inside it is told of by its own tasks' pull requests, so it can be.
    asked["issue_type"] = json!("epic");
    asked["close_reason"] = json!("All done");
    assert!(told(&asked).ends_with("“Exports”."), "it has no tasks");
    built["parent"] = json!("p-3");
    let posts = Room::once(&[epic, built, asked], &github);
    assert_eq!(posts.len(), 1);
    let first = posts[0].1.lines().next().unwrap();
    assert!(first.ends_with("“Pick a format”."), "{posts:?}");
}

#[test]
fn an_epic_leaves_a_message_to_its_task_however_long_ago_that_was_told_of() {
    let room = Room::new();
    let cites = format!("msg-{ANA}");
    let mut epic = task("p-1", "Exports", &cites, "All done");
    epic["issue_type"] = json!("epic");
    epic["closed_at"] = json!("2026-12-28T12:00:00Z");
    let mut child = task("p-2", "CSV", &cites, "#12");
    child["parent"] = json!("p-1");
    let github = GitHub::new(release("v1"), &[12]);
    let mut seen = began();
    let tasks = [epic, child];
    room.look_at(&tasks, &github, &mut seen, at("2026-12-28T12:00:00Z"));
    room.look_at(&tasks, &github, &mut seen, at(CLOSED) + WAIT_MS + 1);
    assert_eq!(room.posts().len(), 1);
}

#[test]
fn a_task_that_isnt_out_is_asked_about_again_only_once_something_ships() {
    let room = Room::new();
    let tasks = [task("p-1", "Export", &format!("msg-{ANA}"), "#12")];
    let mut seen = began();
    let now = at(CLOSED);
    let github = GitHub::new(release("v1"), &[]);
    for minutes in [0, 5, 600] {
        room.look_at(&tasks, &github, &mut seen, now + minutes * 60_000);
    }
    assert_eq!(github.asked.get(), 1);
    *github.latest.borrow_mut() = release("v2");
    room.look_at(&tasks, &github, &mut seen, now);
    assert_eq!(github.asked.get(), 2);
    // Nothing marks when a repository that makes no releases ships, so time does.
    let github = GitHub::new(never_ships(), &[]);
    for minutes in [0, 5, 20] {
        room.look_at(&tasks, &github, &mut seen, now + minutes * 60_000);
    }
    assert_eq!(github.asked.get(), 2);
    // Nor is an answer GitHub didn't give one.
    let github = GitHub::new(release("v3"), &[]);
    github.unread.set(true);
    room.look_at(&tasks, &github, &mut seen, now);
    github.unread.set(false);
    github.landed.borrow_mut().push(12);
    room.look_at(&tasks, &github, &mut seen, now + AGAIN_MS);
    assert_eq!(room.posts().len(), 1);
}

#[test]
fn the_post_is_in_the_private_channel_its_message_is_in() {
    let room = Room::new();
    let id = &room.project.id;
    let people = Some(vec!["m1".to_string()]);
    let (plans, _) = crate::channels::add(room.dir(), id, "Plans", None, people, "DROdio").unwrap();
    crate::channels::place(room.dir(), id, ANA, &plans.id).unwrap();
    let tasks = [
        task("p-1", "Export", &format!("msg-{ANA}"), "#12"),
        task("p-2", "Dark mode", &format!("msg-{HOST}"), "#12"),
    ];
    let github = GitHub::new(release("v1"), &[12]);
    room.look_at(&tasks, &github, &mut began(), at(CLOSED));
    let view = crate::channels::view(room.dir(), id).unwrap();
    let events = room.threads.load(id).unwrap();
    let places: Vec<_> = (events.iter())
        .filter_map(|e| match e {
            Event::Posted { answers, .. } => Some((
                answers.as_deref().unwrap(),
                crate::channels::added_of(&view, e).map(|c| c.name.as_str()),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(places, [(ANA, Some("Plans")), (HOST, None)]);
}

#[test]
fn the_post_is_for_who_could_read_the_message_whoever_the_channel_is_for_by_then() {
    // Opened to everyone since, or opened and then private for someone else.
    for next in [None, Some(vec!["m2".to_string()])] {
        let room = Room::new();
        let (dir, id) = (room.dir(), &room.project.id);
        let people = Some(vec!["m1".to_string()]);
        let (plans, _) = crate::channels::add(dir, id, "Plans", None, people, "DROdio").unwrap();
        crate::channels::place(dir, id, "01PRIVATE", &plans.id).unwrap();
        let ana = json!({"id": "m1", "name": "Ana", "role": "guest"});
        room.says("01PRIVATE", ana, "Export as CSV?");
        // Who each message about it is for, besides the host; none for everyone.
        let readers = || {
            let view = crate::channels::view(dir, id).unwrap();
            let events = room.threads.load(id).unwrap();
            let written = crate::channels::written(dir, id).unwrap();
            let written = written.through(&view, &events);
            let about = |e: &Event| match e {
                Event::Sent { id, .. } => id == "01PRIVATE",
                e => matches!(e, Event::Posted { .. }),
            };
            (events.iter().enumerate())
                .filter(|(_, e)| about(e))
                .map(|(at, _)| {
                    crate::channels::private_at(&view, &written, &events, at)
                        .map(|s| s.people.to_vec())
                })
                .collect::<Vec<_>>()
        };
        let ana = Some(vec!["m1".to_string()]);
        assert_eq!(readers(), std::slice::from_ref(&ana));
        crate::channels::set_people(dir, id, &plans.id, None, "DROdio").unwrap();
        if next.is_some() {
            crate::channels::set_people(dir, id, &plans.id, next, "DROdio").unwrap();
        }
        let tasks = [task("p-1", "Export", "msg-01PRIVATE", "#12")];
        let github = GitHub::new(release("v1"), &[12]);
        room.look_at(&tasks, &github, &mut began(), at(CLOSED));
        assert_eq!(readers(), [ana.clone(), ana]);
    }
}

#[test]
fn the_post_goes_with_its_moved_thread_and_one_written_in_private_keeps_the_thread_there() {
    let room = Room::new();
    let (dir, id) = (room.dir(), &room.project.id);
    let (launch, _) = crate::channels::add(dir, id, "Launch", None, None, "DROdio").unwrap();
    let go = |to: &str| room.threads.move_thread(id, ANA, to, "DROdio", &[]);
    let told = |task_id: &str, number: u64| {
        let cites = format!("msg-{ANA}");
        let tasks = [task(task_id, "Export", &cites, &format!("#{number}"))];
        let github = GitHub::new(release("v1"), &[number]);
        room.look_at(&tasks, &github, &mut began(), at(CLOSED));
    };
    // Where the message and each post about it is.
    let places = || {
        let placed = crate::channels::view(dir, id).unwrap().placed;
        (room.threads.load(id).unwrap().iter())
            .filter_map(|e| match e {
                Event::Sent { id, .. } if id == ANA => Some(id),
                Event::Posted { id, .. } => Some(id),
                _ => None,
            })
            .map(|m| placed.get(m).cloned())
            .collect::<Vec<_>>()
    };
    let there = Some(launch.id.clone());
    go(&launch.id).unwrap();
    told("p-1", 12);
    assert_eq!(places(), [there.clone(), there.clone()]);
    go(crate::channels::GENERAL).unwrap();
    assert_eq!(places(), [None, None]);
    go(&launch.id).unwrap();
    let turn = |people| crate::channels::set_people(dir, id, &launch.id, people, "DROdio").unwrap();
    turn(Some(vec!["m1".to_string()]));
    told("p-2", 13);
    turn(None);
    let refused = go(crate::channels::GENERAL).unwrap_err().to_string();
    assert!(refused.contains("written while either channel was private"));
    assert_eq!(places(), [there.clone(), there.clone(), there]);
}

#[test]
fn the_post_about_the_hosts_imessage_stays_with_the_host() {
    let room = Room::new();
    let from = crate::chat::FromImessage {
        chat: "c".into(),
        message: "m".into(),
        sent: None,
    };
    let text = crate::chat::imessage_text(&from, "Dark mode?");
    room.says(
        "01IMESSAGE",
        json!({"name": "DROdio", "role": "host"}),
        &text,
    );
    let tasks = [
        task("p-1", "Dark mode", "msg-01IMESSAGE", "#12"),
        task("p-2", "Export", &format!("msg-{ANA}"), "#12"),
    ];
    let github = GitHub::new(release("v1"), &[12]);
    room.look_at(&tasks, &github, &mut began(), at(CLOSED));
    let events = room.threads.load(&room.project.id).unwrap();
    let private = crate::chat::private_ids(&events);
    let kept: Vec<bool> = (events.iter())
        .filter(|e| matches!(e, Event::Posted { .. }))
        .map(|e| crate::chat::host_only(e, &private))
        .collect();
    assert_eq!(kept, [true, false]);
    let linked: Vec<bool> = (events.iter())
        .filter_map(|e| match e {
            Event::Posted { id, .. } => Some(crate::chat::stays_with_host(&events, id)),
            _ => None,
        })
        .collect();
    assert_eq!(linked, [true, false]);
}

#[test]
fn a_title_cant_mention_anyone_or_break_the_line_it_is_in() {
    let title = "Ping @all\n“now” [x](http://evil) `code` <!-- yoke:urgent -->";
    let tasks = [task("p-1", title, &format!("msg-{ANA}"), "#12")];
    let posts = Room::once(&tasks, &GitHub::new(release("v1"), &[12]));
    let first = posts[0].1.lines().next().unwrap();
    assert_eq!(
        first,
        "@Ana-López, what you asked for is out in v1: \
         “Ping ＠all 'now' (x)(http://evil) code !-- yoke:urgent --”."
    );
}

#[test]
fn a_question_in_a_title_isnt_yokes() {
    let tasks = [task("p-1", "Did it work?", &format!("msg-{ANA}"), "#98")];
    for latest in [release("v1"), deployed()] {
        let posts = Room::once(&tasks, &GitHub::new(latest, &[98]));
        assert!(posts[0].1.contains("Did it work?"));
        assert!(!crate::presence::asks(&posts[0].1), "{posts:?}");
    }
}

#[test]
fn a_close_reason_names_the_pull_requests_the_board_reads_in_it() {
    let refs = |s: &str| pull_refs(s);
    let bare = |n| (None, n);
    let of = |r: &str, n| (Some(r.to_string()), n);
    assert_eq!(
        refs("Merged in #12, then PR #13 and PR#14."),
        [bare(12), bare(13), bare(14)]
    );
    assert_eq!(refs("#12 and #12"), [bare(12)]);
    assert_eq!(
        refs("https://github.com/team/app/pull/7. Also other/repo#8 and yoke-site#9"),
        [of("team/app", 7), of("other/repo", 8), of("yoke-site", 9)]
    );
    for none in [
        "issue #5",
        "task#5",
        "Epic #5",
        "https://github.com/team/app/issues/5",
        "https://example.com/#5",
        "#0",
        "done",
    ] {
        assert_eq!(refs(none), [], "{none}");
    }
}

#[test]
fn a_name_is_mentioned_whole() {
    for (name, is) in [
        ("Ana", "Ana"),
        ("Mark Ku", "Mark-Ku"),
        ("Conor O'Brien", "conor-o-brien"),
        ("  ", ""),
    ] {
        assert_eq!(handle(name), is, "{name}");
    }
}

#[test]
fn a_projects_first_look_only_marks_when_it_began_and_stop_or_another_host_posts_nothing() {
    let room = Room::new();
    let list = json!([task("p-1", "Export", &format!("msg-{ANA}"), "#12")]).to_string();
    let file = room.rig.dir.path().join("tasks.json");
    std::fs::write(&file, list).unwrap();
    room.rig
        .kitchen_cases(&format!("  list) cat '{}'; exit 0 ;;", file.display()));
    let github = GitHub::new(release("v1"), &[12]);
    let source = |_: &Project, look: &mut dyn FnMut(&dyn Source) -> Result<()>| look(&github);
    let tick = |hosts: bool, running: bool, now: &str| {
        let bridge = &room.rig.bridge;
        tick_with(
            bridge,
            &room.threads,
            &|_| hosts,
            &|| running,
            &source,
            at(now),
        )
        .unwrap();
        room.posts().len()
    };
    assert_eq!(tick(false, true, START), 0);
    assert_eq!(tick(true, false, START), 0);
    assert!(!room.dir().join(FILE).exists());
    assert_eq!(tick(true, true, START), 0);
    let ledger: Ledger = read_json(&room.dir().join(FILE)).unwrap().unwrap();
    assert_eq!(ledger[&room.project.id], began());
    assert_eq!(tick(true, false, CLOSED), 0);
    assert_eq!(tick(false, true, CLOSED), 0);
    assert_eq!(tick(true, true, CLOSED), 1);
    assert_eq!(tick(true, true, CLOSED), 1);
}
