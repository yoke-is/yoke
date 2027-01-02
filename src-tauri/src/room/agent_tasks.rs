//! A request by an Owner's own reserved agent about the project's tasks ([`crate::agent_tasks`]),
//! from its sealed ask to its answer. The host's app goes by its own record: who is an admitted
//! Owner, that the agent is one they brought, and what they are called. Whether the agent is kept
//! for them is their own Mac's to check, and limits them alone: the request is theirs either way.

use super::{Answer, Frame, HostRoom, OwnerAsk, RoomKey, RoomRole, Sous};
use super::{NOT_A_TASK, NOT_LOGGED, NO_OFFERED_AGENT, NO_TASKS_YET};
use crate::agent_tasks::{
    keep_name, label, names_used, Done, Job, TaskAsk, COMMENT_HELD, STOPPED, UNSURE,
};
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

const BUSY: &str =
    "The owner's Yoke is still doing another agent's request about a task. Ask again in a moment.";
const NAMES_UNREAD: &str =
    "The owner's Yoke couldn't check whose tasks are whose, so nothing was done. Ask again in a moment.";
const SAME_NAME: &str = "Another agent here goes by, or went by, the same name and the same person's name, so the Board couldn't tell them apart. Add yours under another name.";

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
        // What the tracker may have others' agents down as, now or from before they took the name
        // they have, and those of agents since gone: only that tells whose a claim there is.
        let unread = |e: std::io::Error| {
            crate::applog::write(&format!("whose agents' tasks are whose: {e}"));
            NAMES_UNREAD.to_string()
        };
        let used = names_used(&self.store_dir, &self.room.project).map_err(unread)?;
        let gone = used.into_iter().filter(|(_, m)| m != member);
        let others: Vec<String> = (self.room.owner_agents.iter())
            .filter(|a| a.member != member)
            .flat_map(|a| {
                let names = self.names_before(&a.member).iter().cloned();
                names
                    .chain([self.name_of(&a.member)])
                    .map(|n| label(&a.name, &n).to_lowercase())
            })
            .chain(gone.map(|(name, _)| name))
            .collect();
        let another = |name: &str| others.contains(&label(&agent, name).to_lowercase());
        if another(&person) {
            return Err(SAME_NAME.into());
        }
        let mut before = self.names_before(member).to_vec();
        before.retain(|n| !another(n));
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
        let name = label(&agent, &person);
        keep_name(&self.store_dir, &self.room.project, &name, member).map_err(unread)?;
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
            what: what.clone(),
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
            before,
            member: member.into(),
            held,
            by_agent: !self.room.auto_approve,
            people: (self.room.members.iter())
                .filter(|m| self.let_in(&m.id))
                .flat_map(|m| {
                    let before = self.names_before(&m.id).iter().cloned();
                    before.chain([self.name_of(&m.id)])
                })
                .chain([sous.host_name()])
                .collect(),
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

    fn names_before(&self, member: &str) -> &[String] {
        self.room
            .member_names
            .get(member)
            .map_or(&[], Vec::as_slice)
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
