use super::*;
use crate::guest::tests::{joined_room, ROOM};
use crate::room::key_change_tests::{hello, keys, member, Kc, Relay};
use crate::room::tests::{host_room, FakeSous};
use crate::room::HostRoom;
use crate::seal::Sender;
use std::collections::HashSet;
use std::path::Path;

const SAM: &str = "m1";
const HOST_ID: &str = "user_host";

thread_local! {
    static KEY: std::cell::RefCell<Option<Kc>> = const { std::cell::RefCell::new(None) };
}

/// This test's stand-in for the Keychain item, the same one each time.
fn key_in_test() -> Result<DeviceKey, String> {
    KEY.with(|k| DeviceKey::load_or_make(k.borrow_mut().get_or_insert_with(Kc::default)))
}

/// A host whose room changes keys, and Sam's Mac, which joined it before and holds epoch 0.
struct Pair {
    _dir: tempfile::TempDir,
    relay: Relay,
    h: HostRoom,
    g: GuestRoom,
    seq: u64,
    /// What the relay sent Sam's Mac, for it to send again.
    kept: Vec<Frame>,
}

fn ready(mut g: GuestRoom) -> GuestRoom {
    g.load_device_key = key_in_test;
    g.device.on = true;
    g
}

fn pair() -> Pair {
    let dir = tempfile::tempdir().unwrap();
    let relay = Relay::default();
    let mut h = host_room(&dir.path().join("host"));
    h.room.room = ROOM.into();
    h.room.members = vec![member(SAM, "Sam"), member("m2", "Bo")];
    *relay.members.borrow_mut() = h.room.members.clone();
    h.use_device_keys(keys(&Kc::default(), &Kc::default()), 1);
    h.on_frame(hello(), &FakeSous::default(), &relay);
    h.list_device_asks();
    let mut g = ready(joined_room(dir.path()));
    g.j.member = SAM.into();
    g.hello(true, Some(HOST_ID), None);
    Pair {
        _dir: dir,
        relay,
        h,
        g,
        seq: 50,
        kept: Vec::new(),
    }
}

impl Pair {
    fn stamped(&mut self, mut f: Frame, from: &str) -> Frame {
        self.seq += 1;
        f.seq = Some(self.seq);
        f.from = Some(from.into());
        f
    }

    /// A frame from the host's app reaches Sam's Mac.
    fn reach_guest(&mut self, f: Frame) {
        self.reach_from(f, HOST_ID);
    }

    fn reach_from(&mut self, f: Frame, from: &str) {
        let f = self.stamped(f, from);
        self.kept.push(f.clone());
        self.g.on_frame(f, Instant::now());
    }

    /// Sam's Mac connects again: the relay sends every frame after the one it names.
    fn reconnect(&mut self) -> u64 {
        self.g.take_rejoin();
        let from = since(&mut self.g);
        self.g.hello(true, Some(HOST_ID), None);
        for f in self.kept.clone() {
            if f.seq > Some(from) {
                self.g.on_frame(f, Instant::now());
            }
        }
        from
    }

    /// A direct message to Sam, sealed under `key`.
    fn dm(&self, key: &RoomKey, id: &str, from: &str) -> Frame {
        let m = crate::dm::Message {
            id: id.into(),
            from: from.into(),
            to: SAM.into(),
            text: id.into(),
            at: 1,
            got: None,
        };
        let sender = if from == HOST_ID {
            Sender::Host
        } else {
            Sender::Guest
        };
        crate::dm::seal(key, sender, ROOM, &crate::dm::Sealed::Message(m))
    }

    /// The direct messages Sam's Mac has from `other`.
    fn dms(&self, other: &str) -> Vec<String> {
        let shown = self.g.dms().conversation(SAM, other).unwrap();
        let mut ids: Vec<String> = shown.into_iter().map(|s| s.message.id).collect();
        ids.sort();
        ids
    }

