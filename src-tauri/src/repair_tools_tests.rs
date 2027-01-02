use super::*;
use crate::bridge::tests::Rig;
use crate::store::KitchenRef;
use std::collections::BTreeSet;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::time::Instant;

/// In every file a session must not see into, and in Kitchen's own words.
const CANARY: &str = "canary-3f9a";

/// A fake Kitchen that lists what `ls.json` holds. `up` is a lead that is up, `says` a code to
/// refuse a start with, and `starts` counts the starts it was asked for. `slow-ls` keeps a listing
/// from ending; `listing` says one has begun. `slow-start` keeps a start from ending.
const KITCHEN: &str = r#"  ls)
    root=$(dirname "$0")
    if [ -e "$root/slow-ls" ]; then : > "$root/listing"; while [ -e "$root/slow-ls" ]; do sleep 0.05; done; fi
    cat "$root/ls.json"; exit 0 ;;
  status)
    root=$(dirname "$0")
    [ -e "$root/up" ] || { echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1; }
    echo '{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","ready":true,"blocked":null,"paused":null,"alive":true}],"delivery":{"awaiting_release":null}}'; exit 0 ;;
  resume-only)
    root=$(dirname "$0"); echo "$*" >> "$root/starts"
    while [ -e "$root/slow-start" ]; do sleep 0.05; done
    if [ -e "$root/says" ]; then echo "{\"code\":\"$(cat "$root/says")\",\"text\":\"canary-3f9a\"}"; exit 0; fi
    : > "$root/up"; sed 's/"running":false/"running":true/' "$root/ls.json" > "$root/ls.new"; mv "$root/ls.new" "$root/ls.json"
    echo '{"code":"resumed","text":"canary-3f9a","attempt":"a1"}'; exit 0 ;;
  start-delivery) echo '{"released":true,"code":"released"}'; exit 0 ;;
  suspend) exit 0 ;;"#;

/// Names that hold sign-ins or keys, wherever they lie.
const CREDENTIALS: [&str; 5] = [
    ".credentials.json",
    "auth.json",
    ".claude.json",
    "binding.key",
    "control.json",
];

pub(crate) struct Fake {
    pub(crate) dir: tempfile::TempDir,
    pub(crate) b: Arc<KitchenBridge>,
    pub(crate) stop: Arc<Stop>,
    pub(crate) repairs: Arc<Repairs>,
    pub(crate) id: String,
}

impl Fake {
    pub(crate) fn new() -> Fake {
        let rig = Rig::new();
        rig.kitchen_cases(KITCHEN);
        let d = rig.dir.path().to_path_buf();
        let folder = d.join("work");
        fs::create_dir(&folder).unwrap();
        let project = rig.project(LOCAL, "chef", folder.to_str().unwrap());
        let Rig { dir, bridge } = rig;
        let f = Fake {
            stop: Arc::new(Stop::load(&d.join("stop"))),
            b: Arc::new(bridge),
            repairs: Arc::default(),
            id: project.id,
            dir,
        };
        f.repairs.follow(&f.stop);
        (f.stop).set_kitchens(Arc::clone(&f.b) as Arc<dyn crate::stop::Kitchens>);
        f.list("i1", &folder);
        crate::kitchen_revive::seen_running(&f.b, &project.kitchen, "i1");
        for kitchen in ["i1", "i2"] {
            fs::create_dir_all(f.home(kitchen)).unwrap();
            f.chmod(&f.home(kitchen), 0o755);
        }
        f
    }

    /// Kitchen lists `chef` by `id` in `folder`, and someone else's kitchen.
    fn list(&self, id: &str, folder: &Path) {
        let ls = json!({
            "kitchens": [
                {"id": id, "name": "chef", "cwd": folder, "running": false, "lifecycle": "suspended",
                 "supervisor": {"alive": false, "build": CANARY}, "resumable": true, "state_format": 14,
                 "delivery": {"holds": [], "awaiting_release": null}},
                {"id": "i2", "name": "other", "cwd": self.path("other"), "running": false},
            ],
            "formats": {"request": 14, "state": 14},
            "operations": ["open", "resume-only", "start-delivery"],
        });
        fs::write(self.path("ls.json"), ls.to_string()).unwrap();
    }

    pub(crate) fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    fn root(&self) -> PathBuf {
        self.path("kitchen-root")
    }

    fn home(&self, kitchen: &str) -> PathBuf {
        self.root().join("kitchens").join(kitchen)
    }

