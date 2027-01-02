//! Two Link a device windows ([`Session`]) with a pairing mailbox and a transfer between them.

use super::super::super::screen::{
    note_end, record, Frame, Line as Relayed, Links, Mail, NotPut, Outside, Press, Session, Shared,
    Shows, Side as Of, World,
};
use super::*;
use crate::device::code::{Answerer, Newcomer, Refused};
use std::sync::{Arc, Mutex};

/// The mailbox as `relay/src/link.ts` keeps it.
#[derive(Default)]
struct Post {
    frames: RefCell<Vec<(u64, Of, String, u64)>>,
    n: Cell<u64>,
    /// Takes no frame of this kind.
    refuse: RefCell<Option<&'static str>>,
    /// Loses the reply to the first frame of each kind.
    lossy: Cell<bool>,
    lost: RefCell<BTreeSet<&'static str>>,
    puts: RefCell<Vec<&'static str>>,
    /// Changes a frame on its way in.
    #[allow(clippy::type_complexity)]
    twist: RefCell<Option<Box<dyn Fn(Frame) -> Frame>>>,
    names: RefCell<BTreeMap<String, String>>,
    named: Cell<usize>,
}

fn text(f: &Frame) -> String {
    B64.encode(serde_json::to_vec(f).unwrap())
}

fn frame(t: &str) -> Frame {
    serde_json::from_slice(&B64.decode(t).unwrap()).unwrap()
}

fn kind(f: &Frame) -> &'static str {
    match f {
        Frame::Commit(_) => "commit",
        Frame::Answer(_) => "answer",
        Frame::Reveal(_) => "reveal",
    }
}

impl Post {
    fn due(&self, now: u64) {
        let mut f = self.frames.borrow_mut();
        if f.first().is_some_and(|f| now >= f.3 + 5 * MIN) {
            f.clear();
        }
    }
    fn land(&self, side: Of, t: String, now: u64) {
        self.n.set(self.n.get() + 1);
        self.frames.borrow_mut().push((self.n.get(), side, t, now));
    }
}

/// One Mac's way to both.
struct Way<'a> {
    line: Line<'a>,
    post: &'a Post,
}

impl Wire for Way<'_> {
    fn stopped(&self) -> bool {
        self.line.stopped()
    }
    fn base(&self) -> String {
        self.line.base()
    }
    fn read(&self, id: &str, after: u64, place: usize) -> Result<Held, Fail> {
        self.line.read(id, after, place)
    }
    fn write(&self, id: &str, kind: &str, body: Value) -> Result<(), Fail> {
        self.line.write(id, kind, body)
    }
    fn chain(&self, relay: &str, room: &str) -> Result<Value, NoChain> {
        self.line.chain(relay, room)
    }
    fn post(&self, relay: &str, room: &str, row: Value) -> bool {
        self.line.post(relay, room, row)
    }
}

impl Relayed for Way<'_> {
    fn put(&self, side: Of, t: String) -> Result<(), NotPut> {
        assert!(!self.line.stopped.get(), "put while everything is stopped");
        assert!(t.len() <= 4096, "a frame is over 4,096 characters");
        let now = self.line.relay.now.get();
        let f = frame(&t);
        let what = kind(&f);
        self.post.puts.borrow_mut().push(what);
        if self.line.offline.get() || *self.post.refuse.borrow() == Some(what) {
            return Err(NotPut::Later);
        }
        self.post.due(now);
        if self.post.frames.borrow().len() >= 4 {
            return Err(NotPut::Full);
        }
        let t = match &*self.post.twist.borrow() {
            Some(twist) => text(&twist(f)),
            None => t,
        };
        self.post.land(side, t, now);
        if self.post.lossy.get() && self.post.lost.borrow_mut().insert(what) {
            return Err(NotPut::Later);
        }
        Ok(())
    }
    fn mail(&self, side: Of, after: u64) -> Option<Mail> {
        assert!(!self.line.stopped.get(), "read while everything is stopped");
        if self.line.offline.get() {
            return None;
        }
        self.post.due(self.line.relay.now.get());
        let f = self.post.frames.borrow();
        let theirs = f.iter().filter(|f| f.1 != side && f.0 > after);
        Some(Mail {
            frames: theirs.map(|f| (f.0, f.2.clone())).collect(),
            open: !f.is_empty(),
        })
    }
    fn clear(&self) -> bool {
        assert!(!self.line.stopped.get());
        if self.line.offline.get() {
            return false;
        }
        self.post.frames.borrow_mut().clear();
        true
    }
    fn names(&self) -> Option<BTreeMap<String, String>> {
        self.post.named.set(self.post.named.get() + 1);
        Some(self.post.names.borrow().clone())
    }
}

/// One Mac with the window open.
struct End<'a> {
    way: Way<'a>,
    count: Mismatches,
    s: Session,
}

