//! Read-only capture of source history, with observed rosters for older runtimes. The
//! cursor advances only after the chat append; stable source keys make retries
//! safe when a process stops between the append and its checkpoint write.

use super::*;
use crate::store::{read_json, write_json, LOCAL};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

/// Appended to a ticket or report whose source time is unknown; Yoke's words, not the agent's.
pub(crate) const OBSERVED_NOTE: &str =
    "\n\nSource time unavailable; the shown time is when Yoke first observed this record.";

#[derive(Default, Deserialize, Serialize)]
struct Checkpoint {
    kitchen: String,
    cursor: Option<String>,
    roster: BTreeMap<String, RosterEntry>,
    #[serde(default)]
    source_lifecycle: bool,
    #[serde(default)]
    external_tickets: BTreeSet<String>,
    /// Tickets that handed an agent an answer.
    #[serde(default)]
    answer_tickets: BTreeSet<String>,
}

#[derive(Deserialize, Serialize)]
struct RosterEntry {
    execution: String,
    ready: bool,
    baseline: bool,
    /// Whether its newest report says a job it started still runs, passing over those filed while
    /// it waits at a permission prompt; None before its first.
    #[serde(default)]
    job_left: Option<bool>,
}

#[derive(Deserialize)]
struct Snapshot {
    kitchen_id: String,
    #[serde(default)]
    cursor: Option<String>,
    agents: Vec<View>,
    tickets: Vec<Ticket>,
    reports: Vec<Report>,
    /// Absent on older runtimes; an empty supported feed is authoritative too.
    #[serde(default)]
    lifecycle: Option<Vec<SourceLifecycle>>,
}
#[derive(Deserialize)]
struct SourceLifecycle {
    id: String,
    /// Unix seconds, as emitted by the runtime status protocol.
    at: u64,
    execution: String,
    kind: LifecycleKind,
    agent: String,
    #[serde(default)]
    reason: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum LifecycleKind {
    Hired,
    ClockedOut,
}

#[derive(Deserialize)]
struct View {
    agent: Agent,
}
#[derive(Deserialize)]
struct Agent {
    name: String,
    execution: String,
    ready: bool,
    #[serde(default)]
    backend: Option<String>,
    #[serde(default)]
    transcript: Option<String>,
    #[serde(default)]
    session: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    account: Option<String>,
    #[serde(default)]
    blocked: Option<serde_json::Value>,
    #[serde(default)]
    paused: Option<serde_json::Value>,
}
#[derive(Deserialize)]
struct Ticket {
    id: String,
    #[serde(default)]
    full_id: Option<String>,
    cook: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    text: String,
    #[serde(default)]
    queued_at: Option<u64>,
}
// Kitchen's acknowledged flag means the sous received a report, not that a
// person answered its question. Preserve explicit human-action markers.
#[derive(Deserialize)]
struct Report {
    #[serde(default)]
    ticket: Option<String>,
    id: String,
    #[serde(default)]
    full_id: Option<String>,
    cook: String,
    text: String,
    #[serde(default)]
    received_at: Option<u64>,
}

/// A failure's kind without its text, for a log line.
pub(super) fn error_kind(error: &BridgeError) -> &'static str {
    match error {
        BridgeError::Unreachable(_) => "unreachable",
        BridgeError::Timeout(_) => "timed out",
        BridgeError::Parse(_) => "unreadable status",
        BridgeError::MissingTool(_) => "no swarm runtime",
        _ => "runtime error",
    }
}

fn key(project: &str, kitchen: &str, kind: &str, source: &str) -> String {
    let bytes = serde_json::to_vec(&(project, kitchen, kind, source)).unwrap();
    let digest = Sha256::digest(bytes);
    // Stable source identity in the same ULID syntax as other chat references.
    ulid::Ulid::from_bytes(digest[..16].try_into().unwrap()).to_string()
}

/// How often a project's agent activity is read outside the chat poll of a swarm on this Mac:
/// on another Mac each read is an SSH call, and the polls run every few seconds.
const REMOTE_EVERY: Duration = Duration::from_secs(30);
/// How often the activity of a swarm on this Mac is read at most: each read is a `kitchen`
/// process its supervisor answers, and the chat poll runs every few seconds.
const LOCAL_EVERY: Duration = Duration::from_secs(15);
/// How long the paced reads leave a project alone after one failed: its Mac is asleep, out of
/// reach, or runs a kitchen too old for full status.
const REMOTE_BACKOFF: Duration = Duration::from_secs(300);

/// How long a project whose swarm isn't open is left alone before its activity is read again,
/// on this Mac too: a closed swarm has no agents running, and each read is a process to start.
const CLOSED_RECHECK: Duration = Duration::from_secs(300);

/// Marks a project's activity as being read until dropped.
struct Capturing<'a> {
    set: &'a Mutex<HashSet<String>>,
    thread: String,
}

impl Drop for Capturing<'_> {
    fn drop(&mut self) {
        self.set
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.thread);
    }
}

/// The key a poll's errors carry a project's activity failure under, apart from its messages.
pub(crate) fn activity_key(thread: &str) -> String {
    format!("activity:{thread}")
}

impl Threads {
    /// Host-only observation of the project's swarm, on this Mac or over SSH on another; a
    /// project on another Mac is left alone while `stopped` says everything is stopped. The
    /// latest failure to read it rides along under `activity_key` until a read works, and
    /// never discards replies arriving through their normal channel.
    pub fn poll_with_activity(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        since: Option<u64>,
        stopped: &dyn Fn() -> bool,
    ) -> Result<Polled> {
        self.capture_activity(bridge, thread, stopped, false);
        let mut result = self.poll_since(bridge, thread, since)?;
        result.errors.extend(self.activity_error(thread));
        Ok(result)
    }

