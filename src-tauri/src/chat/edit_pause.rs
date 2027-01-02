//! Holding an agent still while the host changes the words of the message it is at work on. When
//! the edit box opens, the agent's turn is ended as an interrupt ends it, and the hold is saved
//! first, with a lease the window renews while the box is open. Saving tells the agent the new
//! words (`told_new_words`), and closing the box tells it to go on. Once a lease lapses (the window
//! closed, Yoke quit), or an agent couldn't be told, [`watch`] tells it to go on instead.
//!
//! Only an agent at work on that very message is held: its other work is never stopped.
use super::*;
use crate::stop::Stop;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const FILE: &str = "edit-pauses.json";
/// How long a hold lasts past the window's last word. A hidden window's timers can run only once a
/// minute.
const LEASE_MS: u64 = 3 * 60_000;
/// How long an agent that can't be told to go on is tried again.
const GIVE_UP_MS: u64 = 60 * 60_000;
/// How long a screen can still show a turn that Escape just ended.
const SETTLE_MS: u64 = 3_000;
const GO_ON: &str = "Go on with what you were doing.";
const CHANGED: &str = "I changed the message you're working on. Go by its new words instead, and answer where the message said to.";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Hold {
    thread: String,
    message: String,
    /// The project whose agent it is.
    project: String,
    agent: String,
    /// What the chat calls it.
    label: String,
    ticket: String,
    at: u64,
    until: u64,
}

/// What came of telling a held agent something.
#[derive(Debug, PartialEq)]
enum Told {
    Yes,
    /// It is on something else by now, was told to go on already, or has left.
    MovedOn,
}

static LOCK: Mutex<()> = Mutex::new(());
static WATCHING: AtomicBool = AtomicBool::new(false);

fn load(dir: &Path) -> io::Result<Vec<Hold>> {
    Ok(crate::store::read_json(&dir.join(FILE))?.unwrap_or_default())
}

fn change<T>(dir: &Path, f: impl FnOnce(&mut Vec<Hold>) -> T) -> io::Result<T> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut holds = load(dir)?;
    let before = holds.clone();
    let out = f(&mut holds);
    if holds != before {
        crate::store::write_json(&dir.join(FILE), &holds)?;
    }
    Ok(out)
}

fn forget(dir: &Path, hold: &Hold) -> io::Result<()> {
    change(dir, |holds| {
        holds.retain(|h| (&h.thread, &h.message) != (&hold.thread, &hold.message))
    })
}

fn held(dir: &Path, thread: &str, message: &str) -> io::Result<Option<Hold>> {
    let mut holds = load(dir)?.into_iter();
    Ok(holds.find(|h| h.thread == thread && h.message == message))
}

impl Threads {
    /// Hold each agent at work on the host's `message` in `thread` while they edit it, and keep
    /// holding those held already: what the chat calls each. Asked again while the box is open, it
    /// also holds one that only now took the message up.
    pub fn pause_for_edit(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
    ) -> Result<Vec<String>> {
        let dir = bridge.store().dir();
        let events = self.load(thread)?;
        let mut names = Vec::new();
        for id in edit::own_sends(&events, message)? {
            let now = now_ms();
            let kept = change(dir, |holds| {
                let h = (holds.iter_mut()).find(|h| h.thread == thread && h.message == id)?;
                h.until = now + LEASE_MS;
                Some(h.label.clone())
            })?;
            if let Some(label) = kept {
                names.push(label);
                continue;
            }
            let Some(hold) = self.at_work_on(bridge, thread, &events, id, now)? else {
                continue;
            };
            // Saved before the key goes, so nothing can leave the agent held and forgotten.
            change(dir, |holds| holds.push(hold.clone()))?;
            let to = bridge.store().get_project(&hold.project)?;
            let line = self.line_beside(bridge, thread, id)?;
            match self.end_turn(bridge, thread, &to, &hold.agent, true, line) {
                Ok(_) => names.push(hold.label),
                // The key may have gone: closing the box tells it to go on if it did.
                Err(BridgeError::Failed(_)) => {}
                // Nothing was pressed.
                Err(_) => forget(dir, &hold)?,
            }
        }
        Ok(names)
    }

