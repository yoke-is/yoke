//! Sealed frame bodies: what the room relay carries and stores is ciphertext.
//! A body is `<message id>.v2.<base64url(nonce ‖ ciphertext)>`, sealed with
//! XChaCha20-Poly1305 under the room key. A key after the room's first names its epoch:
//! `<message id>.v3.<epoch>.<base64url(nonce ‖ ciphertext)>`, with the epoch in the associated
//! data too, so the relay can't relabel a frame as another key's. A `v2.` body is epoch 0. The sender role, frame type, room id
//! and message id are associated data, so the relay can't reflect, retype, move
//! or relabel a frame. The expected sender is chosen locally, never from relay
//! metadata; the message id stays readable for dedupe and ack. Roleless v1 bodies
//! are refused: both endpoints must support v2. Room members share the key, so
//! this does not authenticate one key-holding member against another.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

/// A file holding a room key that didn't parse. serde's messages quote the values they
/// reject, which could be the key, so only where the file went wrong is kept.
pub fn unreadable(file: &str, e: serde_json::Error) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!(
            "{file} isn't valid ({:?} error at line {}, column {})",
            e.classify(),
            e.line(),
            e.column()
        ),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SealError {
    /// Wrong room key or sender role, or a body changed, moved or retyped on the way.
    Open,
    Version,
    Malformed,
    /// Sealed under another of the room's keys, the one for this epoch.
    Epoch(u64),
}

impl std::fmt::Display for SealError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            SealError::Open => {
                "this message can't be opened with the project's key (wrong key, or changed on the way)"
            }
            SealError::Version => UPDATE_REQUIRED,
            SealError::Malformed => "this message isn't a sealed project message",
            SealError::Epoch(_) => "this message was sealed with another of the project's keys",
        })
    }
}

/// The author authenticated by the seal, chosen by the sending endpoint and
/// expected locally by the receiver. Never inferred from relay metadata.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Sender {
    Host,
    Guest,
    Remote,
}

/// A room key and the epoch it seals under: 0 for the key a room is made with, one more for
/// each key change after it.
#[derive(Clone)]
pub struct RoomKey {
    key: [u8; 32],
    epoch: u64,
}

impl RoomKey {
    pub fn random() -> RoomKey {
        let mut k = [0u8; 32];
        getrandom::getrandom(&mut k).expect("the system random source failed");
        RoomKey { key: k, epoch: 0 }
    }

    /// The same key, sealing under `epoch`.
    pub fn at(self, epoch: u64) -> RoomKey {
        RoomKey { epoch, ..self }
    }

    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    pub(crate) fn bytes(&self) -> &[u8; 32] {
        &self.key
    }

    /// The key as it travels in an invite link's fragment and sits in app support. The epoch is
    /// kept beside it, not in it.
    pub fn encode(&self) -> String {
        B64.encode(self.key)
    }

    /// A key read back as epoch 0; [`RoomKey::at`] gives it another.
    pub fn decode(s: &str) -> Option<RoomKey> {
        let key = B64.decode(s).ok()?.try_into().ok()?;
        Some(RoomKey { key, epoch: 0 })
    }

    /// Which of `room`'s members an agent belongs to, for the agents snapshot: a member's id is
    /// their account id, so the id itself never goes. Only who already knows an id can match it to
    /// its tag; src/web/seal.ts works out the same one.
    pub fn owner_tag(&self, room: &str, member: &str) -> String {
        let mut tag = [0u8; 16];
        hkdf::Hkdf::<sha2::Sha256>::new(None, &self.key)
            .expand(
                format!("yoke-agent-owner-v1\0{room}\0{member}").as_bytes(),
                &mut tag,
            )
            .expect("16 bytes is a valid HKDF length");
        B64.encode(tag)
    }

    pub fn seal(&self, sender: Sender, kind: &str, room: &str, id: &str, plain: &[u8]) -> String {
        let mut nonce = [0u8; 24];
        getrandom::getrandom(&mut nonce).expect("the system random source failed");
        self.seal_with_nonce(sender, kind, room, id, plain, &nonce)
    }

