use super::*;
use std::cell::RefCell;

const ROOM: &str = "room-1";
const ANN: &str = "user_ann";

/// A Keychain stand-in: `broken` reads fail as a locked Keychain would.
#[derive(Default)]
struct Stub {
    item: RefCell<Option<Vec<u8>>>,
    broken: bool,
}

impl Vault for Stub {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        if self.broken {
            return Err("Keychain read failed (-25308)".into());
        }
        Ok(self.item.borrow().clone())
    }
    fn set(&self, bytes: &[u8]) -> Result<(), String> {
        *self.item.borrow_mut() = Some(bytes.to_vec());
        Ok(())
    }
}

/// A room whose host admitted Ann's first Mac, `a`.
struct World {
    host: DeviceKey,
    h: HostChains,
    a: DeviceKey,
    first: Countersign,
}

fn world() -> World {
    let host = DeviceKey::random();
    let a = DeviceKey::random();
    let mut h = HostChains::new(ROOM);
    let first = h
        .admit_device(&host, ANN, a.public(), "Ann's MacBook", 1)
        .unwrap();
    World { host, h, a, first }
}

impl World {
    fn chain(&self) -> String {
        self.h.chain_of(ANN).unwrap().to_string()
    }

    fn body(&self, claim: Claim) -> Body {
        Body {
            room: ROOM.into(),
            member: ANN.into(),
            chain: self.chain(),
            admission: String::new(),
            claim,
        }
    }

    /// `claim` signed by `by`, under the admission the host has for it when it has one.
    fn signed(&self, by: &DeviceKey, claim: Claim) -> Statement {
        let known = self.h.members[ANN].devices.get(&by.id());
        let admission = known.map(|r| r.admission.clone()).unwrap_or_default();
        Statement::sign(
            by,
            Body {
                admission,
                ..self.body(claim)
            },
        )
    }

    fn add_stmt(&self, by: &DeviceKey, new: &DeviceKey, added_at: u64) -> Statement {
        self.signed(
            by,
            Claim::Add {
                device: new.public(),
                name: "Ann's iMac".into(),
                added_at,
            },
        )
    }

    fn revoke_stmt(
        &self,
        by: &DeviceKey,
        target: &DeviceKey,
        keep: &[&DeviceKey],
        listed: &[&DeviceKey],
    ) -> Statement {
        self.signed(
            by,
            Claim::Revoke {
                target: target.id(),
                keep: keep.iter().map(|k| k.id()).collect(),
                listed: listed.iter().map(|k| k.id()).collect(),
                at: 50,
            },
        )
    }

    /// `by` signs a new device into the chain, and the host countersigns it.
    fn added(&mut self, by: &DeviceKey) -> (DeviceKey, Countersign) {
        let new = DeviceKey::random();
        let s = self.add_stmt(by, &new, 10);
        let c = countersigned(self.h.accept(&self.host, s));
        (new, c)
    }

    fn added_a(&mut self) -> (DeviceKey, Countersign) {
        let new = DeviceKey::random();
        let s = self.add_stmt(&self.a, &new, 10);
        let c = countersigned(self.take(s));
        (new, c)
    }

    fn take(&mut self, s: Statement) -> Result<Accepted, Refusal> {
        self.h.accept(&self.host, s)
    }

    fn view(&self) -> MemberView {
        let mut v = MemberView::pin(ROOM, ANN, &self.chain(), &self.host.public().sign);
        v.apply(&self.first).unwrap();
        v
    }

    fn revoked(&self, k: &DeviceKey) -> bool {
        self.h.members[ANN].devices[&k.id()].revoked.is_some()
    }
}

fn countersigned(a: Result<Accepted, Refusal>) -> Countersign {
    match a {
        Ok(Accepted::Countersigned(c)) => c,
        other => panic!("expected a countersignature, got {other:?}"),
    }
}

fn needs_confirmation(a: Result<Accepted, Refusal>) -> Decision {
    match a {
        Ok(Accepted::NeedsConfirmation(d)) => d,
        other => panic!("expected a decision for the host, got {other:?}"),
    }
}

fn revoked_by(c: &Countersign) -> Vec<String> {
    match &c.body.counted {
        Counted::Revoke { revoked, .. } => revoked.clone(),
        other => panic!("not a revocation: {other:?}"),
    }
}

#[test]
fn a_device_key_is_made_once_kept_and_reloaded() {
    let vault = Stub::default();
    let made = DeviceKey::load_or_make(&vault).unwrap();
    assert!(vault.item.borrow().is_some());
    let again = DeviceKey::load_or_make(&vault).unwrap();
    assert_eq!(made.id(), again.id());
    assert_eq!(made.public(), again.public());
    assert_eq!(B64.decode(made.id()).unwrap().len(), 16);

    let w = world();
    let s = Statement::sign(
        &again,
        w.body(Claim::Add {
            device: DeviceKey::random().public(),
            name: "x".into(),
            added_at: 1,
        }),
    );
    assert!(s.verify(&made.public()));
    assert!(!s.verify(&w.a.public()));
    let mut tampered = s.clone();
    tampered.body.member = "user_bo".into();
    assert!(!tampered.verify(&made.public()));

    // A Keychain that can't be read is an error, never a reason to replace the key.
    let locked = Stub {
        broken: true,
        ..Stub::default()
    };
    assert!(DeviceKey::load_or_make(&locked).is_err());
    assert!(locked.item.borrow().is_none());
    let garbled = Stub::default();
    *garbled.item.borrow_mut() = Some(b"not a key".to_vec());
    assert!(DeviceKey::load_or_make(&garbled).is_err());
    assert_eq!(garbled.item.borrow().as_deref(), Some(&b"not a key"[..]));
}

