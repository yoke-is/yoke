use super::*;
use crate::chat::Threads;
use crate::project_tasks::tests::{tracker, Fake};
use serde_json::json;
use std::cell::{Cell, RefCell};

const ID: &str = "p1";

/// What the server does with one ask, before or instead of the stand-in's own answer.
type Meddle<'a> = dyn Fn(&str, &Fake) -> Option<Result<Value, Refusal>> + 'a;

/// The stand-in server, with what it was asked and a way to get between.
struct Seen<'a> {
    fake: &'a Fake,
    asked: RefCell<Vec<String>>,
    /// The paths asked for once only.
    once: RefCell<Vec<String>>,
    meddle: Box<Meddle<'a>>,
}

impl<'a> Seen<'a> {
    fn new(
        fake: &'a Fake,
        meddle: impl Fn(&str, &Fake) -> Option<Result<Value, Refusal>> + 'a,
    ) -> Self {
        Seen {
            fake,
            asked: RefCell::default(),
            once: RefCell::default(),
            meddle: Box::new(meddle),
        }
    }

    fn finished(&self) -> bool {
        let asked = self.asked.borrow();
        asked.iter().any(|a| a == "POST /import/finish")
    }
}

impl Server for Seen<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let what = format!("{method} {path}");
        self.asked.borrow_mut().push(what.clone());
        match (self.meddle)(&what, self.fake) {
            Some(answer) => answer,
            None => self.fake.ask(method, path, body),
        }
    }
    fn ask_once(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        self.once.borrow_mut().push(path.to_string());
        self.ask(method, path, body)
    }
}

fn refusal(code: Option<&str>, why: &str) -> Refusal {
    Refusal {
        code: code.map(str::to_string),
        why: why.into(),
    }
}

/// A stand-in project on this Mac with its tasks in a real bd, and Yoke's own folder.
struct Rig {
    app: tempfile::TempDir,
    _folder: tempfile::TempDir,
    bd: Bd,
    project: Project,
    threads: Threads,
    running: Cell<bool>,
    /// Everything is stopped while the thread is read, just before the finish.
    stop_at_chat: Cell<bool>,
    /// Why the project can't move.
    refused: RefCell<Option<String>>,
    _alone: std::sync::MutexGuard<'static, ()>,
}

/// Held by each test that moves, or that changes the folder of a project with a move's record: either is
/// refused while a move is under way.
pub(crate) static MOVES: Mutex<()> = Mutex::new(());

fn room() -> Room {
    Room {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        on_test_server: false,
        people: 2,
    }
}

impl Rig {
    fn new() -> Option<Rig> {
        let (folder, bd) = tracker()?;
        let app = tempfile::tempdir().unwrap();
        let project = serde_json::from_value(json!({ "id": ID, "name": "Site",
            "folder": folder.path(), "kitchen": { "host": "local", "name": "k" } }))
        .unwrap();
        Some(Rig {
            threads: Threads::new(app.path()),
            app,
            _folder: folder,
            bd,
            project,
            running: Cell::new(true),
            stop_at_chat: Cell::new(false),
            refused: RefCell::default(),
            _alone: MOVES.lock().unwrap_or_else(|e| e.into_inner()),
        })
    }

    fn dir(&self) -> &Path {
        self.app.path()
    }

    fn run(&self, server: &dyn Server) -> Result<Binding, String> {
        Move {
            dir: self.dir(),
            project: &self.project,
            bd: &self.bd,
            server,
            room: &room(),
            by: Actor {
                name: "Ada".into(),
                kind: "person".into(),
                id: None,
            },
            running: &|| self.running.get(),
            now: &|| 1_800_000_000_000,
            refused: &|| self.refused.borrow().clone(),
            said: &|| {
                if self.stop_at_chat.get() {
                    self.running.set(false);
                }
                let said = self.threads.load(ID).map_err(|e| e.to_string())?;
                Ok(said.len())
            },
            start_chat: &|from| crate::project_chat::start(self.dir(), &self.threads, ID, from),
        }
        .run()
    }

    fn config(&self) -> String {
        std::fs::read_to_string(self._folder.path().join(".beads/config.yaml")).unwrap()
    }

    /// Whether bd takes a write, asked with one that changes nothing.
    fn bd_takes_writes(&self) -> bool {
        let out = std::process::Command::new("bd")
            .args(["update", "tt-3", "--title", "Other"])
            .env("PATH", &self.bd.path)
            .env_remove("BEADS_DIR")
            .env_remove("BEADS_DB")
            .current_dir(self._folder.path())
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stderr).to_string();
        assert!(out.status.success() || said.contains("read-only"), "{said}");
        out.status.success()
    }

    fn log(&self) -> Vec<(u64, String, String)> {
        let log = audit::read(self.dir(), ID).unwrap();
        let line = |e: audit::Entry| (e.at, e.actor.name, e.action);
        let moves = log.entries.into_iter().filter(|e| e.kind == "server_move");
        moves.map(line).collect()
    }

    fn say(&self, text: &str) {
        let said = json!({ "type": "sent", "id": format!("s-{text}"), "at": 1, "text": text,
            "to": ID, "label": "k" });
        let event = serde_json::from_value(said).unwrap();
        self.threads.add_from_server(ID, &[event]).unwrap();
    }

    /// Everything is as it was before the move was asked for.
    fn unmoved(&self, config: &str) {
        assert_eq!(self.config(), config, "bd's settings");
        assert!(self.bd_takes_writes());
        assert_eq!(read(self.dir(), ID).unwrap(), None);
        assert_eq!(
            crate::bd_mirror::kept_here(self.dir(), &self.project),
            Ok(false)
        );
        assert!(!crate::project_chat::synced(self.dir(), ID));
        assert!(keep_room(self.dir(), ID).is_ok());
        let end = self.log().pop().unwrap().2;
        let nothing = "The move to the project server didn't go through, and nothing was moved";
        assert!(end.starts_with(nothing), "{end}");
    }
}

