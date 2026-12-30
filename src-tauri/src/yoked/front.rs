//! Front-line sessions: agents that only talk, for a person's first reply (section 6 and 16.3 of
//! `docs/superpowers/specs/2026-12-22-instant-concierge-design.md`). A connected client starts,
//! messages, ends and lists them with methods of their own:
//!
//! - `front.start {runtime, model, effort, account, system}` starts one on the account it names,
//!   with `system` as its instructions, and answers once it has replied to [`WARM_UP`].
//! - `front.send {session, scope, text}` gives it a person's message. The first one binds it to
//!   the scope's conversation. What it says comes as [`Message::Part`]s, then the whole of it in
//!   the response.
//! - `front.end {session}` ends it, throwing away what it was saying.
//! - `front.list` says what each one is and does.
//!
//! A session has no tools and keeps no copy of its conversation, and nothing it is sent or says
//! goes in the node's log. It isn't one of the node's agents: it has a roster of its own, so no
//! agent list, limit or budget counts it, and it lasts no longer than the connection that started
//! it. Global Stop ends every one, and none starts or is sent anything until Resume.
//!
//! An error says in `reason`, for the app, what the caller can do about it: see [`Reason`].

use super::agents::{self, Agents, Life, Stdin};
use super::contract::{self, Message};
use super::{approve_runtime, server, Shared};
use crate::adapters::{self, Access, Event, Live, Want};
use crate::instant::scope::Scope;
use crate::instant::session::{self, AccountId, Session};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io;
use std::path::Path;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, MutexGuard};
use std::time::{Duration, Instant};

/// What a client may ask for. Only the node's own socket takes these.
pub const METHODS: &[&str] = &["front.start", "front.send", "front.end", "front.list"];

/// The most sessions at once, spares included: each holds about 210 MB.
pub const MOST: usize = 8;

/// What a new session is sent before it counts as ready: nothing of any project.
pub const WARM_UP: &str = "This is a check that you are ready. Reply with the one word: ready";

/// How long a new session gets to answer [`WARM_UP`].
const READY_WITHIN: Duration = Duration::from_secs(60);

const REPLACING: &str =
    "Yoke is being updated on this Mac, so instant replies are paused. Try again in a minute.";

/// Why a request was refused or failed, for the app to act on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// Everything is stopped, or was meanwhile.
    Stopped,
    /// The node is being updated.
    Replacing,
    /// There are [`MOST`] already: end one first.
    Full,
    /// The account can't run one: it is unknown, signed out or of a vendor that can't.
    Account,
    /// It is still starting or replying: use another.
    Busy,
    /// It belongs to another conversation: use another.
    Bound,
    /// There is no such session, or it ended before it had answered.
    Gone,
    /// Its turn failed, as at a usage limit. The session is still there.
    Failed,
    /// The request itself can't be read.
    Bad,
}

/// What a request that failed answers.
type No = (Reason, String);

fn no<T>(reason: Reason, why: impl Into<String>) -> Result<T, No> {
    Err((reason, why.into()))
}

fn refused(id: &str, (reason, why): No) -> Message {
    let mut m = Message::error(id, &why);
    if let Message::Response { body, .. } = &mut m {
        body.insert("reason".into(), json!(reason));
    }
    m
}

/// Why the request a failed response's `body` answers was refused, as [`refused`] wrote it.
pub fn why_of(body: &Map<String, Value>) -> (Reason, String) {
    let reason = body.get("reason").cloned().unwrap_or_default();
    let why = body.get("error").and_then(Value::as_str);
    (
        serde_json::from_value(reason).unwrap_or(Reason::Failed),
        why.unwrap_or("It failed.").to_string(),
    )
}

/// The sessions this node runs.
pub struct Front {
    /// What each one's process is, saved, so those a node that crashed left behind are ended by
    /// the next. A session is in it from before it is spawned until nothing of it runs.
    roster: Agents,
    /// The ones that can be talked to, or are answering their warm-up.
    talks: HashMap<String, Talk>,
    /// Those ended while they were being spawned, and why: their start ends them once it has.
    cancelled: HashMap<String, No>,
    /// The connections open now, by number.
    open: HashSet<u64>,
    connections: u64,
}

struct Talk {
    session: Session,
    /// The connection that started it.
    owner: u64,
    live: Arc<Live<Stdin>>,
    ready: bool,
    turn: Option<Turn>,
    /// How many of people's messages it was sent.
    messages: u64,
    /// When it was last started, sent something or done answering.
    used: Instant,
}

