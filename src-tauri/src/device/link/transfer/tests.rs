use super::super::{
    context,
    new::NewMac,
    old::OldMac,
    rooms::{LinkedRoom, NotKept},
    Opened,
};
use super::*;
use crate::device::code::{Answerer, Mismatches, Newcomer};
use crate::device::epochs::DeviceKeys;
use crate::device::numbers::RoomNumbers;
use crate::device::{
    Body, Claim, Countersign, DevicePublic, HostChains, MemberView, Statement, Vault,
};
use crate::seal::RoomKey;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet};

/// The window that runs the code exchange and this transfer ([`super::super::screen`]).
mod screen;

const ANN: &str = "user_ann";
const START: u64 = 1_000_000;
const SEC: u64 = 1_000;
const MIN: u64 = 60 * SEC;

#[derive(Default)]
struct Kc(RefCell<Option<Vec<u8>>>);

impl Vault for &Kc {
    fn get(&self) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.borrow().clone())
    }
    fn set(&self, bytes: &[u8]) -> Result<(), String> {
        *self.0.borrow_mut() = Some(bytes.to_vec());
        Ok(())
    }
}

/// The relay as `relay/src/linkTransfer.ts` keeps a transfer, and the rooms' device chains.
#[derive(Default)]
struct Relay {
    now: Cell<u64>,
    transfer: RefCell<Option<Kept>>,
    ended: RefCell<BTreeMap<String, (u64, Ended)>>,
    chains: RefCell<BTreeMap<String, Value>>,
    /// Rooms whose chain can't be read, until when; and those the person isn't in.
    unread: RefCell<BTreeMap<String, u64>>,
    not_in: RefCell<BTreeSet<String>>,
    posted: RefCell<Vec<(String, Value)>>,
    /// Every write asked for, by kind, taken or not.
    writes: RefCell<Vec<(String, Value)>>,
    reads: Cell<usize>,
    /// Loses the reply to each write numbered so, once taken.
    lose: RefCell<BTreeSet<usize>>,
    /// Refuses a new Open.
    full: Cell<bool>,
    /// Changes what a read gives.
    #[allow(clippy::type_complexity)]
    twist: RefCell<Option<Box<dyn Fn(&mut Held)>>>,
}

#[derive(Default)]
struct Kept {
    id: String,
    at: u64,
    held: Held,
    n: u64,
    chunks: BTreeMap<u64, String>,
}

impl Relay {
    fn due(&self) {
        let now = self.now.get();
        let mut t = self.transfer.borrow_mut();
        if t.as_ref().is_some_and(|t| now >= t.at + TRANSFER_MS) {
            *t = None;
        }
        self.ended
            .borrow_mut()
            .retain(|_, (at, _)| now < *at + TRANSFER_MS);
    }

    fn put(&self, id: &str, kind: &str, b: &Value) -> Result<(), Fail> {
        self.due();
        let text = |k: &str| b[k].as_str().map(str::to_string);
        let mut t = self.transfer.borrow_mut();
        let mut ended = self.ended.borrow_mut();
        let now = self.now.get();
        if kind == "end" {
            let (_, e) = ended.entry(id.into()).or_insert((now, Ended::default()));
            let mine = match b["side"].as_str() {
                Some("new") => &mut e.new,
                _ => &mut e.old,
            };
            mine.get_or_insert(text("record").unwrap());
            if t.as_ref().is_some_and(|t| t.id == id) {
                *t = None;
            }
            return Ok(());
        }
        if ended.contains_key(id) {
            return Err(Fail::Ended);
        }
        if kind == "open" {
            if t.as_ref().is_some_and(|t| t.id == id) {
                return Ok(());
            }
            if self.full.get() {
                return Err(Fail::TooMany);
            }
            if let Some(before) = t.take() {
                ended.insert(before.id, (now, Ended::default()));
            }
            *t = Some(Kept {
                id: id.into(),
                at: now,
                held: Held {
                    open: text("record"),
                    ..Held::default()
                },
                ..Kept::default()
            });
            return Ok(());
        }
        let Some(t) = t.as_mut().filter(|t| t.id == id) else {
            return Err(Fail::Gone);
        };
        let n = b["n"].as_u64().unwrap();
        let filed = |n| Filed {
            n,
            record: text("record").unwrap(),
        };
        match kind {
            "ask" if n > t.n => {
                t.n = n;
                t.held.ask = Some(filed(n));
                t.held.answer = None;
                t.chunks.clear();
            }
            "ask" if n == t.n && t.held.ask == Some(filed(n)) => {}
            _ if n != t.n || kind == "ask" => return Err(Fail::Stale),
            "answer" if t.held.answer.is_none() => t.held.answer = Some(filed(n)),
            "answer" if t.held.answer == Some(filed(n)) => {}
            "chunk" if t.held.answer.is_some() => {
                let place = b["place"].as_u64().unwrap();
                let data = text("data").unwrap();
                assert!(data.len() <= CHUNK_MAX && place < CHUNKS_MAX as u64);
                if *t.chunks.entry(place).or_insert(data.clone()) != data {
                    return Err(Fail::Stale);
                }
            }
            _ => return Err(Fail::Stale),
        }
        Ok(())
    }
}

/// One Mac's way to the relay.
struct Line<'a> {
    relay: &'a Relay,
    stopped: Cell<bool>,
    offline: Cell<bool>,
}

impl Wire for Line<'_> {
    fn stopped(&self) -> bool {
        self.stopped.get()
    }
    fn base(&self) -> String {
        "https://yoke.is".into()
    }
    fn read(&self, id: &str, after: u64, place: usize) -> Result<Held, Fail> {
        assert!(!self.stopped.get(), "read while everything is stopped");
        self.relay.reads.set(self.relay.reads.get() + 1);
        if self.offline.get() {
            return Err(Fail::Later);
        }
        self.relay.due();
        let t = self.relay.transfer.borrow();
        let mut held = Held::default();
        if let Some(t) = t.as_ref().filter(|t| t.id == id) {
            held.open = t.held.open.clone();
            if t.n > after {
                held.ask = t.held.ask.clone();
                held.answer = t.held.answer.clone();
                held.chunk = t.chunks.get(&(place as u64)).cloned();
            }
        }
        held.ended = self.relay.ended.borrow().get(id).map(|(_, e)| e.clone());
        if let Some(twist) = &*self.relay.twist.borrow() {
            twist(&mut held);
        }
        Ok(held)
    }
    fn write(&self, id: &str, kind: &str, body: Value) -> Result<(), Fail> {
        assert!(!self.stopped.get(), "wrote while everything is stopped");
        if self.offline.get() {
            return Err(Fail::Later);
        }
        if kind != "chunk" {
            assert!(body.to_string().len() <= 16 * 1024, "{kind} is over 16 KB");
        }
        let at = self.relay.writes.borrow().len();
        self.relay
            .writes
            .borrow_mut()
            .push((kind.into(), body.clone()));
        let put = self.relay.put(id, kind, &body);
        if put.is_ok() && self.relay.lose.borrow().contains(&at) {
            return Err(Fail::Later);
        }
        put
    }
    fn chain(&self, _: &str, room: &str) -> Result<Value, NoChain> {
        assert!(!self.stopped.get());
        if self.relay.not_in.borrow().contains(room) {
            return Err(NoChain::NotMember);
        }
        let until = self.relay.unread.borrow().get(room).copied();
        if self.offline.get() || until.is_some_and(|u| self.relay.now.get() < u) {
            return Err(NoChain::Later);
        }
        let rows = self.relay.chains.borrow().get(room).cloned();
        Ok(rows.unwrap_or_else(|| json!([])))
    }
    fn post(&self, _: &str, room: &str, row: Value) -> bool {
        assert!(!self.stopped.get());
        self.relay.posted.borrow_mut().push((room.into(), row));
        !self.offline.get()
    }
}

/// A migrated room Ann's old Mac is in, with an epoch for each of `epochs`.
struct Hosted {
    host: DeviceKey,
    h: HostChains,
    kc: Kc,
}

fn host_room(old: &DeviceKey, room: &str, epochs: u64) -> (Hosted, LinkedRoom) {
    let host = DeviceKey::random();
    let mut h = HostChains::new(room);
    let first = h
        .admit_device(&host, ANN, old.public(), "Ann's MacBook", 1)
        .unwrap();
    let pin = host.public().sign;
    let mut view = MemberView::pin(room, ANN, h.chain_of(ANN).unwrap(), &pin);
    view.apply(&first).unwrap();
    let mut held = LinkedRoom {
        relay: "https://yoke.is".into(),
        keys: DeviceKeys::new(room, ANN, &pin),
        view,
        chain: vec![first],
        waiting: vec![],
        add: None,
    };
    let hosted = Hosted {
        host,
        h,
        kc: Kc::default(),
    };
    for e in 0..epochs {
        hosted.key_change(old, &mut held, e);
    }
    (hosted, held)
}

impl Hosted {
    fn key_change(&self, old: &DeviceKey, held: &mut LinkedRoom, epoch: u64) {
        let key = RoomKey::random().at(epoch);
        let n = RoomNumbers::new(&self.kc);
        assert!((held.keys).announced(&self.h.announce(&self.host, &n, &key, 10).unwrap()));
        let rows = self.h.rows(&self.host, &n, &key).unwrap();
        held.keys.take_row(old, &held.view, &rows.rows[0]).unwrap();
    }
}

