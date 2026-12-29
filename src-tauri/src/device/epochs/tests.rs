use super::*;
use crate::device::numbers::{KEYCHAIN_NOT_SAVED, OUT_OF_STEP, UNLOCK};
use crate::device::{Accepted, Body, Claim, Countersign, Statement};
use std::cell::{Cell, RefCell};

const ROOM: &str = "room-1";
const ANN: &str = "user_ann";
const BO: &str = "user_bo";

/// The room-numbers Keychain item: `locked` fails reads, `no_write` fails writes.
#[derive(Default)]
struct Kc {
    item: RefCell<Option<Vec<u8>>>,
    locked: Cell<bool>,
    no_write: Cell<bool>,
}

impl Vault for &Kc {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        if self.locked.get() {
            return Err("Keychain read failed (-25308)".into());
        }
        Ok(self.item.borrow().clone())
    }
    fn set(&self, bytes: &[u8]) -> Result<(), String> {
        if self.no_write.get() {
            return Err("Keychain write failed (-61)".into());
        }
        *self.item.borrow_mut() = Some(bytes.to_vec());
        Ok(())
    }
}

/// What the relay keeps for a room (chunk 2a's tables), as a stand-in: it stores whatever it is
/// given, and can be made to add rows of its own.
#[derive(Default)]
struct Relay {
    rows: Vec<KeyRow>,
    epochs: Vec<Announcement>,
}

impl Relay {
    fn rows_for(&self, device: &str) -> Vec<KeyRow> {
        self.rows
            .iter()
            .filter(|r| r.body.device == device)
            .cloned()
            .collect()
    }
}

/// A room whose host admitted Ann's MacBook `a`, which signed in her iMac `b`; Bo's Mac `c` was
/// admitted too.
struct World {
    host: DeviceKey,
    h: HostChains,
    a: DeviceKey,
    b: DeviceKey,
    c: DeviceKey,
    /// Ann's chain as the host countersigned it, from her devices' side.
    counted: Vec<Countersign>,
    kc: Kc,
}

fn world() -> World {
    let (host, a, b, c) = (
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let mut h = HostChains::new(ROOM);
    let first = h
        .admit_device(&host, ANN, a.public(), "Ann's MacBook", 1)
        .unwrap();
    let chain = h.chain_of(ANN).unwrap().to_string();
    let add = Statement::sign(
        &a,
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain,
            claim: Claim::Add {
                device: b.public(),
                name: "Ann's iMac".into(),
                added_at: 2,
            },
        },
    );
    let Accepted::Countersigned(second) = h.accept(&host, add).unwrap() else {
        panic!("a trusted device's addition is countersigned");
    };
    h.admit_device(&host, BO, c.public(), "Bo's Mac", 3)
        .unwrap();
    World {
        host,
        h,
        a,
        b,
        c,
        counted: vec![first, second],
        kc: Kc::default(),
    }
}

impl World {
    fn numbers(&self) -> RoomNumbers<&Kc> {
        RoomNumbers::new(&self.kc)
    }

    /// Ann's devices' view of her chain.
    fn view(&self) -> MemberView {
        let mut v = MemberView::pin(
            ROOM,
            ANN,
            self.h.chain_of(ANN).unwrap(),
            &self.host.public().sign,
        );
        for c in &self.counted {
            v.apply(c).unwrap();
        }
        v
    }

    fn keys(&self, member: &str) -> DeviceKeys {
        DeviceKeys::new(ROOM, member, &self.host.public().sign)
    }

    /// A key change to `key`: the host's announcement and a row for every trusted device, stored
    /// at the relay.
    fn change_to(&self, relay: &mut Relay, key: &RoomKey, last_seq: u64) {
        let n = self.numbers();
        relay
            .epochs
            .push(self.h.announce(&self.host, &n, key, last_seq).unwrap());
        let made = self.h.rows(&self.host, &n, key).unwrap();
        assert!(made.missed.is_empty());
        relay.rows.extend(made.rows);
    }
}

/// What a device does at connect: read every announcement, then the rows for its own id.
fn catch_up(keys: &mut DeviceKeys, me: &DeviceKey, view: &MemberView, relay: &Relay) {
    for a in &relay.epochs {
        assert!(keys.announced(a));
    }
    for r in relay.rows_for(&me.id()) {
        keys.take_row(me, view, &r).unwrap();
    }
}

