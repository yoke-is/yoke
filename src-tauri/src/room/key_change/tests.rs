use super::*;
use crate::chat::Author;
use crate::device::epochs::{fingerprint, DeviceKeys};
use crate::device::numbers::{OUT_OF_STEP, UNLOCK};
use crate::device::{Body, Claim, Counted, MemberView, Statement};
use crate::room::tests::{host_room, send, FakeLinks, FakeSous};
use crate::room::{Frame, HostRoom, Links, Member, Sous};
use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex};

const ANN: &str = "user_ann";
const BO: &str = "user_bo";
const HOST_ID: &str = "user_host";

/// A Keychain item, shared so a room loaded again reads what the first one wrote. The flag set:
/// writes fail.
#[derive(Clone, Default)]
struct Kc(Arc<Mutex<Option<Vec<u8>>>>, Arc<AtomicBool>);

impl Vault for Kc {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.lock().unwrap().clone())
    }
    fn set(&self, b: &[u8]) -> Result<(), String> {
        if self.1.load(SeqCst) {
            return Err("Keychain write failed (-61)".into());
        }
        *self.0.lock().unwrap() = Some(b.to_vec());
        Ok(())
    }
}

/// The host's keys as the app would load them: the device key from its own item, each time.
fn keys(dev: &Kc, kc: &Kc) -> Arc<HostKeys> {
    Arc::new(HostKeys {
        key: DeviceKey::load_or_make(dev).unwrap(),
        numbers: RoomNumbers::new(Box::new(kc.clone())),
    })
}

/// The relay's member, link, key-row and epoch routes, as a stand-in that keeps what it's given.
#[derive(Default)]
struct Relay {
    /// Who is let in at the relay.
    members: RefCell<Vec<Member>>,
    links: FakeLinks,
    rows: RefCell<Vec<(KeyRow, String)>>,
    chain: RefCell<Vec<Countersign>>,
    /// How many announcements it had at each write of a device chain, one that fails included.
    chain_after: RefCell<Vec<usize>>,
    epochs: RefCell<Vec<(u64, Announcement)>>,
    dropped: RefCell<Vec<String>>,
    /// Set: storing a device chain fails.
    no_chain: Cell<bool>,
    /// The member whose device chain is full.
    full_chain: Cell<&'static str>,
    /// Set: storing key rows fails.
    no_rows: Cell<bool>,
    /// Set: storing an announcement fails.
    no_epoch: Cell<bool>,
    /// Set: retiring a link fails.
    no_drop: Cell<bool>,
}

impl Relay {
    /// However someone leaves, the relay drops their rows with them.
    fn take_out(&self, id: &str) {
        self.members.borrow_mut().retain(|m| m.id != id);
        self.rows.borrow_mut().retain(|(r, _)| r.body.member != id);
    }
}

impl Members for Relay {
    fn list(&self) -> Result<Vec<Member>, String> {
        Ok(self.members.borrow().clone())
    }
    fn admit(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn revoke(&self, id: &str) -> Result<bool, String> {
        self.take_out(id);
        Ok(true)
    }
    fn drop_invite(&self, id: &str) -> Result<bool, String> {
        if self.no_drop.get() {
            return Err("relay down".into());
        }
        self.dropped.borrow_mut().push(id.into());
        Ok(false)
    }
    fn invite(&self, _: RoomRole) -> Result<(String, String), String> {
        Err("not here".into())
    }
    fn links(&self) -> Option<&dyn crate::room::Links> {
        Some(&self.links)
    }
    fn keys(&self) -> Option<&dyn KeyRelay> {
        Some(self)
    }
}

impl KeyRelay for Relay {
    fn put_chain(&self, added: &[Countersign]) -> Result<(), String> {
        (self.chain_after.borrow_mut()).push(self.epochs.borrow().len());
        if self.no_chain.get() {
            return Err("relay down".into());
        }
        // All or none, as `writeChainRows` in relay/src/roomKeys.ts.
        if added.iter().any(|a| a.body.member == self.full_chain.get()) {
            return Err("too_many_rows".into());
        }
        let members = self.members.borrow();
        let let_in = |id: &str| members.iter().any(|m| m.id == id && m.admitted);
        if !(added.iter()).all(|a| a.body.member == HOST_ID || let_in(&a.body.member)) {
            return Err("no_member".into());
        }
        self.chain.borrow_mut().extend_from_slice(added);
        Ok(())
    }
    fn put_rows(&self, rows: &[KeyRow], signer: &str) -> Result<(), String> {
        if self.no_rows.get() {
            return Err("relay down".into());
        }
        // All or none, as `writeKeyRows` in relay/src/roomKeys.ts.
        let members = self.members.borrow();
        let let_in = |id: &str| members.iter().any(|m| m.id == id && m.admitted);
        if !(rows.iter()).all(|r| r.body.member == HOST_ID || let_in(&r.body.member)) {
            return Err("no_member".into());
        }
        let mut kept = self.rows.borrow_mut();
        kept.extend(rows.iter().map(|r| (r.clone(), signer.to_string())));
        Ok(())
    }
    fn put_epoch(&self, epoch: u64, a: &Announcement) -> Result<(), String> {
        if self.no_epoch.get() {
            return Err("relay down".into());
        }
        self.epochs.borrow_mut().push((epoch, a.clone()));
        Ok(())
    }
}

fn member(id: &str, name: &str) -> Member {
    Member {
        id: id.into(),
        name: name.into(),
        admitted: true,
        ..Default::default()
    }
}

fn hello() -> Frame {
    Frame {
        v: 1,
        kind: "hello".into(),
        seq: Some(0),
        member: Some(HOST_ID.into()),
        ..Frame::default()
    }
}

/// A room with Ann and Bo let in, and a live Viewer link.
fn room(dir: &std::path::Path, relay: &Relay) -> HostRoom {
    let mut h = host_room(dir);
    h.room.members = vec![member(ANN, "Ann"), member(BO, "Bo")];
    *relay.members.borrow_mut() = h.room.members.clone();
    h.link(RoomRole::Viewer, &relay.links).unwrap();
    h
}

#[test]
fn the_first_launch_changes_the_key_and_the_room_acts_on_nothing_until_it_has() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let host = DeviceKey::load_or_make(&dev).unwrap();
    let mut h = room(d.path(), &relay);
    let old_link = h.room.links[0].id.clone();
    let old_key = h.key.clone();
    relay.no_epoch.set(true);
    h.use_device_keys(keys(&dev, &kc), 1);
    assert!(h.migrating());
    // The first try stops at the announcement: the room is still changing its key.
    h.on_frame(hello(), &sous, &relay);
    assert!(h.migrating());
    assert_eq!(h.key_state().failed.as_deref(), Some("relay down"));
    assert_eq!(h.key.epoch(), 0, "epoch 0 seals until the change is done");

    // A guest's message under epoch 0 meanwhile is acted on not at all, and its seq stays.
    let f = send(&h, 7, ANN, "m1", serde_json::json!({"text": "hi"}));
    assert!(h.on_frame(f, &sous, &relay).is_empty());
    assert!(sous.sent.borrow().is_empty() && sous.to_cook.borrow().is_empty());
    assert_eq!(h.room.last_seq, 0);
    // Nor does the host's own thread go out under epoch 0.
    let sent = sous.send("x", None, &Author::default(), None).unwrap();
    assert!(h.broadcast(std::slice::from_ref(&sent)).is_empty());
    *sous.events.borrow_mut() = vec![sent];
    assert!(h.tick(&sous, true).is_empty());

    // The next connect finishes it.
    relay.no_epoch.set(false);
    h.on_frame(hello(), &sous, &relay);
    assert!(!h.migrating());
    assert!(h.room.migrated);
    assert_eq!(h.key.epoch(), 1);
    assert!(!h.tick(&sous, true).is_empty(), "what waited goes now");
    let (epoch, a) = relay.epochs.borrow()[0].clone();
    assert_eq!(epoch, 1);
    assert!(a.signed_by(&host.public().sign));
    assert_eq!(a.body.fingerprint, fingerprint(&h.key));
    assert_ne!(fingerprint(&h.key), fingerprint(&old_key.at(1)));
    // No member has a device yet, so no rows; both are listed as needing one.
    assert!(relay.rows.borrow().is_empty());
    assert_eq!(h.key_state().without_device, vec!["Ann", "Bo"]);
    // The Viewer link was made again and the old one retired.
    assert_eq!(h.room.links.len(), 1);
    assert_ne!(h.room.links[0].id, old_link);
    assert_eq!(h.room.links[0].role, RoomRole::Viewer);
    assert_eq!(*relay.dropped.borrow(), vec![old_link]);

    // Saved: loaded again, the room seals under epoch 1.
    let back = HostRoom::load(d.path(), "P").unwrap().unwrap();
    assert!(back.room.migrated);
    assert_eq!(back.key.epoch(), 1);
}

#[test]
fn a_change_that_stops_midway_goes_on_after_a_restart_with_the_same_announcement() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let host = DeviceKey::load_or_make(&dev).unwrap();
    let mut h = room(d.path(), &relay);
    // Ann's MacBook is trusted, so the change has a row to store.
    let mut chains = crate::device::HostChains::new("r1");
    chains
        .admit_device(&host, ANN, DeviceKey::random().public(), "Ann's MacBook", 1)
        .unwrap();
    h.room.chains = Some(chains);
    h.persist();
    relay.no_epoch.set(true);
    h.use_device_keys(keys(&dev, &kc), 1);
    h.on_frame(hello(), &sous, &relay);
    assert_eq!(relay.rows.borrow().len(), 1);
    let pending = h.room.key_change.clone().unwrap();
    let sent = pending.announcement.clone().unwrap();
    drop(h);

    // Yoke starts again: the change resumes from the announcement, not from the start.
    let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
    h.use_device_keys(keys(&dev, &kc), 2);
    assert!(h.halt.is_none(), "the file and the Keychain agree");
    assert!(h.migrating());
    // The room's seq has moved since: the announcement already made keeps its cutoff.
    h.room.last_seq = 50;
    relay.no_epoch.set(false);
    h.on_frame(hello(), &sous, &relay);
    assert_eq!(relay.rows.borrow().len(), 1, "the rows aren't stored twice");
    assert_eq!(relay.epochs.borrow()[0].1, sent);
    assert_eq!(h.key.epoch(), pending.epoch);
    assert_eq!(fingerprint(&h.key), sent.body.fingerprint);
    assert!(h.room.migrated);
}

