use super::*;
use crate::device::code::{Answerer, Mismatches, Newcomer};
use crate::device::{Body, Countersign};
use crate::seal::Sender;
use std::cell::{Cell, RefCell};

const ROOM: &str = "room-1";
const ANN: &str = "user_ann";
const NOW: u64 = 1_000;

/// The room-numbers Keychain item: `no_write` fails writes, `no_read` reads.
#[derive(Default)]
struct Kc {
    item: RefCell<Option<Vec<u8>>>,
    no_write: Cell<bool>,
    no_read: Cell<bool>,
}

impl Vault for &Kc {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        if self.no_read.get() {
            return Err("Keychain locked (-25308)".into());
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

/// A migrated room: the host admitted Ann's MacBook `old`, announced epochs 0 and 1, and wrote
/// it a row for each. `view`, `keys` and `chain` are what Ann's MacBook holds.
struct World {
    host: DeviceKey,
    h: HostChains,
    kc: Kc,
    old: DeviceKey,
    epochs: Vec<RoomKey>,
    view: MemberView,
    keys: DeviceKeys,
    chain: Vec<Countersign>,
}

fn world() -> World {
    let (host, old) = (DeviceKey::random(), DeviceKey::random());
    let kc = Kc::default();
    let mut h = HostChains::new(ROOM);
    let first = h
        .admit_device(&host, ANN, old.public(), "Ann's MacBook", 1)
        .unwrap();
    let epochs = vec![RoomKey::random(), RoomKey::random().at(1)];
    let pin = host.public().sign;
    let mut view = MemberView::pin(ROOM, ANN, h.chain_of(ANN).unwrap(), &pin);
    view.apply(&first).unwrap();
    let mut keys = DeviceKeys::new(ROOM, ANN, &pin);
    {
        let n = RoomNumbers::new(&kc);
        for k in &epochs {
            assert!(keys.announced(&h.announce(&host, &n, k, 10).unwrap()));
            let rows = h.rows(&host, &n, k).unwrap();
            assert!(rows.missed.is_empty());
            keys.take_row(&old, &view, &rows.rows[0]).unwrap();
        }
    }
    World {
        host,
        h,
        kc,
        old,
        epochs,
        view,
        keys,
        chain: vec![first],
    }
}

impl World {
    fn held(&self) -> Held<'_> {
        Held {
            view: &self.view,
            keys: &self.keys,
            chain: &self.chain,
            waiting: &[],
            hosted: false,
        }
    }
}

/// The code exchange between `new` and `old`, the person confirming on both Macs: what each
/// side's screen covered.
fn paired(new: &DeviceKey, old: &DeviceKey) -> (Compared, Compared) {
    paired_as(ANN, new, old)
}

fn paired_as(user: &str, new: &DeviceKey, old: &DeviceKey) -> (Compared, Compared) {
    let ctx = context(user);
    let (n, commit) = Newcomer::start(&ctx, new.public());
    let (a, answer) = Answerer::answer(
        &ctx,
        user,
        &commit,
        old.public(),
        &Mismatches::default(),
        NOW,
    )
    .unwrap();
    let (reveal, mine) = n.answered(&answer, user).unwrap();
    let theirs = a.revealed(&reveal).unwrap();
    assert_eq!(mine.code(), theirs.code());
    let ok = Mismatches::default();
    (
        mine.confirmed(&ok, NOW).unwrap(),
        theirs.confirmed(&ok, NOW).unwrap(),
    )
}

#[test]
fn two_macs_of_one_person_pair_and_the_new_one_gets_every_key_the_old_one_holds() {
    let mut w = world();
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let h = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();
    let mut opened = h.open(&new, &mine).unwrap();
    assert_eq!(opened.keys.host, w.host.public().sign);
    assert_eq!(opened.view.chain, w.view.chain);
    assert!(opened.view.trusts(&w.old.id()));
    // Both epochs, so the new Mac reads the same history: frames under the old key and the new.
    assert_eq!(opened.keys.current(), Some(1));
    for k in &w.epochs {
        let frame = k.seal(Sender::Host, "event", ROOM, "e1", b"{}");
        assert!(opened
            .keys
            .open(Sender::Host, "event", &frame, Some(5))
            .is_ok());
    }

    // The host countersigns the statement, and the new Mac gets the host's own row too.
    let n = RoomNumbers::new(&w.kc);
    let linked =
        w.h.link(
            &w.host,
            &n,
            |_| Ok(()),
            NOW,
            opened.statement.clone(),
            &w.epochs,
        )
        .unwrap();
    assert!(matches!(linked.changed.value, Accepted::Countersigned(_)));
    assert!(linked.changed.keychain_error.is_none());
    let [countersign] = linked.changed.released.as_slice() else {
        panic!("one countersignature for the new Mac");
    };
    let rows = linked.rows.unwrap();
    assert_eq!(rows.rows.len(), 1);
    assert_eq!(rows.rows[0].body.device, new.id());
    assert_eq!(rows.rows[0].body.epoch, 1);
    let mut keys = opened.keys;
    keys.take_row(&new, &opened.view, &rows.rows[0]).unwrap();
    // Ann's MacBook trusts the iMac once the host's countersignature comes.
    assert!(!w.view.trusts(&new.id()));
    w.view.apply(countersign).unwrap();
    assert!(w.view.trusts(&new.id()));
}

#[test]
fn a_hand_over_the_relay_changes_after_the_codes_match_fails_its_signature_check() {
    let w = world();
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let good = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();

    // A key of the relay's own, wrapped to the new Mac and signed by a device of its own.
    let relay = DeviceKey::random();
    let mut swapped = good.clone();
    swapped.body.rows[1] =
        KeyRow::by_device(&relay, &RoomKey::random().at(1), ROOM, ANN, &new.public()).unwrap();
    assert_eq!(
        swapped.open(&new, &mine).err(),
        Some(LinkRefusal::BadSignature)
    );

    // A host key of its own to pin.
    let mut pin = good.clone();
    pin.body.host = relay.public().sign;
    assert_eq!(pin.open(&new, &mine).err(), Some(LinkRefusal::BadSignature));

    // The whole hand-over made again and signed by the relay's own device.
    let fake = Compared {
        other: relay.public(),
        ..theirs.clone()
    };
    let forged = HandOver::make(&relay, &fake, w.held(), "Ann's iMac", NOW);
    // Its device isn't in Ann's chain, so even the relay's copy of her MacBook's state won't do.
    assert_eq!(forged.err(), Some(LinkRefusal::NotTrusted));
    let mut resigned = good.clone();
    resigned.body.old = relay.public();
    resigned.sig = relay.sign(HAND_OVER, &bytes(&resigned.body));
    assert_eq!(
        resigned.open(&new, &mine).err(),
        Some(LinkRefusal::NotCompared)
    );

    // Unchanged, it opens.
    assert!(good.open(&new, &mine).is_ok());
}

#[test]
fn a_room_the_old_mac_hosts_is_not_handed_over() {
    let w = world();
    let new = DeviceKey::random();
    let (_, theirs) = paired(&new, &w.old);
    let hosted = Held {
        hosted: true,
        ..w.held()
    };
    assert_eq!(
        HandOver::make(&w.old, &theirs, hosted, "Ann's iMac", NOW).err(),
        Some(LinkRefusal::Hosted)
    );
    let all = HandOver::all(
        &w.old,
        &theirs,
        [
            Held {
                hosted: true,
                ..w.held()
            },
            w.held(),
        ],
        "Ann's iMac",
        NOW,
    );
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].0, ROOM);
    assert_eq!(all[0].1.as_ref().unwrap().body.room, ROOM);
}

