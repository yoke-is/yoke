//! Messages to an Owner's own agent, from the host's app to that Owner's node and back, with a
//! stand-in for the node: no agent runs.

use super::*;
use crate::chat::Author;
use crate::guest::asks::{step, Done, OwnNode, OwnRun};
use crate::risk::Autonomy;
use crate::room::{Ack, OwnerAgentRef, RoomRole::*};
use std::cell::{Cell, RefCell};

/// The node of the agent's owner, and what they let run.
struct FakeNode {
    lets: Cell<bool>,
    /// The answer to a message; `Later` as of an agent at work.
    taken: RefCell<Taken>,
    said: RefCell<Option<Said>>,
    found: RefCell<Option<Result<OwnRun, String>>>,
    asked_for: RefCell<Vec<String>>,
    messages: RefCell<Vec<(String, String, String)>>,
    stopped: RefCell<Vec<String>>,
    stops: Cell<bool>,
}

impl FakeNode {
    fn new(lets: bool) -> FakeNode {
        FakeNode {
            lets: Cell::new(lets),
            taken: RefCell::new(Taken::Yes),
            said: RefCell::new(Some(Said::Working)),
            found: RefCell::new(Some(Ok(OwnRun {
                id: "node-1".into(),
                project: "home".into(),
            }))),
            asked_for: RefCell::default(),
            messages: RefCell::default(),
            stopped: RefCell::default(),
            stops: Cell::new(true),
        }
    }

    fn answers(&self, text: &str) {
        *self.said.borrow_mut() = Some(Said::Answer(text.into()));
    }

    /// The words of each message the agent was woken with, last line only.
    fn words(&self) -> Vec<String> {
        (self.messages.borrow().iter())
            .map(|m| m.2.lines().last().unwrap().to_string())
            .collect()
    }
}

impl OwnNode for FakeNode {
    fn find(&self, pinned: &str) -> Option<Result<OwnRun, String>> {
        self.asked_for.borrow_mut().push(pinned.into());
        self.found.borrow().clone()
    }
    fn lets(&self, project: &str, _: &str, _: &str) -> bool {
        assert_eq!(
            project, "home",
            "the owner's own project, not the shared one"
        );
        self.lets.get()
    }
    fn level(&self, _: &str, _: &str) -> Result<Autonomy, String> {
        Ok(Autonomy::Teammate)
    }
    fn message(
        &self,
        run: &str,
        agent: &str,
        text: &str,
        _: Autonomy,
        _: &dyn Fn() -> bool,
    ) -> Taken {
        let sent = (run.to_string(), agent.to_string(), text.to_string());
        self.messages.borrow_mut().push(sent);
        self.taken.borrow().clone()
    }
    fn said(&self, _: &str) -> Option<Said> {
        self.said.borrow().clone()
    }
    fn stop(&self, run: &str) -> bool {
        self.stopped.borrow_mut().push(run.into());
        self.stops.get()
    }
}

/// The host's app, and Sam (`m1`), an Owner whose own agent scout is in the project, beside Kim
/// (`m2`), a Collaborator.
struct Two {
    d: tempfile::TempDir,
    h: HostRoom,
    g: Mutex<GuestRoom>,
    relay: crate::room::tests::FakeMembers,
    sous: FakeSous,
    seq: u64,
}

impl Two {
    fn new() -> Two {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let (relay, sous) = (people(Owner, Collaborator), FakeSous::default());
        h.refresh(&relay).unwrap();
        for m in ["m1", "m2"] {
            h.admit(m, &sous, &relay).1.unwrap();
        }
        let hello = Frame {
            channels: Some(true),
            ..host_hello_as("host-1")
        };
        h.on_frame(hello, &sous, &relay);
        g.hello(true, Some("host-1"), Some(Owner));
        g.set_dm_relay(true);
        (g.caught_up, g.saved_until) = (Some(Instant::now()), Instant::now());
        g.offer("scout", &[("scout".into(), "claude".into())])
            .unwrap();
        g.pin_offer("scout", Some("node-1".into()));
        let mut two = Two {
            d,
            h,
            g: Mutex::new(g),
            relay,
            sous,
            seq: 0,
        };
        two.trade();
        two
    }

    /// What Sam's Yoke has on its way, through the relay to the host, and the host's frames back.
    fn trade(&mut self) {
        let out = self.g.lock().unwrap().outgoing(&HashSet::new());
        for f in relayed(
            out.into_iter().map(|(_, f)| f).collect(),
            "m1",
            &mut self.seq,
        ) {
            let back = self.h.on_frame(f, &self.sous, &self.relay);
            self.deliver(back);
        }
    }

    /// Sam's Yoke tells the host's what one before v0.1.36 does: nothing of messages for agents.
    fn an_older_yoke_says_it_reads(&mut self) {
        let said = serde_json::json!({"kind": "reads", "from": "m1", "to": "host-1"});
        let body = self.g.lock().unwrap().key.seal(
            Sender::Guest,
            "dm",
            ROOM,
            "dc-1",
            said.to_string().as_bytes(),
        );
        let older = Frame {
            kind: "dm".into(),
            body: Some(body),
            ..Default::default()
        };
        for f in relayed(vec![older], "m1", &mut self.seq) {
            self.h.on_frame(f, &self.sous, &self.relay);
        }
    }

    /// Sam's Yoke quits and opens again, on what it saved; what it then says of what it can read.
    fn sams_yoke_restarts(&mut self) -> Vec<Frame> {
        let mut g = load_first(&self.d.path().join("guest")).unwrap().unwrap();
        g.hello(true, Some("host-1"), Some(Owner));
        g.set_dm_relay(true);
        (g.caught_up, g.saved_until) = (Some(Instant::now()), Instant::now());
        let said = g.say_reads();
        self.g = Mutex::new(g);
        said.into_iter().collect()
    }

    fn deliver(&mut self, frames: Vec<Frame>) {
        for f in relayed(frames, "host-1", &mut self.seq) {
            self.g.lock().unwrap().on_frame(f, Instant::now());
        }
    }

    /// Sam's Yoke takes `kept` from the relay, which has more to send unless `all`.
    fn gets(&mut self, kept: &[Frame], all: bool) {
        let mut g = self.g.lock().unwrap();
        for f in kept {
            g.on_frame(f.clone(), Instant::now());
        }
        g.caught_up = None;
        if all {
            let refusal = r#"{"type":"error","error":"bad_type"}"#;
            g.on_frame(serde_json::from_str(refusal).unwrap(), Instant::now());
        }
    }

    /// Kim's message to scout, as the host's app takes it from Kim's.
    fn kim_asks(&mut self, text: &str, channel: Option<&str>) -> Result<String, String> {
        let (id, frames) = self.h.ask_owner_agent(
            &Author::guest("m2", "Kim"),
            Some("m2"),
            &scout(),
            text,
            None,
            channel,
            &self.sous,
        )?;
        self.deliver(frames);
        Ok(id)
    }

    /// Kim's message to scout in `channel`, written there in private, as Kim's Yoke sends it.
    fn kim_sends(&mut self, text: &str, channel: &str) {
        let body = serde_json::json!({
            "text": text, "to": crate::room::to_people(None), "channel": channel,
            "agent": {"member": "m1", "name": "scout"},
        });
        let key = self.g.lock().unwrap().key.clone();
        let f = Frame {
            v: 1,
            kind: "send".into(),
            body: Some(key.seal(
                Sender::Guest,
                "send",
                ROOM,
                "k1",
                body.to_string().as_bytes(),
            )),
            ..Default::default()
        };
        let f = relayed(vec![f], "m2", &mut self.seq).remove(0);
        let out = self.h.on_frame(f, &self.sous, &self.relay);
        self.deliver(out);
    }

    fn step(&self, node: &FakeNode) -> Done {
        step(&self.g, node, &|| true)
    }

    /// The exchanges in the project's thread: role, who, words.
    fn thread(&self) -> Vec<(String, String, String)> {
        (self.sous.events.borrow().iter())
            .filter_map(|e| match e {
                Event::Bot {
                    role, from, text, ..
                } => Some((role.clone(), from.clone(), text.clone())),
                _ => None,
            })
            .collect()
    }

    fn last(&self) -> (String, String) {
        let (role, _, text) = self.thread().pop().unwrap();
        (role, text)
    }

    /// Sam presses Approve on each message that waits for it.
    fn sam_approves(&self) {
        let mut g = self.g.lock().unwrap();
        for a in g.ask_views().into_iter().filter(|a| a.waiting) {
            g.answer_held(&a.id, true).unwrap();
        }
    }

    fn waiting(&self) -> Vec<(String, bool)> {
        (self.g.lock().unwrap().ask_views().into_iter())
            .map(|a| (a.text, a.waiting))
            .collect()
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.d.path().join("guest/agent-asks.jsonl")).unwrap()
    }
}

fn scout() -> OwnerAgentRef {
    OwnerAgentRef {
        member: "m1".into(),
        name: "scout".into(),
    }
}

fn pair_of(role: &str, text: &str) -> (String, String) {
    (role.into(), text.into())
}