    fn chmod(&self, path: &Path, to: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(to)).unwrap();
    }

    fn mode(&self, path: &Path) -> u32 {
        mode(&fs::symlink_metadata(path).unwrap())
    }

    fn open(&self) -> Result<Tools, Refusal> {
        Tools::open_in(
            &self.root(),
            Arc::clone(&self.b),
            Arc::clone(&self.stop),
            Arc::clone(&self.repairs),
            &self.id,
            || Program::Here(Some("2.1.0".into())),
        )
    }

    pub(crate) fn starts(&self) -> usize {
        let asked = fs::read_to_string(self.path("starts")).unwrap_or_default();
        asked.lines().count()
    }

    /// Call `tool`, and once it asks, do `then` with the question's id.
    fn asked(&self, tools: &Tools, tool: &str, then: impl FnOnce(&Shown)) -> Value {
        // one-shot: ends with its test
        std::thread::scope(|s| {
            let call = s.spawn(|| tools.call(tool, &json!({})));
            let end = Instant::now() + Duration::from_secs(60);
            let shown = loop {
                if let Some(shown) = self.repairs.shown().first().cloned() {
                    break shown;
                }
                if call.is_finished() || Instant::now() > end {
                    panic!("{tool} never asked: {:?}", call.join());
                }
                std::thread::sleep(Duration::from_millis(10));
            };
            then(&shown);
            call.join().unwrap()
        })
    }

    /// Call `tool`, which must not ask.
    fn unasked(&self, tools: &Tools, tool: &str) -> Value {
        let asked = AtomicBool::new(false);
        // one-shot: ends with its test
        let answer = std::thread::scope(|s| {
            let call = s.spawn(|| tools.call(tool, &json!({})));
            while !call.is_finished() {
                for shown in self.repairs.shown() {
                    asked.store(true, Ordering::SeqCst);
                    self.repairs.answer(&shown.id, false);
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            call.join().unwrap()
        });
        assert!(!asked.load(Ordering::SeqCst), "{tool} asked: {answer}");
        answer
    }

    fn answered(&self, tools: &Tools, tool: &str, yes: bool) -> Value {
        self.asked(tools, tool, |shown| {
            assert!(self.repairs.answer(&shown.id, yes))
        })
    }
}

fn code(answer: &Value) -> &str {
    answer["code"].as_str().unwrap_or_default()
}

/// Every tool once, the person saying yes to whatever asks.
fn call_all(f: &Fake, tools: &Tools) -> String {
    let mut said = String::new();
    for tool in [RUN_CHECKS, READ_STATE, READ_FILES] {
        said += &tools.call(tool, &json!({})).to_string();
    }
    said += &f.answered(tools, RESTORE_PERMISSIONS, true).to_string();
    said += &f.answered(tools, START_AGENTS, true).to_string();
    said += &tools
        .call(SHOW_BUTTON, &json!({"button": "sign_in"}))
        .to_string();
    said
}

#[test]
fn no_tool_opens_a_credentials_file_or_any_file_kitchen_needs() {
    let f = Fake::new();
    // Opening a pipe to read waits for a writer, so the watcher below sees each one that is opened.
    let mut pipes = Vec::new();
    for folder in [f.home("i1"), f.home("i1").join("claude"), f.path("work")] {
        fs::create_dir_all(&folder).unwrap();
        let names: BTreeSet<&str> = CREDENTIALS.into_iter().chain(NEEDED).collect();
        for name in names {
            let path = folder.join(name);
            let c = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
            assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
            pipes.push((path, c));
        }
    }
    let opened = |pipes: &[(PathBuf, std::ffi::CString)]| -> Vec<PathBuf> {
        let mut opened = Vec::new();
        for (path, c) in pipes {
            let fd = unsafe { libc::open(c.as_ptr(), libc::O_WRONLY | libc::O_NONBLOCK) };
            if fd >= 0 {
                unsafe { libc::close(fd) };
                opened.push(path.clone());
            }
        }
        opened
    };
    // The watch itself notices a reader.
    let read = pipes[0].0.clone();
    // one-shot: ends with its test
    let reader = std::thread::spawn(move || fs::read(read));
    let end = Instant::now() + Duration::from_secs(60);
    while opened(&pipes).is_empty() {
        assert!(Instant::now() < end, "the watch missed a reader");
    }
    reader.join().unwrap().unwrap();

    let tools = f.open().unwrap();
    let done = AtomicBool::new(false);
    // one-shot: ends with its test
    std::thread::scope(|s| {
        let watch = s.spawn(|| {
            let mut seen = BTreeSet::new();
            while !done.load(Ordering::SeqCst) {
                seen.extend(opened(&pipes));
                std::thread::sleep(Duration::from_millis(5));
            }
            seen
        });
        let said = call_all(&f, &tools);
        done.store(true, Ordering::SeqCst);
        assert_eq!(watch.join().unwrap(), BTreeSet::new());
        assert!(said.contains("\"started\""), "{said}");
    });
}

#[test]
fn no_answer_holds_what_a_file_or_kitchen_says() {
    let f = Fake::new();
    for folder in [f.home("i1"), f.home("i2"), f.path("work")] {
        for name in CREDENTIALS.into_iter().chain(NEEDED) {
            fs::write(folder.join(name), CANARY).unwrap();
        }
    }
    let tools = f.open().unwrap();
    let said = call_all(&f, &tools);
    assert!(!said.contains(CANARY), "{said}");
    // Nor does it name the files that hold sign-ins, or where anything is.
    for hidden in [
        ".credentials.json",
        "auth.json",
        ".claude.json",
        "control.json",
    ] {
        assert!(!said.contains(hidden), "{hidden}: {said}");
    }
    assert!(!said.contains(f.dir.path().to_str().unwrap()), "{said}");

    // A refusal's code that Yoke doesn't know, and a version that isn't one, are words too.
    let f = Fake::new();
    fs::write(f.path("says"), CANARY).unwrap();
    let mut tools = f.open().unwrap();
    tools.claude = || Program::Here(Some(CANARY.into()));
    let answer = f.answered(&tools, START_AGENTS, true);
    assert_eq!(answer, json!({"code": "unexpected"}));
    let state = tools.call(READ_STATE, &json!({}));
    assert_eq!(state["versions"]["claude"], Value::Null);
}

#[test]
fn a_tool_takes_no_kitchen_folder_or_path() {
    let f = Fake::new();
    fs::write(f.home("i2").join(".credentials.json"), CANARY).unwrap();
    let tools = f.open().unwrap();
    let elsewhere = f.home("i2");
    for tool in specs().iter().map(|s| s.name) {
        for name in [
            "kitchen",
            "kitchen_id",
            "id",
            "project",
            "folder",
            "path",
            "file",
            "host",
        ] {
            for value in [
                json!("i2"),
                json!(elsewhere),
                json!("../i2/.credentials.json"),
            ] {
                let mut arguments = json!({ name: value });
                if tool == SHOW_BUTTON {
                    arguments["button"] = json!("sign_in");
                }
                let answer = tools.call(tool, &arguments);
                assert_eq!(
                    answer,
                    json!({"code": "bad_arguments"}),
                    "{tool} {arguments}"
                );
            }
        }
        assert_eq!(code(&tools.call(tool, &json!(["i2"]))), "bad_arguments");
    }
    for button in [
        json!("i2"),
        json!("send_again"),
        json!(null),
        json!({"path": "/"}),
    ] {
        let answer = tools.call(SHOW_BUTTON, &json!({ "button": button }));
        assert_eq!(code(&answer), "bad_arguments");
    }
    assert_eq!(code(&tools.call("read_file", &json!({}))), "unknown_tool");
    assert_eq!(f.repairs.shown(), []);
    assert_eq!((f.starts(), f.mode(&elsewhere)), (0, 0o755));
}

#[test]
fn every_tool_refuses_once_the_agents_are_others() {
    type Change = fn(&Fake);
    let changes: [(&str, Change); 4] = [
        ("another kitchen in that folder", |f| {
            f.list("i9", &f.path("work"))
        }),
        ("the kitchen in another folder", |f| {
            f.list("i1", &f.path("other"))
        }),
        ("the project's folder changed", |f| {
            let mut projects = f.b.store().load_projects().unwrap().unwrap();
            projects[0].folder = f.path("other").to_str().unwrap().into();
            f.b.store().save_projects(&projects).unwrap();
            f.list("i1", &f.path("other"));
        }),
        ("a link in the folder's place", |f| {
            fs::remove_dir(f.home("i1")).unwrap();
            symlink(f.home("i2"), f.home("i1")).unwrap();
        }),
    ];
    for (what, change) in changes {
        let f = Fake::new();
        fs::create_dir(f.path("other")).unwrap();
        let tools = f.open().unwrap();
        change(&f);
        for spec in specs() {
            let arguments = match spec.name {
                SHOW_BUTTON => json!({"button": "sign_in"}),
                _ => json!({}),
            };
            let answer = tools.call(spec.name, &arguments);
            assert_eq!(
                answer,
                json!({"code": OTHER_AGENTS}),
                "{what}: {}",
                spec.name
            );
        }
        assert_eq!(f.repairs.shown(), [], "{what}");
        assert_eq!((f.starts(), f.mode(&f.home("i2"))), (0, 0o755), "{what}");

        // The same while the person was deciding.
        for tool in [START_AGENTS, RESTORE_PERMISSIONS] {
            let f = Fake::new();
            fs::create_dir(f.path("other")).unwrap();
            let tools = f.open().unwrap();
            let answer = f.asked(&tools, tool, |shown| {
                change(&f);
                f.repairs.answer(&shown.id, true);
            });
            assert_eq!(answer, json!({"code": OTHER_AGENTS}), "{what}: {tool}");
            assert_eq!(
                (f.starts(), f.mode(&f.home("i2"))),
                (0, 0o755),
                "{what}: {tool}"
            );
        }
    }
}

#[test]
fn a_session_opens_only_for_recorded_agents_on_this_mac() {
    let f = Fake::new();
    f.list("i9", &f.path("work"));
    assert_eq!(f.open().err(), Some(OTHER_AGENTS));

    let f = Fake::new();
    fs::remove_dir(f.home("i1")).unwrap();
    symlink(f.home("i2"), f.home("i1")).unwrap();
    assert_eq!(f.open().err(), Some(OTHER_AGENTS));

    let mut f = Fake::new();
    let kitchen = KitchenRef {
        host: "box".into(),
        name: "chef".into(),
    };
    f.id =
        f.b.store()
            .add_project("Q", "/work/chef", kitchen)
            .unwrap()
            .id;
    assert_eq!(f.open().err(), Some("other_mac"));
}

#[test]
fn nothing_changes_without_a_press() {
    for tool in [START_AGENTS, RESTORE_PERMISSIONS] {
        // The person says no, the session ends, or everything is stopped.
        type End = fn(&Fake, &Tools, &str);
        let ends: [(&str, End); 3] = [
            (NOT_ALLOWED, |f, _, id| assert!(f.repairs.answer(id, false))),
            (ENDED, |_, tools, _| tools.close()),
            (STOPPED, |f, _, _| drop(f.stop.stop("key"))),
        ];
        for (expected, end) in ends {
            let f = Fake::new();
            let tools = f.open().unwrap();
            let answer = f.asked(&tools, tool, |shown| {
                assert_eq!(
                    (f.starts(), f.mode(&f.home("i1"))),
                    (0, 0o755),
                    "before the press"
                );
                end(&f, &tools, &shown.id);
            });
            assert_eq!(answer, json!({ "code": expected }), "{tool}");
            assert_eq!(
                (f.starts(), f.mode(&f.home("i1"))),
                (0, 0o755),
                "{tool}: {expected}"
            );
            assert_eq!(f.repairs.shown(), []);
        }
        // A Stop while the kitchens are listed after the yes.
        let f = Fake::new();
        let tools = f.open().unwrap();
        let answer = f.asked(&tools, tool, |shown| {
            fs::write(f.path("slow-ls"), "").unwrap();
            f.repairs.answer(&shown.id, true);
            let end = Instant::now() + Duration::from_secs(60);
            while !f.path("listing").exists() {
                assert!(Instant::now() < end, "{tool} never listed the kitchens");
                std::thread::sleep(Duration::from_millis(10));
            }
            f.stop.stop("key");
            fs::remove_file(f.path("slow-ls")).unwrap();
        });
        assert_eq!(code(&answer), STOPPED, "{tool}");
        assert_eq!((f.starts(), f.mode(&f.home("i1"))), (0, 0o755), "{tool}");
        // A press after a Stop that was already resumed is too late as well.
        let f = Fake::new();
        let tools = f.open().unwrap();
        let answer = f.asked(&tools, tool, |shown| {
            f.stop.stop_and_wait("key", Duration::from_secs(60));
            f.stop.resume(&[]).unwrap();
            f.repairs.answer(&shown.id, true);
        });
        assert_eq!(code(&answer), STOPPED, "{tool}");
        assert_eq!((f.starts(), f.mode(&f.home("i1"))), (0, 0o755), "{tool}");
    }
}

#[test]
fn a_yes_starts_these_agents_once() {
    let f = Fake::new();
    let tools = f.open().unwrap();
    let answer = f.asked(&tools, START_AGENTS, |shown| {
        assert_eq!((&shown.wanted, &shown.project), (&Wanted::Start, &f.id));
        // Asked again meanwhile, it doesn't put up a second question.
        assert_eq!(code(&tools.call(START_AGENTS, &json!({}))), "already_asked");
        assert!(!f.repairs.answer("someone else's", true));
        assert!(f.repairs.answer(&shown.id, true));
        assert!(!f.repairs.answer(&shown.id, true), "one press, one answer");
    });
    assert_eq!(answer, json!({"code": "started"}));
    let asked = fs::read_to_string(f.path("starts")).unwrap();
    assert_eq!(asked, "resume-only --kitchen-id i1\n");
    // They run now, so there is nothing to ask.
    let again = f.unasked(&tools, START_AGENTS);
    assert_eq!(again, json!({"code": "already_running"}));
    let state = tools.call(READ_STATE, &json!({}));
    assert_eq!(
        state["lock_held_by"], "something_else",
        "the fake's supervisor isn't alive"
    );
}

#[test]
fn agents_yoke_is_starting_are_not_asked_about() {
    let f = Fake::new();
    let tools = f.open().unwrap();
    fs::write(f.path("slow-start"), "").unwrap();
    // one-shot: ends with its test
    std::thread::scope(|s| {
        let start = s.spawn(|| agents_start::press(&f.b, &f.stop, &f.id));
        let end = Instant::now() + Duration::from_secs(60);
        while f.starts() == 0 {
            assert!(Instant::now() < end, "the start never began");
            std::thread::sleep(Duration::from_millis(10));
        }
        let state = tools.call(READ_STATE, &json!({}));
        assert_eq!(state["lock_held_by"], "yoke_starting_them");
        let checks = tools.call(RUN_CHECKS, &json!({}));
        let answer = f.unasked(&tools, START_AGENTS);
        fs::remove_file(f.path("slow-start")).unwrap();
        let agents = json!({"name": "agents", "code": "starting"});
        assert!(
            checks["checks"].as_array().unwrap().contains(&agents),
            "{checks}"
        );
        assert_eq!(answer, json!({"code": "starting"}));
        assert_eq!(start_code(&start.join().unwrap()), "started");
    });
}

#[test]
fn a_yes_changes_the_permissions_of_the_one_folder_alone() {
    let f = Fake::new();
    let inside = f.home("i1").join("state.json");
    fs::write(&inside, "{}").unwrap();
    f.chmod(&inside, 0o644);
    let tools = f.open().unwrap();
    let answer = f.answered(&tools, RESTORE_PERMISSIONS, true);
    assert_eq!(answer, json!({"code": "restored"}));
    assert_eq!(f.mode(&f.home("i1")), 0o700);
    for path in [
        inside,
        f.path("work"),
        f.home("i2"),
        f.root().join("kitchens"),
    ] {
        assert_ne!(f.mode(&path) & 0o044, 0, "{path:?} is as it was");
    }
    let log = crate::audit::path(f.b.store().dir(), &f.id).unwrap();
    let log = fs::read_to_string(log).unwrap();
    assert!(log.contains("were 0755, and are 0700"), "{log}");
    // Nothing to ask about now.
    assert_eq!(
        code(&tools.call(RESTORE_PERMISSIONS, &json!({}))),
        "already"
    );
}

#[test]
fn a_button_is_shown_and_the_session_never_learns_of_the_press() {
    let f = Fake::new();
    let tools = f.open().unwrap();
    for (name, button) in Button::ALL {
        for _ in 0..2 {
            assert_eq!(
                code(&tools.call(SHOW_BUTTON, &json!({ "button": name }))),
                "shown"
            );
        }
        let shown = f.repairs.shown();
        assert_eq!(shown.len(), 1, "once, however often it asks");
        assert_eq!(shown[0].wanted, Wanted::Button { button });
        assert!(f.repairs.answer(&shown[0].id, true));
        assert_eq!(f.repairs.shown(), []);
    }
    // A Stop takes one away, and none comes up while everything is stopped.
    tools.call(SHOW_BUTTON, &json!({"button": "sign_in"}));
    f.stop.stop_and_wait("key", Duration::from_secs(60));
    assert_eq!(f.repairs.shown(), []);
    assert_eq!(
        code(&tools.call(SHOW_BUTTON, &json!({"button": "sign_in"}))),
        STOPPED
    );
    assert_eq!(f.repairs.shown(), []);
    f.stop.resume(&[]).unwrap();
    // What a session left up goes with it.
    tools.call(SHOW_BUTTON, &json!({"button": "sign_in"}));
    drop(tools);
    assert_eq!(f.repairs.shown(), []);
}

#[test]
fn the_checks_say_what_is_wrong() {
    let f = Fake::new();
    let mut tools = f.open().unwrap();
    for (claude, expected) in [
        ((|| Program::Missing) as fn() -> Program, "runtime_missing"),
        (|| Program::Here(None), "unknown"),
        (|| Program::Here(Some("2.1.0".into())), "ok"),
    ] {
        tools.claude = claude;
        let answer = tools.call(RUN_CHECKS, &json!({}));
        let checks = answer["checks"].as_array().unwrap();
        let program = checks.iter().find(|c| c["name"] == "program").unwrap();
        assert_eq!(program["code"], expected);
    }
    let check = |name: &str| {
        let answer = tools.call(RUN_CHECKS, &json!({}));
        let checks = answer["checks"].as_array().unwrap().clone();
        let found = checks.iter().find(|c| c["name"] == name).unwrap();
        found["code"].as_str().unwrap().to_string()
    };
    for (name, expected) in [
        ("hold", "ok"),
        ("disk", "ok"),
        ("versions", "ok"),
        ("folder", "ok"),
        ("permissions", "permissions_changed"),
        ("conversation", "ok"),
        ("program", "ok"),
        ("agents", "not_running"),
    ] {
        assert_eq!(check(name), expected, "{name}");
    }
    let ls = fs::read_to_string(f.path("ls.json")).unwrap();
    for (from, to, name, expected) in [
        (
            "\"resumable\":true",
            "\"resumable\":false",
            "conversation",
            "conversation_missing",
        ),
        ("\"holds\":[]", "\"holds\":[\"stop\"]", "hold", "stopped"),
        (
            "\"state_format\":14",
            "\"state_format\":15",
            "versions",
            "version_unsupported",
        ),
        (
            "\"resume-only\"",
            "\"resume\"",
            "versions",
            "kitchen_too_old",
        ),
    ] {
        assert!(ls.contains(from), "{from}: {ls}");
        fs::write(f.path("ls.json"), ls.replace(from, to)).unwrap();
        assert_eq!(check(name), expected, "{to}");
    }
    fs::write(f.path("ls.json"), &ls).unwrap();
    f.chmod(&f.home("i1"), 0o700);
    assert_eq!(check("permissions"), "ok");
    assert_eq!(f.starts(), 0);
}

#[test]
fn files_are_described_from_outside() {
    let f = Fake::new();
    let home = f.home("i1");
    fs::write(home.join("state.json"), "12345").unwrap();
    f.chmod(&home.join("state.json"), 0o600);
    // What a link points to isn't described.
    fs::write(f.path("secret"), CANARY.repeat(9)).unwrap();
    symlink(f.path("secret"), home.join("kitchen.db")).unwrap();
    let answer = f.open().unwrap().call(READ_FILES, &json!({}));
    let file = |name: &str| {
        let files = answer["files"].as_array().unwrap();
        files.iter().find(|x| x["name"] == name).unwrap().clone()
    };
    assert_eq!(
        file("state.json"),
        json!({"name": "state.json", "exists": true, "kind": "file", "yours": true, "permissions": "0600", "size": 5})
    );
    assert_eq!(
        file("project.json"),
        json!({"name": "project.json", "exists": false})
    );
    assert_eq!(file("kitchen.db")["kind"], "link");
    assert_ne!(file("kitchen.db")["size"], 9 * CANARY.len());
    assert_eq!(file("the agents' folder")["permissions"], "0755");
}

#[test]
fn a_start_for_one_kitchen_starts_no_other() {
    let f = Fake::new();
    let started = agents_start::press_only(&f.b, &f.stop, &f.id, "i9");
    assert_eq!(start_code(&started), OTHER_AGENTS);
    assert_eq!(f.starts(), 0);
    let started = agents_start::press_only(&f.b, &f.stop, &f.id, "i1");
    assert_eq!((start_code(&started), f.starts()), ("started", 1));
}
