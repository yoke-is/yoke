//! This person's own reserved agent's requests about a joined project's tasks
//! ([`crate::agent_tasks`]). The agent asks its node, which this takes them from; this side checks
//! that the agent is in this project, kept for this person, and at a level that allows it, then
//! sends the request sealed to the host's app and hands the answer back.

use super::*;
use crate::agent_tasks::{level_refuses, TaskAsk, FIND, UNSURE};
use crate::risk::Autonomy;
use serde_json::{json, Map, Value};

/// How often the node is asked, while an agent here is reserved.
const EVERY: Duration = Duration::from_secs(2);
/// How long the host's app gets: a claim brings in and sends on its tracker.
const WAIT: Duration = Duration::from_secs(6 * 60);
const MOST_FOUND: usize = 10;

const TWO_PROJECTS: &str = "You are in more than one shared project, so Yoke can't tell which one you mean, and nothing was done. Your person can take you out of the others.";
const NOT_KEPT: &str = "You aren't kept for the person signed in here, so nothing was done.";
const NO_LIST: &str = "The project's tasks haven't come to this Mac yet, so nothing tells whether it is there. Try again in a minute.";
const NOT_HERE: &str = "You are no longer in that project, so nothing was done.";

/// One call of an agent's, as the node gives it.
#[derive(Debug, Clone, Deserialize)]
pub(super) struct Call {
    pub id: String,
    /// Every id the agent has had, the first one first.
    pub ids: Vec<String>,
    pub name: String,
    /// The project of this person's it works in, which its level is kept under.
    pub project: String,
    pub tool: String,
    pub params: Map<String, Value>,
}

/// This Mac's node, and this person's settings.
pub(super) trait TaskNode {
    /// Whether any agent of the node's may be reserved: with none, the node isn't asked.
    fn any_kept(&self) -> bool;
    fn calls(&self, agents: &[String]) -> Vec<Call>;
    fn answer(&self, call: &str, said: Result<Value, String>);
    /// The member id the agent first started as `first_id` is kept for.
    fn kept_for(&self, first_id: &str) -> Result<Option<String>, String>;
    fn level(&self, project: &str, name: &str) -> Result<Autonomy, String>;
}

impl TaskNode for asks::ThisMac {
    fn any_kept(&self) -> bool {
        crate::reserved::any_on_node(&crate::store::home().join(".yoke"))
    }
    fn calls(&self, agents: &[String]) -> Vec<Call> {
        // A node that is off, or too old for this, holds none.
        crate::node_local::task_asks(&crate::store::home(), agents)
            .into_iter()
            .filter_map(|c| serde_json::from_value(c).ok())
            .collect()
    }
    fn answer(&self, call: &str, said: Result<Value, String>) {
        crate::node_local::task_answer(&crate::store::home(), call, said);
    }
    fn kept_for(&self, first_id: &str) -> Result<Option<String>, String> {
        crate::reserved::kept_for(&crate::store::home().join(".yoke"), first_id)
            .map_err(|e| e.to_string())
    }
    fn level(&self, project: &str, name: &str) -> Result<Autonomy, String> {
        asks::OwnNode::level(self, project, name)
    }
}

impl GuestRoom {
    /// The node's ids for this person's agents in the project now, as they were when added.
    fn agents_in(&self) -> Vec<(String, String)> {
        if !self.may_offer() {
            return Vec::new();
        }
        (self.j.offers.iter())
            .filter(|o| o.state == OfferState::Approved && o.added())
            .filter_map(|o| Some((o.node.clone()?, o.name.clone())))
            .collect()
    }

    /// The name here of the agent that has had `ids`.
    fn agent_called(&self, ids: &[String]) -> Option<String> {
        (self.agents_in().into_iter())
            .find(|(id, _)| ids.contains(id))
            .map(|(_, name)| name)
    }

    /// The tasks with each of `words` in them, from this Mac's copy: what this person can read.
    fn tasks_with(&self, words: &str) -> Result<Value, String> {
        let words = words.to_lowercase();
        let words: Vec<&str> = words.split_whitespace().collect();
        let has = |t: &&Value| {
            let of = |k: &str| t[k].as_str().unwrap_or_default();
            let all = [of("id"), of("title"), of("description")];
            let all = all.join("\n").to_lowercase();
            words.iter().all(|w| all.contains(w))
        };
        let sent = self.j.beads.as_ref();
        let left_out = sent.and_then(|b| b["omitted"].as_u64()).unwrap_or(0);
        let listed = sent.and_then(|b| b["beads"].as_array());
        let listed = listed.ok_or(NO_LIST)?;
        let mut found: Vec<&Value> = listed.iter().filter(has).collect();
        found.sort_by_key(|t| t["status"] == "closed");
        let more = found.len().saturating_sub(MOST_FOUND);
        let tasks: Vec<Value> = (found.into_iter().take(MOST_FOUND))
            .map(|t| json!({"id": t["id"], "title": t["title"], "status": t["status"], "who": t["assignee"]}))
            .collect();
        let mut out = json!({"tasks": tasks, "more": more});
        if left_out > 0 {
            out["not_searched"] = left_out.into();
            out["note"] = "The project has more tasks than this Mac is sent, so one that isn't here may still be there.".into();
        }
        Ok(out)
    }
}