struct Two<'a> {
    relay: &'a Relay,
    dir: tempfile::TempDir,
    new: End<'a>,
    old: End<'a>,
}

fn session(dir: &std::path::Path, side: Of, key: DeviceKey) -> Session {
    let at = if side == Of::New { "new" } else { "old" };
    Session::new(side, key, LinkedRooms::new(&dir.join(at), ANN).unwrap())
}

impl<'a> Two<'a> {
    fn new(relay: &'a Relay, post: &'a Post, rooms: usize) -> Two<'a> {
        relay.now.set(START);
        let dir = tempfile::tempdir().unwrap();
        let old = DeviceKey::random();
        let kept = LinkedRooms::new(&dir.path().join("old"), ANN).unwrap();
        for i in 0..rooms {
            kept.save(&host_room(&old, &name(i), 2).1).unwrap();
            let called = format!("Project {}", ["Ada", "Bo", "Cy", "Di"][i]);
            post.names.borrow_mut().insert(name(i), called);
        }
        let end = |s| End {
            way: Way {
                line: Line {
                    relay,
                    stopped: Cell::new(false),
                    offline: Cell::new(false),
                },
                post,
            },
            count: Mismatches::default(),
            s,
        };
        let new = end(session(dir.path(), Of::New, DeviceKey::random()));
        let old = end(session(dir.path(), Of::Old, old));
        Two {
            relay,
            dir,
            new,
            old,
        }
    }

    /// Both windows with a code on screen.
    fn coded(relay: &'a Relay, post: &'a Post, rooms: usize) -> Two<'a> {
        let mut t = Two::new(relay, post, rooms);
        t.run(5 * SEC);
        assert!(t.code(Of::New).is_some() && t.code(Of::Old).is_some());
        t
    }

    fn end(&mut self, side: Of) -> &mut End<'a> {
        match side {
            Of::New => &mut self.new,
            Of::Old => &mut self.old,
        }
    }

    fn with<R>(&mut self, side: Of, f: impl FnOnce(&mut Session, &mut World) -> R) -> R {
        let now = self.relay.now.get();
        let e = self.end(side);
        let mut w = World {
            line: &e.way,
            count: &mut e.count,
            now,
        };
        f(&mut e.s, &mut w)
    }

    fn step(&mut self, side: Of) -> bool {
        self.with(side, |s, w| s.step(w))
    }

    fn press(&mut self, side: Of, p: Press) {
        self.with(side, |s, w| s.press(p, w));
    }

    fn confirm(&mut self, side: Of) {
        let code = self.code(side).expect("a code to confirm");
        let name = "Ann's iMac".to_string();
        self.press(side, Press::Confirm { code, name });
    }

    fn shows(&mut self, side: Of) -> Shows {
        let now = self.relay.now.get();
        self.end(side).s.shows(now)
    }

    fn code(&mut self, side: Of) -> Option<String> {
        self.shows(side).code
    }

    fn run(&mut self, ms: u64) {
        let end = self.relay.now.get() + ms;
        while self.relay.now.get() < end {
            let mut rounds = 0;
            while self.step(Of::Old) | self.step(Of::New) {
                rounds += 1;
                assert!(rounds < 2_000, "the Macs never rest");
            }
            self.relay.now.set(self.relay.now.get() + SEC);
        }
    }

    fn kept(&self) -> Vec<String> {
        let rooms = LinkedRooms::new(&self.dir.path().join("new"), ANN).unwrap();
        rooms.ids().unwrap()
    }

    /// How many hand-overs and pages the old Mac sent.
    fn answers(&self) -> usize {
        let w = self.relay.writes.borrow();
        w.iter().filter(|(k, _)| k == "answer").count()
    }

    fn overs(&mut self) -> (Option<&'static str>, Option<&'static str>) {
        (self.shows(Of::New).over, self.shows(Of::Old).over)
    }

    /// Mismatches counted on a side: 3 close its exchanges.
    fn counted(&mut self, side: Of) -> usize {
        let now = self.relay.now.get();
        let mut c = self.end(side).count.clone();
        let mut left = 0;
        while c.closed_until(ANN, now).unwrap().is_none() {
            c.note(ANN, now).unwrap();
            left += 1;
        }
        3 - left
    }
}

const FINISHED: (Option<&str>, Option<&str>) = (Some("finished"), Some("finished"));

fn states(s: &Shows) -> Vec<State> {
    s.rows.iter().map(|r| r.state).collect()
}

fn called(s: &Shows) -> Vec<Option<&str>> {
    s.rows.iter().map(|r| r.name.as_deref()).collect()
}