#[test]
fn only_the_two_macs_the_code_covered_hand_over_and_open() {
    let w = world();
    let (new, other) = (DeviceKey::random(), DeviceKey::random());
    let (mine, theirs) = paired(&new, &w.old);
    // The old Mac signs only as the key the code covered.
    let (_, someone_elses) = paired(&new, &other);
    assert_eq!(
        HandOver::make(&w.old, &someone_elses, w.held(), "Ann's iMac", NOW).err(),
        Some(LinkRefusal::NotCompared)
    );
    // Another new Mac can't open what was made for this one.
    let h = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();
    let (theirs_other, _) = paired(&other, &w.old);
    assert_eq!(
        h.open(&other, &theirs_other).err(),
        Some(LinkRefusal::NotCompared)
    );
    assert_eq!(h.open(&other, &mine).err(), Some(LinkRefusal::NotCompared));
}

#[test]
fn a_mac_its_chain_no_longer_trusts_hands_over_nothing() {
    let mut w = world();
    let n = RoomNumbers::new(&w.kc);
    let old = w.old.id();
    let changed =
        w.h.change(
            &w.host,
            &n,
            |_| Ok(()),
            NOW,
            |h, host| h.host_revoke(host, ANN, &old, Vec::new(), NOW).unwrap(),
        )
        .unwrap();
    let revoked = changed.released.into_iter().last().unwrap();
    w.view.apply(&revoked).unwrap();
    w.chain.push(revoked);
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    assert_eq!(
        HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).err(),
        Some(LinkRefusal::NotTrusted)
    );
    // An older copy of its chain doesn't help: the host refuses what the revoked Mac signs.
    let stale = World {
        chain: w.chain[..1].to_vec(),
        ..world_like(&w)
    };
    let h = HandOver::make(&w.old, &theirs, stale.held(), "Ann's iMac", NOW).unwrap();
    let opened = h.open(&new, &mine).unwrap();
    let refused =
        w.h.link(&w.host, &n, |_| Ok(()), NOW, opened.statement, &w.epochs);
    assert_eq!(refused.err(), Some(Err(Refusal::SignerRevoked)));
}