#[test]
fn remove_wraps_the_new_key_to_every_remaining_device_and_none_of_the_removed_members() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let host = DeviceKey::load_or_make(&dev).unwrap();
    let (ann, bo) = (DeviceKey::random(), DeviceKey::random());
    let mut h = room(d.path(), &relay);
    let mut chains = crate::device::HostChains::new("r1");
    let counted = chains
        .admit_device(&host, ANN, ann.public(), "Ann's MacBook", 1)
        .unwrap();
    chains
        .admit_device(&host, BO, bo.public(), "Bo's Mac", 2)
        .unwrap();
    h.room.chains = Some(chains);
    h.persist();
    h.use_device_keys(keys(&dev, &kc), 1);
    h.on_frame(hello(), &sous, &relay);
    assert_eq!(h.key.epoch(), 1);
    assert_eq!(relay.rows.borrow().len(), 2, "the migration wraps to both");
    relay.rows.borrow_mut().clear();
    let link = h.room.links[0].id.clone();

    h.revoke(BO, &relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    let rows = relay.rows.borrow().clone();
    assert_eq!(rows.len(), 1);
    let (row, signer) = &rows[0];
    assert_eq!(
        (
            row.body.member.as_str(),
            row.body.device.clone(),
            row.body.epoch
        ),
        (ANN, ann.id(), 2)
    );
    assert_eq!(signer, &host.public().sign);
    // Bo's chain is gone from the room file, and the key change is recorded as done.
    let chains = h.room.chains.as_ref().unwrap();
    assert!(!chains.members.contains_key(BO));
    assert!(h.room.key_change.is_none() && !h.room.rekey);
    assert!(
        h.room.links.iter().all(|l| l.id != link),
        "links made again"
    );

    // Ann's Mac opens its row with the pinned host key and reads the new epoch.
    let mut on_ann = DeviceKeys::new("r1", ANN, &host.public().sign);
    let (_, a) = relay.epochs.borrow().last().cloned().unwrap();
    assert!(on_ann.announced(&a));
    let mut view = MemberView::pin(
        "r1",
        ANN,
        chains.chain_of(ANN).unwrap(),
        &host.public().sign,
    );
    view.apply(&counted).unwrap();
    assert_eq!(on_ann.take_row(&ann, &view, row), Ok(2));
}

const CY: &str = "user_cy";

/// A room past its migration with Ann, Bo and Cy let in, a device of each trusted.
fn migrated(dir: &std::path::Path, relay: &Relay, dev: &Kc, kc: &Kc) -> HostRoom {
    let host = DeviceKey::load_or_make(dev).unwrap();
    let mut h = room(dir, relay);
    h.room.members.push(member(CY, "Cy"));
    relay.members.borrow_mut().push(member(CY, "Cy"));
    let mut chains = crate::device::HostChains::new("r1");
    for (at, id) in (1..).zip([ANN, BO, CY]) {
        chains
            .admit_device(&host, id, DeviceKey::random().public(), "A Mac", at)
            .unwrap();
    }
    h.room.chains = Some(chains);
    h.persist();
    h.use_device_keys(keys(dev, kc), 1);
    h.on_frame(hello(), &FakeSous::default(), relay);
    assert_eq!((h.key.epoch(), relay.rows.borrow().len()), (1, 3));
    relay.rows.borrow_mut().clear();
    h.merge_read(relay.list().unwrap(), h.changes());
    h
}

/// Anyone noted as missing has been for a minute.
fn a_minute_later(h: &mut HostRoom) {
    for (_, since) in &mut h.room.missing {
        *since -= MISSING_FOR;
    }
}

/// The relay's word that `id` is out, with what else it says of it.
fn out(seq: u64, id: &str, more: Frame) -> Frame {
    Frame {
        v: 1,
        kind: "member".into(),
        seq: Some(seq),
        from: Some("relay".into()),
        member: Some(id.into()),
        left: Some(true),
        ..more
    }
}

#[test]
fn everyone_a_domain_takes_out_is_shut_out_by_one_key_change_also_after_a_restart() {
    let closed = Frame {
        taken_out: Some(true),
        ..Frame::default()
    };
    let lapsed = Frame {
        left_domain: Some("ibm.com".into()),
        ..Frame::default()
    };
    for why in [closed, lapsed] {
        let d = tempfile::tempdir().unwrap();
        let (relay, sous) = (Relay::default(), FakeSous::default());
        let (dev, kc) = (Kc::default(), Kc::default());
        let mut h = migrated(d.path(), &relay, &dev, &kc);
        let link = h.room.links[0].id.clone();
        relay.take_out(BO);
        relay.take_out(CY);
        h.on_frame(out(1, BO, why.clone()), &sous, &relay);
        h.on_frame(out(2, CY, why), &sous, &relay);
        assert!(h.member(BO).is_none() && h.member(CY).is_none());
        assert_eq!(h.key.epoch(), 1, "not once for each of them");
        drop(h);

        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        h.use_device_keys(keys(&dev, &kc), 2);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), 2);
        let to: Vec<String> = (relay.rows.borrow().iter())
            .map(|(row, _)| row.body.member.clone())
            .collect();
        assert_eq!(to, [ANN]);
        let chains = &h.room.chains.as_ref().unwrap().members;
        assert!(chains.contains_key(ANN) && !chains.contains_key(BO) && !chains.contains_key(CY));
        assert!(h.room.links.iter().all(|l| l.id != link), "links too");
        // Done: the next try has nothing to do.
        assert!(h.room.taken_out.is_empty() && !h.room.rekey);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), 2);
    }
}

#[test]
fn someone_who_leaves_by_themselves_changes_no_key_and_keeps_their_devices() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    relay.take_out(BO);
    // The host's app was away: the member list comes before the frame that says Bo left.
    h.merge_read(relay.list().unwrap(), h.changes());
    // Too soon to say Bo was taken out: the frame may be next.
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 1);
    a_minute_later(&mut h);
    h.on_frame(out(1, BO, Frame::default()), &FakeSous::default(), &relay);
    assert!(h.member(BO).is_none());
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 1);
    assert!(h.room.chains.as_ref().unwrap().members.contains_key(BO));

    // Nor do the devices Bo keeps stop a later change, though the relay takes no row for them.
    h.revoke(CY, &relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    let rows = relay.rows.borrow();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].0.body.member, ANN);
}

#[test]
fn a_take_out_the_host_never_heard_of_changes_the_key_once() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    // Bo's frame aged out of the backlog while the host's app was away.
    relay.take_out(BO);
    for _ in 0..2 {
        h.merge_read(relay.list().unwrap(), h.changes());
        a_minute_later(&mut h);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), 2);
    }
    let chains = &h.room.chains.as_ref().unwrap().members;
    assert!(chains.contains_key(ANN) && !chains.contains_key(BO));
}

#[test]
fn someone_waiting_again_after_a_take_out_the_host_never_heard_of_loses_their_devices() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    relay.take_out(BO);
    relay.members.borrow_mut().push(Member {
        admitted: false,
        ..member(BO, "Bo")
    });
    h.merge_read(relay.list().unwrap(), h.changes());
    assert!(h.member(BO).is_some_and(|m| !m.admitted));
    // Yoke quits before that is settled, then reads the list again.
    drop(h);
    let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
    h.use_device_keys(keys(&dev, &kc), 2);
    h.on_frame(hello(), &FakeSous::default(), &relay);
    h.merge_read(relay.list().unwrap(), h.changes());
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert!(!h.room.chains.as_ref().unwrap().members.contains_key(BO));
}

#[test]
fn someone_who_stops_waiting_after_a_take_out_the_host_never_heard_of_still_changes_the_key() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    relay.take_out(BO);
    relay.members.borrow_mut().push(Member {
        admitted: false,
        ..member(BO, "Bo")
    });
    h.merge_read(relay.list().unwrap(), h.changes());
    assert!(h.member(BO).is_some_and(|m| !m.admitted));
    // Bo stops waiting before that is settled, and the host misses that frame too.
    relay.take_out(BO);
    h.merge_read(relay.list().unwrap(), h.changes());
    assert!(h.member(BO).is_none());
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert!(!h.room.chains.as_ref().unwrap().members.contains_key(BO));
}

#[test]
fn someone_back_through_a_link_gets_no_key_until_the_host_admits_them() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    // Taken out and back in through a role link, all while the host's app was away.
    let bo = |returning| Member {
        returning,
        ..member(BO, "Bo")
    };
    let set = |returning| {
        relay.take_out(BO);
        relay.members.borrow_mut().push(bo(returning));
    };
    set(true);
    // A change already under way has a row for Bo: it isn't stored.
    h.start_key_change(Why::Remove(CY.into()), 1).unwrap();
    h.merge_read(relay.list().unwrap(), h.changes());
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 3, "Bo was out, so the key changes");
    assert!(relay.rows.borrow().iter().all(|(r, _)| r.body.member != BO));
    assert!(!h.room.chains.as_ref().unwrap().members.contains_key(BO));
    // Still waiting for the host, at every read of the list: nothing more to change.
    for _ in 0..2 {
        h.merge_read(relay.list().unwrap(), h.changes());
    }
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 3);
    // Admitted, they count as let in again: going missing after that is noticed.
    set(false);
    h.merge_read(relay.list().unwrap(), h.changes());
    relay.take_out(BO);
    h.merge_read(relay.list().unwrap(), h.changes());
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 4);
}

#[test]
fn a_second_take_out_while_the_host_is_away_changes_the_key_too() {
    let d = tempfile::tempdir().unwrap();
    let (relay, sous) = (Relay::default(), FakeSous::default());
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let closed = || Frame {
        taken_out: Some(true),
        ..Frame::default()
    };
    relay.take_out(BO);
    h.on_frame(out(1, BO, closed()), &sous, &relay);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    // Bo came back and was taken out again, and only the second take-out reached this Mac.
    assert!(h.member(BO).is_none());
    h.on_frame(out(5, BO, closed()), &sous, &relay);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 3);
}

#[test]
fn nobody_is_taken_out_for_not_having_come_to_a_moved_room_yet() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    h.room = (h.room).moved_to("https://other.test", "r1", "org_1", HOST_ID, 0);
    relay.members.borrow_mut().clear();
    h.merge_read(relay.list().unwrap(), h.changes());
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 1);
    assert_eq!(h.room.chains.as_ref().unwrap().members.len(), 3);
}

#[test]
fn a_key_for_the_hosts_own_other_mac_waits_until_the_relay_says_who_the_host_is() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let host = DeviceKey::load_or_make(&dev).unwrap();
    let mut h = room(d.path(), &relay);
    let mut chains = crate::device::HostChains::new("r1");
    chains
        .admit_device(&host, HOST_ID, DeviceKey::random().public(), "Mac", 1)
        .unwrap();
    h.room.chains = Some(chains);
    h.room.migrated = true;
    h.persist();
    h.use_device_keys(keys(&dev, &kc), 1);
    h.revoke(BO, &relay).unwrap();
    assert_eq!(h.key.epoch(), 0);
    h.on_frame(hello(), &FakeSous::default(), &relay);
    assert_eq!(h.key.epoch(), 1);
    assert_eq!(relay.rows.borrow()[0].0.body.member, HOST_ID);
}

#[test]
fn a_take_out_during_a_change_does_not_stop_it() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    // A change began, with a row for Bo not stored yet, when a domain took Bo out.
    h.start_key_change(Why::Remove(CY.into()), 1).unwrap();
    relay.take_out(BO);
    let closed = Frame {
        taken_out: Some(true),
        ..Frame::default()
    };
    h.on_frame(out(1, BO, closed), &FakeSous::default(), &relay);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 3, "that change, then one without Bo");
    assert!(relay.rows.borrow().iter().all(|(r, _)| r.body.member != BO));
    assert!(!h.room.chains.as_ref().unwrap().members.contains_key(BO));
}

#[test]
fn a_link_made_again_keeps_who_made_it_and_their_role() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = room(d.path(), &relay);
    // A Team lead made it, so a Team lead may still revoke the one made in its place.
    h.room.links[0].by = Some(crate::room::Maker::Owner(ANN.into()));
    h.room.links[0].by_role = Some(RoomRole::Lead);
    let old = h.room.links[0].id.clone();
    h.use_device_keys(keys(&dev, &kc), 1);
    h.on_frame(hello(), &sous, &relay);
    assert!(h.room.migrated);
    assert_eq!(h.room.links.len(), 1);
    assert_ne!(h.room.links[0].id, old);
    assert_eq!(
        h.room.links[0].by,
        Some(crate::room::Maker::Owner(ANN.into()))
    );
    assert_eq!(h.room.links[0].by_role, Some(RoomRole::Lead));
}