#[test]
fn a_move_locks_bd_saves_where_it_went_and_logs_who_and_when() {
    let Some(rig) = Rig::new() else { return };
    rig.say("before");
    let fake = Fake::default();
    let server = Seen::new(&fake, |what, _| {
        // While it moves, the project doesn't count as moved, so its chat and copy wait.
        if what == "POST /import" {
            assert_eq!(
                crate::bd_mirror::kept_here(rig.dir(), &rig.project),
                Ok(false)
            );
            assert!(keep_room(rig.dir(), ID).is_err());
        }
        None
    });
    rig.run(&server).unwrap();
    // Sent again after a Stop, the finish could still move it.
    assert_eq!(*server.once.borrow(), ["/import/finish"]);

    assert!(!rig.bd_takes_writes());
    assert_eq!(fake.task("tt-2")["title"], "Task");
    let saved: Value =
        serde_json::from_slice(&std::fs::read(rig.dir().join("project-server/p1.json")).unwrap())
            .unwrap();
    assert_eq!(
        saved,
        json!({ "relay": "https://yoke.is", "room": "r1", "by": "Ada",
            "asked": 1_800_000_000_000_u64, "moved": 1_800_000_000_000_u64, "chat_from": 1,
            "folder": rig.bd.folder })
    );
    assert_eq!(
        crate::bd_mirror::kept_here(rig.dir(), &rig.project),
        Ok(true)
    );
    assert_eq!(project_tasks::room_of(rig.dir(), ID), Ok(Some("r1".into())));
    assert_eq!(
        rig.log(),
        [
            (1_800_000_000_000, "Ada".into(), "Asked to move the project's tasks and memories to its project server".into()),
            (1_800_000_000_000, "Ada".into(), "Moved the project to its project server: 3 tasks, 1 comments, 0 memories. This can't be undone".to_string()),
        ]
    );
    // The chat starts from here: what was said before stays on this Mac.
    let place = crate::project_chat::read(rig.dir(), ID).unwrap();
    assert_eq!((place.start, place.posted), (1, 1));
    // The room now holds the only live copy, and the project doesn't move twice.
    assert_eq!(keep_room(rig.dir(), ID).unwrap_err(), KEPT);
    let again = rig.run(&server).unwrap_err();
    assert_eq!(again, "This project is already on its server.");
}

#[test]
fn a_refused_or_failed_move_leaves_everything_as_it_was() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    // Refused at once, refused part way, and cut off while it is compared.
    for (at, code, left) in [
        ("GET /import?after=0", Some("host_only"), false),
        ("POST /import", Some("bad_title"), true),
        ("GET /import?after=1", None, false),
    ] {
        let fake = Fake::default();
        let server = Seen::new(&fake, |what, _| {
            (what == at).then(|| Err(refusal(code, "the server said no")))
        });
        let why = rig.run(&server).unwrap_err();
        let said = match left {
            true => format!("the server said no {LEFT}"),
            false => "the server said no".to_string(),
        };
        assert_eq!(why, said, "{at}");
        assert_eq!(rig.log().pop().unwrap().2.contains(LEFT), left, "{at}");
        // What was sent is taken off the server again.
        let held = fake.ask("GET", "/import?after=0", None).unwrap();
        assert_eq!(held["tasks"], json!([]), "{at}");
        // Only the finish deletes the room's sealed copy, and it was never asked for.
        assert!(!server.finished(), "{at}");
        rig.unmoved(&config);
    }
    // The finish itself refused: the server says the tasks are still bd's.
    let fake = Fake::default();
    let server = Seen::new(&fake, |what, _| {
        (what == "POST /import/finish").then(|| Err(refusal(Some("import_differs"), "differs")))
    });
    assert_eq!(rig.run(&server).unwrap_err(), "differs");
    rig.unmoved(&config);
}

#[test]
fn what_was_said_before_a_later_move_stays_here_after_an_earlier_one_failed() {
    let Some(rig) = Rig::new() else { return };
    let fake = Fake::default();
    let fails = Seen::new(&fake, |what, _| {
        (what == "GET /import?after=1").then(|| Err(refusal(None, "offline")))
    });
    rig.run(&fails).unwrap_err();
    // Even a place kept from some earlier try doesn't count.
    crate::project_chat::start(rig.dir(), &rig.threads, ID, None).unwrap();
    rig.say("only on this Mac");
    rig.run(&fake).unwrap();
    let place = crate::project_chat::read(rig.dir(), ID).unwrap();
    assert_eq!((place.start, place.posted), (1, 1));
}

#[test]
fn a_move_whose_end_is_unknown_keeps_bd_shut_until_the_server_says() {
    let Some(rig) = Rig::new() else { return };
    let fake = Fake::default();
    let lost = Cell::new(false);
    let server = Seen::new(&fake, |what, fake| {
        if what == "POST /import/finish" {
            lost.set(true);
            // It reached the server, whose answer didn't come back.
            let held = json!({ "import": "run-1", "tasks": 3, "comments": 1, "memories": 0 });
            fake.ask("POST", "/import/finish", Some(held)).unwrap();
        }
        lost.get().then(|| Err(refusal(None, "offline")))
    });
    assert_eq!(
        rig.run(&server).unwrap_err(),
        format!("{UNSURE} {CHECK_AGAIN} offline")
    );
    assert!(!rig.bd_takes_writes());
    assert_eq!(read(rig.dir(), ID).unwrap().unwrap().moved, None);
    assert_eq!(
        crate::bd_mirror::kept_here(rig.dir(), &rig.project),
        Ok(false)
    );
    assert_eq!(keep_room(rig.dir(), ID).unwrap_err(), MAYBE_KEPT);
    // It is offered to be finished whatever its room is like now, without asking any server.
    let see = |room: Option<&Room>| {
        look(
            rig.dir(),
            &rig.project,
            true,
            room,
            &|_| unreachable!("its server was asked"),
            &|| unreachable!("a move already started isn't held up"),
            &|_| unreachable!("its record says enough"),
        )
    };
    let other = Room {
        room: "r2".into(),
        on_test_server: true,
        ..room()
    };
    assert_eq!(see(None), Ok(State::Unfinished { people: 0 }));
    assert_eq!(see(Some(&other)), Ok(State::Unfinished { people: 2 }));
    // And only in the room it went to.
    for live in [None, Some(other)] {
        let to = target(rig.dir(), ID, live).unwrap();
        assert_eq!((&*to.relay, &*to.room), ("https://yoke.is", "r1"));
    }

    // Reached again, it says the project is there.
    rig.run(&fake).unwrap();
    assert_eq!(
        crate::bd_mirror::kept_here(rig.dir(), &rig.project),
        Ok(true)
    );
    assert!(!rig.bd_takes_writes());
    assert_eq!(
        rig.log().pop().unwrap().2,
        "Moved the project to its project server. This can't be undone"
    );
}

#[test]
fn a_move_whose_end_is_unknown_never_says_one_writes_doubt_is_the_moves() {
    let Some(rig) = Rig::new() else { return };
    let fake = Fake::default();
    let doubt = format!(
        "The project server may have done that already. {}",
        project_tasks::SIGN_IN_AGAIN
    );
    for (why, said) in [
        (doubt.as_str(), project_tasks::SIGN_IN_AGAIN),
        (
            project_tasks::UNREAD_WRITE,
            "Yoke couldn't read the project server's answer.",
        ),
    ] {
        // The finish and all that is asked after it, the drop of what was sent included.
        let lost = Cell::new(false);
        let server = Seen::new(&fake, |what, _| {
            lost.set(lost.get() || what == "POST /import/finish");
            lost.get().then(|| Err(refusal(None, why)))
        });
        assert_eq!(
            rig.run(&server).unwrap_err(),
            format!("{UNSURE} {CHECK_AGAIN} {said}")
        );
        assert!(!rig.bd_takes_writes());
    }
}