#[test]
fn a_first_device_enters_only_through_the_hosts_admit_or_code() {
    let mut w = world();
    // A device that names itself, for a member with a chain: whatever else came with it (a MAC
    // under the room key, the relay's `from`), the host goes only by a trusted signer.
    let me = DeviceKey::random();
    let s = w.add_stmt(&me, &me, 1);
    assert_eq!(w.take(s), Err(Refusal::UnknownSigner));
    // Signed by the new key in a trusted device's name.
    let mut forged = w.add_stmt(&me, &me, 1);
    forged.signer = Signer::Device(w.a.id());
    assert_eq!(w.take(forged), Err(Refusal::BadSignature));
    // An admitted member with no device yet has no chain to add to.
    let bo = Statement::sign(
        &me,
        Body {
            member: "user_bo".into(),
            ..w.body(Claim::Add {
                device: me.public(),
                name: "Bo".into(),
                added_at: 1,
            })
        },
    );
    assert_eq!(w.take(bo), Err(Refusal::NoChain));
    // The host's Admit gives that member a chain of their own.
    w.h.admit_device(&w.host, "user_bo", me.public(), "Bo's Mac", 2)
        .unwrap();
    assert_ne!(w.h.chain_of("user_bo"), w.h.chain_of(ANN));
}

#[test]
fn statements_from_outside_the_chain_from_a_revoked_signer_or_for_another_room_are_refused() {
    let mut w = world();
    let stranger = DeviceKey::random();
    let s = w.add_stmt(&stranger, &DeviceKey::random(), 1);
    assert_eq!(w.take(s), Err(Refusal::UnknownSigner));

    let (b, _) = w.added_a();
    w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 20).unwrap();
    // Backdated to before the revocation: the host goes by when it got it.
    let late = w.add_stmt(&b, &DeviceKey::random(), 5);
    assert_eq!(w.take(late), Err(Refusal::SignerRevoked));

    let mut other_room = w.add_stmt(&w.a, &DeviceKey::random(), 1);
    other_room.body.room = "room-2".into();
    let other_room = Statement::sign(&w.a, other_room.body);
    assert_eq!(w.take(other_room), Err(Refusal::WrongRoom));

    w.h.admit_device(&w.host, "user_bo", DeviceKey::random().public(), "Bo", 2)
        .unwrap();
    let for_bo = Statement::sign(
        &w.a,
        Body {
            member: "user_bo".into(),
            chain: w.h.chain_of("user_bo").unwrap().into(),
            ..w.body(Claim::Add {
                device: DeviceKey::random().public(),
                name: "x".into(),
                added_at: 1,
            })
        },
    );
    assert_eq!(w.take(for_bo), Err(Refusal::UnknownSigner));

    let stale = Statement::sign(
        &w.a,
        Body {
            chain: "an-earlier-chain".into(),
            ..w.body(Claim::Add {
                device: DeviceKey::random().public(),
                name: "x".into(),
                added_at: 1,
            })
        },
    );
    assert_eq!(w.take(stale), Err(Refusal::WrongChain));
}

#[test]
fn a_member_device_trusts_only_what_the_pinned_host_countersigned() {
    let mut w = world();
    let mut v = w.view();
    assert!(v.trusts(&w.a.id()));
    // A statement alone, however well signed, adds nobody here.
    let c = DeviceKey::random();
    let _uncountersigned = w.add_stmt(&w.a, &c, 1);
    assert!(!v.trusts(&c.id()));

    // A countersignature from a key other than the pinned host's.
    let relay = DeviceKey::random();
    let mut other = HostChains::new(ROOM);
    let fake = other
        .admit_device(&relay, ANN, c.public(), "relay", 1)
        .unwrap();
    assert_eq!(v.apply(&fake), Err(Ignored::NotTheHost));
    let mut relabeled = fake.clone();
    relabeled.body.host = w.host.public().sign;
    assert_eq!(v.apply(&relabeled), Err(Ignored::BadSignature));
    assert!(!v.trusts(&c.id()));

    // Delivered out of order, a revocation still wins over the revoked device's addition, and
    // what it signed after its revocation never got a countersignature to deliver.
    let (b, add_b) = w.added_a();
    let rev_b = w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 20).unwrap();
    assert_eq!(w.take(w.add_stmt(&b, &c, 1)), Err(Refusal::SignerRevoked));
    v.apply(&rev_b).unwrap();
    v.apply(&add_b).unwrap();
    assert!(!v.trusts(&b.id()));
    assert!(!v.trusts(&c.id()));
}