#[test]
fn a_link_made_again_stops_when_the_one_it_replaces_would_have() {
    const DAY: u64 = 86_400_000;
    let now = crate::chat::now_ms();
    // Until revoked, six days left of a week, and one that ran out: that one isn't made again.
    for (lasts, expires, made) in [
        (None, None, true),
        (Some(7 * DAY), Some(now + 6 * DAY), true),
        (Some(7 * DAY), Some(now - 1), false),
    ] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        *relay.links.now.borrow_mut() = now;
        let sous = FakeSous::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let mut h = room(d.path(), &relay);
        h.room.links[0].expires = expires;
        h.room.links[0].lasts = lasts;
        let old = h.room.links[0].id.clone();
        h.use_device_keys(keys(&dev, &kc), 1);
        h.on_frame(hello(), &sous, &relay);
        assert!(h.room.migrated);
        assert!(h.room.links.iter().all(|l| l.id != old));
        assert_eq!(
            h.room.links.first().map(|l| (l.lasts, l.expires)),
            made.then_some((lasts, expires)),
            "{expires:?}"
        );
        assert!(h.room.revoked_links.iter().any(|r| r.id == old));
    }
}

#[test]
fn a_year_link_keeps_its_end_and_its_length_through_two_key_changes() {
    const DAY: u64 = 86_400_000;
    let now = crate::chat::now_ms();
    let end = now + 364 * DAY;
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    *relay.links.now.borrow_mut() = now;
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = room(d.path(), &relay);
    h.room.links[0].expires = Some(end);
    h.room.links[0].lasts = Some(365 * DAY);
    let mut ids = vec![h.room.links[0].id.clone()];
    h.use_device_keys(keys(&dev, &kc), 1);
    for epoch in [1, 2] {
        if epoch == 1 {
            h.on_frame(hello(), &sous, &relay);
        } else {
            h.revoke(BO, &relay).unwrap();
        }
        assert_eq!(h.key.epoch(), epoch);
        let l = &h.room.links[0];
        assert!(!ids.contains(&l.id), "made again");
        ids.push(l.id.clone());
        assert_eq!(
            (h.room.links.len(), l.lasts, l.expires),
            (1, Some(365 * DAY), Some(end)),
            "after change {epoch}"
        );
        // The relay ends it then too.
        let held = relay.links.invites().unwrap().invites;
        assert_eq!(
            held.iter().find(|i| i.id == l.id).unwrap().expires,
            Some(end)
        );
    }
}

#[test]
fn a_link_that_has_ended_by_either_clock_is_not_made_again() {
    const MINUTE: u64 = 60_000;
    let now = crate::chat::now_ms();
    // Half an hour left by this Mac's clock, on a relay an hour ahead. Then ended by this Mac's
    // clock, on a relay an hour behind and on one that can't make such a link: neither is asked,
    // so a link that is over never holds up a key change.
    for (relay_now, end, no_until) in [
        (now + 60 * MINUTE, now + 30 * MINUTE, false),
        (now - 60 * MINUTE, now - 30 * MINUTE, false),
        (now, now - 30 * MINUTE, true),
    ] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        *relay.links.now.borrow_mut() = relay_now;
        relay.links.no_until.set(no_until);
        let sous = FakeSous::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let mut h = room(d.path(), &relay);
        h.room.links[0].expires = Some(end);
        h.room.links[0].lasts = Some(60 * MINUTE);
        let old = h.room.links[0].id.clone();
        h.use_device_keys(keys(&dev, &kc), 1);
        h.on_frame(hello(), &sous, &relay);
        assert!(h.room.migrated);
        assert!(h.room.links.is_empty());
        // Only the old link was ever at the relay.
        assert_eq!(relay.links.invites().unwrap().invites.len(), 1);
        assert_eq!(*relay.dropped.borrow(), vec![old]);
        assert!(h.room.retire_links.is_empty());
    }
}

#[test]
fn a_relay_that_cannot_retire_the_old_links_does_not_stop_the_change() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = room(d.path(), &relay);
    let old = h.room.links[0].id.clone();
    relay.no_drop.set(true);
    h.use_device_keys(keys(&dev, &kc), 1);
    h.on_frame(hello(), &sous, &relay);
    assert!(h.room.migrated && h.room.key_change.is_none());
    assert!(h.room.links.iter().all(|l| l.id != old));
    assert_eq!(h.room.retire_links, vec![old.clone()]);
    // Retired at the next connect, once the relay takes it.
    relay.no_drop.set(false);
    h.on_frame(hello(), &sous, &relay);
    assert!(h.room.retire_links.is_empty());
    assert_eq!(*relay.dropped.borrow(), vec![old.clone()]);
    assert!(!h.room.invites.contains(&old));
}

#[test]
fn a_room_without_the_host_s_device_keys_never_changes_its_key() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let mut h = room(d.path(), &relay);
    let link = h.room.links[0].id.clone();
    assert!(!h.migrating());
    h.on_frame(hello(), &sous, &relay);
    h.revoke(BO, &relay).unwrap();
    let closed = Frame {
        taken_out: Some(true),
        ..Frame::default()
    };
    h.room.members.push(member(CY, "Cy"));
    h.on_frame(out(1, CY, closed), &sous, &relay);
    assert!(h.member(CY).is_none() && h.room.taken_out.is_empty());
    assert_eq!(h.key.epoch(), 0);
    assert!(relay.epochs.borrow().is_empty() && relay.rows.borrow().is_empty());
    assert!(!h.room.migrated && !h.room.rekey && h.room.key_change.is_none());
    assert_eq!(h.room.links[0].id, link);
    // And a guest's message is handled as before.
    let f = send(&h, 3, ANN, "m1", serde_json::json!({"text": "hi"}));
    h.on_frame(f, &sous, &relay);
    assert_eq!(h.room.last_seq, 3);
}

#[test]
fn a_room_out_of_step_with_the_keychain_starts_no_key_change() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    // This Mac's Keychain has a number for the room; its file has none: restored from before.
    RoomNumbers::new(kc.clone()).raise("r1", 5).unwrap();
    let mut h = room(d.path(), &relay);
    h.use_device_keys(keys(&dev, &kc), 1);
    assert_eq!(h.key_state().halt, Some(OUT_OF_STEP));
    h.on_frame(hello(), &sous, &relay);
    assert!(relay.epochs.borrow().is_empty());
    assert_eq!(h.key.epoch(), 0);
    assert!(h.room.key_change.is_none());
    assert_eq!(h.key_state().failed.as_deref(), Some(OUT_OF_STEP));
    // Such a room acts on nothing (K2a), whether or not it was migrated.
    h.room.migrated = true;
    let f = send(&h, 4, ANN, "m1", serde_json::json!({"text": "hi"}));
    assert!(h.on_frame(f, &sous, &relay).is_empty());
    assert!(sous.sent.borrow().is_empty() && sous.to_cook.borrow().is_empty());
    assert_eq!(h.room.last_seq, 0);
}

#[test]
fn after_a_remove_nothing_is_accepted_under_the_old_key_past_the_announced_cutoff() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = room(d.path(), &relay);
    h.use_device_keys(keys(&dev, &kc), 1);
    h.on_frame(hello(), &sous, &relay);
    assert_eq!(h.key.epoch(), 1);
    let epoch_one = h.key.clone();
    h.room.last_seq = 10;
    relay.no_epoch.set(true);
    h.revoke(BO, &relay).unwrap();
    // The announcement is made, with cutoff 10, but not stored: the old key still seals.
    let cutoff = h
        .room
        .key_change
        .as_ref()
        .unwrap()
        .announcement
        .clone()
        .unwrap();
    assert_eq!(cutoff.body.last_seq, 10);
    assert_eq!(h.key.epoch(), 1);
    // A message under it now isn't acted on, and its seq stays at the cutoff.
    let f = send(&h, 11, ANN, "m1", serde_json::json!({"text": "hi"}));
    assert!(h.on_frame(f.clone(), &sous, &relay).is_empty());
    assert!(sous.sent.borrow().is_empty() && sous.to_cook.borrow().is_empty());
    assert_eq!(h.room.last_seq, 10);
    // The socket stays up: the relay loop's minute retry finishes it, with no new hello.
    relay.no_epoch.set(false);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    // The relay sends it again only on a new connection, which the loop makes now.
    assert!(h.catch_up_due());
    h.on_frame(hello(), &sous, &relay);
    assert!(!h.frozen());
    // Sent again after the switch, it is dropped, and Ann is told the new epoch.
    let out = h.on_frame(f, &sous, &relay);
    assert!(sous.sent.borrow().is_empty() && sous.to_cook.borrow().is_empty());
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].kind, crate::room::EPOCH);
    assert_ne!(fingerprint(&h.key), fingerprint(&epoch_one));
}

#[test]
fn a_removal_during_a_change_gets_another_change_without_the_removed_member() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let host = DeviceKey::load_or_make(&dev).unwrap();
    let (ann, bo) = (DeviceKey::random(), DeviceKey::random());
    let mut h = room(d.path(), &relay);
    let mut chains = crate::device::HostChains::new("r1");
    chains
        .admit_device(&host, ANN, ann.public(), "Ann's MacBook", 1)
        .unwrap();
    chains
        .admit_device(&host, BO, bo.public(), "Bo's Mac", 2)
        .unwrap();
    h.room.chains = Some(chains);
    h.persist();
    relay.no_epoch.set(true);
    h.use_device_keys(keys(&dev, &kc), 1);
    // The migration's rows wrap epoch 1 to Bo too; then the host removes him mid-change.
    h.on_frame(hello(), &sous, &relay);
    h.revoke(BO, &relay).unwrap();
    assert!(h.room.rekey);
    relay.rows.borrow_mut().clear();
    relay.no_epoch.set(false);
    h.on_frame(hello(), &sous, &relay);
    assert_eq!(h.key.epoch(), 2, "a second change follows the first");
    let epochs: Vec<u64> = relay.epochs.borrow().iter().map(|(e, _)| *e).collect();
    assert_eq!(epochs, vec![1, 2]);
    let rows = relay.rows.borrow();
    let two: Vec<_> = rows.iter().filter(|(r, _)| r.body.epoch == 2).collect();
    assert_eq!(two.len(), 1);
    assert_eq!(two[0].0.body.device, ann.id());
    assert!(!h.room.rekey && h.room.key_change.is_none());
}

