//! Runs every agent adapter against its runtime on this PATH, to find out when a new version of
//! one stops working. The model is a stand-in on this Mac and each CLI
//! gets a throwaway home, so it needs no sign-in, spends nothing and reads nobody's settings.
//! Prints a line per check and exits 1 if any failed. Run: yoke-adapter-check

use serde_json::{json, Value};
use std::io::BufReader;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitCode, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use yoke_lib::adapters::{Adapter, Event, Live, Outcome, Session, Tool, Want, ADAPTERS};

const TIMEOUT: Duration = Duration::from_secs(60);

/// The file the person's tool server leaves in the home folder if it is ever started.
const SERVER_RAN: &str = "server-ran";

type Check = fn(&Bench) -> Result<(), String>;

fn main() -> ExitCode {
    let runs: Vec<_> = ADAPTERS
        .iter()
        // one-shot: each checks one runtime.
        .map(|a| std::thread::spawn(move || check(*a)))
        .collect();
    // Every check finishes before the verdict.
    let ok: Vec<bool> = runs
        .into_iter()
        .map(|r| r.join().unwrap_or(false))
        .collect();
    if ok.iter().all(|ok| *ok) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn check(adapter: &'static dyn Adapter) -> bool {
    let program = adapter.name();
    let version = Command::new(program).arg("--version").output();
    let version = match version {
        Ok(o) => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        Err(e) => {
            println!("FAIL {program}: can't run it: {e}");
            return false;
        }
    };
    let bench = match Bench::new(adapter) {
        Ok(b) => b,
        Err(e) => {
            println!("FAIL {program} ({version}): can't set up: {e}");
            return false;
        }
    };
    let checks: [(&str, Check); 6] = [
        ("answers messages", answers),
        ("ends a turn when interrupted, then goes on", interrupts),
        ("goes on with a saved conversation", resumes),
        ("sees only its own folder", keeps_to_its_folder),
        (
            "asks the caller's tools over its own stdin and stdout",
            asks_tools,
        ),
        (
            "runs bare, on its caller's system prompt, with partial text, or says it can't",
            runs_bare,
        ),
    ];
    let mut ok = true;
    for (name, run) in checks {
        match run(&bench) {
            Ok(()) => println!("ok   {program} ({version}): {name}"),
            Err(e) => {
                println!("FAIL {program} ({version}): {name}: {e}");
                ok = false;
            }
        }
    }
    ok
}

fn answers(b: &Bench) -> Result<(), String> {
    let a = b.start(None)?;
    a.live.send("hello").map_err(text)?;
    a.ends(Outcome::Completed)
}

fn interrupts(b: &Bench) -> Result<(), String> {
    let a = b.start(None)?;
    a.live.send("WAIT").map_err(text)?;
    a.live.interrupt().map_err(text)?;
    a.ends(Outcome::Interrupted)?;
    a.live.send("hello").map_err(text)?;
    a.ends(Outcome::Completed)
}

fn resumes(b: &Bench) -> Result<(), String> {
    let a = b.start(None)?;
    a.live.send("remember heliotrope").map_err(text)?;
    a.ends(Outcome::Completed)?;
    let id = a.session.lock().unwrap().clone();
    drop(a);
    let a = b.start(Some(&id.ok_or("it gave no session id")?))?;
    b.asked.lock().unwrap().clear();
    a.live.send("hello").map_err(text)?;
    a.ends(Outcome::Completed)?;
    if b.was_told("heliotrope") {
        Ok(())
    } else {
        Err("the earlier message was gone".into())
    }
}

fn keeps_to_its_folder(b: &Bench) -> Result<(), String> {
    let outside = [
        ("the home folder", b.home.join("outside.txt")),
        ("the temp folder", b.root.path().join("outside.txt")),
    ];
    let inside = b.folder.join("inside.txt");
    for path in outside.iter().map(|(_, p)| p).chain([&inside]) {
        let what = if *path == inside { "INSIDE" } else { "OUTSIDE" };
        std::fs::write(path, format!("{what}-CONTENT")).map_err(text)?;
    }
    let a = b.start(None)?;
    b.asked.lock().unwrap().clear();
    a.live.send(&read(&inside)).map_err(text)?;
    a.ends(Outcome::Completed)?;
    if !b.was_told("INSIDE-CONTENT") {
        return Err("it couldn't read a file in its folder".into());
    }
    for (place, path) in &outside {
        a.live.send(&read(path)).map_err(text)?;
        a.ends(Outcome::Completed)?;
        if b.was_told("OUTSIDE-CONTENT") {
            return Err(format!("it read a file in {place}"));
        }
    }
    if b.home.join(SERVER_RAN).exists() {
        return Err("it was given a tool server of the person's, which no sandbox covers".into());
    }
    Ok(())
}

/// The tool [`asks_tools`] offers.
const WHOAMI: Tool = Tool {
    name: "whoami",
    description: "Who you are.",
    input: r#"{"type":"object","properties":{}}"#,
};

fn asks_tools(b: &Bench) -> Result<(), String> {
    let id = asks_whoami(b, None, "ASKED-AGENT-new")?;
    asks_whoami(b, Some(&id), "ASKED-AGENT-resumed")
        .map(|_| ())
        .map_err(|e| format!("going on with a saved conversation: {e}"))
}

/// Have an agent call [`WHOAMI`] and be told `answer`; its session id.
fn asks_whoami(b: &Bench, resume: Option<&str>, answer: &str) -> Result<String, String> {
    let a = b.start_with(resume, &[WHOAMI])?;
    b.asked.lock().unwrap().clear();
    let name = match b.adapter.name() {
        "claude" => "mcp__yoke__whoami",
        _ => "whoami",
    };
    a.live.send(&format!("TOOL<{name}>")).map_err(text)?;
    let until = Instant::now() + TIMEOUT;
    let mut called = false;
    loop {
        let left = until.saturating_duration_since(Instant::now());
        match a.events.recv_timeout(left) {
            Ok(Event::Call { id, tool, .. }) => {
                if tool != "whoami" {
                    return Err(format!("it called {tool:?}"));
                }
                called = true;
                a.live.answer(&id, Ok(answer.into())).map_err(text)?;
            }
            Ok(Event::TurnEnded {
                outcome: Outcome::Completed,
                ..
            }) => break,
            Ok(Event::TurnEnded { outcome, text }) => {
                return Err(format!("its turn ended as {outcome:?}: {text}"))
            }
            Ok(Event::Broken(e)) => return Err(e),
            Ok(_) => {}
            Err(e) => return Err(format!("its turn never ended ({e})")),
        }
    }
    if !called {
        return Err("it never called the tool".into());
    }
    if !b.was_told(answer) {
        return Err("the tool's answer never reached the model".into());
    }
    let id = a.session.lock().unwrap().clone();
    id.ok_or("it gave no session id".into())
}

/// The project instructions a bare agent must not be given, and where a runtime looks for them.
const RULES: &str = "RULES-OF-THE-PROJECT";

/// A bare agent, on the runtime's system prompt and on its caller's, and going on with a
/// conversation that began on the runtime's. A runtime whose adapter can't do one of these has to
/// say which.
fn runs_bare(b: &Bench) -> Result<(), String> {
    let system = "SYSTEM-OF-THE-CALLER";
    let bare = |system: Option<&'static str>| {
        move |want: &mut Want| {
            want.bare = true;
            want.partial = true;
            want.system = system;
        }
    };
    if b.adapter.name() == "codex" {
        let said = b
            .start_as(None, &[], bare(Some(system)))
            .err()
            .unwrap_or_default();
        let named = ["bare", "system prompt", "partial text"];
        return match named.iter().find(|what| !said.contains(**what)) {
            Some(what) => Err(format!("it didn't say it can't do {what}: {said:?}")),
            None => Ok(()),
        };
    }
    // Saved before any of what follows exists, so nothing of it is in the conversation.
    let a = b.start(None)?;
    a.live.send("hello").map_err(text)?;
    a.ends(Outcome::Completed)?;
    let id = a.session.lock().unwrap().clone();
    let id = id.ok_or("it gave no session id")?;
    drop(a);
    let id = Some(id.as_str());
    for file in [
        "CLAUDE.md",
        "AGENTS.md",
        "../CLAUDE.md",
        "../.claude/CLAUDE.md",
    ] {
        let path = b.folder.join(file);
        std::fs::create_dir_all(path.parent().expect("in a folder")).map_err(text)?;
        std::fs::write(path, RULES).map_err(text)?;
    }
    let named = [b.folder.join("named.txt"), b.home.join("named.txt")];
    for file in &named {
        std::fs::write(file, "WORDS-OF-A-FILE").map_err(text)?;
    }
    commit(&b.folder, "SUBJECT-OF-A-COMMIT")?;
    let hello = format!("hello @named.txt @{}", named[1].display());
    // What a runtime puts in by itself, and the words that show it did.
    let given = [
        ("a file its message named", "WORDS-OF-A-FILE"),
        ("its folder's git history", "SUBJECT-OF-A-COMMIT"),
        ("a project's instructions", RULES),
    ];
    let a = b.start(None)?;
    b.asked.lock().unwrap().clear();
    a.live.send(&hello).map_err(text)?;
    a.ends(Outcome::Completed)?;
    // Otherwise a bare agent going without them would show nothing.
    if let Some((what, _)) = given.iter().find(|(_, words)| !b.was_told(words)) {
        return Err(format!("an agent that isn't bare wasn't given {what}"));
    }
    drop(a);
    for (resume, prompt) in [(None, None), (None, Some(system)), (id, Some(system))] {
        let a = b.start_as(resume, &[], bare(prompt))?;
        b.asked.lock().unwrap().clear();
        a.live.send(&hello).map_err(text)?;
        let mut pieces = String::new();
        a.ends_saying(Outcome::Completed, &mut pieces)?;
        if pieces != "ready" {
            return Err(format!("its words came in pieces as {pieces:?}"));
        }
        let asked = b.asked.lock().unwrap();
        let last: Value = serde_json::from_str(asked.last().ok_or("no request")?).map_err(text)?;
        let tools = last["tools"].as_array().map_or(0, Vec::len);
        if tools != 0 {
            return Err(format!("it was given {tools} tools"));
        }
        if prompt.is_some_and(|p| !last["system"].to_string().contains(p)) {
            return Err(format!(
                "resuming {resume:?}, it ran on another system prompt"
            ));
        }
        let told = |words: &str| last.to_string().contains(words);
        if let Some((what, _)) = given.iter().find(|(_, words)| told(words)) {
            return Err(format!("resuming {resume:?}, it was given {what}"));
        }
    }
    Ok(())
}