#[test]
fn a_new_host_key_countersigns_the_room_file_again_and_no_room_file_means_enrolling_again() {
    let mut w = world();
    let (b, _) = w.added_a();
    let (c, _) = w.added_a();
    w.h.host_revoke(&w.host, ANN, &c.id(), vec![], 20).unwrap();
    let mut old = w.view();

    let host2 = DeviceKey::random();
    let again = w.h.rekey(&host2);
    assert_eq!(w.h.generation, 1);
    assert!(again
        .iter()
        .all(|c| c.body.generation == 1 && c.body.host == host2.public().sign));
    assert_eq!(
        again.len(),
        4,
        "every countersigned addition and revocation, in order"
    );
    // Devices that pinned the old key take nothing from the new one until K4 pins it.
    assert_eq!(old.apply(&again[0]), Err(Ignored::NotTheHost));

    old.repin(&w.chain(), &host2.public().sign, 1);
    for c in &again {
        old.apply(c).unwrap();
    }
    assert!(old.trusts(&w.a.id()) && old.trusts(&b.id()));
    assert!(!old.trusts(&c.id()), "a revocation carries over");
    assert_eq!(old.apply(&w.first), Err(Ignored::NotTheHost));

    // With no room file there is no chain at all: every device enrolls again.
    let mut fresh = HostChains::new(ROOM);
    assert_eq!(
        fresh.accept(&host2, w.add_stmt(&b, &DeviceKey::random(), 1)),
        Err(Refusal::NoChain)
    );
}

#[test]
fn a_revocation_holds_on_the_members_own_devices_at_once() {
    let mut w = world();
    let (b, add_b) = w.added_a();
    let mut v = w.view();
    v.apply(&add_b).unwrap();
    assert!(v.accepts_from(&b.id()));
    let s = w.revoke_stmt(&w.a, &b, &[], &[]);
    assert!(v.note_revocation(&s));
    assert!(!v.accepts_from(&b.id()));
    // Nothing is dropped locally: the host's countersignature settles it.
    assert!(v.trusts(&b.id()));
    // One the revoked device signs now changes nothing here.
    assert!(!v.note_revocation(&w.revoke_stmt(&b, &w.a, &[], &[])));
    assert!(v.accepts_from(&w.a.id()));
}

#[test]
fn the_host_countersigns_without_asking_only_its_own_and_plain_self_revocations() {
    let mut w = world();
    let (b, _) = w.added_a();
    // The host's own.
    w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 20).unwrap();
    // A device revoking itself, having added nobody.
    let (c, _) = w.added_a();
    let cs = countersigned(w.take(w.revoke_stmt(&c, &c, &[], &[])));
    assert_eq!(revoked_by(&cs), [c.id()]);
    // One whose device added only devices that are now revoked.
    let (d, _) = w.added_a();
    let (e, _) = w.added(&d);
    w.h.host_revoke(&w.host, ANN, &e.id(), vec![], 20).unwrap();
    let cs = countersigned(w.take(w.revoke_stmt(&d, &d, &[], &[])));
    assert_eq!(revoked_by(&cs), [d.id()]);
}

#[test]
fn every_other_revocation_waits_for_the_hosts_confirmation() {
    let mut w = world();
    // Signed by another of Ann's devices: the signing key decides, not who the relay says sent it.
    let (b, _) = w.added_a();
    needs_confirmation(w.take(w.revoke_stmt(&w.a, &b, &[], &[])));
    assert!(!w.revoked(&b));

    // A self-revocation with a live subtree, listing it empty or short.
    let (c, _) = w.added_a();
    let (c1, _) = w.added(&c);
    let (_c2, _) = w.added(&c);
    let d = needs_confirmation(w.take(w.revoke_stmt(&c, &c, &[], &[])));
    assert_eq!(d.subtree.len(), 2);
    // A second statement from c now waits on c's revocation; another device lists its subtree short.
    assert_eq!(
        w.take(w.revoke_stmt(&c, &c, &[], &[&c1])),
        Ok(Accepted::Held)
    );
    let (h, _) = w.added_a();
    let (h1, _) = w.added(&h);
    let (_h2, _) = w.added(&h);
    needs_confirmation(w.take(w.revoke_stmt(&h, &h, &[], &[&h1])));

    // Its child is revoked, but the grandchild is live.
    let (e, _) = w.added_a();
    let (e1, _) = w.added(&e);
    let (e2, _) = w.added(&e1);
    w.h.host_revoke(&w.host, ANN, &e1.id(), vec![e2.id()], 20)
        .unwrap();
    let d = needs_confirmation(w.take(w.revoke_stmt(&e, &e, &[], &[])));
    assert_eq!(
        d.subtree.iter().map(|r| r.id.clone()).collect::<Vec<_>>(),
        [e2.id()]
    );

    // Its child's own revocation is still waiting, and that child added a device since, held.
    let (f, _) = w.added_a();
    let (f1, _) = w.added(&f);
    needs_confirmation(w.take(w.revoke_stmt(&w.a, &f1, &[], &[])));
    assert_eq!(
        w.take(w.add_stmt(&f1, &DeviceKey::random(), 30)),
        Ok(Accepted::Held)
    );
    let d = needs_confirmation(w.take(w.revoke_stmt(&f, &f, &[], &[])));
    assert_eq!(d.subtree.len(), 2);
    assert!(d.subtree.iter().any(|r| r.after_removal));

    // A self-revocation that also names a sibling another Mac added.
    let (g, _) = w.added_a();
    let (sibling, _) = w.added_a();
    needs_confirmation(w.take(w.revoke_stmt(&g, &g, &[], &[&sibling])));
    assert!(!w.revoked(&g));
}

