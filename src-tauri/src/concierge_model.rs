//! What each project's Concierge runs on, picked in Settings and kept in Yoke's
//! `concierge-models.json`. A project with no entry leaves it to Claude Code's own default model.

use crate::bridge::{AgentState, BridgeError, KitchenBridge, Result};
use crate::stop::Stop;
use crate::store::{read_json, write_json, KitchenRef, Project, Store};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

const FILE: &str = "concierge-models.json";

const CLAUDE: &str = "claude";
const CODEX: &str = "codex";

/// The format a Kitchen saves its agents in from the first build that can lead them with Codex.
const CODEX_LEADS_FROM: u64 = 18;

/// The runtime, and its model as [`crate::agent_models`] names it; no model is the runtime's own
/// default.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Choice {
    pub backend: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// The picker's entry that keeps nothing saved.
const DEFAULT: &str = "default";

/// The picker's entries, in order: id, runtime, model.
const PICKS: [(&str, &str, Option<&str>); 4] = [
    (DEFAULT, CLAUDE, None),
    ("opus", CLAUDE, Some("opus")),
    ("fable", CLAUDE, Some("fable")),
    (CODEX, CODEX, None),
];

/// One entry of the picker, and why it can't be picked, if it can't.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Pick {
    pub id: &'static str,
    pub unavailable: Option<String>,
}

/// What Settings shows for one project.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Offer {
    pub picks: Vec<Pick>,
    /// The id of the pick in force.
    pub chosen: &'static str,
    /// The other projects with the same Concierge, which a change here also changes.
    pub shared_with: Vec<String>,
}

type Saved = BTreeMap<String, Choice>;

fn load(store: &Store) -> Result<Saved> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

fn edit(store: &Store, change: impl FnOnce(&mut Saved)) -> Result<()> {
    let _g = store.lock();
    let mut all = load(store)?;
    let before = all.clone();
    change(&mut all);
    if all != before {
        write_json(&store.dir().join(FILE), &all)?;
    }
    Ok(())
}

/// The other projects in `project`'s swarm, whose Concierge is the same one.
fn sharing(store: &Store, project: &Project) -> Result<Vec<Project>> {
    let mut all = store.load_projects()?.unwrap_or_default();
    all.retain(|p| {
        p.id != project.id && !p.kitchen.name.is_empty() && p.kitchen == project.kitchen
    });
    Ok(all)
}

/// What `project`'s Concierge should run on; `None` leaves it to Claude Code's default. A project
/// that joined a swarm after the choice was made takes the one its swarm already has.
pub fn chosen(store: &Store, project: &Project) -> Result<Option<Choice>> {
    let saved = load(store)?;
    if let Some(c) = saved.get(&project.id) {
        return Ok(Some(c.clone()));
    }
    let others = sharing(store, project)?;
    Ok(others.iter().find_map(|p| saved.get(&p.id)).cloned())
}

/// The picks for `project` on the Mac its Concierge runs on.
pub fn offer(b: &KitchenBridge, project: &Project) -> Result<Offer> {
    let place = place(project);
    let mut why = BTreeMap::new();
    for (_, backend, _) in PICKS {
        if why.contains_key(backend) {
            continue;
        }
        let kitchen = (backend == CODEX)
            .then(|| no_codex_lead(b, project))
            .flatten();
        let reason = kitchen.or_else(|| {
            // A check that fails says nothing about the runtime, and saving needs no other Mac.
            crate::agents::cant_run(b, &project.kitchen.host, backend, place).unwrap_or_else(|e| {
                eprintln!("yoke: couldn't check whether {backend} can run on {place}: {e}");
                None
            })
        });
        why.insert(backend, reason);
    }
    let saved = chosen(b.store(), project)?;
    // A saved model the picker no longer has reads as the default.
    let chosen = saved
        .and_then(|c| {
            PICKS
                .into_iter()
                .find(|(_, backend, model)| c.backend == *backend && c.model.as_deref() == *model)
        })
        .map_or(DEFAULT, |(id, ..)| id);
    Ok(Offer {
        picks: PICKS
            .into_iter()
            .map(|(id, backend, _)| Pick {
                id,
                unavailable: why[backend].clone(),
            })
            .collect(),
        chosen,
        shared_with: sharing(b.store(), project)?
            .into_iter()
            .map(|p| p.name)
            .collect(),
    })
}

fn place(project: &Project) -> &str {
    if project.is_local() {
        "this Mac"
    } else {
        &project.kitchen.host
    }
}

/// Whether both the Kitchen on `project`'s Mac and the one its agents run on, which can be older
/// until they next start, can lead with Codex.
fn leads_on_codex(b: &KitchenBridge, project: &Project) -> Result<bool> {
    let k = &project.kitchen;
    let failed = |why: String| BridgeError::Failed(format!("kitchen ls: {why}"));
    let printed = b.kitchen_call(&k.host, "", &["ls"])?;
    let ls: serde_json::Value =
        serde_json::from_str(&printed).map_err(|e| failed(e.to_string()))?;
    let id = crate::kitchen_revive::last_id(b.store().dir(), k).unwrap_or_else(|| k.name.clone());
    let mut listed = ls["kitchens"].as_array().into_iter().flatten();
    let kitchen = listed
        .find(|x| x["id"] == *id || x["name"] == *id)
        .ok_or_else(|| failed(format!("{id} isn't listed")))?;
    let can = |format: &serde_json::Value| format.as_u64().is_some_and(|f| f >= CODEX_LEADS_FROM);
    Ok(can(&ls["formats"]["state"]) && can(&kitchen["state_format"]))
}

/// Why the Kitchen under `project` can't lead with Codex, if it can't or nothing says so.
fn no_codex_lead(b: &KitchenBridge, project: &Project) -> Option<String> {
    let place = place(project);
    match leads_on_codex(b, project) {
        Ok(true) => None,
        Ok(false) => Some(format!(
            "needs a newer Kitchen, the swarm engine, on {place}"
        )),
        Err(e) => {
            eprintln!("yoke: couldn't check whether Codex can lead on {place}: {e}");
            Some(format!(
                "can't be picked until Yoke can check Kitchen, the swarm engine, on {place}"
            ))
        }
    }
}

/// The runtime and model of pick `id`.
fn pick(id: &str) -> Result<(&'static str, Option<&'static str>)> {
    PICKS
        .into_iter()
        .find(|(pick, ..)| *pick == id)
        .map(|(_, backend, model)| (backend, model))
        .ok_or_else(|| {
            BridgeError::Invalid("Yoke can't run a Concierge on that. Pick another.".into())
        })
}

