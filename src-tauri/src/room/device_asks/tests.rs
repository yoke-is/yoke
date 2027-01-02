use super::*;
use crate::device::ask::{Asking, Seat};
use crate::device::DeviceKey;
use crate::room::key_change::tests::{
    a_minute_later, hello, keys, member, out, Kc, Relay, ANN, BO,
};
use crate::room::tests::{host_room, FakeSous};
use std::cell::Cell;

/// A room whose key change is on, with Ann and Bo let in, that lists waiting devices.
struct World {
    dir: tempfile::TempDir,
    relay: Relay,
    dev: Kc,
    kc: Kc,
    h: HostRoom,
    seq: Cell<u64>,
}

fn world() -> World {
    let dir = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let (dev, kc) = (Kc::default(), Kc::default());
    let mut h = host_room(dir.path());
    h.room.members = vec![member(ANN, "Ann"), member(BO, "Bo")];
    *relay.members.borrow_mut() = h.room.members.clone();
    h.use_device_keys(keys(&dev, &kc), 1);
    h.on_frame(hello(), &FakeSous::default(), &relay);
    assert!(h.room.migrated);
    h.device_asks.on = true;
    World {
        dir,
        relay,
        dev,
        kc,
        h,
        seq: Cell::new(100),
    }
}

impl World {
    fn frame(&mut self, from: &str, body: &str) -> Vec<Frame> {
        self.seq.set(self.seq.get() + 1);
        let f = Frame {
            v: 1,
            seq: Some(self.seq.get()),
            from: Some(from.into()),
            kind: KIND.into(),
            body: Some(body.into()),
            ..Frame::default()
        };
        self.h.on_frame(f, &FakeSous::default(), &self.relay)
    }

    /// `member`'s device asks and gets as far as its code.
    fn ask(&mut self, member: &str, me: &DeviceKey, name: &str) -> Asking {
        let (mut asking, first) = Asking::start("r1", member, me, name);
        let answers = self.frame(member, &first);
        assert_eq!(answers.len(), 1);
        assert_eq!(answers[0].to.as_deref(), Some(member));
        let reveal = asking.take(read(&answers[0])).unwrap().unwrap();
        assert!(self.frame(member, &reveal).is_empty());
        asking
    }

    fn admit(&mut self, id: &str) -> Result<Vec<Frame>, String> {
        let (done, frames) = self.h.admit_device(id, &self.relay, 5_000);
        done.map(|()| frames)
    }
}

fn read(f: &Frame) -> FromHost {
    assert_eq!(f.kind, KIND);
    serde_json::from_str(f.body.as_deref().unwrap()).unwrap()
}

/// A six-digit code that isn't `code`.
fn wrong(code: &str) -> String {
    format!("{:06}", (code.parse::<u32>().unwrap() + 1) % 1_000_000)
}

fn seat(asking: &mut Asking, me: &DeviceKey, frames: &[Frame]) -> Option<Seat> {
    for f in frames {
        asking.take(read(f)).unwrap();
    }
    asking.confirm();
    asking.seat(me)
}

#[test]
fn the_app_refuses_every_device_ask_and_lists_none_until_who_may_ask_is_checked() {
    let mut w = world();
    w.h.device_asks = DeviceAsks::default();
    let (_, first) = Asking::start("r1", ANN, &DeviceKey::random(), "MacBook");
    assert!(w.frame(ANN, &first).is_empty());
    assert!(w.h.device_asks().is_empty() && w.h.device_asks.waiting.is_empty());
}

