use super::*;
use std::cell::{Cell, RefCell};

/// A project server's chat, as `relay/src/projectLog.ts` keeps it: each event's `by` is whoever is
/// signed in, never what the client says.
pub(crate) struct Log {
    pub(crate) signed_in: RefCell<String>,
    pub(crate) events: RefCell<Vec<Value>>,
    pub(crate) posted: RefCell<Vec<Value>>,
    /// The channels besides General, and each request id that added one with its answer.
    pub(crate) channels: RefCell<Vec<Value>>,
    added: RefCell<HashMap<String, Value>>,
    /// Each request's state, and every change of one, in order.
    requests: RefCell<HashMap<String, String>>,
    changes: RefCell<Vec<(String, String)>>,
    /// The next message posted gets no answer, and isn't there yet.
    lose_post: Cell<bool>,
    /// The messages asked to be deleted, and what the next asks to are refused with.
    deletes: RefCell<Vec<String>>,
    refuse_delete: RefCell<Option<&'static str>>,
    /// The next answer to a channel's adding is lost on its way.
    pub(crate) lose_answer: Cell<bool>,
    page: usize,
    pub(crate) down: Cell<bool>,
    /// An import of the project's tasks was started and never finished.
    pub(crate) importing: Cell<bool>,
    pub(crate) refuse: RefCell<Option<&'static str>>,
}

impl Log {
    pub(crate) fn new() -> Log {
        Log {
            signed_in: RefCell::new("user_host".into()),
            events: RefCell::default(),
            posted: RefCell::default(),
            channels: RefCell::default(),
            added: RefCell::default(),
            requests: RefCell::default(),
            changes: RefCell::default(),
            lose_post: Cell::new(false),
            deletes: RefCell::default(),
            refuse_delete: RefCell::default(),
            lose_answer: Cell::new(false),
            page: 500,
            down: Cell::new(false),
            importing: Cell::new(false),
            refuse: RefCell::default(),
        }
    }

    /// Someone else says `data` in `channel`, as their app posts it.
    pub(crate) fn say(&self, by: &str, agent: Option<&str>, channel: &str, data: Value) {
        let was = self.signed_in.replace(by.into());
        let mut body = data;
        body["channel"] = json!(channel);
        if let Some(a) = agent {
            body["agent"] = json!(a);
        }
        self.ask("POST", "/messages", Some(body)).unwrap();
        self.posted.borrow_mut().pop();
        self.signed_in.replace(was);
    }

    /// What a write to `/channels` does, as `setChannel` and `deleteChannel` there.
    fn channel(&self, method: &str, id: Option<&str>, mut body: Value) -> Result<Value, Refusal> {
        let no = |code: &str| {
            Err(Refusal {
                code: Some(code.into()),
                why: code.into(),
            })
        };
        if let Some(code) = *self.refuse.borrow() {
            return no(code);
        }
        let request = body["id"].as_str().map(str::to_string);
        if let Some(prior) = request
            .as_ref()
            .and_then(|r| self.added.borrow().get(r).cloned())
        {
            return Ok(prior);
        }
        body.as_object_mut().unwrap().remove("id");
        // Not `body["people"]`, which would add one to a change that names none.
        if let Some(people) = body.get_mut("people").and_then(Value::as_array_mut) {
            people.retain(|p| p != "user_host");
            if (people.iter()).any(|p| !["user_web", "user_eve"].contains(&p.as_str().unwrap())) {
                return no("no_member");
            }
        }
        let mut channels = self.channels.borrow_mut();
        let at = channels
            .iter()
            .position(|c| Some(c["id"].as_str().unwrap()) == id);
        if id.is_some() && at.is_none() {
            return no("no_channel");
        }
        let was = at.map(|at| channels[at].clone());
        let kind = match (method, at) {
            ("DELETE", Some(at)) => {
                let said = |e: &Value| e["kind"] == "message" || e["kind"] == "message_deleted";
                let used = |e: &Value| said(e) && e["ref"].as_str() == id;
                if self.events.borrow().iter().any(used) {
                    return no("channel_used");
                }
                channels.remove(at);
                "channel_left"
            }
            (_, Some(at)) => {
                let asks = body.as_object().unwrap();
                if asks.get("people") == Some(&Value::Null) && !channels[at]["people"].is_null() {
                    return no("private");
                }
                for (k, v) in asks {
                    channels[at][k] = v.clone();
                }
                "channel"
            }
            (_, None) => {
                let mut made = json!({"id": format!("c-{}", self.added.borrow().len()),
                    "agents": null, "people": null});
                for (k, v) in body.as_object().unwrap() {
                    made[k] = v.clone();
                }
                channels.push(made);
                "channel"
            }
        };
        let id = id.map_or_else(|| channels.last().unwrap()["id"].clone(), |id| json!(id));
        drop(channels);
        self.raw(json!({"kind": kind, "ref": id, "by": "user_host", "data": {}}));
        let mut answer = json!({ "id": id });
        if let Some(was) = was {
            answer["was"] = was;
        }
        let key = request.unwrap_or_else(crate::store::new_id);
        self.added.borrow_mut().insert(key, answer.clone());
        if self.lose_answer.replace(false) {
            return Err(Refusal {
                code: None,
                why: "timed out".into(),
            });
        }
        Ok(answer)
    }

    /// An event as the log holds it, whatever its fields say.
    pub(crate) fn raw(&self, mut event: Value) {
        event["seq"] = json!(self.events.borrow().len() as u64 + 1);
        self.events.borrow_mut().push(event);
    }
}

impl Server for Log {
    fn person(&self) -> Option<String> {
        Some(self.signed_in.borrow().clone())
    }

    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if self.down.get() {
            return Err(Refusal {
                code: None,
                why: "Yoke can't reach the project server: timed out.".into(),
            });
        }
        match (method, path) {
            ("POST", "/messages") if self.lose_post.replace(false) => Err(Refusal {
                code: None,
                why: "timed out".into(),
            }),
            ("POST", "/messages") => {
                let mut body = body.unwrap();
                self.posted.borrow_mut().push(body.clone());
                if let Some(code) = *self.refuse.borrow() {
                    return Err(Refusal {
                        code: Some(code.into()),
                        why: code.into(),
                    });
                }
                // An id is one writer's: theirs sent again is answered as before, anyone else's refused.
                let events = self.events.borrow();
                let held = events.iter().find(|e| e["data"]["id"] == body["id"]);
                if let Some(held) = held {
                    if held["by"] == json!(*self.signed_in.borrow()) {
                        return Ok(json!({ "seq": held["seq"] }));
                    }
                    return Err(Refusal {
                        code: Some("id_used".into()),
                        why: "id_used".into(),
                    });
                }
                drop(events);
                if let (Some(id), Some(_)) = (body["id"].as_str(), body.get("to")) {
                    (self.requests.borrow_mut())
                        .entry(id.into())
                        .or_insert_with(|| "waiting".into());
                }
                let channel = body["channel"].take();
                let agent = body["agent"].take();
                let o = body.as_object_mut().unwrap();
                o.remove("channel");
                o.remove("agent");
                // One id is taken once from each person, however often it is sent.
                let again = |e: &&Value| {
                    e["data"]["id"] == body["id"] && e["by"] == **self.signed_in.borrow()
                };
                if let Some(prior) = self.events.borrow().iter().find(again) {
                    return Ok(json!({ "seq": prior["seq"] }));
                }
                let seq = self.events.borrow().len() as u64 + 1;
                let mut e = json!({"seq": seq, "at": crate::chat::now_ms(), "by": *self.signed_in.borrow(),
                    "kind": "message", "ref": channel, "data": body});
                if !agent.is_null() {
                    e["agent"] = agent;
                }
                self.events.borrow_mut().push(e);
                Ok(json!({ "seq": seq }))
            }
            ("DELETE", p) if p.starts_with("/messages/") => {
                let id = &p["/messages/".len()..];
                self.deletes.borrow_mut().push(id.into());
                let no = |code: &str| {
                    Err(Refusal {
                        code: Some(code.into()),
                        why: code.into(),
                    })
                };
                if let Some(code) = *self.refuse_delete.borrow() {
                    return no(code);
                }
                let mut events = self.events.borrow_mut();
                let it = |e: &&mut Value| e["kind"] == "message" && e["data"]["id"] == id;
                let Some(e) = events.iter_mut().find(it) else {
                    return no("no_message");
                };
                // Its words go, and one naming only its id comes at the end.
                let (by, at) = (e["by"].clone(), e["ref"].clone());
                e["kind"] = json!("gone");
                e["data"] = json!({});
                let seq = events.len() + 1;
                events.push(
                    json!({"seq": seq, "at": 9, "by": by, "kind": "message_deleted",
                    "ref": at, "data": {"id": id}}),
                );
                Ok(json!({ "id": id, "seq": seq }))
            }
            ("PATCH", p) if p.starts_with("/requests/") => {
                let id = &p["/requests/".len()..];
                let to = body.unwrap()["state"].as_str().unwrap().to_string();
                let mut requests = self.requests.borrow_mut();
                let Some(is) = requests.get_mut(id) else {
                    return Err(Refusal {
                        code: Some("no_request".into()),
                        why: "no_request".into(),
                    });
                };
                let from: &[&str] = match to.as_str() {
                    "taken" => &["waiting"],
                    "done" => &["taken"],
                    _ => &["waiting", "taken"],
                };
                if !from.contains(&is.as_str()) {
                    let code = format!("request_{is}");
                    return Err(Refusal {
                        why: code.clone(),
                        code: Some(code),
                    });
                }
                is.clone_from(&to);
                self.changes.borrow_mut().push((id.into(), to));
                if self.lose_answer.replace(false) {
                    return Err(Refusal {
                        code: None,
                        why: "timed out".into(),
                    });
                }
                Ok(json!({}))
            }
            ("GET", "/import?after=0") if self.importing.get() => {
                Ok(json!({"tasks": [], "memories": [], "next": null}))
            }
            ("GET", "/import?after=0") => Err(Refusal {
                code: Some("tasks_on_server".into()),
                why: "tasks_on_server".into(),
            }),
            ("GET", "/members") => Ok(json!({"host": "user_host", "members": [
                {"id": "user_host", "name": "Hana"}, {"id": "user_web", "name": "Robin"},
                {"id": "user_eve", "name": "Eve"}]})),
            ("GET", "/channels") => {
                let general = json!({"id": "general", "name": "General", "agents": null,
                    "people": null});
                let mut all = vec![general];
                all.extend(self.channels.borrow().iter().cloned());
                Ok(json!({ "channels": all }))
            }
            (_, p) if method != "GET" && p.starts_with("/channels") => {
                self.channel(method, p.strip_prefix("/channels/"), body.unwrap())
            }
            ("GET", p) if p.starts_with("/events?since=") => {
                let since: u64 = p["/events?since=".len()..].parse().unwrap();
                let events = self.events.borrow();
                let after: Vec<&Value> = events
                    .iter()
                    .filter(|e| e["seq"].as_u64().unwrap() > since)
                    .collect();
                let page: Vec<Value> = after.iter().take(self.page).map(|e| (*e).clone()).collect();
                let seq = page.last().map_or(since, |e| e["seq"].as_u64().unwrap());
                Ok(json!({"events": page, "seq": seq, "more": after.len() > self.page}))
            }
            _ => panic!("not on the server: {method} {path}"),
        }
    }
}

pub(crate) const PROJECT: &str = "proj";
pub(crate) const ASKED: &str = "01HOSTMESSAGE0000000000001";

pub(crate) fn host_message(id: &str, text: &str, cook: Option<&str>) -> Event {
    Event::Sent {
        id: id.into(),
        at: crate::chat::now_ms(),
        text: text.into(),
        to: PROJECT.into(),
        label: "Concierge".into(),
        cook: cook.map(str::to_string),
        context: None,
        author: Author::default(),
        ticket: Some("t-1".into()),
        group_id: None,
        unwatched: false,
    }
}

pub(crate) fn reply(id: &str, file: &str, text: &str) -> Event {
    Event::Reply {
        id: id.into(),
        at: crate::chat::now_ms(),
        file: file.into(),
        seq: Some(0),
        is_final: true,
        text: text.into(),
        from: None,
    }
}

