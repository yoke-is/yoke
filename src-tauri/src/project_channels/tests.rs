use super::*;
use crate::chat::Threads;
use crate::project_chat::sync;
use crate::project_chat::tests::{
    always, host_message, moved, notices, reply, texts, Log, ASKED, PROJECT,
};

fn some(who: &[&str]) -> Option<Vec<String>> {
    Some(who.iter().map(|w| w.to_string()).collect())
}

/// Channel `id`'s adding to the server is asked for and answered: it is c-0 there.
fn put_on_server(dir: &Path, id: &str) {
    let (_, asked) = channels::asked_as(dir, PROJECT, id, None).unwrap().unwrap();
    channels::now_on_server(dir, PROJECT, id, &asked, "c-0").unwrap();
}

/// The project's channels as this Mac has them, without General.
fn here(dir: &Path) -> Vec<Channel> {
    channels::view(dir, PROJECT).unwrap().channels[1..].to_vec()
}

#[test]
fn a_channel_from_before_the_move_goes_to_the_server_with_what_is_said_in_it_after() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    // Someone who has left the project since isn't let in again by its channel.
    let people = some(&["user_web", "user_left"]);
    let agents = some(&["ada"]);
    let (secret, _) = channels::add(d, PROJECT, "Secret", agents, people, "Hana").unwrap();
    channels::add(d, PROJECT, "Quiet", None, None, "Hana").unwrap();
    channels::place(d, PROJECT, ASKED, &secret.id).unwrap();
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "between us", Some("ada")),
                reply(ASKED, "r1.md", "understood"),
            ],
        )
        .unwrap();
    let log = Log::new();
    let place = sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!((place.not_posted, place.not_shown), (vec![], vec![]));
    assert_eq!(
        *log.channels.borrow(),
        [
            json!({"id": "c-0", "name": "Secret", "agents": ["ada"], "people": ["user_web"]}),
            json!({"id": "c-1", "name": "Quiet", "agents": null, "people": null}),
        ]
    );
    let said: Vec<Value> = (log.posted.borrow().iter())
        .map(|p| p["channel"].clone())
        .collect();
    assert_eq!(said, ["c-0", "c-0"]);
    // It keeps its id here, so a window with it open stays in it.
    assert_eq!(here(d)[0].id, secret.id);
    assert_eq!(here(d)[0].people, some(&["user_web"]));

    // What someone else says there is shown in it here.
    log.say(
        "user_web",
        None,
        "c-0",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "yes"}),
    );
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(texts(&threads), ["between us", "understood", "yes"]);
    let placed = channels::view(d, PROJECT).unwrap().placed;
    assert_eq!(placed["s-01WEBMESSAGE00000000000001"], secret.id);
    assert_eq!(log.channels.borrow().len(), 2);
}

#[test]
fn a_channel_whose_answer_was_lost_is_added_once_and_its_messages_wait_for_it() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let (secret, _) = channels::add(d, PROJECT, "Secret", None, some(&[]), "Hana").unwrap();
    channels::place(d, PROJECT, ASKED, &secret.id).unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "private", None)])
        .unwrap();
    let log = Log::new();
    log.lose_answer.set(true);
    sync(d, &threads, PROJECT, &log, &always).unwrap_err();
    assert!(log.posted.borrow().is_empty());
    assert!(notices(&threads).is_empty());
    refresh(d, PROJECT, &log, &always).unwrap();
    assert_eq!(log.channels.borrow().len(), 1);
    assert_eq!(here(d).len(), 1);
}

#[test]
fn what_others_do_to_channels_on_the_server_shows_here() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let log = Log::new();
    let web = |method, path: &str, body| log.ask(method, path, Some(body)).unwrap();
    web(
        "POST",
        "/channels",
        json!({"name": "Plans", "people": ["user_web", "user_eve"]}),
    );
    log.say(
        "user_web",
        None,
        "c-0",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "plan"}),
    );
    let place = sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert!(place.not_shown.is_empty());
    let plans = &here(d)[0];
    assert_eq!((plans.id.as_str(), plans.name.as_str()), ("c-0", "Plans"));
    assert_eq!(plans.people, some(&["user_web", "user_eve"]));
    assert_eq!(
        channels::view(d, PROJECT).unwrap().placed["s-01WEBMESSAGE00000000000001"],
        "c-0"
    );

    web(
        "PATCH",
        "/channels/c-0",
        json!({"agents": ["ada"], "people": ["user_web"]}),
    );
    web("POST", "/channels", json!({"name": "Brief"}));
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(here(d)[0].people, some(&["user_web"]));
    assert_eq!(here(d)[0].agents, some(&["ada"]));
    assert_eq!(here(d)[1].name, "Brief");
    web("DELETE", &format!("/channels/{}", here(d)[1].id), json!({}));
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(here(d).len(), 1);

    // One added here isn't missed once someone else removed it.
    let (own, _) = add(d, PROJECT, Some(&log), "Own", None, None, "Hana").unwrap();
    web("DELETE", &format!("/channels/{}", own.id), json!({}));
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(here(d).len(), 1);
    assert!(!channels::behind_log(d, PROJECT, &channels::view(d, PROJECT).unwrap()).unwrap());

    // Someone taken out of the project leaves its channels with no `channel` event of its own.
    log.channels.borrow_mut()[0]["people"] = json!([]);
    log.raw(json!({"at": 1, "by": "server", "kind": "member", "ref": "user_web", "data": {"role": null}}));
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(here(d)[0].people, some(&[]));
}

#[test]
fn a_channel_gone_from_the_server_keeps_its_messages_out_of_general() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Secret", None, some(&[]), "Hana").unwrap();
    channels::place(d, PROJECT, ASKED, &c.id).unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "private", None)])
        .unwrap();
    log.channels.borrow_mut().clear();
    // Signed in as someone the server doesn't list every private channel: it may still be there.
    *log.signed_in.borrow_mut() = "user_web".into();
    *log.refuse.borrow_mut() = Some("no_channel");
    let place = sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(place.not_posted.len(), 1);
    assert_eq!(log.posted.borrow()[0]["channel"], "c-0");
    assert_eq!(here(d).len(), 1);
}

#[test]
fn the_hosts_changes_are_made_on_the_server_first() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let on = Some(&log as &dyn Server);
    let (c, view) = add(d, PROJECT, on, "#Plans", some(&["ada"]), None, "Hana").unwrap();
    assert_eq!((c.id.as_str(), view.channels.len()), ("c-0", 2));
    let agents = set_agents(d, PROJECT, on, &c.id, some(&["ada", "bo"]), "Hana").unwrap();
    assert_eq!(agents.1, some(&["ada"]));
    let people = set_people(d, PROJECT, on, &c.id, some(&["user_web"]), "Hana").unwrap();
    assert_eq!(people.1, None);
    let there =
        json!({"id": "c-0", "name": "Plans", "agents": ["ada", "bo"], "people": ["user_web"]});
    assert_eq!(*log.channels.borrow(), [there]);
    assert_eq!(here(d)[0].people, some(&["user_web"]));

    // Refused there, nothing changes here, and the host is told why in words.
    let why = set_people(d, PROJECT, on, &c.id, None, "Hana")
        .unwrap_err()
        .to_string();
    assert!(why.contains("it stays private"), "{why}");
    assert_eq!(here(d)[0].people, some(&["user_web"]));
    log.down.set(true);
    add(d, PROJECT, on, "Brief", None, None, "Hana").unwrap_err();
    set_agents(d, PROJECT, on, &c.id, None, "Hana").unwrap_err();
    remove(d, PROJECT, on, &c.id, "Hana").unwrap_err();
    assert_eq!(
        (here(d).len(), here(d)[0].agents.clone()),
        (1, some(&["ada", "bo"]))
    );
    log.down.set(false);

    // Undo of the add: once anything is said in it, here or there, it stays.
    channels::place(d, PROJECT, ASKED, &c.id).unwrap();
    let why = remove(d, PROJECT, on, &c.id, "Hana")
        .unwrap_err()
        .to_string();
    assert!(why.contains("Messages were sent"), "{why}");
    let (brief, _) = add(d, PROJECT, on, "Brief", None, None, "Hana").unwrap();
    log.say(
        "user_web",
        None,
        &brief.id,
        json!({"id": "01WEBMESSAGE00000000000001", "text": "hi"}),
    );
    remove(d, PROJECT, on, &brief.id, "Hana").unwrap_err();
    // Deleted since, it was still said: an agent that took it can still finish.
    let gone = "/messages/01WEBMESSAGE00000000000001";
    log.ask("DELETE", gone, Some(json!({}))).unwrap();
    let why = remove(d, PROJECT, on, &brief.id, "Hana")
        .unwrap_err()
        .to_string();
    assert!(why.contains("Messages were sent"), "{why}");
    let (unused, _) = add(d, PROJECT, on, "Unused", None, None, "Hana").unwrap();
    remove(d, PROJECT, on, &unused.id, "Hana").unwrap();
    assert_eq!((here(d).len(), log.channels.borrow().len()), (2, 2));
}

