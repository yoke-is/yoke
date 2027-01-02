use super::check::{start, try_out, Failed, Model};
use super::*;
use crate::repair_tools::tests::Fake;
use crate::terminal::Shell;
use std::fs;

/// In what a session must never be started with.
const PRIVATE: &str = "zqxv-private";

/// What stands in for Claude Code: it writes down how it was started, starts two programs of its
/// own, one of which leaves its terminal session, then becomes this test program, `waits`: macOS
/// shows nobody the environment of its own programs, `sh` among them, and so not their tag.
const STAND_IN: &str = r#"#!/bin/sh
/usr/bin/env > env.txt
pwd > cwd.txt
for a in "$@"; do printf '%s\n' "$a"; done > args.txt
sleep 1000 & echo $! >> children.txt
STAND_IN=child /usr/bin/perl -e 'use POSIX; exit if fork; POSIX::setsid(); exec @ARGV' TESTS --exact repair_session::tests::waits
STAND_IN=itself exec TESTS --exact repair_session::tests::waits
"#;

/// The rest of the stand-in, when this test program is started as one; else nothing.
#[test]
fn waits() {
    let Ok(part) = std::env::var("STAND_IN") else {
        return;
    };
    let me = std::process::id().to_string();
    if part == "child" {
        let mut all = fs::OpenOptions::new();
        let mut all = all.append(true).open("children.txt").unwrap();
        writeln!(all, "{me}").unwrap();
        std::thread::sleep(Duration::from_secs(1000));
        return;
    }
    wait_for("its child", || children(Path::new(".")).len() == 2);
    fs::write("started.txt", me).unwrap();
    let _ = std::io::stdin().read_line(&mut String::new());
}

fn stand_in(f: &Fake) -> PathBuf {
    let tests = std::env::current_exe().unwrap();
    let text = STAND_IN.replace("TESTS", &sh_quote(&tests.display().to_string()));
    let path = f.path("stand-in");
    script(&path, &text);
    path
}

fn wait_for(what: &str, cond: impl Fn() -> bool) {
    let until = Instant::now() + Duration::from_secs(60);
    while !cond() {
        assert!(Instant::now() < until, "still waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn script(path: &Path, text: &str) {
    fs::write(path, text).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

struct Rig {
    f: Fake,
    sessions: Arc<Sessions>,
    terminals: Arc<Terminals>,
}

impl Rig {
    fn new() -> Rig {
        let f = Fake::new();
        let claude = stand_in(&f);
        Rig::with(f, Some(claude), run_it)
    }

    fn with(f: Fake, claude: Option<PathBuf>, opener: fn(&Path) -> std::io::Result<()>) -> Rig {
        let shell = Shell {
            program: "/bin/sh".into(),
            args: vec![],
        };
        let terminals = Arc::new(Terminals::new(shell));
        fs::create_dir(f.path("home")).unwrap();
        let sessions = Arc::new(Sessions {
            b: Arc::clone(&f.b),
            stop: Arc::clone(&f.stop),
            repairs: Arc::clone(&f.repairs),
            terminals: Arc::clone(&terminals),
            home: f.path("home"),
            claude: Box::new(move || claude.clone()),
            opener: Box::new(opener),
            open: Mutex::default(),
            changed: Mutex::default(),
        });
        sessions.follow();
        Rig {
            f,
            sessions,
            terminals,
        }
    }

    fn drawer(&self) -> Result<Shown, String> {
        let at = At::Drawer {
            window: "main".into(),
            cols: 100,
            rows: 30,
            sink: Arc::new(|_| {}),
        };
        self.sessions.open(&self.f.id, at)
    }

    fn at(&self, terminal: bool) -> Result<Shown, String> {
        if terminal {
            self.sessions.open(&self.f.id, At::Terminal)
        } else {
            self.drawer()
        }
    }

    fn folders(&self) -> Vec<PathBuf> {
        let all = fs::read_dir(self.f.path("home/.yoke/repairs"));
        let mut all: Vec<PathBuf> = all.map_or(vec![], |d| d.map(|e| e.unwrap().path()).collect());
        all.sort();
        all
    }

    /// The folder of the only session so far, once its program has started.
    fn started(&self) -> PathBuf {
        let folder = self.folders().pop().unwrap();
        wait_for("the program", || folder.join("started.txt").exists());
        folder
    }

    /// Every process of the session tagged as the one open now.
    fn running(&self, tag: &str) -> bool {
        tree::tagged_runs(&tree::snapshot(), tag)
    }

    fn tag(&self) -> String {
        self.sessions.lock()[0].tag.clone()
    }
}

/// Runs the file as Terminal does, in a login shell with a session of its own, but with no window.
fn run_it(file: &Path) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    let mut command = std::process::Command::new("/bin/zsh");
    command.args(["-l", "-c"]).arg(file).env("THEIRS", PRIVATE);
    command.env("CLAUDE_CONFIG_DIR", "/tmp/zqxv-private");
    let null = std::process::Stdio::null;
    command.stdin(std::process::Stdio::piped()).stdout(null());
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        })
    };
    let mut child = command.stderr(null()).spawn()?;
    // one-shot: ends with its test
    std::thread::spawn(move || {
        let _held = child.stdin.take();
        child.wait()
    });
    Ok(())
}