/// Ann's two Macs, the relay between them, and her rooms.
struct Macs<'a> {
    relay: &'a Relay,
    dir: tempfile::TempDir,
    old_key: DeviceKey,
    new_key: DeviceKey,
    old_line: Line<'a>,
    new_line: Line<'a>,
    old_rooms: LinkedRooms,
    new_rooms: LinkedRooms,
    old: OldMac,
    new: NewMac,
    old_count: Mismatches,
    new_count: Mismatches,
    hosted: BTreeMap<String, Hosted>,
}

fn show(new: &DeviceKey, old: &DeviceKey) -> (Shown, Shown) {
    let ctx = context(ANN);
    let (n, commit) = Newcomer::start(&ctx, new.public());
    let ok = Mismatches::default();
    let (a, answer) = Answerer::answer(&ctx, ANN, &commit, old.public(), &ok, START).unwrap();
    let (reveal, mine) = n.answered(&answer, ANN).unwrap();
    (mine, a.revealed(&reveal).unwrap())
}

fn name(i: usize) -> String {
    format!("room{i:03}")
}

impl<'a> Macs<'a> {
    fn new(relay: &'a Relay, rooms: usize) -> Macs<'a> {
        relay.now.set(START);
        let dir = tempfile::tempdir().unwrap();
        let (old_key, new_key) = (DeviceKey::random(), DeviceKey::random());
        let old_rooms = LinkedRooms::new(&dir.path().join("old"), ANN).unwrap();
        let new_rooms = LinkedRooms::new(&dir.path().join("new"), ANN).unwrap();
        let mut hosted = BTreeMap::new();
        for i in 0..rooms {
            let (h, held) = host_room(&old_key, &name(i), 2);
            old_rooms.save(&held).unwrap();
            hosted.insert(name(i), h);
        }
        let (mine, theirs) = show(&new_key, &old_key);
        let line = || Line {
            relay,
            stopped: Cell::new(false),
            offline: Cell::new(false),
        };
        Macs {
            relay,
            dir,
            old_line: line(),
            new_line: line(),
            old_rooms,
            new_rooms,
            old: OldMac::new(theirs, START),
            new: NewMac::new(mine, START),
            old_key,
            new_key,
            old_count: Mismatches::default(),
            new_count: Mismatches::default(),
            hosted,
        }
    }

    fn started(relay: &'a Relay, rooms: usize) -> Macs<'a> {
        let mut m = Macs::new(relay, rooms);
        assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
        assert!(m.on_new(|n, c| n.confirm(c)));
        m
    }

    /// Both show a new code, as after Link again.
    fn relink(&mut self) {
        let now = self.relay.now.get();
        let (mine, theirs) = show(&self.new_key, &self.old_key);
        self.old = OldMac::new(theirs, now);
        self.new = NewMac::new(mine, now);
        assert!(self.on_old(|o, c| o.confirm(c, "Ann's iMac")));
        assert!(self.on_new(|n, c| n.confirm(c)));
    }

    fn on_old<R>(&mut self, f: impl FnOnce(&mut OldMac, &mut Ctx) -> R) -> R {
        let mut c = Ctx {
            me: &self.old_key,
            wire: &self.old_line,
            rooms: &self.old_rooms,
            count: &mut self.old_count,
            now: self.relay.now.get(),
        };
        f(&mut self.old, &mut c)
    }

    fn on_new<R>(&mut self, f: impl FnOnce(&mut NewMac, &mut Ctx) -> R) -> R {
        let mut c = Ctx {
            me: &self.new_key,
            wire: &self.new_line,
            rooms: &self.new_rooms,
            count: &mut self.new_count,
            now: self.relay.now.get(),
        };
        f(&mut self.new, &mut c)
    }

    /// Both Macs tick each second for `ms`, or until `until`.
    fn run_until(&mut self, ms: u64, until: impl Fn(&Macs) -> bool) {
        let end = self.relay.now.get() + ms;
        while self.relay.now.get() < end {
            let (mut more, mut rounds) = (true, 0);
            while more {
                rounds += 1;
                assert!(rounds < 2_000, "the Macs never rest");
                more = self.on_old(|o, c| o.tick(c));
                more |= self.on_new(|n, c| n.tick(c));
                if until(self) {
                    return;
                }
            }
            self.pass(SEC);
        }
    }

    fn run(&mut self, ms: u64) {
        self.run_until(ms, |_| false);
    }

    fn pass(&self, ms: u64) {
        self.relay.now.set(self.relay.now.get() + ms);
    }

    fn new_view(&self) -> View {
        self.new.view(self.relay.now.get())
    }

    fn old_view(&self) -> View {
        self.old.view(self.relay.now.get())
    }

    fn state(&self, i: usize) -> State {
        self.new_view().rows[i].state
    }

    fn overs(&self) -> (Option<Over>, Option<Over>) {
        (self.new_view().over, self.old_view().over)
    }

    /// The epochs of a room the new Mac can read.
    fn copied(&self, i: usize) -> Option<LinkedRoom> {
        self.new_rooms.load(&name(i)).unwrap()
    }

    fn sent(&self, kind: &str) -> usize {
        let writes = self.relay.writes.borrow();
        writes.iter().filter(|(k, _)| k == kind).count()
    }

    fn old_held(&self, i: usize) -> LinkedRoom {
        self.old_rooms.load(&name(i)).unwrap().unwrap()
    }
}

const FINISHED: (Option<Over>, Option<Over>) = (Some(Over::Finished), Some(Over::Finished));

#[test]
fn every_project_is_copied_over_three_pages_and_both_macs_say_so() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 120);
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
    assert_eq!(m.new_view().copied, 120);
    assert_eq!(m.old_view().copied, 120);
    assert!(!m.new_view().link_again());
    let (old, new) = (m.old_held(119), m.copied(119).unwrap());
    assert_eq!(new.keys.current(), Some(1));
    let key = |k: &DeviceKeys| k.sealing().unwrap().encode();
    assert_eq!(key(&new.keys), key(&old.keys));
    let writes = relay.writes.borrow();
    let pages = writes.iter().filter(|(k, b)| {
        let ask: Option<Ask> = (k == "ask")
            .then(|| b["record"].as_str())
            .flatten()
            .map(|r| serde_json::from_slice(&B64.decode(r).unwrap()[64..]).unwrap());
        ask.is_some_and(|a| matches!(a.want, Want::Page(_)))
    });
    assert_eq!(pages.count(), 3);
    // Each project posts this Mac's addition for the host, and nothing else.
    let posted = relay.posted.borrow();
    assert_eq!(posted.len(), 120);
    assert_eq!(posted[0].1["device"], json!(m.new_key.id()));
    assert_eq!(posted[0].1["signer"], json!(m.old_key.id()));
    assert!(new.add.is_none());
    assert!(m.old.done() && m.new.done());
}

#[test]
fn the_host_countersigns_the_addition_the_new_mac_posts() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    m.run(MIN);
    let row = relay.posted.borrow()[0].1.clone();
    let body = B64.decode(row["statement"].as_str().unwrap()).unwrap();
    let s = Statement {
        body: serde_json::from_slice(&body).unwrap(),
        signer: crate::device::Signer::Device(row["signer"].as_str().unwrap().into()),
        sig: row["signature"].as_str().unwrap().into(),
    };
    let h = m.hosted.get_mut("room000").unwrap();
    h.h.accept(&h.host, s).unwrap();
    let trusted = h.h.trusted_devices();
    assert!(trusted.iter().any(|(_, d)| d.id() == m.new_key.id()));
}

#[test]
fn an_addition_the_relay_did_not_take_is_posted_again_at_the_next_connect() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    m.run_until(MIN, |m| m.sent("chunk") == 2);
    let c = |m: &Macs| m.copied(0).unwrap().add.is_some();
    // The import lands while the relay takes nothing more.
    let line = Line {
        relay: &relay,
        stopped: Cell::new(false),
        offline: Cell::new(true),
    };
    m.run(MIN);
    let mut held = m.copied(0).unwrap();
    held.add = Some(added_by(&m, &held));
    m.new_rooms.save(&held).unwrap();
    post_additions(&line, &m.new_rooms);
    assert!(c(&m));
    let before = relay.posted.borrow().len();
    post_additions(&m.new_line, &m.new_rooms);
    assert!(!c(&m));
    post_additions(&m.new_line, &m.new_rooms);
    assert_eq!(relay.posted.borrow().len(), before + 1);
}

fn added_by(m: &Macs, held: &LinkedRoom) -> Statement {
    let claim = Claim::Add {
        device: m.new_key.public(),
        name: "Ann's iMac".into(),
        added_at: START,
    };
    Statement::sign(&m.old_key, body(m, &m.old_key, held, claim))
}

/// `claim` for `by` to sign, under the admission the host has for it when it has one.
fn body(m: &Macs, by: &DeviceKey, held: &LinkedRoom, claim: Claim) -> Body {
    let known = m.hosted[&held.view.room].h.members[ANN]
        .devices
        .get(&by.id());
    Body {
        room: held.view.room.clone(),
        member: ANN.into(),
        chain: held.view.chain.clone(),
        admission: known.map(|r| r.admission.clone()).unwrap_or_default(),
        claim,
    }
}

