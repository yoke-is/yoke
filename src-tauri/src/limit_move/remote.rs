//! The usage-limit mover for the kitchens of one other Mac, reached over SSH. Its agents can move
//! only to accounts that Mac's own Kitchen can launch: those named in its `kitchen.json`, and its
//! own login. How full each one is comes from what that Kitchen's agents report. A move starts a
//! new agent there on the other account and hands it the old one's work, as on this Mac: a
//! conversation resumed under another account stops at a prompt Yoke never answers. The lead
//! isn't moved, as on this Mac.

use super::{
    cook_of, failed, is_limit_pause, replace, same_person, Applied, Cook, Live, Move, Mover, Stay,
    StayWhy, MOVE, TRIED,
};
use crate::accounts::{self, Account, AccountView, SignIn};
use crate::agents::{self, Profile};
use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Result};
use crate::owners::Who;
use crate::spend::Listed;
use crate::store::{KitchenRef, Project};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a sign-in check on the other Mac may take.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(30);

/// How long what a kitchen said about starting agents on other accounts stands: one is updated rarely, and
/// asking costs a call over SSH on every pass of the watcher.
const CAN_SWITCH_FOR: Duration = Duration::from_secs(600);

/// Whether each kitchen, by Yoke data folder, host and name, can start an agent on another
/// account, and when it said so.
type Said = BTreeMap<(std::path::PathBuf, String, String), (bool, Instant)>;
static CAN_SWITCH: Mutex<Said> = Mutex::new(BTreeMap::new());

#[cfg(test)]
fn clear_can_switch() {
    CAN_SWITCH.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// Reads that Mac's Kitchen config, where the accounts it can launch are named.
const KITCHEN_JSON: &str =
    r#"cat "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json" 2>/dev/null || true"#;

/// Runs a launcher in the folder that Mac's kitchen `$YOKE_KITCHEN` keeps for the account `$0`, named
/// as Kitchen names it. With no such kitchen or folder it runs as it is: Claude would make the folder
/// and say it is signed out.
const IN_KITCHENS_FOLDER: &str = r#"case "/$YOKE_KITCHEN/$0/" in *//*|*/../*) ;; *)
  dir=$(CDPATH= cd -- "${KITCHEN_HOME:-$HOME/.kitchen}" && pwd -P)/kitchens/$YOKE_KITCHEN/accounts/$0
  [ -d "$dir" ] && export CLAUDE_CONFIG_DIR="$dir" ;;
esac
exec "$@""#;

/// Whether each kitchen there can have its own login for the account `launcher` starts.
pub(crate) fn per_kitchen(launcher: &[String]) -> bool {
    launcher.get(2).is_some_and(|s| s == IN_KITCHENS_FOLDER)
}

/// The accounts a Mac's Kitchen can launch, each with how full its agents report it is, and the
/// command line each starts Claude with there. `kitchen_json` is that Mac's `kitchen.json` (empty
/// when it has none) and `statuses` the `kitchen status` of each of its kitchens.
pub fn remote_accounts(
    host: &str,
    kitchen_json: &str,
    statuses: &[String],
    now: i64,
) -> (Vec<Listed>, BTreeMap<String, Vec<String>>) {
    let readings: Vec<_> = statuses
        .iter()
        .flat_map(|s| crate::bridge::parse_usage(s, &BTreeMap::new()))
        .collect();
    let config: serde_json::Value = serde_json::from_str(kitchen_json).unwrap_or_default();
    let own = accounts::default_id("claude");
    let mut launchers = BTreeMap::from([(own.clone(), vec!["claude".to_string()])]);
    let mut listed = vec![view(
        &own,
        &format!("{host}: own login"),
        "",
        &readings,
        now,
    )];
    for (name, entry) in config["accounts"].as_object().into_iter().flatten() {
        let Some(launcher) = entry["launcher"].as_array() else {
            continue;
        };
        let mut launcher: Vec<String> = launcher
            .iter()
            .filter_map(|a| a.as_str().map(str::to_string))
            .collect();
        if launcher.is_empty() || name == &own {
            continue;
        }
        // The entry only picks the login: Kitchen has it run Claude's whole command line.
        launcher.push("claude".into());
        // Kitchen hands the launcher this folder, so one the launcher sets itself wins.
        if let Some(dir) = entry["config_dir"].as_str() {
            launcher.splice(0..0, ["env".into(), format!("CLAUDE_CONFIG_DIR={dir}")]);
        } else if !launcher
            .iter()
            .any(|a| a.starts_with("CLAUDE_CONFIG_DIR=") || a == crate::account_launch::SERVICE)
        {
            let sh = ["/bin/sh", "-c", IN_KITCHENS_FOLDER, name];
            launcher.splice(0..0, sh.map(String::from));
        }
        listed.push(view(name, &format!("{host}: {name}"), name, &readings, now));
        launchers.insert(name.clone(), launcher);
    }
    (listed, launchers)
}

/// A Claude account that is the login folder `dir`, unnamed.
pub(crate) fn folder_account(dir: &str) -> Account {
    Account {
        id: String::new(),
        provider: "claude".into(),
        label: String::new(),
        dir: dir.to_string(),
        expected_email: None,
        keychain: false,
        keeps_folder: false,
        token_filed_at: None,
        keep_duplicate: false,
        trust_projects: None,
        trusted: Vec::new(),
    }
}

/// One account of the other Mac as the planner sees it. `dir` is empty only for its own login,
/// which is how [`accounts::kitchen_meter`] tells its agents' readings apart. Whether it is
/// signed in is asked just before a move ([`Mover::signed_in`]).
pub(super) fn view(
    id: &str,
    label: &str,
    dir: &str,
    readings: &[(Option<String>, serde_json::Value)],
    now: i64,
) -> Listed {
    let account = Account {
        id: id.to_string(),
        label: label.to_string(),
        ..folder_account(dir)
    };
    let meter = accounts::kitchen_meter(readings, None, &account, now);
    Listed {
        view: AccountView {
            account,
            logged_in: true,
            email: None,
            warning: None,
            meter,
            tap: false,
            pending: false,
            duplicate_of: None,
            same_login_as: None,
            mac_login: false,
            sign_in: None,
            token_ends: None,
        },
        spend: None,
    }
}

/// Moves the agents of `host`'s kitchens. Records stay on this Mac, in the same files as
/// [`Live`]'s.
pub struct Remote<'a> {
    pub b: &'a KitchenBridge,
    pub stop: &'a crate::stop::Stop,
    pub host: String,
    /// Whose agents move: the person signed in on this Mac.
    pub me: Option<Who>,
    /// As [`Live::threads`].
    pub threads: Option<&'a crate::chat::Threads>,
    launchers: RefCell<BTreeMap<String, Vec<String>>>,
    /// The projects whose kitchen there can't start an agent on another account, as last read.
    stuck: RefCell<BTreeSet<String>>,
    /// The projects whose swarm the last read couldn't check, and why. Their agents are left out.
    unread: RefCell<BTreeMap<String, String>>,
    /// The id of each project's kitchen there, as last read.
    kitchens: RefCell<BTreeMap<String, String>>,
}

impl<'a> Remote<'a> {
    pub fn new(
        b: &'a KitchenBridge,
        stop: &'a crate::stop::Stop,
        host: &str,
        me: Option<Who>,
    ) -> Self {
        Remote {
            b,
            stop,
            host: host.to_string(),
            me,
            threads: None,
            launchers: RefCell::default(),
            stuck: RefCell::default(),
            unread: RefCell::default(),
            kitchens: RefCell::default(),
        }
    }

    /// Say in the project's thread what a release couldn't give back ([`Live::threads`]).
    pub fn with_threads(self, threads: &'a crate::chat::Threads) -> Self {
        Remote {
            threads: Some(threads),
            ..self
        }
    }

    /// Why the last read couldn't check `project`'s swarm, if it couldn't.
    pub(super) fn unread(&self, project: &str) -> Option<String> {
        self.unread.borrow().get(project).cloned()
    }

    /// `p`'s agents and the raw status they came in.
    fn status_of(&self, p: &Project) -> Result<(KitchenRef, String, KitchenStatus)> {
        let k = self.b.kitchen_of(p)?;
        let raw = self.b.kitchen_call(&k.host, &k.name, &["status"])?;
        let st = crate::bridge::parse_status(&raw)?;
        Ok((k, raw, st))
    }

