//! The host's key change (K7) and the migration of rooms made before epochs (§8 of
//! docs/superpowers/specs/2026-12-16-device-sealed-room-key-design.md, chunk 2c).
//!
//! A change makes a random key for the next epoch, wraps it to every device the host trusts
//! (one signed row each, which the relay keeps), stores those rows, announces the epoch, and
//! only then seals with it. Last, each live role link is made again and the old one retired.
//! Every step is written to the room file before the next runs, so a change that fails midway
//! picks up where it stopped, at the next try, with the same key, rows and announcement.
//!
//! A room only does this once it is handed the host's device keys ([`HostRoom::use_device_keys`]).
//! Nothing in the app hands them over yet: until members' devices can enroll (K4) and fetch
//! their rows, a new epoch would shut every member out of the room for good.

use super::{EpochKey, Frame, HostRoom, Member, Members, RoomRole, SecretLink};
use crate::device::epochs::{Announcement, KeyRow};
use crate::device::numbers::{Halt, RoomNumbers};
use crate::device::{Countersign, DeviceKey, DevicePublic, HostChains, Vault};
use crate::seal::RoomKey;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// What the project shows while its key changes at migration.
pub const CHANGING: &str = "Changing this project's key";

/// The relay's routes for device chains, key rows and epoch announcements (chunk 2a).
pub trait KeyRelay {
    /// Store the devices the host countersigned into their members' chains.
    fn put_chain(&self, added: &[Countersign]) -> Result<(), String>;
    /// Store rows the host signed. `signer` is the host's Ed25519 key, as rows on the relay name
    /// their signer.
    fn put_rows(&self, rows: &[KeyRow], signer: &str) -> Result<(), String>;
    /// Store the announcement of `epoch`. Storing the same one again succeeds.
    fn put_epoch(&self, epoch: u64, announcement: &Announcement) -> Result<(), String>;
}

/// The host's device key and its room numbers: what a room needs to change its key.
pub struct HostKeys {
    pub key: DeviceKey,
    pub numbers: RoomNumbers<Box<dyn Vault + Send + Sync>>,
}

impl Vault for Box<dyn Vault + Send + Sync> {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        (**self).get()
    }
    fn set(&self, bytes: &[u8]) -> Result<(), String> {
        (**self).set(bytes)
    }
}

/// Why the key changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "why", content = "member")]
pub enum Why {
    /// The first launch on a version with epochs: epoch 0 may be held outside the room.
    Migration,
    /// The host removed this member, or a domain took them out.
    Remove(String),
}

/// A key change under way, kept in the room file. No Debug: it holds the new key.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct KeyChange {
    pub epoch: u64,
    key: String,
    pub why: Why,
    /// Rows the relay doesn't have yet, one per device the host trusted when the change began or
    /// has trusted since.
    rows: Vec<KeyRow>,
    /// The devices whose row the relay has, by member and device id. It drops the rows of whoever
    /// leaves: those of someone who left by themselves are sent again if they are back in time.
    #[serde(default)]
    pub(super) sent: Vec<(String, String)>,
    /// Made just before it is first sent, so its cutoff is the last seq the host accepted
    /// under the old key; sent again unchanged on a retry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    announcement: Option<Announcement>,
    announced: bool,
    /// The live role links when the change began, by id and role: each is made again under the
    /// new key, then retired.
    #[serde(default)]
    links: Vec<(String, RoomRole)>,
    /// What stopped the last try, for the project to show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<String>,
}

/// Where a room's key stands, for the Share dialog.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct KeyState {
    /// A key change is under way; at migration nothing else happens in the room until it ends.
    pub changing: bool,
    /// What stopped the change's last try.
    pub failed: Option<String>,
    /// Devices the last change couldn't wrap its key to, or held it back from while their member
    /// might have been out, by member and device id: until a change reaches them, it isn't complete
    /// for them.
    pub missed: Vec<(String, String)>,
    /// Admitted members with no device the host trusts: they can't read the room after a key
    /// change until they confirm one.
    pub without_device: Vec<String>,
    /// Why the host can't act in this room, when it can't (chunk 1a's messages).
    pub halt: Option<&'static str>,
}

