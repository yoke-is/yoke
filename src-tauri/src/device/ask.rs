//! A device ask (docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, K4): a
//! member's device that no other device of theirs can vouch for asks the host for the room key.
//!
//! The device and the host's app run the code exchange ([`super::code`]) in unsealed `devask`
//! frames. The host types the code the member reads out to them; only then does the host's app
//! trust the device and sign it a [`KeysFromHost`]: the countersignature that adds the device to
//! the member's chain, the announcement of the room's current epoch, and that epoch's key wrapped
//! to the device. The device opens one only after its member pressed "The owner sees this code",
//! and only when the key that code covered signed it, so neither a relay nor anyone it answers as
//! can hand the device a key or a host key to pin.

use super::code::{Answer, Commit, Compared, Mismatches, Newcomer, Refused, Reveal, Shown};
use super::epochs::{Announcement, DeviceKeys, KeyRow, RowRefusal};
use super::{Countersign, DeviceKey, DevicePublic, MemberView, B64};
use base64::Engine;
use serde::{Deserialize, Serialize};

/// Whether the app asks for a device and takes asks. Off until the host's app checks who may
/// ask (chunk 4c): the host refuses every ask, and no one is offered to send one.
pub const ON: bool = false;

/// The frame type both sides send.
pub const KIND: &str = "devask";
/// A device name's longest form in a frame, in bytes: the relay takes no longer one.
const NAME_MAX: usize = 64;
/// Hand-overs kept until the member confirms the code: a relay can send any number.
const KEPT_MAX: usize = 4;

const FROM_HOST: &[u8] = b"yoke-host-handover-v1\0";

/// What the exchange is for, in the code and its commitment: this member in this room.
pub fn context(room: &str, member: &str) -> String {
    format!("yoke-device-ask\0{room}\0{member}")
}

/// What an asking device sends. The relay takes these two shapes only (`DEVICE_ASK` in
/// relay/src/room.ts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FromDevice {
    Commit(Commit),
    /// Sent once the host answered `commit`. The name is what the host's list shows; nothing
    /// checks it.
    Reveal {
        commit: String,
        reveal: Reveal,
        name: String,
    },
}

impl FromDevice {
    pub fn body(&self) -> String {
        match self {
            FromDevice::Commit(c) => format!("devask.d1.commit.{}", c.commit),
            FromDevice::Reveal {
                commit,
                reveal,
                name,
            } => {
                let mut end = name.len().min(NAME_MAX);
                while !name.is_char_boundary(end) {
                    end -= 1;
                }
                format!(
                    "devask.d1.reveal.{commit}.{}.{}.{}.{}",
                    reveal.keys.sign,
                    reveal.keys.kx,
                    reveal.nonce,
                    B64.encode(&name[..end])
                )
            }
        }
    }

    pub fn parse(body: &str) -> Option<FromDevice> {
        let parts: Vec<&str> = body.strip_prefix("devask.d1.")?.split('.').collect();
        match parts[..] {
            ["commit", commit] => Some(FromDevice::Commit(Commit {
                commit: commit.into(),
            })),
            ["reveal", commit, sign, kx, nonce, name] => Some(FromDevice::Reveal {
                commit: commit.into(),
                reveal: Reveal {
                    keys: DevicePublic {
                        sign: sign.into(),
                        kx: kx.into(),
                    },
                    nonce: nonce.into(),
                },
                name: String::from_utf8(B64.decode(name).ok()?).ok()?,
            }),
            _ => None,
        }
    }
}

/// What the host's app sends the asking member, naming the commit it is about, since each of the
/// member's connected devices gets it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "say")]
pub enum FromHost {
    Answer {
        commit: String,
        answer: Answer,
    },
    Keys {
        commit: String,
        keys: Box<KeysFromHost>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeysBody {
    /// The code the host typed: a hand-over from another exchange isn't taken.
    pub code: String,
    pub room: String,
    pub member: String,
    pub host: DevicePublic,
    pub device: DevicePublic,
    /// Adds the device to the member's chain, whose id and generation it carries.
    pub added: Countersign,
    pub announcement: Announcement,
    /// The current epoch's key only (K6b).
    pub row: KeyRow,
}

/// What an admitted device needs to read the room, signed by the host's device key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeysFromHost {
    pub body: KeysBody,
    sig: String,
}

/// Why a device didn't take a hand-over.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotTaken {
    /// For another code, device, room or member than the one its member confirmed.
    NotCompared,
    /// Not signed by the host key the code covered.
    BadSignature,
    /// The countersignature doesn't add this device, by that host key.
    BadChain,
    BadAnnouncement,
    Row(RowRefusal),
}

/// A device's place in a room: its member's chain and its keys, under the host key it pinned.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Seat {
    pub view: MemberView,
    pub keys: DeviceKeys,
    /// The countersignatures `view` was built from, for a hand-over to another Mac (K3).
    pub chain: Vec<Countersign>,
}

fn bytes(b: &KeysBody) -> Vec<u8> {
    serde_json::to_vec(b).expect("a hand-over serializes")
}

impl KeysFromHost {
    pub fn sign(host: &DeviceKey, body: KeysBody) -> KeysFromHost {
        KeysFromHost {
            sig: host.sign(FROM_HOST, &bytes(&body)),
            body,
        }
    }