/// `w` with Ann's MacBook's view and keys as they were before anything revoked it.
fn world_like(w: &World) -> World {
    let mut view = MemberView::pin(ROOM, ANN, &w.view.chain, &w.view.host);
    view.apply(&w.chain[0]).unwrap();
    World {
        host: DeviceKey::random(),
        h: HostChains::new(ROOM),
        kc: Kc::default(),
        old: DeviceKey::random(),
        epochs: Vec::new(),
        view,
        keys: w.keys.clone(),
        chain: Vec::new(),
    }
}

#[test]
fn the_host_writes_no_row_while_the_keychain_hasnt_taken_the_change() {
    let mut w = world();
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let opened = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW)
        .unwrap()
        .open(&new, &mine)
        .unwrap();
    w.kc.no_write.set(true);
    let n = RoomNumbers::new(&w.kc);
    let linked =
        w.h.link(
            &w.host,
            &n,
            |_| Ok(()),
            NOW,
            opened.statement.clone(),
            &w.epochs,
        )
        .unwrap();
    assert!(linked.changed.keychain_error.is_some());
    assert!(linked.changed.released.is_empty());
    assert!(linked.rows.unwrap().rows.is_empty());
    // Delivered again while it waits, there is still nothing to send.
    let again =
        w.h.link(&w.host, &n, |_| Ok(()), NOW, opened.statement, &w.epochs)
            .unwrap();
    assert!(again.changed.released.is_empty());
    assert!(again.rows.unwrap().rows.is_empty());
}

