//! Messages from the project to an Owner's own agent, which runs on that Owner's Mac: the host's
//! app checks each one, keeps it in the thread, hands it to that Owner's app alone (`dm::Ask`)
//! and records what comes back. Whether it goes to the agent at once is decided there, by the
//! agent's owner (`guest::asks`).
//!
//! The thread keeps them as [`Event::Bot`] lines, as it does any exchange with an agent outside
//! the project's swarm: nothing polls those for a reply, and every Yoke draws them.

use super::*;
use crate::dm::{self, AskState};

/// How long the relay keeps a message for a Mac that is offline.
pub(super) const RELAY_KEEPS_MS: u64 = 24 * 60 * 60 * 1000;
/// How long one that person's app has is waited for.
const WAIT_MS: u64 = 30 * RELAY_KEEPS_MS;
/// The most messages waiting on Owners' agents at once.
const MAX_ASKED: usize = 200;

const STOPPED: &str = "Everything is stopped in this project. Its owner can resume it.";
const TOO_LONG: &str =
    "That's too long for this agent. Send words only, up to 20,000 characters, with no pictures.";
const NOT_THERE: &str = "They can't read this channel, so their agent can't be asked here.";
const FULL: &str = "Too many messages are waiting on people's own agents. Try again later.";

/// An Owner's own agent, as a message for it names it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OwnerAgentRef {
    /// Its person's member id.
    pub member: String,
    pub name: String,
}

/// A message on its way to an Owner's own agent, until its answer is recorded.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Asked {
    pub ask: dm::Ask,
    /// The agent's person's name then, for a line after they left.
    person: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    channel: Option<String>,
    /// Which time that channel was private when this was written: what its writer said
    /// (`HostRoom::written_in`), else the time it was private when the host's app took it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    spell: Option<usize>,
    at: u64,
    /// What the agent's person's app last said of it; none until it says it has it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state: Option<AskState>,
}

/// How the thread names `person`'s own agent `agent`.
pub(crate) fn agent_of(agent: &str, person: &str) -> String {
    format!("{agent} ({person}'s agent)")
}

/// The person in what [`agent_of`] made for `agent`; None for any other name.
pub(crate) fn person_in<'a>(from: &'a str, agent: &str) -> Option<&'a str> {
    from.strip_prefix(agent)?
        .strip_prefix(" (")?
        .strip_suffix("'s agent)")
}

impl HostRoom {
    /// The messages an Owner's own agent hasn't answered yet.
    pub fn asked_ids(&self) -> Vec<String> {
        self.room.asked.iter().map(|a| a.ask.id.clone()).collect()
    }

    /// Send `text` to the Owner's own agent `to`, from `sender` (a member's id; none is the host)
    /// under `author`, in `channel`: its message id in the thread, and the frame that takes it to
    /// that Owner's Mac. `context` goes to the agent alone. An error can reach everyone let in, so
    /// none names a channel.
    #[allow(clippy::too_many_arguments)]
    pub fn ask_owner_agent(
        &mut self,
        author: &Author,
        sender: Option<&str>,
        to: &OwnerAgentRef,
        text: &str,
        context: Option<&str>,
        channel: Option<&str>,
        sous: &dyn Sous,
    ) -> Result<(String, Vec<Frame>), String> {
        let never = |_: &mut Self| false;
        self.ask_written(
            author, sender, to, text, context, channel, None, never, sous,
        )
    }