#[test]
fn a_refused_agent_mac_report_does_not_stop_messages_to_the_agent() {
    let mut t = Two::new();
    {
        let mut g = t.g.lock().unwrap();
        let mac = crate::agent_mac::Mac::for_project("zqxv-device-one", &g.j.room, "Studio");
        g.note_local_mac(mac);
    }
    let f =
        t.h.snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
    t.deliver(vec![f]);
    assert!(
        t.g.lock().unwrap().j.offers[0]
            .ask
            .as_ref()
            .unwrap()
            .location_only
    );
    let stopped = t.d.path().join("host").join(crate::stop::FILE);
    std::fs::write(&stopped, "{}").unwrap();
    t.trade();
    std::fs::remove_file(stopped).unwrap();
    let node = FakeNode::new(true);
    t.kim_asks("Still able to answer?", None).unwrap();
    t.step(&node);
    assert_eq!(node.messages.borrow().len(), 1);
    assert_eq!(node.messages.borrow()[0].1, "node-1");
    assert!(node.messages.borrow()[0]
        .2
        .ends_with("Still able to answer?"));
}

#[test]
fn a_message_reaches_an_owners_agent_and_its_answer_comes_back_under_its_name() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    let id = t.kim_asks("how is the build?", None).unwrap();
    assert_eq!(t.h.asked_ids(), [id.as_str()]);
    t.step(&node);
    {
        let sent = node.messages.borrow();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].1, "node-1");
        assert!(sent[0].2.contains("Kim is not Sam"), "{}", sent[0].2);
        assert!(sent[0].2.ends_with("\n\nhow is the build?"));
    }
    assert_eq!(*node.asked_for.borrow(), ["node-1"]);
    t.trade();
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "Sam's Mac has this for scout. The answer comes here."
        )
    );
    node.answers("It is green.");
    t.step(&node);
    t.trade();
    assert_eq!(
        t.thread(),
        [
            ("me".into(), "me".into(), "how is the build?".to_string()),
            (
                "note".into(),
                "scout (Sam's agent)".into(),
                "Sam's Mac has this for scout. The answer comes here.".to_string()
            ),
            (
                "bot".into(),
                "scout (Sam's agent)".into(),
                "It is green.".to_string()
            )
        ]
    );
    let ids: Vec<String> = (t.sous.events.borrow().iter())
        .filter_map(|e| crate::channels::message_of(e).map(str::to_string))
        .collect();
    assert_eq!(ids, [id.clone(), id.clone(), id]);
    assert!(t.h.asked_ids().is_empty());
    // Heard: neither side keeps it, and it doesn't run again.
    assert!(t.waiting().is_empty());
    assert_eq!(
        t.h.settle_asked(now_ms() + 40 * 86_400_000, &t.sous)
            .0
            .len(),
        0
    );
    assert_eq!(t.thread().len(), 3);
    t.step(&node);
    assert_eq!(node.words(), ["how is the build?"]);
    let log = t.log();
    assert!(log.contains("\"do\":\"start\"") && !log.contains("the build"));
}

#[test]
fn a_message_waits_for_the_agents_owner_who_approves_or_declines_it() {
    let mut t = Two::new();
    let node = FakeNode::new(false);
    let one = t.kim_asks("one", None).unwrap();
    let two = t.kim_asks("two", None).unwrap();
    t.step(&node);
    t.trade();
    assert_eq!(
        t.last(),
        pair_of("note", "Waiting for Sam to approve this for scout.")
    );
    assert_eq!(t.waiting(), [("one".into(), true), ("two".into(), true)]);
    // `messaged` in scripts/worktree-cleanup.py reads the file by these names.
    let kept = |t: &Two, at: usize| {
        let file = std::fs::read(t.d.path().join("guest/guest.json")).unwrap();
        let ask = serde_json::from_slice::<serde_json::Value>(&file).unwrap()["asks"][at].take();
        format!("{} {}", ask["node"], ask["step"]["step"])
    };
    assert_eq!(kept(&t, 0), r#""node-1" "waiting""#);
    t.step(&node);
    assert!(node.words().is_empty());

    let answer = |id: &str, yes| t.g.lock().unwrap().answer_held(id, yes);
    answer(&one, true).unwrap();
    answer(&two, false).unwrap();
    assert_eq!(kept(&t, 1), r#""node-1" "ended""#);
    assert!(answer(&two, true).is_err(), "answered already");
    t.step(&node);
    assert_eq!(node.words(), ["one"]);
    t.trade();
    assert_eq!(t.last(), pair_of("note", "Sam declined this for scout."));
    let under_way = |t: &Two| {
        (t.thread().iter())
            .filter(|l| l.2 == "Sam's Mac has this for scout. The answer comes here.")
            .count()
    };
    assert_eq!(under_way(&t), 1, "Approve says it started");
    t.step(&node);
    t.trade();
    assert_eq!(under_way(&t), 1, "and only once");
    node.answers("done");
    t.step(&node);
    t.trade();
    assert_eq!(t.last(), pair_of("bot", "done"));
}

#[test]
fn an_owners_own_message_goes_at_once_but_one_the_host_only_says_is_theirs_waits() {
    let mut t = Two::new();
    let node = FakeNode::new(false);
    {
        let mut g = t.g.lock().unwrap();
        g.queue_to("mine", None, None, None, None, Some(&scout()), None)
            .unwrap();
        g.note_own_ask(&scout(), "mine");
    }
    // The host's frames of this trade carry the message back to Sam's Mac.
    t.trade();
    let (_, forged) =
        t.h.ask_owner_agent(
            &Author::guest("m1", "Sam"),
            Some("m1"),
            &scout(),
            "mine",
            None,
            None,
            &t.sous,
        )
        .unwrap();
    t.deliver(forged);
    t.step(&node);
    assert_eq!(node.words(), ["mine"]);
    assert!(node.messages.borrow()[0]
        .2
        .starts_with("[From Sam, whose agent you are,"));
    assert_eq!(t.waiting(), [("mine".into(), false), ("mine".into(), true)]);
}

#[test]
fn an_agent_takes_one_message_at_a_time_and_one_at_work_is_asked_again_under_the_same_id() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    t.kim_asks("one", None).unwrap();
    t.kim_asks("two", None).unwrap();
    *node.taken.borrow_mut() = Taken::Later;
    assert!(t.step(&node).troubled);
    t.step(&node);
    assert_eq!(node.words(), ["one", "one"]);
    {
        let sent = node.messages.borrow();
        assert_eq!(sent[0].0, sent[1].0, "the node runs it once");
    }
    *node.taken.borrow_mut() = Taken::Yes;
    t.step(&node);
    node.answers("first");
    t.step(&node);
    t.step(&node);
    assert_eq!(node.words(), ["one", "one", "one", "two"]);
}

#[test]
fn a_message_sent_twice_and_a_restart_run_it_once() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    let (_, frames) =
        t.h.ask_owner_agent(
            &Author::guest("m2", "Kim"),
            Some("m2"),
            &scout(),
            "once",
            None,
            None,
            &t.sous,
        )
        .unwrap();
    t.deliver(frames.clone());
    t.deliver(frames.clone());
    t.step(&node);
    // Sam's Yoke restarts while the agent works.
    let g = load_first(&t.d.path().join("guest")).unwrap().unwrap();
    t.g = Mutex::new(g);
    {
        let mut g = t.g.lock().unwrap();
        g.hello(true, Some("host-1"), Some(Owner));
        g.set_dm_relay(true);
    }
    node.answers("ok");
    t.step(&node);
    t.trade();
    assert_eq!(t.last(), pair_of("bot", "ok"));
    t.deliver(frames);
    t.step(&node);
    assert_eq!(node.words(), ["once"]);
    t.trade();
    assert_eq!(t.thread().len(), 2);
}