#[test]
fn a_statement_delivered_again_or_refused_raises_no_room_number() {
    let mut w = world();
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let opened = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW)
        .unwrap()
        .open(&new, &mine)
        .unwrap();
    let n = RoomNumbers::new(&w.kc);
    let mut writes = 0;
    let first = w.h.link(
        &w.host,
        &n,
        |_| {
            writes += 1;
            Ok(())
        },
        NOW,
        opened.statement.clone(),
        &w.epochs,
    );
    let first = first.unwrap();
    assert_eq!(first.changed.released.len(), 1);
    let after = writes;
    let body = opened.statement.body.clone();
    // The same statement again: what the host sent the first time, and a row once more.
    let again = w.h.link(
        &w.host,
        &n,
        |_| {
            writes += 1;
            Ok(())
        },
        NOW,
        opened.statement,
        &w.epochs,
    );
    let again = again.unwrap();
    assert_eq!(again.changed.released, first.changed.released);
    assert_eq!(again.rows.unwrap().rows[0].body.device, new.id());
    // Another statement for that Mac is refused: it is in the chain already.
    let other = Statement::sign(
        &w.old,
        Body {
            claim: Claim::Add {
                device: new.public(),
                name: "Ann's iMac".into(),
                added_at: NOW + 1,
            },
            ..body
        },
    );
    let refused = w.h.link(
        &w.host,
        &n,
        |_| {
            writes += 1;
            Ok(())
        },
        NOW,
        other,
        &w.epochs,
    );
    assert_eq!(refused.err(), Some(Err(Refusal::AlreadyInChain)));
    assert_eq!(writes, after);
}

#[test]
fn a_room_with_no_announced_key_has_nothing_to_hand_over() {
    let w = world();
    let pin = w.host.public().sign;
    let mut keys = DeviceKeys::new(ROOM, ANN, &pin);
    assert!(keys.handed(&RoomKey::random()));
    let new = DeviceKey::random();
    let (_, theirs) = paired(&new, &w.old);
    let held = Held {
        keys: &keys,
        ..w.held()
    };
    assert_eq!(
        HandOver::make(&w.old, &theirs, held, "Ann's iMac", NOW).err(),
        Some(LinkRefusal::NoKeys)
    );
}

/// `h` changed by `edit` and signed again by the old Mac: what only that Mac could send.
fn resigned(w: &World, h: &HandOver, edit: impl FnOnce(&mut HandBody)) -> HandOver {
    let mut h = h.clone();
    edit(&mut h.body);
    h.sig = w.old.sign(HAND_OVER, &bytes(&h.body));
    h
}

#[test]
fn the_new_mac_checks_what_the_old_one_signed_too() {
    let mut w = world();
    // Ann's Mac mini, also in her chain.
    let mini = DeviceKey::random();
    let n = RoomNumbers::new(&w.kc);
    let added =
        w.h.change(
            &w.host,
            &n,
            |_| Ok(()),
            NOW,
            |h, host| h.admit_device(host, ANN, mini.public(), "Ann's Mac mini", NOW),
        )
        .unwrap()
        .released;
    for c in added {
        w.view.apply(&c).unwrap();
        w.chain.push(c);
    }
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let good = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();

    // A chain that doesn't show the old Mac in it.
    let bare = resigned(&w, &good, |b| b.countersigns.clear());
    assert_eq!(bare.open(&new, &mine).err(), Some(LinkRefusal::NotTrusted));
    // A row the Mac mini signed: K3 rows come from the Mac the code covered.
    let mini_row = KeyRow::by_device(&mini, &w.epochs[1], ROOM, ANN, &new.public()).unwrap();
    let other = resigned(&w, &good, |b| b.rows[1] = mini_row);
    assert_eq!(
        other.open(&new, &mine).err(),
        Some(LinkRefusal::Row(RowRefusal::UntrustedSigner))
    );
    // A statement whose own signature is wrong, which the host would refuse.
    let forged = resigned(&w, &good, |b| {
        b.statement.sig = w.old.sign(b"another-domain\0", b"{}")
    });
    assert_eq!(
        forged.open(&new, &mine).err(),
        Some(LinkRefusal::BadStatement)
    );
    assert!(good.open(&new, &mine).is_ok());
}

