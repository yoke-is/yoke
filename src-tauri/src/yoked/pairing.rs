//! Pairing this Mac's node with its person on the project server. The Mac app, signed in, gets a
//! one-use challenge from the server and asks the node to sign it (`node.pair`); the node asks the
//! person to confirm with Touch ID or their password first, every time, and signs only the
//! server's pairing message, which names the person, the challenge, this Mac and the key. The app
//! sends that to the server with the person's sign-in, then tells the node which server and node
//! id it is (`node.paired`), saved in `server.json`. The private key never leaves the node.

use super::confirm::Confirm;
use super::key::NodeKey;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub const SERVER_FILE: &str = "server.json";

/// What the node signs to pair: relay/src/nodes.ts `pairing`.
pub fn pairing(user: &str, nonce: &str, machine: &str, key: &str) -> String {
    format!("yoke-node-pair/1\n{user}\n{nonce}\n{machine}\n{key}")
}

/// What the node signs to open its control connection: relay/src/nodes.ts `connecting`.
pub fn connecting(user: &str, node: &str, nonce: &str) -> String {
    format!("yoke-node-connect/1\n{user}\n{node}\n{nonce}")
}

/// What the node signs to open its data connection: relay/src/nodeData.ts `dataConnecting`.
pub fn data_connecting(user: &str, node: &str, nonce: &str) -> String {
    format!("yoke-node-data/1\n{user}\n{node}\n{nonce}")
}

/// The server this node is paired with, as the person and node it is there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Paired {
    pub server: String,
    pub user: String,
    pub node: String,
}

impl Paired {
    pub fn path(dir: &Path) -> PathBuf {
        dir.join(SERVER_FILE)
    }

    /// The saved pairing, if any. One that can't be read counts as none: pairing again fixes it.
    pub fn read(dir: &Path) -> Option<Paired> {
        let text = std::fs::read_to_string(Paired::path(dir)).ok()?;
        serde_json::from_str::<Paired>(&text)
            .ok()
            .filter(|p| p.check().is_ok())
    }

    fn check(&self) -> Result<(), String> {
        if !valid_user(&self.user) {
            return Err("node.paired names a Clerk user id (user_…)".into());
        }
        if !server_ok(&self.server) {
            return Err("node.paired names an https server".into());
        }
        if !self.node.starts_with("n-") || self.node.len() != 18 {
            return Err("node.paired names the server's node id".into());
        }
        Ok(())
    }

    fn save(&self, dir: &Path) -> std::io::Result<()> {
        let tmp = dir.join(format!("{SERVER_FILE}.new-{}", std::process::id()));
        std::fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(tmp, Paired::path(dir))
    }
}

