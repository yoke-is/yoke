//! What the project's screens need of its key change and room number (chunk 2c of
//! docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md): what stops the host acting
//! in the room, the minute's upkeep that clears it, Try again, and ending the room.

use super::{HostRoom, Members};
use crate::device::numbers::Halt;

impl HostRoom {
    /// The room has the host's device keys, so it changes its key and has a number to keep.
    pub fn has_device_keys(&self) -> bool {
        self.host_keys.is_some()
    }

    /// Why the host can do nothing here but stop sharing (out of step with this Mac's Keychain)
    /// or unlock the Keychain.
    pub fn halted(&self) -> Option<&'static str> {
        self.halt.as_ref().map(Halt::message)
    }

    /// The room file is older than this Mac's Keychain: Stop sharing is the one way on.
    pub(super) fn out_of_step(&self) -> bool {
        self.halt == Some(Halt::OutOfStep)
    }

    /// The Keychain missed the last removal's number and is still to be told.
    pub(super) fn keychain_behind(&self) -> bool {
        (self.room.chains.as_ref()).is_some_and(|c| c.keychain_behind())
    }

    /// Every minute: read a locked Keychain again, write the number it missed, and go on with a
    /// key change that is due. Whether what the project shows of its key changed.
    pub fn tend_key(&mut self, members: &dyn Members) -> bool {
        self.tend(members, false)
    }

    /// The host's Try again: `tend_key`, without waiting for the minute.
    pub fn retry_key(&mut self, members: &dyn Members) {
        self.tend(members, true);
    }

    fn tend(&mut self, members: &dyn Members, at_once: bool) -> bool {
        let Some(keys) = self.host_keys.clone().filter(|_| !self.closed) else {
            return false;
        };
        let before = self.key_state();
        let now = crate::chat::now_ms() / 1000;
        if matches!(self.halt, Some(Halt::Locked(_))) {
            self.use_device_keys(keys.clone(), now);
        }
        if self.halt.is_none() {
            if let Some(c) = &mut self.room.chains {
                let wrote = if at_once {
                    c.retry_now(&keys.numbers, now)
                } else {
                    c.retry(&keys.numbers, now)
                };
                if let Err(e) = wrote {
                    eprintln!("yoke: the room's number still isn't in the Keychain: {e}");
                }
            }
            if let Err(e) = self.retry_key_change(members) {
                eprintln!("yoke: changing the room's key: {e}");
            }
        }
        self.key_state() != before
    }

    /// The relay deleted the room, and everyone in it: enter their held messages in the audit log
    /// as withdrawn, then forget the room's file.
    pub fn deleted(&mut self) -> std::io::Result<()> {
        if self.closed {
            return Ok(());
        }
        let by = self.host_label();
        for m in &self.room.members {
            self.withdraw_held(&m.id, Some(&by));
        }
        self.close()
    }
}

#[cfg(test)]
mod tests;