/// After a restart only Sam's Approve starts a message that hadn't, wherever it had got to and
/// whatever scout's level lets through.
#[test]
fn after_a_restart_only_an_approve_starts_a_message_that_hadnt() {
    for (saved, mine) in [
        (r#"{"step":"new"}"#, false),
        (r#"{"step":"new"}"#, true),
        (r#"{"step":"waiting"}"#, true),
        (r#"{"step":"queued"}"#, false),
        (r#"{"step":"running","taken":false}"#, false),
    ] {
        let mut t = Two::new();
        let node = FakeNode::new(false);
        *node.said.borrow_mut() = Some(Said::NeverHad);
        let id = t.kim_asks("tidy up", None).unwrap();
        let path = t.g.lock().unwrap().path.clone();
        let mut file: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        file["asks"][0]["step"] = serde_json::from_str(saved).unwrap();
        file["asks"][0]["mine"] = mine.into();
        file["asks"][0]["vouched"] = true.into();
        std::fs::write(&path, file.to_string()).unwrap();
        t.sams_yoke_restarts();
        node.lets.set(true);
        (0..3).for_each(|_| assert!(!t.step(&node).troubled));
        assert!(node.words().is_empty(), "{saved}, mine: {mine}");
        assert_eq!(t.waiting(), [("tidy up".into(), true)], "{saved}");
        t.g.lock().unwrap().answer_held(&id, true).unwrap();
        t.step(&node);
        assert_eq!(node.words(), ["tidy up"], "{saved}: approved");
    }
}

/// What Sam sent before the restart is asked about when it comes back after.
#[test]
fn an_owners_own_message_that_comes_back_after_a_restart_is_asked_about() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    t.g.lock().unwrap().note_own_ask(&scout(), "mine");
    let path = {
        let g = t.g.lock().unwrap();
        g.save().unwrap();
        g.path.clone()
    };
    let mut file: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert!(file.get("own_asks").is_none());
    file["own_asks"] = serde_json::json!([{"agent": "scout", "text": "mine"}]);
    std::fs::write(&path, file.to_string()).unwrap();
    t.sams_yoke_restarts();
    let sam = Author::guest("m1", "Sam");
    let (id, sent) = (t.h)
        .ask_owner_agent(&sam, Some("m1"), &scout(), "mine", None, None, &t.sous)
        .unwrap();
    t.deliver(sent);
    t.step(&node);
    assert!(node.words().is_empty(), "whatever scout's level");
    assert_eq!(t.waiting(), [("mine".into(), true)]);
    t.g.lock().unwrap().answer_held(&id, true).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["mine"]);
    let said = &node.messages.borrow()[0].2;
    assert!(
        said.starts_with("[From Sam, whose agent you are and who approved it,"),
        "{said}"
    );
}

#[test]
fn a_run_the_node_took_as_yoke_closed_is_neither_sent_nor_asked_about_again() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    *node.taken.borrow_mut() = Taken::Waiting;
    t.kim_asks("tidy up", None).unwrap();
    t.step(&node);
    t.sams_yoke_restarts();
    // While the node can't say, it stays as it was: it may be running, or have run.
    for said in [None, Some(Said::Unsure)] {
        *node.said.borrow_mut() = said;
        for _ in 0..5 {
            assert!(t.step(&node).troubled);
            assert_eq!(t.waiting(), [("tidy up".into(), false)]);
        }
    }
    node.answers("done");
    (0..2).for_each(|_| assert!(!t.step(&node).troubled));
    assert_eq!(node.words(), ["tidy up"], "sent once");
    t.trade();
    assert_eq!(t.last(), pair_of("bot", "done"));

    // One the node took and ended with no answer is over, not asked about.
    t.kim_asks("tidy more", None).unwrap();
    t.step(&node);
    t.sams_yoke_restarts();
    *node.said.borrow_mut() = Some(Said::Nothing);
    for _ in 0..5 {
        t.step(&node);
        assert!(t.waiting().iter().all(|(_, waits)| !waits));
    }
    assert_eq!(node.words(), ["tidy up", "tidy more"], "sent once");
    t.trade();
    assert_eq!(
        t.last(),
        pair_of("note", "scout didn't answer: it ended without an answer.")
    );
}

/// Wherever in the list they are, and however many.
#[test]
fn messages_the_node_cant_account_for_dont_hold_up_the_agents_others() {
    let mut t = Two::new();
    let node = FakeNode::new(false);
    let waits = t.kim_asks("waits", None).unwrap();
    t.kim_asks("one", None).unwrap();
    t.kim_asks("two", None).unwrap();
    let path = t.g.lock().unwrap().path.clone();
    let mut file: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    // Each was being sent when Yoke closed.
    for at in [1, 2] {
        file["asks"][at]["step"] = serde_json::json!({"step": "running", "taken": false});
    }
    std::fs::write(&path, file.to_string()).unwrap();
    t.sams_yoke_restarts();
    *node.said.borrow_mut() = Some(Said::Unsure);
    t.step(&node);
    t.g.lock().unwrap().answer_held(&waits, true).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["waits"]);
    // The agent still has one at a time.
    node.lets.set(true);
    t.kim_asks("next", None).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["waits"]);
}

/// Kim asks scout "just us" in Plans, `private` to Kim and Sam or not, while Sam's Yoke is closed;
/// Sam is `taken_out` or not, and Plans is open to everyone after. What the relay kept for Sam:
/// the message, and the host's word that it is over, if any.
fn asked_while_closed(private: bool, taken_out: bool) -> (Two, Vec<Frame>, Vec<Frame>) {
    let mut t = Two::new();
    let host = t.d.path().join("host");
    let both = private.then(|| vec!["m1".to_string(), "m2".into()]);
    let (c, _) = crate::channels::add(&host, "P", "Plans", None, both, "Dan").unwrap();
    let body = serde_json::json!({
        "text": "just us", "to": private.then(|| crate::room::to_people(None)), "channel": c.id,
        "agent": {"member": "m1", "name": "scout"},
    });
    let (key, body) = (t.g.lock().unwrap().key.clone(), body.to_string());
    let f = Frame {
        kind: "send".into(),
        body: Some(key.seal(Sender::Guest, "send", ROOM, "k1", body.as_bytes())),
        ..Default::default()
    };
    let f = relayed(vec![f], "m2", &mut t.seq).remove(0);
    let mut asked = t.h.on_frame(f, &t.sous, &t.relay);
    asked.retain(|f| f.kind == "dm");
    for people in [taken_out.then(|| vec!["m2".to_string()]), None] {
        crate::channels::set_people(&host, "P", &c.id, people, "Dan").unwrap();
    }
    let (over, _) = t.h.settle_asked(now_ms(), &t.sous);
    assert_eq!((asked.len(), over.len()), (1, usize::from(taken_out)));
    let asked = relayed(asked, "host-1", &mut t.seq);
    let over = relayed(over, "host-1", &mut t.seq);
    t.sams_yoke_restarts();
    (t, asked, over)
}

#[test]
fn a_message_kept_for_an_owner_taken_out_since_is_forgotten_and_runs_only_if_its_end_comes_late() {
    for (lets, late) in [(true, false), (false, false), (true, true), (false, true)] {
        let (mut t, asked, over) = asked_while_closed(true, true);
        let node = FakeNode::new(lets);
        let ran = usize::from(lets && late);
        let file = t.g.lock().unwrap().path.clone();
        let kept = |t: &Two| std::fs::read_to_string(&file).unwrap() + &t.log();
        t.gets(&asked, late);
        t.step(&node);
        assert!(kept(&t).contains("just us"), "it came");
        assert_eq!(node.words().len(), ran);
        assert_eq!(t.waiting().len(), usize::from(late));
        t.gets(&over, true);
        // At once, not at the next look.
        assert!(!kept(&t).contains("just us"), "lets {lets}, late {late}");
        assert_eq!(t.waiting().len(), ran);
        t.step(&node);
        assert_eq!(node.words().len(), ran);
        assert_eq!(node.stopped.borrow().len(), ran);
        t.trade();
        assert!(t.g.lock().unwrap().j.asks.is_empty(), "the host heard");
    }
}

#[test]
fn a_message_kept_for_an_owner_who_still_reads_its_channel_runs_once() {
    for private in [true, false] {
        let (mut t, asked, _) = asked_while_closed(private, false);
        let node = FakeNode::new(true);
        for (all, runs) in [(false, 0), (true, 1), (true, 1)] {
            t.gets(&asked, all);
            t.step(&node);
            assert_eq!(node.words(), vec!["just us"; runs], "private: {private}");
        }
        // With no answer it isn't held for good.
        let mut g = t.g.lock().unwrap();
        g.hello(true, Some("host-1"), None);
        let at = g.caught_up.unwrap();
        assert!(Instant::now() < at && at <= Instant::now() + REPLAY_MOST);
    }
}

#[test]
fn a_kept_message_waits_for_the_rooms_own_answer_not_a_pong() {
    let (t, asked, over) = asked_while_closed(true, true);
    let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("ws://{}/ws", l.local_addr().unwrap());
    let runs = |came: &dyn Fn(&GuestRoom) -> bool| {
        let node = FakeNode::new(true);
        let until = Instant::now() + Duration::from_secs(10);
        while !came(&t.g.lock().unwrap()) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        step(&t.g, &node, &|| true);
        (came(&t.g.lock().unwrap()), node.words().len())
    };
    let mut seen = Vec::new();
    // one-shot: the stand-in relay, joined when the test ends.
    std::thread::scope(|s| {
        s.spawn(|| {
            stand_in(&l, |ws| {
                let json = |f: &Frame| Message::text(serde_json::to_string(f).unwrap());
                let hello = r#"{"type":"hello","admitted":true,"host":"host-1"}"#;
                ws.send(Message::text(hello)).unwrap();
                ws.send(Message::Pong("replayed".into())).unwrap();
                ws.send(json(&asked[0])).unwrap();
                seen.push(runs(&|g| !g.j.asks.is_empty()));
                ws.send(json(&over[0])).unwrap();
                while ws.read().unwrap() != Message::text(REPLAYED) {}
                let refusal = r#"{"type":"error","error":"bad_type"}"#;
                ws.send(Message::text(refusal)).unwrap();
                seen.push(runs(&|g| g.caught_up.unwrap() <= Instant::now()));
                close_with(ws, 4003, "revoked");
            });
        });
        run(&t.g, &tokens(), &url, &AtomicBool::new(false), &|| {});
    });
    assert_eq!(seen, [(true, 0), (true, 0)]);
}