    /// The device's checks, in order: the hand-over is for the code its member confirmed, the
    /// key that code covered signed it, and only then its chain, announcement and row.
    pub fn open(
        &self,
        me: &DeviceKey,
        compared: &Compared,
        room: &str,
        member: &str,
    ) -> Result<Seat, NotTaken> {
        let b = &self.body;
        let ours = compared.context == context(room, member)
            && compared.new == me.public()
            && b.device == compared.new
            && b.host == compared.other
            && b.code == compared.code
            && b.room == room
            && b.member == member;
        if !ours {
            return Err(NotTaken::NotCompared);
        }
        if !compared.other.verify(FROM_HOST, &bytes(b), &self.sig) {
            return Err(NotTaken::BadSignature);
        }
        let mut view = MemberView::pin(room, member, &b.added.body.chain, &compared.other.sign);
        view.apply(&b.added).map_err(|_| NotTaken::BadChain)?;
        if view.accepted(&me.id()) != Some(&compared.new) {
            return Err(NotTaken::BadChain);
        }
        let mut keys = DeviceKeys::new(room, member, &compared.other.sign);
        if !keys.announced(&b.announcement) {
            return Err(NotTaken::BadAnnouncement);
        }
        keys.take_row(me, &view, &b.row).map_err(NotTaken::Row)?;
        Ok(Seat {
            view,
            keys,
            chain: vec![b.added.clone()],
        })
    }
}

enum Stage {
    Asked(Newcomer),
    /// The code is on this screen.
    Shown(Shown),
    /// The member pressed "The owner sees this code".
    Confirmed(Compared),
}

/// The asking device's side, from its commit to the hand-over. Kept in memory only: after a quit
/// the member asks again. No Debug: it holds the nonce.
pub struct Asking {
    room: String,
    member: String,
    name: String,
    commit: String,
    /// None only while a step replaces it.
    stage: Option<Stage>,
    /// Hand-overs that came before the member confirmed: not read until they do.
    unread: Vec<KeysFromHost>,
}

impl Asking {
    /// Starts an ask, with the body of its first frame. `name` is what the host's list calls
    /// this device.
    pub fn start(room: &str, member: &str, me: &DeviceKey, name: &str) -> (Asking, String) {
        let (newcomer, commit) = Newcomer::start(&context(room, member), me.public());
        let asking = Asking {
            room: room.into(),
            member: member.into(),
            name: name.into(),
            commit: commit.commit.clone(),
            stage: Some(Stage::Asked(newcomer)),
            unread: Vec::new(),
        };
        (asking, FromDevice::Commit(commit).body())
    }

    /// Takes one of the host's frames: the reveal to send for its answer, if this was it. A
    /// second answer changes nothing, and a hand-over waits for [`Asking::seat`].
    pub fn take(&mut self, said: FromHost) -> Result<Option<String>, Refused> {
        match said {
            FromHost::Answer { commit, answer } if commit == self.commit => {
                let newcomer = match self.stage.take() {
                    Some(Stage::Asked(n)) => n,
                    other => {
                        self.stage = other;
                        return Ok(None);
                    }
                };
                // A failure leaves no stage: this ask is over.
                let (reveal, shown) = newcomer.answered(&answer, &self.member)?;
                self.stage = Some(Stage::Shown(shown));
                let body = FromDevice::Reveal {
                    commit,
                    reveal,
                    name: self.name.clone(),
                };
                Ok(Some(body.body()))
            }
            FromHost::Keys { commit, keys } if commit == self.commit => {
                if self.unread.len() == KEPT_MAX {
                    self.unread.remove(0);
                }
                self.unread.push(*keys);
                Ok(None)
            }
            _ => Ok(None),
        }
    }

    /// The code to read to the host, once there is one.
    pub fn code(&self) -> Option<&str> {
        match self.stage.as_ref()? {
            Stage::Asked(_) => None,
            Stage::Shown(s) => Some(s.code()),
            Stage::Confirmed(c) => Some(&c.code),
        }
    }

    pub fn confirmed(&self) -> bool {
        matches!(self.stage, Some(Stage::Confirmed(_)))
    }

    /// The ask can't go on: the member starts another.
    pub fn over(&self) -> bool {
        self.stage.is_none()
    }

    /// The member pressed "The owner sees this code".
    pub fn confirm(&mut self) {
        self.stage = match self.stage.take() {
            // The host's side counts mismatches (§4), so this one starts empty.
            Some(Stage::Shown(s)) => s
                .confirmed(&Mismatches::default(), 0)
                .ok()
                .map(Stage::Confirmed),
            other => other,
        };
    }

    /// This device's place in the room, once its member confirmed the code and a hand-over that
    /// passes every check came. One that doesn't is dropped, and the real one can still come.
    pub fn seat(&mut self, me: &DeviceKey) -> Option<Seat> {
        let Some(Stage::Confirmed(compared)) = &self.stage else {
            return None;
        };
        for keys in std::mem::take(&mut self.unread) {
            match keys.open(me, compared, &self.room, &self.member) {
                Ok(seat) => return Some(seat),
                Err(e) => eprintln!("yoke: refused a room key for this device: {e:?}"),
            }
        }
        None
    }
}

#[cfg(test)]
mod tests;