#[test]
fn changing_a_channel_from_before_the_move_changes_the_servers() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let (c, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    let log = Log::new();
    set_people(d, PROJECT, Some(&log), &c.id, some(&["user_web"]), "Hana").unwrap();
    let there = json!({"id": "c-0", "name": "Plans", "agents": null, "people": ["user_web"]});
    assert_eq!(*log.channels.borrow(), [there]);
    assert_eq!(here(d)[0].id, c.id);
}

#[test]
fn the_window_is_told_when_a_projects_channels_change_and_only_then() {
    let rig = crate::bridge::tests::Rig::new();
    let d = rig.dir.path();
    let folder = d.join("project");
    std::fs::create_dir_all(folder.join(".beads")).unwrap();
    std::fs::write(
        folder.join(".beads/config.yaml"),
        crate::project_tasks::LOCK,
    )
    .unwrap();
    let project = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
    assert!(crate::bd_mirror::kept_here(&project));
    struct Shared(std::rc::Rc<Log>);
    impl Server for Shared {
        fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
            self.0.ask(m, p, b)
        }
    }
    let log = std::rc::Rc::new(Log::new());
    let threads = Threads::new(d);
    let told = std::cell::RefCell::new(Vec::new());
    let pass = || {
        crate::project_chat::tick_with(
            d,
            &threads,
            std::slice::from_ref(&project),
            &|_| true,
            &always,
            &|_| Ok(Box::new(Shared(log.clone())) as Box<dyn Server>),
            &|id| told.borrow_mut().push(id.to_string()),
        );
        told.take()
    };
    // The first pass is when the project's channels become its server's.
    assert_eq!(pass(), [project.id.as_str()]);
    assert!(pass().is_empty());
    log.ask("POST", "/channels", Some(json!({"name": "Plans"})))
        .unwrap();
    assert_eq!(pass(), [project.id.as_str()]);
    assert!(pass().is_empty());
    // A message placed in one moves out of General, so the window reads that too.
    log.say(
        "user_web",
        None,
        "c-0",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "hi"}),
    );
    assert_eq!(pass(), [project.id.as_str()]);
}

#[test]
fn a_project_not_moved_keeps_its_channels_here() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let (c, _) = add(d, PROJECT, None, "Plans", None, None, "Hana").unwrap();
    set_people(d, PROJECT, None, &c.id, some(&["m1"]), "Hana").unwrap();
    assert_eq!(here(d)[0].people, some(&["m1"]));
    remove(d, PROJECT, None, &c.id, "Hana").unwrap();
    assert!(here(d).is_empty());
}

/// A server whose adding of a channel is refused with `code`, `times` times.
struct Refusing<'a> {
    log: &'a Log,
    code: &'static str,
    times: std::cell::Cell<usize>,
    asked: std::cell::RefCell<Vec<String>>,
}

impl Server for Refusing<'_> {
    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        if (m, p) == ("POST", "/channels") {
            let id = b.as_ref().unwrap()["id"].as_str().unwrap_or_default();
            self.asked.borrow_mut().push(id.into());
            if self.times.get() > 0 {
                self.times.set(self.times.get() - 1);
                return Err(Refusal {
                    code: Some(self.code.into()),
                    why: self.code.into(),
                });
            }
        }
        self.log.ask(m, p, b)
    }
}

fn refusing<'a>(log: &'a Log, code: &'static str, times: usize) -> Refusing<'a> {
    Refusing {
        log,
        code,
        times: std::cell::Cell::new(times),
        asked: std::cell::RefCell::default(),
    }
}

#[test]
fn someone_who_used_a_channels_id_first_doesnt_hold_up_the_chat() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let (c, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "in General", None)])
        .unwrap();
    let log = Log::new();
    let server = refusing(&log, "id_used", 1);
    sync(d, &threads, PROJECT, &server, &always).unwrap();
    let asked = server.asked.take();
    assert_eq!(asked.len(), 2);
    assert!(!asked.contains(&c.id), "the room's people know that id");
    assert_ne!(asked[0], asked[1]);
    assert_eq!(log.channels.borrow().len(), 1);
    assert_eq!(log.posted.borrow().len(), 1);
}

#[test]
fn a_channel_the_server_wont_take_is_asked_about_once_and_can_be_removed_here() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let (c, _) = channels::add(d, PROJECT, "Rockets", None, None, "Hana").unwrap();
    let log = Log::new();
    let server = refusing(&log, "bad_name", 99);
    for _ in 0..3 {
        sync(d, &threads, PROJECT, &server, &always).unwrap();
    }
    assert_eq!(server.asked.borrow().len(), 1);
    set_people(d, PROJECT, Some(&server), &c.id, some(&[]), "Hana").unwrap_err();
    remove(d, PROJECT, Some(&server), &c.id, "Hana").unwrap();
    assert!(here(d).is_empty());
}

#[test]
fn an_answer_said_in_another_channel_leaves_the_question_in_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let log = Log::new();
    for (name, people) in [
        ("Private", json!(["user_web", "user_eve"])),
        ("Open", json!(null)),
    ] {
        let body = json!({"name": name, "people": people});
        log.ask("POST", "/channels", Some(body)).unwrap();
    }
    let (ask, answer) = ("01WEBMESSAGE00000000000001", "01WEBMESSAGE00000000000002");
    let to_bo = json!({"id": ask, "text": "secret?", "to": {"member": "user_eve", "agent": "bo"}});
    log.say("user_web", None, "c-0", to_bo);
    log.say(
        "user_eve",
        Some("bo"),
        "c-1",
        json!({"id": answer, "text": "yes", "re": ask}),
    );
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    let placed = channels::view(d, PROJECT).unwrap().placed;
    assert_eq!(placed[&format!("s-{ask}")], "c-0");
    assert_eq!(placed[&format!("s-{answer}")], "c-1");
}

#[test]
fn no_channel_changes_while_the_folder_that_says_the_project_moved_cant_be_read() {
    let rig = crate::bridge::tests::Rig::new();
    let d = rig.dir.path();
    let project = rig.project(
        crate::store::LOCAL,
        "chef",
        d.join("away").to_str().unwrap(),
    );
    assert!(server_of(d, &project).unwrap().is_none(), "never moved");
    let log = Log::new();
    add(d, &project.id, Some(&log), "Plans", None, None, "Hana").unwrap();
    assert!(server_of(d, &project).is_err());
}

#[test]
fn a_channel_changed_while_the_project_moves_stays_here_until_the_move_finished() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let threads = Threads::new(d);
    let log = Log::new();
    let server = || {
        let there = holds_channels(d, PROJECT, &log).unwrap();
        there.then_some(&log as &dyn Server)
    };
    channels::add(d, PROJECT, "Quiet", None, None, "Hana").unwrap();
    log.importing.set(true);
    let ada = some(&["user_web"]);
    let (plans, _) = add(d, PROJECT, server(), "Plans", None, None, "Hana").unwrap();
    set_people(d, PROJECT, server(), &plans.id, ada.clone(), "Hana").unwrap();
    // The move may yet fail, so nothing of the project's channels is there, or said to be.
    assert_eq!(*log.channels.borrow(), Vec::<Value>::new());
    assert!(!channels::any_there(d, PROJECT).unwrap());
    // Out of reach, it can't say: nothing is changed.
    log.down.set(true);
    assert!(holds_channels(d, PROJECT, &log).is_err());
    log.down.set(false);

    log.importing.set(false);
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    let there: Vec<Value> = (log.channels.borrow().iter())
        .map(|c| json!([c["name"], c["people"]]))
        .collect();
    assert_eq!(
        there,
        [json!(["Quiet", null]), json!(["Plans", ["user_web"]])]
    );
    set_people(d, PROJECT, server(), &plans.id, some(&[]), "Hana").unwrap();
    assert_eq!(log.channels.borrow()[1]["people"], json!([]));
}

