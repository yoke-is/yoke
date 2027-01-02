//! Pairing this Mac's node with its person on the project server. The Mac app, signed in, gets a
//! one-use challenge from the server and asks the node to sign it (`node.pair`); the node asks the
//! person to confirm with Touch ID or their password first, every time, and signs only the
//! server's pairing message, which names the person, the challenge, this Mac and the key. The app
//! sends that to the server with the person's sign-in, then tells the node which server and node
//! id it is (`node.paired`), saved in `server.json`, signed with that key. The private key never
//! leaves the node.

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

/// What the node signs to open its control connection: relay/src/nodes.ts `connecting`. It names
/// the server the node dialed, so that server can't sign in to another one with it.
pub fn connecting(server: &str, user: &str, node: &str, nonce: &str) -> String {
    format!("yoke-node-connect/1\n{server}\n{user}\n{node}\n{nonce}")
}

/// What the node signs to open its data connection: relay/src/nodeData.ts `dataConnecting`. It
/// names the server the node dialed, so that server can't open one on another with it.
pub fn data_connecting(server: &str, user: &str, node: &str, nonce: &str) -> String {
    format!("yoke-node-data/1\n{server}\n{user}\n{node}\n{nonce}")
}

/// The server this node is paired with, as the person and node it is there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Paired {
    pub server: String,
    pub user: String,
    pub node: String,
    /// Made anew by each `node.paired`, so pairing again with the same server is told from the
    /// pairing before. Not signed: changing it only makes the node connect and send output again.
    #[serde(default)]
    pub id: String,
}

impl Paired {
    pub fn path(dir: &Path) -> PathBuf {
        dir.join(SERVER_FILE)
    }

    /// The saved pairing, if any. One that can't be read, or that `key` didn't sign, counts as
    /// none: any process of the person's, an agent's too, can write the file, but only the node
    /// can sign it. Pairing again fixes it.
    pub fn read(dir: &Path, key: &NodeKey) -> Option<Paired> {
        let text = std::fs::read_to_string(Paired::path(dir)).ok()?;
        let Saved { paired, sig } = serde_json::from_str(&text).ok()?;
        (paired.check().is_ok() && key.signed(&paired.message(), &sig)).then_some(paired)
    }

    /// What `server.json` says, for the app, which doesn't hold the node's key: any process of
    /// the person's can write it, so never sign in to its server or send a token there untested.
    pub fn unverified(dir: &Path) -> Option<Paired> {
        let text = std::fs::read_to_string(Paired::path(dir)).ok()?;
        serde_json::from_str::<Paired>(&text)
            .ok()
            .filter(|p| p.check().is_ok())
    }

    /// Whether this Mac's node keeps a pairing, read without the node: `None` when the file is
    /// there but can't be read. Like [`Paired::unverified`], it proves nothing to send a token on.
    pub fn kept(dir: &Path) -> Option<bool> {
        match std::fs::metadata(Paired::path(dir)) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(false),
            Err(_) => None,
            Ok(_) => Paired::unverified(dir).map(|_| true),
        }
    }

    /// What the node signs to save this pairing. [`Paired::check`] lets no field hold a newline.
    fn message(&self) -> String {
        format!(
            "yoke-node-server/1\n{}\n{}\n{}",
            self.server, self.user, self.node
        )
    }

    fn check(&self) -> Result<(), String> {
        if !valid_user(&self.user) {
            return Err("node.paired names a Clerk user id (user_…)".into());
        }
        if !server_ok(&self.server) {
            return Err("node.paired names an https server".into());
        }
        if !self.node.starts_with("n-")
            || self.node.len() != 18
            || !self.node[2..]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err("node.paired names the server's node id".into());
        }
        Ok(())
    }

    fn save(&self, dir: &Path, key: &NodeKey) -> std::io::Result<()> {
        let saved = Saved {
            paired: self.clone(),
            sig: key.sign(&self.message()),
        };
        write_atomic(dir, SERVER_FILE, &serde_json::to_vec_pretty(&saved)?)
    }
}

/// `server.json`: the pairing and the node's signature over it.
#[derive(Serialize, Deserialize)]
struct Saved {
    #[serde(flatten)]
    paired: Paired,
    sig: String,
}

/// Write `name` in `dir` whole or not at all: synced to disk before it replaces the old one.
pub fn write_atomic(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = dir.join(format!("{name}.new-{}", ulid::Ulid::new()));
    let written = std::fs::File::create(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|()| f.sync_all()))
        .and_then(|()| std::fs::rename(&tmp, dir.join(name)));
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