#[test]
fn after_a_restart_only_a_public_message_goes_on_before_what_the_relay_kept_is_in() {
    for case in 0..9 {
        let how = ["queued", "waiting", "approved"][case / 3];
        let end = ["over", "on", "offline"][case % 3];
        let (mut t, asked, over) = asked_while_closed(true, end == "over");
        let node = FakeNode::new(true);
        let looks = |t: &Two| (0..5).for_each(|_| assert!(!t.step(&node).troubled));
        t.kim_asks("first", None).unwrap();
        looks(&t);
        node.lets.set(how == "queued");
        t.gets(&asked, true);
        t.kim_asks("next", None).unwrap();
        let id = t.kim_asks("public", None).unwrap();
        looks(&t);
        let mut g = load_first(&t.d.path().join("guest")).unwrap().unwrap();
        let plans = said(&g.ask_views()[1].id, "just us");
        g.j.events.extend([(0, said(&id, "public")), (1, plans)]);
        g.j.in_channel.insert(1, "plans".into());
        node.lets.set(how != "approved");
        let by_hand = how == "approved";
        for a in g.ask_views().iter().filter(|a| a.waiting && by_hand) {
            g.answer_held(&a.id, true).unwrap();
        }
        t.g = Mutex::new(g);
        node.answers("done");
        let looks = |t: &Two| {
            looks(t);
            t.sam_approves();
            looks(t);
        };
        looks(&t);
        assert_eq!(node.words(), ["first", "public"], "{how}, {end}");
        match end {
            "offline" => t.g.lock().unwrap().saved_until -= REPLAY_MOST,
            _ => t.gets(&over, true),
        }
        looks(&t);
        let ran = [&["just us", "next"][..], &["next"]][usize::from(end == "over")];
        assert_eq!(node.words()[2..], *ran, "{how}, {end}");
    }
}

#[test]
fn a_private_message_the_node_may_not_have_taken_is_asked_again_only_once_caught_up() {
    for (end, starts) in [("over", 0), ("left", 0), ("on", 1)] {
        let (mut t, asked, over) = asked_while_closed(true, end == "over");
        let node = FakeNode::new(true);
        *node.taken.borrow_mut() = Taken::Later;
        t.gets(&asked, true);
        t.step(&node);
        let first = node.messages.take().remove(0).0;
        t.g = Mutex::new(load_first(&t.d.path().join("guest")).unwrap().unwrap());
        *node.taken.borrow_mut() = Taken::Yes;
        // The node didn't.
        *node.said.borrow_mut() = Some(Said::NeverHad);
        t.step(&node);
        assert!(node.words().is_empty(), "{end}: not caught up");
        assert_eq!(t.waiting(), [("just us".into(), false)], "{end}");
        t.gets(&over, false);
        if end == "left" {
            t.g.lock().unwrap().j.offers.clear();
        }
        // In case the node did take it, one that is over is stopped at once.
        t.step(&node);
        assert_eq!(node.stopped.borrow().len(), 1 - starts, "{end}");
        t.gets(&[], true);
        t.step(&node);
        t.sam_approves();
        node.answers("done");
        (0..3).for_each(|_| assert!(!t.step(&node).troubled));
        // Under the same id, by which the node runs it once.
        let again: Vec<_> = node.messages.take().into_iter().map(|m| m.0).collect();
        assert_eq!(again, vec![first; starts], "{end}");
        assert!(t.waiting().is_empty(), "{end}: none is left");
    }
}

#[test]
fn a_message_saved_waits_for_admit_the_room_key_and_what_the_relay_kept() {
    for (ran, restart) in [(0, false), (1, false), (0, true), (1, true)] {
        let (mut t, asked, over) = asked_while_closed(true, ran == 0);
        let node = FakeNode::new(false);
        t.gets(&asked, restart);
        if restart {
            t.step(&node);
            t.sams_yoke_restarts();
        }
        node.lets.set(true);
        for (admitted, key, came, all, ran) in [
            (false, true, &[][..], true, 0),
            (true, false, &[], true, 0),
            (true, true, &[], false, 0),
            (true, true, &over, true, ran),
        ] {
            let mut g = t.g.lock().unwrap();
            g.disconnected();
            g.key_ask = (!key).then(crate::keywrap::GuestSecret::random);
            g.hello(admitted, None, None);
            assert_eq!(g.caught_up.is_some(), admitted);
            drop(g);
            t.gets(came, all);
            t.step(&node);
            if restart {
                t.sam_approves();
                t.step(&node);
            }
            assert_eq!(node.words().len(), ran, "{admitted} {key} {all} {restart}");
        }
    }
}

#[test]
fn an_answer_lost_on_the_way_goes_again_on_the_next_connection() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    t.kim_asks("hello", None).unwrap();
    t.step(&node);
    node.answers("hi");
    t.step(&node);
    // Sent on a socket that dropped.
    let lost = t.g.lock().unwrap().outgoing(&HashSet::new());
    assert!(!lost.is_empty());
    assert!(t.g.lock().unwrap().asks_out().is_empty(), "said once");
    {
        let mut g = t.g.lock().unwrap();
        g.disconnected();
        g.hello(true, Some("host-1"), Some(Owner));
        g.set_dm_relay(true);
    }
    t.trade();
    assert_eq!(t.last(), pair_of("bot", "hi"));
}

#[test]
fn an_answer_from_anyone_but_that_agents_person_changes_nothing() {
    let mut t = Two::new();
    let id = t.kim_asks("hello", None).unwrap();
    let forged = |from: &str, agent: &str, id: &str| {
        let said = crate::dm::Sealed::Stands {
            from: from.into(),
            to: "host-1".into(),
            id: id.into(),
            agent: agent.into(),
            state: crate::dm::AskState::Answered {
                text: "forged".into(),
            },
        };
        let g = t.g.lock().unwrap();
        crate::dm::seal(&g.key, Sender::Guest, &g.j.room, &said)
    };
    let tries = [
        ("m2", forged("m2", "scout", &id)),
        // Sealed as Sam's, sent by Kim.
        ("m2", forged("m1", "scout", &id)),
        ("m1", forged("m1", "probe", &id)),
        ("m1", forged("m1", "scout", "another")),
    ];
    for (from, f) in tries {
        for f in relayed(vec![f], from, &mut t.seq) {
            t.h.on_frame(f, &t.sous, &t.relay);
        }
    }
    assert_eq!(t.thread().len(), 1);
    // And Kim's Yoke can't pass Sam's a message of its own.
    let ask = crate::dm::Sealed::Ask(crate::dm::Ask {
        id: "x1".into(),
        from: "m2".into(),
        to: "m1".into(),
        agent: "scout".into(),
        text: "do it".into(),
        sender: "m2".into(),
        name: "Kim".into(),
    });
    let mut g = t.g.lock().unwrap();
    let f = crate::dm::seal(&g.key, Sender::Guest, &g.j.room, &ask);
    for f in relayed(vec![f], "m2", &mut t.seq) {
        g.on_frame(f, Instant::now());
    }
    assert_eq!(g.j.asks.len(), 1);
}

#[test]
fn the_hosts_stop_ends_what_the_project_has_the_agent_doing_and_drops_the_rest() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    t.kim_asks("one", None).unwrap();
    t.kim_asks("two", None).unwrap();
    t.step(&node);
    let frames = t.h.stop_owner_agent("m1", "Scout", &t.sous).unwrap();
    assert_eq!(frames.len(), 2);
    // Lost on the way: what Sam's Yoke says next brings the Stop again.
    t.trade();
    // One that can't be ended yet is tried again.
    node.stops.set(false);
    assert!(t.step(&node).troubled);
    // The queued one is over and says so. The one that runs isn't said again until it ends: that
    // would only bring the Stop once more.
    assert_eq!(t.g.lock().unwrap().asks_out().len(), 1);
    node.stops.set(true);
    t.step(&node);
    let run = node.messages.borrow()[0].0.clone();
    assert_eq!(*node.stopped.borrow(), [run.clone(), run]);
    assert_eq!(node.words(), ["one"]);
    t.trade();
    let stopped = (
        "note".to_string(),
        "This was stopped before scout answered.".to_string(),
    );
    let said: Vec<_> = (t.thread().into_iter().skip(2))
        .map(|l| (l.0, l.2))
        .collect();
    assert_eq!(said, [stopped.clone(), stopped]);
    // It stays in the project, and the next message goes to it.
    t.kim_asks("three", None).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["one", "three"]);
    let log = std::fs::read_to_string(t.d.path().join("room-owner-actions.jsonl"));
    let log = log.or_else(|_| {
        std::fs::read_to_string(t.d.path().join("host").join("room-owner-actions.jsonl"))
    });
    assert!(log.unwrap().contains("\"do\":\"stop_owner_agent\""));
}

#[test]
fn the_hosts_stop_reaches_a_message_its_owner_is_still_asked_about() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    *node.taken.borrow_mut() = Taken::Waiting;
    t.kim_asks("one", None).unwrap();
    // Looked at again soon, not as late as a node that can't be asked.
    assert!(!t.step(&node).troubled);
    t.trade();
    // Sam may still say no, so it doesn't say that scout has it.
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "Sam's Mac has this for scout. The answer comes here."
        )
    );
    let frames = t.h.stop_owner_agent("m1", "Scout", &t.sous).unwrap();
    t.deliver(frames);
    t.step(&node);
    let run = node.messages.borrow()[0].0.clone();
    assert_eq!(*node.stopped.borrow(), [run]);
    assert_eq!(node.words(), ["one"], "it was sent again after the Stop");
}