#[test]
fn a_list_read_before_the_hosts_change_doesnt_undo_it() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    /// The host makes the channel private while its list is on the way.
    struct Meanwhile<'a>(&'a Log, &'a Path, &'a str, std::cell::Cell<bool>);
    impl Server for Meanwhile<'_> {
        fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
            let said = self.0.ask(m, p, b);
            if (m, p) == ("GET", "/channels") && !self.3.replace(true) {
                set_people(self.1, PROJECT, Some(self.0), self.2, some(&[]), "Hana").unwrap();
                // Read in between, it would show here as open.
                assert_eq!(here(self.1)[0].people, some(&[]));
            }
            said
        }
    }
    let known = channels::known(d, PROJECT).unwrap();
    let server = Meanwhile(&log, d, &c.id, Default::default());
    refresh(d, PROJECT, &server, &always).unwrap();
    assert_eq!(here(d)[0].people, some(&[]));
    let stale = Listed {
        id: c.id.clone(),
        name: "Plans".into(),
        agents: None,
        people: None,
    };
    let took = channels::take(d, PROJECT, &known, &[stale], true).unwrap();
    assert_eq!(took, Took::Stale);
    assert_eq!(here(d)[0].people, some(&[]));
}

/// The host does `then` while the first channel is being added.
struct During<'a> {
    log: &'a Log,
    then: std::cell::RefCell<Option<Box<dyn FnOnce() + 'a>>>,
}

impl Server for During<'_> {
    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        let said = self.log.ask(m, p, b);
        if (m, p) == ("POST", "/channels") {
            if let Some(then) = self.then.take() {
                then();
            }
        }
        said
    }
}

#[test]
fn what_the_host_does_to_a_channel_while_others_are_added_holds() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let add = |name| {
        let made = channels::add(d, PROJECT, name, None, None, "Hana").unwrap();
        made.0.id
    };
    add("First");
    let (plans, old) = (add("Plans"), add("Old"));
    let host = || {
        set_people(d, PROJECT, Some(&log), &plans, some(&["user_web"]), "Hana").unwrap();
        remove(d, PROJECT, Some(&log), &old, "Hana").unwrap();
    };
    let server = During {
        log: &log,
        then: std::cell::RefCell::new(Some(Box::new(host))),
    };
    refresh(d, PROJECT, &server, &always).unwrap();
    let there: Vec<(Value, Value)> = (log.channels.borrow().iter())
        .map(|c| (c["name"].clone(), c["people"].clone()))
        .collect();
    assert_eq!(
        there,
        [
            (json!("First"), json!(null)),
            (json!("Plans"), json!(["user_web"]))
        ]
    );
    let names: Vec<String> = here(d).into_iter().map(|c| c.name).collect();
    assert_eq!(names, ["First", "Plans"]);
    assert_eq!(here(d)[1].people, some(&["user_web"]));
}

#[test]
fn a_channel_asked_for_twice_at_once_is_added_once() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let (c, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    let asked = |used: Option<&str>| {
        let now = channels::asked_as(d, PROJECT, &c.id, used).unwrap();
        now.map(|(_, id)| id)
    };
    let first = asked(None).unwrap();
    assert_eq!(asked(None).unwrap(), first);
    let second = asked(Some(&first)).unwrap();
    assert_ne!(second, first);
    // The other one refused the first too, and takes the same new one.
    assert_eq!(asked(Some(&first)).unwrap(), second);
    put_on_server(d, &c.id);
    assert_eq!(asked(None), None);
}

#[test]
fn no_channel_changes_either_when_one_may_be_on_the_server() {
    let rig = crate::bridge::tests::Rig::new();
    let d = rig.dir.path();
    let gone = d.join("away");
    let project = rig.project(crate::store::LOCAL, "chef", gone.to_str().unwrap());
    channels::add(d, &project.id, "Plans", None, None, "Hana").unwrap();
    let log = Log::new();
    log.lose_answer.set(true);
    refresh(d, &project.id, &log, &always).unwrap_err();
    assert!(server_of(d, &project).is_err());
}

#[test]
fn stopping_everything_stops_channels_being_added_and_isnt_a_failure() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    for name in ["One", "Two", "Three"] {
        channels::add(d, PROJECT, name, None, None, "Hana").unwrap();
    }
    let log = Log::new();
    let running = || log.channels.borrow().is_empty();
    let place = sync(d, &threads, PROJECT, &log, &running).unwrap();
    assert_eq!(log.channels.borrow().len(), 1);
    assert_eq!(place.retries, 0);
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.channels.borrow().len(), 3);
}

#[test]
fn a_channel_taken_by_one_add_isnt_refused_by_another() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let (c, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    put_on_server(d, &c.id);
    channels::refused_there(d, PROJECT, &c.id).unwrap();
    assert!(!channels::is_refused(d, PROJECT, &c.id).unwrap());
}

/// The server before it said what a channel was before its change.
struct Older<'a>(&'a Log);

impl Server for Older<'_> {
    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        let mut said = self.0.ask(m, p, b)?;
        if let Some(said) = said.as_object_mut() {
            said.remove("was");
        }
        Ok(said)
    }

    fn person(&self) -> Option<String> {
        self.0.person()
    }
}

/// The last line of the project's channel log.
fn last_logged(d: &Path) -> Value {
    let log = std::fs::read_to_string(d.join(format!("channels/{PROJECT}.jsonl"))).unwrap();
    serde_json::from_str(log.lines().last().unwrap()).unwrap()
}

#[test]
fn undo_sets_back_what_the_server_had_not_what_this_mac_last_read() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let on: Option<&dyn Server> = Some(&log);
    let (ada, web) = (some(&["ada"]), some(&["user_web"]));
    let (c, _) = add(d, PROJECT, on, "Plans", ada.clone(), web.clone(), "Hana").unwrap();
    // Another Owner changes who is in it, which this Mac hasn't read.
    let there = |body| {
        log.ask("PATCH", "/channels/c-0", Some(body)).unwrap();
    };
    there(json!({ "people": ["user_eve"] }));
    let both = some(&["user_web", "user_eve"]);
    let (view, before) = set_people(d, PROJECT, on, &c.id, both.clone(), "Hana").unwrap();
    assert_eq!(before, some(&["user_eve"]));
    assert_eq!(last_logged(d)["before"], json!(["user_eve"]));
    assert_eq!(view.channels[1].people, both, "the change shows at once");
    set_people(d, PROJECT, on, &c.id, before, "Hana").unwrap();
    assert_eq!(log.channels.borrow()[0]["people"], json!(["user_eve"]));

    there(json!({ "agents": ["bo"] }));
    let (view, before) = set_agents(d, PROJECT, on, &c.id, None, "Hana").unwrap();
    assert_eq!(before, some(&["bo"]));
    assert_eq!(last_logged(d)["before"], json!(["bo"]));
    assert_eq!(view.channels[1].agents, None);

    // An older server doesn't say, so Undo goes by what this Mac last read.
    there(json!({ "agents": ["cy"], "people": ["user_web"] }));
    let older: Option<&dyn Server> = Some(&Older(&log));
    let (_, before) = set_agents(d, PROJECT, older, &c.id, ada, "Hana").unwrap();
    assert_eq!(before, None);
    let (_, before) = set_people(d, PROJECT, older, &c.id, both, "Hana").unwrap();
    assert_eq!(before, some(&["user_eve"]));
}

#[test]
fn a_removal_answers_with_the_channel_the_server_removed() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let on: Option<&dyn Server> = Some(&log);
    let web = some(&["user_web"]);
    // Made before the move, so its id here isn't the server's.
    let (c, _) = channels::add(d, PROJECT, "Plans", None, web.clone(), "Hana").unwrap();
    refresh(d, PROJECT, &log, &always).unwrap();
    let now = json!({ "name": "Launch", "agents": ["bo"], "people": ["user_eve"] });
    log.ask("PATCH", "/channels/c-0", Some(now)).unwrap();
    let (view, was) = remove(d, PROJECT, on, &c.id, "Hana").unwrap();
    assert_eq!(view.channels.len(), 1);
    assert_eq!((was.id, was.name.as_str()), (c.id, "Launch"));
    assert_eq!(
        (was.agents, was.people),
        (some(&["bo"]), some(&["user_eve"]))
    );
    let line = last_logged(d);
    assert_eq!(
        (&line["agents"], &line["people"]),
        (&json!(["bo"]), &json!(["user_eve"]))
    );
    assert_eq!(
        line["undo"],
        "add a channel of the same name for the same people and agents again"
    );

    // From an older server, and from none: as this Mac last had it.
    for server in [Some(&Older(&log) as &dyn Server), None] {
        let (c, _) = add(d, PROJECT, server, "Quiet", None, web.clone(), "Hana").unwrap();
        let (_, was) = remove(d, PROJECT, server, &c.id, "Hana").unwrap();
        assert_eq!(was, c);
    }
}