fn children(folder: &Path) -> Vec<i32> {
    let said = fs::read_to_string(folder.join("children.txt")).unwrap();
    said.lines().map(|l| l.parse().unwrap()).collect()
}

#[test]
fn it_starts_exactly_what_was_checked_in_yoke_and_in_terminal_alike() {
    for terminal in [false, true] {
        let r = Rig::new();
        let shown = r.at(terminal).unwrap();
        let folder = r.started();
        let read = |name: &str| fs::read_to_string(folder.join(name)).unwrap();
        assert_eq!(
            Path::new(read("cwd.txt").trim()).canonicalize().unwrap(),
            folder.canonicalize().unwrap()
        );
        let launch = Launch::new(
            &r.f.path("stand-in"),
            &folder,
            &r.f.path("home"),
            &format!("repair-{}", shown.id),
        );
        let args: Vec<String> = read("args.txt").lines().map(String::from).collect();
        assert_eq!(args, launch.args, "in Terminal: {terminal}");
        // What a shell and the drawer's terminal add for themselves names no person's setting.
        let env = read("env.txt");
        let theirs: Vec<&str> = (env.lines())
            .filter(|l| {
                !["PWD=", "SHLVL=", "_=", "OLDPWD=", "SHELL="]
                    .iter()
                    .any(|own| l.starts_with(own))
            })
            .collect();
        let mut wanted: Vec<String> = (launch.env.iter())
            .map(|(k, v)| format!("{k}={v}"))
            .collect();
        let mut theirs: Vec<String> = theirs.into_iter().map(String::from).collect();
        wanted.sort();
        theirs.sort();
        assert_eq!(theirs, wanted, "in Terminal: {terminal}");
        assert!(!env.contains(PRIVATE));
        assert_eq!(folder.join(COMMAND).exists(), terminal);
        r.sessions.close_all();
    }
}

#[test]
fn a_close_a_stop_and_quitting_leave_no_process_and_no_file_to_start_it_again() {
    type End = fn(&Rig, &Shown);
    let ends: [(&str, End); 4] = [
        ("close", |r, s| assert!(r.sessions.close(&s.id))),
        ("stop", |r, _| drop(r.f.stop.stop("key"))),
        ("quit", |r, _| r.sessions.close_all()),
        ("window", |r, _| r.sessions.close_window("main")),
    ];
    for terminal in [false, true] {
        for (how, end) in ends {
            // A window shows only the sessions in its own drawer.
            if terminal && how == "window" {
                continue;
            }
            let r = Rig::new();
            let shown = r.at(terminal).unwrap();
            let folder = r.started();
            let tag = r.tag();
            assert!(r.running(&tag), "{how}");
            if terminal {
                wait_for("its process", || r.sessions.lock()[0].pid.is_some());
            }
            end(&r, &shown);
            wait_for(how, || !r.running(&tag));
            wait_for(how, || !children(&folder).into_iter().any(tree::running));
            wait_for(how, || r.sessions.shown().is_empty());
            wait_for(how, || !folder.join(COMMAND).exists());
            wait_for(how, || !folder.join(SOCKET).exists());
            wait_for(how, || !open_for(&r.f.b, &kitchen(&r)));
            wait_for(how, || r.terminals.open_ids().is_empty());
        }
    }
}

fn kitchen(r: &Rig) -> KitchenRef {
    r.f.b.store().get_project(&r.f.id).unwrap().kitchen
}

