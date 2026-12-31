//! Human availability and durable, single-attempt iMessage copies of Yoke feedback.
use crate::addressed::Names;
use crate::bots::{self, ChatKind, ChatList, SendFailure};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::chat::{Event, Role, Threads};
use crate::presence_media::Media;
use crate::shared_item_link::message_url;
use crate::store;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Here,
    Away,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Destination {
    pub id: String,
    pub name: String,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Attempt {
    Pending,
    Attempted,
    Sent,
    Uncertain,
    Failed,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Job {
    id: String,
    /// Queued before the host's account name was known: it may be an agent's alone.
    #[serde(default)]
    host_unknown: bool,
    project: String,
    name: String,
    index: usize,
    key: String,
    at: u64,
    dismissed: bool,
    parts: Vec<Attempt>,
    error: Option<String>,
    /// "Responding here", for the host's iMessage while they're Here: the one text that goes
    /// while Here, and only then.
    #[serde(default)]
    here: bool,
    /// It answers the host's iMessage: it goes whole, and only while Yoke routes this project's.
    #[serde(default)]
    imessage: bool,
    /// For a "Responding here": its iMessage has its final answer. Until then the job is kept,
    /// however many updates come after, as the record that the answer stays in Yoke.
    #[serde(default)]
    answered: bool,
}
impl Job {
    /// What this copies, while its thread still has it and, for a note of Yoke's, it still holds.
    fn feedback<'a>(&self, events: &'a [Event], names: &Names) -> Option<Feedback<'a>> {
        let routed = self.here || self.imessage;
        feedback(
            &self.project,
            events,
            events.get(self.index)?,
            names,
            routed,
        )
        .filter(|f| f.key == self.key)
    }
    fn pending(&self) -> bool {
        !self.dismissed && (self.parts.is_empty() || self.parts.contains(&Attempt::Pending))
    }
    /// Part `part` may or may not have arrived: it and every part not yet sent
    /// are held, so nothing more of this update goes out on its own.
    fn hold(&mut self, part: usize) {
        let mut held = false;
        for (i, p) in self.parts.iter_mut().enumerate() {
            if i == part {
                *p = Attempt::Uncertain;
            } else if *p == Attempt::Pending {
                *p = Attempt::Uncertain;
                held = true;
            }
        }
        let rest = if held {
            ", so it held the rest of that update"
        } else {
            ""
        };
        self.error = Some(format!(
            "Yoke couldn't confirm an iMessage copy{rest}. Check iMessage; your next reply in Yoke clears this."
        ));
    }
    /// Whether no part of this has gone or may have gone.
    fn nothing_sent(&self) -> bool {
        (self.parts.iter()).all(|p| matches!(p, Attempt::Pending | Attempt::Failed))
    }
    fn finished(&self) -> bool {
        self.dismissed || (!self.parts.is_empty() && self.parts.iter().all(|p| *p == Attempt::Sent))
    }
}
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Cursor {
    rows: usize,
    bytes: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Saved {
    mode: Mode,
    automatic: bool,
    auto_after_minutes: u32,
    recipient: Option<Destination>,
    plow_home: Option<String>,
    began: u64,
    human_at: u64,
    /// When it last turned Away (milliseconds since the epoch): the host's message sent in Yoke
    /// after this brings it back Here.
    #[serde(default)]
    away_since: u64,
    cursors: BTreeMap<String, Cursor>,
    jobs: Vec<Job>,
    problem: Option<String>,
}
impl Saved {
    fn new(now: u64) -> Self {
        Self {
            mode: Mode::Here,
            automatic: false,
            auto_after_minutes: 10,
            recipient: None,
            plow_home: None,
            began: now,
            human_at: now,
            away_since: 0,
            cursors: BTreeMap::new(),
            jobs: Vec::new(),
            problem: None,
        }
    }
    fn acknowledge(&mut self, at: u64) {
        self.human_at = self.human_at.max(at);
        for job in &mut self.jobs {
            if job.at <= at {
                job.dismissed = true;
            }
        }
        if self.automatic {
            self.mode = Mode::Here;
            self.automatic = false;
        }
    }
    /// Drops what waits to go only because Yoke routes its project's iMessages, once it doesn't
    /// (`routed` is the project the setting names, if it is on): a "Responding here", and an
    /// answer to the host's iMessage, which otherwise stays in Yoke.
    fn unroute(&mut self, routed: Option<&str>) {
        for job in &mut self.jobs {
            let only_routed = job.here || job.imessage;
            if only_routed && job.pending() && routed != Some(job.project.as_str()) {
                job.dismissed = true;
            }
        }
    }
}
#[derive(Debug, Clone, Serialize)]
pub struct Snapshot {
    pub mode: Mode,
    pub automatic: bool,
    pub auto_after_minutes: u32,
    pub recipient: Option<Destination>,
    pub pending: usize,
    pub problem: Option<String>,
    pub last_delivery: Option<String>,
    pub stopped: bool,
    pub can_retry: bool,
    /// Yoke routes the Concierge's answers by where the host wrote (`imessage_inbound::setting`).
    pub routing: bool,
}
fn snapshot(s: &Saved, stopped: bool) -> Snapshot {
    let unresolved = s.jobs.iter().rev().find(|j| {
        !j.dismissed
            && j.parts
                .iter()
                .any(|p| matches!(p, Attempt::Attempted | Attempt::Uncertain | Attempt::Failed))
    });
    Snapshot {
        mode: s.mode, automatic: s.automatic, auto_after_minutes: s.auto_after_minutes,
        recipient: s.recipient.clone(), pending: s.jobs.iter().filter(|j| j.pending() && !j.here).count(),
        problem: s.problem.clone().or_else(|| unresolved.and_then(|j| j.error.clone()).or_else(|| unresolved.map(|_| "An iMessage copy could not be confirmed. Check iMessage before sending again.".into()))),
        last_delivery: s.jobs.iter().rev().find(|j| !j.here && !j.parts.is_empty() && j.parts.iter().all(|p| *p == Attempt::Sent)).map(|j| format!("Sent an update from {} to iMessage.", j.name)),
        stopped,
        can_retry: s.jobs.iter().any(|j| !j.dismissed && j.parts.contains(&Attempt::Failed)),
        routing: false,
    }
}

pub struct Presence {
    dir: PathBuf,
    edit_guard: Mutex<()>,
    running: AtomicBool,
    /// Whether the last tick couldn't look for updates; the window shows it.
    unobserved: AtomicBool,
}
impl Presence {
    fn snapshot(&self, s: &Saved, stopped: bool) -> Snapshot {
        Snapshot {
            routing: crate::imessage_inbound::setting(&self.dir).is_some(),
            ..snapshot(s, stopped)
        }
    }
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            edit_guard: Mutex::new(()),
            running: AtomicBool::new(false),
            unobserved: AtomicBool::new(false),
        }
    }
    fn persist(&self, state: &Saved) -> Result<()> {
        let path = self.dir.join("presence.json");
        store::write_json(&path, state)?;
        File::open(&path)?.sync_all()?;
        File::open(&self.dir)?.sync_all()?;
        Ok(())
    }
    fn edit<T>(&self, now: u64, change: impl FnOnce(&mut Saved) -> Result<T>) -> Result<T> {
        let _guard = self.edit_guard.lock().unwrap_or_else(|e| e.into_inner());
        fs::create_dir_all(&self.dir)?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = options.open(self.dir.join("presence.lock"))?;
        lock.lock()?;
        let loaded = store::read_json::<Saved>(&self.dir.join("presence.json"))?;
        let fresh = loaded.is_none();
        let mut state = loaded.unwrap_or_else(|| Saved::new(now));
        let old = state.clone();
        // Saved Away before it said since when: Away from now on, so old messages don't end it.
        // After `old`, so the stamp is saved and holds still from then on.
        if state.mode == Mode::Away && state.away_since == 0 {
            state.away_since = now;
        }
        let value = change(&mut state)?;
        if fresh || state != old {
            self.audit(&old, &state, now)?;
            self.persist(&state)?;
        }
        Ok(value)
    }

    fn audit(&self, old: &Saved, new: &Saved, now: u64) -> Result<()> {
        let mut entries = Vec::new();
        if (
            old.mode,
            old.automatic,
            old.auto_after_minutes,
            &old.recipient,
        ) != (
            new.mode,
            new.automatic,
            new.auto_after_minutes,
            &new.recipient,
        ) {
            entries.push(serde_json::json!({"at":now,"kind":"routing_change_requested","mode":new.mode,"automatic":new.automatic,"auto_after_minutes":new.auto_after_minutes,"recipient":new.recipient}));
        }
        for job in &new.jobs {
            let before = old.jobs.iter().find(|j| j.id == job.id);
            if before.is_none_or(|j| j.parts != job.parts || j.dismissed != job.dismissed) {
                entries.push(serde_json::json!({"at":now,"kind":"copy_transition_requested","id":job.id,"project":job.project,"parts":job.parts,"dismissed":job.dismissed}));
            }
        }
        if entries.is_empty() {
            return Ok(());
        }
        let mut options = OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(self.dir.join("presence-actions.jsonl"))?;
        for entry in entries {
            file.write_all(
                serde_json::to_string(&entry)
                    .map_err(std::io::Error::other)?
                    .as_bytes(),
            )?;
            file.write_all(b"\n")?;
        }
        file.sync_all()?;
        Ok(())
    }

    pub fn state(&self, now: u64, stopped: bool) -> Result<Snapshot> {
        let mut snap = self.edit(now, |s| Ok(self.snapshot(s, stopped)))?;
        // While stopped nothing ticks, so an old failure says nothing about now.
        if snap.problem.is_none() && !stopped && self.unobserved.load(Ordering::SeqCst) {
            snap.problem =
                Some("Yoke couldn't check for new updates. The app log has the details.".into());
        }
        Ok(snap)
    }
    pub fn set(&self, mode: Mode, now: u64, stopped: bool) -> Result<Snapshot> {
        self.edit(now, |s| {
            if mode == Mode::Away && s.recipient.is_none() {
                return Err(BridgeError::Invalid(
                    "Choose your private iMessage chat first.".into(),
                ));
            }
            if mode == Mode::Here {
                s.acknowledge(now);
            } else {
                // Each press of Away counts, even when already Away: a message read after it but
                // sent before it doesn't undo the press.
                s.away_since = now;
            }
            s.mode = mode;
            s.automatic = false;
            Ok(self.snapshot(s, stopped))
        })
    }
    pub fn destinations(b: &KitchenBridge) -> Result<Vec<Destination>> {
        match bots::chat_list(b)? {
            ChatList::Ready { chats } => Ok(chats
                .into_iter()
                .filter(|c| c.kind == ChatKind::OwnLine)
                .map(|c| Destination {
                    id: c.uid,
                    name: c.name,
                })
                .collect()),
            ChatList::NoPlow => Err(BridgeError::Invalid(
                "Install and connect Plow on this Mac to use iMessage.".into(),
            )),
            ChatList::SignedOut { .. } => Err(BridgeError::Invalid(
                "Connect this Mac's Plow line before choosing your iMessage chat.".into(),
            )),
        }
    }
    pub fn configure(
        &self,
        b: &KitchenBridge,
        chat: Option<String>,
        minutes: u32,
        now: u64,
        stopped: bool,
    ) -> Result<Snapshot> {
        if ![0, 5, 10, 30].contains(&minutes) {
            return Err(BridgeError::Invalid(
                "Choose Never, 5, 10 or 30 minutes.".into(),
            ));
        }
        let recipient = match chat {
            Some(id) => Some(
                Self::destinations(b)?
                    .into_iter()
                    .find(|d| d.id == id)
                    .ok_or_else(|| {
                        BridgeError::Invalid(
                            "Choose a private iMessage chat with this Mac's Plow line.".into(),
                        )
                    })?,
            ),
            None => None,
        };
        let home = bots::load(b.store())?.plow_home;
        self.edit(now, |s| {
            s.recipient = recipient;
            s.plow_home = home;
            s.auto_after_minutes = minutes;
            if s.recipient.is_none() {
                s.mode = Mode::Here;
                s.automatic = false;
            }
            Ok(self.snapshot(s, stopped))
        })
    }
    pub fn retry(&self, now: u64, stopped: bool) -> Result<Snapshot> {
        self.edit(now, |s| {
            for job in s.jobs.iter_mut().filter(|j| !j.dismissed) {
                for part in &mut job.parts {
                    if *part == Attempt::Failed {
                        *part = Attempt::Pending;
                    }
                }
                if job.pending() {
                    job.error = None;
                }
            }
            Ok(self.snapshot(s, stopped))
        })
    }
    fn observe(&self, b: &KitchenBridge, threads: &Threads, now: u64) -> Result<()> {
        let projects = b.store().load_projects()?.unwrap_or_default();
        let routed = routed_project(&self.dir);
        self.edit(now, |s| {
            s.problem = None;
            s.unroute(routed.as_deref());
            let ids: HashSet<_> = projects.iter().map(|p| p.id.as_str()).collect();
            s.cursors.retain(|id, _| ids.contains(id.as_str()));
            for job in &mut s.jobs {
                if !ids.contains(job.project.as_str()) {
                    job.dismissed = true;
                }
            }
            for p in &projects {
                let path = self.dir.join("threads").join(format!("{}.jsonl", p.id));
                let bytes = match fs::metadata(&path) {
                    Ok(m) => m.len(),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
                    Err(_) => {
                        s.problem = Some(format!("Yoke couldn't read updates for {}.", p.name));
                        continue;
                    }
                };
                let again = crate::auth::standing() != crate::auth::Standing::NotYet
                    && (s.jobs.iter())
                        .any(|j| j.project == p.id && j.host_unknown && !j.finished());
                if !again && s.cursors.get(&p.id).is_some_and(|c| c.bytes == bytes) {
                    continue;
                }
                let events = match threads.load(&p.id) {
                    Ok(e) => e,
                    Err(_) => {
                        s.problem = Some(format!("Yoke couldn't read updates for {}.", p.name));
                        continue;
                    }
                };
                let names = Names::load(b, &p.id);
                let cursor = s.cursors.get(&p.id).map_or(0, |c| c.rows);
                let routes = routed.as_deref() == Some(p.id.as_str());
                if cursor <= events.len() {
                    for (index, event) in events.iter().enumerate().skip(cursor) {
                        if let Some(at) = host_response(event) {
                            if at >= s.began && at > s.human_at {
                                s.acknowledge(at.min(now));
                            }
                            // The host wrote in Yoke after going Away, whoever set it: they're
                            // here. Setting Away again undoes it.
                            if s.mode == Mode::Away && at > s.away_since {
                                s.mode = Mode::Here;
                                s.automatic = false;
                            }
                        }
                        if let Event::Reply {
                            id, is_final: true, ..
                        } = event
                        {
                            let key = format!("{HERE_KEY}{id}");
                            for j in s
                                .jobs
                                .iter_mut()
                                .filter(|j| j.project == p.id && j.key == key)
                            {
                                j.answered = true;
                            }
                        }
                        if let Some(feedback) = feedback(&p.id, &events, event, &names, routes) {
                            let here = feedback.key.starts_with(HERE_KEY);
                            // "Responding here" only while Here, and with a link to give: Away
                            // answers in iMessage instead.
                            let linked = || message_url(&p.id, feedback.message).is_some();
                            if here && !(s.mode == Mode::Here && linked()) {
                                continue;
                            }
                            let imessage = routes && answers_imessage(&events, event);
                            // While routing, an answer is decided as it arrives, so no Away
                            // later sends one that belongs in Yoke: an answer to what the host
                            // wrote in Yoke, or to their iMessage while they're Here or once
                            // told "Responding here".
                            if routes && feedback.key.starts_with("reply:") {
                                let told_here = |j: &Job| {
                                    j.project == p.id
                                        && j.key.strip_prefix(HERE_KEY) == Some(feedback.message)
                                };
                                if !imessage || s.mode == Mode::Here || s.jobs.iter().any(told_here)
                                {
                                    continue;
                                }
                            }
                            if feedback.at >= s.began
                                && feedback.at > s.human_at
                                && !s
                                    .jobs
                                    .iter()
                                    .any(|j| j.project == p.id && j.key == feedback.key)
                            {
                                s.jobs.push(Job {
                                    id: store::new_id(),
                                    host_unknown: names.host_unknown(),
                                    project: p.id.clone(),
                                    name: p.name.clone(),
                                    index,
                                    key: feedback.key,
                                    at: feedback.at.min(now),
                                    dismissed: false,
                                    parts: Vec::new(),
                                    error: None,
                                    here,
                                    imessage,
                                    answered: false,
                                });
                            }
                        }
                    }
                    // What has been said since can settle a note, and the host's name can show a
                    // message was an agent's alone: it's then no reason to text the person, or to
                    // go Away.
                    let open = |j: &&mut Job| j.project == p.id && !j.finished();
                    for job in s.jobs.iter_mut().filter(open) {
                        let known_now =
                            job.host_unknown && !names.host_unknown() && job.nothing_sent();
                        job.dismissed |= (known_now || job.key.starts_with(NOTE_KEY))
                            && job.feedback(&events, &names).is_none();
                        job.host_unknown &= names.host_unknown();
                    }
                } else {
                    s.problem = Some(format!(
                        "{}'s chat history changed; old updates were not sent again.",
                        p.name
                    ));
                }
                s.cursors.insert(
                    p.id.clone(),
                    Cursor {
                        rows: events.len(),
                        bytes,
                    },
                );
            }
            if s.mode == Mode::Here && s.recipient.is_some() && s.auto_after_minutes > 0 {
                if let Some(first) = (s.jobs.iter().filter(|j| j.pending() && !j.here))
                    .map(|j| j.at)
                    .min()
                {
                    if now.saturating_sub(first.max(s.human_at))
                        >= u64::from(s.auto_after_minutes) * 60_000
                    {
                        s.mode = Mode::Away;
                        s.automatic = true;
                        s.away_since = now;
                    }
                }
            }
            let prunable = |j: &Job| j.finished() && !(j.here && !j.answered);
            let mut done = s.jobs.iter().filter(|j| prunable(j)).count();
            s.jobs.retain(|j| {
                if prunable(j) && done > 100 {
                    done -= 1;
                    false
                } else {
                    true
                }
            });
            Ok(())
        })
    }
    fn fail(&self, id: &str, message: &str, now: u64) -> Result<()> {
        self.edit(now, |s| {
            if let Some(job) = s.jobs.iter_mut().find(|j| j.id == id) {
                if job.parts.is_empty() {
                    job.parts.push(Attempt::Failed);
                }
                for p in &mut job.parts {
                    if *p == Attempt::Pending {
                        *p = Attempt::Failed;
                    }
                }
                job.error = Some(message.into());
            }
            Ok(())
        })
    }
    /// Two or more updates nothing has been tried for yet go as one iMessage that names each
    /// of them, instead of one message per update. Their screenshots stay in Yoke. Returns
    /// whether a digest was tried.
    fn digest(
        &self,
        b: &KitchenBridge,
        threads: &Threads,
        now: u64,
        allowed: &impl Fn() -> bool,
    ) -> Result<bool> {
        // An answer to the host's iMessage goes whole.
        let untouched = |j: &Job| {
            j.pending() && !j.imessage && !j.here && j.parts.iter().all(|p| *p == Attempt::Pending)
        };
        let chosen = self.edit(now, |s| {
            if s.mode != Mode::Away || !allowed() {
                return Ok(None);
            }
            // A note of Yoke's own is a text of its own, sent before the updates after it.
            let jobs: Vec<Job> = (s.jobs.iter().filter(|j| untouched(j)))
                .take_while(|j| !j.key.starts_with(NOTE_KEY))
                .cloned()
                .collect();
            Ok(s.recipient
                .clone()
                .filter(|_| jobs.len() >= 2)
                .map(|dest| (dest, jobs, s.plow_home.clone())))
        })?;
        let Some((dest, jobs, home)) = chosen else {
            return Ok(false);
        };
        if bots::load(b.store())?.plow_home != home {
            return Ok(false);
        }
        let plow = bots::owner_line(b, &dest.id)?;
        let mut loaded: BTreeMap<String, (Vec<Event>, Names)> = BTreeMap::new();
        let mut lines = Vec::new();
        let mut included = Vec::new();
        for job in &jobs {
            if !loaded.contains_key(&job.project) {
                let Ok(events) = threads.load(&job.project) else {
                    continue;
                };
                let names = Names::load(b, &job.project);
                loaded.insert(job.project.clone(), (events, names));
            }
            let (events, names) = &loaded[&job.project];
            let Some(item) = job.feedback(events, names) else {
                continue;
            };
            let Ok(media) = Media::from_markdown(&self.dir, &copy_text(&item.text)) else {
                continue;
            };
            let mut line = format!(
                "• {}: {}",
                job.name,
                in_brief(&media.text, asks(&item.text), !media.files.is_empty())
            );
            match media.files.len() {
                0 => {}
                1 => line.push_str(" (1 screenshot in Yoke)"),
                n => line.push_str(&format!(" ({n} screenshots in Yoke)")),
            }
            if let Some(link) = message_url(&job.project, item.message) {
                line.push_str(&format!("\n{link}"));
            }
            lines.push(line);
            included.push(job.id.clone());
        }
        // One update left is sent whole, with its screenshots, by the ordinary path.
        if included.len() < 2 {
            return Ok(false);
        }
        let more = lines.len().saturating_sub(DIGEST_LINES);
        lines.truncate(DIGEST_LINES);
        if more > 0 {
            lines.push(format!("…and {more} more in Yoke"));
        }
        let text = format!(
            "{} updates while you were away · Yoke\n{}",
            included.len(),
            lines.join("\n")
        );
        let marked = std::cell::RefCell::new(Vec::<String>::new());
        let result = plow.notify_files(&dest.id, &text, &[], || {
            self.edit(now, |s| {
                if !allowed()
                    || s.mode != Mode::Away
                    || s.recipient.as_ref() != Some(&dest)
                    || s.plow_home != home
                {
                    return Ok(false);
                }
                let mut ids = marked.borrow_mut();
                for j in s.jobs.iter_mut() {
                    if included.contains(&j.id) && untouched(j) {
                        j.parts = vec![Attempt::Attempted];
                        ids.push(j.id.clone());
                    }
                }
                Ok(!ids.is_empty())
            })
        });
        let ids = marked.into_inner();
        let each = |f: &dyn Fn(&mut Job)| {
            self.edit(now, |s| {
                for j in s.jobs.iter_mut().filter(|j| ids.contains(&j.id)) {
                    f(j);
                }
                Ok(())
            })
        };
        match result {
            Ok(None) => return Ok(false),
            Ok(Some(true)) => each(&|j| j.parts = vec![Attempt::Sent])?,
            Ok(Some(false)) | Err(SendFailure::After(_)) => each(&|j| j.hold(0))?,
            // Nothing was marked or sent: the one-by-one path takes over and reports each update.
            Err(SendFailure::Before(e)) => return Err(e),
        }
        Ok(true)
    }

    pub fn tick(
        &self,
        b: &KitchenBridge,
        threads: &Threads,
        now: u64,
        allowed: &impl Fn() -> bool,
    ) -> Result<Snapshot> {
        if self.running.swap(true, Ordering::SeqCst) {
            return self.state(now, !allowed());
        }
        struct Running<'a>(&'a AtomicBool);
        impl Drop for Running<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _running = Running(&self.running);
        let observed = self.observe(b, threads, now);
        self.unobserved.store(observed.is_err(), Ordering::SeqCst);
        observed?;
        // A digest that can't be put together leaves the updates to the one-by-one path, which
        // reports a broken one on its own.
        match self.digest(b, threads, now, allowed) {
            Ok(true) => return self.state(now, !allowed()),
            Ok(false) => {}
            Err(e) => crate::applog::write(&format!(
                "Away digest not sent; sending updates one by one: {e}"
            )),
        }
        let chosen = self.edit(now, |s| {
            Ok(if allowed() {
                s.recipient.clone().and_then(|dest| {
                    s.jobs
                        .iter()
                        .find(|j| j.pending() && j.here == (s.mode == Mode::Here))
                        .cloned()
                        .map(|job| (dest, job, s.plow_home.clone()))
                })
            } else {
                None
            })
        })?;
        if let Some((dest, job, home)) = chosen {
            let outcome = (|| -> Result<()> {
                if bots::load(b.store())?.plow_home != home {
                    return Err(BridgeError::Invalid(
                        "Plow's line changed. Choose your private chat again.".into(),
                    ));
                }
                let plow = bots::owner_line(b, &dest.id)?;
                let events = threads.load(&job.project)?;
                let names = Names::load(b, &job.project);
                let Some(item) = job.feedback(&events, &names) else {
                    // Queued by a version of Yoke that copied it, and nothing the person needs now.
                    let still_there = match events.get(job.index) {
                        Some(Event::Posted { id, .. }) => job.key == format!("post:{id}"),
                        Some(Event::Reply { id, file, .. }) => {
                            job.key == format!("reply:{id}:{file}")
                        }
                        Some(Event::AgentChat { id, .. }) => job.key == format!("{NOTE_KEY}{id}"),
                        _ => false,
                    };
                    if still_there {
                        return self.edit(now, |s| {
                            for j in s.jobs.iter_mut().filter(|j| j.id == job.id) {
                                j.dismissed = true;
                            }
                            Ok(())
                        });
                    }
                    return Err(BridgeError::Invalid(
                        "This update is no longer in the saved chat.".into(),
                    ));
                };
                let link = message_url(&job.project, item.message);
                // A "Responding here" is only its link; any other ends with its link.
                let (words, link) = match link {
                    Some(link) if job.here => (format!("Responding here: {link}"), None),
                    link => (copy_text(&item.text), link),
                };
                let media = Media::from_markdown(&self.dir, &words)?;
                let parts = media.files.len().div_ceil(4).max(1);
                self.edit(now, |s| {
                    if let Some(j) = s.jobs.iter_mut().find(|j| j.id == job.id) {
                        // Untouched parts are re-laid: a retry after a failure that came
                        // before the screenshots were counted holds one placeholder part.
                        if j.parts.iter().all(|p| *p == Attempt::Pending) {
                            j.parts = vec![Attempt::Pending; parts];
                        }
                    }
                    Ok(())
                })?;
                for part in 0..parts {
                    let pending = self.edit(now, |s| {
                        Ok(s.jobs
                            .iter()
                            .find(|j| j.id == job.id && !j.dismissed)
                            .is_some_and(|j| j.parts.get(part) == Some(&Attempt::Pending)))
                    })?;
                    if !pending {
                        continue;
                    }
                    let files = &media.files[(part * 4).min(media.files.len())
                        ..((part + 1) * 4).min(media.files.len())];
                    let from = sender(&job.name);
                    let text = if part == 0 && job.here {
                        media.text.clone()
                    } else if part == 0 {
                        format!("{from}\n{}", media.text)
                    } else {
                        format!("{from} — more screenshots ({}/{parts})", part + 1)
                    };
                    // Last of all, after every screenshot, so it is what the person sees to tap.
                    let text = match &link {
                        Some(link) if part + 1 == parts => {
                            format!("{}\n\n{link}", text.trim_end())
                        }
                        _ => text,
                    };
                    let result = plow.notify_files(&dest.id, &text, files, || {
                        self.edit(now, |s| {
                            if !allowed()
                                || (s.mode == Mode::Here) != job.here
                                || s.recipient.as_ref() != Some(&dest)
                                || s.plow_home != home
                            {
                                return Ok(false);
                            }
                            // Routing turned off since this was chosen: it no longer goes.
                            let routed = routed_project(&self.dir);
                            if (job.here || job.imessage)
                                && routed.as_deref() != Some(job.project.as_str())
                            {
                                s.unroute(routed.as_deref());
                                return Ok(false);
                            }
                            let Some(j) =
                                s.jobs.iter_mut().find(|j| j.id == job.id && !j.dismissed)
                            else {
                                return Ok(false);
                            };
                            if j.parts.get(part) != Some(&Attempt::Pending) {
                                return Ok(false);
                            }
                            j.parts[part] = Attempt::Attempted;
                            Ok(true)
                        })
                    });
                    match result {
                        Ok(None) => break,
                        Ok(Some(confirmed)) => {
                            self.edit(now, |s| {
                                if let Some(j) = s.jobs.iter_mut().find(|j| j.id == job.id) {
                                    if confirmed {
                                        j.parts[part] = Attempt::Sent;
                                    } else {
                                        j.hold(part);
                                    }
                                }
                                Ok(())
                            })?;
                            if !confirmed {
                                break;
                            }
                        }
                        Err(SendFailure::Before(_)) => {
                            self.fail(&job.id, "The iMessage copy was not sent. Check Plow's setup, then try again.", now)?;
                            break;
                        }
                        Err(SendFailure::After(_)) => {
                            self.edit(now, |s| {
                                if let Some(j) = s.jobs.iter_mut().find(|j| j.id == job.id) {
                                    j.hold(part);
                                }
                                Ok(())
                            })?;
                            break;
                        }
                    }
                }
                Ok(())
            })();
            if outcome.is_err() {
                self.fail(&job.id, "Yoke couldn't complete the iMessage copy. Check Plow and iMessage before trying again.", now)?;
            }
        }
        self.state(now, !allowed())
    }
}