#[test]
fn both_macs_show_one_code_and_nothing_goes_until_both_confirm_in_either_order() {
    for first in [Of::New, Of::Old] {
        let (relay, post): (Relay, Post) = Default::default();
        let mut t = Two::coded(&relay, &post, 2);
        let code = t.code(Of::New).unwrap();
        assert_eq!(t.code(Of::Old), Some(code.clone()));
        assert_eq!(code.len(), 6);
        t.confirm(first);
        t.run(2 * MIN);
        assert_eq!((t.answers(), t.kept().len()), (0, 0), "{first:?}");
        assert_eq!(t.overs(), (None, None));
        let waits = t.shows(first);
        assert!(waits.waiting && waits.confirmed);
        assert_eq!(
            waits.code,
            Some(code),
            "still there to compare the other's with"
        );
        assert!(!waits.met, "{first:?}");
        let second = if first == Of::New { Of::Old } else { Of::New };
        t.confirm(second);
        t.run(MIN);
        assert_eq!(t.overs(), FINISHED, "{first:?}");
        assert_eq!(t.kept(), ["room000", "room001"]);
        for side in [Of::New, Of::Old] {
            let s = t.shows(side);
            assert_eq!(states(&s), [State::Copied; 2]);
            assert_eq!(called(&s), [Some("Project Ada"), Some("Project Bo")]);
            assert_eq!((s.copied, s.link_again, s.met), (2, false, true));
            assert_eq!(s.code, None);
        }
        assert_eq!((t.counted(Of::New), t.counted(Of::Old)), (0, 0));
    }
}

#[test]
fn a_window_closed_before_both_confirm_hands_over_nothing_and_ends_the_other() {
    for closer in [Of::New, Of::Old] {
        for confirmed in [None, Some(Of::New), Some(Of::Old)] {
            let (relay, post): (Relay, Post) = Default::default();
            let mut t = Two::coded(&relay, &post, 1);
            confirmed.into_iter().for_each(|side| t.confirm(side));
            t.run(SEC);
            t.press(closer, Press::Close);
            t.run(5 * SEC);
            assert!(t.end(closer).s.finished());
            let other = if closer == Of::New { Of::Old } else { Of::New };
            let s = t.shows(other);
            assert_eq!(s.over, Some("by_other"), "{closer:?} {confirmed:?}");
            assert!(s.link_again);
            assert_eq!((t.answers(), t.kept().len()), (0, 0));
            // A code shown and never confirmed counts.
            for side in [Of::New, Of::Old] {
                let n = usize::from(confirmed != Some(side));
                assert_eq!(t.counted(side), n, "{closer:?} {confirmed:?} {side:?}");
            }
        }
    }
}

#[test]
fn a_window_closed_before_its_code_leaves_the_mailbox_empty() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 1);
    t.step(Of::New);
    t.step(Of::New);
    assert_eq!(post.frames.borrow().len(), 1);
    t.press(Of::New, Press::Close);
    assert!(post.frames.borrow().is_empty());
    assert!(t.new.s.finished());
    t.run(10 * SEC);
    assert_eq!((t.code(Of::Old), t.shows(Of::Old).over), (None, None));
    assert_eq!((t.counted(Of::New), t.counted(Of::Old)), (0, 0));
}

#[test]
fn a_relay_that_swaps_the_keys_shows_two_codes_and_a_mismatch_ends_both() {
    let (relay, post): (Relay, Post) = Default::default();
    // It answers the new Mac with its own keys, and commits and reveals its own to the old one.
    let own = DeviceKey::random();
    let (keys, ctx) = (own.public(), context(ANN));
    let (n, mine) = Newcomer::start(&ctx, keys.clone());
    let n = RefCell::new(Some(n));
    let theirs = RefCell::new(None);
    let answerer = RefCell::new(None);
    *post.twist.borrow_mut() = Some(Box::new(move |f| match f {
        Frame::Commit(c) => {
            let ok = Mismatches::default();
            let (a, answer) = Answerer::answer(&ctx, ANN, &c, keys.clone(), &ok, START).unwrap();
            *answerer.borrow_mut() = Some(a);
            *theirs.borrow_mut() = Some((c.commit, answer));
            Frame::Commit(mine.clone())
        }
        Frame::Answer(mut a) => {
            let n = n.borrow_mut().take().unwrap();
            let (reveal, _) = n.answered(&a.frame, ANN).unwrap();
            let (commit, answer) = theirs.borrow_mut().take().unwrap();
            *theirs.borrow_mut() = Some((serde_json::to_string(&reveal).unwrap(), answer.clone()));
            (a.commit, a.frame) = (commit, answer);
            Frame::Answer(a)
        }
        Frame::Reveal(mut r) => {
            let (reveal, _) = theirs.borrow_mut().take().unwrap();
            r.frame = serde_json::from_str(&reveal).unwrap();
            r.commit = mine.commit.clone();
            Frame::Reveal(r)
        }
    }));
    let mut t = Two::coded(&relay, &post, 1);
    let (new, old) = (t.code(Of::New).unwrap(), t.code(Of::Old).unwrap());
    assert_ne!(new, old);
    t.press(Of::New, Press::Mismatch { code: new });
    t.press(Of::Old, Press::Mismatch { code: old });
    t.run(MIN);
    assert_eq!(t.overs(), (Some("mismatch"), Some("mismatch")));
    assert_eq!((t.counted(Of::New), t.counted(Of::Old)), (1, 1));
    assert_eq!((t.answers(), t.kept().len()), (0, 0));
}