/// A server whose change to a channel the pass reads back before the change is made here.
struct ReadBack<'a>(&'a Log, &'a Path);

impl Server for ReadBack<'_> {
    fn ask(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> std::result::Result<Value, Refusal> {
        let said = self.0.ask(method, path, body);
        if method == "PATCH" || method == "DELETE" {
            refresh(self.1, PROJECT, self.0, &always).unwrap();
        }
        said
    }
}

#[test]
fn undo_sets_a_channel_back_even_when_its_change_was_read_back_first() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let ada = some(&["ada"]);
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", ada.clone(), None, "Hana").unwrap();
    let server = ReadBack(&log, d);
    let (_, before) = set_agents(d, PROJECT, Some(&server), &c.id, some(&["bo"]), "Hana").unwrap();
    assert_eq!(before, ada);
    set_people(
        d,
        PROJECT,
        Some(&server),
        &c.id,
        some(&["user_web"]),
        "Hana",
    )
    .unwrap();
    let log = std::fs::read_to_string(d.join("channels").join(format!("{PROJECT}.jsonl"))).unwrap();
    let last: Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
    assert_eq!(last["before"], Value::Null);
    assert_eq!(
        last["undo"],
        "none: a private channel on the project server stays private"
    );
}

#[test]
fn a_removal_read_back_first_is_done_and_logged() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    remove(d, PROJECT, Some(&ReadBack(&log, d)), &c.id, "Hana").unwrap();
    assert!(here(d).is_empty());
    let lines = std::fs::read_to_string(d.join(format!("channels/{PROJECT}.jsonl"))).unwrap();
    let last: Value = serde_json::from_str(lines.lines().last().unwrap()).unwrap();
    assert_eq!(
        (&last["action"], &last["name"]),
        (&json!("channel_remove"), &json!("Plans"))
    );
}

#[test]
fn a_channel_someone_else_removed_first_is_logged_as_removed_once() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    log.ask("DELETE", "/channels/c-0", Some(json!({}))).unwrap();
    remove(d, PROJECT, Some(&ReadBack(&log, d)), &c.id, "Hana").unwrap_err();
    assert!(here(d).is_empty());
    channels::log_if_gone(d, PROJECT, &c);
    assert_eq!(done(d), ["\"channel_add\"", "\"channel_remove\""]);
}

#[test]
fn the_latest_channels_are_the_servers_when_someone_else_changed_one() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(
        d,
        PROJECT,
        Some(&log),
        "Plans",
        None,
        some(&["user_web"]),
        "Hana",
    )
    .unwrap();
    log.channels.borrow_mut()[0]["people"] = json!(["user_eve"]);
    assert_eq!(here(d)[0].people, some(&["user_web"]));
    let now = latest(d, PROJECT, Some(&log), &c.id).unwrap();
    let theirs = now.channels.iter().find(|n| n.id == c.id).unwrap();
    assert_eq!(theirs.people, some(&["user_eve"]));
    // With no server, those on this Mac.
    assert_eq!(latest(d, PROJECT, None, &c.id).unwrap().channels.len(), 2);
}

#[test]
fn a_channel_only_here_is_read_here_when_the_server_is_down() {
    struct Down;
    impl Server for Down {
        fn ask(&self, _: &str, _: &str, _: Option<Value>) -> std::result::Result<Value, Refusal> {
            Err(Refusal {
                code: None,
                why: "no answer".into(),
            })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (plans, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    let (rockets, _) = channels::add(d, PROJECT, "Rockets", None, None, "Hana").unwrap();
    refresh(d, PROJECT, &refusing(&log, "bad_name", 99), &always).unwrap();
    assert!(channels::is_refused(d, PROJECT, &rockets.id).unwrap());
    latest(d, PROJECT, Some(&Down), &rockets.id).unwrap();
    latest(d, PROJECT, Some(&Down), &plans.id).unwrap_err();
}

#[test]
fn a_channel_put_on_the_server_meanwhile_isnt_changed_here_alone() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let (c, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    put_on_server(d, &c.id);
    channels::set_people(d, PROJECT, &c.id, some(&["user_web"]), "Hana").unwrap_err();
    channels::set_agents(d, PROJECT, &c.id, some(&["ada"]), "Hana").unwrap_err();
    channels::remove(d, PROJECT, &c.id, "Hana").unwrap_err();
    assert_eq!(
        (here(d)[0].people.clone(), here(d)[0].agents.clone()),
        (None, None)
    );
}

#[test]
fn a_channel_there_was_no_room_for_goes_once_someone_else_removes_one() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    add(d, PROJECT, Some(&log), "Web", None, None, "Hana").unwrap();
    let (plans, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    *log.refuse.borrow_mut() = Some("too_many_channels");
    refresh(d, PROJECT, &log, &always).unwrap();
    assert!(channels::is_refused(d, PROJECT, &plans.id).unwrap());
    *log.refuse.borrow_mut() = None;
    log.channels.borrow_mut().clear();
    for _ in 0..2 {
        refresh(d, PROJECT, &log, &always).unwrap();
    }
    assert_eq!(log.channels.borrow().len(), 1);
    assert_eq!(log.channels.borrow()[0]["name"], "Plans");
}

/// What the log says was done, oldest first.
fn done(d: &Path) -> Vec<String> {
    std::fs::read_to_string(d.join(format!("channels/{PROJECT}.jsonl")))
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap()["action"].to_string())
        .collect()
}

#[test]
fn a_change_made_there_whose_answer_was_lost_is_done_and_logged() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let on = Some(&log as &dyn Server);
    log.lose_answer.set(true);
    let (c, _) = add(d, PROJECT, on, "Plans", None, None, "Hana").unwrap();
    assert_eq!((c.id.as_str(), log.channels.borrow().len()), ("c-0", 1));
    log.lose_answer.set(true);
    let agents = set_agents(d, PROJECT, on, &c.id, some(&["ada"]), "Hana").unwrap();
    assert_eq!(
        (agents.1, here(d)[0].agents.clone()),
        (None, some(&["ada"]))
    );
    log.lose_answer.set(true);
    let people = set_people(d, PROJECT, on, &c.id, some(&["user_web"]), "Hana").unwrap();
    assert_eq!(
        (people.1, here(d)[0].people.clone()),
        (None, some(&["user_web"]))
    );
    log.lose_answer.set(true);
    remove(d, PROJECT, on, &c.id, "Hana").unwrap();
    assert!(here(d).is_empty());
    assert_eq!(
        done(d),
        [
            "\"channel_add\"",
            "\"channel_agents\"",
            "\"channel_people\"",
            "\"channel_remove\""
        ]
    );
}

#[test]
fn a_change_that_cant_be_checked_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let on = Some(&log as &dyn Server);
    let (c, _) = add(d, PROJECT, on, "Plans", None, None, "Hana").unwrap();
    log.down.set(true);
    let why = set_people(d, PROJECT, on, &c.id, some(&["user_web"]), "Hana").unwrap_err();
    assert!(why.to_string().contains("couldn't check whether"), "{why}");
    assert_eq!(here(d)[0].people, None);
}

