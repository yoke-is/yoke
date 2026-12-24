use super::*;
use crate::device::DeviceKey;
use std::cell::RefCell;
use std::collections::BTreeSet;

const CTX: &str = "link\0user_ann";
const ANN: &str = "user_ann";
const T0: u64 = 1_000_000_000;
const MIN: u64 = 60 * 1000;

/// A Keychain stand-in: `broken_read` and `broken_write` fail as a locked Keychain would.
#[derive(Default)]
struct Stub {
    item: RefCell<Option<Vec<u8>>>,
    broken_read: RefCell<bool>,
    broken_write: RefCell<bool>,
}

impl Vault for &Stub {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        if *self.broken_read.borrow() {
            return Err("Keychain read failed (-25308)".into());
        }
        Ok(self.item.borrow().clone())
    }
    fn set(&self, bytes: &[u8]) -> Result<(), String> {
        if *self.broken_write.borrow() {
            return Err("Keychain write failed (-25308)".into());
        }
        *self.item.borrow_mut() = Some(bytes.to_vec());
        Ok(())
    }
}

/// One whole exchange, each side's messages passed on unchanged: the codes both screens show.
fn exchange(new: &DeviceKey, old: &DeviceKey, count: &dyn Count) -> (Shown, Shown) {
    let (n, commit) = Newcomer::start(CTX, new.public());
    let (a, answer) = Answerer::answer(CTX, ANN, &commit, old.public(), count, T0).unwrap();
    let (reveal, mine) = n.answered(&answer, ANN).unwrap();
    (mine, a.revealed(&reveal).unwrap())
}

#[test]
fn both_screens_show_one_six_digit_code_over_both_devices_keys() {
    let (new, old) = (DeviceKey::random(), DeviceKey::random());
    let (mine, theirs) = exchange(&new, &old, &Mismatches::default());
    assert_eq!(mine.code(), theirs.code());
    let mine = mine.confirmed(&Mismatches::default(), T0).unwrap();
    assert_eq!(mine.code.len(), 6);
    assert!(mine.code.bytes().all(|b| b.is_ascii_digit()));
    assert_eq!(mine.new, new.public());
    assert_eq!(mine.other, old.public());
    assert_eq!(theirs.compared.new, new.public());
    assert_eq!(theirs.compared.other, old.public());
    // A second exchange between the same two devices has fresh nonces, so another code.
    let codes: BTreeSet<String> = (0..8)
        .map(|_| {
            exchange(&new, &old, &Mismatches::default())
                .0
                .code()
                .to_string()
        })
        .collect();
    assert!(codes.len() > 1);
}