#[test]
fn rows_and_announcements_go_to_the_relay_in_the_shape_it_takes() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let host = DeviceKey::load_or_make(&dev).unwrap();
    let ann = DeviceKey::random();
    let mut h = room(d.path(), &relay);
    let mut chains = crate::device::HostChains::new("r1");
    chains
        .admit_device(&host, ANN, ann.public(), "Ann's MacBook", 1)
        .unwrap();
    h.room.chains = Some(chains);
    h.persist();
    h.use_device_keys(keys(&dev, &kc), 1);
    h.on_frame(hello(), &sous, &relay);
    let (row, signer) = relay.rows.borrow()[0].clone();
    let wire = row.wire(&signer);
    let mut fields: Vec<&str> = wire
        .as_object()
        .unwrap()
        .keys()
        .map(|k| k.as_str())
        .collect();
    fields.sort();
    // relay/src/roomKeys.ts `keyRows`: exactly these six.
    assert_eq!(
        fields,
        vec![
            "device",
            "epoch",
            "member",
            "signature",
            "signer",
            "wrapped"
        ]
    );
    assert_eq!(wire["epoch"], 1);
    assert_eq!(wire["member"], ANN);
    assert_eq!(wire["device"], ann.id());
    assert_eq!(wire["signer"], host.public().sign);
    let b64 = |v: &serde_json::Value| {
        let s = v.as_str().unwrap();
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    assert!(b64(&wire["wrapped"]) && b64(&wire["signature"]) && b64(&wire["signer"]));
    assert_eq!(wire["device"].as_str().unwrap().len(), 22);
    assert!(wire["wrapped"].as_str().unwrap().len() <= 1024);
    // Read back from the relay, the row is the one signed, and Ann's Mac opens it.
    let back = KeyRow::from_wire(&wire, "r1", &host.public().sign).unwrap();
    assert_eq!(back, row);
    // An announcement travels as one base64url string, and reads back as the one signed.
    let (_, a) = relay.epochs.borrow()[0].clone();
    let text = a.wire();
    assert!(b64(&serde_json::Value::String(text.clone())) && text.len() <= 4096);
    assert_eq!(Announcement::from_wire(&text), Some(a));
}

#[test]
fn a_member_with_a_trusted_device_is_not_listed_as_needing_one() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let host = DeviceKey::random();
    let mut h = room(d.path(), &relay);
    let mut chains = crate::device::HostChains::new("r1");
    chains
        .admit_device(&host, ANN, DeviceKey::random().public(), "Ann's MacBook", 1)
        .unwrap();
    h.room.chains = Some(chains);
    h.room.members.push(Member {
        admitted: false,
        ..member("user_cy", "Cy")
    });
    assert_eq!(h.without_device(), vec!["Bo"]);
}

#[test]
fn a_row_one_of_the_members_devices_signed_reads_back_as_that_devices() {
    let (host, ann, ipad) = (
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let key = RoomKey::random().at(3);
    let row = KeyRow::by_device(&ann, &key, "r1", ANN, &ipad.public()).unwrap();
    let wire = row.wire(&host.public().sign);
    assert_eq!(wire["signer"], ann.id());
    assert_eq!(
        KeyRow::from_wire(&wire, "r1", &host.public().sign),
        Some(row)
    );
    // A signer that is neither the pinned host key nor a device id is no row at all.
    let other = DeviceKey::random().public().sign;
    let mut forged = wire.clone();
    forged["signer"] = serde_json::Value::String(other);
    assert_eq!(KeyRow::from_wire(&forged, "r1", &host.public().sign), None);
}

/// `migrated`, its rows cleared, with a new Mac of Ann's and one of Bo's admitted while the
/// Keychain couldn't be written.
fn two_waiting(
    dir: &std::path::Path,
    relay: &Relay,
    dev: &Kc,
    kc: &Kc,
) -> (HostRoom, DeviceKey, DeviceKey) {
    let mut h = migrated(dir, relay, dev, kc);
    let (ann, bo) = (DeviceKey::random(), DeviceKey::random());
    let k = keys(dev, kc);
    let mut chains = h.room.chains.clone().unwrap();
    kc.1.store(true, SeqCst);
    for (id, d) in [(ANN, &ann), (BO, &bo)] {
        let held = chains
            .change(
                &k.key,
                &k.numbers,
                |_| Ok(()),
                5,
                |c, host| {
                    c.admit_device(host, id, d.public(), "A new Mac", 5)
                        .unwrap()
                },
            )
            .unwrap();
        assert!(held.released.is_empty());
    }
    h.room.chains = Some(chains);
    h.persist();
    (h, ann, bo)
}

fn wrapped_to(relay: &Relay) -> Vec<String> {
    let rows = relay.rows.borrow();
    rows.iter().map(|(r, _)| r.body.device.clone()).collect()
}

#[test]
fn a_key_change_that_releases_a_waiting_device_sends_its_countersignature_and_its_row() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
    kc.1.store(false, SeqCst);
    // The relay refuses the countersignature at first: the removal's key change goes on.
    relay.no_chain.set(true);
    h.revoke(BO, &relay).unwrap();
    assert!(h.room.key_change.is_none());
    assert_eq!(h.key.epoch(), 2);
    assert!(relay.chain.borrow().is_empty());
    // Yoke starts again, and sends it at its next minute.
    drop(h);
    let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
    h.use_device_keys(keys(&dev, &kc), 9);
    assert!(h.room.chains.as_ref().unwrap().waiting().is_empty());
    relay.no_chain.set(false);
    h.retry_key_change(&relay).unwrap();
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);

    let to = wrapped_to(&relay);
    assert_eq!(to.len(), 3, "Ann's two Macs and Cy's");
    assert!(to.contains(&ann.id()) && !to.contains(&bo.id()));
    let sent = relay.chain.borrow().clone();
    assert_eq!(sent.len(), 1, "hers alone, once");
    let host = DeviceKey::load_or_make(&dev).unwrap().public().sign;
    let chain = h.room.chains.as_ref().unwrap().chain_of(ANN).unwrap();
    let mut view = MemberView::pin("r1", ANN, chain, &host);
    view.apply(&sent[0]).unwrap();
    assert!(view.trusts(&ann.id()));
}

#[test]
fn a_key_change_the_keychain_cant_record_leaves_waiting_devices_out() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, _) = two_waiting(d.path(), &relay, &dev, &kc);
    h.revoke(BO, &relay).unwrap();
    assert!(h.room.key_change.is_none(), "a removal goes ahead");
    let to = wrapped_to(&relay);
    assert_eq!(to.len(), 2, "Ann's first Mac and Cy's");
    assert!(!to.contains(&ann.id()));
    assert!(relay.chain.borrow().is_empty());
    assert_eq!(h.room.chains.as_ref().unwrap().waiting().len(), 1);
}

#[test]
fn a_countersigned_addition_goes_to_the_relay_in_the_shape_it_takes() {
    let (host, ann) = (DeviceKey::random(), DeviceKey::random());
    let mut chains = crate::device::HostChains::new("r1");
    let added = chains
        .admit_device(&host, ANN, ann.public(), "Ann's MacBook", 1)
        .unwrap();
    let wire = added.wire().unwrap();
    let mut fields: Vec<_> = wire.as_object().unwrap().keys().cloned().collect();
    fields.sort();
    // relay/src/roomKeys.ts `chainRows`: exactly these six.
    assert_eq!(
        fields,
        [
            "device",
            "member",
            "revoked",
            "signature",
            "signer",
            "statement"
        ]
    );
    assert_eq!(
        (&wire["member"], &wire["device"]),
        (&ANN.into(), &ann.id().into())
    );
    assert_eq!(wire["signer"], host.public().sign);
    assert!(wire["revoked"].is_null());
    let b64 = |v: &serde_json::Value, max: usize| {
        let s = v.as_str().unwrap();
        !s.is_empty()
            && s.len() <= max
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    assert!(b64(&wire["statement"], 4096) && b64(&wire["signature"], 128));
    use base64::Engine;
    let body = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(wire["statement"].as_str().unwrap())
        .unwrap();
    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body, serde_json::to_value(&added.body).unwrap());
    let gone = chains
        .host_revoke(&host, ANN, &ann.id(), vec![], 2)
        .unwrap();
    assert!(gone.wire().is_none());
}

#[test]
fn a_countersignature_waits_for_its_own_member_alone_to_be_let_in_at_the_relay() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
    kc.1.store(false, SeqCst);
    let list = relay.members.borrow().clone();
    relay.take_out(ANN);
    h.revoke(CY, &relay).unwrap();
    h.retry_key_change(&relay).unwrap();
    let sent = || -> Vec<_> {
        let chain = relay.chain.borrow();
        chain.iter().map(|c| c.body.added().unwrap().1).collect()
    };
    assert_eq!(sent(), [bo.id()]);
    // Ann is back, but it waits for the frame that says they had left by themselves.
    *relay.members.borrow_mut() = list;
    h.retry_key_change(&relay).unwrap();
    assert_eq!(sent(), [bo.id()]);
    h.on_frame(out(1, ANN, Frame::default()), &FakeSous::default(), &relay);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(sent(), [bo.id(), ann.id()]);
    assert_eq!(h.room.unsent_additions, []);
}

#[test]
fn a_trusted_mac_admitted_once_more_gets_its_newest_countersignature() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let k = keys(&dev, &kc);
    let mut chains = h.room.chains.clone().unwrap();
    let ann = chains.members[ANN]
        .devices
        .values()
        .next()
        .unwrap()
        .public
        .clone();
    kc.1.store(true, SeqCst);
    let held = chains
        .change(
            &k.key,
            &k.numbers,
            |_| Ok(()),
            5,
            |c, host| {
                c.admit_device(host, ANN, ann.clone(), "Ann's Mac", 5)
                    .unwrap()
            },
        )
        .unwrap();
    h.room.chains = Some(chains);
    h.persist();
    kc.1.store(false, SeqCst);
    h.revoke(BO, &relay).unwrap();
    let sent: Vec<_> = relay.chain.borrow().iter().map(|c| c.body.number).collect();
    assert_eq!(sent, [held.value.body.number]);
    assert_eq!(wrapped_to(&relay).len(), 2, "one row each for Ann and Cy");
}

#[test]
fn a_member_whose_chain_is_full_holds_up_no_one_elses_countersignature() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
    kc.1.store(false, SeqCst);
    relay.full_chain.set(ANN);
    h.revoke(CY, &relay).unwrap();
    let sent: Vec<_> = (relay.chain.borrow().iter())
        .map(|c| c.body.added().unwrap().1)
        .collect();
    assert_eq!(sent, [bo.id()]);
    assert_eq!(h.room.unsent_additions, [(ANN.to_string(), ann.id())]);
}

#[test]
fn a_decline_a_key_change_released_reaches_the_device_that_sends_its_revocation_again() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let k = keys(&dev, &kc);
    let (one, two) = (DeviceKey::random(), DeviceKey::random());
    let mut chains = h.room.chains.clone().unwrap();
    let mut change = |op: &dyn Fn(&mut HostChains, &DeviceKey)| {
        chains
            .change(&k.key, &k.numbers, |_| Ok(()), 5, |c, host| op(c, host))
            .unwrap()
            .released
    };
    let let_in = change(&|c, host| {
        for d in [&one, &two] {
            c.admit_device(host, ANN, d.public(), "A Mac", 5).unwrap();
        }
    });
    let chain = h.room.chains.as_ref().unwrap().chain_of(ANN).unwrap();
    let Counted::Add { admission, .. } = &let_in[0].body.counted else {
        panic!("an admission is an addition");
    };
    let revocation = Statement::sign(
        &one,
        Body {
            room: "r1".into(),
            member: ANN.into(),
            chain: chain.into(),
            admission: admission.clone(),
            claim: Claim::Revoke {
                target: two.id(),
                keep: vec![],
                listed: vec![],
                at: 6,
            },
        },
    );
    kc.1.store(true, SeqCst);
    let held = change(&|c, host| {
        c.accept(host, revocation.clone()).unwrap();
        c.decline(host, &revocation).unwrap();
    });
    assert!(held.is_empty());
    h.room.chains = Some(chains);
    h.persist();
    kc.1.store(false, SeqCst);
    h.revoke(BO, &relay).unwrap();
    assert!(relay.chain.borrow().is_empty());

    let mut chains = h.room.chains.clone().unwrap();
    assert!(chains.waiting().is_empty());
    let again = chains
        .change(
            &k.key,
            &k.numbers,
            |_| Ok(()),
            7,
            |c, host| {
                c.accept(host, revocation.clone()).unwrap();
            },
        )
        .unwrap()
        .released;
    assert!(
        matches!(&again[..], [c] if matches!(&c.body.counted, Counted::Decline { target, .. } if *target == two.id()))
    );
}

