//! Room keys per epoch (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, K5,
//! K6a and K6b).
//!
//! Each key change starts an epoch. The host's app announces it with its device key, naming a
//! fingerprint of the new key and the last relay seq it accepted under the epoch before, and
//! seals the new key to each trusted device in a key row it signs. The relay keeps the rows and
//! the announcements, so a device that was offline catches up without the host. A device opens a
//! row only when the pinned host key signed it, or a device its member's chain trusts did and the
//! key in it matches the host's announced fingerprint; it uses no epoch the host hasn't announced.
//! It seals only under the newest epoch it holds, opens an older epoch's frames only up to where
//! the host's frames under a newer one begin, and waits, sending nothing, while it knows of a
//! newer epoch whose key it hasn't opened yet.

use super::numbers::{Halt, RoomNumbers};
use super::{
    sign_countersign, Counted, Countersign, DeviceKey, DevicePublic, HostChains, Logged,
    MemberChain, MemberView, Signer, Vault, B64,
};
use crate::seal::{RoomKey, SealError, Sender};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const ROW: &[u8] = b"yoke-key-row-v1\0";
const ANNOUNCE: &[u8] = b"yoke-epoch-announcement-v1\0";

/// What a device shows while it knows of a newer epoch whose key it hasn't opened.
pub const WAITING: &str = "Waiting for the project's new key";

/// `HKDF(epoch key, "yoke-epoch-id")`: names a key in an announcement without giving it away.
pub fn fingerprint(key: &RoomKey) -> String {
    let mut out = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(None, key.bytes())
        .expand(b"yoke-epoch-id", &mut out)
        .expect("32 bytes is a valid HKDF-SHA256 length");
    B64.encode(out)
}

