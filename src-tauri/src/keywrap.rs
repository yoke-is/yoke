//! Handing a guest the room key without the relay reading it.
//!
//! A single-use invite link carries no room key. It carries a one-time token instead (`&w=`),
//! which, like the rest of the fragment, never reaches a server (unless the relay emails the link,
//! below); the host's app keeps it with the invite. The guest's Yoke makes a one-time X25519 key
//! pair when it joins and sends the host its public half with a MAC under the token (`ask_body`),
//! so the relay can neither forge an ask nor swap in its own key. When the host admits that
//! member, the host's app wraps the room key to it (`wrap`): an ephemeral X25519 exchange,
//! HKDF-SHA256 salted with the token over the shared secret and bound to the room, the member and
//! both public keys, then ChaCha20-Poly1305. The guest unwraps it with its secret and the token
//! (`unwrap`), so a wrap the relay made up doesn't open. The relay carries both bodies and can
//! read neither the key nor anything sealed with it.
//!
//! What this does not stop: anyone who reads the link (the mail providers of an emailed one) can
//! redeem it first and ask for the key; the host then sees a member they didn't expect waiting
//! for Admit, and the real guest's single-use link fails. Someone who runs the relay and has read
//! a link that isn't used up yet can do more: ask in the name of anyone in the room, and get the
//! key at the host's next Admit of them, with nothing to show for it on either side. A relay that
//! emails a link has read it, and one altered to do it could read any link opened on a join page it
//! serves: a relay at another address serves its own, while yoke.is links open on the yoke.is site
//! Worker's page, which an altered site Worker could read the same way. So the host's app wraps the
//! key only at an Admit pressed after the ask
//! (`HostRoom::on_key_ask`). Two invites are the exception, as the host made each for one person: the
//! one Admit on a request to join makes, and one emailed to let its address's owner in. The host's
//! app admits that person on their ask, on the relay's word for who they are, so there the relay is
//! trusted not to ask in their name.

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use serde::{Deserialize, Serialize};
use x25519_dalek::{PublicKey, StaticSecret};

use crate::seal::RoomKey;

/// A guest's ask for the room key, sent unsealed: `keyask.k1.<public key>.<mac>`.
const ASK: &str = "keyask.k1.";
/// The host's wrapped key, unsealed: `keywrap.k1.<json>`. Its marker isn't `v2.`, so a guest on
/// an older Yoke reads it as a newer message version and says to update, instead of failing.
const WRAP: &str = "keywrap.k1.";
/// Longer than any ask or wrap: refused before decoding.
const BODY_MAX: usize = 512;

fn random32() -> [u8; 32] {
    let mut b = [0u8; 32];
    getrandom::getrandom(&mut b).expect("the system's random source");
    b
}

fn decode32(s: &str) -> Option<[u8; 32]> {
    B64.decode(s).ok()?.try_into().ok()
}

/// A single-use invite's token, for its link's `&w=`.
pub fn new_token() -> String {
    B64.encode(random32())
}

/// Whether `s` reads as a token.
pub fn valid_token(s: &str) -> bool {
    decode32(s).is_some()
}

/// The guest's one-time secret, kept in `guest.json` beside where the room key will go.
// No Debug: it is a secret.
pub struct GuestSecret(StaticSecret);

impl GuestSecret {
    pub fn random() -> GuestSecret {
        GuestSecret(StaticSecret::from(random32()))
    }

    pub fn encode(&self) -> String {
        B64.encode(self.0.to_bytes())
    }

    pub fn decode(s: &str) -> Option<GuestSecret> {
        Some(GuestSecret(StaticSecret::from(decode32(s)?)))
    }

    fn public(&self) -> [u8; 32] {
        *PublicKey::from(&self.0).as_bytes()
    }

    /// The body of the guest's ask for the key, under the invite's `token`. The relay takes one from
    /// a Viewer only in exactly this shape (`KEY_ASK` in relay/src/room.ts; both sides are tested
    /// against test-fixtures/key-ask.json).
    pub fn ask_body(&self, token: &str, room: &str, member: &str) -> Option<String> {
        let pk = self.public();
        let mac = ask_mac(&decode32(token)?, room, member, &pk);
        Some(format!("{ASK}{}.{}", B64.encode(pk), B64.encode(mac)))
    }
}

/// Whether a frame body is a key ask or a wrapped key, rather than a sealed message.
pub fn is_keywrap(body: &str) -> bool {
    body.starts_with(ASK) || body.starts_with(WRAP)
}