impl HostRoom {
    /// Hand this room the host's device keys, at launch. A room file older than this Mac's
    /// Keychain, or a Keychain that can't be read, halts the room: no key change starts.
    pub fn use_device_keys(&mut self, keys: Arc<HostKeys>, now: u64) {
        let file = self.room.chains.take();
        match HostChains::open(&self.room.room, file.clone(), &keys.numbers, now) {
            Ok(c) => {
                self.room.chains = Some(c);
                self.halt = None;
            }
            Err(h) => {
                self.room.chains = file;
                self.halt = Some(h);
            }
        }
        self.host_keys = Some(keys);
    }

    /// Each device in this room gets the key for itself, or is about to: the host's device keys
    /// are here, or a key change began with them, which saves the chains first.
    pub fn has_device_keys(&self) -> bool {
        self.host_keys.is_some() || self.room.chains.is_some()
    }

    /// At migration, the room waits for its key change.
    pub fn migrating(&self) -> bool {
        self.host_keys.is_some() && !self.room.migrated
    }

    /// The room acts on no frame and seals nothing: at migration; between a change's
    /// announcement, whose cutoff is the last seq accepted, and the switch to its key, so nothing
    /// is accepted past that cutoff under the old key; and while it is out of step with this
    /// Mac's Keychain or the Keychain can't be read (K2a: such a room acts on nothing until the
    /// host stops sharing it or unlocks the Keychain). A frame meanwhile keeps its seq, so the
    /// relay sends it again at the next connection, and until then the room stays frozen
    /// (`catch_up_due`); one under the old key is then dropped and its sender told the
    /// new epoch, so a device that holds the new key sends it again (K6a).
    pub fn frozen(&self) -> bool {
        self.skipped || self.must_wait()
    }

    /// `frozen`, but for the wait for a new connection.
    fn must_wait(&self) -> bool {
        let announcing = self
            .room
            .key_change
            .as_ref()
            .is_some_and(|c| c.announcement.is_some() && !c.announced);
        self.host_keys.is_some()
            && (!self.room.migrated || announcing || self.halted_now().is_some())
    }

    /// The room skipped frames while it was frozen and could take them now: a new connection has
    /// the relay send them again. Taking a later frame first would move the seq past them.
    pub fn catch_up_due(&self) -> bool {
        self.skipped && !self.closed && !self.must_wait()
    }

    /// Why the host can't act in this room now (K2a), if it can't. The Keychain is read each time,
    /// so one that locks while Yoke runs counts at once.
    fn halted_now(&self) -> Option<Halt> {
        self.may_act(self.host_keys.as_ref()?).err()
    }

    /// For what the host does in the room by hand: an error with what to tell them while it is
    /// halted.
    pub(super) fn not_halted(&self) -> Result<(), String> {
        self.halted_now()
            .map_or(Ok(()), |h| Err(h.message().into()))
    }

    /// The heartbeat to send now; none while the room is halted.
    pub fn heartbeat(&self) -> Option<Frame> {
        self.halted_now().is_none().then(|| self.presence())
    }

    /// Open the room again if a locked Keychain halted it, and raise the room's number there if a
    /// removal left it behind. A room out of step stays so: only Stop sharing is left.
    pub(super) fn check_keychain(&mut self, now: u64) {
        // A closed room's number is forgotten and mustn't come back.
        let Some(keys) = self.host_keys.clone().filter(|_| !self.closed) else {
            return;
        };
        if matches!(self.halt, Some(Halt::Locked(_))) {
            self.use_device_keys(keys, now);
        } else if let Some(c) = &mut self.room.chains {
            if let Err(e) = c.retry(&keys.numbers, now) {
                eprintln!("yoke: the room's number couldn't be saved to the Keychain: {e}");
            }
        }
    }