#[test]
fn the_new_mac_shows_its_code_only_once_the_relay_has_its_reveal() {
    let (relay, post): (Relay, Post) = Default::default();
    *post.refuse.borrow_mut() = Some("reveal");
    let mut t = Two::new(&relay, &post, 1);
    t.run(MIN);
    assert!(post.puts.borrow().contains(&"reveal"));
    assert_eq!((t.code(Of::New), t.code(Of::Old)), (None, None));
    assert!(t.shows(Of::New).unreached);
    // The relay has seen the reveal, so an exchange that ends there counts.
    t.run(5 * MIN);
    let s = t.shows(Of::New);
    assert_eq!((s.over, s.link_again), (Some("no_answer"), true));
    assert_eq!((t.counted(Of::New), t.counted(Of::Old)), (1, 0));
    *post.refuse.borrow_mut() = None;
    t.press(Of::New, Press::Again);
    t.run(5 * SEC);
    assert!(t.code(Of::New).is_some());
    assert_eq!(t.code(Of::New), t.code(Of::Old));
}

#[test]
fn a_reveal_refused_until_its_window_closes_counts_too() {
    let (relay, post): (Relay, Post) = Default::default();
    *post.refuse.borrow_mut() = Some("reveal");
    let mut t = Two::new(&relay, &post, 1);
    t.run(10 * SEC);
    t.press(Of::New, Press::Close);
    assert_eq!(t.counted(Of::New), 1);
}

#[test]
fn an_exchange_ends_with_its_mailbox() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 1);
    *post.refuse.borrow_mut() = Some("reveal");
    t.run(3 * SEC);
    let reveal = post.puts.borrow().contains(&"reveal");
    assert!(reveal, "both hold an exchange");
    // The mailbox goes early, and the new Mac's reveal lands after it.
    post.frames.borrow_mut().clear();
    t.step(Of::Old);
    *post.refuse.borrow_mut() = None;
    t.run(10 * SEC);
    assert_eq!(t.code(Of::Old), None);
}

#[test]
fn no_old_mac_ends_the_new_ones_wait_after_five_minutes() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 0);
    for _ in 0..5 * 60 {
        t.step(Of::New);
        relay.now.set(relay.now.get() + SEC);
    }
    assert_eq!(t.shows(Of::New).over, None);
    t.step(Of::New);
    t.step(Of::New);
    let s = t.shows(Of::New);
    assert_eq!((s.over, s.link_again), (Some("no_answer"), true));
    assert_eq!(t.counted(Of::New), 0);
}

#[test]
fn a_newer_exchange_says_the_code_changed_before_it_shows_another() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 1);
    let first = t.code(Of::Old).unwrap();
    // The new Mac starts over without a word, as after a crash.
    t.new.s = session(t.dir.path(), Of::New, DeviceKey::random());
    t.step(Of::New);
    t.step(Of::Old);
    let changed = |s: Shows| (s.code, s.over, s.link_again);
    assert_eq!(changed(t.shows(Of::Old)), (None, Some("replaced"), true));
    t.run(30 * SEC);
    assert_eq!(changed(t.shows(Of::Old)), (None, Some("replaced"), true));
    assert_eq!(t.code(Of::New), None, "answered only after Link again");
    t.press(Of::Old, Press::Again);
    t.run(5 * SEC);
    let second = t.code(Of::Old).unwrap();
    assert_eq!(t.code(Of::New), Some(second.clone()));
    assert_ne!(first, second);
    let name = String::new();
    t.press(Of::Old, Press::Confirm { code: first, name });
    assert!(!t.shows(Of::Old).confirmed);
    assert_eq!(t.counted(Of::Old), 0);
    t.confirm(Of::Old);
    t.confirm(Of::New);
    t.run(MIN);
    assert_eq!(t.overs(), FINISHED);
}

#[test]
fn a_window_closed_after_its_code_changed_ends_the_newer_exchange_too() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 1);
    t.new.s = session(t.dir.path(), Of::New, DeviceKey::random());
    t.run(2 * SEC);
    assert_eq!(t.shows(Of::Old).over, Some("replaced"));
    t.press(Of::Old, Press::Close);
    t.run(2 * SEC);
    assert_eq!(t.overs(), (Some("no_answer"), Some("cancelled")));
}