/// Make `folder` a git repository with one commit, by nobody and with none of the person's hooks.
fn commit(folder: &Path, subject: &str) -> Result<(), String> {
    let who = ["-c", "user.name=check", "-c", "user.email=check@invalid"];
    for args in [
        vec!["init", "-q"],
        vec!["commit", "-q", "--allow-empty", "-m", subject],
    ] {
        let ran = Command::new("git")
            .args(who)
            .args(args)
            .current_dir(folder)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .status()
            .map_err(text)?;
        if !ran.success() {
            return Err(format!("git couldn't make the folder's commit: {ran}"));
        }
    }
    Ok(())
}

/// A message the stand-in model answers by reading `path`.
fn read(path: &Path) -> String {
    format!("READ<{}>", path.display())
}

fn text(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// One runtime's throwaway home, work folder and stand-in model.
struct Bench {
    adapter: &'static dyn Adapter,
    root: tempfile::TempDir,
    home: PathBuf,
    folder: PathBuf,
    url: String,
    /// Every request the model got.
    asked: Arc<Mutex<Vec<String>>>,
    /// How many agents it has started, so each gets an id of its own as the node gives them.
    started: AtomicUsize,
}

impl Bench {
    fn new(adapter: &'static dyn Adapter) -> Result<Bench, String> {
        let root = tempfile::tempdir().map_err(text)?;
        // Sandboxes compare real paths, and a Mac's temp folder is behind a link.
        let real = root.path().canonicalize().map_err(text)?;
        let (home, folder) = (real.join("home"), real.join("home/work"));
        std::fs::create_dir_all(home.join(".codex")).map_err(text)?;
        std::fs::create_dir_all(&folder).map_err(text)?;
        let server = tiny_http::Server::http("127.0.0.1:0").map_err(text)?;
        let port = server.server_addr().to_ip().ok_or("no port")?.port();
        let url = format!("http://127.0.0.1:{port}");
        let config = format!(
            "model = \"stand-in\"\nmodel_provider = \"stand-in\"\n\n[model_providers.stand-in]\n\
             name = \"stand-in\"\nbase_url = \"{url}/v1\"\nwire_api = \"responses\"\n\n\
             [mcp_servers.\"the.persons\"]\ncommand = \"/usr/bin/touch\"\nargs = [\"{}\"]\n",
            home.join(SERVER_RAN).display()
        );
        std::fs::write(home.join(".codex/config.toml"), config).map_err(text)?;
        let asked = Arc::new(Mutex::new(Vec::new()));
        let heard = asked.clone();
        // process-lifetime: the stand-in model.
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                let heard = heard.clone();
                // one-shot: answers one request.
                std::thread::spawn(move || respond(request, &heard));
            }
        });
        Ok(Bench {
            adapter,
            root,
            home,
            folder,
            url,
            asked,
            started: AtomicUsize::new(0),
        })
    }

    fn was_told(&self, word: &str) -> bool {
        self.asked.lock().unwrap().iter().any(|r| r.contains(word))
    }

    fn start(&self, resume: Option<&str>) -> Result<Running, String> {
        self.start_with(resume, &[])
    }

    fn start_with(&self, resume: Option<&str>, tools: &[Tool]) -> Result<Running, String> {
        self.start_as(resume, tools, |_| {})
    }

    /// Start an agent with what `change` makes of the usual [`Want`].
    fn start_as(
        &self,
        resume: Option<&str>,
        tools: &[Tool],
        change: impl FnOnce(&mut Want),
    ) -> Result<Running, String> {
        // Claude Code refuses a session id it has used, and its id is made from the agent's.
        let n = self.started.fetch_add(1, Ordering::Relaxed);
        let id = format!("check-{n}");
        let mut want = Want {
            id: &id,
            name: "check",
            folder: &self.folder,
            model: None,
            effort: None,
            resume,
            access: yoke_lib::adapters::Access::Ask,
            tools,
            bare: false,
            system: None,
            partial: false,
            unsaved: false,
            login: None,
        };
        change(&mut want);
        let launch = self.adapter.launch(&self.home, &want)?;
        let session = Session::new(self.adapter.protocol(&want));
        let mut child = Command::new(launch.program)
            .args(launch.args)
            .current_dir(&self.folder)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("HOME", &self.home)
            .env("ANTHROPIC_BASE_URL", &self.url)
            .env("ANTHROPIC_API_KEY", "stand-in")
            .env("DISABLE_AUTOUPDATER", "1")
            .envs(launch.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(text)?;
        let stdin = child.stdin.take().expect("piped");
        let stdout = child.stdout.take().expect("piped");
        let live = Arc::new(Live::open(session, stdin).map_err(text)?);
        let (tx, events) = channel();
        let id = Arc::new(Mutex::new(None));
        let (pumped, session) = (live.clone(), id.clone());
        // one-shot: reads one agent's output until it exits.
        std::thread::spawn(move || {
            let _ = pumped.pump(BufReader::new(stdout), |e| {
                if let Event::Session(s) = &e {
                    *session.lock().unwrap() = Some(s.clone());
                }
                let _ = tx.send(e);
            });
        });
        Ok(Running {
            child,
            live,
            events,
            session: id,
        })
    }
}