/// Answer the node's calls for this room's agents, until `stop`.
pub(super) fn run(
    room: &Arc<Mutex<GuestRoom>>,
    rooms: &Rooms,
    node: &Arc<dyn TaskNode + Send + Sync>,
    stop: &Arc<AtomicBool>,
) {
    while !stop.load(Ordering::Relaxed) {
        let agents = lock_room(room).agents_in();
        if !agents.is_empty() && node.any_kept() {
            let ids: Vec<String> = agents.into_iter().map(|(id, _)| id).collect();
            for call in node.calls(&ids) {
                let (room, rooms) = (Arc::clone(room), Arc::clone(rooms));
                let (node, stop) = (Arc::clone(node), Arc::clone(stop));
                // one-shot: answers one call; the node lets an agent have two at a time.
                std::thread::spawn(move || {
                    let said = answer(
                        &room,
                        in_rooms(&rooms, &call.ids),
                        &*node,
                        &call,
                        &stop,
                        WAIT,
                    );
                    node.answer(&call.id, said);
                });
            }
        }
        let until = Instant::now() + EVERY;
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// How many joined projects the agent that has had `ids` is in.
fn in_rooms(rooms: &Rooms, ids: &[String]) -> usize {
    let open: Vec<_> = {
        let list = rooms.lock().unwrap_or_else(|e| e.into_inner());
        list.iter().map(|l| Arc::clone(&l.room)).collect()
    };
    (open.iter())
        .filter(|r| lock_room(r).agent_called(ids).is_some())
        .count()
}

/// What came of `call`, by an agent that is in `projects` joined ones.
pub(super) fn answer(
    room: &Mutex<GuestRoom>,
    projects: usize,
    node: &dyn TaskNode,
    call: &Call,
    stop: &AtomicBool,
    wait: Duration,
) -> Result<Value, String> {
    if projects > 1 {
        return Err(TWO_PROJECTS.into());
    }
    let first = call.ids.first().map_or("", String::as_str);
    let kept = node.kept_for(first).map_err(|e| {
        eprintln!("yoke: whom an agent is kept for: {e}");
        NOT_KEPT.to_string()
    })?;
    let (name, member) = {
        let r = lock_room(room);
        let name = r.agent_called(&call.ids).ok_or(NOT_HERE)?;
        (name, r.j.member.clone())
    };
    if member.is_empty() || kept.as_deref() != Some(member.as_str()) {
        return Err(NOT_KEPT.into());
    }
    if call.tool == FIND {
        let words = call.params.get("words").and_then(Value::as_str);
        let words = words.map(str::trim).filter(|w| !w.is_empty());
        let words = words.ok_or("Say what to look for, in \"words\".")?;
        return lock_room(room).tasks_with(words);
    }
    let level = node.level(&call.project, &call.name).map_err(|e| {
        eprintln!("yoke: the level of an agent that asked about a task: {e}");
        "Your level can't be read on this Mac, so nothing was done.".to_string()
    })?;
    if let Some(why) = level_refuses(Some(level), &call.tool) {
        return Err(why);
    }
    let what = TaskAsk::of_call(&call.tool, &call.params, level)?;
    let ask = OwnerAsk::AgentTask {
        agent: name,
        what: what.clone(),
    };
    let id = lock_room(room).ask(ask)?;
    let until = Instant::now() + wait;
    let said = loop {
        if let Some(said) = lock_room(room).answer(&id) {
            break said;
        }
        if stop.load(Ordering::Relaxed) || Instant::now() >= until {
            lock_room(room).forget_ask(&id);
            return Err(UNSURE.into());
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let Answer::AgentTask(done) = said? else {
        return Err(OTHER_ANSWER.into());
    };
    let mut out = json!(done);
    if let TaskAsk::File { title, words } = what {
        if !done.already {
            // What the agent shows its person: the words that went, and no others.
            out["filed"] = json!({"title": title, "description": words});
        }
    }
    Ok(out)
}