/// The turn a session is in: the request it answers, and where its words go.
struct Turn {
    id: String,
    to: Sender<Message>,
}

impl Turn {
    fn part(&self, kind: &str, text: String) {
        let body = json!({"kind": kind, "text": text});
        let _ = self.to.send(Message::part(&self.id, body));
    }

    fn fail(self, reason: Reason, why: &str) {
        let _ = self.to.send(refused(&self.id, (reason, why.into())));
    }
}

/// `front.start`'s params.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Start {
    #[serde(default = "claude")]
    pub runtime: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    pub account: AccountId,
    /// Its whole system prompt. It holds nothing of any project: a new session is anyone's.
    pub system: String,
}

fn claude() -> String {
    "claude".into()
}

/// `front.send`'s params.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Say {
    pub session: String,
    pub scope: Scope,
    /// The message as the model is given it, facts included.
    pub text: String,
}

impl Front {
    /// `dir` is the node's folder; the sessions' files go in `dir/front/`.
    pub fn open(dir: &Path) -> io::Result<Front> {
        Ok(Front {
            roster: Agents::open(&dir.join("front"))?,
            talks: HashMap::new(),
            cancelled: HashMap::new(),
            open: HashSet::new(),
            connections: 0,
        })
    }

    /// The process of each session that may run.
    pub fn pids(&self) -> Vec<i32> {
        self.roster.saved().filter_map(|a| a.pid).collect()
    }

    /// Those that may run with nothing here to talk to them: a node that crashed left them, or
    /// ending them failed.
    fn left(&self) -> Vec<String> {
        let left = |id: &&str| !self.talks.contains_key(*id);
        let settled = self.roster.saved().filter(|a| a.life != Life::Starting);
        let ids = settled.map(|a| a.id.as_str()).filter(left);
        ids.map(String::from).collect()
    }

    /// What each session is and does.
    pub(super) fn listed(&self) -> Vec<Value> {
        self.roster
            .saved()
            .map(|a| {
                let Some(t) = self.talks.get(&a.id) else {
                    let starting = a.life == Life::Starting;
                    let state = if starting { "starting" } else { "ending" };
                    return json!({"session": a.id, "state": state});
                };
                let mut v = json!(t.session);
                v["state"] = match (&t.turn, t.ready) {
                    (_, false) => "starting",
                    (Some(_), true) => "replying",
                    (None, true) => "ready",
                }
                .into();
                v["messages"] = t.messages.into();
                v["idle_secs"] = t.used.elapsed().as_secs().into();
                v
            })
            .collect()
    }

    fn list(&self) -> Value {
        json!({"sessions": self.listed(), "most": MOST})
    }
}