/// The public key in a guest's ask, and its MAC, or None if the body isn't one. The MAC is
/// checked with `ask_from`, against the tokens the host holds.
pub fn parse_ask(body: &str) -> Option<([u8; 32], [u8; 32])> {
    if body.len() > BODY_MAX {
        return None;
    }
    let (pk, mac) = body.strip_prefix(ASK)?.split_once('.')?;
    Some((decode32(pk)?, decode32(mac)?))
}

/// Whether `token` made this ask's MAC for `member` of `room`.
pub fn ask_from(token: &str, ask: &([u8; 32], [u8; 32]), room: &str, member: &str) -> bool {
    let Some(t) = decode32(token) else {
        return false;
    };
    // Constant time, so how much of a guess matched doesn't show.
    hmac::Mac::verify_slice(ask_hmac(&t, room, member, &ask.0), &ask.1).is_ok()
}

fn framed(label: &[u8], parts: &[&[u8]]) -> Vec<u8> {
    let mut v = label.to_vec();
    for part in parts {
        v.extend_from_slice(&(part.len() as u32).to_be_bytes());
        v.extend_from_slice(part);
    }
    v
}

/// HMAC-SHA256 under the token, over the room, the member and the guest's public key.
fn ask_hmac(token: &[u8; 32], room: &str, member: &str, pk: &[u8; 32]) -> hmac::Hmac<sha2::Sha256> {
    use hmac::Mac;
    let mut mac = <hmac::Hmac<sha2::Sha256> as Mac>::new_from_slice(token)
        .expect("HMAC takes a key of any length");
    mac.update(&framed(
        b"yoke keyask v1",
        &[room.as_bytes(), member.as_bytes(), pk],
    ));
    mac
}

fn ask_mac(token: &[u8; 32], room: &str, member: &str, pk: &[u8; 32]) -> [u8; 32] {
    hmac::Mac::finalize(ask_hmac(token, room, member, pk))
        .into_bytes()
        .into()
}

#[derive(Serialize, Deserialize)]
struct Wrapped {
    to: String,
    epk: String,
    ct: String,
}

fn wrap_info(room: &str, member: &str, epk: &[u8; 32], guest: &[u8; 32]) -> Vec<u8> {
    framed(
        b"yoke keywrap v1",
        &[room.as_bytes(), member.as_bytes(), epk, guest],
    )
}

fn cipher(salt: &[u8], shared: &[u8; 32], info: &[u8]) -> ChaCha20Poly1305 {
    let mut okm = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(Some(salt), shared)
        .expand(info, &mut okm)
        .expect("32 bytes is a valid HKDF-SHA256 length");
    ChaCha20Poly1305::new(Key::from_slice(&okm))
}

