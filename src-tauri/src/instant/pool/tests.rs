use super::*;
use crate::instant::scope::{Epoch, Writer};
use std::collections::{BTreeMap, BTreeSet};

fn acc(id: &str) -> AccountId {
    AccountId::try_from(id.to_string()).unwrap()
}

fn rooms(ids: &[&str]) -> Vec<AccountId> {
    ids.iter().map(|id| acc(id)).collect()
}

fn sam() -> Writer {
    Writer::Guest {
        id: "m7".into(),
        name: "Sam".into(),
    }
}

pub(crate) fn scope(channel: &str, author: Writer) -> Scope {
    Scope {
        project: "p1".into(),
        channel: channel.into(),
        author,
        epoch: Epoch::default(),
    }
}

fn after(t: Instant, secs: u64) -> Instant {
    t + Duration::from_secs(secs)
}

/// A book whose steps are done as soon as they are planned.
struct Desktop {
    book: Book,
    rooms: Vec<AccountId>,
    low: bool,
    made: usize,
}

impl Desktop {
    fn new(ids: &[&str], now: Instant) -> Desktop {
        let mut d = Desktop {
            book: Book::default(),
            rooms: rooms(ids),
            low: false,
            made: 0,
        };
        d.settle(now);
        d
    }

    fn settle(&mut self, now: Instant) {
        for _ in 0..20 {
            let steps = self.book.plan(Some(&self.rooms), self.low, now);
            assert!(self.book.total() <= 8, "at most 8 at any moment");
            if steps == Steps::default() {
                return;
            }
            for id in steps.end {
                self.book.ending.remove(&id);
            }
            for account in steps.start {
                self.made += 1;
                let id = format!("fl-{}", self.made);
                let s = Session::spare(&id, "mac", "claude", "m", account.clone());
                self.book.started(&account, Ok(s), now);
            }
        }
        panic!("it never settles");
    }

    /// Take a session, put its replacement in place, and say which it was.
    fn take(&mut self, scope: &Scope, now: Instant) -> Option<String> {
        self.book.note(now);
        let h = self.book.take(scope, Some(&self.rooms), None, now)?;
        let id = h.session.session.clone();
        self.settle(now);
        Some(id)
    }

    fn free(&mut self, id: &str, now: Instant) {
        let h = self.held(id).expect("it is there");
        h.busy = false;
        h.messages += 1;
        h.used = now;
    }

    fn held(&mut self, id: &str) -> Option<&mut Held> {
        let mut held = self.book.held.iter_mut();
        held.find(|h| h.session.session == id)
    }

    /// The account of each spare.
    fn spares(&self) -> Vec<&str> {
        let spares = self.book.held.iter().filter(|h| h.spare());
        let mut on: Vec<&str> = spares.map(|h| h.session.account().as_str()).collect();
        on.sort_unstable();
        on
    }
}

#[test]
fn two_spares_are_ready_on_two_accounts_or_on_the_only_one() {
    let t = Instant::now();
    assert_eq!(Desktop::new(&["a", "b", "c"], t).spares(), ["a", "b"]);
    assert_eq!(Desktop::new(&["a"], t).spares(), ["a", "a"]);
    assert_eq!(Desktop::new(&[], t).spares(), Vec::<&str>::new());
}

#[test]
fn a_spare_moves_to_a_second_account_once_one_has_room() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a"], t);
    d.rooms = rooms(&["b", "a"]);
    let steps = d.book.plan(Some(&d.rooms), false, t);
    assert_eq!(steps.end, Vec::<String>::new(), "two stay ready meanwhile");
    assert_eq!(steps.start, rooms(&["b"]));
    let s = Session::spare("b-1", "mac", "claude", "m", acc("b"));
    d.book.started(&acc("b"), Ok(s), t);
    d.settle(t);
    assert_eq!(d.spares(), ["a", "b"]);
}

#[test]
fn a_taken_spare_is_replaced_at_once() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    let h = d
        .book
        .take(&scope("general", Writer::Host), Some(&d.rooms), None, t);
    assert_eq!(h.unwrap().session.account(), &acc("a"), "the most room");
    let steps = d.book.plan(Some(&d.rooms), false, t);
    assert_eq!(steps.start, rooms(&["a"]), "beside the one left on b");
    assert_eq!(steps.end, Vec::<String>::new());
}

#[test]
fn a_session_serves_only_the_conversation_that_took_it() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    let private = scope("private", Writer::Host);
    let first = d.take(&private, t).unwrap();
    d.free(&first, t);
    let mut elsewhere = private.clone();
    elsewhere.project = "p2".into();
    let mut later = private.clone();
    later.epoch.channel = 1;
    for other in [
        scope("general", Writer::Host),
        scope("private", sam()),
        elsewhere,
        later,
    ] {
        let got = d.take(&other, t).unwrap();
        assert_ne!(got, first, "{other:?}");
        d.free(&got, t);
    }
    assert_eq!(d.take(&private, t).unwrap(), first, "its own comes back");
}

#[test]
fn a_message_while_the_session_replies_gets_a_spare() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    let general = scope("general", Writer::Host);
    let first = d.take(&general, t).unwrap();
    let second = d.take(&general, t).unwrap();
    assert_ne!(first, second);
}

