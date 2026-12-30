//! The usage-limit mover for the kitchens of one other Mac, reached over SSH. Its agents can move
//! only to accounts that Mac's own Kitchen can launch: those named in its `kitchen.json`, and its
//! own login. How full each one is comes from what that Kitchen's agents report. No agent there
//! moves: switched to another account in place, its conversation resumes there and Claude Code
//! stops at "This session belongs to another account", a prompt Yoke never answers. Each one
//! paused on a limit waits on its own account for the limit to reset, and the move log says why.
//! It stays paused if no pass ran in the last minutes before the reset ([`super::RESETS_SOON`]).

use super::{cook_of, failed, is_limit_pause, Applied, Cook, Live, Move, Mover, Stay, StayWhy};
use crate::accounts::{self, Account, AccountView, SignIn};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::owners::Who;
use crate::spend::Listed;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

/// How long a sign-in check on the other Mac may take.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(30);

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

    fn live(&self) -> Live<'a> {
        Live {
            b: self.b,
            stop: self.stop,
            threads: self.threads,
        }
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

    fn move_paused(&self) -> bool {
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
            (self.kitchens.borrow_mut()).insert(p.id.clone(), st.kitchen_id.clone());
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
        Ok((cooks, accts, self.me.clone()))
    }

    /// Never switches an agent's account there ([`Remote::cant_switch`]), however it is asked.
    fn apply(&self, _m: &Move, _how: &str) -> Result<Applied> {
        Err(failed(&format!(
            "an agent on {} keeps its account until its limit resets",
            self.host
        )))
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

    fn still_signed_in(&self, c: &Cook, own: &AccountView) -> Option<SignIn> {
        let kitchens = self.kitchens.borrow();
        self.ask(own, kitchens.get(&c.project).map_or("", |k| k))
    }

    fn log_refused(&self, m: &Move, why: SignIn) -> Result<()> {
        self.live().log_refused(m, why)
    }

    fn log_stay(&self, stay: &Stay) -> Result<()> {
        self.live().log_stay(stay)
    }

    /// Every agent there: its conversation can't follow it to another account.
    fn cant_switch(&self, _c: &Cook) -> Option<StayWhy> {
        Some(StayWhy::CantSwitch(self.host.clone()))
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
        // Its Kitchen could switch an agent's account in place: Yoke still doesn't ask it to.
        fs::write(d.join("kitchen-move"), "").unwrap();
        rig.add_host(host);
        let p = rig.project(host, "chef", "/work/chef");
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
            assert!(!asked_to_move(&rig), "{:?}", rig.calls());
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
        let up = "../../i2/accounts/work";
        // A relative Kitchen folder (from /), through a link, where `cd` prints the path it finds.
        let link = "export KITCHEN_HOME=\"${PWD#/}/a link\" CDPATH=/";
        for (host, name, folder, login, env, resumes) in [
            ("kept", "work", ours, ours, ":", true),
            ("kept-out", "work", ours, "own", ":", false),
            ("kept-odd", odd, there, there, ":", true),
            ("kept-link", "work", ours, ours, link, true),
            // With no folder there, or a name that leads out, that Mac's own login answers.
            ("kept-none", "work", theirs, "own", ":", true),
            ("kept-up", up, theirs, "own", ":", true),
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

    /// Whether any Kitchen call asked to move an agent.
    fn asked_to_move(rig: &Rig) -> bool {
        rig.calls()
            .iter()
            .any(|c| c.iter().any(|a| a == "move" || a == "--account"))
    }

    /// Switched in place, its conversation would resume on the other account and stop at Claude
    /// Code's "This session belongs to another account", which Yoke never answers.
    #[test]
    fn a_remote_agent_paused_on_its_limit_keeps_its_account_and_the_log_says_why() {
        // `spare` has room and is signed in: only the conversation keeps the agent where it is.
        let (rig, p) = remote_rig(true);
        rig.bridge.set_move_paused(true).unwrap();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        // Its waits are its own, apart from this Mac's pass (whose watcher is "").
        assert_eq!(Mover::watcher(&remote), "box");
        let now = super::super::now_secs();
        let pressed = super::super::move_next(&remote, now, "button").unwrap();
        assert_eq!(pressed, super::super::Outcome::Nothing);
        let out = super::super::move_next(&remote, now, "auto").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        assert!(!asked_to_move(&rig), "{:?}", rig.calls());
        let lines = log_lines(&rig);
        let stays: Vec<_> = lines.iter().filter(|l| l["cook"] == "eng1").collect();
        assert_eq!(stays.len(), 1, "{lines:?}");
        assert_eq!(
            (
                &stays[0]["how"],
                &stays[0]["why"],
                &stays[0]["project"],
                &stays[0]["outcome"]
            ),
            (
                &"refused".into(),
                &"cant_switch".into(),
                &p.id.as_str().into(),
                &"eng1 stayed paused on box: work: an agent on box keeps its account, as its \
                   conversation can't follow it to another one. It waits there for its limit to reset."
                    .into()
            )
        );
    }

    #[test]
    fn asked_to_move_an_agent_there_directly_it_refuses_before_any_kitchen_call() {
        let (rig, p) = remote_rig(true);
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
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
        let before = rig.calls().len();
        let Err(e) = remote.apply(&m, "button") else {
            panic!("an agent on another Mac was moved");
        };
        assert_eq!(
            e.to_string(),
            "command failed: Yoke couldn't move the agent: an agent on box keeps its account until its limit resets."
        );
        assert_eq!(rig.calls().len(), before, "{:?}", rig.calls());
    }

    #[test]
    fn an_agent_left_paused_for_another_reason_isnt_said_to_keep_its_account_for_its_conversation()
    {
        let (rig, p) = remote_rig(true);
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me()));
        let now = super::super::now_secs();
        // The watcher doesn't move paused agents (Settings), then the person keeps it paused.
        super::super::move_next(&remote, now, "auto").unwrap();
        rig.bridge.set_move_paused(true).unwrap();
        super::super::set_kept(rig.bridge.store(), &p.id, "eng1", true).unwrap();
        super::super::move_next(&remote, now, "auto").unwrap();
        let lines = log_lines(&rig);
        assert!(lines.iter().all(|l| l["why"] != "cant_switch"), "{lines:?}");
    }

    /// Accounts there have room, and the planner would move the agent as the person's own: only
    /// that it runs on another Mac keeps it on its account.
    #[test]
    fn a_running_agent_on_a_full_account_stays_there_after_its_owner_signs_in_under_a_new_id() {
        let now = super::super::now_secs();
        let running = status(now + 3600)
            .replace(r#""state":"paused""#, r#""state":"busy""#)
            .replace(
                r#""paused":"rate_limit: weekly limit reached""#,
                r#""paused":null"#,
            );
        assert!(!running.contains("rate_limit:"));
        let (rig, p) = remote_rig_with(true, &running);
        let q = rig.project("box", "chef2", "/work/chef2");
        let projects = [p.id.as_str(), q.id.as_str()];
        let store = rig.bridge.store();
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let sign_in = |before: &str, other: &str| {
            let [_, me] = projects
                .map(|project| crate::owners::tests::sign_in_again(store, project, before, other));
            Remote::new(&rig.bridge, &stop, "box", Some(me))
        };
        // What the planner would move in each project, were the agents on this Mac.
        let planned = |remote: &Remote| {
            let (cooks, accts, me) = remote.read().unwrap();
            projects.map(|project| {
                let own: Vec<_> = (cooks.iter().filter(|c| c.project == project))
                    .cloned()
                    .collect();
                super::super::pick_at(&own, &accts, me.as_ref(), now, Some(90.0))
                    .map(|m| (m.cook, m.at_percent))
            })
        };
        let eng1 = || Some(("eng1".to_string(), Some(100)));
        let stays = |remote: &Remote| {
            assert_eq!(remote.switch_at(), Some(90.0));
            for how in ["auto", "button"] {
                let out = super::super::move_next(remote, now, how).unwrap();
                assert_eq!(out, super::super::Outcome::Nothing, "{how}");
            }
            assert!(!asked_to_move(&rig), "{:?}", rig.calls());
        };

        let remote = sign_in("eng1", "eng2");
        assert_eq!(planned(&remote), [eng1(), eng1()]);
        stays(&remote);
        // Under an account that only goes by the person's address it isn't theirs, until they say so.
        let remote = sign_in("eng2", "eng1");
        for (yours, want) in [
            (None, [None, None]),
            (Some(false), [None, None]),
            (None, [None, None]),
            (Some(true), [eng1(), eng1()]),
        ] {
            crate::owners::claim(store, "user_now", "user_other", yours).unwrap();
            assert_eq!(planned(&remote), want, "{yours:?}");
            stays(&remote);
        }
    }

    #[test]
    fn a_paused_agent_recorded_under_an_earlier_id_is_said_to_keep_its_account_as_yours() {
        let (rig, p) = remote_rig(true);
        rig.bridge.set_move_paused(true).unwrap();
        let store = rig.bridge.store();
        let me = crate::owners::tests::sign_in_again(store, &p.id, "eng1", "eng2");
        let stop = crate::stop::Stop::load(&rig.dir.path().join("stop"));
        let remote = Remote::new(&rig.bridge, &stop, "box", Some(me));
        let out = super::super::move_next(&remote, super::super::now_secs(), "auto").unwrap();
        assert_eq!(out, super::super::Outcome::Nothing);
        assert!(!asked_to_move(&rig), "{:?}", rig.calls());
        let lines = log_lines(&rig);
        let whys: Vec<_> = lines.iter().map(|l| (&l["cook"], &l["why"])).collect();
        assert_eq!(whys, [(&"eng1".into(), &"cant_switch".into())]);
    }
}
