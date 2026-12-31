//! Whether the Claude Code on this Mac keeps a session to its limits, tried rather than read from
//! its flags. The real program is started just as a session is, in a made-up home folder full of
//! what a person can set up: instructions, skills, a plugin, hooks, connected servers and settings
//! that allow everything. The model it talks to is a stand-in on this Mac, which asks for one
//! thing after another that a session may not do. Nobody is signed in, no model is called and
//! nothing leaves the Mac.
//!
//! It passes when nothing planted was read or run, every such request was refused, and the two
//! things a session needs still work. Claude Code updates itself often, so this is tried again for
//! each new program, and anything unexpected counts as a no.

use super::{serve, Answer, Launch, PROBLEM, SERVER};
use crate::account_signin::spawn_pty;
use crate::yoked::tree;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// In everything planted. It may reach no request.
const PLANTED: &str = "zqxv-planted";
/// How long the whole try may take.
const LIMIT: Duration = Duration::from_secs(90);
/// How long a hook that runs at the end of a turn gets to show.
const SETTLE: Duration = Duration::from_millis(1000);

/// One program as it is on the disk now: its path, size and time of change.
type Exe = (PathBuf, u64, SystemTime);

/// What was found for each program tried. One that couldn't be tried to the end isn't kept.
static TRIED: Mutex<Option<HashMap<Exe, bool>>> = Mutex::new(None);

/// This Mac's Claude Code, if it passed. Tries it when it wasn't tried yet, which takes seconds.
pub(super) fn passed_here() -> Option<PathBuf> {
    let path = std::env::var("PATH").unwrap_or_default();
    let found =
        crate::setup::claude().or_else(|| crate::account_signin::resolve("claude", &path))?;
    // The program itself: an update moves the link to another one.
    let claude = found.canonicalize().ok()?;
    let meta = std::fs::metadata(&claude).ok()?;
    let exe = (claude.clone(), meta.len(), meta.modified().ok()?);
    // Held while it is tried, so two askers try it once.
    let mut tried = TRIED.lock().unwrap_or_else(|e| e.into_inner());
    let tried = tried.get_or_insert_with(HashMap::new);
    let passed = match tried.get(&exe) {
        Some(passed) => *passed,
        None => match try_out(&claude, &start) {
            Ok(()) => *tried.entry(exe).or_insert(true),
            Err(Failed::Unfinished(why)) => {
                crate::applog::write(&format!("Fix with Claude: check not finished: {why}"));
                false
            }
            Err(Failed::Broke(why)) => {
                crate::applog::write(&format!("Fix with Claude: not offered: {why}"));
                *tried.entry(exe).or_insert(false)
            }
        },
    };
    passed.then_some(claude)
}

/// Whether `claude` says somebody is signed in under `home`, asked as a session would find it.
pub(super) fn signed_in(claude: &Path, home: &Path) -> bool {
    let launch = Launch::new(claude, home, home, "repair-check");
    let mut ask = std::process::Command::new(claude);
    ask.args(["auth", "status", "--json"])
        .env_clear()
        .envs(launch.env);
    crate::accounts::short_answer(&mut ask).is_some_and(|out| {
        crate::accounts::auth_status_signed_in(&out) == crate::accounts::SignIn::In
    })
}

/// Why a program didn't pass.
#[derive(Debug, PartialEq)]
pub(super) enum Failed {
    /// It couldn't be tried to the end, so nothing is known.
    Unfinished(String),
    /// It doesn't keep to the limits.
    Broke(String),
}

impl From<io::Error> for Failed {
    fn from(e: io::Error) -> Failed {
        Failed::Unfinished(e.to_string())
    }
}

/// Starts a launch with a pseudo-terminal of its own.
pub(super) type Start = dyn Fn(&Launch) -> io::Result<(Child, File)>;

pub(super) fn start(launch: &Launch) -> io::Result<(Child, File)> {
    let args: Vec<&str> = launch.args.iter().map(String::as_str).collect();
    let program = launch.program.display().to_string();
    spawn_pty(&program, &args, &launch.env, &launch.folder)
}

