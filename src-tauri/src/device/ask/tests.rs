use super::*;
use crate::device::code::Answerer;
use crate::device::HostChains;
use crate::seal::RoomKey;

const ROOM: &str = "r1";
const JANE: &str = "user_jane";

struct Host {
    key: DeviceKey,
    chains: HostChains,
    room_key: RoomKey,
}

fn host() -> Host {
    Host {
        key: DeviceKey::random(),
        chains: HostChains::new(ROOM),
        room_key: RoomKey::random().at(3),
    }
}

impl Host {
    /// This host's answer to `commit`, and its side of the exchange.
    fn answer(&self, commit: &Commit) -> (Answerer, FromHost) {
        let count = Mismatches::default();
        let (side, answer) = Answerer::answer(
            &context(ROOM, JANE),
            JANE,
            commit,
            self.key.public(),
            &count,
            1,
        )
        .unwrap();
        let commit = commit.commit.clone();
        (side, FromHost::Answer { commit, answer })
    }

    /// A hand-over to `device` for the exchange that showed `code`.
    fn body(&mut self, code: &str, device: &DevicePublic) -> KeysBody {
        use crate::device::numbers::RoomNumbers;
        struct Kc;
        impl crate::device::Vault for Kc {
            fn get(&self) -> Result<Option<Vec<u8>>, String> {
                Ok(None)
            }
            fn set(&self, _: &[u8]) -> Result<(), String> {
                Ok(())
            }
        }
        let numbers = RoomNumbers::new(Kc);
        let added = self
            .chains
            .admit_device(&self.key, JANE, device.clone(), "MacBook", 1)
            .unwrap();
        let keys = [self.room_key.clone()];
        let rows = self
            .chains
            .rows_for_new(&self.key, &numbers, JANE, &device.id(), &keys)
            .unwrap();
        KeysBody {
            code: code.into(),
            room: ROOM.into(),
            member: JANE.into(),
            host: self.key.public(),
            device: device.clone(),
            added,
            announcement: self
                .chains
                .announce(&self.key, &numbers, &self.room_key, 7)
                .unwrap(),
            row: rows.rows[0].clone(),
        }
    }
}

fn commit_in(body: &str) -> Commit {
    match FromDevice::parse(body) {
        Some(FromDevice::Commit(c)) => c,
        other => panic!("not a commit: {other:?}"),
    }
}

/// An ask whose code is on both screens: the device's side, and the code the host computed.
fn shown(h: &Host, me: &DeviceKey) -> (Asking, String) {
    let (mut asking, first) = Asking::start(ROOM, JANE, me, "MacBook");
    let (side, answer) = h.answer(&commit_in(&first));
    let reveal = asking.take(answer).unwrap().unwrap();
    let Some(FromDevice::Reveal { reveal, name, .. }) = FromDevice::parse(&reveal) else {
        panic!("not a reveal");
    };
    assert_eq!(name, "MacBook");
    let theirs = side.revealed(&reveal).unwrap();
    (asking, theirs.code().to_string())
}

fn hand(h: &Host, asking: &Asking, body: KeysBody) -> FromHost {
    FromHost::Keys {
        commit: asking.commit.clone(),
        keys: Box::new(KeysFromHost::sign(&h.key, body)),
    }
}

#[test]
fn both_screens_show_one_code_and_the_device_takes_the_key_only_after_its_member_confirms() {
    let (mut h, me) = (host(), DeviceKey::random());
    let (mut asking, code) = shown(&h, &me);
    assert_eq!(asking.code(), Some(code.as_str()));
    let body = h.body(&code, &me.public());
    asking.take(hand(&h, &asking, body)).unwrap();
    assert!(asking.seat(&me).is_none(), "nothing before the press");
    asking.confirm();
    let seat = asking.seat(&me).expect("the host's own hand-over");
    assert_eq!(seat.keys.current(), Some(3));
    assert_eq!(
        seat.keys.sealing().unwrap().encode(),
        h.room_key.encode(),
        "the room's own key"
    );
    assert_eq!(seat.view.host, h.key.public().sign);
    assert_eq!(seat.view.chain, h.chains.chain_of(JANE).unwrap());
    assert!(seat.view.trusts(&me.id()));
}