    /// The hold for the agent that is at work on `id` now, if one is.
    fn at_work_on(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        events: &[Event],
        id: &str,
        now: u64,
    ) -> Result<Option<Hold>> {
        let Some(Event::Sent { to, cook, at, .. }) = sent_with_id(events, id) else {
            return Ok(None);
        };
        let moved = |ticket: &str| crate::limit_move::ticket_route(bridge.store(), to, ticket);
        let (agent, ticket, at) = match front_desk::given_on(bridge.store().dir(), id)? {
            Some((helper, ticket, at)) => (helper, ticket, at),
            None => match ticket_of(events, id) {
                Some(ticket) => (
                    (cook.clone()).unwrap_or_else(|| crate::bridge::CHIEF_OF_STAFF.into()),
                    ticket.to_string(),
                    *at,
                ),
                None => return Ok(None),
            },
        };
        let (agent, ticket) = match moved(&ticket) {
            Some(route) => (route.cook, route.ticket),
            None => (agent, ticket),
        };
        let project = bridge.store().get_project(to)?;
        let tickets = [(ticket.clone(), at)];
        if self.at_work(bridge, thread, &project, events, id, &tickets, now) != Some(true) {
            return Ok(None);
        }
        let label = match agent == crate::bridge::CHIEF_OF_STAFF {
            true => desk_label(&project),
            false => crate::agents::cook_label(bridge, &project, &agent)?,
        };
        Ok(Some(Hold {
            thread: thread.into(),
            message: id.into(),
            project: project.id,
            agent,
            label,
            ticket,
            at: now,
            until: now + LEASE_MS,
        }))
    }

    /// The id for a line about `message`, recorded in that message's channel.
    fn line_beside(&self, bridge: &KitchenBridge, thread: &str, message: &str) -> Result<String> {
        let dir = bridge.store().dir();
        let view = crate::channels::view(dir, thread)?;
        let channel = view.placed.get(message).map(String::as_str);
        let id = crate::channels::place_new(dir, thread, channel)?;
        Ok(id.unwrap_or_else(crate::store::new_id))
    }

    /// The edit box for `message` closed: tell each agent held for it to go on. One that can't be
    /// told now is left for [`watch`].
    pub fn resume_after_edit(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
    ) -> Result<()> {
        let dir = bridge.store().dir();
        let events = self.load(thread)?;
        for id in edit::own_sends(&events, message)? {
            let hold = change(dir, |holds| {
                let h = (holds.iter_mut()).find(|h| h.thread == thread && h.message == id)?;
                h.until = 0;
                Some(h.clone())
            })?;
            if let Some(hold) = hold {
                self.go_on_or_wait(bridge, &hold)?;
            }
        }
        Ok(())
    }

    /// Leave what is held for `message` to [`watch`], which waits while everything is stopped.
    pub fn resume_later(&self, bridge: &KitchenBridge, thread: &str, message: &str) -> Result<()> {
        let events = self.load(thread)?;
        let ids = edit::own_sends(&events, message)?;
        Ok(change(bridge.store().dir(), |holds| {
            for h in holds {
                if h.thread == thread && ids.contains(&h.message.as_str()) {
                    h.until = 0;
                }
            }
        })?)
    }

    /// Tell `hold`'s agent to go on and end the hold; kept while that fails, for [`GIVE_UP_MS`].
    fn go_on_or_wait(&self, bridge: &KitchenBridge, hold: &Hold) -> Result<()> {
        let dir = bridge.store().dir();
        if let Err(e) = self.tell_held(bridge, hold, GO_ON, GO_ON) {
            let over = now_ms().saturating_sub(hold.at) > GIVE_UP_MS;
            crate::report::record(&format!(
                "{} paused for an edit couldn't be told to go on{}: {e}",
                hold.agent,
                if over { ", so Yoke stopped trying" } else { "" }
            ));
            if !over {
                return Ok(());
            }
        }
        Ok(forget(dir, hold)?)
    }

    /// Whether the agent held for `message` now has its new `words`, which ends the hold. False
    /// when none is held or it couldn't be told: the edit then goes the usual way.
    pub(super) fn told_new_words(
        &self,
        bridge: &KitchenBridge,
        thread: &str,
        message: &str,
        words: &str,
    ) -> Result<bool> {
        let dir = bridge.store().dir();
        let Some(hold) = held(dir, thread, message)? else {
            return Ok(false);
        };
        let to = bridge.store().get_project(&hold.project)?;
        let inline = format!("{CHANGED} It now says: {words}");
        let fits = !words.contains(['\n', '\r'])
            && steer_line(bridge, thread, &to, &bridge.host_author(), &inline)
                .chars()
                .count()
                <= crate::agents::MAX_LINE;
        let typed = match fits {
            true => Ok(inline),
            false => {
                let name = format!("yoke-edit-{}.md", crate::store::new_id());
                (bridge.put_temp_file(&to.kitchen.host, &name, words.as_bytes()))
                    .map(|path| format!("{CHANGED} They are in the file {path}: read it first."))
            }
        };
        match typed.and_then(|line| self.tell_held(bridge, &hold, &line, CHANGED)) {
            Ok(Told::Yes) => {
                forget(dir, &hold)?;
                Ok(true)
            }
            Ok(Told::MovedOn) => {
                forget(dir, &hold)?;
                Ok(false)
            }
            Err(e) => {
                crate::report::record(&format!(
                    "{} paused for an edit couldn't be given the new words: {e}",
                    hold.agent
                ));
                Ok(false)
            }
        }
    }