#[test]
fn a_finished_link_is_noted_once_with_how_much_it_copied() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 2);
    let (mut running, noted) = (None, RefCell::new(vec![]));
    t.confirm(Of::New);
    t.confirm(Of::Old);
    for _ in 0..60 {
        let s = t.shows(Of::New);
        note_end(&mut running, &s, &|s| {
            noted.borrow_mut().push((s.over, s.copied))
        });
        t.run(SEC);
    }
    assert_eq!(t.overs(), FINISHED);
    assert_eq!(noted.into_inner(), [(Some("finished"), 2)]);
}

#[test]
fn a_newer_commit_does_not_end_a_link_the_person_confirmed() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 1);
    t.confirm(Of::Old);
    let (_, commit) = Newcomer::start(&context(ANN), DeviceKey::random().public());
    post.frames.borrow_mut().clear();
    post.land(Of::New, text(&Frame::Commit(commit)), relay.now.get());
    t.run(5 * SEC);
    t.confirm(Of::New);
    t.run(MIN);
    assert_eq!(t.overs(), FINISHED);
}

#[test]
fn frames_of_a_cancelled_exchange_that_come_late_change_nothing() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 1);
    t.run(5 * SEC);
    let late: Vec<_> = post.frames.borrow().clone();
    t.press(Of::New, Press::Close);
    t.run(5 * SEC);
    t.press(Of::Old, Press::Again);
    t.new.s = session(t.dir.path(), Of::New, DeviceKey::random());
    t.step(Of::New);
    for (_, side, f, _) in late {
        if !matches!(frame(&f), Frame::Commit(_)) {
            post.land(side, f, relay.now.get());
        }
    }
    t.run(10 * SEC);
    // They took the mailbox's room, so it may need another go, but no wrong code shows.
    let (new, old) = (t.code(Of::New), t.code(Of::Old));
    assert!(new.is_none() || new == old, "{new:?} {old:?}");
}

#[test]
fn an_exchange_goes_through_with_the_reply_to_every_frame_lost_once() {
    let (relay, post): (Relay, Post) = Default::default();
    for lost in [&["commit", "answer"][..], &["reveal"][..]] {
        post.frames.borrow_mut().clear();
        post.lossy.set(true);
        *post.lost.borrow_mut() = ["commit", "answer", "reveal"]
            .into_iter()
            .filter(|k| !lost.contains(k))
            .collect();
        let mut t = Two::new(&relay, &post, 1);
        t.run(30 * SEC);
        if lost.len() == 2 {
            // Two frames twice fill the mailbox, and the link says so instead of waiting.
            assert!(t.code(Of::New).is_some() || t.shows(Of::New).link_again);
            continue;
        }
        assert!(t.code(Of::New).is_some());
        assert_eq!(t.code(Of::New), t.code(Of::Old));
        t.confirm(Of::New);
        t.confirm(Of::Old);
        t.run(MIN);
        assert_eq!(t.overs(), FINISHED);
    }
}

#[test]
fn a_project_that_did_not_finish_is_copied_by_try_again_with_no_new_code() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 2);
    relay.unread.borrow_mut().insert(name(0), START + 4 * MIN);
    t.confirm(Of::New);
    t.confirm(Of::Old);
    t.run(MIN);
    for side in [Of::New, Of::Old] {
        let s = t.shows(side);
        assert_eq!(states(&s), [State::Failed, State::Copied], "{side:?}");
        assert_eq!((s.copied, s.over), (1, None));
    }
    relay.unread.borrow_mut().clear();
    let codes = post.puts.borrow().len();
    t.press(Of::New, Press::TryProject(0));
    t.run(10 * SEC);
    assert_eq!(t.overs(), FINISHED);
    assert_eq!(t.kept(), ["room000", "room001"]);
    assert_eq!(post.puts.borrow().len(), codes);
}

#[test]
fn a_page_that_could_not_be_read_is_asked_for_again_by_try_again() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 1);
    *relay.twist.borrow_mut() = Some(Box::new(|h| {
        h.chunk = h.chunk.take().map(|_| "AAAA".into());
    }));
    t.confirm(Of::New);
    t.confirm(Of::Old);
    t.run(MIN);
    let s = t.shows(Of::New);
    assert_eq!((s.list_failed, s.over), (true, None));
    *relay.twist.borrow_mut() = None;
    t.press(Of::New, Press::TryList);
    t.run(10 * SEC);
    assert_eq!(t.overs(), FINISHED);
}