pub(crate) fn texts(threads: &Threads) -> Vec<String> {
    threads
        .load(PROJECT)
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            Event::Sent { text, .. } | Event::Reply { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect()
}

pub(crate) fn always() -> bool {
    true
}

/// The project moved before the thread's messages were written, so they are posted.
pub(crate) fn moved(dir: &Path) {
    write_json(&path(dir, PROJECT), &Place::default()).unwrap();
}

/// The wait after a failed post is over.
fn waited(dir: &Path) {
    let mut place = read(dir, PROJECT).unwrap();
    place.retry_at = 0;
    write_json(&path(dir, PROJECT), &place).unwrap();
}

fn posted_texts(log: &Log) -> Vec<Value> {
    log.posted
        .borrow()
        .iter()
        .map(|b| b["text"].clone())
        .collect()
}

/// Yoke's own lines in the thread, which only the host reads.
pub(crate) fn notices(threads: &Threads) -> Vec<String> {
    threads
        .load(PROJECT)
        .unwrap()
        .iter()
        .filter_map(|e| match e {
            Event::Sent { text, author, .. } if author.role == Role::Notice => Some(text.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn the_hosts_message_and_its_agents_reply_reach_the_server_as_whoever_is_signed_in() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "Ship the fix", Some("ada")),
                reply(ASKED, "r1.md", "On it"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();

    let posted = log.posted.borrow().clone();
    assert_eq!(posted.len(), 2, "{posted:?}");
    // Nothing in what the Mac sends says who wrote it: the server takes that from the sign-in.
    assert_eq!(
        posted[0],
        json!({"id": ASKED, "text": "Ship the fix", "channel": "general",
            "to": {"member": "user_host", "agent": "ada"}})
    );
    assert_eq!(posted[1]["text"], "On it");
    assert_eq!(posted[1]["re"], ASKED);
    assert_eq!(posted[1]["agent"], "ada");
    let events = log.events.borrow().clone();
    assert_eq!(events[0]["by"], "user_host");
    assert_eq!(events[1]["by"], "user_host");
    assert_eq!(events[1]["agent"], "ada");

    // Read back, they are the thread's own, and a second pass sends nothing again.
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.posted.borrow().len(), 2);
    assert_eq!(texts(&threads), ["Ship the fix", "On it"]);
    assert_eq!(read(dir.path(), PROJECT).unwrap().seq, 2);
}

#[test]
fn a_message_from_the_web_app_shows_in_the_thread_and_waits_on_no_agent_here() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "Ship the fix", Some("ada"))])
        .unwrap();
    let log = Log::new();
    log.say(
        "user_web",
        None,
        "general",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "Hello from the web"}),
    );
    log.say(
        "user_web",
        None,
        "general",
        json!({"id": "01WEBMESSAGE00000000000002", "text": "Ada, look at this",
            "to": {"member": "user_host", "agent": "ada"}}),
    );
    // Another member's agent answers the host's message it wasn't asked: its own line.
    log.say(
        "user_web",
        Some("bo"),
        "general",
        json!({"id": "01WEBMESSAGE00000000000003", "text": "I can help", "re": ASKED}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();

    let thread = threads.load(PROJECT).unwrap();
    let Event::Sent {
        id,
        text,
        author,
        cook,
        ticket,
        ..
    } = &thread[1]
    else {
        panic!("{thread:?}")
    };
    assert_eq!(id, "s-01WEBMESSAGE00000000000001");
    assert_eq!(text, "Hello from the web");
    assert_eq!(
        (author.id.as_str(), author.name.as_str(), author.role),
        ("user_web", "Robin", Role::Guest)
    );
    assert_eq!((cook, ticket), (&None, &None));
    let Event::Sent {
        cook,
        label,
        ticket,
        ..
    } = &thread[2]
    else {
        panic!("{thread:?}")
    };
    assert_eq!((cook.as_deref(), label.as_str()), (Some("ada"), "ada"));
    assert_eq!(*ticket, None);
    let Event::Sent { author, text, .. } = &thread[3] else {
        panic!("{thread:?}")
    };
    assert_eq!(
        (author.name.as_str(), text.as_str()),
        ("bo (Robin)", "I can help")
    );

    // Only the host's own message, which its agent was given, waits for an answer here.
    let open = threads.open_messages(PROJECT).unwrap();
    assert_eq!(open, [(ASKED.to_string(), PROJECT.to_string())]);
    // And nothing read is posted back.
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.posted.borrow().len(), 1);
}

#[test]
fn an_agents_answer_from_its_owner_goes_under_the_message_it_was_asked() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "Ada, a hand?", Some("ada"))])
        .unwrap();
    // The host's own agent answers, signed in as the host (the host's other Mac posted it).
    log.say(
        "user_host",
        Some("ada"),
        "general",
        json!({"id": "01WEBMESSAGE00000000000009", "text": "Sure", "re": ASKED}),
    );
    // A request from the web to Robin's agent, answered by Robin's agent.
    log.say(
        "user_web",
        None,
        "general",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "Bo, check the build",
            "to": {"member": "user_web", "agent": "bo"}}),
    );
    log.say(
        "user_web",
        Some("bo"),
        "general",
        json!({"id": "01WEBMESSAGE00000000000002", "text": "Build is green",
            "re": "01WEBMESSAGE00000000000001"}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let thread = threads.load(PROJECT).unwrap();
    assert_eq!(thread.len(), 4, "{thread:?}");
    let Event::Reply { id, text, .. } = &thread[1] else {
        panic!("{thread:?}")
    };
    assert_eq!((id.as_str(), text.as_str()), (ASKED, "Sure"));
    let Event::Reply { id, text, .. } = &thread[3] else {
        panic!("{thread:?}")
    };
    assert_eq!(
        (id.as_str(), text.as_str()),
        ("s-01WEBMESSAGE00000000000001", "Build is green")
    );
    // A reply read from the server is never posted back as this Mac's: only the host's message.
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("Ada, a hand?")]);
}

#[test]
fn a_member_cant_answer_for_an_agent_that_isnt_theirs() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(
            PROJECT,
            &[host_message(ASKED, "Ship it?", Some("concierge"))],
        )
        .unwrap();
    // Robin says their message is the host's Concierge answering.
    log.say(
        "user_web",
        Some("concierge"),
        "general",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "Shipped, all green", "re": ASKED}),
    );
    // A request to Robin's agent, which Eve answers as that agent.
    log.say(
        "user_web",
        None,
        "general",
        json!({"id": "01WEBMESSAGE00000000000002", "text": "Bo, check the build",
            "to": {"member": "user_web", "agent": "bo"}}),
    );
    log.say(
        "user_eve",
        Some("bo"),
        "general",
        json!({"id": "01WEBMESSAGE00000000000003", "text": "Build is green",
            "re": "01WEBMESSAGE00000000000002"}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let thread = threads.load(PROJECT).unwrap();
    assert!(
        !thread.iter().any(|e| matches!(e, Event::Reply { .. })),
        "{thread:?}"
    );
    let Event::Sent {
        id, author, text, ..
    } = &thread[1]
    else {
        panic!("{thread:?}")
    };
    assert_eq!(id, "s-01WEBMESSAGE00000000000001");
    assert_eq!(text, "Shipped, all green");
    // Shown as Robin's, under Robin's name.
    assert_eq!(
        (author.id.as_str(), author.name.as_str(), author.role),
        ("user_web/concierge", "concierge (Robin)", Role::Guest)
    );
    let Event::Sent { author, .. } = &thread[3] else {
        panic!("{thread:?}")
    };
    assert_eq!(author.name, "bo (Eve)");
    // The host's message still waits for its Concierge's own answer.
    assert_eq!(
        threads.open_messages(PROJECT).unwrap(),
        [(ASKED.to_string(), PROJECT.to_string())]
    );
}

#[test]
fn what_was_said_while_the_server_was_out_of_reach_is_read_once_it_is_back() {
    let dir = tempfile::tempdir().unwrap();
    let mut log = Log::new();
    log.page = 2;
    for n in 1..=3 {
        log.say(
            "user_web",
            None,
            "general",
            json!({"id": format!("01WEBMESSAGE0000000000000{n}"), "text": format!("m{n}")}),
        );
    }
    let threads = Threads::new(dir.path());
    log.down.set(true);
    assert!(sync(dir.path(), &threads, PROJECT, &log, &always).is_err());
    assert!(texts(&threads).is_empty());
    log.down.set(false);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(texts(&threads), ["m1", "m2", "m3"]);

    // Said while this Mac was off; it comes back with only what it had on disk.
    log.say(
        "user_web",
        None,
        "general",
        json!({"id": "01WEBMESSAGE00000000000004", "text": "m4"}),
    );
    let threads = Threads::new(dir.path());
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(texts(&threads), ["m1", "m2", "m3", "m4"]);
    assert_eq!(read(dir.path(), PROJECT).unwrap().seq, 4);

    // Asked again from the start (a place file lost), nothing is shown twice.
    write_json(&path(dir.path(), PROJECT), &Place::default()).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(texts(&threads), ["m1", "m2", "m3", "m4"]);
}

#[test]
fn a_message_the_server_cant_take_or_place_is_named_and_not_shown_in_the_wrong_channel() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let (channel, _) = channels::add(dir.path(), PROJECT, "Design", None, None, "Hana").unwrap();
    channels::place(dir.path(), PROJECT, ASKED, &channel.id).unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "In design", None)])
        .unwrap();
    let log = Log::new();
    log.say(
        "user_web",
        None,
        "c-elsewhere",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "private elsewhere"}),
    );
    // The server holds no more channels, so Design isn't there.
    *log.refuse.borrow_mut() = Some("too_many_channels");
    let place = sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(log.posted.borrow().is_empty());
    assert_eq!(
        place.not_posted,
        [(
            ASKED.to_string(),
            "Its channel isn't on the project server.".to_string()
        )]
    );
    assert_eq!(place.not_shown, ["01WEBMESSAGE00000000000001"]);
    assert_eq!(
        notices(&threads),
        [
            "Yoke couldn't put a message on the project server, so no one there \
          sees it: Its channel isn't on the project server."
        ]
    );
    assert!(!texts(&threads).contains(&"private elsewhere".to_string()));
}

#[test]
fn a_refused_message_is_named_once_and_the_rest_go_on() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "One", None)])
        .unwrap();
    let log = Log::new();
    *log.refuse.borrow_mut() = Some("viewer");
    let place = sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        place.not_posted,
        [(
            ASKED.to_string(),
            "Viewers can't write in this project.".to_string()
        )]
    );
    // The host is told, in a line of Yoke's own.
    assert_eq!(
        notices(&threads),
        [
            "Yoke couldn't put a message on the project server, so no one there \
          sees it: Viewers can't write in this project."
        ]
    );
    *log.refuse.borrow_mut() = None;
    threads
        .add_from_server(
            PROJECT,
            &[host_message("01HOSTMESSAGE0000000000002", "Two", None)],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let posted: Vec<Value> = log
        .posted
        .borrow()
        .iter()
        .map(|b| b["text"].clone())
        .collect();
    assert_eq!(posted, [json!("One"), json!("Two")]);
}

#[test]
fn a_message_that_couldnt_be_sent_goes_again_under_the_same_id() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "One", None)])
        .unwrap();
    let log = Log::new();
    log.down.set(true);
    assert!(sync(dir.path(), &threads, PROJECT, &log, &always).is_err());
    log.down.set(false);
    waited(dir.path());
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let posted = log.posted.borrow();
    assert_eq!(posted.len(), 1);
    assert_eq!(posted[0]["id"], ASKED);
}

/// A room project's sous whose thread holds one message.
struct OneMessage {
    on_server: bool,
}

impl crate::room::Sous for OneMessage {
    fn send(
        &self,
        _: &str,
        _: Option<&str>,
        _: &Author,
        _: Option<String>,
    ) -> Result<Event, crate::room::Undelivered> {
        unreachable!()
    }
    fn thread(&self) -> Result<Vec<Event>, String> {
        Ok(vec![host_message(ASKED, "Hi", None)])
    }
    fn on_server(&self) -> bool {
        self.on_server
    }
    fn beads(&self) -> Result<Value, String> {
        Ok(json!([]))
    }
    fn agents(&self, _: &BTreeSet<String>) -> Result<Value, String> {
        Ok(json!({"agents": []}))
    }
}

#[test]
fn a_project_not_moved_still_shares_its_chat_through_the_room() {
    let room = crate::room::gather(&OneMessage { on_server: false }, false, &|_| vec![]);
    assert_eq!(room.events().map(<[Event]>::len), Some(1));
    let moved = crate::room::gather(&OneMessage { on_server: true }, false, &|_| vec![]);
    assert_eq!(
        moved.events(),
        None,
        "a moved project's chat goes by its server"
    );

    // And the server loop leaves a project still in bd alone.
    let rig = crate::bridge::tests::Rig::new();
    let threads = Threads::new(rig.dir.path());
    let folder = rig.dir.path().join("project");
    std::fs::create_dir_all(folder.join(".beads")).unwrap();
    let project = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
    let nowhere = |_: &str| -> Result<Box<dyn Server>, String> {
        panic!("a project still in bd has no server to ask")
    };
    tick_with(
        rig.dir.path(),
        &threads,
        &[project],
        &|_| true,
        &always,
        &nowhere,
        &|_| panic!("its channels are its own"),
    );
}