#[test]
fn a_relay_that_swaps_the_old_devices_key_gets_another_code() {
    let (new, old, relay) = (
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let (n, commit) = Newcomer::start(CTX, new.public());
    let (a, mut answer) =
        Answerer::answer(CTX, ANN, &commit, old.public(), &Mismatches::default(), T0).unwrap();
    answer.keys = relay.public();
    let (reveal, mine) = n.answered(&answer, ANN).unwrap();
    let theirs = a.revealed(&reveal).unwrap();
    assert_ne!(mine.code(), theirs.code());
}

#[test]
fn a_relay_in_the_middle_with_keys_and_nonces_of_its_own_gets_other_codes() {
    let (new, old) = (DeviceKey::random(), DeviceKey::random());
    let (relay_new, relay_old) = (DeviceKey::random(), DeviceKey::random());
    // The relay runs one exchange with each side, as the other.
    let (n, commit) = Newcomer::start(CTX, new.public());
    let (fake_a, fake_answer) = Answerer::answer(
        CTX,
        ANN,
        &commit,
        relay_old.public(),
        &Mismatches::default(),
        T0,
    )
    .unwrap();
    let (fake_n, fake_commit) = Newcomer::start(CTX, relay_new.public());
    let (a, answer) = Answerer::answer(
        CTX,
        ANN,
        &fake_commit,
        old.public(),
        &Mismatches::default(),
        T0,
    )
    .unwrap();
    let (reveal, mine) = n.answered(&fake_answer, ANN).unwrap();
    let (fake_reveal, _) = fake_n.answered(&answer, ANN).unwrap();
    let theirs = a.revealed(&fake_reveal).unwrap();
    assert!(fake_a.revealed(&reveal).is_ok());
    assert_ne!(mine.code(), theirs.code());
    // What the old device would sign in is the relay's key, never the new device's: the code
    // that would have to match covers it.
    assert_eq!(theirs.compared.new, relay_new.public());
}

#[test]
fn a_reveal_that_isnt_what_was_committed_is_refused() {
    let (new, old, relay) = (
        DeviceKey::random(),
        DeviceKey::random(),
        DeviceKey::random(),
    );
    let count = Mismatches::default();
    let (n, commit) = Newcomer::start(CTX, new.public());
    let answer_for = || Answerer::answer(CTX, ANN, &commit, old.public(), &count, T0).unwrap();
    let (a, answer) = answer_for();
    let (reveal, _) = n.answered(&answer, ANN).unwrap();

    // Other keys, revealed after the nonce was seen.
    let keys = Reveal {
        keys: relay.public(),
        ..reveal.clone()
    };
    assert_eq!(a.revealed(&keys).err(), Some(Refused::NotCommitted));
    // Another nonce.
    let (a, _) = answer_for();
    let nonce = Reveal {
        nonce: B64.encode([7u8; 32]),
        ..reveal.clone()
    };
    assert_eq!(a.revealed(&nonce).err(), Some(Refused::NotCommitted));
    // The same keys and nonce, committed for another exchange's context.
    let (a, _) = Answerer::answer(
        "link\0user_bob",
        "user_bob",
        &commit,
        old.public(),
        &count,
        T0,
    )
    .unwrap();
    assert_eq!(a.revealed(&reveal).err(), Some(Refused::NotCommitted));
    // Unchanged, it opens.
    let (a, _) = answer_for();
    assert!(a.revealed(&reveal).is_ok());
}

#[test]
fn keys_or_nonces_that_dont_decode_are_refused() {
    let (new, old) = (DeviceKey::random(), DeviceKey::random());
    let count = Mismatches::default();
    let bad = Commit {
        commit: "not-a-hash".into(),
    };
    assert_eq!(
        Answerer::answer(CTX, ANN, &bad, old.public(), &count, T0).err(),
        Some(Refused::Malformed)
    );
    let (n, commit) = Newcomer::start(CTX, new.public());
    let (_, answer) = Answerer::answer(CTX, ANN, &commit, old.public(), &count, T0).unwrap();
    let short = Answer {
        nonce: B64.encode([1u8; 16]),
        ..answer.clone()
    };
    assert_eq!(n.answered(&short, ANN).err(), Some(Refused::Malformed));
    let (n, _) = Newcomer::start(CTX, new.public());
    let keys = Answer {
        keys: DevicePublic {
            sign: "x".into(),
            kx: "y".into(),
        },
        ..answer
    };
    assert_eq!(n.answered(&keys, ANN).err(), Some(Refused::Malformed));
}

/// Answers a commit for `subject` at `now`, as the old device would.
fn ask(count: &dyn Count, subject: &str, now: u64) -> Result<Answerer, Refused> {
    let (_, commit) = Newcomer::start(CTX, DeviceKey::random().public());
    Answerer::answer(
        CTX,
        subject,
        &commit,
        DeviceKey::random().public(),
        count,
        now,
    )
    .map(|a| a.0)
}

/// Runs an exchange for `subject` at `now` and has the person say the codes don't match.
fn mismatch(count: &mut dyn Count, subject: &str, now: u64) {
    let (n, commit) = Newcomer::start(CTX, DeviceKey::random().public());
    let (a, answer) = Answerer::answer(
        CTX,
        subject,
        &commit,
        DeviceKey::random().public(),
        count,
        now,
    )
    .unwrap();
    let (reveal, _) = n.answered(&answer, ANN).unwrap();
    a.revealed(&reveal).unwrap().mismatched(count, now).unwrap();
}

#[test]
fn three_mismatches_within_an_hour_close_exchanges_for_that_person_for_an_hour() {
    let mut count = Mismatches::default();
    mismatch(&mut count, ANN, T0);
    mismatch(&mut count, ANN, T0 + 20 * MIN);
    assert!(ask(&count, ANN, T0 + 30 * MIN).is_ok());
    mismatch(&mut count, ANN, T0 + 40 * MIN);
    // Closed for an hour from the third, whatever device key the next exchange names.
    let until = T0 + 100 * MIN;
    for now in [T0 + 41 * MIN, T0 + 99 * MIN] {
        assert_eq!(ask(&count, ANN, now).err(), Some(Refused::Locked { until }));
    }
    // Someone else's exchanges stay open.
    assert!(ask(&count, "user_bob", T0 + 41 * MIN).is_ok());
    assert!(ask(&count, ANN, until).is_ok());
}

#[test]
fn mismatches_more_than_an_hour_apart_dont_add_up() {
    let mut count = Mismatches::default();
    mismatch(&mut count, ANN, T0);
    mismatch(&mut count, ANN, T0 + 30 * MIN);
    mismatch(&mut count, ANN, T0 + 61 * MIN);
    assert!(ask(&count, ANN, T0 + 62 * MIN).is_ok());
    mismatch(&mut count, ANN, T0 + 62 * MIN);
    assert!(matches!(
        ask(&count, ANN, T0 + 63 * MIN),
        Err(Refused::Locked { .. })
    ));
}

#[test]
fn a_confirmed_code_counts_nothing() {
    let count = Mismatches::default();
    for _ in 0..5 {
        let (_, shown) = exchange(&DeviceKey::random(), &DeviceKey::random(), &count);
        assert_eq!(shown.confirmed(&count, T0).unwrap().code.len(), 6);
    }
    assert!(ask(&count, ANN, T0).is_ok());
}

#[test]
fn the_kept_count_still_closes_exchanges_after_a_restart() {
    let stub = Stub::default();
    let mut count = KeptMismatches::new(&stub);
    for i in 0..3 {
        mismatch(&mut count, ANN, T0 + i * MIN);
    }
    drop(count);
    // A new process reads the same Keychain item.
    let count = KeptMismatches::new(&stub);
    assert_eq!(
        ask(&count, ANN, T0 + 30 * MIN).err(),
        Some(Refused::Locked {
            until: T0 + 2 * MIN + 60 * MIN
        })
    );
    assert!(ask(&count, ANN, T0 + 62 * MIN).is_ok());
}

#[test]
fn a_count_that_cant_be_read_closes_every_exchange() {
    let stub = Stub::default();
    *stub.broken_read.borrow_mut() = true;
    let count = KeptMismatches::new(&stub);
    assert!(matches!(ask(&count, ANN, T0), Err(Refused::Unreadable)));
    let garbled = Stub::default();
    *garbled.item.borrow_mut() = Some(b"not json".to_vec());
    assert!(matches!(
        ask(&KeptMismatches::new(&garbled), ANN, T0),
        Err(Refused::Unreadable)
    ));
}

#[test]
fn a_mismatch_that_couldnt_be_saved_still_counts_until_it_is() {
    let stub = Stub::default();
    let mut count = KeptMismatches::new(&stub);
    mismatch(&mut count, ANN, T0);
    mismatch(&mut count, ANN, T0 + MIN);
    *stub.broken_write.borrow_mut() = true;
    let (n, commit) = Newcomer::start(CTX, DeviceKey::random().public());
    let (a, answer) = Answerer::answer(
        CTX,
        ANN,
        &commit,
        DeviceKey::random().public(),
        &count,
        T0 + 2 * MIN,
    )
    .unwrap();
    let (reveal, _) = n.answered(&answer, ANN).unwrap();
    let shown = a.revealed(&reveal).unwrap();
    assert!(matches!(
        shown.mismatched(&mut count, T0 + 2 * MIN),
        Err(Refused::Unreadable)
    ));
    // Nothing opens while the third isn't saved, someone else's exchanges included.
    assert!(matches!(
        ask(&count, "user_bob", T0 + 3 * MIN),
        Err(Refused::Unreadable)
    ));
    // Once the Keychain takes writes again, the next check saves it.
    *stub.broken_write.borrow_mut() = false;
    assert!(matches!(
        ask(&count, ANN, T0 + 4 * MIN),
        Err(Refused::Locked { .. })
    ));
    let after = KeptMismatches::new(&stub);
    assert_eq!(
        ask(&after, ANN, T0 + 5 * MIN).err(),
        Some(Refused::Locked {
            until: T0 + 2 * MIN + 60 * MIN
        })
    );
}

#[test]
fn the_kept_count_is_its_own_keychain_item_never_the_device_keys() {
    assert_ne!(SERVICE, crate::device::SERVICE);
    assert_ne!(DEV_SERVICE, crate::device::DEV_SERVICE);
    assert_ne!(SERVICE, crate::device::numbers::SERVICE);
    assert_ne!(DEV_SERVICE, crate::device::numbers::DEV_SERVICE);
}

#[test]
fn an_exchange_answered_before_the_third_mismatch_cant_be_confirmed_after_it() {
    let mut count = Mismatches::default();
    // A relay opens a fourth exchange before the person has compared any.
    let (new, old) = (DeviceKey::random(), DeviceKey::random());
    let (_, held) = exchange(&new, &old, &count);
    for i in 0..3 {
        mismatch(&mut count, ANN, T0 + i * MIN);
    }
    assert_eq!(
        held.confirmed(&count, T0 + 3 * MIN).err(),
        Some(Refused::Locked {
            until: T0 + 62 * MIN
        })
    );
}

fn fixed(n: u8) -> DevicePublic {
    DevicePublic {
        sign: B64.encode([n; 32]),
        kx: B64.encode([n + 1; 32]),
    }
}

#[test]
fn the_code_covers_both_devices_keys_and_both_nonces() {
    let (new, other) = (fixed(1), fixed(3));
    let (nn, no) = ([5u8; 32], [6u8; 32]);
    let base = code(CTX, &new, &other, &nn, &no).unwrap();
    // HKDF-SHA256 worked out apart from this code (Python's hmac), and pinned so two Macs on
    // different versions show the same code.
    assert_eq!(base, "354455");
    let swap = |k: &DevicePublic, sign: bool| DevicePublic {
        sign: if sign {
            B64.encode([9; 32])
        } else {
            k.sign.clone()
        },
        kx: if sign {
            k.kx.clone()
        } else {
            B64.encode([9; 32])
        },
    };
    let changed = [
        code(CTX, &swap(&new, true), &other, &nn, &no),
        code(CTX, &swap(&new, false), &other, &nn, &no),
        code(CTX, &new, &swap(&other, true), &nn, &no),
        code(CTX, &new, &swap(&other, false), &nn, &no),
        code(CTX, &new, &other, &[7; 32], &no),
        code(CTX, &new, &other, &nn, &[7; 32]),
        code("link\0user_bob", &new, &other, &nn, &no),
    ];
    for (i, c) in changed.into_iter().enumerate() {
        assert_ne!(c.unwrap(), base, "input {i} doesn't change the code");
    }
}

#[test]
fn a_mismatch_noted_while_the_count_cant_be_read_still_counts() {
    let stub = Stub::default();
    let mut count = KeptMismatches::new(&stub);
    mismatch(&mut count, ANN, T0);
    mismatch(&mut count, ANN, T0 + MIN);
    *stub.broken_read.borrow_mut() = true;
    assert_eq!(count.note(ANN, T0 + 2 * MIN), Err(Refused::Unreadable));
    *stub.broken_read.borrow_mut() = false;
    assert_eq!(
        ask(&count, ANN, T0 + 3 * MIN).err(),
        Some(Refused::Locked {
            until: T0 + 62 * MIN
        })
    );
    // And it was saved, so a restart keeps it.
    assert!(ask(&KeptMismatches::new(&stub), ANN, T0 + 3 * MIN).is_err());
}

#[test]
fn a_clock_that_goes_back_forgets_no_mismatch() {
    let mut count = Mismatches::default();
    mismatch(&mut count, ANN, T0);
    mismatch(&mut count, ANN, T0 + MIN);
    mismatch(&mut count, ANN, T0 - 10 * MIN);
    assert_eq!(
        ask(&count, ANN, T0 - 9 * MIN).err(),
        Some(Refused::Locked {
            until: T0 + 50 * MIN
        })
    );
}

#[test]
fn a_lock_at_the_end_of_time_stays_closed() {
    let mut count = Mismatches::default();
    for _ in 0..3 {
        count.note(ANN, u64::MAX - 1).unwrap();
    }
    assert_eq!(count.closed_until(ANN, u64::MAX - 1), Ok(Some(u64::MAX)));
}