fn host_key(sign: &str) -> DevicePublic {
    DevicePublic {
        sign: sign.into(),
        kx: String::new(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnnouncementBody {
    pub room: String,
    pub epoch: u64,
    pub fingerprint: String,
    /// The last seq the host accepted under the epoch before. What its own app sent after that
    /// under the old key has a later place: a device reads on to where this epoch's frames begin.
    pub last_seq: u64,
    /// The host's Ed25519 key that signed it.
    pub host: String,
}

/// An epoch's start, signed by the host's device key; the relay keeps every one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Announcement {
    pub body: AnnouncementBody,
    sig: String,
}

impl Announcement {
    fn bytes(b: &AnnouncementBody) -> Vec<u8> {
        serde_json::to_vec(b).expect("an announcement serializes")
    }

    /// Signed by `pin`, the host key a device pinned.
    pub fn signed_by(&self, pin: &str) -> bool {
        self.body.host == pin && host_key(pin).verify(ANNOUNCE, &Self::bytes(&self.body), &self.sig)
    }

    /// As the relay keeps it: one base64url string of the whole signed announcement.
    pub fn wire(&self) -> String {
        B64.encode(serde_json::to_vec(self).expect("an announcement serializes"))
    }

    /// One the relay kept, read back; a device still checks it with [`Announcement::signed_by`].
    pub fn from_wire(s: &str) -> Option<Announcement> {
        serde_json::from_slice(&B64.decode(s).ok()?).ok()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RowBody {
    pub room: String,
    pub epoch: u64,
    pub member: String,
    /// The device id the key is wrapped to.
    pub device: String,
    /// The epoch's key, wrapped to that device (`keywrap::wrap_device`).
    pub wrapped: String,
}

/// One epoch's key sealed to one device, signed by whoever wrapped it: the host, or (a K3
/// hand-over) a device of the same member.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeyRow {
    pub body: RowBody,
    pub signer: Signer,
    sig: String,
}

impl KeyRow {
    fn bytes(b: &RowBody) -> Vec<u8> {
        serde_json::to_vec(b).expect("a key row serializes")
    }

    /// As the relay keeps it (`room_keys`): the body's fields, who signed it and the signature.
    /// The signer is `host`, the host's Ed25519 key, for a row the host wrote, and the signing
    /// device's id for a K3 hand-over, which a reader looks up in the member's chain. The relay
    /// takes only base64url, so the wrap goes without its `devwrap.d1.` prefix.
    pub fn wire(&self, host: &str) -> serde_json::Value {
        let signer = match &self.signer {
            Signer::Host => host.to_string(),
            Signer::Device(id) => id.clone(),
        };
        let wrapped = (self.body.wrapped)
            .strip_prefix(crate::keywrap::DEVICE_WRAP)
            .unwrap_or(&self.body.wrapped);
        serde_json::json!({
            "epoch": self.body.epoch,
            "member": self.body.member,
            "device": self.body.device,
            "wrapped": wrapped,
            "signer": signer,
            "signature": self.sig,
        })
    }

    /// A row the relay kept, for `room`, read back: `host` is the pinned host key, which names a
    /// row the host signed. The signature is still the device's to check ([`DeviceKeys::take_row`]).
    pub fn from_wire(v: &serde_json::Value, room: &str, host: &str) -> Option<KeyRow> {
        let text = |k: &str| v[k].as_str().map(str::to_string);
        let signer = text("signer")?;
        Some(KeyRow {
            body: RowBody {
                room: room.into(),
                epoch: v["epoch"].as_u64()?,
                member: text("member")?,
                device: text("device")?,
                wrapped: format!("{}{}", crate::keywrap::DEVICE_WRAP, text("wrapped")?),
            },
            signer: if signer == host {
                Signer::Host
            } else if signer.len() == 22 {
                Signer::Device(signer)
            } else {
                // Neither the pinned host key nor a device id: a host key this device didn't pin.
                return None;
            },
            sig: text("signature")?,
        })
    }

    fn make(
        by: &DeviceKey,
        signer: Signer,
        key: &RoomKey,
        room: &str,
        member: &str,
        to: &DevicePublic,
    ) -> Result<KeyRow, String> {
        let kx: [u8; 32] = B64
            .decode(&to.kx)
            .ok()
            .and_then(|b| b.try_into().ok())
            .ok_or("not a device key")?;
        // The all-zero key, named here; `wrap_device` refuses every low-order key.
        if kx == [0u8; 32] {
            return Err("that key can't be used".into());
        }
        let body = RowBody {
            room: room.into(),
            epoch: key.epoch(),
            member: member.into(),
            device: to.id(),
            wrapped: crate::keywrap::wrap_device(key, &kx, room, member)?,
        };
        Ok(KeyRow {
            sig: by.sign(ROW, &Self::bytes(&body)),
            signer,
            body,
        })
    }

    /// A row a member's device writes for another of its member's devices (a K3 hand-over).
    pub fn by_device(
        me: &DeviceKey,
        key: &RoomKey,
        room: &str,
        member: &str,
        to: &DevicePublic,
    ) -> Result<KeyRow, String> {
        KeyRow::make(me, Signer::Device(me.id()), key, room, member, to)
    }
}

impl HostChains {
    /// Every device the host trusts now, with its member: countersigned, not held, not revoked,
    /// and not only by an addition that waits for the Keychain, on which nothing may rest yet.
    pub fn trusted_devices(&self) -> Vec<(String, DevicePublic)> {
        self.members
            .iter()
            .flat_map(|(member, mc)| {
                mc.devices
                    .iter()
                    .filter(|(_, r)| r.countersigned && !r.held && r.revoked.is_none())
                    .filter(|(id, _)| self.released_addition(mc, id).is_some())
                    .map(move |(_, r)| (member.clone(), r.public.clone()))
            })
            .collect()
    }

    /// The newest addition of device `id` that waits for nothing, since its last revocation.
    fn released_addition<'a>(&self, mc: &'a MemberChain, id: &str) -> Option<&'a Logged> {
        (mc.log.iter().rev())
            .take_while(|l| !l.revokes(id))
            .find(|l| {
                matches!(&l.counted, Counted::Add { device, .. } if device.id() == id)
                    && !self.waits(l.number)
            })
    }

    /// The countersigned addition of each of `devices` (member, device id) the host trusts.
    pub fn additions<V: Vault>(
        &self,
        host: &DeviceKey,
        numbers: &RoomNumbers<V>,
        devices: &[(String, String)],
    ) -> Result<Vec<Countersign>, Halt> {
        self.may_act(numbers)?;
        let trusted = self.trusted_devices().into_iter().map(|(m, d)| (m, d.id()));
        Ok(trusted
            .filter(|d| devices.contains(d))
            .filter_map(|d| {
                let l = self.released_addition(&self.members[&d.0], &d.1)?;
                Some(sign_countersign(host, self.body_of(host, &d.0, l)))
            })
            .collect())
    }

    /// The host's signed announcement of `key`'s epoch. `last_seq` is the last seq it accepted
    /// under the epoch before.
    pub fn announce<V: Vault>(
        &self,
        host: &DeviceKey,
        numbers: &RoomNumbers<V>,
        key: &RoomKey,
        last_seq: u64,
    ) -> Result<Announcement, Halt> {
        self.may_act(numbers)?;
        let body = AnnouncementBody {
            room: self.room.clone(),
            epoch: key.epoch(),
            fingerprint: fingerprint(key),
            last_seq,
            host: host.public().sign,
        };
        Ok(Announcement {
            sig: host.sign(ANNOUNCE, &Announcement::bytes(&body)),
            body,
        })
    }

    /// `key` sealed to every device the host trusts, for a key change.
    pub fn rows<V: Vault>(
        &self,
        host: &DeviceKey,
        numbers: &RoomNumbers<V>,
        key: &RoomKey,
    ) -> Result<Rows, Halt> {
        self.may_act(numbers)?;
        Ok(self.rows_to(host, key, self.trusted_devices()))
    }

    /// The rows for a device the host has just trusted (an Admit or a K4 code): the current
    /// epoch's only, the newest of `keys` (K6b). None for a device the host doesn't trust.
    pub fn rows_for_new<V: Vault>(
        &self,
        host: &DeviceKey,
        numbers: &RoomNumbers<V>,
        member: &str,
        device: &str,
        keys: &[RoomKey],
    ) -> Result<Rows, Halt> {
        self.may_act(numbers)?;
        let Some(current) = keys.iter().max_by_key(|k| k.epoch()) else {
            return Ok(Rows::default());
        };
        let to = self
            .trusted_devices()
            .into_iter()
            .filter(|(m, d)| m == member && d.id() == device)
            .collect();
        Ok(self.rows_to(host, current, to))
    }

    pub(crate) fn rows_to(
        &self,
        host: &DeviceKey,
        key: &RoomKey,
        to: Vec<(String, DevicePublic)>,
    ) -> Rows {
        let mut out = Rows::default();
        for (member, d) in to {
            match KeyRow::make(host, Signer::Host, key, &self.room, &member, &d) {
                Ok(row) => out.rows.push(row),
                Err(_) => out.missed.push((member, d.id())),
            }
        }
        out
    }
}

/// The rows a key change made, and the devices it couldn't wrap the key to (a key no device
/// has): a change with any missed isn't complete, and the caller says so.
#[derive(Debug, Default)]
#[must_use = "a key change with missed devices isn't complete"]
pub struct Rows {
    pub rows: Vec<KeyRow>,
    /// (member, device id).
    pub missed: Vec<(String, String)>,
}

/// Why a device didn't take a key row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RowRefusal {
    /// Another room's, member's or device's.
    NotMine,
    /// The host hasn't announced this epoch (yet): the row waits.
    NotAnnounced,
    BadSignature,
    /// Signed by a device the member's chain doesn't trust, or one that was revoked.
    UntrustedSigner,
    /// It doesn't open with this device's key.
    DoesNotOpen,
    /// The key in it isn't the one the host announced.
    WrongKey,
}