    /// Reads the project's activity when it is due, on this Mac or another, for the poll that
    /// runs for every project whether or not a message waits for an answer, so agents talking
    /// among themselves still reach the log and a kept failure is checked again.
    pub fn poll_every_activity(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        stopped: &dyn Fn() -> bool,
    ) {
        self.capture_activity(bridge, thread, stopped, true);
        if !stopped() {
            self.name_models(bridge, thread);
        }
        // Independent of delivery and of the lock that serializes local appends.
        let key = format!("archive:{thread}");
        if stopped()
            || !self
                .audit
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key.clone())
        {
            return;
        }
        let _guard = Capturing {
            set: &self.audit,
            thread: key.clone(),
        };
        let result = crate::storage::archive(bridge.store(), thread, stopped);
        let mut errors = self
            .activity_errors
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match result {
            Ok(()) => {
                errors.remove(&key);
            }
            Err(error) => {
                let why = match error {
                    BridgeError::Refused(text) => text,
                    _ => "Check this Mac’s storage.".into(),
                };
                errors.insert(
                    key,
                    format!("Chat archive behind. The log is on this Mac. {why} Yoke will retry."),
                );
            }
        }
    }

    /// The project's latest activity failure, keyed for a poll's errors.
    pub(crate) fn activity_error(&self, thread: &str) -> Option<(String, String)> {
        let errors = self
            .activity_errors
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let messages = [errors.get(thread), errors.get(&format!("archive:{thread}"))];
        let why = messages
            .into_iter()
            .flatten()
            .cloned()
            .collect::<Vec<_>>()
            .join(" ");
        (!why.is_empty()).then(|| (activity_key(thread), why))
    }

    /// Whether the last read of the project's activity failed, so its newest reports may be missing.
    pub(crate) fn activity_unread(&self, thread: &str) -> bool {
        self.activity_stale
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(thread)
    }

    /// Whether `cook`'s newest report says a job it started still runs, one the thread leaves out
    /// (on another swarm's work, or Yoke's own notice) included. None: none read yet.
    pub(crate) fn job_left(&self, thread: &str, cook: &str) -> Option<bool> {
        let path = self.dir.join("agent-audit").join(format!("{thread}.json"));
        let read: Option<Checkpoint> = read_json(&path).ok()?;
        read?.roster.get(cook)?.job_left
    }

    /// Reads the project's activity into its thread, keeping a failure for the polls to show.
    fn capture_activity(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        stopped: &dyn Fn() -> bool,
        every_project: bool,
    ) {
        let Ok(projects) = bridge.store().load_projects() else {
            return;
        };
        let Some(project) = projects
            .unwrap_or_default()
            .into_iter()
            .find(|p| p.id == thread && p.kitchen.is_named())
        else {
            return;
        };
        let host = project.kitchen.host.clone();
        let remote = host != LOCAL;
        // Claimed first, so a poll that finds the read already running doesn't use up its turn.
        let Some(_capturing) = self.start_capture(thread) else {
            return;
        };
        if self
            .closed_swarms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(thread)
            .is_some_and(|at| Instant::now() < *at)
        {
            return;
        }
        // Looked at before either turn is taken, so a read that must wait uses up neither.
        if !remote
            && self
                .local_activity
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(thread)
                .is_some_and(|at| Instant::now() < *at)
        {
            return;
        }
        // The chat poll reads this Mac's swarm whenever it is due; any other read waits its turn.
        if (remote || every_project) && !self.remote_due(thread, stopped()) {
            return;
        }
        if !remote && !self.local_due(thread) {
            return;
        }
        let read = self.capture_from(bridge, &project, thread, stopped);
        let mut errors = self
            .activity_errors
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut stale = self
            .activity_stale
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Err(error) = read else {
            errors.remove(thread);
            stale.remove(thread);
            self.closed_swarms
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(thread);
            return;
        };
        stale.insert(thread.into());
        drop(stale);
        // A read Stop cut short isn't a failure, and is due again after Resume.
        if stopped() {
            for next in [&self.remote_activity, &self.local_activity] {
                next.lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(thread);
            }
            return;
        }
        // A swarm that isn't open has no agents running: nothing to show or log, and nothing to
        // read until it may have opened.
        if crate::kitchen_revive::not_open(&error).is_some() {
            errors.remove(thread);
            self.closed_swarms
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(thread.into(), Instant::now() + CLOSED_RECHECK);
            return;
        }
        // The runtime's own words can name another Mac's paths: the log keeps only the kind.
        eprintln!(
            "yoke: reading agent activity on {host} failed ({})",
            error_kind(&error)
        );
        self.remote_activity
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(thread.into(), Instant::now() + REMOTE_BACKOFF);
        if !remote {
            errors.insert(
                thread.into(),
                "Couldn't read the agents' activity on this Mac.".into(),
            );
            return;
        }
        // An unreachable Mac already shows in the project's own state.
        if matches!(error, BridgeError::Unreachable(_) | BridgeError::Timeout(_)) {
            return;
        }
        errors.insert(
            thread.into(),
            format!(
                "Couldn't read the agents' activity on {host}. Yoke tries again in five minutes."
            ),
        );
    }

    /// Claims the project for one capture, or None while another poll is reading it.
    fn start_capture(&self, thread: &str) -> Option<Capturing<'_>> {
        let mut set = self.audit.lock().unwrap_or_else(|e| e.into_inner());
        if !set.insert(thread.to_string()) {
            return None;
        }
        Some(Capturing {
            set: &self.audit,
            thread: thread.to_string(),
        })
    }

    /// Let the next poll read a swarm on this Mac again, as if [`LOCAL_EVERY`] had passed.
    #[cfg(test)]
    pub(crate) fn local_read_due(&self) {
        self.local_activity.lock().unwrap().clear();
    }

    /// Whether a project on this Mac may have its activity read now, and if so, when next.
    fn local_due(&self, thread: &str) -> bool {
        let now = Instant::now();
        let mut next = self
            .local_activity
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if next.get(thread).is_some_and(|at| now < *at) {
            return false;
        }
        next.insert(thread.into(), now + LOCAL_EVERY);
        true
    }

    /// Whether a project on another Mac may have its activity read now, and if so, when next.
    fn remote_due(&self, thread: &str, stopped: bool) -> bool {
        if stopped {
            return false;
        }
        let now = Instant::now();
        let mut next = self
            .remote_activity
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if next.get(thread).is_some_and(|at| now < *at) {
            return false;
        }
        next.insert(thread.into(), now + REMOTE_EVERY);
        true
    }

    fn capture_from(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        thread: &str,
        stopped: &dyn Fn() -> bool,
    ) -> Result<()> {
        check_name(thread)?;
        let path = self.dir.join("agent-audit").join(format!("{thread}.json"));
        let previous: Option<Checkpoint> = read_json(&path)?;
        let fetch = |cursor: Option<&str>| -> Result<Snapshot> {
            let mut args = vec!["status", "--full"];
            if let Some(cursor) = cursor {
                args.extend(["--since", cursor]);
            }
            let text = bridge.kitchen_call_until(
                &project.kitchen.host,
                &project.kitchen.name,
                &args,
                stopped,
            )?;
            serde_json::from_str(&text)
                .map_err(|e| BridgeError::Parse(format!("agent activity status --full: {e}")))
        };
        let cursor = previous.as_ref().and_then(|c| c.cursor.as_deref());
        let asked = now_ms();
        let mut snapshot = match fetch(cursor) {
            Ok(snapshot) => snapshot,
            // An expired cursor is refused; a Mac out of reach, or a swarm that isn't open, would
            // only fail again.
            Err(error @ (BridgeError::Unreachable(_) | BridgeError::Timeout(_))) => {
                return Err(error)
            }
            Err(error) if crate::kitchen_revive::not_open(&error).is_some() => return Err(error),
            Err(_) if cursor.is_some() => fetch(None)?,
            Err(error) => return Err(error),
        };
        if cursor.is_some()
            && previous
                .as_ref()
                .is_some_and(|p| p.kitchen != snapshot.kitchen_id)
        {
            snapshot = fetch(None)?;
        }
        self.time_pickups(project, &snapshot, asked);
        let lead = (snapshot.agents.iter().map(|v| &v.agent))
            .find(|a| a.name == "sous")
            .map(|a| reply_model::Lead {
                backend: a.backend.clone().unwrap_or_default(),
                transcript: a.transcript.clone().unwrap_or_default(),
                session: a.session.clone().unwrap_or_default(),
            });
        self.ingest_activity(project, snapshot, previous, &path)?;
        if let Some(lead) = lead {
            let mut leads = self.leads.lock().unwrap_or_else(|e| e.into_inner());
            leads.insert(project.id.clone(), lead);
        }
        Ok(())
    }

    /// Notes which people's messages this read, asked for at `asked`, shows taken up.
    fn time_pickups(&self, project: &Project, snapshot: &Snapshot, asked: u64) {
        use crate::message_timing::{Seen, Who};
        let changed: Vec<Seen> = (snapshot.tickets.iter())
            .map(|t| {
                let agent = (snapshot.agents.iter())
                    .map(|v| &v.agent)
                    .find(|a| a.name == t.cook);
                Seen {
                    ticket: &t.id,
                    full_id: t.full_id.as_deref(),
                    status: &t.status,
                    held: agent.is_some_and(|a| a.blocked.is_some() || a.paused.is_some()),
                    who: Who {
                        agent: Some(t.cook.clone()),
                        model: agent.and_then(|a| a.model.clone()),
                        account: agent.and_then(|a| a.account.clone()),
                    },
                }
            })
            .collect();
        self.timing
            .look(self.app_dir(), &project.id, asked, now_ms(), &changed);
    }

    fn ingest_activity(
        &self,
        project: &Project,
        snapshot: Snapshot,
        previous: Option<Checkpoint>,
        path: &Path,
    ) -> Result<()> {
        let _write = self.write.lock().unwrap_or_else(|e| e.into_inner());
        let history = self.load(&project.id)?;
        let mut seen: HashSet<String> = history
            .iter()
            .filter_map(|e| match e {
                Event::AgentChat { id, .. } => Some(id.clone()),
                _ => None,
            })
            .collect();
        let chief = if project.chief.is_empty() {
            "Concierge"
        } else {
            &project.chief
        };
        let peer = |name: &str| AgentPeer {
            name: if name == "sous" {
                chief.into()
            } else {
                name.into()
            },
            project: project.id.clone(),
            mac: None,
            session: false,
            person: false,
        };
        let source_lifecycle = snapshot.lifecycle.is_some()
            || previous
                .as_ref()
                .filter(|p| p.kitchen == snapshot.kitchen_id)
                .is_some_and(|p| p.source_lifecycle);
        let observed_ids: HashSet<_> = history
            .iter()
            .filter_map(|event| match event {
                Event::AgentChat {
                    id,
                    observed: Some(true),
                    activity: Some(AgentActivity::Hired | AgentActivity::ClockedOut),
                    ..
                } => Some(id.clone()),
                _ => None,
            })
            .collect();
        let now = now_ms();
        let mut fresh = Vec::new();
        let mut record = |kind: AgentActivity,
                          source: &str,
                          from: &str,
                          to: &str,
                          text: String,
                          at: Option<u64>| {
            let id = key(
                &project.id,
                &snapshot.kitchen_id,
                match kind {
                    AgentActivity::Ticket => "ticket",
                    AgentActivity::Report => "report",
                    AgentActivity::Hired => "hired",
                    AgentActivity::ClockedOut => "clocked_out",
                },
                source,
            );
            if seen.insert(id.clone()) {
                let text = if at.is_none()
                    && matches!(kind, AgentActivity::Ticket | AgentActivity::Report)
                {
                    format!("{text}{OBSERVED_NOTE}")
                } else {
                    text
                };
                fresh.push(Event::AgentChat {
                    id,
                    at: at.map(|t| t.saturating_mul(1000)).unwrap_or(now),
                    from: peer(
                        if matches!(kind, AgentActivity::Hired | AgentActivity::ClockedOut) {
                            "Yoke"
                        } else {
                            from
                        },
                    ),
                    to: peer(to),
                    text,
                    file: None,
                    reply_to: None,
                    is_final: true,
                    request_hash: None,
                    resend_of: None,
                    thread: None,
                    activity: Some(kind),
                    observed: matches!(kind, AgentActivity::Hired | AgentActivity::ClockedOut)
                        .then_some(!source_lifecycle),
                });
            }
        };
        let mut external_tickets = previous
            .as_ref()
            .filter(|p| p.kitchen == snapshot.kitchen_id)
            .map(|p| p.external_tickets.clone())
            .unwrap_or_default();
        // Yoke's own notices to agents are in the thread already, as Yoke's, with the ticket
        // each became: neither it nor the agent's report on it is the Concierge's work.
        let notices: HashSet<&str> = (history.iter())
            .filter_map(|e| match e {
                Event::Sent {
                    author,
                    ticket: Some(ticket),
                    ..
                } if author.role == crate::chat::Role::Notice => Some(ticket.as_str()),
                _ => None,
            })
            .collect();
        let notice = |id: &str, full: Option<&str>| {
            notices.contains(id) || full.is_some_and(|full| notices.contains(full))
        };
        // An answer Yoke handed an agent is there too, as the other agent's. What the agent then
        // reports is its own work, unless it says nothing.
        let mut answer_tickets = previous
            .as_ref()
            .filter(|p| p.kitchen == snapshot.kitchen_id)
            .map(|p| p.answer_tickets.clone())
            .unwrap_or_default();
        for ticket in &snapshot.tickets {
            if notice(&ticket.id, ticket.full_id.as_deref()) {
                continue;
            }
            if agent::handed_answer(&history, &project.id, &ticket.cook, &ticket.text) {
                answer_tickets.insert(ticket.id.clone());
                answer_tickets.extend(ticket.full_id.clone());
                continue;
            }
            if ticket.origin.is_some() {
                external_tickets.insert(ticket.id.clone());
                if let Some(full) = &ticket.full_id {
                    external_tickets.insert(full.clone());
                }
            }
            // Sous tickets include human messages and cross-project transport;
            // those already have their own records, not a second audit copy.
            if ticket.cook == "sous" || ticket.origin.is_some() {
                continue;
            }
            record(
                AgentActivity::Ticket,
                ticket.full_id.as_deref().unwrap_or(&ticket.id),
                ticket.from.as_deref().unwrap_or("sous"),
                &ticket.cook,
                ticket.text.clone(),
                ticket.queued_at,
            );
        }
        for report in &snapshot.reports {
            if report.cook == "sous"
                || report.ticket.as_ref().is_some_and(|id| {
                    external_tickets.contains(id)
                        || notice(id, None)
                        || (report.text.trim() == "SILENT" && answer_tickets.contains(id))
                })
            {
                continue;
            }
            // Older Kitchen releases expose a variable-length display prefix.
            // Include stable content in that fallback instead of trusting it as
            // the full report identity.
            let fallback = serde_json::to_string(&(
                &report.id.chars().take(8).collect::<String>(),
                &report.cook,
                report.received_at,
                &report.text,
            ))
            .unwrap();
            record(
                AgentActivity::Report,
                report.full_id.as_deref().unwrap_or(&fallback),
                &report.cook,
                "sous",
                report.text.clone(),
                report.received_at,
            );
        }
        let baseline = previous
            .as_ref()
            .filter(|p| p.kitchen == snapshot.kitchen_id);
        let roster: BTreeMap<_, _> = snapshot
            .agents
            .iter()
            .filter(|v| v.agent.name != "sous")
            .map(|v| {
                let agent = &v.agent;
                let old = baseline
                    .and_then(|p| p.roster.get(&agent.name))
                    .filter(|old| old.execution == agent.execution);
                let newest = (snapshot.reports.iter())
                    .filter(|r| r.cook == agent.name && !crate::retire_finished::at_prompt(&r.text))
                    .max_by_key(|r| r.received_at);
                (
                    agent.name.clone(),
                    RosterEntry {
                        job_left: newest
                            .map(|r| crate::retire_finished::left_running(&r.text))
                            .or_else(|| old.and_then(|old| old.job_left)),
                        execution: agent.execution.clone(),
                        ready: agent.ready || old.is_some_and(|old| old.ready),
                        baseline: baseline.is_none() || old.is_some_and(|old| old.baseline),
                    },
                )
            })
            .collect();
        // Initial agents establish a baseline, including pending starts. Only
        // confirmed ready executions can leave or join the activity stream;
        // failed bootstraps and resumes must not manufacture lifecycle events.
        if let Some(events) = &snapshot.lifecycle {
            for event in events.iter().filter(|event| event.agent != "sous") {
                let (kind, text) = match event.kind {
                    LifecycleKind::Hired => (
                        AgentActivity::Hired,
                        "This agent was added to the project roster.",
                    ),
                    LifecycleKind::ClockedOut if event.reason.as_deref() == Some("replaced") => (
                        AgentActivity::ClockedOut,
                        "This agent was removed from the roster when it was replaced.",
                    ),
                    LifecycleKind::ClockedOut => (
                        AgentActivity::ClockedOut,
                        "This agent was removed from the project roster.",
                    ),
                };
                let legacy_kind = match kind {
                    AgentActivity::Hired => "hired",
                    _ => "clocked_out",
                };
                if observed_ids.contains(&key(
                    &project.id,
                    &snapshot.kitchen_id,
                    legacy_kind,
                    &event.execution,
                )) {
                    continue;
                }
                record(kind, &format!("source:{}", event.id), "Yoke", &event.agent,
                    format!("{text}\n\nRecorded by the swarm runtime at the time of the change. The requester was not recorded."), Some(event.at));
            }
        } else if let Some(old) = baseline.filter(|_| !source_lifecycle) {
            for (name, entry) in &old.roster {
                if entry.ready
                    && !roster
                        .get(name)
                        .is_some_and(|new| new.execution == entry.execution)
                {
                    record(AgentActivity::ClockedOut, &entry.execution, "sous", name, "This agent execution left the project roster. Observed by Yoke; the swarm runtime does not retain the exact stop time.".into(), None);
                }
            }
            for (name, entry) in &roster {
                if entry.ready
                    && !entry.baseline
                    && !old
                        .roster
                        .get(name)
                        .is_some_and(|old| old.execution == entry.execution && old.ready)
                {
                    record(AgentActivity::Hired, &entry.execution, "sous", name, "A new agent execution joined the project roster. Observed by Yoke; the swarm runtime does not retain the exact start time.".into(), None);
                }
            }
        }
        fresh.sort_by_key(|e| match e {
            Event::AgentChat { at, .. } => *at,
            _ => 0,
        });
        self.append(&project.id, &fresh)?;
        write_json(
            path,
            &Checkpoint {
                kitchen: snapshot.kitchen_id,
                cursor: snapshot.cursor,
                roster,
                source_lifecycle,
                external_tickets,
                answer_tickets,
            },
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    fn snapshot() -> serde_json::Value {
        serde_json::json!({"kitchen_id":"K", "cursor":"epoch.1", "agents":[
            {"agent":{"name":"sous","execution":"S","ready":true}},
            {"agent":{"name":"eng","execution":"E1","ready":true}}
        ], "tickets":[
            {"id":"ticket1","full_id":"ticket1-full","cook":"eng","from":"sous","text":"Build the map","queued_at":100},
            {"id":"human","cook":"sous","text":"A human asks","queued_at":99}
        ], "reports":[
            {"id":"report1","full_id":"report1-full","cook":"eng","text":"<!-- yoke:needs-answer -->\nPlease approve the design","received_at":101,"acknowledged":true,"sent_to":"sous-session"}
        ]})
    }

    fn ingest(t: &Threads, p: &Project, value: serde_json::Value) -> Result<()> {
        let path = t.dir.join("agent-audit").join(format!("{}.json", p.id));
        let old = read_json(&path)?;
        t.ingest_activity(p, serde_json::from_value(value).unwrap(), old, &path)
    }

    #[test]
    fn an_answer_handed_to_an_agent_is_not_read_back_as_the_leads_ticket() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let peer = |name: &str, project: &str| serde_json::json!({"name":name,"project":project});
        let line = |id: &str, from, to, reply: Option<&str>| -> Event {
            serde_json::from_value(serde_json::json!({
                "type":"agent_chat", "id":id, "at":1, "from":from, "to":to, "text":"Green.",
                "file":format!("{id}.md"), "reply_to":reply, "is_final":reply.is_some()
            }))
            .unwrap()
        };
        let (eng, ap) = (peer("eng", &p.id), peer("AP", "other"));
        let answer = line("a1", ap.clone(), eng.clone(), Some("r1"));
        t.append(&p.id, &[line("r1", eng, ap, None), answer.clone()])
            .unwrap();
        let words = crate::agent_transport::Message::try_from(answer)
            .unwrap()
            .answer_ticket(("r1", "Green."));
        let handed = format!("{words}\n\n{}", crate::waiting::ahead(&p.id, "eng"));
        let changed = handed.replace("Green", "Red");
        let added = format!("{handed}\n\nSo drop the old tables.");
        let mut swarm = snapshot();
        swarm["tickets"] = serde_json::json!([
            {"id":"t1","full_id":"t1-full","cook":"eng","text":handed,"queued_at":100},
            // Words that aren't what Yoke sent, or not all, are the lead's own.
            {"id":"t2","cook":"eng","from":"sous","text":changed,"queued_at":101},
            {"id":"t3","cook":"eng","from":"sous","text":added,"queued_at":102}
        ]);
        swarm["reports"] = serde_json::json!([]);
        ingest(&t, &p, swarm.clone()).unwrap();
        // The report can come in a later read, without its ticket.
        swarm["tickets"] = serde_json::json!([]);
        swarm["reports"] = serde_json::json!([
            {"ticket":"t1","id":"report1","cook":"eng","text":"SILENT","received_at":102},
            {"ticket":"t1","id":"report2","cook":"eng","text":"It's green, so I merged.","received_at":103}
        ]);
        ingest(&t, &p, swarm).unwrap();
        let read_back: Vec<_> = (t.load(&p.id).unwrap().into_iter())
            .skip(2)
            .map(|e| match e {
                Event::AgentChat { text, activity, .. } => (activity, text),
                e => panic!("{e:?}"),
            })
            .collect();
        assert_eq!(
            read_back,
            [
                (Some(AgentActivity::Ticket), changed),
                (Some(AgentActivity::Ticket), added),
                (
                    Some(AgentActivity::Report),
                    "It's green, so I merged.".to_string()
                )
            ]
        );
    }

    #[test]
    fn yokes_notice_to_an_agent_is_kept_as_yokes_and_its_ticket_and_report_are_not_read_back() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let line = "task-1 (Ship it) is done. You're on its Informed list.";
        let ticket = rig.bridge.send_notice(&p, "eng", line).unwrap();
        assert_eq!(ticket.as_deref(), Some("t1"));
        t.record_notice(&p, Some("eng"), ticket, line).unwrap();
        let sent: Vec<_> = (rig.calls().into_iter())
            .filter_map(|args| Some(args[args.iter().position(|a| a == "ticket")?..].to_vec()))
            .collect();
        assert_eq!(
            sent,
            [vec![
                "ticket".to_string(),
                "--kitchen".into(),
                "chef".into(),
                "--".into(),
                "eng".into(),
                format!(
                    "{}\n\n{}",
                    crate::bridge::notice_body(line),
                    crate::waiting::ahead(&p.id, "eng")
                ),
            ]]
        );
        assert!(crate::bridge::notice_body(line).ends_with("exactly SILENT."));
        let mut swarm = snapshot();
        swarm["tickets"] = serde_json::json!([
            {"id":"t1","full_id":"t1-full","cook":"eng","text":crate::bridge::notice_body(line),"queued_at":100},
            {"id":"ticket2","cook":"eng","from":"sous","text":"Build the map","queued_at":101}
        ]);
        swarm["reports"] = serde_json::json!([
            {"ticket":"t1","id":"report1","cook":"eng","text":"SILENT","received_at":102}
        ]);
        ingest(&t, &p, swarm).unwrap();
        let kept = t.load(&p.id).unwrap();
        assert_eq!(kept.len(), 2, "the notice and the other ticket: {kept:?}");
        assert!(matches!(
            &kept[0],
            Event::Sent { author, cook: Some(cook), text, ticket: Some(ticket), unwatched: true, .. }
                if author.role == crate::chat::Role::Notice && author.name == "Yoke"
                    && cook == "eng" && ticket == "t1" && text == &format!("@eng {line}")
        ));
        assert!(
            matches!(&kept[1], Event::AgentChat { text, .. } if text == "Build the map"),
            "{:?}",
            kept[1]
        );
        assert!(open_messages(&kept, 103_000).is_empty());
        let (turns, _) = crate::sparkle::turns(&kept, "DROdio");
        assert!(
            turns
                .iter()
                .all(|turn| !turn.text.contains("Informed list")),
            "a notice is never sent to Memory"
        );
    }

    #[test]
    fn history_survives_reopen_once_and_never_becomes_work_to_dispatch() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "local", "/");
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        ingest(&t, &p, snapshot()).unwrap();
        let first = t.load(&p.id).unwrap();
        assert_eq!(first.len(), 2);
        for event in &first {
            let Event::AgentChat { id, .. } = event else {
                panic!("agent activity")
            };
            assert!(
                id.parse::<ulid::Ulid>().is_ok(),
                "chat references require ULID ids"
            );
        }
        assert_ne!(key("P1", "K", "ticket", "T"), key("P2", "K", "ticket", "T"));
        let json = serde_json::to_value(&first).unwrap();
        assert_eq!(json[0]["activity"], "ticket");
        assert_eq!(json[0]["at"], 100_000);
        assert_eq!(json[0]["from"]["name"], "AD");
        assert_eq!(json[0]["to"]["name"], "eng");
        assert_eq!(json[1]["activity"], "report");
        assert!(json[1]["text"]
            .as_str()
            .unwrap()
            .starts_with("<!-- yoke:needs-answer -->"));
        assert!(open_messages(&first, 102_000).is_empty());
        assert!(rig.calls().is_empty());
        let reopened = Threads::new(rig.bridge.store().dir());
        ingest(&reopened, &p, snapshot()).unwrap();
        assert_eq!(reopened.load(&p.id).unwrap(), first);
        let mut changed = snapshot();
        changed["reports"][0]["id"] = "report1-longer-prefix".into();
        changed["reports"][0]["acknowledged"] = true.into();
        changed["tickets"][0]["status"] = "completed".into();
        ingest(&reopened, &p, changed).unwrap();
        assert_eq!(reopened.load(&p.id).unwrap(), first);
    }

    #[test]
    fn observed_lifecycle_handles_restart_resume_rehire_and_initial_baseline() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let mut v = snapshot();
        v["tickets"] = serde_json::json!([]);
        v["reports"] = serde_json::json!([]);
        v["agents"][1]["agent"]["ready"] = false.into();
        ingest(&t, &p, v.clone()).unwrap();
        v["agents"][1]["agent"]["ready"] = true.into();
        ingest(&t, &p, v.clone()).unwrap();
        assert!(
            t.load(&p.id).unwrap().is_empty(),
            "an initial pending agent is baseline, not a new hire"
        );
        v["agents"][1]["agent"]["ready"] = false.into();
        ingest(&t, &p, v.clone()).unwrap();
        assert!(
            t.load(&p.id).unwrap().is_empty(),
            "resume is not a hire or clock-out"
        );
        v["agents"][1]["agent"]["execution"] = "E2".into();
        v["agents"][1]["agent"]["ready"] = true.into();
        ingest(&t, &p, v.clone()).unwrap();
        let events = t.load(&p.id).unwrap();
        assert_eq!(events.len(), 2);
        assert!(events.iter().all(|event| matches!(event, Event::AgentChat { observed: Some(true), from, .. } if from.name == "Yoke")));
        assert!(matches!(
            &events[0],
            Event::AgentChat {
                activity: Some(AgentActivity::ClockedOut),
                ..
            }
        ));
        assert!(matches!(
            &events[1],
            Event::AgentChat {
                activity: Some(AgentActivity::Hired),
                ..
            }
        ));
        for event in &events {
            let Event::AgentChat { text, .. } = event else {
                unreachable!()
            };
            assert_eq!(
                crate::preamble::kitchen_words(text),
                Vec::<String>::new(),
                "{text}"
            );
        }
        let reopened = Threads::new(rig.bridge.store().dir());
        ingest(&reopened, &p, v.clone()).unwrap();
        assert_eq!(reopened.load(&p.id).unwrap(), events);
        v["agents"] = serde_json::json!([]);
        ingest(&reopened, &p, v).unwrap();
        assert_eq!(reopened.load(&p.id).unwrap().len(), 3);
        let mut pending = snapshot();
        pending["tickets"] = serde_json::json!([]);
        pending["reports"] = serde_json::json!([]);
        pending["agents"] =
            serde_json::json!([{"agent":{"name":"new","execution":"NEW","ready":false}}]);
        ingest(&reopened, &p, pending.clone()).unwrap();
        let mut failed = pending.clone();
        failed["agents"] = serde_json::json!([]);
        ingest(&reopened, &p, failed).unwrap();
        assert_eq!(
            reopened.load(&p.id).unwrap().len(),
            3,
            "failed bootstrap is not a hire or clock-out"
        );
        ingest(&reopened, &p, pending.clone()).unwrap();
        pending["agents"][0]["agent"]["ready"] = true.into();
        ingest(&reopened, &p, pending).unwrap();
        assert_eq!(
            reopened.load(&p.id).unwrap().len(),
            4,
            "new pending execution records one hire when ready"
        );
        assert!(rig.calls().is_empty());
    }

    #[test]
    fn checkpoint_failure_replays_the_source_without_duplicate_chat_records() {
        for source_feed in [false, true] {
            let mut value = snapshot();
            if source_feed {
                value["lifecycle"] = serde_json::json!([
                    {"id":"durable-start","kind":"hired","agent":"gone","execution":"G","at":102},
                    {"id":"durable-stop","kind":"clocked_out","agent":"gone","execution":"G","at":103}
                ]);
            }
            let rig = Rig::new();
            let p = rig.project(LOCAL, "local", "/");
            let t = Threads::new(rig.bridge.store().dir());
            let path = t.dir.join("agent-audit").join(format!("{}.json", p.id));
            fs::create_dir_all(&path).unwrap();
            assert!(t
                .ingest_activity(
                    &p,
                    serde_json::from_value(value.clone()).unwrap(),
                    None,
                    &path
                )
                .is_err());
            let first = t.load(&p.id).unwrap();
            assert_eq!(first.len(), if source_feed { 4 } else { 2 });
            fs::remove_dir(&path).unwrap();
            let reopened = Threads::new(rig.bridge.store().dir());
            ingest(&reopened, &p, value).unwrap();
            assert_eq!(reopened.load(&p.id).unwrap(), first);
        }
    }

    #[test]
    fn external_handoffs_are_not_attributed_to_the_local_concierge() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let mut v = snapshot();
        v["tickets"] = serde_json::json!([{"id":"external", "cook":"eng", "text":"External task", "origin":"/other/kitchen"}]);
        v["reports"] = serde_json::json!([]);
        ingest(&t, &p, v.clone()).unwrap();
        assert!(t.load(&p.id).unwrap().is_empty());
        v["tickets"] = serde_json::json!([]);
        v["reports"] = serde_json::json!([
            {"id":"external-report", "cook":"eng", "ticket":"external", "text":"Reply to other swarm"}
        ]);
        let reopened = Threads::new(rig.bridge.store().dir());
        ingest(&reopened, &p, v).unwrap();
        assert!(
            reopened.load(&p.id).unwrap().is_empty(),
            "incremental reports retain their original external routing"
        );
    }

    #[test]
    fn source_errors_are_visible_and_unattached_projects_are_not_probed() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        // The default rig returns compact status, not full history: reject it
        // rather than treating missing arrays as an empty roster.
        let polled = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert_eq!(polled.errors.len(), 1);
        assert!(polled.events.is_empty());
        let calls = rig.calls().len();
        let unattached = rig.project(LOCAL, "", "/");
        assert!(t
            .poll_with_activity(&rig.bridge, &unattached.id, None, &|| false)
            .unwrap()
            .errors
            .is_empty());
        assert_eq!(
            rig.calls().len(),
            calls,
            "never discover an unrelated kitchen from the app cwd"
        );
        assert!(!rig.calls().iter().any(|a| a[0] != "status"));
    }
}