/// Updates a digest names one by one; the rest are counted.
const DIGEST_LINES: usize = 20;

/// The most characters each half of a digest line takes.
const BRIEF_CHARS: usize = 240;

/// Who an Away copy says it is from. A project called Yoke isn't named twice.
fn sender(project: &str) -> String {
    if project == "Yoke" {
        project.into()
    } else {
        format!("{project} · Yoke")
    }
}

/// `text` cut to `max` characters, after a whole word where it has one.
fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let cut: String = text.chars().take(max - 1).collect();
    let end = cut.rfind(' ').unwrap_or(cut.len());
    format!("{}…", cut[..end].trim_end_matches([',', ';', ':', ' ']))
}

/// A message as one line of a digest: what it is about, in its own opening words, then what it
/// asks of the person when it needs them (`asks`). `pictures`: it has screenshots.
fn in_brief(text: &str, asks: bool, pictures: bool) -> String {
    if let Some(body) = text.strip_suffix(DISPUTED) {
        return format!("{} {DISPUTED}", in_brief(body, asks, pictures));
    }
    static RE: OnceLock<[Regex; 3]> = OnceLock::new();
    let [please, note, reply] = RE.get_or_init(|| {
        [r"(?i)\bplease\b", r"(?i)\bplease note\b", r"(?i)^reply\b"]
            .map(|p| Regex::new(p).expect("valid"))
    });
    let requests = |s: &str| {
        reply.is_match(s) || please.is_match(&note.replace_all(s, "")) || asks_unmarked(s)
    };
    let said = sentences(text);
    let Some(first) = said.first() else {
        return if pictures {
            "(a screenshot)".into()
        } else {
            "Open Yoke to read this message.".into()
        };
    };
    let mut about = first.clone();
    let mut rest = &said[1..];
    // "Done." or "Got it." says nothing without the sentence after it.
    if about.chars().count() < 40 && !requests(&about) {
        if let Some((next, after)) = rest.split_first() {
            about = format!("{about} {next}");
            rest = after;
        }
    }
    let line = clip(&about, BRIEF_CHARS);
    if !asks {
        return line;
    }
    // Judged on what is left after the cut, so an ask that was cut off is still said, and so is a
    // sentence skipped on the way to the ask.
    let mut cut_off = requests(&about) && !requests(&line);
    let (line, after) = if requests(&line) {
        (line, rest)
    } else if let Some(i) = rest.iter().position(|s| requests(s)) {
        let ask = clip(&rest[i], BRIEF_CHARS);
        cut_off |= i > 0 || !requests(&ask);
        (format!("{line} {ask}"), &rest[i + 1..])
    } else {
        return format!("{line} It needs you: open Yoke.");
    };
    // Anything else may be asked too, whatever its words. "Reply A to approve" only says how to
    // answer what was asked.
    if cut_off || after.iter().any(|s| !reply.is_match(s)) {
        format!("{line} There's more: open Yoke.")
    } else {
        line
    }
}

/// The sentences of a message's prose, without Markdown, code blocks, quotes, tables or message
/// ids. A heading or a list item ends its sentence.
fn sentences(text: &str) -> Vec<String> {
    static RE: OnceLock<[Regex; 5]> = OnceLock::new();
    let [image, link, emphasis, message, item] = RE.get_or_init(|| {
        [
            r"!\[[^\]\n]*\]\([^)\n]*\)|\[Image data omitted from text\]",
            r"\[([^\]\n]+)\]\([^)\s]+\)",
            r"(^|[\s(])[*_]([^\s*_][^*_\n]*)[*_]($|[^\w*])",
            r"\bmsg[-_][0-9A-Za-z]{20,}\b",
            r"^(?:[-*+]|\d+[.)]|#{1,6})\s+",
        ]
        .map(|p| Regex::new(p).expect("valid"))
    });
    let plain = |line: &str| {
        let line = image.replace_all(line, "");
        let line = link.replace_all(&line, "$1").replace("**", "");
        let line = emphasis.replace_all(&line, "$1$2$3").replace('`', "");
        message
            .replace_all(&line, "an earlier message")
            .into_owned()
    };
    let mut blocks = vec![String::new()];
    let mut fence: Option<&str> = None;
    for line in text.lines().map(str::trim) {
        if let Some(mark) = ["```", "~~~"].into_iter().find(|m| line.starts_with(m)) {
            match fence {
                None => fence = Some(mark),
                Some(open) if open == mark => fence = None,
                _ => {}
            }
            blocks.push(String::new());
            continue;
        }
        if fence.is_some() {
            continue;
        }
        let rule = line.len() > 2 && line.chars().all(|c| "-*_".contains(c));
        if line.is_empty() || line.starts_with(['>', '|']) || rule {
            blocks.push(String::new());
            continue;
        }
        let body = item.replace(line, "");
        if body.len() < line.len() {
            blocks.push(String::new());
        }
        let block = blocks.last_mut().expect("starts with one");
        block.push(' ');
        block.push_str(&plain(&body));
        if line.starts_with('#') {
            blocks.push(String::new());
        }
    }
    blocks.iter().flat_map(|b| split_sentences(b)).collect()
}

fn split_sentences(block: &str) -> Vec<String> {
    let chars: Vec<char> = block.trim().chars().collect();
    let mut out = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        i += 1;
        let wide = matches!(c, '。' | '！' | '？');
        if !wide && !matches!(c, '.' | '!' | '?' | '؟') {
            continue;
        }
        let stop = i - 1;
        let word_start = (chars[start..stop].iter())
            .rposition(|c| c.is_whitespace())
            .map_or(start, |p| start + p + 1);
        while i < chars.len() && "\"'”’)]".contains(chars[i]) {
            i += 1;
        }
        // "F. Revoke the link" and "e.g. Safari" go on.
        let word: String = chars[word_start..stop].iter().collect();
        let opens = chars[start..word_start].iter().all(|c| c.is_whitespace());
        let label = c == '.'
            && ((opens && word.chars().count() == 1)
                || matches!(word.trim_start_matches('('), "e.g" | "i.e" | "vs"));
        let next = chars[i..].iter().find(|c| !c.is_whitespace());
        let goes_on =
            next.is_some_and(|n| !wide && (label || !chars[i].is_whitespace() || n.is_lowercase()));
        if !goes_on {
            out.push(chars[start..i].iter().collect::<String>());
            start = i;
        }
    }
    out.push(chars[start..].iter().collect());
    out.into_iter()
        .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
        .filter(|s| s.chars().any(char::is_alphanumeric))
        .map(|s| {
            let bare = s.trim_end_matches([':', ',', ';', '-', '—', ' ']);
            if bare.ends_with(['.', '!', '?', '؟', '。', '！', '？', '…', '"', '”', ')']) {
                bare.into()
            } else {
                format!("{bare}.")
            }
        })
        .collect()
}

struct Feedback<'a> {
    key: String,
    at: u64,
    /// The message to open to read this and answer it: the one a reply or a note is about, or a
    /// post itself.
    message: &'a str,
    text: Cow<'a, str>,
}
/// What the key of a note of Yoke's own starts with.
const NOTE_KEY: &str = "note:";
/// What the key of a "Responding here" for the host's iMessage starts with.
const HERE_KEY: &str = "here:";