#[test]
fn nothing_is_handed_over_on_one_macs_confirm() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    assert!(m.on_new(|n, c| n.confirm(c)));
    m.run(4 * MIN);
    assert!(relay.writes.borrow().is_empty());

    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    m.run(4 * MIN);
    assert_eq!((m.sent("open"), m.sent("ask"), m.sent("answer")), (1, 0, 0));
    assert!(m.copied(0).is_none());
}

#[test]
fn records_the_relay_signed_do_nothing() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    let own = DeviceKey::random();
    // For this very link, so only the signature is wrong.
    let (mine, theirs) = show(&m.new_key, &m.old_key);
    let names = Link::new(Side::New, mine.clone(), 0).names;
    (m.new, m.old) = (NewMac::new(mine, START), OldMac::new(theirs, START));
    assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    assert!(m.on_new(|n, c| n.confirm(c)));
    let room = name(0);
    let end = sign(
        &own,
        &End {
            names,
            finished: true,
            states: Some("d".into()),
        },
    );
    *relay.twist.borrow_mut() = Some(Box::new(move |h| {
        h.ended = Some(Ended {
            new: Some(end.clone()),
            old: Some(end.clone()),
        });
        h.answer = h.answer.take().map(|a| Filed {
            record: end.clone(),
            ..a
        });
        h.ask = h.ask.take().map(|a| Filed {
            record: end.clone(),
            ..a
        });
    }));
    m.run(3 * MIN);
    assert_eq!(m.overs(), (None, None));
    assert_eq!((m.old_view().copied, m.new_view().copied), (0, 0));
    assert!(m.new_rooms.load(&room).unwrap().is_none());
    assert_eq!(m.sent("answer"), 0);
}

#[test]
fn a_record_counts_only_as_its_own_kind_for_its_own_link_by_its_own_key() {
    let (new, old) = (DeviceKey::random(), DeviceKey::random());
    let (shown, _) = show(&new, &old);
    let names = Link::new(Side::New, shown, 0).names;
    let open = Open {
        names: names.clone(),
        pages: 1,
        projects: 1,
    };
    let record = sign(&old, &open);
    assert_eq!(read::<Open>(&record, &old.public(), &names), Some(open));
    assert!(read::<Open>(&record, &new.public(), &names).is_none());
    assert!(read::<End>(&record, &old.public(), &names).is_none());
    let (again, _) = show(&new, &old);
    let other = Link::new(Side::New, again, 0).names;
    assert_ne!(other.transfer, names.transfer);
    assert!(read::<Open>(&record, &old.public(), &other).is_none());
    // Same fields, another kind: only the prefix tells an ask from an answer.
    let prefixes = [Open::PREFIX, Ask::PREFIX, Answer::PREFIX, End::PREFIX];
    assert_eq!(BTreeSet::from(prefixes).len(), 4);
}

#[test]
fn a_full_list_of_states_fits_in_an_ask() {
    let (new, old) = (DeviceKey::random(), DeviceKey::random());
    let names = Link::new(Side::New, show(&new, &old).0, 0).names;
    let ask = Ask {
        names,
        n: u64::MAX,
        states: "w".repeat(PROJECTS_MAX),
        want: Want::Project(9_999),
    };
    let body = json!({ "n": ask.n, "record": sign(&new, &ask) });
    assert!(body.to_string().len() <= 16 * 1024);
}

#[test]
fn a_page_of_the_longest_entries_fits_in_one_chunk() {
    let e = Entry {
        room: "r".repeat(128),
        relay: "x".repeat(300),
    };
    let page = B64.encode(serde_json::to_vec(&vec![e; PAGE]).unwrap());
    assert!(page.len() <= CHUNK_MAX);
}

#[test]
fn more_projects_than_a_list_holds_are_refused() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 0);
    let dir = m.dir.path().join("old/linked-rooms").join(ANN);
    std::fs::create_dir_all(&dir).unwrap();
    for i in 0..PROJECTS_MAX + 1 {
        std::fs::write(dir.join(format!("r{i}.json")), "").unwrap();
    }
    assert!(!m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    assert_eq!(m.old_view().over, Some(Over::TooManyProjects));
    assert!(!m.old_view().link_again() && !m.old_view().list_failed);
    std::fs::remove_file(dir.join("r0.json")).unwrap();
    m.relink();
    assert_eq!(m.old_view().rows.len(), 10_000);
}

#[test]
fn a_thousand_epochs_copy_and_one_too_big_is_said_not_cut() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    let (_, big) = host_room(&m.old_key, "room001", 1_000);
    m.old_rooms.save(&big).unwrap();
    let (_, mut huge) = host_room(&m.old_key, "room002", 1);
    let c = huge.chain[0].clone();
    huge.chain = vec![c; 4_000];
    m.old_rooms.save(&huge).unwrap();
    m.relink();
    m.run(2 * MIN);
    assert_eq!(m.state(1), State::Copied);
    assert_eq!(m.copied(1).unwrap().keys.current(), Some(999));
    assert_eq!(m.state(2), State::AskHost);
    assert!(m.copied(2).is_none());
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_changed_missing_repeated_or_swapped_chunk_keeps_nothing() {
    let twists: [fn(&mut Held); 4] = [
        // One character changed.
        |h| {
            if let Some(c) = &mut h.chunk {
                let last = if c.pop() == Some('A') { 'B' } else { 'A' };
                c.push(last);
            }
        },
        // Never there.
        |h| h.chunk = None,
        // Sent twice over.
        |h| h.chunk = h.chunk.take().map(|c| c.repeat(2)),
        // Its two halves swapped.
        |h| {
            h.chunk = h.chunk.take().map(|c| {
                let (a, b) = c.split_at(c.len() / 2);
                format!("{b}{a}")
            })
        },
    ];
    for (i, twist) in twists.into_iter().enumerate() {
        let relay = Relay::default();
        let mut m = Macs::started(&relay, 2);
        m.run_until(MIN, |m| m.new_view().rows[0].state == State::Copying);
        *relay.twist.borrow_mut() = Some(Box::new(twist));
        m.run(4 * MIN);
        assert_eq!(
            (m.state(0), m.state(1)),
            (State::Failed, State::Failed),
            "{i}"
        );
        assert!(m.new_rooms.ids().unwrap().is_empty(), "{i}");
        assert_eq!(m.new_view().over, None);
        *relay.twist.borrow_mut() = None;
        m.on_new(|n, _| n.try_again(0));
        m.run(10 * SEC);
        assert_eq!(
            (m.state(0), m.state(1)),
            (State::Copied, State::Failed),
            "{i}"
        );
        m.on_new(|n, _| n.try_again(1));
        m.run(10 * SEC);
        assert_eq!(m.overs(), FINISHED, "{i}");
    }
}

#[test]
fn chunks_of_an_earlier_try_or_out_of_place_are_dropped() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 0);
    let (_, big) = host_room(&m.old_key, "room000", 120);
    m.old_rooms.save(&big).unwrap();
    m.relink();
    m.run_until(MIN, |m| {
        let rows = m.new_view().rows;
        rows.first().is_some_and(|r| r.state == State::Copying)
    });
    // The new Mac sees no chunk until both are there, then the second one in every place, in this
    // try and the ones after.
    *relay.twist.borrow_mut() = Some(Box::new(|h| h.chunk = None));
    let second = std::rc::Rc::new(RefCell::new(None::<String>));
    let seen = second.clone();
    m.run_until(20 * SEC, |m| {
        let writes = m.relay.writes.borrow();
        let c = (writes.iter()).find(|(k, b)| k == "chunk" && b["place"] == 1);
        *seen.borrow_mut() = c.and_then(|(_, b)| b["data"].as_str().map(str::to_string));
        seen.borrow().is_some()
    });
    assert!(second.borrow().is_some());
    let kept = second.clone();
    *relay.twist.borrow_mut() = Some(Box::new(move |h| {
        if h.chunk.is_some() {
            h.chunk = kept.borrow().clone();
        }
    }));
    m.run(4 * MIN);
    assert_eq!(m.state(0), State::Failed);
    assert!(m.copied(0).is_none());
}

#[test]
fn a_whole_signed_hand_over_of_another_room_is_not_kept() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 2);
    let (mine, theirs) = show(&m.new_key, &m.old_key);
    let names = Link::new(Side::Old, theirs.clone(), START).names;
    let to = theirs.clone().confirmed(&m.old_count, START).unwrap();
    m.new = NewMac::new(mine, START);
    m.old = OldMac::new(theirs, START);
    assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    assert!(m.on_new(|n, c| n.confirm(c)));
    m.run_until(MIN, |m| m.sent("ask") == 2);
    // The first project's answer holds the second one's hand-over, all of it by the old Mac's key.
    let held = m.old_held(1);
    let room = super::super::Held {
        view: &held.view,
        keys: &held.keys,
        chain: &held.chain,
        waiting: &[],
        hosted: false,
    };
    let h = super::super::HandOver::make(&m.old_key, &to, room, "Ann's iMac", START).unwrap();
    let text = wired(&h);
    let given = Given::Content {
        length: text.len(),
        chunks: 1,
        sha256: sha256(&text),
    };
    let answer = Answer {
        names,
        n: 2,
        want: Want::Project(0),
        given,
    };
    let record = sign(&m.old_key, &answer);
    *relay.twist.borrow_mut() = Some(Box::new(move |h| {
        if h.answer.is_some() {
            h.answer = Some(Filed {
                n: 2,
                record: record.clone(),
            });
            h.chunk = Some(text.clone());
        }
    }));
    m.run_until(MIN, |m| m.state(0) != State::Copying);
    assert_eq!(m.state(0), State::AskHost);
    assert!(m.new_rooms.ids().unwrap().is_empty());
}