#[test]
fn what_is_said_while_a_moves_end_is_unknown_goes_to_the_server() {
    let Some(rig) = Rig::new() else { return };
    rig.say("before");
    // The finish gets there, but its answer and every later one are lost.
    let fake = Fake::default();
    let away = Cell::new(false);
    let server = Seen::new(&fake, |what, fake| {
        if what == "POST /import/finish" {
            away.set(true);
            let held = json!({ "import": "run-1", "tasks": 3, "comments": 1, "memories": 0 });
            fake.ask("POST", "/import/finish", Some(held)).unwrap();
        }
        away.get().then(|| Err(refusal(None, "offline")))
    });
    assert!(rig.run(&server).unwrap_err().starts_with(UNSURE));
    rig.say("in between");

    // Still out of reach at the next try, which mustn't forget where the chat starts.
    assert!(rig.run(&server).unwrap_err().starts_with(UNSURE));
    rig.say("later");
    away.set(false);
    rig.run(&server).unwrap();
    let place = crate::project_chat::read(rig.dir(), ID).unwrap();
    assert_eq!((place.start, place.posted), (1, 1));
}

#[test]
fn a_finish_that_moved_nothing_doesnt_say_where_the_chat_of_the_next_one_starts() {
    let Some(rig) = Rig::new() else { return };
    rig.say("before");
    let fake = Fake::default();
    let away = Cell::new(false);
    let server = Seen::new(&fake, |what, _| {
        if what == "POST /import/finish" {
            away.set(true);
        }
        away.get().then(|| Err(refusal(None, "offline")))
    });
    assert!(rig.run(&server).unwrap_err().starts_with(UNSURE));
    // Said while the project was still only here.
    rig.say("in between");
    let server = Seen::new(&fake, |what, _| {
        if what == "POST /import/finish" {
            rig.say("while it finishes");
        }
        None
    });
    rig.run(&server).unwrap();
    let place = crate::project_chat::read(rig.dir(), ID).unwrap();
    assert_eq!((place.start, place.posted), (2, 2));
}

#[test]
fn a_move_that_cant_keep_where_its_chat_starts_moves_nothing() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    let thread = rig.dir().join("threads").join(format!("{ID}.jsonl"));
    std::fs::create_dir_all(&thread).unwrap();
    let fake = Fake::default();
    let server = Seen::new(&fake, |_, _| None);
    let why = rig.run(&server).unwrap_err();
    assert!(why.contains("couldn't read the project's chat"), "{why}");
    assert!(!server.finished());
    rig.unmoved(&config);
}

#[test]
fn a_move_cut_short_by_a_quit_is_opened_again_when_the_server_has_nothing() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    let binding = Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        nothing_there: false,
        folder: None,
        chat_from: None,
    };
    write(rig.dir(), ID, &binding).unwrap();
    rig.bd.lock().unwrap();
    let fake = Fake::default();
    let tries = Cell::new(0);
    let server = Seen::new(&fake, |_, _| {
        tries.set(tries.get() + 1);
        (tries.get() == 1).then(|| Err(refusal(None, "offline")))
    });
    assert_eq!(rig.run(&server).unwrap_err(), "offline");
    rig.unmoved(&config);
}

#[test]
fn a_lost_finish_the_server_never_took_moves_nothing() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    let fake = Fake::default();
    let server = Seen::new(&fake, |what, _| {
        (what == "POST /import/finish").then(|| Err(refusal(None, "offline")))
    });
    let why = rig.run(&server).unwrap_err();
    assert_eq!(why, "offline");
    rig.unmoved(&config);
    // Nor can that finish move anything by getting there late, now that bd takes writes.
    let held = json!({ "import": "run-1", "tasks": 3, "comments": 1, "memories": 0 });
    let late = fake.ask("POST", "/import/finish", Some(held)).unwrap_err();
    assert_eq!(late.code.as_deref(), Some("import_unknown"));
}

#[test]
fn a_project_the_server_already_has_is_moved_even_with_no_record_of_it_here() {
    let Some(rig) = Rig::new() else { return };
    let fake = Fake::default();
    rig.run(&fake).unwrap();
    std::fs::remove_file(path(rig.dir(), ID)).unwrap();
    rig.run(&fake).unwrap();
    assert!(!rig.bd_takes_writes());
    assert_eq!(
        crate::bd_mirror::kept_here(rig.dir(), &rig.project),
        Ok(true)
    );
    assert_eq!(
        rig.log().pop().unwrap().2,
        "Moved the project to its project server. This can't be undone"
    );
}

/// The project in `rig` as another one that uses its bd, whose room is `r2`.
fn other(rig: &Rig) -> Bd {
    Bd {
        folder: rig.bd.folder.clone(),
        path: rig.bd.path.clone(),
        room: "r2".into(),
    }
}

#[test]
fn a_bd_another_moved_project_uses_is_never_opened_or_moved_again() {
    let Some(rig) = Rig::new() else { return };
    other(&rig).lock().unwrap();
    let config = rig.config();
    // A first move, and one cut short by a quit before the other project moved.
    let left = Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        nothing_there: false,
        folder: None,
        chat_from: None,
    };
    for before in [None, Some(left)] {
        if let Some(b) = &before {
            write(rig.dir(), ID, b).unwrap();
        }
        let fake = Fake::default();
        let server = Seen::new(&fake, |_, _| None);
        assert_eq!(rig.run(&server).unwrap_err(), project_tasks::TAKEN);
        assert!(!server.finished());
        assert_eq!(rig.config(), config);
        assert!(!rig.bd_takes_writes());
        assert_eq!(read(rig.dir(), ID).unwrap(), None);
        assert_eq!(rig.log().pop().unwrap().2, NOTHING);
    }
}

#[test]
fn a_bd_shut_by_a_move_whose_record_was_lost_stays_shut_until_the_server_answers() {
    let Some(rig) = Rig::new() else { return };
    rig.bd.lock().unwrap();
    let away = Says(Err(refusal(None, "offline")));
    let why = rig.run(&away).unwrap_err();
    assert_eq!(why, format!("{UNSURE} {CHECK_AGAIN} offline"));
    assert!(!rig.bd_takes_writes());
    // It says nothing moved, so the project moves.
    rig.run(&Fake::default()).unwrap();
    assert_eq!(
        crate::bd_mirror::kept_here(rig.dir(), &rig.project),
        Ok(true)
    );
}

#[test]
fn a_first_move_that_fails_leaves_a_bd_with_no_settings_file_free_to_move() {
    let Some(rig) = Rig::new() else { return };
    std::fs::remove_file(rig._folder.path().join(".beads/config.yaml")).unwrap();
    let away = Says(Err(refusal(None, "offline")));
    assert_eq!(rig.run(&away).unwrap_err(), "offline");
    assert_eq!(read(rig.dir(), ID).unwrap(), None);
    assert!(rig.bd_takes_writes());
    rig.run(&Fake::default()).unwrap();
    assert!(!rig.bd_takes_writes());
}