#[test]
fn a_link_cancelled_partway_names_what_is_left_and_link_again_copies_only_that() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 2);
    relay.unread.borrow_mut().insert(name(1), u64::MAX);
    t.confirm(Of::New);
    t.confirm(Of::Old);
    t.run(5 * SEC);
    assert_eq!(t.kept(), ["room000"]);
    t.press(Of::Old, Press::Close);
    t.run(5 * SEC);
    let s = t.shows(Of::New);
    assert_eq!(
        (s.over, s.link_again, s.copied),
        (Some("by_other"), true, 1)
    );
    assert_eq!(states(&s), [State::Copied, State::Waiting]);
    assert_eq!(called(&s)[1], Some("Project Bo"));

    relay.unread.borrow_mut().clear();
    // The old Mac's window is opened again: the same key, so the same rooms.
    let before = t.answers();
    t.reopen_old();
    t.press(Of::New, Press::Again);
    assert_eq!((t.shows(Of::New).rows.len(), t.code(Of::New)), (0, None));
    t.run(5 * SEC);
    t.confirm(Of::New);
    t.confirm(Of::Old);
    t.run(MIN);
    assert_eq!(t.overs(), FINISHED);
    assert_eq!(states(&t.shows(Of::New)), [State::Held, State::Copied]);
    // The list, then the one project.
    assert_eq!(t.answers(), before + 2);
}

impl Two<'_> {
    fn reopen_old(&mut self) {
        let key = self.old.s.key_again();
        self.old.s = session(self.dir.path(), Of::Old, key);
    }
}

#[test]
fn link_again_on_the_old_mac_keeps_counting_the_codes_its_window_answered() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 0);
    for i in 0..4 {
        t.run(5 * SEC);
        if i == 3 {
            break;
        }
        t.press(Of::Old, Press::Again);
        t.run(5 * SEC);
        // Confirmed on both, so none counts as a mismatch, then cancelled.
        t.confirm(Of::New);
        t.new.s = session(t.dir.path(), Of::New, DeviceKey::random());
    }
    let s = t.shows(Of::Old);
    assert_eq!((s.over, s.link_again), (Some("too_many_codes"), false));
}

#[test]
fn an_old_mac_opened_again_shows_no_code_of_the_exchange_before() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 1);
    let code = t.code(Of::New).unwrap();
    t.press(Of::New, Press::Mismatch { code });
    t.run(2 * SEC);
    t.reopen_old();
    t.step(Of::Old);
    let s = t.shows(Of::Old);
    assert_eq!((s.code, s.over), (None, None));
}

#[test]
fn a_commit_sent_twice_does_not_hide_the_reveal_read_with_it() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 1);
    t.step(Of::New);
    t.step(Of::New);
    t.step(Of::Old);
    // The new Mac heard nothing back for its commit, so it goes again, and the reveal after it.
    let first = post.frames.borrow()[0].2.clone();
    post.land(Of::New, first, relay.now.get());
    t.step(Of::New);
    let kinds: Vec<_> = (post.frames.borrow().iter())
        .map(|f| kind(&frame(&f.2)))
        .collect();
    assert_eq!(kinds, ["commit", "answer", "commit", "reveal"]);
    t.step(Of::Old);
    assert!(t.code(Of::Old).is_some());
    assert_eq!(t.code(Of::Old), t.code(Of::New));
}

#[test]
fn three_mismatches_close_linking_and_say_until_when() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 0);
    for _ in 0..3 {
        t.run(5 * SEC);
        let code = t.code(Of::New).unwrap();
        t.press(Of::New, Press::Mismatch { code });
        t.run(5 * SEC);
        assert_eq!(t.shows(Of::Old).over, Some("by_other"));
        t.reopen_old();
        t.press(Of::New, Press::Again);
    }
    t.run(SEC);
    let s = t.shows(Of::New);
    assert_eq!((s.over, s.link_again), (Some("locked"), false));
    assert!(s.until.unwrap() > relay.now.get() + 59 * MIN);
}

#[test]
fn while_everything_is_stopped_nothing_is_asked_and_resume_goes_on() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::new(&relay, &post, 1);
    for side in [Of::New, Of::Old] {
        t.end(side).way.line.stopped.set(true);
    }
    // The stand-ins fail the test on any request.
    t.run(MIN);
    assert!(post.puts.borrow().is_empty());
    for side in [Of::New, Of::Old] {
        t.end(side).way.line.stopped.set(false);
    }
    t.run(5 * SEC);
    assert!(t.code(Of::New).is_some());
}

#[test]
fn a_window_closed_while_everything_is_stopped_asks_for_nothing() {
    for steps in [2, 30] {
        let (relay, post): (Relay, Post) = Default::default();
        let mut t = Two::new(&relay, &post, 1);
        for _ in 0..steps {
            t.step(Of::New);
            t.step(Of::Old);
        }
        for side in [Of::New, Of::Old] {
            t.end(side).way.line.stopped.set(true);
            t.press(side, Press::Close);
            t.step(side);
        }
    }
}

