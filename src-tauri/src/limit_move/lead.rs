//! Moving a project's lead to another of its person's logins, keeping its conversation.
//!
//! Kitchen restarts the lead on the new login (`move --cutover`). Claude Code then asks which
//! account the conversation goes on with, and Yoke answers only when [`Lead::answer`] is sure of
//! everything it checks; any doubt means no key. A lead that isn't taking tickets in time goes back
//! to its old login, and only once the session started for the new one has exited, so there is never
//! a second lead.
//!
//! No lead moves yet: [`WORDINGS`] is empty, and nothing records whose login is whose
//! ([`Known::on_this_mac`]), so [`Lead::allowed`] refuses before the lead is touched. The planner
//! doesn't offer one either ([`super::cooks_of`]).

use super::{failed, Move, LEAD_PROBLEM};
use crate::account_launch as launch;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::store::{KitchenRef, Project};
use serde::Deserialize;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// Claude Code's account dialog as one version draws it. `{old}` and `{new}` stand for the two
/// logins' addresses.
pub(super) struct Wording {
    pub version: &'static str,
    /// Every line of the dialog that isn't blank, in order.
    pub lines: &'static [&'static str],
    /// The line Kitchen has to see on screen as it presses. It names no account: it is an argument
    /// of a command, which other programs on this Mac can read.
    pub only_here: &'static str,
    /// The choice that goes on in a copy, this once. Never one that also covers later sessions, or
    /// that changes the login.
    pub key: &'static str,
}

/// The dialogs Yoke may answer, each copied from one a person saw. A version not listed is never
/// answered.
const WORDINGS: &[Wording] = &[];

/// Whose a login is: the Yoke account of the person who said so, and the provider account it was
/// signed in to then.
#[derive(Clone)]
pub(super) struct LoginOwner {
    pub login: String,
    pub user_id: String,
    pub provider_account: String,
}

/// A login as its folder on this Mac names it now.
#[derive(Clone, PartialEq)]
pub(super) struct SignedInAs {
    pub provider_account: String,
    pub address: String,
}

/// Something to ask, or do, about the login named.
type Of<'a, T> = Box<dyn Fn(&str) -> T + 'a>;

/// What Yoke knows apart from Kitchen, each read again whenever it is asked for.
pub(super) struct Known<'a> {
    pub wordings: &'a [Wording],
    /// The Yoke account signed in on this Mac.
    pub person: Box<dyn Fn() -> Option<String> + 'a>,
    /// The Yoke account recorded as the lead's owner.
    pub lead_owner: Box<dyn Fn() -> Option<String> + 'a>,
    pub login_owners: Box<dyn Fn() -> Vec<LoginOwner> + 'a>,
    pub login: Of<'a, Option<SignedInAs>>,
    /// The version of the Claude Code this Mac starts.
    pub claude: Box<dyn Fn() -> Option<String> + 'a>,
    pub stopped: Box<dyn Fn() -> bool + 'a>,
    /// The app's Stop, whose turn with the kitchen each step that changes something takes.
    pub stop: Option<&'a crate::stop::Stop>,
    /// Make a login known to Kitchen, which refuses one that isn't in its `kitchen.json`.
    pub register: Of<'a, Result<()>>,
    /// The saved login behind the name Kitchen gives an account: a person can name one there.
    pub saved_name: Box<dyn Fn(String) -> String + 'a>,
    /// Kitchen's folder on this Mac.
    pub kitchens: PathBuf,
}

impl<'a> Known<'a> {
    pub(super) fn on_this_mac(
        b: &'a KitchenBridge,
        project: &'a Project,
        stop: &'a crate::stop::Stop,
    ) -> Self {
        Known {
            wordings: WORDINGS,
            person: Box::new(|| crate::owners::current(b)?.user_id),
            // The record as it was written: an answer to "are these agents yours?" is about agents,
            // not about whose conversation this is.
            lead_owner: Box::new(|| {
                let all = crate::owners::load(b.store()).ok()?;
                let lead = all.projects.get(&project.id)?.get("sous")?;
                lead.who.user_id.clone()
            }),
            // Agents run as this Mac's user, so no file they could write may say whose a login is.
            // Until the record has a place only Yoke can write, nobody's is known.
            login_owners: Box::new(Vec::new),
            login: Box::new(|id| {
                let account = crate::accounts::find(b.store(), id).ok()?;
                let (provider_account, address) = crate::accounts::claude_identity(&account)?;
                Some(SignedInAs {
                    provider_account,
                    address,
                })
            }),
            claude: Box::new(crate::accounts::claude_version),
            stopped: Box::new(|| stop.is_stopped()),
            stop: Some(stop),
            register: Box::new(|id| {
                let account = crate::accounts::find(b.store(), id)?;
                let launcher = launch::launcher_for(b.store(), &account)?;
                Ok(launch::set_kitchen_account(
                    b.store(),
                    &launch::kitchen_root(),
                    &account,
                    &launcher,
                )?)
            }),
            saved_name: Box::new(|name| {
                let mut saved = launch::kitchen_accounts(b.store(), &launch::kitchen_root());
                saved.remove(&name).unwrap_or(name)
            }),
            kitchens: launch::kitchen_root().join("kitchens"),
        }
    }
}