#[test]
fn admit_opens_only_with_the_rows_own_code_and_hands_over_the_current_key_alone() {
    let mut w = world();
    // The room is past its first epoch, so there is an older key to leave out.
    w.h.revoke(BO, &w.relay).unwrap();
    assert_eq!(w.h.key.epoch(), 2);
    w.relay.rows.borrow_mut().clear();
    let me = DeviceKey::random();
    let mut asking = w.ask(ANN, &me, "Ann’s MacBook");
    let code = asking.code().unwrap().to_string();
    let rows = w.h.device_asks();
    assert_eq!(rows.len(), 1);
    assert_eq!(
        (
            rows[0].member.as_str(),
            rows[0].device.as_str(),
            rows[0].matched
        ),
        (ANN, "Ann’s MacBook", false)
    );
    // The window can't show the code, so the host can't copy it into its own field.
    assert!(!serde_json::to_string(&rows).unwrap().contains(&code));
    let id = rows[0].id.clone();

    assert_eq!(w.admit(&id).unwrap_err(), TYPE_FIRST);
    let bad = wrong(&code);
    assert_eq!(w.h.type_device_code(&id, &bad, 1).unwrap_err(), MISMATCH);
    assert!(!w.h.device_asks()[0].matched);
    assert_eq!(w.admit(&id).unwrap_err(), TYPE_FIRST);
    assert!(w
        .h
        .room
        .chains
        .as_ref()
        .unwrap()
        .trusted_devices()
        .is_empty());
    assert!(
        w.relay.rows.borrow().is_empty(),
        "a wrong code wraps nothing"
    );

    let spaced = format!("{} {}", &code[..3], &code[3..]);
    w.h.type_device_code(&id, &spaced, 2).unwrap();
    assert!(w.h.device_asks()[0].matched);
    let frames = w.admit(&id).unwrap();
    assert!(w.h.device_asks().is_empty());
    let seat = seat(&mut asking, &me, &frames).expect("the key");
    assert_eq!(seat.keys.sealing().unwrap().encode(), w.h.key.encode());
    let stored: Vec<_> = (w.relay.rows.borrow().iter())
        .map(|(r, _)| (r.body.member.clone(), r.body.device.clone(), r.body.epoch))
        .collect();
    assert_eq!(stored, vec![(ANN.to_string(), me.id(), 2)]);
    let chain: Vec<_> = (w.relay.chain.borrow().iter())
        .filter_map(|c| c.body.added())
        .collect();
    assert_eq!(chain, vec![(ANN.to_string(), me.id())], "with that Admit");
    // Saved: the next key change wraps to this device too.
    let back = HostRoom::load(w.dir.path(), "P").unwrap().unwrap();
    assert_eq!(
        back.room.chains.unwrap().trusted_devices(),
        vec![(ANN.to_string(), me.public())]
    );
}

#[test]
fn a_code_is_six_digits_and_anything_else_counts_as_no_mismatch() {
    let mut w = world();
    let asking = w.ask(ANN, &DeviceKey::random(), "Mac");
    let id = w.h.device_asks()[0].id.clone();
    for typed in ["", "12345", "1234567", "12345a", "١٢٣٤٥٦"] {
        assert_eq!(
            w.h.type_device_code(&id, typed, 1).unwrap_err(),
            "The code is six digits."
        );
    }
    let code = asking.code().unwrap().to_string();
    for t in 1..=2 {
        w.h.type_device_code(&id, &wrong(&code), t).unwrap_err();
    }
    w.h.type_device_code(&id, &code, 3).unwrap();
}

#[test]
fn three_wrong_codes_close_a_members_asks_for_an_hour_and_a_restart_keeps_that() {
    let mut w = world();
    let asking = w.ask(ANN, &DeviceKey::random(), "Mac");
    let code = asking.code().unwrap().to_string();
    let id = w.h.device_asks()[0].id.clone();
    let now = crate::chat::now_ms();
    for _ in 0..3 {
        let e = w.h.type_device_code(&id, &wrong(&code), now).unwrap_err();
        assert_eq!(e, MISMATCH);
    }
    assert_eq!(w.h.type_device_code(&id, &code, now).unwrap_err(), LOCKED);
    // A wrong code while closed isn't counted, so it can't keep them closed longer.
    let later = now + 30 * 60 * 1000;
    for _ in 0..3 {
        let e = w.h.type_device_code(&id, &wrong(&code), later).unwrap_err();
        assert_eq!(e, LOCKED);
    }
    let hour = now + crate::device::code::WINDOW_MS;
    assert_eq!(w.h.type_device_code(&id, &code, hour), Ok(()));
    // Under a new device key as well, and after Yoke starts again.
    w.h = HostRoom::load(w.dir.path(), "P").unwrap().unwrap();
    w.h.use_device_keys(keys(&w.dev, &w.kc), 2);
    w.h.device_asks.on = true;
    let (_, first) = Asking::start("r1", ANN, &DeviceKey::random(), "Mac");
    assert!(w.frame(ANN, &first).is_empty());
    // Bo's aren't closed.
    w.ask(BO, &DeviceKey::random(), "Bo’s Mac");
}