    /// `ask_owner_agent`, for a message written the `spell` time `channel` was private, or when its
    /// writer didn't say, the time it is private now, if it is: it stays that time's
    /// people's, and goes only if its sender and the agent's person are two. `ask_again` says, once
    /// nothing else stops it, whether its sender is to send it again.
    #[allow(clippy::too_many_arguments)]
    fn ask_written(
        &mut self,
        author: &Author,
        sender: Option<&str>,
        to: &OwnerAgentRef,
        text: &str,
        context: Option<&str>,
        channel: Option<&str>,
        spell: Option<usize>,
        ask_again: impl FnOnce(&mut Self) -> bool,
        sous: &dyn Sous,
    ) -> Result<(String, Vec<Frame>), String> {
        if !self.running() {
            return Err(STOPPED.into());
        }
        if sous.on_server() {
            return Err(CHAT_MOVED.into());
        }
        let me = self.dm_ready()?;
        if text.trim().is_empty() {
            return Err("Say something first.".into());
        }
        let body = match context.map(str::trim).filter(|c| !c.is_empty()) {
            Some(c) => format!("{text}\n\n{c}"),
            None => text.to_string(),
        };
        if body.chars().count() > dm::MAX_ASK {
            return Err(TOO_LONG.into());
        }
        let agent = (self.owner_agent(&to.member, &to.name))
            .filter(|_| self.let_in(&to.member))
            .ok_or(NOT_OWNER_AGENT)?
            .name
            .clone();
        if !self.takes_asks(&to.member) {
            return Err(format!(
                "{}'s agent can't take messages until {0} opens the newest Yoke.",
                self.name_of(&to.member)
            ));
        }
        let spell = match spell {
            Some(nth) => Some(nth),
            None => self.private_now(channel).map_err(|e| {
                eprintln!("yoke: a message to an Owner's agent waits on the channels: {e}");
                CHANNELS_UNREAD
            })?,
        };
        if let Some(why) = self.ask_refusal(sender, &to.member, channel, spell) {
            return Err(why.into());
        }
        if self.room.asked.len() >= MAX_ASKED {
            return Err(FULL.into());
        }
        if ask_again(self) {
            return Err(SEND_AGAIN.into());
        }
        // Placed first, as `channels::send_placed` says: the room must never find it unplaced.
        let (dir, project) = (&self.store_dir, &self.room.project);
        let id = crate::channels::place_held(dir, project, channel, spell.is_some(), spell)
            .map_err(|e| {
                eprintln!("yoke: a message to an Owner's agent couldn't be placed: {e}");
                CHANNELS_UNREAD
            })?
            .unwrap_or_else(crate::store::new_id);
        let asked = Asked {
            ask: dm::Ask {
                id: id.clone(),
                from: me.clone(),
                to: to.member.clone(),
                agent: agent.clone(),
                text: body,
                sender: sender.unwrap_or(&me).into(),
                name: author.name.clone(),
            },
            person: self.name_of(&to.member),
            channel: channel.map(str::to_string),
            spell,
            at: crate::chat::now_ms(),
            state: None,
        };
        sous.record_line(&Event::Bot {
            id: id.clone(),
            at: asked.at,
            alias: agent,
            role: "me".into(),
            from: "me".into(),
            text: text.into(),
            author: author.clone(),
        })?;
        let frame = self.to_owner(&dm::Sealed::Ask(asked.ask.clone()));
        self.asks_sent.insert(id.clone());
        self.room.asked.push(asked);
        self.persist();
        Ok((id, vec![frame]))
    }

    /// Whether `member`'s Yoke takes messages for their agents, as far as this app knows. Where it
    /// can't tell, they go: one that is too old leaves them, and the thread says so after a day.
    fn takes_asks(&self, member: &str) -> bool {
        self.room.channel_readers.contains(member) && !self.room.ask_refusers.contains(member)
    }

    /// `member`'s app takes messages: `settle_asked` sends again each one it hasn't said it has,
    /// since an older Yoke there may have dropped it. One it does have doesn't run twice.
    pub(super) fn resend_unheard(&mut self, member: &str) {
        for a in &self.room.asked {
            if a.ask.to == member && a.state.is_none() {
                self.asks_sent.remove(&a.ask.id);
            }
        }
    }

    /// A member's message to an Owner's own agent, from their Yoke, and the ack it gets. Nothing
    /// is held here: the agent's own person decides whether it runs.
    pub(super) fn take_owner_ask(
        &mut self,
        member: &str,
        id: &str,
        to: &OwnerAgentRef,
        msg: &GuestSend,
        kept: bool,
        sous: &dyn Sous,
    ) -> Vec<Frame> {
        let (told, channel) = (msg.to.as_ref(), msg.channel.as_deref());
        let sender = self.member(member).filter(|_| self.let_in(member)).cloned();
        let unchecked = self.unchecked_leaves.iter().any(|u| u == member);
        let sent = match sender {
            Some(m) if m.role == RoomRole::Viewer => Err(VIEWER_ONLY.to_string()),
            Some(_) if msg.canvas.is_some() || msg.cook.is_some() => {
                Err("A message goes to one agent, and a canvas to the project's own.".into())
            }
            Some(m) if !unchecked => self.ask_written(
                &Author::guest(&m.id, &m.name),
                Some(member),
                to,
                &msg.text,
                msg.context.as_deref(),
                channel,
                self.written_in(told, channel),
                |h| h.ask_again(member, id, told, channel, kept, sous),
                sous,
            ),
            _ => Err("Wait for the owner to let you in first.".into()),
        };
        match sent {
            Ok((message, mut frames)) => {
                frames.push(self.finish(member, id, Ack::Sent { message }));
                frames
            }
            Err(error) => vec![self.finish(member, id, Ack::Refused { error })],
        }
    }

    /// The host's own member id, when direct messages can go.
    fn dm_ready(&self) -> Result<String, String> {
        match (&self.me, self.dm_relay, self.closed || self.cut_off) {
            (Some(me), true, false) => Ok(me.clone()),
            _ => Err(dm::NO_RELAY.into()),
        }
    }

