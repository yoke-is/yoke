//! Handing a guest the room key without the relay reading it.
//!
//! A single-use invite link carries no room key. The guest's Yoke makes a one-time X25519 key
//! pair when it joins and sends the public half to the host (`ask_body`). When the host admits
//! that member, the host's app wraps the room key to it (`wrap`): an ephemeral X25519 exchange,
//! HKDF-SHA256 over the shared secret bound to the room, the member and both public keys, and
//! ChaCha20-Poly1305. The guest unwraps it with its secret (`unwrap`). The relay carries both
//! bodies and can read neither the key nor anything sealed with it.
//!
//! What this does not stop: the relay knows the invite secret, so it could redeem the invite
//! itself before the guest does and ask for the key. The host then sees a member it didn't
//! expect before pressing Admit, and the real guest's single-use link fails.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use serde::{Deserialize, Serialize};
use x25519_dalek::{PublicKey, StaticSecret};

use crate::seal::RoomKey;

/// A guest's ask for the room key, sent unsealed: `keyask.k1.<public key>`.
const ASK: &str = "keyask.k1.";
/// The host's wrapped key, unsealed: `keywrap.k1.<json>`. Its marker isn't `v2.`, so a guest on
/// an older Yoke reads it as a newer message version and says to update, instead of failing.
const WRAP: &str = "keywrap.k1.";
const INFO: &[u8] = b"yoke keywrap v1";

/// The guest's one-time secret, kept in `guest.json` beside where the room key will go.
pub struct GuestSecret(StaticSecret);

impl GuestSecret {
    pub fn random() -> GuestSecret {
        let mut b = [0u8; 32];
        getrandom::getrandom(&mut b).expect("the system's random source");
        GuestSecret(StaticSecret::from(b))
    }

    pub fn encode(&self) -> String {
        B64.encode(self.0.to_bytes())
    }

    pub fn decode(s: &str) -> Option<GuestSecret> {
        let b: [u8; 32] = B64.decode(s).ok()?.try_into().ok()?;
        Some(GuestSecret(StaticSecret::from(b)))
    }

    fn public(&self) -> PublicKey {
        PublicKey::from(&self.0)
    }

    /// The body of the guest's ask for the key.
    pub fn ask_body(&self) -> String {
        format!("{ASK}{}", B64.encode(self.public().as_bytes()))
    }
}

/// Whether a frame body is a key ask or a wrapped key, rather than a sealed message.
pub fn is_keywrap(body: &str) -> bool {
    body.starts_with(ASK) || body.starts_with(WRAP)
}

/// The public key in a guest's ask, or None if the body isn't one.
pub fn parse_ask(body: &str) -> Option<[u8; 32]> {
    B64.decode(body.strip_prefix(ASK)?).ok()?.try_into().ok()
}

#[derive(Serialize, Deserialize)]
struct Wrapped {
    to: String,
    epk: String,
    ct: String,
}

fn info(room: &str, member: &str, epk: &[u8; 32], guest: &[u8; 32]) -> Vec<u8> {
    let mut v = INFO.to_vec();
    for part in [room.as_bytes(), member.as_bytes(), epk, guest] {
        v.extend_from_slice(&(part.len() as u32).to_be_bytes());
        v.extend_from_slice(part);
    }
    v
}

fn cipher(shared: &[u8; 32], info: &[u8]) -> ChaCha20Poly1305 {
    let mut okm = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(None, shared)
        .expand(info, &mut okm)
        .expect("32 bytes is a valid HKDF-SHA256 length");
    ChaCha20Poly1305::new(Key::from_slice(&okm))
}

/// The room key wrapped to `guest`'s public key, for `member` of `room`.
pub fn wrap(key: &RoomKey, guest: &[u8; 32], room: &str, member: &str) -> Result<String, String> {
    let eph = GuestSecret::random();
    let epk = *eph.public().as_bytes();
    let shared = eph.0.diffie_hellman(&PublicKey::from(*guest));
    // A low-order public key gives every party the same shared secret: refuse it.
    if !shared.was_contributory() {
        return Err("that key can't be used".into());
    }
    let info = info(room, member, &epk, guest);
    // The derived key is used once, so a fixed nonce is safe.
    let ct = cipher(shared.as_bytes(), &info)
        .encrypt(
            Nonce::from_slice(&[0u8; 12]),
            Payload {
                msg: key.encode().as_bytes(),
                aad: &info,
            },
        )
        .map_err(|_| "couldn't wrap the key".to_string())?;
    let w = Wrapped {
        to: member.to_string(),
        epk: B64.encode(epk),
        ct: B64.encode(ct),
    };
    Ok(format!(
        "{WRAP}{}",
        B64.encode(serde_json::to_vec(&w).map_err(|e| e.to_string())?)
    ))
}

