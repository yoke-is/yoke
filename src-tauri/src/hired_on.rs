//! Which saved account each cook runs on: the one kitchen says it was hired on, else the one in
//! Yoke's `hired-on.json`, where Add agent records it for a kitchen too old to say. A cook with
//! neither runs on its kitchen's usual login. A lead on a Kitchen that supports targeted cutover
//! is the exception: Kitchen reports its effective account, `hired-on.json` doesn't count, and
//! null there is the usual login.

use crate::account_launch::{kitchen_accounts, kitchen_root};
use crate::bridge::{KitchenStatus, Result};
use crate::store::{read_json, write_json, Project, Store};
use std::collections::BTreeMap;
use std::path::Path;

const FILE: &str = "hired-on.json";

/// Project id → cook name → saved account id.
type HiredOn = BTreeMap<String, BTreeMap<String, String>>;

fn load(store: &Store) -> Result<HiredOn> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

fn edit(store: &Store, change: impl FnOnce(&mut HiredOn)) -> Result<()> {
    let _g = store.lock();
    let mut all = load(store)?;
    let before = all.clone();
    change(&mut all);
    all.retain(|_, cooks| !cooks.is_empty());
    if all != before {
        write_json(&store.dir().join(FILE), &all)?;
    }
    Ok(())
}

/// Record that `cook` was just hired on `account`; `None` (its kitchen's usual
/// login) forgets any account an earlier cook of that name had.
pub fn hired(store: &Store, project: &str, cook: &str, account: Option<&str>) -> Result<()> {
    edit(store, |all| match account {
        Some(id) => {
            all.entry(project.to_string())
                .or_default()
                .insert(cook.to_string(), id.to_string());
        }
        None => {
            if let Some(cooks) = all.get_mut(project) {
                cooks.remove(cook);
            }
        }
    })
}

/// A retired cook's account is forgotten, so a later cook given its name doesn't inherit it.
pub fn retired(store: &Store, project: &str, cook: &str) -> Result<()> {
    hired(store, project, cook, None)
}

/// A removed project's records go with it.
pub fn forget_project(store: &Store, project: &str) -> Result<()> {
    edit(store, |all| {
        all.remove(project);
    })
}

/// Give every agent in `st` the saved account it runs on, if any. An account Yoke hasn't saved
/// keeps kitchen's name for it, so it isn't taken for the usual login.
pub fn stamp(store: &Store, project: &Project, st: &mut KitchenStatus) -> Result<()> {
    stamp_in(store, project, st, &kitchen_root())
}

