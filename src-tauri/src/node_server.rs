//! This Mac's node and the project server, as the app does it with the person's sign-in: pairing
//! the node's key to them (`/api/nodes`), and listing their Macs. The node signs; the app carries
//! the signature to the server, so the person's Clerk token never reaches the node and the
//! node's private key never leaves it. Every failure is told in fixed words.

use serde_json::{json, Value};
use std::time::Duration;

/// One of the person's Macs, as the server lists it.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Mac {
    pub id: String,
    pub name: String,
    pub online: bool,
    /// When it last pinged or connected, in ms, if ever.
    pub seen: Option<u64>,
    /// Set once its key stopped being accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked: Option<Value>,
    /// Whether it is this Mac's node.
    #[serde(default)]
    pub this_mac: bool,
}

/// What pairing needs, apart so a test can stand in for the server and the node.
pub trait Ends {
    /// `POST /api/nodes/challenge`: a one-use nonce.
    fn challenge(&self) -> Result<String, String>;
    /// The node's `node.pair`: its key, Mac id, name and signature, after the person confirms.
    fn sign(&self, user: &str, nonce: &str) -> Result<Value, String>;
    /// `POST /api/nodes`: the server's id for the node.
    fn register(&self, signed: &Value, nonce: &str) -> Result<String, String>;
    /// The node's `node.paired`.
    fn saved(&self, user: &str, node: &str) -> Result<(), String>;
}

/// Pair this Mac's node to `user`: the server's id for it.
pub fn pair(ends: &dyn Ends, user: &str) -> Result<String, String> {
    let nonce = ends.challenge()?;
    let signed = ends.sign(user, &nonce)?;
    let node = ends.register(&signed, &nonce)?;
    ends.saved(user, &node)?;
    Ok(node)
}

/// The real ends: the relay at `base` with `token`, and the node under `home`.
pub struct Live<'a> {
    pub base: &'a str,
    pub token: &'a str,
    pub home: &'a std::path::Path,
}

impl Ends for Live<'_> {
    fn challenge(&self) -> Result<String, String> {
        let v = answer(request("POST", self.base, "/api/nodes/challenge", self.token)?.call())?;
        v["nonce"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| FAILED.into())
    }

    fn sign(&self, user: &str, nonce: &str) -> Result<Value, String> {
        crate::node_local::ensure(self.home)?;
        let dir = crate::yoked::contract::dir(self.home);
        let body =
            crate::node_local::ask(&dir, "node.pair", json!({"user": user, "nonce": nonce}))?;
        let text = body.get("result").and_then(Value::as_str).unwrap_or("");
        serde_json::from_str(text).map_err(|_| FAILED.into())
    }

    fn register(&self, signed: &Value, nonce: &str) -> Result<String, String> {
        let mut body = signed.clone();
        body["nonce"] = nonce.into();
        let v = answer(request("POST", self.base, "/api/nodes", self.token)?.send_json(body))?;
        v["node"]["id"]
            .as_str()
            .map(str::to_string)
            .ok_or_else(|| FAILED.into())
    }

    fn saved(&self, user: &str, node: &str) -> Result<(), String> {
        let dir = crate::yoked::contract::dir(self.home);
        let server = self.base.trim_end_matches('/');
        crate::node_local::ask(
            &dir,
            "node.paired",
            json!({"server": server, "user": user, "node": node}),
        )
        .map(|_| ())
    }
}

/// Note a pairing in `node-pairing.jsonl` in the app's folder: when, which node, and which
/// person, never a key or signature.
pub fn record(dir: &std::path::Path, user: &str, node: &str) -> std::io::Result<()> {
    use std::io::Write;
    let line = json!({"at": crate::yoked::log::now_secs(), "action": "paired", "user": user, "node": node});
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("node-pairing.jsonl"))?;
    writeln!(f, "{line}")
}

/// The person's Macs, newest pairing first, revoked ones left out; `this_node` marks this Mac's.
pub fn macs(base: &str, token: &str, this_node: Option<&str>) -> Result<Vec<Mac>, String> {
    let v = answer(request("GET", base, "/api/nodes", token)?.call())?;
    listed(&v, this_node)
}

/// The Macs in the server's answer to `GET /api/nodes`.
fn listed(v: &Value, this_node: Option<&str>) -> Result<Vec<Mac>, String> {
    let mut all: Vec<Mac> =
        serde_json::from_value(v["nodes"].clone()).map_err(|_| UNREADABLE.to_string())?;
    all.retain(|m| m.revoked.is_none());
    for m in &mut all {
        m.this_mac = Some(m.id.as_str()) == this_node;
    }
    Ok(all)
}