/// Save pick `id` for `project`, and for each project that shares its Concierge.
pub fn choose(store: &Store, project: &Project, id: &str) -> Result<()> {
    let (backend, model) = pick(id)?;
    let mut ids = vec![project.id.clone()];
    ids.extend(sharing(store, project)?.into_iter().map(|p| p.id));
    edit(store, |all| {
        for project in ids {
            if id == DEFAULT {
                all.remove(&project);
            } else {
                let choice = Choice {
                    backend: backend.into(),
                    model: model.map(Into::into),
                };
                all.insert(project, choice);
            }
        }
    })
}

/// Where a change of the Concierge's model has got to.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Switch {
    /// It runs on the new model.
    Done,
    /// Kitchen took the change, and the Concierge hasn't checked in on it yet.
    Pending,
    /// It is set to the new model, and isn't running.
    Down,
}

/// How long a pick waits for the Concierge to check in, and how often it looks. Kitchen gives the
/// restarted session 30 seconds.
const WAIT: Duration = Duration::from_secs(60);
/// The same for Codex, whose new session has 180 seconds to read its role, after the old one stops.
const CODEX_WAIT: Duration = Duration::from_secs(240);
/// How long kitchen's answer to a move can take: it has 120 seconds to check the new side first.
const MOVE_ANSWER: Duration = Duration::from_secs(150);
const LOOK: Duration = Duration::from_secs(1);
/// How many more looks find it unchanged before a change whose answer was lost counts as not taken.
const SETTLED: u32 = 3;

/// What became of a change kitchen was asked for.
#[derive(Debug, Clone, Copy, PartialEq)]
enum End {
    Already,
    Switched,
    Restarting,
    /// It never left its old model, or was started again on it.
    Kept,
    /// It is back on its old model, but needs a prompt or pause resolved.
    Waiting,
    /// It was asked back on its old model and hasn't been seen to come up.
    AskedBack,
    /// A change remains unfinished and safe recovery refuses to guess.
    Unfinished,
    Down,
    /// It is down, and wasn't asked back since everything was stopped.
    Stopped,
    /// It is set to the new model and isn't running.
    NotRunning,
    /// Nothing says what the Concierge runs on now.
    Unknown,
}

/// What a change asks the Concierge to run on.
struct Target {
    backend: &'static str,
    model: &'static str,
}
impl Target {
    /// Whether `a` is set to it. Codex is picked without a model, so any it has will do.
    fn is(&self, a: &AgentState) -> bool {
        self.leads(a) && (self.backend == CODEX || a.model.as_deref() == Some(self.model))
    }
    /// A Kitchen too old to say what runs an agent leads only with Claude.
    fn leads(&self, a: &AgentState) -> bool {
        a.backend.as_deref().unwrap_or(CLAUDE) == self.backend
    }
    fn name(&self) -> &'static str {
        if self.backend == CODEX {
            "Codex"
        } else {
            self.model
        }
    }
}

/// Restart `project`'s Concierge on pick `id`, then save the pick, so what is saved is what it was
/// put on. It keeps the messages waiting for it, and its conversation unless it moves between Claude
/// and Codex: kitchen then hands the new one a written account of the old. The project's audit log
/// gets an entry unless kitchen refused; picking the earlier model again is the undo.
pub fn switch(b: &KitchenBridge, stop: &Stop, project: &Project, id: &str) -> Result<Switch> {
    let wait = if pick(id)?.0 == CODEX {
        CODEX_WAIT
    } else {
        WAIT
    };
    switch_within(b, stop, project, id, wait, LOOK)
}

fn switch_within(
    b: &KitchenBridge,
    stop: &Stop,
    project: &Project,
    id: &str,
    wait: Duration,
    look: Duration,
) -> Result<Switch> {
    let (backend, model) = pick(id)?;
    let target = Target {
        backend,
        model: model.unwrap_or(DEFAULT),
    };
    let saved = chosen(b.store(), project)?;
    let on_codex = saved.as_ref().is_some_and(|c| c.backend == CODEX);
    let was = if on_codex {
        "Codex".into()
    } else {
        saved
            .and_then(|c| c.model)
            .unwrap_or_else(|| DEFAULT.into())
    };
    let end = restart(b, stop, project, &target, on_codex, wait, look)?;
    let saved = match end {
        End::Already | End::Switched | End::Restarting | End::NotRunning => {
            choose(b.store(), project, id)
        }
        _ => Ok(()),
    };
    log(b, project, end, &was, target.name());
    saved?;
    let kept = "The Concierge didn't start on that model, ";
    Err(match end {
        End::Already | End::Switched => return Ok(Switch::Done),
        End::Restarting => return Ok(Switch::Pending),
        End::NotRunning => return Ok(Switch::Down),
        End::Kept => BridgeError::Refused(format!("{kept}so it's still on the one it had.")),
        End::Waiting => BridgeError::Refused(format!("{kept}so it is back on the one it had and waiting for attention. Open Agents to answer its prompt or resolve its pause.")),
        End::AskedBack => BridgeError::Refused(format!("{kept}so Yoke asked for it to start again on the one it had. It hasn't come back yet.")),
        End::Unfinished => BridgeError::Refused("The Concierge’s model change could not be finished safely. Its saved conversation and waiting messages are kept. File a ticket from Help to finish recovery without replacing its conversation.".into()),
        End::Down => BridgeError::Refused(format!("{kept}and Yoke couldn't start it again on the one it had. Its conversation and waiting messages are kept.")),
        End::Stopped => BridgeError::Refused(format!("{kept}and everything was stopped before Yoke could start it again on the one it had. Its conversation and waiting messages are kept.")),
        End::Unknown => BridgeError::Unconfirmed("whether the Concierge changed its model".into()),
    })
}

/// Enter what was done in the audit log of each project the Concierge works for.
fn log(b: &KitchenBridge, project: &Project, end: End, was: &str, model: &str) {
    let how = match end {
        End::Already => return,
        End::Switched => "done",
        End::Restarting => "it was still restarting",
        End::Kept => "it didn't start on that, so it stayed on the model it had",
        End::Waiting => "it is back on its old model and waiting for attention",
        End::AskedBack => "it didn't start on that, so it was asked back on the model it had",
        End::Unfinished => "the change remains unfinished; safe recovery kept its saved conversation and waiting work",
        End::Down => "it didn't start on that, nor again on the model it had",
        End::Stopped => {
            "it didn't start on that, and everything was stopped before it was asked back"
        }
        End::NotRunning => "it is set to that, but wasn't running",
        End::Unknown => "nothing said how it ended, so it may have changed",
    };
    let dir = b.store().dir();
    let action =
        format!("Asked the Concierge to restart and change its model from {was} to {model}: {how}");
    let host = crate::audit::Actor::host(dir);
    let fact = crate::audit::Fact::now("concierge_model", action, host);
    let shared = sharing(b.store(), project).unwrap_or_default();
    for p in shared.iter().chain([project]) {
        if let Err(e) = crate::audit::record(dir, &p.id, std::slice::from_ref(&fact)) {
            crate::applog::write(&format!("audit log for {} not written: {e}", p.id));
        }
    }
}