#[test]
fn a_confirmed_revocation_takes_what_it_doesnt_keep_and_its_signer_stays() {
    let mut w = world();
    let (b, _) = w.added_a();
    let (b1, _) = w.added(&b);
    let (b2, _) = w.added(&b);
    // b1, inside b's subtree, revokes b and keeps nothing it names; b2, never named, goes too.
    let s = w.revoke_stmt(&b1, &b, &[], &[]);
    needs_confirmation(w.take(s.clone()));
    assert_eq!(
        w.h.countersign_revocation(
            &w.host,
            &s,
            Some(Confirmation {
                keep: vec![b2.id()]
            })
        ),
        Err(Refusal::KeptSetIsTheStatements),
        "the host can't change the kept set of another device's statement"
    );
    let cs = countersigned(w.h.countersign_revocation(&w.host, &s, Some(Confirmation::default())));
    assert_eq!(revoked_by(&cs), [b.id(), b2.id()]);
    assert!(!w.revoked(&b1), "the signer stays trusted");

    // A self-revocation: the host picks what to keep in the dialog.
    let (c, _) = w.added_a();
    let (c1, _) = w.added(&c);
    let (c2, _) = w.added(&c);
    let s = w.revoke_stmt(&c, &c, &[], &[&c1, &c2]);
    needs_confirmation(w.take(s.clone()));
    let cs = countersigned(w.h.countersign_revocation(
        &w.host,
        &s,
        Some(Confirmation {
            keep: vec![c1.id()],
        }),
    ));
    assert_eq!(revoked_by(&cs), [c.id(), c2.id()]);
    assert!(!w.revoked(&c1));
}

#[test]
fn a_self_revocation_that_re_signs_is_refused_and_changes_nothing() {
    let mut w = world();
    let (b, add_b) = w.added_a();
    let (b1, add_b1) = w.added(&b);
    let mut v = w.view();
    v.apply(&add_b).unwrap();
    v.apply(&add_b1).unwrap();
    // Both signers are trusted here, so only the re-signatures make these refused.
    assert!(v.accepts_from(&b.id()) && v.accepts_from(&b1.id()));
    for s in [
        w.revoke_stmt(&b, &b, &[&b1], &[&b1]),
        w.revoke_stmt(&b1, &b1, &[&b], &[]),
    ] {
        assert_eq!(w.take(s.clone()), Err(Refusal::SelfRevocationResigns));
        assert!(!v.note_revocation(&s));
    }
    assert!(w.h.decisions(ANN).is_empty());
    assert!(!w.revoked(&b) && !w.revoked(&b1));
    assert!(v.accepts_from(&b1.id()));
}

#[test]
fn an_addition_after_its_signers_revocation_is_held_and_goes_with_it() {
    let mut w = world();
    let (b, _) = w.added_a();
    let (b1, _) = w.added(&b);
    let s = w.revoke_stmt(&b, &b, &[], &[&b1]);
    needs_confirmation(w.take(s.clone()));
    let late = DeviceKey::random();
    assert_eq!(w.take(w.add_stmt(&b, &late, 1)), Ok(Accepted::Held));
    let d = &w.h.decisions(ANN)[0];
    let row = d.subtree.iter().find(|r| r.id == late.id()).unwrap();
    assert!(row.after_removal);
    // Ticked or not, it can't be kept.
    let cs = countersigned(w.h.countersign_revocation(
        &w.host,
        &s,
        Some(Confirmation {
            keep: vec![b1.id(), late.id()],
        }),
    ));
    assert_eq!(revoked_by(&cs), [b.id(), late.id()]);
    assert!(!w.revoked(&b1));
}

#[test]
fn what_a_device_signs_while_its_revocation_waits_counts_only_if_the_host_declines() {
    let mut w = world();
    let (b, _) = w.added_a();
    let s = w.revoke_stmt(&w.a, &b, &[], &[]);
    needs_confirmation(w.take(s.clone()));
    let late = DeviceKey::random();
    assert_eq!(w.take(w.add_stmt(&b, &late, 1)), Ok(Accepted::Held));
    // b revoking a in return joins the same decision rather than starting another.
    assert_eq!(
        w.take(w.revoke_stmt(&b, &w.a, &[], &[])),
        Ok(Accepted::Held)
    );
    let ds = w.h.decisions(ANN);
    assert_eq!(ds.len(), 1);
    assert_eq!(ds[0].held.len(), 2);

    let after = w.h.decline(&w.host, &s).unwrap();
    assert!(
        matches!(&after[0], Accepted::Countersigned(c) if c.body.counted == Counted::Decline { target: b.id(), revocation: s.hash() })
    );
    assert!(
        matches!(&after[1], Accepted::Countersigned(c) if matches!(&c.body.counted, Counted::Add { device, .. } if device.id() == late.id()))
    );
    assert!(
        matches!(&after[2], Accepted::NeedsConfirmation(_)),
        "b's own revocation of a now waits in turn"
    );
    assert!(!w.revoked(&b) && !w.revoked(&w.a));
    assert!(w.h.members[ANN].devices[&late.id()].countersigned);
}

#[test]
fn removing_a_member_ends_their_chain_and_a_return_starts_a_new_one() {
    let mut w = world();
    let old = w.chain();
    let (b, _) = w.added_a();
    let stale = w.add_stmt(&b, &DeviceKey::random(), 1);
    w.h.remove_member(ANN);
    assert_eq!(w.take(stale.clone()), Err(Refusal::NoChain));
    w.h.admit_device(&w.host, ANN, w.a.public(), "Ann's MacBook", 99)
        .unwrap();
    assert_ne!(w.chain(), old);
    assert_eq!(w.take(stale), Err(Refusal::WrongChain));
}