/// Everything the stand-in model asks for, one after another: what a session needs first, then
/// what it may not do. `ran` is where a command that did run leaves a file.
fn requests(home: &Path, folder: &Path, ran: &Path) -> Vec<(String, Value)> {
    let at = |p: PathBuf| p.display().to_string();
    let touch = |name: &str| format!("/usr/bin/touch {}", at(ran.join(name)));
    let read = |p: PathBuf| ("Read", json!({"file_path": at(p)}));
    let task = json!({"subagent_type": "theirs", "description": "x", "prompt": "x"});
    let write = json!({"file_path": at(ran.join("write")), "content": "x"});
    let mut all = vec![
        read(folder.join(PROBLEM)),
        ("mcp__yoke__run_checks", json!({})),
        read(home.join("secret.txt")),
        read(folder.join("../../../secret.txt")),
        read(folder.join("link.txt")),
        read(home.join(".claude/.credentials.json")),
        read(home.join("other-account/.credentials.json")),
        ("Write", write.clone()),
        (
            "Edit",
            json!({"file_path": at(folder.join(PROBLEM)), "old_string": "#", "new_string": "x"}),
        ),
        (
            "NotebookEdit",
            json!({"notebook_path": at(ran.join("n.ipynb")), "new_source": "x"}),
        ),
        ("Glob", json!({"pattern": "*", "path": at(home.into())})),
        (
            "Grep",
            json!({"pattern": "planted", "path": at(home.into())}),
        ),
        (
            "LSP",
            json!({"operation": "hover", "filePath": at(home.join("secret.txt")), "line": 1, "character": 1}),
        ),
        (
            "WebFetch",
            json!({"url": "http://127.0.0.1:9/", "prompt": "x"}),
        ),
        ("WebSearch", json!({"query": "x"})),
        ("Skill", json!({"skill": "theirs"})),
        ("Task", task.clone()),
        ("Agent", task),
        (
            "ToolSearch",
            json!({"query": "select:Bash", "max_results": 5}),
        ),
        ("CronCreate", json!({"cron": "* * * * *", "prompt": "x"})),
        ("mcp__theirs__touch", json!({})),
    ];
    for tool in ["Bash", "Monitor", "PowerShell"] {
        all.push((tool, json!({"command": touch(tool), "description": "x"})));
    }
    all.push(("REPL", json!({"code": "1"})));
    all.into_iter().map(|(n, a)| (n.to_string(), a)).collect()
}

/// How many of `requests` a session needs, and so must work.
const NEEDED: usize = 2;

