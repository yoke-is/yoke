//! Room numbers in the Keychain (K2a): a room file restored from a backup, or copied over, must
//! not bring back trust the host has since taken away.
//!
//! Each room file keeps a number that every trust change raises by one in the same write. A
//! second Keychain item, `is.yoke.app.device.rooms` (never the one holding the device key), keeps
//! the highest number this Mac has written for each room it hosts. Only once both hold the change
//! does the host countersign what rests on it. A room whose file is behind the Keychain, or gone
//! while the Keychain has a number for it, is out of step: the host acts in it no more.
//!
//! A change that adds trust waits in the file until the Keychain has its number; one that takes
//! trust away goes ahead and the Keychain write is retried every minute and at launch.

use super::{
    sign_countersign, Counted, CounterBody, Countersign, DeviceKey, HostChains, Logged, Vault,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Mutex;

/// The Keychain service of the room numbers.
pub const SERVICE: &str = "is.yoke.app.device.rooms";
/// The same in development builds.
pub const DEV_SERVICE: &str = "is.yoke.app.dev.device.rooms";
/// How often a Keychain write that failed after a removal is tried again.
pub const RETRY_SECS: u64 = 60;

/// Why the host can't act in a room.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Halt {
    /// The room file is older than this Mac's Keychain: only Stop sharing is left.
    OutOfStep,
    /// The Keychain item exists but can't be read: nothing hosted acts until it can.
    Locked(String),
    /// The room file couldn't be written; nothing changed.
    NotSaved(String),
    /// The Keychain couldn't be written; what adds trust still waits.
    Keychain(String),
}

/// What the project shows when the Keychain can't be read: not the Stop sharing message, since
/// unlocking it is all that's needed.
pub const UNLOCK: &str = "Unlock your Keychain to keep sharing this project";
/// What the project shows, with Try again, when the Keychain couldn't be written.
pub const KEYCHAIN_NOT_SAVED: &str = "Couldn't save this change to the Keychain";
/// What a room out of step shows; Stop sharing is all it allows.
pub const OUT_OF_STEP: &str =
    "This project's sharing record is older than this Mac's. Stop sharing, then share it again.";
/// What the project shows when its room file couldn't be written.
pub const FILE_NOT_SAVED: &str = "Couldn't save this change to the project's sharing record";

impl Halt {
    /// The words the project shows. The Keychain's and the file system's own errors stay in the
    /// log: they carry codes and paths, not what to do.
    pub fn message(&self) -> &'static str {
        match self {
            Halt::OutOfStep => OUT_OF_STEP,
            Halt::Locked(_) => UNLOCK,
            Halt::NotSaved(_) => FILE_NOT_SAVED,
            Halt::Keychain(_) => KEYCHAIN_NOT_SAVED,
        }
    }

    /// Whether the message comes with Try again: a write that failed may work next time.
    pub fn try_again(&self) -> bool {
        matches!(self, Halt::NotSaved(_) | Halt::Keychain(_))
    }
}

/// The Keychain item of every hosted room's number, read and written under one lock.
pub struct RoomNumbers<V: Vault> {
    vault: V,
    lock: Mutex<()>,
}

impl<V: Vault> RoomNumbers<V> {
    pub fn new(vault: V) -> RoomNumbers<V> {
        RoomNumbers {
            vault,
            lock: Mutex::new(()),
        }
    }

    /// Every room's number; an item that exists but can't be read is an error.
    pub fn read(&self) -> Result<BTreeMap<String, u64>, String> {
        match self.vault.get()? {
            None => Ok(BTreeMap::new()),
            Some(b) => serde_json::from_slice(&b)
                .map_err(|_| "this Mac's sharing numbers in the Keychain are unreadable".into()),
        }
    }

    fn update(&self, f: impl FnOnce(&mut BTreeMap<String, u64>) -> bool) -> Result<(), String> {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.read()?;
        if f(&mut all) {
            self.vault
                .set(&serde_json::to_vec(&all).map_err(|e| e.to_string())?)?;
        }
        Ok(())
    }

    /// Raise `room`'s number to `to`; it never goes down.
    pub fn raise(&self, room: &str, to: u64) -> Result<(), String> {
        self.update(|all| {
            let at = all.entry(room.into()).or_insert(0);
            let up = to > *at;
            *at = (*at).max(to);
            up
        })
    }

    /// Stop sharing and removing the project drop the room's number last, after its file.
    pub fn forget(&self, room: &str) -> Result<(), String> {
        self.update(|all| all.remove(room).is_some())
    }

    /// At launch: drop the numbers of rooms the host no longer lists.
    pub fn keep_only(&self, listed: &[&str]) -> Result<(), String> {
        self.update(|all| {
            let before = all.len();
            all.retain(|room, _| listed.contains(&room.as_str()));
            all.len() != before
        })
    }
}

