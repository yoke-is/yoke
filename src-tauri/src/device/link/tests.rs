use super::*;
use crate::device::code::{Answerer, Mismatches, Newcomer};
use crate::device::Countersign;
use crate::seal::Sender;
use std::cell::{Cell, RefCell};

const ROOM: &str = "room-1";
const ANN: &str = "user_ann";
const NOW: u64 = 1_000;

/// The room-numbers Keychain item: `no_write` fails writes.
#[derive(Default)]
struct Kc {
    item: RefCell<Option<Vec<u8>>>,
    no_write: Cell<bool>,
}

impl Vault for &Kc {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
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
            hosted: false,
        }
    }
}

/// The code exchange between `new` and `old`, the person confirming on the old Mac: what each
/// side's screen covered.
fn paired(new: &DeviceKey, old: &DeviceKey) -> (Compared, Compared) {
    let ctx = context(ANN);
    let (n, commit) = Newcomer::start(&ctx, new.public());
    let (a, answer) = Answerer::answer(
        &ctx,
        ANN,
        &commit,
        old.public(),
        &Mismatches::default(),
        NOW,
    )
    .unwrap();
    let (reveal, mine) = n.answered(&answer).unwrap();
    let theirs = a.revealed(&reveal).unwrap();
    assert_eq!(mine.code, theirs.code());
    (mine, theirs.confirmed(&Mismatches::default(), NOW).unwrap())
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
    assert_eq!(linked.rows.rows.len(), 1);
    assert_eq!(linked.rows.rows[0].body.device, new.id());
    assert_eq!(linked.rows.rows[0].body.epoch, 1);
    let mut keys = opened.keys;
    keys.take_row(&new, &opened.view, &linked.rows.rows[0])
        .unwrap();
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
    assert_eq!(all[0].as_ref().unwrap().body.room, ROOM);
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
        w.h.link(&w.host, &n, |_| Ok(()), NOW, opened.statement, &w.epochs)
            .unwrap();
    assert!(linked.changed.keychain_error.is_some());
    assert!(linked.changed.released.is_empty());
    assert!(linked.rows.rows.is_empty());
}

#[test]
fn a_statement_the_chain_refuses_raises_no_room_number() {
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
    assert!(first.is_ok());
    let after = writes;
    // The same statement again: the new Mac is already in the chain.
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
    assert_eq!(again.err(), Some(Err(Refusal::AlreadyInChain)));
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
