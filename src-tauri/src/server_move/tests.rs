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
    /// The account signed in: none known when empty.
    owner: Cell<&'static str>,
    /// Everything is stopped while the thread is read, just before the finish.
    stop_at_chat: Cell<bool>,
    _alone: std::sync::MutexGuard<'static, ()>,
}

/// Held by each test that moves: a move that finds another under way is refused.
static MOVES: Mutex<()> = Mutex::new(());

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
            owner: Cell::new("user_ada"),
            stop_at_chat: Cell::new(false),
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
            hold: &hold(self.dir(), ID).unwrap(),
            user: &|| self.user(),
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

    fn user(&self) -> Option<String> {
        Some(self.owner.get().to_string()).filter(|o| !o.is_empty())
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
        self.unmoved_after(
            config,
            "The move to the project server didn't go through, and nothing was moved",
        );
    }

    /// The same, with `end` the start of the log's last word on it.
    fn unmoved_after(&self, config: &str, end: &str) {
        assert_eq!(self.config(), config, "bd's settings");
        assert!(self.bd_takes_writes());
        assert_eq!(read(self.dir(), ID).unwrap(), None);
        assert!(!crate::bd_mirror::kept_here(self.dir(), &self.project));
        assert!(!crate::project_chat::synced(self.dir(), ID));
        assert!(keep_room(self.dir(), ID).is_ok());
        let last = self.log().pop().unwrap().2;
        assert!(last.starts_with(end), "{last}");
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
            assert!(!crate::bd_mirror::kept_here(rig.dir(), &rig.project));
            assert!(keep_room(rig.dir(), ID).is_err());
            // Nor can its room be closed under it, whatever a check just before the move said.
            assert_eq!(hold(rig.dir(), ID).unwrap_err(), BUSY);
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
            "asked": 1_800_000_000_000_u64, "moved": 1_800_000_000_000_u64, "owner": "user_ada",
            "chat_from": 1 })
    );
    assert!(crate::bd_mirror::kept_here(rig.dir(), &rig.project));
    assert_eq!(project_tasks::room_of(rig.dir(), ID).as_deref(), Some("r1"));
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
    assert_eq!(rig.run(&server).unwrap_err(), format!("{UNSURE} offline"));
    assert!(!rig.bd_takes_writes());
    assert_eq!(read(rig.dir(), ID).unwrap().unwrap().moved, None);
    assert!(!crate::bd_mirror::kept_here(rig.dir(), &rig.project));
    assert_eq!(keep_room(rig.dir(), ID).unwrap_err(), MAYBE_KEPT);
    // It is offered to be finished whatever its room is like now, without asking any server.
    let see = |room: Option<&Room>| {
        look(rig.dir(), &rig.project, true, room, &|_| {
            unreachable!("its server was asked")
        })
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
    assert!(crate::bd_mirror::kept_here(rig.dir(), &rig.project));
    assert!(!rig.bd_takes_writes());
    assert_eq!(
        rig.log().pop().unwrap().2,
        "Moved the project to its project server. This can't be undone"
    );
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
        owner: None,
        nothing_there: false,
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
    assert!(crate::bd_mirror::kept_here(rig.dir(), &rig.project));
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
        owner: None,
        nothing_there: false,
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
    assert_eq!(why, format!("{UNSURE} offline"));
    assert!(!rig.bd_takes_writes());
    // It says nothing moved, so the project moves.
    rig.run(&Fake::default()).unwrap();
    assert!(crate::bd_mirror::kept_here(rig.dir(), &rig.project));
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
        owner: None,
        nothing_there: false,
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
        owner: None,
        nothing_there: false,
        chat_from: None,
    };
    write(rig.dir(), ID, &binding).unwrap();
    rig.bd.lock().unwrap();
    let away = rig.dir().join("away");
    let home = std::mem::replace(&mut rig.bd.folder, away);
    let see = look(rig.dir(), &rig.project, true, None, &|_| unreachable!());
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
    rig.unmoved_after(&config, "The project isn't on its project server");
}

