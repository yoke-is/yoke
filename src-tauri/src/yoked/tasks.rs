//! A reserved agent's calls about its person's shared project, which this Mac's Yoke answers: the
//! node holds no project's key. Each waits here until the app takes it (`task.asks`) and says what
//! came of it (`task.answer`), and nothing of it is kept.

use super::agents::Agent;
use super::server::{Server, STOPPED};
use super::Shared;
use crate::agent_tasks::{level_refuses, UNSURE};
use serde_json::{json, Map, Value};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::time::Duration;

/// How long a call waits for the app to take it: it looks every few seconds while it is open.
pub const TAKEN_WITHIN: Duration = Duration::from_secs(30);
/// How long a call waits for its answer, past what the app gives the project owner's Yoke.
pub const ANSWERED_WITHIN: Duration = Duration::from_secs(7 * 60);

const NOT_OPEN: &str = "Yoke isn't open on this Mac, or you aren't in a shared project there, so nothing was done. Tell your person.";

/// The calls under way.
#[derive(Default)]
pub struct Asks {
    /// Different in each run of the node, so an answer kept from before one ended fits no call.
    run: String,
    made: u64,
    open: Vec<Open>,
}

struct Open {
    id: String,
    /// Every id the agent has had, the first one first.
    ids: Vec<String>,
    body: Value,
    taken: bool,
    answer: Sender<Result<Value, String>>,
}

/// The id `a` was first started with, which it keeps however often a message wakes it.
pub fn first_id(a: &Agent) -> &str {
    a.was.first().unwrap_or(&a.id)
}

impl Asks {
    fn add(
        &mut self,
        by: &Agent,
        tool: &str,
        params: &Map<String, Value>,
    ) -> (String, Receiver<Result<Value, String>>) {
        if self.run.is_empty() {
            self.run = crate::store::new_id();
        }
        self.made += 1;
        let id = format!("{}-{}", self.run, self.made);
        let ids: Vec<String> = by.was.iter().chain([&by.id]).cloned().collect();
        let body = json!({
            "id": id, "ids": ids, "name": by.name, "project": by.project, "tool": tool, "params": params,
        });
        let (answer, heard) = channel();
        self.open.push(Open {
            id: id.clone(),
            ids,
            body,
            taken: false,
            answer,
        });
        (id, heard)
    }

    /// The calls no one took yet by `agents`, each by any id it has had: the caller has them now.
    pub fn take(&mut self, agents: &[String]) -> Vec<Value> {
        let theirs = |o: &&mut Open| !o.taken && o.ids.iter().any(|i| agents.contains(i));
        (self.open.iter_mut().filter(theirs))
            .map(|o| {
                o.taken = true;
                o.body.clone()
            })
            .collect()
    }

    /// What came of call `id`; one that stopped waiting is no longer here.
    pub fn answer(&mut self, id: &str, said: Result<Value, String>) -> bool {
        let Some(at) = self.open.iter().position(|o| o.id == id && o.taken) else {
            return false;
        };
        let _ = self.open.remove(at).answer.send(said);
        true
    }

    /// Everything stops: no call waits on.
    pub fn stop(&mut self) {
        self.open.clear();
    }

    /// Forget call `id` if the app hasn't taken it: whether it did.
    fn forget_untaken(&mut self, id: &str) -> bool {
        let before = self.open.len();
        self.open.retain(|o| o.id != id || o.taken);
        before != self.open.len()
    }
}

/// Have the app do call `tool` of `by`. Only for an agent kept for one person, and only at a level
/// that allows it: both are read now, at each call.
pub fn ask(
    shared: &Shared,
    by: &Agent,
    tool: &str,
    params: &Map<String, Value>,
    (taken_within, answered_within): (Duration, Duration),
) -> Result<Value, String> {
    let (id, heard) = {
        let mut s = shared.lock();
        may(&s, by, tool)?;
        s.tasks.add(by, tool, params)
    };
    let mut wait = heard.recv_timeout(taken_within);
    if wait == Err(RecvTimeoutError::Timeout) {
        if shared.lock().tasks.forget_untaken(&id) {
            return Err(NOT_OPEN.into());
        }
        wait = heard.recv_timeout(answered_within);
    }
    match wait {
        Ok(said) => said,
        Err(RecvTimeoutError::Disconnected) => Err(format!("{STOPPED} {UNSURE}")),
        Err(RecvTimeoutError::Timeout) => {
            shared.lock().tasks.open.retain(|o| o.id != id);
            Err(UNSURE.into())
        }
    }
}

fn may(s: &Server, by: &Agent, tool: &str) -> Result<(), String> {
    if s.stopped() {
        return Err(STOPPED.into());
    }
    match crate::reserved::kept_for(s.yoke(), first_id(by)) {
        Ok(Some(_)) => {}
        Ok(None) => {
            return Err("Only an agent kept for one person does this, and you aren't one.".into())
        }
        Err(e) => {
            eprintln!("yoked: whom agent {} is kept for: {e}", by.id);
            return Err("This Mac can't tell whom you are kept for, so nothing was done.".into());
        }
    }
    // Its level as it runs, when that was lowered since it started.
    let level = s.agents.get(&by.id).and_then(|a| a.autonomy);
    level_refuses(level.min(by.autonomy), tool).map_or(Ok(()), Err)
}