    pub fn key_state(&self) -> KeyState {
        let change = self.room.key_change.as_ref();
        KeyState {
            changing: change.is_some() || self.migrating(),
            failed: change
                .and_then(|c| c.failed.clone())
                .or_else(|| self.key_failed.clone()),
            missed: self.missed(),
            without_device: self.without_device(),
            halt: self.halted_now().as_ref().map(Halt::message),
        }
    }

    /// `key_missed`, but for those of members who aren't in the room now: they may come back. The
    /// host isn't among the members, and until the relay's `hello` nothing says who the host is.
    fn missed(&self) -> Vec<(String, String)> {
        let host = |m: &String| self.me.as_ref().is_none_or(|me| me == m);
        let mut all = self.room.key_missed.clone();
        all.retain(|(m, _)| host(m) || self.let_in(m));
        all
    }

    /// The names of admitted members with no device the host trusts in this room.
    pub fn without_device(&self) -> Vec<String> {
        let trusted: Vec<String> = self
            .room
            .chains
            .as_ref()
            .map(|c| c.trusted_devices().into_iter().map(|(m, _)| m).collect())
            .unwrap_or_default();
        self.room
            .members
            .iter()
            .filter(|m| m.admitted && !self.room.revoked.contains(&m.id))
            .filter(|m| !trusted.contains(&m.id))
            .map(|m| m.name.clone())
            .collect()
    }

    /// The relay took `member` out because the domain that let them in was closed, or no longer
    /// holds a mailbox of theirs. For the key that is a Remove (K7): it changes, and their devices
    /// are trusted no more. An ordinary leave does neither. The change waits for the next
    /// `retry_key_change`, so a domain that let in many people changes the key once, not once each.
    /// Not saved here: `on_frame` saves it with the leave itself.
    pub(super) fn taken_out(&mut self, member: &str) {
        if self.host_keys.is_none() {
            return;
        }
        if !self.room.taken_out.iter().any(|m| m == member) {
            self.room.taken_out.push(member.into());
        }
        self.room.rekey = true;
    }

    /// The relay's frame `f` says someone left: by themselves, or taken out with their domain.
    pub(super) fn how_they_left(&mut self, f: &Frame) {
        let Some(id) = &f.member else { return };
        self.unlist(id);
        if let Some(c) = &mut self.room.key_change {
            c.sent.retain(|(m, _)| m != id);
        } else {
            let lost = self.sent_before.iter().filter(|(m, _)| m == id);
            self.room.key_missed.extend(lost.cloned());
        }
        self.sent_before.retain(|(m, _)| m != id);
        if f.taken_out != Some(true) && f.left_domain.is_none() {
            return;
        }
        let read = |s: &u64| Some(*s) == f.seq;
        if self.room.outs_read.iter().any(read) {
            if !self.frozen() {
                self.room.outs_read.retain(|s| !read(s));
            }
            return;
        }
        if self.frozen() {
            self.room.outs_read.extend(f.seq);
        }
        self.taken_out(id);
    }

    /// Whether `member` may have been taken out: their devices are sent nothing until that is known.
    fn may_be_out(&self, member: &str) -> bool {
        self.room.missing.iter().any(|(m, _)| m == member)
    }

    /// Give the frames that say how the missing left their time again: they come after a connect.
    pub(super) fn wait_again_for_the_missing(&mut self, now: u64) {
        for (_, since) in &mut self.room.missing {
            *since = now;
        }
    }

    /// The relay let `member` in.
    pub(super) fn note_listed(&mut self, member: &str) {
        if self.host_keys.is_some() && !self.room.listed.iter().any(|m| m == member) {
            self.room.listed.push(member.into());
        }
    }

    /// `member` is out, and the host knows how.
    pub(super) fn unlist(&mut self, member: &str) {
        self.room.listed.retain(|m| m != member);
        self.room.missing.retain(|(m, _)| m != member);
    }

