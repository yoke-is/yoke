use super::*;
use crate::device::code::Mismatches;
use crate::device::DeviceKey;

const CTX: &str = "link\0user_ann";
const ANN: &str = "user_ann";
const T0: u64 = 1_000_000_000;

fn old_end() -> OldEnd {
    OldEnd::new(CTX, ANN, DeviceKey::random().public())
}

fn new_end() -> (NewEnd, Commit) {
    NewEnd::start(CTX, ANN, DeviceKey::random().public())
}

/// Carries an exchange on from the answer: the code each screen shows.
fn finish(new: &mut NewEnd, old: &mut OldEnd, answer: &Named<Answer>) -> (String, String) {
    let (reveal, mine) = new.answer(answer).unwrap().expect("its own answer");
    let theirs = old.reveal(&reveal).unwrap().expect("its own reveal");
    (mine.code().to_string(), theirs.to_string())
}

#[test]
fn a_late_answer_to_a_cancelled_exchange_is_ignored_and_the_next_one_pairs() {
    let count = Mismatches::default();
    let mut old = old_end();
    let (_cancelled, a) = new_end();
    let late = old.commit(&a, &count, T0).unwrap().unwrap();
    // Linked again: the old Mac's answer to the first commit lands after the second.
    let (mut new, b) = new_end();
    assert!(new.answer(&late).unwrap().is_none());
    let answer = old.commit(&b, &count, T0).unwrap().unwrap();
    let (mine, theirs) = finish(&mut new, &mut old, &answer);
    assert_eq!(mine, theirs);
    let compared = old.confirmed(&theirs, &count, T0).unwrap().unwrap();
    assert_eq!(compared.code, mine);
}

#[test]
fn a_late_reveal_of_a_cancelled_exchange_is_ignored_and_the_next_one_pairs() {
    let count = Mismatches::default();
    let mut old = old_end();
    let (mut cancelled, a) = new_end();
    let answer = old.commit(&a, &count, T0).unwrap().unwrap();
    let (late, _) = cancelled.answer(&answer).unwrap().unwrap();
    let (mut new, b) = new_end();
    let answer = old.commit(&b, &count, T0).unwrap().unwrap();
    assert_eq!(old.reveal(&late), Ok(None));
    assert_eq!(old.code(), None);
    let (mine, theirs) = finish(&mut new, &mut old, &answer);
    assert_eq!(mine, theirs);
}

#[test]
fn a_newer_commit_takes_the_old_code_down_and_a_press_on_it_does_nothing() {
    let mut count = Mismatches::default();
    let mut old = old_end();
    let (mut cancelled, a) = new_end();
    let answer = old.commit(&a, &count, T0).unwrap().unwrap();
    let (_, stale) = finish(&mut cancelled, &mut old, &answer);
    assert_eq!(old.code(), Some(stale.as_str()));

    let (mut new, b) = new_end();
    let answer = old.commit(&b, &count, T0).unwrap().unwrap();
    assert_eq!(old.code(), None);
    assert_eq!(old.confirmed(&stale, &count, T0), Ok(None));
    old.mismatched(&stale, &mut count, T0).unwrap();
    assert_eq!(count, Mismatches::default());

    // Nor once the next code is up, which stays open for its own press.
    let (mine, theirs) = finish(&mut new, &mut old, &answer);
    let other = if theirs == "000000" {
        "000001"
    } else {
        "000000"
    };
    assert_eq!(old.confirmed(other, &count, T0), Ok(None));
    assert_eq!(old.code(), Some(mine.as_str()));
    old.mismatched(&theirs, &mut count, T0).unwrap();
    assert_ne!(count, Mismatches::default());
    assert_eq!(old.confirmed(&theirs, &count, T0), Ok(None));
}

#[test]
fn a_mismatch_said_on_the_new_mac_counts_against_the_same_person() {
    let open = Mismatches::default();
    let mut count = Mismatches::default();
    let shown = || {
        let (mut new, commit) = new_end();
        let answer = old_end().commit(&commit, &open, T0).unwrap().unwrap();
        new.answer(&answer).unwrap().unwrap().1
    };
    let waiting = shown();
    for _ in 0..3 {
        shown().mismatched(&mut count, T0).unwrap();
    }
    let until = T0 + 3_600_000;
    assert_eq!(
        waiting.confirmed(&count, T0),
        Err(Refused::Locked { until })
    );
    assert_eq!(
        old_end().commit(&new_end().1, &count, T0),
        Err(Refused::Locked { until })
    );
}

#[test]
fn a_commit_that_comes_again_late_doesnt_end_the_newer_exchange() {
    let count = Mismatches::default();
    let mut old = old_end();
    let (_, a) = new_end();
    old.commit(&a, &count, T0).unwrap().unwrap();
    let (mut new, b) = new_end();
    let answer = old.commit(&b, &count, T0).unwrap().unwrap();
    assert_eq!(old.commit(&a, &count, T0), Ok(None));
    assert_eq!(old.commit(&b, &count, T0), Ok(None));
    let (mine, theirs) = finish(&mut new, &mut old, &answer);
    assert_eq!(mine, theirs);
}

#[test]
fn a_second_answer_or_reveal_for_the_same_commit_is_ignored() {
    let count = Mismatches::default();
    let mut old = old_end();
    let (mut new, commit) = new_end();
    let answer = old.commit(&commit, &count, T0).unwrap().unwrap();
    let (reveal, _) = new.answer(&answer).unwrap().unwrap();
    let shown = old.reveal(&reveal).unwrap().unwrap().to_string();
    assert!(new.answer(&answer).unwrap().is_none());
    assert_eq!(old.reveal(&reveal), Ok(None));
    assert_eq!(old.code(), Some(shown.as_str()));
}

#[test]
fn a_fourth_commit_gets_no_nonce_so_a_relay_cant_keep_guessing() {
    let count = Mismatches::default();
    let mut old = old_end();
    for _ in 0..2 {
        assert!(old.commit(&new_end().1, &count, T0).unwrap().is_some());
    }
    let (mut new, third) = new_end();
    let answer = old.commit(&third, &count, T0).unwrap().unwrap();
    finish(&mut new, &mut old, &answer);
    for _ in 0..2 {
        assert_eq!(old.commit(&new_end().1, &count, T0), Err(Refused::TooMany));
        // The new Mac has moved on, so the third's code goes too.
        assert_eq!(old.code(), None);
    }
}

#[test]
fn an_answer_and_a_reveal_name_their_commit_as_the_mailbox_carries_them() {
    let count = Mismatches::default();
    let (mut new, commit) = new_end();
    let answer = old_end().commit(&commit, &count, T0).unwrap().unwrap();
    let (reveal, _) = new.answer(&answer).unwrap().unwrap();
    let sent = serde_json::to_value(&answer).unwrap();
    assert_eq!(sent["commit"], commit.commit.as_str());
    assert_eq!(sent["nonce"], answer.frame.nonce.as_str());
    assert_eq!(
        serde_json::from_value::<Named<Answer>>(sent).unwrap(),
        answer
    );
    let sent = serde_json::to_value(&reveal).unwrap();
    assert_eq!(sent["commit"], commit.commit.as_str());
    assert_eq!(
        serde_json::from_value::<Named<Reveal>>(sent).unwrap(),
        reveal
    );
}