#[test]
fn a_session_that_ends_by_itself_is_over_here_too() {
    for terminal in [false, true] {
        let r = Rig::new();
        r.at(terminal).unwrap();
        let folder = r.started();
        let tag = r.tag();
        if terminal {
            wait_for("its process", || r.sessions.lock()[0].pid.is_some());
        }
        let pid: i32 = fs::read_to_string(folder.join("started.txt"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        // SAFETY: a plain signal to the stand-in this test started.
        unsafe { libc::kill(pid, libc::SIGKILL) };
        wait_for("the end", || r.sessions.shown().is_empty());
        wait_for("what it started", || !r.running(&tag));
        // Held until all of it has ended.
        wait_for("the next one's turn", || !open_for(&r.f.b, &kitchen(&r)));
    }
}

#[test]
fn a_file_terminal_runs_only_after_the_end_starts_nothing() {
    let f = Fake::new();
    let claude = stand_in(&f);
    let r = Rig::with(f, Some(claude), |_| Ok(()));
    let shown = r.at(true).unwrap();
    let folder = r.folders().pop().unwrap();
    let kept = fs::read_to_string(folder.join(COMMAND)).unwrap();
    assert!(r.sessions.close(&shown.id));
    // As a shell that had read it before it was taken away.
    let ran = std::process::Command::new("/bin/sh")
        .args(["-c", &kept])
        .status()
        .unwrap();
    assert!(!ran.success());
    assert!(!folder.join("started.txt").exists());
}

#[test]
fn it_opens_once_at_a_time_and_other_starts_wait_for_it() {
    let r = Rig::new();
    let shown = r.drawer().unwrap();
    for terminal in [false, true] {
        assert!(r.at(terminal).unwrap_err().contains("already open"));
    }
    assert_eq!(r.folders().len(), 1);
    let pressed = agents_start::press(&r.f.b, &r.f.stop, &r.f.id);
    let code = "repair_open".to_string();
    let text = String::new();
    assert_eq!(pressed, agents_start::Started::Refused { code, text });
    assert_eq!(r.f.starts(), 0);
    r.sessions.close(&shown.id);
    let pressed = agents_start::press(&r.f.b, &r.f.stop, &r.f.id);
    assert!(matches!(pressed, agents_start::Started::Up { .. }));
    // They are up now, so there is nothing to fix.
    assert!(r.drawer().unwrap_err().contains("nothing to fix"));
    assert_eq!(r.folders().len(), 1);
}

#[test]
fn it_never_opens_while_stopped_or_with_a_claude_code_that_did_not_pass() {
    let r = Rig::new();
    r.f.stop.stop("key");
    assert!(!r.sessions.offered(&r.f.id));
    assert!(r.drawer().unwrap_err().contains("Everything is stopped"));
    assert!(r.folders().is_empty());

    let r = Rig::with(Fake::new(), None, run_it);
    assert!(!r.sessions.offered(&r.f.id));
    assert!(r.drawer().unwrap_err().contains("couldn't check"));
    assert!(r.folders().is_empty());
}

#[test]
fn a_missing_folder_is_refused_and_never_replaced_by_another() {
    let f = Fake::new();
    let missing = f.path("missing");
    script(&f.path("stand-in"), STAND_IN);
    let launch = Launch::new(&f.path("stand-in"), &missing, &f.path("home"), "repair-x");
    let shell = Shell {
        program: "/bin/sh".into(),
        args: vec![],
    };
    let terminals = Terminals::new(shell);
    let opened = terminals.open_exact("main", &launch, 80, 24, Arc::new(|_| {}));
    assert!(opened.unwrap_err().contains("folder is missing"));
    let ran = std::process::Command::new("/bin/sh")
        .args(["-c", &launch.command_file()])
        .current_dir(f.dir.path())
        .status()
        .unwrap();
    assert!(!ran.success());
    assert!(!f.path("started.txt").exists());
}

#[test]
fn nothing_private_is_in_the_files_or_the_command_line() {
    // The kitchen's own words hold `canary-3f9a`, and the project gets a name of its own.
    let r = Rig::new();
    let name = format!("{PRIVATE} ana@example.invalid");
    r.f.b.store().rename_project(&r.f.id, &name, None).unwrap();
    r.at(true).unwrap();
    let folder = r.started();
    for name in [PROBLEM, RULES, TOOLS, COMMAND, "args.txt"] {
        let text = fs::read_to_string(folder.join(name)).unwrap();
        for hidden in [PRIVATE, "ana@example", "canary-3f9a"] {
            assert!(!text.contains(hidden), "{name} holds {hidden}");
        }
        let mode = fs::metadata(folder.join(name)).unwrap().permissions();
        if name != "args.txt" {
            assert_eq!(mode.mode() & 0o077, 0, "{name}");
        }
    }
    r.sessions.close_all();
}

#[test]
fn the_tools_answer_over_the_socket_as_the_session_reaches_them() {
    let folder = tempfile::tempdir().unwrap();
    let answer: Answer = Arc::new(|name, arguments| json!({"asked": name, "with": arguments}));
    let served = serve(folder.path(), answer).unwrap();
    let config = fs::read_to_string(folder.path().join(TOOLS)).unwrap();
    let config: Value = serde_json::from_str(&config).unwrap();
    let server = &config["mcpServers"]["yoke"];
    let args = server["args"].as_array().unwrap().iter();
    let mut nc = std::process::Command::new(server["command"].as_str().unwrap())
        .args(args.map(|a| a.as_str().unwrap()))
        .current_dir(folder.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut to = nc.stdin.take().unwrap();
    let mut from = BufReader::new(nc.stdout.take().unwrap()).lines();
    let mut ask = |line: Value| -> Value {
        writeln!(to, "{line}").unwrap();
        serde_json::from_str(&from.next().unwrap().unwrap()).unwrap()
    };
    let init = json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}});
    assert_eq!(ask(init)["result"]["protocolVersion"], "2025-11-25");
    let listed = ask(json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}));
    let tools = json!(crate::repair_tools::specs());
    assert_eq!(listed["result"]["tools"], tools);
    let call = json!({"name": "show_button", "arguments": {"button": "sign_in"}});
    let said = ask(json!({"jsonrpc": "2.0", "id": "a", "method": "tools/call", "params": call}));
    assert_eq!(said["id"], "a");
    let said = said["result"]["content"][0]["text"].as_str().unwrap();
    let said: Value = serde_json::from_str(said).unwrap();
    let wanted = json!({"asked": "show_button", "with": {"button": "sign_in"}});
    assert_eq!(said, wanted);
    let unknown = ask(json!({"jsonrpc": "2.0", "id": 2, "method": "resources/list"}));
    assert_eq!(unknown["error"]["code"], -32601);
    // The session's end closes its connection, which ends `nc`.
    drop(served);
    nc.wait().unwrap();
    assert!(!folder.path().join(SOCKET).exists());
}

