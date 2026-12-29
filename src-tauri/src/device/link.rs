//! Link a device (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, K3): a
//! member's old Mac hands a new Mac of the same person every announced room key it holds, with
//! no host.
//!
//! Both Macs first run the code exchange ([`super::code`]) and the person confirms that the
//! codes match. Then, for each room where the person is an invited member (never one the old Mac
//! hosts), the old Mac signs a [`HandOver`] with the key the code covered: the host's key it
//! pinned, the member's chain id, the host's countersignatures of the chain as it holds them, the
//! host's announcements (every one it kept, so the new Mac also learns of an epoch whose key is
//! still on its way), each announced key it holds wrapped to the new Mac as a key row (K5, K6b),
//! and its statement adding the new Mac to the chain (K2). The new Mac opens a hand-over
//! only when that same key signed it, rebuilds the chain from the host's countersignatures, and
//! takes every row. The host countersigns the statement when it comes, and adds a row of its own.

use super::code::Compared;
use super::epochs::{Announcement, DeviceKeys, KeyRow, RowRefusal, Rows};
use super::numbers::{Changed, Halt, RoomNumbers};
use super::{
    Accepted, Body, Claim, Countersign, DeviceKey, DevicePublic, HostChains, MemberView, Refusal,
    Signer, Statement, Vault,
};
use crate::seal::RoomKey;
use serde::{Deserialize, Serialize};

pub mod new;
pub mod old;
pub mod rooms;
pub mod screen;
pub mod transfer;

/// The signature covers every field of [`HandBody`] as this build writes them, so a build that
/// knows one field more or less refuses the hand-over. Once a release has sent one, any change to
/// the fields takes the next number here: the two Macs then need the same version of Yoke.
const HAND_OVER: &[u8] = b"yoke-link-handover-v1\0";

/// What the two Macs' exchange is for, in the code and its commitment: one person, by Clerk id,
/// whose mismatches are also counted under that id.
pub fn context(user: &str) -> String {
    format!("yoke-link\0{user}")
}

/// Why a hand-over wasn't made or wasn't opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkRefusal {
    /// The old Mac hosts this room: the host's own second Mac is out of scope.
    Hosted,
    /// The keys aren't the ones the person's code covered.
    NotCompared,
    /// The room's member isn't the person the exchange was for: a Mac keeps the rooms of each
    /// account that joined some on it.
    OtherPerson,
    /// The new Mac is revoked in this chain, or being revoked: it would get back the keys made
    /// to keep it out.
    Revoked,
    /// Not signed by the old Mac's key the code covered.
    BadSignature,
    /// The old Mac isn't a device its member's chain trusts, by the host's countersignatures.
    NotTrusted,
    /// A countersignature the host didn't sign, or for another chain.
    BadChain,
    /// An announcement the pinned host didn't sign, or for another room.
    BadAnnouncement,
    /// A row that didn't open.
    Row(RowRefusal),
    /// No key to hand over: nothing announced yet.
    NoKeys,
    /// The statement doesn't add this Mac, signed by the old one, to this chain.
    BadStatement,
    /// A key that couldn't be wrapped to the new Mac's keys.
    Wrap(String),
}

/// One room, as the old Mac holds it.
pub struct Held<'a> {
    pub view: &'a MemberView,
    pub keys: &'a DeviceKeys,
    /// The host's countersignatures of this member's chain, in the order applied to `view`.
    pub chain: &'a [Countersign],
    /// The revocations noted in `view` that still wait for the host, as they were signed.
    pub waiting: &'a [Statement],
    pub hosted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandBody {
    /// The code both screens showed: a hand-over from another exchange of the same two Macs
    /// isn't taken.
    pub code: String,
    pub room: String,
    pub member: String,
    pub chain: String,
    /// The host's Ed25519 key, which the new Mac pins (K2a).
    pub host: String,
    pub old: DevicePublic,
    pub new: DevicePublic,
    pub countersigns: Vec<Countersign>,
    pub announcements: Vec<Announcement>,
    pub rows: Vec<KeyRow>,
    /// Revocations that still wait for the host: the new Mac takes nothing from their targets
    /// either, and hands them no key.
    pub waiting: Vec<Statement>,
    pub statement: Statement,
}

/// One room's keys for the new Mac, signed by the old one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandOver {
    pub body: HandBody,
    sig: String,
}