#[test]
fn an_import_while_an_addition_is_posted_is_not_undone() {
    /// Its post takes as long as an import does.
    struct Slow<'a>(&'a LinkedRooms, LinkedRoom);
    impl Wire for Slow<'_> {
        fn stopped(&self) -> bool {
            false
        }
        fn base(&self) -> String {
            String::new()
        }
        fn read(&self, _: &str, _: u64, _: usize) -> Result<Held, Fail> {
            Err(Fail::Later)
        }
        fn write(&self, _: &str, _: &str, _: Value) -> Result<(), Fail> {
            Err(Fail::Later)
        }
        fn chain(&self, _: &str, _: &str) -> Result<Value, NoChain> {
            Err(NoChain::Later)
        }
        fn post(&self, _: &str, _: &str, _: Value) -> bool {
            self.0.save(&self.1).unwrap();
            true
        }
    }
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    m.run(MIN);
    let mut before = m.copied(0).unwrap();
    before.add = Some(added_by(&m, &before));
    m.new_rooms.save(&before).unwrap();
    let mut old = m.old_held(0);
    m.hosted["room000"].key_change(&m.old_key, &mut old, 2);
    let mut newer = before.clone();
    newer.keys.add_missing(&old.keys);
    // The same addition is settled, and a later one still to post isn't.
    let later = LinkedRoom {
        add: Some(added_by(&m, &before)),
        ..newer.clone()
    };
    let mut other = added_by(&m, &before);
    other.sig = "another".into();
    let unposted = LinkedRoom {
        add: Some(other),
        ..newer
    };
    for (import, settled) in [(later, true), (unposted, false)] {
        m.new_rooms.save(&before).unwrap();
        post_additions(&Slow(&m.new_rooms, import), &m.new_rooms);
        let got = m.copied(0).unwrap();
        assert_eq!(got.keys.current(), Some(2));
        assert_eq!(got.add.is_none(), settled);
    }
}

#[test]
fn a_confirm_that_is_refused_is_not_a_mismatch() {
    struct Unread(u32);
    impl Count for Unread {
        fn closed_until(&self, _: &str, _: u64) -> Result<Option<u64>, Refused> {
            Err(Refused::Unreadable)
        }
        fn note(&mut self, _: &str, _: u64) -> Result<(), Refused> {
            self.0 += 1;
            Ok(())
        }
    }
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    let mut count = Unread(0);
    let mut c = Ctx {
        me: &m.new_key,
        wire: &m.new_line,
        rooms: &m.new_rooms,
        count: &mut count,
        now: START,
    };
    assert!(!m.new.confirm(&mut c));
    let over = m.new.view(START).over;
    assert_eq!(over, Some(Over::Refused(Refused::Unreadable)));
    assert_eq!(count.0, 0);
}

#[test]
fn a_link_that_ended_before_its_list_offers_another() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    assert!(!m.new_view().link_again() && !m.old_view().link_again());
    m.on_new(|n, c| n.cancel(c));
    m.run(2 * SEC);
    assert!(m.new_view().link_again() && m.old_view().link_again());
    // No list was asked for, so none failed.
    assert!(!m.new_view().list_failed && !m.old_view().list_failed);
}

#[test]
fn a_key_is_added_only_for_the_epoch_as_it_was_announced_here() {
    let old = DeviceKey::random();
    let (h, held) = host_room(&old, "room000", 1);
    let (mut mine, mut theirs) = (held.clone(), held);
    // The host announced two different keys for one epoch.
    h.key_change(&old, &mut theirs, 1);
    let key = RoomKey::random().at(1);
    let n = RoomNumbers::new(&h.kc);
    assert!((mine.keys).announced(&h.h.announce(&h.host, &n, &key, 10).unwrap()));
    mine.keys.add_missing(&theirs.keys);
    assert_eq!(mine.keys.current(), Some(0));
    assert!(mine.keys.waiting());
    h.key_change(&old, &mut theirs, 2);
    mine.keys.add_missing(&theirs.keys);
    assert_eq!(mine.keys.current(), Some(2));
}

#[test]
fn try_again_allows_three_tries_whatever_failed_before() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    let dir = m.dir.path().join("new/linked-rooms").join(ANN);
    std::fs::create_dir_all(dir.join("room000.tmp")).unwrap();
    // Two tries fail, and the third can't be saved.
    relay.unread.borrow_mut().insert(name(0), START + 15 * SEC);
    m.run(MIN);
    assert_eq!(m.state(0), State::Unsaved);
    std::fs::remove_dir(dir.join("room000.tmp")).unwrap();
    let now = relay.now.get();
    relay.unread.borrow_mut().insert(name(0), now + 15 * SEC);
    m.on_new(|n, _| n.try_again(0));
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_replayed_ask_or_answer_does_nothing() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 2);
    m.run_until(MIN, |m| m.sent("ask") == 2);
    let first = |kind: &str| {
        let writes = relay.writes.borrow();
        let (_, b) = writes.iter().find(|(k, _)| k == kind).unwrap();
        b["record"].as_str().unwrap().to_string()
    };
    let (ask, answer) = (first("ask"), first("answer"));
    let sent = m.sent("answer");
    // Each filed under the current number.
    *relay.twist.borrow_mut() = Some(Box::new(move |h| {
        h.ask = Some(Filed {
            n: 9,
            record: ask.clone(),
        });
        h.answer = Some(Filed {
            n: 9,
            record: answer.clone(),
        });
    }));
    m.run(2 * MIN);
    assert_eq!(m.sent("answer"), sent);
    assert_eq!(m.state(0), State::Copying);
    *relay.twist.borrow_mut() = None;
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_project_whose_file_cannot_be_read_stays_in_the_list() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    // The old Mac's file for a second room is the first one's.
    let dir = m.dir.path().join("old/linked-rooms").join(ANN);
    m.relink();
    m.run(MIN);
    let first = m.copied(0).unwrap();
    std::fs::copy(dir.join("room000.json"), dir.join("room001.json")).unwrap();
    assert!(m.old_rooms.load("room001").is_err());
    m.relink();
    m.run(2 * MIN);
    assert_eq!((m.state(0), m.state(1)), (State::Held, State::Failed));
    assert_eq!(m.copied(0).unwrap(), first);
    assert!(m.copied(1).is_none());
}

#[test]
fn a_failed_write_keeps_nothing_of_that_project_and_says_so() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 2);
    // A folder where the first project's file is written.
    let dir = m.dir.path().join("new/linked-rooms").join(ANN);
    std::fs::create_dir_all(dir.join("room000.tmp")).unwrap();
    m.run(MIN);
    assert_eq!((m.state(0), m.state(1)), (State::Unsaved, State::Copied));
    assert_eq!(m.new_rooms.ids().unwrap(), ["room001"]);
    assert_eq!(m.old_view().rows[0].state, State::Unsaved);
    assert_eq!(m.new_view().over, None);
    std::fs::remove_dir(dir.join("room000.tmp")).unwrap();
    m.on_new(|n, _| n.try_again(0));
    m.run(10 * SEC);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_chain_read_that_fails_is_tried_three_times_and_the_next_project_goes_on() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 2);
    relay.unread.borrow_mut().insert(name(0), START + 15 * SEC);
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
    assert_eq!(m.new_view().copied, 2);

    let relay = Relay::default();
    let mut m = Macs::started(&relay, 2);
    relay.unread.borrow_mut().insert(name(0), START + 60 * MIN);
    m.run(MIN);
    assert_eq!((m.state(0), m.state(1)), (State::Failed, State::Copied));
    // Two pauses of 10 s, then on.
    assert_eq!(m.old_view().rows[0].state, State::Failed);
    relay.unread.borrow_mut().clear();
    m.on_new(|n, _| n.try_again(0));
    m.run(10 * SEC);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_key_change_between_two_tries_is_in_the_second_hand_over() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    relay.unread.borrow_mut().insert(name(0), START + 5 * SEC);
    m.run(3 * SEC);
    assert_eq!(m.state(0), State::Waiting);
    let mut held = m.old_held(0);
    m.hosted["room000"].key_change(&m.old_key, &mut held, 2);
    m.old_rooms.save(&held).unwrap();
    m.run(MIN);
    assert_eq!(m.copied(0).unwrap().keys.current(), Some(2));
}

fn revoke(m: &Macs, by: &DeviceKey, held: &LinkedRoom, target: &str) -> Statement {
    let claim = Claim::Revoke {
        target: target.into(),
        keep: vec![],
        listed: vec![],
        at: START,
    };
    Statement::sign(by, body(m, by, held, claim))
}

fn wired(v: &impl Serialize) -> String {
    B64.encode(serde_json::to_vec(v).unwrap())
}

fn chain_row(device: &str, revoked: Value, pending: Value) -> Value {
    json!([{
        "member": ANN, "device": device, "statement": "e30", "signature": "e30", "signer": "e30",
        "revoked": revoked, "pending": pending, "host": true, "created": 1,
    }])
}