    fn to_owner(&self, s: &dm::Sealed) -> Frame {
        dm::seal(&self.key, Sender::Host, &self.room.room, s)
    }

    /// Tells `person`'s app that message `id` is over here.
    fn halt(&self, person: &str, id: &str) -> Frame {
        self.to_owner(&dm::Sealed::Halt {
            from: self.me.clone().unwrap_or_default(),
            to: person.into(),
            id: id.into(),
        })
    }

    /// Why a message from `sender` (none: the host) can't reach the agent of `person` in
    /// `channel`: either can't read it, it holds only chosen agents, all the project's own, or this
    /// was written the `spell` time it was private, and that isn't known or was without either.
    fn ask_refusal(
        &self,
        sender: Option<&str>,
        person: &str,
        channel: Option<&str>,
        spell: Option<usize>,
    ) -> Option<&'static str> {
        let id = channel.filter(|c| *c != crate::channels::GENERAL)?;
        let view = match crate::channels::view(&self.store_dir, &self.room.project) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("yoke: a message to an Owner's agent waits on the channels: {e}");
                return Some(CHANNELS_UNREAD);
            }
        };
        let Some(c) =
            (view.channels.iter()).find(|c| c.id == id && sender.is_none_or(|s| c.open_to(s)))
        else {
            return Some(CHANNEL_GONE);
        };
        if !c.open_to(person) {
            return Some(NOT_THERE);
        }
        if c.refusal(None).is_some() {
            return Some(CHANNEL_AGENTS);
        }
        let nth = spell?;
        let written = match crate::channels::written(&self.store_dir, &self.room.project) {
            Ok(w) => w,
            Err(e) => {
                eprintln!("yoke: a message to an Owner's agent waits on what was private: {e}");
                return Some(CHANNELS_UNREAD);
            }
        };
        // Nobody's when the time isn't known.
        let people = (written.held(c, Some(nth)))
            .filter(|s| s.nth == nth)
            .map_or(&[][..], |s| s.people);
        let theirs = |m: &str| people.iter().any(|p| p == m);
        (!(theirs(person) && sender.is_none_or(theirs))).then_some(WRITTEN_PRIVATE)
    }

    /// What `from`'s app says of message `id` to their agent `agent`: recorded in the thread, if
    /// that message was sent to that agent of theirs. Anything else changes nothing. The answer
    /// says it was heard, so their app stops saying it; none when it couldn't be recorded.
    pub(super) fn on_stands(
        &mut self,
        from: &str,
        id: &str,
        agent: &str,
        state: AskState,
        sous: &dyn Sous,
    ) -> Vec<Frame> {
        let ended = state.ended();
        let at = (self.room.asked.iter())
            .position(|a| a.ask.id == id && a.ask.to == from && a.ask.agent == agent);
        if let Some(at) = at {
            // Said once for each change: their app repeats how it stands until it hears back.
            if self.room.asked[at].state.as_ref() != Some(&state) {
                if let Err(e) = self.say(at, &state, sous) {
                    eprintln!("yoke: recording an answer from an Owner's agent: {e}");
                    return Vec::new();
                }
            }
            if ended {
                self.room.asked.remove(at);
            } else {
                self.room.asked[at].state = Some(state);
            }
            self.persist();
        }
        let Some(me) = self.me.clone() else {
            return Vec::new();
        };
        // Over here, but still going there: that app missed the word, so it goes again.
        if at.is_none() && !ended {
            return vec![self.halt(from, id)];
        }
        vec![self.to_owner(&dm::Sealed::Heard {
            from: me,
            to: from.into(),
            id: id.into(),
            ended,
        })]
    }

    /// The line in the thread for how message `at` stands now.
    fn say(&self, at: usize, state: &AskState, sous: &dyn Sous) -> Result<(), String> {
        let Asked { ask, person, .. } = &self.room.asked[at];
        let agent = &ask.agent;
        let (role, text) = match state {
            // Also while their Mac asks them to confirm it, or another message is ahead of it.
            AskState::Working => (
                "note",
                format!("{person}'s Mac has this for {agent}. The answer comes here."),
            ),
            AskState::Answered { text } => ("bot", text.clone()),
            AskState::Waiting => (
                "note",
                format!("Waiting for {person} to approve this for {agent}."),
            ),
            AskState::Declined => ("note", format!("{person} declined this for {agent}.")),
            AskState::Stopped => ("note", format!("This was stopped before {agent} answered.")),
            AskState::Failed { error } => ("note", format!("{agent} didn't answer: {error}")),
        };
        sous.record_line(&Event::Bot {
            id: ask.id.clone(),
            at: crate::chat::now_ms(),
            alias: agent.clone(),
            role: role.into(),
            from: agent_of(agent, person),
            text,
            author: Author::default(),
        })
    }

    /// Send again, once on each connection, every message no Owner's app has said it has, and end
    /// one that can't be answered any more, there too: its agent left the project, its sender may
    /// not send now, either can't read its channel, the relay has dropped it, or its person's app
    /// never came back to it. Nothing goes while the project is
    /// stopped. Whether anything changed goes with the frames.
    pub fn settle_asked(&mut self, now: u64, sous: &dyn Sous) -> (Vec<Frame>, bool) {
        let mut frames = Vec::new();
        let mut changed = false;
        if !self.running() || self.dm_ready().is_err() {
            return (frames, changed);
        }
        let mut at = 0;
        while at < self.room.asked.len() {
            let a = self.room.asked[at].clone();
            let person = &a.person;
            let age = now.saturating_sub(a.at);
            let here =
                self.let_in(&a.ask.to) && self.owner_agent(&a.ask.to, &a.ask.agent).is_some();
            let unheard = a.state.is_none();
            let sender = Some(a.ask.sender.as_str()).filter(|s| Some(*s) != self.me.as_deref());
            // A higher role waits for Admit again, so it isn't always that they left.
            let may_send = sender.is_none_or(|s| {
                self.let_in(s) && self.member(s).is_some_and(|m| m.role != RoomRole::Viewer)
            });
            let error = if !here {
                Some("it's no longer in this project.".to_string())
            } else if !may_send {
                Some("whoever asked can't send messages here now.".to_string())
            } else if unheard && age > RELAY_KEEPS_MS {
                Some(format!("{person}'s Yoke didn't take it within a day."))
            } else if age > WAIT_MS {
                Some(format!("{person}'s Yoke hasn't said anything for 30 days."))
            } else {
                match self.ask_refusal(sender, &a.ask.to, a.channel.as_deref(), a.spell) {
                    // Not known for now: it stays, and isn't sent.
                    Some(CHANNELS_UNREAD) => {
                        at += 1;
                        continue;
                    }
                    // It was sent when it was taken, so the refusal's "it didn't go" isn't true here.
                    Some(WRITTEN_PRIVATE) => Some(format!(
                        "this may have been written while its channel was private for other people \
                         than now, so Yoke ended it. {person}'s Yoke may have it already."
                    )),
                    why => why.map(str::to_string),
                }
            };
            if let Some(error) = error {
                if let Err(e) = self.say(at, &AskState::Failed { error }, sous) {
                    eprintln!("yoke: saying an Owner's agent won't answer: {e}");
                    return (frames, changed);
                }
                self.room.asked.remove(at);
                self.persist();
                frames.push(self.halt(&a.ask.to, &a.ask.id));
                changed = true;
                continue;
            }
            if unheard && self.asks_sent.insert(a.ask.id.clone()) {
                frames.push(self.to_owner(&dm::Sealed::Ask(a.ask)));
            }
            at += 1;
        }
        (frames, changed)
    }

    /// The host's Stop of an Owner's own agent, for what this project's messages have it doing:
    /// each is over here at once, and that Owner's app ends it there (`on_stands` tells it again
    /// if it missed that). The agent stays in the project, and its person's own work with it goes
    /// on.
    pub fn stop_owner_agent(
        &mut self,
        member: &str,
        name: &str,
        sous: &dyn Sous,
    ) -> Result<Vec<Frame>, String> {
        self.dm_ready()?;
        let Some(agent) = self.owner_agent(member, name).cloned() else {
            return Err(NOT_OWNER_AGENT.into());
        };
        self.log_host_action(serde_json::json!({
            "do": "stop_owner_agent",
            "member": member,
            "name": self.name_of(member),
            "agent": agent.name,
            "undo": "send the messages again",
        }));
        let mut frames = Vec::new();
        let is = |a: &Asked| a.ask.to == member && a.ask.agent == agent.name;
        while let Some(at) = self.room.asked.iter().position(is) {
            // Over even when the thread can't take the line: a Stop doesn't wait on that.
            if let Err(e) = self.say(at, &AskState::Stopped, sous) {
                eprintln!("yoke: saying an Owner's agent was stopped: {e}");
            }
            let a = self.room.asked.remove(at);
            frames.push(self.halt(member, &a.ask.id));
        }
        self.persist();
        Ok(frames)
    }

    /// One line in `room-owner-actions.jsonl` for what the host did.
    fn log_host_action(&self, mut line: serde_json::Value) {
        line["at"] = crate::chat::now_ms().into();
        line["project"] = self.room.project.clone().into();
        line["by"] = "host".into();
        let write = |dir: &Path| -> io::Result<()> {
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("room-owner-actions.jsonl"))?;
            io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
        };
        if let Some(Err(e)) = self.rooms_parent().map(write) {
            eprintln!("yoke: logging what the host did to an Owner's agent: {e}");
        }
    }
}