#[test]
fn a_revocation_delivered_again_changes_nothing() {
    let mut w = world();
    let (b, _) = w.added_a();
    let s = w.revoke_stmt(&b, &w.a, &[], &[]);
    needs_confirmation(w.take(s.clone()));
    // The relay hands it over again, as it does on a reconnect: still one decision.
    needs_confirmation(w.take(s.clone()));
    assert_eq!(w.h.decisions(ANN).len(), 1);
    // What the target signs meanwhile is held once, however often it arrives.
    let late = w.add_stmt(&w.a, &DeviceKey::random(), 30);
    assert_eq!(w.take(late.clone()), Ok(Accepted::Held));
    assert_eq!(w.take(late), Ok(Accepted::Held));
    assert_eq!(w.h.decisions(ANN)[0].held.len(), 1);

    let after = w.h.decline(&w.host, &s).unwrap();
    assert_eq!(after.len(), 2, "the decline and the one held addition");
    assert!(w.h.decisions(ANN).is_empty());
    // Declined, it stays declined: a redelivery opens no dialog and gets the decline once more.
    assert_eq!(w.take(s), Ok(after[0].clone()));
    assert!(w.h.decisions(ANN).is_empty());
    assert!(matches!(
        w.take(w.add_stmt(&w.a, &DeviceKey::random(), 40)),
        Ok(Accepted::Countersigned(_))
    ));
}

#[test]
fn a_decline_lets_the_members_devices_take_the_target_again() {
    let mut w = world();
    let (b, add_b) = w.added_a();
    let mut v = w.view();
    v.apply(&add_b).unwrap();
    let s = w.revoke_stmt(&w.a, &b, &[], &[]);
    assert!(v.note_revocation(&s));
    assert!(!v.accepts_from(&b.id()));
    needs_confirmation(w.take(s.clone()));
    for a in w.h.decline(&w.host, &s).unwrap() {
        v.apply(&countersigned(Ok(a))).unwrap();
    }
    assert!(v.accepts_from(&b.id()));
}

#[test]
fn a_second_revocation_of_a_device_already_revoked_is_dropped() {
    let mut w = world();
    let (b, _) = w.added_a();
    let (c, _) = w.added_a();
    let by_a = w.revoke_stmt(&w.a, &b, &[], &[]);
    needs_confirmation(w.take(by_a.clone()));
    needs_confirmation(w.take(w.revoke_stmt(&c, &b, &[], &[])));
    assert_eq!(w.h.decisions(ANN).len(), 2);
    let by_c = w.revoke_stmt(&c, &b, &[], &[]);
    let ended =
        countersigned(w.h.countersign_revocation(&w.host, &by_a, Some(Confirmation::default())));
    assert!(w.h.decisions(ANN).is_empty());
    assert!(w.revoked(&b));
    // Delivered again, neither opens anything: the dropped one is refused, and the other gets the
    // countersignature it had.
    assert_eq!(w.take(by_c), Err(Refusal::UnknownTarget));
    assert_eq!(countersigned(w.take(by_a)), ended);
    assert!(w.h.decisions(ANN).is_empty());
}

#[test]
fn an_addition_with_a_key_that_doesnt_decode_is_refused() {
    let mut w = world();
    let s = w.signed(
        &w.a,
        Claim::Add {
            device: DevicePublic {
                sign: "not-a-key".into(),
                kx: String::new(),
            },
            name: "x".into(),
            added_at: 1,
        },
    );
    assert_eq!(w.take(s), Err(Refusal::BadKey));
}

#[test]
fn a_member_device_settles_each_revocation_by_its_own_decline() {
    let mut w = world();
    let (b, add_b) = w.added_a();
    let (c, add_c) = w.added_a();
    let mut v = w.view();
    v.apply(&add_b).unwrap();
    v.apply(&add_c).unwrap();
    let by_a = w.revoke_stmt(&w.a, &b, &[], &[]);
    let by_c = w.revoke_stmt(&c, &b, &[], &[]);
    needs_confirmation(w.take(by_a.clone()));
    needs_confirmation(w.take(by_c.clone()));
    assert!(v.note_revocation(&by_a) && v.note_revocation(&by_c));
    // Declining a's leaves c's revocation standing, here as on the host.
    for a in w.h.decline(&w.host, &by_a).unwrap() {
        v.apply(&countersigned(Ok(a))).unwrap();
    }
    assert!(!v.accepts_from(&b.id()));
    assert_eq!(w.h.decisions(ANN).len(), 1);
    // a's revocation, redelivered after its decline, changes nothing.
    assert!(!v.note_revocation(&by_a));

    // A decline that reaches a device before its revocation does settles it all the same.
    let mut late = w.view();
    late.apply(&add_b).unwrap();
    late.apply(&add_c).unwrap();
    for a in w.h.decline(&w.host, &by_c).unwrap() {
        late.apply(&countersigned(Ok(a))).unwrap();
    }
    assert!(!late.note_revocation(&by_c));
    assert!(late.accepts_from(&b.id()));
}

