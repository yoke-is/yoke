//! Instant replies: in a project whose host turned them on, the host's message goes to a
//! front-line session, which answers it or says who it handed it to (`crate::instant`).
//!
//! The setting is read as each message is sent. Off, or whenever the front line can't have the
//! message, it goes the way it did before there was one. A handoff already open never asks: its
//! record and the thread's poll see it through (`super::saved_handoff`).

use super::*;
use crate::front_facts::{Asked, Facts};
use crate::instant::pool::{NoSession, Pool};
use crate::instant::race::{self, InApp};
use crate::instant::record::Target;
use crate::instant::said::{self, Roster, Who};
use crate::instant::scope::{Scope, Writer, LEAD};
use crate::instant::settle::{settle, Addressed, Incoming, Questions, Settled};
use crate::stop::Stop;
use std::time::{Duration, Instant};

/// How long a message waits for a session that is on its way. The person sees nothing meanwhile.
const WITHIN: Duration = Duration::from_millis(500);
/// How old the list of the agents may be. `Facts` reads it four times as often.
const LISTED_MS: u64 = 60_000;

const ON_SERVER: &str = "Instant replies don't work yet in a project on Yoke's server.";

const NOT_LISTED: &str = "Yoke hasn't heard from this project's agents for over a minute.";

/// The host's message, as the window sent it.
pub struct HostMessage<'a> {
    /// The project whose thread it is written in.
    pub thread: &'a str,
    /// One of the copies that go to several agents.
    pub several: bool,
    /// It has sketches, which are filed as it is sent.
    pub sketched: bool,
    pub text: &'a str,
    pub context: Option<&'a str>,
    /// The agent it is for, by kitchen name: none, or `sous`, for the lead.
    pub cook: Option<&'a str>,
    /// Its channel, by id; none for General.
    pub channel: Option<&'a str>,
    /// Its id, when it has one. The caller has placed it in its channel.
    pub id: Option<String>,
}

/// How a project's switch stands, for Settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Standing {
    pub on: bool,
    /// Why messages take the usual path although it is on.
    pub trouble: Option<String>,
}

