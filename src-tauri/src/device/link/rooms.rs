//! The rooms this Mac holds device keys for, one private file each
//! (`linked-rooms/<account>/<room>.json`): what an old Mac hands over and a new Mac keeps (K3).
//! A room this Mac hosts is never one of them. Each file is written whole or not at all, so a
//! project is held complete or as it was before.

use super::Opened;
use crate::device::epochs::DeviceKeys;
use crate::device::{Claim, Countersign, MemberView, Statement, B64};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

/// One room, as this Mac holds it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedRoom {
    pub relay: String,
    pub view: MemberView,
    pub keys: DeviceKeys,
    /// The host's countersignatures `view` was built from, in order.
    pub chain: Vec<Countersign>,
    /// Revocations that still wait for the host.
    pub waiting: Vec<Statement>,
    /// The old Mac's statement adding this one, until the room's relay has it for the host.
    pub add: Option<Statement>,
}

/// Why a hand-over that checks out wasn't kept.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotKept {
    /// This Mac holds the room under another chain id or host key, or knows that either Mac was
    /// removed from it, or the hand-over is another person's.
    Differs,
    /// The file couldn't be read or written.
    Disk,
}

impl LinkedRoom {
    /// Takes the member's chain as the room's relay has it: each countersignature and waiting
    /// revocation that checks out. A row's `revoked` is one of those, signed, and nothing by itself.
    /// `to` is the device a hand-over is for.
    pub fn heard(&mut self, rows: &Value, to: &str) {
        let mut counted = Vec::new();
        let mut waiting = Vec::new();
        for r in rows.as_array().into_iter().flatten() {
            counted.extend(added(r));
            let pending = r["pending"].as_array().into_iter().flatten();
            for text in pending.chain([&r["revoked"]]).filter_map(Value::as_str) {
                let bytes = B64.decode(text).unwrap_or_default();
                if let Ok(c) = serde_json::from_slice::<Countersign>(&bytes) {
                    counted.push(c);
                } else if let Ok(s) = serde_json::from_slice::<Statement>(&bytes) {
                    waiting.push(s);
                }
            }
        }
        counted.sort_by_key(|c| (c.body.generation, c.body.number));
        self.take(&counted, &waiting, to);
    }

    /// A revocation of `to` by any device the chain trusts counts, whatever else waits (§12).
    fn take(&mut self, counted: &[Countersign], waiting: &[Statement], to: &str) {
        for c in counted {
            if !self.chain.contains(c) && self.view.apply(c).is_ok() {
                self.chain.push(c.clone());
            }
        }
        for s in waiting {
            let of_to = matches!(&s.body.claim, Claim::Revoke { target, .. } if target == to);
            let noted = if of_to {
                self.view.note_chain_revocation(s)
            } else {
                self.view.note_revocation(s)
            };
            if noted && !self.waiting.contains(s) {
                self.waiting.push(s.clone());
            }
        }
        let view = &self.view;
        self.waiting
            .retain(|s| view.refused.contains_key(&s.hash()));
    }
}

/// The countersigned addition in a chain row the host wrote.
fn added(row: &Value) -> Option<Countersign> {
    let body = B64.decode(row["statement"].as_str()?).ok()?;
    Some(Countersign {
        body: serde_json::from_slice(&body).ok()?,
        sig: row["signature"].as_str()?.into(),
    })
}

/// A device's own statement adding another, as a row of the room's `/chain`.
pub fn addition_row(s: &Statement) -> Option<Value> {
    let Claim::Add { device, .. } = &s.body.claim else {
        return None;
    };
    Some(serde_json::json!({
        "member": s.body.member,
        "device": device.id(),
        "statement": B64.encode(serde_json::to_vec(&s.body).ok()?),
        "signature": s.sig,
        "signer": s.signer_id()?,
        "revoked": null,
    }))
}

/// Held from a room's read to its write, so no change is made on an older copy and lost.
static CHANGING: Mutex<()> = Mutex::new(());

fn changing() -> MutexGuard<'static, ()> {
    CHANGING.lock().unwrap_or_else(|e| e.into_inner())
}

/// One account's rooms on this Mac.
pub struct LinkedRooms {
    dir: PathBuf,
    user: String,
}

/// Safe as a file name, as every room and account id is.
pub fn plain(id: &str) -> bool {
    let ok = |b: u8| b.is_ascii_alphanumeric() || b == b'_' || b == b'-';
    (1..=128).contains(&id.len()) && id.bytes().all(ok)
}

