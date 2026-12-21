//! The usage-limit mover for the kitchens of one other Mac, reached over SSH. Its agents can move
//! only to accounts that Mac's own Kitchen can launch: those named in its `kitchen.json`, and its
//! own login. How full each one is comes from what that Kitchen's agents report. A move starts a
//! new agent there on the other account and hands it the old one's work, as on this Mac: a
//! conversation resumed under another account stops at a prompt Yoke never answers. The lead
//! isn't moved, as on this Mac.

use super::{
    cook_of, failed, is_limit_pause, replace, same_person, Applied, Cook, Live, Move, Mover, Stay,
    StayWhy, MOVE,
};
use crate::accounts::{self, Account, AccountView, SignIn};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::owners::Who;
use crate::spend::Listed;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How long a sign-in check on the other Mac may take.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(30);

/// How long what a kitchen said about switching accounts stands: one is updated rarely, and
/// asking costs a call over SSH on every pass of the watcher.
const CAN_SWITCH_FOR: Duration = Duration::from_secs(600);

/// Whether each kitchen, by Yoke data folder, host and name, can switch an agent's account, and
/// when it said so.
type Said = BTreeMap<(std::path::PathBuf, String, String), (bool, Instant)>;
static CAN_SWITCH: Mutex<Said> = Mutex::new(BTreeMap::new());

#[cfg(test)]
fn clear_can_switch() {
    CAN_SWITCH.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// Reads that Mac's Kitchen config, where the accounts it can launch are named.
const KITCHEN_JSON: &str =
    r#"cat "${KITCHEN_HOME:-$HOME/.kitchen}/kitchen.json" 2>/dev/null || true"#;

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
        let launcher: Vec<String> = launcher
            .iter()
            .filter_map(|a| a.as_str().map(str::to_string))
            .collect();
        if launcher.is_empty() || name == &own {
            continue;
        }
        listed.push(view(name, &format!("{host}: {name}"), name, &readings, now));
        launchers.insert(name.clone(), launcher);
    }
    (listed, launchers)
}

/// One account of the other Mac as the planner sees it. `dir` is empty only for its own login,
/// which is how [`accounts::kitchen_meter`] tells its agents' readings apart. Whether it is
/// signed in is asked just before a move ([`Mover::signed_in`]).
fn view(
    id: &str,
    label: &str,
    dir: &str,
    readings: &[(Option<String>, serde_json::Value)],
    now: i64,
) -> Listed {
    let account = Account {
        id: id.to_string(),
        provider: "claude".into(),
        label: label.to_string(),
        dir: dir.to_string(),
        expected_email: None,
        keychain: false,
        keeps_folder: false,
        token_filed_at: None,
        keep_duplicate: false,
        trust_projects: None,
        trusted: Vec::new(),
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
        }
    }

    /// Say in the project's thread what a release couldn't give back ([`Live::threads`]).
    pub fn with_threads(self, threads: &'a crate::chat::Threads) -> Self {
        Remote {
            threads: Some(threads),
            ..self
        }
    }

    fn live(&self) -> Live<'a> {
        Live {
            b: self.b,
            stop: self.stop,
            threads: self.threads,
        }
    }

    /// Whether `kitchen` on this Mac can start an agent on an account its `kitchen.json` names
    /// (`kitchen hire --account`); `None` when it didn't answer.
    fn can_switch(&self, kitchen: &str) -> Option<bool> {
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
            return Some(can);
        }
        // Only an answer counts: a call that failed is asked again on the next pass.
        let help = self
            .b
            .kitchen_call(&self.host, kitchen, &["hire", "--help"])
            .ok()?;
        let can = help.contains("--account");
        CAN_SWITCH
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key, (can, Instant::now()));
        Some(can)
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

/// Start `name` in `folder` on the swarm `k` of another Mac, on `to`, an account that swarm names
/// in its own `kitchen.json` (none for that Mac's own login), with `profile`'s role, model,
/// effort and instructions.
pub(super) fn hire_there(
    b: &KitchenBridge,
    k: &crate::store::KitchenRef,
    name: &str,
    folder: &str,
    to: &str,
    profile: &crate::agents::Profile,
) -> Result<()> {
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
            b.kitchen_call(&k.host, &k.name, &args).map(drop)
        }
        None => {
            args.extend(["--", name]);
            let text = match &profile.instructions {
                Some(own) => own.clone(),
                None => crate::instructions::default_text(b.store())?,
            };
            crate::instructions::hire(b, k, name, &args, &text)
        }
    }
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