impl Shared {
    /// Taken after the server's lock when both are held, never before it.
    pub fn front(&self) -> MutexGuard<'_, Front> {
        self.front.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// A connection opened: its number, for [`closed`].
pub fn opened(shared: &Shared) -> u64 {
    let mut f = shared.front();
    f.connections += 1;
    let n = f.connections;
    f.open.insert(n);
    n
}

/// Connection `owner` closed: each session it started ends.
pub fn closed(shared: &Shared, owner: u64) {
    let ids: Vec<String> = {
        let mut f = shared.front();
        f.open.remove(&owner);
        let its = f.talks.iter().filter(|(_, t)| t.owner == owner);
        its.map(|(id, _)| id.clone()).collect()
    };
    end_each(shared, &ids, Reason::Gone, OWNER_GONE);
}

/// Run request `id`, one of [`METHODS`], from connection `owner`. Its response goes to `to` when
/// it ends, after any parts.
pub fn run(
    shared: &Arc<Shared>,
    owner: u64,
    id: &str,
    method: &str,
    params: Map<String, Value>,
    to: &Sender<Message>,
) {
    let params = Value::Object(params);
    let done = match method {
        "front.start" => match serde_json::from_value(params) {
            Ok(s) => start(shared, owner, id, s).map(|s| json!({"session": s})),
            Err(e) => no(Reason::Bad, format!("front.start can't be read: {e}")),
        },
        "front.send" => match serde_json::from_value(params) {
            // Its response comes when its turn ends.
            Ok(s) => match send(shared, id, s, to) {
                Ok(()) => return,
                Err(e) => Err(e),
            },
            Err(e) => no(Reason::Bad, format!("front.send can't be read: {e}")),
        },
        "front.end" => match params["session"].as_str() {
            Some(session) => end(shared, session, Reason::Gone, "It was ended.")
                .map(|()| json!({}))
                .map_err(|why| (Reason::Failed, why)),
            None => no(Reason::Bad, "front.end names the session"),
        },
        "front.list" => Ok(shared.front().list()),
        other => no(Reason::Bad, contract::not_taken(other)),
    };
    let _ = to.send(match done {
        Ok(body) => Message::ok(id, body),
        Err(e) => refused(id, e),
    });
}

/// Refuse while everything is stopped, or the node is being updated.
fn may_run(s: &server::Server) -> Result<(), No> {
    if s.stopped() {
        return no(Reason::Stopped, server::STOPPED);
    }
    if s.replacing.is_some_and(|until| Instant::now() < until) {
        return no(Reason::Replacing, REPLACING);
    }
    Ok(())
}

/// Start session `id` and wait until it is ready.
fn start(shared: &Arc<Shared>, owner: u64, id: &str, start: Start) -> Result<Session, No> {
    let words = [Some(&start.model), start.effort.as_ref()];
    if !words.into_iter().flatten().all(|w| agents::runtime_word(w)) {
        return no(Reason::Bad, "That isn't a model or effort the node takes.");
    }
    // It is the session's name on the runtime's command line, so it can't start like a flag.
    if id.starts_with('-') || start.system.trim().is_empty() {
        return no(Reason::Bad, "front.start needs its instructions and an id.");
    }
    let Some(adapter) = adapters::adapter(&start.runtime) else {
        let why = format!("This Mac's Yoke node doesn't run {:?}.", start.runtime);
        return no(Reason::Bad, why);
    };
    // How many Stops came before it: one that comes while it starts ends it, resumed since or not.
    let stops = {
        let s = shared.lock();
        may_run(&s)?;
        s.stops
    };
    let login = session::login(&shared.accounts, &start.account)
        .map_err(|e| (Reason::Account, e.to_string()))?
        .as_wanted();
    approve_runtime(shared, adapter).map_err(|e| (Reason::Failed, e))?;
    if shared.front().roster.saved().count() >= MOST {
        let left = shared.front().left();
        end_each(shared, &left, Reason::Gone, "");
    }
    let (output, tag) = {
        let s = shared.lock();
        may_run(&s)?;
        if s.stops != stops {
            return no(Reason::Stopped, STOPPED_MEANWHILE);
        }
        let mut f = shared.front();
        if f.roster.get(id).is_some() {
            return no(Reason::Bad, "There is a session with that id already.");
        }
        if f.roster.saved().count() >= MOST {
            let why = format!("This Mac already runs {MOST} instant-reply sessions.");
            return no(Reason::Full, why);
        }
        let row = agents::Start {
            name: id.into(),
            project: String::new(),
            folder: String::new(),
            runtime: start.runtime.clone(),
            prompt: String::new(),
            model: Some(start.model.clone()),
            effort: start.effort.clone(),
            role: agents::Role::Agent,
            autonomy: None,
            by: None,
            lowered: false,
        };
        let tag = f.roster.begin(id, &row);
        let tag = tag.map_err(|e| (Reason::Failed, format!("couldn't save the session: {e}")))?;
        (f.roster.output(id), tag)
    };
    let home = output.parent().expect("in a folder");
    // Empty, so there is nothing of anyone's where it runs.
    let folder = home.join("empty");
    let want = Want {
        id,
        name: id,
        folder: &folder,
        model: Some(&start.model),
        effort: start.effort.as_deref(),
        resume: None,
        access: Access::Ask,
        tools: &[],
        bare: true,
        system: Some(&start.system),
        partial: true,
        unsaved: true,
        login: Some(&login),
    };
    let spawned = std::fs::create_dir_all(&folder)
        .map_err(|e| e.to_string())
        .and_then(|()| adapter.launch(home, &want))
        .and_then(|launch| {
            agents::spawn(&launch, &folder, &output, &shared.path, &tag)
                .map_err(|e| format!("couldn't start {}: {e}", launch.program))
        });
    let mut sp = match spawned {
        Ok(sp) => sp,
        Err(why) => {
            forget(shared, id);
            return no(Reason::Failed, why);
        }
    };
    let live = Live::open(
        adapters::Session::new(adapter.protocol(&want)),
        sp.stdin.clone(),
    )
    .map(Arc::new);
    let (to, answer) = mpsc::channel();
    let late = {
        let s = shared.lock();
        let mut f = shared.front();
        let cancelled = f.cancelled.remove(id);
        let pid = sp.child.id() as i32;
        if let Err(e) = f.roster.set(id, Life::Running, Some(pid), None) {
            eprintln!("yoked: couldn't save session {id}: {e}");
        }
        // A Stop from here on finds it running and ends it.
        if cancelled.is_some() {
            cancelled
        } else if s.stops != stops {
            // One that couldn't be saved ends no session, but calls off the starts before it.
            Some((Reason::Stopped, STOPPED_MEANWHILE.into()))
        } else if !f.open.contains(&owner) {
            Some((Reason::Gone, OWNER_GONE.into()))
        } else {
            match &live {
                Err(e) => Some((Reason::Failed, format!("It ended as it started: {e}"))),
                Ok(live) => {
                    f.talks.insert(
                        id.into(),
                        Talk {
                            session: Session::spare(
                                id,
                                &server::mac_name(),
                                &start.runtime,
                                &start.model,
                                start.account.clone(),
                            ),
                            owner,
                            live: live.clone(),
                            ready: false,
                            turn: Some(Turn { id: id.into(), to }),
                            messages: 0,
                            used: Instant::now(),
                        },
                    );
                    None
                }
            }
        }
    };
    if let Some(why) = late {
        // Reaped as it ends, so it isn't left a zombie.
        // one-shot: waits for one process that is being ended.
        std::thread::spawn(move || sp.child.wait());
        let _ = end(shared, id, why.0, &why.1);
        return Err(why);
    }
    let live = live.expect("checked above");
    let (sh, session, pumped) = (shared.clone(), id.to_string(), live.clone());
    // one-shot: reads one session's output until it ends.
    std::thread::spawn(move || {
        let _ = pumped.pump(sp.stdout, |event| heard(&sh, &session, event));
        let _ = sp.child.wait();
        let ready = |t: &Talk| t.ready;
        let starting = !sh.front().talks.get(&session).is_some_and(ready);
        let mut why = "It ended before it answered.".to_string();
        if starting {
            why = format!("{why} {}", printed(&output));
        }
        let _ = end(&sh, &session, Reason::Gone, why.trim());
    });
    let failed = |reason, why: String| {
        let _ = end(shared, id, reason, &why);
        no(reason, why)
    };
    // A write that fails ends its turn too, once its output closes.
    let _ = live.send(WARM_UP);
    let until = Instant::now() + READY_WITHIN;
    loop {
        match answer.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok(Message::Response { ok: true, .. }) => break,
            Ok(Message::Response { body, .. }) => {
                let (reason, why) = why_of(&body);
                return failed(reason, why);
            }
            Ok(_) => {}
            Err(_) => return failed(Reason::Failed, "It wasn't ready in time.".into()),
        }
    }
    let mut f = shared.front();
    let Some(t) = f.talks.get_mut(id) else {
        return no(Reason::Gone, "It ended as it started.");
    };
    t.ready = true;
    Ok(t.session.clone())
}