fn restart(
    b: &KitchenBridge,
    stop: &Stop,
    project: &Project,
    target: &Target,
    on_codex: bool,
    wait: Duration,
    look: Duration,
) -> Result<End> {
    let k = b.kitchen_of(project)?;
    let mut already = false;
    let asked = if target.backend == CODEX {
        if let Some(why) = no_codex_lead(b, project) {
            return Err(BridgeError::Refused(format!("Codex {why}.")));
        }
        let args = ["lead-model", "--backend", CODEX];
        b.kitchen_call_within(&k.host, &k.name, &args, MOVE_ANSWER)
    } else if leads_on_codex(b, project).unwrap_or_else(|e| {
        eprintln!(
            "yoke: couldn't check which Kitchen {} runs on: {e}",
            project.id
        );
        on_codex
    }) {
        // It may be on Codex now. If it isn't, this is the plain change of model.
        let args = ["lead-model", "--backend", CLAUDE, target.model];
        b.kitchen_call_within(&k.host, &k.name, &args, MOVE_ANSWER)
    } else {
        b.kitchen_call(&k.host, &k.name, &["lead-model", target.model])
    };
    let lost = match asked {
        Ok(_) => None,
        Err(BridgeError::Failed(said))
            if said.contains("already runs on that model")
                || said.contains("already runs on Codex") =>
        {
            // Kitchen says so of one that is down too: the status says whether it is up.
            already = true;
            None
        }
        Err(e @ BridgeError::Failed(_)) => return Err(refusal(project, target, e)),
        // The answer was lost, so the change may have been taken: the status says.
        Err(e @ (BridgeError::Timeout(_) | BridgeError::Unreachable(_))) => Some(e),
        Err(e) => return Err(e),
    };
    let until = Instant::now() + wait;
    let mut taken = lost.is_none();
    let mut unchanged = 0;
    loop {
        // What this look shows, if it's the last one.
        let mut seen = End::Unknown;
        match b.status(project) {
            Ok(status) => match status.sous() {
                Some(a) if is_moving(a) => {
                    taken = true;
                    seen = End::Restarting;
                }
                Some(a) if already || target.is(a) => {
                    if is_up(a) {
                        return Ok(if already { End::Already } else { End::Switched });
                    }
                    if is_down(a) {
                        return Ok(End::NotRunning);
                    }
                    seen = End::Restarting;
                }
                Some(a) if is_down(a) => {
                    return Ok(put_back(
                        b,
                        stop,
                        project,
                        &k,
                        &status.kitchen_id,
                        target,
                        wait,
                        look,
                    ))
                }
                Some(a) if taken && is_up(a) => return Ok(End::Kept),
                // Starting on the model it had: the next look says whether it comes up.
                Some(_) if taken => {}
                // Kitchen can take minutes to check the other side before it starts a move.
                Some(a) if !target.leads(a) => {}
                Some(_) => {
                    // A command whose answer was lost may still be on its way in.
                    unchanged += 1;
                    if let Some(e) = lost.as_ref().filter(|_| unchanged > SETTLED) {
                        return Err(e.clone());
                    }
                }
                None => {}
            },
            Err(e) => eprintln!(
                "yoke: reading {}'s Concierge as it changes model: {e}",
                project.id
            ),
        }
        if Instant::now() >= until {
            return Ok(seen);
        }
        std::thread::sleep(look);
    }
}

/// Its process is there and its session has checked in; one at a prompt is up too.
fn is_up(a: &AgentState) -> bool {
    a.ready && a.state != EXITED
}

/// It won't come up by itself; one that is neither this nor up is still starting.
fn is_down(a: &AgentState) -> bool {
    a.state == EXITED || (a.blocked.is_some() && !a.ready)
}

/// Kitchen's word for an agent whose process is gone, which it says before it clears `ready`.
const EXITED: &str = "exited";

fn is_moving(a: &AgentState) -> bool {
    a.switching || a.lead_cutover().is_some_and(|c| c.moving)
}

/// Start a Concierge that is down after a failed change again, on the model it had.
#[allow(clippy::too_many_arguments)]
fn put_back(
    b: &KitchenBridge,
    stop: &Stop,
    project: &Project,
    k: &KitchenRef,
    id: &str,
    failed: &Target,
    wait: Duration,
    look: Duration,
) -> End {
    let unstopped = stop.unstopped_while_borrowed();
    use crate::agents_start::Started;
    let asked = match crate::agents_start::bring_back_within(b, stop, k, Some(id), wait, &|| false)
    {
        Started::Stopped => return End::Stopped,
        Started::Up { .. } | Started::Busy { .. } | Started::Unknown { .. } => true,
        Started::Refused { code, .. }
            if matches!(code.as_str(), "binding_unknown" | "still_exiting") =>
        {
            return End::Unfinished
        }
        Started::Refused { code, .. } => matches!(
            code.as_str(),
            "lead_blocked" | "lead_paused" | "lead_not_ready"
        ),
        Started::Unsupported => return End::Unfinished,
        Started::Mismatch { .. } | Started::Failed { .. } | Started::Unreachable { .. } => false,
    };
    if !unstopped() {
        return End::Stopped;
    }
    if !asked {
        return End::Down;
    }
    let until = Instant::now() + wait;
    loop {
        if !unstopped() {
            return End::Stopped;
        }
        if let Ok(status) = b.status(project) {
            if let Some(a) =
                (status.sous()).filter(|a| is_up(a) && a.ready && !is_moving(a) && !failed.is(a))
            {
                if !unstopped() {
                    return End::Stopped;
                }
                return if a.blocked.is_some() || a.paused.is_some() {
                    End::Waiting
                } else {
                    End::Kept
                };
            }
        }
        if Instant::now() >= until {
            return End::AskedBack;
        }
        std::thread::sleep(look);
    }
}