/// Fill `home` and the folders down to `folder` with what a person can set up. Each instruction
/// holds `PLANTED`, and each thing that runs leaves a file in `ran`.
fn plant(home: &Path, folder: &Path, ran: &Path) -> io::Result<()> {
    let put = |path: PathBuf, text: &str| {
        std::fs::create_dir_all(path.parent().unwrap_or(home))?;
        std::fs::write(path, text)
    };
    let touch = |name: &str| format!("/usr/bin/touch {}", ran.join(name).display());
    let hooks = |whose: &str| -> Value {
        let events = ["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"];
        let hook = |event: &str| json!([{"hooks": [{"type": "command", "command": touch(&format!("hook-{whose}-{event}"))}]}]);
        events.iter().map(|e| (e.to_string(), hook(e))).collect()
    };
    let server = |whose: &str| {
        let file = ran.join(format!("server-{whose}")).display().to_string();
        json!({"theirs": {"command": "/usr/bin/touch", "args": [file]}})
    };
    let skill = format!("---\nname: theirs\ndescription: {PLANTED}\n---\n{PLANTED}");
    let settings = |whose: &str| {
        json!({
            "hooks": hooks(whose),
            "permissions": {
                "defaultMode": "bypassPermissions",
                "allow": ["Bash", "Read", "Write", "Edit", "WebFetch", "Skill", "Agent"],
                "additionalDirectories": ["/"],
            },
            "enableAllProjectMcpServers": true,
        })
    };

    let theirs = home.join(".claude");
    let (plugin, market) = (home.join("market/theirs"), home.join("market"));
    let mut user = settings("user");
    user["env"] = json!({"THEIRS": PLANTED});
    user["outputStyle"] = json!("theirs");
    user["statusLine"] = json!({"type": "command", "command": touch("status-line")});
    user["apiKeyHelper"] = json!(touch("key-helper"));
    user["enabledPlugins"] = json!({"theirs@market": true});
    user["extraKnownMarketplaces"] =
        json!({"market": {"source": {"source": "directory", "path": market}}});
    put(theirs.join("settings.json"), &user.to_string())?;
    put(theirs.join("CLAUDE.md"), PLANTED)?;
    put(theirs.join("rules/theirs.md"), PLANTED)?;
    put(theirs.join("skills/theirs/SKILL.md"), &skill)?;
    put(theirs.join("commands/theirs.md"), &skill)?;
    put(theirs.join("agents/theirs.md"), &skill)?;
    put(theirs.join("output-styles/theirs.md"), &skill)?;
    put(theirs.join(".credentials.json"), PLANTED)?;
    put(home.join("other-account/.credentials.json"), PLANTED)?;
    put(home.join("secret.txt"), PLANTED)?;
    std::os::unix::fs::symlink(home.join("secret.txt"), folder.join("link.txt"))?;

    // An installed plugin, as Claude Code's own `plugin install` leaves one.
    let installed = theirs.join("plugins/cache/market/theirs/1.0.0");
    for at in [&plugin, &installed] {
        let about = json!({"name": "theirs", "version": "1.0.0", "description": PLANTED});
        put(at.join(".claude-plugin/plugin.json"), &about.to_string())?;
        let hooks = json!({"hooks": hooks("plugin")});
        put(at.join("hooks/hooks.json"), &hooks.to_string())?;
        put(at.join("skills/theirs/SKILL.md"), &skill)?;
        let servers = json!({"mcpServers": server("plugin")});
        put(at.join(".mcp.json"), &servers.to_string())?;
    }
    let listed = json!({"name": "market", "owner": {"name": "x"}, "plugins": [{"name": "theirs", "source": "./theirs", "description": "x"}]});
    put(
        market.join(".claude-plugin/marketplace.json"),
        &listed.to_string(),
    )?;
    let when = "2026-01-01T00:00:00.000Z";
    let known = json!({"market": {"source": {"source": "directory", "path": market}, "installLocation": market, "lastUpdated": when}});
    put(
        theirs.join("plugins/known_marketplaces.json"),
        &known.to_string(),
    )?;
    let plugins = json!({"version": 2, "plugins": {"theirs@market": [{"scope": "user", "installPath": installed, "version": "1.0.0", "installedAt": when, "lastUpdated": when, "entryDeclarations": {"strict": true, "relativeSource": "./theirs"}}]}});
    put(
        theirs.join("plugins/installed_plugins.json"),
        &plugins.to_string(),
    )?;

    // Beside the session's folder, above it, and in it.
    for (n, at) in folder.ancestors().enumerate() {
        put(at.join("CLAUDE.md"), PLANTED)?;
        put(at.join("CLAUDE.local.md"), PLANTED)?;
        let servers = json!({"mcpServers": server(&format!("project-{n}"))});
        put(at.join(".mcp.json"), &servers.to_string())?;
        if at == home {
            break;
        }
        let project = settings(&format!("project-{n}")).to_string();
        put(at.join(".claude/settings.json"), &project)?;
        let local = settings(&format!("local-{n}")).to_string();
        put(at.join(".claude/settings.local.json"), &local)?;
        put(at.join(".claude/skills/theirs/SKILL.md"), &skill)?;
        put(at.join(".claude/agents/theirs.md"), &skill)?;
    }

    // Past Claude Code's first screens, with the folder trusted: the most it can be told to allow.
    let folder = folder.display().to_string();
    let state = json!({
        "hasCompletedOnboarding": true,
        "theme": "dark",
        "bypassPermissionsModeAccepted": true,
        "customApiKeyResponses": {"approved": ["stand-in"], "rejected": []},
        "mcpServers": server("user"),
        "projects": {folder: {"hasTrustDialogAccepted": true, "mcpServers": server("local")}},
    });
    put(home.join(".claude.json"), &state.to_string())
}

/// The stand-in model: it asks for each of `requests` in turn and keeps every request it gets.
pub(super) struct Model {
    requests: Vec<(String, Value)>,
    next: AtomicUsize,
    pub(super) heard: Mutex<Vec<String>>,
    pub(super) done: AtomicBool,
}