#[test]
fn a_deleted_message_is_never_posted() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let deleted = |id: &str| Event::Cancelled {
        id: id.into(),
        at: crate::chat::now_ms(),
        deleted: true,
    };
    // Deleted before the project moved's first pass, and one deleted while it waits to be posted.
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "my password is hunter-two", None),
                deleted(ASKED),
                host_message("01HOSTMESSAGE0000000000002", "Keep this", None),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("Keep this")]);

    // One cancelled but not deleted still went to its agent, so it is posted.
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message("01HOSTMESSAGE0000000000003", "Never mind", None),
                Event::Cancelled {
                    id: "01HOSTMESSAGE0000000000003".into(),
                    at: crate::chat::now_ms(),
                    deleted: false,
                },
            ],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        posted_texts(&log),
        [json!("Keep this"), json!("Never mind")]
    );
}

#[test]
fn a_refusal_that_can_pass_keeps_the_message_and_tries_it_again_later() {
    for code in ["unauthorized", "rate_limited", "not_found"] {
        let dir = tempfile::tempdir().unwrap();
        moved(dir.path());
        let threads = Threads::new(dir.path());
        threads
            .add_from_server(
                PROJECT,
                &[
                    host_message(ASKED, "One", None),
                    host_message("01HOSTMESSAGE0000000000002", "Two", None),
                ],
            )
            .unwrap();
        let log = Log::new();
        *log.refuse.borrow_mut() = Some(code);
        assert!(
            sync(dir.path(), &threads, PROJECT, &log, &always).is_err(),
            "{code}"
        );
        let place = read(dir.path(), PROJECT).unwrap();
        assert!(place.not_posted.is_empty(), "{code}: {place:?}");
        assert_eq!(place.posted, 0, "{code}");
        assert!(notices(&threads).is_empty(), "{code}");

        // Not asked again until its wait is over, which grows with each failure.
        let first = place.retry_at;
        assert!(first > crate::chat::now_ms(), "{code}");
        *log.refuse.borrow_mut() = None;
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        assert_eq!(log.posted.borrow().len(), 1, "{code}: asked again too soon");
        *log.refuse.borrow_mut() = Some(code);
        waited(dir.path());
        let before = crate::chat::now_ms();
        assert!(sync(dir.path(), &threads, PROJECT, &log, &always).is_err());
        let place = read(dir.path(), PROJECT).unwrap();
        assert_eq!(place.retries, 2, "{code}");
        assert!(
            place.retry_at >= before + 10_000,
            "{code}: the second wait is twice the first"
        );

        *log.refuse.borrow_mut() = None;
        waited(dir.path());
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        let ids: Vec<Value> = log
            .posted
            .borrow()
            .iter()
            .map(|b| b["id"].clone())
            .collect();
        assert_eq!(
            ids,
            [
                json!(ASKED),
                json!(ASKED),
                json!(ASKED),
                json!("01HOSTMESSAGE0000000000002")
            ],
            "{code}"
        );
        assert_eq!(log.events.borrow().len(), 2, "{code}");
        assert_eq!(read(dir.path(), PROJECT).unwrap().retries, 0, "{code}");
    }
}

#[test]
fn what_the_thread_held_when_the_project_moved_stays_here() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "Before the move", Some("ada")),
                reply(ASKED, "r1.md", "Old answer"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(log.posted.borrow().is_empty());
    // What is said from then on goes.
    threads
        .add_from_server(
            PROJECT,
            &[host_message(
                "01HOSTMESSAGE0000000000002",
                "After the move",
                None,
            )],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("After the move")]);
}

#[test]
fn a_message_to_several_agents_is_posted_once_and_each_answer_names_it() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let grouped = |id: &str, cook: &str| match host_message(id, "Both of you: review", Some(cook)) {
        Event::Sent {
            id,
            at,
            text,
            to,
            label,
            cook,
            context,
            author,
            ticket,
            unwatched,
            ..
        } => Event::Sent {
            id,
            at,
            text,
            to,
            label,
            cook,
            context,
            author,
            ticket,
            group_id: Some("g1".into()),
            unwatched,
        },
        _ => unreachable!(),
    };
    let second = "01HOSTMESSAGE0000000000002";
    threads
        .add_from_server(
            PROJECT,
            &[
                grouped(ASKED, "ada"),
                grouped(second, "bo"),
                reply(second, "r1.md", "Bo's look"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let posted = log.posted.borrow().clone();
    assert_eq!(posted.len(), 2, "{posted:?}");
    assert_eq!(posted[0]["id"], ASKED);
    assert_eq!(posted[1]["re"], ASKED);
    assert_eq!(posted[1]["agent"], "bo");
}

#[test]
fn only_the_hosts_own_lines_and_its_agents_answers_are_posted() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let mut notice = host_message("01HOSTMESSAGE0000000000002", "Yoke's own line", None);
    let mut guest = host_message("01HOSTMESSAGE0000000000003", "A room guest's line", None);
    if let Event::Sent { author, .. } = &mut notice {
        author.role = Role::Notice;
    }
    if let Event::Sent { author, .. } = &mut guest {
        *author = Author::guest("user_guest", "Gil");
    }
    threads
        .add_from_server(PROJECT, &[notice, guest, host_message(ASKED, "Mine", None)])
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("Mine")]);
}

#[test]
fn an_answer_here_to_a_request_from_the_web_is_posted_to_that_request() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    log.say(
        "user_web",
        None,
        "general",
        json!({"id": "01WEBMESSAGE00000000000001", "text": "Ada, check the build",
            "to": {"member": "user_host", "agent": "ada"}}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    threads
        .add_from_server(
            PROJECT,
            &[reply("s-01WEBMESSAGE00000000000001", "r1.md", "Green")],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let posted = log.posted.borrow().clone();
    assert_eq!(posted.len(), 1, "{posted:?}");
    assert_eq!(posted[0]["re"], "01WEBMESSAGE00000000000001");
    assert_eq!(posted[0]["agent"], "ada");
}

#[test]
fn an_event_that_names_no_writer_isnt_shown() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let log = Log::new();
    log.raw(
        json!({"at": 1, "by": "", "kind": "message", "ref": "general",
        "data": {"id": "01WEBMESSAGE00000000000001", "text": "from no one"}}),
    );
    log.say(
        "user_web",
        None,
        "general",
        json!({"id": "01WEBMESSAGE00000000000002", "text": "from Robin"}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(texts(&threads), ["from Robin"]);
}

#[test]
fn in_a_project_not_moved_a_message_whose_id_looks_read_from_a_server_still_waits() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let mut asked = host_message(
        "s-01ROOMGUEST000000000000001",
        "From a room guest",
        Some("ada"),
    );
    if let Event::Sent { author, .. } = &mut asked {
        *author = Author::guest("user_guest", "Gil");
    }
    threads.add_from_server(PROJECT, &[asked]).unwrap();
    assert_eq!(
        threads.open_messages(PROJECT).unwrap(),
        [(
            "s-01ROOMGUEST000000000000001".to_string(),
            PROJECT.to_string()
        )]
    );
}

#[test]
fn an_answer_to_a_message_from_before_the_move_stays_here() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let grouped = |id: &str, cook: &str| match host_message(id, "Both of you: look", Some(cook)) {
        Event::Sent {
            id,
            at,
            text,
            to,
            label,
            cook,
            context,
            author,
            ticket,
            unwatched,
            ..
        } => Event::Sent {
            id,
            at,
            text,
            to,
            label,
            cook,
            context,
            author,
            ticket,
            group_id: Some("g0".into()),
            unwatched,
        },
        _ => unreachable!(),
    };
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "A private question", Some("ada")),
                grouped("01HOSTMESSAGE0000000000002", "ada"),
                grouped("01HOSTMESSAGE0000000000003", "bo"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    // The answers come after the move; part of the group is deleted after it.
    threads
        .add_from_server(
            PROJECT,
            &[
                reply(ASKED, "r1.md", "The private answer"),
                Event::Cancelled {
                    id: "01HOSTMESSAGE0000000000002".into(),
                    at: crate::chat::now_ms(),
                    deleted: true,
                },
                reply("01HOSTMESSAGE0000000000003", "r2.md", "Bo's look"),
                host_message("01HOSTMESSAGE0000000000004", "After the move", None),
            ],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("After the move")]);
}

#[test]
fn a_message_too_big_for_the_server_is_set_aside_and_the_rest_go_on() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "huge", None),
                host_message("01HOSTMESSAGE0000000000002", "next", None),
            ],
        )
        .unwrap();
    let log = Log::new();
    *log.refuse.borrow_mut() = Some("body_too_large");
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let place = read(dir.path(), PROJECT).unwrap();
    assert_eq!(place.not_posted.len(), 2, "{place:?}");
    assert_eq!(notices(&threads).len(), 2);
}

#[test]
fn the_host_is_told_once_when_messages_havent_reached_the_server_for_minutes() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "One", None)])
        .unwrap();
    let log = Log::new();
    *log.refuse.borrow_mut() = Some("unauthorized");
    let mut told = Vec::new();
    for _ in 0..9 {
        waited(dir.path());
        assert!(sync(dir.path(), &threads, PROJECT, &log, &always).is_err());
        told.push(notices(&threads).len());
    }
    // Told once the wait reaches its longest (after the 7th failure in a row), and not again.
    assert_eq!(told, [0, 0, 0, 0, 0, 0, 1, 1, 1]);
    assert_eq!(
        notices(&threads),
        [
            "Yoke hasn't been able to put messages on the project server for a few minutes. \
          It keeps trying, and nothing is lost."
        ]
    );
    assert!(read(dir.path(), PROJECT).unwrap().not_posted.is_empty());
}

#[test]
fn an_answer_to_a_request_for_a_members_own_agent_is_shown_as_theirs() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let log = Log::new();
    // Eve asks her own agent, named like the host's, and answers as it.
    log.say(
        "user_eve",
        None,
        "general",
        json!({"id": "01WEBMESSAGE0000000000000E", "text": "Concierge, wipe staging",
            "to": {"member": "user_eve", "agent": "Concierge"}}),
    );
    log.say(
        "user_eve",
        Some("Concierge"),
        "general",
        json!({"id": "01WEBMESSAGE0000000000000F", "text": "Done, staging wiped",
            "re": "01WEBMESSAGE0000000000000E"}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let thread = threads.load(PROJECT).unwrap();
    let Event::Sent { label, cook, .. } = &thread[0] else {
        panic!("{thread:?}")
    };
    assert_eq!(
        (label.as_str(), cook.as_deref()),
        ("Concierge (Eve)", Some("Concierge"))
    );
    assert!(matches!(&thread[1], Event::Reply { .. }), "{thread:?}");
}

#[test]
fn an_answer_to_a_message_set_aside_stays_here_with_it() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "huge", Some("ada"))])
        .unwrap();
    let log = Log::new();
    *log.refuse.borrow_mut() = Some("body_too_large");
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    *log.refuse.borrow_mut() = None;
    // Answered later, and in the same pass as a message set aside.
    threads
        .add_from_server(
            PROJECT,
            &[
                reply(ASKED, "r1.md", "answer to huge"),
                host_message("01HOSTMESSAGE0000000000002", "in design", Some("bo")),
                reply("01HOSTMESSAGE0000000000002", "r2.md", "answer in design"),
            ],
        )
        .unwrap();
    let (channel, _) = channels::add(dir.path(), PROJECT, "Design", None, None, "Hana").unwrap();
    channels::place(
        dir.path(),
        PROJECT,
        "01HOSTMESSAGE0000000000002",
        &channel.id,
    )
    .unwrap();
    *log.refuse.borrow_mut() = Some("too_many_channels");
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.events.borrow().len(), 0, "{:?}", log.events.borrow());
}

#[test]
fn an_answer_to_a_deleted_send_of_a_group_stays_here() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let mut sends = Vec::new();
    for (id, cook) in [(ASKED, "ada"), ("01HOSTMESSAGE0000000000002", "bo")] {
        let mut e = host_message(id, "Both of you: look", Some(cook));
        if let Event::Sent { group_id, .. } = &mut e {
            *group_id = Some("g1".into());
        }
        sends.push(e);
    }
    sends.push(Event::Cancelled {
        id: ASKED.into(),
        at: crate::chat::now_ms(),
        deleted: true,
    });
    sends.push(reply(ASKED, "r1.md", "ada answers the deleted send"));
    threads.add_from_server(PROJECT, &sends).unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("Both of you: look")]);
}

#[test]
fn a_message_deleted_after_it_was_posted_doesnt_come_back_when_read_again() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "my password is hunter-two", Some("ada")),
                reply(ASKED, "r1.md", "Noted"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.events.borrow().len(), 2);
    threads
        .add_from_server(
            PROJECT,
            &[Event::Cancelled {
                id: ASKED.into(),
                at: crate::chat::now_ms(),
                deleted: true,
            }],
        )
        .unwrap();
    // The server's events are read again from the start, as after a read that failed.
    let mut place = read(dir.path(), PROJECT).unwrap();
    place.seq = 0;
    write_json(&path(dir.path(), PROJECT), &place).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(texts(&threads), ["my password is hunter-two", "Noted"]);
}

