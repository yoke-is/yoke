//! Instant replies, from the host's message to its answer.

use super::*;
use crate::chat::{HostMessage, InstantReplies};
use crate::front_facts::{Asked, Facts};
use crate::instant::pool::tests::{open_on, wait_for, Fake, Play};
use std::sync::Arc;

const NEXT: &str = "And why is the header slow?";

struct Desk {
    dir: tempfile::TempDir,
    bridge: Arc<KitchenBridge>,
    threads: Arc<Threads>,
    project: Project,
    all: Arc<InstantReplies>,
    facts: Arc<Facts>,
    node: Arc<Fake>,
}

/// `inside`, once nothing else holds it.
fn alone<T>(mut shared: Arc<T>) -> T {
    let until = std::time::Instant::now() + crate::instant::pool::tests::HANG;
    loop {
        shared = match Arc::try_unwrap(shared) {
            Ok(inside) => return inside,
            Err(shared) => shared,
        };
        assert!(std::time::Instant::now() < until, "something still runs");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

impl Desk {
    /// A project whose sessions all do as `play` says. Nothing is ready for it yet.
    fn new(play: Play) -> Desk {
        let World {
            rig,
            project,
            threads,
            ..
        } = World::on(LOCAL);
        let Rig { dir, bridge } = rig;
        let (bridge, threads) = (Arc::new(bridge), Arc::new(threads));
        let (pool, _set, node) = open_on(&["a", "b"]);
        node.plays
            .lock()
            .unwrap()
            .extend([("a", play.clone()), ("b", play)]);
        let pool = Arc::new(pool);
        let facts = Facts::new(bridge.clone(), threads.clone());
        let all = Arc::new(InstantReplies::with(
            bridge.clone(),
            threads.clone(),
            facts.clone(),
            Box::new(move || pool.clone()),
        ));
        Desk {
            dir,
            bridge,
            threads,
            project,
            all,
            facts,
            node,
        }
    }

    fn ready(&self) {
        self.all.ready(&self.project.id);
        self.listed();
    }

    fn listed(&self) {
        wait_for("the agents", || {
            self.facts.status(&self.project.id).is_some()
        });
    }

    fn off_switch(&self) -> std::path::PathBuf {
        self.bridge.store().dir().join(crate::chat::FRONT_LINE_OFF)
    }

    /// Send as the window's command does. The message's id, and whether it went the usual way.
    fn sends(&self, text: &str, cook: Option<&str>, channel: Option<&str>) -> (String, bool) {
        self.sends_as(HostMessage {
            cook,
            channel,
            ..self.message(text)
        })
    }

    fn message<'a>(&'a self, text: &'a str) -> HostMessage<'a> {
        HostMessage {
            thread: &self.project.id,
            several: false,
            sketched: false,
            text,
            context: None,
            cook: None,
            channel: None,
            id: Some(crate::store::new_id()),
        }
    }

    fn sends_as(&self, m: HostMessage) -> (String, bool) {
        let (id, text, cook) = (m.id.clone().unwrap(), m.text, m.cook);
        let mut usual = false;
        let sent = self.all.send_or(&self.project, m, |id| {
            usual = true;
            let (b, p) = (&self.bridge, &self.project);
            (self.threads).send_from_host(b, &p.id, p, cook, text, None, None, &[], true, id)
        });
        assert!(matches!(sent.unwrap(), Event::Sent { id: i, .. } if i == id));
        (id, usual)
    }

    /// Whether `text` is left to the usual path, which here does nothing.
    fn leaves(&self, text: &str) -> bool {
        let mut usual = false;
        let sent = self.all.send_or(&self.project, self.message(text), |_| {
            usual = true;
            Err(BridgeError::Failed("not sent".into()))
        });
        assert_eq!(sent.is_err(), usual);
        usual
    }

    fn record(&self, id: &str) -> Option<Record> {
        self.threads.handoff_records().peek(id).unwrap()
    }

    /// What is left once the front line is gone, going on with message `id`.
    fn world(self, id: String) -> World {
        self.facts.unwatch(&self.project.id);
        drop((self.all, self.facts, self.node));
        World {
            rig: Rig {
                dir: self.dir,
                bridge: alone(self.bridge),
            },
            project: self.project,
            threads: alone(self.threads),
            id,
            ahead: 0,
            session: false,
            crashed: false,
            ran: 0,
            read: Vec::new(),
        }
    }
}

#[test]
fn turned_off_the_next_message_goes_the_usual_way_and_an_open_handoff_still_finishes() {
    let d = Desk::new(Play::Says(&["HANDOFF lead\n", "Dragon has it."]));
    d.ready();
    let (first, usual) = d.sends(WORDS, None, None);
    assert!(!usual);
    wait_for("the handoff", || {
        d.record(&first).and_then(|r| r.state()) == Some(State::Queued)
    });
    assert_eq!(d.node.given().len(), 1);

    fs::write(d.off_switch(), "").unwrap();
    let (second, usual) = d.sends(NEXT, None, None);
    assert!(usual);
    assert_eq!(d.record(&second), None);
    assert_eq!(d.node.given().len(), 1, "no session saw it");

    let mut w = d.world(first);
    let tickets = w.tickets();
    assert_eq!(tickets.len(), 2);
    assert!(tickets[1].1.contains(NEXT), "its words are in its ticket");
    assert_eq!(w.progress(), Some(Progress::Sent));
    w.finish();
    assert_eq!(w.progress(), Some(Progress::Answered));
    assert!(w
        .replies()
        .iter()
        .any(|(_, text, _)| text == "Dragon has it."));
}

#[test]
fn a_session_answers_or_passes_on_what_it_may_have_and_the_rest_goes_the_usual_way() {
    let d = Desk::new(Play::Says(&["ANSWER\n", "It is in review."]));
    let (dir, p) = (d.bridge.store().dir().to_path_buf(), d.project.id.clone());
    let channel = |name: &str, agents: Option<&[&str]>, people: Option<&[&str]>| {
        let list = |l: &[&str]| l.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let added = crate::channels::add(&dir, &p, name, agents.map(list), people.map(list), "Ana");
        added.unwrap().0.id
    };
    let private = channel("Private", None, Some(&["m7"]));
    let few = channel("Few", Some(&["eng1"]), None);
    let open = channel("Launch", None, None);
    d.ready();

    let (id, usual) = d.sends(WORDS, None, Some(&open));
    assert!(!usual);
    wait_for("the answer", || {
        d.record(&id).is_some_and(|r| r.is_settled())
    });
    let count = || fs::read_to_string(d.dir.path().join("count")).unwrap_or_default();
    assert_eq!(count(), "", "answered with no ticket");

    // The person chose the agent, so whatever the session says it gets the message.
    let (id, usual) = d.sends("Please check the badge", Some("eng1"), None);
    assert!(!usual);
    wait_for("the handoff", || {
        d.record(&id).and_then(|r| r.state()) == Some(State::Queued)
    });
    assert_eq!(d.record(&id).unwrap().handoff.unwrap().to.name, "eng1");

    let given = d.node.given().len();
    assert!(d.sends("In private", None, Some(&private)).1);
    assert!(d.sends("To the few", Some("eng1"), Some(&few)).1);
    // Nobody waits on an agent for one to the project's people.
    assert!(d.sends("@all-people lunch at noon?", None, None).1);
    let from = crate::chat::FromImessage {
        chat: "c".into(),
        message: "m".into(),
        sent: None,
    };
    let iphone = imessage_text(&from, "Book the clinic");
    assert!(d.leaves(&iphone));
    let note = Event::Sent {
        id: crate::store::new_id(),
        at: now_ms(),
        text: iphone,
        to: p.clone(),
        label: "Dragon".into(),
        cook: None,
        context: None,
        author: d.bridge.host_author(),
        ticket: None,
        group_id: None,
        unwatched: false,
    };
    d.threads.append(&p, std::slice::from_ref(&note)).unwrap();
    let Event::Sent { id: iphone, .. } = &note else {
        unreachable!()
    };
    assert!(d.leaves(&format!("About msg-{iphone}: which one?")));
    for (several, sketched) in [(true, false), (false, true)] {
        let words = format!("To each of you {several}");
        let m = HostMessage {
            several,
            sketched,
            ..d.message(&words)
        };
        assert!(d.sends_as(m).1);
    }
    d.bridge.set_ai_enabled(false).unwrap();
    assert!(d.sends("With AI off", None, None).1);
    assert_eq!(d.node.given().len(), given);
}

#[test]
fn a_message_never_waits_for_a_swarm_that_hasn_t_listed_its_agents() {
    let d = Desk::new(Play::Says(&["ANSWER\n", "zqxv"]));
    let at = d.dir.path().display().to_string();
    let hook = format!("while [ ! -e '{at}/go' ]; do sleep 0.05; done\nexit 99\n");
    fs::write(d.dir.path().join("kitchen-hook"), hook).unwrap();
    let began = std::time::Instant::now();
    assert!(d.leaves(WORDS));
    assert!(began.elapsed() < std::time::Duration::from_secs(10));
    assert_eq!(d.node.given().len(), 0);

    // That one readied the project, so the next is answered.
    fs::write(d.dir.path().join("go"), "").unwrap();
    d.listed();
    assert!(!d.sends(NEXT, None, None).1);
}

#[test]
fn every_hosted_project_has_it_but_one_with_no_agents_or_on_the_server() {
    let d = Desk::new(Play::Says(&["ANSWER\n", "zqxv"]));
    d.ready();
    assert!(d.bridge.front_line(&d.project));
    let none = crate::store::KitchenRef::no_swarm("q");
    let p = d.bridge.store().add_project("Q", "/q", none).unwrap();
    assert!(!d.bridge.front_line(&p));

    let file = crate::project_chat::path(d.bridge.store().dir(), &d.project.id);
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "{}").unwrap();
    assert!(!d.bridge.front_line(&d.project));
    assert!(d.leaves(WORDS));
}

#[test]
fn words_of_invited_people_and_words_for_people_alone_never_go_with_a_later_message() {
    let d = Desk::new(Play::Says(&["ANSWER\n", "Friday."]));
    let (p, host) = (d.project.id.clone(), d.bridge.host_author());
    let sam = Author::guest("m7", "Sam");
    let sent = |text: &str, author: &Author, unwatched: bool| Event::Sent {
        id: crate::store::new_id(),
        at: now_ms(),
        text: text.into(),
        to: p.clone(),
        label: "Dragon".into(),
        cook: None,
        context: None,
        author: author.clone(),
        ticket: None,
        group_id: None,
        unwatched,
    };
    let theirs = sent("The zqxvguest page is broken", &sam, false);
    let people = sent("@Sam the zqxvpeople lunch is at noon", &host, true);
    let steer = Event::Steered {
        id: crate::store::new_id(),
        at: now_ms(),
        text: "Try the zqxvsteer one".into(),
        to: p.clone(),
        label: "Dragon".into(),
        cook: "eng1".into(),
        entered: true,
        author: sam.clone(),
    };
    let bot = Event::Bot {
        id: crate::store::new_id(),
        at: now_ms(),
        alias: "ada".into(),
        role: "me".into(),
        from: "Sam".into(),
        text: "Is the zqxvbot build done?".into(),
        author: sam.clone(),
    };
    let eligible = sent("The zqxvhost release is on Friday", &host, false);
    let quoting = |e: &Event| {
        let id = crate::channels::message_of(e).unwrap();
        format!("[Quoted Yoke message]\n{{\"source\":\"message|{id}\",\"text\":\"zqxvquote\"}}")
    };
    let selected =
        "[Selected in Yoke]\nIn Chat\n{\"kind\":\"region\",\"text\":\"The zqxvguest page\"}";
    let mut apart = [&theirs, &people, &steer, &bot].map(quoting).to_vec();
    apart.push(selected.into());
    let quotes_own = quoting(&eligible);
    d.threads
        .append(&p, &[theirs, people, steer, bot, eligible])
        .unwrap();
    d.ready();
    let known = || {
        let host = d.bridge.host_author();
        let asked = Asked {
            project: &p,
            channel: crate::channels::GENERAL,
            author: &host,
            message: WORDS,
        };
        (d.facts.snapshot(&asked)).is_ok_and(|s| s.changing.contains("zqxvhost"))
    };
    wait_for("the chat", known);

    let (id, usual) = d.sends(WORDS, None, None);
    assert!(!usual);
    wait_for("the answer", || {
        d.record(&id).is_some_and(|r| r.is_settled())
    });
    let given = d.node.words();
    assert_eq!(given.len(), 1);
    assert!(given[0].contains("zqxvhost"), "{}", given[0]);
    for word in ["zqxvguest", "zqxvpeople", "zqxvsteer", "zqxvbot", "Sam"] {
        assert!(!given[0].contains(word), "{word} in {}", given[0]);
    }

    // A quote of one brings its words, and so may what was selected in the window.
    for context in &apart {
        let context = Some(context.as_str());
        let m = HostMessage {
            context,
            ..d.message(NEXT)
        };
        assert!(d.sends_as(m).1);
    }
    assert_eq!(d.node.words().len(), 1);
    let context = Some(quotes_own.as_str());
    let m = HostMessage {
        context,
        ..d.message(NEXT)
    };
    assert!(!d.sends_as(m).1);
}