#[test]
fn a_mismatch_on_the_new_mac_counts_toward_the_persons_lock() {
    // A relay in the middle answers the new Mac with its own keys, and plays the new Mac to the
    // old one: the two screens show different codes.
    let new = DeviceKey::random();
    let (old, relay) = (DeviceKey::random(), DeviceKey::random());
    let ctx = context(ANN);
    let ok = Mismatches::default();
    let (n, commit) = Newcomer::start(&ctx, new.public());
    let (fake_n, fake_commit) = Newcomer::start(&ctx, relay.public());
    let (_, to_new) = Answerer::answer(&ctx, ANN, &commit, relay.public(), &ok, NOW).unwrap();
    let (a, to_relay) = Answerer::answer(&ctx, ANN, &fake_commit, old.public(), &ok, NOW).unwrap();
    let (_, mine) = n.answered(&to_new, ANN).unwrap();
    let (fake_reveal, _) = fake_n.answered(&to_relay, ANN).unwrap();
    let theirs = a.revealed(&fake_reveal).unwrap();
    assert_ne!(mine.code(), theirs.code());
    // The person says no on the new Mac, and it counts: the keys come only from confirmed().
    let mut count = Mismatches::default();
    mine.mismatched(&mut count, NOW).unwrap();
    for _ in 0..2 {
        let (n, commit) = Newcomer::start(&ctx, new.public());
        let (_, answer) = Answerer::answer(&ctx, ANN, &commit, relay.public(), &ok, NOW).unwrap();
        let (_, shown) = n.answered(&answer, ANN).unwrap();
        shown.mismatched(&mut count, NOW).unwrap();
    }
    let (n, commit) = Newcomer::start(&ctx, new.public());
    let (_, answer) = Answerer::answer(&ctx, ANN, &commit, relay.public(), &ok, NOW).unwrap();
    let (_, shown) = n.answered(&answer, ANN).unwrap();
    assert!(matches!(
        shown.confirmed(&count, NOW),
        Err(crate::device::code::Refused::Locked { .. })
    ));
}

#[test]
fn the_new_mac_learns_of_an_epoch_whose_key_the_old_one_is_still_waiting_for() {
    let mut w = world();
    let n = RoomNumbers::new(&w.kc);
    let next = RoomKey::random().at(2);
    assert!(w
        .keys
        .announced(&w.h.announce(&w.host, &n, &next, 20).unwrap()));
    assert!(w.keys.waiting());
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let h = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();
    assert_eq!(h.body.announcements.len(), 3);
    assert_eq!(h.body.rows.len(), 2);
    let opened = h.open(&new, &mine).unwrap();
    // It holds epochs 0 and 1 but seals under neither: epoch 2's row is on its way.
    assert_eq!(opened.keys.current(), Some(1));
    assert!(opened.keys.waiting());
    assert!(opened.keys.sealing().is_err());
}

#[test]
fn a_keychain_that_locks_after_the_change_still_hands_back_what_it_released() {
    let mut w = world();
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let opened = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW)
        .unwrap()
        .open(&new, &mine)
        .unwrap();
    let n = RoomNumbers::new(&w.kc);
    let mut saves = 0;
    let kc = &w.kc;
    let linked =
        w.h.link(
            &w.host,
            &n,
            |_| {
                saves += 1;
                // The second save comes once the Keychain took the change.
                kc.no_read.set(saves == 2);
                Ok(())
            },
            NOW,
            opened.statement,
            &w.epochs,
        )
        .unwrap();
    assert!(linked.changed.keychain_error.is_none());
    assert_eq!(linked.changed.released.len(), 1);
    assert!(matches!(linked.rows, Err(Halt::Locked(_))));
}

#[test]
fn the_new_mac_refuses_a_chain_or_announcement_another_host_signed() {
    let w = world();
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let good = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();
    let stranger = DeviceKey::random();
    let mut elsewhere = HostChains::new(ROOM);
    let theirs_too = elsewhere
        .admit_device(&stranger, ANN, DeviceKey::random().public(), "Eve's Mac", 1)
        .unwrap();
    let chain = resigned(&w, &good, |b| b.countersigns.push(theirs_too));
    assert_eq!(chain.open(&new, &mine).err(), Some(LinkRefusal::BadChain));
    let kc = Kc::default();
    let n = RoomNumbers::new(&kc);
    let fake = elsewhere
        .announce(&stranger, &n, &RoomKey::random().at(5), 30)
        .unwrap();
    let announced = resigned(&w, &good, |b| b.announcements.push(fake));
    assert_eq!(
        announced.open(&new, &mine).err(),
        Some(LinkRefusal::BadAnnouncement)
    );
}