/// How long each wait lasts.
pub(super) struct Waits {
    /// Between two looks at the lead.
    pub poll: Duration,
    /// For the lead to take tickets, on the new login and again on the old one.
    pub ready: Duration,
    /// For Kitchen to end a move past `ready`, and for the session it started to exit.
    pub gone: Duration,
    /// For the move, the last look and the key, each made in Stop's turn with the kitchen, which a
    /// Stop waits for. Starting the lead again there takes as long as Resume lets it.
    pub in_turn: Duration,
}

pub(super) const WAITS: Waits = Waits {
    poll: Duration::from_millis(500),
    ready: Duration::from_secs(120),
    gone: Duration::from_secs(60),
    in_turn: Duration::from_secs(10),
};

/// The lead as Kitchen has it now.
#[derive(Debug, Clone, PartialEq)]
struct Look {
    /// The one process Kitchen started for it.
    execution: String,
    /// The conversation Kitchen keeps for it.
    session: Option<String>,
    account: Option<String>,
    alive: bool,
    /// It has checked in, so it takes tickets.
    ready: bool,
    /// Where a move is; none when none is under way.
    phase: Option<String>,
}

impl Look {
    fn works_on(&self, login: &str) -> bool {
        self.phase.is_none()
            && self.ready
            && self.alive
            && self.account.as_deref() == crate::accounts::saved_id(Some(login))
    }
}

fn parse_look(status: &str) -> Option<Look> {
    #[derive(Deserialize)]
    struct Status {
        agents: Vec<Row>,
    }
    #[derive(Deserialize)]
    struct Row {
        agent: Agent,
        alive: bool,
    }
    #[derive(Deserialize)]
    struct Agent {
        name: String,
        role: String,
        execution: String,
        session: Option<String>,
        account: Option<String>,
        ready: bool,
        cutover: Option<Cutover>,
    }
    #[derive(Deserialize)]
    struct Cutover {
        phase: String,
    }
    let status: Status = serde_json::from_str(status).ok()?;
    let mut leads = (status.agents.into_iter())
        .filter(|row| row.agent.name == "sous" && row.agent.role == "sous");
    let (row, None) = (leads.next()?, leads.next()) else {
        return None;
    };
    Some(Look {
        execution: row.agent.execution,
        session: row.agent.session,
        account: row.agent.account,
        alive: row.alive,
        ready: row.agent.ready,
        phase: row.agent.cutover.map(|c| c.phase),
    })
}

/// The dialog on the lead's screen, and the mark its delivery mod left when Claude Code said one
/// is open.
#[derive(PartialEq)]
struct Dialog {
    mark: String,
    lines: Vec<String>,
}

/// One move of one lead.
pub(super) struct Lead<'a> {
    pub b: &'a KitchenBridge,
    pub kitchen: &'a KitchenRef,
    /// The kitchen's id, which names its folder.
    pub kitchen_id: String,
    pub known: Known<'a>,
    pub waits: Waits,
}

/// What came of a look at the lead's dialog. After `No` or `Sent` this move answers nothing more.
#[derive(Clone, Copy, PartialEq)]
enum Answer {
    NotShown,
    /// Not the dialog Yoke knows, or not all of it is drawn yet.
    OtherWords,
    No,
    Sent,
}

/// What Kitchen said to the move Yoke asked for. Only `Accepted` makes the session Kitchen starts
/// this move's, so only then may its dialog be answered.
#[derive(Clone, Copy, PartialEq)]
enum Asked {
    Accepted,
    /// Kitchen said so itself, having changed nothing.
    Refused,
    /// The reply was lost or can't be read, and Kitchen may still begin for a while.
    NoReply,
}