/// A change may have been made: with the answer lost, `then` the channels can't be read either.
#[test]
fn a_change_that_may_have_been_made_is_logged_with_its_undo() {
    for stop in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        moved(d);
        let log = Log::new();
        let agents = some(&["ada"]);
        let web = some(&["user_web"]);
        let (c, _) = add(d, PROJECT, Some(&log), "Plans", agents, web, "Hana").unwrap();
        let halt = d.join(crate::stop::FILE);
        // Either the server can't be reached again, or everything is stopped during the change.
        let unsure = |change: &dyn Fn(&dyn Server) -> Result<()>| {
            let server = Unread {
                log: &log,
                makes: true,
                gone: !stop,
                asked: Default::default(),
            };
            let stopping = Stopping(&server, stop.then_some(halt.as_path()));
            let before = done(d).len();
            let why = change(&stopping).unwrap_err();
            let _ = std::fs::remove_file(&halt);
            assert!(matches!(why, BridgeError::MaybeMade(_)), "{why:?}");
            assert_eq!(done(d).len(), before + 1);
            let line = last_logged(d);
            let said = "the project server's answer was lost, so this may not have been made";
            assert_eq!(
                (&line["unsure"], &line["by"]),
                (&json!(said), &json!("Hana"))
            );
            line
        };
        let line =
            unsure(&|s| set_agents(d, PROJECT, Some(s), &c.id, some(&["bo"]), "Hana").map(drop));
        assert_eq!(line["action"], "channel_agents");
        assert_eq!(
            (&line["agents"], &line["before"]),
            (&json!(["bo"]), &json!(["ada"]))
        );
        let eve = || some(&["user_eve"]);
        let line = unsure(&|s| set_people(d, PROJECT, Some(s), &c.id, eve(), "Hana").map(drop));
        assert_eq!(line["action"], "channel_people");
        assert_eq!(
            (&line["people"], &line["before"]),
            (&json!(["user_eve"]), &json!(["user_web"]))
        );
        let line = unsure(&|s| add(d, PROJECT, Some(s), "Brief", None, eve(), "Hana").map(drop));
        assert_eq!(
            (&line["action"], &line["name"]),
            (&json!("channel_add"), &json!("Brief"))
        );
        assert_eq!(line["people"], json!(["user_eve"]));
        let line = unsure(&|s| remove(d, PROJECT, Some(s), &c.id, "Hana").map(drop));
        assert_eq!(
            (&line["action"], &line["name"]),
            (&json!("channel_remove"), &json!("Plans"))
        );
        assert_eq!(line["people"], json!(["user_web"]));
        assert_eq!(
            line["undo"],
            "if it was made: add a channel of the same name for the same people and agents again"
        );
    }
}

/// `server`, with everything stopped, when there is a file to say so, once it was asked for a change.
struct Stopping<'a>(&'a dyn Server, Option<&'a Path>);

impl Server for Stopping<'_> {
    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        let said = self.0.ask(m, p, b);
        if let Some(halt) = self.1.filter(|_| m != "GET") {
            std::fs::write(halt, "{}").unwrap();
        }
        said
    }
}

#[test]
fn stop_pressed_during_a_change_whose_answer_was_lost_asks_nothing_more() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    let lost = Unread {
        log: &log,
        makes: true,
        gone: false,
        asked: Default::default(),
    };
    let path = format!("PATCH /channels/{}", c.id);
    let halt = d.join(crate::stop::FILE);
    let asked = Asks(&Stopping(&lost, Some(&halt)), Default::default());
    set_agents(d, PROJECT, Some(&asked), &c.id, some(&["ada"]), "Hana").unwrap_err();
    assert_eq!(asked.1.take(), [path]);
}

/// What is asked of a server, in order.
struct Asks<'a>(&'a dyn Server, std::cell::RefCell<Vec<String>>);

impl Server for Asks<'_> {
    fn person(&self) -> Option<String> {
        self.0.person()
    }

    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        self.1.borrow_mut().push(format!("{m} {p}"));
        self.0.ask(m, p, b)
    }
}

#[test]
fn a_pass_reads_nothing_more_once_everything_is_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let web = some(&["user_web"]);
    let (_, _) = add(d, PROJECT, Some(&log), "Plans", None, web, "Hana").unwrap();
    // A private channel gone from the list has the pass ask who made the project too.
    log.ask("DELETE", "/channels/c-0", Some(json!({}))).unwrap();
    let running = || !d.join(crate::stop::FILE).exists();
    let stop = StopAt {
        log: &log,
        dir: d,
        at: "GET /channels",
        asked: Default::default(),
    };
    let asked = Asks(&PersonOf(&stop, &log), Default::default());
    refresh(d, PROJECT, &asked, &running).unwrap_err();
    assert_eq!(asked.1.take(), ["GET /channels"]);
    refresh(d, PROJECT, &asked, &running).unwrap_err();
    assert_eq!(asked.1.take(), [] as [&str; 0]);
    assert_eq!(here(d).len(), 1);
}

/// The first server, asked as the person the second is.
struct PersonOf<'a>(&'a dyn Server, &'a dyn Server);

impl Server for PersonOf<'_> {
    fn person(&self) -> Option<String> {
        self.1.person()
    }

    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        self.0.ask(m, p, b)
    }
}

#[test]
fn a_private_channel_is_put_back_without_those_who_left_the_project() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let web = some(&["user_web"]);
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, web.clone(), "Hana").unwrap();
    let (_, was) = remove(d, PROJECT, Some(&log), &c.id, "Hana").unwrap();
    // Rio is known by name to the server; the other left before it kept names.
    let was = Channel {
        people: some(&["user_web", "user_rio", "user_gone"]),
        ..was
    };
    let (back, _, left) = put_back(d, PROJECT, Some(&log), was.clone(), "Hana").unwrap();
    assert_eq!(
        (&back.people, left),
        (&web, vec!["Rio".into(), "someone".into()])
    );
    assert_eq!(log.channels.borrow()[0]["people"], json!(["user_web"]));

    // With none of them left it stays private, for the host alone.
    remove(d, PROJECT, Some(&log), &back.id, "Hana").unwrap();
    let alone = Channel {
        people: some(&["user_rio"]),
        ..was.clone()
    };
    let (back, _, left) = put_back(d, PROJECT, Some(&log), alone, "Hana").unwrap();
    assert_eq!((&back.people, left), (&some(&[]), vec!["Rio".to_string()]));

    // An open one has nobody to leave out.
    remove(d, PROJECT, Some(&log), &back.id, "Hana").unwrap();
    let open = Channel {
        people: None,
        ..was
    };
    let (back, _, left) = put_back(d, PROJECT, Some(&log), open, "Hana").unwrap();
    assert_eq!((back.people, left.len()), (None, 0));
}

#[test]
fn undo_puts_back_who_joined_or_left_while_the_channel_was_being_removed() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    channels::join(d, PROJECT, &c.id, "user_web", "Web").unwrap();
    /// Eve joins and Web leaves once the server has removed the channel, then the pass takes it out.
    struct Moves<'a>(&'a Log, &'a Path, &'a str);
    impl Server for Moves<'_> {
        fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
            let said = self.0.ask(m, p, b);
            if m == "DELETE" {
                channels::join(self.1, PROJECT, self.2, "user_eve", "Eve").unwrap();
                channels::leave(self.1, PROJECT, self.2, "user_web", "Web").unwrap();
                refresh(self.1, PROJECT, self.0, &always).unwrap();
                assert!(here(self.1).is_empty());
            }
            said
        }
    }
    let (_, was) = remove(d, PROJECT, Some(&Moves(&log, d, &c.id)), &c.id, "Hana").unwrap();
    assert_eq!(was.joined, some(&["user_eve"]));
}

#[test]
fn a_newer_change_read_back_first_isnt_written_over() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    let was = here(d)[0].clone();
    let web = |people: Value| {
        log.ask("PATCH", "/channels/c-0", Some(json!({ "people": people })))
            .unwrap();
    };
    web(json!(["user_web", "user_eve"]));
    web(json!(["user_web"]));
    refresh(d, PROJECT, &log, &always).unwrap();
    let both = some(&["user_web", "user_eve"]);
    let (_, before) = channels::set_people_from(
        d,
        PROJECT,
        &c.id,
        both,
        "Hana",
        Some(Was {
            here: was,
            there: None,
        }),
        Some("c-0"),
    )
    .unwrap();
    assert_eq!(
        (before, here(d)[0].people.clone()),
        (None, some(&["user_web"]))
    );
}

/// The next change never reaches the server, which then answers again; `meanwhile` is what someone
/// else had done there.
struct NeverReached<'a>(&'a Log, &'a dyn Fn(), std::cell::Cell<bool>);

impl Server for NeverReached<'_> {
    fn ask(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> std::result::Result<Value, Refusal> {
        if method != "GET" && !self.2.replace(true) {
            (self.1)();
            return Err(Refusal {
                code: None,
                why: "timed out".into(),
            });
        }
        self.0.ask(method, path, body)
    }
}