#[test]
fn bd_settings_that_cant_be_read_are_never_replaced() {
    let Some(rig) = Rig::new() else { return };
    let config = rig._folder.path().join(".beads/config.yaml");
    let mut theirs = std::fs::read(&config).unwrap();
    theirs.extend(b"# caf\xe9\n");
    std::fs::write(&config, &theirs).unwrap();
    // Refused before anything is sent.
    let why = rig.run(&Fake::default()).unwrap_err();
    assert!(why.contains("Save it as UTF-8"), "{why}");
    assert_eq!(std::fs::read(&config).unwrap(), theirs);
    assert_eq!(read(rig.dir(), ID).unwrap(), None);

    // A move cut short before goes on to shut bd.
    let left = Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        nothing_there: false,
        folder: None,
        chat_from: None,
    };
    write(rig.dir(), ID, &left).unwrap();
    rig.run(&Fake::default()).unwrap_err();
    assert_eq!(std::fs::read(&config).unwrap(), theirs);
}

#[test]
fn a_move_whose_folder_is_away_is_settled_and_opens_bd_once_it_is_back() {
    let Some(mut rig) = Rig::new() else { return };
    let config = rig.config();
    let binding = Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        nothing_there: false,
        folder: None,
        chat_from: None,
    };
    write(rig.dir(), ID, &binding).unwrap();
    rig.bd.lock().unwrap();
    let away = rig.dir().join("away");
    let home = std::mem::replace(&mut rig.bd.folder, away);
    let see = look(
        rig.dir(),
        &rig.project,
        true,
        None,
        &|_| unreachable!(),
        &|| None,
        &|_| false,
    );
    assert_eq!(see, Ok(State::Unfinished { people: 0 }));
    let why = rig.run(&Fake::default()).unwrap_err();
    assert!(why.contains("can't find the project's folder"), "{why}");
    // The server holds nothing, so the project can be removed, but its bd isn't forgotten.
    assert!(keep_room(rig.dir(), ID).is_ok());
    assert!(read(rig.dir(), ID).unwrap().unwrap().nothing_there);

    // The server isn't needed for that, and its room may be gone by then.
    rig.bd.folder = home;
    let gone = Says(Err(refusal(Some("not_found"), "gone")));
    assert_eq!(rig.run(&gone).unwrap_err(), REOPENED);
    rig.unmoved(&config);
}

#[test]
fn a_try_again_signed_in_as_someone_else_keeps_bd_shut() {
    let Some(rig) = Rig::new() else { return };
    let binding = Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        nothing_there: false,
        folder: None,
        chat_from: None,
    };
    write(rig.dir(), ID, &binding).unwrap();
    rig.bd.lock().unwrap();
    let not_theirs = Says(Err(refusal(Some("not_member"), project_tasks::NOT_THEIRS)));
    let why = rig.run(&not_theirs).unwrap_err();
    assert_eq!(why, "Yoke couldn't confirm whether the project server finished the move, so bd on this Mac stays read-only until it can. Only the person who shared this project can do that on its server. Sign in to Yoke as them, then try again.");
    assert!(!rig.bd_takes_writes());
    assert!(read(rig.dir(), ID).unwrap().is_some());
}

#[test]
fn a_stop_just_before_the_finish_moves_nothing() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    let fake = Fake::default();
    // Its last page read back, all that is left is the finish.
    let server = Seen::new(&fake, |what, _| {
        if what == "GET /import?after=2" {
            rig.running.set(false);
        }
        None
    });
    let why = rig.run(&server).unwrap_err();
    assert_eq!(why, format!("{STOPPED} {LEFT}"));
    assert!(!server.finished());
    rig.unmoved(&config);
}

#[test]
fn a_stop_while_the_chat_is_read_before_the_finish_moves_nothing() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    rig.stop_at_chat.set(true);
    let fake = Fake::default();
    let server = Seen::new(&fake, |_, _| None);
    let why = rig.run(&server).unwrap_err();
    assert_eq!(why, format!("{STOPPED} {LEFT}"));
    assert!(!server.finished());
    rig.unmoved(&config);
}

#[test]
fn a_stop_while_finishing_an_earlier_move_never_says_nothing_moved() {
    let Some(rig) = Rig::new() else { return };
    rig.bd.lock().unwrap();
    let fake = Fake::default();
    let server = Seen::new(&fake, |_, _| {
        rig.running.set(false);
        None
    });
    let why = rig.run(&server).unwrap_err();
    assert!(why.starts_with(UNSURE) && !why.contains(STOPPED), "{why}");
    assert!(!rig.bd_takes_writes());
}

#[test]
fn a_viewer_who_finishes_a_move_is_told_who_can() {
    let Some(rig) = Rig::new() else { return };
    write(rig.dir(), ID, &started()).unwrap();
    rig.bd.lock().unwrap();
    // The server checks what the person may do in the project before whose it is.
    let fake = Fake::default();
    let server = Seen::new(&fake, |what, _| {
        let said = match what.starts_with("GET") {
            true => refusal(Some("host_only"), project_tasks::NOT_THEIRS),
            false => refusal(
                Some("viewer"),
                "The project server refused what Yoke asked.",
            ),
        };
        Some(Err(said))
    });
    // So when the move can only be settled, which asks nothing first.
    for refused in [None, Some("Blue uses the same bd.".to_string())] {
        rig.refused.replace(refused);
        assert_eq!(
            rig.run(&server).unwrap_err(),
            format!("{UNSURE} {}", project_tasks::NOT_THEIRS)
        );
        assert!(!rig.bd_takes_writes());
    }
}

#[test]
fn a_records_server_is_signed_in_to_only_when_yoke_knows_it() {
    let app = tempfile::tempdir().unwrap();
    let binding = Binding {
        relay: "https://elsewhere.example".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        nothing_there: false,
        folder: None,
        chat_from: None,
    };
    write(app.path(), ID, &binding).unwrap();
    target(app.path(), ID, Some(room())).unwrap_err();
    // Nor is a room deleted while a record that may name it can't be read.
    assert!(keep_room_id(app.path(), "r2").is_ok());
    std::fs::write(path(app.path(), "p2"), "{").unwrap();
    let why = keep_room_id(app.path(), "r2").unwrap_err();
    assert!(why.contains("project-server/p2.json"), "{why}");
}

#[test]
fn a_first_move_goes_to_the_projects_own_room_on_the_live_server() {
    let app = tempfile::tempdir().unwrap();
    assert_eq!(target(app.path(), ID, Some(room())), Ok(room()));
    let staging = Room {
        on_test_server: true,
        ..room()
    };
    for live in [None, Some(staging)] {
        let why = target(app.path(), ID, live).unwrap_err();
        assert_eq!(why, "Share this project on Yoke's live server first.");
    }
}

#[test]
fn stop_ends_a_move_before_its_finish_and_moves_nothing() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    let fake = Fake::default();
    let server = Seen::new(&fake, |what, _| {
        if what == "POST /import" {
            rig.running.set(false);
        }
        None
    });
    // Nothing goes out to take back what was sent, so it is said to be there.
    let why = rig.run(&server).unwrap_err();
    assert_eq!(why, format!("{STOPPED} {LEFT}"));
    assert_eq!(*server.asked.borrow().last().unwrap(), "POST /import");
    assert!(!server.finished());
    rig.unmoved(&config);
    let asked = server.asked.borrow().len();
    assert_eq!(rig.run(&server).unwrap_err(), STOPPED);
    assert_eq!(
        server.asked.borrow().len(),
        asked,
        "nothing goes out while stopped"
    );
}