/// Why a move that began is over without the lead on its new login, for the person.
struct Over {
    why: String,
    /// The session Kitchen started for the new login, to see gone before the old one comes back.
    /// None when there is nothing to bring back, or no telling.
    replaced: Option<String>,
}

fn over(why: impl Into<String>) -> Over {
    Over {
        why: why.into(),
        replaced: None,
    }
}

impl Lead<'_> {
    /// Move the lead, or leave it on its old login. `began` is called once, right before Kitchen is
    /// asked. An error that starts with [`LEAD_PROBLEM`] is a move that began: it says where the
    /// lead is now.
    pub(super) fn run(&self, m: &Move, began: impl FnOnce() -> Result<()>) -> Result<()> {
        self.allowed(m)
            .ok_or_else(|| failed("the lead keeps its account"))?;
        if !crate::agents_start::can_recover_change(self.b, self.kitchen)? {
            return Err(failed(
                "This version cannot safely recover an account change; the lead keeps its account.",
            ));
        }
        let before = self
            .look()
            .filter(|l| l.works_on(&m.from) && l.session.is_some())
            .ok_or_else(|| failed("the lead isn't running on that account"))?;
        let mut args = vec!["move", "--cutover", "--recoverable"];
        if let Some(to) = crate::accounts::saved_id(Some(&m.to)) {
            (self.known.register)(to)?;
            args.extend(["--account", to]);
        }
        args.extend(["--", "sous"]);
        let asked = self
            .unless_stopped(|| began().map(|()| self.call_in_turn(&args)))
            .ok_or_else(|| failed("Stop is on"))??;
        let asked = match asked {
            Ok(_) => Asked::Accepted,
            Err(BridgeError::Failed(said)) if said.contains("ERR_KITCHEN lead cutover refused") => {
                Asked::Refused
            }
            Err(_) => Asked::NoReply,
        };
        let Err(over) = self.wait_for_new(m, &before, asked) else {
            return Ok(());
        };
        let said = match &over.replaced {
            Some(replaced) => format!("{} {}", over.why, self.go_back(m, &before, replaced)),
            None => over.why,
        };
        Err(BridgeError::Failed(format!("{LEAD_PROBLEM}{said}")))
    }

    fn call(&self, args: &[&str]) -> Result<String> {
        self.b
            .kitchen_call(&self.kitchen.host, &self.kitchen.name, args)
    }

    /// [`Lead::call`], given up sooner.
    fn call_in_turn(&self, args: &[&str]) -> Result<String> {
        let k = self.kitchen;
        self.b
            .kitchen_call_within(&k.host, &k.name, args, self.waits.in_turn)
    }

    /// Do `step` unless everything is stopped. A Stop pressed meanwhile waits for it, then stops
    /// what it started.
    fn unless_stopped<T>(&self, step: impl FnOnce() -> T) -> Option<T> {
        if (self.known.stopped)() {
            return None;
        }
        match self.known.stop {
            Some(stop) => stop.unless_stopped_in_turn(self.kitchen, step),
            None => Some(step()),
        }
    }

    fn look(&self) -> Option<Look> {
        self.look_in(self.call(&["status", "--full"]))
    }

    fn look_in(&self, status: Result<String>) -> Option<Look> {
        let mut look = parse_look(&status.ok()?)?;
        look.account = look.account.map(&self.known.saved_name);
        Some(look)
    }

    /// The mark of the dialog that holds `execution`, if Claude Code itself says one is open.
    fn mark(&self, execution: &str) -> Option<String> {
        let plain =
            |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
        if !plain(execution) || !plain(&self.kitchen_id) {
            return None;
        }
        let agent = (self.known.kitchens.join(&self.kitchen_id)).join("agents");
        std::fs::read_to_string(agent.join(execution).join("mailbox/dialog")).ok()
    }

    /// The dialog that holds `execution`. Its mark is read too: a conversation can hold the same
    /// words.
    fn dialog(&self, execution: &str) -> Option<Dialog> {
        let mark = self.mark(execution)?;
        let screen = crate::agents::parse_screen(&self.call(&["peek", "--", "sous"]).ok()?).ok()?;
        let lines = (screen.lines.iter())
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty())
            .collect();
        Some(Dialog { mark, lines })
    }

    /// Whether the lead and both logins are the signed-in person's, and the logins' addresses, old
    /// first. Compared by account id: a missing one is a no.
    fn theirs(&self, m: &Move) -> Option<[String; 2]> {
        let me = (self.known.person)().filter(|id| !id.is_empty())?;
        if (self.known.lead_owner)()? != me {
            return None;
        }
        let owners = (self.known.login_owners)();
        let mine = |login: &str| {
            let now = (self.known.login)(login)?;
            let recorded = owners.iter().any(|o| {
                o.login == login && o.user_id == me && o.provider_account == now.provider_account
            });
            // One provider account two people recorded is shared, under whichever login.
            let shared = (owners.iter()).any(|o| {
                o.user_id != me && (o.login == login || o.provider_account == now.provider_account)
            });
            (recorded && !shared && !now.address.is_empty()).then_some(now)
        };
        let (old, new) = (mine(&m.from)?, mine(&m.to)?);
        (old.provider_account != new.provider_account && old.address != new.address)
            .then_some([old.address, new.address])
    }

    /// The dialog this move may answer, and the two addresses it has to name.
    fn allowed(&self, m: &Move) -> Option<(&Wording, [String; 2])> {
        let names = self.theirs(m)?;
        let version = (self.known.claude)()?;
        let wording = self.known.wordings.iter().find(|w| w.version == version)?;
        Some((wording, names))
    }

    /// Answer the dialog on the lead `now`, the one Kitchen restarted for this move. What can
    /// change is checked again in Stop's turn, after everything that takes time, with only the key
    /// after it. Kitchen compares the session and the dialog's mark once more as it presses, so
    /// a session started since gets no key, nor does another dialog, unless it opened so soon after
    /// the first that it kept its mark. A Kitchen that can't compare them refuses the command.
    fn answer(&self, m: &Move, before: &Look, now: &Look) -> Answer {
        let ours = |l: &Look| {
            l.phase.as_deref() == Some("awaiting_session")
                && l.alive
                && l.execution == now.execution
                && l.execution != before.execution
                && l.account.as_deref() == crate::accounts::saved_id(Some(&m.to))
                && l.session == before.session
        };
        let Some(first) = self.dialog(&now.execution) else {
            return Answer::NotShown;
        };
        let Some((wording, names)) = self.allowed(m).filter(|_| ours(now)) else {
            return Answer::No;
        };
        let [old, new] = &names;
        let lines = (wording.lines.iter()).map(|l| l.replace("{old}", old).replace("{new}", new));
        if !lines.eq(first.lines.iter().cloned()) {
            return Answer::OtherWords;
        }
        if self.dialog(&now.execution).as_ref() != Some(&first) {
            return Answer::No;
        }
        let expect = format!("--expect={}", wording.only_here);
        let execution = format!("--execution={}", now.execution);
        let dialog = format!("--dialog={}", first.mark);
        let press = [
            "press",
            &expect,
            &execution,
            &dialog,
            "--",
            "sous",
            wording.key,
        ];
        let sent = self.unless_stopped(|| {
            let status = self.call_in_turn(&["status", "--full"]);
            let still = self.look_in(status).is_some_and(|l| ours(&l))
                && self.mark(&now.execution).as_ref() == Some(&first.mark)
                && self.theirs(m).as_ref() == Some(&names);
            // A call that failed can still have sent the key.
            still.then(|| self.call_in_turn(&press))
        });
        sent.flatten().map_or(Answer::No, |_| Answer::Sent)
    }

    /// Wait for the lead to take tickets on its new login, answering its dialog at most once.
    fn wait_for_new(&self, m: &Move, before: &Look, asked: Asked) -> std::result::Result<(), Over> {
        let began = Instant::now();
        // The session this move started, the only one it may answer.
        let mut started: Option<String> = None;
        let mut answer = Answer::NotShown;
        loop {
            let waited = began.elapsed();
            if let Some(now) = self.look() {
                let same = now.execution == before.execution;
                match now.phase.as_deref() {
                    None if (now.works_on(&m.from) || (same && now.alive))
                        && (asked != Asked::NoReply || waited >= self.waits.gone) =>
                    {
                        return Err(over(format!(
                            "Kitchen didn't move it, so the lead stays on {}.",
                            m.from_label
                        )));
                    }
                    // However late: it is the one lead there is, and it works.
                    None if now.works_on(&m.to) => return Ok(()),
                    // Someone else's change to the lead, which isn't Yoke's to answer or undo.
                    Some(_) if asked == Asked::Refused => {
                        return Err(over(
                            "Kitchen refused the move because the lead is already changing, so Yoke did nothing more. Check on the lead's live screen that it takes messages.",
                        ));
                    }
                    Some("failed") => {
                        let why = if matches!(answer, Answer::OtherWords | Answer::No) {
                            format!("Claude Code asked something Yoke doesn't answer when the lead started on {}.", m.to_label)
                        } else {
                            format!("The lead didn't start taking tickets on {}.", m.to_label)
                        };
                        return Err(Over {
                            why,
                            // The old session can fail to stop; then it is the one still there.
                            replaced: Some(now.execution),
                        });
                    }
                    Some("awaiting_session")
                        if asked == Asked::Accepted
                            && waited < self.waits.ready
                            && !matches!(answer, Answer::No | Answer::Sent) =>
                    {
                        let ours = started.get_or_insert_with(|| now.execution.clone());
                        let now = if *ours == now.execution {
                            self.answer(m, before, &now)
                        } else {
                            Answer::No
                        };
                        // Words Yoke doesn't know still count once their dialog is closed.
                        if now != Answer::NotShown {
                            answer = now;
                        }
                    }
                    _ => {}
                }
            }
            if (self.known.stopped)() {
                return Err(over(format!(
                    "Stop was pressed while the lead was moving to {}. After Resume, check that it takes messages.",
                    m.to_label
                )));
            }
            if waited >= self.waits.ready + self.waits.gone {
                return Err(over(format!(
                    "The lead isn't taking tickets on {}, and Kitchen hasn't ended the move, so Yoke didn't start it again. Look at the lead's live screen.",
                    m.to_label
                )));
            }
            std::thread::sleep(self.waits.poll);
        }
    }

    /// Bring the lead back on its old login once the session of `replaced` is gone, and say how it
    /// went.
    fn go_back(&self, m: &Move, before: &Look, replaced: &str) -> String {
        const STOPPED: &str =
            "Everything is stopped, so the lead isn't running. Resume starts it again.";
        // Resume opens each project's agents again, which puts the lead back on its old login.
        const START_IT: &str =
            "Its saved conversation was kept. File a ticket from Help to finish recovery safely.";
        let gone = self.wait(self.waits.gone, |l| {
            l.phase.as_deref() == Some("failed") && l.execution == replaced && !l.alive
        });
        if (self.known.stopped)() {
            return STOPPED.into();
        }
        if !gone && replaced == before.execution {
            return format!(
                "Its session on {} didn't close, and it may not take messages. {START_IT}",
                m.from_label
            );
        }
        if !gone {
            return format!(
                "The session it started there is still running, so Yoke didn't start a second lead: the project has no working lead. {START_IT}"
            );
        }
        // As with the move, what Kitchen then says of the lead is what counts, not this reply.
        if let Some(stop) = self.known.stop {
            let reopened = crate::agents_start::recover_change_within(
                self.b,
                stop,
                self.kitchen,
                Some(&self.kitchen_id),
                self.waits.ready,
            );
            if matches!(&reopened, crate::agents_start::Started::Unsupported)
                || matches!(&reopened, crate::agents_start::Started::Refused { code, .. } if matches!(code.as_str(), "binding_unknown" | "still_exiting"))
            {
                return format!("Its change of account remains unfinished, so the project has no working lead. {START_IT}");
            }
            if !matches!(reopened, crate::agents_start::Started::Up { .. }) {
                eprintln!(
                    "yoke: starting the lead of kitchen {} again: {reopened:?}",
                    self.kitchen.name
                );
            }
        }
        let back = self.wait(self.waits.ready, |l| {
            l.works_on(&m.from) && l.execution != replaced && l.session == before.session
        });
        if back {
            format!("It is back on {} with its conversation.", m.from_label)
        } else if (self.known.stopped)() {
            STOPPED.into()
        } else {
            format!(
                "It didn't start again on {} either: the project has no working lead. {START_IT}",
                m.from_label
            )
        }
    }

    /// Whether the lead comes to be as `is` says within `limit`, looking no more after a Stop.
    fn wait(&self, limit: Duration, is: impl Fn(&Look) -> bool) -> bool {
        let began = Instant::now();
        loop {
            if self.look().is_some_and(|l| is(&l)) {
                return true;
            }
            if began.elapsed() >= limit || (self.known.stopped)() {
                return false;
            }
            std::thread::sleep(self.waits.poll);
        }
    }
}

#[cfg(test)]
#[path = "lead_tests.rs"]
mod tests;