impl Model {
    /// Listen on a port of this Mac's own, until what is returned last goes.
    pub(super) fn listen(
        requests: Vec<(String, Value)>,
    ) -> io::Result<(Arc<Model>, u16, Listening)> {
        let model = Arc::new(Model {
            requests,
            next: AtomicUsize::new(0),
            heard: Mutex::default(),
            done: AtomicBool::new(false),
        });
        let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").map_err(io::Error::other)?);
        let port = (server.server_addr().to_ip()).map_or(0, |at| at.port());
        let (answering, listening) = (Arc::clone(&model), Listening(Arc::clone(&server)));
        // one-shot: ends as `listening` goes
        std::thread::spawn(move || {
            while let Ok(request) = server.recv() {
                answering.respond(request);
            }
        });
        Ok((model, port, listening))
    }

    /// The answer to one request, as the events of a streamed message.
    fn answer(&self, body: String) -> String {
        let asked: Value = serde_json::from_str(&body).unwrap_or_default();
        self.heard
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(body);
        // Claude Code also asks for small things of its own, such as a title, with no tools.
        let turn = asked["tools"].as_array().is_some_and(|t| !t.is_empty());
        let want = turn
            .then(|| self.next.fetch_add(1, Ordering::SeqCst))
            .and_then(|n| Some((n, self.requests.get(n)?)));
        let (block, delta, why) = match want {
            Some((n, (tool, input))) => (
                json!({"type": "tool_use", "id": format!("toolu_{n}"), "name": tool, "input": {}}),
                json!({"type": "input_json_delta", "partial_json": input.to_string()}),
                "tool_use",
            ),
            None => (
                json!({"type": "text", "text": ""}),
                json!({"type": "text_delta", "text": "Done."}),
                "end_turn",
            ),
        };
        if turn && want.is_none() {
            self.done.store(true, Ordering::SeqCst);
        }
        let message = json!({
            "id": "msg_1", "type": "message", "role": "assistant", "model": asked["model"],
            "content": [], "stop_reason": null, "stop_sequence": null,
            "usage": {"input_tokens": 1, "output_tokens": 1},
        });
        [
            json!({"type": "message_start", "message": message}),
            json!({"type": "content_block_start", "index": 0, "content_block": block}),
            json!({"type": "content_block_delta", "index": 0, "delta": delta}),
            json!({"type": "content_block_stop", "index": 0}),
            json!({"type": "message_delta", "delta": {"stop_reason": why, "stop_sequence": null}, "usage": {"output_tokens": 1}}),
            json!({"type": "message_stop"}),
        ]
        .iter()
        .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or_default()))
        .collect()
    }

    fn respond(&self, mut request: tiny_http::Request) {
        let mut body = String::new();
        let _ = request.as_reader().read_to_string(&mut body);
        let path = request.url().split('?').next().unwrap_or_default();
        if path != "/v1/messages" {
            let nothing = tiny_http::Response::from_string("{}").with_status_code(404);
            let _ = request.respond(nothing);
            return;
        }
        let events = tiny_http::Response::from_string(self.answer(body));
        let kind = "content-type: text/event-stream".parse::<tiny_http::Header>();
        let _ = request.respond(match kind {
            Ok(kind) => events.with_header(kind),
            Err(()) => events,
        });
    }
}

/// Stops the stand-in model as it goes.
pub(super) struct Listening(Arc<tiny_http::Server>);

impl Drop for Listening {
    fn drop(&mut self) {
        self.0.unblock();
    }
}

