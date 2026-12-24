//! The usage-limit mover for the kitchens of one other Mac, reached over SSH. Its agents can move
//! only to accounts that Mac's own Kitchen can launch: those named in its `kitchen.json`, and its
//! own login. How full each one is comes from what that Kitchen's agents report, and a move goes
//! through its `kitchen move`, so the agent keeps its conversation. The lead isn't moved, as
//! on this Mac.

use super::{
    cook_of, failed, has_kitchen_move, is_limit_pause, kitchen_move, same_person, Applied, Cook,
    Live, Move, Mover, Stay, StayWhy, MOVE,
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
    /// The projects whose kitchen there can't switch an agent's account, as last read.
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

    /// Whether `kitchen` on this Mac can switch an agent's account in place; `None` when it
    /// didn't answer.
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
            .kitchen_call(&self.host, kitchen, &["move", "--help"])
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

    fn switch_at(&self) -> Option<f64> {
        self.live().switch_at()
    }

    fn move_paused(&self) -> Option<bool> {
        self.live().move_paused()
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
            crate::owners::stamp_mine(store, &p.id, &mut st)?;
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
        if source.role == "sous" {
            return Err(failed("the lead keeps its account"));
        }
        if source.account.as_deref() != accounts::saved_id(Some(&m.from)) {
            return Err(failed("the agent's account changed"));
        }
        if !has_kitchen_move(b, &k.host, &k.name) {
            return Err(failed(&format!(
                "Kitchen on {} can't switch an agent's account; update Kitchen there",
                self.host
            )));
        }
        // That Mac's Kitchen already names the account: it is one of its own.
        kitchen_move(
            accounts::saved_id(Some(&m.to)),
            &m.cook,
            |_| Ok(()),
            |args| {
                if self.stopped() {
                    return Err(failed("Stop is on"));
                }
                b.kitchen_call(&k.host, &k.name, args).map(drop)
            },
        )?;
        Ok(Applied::Moved(None))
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
        ]})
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
        remote_rig_with(signed_in, &status(super::super::now_secs() + 3600))
    }

    /// [`remote_rig`], its Kitchen answering `status`.
    fn remote_rig_with(signed_in: bool, status: &str) -> (Rig, crate::store::Project) {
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
        fs::write(d.join("kitchen-move"), "").unwrap();
        let p = rig.project("box", "chef", "/work/chef");
        let mut st = crate::bridge::parse_status(status).unwrap();
        crate::owners::stamp(rig.bridge.store(), &p.id, &mut st, || Some(me())).unwrap();
        (rig, p)
    }

    #[test]
    fn a_remote_cook_paused_on_its_limit_moves_to_an_account_with_room_on_that_mac() {
        let (rig, p) = remote_rig(true);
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
                moved.to.as_str()
            ),
            (p.id.as_str(), "eng1", "work", "spare")
        );
        assert_eq!(moved.to_label, "box: spare");
        let calls = rig.calls();
        assert!(
            calls.iter().any(|c| c.ends_with(&[
                "move".into(),
                "--kitchen".into(),
                "chef".into(),
                "--account".into(),
                "spare".into(),
                "--".into(),
                "eng1".into()
            ])),
            "{calls:?}"
        );
        let log = fs::read_to_string(rig.bridge.store().dir().join("limit-moves.jsonl")).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(
            (&line["cook"], &line["from"], &line["to"], &line["to_label"]),
            (
                &"eng1".into(),
                &"work".into(),
                &"spare".into(),
                &"box: spare".into()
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
        fs::remove_file(rig.dir.path().join("kitchen-move")).unwrap();
        rig
    }

    #[test]
    fn a_remote_kitchen_that_cant_switch_accounts_leaves_its_agent_paused_and_says_why() {
        let rig = stuck_rig();
        rig.bridge.set_move_paused(true).unwrap();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        // Its waits are its own, apart from this Mac's pass (whose watcher is "").
        assert_eq!(Mover::watcher(&remote), "box");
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
                .contains("on box can't switch"),
            "{:?}",
            stays[0]
        );
        // The button doesn't move it either, and no stay holds it: once that Mac can switch, it moves.
        let pressed = super::super::move_next(&remote, now, "button").unwrap();
        assert_eq!(pressed, super::super::Outcome::Nothing);
        fs::write(rig.dir.path().join("kitchen-move"), "").unwrap();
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
        fs::write(rig.dir.path().join("kitchen-move"), "").unwrap();
        fs::write(rig.dir.path().join("kitchen-move-fails"), "").unwrap();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let now = super::super::now_secs();
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["cook"] != "eng1"), "{lines:?}");
        // Its answer isn't kept: once it answers, the agent moves.
        fs::remove_file(rig.dir.path().join("kitchen-move-fails")).unwrap();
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
        rig.bridge.set_move_paused(false).unwrap();
        super::super::move_next(&remote, now, "auto").unwrap();
        rig.bridge.set_move_paused(true).unwrap();
        super::super::set_kept(rig.bridge.store(), &p, "eng1", true).unwrap();
        super::super::move_next(&remote, now, "auto").unwrap();
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["why"] != "cant_switch"), "{lines:?}");
    }

    #[test]
    fn a_running_agent_on_a_full_account_moves_after_its_owner_signs_in_under_a_new_id() {
        let now = super::super::now_secs();
        let running = status(now + 3600)
            .replace(r#""state":"paused""#, r#""state":"busy""#)
            .replace(
                r#""paused":"rate_limit: weekly limit reached""#,
                r#""paused":null"#,
            );
        assert!(!running.contains("rate_limit:"));
        let (rig, p) = remote_rig_with(true, &running);
        let store = rig.bridge.store();
        let me = crate::owners::tests::sign_in_again(store, &p.id, "eng1", "eng2");
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me.clone()));
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        let super::super::Outcome::Moved { moved } = out else {
            panic!("not moved: {out:?}");
        };
        assert_eq!(
            (moved.cook.as_str(), moved.to.as_str(), moved.at_percent),
            ("eng1", "spare", Some(100))
        );
        // The same agent under an account that only goes by the person's address stays, in a pass
        // and when a move of it is asked for.
        crate::owners::tests::sign_in_again(store, &p.id, "eng2", "eng1");
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        let refused = remote.apply(&moved, "auto").err().unwrap();
        assert!(refused.to_string().contains("owner or runtime changed"));
        // So does it once the person says it isn't theirs; it moves when they say it is.
        let answer = |yours| {
            crate::owners::claim(store, "user_now", "user_other", yours).unwrap();
        };
        answer(Some(false));
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        answer(None);
        answer(Some(true));
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        assert!(matches!(out, super::super::Outcome::Moved { moved } if moved.cook == "eng1"));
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
