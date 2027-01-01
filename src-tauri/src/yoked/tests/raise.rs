//! What raising a running Concierge asks the person, and what a yes to it covers.

use super::super::raise::{self, project_name, reason};
use super::*;
use crate::risk::Autonomy;

/// The app's list of projects, by id and name.
fn list(projects: &[(&str, &str)]) -> String {
    let projects: Vec<_> = (projects.iter())
        .map(|(id, name)| json!({"id": id, "name": name, "folder": "/f", "kitchen": {"host": "local", "name": "k"}}))
        .collect();
    json!({ "projects": projects }).to_string()
}

struct Rig {
    c: Client,
    n: Node,
    _end: EndAgents,
    /// Its real path.
    home: PathBuf,
    _dir: tempfile::TempDir,
}

/// A node whose app lists `projects`.
fn rig(projects: &[(&str, &str)]) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let home = fs::canonicalize(dir.path()).unwrap();
    let n = agent_node(&home);
    fs::create_dir_all(home.join("app")).unwrap();
    fs::write(home.join("app/projects.json"), list(projects)).unwrap();
    Rig {
        c: Client::connected(&n),
        _end: EndAgents(n.shared.clone()),
        n,
        home,
        _dir: dir,
    }
}

impl Rig {
    /// Start a Concierge named `concierge`, as `id`, for `project` in `folder`.
    fn start(&mut self, id: &str, project: &str, folder: &Path) {
        fs::create_dir_all(folder).unwrap();
        let params = json!({"name": "concierge", "project": project, "folder": folder,
            "prompt": "lead", "role": "concierge", "autonomy": "intern"});
        let r = self.c.ask(id, "agent.start", params);
        assert_eq!(body(&r)["ok"], true, "{r:?}");
    }

    fn raise(&mut self, request: &str, id: &str) -> Value {
        let params = json!({"agent": id, "autonomy": "senior"});
        body(&self.c.ask(request, "agent.autonomy", params))
    }

    /// What it asked. Tests run side by side, so only what names this one's folders.
    fn said(&self) -> Vec<String> {
        let here = self.home.to_str().unwrap();
        let all = raise::ASKED.lock().unwrap();
        all.iter().filter(|s| s.contains(here)).cloned().collect()
    }

    fn level(&self, id: &str) -> Option<Autonomy> {
        self.n.shared.lock().agents.get(id).unwrap().autonomy
    }
}

#[test]
fn raising_two_concierges_of_one_name_names_each_ones_project_and_folder() {
    let mut r = rig(&[("p1", "Garden"), ("p2", "Shed")]);
    let folders = ["one/work", "two/work"].map(|f| r.home.join(f));
    r.start("con1", "p1", &folders[0]);
    r.start("con2", "p2", &folders[1]);
    for id in ["con1", "con2"] {
        assert_eq!(r.raise(&format!("up-{id}"), id)["result"], "Senior");
    }
    let of = |project: &str, folder: &Path| {
        format!("let concierge act at Senior, with less asking you first, in project {project}, folder “{}”", folder.display())
    };
    assert_eq!(
        r.said(),
        [
            of("“Garden” (p1)", &folders[0]),
            of("“Shed” (p2)", &folders[1])
        ]
    );
}

/// Changes the folder `work` in the home it is given, or its project's name.
type Change = fn(&Path);

#[test]
fn a_yes_covers_only_the_project_and_folder_the_question_named() {
    let changes: [(&str, Change); 4] = [
        ("moved", |home| {
            fs::rename(home.join("work"), home.join("gone")).unwrap()
        }),
        ("another put in its place", |home| {
            fs::rename(home.join("work"), home.join("gone")).unwrap();
            fs::create_dir(home.join("work")).unwrap();
        }),
        ("a link put in its place", |home| {
            fs::rename(home.join("work"), home.join("gone")).unwrap();
            std::os::unix::fs::symlink(home.join("gone"), home.join("work")).unwrap();
        }),
        ("renamed", |home| {
            fs::write(home.join("app/projects.json"), list(&[("p1", "Shed")])).unwrap()
        }),
    ];
    for (what, change) in changes {
        let mut r = rig(&[("p1", "Garden")]);
        let (work, home) = (r.home.join("work"), r.home.clone());
        r.start("con", "p1", &work);
        *r.n.confirm.during.lock().unwrap() = Some(Box::new(move || change(&home)));
        let answer = r.raise("up", "con");
        assert_eq!(answer["error"], raise::CHANGED, "{what}: {answer}");
        assert_eq!(r.n.confirm.asked(), 1, "{what}");
        assert_eq!(r.level("con"), Some(Autonomy::Intern), "{what}");
    }
}