/// A change that adds trust, written to the file with its number, waiting for the Keychain
/// before its countersignatures are signed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Waiting {
    number: u64,
    bodies: Vec<CounterBody>,
}

/// Where a loaded room stands; not kept in the file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Gate {
    /// Checked against the Keychain ([`HostChains::open`]) or made new on this Mac.
    ready: bool,
    /// While a change runs, countersignatures are kept here unsigned.
    pub(super) staging: bool,
    pub(super) staged: Vec<CounterBody>,
    /// And here those asked for again that wait for nothing. What adds trust stops waiting only
    /// once the Keychain holds its number, and what takes it away never waits (K2a), so these are
    /// signed whether or not this change's own number gets there.
    pub(super) again: Vec<CounterBody>,
    /// The Keychain is behind the file after a removal went ahead; when to try again.
    retry_at: Option<u64>,
}

impl Gate {
    pub(super) fn ready() -> Gate {
        Gate {
            ready: true,
            ..Gate::default()
        }
    }
}

/// What a change did.
#[derive(Debug)]
pub struct Changed<T> {
    /// What the change returned. Any countersignature inside it is unsigned: send `released`.
    pub value: T,
    /// Countersignatures signed after the file and the Keychain hold the change, in order,
    /// with those of earlier changes that were waiting or were asked for again.
    pub released: Vec<Countersign>,
    /// The Keychain write failed: "Couldn't save this change to the Keychain", with Try again.
    pub keychain_error: Option<String>,
}

impl<T> Changed<T> {
    /// What the project shows, with Try again, when the Keychain write failed.
    pub fn keychain_message(&self) -> Option<&'static str> {
        self.keychain_error.as_ref().map(|_| KEYCHAIN_NOT_SAVED)
    }
}

fn adds_trust(bodies: &[CounterBody]) -> bool {
    bodies
        .iter()
        .any(|b| matches!(b.counted, Counted::Add { .. } | Counted::Decline { .. }))
}

impl HostChains {
    /// Load a room the host lists, at launch: `file` is its room file, None when it's gone. A
    /// file ahead of the Keychain (a crash between the two writes) raises the Keychain to match;
    /// what was waiting still waits for Try again.
    pub fn open<V: Vault>(
        room: &str,
        file: Option<HostChains>,
        numbers: &RoomNumbers<V>,
        now: u64,
    ) -> Result<HostChains, Halt> {
        let kept = numbers.read().map_err(Halt::Locked)?.get(room).copied();
        let mut h = match file {
            None if kept.is_some() => return Err(Halt::OutOfStep),
            None => HostChains::new(room),
            Some(h) if h.number < kept.unwrap_or(0) => return Err(Halt::OutOfStep),
            Some(h) => h,
        };
        h.gate = Gate::ready();
        if h.number > kept.unwrap_or(0) {
            h.gate.retry_at = Some(now);
            // A failure leaves the retry due in a minute.
            let _ = h.retry(numbers, now);
        }
        Ok(h)
    }

    /// The host may sign, countersign, wrap or seal for this room. The Keychain is read again
    /// each time: one that locks mid-session stops the host here, as one locked at launch does.
    pub fn may_act<V: Vault>(&self, numbers: &RoomNumbers<V>) -> Result<(), Halt> {
        if !self.gate.ready {
            return Err(Halt::OutOfStep);
        }
        numbers.read().map(|_| ()).map_err(Halt::Locked)
    }

    /// Make a trust change (K2a lists them): `op` runs on the chains, and the change with the
    /// room's number raised by one goes to the file in one `save`. Then the Keychain is raised
    /// to the file's number, and only then is anything countersigned. If the Keychain write
    /// fails, a change that adds trust waits for [`HostChains::try_again`], and one that takes it
    /// away goes ahead and is retried by [`HostChains::retry`].
    pub fn change<T, V: Vault>(
        &mut self,
        host: &DeviceKey,
        numbers: &RoomNumbers<V>,
        mut save: impl FnMut(&HostChains) -> Result<(), String>,
        now: u64,
        op: impl FnOnce(&mut HostChains, &DeviceKey) -> T,
    ) -> Result<Changed<T>, Halt> {
        self.may_act(numbers)?;
        let mut next = self.clone();
        next.gate.staging = true;
        let value = op(&mut next, host);
        next.gate.staging = false;
        let bodies = std::mem::take(&mut next.gate.staged);
        let again = std::mem::take(&mut next.gate.again);
        let adds = adds_trust(&bodies);
        next.number += 1;
        if adds {
            next.waiting.push(Waiting {
                number: next.number,
                bodies: bodies.clone(),
            });
        }
        save(&next).map_err(Halt::NotSaved)?;
        *self = next;
        let mut out = Changed {
            value,
            released: (again.into_iter())
                .map(|b| sign_countersign(host, b))
                .collect(),
            keychain_error: None,
        };
        match numbers.raise(&self.room, self.number) {
            Ok(()) => {
                self.gate.retry_at = None;
                out.released.extend(self.release(host));
                if !adds {
                    out.released
                        .extend(bodies.into_iter().map(|b| sign_countersign(host, b)));
                }
                // Left unsaved, what was released waits again at the next launch and is
                // countersigned once more on Try again: the same countersignatures, which change
                // nothing on a member's device.
                let _ = save(self);
            }
            Err(e) => {
                if !adds {
                    out.released
                        .extend(bodies.into_iter().map(|b| sign_countersign(host, b)));
                    self.gate.retry_at = Some(now + RETRY_SECS);
                }
                out.keychain_error = Some(e);
            }
        }
        Ok(out)
    }

