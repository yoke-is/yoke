use super::*;
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

/// GitHub's side: a queue that answers the calls `gh` would make, and never the real one.
struct Hub {
    queue: Mutex<Vec<Pr>>,
    calls: Mutex<Vec<String>>,
    /// The call, by its word in `calls`, that fails; with `true`, only after it took effect.
    fails: Mutex<Vec<(&'static str, bool)>>,
    open: AtomicBool,
    /// A jump is accepted, but others stay ahead of it.
    behind: AtomicBool,
    no_queue: AtomicBool,
}

#[derive(Clone)]
struct Pr {
    number: u64,
    head: String,
    state: &'static str,
    jump: bool,
}

fn pr(number: u64) -> Pr {
    Pr {
        number,
        head: format!("head{number}"),
        state: "AWAITING_CHECKS",
        jump: false,
    }
}

impl Hub {
    fn new(numbers: &[u64]) -> Arc<Hub> {
        Arc::new(Hub {
            queue: Mutex::new(numbers.iter().map(|n| pr(*n)).collect()),
            calls: Mutex::default(),
            fails: Mutex::default(),
            open: AtomicBool::new(true),
            behind: AtomicBool::new(false),
            no_queue: AtomicBool::new(false),
        })
    }
    fn gh(self: &Arc<Self>) -> Gh {
        let me = Arc::clone(self);
        Arc::new(move |args| me.answer(args))
    }
    fn fail(&self, call: &'static str, after: bool) {
        self.fails.lock().unwrap().push((call, after));
    }
    fn order(&self) -> Vec<u64> {
        self.queue
            .lock()
            .unwrap()
            .iter()
            .map(|p| p.number)
            .collect()
    }
    /// The calls that change something.
    fn changes(&self) -> Vec<String> {
        let calls = self.calls.lock().unwrap();
        let reads = ["origin", "queue", "pull"];
        (calls.iter())
            .filter(|c| !reads.contains(&c.as_str()))
            .cloned()
            .collect()
    }
    fn answer(&self, args: &[&str]) -> Result<String, String> {
        let field = |k: &str| {
            let k = format!("{k}=");
            args.iter().find_map(|a| a.strip_prefix(k.as_str()))
        };
        let query = field("query").unwrap_or_default();
        let call = if args[0] == "git" {
            "origin"
        } else if args.contains(&"POST") {
            assert!(
                args.contains(&"repos/team/repo/issues/3/comments"),
                "{args:?}"
            );
            "comment"
        } else if query == QUEUE {
            "queue"
        } else if query == PULL {
            "pull"
        } else if query == DEQUEUE {
            "dequeue"
        } else if query == ENQUEUE && field("jump") == Some("true") {
            "jump"
        } else if query == ENQUEUE {
            "add"
        } else {
            panic!("an unexpected call: {args:?}")
        };
        let said = match call {
            "comment" => format!("comment: {}", field("body").unwrap()),
            c => c.into(),
        };
        self.calls.lock().unwrap().push(said);
        let fail = {
            let mut fails = self.fails.lock().unwrap();
            let i = fails.iter().position(|(c, _)| *c == call);
            i.map(|i| fails.remove(i).1)
        };
        if fail == Some(false) {
            return Err("failed".into());
        }
        let done = self.apply(call, field("id"), field("number"));
        match fail {
            Some(_) => Err("the answer was lost".into()),
            None => done.map(|v| v.to_string()),
        }
    }
    fn apply(
        &self,
        call: &str,
        id: Option<&str>,
        number: Option<&str>,
    ) -> Result<serde_json::Value, String> {
        let mut queue = self.queue.lock().unwrap();
        let of = |id: Option<&str>| id.unwrap().trim_start_matches("PR").parse::<u64>().unwrap();
        Ok(match call {
            "origin" => return Err("not json".into()),
            "comment" => json!({}),
            "queue" if self.no_queue.load(Ordering::SeqCst) => {
                json!({"data": {"repository": {"mergeQueue": null}}})
            }
            "queue" => {
                let nodes: Vec<_> = (queue.iter().enumerate())
                    .map(|(i, p)| {
                        json!({"position": i + 1, "state": p.state, "pullRequest": {
                            "number": p.number, "title": format!("PR {}", p.number),
                            "author": {"login": "sam"}, "headRefOid": p.head}})
                    })
                    .collect();
                json!({"data": {"repository": {"mergeQueue": {"entries": {
                    "pageInfo": {"hasNextPage": false, "endCursor": null}, "nodes": nodes}}}}})
            }
            "pull" => {
                let n: u64 = number.unwrap().parse().unwrap();
                let i = queue.iter().position(|p| p.number == n);
                let entry = i.map(
                    |i| json!({"position": i + 1, "state": queue[i].state, "jump": queue[i].jump}),
                );
                let head = i.map_or(format!("head{n}"), |i| queue[i].head.clone());
                let state = if self.open.load(Ordering::SeqCst) {
                    "OPEN"
                } else {
                    "MERGED"
                };
                json!({"data": {"repository": {"pullRequest": {
                    "id": format!("PR{n}"), "state": state, "headRefOid": head,
                    "mergeQueueEntry": entry}}}})
            }
            "dequeue" => {
                let i = queue.iter().position(|p| p.number == of(id));
                queue.remove(i.ok_or("not in the queue")?);
                json!({"data": {"dequeuePullRequest": {"mergeQueueEntry": null}}})
            }
            _ => {
                if queue.iter().any(|p| p.number == of(id)) {
                    return Err("already in the queue".into());
                }
                let mut p = pr(of(id));
                p.jump = call == "jump";
                let at = match (p.jump, self.behind.load(Ordering::SeqCst)) {
                    (true, false) => 0,
                    (true, true) => 1,
                    _ => queue.len(),
                };
                queue.insert(at, p);
                json!({"data": {"enqueuePullRequest": {"mergeQueueEntry": {"position": 1}}}})
            }
        })
    }
}

/// `git` answers with plain text.
fn with_origin(hub: &Arc<Hub>, origin: &'static str) -> Gh {
    let gh = hub.gh();
    Arc::new(move |args| match args[0] {
        "git" if gh(args) == Err("failed".into()) => Err("failed".into()),
        "git" => Ok(origin.into()),
        _ => gh(args),
    })
}

const ORIGIN: &str = "git@github.com:team/repo.git\n";

struct Kitchen {
    _dir: tempfile::TempDir,
    at: Arc<Place>,
    queues: Arc<Queues>,
    stop: Arc<crate::stop::Stop>,
    hub: Arc<Hub>,
    gh: Gh,
}

fn kitchen(numbers: &[u64], wait_ms: u64) -> Kitchen {
    let dir = tempfile::tempdir().unwrap();
    let at = Arc::new(Place {
        dir: dir.path().into(),
        project: "P".into(),
    });
    let stop = Arc::new(crate::stop::Stop::load(dir.path()));
    let queues = Arc::new(Queues {
        wait: Some(Duration::from_millis(wait_ms)),
        ..Default::default()
    });
    queues.stopped_by(Arc::clone(&stop));
    let hub = Hub::new(numbers);
    let gh = with_origin(&hub, ORIGIN);
    queues.read(&at, &gh, 0);
    Kitchen {
        _dir: dir,
        at,
        queues,
        stop,
        hub,
        gh,
    }
}

fn until(what: &str, done: impl Fn() -> bool) {
    for _ in 0..500 {
        if done() {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("never: {what}");
}

impl Kitchen {
    fn jump(&self, number: u64) -> Result<View, String> {
        self.jump_by(number, None)
    }
    fn jump_by(&self, number: u64, member: Option<&str>) -> Result<View, String> {
        let by = Asker {
            name: "Andi".into(),
            member: member.map(Into::into),
        };
        self.queues.jump(&self.at, &self.gh, number, &by)
    }
    /// The jump once it has settled.
    fn settled(&self) -> Jump {
        for _ in 0..500 {
            let j = self.queues.with(&self.at, |b| {
                let busy = b.moving || b.pending.is_some();
                b.jump.clone().filter(|_| !busy)
            });
            match j {
                Some(j) => return j,
                None => std::thread::sleep(Duration::from_millis(10)),
            }
        }
        panic!("the jump never settled");
    }
    fn saved(&self) -> Option<Jump> {
        read_json(&file(&self.at.dir, "P").unwrap()).unwrap()
    }
    /// `act` alone, on PR 3 as it was when the button was pressed.
    fn act(&self) -> (Step, Option<&'static str>) {
        act(&*self.gh, 3, "head3", "Andi", &|| None, &|| Ok(()))
    }
}

#[test]
fn a_look_reads_every_page_in_the_background_and_shows_the_queue_in_order() {
    let dir = tempfile::tempdir().unwrap();
    let at = Arc::new(Place {
        dir: dir.path().into(),
        project: "P".into(),
    });
    let queues = Arc::new(Queues::default());
    let node = |n: u64, place: u64, state: &str| {
        json!({"position": place, "state": state, "pullRequest": {"number": n,
            "title": "T", "author": null, "headRefOid": "h"}})
    };
    let page = move |nodes: Vec<serde_json::Value>, more: bool| {
        json!({"data": {"repository": {"mergeQueue": {"entries": {
            "pageInfo": {"hasNextPage": more, "endCursor": "C1"}, "nodes": nodes}}}}})
        .to_string()
    };
    let gh: Gh = Arc::new(move |args| {
        Ok(if args[0] == "git" {
            ORIGIN.into()
        } else if args.contains(&"after=C1") {
            // #7 slid onto the second page as the queue moved.
            page(vec![node(7, 2, "QUEUED"), node(9, 3, "NEW_ONE")], false)
        } else {
            page(vec![node(7, 2, "QUEUED"), node(8, 1, "LOCKED")], true)
        })
    });
    let first = queues.view(&at, &gh);
    assert_eq!(
        (first.queue, first.failed, first.absent),
        (None, false, false)
    );
    let mut view = View::default();
    for _ in 0..500 {
        view = queues.view(&at, &gh);
        if view.queue.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let queue = view.queue.clone().unwrap();
    let rows: Vec<_> = queue.iter().map(|q| (q.number, q.place, q.state)).collect();
    assert_eq!(
        rows,
        [
            (8, 1, State::Merging),
            (7, 2, State::Waiting),
            (9, 3, State::Unknown)
        ]
    );
    assert_eq!(view.repository.as_deref(), Some("team/repo"));
}

#[test]
fn members_are_sent_numbers_titles_authors_places_and_states_and_nothing_else() {
    let k = kitchen(&[1, 3], 10_000);
    k.jump(3).unwrap();
    let sent = json!(k.queues.view(&k.at, &k.gh).for_members());
    let keys = |v: &serde_json::Value| {
        let mut k: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        k.sort();
        k
    };
    assert_eq!(keys(&sent), ["absent", "failed", "jump", "queue"]);
    assert_eq!(
        keys(&sent["queue"][0]),
        ["author", "number", "place", "state", "title"]
    );
    assert_eq!(
        keys(&sent["jump"]),
        ["at", "by", "left_ms", "number", "step"]
    );
    k.queues.undo(&k.at, 3).unwrap();
}

#[test]
fn a_repository_without_a_queue_and_a_project_off_github_say_so_and_a_failed_read_keeps_the_last() {
    let k = kitchen(&[1, 3], 0);
    k.hub.fail("queue", false);
    k.queues.read(&k.at, &k.gh, 0);
    let v = k.queues.with(&k.at, |b| shown(b));
    assert!(v.failed && !v.absent);
    assert_eq!(v.queue.unwrap().len(), 2);
    k.hub.no_queue.store(true, Ordering::SeqCst);
    k.queues.read(&k.at, &k.gh, 0);
    let v = k.queues.with(&k.at, |b| shown(b));
    assert!(v.absent && !v.failed && v.queue.is_none());
    let elsewhere = with_origin(&k.hub, "git@example.com:team/repo.git");
    k.queues.read(&k.at, &elsewhere, 0);
    assert!(k.queues.with(&k.at, |b| shown(b)).absent);
}

#[test]
fn a_jump_says_who_asked_then_takes_it_out_and_adds_it_at_the_front() {
    let k = kitchen(&[1, 2, 3], 50);
    let v = k.jump(3).unwrap();
    let j = v.jump.unwrap();
    assert_eq!((j.step, j.by.as_str()), (Step::Waiting, "Andi"));
    assert!(j.left_ms.is_some());
    assert!(
        k.hub.changes().is_empty(),
        "nothing goes out before the wait"
    );
    let done = k.settled();
    assert_eq!((done.step, done.why.clone()), (Step::Front, None));
    assert_eq!(k.hub.order(), [3, 1, 2]);
    let changes = k.hub.changes();
    assert!(changes[0].starts_with("comment: Andi pressed Jump queue"));
    assert_eq!(changes[1..], ["dequeue", "jump"]);
    // Written down, and in the project's own log.
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(k.saved(), Some(done));
    let log = std::fs::read_to_string(k.at.dir.join("audit/P.jsonl")).unwrap();
    assert!(log.contains("Jump queue for #3 asked for by Andi"), "{log}");
    assert!(log.contains("Jump queue for #3 moved by Andi"), "{log}");
}

#[test]
fn undo_before_the_wait_ends_sends_nothing_and_after_it_is_refused() {
    let k = kitchen(&[1, 3], 250);
    k.jump(3).unwrap();
    assert_eq!(k.queues.undo(&k.at, 3).unwrap().jump, None);
    // Again, as after a lost answer.
    assert!(k.queues.undo(&k.at, 3).is_ok());
    std::thread::sleep(Duration::from_millis(500));
    assert!(k.hub.changes().is_empty());
    assert_eq!(k.saved(), None);
    // Pressed again after an Undo, it goes: the first press's thread doesn't move it early.
    k.jump(3).unwrap();
    k.settled();
    assert_eq!(k.queues.undo(&k.at, 3), Err(TOO_LATE.into()));
    assert_eq!(k.hub.order(), [3, 1]);
}

#[test]
fn a_jump_undone_and_pressed_again_waits_its_whole_time() {
    let k = kitchen(&[1, 3], 400);
    k.jump(3).unwrap();
    std::thread::sleep(Duration::from_millis(250));
    k.queues.undo(&k.at, 3).unwrap();
    k.jump(3).unwrap();
    std::thread::sleep(Duration::from_millis(250));
    assert!(k.hub.changes().is_empty());
    k.settled();
}

#[test]
fn a_second_press_is_the_same_jump_and_another_pull_request_waits_its_turn() {
    let k = kitchen(&[1, 2, 3], 200);
    k.jump(3).unwrap();
    k.jump(3).unwrap();
    assert_eq!(k.jump(2), Err(BUSY.into()));
    k.settled();
    let jumps = k.hub.changes().iter().filter(|c| *c == "jump").count();
    assert_eq!(jumps, 1);
}

#[test]
fn someone_elses_press_while_a_jump_waits_is_told_whose_it_is_and_never_taken_as_theirs() {
    use crate::room::tests::room_of_an_owner;
    let k = kitchen(&[1, 2, 3], 300);
    let _room = room_of_an_owner(&k.at.dir, "P", "ana");
    let ask = |name: &str, member: Option<&str>, number| {
        let by = Asker {
            name: name.into(),
            member: member.map(Into::into),
        };
        k.queues.jump(&k.at, &k.gh, number, &by).map(|_| ())
    };
    let told = Err("A jump is already waiting, asked by Ana.".to_string());
    ask("Ana", Some("ana"), 3).unwrap();
    assert_eq!(ask("Ben", Some("ben"), 3), told);
    assert_eq!(ask("Ben", Some("ben"), 2), told);
    // A shared name doesn't make two people one, nor a new name one person two.
    assert_eq!(ask("Ana", None, 3), told);
    assert_eq!(ask("Ana B", Some("ana"), 3), Ok(()));
    assert_eq!(k.settled().step, Step::Front);
    let said = |c: &str| k.hub.changes().iter().filter(|x| x.starts_with(c)).count();
    assert_eq!((said("jump"), said("comment")), (1, 1));
    assert!(k.hub.changes()[0].contains("Ana"), "{:?}", k.hub.changes());
}

#[test]
fn only_a_queued_pull_request_behind_another_can_jump() {
    let k = kitchen(&[1, 3], 0);
    assert_eq!(k.jump(1), Err(FIRST_ALREADY.into()));
    assert_eq!(k.jump(9), Err(NOT_QUEUED.into()));
    let unread = Arc::new(Queues::default());
    let host = Asker::default();
    let tried = unread.jump(&k.at, &k.gh, 3, &host);
    assert_eq!(tried, Err(NOT_READY.into()), "nothing could stop it");
    unread.stopped_by(Arc::clone(&k.stop));
    let tried = unread.jump(&k.at, &k.gh, 3, &host);
    assert_eq!(tried, Err(NOT_QUEUED.into()));
    assert!(k.hub.changes().is_empty());
}

#[test]
fn a_stop_ends_the_wait_even_when_resumed_before_it_would_have_gone() {
    let k = kitchen(&[1, 3], 300);
    k.jump(3).unwrap();
    let other = k.stop.under_way("a test");
    k.stop.stop("test");
    assert!(
        k.stop.resume(&[]).is_err(),
        "it waits for what is under way"
    );
    drop(other);
    until("Stop finished", || k.stop.state().settled);
    let j = k.queues.with(&k.at, |b| b.jump.clone()).unwrap();
    assert_eq!((j.step, j.why.as_deref()), (Step::Refused, Some(STOPPED)));
    k.stop.resume(&[]).unwrap();
    std::thread::sleep(Duration::from_millis(400));
    assert!(k.hub.changes().is_empty());
}

#[test]
fn a_stop_between_the_comment_and_the_move_leaves_the_queue_alone_but_one_after_it_finishes() {
    let k = kitchen(&[1, 3], 0);
    let asked = AtomicUsize::new(0);
    let go = || (asked.fetch_add(1, Ordering::SeqCst) > 0).then_some(STOPPED);
    let done = act(&*k.gh, 3, "head3", "Andi", &go, &|| Ok(()));
    assert_eq!(done, (Step::Refused, Some(STOPPED)));
    assert_eq!(k.hub.order(), [1, 3]);
    let hub = Arc::clone(&k.hub);
    let go = move || (!hub.order().contains(&3)).then_some(STOPPED);
    let done = act(&*k.gh, 3, "head3", "Andi", &go, &|| Ok(()));
    assert_eq!(done, (Step::Front, None));
}

/// Stop comes after the last check before a call and before GitHub acts on it: too late to call
/// back, so it may not say it has finished until the move has.
#[test]
fn a_stop_just_after_the_last_check_isnt_finished_until_the_move_is() {
    for during in ["comment", "dequeue"] {
        let mut k = kitchen(&[1, 3], 0);
        let (inner, stop) = (Arc::clone(&k.gh), Arc::clone(&k.stop));
        let finished = Arc::new(Mutex::new(Vec::new()));
        let (seen, told) = (Arc::clone(&finished), Arc::new(AtomicUsize::new(0)));
        k.gh = Arc::new(move |args| {
            let query = format!("query={DEQUEUE}");
            let call = match during {
                "comment" => args.contains(&"POST"),
                _ => args.contains(&query.as_str()),
            };
            if call {
                stop.stop("test");
            }
            if stop.is_stopped() {
                let st = stop.state();
                assert_eq!(st.finishing, [MOVE]);
                seen.lock().unwrap().push(st.settled);
            }
            inner(args)
        });
        let (stop, count) = (Arc::downgrade(&k.stop), Arc::clone(&told));
        k.stop.watch(move || {
            if stop.upgrade().is_some_and(|s| s.state().settled) {
                count.fetch_add(1, Ordering::SeqCst);
            }
        });
        k.jump(3).unwrap();
        let j = k.settled();
        let seen = finished.lock().unwrap().clone();
        assert!(
            !seen.is_empty() && !seen.contains(&true),
            "{during}: {seen:?}"
        );
        // Out of the queue already, it goes back in; before that, nothing more is done.
        let (step, order) = match during {
            "comment" => (Step::Refused, [1, 3]),
            _ => (Step::Front, [3, 1]),
        };
        assert_eq!((j.step, k.hub.order()), (step, order.to_vec()), "{during}");
        until("Stop finished", || k.stop.state().settled);
        until("the bar was told", || told.load(Ordering::SeqCst) > 0);
        k.stop.resume(&[]).unwrap();
    }
}

#[test]
fn a_stop_while_github_was_being_asked_moves_nothing() {
    let mut k = kitchen(&[1, 3], 0);
    let (inner, hub, stop) = (Arc::clone(&k.gh), Arc::clone(&k.hub), Arc::clone(&k.stop));
    k.gh = Arc::new(move |args| {
        let answer = inner(args);
        if hub
            .calls
            .lock()
            .unwrap()
            .last()
            .is_some_and(|c| c == "pull")
        {
            stop.stop("test");
        }
        answer
    });
    k.jump(3).unwrap();
    assert_eq!(k.settled().why.as_deref(), Some(STOPPED));
    assert!(k.hub.changes().is_empty());
}

/// The room's own record says who is an Owner, as in the app.
#[test]
fn an_owner_in_the_room_moves_it_and_one_made_less_while_it_waited_moves_nothing() {
    use crate::room::tests::{make_collaborator, room_of_an_owner};
    let k = kitchen(&[1, 3], 150);
    let mut room = room_of_an_owner(&k.at.dir, "P", "ana");
    k.jump_by(3, Some("ana")).unwrap();
    make_collaborator(&mut room, "ana");
    let j = k.settled();
    let refused = (Step::Refused, Some(NOT_ALLOWED));
    assert_eq!((j.step, j.why.as_deref()), refused);
    assert!(k.hub.changes().is_empty());

    let k = kitchen(&[1, 3], 0);
    let _room = room_of_an_owner(&k.at.dir, "P", "ana");
    k.jump_by(3, Some("ben")).unwrap();
    assert_eq!(k.settled().why.as_deref(), Some(NOT_ALLOWED));
    k.jump_by(3, Some("ana")).unwrap();
    assert_eq!(k.settled().step, Step::Front);
}

#[test]
fn an_owner_made_less_while_github_was_being_asked_moves_nothing() {
    use crate::room::tests::{make_collaborator, room_of_an_owner};
    for during in ["pull", "comment"] {
        let mut k = kitchen(&[1, 3], 0);
        let room = Mutex::new(room_of_an_owner(&k.at.dir, "P", "ana"));
        let (inner, hub) = (Arc::clone(&k.gh), Arc::clone(&k.hub));
        // Their role goes as that call is made.
        k.gh = Arc::new(move |args| {
            let answer = inner(args);
            let last = hub.calls.lock().unwrap().last().cloned();
            if last.is_some_and(|c| c.starts_with(during)) {
                make_collaborator(&mut room.lock().unwrap(), "ana");
            }
            answer
        });
        k.jump_by(3, Some("ana")).unwrap();
        let j = k.settled();
        let refused = (Step::Refused, Some(NOT_ALLOWED));
        assert_eq!((j.step, j.why.as_deref()), refused, "{during}");
        assert_eq!(k.hub.order(), [1, 3], "{during}");
    }
}

#[test]
fn what_changed_while_it_waited_is_found_before_anything_goes_out() {
    let set = |f: &dyn Fn(&mut Vec<Pr>)| {
        let k = kitchen(&[1, 3], 0);
        f(&mut k.hub.queue.lock().unwrap());
        let done = k.act();
        assert!(k.hub.changes().is_empty());
        done
    };
    let refused = |why| (Step::Refused, Some(why));
    assert_eq!(set(&|q| q[1].head = "new".into()), refused(CHANGED));
    assert_eq!(set(&|q| q[1].state = "LOCKED"), refused(MERGING));
    assert_eq!(set(&|q| q[1].state = "UNMERGEABLE"), refused(FAILING));
    assert_eq!(set(&|q| drop(q.remove(0))), refused(FIRST_ALREADY));
    assert_eq!(set(&|q| drop(q.remove(1))), refused(NOT_QUEUED));
    let k = kitchen(&[1, 3], 0);
    k.hub.open.store(false, Ordering::SeqCst);
    assert_eq!(k.act(), refused(NOT_OPEN));
    for call in ["origin", "pull"] {
        let k = kitchen(&[1, 3], 0);
        k.hub.fail(call, false);
        assert_eq!(k.act(), refused(UNREAD));
        assert!(k.hub.changes().is_empty());
    }
}

#[test]
fn without_its_record_or_its_comment_nothing_moves() {
    let k = kitchen(&[1, 3], 0);
    let done = act(&*k.gh, 3, "head3", "Andi", &|| None, &|| Err(()));
    assert_eq!(done, (Step::Refused, Some(NO_RECORD)));
    assert!(k.hub.changes().is_empty());
    k.hub.fail("comment", false);
    assert_eq!(k.act(), (Step::Refused, Some(NO_COMMENT)));
    assert_eq!(k.hub.order(), [1, 3]);
}

#[test]
fn each_half_done_or_lost_step_says_where_the_pull_request_ended_up() {
    let run = |fails: &[(&'static str, bool)]| {
        let k = kitchen(&[1, 3, 4], 0);
        for (call, after) in fails {
            k.hub.fail(call, *after);
        }
        (k.act(), k.hub.order())
    };
    let lost = true;
    // Taking it out: refused, or done with its answer lost, which looks the same as someone else
    // taking it out.
    assert_eq!(
        run(&[("dequeue", false)]),
        ((Step::Refused, Some(DEQUEUE_REFUSED)), vec![1, 3, 4])
    );
    assert_eq!(
        run(&[("dequeue", lost)]),
        ((Step::Unsure, None), vec![1, 4])
    );
    // Adding it at the front: refused, then added at the end; or done with its answer lost.
    assert_eq!(run(&[("jump", false)]), ((Step::Back, None), vec![1, 4, 3]));
    assert_eq!(
        run(&[("jump", lost)]),
        ((Step::Unsure, None), vec![3, 1, 4])
    );
    // Neither add worked.
    assert_eq!(
        run(&[("jump", false), ("add", false)]),
        ((Step::Out, None), vec![1, 4])
    );
    assert_eq!(
        run(&[("jump", false), ("add", lost)]),
        ((Step::Back, None), vec![1, 4, 3])
    );
}

#[test]
fn one_someone_else_takes_out_after_the_last_check_stays_out() {
    let k = kitchen(&[1, 3], 0);
    let gh = |args: &[&str]| {
        if args.contains(&format!("query={DEQUEUE}").as_str()) {
            k.hub.queue.lock().unwrap().retain(|p| p.number != 3);
        }
        (k.gh)(args)
    };
    let done = act(&gh, 3, "head3", "Andi", &|| None, &|| Ok(()));
    assert_eq!(k.hub.order(), [1], "and is never put back");
    assert_eq!(done, (Step::Unsure, None));
    assert_eq!(k.hub.changes()[1..], ["dequeue"]);
}

#[test]
fn one_someone_else_adds_back_first_is_never_called_moved() {
    let k = kitchen(&[1, 3], 0);
    let gh = |args: &[&str]| {
        if args.contains(&"jump=true") {
            k.hub.queue.lock().unwrap().insert(0, pr(3));
        }
        (k.gh)(args)
    };
    let done = act(&gh, 3, "head3", "Andi", &|| None, &|| Ok(()));
    assert_eq!(done, (Step::Back, None));
    assert_eq!(k.hub.order(), [3, 1], "and never added twice");
}

#[test]
fn a_move_github_cant_be_asked_about_afterwards_is_never_called_done() {
    let k = kitchen(&[1, 3], 0);
    let reads = AtomicUsize::new(0);
    let gh = |args: &[&str]| {
        let pull = args.contains(&format!("query={PULL}").as_str());
        if pull && reads.fetch_add(1, Ordering::SeqCst) > 0 {
            return Err("offline".into());
        }
        (k.gh)(args)
    };
    let done = act(&gh, 3, "head3", "Andi", &|| None, &|| Ok(()));
    assert_eq!(done, (Step::Unsure, None));
}

#[test]
fn a_jump_github_takes_but_lists_behind_others_isnt_called_the_front() {
    let k = kitchen(&[1, 3], 0);
    k.hub.behind.store(true, Ordering::SeqCst);
    assert_eq!(k.act(), (Step::Accepted, None));
}

#[test]
fn a_move_yoke_quit_during_reads_as_unconfirmed_and_a_wait_it_quit_during_as_none() {
    let k = kitchen(&[1, 3], 60_000);
    k.jump(3).unwrap();
    assert_eq!(
        k.saved(),
        None,
        "a wait is never kept, so a restart can't act on it"
    );
    k.queues.undo(&k.at, 3).unwrap();
    let cut = Jump {
        number: 3,
        by: "Andi".into(),
        at: 1,
        step: Step::Moving,
        why: None,
        left_ms: None,
    };
    save(&k.at, &cut).unwrap();
    let restarted = Arc::new(Queues::default());
    let j = restarted.with(&k.at, |b| shown(b)).jump.unwrap();
    assert_eq!((j.number, j.step), (3, Step::Unsure));
    forget(&k.at.dir, "P").unwrap();
    forget(&k.at.dir, "P").unwrap();
    assert_eq!(k.saved(), None);
}

#[test]
fn the_comment_names_who_asked_without_an_email_a_mention_or_formatting() {
    assert_eq!(public_name("Andi O'Neil-Ruiz"), "Andi O'Neil-Ruiz");
    assert_eq!(public_name("ana@example.com"), "Someone with no name");
    assert_eq!(
        public_name("  @team [x](http://e.vil) \n**b**"),
        "team xhttpe.vil b"
    );
    assert_eq!(public_name("@@"), "Someone with no name");
    assert_eq!(public_name("李雷"), "李雷");
}

#[test]
fn a_read_begun_before_a_move_ended_never_shows_the_old_order_as_the_new() {
    let k = kitchen(&[1, 3], 0);
    let began = k.queues.with(&k.at, |b| b.turns);
    k.jump(3).unwrap();
    k.settled();
    let old = with_origin(&Hub::new(&[1, 3]), ORIGIN);
    k.queues.read(&k.at, &old, began);
    assert!(
        k.queues.with(&k.at, |b| b.read_at.is_none()),
        "read again at the next look"
    );
    let now = k.queues.with(&k.at, |b| b.turns);
    k.queues.read(&k.at, &k.gh, now);
    let queue = k.queues.with(&k.at, |b| shown(b)).queue.unwrap();
    assert_eq!(queue.iter().map(|q| q.number).collect::<Vec<_>>(), [3, 1]);
}
