use super::*;
use crate::device::{Accepted, Body, Claim, Confirmation, MemberView, Refusal, Statement};
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

const ROOM: &str = "room-1";
const ANN: &str = "user_ann";

/// A Keychain stand-in that logs its writes; `locked` fails reads, `no_write` fails writes.
#[derive(Default)]
struct Kc {
    item: Mutex<Option<Vec<u8>>>,
    locked: AtomicBool,
    no_write: AtomicBool,
    log: Mutex<Vec<String>>,
}

impl Vault for &Kc {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        if self.locked.load(SeqCst) {
            return Err("Keychain read failed (-25308)".into());
        }
        Ok(self.item.lock().unwrap().clone())
    }
    fn set(&self, bytes: &[u8]) -> Result<(), String> {
        if self.no_write.load(SeqCst) {
            return Err("Keychain write failed (-61)".into());
        }
        // Give another writer the chance to interleave, as a slow Keychain would.
        std::thread::yield_now();
        let all: BTreeMap<String, u64> = serde_json::from_slice(bytes).unwrap();
        self.log.lock().unwrap().push(format!("keychain {all:?}"));
        *self.item.lock().unwrap() = Some(bytes.to_vec());
        Ok(())
    }
}

/// The room file on disk, and every write to it.
#[derive(Default)]
struct Disk {
    file: RefCell<Option<String>>,
}

impl Disk {
    fn save<'a>(&'a self, kc: &'a Kc) -> impl FnMut(&HostChains) -> Result<(), String> + 'a {
        move |h| {
            kc.log.lock().unwrap().push(format!("file {}", h.number));
            *self.file.borrow_mut() = Some(serde_json::to_string(h).unwrap());
            Ok(())
        }
    }
    fn load(&self) -> HostChains {
        serde_json::from_str(self.file.borrow().as_ref().unwrap()).unwrap()
    }
}

fn numbers_of(kc: &Kc) -> BTreeMap<String, u64> {
    RoomNumbers::new(kc).read().unwrap()
}

fn admit(
    h: &mut HostChains,
    host: &DeviceKey,
    n: &RoomNumbers<&Kc>,
    disk: &Disk,
    kc: &Kc,
    d: &DeviceKey,
) -> Changed<Countersign> {
    h.change(host, n, disk.save(kc), 0, |h, host| {
        h.admit_device(host, ANN, d.public(), "Ann's MacBook", 1)
            .unwrap()
    })
    .unwrap()
}

#[test]
fn a_trust_change_writes_the_file_then_the_keychain_and_only_then_countersigns() {
    let (kc, disk, host, a) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    let c = admit(&mut h, &host, &n, &disk, &kc, &a);
    let mut v = MemberView::pin(ROOM, ANN, h.chain_of(ANN).unwrap(), &host.public().sign);
    // What the change itself returned was never signed; only the release is.
    assert!(v.apply(&c.value).is_err());
    assert_eq!(c.released.len(), 1);
    v.apply(&c.released[0]).unwrap();
    assert!(v.trusts(&a.id()));
    // A removal: Remove has no countersignature but still counts.
    h.change(&host, &n, disk.save(&kc), 0, |h, _| h.remove_member(ANN))
        .unwrap();
    assert_eq!(
        *kc.log.lock().unwrap(),
        [
            "file 1",
            r#"keychain {"room-1": 1}"#,
            "file 1",
            "file 2",
            r#"keychain {"room-1": 2}"#,
            "file 2",
        ]
    );
    // A file write that fails changes nothing and countersigns nothing.
    let before = h.clone();
    let r = h.change(
        &host,
        &n,
        |_| Err("disk full".into()),
        0,
        |h, host| h.admit_device(host, ANN, a.public(), "Ann's MacBook", 1),
    );
    assert!(matches!(r, Err(Halt::NotSaved(_))));
    assert_eq!(h, before);
    assert_eq!(numbers_of(&kc)[ROOM], 2);
}