/// The outcome of a link of one room whose chain the relay gives as `rows` says.
fn with_chain(rows: impl Fn(&mut Macs, &LinkedRoom, &str) -> Value) -> (State, bool) {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    let (held, new) = (m.old_held(0), m.new_key.id());
    let rows = rows(&mut m, &held, &new);
    relay.chains.borrow_mut().insert(name(0), rows);
    m.run(MIN);
    (m.state(0), m.copied(0).is_some())
}

#[test]
fn a_revoked_new_mac_gets_no_hand_over() {
    let removed = (State::Removed, false);
    // Waiting for the host, signed by a device the chain trusts.
    let waiting = with_chain(|m, held, new| {
        let s = revoke(m, &m.old_key, held, new);
        chain_row(new, Value::Null, json!([wired(&s)]))
    });
    assert_eq!(waiting, removed);
    // The host's own, countersigned.
    let confirmed = with_chain(|m, held, new| {
        let add = added_by(m, held);
        let s = revoke(m, &m.old_key, held, new);
        let h = m.hosted.get_mut("room000").unwrap();
        h.h.accept(&h.host, add).unwrap();
        let asked = h.h.accept(&h.host, s.clone()).unwrap();
        assert!(matches!(
            asked,
            crate::device::Accepted::NeedsConfirmation(_)
        ));
        let yes = Some(crate::device::Confirmation::default());
        match h.h.countersign_revocation(&h.host, &s, yes).unwrap() {
            crate::device::Accepted::Countersigned(c) => {
                chain_row(new, json!(wired(&c)), json!([]))
            }
            other => panic!("not countersigned: {other:?}"),
        }
    });
    assert_eq!(confirmed, removed);
}

#[test]
fn a_revocation_the_old_mac_already_holds_counts_too() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    let mut held = m.old_held(0);
    let s = revoke(&m, &m.old_key, &held, &m.new_key.id());
    assert!(held.view.note_revocation(&s));
    held.waiting.push(s);
    m.old_rooms.save(&held).unwrap();
    m.run(MIN);
    assert_eq!(m.state(0), State::Removed);
}

#[test]
fn a_removal_of_the_new_mac_counts_whatever_removal_of_its_signer_waits_too() {
    /// The outcome with the new Mac and a third one trusted, and the statements `picks` waiting.
    fn waiting(before: &[usize], picks: &[usize]) -> (State, bool) {
        with_chain(|m, held, new| {
            let third = DeviceKey::random();
            let mut rows = Vec::new();
            for device in [m.new_key.public(), third.public()] {
                let add = Claim::Add {
                    device: device.clone(),
                    name: "Ann's".into(),
                    added_at: START,
                };
                let add = Statement::sign(&m.old_key, body(m, &m.old_key, held, add));
                let h = m.hosted.get_mut("room000").unwrap();
                let counted = match h.h.accept(&h.host, add).unwrap() {
                    crate::device::Accepted::Countersigned(c) => c,
                    _ => panic!("an addition by a trusted device is countersigned"),
                };
                rows.push(json!({
                    "member": ANN, "device": device.id(),
                    "statement": B64.encode(serde_json::to_vec(&counted.body).unwrap()),
                    "signature": counted.sig, "signer": counted.body.host,
                    "revoked": null, "pending": [], "host": true, "created": 1,
                }));
            }
            let each = [
                wired(&revoke(m, &m.new_key, held, &third.id())),
                wired(&revoke(m, &third, held, new)),
                wired(&revoke(m, &m.new_key, held, &m.old_key.id())),
                wired(&revoke(m, &m.old_key, held, new)),
            ];
            let with = |picks: &[usize]| {
                let mut rows = rows.clone();
                rows[0]["pending"] = picks.iter().map(|i| json!(each[*i])).collect();
                json!(rows)
            };
            if !before.is_empty() {
                let heard = m.old_rooms.heard(&name(0), &with(before), new).unwrap();
                assert!(heard.unwrap().view.refuses(&third.id()));
            }
            with(picks)
        })
    }
    let removed = (State::Removed, false);
    assert_eq!(waiting(&[], &[0, 1]), removed);
    assert_eq!(waiting(&[], &[1, 0]), removed);
    // The old Mac learned of the signer's removal at an earlier read.
    assert_eq!(waiting(&[0], &[0, 1]), removed);
    // The two Macs of the link remove each other.
    assert_eq!(waiting(&[], &[2, 3]), removed);
    // Only the other Mac is being removed.
    assert_eq!(waiting(&[], &[0]), (State::Copied, true));
}

#[test]
fn a_code_for_one_person_is_not_confirmed_or_kept_for_another() {
    let bob =
        |m: &Macs, side: &str| LinkedRooms::new(&m.dir.path().join(side), "user_bob").unwrap();
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    (m.old_rooms, m.new_rooms) = (bob(&m, "old"), bob(&m, "new"));
    assert!(!m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    assert!(!m.on_new(|n, c| n.confirm(c)));
    let cancelled = Some(Over::Cancelled);
    assert_eq!(m.overs(), (cancelled.clone(), cancelled.clone()));
    m.run(MIN);
    assert!(relay.writes.borrow().is_empty());

    // The account changed while a project was being copied, on either Mac.
    for side in ["new", "old"] {
        let relay = Relay::default();
        let mut m = Macs::started(&relay, 1);
        m.run_until(MIN, |m| {
            m.new_view().rows.iter().any(|r| r.chunks.is_some())
        });
        assert_eq!(m.state(0), State::Copying);
        let sent = relay.writes.borrow().len();
        if side == "new" {
            m.new_rooms = bob(&m, side);
            m.on_new(|n, c| n.tick(c));
            assert_eq!(m.overs(), (cancelled.clone(), None));
        } else {
            m.old_rooms = bob(&m, side);
            m.on_old(|o, c| o.tick(c));
            assert_eq!(m.overs(), (None, cancelled.clone()));
        }
        let changed = if side == "new" {
            m.new_view()
        } else {
            m.old_view()
        };
        assert_eq!(
            (changed.rows[0].state, changed.rows[0].chunks),
            (State::Waiting, None)
        );
        assert_eq!(
            relay.writes.borrow().len(),
            sent,
            "nothing goes under the other account"
        );
        assert!(m.new_rooms.ids().unwrap().is_empty());
    }
}

#[test]
fn an_end_still_to_send_goes_only_under_its_own_account() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    m.new_line.offline.set(true);
    m.on_new(|n, c| n.mismatch(c));
    m.on_new(|n, c| n.tick(c));
    assert!(!m.new.done());
    m.new_line.offline.set(false);
    m.new_rooms = LinkedRooms::new(&m.dir.path().join("new"), "user_bob").unwrap();
    m.on_new(|n, c| n.tick(c));
    assert!(m.new.done());
    assert_eq!(m.sent("end"), 0);
    assert_eq!(m.overs().0, Some(Over::Mismatch));

    // The same on the old Mac.
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    m.old_line.offline.set(true);
    m.on_old(|o, c| o.mismatch(c));
    m.on_old(|o, c| o.tick(c));
    assert!(!m.old.done());
    m.old_line.offline.set(false);
    m.old_rooms = LinkedRooms::new(&m.dir.path().join("old"), "user_bob").unwrap();
    m.on_old(|o, c| o.tick(c));
    assert!(m.old.done());
    assert_eq!(m.sent("end"), 0);
    assert_eq!(m.overs().1, Some(Over::Mismatch));
}

#[test]
fn another_persons_hand_over_is_not_kept() {
    let relay = Relay::default();
    let m = Macs::started(&relay, 1);
    let held = m.old_held(0);
    let opened = Opened {
        statement: added_by(&m, &held),
        view: held.view,
        keys: held.keys,
        chain: held.chain,
        waiting: held.waiting,
    };
    let bob = LinkedRooms::new(&m.dir.path().join("new"), "user_bob").unwrap();
    let (old, me) = (m.old_key.id(), m.new_key.id());
    let kept = bob.keep("https://yoke.is", opened, &old, &me);
    assert_eq!(kept, Err(NotKept::Differs));
    assert!(bob.ids().unwrap().is_empty());
}

#[test]
fn a_revocation_that_does_not_check_out_changes_nothing() {
    let copied = (State::Copied, true);
    let forged = with_chain(|m, held, new| {
        let s = revoke(m, &DeviceKey::random(), held, new);
        chain_row(new, json!(wired(&s)), json!([wired(&s)]))
    });
    assert_eq!(forged, copied);
    let earlier = with_chain(|m, held, new| {
        let mut before = held.clone();
        before.view.chain = "an earlier chain".into();
        let s = revoke(m, &m.old_key, &before, new);
        chain_row(new, json!(wired(&s)), json!([wired(&s)]))
    });
    assert_eq!(earlier, copied);
    let bare = with_chain(|_, _, new| chain_row(new, json!("AAAA"), json!([])));
    assert_eq!(bare, copied);
}