/// The epoch `device`, one of Ann's, can read from what the relay holds.
fn epoch_read(h: &HostRoom, relay: &Relay, dev: &Kc, device: &DeviceKey) -> Option<u64> {
    let host = DeviceKey::load_or_make(dev).unwrap().public().sign;
    let mut on_it = DeviceKeys::new("r1", ANN, &host);
    for (_, a) in relay.epochs.borrow().iter() {
        assert!(on_it.announced(a));
    }
    let chain = h.room.chains.as_ref().unwrap().chain_of(ANN).unwrap();
    let view = MemberView::pin("r1", ANN, chain, &host);
    for (row, _) in relay.rows.borrow().iter() {
        if row.body.device == device.id() {
            on_it.take_row(device, &view, row).unwrap();
        }
    }
    on_it.current()
}

/// Where a key change can stop: at its rows, its announcement or its links.
const STOPS: [&str; 3] = ["rows", "announcement", "links"];

/// Makes a key change stop at `at`, or lets it go on.
fn stopped(h: &mut HostRoom, relay: &Relay, at: &str, on: bool) {
    const DAY: u64 = 86_400_000;
    match at {
        "rows" => relay.no_rows.set(on),
        "announcement" => relay.no_epoch.set(on),
        _ => {
            h.room.links[0].expires = Some(crate::chat::now_ms() + DAY);
            relay.links.no_until.set(on);
        }
    }
}

#[test]
fn a_device_released_during_a_key_change_can_read_the_new_epoch() {
    for stop in STOPS {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, ann, _) = two_waiting(d.path(), &relay, &dev, &kc);
        stopped(&mut h, &relay, stop, true);
        h.revoke(CY, &relay).unwrap();
        assert!(h.room.key_change.is_some(), "{stop}");
        assert_eq!(h.key.epoch(), if stop == "links" { 2 } else { 1 });

        kc.1.store(false, SeqCst);
        h.try_again().unwrap();
        stopped(&mut h, &relay, stop, false);
        h.retry_key_change(&relay).unwrap();
        assert!(h.room.key_change.is_none(), "{stop}");
        assert_eq!(h.key.epoch(), 2);
        assert_eq!(epoch_read(&h, &relay, &dev, &ann), Some(2), "{stop}");
    }
}

/// Whether the change under way has a row for `device`, sent or not.
fn made(h: &HostRoom, device: &str) -> bool {
    let c = h.room.key_change.as_ref().unwrap();
    let waits = c.rows.iter().any(|r| r.body.device == device);
    waits || c.sent.iter().any(|(_, d)| d == device)
}

#[test]
fn a_device_released_during_a_key_change_gets_no_row_once_its_member_is_removed() {
    // Also when the host lets them back in before that change is done.
    for back in [false, true] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
        relay.no_epoch.set(true);
        h.revoke(CY, &relay).unwrap();
        kc.1.store(false, SeqCst);
        h.try_again().unwrap();
        relay.rows.borrow_mut().clear();
        let list = relay.members.borrow().clone();
        h.revoke(BO, &relay).unwrap();
        if back {
            *relay.members.borrow_mut() = list;
            h.admit(BO, &FakeSous::default(), &relay).1.unwrap();
        }
        assert!(h.retry_key_change(&relay).is_err());
        assert!(made(&h, &ann.id()) && !made(&h, &bo.id()));

        relay.no_epoch.set(false);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), 3, "that change, then one without Bo");
        assert!(!wrapped_to(&relay).contains(&bo.id()));
        let chains = h.room.chains.as_ref().unwrap();
        assert!(!chains.members.contains_key(BO), "let back in: {back}");
    }
}

#[test]
fn a_row_made_before_its_device_was_out_is_not_sent_after() {
    for stop in STOPS {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, ann, _) = two_waiting(d.path(), &relay, &dev, &kc);
        let first_of = |h: &HostRoom, member: &str| -> String {
            let chains = h.room.chains.as_ref().unwrap();
            let mut all = chains.trusted_devices().into_iter();
            all.find(|(m, _)| m == member).unwrap().1.id()
        };
        let (anns, bos) = (first_of(&h, ANN), first_of(&h, BO));
        stopped(&mut h, &relay, stop, true);
        h.revoke(CY, &relay).unwrap();
        assert!(made(&h, &anns) && made(&h, &bos), "{stop}");

        // Bo is removed and let back in, and Ann's first Mac revoked. Then a release gives the
        // change one more row to send.
        let list = relay.members.borrow().clone();
        h.revoke(BO, &relay).unwrap();
        *relay.members.borrow_mut() = list;
        h.admit(BO, &FakeSous::default(), &relay).1.unwrap();
        let k = keys(&dev, &kc);
        let mut chains = h.room.chains.clone().unwrap();
        chains
            .change(
                &k.key,
                &k.numbers,
                |_| Ok(()),
                6,
                |c, host| c.host_revoke(host, ANN, &anns, vec![], 6).unwrap(),
            )
            .unwrap();
        h.room.chains = Some(chains);
        relay.rows.borrow_mut().clear();
        kc.1.store(false, SeqCst);
        h.try_again().unwrap();
        stopped(&mut h, &relay, stop, false);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), 3, "{stop}: that change, then one without Bo");
        assert_eq!(wrapped_to(&relay), [ann.id(), ann.id()], "{stop}");
    }
}

#[test]
fn a_device_revoked_and_let_back_in_during_a_key_change_can_read_the_new_epoch() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, _) = two_waiting(d.path(), &relay, &dev, &kc);
    kc.1.store(false, SeqCst);
    relay.no_rows.set(true);
    h.revoke(CY, &relay).unwrap();
    let k = keys(&dev, &kc);
    let change = |h: &mut HostRoom, op: &dyn Fn(&mut HostChains, &DeviceKey)| {
        let mut chains = h.room.chains.clone().unwrap();
        chains
            .change(&k.key, &k.numbers, |_| Ok(()), 6, |c, host| op(c, host))
            .unwrap();
        h.room.chains = Some(chains);
        h.persist();
    };
    change(&mut h, &|c, host| {
        c.host_revoke(host, ANN, &ann.id(), vec![], 6).unwrap();
    });
    // The rows go without hers, and the change stops at its next step.
    relay.no_rows.set(false);
    relay.no_epoch.set(true);
    assert!(h.retry_key_change(&relay).is_err());
    assert!(!wrapped_to(&relay).is_empty() && !wrapped_to(&relay).contains(&ann.id()));
    change(&mut h, &|c, host| {
        c.admit_device(host, ANN, ann.public(), "A new Mac", 7)
            .unwrap();
    });
    relay.no_epoch.set(false);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert_eq!(epoch_read(&h, &relay, &dev, &ann), Some(2));
}

#[test]
fn someone_who_may_have_been_taken_out_gets_no_more_rows_from_a_key_change() {
    let lapsed = Frame {
        left_domain: Some("ibm.com".into()),
        ..Frame::default()
    };
    // The host learns it from a frame while the room is frozen, from the list it reads to send the
    // rows, or from the list it reads as it connects, with the change's first rows sent or not or
    // before the change begins. It is restarted before the next try.
    for (how, unsent) in [
        ("frame", false),
        ("frame", true),
        ("rows", true),
        ("connect", false),
        ("connect", true),
        ("before", true),
    ] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let sous = FakeSous::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
        relay.no_rows.set(unsent);
        relay.no_epoch.set(true);
        let mut list = relay.members.borrow().clone();
        if how == "before" {
            relay.take_out(BO);
            h.merge_read(relay.list().unwrap(), h.changes());
        }
        h.revoke(CY, &relay).unwrap();
        list.retain(|m| m.id != CY);
        relay.take_out(BO);
        relay.rows.borrow_mut().clear();
        match how {
            "frame" => {
                // With its rows unsent, only the migration's change has the room frozen.
                h.room.migrated = !unsent;
                assert!(h.frozen());
                h.on_frame(out(1, BO, lapsed.clone()), &sous, &relay);
            }
            "rows" => {
                relay.no_rows.set(false);
                assert!(h.retry_key_change(&relay).is_err());
            }
            "connect" => {
                h.merge_read(relay.list().unwrap(), h.changes());
            }
            _ => {}
        }
        // Back through a link, and then a Mac of each is released.
        *relay.members.borrow_mut() = list;
        relay.no_rows.set(false);
        kc.1.store(false, SeqCst);
        let me = h.me.clone();
        h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        h.use_device_keys(keys(&dev, &kc), 2);
        h.me = me;
        h.try_again().unwrap();
        assert!(h.retry_key_change(&relay).is_err());
        let to = wrapped_to(&relay);
        let case = format!("{how}, unsent: {unsent}");
        assert!(to.contains(&ann.id()) && !to.contains(&bo.id()), "{case}");
        let rows = relay.rows.borrow();
        assert!(rows.iter().all(|(r, _)| r.body.member != BO), "{case}");
        drop(rows);
        assert!(!sent_to(&relay).contains(&bo.id()), "{case}");
        // The change ends, and still nothing says how Bo left: that was a take-out, which ends the
        // chain those Macs are in before the next change.
        relay.no_epoch.set(false);
        h.room.migrated = true;
        h.retry_key_change(&relay).unwrap();
        a_minute_later(&mut h);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), 3, "{case}");
        let rows = relay.rows.borrow();
        assert!(rows.iter().all(|(r, _)| r.body.member != BO), "{case}");
        assert!(!sent_to(&relay).contains(&bo.id()), "{case}");
        assert!(h.trusted_now().iter().all(|(m, _)| m != BO), "{case}");
    }
}

#[test]
fn someone_who_left_by_themselves_during_a_key_change_gets_the_new_key_once_they_are_back() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
    relay.no_rows.set(true);
    h.revoke(CY, &relay).unwrap();
    assert!(!h.frozen());
    // The host reads the list without Bo, and Bo is back before the frame that says they left.
    let list = relay.members.borrow().clone();
    relay.take_out(BO);
    h.merge_read(relay.list().unwrap(), h.changes());
    *relay.members.borrow_mut() = list;
    kc.1.store(false, SeqCst);
    h.try_again().unwrap();
    h.on_frame(out(1, BO, Frame::default()), &FakeSous::default(), &relay);
    relay.no_rows.set(false);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert!(wrapped_to(&relay).contains(&bo.id()) && wrapped_to(&relay).contains(&ann.id()));
    assert_eq!(h.key_state().missed, []);
    // Nor do they count as taken out later.
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
}