#[test]
fn a_file_older_than_the_keychain_is_out_of_step_though_no_statement_followed() {
    let (kc, disk, host, a) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    let before_admit = h.clone();
    admit(&mut h, &host, &n, &disk, &kc, &a);
    let before_remove = disk.load();
    h.change(&host, &n, disk.save(&kc), 0, |h, _| h.remove_member(ANN))
        .unwrap();
    assert_eq!(h.number, 2);
    // Restored to before the Remove, to before the Admit, or gone.
    for old in [before_remove.clone(), before_admit] {
        assert_eq!(
            HostChains::open(ROOM, Some(old), &n, 0),
            Err(Halt::OutOfStep)
        );
    }
    assert_eq!(HostChains::open(ROOM, None, &n, 0), Err(Halt::OutOfStep));
    // The current file opens.
    assert!(HostChains::open(ROOM, Some(disk.load()), &n, 0)
        .unwrap()
        .may_act(&n)
        .is_ok());
    // A room that wasn't checked against the Keychain acts in nothing.
    let mut stale = before_remove;
    assert_eq!(stale.may_act(&n), Err(Halt::OutOfStep));
    let r = stale.change(&host, &n, disk.save(&kc), 0, |h, host| {
        h.admit_device(host, ANN, a.public(), "Ann's MacBook", 1)
    });
    assert!(matches!(r, Err(Halt::OutOfStep)));
    assert!(matches!(
        stale.try_again(&host, &n, disk.save(&kc)),
        Err(Halt::OutOfStep)
    ));
    // A number for a room the host no longer lists is dropped; Stop sharing drops the rest.
    n.raise("room-gone", 4).unwrap();
    n.keep_only(&[ROOM]).unwrap();
    assert_eq!(numbers_of(&kc).len(), 1);
    n.forget(ROOM).unwrap();
    assert!(numbers_of(&kc).is_empty());
}

#[test]
fn a_crash_between_the_writes_raises_the_keychain_at_load_and_what_waits_still_waits() {
    let (kc, disk, host, a) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    kc.no_write.store(true, SeqCst);
    let c = admit(&mut h, &host, &n, &disk, &kc, &a);
    assert!(c.released.is_empty());
    assert!(c.keychain_error.is_some());
    // Yoke quits here; at the next launch the Keychain works again.
    kc.no_write.store(false, SeqCst);
    let mut h = HostChains::open(ROOM, Some(disk.load()), &n, 100).unwrap();
    assert_eq!(numbers_of(&kc)[ROOM], 1);
    assert_eq!(h.waiting(), [1]);
    let out = h.try_again(&host, &n, disk.save(&kc)).unwrap();
    assert_eq!(out.len(), 1);
    assert!(h.waiting().is_empty() && disk.load().waiting().is_empty());
}

#[test]
fn a_failed_keychain_write_holds_what_adds_trust_and_lets_a_removal_through() {
    let (kc, disk, host, a) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    let b = DeviceKey::random();
    kc.no_write.store(true, SeqCst);
    let held = admit(&mut h, &host, &n, &disk, &kc, &b);
    assert!(held.released.is_empty());
    assert_eq!(h.waiting(), [2]);
    assert!(matches!(
        h.try_again(&host, &n, disk.save(&kc)),
        Err(Halt::Keychain(_))
    ));
    // The host removes Ann's first Mac: it goes ahead while the Keychain still fails.
    let gone = h
        .change(&host, &n, disk.save(&kc), 1000, |h, host| {
            h.host_revoke(host, ANN, &a.id(), vec![], 5).unwrap()
        })
        .unwrap();
    assert!(gone.keychain_error.is_some());
    assert_eq!(gone.released.len(), 1);
    assert_eq!(h.waiting(), [2]);
    // Retried every minute; the retry countersigns nothing that waits.
    kc.no_write.store(false, SeqCst);
    h.retry(&n, 1059).unwrap();
    assert_eq!(numbers_of(&kc)[ROOM], 1);
    kc.no_write.store(true, SeqCst);
    assert!(h.retry(&n, 1060).is_err());
    kc.no_write.store(false, SeqCst);
    h.retry(&n, 1119).unwrap();
    assert_eq!(numbers_of(&kc)[ROOM], 1);
    h.retry(&n, 1120).unwrap();
    assert_eq!(numbers_of(&kc)[ROOM], 3);
    assert_eq!(h.waiting(), [2]);
    // Only Try again releases the addition.
    let out = h.try_again(&host, &n, disk.save(&kc)).unwrap();
    assert_eq!(out.len(), 1);
    // And at launch: a removal whose Keychain write failed is raised there too.
    kc.no_write.store(true, SeqCst);
    h.change(&host, &n, disk.save(&kc), 2000, |h, _| h.remove_member(ANN))
        .unwrap();
    kc.no_write.store(false, SeqCst);
    HostChains::open(ROOM, Some(disk.load()), &n, 3000).unwrap();
    assert_eq!(numbers_of(&kc)[ROOM], 4);
}