/// Why a device didn't open a frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Unread {
    /// Under an epoch newer than any key this device holds. The label is unauthenticated, so
    /// this changes nothing here: the caller reads the room's announcements from the relay, and a
    /// signed one for that epoch is what makes this device wait for its row.
    Newer(u64),
    /// Under an older epoch, after a newer one's frames began (or with no place in the room's
    /// order): a live frame under an old key.
    Late,
    /// An epoch this device was never given (K6b).
    NoKey,
    Seal(SealError),
}

/// One device's keys for one room it is a member of, and the announcements it has checked.
/// No Debug: it holds the room's keys.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceKeys {
    pub room: String,
    pub member: String,
    /// The host key this device pinned (K2a).
    pub host: String,
    keys: BTreeMap<u64, String>,
    announced: BTreeMap<u64, Announcement>,
    /// The newest epoch a signed announcement has named.
    heard: u64,
    /// Where the host's frames under each epoch begin: the lowest seq this device read one at.
    #[serde(default)]
    begun: BTreeMap<u64, u64>,
}

impl std::fmt::Debug for DeviceKeys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceKeys")
            .field("room", &self.room)
            .field("member", &self.member)
            .field("epochs", &self.keys.keys().collect::<Vec<_>>())
            .field("announced", &self.announced.keys().collect::<Vec<_>>())
            .field("heard", &self.heard)
            .finish()
    }
}