#[test]
fn a_leave_read_while_the_room_is_frozen_counts_at_once_and_only_once() {
    let lapsed = Frame {
        left_domain: Some("ibm.com".into()),
        ..Frame::default()
    };
    for (more, taken_out, back) in [
        (Frame::default(), false, true),
        (Frame::default(), false, false),
        (lapsed.clone(), true, true),
        (lapsed, true, false),
    ] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let sous = FakeSous::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, _, bo) = two_waiting(d.path(), &relay, &dev, &kc);
        relay.no_epoch.set(true);
        h.revoke(CY, &relay).unwrap();
        assert!(h.frozen());
        // Bo is back at once or not at all. The relay may send the frame again at any connect.
        if !back {
            relay.take_out(BO);
        }
        for _ in 0..2 {
            h.on_frame(out(7, BO, more.clone()), &sous, &relay);
        }
        kc.1.store(false, SeqCst);
        h.try_again().unwrap();
        relay.no_epoch.set(false);
        h.retry_key_change(&relay).unwrap();
        // Someone who left by themselves and is back gets the key; a take-out changes it once more.
        assert_eq!(wrapped_to(&relay).contains(&bo.id()), back && !taken_out);
        h.retry_key_change(&relay).unwrap();
        a_minute_later(&mut h);
        h.retry_key_change(&relay).unwrap();
        let epoch = if taken_out { 3 } else { 2 };
        assert_eq!(h.key.epoch(), epoch);
        let chains = h.room.chains.as_ref().unwrap();
        assert_eq!(chains.members.contains_key(BO), !taken_out);
        a_minute_later(&mut h);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), epoch);
        h.on_frame(out(7, BO, more.clone()), &sous, &relay);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), epoch);
        // A later take-out is another one.
        let closed = Frame {
            taken_out: Some(true),
            ..Frame::default()
        };
        h.on_frame(out(8, BO, closed), &sous, &relay);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), epoch + 1);
    }
}

#[test]
fn someone_who_left_and_is_back_during_a_key_change_is_sent_their_row_again() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let bo = (h.trusted_now().into_iter())
        .find(|(m, _)| m == BO)
        .unwrap();
    relay.no_epoch.set(true);
    h.revoke(CY, &relay).unwrap();
    assert!(h.frozen() && wrapped_to(&relay).contains(&bo.1.id()));
    let list = relay.members.borrow().clone();
    relay.take_out(BO);
    assert!(!wrapped_to(&relay).contains(&bo.1.id()));
    h.on_frame(out(1, BO, Frame::default()), &FakeSous::default(), &relay);
    *relay.members.borrow_mut() = list;
    relay.no_epoch.set(false);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert!(wrapped_to(&relay).contains(&bo.1.id()));
    assert_eq!(h.key_state().missed, []);
}

#[test]
fn someone_who_left_and_is_back_while_the_host_was_offline_is_named_as_missed() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let trusted = h.trusted_now();
    let id = |member| (trusted.iter().find(|(m, _)| m == member).unwrap().1).id();
    relay.no_epoch.set(true);
    h.revoke(CY, &relay).unwrap();
    let list = relay.members.borrow().clone();
    relay.take_out(BO);
    *relay.members.borrow_mut() = list;
    // The change ends as the host connects, and only then comes the frame about Bo.
    relay.no_epoch.set(false);
    h.on_frame(hello(), &sous, &relay);
    assert_eq!(h.key.epoch(), 2);
    assert_eq!(h.key_state().missed, []);
    for seq in [1, 2] {
        h.on_frame(out(seq, BO, Frame::default()), &sous, &relay);
        assert!(h.let_in(BO));
        assert_eq!(h.key_state().missed, [(BO.to_string(), id(BO))]);
    }
}

#[test]
fn someone_back_and_waiting_after_an_unchecked_leave_shows_when_somebody_else_leaves() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let mut h = room(d.path(), &relay);
    // Ann's leave came while the list couldn't be read, and she is back through an invite.
    h.unchecked_leaves.push(ANN.into());
    relay.take_out(BO);
    relay.members.borrow_mut()[0].admitted = false;
    h.on_frame(out(1, BO, Frame::default()), &FakeSous::default(), &relay);
    assert!(h.member(BO).is_none());
    assert!(!h.member(ANN).unwrap().admitted);
}

#[test]
fn someone_elses_leave_doesnt_make_a_person_the_host_has_yet_to_hear_of_missing() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    // Ann left by herself, and is back when a key change reads the list, before her frame comes.
    let list = relay.members.borrow().clone();
    relay.take_out(ANN);
    h.on_frame(out(1, ANN, Frame::default()), &sous, &relay);
    assert!(h.member(ANN).is_none());
    *relay.members.borrow_mut() = list;
    h.revoke(CY, &relay).unwrap();
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert!(h.member(ANN).is_none());
    // Then Bo leaves.
    relay.take_out(BO);
    h.on_frame(out(2, BO, Frame::default()), &sous, &relay);
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    let chains = h.room.chains.as_ref().unwrap();
    assert!(chains.members.contains_key(ANN) && chains.members.contains_key(BO));
    assert!(h.member(ANN).is_none());
}

#[test]
fn a_new_connection_gives_the_frame_that_says_how_someone_left_its_minute_again() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    relay.take_out(BO);
    h.merge_read(relay.list().unwrap(), h.changes());
    a_minute_later(&mut h);
    h.on_frame(hello(), &FakeSous::default(), &relay);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 1);
    // With no frame after all, it was a take-out.
    a_minute_later(&mut h);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
}

#[test]
fn someone_missing_when_the_room_moves_loses_their_devices() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    relay.take_out(BO);
    h.merge_read(relay.list().unwrap(), h.changes());
    h.room = (h.room).moved_to("https://other.test", "r1", "org_1", HOST_ID, 0);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    let chains = h.room.chains.as_ref().unwrap();
    assert!(!chains.members.contains_key(BO) && chains.members.contains_key(ANN));
}

#[test]
fn a_device_held_back_from_while_its_member_was_away_is_named_as_missed() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
    relay.no_epoch.set(true);
    h.revoke(CY, &relay).unwrap();
    // Bo is missing from one list and back on the next, and nothing says why yet.
    let list = relay.members.borrow().clone();
    relay.take_out(BO);
    h.merge_read(relay.list().unwrap(), h.changes());
    *relay.members.borrow_mut() = list;
    kc.1.store(false, SeqCst);
    h.try_again().unwrap();
    relay.no_epoch.set(false);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert_eq!(epoch_read(&h, &relay, &dev, &ann), Some(2));
    assert!(!wrapped_to(&relay).contains(&bo.id()));
    assert_eq!(h.key_state().missed, [(BO.to_string(), bo.id())]);
    // The host's own Mac is named whoever is in the room.
    let mac = (HOST_ID.to_string(), "mac".to_string());
    h.room.key_missed.push(mac.clone());
    assert_eq!(h.key_state().missed.last(), Some(&mac));
    h.room.key_missed.pop();
    // Bo leaves again: while they aren't in the room, nobody is missed.
    let sous = FakeSous::default();
    let list = relay.members.borrow().clone();
    relay.take_out(BO);
    h.on_frame(out(1, BO, Frame::default()), &sous, &relay);
    assert!(!h.let_in(BO));
    assert_eq!(h.key_state().missed, []);
    *relay.members.borrow_mut() = list;
    h.merge_read(relay.list().unwrap(), h.changes());
    h.admit(BO, &FakeSous::default(), &relay).1.unwrap();
    assert_eq!(h.key_state().missed, [(BO.to_string(), bo.id())]);
    // The next change reaches it.
    h.start_key_change(Why::Remove(CY.into()), 9).unwrap();
    h.retry_key_change(&relay).unwrap();
    assert!(wrapped_to(&relay).contains(&bo.id()));
    assert_eq!(h.key_state().missed, []);
}

#[test]
fn someone_who_left_before_a_key_change_and_is_back_after_it_is_named_as_missed() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let bos: Vec<_> = (h.trusted_now().into_iter())
        .filter(|(m, _)| m == BO)
        .map(|(m, d)| (m, d.id()))
        .collect();
    assert_eq!(bos.len(), 1);
    let list = relay.members.borrow().clone();
    relay.take_out(BO);
    h.on_frame(out(1, BO, Frame::default()), &FakeSous::default(), &relay);
    h.start_key_change(Why::Remove(CY.into()), 9).unwrap();
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert_eq!(h.key_state().missed, []);
    *relay.members.borrow_mut() = list;
    h.merge_read(relay.list().unwrap(), h.changes());
    h.admit(BO, &FakeSous::default(), &relay).1.unwrap();
    assert_eq!(h.key_state().missed, bos);
}

/// `two_waiting`, released by Cy's removal while the relay took no device chain: both are unsent.
fn two_unsent(
    dir: &std::path::Path,
    relay: &Relay,
    dev: &Kc,
    kc: &Kc,
) -> (HostRoom, DeviceKey, DeviceKey) {
    let (mut h, ann, bo) = two_waiting(dir, relay, dev, kc);
    kc.1.store(false, SeqCst);
    relay.no_chain.set(true);
    h.revoke(CY, relay).unwrap();
    assert!(h.room.key_change.is_none());
    assert_eq!(h.room.unsent_additions.len(), 2);
    relay.no_chain.set(false);
    (h, ann, bo)
}

fn sent_to(relay: &Relay) -> Vec<String> {
    let chain = relay.chain.borrow();
    chain.iter().map(|c| c.body.added().unwrap().1).collect()
}

#[test]
fn someone_let_back_in_gets_no_row_of_the_chain_their_removal_ends() {
    // Taken out by a domain or by the host, with the change that follows ready to go or with one
    // before it still under way.
    for (by_host, under_way) in [(false, false), (false, true), (true, false), (true, true)] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let sous = FakeSous::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, ann, _) = two_unsent(d.path(), &relay, &dev, &kc);
        if under_way {
            relay.no_epoch.set(true);
            h.start_key_change(Why::Remove(CY.into()), 1).unwrap();
        }
        let list = relay.members.borrow().clone();
        if by_host {
            h.revoke(BO, &relay).unwrap();
        } else {
            relay.take_out(BO);
            let closed = Frame {
                taken_out: Some(true),
                ..Frame::default()
            };
            h.on_frame(out(1, BO, closed), &sous, &relay);
        }
        *relay.members.borrow_mut() = list;
        if by_host {
            h.admit(BO, &sous, &relay).1.unwrap();
        }
        assert_eq!(h.retry_key_change(&relay).is_err(), under_way);
        relay.no_epoch.set(false);
        h.retry_key_change(&relay).unwrap();
        let case = format!("by the host: {by_host}, under way: {under_way}");
        assert_eq!(sent_to(&relay), [ann.id()], "{case}");
        assert_eq!(h.room.unsent_additions, [], "{case}");
        let chains = h.room.chains.as_ref().unwrap();
        assert!(!chains.members.contains_key(BO), "{case}");
    }
}

#[test]
fn a_removals_key_change_doesnt_wait_for_the_relay_to_take_device_chains() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, _, _) = two_unsent(d.path(), &relay, &dev, &kc);
    relay.chain_after.borrow_mut().clear();
    assert_eq!(relay.epochs.borrow().len(), 2);
    h.revoke(BO, &relay).unwrap();
    assert_eq!(h.key.epoch(), 3);
    // Ann's alone, and only once the third epoch was announced.
    assert_eq!(*relay.chain_after.borrow(), [3]);
}

#[test]
fn a_room_file_older_than_the_keychain_sends_no_countersignature() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (h, _, _) = two_unsent(d.path(), &relay, &dev, &kc);
    drop(h);
    RoomNumbers::new(kc.clone()).raise("r1", 99).unwrap();
    let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
    h.use_device_keys(keys(&dev, &kc), 9);
    assert_eq!(h.key_state().halt, Some(OUT_OF_STEP));
    assert_eq!(h.retry_key_change(&relay), Err(OUT_OF_STEP.to_string()));
    assert_eq!(sent_to(&relay), [""; 0]);
    assert_eq!(h.room.unsent_additions.len(), 2);
}

