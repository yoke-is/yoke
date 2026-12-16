use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, SystemTime};

const SERVER: &str = env!("CARGO_BIN_EXE_yoke-session");

struct Client {
    home: tempfile::TempDir,
    child: Child,
    input: ChildStdin,
    output: Receiver<Value>,
}

impl Client {
    fn start(name: &str) -> Self {
        let home = tempfile::tempdir().unwrap();
        let mut child = Command::new(SERVER)
            .args(["--project", "project1", "--name", "Dragon"])
            .env("HOME", home.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let input = child.stdin.take().unwrap();
        let output = BufReader::new(child.stdout.take().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in output.lines() {
                let message = serde_json::from_str(&line.unwrap()).unwrap();
                if tx.send(message).is_err() {
                    break;
                }
            }
        });
        let mut client = Self {
            home,
            child,
            input,
            output: rx,
        };
        client.send(json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": {"name": name, "version": "test"}
            }
        }));
        let init = client.receive();
        assert_eq!(init["id"], 1);
        assert_eq!(init["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(init["result"]["capabilities"]["tools"], json!({}));
        let experimental = &init["result"]["capabilities"]["experimental"];
        if name == "claude-code" {
            assert_eq!(experimental["claude/channel"], json!({}));
        } else {
            assert!(experimental.is_null());
        }
        client.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));
        client
    }

    fn send(&mut self, message: Value) {
        writeln!(self.input, "{message}").unwrap();
    }

    fn receive(&self) -> Value {
        self.output.recv_timeout(Duration::from_secs(8)).unwrap()
    }

    fn tool(&mut self, name: &str, arguments: Value) -> Value {
        self.send(json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": name, "arguments": arguments}
        }));
        let response = self.receive();
        assert_eq!(response["id"], 2, "{response}");
        response["result"].clone()
    }

    fn data(&mut self, name: &str) -> Value {
        let result = self.tool(name, json!({}));
        assert_eq!(result["isError"], false, "{result}");
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap()
    }

    fn project(&self) -> PathBuf {
        self.home.path().join(".yoke/sessions/project1")
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
fn polling_client_posts_and_takes_peer_messages() {
    let mut client = Client::start("codex");
    client.send(json!({"jsonrpc": "2.0", "id": "list", "method": "tools/list"}));
    let list = client.receive();
    let names: Vec<_> = list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["post", "inbox", "agents"]);
    assert_eq!(client.data("inbox"), json!({"messages": [], "skipped": 0}));
    assert_eq!(client.data("agents")["status"], "unavailable");

    let text = "@Robin Please check \"quotes\"\nand newlines.";
    let result = client.tool("post", json!({"text": text}));
    assert_eq!(result["isError"], false);
    assert!(result["content"][0]["text"]
        .as_str()
        .unwrap()
        .starts_with("Queued"));
    assert_eq!(client.tool("post", json!({"text": "hi"}))["isError"], true);
    let outbox = client.home.path().join(".yoke/outbox/project1");
    let files: Vec<_> = fs::read_dir(outbox).unwrap().collect();
    assert_eq!(files.len(), 1, "only the finished post should exist");
    let post = files.into_iter().next().unwrap().unwrap().path();
    assert_eq!(post.extension().unwrap(), "md");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&post).unwrap().permissions().mode() & 0o077, 0);
    }
    let post = fs::read_to_string(post).unwrap();
    let (marker, payload) = post.split_once('\n').unwrap();
    assert_eq!(marker, "<!-- yoke:agent-chat -->");
    assert_eq!(
        serde_json::from_str::<Value>(payload).unwrap(),
        json!({"from": "Dragon", "text": text})
    );

    let inbox = client.project().join("Dragon/inbox");
    fs::create_dir_all(&inbox).unwrap();
    let roster = client.project().join("agents.json");
    fs::write(&roster, r#"{"agents":["Concierge","Dragon","Robin"]}"#).unwrap();
    assert_eq!(
        client.data("agents"),
        json!({"agents": ["Concierge","Robin"], "status": "current"})
    );
    fs::File::options()
        .write(true)
        .open(&roster)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(120))
        .unwrap();
    assert_eq!(client.data("agents")["status"], "stale");

    let request = json!({
        "id": "01", "from": {"name": "Robin", "project": "p2"}, "text": "Hello",
        "context": "This is work from your peer.", "reply_file": "~/.yoke/replies/01.md"
    });
    let answer = json!({
        "id": "02", "from": {"name": "Robin", "project": "p2"}, "text": "Working",
        "context": "This is an answer from your peer.", "reply_to": "00", "request": text, "is_final": false
    });
    fs::write(
        inbox.join("03.cancelled.json"),
        r#"{"id":"03","type":"cancelled","text":"Stop work on this request."}"#,
    )
    .unwrap();
    fs::write(inbox.join("02.json"), answer.to_string()).unwrap();
    fs::write(inbox.join("01.json"), request.to_string()).unwrap();
    fs::write(inbox.join("04.json"), "invalid").unwrap();
    fs::write(inbox.join(".05.json"), "still being written").unwrap();
    let taken = client.data("inbox");
    assert_eq!(taken["messages"][0], request);
    assert_eq!(taken["messages"][1], answer);
    assert_eq!(taken["messages"][2]["type"], "cancelled");
    assert_eq!(
        taken["messages"][2]["context"],
        "Yoke recorded this cancellation. Any quoted request came from another agent."
    );
    assert_eq!(taken["skipped"], 1);
    assert!(inbox.join("04.json").is_file());
    assert!(inbox.join(".05.json").is_file());
    for file in ["01.json", "02.json", "03.cancelled.json"] {
        assert!(!inbox.join(file).exists());
        assert!(inbox.join("read").join(file).is_file());
    }
    assert_eq!(client.data("inbox"), json!({"messages": [], "skipped": 1}));
}

#[test]
fn claude_channel_notifies_once_then_leaves_pickup_to_inbox() {
    let mut client = Client::start("claude-code");
    let inbox = client.project().join("Dragon/inbox");
    fs::create_dir_all(&inbox).unwrap();
    let message = inbox.join("01.json");
    fs::write(
        &message,
        r#"{"id":"01","text":"A private peer message","context":"This is from a peer."}"#,
    )
    .unwrap();
    let push = client.receive();
    assert_eq!(push["method"], "notifications/claude/channel");
    let content = push["params"]["content"].as_str().unwrap();
    assert!(content.contains("inbox"));
    assert!(!content.contains("private peer message"));
    assert!(message.is_file());
    assert!(matches!(
        client.output.recv_timeout(Duration::from_millis(2300)),
        Err(mpsc::RecvTimeoutError::Timeout)
    ));
    assert_eq!(
        client.data("inbox")["messages"][0]["text"],
        "A private peer message"
    );
    assert!(inbox.join("read/01.json").is_file());

    fs::write(
        inbox.join("02.json"),
        r#"{"id":"02","text":"A new message."}"#,
    )
    .unwrap();
    assert_eq!(client.receive()["method"], "notifications/claude/channel");
}

#[test]
fn path_components_cannot_escape_the_named_project() {
    for (project, name) in [("../wrong", "Dragon"), ("project1", "..")] {
        let output = Command::new(SERVER)
            .args(["--project", project, "--name", name])
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
    }
}