#[test]
fn another_account_signed_in_ends_the_link_and_nothing_more_goes() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 1);
    let (writes, puts) = (relay.writes.borrow().len(), post.puts.borrow().len());
    t.with(Of::New, |s, w| s.abandon(w));
    for _ in 0..5 {
        t.step(Of::New);
    }
    assert!(t.new.s.finished());
    let s = t.shows(Of::New);
    assert_eq!((s.over, s.link_again), (Some("cancelled"), false));
    assert_eq!(t.counted(Of::New), 1);
    assert_eq!(relay.writes.borrow().len(), writes);
    assert_eq!(post.puts.borrow().len(), puts);
}

#[test]
fn names_are_asked_for_once_every_half_minute_while_one_is_unknown() {
    let (relay, post): (Relay, Post) = Default::default();
    let mut t = Two::coded(&relay, &post, 2);
    post.names.borrow_mut().remove("room001");
    relay.unread.borrow_mut().insert(name(1), u64::MAX);
    t.confirm(Of::Old);
    t.run(MIN);
    let s = t.shows(Of::Old);
    assert_eq!(called(&s), [Some("Project Ada"), None]);
    assert_eq!(post.named.get(), 2);
}

/// What a session's thread sent, in order, and the links it noted.
#[derive(Clone, Default)]
struct Sent(Arc<Mutex<Vec<String>>>, Arc<Mutex<Vec<Shows>>>);

/// A relay that answers at once: the old Mac's answer to any commit, then nothing.
struct Quick {
    sent: Sent,
    old: DevicePublic,
    answer: Mutex<Option<String>>,
    slow: Duration,
}

impl Quick {
    fn say(&self, what: &str) {
        std::thread::sleep(self.slow);
        self.sent.0.lock().unwrap().push(what.into());
    }
}

impl Wire for Quick {
    fn stopped(&self) -> bool {
        false
    }
    fn base(&self) -> String {
        "https://yoke.is".into()
    }
    fn read(&self, _: &str, _: u64, _: usize) -> Result<Held, Fail> {
        Ok(Held::default())
    }
    fn write(&self, _: &str, kind: &str, _: Value) -> Result<(), Fail> {
        self.say(kind);
        Ok(())
    }
    fn chain(&self, _: &str, _: &str) -> Result<Value, NoChain> {
        Err(NoChain::Later)
    }
    fn post(&self, _: &str, _: &str, _: Value) -> bool {
        false
    }
}

impl Relayed for Quick {
    fn put(&self, _: Of, t: String) -> Result<(), NotPut> {
        let f = frame(&t);
        self.say(kind(&f));
        if let Frame::Commit(c) = f {
            let (ok, ctx) = (Mismatches::default(), context(ANN));
            let (_, a) = Answerer::answer(&ctx, ANN, &c, self.old.clone(), &ok, START).unwrap();
            let named = crate::device::code::ends::Named {
                commit: c.commit,
                frame: a,
            };
            *self.answer.lock().unwrap() = Some(text(&Frame::Answer(named)));
        }
        Ok(())
    }
    fn mail(&self, _: Of, _: u64) -> Option<Mail> {
        let frame = self.answer.lock().unwrap().take();
        Some(Mail {
            frames: frame.into_iter().map(|f| (1, f)).collect(),
            open: true,
        })
    }
    fn clear(&self) -> bool {
        self.say("clear");
        true
    }
    fn names(&self) -> Option<BTreeMap<String, String>> {
        None
    }
}

/// [`Links`] with a new Mac's window open in "main", and its code on screen.
fn opened(dir: &std::path::Path, slow: Duration) -> (Links, Sent, Arc<Mutex<Mismatches>>) {
    let count = Arc::new(Mutex::new(Mismatches::default()));
    let links = Links::new(Shared::new(Told(count.clone())));
    let sent = Sent::default();
    open(&links, dir, slow, &sent);
    (links, sent, count)
}

