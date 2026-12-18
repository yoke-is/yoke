//! The formats `yoked` shares with the app: pairing writes `machine.json` and the handoff file
//! and installs the launchd agent; the app's link and `yoked call` exchange `hello` and
//! `welcome`. Both sides build and read them only through this module, so a change here is a
//! change of contract.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// The protocol's major version. An app and a `yoked` with different ones don't link (§4).
pub const PROTOCOL: u64 = 1;

/// The launchd agent's label, in `gui/<uid>`; its plist is
/// `~/Library/LaunchAgents/is.yoke.yoked.plist`.
pub const LAUNCHD_LABEL: &str = "is.yoke.yoked";

/// `yoked`'s folder on the remote Mac: `~/.yoke/yoked`.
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

/// The file names inside [`dir`].
pub const MACHINE_FILE: &str = "machine.json";
pub const HANDOFF_FILE: &str = "handoff";
/// Beside a handoff file the Keychain refused: one line, the reason, for pairing to show.
pub const HANDOFF_ERR_FILE: &str = "handoff.err";
pub const CALL_SOCKET: &str = "call.sock";

/// `machine.json`, written by pairing, read by `yoked` at each start.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Machine {
    /// The machine room's id on the relay.
    pub room: String,
    /// The relay's base address, `https://yoke.is`.
    pub relay: String,
    /// The paired owner's Clerk user id.
    pub owner: String,
    /// The folders of the projects paired with this Mac, absolute paths.
    #[serde(default)]
    pub projects: Vec<String>,
}

impl Machine {
    pub fn read(dir: &Path) -> Result<Machine, String> {
        let bytes = std::fs::read(dir.join(MACHINE_FILE))
            .map_err(|e| format!("can't read machine.json: {e}"))?;
        serde_json::from_slice(&bytes).map_err(|e| format!("machine.json isn't valid: {e}"))
    }

    /// The machine room's WebSocket address.
    pub fn socket_url(&self) -> String {
        let base = self
            .relay
            .trim_end_matches('/')
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1);
        format!("{base}/api/rooms/{}/ws", self.room)
    }
}

/// The handoff file, JSON, created mode 0600 under `umask 077` with its contents on stdin.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Handoff {
    /// The machine room's 32-byte key, base64url without padding (`RoomKey::encode`).
    pub key: String,
    /// The machine token, as the relay returned it.
    pub token: String,
}

/// `hello`, app → yoked: the first frame on each connection, and on each `yoked call` that
/// wants the events since its cursor.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    /// The app's version.
    #[serde(default)]
    pub app: String,
    /// The last event `seq` the app has stored; 0 for none.
    #[serde(default)]
    pub cursor: u64,
    /// Whether everything is stopped on the app's side.
    #[serde(default)]
    pub stopped: bool,
}

/// `welcome`, yoked → app, answering a `hello`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Welcome {
    /// `yoked`'s version (the app's Cargo version it was built from).
    pub version: String,
    /// [`PROTOCOL`] on the yoked side.
    pub protocol: u64,
    /// The request kinds this `yoked` takes; the app sends no others.
    pub kinds: Vec<String>,
    /// `kitchen --version`, when it answered.
    pub kitchen: Option<String>,
    /// The Mac's host name, without `.local`.
    pub mac: String,
    /// Seconds since `yoked` started.
    pub uptime: u64,
    /// The oldest `seq` still in the log; one past `last` when it is empty.
    pub oldest: u64,
    /// The newest `seq` in the log.
    pub last: u64,
    /// Whether `yoked` is stopped (§9).
    pub stopped: bool,
    /// The events after the hello's cursor are gone: the app reads everything afresh, and
    /// nothing is replayed; it continues from `last`.
    pub full_read: bool,
}

/// A frame of type `t` from one of these structs.
pub fn frame<T: Serialize>(t: &str, body: &T) -> Value {
    let mut v = serde_json::to_value(body).expect("serializable");
    v["t"] = Value::String(t.into());
    v
}

/// One of these structs from a frame of type `t`.
pub fn parse<T: serde::de::DeserializeOwned>(t: &str, f: &Value) -> Option<T> {
    (f["t"] == t).then(|| serde_json::from_value(f.clone()).ok())?
}

/// `yoked call`'s framing. Input on stdin: one sealed frame, the body `seal.rs` makes
/// (`<id>.v2.<base64url(nonce ‖ ciphertext)>`, or `.v3.<epoch>.` after a key change), sealed by
/// the app as `Sender::Host` under kind [`super::frames::KIND`] and the machine room's id.
/// Output on stdout: one such body per line, sealed by `yoked` as `Sender::Remote`; a large frame
/// is several lines of `part`s. Exit 0 when answered, [`CALL_NOT_RUNNING`] when no `yoked`
/// runs, [`CALL_REFUSED`] when the frame wasn't sealed by the owner's app.
pub const CALL_NOT_RUNNING: i32 = 3;
pub const CALL_REFUSED: i32 = 4;

/// The relay's close code when the machine token is revoked (Unpair).
pub const CLOSE_REVOKED: u16 = 4003;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_shared_formats_are_fixed() {
        let m: Machine = serde_json::from_value(json!({
            "room": "r1", "relay": "https://yoke.is", "owner": "user_1", "projects": ["/p"],
        }))
        .unwrap();
        assert_eq!(m.socket_url(), "wss://yoke.is/api/rooms/r1/ws");
        let key = crate::seal::RoomKey::random().encode();
        assert_eq!(key.len(), 43, "32 bytes in base64url without padding");
        assert!(!key.contains(['=', '+', '/']));
        let h = Hello {
            app: "0.1.27".into(),
            cursor: 5,
            stopped: false,
        };
        let f = frame("hello", &h);
        assert_eq!(
            f,
            json!({"t": "hello", "app": "0.1.27", "cursor": 5, "stopped": false})
        );
        assert_eq!(parse::<Hello>("hello", &f), Some(h));
        assert_eq!(parse::<Hello>("welcome", &f), None);
        assert_eq!(
            program_arguments(Path::new("/Users/a")),
            vec!["/Users/a/.yoke/yoked/bin/yoked", "run"]
        );
    }
}