#[test]
fn someone_removed_or_not_let_in_gets_no_answer_and_a_removal_drops_a_waiting_ask() {
    let mut w = world();
    let mut asking = w.ask(ANN, &DeviceKey::random(), "Mac");
    let id = w.h.device_asks()[0].id.clone();
    let code = asking.code().unwrap().to_string();
    w.h.type_device_code(&id, &code, 1).unwrap();
    w.h.revoke(ANN, &w.relay).unwrap();
    assert!(w.h.device_asks().is_empty());
    assert_eq!(w.admit(&id).unwrap_err(), GONE);
    asking.confirm();
    let (_, first) = Asking::start("r1", ANN, &DeviceKey::random(), "Mac");
    assert!(w.frame(ANN, &first).is_empty(), "removed");
    w.h.room.members[0].admitted = false;
    let (_, first) = Asking::start("r1", BO, &DeviceKey::random(), "Mac");
    assert!(w.frame(BO, &first).is_empty(), "waiting for Admit");
    let (_, first) = Asking::start("r1", "user_no", &DeviceKey::random(), "Mac");
    assert!(w.frame("user_no", &first).is_empty(), "not a member");
}

#[test]
fn a_reveal_its_commitment_does_not_cover_lists_nothing() {
    let mut w = world();
    let me = DeviceKey::random();
    let (mut asking, first) = Asking::start("r1", ANN, &me, "Mac");
    let answers = w.frame(ANN, &first);
    let reveal = asking.take(read(&answers[0])).unwrap().unwrap();
    let relays = DeviceKey::random().public();
    let swapped = reveal.replace(&me.public().kx, &relays.kx);
    assert_ne!(swapped, reveal);
    // Another member's reveal of it isn't theirs to send.
    assert!(w.frame(BO, &reveal).is_empty());
    assert!(w.h.device_asks().is_empty());
    w.frame(ANN, &swapped);
    assert!(w.h.device_asks().is_empty());
    w.frame(ANN, &reveal);
    assert!(w.h.device_asks().is_empty(), "that ask is over");
}

#[test]
fn a_replayed_ask_is_not_answered_twice() {
    let mut w = world();
    let (_, first) = Asking::start("r1", ANN, &DeviceKey::random(), "Mac");
    assert_eq!(w.frame(ANN, &first).len(), 1);
    assert!(w.frame(ANN, &first).is_empty());
}

#[test]
fn a_keychain_that_cannot_be_written_holds_the_key_until_admit_is_pressed_again() {
    let mut w = world();
    let me = DeviceKey::random();
    let mut asking = w.ask(ANN, &me, "Mac");
    let id = w.h.device_asks()[0].id.clone();
    let code = asking.code().unwrap().to_string();
    w.h.type_device_code(&id, &code, 1).unwrap();
    w.kc.stuck(true);
    assert_eq!(w.admit(&id).unwrap_err(), KEYCHAIN_NOT_SAVED);
    assert!(w.relay.rows.borrow().is_empty(), "nothing was wrapped");
    assert_eq!(w.h.device_asks().len(), 1);
    assert!(w.admit(&id).is_err(), "still stuck");
    w.kc.stuck(false);
    let frames = w.admit(&id).unwrap();
    assert!(seat(&mut asking, &me, &frames).is_some());
    assert!(w.h.device_asks().is_empty());
}