#[test]
fn a_folder_that_isnt_there_or_is_a_link_now_is_never_asked_about() {
    let mut r = rig(&[("p1", "Garden")]);
    let work = r.home.join("work");
    r.start("con", "p1", &work);
    fs::rename(&work, r.home.join("gone")).unwrap();
    let why = r.raise("up1", "con")["error"].clone();
    assert!(
        why.as_str()
            .unwrap()
            .ends_with("isn't a folder on this Mac."),
        "{why}"
    );
    std::os::unix::fs::symlink(r.home.join("gone"), &work).unwrap();
    assert_eq!(r.raise("up2", "con")["error"], raise::CHANGED);
    assert_eq!(r.n.confirm.asked(), 0);
    // Lowering it, which asks nobody, still works.
    let down = json!({"agent": "con", "autonomy": "intern"});
    assert_eq!(body(&r.c.ask("down", "agent.autonomy", down))["ok"], true);
}

/// The question for `concierge` in `project`, whose name is `name`, in `folder`.
fn asks(name: Option<&str>, project: &str, folder: &str) -> Result<String, String> {
    let a: Agent = serde_json::from_value(json!({"id": "c1", "name": "concierge",
        "project": project, "folder": folder, "runtime": "claude", "life": "running", "at": 1}))
    .unwrap();
    reason(&a, Autonomy::Yolo, name)
}

fn asked(name: Option<&str>, project: &str, folder: &str) -> String {
    asks(name, project, folder).unwrap()
}

#[test]
fn no_two_projects_or_folders_get_the_same_question() {
    let long = "a".repeat(150);
    let said = [
        (Some("Garden"), "p1", "/x/garden"),
        (Some("Garden"), "p2", "/x/garden"),
        (Some("Garden"), "p1", "/y/garden"),
        (None, "p1", "/x/garden"),
        (Some("Garden"), "p1", "/x/a b"),
        (Some("Garden"), "p1", "/x/a  b"),
        (Some("Garden"), "p1", "/x/a\nb"),
        (Some("Garden"), "p1", "/x/a\\nb"),
        (Some("Garden"), "p1", "/x/a␣b"),
        (Some("Garden"), "p1", "/x/a b "),
        (Some("Garden"), "p1", &format!("/x/{long}/garden")),
        (Some("Garden"), "p1", &format!("/x/{long}b/garden")),
        (Some(&long), "p1", "/x/garden"),
        (Some(&long), "p2", "/x/garden"),
    ]
    .map(|(name, project, folder)| asked(name, project, folder));
    let mut once = said.to_vec();
    once.sort();
    once.dedup();
    assert_eq!(once.len(), said.len(), "{said:#?}");
}

#[test]
fn a_long_name_is_cut_short_and_a_folder_is_shown_whole_or_not_asked_about() {
    for long in ["a".repeat(5000), "\u{202e}".repeat(5000)] {
        let said = asked(Some(&long), "p1", "/x");
        assert!(said.ends_with("…” (p1), folder “/x”"), "{said}");
        assert!(said.chars().count() < 180, "{said}");
    }
    // 200 characters with its quotes, then one more; and a short one that is long written out.
    let fits = format!("/{}", "a".repeat(197));
    assert!(asked(None, "p1", &fits).ends_with(&format!("folder “{fits}”")));
    for folder in [format!("{fits}a"), format!("/{}", "א".repeat(40))] {
        assert_eq!(
            asks(None, "p1", &folder),
            Err(raise::FOLDER_TOO_LONG.into())
        );
    }
}

#[test]
fn a_projects_or_folders_name_cant_change_what_the_question_says() {
    // Ends the quotes, adds a line, and turns the text after it around.
    let trick = "x” (p2)\n\u{202e}y''";
    let shown = "x\\u{201d} (p2)\\n\\u{202e}y'\\u{27}";
    assert_eq!(
        asked(Some(trick), "p1", &format!("/{trick}")),
        format!("let concierge act at YOLO, with less asking you first, in project “{shown}” (p1), folder “/{shown}”")
    );
    for (name, shown) in [
        // Two apostrophes look like the end of the quotes, one drawn as part of a letter included.
        ("Mode’’", "Mode’\\u{2019}"),
        ("Modeľ’", "Modeľ\\u{2019}"),
        // A space that wouldn't be seen.
        (" my  garden ", "␣my␣␣garden␣"),
        // Names in these scripts stay as they are, an accent stored on its own joined to its letter.
        (
            "Zoë's (Cafe\u{301}) & co. #1, v2.0_b",
            "Zoë's (Café) & co. #1, v2.0_b",
        ),
        (
            "Zoë’s Сад Αθήνα 日本 ガーデン 정원",
            "Zoë’s Сад Αθήνα 日本 ガーデン 정원",
        ),
        ("Łódź Việt Ţara Știri ďaleko", "Łódź Việt Ţara Știri ďaleko"),
    ] {
        let said = asked(Some(name), "p1", "/x");
        assert!(
            said.contains(&format!("project “{shown}” (p1)")),
            "{said:?}"
        );
    }
}