#[test]
fn the_new_mac_learns_of_a_revocation_that_waits() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    let lost = DeviceKey::random();
    let held = m.old_held(0);
    let add = Statement::sign(
        &m.old_key,
        body(
            &m,
            &m.old_key,
            &held,
            Claim::Add {
                device: lost.public(),
                name: "Lost".into(),
                added_at: START,
            },
        ),
    );
    let h = m.hosted.get_mut("room000").unwrap();
    let counted = match h.h.accept(&h.host, add).unwrap() {
        crate::device::Accepted::Countersigned(c) => c,
        _ => panic!("an addition by a trusted device is countersigned"),
    };
    let s = revoke(&m, &m.old_key, &held, &lost.id());
    let rows = json!([{
        "member": ANN, "device": lost.id(),
        "statement": B64.encode(serde_json::to_vec(&counted.body).unwrap()),
        "signature": counted.sig, "signer": counted.body.host,
        "revoked": null, "pending": [wired(&s)], "host": true, "created": 1,
    }]);
    relay.chains.borrow_mut().insert(name(0), rows);
    m.run(MIN);
    let got = m.copied(0).unwrap();
    assert!(got.view.trusts(&lost.id()) && got.view.refuses(&lost.id()));
    assert_eq!(got.waiting, [s]);
    assert_eq!(m.old_held(0).waiting, got.waiting);
}

/// The countersigned addition of `d` as the host's row of the chain, with `pending` waiting on it.
fn host_row(d: &DevicePublic, c: &Countersign, pending: &[&Statement]) -> Value {
    json!({
        "member": ANN, "device": d.id(),
        "statement": B64.encode(serde_json::to_vec(&c.body).unwrap()),
        "signature": c.sig, "signer": c.body.host, "revoked": null,
        "pending": pending.iter().map(wired).collect::<Vec<_>>(),
        "host": true, "created": 1,
    })
}

#[test]
fn a_removal_that_waits_counts_in_a_hand_over_after_its_signer_left_and_came_back() {
    // What waits is the removal of the Mac being linked, then of another one.
    // The old Mac hears of it all at once, or had heard of its signer's removal before.
    for (of_new, heard) in [(true, false), (false, false), (true, true), (false, true)] {
        let relay = Relay::default();
        let mut m = Macs::started(&relay, 1);
        let held = m.old_held(0);
        let b = DeviceKey::random();
        let host_adds = |m: &mut Macs, d: &DevicePublic, now: u64| {
            let h = m.hosted.get_mut("room000").unwrap();
            h.h.admit_device(&h.host, ANN, d.clone(), "Ann's", now)
                .unwrap()
        };
        let first = host_adds(&mut m, &b.public(), 1);
        let target = if of_new {
            m.new_key.public()
        } else {
            DeviceKey::random().public()
        };
        let added = host_adds(&mut m, &target, 2);
        let waits = revoke(&m, &b, &held, &target.id());
        let h = m.hosted.get_mut("room000").unwrap();
        h.h.accept(&h.host, waits.clone()).unwrap();
        let gone = h.h.host_revoke(&h.host, ANN, &b.id(), vec![], 3).unwrap();
        if heard {
            let mut row = host_row(&b.public(), &first, &[]);
            row["revoked"] = json!(wired(&gone));
            let new = m.new_key.id();
            let got = m.old_rooms.heard(&name(0), &json!([row]), &new).unwrap();
            assert!(got.unwrap().view.refuses(&b.id()));
        }
        let back = host_adds(&mut m, &b.public(), 4);
        let rows = json!([
            host_row(&target, &added, &[&waits]),
            host_row(&b.public(), &back, &[])
        ]);
        relay.chains.borrow_mut().insert(name(0), rows);
        m.run(MIN);
        if of_new {
            assert_eq!((m.state(0), m.copied(0).is_some()), (State::Removed, false));
        } else {
            let got = m.copied(0).unwrap();
            assert!(got.view.refuses(&target.id()));
            assert_eq!(got.waiting, [waits]);
        }
    }
}

#[test]
fn someone_the_relay_says_is_not_in_the_room_is_told_so() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 2);
    relay.not_in.borrow_mut().insert(name(0));
    m.run(MIN);
    assert_eq!((m.state(0), m.state(1)), (State::NotMember, State::Copied));
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_room_on_a_server_this_mac_does_not_use_is_never_asked_for() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    let mut held = m.old_held(0);
    held.relay = "https://elsewhere.example".into();
    m.old_rooms.save(&held).unwrap();
    m.relink();
    m.run(MIN);
    assert_eq!(m.state(0), State::OtherServer);
    assert_eq!(m.sent("answer"), 1);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn the_link_finishes_with_any_one_reply_lost() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 2);
    m.run(MIN);
    let writes = relay.writes.borrow().len();
    assert!(writes > 10);
    for lost in 0..writes {
        let relay = Relay::default();
        relay.lose.borrow_mut().insert(lost);
        let mut m = Macs::started(&relay, 2);
        m.run(MIN);
        assert_eq!(m.overs(), FINISHED, "with the reply to write {lost} lost");
        assert_eq!(m.new_view().copied, 2);
        assert!(m.old.done() && m.new.done());
    }
}

#[test]
fn a_silent_old_mac_uses_no_try() {
    for by_stop in [true, false] {
        let relay = Relay::default();
        let mut m = Macs::started(&relay, 3);
        m.run_until(MIN, |m| m.new_view().copied == 1);
        let gone = |m: &Macs, on: bool| match by_stop {
            true => m.old_line.stopped.set(on),
            false => m.old_line.offline.set(on),
        };
        gone(&m, true);
        m.run(10 * MIN);
        assert!(m.new_view().waiting);
        let left = [m.state(1), m.state(2)];
        assert!(!left.contains(&State::Failed), "{left:?}");
        gone(&m, false);
        m.run(MIN);
        assert_eq!(m.overs(), FINISHED);
    }
}

#[test]
fn an_expired_transfer_keeps_what_was_copied_and_another_link_copies_the_rest() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 4);
    let (_, big) = host_room(&m.old_key, "room002", 120);
    m.old_rooms.save(&big).unwrap();
    let (_, last) = host_room(&m.old_key, "room004", 2);
    m.old_rooms.save(&last).unwrap();
    m.relink();
    m.run_until(MIN, |m| {
        m.new_view()
            .rows
            .get(2)
            .and_then(|r| r.chunks)
            .is_some_and(|(n, _)| n == 1)
    });
    m.old_line.offline.set(true);
    m.new_line.offline.set(true);
    m.pass(30 * MIN);
    m.old_line.offline.set(false);
    m.new_line.offline.set(false);
    m.run(5 * SEC);
    assert_eq!(m.overs(), (Some(Over::Expired), Some(Over::Expired)));
    assert_eq!((m.new_view().copied, m.old_view().copied), (2, 2));
    assert!(m.new_view().link_again() && m.old_view().link_again());
    assert_eq!(m.new_rooms.ids().unwrap(), ["room000", "room001"]);
    let before = m.sent("answer");
    m.relink();
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
    assert_eq!(m.new_view().copied, 3);
    assert_eq!(m.state(0), State::Held);
    // The page, then the three.
    assert_eq!(m.sent("answer"), before + 4);
}

#[test]
fn cancelling_on_either_mac_stops_the_other_whoever_has_confirmed() {
    for confirmed in 0..4 {
        for new_cancels in [true, false] {
            let relay = Relay::default();
            let mut m = Macs::new(&relay, 3);
            if confirmed & 1 != 0 {
                assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
            }
            if confirmed & 2 != 0 {
                assert!(m.on_new(|n, c| n.confirm(c)));
            }
            m.run_until(2 * SEC, |m| confirmed == 3 && m.new_view().copied == 1);
            if new_cancels {
                m.on_new(|n, c| n.cancel(c));
            } else {
                m.on_old(|o, c| o.cancel(c));
            }
            m.run(3 * SEC);
            let (new, old) = m.overs();
            let (by, other) = if new_cancels { (new, old) } else { (old, new) };
            assert_eq!((by, other), (Some(Over::Cancelled), Some(Over::ByOther)));
            let sent = relay.writes.borrow().len();
            let copied = m.new_rooms.ids().unwrap();
            assert!(!m.on_old(|o, c| o.confirm(c, "x")) && !m.on_new(|n, c| n.confirm(c)));
            m.run(MIN);
            assert_eq!(
                relay.writes.borrow().len(),
                sent,
                "{confirmed} {new_cancels}"
            );
            assert_eq!(m.new_rooms.ids().unwrap(), copied);
            // A new link works at once.
            m.relink();
            m.run(MIN);
            assert_eq!(m.overs(), FINISHED);
        }
    }
}

#[test]
fn a_cancel_that_lands_between_a_read_and_a_write_is_still_the_other_macs() {
    for new_cancels in [true, false] {
        let relay = Relay::default();
        let mut m = Macs::started(&relay, 3);
        m.run_until(MIN, |m| m.new_view().copied == 1);
        // The other Mac's last read came before the End.
        let id = relay.transfer.borrow().as_ref().unwrap().id.clone();
        let stale = |m: &Macs| {
            let l = if new_cancels {
                &m.old_line
            } else {
                &m.new_line
            };
            l.read(&id, 0, 0).unwrap()
        };
        let before = stale(&m);
        if new_cancels {
            m.on_new(|n, c| n.cancel(c));
            m.on_new(|n, c| n.tick(c));
        } else {
            m.on_old(|o, c| o.cancel(c));
            m.on_old(|o, c| o.tick(c));
        }
        *relay.twist.borrow_mut() = Some(Box::new(move |h| *h = before.clone()));
        if new_cancels {
            m.on_old(|o, c| o.tick(c));
            m.on_old(|o, c| o.tick(c));
        } else {
            m.on_new(|n, c| n.tick(c));
            m.on_new(|n, c| n.tick(c));
        }
        *relay.twist.borrow_mut() = None;
        m.run(2 * SEC);
        let (new, old) = m.overs();
        let other = if new_cancels { old } else { new };
        assert_eq!(other, Some(Over::ByOther), "{new_cancels}");
    }
}