/// [`stamp`] with kitchen's root folder passed in.
pub(crate) fn stamp_in(
    store: &Store,
    project: &Project,
    st: &mut KitchenStatus,
    root: &Path,
) -> Result<()> {
    let all = load(store)?;
    let cooks = all.get(&project.id);
    let saved = kitchen_accounts(store, root);
    for a in &mut st.agents {
        // What another Mac's kitchen calls an account is in that Mac's kitchen.json, not this one's.
        // Null leaves Yoke's record standing: a kitchen updated since the hire can say it for an
        // agent the older one's shim runs on an account. A lead that reports cutover state says
        // its effective account itself, and null there is the usual login.
        let said = match a.lead_cutover() {
            Some(lead) => lead.account.as_ref(),
            None => a.kitchen_account.as_ref(),
        }
        .filter(|_| project.is_local());
        a.account = match a.lead_cutover() {
            // Another Mac's lead keeps the name its own kitchen gave the account.
            Some(lead) if !project.is_local() => lead.account.clone(),
            Some(_) => said.map(|name| saved.get(name).unwrap_or(name)).cloned(),
            None => said
                .map(|name| saved.get(name).unwrap_or(name))
                .or_else(|| cooks?.get(&a.name))
                .cloned(),
        };
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::AgentState;

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    fn project(id: &str, host: &str) -> Project {
        serde_json::from_value(serde_json::json!({
            "id": id, "name": id, "folder": "/p", "kitchen": { "host": host, "name": "k" },
        }))
        .unwrap()
    }

    fn status(names: &[&str]) -> KitchenStatus {
        KitchenStatus {
            awaiting_release: None,
            kitchen_id: "k".into(),
            agents: names
                .iter()
                .map(|n| AgentState {
                    name: n.to_string(),
                    ..Default::default()
                })
                .collect(),
        }
    }

    fn accounts(store: &Store, id: &str, names: &[&str]) -> Vec<Option<String>> {
        let mut st = status(names);
        stamp_in(store, &project(id, "local"), &mut st, store.dir()).unwrap();
        st.agents.into_iter().map(|a| a.account).collect()
    }

    #[test]
    fn the_account_kitchen_names_wins_over_yokes_record_on_this_mac_only() {
        let (_d, s) = store();
        let saved = serde_json::json!({ "accounts": [
            { "id": "01work", "provider": "claude", "label": "Work", "dir": "/acc/01work" },
        ]});
        write_json(&s.dir().join("accounts.json"), &saved).unwrap();
        let file = r#"{"accounts":{"work":{"launcher":["env","CLAUDE_CONFIG_DIR=/acc/01work"]}}}"#;
        std::fs::write(s.dir().join("kitchen.json"), file).unwrap();
        hired(&s, "p", "again", Some("01old")).unwrap();
        hired(&s, "p", "silent", Some("01old")).unwrap();
        let on = |host: &str| {
            let mut st = crate::bridge::parse_status(
                r#"{"agents":[
                    {"name":"by-hand","account":"work"},
                    {"name":"again","account":"work"},
                    {"name":"silent","account":null},
                    {"name":"unsaved","account":"elsewhere"},
                    {"name":"usual"}]}"#,
            )
            .unwrap();
            stamp_in(&s, &project("p", host), &mut st, s.dir()).unwrap();
            st.agents
                .into_iter()
                .map(|a| a.account.unwrap_or_default())
                .collect::<Vec<_>>()
        };
        assert_eq!(on("local"), ["01work", "01work", "01old", "elsewhere", ""]);
        assert_eq!(on("mini"), ["", "01old", "01old", "", ""]);
    }

    #[test]
    fn a_lead_that_reports_cutover_runs_on_the_account_kitchen_reports() {
        let (_d, s) = store();
        let saved = serde_json::json!({ "accounts": [
            { "id": "01work", "provider": "claude", "label": "Work", "dir": "/acc/01work" },
        ]});
        write_json(&s.dir().join("accounts.json"), &saved).unwrap();
        let file = r#"{"accounts":{"work":{"launcher":["env","CLAUDE_CONFIG_DIR=/acc/01work"]}}}"#;
        std::fs::write(s.dir().join("kitchen.json"), file).unwrap();
        hired(&s, "p", "sous", Some("01old")).unwrap();
        let on = |host: &str, account: &str| {
            let mut st = crate::bridge::parse_status(&format!(
                r#"{{"agents":[{{"name":"sous","role":"sous","lead_cutover":{{"account":{account},"moving":false}}}}]}}"#
            ))
            .unwrap();
            stamp_in(&s, &project("p", host), &mut st, s.dir()).unwrap();
            st.agents.remove(0).account
        };
        assert_eq!(on("local", r#""work""#), Some("01work".into()));
        // Null is the usual login, whatever Yoke recorded.
        assert_eq!(on("local", "null"), None);
        // Another Mac's lead keeps its own kitchen's name for the account.
        assert_eq!(on("mini", r#""work""#), Some("work".into()));
    }

    #[test]
    fn a_cook_hired_on_an_account_carries_it_and_others_carry_none() {
        let (_d, s) = store();
        hired(&s, "p", "eng1", Some("01work")).unwrap();
        assert_eq!(
            accounts(&s, "p", &["sous", "eng1"]),
            [None, Some("01work".into())]
        );
        // Per project: the same cook name elsewhere is another cook.
        assert_eq!(accounts(&s, "q", &["eng1"]), [None]);
        // A restart reads the same file.
        assert_eq!(
            accounts(&Store::new(s.dir().to_path_buf()), "p", &["eng1"]),
            [Some("01work".into())]
        );
    }

    #[test]
    fn hiring_again_on_the_usual_login_or_retiring_forgets_the_account() {
        let (_d, s) = store();
        hired(&s, "p", "eng1", Some("01work")).unwrap();
        hired(&s, "p", "eng1", None).unwrap();
        assert_eq!(accounts(&s, "p", &["eng1"]), [None]);

        hired(&s, "p", "eng2", Some("01work")).unwrap();
        retired(&s, "p", "eng2").unwrap();
        assert_eq!(accounts(&s, "p", &["eng2"]), [None]);
        // Nothing left: no empty project entries linger in the file.
        assert!(load(&s).unwrap().is_empty());
    }

    #[test]
    fn a_removed_project_forgets_its_cooks_accounts() {
        let (_d, s) = store();
        hired(&s, "p", "eng1", Some("01work")).unwrap();
        hired(&s, "q", "eng1", Some("01home")).unwrap();
        forget_project(&s, "p").unwrap();
        assert_eq!(accounts(&s, "p", &["eng1"]), [None]);
        assert_eq!(accounts(&s, "q", &["eng1"]), [Some("01home".into())]);
    }
}