impl Mover for Remote<'_> {
    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }

    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        self.live().held()
    }

    fn switch_at(&self) -> Option<f64> {
        self.live().switch_at()
    }

    fn move_paused(&self) -> bool {
        self.live().move_paused()
    }

    fn kept(&self) -> Result<BTreeSet<(String, String)>> {
        self.live().kept()
    }

    /// The agents of this Mac's projects whose kitchens run on `host`, and the accounts there. A
    /// lead paused on a limit counts its account as paused, and stays.
    fn read(&self) -> Result<(Vec<Cook>, Vec<Listed>, Option<Who>)> {
        let store = self.b.store();
        // Read first: a Mac that doesn't answer costs one timeout, not one per project.
        let config = self.sh(KITCHEN_JSON.into(), crate::bridge::CALL_TIMEOUT)?;
        let mut cooks = Vec::new();
        let mut stuck = BTreeSet::new();
        let mut statuses = Vec::new();
        let projects = store.load_projects()?.unwrap_or_default();
        for p in projects.iter().filter(|p| p.kitchen.host == self.host) {
            let Ok(k) = self.b.kitchen_of(p) else {
                continue;
            };
            let Ok(raw) = self.b.kitchen_call(&k.host, &k.name, &["status"]) else {
                continue;
            };
            let Ok(mut st) = crate::bridge::parse_status(&raw) else {
                continue;
            };
            crate::owners::stamp(store, &p.id, &mut st, || None)?;
            named_by_kitchen(&mut st);
            statuses.push(raw);
            match self.can_switch(&k.name) {
                Some(true) => {}
                Some(false) => {
                    stuck.insert(p.id.clone());
                }
                // Not known this pass: its agents are left out, so none moves or is said to wait
                // for its runtime; their readings still count.
                None => continue,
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
        let (b, store) = (self.b, self.b.store());
        let p = store.get_project(&m.project)?;
        if p.kitchen.host != self.host {
            return Err(failed("the project moved to another Mac"));
        }
        let k = b.kitchen_of(&p)?;
        let mut status =
            crate::bridge::parse_status(&b.kitchen_call(&k.host, &k.name, &["status"])?)?;
        crate::owners::stamp(store, &p.id, &mut status, || None)?;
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
        if source.role == "sous" {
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
        let can = b
            .kitchen_call(&k.host, &k.name, &["hire", "--help"])
            .is_ok_and(|h| h.contains("--account"));
        if !can {
            return Err(failed(&format!(
                "Kitchen on {} can't start an agent on another account; update Kitchen there",
                self.host
            )));
        }
        // A fresh agent, never this one's conversation resumed under the other account.
        replace(
            b,
            self.stop,
            &p,
            &k,
            m,
            source,
            me.clone(),
            Some(&self.host),
        )
    }

    fn log(&self, m: &Move, how: &str) -> Result<()> {
        self.live().log(m, how)
    }

    fn log_failure(&self, m: &Move, error: &BridgeError) -> Result<()> {
        self.live().log_failure(m, error)
    }

    /// `claude auth status` there, as the account launches; unchecked when it can't be asked.
    fn signed_in(&self, to: &AccountView) -> Option<SignIn> {
        let launcher = self.launchers.borrow().get(&to.account.id).cloned()?;
        let line: Vec<String> = launcher.iter().map(|a| quote(a)).collect();
        let script = format!("{} auth status", line.join(" "));
        Some(match self.sh(script, SIGN_IN_TIMEOUT) {
            Ok(out) => accounts::auth_status_signed_in(&out.stdout),
            Err(_) => SignIn::Unchecked,
        })
    }

    fn log_refused(&self, m: &Move, why: SignIn) -> Result<()> {
        self.live().log_refused(m, why)
    }

    fn log_stay(&self, stay: &Stay) -> Result<()> {
        self.live().log_stay(stay)
    }

    fn cant_switch(&self, c: &Cook) -> Option<StayWhy> {
        let stuck = self.stuck.borrow().contains(&c.project);
        stuck.then(|| StayWhy::CantSwitch(self.host.clone()))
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
        ], "tickets": [], "reports": []})
        .to_string()
    }

    #[test]
    fn a_remote_macs_accounts_are_its_kitchens_with_its_agents_readings() {
        let config = r#"{"accounts": {
            "work": {"launcher": ["env", "CLAUDE_CONFIG_DIR=/w", "claude"]},
            "spare": {"launcher": ["/opt/claude-spare"]},
            "broken": {"config_dir": "/x"}}}"#;
        let (accts, launchers) = remote_accounts("imac", config, &[status(NOW + 3600)], NOW);
        let used = |id: &str| {
            let a = accts.iter().find(|a| a.view.account.id == id).unwrap();
            a.view.meter.as_ref().map(|m| m.windows[0].used_percent)
        };
        let ids: Vec<_> = accts.iter().map(|a| a.view.account.id.as_str()).collect();
        assert_eq!(ids, ["claude-default", "spare", "work"]);
        assert_eq!(used("work"), Some(100.0));
        assert_eq!(used("spare"), Some(20.0));
        assert_eq!(used("claude-default"), None);
        assert_eq!(accts[1].view.account.label, "imac: spare");
        assert_eq!(launchers["spare"], ["/opt/claude-spare"]);
        assert_eq!(launchers["claude-default"], ["claude"]);
        // A Mac whose Kitchen names no account has only its own login.
        let (alone, _) = remote_accounts("imac", "", &[status(NOW + 3600)], NOW);
        assert_eq!(alone.len(), 1);
    }

    /// The fake remote `box`: its Kitchen names `work` and `spare` in its `kitchen.json`, and
    /// `spare`'s launcher answers `auth status` signed in.
    fn remote_rig(signed_in: bool) -> (Rig, crate::store::Project) {
        use std::os::unix::fs::PermissionsExt;
        let now = super::super::now_secs();
        let rig = Rig::with_status(&status(now + 3600));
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
        fs::write(d.join("kitchen-accounts"), "").unwrap();
        let p = rig.project("box", "chef", "/work/chef");
        let mut st = crate::bridge::parse_status(&status(now + 3600)).unwrap();
        crate::owners::stamp(rig.bridge.store(), &p.id, &mut st, || Some(me())).unwrap();
        (rig, p)
    }

    /// The roster after `eng1`'s replacement started on `spare`.
    fn status_after(resets: i64) -> String {
        serde_json::json!({"kitchen_id": "i1", "agents": [
            {"name": "sous", "role": "sous", "state": "idle", "active": null},
            {"name": "eng1", "role": "eng", "state": "paused", "active": "t1", "account": "work",
             "paused": "rate_limit: weekly limit reached",
             "rate_limits": {"seven_day": {"used_percentage": 100, "resets_at": resets}}},
            {"name": "eng1-moved", "role": "eng", "state": "idle", "active": null,
             "account": "spare"},
            {"name": "eng2", "role": "eng", "state": "idle", "active": null, "account": "spare",
             "rate_limits": {"seven_day": {"used_percentage": 20, "resets_at": resets}}},
        ], "tickets": [], "reports": []})
        .to_string()
    }

    /// Once a hire has gone through, the roster shows the new agent ready. A `hire-help-fails`
    /// file makes `kitchen hire --help` fail.
    fn ready_after_hire(rig: &Rig) {
        let d = rig.dir.path().to_str().unwrap().to_string();
        let after = crate::quote::sh_quote(&status_after(super::super::now_secs() + 3600));
        rig.kitchen_cases(&format!(
            "  hire) case \"$*\" in *--help*) [ -e {d}/hire-help-fails ] && exit 1; exit 99 ;; *) : > {d}/hired ;; esac ;;\n  status) [ -e {d}/hired ] || exit 99; printf '%s\\n' {after} ;;"
        ));
    }

    #[test]
    fn a_remote_cook_paused_on_its_limit_is_replaced_by_a_new_agent_on_an_account_with_room_there()
    {
        let (rig, p) = remote_rig(true);
        ready_after_hire(&rig);
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let out = super::super::move_next(&remote, super::super::now_secs(), "button").unwrap();
        let super::super::Outcome::Moved { moved } = out else {
            panic!("not moved: {out:?}");
        };
        assert_eq!(
            (
                moved.project.as_str(),
                moved.cook.as_str(),
                moved.from.as_str(),
                moved.to.as_str(),
                moved.renamed.as_deref()
            ),
            (p.id.as_str(), "eng1", "work", "spare", Some("eng1-moved"))
        );
        assert_eq!(moved.to_label, "box: spare");
        let calls = rig.calls();
        // Never its conversation resumed under the other account: a new agent starts there.
        assert!(!calls.iter().any(|c| c[0] == "move"), "{calls:?}");
        let hire = calls
            .iter()
            .find(|c| c[0] == "hire" && !c.contains(&"--help".to_string()))
            .unwrap_or_else(|| panic!("no hire: {calls:?}"));
        let at = hire.iter().position(|a| a == "--account").unwrap();
        assert_eq!(hire[at + 1], "spare");
        assert_eq!(hire.last().unwrap(), "eng1-moved");
        let cwd = hire.iter().position(|a| a == "--cwd").unwrap();
        assert_eq!(hire[cwd + 1], "/work/chef");
        // Only then is the old one retired, and the new one told what it takes over.
        let hired_at = calls.iter().position(|c| c == hire).unwrap();
        let retired_at = calls
            .iter()
            .position(|c| c[0] == "clock-out")
            .unwrap_or_else(|| panic!("not retired: {calls:?}"));
        assert!(hired_at < retired_at, "{calls:?}");
        assert_eq!(calls[retired_at].last().unwrap(), "eng1");
        let brief = calls[retired_at..]
            .iter()
            .find(|c| c[0] == "ticket")
            .unwrap_or_else(|| panic!("no handover: {calls:?}"));
        assert_eq!(brief[brief.len() - 2], "eng1-moved");
        let log = fs::read_to_string(rig.bridge.store().dir().join("limit-moves.jsonl")).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(
            (
                &line["cook"],
                &line["from"],
                &line["to"],
                &line["to_label"],
                &line["renamed"]
            ),
            (
                &"eng1".into(),
                &"work".into(),
                &"spare".into(),
                &"box: spare".into(),
                &"eng1-moved".into()
            )
        );
    }

    /// The log's lines, parsed.
    fn log_lines(rig: &Rig) -> Vec<serde_json::Value> {
        let path = rig.bridge.store().dir().join("limit-moves.jsonl");
        let log = fs::read_to_string(path).unwrap_or_default();
        log.lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    /// `remote_rig` on a Mac whose runtime can't switch accounts.
    fn stuck_rig() -> Rig {
        let (rig, _) = remote_rig(true);
        ready_after_hire(&rig);
        fs::remove_file(rig.dir.path().join("kitchen-accounts")).unwrap();
        rig
    }

    #[test]
    fn a_remote_kitchen_that_cant_switch_accounts_leaves_its_agent_paused_and_says_why() {
        let rig = stuck_rig();
        rig.bridge.set_move_paused(true).unwrap();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let now = super::super::now_secs();
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        assert!(!rig
            .calls()
            .iter()
            .any(|c| c.iter().any(|a| a == "--account")));
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["how"] != "failed"), "{lines:?}");
        let stays: Vec<_> = lines.iter().filter(|l| l["cook"] == "eng1").collect();
        assert_eq!(stays.len(), 1, "{lines:?}");
        assert_eq!(
            (&stays[0]["how"], &stays[0]["why"]),
            (&"refused".into(), &"cant_switch".into())
        );
        assert!(
            stays[0]["outcome"]
                .as_str()
                .unwrap()
                .contains("on box can't start an agent on another account"),
            "{:?}",
            stays[0]
        );
        // The button doesn't move it either, and no stay holds it: once that Mac can switch, it moves.
        let pressed = super::super::move_next(&remote, now, "button").unwrap();
        assert_eq!(pressed, super::super::Outcome::Nothing);
        fs::write(rig.dir.path().join("kitchen-accounts"), "").unwrap();
        clear_can_switch();
        let again = super::super::move_next(&remote, now, "auto").unwrap();
        assert!(
            matches!(again, super::super::Outcome::Moved { .. }),
            "{again:?}"
        );
    }

    #[test]
    fn a_kitchen_that_doesnt_answer_whether_it_can_switch_moves_nothing_and_says_nothing() {
        let rig = stuck_rig();
        rig.bridge.set_move_paused(true).unwrap();
        fs::write(rig.dir.path().join("kitchen-accounts"), "").unwrap();
        fs::write(rig.dir.path().join("hire-help-fails"), "").unwrap();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let now = super::super::now_secs();
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["cook"] != "eng1"), "{lines:?}");
        // Its answer isn't kept: once it answers, the agent moves.
        fs::remove_file(rig.dir.path().join("hire-help-fails")).unwrap();
        let again = super::super::move_next(&remote, now, "auto").unwrap();
        assert!(
            matches!(again, super::super::Outcome::Moved { .. }),
            "{again:?}"
        );
    }

    #[test]
    fn an_agent_left_paused_for_another_reason_isnt_said_to_wait_for_its_runtime() {
        let rig = stuck_rig();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let now = super::super::now_secs();
        let p = rig.bridge.store().load_projects().unwrap().unwrap()[0]
            .id
            .clone();
        // The watcher doesn't move paused agents (Settings), then the person keeps it paused.
        super::super::move_next(&remote, now, "auto").unwrap();
        rig.bridge.set_move_paused(true).unwrap();
        super::super::set_kept(rig.bridge.store(), &p, "eng1", true).unwrap();
        super::super::move_next(&remote, now, "auto").unwrap();
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["why"] != "cant_switch"), "{lines:?}");
    }

    #[test]
    fn a_remote_account_whose_sign_in_expired_takes_no_agent() {
        let (rig, _) = remote_rig(false);
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let out = super::super::move_next(&remote, super::super::now_secs(), "button").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        assert!(!rig
            .calls()
            .iter()
            .any(|c| c.iter().any(|a| a == "--account")));
    }
}