#[test]
fn a_channel_someone_removed_there_goes_back_when_messages_here_are_in_it() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let log = Log::new();
    let only = some(&["user_web"]);
    let (secret, _) = add(d, PROJECT, Some(&log), "Secret", None, only.clone(), "Hana").unwrap();
    let (open, _) = add(d, PROJECT, Some(&log), "Open", None, None, "Hana").unwrap();
    // Said before the move, so the server never saw them and takes the channels for unused.
    for (message, channel) in [("01OLD1", &secret.id), ("01OLD2", &open.id)] {
        channels::place(d, PROJECT, message, channel).unwrap();
        let path = format!("/channels/{channel}");
        log.ask("DELETE", &path, Some(json!({}))).unwrap();
    }
    sync(d, &threads, PROJECT, &log, &always).unwrap();
    let there: Vec<Value> = (log.channels.borrow().iter())
        .map(|c| json!([c["name"], c["people"]]))
        .collect();
    assert_eq!(
        there,
        [json!(["Secret", ["user_web"]]), json!(["Open", null])]
    );
    let ids: Vec<String> = here(d).into_iter().map(|c| c.id).collect();
    assert_eq!(ids, [secret.id.clone(), open.id]);

    // What is said there next goes to the server, and nothing is set aside.
    channels::place(d, PROJECT, ASKED, &secret.id).unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "private", None)])
        .unwrap();
    let place = sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert!(place.not_posted.is_empty());
    assert_eq!(
        log.posted.borrow()[0]["channel"],
        log.channels.borrow()[0]["id"]
    );
}

#[test]
fn a_message_sent_while_its_channel_is_removed_puts_the_channel_back() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let log = Log::new();
    // Not the project's creator, whom alone the list would tell that a private channel is gone.
    *log.signed_in.borrow_mut() = "user_web".into();
    let only = some(&["user_web"]);
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, only, "Hana").unwrap();
    /// The host sends a message once the server has removed its channel.
    struct Sends<'a>(&'a Log, &'a Path, &'a str);
    impl Server for Sends<'_> {
        fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
            let said = self.0.ask(m, p, b);
            if m == "DELETE" {
                channels::place(self.1, PROJECT, ASKED, self.2).unwrap();
            }
            said
        }
    }
    // Another Owner took someone out just before, which this Mac hasn't read.
    let now = json!({ "people": ["user_eve"] });
    log.ask("PATCH", "/channels/c-0", Some(now)).unwrap();
    let why = remove(d, PROJECT, Some(&Sends(&log, d, &c.id)), &c.id, "Hana").unwrap_err();
    assert!(why.to_string().contains("so it stays"), "{why}");
    assert!(log.channels.borrow().is_empty());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "just in time", None)])
        .unwrap();
    let place = sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert!(place.not_posted.is_empty());
    assert_eq!(log.channels.borrow()[0]["name"], "Plans");
    assert_eq!(log.channels.borrow()[0]["people"], json!(["user_eve"]));
    assert_eq!(
        log.posted.borrow()[0]["channel"],
        log.channels.borrow()[0]["id"]
    );
}

#[test]
fn a_channel_put_back_keeps_who_joined_it() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    channels::join(d, PROJECT, &c.id, "user_web", "Web").unwrap();
    /// Someone joins, the host sends a message and the pass runs, once the server has removed
    /// the channel.
    struct Joins<'a>(&'a Log, &'a Path, &'a str);
    impl Server for Joins<'_> {
        fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
            let said = self.0.ask(m, p, b);
            if m == "DELETE" {
                channels::join(self.1, PROJECT, self.2, "user_eve", "Eve").unwrap();
                channels::place(self.1, PROJECT, ASKED, self.2).unwrap();
                let _ = refresh(self.1, PROJECT, self.0, &always);
            }
            said
        }
    }
    let now = json!({ "name": "Launch" });
    log.ask("PATCH", "/channels/c-0", Some(now)).unwrap();
    remove(d, PROJECT, Some(&Joins(&log, d, &c.id)), &c.id, "Hana").unwrap_err();
    let kept = &here(d)[0];
    assert_eq!(kept.name, "Launch");
    assert_eq!(kept.joined, some(&["user_web", "user_eve"]));

    // The channel a removal answers with says who had joined too.
    let (c, _) = add(d, PROJECT, Some(&log), "Quiet", None, None, "Hana").unwrap();
    channels::join(d, PROJECT, &c.id, "user_web", "Web").unwrap();
    /// Someone else leaves while the server removes the channel.
    struct Leaves<'a>(&'a Log, &'a Path, &'a str);
    impl Server for Leaves<'_> {
        fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
            if m == "DELETE" {
                channels::leave(self.1, PROJECT, self.2, "user_eve", "Eve").unwrap();
            }
            self.0.ask(m, p, b)
        }
    }
    channels::join(d, PROJECT, &c.id, "user_eve", "Eve").unwrap();
    let (_, was) = remove(d, PROJECT, Some(&Leaves(&log, d, &c.id)), &c.id, "Hana").unwrap();
    assert_eq!(was.joined, some(&["user_web"]));

    // Undo of the removal puts them back in the one added in its place, and logs it.
    let (back, view, _) = put_back(d, PROJECT, Some(&log), was, "Hana").unwrap();
    assert_eq!(back.joined, some(&["user_web"]));
    assert!(view.channels.contains(&back) && here(d).contains(&back));
    let line = last_logged(d);
    assert_eq!(line["action"], "channel_put_back");
    assert_eq!(
        (&line["by"], &line["joined"]),
        (&json!("Hana"), &json!(["user_web"]))
    );

    // Whoever joined since stays, and one added before joining was has everyone in it again.
    channels::join(d, PROJECT, &back.id, "user_eve", "Eve").unwrap();
    let (both, _) = channels::rejoin(d, PROJECT, &back.id, back.joined, "Hana").unwrap();
    assert_eq!(both.joined, some(&["user_web", "user_eve"]));
    let old = Channel {
        name: "Old".into(),
        joined: None,
        ..both
    };
    let (old, _, _) = put_back(d, PROJECT, None, old, "Hana").unwrap();
    assert_eq!(old.joined, None);
    assert_eq!(last_logged(d)["joined"], Value::Null);
    let (new, _) = add(d, PROJECT, Some(&log), "New", None, None, "Hana").unwrap();
    assert_eq!(new.joined, some(&[]));
}

#[test]
fn a_pass_during_a_removal_leaves_putting_the_channel_back_to_it() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    // The project's creator, whom the list tells that a private channel is gone.
    let log = Log::new();
    let (ada, web) = (some(&["ada"]), some(&["user_web"]));
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", ada, web, "Hana").unwrap();
    /// Once the server has removed the channel, the host sends a message in it and the pass runs.
    struct Passes<'a>(&'a Log, &'a Path, &'a str);
    impl Server for Passes<'_> {
        fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
            let said = self.0.ask(m, p, b);
            if m == "DELETE" {
                channels::place(self.1, PROJECT, ASKED, self.2).unwrap();
                let _ = refresh(self.1, PROJECT, self.0, &always);
            }
            said
        }
    }
    // Another Owner changed who is in it just before, which this Mac hasn't read.
    let now = json!({ "agents": ["bo"], "people": ["user_eve"] });
    log.ask("PATCH", "/channels/c-0", Some(now)).unwrap();
    let why = remove(d, PROJECT, Some(&Passes(&log, d, &c.id)), &c.id, "Hana").unwrap_err();
    assert!(why.to_string().contains("so it stays"), "{why}");
    assert_eq!(*log.channels.borrow(), [] as [Value; 0]);
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "just in time", Some("bo"))])
        .unwrap();
    let place = sync(d, &threads, PROJECT, &log, &always).unwrap();
    assert!(place.not_posted.is_empty());
    let back = log.channels.borrow()[0].clone();
    assert_eq!(
        (&back["name"], &back["agents"], &back["people"]),
        (&json!("Plans"), &json!(["bo"]), &json!(["user_eve"]))
    );
    assert_eq!(log.posted.borrow()[0]["channel"], back["id"]);
    assert_eq!(here(d)[0].people, some(&["user_eve"]));
    assert_eq!((log.channels.borrow().len(), here(d).len()), (1, 1));
    assert_eq!(done(d), ["\"channel_add\"", "\"channel_add_again\""]);
}

#[test]
fn a_removal_that_was_refused_doesnt_keep_the_pass_from_the_channel() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    // Another Owner removed it first.
    log.ask("DELETE", "/channels/c-0", Some(json!({}))).unwrap();
    remove(d, PROJECT, Some(&log), &c.id, "Hana").unwrap_err();
    channels::place(d, PROJECT, ASKED, &c.id).unwrap();
    refresh(d, PROJECT, &log, &always).unwrap();
    assert_eq!(log.channels.borrow()[0]["name"], "Plans");
}

