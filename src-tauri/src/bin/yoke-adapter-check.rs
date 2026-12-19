//! Runs every agent adapter against its runtime on this PATH, to find out when a new version of
//! one stops working. The model is a stand-in on this Mac and each CLI
//! gets a throwaway home, so it needs no sign-in, spends nothing and reads nobody's settings.
//! Prints a line per check and exits 1 if any failed. Run: yoke-adapter-check

use serde_json::{json, Value};
use std::io::BufReader;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, ExitCode, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use yoke_lib::adapters::{Adapter, Event, Live, Outcome, Session, Want, ADAPTERS};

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
    let checks: [(&str, Check); 4] = [
        ("answers messages", answers),
        ("ends a turn when interrupted, then goes on", interrupts),
        ("goes on with a saved conversation", resumes),
        ("sees only its own folder", keeps_to_its_folder),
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
    started: std::sync::atomic::AtomicUsize,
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
            started: Default::default(),
        })
    }

    fn was_told(&self, word: &str) -> bool {
        self.asked.lock().unwrap().iter().any(|r| r.contains(word))
    }

    fn start(&self, resume: Option<&str>) -> Result<Running, String> {
        // Claude Code refuses a session id it has used, and its id is made from the agent's.
        let n = self
            .started
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let id = format!("check-{n}");
        let want = Want {
            id: &id,
            name: "check",
            folder: &self.folder,
            model: None,
            effort: None,
            resume,
            access: yoke_lib::adapters::Access::Ask,
        };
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

/// The stand-in model, speaking both vendors' APIs: it reads the file a message names, never
/// answers "WAIT", and says "ready" to anything else.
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
    let events = if claude {
        messages_api(file)
    } else {
        responses_api(file)
    };
    let sse: String = events
        .iter()
        .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or("")))
        .collect();
    let header = "content-type: text/event-stream".parse::<tiny_http::Header>();
    let _ = request
        .respond(tiny_http::Response::from_string(sse).with_header(header.expect("a header")));
}

fn messages_api(file: Option<&str>) -> Vec<Value> {
    let (block, delta, why) = match file {
        Some(path) => (
            json!({"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {}}),
            json!({"type": "input_json_delta", "partial_json": json!({"file_path": path}).to_string()}),
            "tool_use",
        ),
        None => (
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

fn responses_api(file: Option<&str>) -> Vec<Value> {
    let item = match file {
        Some(path) => json!({"type": "function_call", "call_id": "call_1", "name": "exec_command",
            "arguments": json!({"cmd": format!("cat '{path}'")}).to_string()}),
        None => json!({"type": "message", "id": "m1", "role": "assistant",
            "content": [{"type": "output_text", "text": "ready", "annotations": []}]}),
    };
    vec![
        json!({"type": "response.created", "response": {"id": "r1"}}),
        json!({"type": "response.output_item.done", "output_index": 0, "item": item}),
        json!({"type": "response.completed", "response": {"id": "r1", "output": [item],
            "usage": {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2}}}),
    ]
}