    /// The host seals `body` under its newest key.
    fn beads(&mut self, id: &str) -> Frame {
        Frame {
            v: 1,
            kind: "beads".into(),
            body: Some(
                self.h
                    .sealing_with()
                    .seal(Sender::Host, "beads", ROOM, id, br#"{"n":1}"#),
            ),
            ..Frame::default()
        }
    }

    /// What Sam's Mac sends goes to the host's app; its answers come back.
    fn exchange(&mut self) {
        loop {
            let out = self.g.outgoing(&HashSet::new());
            if out.is_empty() {
                return;
            }
            for (_, f) in out {
                let f = self.stamped(f, SAM);
                for back in self.h.on_frame(f, &FakeSous::default(), &self.relay) {
                    assert_eq!(back.to.as_deref(), Some(SAM));
                    self.reach_guest(back);
                }
            }
        }
    }

    /// The host types the code Sam reads out, and presses Admit.
    fn admit(&mut self) {
        let code = self.g.device_view().unwrap().code.unwrap();
        let id = self.h.device_asks()[0].id.clone();
        self.h.type_device_code(&id, &code, 1).unwrap();
        let (done, frames) = self.h.admit_device(&id, &self.relay, 2);
        done.unwrap();
        for f in frames {
            self.reach_guest(f);
        }
    }

    /// Asked, confirmed on both sides, and let in.
    fn enrolled() -> Pair {
        let mut p = pair();
        let f = p.beads("b1");
        p.reach_guest(f);
        p.g.ask_for_device("Sam’s MacBook").unwrap();
        p.exchange();
        p.admit();
        p.g.host_sees_code().unwrap();
        assert!(p.g.take_rejoin());
        p
    }

    fn kept(&self) -> KeptKeys {
        let host = self.relay.rows.borrow();
        KeptKeys {
            epochs: (self.relay.epochs.borrow().iter())
                .map(|(_, a)| a.clone())
                .collect(),
            rows: host.iter().map(|(r, by)| r.wire(by)).collect(),
        }
    }
}

fn step(g: &GuestRoom) -> Option<DeviceStep> {
    g.device_view().map(|v| v.step)
}

fn reopened(dir: &Path) -> GuestRoom {
    ready(
        GuestRoom::load(dir, &dir.join(crate::guest::FILE))
            .unwrap()
            .unwrap(),
    )
}

#[test]
fn the_app_offers_no_device_ask_until_the_host_takes_them() {
    let mut p = pair();
    let f = p.beads("b1");
    p.reach_guest(f);
    p.g.device = DeviceAsk::default();
    assert_eq!(p.g.device_view(), None);
    assert!(p.g.ask_for_device("Mac").is_err());
    assert!(p.g.device.out.is_empty());
}

#[test]
fn a_mac_left_out_by_a_key_change_is_let_back_in_by_the_code_and_reads_on() {
    let mut p = pair();
    assert_eq!(step(&p.g), None, "nothing to confirm yet");
    let missed = p.beads("b1");
    p.reach_guest(missed.clone());
    assert_eq!(step(&p.g), Some(DeviceStep::Needed));

    p.g.ask_for_device("Sam’s MacBook").unwrap();
    assert_eq!(step(&p.g), Some(DeviceStep::Asked));
    p.exchange();
    assert_eq!(step(&p.g), Some(DeviceStep::Code));
    assert_eq!(p.h.device_asks()[0].device, "Sam’s MacBook");
    p.admit();
    // The hand-over is here, but Sam hasn't said the host sees the code.
    assert_eq!(step(&p.g), Some(DeviceStep::Code));
    assert!(p.g.j.device.is_none() && p.g.key.epoch() == 0);
    assert!(!p.g.take_rejoin());

    p.g.host_sees_code().unwrap();
    assert_eq!(step(&p.g), None);
    assert_eq!(p.g.key.encode(), p.h.sealing_with().encode());
    assert!(p.g.take_rejoin(), "the relay sends what waited again");
    assert!(p.g.queue("hello", None).is_ok());
    p.g.hello(true, Some(HOST_ID), None);
    p.reach_guest(missed);
    assert_eq!(p.g.j.beads, Some(serde_json::json!({"n": 1})));

    // Kept: after a quit it opens with the same key, and no ask.
    let back = reopened(&p.g.dir);
    assert_eq!(back.key.epoch(), 1);
    assert_eq!(back.key.encode(), p.h.sealing_with().encode());
    assert_eq!(step(&back), None);
}

/// Where the next connection asks the relay to start from.
fn since(g: &mut GuestRoom) -> u64 {
    let auth: serde_json::Value = serde_json::from_str(&g.auth("t")).unwrap();
    auth["since"].as_u64().unwrap()
}

#[test]
fn what_came_after_the_key_change_is_read_again_though_other_frames_came_since() {
    let mut p = pair();
    let missed = p.beads("b1");
    let from = p.seq;
    p.reach_guest(missed);
    // A message to this person alone under the new key, and one in a private channel.
    let dm = crate::dm::Sealed::Channels {
        from: HOST_ID.into(),
        to: SAM.into(),
        keys: Default::default(),
        shared: None,
    };
    let dm = crate::dm::seal(&p.h.sealing_with(), Sender::Host, ROOM, &dm);
    p.reach_guest(dm);
    let channel = Frame {
        v: 1,
        kind: crate::room::CHANNEL.into(),
        body: Some(RoomKey::random().seal(Sender::Host, crate::room::CHANNEL, ROOM, "e9", b"{}")),
        ..Frame::default()
    };
    p.reach_guest(channel);
    assert_eq!(p.g.j.last_seq, p.seq, "that one is kept, sealed");
    // Kept over a quit.
    p.g = reopened(&p.g.dir);
    p.g.hello(true, Some(HOST_ID), None);
    let again = p.beads("b2");
    p.reach_guest(again);
    p.g.ask_for_device("Mac").unwrap();
    p.exchange();
    p.admit();
    p.g.host_sees_code().unwrap();
    // Read on the old connection before it ends.
    let late = p.beads("b3");
    p.reach_guest(late);
    assert_eq!(p.g.j.last_seq, p.seq);
    p.g.j.beads = None;
    assert_eq!(p.reconnect(), from);
    assert_eq!(p.g.j.beads, Some(serde_json::json!({"n": 1})));
    assert_eq!(p.g.j.sealed.len(), 1, "kept once");
    assert_eq!(since(&mut p.g), p.seq, "read, so it goes on from there");
}

#[test]
fn a_direct_message_read_before_is_not_brought_back_by_going_back_for_others() {
    let mut p = pair();
    let old = p.g.key.clone();
    let new = p.h.sealing_with();
    let f = p.beads("b1");
    p.reach_guest(f);
    let f = p.dm(&new, "dm-new", HOST_ID);
    p.reach_guest(f);
    // Bo's Mac still seals under the old key.
    let f = p.dm(&old, "dm-old", "m2");
    p.reach_from(f, "m2");
    assert_eq!(p.dms("m2"), ["dm-old"]);
    p.g.dms().forget("m2", 1).unwrap();
    // With no new key yet, over a quit, and again with one.
    p.g = reopened(&p.g.dir);
    p.reconnect();
    assert!(p.dms("m2").is_empty());
    assert!(p.dms(HOST_ID).is_empty());
    p.g.ask_for_device("Mac").unwrap();
    p.exchange();
    p.admit();
    p.g.host_sees_code().unwrap();
    // One under the new key gets in before the old connection ends.
    let f = p.dm(&new, "dm-late", HOST_ID);
    p.reach_guest(f);
    p.reconnect();
    assert_eq!(p.dms(HOST_ID), ["dm-late", "dm-new"]);
    assert!(p.dms("m2").is_empty());

    // A frame no key of this Mac's opens yet makes it go back twice, over a delete in between.
    let ahead = RoomKey::random().at(5);
    let unread = Frame {
        v: 1,
        kind: "beads".into(),
        body: Some(ahead.seal(Sender::Host, "beads", ROOM, "b9", b"{}")),
        ..Frame::default()
    };
    p.reach_guest(unread);
    let f = p.dm(&new, "dm-next", HOST_ID);
    p.reach_guest(f);
    p.reconnect();
    p.g.dms().forget(HOST_ID, 2).unwrap();
    p.reconnect();
    assert!(p.dms(HOST_ID).is_empty());
    // Its place in another room says nothing about this one.
    let (relay, room) = (p.g.j.relay.clone(), "f".repeat(32));
    let to = crate::guest::Moving {
        relay,
        room,
        secret: "s".into(),
    };
    p.g.moved(&to, SAM.into()).unwrap();
    assert!(p.g.j.dms_taken.is_empty() && p.g.j.unread_from.is_none());
}

#[test]
fn a_direct_message_under_a_newer_key_is_read_again_when_it_came_first() {
    let mut p = pair();
    let receipt = crate::dm::Sealed::Receipt {
        of: "dm-1".into(),
        from: HOST_ID.into(),
        to: SAM.into(),
    };
    let from = p.seq;
    // Up to date until the key changed.
    p.g.j.last_seq = from;
    let dm = crate::dm::seal(&p.h.sealing_with(), Sender::Host, ROOM, &receipt);
    p.reach_guest(dm);
    let f = p.beads("b1");
    p.reach_guest(f);
    assert_eq!(since(&mut p.g), from);
}

#[test]
fn a_key_change_after_that_is_read_from_the_relay_with_no_new_code() {
    let mut p = Pair::enrolled();
    let old = p.h.sealing_with();
    p.h.revoke("m2", &p.relay).unwrap();
    assert_eq!(p.h.sealing_with().epoch(), 2);
    let f = p.beads("b2");
    p.reach_guest(f.clone());
    assert_eq!(p.g.j.beads, None, "not readable yet");
    let now = Instant::now();
    let (_, room, device) = p.g.keys_due(now).expect("the keys are wanted");
    assert_eq!((room.as_str(), device), (ROOM, key_in_test().unwrap().id()));
    assert!(p.g.keys_due(now).is_none(), "not asked twice at once");
    let kept = p.kept();
    p.g.take_keys(kept);
    assert_eq!(p.g.key.encode(), p.h.sealing_with().encode());
    assert!(p.g.take_rejoin());
    p.reach_guest(f);
    assert_eq!(p.g.j.beads, Some(serde_json::json!({"n": 1})));

    // A frame sealed under the old key after the change is passed, not shown as a broken key.
    let late = Frame {
        v: 1,
        kind: "beads".into(),
        body: Some(old.seal(Sender::Host, "beads", ROOM, "b3", br#"{"n":9}"#)),
        ..Frame::default()
    };
    p.reach_guest(late);
    assert_eq!(p.g.j.beads, Some(serde_json::json!({"n": 1})));
    assert_eq!(p.g.problem, None);
    assert_eq!(p.g.j.last_seq, p.seq);
}

#[test]
fn only_the_pinned_host_keys_announcement_stops_this_mac_from_sending() {
    let mut p = Pair::enrolled();
    // A relay's own label for a newer epoch.
    let fake = RoomKey::random().at(9);
    let body = fake.seal(Sender::Host, "beads", ROOM, "b2", b"{}");
    p.reach_guest(Frame {
        v: 1,
        kind: "beads".into(),
        body: Some(body),
        ..Frame::default()
    });
    assert!(!p.g.behind());
    assert!(p.g.queue("still here", None).is_ok());
    // The host's signed announcement does stop it, until its row comes.
    p.h.revoke("m2", &p.relay).unwrap();
    let mut kept = p.kept();
    kept.rows.clear();
    p.g.take_keys(kept);
    assert!(p.g.behind());
    assert_eq!(p.g.problem.as_deref(), Some(WAITING));
    assert!(p.g.queue("no", None).is_err());
    assert_eq!(step(&p.g), Some(DeviceStep::Needed));
    let kept = p.kept();
    p.g.take_keys(kept);
    assert!(!p.g.behind() && p.g.problem.is_none());
}

#[test]
fn a_new_host_key_offers_to_ask_again_and_is_taken_no_other_way() {
    let mut p = Pair::enrolled();
    // The host's Keychain lost its device key: it announces the next epoch under another.
    p.h.use_device_keys(keys(&Kc::default(), &Kc::default()), 2);
    p.h.on_frame(hello(), &FakeSous::default(), &p.relay);
    assert_eq!(p.h.sealing_with().epoch(), 2);
    let pinned = p.g.j.device.as_ref().unwrap().view.host.clone();
    let kept = p.kept();
    p.g.take_keys(kept);
    assert_eq!(p.g.key.epoch(), 1, "nothing the new key signed is taken");
    assert!(!p.g.behind(), "and it stops nothing");
    assert_eq!(step(&p.g), Some(DeviceStep::Needed));

    p.g.ask_for_device("Sam’s MacBook").unwrap();
    p.exchange();
    p.admit();
    p.g.host_sees_code().unwrap();
    assert_ne!(p.g.j.device.as_ref().unwrap().view.host, pinned);
    assert_eq!(p.g.key.encode(), p.h.sealing_with().encode());
    assert_eq!(step(&p.g), None);
}

#[test]
fn a_device_answer_from_anyone_but_the_host_is_passed_over() {
    let mut p = pair();
    let f = p.beads("b1");
    p.reach_guest(f);
    p.g.ask_for_device("Mac").unwrap();
    let out = p.g.outgoing(&HashSet::new());
    let ask = p.stamped(out[0].1.clone(), SAM);
    let answer = p.h.on_frame(ask, &FakeSous::default(), &p.relay).remove(0);
    let f = p.stamped(answer.clone(), "m2");
    p.g.on_frame(f, Instant::now());
    assert_eq!(step(&p.g), Some(DeviceStep::Asked));
    p.reach_guest(answer);
    assert_eq!(step(&p.g), Some(DeviceStep::Code));
}

#[test]
fn what_was_sent_up_to_a_key_change_reaches_a_mac_that_was_asleep() {
    let mut p = Pair::enrolled();
    let old = p.h.sealing_with();
    let beads = |key: &RoomKey, id: &str, n: u32| Frame {
        v: 1,
        kind: "beads".into(),
        body: Some(key.seal(
            Sender::Host,
            "beads",
            ROOM,
            id,
            format!("{{\"n\":{n}}}").as_bytes(),
        )),
        ..Frame::default()
    };
    // Sam's Mac sleeps. The host's app receives nothing more before the change.
    let cutoff = p.h.room.last_seq;
    let missed = [
        (beads(&old, "b2", 2), HOST_ID),
        (p.dm(&old, "dm-host", HOST_ID), HOST_ID),
        (p.dm(&old, "dm-bo", "m2"), "m2"),
    ];
    for (f, from) in missed {
        let f = p.stamped(f, from);
        assert!(f.seq > Some(cutoff));
        p.kept.push(f);
    }
    p.h.revoke("m2", &p.relay).unwrap();
    let new = p.h.sealing_with();
    assert_eq!(new.epoch(), 2);
    let announced = p.relay.epochs.borrow().last().unwrap().1.clone();
    assert_eq!(announced.body.last_seq, cutoff);

    // It wakes, and has the new key before the relay sends what it missed.
    let from = since(&mut p.g);
    p.g.hello(true, Some(HOST_ID), None);
    let kept = p.kept();
    p.g.take_keys(kept);
    assert_eq!(p.g.key.epoch(), 2);
    for f in p.kept.clone() {
        if f.seq > Some(from) {
            p.g.on_frame(f, Instant::now());
        }
    }
    assert_eq!(p.g.j.beads, Some(serde_json::json!({"n": 2})));
    assert_eq!(p.dms(HOST_ID), ["dm-host"]);
    assert_eq!(p.dms("m2"), ["dm-bo"]);

    // The host's first frame under the new key ends the old one, for anyone's frames.
    let f = p.dm(&new, "dm-new", HOST_ID);
    p.reach_guest(f);
    p.g = reopened(&p.g.dir);
    p.g.hello(true, Some(HOST_ID), None);
    p.reach_guest(beads(&old, "b3", 9));
    let f = p.dm(&old, "dm-late", HOST_ID);
    p.reach_guest(f);
    let f = p.dm(&old, "dm-bo-late", "m2");
    p.reach_from(f, "m2");
    assert_eq!(p.g.j.beads, Some(serde_json::json!({"n": 2})));
    assert_eq!(p.dms(HOST_ID), ["dm-host", "dm-new"]);
    assert_eq!(p.dms("m2"), ["dm-bo"]);
}

#[test]
fn a_members_frame_under_the_new_key_doesnt_end_what_the_host_sent_under_the_old() {
    let mut p = Pair::enrolled();
    let old = p.h.sealing_with();
    p.h.revoke("m2", &p.relay).unwrap();
    let kept = p.kept();
    p.g.take_keys(kept);
    let f = p.dm(&p.h.sealing_with(), "dm-m3", "m3");
    p.reach_from(f, "m3");
    let f = p.dm(&old, "dm-host", HOST_ID);
    p.reach_guest(f);
    assert_eq!(p.dms("m3"), ["dm-m3"]);
    assert_eq!(p.dms(HOST_ID), ["dm-host"]);
}

/// Everything the host's app can have Sam's Mac do by direct message, one after the other, each
/// with whether it was done: ask, stop, heard, channels, move.
fn notices(p: &mut Pair, key: &RoomKey, mut reach: impl FnMut(&mut Pair, Frame)) -> [bool; 5] {
    use crate::dm::{Ask, Sealed};
    let (from, to) = (HOST_ID.to_string(), SAM.to_string());
    let mut send = |p: &mut Pair, s: &Sealed| {
        let f = crate::dm::seal(key, Sender::Host, ROOM, s);
        reach(p, f);
    };
    let ask = |id: &str| {
        Sealed::Ask(Ask {
            id: id.into(),
            from: HOST_ID.into(),
            to: SAM.into(),
            agent: "scout".into(),
            text: "go".into(),
            sender: "m2".into(),
            name: "Bo".into(),
        })
    };
    let (f, t) = (from.clone(), to.clone());
    p.g.j.access = crate::room::RoomRole::Owner;
    if p.g.j.offers.is_empty() {
        p.g.set_dm_relay(true);
        p.g.offer("scout", &[("scout".into(), "claude".into())])
            .unwrap();
        p.g.j.offers[0].state = crate::guest::OfferState::Approved;
    }
    p.g.j.moving = None;
    p.g.j.channel_keys.clear();

    // One it has already, in the state `edit` leaves it in.
    let held = |p: &mut Pair, edit: &dyn Fn(&mut serde_json::Value)| {
        p.g.j.asks.clear();
        let Sealed::Ask(a) = ask("held") else {
            unreachable!()
        };
        assert!(p.g.on_ask(a));
        let mut v = serde_json::to_value(&p.g.j.asks).unwrap();
        edit(&mut v[0]);
        p.g.j.asks = serde_json::from_value(v).unwrap();
    };

    p.g.j.asks.clear();
    send(p, &ask("new"));
    let asked = p.g.j.asks.len() == 1;

    held(p, &|_| ());
    let halt = Sealed::Halt {
        from: f.clone(),
        to: t.clone(),
        id: "held".into(),
    };
    send(p, &halt);
    let halted = serde_json::to_value(&p.g.j.asks).unwrap()[0]["halt"] == true;

    held(
        p,
        &|a| a["step"] = serde_json::json!({"step": "ended", "state": {"is": "declined"}}),
    );
    let heard = Sealed::Heard {
        from: f.clone(),
        to: t.clone(),
        id: "held".into(),
        ended: true,
    };
    send(p, &heard);
    let ended = p.g.j.asks.is_empty();
    p.g.j.asks_ended.clear();

    let channels = Sealed::Channels {
        from: f,
        to: t,
        keys: [("c1".to_string(), vec![RoomKey::random().encode()])].into(),
        shared: None,
    };
    send(p, &channels);
    let handed = !p.g.j.channel_keys.is_empty();

    let away = Sealed::Moved {
        from,
        to,
        relay: "https://elsewhere.example".into(),
        room: "f".repeat(32),
        secret: "s".into(),
    };
    send(p, &away);
    [asked, halted, ended, handed, p.g.j.moving.is_some()]
}

#[test]
fn what_the_host_has_a_mac_do_takes_the_newest_key_except_a_stop() {
    let mut p = Pair::enrolled();
    let old = p.h.sealing_with();
    // Until the key changes, this one is the newest.
    assert_eq!(notices(&mut p, &old, Pair::reach_guest), [true; 5]);

    // A Stop said before the change holds, in its place in the room's order.
    let stop_only = [false, true, false, false, false];
    // The cutoff leaves every place used here open to reading.
    p.h.room.last_seq = 1000;
    p.h.revoke("m2", &p.relay).unwrap();
    let new = p.h.sealing_with();
    let mut kept = p.kept();
    let rows = std::mem::take(&mut kept.rows);
    p.g.take_keys(kept);
    assert!(p.g.behind(), "the change is known, its key isn't yet");
    assert_eq!(notices(&mut p, &old, Pair::reach_guest), stop_only);
    p.g.take_keys(KeptKeys {
        epochs: Vec::new(),
        rows,
    });
    assert!(!p.g.behind());
    assert_eq!(notices(&mut p, &old, Pair::reach_guest), stop_only);
    // What was said before the change is still read, and what it passed over isn't sent again.
    let f = p.dm(&old, "dm-before", HOST_ID);
    p.reach_guest(f);
    assert_eq!(p.dms(HOST_ID), ["dm-before"]);
    assert_eq!(p.g.j.last_seq, p.seq);

    assert_eq!(notices(&mut p, &new, Pair::reach_guest), [true; 5]);
    // At a place it has passed, or none, with the new key's frames begun.
    let at = p.seq - 1;
    for seq in [Some(at), None] {
        let placed = |p: &mut Pair, mut f: Frame| {
            (f.seq, f.from) = (seq, Some(HOST_ID.into()));
            p.g.on_frame(f, Instant::now());
        };
        assert_eq!(notices(&mut p, &old, placed), [false; 5]);
    }
}

#[test]
fn words_under_an_earlier_key_are_kept_only_in_the_rooms_order() {
    let mut p = Pair::enrolled();
    let old = p.h.sealing_with();
    p.h.room.last_seq = 1000;
    p.h.revoke("m2", &p.relay).unwrap();
    let kept = p.kept();
    p.g.take_keys(kept);
    let new = p.h.sealing_with();
    let f = p.dm(&new, "dm-new", HOST_ID);
    p.reach_guest(f);
    for (from, seq) in [(HOST_ID, p.seq - 1), ("m2", p.seq - 1), (HOST_ID, p.seq)] {
        let mut f = p.dm(&old, "dm-late", from);
        (f.seq, f.from) = (Some(seq), Some(from.into()));
        p.g.on_frame(f, Instant::now());
    }
    assert_eq!(p.dms(HOST_ID), ["dm-new"]);
    assert!(p.dms("m2").is_empty());
}

#[test]
fn an_agent_list_under_an_earlier_key_takes_no_one_out() {
    use crate::guest::OfferState;
    let mut p = Pair::enrolled();
    p.g.set_dm_relay(true);
    p.g.j.access = crate::room::RoomRole::Owner;
    p.g.offer("scout", &[("scout".into(), "claude".into())])
        .unwrap();
    p.g.j.offers[0].state = OfferState::Approved;
    let old = p.h.sealing_with();
    p.h.room.last_seq = 1000;
    p.h.revoke("m2", &p.relay).unwrap();
    let kept = p.kept();
    p.g.take_keys(kept);
    let list = |key: &RoomKey| Frame {
        v: 1,
        kind: "agents".into(),
        body: Some(key.seal(
            Sender::Host,
            "agents",
            ROOM,
            "a1",
            br#"{"owner_agents":[]}"#,
        )),
        ..Frame::default()
    };
    p.reach_guest(list(&old));
    assert!(p.g.j.agents.is_some(), "shown");
    assert_eq!(p.g.j.offers[0].state, OfferState::Approved);
    p.reach_guest(list(&p.h.sealing_with()));
    assert_eq!(p.g.j.offers[0].state, OfferState::Removed);
}

#[test]
fn a_canvas_change_under_an_earlier_key_is_passed_over_and_the_canvas_synced_again() {
    let mut p = Pair::enrolled();
    let old = p.h.sealing_with();
    let change = |key: &RoomKey, id: &str| {
        let part = crate::canvas_room::Part {
            doc: "yoke-1/c1".into(),
            op: "update".into(),
            id: id.into(),
            part: 0,
            parts: 1,
            data: "AAA=".into(),
        };
        crate::canvas_room::seal(key, Sender::Host, ROOM, &part).unwrap()
    };
    let taken = |p: &mut Pair| -> Vec<String> {
        let parts = p.g.take_canvas().parts;
        parts.into_iter().map(|part| part.id).collect()
    };
    p.reach_guest(change(&old, "before"));
    assert_eq!(taken(&mut p), ["before"]);

    p.h.room.last_seq = 1000;
    p.h.revoke("m2", &p.relay).unwrap();
    let kept = p.kept();
    p.g.take_keys(kept);
    assert!(p.g.take_canvas().resync, "synced again under the new key");
    p.reach_guest(change(&old, "after"));
    assert!(taken(&mut p).is_empty());
    assert_eq!(p.g.j.last_seq, p.seq, "not sent again");
    p.reach_guest(change(&p.h.sealing_with(), "new"));
    assert_eq!(taken(&mut p), ["new"]);
}