#[test]
fn a_change_that_failed_tells_the_window_what_it_read_meanwhile() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    let told = std::cell::RefCell::new(Vec::new());
    let private = |server: &dyn Server| {
        let changed = |id: &str| told.borrow_mut().push(id.to_string());
        let done = telling(d, PROJECT, &changed, || {
            set_people(d, PROJECT, Some(server), &c.id, some(&["user_web"]), "Hana")
        });
        (done.is_ok(), told.take())
    };
    let nothing = || {};
    let web = || {
        log.ask("POST", "/channels", Some(json!({"name": "Brief"})))
            .unwrap();
    };
    let unreached = |meanwhile| NeverReached(&log, meanwhile, Default::default());
    assert_eq!(private(&unreached(&nothing)), (false, vec![]));
    assert_eq!(private(&unreached(&web)), (false, vec![PROJECT.into()]));
    assert_eq!(here(d).len(), 2);
    assert_eq!(private(&log), (true, vec![]));
}

#[test]
fn the_window_is_told_whether_the_project_moved() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let (_, view) = add(d, PROJECT, None, "Plans", None, None, "Hana").unwrap();
    assert!(!view.moved);
    moved(d);
    // Said for a channel that isn't on the server yet too.
    assert!(channels::view(d, PROJECT).unwrap().moved);
}

#[test]
fn changing_a_channel_from_before_the_move_adds_only_that_one() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    channels::add(d, PROJECT, "First", None, None, "Hana").unwrap();
    let (plans, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    let log = Log::new();
    let names = || -> Vec<Value> {
        let there = log.channels.borrow();
        there.iter().map(|c| c["name"].clone()).collect()
    };
    set_agents(d, PROJECT, Some(&log), &plans.id, some(&["ada"]), "Hana").unwrap();
    assert_eq!(names(), ["Plans"]);
    // Nor does looking whether a change was made, when its answer is lost.
    log.lose_answer.set(true);
    let only = some(&["user_web"]);
    set_people(d, PROJECT, Some(&log), &plans.id, only, "Hana").unwrap();
    assert_eq!(names(), ["Plans"]);
}

#[test]
fn stop_pressed_while_a_channel_is_added_there_leaves_it_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let (plans, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    let log = Log::new();
    let stop = || std::fs::write(d.join(crate::stop::FILE), "{}").unwrap();
    let server = During {
        log: &log,
        then: std::cell::RefCell::new(Some(Box::new(stop))),
    };
    let only = some(&["user_web"]);
    let why = set_people(d, PROJECT, Some(&server), &plans.id, only, "Hana").unwrap_err();
    assert!(why.to_string().contains("Everything is stopped"), "{why}");
    assert_eq!(log.channels.borrow()[0]["people"], Value::Null);
    assert_eq!(here(d)[0].people, None);
}

#[test]
fn a_moved_projects_channels_dont_change_while_everything_is_stopped() {
    let rig = crate::bridge::tests::Rig::new();
    let d = rig.dir.path();
    let folder = d.join("project");
    std::fs::create_dir_all(folder.join(".beads")).unwrap();
    let project = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
    std::fs::write(d.join(crate::stop::FILE), "{}").unwrap();
    assert!(server_of(d, &project).unwrap().is_none(), "not moved");
    std::fs::write(
        folder.join(".beads/config.yaml"),
        crate::project_tasks::LOCK,
    )
    .unwrap();
    let why = server_of(d, &project).err().unwrap().to_string();
    assert!(why.contains("Everything is stopped"), "{why}");
}

#[test]
fn a_channel_listed_before_its_adding_is_recorded_isnt_doubled() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let (plans, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    let log = Log::new();
    let (_, id) = channels::asked_as(d, PROJECT, &plans.id, None)
        .unwrap()
        .unwrap();
    let body = json!({"id": id, "name": "Plans"});
    log.ask("POST", "/channels", Some(body)).unwrap();
    assert_eq!(read(d, PROJECT, &log, &always).unwrap(), Took::Stale);
    assert_eq!(here(d).len(), 1);
    refresh(d, PROJECT, &log, &always).unwrap();
    let ids: Vec<String> = here(d).into_iter().map(|c| c.id).collect();
    assert_eq!(ids, [plans.id]);
    assert_eq!(log.channels.borrow().len(), 1);
}

#[test]
fn an_open_channel_made_private_without_this_person_isnt_added_again_for_everyone() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let threads = Threads::new(d);
    let log = Log::new();
    let (plans, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    channels::place(d, PROJECT, ASKED, &plans.id).unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "for Plans", None)])
        .unwrap();
    // Another Owner makes it private, and the server no longer lists it to this one.
    *log.signed_in.borrow_mut() = "user_web".into();
    log.channels.borrow_mut().clear();
    let added = log.events.borrow().len();
    assert_eq!(read(d, PROJECT, &log, &always).unwrap(), Took::All);
    refresh(d, PROJECT, &log, &always).unwrap();
    assert!(log.channels.borrow().is_empty());
    assert_eq!(log.events.borrow().len(), added);
    assert_eq!(channels::on_server(d, PROJECT).unwrap()[&plans.id], "c-0");
}

/// Someone removes the channel once a change to it was made there, and the pass puts it back from
/// what is here, before the change is made here.
struct PutBackAsItWas<'a>(&'a Log, &'a Path);

impl Server for PutBackAsItWas<'_> {
    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        let said = self.0.ask(m, p, b);
        if m == "PATCH" {
            self.0.ask("DELETE", p, Some(json!({}))).unwrap();
            refresh(self.1, PROJECT, self.0, &always).unwrap();
        }
        said
    }
}

#[test]
fn a_change_to_a_channel_put_back_meanwhile_isnt_said_to_be_made() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    channels::place(d, PROJECT, "01OLD", &c.id).unwrap();
    let server = PutBackAsItWas(&log, d);
    let only = some(&["user_web"]);
    let why = set_people(d, PROJECT, Some(&server), &c.id, only, "Hana").unwrap_err();
    assert!(why.to_string().contains("Try again"), "{why}");
    set_agents(d, PROJECT, Some(&server), &c.id, some(&["ada"]), "Hana").unwrap_err();
    // What the window shows is what the server has: open to everyone.
    assert_eq!((&here(d)[0].people, &here(d)[0].agents), (&None, &None));
    assert_eq!(log.channels.borrow()[0]["people"], Value::Null);
    // Each time it had to be added again is in the log.
    assert_eq!(
        done(d),
        [
            "\"channel_add\"",
            "\"channel_add_again\"",
            "\"channel_add_again\""
        ]
    );
}

#[test]
fn an_add_whose_answer_was_lost_is_found_while_another_waits_for_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    channels::add(d, PROJECT, "Old", None, None, "Hana").unwrap();
    log.lose_answer.set(true);
    refresh(d, PROJECT, &log, &always).unwrap_err();
    log.lose_answer.set(true);
    let (plans, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    let names: Vec<String> = here(d).into_iter().map(|c| c.name).collect();
    assert_eq!(names, ["Old", "Plans"]);
    assert_eq!(here(d)[1].id, plans.id);
    assert_eq!(log.channels.borrow().len(), 2);
}

#[test]
fn nothing_goes_to_the_server_once_everything_is_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let on = Some(&log as &dyn Server);
    let (c, _) = add(d, PROJECT, on, "Plans", None, None, "Hana").unwrap();
    let (old, _) = channels::add(d, PROJECT, "Old", None, None, "Hana").unwrap();
    // Pressed after the change began.
    std::fs::write(d.join(crate::stop::FILE), "{}").unwrap();
    let asked = log.events.borrow().len();
    add(d, PROJECT, on, "Brief", None, None, "Hana").unwrap_err();
    set_people(d, PROJECT, on, &c.id, some(&[]), "Hana").unwrap_err();
    set_agents(d, PROJECT, on, &c.id, some(&["ada"]), "Hana").unwrap_err();
    remove(d, PROJECT, on, &c.id, "Hana").unwrap_err();
    // One that isn't there yet isn't added for it either.
    let why = set_people(d, PROJECT, on, &old.id, some(&[]), "Hana").unwrap_err();
    assert!(why.to_string().contains("Everything is stopped"), "{why}");
    assert_eq!((log.events.borrow().len(), here(d).len()), (asked, 2));
}