    /// `seal` under a given nonce, so test vectors shared with the web app are fixed.
    fn seal_with_nonce(
        &self,
        sender: Sender,
        kind: &str,
        room: &str,
        id: &str,
        plain: &[u8],
        nonce: &[u8; 24],
    ) -> String {
        assert!(valid_id(id), "message ids are [A-Za-z0-9_-]+");
        let aad = aad(sender, kind, room, id, self.epoch);
        let ct = XChaCha20Poly1305::new(&self.key.into())
            .encrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .expect("sealing can't fail for in-memory input");
        let sealed = B64.encode([&nonce[..], &ct].concat());
        match self.epoch {
            // The room's first key keeps the format every Yoke reads.
            0 => format!("{id}.v2.{sealed}"),
            e => format!("{id}.v3.{e}.{sealed}"),
        }
    }

    /// The message id and plaintext sealed by the locally expected `sender`,
    /// for `kind` in `room`. Relay-provided sender labels are not trusted.
    pub fn open(
        &self,
        sender: Sender,
        kind: &str,
        room: &str,
        body: &str,
    ) -> Result<(String, Vec<u8>), SealError> {
        let (id, epoch, rest) = versioned_body(body)?;
        let raw = B64.decode(rest).map_err(|_| SealError::Malformed)?;
        if !valid_id(id) || raw.len() < 24 {
            return Err(SealError::Malformed);
        }
        if epoch != self.epoch {
            return Err(SealError::Epoch(epoch));
        }
        let aad = aad(sender, kind, room, id, epoch);
        let plain = XChaCha20Poly1305::new(&self.key.into())
            .decrypt(
                XNonce::from_slice(&raw[..24]),
                Payload {
                    msg: &raw[24..],
                    aad: &aad,
                },
            )
            .map_err(|_| SealError::Open)?;
        Ok((id.to_string(), plain))
    }
}

/// The version marker is only a compatibility hint, never proof of authenticity.
/// A matching marker still has to pass role-bound AEAD authentication.
pub fn check_version(body: &str) -> Result<(), SealError> {
    versioned_body(body).map(|_| ())
}

/// The epoch a body names: 0 for `v2.`. Like the version, only a hint until the body opens.
pub fn epoch_of(body: &str) -> Result<u64, SealError> {
    versioned_body(body).map(|(_, epoch, _)| epoch)
}

pub const UPDATE_REQUIRED: &str =
    "Update Yoke on every device in this project to use matching message versions.";

fn versioned_body(body: &str) -> Result<(&str, u64, &str), SealError> {
    let (id, rest) = body.split_once('.').ok_or(SealError::Malformed)?;
    if !valid_id(id) {
        return Err(SealError::Malformed);
    }
    if let Some(rest) = rest.strip_prefix("v2.") {
        return Ok((id, 0, rest));
    }
    let rest = rest.strip_prefix("v3.").ok_or(SealError::Version)?;
    let (epoch, rest) = rest.split_once('.').ok_or(SealError::Malformed)?;
    // Epoch 0 is always `v2.`, and a number has one spelling, so a body can't be relabeled.
    match epoch.parse::<u64>() {
        Ok(e) if e > 0 && e.to_string() == epoch => Ok((id, e, rest)),
        _ => Err(SealError::Malformed),
    }
}