fn host_frame(key: &RoomKey, id: &str) -> String {
    key.seal(Sender::Host, "event", ROOM, id, b"{}")
}

#[test]
fn a_device_offline_during_a_change_opens_new_frames_after_reading_its_row() {
    let w = world();
    let mut relay = Relay::default();
    let first = RoomKey::random();
    let mut ann = w.keys(ANN);
    assert!(ann.handed(&first));
    assert_eq!(ann.sealing().unwrap().epoch(), 0);

    // Ann's MacBook is offline while the host changes the key.
    let next = RoomKey::random().at(1);
    w.change_to(&mut relay, &next, 40);
    let after = host_frame(&next, "e1");

    // Back online, it first sees a frame under the new epoch: it can't read it, and goes to
    // the relay for the announcements.
    assert_eq!(
        ann.open(Sender::Host, "event", &after, Some(41)),
        Err(Unread::Newer(1))
    );
    for a in &relay.epochs {
        assert!(ann.announced(a));
    }
    // The host's signed word that epoch 1 began: it waits and sends nothing.
    assert!(ann.waiting());
    assert_eq!(ann.sealing().err(), Some(WAITING));

    catch_up(&mut ann, &w.a, &w.view(), &relay);
    assert!(!ann.waiting());
    assert_eq!(ann.sealing().unwrap().epoch(), 1);
    assert_eq!(
        ann.open(Sender::Host, "event", &after, Some(41)).unwrap().0,
        "e1"
    );
    // Every device the host trusts got a row, Bo's included.
    let mut bo = w.keys(BO);
    catch_up(&mut bo, &w.c, &MemberView::pin(ROOM, BO, "", ""), &relay);
    assert_eq!(bo.current(), Some(1));
}