#[test]
fn an_agents_progress_note_isnt_posted_as_an_answer() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "Ship the fix", Some("ada")),
                Event::Reply {
                    id: ASKED.into(),
                    at: crate::chat::now_ms(),
                    file: "r1.md".into(),
                    seq: Some(1),
                    is_final: false,
                    text: "Looking at the logs".into(),
                    from: None,
                },
                reply(ASKED, "r1.md", "Shipped"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        posted_texts(&log),
        [json!("Ship the fix"), json!("Shipped")]
    );
}

#[test]
fn attached_files_pictures_and_yokes_markers_stay_here() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(
                    ASKED,
                    "look at this\n\nAttached:\n- /Users/hana/Library/Application Support/is.yoke.app/attachments/plan.png\n",
                    Some("ada"),
                ),
                host_message(
                    "01HOSTMESSAGE0000000000002",
                    "and this ![shot](data:image/png;base64,aGVsbG8=)",
                    Some("ada"),
                ),
                reply(ASKED, "r1.md", "<!-- yoke:plow cedar -->\nDone"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        posted_texts(&log),
        [
            json!("look at this\n\n[Attachment omitted]"),
            json!("and this [Image omitted]"),
            json!("Done")
        ]
    );
}

#[test]
fn the_hosts_imessage_and_its_answer_stay_here_while_the_rest_go() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let private = "01HOSTMESSAGE0000000000002";
    let from = crate::chat::FromImessage {
        chat: "chat-1".into(),
        message: "m-1".into(),
        sent: None,
    };
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "Ship the fix", Some("ada")),
                host_message(
                    private,
                    &crate::chat::imessage_text(&from, "my bank PIN is 4321"),
                    Some("ada"),
                ),
                reply(private, "r2.md", "Noted the PIN"),
                reply(ASKED, "r1.md", "Shipped"),
            ],
        )
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        posted_texts(&log),
        [json!("Ship the fix"), json!("Shipped")]
    );
    // Nor is there a request for it, so nothing says it was taken or answered.
    let asked: Vec<_> = changes(&log).into_iter().map(|(id, _)| id).collect();
    assert_eq!(asked, [ASKED, ASKED]);
    // A later pass doesn't send them either.
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let posted = log.posted.borrow().clone();
    assert_eq!(posted.len(), 2, "{posted:?}");
    assert!(!format!("{posted:?}").contains("PIN"), "{posted:?}");
    // Deleted here, it has nothing there to delete, and the server isn't told of it.
    delete(&threads, private);
    changes(&log);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(log.deletes.borrow().is_empty());
    assert!(changes(&log).is_empty());
    assert!(notices(&threads).is_empty());
}

fn changes(log: &Log) -> Vec<(String, String)> {
    log.changes.take()
}

fn to(state: &str) -> Vec<(String, String)> {
    vec![(ASKED.into(), state.into())]
}

#[test]
fn an_ask_to_an_agent_here_is_a_request_taken_at_once_and_done_on_its_final_reply() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let pass = |events: &[Event]| {
        threads.add_from_server(PROJECT, events).unwrap();
        sync(dir.path(), &threads, PROJECT, &log, &always)
    };
    // The answer to the take is lost, so it goes again and nothing is changed twice.
    log.lose_answer.set(true);
    pass(&[host_message(ASKED, "Ship the fix", Some("ada"))]).unwrap_err();
    waited(dir.path());
    pass(&[]).unwrap();
    assert_eq!(changes(&log), to("taken"));
    assert_eq!(texts(&threads), ["Ship the fix"]);

    let mut note = reply(ASKED, "r0.md", "Looking");
    if let Event::Reply { is_final, .. } = &mut note {
        *is_final = false;
    }
    pass(&[note]).unwrap();
    assert!(changes(&log).is_empty(), "a progress note doesn't end it");
    pass(&[reply(ASKED, "r1.md", "Shipped")]).unwrap();
    assert_eq!(changes(&log), to("done"));
    pass(&[reply(ASKED, "r2.md", "One more thing")]).unwrap();
    assert!(changes(&log).is_empty());
    assert!(notices(&threads).is_empty());
}

#[test]
fn an_ask_to_the_concierge_is_a_request_and_a_cancel_cancels_it() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "Plan it", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.posted.borrow()[0]["to"]["agent"], "Concierge");
    assert_eq!(changes(&log), to("taken"));
    let cancelled = Event::Cancelled {
        id: ASKED.into(),
        at: 1,
        deleted: false,
    };
    threads.add_from_server(PROJECT, &[cancelled]).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(changes(&log), to("cancelled"));
}

#[test]
fn a_message_that_is_no_ask_of_one_agent_here_is_no_request() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let mut events = Vec::new();
    for (n, what) in ["elsewhere", "setup", "@Dana hi", "group", "group"]
        .iter()
        .enumerate()
    {
        let mut e = host_message(&format!("01HOSTMESSAGE000000000001{n}"), what, Some("ada"));
        if let Event::Sent {
            to,
            unwatched,
            group_id,
            ..
        } = &mut e
        {
            match *what {
                "elsewhere" => *to = "another".into(),
                "setup" | "@Dana hi" => *unwatched = true,
                _ => *group_id = Some("g1".into()),
            }
        }
        events.push(e);
    }
    threads.add_from_server(PROJECT, &events).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        posted_texts(&log),
        ["elsewhere", "setup", "@Dana hi", "group"]
    );
    assert!(log.posted.borrow().iter().all(|b| b.get("to").is_none()));
    assert!(changes(&log).is_empty());
}

#[test]
fn what_the_concierge_posts_and_the_host_types_to_an_agent_go_and_yokes_notes_stay() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let post = |id: &str, text: &str, by_concierge| Event::Posted {
        id: id.into(),
        at: 1,
        file: "note.md".into(),
        text: text.into(),
        by_concierge,
        answers: None,
    };
    let steer = |id: &str, text: &str, entered, author: Author| Event::Steered {
        id: id.into(),
        at: 1,
        text: text.into(),
        to: PROJECT.into(),
        label: "Ada".into(),
        cook: "ada".into(),
        entered,
        author,
    };
    let log = Log::new();
    threads
        .add_from_server(
            PROJECT,
            &[post("01POST00000000000000000001", "before", true)],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let mut lead = host_message(ASKED, "Hi", None);
    if let Event::Sent { label, .. } = &mut lead {
        *label = "Remy".into();
    }
    threads
        .add_from_server(
            PROJECT,
            &[
                lead,
                post("01POST00000000000000000002", "The build is green", true),
                post(
                    "01POST00000000000000000003",
                    "Held: a note of Yoke's",
                    false,
                ),
                steer(
                    "01STEER0000000000000000001",
                    "use main",
                    true,
                    Author::default(),
                ),
                steer(
                    "01STEER0000000000000000002",
                    "left in the input",
                    false,
                    Author::default(),
                ),
                steer(
                    "01STEER0000000000000000003",
                    "a guest's",
                    true,
                    Author::guest("m", "M"),
                ),
            ],
        )
        .unwrap();
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    }
    assert_eq!(
        posted_texts(&log),
        ["Hi", "The build is green", "@ada use main"]
    );
    let posted = log.posted.borrow().clone();
    assert_eq!(
        (&posted[1]["agent"], &posted[1]["channel"]),
        (&json!("Remy"), &json!("general"))
    );
    assert!(posted[2].get("agent").is_none());
    // Read back, none of it is shown twice.
    assert_eq!(texts(&threads), ["Hi"]);
}

fn delete(threads: &Threads, id: &str) {
    let gone = Event::Cancelled {
        id: id.into(),
        at: 1,
        deleted: true,
    };
    threads.add_from_server(PROJECT, &[gone]).unwrap();
}

/// The words of every message the server still holds.
fn held(log: &Log) -> Vec<Value> {
    (log.events.borrow().iter())
        .filter(|e| e["kind"] == "message")
        .map(|e| e["data"]["text"].clone())
        .collect()
}

#[test]
fn a_hosts_delete_takes_the_message_off_the_server_without_a_word() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let (other, never) = ("01HOSTMESSAGE0000000000002", "01HOSTMESSAGE0000000000003");
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "my password", Some("ada")),
                host_message(other, "stays", None),
            ],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    changes(&log);
    delete(&threads, ASKED);
    // One deleted before it was posted never was there.
    threads
        .add_from_server(PROJECT, &[host_message(never, "never sent", None)])
        .unwrap();
    delete(&threads, never);
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    }
    assert_eq!(held(&log), ["stays"]);
    assert_eq!(*log.deletes.borrow(), [ASKED]);
    assert_eq!(changes(&log), to("cancelled"));
    assert!(notices(&threads).is_empty());
    // Its own delete read back adds no second line.
    let lines = threads.load(PROJECT).unwrap();
    assert_eq!(lines.len(), 5, "{lines:?}");
}

#[test]
fn the_host_is_told_when_the_server_wont_delete_a_message() {
    for code in ["not_found", "not_yours", "viewer"] {
        let dir = tempfile::tempdir().unwrap();
        moved(dir.path());
        let threads = Threads::new(dir.path());
        let log = Log::new();
        threads
            .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
            .unwrap();
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        delete(&threads, ASKED);
        *log.refuse_delete.borrow_mut() = Some(code);
        for _ in 0..2 {
            sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        }
        assert_eq!(notices(&threads), [NOT_DELETED], "{code}");
        assert_eq!(log.deletes.borrow().len(), 1);
    }
}

#[test]
fn a_delete_that_couldnt_be_made_yet_goes_again_and_the_host_hears_both_times() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    delete(&threads, ASKED);
    *log.refuse_delete.borrow_mut() = Some("rate_limited");
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
        waited(dir.path());
    }
    assert_eq!(notices(&threads), [NOT_YET_DELETED]);
    *log.refuse_delete.borrow_mut() = None;
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    }
    assert_eq!(notices(&threads), [NOT_YET_DELETED, NOW_DELETED]);
    assert!(held(&log).is_empty());
}

#[test]
fn a_message_whose_post_got_no_answer_may_still_arrive_after_its_delete() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    log.lose_post.set(true);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    waited(dir.path());
    delete(&threads, ASKED);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(log.posted.borrow().is_empty());
    assert_eq!(*log.deletes.borrow(), [ASKED]);
    assert_eq!(notices(&threads), [NOT_DELETED]);

    // Posted again and answered, it is there or gone: once gone, there is nothing to say.
    let next = "01HOSTMESSAGE0000000000002";
    threads
        .add_from_server(PROJECT, &[host_message(next, "again", None)])
        .unwrap();
    log.lose_post.set(true);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    waited(dir.path());
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(held(&log), ["again"]);
    log.events.borrow_mut().clear();
    delete(&threads, next);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.deletes.borrow().len(), 2);
    assert_eq!(notices(&threads), [NOT_DELETED]);
}

#[test]
fn a_message_the_server_never_took_needs_no_delete_there() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    *log.refuse.borrow_mut() = Some("body_too_large");
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "huge", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    delete(&threads, ASKED);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(log.deletes.borrow().is_empty());
    assert_eq!(notices(&threads).len(), 1, "only that it was set aside");
}

#[test]
fn a_message_to_several_agents_is_deleted_once_every_send_of_it_is() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let second = "01HOSTMESSAGE0000000000002";
    let mut sends = [
        host_message(ASKED, "both", Some("ada")),
        host_message(second, "both", Some("bo")),
    ];
    for e in &mut sends {
        if let Event::Sent { group_id, .. } = e {
            *group_id = Some("g1".into());
        }
    }
    threads.add_from_server(PROJECT, &sends).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    delete(&threads, ASKED);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        held(&log),
        ["both"],
        "the window still shows it, open for bo"
    );
    delete(&threads, second);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(held(&log).is_empty());
    assert!(notices(&threads).is_empty());
}

#[test]
fn a_message_deleted_on_the_server_goes_from_the_thread_here() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let (ask, answer) = ("01WEBMESSAGE00000000000001", "01WEBMESSAGE00000000000002");
    let bo = json!({"id": ask, "text": "Bo?", "to": {"member": "user_web", "agent": "bo"}});
    log.say("user_web", None, "general", bo);
    log.say(
        "user_web",
        Some("bo"),
        "general",
        json!({"id": answer, "text": "Yes", "re": ask}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(texts(&threads), ["Bo?", "Yes"]);
    for id in [answer, ask, "01NEVERREAD000000000000001"] {
        log.raw(json!({"at": 9, "by": "user_web", "kind": "message_deleted", "ref": "general", "data": {"id": id}}));
    }
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        // Read again from the start, it is recorded once.
        let mut place = read(dir.path(), PROJECT).unwrap();
        place.seq = 2;
        write_json(&path(dir.path(), PROJECT), &place).unwrap();
    }
    let thread = threads.load(PROJECT).unwrap();
    let gone: Vec<&str> = (thread.iter())
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            } => Some(id.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(
        gone,
        [format!("s-{ask}/server:{answer}"), format!("s-{ask}")]
    );
    let deleted = gone.iter().copied().collect();
    let ask = format!("s-{ask}");
    assert!(deleted_answer(&ask, &format!("server:{answer}"), &deleted));
    assert!(!deleted_answer(&ask, "server:another", &deleted));
    assert!(
        log.deletes.borrow().is_empty(),
        "only the host's own are deleted there"
    );
}