/// What the new Mac keeps from a hand-over it opened.
#[derive(Debug)]
pub struct Opened {
    pub view: MemberView,
    pub keys: DeviceKeys,
    /// The countersignatures `view` was built from, to hand on again.
    pub chain: Vec<Countersign>,
    /// The revocations `view` refuses a device for while they wait for the host.
    pub waiting: Vec<Statement>,
    /// For the host, which countersigns it: until then the member's other Macs don't trust
    /// this one.
    pub statement: Statement,
}

fn bytes(b: &HandBody) -> Vec<u8> {
    serde_json::to_vec(b).expect("a hand-over serializes")
}

impl HandOver {
    /// The old Mac's hand-over of one room to the device the person confirmed (`to.new`). `me`
    /// must be the key the code covered (`to.other`). `name` is the new Mac's, as the person
    /// gives it.
    pub fn make(
        me: &DeviceKey,
        to: &Compared,
        room: Held<'_>,
        name: &str,
        now: u64,
    ) -> Result<HandOver, LinkRefusal> {
        if room.hosted {
            return Err(LinkRefusal::Hosted);
        }
        if to.other != me.public() || !to.new.is_valid() {
            return Err(LinkRefusal::NotCompared);
        }
        let (view, keys) = (room.view, room.keys);
        if to.context != context(&view.member) {
            return Err(LinkRefusal::OtherPerson);
        }
        if view.room != keys.room || view.member != keys.member || view.host != keys.host {
            return Err(LinkRefusal::BadChain);
        }
        if view.refuses(&to.new.id()) {
            return Err(LinkRefusal::Revoked);
        }
        if view.accepted(&me.id()).is_none() {
            return Err(LinkRefusal::NotTrusted);
        }
        let held = keys.announced_keys();
        if held.is_empty() {
            return Err(LinkRefusal::NoKeys);
        }
        let rows = held
            .iter()
            .map(|(k, _)| KeyRow::by_device(me, k, &view.room, &view.member, &to.new))
            .collect::<Result<Vec<_>, _>>()
            .map_err(LinkRefusal::Wrap)?;
        let statement = Statement::sign(
            me,
            Body {
                room: view.room.clone(),
                member: view.member.clone(),
                chain: view.chain.clone(),
                claim: Claim::Add {
                    device: to.new.clone(),
                    name: name.into(),
                    added_at: now,
                },
            },
        );
        let body = HandBody {
            code: to.code.clone(),
            room: view.room.clone(),
            member: view.member.clone(),
            chain: view.chain.clone(),
            host: view.host.clone(),
            old: me.public(),
            new: to.new.clone(),
            countersigns: room.chain.to_vec(),
            announcements: keys.announcements(),
            rows,
            waiting: room.waiting.to_vec(),
            statement,
        };
        Ok(HandOver {
            sig: me.sign(HAND_OVER, &bytes(&body)),
            body,
        })
    }