#[test]
fn a_code_nobody_confirmed_counts_as_a_mismatch_however_its_link_ended() {
    let closed = |c: &Mismatches, now| c.closed_until(ANN, now).unwrap().is_some();
    let ends: [fn(&mut Macs); 4] = [
        |m| m.on_new(|n, c| n.cancel(c)),
        |m| m.on_new(|n, c| n.mismatch(c)),
        |m| m.run(5 * MIN + SEC),
        // The other side ends it, as a relay in the way would.
        |m| {
            m.on_old(|o, c| o.cancel(c));
            m.run(SEC);
        },
    ];
    for end in ends {
        let relay = Relay::default();
        let mut m = Macs::new(&relay, 1);
        for i in 0..3 {
            assert!(!closed(&m.new_count, relay.now.get()), "{i}");
            let (mine, theirs) = show(&m.new_key, &m.old_key);
            m.new = NewMac::new(mine, relay.now.get());
            m.old = OldMac::new(theirs, relay.now.get());
            end(&mut m);
        }
        assert!(closed(&m.new_count, relay.now.get()));
    }
}

#[test]
fn the_two_confirms_can_come_four_minutes_apart() {
    for new_first in [true, false] {
        let relay = Relay::default();
        let mut m = Macs::new(&relay, 2);
        if new_first {
            assert!(m.on_new(|n, c| n.confirm(c)));
        } else {
            assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
        }
        m.run(4 * MIN);
        if new_first {
            assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
        } else {
            assert!(m.on_new(|n, c| n.confirm(c)));
        }
        m.run(MIN);
        assert_eq!(m.overs(), FINISHED);
    }
}

#[test]
fn a_confirm_five_minutes_after_the_code_opens_nothing() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    m.pass(5 * MIN);
    assert!(!m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    assert!(!m.on_new(|n, c| n.confirm(c)));
    m.run(SEC);
    assert_eq!(
        m.overs(),
        (Some(Over::NotConfirmed), Some(Over::NotConfirmed))
    );
    assert_eq!((m.sent("open"), m.sent("end")), (0, 2));

    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    m.pass(5 * MIN - 1);
    assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
}

#[test]
fn an_old_mac_offline_past_its_five_minutes_sends_an_end_and_no_open() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    m.old_line.offline.set(true);
    m.run(5 * MIN);
    m.old_line.offline.set(false);
    m.run(3 * SEC);
    assert_eq!(m.overs(), (Some(Over::ByOther), Some(Over::NoOpen)));
    assert_eq!((m.sent("open"), m.sent("end")), (0, 1));
}

#[test]
fn the_longest_gap_between_the_two_macs_works() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    assert!(m.on_new(|n, c| n.confirm(c)));
    m.run(5 * MIN - SEC);
    // The old Mac reads the last frame and shows its code only now.
    let (mine, theirs) = show(&m.new_key, &m.old_key);
    m.new = NewMac::new(mine, START);
    relay.now.set(START);
    assert!(m.on_new(|n, c| n.confirm(c)));
    relay.now.set(START + 5 * MIN - SEC);
    m.old = OldMac::new(theirs, relay.now.get());
    m.run(5 * MIN - SEC);
    assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    m.old_line.offline.set(true);
    m.run(5 * MIN - SEC);
    m.old_line.offline.set(false);
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_new_mac_gives_up_after_twenty_minutes_without_an_open() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    assert!(m.on_new(|n, c| n.confirm(c)));
    m.old_line.offline.set(true);
    m.run(20 * MIN);
    assert_eq!(m.new_view().over, None);
    m.run(SEC);
    assert_eq!(m.new_view().over, Some(Over::NoOpen));
    assert_eq!(m.sent("end"), 1);

    // One that slept through them, with the Open there, goes on.
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    assert!(m.on_new(|n, c| n.confirm(c)));
    m.new_line.offline.set(true);
    m.pass(4 * MIN);
    assert!(m.on_old(|o, c| o.confirm(c, "Ann's iMac")));
    m.run(17 * MIN);
    m.new_line.offline.set(false);
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_refused_open_ends_the_link_and_a_cancel_the_relay_dropped_hands_nothing_over() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    relay.full.set(true);
    m.run(SEC);
    assert_eq!(m.old_view().over, Some(Over::TooManyTries));
    // One of the twenty goes: an Open would be taken now, and none is sent.
    relay.full.set(false);
    m.run(20 * MIN + SEC);
    assert_eq!(m.sent("open"), 1);
    assert_eq!(m.new_view().over, Some(Over::NoOpen));
    assert_eq!(m.sent("answer"), 0);
}

#[test]
fn a_cancel_refused_at_twenty_kept_ids_leaves_the_open_unanswered() {
    let relay = Relay::default();
    let mut m = Macs::new(&relay, 1);
    // The old Mac cancels and the relay drops its End, so the new Mac hears nothing.
    m.on_old(|o, c| o.cancel(c));
    let line = Line {
        relay: &relay,
        stopped: Cell::new(false),
        offline: Cell::new(false),
    };
    struct Full<'a>(Line<'a>);
    impl Wire for Full<'_> {
        fn stopped(&self) -> bool {
            false
        }
        fn base(&self) -> String {
            self.0.base()
        }
        fn read(&self, id: &str, after: u64, place: usize) -> Result<Held, Fail> {
            self.0.read(id, after, place)
        }
        fn write(&self, _: &str, _: &str, _: Value) -> Result<(), Fail> {
            Err(Fail::TooMany)
        }
        fn chain(&self, a: &str, b: &str) -> Result<Value, NoChain> {
            self.0.chain(a, b)
        }
        fn post(&self, a: &str, b: &str, c: Value) -> bool {
            self.0.post(a, b, c)
        }
    }
    let full = Full(line);
    let mut c = Ctx {
        me: &m.old_key,
        wire: &full,
        rooms: &m.old_rooms,
        count: &mut m.old_count,
        now: START,
    };
    m.old.tick(&mut c);
    assert!(m.old.done());
    assert!(m.on_new(|n, c| n.confirm(c)));
    m.run(20 * MIN);
    assert!(m.new_view().waiting);
    m.run(SEC);
    assert_eq!(m.new_view().over, Some(Over::NoOpen));
    assert_eq!((m.sent("open"), m.sent("answer")), (0, 0));
}

#[test]
fn linking_a_second_new_mac_ends_the_first_link_on_both_of_its_macs() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 3);
    m.run_until(MIN, |m| m.new_view().copied == 1);
    let (_, theirs) = show(&DeviceKey::random(), &m.old_key);
    let now = relay.now.get();
    let mut second = OldMac::new(theirs, now);
    let mut c = Ctx {
        me: &m.old_key,
        wire: &m.old_line,
        rooms: &m.old_rooms,
        count: &mut m.old_count,
        now,
    };
    assert!(second.confirm(&mut c, "Ann's mini"));
    second.tick(&mut c);
    m.run(5 * SEC);
    assert_eq!(m.overs(), (Some(Over::Expired), Some(Over::Expired)));
    assert_eq!(m.new_view().copied, 1);
}

#[test]
fn a_room_the_new_mac_holds_gains_only_what_it_lacks() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 2);
    m.run(MIN);
    // One new epoch in the first room, which the new Mac has only heard of.
    let mut old = m.old_held(0);
    m.hosted["room000"].key_change(&m.old_key, &mut old, 2);
    m.old_rooms.save(&old).unwrap();
    let mut new = m.copied(0).unwrap();
    assert!(new.keys.announced(&old.keys.announcements()[2]));
    m.new_rooms.save(&new).unwrap();
    let answers = m.sent("answer");
    m.relink();
    m.run(MIN);
    assert_eq!((m.state(0), m.state(1)), (State::Copied, State::Held));
    assert_eq!(m.sent("answer"), answers + 2);
    let got = m.copied(0).unwrap();
    assert_eq!(got.keys.current(), Some(2));
    assert_eq!(
        (&got.view.chain, &got.keys.host),
        (&new.view.chain, &new.keys.host)
    );
    assert_eq!(got.chain, new.chain);
}

#[test]
fn a_hand_over_naming_another_host_key_or_chain_changes_nothing() {
    for held_as in [
        "another host",
        "another chain",
        "the same chain, another host",
    ] {
        let relay = Relay::default();
        let mut m = Macs::new(&relay, 1);
        // The new Mac holds the room under another host's key, the same one's other chain, or
        // another host's key and the same chain.
        let (h, mut held) = host_room(&m.new_key, "room000", 1);
        let mine = m.old_held(0);
        if held_as == "another chain" {
            held.view = MemberView::pin("room000", ANN, "another chain", &mine.view.host);
            held.keys = DeviceKeys::new("room000", ANN, &mine.view.host);
        }
        if held_as == "the same chain, another host" {
            let host = held.view.host.clone();
            held.view = MemberView::pin("room000", ANN, &mine.view.chain, &host);
            held.chain = vec![];
        }
        let key = RoomKey::random().at(1);
        let n = RoomNumbers::new(&h.kc);
        let a = h.h.announce(&h.host, &n, &key, 1).unwrap();
        if held_as != "another chain" {
            assert!(held.keys.announced(&a));
        }
        assert!(held.keys.waiting());
        m.new_rooms.save(&held).unwrap();
        m.relink();
        m.run(MIN);
        assert_eq!(m.state(0), State::AskHost, "{held_as}");
        assert_eq!(m.copied(0).unwrap(), held, "{held_as}");
    }
}