    /// Note who the relay let in before but no longer has in its member `list`. A frame saying they
    /// left or were taken out may still be on its way in the backlog, or have aged out of it:
    /// `missing_are_out` settles it. Someone listed again meanwhile was out all the same, and
    /// someone back after a removal isn't in until the host admits them.
    pub(super) fn note_missing(&mut self, list: &[Member], now: u64) {
        if self.host_keys.is_none() {
            return;
        }
        for id in self.room.listed.clone() {
            let here = (list.iter()).any(|m| m.id == id && m.admitted && !m.returning);
            if !here && !self.may_be_out(&id) {
                self.room.missing.push((id, now));
            }
        }
        for m in list {
            // One the host removed is there only until the relay hears of it.
            if m.admitted && !m.returning && !self.room.revoked.contains(&m.id) {
                self.note_listed(&m.id);
            }
        }
    }

    /// Those missing for `MISSING_FOR` whom no frame has taken out count as taken out by a domain:
    /// nothing says they left by themselves.
    fn missing_are_out(&mut self, now: u64) {
        if self.host_keys.is_none() || self.frozen() {
            return;
        }
        let out: Vec<String> = (self.room.missing.iter())
            .filter(|(_, since)| now.saturating_sub(*since) >= MISSING_FOR)
            .map(|(m, _)| m.clone())
            .collect();
        for id in &out {
            self.unlist(id);
            self.taken_out(id);
        }
        if !out.is_empty() {
            self.persist();
        }
    }

    /// What the relay loop calls every minute: check the Keychain again, and go on with a key
    /// change only when one is due (under way, at migration, after a Remove or a domain's take-out,
    /// or a replaced link not yet retired).
    pub fn retry_key_change(&mut self, members: &dyn Members) -> Result<(), String> {
        let now = crate::chat::now_ms() / 1000;
        self.check_keychain(now);
        self.missing_are_out(now);
        self.drive_key_change(members, now)
    }

    /// The room has key work to do: a change under way or due, or something one left to send.
    fn key_work_due(&self) -> bool {
        self.room.key_change.is_some()
            || !self.room.migrated
            || self.room.rekey
            || !self.room.retire_links.is_empty()
            || !self.room.unsent_additions.is_empty()
    }

    /// The host may act in this room (K2a): its file is in step with this Mac's Keychain, which
    /// can be read now.
    fn may_act(&self, keys: &HostKeys) -> Result<(), Halt> {
        if let Some(h) = &self.halt {
            return Err(h.clone());
        }
        match &self.room.chains {
            Some(c) => c.may_act(&keys.numbers),
            None => keys.numbers.read().map(|_| ()).map_err(Halt::Locked),
        }
    }

    /// The host's Try again, once the Keychain can be written: what waited for it counts from here
    /// on. The devices' countersignatures go to the relay with the next `retry_key_change`, which
    /// leaves out whoever was removed or may have been taken out meanwhile. A key change under way
    /// makes them a row (`add_missing_rows`); with none, the new ones are missed until the next.
    pub fn try_again(&mut self) -> Result<(), Halt> {
        // The file at a closed room's path may be another room's by now.
        let Some(keys) = self.host_keys.clone().filter(|_| !self.closed) else {
            return Ok(());
        };
        self.may_act(&keys)?;
        let mut room = self.room.clone();
        let Some(mut chains) = room.chains.clone() else {
            return Ok(());
        };
        // One trusted already, which the host admitted once more, has the key it was given then.
        let had = chains.trusted_devices();
        let had = |d: &(String, String)| had.iter().any(|(m, p)| *m == d.0 && p.id() == d.1);
        for d in chains.waiting_devices() {
            if room.key_change.is_none() && !had(&d) && !room.key_missed.contains(&d) {
                room.key_missed.push(d.clone());
            }
            if !room.unsent_additions.contains(&d) {
                room.unsent_additions.push(d);
            }
        }
        chains.try_again(&keys.numbers, |c| {
            room.chains = Some(c.clone());
            super::write_room(&self.path, &room).map_err(|e| e.to_string())
        })?;
        room.chains = Some(chains);
        self.room = room;
        self.publish_owners();
        Ok(())
    }