#[test]
fn a_move_that_cant_be_logged_doesnt_start() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    std::fs::write(rig.dir().join("audit"), "in the way").unwrap();
    let fake = Fake::default();
    let server = Seen::new(&fake, |_, _| None);
    let why = rig.run(&server).unwrap_err();
    assert!(why.starts_with("Nothing was moved: the audit log"), "{why}");
    assert!(server.asked.borrow().is_empty());
    assert_eq!(rig.config(), config);
    assert_eq!(read(rig.dir(), ID).unwrap(), None);
}

/// Answers every ask the same.
#[derive(Clone)]
struct Says(Result<Value, Refusal>);

impl Server for Says {
    fn ask(&self, _: &str, _: &str, _: Option<Value>) -> Result<Value, Refusal> {
        self.0.clone()
    }
}

#[test]
fn only_the_creator_of_a_shared_project_in_bd_on_this_mac_is_offered_the_move() {
    let app = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    std::fs::create_dir(folder.path().join(".beads")).unwrap();
    let on = |host: &str, folder: &Path| -> Project {
        serde_json::from_value(json!({ "id": ID, "name": "Site", "folder": folder,
            "kitchen": { "host": host, "name": "k" } }))
        .unwrap()
    };
    let here = on("local", folder.path());
    let says = |answer: Result<Value, Refusal>| {
        move |_: &Room| -> Box<dyn Server> { Box::new(Says(answer.clone())) }
    };
    let yes = says(Ok(json!({})));
    let see = |p: &Project, in_bd, room: Option<&Room>, s: &dyn Fn(&Room) -> Box<dyn Server>| {
        look(app.path(), p, in_bd, room, s, &|| None, &|_| false)
    };

    assert_eq!(
        see(&here, true, Some(&room()), &yes),
        Ok(State::Ready {
            people: 2,
            refused: None
        })
    );
    let not_theirs = says(Err(refusal(Some("host_only"), "no")));
    assert_eq!(
        see(&here, true, Some(&room()), &not_theirs),
        Ok(State::Hidden)
    );
    assert_eq!(
        see(&on("mini", folder.path()), true, Some(&room()), &yes),
        Ok(State::Hidden)
    );
    assert_eq!(
        see(&on("local", app.path()), true, Some(&room()), &yes),
        Ok(State::Hidden)
    );
    assert_eq!(see(&here, false, Some(&room()), &yes), Ok(State::Hidden));
    assert_eq!(see(&here, true, None, &yes), Ok(State::ShareFirst));
    let staging = Room {
        on_test_server: true,
        ..room()
    };
    assert_eq!(
        see(&here, true, Some(&staging), &yes),
        Ok(State::LiveServerFirst)
    );
    // Moved from elsewhere, with no record of it on this Mac.
    let there = says(Err(refusal(Some("tasks_on_server"), "there")));
    assert_eq!(
        see(&here, true, Some(&room()), &there),
        Ok(State::Unfinished { people: 2 })
    );
    // Not knowing who made it isn't an offer.
    let away = says(Err(refusal(None, "Yoke can't reach the project server.")));
    assert_eq!(
        see(&here, true, Some(&room()), &away).unwrap_err(),
        "Yoke can't reach the project server."
    );
    keep_moved(app.path(), ID);
    assert_eq!(
        see(&here, true, Some(&room()), &away),
        Ok(State::Moved {
            by: "Ada".into(),
            at: 2
        })
    );
}

/// A record of an unfinished move to `r1`.
fn started() -> Binding {
    Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        nothing_there: false,
        folder: None,
        chat_from: None,
    }
}

#[test]
fn a_move_whose_sharing_was_stopped_elsewhere_opens_bd_again() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    // Cut off, then its room was deleted from another Mac: every ask gets the relay's `no_room`.
    write(rig.dir(), ID, &started()).unwrap();
    rig.bd.lock().unwrap();
    let gone = Says(Err(refusal(
        Some("no_room"),
        "The project server refused (404 no_room).",
    )));
    let why = rig.run(&gone).unwrap_err();
    assert_eq!(why, "Sharing for this project was stopped, so its project server holds nothing of it, and nothing was moved. To move the project, share it again first.");
    rig.unmoved(&config);

    // The same when it is stopped part way through a move.
    for at in ["POST /import", "POST /import/finish"] {
        let fake = Fake::default();
        let stopped = Cell::new(false);
        let server = Seen::new(&fake, |what, _| {
            stopped.set(stopped.get() || what == at);
            stopped
                .get()
                .then(|| Err(refusal(Some("no_room"), "The project server refused.")))
        });
        let why = rig.run(&server).unwrap_err();
        assert!(
            why.starts_with("Sharing for this project was stopped"),
            "{at}: {why}"
        );
        assert!(!why.contains("Copies already sent"), "{at}: {why}");
        rig.unmoved(&config);
    }

    // Or the account that made it was deleted, which the relay says to whoever asks.
    write(rig.dir(), ID, &started()).unwrap();
    rig.bd.lock().unwrap();
    let erased = Says(Err(refusal(Some("project_erased"), "refused")));
    let why = rig.run(&erased).unwrap_err();
    assert_eq!(why, "The account this project was being moved with was deleted, and what its project server held with it, so nothing was moved. The only copy is the one on this Mac.");
    rig.unmoved(&config);

    // Said once is enough, though the server can't be reached after.
    let fake = Fake::default();
    let stopped = Cell::new(false);
    let server = Seen::new(&fake, |what, _| {
        if stopped.get() {
            return Some(Err(refusal(None, "offline")));
        }
        stopped.set(what == "POST /import/finish");
        stopped
            .get()
            .then(|| Err(refusal(Some("no_room"), "The project server refused.")))
    });
    let why = rig.run(&server).unwrap_err();
    assert!(
        why.starts_with("Sharing for this project was stopped"),
        "{why}"
    );
    rig.unmoved(&config);
}

