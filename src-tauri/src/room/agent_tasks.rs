//! A request by an Owner's own reserved agent about the project's tasks ([`crate::agent_tasks`]),
//! from its sealed ask to its answer. The host's app goes by its own record: who is an admitted
//! Owner, that the agent is one they brought, and what they are called. Whether the agent is kept
//! for them is their own Mac's to check, and limits them alone: the request is theirs either way.

use super::{Answer, Frame, HostRoom, OwnerAsk, RoomKey, RoomRole, Sous};
use super::{NOT_A_TASK, NOT_LOGGED, NO_OFFERED_AGENT, NO_TASKS_YET};
use crate::agent_tasks::{label, Done, Job, TaskAsk, STOPPED, UNSURE};
use crate::audit::{Actor, Fact};
use crate::chat::Author;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::Arc;

/// Told what came of one.
pub type TaskDone = Box<dyn FnOnce(Result<Done, String>) + Send>;

/// Whether one may still change the tracker, asked again just before it does.
#[derive(Clone)]
pub struct TaskPermit(Arc<AtomicBool>);

impl TaskPermit {
    pub fn holds(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// Why a comment isn't taken while the host approves that person's requests.
pub const COMMENT_HELD: &str = "The owner approves requests to the project's agents, and those read a task's comments, so your agent can't comment yet. Say it in the project's chat instead.";
const BUSY: &str =
    "The owner's Yoke is still doing another agent's request about a task. Ask again in a moment.";
const SAME_NAME: &str = "Another agent here goes by the same name and the same person's name, so the Board couldn't tell them apart. Add yours under another name.";

/// One under way.
pub(super) struct Doing {
    member: String,
    id: String,
    reply: RoomKey,
    agent: String,
    done: Receiver<Result<Done, String>>,
    permit: TaskPermit,
}

impl HostRoom {
    /// Start what `member`, an admitted Owner, has their agent `agent` ask; why not, when it can't.
    /// Answered by `tasks_done` once done: the tracker can take a while.
    pub(super) fn agent_task(
        &mut self,
        (member, id): (&str, &str),
        reply: &RoomKey,
        agent: &str,
        what: &TaskAsk,
        sous: &dyn Sous,
    ) -> Result<(), String> {
        if (self.doing.iter()).any(|d| d.member == member && d.id == id) {
            return Ok(());
        }
        if !self.running() {
            return Err(STOPPED.into());
        }
        let Some(agent) = self.owner_agent(member, agent).map(|a| a.name.clone()) else {
            return Err(NO_OFFERED_AGENT.into());
        };
        let person = self.name_of(member);
        let named = label(&agent, &person).to_lowercase();
        let twin = self.room.owner_agents.iter().any(|a| {
            a.member != member && label(&a.name, &self.name_of(&a.member)).to_lowercase() == named
        });
        if twin {
            return Err(SAME_NAME.into());
        }
        what.check()?;
        if let Some(task) = what.task() {
            let filed = || self.filed.iter().any(|(m, t)| m == member && t == task);
            match &self.shared {
                Some(shared) if shared.contains(task) => {}
                _ if filed() => {}
                None => return Err(NO_TASKS_YET.into()),
                Some(_) => return Err(NOT_A_TASK.into()),
            }
        }
        let held = self.passes(member, None, sous).is_none();
        if held && matches!(what, TaskAsk::Comment { .. }) {
            return Err(COMMENT_HELD.into());
        }
        if !self.doing.is_empty() {
            return Err(BUSY.into());
        }
        let mut f = Fact::new(
            crate::chat::now_ms(),
            "task",
            format!("{person}'s own agent {agent} {}", what.says()),
            Actor::person(&Author::guest(member, &person)),
        );
        f.agent = Some(agent.clone());
        self.log_gate(&[f]).map_err(|()| NOT_LOGGED.to_string())?;
        let ask = OwnerAsk::AgentTask {
            agent: agent.clone(),
            what: what.for_log(),
        };
        let log = self.owner_log(member, &ask);
        let (tell, done) = std::sync::mpsc::channel();
        let permit = TaskPermit(Arc::new(AtomicBool::new(true)));
        self.doing.push(Doing {
            member: member.into(),
            id: id.into(),
            reply: reply.clone(),
            agent: agent.clone(),
            done,
            permit: permit.clone(),
        });
        let job = Job {
            what: what.clone(),
            agent,
            person,
            held,
        };
        // Logged on whichever thread did it, so it is even if Yoke quits before the room answers.
        let finish = move |said: Result<Done, String>| {
            if let Some(log) = log {
                log.write(&said.clone().map(Answer::AgentTask));
            }
            let _ = tell.send(said);
        };
        sous.agent_task_then(job, permit, Box::new(finish));
        Ok(())
    }

    /// The answers to those that are done by now.
    pub(crate) fn tasks_done(&mut self) -> Vec<Frame> {
        let mut frames = Vec::new();
        for d in std::mem::take(&mut self.doing) {
            let said = match d.done.try_recv() {
                Ok(said) => said,
                Err(TryRecvError::Empty) => {
                    self.doing.push(d);
                    continue;
                }
                Err(TryRecvError::Disconnected) => Err(UNSURE.into()),
            };
            if let Ok(done) = &said {
                if !done.already {
                    // Everyone in the room sees the change at the next round.
                    self.room.snapshots.remove("beads");
                }
                let filed = (d.member.clone(), done.task.clone());
                if !self.filed.contains(&filed) {
                    self.filed.push(filed);
                }
            }
            frames.push(self.answer(&d.member, &d.id, &d.reply, said.map(Answer::AgentTask)));
        }
        frames
    }

    /// Those asked by anyone no longer an admitted Owner, or whose agent left the project, change
    /// nothing from here on.
    pub(super) fn withdraw_tasks(&self) {
        for d in &self.doing {
            let owner = (self.member(&d.member)).is_some_and(|m| m.role == RoomRole::Owner)
                && self.let_in(&d.member);
            if !owner || self.owner_agent(&d.member, &d.agent).is_none() {
                d.permit.0.store(false, Ordering::SeqCst);
            }
        }
    }
}