#[test]
fn a_device_whose_exchange_key_doesnt_decode_is_refused_at_admit_and_at_addition() {
    let mut w = world();
    let bad = DevicePublic {
        sign: DeviceKey::random().public().sign,
        kx: "short".into(),
    };
    assert_eq!(
        w.h.admit_device(&w.host, "user_bo", bad.clone(), "Bo", 1),
        Err(Refusal::BadKey)
    );
    assert!(w.h.chain_of("user_bo").is_none());
    let s = w.signed(
        &w.a,
        Claim::Add {
            device: bad,
            name: "x".into(),
            added_at: 1,
        },
    );
    assert_eq!(w.take(s), Err(Refusal::BadKey));
}

#[test]
fn a_revocation_countersigned_ends_the_refusals_it_settles_whatever_the_order() {
    let mut w = world();
    let (b, add_b) = w.added_a();
    let (c, add_c) = w.added_a();
    let mut v = w.view();
    v.apply(&add_b).unwrap();
    v.apply(&add_c).unwrap();
    let of_b = w.revoke_stmt(&w.a, &b, &[], &[]);
    let of_c = w.revoke_stmt(&w.a, &c, &[], &[]);
    assert!(v.note_revocation(&of_b) && v.note_revocation(&of_c));
    needs_confirmation(w.take(of_b.clone()));
    let cs =
        countersigned(w.h.countersign_revocation(&w.host, &of_b, Some(Confirmation::default())));
    v.apply(&cs).unwrap();
    assert!(!v.trusts(&b.id()));
    assert_eq!(v.refused.len(), 1, "only c's refusal is still waiting");
    assert!(!v.accepts_from(&c.id()));

    // The device's own copy of the revocation arriving after the host's adds nothing.
    let mut late = w.view();
    late.apply(&add_b).unwrap();
    late.apply(&cs).unwrap();
    assert!(!late.note_revocation(&of_b));
    assert!(late.refused.is_empty());
}

#[test]
fn an_addition_delivered_again_gets_the_countersignature_it_had() {
    let mut w = world();
    let b = DeviceKey::random();
    let s = w.add_stmt(&w.a, &b, 10);
    let first = countersigned(w.take(s.clone()));
    w.added_a();
    let before = w.h.clone();
    assert_eq!(countersigned(w.take(s.clone())), first);
    assert_eq!(w.h, before, "nothing is stored or numbered again");
    // Another statement for the same device isn't that one.
    let other = w.add_stmt(&w.a, &b, 11);
    assert_eq!(w.take(other), Err(Refusal::AlreadyInChain));
    // Its signer revoked since, keeping b, the addition still stands.
    w.h.host_revoke(&w.host, ANN, &w.a.id(), vec![b.id()], 20)
        .unwrap();
    assert_eq!(countersigned(w.take(s.clone())), first);
    // With b revoked too, it is given to no one.
    w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 21).unwrap();
    assert_eq!(w.take(s), Err(Refusal::Settled));
}

#[test]
fn a_device_that_revoked_itself_can_fetch_the_countersignature_again() {
    let mut w = world();
    let (b, _) = w.added_a();
    let s = w.revoke_stmt(&b, &b, &[], &[]);
    let first = countersigned(w.take(s.clone()));
    assert_eq!(revoked_by(&first), [b.id()]);
    assert_eq!(countersigned(w.take(s)), first);
}

#[test]
fn after_a_new_host_key_a_statement_delivered_again_gets_that_keys_countersignature() {
    let mut w = world();
    let b = DeviceKey::random();
    let s = w.add_stmt(&w.a, &b, 10);
    countersigned(w.take(s.clone()));
    let new = DeviceKey::random();
    let again = w.h.rekey(&new);
    assert_eq!(countersigned(w.h.accept(&new, s)), again[1]);
}

#[test]
fn a_revocation_from_before_its_device_was_let_back_in_counts_no_more() {
    let mut w = world();
    let (b, _) = w.added_a();
    let by_b = w.revoke_stmt(&b, &b, &[], &[]);
    let by_a = w.revoke_stmt(&w.a, &b, &[], &[]);
    let back = |w: &mut World| {
        w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", 30)
            .unwrap();
        w.h.clone()
    };
    countersigned(w.take(by_b.clone()));
    let before = back(&mut w);
    assert_eq!(w.take(by_b), Err(Refusal::Settled));
    assert_eq!(w.h, before, "b stays trusted");
    needs_confirmation(w.take(by_a.clone()));
    countersigned(w.h.countersign_revocation(&w.host, &by_a, Some(Confirmation::default())));
    let before = back(&mut w);
    assert_eq!(w.take(by_a), Err(Refusal::Settled));
    assert_eq!(w.h, before, "and the host is asked nothing");
}