#[test]
fn an_item_that_cant_be_read_stops_every_hosted_room() {
    let (kc, disk, host, a) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    kc.locked.store(true, SeqCst);
    for room in [ROOM, "room-2"] {
        assert!(matches!(
            HostChains::open(room, Some(HostChains::new(room)), &n, 0),
            Err(Halt::Locked(_))
        ));
    }
    let before = h.clone();
    let mut saved = false;
    let r = h.change(
        &host,
        &n,
        |_| {
            saved = true;
            Ok(())
        },
        0,
        |h, _| h.remove_member(ANN),
    );
    assert!(matches!(r, Err(Halt::Locked(_))));
    assert!(!saved && h == before);
    // Once it can be read, the room opens again.
    kc.locked.store(false, SeqCst);
    assert!(HostChains::open(ROOM, Some(disk.load()), &n, 0).is_ok());
    // An item that holds something other than numbers counts as unreadable too.
    *kc.item.lock().unwrap() = Some(b"not json".to_vec());
    assert!(matches!(
        HostChains::open(ROOM, Some(disk.load()), &n, 0),
        Err(Halt::Locked(_))
    ));
}

#[test]
fn rooms_keep_separate_numbers_that_only_rise_under_one_lock() {
    let kc = Kc::default();
    let n = RoomNumbers::new(&kc);
    // one-shot: writers racing on one Keychain item, joined before the asserts.
    std::thread::scope(|s| {
        for i in 0..8 {
            let n = &n;
            s.spawn(move || {
                for k in 1..=20 {
                    n.raise(&format!("room-{i}"), k).unwrap();
                }
            });
        }
    });
    let all = numbers_of(&kc);
    assert_eq!(all.len(), 8);
    assert!(all.values().all(|v| *v == 20));
    n.raise("room-0", 3).unwrap();
    assert_eq!(numbers_of(&kc)["room-0"], 20);
}

/// `by`'s statement adding `new` to Ann's chain.
fn adds(h: &HostChains, by: &DeviceKey, new: &DeviceKey) -> Statement {
    Statement::sign(
        by,
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain: h.chain_of(ANN).unwrap().into(),
            admission: h.members[ANN].devices[&by.id()].admission.clone(),
            claim: Claim::Add {
                device: new.public(),
                name: "Ann's iMac".into(),
                added_at: 5,
            },
        },
    )
}

/// The host takes `s` as a trust change.
fn take(
    h: &mut HostChains,
    host: &DeviceKey,
    n: &RoomNumbers<&Kc>,
    disk: &Disk,
    kc: &Kc,
    s: &Statement,
) -> Changed<Result<Accepted, Refusal>> {
    h.change(host, n, disk.save(kc), 0, |h, host| {
        h.accept(host, s.clone())
    })
    .unwrap()
}