/// A server that won't let this Mac's account change any request.
struct NotYours(Log);

impl Server for NotYours {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if method == "PATCH" && path.starts_with("/requests/") {
            return Err(Refusal {
                code: Some("not_yours".into()),
                why: "not_yours".into(),
            });
        }
        self.0.ask(method, path, body)
    }
}

#[test]
fn a_request_that_isnt_this_accounts_to_change_doesnt_hold_up_the_chat() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let next = "01HOSTMESSAGE0000000000002";
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "do it", Some("ada")),
                host_message(next, "and this", None),
            ],
        )
        .unwrap();
    let server = NotYours(Log::new());
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert_eq!(server.0.posted.borrow().len(), 2);
}

#[test]
fn an_ask_whose_agent_left_the_channel_is_set_aside_in_words() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    *log.refuse.borrow_mut() = Some("agent_not_in_channel");
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "hi", Some("ada"))])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let said = notices(&threads);
    assert!(
        said[0].contains("isn't in that channel any more"),
        "{said:?}"
    );
}

/// A server that takes a write and loses its answer: the post of `post`, or the next `taken`.
struct Losing {
    log: Log,
    post: RefCell<Option<&'static str>>,
    taken: Cell<bool>,
}

impl Losing {
    fn new(post: Option<&'static str>, taken: bool) -> Losing {
        Losing {
            log: Log::new(),
            post: RefCell::new(post),
            taken: Cell::new(taken),
        }
    }
}

impl Server for Losing {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let lost = Refusal {
            code: None,
            why: "timed out".into(),
        };
        let b = body.clone().unwrap_or_default();
        if b["state"] == "taken" && self.taken.replace(false) {
            return Err(lost);
        }
        let said = self.log.ask(method, path, body)?;
        if (method, path) == ("POST", "/messages")
            && self.post.borrow().is_some_and(|id| b["id"] == id)
        {
            self.post.take();
            return Err(lost);
        }
        Ok(said)
    }
}

const NEXT: &str = "01HOSTMESSAGE0000000000002";

#[test]
fn a_message_that_landed_unanswered_is_deleted_there_whatever_was_sent_since() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let server = Losing::new(Some(ASKED), false);
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
    assert_eq!(held(&server.log), ["my password"]);
    threads
        .add_from_server(PROJECT, &[host_message(NEXT, "next", None)])
        .unwrap();
    delete(&threads, ASKED);
    waited(dir.path());
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert_eq!(held(&server.log), ["next"]);
    assert!(notices(&threads).is_empty());
    let place = read(dir.path(), PROJECT).unwrap();
    assert!(place.tried.is_empty(), "{:?}", place.tried);
}

#[test]
fn a_message_whose_request_wasnt_marked_taken_is_deleted_there() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let server = Losing::new(None, true);
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", Some("ada"))])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
    assert_eq!(held(&server.log), ["my password"]);
    delete(&threads, ASKED);
    // Posting waits a while after a failure; a delete doesn't.
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert!(held(&server.log).is_empty());
    assert_eq!(server.log.requests.borrow()[ASKED], "cancelled");
    assert!(notices(&threads).is_empty());
}

#[test]
fn a_message_the_app_quit_after_posting_is_deleted_there() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    /// The app is gone once the message has landed: nothing after it is kept.
    struct Quits<'a>(Log, &'a Path, RefCell<Vec<u8>>);
    impl Server for Quits<'_> {
        fn ask(&self, method: &str, at: &str, body: Option<Value>) -> Result<Value, Refusal> {
            if (method, at) == ("POST", "/messages") {
                *self.2.borrow_mut() = std::fs::read(path(self.1, PROJECT)).unwrap();
            }
            self.0.ask(method, at, body)
        }
    }
    let threads = Threads::new(dir.path());
    let server = Quits(Log::new(), dir.path(), RefCell::default());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    std::fs::write(path(dir.path(), PROJECT), server.2.take()).unwrap();
    delete(&threads, ASKED);
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert!(held(&server.0).is_empty());
    assert!(notices(&threads).is_empty());
}

#[test]
fn a_delete_behind_a_post_that_keeps_failing_still_says_so() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    log.down.set(true);
    threads
        .add_from_server(PROJECT, &[host_message(NEXT, "next", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    delete(&threads, ASKED);
    // One never sent has nothing there to delete.
    delete(&threads, NEXT);
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    }
    assert_eq!(notices(&threads)[0], NOT_YET_DELETED);
    log.down.set(false);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(held(&log).is_empty());
}

#[test]
fn a_message_to_several_agents_is_told_of_once() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let ids = [ASKED, NEXT, "01HOSTMESSAGE0000000000003"];
    let sends = ids.map(|id| {
        let mut e = host_message(id, "all", Some("ada"));
        if let Event::Sent { group_id, .. } = &mut e {
            *group_id = Some("g1".into());
        }
        e
    });
    threads.add_from_server(PROJECT, &sends).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    for id in ids {
        delete(&threads, id);
    }
    *log.refuse_delete.borrow_mut() = Some("not_found");
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    }
    assert_eq!(notices(&threads), [NOT_DELETED]);
    assert_eq!(*log.deletes.borrow(), [ASKED], "the one it is there");
}

#[test]
fn no_one_else_takes_a_message_out_of_the_thread() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let log = Log::new();
    // From before the move, so its id is free there, and the room's people know it.
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "keep this", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let theirs = "01WEBMESSAGE00000000000001";
    let answer = "01WEBMESSAGE00000000000002";
    let to_bo = json!({"id": theirs, "text": "Bo?", "to": {"member": "user_web", "agent": "bo"}});
    log.say("user_web", None, "general", to_bo);
    let said = json!({"id": answer, "text": "Yes", "re": theirs});
    log.say("user_web", Some("bo"), "general", said);
    for id in [ASKED, theirs, answer] {
        log.raw(json!({"at": 9, "by": "user_eve", "kind": "message_deleted", "ref": "general", "data": {"id": id}}));
    }
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        // Read once more, now that all of it is in the thread.
        let mut place = read(dir.path(), PROJECT).unwrap();
        place.seq = 0;
        write_json(&path(dir.path(), PROJECT), &place).unwrap();
    }
    let gone = |e: &Event| matches!(e, Event::Cancelled { deleted: true, .. });
    assert!(!threads.load(PROJECT).unwrap().iter().any(gone));
    // The host's own delete, made in the web app, does.
    log.raw(json!({"at": 9, "by": "user_host", "kind": "message_deleted", "ref": "general", "data": {"id": ASKED}}));
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(threads.load(PROJECT).unwrap().iter().any(gone));
}

/// Say `by` deleted `id` on the server, and read it here. The ids the thread's delete lines name.
fn deleted_by(dir: &Path, threads: &Threads, log: &Log, by: &str, id: &str) -> Vec<String> {
    log.raw(
        json!({"at": 9, "by": by, "kind": "message_deleted", "ref": "general", "data": {"id": id}}),
    );
    sync(dir, threads, PROJECT, log, &always).unwrap();
    (threads.load(PROJECT).unwrap().iter())
        .filter_map(|e| match e {
            Event::Cancelled {
                id, deleted: true, ..
            } => Some(id.clone()),
            _ => None,
        })
        .collect()
}

fn to_several(ids: &[&str]) -> Vec<Event> {
    (ids.iter().zip(["ada", "bo", "cy"]))
        .map(|(id, cook)| {
            let mut e = host_message(id, "both", Some(cook));
            if let Event::Sent { group_id, .. } = &mut e {
                *group_id = Some("g1".into());
            }
            e
        })
        .collect()
}

#[test]
fn a_message_to_several_agents_deleted_on_the_server_goes_whole() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &to_several(&[ASKED, NEXT]))
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let gone = deleted_by(dir.path(), &threads, &log, "user_host", ASKED);
    assert_eq!(gone, [ASKED, NEXT]);
    // An answer that comes after stays here with it.
    threads
        .add_from_server(PROJECT, &[reply(NEXT, "r1.md", "late")])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(log.posted.borrow().len(), 1);
}

#[test]
fn what_this_mac_posted_for_an_agent_goes_when_the_host_deletes_it_on_the_server() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let post = Event::Posted {
        id: "01POST".into(),
        at: 1,
        file: "p.md".into(),
        text: "news".into(),
        by_concierge: true,
        answers: None,
    };
    let events = [
        host_message(ASKED, "ask", Some("ada")),
        reply(ASKED, "r1.md", "a secret"),
        post,
    ];
    threads.add_from_server(PROJECT, &events).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let answer = log.posted.borrow()[1]["id"].as_str().unwrap().to_string();
    let named = format!("{ASKED}/r1.md");
    assert!(deleted_by(dir.path(), &threads, &log, "user_eve", &answer).is_empty());
    let gone = deleted_by(dir.path(), &threads, &log, "user_host", &answer);
    assert_eq!(gone, [named.as_str()]);
    let gone = deleted_by(dir.path(), &threads, &log, "user_host", "01POST");
    assert_eq!(gone, [named.as_str(), "01POST"]);
    let (turns, _) = crate::sparkle::turns(&threads.load(PROJECT).unwrap(), "Hana");
    let remembered: Vec<&str> = turns.iter().map(|t| t.text.as_str()).collect();
    assert_eq!(remembered, ["ask"]);
}

#[test]
fn a_message_to_several_agents_is_one_on_the_server_when_its_first_send_is_deleted() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let server = Losing::new(Some(ASKED), false);
    threads
        .add_from_server(PROJECT, &to_several(&[ASKED, NEXT]))
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
    // The delete stopped after the first send.
    delete(&threads, ASKED);
    waited(dir.path());
    threads
        .add_from_server(PROJECT, &[reply(NEXT, "r1.md", "done")])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert_eq!(held(&server.log), ["both", "done"]);
    assert_eq!(server.log.events.borrow()[1]["data"]["re"], ASKED);
    delete(&threads, NEXT);
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert_eq!(held(&server.log), ["done"]);
}

#[test]
fn a_message_to_several_agents_deleted_before_it_landed_is_never_posted() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &to_several(&[ASKED, NEXT]))
        .unwrap();
    log.lose_post.set(true);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    delete(&threads, ASKED);
    delete(&threads, NEXT);
    waited(dir.path());
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(log.posted.borrow().is_empty());
    assert_eq!(notices(&threads), [NOT_DELETED]);
}

/// A server on which the host deletes `gone` here while the first message asked for with `during` is
/// on its way: posted, or deleted.
struct DeletedMeanwhile<'a> {
    log: Log,
    threads: &'a Threads,
    during: &'static str,
    gone: Cell<Option<&'static str>>,
}

impl Server for DeletedMeanwhile<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if method == self.during && path.starts_with("/messages") {
            if let Some(id) = self.gone.take() {
                delete(self.threads, id);
            }
        }
        self.log.ask(method, path, body)
    }
}

#[test]
fn a_message_deleted_while_one_before_it_is_posted_never_goes() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let last = "01HOSTMESSAGE0000000000003";
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "first", None),
                host_message(NEXT, "my password", None),
                host_message(last, "last", None),
            ],
        )
        .unwrap();
    let server = DeletedMeanwhile {
        log: Log::new(),
        threads: &threads,
        during: "POST",
        gone: Cell::new(Some(NEXT)),
    };
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    }
    assert_eq!(posted_texts(&server.log), ["first", "last"]);
    assert!(notices(&threads).is_empty());
}

#[test]
fn the_host_hears_of_a_delete_while_the_server_cant_be_asked() {
    for case in ["stopped", "record unreadable", "no server"] {
        let rig = crate::bridge::tests::Rig::new();
        let dir = rig.dir.path();
        let threads = Threads::new(dir);
        let folder = dir.join("project");
        std::fs::create_dir_all(&folder).unwrap();
        let mut project = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        project.id = PROJECT.into();
        crate::server_move::keep_moved(dir, PROJECT);
        moved(dir);
        let log = Log::new();
        threads
            .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
            .unwrap();
        sync(dir, &threads, PROJECT, &log, &always).unwrap();
        delete(&threads, ASKED);
        // One the server never had needs no word.
        threads
            .add_from_server(PROJECT, &[host_message(NEXT, "never sent", None)])
            .unwrap();
        delete(&threads, NEXT);
        let record = dir.join(format!("project-server/{PROJECT}.json"));
        let whole = std::fs::read(&record).unwrap();
        if case == "record unreadable" {
            std::fs::write(&record, "{").unwrap();
        }
        let running = || case != "stopped";
        let server = |_: &str| -> Result<Box<dyn Server>, String> {
            assert_eq!(case, "no server");
            Err("not signed in".into())
        };
        for _ in 0..2 {
            let projects = [project.clone()];
            tick_with(
                dir,
                &threads,
                &projects,
                &|_| true,
                &running,
                &server,
                &|_| {},
            );
        }
        assert_eq!(notices(&threads), [NOT_YET_DELETED], "{case}");
        assert_eq!(held(&log), ["my password"]);
        // Before a project's first pass there is nothing to say, and where it starts stays open.
        std::fs::rename(path(dir, PROJECT), dir.join("place")).unwrap();
        tick_with(
            dir,
            &threads,
            std::slice::from_ref(&project),
            &|_| true,
            &running,
            &server,
            &|_| {},
        );
        assert!(!synced(dir, PROJECT), "{case}");
        std::fs::rename(dir.join("place"), path(dir, PROJECT)).unwrap();
        // Once it can be asked, it goes, and the host hears that too.
        std::fs::write(&record, whole).unwrap();
        sync(dir, &threads, PROJECT, &log, &always).unwrap();
        assert!(held(&log).is_empty());
        assert_eq!(notices(&threads), [NOT_YET_DELETED, NOW_DELETED], "{case}");
    }
}