impl DeviceKeys {
    pub fn new(room: &str, member: &str, host: &str) -> DeviceKeys {
        DeviceKeys {
            room: room.into(),
            member: member.into(),
            host: host.into(),
            keys: BTreeMap::new(),
            announced: BTreeMap::new(),
            heard: 0,
            begun: BTreeMap::new(),
        }
    }

    /// The room's first key, as today's invite hands it over under its token. Epoch 0 predates
    /// announcements, so it is used without one.
    pub fn handed(&mut self, key: &RoomKey) -> bool {
        if key.epoch() != 0 {
            return false;
        }
        self.keys.insert(0, key.encode());
        true
    }

    /// Keep an announcement the pinned host signed for this room.
    pub fn announced(&mut self, a: &Announcement) -> bool {
        if a.body.room != self.room || !a.signed_by(&self.host) {
            return false;
        }
        self.heard = self.heard.max(a.body.epoch);
        self.announced.insert(a.body.epoch, a.clone());
        true
    }

    /// Open a key row meant for this device. `view` is this member's chain as the host
    /// countersigned it, for a row another of the member's devices signed.
    pub fn take_row(
        &mut self,
        me: &DeviceKey,
        view: &MemberView,
        row: &KeyRow,
    ) -> Result<u64, RowRefusal> {
        let b = &row.body;
        if b.room != self.room || b.member != self.member || b.device != me.id() {
            return Err(RowRefusal::NotMine);
        }
        let announced = self
            .announced
            .get(&b.epoch)
            .ok_or(RowRefusal::NotAnnounced)?;
        let signer = match &row.signer {
            Signer::Host => host_key(&self.host),
            Signer::Device(id) => {
                if view.room != self.room || view.member != self.member || view.host != self.host {
                    return Err(RowRefusal::UntrustedSigner);
                }
                view.accepted(id)
                    .cloned()
                    .ok_or(RowRefusal::UntrustedSigner)?
            }
        };
        if !signer.verify(ROW, &KeyRow::bytes(b), &row.sig) {
            return Err(RowRefusal::BadSignature);
        }
        let key = crate::keywrap::unwrap_device(
            me.kx_secret(),
            &b.wrapped,
            &self.room,
            &self.member,
            b.epoch,
        )
        .ok_or(RowRefusal::DoesNotOpen)?;
        if fingerprint(&key) != announced.body.fingerprint {
            return Err(RowRefusal::WrongKey);
        }
        self.keys.insert(b.epoch, key.encode());
        Ok(b.epoch)
    }

    /// Each key this device holds whose epoch the host announced, with that announcement, oldest
    /// first: what a K3 hand-over passes on. Epoch 0 without an announcement (a room not yet
    /// migrated) isn't among them, since another device couldn't check it.
    pub(super) fn announced_keys(&self) -> Vec<(RoomKey, Announcement)> {
        self.keys
            .keys()
            .filter_map(|&e| Some((self.key(e)?, self.announced.get(&e)?.clone())))
            .collect()
    }

    /// Every announcement this device kept, oldest first, whether or not it holds that epoch's
    /// key yet: a device told of a newer epoch stops sealing under the older one (K6a).
    pub(super) fn announcements(&self) -> Vec<Announcement> {
        self.announced.values().cloned().collect()
    }

    fn key(&self, epoch: u64) -> Option<RoomKey> {
        RoomKey::decode(self.keys.get(&epoch)?).map(|k| k.at(epoch))
    }