impl LinkedRooms {
    /// `data` is the app's data folder, and `user` the signed-in person's Clerk id.
    pub fn new(data: &Path, user: &str) -> io::Result<LinkedRooms> {
        if !plain(user) {
            return Err(io::Error::other("not an account id"));
        }
        Ok(LinkedRooms {
            dir: data.join("linked-rooms").join(user),
            user: user.into(),
        })
    }

    pub fn user(&self) -> &str {
        &self.user
    }

    fn path(&self, room: &str) -> io::Result<PathBuf> {
        if !plain(room) {
            return Err(io::Error::other("not a room id"));
        }
        Ok(self.dir.join(format!("{room}.json")))
    }

    /// Every room's id, in order, one whose file can't be read included.
    pub fn ids(&self) -> io::Result<Vec<String>> {
        let files = match std::fs::read_dir(&self.dir) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            files => files?,
        };
        let mut ids = Vec::new();
        for f in files {
            let name = f?.file_name();
            let id = name.to_str().and_then(|n| n.strip_suffix(".json"));
            ids.extend(id.filter(|id| plain(id)).map(str::to_string));
        }
        ids.sort();
        Ok(ids)
    }

    /// `None` when this Mac doesn't hold the room.
    pub fn load(&self, room: &str) -> io::Result<Option<LinkedRoom>> {
        let bytes = match std::fs::read(self.path(room)?) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            bytes => bytes?,
        };
        let held: LinkedRoom = serde_json::from_slice(&bytes).map_err(io::Error::other)?;
        if held.view.room != room || held.view.member != self.user {
            return Err(io::Error::other("another room's file"));
        }
        Ok(Some(held))
    }

    pub fn save(&self, held: &LinkedRoom) -> io::Result<()> {
        let _changing = changing();
        self.write(held)
    }

    /// The room once it has taken its chain as the relay has it ([`LinkedRoom::heard`]).
    pub fn heard(&self, room: &str, rows: &Value, to: &str) -> io::Result<Option<LinkedRoom>> {
        let _changing = changing();
        let Some(before) = self.load(room)? else {
            return Ok(None);
        };
        let mut held = before.clone();
        held.heard(rows, to);
        if held != before {
            // Not saved, it is read again before the next hand-over.
            let _ = self.write(&held);
        }
        Ok(Some(held))
    }

    /// The room's relay has `s`, so it needn't be posted again.
    pub fn posted(&self, s: &Statement) {
        let _changing = changing();
        if let Ok(Some(mut held)) = self.load(&s.body.room) {
            if held.add.as_ref() == Some(s) {
                held.add = None;
                // Not saved, it is posted once more, which changes nothing there.
                let _ = self.write(&held);
            }
        }
    }

    fn write(&self, held: &LinkedRoom) -> io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        let path = self.path(&held.view.room)?;
        let bytes = serde_json::to_vec(held).map_err(io::Error::other)?;
        std::fs::create_dir_all(&self.dir)?;
        let tmp = path.with_extension("tmp");
        let written = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .and_then(|mut f| f.write_all(&bytes).and_then(|()| f.sync_all()))
            .and_then(|()| std::fs::rename(&tmp, &path));
        if written.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        written
    }

    /// Keeps a hand-over this Mac has checked, in one write. A room already held keeps its chain
    /// id, host key and keys, and gains only what it lacks (K2a).
    pub fn keep(&self, relay: &str, o: Opened, old: &str, me: &str) -> Result<(), NotKept> {
        if o.view.member != self.user {
            return Err(NotKept::Differs);
        }
        let _changing = changing();
        let held = self.load(&o.view.room).map_err(|_| NotKept::Disk)?;
        let mut room = match held {
            None => LinkedRoom {
                relay: relay.into(),
                view: o.view,
                keys: o.keys,
                chain: o.chain,
                waiting: o.waiting,
                add: None,
            },
            Some(mut held) => {
                if held.view.chain != o.view.chain
                    || held.view.host != o.view.host
                    || held.keys.host != o.keys.host
                {
                    return Err(NotKept::Differs);
                }
                held.take(&o.chain, &o.waiting, me);
                if held.view.refuses(old) || held.view.refuses(me) {
                    return Err(NotKept::Differs);
                }
                held.keys.add_missing(&o.keys);
                held
            }
        };
        if !room.view.trusts(me) {
            room.add = Some(o.statement);
        }
        self.write(&room).map_err(|_| NotKept::Disk)
    }
}