#[test]
fn a_countersignature_lost_in_a_crash_is_released_again_when_the_statement_comes_again() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    let first = admit(&mut h, &host, &n, &disk, &kc, &a);
    let s = adds(&h, &a, &b);
    let lost = take(&mut h, &host, &n, &disk, &kc, &s).released;
    // Yoke quits before it sends them: the file says nothing waits.
    let mut h = HostChains::open(ROOM, Some(disk.load()), &n, 0).unwrap();
    assert!(h.waiting().is_empty());
    let again = take(&mut h, &host, &n, &disk, &kc, &s);
    assert_eq!(again.released, lost);
    let mut v = MemberView::pin(ROOM, ANN, h.chain_of(ANN).unwrap(), &host.public().sign);
    v.apply(&first.released[0]).unwrap();
    v.apply(&again.released[0]).unwrap();
    assert!(v.trusts(&b.id()));
    // Its number has long been in the Keychain, so one that can't be written holds nothing up.
    kc.no_write.store(true, SeqCst);
    let again = take(&mut h, &host, &n, &disk, &kc, &s);
    assert_eq!(again.released, lost);
    assert!(h.waiting().is_empty());
}

#[test]
fn a_statement_that_comes_again_while_its_addition_waits_gets_nothing_signed() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    let first = admit(&mut h, &host, &n, &disk, &kc, &a);
    let s = adds(&h, &a, &b);
    kc.no_write.store(true, SeqCst);
    take(&mut h, &host, &n, &disk, &kc, &s);
    let again = take(&mut h, &host, &n, &disk, &kc, &s);
    assert!(again.released.is_empty());
    assert_eq!(h.waiting(), [2]);
    let mut v = MemberView::pin(ROOM, ANN, h.chain_of(ANN).unwrap(), &host.public().sign);
    v.apply(&first.released[0]).unwrap();
    for given in [again.value.unwrap(), h.accept(&host, s.clone()).unwrap()] {
        let Accepted::Countersigned(c) = given else {
            panic!("it was countersigned, unsigned so far");
        };
        assert!(v.apply(&c).is_err());
    }
    kc.no_write.store(false, SeqCst);
    // The Keychain takes it with the next delivery: released once.
    let done = take(&mut h, &host, &n, &disk, &kc, &s);
    assert_eq!(done.released.len(), 1);
    v.apply(&done.released[0]).unwrap();
    assert!(v.trusts(&b.id()));
}

#[test]
fn a_removed_members_waiting_addition_is_never_countersigned() {
    let (kc, disk, host, a, bo) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    kc.no_write.store(true, SeqCst);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    h.change(&host, &n, disk.save(&kc), 0, |h, host| {
        h.admit_device(host, "user_bo", bo.public(), "Bo's Mac", 1)
            .unwrap()
    })
    .unwrap();
    kc.no_write.store(false, SeqCst);
    let gone = h
        .change(&host, &n, disk.save(&kc), 0, |h, _| h.remove_member(ANN))
        .unwrap();
    let to: Vec<_> = gone
        .released
        .iter()
        .map(|c| c.body.member.as_str())
        .collect();
    assert_eq!(to, ["user_bo"]);
}

#[test]
fn an_addition_from_before_a_revocation_is_not_countersigned_again_once_the_device_is_back() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    let s = adds(&h, &a, &b);
    take(&mut h, &host, &n, &disk, &kc, &s);
    h.change(&host, &n, disk.save(&kc), 0, |h, host| {
        h.host_revoke(host, ANN, &b.id(), vec![], 6).unwrap()
    })
    .unwrap();
    // The host lets b back in, and the Keychain hasn't recorded that yet.
    kc.no_write.store(true, SeqCst);
    admit(&mut h, &host, &n, &disk, &kc, &b);
    let again = take(&mut h, &host, &n, &disk, &kc, &s);
    assert_eq!(again.value, Err(Refusal::Settled));
    assert!(again.released.is_empty());
    // Nor once it has: b's countersignature is the one for its return.
    kc.no_write.store(false, SeqCst);
    h.try_again(&host, &n, disk.save(&kc)).unwrap();
    assert_eq!(h.accept(&host, s), Err(Refusal::Settled));
}

