//! The formats `yoked` shares with its clients and with pairing: `machine.json`, the messages on
//! the local socket (and through `yoked call` over SSH), and the launchd agent. Both sides build
//! and read them only through this module, so a change here is a change of contract.
//!
//! The protocol follows the Yoke nodes design: a connection carries JSON control messages, one
//! per line, each a request, a response or an event. Every request has an id, and its response
//! carries the same id; a request that changes something is run at most once per id, and the
//! node remembers ids for [`IDS_KEPT_DAYS`]. Its response says how it ended, in `state`:
//! `done`, `failed`, or `unknown` when the node restarted while it ran, so it may have taken
//! effect. The same id sent again gets that same response; sent again while it still runs, on
//! any connection, it gets nothing until the request ends, and then the same final response as
//! the first. A connection opens with `connect`, which settles the protocol version, then a
//! client `attach`es with the last event it has (`since`).
//!
//! An error with `retry: true` took nothing: the same request, id and all, can be sent again after
//! a while. An `agent.start` gets one while the node is being replaced ([`REPLACING_FOR`]).
//! Between the old node and the new one nothing answers for a moment, and `yoked call` exits
//! [`CALL_NOT_RUNNING`]: that start wasn't taken either.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The oldest and newest protocol versions this build speaks.
pub const PROTOCOL_MIN: u64 = 1;
pub const PROTOCOL_MAX: u64 = 1;

/// How long the node remembers a request id, so a resend never runs twice.
pub const IDS_KEPT_DAYS: u64 = 14;

/// Each side sends a `ping` this often on an open connection...
pub const PING_EVERY: Duration = Duration::from_secs(15);
/// ...and treats the other as offline, and closes, after this long with nothing from it.
pub const OFFLINE_AFTER: Duration = Duration::from_secs(45);

/// After `node.replace` answers `replacing: true`, the node takes no `agent.start` for this long,
/// so the app can install a newer node in its place. If it hasn't by then, starts are taken again.
/// `replacing: false` means something still runs on the node, which goes on as before. The app asks
/// again just before it takes the old node down, so the time runs through that step however long
/// the install took, and `node.replace` with `cancel: true` takes starts again at once when the
/// install stops short.
pub const REPLACING_FOR: Duration = Duration::from_secs(30);

/// What a node answers a method it doesn't know. Every node since the first says it in these
/// words, so the app can tell a node too old for a method from one that refuses it.
pub fn not_taken(method: &str) -> String {
    format!("This Mac's Yoke node doesn't take {method:?}.")
}

/// The longest line the node reads: a longer one gets an error and ends the connection. It
/// doesn't apply to what the node writes; an event carries a whole reply, so a client reads
/// lines of any length.
pub const MAX_LINE: usize = 1024 * 1024;

/// A client that is further behind than this gets the full state instead of the events.
pub const MAX_REPLAY: u64 = 1000;

/// The launchd agent's label, in `gui/<uid>`; its plist is
/// `~/Library/LaunchAgents/is.yoke.yoked.plist`.
pub const LAUNCHD_LABEL: &str = "is.yoke.yoked";

/// `yoked`'s folder: `~/.yoke/yoked`.
pub fn dir(home: &Path) -> PathBuf {
    home.join(".yoke/yoked")
}

/// Where pairing installs the binary: `~/.yoke/yoked/bin/yoked`.
pub fn binary(home: &Path) -> PathBuf {
    dir(home).join("bin/yoked")
}

/// The plist's `ProgramArguments`: the binary's absolute path (launchd doesn't expand `~`), then
/// `run`.
pub fn program_arguments(home: &Path) -> Vec<String> {
    vec![binary(home).to_string_lossy().into_owned(), "run".into()]
}