#[cfg(test)]
mod polling_tests {
    use super::*;
    use crate::bridge::tests::Rig;

    #[test]
    fn status_cursor_restart_and_failures_use_only_read_only_calls() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"old.1", "agents":[], "tickets":[
            {"id":"t1","cook":"eng","text":"Local ticket\nA second line with \"quotes\" and $shell syntax", "queued_at":100}
        ], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let first = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert!(first.errors.is_empty());
        assert_eq!(first.events.len(), 1);
        // A restarted supervisor rejects a cursor from its previous epoch.
        rig.kitchen_cases("  status) case \"$*\" in *--since*) echo 'Invalid status cursor' >&2; exit 1 ;; esac; exit 99 ;;");
        let reopened = Threads::new(rig.bridge.store().dir());
        let again = reopened
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert!(again.errors.is_empty());
        assert_eq!(again.events, first.events);
        let calls = rig.calls();
        assert_eq!(calls.len(), 3);
        assert!(calls.iter().all(|args| args[0] == "status"));
        assert!(calls[1].windows(2).any(|args| args == ["--since", "old.1"]));
        assert!(!calls[2].contains(&"--since".into()));
    }

    #[test]
    fn a_remote_swarms_tickets_reach_its_log_at_a_measured_pace() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[
            {"id":"t1","cook":"eng","from":"lead","text":"Remote ticket", "queued_at":100}
        ], "reports":[
            {"id":"r1","ticket":"t1","cook":"eng","text":"Remote report", "received_at":101}
        ]});
        let rig = Rig::with_status(&value.to_string());
        let p = rig.project("box", "remote", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let polled = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert!(polled.errors.is_empty(), "{:?}", polled.errors);
        let kinds: Vec<_> = polled
            .events
            .iter()
            .filter_map(|e| match e {
                Event::AgentChat { activity, .. } => *activity,
                _ => None,
            })
            .collect();
        assert_eq!(kinds, [AgentActivity::Ticket, AgentActivity::Report]);
        let calls = rig.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0][..2], ["status".to_string(), "--kitchen".into()]);
        assert!(calls[0].contains(&"--full".into()));
        t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert_eq!(
            rig.calls().len(),
            1,
            "another Mac is read at most every 30 seconds"
        );
    }

    #[test]
    fn the_every_project_poll_reads_each_swarm_at_its_pace() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[
            {"id":"t1","cook":"eng","from":"lead","text":"Remote ticket", "queued_at":100}
        ], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        let local = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        t.poll_every_activity(&rig.bridge, &local.id, &|| false);
        t.poll_every_activity(&rig.bridge, &local.id, &|| false);
        assert_eq!(
            t.load(&local.id).unwrap().len(),
            1,
            "this Mac's swarm too, paced"
        );
        assert_eq!(rig.calls().len(), 1);
        // Just read by the chat poll: this one waits, and keeps its own turn for when it needn't.
        t.remote_activity.lock().unwrap().clear();
        t.poll_every_activity(&rig.bridge, &local.id, &|| false);
        assert_eq!(rig.calls().len(), 1);
        t.local_activity.lock().unwrap().clear();
        t.poll_every_activity(&rig.bridge, &local.id, &|| false);
        assert_eq!(rig.calls().len(), 2);
        fs::remove_file(rig.dir.path().join("kitchen.log")).unwrap();
        let remote = rig.project("box", "remote", "/");
        t.poll_every_activity(&rig.bridge, &remote.id, &|| true);
        assert!(
            rig.calls().is_empty(),
            "nothing is read while everything is stopped"
        );
        t.poll_every_activity(&rig.bridge, &remote.id, &|| false);
        assert_eq!(t.load(&remote.id).unwrap().len(), 1);
        t.poll_every_activity(&rig.bridge, &remote.id, &|| false);
        assert_eq!(rig.calls().len(), 1);
        t.remote_activity
            .lock()
            .unwrap()
            .insert(remote.id.clone(), Instant::now());
        t.poll_every_activity(&rig.bridge, &remote.id, &|| false);
        assert_eq!(rig.calls().len(), 2, "30 seconds on, it reads again");
    }

    #[test]
    fn a_read_stop_cuts_short_is_not_a_failure_and_is_due_after_resume() {
        let rig = Rig::new();
        let p = rig.project("box", "remote", "/");
        let t = Threads::new(rig.bridge.store().dir());
        t.activity_errors
            .lock()
            .unwrap()
            .insert(p.id.clone(), "kept".into());
        // Running when the poll starts, stopped by the time the read begins.
        let asked = std::cell::Cell::new(0);
        let stopped = || {
            asked.set(asked.get() + 1);
            asked.get() > 1
        };
        t.poll_every_activity(&rig.bridge, &p.id, &stopped);
        assert!(rig.calls().is_empty());
        assert_eq!(t.activity_errors.lock().unwrap()[&p.id], "kept");
        assert!(!t.remote_activity.lock().unwrap().contains_key(&p.id));
        // The same for a swarm on this Mac, which has its own turn.
        let local = rig.project(LOCAL, "local", "/");
        asked.set(0);
        t.poll_every_activity(&rig.bridge, &local.id, &stopped);
        // Once before the read, again inside it, and once more after it fails.
        assert!(asked.get() > 2, "the read began");
        assert!(!t.local_activity.lock().unwrap().contains_key(&local.id));
    }

    #[test]
    fn a_remote_swarm_is_not_read_while_everything_is_stopped() {
        let rig = Rig::new();
        let p = rig.project("box", "remote", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let polled = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| true)
            .unwrap();
        assert!(polled.errors.is_empty());
        assert!(rig.calls().iter().all(|c| c[0] != "status"));
        assert!(t.load(&p.id).unwrap().is_empty());
    }

    #[test]
    fn an_unreachable_or_older_remote_swarm_is_left_alone_for_a_while() {
        let rig = Rig::new();
        let down = rig.project("down", "remote", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let polled = t.poll_with_activity(&rig.bridge, &down.id, None, &|| false);
        assert!(
            polled.unwrap().errors.is_empty(),
            "an unreachable Mac shows as the project's own state, not again here"
        );
        assert!(t.remote_activity.lock().unwrap()[&down.id] > Instant::now() + REMOTE_EVERY);
        // The default rig's status is compact, as a kitchen without full status answers.
        let old = rig.project("box", "remote", "/");
        let polled = t
            .poll_with_activity(&rig.bridge, &old.id, None, &|| false)
            .unwrap();
        assert!(
            polled.errors.iter().any(|(_, e)| e
                == "Couldn't read the agents' activity on box. Yoke tries again in five minutes."),
            "{:?}",
            polled.errors
        );
        let calls = rig.calls().len();
        let again = t
            .poll_with_activity(&rig.bridge, &old.id, None, &|| false)
            .unwrap();
        assert_eq!(rig.calls().len(), calls, "a failed read waits five minutes");
        assert_eq!(again.errors, polled.errors, "and stays shown meanwhile");
        t.remote_activity
            .lock()
            .unwrap()
            .insert(old.id.clone(), Instant::now());
        t.poll_with_activity(&rig.bridge, &old.id, None, &|| false)
            .unwrap();
        assert!(rig.calls().len() > calls, "and then reads again");
    }

    #[test]
    fn a_failed_read_by_the_every_project_poll_shows_on_both_polls_until_a_read_works() {
        // The default rig's status is compact, as a kitchen without full status answers.
        let rig = Rig::new();
        let p = rig.project("box", "remote", "/");
        let t = Threads::new(rig.bridge.store().dir());
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        let shown = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        let kept = [(
            activity_key(&p.id),
            "Couldn't read the agents' activity on box. Yoke tries again in five minutes."
                .to_string(),
        )];
        assert_eq!(shown.errors, kept);
        assert_eq!(
            t.activity_error(&p.id).as_slice(),
            kept,
            "the outbox poll carries it too"
        );
    }

    #[test]
    fn a_mac_out_of_reach_leaves_the_activity_unread_until_a_read_works() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        let mut p = rig.project("down", "remote", "/");
        let t = Threads::new(rig.bridge.store().dir());
        assert!(!t.activity_unread(&p.id));
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        assert!(t.activity_unread(&p.id));
        assert!(t.activity_error(&p.id).is_none(), "its own state says so");
        p.kitchen.host = "box".into();
        rig.bridge
            .store()
            .save_projects(std::slice::from_ref(&p))
            .unwrap();
        t.remote_activity.lock().unwrap().clear();
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        assert!(!t.activity_unread(&p.id));
    }

    #[test]
    fn a_job_left_by_a_turn_the_thread_leaves_out_counts_until_the_next_report_or_agent() {
        let jobs = "Waiting.\n\nBackground work remains: [{\"id\":\"b1\"}]. The turn has finished; these tasks are not awaited.";
        let rig = Rig::new();
        let p = rig.project("box", "remote", "/");
        let dir = rig.bridge.store().dir();
        // Each read starts from what is on disk, as after a restart.
        let read = |execution: &str, reports: serde_json::Value| {
            let snapshot = serde_json::from_value::<Snapshot>(serde_json::json!({"kitchen_id":"K", "cursor":"c.1",
                "agents":[{"agent":{"name":"eng","execution":execution,"ready":true}}],
                "tickets":[{"id":"t1","cook":"eng","text":"Look","origin":"/other/kitchen"}], "reports":reports}))
            .unwrap();
            let t = Threads::new(dir);
            let path = t.dir.join("agent-audit").join(format!("{}.json", p.id));
            let old = read_json(&path).unwrap();
            t.ingest_activity(&p, snapshot, old, &path).unwrap();
            t.job_left(&p.id, "eng")
        };
        let one =
            serde_json::json!({"id":"r1","cook":"eng","ticket":"t1","text":jobs,"received_at":1});
        let two = serde_json::json!({"id":"r2","cook":"eng","ticket":"t2","text":"Done.","received_at":2});
        assert_eq!(read("e1", serde_json::json!([])), None);
        assert_eq!(read("e1", serde_json::json!([one])), Some(true));
        assert!(!Threads::new(dir)
            .load(&p.id)
            .unwrap()
            .iter()
            .any(|e| matches!(
                e,
                Event::AgentChat {
                    activity: Some(AgentActivity::Report),
                    ..
                }
            )));
        assert_eq!(read("e1", serde_json::json!([])), Some(true), "kept");
        let prompt = serde_json::json!({"id":"r3","cook":"eng","ticket":null,"received_at":3,
            "text":"Claude blocked, needs approval: PermissionRequest\nLook at its screen with kitchen peek eng."});
        let at_prompt = Some(true);
        assert_eq!(read("e1", serde_json::json!([one, prompt])), at_prompt);
        assert_eq!(read("e1", serde_json::json!([prompt])), at_prompt, "alone");
        assert_eq!(read("e2", serde_json::json!([])), None, "a new agent");
        assert_eq!(read("e2", serde_json::json!([two, one])), Some(false));
    }

    #[test]
    fn a_read_that_succeeds_clears_a_kept_failure() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        let p = rig.project("box", "remote", "/");
        let t = Threads::new(rig.bridge.store().dir());
        t.activity_errors
            .lock()
            .unwrap()
            .insert(p.id.clone(), "an old failure".into());
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        assert!(t.activity_errors.lock().unwrap().is_empty());
    }

    #[test]
    fn a_poll_that_finds_the_read_already_running_keeps_the_failure_until_a_read_works() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let why = "Couldn't read the agents' activity on this Mac.";
        t.activity_errors
            .lock()
            .unwrap()
            .insert(p.id.clone(), why.into());
        let kept = [(activity_key(&p.id), why.to_string())];
        let reading = t.start_capture(&p.id).unwrap();
        let shown = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        assert!(rig.calls().is_empty(), "neither poll read the activity");
        assert_eq!(shown.errors, kept, "a skipped read is not a recovery");
        assert_eq!(t.activity_error(&p.id).as_slice(), kept);
        drop(reading);
        let shown = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert!(!rig.calls().is_empty());
        assert!(shown.errors.is_empty(), "a read that works clears it");
    }

    #[test]
    fn polls_seconds_apart_read_a_local_swarm_once_and_the_every_project_poll_takes_no_turn_unread()
    {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let reads = || rig.calls().iter().filter(|c| c[0] == "status").count();
        let poll = || {
            t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
                .unwrap()
        };
        poll();
        poll();
        assert_eq!(reads(), 1);
        let next = t.local_activity.lock().unwrap()[&p.id];
        assert!(next > Instant::now() + Duration::from_secs(10));
        assert!(next <= Instant::now() + LOCAL_EVERY);
        // The every-project poll isn't due: the chat poll still gets its turn.
        t.local_activity.lock().unwrap().clear();
        t.remote_activity
            .lock()
            .unwrap()
            .insert(p.id.clone(), Instant::now() + REMOTE_EVERY);
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        assert_eq!(reads(), 1);
        poll();
        assert_eq!(reads(), 2);
    }

    #[test]
    fn a_swarm_that_isnt_open_counts_as_no_agents_and_is_left_alone_until_it_may_have_opened() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[
            {"id":"t1","cook":"eng","from":"lead","text":"Local ticket", "queued_at":100}
        ], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        rig.kitchen_cases(
            r#"  status)
    if [ -e "$(dirname "$0")/closed-swarm" ]; then
      echo "ERR_KITCHEN supervisor unavailable: kitchen local is not open; run kitchen open --resume in /work/local" >&2; exit 1
    fi
    exit 99 ;;"#,
        );
        let marker = rig.dir.path().join("closed-swarm");
        std::fs::write(&marker, "").unwrap();
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let polled = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert!(polled.errors.is_empty(), "{:?}", polled.errors);
        assert_eq!(t.activity_error(&p.id), None);
        assert_eq!(
            rig.calls().iter().filter(|c| c[0] == "status").count(),
            1,
            "asked once, not again without the cursor"
        );
        // Neither poll asks again for five minutes, though this Mac's swarm is due.
        t.local_activity.lock().unwrap().clear();
        t.poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        t.poll_every_activity(&rig.bridge, &p.id, &|| false);
        assert_eq!(rig.calls().iter().filter(|c| c[0] == "status").count(), 1);
        assert!(t.closed_swarms.lock().unwrap()[&p.id] > Instant::now() + Duration::from_secs(240));
        // Opened since, and due: read as usual.
        std::fs::remove_file(&marker).unwrap();
        t.closed_swarms
            .lock()
            .unwrap()
            .insert(p.id.clone(), Instant::now());
        t.local_activity.lock().unwrap().clear();
        let polled = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert!(polled.errors.is_empty());
        assert_eq!(t.load(&p.id).unwrap().len(), 1);
        assert!(t.closed_swarms.lock().unwrap().is_empty());
    }

    #[test]
    fn a_remote_read_in_progress_never_holds_up_a_local_one() {
        let value = serde_json::json!({"kitchen_id":"K", "cursor":"c.1", "agents":[], "tickets":[
            {"id":"t1","cook":"eng","from":"lead","text":"Local ticket", "queued_at":100}
        ], "reports":[]});
        let rig = Rig::with_status(&value.to_string());
        let remote = rig.project("box", "remote", "/");
        let local = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let reading = t.start_capture(&remote.id).unwrap();
        t.poll_with_activity(&rig.bridge, &remote.id, None, &|| false)
            .unwrap();
        assert!(rig.calls().is_empty(), "one read of a project at a time");
        t.poll_with_activity(&rig.bridge, &local.id, None, &|| false)
            .unwrap();
        assert_eq!(t.load(&local.id).unwrap().len(), 1);
        drop(reading);
        t.poll_with_activity(&rig.bridge, &remote.id, None, &|| false)
            .unwrap();
        assert_eq!(t.load(&remote.id).unwrap().len(), 1);
    }

    /// Supply a real, read-only Kitchen full-status snapshot outside the repo.
    #[test]
    #[ignore = "requires an explicitly supplied existing Kitchen snapshot"]
    fn existing_kitchen_source_roundtrip() {
        let path = std::env::var("YOKE_AUDIT_SOURCE").expect("snapshot path");
        let source = fs::read_to_string(path).unwrap();
        let rig = Rig::with_status(&source);
        let p = rig.project(LOCAL, "local", "/");
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let captured = t
            .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
            .unwrap();
        assert!(captured.errors.is_empty(), "{:?}", captured.errors);
        assert!(captured.events.iter().any(|event| matches!(
            event,
            Event::AgentChat {
                activity: Some(AgentActivity::Ticket),
                ..
            }
        )));
        assert!(
            captured.events.iter().any(|event| matches!(
                event,
                Event::AgentChat {
                    activity: Some(AgentActivity::Report),
                    ..
                }
            )),
            "delivered local reports must be captured too"
        );
        let reopened = Threads::new(rig.bridge.store().dir());
        assert_eq!(
            reopened
                .poll_with_activity(&rig.bridge, &p.id, None, &|| false)
                .unwrap()
                .events,
            captured.events
        );
        assert!(rig.calls().iter().all(|args| args[0] == "status"));
        let out = std::env::var("YOKE_AUDIT_EVENTS").expect("output path");
        fs::write(out, serde_json::to_vec_pretty(&captured.events).unwrap()).unwrap();
        println!(
            "{} existing source records persisted once across reopen",
            captured.events.len()
        );
    }
}

