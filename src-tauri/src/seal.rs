//! Sealed frame bodies: what the room relay carries and stores is ciphertext.
//! A body is `<message id>.<base64url(nonce ‖ ciphertext)>`, sealed with
//! XChaCha20-Poly1305 under the room key. The frame type, the room id and the
//! message id are associated data, so the relay can't retype, move or relabel a
//! frame; the message id stays readable so a receiver can dedupe and ack by it.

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

#[derive(Debug, PartialEq)]
pub enum SealError {
    /// Wrong room key, or a body changed, moved or retyped on the way.
    Open,
    Malformed,
}

impl std::fmt::Display for SealError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            SealError::Open => {
                "this message can't be opened with the room key (wrong key, or changed on the way)"
            }
            SealError::Malformed => "this message isn't a sealed room message",
        })
    }
}

#[derive(Clone)]
pub struct RoomKey([u8; 32]);

impl RoomKey {
    pub fn random() -> RoomKey {
        let mut k = [0u8; 32];
        getrandom::getrandom(&mut k).expect("the system random source failed");
        RoomKey(k)
    }

    /// The key as it travels in an invite link's fragment and sits in app support.
    pub fn encode(&self) -> String {
        B64.encode(self.0)
    }

    pub fn decode(s: &str) -> Option<RoomKey> {
        B64.decode(s).ok()?.try_into().ok().map(RoomKey)
    }

    pub fn seal(&self, kind: &str, room: &str, id: &str, plain: &[u8]) -> String {
        assert!(valid_id(id), "message ids are [A-Za-z0-9_-]+");
        let mut nonce = [0u8; 24];
        getrandom::getrandom(&mut nonce).expect("the system random source failed");
        let aad = aad(kind, room, id);
        let ct = XChaCha20Poly1305::new(&self.0.into())
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .expect("sealing can't fail for in-memory input");
        format!("{id}.{}", B64.encode([&nonce[..], &ct].concat()))
    }

    /// The message id and plaintext of a body sealed for `kind` in `room`.
    pub fn open(&self, kind: &str, room: &str, body: &str) -> Result<(String, Vec<u8>), SealError> {
        let (id, rest) = body.split_once('.').ok_or(SealError::Malformed)?;
        let raw = B64.decode(rest).map_err(|_| SealError::Malformed)?;
        if !valid_id(id) || raw.len() < 24 {
            return Err(SealError::Malformed);
        }
        let aad = aad(kind, room, id);
        let plain = XChaCha20Poly1305::new(&self.0.into())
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

/// Message ids may be at most 64 characters of `[A-Za-z0-9_-]`.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn aad(kind: &str, room: &str, id: &str) -> Vec<u8> {
    format!("yoke-room-v1\0{kind}\0{room}\0{id}").into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_the_body_holds_no_plaintext() {
        let k = RoomKey::random();
        let body = k.seal("send", "r1", "m1", b"make the button blue");
        assert!(body.starts_with("m1.") && !body.contains("blue"));
        assert_eq!(
            k.open("send", "r1", &body).unwrap(),
            ("m1".to_string(), b"make the button blue".to_vec())
        );
        assert_ne!(
            body,
            k.seal("send", "r1", "m1", b"make the button blue"),
            "fresh nonce each time"
        );
        assert_eq!(
            RoomKey::decode(&k.encode())
                .unwrap()
                .open("send", "r1", &body)
                .unwrap()
                .0,
            "m1"
        );
    }

    #[test]
    fn a_wrong_key_or_a_moved_frame_fails_closed() {
        let k = RoomKey::random();
        let body = k.seal("send", "r1", "m1", b"hi");
        assert_eq!(
            RoomKey::random().open("send", "r1", &body),
            Err(SealError::Open)
        );
        assert_eq!(
            k.open("event", "r1", &body),
            Err(SealError::Open),
            "retyped"
        );
        assert_eq!(
            k.open("send", "r2", &body),
            Err(SealError::Open),
            "other room"
        );
        assert_eq!(
            k.open("send", "r1", &body.replacen("m1.", "m2.", 1)),
            Err(SealError::Open),
            "relabelled"
        );
        assert_eq!(
            k.open("send", "r1", "plain text"),
            Err(SealError::Malformed)
        );
        assert!(RoomKey::decode("short").is_none());
    }
}