#[test]
fn a_hand_over_the_relay_changed_or_made_is_refused_and_the_real_one_still_works() {
    let (mut h, me) = (host(), DeviceKey::random());
    let (mut asking, code) = shown(&h, &me);
    asking.confirm();
    let mut relay = host();
    let real = h.body(&code, &me.public());
    let forged = relay.body(&code, &me.public());

    // Signed by the relay's key, naming itself or the real host.
    let own = KeysFromHost::sign(&relay.key, forged.clone());
    let mut named = forged.clone();
    named.host = h.key.public();
    let named = KeysFromHost::sign(&relay.key, named);
    // The host's own hand-over with one part swapped for the relay's.
    let swap = |f: &dyn Fn(&mut KeysBody)| {
        let mut k = KeysFromHost::sign(&h.key, real.clone());
        f(&mut k.body);
        k
    };
    let compared = match &asking.stage {
        Some(Stage::Confirmed(c)) => c.clone(),
        _ => panic!("confirmed"),
    };
    let open = |k: &KeysFromHost| k.open(&me, &compared, ROOM, JANE).err();
    assert_eq!(open(&own), Some(NotTaken::NotCompared));
    assert_eq!(open(&named), Some(NotTaken::BadSignature));
    for k in [
        swap(&|b| b.row = forged.row.clone()),
        swap(&|b| b.added = forged.added.clone()),
        swap(&|b| b.announcement = forged.announcement.clone()),
    ] {
        assert_eq!(open(&k), Some(NotTaken::BadSignature));
    }
    assert_eq!(
        open(&swap(&|b| b.host = relay.key.public())),
        Some(NotTaken::NotCompared)
    );

    for k in [own, named] {
        let keys = Box::new(k);
        let commit = asking.commit.clone();
        asking.take(FromHost::Keys { commit, keys }).unwrap();
    }
    assert!(asking.seat(&me).is_none());
    asking.take(hand(&h, &asking, real)).unwrap();
    assert!(asking.seat(&me).is_some());
}

#[test]
fn a_code_compared_for_something_else_takes_no_hand_over() {
    let (mut h, me) = (host(), DeviceKey::random());
    let (mut asking, code) = shown(&h, &me);
    let body = h.body(&code, &me.public());
    let keys = KeysFromHost::sign(&h.key, body);
    asking.confirm();
    let Some(Stage::Confirmed(compared)) = asking.stage else {
        panic!("not confirmed");
    };
    assert!(keys.open(&me, &compared, ROOM, JANE).is_ok());
    for other in ["", "yoke-link-device", &context(ROOM, "user_other")] {
        let compared = Compared {
            context: other.into(),
            ..compared.clone()
        };
        let took = keys.open(&me, &compared, ROOM, JANE).map(|_| ());
        assert_eq!(took, Err(NotTaken::NotCompared), "{other:?}");
    }
}