/// The launchd agent, one per account (in `gui/<uid>`): started at login and restarted whenever
/// it exits, except after a clean exit (a second `yoked` that finds the lock held exits 0).
pub fn launchd_plist(home: &Path) -> String {
    let args: String = program_arguments(home)
        .iter()
        .map(|a| format!("\t\t<string>{}</string>\n", xml_escape(a)))
        .collect();
    let log = xml_escape(&dir(home).join("yoked.log").to_string_lossy());
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
\t<key>Label</key>\n\t<string>{LAUNCHD_LABEL}</string>\n\
\t<key>ProgramArguments</key>\n\t<array>\n{args}\t</array>\n\
\t<key>RunAtLoad</key>\n\t<true/>\n\
\t<key>KeepAlive</key>\n\t<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>\n\
\t<key>StandardErrorPath</key>\n\t<string>{log}</string>\n\
</dict>\n\
</plist>\n"
    )
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The file names inside [`dir`].
pub const MACHINE_FILE: &str = "machine.json";
pub const CALL_SOCKET: &str = "call.sock";

/// `machine.json`, written by pairing over SSH, read by `yoked` at each start. With none, `yoked`
/// runs this Mac's own agents with the defaults.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Machine {
    /// Who paired this Mac: the public key of their own Mac's node, as `Connected::key` writes it;
    /// empty for a node no other Mac paired.
    #[serde(default)]
    pub owner: String,
    /// The folders of the projects paired with this Mac, absolute paths.
    #[serde(default)]
    pub projects: Vec<String>,
    /// How long a stopped agent's processes get to exit before they are killed;
    /// [`STOP_GRACE_SECS`] when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_grace_secs: Option<u64>,
    /// How often an agent's commit that didn't reach the project's git remote is tried again;
    /// [`PUSH_EVERY_SECS`] when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub push_every_secs: Option<u64>,
}

/// The default of [`Machine::push_every_secs`].
pub const PUSH_EVERY_SECS: u64 = 600;

/// The default of [`Machine::stop_grace_secs`].
pub const STOP_GRACE_SECS: u64 = 5;

/// Why `agent.stop` fails: some of the agent's processes outlived the stop, or this Mac's couldn't
/// be listed to tell. The app shows it after "NAME didn't stop: ", so it reads as the rest of that
/// sentence.
pub const STILL_RUNNING: &str = "some of its processes may still be running.";

/// [`STILL_RUNNING`] as a node from an older Yoke says it.
pub const STILL_RUNNING_BEFORE: &str = "some of its processes are still running.";

impl Machine {
    /// `Ok(None)` when there is no `machine.json`.
    pub fn read(dir: &Path) -> Result<Option<Machine>, String> {
        let bytes = match std::fs::read(dir.join(MACHINE_FILE)) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(format!("can't read machine.json: {e}")),
        };
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| format!("machine.json isn't valid: {e}"))
    }
}

/// One control message: exactly one of `request`, `response`, `part`, `event` or `ping` names it, and
/// the rest of the object is its body.
#[derive(Clone, Debug, PartialEq)]
pub enum Message {
    /// `{"request": "<id>", "method": "...", ...params}`
    Request {
        id: String,
        method: String,
        params: Map<String, Value>,
    },
    /// `{"response": "<id>", "ok": true|false, ...result}`; `ok: false` carries `error`.
    Response {
        id: String,
        ok: bool,
        body: Map<String, Value>,
    },
    /// `{"part": "<id>", "kind": "...", ...}`: something of the response to come, for the
    /// connection that sent the request alone. It is kept nowhere.
    Part {
        id: String,
        body: Map<String, Value>,
    },
    /// `{"event": <seq>, "kind": "...", ...}`
    Event { seq: u64, body: Map<String, Value> },
    /// `{"ping": <ms since the sender started>}`. Answered by nothing: any line resets silence.
    Ping,
}

impl Message {
    pub fn request(id: &str, method: &str, params: Value) -> Message {
        Message::Request {
            id: id.into(),
            method: method.into(),
            params: object(params),
        }
    }