#[test]
fn an_admitted_device_is_in_the_relays_chain_or_waits_to_be_sent() {
    let mut w = world();
    let me = DeviceKey::random();
    let asking = w.ask(ANN, &me, "Mac");
    let id = w.h.device_asks()[0].id.clone();
    let code = asking.code().unwrap().to_string();
    w.h.type_device_code(&id, &code, 1).unwrap();
    w.kc.stuck(true);
    w.admit(&id).unwrap_err();
    // Bo's Admit saves the room while Ann's device still waits.
    let bo = DeviceKey::random();
    let theirs_too = w.ask(BO, &bo, "Bo’s Mac");
    let bos = w.h.device_asks()[1].id.clone();
    let code = theirs_too.code().unwrap().to_string();
    w.h.type_device_code(&bos, &code, 1).unwrap();
    w.admit(&bos).unwrap_err();
    assert!(
        w.relay.chain.borrow().is_empty() && w.h.room.unsent_additions.is_empty(),
        "not while the Keychain hasn't its number"
    );
    w.kc.stuck(false);
    // A relay that can't take it doesn't hold up the key.
    w.relay.no_chain.set(true);
    assert_eq!(w.admit(&id).unwrap().len(), 2);
    let theirs = vec![(ANN.to_string(), me.id()), (BO.to_string(), bo.id())];
    let back = HostRoom::load(w.dir.path(), "P").unwrap().unwrap();
    assert_eq!(back.room.unsent_additions, theirs, "kept over a restart");
    w.relay.no_chain.set(false);
    w.h.on_frame(hello(), &FakeSous::default(), &w.relay);
    let sent: Vec<_> = (w.relay.chain.borrow().iter())
        .filter_map(|c| c.body.added())
        .collect();
    assert_eq!(sent, theirs);
    assert!(w.h.room.unsent_additions.is_empty());
}

#[test]
fn one_admit_sends_every_key_it_lets_through_and_its_own() {
    let mut w = world();
    let (ann, bo) = (DeviceKey::random(), DeviceKey::random());
    let mut asks = [w.ask(ANN, &ann, "Mac"), w.ask(BO, &bo, "Bo’s Mac")];
    let ids: Vec<String> = (w.h.device_asks().iter()).map(|r| r.id.clone()).collect();
    for (id, a) in ids.iter().zip(&asks) {
        let code = a.code().unwrap().to_string();
        w.h.type_device_code(id, &code, 1).unwrap();
    }
    w.kc.stuck(true);
    assert_eq!(w.admit(&ids[1]).unwrap_err(), KEYCHAIN_NOT_SAVED);
    // Ann's was let through by something else since: only Bo's still waits on the Keychain.
    if let Step::Shown { added, .. } = &mut w.h.device_asks.waiting[0].step {
        *added = true;
    }
    w.kc.stuck(false);
    let frames = w.admit(&ids[0]).unwrap();
    let to: Vec<_> = frames.iter().map(|f| f.to.as_deref().unwrap()).collect();
    assert_eq!(to, [BO, ANN]);
    assert!(seat(&mut asks[0], &ann, &frames).is_some());
    assert!(seat(&mut asks[1], &bo, &frames).is_some());
    assert!(w.h.device_asks().is_empty());
}

#[test]
fn a_new_host_key_is_pinned_through_another_ask() {
    let mut w = world();
    let me = DeviceKey::random();
    let mut asking = w.ask(ANN, &me, "Mac");
    let admit = |w: &mut World, asking: &mut Asking| {
        let id = w.h.device_asks()[0].id.clone();
        let code = asking.code().unwrap().to_string();
        w.h.type_device_code(&id, &code, 1).unwrap();
        let frames = w.admit(&id).unwrap();
        seat(asking, &me, &frames).unwrap()
    };
    let before = admit(&mut w, &mut asking);
    let chain = before.view.chain.clone();

    // The Mac's Keychain lost the device key; the room file is still there.
    w.dev = Kc::default();
    w.h = HostRoom::load(w.dir.path(), "P").unwrap().unwrap();
    w.h.use_device_keys(keys(&w.dev, &w.kc), 2);
    w.h.on_frame(hello(), &FakeSous::default(), &w.relay);
    w.h.device_asks.on = true;
    assert_eq!(w.h.key.epoch(), 2, "announced again under the new key");
    // What the new key signs is nothing to the device until it asks.
    let (_, a) = w.relay.epochs.borrow().last().cloned().unwrap();
    let mut keys_before = before.keys.clone();
    assert!(!keys_before.announced(&a));

    let mut again = w.ask(ANN, &me, "Mac");
    let after = admit(&mut w, &mut again);
    assert_ne!(after.view.host, before.view.host);
    assert_eq!(after.view.chain, chain, "she keeps her chain");
    assert_eq!(after.view.generation, 1);
    assert_eq!(after.keys.sealing().unwrap().encode(), w.h.key.encode());
}