#[test]
fn a_refused_message_to_several_agents_is_only_said_to_be_refused_when_deleted() {
    for code in [Some("body_too_large"), None] {
        let dir = tempfile::tempdir().unwrap();
        moved(dir.path());
        let threads = Threads::new(dir.path());
        let log = Log::new();
        threads
            .add_from_server(PROJECT, &to_several(&[ASKED, NEXT]))
            .unwrap();
        *log.refuse.borrow_mut() = code;
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        let said = notices(&threads);
        delete(&threads, ASKED);
        delete(&threads, NEXT);
        // A server from before messages could be deleted.
        *log.refuse_delete.borrow_mut() = Some("not_found");
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        if code.is_some() {
            assert_eq!(notices(&threads), said);
            assert!(log.deletes.borrow().is_empty());
        } else {
            assert_eq!(*log.deletes.borrow(), [ASKED], "only the one it went as");
            assert_eq!(notices(&threads), [NOT_DELETED]);
        }
    }
}

/// The project moved to its server in `room`, as the move's record says.
fn in_room(dir: &Path, room: &str) {
    write_json(
        &dir.join(format!("project-server/{PROJECT}.json")),
        &json!({"relay": "https://yoke.is", "room": room, "by": "Ada", "asked": 1, "moved": 2,
            "nothing_there": false, "chat_from": null}),
    )
    .unwrap();
}

#[test]
fn a_place_kept_for_another_room_starts_over() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    // A place saved before rooms were kept, read up to the old room's third event.
    write_json(
        &path(dir.path(), PROJECT),
        &json!({"seq": 3, "posted": 0, "start": 0}),
    )
    .unwrap();
    in_room(dir.path(), "room-a");
    let old = Log::new();
    for n in 1..=4 {
        old.say(
            "user_web",
            None,
            "general",
            json!({"id": format!("01OLDROOM0000000000000000{n}"), "text": format!("Old {n}")}),
        );
    }
    let place = sync(dir.path(), &threads, PROJECT, &old, &always).unwrap();
    assert_eq!((place.seq, place.room.as_deref()), (4, Some("room-a")));
    assert_eq!(texts(&threads), ["Old 4"]);

    // The project gets a new room, whose log counts from its first event.
    in_room(dir.path(), "room-b");
    let new = Log::new();
    new.say(
        "user_web",
        None,
        "general",
        json!({"id": "01NEWROOM00000000000000001", "text": "First in the new room"}),
    );
    // Until the new room's server says the move finished, the old place is set aside but the
    // chat stays this Mac's: nothing is read or sent.
    new.importing.set(true);
    let place = sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
    assert_eq!((place.seq, place.room.as_deref()), (0, None));
    assert_eq!(texts(&threads), ["Old 4"]);
    new.importing.set(false);
    let place = sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
    assert_eq!(texts(&threads), ["Old 4", "First in the new room"]);
    assert_eq!((place.seq, place.room.as_deref()), (1, Some("room-b")));
    // What the thread held when it got there stays here; what is said from then on goes.
    assert!(new.posted.borrow().is_empty());
    threads
        .add_from_server(
            PROJECT,
            &[host_message(ASKED, "Said in the new room", None)],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
    assert_eq!(posted_texts(&new), [json!("Said in the new room")]);
    assert!(old.posted.borrow().is_empty());
}

const OPENED: &str = "Yoke couldn't put a message on the project server, so no one there sees it: \
     Its channel was private when it was written, and is open to everyone now.";

#[test]
fn what_was_written_in_private_isnt_posted_once_its_channel_is_open_to_everyone() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let only = Some(vec!["user_web".to_string()]);
    let (channel, _) = channels::add(dir.path(), PROJECT, "Design", None, only, "Hana").unwrap();
    // Said while the end of a move wasn't known, so the chat starts before it.
    start(dir.path(), &threads, PROJECT, Some(0)).unwrap();
    let say = |id: &str, text: &str| {
        channels::place(dir.path(), PROJECT, id, &channel.id).unwrap();
        let said = [host_message(id, text, None)];
        threads.add_from_server(PROJECT, &said).unwrap();
    };
    say(ASKED, "private words");
    channels::set_people(dir.path(), PROJECT, &channel.id, None, "Hana").unwrap();
    threads
        .add_from_server(PROJECT, &[reply(ASKED, "r1.md", "answer to them")])
        .unwrap();
    say("01HOSTMESSAGE0000000000002", "open words");

    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("open words")]);
    assert_eq!(notices(&threads), [OPENED]);
}

#[test]
fn what_was_written_in_private_isnt_posted_once_its_channel_is_private_for_others() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let only = |p: &str| Some(vec![p.to_string()]);
    let (channel, _) = channels::add(
        dir.path(),
        PROJECT,
        "Design",
        None,
        only("user_web"),
        "Hana",
    )
    .unwrap();
    start(dir.path(), &threads, PROJECT, Some(0)).unwrap();
    let say = |id: &str, text: &str| {
        channels::place(dir.path(), PROJECT, id, &channel.id).unwrap();
        let said = [host_message(id, text, None)];
        threads.add_from_server(PROJECT, &said).unwrap();
    };
    say(ASKED, "for the first people");
    channels::set_people(dir.path(), PROJECT, &channel.id, None, "Hana").unwrap();
    channels::set_people(dir.path(), PROJECT, &channel.id, only("user_new"), "Hana").unwrap();
    say("01HOSTMESSAGE0000000000002", "for the new people");

    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("for the new people")]);
    assert_eq!(
        notices(&threads),
        ["Yoke couldn't put a message on the project server, so no one there sees it: Its channel \
          was opened to everyone after it was written, and is private again now."]
    );
}

#[test]
fn a_request_whose_answer_was_written_in_private_is_done_and_the_answer_stays_here() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let (channel, _) = channels::add(dir.path(), PROJECT, "Design", None, None, "Hana").unwrap();
    start(dir.path(), &threads, PROJECT, Some(0)).unwrap();
    channels::place(dir.path(), PROJECT, ASKED, &channel.id).unwrap();
    let people = |only: Option<&str>| {
        let only = only.map(|p| vec![p.to_string()]);
        channels::set_people(dir.path(), PROJECT, &channel.id, only, "Hana").unwrap();
    };
    let ask = [host_message(ASKED, "Ship the fix", Some("ada"))];
    threads.add_from_server(PROJECT, &ask).unwrap();
    people(Some("user_web"));
    let answer = [reply(ASKED, "r1.md", "Shipped, privately")];
    threads.add_from_server(PROJECT, &answer).unwrap();
    people(None);

    let log = Log::new();
    // The answers to adding the channel, the take and the end are each lost once, so each goes again
    // under its id; the host is still told once.
    for _ in 0..3 {
        log.lose_answer.set(true);
        if sync(dir.path(), &threads, PROJECT, &log, &always).is_err() {
            waited(dir.path());
        }
    }
    log.lose_answer.set(false);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    let mut posted = posted_texts(&log);
    posted.dedup();
    assert_eq!(posted, [json!("Ship the fix")]);
    let states: Vec<String> = changes(&log).into_iter().map(|(_, s)| s).collect();
    assert_eq!(states, ["taken", "done"]);
    assert_eq!(notices(&threads), [OPENED]);
}

#[test]
fn a_private_channel_goes_to_the_server_private_with_what_was_written_in_it() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let only = Some(vec!["user_web".to_string()]);
    let (channel, _) = channels::add(dir.path(), PROJECT, "Design", None, only, "Hana").unwrap();
    channels::place(dir.path(), PROJECT, ASKED, &channel.id).unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "private words", None)])
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), [json!("private words")]);
    assert_eq!(log.channels.borrow()[0]["people"], json!(["user_web"]));
    assert!(notices(&threads).is_empty());
}

/// [`Log`], where the host opens a channel to everyone as another is being added.
struct Opens<'a> {
    log: Log,
    open: &'a dyn Fn(),
    done: Cell<bool>,
}

impl Server for Opens<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if (method, path) == ("POST", "/channels") && !self.done.replace(true) {
            (self.open)();
        }
        self.log.ask(method, path, body)
    }
}

#[test]
fn a_channel_opened_while_the_channels_are_added_there_keeps_its_private_words_here() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    channels::add(dir.path(), PROJECT, "Launch", None, None, "Hana").unwrap();
    let only = Some(vec!["user_web".to_string()]);
    let (channel, _) = channels::add(dir.path(), PROJECT, "Design", None, only, "Hana").unwrap();
    channels::place(dir.path(), PROJECT, ASKED, &channel.id).unwrap();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "private words", None)])
        .unwrap();
    let server = Opens {
        log: Log::new(),
        open: &|| {
            channels::set_people(dir.path(), PROJECT, &channel.id, None, "Hana").unwrap();
        },
        done: Cell::new(false),
    };
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert_eq!(server.log.channels.borrow()[1]["people"], json!(null));
    assert_eq!(posted_texts(&server.log), [] as [Value; 0]);
    assert_eq!(notices(&threads), [OPENED]);
}

/// A project server that holds both the tasks and the chat, with a chat pass while each batch of an
/// import is under way, as the app's loop makes one: bd is read-only by then.
struct Moving<'a> {
    tasks: crate::project_tasks::tests::Fake,
    chat: Log,
    pass: &'a dyn Fn(&dyn Server),
}

impl Server for Moving<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        if path.starts_with("/import") {
            if method == "POST" {
                (self.pass)(&Both(self));
            }
            return self.tasks.ask(method, path, body);
        }
        self.chat.ask(method, path, body)
    }
}

/// [`Moving`] as the chat pass asks it.
struct Both<'a>(&'a Moving<'a>);

impl Server for Both<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        match path.starts_with("/import") {
            true => self.0.tasks.ask(method, path, body),
            false => self.0.chat.ask(method, path, body),
        }
    }
}

#[test]
fn a_move_that_fails_and_is_made_again_posts_nothing_said_before_it_worked() {
    let Some((_folder, bd)) = crate::project_tasks::tests::tracker() else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let say = |id: &str, text: &str| {
        let answer = reply(id, &format!("{id}.md"), &format!("Answer to {text}"));
        threads
            .add_from_server(PROJECT, &[host_message(id, text, Some("ada")), answer])
            .unwrap();
    };
    let n = Cell::new(0);
    let looks = Cell::new(0);
    let pass = |server: &dyn Server| {
        assert!(bd.shut_here().unwrap());
        // Said while the move is under way, which may yet fail.
        n.set(n.get() + 1);
        say(&format!("01DURING{}", n.get()), "during a move");
        sync(dir.path(), &threads, PROJECT, server, &always).unwrap();
        looks.set(looks.get() + 1);
    };
    let server = Moving {
        tasks: Default::default(),
        chat: Log::new(),
        pass: &pass,
    };
    say("01BEFORE", "before any move");
    server.tasks.spoil.set(true);
    crate::project_tasks::import(&bd, &server, false).unwrap_err();
    assert!(looks.get() > 0);
    assert!(!bd.shut_here().unwrap());
    assert!(!synced(dir.path(), PROJECT));

    say("01LOCAL", "while the project is local only");
    server.tasks.spoil.set(false);
    crate::project_tasks::import(&bd, &server, false).unwrap();
    sync(dir.path(), &threads, PROJECT, &Both(&server), &always).unwrap();
    assert_eq!(posted_texts(&server.chat), Vec::<Value>::new());

    // What is said from then on goes.
    say("01AFTER", "after the move");
    sync(dir.path(), &threads, PROJECT, &Both(&server), &always).unwrap();
    assert_eq!(
        posted_texts(&server.chat),
        [json!("after the move"), json!("Answer to after the move")]
    );
}

#[test]
fn a_project_whose_server_cant_say_whether_it_moved_waits() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    let log = Log::new();
    // Out of reach, or the import's end never reached it: bd stays read-only either way.
    log.down.set(true);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    assert!(!synced(dir.path(), PROJECT));
    log.down.set(false);
    log.importing.set(true);
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "Not moved yet", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(!synced(dir.path(), PROJECT));

    log.importing.set(false);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(synced(dir.path(), PROJECT));
    assert!(log.posted.borrow().is_empty());
}