    /// Type `line` into `hold`'s agent if it still waits where its turn was ended. The thread says
    /// `noted`, never the message's words, which its own line already has.
    fn tell_held(
        &self,
        bridge: &KitchenBridge,
        hold: &Hold,
        line: &str,
        noted: &str,
    ) -> Result<Told> {
        let to = match bridge.store().get_project(&hold.project) {
            Ok(to) => to,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Told::MovedOn),
            Err(e) => return Err(e.into()),
        };
        let here = bridge.status(&to)?;
        let Some(agent) = here.agents.iter().find(|a| a.name == hold.agent) else {
            return Ok(Told::MovedOn);
        };
        if (agent.active.as_deref()).is_some_and(|a| a != hold.ticket) {
            return Ok(Told::MovedOn);
        }
        if blocked(agent) || agent.paused.is_some() {
            return Err(BridgeError::Refused(format!("{} can't go on", hold.label)));
        }
        // By its screen: the swarm can go on calling an agent busy after Escape ended its turn.
        while crate::agents::mid_turn(&crate::agents::peek(bridge, &to, &hold.agent, false)?.lines)
        {
            if now_ms().saturating_sub(hold.at) > SETTLE_MS {
                return Ok(Told::MovedOn);
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        let id = self.line_beside(bridge, &hold.thread, &hold.message)?;
        let author = bridge.host_author();
        let line = steer_line(bridge, &hold.thread, &to, &author, line);
        let typed = crate::agents::type_line(
            bridge,
            &to,
            &hold.agent,
            &line,
            crate::agents::Typing::Unseen,
        )?;
        let e = Event::Steered {
            id,
            at: now_ms(),
            text: noted.into(),
            to: to.id.clone(),
            label: hold.label.clone(),
            cook: hold.agent.clone(),
            entered: typed.sent,
            author: Author {
                name: display_name(&author.name),
                ..author
            },
        };
        let _w = self.write.lock().unwrap_or_else(|e| e.into_inner());
        // It was typed already: an error here would type it again.
        if let Err(err) = self.append(&hold.thread, std::slice::from_ref(&e)) {
            eprintln!(
                "yoke: {} was told to go on but not recorded: {err}",
                hold.agent
            );
        }
        Ok(Told::Yes)
    }

    /// Tell each agent whose hold lapsed by `now` to go on, until `stopped`. Whether any is held
    /// still.
    fn resume_lapsed(&self, bridge: &KitchenBridge, now: u64, stopped: &dyn Fn() -> bool) -> bool {
        let dir = bridge.store().dir();
        for hold in load(dir).unwrap_or_default() {
            if stopped() {
                return true;
            }
            if hold.until <= now {
                if let Err(e) = self.go_on_or_wait(bridge, &hold) {
                    crate::applog::write(&format!("paused for an edit: {e}"));
                }
            }
        }
        load(dir).is_ok_and(|holds| !holds.is_empty())
    }
}

/// While any agent is held for an edit, tell those whose hold lapsed to go on. Started when Yoke
/// starts, on Resume and with each hold; it ends within a second of a Stop.
pub(crate) fn watch(bridge: &Arc<KitchenBridge>, threads: &Arc<Threads>, stop: &Arc<Stop>) {
    let any = || load(bridge.store().dir()).is_ok_and(|holds| !holds.is_empty());
    if stop.is_stopped() || !any() || WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let (bridge, threads, stop) = (Arc::clone(bridge), Arc::clone(threads), Arc::clone(stop));
    crate::stop::spawn("edit-pauses", move || {
        stop.wait_for_reopens();
        bridge.resolve_tools();
        while !stop.is_stopped() && threads.resume_lapsed(&bridge, now_ms(), &|| stop.is_stopped())
        {
            for _ in 0..15 {
                if stop.is_stopped() {
                    break;
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        }
        WATCHING.store(false, Ordering::SeqCst);
        // One held, or a Resume, just as this ended found it still watching.
        watch(&bridge, &threads, &stop);
    });
}

#[cfg(test)]
mod tests;