/// The app's front line: which projects have it, and the way in for a message.
pub struct InstantReplies {
    bridge: Arc<KitchenBridge>,
    threads: Arc<Threads>,
    facts: Arc<Facts>,
    /// Made when the first project turns it on, since from then on it keeps sessions ready.
    pool: Mutex<Option<Arc<Pool>>>,
    open: Box<dyn Fn() -> Arc<Pool> + Send + Sync>,
    questions: Mutex<HashMap<String, Arc<Mutex<Questions>>>>,
    /// When each project that has it on was readied.
    readied: Mutex<HashMap<String, u64>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl InstantReplies {
    /// Ready the projects that have it on.
    pub fn start(
        bridge: Arc<KitchenBridge>,
        threads: Arc<Threads>,
        facts: Arc<Facts>,
        stop: Arc<Stop>,
    ) -> Arc<InstantReplies> {
        let b = Arc::clone(&bridge);
        let open = Box::new(move || Pool::open(Arc::clone(&b), &stop));
        let all = Arc::new(Self::with(bridge, threads, facts, open));
        for project in all.bridge.config().instant_replies {
            all.ready(&project);
        }
        all
    }

    pub(super) fn with(
        bridge: Arc<KitchenBridge>,
        threads: Arc<Threads>,
        facts: Arc<Facts>,
        open: Box<dyn Fn() -> Arc<Pool> + Send + Sync>,
    ) -> InstantReplies {
        InstantReplies {
            bridge,
            threads,
            facts,
            pool: Mutex::default(),
            open,
            questions: Mutex::default(),
            readied: Mutex::default(),
        }
    }

    pub fn standing(&self, project: &str) -> Standing {
        self.standing_at(project, now_ms())
    }

    pub(super) fn standing_at(&self, project: &str, now: u64) -> Standing {
        let on = self.bridge.instant_replies(project);
        let trouble = if !on {
            None
        } else if !self.bridge.instant_replies_work(project) {
            Some(ON_SERVER.into())
        } else if self.bridge.config().no_ai_enabled {
            Some("AI is turned off in Settings.".into())
        } else {
            let pool = lock(&self.pool).clone();
            pool.and_then(|p| p.trouble()).or_else(|| {
                let running = crate::remote_recovery::running(&self.bridge).is_ok();
                // Until the first list, it counts from when Yoke began to ask.
                let listed = self.facts.status(project).map(|(at, _)| at);
                let since = listed.or_else(|| lock(&self.readied).get(project).copied());
                let old = since.is_some_and(|at| now.saturating_sub(at) >= LISTED_MS);
                (running && old).then(|| NOT_LISTED.into())
            })
        };
        Standing { on, trouble }
    }

    /// Turn it on or off for `project`. Off holds for the next message, and ends the project's
    /// sessions, whose messages Yoke then hands on itself.
    pub fn set(self: &Arc<Self>, project: &str, on: bool) -> Result<Standing> {
        let p = self.bridge.store().get_project(project)?;
        if on && p.without_agents() {
            return Err(BridgeError::Refused(crate::bridge::NO_AGENTS_YET.into()));
        }
        if on && crate::project_chat::synced(self.bridge.store().dir(), project) {
            return Err(BridgeError::Refused(ON_SERVER.into()));
        }
        self.bridge.set_instant_replies(project, on)?;
        crate::applog::write(&format!(
            "Instant replies turned {} for project {project}",
            if on { "on" } else { "off" }
        ));
        if on {
            self.ready(project);
        } else {
            self.forget(project);
        }
        Ok(self.standing(project))
    }

    fn forget(&self, project: &str) {
        self.facts.unwatch(project);
        lock(&self.questions).remove(project);
        if let Some(pool) = lock(&self.pool).clone() {
            pool.leave(project);
        }
    }

    fn ready(self: &Arc<Self>, project: &str) {
        lock(&self.readied).insert(project.into(), now_ms());
        self.facts.watch(project);
        lock(&self.pool).get_or_insert_with(|| (self.open)());
        let (all, project) = (Arc::clone(self), project.to_string());
        // one-shot: reads the project's whole chat once, so the first message doesn't wait for it
        std::thread::spawn(move || {
            all.asked(&project, crate::channels::GENERAL, None);
        });
    }

    /// Whether an agent has a question open to the host where this message is. Yes when that can't
    /// be told, which gives the message to the lead.
    fn asked(&self, project: &str, channel: &str, context: Option<&str>) -> bool {
        let questions = Arc::clone(lock(&self.questions).entry(project.into()).or_default());
        let mut questions = lock(&questions);
        let dir = self.bridge.store().dir();
        let read = crate::channels::view(dir, project)
            .map_err(|e| e.to_string())
            .and_then(|view| {
                let read = questions.read(&self.threads, project, &view);
                read.map_err(|e| e.to_string())
            });
        match read {
            Ok(()) => questions.open_to(&Writer::Host, channel, context, now_ms()),
            Err(e) => {
                eprintln!("yoke: which questions are open in {project}: {e}");
                true
            }
        }
    }

    /// Whether `m` is one the front line may have at all, by what can be told without asking
    /// anyone.
    fn takes(&self, to: &Project, m: &HostMessage) -> Result<bool> {
        if !self.bridge.instant_replies_work(&to.id)
            || self.bridge.config().no_ai_enabled
            || crate::remote_recovery::running(&self.bridge).is_err()
            || to.without_agents()
            || m.text.trim().is_empty()
            || m.thread != to.id
            || m.several
            || m.sketched
            || quotes_private(&self.threads.load(&to.id)?, m.text, m.context)
        {
            return Ok(false);
        }
        // Nobody waits on an agent for a message to people, so there is nothing to answer.
        let author = self.bridge.host_author();
        let named = (m.cook).is_some_and(|c| c == LEAD || people::says_name(m.text, c));
        Ok(named || !people::only_people(&self.bridge, to, m.text, m.context, &author))
    }

    /// Send the host's message: on the front line's path where it may have it, else by `usual`,
    /// which is given its id.
    pub fn send_or(
        self: &Arc<Self>,
        to: &Project,
        m: HostMessage,
        usual: impl FnOnce(Option<String>) -> Result<Event>,
    ) -> Result<Event> {
        let id = m.id.clone();
        match self.send(to, m)? {
            Some(sent) => Ok(sent),
            None => usual(id),
        }
    }

    /// Give the host's message to the front line. None: it goes the way it does without one, and
    /// nothing was saved or sent.
    fn send(self: &Arc<Self>, to: &Project, m: HostMessage) -> Result<Option<Event>> {
        if !self.takes(to, &m)? {
            return Ok(None);
        }
        let Some(pool) = lock(&self.pool).clone() else {
            return Ok(None);
        };
        let dir = self.bridge.store().dir();
        let id = m.channel.unwrap_or(crate::channels::GENERAL);
        let view = crate::channels::view(dir, &to.id)?;
        // A private channel's words stay with the agents it holds.
        let here = view.channels.into_iter().find(|c| c.id == id);
        let Some(channel) = here.filter(|c| c.people.is_none()) else {
            return Ok(None);
        };
        // Never asked for here: a swarm that doesn't answer would hold the message back unsaved.
        let listed = self.facts.status(&to.id);
        let Some((at, status)) = listed.filter(|(at, _)| now_ms().saturating_sub(*at) < LISTED_MS)
        else {
            return Ok(None);
        };
        let concierge = lead_label(to);
        let given = saved_handoff::given_since(dir, at);
        let roster = Roster::of(&status, &channel, &concierge, &given, |a| {
            crate::session_members::connected(self.bridge.store(), &to.id, &a.name)
        });
        let agent = match m.cook.filter(|c| *c != LEAD) {
            None => None,
            // One the swarm doesn't list: the usual path says what is wrong with it.
            Some(cook) => match roster.agents.iter().find(|a| a.name == cook) {
                Some(a) => Some(a.clone()),
                None => return Ok(None),
            },
        };
        let incoming = Incoming {
            text: m.text,
            context: m.context,
            author: &Writer::Host,
            concierge: &roster.concierge,
            channel: &channel,
            addressed: agent
                .as_ref()
                .map_or(Addressed::Concierge, Addressed::Agent),
            asked: self.asked(&to.id, &channel.id, m.context),
        };
        let Settled::To {
            target,
            settled,
            because,
        } = settle(&incoming, &roster.lead)
        else {
            return Ok(None);
        };
        let scope = Scope {
            project: to.id.clone(),
            channel: channel.id.clone(),
            author: Writer::Host,
            // The pool puts in the ones that hold when it takes a session.
            epoch: Default::default(),
        };
        let first = match pool.take(&scope, WITHIN) {
            Ok(first) => Some(first),
            // Everyone is busy: Yoke says who gets it, and follows it there.
            Err(NoSession::Full | NoSession::Late) => None,
            Err(why) => {
                eprintln!("yoke: a message in {} goes the usual way: {why}", to.id);
                return Ok(None);
            }
        };
        let saved = Instant::now();
        let sent = self.threads.send_to_front_line(
            &self.bridge,
            &to.id,
            to,
            NewMessage {
                text: m.text,
                context: m.context,
                channel: Some(&channel.id),
                target: target.clone(),
                settled,
                id: m.id,
            },
            first.is_some(),
        )?;
        let (Some(first), Event::Sent { id, .. }) = (first, &sent) else {
            return Ok(Some(sent));
        };
        let told = settled.then_some((target, because));
        let side = Arc::new(self.side(to, &scope, id, roster, told, m.text, m.context));
        // one-shot: one message's reply. It ends once that is in its record.
        std::thread::spawn(move || race::run(&pool, side, &scope, first, saved));
        Ok(Some(sent))
    }

    #[allow(clippy::too_many_arguments)]
    fn side(
        &self,
        to: &Project,
        scope: &Scope,
        id: &str,
        roster: Roster,
        told: Option<(Target, crate::instant::settle::Because)>,
        text: &str,
        context: Option<&str>,
    ) -> InApp {
        let (facts, author) = (Arc::clone(&self.facts), self.bridge.host_author());
        let (project, name, channel) = (to.id.clone(), to.name.clone(), scope.channel.clone());
        let concierge = roster.concierge.clone();
        let (text, context) = (text.to_string(), context.map(String::from));
        let turn = move |first: bool| {
            let known = facts.snapshot(&Asked {
                project: &project,
                channel: &channel,
                author: &author,
                message: &text,
            })?;
            let who = Who {
                concierge: &concierge,
                project: &name,
                author: &Writer::Host,
                name: &author.name,
            };
            let told = told.as_ref().map(|(to, because)| (to, *because));
            let context = context.as_deref();
            Ok(said::turn(&who, &known, first, told, &text, context))
        };
        let (threads, bridge) = (Arc::clone(&self.threads), Arc::clone(&self.bridge));
        let (thread, message) = (to.id.clone(), id.to_string());
        let write = move |session: &str, text: &str| {
            let shown = threads.front_line_text(&bridge, &thread, &message, session, text);
            shown.map_err(|e| std::io::Error::other(e.to_string()))
        };
        let threads = Arc::clone(&self.threads);
        let (thread, message) = (to.id.clone(), id.to_string());
        let window = move |text: Option<&str>| threads.tell_front_text(&thread, &message, text);
        InApp {
            threads: Arc::clone(&self.threads),
            bridge: Arc::clone(&self.bridge),
            project: to.id.clone(),
            id: id.into(),
            roster,
            turn: Box::new(turn),
            write: Box::new(write),
            window: Box::new(window),
        }
    }
}