#[test]
fn a_session_ends_after_ten_idle_minutes_forty_messages_or_sixty_thousand_tokens() {
    let t = Instant::now();
    let general = scope("general", Writer::Host);
    type Change = fn(&mut Held);
    let cases: [(&str, u64, Change, bool); 6] = [
        ("599 s", 599, |_| {}, true),
        ("600 s", 600, |_| {}, false),
        ("39 messages", 0, |h| h.messages = 39, true),
        ("40 messages", 0, |h| h.messages = 40, false),
        ("59,999 tokens", 0, |h| h.tokens = 59_999, true),
        ("60,000 tokens", 0, |h| h.tokens = 60_000, false),
    ];
    for (what, secs, change, stays) in cases {
        let mut d = Desktop::new(&["a", "b"], t);
        let id = d.take(&general, t).unwrap();
        d.free(&id, t);
        change(d.held(&id).unwrap());
        // Before any look at its age, a message doesn't get it either.
        let got = d.book.take(&general, Some(&d.rooms), None, after(t, secs));
        let got = got.unwrap();
        assert_eq!(got.session.session == id, stays, "{what}");
        got.busy = false;
        got.used = t;
        d.settle(after(t, secs));
        assert_eq!(d.held(&id).is_some(), stays, "{what}");
        assert_eq!(d.spares().len(), 2, "{what}");
    }
}

#[test]
fn a_spare_doesn_t_age_and_a_session_in_use_isn_t_ended_for_its_age() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    let id = d.take(&scope("general", Writer::Host), t).unwrap();
    let made = d.made;
    d.settle(after(t, 7200));
    assert!(d.held(&id).is_some());
    assert_eq!((d.spares().len(), d.made), (2, made));
}

#[test]
fn there_are_never_more_than_eight_and_the_longest_idle_makes_room() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    let taken: Vec<String> = (0..6)
        .map(|i| {
            // Apart, so this is no burst.
            let now = after(t, i * 61);
            let id = d.take(&scope(&format!("c{i}"), Writer::Host), now);
            let id = id.unwrap();
            d.free(&id, now);
            id
        })
        .collect();
    assert_eq!((d.book.total(), d.spares().len()), (8, 2));
    // c0's is used again, so c1's is the longest idle.
    let now = after(t, 6 * 61);
    assert_eq!(d.take(&scope("c0", Writer::Host), now).unwrap(), taken[0]);
    d.free(&taken[0], now);
    d.take(&scope("c6", Writer::Host), after(t, 7 * 61))
        .unwrap();
    assert!(d.held(&taken[1]).is_none());
    assert!(d.held(&taken[0]).is_some());
    assert_eq!((d.book.total(), d.spares().len()), (8, 2));
}

#[test]
fn with_every_session_busy_the_last_spares_go_and_then_there_is_none() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    for i in 0..8 {
        d.take(&scope(&format!("c{i}"), Writer::Host), t).unwrap();
    }
    assert_eq!(d.take(&scope("c8", Writer::Host), t), None);
    assert_eq!(d.book.total(), 8);
    assert!(!d.book.coming(&d.rooms, t));
    let id = d.book.held[3].session.session.clone();
    d.free(&id, t);
    assert!(d.book.coming(&d.rooms, t), "one idle can make room");
}

#[test]
fn three_messages_in_a_minute_keep_four_spares_for_ten_minutes() {
    let t = Instant::now();
    let general = scope("general", Writer::Host);
    let mut d = Desktop::new(&["a", "b"], t);
    for secs in [0, 61, 122] {
        let id = d.take(&general, after(t, secs)).unwrap();
        d.free(&id, after(t, secs));
    }
    assert_eq!(d.spares().len(), 2, "one a minute is no burst");
    for secs in [130, 140] {
        let id = d.take(&general, after(t, secs)).unwrap();
        d.free(&id, after(t, secs));
    }
    assert_eq!(d.spares(), ["a", "a", "b", "b"]);
    d.settle(after(t, 140 + 599));
    assert_eq!(d.spares().len(), 4);
    d.settle(after(t, 140 + 600));
    assert_eq!(d.spares(), ["a", "b"]);
}

#[test]
fn a_burst_s_extra_spares_end_no_conversation_s_session() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    let taken: Vec<String> = (0..6)
        .map(|i| {
            let id = d.take(&scope(&format!("c{i}"), Writer::Host), t).unwrap();
            d.free(&id, t);
            id
        })
        .collect();
    assert_eq!((d.book.total(), d.spares().len()), (8, 2));
    assert!(taken.iter().all(|id| d.held(id).is_some()));
}

#[test]
fn short_memory_leaves_one_spare_and_never_none() {
    let t = Instant::now();
    let mut d = Desktop::new(&["a", "b"], t);
    d.low = true;
    d.settle(t);
    assert_eq!(d.spares().len(), 1);
    // A burst doesn't add any then.
    for _ in 0..4 {
        d.take(&scope("general", Writer::Host), t).unwrap();
        assert_eq!(d.spares().len(), 1);
    }
    // One still starting doesn't count as the one that is ready.
    let mut d = Desktop::new(&["a", "b"], t);
    d.book.take(&scope("general", Writer::Host), None, None, t);
    d.book.plan(Some(&d.rooms), false, t);
    d.book.plan(Some(&d.rooms), true, t);
    assert_eq!((d.spares().len(), d.book.starting.len()), (1, 1));
}

#[test]
fn an_account_without_room_keeps_no_session() {
    let t = Instant::now();
    let general = scope("general", Writer::Host);
    let mut d = Desktop::new(&["a", "b"], t);
    let id = d.take(&general, t).unwrap();
    d.free(&id, t);
    assert_eq!(d.held(&id).unwrap().session.account(), &acc("a"));
    d.rooms = rooms(&["b"]);
    let got = d.book.take(&general, Some(&d.rooms), None, t).unwrap();
    assert_eq!(got.session.account(), &acc("b"));
    d.settle(t);
    assert!(d.held(&id).is_none());
    assert_eq!(d.spares(), ["b", "b"]);
}

