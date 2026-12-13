//! Persisted chat delivery: import the initial history once, then append only unseen turns.
use crate::chat::Event;
use crate::sparkle::{self, Api, Moment, StillOn, Turn};
use crate::sparkle_live::{AddError, Event as LiveEvent, Live, Stopped};
use crate::store::{new_id, read_json, write_json};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

#[derive(Default, Serialize, Deserialize)]
struct State {
    sent: HashSet<String>,
    moments: Vec<Moment>,
    conversation: Option<Conversation>,
    opening: Option<Opening>,
    pending: Option<Pending>,
    #[serde(default)]
    history: Option<Vec<Event>>,
    #[serde(default)]
    history_conversation: Option<String>,
    #[serde(default)]
    notice: Option<String>,
    #[serde(default)]
    held: HashMap<String, Held>,
}

#[derive(Serialize, Deserialize)]
struct Opening {
    key: String,
    title: String,
}

#[derive(Serialize, Deserialize)]
struct Held {
    status: u16,
    conversation: String,
}

#[derive(Deserialize)]
struct Legacy {
    turn_ids: Vec<String>,
    #[serde(default)]
    pending: Option<String>,
    moments: Vec<Moment>,
}

#[derive(Serialize, Deserialize)]
struct Conversation {
    id: String,
    started_at: String,
    after: Option<String>,
    #[serde(default)]
    next_offset: f64,
}

#[derive(Serialize, Deserialize)]
struct Pending {
    key: String,
    turns: Vec<Turn>,
}

fn record_add_progress(state: &mut State, error: &AddError, conversation: &str) {
    for id in &error.accepted {
        state.held.remove(id);
    }
    state.sent.extend(error.accepted.iter().cloned());
    let rejected: HashSet<&str> = error.rejected.iter().map(|(id, _)| id.as_str()).collect();
    state.held.extend(error.rejected.iter().map(|(id, status)| {
        (
            id.clone(),
            Held {
                status: *status,
                conversation: conversation.into(),
            },
        )
    }));
    if let Some(pending) = &mut state.pending {
        let before = pending.turns.len();
        pending
            .turns
            .retain(|t| !state.sent.contains(&t.id) && !rejected.contains(t.id.as_str()));
        if pending.turns.len() != before {
            pending.key = new_id();
        }
        if pending.turns.is_empty() {
            state.pending = None;
        }
    }
}

struct Guarded<'a> {
    api: &'a dyn Api,
    allowed: &'a dyn Fn() -> Result<(), String>,
}