#[test]
fn a_device_revoked_before_its_countersignature_went_is_sent_none() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_unsent(d.path(), &relay, &dev, &kc);
    let k = keys(&dev, &kc);
    let mut chains = h.room.chains.clone().unwrap();
    chains
        .change(
            &k.key,
            &k.numbers,
            |_| Ok(()),
            6,
            |c, host| c.host_revoke(host, ANN, &ann.id(), vec![], 6).unwrap(),
        )
        .unwrap();
    h.room.chains = Some(chains);
    h.persist();
    h.retry_key_change(&relay).unwrap();
    assert_eq!(sent_to(&relay), [bo.id()]);
    assert_eq!(h.room.unsent_additions, []);
}

#[test]
fn someone_back_after_a_removal_is_sent_nothing_until_the_host_admits_them() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_unsent(d.path(), &relay, &dev, &kc);
    // The relay lists them as let in, and would take the row.
    let returning = |on: bool| {
        for m in relay.members.borrow_mut().iter_mut() {
            m.returning = on && m.id == ANN;
        }
    };
    returning(true);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(sent_to(&relay), [bo.id()]);
    h.on_frame(out(1, ANN, Frame::default()), &FakeSous::default(), &relay);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(sent_to(&relay), [bo.id()]);
    returning(false);
    h.on_frame(out(2, ANN, Frame::default()), &FakeSous::default(), &relay);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(sent_to(&relay), [bo.id(), ann.id()]);
}

#[test]
fn someone_who_may_have_been_taken_out_is_sent_nothing_until_that_is_settled() {
    // Bo is missing from the list read at a connect, or from the one read to send the additions.
    for at_connect in [true, false] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, ann, _) = two_unsent(d.path(), &relay, &dev, &kc);
        let list = relay.members.borrow().clone();
        relay.take_out(BO);
        if at_connect {
            h.merge_read(relay.list().unwrap(), h.changes());
        } else {
            h.retry_key_change(&relay).unwrap();
        }
        *relay.members.borrow_mut() = list;
        h.retry_key_change(&relay).unwrap();
        assert_eq!(sent_to(&relay), [ann.id()]);
        // No frame said Bo left: that was a take-out, which ends the chain the addition is in.
        a_minute_later(&mut h);
        h.retry_key_change(&relay).unwrap();
        assert_eq!(h.key.epoch(), 3);
        assert_eq!(sent_to(&relay), [ann.id()]);
        assert_eq!(h.room.unsent_additions, []);
    }
}

#[test]
fn the_hosts_own_waiting_mac_is_sent_its_countersignature() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let (k, mac) = (keys(&dev, &kc), DeviceKey::random());
    let mut chains = h.room.chains.clone().unwrap();
    kc.1.store(true, SeqCst);
    chains
        .change(
            &k.key,
            &k.numbers,
            |_| Ok(()),
            5,
            |c, host| {
                c.admit_device(host, HOST_ID, mac.public(), "The host's MacBook", 5)
                    .unwrap()
            },
        )
        .unwrap();
    h.room.chains = Some(chains);
    h.persist();
    kc.1.store(false, SeqCst);
    // The host isn't on the relay's member list.
    assert!(relay.members.borrow().iter().all(|m| m.id != HOST_ID));
    h.revoke(CY, &relay).unwrap();
    assert_eq!(sent_to(&relay), [mac.id()]);
    assert!(wrapped_to(&relay).contains(&mac.id()));
}

/// A Keychain that takes a write as the disk fills up: `folder` takes no file after it.
struct ThenDiskFull(Kc, std::path::PathBuf);

fn writable(folder: &std::path::Path, on: bool) {
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::Permissions::from_mode(if on { 0o700 } else { 0o500 });
    std::fs::set_permissions(folder, mode).unwrap();
}

impl Vault for ThenDiskFull {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        self.0.get()
    }
    fn set(&self, b: &[u8]) -> Result<(), String> {
        self.0.set(b)?;
        writable(&self.1, false);
        Ok(())
    }
}

#[test]
fn a_release_the_file_missed_waits_again_after_a_restart_and_then_reads_the_new_epoch() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, _) = two_waiting(d.path(), &relay, &dev, &kc);
    kc.1.store(false, SeqCst);
    let folder = h.path.parent().unwrap().to_path_buf();
    h.host_keys = Some(Arc::new(HostKeys {
        key: DeviceKey::load_or_make(&dev).unwrap(),
        numbers: RoomNumbers::new(Box::new(ThenDiskFull(kc.clone(), folder.clone()))),
    }));
    relay.no_rows.set(true);
    // The change's first write went; the one that says both are released didn't.
    h.revoke(CY, &relay).unwrap();
    drop(h);
    writable(&folder, true);
    relay.no_rows.set(false);

    let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
    h.use_device_keys(keys(&dev, &kc), 9);
    assert!(h.halt.is_none(), "the file and the Keychain agree");
    assert_eq!(h.room.chains.as_ref().unwrap().waiting().len(), 2);
    assert_eq!(h.room.unsent_additions, []);
    h.try_again().unwrap();
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert_eq!(epoch_read(&h, &relay, &dev, &ann), Some(2));
}

/// Everything the host has sent the relay: rows, device chains, announcements, links made and
/// links retired.
fn all_sent(relay: &Relay) -> [usize; 5] {
    let made = *relay.links.made.borrow() as usize;
    [
        relay.rows.borrow().len(),
        relay.chain_after.borrow().len(),
        relay.epochs.borrow().len(),
        made,
        relay.dropped.borrow().len(),
    ]
}

#[test]
fn a_halted_room_goes_on_with_no_key_change() {
    for (stop, locked) in STOPS.iter().flat_map(|s| [(*s, true), (*s, false)]) {
        let case = format!("stopped at its {stop}, locked: {locked}");
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let mut h = migrated(d.path(), &relay, &dev, &kc);
        h.room.retire_links.push("an-old-link".into());
        relay.no_drop.set(true);
        stopped(&mut h, &relay, stop, true);
        h.revoke(BO, &relay).unwrap();
        assert!(h.room.key_change.is_some(), "{case}");
        stopped(&mut h, &relay, stop, false);
        relay.no_drop.set(false);
        drop(h);

        // At the next launch the Keychain is locked, or has a higher number than the room's file.
        let good = kc.0.lock().unwrap().clone();
        let bad = if locked { "not a map" } else { r#"{"r1": 99}"# };
        *kc.0.lock().unwrap() = Some(bad.into());
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        h.use_device_keys(keys(&dev, &kc), 9);
        let why = if locked { UNLOCK } else { OUT_OF_STEP };
        assert_eq!(h.key_state().halt, Some(why), "{case}");
        let (before, epoch) = (all_sent(&relay), h.key.epoch());
        h.on_frame(hello(), &FakeSous::default(), &relay);
        let tried = h.retry_key_change(&relay);
        assert_eq!(all_sent(&relay), before, "{case}");
        assert_eq!(tried, Err(why.to_string()), "{case}");
        assert_eq!(h.key.epoch(), epoch, "{case}");
        assert_eq!(h.key_state().failed.as_deref(), Some(why), "{case}");

        // Unlocked, it goes on from where it stopped.
        *kc.0.lock().unwrap() = good;
        h.use_device_keys(keys(&dev, &kc), 10);
        h.retry_key_change(&relay).unwrap();
        assert!(h.room.key_change.is_none(), "{case}");
        assert_eq!(h.key.epoch(), 2, "{case}");
        assert_eq!(h.key_state().failed, None, "{case}");
        assert!(h.room.retire_links.is_empty(), "{case}");
    }
}

#[test]
fn a_keychain_that_locks_while_yoke_runs_stops_a_key_change_too() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    relay.no_rows.set(true);
    h.revoke(BO, &relay).unwrap();
    relay.no_rows.set(false);
    let good = kc.0.lock().unwrap().replace("not a map".into());
    let before = all_sent(&relay);
    assert_eq!(h.retry_key_change(&relay), Err(UNLOCK.to_string()));
    // Try again says to unlock it, not that it couldn't be written.
    assert_eq!(h.try_again().unwrap_err().message(), UNLOCK);
    assert_eq!(all_sent(&relay), before);
    *kc.0.lock().unwrap() = good;
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key.epoch(), 2);
    assert_eq!(relay.rows.borrow().len(), 2);
}

#[test]
fn try_again_sends_nothing_of_someone_removed_whose_chain_hasnt_ended() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
    // A key change is under way, so Bo's removal waits for the next to end their chain.
    relay.no_epoch.set(true);
    h.revoke(CY, &relay).unwrap();
    h.revoke(BO, &relay).unwrap();
    assert!(h.room.chains.as_ref().unwrap().members.contains_key(BO));
    kc.1.store(false, SeqCst);
    h.try_again().unwrap();
    assert!(h.retry_key_change(&relay).is_err());
    assert!(!sent_to(&relay).contains(&bo.id()));
    relay.no_epoch.set(false);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(sent_to(&relay), [ann.id()]);
}

#[test]
fn a_device_released_with_no_key_change_under_way_is_missed_until_the_next() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let (mut h, ann, bo) = two_waiting(d.path(), &relay, &dev, &kc);
    assert!(h.key_state().missed.is_empty());
    kc.1.store(false, SeqCst);
    h.try_again().unwrap();
    h.retry_key_change(&relay).unwrap();
    let new = [(ANN.to_string(), ann.id()), (BO.to_string(), bo.id())];
    assert_eq!(sent_to(&relay).len(), 2);
    assert_eq!(epoch_read(&h, &relay, &dev, &ann), None);
    assert_eq!(h.key_state().missed, new);
    // Kept in the file as well.
    let saved = HostRoom::load(d.path(), "P").unwrap().unwrap();
    assert_eq!(saved.room.key_missed, new);

    h.revoke(CY, &relay).unwrap();
    assert_eq!(epoch_read(&h, &relay, &dev, &ann), Some(2));
    assert!(h.key_state().missed.is_empty());
}

#[test]
fn try_again_misses_a_waiting_device_once_and_none_that_has_the_key() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let k = keys(&dev, &kc);
    let mut chains = h.room.chains.clone().unwrap();
    // Ann's Mac got its row, and the host admits it again; Bo's new Mac is admitted twice.
    let ann = chains.members[ANN].devices.values().next().unwrap();
    let (ann, bo) = (ann.public.clone(), DeviceKey::random());
    kc.1.store(true, SeqCst);
    for (id, public) in [(ANN, ann), (BO, bo.public()), (BO, bo.public())] {
        let admit = |c: &mut crate::device::HostChains, host: &DeviceKey| {
            c.admit_device(host, id, public, "A Mac", 5).unwrap()
        };
        chains
            .change(&k.key, &k.numbers, |_| Ok(()), 5, admit)
            .unwrap();
    }
    assert_eq!(chains.waiting().len(), 3);
    h.room.chains = Some(chains);
    kc.1.store(false, SeqCst);
    h.try_again().unwrap();
    assert_eq!(h.key_state().missed, [(BO.to_string(), bo.id())]);
    assert_eq!(h.room.unsent_additions.len(), 2, "one each for Ann and Bo");
}