#[test]
fn a_record_that_cant_be_read_is_never_taken_for_no_move() {
    let Some(rig) = Rig::new() else { return };
    let record = path(rig.dir(), ID);
    let unread = "Yoke can't read its record of whether this project moved to its project server (project-server/p1.json in Yoke's data folder), so it can't tell whether its tasks and chat here are current. Until it can, nothing here is sent there or changed.";
    let bare = |why: &str| !why.contains("os error") && !why.contains(" at line ");
    // One cut short, and one that can't be opened.
    for broken in ["{", ""] {
        let _ = std::fs::remove_file(&record);
        std::fs::create_dir_all(record.parent().unwrap()).unwrap();
        match broken {
            "" => std::fs::create_dir(&record).unwrap(),
            half => std::fs::write(&record, half).unwrap(),
        }
        let state = look(
            rig.dir(),
            &rig.project,
            true,
            Some(&room()),
            &|_| unreachable!("its server isn't asked"),
            &|| None,
            &|_| false,
        );
        let said = serde_json::to_value(state.unwrap()).unwrap();
        assert_eq!(said, json!({ "state": "unreadable", "why": unread }));
        assert_eq!(target(rig.dir(), ID, Some(room())).unwrap_err(), unread);
        assert_eq!(rig.run(&Fake::default()).unwrap_err(), unread);
        let server = project_tasks::server_for(rig.dir(), ID).err();
        assert_eq!(server.as_deref(), Some(unread));
        for why in [
            keep_room(rig.dir(), ID).unwrap_err(),
            keep_room_id(rig.dir(), "r2").unwrap_err(),
        ] {
            assert!(why.contains("project-server/p1.json"), "{why}");
            assert!(bare(&why), "{why}");
        }
        let _ = std::fs::remove_dir(&record);
    }
}

#[test]
fn a_project_whose_room_is_gone_from_the_server_is_told_to_share_it_first() {
    let Some(rig) = Rig::new() else { return };
    for code in ["no_room", "project_erased"] {
        let gone = |_: &Room| -> Box<dyn Server> {
            Box::new(Says(Err(refusal(
                Some(code),
                "The project server refused.",
            ))))
        };
        let state = look(
            rig.dir(),
            &rig.project,
            true,
            Some(&room()),
            &gone,
            &|| None,
            &|_| false,
        );
        let said = serde_json::to_value(state.unwrap()).unwrap();
        assert_eq!(said, json!({ "state": "share_first" }), "{code}");
    }
}

#[test]
fn a_move_that_cant_be_saved_says_so_without_the_systems_own_error() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    std::fs::write(rig.dir().join(DIR), "in the way").unwrap();
    let why = write(rig.dir(), ID, &started()).unwrap_err();
    assert!(
        why.starts_with("Yoke couldn't save where the project moves to"),
        "{why}"
    );
    assert!(!why.contains("os error"), "{why}");
    std::fs::remove_file(rig.dir().join(DIR)).unwrap();
    std::fs::write(rig.dir().join("audit"), "in the way").unwrap();
    let why = rig.run(&Fake::default()).unwrap_err();
    assert!(why.starts_with("Nothing was moved: the audit log"), "{why}");
    assert!(!why.contains("os error"), "{why}");
    assert_eq!(rig.config(), config);
}

#[test]
fn a_project_whose_bd_another_one_uses_isnt_moved() {
    let Some(rig) = Rig::new() else { return };
    let (config, root) = (rig.config(), rig._folder.path());
    let git = |args: &[&str]| {
        let who = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
        let out = std::process::Command::new("git")
            .args(who.iter().chain(&["-c", "commit.gpgsign=false"]))
            .args(args)
            .current_dir(root)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    };
    let elsewhere = tempfile::tempdir().unwrap();
    let tree = elsewhere.path().join("tree");
    git(&["commit", "-q", "--allow-empty", "--no-verify", "-m", "x"]);
    git(&["worktree", "add", "-q", tree.to_str().unwrap()]);
    let project = |id: &str, name: &str, host: &str, folder: &Path| -> Project {
        serde_json::from_value(json!({ "id": id, "name": name, "folder": folder,
            "kitchen": { "host": host, "name": "k" } }))
        .unwrap()
    };
    let home = |p: &Project| {
        let (folder, path) = (p.folder.clone().into(), rig.bd.path.clone());
        let room = String::new();
        Bd { folder, path, room }.home()
    };
    let shared = |others: &[Project]| {
        let all = [std::slice::from_ref(&rig.project), others].concat();
        shared_bd(&rig.project, &all, &home)
    };

    // Itself, one with no bd, and one on another Mac.
    let none = project("p2", "Green", "local", elsewhere.path());
    let far = project("p3", "Far", "mini", root);
    assert_eq!(shared(&[none.clone(), far]), None);
    // A git worktree of the same repository uses its bd.
    let blue = project("p4", "Blue", "local", &tree);
    let others = [none, blue];
    let why = shared(&others).unwrap();
    assert_eq!(why, "Blue uses the same bd as this project, so moving this one would make bd read-only for Blue too, for good. Remove Blue from Yoke or give it a bd of its own, then try again.");
    // So it does once a move of this one shut that bd.
    rig.bd.lock().unwrap();
    assert_eq!(shared(&others), Some(why.clone()));
    rig.bd.unlock().unwrap();
    // One whose folder is away can't be told apart from that.
    let away = project("p5", "Away", "local", &elsewhere.path().join("away"));
    let unknown = shared(&[away]).unwrap();
    assert!(
        unknown.starts_with("Yoke couldn't check whether Away uses the same bd"),
        "{unknown}"
    );

    // The person is told when they ask, and the move itself refuses before anything is sent.
    let yes = |_: &Room| -> Box<dyn Server> { Box::new(Says(Ok(json!({})))) };
    let refused = Some(why.clone());
    let see = |shut: bool| {
        look(
            rig.dir(),
            &rig.project,
            true,
            Some(&room()),
            &yes,
            &|| refused.clone(),
            &|r| {
                assert_eq!(r, "r1");
                shut
            },
        )
    };
    // One whose move was cut off and lost its record is offered to be finished, which opens bd.
    assert_eq!(see(true), Ok(State::Unfinished { people: 2 }));
    assert_eq!(
        see(false),
        Ok(State::Ready {
            people: 2,
            refused: refused.clone()
        })
    );
    rig.refused.replace(refused.clone());
    let fake = Fake::default();
    let server = Seen::new(&fake, |_, _| None);
    assert_eq!(rig.run(&server).unwrap_err(), why);
    assert_eq!(*server.asked.borrow(), ["GET /import?after=0"]);
    assert!(rig.log().is_empty());
    assert_eq!(rig.config(), config);
    assert_eq!(read(rig.dir(), ID).unwrap(), None);
    // One already started, with its record or without, only takes back what it sent.
    for record in [Some(started()), None] {
        if let Some(b) = &record {
            write(rig.dir(), ID, b).unwrap();
        }
        rig.bd.lock().unwrap();
        let fake = Fake::default();
        let server = Seen::new(&fake, |_, _| None);
        assert_eq!(rig.run(&server).unwrap_err(), format!("{NOTHING}. {why}"));
        assert_eq!(*server.asked.borrow(), ["POST /import"]);
        rig.unmoved(&config);
    }
    // One added while the tasks are sent is seen before the finish.
    let refused = rig.refused.take();
    let fake = Fake::default();
    let server = Seen::new(&fake, |what, _| {
        if what == "POST /import" {
            rig.refused.replace(refused.clone());
        }
        None
    });
    assert_eq!(rig.run(&server).unwrap_err(), why);
    assert!(!server.finished());
    rig.unmoved(&config);
    // One that finished is settled, though its record is gone.
    // Not known to have failed when its server can't be asked again.
    let fake = Fake::default();
    let asked = Cell::new(false);
    let once = Seen::new(&fake, |_, _| {
        Some(Err(match asked.replace(true) {
            false => refusal(Some("tasks_on_server"), "there"),
            true => refusal(None, "offline"),
        }))
    });
    assert_eq!(
        rig.run(&once).unwrap_err(),
        format!("{UNSURE} {CHECK_AGAIN} offline")
    );
    assert!(read(rig.dir(), ID).unwrap().is_some());
    std::fs::remove_file(path(rig.dir(), ID)).unwrap();
    let there = Says(Err(refusal(Some("tasks_on_server"), "there")));
    rig.run(&there).unwrap();
    assert!(read(rig.dir(), ID).unwrap().unwrap().moved.is_some());
}