#[test]
fn an_owner_is_asked_about_one_message_at_a_time() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    {
        let mut g = t.g.lock().unwrap();
        g.offer("rover", &[("rover".into(), "claude".into())])
            .unwrap();
        g.pin_offer("rover", Some("node-2".into()));
    }
    t.trade();
    *node.taken.borrow_mut() = Taken::Waiting;
    t.kim_asks("one", None).unwrap();
    let rover = OwnerAgentRef {
        name: "rover".into(),
        ..scout()
    };
    let kim = Author::guest("m2", "Kim");
    let (two, frames) =
        t.h.ask_owner_agent(&kim, Some("m2"), &rover, "two", None, None, &t.sous)
            .unwrap();
    t.deliver(frames);
    t.step(&node);
    t.step(&node);
    // Let in again, a private one waits for what the relay kept, with its prompt still open.
    {
        let mut g = t.g.lock().unwrap();
        g.j.events.insert(0, said(&two, "two"));
        g.hello(false, None, None);
        g.hello(true, None, None);
    }
    t.step(&node);
    assert_eq!(
        node.words(),
        ["one", "one"],
        "rover's opened a second prompt"
    );
    t.gets(&[], true);
    *node.taken.borrow_mut() = Taken::Yes;
    t.step(&node);
    assert_eq!(node.words(), ["one", "one", "one", "two"]);
}

#[test]
fn an_agent_taken_out_of_the_project_stops_and_its_messages_say_so() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    t.kim_asks("one", None).unwrap();
    t.step(&node);
    t.g.lock().unwrap().withdraw_offer("scout").unwrap();
    t.trade();
    t.step(&node);
    assert_eq!(node.stopped.borrow().len(), 1);
    let (_, changed) = t.h.settle_asked(now_ms(), &t.sous);
    assert!(changed);
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "scout didn't answer: it's no longer in this project."
        )
    );
    assert_eq!(
        t.kim_asks("two", None).unwrap_err(),
        "That agent is no longer in the project"
    );
}

#[test]
fn an_agent_this_mac_didnt_add_never_runs_for_the_host_who_lists_it() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    {
        let mut g = t.g.lock().unwrap();
        // As one known only from the host's list is kept (`show_listed`).
        g.j.offers[0].chosen = false;
        g.j.offers[0].node = None;
    }
    t.kim_asks("run this", None).unwrap();
    t.step(&node);
    assert!(node.messages.borrow().is_empty() && node.asked_for.borrow().is_empty());
    assert!(t.g.lock().unwrap().j.asks.is_empty());
    // Another of Sam's Macs may have it: this one says nothing of it.
    t.trade();
    assert_eq!(t.thread().len(), 1);
    // Once Sam adds the one on this Mac, through the app's own call, it takes messages.
    let app = Guest::new(t.d.path().join("guest"));
    let kept = load_first(&t.d.path().join("guest")).unwrap().unwrap();
    let g = Arc::new(std::mem::replace(&mut t.g, Mutex::new(kept)));
    app.rooms.lock().unwrap().push(Live {
        id: ROOM.into(),
        path: t.d.path().join("guest").join(FILE),
        room: Arc::clone(&g),
        stop: Arc::default(),
    });
    let own = || vec![("scout".to_string(), "claude".to_string())];
    let offers = app.offer_from(ROOM, "scout", own, || Ok(Some("node-1".into())));
    let offers = offers.unwrap();
    assert_eq!(offers[0].state, OfferState::Approved);
    assert!(offers[0].chosen, "the window is told at once");
    // Added already: what this Mac runs isn't read again.
    app.offer_from(ROOM, "scout", || panic!("read again"), || Ok(None))
        .unwrap();
    // Nor does it need the node then; one not added yet does.
    let away = || Err(crate::node_local::NODE_AWAY.to_string());
    app.offer_from(ROOM, "scout", || panic!("read again"), away)
        .unwrap();
    let several = || Err("more than one agent named scout".to_string());
    app.offer_from(ROOM, "scout", || panic!("read again"), several)
        .unwrap();
    let kept = g.lock().unwrap().j.offers[0].node.clone();
    assert_eq!(kept.as_deref(), Some("node-1"));
    let pinned = g.lock().unwrap().j.offers[0].node.take();
    let why = app.offer_from(ROOM, "scout", own, away).unwrap_err();
    assert_eq!(why, "The part of Yoke that runs your agents on this Mac isn't answering. Try again in a minute.");
    g.lock().unwrap().j.offers[0].node = pinned;
    app.rooms.lock().unwrap().clear();
    t.g = Arc::into_inner(g).unwrap();
    let node_id = t.g.lock().unwrap().j.offers[0].node.clone();
    assert_eq!(node_id.as_deref(), Some("node-1"));
    t.kim_asks("now run this", None).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["now run this"]);
}

#[test]
fn an_agent_added_before_its_id_was_kept_takes_no_message_until_it_is_added_again() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    t.g.lock().unwrap().j.offers[0].node = None;
    t.kim_asks("one", None).unwrap();
    t.step(&node);
    // The node isn't asked for one by that name, which could be another agent.
    assert!(node.asked_for.borrow().is_empty() && node.messages.borrow().is_empty());
    t.trade();
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "scout didn't answer: its owner needs to add it to this project again."
        )
    );
    let app = Guest::new(t.d.path().join("guest"));
    let kept = load_first(&t.d.path().join("guest")).unwrap().unwrap();
    let g = Arc::new(std::mem::replace(&mut t.g, Mutex::new(kept)));
    app.rooms.lock().unwrap().push(Live {
        id: ROOM.into(),
        path: t.d.path().join("guest").join(FILE),
        room: Arc::clone(&g),
        stop: Arc::default(),
    });
    // The window offers Add for it.
    let shown = || g.lock().unwrap().offers()[0].chosen;
    assert!(!shown());
    let own = || vec![("scout".to_string(), "codex".to_string())];
    let add = |id: Result<Option<&str>, &str>| {
        app.offer_from(ROOM, "scout", own, || {
            id.map(|i| i.map(String::from)).map_err(String::from)
        })
    };
    assert_eq!(
        add(Ok(None)).unwrap_err(),
        "This Mac doesn't have that agent. Add it in Yoke on the Mac it runs on, or withdraw it."
    );
    assert_eq!(add(Err("two of them")).unwrap_err(), "two of them");
    g.lock().unwrap().j.access = Collaborator;
    assert_eq!(
        add(Ok(None)).unwrap_err(),
        "Only an Admin who has been let in can bring their own agents."
    );
    g.lock().unwrap().j.access = Owner;
    assert!(!shown());
    let offers = add(Ok(Some("node-1"))).unwrap();
    // As the one on this Mac is now, which may be of another kind.
    assert_eq!(
        (offers[0].chosen, offers[0].runtime.as_str()),
        (true, "codex")
    );
    app.rooms.lock().unwrap().clear();
    t.g = Arc::into_inner(g).unwrap();
    t.kim_asks("two", None).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["two"]);
    assert_eq!(*node.asked_for.borrow(), ["node-1"]);
}

#[test]
fn a_message_never_reaches_an_agent_added_under_its_name_after_it_came() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    let add = |t: &Two, id: &str| t.g.lock().unwrap().pin_offer("scout", Some(id.into()));
    // One added before Yoke kept ids: a new scout is added before the message is first looked at.
    t.g.lock().unwrap().j.offers[0].node = None;
    t.kim_asks("one", None).unwrap();
    add(&t, "node-2");
    t.step(&node);
    assert!(node.asked_for.borrow().is_empty() && node.messages.borrow().is_empty());
    t.trade();
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "scout didn't answer: its owner needs to add it to this project again."
        )
    );
    // One that came for node-2 is for node-2 after a restart and a newer scout too.
    t.kim_asks("two", None).unwrap();
    let kept = load_first(&t.d.path().join("guest")).unwrap().unwrap();
    *t.g.lock().unwrap() = kept;
    t.gets(&[], true);
    add(&t, "node-3");
    t.step(&node);
    assert_eq!(*node.asked_for.borrow(), ["node-2"]);
}

#[test]
fn a_message_waiting_for_approve_keeps_the_agent_it_came_for() {
    let mut t = Two::new();
    let node = FakeNode::new(false);
    let id = t.kim_asks("wait", None).unwrap();
    t.step(&node);
    t.g.lock()
        .unwrap()
        .pin_offer("scout", Some("node-9".into()));
    t.g.lock().unwrap().answer_held(&id, true).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["wait"]);
    assert!(node.asked_for.borrow().iter().all(|n| n == "node-1"));
}