/// The project whose answers Yoke routes by where the host wrote, while that setting is on.
fn routed_project(dir: &Path) -> Option<String> {
    crate::imessage_inbound::setting(dir).map(|s| s.project)
}
/// The host's own iMessage brought into the thread. Not Yoke's note about one, nor what the host
/// wrote in Yoke that quotes one: those stay with the host too, but they didn't come by iMessage.
fn host_imessage(e: &Event) -> bool {
    matches!(e, Event::Sent { author, text, .. } if author.role == Role::Host
        && text.starts_with(crate::chat::IMESSAGE_MARK)
        && !text.starts_with(crate::chat::IMESSAGE_QUOTED))
}
/// Whether `e` is an agent's answer to one of the host's iMessages.
fn answers_imessage(events: &[Event], e: &Event) -> bool {
    matches!(e, Event::Reply { id, .. } if events.iter().any(
        |x| matches!(x, Event::Sent { id: m, .. } if m == id && host_imessage(x)),
    ))
}
fn host_response(e: &Event) -> Option<u64> {
    // The host's iMessage brought into the thread isn't them writing in Yoke; their message that
    // quotes one is.
    if host_imessage(e) {
        return None;
    }
    match e {
        Event::Sent { at, author, .. } if author.role == Role::Host => Some(*at),
        Event::Bot {
            id,
            at,
            role,
            author,
            ..
        } if role == "me"
            && author.role == Role::Host
            && !id.starts_with(crate::audit::PLOW_HANDOFF) =>
        {
            Some(*at)
        }
        _ => None,
    }
}
/// A reply holding this says the message it answers was room conversation, not for the agent.
pub(crate) const ROOM_MARKER: &str = "<!-- yoke:room-conversation -->";
/// A message holding this asks the person something, wherever it stands, as `needsAnswer` in
/// src/thread.ts decides.
pub(crate) const NEEDS_ANSWER_MARKER: &str = "<!-- yoke:needs-answer -->";
/// Whether a message holds two people's asks that need one reading, as `readingMarker` in
/// src/readingLogic.ts decides.
fn needs_one_reading(text: &str) -> bool {
    prose(text).lines().any(|line| {
        line.trim()
            .strip_prefix("<!--")
            .and_then(|l| l.trim_start().strip_prefix("yoke:one-reading"))
            .is_some_and(|l| !l.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    })
}
/// Whether a message asks a question outside code and quotes, for an ask its agent didn't mark, as
/// `asksUnmarked` in src/attention.ts decides (test-fixtures/unasked-posts.json).
fn asks_unmarked(text: &str) -> bool {
    static RE: OnceLock<[Regex; 2]> = OnceLock::new();
    let [quotation, question] = RE.get_or_init(|| {
        [r#""[^"]*"|“[^“”]*”"#, r"[？؟]|\?(?:$|[^\p{L}\p{N}])"]
            .map(|p| Regex::new(p).expect("valid"))
    });
    prose(text)
        .lines()
        .map(str::trim)
        .any(|line| !line.starts_with('>') && question.is_match(&quotation.replace_all(line, "")))
}
/// Whether an agent's message asks the person it is to something, marked as an ask or not.
pub(crate) fn asks_a_question(text: &str) -> bool {
    has_marker(text, NEEDS_ANSWER_MARKER) || needs_one_reading(text) || asks_unmarked(text)
}
/// Whether a message needs something from the person, as `itemsIn` in src/attention.ts decides.
fn asks(text: &str) -> bool {
    let (quiet, urgent, _) = feedback_markers(text);
    !quiet
        && (urgent
            || has_marker(text, NEEDS_ANSWER_MARKER)
            || needs_one_reading(text)
            || asks_unmarked(text))
}

/// Ends a copy whose message a reviewer objected to and couldn't correct.
const DISPUTED: &str = "A reviewer disputes this: check it in Yoke.";

/// What an Away copy says: the message's own words, without Yoke's markers or its review status.
/// What a review found that the person should know is said plainly. A marker quoted in a code
/// block stays.
fn copy_text(text: &str) -> String {
    static REVIEW: OnceLock<Regex> = OnceLock::new();
    let review = REVIEW.get_or_init(|| {
        Regex::new(
            r"\A(?:(_Reviewer objected: [^\n]*_)|A reviewer flagged this reply as urgent\.)(?:\s+|\z)",
        )
        .expect("valid")
    });
    let words = crate::sparkle::words_said(text);
    let mut out = review.replace(&words, "").into_owned();
    if let Some(found) = review.captures(&words) {
        out = match (out.is_empty(), found.get(1).is_some()) {
            (true, true) => "A reviewer disputes an earlier message: check it in Yoke.".into(),
            (true, false) => "A reviewer marked an earlier message urgent.".into(),
            (false, true) => format!("{out}\n\n{DISPUTED}"),
            (false, false) => out,
        };
    }
    // It follows the original an edit replaced, which is left out.
    let unlisted = crate::reply_review::CHECKLIST_NOT_UPDATED;
    if text.trim_end().ends_with(unlisted) && !out.ends_with(unlisted) {
        out = format!("{out}\n\n{unlisted}");
    }
    if out != text.trim() {
        // A dropped marker's line keeps its indent.
        out = (out.split('\n'))
            .map(|l| if l.trim().is_empty() { "" } else { l })
            .collect::<Vec<_>>()
            .join("\n");
        while out.contains("\n\n\n") {
            out = out.replace("\n\n\n", "\n\n");
        }
    }
    out
}

/// Whether `request` is one agent's request to another, not the host's own message to one.
fn between_agents(events: &[Event], request: &str) -> bool {
    events
        .iter()
        .any(|e| matches!(e, Event::AgentChat { id, from, .. } if id == request && !from.person))
}

/// Whether `e` only says that one agent's request to another wasn't delivered, may not have been, or
/// isn't known to be picked up: the agents settle that themselves.
fn agents_request_note(events: &[Event], e: &Event) -> bool {
    let request = match e {
        Event::Posted { file, .. } => crate::chat::uncertain_request(file),
        Event::AgentChat {
            id,
            reply_to: Some(about),
            file: None,
            ..
        } if id.starts_with("not-delivered-") || crate::chat::is_pickup_note(id) => {
            Some(about.as_str())
        }
        _ => None,
    };
    request.is_some_and(|request| between_agents(events, request))
}

/// Whether `marker` stands on a line of its own outside code, as `hasMarker` in src/thread.ts
/// decides: a review notice may come before it, and a marker quoted in code is only an example.
pub(crate) fn has_marker(text: &str, marker: &str) -> bool {
    prose(text).lines().any(|line| line.trim() == marker)
}

/// `text` with each code block and span replaced by the word "code".
fn prose(text: &str) -> String {
    let mut prose = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let rest = &text[i..];
        if let Some(fence) = ["```", "~~~"].into_iter().find(|f| rest.starts_with(f)) {
            // A fenced block runs to the next fence, or to the end when it never closes.
            i += rest[3..].find(fence).map_or(rest.len(), |end| end + 6);
            prose.push_str("code");
            continue;
        }
        if let Some(span) = rest.strip_prefix('`') {
            if let Some(end) = span
                .find(['`', '\n'])
                .filter(|&e| span[e..].starts_with('`'))
            {
                i += end + 2;
                prose.push_str("code");
                continue;
            }
        }
        let c = rest.chars().next().unwrap_or_default();
        prose.push(c);
        i += c.len_utf8().max(1);
    }
    prose
}

/// Whether a message asks something of another agent, which settles it without the person.
fn asks_an_agent(text: &str, names: &Names) -> bool {
    // Joiners hold some scripts' names together and split none.
    let words = prose(&copy_text(text)).replace(['\u{200C}', '\u{200D}'], "");
    let said: Vec<&str> = (words.lines())
        .filter(|l| !l.trim_start().starts_with('>'))
        .collect();
    asks(text) && names.speaks_to_agent(&said.join("\n"))
}

/// What of `e` may go to iMessage. `routed`: Yoke routes this project's iMessages.
fn feedback<'a>(
    project: &str,
    events: &[Event],
    e: &'a Event,
    names: &Names,
    routed: bool,
) -> Option<Feedback<'a>> {
    let (quiet, urgent, to_person) = match e {
        Event::Reply { text, .. } | Event::Posted { text, .. } => {
            let (quiet, urgent, _) = feedback_markers(text);
            let to_person = !copy_text(text).is_empty() && !asks_an_agent(text, names);
            (quiet, urgent, to_person)
        }
        _ => (false, false, true),
    };
    let unconfirmed =
        matches!(e, Event::Posted { file, .. } if crate::chat::is_unconfirmed_file(file));
    if quiet || !to_person || unconfirmed || agents_request_note(events, e) {
        return None;
    }
    let host_request = |id: &str| {
        events.iter().any(|x| matches!(x, Event::Sent { id: request, author, .. } if request == id && author.role == Role::Host))
    };
    let found = match e {
        // What an agent posts unasked is copied only when it needs the person, as `itemsIn` in
        // src/attention.ts decides for this Mac's banners.
        Event::Posted { id, at, text, .. } if asks(text) => Some(Feedback { key: format!("post:{id}"), at: *at, message: id, text: text.into() }),
        Event::Sent { id, at, .. } if routed && host_imessage(e) => Some(Feedback { key: format!("{HERE_KEY}{id}"), at: *at, message: id, text: "".into() }),
        Event::AgentChat { id, at, reply_to, .. } => {
            let text = crate::chat::phone_text(project, events, e)?;
            Some(Feedback { key: format!("{NOTE_KEY}{id}"), at: *at, message: reply_to.as_deref().unwrap_or(id), text: text.into() })
        }
        Event::Reply { id, file, at, text, .. } if host_request(id) && (urgent || has_marker(text, NEEDS_ANSWER_MARKER) || !has_marker(text, ROOM_MARKER)) => Some(Feedback { key: format!("reply:{id}:{file}"), at: *at, message: id, text: text.into() }),
        Event::Bot { id, at, role, text, .. } if role == "bot" && !id.starts_with(crate::audit::PLOW_HANDOFF) && events.iter().any(|x| matches!(x, Event::Bot { id: request, role, author, .. } if request == id && role == "me" && author.role == Role::Host)) => Some(Feedback { key: format!("bot:{id}:{at}"), at: *at, message: id, text: text.into() }),
        _ => None,
    };
    // The host's iMessage, what answers it and Yoke's notes about it are never copied to Plow, but
    // for what routing sends the host: "Responding here", and the answer itself. Asked last, only
    // of what would be copied: it reads the whole thread.
    found.filter(|_| {
        routed && (host_imessage(e) || answers_imessage(events, e))
            || !crate::chat::host_only(e, &crate::chat::private_ids(events))
    })
}

/// What agents read from `~/.yoke/presence.json`: whether the person is Here (Yoke alone reaches
/// them) or Away (Yoke also copies agent feedback to their iMessage), and whether the timer chose it.
/// `merges` are the [`merge_key`]s of the invited Owners whose PRs follow the host's merge
/// threshold now, left out when there are none; [`merge_script`] says yes only once [`dated`].
/// `resting` is the folders on that Mac that get no background work, for `resting_here`.
pub fn for_agents<'a>(
    s: &Snapshot,
    merges: &BTreeSet<String>,
    resting: impl IntoIterator<Item = &'a str>,
) -> String {
    let mut json = serde_json::json!({"mode": s.mode, "automatic": s.automatic});
    if !merges.is_empty() {
        json["owner_merges"] = serde_json::json!(merges);
    }
    let resting: Vec<&str> = resting.into_iter().collect();
    if !resting.is_empty() {
        json["resting"] = resting.into();
    }
    json.to_string()
}

/// Whether [`for_agents`] put anyone in `json`.
pub fn names_owners(json: &str) -> bool {
    json.contains(r#""owner_merges":"#)
}

/// [`for_agents`]'s `json` with `at`, the time on the agents' Mac just before the Owners in it were
/// read; unchanged when it names none.
pub fn dated(json: &str, at: u64) -> String {
    match serde_json::from_str::<serde_json::Value>(json) {
        Ok(mut v) if v.get("owner_merges").is_some() => {
            v["owner_merges_at"] = at.into();
            v.to_string()
        }
        _ => json.to_string(),
    }
}

/// Names `member` of `project` in the presence file without giving either id to the agents' Macs.
pub fn merge_key(project: &str, member: &str) -> String {
    crate::asks::hash(&["owner merges", project, member])
}

/// How old the answer in the presence file may be for [`merge_read`], counted from its
/// `owner_merges_at`. Shorter than `AGENT_STALE_SECS`: a late write only makes a merge wait, while
/// an old answer could name someone who is no longer an Owner.
pub const MERGE_STALE_SECS: u64 = 60;

/// What an agent runs right before it merges a PR an invited Owner asked for. Short, since a typed
/// line carries it too; the script is [`merge_script`]'s, and with none there it never says yes.
pub fn merge_read(key: &str) -> String {
    format!("sh ~/.yoke/may-merge {key}")
}

/// The script behind [`merge_read`]: `yes` only for a presence file that names the key it is given
/// in an answer dated within `MERGE_STALE_SECS`, and `no` for anything else. The date is this Mac's
/// own, taken before the answer was read, so the file's own time, which a late write renews, says
/// nothing here.
pub fn merge_script() -> String {
    format!(
        r#"f=~/.yoke/presence.json; at=$(sed -n 's/.*"owner_merges_at":\([0-9]*\).*/\1/p' "$f" 2>/dev/null) && case $at in ''|*[!0-9]*) false;; esac && a=$(( $(date +%s) - at )) && [ "$a" -ge -5 ] && [ "$a" -le {MERGE_STALE_SECS} ] && grep -qF "\"${{1:?key}}\"" "$f" && echo yes || echo no
"#
    )
}

/// How old `~/.yoke/presence.json` may be before agents stop trusting it: Yoke rewrites it every
/// `AGENT_REFRESH`, so an older one means Yoke quit, the Mac slept, everything is stopped or the
/// writes are failing, and agents take it as Here.
pub const AGENT_STALE_SECS: u64 = 120;

/// What an agent runs to learn Here or Away: it prints `away` only for a presence file that says
/// so and was written within `AGENT_STALE_SECS`, and `here` for anything else (missing, unknown
/// or stale), so a stale Away never makes an agent count on an iMessage copy. The age is the
/// file's own modification time on the agent's Mac, which the write there sets, so the two Macs'
/// clocks never have to agree; and it needs only `sh`, `stat` (GNU's or BSD's) and `grep`.
pub fn agent_read() -> String {
    format!(
        r#"{} && grep -q '"mode":"away"' "$f" && echo away || echo here"#,
        fresh_file()
    )
}

/// Shell that names the presence file `$f` and succeeds only when it is fresh.
fn fresh_file() -> String {
    format!(
        r#"f=~/.yoke/presence.json; m=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f" 2>/dev/null) && case $m in ''|*[!0-9]*) false;; esac && a=$(( $(date +%s) - m )) && [ "$a" -ge -5 ] && [ "$a" -le {AGENT_STALE_SECS} ]"#
    )
}

/// Shell that succeeds only when a fresh presence file says the current folder gets no background
/// work. `-ef` compares the folders themselves, so either may be spelled through a link.
pub fn resting_here() -> String {
    format!(
        r#"{} && [ -n "$(jq -r '.resting[]?' "$f" 2>/dev/null | while IFS= read -r r; do [ ! "$r" -ef . ] || echo y; done)" ]"#,
        fresh_file()
    )
}

/// How long a Mac whose presence file couldn't be written waits before Yoke tries it again, so
/// one asleep Mac doesn't cost an SSH timeout every tick.
pub const AGENT_RETRY: std::time::Duration = std::time::Duration::from_secs(60);
/// How often an unchanged presence file is written again: its modification time is the heartbeat
/// agents check against `AGENT_STALE_SECS`, so a live Yoke never looks stale, even with one
/// failed write and its `AGENT_RETRY` inside the window.
pub const AGENT_REFRESH: std::time::Duration = std::time::Duration::from_secs(30);

/// Keeps each agent Mac's presence file in step with Here/Away, writing only what changed.
#[derive(Default)]
pub struct AgentCopies {
    written: Mutex<BTreeMap<String, (String, std::time::Instant)>>,
    failed: Mutex<BTreeMap<String, std::time::Instant>>,
}

impl AgentCopies {
    /// Writes what `json` gives for each host whose file doesn't already hold it, or last got it
    /// `AGENT_REFRESH` ago, and answers how each write went. `write` returns what it left there,
    /// which can be newer than that. A host that failed is left alone for
    /// `AGENT_RETRY` from when its write gave up, then tried after the others, so it never holds
    /// them up. Nothing more is tried once `go` says no (global Stop).
    pub fn publish<'a>(
        &self,
        json: impl Fn(&str) -> String,
        hosts: impl IntoIterator<Item = &'a str>,
        clock: impl Fn() -> std::time::Instant,
        go: impl Fn() -> bool,
        write: impl Fn(&str, &str) -> Result<String>,
    ) -> Vec<(String, Result<()>)> {
        let mut written = self.written.lock().unwrap_or_else(|e| e.into_inner());
        let mut failed = self.failed.lock().unwrap_or_else(|e| e.into_inner());
        let hosts: std::collections::BTreeSet<&str> = hosts.into_iter().collect();
        written.retain(|h, _| hosts.contains(h.as_str()));
        failed.retain(|h, _| hosts.contains(h.as_str()));
        let now = clock();
        let mut due: Vec<(&str, String)> = hosts
            .into_iter()
            .map(|h| (h, json(h)))
            .filter(|(h, json)| {
                !written
                    .get(*h)
                    .is_some_and(|(w, at)| w == json && now.duration_since(*at) < AGENT_REFRESH)
            })
            .filter(|(h, _)| {
                !failed
                    .get(*h)
                    .is_some_and(|at| now.duration_since(*at) < AGENT_RETRY)
            })
            .collect();
        due.sort_by_key(|(h, _)| failed.contains_key(*h));
        let mut outcomes = Vec::new();
        for (host, json) in due {
            if !go() {
                break;
            }
            let outcome = write(host, &json);
            match &outcome {
                Ok(left) => {
                    failed.remove(host);
                    written.insert(host.to_string(), (left.clone(), now));
                }
                Err(_) => {
                    failed.insert(host.to_string(), clock());
                }
            }
            outcomes.push((host.to_string(), outcome.map(drop)));
        }
        outcomes
    }
}

/// How often the background loop ticks presence.
pub const TICK_EVERY: std::time::Duration = std::time::Duration::from_secs(5);

/// Ticks presence on its own thread, so Away copies and automatic Away don't wait on a window
/// that is hidden or napping. Halts on the global stop within a tick and starts again on Resume.
pub struct PresenceLoop {
    tick: Box<dyn Fn() + Send + Sync>,
    every: std::time::Duration,
    /// Bumped by every halt and resume: a loop runs only while it holds the current one, so a
    /// tick that outlived its halt never ticks beside the next loop.
    generation: std::sync::atomic::AtomicU64,
    /// The generation the last loop started for, so one generation never runs two.
    started_for: std::sync::atomic::AtomicU64,
    halted: AtomicBool,
    loops: Mutex<Vec<std::thread::JoinHandle<()>>>,
    me: std::sync::Weak<Self>,
}

impl PresenceLoop {
    pub fn new(
        every: std::time::Duration,
        tick: impl Fn() + Send + Sync + 'static,
    ) -> std::sync::Arc<Self> {
        std::sync::Arc::new_cyclic(|me| Self {
            tick: Box::new(tick),
            every,
            generation: std::sync::atomic::AtomicU64::new(0),
            started_for: std::sync::atomic::AtomicU64::new(u64::MAX),
            halted: AtomicBool::new(false),
            loops: Mutex::new(Vec::new()),
            me: me.clone(),
        })
    }

    /// Start ticking, unless halted or a loop already started since the last halt or resume.
    pub fn start(&self) {
        let Some(me) = self.me.upgrade() else { return };
        let mut loops = self.loops.lock().unwrap_or_else(|e| e.into_inner());
        let mine = self.generation.load(Ordering::SeqCst);
        if self.halted.load(Ordering::SeqCst)
            || self.started_for.swap(mine, Ordering::SeqCst) == mine
        {
            return;
        }
        loops.retain(|t| !t.is_finished());
        loops.push(crate::stop::spawn("presence", move || me.run(mine)));
    }

    fn current(&self, mine: u64) -> bool {
        self.generation.load(Ordering::SeqCst) == mine
    }

    fn run(&self, mine: u64) {
        let step = std::time::Duration::from_millis(50).min(self.every);
        let mut panicking = false;
        while self.current(mine) {
            let tick = std::panic::AssertUnwindSafe(|| (self.tick)());
            let panicked = std::panic::catch_unwind(tick).is_err();
            // Logged once per run of panics, not every tick.
            if panicked && !panicking {
                crate::applog::write("Here/Away: a presence tick panicked; trying again each tick");
            }
            panicking = panicked;
            let until = std::time::Instant::now() + self.every;
            while std::time::Instant::now() < until && self.current(mine) {
                std::thread::sleep(step);
            }
        }
    }
}