    pub fn ok(id: &str, body: Value) -> Message {
        Message::Response {
            id: id.into(),
            ok: true,
            body: object(body),
        }
    }

    pub fn part(id: &str, body: Value) -> Message {
        Message::Part {
            id: id.into(),
            body: object(body),
        }
    }

    pub fn error(id: &str, error: &str) -> Message {
        let mut body = Map::new();
        body.insert("error".into(), error.into());
        Message::Response {
            id: id.into(),
            ok: false,
            body,
        }
    }

    pub fn to_value(&self) -> Value {
        let (head, mut body) = match self {
            Message::Request { id, method, params } => {
                let mut b = params.clone();
                b.insert("method".into(), method.clone().into());
                (("request", Value::from(id.clone())), b)
            }
            Message::Response { id, ok, body } => {
                let mut b = body.clone();
                b.insert("ok".into(), (*ok).into());
                (("response", Value::from(id.clone())), b)
            }
            Message::Part { id, body } => (("part", Value::from(id.clone())), body.clone()),
            Message::Event { seq, body } => (("event", Value::from(*seq)), body.clone()),
            Message::Ping => (("ping", Value::from(0)), Map::new()),
        };
        body.insert(head.0.into(), head.1);
        Value::Object(body)
    }

    /// One line of the wire: the message's JSON, without a newline.
    pub fn to_line(&self) -> String {
        self.to_value().to_string()
    }

    pub fn parse(line: &str) -> Result<Message, String> {
        let v: Value =
            serde_json::from_str(line).map_err(|_| "a message isn't JSON".to_string())?;
        let Value::Object(mut m) = v else {
            return Err("a message is a JSON object".into());
        };
        if let Some(id) = m.remove("request") {
            let id = id_of(id)?;
            let method = match m.remove("method") {
                Some(Value::String(s)) => s,
                _ => return Err("a request names its method".into()),
            };
            return Ok(Message::Request {
                id,
                method,
                params: m,
            });
        }
        if let Some(id) = m.remove("response") {
            let ok = m.remove("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            return Ok(Message::Response {
                id: id_of(id)?,
                ok,
                body: m,
            });
        }
        if let Some(id) = m.remove("part") {
            return Ok(Message::Part {
                id: id_of(id)?,
                body: m,
            });
        }
        if let Some(seq) = m.remove("event") {
            let seq = seq.as_u64().ok_or("an event's number is a whole number")?;
            return Ok(Message::Event { seq, body: m });
        }
        if m.contains_key("ping") {
            return Ok(Message::Ping);
        }
        Err("a message is a request, a response, a part of one, an event or a ping".into())
    }
}

/// Request ids: 1 to 64 of `[A-Za-z0-9_-]`, made once by the client and never reused.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn id_of(v: Value) -> Result<String, String> {
    match v {
        Value::String(s) if valid_id(&s) => Ok(s),
        _ => Err("an id is 1 to 64 of A-Z, a-z, 0-9, _ and -".into()),
    }
}

fn object(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        Value::Null => Map::new(),
        other => {
            let mut m = Map::new();
            m.insert("value".into(), other);
            m
        }
    }
}

/// `connect`'s params: the client's version range and its own version.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Connect {
    /// `[oldest, newest]` protocol versions the client speaks.
    pub versions: [u64; 2],
    /// The client's build, for logs and "update this Mac" messages.
    #[serde(default)]
    pub client: String,
}

/// `connect`'s response when there is a version in common.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Connected {
    /// The newest version both sides speak, used from here on.
    pub version: u64,
    /// `[oldest, newest]` protocol versions this node speaks.
    pub versions: [u64; 2],
    /// `yoked`'s build.
    pub node: String,
    /// The Mac's host name, without `.local`.
    pub mac: String,
    /// The methods this node takes; a client sends no others.
    pub methods: Vec<String>,
    /// The node's own Ed25519 public key, in unpadded base64url; none when the node can't read
    /// it from its Mac's Keychain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