    /// Start or resume the key change this room needs: the migration until it is recorded, or
    /// one after a Remove or a domain's take-out. Runs every step it can; what stopped it is in
    /// [`KeyState::failed`] and it goes on from there at the next try.
    pub fn drive_key_change(&mut self, members: &dyn Members, now: u64) -> Result<(), String> {
        let Some(keys) = self.host_keys.clone().filter(|_| !self.closed) else {
            return Ok(());
        };
        if !self.key_work_due() {
            self.key_failed = None;
            return Ok(());
        }
        // Checked before anything goes out: what an earlier try made and saved must not either.
        if let Err(h) = self.may_act(&keys) {
            let why = h.message().to_string();
            match &mut self.room.key_change {
                Some(c) => c.failed = Some(why.clone()),
                None => self.key_failed = Some(why.clone()),
            }
            return Err(why);
        }
        if !self.room.retire_links.is_empty() {
            self.retire_old_links(members);
        }
        let changed = self.change_key(members, now);
        // Last, so a relay that hangs on them holds up no removal's key change, and a chain that
        // change ends is gone by now.
        self.send_additions(members);
        changed
    }

    /// `drive_key_change`'s key changes: as many as are due.
    fn change_key(&mut self, members: &dyn Members, now: u64) -> Result<(), String> {
        // A removal while a change was under way needs one more: the rows it wrapped may
        // include the removed member's devices.
        for _ in 0..3 {
            if self.room.key_change.is_none() {
                let why = match (self.room.migrated, self.room.rekey) {
                    (false, _) => Why::Migration,
                    (true, true) => {
                        let out = self.room.taken_out.last().or(self.room.revoked.last());
                        Why::Remove(out.cloned().unwrap_or_default())
                    }
                    (true, false) => {
                        self.key_failed = None;
                        return Ok(());
                    }
                };
                if let Err(e) = self.start_key_change(why, now) {
                    self.key_failed = Some(e.clone());
                    return Err(e);
                }
                self.key_failed = None;
            }
            let done = self.key_change_steps(members);
            if let Err(e) = &done {
                if let Some(c) = &mut self.room.key_change {
                    c.failed = Some(e.clone());
                }
                self.persist();
                return done;
            }
        }
        Ok(())
    }

    /// Record a new key change: the next epoch's key, its rows and the links to make again, with
    /// the chain of every member removed or taken out ended, in one write through the room's number
    /// (K2a). A key change takes trust away, so a Keychain that can't be written doesn't hold it up.
    fn start_key_change(&mut self, why: Why, now: u64) -> Result<(), String> {
        let Some(keys) = self.host_keys.clone() else {
            return Ok(());
        };
        if let Some(h) = &self.halt {
            return Err(h.message().into());
        }
        let epoch = self.key.epoch() + 1;
        let key = RoomKey::random().at(epoch);
        let out = [&self.room.revoked[..], &self.room.taken_out[..]].concat();
        let mut chains = self
            .room
            .chains
            .clone()
            .unwrap_or_else(|| HostChains::new(&self.room.room));
        // The rows are for the chains the change stores: without the members who are out.
        let mut after = chains.clone();
        for m in &out {
            after.remove_member(m);
        }
        let waited = after.waiting_devices();
        let rows = after
            .rows(&keys.key, &keys.numbers, &key)
            .map_err(|h| h.message().to_string())?;
        let change = KeyChange {
            epoch,
            key: key.encode(),
            why,
            rows: rows.rows,
            sent: Vec::new(),
            announcement: None,
            announced: false,
            links: self
                .room
                .links
                .iter()
                .map(|l| (l.id.clone(), l.role))
                .collect(),
            failed: None,
        };
        let mut room = self.room.clone();
        room.key_change = Some(change);
        room.rekey = false;
        room.taken_out.clear();
        room.key_missed = rows.missed;
        let changed = chains
            .change(
                &keys.key,
                &keys.numbers,
                |c| {
                    // The second save comes once the Keychain took the number, which releases
                    // what waited for it: those devices get a row like the others, in the write
                    // that says they wait no more.
                    let still = c.waiting_devices();
                    let released = waited.iter().filter(|d| !still.contains(d));
                    let released: Vec<_> = released.cloned().collect();
                    if let (false, Some(change)) = (released.is_empty(), &mut room.key_change) {
                        let rows = c.rows_to(&keys.key, &key, c.trusted_devices());
                        change.rows = rows.rows;
                        room.key_missed = rows.missed;
                        room.unsent_additions.extend(released);
                    }
                    room.chains = Some(c.clone());
                    super::write_room(&self.path, &room).map_err(|e| e.to_string())
                },
                now,
                |c, _| {
                    for m in &out {
                        c.remove_member(m);
                    }
                },
            )
            .map_err(|h| h.message().to_string())?;
        // The additions in `changed.released` are in `unsent_additions`. The relay has no row for a
        // decline: the member's device gets a released one when it sends its revocation again.
        if let Some(e) = &changed.keychain_error {
            eprintln!("yoke: the room's number couldn't be saved to the Keychain: {e}");
        }
        room.chains = Some(chains);
        self.room = room;
        // `write_room` above withdrew them, and it worked.
        self.publish_owners();
        Ok(())
    }