impl crate::stop::Halt for PresenceLoop {
    fn halt(&self) {
        let _loops = self.loops.lock().unwrap_or_else(|e| e.into_inner());
        self.halted.store(true, Ordering::SeqCst);
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// Waits for the halted loop to end; one that doesn't in time ends after its tick.
    fn settle(&self) {
        crate::stop::wait_ended(&self.loops, crate::stop::SETTLE_LIMIT);
    }

    fn resume(&self) {
        {
            let _loops = self.loops.lock().unwrap_or_else(|e| e.into_inner());
            self.halted.store(false, Ordering::SeqCst);
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
        self.start();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_room_conversation_reply_is_never_copied_even_after_a_review_notice() {
        let ev = |v: serde_json::Value| serde_json::from_value::<Event>(v).unwrap();
        let sent = ev(
            serde_json::json!({"type":"sent","id":"m1","at":1,"text":"hi","to":"p","label":"P"}),
        );
        let reply = |text: &str| {
            ev(
                serde_json::json!({"type":"reply","id":"m1","at":2,"file":"m1.md","seq":null,"is_final":true,"text":text}),
            )
        };
        let copied = |text: &str| {
            let r = reply(text);
            feedback(
                "p",
                &[sent.clone(), r.clone()],
                &r,
                &Names::default(),
                false,
            )
            .is_some()
        };
        let marker = "<!-- yoke:room-conversation -->";
        assert!(!copied(&format!("{marker}\nnot for me")));
        assert!(!copied(&format!(
            "_Unreviewed: reply review is paused._\n\n{marker}\nnot for me"
        )));
        assert!(!copied(&format!(
            "_Unreviewed: its reviewer is unavailable._\n\n  {marker}  \nnot for me"
        )));
        // A marker an agent quotes in code is an example, not the marker.
        assert!(copied(&format!("Start with:\n\n```\n{marker}\n```")));
        assert!(copied(&format!(
            "Start with `{marker}` when it isn't for you."
        )));
        assert!(copied(&format!("~~~\n{marker}\n~~~")));
        // A fence that never closes runs to the end, as in src/thread.ts.
        assert!(copied(&format!("```\n{marker}")));
        // Inline code can't span a line break, so the marker on the next line still counts.
        assert!(!copied(&format!("a ` that never closes\n{marker}")));
        assert!(copied("Done."));
        // An ask still needs the person after a notice and the marker; one quoted in code doesn't.
        let ask = "<!-- yoke:needs-answer -->";
        assert!(copied(&format!(
            "_Unreviewed: reply review is paused._\n\n{marker}\n{ask}\nCan I ship it?"
        )));
        assert!(!copied(&format!(
            "{marker}\nMark an ask with:\n\n```\n{ask}\n```"
        )));
    }

    #[test]
    fn plows_answer_is_copied_when_the_host_asked_and_not_when_a_guest_did() {
        let line = |role: &str, asker: &str| -> Event {
            serde_json::from_value(serde_json::json!({
                "type": "bot", "id": "b1", "at": 2, "alias": "plow", "role": role,
                "from": "Plow", "text": "Done.", "author": {"role": asker},
            }))
            .unwrap()
        };
        for (asker, copied) in [("host", true), ("guest", false)] {
            let events = [line("me", asker), line("bot", "host")];
            let answer = feedback("p", &events, &events[1], &Names::default(), false);
            assert_eq!(
                answer.map(|f| f.message),
                copied.then_some("b1"),
                "{asker}: its link opens the exchange"
            );
        }
    }

    fn failures(outcomes: Vec<(String, Result<()>)>) -> Vec<String> {
        outcomes
            .into_iter()
            .filter(|(_, r)| r.is_err())
            .map(|(h, _)| h)
            .collect()
    }

    #[test]
    fn a_live_yoke_never_looks_stale_even_after_one_failed_write() {
        // With one Mac that can't be reached: due a tick late, the write fails after its whole
        // timeout, the retry waits out its back-off, is taken a tick late too and takes its whole
        // timeout to land. Several Macs failing at once can take longer: the safe direction,
        // since a late file reads as Here.
        let t = crate::bridge::PRESENCE_TIMEOUT;
        let worst = TICK_EVERY + AGENT_REFRESH + t + AGENT_RETRY + TICK_EVERY + t;
        assert!(
            worst < std::time::Duration::from_secs(AGENT_STALE_SECS),
            "{worst:?}"
        );
        assert!(agent_read().contains(&format!("-le {AGENT_STALE_SECS} ")));
    }

    /// What `agent_read` prints with `file` (or none) as `~/.yoke/presence.json`, written
    /// `age` seconds ago.
    fn agent_reads(file: Option<&str>, age: i64) -> String {
        agent_reads_with(file, age, "/usr/bin:/bin")
    }

    fn agent_reads_with(file: Option<&str>, age: i64, path: &str) -> String {
        printed(&agent_read(), file, age, path)
    }

    /// What `command` prints, as an agent runs it, with `file` as in `agent_reads`.
    fn printed(command: &str, file: Option<&str>, age: i64, path: &str) -> String {
        let home = tempfile::tempdir().unwrap();
        if let Some(text) = file {
            let path = home.path().join(".yoke/presence.json");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, text).unwrap();
            let now = std::time::SystemTime::now();
            let at = if age >= 0 {
                now - std::time::Duration::from_secs(age as u64)
            } else {
                now + std::time::Duration::from_secs((-age) as u64)
            };
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(at)
                .unwrap();
        }
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(command)
            .env_clear()
            .env("HOME", home.path())
            .env("PATH", path)
            .output()
            .unwrap();
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    }

    #[test]
    fn an_agent_reads_away_only_from_a_fresh_file_and_here_from_anything_else() {
        let away = Some(r#"{"automatic":false,"mode":"away"}"#);
        assert_eq!(agent_reads(away, 0), "away");
        assert_eq!(agent_reads(away, 60), "away");
        // Stale: Yoke quit, the Mac slept, everything is stopped or the writes failed.
        assert_eq!(agent_reads(away, AGENT_STALE_SECS as i64 + 30), "here");
        // Written "in the future" by more than a moment: not trusted either.
        assert_eq!(agent_reads(away, -600), "here");
        // Missing, or anything but a fresh Away.
        assert_eq!(agent_reads(None, 0), "here");
        assert_eq!(
            agent_reads(Some(r#"{"automatic":false,"mode":"gone"}"#), 0),
            "here"
        );
        assert_eq!(agent_reads(Some("not json"), 0), "here");
        assert_eq!(agent_reads(Some(""), 0), "here");
        assert_eq!(
            agent_reads(Some(r#"{"automatic":true,"mode":"here"}"#), 0),
            "here"
        );
        // Exactly what Yoke writes reads as Away.
        let mut snap = snapshot(&Saved::new(0), false);
        snap.mode = Mode::Away;
        assert_eq!(
            agent_reads(Some(&for_agents(&snap, &BTreeSet::new(), [])), 0),
            "away"
        );
    }

    #[test]
    fn the_reader_works_with_gnus_stat_first_on_path_and_says_here_for_an_odd_one() {
        use std::os::unix::fs::PermissionsExt;
        let away = Some(r#"{"automatic":false,"mode":"away"}"#);
        let fake = |body: &str| {
            let bin = tempfile::tempdir().unwrap();
            let stat = bin.path().join("stat");
            std::fs::write(&stat, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&stat, std::fs::Permissions::from_mode(0o755)).unwrap();
            bin
        };
        // GNU: `-c %Y FILE` prints the time; `-f` reports on the file system and fails.
        let gnu = fake(
            r#"if [ "$1" = -c ]; then exec /usr/bin/stat -f %m "$3"; fi
echo "  File: \"$2\""; echo "    ID: 0 Namelen: 255 Type: apfs"; exit 1"#,
        );
        let path = format!("{}:/usr/bin:/bin", gnu.path().display());
        assert_eq!(agent_reads_with(away, 0, &path), "away");
        assert_eq!(
            agent_reads_with(away, AGENT_STALE_SECS as i64 + 30, &path),
            "here"
        );
        // A stat that answers with something other than a number: here, never an error.
        let odd = fake("echo soon");
        let path = format!("{}:/usr/bin:/bin", odd.path().display());
        assert_eq!(agent_reads_with(away, 0, &path), "here");
    }

    #[test]
    fn each_mac_gets_its_own_resting_folders_and_only_its_file_is_rewritten() {
        let snap = snapshot(&Saved::new(0), false);
        let copies = AgentCopies::default();
        let t0 = std::time::Instant::now();
        let round = |mini: &[&'static str]| -> Vec<(String, String)> {
            let writes = Mutex::new(Vec::new());
            copies.publish(
                |h| {
                    let rest = if h == "mini" { mini } else { &[] };
                    for_agents(&snap, &BTreeSet::new(), rest.iter().copied())
                },
                ["local", "mini"],
                || t0,
                || true,
                |h, j| {
                    writes.lock().unwrap().push((h.to_string(), j.to_string()));
                    Ok(j.to_string())
                },
            );
            writes.into_inner().unwrap()
        };
        let none = r#"{"automatic":false,"mode":"here"}"#.to_string();
        let resting = r#"{"automatic":false,"mode":"here","resting":["/p"]}"#.to_string();
        assert_eq!(
            round(&["/p"]),
            [("local".into(), none.clone()), ("mini".into(), resting)]
        );
        assert_eq!(round(&["/p"]), []);
        assert_eq!(round(&[]), [("mini".to_string(), none)]);
    }

    #[test]
    fn a_merge_is_a_yes_only_from_a_fresh_file_that_names_that_owner_of_that_project() {
        let snap = snapshot(&Saved::new(0), false);
        let key = merge_key("P", "kim");
        let owners = BTreeSet::from([key.clone(), merge_key("P", "lee")]);
        // The answer's age; the file itself was only just written.
        let aged = |age: i64| {
            let at = crate::chat::now_ms() as i64 / 1000 - age;
            dated(&for_agents(&snap, &owners, ["/p"]), at as u64)
        };
        let file = aged(0);
        assert!(!file.contains("kim"), "{file}");
        let read = |key: &str, file: Option<&str>| {
            let script = format!("set -- {key}\n{}", merge_script());
            printed(&script, file, 0, "/usr/bin:/bin")
        };
        assert_eq!(read(&key, Some(&file)), "yes");
        assert_eq!(read(&key, Some(&aged(40))), "yes");
        assert_eq!(read(&key, Some(&aged(MERGE_STALE_SECS as i64 + 5))), "no");
        assert_eq!(read(&key, Some(&aged(-600))), "no");
        for other in [merge_key("P", "sam"), merge_key("Q", "kim")] {
            assert_eq!(read(&other, Some(&file)), "no");
        }
        let undated = for_agents(&snap, &owners, ["/p"]);
        let none = for_agents(&snap, &BTreeSet::new(), []);
        assert!(names_owners(&file) && names_owners(&undated) && !names_owners(&none));
        for file in [Some(undated.as_str()), Some(none.as_str()), Some(""), None] {
            assert_eq!(read(&key, file), "no", "{file:?}");
        }
        // Here/Away still reads the same beside it.
        assert_eq!(agent_reads(Some(&file), 0), "here");
        // A live Yoke's answer is never too old: read again each `AGENT_REFRESH`.
        let late = TICK_EVERY + AGENT_REFRESH + crate::bridge::PRESENCE_TIMEOUT;
        assert!(late.as_secs() < MERGE_STALE_SECS);
    }

    #[test]
    fn agents_read_here_or_away_and_each_mac_is_written_only_when_it_changes() {
        let mut snap = snapshot(&Saved::new(0), false);
        assert_eq!(
            for_agents(&snap, &BTreeSet::new(), []),
            r#"{"automatic":false,"mode":"here"}"#
        );
        let copies = AgentCopies::default();
        let writes = Mutex::new(Vec::new());
        let write = |h: &str, j: &str| {
            writes.lock().unwrap().push((h.to_string(), j.to_string()));
            Ok(j.to_string())
        };
        let go = || true;
        let t0 = std::time::Instant::now();
        let here = for_agents(&snap, &BTreeSet::new(), []);
        assert_eq!(
            copies
                .publish(|_| here.clone(), ["local", "imac"], || t0, go, write)
                .len(),
            2
        );
        assert!(copies
            .publish(|_| here.clone(), ["imac", "local"], || t0, go, write)
            .is_empty());
        assert_eq!(
            writes.lock().unwrap().len(),
            2,
            "unchanged: nothing written again"
        );
        snap.mode = Mode::Away;
        snap.automatic = true;
        let away = for_agents(&snap, &BTreeSet::new(), []);
        assert_eq!(away, r#"{"automatic":true,"mode":"away"}"#);
        copies.publish(|_| away.clone(), ["local", "imac"], || t0, go, write);
        let w = writes.lock().unwrap().clone();
        assert_eq!(
            w[2..],
            [
                ("imac".into(), away.clone()),
                ("local".into(), away.clone())
            ]
        );
        // A Mac that leaves the projects and comes back is written again.
        copies.publish(|_| away.clone(), ["local"], || t0, go, write);
        copies.publish(|_| away.clone(), ["local", "imac"], || t0, go, write);
        assert_eq!(writes.lock().unwrap().last().unwrap().0, "imac");
        assert_eq!(writes.lock().unwrap().len(), 5);
        // An unchanged file is written again now and then, in case it was removed.
        let early = t0 + AGENT_REFRESH - std::time::Duration::from_millis(1);
        assert!(copies
            .publish(|_| away.clone(), ["local", "imac"], || early, go, write)
            .is_empty());
        let later = t0 + AGENT_REFRESH;
        assert_eq!(
            copies
                .publish(|_| away.clone(), ["local", "imac"], || later, go, write)
                .len(),
            2
        );
    }

    #[test]
    fn a_file_written_newer_than_it_was_asked_for_is_put_right_when_that_changes_back() {
        let copies = AgentCopies::default();
        let t0 = std::time::Instant::now();
        // Changed while the write was on its way, and back again before the next tick.
        let newer = |_: &str, _: &str| Ok("both".to_string());
        assert_eq!(
            copies
                .publish(|_| "kim".to_string(), ["a"], || t0, || true, newer)
                .len(),
            1
        );
        let as_asked = |_: &str, j: &str| Ok(j.to_string());
        assert_eq!(
            copies
                .publish(|_| "kim".to_string(), ["a"], || t0, || true, as_asked)
                .len(),
            1
        );
        assert!(copies
            .publish(|_| "kim".to_string(), ["a"], || t0, || true, as_asked)
            .is_empty());
    }

    #[test]
    fn what_agents_read_follows_the_settings_toggle() {
        let s = setup();
        let read = |now| for_agents(&s.presence.state(now, false).unwrap(), &BTreeSet::new(), []);
        assert_eq!(read(2_000), r#"{"automatic":false,"mode":"here"}"#);
        s.presence.set(Mode::Away, 3_000, false).unwrap();
        assert_eq!(read(4_000), r#"{"automatic":false,"mode":"away"}"#);
        s.presence.set(Mode::Here, 5_000, false).unwrap();
        assert_eq!(read(6_000), r#"{"automatic":false,"mode":"here"}"#);
    }

    #[test]
    fn a_mac_that_cant_be_written_waits_from_when_it_gave_up_and_then_goes_after_the_others() {
        let copies = AgentCopies::default();
        let t0 = std::time::Instant::now();
        let clock = std::cell::Cell::new(t0);
        let tries = Mutex::new(Vec::new());
        // Each write to the asleep Mac takes 8 seconds to give up.
        let write = |h: &str, j: &str| {
            tries.lock().unwrap().push(h.to_string());
            if h == "asleep" {
                clock.set(clock.get() + std::time::Duration::from_secs(8));
                Err(BridgeError::Failed("ssh: timed out".into()))
            } else {
                Ok(j.to_string())
            }
        };
        let now = || clock.get();
        let go = || true;
        let hosts = ["asleep", "local"];
        assert_eq!(
            failures(copies.publish(|_| "a".into(), hosts, now, go, write)),
            ["asleep"]
        );
        clock.set(t0 + AGENT_RETRY);
        assert!(failures(copies.publish(|_| "b".into(), hosts, now, go, write)).is_empty());
        assert_eq!(*tries.lock().unwrap(), ["asleep", "local", "local"]);
        // Its wait counts from when it gave up, not from when the tick began.
        clock.set(t0 + std::time::Duration::from_secs(8) + AGENT_RETRY);
        let outcomes = copies.publish(|_| "c".into(), ["asleep", "local", "mini"], now, go, write);
        let order: Vec<_> = outcomes.iter().map(|(h, _)| h.as_str()).collect();
        assert_eq!(order, ["local", "mini", "asleep"]);
    }

    #[test]
    fn stop_ends_the_writes_between_one_mac_and_the_next() {
        let copies = AgentCopies::default();
        let tries = Mutex::new(0);
        let write = |_: &str, j: &str| {
            *tries.lock().unwrap() += 1;
            Ok(j.to_string())
        };
        let go = || *tries.lock().unwrap() < 1;
        let t0 = std::time::Instant::now();
        let outcomes = copies.publish(|_| "a".into(), ["a", "b", "c"], || t0, go, write);
        assert_eq!(outcomes.len(), 1);
        // The Macs Stop cut off are written on the next tick after Resume.
        assert_eq!(
            copies
                .publish(|_| "a".into(), ["a", "b", "c"], || t0, || true, write)
                .len(),
            2
        );
    }

    use super::*;
    use crate::auth::Standing;
    use crate::bridge::tests::Rig;
    use crate::chat::Author;
    use crate::store::KitchenRef;
    use base64::Engine;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest-of-a-picture";

    /// A `plow` that lists one private chat with the owner and one group, and
    /// records each send's argv, stdin and attached files under `sends/N`.
    /// An `unknown` file makes a send end with Plow's outcome-unknown code; a
    /// `nolist` file makes listing chats fail.
    fn fake_plow(rig: &Rig) -> PathBuf {
        let d = rig.dir.path().join("plow-fake");
        fs::create_dir_all(d.join("sends")).unwrap();
        let line = r#"{"line":{"display_name":"Cedar","object":"line","uid":"lin_1"},"relationship":"self","type":"agent"}"#;
        let owner = r#"{"display_name":"Ada","role":"owner","type":"member","uid":"cpt_x"}"#;
        let other = r#"{"display_name":"Sam","role":"member","type":"member","uid":"cpt_y"}"#;
        let list = format!(
            r#"{{"chats":[{{"uid":"cht_me","display_name":null,"participants":[{line},{owner}]}},{{"uid":"cht_group","display_name":"Team","participants":[{line},{owner},{other}]}}]}}"#
        );
        let script = format!(
            r#"#!/bin/sh
d='{d}'
if [ "$1 $2" = "chat list" ] && [ -e "$d/nolist" ]; then echo 'plow is down' >&2; exit 1; fi
if [ "$1 $2" = "chat list" ]; then echo '{list}'; exit 0; fi
n=$(ls "$d/sends" | wc -l | tr -d ' ')
mkdir "$d/sends/$n"
printf '%s|' "$@" > "$d/sends/$n/argv"
cat > "$d/sends/$n/stdin"
i=0; prev=''
for a; do
  if [ "$prev" = "--file" ]; then cp "$a" "$d/sends/$n/file$i"; i=$((i+1)); fi
  prev="$a"
done
if [ -e "$d/unknown" ]; then exit 5; fi
if [ -e "$d/after-send" ]; then sh "$d/after-send"; fi
echo '{{"message":{{"uid":"msg_'$n'"}}}}'
"#,
            d = d.display()
        );
        let p = d.join("plow");
        fs::write(&p, script).unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        rig.bridge
            .set_tool("plow", Some(p.to_str().unwrap()))
            .unwrap();
        d
    }

    fn sends(d: &Path) -> Vec<(String, String)> {
        let mut out: Vec<_> = fs::read_dir(d.join("sends"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        out.sort();
        out.iter()
            .map(|s| {
                (
                    fs::read_to_string(s.join("argv")).unwrap(),
                    fs::read_to_string(s.join("stdin")).unwrap(),
                )
            })
            .collect()
    }

    struct Setup {
        rig: Rig,
        threads: Threads,
        presence: Presence,
        plow: PathBuf,
        project: String,
    }

    /// A project, the fake Plow, and presence first read at t=1000 with the
    /// private chat chosen and Auto-Away after 10 minutes.
    fn setup() -> Setup {
        crate::auth::tests::stand(Standing::SignedOut);
        let rig = Rig::new();
        let dir = rig.bridge.store().dir().to_path_buf();
        let project = rig
            .bridge
            .store()
            .add_project(
                "Yoke",
                "/y",
                KitchenRef {
                    host: "local".into(),
                    name: "yoke".into(),
                },
            )
            .unwrap()
            .id;
        let plow = fake_plow(&rig);
        let presence = Presence::new(dir.clone());
        presence.state(1_000, false).unwrap();
        presence
            .configure(&rig.bridge, Some("cht_me".into()), 10, 1_000, false)
            .unwrap();
        Setup {
            threads: Threads::new(&dir),
            rig,
            presence,
            plow,
            project,
        }
    }

    /// Appends `e` to the project's thread file, as the poller does.
    fn add(s: &Setup, e: &Event) {
        let dir = s.rig.bridge.store().dir().join("threads");
        fs::create_dir_all(&dir).unwrap();
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join(format!("{}.jsonl", s.project)))
            .unwrap();
        writeln!(f, "{}", serde_json::to_string(e).unwrap()).unwrap();
    }

    /// A post that needs the person, so Away copies it.
    fn post(s: &Setup, id: &str, at: u64, text: &str) {
        post_as_written(s, id, at, &format!("{NEEDS_ANSWER_MARKER}\n{text}"));
    }

    fn post_as_written(s: &Setup, id: &str, at: u64, text: &str) {
        let e = Event::Posted {
            id: id.into(),
            at,
            file: format!("{id}.md"),
            text: text.into(),
            by_concierge: false,
            answers: None,
        };
        add(s, &e);
    }

    fn host_says(s: &Setup, id: &str, at: u64) {
        let author = Author {
            role: Role::Host,
            ..Author::default()
        };
        let e = Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: id.into(),
            at,
            text: "ok".into(),
            to: s.project.clone(),
            label: String::new(),
            cook: None,
            context: None,
            author,
        };
        add(s, &e);
    }

    fn tick(s: &Setup, now: u64, allowed: bool) -> Snapshot {
        s.presence
            .tick(&s.rig.bridge, &s.threads, now, &|| allowed)
            .unwrap()
    }

    #[test]
    fn only_a_private_chat_with_the_owner_can_be_the_destination() {
        let s = setup();
        let ids: Vec<_> = Presence::destinations(&s.rig.bridge)
            .unwrap()
            .into_iter()
            .map(|d| d.id)
            .collect();
        assert_eq!(ids, ["cht_me"]);
        assert!(s
            .presence
            .configure(&s.rig.bridge, Some("cht_group".into()), 10, 2_000, false)
            .is_err());
        assert!(s
            .presence
            .configure(&s.rig.bridge, Some("cht_me".into()), 7, 2_000, false)
            .is_err());
    }

    #[test]
    fn here_keeps_feedback_in_yoke_and_away_copies_it_once_with_its_screenshot() {
        let s = setup();
        let img = base64::engine::general_purpose::STANDARD.encode(PNG);
        post(
            &s,
            "o1",
            2_000,
            &format!("Done, see:\n\n![shot](data:image/png;base64,{img})"),
        );
        assert_eq!(tick(&s, 3_000, true).pending, 1);
        assert!(sends(&s.plow).is_empty(), "Here sends nothing");

        s.presence.set(Mode::Away, 4_000, false).unwrap();
        // Choosing Away isn't a reply: the unanswered update goes now.
        let snap = tick(&s, 5_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(
            sent[0].0.starts_with("chat|send|cht_me|-|--file|"),
            "{}",
            sent[0].0
        );
        assert!(sent[0].1.starts_with("Yoke\nDone, see:"), "{}", sent[0].1);
        assert!(
            !sent[0].1.contains("base64"),
            "image data stays out of the text"
        );
        assert_eq!(fs::read(s.plow.join("sends/0/file0")).unwrap(), PNG);
        assert_eq!(snap.pending, 0);
        assert!(snap.last_delivery.is_some());

        tick(&s, 6_000, true);
        assert_eq!(sends(&s.plow).len(), 1, "never sent twice");
        let log =
            fs::read_to_string(s.rig.bridge.store().dir().join("presence-actions.jsonl")).unwrap();
        assert!(
            log.contains("routing_change_requested") && log.contains("copy_transition_requested"),
            "{log}"
        );
    }

    #[test]
    fn a_backlog_of_updates_goes_as_one_digest_naming_each() {
        let s = setup();
        let img = base64::engine::general_purpose::STANDARD.encode(PNG);
        post(&s, "o1", 2_000, "Shipped the login fix.");
        post(
            &s,
            "o2",
            2_100,
            &format!("Board redesign ready\n\n![a](data:image/png;base64,{img})\n![b](data:image/png;base64,{img})"),
        );
        post(&s, "o3", 2_200, "Which release should this go in?");
        assert_eq!(tick(&s, 3_000, true).pending, 3);
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        let snap = tick(&s, 5_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        let text = &sent[0].1;
        assert!(
            text.starts_with("3 updates while you were away · Yoke\n"),
            "{text}"
        );
        assert!(text.contains("• Yoke: Shipped the login fix."), "{text}");
        assert!(
            text.contains(
                "• Yoke: Board redesign ready. It needs you: open Yoke. (2 screenshots in Yoke)"
            ),
            "{text}"
        );
        assert!(
            text.contains("• Yoke: Which release should this go in?"),
            "{text}"
        );
        assert!(!sent[0].0.contains("--file"), "{}", sent[0].0);
        assert_eq!(snap.pending, 0);
        tick(&s, 6_000, true);
        assert_eq!(sends(&s.plow).len(), 1, "never sent again");
        // A later single update goes whole, as before.
        post(&s, "o4", 7_000, "One more thing.");
        tick(&s, 8_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 2);
        assert!(
            sent[1].1.starts_with("Yoke\nOne more thing."),
            "{}",
            sent[1].1
        );
    }

    #[test]
    fn away_texts_a_post_only_when_it_needs_the_person() {
        const MINUTE: u64 = 60_000;
        let s = setup();
        post_as_written(&s, "r1", MINUTE, "Merged the login fix.");
        // Routine posts wait on no one, so they don't turn Away on either.
        let snap = tick(&s, 20 * MINUTE, true);
        assert_eq!((snap.mode, snap.pending), (Mode::Here, 0));
        s.presence.set(Mode::Away, 21 * MINUTE, false).unwrap();
        tick(&s, 22 * MINUTE, true);
        assert!(sends(&s.plow).is_empty());

        for (i, (text, said)) in [
            ("<!-- yoke:needs-answer -->\nMerge it?", "Merge it?"),
            ("Should I publish it?", "Should I publish it?"),
        ]
        .into_iter()
        .enumerate()
        {
            let at = (23 + i as u64) * MINUTE;
            post_as_written(&s, &format!("n{i}"), at, text);
            tick(&s, at + 1, true);
            let sent = sends(&s.plow);
            assert_eq!(sent.len(), i + 1, "{sent:?}");
            assert_eq!(sent[i].1, format!("Yoke\n{said}"));
        }
    }

    #[test]
    fn away_texts_the_same_posts_the_mac_announces() {
        // src/attention.test.ts reads the same cases through the banner's own rule.
        #[derive(Deserialize)]
        struct Case {
            name: String,
            text: String,
            notifies: bool,
        }
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../test-fixtures/unasked-posts.json")).unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let post = Event::Posted {
                id: "p1".into(),
                at: 1,
                file: "p1.md".into(),
                text: case.text,
                by_concierge: true,
                answers: None,
            };
            let copied = feedback("p", &[], &post, &Names::default(), false).is_some();
            assert_eq!(copied, case.notifies, "{}", case.name);
        }
    }

    #[test]
    fn away_never_texts_what_one_agent_asks_another() {
        // src/attention.test.ts reads the same cases through the banner's own rule.
        #[derive(Deserialize)]
        struct Case {
            name: String,
            text: String,
            notifies: bool,
            host: Option<String>,
        }
        #[derive(Deserialize)]
        struct Fixture {
            host: String,
            leads: Vec<String>,
            agents: Vec<String>,
            cases: Vec<Case>,
        }
        let cases = include_str!("../../test-fixtures/agent-addressed-posts.json");
        let f: Fixture = serde_json::from_str(cases).unwrap();
        let mut wrong = Vec::new();
        for case in &f.cases {
            let names = Names::new(
                [case.host.as_ref().unwrap_or(&f.host).as_str()],
                f.leads.iter().map(String::as_str),
                f.agents.iter().map(String::as_str),
            );
            let post = Event::Posted {
                id: "p1".into(),
                at: 1,
                file: "p1.md".into(),
                text: case.text.clone(),
                by_concierge: true,
                answers: None,
            };
            let reply = Event::Reply {
                id: "m1".into(),
                at: 2,
                file: "m1.md".into(),
                seq: None,
                is_final: true,
                text: case.text.clone(),
                from: None,
            };
            let asked = serde_json::from_value::<Event>(serde_json::json!({
                "type": "sent", "id": "m1", "at": 1, "text": "hi", "to": "p", "label": "P",
            }))
            .unwrap();
            for e in [post, reply] {
                let events = [asked.clone(), e];
                if feedback("p", &events, &events[1], &names, false).is_some() != case.notifies {
                    wrong.push(&case.name);
                }
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn a_leads_question_for_another_project_s_lead_sends_no_away_text() {
        let s = setup();
        let store = s.rig.bridge.store();
        let mut projects = store.load_projects().unwrap().unwrap();
        projects[0].chief = "Dragon".into();
        store.save_projects(&projects).unwrap();
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        let ask = "I've held epic-4ofxh on the iMac. [C] Do you want Flint to hold them too?";
        post_as_written(&s, "o1", 2_000, &format!("For Dragon: {ask}"));
        assert_eq!(tick(&s, 3_000, true).pending, 0);
        assert!(sends(&s.plow).is_empty());
        // An agent here, by its own name, its shown name or a session's, and another project's lead.
        let store = s.rig.bridge.store();
        let me = crate::owners::Who {
            name: "Pat".into(),
            user_id: None,
        };
        crate::owners::hired(store, &s.project, "eng1", Some(me)).unwrap();
        crate::agents::set_alias(store, &s.project, "eng1", "Fern").unwrap();
        store::write_json(
            &store.dir().join("session-members.json"),
            &serde_json::json!({ &s.project: [{"name": "laptop", "by": "Pat", "at": 1}] }),
        )
        .unwrap();
        bots::set_alias(store, "grok", "cht_grok").unwrap();
        for (i, name) in ["eng1", "Fern", "laptop", "grok", "yoke"]
            .iter()
            .enumerate()
        {
            let text = format!("@{name} can you rebase #12?");
            post_as_written(&s, &format!("a{i}"), 3_100, &text);
            assert_eq!(tick(&s, 3_200, true).pending, 0, "{name}");
        }
        assert!(sends(&s.plow).is_empty());
        // The same question asked of no agent is the person's.
        post_as_written(&s, "o2", 4_000, ask);
        tick(&s, 5_000, true);
        assert_eq!(sends(&s.plow).len(), 1);
    }

    #[test]
    fn a_message_to_an_agent_and_the_host_is_texted_before_the_hosts_account_name_is_known() {
        let text = "@Dragon, @Quillon: should I ship #12?";
        let texted = |standing: Standing, text: &str| {
            let s = setup();
            crate::auth::tests::stand(standing);
            let store = s.rig.bridge.store();
            let mut projects = store.load_projects().unwrap().unwrap();
            projects[0].chief = "Dragon".into();
            store.save_projects(&projects).unwrap();
            s.presence.set(Mode::Away, 1_500, false).unwrap();
            post_as_written(&s, "o1", 2_000, text);
            tick(&s, 3_000, true);
            sends(&s.plow).len()
        };
        let host = || crate::auth::tests::someone("Quillon");
        assert_eq!(texted(Standing::NotYet, text), 1);
        let to_all = "@all-agents, @Quillon: should I ship #12?";
        assert_eq!(texted(Standing::NotYet, to_all), 1);
        assert_eq!(texted(host(), text), 1);
        // One to the agent alone is no one else's, once the host's name is known.
        let agents_only = "@Dragon: should I ship #12?";
        assert_eq!(texted(host(), agents_only), 0);
        // No account name is coming on a Mac that is signed out.
        assert_eq!(texted(Standing::SignedOut, agents_only), 0);
        assert_eq!(texted(Standing::SignedOut, text), 0);
    }

    #[test]
    fn what_was_queued_before_the_hosts_account_name_was_known_is_judged_again_once_it_is() {
        let later = |text: &str| {
            let s = setup();
            let store = s.rig.bridge.store();
            let mut projects = store.load_projects().unwrap().unwrap();
            projects[0].chief = "Dragon".into();
            store.save_projects(&projects).unwrap();
            crate::auth::tests::stand(Standing::NotYet);
            post_as_written(&s, "o1", 2_000, text);
            assert_eq!(tick(&s, 3_000, true).pending, 1);
            // Nothing more is said in the thread before Away could turn itself on.
            crate::auth::tests::stand(crate::auth::tests::someone("Quillon"));
            let soon = tick(&s, 8_000, true).pending;
            let snap = tick(&s, 2_000 + 10 * 60_000, true);
            (soon, snap.mode, sends(&s.plow).len())
        };
        let for_agent = later("@Dragon: should I ship #12?");
        assert_eq!(for_agent, (0, Mode::Here, 0));
        let for_both = later("@Dragon, @Quillon: should I ship #12?");
        assert_eq!(for_both, (1, Mode::Away, 1));
    }

    #[test]
    fn a_copy_that_failed_before_the_hosts_account_name_was_known_is_judged_again_too() {
        let s = setup();
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        crate::auth::tests::stand(Standing::NotYet);
        post_as_written(&s, "o1", 2_000, "@all-agents: should we ship #12?");
        fs::write(s.plow.join("nolist"), "").unwrap();
        assert!(tick(&s, 3_000, true).can_retry);
        crate::auth::tests::stand(crate::auth::tests::someone("Quillon"));
        let snap = tick(&s, 8_000, true);
        assert_eq!((snap.can_retry, snap.problem), (false, None));
    }

    #[test]
    fn a_routine_post_queued_before_the_update_is_dropped_without_an_error() {
        let s = setup();
        post(&s, "o1", 2_000, "Merged the login fix.");
        assert_eq!(tick(&s, 3_000, true).pending, 1);
        // The same length, so the thread file reads as unchanged.
        let thread =
            (s.rig.bridge.store().dir().join("threads")).join(format!("{}.jsonl", s.project));
        let was = fs::read_to_string(&thread).unwrap();
        let now = was.replace(NEEDS_ANSWER_MARKER, &"x".repeat(NEEDS_ANSWER_MARKER.len()));
        assert_ne!(was, now);
        fs::write(&thread, now).unwrap();
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        let snap = tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty());
        assert_eq!((snap.pending, snap.can_retry), (0, false), "{snap:?}");
        assert!(snap.problem.is_none(), "{snap:?}");
    }

    /// A line of Yoke's own about message `about`, as the thread file has it.
    fn yokes_line(s: &Setup, kind: &str, about: &str, at: u64, text: &str) -> serde_json::Value {
        serde_json::json!({
            "type": "agent_chat", "id": format!("{kind}-{about}"), "at": at,
            "from": {"name": "Yoke", "project": s.project, "mac": null},
            "to": {"name": "AP", "project": s.project},
            "reply_to": about, "text": text, "file": null,
        })
    }

    #[test]
    fn away_texts_each_of_yokes_notes_once_without_what_the_message_said() {
        use serde_json::{json, Value};

        let s = setup();
        let save = |event| add(&s, &serde_json::from_value(event).unwrap());
        let marked = |text: &str| format!("<!-- yoke:needs-answer -->\n{text}");
        let note =
            |kind: &str, about: &str, text: &str| yokes_line(&s, kind, about, 2_000, &marked(text));
        let undelivered = "Agent message was not delivered. Check AP's live screen before submitting a new request. It was not resent automatically.";
        save(note(
            "not-picked-up",
            "sams",
            "Not picked up: AP isn't working on Sam's message “Ship “it” now”. Check AP's live screen.",
        ));
        // What Yoke says when the Concierge is signed out.
        save(note(
            "cut-short",
            "yours",
            "AP is paused, so it isn't working on your message “Ship it”. Check AP's live screen.",
        ));
        save(note("not-delivered", "request", undelivered));
        save(yokes_line(
            &s,
            "not-delivered",
            "stopped",
            2_000,
            undelivered,
        ));
        for (about, field, value) in [
            ("peer", "/from/name", json!("AP")),
            ("foreign", "/from/project", json!("other-project")),
            ("remote", "/from/mac", json!("other-mac")),
            ("file", "/file", json!("agent-reply.md")),
            ("report", "/activity", json!("report")),
            ("missing", "/reply_to", Value::Null),
        ] {
            let mut other = note("not-delivered", about, "Private agent line");
            other["activity"] = Value::Null;
            *other.pointer_mut(field).unwrap() = value;
            save(other);
        }
        post(&s, "o1", 2_100, "First update.");
        post(&s, "o2", 2_200, "Second update.");

        tick(&s, 3_000, true);
        assert!(sends(&s.plow).is_empty(), "Here sends nothing");
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        assert!(tick(&s, 5_000, false).stopped);
        assert!(sends(&s.plow).is_empty(), "Stop sends nothing");

        for now in [6_000, 7_000, 8_000] {
            tick(&s, now, true);
        }
        let text = |t: &str| ("chat|send|cht_me|-|".to_string(), format!("Yoke\n{t}"));
        assert_eq!(
            sends(&s.plow),
            [
                text("Not picked up: AP isn't working on Sam's message. Check AP's live screen."),
                text("AP is paused, so it isn't working on your message. Check AP's live screen."),
                text(undelivered),
            ],
        );
        let restarted = Setup {
            presence: Presence::new(s.rig.bridge.store().dir().to_path_buf()),
            ..s
        };
        assert_eq!(tick(&restarted, 9_000, true).pending, 0);
        tick(&restarted, 10_000, true);
        let msgs = sends(&restarted.plow);
        assert_eq!(msgs.len(), 4, "{msgs:?}");
        assert!(msgs[3].1.contains("2 updates while you were away"));
    }

    #[test]
    fn a_note_settled_before_it_goes_out_is_no_text_and_no_reason_to_go_away() {
        const MINUTE: u64 = 60_000;
        let s = setup();
        let save = |event| add(&s, &serde_json::from_value(event).unwrap());
        let stuck = "<!-- yoke:needs-answer -->\nNot picked up: AP isn't working on your message “Ship it”. Check AP's live screen.";
        let picked_up = "AP has now picked up your message “Ship it”.";
        save(yokes_line(&s, "not-picked-up", "m1", MINUTE, stuck));
        assert_eq!(tick(&s, 2 * MINUTE, true).pending, 1);
        save(yokes_line(&s, "picked-up", "m1", 3 * MINUTE, picked_up));
        let later = tick(&s, 20 * MINUTE, true);
        assert_eq!((later.mode, later.pending), (Mode::Here, 0));
        assert!(sends(&s.plow).is_empty());

        // One that still stands after ten minutes is both.
        save(yokes_line(&s, "not-picked-up", "m2", 20 * MINUTE, stuck));
        assert_eq!(tick(&s, 21 * MINUTE, true).mode, Mode::Here);
        assert!(tick(&s, 31 * MINUTE, true).automatic);
        assert_eq!(sends(&s.plow).len(), 1);
    }

    #[test]
    fn an_answer_to_the_hosts_imessage_is_never_copied_while_away() {
        let s = setup();
        let from = crate::chat::FromImessage {
            chat: "cht_1".into(),
            message: "msg_1".into(),
            sent: None,
        };
        let mut private = Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: "i1".into(),
            at: 1_500,
            text: crate::chat::imessage_text(&from, "My bank PIN is 4321"),
            to: s.project.clone(),
            label: String::new(),
            cook: None,
            context: None,
            author: Author {
                role: Role::Host,
                ..Author::default()
            },
        };
        add(&s, &private);
        // An ordinary message beside it, whose answer is copied.
        if let Event::Sent { id, at, text, .. } = &mut private {
            *id = "m1".into();
            *at = 1_600;
            *text = "Is the release out?".into();
        }
        add(&s, &private);
        s.presence.set(Mode::Away, 3_000, false).unwrap();
        tick(&s, 4_000, true);
        let reply = |id: &str, text: &str| -> Event {
            serde_json::from_value(serde_json::json!({"type":"reply","id":id,"at":6_000,
                "file":format!("{id}.md"),"seq":null,"is_final":true,"text":text}))
            .unwrap()
        };
        add(
            &s,
            &reply(
                "i1",
                "<!-- yoke:needs-answer -->\nYou said your PIN is 4321: pay it now?",
            ),
        );
        add(
            &s,
            &reply(
                "m1",
                "<!-- yoke:needs-answer -->\nThe release is out. Announce it?",
            ),
        );
        tick(&s, 7_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(
            sent[0].1.contains("The release is out. Announce it?"),
            "{}",
            sent[0].1
        );
        assert!(
            sent.iter().all(|(_, text)| !text.contains("4321")),
            "{sent:?}"
        );
    }

    #[test]
    fn a_single_away_copy_leaves_out_protocol_markers_even_after_a_review_notice() {
        let s = setup();
        // Asked before going Away: a message sent in Yoke after it would bring it back Here.
        host_says(&s, "m1", 1_500);
        post(&s, "u1", 2_000, "<!-- yoke:urgent -->\n<!-- yoke:needs-answer -->\nThe release needs an immediate decision.");
        s.presence.set(Mode::Away, 3_000, false).unwrap();
        tick(&s, 4_000, true);
        // An ask the agent also marked as room conversation still needs the person, as in Chat.
        let reply: Event = serde_json::from_value(serde_json::json!({"type":"reply","id":"m1","at":6_000,"file":"m1.md","seq":null,"is_final":true,
            "text":"_Unreviewed: reply review is paused._\n\n<!-- yoke:room-conversation -->\n<!-- yoke:needs-answer -->\nCan I ship it?"})).unwrap();
        add(&s, &reply);
        tick(&s, 7_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 2, "{sent:?}");
        assert!(
            sent[0]
                .1
                .contains("The release needs an immediate decision."),
            "{}",
            sent[0].1
        );
        assert!(sent[1].1.ends_with("Yoke\nCan I ship it?"), "{}", sent[1].1);
        assert!(
            sent.iter().all(|(_, text)| !text.contains("<!-- yoke:")),
            "{sent:?}"
        );
    }

    #[test]
    fn an_away_copy_drops_marker_lines_and_review_notices_but_keeps_code() {
        let ask = "<!-- yoke:needs-answer -->";
        let room = "<!-- yoke:room-conversation -->";
        for notice in [
            "_Shown before review._",
            "_Unreviewed: reply review is paused._",
            "_Unreviewed: its reviewer is unavailable._",
        ] {
            assert_eq!(
                copy_text(&format!("{notice}\n\n{room}\n{ask}\nShip it?")),
                "Ship it?"
            );
        }
        assert_eq!(
            copy_text(&format!("{room}\nDone.\n\n  {ask}  \n\nShip it?")),
            "Done.\n\nShip it?"
        );
        let example = format!("Mark an ask with:\n\n```\n{ask}\n```");
        assert_eq!(copy_text(&example), example);
        assert_eq!(copy_text("Plain."), "Plain.");
        assert_eq!(copy_text(&format!("Ship it?\n\n{ask}\n")), "Ship it?");
    }

    #[test]
    fn hands_urgent_digest_quotes_the_warning_instead_of_protocol_markers() {
        let s = setup();
        post(&s, "urgent", 2_000, "<!-- yoke:quiet -->\n<!-- yoke:urgent -->\n<!-- yoke:needs-answer -->\nThe release needs an immediate decision.");
        post(&s, "other", 2_100, "Another update.");
        assert_eq!(tick(&s, 3_000, true).pending, 2);
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        assert_eq!(tick(&s, 5_000, true).pending, 0);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1);
        assert!(
            sent[0]
                .1
                .contains("The release needs an immediate decision."),
            "{}",
            sent[0].1
        );
        assert!(!sent[0].1.contains("<!-- yoke:"));
    }

    #[test]
    fn an_away_copy_says_plainly_what_a_review_found() {
        for (text, copy) in [
            (
                "_Reviewer objected: nothing was merged_\n\nTests pass; merged.",
                "Tests pass; merged.\n\nA reviewer disputes this: check it in Yoke.",
            ),
            (
                "_Reviewer objected: nothing was merged_",
                "A reviewer disputes an earlier message: check it in Yoke.",
            ),
            (
                "Tests pass.\n\n_Reviewer edit: not merged_\n\n**Original reply**\n\nMerged.\n\n_Your checklist couldn't be updated._",
                "Tests pass.\n\n_Your checklist couldn't be updated._",
            ),
        ] {
            assert_eq!(copy_text(text), copy, "{text}");
        }
    }

    #[test]
    fn copies_queued_before_the_update_that_now_say_nothing_are_dropped_without_an_error() {
        let s = setup();
        host_says(&s, "m1", 1_500);
        reply(&s, "m1", 2_000, "A finished answer here");
        request(&s, "r1", 2_010, true);
        uncertain(&s, "r1", 2_020);
        let undelivered = "<!-- yoke:needs-answer -->\nAgent message was not delivered.";
        let note = yokes_line(&s, "not-delivered", "r1", 2_030, undelivered);
        add(&s, &serde_json::from_value(note).unwrap());
        assert_eq!(tick(&s, 3_000, true).pending, 3);
        // The same length, so the thread file reads as unchanged.
        let thread =
            (s.rig.bridge.store().dir().join("threads")).join(format!("{}.jsonl", s.project));
        let was = fs::read_to_string(&thread).unwrap();
        let now = was
            .replace("A finished answer here", "_Shown before review._")
            .replace("\"person\":true", "\"absent\":true");
        assert_eq!(was.len(), now.len());
        assert_eq!(
            now.matches("_Shown before").count() + now.matches("absent").count(),
            2
        );
        fs::write(&thread, now).unwrap();
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        for at in [5_000, 6_000, 7_000] {
            tick(&s, at, true);
        }
        let snap = tick(&s, 8_000, true);
        assert!(sends(&s.plow).is_empty());
        assert_eq!((snap.pending, snap.can_retry), (0, false), "{snap:?}");
        assert!(snap.problem.is_none(), "{snap:?}");
    }

    /// Agent `from`'s request `id` to another agent, or the host's own message to one (`person`).
    fn request(s: &Setup, id: &str, at: u64, person: bool) {
        let e = serde_json::json!({
            "type": "agent_chat", "id": id, "at": at,
            "from": {"name": "AP", "project": s.project, "person": person},
            "to": {"name": "Dragon", "project": s.project}, "text": "Merge it.", "file": null,
        });
        add(s, &serde_json::from_value(e).unwrap());
    }

    /// The note that request `id` may not have arrived, as `uncertain_note` writes it.
    fn uncertain(s: &Setup, id: &str, at: u64) {
        let e = Event::Posted {
            id: format!("u-{id}"),
            at,
            file: format!("agent-uncertain-{id}.md"),
            text: "<!-- yoke:urgent -->\nYoke could not confirm delivery of this agent request. It will not resend automatically: the other Mac may have accepted it. Check the recipient before submitting a new file.".into(),
            by_concierge: false,
            answers: None,
        };
        add(s, &e);
    }

    fn reply(s: &Setup, id: &str, at: u64, text: &str) {
        let e = serde_json::json!({
            "type": "reply", "id": id, "file": "a.md", "at": at, "text": text, "seq": null,
            "is_final": true,
        });
        add(s, &serde_json::from_value(e).unwrap());
    }

    #[test]
    fn a_digest_says_what_each_message_is_about_and_asks() {
        let s = setup();
        for id in ["m1", "m2", "m3"] {
            host_says(&s, id, 1_500);
        }
        reply(&s, "m1", 2_000, "_Shown before review._\n\nDone. Both are filed as P1 under the iPhone app MVP:\n\n- **Inbox:** the third tab.");
        reply(
            &s,
            "m2",
            2_050,
            "<!-- yoke:quiet -->\n_Shown before review._\n\nStill on it.",
        );
        reply(&s, "m3", 2_060, "_Shown before review._");
        request(&s, "r1", 2_100, false);
        uncertain(&s, "r1", 2_110);
        let undelivered = "<!-- yoke:needs-answer -->\nAgent message was not delivered. Check Dragon's live screen before submitting a new request. It was not resent automatically.";
        let note = yokes_line(&s, "not-delivered", "r1", 2_120, undelivered);
        add(&s, &serde_json::from_value(note).unwrap());
        for (id, text) in [
            ("p1", "_Shown before review._\n\n<!-- yoke:needs-answer -->\n**When you have your iPhone nearby, please install [TestFlight build 71](https://example.com/71) of the Yoke app.** It replaces build 61."),
            ("p2", "_Shown before review._\n\n<!-- yoke:needs-answer -->\n<!-- yoke:resolved msg-01MAJH64CFG99D9QD1K5C4V8E4 -->\nTwo of my three questions from msg-01MAJH64CFG99D9QD1K5C4V8E4 are settled. The hosted reviewer will run on your own plans.\n\nI: may I turn off the invite link you sent Mark earlier? He has joined with a newer one."),
            ("p3", "<!-- yoke:urgent -->\n<!-- yoke:needs-answer -->\n_Reviewer edit: All three asks are permitted. Two corrections. The original question was whet_\n\n<!-- yoke:needs-answer -->\n**Three approvals need you, F, G and H.** I've closed nine of my older questions.\n\n**F.** Revoke the old link.\n\nReply check for msg-01MAJHV43X9VA1XCT7078ZKV39."),
            ("p4", "<!-- yoke:urgent -->\n<!-- yoke:needs-answer -->\nA reviewer flagged this reply as urgent.\n\nAdded to your Hands list: Replace the exposed invite link.\n\nReply check for msg-01MAJHVSKAMFM428JJQDP1F6EZ."),
            ("p5", "<!-- yoke:urgent -->\nA reviewer flagged this reply as urgent.\n\nReply check for msg-01MAJHVSKAMFM428JJQDP1F6EZ."),
            ("p6", "_Shown before review._\n\nMerged the login fix."),
        ] {
            post_as_written(&s, id, 2_200, text);
        }
        assert_eq!(tick(&s, 3_000, true).pending, 6);
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        tick(&s, 5_000, true);
        tick(&s, 6_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(
            sent[0].1,
            "6 updates while you were away · Yoke\n\
             • Yoke: Done. Both are filed as P1 under the iPhone app MVP.\n\
             • Yoke: When you have your iPhone nearby, please install TestFlight build 71 of the Yoke app. There's more: open Yoke.\n\
             • Yoke: Two of my three questions from an earlier message are settled. I: may I turn off the invite link you sent Mark earlier? There's more: open Yoke.\n\
             • Yoke: Three approvals need you, F, G and H. I've closed nine of my older questions. It needs you: open Yoke.\n\
             • Yoke: Added to your Hands list: Replace the exposed invite link. It needs you: open Yoke.\n\
             • Yoke: A reviewer marked an earlier message urgent. It needs you: open Yoke."
        );
    }

    #[test]
    fn an_agents_request_nobody_took_up_texts_no_one_and_the_hosts_own_still_does() {
        const MINUTE: u64 = 60_000;
        let s = setup();
        request(&s, "agents", 1_500, false);
        request(&s, "yours", 1_500, true);
        let note = |kind: &str, about: &str, at, text: &str| {
            let line = yokes_line(&s, kind, about, at, text);
            add(&s, &serde_json::from_value(line).unwrap());
        };
        // Saved marked, as an earlier version did, and unmarked.
        let stuck = "Not picked up: Dragon is busy and hasn't started on AP's request “Merge it.”. Check Dragon's live screen.";
        let marked = format!("<!-- yoke:needs-answer -->\n{stuck}");
        note("not-picked-up", "agents", 2_000, &marked);
        note("cut-short", "agents", 2_010, &marked);
        note("not-picked-up", "agents", 2_020, stuck);
        assert_eq!(tick(&s, 3_000, true).pending, 0);
        let later = tick(&s, 20 * MINUTE, true);
        assert_eq!((later.mode, later.pending), (Mode::Here, 0));
        s.presence.set(Mode::Away, 21 * MINUTE, false).unwrap();
        tick(&s, 22 * MINUTE, true);
        assert!(sends(&s.plow).is_empty());

        note("not-picked-up", "yours", 23 * MINUTE, &marked);
        tick(&s, 24 * MINUTE, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(
            sent[0].1.contains("Not picked up: Dragon is busy"),
            "{sent:?}"
        );
    }

    #[test]
    fn a_batch_of_routine_items_and_agents_delivery_errors_sends_nothing() {
        const MINUTE: u64 = 60_000;
        let s = setup();
        host_says(&s, "m1", 1_500);
        reply(&s, "m1", 2_000, "<!-- yoke:quiet -->\nStill on it.");
        post_as_written(&s, "p1", 2_000, "Merged the login fix.");
        request(&s, "r1", 2_100, false);
        uncertain(&s, "r1", 2_110);
        // They turn Away on by themselves no more than they are sent.
        let snap = tick(&s, 20 * MINUTE, true);
        assert_eq!((snap.mode, snap.pending), (Mode::Here, 0));
        s.presence.set(Mode::Away, 21 * MINUTE, false).unwrap();
        tick(&s, 22 * MINUTE, true);
        assert!(sends(&s.plow).is_empty());

        // The host's own message to an agent isn't agents' business.
        request(&s, "r2", 23 * MINUTE, true);
        uncertain(&s, "r2", 23 * MINUTE + 1);
        tick(&s, 24 * MINUTE, true);
        assert_eq!(sends(&s.plow).len(), 1);
    }

    #[test]
    fn an_away_copy_names_the_project_once_and_never_the_review_status() {
        assert_eq!(sender("Yoke"), "Yoke");
        assert_eq!(sender("Pool House iMac"), "Pool House iMac · Yoke");
        let s = setup();
        host_says(&s, "m1", 1_500);
        reply(
            &s,
            "m1",
            2_000,
            "_Shown before review._\n\nAgreed, those are useless.\n\n- One\n- Two",
        );
        tick(&s, 3_000, true);
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        tick(&s, 5_000, true);
        assert_eq!(
            sends(&s.plow)[0].1,
            "Yoke\nAgreed, those are useless.\n\n- One\n- Two"
        );
    }

    #[test]
    fn a_line_in_brief_reads_as_plain_sentences() {
        for (text, asks, line) in [
            // Soft-wrapped lines are one sentence; versions, times and labels don't end one.
            (
                "Codex 0.179.0 can't open a shell at 1:56 p.m. on the iMac, e.g. for\nreviews. More.",
                false,
                "Codex 0.179.0 can't open a shell at 1:56 p.m. on the iMac, e.g. for reviews.",
            ),
            ("F. Revoke the link you sent. Then stop.", true, "F. Revoke the link you sent. Then stop. It needs you: open Yoke."),
            ("## Status\n\n> quoted?\n\n`snake_case_name` and *that* moved to [the docs](https://example.com/a?b).", false, "Status. snake_case_name and that moved to the docs."),
            (
                "Two things need you today. May I delete the old site? May I pay the $400 invoice?",
                true,
                "Two things need you today. May I delete the old site? There's more: open Yoke.",
            ),
            ("May I delete the old site? Sign in to Cloudflare so the deploy can run.", true, "May I delete the old site? There's more: open Yoke."),
            ("The release is built and waiting for you to check it. Sign in to Cloudflare so the deploy can run. May I delete the old site?", true, "The release is built and waiting for you to check it. May I delete the old site? There's more: open Yoke."),
            ("The release is built and waiting for you to check it. May I delete the old site? Reply yes to delete it.", true, "The release is built and waiting for you to check it. May I delete the old site?"),
            ("Two approvals need you.\n\n**A.** May I delete the old site?\n\n**B.** Approve the $400 invoice.\n\nReply A B to approve both.", true, "Two approvals need you. A. May I delete the old site? There's more: open Yoke."),
            ("1. Merge #12?\n2. Merge #13?", true, "Merge #12? There's more: open Yoke."),
            ("May I delete the old site today? Reply \"yes\" to delete it.", true, "May I delete the old site today?"),
            ("May I delete the old site today? Please reply to the vendor by Friday.", true, "May I delete the old site today? There's more: open Yoke."),
            (
                "Please note the deploy finished. Approve the $400 invoice in Yoke.",
                true,
                "Please note the deploy finished. Approve the $400 invoice in Yoke. It needs you: open Yoke.",
            ),
            ("公開しますか？はい、と思います。", true, "公開しますか？ There's more: open Yoke."),
            ("The release “Dusk” is “ready.” Ship it?", true, "The release “Dusk” is “ready.” Ship it?"),
            ("```\nls\n```", false, "Open Yoke to read this message."),
            ("👍", false, "Open Yoke to read this message."),
            ("Tests pass; merged. More.\n\nA reviewer disputes this: check it in Yoke.", false, "Tests pass; merged. More. A reviewer disputes this: check it in Yoke."),
        ] {
            assert_eq!(in_brief(text, asks, false), line, "{text}");
        }
        assert_eq!(in_brief("", false, true), "(a screenshot)");
        let long = format!("{}end.", "word ".repeat(80));
        let cut = in_brief(&long, false, false);
        assert!(
            cut.ends_with(" word…") && cut.chars().count() <= 240,
            "{cut}"
        );
        // A question lost in either cut is still counted.
        let late = format!(
            "The new release is ready for you to look at now. May I {}end?",
            "word ".repeat(80)
        );
        let cut = in_brief(&late, true, false);
        assert!(cut.ends_with(" word… There's more: open Yoke."), "{cut}");
        let long = format!("{}end? May I pay the invoice?", "word ".repeat(80));
        let cut = in_brief(&long, true, false);
        assert!(
            cut.ends_with(" word… May I pay the invoice? There's more: open Yoke."),
            "{cut}"
        );
    }

    #[test]
    fn an_unconfirmed_digest_holds_every_update_in_it() {
        let s = setup();
        post(&s, "o1", 2_000, "First.");
        post(&s, "o2", 2_100, "Second.");
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        fs::write(s.plow.join("unknown"), "").unwrap();
        tick(&s, 5_000, true);
        fs::remove_file(s.plow.join("unknown")).unwrap();
        tick(&s, 6_000, true);
        tick(&s, 7_000, true);
        assert_eq!(
            sends(&s.plow).len(),
            1,
            "an unconfirmed digest is never retried"
        );
    }

    #[test]
    fn an_unconfirmed_digest_reports_its_updates_as_unconfirmed() {
        let s = setup();
        post(&s, "o1", 2_000, "First.");
        post(&s, "o2", 2_100, "Second.");
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        fs::write(s.plow.join("unknown"), "").unwrap();
        let snap = tick(&s, 5_000, true);
        assert_eq!(snap.pending, 0);
        assert!(snap.problem.is_some(), "{snap:?}");
        assert!(
            !snap.can_retry,
            "an unconfirmed copy is never offered again"
        );
        assert!(snap.last_delivery.is_none());
    }

    #[test]
    fn an_unreadable_update_is_left_out_of_the_digest_and_failed_on_its_own() {
        let s = setup();
        post(&s, "o1", 2_000, "First.");
        post(&s, "o2", 2_100, "Broken\n\n![x](data:image/png;base64,a)");
        post(&s, "o3", 2_200, "Third.");
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        tick(&s, 5_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(
            sent[0]
                .1
                .starts_with("2 updates while you were away · Yoke\n"),
            "{}",
            sent[0].1
        );
        assert!(!sent[0].1.contains("Broken"), "{}", sent[0].1);
        let snap = tick(&s, 6_000, true);
        assert_eq!(sends(&s.plow).len(), 1, "the broken one isn't sent");
        assert_eq!(snap.pending, 0);
        assert!(snap.can_retry, "the broken one is failed: {snap:?}");
    }

    #[test]
    fn a_digest_that_cannot_be_set_up_falls_back_to_one_by_one() {
        let s = setup();
        post(&s, "o1", 2_000, "First.");
        post(&s, "o2", 2_100, "Second.");
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        fs::write(s.plow.join("nolist"), "").unwrap();
        let snap = tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty());
        assert_eq!(
            snap.pending, 1,
            "the one-by-one path failed the first update"
        );
        assert!(snap.can_retry);
        fs::remove_file(s.plow.join("nolist")).unwrap();
        tick(&s, 6_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(sent[0].1.starts_with("Yoke\nSecond."), "{}", sent[0].1);
    }

    const HOST_MSG: &str = "01MAJNVQCMBZ9X1Y1VVWKPGANS";
    const POST: &str = "01MAJNWA2B3C4D5E6F7G8H9JKM";

    fn agent_replies(s: &Setup, id: &str, at: u64, text: &str) {
        let e = serde_json::json!({
            "type": "reply", "id": id, "file": "a.md", "at": at, "text": text, "seq": null,
            "is_final": true,
        });
        add(s, &serde_json::from_value(e).unwrap());
    }

    #[test]
    fn each_away_text_ends_with_a_link_to_the_message_to_answer() {
        let s = setup();
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        let at = |id: &str| format!("https://yoke.is/m/{}/{id}", s.project);

        // A post that asks is its own message to answer.
        post(&s, POST, 2_000, "Ship it?");
        tick(&s, 2_100, true);
        assert_eq!(
            sends(&s.plow)[0].1,
            format!("Yoke\nShip it?\n\n{}", at(POST))
        );

        // A note of Yoke's opens the message it is about: the note's own id is no message.
        let note = "<!-- yoke:needs-answer -->\nNot picked up: AP isn't working on it.";
        let note = yokes_line(&s, "not-picked-up", HOST_MSG, 2_200, note);
        add(&s, &serde_json::from_value(note).unwrap());
        tick(&s, 2_300, true);
        assert_eq!(
            sends(&s.plow)[1].1,
            format!(
                "Yoke\nNot picked up: AP isn't working on it.\n\n{}",
                at(HOST_MSG)
            )
        );
    }

    #[test]
    fn an_away_answer_links_to_the_hosts_message_after_its_last_screenshot() {
        let s = setup();
        let img = base64::engine::general_purpose::STANDARD.encode(PNG);
        host_says(&s, HOST_MSG, 2_000);
        let shots = format!("\n![a](data:image/png;base64,{img})").repeat(5);
        agent_replies(&s, HOST_MSG, 2_100, &format!("It shipped.\n{shots}"));
        // Read before Away starts: the host's own message would end it.
        tick(&s, 2_200, true);
        s.presence.set(Mode::Away, 2_300, false).unwrap();
        tick(&s, 2_400, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 2, "{sent:?}");
        assert!(!sent[0].1.contains("yoke.is/m/"), "{}", sent[0].1);
        assert_eq!(
            sent[1].1,
            format!(
                "Yoke — more screenshots (2/2)\n\nhttps://yoke.is/m/{}/{HOST_MSG}",
                s.project
            )
        );
    }

    #[test]
    fn a_digest_gives_each_update_its_own_link_and_none_to_an_id_the_page_refuses() {
        let s = setup();
        post(&s, POST, 2_000, "Ship it?");
        post(&s, "o2", 2_100, "Which release?");
        tick(&s, 3_000, true);
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        tick(&s, 5_000, true);
        assert_eq!(
            sends(&s.plow)[0].1,
            format!(
                "2 updates while you were away · Yoke\n• Yoke: Ship it?\nhttps://yoke.is/m/{}/{POST}\n• Yoke: Which release?",
                s.project
            )
        );
    }

    #[test]
    fn a_long_digest_names_twenty_and_counts_the_rest() {
        let s = setup();
        for i in 0..22u64 {
            post(&s, &format!("o{i}"), 2_000 + i, &format!("Update {i}."));
        }
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        let snap = tick(&s, 5_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        let text = &sent[0].1;
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines[0], "22 updates while you were away · Yoke");
        assert_eq!(lines.iter().filter(|l| l.starts_with("• ")).count(), 20);
        assert_eq!(*lines.last().unwrap(), "…and 2 more in Yoke");
        assert!(text.contains("• Yoke: Update 19.") && !text.contains("Update 20."));
        assert_eq!(snap.pending, 0, "every update in the digest is sent");
        tick(&s, 6_000, true);
        assert_eq!(sends(&s.plow).len(), 1);
    }

    #[test]
    fn unanswered_feedback_turns_away_after_the_timer_and_a_reply_brings_it_back() {
        let s = setup();
        post(&s, "o1", 2_000, "A question for you");
        assert_eq!(tick(&s, 2_000 + 9 * 60_000, true).mode, Mode::Here);
        assert!(sends(&s.plow).is_empty());

        let snap = tick(&s, 2_000 + 10 * 60_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Away, true));
        assert_eq!(sends(&s.plow).len(), 1);

        host_says(&s, "m1", 2_000 + 11 * 60_000);
        let snap = tick(&s, 2_000 + 12 * 60_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Here, false));
        post(&s, "o2", 2_000 + 13 * 60_000, "Another");
        tick(&s, 2_000 + 14 * 60_000, true);
        assert_eq!(sends(&s.plow).len(), 1, "back Here: nothing more goes out");
    }

    #[test]
    fn the_hosts_imessage_in_the_thread_doesnt_end_away() {
        let s = setup();
        post(&s, "o1", 2_000, "A question for you");
        let snap = tick(&s, 2_000 + 10 * 60_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Away, true));
        let from = crate::chat::FromImessage {
            chat: "cht_1".into(),
            message: "msg_1".into(),
            sent: None,
        };
        let e: Event = serde_json::from_value(serde_json::json!({
            "type":"sent", "id":"i", "at": 2_000 + 11 * 60_000, "to": s.project, "label":"AP",
            "text": crate::chat::imessage_text(&from, "from my phone")
        }))
        .unwrap();
        add(&s, &e);
        // Yoke's note that it still waits, which needs the host, isn't copied to Plow.
        let copies = sends(&s.plow).len();
        let peer = |name: &str| serde_json::json!({"name":name,"project":s.project});
        let note = serde_json::from_value(serde_json::json!({
            "type":"agent_chat", "id":"not-picked-up-i", "at": 2_000 + 11 * 60_000 + 1,
            "from":peer("Yoke"), "to":peer("you"), "reply_to":"i",
            "text":"<!-- yoke:needs-answer -->\nNot picked up: AP isn't working on your message “from my phone”."
        }))
        .unwrap();
        add(&s, &note);
        // Nor is its note that it couldn't confirm the lead got it.
        let unsure = serde_json::from_value(serde_json::json!({
            "type":"posted", "id":"u", "at": 2_000 + 11 * 60_000 + 2,
            "file":"send-unconfirmed-i.md",
            "text":"<!-- yoke:urgent -->\nYoke couldn't confirm that AP got this message."
        }))
        .unwrap();
        add(&s, &unsure);
        let snap = tick(&s, 2_000 + 12 * 60_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Away, true));
        assert_eq!(sends(&s.plow).len(), copies);
        // Their message in Yoke that quotes it does end Away.
        let quoted = serde_json::from_value(serde_json::json!({
            "type":"sent", "id":"q", "at": 2_000 + 13 * 60_000, "to": s.project, "label":"AP",
            "text": format!("{} x -->\nThanks", crate::chat::IMESSAGE_QUOTED)
        }))
        .unwrap();
        add(&s, &quoted);
        let snap = tick(&s, 2_000 + 14 * 60_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Here, false));
    }

    #[test]
    fn a_message_the_host_sends_in_yoke_brings_a_chosen_away_back_here() {
        let s = setup();
        s.presence.set(Mode::Away, 5_000, false).unwrap();
        // Sent before they went Away, though read after: still Away.
        host_says(&s, "m0", 4_000);
        let snap = tick(&s, 6_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Away, false));

        host_says(&s, "m1", 7_000);
        let snap = tick(&s, 8_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Here, false));
        // Recorded as a routing change, so the log shows it; Away again undoes it.
        let log =
            fs::read_to_string(s.rig.bridge.store().dir().join("presence-actions.jsonl")).unwrap();
        let last = log
            .lines()
            .rfind(|l| l.contains("routing_change_requested"))
            .unwrap();
        assert!(last.contains(r#""mode":"here""#), "{last}");
        let snap = s.presence.set(Mode::Away, 9_000, false).unwrap();
        assert_eq!(snap.mode, Mode::Away);
        assert_eq!(
            tick(&s, 10_000, true).mode,
            Mode::Away,
            "an older message doesn't undo it"
        );
    }

    #[test]
    fn pressing_away_again_after_an_unread_message_stays_away() {
        let s = setup();
        s.presence.set(Mode::Away, 2_000, false).unwrap();
        host_says(&s, "m1", 3_000);
        // Pressed again before a tick read that message.
        s.presence.set(Mode::Away, 4_000, false).unwrap();
        let snap = tick(&s, 5_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Away, false));
    }

    #[test]
    fn an_away_saved_before_it_said_since_when_isnt_ended_by_old_messages() {
        let s = setup();
        host_says(&s, "m1", 3_000);
        // As an earlier version saved it: Away, with no record of since when.
        let path = s.rig.bridge.store().dir().join("presence.json");
        let mut saved: serde_json::Value = serde_json::to_value(Saved::new(1_000)).unwrap();
        saved["mode"] = "away".into();
        saved["recipient"] = serde_json::json!({"id": "cht_me", "name": "Me"});
        saved.as_object_mut().unwrap().remove("away_since");
        fs::write(&path, saved.to_string()).unwrap();
        let snap = tick(&s, 5_000, true);
        assert_eq!(snap.mode, Mode::Away, "an old message doesn't end it");
        host_says(&s, "m2", 6_000);
        assert_eq!(tick(&s, 7_000, true).mode, Mode::Here, "a new one does");
    }

    #[test]
    fn an_old_away_stamped_on_a_read_holds_that_stamp_for_the_next_message() {
        let s = setup();
        let path = s.rig.bridge.store().dir().join("presence.json");
        let mut saved: serde_json::Value = serde_json::to_value(Saved::new(1_000)).unwrap();
        saved["mode"] = "away".into();
        saved["recipient"] = serde_json::json!({"id": "cht_me", "name": "Me"});
        saved.as_object_mut().unwrap().remove("away_since");
        fs::write(&path, saved.to_string()).unwrap();
        // The window reads it, with nothing new in the thread.
        assert_eq!(s.presence.state(2_000, false).unwrap().mode, Mode::Away);
        host_says(&s, "m1", 3_000);
        // Read later than the message: the stamp from the first read still holds.
        assert_eq!(tick(&s, 9_000, true).mode, Mode::Here);
    }

    #[test]
    fn yokes_own_retry_of_the_hosts_message_leaves_away_on() {
        let s = setup();
        host_says(&s, "m1", 1_000);
        post(&s, "o1", 2_000, "A question for you");
        let snap = tick(&s, 2_000 + 10 * 60_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Away, true));
        for (retry, resent) in [(1, true), (2, false)] {
            add(
                &s,
                &Event::AskedAgain {
                    id: "m1".into(),
                    at: 2_000 + (10 + u64::from(retry)) * 60_000,
                    resent,
                    ticket: Some("t1".into()),
                    retry: Some(retry),
                    author: Author {
                        role: Role::Notice,
                        name: "Yoke".into(),
                        ..Author::default()
                    },
                },
            );
        }
        let snap = tick(&s, 2_000 + 13 * 60_000, true);
        assert_eq!((snap.mode, snap.automatic), (Mode::Away, true));
    }

    /// A host iMessage's id, a ULID as Yoke makes them, so its link is one the relay serves.
    const IMSG: &str = "01JZQ8X7M2K4V6N8P0R2T4W6Y8";

    /// Turns on Yoke's routing for the project (`imessage-inbound.json`).
    fn route(s: &Setup) {
        route_to(s, true, &s.project);
    }

    fn route_to(s: &Setup, on: bool, project: &str) {
        let dir = s.rig.bridge.store().dir().to_path_buf();
        let setting = serde_json::json!({"on": on, "project": project});
        fs::write(
            dir.join(crate::imessage_inbound::SETTING),
            setting.to_string(),
        )
        .unwrap();
    }

    /// How long after an unanswered update automatic Away (ten minutes here) has passed.
    const LATE: u64 = 11 * 60_000;

    #[test]
    fn while_routing_answers_that_belong_in_yoke_stay_there_after_automatic_away() {
        // (case, when the host's iMessage came if they wrote one, whether they chose Away first)
        for (case, imessage_at, away_first) in [
            ("yoke while here", None, false),
            ("yoke while away", None, true),
            ("imessage while here", Some(2_000), false),
        ] {
            let s = setup();
            route(&s);
            if away_first {
                s.presence.set(Mode::Away, 1_500, false).unwrap();
            }
            match imessage_at {
                Some(at) => imessage(&s, IMSG, at, "cht_me"),
                None => host_says(&s, IMSG, 2_000),
            }
            tick(&s, 3_000, true);
            answer(&s, IMSG, 4_000, "Yes, it shipped.");
            // Something else that needs the host, left unanswered, takes them Away.
            post(&s, "o1", 4_100, "Can I merge?");
            tick(&s, 5_000, true);
            let snap = tick(&s, 4_100 + LATE, true);
            tick(&s, 4_200 + LATE, true);
            assert_eq!((snap.mode, snap.automatic), (Mode::Away, true), "{case}");
            let sent = sends(&s.plow);
            let texts: Vec<_> = sent.iter().map(|(_, t)| t.as_str()).collect();
            assert!(
                !texts.iter().any(|t| t.contains("Yes, it shipped.")),
                "{case}: {texts:?}"
            );
            assert!(
                texts.iter().any(|t| t.contains("Can I merge?")),
                "{case}: {texts:?}"
            );
            let responding = format!("Responding here: https://yoke.is/m/{}/{IMSG}", s.project);
            let expected = usize::from(imessage_at.is_some()) + 1;
            assert_eq!(sent.len(), expected, "{case}: {texts:?}");
            assert_eq!(
                texts.contains(&responding.as_str()),
                imessage_at.is_some(),
                "{case}: {texts:?}"
            );
        }
    }

    #[test]
    fn a_responding_here_outlasts_a_hundred_later_updates_until_its_answer() {
        let s = setup();
        route(&s);
        imessage(&s, IMSG, 2_000, "cht_me");
        tick(&s, 3_000, true);
        for i in 0..101 {
            post(&s, &format!("o{i}"), 3_100 + i, "Can I merge?");
        }
        tick(&s, 3_500, true);
        // Writing in Yoke settles them all: more than a hundred finished jobs.
        host_says(&s, "01JZQ8X7M2K4V6N8P0R2T4W6YB", 4_000);
        tick(&s, 4_500, true);
        s.presence.set(Mode::Away, 5_000, false).unwrap();
        answer(&s, IMSG, 6_000, "Yes, it shipped.");
        tick(&s, 7_000, true);
        tick(&s, 8_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "only the Responding here: {sent:?}");
        assert!(sent[0].1.starts_with("Responding here: "), "{sent:?}");
    }

    #[test]
    fn yokes_note_that_an_imessage_didnt_arrive_gets_no_responding_here() {
        let s = setup();
        route(&s);
        let e: Event = serde_json::from_value(serde_json::json!({
            "type":"sent", "id": IMSG, "at": 2_000, "to": s.project, "label":"AP",
            "author": {"role": "notice", "name": "Yoke"},
            "text": crate::chat::imessage_undelivered_text(None, None)
        }))
        .unwrap();
        add(&s, &e);
        tick(&s, 3_000, true);
        tick(&s, 4_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
    }

    #[test]
    fn while_routing_yokes_note_about_an_imessage_is_still_never_copied() {
        let s = setup();
        host_says(&s, "m1", 1_000);
        imessage(&s, IMSG, 2_000, "cht_me");
        for about in ["m1", IMSG] {
            let text = format!("{NEEDS_ANSWER_MARKER}\nIt isn't working on this.");
            let note = yokes_line(&s, "not-picked-up", about, 3_000, &text);
            add(&s, &serde_json::from_value(note).unwrap());
        }
        let threads = s.rig.bridge.store().dir().join("threads");
        let thread = fs::read_to_string(threads.join(format!("{}.jsonl", s.project))).unwrap();
        let events: Vec<Event> = (thread.lines())
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let copied: Vec<_> = events
            .iter()
            .filter_map(|e| feedback(&s.project, &events, e, &Names::default(), true))
            .filter(|f| f.key.starts_with(NOTE_KEY))
            .map(|f| f.message)
            .collect();
        assert_eq!(
            copied,
            ["m1"],
            "only the note about a message typed in Yoke"
        );
    }

    #[test]
    fn a_message_typed_in_yoke_that_holds_the_imessage_mark_isnt_an_imessage() {
        let s = setup();
        route(&s);
        let e: Event = serde_json::from_value(serde_json::json!({
            "type":"sent", "id": IMSG, "at": 2_000, "to": s.project, "label":"AP",
            "text": format!("What does {}mean?", crate::chat::IMESSAGE_MARK)
        }))
        .unwrap();
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        add(&s, &e);
        assert_eq!(tick(&s, 3_000, true).mode, Mode::Here);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
    }

    #[test]
    fn routing_for_another_project_routes_nothing_here() {
        let s = setup();
        route_to(&s, true, "01JZQ8X7M2K4V6N8P0R2T4W6Y9");
        imessage(&s, IMSG, 2_000, "cht_me");
        tick(&s, 3_000, true);
        assert!(
            sends(&s.plow).is_empty(),
            "no Responding here for a project not routed"
        );
        s.presence.set(Mode::Away, 3_500, false).unwrap();
        answer(&s, IMSG, 4_000, "Yes, it shipped.");
        tick(&s, 5_000, true);
        let sent = sends(&s.plow);
        assert!(sent.is_empty(), "the answer stays in Yoke: {sent:?}");
    }

    #[test]
    fn turning_routing_off_drops_a_held_responding_here_and_a_held_answer() {
        let s = setup();
        route(&s);
        // A Responding here held by a Stop.
        imessage(&s, IMSG, 2_000, "cht_me");
        tick(&s, 3_000, false);
        route_to(&s, false, &s.project);
        tick(&s, 4_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
        // On again, the dropped one isn't sent late.
        route(&s);
        tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));

        // So is an answer to an iMessage while Away, held by a Stop.
        s.presence.set(Mode::Away, 5_500, false).unwrap();
        let second = "01JZQ8X7M2K4V6N8P0R2T4W6YA";
        imessage(&s, second, 6_000, "cht_me");
        answer(&s, second, 7_000, "Yes, it shipped.");
        tick(&s, 8_000, false);
        route_to(&s, false, &s.project);
        let snap = tick(&s, 9_000, true);
        assert_eq!((snap.routing, snap.pending), (false, 0));
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
    }

    #[test]
    fn routing_turned_off_mid_send_sends_no_more_of_the_answer() {
        let s = setup();
        route(&s);
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        imessage(&s, IMSG, 2_000, "cht_me");
        answer(&s, IMSG, 4_000, &format!("Shipped.\n\n{}", shots(5)));
        // The first part's send turns routing off before the second is checked.
        let setting = s
            .rig
            .bridge
            .store()
            .dir()
            .join(crate::imessage_inbound::SETTING);
        let off = format!(r#"{{"on": false, "project": "{}"}}"#, s.project);
        fs::write(
            s.plow.join("after-send"),
            format!("printf '%s' '{off}' > '{}'\n", setting.display()),
        )
        .unwrap();
        tick(&s, 5_000, true);
        assert_eq!(sends(&s.plow).len(), 1, "{:?}", sends(&s.plow));
        fs::remove_file(s.plow.join("after-send")).unwrap();
        tick(&s, 6_000, true);
        assert_eq!(sends(&s.plow).len(), 1, "{:?}", sends(&s.plow));
    }

    /// The host's iMessage `id` from Plow chat `chat`, as Yoke brought it into the thread.
    fn imessage(s: &Setup, id: &str, at: u64, chat: &str) {
        let from = crate::chat::FromImessage {
            chat: chat.into(),
            message: format!("msg_{id}"),
            sent: None,
        };
        let e: Event = serde_json::from_value(serde_json::json!({
            "type":"sent", "id": id, "at": at, "to": s.project, "label":"AP",
            "text": crate::chat::imessage_text(&from, "Is it done?")
        }))
        .unwrap();
        add(s, &e);
    }

    fn answer(s: &Setup, id: &str, at: u64, text: &str) {
        let e: Event = serde_json::from_value(serde_json::json!({
            "type":"reply", "id": id, "at": at, "file": format!("{id}.md"), "seq": null,
            "is_final": true, "text": text
        }))
        .unwrap();
        add(s, &e);
    }

    #[test]
    fn here_an_imessage_gets_one_responding_here_with_its_link_in_the_hosts_own_chat() {
        let s = setup();
        route(&s);
        // From the group chat: the text goes to the host's private chat, never to the group.
        imessage(&s, IMSG, 2_000, "cht_group");
        tick(&s, 3_000, true);
        let link = format!("https://yoke.is/m/{}/{IMSG}", s.project);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(sent[0].0.starts_with("chat|send|cht_me|"), "{}", sent[0].0);
        assert_eq!(sent[0].1, format!("Responding here: {link}"));
        // The answer itself stays in Yoke while Here.
        answer(&s, IMSG, 4_000, "Yes, it shipped.");
        let snap = tick(&s, 5_000, true);
        tick(&s, 6_000, true);
        assert_eq!(
            sends(&s.plow).len(),
            1,
            "once, and the answer stays in Yoke"
        );
        assert_eq!(snap.mode, Mode::Here);
        assert!(snap.routing);
        assert_eq!(
            snap.last_delivery, None,
            "a Responding here is no update copied"
        );
    }

    #[test]
    fn away_an_imessage_is_answered_in_imessage_with_its_link_last() {
        let s = setup();
        route(&s);
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        imessage(&s, IMSG, 2_000, "cht_me");
        tick(&s, 3_000, true);
        assert!(sends(&s.plow).is_empty(), "no Responding here while Away");
        answer(&s, IMSG, 4_000, "Yes, it shipped.");
        // Another update waits too: the answer still goes whole, not in a digest.
        post(&s, "o1", 4_100, "Can I merge?");
        tick(&s, 5_000, true);
        tick(&s, 6_000, true);
        let sent = sends(&s.plow);
        let link = format!("https://yoke.is/m/{}/{IMSG}", s.project);
        assert!(
            sent.iter()
                .any(|(_, t)| *t == format!("Yoke\nYes, it shipped.\n\n{link}")),
            "{sent:?}"
        );
        assert!(
            !sent.iter().any(|(_, t)| t.contains("Responding here")),
            "{sent:?}"
        );
        assert_eq!(sent.len(), 2, "{sent:?}");
    }

    #[test]
    fn away_an_answer_to_an_imessage_that_asks_another_agent_stays_in_yoke() {
        let s = setup();
        route(&s);
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        imessage(&s, IMSG, 2_000, "cht_me");
        answer(&s, IMSG, 4_000, "@all-agents, should we hold #12?");
        tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
        answer(&s, IMSG, 6_000, "Yes, it shipped.");
        tick(&s, 7_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(sent[0].1.contains("Yes, it shipped."), "{sent:?}");
    }

    #[test]
    fn away_a_long_answer_with_five_screenshots_carries_its_link_in_the_last_message_only() {
        let s = setup();
        route(&s);
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        imessage(&s, IMSG, 2_000, "cht_me");
        answer(&s, IMSG, 4_000, &format!("Shipped.\n\n{}", shots(5)));
        tick(&s, 5_000, true);
        let sent = sends(&s.plow);
        let link = format!("https://yoke.is/m/{}/{IMSG}", s.project);
        assert_eq!(sent.len(), 2, "{sent:?}");
        assert!(
            sent[0].1.starts_with("Yoke\nShipped.") && !sent[0].1.contains(&link),
            "{}",
            sent[0].1
        );
        assert_eq!(
            sent[1].1,
            format!("Yoke — more screenshots (2/2)\n\n{link}")
        );
    }

    #[test]
    fn routing_off_an_imessage_gets_no_text_and_its_answer_stays_in_yoke() {
        let s = setup();
        imessage(&s, IMSG, 2_000, "cht_me");
        assert!(!tick(&s, 3_000, true).routing);
        s.presence.set(Mode::Away, 3_500, false).unwrap();
        answer(&s, IMSG, 4_000, "Yes, it shipped.");
        tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
    }

    #[test]
    fn while_routing_writing_in_yoke_ends_an_away_the_host_chose_and_the_answer_stays_in_yoke() {
        let s = setup();
        route(&s);
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        host_says(&s, "h1", 2_000);
        assert_eq!(tick(&s, 3_000, true).mode, Mode::Here);
        answer(&s, "h1", 4_000, "Done.");
        tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
    }

    #[test]
    fn while_routing_a_message_written_in_yoke_that_quotes_an_imessage_is_answered_in_yoke() {
        let s = setup();
        route(&s);
        let quoting = "01JZQ8X7M2K4V6N8P0R2T4W6YC";
        let e: Event = serde_json::from_value(serde_json::json!({
            "type":"sent", "id": quoting, "at": 2_000, "to": s.project, "label":"AP",
            "text": format!("{} x -->\nAnd this one?", crate::chat::IMESSAGE_QUOTED)
        }))
        .unwrap();
        add(&s, &e);
        tick(&s, 3_000, true);
        assert!(sends(&s.plow).is_empty(), "no Responding here");
        s.presence.set(Mode::Away, 3_500, false).unwrap();
        answer(&s, quoting, 4_000, "Yes, it shipped.");
        tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
    }

    #[test]
    fn responding_here_waits_out_a_stop_and_an_unconfirmed_one_never_goes_again() {
        let s = setup();
        route(&s);
        imessage(&s, IMSG, 2_000, "cht_me");
        let snap = tick(&s, 3_000, false);
        assert!(sends(&s.plow).is_empty(), "nothing while stopped");
        assert_eq!(
            snap.pending, 0,
            "a Responding here is no update since the last reply"
        );
        // Held by a Stop, it is no update the host left unanswered: it doesn't turn Away.
        let held = tick(&s, 2_000 + 11 * 60_000, false);
        assert_eq!(held.mode, Mode::Here);
        fs::write(s.plow.join("unknown"), "").unwrap();
        tick(&s, 2_000 + 12 * 60_000, true);
        assert_eq!(sends(&s.plow).len(), 1);
        fs::remove_file(s.plow.join("unknown")).unwrap();
        // As after a restart: a new reader of the same saved state.
        let again = Presence::new(s.rig.bridge.store().dir().to_path_buf());
        again
            .tick(&s.rig.bridge, &s.threads, 2_000 + 13 * 60_000, &|| true)
            .unwrap();
        tick(&s, 2_000 + 14 * 60_000, true);
        assert_eq!(
            sends(&s.plow).len(),
            1,
            "an unconfirmed send is never sent again"
        );
    }

    #[test]
    fn going_away_drops_a_responding_here_not_yet_tried() {
        let s = setup();
        route(&s);
        imessage(&s, IMSG, 2_000, "cht_me");
        tick(&s, 3_000, false);
        s.presence.set(Mode::Away, 3_500, false).unwrap();
        tick(&s, 4_000, true);
        // Back Here, it isn't sent late either.
        s.presence.set(Mode::Here, 4_500, false).unwrap();
        tick(&s, 5_000, true);
        assert!(sends(&s.plow).is_empty(), "{:?}", sends(&s.plow));
    }

    #[test]
    fn a_reply_before_the_timer_keeps_it_here() {
        let s = setup();
        post(&s, "o1", 2_000, "Progress");
        host_says(&s, "m1", 3_000);
        let snap = tick(&s, 2_000 + 30 * 60_000, true);
        assert_eq!((snap.mode, snap.pending), (Mode::Here, 0));
        assert!(sends(&s.plow).is_empty());
    }

    #[test]
    fn stop_holds_copies_and_an_unconfirmed_send_is_never_retried() {
        let s = setup();
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        post(&s, "o1", 2_000, "Update");
        tick(&s, 3_000, false);
        assert!(sends(&s.plow).is_empty(), "Stop sends nothing");

        fs::write(s.plow.join("unknown"), "").unwrap();
        let snap = tick(&s, 4_000, true);
        assert_eq!(sends(&s.plow).len(), 1);
        assert!(
            snap.problem.as_deref().is_some_and(|p| !p.contains("held")),
            "one part: nothing held, {snap:?}"
        );
        assert!(
            !snap.can_retry,
            "an uncertain copy is not offered for retry"
        );
        fs::remove_file(s.plow.join("unknown")).unwrap();
        s.presence.retry(5_000, false).unwrap();
        tick(&s, 6_000, true);
        assert_eq!(sends(&s.plow).len(), 1, "uncertain stays unsent");
    }

    fn shots(n: usize) -> String {
        let img = base64::engine::general_purpose::STANDARD.encode(PNG);
        (0..n)
            .map(|i| format!("![s{i}](data:image/png;base64,{img})\n"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn a_retried_copy_sends_every_screenshot_in_groups_of_four() {
        let s = setup();
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        post(&s, "o1", 2_000, &format!("Five shots\n\n{}", shots(5)));
        fs::write(s.plow.join("nolist"), "").unwrap();
        let snap = tick(&s, 3_000, true);
        assert!(snap.can_retry && sends(&s.plow).is_empty(), "{snap:?}");
        tick(&s, 4_000, true);
        assert!(sends(&s.plow).is_empty(), "a failed copy waits for Retry");

        fs::remove_file(s.plow.join("nolist")).unwrap();
        s.presence.retry(5_000, false).unwrap();
        let snap = tick(&s, 6_000, true);
        let sent = sends(&s.plow);
        assert_eq!(sent.len(), 2, "{sent:?}");
        assert_eq!(sent[0].0.matches("--file").count(), 4);
        assert_eq!(sent[1].0.matches("--file").count(), 1);
        assert!(
            sent[1].1.contains("more screenshots (2/2)"),
            "{}",
            sent[1].1
        );
        assert!(
            snap.last_delivery.is_some() && snap.problem.is_none(),
            "{snap:?}"
        );
    }

    #[test]
    fn after_an_unconfirmed_part_the_rest_of_that_update_is_held() {
        let s = setup();
        s.presence.set(Mode::Away, 1_500, false).unwrap();
        post(&s, "o1", 2_000, &format!("Five shots\n\n{}", shots(5)));
        fs::write(s.plow.join("unknown"), "").unwrap();
        tick(&s, 3_000, true);
        fs::remove_file(s.plow.join("unknown")).unwrap();
        let snap = tick(&s, 4_000, true);
        assert_eq!(
            sends(&s.plow).len(),
            1,
            "part 2 doesn't follow an unconfirmed part 1"
        );
        assert_eq!(snap.pending, 0);
        assert!(
            snap.problem
                .as_deref()
                .is_some_and(|p| p.contains("held the rest")),
            "{snap:?}"
        );
        assert!(!snap.can_retry);
        // As the message says, a reply in Yoke clears it.
        host_says(&s, "m1", 5_000);
        assert!(tick(&s, 6_000, true).problem.is_none());
    }

    fn wait_for(what: impl Fn() -> bool) -> bool {
        let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < until {
            if what() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        what()
    }

    #[test]
    fn the_background_loop_sends_an_away_copy_with_no_window_asking() {
        use crate::stop::Halt;
        let s = std::sync::Arc::new(setup());
        s.presence
            .set(Mode::Away, crate::chat::now_ms(), false)
            .unwrap();
        post(&s, "o1", crate::chat::now_ms(), "Finished the build");
        let t = std::sync::Arc::clone(&s);
        let looping = PresenceLoop::new(std::time::Duration::from_millis(20), move || {
            t.presence
                .tick(&t.rig.bridge, &t.threads, crate::chat::now_ms(), &|| true)
                .unwrap();
        });
        looping.start();
        let started = || fs::read_dir(s.plow.join("sends")).unwrap().count();
        assert!(wait_for(|| started() == 1));
        looping.halt();
        looping.settle();
        assert_eq!(sends(&s.plow).len(), 1, "never sent twice");
        assert!(sends(&s.plow)[0].1.contains("Finished the build"));
    }

    #[test]
    fn a_stop_halts_the_loop_within_a_tick_and_resume_starts_it_again() {
        use crate::stop::Halt;
        use std::sync::atomic::AtomicUsize;
        let ticks = std::sync::Arc::new(AtomicUsize::new(0));
        let counted = std::sync::Arc::clone(&ticks);
        let every = std::time::Duration::from_secs(60);
        let looping = PresenceLoop::new(every, move || {
            counted.fetch_add(1, Ordering::SeqCst);
        });
        looping.start();
        assert!(wait_for(|| ticks.load(Ordering::SeqCst) == 1));

        // Mid-wait, a tick being far longer than the test: the halt still ends the loop now.
        let halted_at = std::time::Instant::now();
        looping.halt();
        assert!(crate::stop::wait_ended(
            &looping.loops,
            std::time::Duration::from_secs(2)
        ));
        assert!(halted_at.elapsed() < std::time::Duration::from_secs(1));
        looping.start();
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert_eq!(
            ticks.load(Ordering::SeqCst),
            1,
            "a halted loop doesn't start"
        );

        looping.settle();
        looping.resume();
        assert!(
            wait_for(|| ticks.load(Ordering::SeqCst) == 2),
            "Resume ticks again"
        );
        looping.halt();
        looping.settle();
    }

    #[test]
    fn a_tick_that_outlives_its_halt_ends_instead_of_ticking_beside_the_next_loop() {
        use crate::stop::Halt;
        let (release, held) = std::sync::mpsc::channel::<()>();
        let held = Mutex::new(Some(held));
        let ticks = std::sync::Arc::new(Mutex::new(Vec::new()));
        let seen = std::sync::Arc::clone(&ticks);
        let looping = PresenceLoop::new(std::time::Duration::from_millis(20), move || {
            seen.lock().unwrap().push(std::thread::current().id());
            // The first tick hangs, as a slow Plow can, until the test lets it go.
            let first = held.lock().unwrap().take();
            if let Some(h) = first {
                h.recv().unwrap();
            }
        });
        looping.start();
        looping.start();
        assert_eq!(
            looping.loops.lock().unwrap().len(),
            1,
            "one start per generation"
        );
        assert!(wait_for(|| ticks.lock().unwrap().len() == 1));
        let stale = ticks.lock().unwrap()[0];

        // Settle gave up on the hung tick; Resume goes ahead beside it.
        looping.halt();
        looping.resume();
        assert!(
            wait_for(|| ticks.lock().unwrap().len() >= 3),
            "the new loop ticks"
        );
        release.send(()).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(200));
        looping.halt();
        assert!(crate::stop::wait_ended(
            &looping.loops,
            std::time::Duration::from_secs(2)
        ));
        let by_stale = ticks
            .lock()
            .unwrap()
            .iter()
            .filter(|t| **t == stale)
            .count();
        assert_eq!(by_stale, 1, "the stale loop never ticked again");
    }

    #[test]
    fn a_panicking_tick_is_logged_and_the_loop_keeps_ticking() {
        use crate::stop::Halt;
        use std::sync::atomic::AtomicUsize;
        let ticks = std::sync::Arc::new(AtomicUsize::new(0));
        let counted = std::sync::Arc::clone(&ticks);
        let looping = PresenceLoop::new(std::time::Duration::from_millis(20), move || {
            if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                panic!("a broken tick");
            }
        });
        looping.start();
        assert!(wait_for(|| ticks.load(Ordering::SeqCst) >= 2));
        looping.halt();
        looping.settle();
    }

    #[test]
    fn a_tick_that_cant_read_the_projects_shows_a_problem_until_one_can() {
        let s = setup();
        let projects = s.rig.bridge.store().dir().join("projects.json");
        let saved = fs::read(&projects).unwrap();
        fs::write(&projects, "not json").unwrap();
        assert!(s
            .presence
            .tick(&s.rig.bridge, &s.threads, 2_000, &|| true)
            .is_err());
        let problem = s.presence.state(2_000, false).unwrap().problem;
        assert_eq!(
            problem.as_deref(),
            Some("Yoke couldn't check for new updates. The app log has the details.")
        );
        assert_eq!(
            s.presence.state(2_000, true).unwrap().problem,
            None,
            "not while stopped"
        );
        fs::write(&projects, saved).unwrap();
        assert_eq!(tick(&s, 3_000, true).problem, None);
    }

    #[test]
    fn the_global_stop_governs_the_loop() {
        use std::sync::atomic::AtomicUsize;
        let d = tempfile::tempdir().unwrap();
        let stop = std::sync::Arc::new(crate::stop::Stop::load(d.path()));
        let ticks = std::sync::Arc::new(AtomicUsize::new(0));
        let counted = std::sync::Arc::clone(&ticks);
        let looping = PresenceLoop::new(std::time::Duration::from_millis(20), move || {
            counted.fetch_add(1, Ordering::SeqCst);
        });
        stop.govern(std::sync::Arc::clone(&looping) as std::sync::Arc<dyn crate::stop::Halt>);
        looping.start();
        assert!(wait_for(|| ticks.load(Ordering::SeqCst) >= 1));

        stop.stop("key");
        assert!(crate::stop::wait_ended(
            &looping.loops,
            std::time::Duration::from_secs(2)
        ));
        let stopped_at = ticks.load(Ordering::SeqCst);
        stop.resume(&[]).unwrap();
        assert!(
            wait_for(|| ticks.load(Ordering::SeqCst) > stopped_at),
            "Resume ticks again"
        );
        stop.stop("key");
        assert!(crate::stop::wait_ended(
            &looping.loops,
            std::time::Duration::from_secs(2)
        ));
    }
}

#[cfg(test)]
mod hands_feedback_tests {
    use super::*;
    #[test]
    fn routine_reviewed_posts_stay_in_yoke_and_urgent_posts_remain_eligible() {
        let quiet = Event::Posted {
            id: "quiet".into(),
            at: 1,
            file: "quiet.md".into(),
            text: "<!-- yoke:quiet -->\nAdded to your Hands list.".into(),
            by_concierge: false,
            answers: None,
        };
        assert!(feedback("p", &[], &quiet, &Names::default(), false).is_none());
        let urgent = Event::Posted {
            id: "urgent".into(),
            at: 2,
            file: "urgent.md".into(),
            text: "<!-- yoke:needs-answer -->\nA decision cannot wait.".into(),
            by_concierge: false,
            answers: None,
        };
        assert!(feedback("p", &[], &urgent, &Names::default(), false).is_some());
    }

    #[test]
    fn a_note_that_a_message_may_not_have_arrived_stays_in_yoke_urgent_or_not() {
        let note = crate::chat::unconfirmed_note("AD");
        for text in [format!("<!-- yoke:urgent -->\n{note}"), note] {
            let post = Event::Posted {
                id: "n1".into(),
                at: 1,
                file: crate::chat::unconfirmed_file("m1"),
                text,
                by_concierge: false,
                answers: None,
            };
            assert!(feedback("p", &[], &post, &Names::default(), false).is_none());
        }
    }
}

/// Attention markers are leading protocol data; an urgent request overrides quiet.
fn feedback_markers(mut text: &str) -> (bool, bool, &str) {
    let mut quiet = false;
    let mut urgent = false;
    loop {
        text = text.trim_start();
        if let Some(rest) = text.strip_prefix("<!-- yoke:quiet -->") {
            quiet = true;
            text = rest;
        } else if let Some(rest) = text
            .strip_prefix("<!-- yoke:urgent -->")
            .or_else(|| text.strip_prefix("<!-- yoke:needs-answer -->"))
        {
            urgent = true;
            text = rest;
        } else if let Some(rest) = text.strip_prefix("<!-- yoke:room-conversation -->") {
            text = rest;
        } else {
            break;
        }
    }
    (quiet && !urgent, urgent, text)
}