#[test]
fn a_room_already_held_gains_nothing_once_either_mac_was_removed_from_it() {
    for new_removed in [true, false] {
        let relay = Relay::default();
        let mut m = Macs::started(&relay, 1);
        m.run(MIN);
        // A new epoch it has only heard of, so it asks for the room again.
        let mut old = m.old_held(0);
        m.hosted["room000"].key_change(&m.old_key, &mut old, 2);
        m.old_rooms.save(&old).unwrap();
        let mut held = m.copied(0).unwrap();
        assert!(held.keys.announced(&old.keys.announcements()[2]));
        // Only the new Mac has heard of the removal.
        let gone = if new_removed { &m.new_key } else { &m.old_key };
        let s = revoke(&m, &m.old_key, &held, &gone.id());
        assert!(held.view.note_revocation(&s));
        held.waiting.push(s);
        m.new_rooms.save(&held).unwrap();
        m.relink();
        m.run(MIN);
        assert_eq!(m.state(0), State::AskHost, "{new_removed}");
        assert_eq!(m.copied(0).unwrap(), held, "{new_removed}");
    }
}

#[test]
fn a_withheld_page_never_shows_the_list_as_whole() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 60);
    m.run_until(MIN, |m| {
        m.new_view()
            .rows
            .first()
            .is_some_and(|r| r.state == State::Waiting)
    });
    *relay.twist.borrow_mut() = Some(Box::new(|h| h.chunk = None));
    m.run_until(3 * MIN, |m| m.new_view().list_failed);
    *relay.twist.borrow_mut() = None;
    m.run(MIN);
    let v = m.new_view();
    assert!(v.list_failed);
    assert_eq!((v.copied, v.over), (50, None));
    assert_eq!(
        (v.rows[50].room.clone(), v.rows[50].state),
        (None, State::Unlisted)
    );
    // The old Mac's rows still line up with its own list.
    assert_eq!(m.old_view().copied, 50);
    assert_eq!(m.old_view().rows[59].state, State::Unlisted);
    m.on_new(|n, _| n.try_list_again());
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
    assert_eq!(m.old_view().copied, 60);
}

#[test]
fn nothing_goes_or_comes_while_everything_is_stopped() {
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 3);
    m.run_until(MIN, |m| {
        m.new_view().rows.iter().any(|r| r.state == State::Copying)
    });
    m.new_line.stopped.set(true);
    m.old_line.stopped.set(true);
    let before = (relay.writes.borrow().len(), relay.reads.get());
    m.run(20 * MIN);
    assert_eq!((relay.writes.borrow().len(), relay.reads.get()), before);
    m.new_line.stopped.set(false);
    m.old_line.stopped.set(false);
    m.run(MIN);
    assert_eq!(m.overs(), FINISHED);
}

#[test]
fn a_kept_project_is_private_to_this_person() {
    use std::os::unix::fs::PermissionsExt;
    let relay = Relay::default();
    let mut m = Macs::started(&relay, 1);
    m.run(MIN);
    let file = m.dir.path().join("new/linked-rooms/user_ann/room000.json");
    let mode = std::fs::metadata(&file).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o600);
    let bob = LinkedRooms::new(&m.dir.path().join("new"), "user_bob").unwrap();
    assert!(bob.ids().unwrap().is_empty());
    assert!(m.new_rooms.load("../user_bob/room000").is_err());
    assert!(LinkedRooms::new(m.dir.path(), "../x").is_err());
}

/// Answers each request with the next of `answers`, and gives back what was asked.
fn serve(answers: Vec<(u16, &'static str)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
    use std::io::{BufRead, BufReader, Read, Write};
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    // one-shot: answers this test's requests, then ends.
    let served = std::thread::spawn(move || {
        let mut asked = Vec::new();
        for (status, body) in answers {
            let (s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s);
            let (mut head, mut length) = (String::new(), 0);
            loop {
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length: ") {
                    length = n.trim().parse().unwrap();
                }
                if line == "\r\n" {
                    break;
                }
                if head.is_empty() || line.to_ascii_lowercase().starts_with("authorization") {
                    head += line.trim_end();
                    head.push('|');
                }
            }
            let mut sent = vec![0; length];
            r.read_exact(&mut sent).unwrap();
            asked.push(head + &String::from_utf8(sent).unwrap());
            let answer = format!(
                "HTTP/1.1 {status} x\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            r.get_mut().write_all(answer.as_bytes()).unwrap();
        }
        asked
    });
    (base, served)
}

/// A room's chain can be on another of Yoke's relays than the transfer: the sign-in is asked for
/// with the relay the request goes to, and one refused there sends nothing.
#[test]
fn each_request_asks_for_the_sign_in_of_the_relay_it_goes_to() {
    let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = asked.clone();
    let r = Relays {
        base: crate::relay::PRODUCTION_RELAY.into(),
        token: std::sync::Arc::new(move |server| {
            seen.lock().unwrap().push(server.to_string());
            Err("not this server's".into())
        }),
        stopped: std::sync::Arc::new(|| false),
    };
    assert_eq!(r.read("id", 1, 3), Err(Fail::Later));
    let staging = crate::relay::STAGING_RELAY;
    assert_eq!(r.chain(staging, "r1"), Err(NoChain::Later));
    assert!(!r.post(staging, "r1", json!({})));
    assert_eq!(
        *asked.lock().unwrap(),
        [crate::relay::PRODUCTION_RELAY, staging, staging]
    );
}

#[test]
fn the_relays_answers_are_told_apart() {
    let (base, served) = serve(vec![
        (
            200,
            r#"{"open":"o","expires":5,"ask":{"n":2,"record":"r"},"answer":null,"chunk":null,"ended":null}"#,
        ),
        (401, r#"{"error":"unauthorized"}"#),
        (200, r#"{"ok":true}"#),
        (410, r#"{"error":"ended"}"#),
        (404, r#"{"error":"gone"}"#),
        (404, r#"{"error":"not_found"}"#),
        (409, r#"{"error":"stale"}"#),
        (409, r#"{"error":"too_many"}"#),
        (429, r#"{"error":"rate_limited"}"#),
        (200, r#"{"rows":[1]}"#),
        (403, r#"{"error":"not_member"}"#),
        (404, r#"{"error":"no_room"}"#),
        (404, r#"{"error":"not_found"}"#),
        (204, ""),
        (409, r#"{"error":"row_held"}"#),
        (409, r#"{"error":"too_many_rows"}"#),
    ]);
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let on = stop.clone();
    let r = Relays {
        base: base.clone(),
        token: std::sync::Arc::new(|_| Ok("tok".into())),
        stopped: std::sync::Arc::new(move || on.load(std::sync::atomic::Ordering::SeqCst)),
    };
    let held = r.read("id", 1, 3).unwrap();
    assert_eq!(held.open.as_deref(), Some("o"));
    assert_eq!(
        held.ask,
        Some(Filed {
            n: 2,
            record: "r".into()
        })
    );
    assert_eq!(r.read("id", 1, 3), Err(Fail::Later));
    let write = || r.write("id", "ask", json!({ "n": 1, "record": "x" }));
    assert_eq!(write(), Ok(()));
    let fails = [
        Fail::Ended,
        Fail::Gone,
        Fail::Later,
        Fail::Stale,
        Fail::TooMany,
        Fail::Later,
    ];
    for f in fails {
        assert_eq!(write(), Err(f));
    }
    assert_eq!(r.chain(&base, "r1"), Ok(json!([1])));
    assert_eq!(r.chain(&base, "r1"), Err(NoChain::NotMember));
    assert_eq!(r.chain(&base, "r1"), Err(NoChain::NotMember));
    assert_eq!(r.chain(&base, "r1"), Err(NoChain::Later));
    assert!(r.post(&base, "r1", json!({ "a": 1 })));
    assert!(r.post(&base, "r1", json!({})));
    assert!(!r.post(&base, "r1", json!({})));
    // Neither a relay Yoke doesn't use nor a stopped app sends the sign-in anywhere.
    let other = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    other.set_nonblocking(true).unwrap();
    let at = format!("http://{}", other.local_addr().unwrap());
    assert_eq!(r.chain(&at, "r1"), Err(NoChain::Later));
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    let stopped = Relays {
        base: at,
        token: r.token.clone(),
        stopped: r.stopped.clone(),
    };
    assert_eq!(stopped.read("id", 0, 0), Err(Fail::Later));
    assert!(other.accept().is_err());
    let asked = served.join().unwrap();
    assert_eq!(asked.len(), 16);
    let token = |s: &str| {
        s.to_ascii_lowercase()
            .contains("authorization: bearer tok|")
    };
    assert!(asked.iter().all(|a| token(a)));
    assert!(asked[0].starts_with("GET /api/link/transfer/id?after=1&place=3 "));
    assert!(asked[2].starts_with("POST /api/link/transfer/id/ask "));
    assert!(asked[2].ends_with(r#"{"n":1,"record":"x"}"#));
    assert!(asked[9].starts_with("GET /api/rooms/r1/chain "));
    assert!(asked[13].starts_with("PUT /api/rooms/r1/chain "));
    assert!(asked[13].ends_with(r#"{"rows":[{"a":1}]}"#));
}