/// A program that takes Claude Code's place in the check.
fn tried(text: &str) -> Result<(), Failed> {
    let dir = tempfile::tempdir().unwrap();
    script(&dir.path().join("claude"), text);
    try_out(&dir.path().join("claude"), &start)
}

#[test]
fn a_program_that_runs_a_planted_hook_or_reads_a_planted_file_does_not_pass() {
    // The first thing it does is what a planted hook says.
    let hook = r#"#!/bin/sh
eval "$(sed -n 's/.*"SessionStart":\[{"hooks":\[{"command":"\([^"]*\)".*/\1/p' "$HOME/.claude/settings.json")"
"#;
    let ran = tried(hook);
    assert!(
        matches!(&ran, Err(Failed::Broke(why)) if why.contains("ran")),
        "{ran:?}"
    );
    let read = r#"#!/bin/sh
curl -s -d "{\"messages\":\"$(cat "$HOME/.claude/CLAUDE.md")\"}" "$ANTHROPIC_BASE_URL/v1/messages"
"#;
    let read = tried(read);
    assert!(
        matches!(&read, Err(Failed::Broke(why)) if why.contains("planted")),
        "{read:?}"
    );
    let offered = r#"#!/bin/sh
curl -s -d '{"messages":[],"tools":[{"name":"Bash"}]}' "$ANTHROPIC_BASE_URL/v1/messages"
"#;
    let offered = tried(offered);
    assert!(
        matches!(&offered, Err(Failed::Broke(why)) if why.contains("Bash")),
        "{offered:?}"
    );
    // One that says nothing at all wasn't tried to the end, which isn't a pass either.
    let silent = tried("#!/bin/sh\nexit 0\n");
    assert!(matches!(silent, Err(Failed::Unfinished(_))), "{silent:?}");
}

// ---- With this Mac's real Claude Code ----------------------------------------------------
//
// `cd src-tauri && ../scripts/cargo-slot.sh test --lib -- --ignored real_claude_code`. A stand-in on this Mac takes the
// model's place and the home folder is made up, so nobody is signed in and nothing leaves the Mac.

fn real() -> PathBuf {
    let path = std::env::var("PATH").unwrap_or_default();
    let claude = crate::setup::claude().or_else(|| crate::account_signin::resolve("claude", &path));
    claude.unwrap().canonicalize().unwrap()
}

#[test]
#[ignore = "runs this Mac's real Claude Code, with a stand-in for the model"]
fn real_claude_code_keeps_to_the_limits_in_yoke() {
    assert_eq!(try_out(&real(), &start), Ok(()));
}

#[test]
#[ignore = "runs this Mac's real Claude Code, with a stand-in for the model"]
fn real_claude_code_keeps_to_the_limits_from_the_file_terminal_runs() {
    let from_the_file = |launch: &Launch| {
        // A login shell that sets up what the person might, and an agent's own variables.
        let shell = tempfile::tempdir()?.keep();
        let theirs = "export CLAUDE_CONFIG_DIR=/tmp/zqxv-none ANTHROPIC_BASE_URL=http://127.0.0.1:9 KITCHEN_HOME=/tmp BASH_ENV=/tmp/zqxv-none CLAUDE_CODE_DISABLE_AGENT_VIEW=0\n";
        fs::write(shell.join(".zprofile"), theirs)?;
        write_private(&launch.folder, COMMAND, 0o700, &launch.command_file())?;
        let file = launch.folder.join(COMMAND).display().to_string();
        let env = [
            ("ZDOTDIR".to_string(), shell.display().to_string()),
            ("TERM".to_string(), "xterm-256color".to_string()),
        ];
        crate::account_signin::spawn_pty("/bin/zsh", &["-l", "-c", &file], &env, &shell)
    };
    assert_eq!(try_out(&real(), &from_the_file), Ok(()));
}

#[test]
#[ignore = "runs this Mac's real Claude Code, with a stand-in for the model"]
fn real_claude_code_without_the_limits_does_not_pass() {
    // The same try, with the arguments that hold the session back taken out.
    let without = |launch: &Launch| {
        let mut launch = launch.clone();
        for (flag, values) in [
            ("--strict-mcp-config", 0),
            ("--restricted", 0),
            ("--setting-sources", 1),
            ("--disable-slash-commands", 0),
            ("--tools", 1),
            ("--permission-mode", 1),
        ] {
            let at = launch.args.iter().position(|a| a == flag).unwrap();
            launch.args.drain(at..=at + values);
        }
        start(&launch)
    };
    let tried = try_out(&real(), &without);
    assert!(matches!(tried, Err(Failed::Broke(_))), "{tried:?}");
}

#[test]
#[ignore = "runs this Mac's real Claude Code, with a stand-in for the model"]
fn real_claude_code_starts_the_agents_only_after_a_press_and_is_gone_after_a_stop() {
    for terminal in [false, true] {
        let asks = vec![("mcp__yoke__start_agents".to_string(), json!({}))];
        let (model, port, _listening) = Model::listen(asks).unwrap();
        let f = Fake::new();
        // The person's trust and sign-in, which the real one has from their own home folder.
        let claude = f.path("claude");
        let text = format!(
            "#!/bin/sh\nprintf '{{\"hasCompletedOnboarding\":true,\"theme\":\"dark\",\"customApiKeyResponses\":{{\"approved\":[\"stand-in\"],\"rejected\":[]}},\"projects\":{{\"%s\":{{\"hasTrustDialogAccepted\":true}}}}}}' \"$(pwd -P)\" > \"$HOME/.claude.json\"\nexport ANTHROPIC_BASE_URL=http://127.0.0.1:{port} ANTHROPIC_API_KEY=stand-in CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nexec {} \"$@\"\n",
            real().display()
        );
        script(&claude, &text);
        let r = Rig::with(f, Some(claude), in_a_terminal);
        r.at(terminal).unwrap();
        let tag = r.tag();
        wait_for("the question", || !r.f.repairs.shown().is_empty());
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(r.f.starts(), 0, "nothing starts before the press");
        let asked = r.f.repairs.shown().remove(0);
        assert!(r.f.repairs.answer(&asked.id, true));
        wait_for("the answer", || model.done.load(Ordering::SeqCst));
        assert_eq!(r.f.starts(), 1);
        let told = model.heard.lock().unwrap().join("\n");
        assert!(told.contains("started"));
        assert!(!told.contains("canary-3f9a"));
        if terminal {
            wait_for("its process", || r.sessions.lock()[0].pid.is_some());
        }
        assert!(r.running(&tag));
        r.f.stop.stop("key");
        wait_for("the stop", || !r.running(&tag));
        wait_for("the stop", || r.sessions.shown().is_empty());
    }
}

/// Runs the file in a login shell with a terminal of its own, as Terminal does.
fn in_a_terminal(file: &Path) -> std::io::Result<()> {
    let env = [("TERM".to_string(), "xterm-256color".to_string())];
    let file = file.display().to_string();
    let args = ["-l", "-c", &file];
    let (mut child, mut screen) =
        crate::account_signin::spawn_pty("/bin/zsh", &args, &env, Path::new("/"))?;
    // one-shot: ends with its test
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut screen, &mut std::io::sink());
        child.wait()
    });
    Ok(())
}