fn request(method: &str, base: &str, path: &str, token: &str) -> Result<ureq::Request, String> {
    if !base.starts_with("https://") && !base.starts_with("http://127.0.0.1:") {
        return Err(FAILED.into());
    }
    let url = format!("{}{path}", base.trim_end_matches('/'));
    Ok(ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(25))
        .redirects(0)
        .build()
        .request(method, &url)
        .set("Authorization", &format!("Bearer {token}")))
}

fn answer(r: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
    match r {
        Ok(r) => serde_json::from_reader(std::io::Read::take(r.into_reader(), 256 * 1024))
            .map_err(|_| FAILED.into()),
        Err(ureq::Error::Status(status, r)) => {
            let body = std::io::Read::take(r.into_reader(), 4096);
            let code = serde_json::from_reader::<_, Value>(body).ok();
            Err(
                match (status, code.as_ref().and_then(|v| v["error"].as_str())) {
                    (401, _) => SIGN_IN_AGAIN,
                    (429, _) => TOO_MANY,
                    (409, Some("key_revoked")) => KEY_REVOKED,
                    (409, Some("too_many_nodes")) => TOO_MANY_MACS,
                    (404 | 405, _) => NOT_YET,
                    _ => FAILED,
                }
                .into(),
            )
        }
        Err(ureq::Error::Transport(_)) => Err(UNREACHABLE.into()),
    }
}

const FAILED: &str = "Yoke couldn't pair this Mac. Try again.";
const UNREADABLE: &str = "Yoke couldn't read your list of Macs. Try again.";
const UNREACHABLE: &str = "Yoke couldn't reach its server. Check your connection and try again.";
const SIGN_IN_AGAIN: &str =
    "Yoke's server didn't accept your sign-in. Sign out, sign in again, then try again.";
const TOO_MANY: &str = "Too many tries. Wait a minute, then try again.";
const KEY_REVOKED: &str = "This Mac's node key was revoked, so it can't pair again with it.";
const TOO_MANY_MACS: &str = "Your account has as many Macs paired as it can hold.";
const NOT_YET: &str = "Yoke's server doesn't pair Macs yet.";

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[derive(Default)]
    struct StandIn {
        calls: Mutex<Vec<String>>,
        refuse_sign: bool,
    }

    impl Ends for StandIn {
        fn challenge(&self) -> Result<String, String> {
            self.calls.lock().unwrap().push("challenge".into());
            Ok("nonce-1".into())
        }
        fn sign(&self, user: &str, nonce: &str) -> Result<Value, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("sign {user} {nonce}"));
            if self.refuse_sign {
                return Err(crate::yoked::confirm::NOT_CONFIRMED.into());
            }
            Ok(json!({"key": "k", "sig": "s"}))
        }
        fn register(&self, signed: &Value, nonce: &str) -> Result<String, String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("register {} {nonce}", signed["sig"]));
            Ok("n-0123456789abcdef".into())
        }
        fn saved(&self, user: &str, node: &str) -> Result<(), String> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("saved {user} {node}"));
            Ok(())
        }
    }

    #[test]
    fn pairing_registers_only_what_the_node_signed_for_that_challenge() {
        let s = StandIn::default();
        assert_eq!(pair(&s, "user_a").unwrap(), "n-0123456789abcdef");
        assert_eq!(
            *s.calls.lock().unwrap(),
            [
                "challenge",
                "sign user_a nonce-1",
                "register \"s\" nonce-1",
                "saved user_a n-0123456789abcdef"
            ]
        );
        let refused = StandIn {
            refuse_sign: true,
            ..Default::default()
        };
        assert!(pair(&refused, "user_a").is_err());
        assert_eq!(
            refused.calls.lock().unwrap().len(),
            2,
            "nothing goes to the server unconfirmed"
        );
    }

    #[test]
    fn the_list_leaves_out_revoked_macs_and_marks_this_one() {
        let v = json!({"nodes": [
            {"id": "n-1", "key": "k", "machine": "m", "name": "Studio", "paired": 2, "online": true, "seen": 5},
            {"id": "n-3", "key": "k", "machine": "m2", "name": "Air", "paired": 2, "online": false, "seen": null},
            {"id": "n-2", "key": "k", "machine": "m", "name": "Old", "paired": 1, "online": false, "seen": null, "revoked": {"at": 3, "reason": "replaced"}},
        ], "ping_ms": 15000});
        let macs = listed(&v, Some("n-3")).unwrap();
        let seen: Vec<(&str, bool, bool)> = macs
            .iter()
            .map(|m| (m.name.as_str(), m.online, m.this_mac))
            .collect();
        assert_eq!(seen, [("Studio", true, false), ("Air", false, true)]);
        assert!(listed(&json!({"error": "x"}), None).is_err());
    }
}