#[test]
fn a_statement_delivered_twice_in_one_change_is_countersigned_once_and_only_after_the_keychain() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    let s = adds(&h, &a, &b);
    let twice = |h: &mut HostChains| {
        h.change(&host, &n, disk.save(&kc), 0, |h, host| {
            h.accept(host, s.clone()).unwrap();
            h.accept(host, s.clone()).unwrap();
        })
        .unwrap()
    };
    kc.no_write.store(true, SeqCst);
    let held = twice(&mut h);
    assert!(held.keychain_error.is_some());
    assert!(held.released.is_empty(), "the Keychain never recorded b");
    assert_eq!(h.waiting().len(), 1);
    kc.no_write.store(false, SeqCst);
    assert_eq!(h.try_again(&host, &n, disk.save(&kc)).unwrap().len(), 1);
    // Recorded now: asked for twice in one change, it still goes once.
    assert_eq!(twice(&mut h).released.len(), 1);
}

#[test]
fn a_device_revoked_while_its_addition_waits_is_never_countersigned() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    kc.no_write.store(true, SeqCst);
    admit(&mut h, &host, &n, &disk, &kc, &b);
    let gone = h
        .change(&host, &n, disk.save(&kc), 0, |h, host| {
            h.host_revoke(host, ANN, &b.id(), vec![], 6).unwrap()
        })
        .unwrap();
    assert_eq!(gone.released.len(), 1, "the revocation");
    assert!(h.waiting().is_empty() && disk.load().waiting().is_empty());
    kc.no_write.store(false, SeqCst);
    assert_eq!(h.try_again(&host, &n, disk.save(&kc)).unwrap(), []);
    // Nor when one change does both.
    let c = DeviceKey::random();
    let both = h
        .change(&host, &n, disk.save(&kc), 0, |h, host| {
            h.admit_device(host, ANN, c.public(), "Ann's iMac", 7)
                .unwrap();
            h.host_revoke(host, ANN, &c.id(), vec![], 8).unwrap();
        })
        .unwrap();
    assert!(both.released.iter().all(|c| c.body.added().is_none()));
    assert_eq!(both.released.len(), 1);
}

#[test]
fn a_change_that_takes_a_statement_and_removes_its_member_countersigns_nothing() {
    let (kc, disk, host, a) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    // A statement it takes for the first time, and one it countersigned before.
    for before in [false, true] {
        let mut h = HostChains::new(ROOM);
        admit(&mut h, &host, &n, &disk, &kc, &a);
        let s = adds(&h, &a, &DeviceKey::random());
        if before {
            take(&mut h, &host, &n, &disk, &kc, &s);
        }
        let gone = h
            .change(&host, &n, disk.save(&kc), 0, |h, host| {
                h.accept(host, s).unwrap();
                h.remove_member(ANN);
            })
            .unwrap();
        assert_eq!(gone.released, [], "taken before: {before}");
        assert!(h.waiting().is_empty());
    }
}

#[test]
fn a_device_whose_readmission_waits_still_goes_with_the_one_that_added_it() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    for waits in [true, false] {
        let mut h = HostChains::new(ROOM);
        kc.no_write.store(false, SeqCst);
        admit(&mut h, &host, &n, &disk, &kc, &a);
        let s = adds(&h, &a, &b);
        take(&mut h, &host, &n, &disk, &kc, &s);
        kc.no_write.store(waits, SeqCst);
        admit(&mut h, &host, &n, &disk, &kc, &b);
        h.change(&host, &n, disk.save(&kc), 0, |h, host| {
            h.host_revoke(host, ANN, &a.id(), vec![], 6).unwrap()
        })
        .unwrap();
        let left: Vec<_> = (h.trusted_devices().into_iter())
            .map(|(_, d)| d.id())
            .collect();
        // Once the host's own admission of b counts, b no longer rests on a.
        let stays = if waits { vec![] } else { vec![b.id()] };
        assert_eq!(left, stays, "waits: {waits}");
    }
}