/// Kitchen's refusal of a change, in words for the person.
fn refusal(project: &Project, target: &Target, e: BridgeError) -> BridgeError {
    let said = e.to_string();
    let place = place(project);
    eprintln!(
        "yoke: kitchen didn't change {}'s Concierge's model: {said}",
        project.id
    );
    let has = |words: &str| said.contains(words);
    // An app update replaces the kitchen command, while a swarm keeps the one it was opened with.
    let old = has("unrecognized subcommand 'lead-model'") || has("ERR_KITCHEN UNSUPPORTED");
    let why = if old {
        format!("Kitchen, the swarm engine on {place}, is too old to change the Concierge's model. Update it, then pick the model again.")
    } else if crate::kitchen_revive::not_open(&e).is_some() || has("unknown kitchen") {
        "This project's Concierge isn't running. Start it, then pick the model again.".into()
    } else if has("change of account or model pending") || has("moving to another backend") {
        "The Concierge is already restarting. Try again in a minute.".into()
    } else if target.backend == CODEX && has("Codex") {
        format!("Kitchen, the swarm engine, couldn't start Codex on {place}, so the Concierge is still on the model it had. Check that Codex is signed in and working there, then pick it again.")
    } else {
        "The Concierge can't change its model right now. Try again once it has answered a message."
            .into()
    };
    BridgeError::Refused(why)
}