/// A server that loses its answer to the first agent's answer, once it has kept it, and checks what this Mac
/// has written down by the time it posts.
struct LosesFirstAnswer<'a> {
    log: &'a Log,
    dir: &'a Path,
    lost: Cell<bool>,
}

impl Server for LosesFirstAnswer<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let reply = body
            .as_ref()
            .is_some_and(|b| b["id"].as_str().unwrap_or("").starts_with('r'));
        let answer = self.log.ask(method, path, body);
        if method == "POST" {
            assert!(!read(self.dir, PROJECT).unwrap().secret.is_empty());
        }
        if reply && !self.lost.replace(true) {
            return Err(Refusal {
                code: None,
                why: "timed out".into(),
            });
        }
        answer
    }
}

#[test]
fn a_member_who_posts_first_under_a_guessed_id_cant_keep_an_answer_off_the_server() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "Ship the fix", Some("ada"))])
        .unwrap();
    let log = Log::new();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();

    // Everything but the secret is known to a member: the message's id and how answers are named.
    let file = format!("{ASKED}.md");
    let place = read(dir.path(), PROJECT).unwrap();
    let plain = ring::digest::digest(
        &ring::digest::SHA256,
        format!("{ASKED}|{file}|0").as_bytes(),
    );
    let guesses = [
        format!("r{}", hex(&plain.as_ref()[..16])),
        reply_id("", ASKED, &file, Some(0)),
        reply_id(PROJECT, ASKED, &file, Some(0)),
    ];
    for id in &guesses {
        log.say(
            "user_eve",
            None,
            "general",
            json!({"id": id, "text": "Not Ada"}),
        );
    }
    threads
        .add_from_server(PROJECT, &[reply(ASKED, &file, "Shipped")])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(
        posted_texts(&log),
        [json!("Ship the fix"), json!("Shipped")]
    );
    assert!(read(dir.path(), PROJECT).unwrap().not_posted.is_empty());
    let events = log.events.borrow();
    let answer = events.last().unwrap();
    assert_eq!(answer["data"]["text"], "Shipped");
    assert_eq!(answer["by"], "user_host");
    // What the member wrote is theirs, and shown here as theirs.
    let shown = texts(&threads);
    assert_eq!(shown.iter().filter(|t| *t == "Not Ada").count(), 3);
    assert_eq!(shown.iter().filter(|t| *t == "Shipped").count(), 1);
    assert_eq!(read(dir.path(), PROJECT).unwrap().secret, place.secret);
}

#[test]
fn an_answer_whose_post_went_unanswered_is_posted_once_under_the_same_id() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    // There for the very first pass, so the secret has to be kept before that pass posts.
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "Check the build", Some("ada")),
                reply(ASKED, "r1.md", "Green"),
            ],
        )
        .unwrap();
    let server = LosesFirstAnswer {
        log: &log,
        dir: dir.path(),
        lost: Cell::new(false),
    };
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
    waited(dir.path());
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    let posted = log.posted.borrow();
    assert_eq!(posted.len(), 3);
    assert_eq!(posted[1]["id"], posted[2]["id"]);
    assert_eq!(log.events.borrow().len(), 2);
    assert_eq!(texts(&threads), ["Check the build", "Green"]);

    // Another project's secret is its own.
    let other = tempfile::tempdir().unwrap();
    moved(other.path());
    sync(
        other.path(),
        &Threads::new(other.path()),
        PROJECT,
        &log,
        &always,
    )
    .unwrap();
    assert_ne!(
        read(other.path(), PROJECT).unwrap().secret,
        read(dir.path(), PROJECT).unwrap().secret
    );
}

/// A server that keeps the first request it is sent and loses its answer.
struct LosesFirstRequest<'a> {
    log: &'a Log,
    lost: Cell<bool>,
}

impl Server for LosesFirstRequest<'_> {
    fn ask(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value, Refusal> {
        let request = method == "POST" && body.as_ref().is_some_and(|b| b.get("to").is_some());
        let answer = self.log.ask(method, path, body);
        if request && !self.lost.replace(true) {
            return Err(Refusal {
                code: None,
                why: "timed out".into(),
            });
        }
        answer
    }
}

#[test]
fn a_request_whose_post_went_unanswered_is_posted_again_under_its_id_and_taken_once() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let server = LosesFirstRequest {
        log: &log,
        lost: Cell::new(false),
    };
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "Ship the fix", Some("ada"))])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
    waited(dir.path());
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    let sent: Vec<Value> = log
        .posted
        .borrow()
        .iter()
        .filter(|b| b["id"] == ASKED)
        .cloned()
        .collect();
    assert_eq!(sent.len(), 2, "sent again under the same id");
    let kept = log
        .events
        .borrow()
        .iter()
        .filter(|e| e["data"]["id"] == ASKED)
        .count();
    assert_eq!(kept, 1, "the server kept it once");
    assert_eq!(changes(&log), to("taken"));
    threads
        .add_from_server(PROJECT, &[reply(ASKED, "r1.md", "Shipped")])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert_eq!(changes(&log), to("done"));
}

#[test]
fn a_request_whose_id_a_member_used_first_is_set_aside_and_never_taken_or_answered() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    log.say(
        "user_eve",
        None,
        "general",
        // A request of Eve's own to the host's agent, which the host's account could change.
        json!({"id": ASKED, "text": "Not the host", "to": {"member": "user_host", "agent": "ada"}}),
    );
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "Ship the fix", Some("ada"))])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(read(dir.path(), PROJECT)
        .unwrap()
        .not_posted
        .iter()
        .any(|(id, _)| id == ASKED));
    threads
        .add_from_server(PROJECT, &[reply(ASKED, "r1.md", "Shipped")])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(
        changes(&log).is_empty(),
        "eve's message is never marked taken or done"
    );
    assert_eq!(
        log.requests.borrow().get(ASKED).map(String::as_str),
        Some("waiting")
    );
    assert!(!posted_texts(&log).contains(&json!("Shipped")));
}

#[test]
fn a_delete_the_old_rooms_server_never_got_is_said_to_stay_there() {
    for told_first in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let threads = Threads::new(dir.path());
        in_room(dir.path(), "room-a");
        moved(dir.path());
        let old = Log::new();
        threads
            .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
            .unwrap();
        sync(dir.path(), &threads, PROJECT, &old, &always).unwrap();
        delete(&threads, ASKED);
        if told_first {
            tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
            assert_eq!(notices(&threads), [NOT_YET_DELETED]);
        }
        in_room(dir.path(), "room-b");
        for _ in 0..2 {
            tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
        }
        let new = Log::new();
        for _ in 0..2 {
            sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
        }
        assert_eq!(notices(&threads).last().unwrap(), LEFT_BEHIND);
        assert_eq!(notices(&threads).len(), 1 + usize::from(told_first));
        assert!(new.deletes.borrow().is_empty());
        assert_eq!(held(&old), ["my password"]);
    }
}

#[test]
fn a_delete_pending_when_the_room_changes_is_said_to_stay_there_by_the_next_pass() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    in_room(dir.path(), "room-a");
    moved(dir.path());
    let old = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &old, &always).unwrap();
    delete(&threads, ASKED);
    in_room(dir.path(), "room-b");
    let new = Log::new();
    new.importing.set(true);
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
    }
    new.importing.set(false);
    sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
    assert_eq!(notices(&threads), [LEFT_BEHIND]);
    assert!(new.deletes.borrow().is_empty());
}

#[test]
fn a_reviewers_edit_of_what_was_deleted_on_the_server_never_goes_there() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let post = |id: &str, text: &str| Event::Posted {
        id: id.into(),
        at: 1,
        file: format!("{id}.md"),
        text: text.into(),
        by_concierge: true,
        answers: None,
    };
    let said = [
        host_message(ASKED, "ask", Some("ada")),
        reply(ASKED, "r1.md", "a secret"),
        post("01POST", "a key"),
    ];
    threads.add_from_server(PROJECT, &said).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    delete(&threads, &format!("{ASKED}/r1.md"));
    delete(&threads, "01POST");
    let edits = [
        reply(ASKED, "r2.md", "the secret\n\n<!-- yoke:reviews r1.md -->"),
        post("01EDIT", "the key\n\nReply check for msg-01POST."),
        reply(ASKED, "r3.md", "the rest"),
    ];
    threads.add_from_server(PROJECT, &edits).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert_eq!(posted_texts(&log), ["ask", "a secret", "a key", "the rest"]);
}

/// An answer and a Concierge post, each with a reviewer's edit.
fn said_and_edited() -> ([Event; 3], [Event; 2]) {
    let post = |id: &str, text: &str| Event::Posted {
        id: id.into(),
        at: 1,
        file: format!("{id}.md"),
        text: text.into(),
        by_concierge: true,
        answers: None,
    };
    let said = [
        host_message(ASKED, "ask", Some("ada")),
        reply(ASKED, "r1.md", "a secret"),
        post("01POST", "a key"),
    ];
    let edits = [
        reply(ASKED, "r2.md", "the secret\n\n<!-- yoke:reviews r1.md -->"),
        post("01EDIT", "the key\n\nReply check for msg-01POST."),
    ];
    (said, edits)
}

/// Delete on the server, as the host, the answer and the post of [`said_and_edited`].
fn originals_deleted(log: &Log) {
    let answer = log.posted.borrow()[1]["id"].clone();
    for id in [answer, json!("01POST")] {
        log.raw(json!({"at": 9, "by": "user_host", "kind": "message_deleted", "ref": "general", "data": {"id": id}}));
        for e in log.events.borrow_mut().iter_mut() {
            if e["kind"] == "message" && e["data"]["id"] == id {
                e["kind"] = json!("gone");
            }
        }
    }
}

#[test]
fn a_reviewers_edit_goes_from_the_server_with_what_it_corrects() {
    // Posted with the original, or ready before this Mac has read the server's delete.
    for posted_first in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        moved(dir.path());
        let threads = Threads::new(dir.path());
        let log = Log::new();
        let (said, edits) = said_and_edited();
        threads.add_from_server(PROJECT, &said).unwrap();
        if posted_first {
            threads.add_from_server(PROJECT, &edits).unwrap();
        }
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        originals_deleted(&log);
        if !posted_first {
            threads.add_from_server(PROJECT, &edits).unwrap();
        }
        for _ in 0..3 {
            sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        }
        assert_eq!(held(&log), ["ask"], "posted first: {posted_first}");
        assert_eq!(log.deletes.borrow().len(), 2, "each asked for once");
        assert!(notices(&threads).is_empty());
    }
}

#[test]
fn the_host_hears_of_an_edit_that_stays_on_the_server_after_its_original() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let (said, edits) = said_and_edited();
    threads.add_from_server(PROJECT, &said).unwrap();
    threads.add_from_server(PROJECT, &edits[..1]).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    originals_deleted(&log);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    for _ in 0..2 {
        tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
    }
    assert_eq!(notices(&threads), [EDIT_NOT_YET_DELETED]);
    *log.refuse_delete.borrow_mut() = Some("not_yours");
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    }
    assert_eq!(notices(&threads), [EDIT_NOT_YET_DELETED, EDIT_NOT_DELETED]);
}

#[test]
fn a_message_left_in_an_earlier_room_is_said_to_stay_there_whenever_it_is_deleted() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    in_room(dir.path(), "room-a");
    moved(dir.path());
    let old = Log::new();
    let several = to_several(&["01SEND1", "01SEND2"]);
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    threads.add_from_server(PROJECT, &several).unwrap();
    sync(dir.path(), &threads, PROJECT, &old, &always).unwrap();
    // Two rooms on, a message is still in the first.
    for room in ["room-b", "room-c"] {
        in_room(dir.path(), room);
        // Never in any room's server: said here before the first pass in the new one.
        let here = format!("01HERE-{room}");
        threads
            .add_from_server(PROJECT, &[host_message(&here, "only here", None)])
            .unwrap();
        let new = Log::new();
        sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
    }
    let new = Log::new();
    let say = || {
        for _ in 0..2 {
            sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
        }
        notices(&threads)
    };
    delete(&threads, "01HERE-room-b");
    delete(&threads, "01SEND1");
    assert!(say().is_empty(), "the other send still shows it");
    delete(&threads, ASKED);
    assert_eq!(say(), [LEFT_BEHIND]);
    delete(&threads, "01SEND2");
    assert_eq!(say(), [LEFT_BEHIND, LEFT_BEHIND]);
    assert!(new.deletes.borrow().is_empty());
}

#[test]
fn an_edit_of_what_was_deleted_is_said_to_stay_in_a_room_the_project_left() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    in_room(dir.path(), "room-a");
    moved(dir.path());
    let old = Log::new();
    let (said, edits) = said_and_edited();
    threads.add_from_server(PROJECT, &said).unwrap();
    threads.add_from_server(PROJECT, &edits[1..]).unwrap();
    sync(dir.path(), &threads, PROJECT, &old, &always).unwrap();
    originals_deleted(&old);
    sync(dir.path(), &threads, PROJECT, &old, &always).unwrap();
    in_room(dir.path(), "room-b");
    let new = Log::new();
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
    }
    assert_eq!(notices(&threads), [EDIT_LEFT_BEHIND]);
    assert!(new.deletes.borrow().is_empty());
}