#[test]
fn a_revoked_device_whose_readmission_waits_still_leads_to_those_it_added() {
    let (kc, disk, host, a, b, c) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    for (by, new) in [(&a, &b), (&b, &c)] {
        let s = adds(&h, by, new);
        take(&mut h, &host, &n, &disk, &kc, &s);
    }
    let revoke = |h: &mut HostChains, d: &DeviceKey, keep: Vec<String>| {
        h.change(&host, &n, disk.save(&kc), 0, |h, host| {
            h.host_revoke(host, ANN, &d.id(), keep, 6).unwrap()
        })
        .unwrap();
    };
    revoke(&mut h, &b, vec![c.id()]);
    kc.no_write.store(true, SeqCst);
    admit(&mut h, &host, &n, &disk, &kc, &b);
    // a added b, which added c: all three go, and so does b's readmission.
    revoke(&mut h, &a, vec![]);
    assert!(h.trusted_devices().is_empty());
    assert!(h.waiting().is_empty());
}

#[test]
fn the_hosts_own_revocation_is_countersigned_again_when_the_first_was_lost() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    let first = admit(&mut h, &host, &n, &disk, &kc, &a).released;
    let s = adds(&h, &a, &b);
    let added = take(&mut h, &host, &n, &disk, &kc, &s).released;
    let revoke = |h: &mut HostChains, keep: Vec<String>| {
        h.change(&host, &n, disk.save(&kc), 0, |h, host| {
            h.host_revoke(host, ANN, &a.id(), keep, 6)
        })
        .unwrap()
    };
    let lost = revoke(&mut h, vec![b.id()]).released;
    let again = revoke(&mut h, vec![b.id()]).released;
    assert_eq!(again, lost);
    let mut v = MemberView::pin(ROOM, ANN, h.chain_of(ANN).unwrap(), &host.public().sign);
    for c in first.iter().chain(&added).chain(&again) {
        v.apply(c).unwrap();
    }
    assert!(!v.trusts(&a.id()) && v.trusts(&b.id()));
    // It revokes no more than it did: asked to take b out too, it says no.
    let more = revoke(&mut h, vec![]);
    assert_eq!(more.value, Err(Refusal::UnknownTarget));
    assert_eq!(more.released, []);
}

#[test]
fn a_new_generations_addition_isnt_taken_for_one_that_waited_under_the_same_number() {
    let (kc, disk, host) = (Kc::default(), Disk::default(), DeviceKey::random());
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    kc.no_write.store(true, SeqCst);
    // Each admission takes two numbers, so these wait as 2 and 4, and are 1 and 2 after.
    for d in [DeviceKey::random(), DeviceKey::random()] {
        admit(&mut h, &host, &n, &disk, &kc, &d);
    }
    assert!(h.trusted_devices().is_empty());
    let numbers: Vec<_> = (h.rekey(&DeviceKey::random()).iter())
        .map(|c| c.body.number)
        .collect();
    assert_eq!(numbers, [1, 2]);
    assert_eq!(h.trusted_devices().len(), 2);
}

#[test]
fn a_lost_revocation_still_stands_while_the_readmission_waits() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    let s = adds(&h, &a, &b);
    take(&mut h, &host, &n, &disk, &kc, &s);
    // b revokes itself, the countersignature is lost, and the host lets b back in.
    let gone = Statement::sign(
        &b,
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain: h.chain_of(ANN).unwrap().into(),
            admission: h.members[ANN].devices[&b.id()].admission.clone(),
            claim: Claim::Revoke {
                target: b.id(),
                keep: vec![],
                listed: vec![],
                at: 6,
            },
        },
    );
    let lost = take(&mut h, &host, &n, &disk, &kc, &gone).released;
    kc.no_write.store(true, SeqCst);
    admit(&mut h, &host, &n, &disk, &kc, &b);
    let again = take(&mut h, &host, &n, &disk, &kc, &gone);
    assert_eq!(again.released, lost);
    assert_eq!(h.waiting().len(), 1, "b's readmission still waits");
    // Recorded, it ends that revocation.
    kc.no_write.store(false, SeqCst);
    h.try_again(&host, &n, disk.save(&kc)).unwrap();
    let late = take(&mut h, &host, &n, &disk, &kc, &gone);
    assert_eq!(late.value, Err(Refusal::Settled));
}