#[test]
fn an_account_a_session_can_t_start_on_waits_longer_each_time() {
    let t = Instant::now();
    let mut book = Book::default();
    let both = rooms(&["a", "b"]);
    assert_eq!(book.plan(Some(&both), false, t).start, both);
    let e = |reason| Failed {
        reason,
        why: "zqxv".into(),
    };
    book.started(&acc("a"), Err(&e(Reason::Failed)), t);
    assert_eq!(
        book.plan(Some(&both), false, t).start,
        rooms(&["b"]),
        "the other account takes its place"
    );
    let only = rooms(&["a"]);
    let mut book = Book::default();
    let mut now = t;
    for wait in [30, 60, 120] {
        assert_eq!(book.plan(Some(&only), false, now).start.len(), 2);
        book.starting.pop();
        book.started(&acc("a"), Err(&e(Reason::Gone)), now);
        assert_eq!(
            book.plan(Some(&only), false, after(now, wait - 1)).start,
            []
        );
        assert!(!book.coming(&only, after(now, wait - 1)));
        now = after(now, wait);
    }
    // A Stop is no fault of the account's.
    let mut book = Book::default();
    book.plan(Some(&only), false, t);
    book.started(&acc("a"), Err(&e(Reason::Stopped)), t);
    assert_eq!(book.plan(Some(&only), false, after(t, 4)).start, []);
    assert_eq!(book.plan(Some(&only), false, after(t, 5)).start.len(), 1);
}

/// What the sessions on one account do with a message.
#[derive(Clone)]
pub(crate) enum Play {
    /// Write each piece, and then nothing until the session is ended.
    Slow(&'static [&'static str]),
    /// Write each piece, and fail on the account's limit.
    Limit(&'static [&'static str]),
    Says(&'static [&'static str]),
    /// Say it at the same moment as the others that wait on the barrier.
    Together(Arc<std::sync::Barrier>, &'static str),
}

/// A node that keeps its sessions in memory. `hold` keeps each from being ready once it runs.
#[derive(Default)]
pub(crate) struct Fake {
    on: Mutex<BTreeMap<String, String>>,
    /// By account.
    pub(crate) plays: Mutex<BTreeMap<&'static str, Play>>,
    runs: Mutex<BTreeSet<String>>,
    most: Mutex<usize>,
    /// Each message: the session, its channel and its words.
    said: Mutex<Vec<(String, String, String)>>,
    made: Mutex<usize>,
    hold: Mutex<bool>,
    lost: Mutex<bool>,
    no_end: Mutex<bool>,
    refuse: Mutex<Option<Reason>>,
}

fn gone() -> Failed {
    Failed {
        reason: Reason::Gone,
        why: "It was ended.".into(),
    }
}

impl Fake {
    fn account(&self, session: &str) -> String {
        self.on.lock().unwrap()[session].clone()
    }

    /// The account of each session that was given a message, in order.
    pub(crate) fn given(&self) -> Vec<String> {
        let said = self.said.lock().unwrap();
        said.iter().map(|(id, _, _)| self.account(id)).collect()
    }

    pub(crate) fn runs(&self, session: &str) -> bool {
        self.runs.lock().unwrap().contains(session)
    }

    /// Whether every session that was given a message on `account` was ended.
    pub(crate) fn ended_on(&self, account: &str) -> bool {
        let (said, runs) = (self.said.lock().unwrap(), self.runs.lock().unwrap());
        (said.iter()).all(|(id, _, _)| self.account(id) != account || !runs.contains(id))
    }
}

/// One connection to the node, which ends its sessions once it closes.
struct Line {
    node: Arc<Fake>,
    closed: Mutex<bool>,
}

fn line(node: Arc<Fake>) -> Arc<dyn Node> {
    let closed = Mutex::new(false);
    Arc::new(Line { node, closed })
}

impl std::ops::Deref for Line {
    type Target = Fake;
    fn deref(&self) -> &Fake {
        &self.node
    }
}

impl Node for Line {
    fn start(&self, start: &Start) -> Result<Session, Failed> {
        assert_eq!(start.system, said::INSTRUCTIONS);
        if let Some(reason) = *self.refuse.lock().unwrap() {
            let why = "zqxv".into();
            return Err(Failed { reason, why });
        }
        let id = {
            let mut made = self.made.lock().unwrap();
            *made += 1;
            format!("fl-{made}")
        };
        {
            let mut runs = self.runs.lock().unwrap();
            if *self.closed.lock().unwrap() {
                return Err(gone());
            }
            runs.insert(id.clone());
            let mut most = self.most.lock().unwrap();
            *most = runs.len().max(*most);
        }
        while *self.hold.lock().unwrap() {
            std::thread::sleep(Duration::from_millis(5));
            if !self.runs.lock().unwrap().contains(&id) {
                return Err(gone());
            }
        }
        let account = start.account.clone();
        (self.on.lock().unwrap()).insert(id.clone(), account.as_str().into());
        Ok(Session::spare(&id, "mac", "claude", &start.model, account))
    }