    /// The steps after the start, each saved before the next: rows, announcement, the switch to
    /// the new key, then the role links.
    fn key_change_steps(&mut self, members: &dyn Members) -> Result<(), String> {
        let keys = self.host_keys.clone().ok_or("no device key")?;
        let relay = members
            .keys()
            .ok_or("This relay can't keep room keys yet.")?;
        let host = keys.key.public().sign;
        let Some(mut c) = self.room.key_change.clone() else {
            return Ok(());
        };
        self.add_missing_rows(&keys, &mut c)?;
        if !c.rows.is_empty() {
            // The relay refuses every row of a write that has one for someone not let in there, and
            // people leave or are taken out after the rows are made. So the list is read at each
            // try. Whoever was taken out gets a change of their own (`rekey`).
            let list = members.list()?;
            self.note_missing(&list, crate::chat::now_ms() / 1000);
            let me = self.me.as_deref();
            // Nor does a device get one that was revoked, or whose member was removed, since its row
            // was made: let back in, that member's earlier devices are trusted no more. A device
            // trusted again later gets a new row (`add_missing_rows`).
            let trusted = self.may_get_rows();
            c.rows.retain(|r| {
                (trusted.iter()).any(|(m, d)| *m == r.body.member && d.id() == r.body.device)
            });
            let here = |r: &KeyRow| on_relay(&list, me, &r.body.member);
            // The host's own devices aren't on the list, and only its `hello` says who the host is.
            if me.is_none() && !c.rows.iter().all(here) {
                return Err("not connected to the relay yet".into());
            }
            c.rows.retain(here);
            self.room.key_change = Some(c.clone());
            self.save().map_err(|e| e.to_string())?;
            while !c.rows.is_empty() {
                let part = c.rows.len().min(ROWS_PER_WRITE);
                relay.put_rows(&c.rows[..part], &host)?;
                let sent = c.rows.drain(..part);
                c.sent.extend(sent.map(|r| (r.body.member, r.body.device)));
                self.room.key_change = Some(c.clone());
                self.save().map_err(|e| e.to_string())?;
            }
        }
        if !c.announced {
            let key = RoomKey::decode(&c.key).ok_or("bad key")?.at(c.epoch);
            let a = match c.announcement.clone() {
                Some(a) => a,
                None => {
                    let chains = self.room.chains.as_ref().ok_or("no chains")?;
                    let a = chains
                        .announce(&keys.key, &keys.numbers, &key, self.room.last_seq)
                        .map_err(|h| h.message().to_string())?;
                    c.announcement = Some(a.clone());
                    self.room.key_change = Some(c.clone());
                    self.save().map_err(|e| e.to_string())?;
                    a
                }
            };
            relay.put_epoch(c.epoch, &a)?;
            // The switch: from here the new key seals, and a member's frame under the old one is
            // dropped and answered with this announcement.
            c.announced = true;
            self.room.keys.push(EpochKey {
                epoch: c.epoch,
                key: c.key.clone(),
            });
            self.room.announcement = Some(a);
            self.room.key_change = Some(c.clone());
            // Before the save, so a save that fails leaves the room sealing with the key its
            // record holds; the next start reads the file again, which redoes the switch.
            self.key = key;
            self.save().map_err(|e| e.to_string())?;
        }
        while let Some((old, role)) = c.links.first().cloned() {
            // A link already made again in an earlier try isn't made twice.
            if let Some(was) = self.room.links.iter().find(|l| l.id == old).cloned() {
                let ls = members.links().ok_or("This relay can't make links.")?;
                // It stops when the old one would have. One that ran out, by this Mac's clock or
                // the relay's, is only retired. By this Mac's, without asking the relay: a link
                // that is over mustn't hold up the change because the relay can't make another.
                let made = match was.expires {
                    None => Some(ls.create_link(role, None)?),
                    Some(end) if end <= crate::chat::now_ms() => None,
                    Some(end) => ls.create_link_until(role, end)?,
                };
                if let Some((id, secret, created, expires)) = made {
                    self.room.invites.push(id.clone());
                    self.room.links.push(SecretLink {
                        id,
                        role,
                        secret,
                        created,
                        expires,
                        lasts: was.lasts,
                        by: was.by.clone(),
                        by_role: was.by_role,
                    });
                }
                // The old one leaves the list at once; retiring it at the relay is tried again
                // until it goes, and doesn't hold up the change.
                self.room.links.retain(|l| l.id != old);
                self.keep_revoked(&was, Some(crate::chat::now_ms()), Some(super::Maker::Host));
                self.room.retire_links.push(old.clone());
            }
            c.links.remove(0);
            self.room.key_change = Some(c.clone());
            self.save().map_err(|e| e.to_string())?;
        }
        self.retire_old_links(members);
        if c.why == Why::Migration {
            self.room.migrated = true;
        }
        self.note_missed(&c);
        self.room.key_change = None;
        self.save().map_err(|e| e.to_string())
    }