/// The start of what a session that ended as it started printed, which says why, as when its
/// login's token is gone. It is copied to `output` as it comes, so it can be a moment behind.
fn printed(output: &Path) -> String {
    let until = Instant::now() + Duration::from_secs(1);
    loop {
        let said = std::fs::read_to_string(output).unwrap_or_default();
        if !said.trim().is_empty() || Instant::now() >= until {
            let said: String = said.trim().chars().take(500).collect();
            return crate::secrets::redact(&said);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

const OWNER_GONE: &str = "The app that started it is gone.";
const STOPPED_MEANWHILE: &str = "Everything was stopped meanwhile.";

/// Give a session a person's message, whose answer goes to `to` as it comes.
fn send(shared: &Shared, id: &str, say: Say, to: &Sender<Message>) -> Result<(), No> {
    if say.text.trim().is_empty() {
        return no(Reason::Bad, "There is nothing in that message.");
    }
    let live = {
        // Held until the turn is in place, so a Stop either refuses it here or ends it.
        let s = shared.lock();
        may_run(&s)?;
        let mut f = shared.front();
        let Some(t) = f.talks.get_mut(&say.session) else {
            return no(Reason::Gone, "There is no such session.");
        };
        if !t.ready || t.turn.is_some() {
            return no(Reason::Busy, "That session is busy.");
        }
        if !t.session.serve(&say.scope) {
            return no(Reason::Bound, "That session is another conversation's.");
        }
        t.turn = Some(Turn {
            id: id.into(),
            to: to.clone(),
        });
        t.messages += 1;
        t.used = Instant::now();
        t.live.clone()
    };
    // Off the locks: a session that stops reading can block it until it is ended.
    if live.send(&as_words(&say.text)).is_err() {
        let _ = end(
            shared,
            &say.session,
            Reason::Gone,
            "It can take no more messages.",
        );
    }
    Ok(())
}

/// `text` so that it reaches the model. A runtime takes a message that begins with a slash as a
/// command of its own and answers it itself, even with no tools.
fn as_words(text: &str) -> String {
    if text.trim_start().starts_with('/') {
        format!("The message is:\n{text}")
    } else {
        text.into()
    }
}

/// What session `id`'s runtime said. Nothing once the session was taken out to be ended.
fn heard(shared: &Shared, id: &str, event: Event) {
    let mut f = shared.front();
    let Some(t) = f.talks.get_mut(id) else {
        return;
    };
    match event {
        Event::Delta(text) => {
            if let Some(turn) = &t.turn {
                turn.part("delta", text);
            }
        }
        Event::Text(text) => {
            if let Some(turn) = &t.turn {
                turn.part("text", text);
            }
        }
        Event::TurnEnded { outcome, text } => {
            t.used = Instant::now();
            let Some(turn) = t.turn.take() else {
                return;
            };
            if outcome == adapters::Outcome::Completed {
                let _ = turn.to.send(Message::ok(&turn.id, json!({"text": text})));
            } else {
                turn.fail(Reason::Failed, &crate::secrets::redact(&text));
            }
        }
        // It takes nothing from here on, so it is ended.
        Event::Broken(why) => {
            if let Some(turn) = t.turn.take() {
                turn.fail(Reason::Gone, &crate::secrets::redact(&why));
            }
            drop(f);
            let _ = end(shared, id, Reason::Gone, "");
        }
        // It has no tools, and its conversation isn't gone on with.
        Event::Session(_)
        | Event::Ready
        | Event::Lowered
        | Event::TurnStarted
        | Event::Refused(_)
        | Event::Call { .. } => {}
    }
}

/// End session `id`'s whole process tree. What it was saying is thrown away, and its turn fails
/// with `reason` and `why`. One that isn't there has ended already.
fn end(shared: &Shared, id: &str, reason: Reason, why: &str) -> Result<(), String> {
    let (row, listed) = {
        let mut f = shared.front();
        if let Some(turn) = f.talks.remove(id).and_then(|t| t.turn) {
            turn.fail(reason, why);
        }
        let Some(row) = f.roster.get(id).cloned() else {
            return Ok(());
        };
        // Not spawned yet: its start sees this once it has spawned it, and ends it then.
        if row.life == Life::Starting {
            f.cancelled.insert(id.into(), (reason, why.into()));
            return Ok(());
        }
        (row, f.roster.listing())
    };
    match agents::stop_listing(Some(&row), shared.grace, listed) {
        Ok((_, true)) => {
            forget(shared, id);
            Ok(())
        }
        Ok((_, false)) => Err(contract::STILL_RUNNING.into()),
        Err(why) => Err(why.into()),
    }
}

/// [`end`] each of `ids`, all at once: how many may still run.
fn end_each(shared: &Shared, ids: &[String], reason: Reason, why: &str) -> usize {
    // one-shot: one scoped thread per session, all joined before the scope ends.
    std::thread::scope(|scope| {
        let ending: Vec<_> = ids
            .iter()
            .map(|id| scope.spawn(move || end(shared, id, reason, why)))
            .collect();
        ending
            .into_iter()
            .filter_map(|h| h.join().ok())
            .filter(Result::is_err)
            .count()
    })
}

fn forget(shared: &Shared, id: &str) {
    let mut f = shared.front();
    f.cancelled.remove(id);
    if let Err(e) = f.roster.forget(id) {
        eprintln!("yoked: couldn't forget session {id}: {e}");
    }
}

/// Global Stop: end every session, one being spawned included. Whether nothing of any is left.
/// The node is already stopped, so none starts meanwhile.
pub fn stop(shared: &Shared) -> bool {
    let ids: Vec<String> = {
        let f = shared.front();
        f.roster.saved().map(|a| a.id.clone()).collect()
    };
    let left = end_each(shared, &ids, Reason::Stopped, STOPPED_MEANWHILE);
    // One that was being spawned is ended by its own start.
    let until = Instant::now() + shared.grace + Duration::from_secs(5);
    let any = || ids.iter().any(|id| shared.front().roster.get(id).is_some());
    while left == 0 && any() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(20));
    }
    !any()
}

/// End what a node that stopped or crashed left running.
pub fn clear(shared: &Shared) {
    let left = shared.front().left();
    if end_each(shared, &left, Reason::Gone, "") > 0 {
        eprintln!("yoked: some instant-reply sessions of an earlier node may still run");
    }
}