    /// `slow` is answered only by the session's end, and `limit` fails.
    fn send(&self, say: &Say, on: &mut dyn FnMut(Piece)) -> Result<String, Failed> {
        let runs = || self.runs.lock().unwrap().contains(&say.session);
        if !runs() {
            return Err(gone());
        }
        let line = (
            say.session.clone(),
            say.scope.channel.clone(),
            say.text.clone(),
        );
        self.said.lock().unwrap().push(line);
        let account = self.account(&say.session);
        let play = self.plays.lock().unwrap().get(account.as_str()).cloned();
        if let Some(play) = play {
            let mut write =
                |pieces: &[&str]| pieces.iter().for_each(|p| on(Piece::Delta((*p).into())));
            return match play {
                Play::Slow(pieces) => {
                    write(pieces);
                    while runs() {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(gone())
                }
                Play::Limit(pieces) => {
                    write(pieces);
                    Err(Failed {
                        reason: Reason::Failed,
                        why: "You hit your limit".into(),
                    })
                }
                Play::Says(pieces) => {
                    write(pieces);
                    Ok(pieces.concat())
                }
                Play::Together(all, text) => {
                    all.wait();
                    write(&[text]);
                    Ok(text.into())
                }
            };
        }
        on(Piece::Delta("I".into()));
        if say.text == "limit" {
            return Err(Failed {
                reason: Reason::Failed,
                why: "You hit your limit".into(),
            });
        }
        if say.text == "slow" {
            while runs() {
                std::thread::sleep(Duration::from_millis(5));
            }
            return Err(gone());
        }
        Ok("I have it.".into())
    }

    fn end(&self, session: &str) -> Result<(), Failed> {
        if *self.no_end.lock().unwrap() {
            return Err(gone());
        }
        self.runs.lock().unwrap().remove(session);
        Ok(())
    }

    fn running(&self) -> Result<Vec<String>, Failed> {
        Ok(self.runs.lock().unwrap().iter().cloned().collect())
    }

    fn lost(&self) -> bool {
        *self.lost.lock().unwrap()
    }

    fn close(&self) {
        // A test that failed holding it still names itself: a second panic would end them all.
        let mut runs = self.runs.lock().unwrap_or_else(|e| e.into_inner());
        *self.closed.lock().unwrap_or_else(|e| e.into_inner()) = true;
        runs.clear();
    }
}

/// What a test sets of the app and the Mac.
pub(crate) struct Set {
    node: Mutex<Result<Arc<Fake>, String>>,
    switches: Mutex<Switches>,
    rooms: Mutex<Vec<AccountId>>,
    low: Mutex<bool>,
    /// How often the switches were read.
    looks: Mutex<usize>,
    /// The keeper waits for `low`, which a test holds.
    parked: Mutex<bool>,
    dir: tempfile::TempDir,
}

impl Desk for Arc<Set> {
    fn connect(&self) -> Result<Arc<dyn Node>, String> {
        let node = self.node.lock().unwrap().clone()?;
        Ok(line(node))
    }

    fn switches(&self) -> Switches {
        *self.looks.lock().unwrap() += 1;
        *self.switches.lock().unwrap()
    }

    fn epochs(&self, project: &str) -> io::Result<Epochs> {
        Epochs::load(self.dir.path(), project)
    }

    fn accounts(&self) -> Result<Vec<AccountId>, String> {
        Ok(self.rooms.lock().unwrap().clone())
    }