/// The room key wrapped to `guest`'s public key under the invite's `token`, for `member` of `room`.
pub fn wrap(
    key: &RoomKey,
    guest: &[u8; 32],
    token: &str,
    room: &str,
    member: &str,
) -> Result<String, String> {
    let token = decode32(token).ok_or("not an invite token")?;
    let eph = GuestSecret::random();
    let epk = eph.public();
    let shared = eph.0.diffie_hellman(&PublicKey::from(*guest));
    // A low-order public key gives every party the same shared secret: refuse it.
    if !shared.was_contributory() {
        return Err("that key can't be used".into());
    }
    let info = wrap_info(room, member, &epk, guest);
    // The derived key is used once, so a fixed nonce is safe.
    let ct = cipher(&token, shared.as_bytes(), &info)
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
/// else's, or one that doesn't open with this secret and token.
pub fn unwrap(
    secret: &GuestSecret,
    token: &str,
    body: &str,
    room: &str,
    member: &str,
) -> Option<RoomKey> {
    if body.len() > BODY_MAX {
        return None;
    }
    let w: Wrapped = serde_json::from_slice(&B64.decode(body.strip_prefix(WRAP)?).ok()?).ok()?;
    if w.to != member {
        return None;
    }
    let epk = decode32(&w.epk)?;
    let shared = secret.0.diffie_hellman(&PublicKey::from(epk));
    if !shared.was_contributory() {
        return None;
    }
    let info = wrap_info(room, member, &epk, &secret.public());
    let plain = cipher(&decode32(token)?, shared.as_bytes(), &info)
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

/// A room key wrapped to a device's X25519 key, unsealed: `devwrap.d1.<json>`. A device wrap has
/// no token to prove who made it, so it travels inside a signed key row (`device::epochs`), and the
/// device checks the row's signature before it unwraps.
pub(crate) const DEVICE_WRAP: &str = "devwrap.d1.";
const DEVICE_SALT: &[u8] = b"yoke devicewrap v1";

fn device_info(room: &str, member: &str, epoch: u64, epk: &[u8; 32], to: &[u8; 32]) -> Vec<u8> {
    framed(
        DEVICE_SALT,
        &[
            room.as_bytes(),
            member.as_bytes(),
            &epoch.to_be_bytes(),
            epk,
            to,
        ],
    )
}

/// `key` wrapped to the device whose X25519 public key is `to`, one of `member`'s in `room`: an
/// ephemeral X25519 exchange, HKDF bound to the room, the member, the key's epoch and both public
/// keys, then ChaCha20-Poly1305.
pub fn wrap_device(
    key: &RoomKey,
    to: &[u8; 32],
    room: &str,
    member: &str,
) -> Result<String, String> {
    let eph = GuestSecret::random();
    let epk = eph.public();
    let shared = eph.0.diffie_hellman(&PublicKey::from(*to));
    if !shared.was_contributory() {
        return Err("that key can't be used".into());
    }
    let info = device_info(room, member, key.epoch(), &epk, to);
    // The derived key is used once, so a fixed nonce is safe.
    let ct = cipher(DEVICE_SALT, shared.as_bytes(), &info)
        .encrypt(
            Nonce::from_slice(&[0u8; 12]),
            Payload {
                msg: key.bytes(),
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
        "{DEVICE_WRAP}{}",
        B64.encode(serde_json::to_vec(&w).map_err(|e| e.to_string())?)
    ))
}

/// The key for `epoch` from a device wrap meant for `member` and this device's `secret`, or None.
pub fn unwrap_device(
    secret: &StaticSecret,
    body: &str,
    room: &str,
    member: &str,
    epoch: u64,
) -> Option<RoomKey> {
    if body.len() > BODY_MAX {
        return None;
    }
    let w: Wrapped =
        serde_json::from_slice(&B64.decode(body.strip_prefix(DEVICE_WRAP)?).ok()?).ok()?;
    if w.to != member {
        return None;
    }
    let epk = decode32(&w.epk)?;
    let shared = secret.diffie_hellman(&PublicKey::from(epk));
    if !shared.was_contributory() {
        return None;
    }
    let me = PublicKey::from(secret).to_bytes();
    let info = device_info(room, member, epoch, &epk, &me);
    let plain = cipher(DEVICE_SALT, shared.as_bytes(), &info)
        .decrypt(
            Nonce::from_slice(&[0u8; 12]),
            Payload {
                msg: &B64.decode(&w.ct).ok()?,
                aad: &info,
            },
        )
        .ok()?;
    RoomKey::decode(&B64.encode(plain)).map(|k| k.at(epoch))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handed(key: &RoomKey, g: &GuestSecret, token: &str, member: &str) -> String {
        let ask = parse_ask(&g.ask_body(token, "room1", member).unwrap()).unwrap();
        assert!(ask_from(token, &ask, "room1", member));
        wrap(key, &ask.0, token, "room1", member).unwrap()
    }

    fn rewrap(body: &str, f: impl FnOnce(&mut Wrapped)) -> String {
        let mut w: Wrapped =
            serde_json::from_slice(&B64.decode(body.strip_prefix(WRAP).unwrap()).unwrap()).unwrap();
        f(&mut w);
        format!("{WRAP}{}", B64.encode(serde_json::to_vec(&w).unwrap()))
    }

    #[test]
    fn the_guest_unwraps_the_room_key_the_host_wrapped_to_its_ask() {
        let (key, guest, token) = (RoomKey::random(), GuestSecret::random(), new_token());
        let body = handed(&key, &guest, &token, "m1");
        let ask = guest.ask_body(&token, "room1", "m1").unwrap();
        assert!(is_keywrap(&body) && is_keywrap(&ask));
        let got = unwrap(&guest, &token, &body, "room1", "m1").unwrap();
        assert_eq!(got.encode(), key.encode());
        // Nothing the relay carries holds the key or the token.
        for carried in [&body, &ask] {
            assert!(!carried.contains(&key.encode()) && !carried.contains(&token));
        }
    }

    #[test]
    fn an_ask_counts_only_under_its_token_for_its_member_and_room() {
        let (guest, token) = (GuestSecret::random(), new_token());
        let ask = parse_ask(&guest.ask_body(&token, "room1", "m1").unwrap()).unwrap();
        assert!(!ask_from(&new_token(), &ask, "room1", "m1"));
        assert!(!ask_from(&token, &ask, "room1", "m2"));
        assert!(!ask_from(&token, &ask, "room2", "m1"));
        // The relay swapping in its own key, keeping the MAC, is caught.
        let swapped = (GuestSecret::random().public(), ask.1);
        assert!(!ask_from(&token, &swapped, "room1", "m1"));
        assert!(!ask_from("not a token", &ask, "room1", "m1"));
    }

    #[test]
    fn a_wrapped_key_opens_only_for_its_member_room_secret_and_token() {
        let (key, guest, token) = (RoomKey::random(), GuestSecret::random(), new_token());
        let body = handed(&key, &guest, &token, "m1");
        assert!(unwrap(&guest, &token, &body, "room1", "m2").is_none());
        assert!(unwrap(&guest, &token, &body, "room2", "m1").is_none());
        assert!(unwrap(&GuestSecret::random(), &token, &body, "room1", "m1").is_none());
        // A relay without the token can't make a wrap the guest accepts, even to its real key.
        let forged = wrap(
            &RoomKey::random(),
            &guest.public(),
            &new_token(),
            "room1",
            "m1",
        )
        .unwrap();
        assert!(unwrap(&guest, &token, &forged, "room1", "m1").is_none());
        // Relabelled for another member, or any byte changed: it doesn't open.
        let moved = rewrap(&body, |w| w.to = "m2".into());
        assert!(unwrap(&guest, &token, &moved, "room1", "m2").is_none());
        let flip = |s: &str| {
            let mut b = B64.decode(s).unwrap();
            b[0] ^= 1;
            B64.encode(b)
        };
        let ct = rewrap(&body, |w| w.ct = flip(&w.ct));
        let epk = rewrap(&body, |w| w.epk = flip(&w.epk));
        let zero = rewrap(&body, |w| w.epk = B64.encode([0u8; 32]));
        for bad in [ct, epk, zero] {
            assert!(unwrap(&guest, &token, &bad, "room1", "m1").is_none());
        }
    }

    #[test]
    fn refuses_a_low_order_key_and_anything_that_isnt_a_wrap() {
        let token = new_token();
        assert!(wrap(&RoomKey::random(), &[0u8; 32], &token, "room1", "m1").is_err());
        let guest = GuestSecret::random();
        let long = format!("{WRAP}{}", "A".repeat(BODY_MAX));
        for body in [
            "",
            "e1.v2.abc",
            "keywrap.k1.!!",
            "keyask.k1.abc",
            long.as_str(),
        ] {
            assert!(
                unwrap(&guest, &token, body, "room1", "m1").is_none(),
                "{body}"
            );
        }
        let ask = guest.ask_body(&token, "r", "m").unwrap();
        assert!(parse_ask("keyask.k1.short.x").is_none() && parse_ask("e1.v2.x").is_none());
        assert!(parse_ask(&format!("{ask}{}", "A".repeat(BODY_MAX))).is_none());
        assert!(guest.ask_body("short", "r", "m").is_none());
        // Its marker isn't v2., so an older guest asks to update instead of failing to open it.
        let body = handed(&RoomKey::random(), &guest, &token, "m");
        assert!(matches!(
            crate::seal::check_version(&body),
            Err(crate::seal::SealError::Version)
        ));
    }

    #[test]
    fn an_ask_is_shaped_as_the_relay_lets_a_viewer_send_it() {
        #[derive(Deserialize)]
        struct Ask {
            secret: String,
            token: String,
            room: String,
            member: String,
            body: String,
        }
        let a: Ask =
            serde_json::from_str(include_str!("../../test-fixtures/key-ask.json")).unwrap();
        let body = GuestSecret::decode(&a.secret)
            .unwrap()
            .ask_body(&a.token, &a.room, &a.member);
        assert_eq!(body.as_deref(), Some(a.body.as_str()));
    }

    #[test]
    fn a_wrap_the_browser_guest_reads_opens_here_too() {
        #[derive(Deserialize)]
        struct Fixture {
            secret: String,
            token: String,
            room: String,
            member: String,
            key: String,
            body: String,
        }
        // src/web/keywrap.test.ts unwraps the same body.
        let f: Fixture =
            serde_json::from_str(include_str!("../../test-fixtures/key-wrap.json")).unwrap();
        let secret = GuestSecret::decode(&f.secret).unwrap();
        let key = unwrap(&secret, &f.token, &f.body, &f.room, &f.member).unwrap();
        assert_eq!(key.encode(), f.key);
    }

    #[test]
    fn the_guest_secret_survives_a_save() {
        let (g, token) = (GuestSecret::random(), new_token());
        let again = GuestSecret::decode(&g.encode()).unwrap();
        assert_eq!(
            again.ask_body(&token, "r", "m"),
            g.ask_body(&token, "r", "m")
        );
        assert!(GuestSecret::decode("short").is_none());
        assert!(valid_token(&token) && !valid_token("short"));
    }
}
