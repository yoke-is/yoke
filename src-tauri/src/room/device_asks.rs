//! The host's side of a device ask (K4 of
//! docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, chunk 4a): the devices
//! waiting for the host, each with the code its member reads out.
//!
//! The host types that code into the device's own row. A code that isn't the row's own wraps
//! nothing and counts as a mismatch ([`Mismatches`], kept in the room file). The right one opens
//! that row's Admit, which signs the device into its member's chain through the room's number
//! (K2a) and hands it the current epoch's key. The code itself never reaches the window, so it
//! can't be copied into its own field.
//!
//! Waiting asks are kept in memory only: after a restart the member's device asks again.

use super::key_change::HostKeys;
use super::{Frame, HostRoom, Members};
use crate::device::ask::{context, FromDevice, FromHost, KeysBody, KeysFromHost, KIND, ON};
use crate::device::code::{Answerer, Commit, Refused, Reveal, Shown, MISMATCH};
use crate::device::numbers::KEYCHAIN_NOT_SAVED;
use crate::device::{Counted, Countersign};
use serde::Serialize;

const GONE: &str = "That device isn't waiting any more. Ask them to try again on it.";
const TYPE_FIRST: &str = "Type the code their new device shows first.";
const LOCKED: &str = "Too many codes didn't match. Ask them to try again in an hour.";
const CHANGING: &str = "This project's key is changing. Try again in a moment.";

/// Who is waiting, and whether this app lists anyone at all.
pub(super) struct DeviceAsks {
    /// While off, every ask is refused: no nonce, no row, no code field.
    pub(super) on: bool,
    waiting: Vec<Waiting>,
}

impl Default for DeviceAsks {
    fn default() -> DeviceAsks {
        DeviceAsks {
            on: ON,
            waiting: Vec::new(),
        }
    }
}

struct Waiting {
    member: String,
    /// The ask's commitment, which names it in both sides' frames and in the window.
    commit: String,
    step: Step,
}

enum Step {
    Answered(Answerer),
    Shown {
        shown: Shown,
        /// What the device calls itself. Nothing checks it.
        name: String,
        /// When its code came, in milliseconds.
        at: u64,
        matched: bool,
        /// In the chain, but its countersignature waits for the Keychain.
        added: bool,
    },
}

/// A waiting device as the host's window lists it. Never its code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DeviceAskRow {
    pub id: String,
    pub member: String,
    pub device: String,
    pub at: u64,
    /// The host typed its code: Admit is open.
    pub matched: bool,
}

fn said(member: &str, say: &FromHost) -> Frame {
    Frame {
        v: 1,
        kind: KIND.into(),
        to: Some(member.into()),
        body: Some(serde_json::to_string(say).expect("a device answer serializes")),
        ..Frame::default()
    }
}

fn why(r: Refused) -> String {
    match r {
        Refused::Locked { .. } => LOCKED.into(),
        _ => GONE.into(),
    }
}

impl HostRoom {
    /// A device ask from a member. Refused, with no answer, while the list is off, from anyone
    /// not let in now (someone removed included), and while this room has no announced key.
    pub(super) fn on_device_ask(&mut self, member: &str, body: &str, now: u64) -> Vec<Frame> {
        if !self.device_asks.on || !self.let_in(member) || self.device_host().is_err() {
            eprintln!("yoke: refused a device ask from room member {member:?}");
            return Vec::new();
        }
        match FromDevice::parse(body) {
            Some(FromDevice::Commit(c)) => self.answer_ask(member, c, now),
            Some(FromDevice::Reveal {
                commit,
                reveal,
                name,
            }) => {
                self.show_ask(member, &commit, &reveal, &name, now);
                Vec::new()
            }
            None => {
                eprintln!("yoke: an unreadable device ask from room member {member:?}");
                Vec::new()
            }
        }
    }