#[test]
fn a_bd_left_shut_is_opened_once_its_folder_is_back_even_if_the_project_is_gone_from_yoke() {
    let Some(mut rig) = Rig::new() else { return };
    let config = rig.config();
    write(rig.dir(), ID, &started()).unwrap();
    rig.bd.lock().unwrap();
    // The folder is away as the move is settled.
    let home = rig.bd.folder.clone();
    let away = home.with_extension("away");
    std::fs::rename(&home, &away).unwrap();
    rig.run(&Fake::default()).unwrap_err();
    let searched = Cell::new(0);
    let open = |running: bool| {
        let mut search = || {
            searched.set(searched.get() + 1);
            Ok(rig.bd.path.clone())
        };
        open_left(rig.dir(), &|| running, &|| 7, &mut search).unwrap();
        (searched.get(), read(rig.dir(), ID).unwrap().is_some())
    };
    assert_eq!(open(true), (0, true));
    std::fs::rename(&away, &home).unwrap();
    // Not once everything is stopped.
    assert_eq!(open(false), (1, true));
    assert!(!rig.bd_takes_writes());
    assert_eq!(open(true), (2, false));
    assert_eq!(rig.config(), config);
    assert!(rig.bd_takes_writes());
    let end = rig.log().pop().unwrap();
    assert_eq!(end, (7, "Yoke".into(), OPENED.into()));
    // One whose server may hold the tasks stays shut.
    let unknown = Binding {
        folder: Some(home.clone()),
        ..started()
    };
    write(rig.dir(), ID, &unknown).unwrap();
    rig.bd.lock().unwrap();
    assert_eq!(open(true), (2, true));
    assert!(!rig.bd_takes_writes());
    rig.bd.folder = home;
}

#[test]
fn the_board_says_a_move_was_cut_off_but_not_while_one_is_under_way() {
    let Some(rig) = Rig::new() else { return };
    let board = || {
        let copy = || unreachable!("bd here isn't a copy yet");
        let said = crate::bd_mirror::on_board(rig.dir(), &rig.project, copy, || None).unwrap();
        said.and_then(|c| c.unread)
    };
    assert_eq!(board(), None);
    write(rig.dir(), ID, &started()).unwrap();
    assert_eq!(board().unwrap(), "A move of this project to its project server isn't settled, so bd on this Mac may be read-only. Press Finish the move in Project details.");
    let fake = Fake::default();
    let during = RefCell::new(Vec::new());
    let server = Seen::new(&fake, |_, _| {
        during.borrow_mut().push(board());
        None
    });
    rig.run(&server).unwrap();
    let during = during.borrow();
    assert!(
        !during.is_empty() && during.iter().all(Option::is_none),
        "{during:?}"
    );
}

#[test]
fn the_board_says_a_move_shut_bd_when_yoke_cant_say_whose_or_where_it_is() {
    let _alone = MOVES.lock().unwrap_or_else(|e| e.into_inner());
    let dir = tempfile::tempdir().unwrap();
    let project = |id: &str, name: &str| -> Project {
        serde_json::from_value(json!({ "id": id, "name": name, "folder": "/nowhere",
            "kitchen": { "host": "local", "name": "k" } }))
        .unwrap()
    };
    let (blue, site) = (project("p9", "Blue"), project(ID, "Site"));
    let away = |_: &Project| Err("its folder is away".to_string());
    let said = |all: &[Project]| shut_by(dir.path(), &blue, "r1", None, all, &away);
    let unknown = "bd in this project's folder is read-only: a move to a project server made it so, and Yoke can't find a record of which project moved.";
    assert_eq!(said(&[]).as_deref(), Some(unknown));
    // Nor is it a project that moved to another room, or a record that can't be read.
    keep_moved(dir.path(), "p2");
    std::fs::write(path(dir.path(), "p3"), "{").unwrap();
    assert_eq!(said(&[]).as_deref(), Some(unknown));

    write(dir.path(), ID, &started()).unwrap();
    assert_eq!(said(&[]).as_deref(), Some("bd in this project's folder is read-only: the move of another project to its project server made it so, and that move isn't settled. That project isn't in Yoke on this Mac any more."));
    {
        let _moving = Moving::now();
        assert_eq!(said(&[]), None);
    }
    let moved = Binding {
        moved: Some(2),
        ..started()
    };
    write(dir.path(), ID, &moved).unwrap();
    assert_eq!(said(&[]).as_deref(), Some("bd in this project's folder is read-only: the move of another project to its project server made it so. That project isn't in Yoke on this Mac any more."));
    // In Yoke, with its folder away: whether the two share a bd isn't known.
    assert_eq!(said(&[site]).as_deref(), Some("bd in this project's folder is read-only: the move of Site to its project server made it so."));
}

#[test]
fn records_that_cant_be_read_are_each_logged_once() {
    let mut logged = BTreeMap::new();
    let mut say = |name: &str, why: &str| changed(&mut logged, name.into(), why);
    assert!(say("one", "torn") && say("two", "torn"));
    assert!(!say("one", "torn") && !say("two", "torn"));
    assert!(say("one", "denied") && !say("two", "torn"));
}

#[test]
fn a_move_that_crashed_doesnt_hold_up_the_next() {
    let lock = Mutex::new(());
    let crash = std::panic::AssertUnwindSafe(|| {
        let _held = lock.lock().unwrap();
        panic!("crashed");
    });
    assert!(std::panic::catch_unwind(crash).is_err());
    assert!(no_other(&lock).is_some());
    let _under_way = no_other(&lock);
    assert!(no_other(&lock).is_none());
}

#[test]
fn a_project_whose_bd_settings_are_a_link_to_anothers_isnt_moved() {
    let (Some(rig), Some((blue, _))) = (Rig::new(), tracker()) else {
        return;
    };
    let config = blue.path().join(".beads/config.yaml");
    std::fs::remove_file(&config).unwrap();
    std::os::unix::fs::symlink(rig._folder.path().join(".beads/config.yaml"), &config).unwrap();
    let home = |p: &Project| {
        let (folder, path) = (p.folder.clone().into(), rig.bd.path.clone());
        let room = String::new();
        Bd { folder, path, room }.home()
    };
    let mut other = rig.project.clone();
    other.id = "p2".into();
    other.name = "Blue".into();
    other.folder = blue.path().display().to_string();
    let why = "uses the same bd settings file as";
    let both = [rig.project.clone(), other.clone()];
    let said = shared_bd(&rig.project, &both, &home).unwrap();
    assert!(said.starts_with(&format!("Blue {why}")), "{said}");
    // Whichever of the two is the link.
    let said = shared_bd(&other, &both, &home).unwrap();
    assert!(said.starts_with(&format!("Site {why}")), "{said}");
}