fn valid_user(user: &str) -> bool {
    user.len() <= 100
        && user.strip_prefix("user_").is_some_and(|r| {
            !r.is_empty() && r.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

/// An https server, or plain http on this Mac's loopback (a server under test).
fn server_ok(server: &str) -> bool {
    let rest = server.strip_prefix("https://").or_else(|| {
        server
            .strip_prefix("http://")
            .filter(|r| r.starts_with("127.0.0.1:") || r.starts_with("localhost:"))
    });
    rest.is_some_and(|r| {
        !r.is_empty()
            && !r.contains(['/', '?', '#', '@', ' '])
            && r.chars().all(|c| c.is_ascii_graphic())
    })
}

/// This Mac's id on the server for `user`: its hardware UUID hashed with the person's id, so it
/// survives a reinstall (the server then revokes the old key) and can't tie two people's Macs
/// together.
pub fn machine_id(hardware: &str, user: &str) -> String {
    use sha2::Digest;
    let d = sha2::Sha256::digest(format!("yoke-node-machine/1\n{hardware}\n{user}").as_bytes());
    URL_SAFE_NO_PAD.encode(d)
}

/// This Mac's hardware UUID, which a reinstall doesn't change.
pub fn hardware_uuid() -> Result<String, String> {
    let out = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .map_err(|e| format!("couldn't read this Mac's hardware id: {e}"))?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| {
            let (k, v) = l.split_once('=')?;
            (k.trim() == "\"IOPlatformUUID\"").then(|| v.trim().trim_matches('"').to_string())
        })
        .filter(|u| !u.is_empty())
        .ok_or_else(|| "couldn't read this Mac's hardware id".into())
}

/// This Mac's name as the person set it, for their list of Macs.
pub fn mac_name() -> String {
    std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Mac".into())
        .chars()
        .take(100)
        .collect()
}

/// `node.pair {user, nonce}`: after the person confirms, the key, this Mac's id and name, and the
/// signature the server's `POST /api/nodes` takes, as JSON text.
pub fn pair(
    key: &NodeKey,
    confirm: &dyn Confirm,
    hardware: &str,
    params: &Map<String, Value>,
) -> Result<String, String> {
    let user = params.get("user").and_then(Value::as_str).unwrap_or("");
    let nonce = params.get("nonce").and_then(Value::as_str).unwrap_or("");
    if !valid_user(user) {
        return Err("node.pair names a Clerk user id (user_…)".into());
    }
    if nonce.len() != 43
        || !nonce
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("node.pair sends the server's challenge".into());
    }
    confirm.confirm("pair this Mac with your Yoke account, so it can run your agents")?;
    let machine = machine_id(hardware, user);
    let sig = key.sign(&pairing(user, nonce, &machine, key.public()));
    Ok(
        json!({"key": key.public(), "machine": machine, "name": mac_name(), "sig": sig})
            .to_string(),
    )
}

/// `node.paired {server, user, node}`: the server took this node's key; saved for the
/// connection. The node id must be this key's.
pub fn paired(key: &NodeKey, dir: &Path, params: &Map<String, Value>) -> Result<Paired, String> {
    let p: Paired = serde_json::from_value(Value::Object(params.clone()))
        .map_err(|_| "node.paired sends server, user and node".to_string())?;
    p.check()?;
    if p.node != key.id() {
        return Err("that node id isn't this node's key".into());
    }
    p.save(dir)
        .map_err(|e| format!("couldn't save the pairing: {e}"))?;
    Ok(p)
}

/// `node.unpaired`: forget the server; the connection closes.
pub fn unpaired(dir: &Path) -> Result<(), String> {
    match std::fs::remove_file(Paired::path(dir)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("couldn't forget the pairing: {e}"))
        }
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::yoked::confirm::StandIn;

    const NONCE: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

    fn params(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn pairing_signs_the_servers_message_only_once_the_person_confirms() {
        let key = crate::yoked::key::for_test();
        let no = StandIn::new(false);
        let p = params(json!({"user": "user_abc", "nonce": NONCE}));
        assert_eq!(
            pair(&key, &no, "UUID-1", &p).unwrap_err(),
            crate::yoked::confirm::NOT_CONFIRMED
        );
        assert_eq!(no.asked(), 1);

        let yes = StandIn::new(true);
        let out: Value = serde_json::from_str(&pair(&key, &yes, "UUID-1", &p).unwrap()).unwrap();
        let machine = out["machine"].as_str().unwrap();
        assert_eq!(machine.len(), 43, "relay's MACHINE: 16 to 64 base64url");
        assert_eq!(out["key"], key.public());
        let sig = URL_SAFE_NO_PAD
            .decode(out["sig"].as_str().unwrap())
            .unwrap();
        let public = URL_SAFE_NO_PAD.decode(key.public()).unwrap();
        let v = ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, public);
        let msg = pairing("user_abc", NONCE, machine, key.public());
        assert!(
            v.verify(msg.as_bytes(), &sig).is_ok(),
            "signs the server's pairing message"
        );

        // Each pairing asks again: one confirm never stands for the next.
        pair(&key, &yes, "UUID-1", &p).unwrap();
        assert_eq!(yes.asked(), 2);
    }

    #[test]
    fn pairing_refuses_bad_input_before_asking_the_person() {
        let key = crate::yoked::key::for_test();
        let yes = StandIn::new(true);
        for p in [
            json!({"user": "admin", "nonce": NONCE}),
            json!({"user": "user_abc\nyoke-node-connect/1", "nonce": NONCE}),
            json!({"user": "user_abc", "nonce": "short"}),
            json!({"user": "user_abc", "nonce": format!("{}\n", &NONCE[1..])}),
        ] {
            assert!(
                pair(&key, &yes, "UUID-1", &params(p.clone())).is_err(),
                "{p}"
            );
        }
        assert_eq!(yes.asked(), 0);
    }

    #[test]
    fn a_macs_id_survives_a_reinstall_and_differs_per_person() {
        assert_eq!(
            machine_id("UUID-1", "user_a"),
            machine_id("UUID-1", "user_a")
        );
        assert_ne!(
            machine_id("UUID-1", "user_a"),
            machine_id("UUID-1", "user_b")
        );
        assert_ne!(
            machine_id("UUID-1", "user_a"),
            machine_id("UUID-2", "user_a")
        );
        #[cfg(target_os = "macos")]
        assert!(!hardware_uuid().unwrap().is_empty());
    }

    #[test]
    fn paired_is_saved_only_for_this_nodes_key_and_an_https_server() {
        let dir = tempfile::tempdir().unwrap();
        let key = crate::yoked::key::for_test();
        let ok = json!({"server": "https://yoke.is", "user": "user_abc", "node": key.id()});
        for bad in [
            json!({"server": "https://yoke.is", "user": "user_abc", "node": "n-0000000000000000"}),
            json!({"server": "http://yoke.is", "user": "user_abc", "node": key.id()}),
            json!({"server": "https://yoke.is/x?y", "user": "user_abc", "node": key.id()}),
            json!({"server": "https://yoke.is", "user": "someone", "node": key.id()}),
        ] {
            assert!(
                paired(&key, dir.path(), &params(bad.clone())).is_err(),
                "{bad}"
            );
            assert_eq!(Paired::read(dir.path()), None);
        }
        let p = paired(&key, dir.path(), &params(ok)).unwrap();
        assert_eq!(Paired::read(dir.path()), Some(p));
        assert!(server_ok("http://127.0.0.1:8787"));
        unpaired(dir.path()).unwrap();
        unpaired(dir.path()).unwrap();
        assert_eq!(Paired::read(dir.path()), None);
    }
}