/// Message ids may be at most 64 characters of `[A-Za-z0-9_-]`.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn aad(sender: Sender, kind: &str, room: &str, id: &str, epoch: u64) -> Vec<u8> {
    let sender = match sender {
        Sender::Host => "host",
        Sender::Guest => "guest",
        Sender::Remote => "remote",
    };
    match epoch {
        0 => format!("yoke-room-v2\0{sender}\0{kind}\0{room}\0{id}"),
        e => format!("yoke-room-v3\0{sender}\0{kind}\0{room}\0{id}\0{e}"),
    }
    .into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vectors src/web/seal.test.ts also runs, so the web app and the Mac agree byte for byte.
    #[test]
    fn shared_vectors() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/seal-vectors.json")).unwrap();
        let s = |c: &serde_json::Value, f: &str| c[f].as_str().unwrap().to_string();
        let sender = |c: &serde_json::Value| match c["sender"].as_str().unwrap() {
            "host" => Sender::Host,
            "guest" => Sender::Guest,
            "remote" => Sender::Remote,
            other => panic!("unknown sender {other}"),
        };
        let key = RoomKey::decode(&s(&v, "key")).unwrap();
        for c in v["owner_tag"].as_array().unwrap() {
            assert_eq!(key.owner_tag(&s(c, "room"), &s(c, "member")), s(c, "tag"));
        }
        for c in v["seal"].as_array().unwrap() {
            let nonce: [u8; 24] = B64.decode(s(c, "nonce")).unwrap().try_into().unwrap();
            let (kind, room, id) = (s(c, "kind"), s(c, "room"), s(c, "id"));
            let body = key.seal_with_nonce(
                sender(c),
                &kind,
                &room,
                &id,
                s(c, "plain").as_bytes(),
                &nonce,
            );
            assert_eq!(body, s(c, "body"), "{id}");
            let opened = key.open(sender(c), &kind, &room, &body).unwrap();
            assert_eq!(opened, (id, s(c, "plain").into_bytes()));
        }
        for c in v["refuse"].as_array().unwrap() {
            let k = c["key"]
                .as_str()
                .map_or(key.clone(), |k| RoomKey::decode(k).unwrap());
            let want = match c["error"].as_str().unwrap() {
                "open" => SealError::Open,
                "version" => SealError::Version,
                "malformed" => SealError::Malformed,
                other => panic!("unknown error kind {other}"),
            };
            let got = k.open(sender(c), &s(c, "kind"), &s(c, "room"), &s(c, "body"));
            assert_eq!(got, Err(want), "{}", s(c, "name"));
        }
    }

    /// The fixture's `seal_v3` cases: a later epoch's body, byte for byte, for other
    /// implementations to match when they learn epochs.
    #[test]
    fn shared_v3_vectors() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/seal-vectors.json")).unwrap();
        let s = |c: &serde_json::Value, f: &str| c[f].as_str().unwrap().to_string();
        let base = RoomKey::decode(&s(&v, "key")).unwrap();
        let cases = v["seal_v3"].as_array().unwrap();
        assert!(!cases.is_empty());
        for c in cases {
            let epoch = c["epoch"].as_u64().unwrap();
            let key = base.clone().at(epoch);
            let nonce: [u8; 24] = B64.decode(s(c, "nonce")).unwrap().try_into().unwrap();
            let (kind, room, id) = (s(c, "kind"), s(c, "room"), s(c, "id"));
            let body = key.seal_with_nonce(
                Sender::Host,
                &kind,
                &room,
                &id,
                s(c, "plain").as_bytes(),
                &nonce,
            );
            assert_eq!(body, s(c, "body"), "{id}");
            assert_eq!(epoch_of(&body), Ok(epoch));
            assert!(key.open(Sender::Host, &kind, &room, &body).is_ok());
        }
    }

    #[test]
    fn seal_version_is_explicit_on_the_wire() {
        let key = RoomKey::random();
        assert!(key
            .seal(Sender::Host, "event", "r", "e1", b"{}")
            .starts_with("e1.v2."));
    }

    #[test]
    fn every_frame_kind_authenticates_the_expected_sender() {
        let key = RoomKey::random();
        for kind in [
            "send",
            "ack",
            "event",
            "beads",
            "agents",
            "yjs",
            "presence",
            "control",
            "ask",
            "notify",
            "future-kind",
        ] {
            for sender in [Sender::Host, Sender::Guest, Sender::Remote] {
                let body = key.seal(sender, kind, "r", "id1", b"same valid payload");
                assert!(key.open(sender, kind, "r", &body).is_ok());
                for other in [Sender::Host, Sender::Guest, Sender::Remote] {
                    if other != sender {
                        assert_eq!(
                            key.open(other, kind, "r", &body),
                            Err(SealError::Open),
                            "{kind}: {sender:?} reflected as {other:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn legacy_roleless_frames_are_not_accepted() {
        let key = RoomKey::random();
        let nonce = [0u8; 24];
        let legacy_aad = b"yoke-room-v1\0presence\0r\0id1";
        let ct = XChaCha20Poly1305::new(&key.key.into())
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: b"{}",
                    aad: legacy_aad,
                },
            )
            .unwrap();
        let body = format!("id1.{}", B64.encode([&nonce[..], &ct].concat()));
        for sender in [Sender::Host, Sender::Guest, Sender::Remote] {
            assert_eq!(
                key.open(sender, "presence", "r", &body),
                Err(SealError::Version)
            );
        }
    }

    #[test]
    fn round_trip_and_the_body_holds_no_plaintext() {
        let k = RoomKey::random();
        let body = k.seal(Sender::Guest, "send", "r1", "m1", b"make the button blue");
        assert!(body.starts_with("m1.") && !body.contains("blue"));
        assert_eq!(
            k.open(Sender::Guest, "send", "r1", &body).unwrap(),
            ("m1".to_string(), b"make the button blue".to_vec())
        );
        assert_ne!(
            body,
            k.seal(Sender::Guest, "send", "r1", "m1", b"make the button blue"),
            "fresh nonce each time"
        );
        assert_eq!(
            RoomKey::decode(&k.encode())
                .unwrap()
                .open(Sender::Guest, "send", "r1", &body)
                .unwrap()
                .0,
            "m1"
        );
    }

    #[test]
    fn a_later_epoch_seals_v3_and_round_trips() {
        let k = RoomKey::random().at(3);
        let body = k.seal(Sender::Host, "event", "r1", "e1", b"after the change");
        assert!(body.starts_with("e1.v3.3."), "{body}");
        assert_eq!(epoch_of(&body), Ok(3));
        assert_eq!(check_version(&body), Ok(()));
        assert_eq!(
            k.open(Sender::Host, "event", "r1", &body).unwrap(),
            ("e1".to_string(), b"after the change".to_vec())
        );
        // The same bytes under another epoch are another key as far as a body goes.
        assert_eq!(
            k.clone().at(4).open(Sender::Host, "event", "r1", &body),
            Err(SealError::Epoch(3))
        );
    }

    #[test]
    fn a_v2_body_is_epoch_0() {
        let k = RoomKey::random();
        let body = k.seal(Sender::Guest, "send", "r1", "m1", b"hi");
        assert!(body.starts_with("m1.v2."));
        assert_eq!(epoch_of(&body), Ok(0));
        assert!(k.open(Sender::Guest, "send", "r1", &body).is_ok());
        assert_eq!(
            k.clone().at(1).open(Sender::Guest, "send", "r1", &body),
            Err(SealError::Epoch(0))
        );
    }

    #[test]
    fn a_relabeled_epoch_fails_to_open() {
        let k = RoomKey::random().at(2);
        let body = k.seal(Sender::Guest, "send", "r1", "m1", b"hi");
        let relabeled = body.replacen(".v3.2.", ".v3.5.", 1);
        assert_eq!(epoch_of(&relabeled), Ok(5));
        // The epoch is in the associated data: the right key under the new label doesn't open it.
        assert_eq!(
            k.clone()
                .at(5)
                .open(Sender::Guest, "send", "r1", &relabeled),
            Err(SealError::Open)
        );
        // Nor does dressing it as the room's first key.
        let as_v2 = body.replacen(".v3.2.", ".v2.", 1);
        assert_eq!(
            k.clone().at(0).open(Sender::Guest, "send", "r1", &as_v2),
            Err(SealError::Open)
        );
        // Epoch 0 is only ever `v2.`, and an epoch has one spelling.
        for bad in [".v3.0.", ".v3.02.", ".v3.x.", ".v3.-2."] {
            assert_eq!(
                epoch_of(&body.replacen(".v3.2.", bad, 1)),
                Err(SealError::Malformed),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_wrong_key_or_a_moved_frame_fails_closed() {
        let k = RoomKey::random();
        let body = k.seal(Sender::Guest, "send", "r1", "m1", b"hi");
        assert_eq!(
            RoomKey::random().open(Sender::Guest, "send", "r1", &body),
            Err(SealError::Open)
        );
        assert_eq!(
            k.open(Sender::Guest, "event", "r1", &body),
            Err(SealError::Open),
            "retyped"
        );
        assert_eq!(
            k.open(Sender::Guest, "send", "r2", &body),
            Err(SealError::Open),
            "other room"
        );
        assert_eq!(
            k.open(Sender::Guest, "send", "r1", &body.replacen("m1.", "m2.", 1)),
            Err(SealError::Open),
            "relabelled"
        );
        assert_eq!(
            k.open(Sender::Guest, "send", "r1", "plain text"),
            Err(SealError::Malformed)
        );
        assert!(RoomKey::decode("short").is_none());
    }
}