    /// The host's keys, when this room can hand its key to a device: it announced its current
    /// epoch, no key change is under way (its rows wouldn't include the device), and nothing
    /// halts it.
    fn device_host(&self) -> Result<std::sync::Arc<HostKeys>, String> {
        if let Some(h) = &self.halt {
            return Err(h.message().into());
        }
        let keys = self.host_keys.clone().ok_or(CHANGING)?;
        let announced = self.room.announcement.as_ref().is_some_and(|a| {
            a.body.epoch == self.key.epoch() && a.body.host == keys.key.public().sign
        });
        if !announced || !self.room.migrated || self.room.rekey || self.room.key_change.is_some() {
            return Err(CHANGING.into());
        }
        Ok(keys)
    }

    fn answer_ask(&mut self, member: &str, commit: Commit, now: u64) -> Vec<Frame> {
        let asked = |w: &Waiting| w.commit == commit.commit;
        let Ok(keys) = self.device_host() else {
            return Vec::new();
        };
        // The relay's replay of an ask answered already: its nonce stays the one sent.
        if self.device_asks.waiting.iter().any(asked) {
            return Vec::new();
        }
        let answered = Answerer::answer(
            &context(&self.room.room, member),
            member,
            &commit,
            keys.key.public(),
            &self.room.device_mismatches,
            now,
        );
        match answered {
            Ok((answerer, answer)) => {
                self.device_asks.waiting.push(Waiting {
                    member: member.into(),
                    commit: commit.commit.clone(),
                    step: Step::Answered(answerer),
                });
                let commit = commit.commit;
                vec![said(member, &FromHost::Answer { commit, answer })]
            }
            Err(e) => {
                eprintln!("yoke: refused a device ask from room member {member:?}: {e:?}");
                Vec::new()
            }
        }
    }

    /// The device revealed its keys: it is listed, with a field for its code. A reveal its
    /// commitment doesn't cover ends the ask.
    fn show_ask(&mut self, member: &str, commit: &str, reveal: &Reveal, name: &str, now: u64) {
        let waiting = &mut self.device_asks.waiting;
        let mine = |w: &Waiting| {
            w.member == member && w.commit == commit && matches!(w.step, Step::Answered(_))
        };
        let Some(i) = waiting.iter().position(mine) else {
            return;
        };
        let w = waiting.remove(i);
        let Step::Answered(answerer) = w.step else {
            return;
        };
        match answerer.revealed(reveal) {
            Ok(shown) if reveal.keys.is_valid() => waiting.push(Waiting {
                step: Step::Shown {
                    shown,
                    name: crate::chat::display_name(name),
                    at: now,
                    matched: false,
                    added: false,
                },
                ..w
            }),
            _ => eprintln!("yoke: a device ask from room member {member:?} broke its commitment"),
        }
    }

    /// The devices waiting for the host, oldest first.
    pub fn device_asks(&self) -> Vec<DeviceAskRow> {
        let listed = self.device_asks.waiting.iter();
        listed
            .filter(|w| self.let_in(&w.member))
            .filter_map(|w| match &w.step {
                Step::Answered(_) => None,
                Step::Shown {
                    name, at, matched, ..
                } => Some(DeviceAskRow {
                    id: w.commit.clone(),
                    member: w.member.clone(),
                    device: name.clone(),
                    at: *at,
                    matched: *matched,
                }),
            })
            .collect()
    }

    /// The listed ask `id`, of a member still let in.
    fn listed(&self, id: &str) -> Result<usize, String> {
        let at = |w: &Waiting| w.commit == id && matches!(w.step, Step::Shown { .. });
        let i = self.device_asks.waiting.iter().position(at).ok_or(GONE)?;
        match self.let_in(&self.device_asks.waiting[i].member) {
            true => Ok(i),
            false => Err(GONE.into()),
        }
    }