#[cfg(test)]
mod lifecycle_feed_tests {
    use super::*;
    use crate::bridge::tests::Rig;

    #[test]
    fn source_lifecycle_replays_short_lived_agents_after_restart_once() {
        let rig = Rig::new();
        let project = rig.project(LOCAL, "local", "/");
        let threads = Threads::new(rig.bridge.store().dir());
        let path = threads
            .dir
            .join("agent-audit")
            .join(format!("{}.json", project.id));
        let value = serde_json::json!({"kitchen_id":"K","cursor":"e.1","agents":[],"tickets":[],"reports":[],"lifecycle":[
            {"id":"source-start","kind":"hired","agent":"flash","execution":"E","at":100,"reason":"hired"},
            {"id":"source-stop","kind":"clocked_out","agent":"flash","execution":"E","at":101,"reason":"clocked_out"}
        ]});
        threads
            .ingest_activity(
                &project,
                serde_json::from_value(value.clone()).unwrap(),
                None,
                &path,
            )
            .unwrap();
        let events = threads.load(&project.id).unwrap();
        assert_eq!(
            events.len(),
            2,
            "source history must survive an empty current roster"
        );
        assert!(
            matches!(&events[0], Event::AgentChat { at: 100_000, activity: Some(AgentActivity::Hired), observed: Some(false), to, .. } if to.name == "flash")
        );
        assert!(matches!(
            &events[1],
            Event::AgentChat {
                at: 101_000,
                activity: Some(AgentActivity::ClockedOut),
                observed: Some(false),
                ..
            }
        ));
        let reopened = Threads::new(rig.bridge.store().dir());
        reopened
            .ingest_activity(
                &project,
                serde_json::from_value(value).unwrap(),
                read_json(&path).unwrap(),
                &path,
            )
            .unwrap();
        assert_eq!(reopened.load(&project.id).unwrap(), events);
        assert!(
            rig.calls().is_empty(),
            "ingestion never changes a real swarm"
        );
    }