#[test]
fn a_lost_revocation_undoes_no_readmission_that_waits() {
    let (kc, disk, host, a, b, c) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    for (by, new) in [(&a, &b), (&b, &c)] {
        let s = adds(&h, by, new);
        take(&mut h, &host, &n, &disk, &kc, &s);
    }
    let gone = Statement::sign(
        &a,
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain: h.chain_of(ANN).unwrap().into(),
            admission: h.members[ANN].devices[&a.id()].admission.clone(),
            claim: Claim::Revoke {
                target: b.id(),
                keep: vec![],
                listed: vec![c.id()],
                at: 6,
            },
        },
    );
    // The host confirms it: both are out, and that is lost. c is let back in, and b's readmission
    // waits.
    take(&mut h, &host, &n, &disk, &kc, &gone);
    h.change(&host, &n, disk.save(&kc), 0, |h, host| {
        h.countersign_revocation(host, &gone, Some(Confirmation::default()))
            .unwrap()
    })
    .unwrap();
    assert_eq!(h.trusted_devices().len(), 1);
    admit(&mut h, &host, &n, &disk, &kc, &c);
    kc.no_write.store(true, SeqCst);
    admit(&mut h, &host, &n, &disk, &kc, &b);
    take(&mut h, &host, &n, &disk, &kc, &gone);
    kc.no_write.store(false, SeqCst);
    h.try_again(&host, &n, disk.save(&kc)).unwrap();
    let mut trusted: Vec<_> = (h.trusted_devices().into_iter())
        .map(|(_, d)| d.id())
        .collect();
    trusted.sort();
    let mut all = vec![a.id(), b.id(), c.id()];
    all.sort();
    assert_eq!(trusted, all);
}

#[test]
fn what_a_device_signed_while_out_is_refused_also_while_its_readmission_waits() {
    let (kc, disk, host, a, b) = (
        Kc::default(),
        Disk::default(),
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let n = RoomNumbers::new(&kc);
    let mut h = HostChains::new(ROOM);
    admit(&mut h, &host, &n, &disk, &kc, &a);
    let s = adds(&h, &a, &b);
    take(&mut h, &host, &n, &disk, &kc, &s);
    let revoke = |h: &mut HostChains| {
        h.change(&host, &n, disk.save(&kc), 0, |h, host| {
            h.host_revoke(host, ANN, &b.id(), vec![], 6).unwrap()
        })
        .unwrap();
    };
    let refused = |h: &HostChains, s: &Statement| h.clone().accept(&host, s.clone()).unwrap_err();
    revoke(&mut h);
    let old = adds(&h, &b, &DeviceKey::random());
    assert_eq!(refused(&h, &old), Refusal::SignerRevoked);

    kc.no_write.store(true, SeqCst);
    admit(&mut h, &host, &n, &disk, &kc, &b);
    assert_eq!(h.waiting().len(), 1);
    assert_eq!(refused(&h, &old), Refusal::WrongAdmission);
    // The host takes it back before the Keychain is written: what named that admission is void too.
    let cancelled = adds(&h, &b, &DeviceKey::random());
    revoke(&mut h);
    assert!(h.waiting().is_empty());
    admit(&mut h, &host, &n, &disk, &kc, &b);
    kc.no_write.store(false, SeqCst);
    // Another change releases the admission that waits.
    admit(&mut h, &host, &n, &disk, &kc, &DeviceKey::random());
    assert!(h.waiting().is_empty());
    for s in [&old, &cancelled] {
        assert_eq!(refused(&h, s), Refusal::WrongAdmission);
    }
    let now = adds(&h, &b, &DeviceKey::random());
    assert!(h.accept(&host, now).is_ok());
}