    /// The host typed `code` into the row of ask `id`. Ok only when it is that row's own code;
    /// one that isn't counts as a mismatch, and the row stays.
    pub fn type_device_code(&mut self, id: &str, code: &str, now: u64) -> Result<(), String> {
        let i = self.listed(id)?;
        let typed: String = code.chars().filter(|c| !c.is_whitespace()).collect();
        if typed.len() != 6 || !typed.bytes().all(|b| b.is_ascii_digit()) {
            return Err("The code is six digits.".into());
        }
        let Step::Shown { shown, matched, .. } = &mut self.device_asks.waiting[i].step else {
            return Err(GONE.into());
        };
        // Refused while the member's asks are closed, whatever was typed: no code counts then.
        shown
            .clone()
            .confirmed(&self.room.device_mismatches, now)
            .map_err(why)?;
        if typed == shown.code() {
            *matched = true;
            return Ok(());
        }
        shown
            .clone()
            .mismatched(&mut self.room.device_mismatches, now)
            .map_err(why)?;
        self.persist();
        Err(MISMATCH.into())
    }

    /// The host pressed Admit on ask `id`: refused until its code was typed. The device joins
    /// its member's chain, in one write with the room's number, and gets the current epoch's
    /// key. When the Keychain can't take the number the row stays, and Admit tries again.
    pub fn admit_device(
        &mut self,
        id: &str,
        members: &dyn Members,
        now: u64,
    ) -> (Result<(), String>, Vec<Frame>) {
        let mut frames = Vec::new();
        let done = self.admit_into(id, members, now, &mut frames);
        (done, frames)
    }

    /// `admit_device`, with the frames to send in `frames` whether or not it went through: one
    /// press can let in another device the Keychain held up.
    fn admit_into(
        &mut self,
        id: &str,
        members: &dyn Members,
        now: u64,
        frames: &mut Vec<Frame>,
    ) -> Result<(), String> {
        let keys = self.device_host()?;
        // Once more when the first round only let in the devices held up before this one.
        for _ in 0..2 {
            let released = self.add_device(&keys, id, now)?;
            self.send_additions(members);
            let sent = self.hand_over(&keys, &released, members, frames);
            // What holds up another member's device isn't this row's to say.
            if !self.device_asks.waiting.iter().any(|w| w.commit == id) {
                return Ok(());
            }
            sent?;
        }
        Err(KEYCHAIN_NOT_SAVED.into())
    }

    /// Countersigns ask `id`'s device into its member's chain, or tries again what the Keychain
    /// held up: every countersignature that may now be used.
    fn add_device(
        &mut self,
        keys: &HostKeys,
        id: &str,
        now: u64,
    ) -> Result<Vec<Countersign>, String> {
        let i = self.listed(id)?;
        let w = &self.device_asks.waiting[i];
        let Step::Shown {
            shown,
            name,
            matched: true,
            added,
            ..
        } = &w.step
        else {
            return Err(TYPE_FIRST.into());
        };
        let (member, name, added) = (w.member.clone(), name.clone(), *added);
        if self.may_be_out(&member) {
            return Err(CHANGING.into());
        }
        let device = shown
            .clone()
            .confirmed(&self.room.device_mismatches, now)
            .map_err(why)?
            .new;
        let mut room = self.room.clone();
        let mut chains = room
            .chains
            .clone()
            .unwrap_or_else(|| crate::device::HostChains::new(&room.room));
        let path = self.path.clone();
        let mut waited = chains.waiting_devices();
        let mut save = |c: &crate::device::HostChains| {
            // What the Keychain now holds goes to the relay's chains too, as after a key change.
            let still = c.waiting_devices();
            for d in std::mem::replace(&mut waited, still.clone()) {
                if !still.contains(&d) && !room.unsent_additions.contains(&d) {
                    room.unsent_additions.push(d);
                }
            }
            room.chains = Some(c.clone());
            super::write_room(&path, &room).map_err(|e| e.to_string())
        };
        // A key change since then may have released it, and its countersignature with it.
        let done = if added && !chains.waiting().is_empty() {
            chains.try_again(&keys.key, &keys.numbers, &mut save)
        } else {
            chains
                .change(
                    &keys.key,
                    &keys.numbers,
                    &mut save,
                    now / 1000,
                    |c, host| c.admit_device(host, &member, device, &name, now / 1000),
                )
                .map(|c| c.released)
        };
        // Kept whatever came of it: the change is in the file unless its save failed, when
        // `change` leaves the chains as they were.
        self.room.chains = Some(chains);
        self.room.unsent_additions = room.unsent_additions;
        let released = done.map_err(|h| h.message().to_string())?;
        if let Step::Shown { added, .. } = &mut self.device_asks.waiting[i].step {
            *added = true;
        }
        Ok(released)
    }