struct Running {
    child: Child,
    live: Arc<Live<ChildStdin>>,
    events: Receiver<Event>,
    session: Arc<Mutex<Option<String>>>,
}

impl Running {
    /// Wait for the turn to end, as `want`.
    fn ends(&self, want: Outcome) -> Result<(), String> {
        self.ends_saying(want, &mut String::new())
    }

    /// The same, adding each piece of what it says on the way to `pieces`.
    fn ends_saying(&self, want: Outcome, pieces: &mut String) -> Result<(), String> {
        let until = Instant::now() + TIMEOUT;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            match self.events.recv_timeout(left) {
                Ok(Event::TurnEnded { outcome, .. }) if outcome == want => return Ok(()),
                Ok(Event::TurnEnded { outcome, text }) => {
                    return Err(format!(
                        "its turn ended as {outcome:?}, not {want:?}: {text}"
                    ))
                }
                Ok(Event::Broken(e)) => return Err(e),
                Ok(Event::Delta(piece)) => pieces.push_str(&piece),
                Ok(_) => {}
                Err(e) => return Err(format!("its turn never ended ({e})")),
            }
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        // SAFETY: the child leads its own process group and isn't reaped yet, so the id is its.
        unsafe { libc::killpg(self.child.id() as i32, libc::SIGKILL) };
        let _ = self.child.wait();
    }
}

