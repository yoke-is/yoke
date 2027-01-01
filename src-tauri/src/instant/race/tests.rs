use super::*;
use crate::instant::record::Target;
use std::cell::RefCell;

fn ms(n: u64) -> Duration {
    Duration::from_millis(n)
}

fn on(id: &str, account: &str) -> Session {
    let account = AccountId::try_from(account.to_string()).unwrap();
    Session::spare(id, "mac", "claude", "m", account)
}

/// What a race did, in order.
#[derive(Default)]
struct Log(Mutex<Vec<String>>);

impl Log {
    fn add(&self, what: impl Into<String>) {
        self.0.lock().unwrap().push(what.into());
    }

    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

#[derive(Default)]
struct Paper {
    log: Log,
    decided: Mutex<bool>,
    hidden: Mutex<bool>,
}

impl Side for Paper {
    fn turn(&self, _: bool) -> Result<String, String> {
        unreachable!()
    }

    fn line(&self, heard: &Heard) -> Option<Line> {
        let lead = Target {
            name: "sous".into(),
            researcher: false,
            words: false,
        };
        match heard {
            Heard::Nothing => None,
            Heard::Unusable => Some(Line::Unusable),
            Heard::Said(Said::Answer, _) => Some(Line::Answer),
            Heard::Said(..) => Some(Line::Handoff(lead)),
        }
    }

    fn decide(&self, session: &str, line: Line) -> io::Result<bool> {
        self.log.add(format!("decide {session}"));
        let was = std::mem::replace(&mut *self.decided.lock().unwrap(), true);
        Ok(!was && line != Line::Unusable)
    }

    fn write(&self, _: &str, text: &str) -> io::Result<bool> {
        self.log.add(format!("write {text}"));
        Ok(!*self.hidden.lock().unwrap())
    }

    fn finish(&self, _: &str, text: &str) -> io::Result<bool> {
        self.log.add(format!("finish {text}"));
        Ok(true)
    }

    fn ended(&self, session: &str) -> io::Result<()> {
        self.log.add(format!("ended {session}"));
        Ok(())
    }

    fn go_on(&self) -> io::Result<()> {
        self.log.add("yoke decides");
        Ok(())
    }

    fn reading(&self) {
        self.log.add("reading");
    }

    fn clear(&self) {
        self.log.add("clear");
    }

    fn reached(&self, _: Stage, _: Option<&Session>) {}
}

#[derive(Default)]
struct Asked(RefCell<Vec<String>>);

impl Asked {
    fn take(&self) -> Vec<String> {
        self.0.take()
    }
}

impl Lanes for Asked {
    fn start(&self, than: &AccountId, _: Duration) {
        self.0.borrow_mut().push(format!("not {}", than.as_str()));
    }

    fn end(&self, session: &str) {
        self.0.borrow_mut().push(format!("end {session}"));
    }

    fn close(&self, keep: Option<&str>) {
        let keep = keep.unwrap_or("none");
        self.0.borrow_mut().push(format!("keep {keep}"));
    }
}

fn wrote(id: &str, text: &str) -> Event {
    Event::Wrote(id.into(), text.into())
}

fn failed(id: &str) -> Event {
    let why = "You hit your limit".into();
    Event::Done(
        id.into(),
        Err(Failed {
            reason: Reason::Failed,
            why,
        }),
    )
}

#[test]
fn a_silent_session_gets_company_then_yokes_line_then_yokes_decision_each_on_time() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    assert_eq!(race.due(), ms(1_200));
    race.tick(ms(1_199));
    assert_eq!(asked.take(), [""; 0]);
    race.tick(ms(1_200));
    assert_eq!(asked.take(), ["not a"]);
    race.event(Event::Began(on("two", "b")), ms(1_250));
    assert_eq!(race.due(), ms(1_800));
    race.tick(ms(1_799));
    assert_eq!(paper.log.take(), [""; 0]);
    race.tick(ms(1_800));
    assert_eq!(paper.log.take(), ["reading"]);
    assert_eq!(race.due(), ms(8_000));
    race.tick(ms(7_999));
    assert!(!race.over);
    race.tick(ms(8_000));
    assert!(race.over);
    assert_eq!(paper.log.take(), ["yoke decides", "clear"]);
    assert_eq!(asked.take(), ["keep none"]);
}

#[test]
fn words_in_time_mean_no_second_session_and_no_line() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.event(wrote("one", "ANSWER\nIt"), ms(900));
    race.show();
    race.tick(ms(5_000));
    race.event(
        Event::Done("one".into(), Ok("ANSWER\nIt is.".into())),
        ms(5_001),
    );
    assert_eq!(
        paper.log.take(),
        ["decide one", "write It", "finish It is."]
    );
    assert_eq!(asked.take(), ["keep one"]);
    assert!(race.over);
}

#[test]
fn a_decision_without_words_still_gets_the_line_and_the_reply_takes_its_place() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.event(wrote("one", "ANSWER\n"), ms(900));
    race.show();
    race.tick(ms(1_800));
    assert_eq!(paper.log.take(), ["decide one", "reading"]);
    race.event(wrote("one", "ANSWER\nIt"), ms(1_900));
    race.show();
    race.event(
        Event::Done("one".into(), Ok("ANSWER\nIt is.".into())),
        ms(2_000),
    );
    assert_eq!(paper.log.take(), ["write It", "finish It is."]);
    assert_eq!(asked.take(), ["keep one"], "a decided message isn't raced");
}