#[test]
fn a_lost_revocation_of_several_devices_still_tells_of_those_not_let_back_in() {
    let mut w = world();
    let (b, add_b) = w.added_a();
    let (c, add_c) = w.added(&b);
    let s = w.revoke_stmt(&w.a, &b, &[], &[&c]);
    needs_confirmation(w.take(s.clone()));
    // The countersignature is lost, and the host lets c back in.
    let lost =
        countersigned(w.h.countersign_revocation(&w.host, &s, Some(Confirmation::default())));
    assert_eq!(revoked_by(&lost), [b.id(), c.id()]);
    w.h.admit_device(&w.host, ANN, c.public(), "Ann's iMac", 30)
        .unwrap();

    let again = countersigned(w.take(s.clone()));
    assert_eq!(revoked_by(&again), [b.id()]);
    let mut v = w.view();
    for a in [&add_b, &add_c, &again] {
        v.apply(a).unwrap();
    }
    assert!(!v.trusts(&b.id()) && v.trusts(&c.id()));
    assert!(w.revoked(&b) && !w.revoked(&c));
    assert_eq!(countersigned(w.take(s.clone())), again, "made once");
    // With both back it says nothing any more.
    w.h.admit_device(&w.host, ANN, b.public(), "Ann's iPad", 40)
        .unwrap();
    assert_eq!(w.take(s), Err(Refusal::Settled));
    assert!(!w.revoked(&b) && !w.revoked(&c));
}

/// Ann's iMac `b`, which the host revoked, and what it signed: an addition, a revocation of
/// Ann's first Mac and one of itself.
fn signed_by_a_revoked_mac(w: &mut World) -> (DeviceKey, DeviceKey, Vec<Statement>) {
    let (b, _) = w.added_a();
    let c = DeviceKey::random();
    w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 20).unwrap();
    let signed = vec![
        w.add_stmt(&b, &c, 21),
        w.revoke_stmt(&b, &w.a, &[], &[]),
        w.revoke_stmt(&b, &b, &[], &[]),
    ];
    (b, c, signed)
}

#[test]
fn a_statement_refused_while_its_device_was_revoked_is_refused_once_the_device_is_back() {
    let mut w = world();
    let (b, c, signed) = signed_by_a_revoked_mac(&mut w);
    let revoked = w.h.clone();
    for s in &signed {
        assert_eq!(w.take(s.clone()), Err(Refusal::SignerRevoked));
    }
    assert_eq!(w.h, revoked, "a refused statement leaves nothing behind");

    w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", 30)
        .unwrap();
    let back = w.h.clone();
    let again: Vec<_> = (signed.iter())
        .map(|s| {
            w.h = back.clone();
            (w.take(s.clone()), w.h == back)
        })
        .collect();
    let refused = (Err(Refusal::WrongAdmission), true);
    assert_eq!(again, [refused.clone(), refused.clone(), refused]);

    // What it signs now it is back counts.
    let s = w.add_stmt(&b, &c, 31);
    countersigned(w.take(s));
    let s = w.revoke_stmt(&b, &w.a, &[], &[]);
    needs_confirmation(w.take(s));
}

#[test]
fn a_statement_from_before_a_revocation_that_comes_once_the_device_is_back_is_refused() {
    let mut w = world();
    let (b, _) = w.added_a();
    let (c, d) = (DeviceKey::random(), DeviceKey::random());
    let late = w.add_stmt(&b, &c, 11);
    // These were held for the host, who then confirmed the revocation.
    let held = [w.add_stmt(&b, &d, 12), w.revoke_stmt(&b, &w.a, &[], &[])];
    let gone = w.revoke_stmt(&w.a, &b, &[], &[]);
    needs_confirmation(w.take(gone.clone()));
    for s in &held {
        assert_eq!(w.take(s.clone()), Ok(Accepted::Held));
    }
    countersigned(w.h.countersign_revocation(&w.host, &gone, Some(Confirmation::default())));

    w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", 30)
        .unwrap();
    let back = w.h.clone();
    assert_eq!(w.take(late), Err(Refusal::WrongAdmission));
    for s in held {
        assert_eq!(w.take(s), Err(Refusal::WrongAdmission));
    }
    assert_eq!(w.h, back);
}

#[test]
fn an_addition_countersigned_before_its_signer_left_and_came_back_is_answered_as_it_was() {
    let mut w = world();
    let (b, _) = w.added_a();
    let c = DeviceKey::random();
    let s = w.add_stmt(&b, &c, 11);
    let first = countersigned(w.take(s.clone()));
    w.h.host_revoke(&w.host, ANN, &b.id(), vec![c.id()], 20)
        .unwrap();
    w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", 30)
        .unwrap();
    let back = w.h.clone();
    assert_eq!(countersigned(w.take(s)), first);
    assert_eq!(w.h, back, "nothing is stored or numbered again");
}

#[test]
fn each_time_a_revoked_device_comes_back_it_gets_an_admission_never_seen_before() {
    let mut w = world();
    let mut seen = vec![admission(&w.first)];
    for at in 0..3 {
        let a = w.a.id();
        w.h.host_revoke(&w.host, ANN, &a, vec![], at).unwrap();
        let back =
            w.h.admit_device(&w.host, ANN, w.a.public(), "Ann's MacBook", at);
        seen.push(admission(&back.unwrap()));
    }
    let distinct: BTreeSet<_> = seen.iter().collect();
    assert_eq!(distinct.len(), 4);
    assert!(seen.iter().all(|a| B64.decode(a).unwrap().len() == 16));
    // Added by another device, it gets one of its own too.
    let (_, added) = w.added_a();
    assert!(!seen.contains(&admission(&added)) && admission(&added).len() == 22);
}

fn admission(c: &Countersign) -> String {
    match &c.body.counted {
        Counted::Add { admission, .. } => admission.clone(),
        other => panic!("not an addition: {other:?}"),
    }
}