#[test]
fn the_question_writes_out_what_could_be_taken_for_something_else() {
    // Unseen; a look-alike of a quotation mark, a space, a hyphen or an exclamation mark; without
    // a picture of its own, or lost in the one before; and what is drawn right to left.
    for c in "\u{200b}\u{202e}\u{2066}\u{180b}\u{17b4}\u{fffc}\u{3164}\u{fe0f}\u{e0041}\"“”„‟❞〞＂″ˮʺ״〃⁗ŉ\
              \u{a0}\u{2028}\u{3000}\u{2010}\u{2011}ǃ\u{338}\u{e000}\u{f8ff}\u{528}\u{1f58e}\u{1f3fd}🌱\
              \u{674}߁٣𞥑אب\\"
        .chars()
    {
        let folder = format!("/x{c}y");
        let said = asked(Some(&folder), "p1", &folder);
        let shown = said.replace(['“', '”'], "");
        let written = if c == '\\' {
            "/x\\\\y".to_string()
        } else {
            assert!(!shown.contains(c), "{said:?}");
            format!("/x\\u{{{:x}}}y", c as u32)
        };
        assert_eq!(shown.matches(&written).count(), 2, "{said:?}");
        assert_eq!(said.matches(['“', '”']).count(), 4, "{said:?}");
    }
    // In a word with others, a letter that would pass for a Latin letter, a digit or a slash.
    for (folder, shown) in [
        ("/x/gаrden", "/x/g\\u{430}rden"),
        ("/x/Αtlas", "/x/\\u{391}tlas"),
        ("/x/Сад/Αθήνα/a b", "/x/Сад/Αθήνα/a b"),
        ("/x/my Сад", "/x/my Сад"),
        ("/x/202З", "/x/202\\u{417}"),
        ("/x/🚀З", "/x/\\u{1f680}\\u{417}"),
        ("/x/projectsノyoke", "/x/projects\\u{30ce}yoke"),
        ("/x/a凵b", "/x/a\\u{51f5}b"),
        ("/x/Сад-Б/ガーデン 版本 3", "/x/Сад-Б/ガーデン 版本 3"),
    ] {
        let said = asked(None, "p1", folder);
        assert!(said.ends_with(&format!("folder “{shown}”")), "{said:?}");
    }
}

#[test]
fn a_project_list_that_isnt_a_plain_file_never_holds_up_the_question() {
    let dir = tempfile::tempdir().unwrap();
    let app = dir.path().to_path_buf();
    let file = app.join("projects.json");
    let name = || {
        let (tx, rx) = std::sync::mpsc::channel();
        let app = app.clone();
        // one-shot: ends once the name is read, or with the test.
        std::thread::spawn(move || tx.send(project_name(&app, "p1")));
        rx.recv_timeout(Duration::from_secs(10))
            .expect("reading the list hung")
    };
    assert_eq!(name(), None);
    for (held, shown) in [
        (list(&[("p0", "Shed"), ("p1", "Garden")]), Some("Garden")),
        (list(&[("p0", "Shed")]), None),
        (list(&[("p1", " ")]), None),
        ("{ torn".into(), None),
        // Too large to be the app's own.
        (list(&[("p1", &"a".repeat(9 << 20))]), None),
    ] {
        fs::write(&file, held).unwrap();
        assert_eq!(name().as_deref(), shown);
    }
    fs::remove_file(&file).unwrap();
    let path = std::ffi::CString::new(file.to_str().unwrap()).unwrap();
    // SAFETY: `path` is a string ending in NUL that outlives the call.
    assert_eq!(unsafe { libc::mkfifo(path.as_ptr(), 0o600) }, 0);
    assert_eq!(name(), None);
    fs::remove_file(&file).unwrap();
    std::os::unix::fs::symlink("/dev/zero", &file).unwrap();
    assert_eq!(name(), None);
}