    /// The key for each waiting device `released` adds to a chain, which ends its ask. Each row
    /// goes to the relay too, for the device to read again when it connects (K5).
    fn hand_over(
        &mut self,
        keys: &HostKeys,
        released: &[Countersign],
        members: &dyn Members,
        frames: &mut Vec<Frame>,
    ) -> Result<(), String> {
        let (Some(chains), Some(announcement)) = (&self.room.chains, &self.room.announcement)
        else {
            return Err(CHANGING.into());
        };
        let mut done = Vec::new();
        let mut failed = None;
        for added in released {
            let Counted::Add { device, .. } = &added.body.counted else {
                continue;
            };
            let member = &added.body.member;
            // Sending the additions read the relay's list, which may no longer have them.
            if self.may_be_out(member) {
                failed = Some(CHANGING.into());
                continue;
            }
            let theirs = |w: &&Waiting| {
                &w.member == member
                    && matches!(&w.step, Step::Shown { shown, added: true, .. } if shown.is_for(device))
            };
            let Some(w) = self.device_asks.waiting.iter().find(theirs) else {
                continue;
            };
            let Step::Shown { shown, .. } = &w.step else {
                continue;
            };
            let current = [self.key.clone()];
            let rows =
                match chains.rows_for_new(&keys.key, &keys.numbers, member, &device.id(), &current)
                {
                    Ok(rows) => rows,
                    Err(h) => {
                        failed = Some(h.message().to_string());
                        continue;
                    }
                };
            let Some(row) = rows.rows.into_iter().next() else {
                eprintln!("yoke: couldn't wrap the room key to a device of {member:?}");
                continue;
            };
            let host = keys.key.public();
            if let Some(Err(e)) = members
                .keys()
                .map(|k| k.put_rows(std::slice::from_ref(&row), &host.sign))
            {
                eprintln!("yoke: keeping a new device's key on the relay: {e}");
            }
            let handed = KeysFromHost::sign(
                &keys.key,
                KeysBody {
                    code: shown.code().into(),
                    room: self.room.room.clone(),
                    member: member.clone(),
                    host,
                    device: device.clone(),
                    added: added.clone(),
                    announcement: announcement.clone(),
                    row,
                },
            );
            let say = FromHost::Keys {
                commit: w.commit.clone(),
                keys: Box::new(handed),
            };
            frames.push(said(member, &say));
            done.push(w.commit.clone());
        }
        self.device_asks
            .waiting
            .retain(|w| !done.contains(&w.commit));
        failed.map_or(Ok(()), Err)
    }

    /// Lists waiting devices, as the app will once it checks who may ask.
    #[cfg(test)]
    pub(crate) fn list_device_asks(&mut self) {
        self.device_asks.on = true;
    }

    #[cfg(test)]
    pub(crate) fn sealing_with(&self) -> crate::seal::RoomKey {
        self.key.clone()
    }

    /// Their asks go with a member who is removed or leaves.
    pub(super) fn drop_device_asks(&mut self, member: &str) {
        self.device_asks.waiting.retain(|w| w.member != member);
    }
}

#[cfg(test)]
mod tests;