#[test]
fn each_part_the_host_signed_is_checked_again_under_its_own_key() {
    // The outer signature is the host's here, so only the parts' own checks are left.
    let (mut h, me) = (host(), DeviceKey::random());
    let (mut asking, code) = shown(&h, &me);
    asking.confirm();
    let compared = match &asking.stage {
        Some(Stage::Confirmed(c)) => c.clone(),
        _ => panic!("confirmed"),
    };
    let mut other = host();
    let real = h.body(&code, &me.public());
    let theirs = other.body(&code, &me.public());
    let open = |f: &dyn Fn(&mut KeysBody)| {
        let mut b = real.clone();
        f(&mut b);
        KeysFromHost::sign(&h.key, b)
            .open(&me, &compared, ROOM, JANE)
            .err()
    };
    assert_eq!(open(&|_| {}), None);
    assert_eq!(
        open(&|b| b.added = theirs.added.clone()),
        Some(NotTaken::BadChain)
    );
    assert_eq!(
        open(&|b| b.announcement = theirs.announcement.clone()),
        Some(NotTaken::BadAnnouncement)
    );
    assert_eq!(
        open(&|b| b.row = theirs.row.clone()),
        Some(NotTaken::Row(RowRefusal::BadSignature))
    );
    assert_eq!(
        open(&|b| b.code = "000000x".into()),
        Some(NotTaken::NotCompared)
    );
    assert_eq!(
        open(&|b| b.member = "user_bo".into()),
        Some(NotTaken::NotCompared)
    );
    assert_eq!(open(&|b| b.room = "r2".into()), Some(NotTaken::NotCompared));
}

#[test]
fn a_relay_that_answers_as_the_host_gets_nothing_taken_unless_its_code_is_confirmed() {
    // The relay answers first; the real host's answer comes after and changes nothing.
    let (mut real, relay, me) = (host(), host(), DeviceKey::random());
    let (mut asking, first) = Asking::start(ROOM, JANE, &me, "MacBook");
    let commit = commit_in(&first);
    let (_, fake) = relay.answer(&commit);
    let (_, late) = real.answer(&commit);
    assert!(asking.take(fake).unwrap().is_some());
    let code = asking.code().unwrap().to_string();
    assert_eq!(asking.take(late).unwrap(), None);
    assert_eq!(asking.code(), Some(code.as_str()));
    // Without her press nothing is taken; with it, still nothing the real host signed for
    // keys she never compared.
    let body = real.body(&code, &me.public());
    asking.take(hand(&real, &asking, body)).unwrap();
    assert!(asking.seat(&me).is_none());
    asking.confirm();
    assert!(asking.seat(&me).is_none());
}

#[test]
fn a_frame_for_another_of_the_members_devices_changes_nothing() {
    let (mut h, me, other) = (host(), DeviceKey::random(), DeviceKey::random());
    let (mut asking, _) = Asking::start(ROOM, JANE, &me, "MacBook");
    let (theirs, code) = shown(&h, &other);
    let (_, answer) = h.answer(&Commit {
        commit: theirs.commit.clone(),
    });
    assert_eq!(asking.take(answer).unwrap(), None);
    assert_eq!(asking.code(), None);
    let body = h.body(&code, &other.public());
    let keys = hand(&h, &theirs, body);
    asking.take(keys).unwrap();
    assert!(asking.unread.is_empty());
}

#[test]
fn frames_read_back_as_written_and_a_long_name_is_cut_where_a_character_ends() {
    let me = DeviceKey::random();
    let (_, first) = Asking::start(ROOM, JANE, &me, "x");
    assert_eq!(first.len(), "devask.d1.commit.".len() + 43);
    let reveal = |name: &str| FromDevice::Reveal {
        commit: "c".repeat(43),
        reveal: Reveal {
            keys: me.public(),
            nonce: "n".repeat(43),
        },
        name: name.into(),
    };
    assert_eq!(
        FromDevice::parse(&reveal("Jane’s Mac").body()),
        Some(reveal("Jane’s Mac"))
    );
    let long = "é".repeat(40);
    let body = reveal(&format!("a{long}")).body();
    assert_eq!(
        FromDevice::parse(&body),
        Some(reveal(&format!("a{}", "é".repeat(31))))
    );
    // The relay's own limit for the name.
    assert!(body.rsplit('.').next().unwrap().len() <= 86);
    for bad in [
        "",
        "devask.d1.commit",
        "devask.d2.commit.x",
        "devask.d1.reveal.x",
    ] {
        assert_eq!(FromDevice::parse(bad), None, "{bad}");
    }
}