#[test]
fn a_hand_over_from_an_earlier_exchange_of_the_same_two_macs_is_refused() {
    let w = world();
    let new = DeviceKey::random();
    let (_, first) = paired(&new, &w.old);
    let stale = HandOver::make(&w.old, &first, w.held(), "Ann's iMac", NOW).unwrap();
    // Two exchanges show the same code once in a million: take one whose code differs.
    let mine = std::iter::repeat_with(|| paired(&new, &w.old).0)
        .find(|m| m.code != first.code)
        .unwrap();
    assert_eq!(
        stale.open(&new, &mine).err(),
        Some(LinkRefusal::NotCompared)
    );
}

#[test]
fn the_new_mac_refuses_a_statement_that_isnt_its_own_addition() {
    let w = world();
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let good = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();
    let elsewhere = |edit: fn(&mut Body)| {
        resigned(&w, &good, |b| {
            let mut body = b.statement.body.clone();
            edit(&mut body);
            b.statement = Statement::sign(&w.old, body);
        })
    };
    let restated = |claim: Option<Claim>, chain: Option<&str>| {
        resigned(&w, &good, |b| {
            let mut body = b.statement.body.clone();
            if let Some(c) = claim {
                body.claim = c;
            }
            if let Some(c) = chain {
                body.chain = c.into();
            }
            b.statement = Statement::sign(&w.old, body);
        })
    };
    let someone_else = Claim::Add {
        device: DeviceKey::random().public(),
        name: "Eve's Mac".into(),
        added_at: NOW,
    };
    let revoke = Claim::Revoke {
        target: new.id(),
        keep: Vec::new(),
        listed: Vec::new(),
        at: NOW,
    };
    for bad in [
        restated(Some(someone_else), None),
        restated(Some(revoke), None),
        restated(None, Some("another-chain")),
        elsewhere(|b| b.room = "room-2".into()),
        elsewhere(|b| b.member = "user_bob".into()),
        elsewhere(|b| b.admission = "an-earlier-admission".into()),
    ] {
        assert_eq!(bad.open(&new, &mine).err(), Some(LinkRefusal::BadStatement));
    }
    // Signed by the old Mac's key, but naming another signer.
    let mut named = good.clone();
    named.body.statement.signer = Signer::Host;
    named.sig = w.old.sign(HAND_OVER, &bytes(&named.body));
    assert_eq!(
        named.open(&new, &mine).err(),
        Some(LinkRefusal::BadStatement)
    );
    assert!(restated(None, None).open(&new, &mine).is_ok());
}

#[test]
fn a_statement_held_for_the_old_macs_revocation_gets_no_row_and_raises_no_number_again() {
    let mut w = world();
    let mini = DeviceKey::random();
    let n = RoomNumbers::new(&w.kc);
    let admitted =
        w.h.change(
            &w.host,
            &n,
            |_| Ok(()),
            NOW,
            |h, host| h.admit_device(host, ANN, mini.public(), "Ann's Mac mini", NOW),
        )
        .unwrap();
    assert!(admitted.keychain_error.is_none());
    // The Mac mini revokes Ann's MacBook, and the host hasn't decided yet.
    let revoke = Statement::sign(
        &mini,
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain: w.view.chain.clone(),
            admission: w.h.members[ANN].devices[&mini.id()].admission.clone(),
            claim: Claim::Revoke {
                target: w.old.id(),
                keep: Vec::new(),
                listed: Vec::new(),
                at: NOW,
            },
        },
    );
    assert!(matches!(
        w.h.accept(&w.host, revoke),
        Ok(Accepted::NeedsConfirmation(_))
    ));
    let new = DeviceKey::random();
    let (mine, theirs) = paired(&new, &w.old);
    let opened = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW)
        .unwrap()
        .open(&new, &mine)
        .unwrap();
    let mut writes = 0;
    for _ in 0..3 {
        let linked =
            w.h.link(
                &w.host,
                &n,
                |_| {
                    writes += 1;
                    Ok(())
                },
                NOW,
                opened.statement.clone(),
                &w.epochs,
            )
            .unwrap();
        assert!(matches!(linked.changed.value, Accepted::Held));
        assert!(linked.rows.unwrap().rows.is_empty());
    }
    // Held once; delivered again, it changes nothing.
    assert_eq!(writes, 2);
}