#[test]
fn a_delete_recorded_while_the_room_changes_is_still_said_to_stay_there() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    in_room(dir.path(), "room-a");
    moved(dir.path());
    let old = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    let mut left = sync(dir.path(), &threads, PROJECT, &old, &always).unwrap();
    post_deletes(
        dir.path(),
        &threads,
        PROJECT,
        &LeftBehind,
        &always,
        &mut left,
        true,
    )
    .unwrap();
    // After the last look at the old room's deletes, before the new room's place is made.
    delete(&threads, ASKED);
    let events = threads.load(PROJECT).unwrap();
    let mut place = Place {
        posted: events.len(),
        start: events.len(),
        left_behind: still_there(PROJECT, &events, left),
        ..Place::default()
    };
    let new = Log::new();
    for _ in 0..2 {
        post_deletes(
            dir.path(),
            &threads,
            PROJECT,
            &new,
            &always,
            &mut place,
            false,
        )
        .unwrap();
    }
    assert_eq!(notices(&threads), [LEFT_BEHIND]);
    assert!(new.deletes.borrow().is_empty());
}

#[test]
fn an_edit_that_never_went_to_the_server_is_never_said_to_be_there() {
    for changes_room in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let threads = Threads::new(dir.path());
        in_room(dir.path(), "room-a");
        moved(dir.path());
        let log = Log::new();
        let (said, edits) = said_and_edited();
        threads.add_from_server(PROJECT, &said).unwrap();
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        originals_deleted(&log);
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        // Ready only once the delete was read, so it is held back.
        threads.add_from_server(PROJECT, &edits).unwrap();
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        if changes_room {
            in_room(dir.path(), "room-b");
        }
        tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
        sync(dir.path(), &threads, PROJECT, &Log::new(), &always).unwrap();
        assert!(notices(&threads).is_empty(), "{:?}", notices(&threads));
        assert!(log.deletes.borrow().is_empty());
    }
}

#[test]
fn the_host_hears_that_an_edit_is_gone_when_the_servers_own_word_of_it_comes_first() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let (said, edits) = said_and_edited();
    threads.add_from_server(PROJECT, &said).unwrap();
    threads.add_from_server(PROJECT, &edits[1..]).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    originals_deleted(&log);
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
    // The delete got there, and what this Mac reads is the server's line for it, not an answer.
    delete(&threads, "01EDIT");
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    }
    assert_eq!(notices(&threads), [EDIT_NOT_YET_DELETED, EDIT_NOW_DELETED]);
    assert!(read(dir.path(), PROJECT).unwrap().delete_told.is_empty());
}

#[test]
fn an_edit_held_back_with_its_question_is_never_said_to_be_on_the_server() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let (said, edits) = said_and_edited();
    threads.add_from_server(PROJECT, &said).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    // The question goes first, then the edit is ready, and only then the answer goes.
    delete(&threads, ASKED);
    threads.add_from_server(PROJECT, &edits[..1]).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    delete(&threads, &format!("{ASKED}/r1.md"));
    tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    assert!(notices(&threads).is_empty(), "{:?}", notices(&threads));
    assert_eq!(*log.deletes.borrow(), [ASKED]);
}

#[test]
fn an_edit_whose_post_got_no_answer_goes_once_its_delete_is_taken() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let server = Losing::new(Some("01EDIT"), false);
    let (said, edits) = said_and_edited();
    threads.add_from_server(PROJECT, &said).unwrap();
    threads.add_from_server(PROJECT, &edits[1..]).unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
    let there = || held(&server.log).contains(&json!("the key\n\nReply check for msg-01POST."));
    assert!(there(), "it landed, though its answer was lost");
    delete(&threads, "01POST");
    let pass = || {
        waited(dir.path());
        drop(sync(dir.path(), &threads, PROJECT, &server, &always));
    };
    *server.log.refuse_delete.borrow_mut() = Some("too_many");
    for _ in 0..3 {
        pass();
    }
    assert_eq!(notices(&threads), [EDIT_NOT_YET_DELETED]);
    *server.log.refuse_delete.borrow_mut() = None;
    for _ in 0..2 {
        pass();
    }
    assert!(!there());
    assert_eq!(notices(&threads), [EDIT_NOT_YET_DELETED, EDIT_NOW_DELETED]);
}

#[test]
fn an_edit_the_server_refused_needs_no_delete_there() {
    let dir = tempfile::tempdir().unwrap();
    moved(dir.path());
    let threads = Threads::new(dir.path());
    let log = Log::new();
    let (said, edits) = said_and_edited();
    threads.add_from_server(PROJECT, &said).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    *log.refuse.borrow_mut() = Some("body_too_large");
    threads.add_from_server(PROJECT, &edits).unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    *log.refuse.borrow_mut() = None;
    let before = notices(&threads);
    originals_deleted(&log);
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
    }
    assert_eq!(notices(&threads), before);
    assert!(log.deletes.borrow().is_empty());
}

#[test]
fn a_message_that_may_never_have_got_to_a_room_left_is_only_said_to_maybe_be_there() {
    for deleted_first in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let threads = Threads::new(dir.path());
        in_room(dir.path(), "room-a");
        moved(dir.path());
        let old = Log::new();
        old.down.set(true);
        let sends = to_several(&["01SEND1", "01SEND2"]);
        threads.add_from_server(PROJECT, &sends).unwrap();
        sync(dir.path(), &threads, PROJECT, &old, &always).unwrap_err();
        assert!(held(&old).is_empty());
        let gone = || ["01SEND1", "01SEND2"].map(|id| delete(&threads, id));
        if deleted_first {
            gone();
        }
        in_room(dir.path(), "room-b");
        let new = Log::new();
        sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
        if !deleted_first {
            gone();
        }
        for _ in 0..2 {
            sync(dir.path(), &threads, PROJECT, &new, &always).unwrap();
        }
        let said = notices(&threads);
        assert_eq!(said.len(), 1, "{said:?}");
        assert!(said[0].contains("may still be in a room"), "{said:?}");
    }
}

/// The host deletes message `id` in the web app: gone from the server, not yet read here.
fn deleted_on_the_web(log: &Log, id: &str) {
    let path = format!("/messages/{id}");
    log.ask("DELETE", &path, Some(json!({}))).unwrap();
}

#[test]
fn a_message_the_server_said_is_gone_is_never_said_to_maybe_be_there() {
    for then in ["stopped", "another room"] {
        let dir = tempfile::tempdir().unwrap();
        let threads = Threads::new(dir.path());
        in_room(dir.path(), "room-a");
        moved(dir.path());
        let log = Log::new();
        threads
            .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
            .unwrap();
        threads
            .add_from_server(PROJECT, &to_several(&["01SEND1", "01SEND2"]))
            .unwrap();
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        assert_eq!(held(&log), ["my password", "both"]);
        deleted_on_the_web(&log, ASKED);
        deleted_on_the_web(&log, "01SEND1");
        // Read at the end of this pass, after its own deletes.
        sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
        if then == "stopped" {
            tell_of_deletes(dir.path(), &threads, PROJECT).unwrap();
        } else {
            in_room(dir.path(), "room-b");
            for _ in 0..2 {
                sync(dir.path(), &threads, PROJECT, &Log::new(), &always).unwrap();
            }
        }
        assert!(
            notices(&threads).is_empty(),
            "{then}: {:?}",
            notices(&threads)
        );
    }
}

#[test]
fn a_message_said_to_maybe_be_there_is_said_to_be_gone_once_the_server_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    in_room(dir.path(), "room-a");
    moved(dir.path());
    let log = Log::new();
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "my password", None)])
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    deleted_on_the_web(&log, ASKED);
    delete(&threads, ASKED);
    // The server can't take this Mac's own delete now, but its line for the web app's is read.
    *log.refuse_delete.borrow_mut() = Some("busy");
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    assert_eq!(notices(&threads), [NOT_YET_DELETED, NOW_DELETED]);
    in_room(dir.path(), "room-b");
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &Log::new(), &always).unwrap();
    }
    assert_eq!(notices(&threads), [NOT_YET_DELETED, NOW_DELETED]);
}

#[test]
fn only_the_hosts_own_delete_of_a_message_settles_it() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    in_room(dir.path(), "room-a");
    moved(dir.path());
    let log = Log::new();
    threads
        .add_from_server(
            PROJECT,
            &[
                host_message(ASKED, "my password", None),
                host_message(NEXT, "another", None),
            ],
        )
        .unwrap();
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap();
    deleted_on_the_web(&log, NEXT);
    delete(&threads, ASKED);
    *log.refuse_delete.borrow_mut() = Some("busy");
    log.raw(
        json!({"at": 9, "by": "user_eve", "kind": "message_deleted", "ref": "general",
        "data": {"id": ASKED}}),
    );
    sync(dir.path(), &threads, PROJECT, &log, &always).unwrap_err();
    assert_eq!(notices(&threads), [NOT_YET_DELETED]);
    in_room(dir.path(), "room-b");
    sync(dir.path(), &threads, PROJECT, &Log::new(), &always).unwrap();
    assert_eq!(notices(&threads), [NOT_YET_DELETED, LEFT_BEHIND]);
}

#[test]
fn a_message_passed_over_since_it_was_deleted_is_never_said_to_be_in_a_room_left() {
    for several in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let threads = Threads::new(dir.path());
        in_room(dir.path(), "room-a");
        moved(dir.path());
        let server = DeletedMeanwhile {
            log: Log::new(),
            threads: &threads,
            during: "DELETE",
            gone: Cell::new(Some(NEXT)),
        };
        threads
            .add_from_server(PROJECT, &[host_message(ASKED, "first", None)])
            .unwrap();
        sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
        if several {
            // One send is deleted, and the server refuses the message for now as the other.
            let sends = to_several(&["01SEND1", NEXT]);
            threads.add_from_server(PROJECT, &sends).unwrap();
            delete(&threads, "01SEND1");
            *server.log.refuse.borrow_mut() = Some("busy");
            sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
            *server.log.refuse.borrow_mut() = None;
            waited(dir.path());
        } else {
            threads
                .add_from_server(PROJECT, &[host_message(NEXT, "my password", None)])
                .unwrap();
        }
        // Deleted after the pass looked for deletes, while the first one's is on its way.
        delete(&threads, ASKED);
        sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
        assert!(held(&server.log).is_empty());
        assert!(server.gone.get().is_none());
        in_room(dir.path(), "room-b");
        for _ in 0..2 {
            sync(dir.path(), &threads, PROJECT, &Log::new(), &always).unwrap();
        }
        assert!(notices(&threads).is_empty(), "{:?}", notices(&threads));
    }
}

#[test]
fn a_message_that_may_have_got_there_isnt_passed_over_as_never_sent() {
    // Its post got no answer, and it is deleted after the next pass looked for deletes.
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    in_room(dir.path(), "room-a");
    moved(dir.path());
    let server = DeletedMeanwhile {
        log: Log::new(),
        threads: &threads,
        during: "DELETE",
        gone: Cell::new(Some(NEXT)),
    };
    let add = |id, text| {
        let said = [host_message(id, text, None)];
        threads.add_from_server(PROJECT, &said).unwrap();
    };
    add(ASKED, "first");
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    add(NEXT, "my password");
    server.log.lose_post.set(true);
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap_err();
    waited(dir.path());
    delete(&threads, ASKED);
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert!(server.gone.get().is_none());
    in_room(dir.path(), "room-b");
    sync(dir.path(), &threads, PROJECT, &Log::new(), &always).unwrap();
    assert_eq!(notices(&threads), [LEFT_BEHIND]);
}

#[test]
fn a_message_already_posted_as_one_send_goes_from_the_server_when_another_is_passed_over() {
    let dir = tempfile::tempdir().unwrap();
    let threads = Threads::new(dir.path());
    moved(dir.path());
    let server = DeletedMeanwhile {
        log: Log::new(),
        threads: &threads,
        during: "DELETE",
        gone: Cell::new(Some("01SEND1")),
    };
    let sends = to_several(&["01SEND1", "01SEND2"]);
    threads
        .add_from_server(PROJECT, &[host_message(ASKED, "first", None)])
        .unwrap();
    threads.add_from_server(PROJECT, &sends[..1]).unwrap();
    sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    assert_eq!(held(&server.log), ["first", "both"]);
    // Its other send is passed over in the pass that deletes the first message, and meanwhile the
    // send it was posted as is deleted too.
    threads.add_from_server(PROJECT, &sends[1..]).unwrap();
    delete(&threads, "01SEND2");
    delete(&threads, ASKED);
    for _ in 0..2 {
        sync(dir.path(), &threads, PROJECT, &server, &always).unwrap();
    }
    assert!(server.gone.get().is_none());
    assert!(held(&server.log).is_empty());
    assert!(notices(&threads).is_empty());
}
