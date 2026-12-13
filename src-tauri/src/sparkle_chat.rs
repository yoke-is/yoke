//! Persisted chat delivery: import the initial history once, then append only unseen turns.
use crate::chat::Event;
use crate::sparkle::{self, Api, Moment, StillOn, Turn};
use crate::sparkle_live::{Event as LiveEvent, Live, Stopped};
use crate::store::{new_id, read_json, write_json};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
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
}

#[derive(Serialize, Deserialize)]
struct Opening {
    key: String,
    title: String,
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
}

#[derive(Serialize, Deserialize)]
struct Pending {
    key: String,
    turns: Vec<Turn>,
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
) -> Result<Vec<Moment>, String> {
    // The history reader takes the same project lock while initializing.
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
                let mut sent: HashSet<String> = legacy.turn_ids.into_iter().collect();
                if let Some(last) = last {
                    sent.extend(turns[..=last].iter().map(|t| t.id.clone()));
                }
                State {
                    sent,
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
    keep(&state)?;
    if let Some(events) = &state.history {
        let moments = sparkle::read(history, dir, project, title, events, host, wait, still_on)?;
        let (initial, _) = sparkle::all_turns(events, host, usize::MAX);
        state.sent.extend(initial.into_iter().map(|t| t.id));
        state.moments = moments;
        state.history = None;
        keep(&state)?;
    }
    if let Some(id) = &state.history_conversation {
        let began = std::time::Instant::now();
        while !history.ended(id)? {
            if began.elapsed() >= wait {
                return Err("Sparkle is still reading this chat. Try again in a minute.".into());
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        state.moments = sparkle::place(history.moments(id)?, &origins);
        state.history_conversation = None;
        keep(&state)?;
    }
    let receive = |state: &mut State, budget: Duration| -> Result<(), String> {
        let Some(conversation) = &state.conversation else {
            return Ok(());
        };
        let result = live.follow_for(
            &conversation.id,
            conversation.after.as_deref(),
            &mut HashSet::new(),
            &AtomicBool::new(false),
            budget,
            |event| match event {
                LiveEvent::Moment(raw) => {
                    for moment in sparkle::place(vec![raw], &origins) {
                        state.moments.retain(|m| m.id != moment.id);
                        state.moments.push(moment);
                    }
                }
                LiveEvent::Ended { .. } => {}
                LiveEvent::Reset => {}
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
        keep(state)
    };
    // Drain an idle/ended notification before choosing where a new turn belongs.
    if state.pending.is_none() {
        receive(&mut state, Duration::from_millis(250))?;
    }
    loop {
        let unseen: Vec<Turn> = turns
            .iter()
            .filter(|t| !state.sent.contains(&t.id))
            .cloned()
            .collect();
        if state.pending.is_none() && unseen.is_empty() {
            break;
        }
        if state.pending.is_none() {
            if state.conversation.is_none() {
                let opening = state.opening.get_or_insert_with(|| Opening {
                    key: new_id(),
                    title: crate::secrets::redact(title),
                });
                let (key, title) = (opening.key.clone(), opening.title.clone());
                keep(&state)?;
                let opened = live.open_key(&title, &key)?;
                // Validate the server clock before persisting or sending any turns.
                chrono::DateTime::parse_from_rfc3339(&opened.started_at).map_err(|_| {
                    "Sparkle returned an invalid conversation start time.".to_string()
                })?;
                state.conversation = Some(Conversation {
                    id: opened.id,
                    started_at: opened.started_at,
                    after: None,
                });
                state.opening = None;
                keep(&state)?;
            }
            let start = chrono::DateTime::parse_from_rfc3339(
                &state.conversation.as_ref().unwrap().started_at,
            )
            .map_err(|_| "Sparkle returned an invalid conversation start time.".to_string())?
            .timestamp_millis();
            let mut turns = unseen;
            for turn in &mut turns {
                let at = origins.get(&turn.id).map_or(0, |o| o.at);
                turn.start = ((at as i128 - start as i128).max(0) as f64) / 1000.0;
                turn.end = turn.start;
            }
            state.pending = Some(Pending {
                key: new_id(),
                turns,
            });
            keep(&state)?;
        }
        if let Some(pending) = &state.pending {
            let conversation = state.conversation.as_ref()
            .ok_or("Sparkle ended while turns were awaiting acknowledgement. Memory delivery needs recovery.")?;
            if !still_on() {
                return keep(&state).map(|_| Vec::new());
            }
            live.add_key(&conversation.id, &pending.turns, &pending.key)?;
            state
                .sent
                .extend(pending.turns.iter().map(|t| t.id.clone()));
            state.pending = None;
            keep(&state)?;
        }
    }
    receive(&mut state, wait)?;
    Ok(state.moments)
}