#[test]
fn a_bd_left_shut_is_opened_where_its_renamed_folder_is_now() {
    let Some(mut rig) = Rig::new() else { return };
    let old = rig.bd.folder.clone();
    write(rig.dir(), ID, &started()).unwrap();
    rig.bd.lock().unwrap();
    // The move is settled before the project is told where its folder went.
    let new = old.with_extension("renamed");
    std::fs::rename(&old, &new).unwrap();
    let why = rig.run(&Fake::default()).unwrap_err();
    assert_eq!(why, project_tasks::NO_FOLDER);
    rig.bd.folder = new.clone();
    let shut = |_: &str| rig.bd.shut_here().unwrap();
    {
        let _moving = no_other(&ONE_MOVE).unwrap();
        let why = keep_folder(rig.dir(), ID, &new, &shut).unwrap_err();
        assert_eq!(why, MOVING_NOW);
    }
    assert_eq!(keep_folder(rig.dir(), ID, &new, &shut), Ok(()));
    // The project can be removed from Yoke now, and bd is opened all the same.
    assert_eq!(keep_room(rig.dir(), ID), Ok(()));
    let path = rig.bd.path.clone();
    open_left(rig.dir(), &|| true, &|| 7, &mut || Ok(path.clone())).unwrap();
    assert!(!rig.bd.shut_here().unwrap());
    assert_eq!(read(rig.dir(), ID).unwrap(), None);
    std::fs::rename(&new, &old).unwrap();
    assert!(rig.bd_takes_writes());
}

#[test]
fn a_project_removed_as_its_move_began_isnt_moved() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    let home = |p: &Project| {
        let (folder, path) = (p.folder.clone().into(), rig.bd.path.clone());
        let room = String::new();
        Bd { folder, path, room }.home()
    };
    let why = shared_bd(&rig.project, &[], &home);
    assert_eq!(
        why.as_deref(),
        Some("This project was just removed from Yoke.")
    );
    // Removed while its tasks were sent, it is seen before the finish.
    let fake = Fake::default();
    let server = Seen::new(&fake, |what, _| {
        if what == "POST /import" {
            rig.refused.replace(why.clone());
        }
        None
    });
    assert_eq!(rig.run(&server).unwrap_err(), why.clone().unwrap());
    assert!(!server.finished());
    rig.unmoved(&config);
}

#[test]
fn a_project_whose_folder_was_changed_as_its_move_began_isnt_moved() {
    let Some(rig) = Rig::new() else { return };
    let home = |p: &Project| {
        let (folder, path) = (p.folder.clone().into(), rig.bd.path.clone());
        let room = String::new();
        Bd { folder, path, room }.home()
    };
    let mut now = rig.project.clone();
    now.folder = rig.dir().display().to_string();
    assert_eq!(
        shared_bd(&rig.project, &[now], &home).as_deref(),
        Some("This project's folder was just changed. Try again.")
    );
}

#[test]
fn a_projects_folder_only_changes_to_where_the_bd_its_move_shut_is_now() {
    let (Some(rig), Some((other, _))) = (Rig::new(), tracker()) else {
        return;
    };
    let old = rig.bd.folder.clone();
    let may = |new: &Path| {
        keep_folder(rig.dir(), ID, new, &|room| {
            let (folder, path) = (new.into(), rig.bd.path.clone());
            let room = room.into();
            Bd { folder, path, room }.shut_here().unwrap_or(false)
        })
    };
    // Anywhere while it hasn't moved.
    assert_eq!(may(other.path()), Ok(()));
    rig.bd.lock().unwrap();
    let begun = Binding {
        folder: Some(old.clone()),
        ..started()
    };
    let left = Binding {
        nothing_there: true,
        ..begun.clone()
    };
    let moved = Binding {
        moved: Some(2),
        ..begun.clone()
    };
    for b in [&begun, &left, &moved] {
        write(rig.dir(), ID, b).unwrap();
        assert!(may(other.path()).is_err(), "{b:?}");
    }
    // A copy of the folder has the shut bd too, but opening that one would leave the first shut.
    let copy = rig.dir().join("copy");
    let out = std::process::Command::new("cp")
        .arg("-R")
        .args([&old, &copy])
        .output()
        .unwrap();
    assert!(out.status.success());
    for b in [&begun, &left] {
        write(rig.dir(), ID, b).unwrap();
        assert!(may(&copy).is_err(), "{b:?}");
    }
    // The folder itself, somewhere else now.
    std::fs::remove_dir_all(&copy).unwrap();
    std::fs::rename(&old, &copy).unwrap();
    for b in [&begun, &left, &moved] {
        write(rig.dir(), ID, b).unwrap();
        assert_eq!(may(&copy), Ok(()), "{b:?}");
        assert!(may(other.path()).is_err(), "{b:?}");
        // Chosen again, such as when the edit itself wasn't saved.
        assert_eq!(may(&copy), Ok(()), "{b:?}");
    }
    std::fs::rename(&copy, &old).unwrap();
    std::fs::write(path(rig.dir(), ID), "{").unwrap();
    assert!(may(&old).unwrap_err().contains("can't read its record"));
}

#[test]
fn bd_settings_that_link_to_a_file_that_is_away_are_left_alone() {
    let Some(rig) = Rig::new() else { return };
    let config = rig._folder.path().join(".beads/config.yaml");
    std::fs::remove_file(&config).unwrap();
    std::os::unix::fs::symlink(rig.dir().join("away.yaml"), &config).unwrap();
    let why = rig.run(&Fake::default()).unwrap_err();
    assert!(
        why.contains("is a link to a file that isn't there"),
        "{why}"
    );
    assert!(config.symlink_metadata().unwrap().is_symlink());
}

#[test]
fn a_move_whose_record_cant_be_saved_is_logged_as_ended() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    // The record's folder can be read but not written to.
    let kept = rig.dir().join(DIR);
    std::fs::create_dir(&kept).unwrap();
    let mode = |m| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&kept, std::fs::Permissions::from_mode(m)).unwrap();
    };
    mode(0o500);
    let why = rig.run(&Fake::default()).unwrap_err();
    mode(0o700);
    assert!(
        why.starts_with("Yoke couldn't save where the project moves to"),
        "{why}"
    );
    assert_eq!(
        rig.log().pop().unwrap().2,
        "Sent nothing to the project server: Yoke couldn't save where the project moves to"
    );
    assert_eq!(rig.config(), config);
}