#[test]
fn someone_who_may_have_been_taken_out_is_handed_no_key_by_an_admit() {
    // The host knows before the press, or learns it from the list the press reads.
    for known in [true, false] {
        let mut w = world();
        let me = DeviceKey::random();
        let asking = w.ask(ANN, &me, "MacBook");
        let code = asking.code().unwrap().to_string();
        let id = w.h.device_asks()[0].id.clone();
        w.h.type_device_code(&id, &code, 2_000).unwrap();
        let list = w.relay.members.borrow().clone();
        w.relay.members.borrow_mut().retain(|m| m.id != ANN);
        w.relay.rows.borrow_mut().clear();
        w.relay.chain.borrow_mut().clear();
        if known {
            w.h.merge_read(w.relay.list().unwrap(), w.h.changes());
        }
        let (done, frames) = w.h.admit_device(&id, &w.relay, 5_000);
        assert_eq!(done, Err(CHANGING.to_string()), "known {known}");
        assert!(frames.is_empty(), "known {known}");
        assert!(w.relay.rows.borrow().is_empty(), "known {known}");
        assert!(w.relay.chain.borrow().is_empty(), "known {known}");

        // Back on the list, they wait all the same, until the relay says they left by themselves.
        *w.relay.members.borrow_mut() = list;
        w.h.merge_read(w.relay.list().unwrap(), w.h.changes());
        assert_eq!(w.admit(&id), Err(CHANGING.to_string()), "known {known}");
        let left = out(200, ANN, Frame::default());
        w.h.on_frame(left, &FakeSous::default(), &w.relay);
        assert_eq!(w.admit(&id).unwrap().len(), 1, "known {known}");
        assert_eq!(w.relay.rows.borrow().len(), 1, "known {known}");
    }
}

#[test]
fn someone_taken_out_unheard_of_has_to_ask_again_once_back() {
    let mut w = world();
    let asking = w.ask(ANN, &DeviceKey::random(), "MacBook");
    let code = asking.code().unwrap().to_string();
    let id = w.h.device_asks()[0].id.clone();
    w.h.type_device_code(&id, &code, 2_000).unwrap();
    // No frame says how she went, and she is back before the host settles it.
    let list = w.relay.members.borrow().clone();
    w.relay.members.borrow_mut().retain(|m| m.id != ANN);
    w.h.merge_read(w.relay.list().unwrap(), w.h.changes());
    *w.relay.members.borrow_mut() = list;
    w.h.merge_read(w.relay.list().unwrap(), w.h.changes());
    a_minute_later(&mut w.h);
    w.h.retry_key_change(&w.relay).unwrap();
    assert_eq!(w.h.key.epoch(), 2);
    assert!(w.h.let_in(ANN));
    w.relay.rows.borrow_mut().clear();
    assert_eq!(w.admit(&id), Err(GONE.to_string()));
    assert!(w.relay.rows.borrow().is_empty());

    let asking = w.ask(ANN, &DeviceKey::random(), "MacBook");
    let code = asking.code().unwrap().to_string();
    let id = w.h.device_asks()[0].id.clone();
    w.h.type_device_code(&id, &code, 2_000).unwrap();
    assert_eq!(w.admit(&id).unwrap().len(), 1);
}

#[test]
fn an_admit_that_went_through_says_so_while_another_members_waits() {
    let mut w = world();
    w.kc.stuck(true);
    let mut ids = Vec::new();
    for who in [ANN, BO] {
        let asking = w.ask(who, &DeviceKey::random(), "Mac");
        let id = w.h.device_asks().last().unwrap().id.clone();
        let code = asking.code().unwrap().to_string();
        w.h.type_device_code(&id, &code, 1).unwrap();
        w.admit(&id).unwrap_err();
        ids.push(id);
    }
    w.kc.stuck(false);
    w.relay.members.borrow_mut().retain(|m| m.id != ANN);
    w.h.merge_read(w.relay.list().unwrap(), w.h.changes());
    let frames = w.admit(&ids[1]).unwrap();
    assert!(!frames.is_empty() && frames.iter().all(|f| f.to.as_deref() == Some(BO)));
    assert_eq!(w.admit(&ids[0]), Err(CHANGING.to_string()));
}