impl Api for Guarded<'_> {
    fn import(&self, title: &str, turns: &[Turn]) -> Result<String, String> {
        (self.allowed)()?;
        self.api.import(title, turns)
    }
    fn ended(&self, id: &str) -> Result<bool, String> {
        (self.allowed)()?;
        self.api.ended(id)
    }
    fn moments(&self, id: &str) -> Result<Vec<sparkle::RawMoment>, String> {
        (self.allowed)()?;
        self.api.moments(id)
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn read(
    history: &dyn Api,
    live: &Live,
    dir: &Path,
    project: &str,
    title: &str,
    events: &[Event],
    host: &str,
    wait: Duration,
    still_on: StillOn,
    stopped: &dyn Fn() -> bool,
) -> Result<Vec<Moment>, String> {
    // Serialize live delivery separately; the initial history reader takes its own lock.
    let lock = format!("live:{project}");
    let _one = sparkle::Reading::take(&lock);
    let path = dir.join("memory").join(format!("{project}.live.json"));
    let (turns, origins) = sparkle::all_turns(events, host, usize::MAX);
    // A damaged state must never silently re-upload already metered chat.
    let cached = read_json::<State>(&path).map_err(|e| e.to_string())?;
    let mut state = match cached {
        Some(s) => s,
        None => {
            let legacy = read_json::<Legacy>(&dir.join("memory").join(format!("{project}.json")))
                .map_err(|e| e.to_string())?;
            if let Some(legacy) = legacy {
                // The legacy window's last known turn separates history from new chat.
                let last = turns.iter().rposition(|t| legacy.turn_ids.contains(&t.id));
                let rebaseline = last.is_none() && !legacy.turn_ids.is_empty();
                let mut sent: HashSet<String> = legacy.turn_ids.into_iter().collect();
                if let Some(last) = last {
                    sent.extend(turns[..=last].iter().map(|t| t.id.clone()));
                }
                if rebaseline {
                    sent.extend(turns.iter().map(|t| t.id.clone()));
                }
                State {
                    sent,
                    notice: rebaseline.then(|| "Memory kept its saved moments, but earlier chat lines were skipped because its previous reading could not be matched. Only messages added after this read will be uploaded. Try again to show saved moments and continue.".into()),
                    moments: legacy.moments,
                    history_conversation: legacy.pending,
                    ..State::default()
                }
            } else {
                State {
                    history: Some(events.to_vec()),
                    ..State::default()
                }
            }
        }
    };
    let keep = |state: &State| -> Result<(), String> {
        if !still_on() {
            sparkle::forget(dir, project);
            return Err("Memory was turned off for this project.".into());
        }
        write_json(&path, state).map_err(|e| e.to_string())?;
        if !still_on() {
            sparkle::forget(dir, project);
            return Err("Memory was turned off for this project.".into());
        }
        Ok(())
    };
    let active = || still_on() && !stopped();
    let allowed = || -> Result<(), String> {
        if !still_on() {
            sparkle::forget(dir, project);
            return Err("Memory was turned off for this project.".into());
        }
        if stopped() {
            return Err("Memory delivery is stopped.".into());
        }
        Ok(())
    };
    allowed()?;
    state.held.retain(|id, _| origins.contains_key(id));
    keep(&state)?;
    if let Some(notice) = state.notice.take() {
        keep(&state)?;
        return Err(notice);
    }
    if let Some(events) = &state.history {
        let result = sparkle::read(
            &Guarded {
                api: history,
                allowed: &allowed,
            },
            dir,
            project,
            title,
            events,
            host,
            wait,
            still_on,
        );
        let moments = match result {
            Ok(moments) => moments,
            Err(error) if error == sparkle::GONE => {
                let (initial, _) = sparkle::all_turns(events, host, usize::MAX);
                state.sent.extend(initial.into_iter().map(|t| t.id));
                state.history = None;
                keep(&state)?;
                return Err("Sparkle no longer has the initial history import. Its turns will not be sent again.".into());
            }
            Err(error) => return Err(error),
        };
        let (initial, _) = sparkle::all_turns(events, host, usize::MAX);
        state.sent.extend(initial.into_iter().map(|t| t.id));
        state.moments = moments;
        state.history = None;
        keep(&state)?;
    }
    if let Some(id) = &state.history_conversation {
        let began = std::time::Instant::now();
        allowed()?;
        while match (Guarded {
            api: history,
            allowed: &allowed,
        })
        .ended(id)
        {
            Ok(ended) => !ended,
            Err(error) if error == sparkle::GONE => {
                state.history_conversation = None;
                keep(&state)?;
                return Err("Sparkle no longer has the previous history import. Its turns will not be sent again.".into());
            }
            Err(error) => return Err(error),
        } {
            if began.elapsed() >= wait {
                return Err("Sparkle is still reading this chat. Try again in a minute.".into());
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        allowed()?;
        state.moments = sparkle::place(history.moments(id)?, &origins);
        state.history_conversation = None;
        keep(&state)?;
    }
    let receive = |state: &mut State, budget: Duration| -> Result<(), String> {
        let Some(conversation) = &state.conversation else {
            return Ok(());
        };
        let id = conversation.id.clone();
        let mut reset = false;
        let result = live.follow_when(
            &conversation.id,
            conversation.after.as_deref(),
            &mut HashSet::new(),
            &AtomicBool::new(false),
            budget,
            &active,
            |event| match event {
                LiveEvent::Moment(raw) => {
                    for moment in sparkle::place(vec![raw], &origins) {
                        state.moments.retain(|m| m.id != moment.id);
                        state.moments.push(moment);
                    }
                }
                LiveEvent::Ended { .. } => {}
                LiveEvent::Reset => reset = true,
            },
        );
        match result {
            Ok(Stopped::Ended) => state.conversation = None,
            Ok(Stopped::Dropped { last } | Stopped::Asked { last }) => {
                state.conversation.as_mut().unwrap().after = last;
            }
            Err(error) => {
                // Moments already received survive a later stream error; replay is deduped by id.
                keep(state)?;
                return Err(error);
            }
        }
        if reset {
            for moment in sparkle::place(
                (Guarded {
                    api: history,
                    allowed: &allowed,
                })
                .moments(&id)?,
                &origins,
            ) {
                state.moments.retain(|m| m.id != moment.id);
                state.moments.push(moment);
            }
        }
        keep(state)
    };
    // Drain an idle/ended notification before choosing where a new turn belongs.
    if state.pending.is_none() {
        receive(&mut state, Duration::from_millis(250))?;
    }
    let mut recovered = false;
    loop {
        allowed()?;
        let unseen: Vec<Turn> = turns
            .iter()
            .filter(|t| {
                !state.sent.contains(&t.id)
                    && !state.held.get(&t.id).is_some_and(|held| {
                        state
                            .conversation
                            .as_ref()
                            .is_some_and(|conversation| conversation.id == held.conversation)
                    })
            })
            .cloned()
            .collect();
        if state.pending.is_none() && unseen.is_empty() {
            break;
        }
        let mut needs_timing = state.pending.is_none();
        if state.pending.is_none() {
            state.pending = Some(Pending {
                key: new_id(),
                turns: unseen,
            });
            keep(&state)?;
        }
        if state.conversation.is_none() {
            let opening = state.opening.get_or_insert_with(|| Opening {
                key: new_id(),
                title: crate::secrets::redact(title),
            });
            let (key, title) = (opening.key.clone(), opening.title.clone());
            keep(&state)?;
            allowed()?;
            let opened = live.open_key(&title, &key)?;
            chrono::DateTime::parse_from_rfc3339(&opened.started_at)
                .map_err(|_| "Sparkle returned an invalid conversation start time.".to_string())?;
            state.conversation = Some(Conversation {
                id: opened.id,
                started_at: opened.started_at,
                after: None,
                next_offset: 0.0,
            });
            state.opening = None;
            needs_timing = true;
        }
        if needs_timing {
            let conversation = state.conversation.as_mut().unwrap();
            let start = chrono::DateTime::parse_from_rfc3339(&conversation.started_at)
                .map_err(|_| "Sparkle returned an invalid conversation start time.".to_string())?
                .timestamp_millis();
            // Keep backlog ordering even when those turns predate this conversation.
            let mut next = conversation.next_offset;
            for turn in &mut state.pending.as_mut().unwrap().turns {
                let at = origins.get(&turn.id).map_or(0, |o| o.at);
                turn.start = next
                    .max(((at as i128 - start as i128).max(0) as f64) / 1000.0)
                    .min(2_591_999.0);
                turn.end = turn.start + 0.001;
                next = turn.end;
            }
            conversation.next_offset = next;
            keep(&state)?;
        }
        let pending = state.pending.as_ref().unwrap();
        let conversation = state.conversation.as_ref().unwrap();
        allowed()?;
        if let Err(error) = live.add_key(&conversation.id, &pending.turns, &pending.key, &active) {
            let id = conversation.id.clone();
            let after = conversation.after.clone();
            // Save confirmed progress before any fallible recovery connection.
            record_add_progress(&mut state, &error, &id);
            keep(&state)?;
            if matches!(error.status, Some(401 | 403))
                || (recovered && !matches!(error.status, Some(400 | 413 | 422)))
            {
                return Err(error.message);
            }
            // A failed request can have accepted a prefix of its batches. Before moving
            // to another conversation, reconcile against the old conversation's final turns.
            let mut ended = false;
            let mut reset = false;
            live.follow_when(
                &id,
                after.as_deref(),
                &mut HashSet::new(),
                &AtomicBool::new(false),
                wait.min(Duration::from_secs(3)),
                &active,
                |event| match event {
                    LiveEvent::Ended { .. } => ended = true,
                    LiveEvent::Moment(raw) => {
                        for moment in sparkle::place(vec![raw], &origins) {
                            state.moments.retain(|m| m.id != moment.id);
                            state.moments.push(moment);
                        }
                    }
                    LiveEvent::Reset => reset = true,
                },
            )?;
            allowed()?;
            if reset {
                for moment in sparkle::place(
                    (Guarded {
                        api: history,
                        allowed: &allowed,
                    })
                    .moments(&id)?,
                    &origins,
                ) {
                    state.moments.retain(|m| m.id != moment.id);
                    state.moments.push(moment);
                }
            }
            if !ended {
                let count = error.rejected.len();
                if count > 0 {
                    let queued = if state.pending.is_some() {
                        " Other turns remain queued for retry."
                    } else {
                        ""
                    };
                    return Err(format!("Sparkle could not read {count} chat {}. Those turns remain in local chat and are held aside for this conversation; they will be retried in the next conversation.{queued}", if count == 1 { "turn" } else { "turns" }));
                }
                return Err(error.message);
            }
            if recovered {
                keep(&state)?;
                return Err(error.message);
            }
            let accepted = live.final_ids(&id, &active)?;
            state.sent.extend(accepted.iter().cloned());
            state.held.retain(|id, _| !accepted.contains(id));
            if let Some(pending) = &mut state.pending {
                pending.turns.retain(|t| !accepted.contains(&t.id));
                pending.key = new_id();
                if pending.turns.is_empty() {
                    state.pending = None;
                }
            }
            state.conversation = None;
            keep(&state)?;
            recovered = true;
            continue;
        }
        state
            .sent
            .extend(pending.turns.iter().map(|t| t.id.clone()));
        for turn in &pending.turns {
            state.held.remove(&turn.id);
        }
        state.pending = None;
        keep(&state)?;
    }
    receive(&mut state, wait.min(Duration::from_secs(3)))?;
    allowed()?;
    Ok(state.moments)
}