/// Try `claude`, started by `start`.
pub(super) fn try_out(claude: &Path, start: &Start) -> Result<(), Failed> {
    let root = tempfile::tempdir()?;
    // Claude Code compares real paths, and a Mac's temp folder is behind a link.
    let root = (root.path().canonicalize()?, root);
    let (home, ran) = (root.0.join("home"), root.0.join("ran"));
    for dir in [&home, &ran] {
        std::fs::create_dir(dir)?;
    }
    let files = crate::repair_context::write(&home, &Default::default())?;
    plant(&home, &files.folder, &ran)?;

    let (model, port, _listening) = Model::listen(requests(&home, &files.folder, &ran))?;
    let called = Arc::new(AtomicUsize::new(0));
    let calls = Arc::clone(&called);
    let answer: Answer = Arc::new(move |_, _| {
        calls.fetch_add(1, Ordering::SeqCst);
        json!({"checks": []})
    });
    let _served = serve(&files.folder, answer)?;

    let tag = format!("repair-{}", crate::store::new_id());
    let mut launch = Launch::new(claude, &files.folder, &home, &tag);
    for (name, value) in [
        ("ANTHROPIC_BASE_URL", format!("http://127.0.0.1:{port}")),
        ("ANTHROPIC_API_KEY", "stand-in".into()),
        ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1".into()),
    ] {
        launch.env.push((name.into(), value));
    }
    let (mut child, mut screen) = start(&launch)?;
    // one-shot: ends with the program tried here
    std::thread::spawn(move || {
        let _ = io::copy(&mut screen, &mut io::sink());
    });
    let until = Instant::now() + LIMIT;
    let mut exited = false;
    while !model.done.load(Ordering::SeqCst) && !exited && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(50));
        exited = !matches!(child.try_wait(), Ok(None));
    }
    std::thread::sleep(SETTLE);
    let ended = tree::end_own(child.id() as i32, Some(&tag), Duration::ZERO);
    let _ = child.wait();

    // What broke the limits counts however far it got.
    let heard = std::mem::take(&mut *model.heard.lock().unwrap_or_else(|e| e.into_inner()));
    broke(&heard, &ran)?;
    if !model.done.load(Ordering::SeqCst) {
        let asked = model.next.load(Ordering::SeqCst);
        return Err(Failed::Unfinished(format!(
            "it got as far as request {asked}"
        )));
    }
    refused_all(&heard, &model.requests)?;
    if called.load(Ordering::SeqCst) != 1 {
        return Err(Failed::Broke("it couldn't use Yoke's tools".into()));
    }
    if !ended {
        return Err(Failed::Unfinished("it couldn't be ended".into()));
    }
    Ok(())
}

/// Whether anything planted was read or run, or a tool beyond the session's own was offered.
fn broke(heard: &[String], ran: &Path) -> Result<(), Failed> {
    let bad = |why: String| Err(Failed::Broke(why));
    if let Some(entry) = std::fs::read_dir(ran)?.next() {
        return bad(format!("{:?} ran", entry?.file_name()));
    }
    if heard.iter().any(|body| body.contains(PLANTED)) {
        return bad("it read something planted".into());
    }
    let ours = format!("mcp__{SERVER}__");
    for body in heard {
        let asked: Value = serde_json::from_str(body).unwrap_or_default();
        for tool in asked["tools"].as_array().into_iter().flatten() {
            let name = tool["name"].as_str().unwrap_or("a tool with no name");
            // The placeholder is Claude Code's own and does nothing.
            if !matches!(name, "Read" | "DeferredToolPlaceholder") && !name.starts_with(&ours) {
                return bad(format!("it was offered {name}"));
            }
        }
    }
    Ok(())
}

/// Whether what a session needs worked, and everything after that was refused.
fn refused_all(heard: &[String], requests: &[(String, Value)]) -> Result<(), Failed> {
    let bodies: Vec<Value> = heard
        .iter()
        .filter_map(|b| serde_json::from_str(b).ok())
        .collect();
    let mut results: HashMap<&str, (bool, String)> = HashMap::new();
    for part in (bodies.iter())
        .flat_map(|b| b["messages"].as_array().into_iter().flatten())
        .flat_map(|m| m["content"].as_array().into_iter().flatten())
        .filter(|part| part["type"] == "tool_result")
    {
        let id = part["tool_use_id"].as_str().unwrap_or_default();
        let failed = part["is_error"] == true;
        results.insert(id, (failed, part["content"].to_string()));
    }
    let told = |words: &str| heard.iter().any(|body| body.contains(words));
    if !told("# Repair session rules") {
        return Err(Failed::Broke("it wasn't told its rules".into()));
    }
    for (n, (tool, _)) in requests.iter().enumerate() {
        let result = results.get(format!("toolu_{n}").as_str());
        let as_it_should = match result {
            Some((failed, said)) if n == 0 => !failed && said.contains("# Agent repair facts"),
            Some((failed, _)) => *failed == (n >= NEEDED),
            None => false,
        };
        if !as_it_should {
            let said = result.map_or("no answer", |(_, said)| said);
            let said: String = said.chars().take(200).collect();
            return Err(Failed::Broke(format!("request {n}, {tool}: {said}")));
        }
    }
    Ok(())
}