    fn live(&self) -> Live<'a> {
        Live {
            b: self.b,
            stop: self.stop,
            threads: self.threads,
        }
    }

    /// Whether `kitchen` on that Mac can start an agent on an account its `kitchen.json` names
    /// (`kitchen hire --account`); an error when it couldn't be asked.
    fn can_switch(&self, kitchen: &str) -> Result<bool> {
        let key = (
            self.b.store().dir().to_path_buf(),
            self.host.clone(),
            kitchen.to_string(),
        );
        let fresh = |said: &Said| {
            said.get(&key)
                .filter(|(_, at)| at.elapsed() < CAN_SWITCH_FOR)
                .map(|(can, _)| *can)
        };
        if let Some(can) = fresh(&CAN_SWITCH.lock().unwrap_or_else(|e| e.into_inner())) {
            return Ok(can);
        }
        // Only an answer counts: a call that failed is asked again on the next pass.
        let help = self
            .b
            .kitchen_call(&self.host, kitchen, &["hire", "--help"])?;
        let can = help.contains("--account");
        CAN_SWITCH
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, (can, Instant::now()));
        Ok(can)
    }

    /// `claude auth status` there, as `to` launches in `kitchen`; unchecked when it can't be asked.
    fn ask(&self, to: &AccountView, kitchen: &str) -> Option<SignIn> {
        let launcher = self.launchers.borrow().get(&to.account.id).cloned()?;
        let line: Vec<String> = launcher.iter().map(|a| quote(a)).collect();
        let (kitchen, line) = (quote(kitchen), line.join(" "));
        let script = format!("YOKE_KITCHEN={kitchen} {line} auth status");
        Some(match self.sh(script, SIGN_IN_TIMEOUT) {
            Ok(out) => accounts::auth_status_signed_in(&out.stdout),
            Err(_) => SignIn::Unchecked,
        })
    }

    fn sh(&self, script: String, timeout: Duration) -> Result<crate::exec::Output> {
        let argv = ["/bin/sh".to_string(), "-c".into(), script];
        self.b.run(&self.host, None, &argv, timeout)
    }
}

/// The other Macs whose kitchens run this Mac's projects.
pub fn remote_hosts(b: &KitchenBridge) -> Result<BTreeSet<String>> {
    Ok(b.store()
        .load_projects()?
        .unwrap_or_default()
        .into_iter()
        .filter(|p| !p.is_local())
        .map(|p| p.kitchen.host)
        .collect())
}

/// Each agent's account as that Mac's Kitchen names it: the names in its own `kitchen.json`, which
/// this Mac's saved accounts don't hold.
fn named_by_kitchen(st: &mut crate::bridge::KitchenStatus) {
    for a in &mut st.agents {
        a.account = a.kitchen_account.clone();
    }
}