    /// The devices the host trusts, but for those of members who are out: their chains stand until
    /// the next key change begins.
    fn trusted_now(&self) -> Vec<(String, DevicePublic)> {
        let chains = self.room.chains.as_ref();
        let mut all = chains.map(HostChains::trusted_devices).unwrap_or_default();
        all.retain(|(m, _)| !self.room.taken_out.contains(m));
        all
    }

    /// `trusted_now`, but for those of members who may be out: a key change sends them no row.
    fn may_get_rows(&self) -> Vec<(String, DevicePublic)> {
        let mut all = self.trusted_now();
        all.retain(|(m, _)| !self.may_be_out(m));
        all
    }

    /// Change `c` is done. A trusted device it sent no row, whose member was away meanwhile, can't
    /// read the new epoch: it is kept with those the change missed.
    fn note_missed(&mut self, c: &KeyChange) {
        for (m, d) in self.trusted_now() {
            let device = (m, d.id());
            let known = c.sent.contains(&device) || self.room.key_missed.contains(&device);
            if !known {
                self.room.key_missed.push(device);
            }
        }
    }

    /// A row in change `c` for each device trusted since its rows were made (Try again, or an
    /// Admit): no later step would give it this epoch's key. Members who are out, or may be, get
    /// none.
    fn add_missing_rows(&mut self, keys: &HostKeys, c: &mut KeyChange) -> Result<(), String> {
        let Some(chains) = &self.room.chains else {
            return Ok(());
        };
        let mut new = self.may_get_rows();
        new.retain(|(m, d)| {
            let device = (m.clone(), d.id());
            let made = |r: &KeyRow| r.body.member == device.0 && r.body.device == device.1;
            !c.sent.contains(&device)
                && !self.room.key_missed.contains(&device)
                && !c.rows.iter().any(made)
        });
        if new.is_empty() {
            return Ok(());
        }
        chains
            .may_act(&keys.numbers)
            .map_err(|h| h.message().to_string())?;
        let key = RoomKey::decode(&c.key).ok_or("bad key")?.at(c.epoch);
        let rows = chains.rows_to(&keys.key, &key, new);
        c.rows.extend(rows.rows);
        self.room.key_missed.extend(rows.missed);
        self.room.key_change = Some(c.clone());
        self.save().map_err(|e| e.to_string())
    }