    /// Every room the old Mac can hand over, each by its room id: each one it hosts, or that
    /// another account joined on it, is left out.
    pub fn all<'a>(
        me: &DeviceKey,
        to: &Compared,
        rooms: impl IntoIterator<Item = Held<'a>>,
        name: &str,
        now: u64,
    ) -> Vec<(String, Result<HandOver, LinkRefusal>)> {
        rooms
            .into_iter()
            .filter(|r| !r.hosted && to.context == context(&r.view.member))
            .map(|r| (r.view.room.clone(), HandOver::make(me, to, r, name, now)))
            .collect()
    }

    /// The new Mac opens a hand-over: only one signed by the key its confirmed code covered, for
    /// this Mac, whose chain, announcements and rows all check out. What it gives is built from
    /// the hand-over alone: a caller that already holds this room's chain id and host key keeps
    /// them, and takes no hand-over that names others (K2a).
    pub fn open(&self, me: &DeviceKey, compared: &Compared) -> Result<Opened, LinkRefusal> {
        let b = &self.body;
        let ours = b.code == compared.code && b.new == compared.new && b.old == compared.other;
        if compared.new != me.public() || !ours {
            return Err(LinkRefusal::NotCompared);
        }
        if compared.context != context(&b.member) {
            return Err(LinkRefusal::OtherPerson);
        }
        if !compared.other.verify(HAND_OVER, &bytes(b), &self.sig) {
            return Err(LinkRefusal::BadSignature);
        }
        let mut view = MemberView::pin(&b.room, &b.member, &b.chain, &b.host);
        for c in &b.countersigns {
            view.apply(c).map_err(|_| LinkRefusal::BadChain)?;
        }
        let mut waiting = b.waiting.clone();
        waiting.retain(|s| view.note_revocation(s));
        let old = compared.other.id();
        if view.accepted(&old) != Some(&compared.other) {
            return Err(LinkRefusal::NotTrusted);
        }
        if view.refuses(&me.id()) {
            return Err(LinkRefusal::Revoked);
        }
        let mut keys = DeviceKeys::new(&b.room, &b.member, &b.host);
        for a in &b.announcements {
            if !keys.announced(a) {
                return Err(LinkRefusal::BadAnnouncement);
            }
        }
        for row in &b.rows {
            if row.signer != Signer::Device(old.clone()) {
                return Err(LinkRefusal::Row(RowRefusal::UntrustedSigner));
            }
            keys.take_row(me, &view, row).map_err(LinkRefusal::Row)?;
        }
        if keys.current().is_none() {
            return Err(LinkRefusal::NoKeys);
        }
        let s = &b.statement;
        let adds_me = matches!(&s.body.claim, Claim::Add { device, .. } if *device == compared.new);
        let ok = adds_me
            && s.signer == Signer::Device(old)
            && s.body.room == b.room
            && s.body.member == b.member
            && s.body.chain == b.chain
            && s.verify(&compared.other);
        if !ok {
            return Err(LinkRefusal::BadStatement);
        }
        Ok(Opened {
            view,
            keys,
            chain: b.countersigns.clone(),
            waiting,
            statement: s.clone(),
        })
    }
}

/// What the host did with a linked Mac's statement. `changed` is always there once the change
/// is made, with what it released to send.
#[derive(Debug)]
pub struct Linked {
    pub changed: Changed<Accepted>,
    /// The host's own row for the new Mac, of the current epoch. Empty while the change waits for
    /// the Keychain or the statement is held: the caller asks [`HostChains::rows_for_new`] for
    /// each device a later release adds, as it does for a Mac that waited from before when this
    /// change released it too. An error if the Keychain couldn't be read for it.
    pub rows: Result<Rows, Halt>,
}

impl HostChains {
    /// The host takes a statement a member's old Mac signed for a new one (K3): checked and
    /// stored as a trust change (chunk 1a), then countersigned, and the new Mac gets a row of
    /// the current epoch from `keys`. A statement the chain refuses changes nothing. One it took
    /// before changes nothing either, and what the host sends for it is made again.
    pub fn link<V: Vault>(
        &mut self,
        host: &DeviceKey,
        numbers: &RoomNumbers<V>,
        save: impl FnMut(&HostChains) -> Result<(), String>,
        now: u64,
        s: Statement,
        keys: &[RoomKey],
    ) -> Result<Linked, Result<Halt, Refusal>> {
        let Claim::Add { device, .. } = &s.body.claim else {
            return Err(Err(Refusal::UnknownTarget));
        };
        let (member, device) = (s.body.member.clone(), device.id());
        self.may_act(numbers).map_err(Ok)?;
        // Checked on a copy first, so a refused statement raises no room number, and nor does one
        // that changes nothing, such as a held statement delivered again.
        let mut dry = self.clone();
        let value = dry.accept(host, s.clone()).map_err(Err)?;
        let changed = if dry == *self {
            let released = match &value {
                Accepted::Countersigned(c) if c.is_signed() => vec![c.clone()],
                _ => Vec::new(),
            };
            Changed {
                value,
                released,
                keychain_error: None,
            }
        } else {
            let changed = self.change(host, numbers, save, now, |h, host| h.accept(host, s));
            let changed = changed.map_err(Ok)?;
            Changed {
                value: changed.value.map_err(Err)?,
                released: changed.released,
                keychain_error: changed.keychain_error,
            }
        };
        let rows = match (&changed.value, &changed.keychain_error) {
            (Accepted::Countersigned(_), None) => {
                self.rows_for_new(host, numbers, &member, &device, keys)
            }
            _ => Ok(Rows::default()),
        };
        Ok(Linked { changed, rows })
    }
}

#[cfg(test)]
mod tests;