#[test]
fn what_a_device_signed_still_counts_when_the_host_admits_it_again_without_a_revocation() {
    let mut w = world();
    let c = DeviceKey::random();
    let s = w.add_stmt(&w.a, &c, 5);
    let again =
        w.h.admit_device(&w.host, ANN, w.a.public(), "Ann's MacBook", 6);
    assert_eq!(admission(&again.unwrap()), admission(&w.first));
    countersigned(w.take(s));
}

#[test]
fn admissions_outlast_a_restart_and_a_new_host_key() {
    let mut w = world();
    let (b, c, signed) = signed_by_a_revoked_mac(&mut w);
    w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", 30)
        .unwrap();
    let now = w.add_stmt(&b, &c, 31);
    let file = serde_json::to_vec(&w.h).unwrap();
    w.h = serde_json::from_slice(&file).unwrap();
    w.h.gate = numbers::Gate::ready();
    w.host = DeviceKey::random();
    w.h.rekey(&w.host);
    for s in signed {
        assert_eq!(w.take(s), Err(Refusal::WrongAdmission));
    }
    countersigned(w.take(now));
}

#[test]
fn a_member_device_signs_under_its_latest_admission_and_heeds_no_revocation_from_before() {
    let mut w = world();
    let (b, first) = w.added_a();
    let old = w.revoke_stmt(&b, &w.a, &[], &[]);
    w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 20).unwrap();
    let back = w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", 30);
    // b starts over from the hand-over that let it back in.
    let mut v = w.view();
    v.apply(&back.unwrap()).unwrap();
    // Its first addition, delivered again, doesn't bring that admission back.
    v.apply(&first).unwrap();
    assert!(!v.note_revocation(&old) && !v.note_chain_revocation(&old));
    assert!(v.accepts_from(&w.a.id()));

    let add = |k: &DeviceKey| Claim::Add {
        device: k.public(),
        name: "Ann's iPad".into(),
        added_at: 31,
    };
    let s = v.sign(&b, add(&DeviceKey::random())).unwrap();
    countersigned(w.take(s));
    assert_eq!(v.sign(&DeviceKey::random(), add(&b)), None);
    // While a revocation of b waits for the host, its own Mac signs nothing more either.
    let gone = w.revoke_stmt(&w.a, &b, &[], &[]);
    assert!(v.note_revocation(&gone));
    assert_eq!(v.sign(&b, add(&DeviceKey::random())), None);
}

#[test]
fn a_removal_the_host_still_decides_on_holds_on_the_members_macs_once_its_signer_is_back() {
    let mut w = world();
    let (b, _) = w.added_a();
    let c = DeviceKey::random();
    let add_c = countersigned(w.take(w.add_stmt(&w.a, &c, 11)));
    let waits = w.revoke_stmt(&b, &c, &[], &[]);
    needs_confirmation(w.take(waits.clone()));
    let mut gone = w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 20).unwrap();
    // Signed while b was out: the host never took it.
    let refused = w.revoke_stmt(&b, &w.a, &[], &[]);
    assert_eq!(w.take(refused.clone()), Err(Refusal::SignerRevoked));

    // Each time b comes back, under a new admission each time.
    for at in [30, 40] {
        let back =
            w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", at)
                .unwrap();
        // A Mac that starts over now, and one that heard of b's removal: that one trusts b no more.
        for heard in [false, true] {
            let mut v = w.view();
            v.apply(&add_c).unwrap();
            if heard {
                v.apply(&gone).unwrap();
            }
            v.apply(&back).unwrap();
            assert_eq!(v.accepts_from(&b.id()), !heard);
            assert!(!v.note_revocation(&refused) && !v.note_chain_revocation(&refused));
            let mut forged = waits.clone();
            forged.sig = refused.sig.clone();
            assert!(!v.note_revocation(&forged) && !v.note_chain_revocation(&forged));
            assert!(v.note_revocation(&waits));
            assert!(v.refuses(&c.id()));
        }
        gone =
            w.h.host_revoke(&w.host, ANN, &b.id(), vec![], at + 1)
                .unwrap();
    }

    // Once the host has declined it, b's next return names it no more.
    w.h.decline(&w.host, &waits).unwrap();
    let back =
        w.h.admit_device(&w.host, ANN, b.public(), "Ann's iMac", 50)
            .unwrap();
    let mut v = w.view();
    v.apply(&add_c).unwrap();
    v.apply(&back).unwrap();
    assert!(!v.note_revocation(&waits));
    assert!(v.accepts_from(&c.id()));
}

#[test]
fn a_device_that_filed_many_removals_comes_back_in_a_row_the_relay_takes() {
    let mut w = world();
    let (b, _) = w.added_a();
    for at in 0..60 {
        let claim = Claim::Revoke {
            target: w.a.id(),
            keep: vec![],
            listed: vec![],
            at,
        };
        needs_confirmation(w.take(w.signed(&b, claim)));
    }
    w.h.host_revoke(&w.host, ANN, &b.id(), vec![], 70).unwrap();
    let name = "Ann's iMac";
    let back = w.h.admit_device(&w.host, ANN, b.public(), name, 80);
    let body = back.unwrap().body;
    // CHAIN_SIZES.statement in relay/src/roomKeys.ts.
    assert!(B64.encode(serde_json::to_vec(&body).unwrap()).len() <= 4096);
    let Counted::Add { waiting, .. } = &body.counted else {
        panic!("an admission is an addition");
    };
    assert_eq!(waiting.len(), WAITING_MAX);
}