fn open(links: &Links, dir: &std::path::Path, slow: Duration, sent: &Sent) {
    let noted = Arc::clone(&sent.1);
    let line = Quick {
        sent: sent.clone(),
        old: DeviceKey::random().public(),
        answer: Mutex::default(),
        slow,
    };
    let outside = Outside {
        line: Box::new(line),
        here: Box::new(|| true),
        now: || START,
        note: Box::new(move |s| noted.lock().unwrap().push(s.clone())),
    };
    links.open("main", session(dir, Of::New, DeviceKey::random()), outside);
    let end = std::time::Instant::now() + Duration::from_secs(20);
    while links.shows().unwrap().code.is_none() {
        assert!(std::time::Instant::now() < end, "no code");
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// A count the test can read while a session holds it.
struct Told(Arc<Mutex<Mismatches>>);

impl Count for Told {
    fn closed_until(&self, subject: &str, now: u64) -> Result<Option<u64>, Refused> {
        self.0.lock().unwrap().closed_until(subject, now)
    }
    fn note(&mut self, subject: &str, now: u64) -> Result<(), Refused> {
        self.0.lock().unwrap().note(subject, now)
    }
}

#[test]
fn leaving_tells_the_other_mac_before_it_returns() {
    let d = tempfile::tempdir().unwrap();
    let (links, sent, count) = opened(d.path(), Duration::from_millis(200));
    links.leave();
    assert_eq!(sent.0.lock().unwrap().last().unwrap(), "end");
    assert!(links.shows().is_none());
    assert_ne!(*count.lock().unwrap(), Mismatches::default());
}

#[test]
fn leaving_also_waits_for_a_window_closed_just_before() {
    let d = tempfile::tempdir().unwrap();
    let (links, sent, _) = opened(d.path(), Duration::from_millis(200));
    links.close();
    links.leave();
    assert_eq!(sent.0.lock().unwrap().last().unwrap(), "end");
}

#[test]
fn only_the_window_it_is_in_closes_it_and_a_second_one_closes_the_first() {
    let d = tempfile::tempdir().unwrap();
    let (links, sent, _) = opened(d.path(), Duration::ZERO);
    links.window_closed("chat");
    assert!(links.shows().is_some());
    let first = links.shows().unwrap().code;
    open(&links, d.path(), Duration::ZERO, &sent);
    assert_ne!(links.shows().unwrap().code, first);
    links.window_closed("main");
    assert!(links.shows().is_none());
    links.leave();
    let sent = sent.0.lock().unwrap();
    assert_eq!(sent.iter().filter(|s| *s == "end").count(), 2);
}

#[test]
fn a_press_is_drawn_when_it_returns() {
    let d = tempfile::tempdir().unwrap();
    let (links, sent, _) = opened(d.path(), Duration::ZERO);
    let code = links.shows().unwrap().code.unwrap();
    let name = String::new();
    let s = links.press(Press::Confirm { code, name }).unwrap();
    assert!(s.confirmed && s.code.is_some());
    assert!(sent.1.lock().unwrap().is_empty());
    links.leave();
    // A confirmed link is noted once, when it ends.
    let noted = sent.1.lock().unwrap();
    assert_eq!(noted.len(), 1);
    assert_eq!(noted[0].over, Some("cancelled"));
    record(d.path(), ANN, &noted[0]).unwrap();
    let log = std::fs::read_to_string(d.path().join("device-links.jsonl")).unwrap();
    let mut line: Value = serde_json::from_str(log.trim_end()).unwrap();
    assert!(line["at"].take().is_u64());
    let wrote = json!({ "at": null, "user": ANN, "side": "new", "ended": "cancelled", "copied": 0, "projects": 0 });
    assert_eq!(line, wrote);
}

#[test]
fn the_mailbox_and_the_names_are_read_as_the_relay_writes_them() {
    let (base, served) = serve(vec![
        (201, r#"{"n":3,"expires":9}"#),
        (409, r#"{"error":"mailbox_full"}"#),
        (429, r#"{"error":"rate_limited"}"#),
        (200, r#"{"frames":[{"n":4,"frame":"abc"}],"expires":9}"#),
        (200, r#"{"frames":[],"expires":null}"#),
        (401, r#"{"error":"unauthorized"}"#),
        (204, ""),
        (503, r#"{"error":"identity_unavailable"}"#),
        (
            200,
            r#"{"projects":[{"project":"r1","name":"Site","role":"viewer"},{"project":"r2","name":null},{"project":"r3","name":" "}],"invites":[]}"#,
        ),
    ]);
    let r = Relays {
        base,
        token: Arc::new(|_| Ok("tok".into())),
        stopped: Arc::new(|| false),
    };
    assert_eq!(r.put(Of::New, "abc".into()), Ok(()));
    assert_eq!(r.put(Of::New, "abc".into()), Err(NotPut::Full));
    assert_eq!(r.put(Of::New, "abc".into()), Err(NotPut::Later));
    let mail = |frames, open| Some(Mail { frames, open });
    assert_eq!(r.mail(Of::Old, 2), mail(vec![(4, "abc".into())], true));
    assert_eq!(r.mail(Of::Old, 2), mail(vec![], false));
    assert_eq!(r.mail(Of::Old, 2), None);
    assert!(r.clear());
    assert!(!r.clear());
    let names = r.names().unwrap();
    assert_eq!(names, BTreeMap::from([("r1".into(), "Site".into())]));
    let asked = served.join().unwrap();
    assert!(asked[0].starts_with("POST /api/link "));
    assert!(asked[0].ends_with(r#"{"frame":"abc","side":"new"}"#));
    assert!(asked[3].starts_with("GET /api/link?side=old&after=2 "));
    assert!(asked[6].starts_with("DELETE /api/link "));
    assert!(asked[8].starts_with("GET /api/projects "));
}