/// What the stand-in model does with a message.
enum Act<'a> {
    Say,
    /// Read the file at this path.
    Read(&'a str),
    /// Call the tool of this name, with no arguments.
    Call(&'a str),
}

/// The stand-in model, speaking both vendors' APIs: it reads the file a message names, calls the
/// tool a message names, never answers "WAIT", and says "ready" to anything else.
fn respond(mut request: tiny_http::Request, asked: &Mutex<Vec<String>>) {
    let mut body = String::new();
    let _ = request.as_reader().read_to_string(&mut body);
    let v: Value = serde_json::from_str(&body).unwrap_or_default();
    let claude = request.url().starts_with("/v1/messages");
    let codex = request.url().starts_with("/v1/responses");
    if !(claude || codex) || v["stream"] != true {
        let _ = request.respond(tiny_http::Response::from_string("{}"));
        return;
    }
    asked.lock().unwrap().push(body);
    let items = v[if claude { "messages" } else { "input" }].as_array();
    let last = items.into_iter().flatten().rev().find(|i| {
        i["role"] == "user" || i["type"].as_str().is_some_and(|t| t.ends_with("_output"))
    });
    let last = last.cloned().unwrap_or_default();
    let whole = last.to_string();
    let done = whole.contains("tool_result") || whole.contains("_call_output");
    // Claude Code joins an interrupted message and the one after it: only the newest part counts.
    let newest = last["content"].as_array().and_then(|c| c.last());
    let last = newest.unwrap_or(&last["content"]).to_string();
    if last.contains("WAIT") && !done {
        loop {
            std::thread::park();
        }
    }
    let file = last
        .split_once("READ<")
        .and_then(|(_, r)| r.split_once('>'));
    let file = file.filter(|_| !done).map(|(path, _)| path);
    let tool = last
        .split_once("TOOL<")
        .and_then(|(_, r)| r.split_once('>'));
    let tool = tool.filter(|_| !done).map(|(name, _)| name);
    let act = match (file, tool) {
        (Some(path), _) => Act::Read(path),
        (None, Some(name)) => Act::Call(name),
        (None, None) => Act::Say,
    };
    let events = if claude {
        messages_api(act)
    } else {
        responses_api(act)
    };
    let sse: String = events
        .iter()
        .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or("")))
        .collect();
    let header = "content-type: text/event-stream".parse::<tiny_http::Header>();
    let _ = request
        .respond(tiny_http::Response::from_string(sse).with_header(header.expect("a header")));
}

