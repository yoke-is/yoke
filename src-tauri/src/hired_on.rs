//! Which saved account each cook was hired on, kept in Yoke's `hired-on.json`.
//! Yoke records a cook's account when Add agent hires it. Kitchen reports the
//! effective lead account itself when it supports targeted cutover.

use crate::bridge::{KitchenStatus, Result};
use crate::store::{read_json, write_json, Store};
use std::collections::BTreeMap;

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

/// Give every agent in `st` the saved account it was hired on, if any.
pub fn stamp(store: &Store, project: &str, st: &mut KitchenStatus) -> Result<()> {
    let all = load(store)?;
    let cooks = all.get(project);
    for a in &mut st.agents {
        a.account = match a.lead_cutover() {
            Some(lead) => lead.account.clone(),
            None => cooks.and_then(|c| c.get(&a.name)).cloned(),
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

    fn status(names: &[&str]) -> KitchenStatus {
        KitchenStatus {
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

    fn accounts(store: &Store, project: &str, names: &[&str]) -> Vec<Option<String>> {
        let mut st = status(names);
        stamp(store, project, &mut st).unwrap();
        st.agents.into_iter().map(|a| a.account).collect()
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