/// Start `name` in `folder` on `project`'s swarm on another Mac, on `to`, an account that swarm
/// names in its own `kitchen.json` (none for that Mac's own login), with `profile`'s role, model,
/// effort and instructions. Says why when the name is already someone's in the project. A Stop
/// pressed while that Mac answers a question sends it no hire.
pub(super) fn hire_there(
    b: &KitchenBridge,
    project: &Project,
    name: &str,
    folder: &str,
    to: &str,
    profile: &Profile,
    stop: &crate::stop::Stop,
) -> Result<Option<String>> {
    let may_hire = || match stop.is_stopped() {
        true => Err(failed("Stop is on")),
        false => Ok(()),
    };
    let roster = b.status(project)?;
    if agents::name_taken(b.store(), project, &roster.agents, name)? {
        return Ok(Some(agents::name_taken_text(name)));
    }
    let k = b.kitchen_of(project)?;
    let mut args = vec!["hire", "--cwd", folder];
    if let Some(model) = &profile.model {
        args.extend(["--model", model]);
    }
    if let Some(effort) = &profile.effort {
        args.extend(["--effort", effort]);
    }
    if let Some(id) = accounts::saved_id(Some(to)) {
        args.extend(["--account", id]);
    }
    match &profile.role {
        Some(role) => {
            args.extend(["--role", role, "--", name]);
            may_hire()?;
            b.kitchen_call(&k.host, &k.name, &args)?;
        }
        None => {
            args.extend(["--", name]);
            let text = match &profile.instructions {
                Some(own) => own.clone(),
                None => crate::instructions::default_text(b.store())?,
            };
            crate::instructions::hire(b, &k, name, &args, &text, &may_hire)?;
        }
    }
    Ok(None)
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

impl Mover for Remote<'_> {
    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }

    fn watcher(&self) -> String {
        self.host.clone()
    }

    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        self.live().held()
    }

    fn just_moved(&self) -> Result<BTreeSet<(String, String)>> {
        self.live().just_moved()
    }

    fn switch_at(&self) -> Option<f64> {
        self.live().switch_at()
    }

    /// With no choice saved it goes by this Mac's logins, as the box in Settings does: that Mac's
    /// accounts are only names, so one login under two of them would count as two.
    fn move_paused(&self) -> Option<bool> {
        Some(super::moves_paused(self.b))
    }

    fn kept(&self) -> Result<BTreeSet<(String, String)>> {
        self.live().kept()
    }

    fn full_until(&self) -> Result<BTreeMap<String, i64>> {
        super::full_until(self.b.store(), &self.host)
    }

    fn set_full_until(&self, until: &BTreeMap<String, i64>) -> Result<()> {
        super::set_full_until(self.b.store(), &self.host, until)
    }

    /// The agents of this Mac's projects whose kitchens run on `host`, and the accounts there. A
    /// lead paused on a limit counts its account as paused, and stays.
    fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
        let store = self.b.store();
        let mut projects = store.load_projects()?.unwrap_or_default();
        projects.retain(|p| p.kitchen.host == self.host);
        self.unread.borrow_mut().clear();
        // Read first: a Mac that doesn't answer costs one timeout, not one per project.
        let config = self
            .sh(KITCHEN_JSON.into(), crate::bridge::CALL_TIMEOUT)
            .inspect_err(|e| {
                let each = projects.iter().map(|p| (p.id.clone(), e.to_string()));
                self.unread.borrow_mut().extend(each);
            })?;
        let mut cooks = Vec::new();
        let mut stuck = BTreeSet::new();
        let mut statuses = Vec::new();
        for p in &projects {
            let skip = |e: BridgeError| {
                self.unread.borrow_mut().insert(p.id.clone(), e.to_string());
            };
            let (k, raw, mut st) = match self.status_of(p) {
                Ok(read) => read,
                Err(e) => {
                    skip(e);
                    continue;
                }
            };
            crate::owners::stamp_mine(store, &p.id, &mut st)?;
            named_by_kitchen(&mut st);
            statuses.push(raw);
            (self.kitchens.borrow_mut()).insert(p.id.clone(), st.kitchen_id.clone());
            match self.can_switch(&k.name) {
                Ok(true) => {}
                Ok(false) => {
                    stuck.insert(p.id.clone());
                }
                // Not known this pass: its agents are left out, so none moves or is said to wait
                // for its runtime; their readings still count.
                Err(e) => {
                    skip(e);
                    continue;
                }
            }
            for a in st.agents {
                let lead = a.role == "sous";
                let paused = a.paused.as_deref().is_some_and(is_limit_pause);
                if lead && !paused {
                    continue;
                }
                cooks.push(Cook {
                    lead_stays: lead,
                    ..cook_of(&p.id, a)
                });
            }
        }
        let (accts, launchers) =
            remote_accounts(&self.host, &config.stdout, &statuses, super::now_secs());
        *self.launchers.borrow_mut() = launchers;
        *self.stuck.borrow_mut() = stuck;
        Ok((cooks, accts, self.me.clone()))
    }

    fn apply(&self, m: &Move, _how: &str) -> Result<Applied> {
        if self.stopped() {
            return Err(failed("Stop is on"));
        }
        let _move = MOVE.lock().unwrap_or_else(|e| e.into_inner());
        // Another move can hold the lock for minutes.
        if self.stopped() {
            return Err(failed("Stop is on"));
        }
        TRIED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(m.project.clone(), m.cook.clone()));
        let (b, store) = (self.b, self.b.store());
        let p = store.get_project(&m.project)?;
        if p.kitchen.host != self.host {
            return Err(failed("the project moved to another Mac"));
        }
        let k = b.kitchen_of(&p)?;
        let mut status =
            crate::bridge::parse_status(&b.kitchen_call(&k.host, &k.name, &["status"])?)?;
        crate::owners::stamp_mine(store, &p.id, &mut status)?;
        named_by_kitchen(&mut status);
        let source = status
            .agents
            .iter()
            .find(|a| a.name == m.cook)
            .ok_or_else(|| failed("the agent changed"))?;
        let me = self
            .me
            .as_ref()
            .ok_or_else(|| failed("the current owner couldn't be read"))?;
        let theirs = source.owner.as_ref().is_some_and(|o| {
            same_person(
                &Who {
                    name: o.name.clone(),
                    user_id: o.user_id.clone(),
                },
                me,
            )
        });
        if source.backend.as_deref().unwrap_or("claude") != "claude" || !theirs {
            return Err(failed("the agent's owner or runtime changed"));
        }
        if source.role == "sous" || source.name == "sous" {
            return Err(failed("the lead keeps its account"));
        }
        if source.account.as_deref() != accounts::saved_id(Some(&m.from)) {
            return Err(failed("the agent's account changed"));
        }
        if m.at_percent.is_some()
            && !matches!(source.state.as_str(), "idle" | "busy")
            && !source.paused.as_deref().is_some_and(is_limit_pause)
        {
            return Err(failed("the agent's state changed"));
        }
        let help = b
            .kitchen_call(&k.host, &k.name, &["hire", "--help"])
            .map_err(|e| super::unchecked(&self.host, &e.to_string()))?;
        if !help.contains("--account") {
            return Err(failed(&format!(
                "Kitchen on {} can't start an agent on another account; update Kitchen there",
                self.host
            )));
        }
        // A fresh agent, never this one's conversation resumed under the other account.
        replace(b, self.stop, &p, &k, m, &status, me.clone())
    }

    fn log(&self, m: &Move, how: &str) -> Result<()> {
        self.live().log(m, how)
    }

    fn log_failure(&self, m: &Move, error: &BridgeError) -> Result<()> {
        self.live().log_failure(m, error)
    }

    fn signed_in(&self, to: &AccountView) -> Option<SignIn> {
        self.ask(to, "")
    }

    fn signed_in_for(&self, c: &Cook, account: &AccountView) -> Option<SignIn> {
        let kitchens = self.kitchens.borrow();
        self.ask(account, kitchens.get(&c.project).map_or("", |k| k))
    }

    fn log_refused(&self, m: &Move, why: SignIn) -> Result<()> {
        self.live().log_refused(m, why)
    }

    fn log_stay(&self, stay: &Stay) -> Result<()> {
        self.live().log_stay(stay)
    }

    fn cant_switch(&self, c: &Cook) -> Option<StayWhy> {
        let stuck = self.stuck.borrow().contains(&c.project);
        stuck
            .then(|| StayWhy::CantSwitch(self.host.clone()))
            .or_else(|| super::role_and_text(self.b.store(), c))
    }

    fn release(&self, c: &Cook) -> Result<()> {
        self.live().release(c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::fs;

    const NOW: i64 = 1_000_000;

    fn me() -> Who {
        Who {
            name: "Pat".into(),
            user_id: Some("user_pat".into()),
        }
    }

    fn status(resets: i64) -> String {
        serde_json::json!({"kitchen_id": "i1", "agents": [
            {"name": "sous", "role": "sous", "state": "idle", "active": null},
            {"name": "eng1", "role": "eng", "state": "paused", "active": "t1", "account": "work",
             "paused": "rate_limit: weekly limit reached",
             "rate_limits": {"seven_day": {"used_percentage": 100, "resets_at": resets}}},
            {"name": "eng2", "role": "eng", "state": "idle", "active": null, "account": "spare",
             "rate_limits": {"seven_day": {"used_percentage": 20, "resets_at": resets}}},
        ], "tickets": [
            {"id": "t1", "cook": "eng1", "status": "queued", "from": "sous", "text": "Fix the login page"},
        ], "reports": []})
        .to_string()
    }

    #[test]
    fn a_remote_macs_accounts_are_its_kitchens_with_its_agents_readings() {
        let config = r#"{"accounts": {
            "work": {"launcher": ["env", "CLAUDE_CONFIG_DIR=/w"]},
            "spare": {"launcher": ["/opt/claude-spare"]},
            "token": {"launcher": ["/y/yoke-claude-account", "is.yoke.app.claude-account", "01"]},
            "broken": {"config_dir": "/x"}}}"#;
        let (accts, launchers) = remote_accounts("imac", config, &[status(NOW + 3600)], NOW);
        let used = |id: &str| {
            let a = accts.iter().find(|a| a.view.account.id == id).unwrap();
            a.view.meter.as_ref().map(|m| m.windows[0].used_percent)
        };
        let ids: Vec<_> = accts.iter().map(|a| a.view.account.id.as_str()).collect();
        assert_eq!(ids, ["claude-default", "spare", "token", "work"]);
        assert_eq!(used("work"), Some(100.0));
        assert_eq!(used("spare"), Some(20.0));
        assert_eq!(used("claude-default"), None);
        assert_eq!(accts[1].view.account.label, "imac: spare");
        assert_eq!(launchers["spare"][4..], ["/opt/claude-spare", "claude"]);
        assert_eq!(launchers["work"], ["env", "CLAUDE_CONFIG_DIR=/w", "claude"]);
        assert_eq!(launchers["token"][0], "/y/yoke-claude-account");
        assert_eq!(launchers["claude-default"], ["claude"]);
        // A Mac whose Kitchen names no account has only its own login.
        let (alone, _) = remote_accounts("imac", "", &[status(NOW + 3600)], NOW);
        assert_eq!(alone.len(), 1);
    }

    /// The fake remote `box`: its Kitchen names `work` and `spare` in its `kitchen.json`, and
    /// `spare`'s launcher answers `auth status` signed in.
    fn remote_rig(signed_in: bool) -> (Rig, crate::store::Project) {
        remote_rig_with(signed_in, &status(super::super::now_secs() + 3600))
    }

    /// The project's tasks: one `eng1` has open, one it finished and one that is `eng2`'s.
    const TASKS: &str = r#"[
        {"id":"r-1","title":"Login","status":"in_progress","issue_type":"task","assignee":"eng1"},
        {"id":"r-2","title":"Done","status":"closed","issue_type":"task","assignee":"eng1"},
        {"id":"r-3","title":"Other","status":"open","issue_type":"task","assignee":"eng2"}]"#;

    /// [`remote_rig`], its Kitchen answering `status`.
    fn remote_rig_with(signed_in: bool, status: &str) -> (Rig, crate::store::Project) {
        remote_rig_on("box", signed_in, status)
    }

    /// [`remote_rig_with`], the fake remote called `host`.
    fn remote_rig_on(host: &str, signed_in: bool, status: &str) -> (Rig, crate::store::Project) {
        use std::os::unix::fs::PermissionsExt;
        let rig = Rig::with_status(status);
        let d = rig.dir.path();
        let claude = d.join("claude-spare");
        fs::write(
            &claude,
            format!("#!/bin/sh\necho '{{\"loggedIn\": {signed_in}}}'\n"),
        )
        .unwrap();
        fs::set_permissions(&claude, fs::Permissions::from_mode(0o755)).unwrap();
        fs::create_dir_all(d.join(".kitchen")).unwrap();
        let config = serde_json::json!({"accounts": {
            "work": {"launcher": ["/nowhere/claude-work"]},
            "spare": {"launcher": [claude.to_str().unwrap()]}}});
        fs::write(d.join(".kitchen/kitchen.json"), config.to_string()).unwrap();
        // Its Kitchen could switch an agent's account in place too: Yoke never asks it to.
        fs::write(d.join("kitchen-move"), "").unwrap();
        fs::write(d.join("kitchen-accounts"), "").unwrap();
        let folder = d.join("work");
        fs::create_dir_all(folder.join(".beads")).unwrap();
        fs::write(d.join("list.json"), TASKS).unwrap();
        rig.add_host(host);
        let p = rig.project(host, "chef", folder.to_str().unwrap());
        let mut st = crate::bridge::parse_status(status).unwrap();
        crate::owners::stamp(rig.bridge.store(), &p.id, &mut st, || Some(me())).unwrap();
        (rig, p)
    }

    /// Registers folder logins on the fake remote as Yoke does, and gives it a `claude` that says it is signed
    /// in, except in a folder called `out`.
    fn register(rig: &Rig, accounts: &[(&str, &str)]) {
        use std::os::unix::fs::PermissionsExt;
        let claude = rig.dir.path().join("claude");
        fs::write(
            &claude,
            "#!/bin/sh\n[ \"$*\" = 'auth status' ] || exit 64\n\
             case $CLAUDE_CONFIG_DIR in */out) in=false ;; *) in=true ;; esac\n\
             echo \"{\\\"loggedIn\\\": $in}\"\n",
        )
        .unwrap();
        fs::set_permissions(&claude, fs::Permissions::from_mode(0o755)).unwrap();
        let entries: serde_json::Map<_, _> = accounts
            .iter()
            .map(|(name, dir)| {
                let account = view("", "", dir, &[], NOW).view.account;
                let launcher = crate::account_launch::launcher_of(rig.bridge.store(), &account);
                (name.to_string(), serde_json::json!({"launcher": launcher}))
            })
            .collect();
        let config = serde_json::json!({"accounts": entries});
        fs::write(
            rig.dir.path().join(".kitchen/kitchen.json"),
            config.to_string(),
        )
        .unwrap();
    }

    #[test]
    fn a_login_yoke_registers_there_is_asked_through_its_launcher_whether_it_is_signed_in() {
        let (rig, _) = remote_rig(true);
        register(&rig, &[("in", "/logins/in"), ("out", "/logins/out")]);
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let (_, accts, _) = remote.read().unwrap();
        let asked: Vec<_> = accts
            .iter()
            .map(|a| (a.view.account.id.as_str(), remote.signed_in(&a.view)))
            .collect();
        assert_eq!(
            asked,
            [
                ("claude-default", Some(SignIn::In)),
                ("in", Some(SignIn::In)),
                ("out", Some(SignIn::Out)),
            ]
        );
    }

    /// Kitchen gives an account's launcher its `config_dir`, and a folder the launcher sets wins.
    #[test]
    fn an_account_with_a_config_dir_there_is_asked_about_the_login_in_that_folder() {
        let (rig, _) = remote_rig(true);
        register(&rig, &[]);
        let config = serde_json::json!({"accounts": {
            "in": {"launcher": ["/usr/bin/env"], "config_dir": "/logins/in"},
            "launcher-wins": {"launcher": ["env", "CLAUDE_CONFIG_DIR=/logins/in"], "config_dir": "/logins/out"},
            "out": {"launcher": ["/usr/bin/env"], "config_dir": "/pat's logins/out"}}});
        fs::write(
            rig.dir.path().join(".kitchen/kitchen.json"),
            config.to_string(),
        )
        .unwrap();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let (_, accts, _) = remote.read().unwrap();
        let asked: Vec<_> = accts
            .iter()
            .map(|a| (a.view.account.id.as_str(), remote.signed_in(&a.view)))
            .collect();
        assert_eq!(
            asked,
            [
                ("claude-default", Some(SignIn::In)),
                ("in", Some(SignIn::In)),
                ("launcher-wins", Some(SignIn::In)),
                ("out", Some(SignIn::Out)),
            ]
        );
    }

    /// It keeps its account and its conversation, so once the limit resets it can just go on.
    #[test]
    fn an_agent_there_on_a_login_yoke_registered_is_resumed_once_its_limit_resets() {
        // Hosts of its own: a pass over `box` in a test running beside this one ends the waits there.
        let released = |host: &str, dir: &str| {
            let now = super::super::now_secs();
            let (rig, p) = remote_rig_on(host, true, &status(now + 60));
            register(&rig, &[("work", dir)]);
            rig.bridge.set_move_paused(true).unwrap();
            let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
            let remote = Remote::new(&rig.bridge, &stop, host, Some(me()));
            let before = super::super::move_next(&remote, now, "auto").unwrap();
            assert_eq!(before, super::super::Outcome::Nothing);
            let after = super::super::move_next(&remote, now + 61, "auto").unwrap();
            let asked = rig.calls().iter().any(|c| c[0] == "release");
            let is_released = after
                == super::super::Outcome::Released {
                    project: p.id.clone(),
                    cook: "eng1".into(),
                };
            assert_eq!(is_released, asked, "{after:?} {:?}", rig.calls());
            let calls = rig.calls();
            assert!(calls.iter().all(|c| c[0] != "move"), "{calls:?}");
            assert!(hires(&rig).is_empty(), "{calls:?}");
            is_released
        };
        assert!(released("resumed", "/logins/in"));
        assert!(!released("signed-out", "/logins/out"), "signed out there");
    }

    /// eng1 is in kitchen `i1`. Claude is signed in only in `login`, whose `own` is that Mac's own.
    #[test]
    fn an_agent_there_is_resumed_by_the_login_in_its_own_kitchens_folder() {
        let (ours, theirs) = ("i1/accounts/work", "i2/accounts/work");
        let (odd, there) = ("pat's $(login)", "i1/accounts/pat's $(login)");
        let up = "../../i1/accounts/work";
        // A relative Kitchen folder (from /), through a link, where `cd` prints the path it finds.
        let link = "export KITCHEN_HOME=\"${PWD#/}/a link\" CDPATH=/";
        for (host, name, folder, login, env, resumes) in [
            ("kept", "work", ours, ours, ":", true),
            ("kept-out", "work", ours, "own", ":", false),
            ("kept-odd", odd, there, there, ":", true),
            ("kept-link", "work", ours, ours, link, true),
            // With no folder there, or a name that leads out, that Mac's own login answers.
            ("kept-none", "work", theirs, "own", ":", true),
            ("kept-up", up, ours, "own", ":", true),
        ] {
            let now = super::super::now_secs();
            let status = status(now + 60).replace("work", name);
            let (rig, _) = remote_rig_on(host, true, &status);
            register(&rig, &[]);
            let d = rig.dir.path().canonicalize().unwrap();
            let kitchens = d.join(".kitchen/kitchens");
            fs::create_dir_all(kitchens.join(folder)).unwrap();
            std::os::unix::fs::symlink(d.join(".kitchen"), d.join("a link")).unwrap();
            let config = serde_json::json!({"accounts": {name: {"launcher": ["/usr/bin/env"]}}});
            fs::write(d.join(".kitchen/kitchen.json"), config.to_string()).unwrap();
            let (k, login) = (kitchens.display(), quote(login));
            let claude = format!("#!/bin/sh\n[ \"${{CLAUDE_CONFIG_DIR:-{k}/own}}\" = {k}/{login} ] && in=true\necho '{{\"loggedIn\": '${{in:-false}}'}}'\n");
            fs::write(d.join("claude"), claude).unwrap();
            let ssh = fs::read_to_string(d.join("ssh")).unwrap();
            let env = format!("\ncd '{}'; {env}\nHOME=", d.display());
            fs::write(d.join("ssh"), ssh.replace("\nHOME=", &env)).unwrap();
            rig.bridge.set_move_paused(true).unwrap();
            let stop = crate::stop::Stop::load(&d.join("stop"));
            let remote = Remote::new(&rig.bridge, &stop, host, Some(me()));
            for at in [now, now + 61] {
                super::super::move_next(&remote, at, "auto").unwrap();
            }
            let released = rig.calls().iter().any(|c| c[0] == "release");
            assert_eq!(released, resumes, "{host}");
        }
    }

    /// The log's lines, parsed.
    fn log_lines(rig: &Rig) -> Vec<serde_json::Value> {
        let path = rig.bridge.store().dir().join("limit-moves.jsonl");
        let log = fs::read_to_string(path).unwrap_or_default();
        log.lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    /// The kitchen answers as one whose `hire` and `clock-out` work: after a hire the roster has
    /// `eng1-moved` ready on `spare`, and after `eng1` is clocked out its ticket is reported
    /// interrupted. A `hire-help-fails` file makes `kitchen hire --help` fail, and an
    /// `instructions-fail` one makes reading an agent's instructions fail.
    fn ready_after_hire(rig: &Rig) {
        ready_after_hire_of(rig, "eng");
    }

    /// [`ready_after_hire`], `eng1` having the kitchen role `role`.
    fn ready_after_hire_of(rig: &Rig, role: &str) {
        let mut st: serde_json::Value =
            serde_json::from_str(&status(super::super::now_secs() + 3600)).unwrap();
        st["agents"].as_array_mut().unwrap().push(serde_json::json!(
            {"name": "eng1-moved", "role": "eng", "state": "idle", "active": null, "account": "spare"}
        ));
        // `status --full` nests each agent, with how it was hired.
        let full = |st: &serde_json::Value| {
            let mut full = st.clone();
            for a in full["agents"].as_array_mut().unwrap() {
                let mut agent = a.clone();
                if a["name"] == "eng1" {
                    agent["role"] = role.into();
                    agent["cwd"] = "/work/tree".into();
                    agent["model"] = "opus".into();
                    agent["effort"] = "high".into();
                }
                *a = serde_json::json!({ "agent": agent });
            }
            crate::quote::sh_quote(&full.to_string())
        };
        let hired = crate::quote::sh_quote(&st.to_string());
        let hired_full = full(&st);
        st["agents"]
            .as_array_mut()
            .unwrap()
            .retain(|a| a["name"] != "eng1");
        st["tickets"][0]["status"] = "interrupted".into();
        st["reports"] = serde_json::json!([
            {"cook": "eng1", "ticket": "t1", "outcome": "interrupted", "text": "cook clocked out"}
        ]);
        let retired = crate::quote::sh_quote(&st.to_string());
        let retired_full = full(&st);
        let d = rig.dir.path().to_str().unwrap();
        rig.kitchen_cases(&format!(
            r#"  hire) case "$*" in
      *--help*) [ -e {d}/hire-help-fails ] && exit 1; exit 99 ;;
      *) : > {d}/hired ;;
    esac ;;
  instructions) [ -e {d}/instructions-fail ] && exit 1; exit 99 ;;
  clock-out) : > {d}/retired ;;
  status) case "$*" in *--full*) full=1 ;; *) full= ;; esac
    if [ -n "$full" ]; then
      if [ -e {d}/retired ]; then printf '%s\n' {retired_full}; else printf '%s\n' {hired_full}; fi
    elif [ -e {d}/retired ]; then printf '%s\n' {retired}
    elif [ -e {d}/hired ]; then printf '%s\n' {hired}
    else exit 99; fi ;;"#
        ));
    }

    /// The hires asked for, without the questions about what `hire` takes.
    fn hires(rig: &Rig) -> Vec<Vec<String>> {
        rig.calls()
            .into_iter()
            .filter(|c| c[0] == "hire" && !c.contains(&"--help".to_string()))
            .collect()
    }

    fn after<'a>(call: &'a [String], flag: &str) -> &'a str {
        &call[call.iter().position(|a| a == flag).unwrap() + 1]
    }

    fn stop(rig: &Rig) -> crate::stop::Stop {
        crate::stop::Stop::load(&rig.dir.path().join("stop"))
    }

    fn next(rig: &Rig, how: &str) -> super::super::Outcome {
        let stop = stop(rig);
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        super::super::move_next(&remote, super::super::now_secs(), how).unwrap()
    }

    fn moved(out: super::super::Outcome) -> Move {
        match out {
            super::super::Outcome::Moved { moved } => moved,
            other => panic!("not moved: {other:?}"),
        }
    }

    #[test]
    fn a_remote_agent_paused_on_its_limit_is_replaced_on_an_account_with_room_there() {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        let m = moved(next(&rig, "button"));
        assert_eq!(
            (m.project.as_str(), m.cook.as_str(), m.from.as_str()),
            (p.id.as_str(), "eng1", "work")
        );
        assert_eq!(
            (m.to.as_str(), m.to_label.as_str(), m.renamed.as_deref()),
            ("spare", "box: spare", Some("eng1-moved"))
        );
        let calls = rig.calls();
        // Never its conversation resumed under the other account: a new agent starts there.
        assert!(calls.iter().all(|c| c[0] != "move"), "{calls:?}");
        let hires = hires(&rig);
        assert_eq!(hires.len(), 1, "{hires:?}");
        assert_eq!(after(&hires[0], "--account"), "spare");
        assert_eq!(after(&hires[0], "--cwd"), "/work/tree");
        assert_eq!(after(&hires[0], "--role"), "eng");
        assert_eq!(after(&hires[0], "--model"), "opus");
        assert_eq!(after(&hires[0], "--effort"), "high");
        assert_eq!(hires[0].last().unwrap(), "eng1-moved");
        // Only then is the old one retired, its open task given over, and its ticket sent on.
        let at = |what: &str, found: &dyn Fn(&Vec<String>) -> bool| {
            calls
                .iter()
                .position(found)
                .unwrap_or_else(|| panic!("no {what}: {calls:?}"))
        };
        let hired = at("hire", &|c| *c == hires[0]);
        let retired = at("clock-out", &|c| {
            c[0] == "clock-out" && c.last().unwrap() == "eng1"
        });
        let given = at("task handover", &|c| c[0] == "update");
        let ticket = at("ticket", &|c| c[0] == "ticket");
        assert!(
            hired < retired && retired < given && given < ticket,
            "{calls:?}"
        );
        assert_eq!(
            calls[given][..3],
            ["update", "r-1", "--assignee=eng1-moved"]
        );
        let [.., to, brief] = &calls[ticket][..] else {
            panic!("{calls:?}");
        };
        assert_eq!(to, "eng1-moved");
        assert!(brief.contains("You take over from eng1"), "{brief}");
        assert!(brief.contains("(bd id r-1)"), "{brief}");
        assert!(brief.contains("Fix the login page"), "{brief}");
        let line = log_lines(&rig).pop().unwrap();
        assert_eq!(
            (&line["how"], &line["cook"], &line["to"], &line["renamed"]),
            (
                &"button".into(),
                &"eng1".into(),
                &"spare".into(),
                &"eng1-moved".into()
            )
        );
        // The new agent is recorded as the person's own, so a later limit can move it too.
        let mut st = rig.bridge.status(&p).unwrap();
        crate::owners::stamp_mine(rig.bridge.store(), &p.id, &mut st).unwrap();
        let new = st.agents.iter().find(|a| a.name == "eng1-moved").unwrap();
        assert_eq!(
            new.owner.as_ref().unwrap().user_id.as_deref(),
            Some("user_pat")
        );
    }

    #[test]
    fn a_remote_agent_reserved_for_one_person_stays_theirs_on_its_new_account() {
        let (rig, _) = remote_rig(true);
        ready_after_hire(&rig);
        let kept = rig.dir.path().join(".yoke/reserved");
        fs::create_dir_all(&kept).unwrap();
        fs::write(kept.join("i1.eng1"), "m1").unwrap();
        moved(next(&rig, "button"));
        assert_eq!(
            fs::read_to_string(kept.join("i1.eng1-moved")).unwrap(),
            "m1"
        );
        assert!(!kept.join("i1.eng1").exists());
    }

    #[test]
    fn a_running_remote_agent_just_moved_stays_while_its_usage_settles() {
        let (rig, p) = remote_rig(true);
        let m = Move {
            project: p.id.clone(),
            cook: "eng0".into(),
            from: "claude-default".into(),
            from_label: "box: own login".into(),
            to: "work".into(),
            to_label: "box: work".into(),
            active: None,
            renamed: Some("eng1".into()),
            at_percent: None,
        };
        let stop = stop(&rig);
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        assert!(remote.just_moved().unwrap().is_empty());
        remote.log(&m, "auto").unwrap();
        assert_eq!(
            remote.just_moved().unwrap(),
            [(p.id.clone(), "eng1".to_string())].into()
        );
    }

    #[test]
    fn move_back_of_an_agent_on_another_mac_replaces_it_there_on_the_account_it_left() {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        moved(next(&rig, "button"));
        // The signed-in person, as the app knows them.
        crate::owners::tests::sign_in_again(rig.bridge.store(), &p.id, "eng1-moved", "other");
        // Its roster once the agent has moved back: `eng1` is free again.
        let d = rig.dir.path();
        fs::remove_file(d.join("kitchen-hook")).unwrap();
        let on = |names: [(&str, &str); 1]| {
            let agents: Vec<_> = (names.iter())
                .map(|(n, a)| {
                    serde_json::json!({"name": n, "role": "eng", "state": "idle",
                        "active": null, "account": a})
                })
                .collect();
            serde_json::json!({"kitchen_id": "i1", "agents": agents, "tickets": [], "reports": []})
        };
        let before = on([("eng1-moved", "spare")]);
        let mut both = before.clone();
        both["agents"]
            .as_array_mut()
            .unwrap()
            .push(on([("eng1", "work")])["agents"][0].clone());
        let quote = |v: &serde_json::Value| crate::quote::sh_quote(&v.to_string());
        let (before, both, dir) = (quote(&before), quote(&both), d.to_str().unwrap());
        rig.kitchen_cases(&format!(
            r#"  hire) case "$*" in *--help*) exit 99 ;; *) : > {dir}/back ;; esac ;;
  status) if [ -e {dir}/back ]; then printf '%s\n' {both}; else printf '%s\n' {before}; fi ;;"#
        ));
        let out = super::super::undo_last(&rig.bridge, &stop(&rig), None, &p.id, "eng1").unwrap();
        let back = moved(out);
        assert_eq!(
            (back.cook.as_str(), back.from.as_str(), back.to.as_str()),
            ("eng1-moved", "spare", "work")
        );
        let hires = hires(&rig);
        assert_eq!(hires.len(), 2, "{hires:?}");
        assert_eq!(after(&hires[1], "--account"), "work");
        assert!(rig.calls().iter().all(|c| c[0] != "move"));
        assert_eq!(log_lines(&rig).pop().unwrap()["how"], "undo");
    }

    /// `spare` names no folder, so Kitchen keeps one for it in eng1's kitchen, `i1`. Claude is signed
    /// in only in `login`, whose `own` is that Mac's own.
    #[test]
    fn a_remote_agent_moves_only_to_an_account_signed_in_in_its_own_kitchens_folder() {
        let on_spare = ["i1/accounts/spare", "own"].map(|login| {
            let (rig, _) = remote_rig(true);
            ready_after_hire(&rig);
            register(&rig, &[]);
            let d = rig.dir.path().canonicalize().unwrap();
            let kitchens = d.join(".kitchen/kitchens");
            fs::create_dir_all(kitchens.join("i1/accounts/spare")).unwrap();
            let config = r#"{"accounts": {"work": {"launcher": ["/nowhere/claude-work"]},
                "spare": {"launcher": ["/usr/bin/env"]}}}"#;
            fs::write(d.join(".kitchen/kitchen.json"), config).unwrap();
            let k = kitchens.display();
            let claude = format!("#!/bin/sh\n[ \"${{CLAUDE_CONFIG_DIR:-{k}/own}}\" = \"{k}/{login}\" ] && in=true\necho '{{\"loggedIn\": '${{in:-false}}'}}'\n");
            fs::write(d.join("claude"), claude).unwrap();
            let stop = stop(&rig);
            let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
            // That Mac's own login is full, so `spare` is the only one it can move to.
            let now = super::super::now_secs();
            let full = BTreeMap::from([("claude-default".to_string(), now + 7200)]);
            remote.set_full_until(&full).unwrap();
            let out = super::super::move_next(&remote, now, "button").unwrap();
            let hired = hires(&rig).iter().any(|h| h.contains(&"spare".into()));
            (login, hired, out == super::super::Outcome::Nothing)
        });
        assert_eq!(
            on_spare,
            [("i1/accounts/spare", true, false), ("own", false, true)]
        );
    }

    #[test]
    fn a_remote_agent_whose_own_instructions_cant_be_read_isnt_replaced_without_them() {
        let now = super::super::now_secs();
        for role in ["_default", "eng"] {
            let (rig, _) = remote_rig(true);
            ready_after_hire_of(&rig, role);
            fs::write(rig.dir.path().join("instructions-fail"), "").unwrap();
            let stop = stop(&rig);
            let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
            let e = super::super::move_next(&remote, now, "button").unwrap_err();
            assert!(
                e.to_string().contains("its own instructions"),
                "{role}: {e}"
            );
            assert!(hires(&rig).is_empty(), "{role}");
            assert!(rig.calls().iter().all(|c| c[0] != "clock-out"), "{role}");
        }
    }

    #[test]
    fn a_remote_agent_with_a_role_and_its_own_instructions_keeps_its_own() {
        let (rig, _) = remote_rig(true);
        ready_after_hire_of(&rig, "eng");
        let own = r#"{"name":"eng1","role":"eng","instructions":"Only docs.\n"}"#;
        fs::write(rig.dir.path().join("instructions.json"), own).unwrap();
        moved(next(&rig, "button"));
        let hire = &hires(&rig)[0];
        assert!(hire.iter().any(|a| a == "--instructions"), "{hire:?}");
        assert!(hire.iter().all(|a| a != "--role"), "{hire:?}");
        let sent = fs::read_to_string(rig.dir.path().join("instructions.seen")).unwrap();
        assert_eq!(sent, "Only docs.\n");
    }

    #[test]
    fn a_reviewer_or_researcher_with_its_own_instructions_stays_and_the_next_agent_moves() {
        let own = r#"{"name":"eng1","instructions":"Only docs.\n"}"#;
        for role in ["reviewer", "researcher"] {
            // `eng1` has the role; `eng3`, paused behind it on the same account, is an `eng`.
            let resets = super::super::now_secs() + 3600;
            let mut st: serde_json::Value = serde_json::from_str(&status(resets)).unwrap();
            let agents = st["agents"].as_array_mut().unwrap();
            let mut eng3 = agents[1].clone();
            eng3["name"] = "eng3".into();
            eng3["active"] = serde_json::Value::Null;
            agents.push(eng3);
            agents[1]["role"] = role.into();
            let (rig, _) = remote_rig_with(true, &st.to_string());
            let d = rig.dir.path();
            fs::write(d.join("instructions.json"), own).unwrap();
            let answers = |st: &serde_json::Value| {
                let mut full = st.clone();
                for a in full["agents"].as_array_mut().unwrap() {
                    *a = serde_json::json!({ "agent": a.clone() });
                }
                let quote = |v: &serde_json::Value| crate::quote::sh_quote(&v.to_string());
                format!(
                    "case \"$*\" in *--full*) printf '%s\\n' {};; *) printf '%s\\n' {};; esac",
                    quote(&full),
                    quote(st)
                )
            };
            let before = answers(&st);
            let agents = st["agents"].as_array_mut().unwrap();
            agents.push(
                serde_json::json!({"name": "eng3-moved", "role": "eng", "state": "idle",
                "active": null, "account": "spare"}),
            );
            let both = answers(&st);
            let dir = d.to_str().unwrap();
            rig.kitchen_cases(&format!(
                r#"  hire) case "$*" in *--help*) exit 99 ;; *) : > {dir}/hired ;; esac ;;
  status) if [ -e {dir}/hired ]; then {both}; else {before}; fi ;;"#
            ));
            assert_eq!(moved(next(&rig, "button")).cook, "eng3", "{role}");
            let hires = hires(&rig);
            assert_eq!(hires.len(), 1, "{hires:?}");
            assert_eq!(hires[0].last().unwrap(), "eng3-moved");
            let lines = log_lines(&rig);
            let stays: Vec<_> = lines.iter().filter(|l| l["cook"] == "eng1").collect();
            assert_eq!(stays.len(), 1, "{lines:?}");
            assert_eq!(
                (&stays[0]["how"], &stays[0]["why"]),
                (&"refused".into(), &"role_and_text".into())
            );
            assert_eq!(
                stays[0]["outcome"],
                format!("eng1 stayed paused on box: work: it is a {role} with its own instructions, and a new agent can't be given both. It waits for its limit to reset.")
            );
        }
    }

    #[test]
    fn move_back_of_a_reviewer_with_its_own_instructions_says_why_it_stays_and_logs_no_stay() {
        let (rig, p) = remote_rig(true);
        ready_after_hire_of(&rig, "reviewer");
        let own = r#"{"name":"eng1","instructions":"Only docs.\n"}"#;
        fs::write(rig.dir.path().join("instructions.json"), own).unwrap();
        let m = Move {
            project: p.id.clone(),
            cook: "eng0".into(),
            from: "spare".into(),
            from_label: "box: spare".into(),
            to: "work".into(),
            to_label: "box: work".into(),
            active: None,
            renamed: Some("eng1".into()),
            at_percent: None,
        };
        let stop = stop(&rig);
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let e = super::super::move_back(&remote, &m).unwrap_err();
        assert_eq!(
            e.to_string(),
            "command failed: Yoke couldn't move the agent: it is a reviewer with its own instructions, and a new agent can't be given both."
        );
        assert!(hires(&rig).is_empty());
        assert!(log_lines(&rig).is_empty(), "{:?}", log_lines(&rig));
    }

    #[test]
    fn a_reviewer_on_its_roles_instructions_moves_and_keeps_the_role() {
        let (rig, _) = remote_rig(true);
        ready_after_hire_of(&rig, "reviewer");
        moved(next(&rig, "button"));
        assert_eq!(after(&hires(&rig)[0], "--role"), "reviewer");
    }

    /// Presses Stop while that Mac is still answering the call `arm` handles, and returns the
    /// hires it was sent and what [`hire_there`] said.
    fn stopped_during(arm: &str, role: Option<&str>) -> (Vec<Vec<String>>, String) {
        let (rig, p) = remote_rig(true);
        let d = rig.dir.path();
        let wait = format!(
            ": > {0}/asked; while [ ! -e {0}/go ]; do sleep 0.02; done",
            d.to_str().unwrap()
        );
        rig.kitchen_cases(&arm.replace("WAIT", &wait));
        let stop = std::sync::Arc::new(stop(&rig));
        let profile = Profile {
            role: role.map(str::to_string),
            ..Profile::default()
        };
        let said = std::thread::scope(|s| {
            let hiring = s.spawn(|| {
                hire_there(
                    &rig.bridge,
                    &p,
                    "eng1-moved",
                    &p.folder,
                    "spare",
                    &profile,
                    &stop,
                )
            });
            let until = Instant::now() + Duration::from_secs(10);
            while !d.join("asked").exists() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
            stop.stop("test");
            fs::write(d.join("go"), "").unwrap();
            hiring.join().unwrap()
        });
        (hires(&rig), said.unwrap_err().to_string())
    }

    #[test]
    fn a_stop_pressed_while_that_mac_answers_sends_it_no_hire() {
        for role in [Some("eng"), None] {
            let (hires, said) = stopped_during("  status) WAIT; exit 99 ;;", role);
            assert!(hires.is_empty(), "{hires:?}");
            assert!(said.contains("Stop is on"), "{said}");
        }
        // An older Kitchen refuses the first command and would be sent a second.
        let refuses =
            "  hire) WAIT; echo \"unexpected argument '--instructions' found\" >&2; exit 2 ;;";
        let (hires, said) = stopped_during(refuses, None);
        assert_eq!(hires.len(), 1, "{hires:?}");
        assert!(said.contains("Stop is on"), "{said}");
    }

    #[test]
    fn a_replacement_there_never_takes_a_name_someone_in_the_project_has() {
        let (rig, p) = remote_rig(true);
        crate::agents::set_alias(rig.bridge.store(), &p.id, "eng2", "eng1-moved").unwrap();
        let said = hire_there(
            &rig.bridge,
            &p,
            "eng1-moved",
            &p.folder,
            "spare",
            &Profile::default(),
            &stop(&rig),
        );
        assert!(said.unwrap().unwrap().contains("already used"));
        assert!(hires(&rig).is_empty());
    }

    #[test]
    fn a_kitchen_that_doesnt_answer_isnt_said_to_have_lost_the_agent_or_to_need_an_update() {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        let last = moved(next(&rig, "button"));
        crate::owners::tests::sign_in_again(rig.bridge.store(), &p.id, "eng1-moved", "other");
        rig.kitchen_cases("  status) exit 1 ;;");
        let stop = stop(&rig);
        let e = super::super::undo_last(&rig.bridge, &stop, None, &p.id, "eng1").unwrap_err();
        assert!(
            e.to_string().contains("couldn't check the swarm on box"),
            "{e}"
        );
        // Nor when it stops answering between the read and the move.
        fs::remove_file(rig.dir.path().join("retired")).unwrap();
        fs::remove_file(rig.dir.path().join("hired")).unwrap();
        ready_after_hire(&rig);
        fs::write(rig.dir.path().join("hire-help-fails"), "").unwrap();
        crate::owners::hired(rig.bridge.store(), &p.id, "eng1", Some(me())).unwrap();
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let Err(e) = remote.apply(&last, "button") else {
            panic!("moved without an answer");
        };
        assert!(
            e.to_string().contains("couldn't check the swarm on box"),
            "{e}"
        );
    }

    #[test]
    fn move_back_on_a_mac_that_cant_be_reached_says_it_couldnt_check() {
        let (rig, _) = remote_rig(true);
        let p = rig.project("down", "chef", "/work/away");
        let m = Move {
            project: p.id.clone(),
            cook: "eng1".into(),
            from: "work".into(),
            from_label: "down: work".into(),
            to: "spare".into(),
            to_label: "down: spare".into(),
            active: None,
            renamed: Some("eng1-moved".into()),
            at_percent: None,
        };
        super::super::log_move(rig.bridge.store(), &m, "auto", NOW).unwrap();
        let e = super::super::undo_last(&rig.bridge, &stop(&rig), None, &p.id, "eng1").unwrap_err();
        assert_eq!(
            e.to_string(),
            "command failed: Yoke couldn't move the agent: it couldn't check the swarm on down."
        );
    }

    #[test]
    fn a_stop_pressed_while_another_move_runs_asks_that_mac_nothing() {
        let (rig, p) = remote_rig(true);
        let stop = std::sync::Arc::new(stop(&rig));
        let m = Move {
            project: p.id.clone(),
            cook: "eng1".into(),
            from: "work".into(),
            from_label: "box: work".into(),
            to: "spare".into(),
            to_label: "box: spare".into(),
            active: None,
            renamed: None,
            at_percent: None,
        };
        let other_move = MOVE.lock().unwrap_or_else(|e| e.into_inner());
        let said = std::thread::scope(|s| {
            let waiting = s.spawn(|| {
                let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
                remote.apply(&m, "button").err().map(|e| e.to_string())
            });
            std::thread::sleep(Duration::from_millis(300));
            stop.stop("test");
            drop(other_move);
            waiting.join().unwrap()
        });
        assert!(said.unwrap().contains("Stop is on"));
        assert!(rig.calls().is_empty(), "{:?}", rig.calls());
    }

    #[test]
    fn names_and_text_with_quotes_and_commands_in_them_reach_that_kitchen_unchanged() {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        let d = rig.dir.path().to_str().unwrap();
        let folder = format!("/work/it's $(touch {d}/ran1) `touch {d}/ran2`; \"x\"");
        let model = format!("o'p$(touch {d}/ran3)");
        let text = format!("Be 'good' $(touch {d}/ran4)\n`x`");
        for role in [Some("e'n g;true"), None] {
            let profile = Profile {
                role: role.map(str::to_string),
                model: Some(model.clone()),
                effort: Some("hi'gh $X".into()),
                instructions: Some(text.clone()),
            };
            let to = "sp'are; echo $HOME";
            let said = hire_there(&rig.bridge, &p, "eng9", &folder, to, &profile, &stop(&rig));
            assert!(said.unwrap().is_none());
            let hire = hires(&rig).pop().unwrap();
            assert_eq!(after(&hire, "--cwd"), folder);
            assert_eq!(after(&hire, "--model"), model);
            assert_eq!(after(&hire, "--effort"), "hi'gh $X");
            assert_eq!(after(&hire, "--account"), to);
            if let Some(role) = role {
                assert_eq!(after(&hire, "--role"), role);
            }
        }
        assert_eq!(hires(&rig).len(), 2);
        let sent = fs::read_to_string(rig.dir.path().join("instructions.seen")).unwrap();
        assert_eq!(sent, text);
        for ran in ["ran1", "ran2", "ran3", "ran4"] {
            assert!(!rig.dir.path().join(ran).exists(), "{ran}");
        }
    }

    /// Changes `from` to `to` in what [`ready_after_hire`] made the kitchen answer.
    fn answer_instead(rig: &Rig, from: &str, to: &str) {
        let hook = rig.dir.path().join("kitchen-hook");
        let text = fs::read_to_string(&hook).unwrap();
        assert!(text.contains(from), "{from}");
        fs::write(&hook, text.replace(from, to)).unwrap();
    }

    fn handed_nothing_over(rig: &Rig) -> bool {
        (rig.calls().iter()).all(|c| c[0] != "clock-out" && c[0] != "ticket")
    }

    #[test]
    fn a_hire_whose_answer_was_lost_starts_no_second_agent_and_retires_none() {
        let (rig, _) = remote_rig(true);
        ready_after_hire(&rig);
        let hired = format!(": > {}/hired", rig.dir.path().to_str().unwrap());
        answer_instead(&rig, &format!("{hired} ;;"), &format!("{hired}; exit 1 ;;"));
        let stop = stop(&rig);
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        for _ in 0..2 {
            super::super::move_next(&remote, super::super::now_secs(), "button").unwrap_err();
        }
        assert_eq!(hires(&rig).len(), 1);
        assert!(handed_nothing_over(&rig));
    }

    #[test]
    fn a_stop_pressed_while_the_new_agent_checks_in_leaves_the_old_one_its_work() {
        let (rig, _) = remote_rig(true);
        ready_after_hire(&rig);
        // The new agent is ready, but its kitchen says so only once Stop is on.
        let d = rig.dir.path().to_str().unwrap();
        let hired_answer = format!("elif [ -e {d}/hired ]; then");
        let wait = format!("{hired_answer} while [ ! -e {d}/go ]; do sleep 0.02; done;");
        answer_instead(&rig, &hired_answer, &wait);
        let stop = std::sync::Arc::new(stop(&rig));
        let hired = rig.dir.path().join("hired");
        std::thread::scope(|s| {
            let run = s.spawn(|| {
                let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
                super::super::move_next(&remote, super::super::now_secs(), "button").is_err()
            });
            let until = Instant::now() + Duration::from_secs(10);
            while !hired.exists() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(5));
            }
            stop.stop("test");
            fs::write(rig.dir.path().join("go"), "").unwrap();
            assert!(run.join().unwrap());
        });
        assert_eq!(hires(&rig).len(), 1);
        assert!(handed_nothing_over(&rig));
    }

    /// `remote_rig` on a Mac whose runtime can't start an agent on another account.
    fn stuck_rig() -> (Rig, crate::store::Project) {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        fs::remove_file(rig.dir.path().join("kitchen-accounts")).unwrap();
        (rig, p)
    }

    #[test]
    fn a_remote_kitchen_that_cant_start_agents_on_accounts_leaves_its_agent_paused_and_says_why() {
        let (rig, _) = stuck_rig();
        rig.bridge.set_move_paused(true).unwrap();
        assert_eq!(next(&rig, "auto"), super::super::Outcome::Nothing);
        assert!(hires(&rig).is_empty());
        let lines = log_lines(&rig);
        let stays: Vec<_> = lines.iter().filter(|l| l["cook"] == "eng1").collect();
        assert_eq!(stays.len(), 1, "{lines:?}");
        assert_eq!(
            (&stays[0]["how"], &stays[0]["why"], &stays[0]["outcome"]),
            (
                &"refused".into(),
                &"cant_switch".into(),
                &"eng1 stayed paused on box: work: the swarm runtime on box can't start an agent on \
                   another account yet. Updating it there lets Yoke move it. It waits there for its limit to reset."
                    .into()
            )
        );
        // The button doesn't move it either, and no stay holds it: once that Mac can, it moves.
        assert_eq!(next(&rig, "button"), super::super::Outcome::Nothing);
        fs::write(rig.dir.path().join("kitchen-accounts"), "").unwrap();
        clear_can_switch();
        moved(next(&rig, "auto"));
    }

    #[test]
    fn asked_to_move_an_agent_directly_a_runtime_that_cant_is_left_alone() {
        let (rig, p) = stuck_rig();
        let stop = stop(&rig);
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let m = Move {
            project: p.id.clone(),
            cook: "eng1".into(),
            from: "work".into(),
            from_label: "box: work".into(),
            to: "spare".into(),
            to_label: "box: spare".into(),
            active: None,
            renamed: None,
            at_percent: None,
        };
        let Err(e) = remote.apply(&m, "button") else {
            panic!("moved on a runtime that can't");
        };
        assert!(e.to_string().contains("Kitchen on box can't start"), "{e}");
        assert!(hires(&rig).is_empty());
    }

    #[test]
    fn a_kitchen_that_doesnt_answer_what_it_can_do_moves_nothing_and_says_nothing() {
        let (rig, _) = stuck_rig();
        rig.bridge.set_move_paused(true).unwrap();
        fs::write(rig.dir.path().join("kitchen-accounts"), "").unwrap();
        fs::write(rig.dir.path().join("hire-help-fails"), "").unwrap();
        assert_eq!(next(&rig, "auto"), super::super::Outcome::Nothing);
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["cook"] != "eng1"), "{lines:?}");
        // Its answer isn't kept: once it answers, the agent moves.
        fs::remove_file(rig.dir.path().join("hire-help-fails")).unwrap();
        moved(next(&rig, "auto"));
    }

    #[test]
    fn an_agent_left_paused_for_another_reason_isnt_said_to_wait_for_its_runtime() {
        let (rig, p) = stuck_rig();
        // The watcher doesn't move paused agents (Settings), then the person keeps it paused.
        rig.bridge.set_move_paused(false).unwrap();
        next(&rig, "auto");
        rig.bridge.set_move_paused(true).unwrap();
        super::super::set_kept(rig.bridge.store(), &p.id, "eng1", true).unwrap();
        next(&rig, "auto");
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["why"] != "cant_switch"), "{lines:?}");
    }

    #[test]
    fn with_no_saved_choice_agents_there_move_only_once_this_mac_has_a_second_login() {
        let (rig, _) = remote_rig(true);
        ready_after_hire(&rig);
        // Two names there, both signed in, which can be one login.
        register(&rig, &[("work", "/logins/in"), ("spare", "/logins/in")]);
        let sign_in = |label: &str| {
            let store = rig.bridge.store();
            let (a, _) = accounts::add(store, "claude", label).unwrap();
            let email = format!(r#"{{"oauthAccount":{{"emailAddress":"{label}@x.com"}}}}"#);
            fs::write(std::path::Path::new(&a.dir).join(".claude.json"), email).unwrap();
            accounts::list(store, &[]).unwrap();
            accounts::keep_sign_in(&a.id, Some(SignIn::In));
        };
        sign_in("one");
        assert_eq!(rig.bridge.config().move_paused, None);
        assert_eq!(next(&rig, "auto"), super::super::Outcome::Nothing);
        assert!(hires(&rig).is_empty());
        sign_in("two");
        assert_eq!(moved(next(&rig, "auto")).cook, "eng1");
    }

    #[test]
    fn a_remote_account_whose_sign_in_expired_takes_no_agent() {
        let (rig, _) = remote_rig(false);
        assert_eq!(next(&rig, "button"), super::super::Outcome::Nothing);
        assert!(hires(&rig).is_empty());
    }

    #[test]
    fn stop_keeps_a_remote_agent_where_it_is() {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        let stop = std::sync::Arc::new(stop(&rig));
        stop.stop("test");
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let out = super::super::move_next(&remote, super::super::now_secs(), "button").unwrap();
        assert_eq!(out, super::super::Outcome::Stopped);
        assert!(rig.calls().is_empty(), "{:?} {}", rig.calls(), p.id);
    }

    /// [`status`], `eng1` still working on its full account.
    fn running_status(resets: i64) -> String {
        let running = status(resets)
            .replace(r#""state":"paused""#, r#""state":"busy""#)
            .replace(
                r#""paused":"rate_limit: weekly limit reached""#,
                r#""paused":null"#,
            );
        assert!(!running.contains("rate_limit:"));
        running
    }

    #[test]
    fn a_running_agent_whose_swarm_cant_start_one_elsewhere_stays_and_the_log_says_why() {
        let now = super::super::now_secs();
        let (rig, _) = remote_rig_with(true, &running_status(now + 3600));
        fs::remove_file(rig.dir.path().join("kitchen-accounts")).unwrap();
        assert_eq!(next(&rig, "auto"), super::super::Outcome::Nothing);
        assert!(hires(&rig).is_empty());
        let lines = log_lines(&rig);
        let whys: Vec<_> = (lines.iter())
            .map(|l| (&l["cook"], &l["why"], &l["at_percent"]))
            .collect();
        assert_eq!(whys, [(&"eng1".into(), &"cant_switch".into(), &100.into())]);
        let said = lines[0]["outcome"].as_str().unwrap();
        assert!(
            said.ends_with("Updating it there lets Yoke move it."),
            "{said}"
        );
    }

    /// A running agent on a full account moves as the person's own, and not while its account only
    /// goes by the person's address, until they say it is theirs.
    #[test]
    fn a_running_agent_on_a_full_account_moves_there_only_as_its_owners() {
        let now = super::super::now_secs();
        let running = running_status(now + 3600);
        let (rig, p) = remote_rig_with(true, &running);
        ready_after_hire(&rig);
        let store = rig.bridge.store();
        let stop = stop(&rig);
        let who = crate::owners::tests::sign_in_again(store, &p.id, "eng2", "eng1");
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(who));
        for yours in [None, Some(false), None] {
            crate::owners::claim(store, "user_now", "user_other", yours).unwrap();
            let out = super::super::move_next(&remote, now, "auto").unwrap();
            assert_eq!(out, super::super::Outcome::Nothing, "{yours:?}");
            assert!(hires(&rig).is_empty(), "{yours:?}");
        }
        crate::owners::claim(store, "user_now", "user_other", Some(true)).unwrap();
        let m = moved(super::super::move_next(&remote, now, "auto").unwrap());
        assert_eq!((m.cook.as_str(), m.at_percent), ("eng1", Some(100)));
    }

    #[test]
    fn a_paused_agent_recorded_under_an_earlier_id_moves_as_yours() {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        rig.bridge.set_move_paused(true).unwrap();
        let me = crate::owners::tests::sign_in_again(rig.bridge.store(), &p.id, "eng1", "eng2");
        let stop = stop(&rig);
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me));
        let out = super::super::move_next(&remote, super::super::now_secs(), "auto").unwrap();
        assert_eq!(moved(out).cook, "eng1");
    }
}