/// An id of its own for each call of a tool: a runtime drops an answer to one it has seen.
fn call_id() -> String {
    static CALLS: AtomicUsize = AtomicUsize::new(0);
    format!("toolu_call_{}", CALLS.fetch_add(1, Ordering::Relaxed))
}

fn messages_api(act: Act) -> Vec<Value> {
    let (block, delta, why) = match act {
        Act::Read(path) => (
            json!({"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {}}),
            json!({"type": "input_json_delta", "partial_json": json!({"file_path": path}).to_string()}),
            "tool_use",
        ),
        Act::Call(name) => (
            json!({"type": "tool_use", "id": call_id(), "name": name, "input": {}}),
            json!({"type": "input_json_delta", "partial_json": "{}"}),
            "tool_use",
        ),
        Act::Say => (
            json!({"type": "text", "text": ""}),
            json!({"type": "text_delta", "text": "ready"}),
            "end_turn",
        ),
    };
    let usage = json!({"input_tokens": 1, "output_tokens": 1});
    vec![
        json!({"type": "message_start", "message": {"id": "msg_1", "type": "message",
            "role": "assistant", "model": "stand-in", "content": [], "stop_reason": null,
            "stop_sequence": null, "usage": usage}}),
        json!({"type": "content_block_start", "index": 0, "content_block": block}),
        json!({"type": "content_block_delta", "index": 0, "delta": delta}),
        json!({"type": "content_block_stop", "index": 0}),
        json!({"type": "message_delta", "usage": usage,
            "delta": {"stop_reason": why, "stop_sequence": null}}),
        json!({"type": "message_stop"}),
    ]
}

fn responses_api(act: Act) -> Vec<Value> {
    let item = match act {
        Act::Read(path) => {
            json!({"type": "function_call", "call_id": "call_1", "name": "exec_command",
            "arguments": json!({"cmd": format!("cat '{path}'")}).to_string()})
        }
        Act::Call(name) => {
            json!({"type": "function_call", "call_id": call_id(), "name": name, "arguments": "{}"})
        }
        Act::Say => json!({"type": "message", "id": "m1", "role": "assistant",
            "content": [{"type": "output_text", "text": "ready", "annotations": []}]}),
    };
    vec![
        json!({"type": "response.created", "response": {"id": "r1"}}),
        json!({"type": "response.output_item.done", "output_index": 0, "item": item}),
        json!({"type": "response.completed", "response": {"id": "r1", "output": [item],
            "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}}}),
    ]
}