    /// The newest epoch this device may use: one it holds the key of and the host announced
    /// (epoch 0 needs no announcement).
    pub fn current(&self) -> Option<u64> {
        self.keys
            .keys()
            .rev()
            .find(|e| **e == 0 || self.announced.contains_key(e))
            .copied()
    }

    /// The key of [`DeviceKeys::current`].
    pub fn newest(&self) -> Option<RoomKey> {
        self.key(self.current()?)
    }

    /// It knows of a newer epoch than it can use, so it sends nothing.
    pub fn waiting(&self) -> bool {
        self.current().is_none_or(|c| self.heard > c)
    }

    /// The key to seal with, or [`WAITING`].
    pub fn sealing(&self) -> Result<RoomKey, &'static str> {
        match self.current() {
            Some(c) if !self.waiting() => self.key(c).ok_or(WAITING),
            _ => Err(WAITING),
        }
    }

    /// Open a frame sealed by `sender`. `seq` is its place in the room's order, None for a
    /// frame the relay doesn't store.
    pub fn open(
        &self,
        sender: Sender,
        kind: &str,
        body: &str,
        seq: Option<u64>,
    ) -> Result<(String, Vec<u8>), Unread> {
        self.reading(crate::seal::epoch_of(body).map_err(Unread::Seal)?, seq)?
            .open(sender, kind, &self.room, body)
            .map_err(Unread::Seal)
    }

    /// A frame of the host's under `epoch`, whose key this device holds, came at `seq`. The host
    /// never goes back to an older key, so after `seq` nothing under one is read. True when that
    /// is new. The label alone is enough: a false one only makes a relay's own frames go unread.
    pub fn begins(&mut self, epoch: u64, seq: u64) -> bool {
        let first = self.begun.get(&epoch).is_none_or(|&b| seq < b);
        if first {
            self.begun.insert(epoch, seq);
        }
        first
    }

    /// Whether what a frame under `epoch` asks for may be done, not only read: that takes the
    /// newest epoch the host has announced. Whoever held an older key can still seal under it.
    pub fn may_act_on(&self, epoch: u64) -> bool {
        !self.waiting() && self.current() == Some(epoch)
    }

    /// The key that opens a frame under `epoch` at `seq`, or why this device reads none there.
    pub fn reading(&self, epoch: u64, seq: Option<u64>) -> Result<RoomKey, Unread> {
        let current = self.current();
        // A body's epoch is the relay's to write until the body opens, so it isn't kept: the
        // caller reads the announcements, and only a signed one makes this device wait.
        if current.is_none_or(|c| epoch > c) {
            return Err(match current {
                None if epoch == 0 => Unread::NoKey,
                _ => Unread::Newer(epoch),
            });
        }
        let key = self.key(epoch).ok_or(Unread::NoKey)?;
        if current.is_some_and(|c| epoch < c) {
            let cutoff = self.announced.get(&(epoch + 1)).map(|a| a.body.last_seq);
            let accepted = |s: u64| cutoff.is_some_and(|cut| s <= cut);
            let before_newer = |s: u64| self.begun.range(epoch + 1..).all(|(_, &b)| s < b);
            if !seq.is_some_and(|s| accepted(s) || before_newer(s)) {
                return Err(Unread::Late);
            }
        }
        Ok(key)
    }
}

/// What the host does with a frame an invited person sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FromMember {
    /// Not under an older epoch: handle it as usual.
    Take,
    /// Under an epoch older than the host's current one, live or replayed: drop it, and when
    /// `answer`, send the member the current epoch's announcement, once per member per epoch.
    Drop { answer: bool },
}

/// K6a on the host: `told` keeps, per member, the newest epoch it answered them about.
/// `can_answer` says whether the host holds the current epoch's announcement to send: a member
/// counts as told only once it went.
pub fn from_member(
    current: u64,
    told: &mut BTreeMap<String, u64>,
    member: &str,
    body: &str,
    can_answer: bool,
) -> FromMember {
    match crate::seal::epoch_of(body) {
        Ok(e) if e < current => {
            let answer = can_answer && told.get(member).is_none_or(|t| *t < current);
            if answer {
                told.insert(member.into(), current);
            }
            FromMember::Drop { answer }
        }
        _ => FromMember::Take,
    }
}

#[cfg(test)]
mod tests;