    fn memory_low(&self) -> bool {
        if let Ok(low) = self.low.try_lock() {
            return *low;
        }
        *self.parked.lock().unwrap() = true;
        *self.low.lock().unwrap()
    }
}

const ON: Switches = Switches {
    stopped: false,
    ai: true,
};
pub(crate) const HANG: Duration = Duration::from_secs(30);

pub(crate) fn wait_for(what: &str, cond: impl Fn() -> bool) {
    let until = Instant::now() + HANG;
    while !cond() {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn set() -> (Arc<Set>, Arc<Fake>) {
    let node = Arc::new(Fake::default());
    let set = Set {
        node: Mutex::new(Ok(node.clone())),
        switches: Mutex::new(ON),
        rooms: Mutex::new(rooms(&["a", "b"])),
        low: Mutex::new(false),
        looks: Mutex::new(0),
        parked: Mutex::new(false),
        dir: tempfile::tempdir().unwrap(),
    };
    (Arc::new(set), node)
}

/// Keep the pool from looking at anything by itself until the guard is dropped.
fn park(set: &Set) -> MutexGuard<'_, bool> {
    let held = set.low.lock().unwrap();
    wait_for("the keeper", || *set.parked.lock().unwrap());
    held
}

fn ready(pool: &Pool) -> usize {
    let s = pool.0.lock();
    s.book.held.iter().filter(|h| h.spare()).count()
}

fn open() -> (Pool, Arc<Set>, Arc<Fake>) {
    open_on(&["a", "b"])
}

pub(crate) fn open_on(accounts: &[&str]) -> (Pool, Arc<Set>, Arc<Fake>) {
    let (set, node) = set();
    *set.rooms.lock().unwrap() = rooms(accounts);
    let pool = Pool::with(Box::new(set.clone()));
    wait_for("two spares", || ready(&pool) == 2);
    (pool, set, node)
}

#[test]
fn a_private_channel_s_session_never_gets_another_channel_s_or_person_s_message() {
    let (pool, _set, node) = open();
    let say = |channel: &str, author: Writer, text: &str| {
        let taken = pool.take(&scope(channel, author), HANG).unwrap();
        let (id, first) = (taken.session().session.clone(), taken.first());
        assert_eq!(taken.send(text, |_| {}).unwrap(), "I have it.");
        (id, first)
    };
    let (private, first) = say("private", Writer::Host, "zqxv");
    assert!(first);
    let (general, _) = say("general", Writer::Host, "Hello?");
    let (sams, _) = say("private", sam(), "Hello?");
    let (again, first) = say("private", Writer::Host, "And now?");
    assert_eq!((again.as_str(), first), (private.as_str(), false));
    assert!(general != private && sams != private && sams != general);
    let said = node.said.lock().unwrap();
    let to_private = said.iter().filter(|(id, _, _)| *id == private);
    let to_private: Vec<_> = to_private
        .map(|(_, c, t)| (c.as_str(), t.as_str()))
        .collect();
    assert_eq!(to_private, [("private", "zqxv"), ("private", "And now?")]);
}

#[test]
fn a_session_taken_and_not_used_is_no_spare_again() {
    let (pool, _set, _node) = open();
    let taken = pool.take(&scope("private", Writer::Host), HANG).unwrap();
    let id = taken.session().session.clone();
    drop(taken);
    let other = pool.take(&scope("general", Writer::Host), HANG).unwrap();
    assert_ne!(other.session().session, id);
    let own = pool.take(&scope("private", Writer::Host), HANG).unwrap();
    assert_eq!(
        (own.session().session.as_str(), own.first()),
        (id.as_str(), true)
    );
}

#[test]
fn a_replacement_is_starting_before_a_taken_spare_has_answered() {
    let (pool, _set, node) = open();
    *node.hold.lock().unwrap() = true;
    let _taken = pool.take(&scope("general", Writer::Host), HANG).unwrap();
    assert_eq!(pool.0.lock().book.starting.len(), 1);
    *node.hold.lock().unwrap() = false;
    wait_for("the replacement", || ready(&pool) == 2);
}

#[test]
fn a_change_of_access_ends_the_sessions_that_knew_what_was_allowed_before() {
    let (pool, set, node) = open();
    let general = scope("general", Writer::Host);
    // one-shot: joined before the scope ends.
    std::thread::scope(|threads| {
        let taken = pool.take(&general, HANG).unwrap();
        let old = taken.session().session.clone();
        let slow = threads.spawn(move || taken.send("slow", |_| {}));
        wait_for("the words", || !node.said.lock().unwrap().is_empty());
        let epochs = Epochs::channel_changed(set.dir.path(), "p1", "general").unwrap();
        pool.access_changed("p1", &epochs);
        assert_eq!(slow.join().unwrap().unwrap_err().reason, Reason::Gone);
        let next = pool.take(&general, HANG).unwrap();
        assert_ne!(next.session().session, old);
        assert_eq!(next.session().bound().unwrap().epoch.channel, 1);
    });
}

#[test]
fn a_change_nobody_told_the_pool_of_is_noticed_and_stops_the_message() {
    let (pool, set, node) = open();
    let general = scope("general", Writer::Host);
    let taken = pool.take(&general, HANG).unwrap();
    let id = taken.session().session.clone();
    Epochs::channel_changed(set.dir.path(), "p1", "general").unwrap();
    assert_eq!(taken.send("zqxv", |_| {}).unwrap_err().reason, Reason::Gone);
    assert_eq!(node.said.lock().unwrap().len(), 0);
    wait_for("its end", || !node.runs.lock().unwrap().contains(&id));

    let taken = pool.take(&general, HANG).unwrap();
    let id = taken.session().session.clone();
    drop(taken);
    Epochs::channel_changed(set.dir.path(), "p1", "general").unwrap();
    wait_for("its end", || !node.runs.lock().unwrap().contains(&id));
}

#[test]
fn with_ai_off_every_session_ends_and_none_starts() {
    let (pool, set, node) = open();
    let general = scope("general", Writer::Host);
    // one-shot: joined before the scope ends.
    std::thread::scope(|threads| {
        let taken = pool.take(&general, HANG).unwrap();
        let slow = threads.spawn(move || taken.send("slow", |_| {}));
        wait_for("the words", || !node.said.lock().unwrap().is_empty());
        set.switches.lock().unwrap().ai = false;
        let e = slow.join().unwrap().unwrap_err();
        assert_eq!(
            (e.reason, e.why.as_str()),
            (Reason::Gone, "Instant replies are off.")
        );
    });
    wait_for("the end of all", || {
        node.runs.lock().unwrap().is_empty() && pool.0.lock().book.total() == 0
    });
    let made = *node.made.lock().unwrap();
    assert_eq!(pool.take(&general, HANG).err(), Some(NoSession::Off));
    std::thread::sleep(LOOK * 2);
    assert_eq!(*node.made.lock().unwrap(), made);
    set.switches.lock().unwrap().ai = true;
    wait_for("two spares", || ready(&pool) == 2);
}

#[test]
fn a_session_taken_before_ai_went_off_answers_nothing() {
    let general = scope("general", Writer::Host);
    for writing in [false, true] {
        let (pool, set, node) = open();
        let taken = pool.take(&general, HANG).unwrap();
        wait_for("its replacement", || ready(&pool) == 2);
        // Only the message itself can notice.
        let parked = park(&set);
        let off = || set.switches.lock().unwrap().ai = false;
        if !writing {
            off();
        }
        let e = taken.send("Hello?", |_| off()).unwrap_err();
        assert_eq!(
            (e.reason, e.why.as_str()),
            (Reason::Gone, "Instant replies are off.")
        );
        assert_eq!(node.said.lock().unwrap().len(), usize::from(writing));
        assert_eq!(node.runs.lock().unwrap().len(), 0);
        drop(parked);
    }
}

#[test]
fn sessions_still_starting_end_with_ai_off_or_a_stop_and_none_is_used_after() {
    for stop in [false, true] {
        let (set, node) = set();
        *node.hold.lock().unwrap() = true;
        let pool = Pool::with(Box::new(set.clone()));
        let halts = Halts(Arc::downgrade(&pool.0));
        wait_for("two starting", || node.runs.lock().unwrap().len() == 2);
        if stop {
            halts.halt();
            halts.settle();
            assert_eq!(node.runs.lock().unwrap().len(), 0);
        } else {
            set.switches.lock().unwrap().ai = false;
            wait_for("their end", || node.runs.lock().unwrap().is_empty());
        }
        // It connects again at once, without the wait after a node that couldn't be reached.
        assert_eq!(pool.0.lock().tried, None);
        if stop {
            halts.resume();
        } else {
            set.switches.lock().unwrap().ai = true;
        }
        wait_for("two others", || node.runs.lock().unwrap().len() == 2);
        *node.hold.lock().unwrap() = false;
        wait_for("two spares", || ready(&pool) == 2);
        let s = pool.0.lock();
        let held = s.book.held.iter().map(|h| h.session.session.clone());
        assert_eq!(held.collect::<BTreeSet<_>>(), *node.runs.lock().unwrap());
        assert!(s.book.starting.is_empty() && s.book.resting.is_empty());
    }
}

#[test]
fn a_message_waiting_for_a_session_is_told_at_once_that_ai_went_off() {
    let (set, node) = set();
    *node.hold.lock().unwrap() = true;
    let pool = Pool::with(Box::new(set.clone()));
    wait_for("two starting", || node.runs.lock().unwrap().len() == 2);
    // one-shot: joined before the scope ends.
    std::thread::scope(|threads| {
        let waits = threads.spawn(|| pool.take(&scope("general", Writer::Host), HANG * 2));
        wait_for("the message", || !pool.0.lock().book.asked.is_empty());
        set.switches.lock().unwrap().ai = false;
        wait_for("its answer", || waits.is_finished());
        assert_eq!(waits.join().unwrap().err(), Some(NoSession::Off));
    });
}

#[test]
fn a_stop_ends_every_session_at_once_and_resume_brings_the_spares_back() {
    let (pool, _set, node) = open();
    let halts = Halts(Arc::downgrade(&pool.0));
    halts.halt();
    halts.settle();
    assert_eq!(node.runs.lock().unwrap().len(), 0);
    let taken = pool.take(&scope("general", Writer::Host), HANG);
    assert_eq!(taken.err(), Some(NoSession::Off));
    halts.resume();
    wait_for("two spares", || ready(&pool) == 2);
}

#[test]
fn a_session_that_failed_a_message_is_ended_and_so_is_one_told_to_end() {
    let (pool, _set, node) = open();
    let general = scope("general", Writer::Host);
    let taken = pool.take(&general, HANG).unwrap();
    let id = taken.session().session.clone();
    assert_eq!(
        taken.send("limit", |_| {}).unwrap_err().why,
        "You hit your limit"
    );
    wait_for("its end", || !node.runs.lock().unwrap().contains(&id));
    // one-shot: joined before the scope ends.
    std::thread::scope(|threads| {
        let taken = pool.take(&general, HANG).unwrap();
        let id = taken.session().session.clone();
        let slow = threads.spawn(move || taken.send("slow", |_| {}));
        wait_for("the words", || node.said.lock().unwrap().len() == 2);
        pool.end(&id);
        assert_eq!(slow.join().unwrap().unwrap_err().reason, Reason::Gone);
    });
}

#[test]
fn eight_run_at_most_with_many_messages_at_once() {
    let (pool, _set, node) = open();
    // one-shot: joined before the scope ends.
    std::thread::scope(|threads| {
        for i in 0..20 {
            let pool = &pool;
            threads.spawn(move || {
                for _ in 0..5 {
                    let author = Writer::Host;
                    if let Ok(t) = pool.take(&scope(&format!("c{i}"), author), HANG) {
                        t.send("Hello?", |_| {}).unwrap();
                    }
                }
            });
        }
    });
    assert!(*node.most.lock().unwrap() <= 8);
    wait_for("the spares", || ready(&pool) >= 2);
}

#[test]
fn with_eight_busy_a_message_is_turned_away_at_once() {
    let (pool, _set, _node) = open();
    let _taken: Vec<Taken> = (0..8)
        .map(|i| {
            let c = scope(&format!("c{i}"), Writer::Host);
            pool.take(&c, HANG).unwrap()
        })
        .collect();
    let asked = Instant::now();
    let got = pool.take(&scope("c8", Writer::Host), HANG * 10);
    assert_eq!(got.err(), Some(NoSession::Full));
    assert!(asked.elapsed() < HANG);
}

#[test]
fn a_session_the_node_couldn_t_end_still_counts_and_is_asked_again() {
    let (pool, _set, node) = open();
    *node.no_end.lock().unwrap() = true;
    let taken = pool.take(&scope("general", Writer::Host), HANG).unwrap();
    let id = taken.session().session.clone();
    pool.end(&id);
    std::thread::sleep(LOOK);
    assert!(pool.0.lock().book.ending.contains_key(&id));
    *node.no_end.lock().unwrap() = false;
    wait_for("its end", || {
        pool.0.lock().book.ending.is_empty() && !node.runs.lock().unwrap().contains(&id)
    });
}

#[test]
fn a_spare_that_crashed_is_replaced_before_anyone_needs_it() {
    let (pool, _set, node) = open();
    let id = pool.0.lock().book.held[0].session.session.clone();
    node.runs.lock().unwrap().remove(&id);
    wait_for("its replacement", || *node.made.lock().unwrap() == 3);
    wait_for("two spares", || ready(&pool) == 2);
    let s = pool.0.lock();
    assert!(s.book.held.iter().all(|h| h.session.session != id));
}

#[test]
fn short_memory_reaches_the_spares() {
    let (pool, set, _node) = open();
    *set.low.lock().unwrap() = true;
    wait_for("one spare", || ready(&pool) == 1);
}

#[test]
fn a_node_that_can_t_be_reached_or_an_account_with_no_room_is_said_at_once() {
    let (set, _node) = set();
    *set.node.lock().unwrap() = Err("zqxv".into());
    let general = scope("general", Writer::Host);
    let pool = Pool::with(Box::new(set.clone()));
    wait_for("the reason", || pool.0.lock().unreachable == "zqxv");
    let got = pool.take(&general, HANG * 10).err();
    assert_eq!(got, Some(NoSession::Node("zqxv".into())));
    drop(pool);

    let (set, node) = self::set();
    set.rooms.lock().unwrap().clear();
    let pool = Pool::with(Box::new(set));
    wait_for("the node", || pool.0.lock().node.is_some());
    let got = pool.take(&general, HANG).err();
    assert_eq!(got, Some(NoSession::Accounts));
    assert_eq!(*node.made.lock().unwrap(), 0);
}

#[test]
fn a_lost_connection_leaves_no_session_behind_and_is_made_again() {
    let (pool, set, old) = open();
    *set.node.lock().unwrap() = Err("zqxv".into());
    *old.lost.lock().unwrap() = true;
    wait_for("the loss", || pool.0.lock().unreachable == "zqxv");
    assert_eq!(pool.0.lock().book.total(), 0);
    let general = scope("general", Writer::Host);
    let got = pool.take(&general, HANG).err();
    assert_eq!(got, Some(NoSession::Node("zqxv".into())));
    let new = Arc::new(Fake::default());
    *set.node.lock().unwrap() = Ok(new.clone());
    wait_for("two spares", || ready(&pool) == 2);
    assert_eq!(new.runs.lock().unwrap().len(), 2);
}

#[test]
fn a_dropped_pool_ends_its_sessions() {
    let (pool, _set, node) = open();
    drop(pool);
    assert_eq!(node.runs.lock().unwrap().len(), 0);
}

#[test]
fn a_message_waiting_for_a_session_gets_its_conversation_s_own_once_that_is_free() {
    let (pool, _set, node) = open();
    *node.hold.lock().unwrap() = true;
    let general = scope("general", Writer::Host);
    let own = pool.take(&general, HANG).unwrap();
    let id = own.session().session.clone();
    let _other = pool.take(&scope("design", Writer::Host), HANG).unwrap();
    // one-shot: joined before the scope ends.
    std::thread::scope(|threads| {
        let waits = threads.spawn(|| pool.take(&general, HANG));
        std::thread::sleep(Duration::from_millis(200));
        let freed = Instant::now();
        drop(own);
        let got = waits.join().unwrap();
        *node.hold.lock().unwrap() = false;
        assert_eq!(got.unwrap().session().session, id);
        assert!(freed.elapsed() < HANG / 2);
    });
}

#[test]
fn an_answer_written_while_access_changed_is_thrown_away() {
    let (pool, set, node) = open();
    let taken = pool.take(&scope("general", Writer::Host), HANG).unwrap();
    let id = taken.session().session.clone();
    // Nobody tells the pool, and the session answers all the same.
    let got = taken.send("Hello?", |_| {
        Epochs::channel_changed(set.dir.path(), "p1", "general").unwrap();
    });
    assert_eq!(got.unwrap_err().reason, Reason::Gone);
    wait_for("its end", || !node.runs.lock().unwrap().contains(&id));
}

#[test]
fn who_can_read_a_channel_that_can_t_be_checked_gets_no_answer() {
    let (pool, set, node) = open();
    let general = scope("general", Writer::Host);
    let taken = pool.take(&general, HANG).unwrap();
    let file = set.dir.path().join("front-line-epochs/p1.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "zqxv").unwrap();
    let e = taken.send("Hello?", |_| {}).unwrap_err();
    assert_eq!(e.why, "Who can read this channel can't be checked now.");
    assert_eq!(node.said.lock().unwrap().len(), 0);
    let got = pool.take(&general, HANG).err();
    assert_eq!(got, Some(NoSession::Unchecked));
}

#[test]
fn a_node_that_starts_no_session_says_why_and_never_a_raw_error() {
    let (set, node) = set();
    let refuse = |reason| *node.refuse.lock().unwrap() = Some(reason);
    let general = scope("general", Writer::Host);
    refuse(Reason::Replacing);
    let pool = Pool::with(Box::new(set));
    let says = |words: &str| {
        let got = pool.take(&general, Duration::ZERO).err();
        got == Some(NoSession::Node(words.into()))
    };
    wait_for("the node's own words", || says("zqxv"));
    // Once that is over, what stands in the way now is said, not that.
    refuse(Reason::Failed);
    wait_for("the plain words", || {
        says("This Mac's Yoke node couldn't start an instant-reply session.")
    });
    assert!(!says("zqxv"));
}

#[test]
fn a_refusal_that_is_over_isn_t_said_of_an_account_that_still_rests() {
    let (set, _node) = set();
    *set.switches.lock().unwrap() = Switches { ai: false, ..ON };
    *set.rooms.lock().unwrap() = rooms(&["a"]);
    let pool = Pool::with(Box::new(set.clone()));
    let _parked = park(&set);
    let mut s = pool.0.lock();
    // Two starts were under way: one failed, and then the node was being updated.
    let failed = |reason| Failed {
        reason,
        why: "zqxv".into(),
    };
    let then = Instant::now() - PAUSE;
    s.book.starting = rooms(&["a", "a"]);
    s.book
        .started(&acc("a"), Err(&failed(Reason::Failed)), then);
    s.book
        .started(&acc("a"), Err(&failed(Reason::Replacing)), then);
    s.rooms = Some(rooms(&["a"]));
    s.node = Some(line(Arc::default()));
    drop(s);
    set.switches.lock().unwrap().ai = true;
    let got = pool.take(&scope("general", Writer::Host), HANG).err();
    let plain = "This Mac's Yoke node couldn't start an instant-reply session.";
    assert_eq!(got, Some(NoSession::Node(plain.into())));
}

#[test]
fn a_message_that_comes_as_ai_is_turned_on_wakes_the_accounts_too() {
    let (set, _node) = set();
    set.switches.lock().unwrap().ai = false;
    let pool = Pool::with(Box::new(set.clone()));
    // The second look comes once the first is over.
    wait_for("a look", || *set.looks.lock().unwrap() >= 2);
    // The message asks first: the next look is a second away.
    set.switches.lock().unwrap().ai = true;
    let got = pool.take(&scope("general", Writer::Host), Duration::ZERO);
    assert!(got.is_err());
    // Well within the minute the accounts are otherwise read again in.
    wait_for("two spares", || ready(&pool) == 2);
}

#[cfg(target_os = "macos")]
#[test]
fn free_memory_is_a_share() {
    assert!((0..=100).contains(&free_memory().unwrap()));
}

#[test]
fn a_second_session_is_on_another_account_and_counts_as_no_new_message() {
    let t = Instant::now();
    let general = scope("general", Writer::Host);
    let mut d = Desktop::new(&["a", "b"], t);
    let second = |d: &mut Desktop, than: &str| {
        let h = d.book.take(&general, Some(&d.rooms), Some(&acc(than)), t);
        h.map(|h| h.session.account().as_str().to_string())
    };
    // The conversation has a free session, on the account the message is slow on.
    let own = d.take(&general, t).unwrap();
    d.free(&own, t);
    assert_eq!(d.held(&own).unwrap().session.account(), &acc("a"));
    assert_eq!(second(&mut d, "a").as_deref(), Some("b"));

    let mut only = Desktop::new(&["a"], t);
    assert_eq!(second(&mut only, "a").as_deref(), Some("a"), "the only one");

    // One that failed a message moments ago comes after the one the message is slow on.
    let mut d = Desktop::new(&["a", "b"], t);
    d.book.rest(&acc("b"), t);
    assert_eq!(second(&mut d, "a").as_deref(), Some("a"));

    let (pool, _set, _node) = open();
    let first = pool.take(&general, HANG).unwrap();
    for _ in 0..3 {
        let than = first.session().account();
        drop(pool.take_beside(&general, HANG, than).unwrap());
    }
    assert_eq!(pool.0.lock().book.asked.len(), 1);
}

#[test]
fn an_account_that_failed_a_message_gets_the_next_one_last_and_loses_its_spares() {
    let general = scope("general", Writer::Host);
    let (pool, _set, node) = open();
    let taken = pool.take(&general, HANG).unwrap();
    let account = taken.session().account().clone();
    // Its replacement is a spare on the same account.
    wait_for("its replacement", || ready(&pool) == 2);
    taken.send("limit", |_| {}).unwrap_err();
    wait_for("two spares elsewhere", || {
        let s = pool.0.lock();
        let spares = s.book.held.iter().filter(|h| h.spare());
        let on: Vec<_> = spares.map(|h| h.session.account()).collect();
        on.len() == 2 && !on.contains(&&account)
    });
    drop(node);

    let (pool, _set, _node) = open_on(&["a"]);
    let taken = pool.take(&general, HANG).unwrap();
    wait_for("its replacement", || ready(&pool) == 2);
    taken.send("limit", |_| {}).unwrap_err();
    assert_eq!(ready(&pool), 2, "nothing could take their place");
}

#[test]
fn this_mac_starts_no_session_until_a_project_has_instant_replies_on() {
    let rig = crate::bridge::tests::Rig::new();
    let project = rig.project(crate::store::LOCAL, "k", "/");
    let desk = Mac {
        bridge: Arc::new(rig.bridge),
        readers: Readers::default(),
        stop: Arc::new(Stop::load(rig.dir.path())),
    };
    let on = |on: bool| desk.bridge.set_instant_replies(&project.id, on).unwrap();
    assert!(!desk.switches().ai);
    assert!(desk.epochs(&project.id).is_err());
    on(true);
    assert!(desk.switches().ai);
    assert!(desk.epochs(&project.id).is_ok());
    assert!(desk.epochs("other").is_err());
    let file = crate::project_chat::path(desk.bridge.store().dir(), &project.id);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "{}").unwrap();
    assert!(!desk.switches().ai, "its chat is on the server");
    assert!(desk.epochs(&project.id).is_err());
    std::fs::remove_file(&file).unwrap();
    on(false);
    assert!(!desk.switches().ai);
    // One under way is given to no other session.
    assert!(desk.epochs(&project.id).is_err());
}

#[test]
fn leaving_a_project_ends_its_sessions_and_no_other_s() {
    let (pool, _set, node) = open();
    let general = scope("general", Writer::Host);
    let mut other = general.clone();
    other.project = "p2".into();
    let hold = |s: &Scope| {
        let taken = pool.take(s, HANG).unwrap();
        taken.session().session.clone()
    };
    let (ours, theirs) = (hold(&general), hold(&other));
    pool.leave("p1");
    wait_for("its end", || !node.runs(&ours));
    assert!(node.runs(&theirs));
}

#[test]
fn trouble_is_said_only_once_it_is_known_and_goes_when_it_does() {
    let (set, node) = set();
    *set.node.lock().unwrap() = Err("No node here.".into());
    let parked = set.low.lock().unwrap();
    let pool = Pool::with(Box::new(set.clone()));
    assert_eq!(pool.trouble(), None, "still starting");
    drop(parked);
    wait_for("the reason", || {
        pool.trouble().as_deref() == Some("No node here.")
    });
    *node.hold.lock().unwrap() = true;
    *set.node.lock().unwrap() = Ok(node.clone());
    wait_for("the node", || pool.trouble().is_none());
    *node.hold.lock().unwrap() = false;
    wait_for("two spares", || ready(&pool) == 2);
    assert_eq!(pool.trouble(), None);

    let (set, _node) = self::set();
    set.rooms.lock().unwrap().clear();
    let pool = Pool::with(Box::new(set.clone()));
    let none = NoSession::Accounts.to_string();
    wait_for("the reason", || pool.trouble().as_ref() == Some(&none));

    let (set, node) = self::set();
    *node.refuse.lock().unwrap() = Some(Reason::Failed);
    let pool = Pool::with(Box::new(set.clone()));
    wait_for("the reason", || {
        pool.trouble().as_deref() == Some(NOT_STARTED)
    });
}