#[test]
fn a_row_the_relay_writes_is_not_opened() {
    let w = world();
    let mut relay = Relay::default();
    let key = RoomKey::random().at(1);
    w.change_to(&mut relay, &key, 0);
    let mut ann = w.keys(ANN);
    ann.announced(&relay.epochs[0]);
    let view = w.view();

    // The relay holds no device's signing key: a row it signs with its own, as the host or as
    // one of Ann's devices, or one it copies from another device, fails.
    let relay_key = DeviceKey::random();
    let theirs = RoomKey::random().at(1);
    let mut as_host =
        KeyRow::make(&relay_key, Signer::Host, &theirs, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(
        ann.take_row(&w.a, &view, &as_host),
        Err(RowRefusal::BadSignature)
    );
    let as_b = KeyRow::make(
        &relay_key,
        Signer::Device(w.b.id()),
        &theirs,
        ROOM,
        ANN,
        &w.a.public(),
    )
    .unwrap();
    assert_eq!(
        ann.take_row(&w.a, &view, &as_b),
        Err(RowRefusal::BadSignature)
    );
    // The host's own row with the relay's key swapped into it.
    let real = relay.rows_for(&w.a.id()).remove(0);
    as_host.sig = real.sig.clone();
    assert_eq!(
        ann.take_row(&w.a, &view, &as_host),
        Err(RowRefusal::BadSignature)
    );
    // Bo's row, relabeled for Ann's Mac.
    let mut bos = relay.rows_for(&w.c.id()).remove(0);
    bos.body.device = w.a.id();
    bos.body.member = ANN.into();
    assert_eq!(
        ann.take_row(&w.a, &view, &bos),
        Err(RowRefusal::BadSignature)
    );
    assert_eq!(ann.current(), None);
    assert_eq!(ann.take_row(&w.a, &view, &real), Ok(1));
}

#[test]
fn a_row_signed_outside_the_chain_or_by_a_revoked_device_is_not_opened() {
    let mut w = world();
    let mut relay = Relay::default();
    let key = RoomKey::random().at(1);
    w.change_to(&mut relay, &key, 0);
    let mut ann = w.keys(ANN);
    ann.announced(&relay.epochs[0]);

    // Bo's Mac is trusted, but not in Ann's chain.
    let by_bo = KeyRow::by_device(&w.c, &key, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(
        ann.take_row(&w.a, &w.view(), &by_bo),
        Err(RowRefusal::UntrustedSigner)
    );
    // A Mac nobody added.
    let stranger = DeviceKey::random();
    let by_stranger = KeyRow::by_device(&stranger, &key, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(
        ann.take_row(&w.a, &w.view(), &by_stranger),
        Err(RowRefusal::UntrustedSigner)
    );
    // Her iMac's row opens while it is trusted...
    let by_b = KeyRow::by_device(&w.b, &key, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(ann.clone().take_row(&w.a, &w.view(), &by_b), Ok(1));
    // ...and not once the host revoked it.
    let revoked = w.h.host_revoke(&w.host, ANN, &w.b.id(), vec![], 9).unwrap();
    w.counted.push(revoked);
    assert_eq!(
        ann.take_row(&w.a, &w.view(), &by_b),
        Err(RowRefusal::UntrustedSigner)
    );
    // Nor while one of Ann's own devices has revoked it and the host hasn't settled it.
    let w = world();
    let mut view = w.view();
    let chain = w.h.chain_of(ANN).unwrap().to_string();
    let revoke = Statement::sign(
        &w.a,
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain,
            claim: Claim::Revoke {
                target: w.b.id(),
                keep: vec![],
                listed: vec![],
                at: 9,
            },
        },
    );
    assert!(view.note_revocation(&revoke));
    let mut relay = Relay::default();
    w.change_to(&mut relay, &key, 0);
    let mut ann = w.keys(ANN);
    ann.announced(&relay.epochs[0]);
    let by_b = KeyRow::by_device(&w.b, &key, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(
        ann.take_row(&w.a, &view, &by_b),
        Err(RowRefusal::UntrustedSigner)
    );
}

#[test]
fn a_chain_row_opens_only_with_the_key_the_host_announced() {
    let w = world();
    let mut relay = Relay::default();
    let key = RoomKey::random().at(1);
    w.change_to(&mut relay, &key, 0);
    let mut ann = w.keys(ANN);
    ann.announced(&relay.epochs[0]);
    let view = w.view();
    // Her iMac is trusted, but the key it hands over isn't the one the host announced.
    let other = RoomKey::random().at(1);
    let wrong = KeyRow::by_device(&w.b, &other, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(ann.take_row(&w.a, &view, &wrong), Err(RowRefusal::WrongKey));
    let right = KeyRow::by_device(&w.b, &key, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(ann.take_row(&w.a, &view, &right), Ok(1));

    // Epoch 0 predates announcements, so the host announces it at migration, and a chain row
    // for epoch 0 is checked against that one like any other.
    let first = RoomKey::random();
    let mut ann = w.keys(ANN);
    let n = w.numbers();
    let zero = w.h.announce(&w.host, &n, &first, 0).unwrap();
    let not_first = KeyRow::by_device(&w.b, &RoomKey::random(), ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(
        ann.take_row(&w.a, &view, &not_first),
        Err(RowRefusal::NotAnnounced)
    );
    assert!(ann.announced(&zero));
    assert_eq!(
        ann.take_row(&w.a, &view, &not_first),
        Err(RowRefusal::WrongKey)
    );
    let first_row = KeyRow::by_device(&w.b, &first, ROOM, ANN, &w.a.public()).unwrap();
    assert_eq!(ann.take_row(&w.a, &view, &first_row), Ok(0));
}

#[test]
fn no_epoch_is_used_without_its_signed_announcement() {
    let w = world();
    let mut relay = Relay::default();
    let key = RoomKey::random().at(1);
    w.change_to(&mut relay, &key, 0);
    let mut ann = w.keys(ANN);
    let row = relay.rows_for(&w.a.id()).remove(0);
    // A host-signed row with no announcement waits.
    assert_eq!(
        ann.take_row(&w.a, &w.view(), &row),
        Err(RowRefusal::NotAnnounced)
    );
    // An announcement the relay made up, or one the host made for another room, isn't kept.
    let relay_key = DeviceKey::random();
    let n = w.numbers();
    let forged = HostChains::new(ROOM)
        .announce(&relay_key, &n, &key, 0)
        .unwrap();
    assert!(!ann.announced(&forged));
    let mut relabeled = relay.epochs[0].clone();
    relabeled.body.epoch = 2;
    assert!(!ann.announced(&relabeled));
    let elsewhere = HostChains::new("room-2")
        .announce(&w.host, &n, &key, 0)
        .unwrap();
    assert!(!ann.announced(&elsewhere));
    assert_eq!(ann.current(), None);
    assert!(ann.announced(&relay.epochs[0]));
    assert_eq!(ann.take_row(&w.a, &w.view(), &row), Ok(1));
}

#[test]
fn a_device_admitted_after_a_change_gets_the_current_epoch_only() {
    let mut w = world();
    let keys = [
        RoomKey::random(),
        RoomKey::random().at(1),
        RoomKey::random().at(2),
    ];
    let joe = DeviceKey::random();
    let n = RoomNumbers::new(&w.kc);
    // Not trusted yet: nothing.
    assert!(w
        .h
        .rows_for_new(&w.host, &n, "user_joe", &joe.id(), &keys)
        .unwrap()
        .rows
        .is_empty());
    w.h.admit_device(&w.host, "user_joe", joe.public(), "Joe's Mac", 5)
        .unwrap();
    let rows =
        w.h.rows_for_new(&w.host, &n, "user_joe", &joe.id(), &keys)
            .unwrap()
            .rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].body.epoch, 2);
    let mut jk = w.keys("user_joe");
    for k in &keys {
        jk.announced(&w.h.announce(&w.host, &n, k, 0).unwrap());
    }
    let view = MemberView::pin(ROOM, "user_joe", "", "");
    assert_eq!(jk.take_row(&joe, &view, &rows[0]), Ok(2));
    // The backlog under the older epochs stays closed to the new member.
    let old = keys[1].seal(Sender::Host, "event", ROOM, "o1", b"{}");
    assert_eq!(
        jk.open(Sender::Host, "event", &old, Some(1)),
        Err(Unread::NoKey)
    );
}

#[test]
fn an_older_epoch_opens_only_up_to_where_a_newer_ones_frames_begin() {
    let w = world();
    let mut relay = Relay::default();
    let (one, two) = (RoomKey::random().at(1), RoomKey::random().at(2));
    w.change_to(&mut relay, &one, 10);
    w.change_to(&mut relay, &two, 50);
    let mut ann = w.keys(ANN);
    catch_up(&mut ann, &w.a, &w.view(), &relay);
    assert_eq!(ann.sealing().unwrap().epoch(), 2);
    let old = host_frame(&one, "o1");
    // The backlog and saved threads, up to the last seq the host accepted under epoch 1.
    assert!(ann.open(Sender::Host, "event", &old, Some(40)).is_ok());
    assert!(ann.open(Sender::Host, "event", &old, Some(50)).is_ok());
    // What the host's app sent after that, until it changed the key.
    assert!(ann.open(Sender::Host, "event", &old, Some(51)).is_ok());
    assert!(ann.begins(2, 60));
    assert!(!ann.begins(2, 70), "a later frame moves nothing");
    assert!(ann.begins(2, 55), "an earlier one, read again, does");
    assert!(ann.open(Sender::Host, "event", &old, Some(54)).is_ok());
    // An older epoch's own start ends nothing of it.
    assert!(ann.begins(1, 11));
    assert!(ann.open(Sender::Host, "event", &old, Some(54)).is_ok());
    // A live frame under the old key, or one with no place in the order, is dropped.
    assert_eq!(
        ann.open(Sender::Host, "event", &old, Some(56)),
        Err(Unread::Late)
    );
    assert_eq!(
        ann.open(Sender::Host, "event", &old, None),
        Err(Unread::Late)
    );
    assert!(ann
        .open(Sender::Host, "event", &host_frame(&two, "n1"), None)
        .is_ok());
}

#[test]
fn an_announcement_of_a_newer_epoch_stops_sending_until_its_row_opens() {
    let w = world();
    let mut relay = Relay::default();
    let one = RoomKey::random().at(1);
    w.change_to(&mut relay, &one, 0);
    let mut ann = w.keys(ANN);
    catch_up(&mut ann, &w.a, &w.view(), &relay);
    assert!(!ann.waiting());

    let two = RoomKey::random().at(2);
    let n = w.numbers();
    // The announcement reaches the device before its row does.
    assert!(ann.announced(&w.h.announce(&w.host, &n, &two, 30).unwrap()));
    assert!(ann.waiting());
    assert_eq!(ann.sealing().err(), Some(WAITING));
    // What it already holds still reads.
    assert!(ann
        .open(Sender::Host, "event", &host_frame(&one, "o1"), Some(20))
        .is_ok());
    let row = w.h.rows(&w.host, &n, &two).unwrap().rows;
    let mine = row.iter().find(|r| r.body.device == w.a.id()).unwrap();
    assert_eq!(ann.take_row(&w.a, &w.view(), mine), Ok(2));
    assert!(!ann.waiting());
    assert_eq!(ann.sealing().unwrap().epoch(), 2);
}

#[test]
fn a_frame_labeled_with_an_epoch_the_host_never_announced_doesnt_stop_sending() {
    let w = world();
    let mut relay = Relay::default();
    let one = RoomKey::random().at(1);
    w.change_to(&mut relay, &one, 0);
    let mut ann = w.keys(ANN);
    catch_up(&mut ann, &w.a, &w.view(), &relay);
    // The relay relabels a frame with an epoch nobody made.
    let forged = host_frame(&one, "f1").replacen(".v3.1.", ".v3.999999.", 1);
    assert_eq!(
        ann.open(Sender::Host, "event", &forged, Some(5)),
        Err(Unread::Newer(999_999))
    );
    assert!(!ann.waiting());
    assert_eq!(ann.sealing().unwrap().epoch(), 1);
    // With no key at all, a first-key frame is one it lacks, not a newer one.
    let fresh = w.keys(ANN);
    assert_eq!(
        fresh.open(
            Sender::Host,
            "event",
            &host_frame(&RoomKey::random(), "z"),
            Some(1)
        ),
        Err(Unread::NoKey)
    );
}

#[test]
fn a_member_counts_as_told_only_once_the_announcement_went() {
    let old = RoomKey::random()
        .at(1)
        .seal(Sender::Guest, "send", ROOM, "m1", b"{}");
    let mut told = BTreeMap::new();
    assert_eq!(
        from_member(2, &mut told, ANN, &old, false),
        FromMember::Drop { answer: false }
    );
    assert_eq!(
        from_member(2, &mut told, ANN, &old, true),
        FromMember::Drop { answer: true }
    );
}

#[test]
fn a_device_the_key_cant_be_wrapped_to_is_named() {
    let mut w = world();
    let mut bad = w.a.public();
    bad.kx = B64.encode([0u8; 32]);
    w.h.members
        .get_mut(ANN)
        .unwrap()
        .devices
        .get_mut(&w.a.id())
        .unwrap()
        .public = bad.clone();
    let n = RoomNumbers::new(&w.kc);
    let made = w.h.rows(&w.host, &n, &RoomKey::random().at(1)).unwrap();
    assert_eq!(made.missed, vec![(ANN.to_string(), bad.id())]);
    assert_eq!(made.rows.len(), 2);
}

#[test]
fn the_host_drops_older_epoch_frames_and_answers_once_per_member_per_epoch() {
    let one = RoomKey::random().at(1);
    let two = RoomKey::random().at(2);
    let old = one.seal(Sender::Guest, "send", ROOM, "m1", b"{}");
    let mut told = BTreeMap::new();
    assert_eq!(
        from_member(2, &mut told, ANN, &old, true),
        FromMember::Drop { answer: true }
    );
    // Replayed, or sent again: dropped without another answer.
    assert_eq!(
        from_member(2, &mut told, ANN, &old, true),
        FromMember::Drop { answer: false }
    );
    assert_eq!(
        from_member(2, &mut told, BO, &old, true),
        FromMember::Drop { answer: true }
    );
    let current = two.seal(Sender::Guest, "send", ROOM, "m2", b"{}");
    assert_eq!(
        from_member(2, &mut told, ANN, &current, true),
        FromMember::Take
    );
    // After the next change, a member behind again is told again.
    assert_eq!(
        from_member(3, &mut told, ANN, &current, true),
        FromMember::Drop { answer: true }
    );
    // Before any key change, nothing is older.
    let first = RoomKey::random().seal(Sender::Guest, "send", ROOM, "m3", b"{}");
    assert_eq!(
        from_member(0, &mut BTreeMap::new(), ANN, &first, true),
        FromMember::Take
    );
}

#[test]
fn a_keychain_that_locks_mid_session_stops_the_host_at_its_next_check() {
    let w = world();
    let n = w.numbers();
    let key = RoomKey::random().at(1);
    let h = HostChains::open(ROOM, Some(w.h.clone()), &n, 0).unwrap();
    assert_eq!(h.may_act(&n), Ok(()));
    w.kc.locked.set(true);
    let locked = h.may_act(&n).unwrap_err();
    assert!(matches!(locked, Halt::Locked(_)));
    assert!(matches!(
        h.announce(&w.host, &n, &key, 0),
        Err(Halt::Locked(_))
    ));
    assert!(matches!(h.rows(&w.host, &n, &key), Err(Halt::Locked(_))));
    assert!(matches!(
        h.rows_for_new(&w.host, &n, ANN, &w.a.id(), std::slice::from_ref(&key)),
        Err(Halt::Locked(_))
    ));
    // It says to unlock the Keychain, not to stop sharing.
    assert_eq!(locked.message(), UNLOCK);
    assert_ne!(locked.message(), OUT_OF_STEP);
    assert!(!locked.try_again());
    w.kc.locked.set(false);
    assert_eq!(h.may_act(&n), Ok(()));
    assert!(h.rows(&w.host, &n, &key).is_ok());
}

#[test]
fn a_failed_keychain_write_says_so_with_try_again() {
    let w = world();
    let n = w.numbers();
    let mut h = HostChains::open(ROOM, Some(w.h.clone()), &n, 0).unwrap();
    w.kc.no_write.set(true);
    let joe = DeviceKey::random();
    let changed = h
        .change(
            &w.host,
            &n,
            |_| Ok(()),
            0,
            |h, host| h.admit_device(host, "user_joe", joe.public(), "Joe's Mac", 5),
        )
        .unwrap();
    assert_eq!(changed.keychain_message(), Some(KEYCHAIN_NOT_SAVED));
    let halt = h.try_again(&w.host, &n, |_| Ok(())).unwrap_err();
    assert_eq!(halt.message(), KEYCHAIN_NOT_SAVED);
    assert!(halt.try_again());
    w.kc.no_write.set(false);
    assert_eq!(h.try_again(&w.host, &n, |_| Ok(())).unwrap().len(), 1);
}

#[test]
fn a_device_waiting_for_the_keychain_gets_no_row_until_its_release() {
    let mut w = world();
    let n = RoomNumbers::new(&w.kc);
    let (key, new) = (RoomKey::random().at(1), DeviceKey::random());
    let to = |h: &HostChains| -> Vec<String> {
        let made = h.rows(&w.host, &n, &key).unwrap();
        assert!(made.missed.is_empty());
        made.rows.into_iter().map(|r| r.body.device).collect()
    };
    let admit = |h: &mut HostChains, d: &DeviceKey| {
        h.change(
            &w.host,
            &n,
            |_| Ok(()),
            0,
            |h, host| h.admit_device(host, ANN, d.public(), "Ann's Mac mini", 9),
        )
        .unwrap()
    };
    w.kc.no_write.set(true);
    assert!(admit(&mut w.h, &new).released.is_empty());
    assert_eq!(to(&w.h).len(), 3);
    assert!(!to(&w.h).contains(&new.id()));
    let own =
        w.h.rows_for_new(&w.host, &n, ANN, &new.id(), std::slice::from_ref(&key))
            .unwrap();
    assert!(own.rows.is_empty());
    // One the host already trusted, admitted once more meanwhile, keeps its place.
    admit(&mut w.h, &w.a);
    assert!(to(&w.h).contains(&w.a.id()));

    w.kc.no_write.set(false);
    assert_eq!(w.h.try_again(&w.host, &n, |_| Ok(())).unwrap().len(), 2);
    assert!(to(&w.h).contains(&new.id()));

    // Revoked, then admitted again: what it had before doesn't count.
    w.h.change(
        &w.host,
        &n,
        |_| Ok(()),
        0,
        |h, host| h.host_revoke(host, ANN, &new.id(), vec![], 10).unwrap(),
    )
    .unwrap();
    w.kc.no_write.set(true);
    admit(&mut w.h, &new);
    assert!(!to(&w.h).contains(&new.id()));
}