    /// Send the relay the countersigned additions a key change released, for those devices to
    /// read. What fails is tried again and doesn't hold up the change: a removal's can't wait.
    fn send_additions(&mut self, members: &dyn Members) {
        // While a removal's key change is due, the chain it ends still stands here.
        if self.room.unsent_additions.is_empty() || self.room.rekey {
            return;
        }
        match self.sent_additions(members) {
            Ok(unsent) if unsent == self.room.unsent_additions => {}
            Ok(unsent) => {
                self.room.unsent_additions = unsent;
                self.persist();
            }
            Err(e) => eprintln!("yoke: sending a device's countersignature: {e}"),
        }
    }

    /// `send_additions`, with those left for later: of someone the relay doesn't have let in, whom
    /// it takes nothing for, of someone who may have been taken out (`note_missing`), whose chain
    /// that ends, or whose write it refused. A device no longer trusted has nothing to
    /// send. Each member has a write of their own, since the relay takes all of one or none.
    fn sent_additions(&mut self, members: &dyn Members) -> Result<Vec<(String, String)>, String> {
        let relay = members
            .keys()
            .ok_or("This relay can't keep device chains yet.")?;
        let list = members.list()?;
        self.note_missing(&list, crate::chat::now_ms() / 1000);
        self.persist();
        let keys = self.host_keys.as_ref().ok_or("no device key")?;
        let chains = self.room.chains.as_ref().ok_or("no chains")?;
        let due = chains
            .additions(&keys.key, &keys.numbers, &self.room.unsent_additions)
            .map_err(|h| h.message().to_string())?;
        let mut unsent = Vec::new();
        for theirs in due.chunk_by(|a, b| a.body.member == b.body.member) {
            let member = &theirs[0].body.member;
            let sent = on_relay(&list, self.me.as_deref(), member)
                && !self.may_be_out(member)
                && (theirs.chunks(ROWS_PER_WRITE)).all(|part| {
                    let put = relay.put_chain(part);
                    put.inspect_err(|e| eprintln!("yoke: sending a device's countersignature: {e}"))
                        .is_ok()
                });
            if !sent {
                unsent.extend(theirs.iter().filter_map(|c| c.body.added()));
            }
        }
        Ok(unsent)
    }

    /// Retire at the relay the links a key change replaced, keeping those that fail to try again.
    pub fn retire_old_links(&mut self, members: &dyn Members) {
        let mut retired = false;
        for id in self.room.retire_links.clone() {
            match members.drop_invite(&id) {
                Ok(_) => {
                    self.room.retire_links.retain(|x| *x != id);
                    self.room.invites.retain(|x| *x != id);
                    retired = true;
                }
                Err(e) => eprintln!("yoke: retiring a link after a key change: {e}"),
            }
        }
        if retired {
            self.persist();
        }
    }
}

/// Whether the relay takes rows for `member`: someone its `list` has let in, or the host (`me`).
fn on_relay(list: &[Member], me: Option<&str>, member: &str) -> bool {
    me == Some(member) || (list.iter()).any(|m| m.id == member && m.admitted && !m.returning)
}

/// Seconds someone is missing from the relay's member list before they count as taken out: time for
/// the backlog's frames, which come after the list is read, to say they left.
const MISSING_FOR: u64 = 60;

/// Rows the relay takes in one write (`ROWS_PER_WRITE` in relay/src/roomKeys.ts).
const ROWS_PER_WRITE: usize = 100;

#[cfg(test)]
mod tests;