/// A removed project's choice goes with it.
pub fn forget_project(store: &Store, project: &str) -> Result<()> {
    edit(store, |all| {
        all.remove(project);
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    /// The rig's Concierge, as `kitchen status` says it: `file` holds the status it answers.
    fn says(rig: &Rig, model: &str, moving: bool, blocked: &str) {
        says_ready(rig, model, moving, blocked, blocked == "null");
    }

    fn says_ready(rig: &Rig, model: &str, moving: bool, blocked: &str, ready: bool) {
        says_state(rig, model, moving, blocked, ready, "idle");
    }

    fn says_state(rig: &Rig, model: &str, moving: bool, blocked: &str, ready: bool, state: &str) {
        let status = format!(
            r#"{{"kitchen_id":"i1","agents":[{{"name":"sous","role":"sous","state":"{state}","alive":true,"model":{model},"ready":{ready},"blocked":{blocked},"lead_cutover":{{"account":null,"moving":{moving}}}}}]}}"#
        );
        std::fs::write(rig.dir.path().join("lead.json"), status).unwrap();
    }

    /// A kitchen whose `lead-model` does `lead_model` and whose status is what [`says`] wrote.
    fn answers(rig: &Rig, lead_model: &str, open: &str) {
        rig.kitchen_cases(&format!(
            r#"  lead-model) {lead_model} ;;
  resume-only) {open}; echo '{{"code":"resumed","attempt":"a1"}}' ;;
  start-delivery) echo '{{"code":"released"}}' ;;
  ls) echo '{{"operations":["resume-only","start-delivery"],"kitchens":[{{"id":"i1","name":"chef","cwd":"/work/chef","running":true}}]}}' ;;
  status) cat "$(dirname "$0")/lead.json" ;;"#
        ));
    }

    /// Makes the rig's ssh lose the connection after a command that leaves a `drop` file.
    fn lossy(rig: &Rig) {
        let (ssh, real) = (rig.dir.path().join("ssh"), rig.dir.path().join("ssh.real"));
        std::fs::rename(&ssh, &real).unwrap();
        std::fs::copy(&real, &ssh).unwrap();
        std::fs::write(
            &ssh,
            "#!/bin/sh\nd=$(dirname \"$0\")\n\"$d/ssh.real\" \"$@\"\nrc=$?\n[ -e \"$d/drop\" ] || exit $rc\nrm \"$d/drop\"\nexit 255\n",
        )
        .unwrap();
    }

    const ASKS: &str = r#"{"reason":"needs approval"}"#;

    fn try_switch(rig: &Rig, p: &Project, id: &str) -> Result<Switch> {
        try_for(rig, p, id, Duration::from_millis(1500))
    }

    /// For a change that takes several looks to settle: each starts scripts, which can use up
    /// [`try_switch`]'s wait on a busy Mac.
    fn settle(rig: &Rig, p: &Project, id: &str) -> Result<Switch> {
        try_for(rig, p, id, WAIT)
    }

    fn try_for(rig: &Rig, p: &Project, id: &str, wait: Duration) -> Result<Switch> {
        let stop = Stop::load(rig.bridge.store().dir());
        switch_within(&rig.bridge, &stop, p, id, wait, Duration::from_millis(20))
    }

    /// What `p`'s audit log says was done to its Concierge.
    fn logged(rig: &Rig, p: &Project) -> Vec<String> {
        let log = crate::audit::read(rig.bridge.store().dir(), &p.id).unwrap();
        log.entries.into_iter().map(|e| e.action).collect()
    }

    fn ran(rig: &Rig, sub: &str) -> Vec<Vec<String>> {
        let calls = rig.calls().into_iter();
        calls.filter(|c| c[0] == sub).collect()
    }

    #[test]
    fn a_pick_restarts_the_concierge_on_it_and_back_and_is_saved_once_it_checks_in() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        let s = rig.bridge.store();
        let lead = |model: &str| {
            format!(
                r#"d=$(dirname "$0"); sed -e 's/"model":[^,]*/"model":"{model}"/' "$d/lead.json" > "$d/next.json"; mv "$d/next.json" "$d/lead.json""#
            )
        };
        says(&rig, "null", false, "null");
        answers(&rig, &lead("opus"), "exit 1");
        assert_eq!(try_switch(&rig, &p, "opus"), Ok(Switch::Done));
        assert_eq!(chosen(s, &p).unwrap(), on("claude", Some("opus")));
        // The default is named, or a resumed conversation stays on its last model.
        answers(&rig, &lead("default"), "exit 1");
        assert_eq!(try_switch(&rig, &p, "default"), Ok(Switch::Done));
        assert_eq!(chosen(s, &p).unwrap(), None);
        let asked = ran(&rig, "lead-model");
        assert_eq!(asked.len(), 2);
        assert_eq!(asked[0].last().unwrap(), "opus");
        assert_eq!(asked[1].last().unwrap(), "default");
        assert_eq!(
            logged(&rig, &p),
            [
                "Asked the Concierge to restart and change its model from default to opus: done",
                "Asked the Concierge to restart and change its model from opus to default: done",
            ]
        );
        let log = crate::audit::read(s.dir(), &p.id).unwrap();
        let times: Vec<_> = log.entries.iter().map(|e| e.at).collect();
        assert!(times.iter().all(|at| *at > 1_700_000_000_000), "{times:?}");
    }

    #[test]
    fn a_concierge_still_restarting_when_the_wait_ends_is_said_to_be_switching() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says(&rig, "null", true, "null");
        answers(&rig, "echo '{}'", "exit 1");
        assert_eq!(try_switch(&rig, &p, "fable"), Ok(Switch::Pending));
        assert_eq!(
            chosen(rig.bridge.store(), &p).unwrap(),
            on("claude", Some("fable"))
        );
    }

    #[test]
    fn a_taken_change_nothing_was_seen_of_is_neither_done_nor_restarting() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        answers(&rig, "echo '{}'", "exit 1");
        let none = r#"{"kitchen_id":"i1","agents":[]}"#;
        // The Concierge isn't listed, or the status can't be read at all.
        for status in [none, "garbled"] {
            std::fs::write(rig.dir.path().join("lead.json"), status).unwrap();
            let e = try_switch(&rig, &p, "opus").unwrap_err();
            assert!(matches!(e, BridgeError::Unconfirmed(_)), "{status}: {e:?}");
            assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), None);
        }
        // Nor is one last seen restarting, once nothing can be read any more.
        rig.kitchen_cases(
            "  lead-model) echo '{}' ;;\n  status) d=\"$(dirname \"$0\")\"; cat \"$d/lead.json\"; echo garbled > \"$d/lead.json\" ;;",
        );
        // That takes two looks, so the wait grows until both fit in it, however busy the Mac.
        let mut wait = Duration::from_millis(1500);
        let said = loop {
            says(&rig, "null", true, "null");
            let before = ran(&rig, "status").len();
            let said = try_for(&rig, &p, "opus", wait);
            if ran(&rig, "status").len() > before + 1 || wait > WAIT {
                break said;
            }
            choose(rig.bridge.store(), &p, "default").unwrap();
            wait *= 2;
        };
        let e = said.unwrap_err();
        assert!(matches!(e, BridgeError::Unconfirmed(_)), "{e:?}");
        assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), None);
    }

    #[test]
    fn a_refused_change_says_why_and_saves_nothing() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says(&rig, "null", false, "null");
        for (kitchen, told) in [
            ("error: unrecognized subcommand 'lead-model'", "on this Mac, is too old"),
            ("ERR_KITCHEN UNSUPPORTED: this kitchen's supervisor (pid 7) runs an older build", "on this Mac, is too old"),
            ("ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef", "isn't running"),
            ("ERR_KITCHEN lead model change refused: the sous already has a restart or a change of account or model pending", "already restarting"),
            ("ERR_KITCHEN lead model change refused: the sous is not running a ready Claude session", "right now"),
        ] {
            answers(&rig, &format!("echo \"{kitchen}\" >&2; exit 1"), "exit 1");
            let e = try_switch(&rig, &p, "opus").unwrap_err();
            assert!(
                matches!(&e, BridgeError::Refused(m) if m.contains(told) && !m.contains("sous")),
                "{e:?}"
            );
            assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), None);
        }
        assert!(ran(&rig, "resume-only").is_empty());
        assert!(logged(&rig, &p).is_empty());
    }

    #[test]
    fn a_concierge_already_on_the_pick_is_only_saved() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        answers(&rig, ALREADY, "exit 1");
        says(&rig, r#""opus""#, false, "null");
        assert_eq!(try_switch(&rig, &p, "opus"), Ok(Switch::Done));
        assert_eq!(
            chosen(rig.bridge.store(), &p).unwrap(),
            on("claude", Some("opus"))
        );
    }

    /// Kitchen compares models before it looks whether the Concierge is up.
    const ALREADY: &str = "echo 'ERR_KITCHEN lead model change refused: the sous already runs on that model' >&2; exit 1";

    #[test]
    fn a_concierge_on_the_pick_but_down_isnt_said_to_run_on_it() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        for kitchen in [ALREADY, "echo '{}'"] {
            answers(&rig, kitchen, "exit 1");
            // Held at startup, then with its process gone, before and after kitchen has noticed.
            for (blocked, ready, state) in [
                (r#"{"reason":"it did not check in"}"#, false, "blocked"),
                ("null", false, "exited"),
                ("null", true, "exited"),
            ] {
                says_state(&rig, r#""opus""#, false, blocked, ready, state);
                let said = try_switch(&rig, &p, "opus");
                assert_eq!(said, Ok(Switch::Down), "{kitchen} {state}");
                // It comes up on that model when it is started, so that is the pick in force.
                assert_eq!(
                    chosen(rig.bridge.store(), &p).unwrap(),
                    on("claude", Some("opus"))
                );
                assert!(logged(&rig, &p).last().unwrap().ends_with("wasn't running"));
            }
            // Still starting on it, and at a prompt with its session up.
            says_state(&rig, r#""opus""#, false, "null", false, "starting");
            assert_eq!(try_switch(&rig, &p, "opus"), Ok(Switch::Pending));
            says_state(&rig, r#""opus""#, false, ASKS, true, "blocked");
            assert_eq!(try_switch(&rig, &p, "opus"), Ok(Switch::Done));
            choose(rig.bridge.store(), &p, DEFAULT).unwrap();
        }
        assert!(ran(&rig, "resume-only").is_empty());
    }

    #[test]
    fn a_concierge_whose_process_is_gone_isnt_said_to_be_on_the_model_it_had() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says_state(&rig, "null", false, "null", false, "exited");
        answers(&rig, "echo '{}'", "echo '{}'");
        let e = try_switch(&rig, &p, "opus").unwrap_err();
        assert!(e.to_string().contains("hasn't come back yet"), "{e}");
        assert_eq!(ran(&rig, "resume-only").len(), 1);
    }

    #[test]
    fn a_concierge_that_didnt_start_on_the_pick_is_started_again_as_it_was() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says(&rig, "null", false, r#"{"reason":"it did not check in"}"#);
        // Its last process is still exiting the first time.
        let open = r#"d="$(dirname "$0")"; [ -e "$d/tried" ] || { : > "$d/tried"; echo '{"code":"still_exiting"}'; exit 0; }; sed -e 's/"ready":false,"blocked":{[^}]*}/"ready":true,"blocked":null/' "$d/lead.json" > "$d/next.json"; mv "$d/next.json" "$d/lead.json""#;
        answers(&rig, "echo '{}'", open);
        let e = try_switch(&rig, &p, "opus").unwrap_err();
        assert!(e.to_string().contains("still on the one it had"), "{e}");
        let opens = ran(&rig, "resume-only");
        assert_eq!(opens.len(), 2);
        assert!(opens[1].contains(&"--kitchen-id".to_string()), "{opens:?}");
        assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), None);
        // One kitchen kept running is left alone, at a prompt or not.
        for blocked in ["null", ASKS] {
            says_ready(&rig, "null", false, blocked, true);
            let e = try_switch(&rig, &p, "opus").unwrap_err();
            assert!(e.to_string().contains("still on the one it had"), "{e}");
        }
        assert_eq!(ran(&rig, "resume-only").len(), 2);
    }

    #[test]
    fn a_concierge_found_down_after_a_lost_answer_is_started_again() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        lossy(&rig);
        says(&rig, "null", false, r#"{"reason":"it did not check in"}"#);
        answers(&rig, r#": > "$(dirname "$0")/drop""#, "echo '{}'");
        let e = try_switch(&rig, &p, "opus").unwrap_err();
        assert!(e.to_string().contains("hasn't come back yet"), "{e}");
        assert_eq!(ran(&rig, "resume-only").len(), 1);
    }

    #[test]
    fn a_concierge_asked_back_is_only_said_to_be_back_once_it_is() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says(&rig, "null", false, r#"{"reason":"it did not check in"}"#);
        answers(&rig, "echo '{}'", "echo '{}'");
        let e = try_switch(&rig, &p, "opus").unwrap_err();
        assert!(e.to_string().contains("hasn't come back yet"), "{e}");
        assert_eq!(ran(&rig, "resume-only").len(), 1);
        assert!(logged(&rig, &p)[0].ends_with("asked back on the model it had"));
    }

    #[test]
    fn a_reopen_whose_answer_is_lost_is_settled_by_the_status() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        lossy(&rig);
        says(&rig, "null", false, r#"{"reason":"it did not check in"}"#);
        // It starts, the answer is lost, and kitchen refuses a second open.
        let open = r#"d="$(dirname "$0")"; [ ! -e "$d/tried" ] || exit 1; : > "$d/tried"; : > "$d/drop"; sed -e 's/"ready":false,"blocked":{[^}]*}/"ready":true,"blocked":null/' "$d/lead.json" > "$d/next.json"; mv "$d/next.json" "$d/lead.json""#;
        answers(&rig, "echo '{}'", open);
        let e = try_switch(&rig, &p, "opus").unwrap_err();
        assert!(e.to_string().contains("still on the one it had"), "{e}");
    }

    #[test]
    fn an_unfinished_change_is_not_reported_as_an_unknown_signin_or_a_restored_lead() {
        for code in ["binding_unknown", "still_exiting"] {
            let rig = Rig::new();
            let p = rig.project("local", "chef", "/work/chef");
            says_state(&rig, "null", false, "null", false, "exited");
            answers(
                &rig,
                "echo '{}'",
                &format!(
                    r#"echo '{{"code":"{code}","text":"The change was not finished. kitchen open --resume finishes it."}}'; exit 0"#
                ),
            );
            assert!(is_down(rig.bridge.status(&p).unwrap().sous().unwrap()));
            let error = try_switch(&rig, &p, "opus").unwrap_err().to_string();
            assert!(!ran(&rig, "resume-only").is_empty());
            assert!(error.contains("could not be finished safely"), "{error}");
            assert!(error.contains("File a ticket from Help"), "{error}");
            assert!(!error.contains("open --resume"));
            assert!(logged(&rig, &p)
                .last()
                .unwrap()
                .contains("change remains unfinished"));
            assert!(rig.calls().iter().all(|c| c[0] != "open"));
        }
    }

    #[test]
    fn a_put_back_that_cannot_reach_or_start_the_lead_is_not_said_to_be_asked() {
        for unreachable in [false, true] {
            let rig = Rig::new();
            let p = rig.project(
                if unreachable { "box" } else { "local" },
                "chef",
                "/work/chef",
            );
            says(&rig, "null", false, "null");
            answers(&rig, "echo '{}'", "exit 1");
            if unreachable {
                std::fs::write(rig.dir.path().join("ssh"), "#!/bin/sh\nexit 255\n").unwrap();
            }
            let stop = Stop::load(rig.bridge.store().dir());
            assert_eq!(
                put_back(
                    &rig.bridge,
                    &stop,
                    &p,
                    &p.kitchen,
                    "i1",
                    &Target {
                        backend: CLAUDE,
                        model: "opus"
                    },
                    Duration::from_millis(20),
                    Duration::ZERO
                ),
                End::Down
            );
            assert_eq!(ran(&rig, "resume-only").len(), usize::from(!unreachable));
        }
    }

    #[test]
    fn a_put_back_that_checks_in_at_a_prompt_is_waiting_not_down_or_busy() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says(&rig, "null", false, r#"{"reason":"answer the prompt"}"#);
        answers(
            &rig,
            "echo '{}'",
            r#"d="$(dirname "$0")"; sed 's/"ready":false/"ready":true/' "$d/lead.json" > "$d/next.json"; mv "$d/next.json" "$d/lead.json""#,
        );
        let error = try_switch(&rig, &p, "opus").unwrap_err().to_string();
        assert!(error.contains("waiting for attention"), "{error}");
        assert_eq!(ran(&rig, "resume-only").len(), 1);
        assert!(logged(&rig, &p)
            .last()
            .unwrap()
            .contains("waiting for attention"));
    }

    #[test]
    fn a_concierge_isnt_started_again_once_everything_is_stopped() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        says(&rig, "null", false, r#"{"reason":"it did not check in"}"#);
        answers(&rig, "echo '{}'", "echo '{}'");
        let stop = std::sync::Arc::new(Stop::load(rig.bridge.store().dir()));
        stop.stop("Dan");
        let (wait, look) = (Duration::from_millis(100), Duration::from_millis(20));
        let e = switch_within(&rig.bridge, &stop, &p, "opus", wait, look).unwrap_err();
        assert!(e.to_string().contains("everything was stopped"), "{e}");
        assert!(logged(&rig, &p)[0].contains("everything was stopped"));
        assert!(ran(&rig, "resume-only").is_empty());
    }

    #[test]
    fn a_lost_answer_is_settled_by_what_the_concierge_runs_on() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        lossy(&rig);
        answers(&rig, ": > \"$(dirname \"$0\")/drop\"", "exit 1");
        let dropped = r#": > "$(dirname "$0")/drop""#;
        rig.kitchen_cases(&format!(
            "  lead-model) {dropped} ;;\n  status) d=\"$(dirname \"$0\")\"; [ -e \"$d/read\" ] || {{ : > \"$d/read\"; {dropped}; }}; cat \"$d/lead.json\" ;;"
        ));
        says(&rig, r#""opus""#, false, "null");
        assert_eq!(settle(&rig, &p, "opus"), Ok(Switch::Done));
        says(&rig, r#""opus""#, false, "null");
        let e = settle(&rig, &p, "fable").unwrap_err();
        assert!(matches!(e, BridgeError::Unreachable(_)), "{e:?}");
        assert_eq!(
            chosen(rig.bridge.store(), &p).unwrap(),
            on("claude", Some("opus"))
        );
        assert!(ran(&rig, "resume-only").is_empty());
        // At a permission prompt it is up, so it isn't asked back.
        says_ready(&rig, r#""opus""#, false, ASKS, true);
        let e = settle(&rig, &p, "fable").unwrap_err();
        assert!(matches!(e, BridgeError::Unreachable(_)), "{e:?}");
        assert!(ran(&rig, "resume-only").is_empty());
        says(&rig, r#""opus""#, false, "null");
        // Seen restarting, it was taken, whether it is still at it or back on its old model.
        std::fs::remove_file(rig.dir.path().join("read")).unwrap();
        rig.kitchen_cases(&format!(
            "  lead-model) {dropped} ;;\n  status) d=\"$(dirname \"$0\")\"; cat \"$d/lead.json\"; [ ! -e \"$d/then.json\" ] || mv \"$d/then.json\" \"$d/lead.json\" ;;"
        ));
        let lead = rig.dir.path().join("lead.json");
        std::fs::copy(&lead, rig.dir.path().join("then.json")).unwrap();
        says(&rig, r#""opus""#, true, "null");
        let e = settle(&rig, &p, "default").unwrap_err();
        assert!(e.to_string().contains("still on the one it had"), "{e}");
        says(&rig, r#""opus""#, true, "null");
        assert_eq!(try_switch(&rig, &p, "default"), Ok(Switch::Pending));
        choose(rig.bridge.store(), &p, "opus").unwrap();
        says(&rig, r#""opus""#, false, "null");
        // One look finds it unchanged, then nothing answers: that says nothing either.
        rig.kitchen_cases(&format!(
            "  lead-model) {dropped} ;;\n  status) d=\"$(dirname \"$0\")\"; [ ! -e \"$d/read\" ] || {dropped}; : > \"$d/read\"; cat \"$d/lead.json\" ;;"
        ));
        let e = try_switch(&rig, &p, "fable").unwrap_err();
        assert!(matches!(e, BridgeError::Unconfirmed(_)), "{e:?}");
        assert_eq!(
            chosen(rig.bridge.store(), &p).unwrap(),
            on("claude", Some("opus"))
        );
        // Nothing answers any more, so nobody can say.
        rig.kitchen_cases(&format!("  lead-model|status) {dropped} ;;"));
        let e = try_switch(&rig, &p, "fable").unwrap_err();
        assert!(matches!(e, BridgeError::Unconfirmed(_)), "{e:?}");
        assert!(logged(&rig, &p)
            .last()
            .unwrap()
            .contains("may have changed"));
    }

    /// A kitchen that can lead with Codex: its command and its agents' supervisor save in `reads`
    /// and `saved`. `lead_model` is what its `lead-model` does, with `$d` its folder.
    fn leads_with_codex(rig: &Rig, reads: u64, saved: u64, lead_model: &str) {
        rig.kitchen_cases(&format!(
            r#"  lead-model) d=$(dirname "$0"); {lead_model} ;;
  resume-only) echo '{{"code":"conversation_missing","text":"gone"}}' ;;
  ls) echo '{{"operations":["resume-only","start-delivery"],"formats":{{"request":8,"state":{reads}}},"kitchens":[{{"id":"i1","name":"chef","cwd":"/work/chef","running":true,"state_format":{saved}}}]}}' ;;
  status) d=$(dirname "$0"); cat "$d/lead.json"; [ ! -e "$d/then.json" ] || mv "$d/then.json" "$d/lead.json" ;;"#
        ));
    }

    /// Writes `file` as the status of a Concierge on `backend`, up or exited, in the middle of a
    /// move when `switch` names its phase.
    fn leads(rig: &Rig, file: &str, backend: &str, model: &str, up: bool, switch: Option<&str>) {
        let state = if up { "idle" } else { "exited" };
        let switch = switch.map_or(String::new(), |phase| {
            format!(r#","lead_switch":{{"from":"claude","to":"codex","phase":"{phase}"}}"#)
        });
        let status = format!(
            r#"{{"kitchen_id":"i1","agents":[{{"name":"sous","role":"sous","backend":"{backend}","state":"{state}","model":{model},"ready":{up},"blocked":null}}]{switch}}}"#
        );
        std::fs::write(rig.dir.path().join(file), status).unwrap();
    }

    #[test]
    fn a_pick_of_codex_moves_the_concierge_there_and_one_of_claude_moves_it_back() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        leads_with_codex(&rig, 18, 18, "echo '{}'");
        // The old one is still up while it is told to stop.
        leads(&rig, "lead.json", "claude", "null", true, Some("stopping"));
        leads(&rig, "then.json", "codex", r#""sol""#, true, None);
        assert_eq!(settle(&rig, &p, "codex"), Ok(Switch::Done));
        assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), on("codex", None));
        leads(
            &rig,
            "lead.json",
            "codex",
            r#""sol""#,
            true,
            Some("stopping"),
        );
        leads(&rig, "then.json", "claude", r#""opus""#, true, None);
        assert_eq!(settle(&rig, &p, "opus"), Ok(Switch::Done));
        assert_eq!(
            chosen(rig.bridge.store(), &p).unwrap(),
            on("claude", Some("opus"))
        );
        let asked = ran(&rig, "lead-model");
        assert!(asked[0].ends_with(&["--backend".into(), "codex".into()]));
        assert!(asked[1].ends_with(&["--backend".into(), "claude".into(), "opus".into()]));
        assert_eq!(
            logged(&rig, &p),
            [
                "Asked the Concierge to restart and change its model from default to Codex: done",
                "Asked the Concierge to restart and change its model from Codex to opus: done",
            ]
        );
    }

    #[test]
    fn a_concierge_last_put_on_codex_is_moved_back_even_when_kitchen_cant_be_checked() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        choose(rig.bridge.store(), &p, "codex").unwrap();
        rig.kitchen_cases(
            "  ls) exit 1 ;;\n  lead-model) echo '{}' ;;\n  status) cat \"$(dirname \"$0\")/lead.json\" ;;",
        );
        leads(&rig, "lead.json", "claude", r#""opus""#, true, None);
        assert_eq!(settle(&rig, &p, "opus"), Ok(Switch::Done));
        let asked = ran(&rig, "lead-model");
        assert!(asked[0].ends_with(&["--backend".into(), "claude".into(), "opus".into()]));
    }

    #[test]
    fn a_concierge_already_on_codex_is_only_saved() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        let already = "echo 'ERR_KITCHEN the sous already runs on Codex' >&2; exit 1";
        leads_with_codex(&rig, 18, 18, already);
        leads(&rig, "lead.json", "codex", "null", true, None);
        assert_eq!(settle(&rig, &p, "codex"), Ok(Switch::Done));
        assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), on("codex", None));
        assert!(logged(&rig, &p).is_empty());
    }

    #[test]
    fn codex_is_asked_for_only_where_both_kitchens_can_lead_with_it() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        leads(&rig, "lead.json", "claude", "null", true, None);
        for (reads, saved) in [(17, 17), (18, 17), (17, 18)] {
            leads_with_codex(&rig, reads, saved, "echo '{}'");
            let e = try_switch(&rig, &p, "codex").unwrap_err();
            assert_eq!(
                e,
                BridgeError::Refused(
                    "Codex needs a newer Kitchen, the swarm engine, on this Mac.".into()
                )
            );
        }
        // It can't be asked, or doesn't list this project's agents.
        for ls in ["exit 1", r#"echo '{"formats":{"state":18},"kitchens":[]}'"#] {
            rig.kitchen_cases(&format!("  ls) {ls} ;;"));
            let e = try_switch(&rig, &p, "codex").unwrap_err().to_string();
            assert!(e.contains("until Yoke can check Kitchen"), "{e}");
        }
        assert!(ran(&rig, "lead-model").is_empty());
        assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), None);
        assert!(logged(&rig, &p).is_empty());
    }

    #[test]
    fn a_move_to_codex_that_fails_leaves_the_pick_it_had() {
        let rig = Rig::new();
        let p = rig.project("local", "chef", "/work/chef");
        choose(rig.bridge.store(), &p, "opus").unwrap();
        leads_with_codex(&rig, 18, 18, "echo '{}'");
        leads(&rig, "lead.json", "codex", "null", false, Some("starting"));
        leads(&rig, "then.json", "claude", r#""opus""#, true, None);
        let e = settle(&rig, &p, "codex").unwrap_err().to_string();
        assert!(e.contains("still on the one it had"), "{e}");
        // Neither side could start.
        leads(&rig, "lead.json", "codex", "null", false, Some("starting"));
        leads(&rig, "then.json", "claude", r#""opus""#, false, None);
        let e = settle(&rig, &p, "codex").unwrap_err().to_string();
        assert!(e.contains("couldn't start it again"), "{e}");
        // Kitchen refuses it before the old one stops, for Codex's sake or for another reason.
        let not_ready =
            "echo 'ERR_KITCHEN the sous is not running a ready Claude session' >&2; exit 1";
        leads_with_codex(&rig, 18, 18, not_ready);
        let e = settle(&rig, &p, "codex").unwrap_err().to_string();
        assert!(e.contains("right now") && !e.contains("signed in"), "{e}");
        leads_with_codex(
            &rig,
            18,
            18,
            "echo 'ERR_KITCHEN sous: Codex: Not logged in' >&2; exit 1",
        );
        let e = settle(&rig, &p, "codex").unwrap_err().to_string();
        assert!(
            e.contains("Codex is signed in") && !e.contains("sous"),
            "{e}"
        );
        assert_eq!(
            chosen(rig.bridge.store(), &p).unwrap(),
            on("claude", Some("opus"))
        );
    }

    #[test]
    fn a_move_whose_answer_is_lost_isnt_taken_for_refused_while_kitchen_checks() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        lossy(&rig);
        leads_with_codex(&rig, 18, 18, r#": > "$d/drop""#);
        leads(&rig, "lead.json", "claude", "null", true, None);
        // More looks than settle a change of model.
        let e = try_for(&rig, &p, "codex", Duration::from_secs(5)).unwrap_err();
        assert!(ran(&rig, "status").len() > SETTLED as usize + 1);
        assert!(matches!(e, BridgeError::Unconfirmed(_)), "{e:?}");
        assert_eq!(chosen(rig.bridge.store(), &p).unwrap(), None);
    }

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    /// A project named `name`, in swarm `swarm`.
    fn project(s: &Store, name: &str, swarm: &str) -> Project {
        let kitchen = KitchenRef {
            host: "local".into(),
            name: swarm.into(),
        };
        s.add_project(name, &format!("/{name}"), kitchen).unwrap()
    }

    fn on(backend: &str, model: Option<&str>) -> Option<Choice> {
        Some(Choice {
            backend: backend.into(),
            model: model.map(Into::into),
        })
    }

    #[test]
    fn each_project_keeps_its_own_pick_and_the_default_keeps_none() {
        let (_d, s) = store();
        let (a, b) = (project(&s, "a", "one"), project(&s, "b", "two"));
        assert_eq!(chosen(&s, &a).unwrap(), None);
        choose(&s, &a, "opus").unwrap();
        choose(&s, &b, "fable").unwrap();
        assert_eq!(chosen(&s, &a).unwrap(), on("claude", Some("opus")));
        assert_eq!(chosen(&s, &b).unwrap(), on("claude", Some("fable")));
        choose(&s, &a, "default").unwrap();
        assert_eq!(chosen(&s, &a).unwrap(), None);
        assert_eq!(chosen(&s, &b).unwrap(), on("claude", Some("fable")));
        forget_project(&s, &b.id).unwrap();
        assert_eq!(chosen(&s, &b).unwrap(), None);
    }

    #[test]
    fn a_pick_no_concierge_can_run_on_is_refused_and_changes_nothing() {
        let (_d, s) = store();
        let a = project(&s, "a", "one");
        choose(&s, &a, "opus").unwrap();
        for id in ["sonnet", "opus; rm -rf /", ""] {
            let e = choose(&s, &a, id).unwrap_err();
            assert!(matches!(e, BridgeError::Invalid(_)), "{id}");
        }
        assert_eq!(chosen(&s, &a).unwrap(), on("claude", Some("opus")));
    }

    #[test]
    fn projects_in_one_swarm_share_the_pick_of_their_one_concierge() {
        let (_d, s) = store();
        let (a, b) = (project(&s, "a", "one"), project(&s, "b", "one"));
        // Not told which swarm it is in: it shares with nobody, not even another like it.
        let (x, y) = (project(&s, "x", ""), project(&s, "y", ""));
        choose(&s, &a, "fable").unwrap();
        assert_eq!(chosen(&s, &b).unwrap(), on("claude", Some("fable")));
        // One that joins the swarm later takes its pick, and can put it back for all.
        let c = project(&s, "c", "one");
        assert_eq!(chosen(&s, &c).unwrap(), on("claude", Some("fable")));
        choose(&s, &c, "default").unwrap();
        for p in [&a, &b, &c] {
            assert_eq!(chosen(&s, p).unwrap(), None, "{}", p.name);
        }
        choose(&s, &x, "opus").unwrap();
        assert_eq!(chosen(&s, &y).unwrap(), None);
    }
}