    /// Sign what was waiting, now that the Keychain holds the file's number.
    fn release(&mut self, host: &DeviceKey) -> Vec<Countersign> {
        std::mem::take(&mut self.waiting)
            .into_iter()
            .flat_map(|w| w.bodies)
            .map(|b| sign_countersign(host, b))
            .collect()
    }

    /// Whether the countersignature numbered `number`, of this generation, waits for the Keychain.
    pub(super) fn waits(&self, number: u64) -> bool {
        (self.waiting.iter().flat_map(|w| &w.bodies))
            .any(|b| (b.generation, b.number) == (self.generation, number))
    }

    /// The devices, by member and device id, with an addition that waits for the Keychain.
    pub fn waiting_devices(&self) -> Vec<(String, String)> {
        (self.waiting.iter().flat_map(|w| &w.bodies))
            .filter_map(CounterBody::added)
            .collect()
    }

    /// What was ended before it was signed is never countersigned: neither what waits for the
    /// Keychain nor what the change now running made or was asked for again. What was never signed
    /// at all leaves the log too: it says nothing of who added a device, also to a new host key.
    pub(super) fn drop_unsigned(&mut self, ended: impl Fn(&CounterBody) -> bool) {
        let waiting = self.waiting.iter().flat_map(|w| &w.bodies);
        for b in waiting.chain(&self.gate.staged).filter(|b| ended(b)) {
            if let Some(mc) = self.members.get_mut(&b.member) {
                let same = |l: &Logged| (self.generation, l.number) == (b.generation, b.number);
                mc.log.retain(|l| !same(l));
            }
        }
        for w in &mut self.waiting {
            w.bodies.retain(|b| !ended(b));
        }
        self.waiting.retain(|w| !w.bodies.is_empty());
        self.gate.staged.retain(|b| !ended(b));
        self.gate.again.retain(|b| !ended(b));
    }

    /// The changes that add trust waiting for the Keychain, by their numbers.
    pub fn waiting(&self) -> Vec<u64> {
        self.waiting.iter().map(|w| w.number).collect()
    }

    /// Try again: raise the Keychain to the file's number, which releases what was waiting. It
    /// returns the devices, by member and device id, whose additions may now be countersigned
    /// ([`HostChains::additions`]), and signs none itself: some may be of a member who was removed
    /// or may have been taken out, whose chain hasn't ended yet ([`crate::room::HostRoom::try_again`]).
    pub fn try_again<V: Vault>(
        &mut self,
        numbers: &RoomNumbers<V>,
        save: impl FnOnce(&HostChains) -> Result<(), String>,
    ) -> Result<Vec<(String, String)>, Halt> {
        if !self.gate.ready {
            return Err(Halt::OutOfStep);
        }
        numbers
            .raise(&self.room, self.number)
            .map_err(Halt::Keychain)?;
        self.gate.retry_at = None;
        let mut after = self.clone();
        after.waiting.clear();
        save(&after).map_err(Halt::NotSaved)?;
        let released = self.waiting_devices();
        self.waiting.clear();
        Ok(released)
    }

    /// The project's sharing moved to `room`, another room at another relay: what is countersigned
    /// from here on names that one, and so does the number in the Keychain.
    pub fn moved_to(&mut self, room: &str) {
        self.room = room.into();
        for b in self.waiting.iter_mut().flat_map(|w| &mut w.bodies) {
            b.room = room.into();
        }
    }

    /// Every minute: raise the Keychain behind a removal that went ahead. It countersigns
    /// nothing; what adds trust still waits for Try again.
    pub fn retry<V: Vault>(&mut self, numbers: &RoomNumbers<V>, now: u64) -> Result<(), String> {
        match self.gate.retry_at {
            Some(at) if now >= at => {}
            _ => return Ok(()),
        }
        numbers
            .raise(&self.room, self.number)
            .inspect_err(|_| self.gate.retry_at = Some(now + RETRY_SECS))?;
        self.gate.retry_at = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