#[test]
fn a_try_again_signed_in_as_someone_else_keeps_bd_shut_and_whose_it_is() {
    let Some(rig) = Rig::new() else { return };
    for owner in [Some("user_ada".to_string()), None] {
        let binding = Binding {
            relay: "https://yoke.is".into(),
            room: "r1".into(),
            by: "Ada".into(),
            asked: 1,
            moved: None,
            owner: owner.clone(),
            nothing_there: false,
            chat_from: None,
        };
        write(rig.dir(), ID, &binding).unwrap();
        rig.bd.lock().unwrap();
        rig.owner.set("user_bo");
        let not_theirs = Says(Err(refusal(Some("host_only"), "not yours")));
        let why = rig.run(&not_theirs).unwrap_err();
        assert_eq!(why, format!("{UNSURE} not yours"));
        assert!(!rig.bd_takes_writes());
        assert_eq!(read(rig.dir(), ID).unwrap().unwrap().owner, owner);
        // What Ada moved doesn't go with Bo's account.
        assert!(rig.deleted("user_bo", "https://yoke.is", &[]).is_empty());
        assert!(!rig.bd_takes_writes());
        assert_eq!(keep_room(rig.dir(), ID).unwrap_err(), MAYBE_KEPT);
    }
    // Once the server lets Ada finish, it is Ada's, though Bo had tried first.
    let mut binding = read(rig.dir(), ID).unwrap().unwrap();
    binding.owner = Some("user_bo".into());
    write(rig.dir(), ID, &binding).unwrap();
    rig.owner.set("user_ada");
    let moved = rig.run(&Fake::default()).unwrap();
    assert_eq!(moved.owner.as_deref(), Some("user_ada"));
    assert!(rig.deleted("user_bo", "https://yoke.is", &[]).is_empty());
    assert!(!rig.bd_takes_writes());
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
fn a_records_server_is_signed_in_to_only_when_yoke_knows_it() {
    let app = tempfile::tempdir().unwrap();
    let binding = Binding {
        relay: "https://elsewhere.example".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        owner: None,
        nothing_there: false,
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
        look(app.path(), p, in_bd, room, s)
    };

    assert_eq!(
        see(&here, true, Some(&room()), &yes),
        Ok(State::Ready { people: 2 })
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

impl Rig {
    fn deleted(&self, user: &str, relay: &str, rooms: &[&str]) -> Vec<String> {
        let rooms: Vec<String> = rooms.iter().map(|r| r.to_string()).collect();
        Deleted {
            dir: self.dir(),
            user,
            relay,
            rooms: &rooms,
            projects: Ok(vec![self.project.clone()]),
            path: self.bd.path.clone(),
            by: Actor {
                name: "Ada".into(),
                kind: "person".into(),
                id: None,
            },
            now: 5,
        }
        .open(&no_moves().unwrap(), &|| true)
    }
}

#[test]
fn deleting_the_account_that_moved_a_project_opens_its_bd_and_forgets_the_move() {
    let Some(rig) = Rig::new() else { return };
    let config = rig.config();
    rig.run(&Fake::default()).unwrap();
    // Someone else's account, or the same person's on another relay, leaves the server's copy.
    assert!(rig
        .deleted("user_bo", "https://yoke.is", &["r2"])
        .is_empty());
    assert!(rig
        .deleted("user_ada", "https://elsewhere.example", &["r1"])
        .is_empty());
    assert!(!rig.bd_takes_writes());
    assert_eq!(keep_room(rig.dir(), ID).unwrap_err(), KEPT);

    // A second try at deleting lists no rooms: the first one had begun erasing them.
    assert!(rig.deleted("user_ada", "https://yoke.is/", &[]).is_empty());
    assert!(rig.bd_takes_writes());
    assert_eq!(rig.config(), config);
    assert_eq!(read(rig.dir(), ID).unwrap(), None);
    assert!(keep_room(rig.dir(), ID).is_ok());
    assert!(!crate::bd_mirror::kept_here(rig.dir(), &rig.project));
    assert_eq!(rig.log().pop().unwrap(), (5, "Ada".into(), ERASED.into()));
}

#[test]
fn a_record_with_no_account_is_known_by_the_room_the_person_was_shown() {
    let Some(rig) = Rig::new() else { return };
    for moved in [Some(2), None] {
        let binding = Binding {
            relay: "https://yoke.is".into(),
            room: "r1".into(),
            by: "Ada".into(),
            asked: 1,
            moved,
            owner: None,
            nothing_there: false,
            chat_from: None,
        };
        write(rig.dir(), ID, &binding).unwrap();
        rig.bd.lock().unwrap();
        assert!(rig
            .deleted("user_ada", "https://yoke.is", &["r2"])
            .is_empty());
        assert!(!rig.bd_takes_writes());
        assert!(rig
            .deleted("user_ada", "https://yoke.is", &["r1"])
            .is_empty());
        assert!(rig.bd_takes_writes());
        assert_eq!(read(rig.dir(), ID).unwrap(), None);
    }
}

#[test]
fn a_bd_that_cant_be_opened_after_the_account_is_gone_is_said_and_opened_later() {
    let Some(mut rig) = Rig::new() else { return };
    rig.run(&Fake::default()).unwrap();
    let home = std::mem::replace(&mut rig.project.folder, "/no/such/folder".into());
    let said = rig.deleted("user_ada", "https://yoke.is", &[]);
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(
        said[0].contains("Site") && said[0].contains("Finish the move"),
        "{said:?}"
    );
    // Nothing holds the project back: its server has no copy left to lose.
    assert!(keep_room(rig.dir(), ID).is_ok());
    assert!(!crate::bd_mirror::kept_here(rig.dir(), &rig.project));
    rig.project.folder = home;
    assert!(!rig.bd_takes_writes());
    // Its server answers nothing now, and bd opens all the same.
    let gone = Says(Err(refusal(Some("no_room"), "no such room")));
    assert_eq!(rig.run(&gone).unwrap_err(), REOPENED);
    assert!(rig.bd_takes_writes());
    assert_eq!(read(rig.dir(), ID).unwrap(), None);
}

#[test]
fn records_stay_when_the_projects_cant_be_read_and_go_when_the_project_is_gone() {
    let app = tempfile::tempdir().unwrap();
    let _alone = MOVES.lock().unwrap_or_else(|e| e.into_inner());
    keep_moved(app.path(), ID);
    let relay = crate::relay::base();
    let open = |projects| {
        Deleted {
            dir: app.path(),
            user: "user_ada",
            relay: &relay,
            rooms: &["room".into()],
            projects,
            path: String::new(),
            by: Actor::agent("Ada"),
            now: 5,
        }
        .open(&no_moves().unwrap(), &|| true)
    };
    let said = open(Err("projects.json is torn".into()));
    assert!(said[0].contains("projects.json is torn"), "{said:?}");
    assert!(said[0].contains("keeps trying"), "{said:?}");
    assert!(read(app.path(), ID).unwrap().unwrap().moved.is_some());
    assert!(open(Ok(Vec::new())).is_empty());
    assert_eq!(read(app.path(), ID).unwrap(), None);
    // No bd was opened for it, so its log doesn't say one was.
    assert!(audit::read(app.path(), ID).unwrap().entries.is_empty());
}

fn ada() -> Erased {
    Erased {
        user: "user_ada".into(),
        relay: "https://yoke.is".into(),
        rooms: vec![],
    }
}

#[test]
fn bd_opens_only_after_the_account_is_gone_and_says_what_it_couldnt() {
    let app = tempfile::tempdir().unwrap();
    let dir = app.path();
    let account = |m: &str| Err(AuthError::Account(m.into()));
    let said = || vec!["bd stayed shut.".to_string()];
    // Refused: nothing is opened, then or later.
    let refused = with_account(
        dir,
        ada(),
        |_| account("Try again."),
        || panic!("opened bd"),
    );
    assert_eq!(refused, account("Try again."));
    assert_eq!(std::fs::read_dir(dir).unwrap().count(), 0);
    // Gone, though the last local step failed.
    let gone = |after: Result<(), AuthError>| {
        move |gone: &dyn Fn()| {
            gone();
            after
        }
    };
    let left = with_account(
        dir,
        ada(),
        gone(account("Your account was deleted. A file stayed.")),
        said,
    );
    assert_eq!(
        left,
        account("Your account was deleted. A file stayed. bd stayed shut.")
    );
    let left = with_account(dir, ada(), gone(Ok(())), said);
    assert_eq!(left, account("Your account was deleted. bd stayed shut."));
    // `delete` holds the sign-in a pass over a bd copy may be waiting for: bd is opened after it ends.
    let order = RefCell::new(Vec::new());
    let delete = |gone: &dyn Fn()| {
        gone();
        order.borrow_mut().push("delete ended");
        Ok(())
    };
    let open = || {
        order.borrow_mut().push("bd opened");
        Vec::new()
    };
    assert_eq!(with_account(dir, ada(), delete, open), Ok(()));
    assert_eq!(*order.borrow(), ["delete ended", "bd opened"]);
    // Each is kept until `settle` is done with it.
    assert_eq!(deleted(dir).unwrap().len(), 3);
}

#[test]
fn an_account_isnt_deleted_when_that_couldnt_be_finished_later() {
    let app = tempfile::tempdir().unwrap();
    std::fs::create_dir(app.path().join(DELETING)).unwrap();
    let kept = with_account(
        app.path(),
        ada(),
        |_| panic!("deleted the account"),
        || panic!("opened bd"),
    );
    let why = kept.unwrap_err().to_string();
    assert!(why.starts_with("Your account wasn't deleted"), "{why}");
}

#[test]
fn a_deletion_yoke_couldnt_finish_is_finished_later() {
    use std::os::unix::fs::PermissionsExt;
    let Some(rig) = Rig::new() else { return };
    rig.run(&Fake::default()).unwrap();
    let listed = Cell::new(true);
    let settled = || {
        let here = || Here {
            projects: match listed.get() {
                true => Ok(vec![rig.project.clone()]),
                false => Err("torn".into()),
            },
            path: rig.bd.path.clone(),
            by: Actor::agent("Ada"),
            now: 5,
        };
        settle(rig.dir(), here, &no_moves().unwrap(), &|| true)
    };
    // No account was deleted.
    assert!(settled().is_empty());
    assert!(!rig.bd_takes_writes());
    // Yoke quits once the account is gone, before it opens anything.
    let quit = with_account(
        rig.dir(),
        ada(),
        |gone| {
            gone();
            Ok(())
        },
        Vec::new,
    );
    assert_eq!(quit, Ok(()));

    let records = rig.dir().join(DIR);
    let mode = |m| std::fs::set_permissions(&records, PermissionsExt::from_mode(m)).unwrap();
    // A bd opened while its record can't be changed would be shut by the next pass over its copy.
    mode(0o500);
    let said = settled();
    mode(0o700);
    assert_eq!(said.len(), 1, "{said:?}");
    assert!(said[0].contains("still read-only"), "{said:?}");
    assert!(!rig.bd_takes_writes());

    // Nor does one that can't be read, or a list of projects that can't, end the trying.
    let shut = |said: Vec<String>| {
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(!rig.bd_takes_writes());
        assert!(to_settle(rig.dir()));
    };
    let whole = std::fs::read(path(rig.dir(), ID)).unwrap();
    std::fs::write(path(rig.dir(), ID), "{").unwrap();
    shut(settled());
    std::fs::write(path(rig.dir(), ID), whole).unwrap();
    mode(0o000);
    shut(settled());
    mode(0o700);
    listed.set(false);
    shut(settled());
    listed.set(true);

    assert!(settled().is_empty());
    assert!(rig.bd_takes_writes());
    assert_eq!(read(rig.dir(), ID).unwrap(), None);
    assert!(deleted(rig.dir()).unwrap().is_empty());
}

#[test]
fn whose_a_move_is_and_where_its_chat_starts_outlast_a_lost_answer_and_every_retry() {
    let Some(rig) = Rig::new() else { return };
    rig.say("before");
    let kept = |moved| {
        // Read from the disk, as Yoke does when it opens again.
        let b = read(rig.dir(), ID).unwrap().unwrap();
        assert_eq!(b.owner.as_deref(), Some("user_ada"));
        assert_eq!((b.chat_from, b.moved.is_some()), (Some(1), moved));
    };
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
    rig.run(&server).unwrap_err();
    kept(false);
    rig.say("in between");
    rig.run(&server).unwrap_err();
    kept(false);
    rig.owner.set("user_bo");
    let not_theirs = Says(Err(refusal(Some("host_only"), "not yours")));
    rig.run(&not_theirs).unwrap_err();
    kept(false);

    rig.owner.set("user_ada");
    away.set(false);
    rig.run(&server).unwrap();
    kept(true);
    assert_eq!(
        crate::project_chat::read(rig.dir(), ID).unwrap().start,
        1,
        "the chat's start"
    );
}

#[test]
fn a_record_from_before_owners_and_chat_starts_still_counts() {
    let Some(rig) = Rig::new() else { return };
    let old = |more: &str| {
        let text = format!(
            r#"{{ "relay": "https://yoke.is", "room": "r1", "by": "Ada", "asked": 1{more} }}"#
        );
        std::fs::create_dir_all(rig.dir().join(DIR)).unwrap();
        std::fs::write(path(rig.dir(), ID), text).unwrap();
    };
    old(r#", "moved": 2"#);
    assert_eq!(keep_room(rig.dir(), ID).unwrap_err(), KEPT);

    // One that isn't settled takes neither from someone the server refuses, and both from Ada.
    old("");
    rig.bd.lock().unwrap();
    rig.say("before");
    rig.owner.set("user_bo");
    let not_theirs = Says(Err(refusal(Some("host_only"), "not yours")));
    rig.run(&not_theirs).unwrap_err();
    let b = read(rig.dir(), ID).unwrap().unwrap();
    assert_eq!((b.owner, b.chat_from), (None, None));
    rig.owner.set("user_ada");
    let b = rig.run(&Fake::default()).unwrap();
    assert_eq!(
        (b.owner.as_deref(), b.chat_from),
        (Some("user_ada"), Some(1))
    );
}

#[test]
fn an_owner_the_server_hasnt_confirmed_never_opens_bd() {
    let Some(rig) = Rig::new() else { return };
    let shut = |who: &str| {
        assert!(rig.deleted(who, "https://yoke.is", &[]).is_empty());
        assert!(!rig.bd_takes_writes(), "opened for {who}");
        assert!(keep_room(rig.dir(), ID).is_err());
    };
    let owner = || read(rig.dir(), ID).unwrap().unwrap().owner;
    // Bo only tried, before the project's creator did.
    let tried = Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Bo".into(),
        asked: 1,
        moved: None,
        owner: Some("user_bo".into()),
        nothing_there: false,
        chat_from: None,
    };
    write(rig.dir(), ID, &tried).unwrap();
    rig.bd.lock().unwrap();
    shut("user_bo");

    // It finishes before this Mac knows who is signed in.
    rig.owner.set("");
    let fake = Fake::default();
    assert_eq!(rig.run(&fake).unwrap().owner, None);
    shut("user_bo");
    shut("user_ada");

    // Or while someone else signs in.
    write(rig.dir(), ID, &tried).unwrap();
    rig.owner.set("user_ada");
    let switching = Seen::new(&fake, |_, _| {
        rig.owner.set("user_bo");
        None
    });
    assert_eq!(rig.run(&switching).unwrap().owner, None);
    shut("user_bo");

    let mut refused = BTreeSet::new();
    let mut confirm = |who: &'static str, says: &dyn Fn() -> Refusal| {
        rig.owner.set(who);
        let server = |_: &str| Ok(Box::new(Says(Err(says()))) as Box<dyn Server>);
        confirm_owners(rig.dir(), &|| rig.user(), &server, &|| true, &mut refused)
    };
    let not_asked = || -> Refusal { unreachable!("its server was asked") };
    let theirs = || refusal(Some("tasks_on_server"), "it moved");
    // Not known yet, not the creator (asked once), and out of reach: still nobody's.
    confirm("", &not_asked).unwrap();
    confirm("user_bo", &|| refusal(Some("host_only"), "not yours")).unwrap();
    confirm("user_bo", &not_asked).unwrap();
    let offline = confirm("user_ada", &|| refusal(None, "offline"));
    assert_eq!(offline.unwrap_err(), "offline");
    // Nor when someone else signs in while the server answers.
    confirm("user_ada", &|| {
        rig.owner.set("user_bo");
        theirs()
    })
    .unwrap();
    assert_eq!(owner(), None);
    shut("user_ada");

    confirm("user_ada", &theirs).unwrap();
    assert_eq!(owner().as_deref(), Some("user_ada"));
    confirm("user_bo", &not_asked).unwrap();
    shut("user_bo");
    assert!(rig.deleted("user_ada", "https://yoke.is", &[]).is_empty());
    assert!(rig.bd_takes_writes());
}

#[test]
fn a_stop_ends_the_asking_whose_a_move_is_and_a_server_out_of_reach_doesnt() {
    let app = tempfile::tempdir().unwrap();
    let _alone = MOVES.lock().unwrap_or_else(|e| e.into_inner());
    for id in ["p1", "p2", "p3"] {
        keep_moved(app.path(), id);
    }
    let owned = || {
        let owner = |id: &&str| read(app.path(), id).unwrap().unwrap().owner.is_some();
        ["p1", "p2", "p3"].iter().filter(|id| owner(id)).count()
    };
    let running = Cell::new(true);
    let asked = Cell::new(0);
    // `first` is how the first project's server ends.
    let confirm = |first: &dyn Fn() -> Refusal| {
        asked.set(0);
        let server = |_: &str| {
            asked.set(asked.get() + 1);
            let says = match asked.get() {
                1 => first(),
                _ => refusal(Some("tasks_on_server"), "it moved"),
            };
            Ok(Box::new(Says(Err(says))) as Box<dyn Server>)
        };
        let ada = || Some("user_ada".to_string());
        confirm_owners(
            app.path(),
            &ada,
            &server,
            &|| running.get(),
            &mut BTreeSet::new(),
        )
    };
    // Stop is pressed while the first is asked, which answers that it is Ada's.
    let stopped = confirm(&|| {
        running.set(false);
        refusal(Some("tasks_on_server"), "it moved")
    });
    assert_eq!((stopped, asked.get(), owned()), (Ok(()), 1, 0));

    running.set(true);
    let offline = confirm(&|| refusal(None, "offline"));
    assert_eq!(offline, Err("offline".into()));
    assert_eq!((asked.get(), owned()), (3, 2));
}

#[test]
fn a_stop_leaves_a_finish_unsent_or_wholly_recorded() {
    let Some(rig) = Rig::new() else { return };
    rig.say("before");
    let unsettled = Binding {
        relay: "https://yoke.is".into(),
        room: "r1".into(),
        by: "Ada".into(),
        asked: 1,
        moved: None,
        owner: Some("user_ada".into()),
        nothing_there: false,
        chat_from: None,
    };
    write(rig.dir(), ID, &unsettled).unwrap();
    rig.bd.lock().unwrap();
    let kept = || {
        let b = read(rig.dir(), ID).unwrap().unwrap();
        assert_eq!(b.owner.as_deref(), Some("user_ada"));
        assert!(!rig.bd_takes_writes());
        (b.moved.is_some(), b.chat_from)
    };

    // Just before the finish of an earlier move: it isn't sent, and the move stays unsettled.
    rig.stop_at_chat.set(true);
    let fake = Fake::default();
    let server = Seen::new(&fake, |_, _| None);
    assert!(rig.run(&server).unwrap_err().starts_with(UNSURE));
    assert!(!server.finished());
    assert_eq!(kept(), (false, Some(1)));

    // Once it is on its way, what the server says is kept whole, though everything is stopped.
    rig.stop_at_chat.set(false);
    rig.running.set(true);
    let server = Seen::new(&fake, |what, _| {
        if what == "POST /import/finish" {
            rig.running.set(false);
        }
        None
    });
    rig.run(&server).unwrap();
    assert!(!rig.running.get());
    assert_eq!(kept(), (true, Some(1)));
}

#[test]
fn a_stop_leaves_the_rest_of_a_deleted_accounts_projects_to_open_later() {
    let Some(rig) = Rig::new() else { return };
    let record = |id: &str, nothing_there: bool| {
        let binding = Binding {
            relay: "https://yoke.is".into(),
            room: "r1".into(),
            by: "Ada".into(),
            asked: 1,
            moved: (!nothing_there).then_some(2),
            owner: Some("user_ada".into()),
            nothing_there,
            chat_from: None,
        };
        write(rig.dir(), id, &binding).unwrap();
    };
    // The one whose bd is here was marked before Yoke quit, and its bd is still shut.
    record(ID, true);
    rig.bd.lock().unwrap();
    write_json(&rig.dir().join(DELETED), &vec![ada()]).unwrap();
    let settle_while = |running: &dyn Fn() -> bool| {
        let here = || Here {
            projects: Ok(vec![rig.project.clone()]),
            path: rig.bd.path.clone(),
            by: Actor::agent("Ada"),
            now: 5,
        };
        settle(rig.dir(), here, &no_moves().unwrap(), running)
    };
    // Stop, and Resume right after it.
    let pressed = Cell::new(true);
    assert!(settle_while(&|| !pressed.replace(false)).is_empty());
    assert!(!rig.bd_takes_writes());
    assert!(to_settle(rig.dir()), "forgotten though its bd is shut");

    // Stop is pressed while the first of three is opened.
    record("gone-1", false);
    record("gone-2", false);
    let first = Cell::new(true);
    assert!(settle_while(&|| first.replace(false)).is_empty());
    assert_eq!(recorded(rig.dir()).unwrap().len(), 2);
    assert!(to_settle(rig.dir()));

    // After Resume, or when Yoke opens again, nobody has to ask for the rest.
    assert!(settle_while(&|| true).is_empty());
    assert!(rig.bd_takes_writes());
    assert!(recorded(rig.dir()).unwrap().is_empty());
    assert!(!to_settle(rig.dir()));
}