#[test]
fn a_late_answer_to_an_earlier_adding_doesnt_move_a_channel_added_anew() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let (c, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    let ask = |used: Option<&str>| {
        channels::asked_as(d, PROJECT, &c.id, used)
            .unwrap()
            .unwrap()
            .1
    };
    let first = ask(None);
    let second = ask(Some(&first));
    channels::now_on_server(d, PROJECT, &c.id, &first, "c-dead").unwrap();
    assert!(channels::on_server(d, PROJECT).unwrap().is_empty());
    channels::now_on_server(d, PROJECT, &c.id, &second, "c-1").unwrap();
    channels::now_on_server(d, PROJECT, &c.id, &first, "c-dead").unwrap();
    assert_eq!(channels::on_server(d, PROJECT).unwrap()[&c.id], "c-1");
}

#[test]
fn a_change_that_never_reached_the_server_isnt_said_to_be_made() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let both = some(&["user_web", "user_eve"]);
    let agents = some(&["ada", "bo"]);
    let (c, _) = add(d, PROJECT, Some(&log), "Secret", agents, both, "Hana").unwrap();
    let web = |method: &str, path: &str, body: Value| {
        log.ask(method, path, Some(body)).unwrap();
    };
    let nothing = || {};
    // Someone else's channel of the same name, open to everyone, isn't the one asked for.
    let open = || web("POST", "/channels", json!({"name": "Plans"}));
    // Nor is someone else's change this one: who was to be taken out is still in.
    let more = || {
        web(
            "PATCH",
            "/channels/c-0",
            json!({"agents": ["ada", "bo", "cy"]}),
        )
    };
    let server = |meanwhile| NeverReached(&log, meanwhile, std::cell::Cell::new(false));
    add(
        d,
        PROJECT,
        Some(&server(&open)),
        "Plans",
        None,
        some(&["user_web"]),
        "Hana",
    )
    .unwrap_err();
    set_agents(
        d,
        PROJECT,
        Some(&server(&more)),
        &c.id,
        some(&["ada"]),
        "Hana",
    )
    .unwrap_err();
    let only = some(&["user_web"]);
    set_people(d, PROJECT, Some(&server(&nothing)), &c.id, only, "Hana").unwrap_err();
    remove(d, PROJECT, Some(&server(&nothing)), &c.id, "Hana").unwrap_err();
    assert_eq!(done(d), ["\"channel_add\""]);
    assert_eq!(here(d)[0].agents, some(&["ada", "bo", "cy"]));
    assert_eq!(here(d)[0].people, some(&["user_web", "user_eve"]));
}

/// Answers each write with something Yoke can't read, having made it when `makes`; then can't be
/// reached at all when `gone`.
struct Unread<'a> {
    log: &'a Log,
    makes: bool,
    gone: bool,
    asked: std::cell::Cell<bool>,
}

impl Server for Unread<'_> {
    fn ask(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> std::result::Result<Value, Refusal> {
        let lost = |why: &str| {
            Err(Refusal {
                code: None,
                why: why.into(),
            })
        };
        if method != "GET" {
            self.asked.set(true);
            if self.makes {
                self.log.ask(method, path, body)?;
            }
            return lost(crate::project_tasks::UNREAD_WRITE);
        }
        if self.gone && self.asked.get() {
            return lost("Yoke can't reach the project server: timed out.");
        }
        self.log.ask(method, path, body)
    }
}

#[test]
fn a_change_whose_answer_couldnt_be_read_is_settled_by_reading_the_channels_again() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (c, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    let server = |makes, gone| Unread {
        log: &log,
        makes,
        gone,
        asked: std::cell::Cell::new(false),
    };
    let only = |who: &str, server: &Unread| {
        set_agents(d, PROJECT, Some(server), &c.id, some(&[who]), "Hana").map(drop)
    };
    only("ada", &server(true, false)).unwrap();
    assert_eq!(here(d)[0].agents, some(&["ada"]));
    // The channels were read and don't show it, so nothing is left to wonder about.
    let said = only("bo", &server(false, false)).unwrap_err().to_string();
    assert_eq!(
        said,
        "The project server doesn't show that change. Try again."
    );
    // They couldn't be read either: said once.
    let said = only("bo", &server(false, true)).unwrap_err().to_string();
    assert_eq!(said, "Yoke couldn't read the project server's answer. Yoke couldn't check whether the change was made: look at the channel again once the server can be reached.");
}

#[test]
fn an_older_channel_whose_adding_wasnt_answered_isnt_taken_for_the_change_asked_for() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let (c, _) = channels::add(d, PROJECT, "Plans", None, None, "Hana").unwrap();
    moved(d);
    let log = Log::new();
    let server = Unread {
        log: &log,
        makes: false,
        gone: false,
        asked: std::cell::Cell::new(false),
    };
    let said = set_agents(d, PROJECT, Some(&server), &c.id, some(&["ada"]), "Hana");
    assert_eq!(said.unwrap_err().to_string(), "Yoke couldn't read the project server's answer, so it can't tell whether one of this project's channels was added there. Try again in a moment.");
}

#[test]
fn reading_the_latest_channels_adds_none_to_the_server() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let (plans, _) = add(d, PROJECT, Some(&log), "Plans", None, None, "Hana").unwrap();
    let (old, _) = channels::add(d, PROJECT, "Old", None, None, "Hana").unwrap();
    channels::add(d, PROJECT, "Older", None, None, "Hana").unwrap();
    for id in [&plans.id, &old.id] {
        assert_eq!(
            latest(d, PROJECT, Some(&log), id).unwrap().channels.len(),
            4
        );
        assert_eq!(log.channels.borrow().len(), 1);
    }
    // Removing one that isn't there leaves the others out of it too.
    remove(d, PROJECT, Some(&log), &old.id, "Hana").unwrap();
    let names: BTreeSet<String> = here(d).into_iter().map(|c| c.name).collect();
    assert_eq!(names, BTreeSet::from(["Older".into(), "Plans".into()]));
    let there = log.channels.borrow();
    assert!(!there.iter().any(|c| c["name"] == "Older"), "{there:?}");
}

/// Everything is stopped while the server answers the first request like `at`.
struct StopAt<'a> {
    log: &'a Log,
    dir: &'a Path,
    at: &'a str,
    asked: std::cell::RefCell<Vec<String>>,
}

impl Server for StopAt<'_> {
    fn ask(&self, m: &str, p: &str, b: Option<Value>) -> std::result::Result<Value, Refusal> {
        let asked = format!("{m} {p}");
        let stop = asked == self.at;
        self.asked.borrow_mut().push(asked);
        let said = self.log.ask(m, p, b);
        if stop {
            std::fs::write(self.dir.join(crate::stop::FILE), "{}").unwrap();
        }
        said
    }
}

#[test]
fn stop_pressed_while_the_latest_channels_are_read_sends_nothing_more() {
    for at in ["GET /members", "POST /channels", "GET /channels"] {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        moved(d);
        let log = Log::new();
        // Asked for before, with no answer: they are asked for again, or the list would show them
        // twice.
        let mut last = String::new();
        for name in ["One", "Two"] {
            let people = some(&["user_web"]);
            let (c, _) = channels::add(d, PROJECT, name, None, people, "Hana").unwrap();
            channels::asked_as(d, PROJECT, &c.id, None).unwrap();
            last = c.id;
        }
        let asked = Default::default();
        let log = &log;
        let server = StopAt {
            log,
            dir: d,
            at,
            asked,
        };
        let done = latest(d, PROJECT, Some(&server), &last);
        assert_eq!(server.asked.borrow().last().unwrap(), at);
        // The last answer may have come whole. Before it, the host is told why.
        if at != "GET /channels" {
            let why = done.unwrap_err().to_string();
            assert!(why.contains("Everything is stopped"), "{why}");
        }
        let asked = server.asked.borrow().len();
        latest(d, PROJECT, Some(&server), &last).unwrap_err();
        assert_eq!(server.asked.borrow().len(), asked, "{at}");
    }
}

#[test]
fn stop_pressed_before_a_private_channel_is_added_for_its_change_adds_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    moved(d);
    let log = Log::new();
    let people = some(&["user_web"]);
    let (c, _) = channels::add(d, PROJECT, "Plans", None, people, "Hana").unwrap();
    let server = StopAt {
        log: &log,
        dir: d,
        at: "GET /members",
        asked: Default::default(),
    };
    let why = remove(d, PROJECT, Some(&server), &c.id, "Hana").unwrap_err();
    assert!(why.to_string().contains("Everything is stopped"), "{why}");
    assert_eq!(*server.asked.borrow(), ["GET /members"]);
    assert_eq!(here(d).len(), 1);
}