#[test]
fn a_room_another_account_joined_on_the_old_mac_is_not_handed_over() {
    let w = world();
    let new = DeviceKey::random();
    // Bob signs in on the Mac where Ann joined the room, and links a new Mac of his own.
    let (_, bobs) = paired_as("user_bob", &new, &w.old);
    assert_eq!(
        HandOver::make(&w.old, &bobs, w.held(), "Bob's iMac", NOW).err(),
        Some(LinkRefusal::OtherPerson)
    );
    assert!(HandOver::all(&w.old, &bobs, [w.held()], "Bob's iMac", NOW).is_empty());
    // Nor does his new Mac take one from an old Mac that made it anyway.
    let (mine, theirs) = paired(&new, &w.old);
    let anns = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();
    let as_bob = Compared {
        context: context("user_bob"),
        ..mine.clone()
    };
    assert_eq!(
        anns.open(&new, &as_bob).err(),
        Some(LinkRefusal::OtherPerson)
    );
    assert!(anns.open(&new, &mine).is_ok());
}

#[test]
fn a_mac_the_host_revoked_is_not_handed_the_keys_again() {
    let mut w = world();
    let new = DeviceKey::random();
    let id = new.id();
    let n = RoomNumbers::new(&w.kc);
    let added =
        w.h.change(
            &w.host,
            &n,
            |_| Ok(()),
            NOW,
            |h, host| h.admit_device(host, ANN, new.public(), "Ann's iMac", NOW),
        )
        .unwrap()
        .released;
    for c in added {
        w.view.apply(&c).unwrap();
        w.chain.push(c);
    }
    let (mine, theirs) = paired(&new, &w.old);
    // Still in the chain, a Mac that lost its files is handed them again.
    let before = HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).unwrap();
    assert!(before.open(&new, &mine).is_ok());

    let revoked =
        w.h.change(
            &w.host,
            &n,
            |_| Ok(()),
            NOW,
            |h, host| h.host_revoke(host, ANN, &id, Vec::new(), NOW).unwrap(),
        )
        .unwrap()
        .released;
    for c in revoked {
        w.view.apply(&c).unwrap();
        w.chain.push(c);
    }
    assert_eq!(
        HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).err(),
        Some(LinkRefusal::Revoked)
    );
    // Nor does the new Mac take one whose chain says so.
    let told = resigned(&w, &before, |b| b.countersigns = w.chain.clone());
    assert_eq!(told.open(&new, &mine).err(), Some(LinkRefusal::Revoked));
}

#[test]
fn a_mac_whose_revocation_waits_for_the_host_is_handed_nothing() {
    let mut w = world();
    let new = DeviceKey::random();
    let revoke = Statement::sign(
        &w.old,
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain: w.view.chain.clone(),
            admission: w.h.members[ANN].devices[&w.old.id()].admission.clone(),
            claim: Claim::Revoke {
                target: new.id(),
                keep: Vec::new(),
                listed: Vec::new(),
                at: NOW,
            },
        },
    );
    assert!(w.view.note_revocation(&revoke));
    let (_, theirs) = paired(&new, &w.old);
    assert_eq!(
        HandOver::make(&w.old, &theirs, w.held(), "Ann's iMac", NOW).err(),
        Some(LinkRefusal::Revoked)
    );
}

#[test]
fn keys_of_another_room_are_not_handed_over_under_this_ones_chain() {
    let w = world();
    let new = DeviceKey::random();
    let (_, theirs) = paired(&new, &w.old);
    let mut keys = w.keys.clone();
    keys.room = "room-2".into();
    let held = Held {
        keys: &keys,
        ..w.held()
    };
    assert_eq!(
        HandOver::make(&w.old, &theirs, held, "Ann's iMac", NOW).err(),
        Some(LinkRefusal::BadChain)
    );
}