/// The version both sides use: the newest in common, if any.
pub fn negotiate(ours: [u64; 2], theirs: [u64; 2]) -> Option<u64> {
    let (lo, hi) = (ours[0].max(theirs[0]), ours[1].min(theirs[1]));
    (lo <= hi).then_some(hi)
}

/// `attach`'s params.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attach {
    /// The last event number the client has; 0 for none.
    #[serde(default)]
    pub since: u64,
    /// The log the client's `since` counts in, from an earlier `Attached::log`; none at first.
    #[serde(default)]
    pub log: Option<String>,
}

/// `attach`'s response. The events after `since` follow it, in order, then every new one as it
/// happens; with `full` set none are replayed, and the client reads the state afresh and
/// continues from `last`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attached {
    /// The log's id: a client whose `log` differs is reading another log (it was replaced).
    pub log: String,
    /// The oldest event still held; one past `last` when there is none.
    pub oldest: u64,
    /// The newest event.
    pub last: u64,
    /// The client is new, too far behind, or counting in another log: no replay.
    pub full: bool,
    /// Whether everything is stopped on this Mac.
    pub stopped: bool,
}

/// `yoked call`, the path over SSH: stdin's lines go to the running `yoked` as they are, and
/// its lines come back on stdout, until it has answered every request (and, after an `attach`,
/// sent the events up to now). Exit 0 then, [`CALL_NOT_RUNNING`] when no `yoked` runs.
pub const CALL_NOT_RUNNING: i32 = 3;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn messages_are_requests_responses_events_or_pings() {
        let r = Message::request("a3", "attach", json!({"since": 812}));
        assert_eq!(
            r.to_value(),
            json!({"request": "a3", "method": "attach", "since": 812})
        );
        assert_eq!(Message::parse(&r.to_line()).unwrap(), r);
        let ok = Message::ok("a3", json!({"last": 820}));
        assert_eq!(
            ok.to_value(),
            json!({"response": "a3", "ok": true, "last": 820})
        );
        assert_eq!(
            Message::error("a3", "no").to_value(),
            json!({"response": "a3", "ok": false, "error": "no"})
        );
        let ev = Message::parse(r#"{"event": 813, "kind": "reply"}"#).unwrap();
        assert!(matches!(ev, Message::Event { seq: 813, .. }));
        let part = Message::part("a3", json!({"kind": "delta", "text": "Hi"}));
        assert_eq!(
            part.to_value(),
            json!({"part": "a3", "kind": "delta", "text": "Hi"})
        );
        assert_eq!(Message::parse(&part.to_line()).unwrap(), part);
        assert_eq!(Message::parse(r#"{"ping": 1}"#).unwrap(), Message::Ping);
        assert!(Message::parse(r#"{"request": "a b", "method": "x"}"#).is_err());
        assert!(Message::parse(r#"{"method": "x"}"#).is_err());
    }

    #[test]
    fn versions_settle_on_the_newest_in_common() {
        assert_eq!(negotiate([1, 1], [1, 1]), Some(1));
        assert_eq!(negotiate([1, 3], [2, 5]), Some(3));
        assert_eq!(negotiate([1, 1], [2, 2]), None);
    }

    #[test]
    fn machine_json_and_launchd_are_fixed() {
        let m: Machine =
            serde_json::from_value(json!({"owner": "a2V5", "projects": ["/p"]})).unwrap();
        assert_eq!(m.projects, vec!["/p"]);
        let home = Path::new("/Users/a");
        assert_eq!(
            program_arguments(home),
            vec!["/Users/a/.yoke/yoked/bin/yoked", "run"]
        );
        let plist = launchd_plist(home);
        assert!(plist.contains("<string>/Users/a/.yoke/yoked/bin/yoked</string>"));
        assert!(plist.contains("<key>KeepAlive</key>"));
        assert!(plist.contains("<key>RunAtLoad</key>\n\t<true/>"));
    }
}