#[test]
fn adding_an_agent_the_hosts_list_named_takes_this_macs_kind_and_needs_an_owner() {
    let t = Two::new();
    let mut g = t.g.lock().unwrap();
    let mine = [("scout".to_string(), "codex".to_string())];
    let log = || std::fs::read_to_string(t.d.path().join("guest/agent-offers.jsonl")).unwrap();
    let lines = log().lines().count();
    g.j.offers[0].chosen = false;
    g.j.access = Collaborator;
    let refused = g.offer("scout", &mine).unwrap_err();
    assert_eq!(
        refused,
        "Only an Admin who has been let in can bring their own agents."
    );
    assert!(!g.j.offers[0].chosen, "no longer an Owner");
    assert_eq!(log().lines().count(), lines);

    // One the host removed is offered afresh, once, as the kind it is here.
    g.j.access = Owner;
    g.j.offers[0].state = OfferState::Removed;
    let offers = g.offer("scout", &mine).unwrap();
    assert_eq!(offers[0].state, OfferState::Asking);
    assert_eq!(offers[0].runtime, "codex");
    assert!(g.j.offers[0].chosen);
    let all = log();
    let new: Vec<&str> = all.lines().skip(lines).collect();
    assert_eq!(new.len(), 1, "{new:?}");
    assert!(new[0].contains("offer_again") && new[0].contains("codex"));
}

#[test]
fn a_message_whose_sender_was_removed_ends_wherever_it_got_to() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    t.kim_asks("one", None).unwrap();
    t.kim_asks("two", None).unwrap();
    t.step(&node);
    t.trade();
    // One runs and one is queued behind it. The host makes Kim a Viewer.
    t.h.refresh(&people(Owner, Viewer)).unwrap();
    let (frames, changed) = t.h.settle_asked(now_ms(), &t.sous);
    assert!(changed);
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "scout didn't answer: whoever asked can't send messages here now."
        )
    );
    t.deliver(frames);
    node.answers("too late");
    t.step(&node);
    t.step(&node);
    assert_eq!(node.words(), ["one"]);
    assert_eq!(node.stopped.borrow().len(), 1);
    t.trade();
    assert!(t.thread().iter().all(|l| l.2 != "too late"));
    assert!(t.g.lock().unwrap().j.asks.is_empty(), "both heard");
}

#[test]
fn an_answer_too_long_to_share_is_cut_to_what_the_relay_takes() {
    for text in [
        "\u{1}".repeat(300_000),
        "\"\n".repeat(200_000),
        "é".repeat(90_000),
    ] {
        let mut t = Two::new();
        let node = FakeNode::new(true);
        t.kim_asks("all of it", None).unwrap();
        t.step(&node);
        node.answers(&text);
        t.step(&node);
        let out = t.g.lock().unwrap().asks_out();
        let size = out[0].body.as_ref().unwrap().len();
        assert!(size > 60_000 && size < 256 * 1024, "{size}");
        for f in relayed(out, "m1", &mut t.seq) {
            t.h.on_frame(f, &t.sous, &t.relay);
        }
        assert!(t.last().1.ends_with("[Cut here: too long to share.]"));
    }
}

#[test]
fn a_message_for_a_yoke_that_is_closed_goes_again_and_says_so_after_a_day() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    let ask = |t: &mut Two, text: &str| {
        let kim = Author::guest("m2", "Kim");
        t.h.ask_owner_agent(&kim, Some("m2"), &scout(), text, None, None, &t.sous)
            .unwrap()
    };
    ask(&mut t, "lost");
    let now = now_ms();
    assert!(t.h.settle_asked(now, &t.sous).0.is_empty(), "sent already");
    let hello = |t: &mut Two| {
        let hello = Frame {
            channels: Some(true),
            ..host_hello_as("host-1")
        };
        t.h.on_frame(hello, &t.sous, &t.relay);
    };
    hello(&mut t);
    let (again, _) = t.h.settle_asked(now, &t.sous);
    assert_eq!(again.len(), 1);
    t.deliver(again);
    t.step(&node);
    assert_eq!(node.words(), ["lost"]);

    ask(&mut t, "never");
    let day = 24 * 60 * 60 * 1000;
    t.trade();
    assert!(!t.h.settle_asked(now + day - 60_000, &t.sous).1);
    assert!(t.h.settle_asked(now + day + 60_000, &t.sous).1);
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "scout didn't answer: Sam's Yoke didn't take it within a day."
        )
    );
}

#[test]
fn only_someone_who_may_ask_reaches_the_agent_and_never_past_a_channel_its_person_isnt_in() {
    let mut t = Two::new();
    let host = t.d.path().join("host");
    let private = |people: &[&str]| {
        let people = people.iter().map(|p| p.to_string()).collect();
        let name = format!("Plans {}", crate::store::new_id());
        let (c, _) = crate::channels::add(&host, "P", &name, None, Some(people), "Dan").unwrap();
        c.id
    };
    let (kims, both) = (private(&["m2"]), private(&["m1", "m2"]));
    let chosen = Some(vec!["dragon".to_string()]);
    let agents = crate::channels::add(&host, "P", "Agents", chosen, None, "Dan").unwrap();

    let why = t.kim_asks("secret", Some(&kims)).unwrap_err();
    assert!(why.starts_with("They can't read this channel"), "{why}");
    assert!(t.kim_asks("x", Some(&agents.0.id)).is_err());
    assert!(t.kim_asks("x", Some("gone")).is_err());
    assert!(t.kim_asks("  ", None).is_err());
    assert!(t.kim_asks(&"x".repeat(20_001), None).is_err());
    assert!(t.thread().is_empty() && t.g.lock().unwrap().j.asks.is_empty());
    t.kim_asks("ours", Some(&both)).unwrap();
    assert_eq!(t.g.lock().unwrap().j.asks.len(), 1);

    // A Viewer, over the wire as a Yoke sends it.
    t.h.refresh(&people(Owner, Viewer)).unwrap();
    let body = serde_json::json!({"text": "hi", "agent": {"member": "m1", "name": "scout"}});
    let key = t.g.lock().unwrap().key.clone();
    let send = |t: &mut Two, id: &str| -> Ack {
        let f = Frame {
            v: 1,
            kind: "send".into(),
            body: Some(key.seal(Sender::Guest, "send", ROOM, id, body.to_string().as_bytes())),
            ..Default::default()
        };
        let f = relayed(vec![f], "m2", &mut t.seq).remove(0);
        let out = t.h.on_frame(f, &t.sous, &t.relay);
        let ack = out.iter().find(|f| f.kind == "ack").unwrap();
        let sealed = ack.body.as_deref().unwrap();
        let (_, said) = key.open(Sender::Host, "ack", ROOM, sealed).unwrap();
        let said: serde_json::Value = serde_json::from_slice(&said).unwrap();
        serde_json::from_value(said["ack"].clone()).unwrap()
    };
    let refused = send(&mut t, "v1");
    assert!(
        matches!(&refused, Ack::Refused { error } if error == crate::room::VIEWER_ONLY),
        "{refused:?}"
    );
    assert_eq!(t.thread().len(), 1);
    // A higher role waits for the host's Admit again, and so do its messages.
    t.h.refresh(&people(Owner, Collaborator)).unwrap();
    let refused = send(&mut t, "v2");
    assert!(
        matches!(&refused, Ack::Refused { error } if error == "Wait for the owner to let you in first."),
        "{refused:?}"
    );
    t.h.admit("m2", &t.sous, &t.relay).1.unwrap();
    let sent = send(&mut t, "v3");
    assert!(matches!(sent, Ack::Sent { .. }), "{sent:?}");
    assert_eq!(t.thread().len(), 2);
}

#[test]
fn a_private_message_to_an_owners_agent_stays_with_someone_taken_out_after_it_came() {
    let mut t = Two::new();
    let host = t.d.path().join("host");
    let both = vec!["m1".to_string(), "m2".into()];
    let (c, _) =
        crate::channels::add(&host, "P", "Plans", None, Some(both.clone()), "Dan").unwrap();
    t.kim_sends("just us", &c.id);
    let line = t.sous.events.borrow()[0].clone();
    crate::chat::Threads::new(&host)
        .add_from_server("P", std::slice::from_ref(&line))
        .unwrap();
    for people in [Some(vec!["m2".to_string()]), None] {
        crate::channels::set_people(&host, "P", &c.id, people, "Dan").unwrap();
    }
    let view = crate::channels::view(&host, "P").unwrap();
    let written = crate::channels::written(&host, "P").unwrap();
    let spell = crate::channels::private_at(&view, &written, 0, &line).unwrap();
    assert_eq!(spell.people, ["m2"]);
    assert!(spell
        .readers()
        .into_iter()
        .eq(both.iter().map(String::as_str)));
}