fn valid_user(user: &str) -> bool {
    user.len() <= 100
        && user.strip_prefix("user_").is_some_and(|r| {
            !r.is_empty() && r.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        })
}

/// What the person confirmed pairing for: the server and the account. `node.paired` saves only
/// this, once, while it is fresh.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pending {
    pub server: String,
    pub user: String,
    pub until: std::time::Instant,
}

/// How long a confirmed pairing waits for the server's answer.
pub const PENDING_FOR: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// An https server, or plain http on this Mac's loopback (a server under test): a host of
/// dot-separated labels of letters, digits and inner dashes, and at most a port from 1 to 65535,
/// nothing else (no path, so not even a trailing slash).
fn server_ok(server: &str) -> bool {
    host_port(server).is_some()
}

/// The host and port of a server [`server_ok`] takes.
fn host_port(server: &str) -> Option<&str> {
    let rest = server.strip_prefix("https://").or_else(|| {
        server
            .strip_prefix("http://")
            .filter(|r| r.starts_with("127.0.0.1:") || r.starts_with("localhost:"))
    })?;
    let (host, port) = match rest.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (rest, None),
    };
    let host_ok = host.len() <= 253
        && host.split('.').all(|l| {
            !l.is_empty()
                && l.len() <= 63
                && !l.starts_with('-')
                && !l.ends_with('-')
                && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    let port_ok = port.is_none_or(|p| {
        p.len() <= 5
            && p.bytes().all(|b| b.is_ascii_digit())
            && p.parse::<u16>().is_ok_and(|n| n > 0)
    });
    (host_ok && port_ok).then_some(rest)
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

/// `node.pair {server, user, nonce}`: after the person confirms, the key, this Mac's id and name,
/// and the signature the server's `POST /api/nodes` takes, as JSON text; and what was confirmed,
/// for `node.paired`.
pub fn pair(
    key: &NodeKey,
    confirm: &dyn Confirm,
    hardware: &dyn Fn() -> Result<String, String>,
    params: &Map<String, Value>,
) -> Result<(String, Pending), String> {
    let server = params.get("server").and_then(Value::as_str).unwrap_or("");
    let Some(host) = host_port(server) else {
        return Err("node.pair names an https server".into());
    };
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
    let hardware = hardware()?;
    confirm.confirm(&format!(
        "pair this Mac with your Yoke account on {host}, so it receives the projects it hosts there and can send its agents' output and which tasks they're on"
    ))?;
    let machine = machine_id(&hardware, user);
    let sig = key.sign(&pairing(user, nonce, &machine, key.public()));
    let signed = json!({"key": key.public(), "machine": machine, "name": mac_name(), "sig": sig});
    let pending = Pending {
        server: server.to_string(),
        user: user.to_string(),
        until: std::time::Instant::now() + PENDING_FOR,
    };
    Ok((signed.to_string(), pending))
}

/// `node.paired {server, user, node}`: the server took this node's key; saved for the
/// connection. Only the server and account the person just confirmed with `node.pair`, and only
/// this key's node id: no caller can point the node at another server. The server's name is
/// compared without regard to case, as hosts are; [`host_port`] lets it hold nothing else.
pub fn paired(
    key: &NodeKey,
    dir: &Path,
    pending: Option<&Pending>,
    params: &Map<String, Value>,
) -> Result<Paired, String> {
    let mut p: Paired = serde_json::from_value(Value::Object(params.clone()))
        .map_err(|_| "node.paired sends server, user and node".to_string())?;
    p.check()?;
    let Some(c) = pending.filter(|c| {
        c.server.eq_ignore_ascii_case(&p.server)
            && c.user == p.user
            && std::time::Instant::now() < c.until
    }) else {
        return Err("node.paired comes only after node.pair, for the server and account the person confirmed".into());
    };
    // Saved as the person confirmed it.
    p.server = c.server.clone();
    if p.node != key.id() {
        return Err("that node id isn't this node's key".into());
    }
    p.id = ulid::Ulid::new().to_string();
    p.save(dir, key)
        .map_err(|e| format!("couldn't save the pairing: {e}"))?;
    Ok(p)
}

/// What Unpair says when this Mac's node is paired with someone else's account.
pub const PAIRED_TO_ANOTHER: &str =
    "This Mac is paired with another Yoke account. Sign in with that account to unpair it.";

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

    fn uuid() -> Result<String, String> {
        Ok("UUID-1".into())
    }

    #[test]
    fn pairing_signs_the_servers_message_only_once_the_person_confirms() {
        let key = crate::yoked::key::for_test();
        let no = StandIn::new(false);
        let p = params(json!({"server": "https://yoke.is", "user": "user_abc", "nonce": NONCE}));
        assert_eq!(
            pair(&key, &no, &uuid, &p).unwrap_err(),
            crate::yoked::confirm::NOT_CONFIRMED
        );
        assert_eq!(no.asked(), 1);

        let yes = StandIn::new(true);
        let (text, pending) = pair(&key, &yes, &uuid, &p).unwrap();
        assert_eq!(
            (pending.server.as_str(), pending.user.as_str()),
            ("https://yoke.is", "user_abc")
        );
        let out: Value = serde_json::from_str(&text).unwrap();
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
        pair(&key, &yes, &uuid, &p).unwrap();
        assert_eq!(yes.asked(), 2);
    }

    #[test]
    fn a_kept_pairing_is_yes_no_or_cant_tell() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(Paired::kept(dir.path()), Some(false));
        let saved = r#"{"server":"https://yoke.is","user":"user_abc","node":"n-0123456789abcdef"}"#;
        std::fs::write(Paired::path(dir.path()), saved).unwrap();
        assert_eq!(Paired::kept(dir.path()), Some(true));
        std::fs::write(Paired::path(dir.path()), "{").unwrap();
        assert_eq!(Paired::kept(dir.path()), None);
    }

    #[test]
    fn the_connect_message_is_the_one_the_relay_checks() {
        // relay/test/nodes.test.ts pins the same text.
        assert_eq!(
            connecting("https://yoke.is", "user_abc", "n-0123456789abcdef", "nonce"),
            "yoke-node-connect/1\nhttps://yoke.is\nuser_abc\nn-0123456789abcdef\nnonce"
        );
    }

    #[test]
    fn pairing_refuses_bad_input_before_asking_the_person() {
        let key = crate::yoked::key::for_test();
        let yes = StandIn::new(true);
        let ok = |user: &str, nonce: &str, server: &str| json!({"server": server, "user": user, "nonce": nonce});
        for p in [
            ok("admin", NONCE, "https://yoke.is"),
            ok("user_abc\nyoke-node-connect/1", NONCE, "https://yoke.is"),
            ok("user_abc", "short", "https://yoke.is"),
            ok("user_abc", &format!("{}\n", &NONCE[1..]), "https://yoke.is"),
            ok("user_abc", NONCE, "http://yoke.is"),
            ok("user_abc", NONCE, "https://yoke.is\\.evil.example"),
            ok("user_abc", NONCE, "https://yoke.is:x"),
            ok("user_abc", NONCE, "https://yoke.is/"),
            ok("user_abc", NONCE, "https://yoke.is:"),
            ok("user_abc", NONCE, "https://yoke.is:0"),
            ok("user_abc", NONCE, "https://yoke.is:65536"),
            ok("user_abc", NONCE, "https://yoke.is:99999"),
            ok("user_abc", NONCE, "https://yoke.is:+443"),
            ok("user_abc", NONCE, "https://yoke.is:000080"),
            ok("user_abc", NONCE, "https://.yoke.is"),
            ok("user_abc", NONCE, "https://yoke.is."),
            ok("user_abc", NONCE, "https://yoke..is"),
            ok("user_abc", NONCE, "https://."),
            ok("user_abc", NONCE, "https://.."),
            ok("user_abc", NONCE, "https://-"),
            ok("user_abc", NONCE, "https://-yoke.is"),
            ok("user_abc", NONCE, "https://yoke-.is"),
            ok("user_abc", NONCE, &format!("https://{}.is", "a".repeat(64))),
            ok("user_abc", NONCE, "https://"),
            json!({"user": "user_abc", "nonce": NONCE}),
        ] {
            assert!(pair(&key, &yes, &uuid, &params(p.clone())).is_err(), "{p}");
        }
        assert_eq!(yes.asked(), 0);
        for good in [
            "https://yoke.is",
            "https://Yoke.is",
            "https://relay-staging.yoke.is:65535",
            "https://a.b:1",
            "http://127.0.0.1:8787",
            "http://localhost:1",
        ] {
            assert!(server_ok(good), "{good}");
        }
    }

    #[test]
    fn a_failed_atomic_write_leaves_no_file_behind() {
        let dir = tempfile::tempdir().unwrap();
        // The rename fails: a folder with something in it sits where the file goes.
        std::fs::create_dir(dir.path().join(SERVER_FILE)).unwrap();
        std::fs::write(dir.path().join(SERVER_FILE).join("x"), "x").unwrap();
        assert!(write_atomic(dir.path(), SERVER_FILE, b"{}").is_err());
        let left: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left, [SERVER_FILE], "no temp file left");
        // The create fails: there is no folder.
        assert!(write_atomic(&dir.path().join("none"), SERVER_FILE, b"{}").is_err());
    }

    #[test]
    fn paired_takes_the_confirmed_server_in_any_case() {
        let dir = tempfile::tempdir().unwrap();
        let key = crate::yoked::key::for_test();
        let confirmed = Pending {
            server: "https://Yoke.IS".into(),
            user: "user_abc".into(),
            until: std::time::Instant::now() + PENDING_FOR,
        };
        let p = json!({"server": "https://yoke.is", "user": "user_abc", "node": key.id()});
        let saved = paired(&key, dir.path(), Some(&confirmed), &params(p)).unwrap();
        assert_eq!(
            saved.server, "https://Yoke.IS",
            "as the person confirmed it"
        );
        // The account id is not a host: its case counts.
        let p = json!({"server": "https://yoke.is", "user": "user_ABC", "node": key.id()});
        assert!(paired(&key, dir.path(), Some(&confirmed), &params(p)).is_err());
    }

    #[test]
    fn the_data_connect_message_is_the_one_the_relay_checks() {
        // relay/test/nodeData.test.ts pins the same text.
        assert_eq!(
            data_connecting("https://yoke.is", "user_abc", "n-0123456789abcdef", "nonce"),
            "yoke-node-data/1\nhttps://yoke.is\nuser_abc\nn-0123456789abcdef\nnonce"
        );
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
    fn paired_is_saved_only_as_the_person_confirmed_and_for_this_key() {
        let dir = tempfile::tempdir().unwrap();
        let key = crate::yoked::key::for_test();
        let later = std::time::Instant::now() + PENDING_FOR;
        let confirmed = Pending {
            server: "https://yoke.is".into(),
            user: "user_abc".into(),
            until: later,
        };
        let ok = json!({"server": "https://yoke.is", "user": "user_abc", "node": key.id()});
        for (bad, pending) in [
            (
                json!({"server": "https://yoke.is", "user": "user_abc", "node": "n-0000000000000000"}),
                Some(confirmed.clone()),
            ),
            (
                json!({"server": "https://yoke.is", "user": "user_abc", "node": "n-000000000000000Z"}),
                Some(confirmed.clone()),
            ),
            (
                json!({"server": "https://evil.example", "user": "user_abc", "node": key.id()}),
                Some(confirmed.clone()),
            ),
            (
                json!({"server": "https://yoke.is", "user": "user_other", "node": key.id()}),
                Some(confirmed.clone()),
            ),
            (ok.clone(), None),
            (
                ok.clone(),
                Some(Pending {
                    until: std::time::Instant::now(),
                    ..confirmed.clone()
                }),
            ),
        ] {
            assert!(
                paired(&key, dir.path(), pending.as_ref(), &params(bad.clone())).is_err(),
                "{bad}"
            );
            assert_eq!(Paired::read(dir.path(), &key), None);
        }
        let p = paired(&key, dir.path(), Some(&confirmed), &params(ok)).unwrap();
        assert_eq!(Paired::read(dir.path(), &key), Some(p.clone()));
        // Another key's file isn't this node's: one kept from before an unpairing is no use.
        let other = crate::yoked::key::for_test();
        assert_eq!(Paired::read(dir.path(), &other), None);
        // Each field is signed, and a file with no signature is none.
        let file = Paired::path(dir.path());
        let good = std::fs::read_to_string(&file).unwrap();
        for (was, now) in [
            ("https://yoke.is", "https://evil.example"),
            ("user_abc", "user_other"),
            (p.node.as_str(), "n-0000000000000000"),
            ("\"sig\"", "\"unsigned\""),
        ] {
            assert!(good.contains(was), "{was}");
            std::fs::write(&file, good.replace(was, now)).unwrap();
            assert_eq!(Paired::read(dir.path(), &key), None, "{now}");
        }
        std::fs::write(&file, &good).unwrap();
        assert_eq!(Paired::read(dir.path(), &key), Some(p), "as it was saved");
        assert!(server_ok("http://127.0.0.1:8787"));
        unpaired(dir.path()).unwrap();
        unpaired(dir.path()).unwrap();
        assert_eq!(Paired::read(dir.path(), &key), None);
        let left: Vec<_> = std::fs::read_dir(dir.path()).unwrap().collect();
        assert!(left.is_empty(), "no temp files left: {left:?}");
    }
}