#[test]
fn try_again_in_a_room_that_ended_writes_nothing() {
    for moved in [true, false] {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let (mut h, _, _) = two_waiting(d.path(), &relay, &dev, &kc);
        kc.1.store(false, SeqCst);
        if moved {
            h.retire();
        } else {
            h.close().unwrap();
        }
        let (file, item) = (std::fs::read(&h.path).ok(), kc.0.lock().unwrap().clone());
        assert_eq!(file.is_some(), moved);
        h.try_again().unwrap();
        assert_eq!(std::fs::read(&h.path).ok(), file);
        assert_eq!(*kc.0.lock().unwrap(), item);
    }
}

#[test]
fn a_room_whose_devices_have_their_own_keys_cant_be_moved() {
    let may_move = |h: &HostRoom| crate::rooms::may_move(h, crate::relay::PRODUCTION_RELAY);
    let stays = Err(crate::rooms::KEYS_STAY.to_string());
    for stop in STOPS.into_iter().chain(["nowhere"]) {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let mut h = migrated(d.path(), &relay, &dev, &kc);
        h.room.relay = crate::relay::STAGING_RELAY.into();
        if stop != "nowhere" {
            stopped(&mut h, &relay, stop, true);
        }
        h.revoke(BO, &relay).unwrap();
        assert_eq!(h.room.key_change.is_none(), stop == "nowhere", "{stop}");
        assert_eq!(may_move(&h), stays, "{stop}");
        // Nor once its file turns out older than the Keychain.
        RoomNumbers::new(kc.clone()).raise("r1", 99).unwrap();
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        h.use_device_keys(keys(&dev, &kc), 9);
        h.on_frame(hello(), &FakeSous::default(), &relay);
        assert_eq!(may_move(&h), stays, "{stop}");
    }

    // Nor one whose first key change stopped partway, loaded again without the host's keys.
    for stop in STOPS {
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let mut h = room(d.path(), &relay);
        h.room.relay = crate::relay::STAGING_RELAY.into();
        stopped(&mut h, &relay, stop, true);
        // Ann has a device, so there is a row to stop at.
        let (dev, kc) = (Kc::default(), Kc::default());
        let mut chains = crate::device::HostChains::new("r1");
        let host = DeviceKey::load_or_make(&dev).unwrap();
        chains
            .admit_device(&host, ANN, DeviceKey::random().public(), "A Mac", 1)
            .unwrap();
        h.room.chains = Some(chains);
        h.use_device_keys(keys(&dev, &kc), 1);
        h.on_frame(hello(), &FakeSous::default(), &relay);
        assert!(h.room.key_change.is_some() && h.migrating(), "{stop}");
        let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
        assert!(h.host_keys.is_none());
        h.me = Some(HOST_ID.into());
        assert_eq!(may_move(&h), stays, "{stop}");
    }

    // One without them still can, until it is handed the host's.
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let mut h = room(d.path(), &relay);
    h.room.relay = crate::relay::STAGING_RELAY.into();
    h.on_frame(hello(), &FakeSous::default(), &relay);
    assert_eq!(may_move(&h), Ok(HOST_ID.to_string()));
    // Also when the Keychain can't be read, so there are no chains yet.
    let locked = Kc::default();
    *locked.0.lock().unwrap() = Some("not a map".into());
    h.use_device_keys(keys(&Kc::default(), &locked), 1);
    assert!(h.room.chains.is_none());
    assert_eq!(may_move(&h), stays);
    h.use_device_keys(keys(&Kc::default(), &Kc::default()), 1);
    assert_eq!(may_move(&h), stays);
}

/// The Keychain locks: its item is there and can't be read. Returns what unlocks it.
fn lock(kc: &Kc) -> Option<Vec<u8>> {
    kc.0.lock().unwrap().replace("not a map".into())
}

fn unlock(kc: &Kc, good: Option<Vec<u8>>) {
    *kc.0.lock().unwrap() = good;
}

#[test]
fn a_room_halted_by_a_locked_keychain_goes_on_at_the_next_minute_after_the_unlock() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    relay.no_rows.set(true);
    h.revoke(BO, &relay).unwrap();
    relay.no_rows.set(false);
    drop(h);

    let good = lock(&kc);
    let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
    h.use_device_keys(keys(&dev, &kc), 9);
    h.on_frame(hello(), &FakeSous::default(), &relay);
    assert_eq!(h.retry_key_change(&relay), Err(UNLOCK.to_string()));
    assert_eq!(h.key_state().halt, Some(UNLOCK));

    unlock(&kc, good);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key_state().halt, None);
    assert_eq!(h.key.epoch(), 2);
    assert!(!h.frozen());
}

#[test]
fn a_room_out_of_step_stays_halted_at_the_next_minute() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    drop(migrated(d.path(), &relay, &dev, &kc));
    *kc.0.lock().unwrap() = Some(r#"{"r1": 99}"#.into());
    let mut h = HostRoom::load(d.path(), "P").unwrap().unwrap();
    h.use_device_keys(keys(&dev, &kc), 9);
    h.retry_key_change(&relay).unwrap();
    assert_eq!(h.key_state().halt, Some(OUT_OF_STEP));
    assert!(h.frozen() && h.heartbeat().is_none());
}

#[test]
fn a_halted_or_locked_room_seals_nothing_and_hands_out_no_key() {
    for at_launch in [true, false] {
        let case = format!("locked at launch: {at_launch}");
        let d = tempfile::tempdir().unwrap();
        let relay = Relay::default();
        let sous = FakeSous::default();
        let (dev, kc) = (Kc::default(), Kc::default());
        let mut h = migrated(d.path(), &relay, &dev, &kc);
        assert!(h.heartbeat().is_some(), "{case}");
        // Dee asked for the key with their invite's token and waits for Admit.
        h.keyless_invite("inv-dee", "secret");
        let token = h.room.key_tokens["inv-dee"].clone();
        let secret = crate::keywrap::GuestSecret::random();
        let ask = secret.ask_body(&token, "r1", "user_dee").unwrap();
        let mut dee = member("user_dee", "Dee");
        dee.admitted = false;
        h.room.members.push(dee.clone());
        relay.members.borrow_mut().push(dee);
        let (_, spent) = h.on_key_ask("user_dee", crate::keywrap::parse_ask(&ask).unwrap());
        assert_eq!(spent.as_deref(), Some("inv-dee"), "{case}");
        // Ann's Send to agents waits for the window.
        h.room.asking.push(
            serde_json::from_value(serde_json::json!({
                "member": ANN, "id": "a1", "text": "",
                "canvas": {"bead": "yoke-1", "canvas": "c1"},
            }))
            .unwrap(),
        );
        h.persist();

        let good = lock(&kc);
        if at_launch {
            h = HostRoom::load(d.path(), "P").unwrap().unwrap();
            h.use_device_keys(keys(&dev, &kc), 9);
        }
        assert_eq!(h.key_state().halt, Some(UNLOCK), "{case}");
        assert!(h.heartbeat().is_none(), "{case}");
        let (frames, done) = h.admit("user_dee", &sous, &relay);
        assert!(frames.is_empty(), "{case}");
        assert_eq!(done, Err(UNLOCK.to_string()), "{case}");
        assert!(!h.member("user_dee").unwrap().admitted, "{case}");
        // Nor do the project's tasks go, or a link that carries the key.
        let found = crate::room::gather(&sous, true, &|_| Vec::new());
        assert!(h.apply(found).is_empty(), "{case}");
        let made = h.link(RoomRole::Collaborator, &relay.links);
        assert_eq!(made.err().as_deref(), Some(UNLOCK), "{case}");
        let id = h.room.links[0].id.clone();
        let longer = h.set_link_lasts(&id, None, &relay.links, 1);
        assert_eq!(longer.err().as_deref(), Some(UNLOCK), "{case}");
        let shown = h.sharing(&relay.links, 1).unwrap();
        assert!(shown.links.is_empty(), "{case}");
        assert!(shown.history.iter().any(|i| i.id == id), "{case}");
        // The Send to agents isn't offered or answered, and waits.
        assert!(h.take_canvas().asks.is_empty(), "{case}");
        let (frames, done) = h.canvas_answered(ANN, "a1", Ok(("sends/S-1".into(), true)), &sous);
        assert!(frames.is_empty(), "{case}");
        assert_eq!(done, Err(UNLOCK.to_string()), "{case}");
        // Nor does anything else the host presses, and each says why.
        (h.me, h.dm_relay) = (Some(HOST_ID.into()), true);
        let why = Err(UNLOCK.to_string());
        assert_eq!(h.approve(ANN, "m0", &sous).1, why, "{case}");
        assert_eq!(h.discard(ANN, "m0", &sous).1, why, "{case}");
        assert_eq!(h.dm(ANN, "hi").err().as_deref(), Some(UNLOCK), "{case}");
        let again = h.dm_again(ANN, "dm-0");
        assert_eq!(again.err().as_deref(), Some(UNLOCK), "{case}");
        let stop = h.stop_owner_agent(ANN, "rex", &sous);
        assert_eq!(stop.err().as_deref(), Some(UNLOCK), "{case}");
        // A member's frame is acted on not at all.
        let f = send(&h, 7, ANN, "m1", serde_json::json!({"text": "hi"}));
        assert!(h.on_frame(f, &sous, &relay).is_empty(), "{case}");
        assert_eq!(h.room.last_seq, 0, "{case}");

        unlock(&kc, good);
        h.retry_key_change(&relay).unwrap();
        assert!(h.heartbeat().is_some(), "{case}");
        let (frames, done) = h.admit("user_dee", &sous, &relay);
        done.unwrap();
        assert!(!frames.is_empty(), "{case}: the key goes to Dee now");
        assert_eq!(h.take_canvas().asks.len(), 1, "{case}");
        assert!(!h.sharing(&relay.links, 1).unwrap().links.is_empty());
    }
}

#[test]
fn a_frame_skipped_while_the_room_was_halted_is_read_again_before_any_later_one() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let sous = FakeSous::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let say = |h: &HostRoom, seq, id: &str| send(h, seq, ANN, id, serde_json::json!({"text": id}));
    let (skipped, later) = (say(&h, 3, "m3"), say(&h, 4, "m4"));
    let good = lock(&kc);
    h.on_frame(skipped.clone(), &sous, &relay);
    assert!(!h.catch_up_due(), "not while it is locked");
    unlock(&kc, good);
    assert!(h.catch_up_due());
    // Taken now, the later one would move the seq past the one skipped.
    h.on_frame(later.clone(), &sous, &relay);
    assert_eq!(h.room.last_seq, 0);
    // The next connection sends both again.
    h.on_frame(hello(), &sous, &relay);
    assert!(!h.catch_up_due());
    h.on_frame(skipped, &sous, &relay);
    assert_eq!(h.room.last_seq, 3);
    h.on_frame(later, &sous, &relay);
    assert_eq!(h.room.last_seq, 4);
}

#[test]
fn the_minutes_check_raises_a_number_left_behind_by_a_removal() {
    let d = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = migrated(d.path(), &relay, &dev, &kc);
    let kept = || RoomNumbers::new(kc.clone()).read().unwrap()["r1"];
    let before = kept();
    kc.1.store(true, SeqCst);
    h.revoke(BO, &relay).unwrap();
    h.retry_key_change(&relay).unwrap();
    assert_eq!(kept(), before);
    let file = h.room.chains.as_ref().unwrap().number;
    assert!(file > before);
    kc.1.store(false, SeqCst);
    // No key work is left: only the number is behind.
    let now = crate::chat::now_ms() / 1000;
    h.check_keychain(now + 61);
    assert_eq!(kept(), file);
}