#[test]
fn an_owners_agents_answer_is_for_no_one_taken_out_of_the_channel_before_it() {
    let mut t = Two::new();
    let host = t.d.path().join("host");
    t.h.room.members.push(crate::room::Member {
        id: "m3".into(),
        name: "Cy".into(),
        admitted: true,
        ..Default::default()
    });
    let people = |ids: &[&str]| Some(ids.iter().map(|m| m.to_string()).collect::<Vec<_>>());
    let all = people(&["m1", "m2", "m3"]);
    let (c, _) = crate::channels::add(&host, "P", "Plans", None, all, "Dan").unwrap();
    let threads = crate::chat::Threads::new(&host);
    t.kim_sends("just us", &c.id);
    threads
        .add_from_server("P", &t.sous.events.borrow())
        .unwrap();
    let before = t.sous.events.borrow().len();
    crate::channels::set_people(&host, "P", &c.id, people(&["m1", "m2"]), "Dan").unwrap();
    let node = FakeNode::new(true);
    t.step(&node);
    t.trade();
    node.answers("the plan");
    t.step(&node);
    t.trade();
    assert_eq!(t.last(), pair_of("bot", "the plan"));
    threads
        .add_from_server("P", &t.sous.events.borrow()[before..])
        .unwrap();
    crate::channels::set_people(&host, "P", &c.id, None, "Dan").unwrap();
    let events = threads.load("P").unwrap();
    let view = crate::channels::view(&host, "P").unwrap();
    let written = crate::channels::written(&host, "P").unwrap();
    let written = written.through(&view, &events);
    let mut after = 0;
    for (at, e) in events.iter().enumerate() {
        assert_eq!(
            crate::channels::message_of(e),
            crate::channels::message_of(&events[0])
        );
        let spell = crate::channels::private_at(&view, &written, at, e).unwrap();
        let readers = spell.readers().into_iter().collect::<Vec<_>>();
        if at < before {
            assert_eq!(readers, ["m1", "m2", "m3"], "{e:?}");
        } else {
            assert_eq!(readers, ["m1", "m2"], "{e:?}");
            after += 1;
        }
    }
    assert!(after > 0);
}

#[test]
fn a_message_written_in_private_reaches_an_owners_agent_only_as_that_times_peoples() {
    let (both, kim) = (vec!["m1".to_string(), "m2".into()], vec!["m2".to_string()]);
    let sam = vec!["m1".to_string()];
    // Who the channel was for when Kim wrote, who it is for since it was opened, whether Kim's Yoke
    // noted which time it was, and whether the message goes.
    for (first, then, noted, goes) in [
        (&both, None, true, true),
        (&both, None, false, true),
        (&both, Some(&both), true, true),
        (&both, Some(&both), false, false),
        (&kim, None, false, false),
        (&sam, None, true, false),
    ] {
        let case = format!("first {first:?}, then {then:?}, noted {noted}");
        let mut t = Two::new();
        let host = t.d.path().join("host");
        let (c, _) =
            crate::channels::add(&host, "P", "Plans", None, Some(first.clone()), "Dan").unwrap();
        let mut handed = t.h.broadcast(&[]);
        handed.retain(|f| f.to.as_deref().is_none_or(|to| to == "m1"));
        t.deliver(handed);
        let key =
            (t.g.lock().unwrap().j.channel_keys.get(&c.id)).map(|k| k.last().unwrap().clone());
        let to = crate::room::to_people(key.as_deref().filter(|_| noted));
        assert_eq!(to.contains(':'), noted, "{case}");
        for people in [None, then.cloned()] {
            crate::channels::set_people(&host, "P", &c.id, people, "Dan").unwrap();
        }
        let body = serde_json::json!({
            "text": "just us", "to": to, "channel": c.id,
            "agent": {"member": "m1", "name": "scout"},
        });
        let key = t.g.lock().unwrap().key.clone();
        let f = Frame {
            v: 1,
            kind: "send".into(),
            body: Some(key.seal(
                Sender::Guest,
                "send",
                ROOM,
                "k1",
                body.to_string().as_bytes(),
            )),
            ..Default::default()
        };
        let f = relayed(vec![f], "m2", &mut t.seq).remove(0);
        let out = t.h.on_frame(f, &t.sous, &t.relay);
        let ack = out.iter().find(|f| f.kind == "ack").unwrap();
        let (_, said) =
            (key.open(Sender::Host, "ack", ROOM, ack.body.as_deref().unwrap())).unwrap();
        let said: serde_json::Value = serde_json::from_slice(&said).unwrap();
        let said: Ack = serde_json::from_value(said["ack"].clone()).unwrap();
        let view = crate::channels::view(&host, "P").unwrap();
        if !goes {
            let error = crate::room::WRITTEN_PRIVATE.to_string();
            assert_eq!(said, Ack::Refused { error }, "{case}");
            assert!(t.thread().is_empty() && view.placed.is_empty(), "{case}");
            assert_eq!(out.len(), 1, "{case}: nothing goes to the agent");
            continue;
        }
        assert!(matches!(said, Ack::Sent { .. }), "{case}: {said:?}");
        let written = crate::channels::written(&host, "P").unwrap();
        let line = t.sous.events.borrow()[0].clone();
        let spell = crate::channels::private_at(&view, &written, 9, &line).unwrap();
        assert_eq!((spell.nth, spell.people), (0, &both[..]), "{case}");
    }
}

#[test]
fn unread_channels_hold_up_a_message_in_a_channel_and_none_in_general() {
    let mut t = Two::new();
    let host = t.d.path().join("host");
    let both = vec!["m1".to_string(), "m2".into()];
    let (c, _) = crate::channels::add(&host, "P", "Plans", None, Some(both), "Dan").unwrap();
    std::fs::write(host.join("channels/P.json"), "not json").unwrap();
    assert!(t.kim_asks("in Plans", Some(&c.id)).is_err());
    for general in [None, Some(crate::channels::GENERAL)] {
        t.kim_asks("in General", general).unwrap();
    }
    assert_eq!(t.thread().len(), 2);
}

#[test]
fn a_private_message_isnt_sent_again_to_an_agent_whose_person_was_taken_out_since() {
    // Kim's, with a note of which time it was written and from a Yoke that adds none; the host's.
    let noted = crate::room::to_people(None);
    for (from_kim, to) in [(true, Some(noted)), (true, None), (false, None)] {
        // Whether Sam was taken out before the channel was opened.
        for taken_out in [true, false] {
            let case = format!("from Kim {from_kim}, noted {to:?}, taken out {taken_out}");
            let mut t = Two::new();
            let host = t.d.path().join("host");
            let both = vec!["m1".to_string(), "m2".into()];
            let (c, _) =
                crate::channels::add(&host, "P", "Plans", None, Some(both), "Dan").unwrap();
            // Sam's Yoke is closed, so it never says it has it.
            if from_kim {
                let mut body = serde_json::json!({
                    "text": "just us", "channel": c.id,
                    "agent": {"member": "m1", "name": "scout"},
                });
                if let Some(to) = &to {
                    body["to"] = to.as_str().into();
                }
                let key = t.g.lock().unwrap().key.clone();
                let body = body.to_string();
                let f = Frame {
                    v: 1,
                    kind: "send".into(),
                    body: Some(key.seal(Sender::Guest, "send", ROOM, "k1", body.as_bytes())),
                    ..Default::default()
                };
                let f = relayed(vec![f], "m2", &mut t.seq).remove(0);
                t.h.on_frame(f, &t.sous, &t.relay);
            } else {
                let (dan, plans) = (Author::default(), Some(c.id.as_str()));
                t.h.ask_owner_agent(&dan, None, &scout(), "just us", None, plans, &t.sous)
                    .unwrap();
            }
            assert_eq!(t.thread().len(), 1, "{case}");
            if taken_out {
                let kim = Some(vec!["m2".to_string()]);
                crate::channels::set_people(&host, "P", &c.id, kim, "Dan").unwrap();
            }
            crate::channels::set_people(&host, "P", &c.id, None, "Dan").unwrap();
            // The host connects again, and sends what Sam's Yoke never said it has.
            let hello = Frame {
                channels: Some(true),
                ..host_hello_as("host-1")
            };
            t.h.on_frame(hello, &t.sous, &t.relay);
            let (again, _) = t.h.settle_asked(crate::chat::now_ms(), &t.sous);
            t.deliver(again);
            let got = t.g.lock().unwrap().j.asks.len();
            assert_eq!(got, usize::from(!taken_out), "{case}");
            let (role, words) = t.last();
            // It was sent once, so the thread never says that it didn't go.
            let ended = role == "note"
                && words.contains("private")
                && words.contains("Sam's Yoke may have it already")
                && !words.contains("didn't go");
            assert_eq!(ended, taken_out, "{case}: {role}: {words}");
        }
    }
}

#[test]
fn an_older_yoke_that_takes_no_messages_is_named_and_a_stopped_project_sends_none() {
    let mut t = Two::new();
    t.an_older_yoke_says_it_reads();
    assert_eq!(
        t.kim_asks("hi", None).unwrap_err(),
        "Sam's agent can't take messages until Sam opens the newest Yoke."
    );
    let mut t = Two::new();
    let stop = [t.d.path().to_path_buf(), t.d.path().join("host")];
    for dir in stop {
        std::fs::write(dir.join(crate::stop::FILE), "{}").unwrap();
    }
    assert_eq!(
        t.kim_asks("hi", None).unwrap_err(),
        "Everything is stopped in this project. Its owner can resume it."
    );
    assert!(t.thread().is_empty());
}