    #[test]
    fn a_supported_empty_feed_does_not_infer_resume_as_hire() {
        let rig = Rig::new();
        let project = rig.project(LOCAL, "local", "/");
        let threads = Threads::new(rig.bridge.store().dir());
        let path = threads
            .dir
            .join("agent-audit")
            .join(format!("{}.json", project.id));
        for execution in ["E1", "E2"] {
            let value = serde_json::json!({"kitchen_id":"K","agents":[{"agent":{"name":"eng","execution":execution,"ready":true}}],"tickets":[],"reports":[],"lifecycle":[]});
            threads
                .ingest_activity(
                    &project,
                    serde_json::from_value(value).unwrap(),
                    read_json(&path).unwrap(),
                    &path,
                )
                .unwrap();
        }
        assert!(
            threads.load(&project.id).unwrap().is_empty(),
            "source support suppresses snapshot guesses"
        );
    }
}

#[cfg(test)]
mod lifecycle_upgrade_tests {
    use super::*;
    use crate::bridge::tests::Rig;

    #[test]
    fn upgrade_does_not_duplicate_already_observed_executions() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let path = t.dir.join("agent-audit").join(format!("{}.json", p.id));
        let ingest = |v| {
            t.ingest_activity(
                &p,
                serde_json::from_value(v).unwrap(),
                read_json(&path).unwrap(),
                &path,
            )
        };
        let mut v = serde_json::json!({"kitchen_id":"K","agents":[],"tickets":[],"reports":[]});
        ingest(v.clone()).unwrap();
        v["agents"] = serde_json::json!([{"agent":{"name":"flash","execution":"E","ready":true}}]);
        ingest(v.clone()).unwrap();
        v["agents"] = serde_json::json!([]);
        ingest(v.clone()).unwrap();
        let old = t.load(&p.id).unwrap();
        assert_eq!(old.len(), 2);
        v["lifecycle"] = serde_json::json!([
            {"id":"start","kind":"hired","agent":"flash","execution":"E","at":100},
            {"id":"stop","kind":"clocked_out","agent":"flash","execution":"E","at":101}
        ]);
        ingest(v).unwrap();
        assert_eq!(
            t.load(&p.id).unwrap(),
            old,
            "source replay must not duplicate the same observed execution"
        );
    }

    #[test]
    fn missing_feed_after_source_support_does_not_resume_roster_guessing() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "local", "/");
        let t = Threads::new(rig.bridge.store().dir());
        let path = t.dir.join("agent-audit").join(format!("{}.json", p.id));
        let mut v = serde_json::json!({"kitchen_id":"K","agents":[{"agent":{"name":"flash","execution":"E1","ready":true}}],"tickets":[],"reports":[],"lifecycle":[]});
        t.ingest_activity(&p, serde_json::from_value(v.clone()).unwrap(), None, &path)
            .unwrap();
        v.as_object_mut().unwrap().remove("lifecycle");
        v["agents"][0]["agent"]["execution"] = "E2".into();
        let reopened = Threads::new(rig.bridge.store().dir());
        reopened
            .ingest_activity(
                &p,
                serde_json::from_value(v).unwrap(),
                read_json(&path).unwrap(),
                &path,
            )
            .unwrap();
        assert!(reopened.load(&p.id).unwrap().is_empty());
    }
}