#[test]
fn the_second_line_is_thrown_away() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.tick(ms(1_200));
    race.event(Event::Began(on("two", "b")), ms(1_250));
    race.event(wrote("two", "ANSWER\nYes"), ms(1_300));
    race.event(wrote("one", "HANDOFF lead\nNo"), ms(1_300));
    race.event(
        Event::Done("one".into(), Ok("HANDOFF lead\nNo".into())),
        ms(1_300),
    );
    race.show();
    assert_eq!(paper.log.take(), ["decide two", "write Yes"]);
    assert_eq!(asked.take(), ["not a", "keep two"]);
}

#[test]
fn a_line_that_decides_nothing_counts_only_when_no_other_session_can_do_better() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.tick(ms(1_200));
    race.event(wrote("one", "Well,\n"), ms(1_250));
    assert_eq!(asked.take(), ["not a", "end one"]);
    race.event(Event::Began(on("two", "b")), ms(1_300));
    race.event(wrote("two", "Hm.\n"), ms(1_400));
    assert_eq!(paper.log.take(), ["decide two"]);
    assert!(race.over);
}

#[test]
fn a_session_that_fails_before_its_decision_is_replaced_at_most_twice() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.event(failed("one"), ms(300));
    assert_eq!(asked.take(), ["not a"]);
    race.event(Event::Began(on("two", "b")), ms(310));
    race.event(failed("two"), ms(400));
    assert_eq!(asked.take(), ["not b"]);
    race.event(Event::Began(on("three", "a")), ms(410));
    race.event(failed("three"), ms(500));
    assert_eq!(asked.take(), ["keep none"]);
    assert_eq!(paper.log.take(), ["yoke decides"]);
    assert!(race.over);
}

#[test]
fn a_session_that_fails_beside_another_leaves_the_message_to_that_one() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.tick(ms(1_200));
    race.event(failed("one"), ms(1_210));
    assert_eq!(asked.take(), ["not a"], "one is on its way");
    race.event(Event::NoSession(NoSession::Late), ms(1_220));
    assert_eq!(asked.take(), ["not a"], "and it didn't come");
    race.event(Event::NoSession(NoSession::Late), ms(1_230));
    assert_eq!(paper.log.take(), ["yoke decides"]);
}

#[test]
fn a_winner_that_fails_isn_t_raced_again() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.event(wrote("one", "ANSWER\nIt"), ms(300));
    race.show();
    race.event(failed("one"), ms(400));
    assert_eq!(
        paper.log.take(),
        ["decide one", "write It", "ended one", "clear"]
    );
    assert_eq!(asked.take(), ["keep one"]);
    assert!(race.over);
}

#[test]
fn a_reply_that_ends_on_another_decision_than_yoke_acted_on_isn_t_used() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.event(wrote("one", "ANSWER\n"), ms(300));
    let end = Ok("HANDOFF lead\nThe lead has it.".into());
    race.event(Event::Done("one".into(), end), ms(400));
    assert_eq!(paper.log.take(), ["decide one", "ended one"]);
}

#[test]
fn words_that_may_not_show_end_the_session_and_go() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.event(wrote("one", "ANSWER\nIt"), ms(300));
    race.show();
    *paper.hidden.lock().unwrap() = true;
    race.event(wrote("one", "ANSWER\nIt is"), ms(400));
    race.show();
    assert_eq!(asked.take(), ["keep one", "end one"]);
    assert_eq!(paper.log.take().last().unwrap(), "clear");
    assert!(race.over);
}

#[test]
fn a_reply_that_isn_t_whole_in_time_ends_with_its_session() {
    let (paper, asked) = (Paper::default(), Asked::default());
    let mut race = Race::new(&paper, &asked, TIMES, on("one", "a"));
    race.event(wrote("one", "ANSWER\nIt"), ms(300));
    race.show();
    assert_eq!(race.due(), ms(30_000));
    race.tick(ms(29_999));
    assert!(!race.over);
    race.tick(ms(30_000));
    assert_eq!(asked.take(), ["keep one", "end one"]);
    assert_eq!(
        paper.log.take(),
        ["decide one", "write It", "ended one", "clear"]
    );
    assert!(race.over);
}

#[test]
fn a_session_that_comes_too_late_is_ended_unless_it_is_the_conversation_s_own() {
    use crate::instant::pool::tests::{open_on, scope, wait_for, HANG};
    use crate::instant::scope::Writer;
    let (pool, _set, node) = open_on(&["a", "b"]);
    let general = scope("general", Writer::Host);
    let gate = Mutex::new(Gate {
        closed: true,
        on: Vec::new(),
    });
    let (tell, events) = mpsc::channel();
    let late = || {
        let taken = pool.take(&general, HANG).unwrap();
        let id = taken.session().session.clone();
        give(&pool, taken, &Paper::default(), &gate, &tell, true);
        id
    };
    let unused = late();
    wait_for("its end", || !node.runs(&unused));
    let taken = pool.take(&general, HANG).unwrap();
    let own = taken.session().session.clone();
    taken.send("Hello?", |_| {}).unwrap();
    assert_eq!(late(), own);
    assert_eq!(pool.take(&general, HANG).unwrap().session().session, own);
    assert!(events.try_recv().is_err());
}