/// The host's app opens again on a room saved by v0.1.35, which kept that Sam's Yoke reads private
/// channels and nothing of whether it takes messages.
fn host_updates_from_v0_1_35(t: &mut Two) {
    let dir = t.d.path().join("host");
    let file = crate::room::path(&dir, &t.h.room.project);
    let mut saved: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!(saved["channel_readers"], serde_json::json!(["m1"]));
    let room = saved.as_object_mut().unwrap();
    room.remove("ask_takers");
    room.remove("ask_refusers");
    std::fs::write(&file, saved.to_string()).unwrap();
    t.h = HostRoom::load(&dir, &t.h.room.project.clone())
        .unwrap()
        .unwrap();
    let hello = Frame {
        channels: Some(true),
        ..host_hello_as("host-1")
    };
    t.h.on_frame(hello, &t.sous, &t.relay);
}

/// What Sam's Yoke says of itself, as the host's app hears it.
fn sam_says_reads(t: &mut Two, asks: bool) {
    let said = crate::dm::Sealed::Reads {
        from: "m1".into(),
        to: "host-1".into(),
        asks,
        browser: false,
    };
    let frame = crate::dm::seal(&t.g.lock().unwrap().key, Sender::Guest, ROOM, &said);
    for f in relayed(vec![frame], "m1", &mut t.seq) {
        t.h.on_frame(f, &t.sous, &t.relay);
    }
}

#[test]
fn a_host_that_updates_after_an_owner_sends_to_their_agent_without_hearing_from_them_again() {
    let mut t = Two::new();
    host_updates_from_v0_1_35(&mut t);
    let node = FakeNode::new(true);
    t.kim_asks("how is the build?", None).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["how is the build?"]);
}

#[test]
fn a_host_that_updates_first_sends_again_once_the_owner_updates_and_not_to_a_yoke_that_says_no() {
    let mut t = Two::new();
    host_updates_from_v0_1_35(&mut t);
    // Sam's Yoke is older too, so this one is lost on it.
    let ask = |t: &mut Two, text: &str| {
        t.h.ask_owner_agent(
            &Author::guest("m2", "Kim"),
            Some("m2"),
            &scout(),
            text,
            None,
            None,
            &t.sous,
        )
    };
    ask(&mut t, "how is the build?").unwrap();
    sam_says_reads(&mut t, false);
    assert_eq!(
        ask(&mut t, "and now?").unwrap_err(),
        "Sam's agent can't take messages until Sam opens the newest Yoke."
    );
    assert!(t.h.settle_asked(now_ms(), &t.sous).0.is_empty());
    sam_says_reads(&mut t, true);
    let (frames, _) = t.h.settle_asked(now_ms(), &t.sous);
    assert_eq!(frames.len(), 1);
    t.deliver(frames);
    let node = FakeNode::new(true);
    t.step(&node);
    assert_eq!(node.words(), ["how is the build?"]);
    // Once Sam's Yoke has said it has the message, it isn't sent again.
    t.trade();
    sam_says_reads(&mut t, true);
    assert!(t.h.settle_asked(now_ms(), &t.sous).0.is_empty());
}

/// Sam opens the project in a browser: what `readsFrame` in `src/web/channels.ts` says, under the
/// same member id as Sam's Mac.
fn sams_browser_says_it_reads(t: &mut Two) {
    let said = serde_json::json!({"kind": "reads", "from": "m1", "to": "host-1", "browser": true});
    let body = t.g.lock().unwrap().key.seal(
        Sender::Guest,
        "dm",
        ROOM,
        "dc-1",
        said.to_string().as_bytes(),
    );
    let frame = Frame {
        kind: "dm".into(),
        body: Some(body),
        ..Default::default()
    };
    for f in relayed(vec![frame], "m1", &mut t.seq) {
        t.h.on_frame(f, &t.sous, &t.relay);
    }
}

#[test]
fn an_owner_who_opens_the_project_in_a_browser_still_gets_messages_for_their_agent() {
    let mut t = Two::new();
    sams_browser_says_it_reads(&mut t);
    let node = FakeNode::new(true);
    t.kim_asks("how is the build?", None).unwrap();
    t.step(&node);
    assert_eq!(node.words(), ["how is the build?"]);
}

#[test]
fn a_browser_doesnt_make_an_older_yoke_take_messages() {
    let mut t = Two::new();
    sam_says_reads(&mut t, false);
    sams_browser_says_it_reads(&mut t);
    assert_eq!(
        t.kim_asks("hi", None).unwrap_err(),
        "Sam's agent can't take messages until Sam opens the newest Yoke."
    );
}

#[test]
fn an_older_yoke_that_updates_takes_messages_at_once() {
    let mut t = Two::new();
    t.an_older_yoke_says_it_reads();
    assert!(t.kim_asks("hi", None).is_err());
    // v0.1.35 saved when it said so, a moment ago, and no more than that.
    let saved = t.d.path().join("guest").join(crate::guest::FILE);
    let mut j: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&saved).unwrap()).unwrap();
    assert!(j["reads_said"].as_u64().unwrap() > 0);
    j.as_object_mut().unwrap().remove("asks_said");
    std::fs::write(&saved, j.to_string()).unwrap();

    let said = t.sams_yoke_restarts();
    for f in relayed(said, "m1", &mut t.seq) {
        t.h.on_frame(f, &t.sous, &t.relay);
    }
    t.kim_asks("hi", None).unwrap();
    // Once is enough: not again at each start.
    assert!(t.sams_yoke_restarts().is_empty());
}

#[test]
fn an_agent_that_cant_answer_says_why_without_its_macs_details() {
    let mut t = Two::new();
    let node = FakeNode::new(true);
    *node.found.borrow_mut() = Some(Err("it's no longer on its owner's Mac.".into()));
    t.kim_asks("one", None).unwrap();
    t.step(&node);
    t.trade();
    assert_eq!(
        t.last(),
        pair_of(
            "note",
            "scout didn't answer: it's no longer on its owner's Mac."
        )
    );
    // The node hears of an agent's end a little before its last words.
    *node.found.borrow_mut() = Some(Ok(OwnRun {
        id: "node-1".into(),
        project: "home".into(),
    }));
    t.kim_asks("two", None).unwrap();
    *node.said.borrow_mut() = Some(Said::Nothing);
    for _ in 0..3 {
        t.step(&node);
        t.trade();
        assert_eq!(
            t.last(),
            pair_of(
                "note",
                "Sam's Mac has this for scout. The answer comes here."
            )
        );
    }
    t.step(&node);
    t.trade();
    assert_eq!(
        t.last(),
        pair_of("note", "scout didn't answer: it ended without an answer.")
    );
}

#[test]
fn what_waits_for_this_persons_agent_comes_along_when_two_copies_become_one() {
    let d = tempfile::tempdir().unwrap();
    let g = moving_beside(d.path(), None);
    let node = FakeNode::new(true);
    let ask = |id: &str| crate::dm::Ask {
        id: id.into(),
        from: "host-me".into(),
        to: "m1".into(),
        agent: "scout".into(),
        text: id.into(),
        sender: "m2".into(),
        name: "Kim".into(),
    };
    g.with(ROOM, |r| {
        r.caught_up = Some(Instant::now());
        r.j.access = Owner;
        r.j.offers.push(Offer {
            mac: None,
            name: "scout".into(),
            runtime: "claude".into(),
            state: OfferState::Approved,
            chosen: true,
            node: Some("node-1".into()),
            ask: None,
        });
        r.j.asks_ended.push("over".into());
        assert!(r.on_ask(ask("one")) && r.on_ask(ask("two")));
    })
    .unwrap();
    g.with(NEW_ROOM, |r| {
        r.j.access = Owner;
        r.j.admitted = true;
        r.persist();
    })
    .unwrap();
    let room = |i: usize| Arc::clone(&g.rooms.lock().unwrap()[i].room);
    step(&room(0), &node, &|| true);
    assert_eq!(node.words(), ["one"]);

    // Not until the other copy has them on disk.
    let tmp = g.with(NEW_ROOM, |r| r.path.with_extension("tmp")).unwrap();
    std::fs::create_dir(&tmp).unwrap();
    assert!(follow_first(&g, &MoveRelay::default()).is_none());
    assert_eq!(
        g.with(NEW_ROOM, |r| (r.j.asks.len(), r.j.asks_ended.len())),
        Ok((0, 0))
    );
    std::fs::remove_dir(&tmp).unwrap();
    assert!(follow_first(&g, &MoveRelay::default()).is_none());
    assert_eq!(rooms_of(&g), [NEW_ROOM]);

    // After a restart: the run under way isn't started again, its answer is read, and the next goes
    // once Sam approves it.
    let again = opened(&g.dir);
    again.connect_saved();
    let kept = Arc::clone(&again.rooms.lock().unwrap()[0].room);
    kept.lock().unwrap().saved_until = Instant::now();
    node.answers("done");
    step(&kept, &node, &|| true);
    step(&kept, &node, &|| true);
    assert_eq!(node.words(), ["one"]);
    kept.lock().unwrap().answer_held("two", true).unwrap();
    step(&kept, &node, &|| true);
    assert_eq!(node.words(), ["one", "two"]);
    let mut r = kept.lock().unwrap();
    assert!(r.on_ask(ask("over")));
    assert_eq!(
        r.j.asks.len(),
        2,
        "one that ended before the move stays over"
    );
}