/// The room key from a wrapped body meant for `member`, or None: not a wrapped key, someone
/// else's, or one that doesn't open with this secret.
pub fn unwrap(secret: &GuestSecret, body: &str, room: &str, member: &str) -> Option<RoomKey> {
    let w: Wrapped = serde_json::from_slice(&B64.decode(body.strip_prefix(WRAP)?).ok()?).ok()?;
    if w.to != member {
        return None;
    }
    let epk: [u8; 32] = B64.decode(&w.epk).ok()?.try_into().ok()?;
    let shared = secret.0.diffie_hellman(&PublicKey::from(epk));
    if !shared.was_contributory() {
        return None;
    }
    let info = info(room, member, &epk, secret.public().as_bytes());
    let plain = cipher(shared.as_bytes(), &info)
        .decrypt(
            Nonce::from_slice(&[0u8; 12]),
            Payload {
                msg: &B64.decode(&w.ct).ok()?,
                aad: &info,
            },
        )
        .ok()?;
    RoomKey::decode(std::str::from_utf8(&plain).ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_guest_unwraps_the_room_key_the_host_wrapped_to_its_ask() {
        let key = RoomKey::random();
        let guest = GuestSecret::random();
        let pk = parse_ask(&guest.ask_body()).unwrap();
        let body = wrap(&key, &pk, "room1", "m1").unwrap();
        assert!(is_keywrap(&body) && is_keywrap(&guest.ask_body()));
        assert_eq!(
            unwrap(&guest, &body, "room1", "m1").unwrap().encode(),
            key.encode()
        );
        // Nothing the relay carries holds the key.
        assert!(!body.contains(&key.encode()) && !guest.ask_body().contains(&key.encode()));
    }

    #[test]
    fn a_wrapped_key_opens_only_for_its_member_room_and_secret() {
        let key = RoomKey::random();
        let guest = GuestSecret::random();
        let body = wrap(&key, &parse_ask(&guest.ask_body()).unwrap(), "room1", "m1").unwrap();
        assert!(unwrap(&guest, &body, "room1", "m2").is_none());
        assert!(unwrap(&guest, &body, "room2", "m1").is_none());
        assert!(unwrap(&GuestSecret::random(), &body, "room1", "m1").is_none());
        // A wrapped key relabelled for another member doesn't open either: the member is bound in.
        let mut w: Wrapped =
            serde_json::from_slice(&B64.decode(body.strip_prefix(WRAP).unwrap()).unwrap()).unwrap();
        w.to = "m2".into();
        let moved = format!("{WRAP}{}", B64.encode(serde_json::to_vec(&w).unwrap()));
        assert!(unwrap(&guest, &moved, "room1", "m2").is_none());
    }

    #[test]
    fn refuses_a_low_order_key_and_anything_that_isnt_a_wrap() {
        assert!(wrap(&RoomKey::random(), &[0u8; 32], "room1", "m1").is_err());
        let guest = GuestSecret::random();
        for body in ["", "e1.v2.abc", "keywrap.k1.!!", "keyask.k1.abc"] {
            assert!(unwrap(&guest, body, "room1", "m1").is_none(), "{body}");
        }
        assert!(parse_ask("keyask.k1.short").is_none() && parse_ask("e1.v2.x").is_none());
        // Its marker isn't v2., so an older guest asks to update instead of failing to open it.
        let body = wrap(
            &RoomKey::random(),
            &parse_ask(&guest.ask_body()).unwrap(),
            "r",
            "m",
        )
        .unwrap();
        assert!(matches!(
            crate::seal::check_version(&body),
            Err(crate::seal::SealError::Version)
        ));
    }

    #[test]
    fn the_guest_secret_survives_a_save() {
        let g = GuestSecret::random();
        let again = GuestSecret::decode(&g.encode()).unwrap();
        assert_eq!(again.ask_body(), g.ask_body());
        assert!(GuestSecret::decode("short").is_none());
    }
}
