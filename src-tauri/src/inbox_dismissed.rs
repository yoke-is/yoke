//! What the host dismissed from their Inbox, kept on this Mac. Dismissing hides an item there and
//! does nothing else: no task, message or request changes. The window decides whether an item still
//! asks what it asked when it was dismissed (`src/inboxDismissLogic.ts`); this file keeps the
//! choices, and a log of who made each one and when.
use crate::{
    bridge::{BridgeError, KitchenBridge, Result},
    store,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const MAX_KEY: usize = 1_000;
const MAX_TITLE: usize = 400;
/// The newest dismissals and log lines kept, so the file stays small.
const MAX_ITEMS: usize = 5_000;
const MAX_CHANGES: usize = 5_000;

/// One dismissed item: which it is, what it asked then (none when that hadn't been read yet), and
/// what to call it: its kind and project, never what someone wrote.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dismissed {
    pub key: String,
    #[serde(default)]
    pub ask: Option<String>,
    pub at: u64,
    pub title: String,
}

/// An item as the window names it when it dismisses one or puts it back.
#[derive(Clone, Debug, Deserialize)]
pub struct Item {
    pub key: String,
    #[serde(default)]
    pub ask: Option<String>,
    pub title: String,
}

/// A dismissal that is over, by its item and when it was made: one made since stays. With `ask`, it
/// goes on for that much of what it was made for, the rest having stopped.
#[derive(Clone, Debug, Deserialize)]
pub struct Over {
    pub key: String,
    pub at: u64,
    #[serde(default)]
    pub ask: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    items: BTreeMap<String, Dismissed>,
    changes: Vec<Change>,
}

#[derive(Serialize, Deserialize)]
struct Change {
    key: String,
    title: String,
    dismissed: bool,
    at: u64,
    who: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

/// Who a change Yoke made on its own is recorded as, and why it made it.
const YOKE: &str = "Yoke";
const OVER: &str = "It stopped waiting, or asks something new.";

fn path(bridge: &KitchenBridge) -> std::path::PathBuf {
    bridge.store().dir().join("inbox-dismissed.json")
}

fn write(bridge: &KitchenBridge, saved: &mut Saved) -> Result<()> {
    while saved.items.len() > MAX_ITEMS {
        let Some(oldest) = saved.items.values().min_by_key(|d| d.at) else {
            break;
        };
        let key = oldest.key.clone();
        saved.items.remove(&key);
    }
    let old = saved.changes.len().saturating_sub(MAX_CHANGES);
    saved.changes.drain(..old);
    Ok(store::write_json(&path(bridge), saved)?)
}

/// Drop what was kept about a removed project's items, the log included. The window's keys name
/// the project second (`itemKey` in `src/inboxDismissLogic.ts`).
pub fn forget_project(bridge: &KitchenBridge, project: &str) -> Result<()> {
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    let before = saved.items.len() + saved.changes.len();
    let theirs = |key: &str| key.split('|').nth(1) == Some(project);
    saved.items.retain(|key, _| !theirs(key));
    saved.changes.retain(|c| !theirs(&c.key));
    if saved.items.len() + saved.changes.len() != before {
        write(bridge, &mut saved)?;
    }
    Ok(())
}

fn load(bridge: &KitchenBridge) -> Result<Saved> {
    Ok(store::read_json(&path(bridge))?.unwrap_or_default())
}

pub fn read(bridge: &KitchenBridge) -> Result<Vec<Dismissed>> {
    Ok(load(bridge)?.items.into_values().collect())
}

/// Dismiss items, or put them back, all in one save. A save that fails is logged, since the window
/// only says it wasn't saved.
pub fn set(bridge: &KitchenBridge, items: Vec<Item>, dismissed: bool) -> Result<Vec<Dismissed>> {
    let saved = save(bridge, items, dismissed);
    if let Err(error) = &saved {
        crate::report::record(&format!(
            "yoke: {} Inbox items wasn't saved: {error}",
            if dismissed {
                "Dismissing"
            } else {
                "Putting back"
            }
        ));
    }
    saved
}

fn save(bridge: &KitchenBridge, items: Vec<Item>, dismissed: bool) -> Result<Vec<Dismissed>> {
    let bad = |i: &Item| i.key.trim().is_empty() || i.key.chars().count() > MAX_KEY;
    if items.iter().any(bad) {
        return Err(BridgeError::Invalid(
            "That Inbox item can't be dismissed.".into(),
        ));
    }
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    let at = crate::chat::now_ms();
    let who = bridge.host_author().name;
    let mut changed = false;
    for Item { key, ask, title } in items {
        let title: String = title.chars().take(MAX_TITLE).collect();
        if dismissed {
            let next = Dismissed {
                key: key.clone(),
                ask,
                at,
                title: title.clone(),
            };
            saved.items.insert(key.clone(), next);
        } else if saved.items.remove(&key).is_none() {
            continue;
        }
        changed = true;
        saved.changes.push(Change {
            key,
            title,
            dismissed,
            at,
            who: who.clone(),
            reason: None,
        });
    }
    if changed {
        write(bridge, &mut saved)?;
    }
    Ok(saved.items.into_values().collect())
}

/// Forget dismissals whose item stopped waiting or asks something new, so it shows if it asks again.
pub fn end(bridge: &KitchenBridge, over: Vec<Over>) -> Result<Vec<Dismissed>> {
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    let now = crate::chat::now_ms();
    let mut changed = false;
    for Over { key, at, ask } in over {
        let Some(d) = saved.items.get_mut(&key).filter(|d| d.at == at) else {
            continue;
        };
        changed = true;
        if ask.is_some() {
            d.ask = ask;
            continue;
        }
        if let Some(d) = saved.items.remove(&key) {
            saved.changes.push(Change {
                key,
                title: d.title,
                dismissed: false,
                at: now,
                who: YOKE.into(),
                reason: Some(OVER.into()),
            });
        }
    }
    if changed {
        write(bridge, &mut saved)?;
    }
    Ok(saved.items.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    fn item(key: &str, ask: Option<&str>) -> Item {
        Item {
            key: key.into(),
            ask: ask.map(Into::into),
            title: "Approve the release".into(),
        }
    }
    fn log(rig: &Rig) -> Vec<(String, bool, String)> {
        load(&rig.bridge)
            .unwrap()
            .changes
            .into_iter()
            .map(|c| (c.key, c.dismissed, c.who))
            .collect()
    }

    #[test]
    fn a_dismissed_item_is_read_back_from_disk_put_back_and_logged_each_time() {
        let rig = Rig::new();
        assert!(read(&rig.bridge).unwrap().is_empty());
        set(&rig.bridge, vec![item("task|p|t-1", Some("a"))], true).unwrap();
        let kept = read(&rig.bridge).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(
            (kept[0].key.as_str(), kept[0].ask.as_deref()),
            ("task|p|t-1", Some("a"))
        );
        assert!(kept[0].at > 0);
        assert!(set(&rig.bridge, vec![item("task|p|t-1", None)], false)
            .unwrap()
            .is_empty());
        assert!(read(&rig.bridge).unwrap().is_empty());
        // Putting back what isn't dismissed changes nothing, so nothing is logged.
        set(&rig.bridge, vec![item("task|p|t-1", None)], false).unwrap();
        let who = rig.bridge.host_author().name;
        assert_eq!(
            log(&rig),
            [
                ("task|p|t-1".to_string(), true, who.clone()),
                ("task|p|t-1".to_string(), false, who)
            ]
        );
    }

    #[test]
    fn a_dismissal_that_is_over_is_forgotten_unless_it_was_made_again_since() {
        let rig = Rig::new();
        let at = set(&rig.bridge, vec![item("a", None)], true).unwrap()[0].at;
        let over = |at| {
            vec![Over {
                key: "a".into(),
                at,
                ask: None,
            }]
        };
        assert_eq!(end(&rig.bridge, over(at + 1)).unwrap().len(), 1);
        assert_eq!(log(&rig).len(), 1);
        assert!(end(&rig.bridge, over(at)).unwrap().is_empty());
        assert_eq!(log(&rig)[1], ("a".to_string(), false, YOKE.to_string()));
    }

    #[test]
    fn a_file_that_cant_be_read_is_an_error_and_is_left_as_it_is() {
        let rig = Rig::new();
        let file = path(&rig.bridge);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "not json").unwrap();
        assert!(read(&rig.bridge).is_err());
        assert!(set(&rig.bridge, vec![item("a", None)], true).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "not json");
    }

    #[test]
    fn a_dismissal_cut_down_to_what_still_holds_stays_and_only_the_one_it_was_worked_out_for() {
        let rig = Rig::new();
        let kept = set(
            &rig.bridge,
            vec![item("project|p", Some("task:a task:b"))],
            true,
        )
        .unwrap();
        let cut = |at| {
            let over = Over {
                key: "project|p".into(),
                at,
                ask: Some("task:b".into()),
            };
            end(&rig.bridge, vec![over]).unwrap();
            read(&rig.bridge).unwrap()[0].ask.clone()
        };
        assert_eq!(cut(kept[0].at + 1).as_deref(), Some("task:a task:b"));
        assert_eq!(cut(kept[0].at).as_deref(), Some("task:b"));
        assert_eq!(log(&rig).len(), 1, "nothing was put back");
    }

    #[test]
    fn a_removed_projects_items_and_log_lines_go_and_the_others_stay() {
        let rig = Rig::new();
        for key in ["dm|p|u-1", "task|p|t-1", "task|p2|p", "project|p2"] {
            set(&rig.bridge, vec![item(key, None)], true).unwrap();
        }
        forget_project(&rig.bridge, "p").unwrap();
        let kept: Vec<_> = read(&rig.bridge)
            .unwrap()
            .into_iter()
            .map(|d| d.key)
            .collect();
        assert_eq!(kept, ["project|p2", "task|p2|p"]);
        let logged: Vec<_> = log(&rig).into_iter().map(|(key, _, _)| key).collect();
        assert_eq!(logged, ["task|p2|p", "project|p2"]);
    }

    #[test]
    fn only_the_newest_dismissals_and_log_lines_are_kept() {
        let rig = Rig::new();
        let mut saved = Saved::default();
        for n in 0..MAX_ITEMS as u64 {
            let key = format!("msg|p|{n}");
            saved.items.insert(
                key.clone(),
                Dismissed {
                    key,
                    ask: None,
                    at: n + 1,
                    title: String::new(),
                },
            );
        }
        for at in 0..MAX_CHANGES as u64 {
            saved.changes.push(Change {
                key: format!("old {at}"),
                title: String::new(),
                dismissed: true,
                at,
                who: String::new(),
                reason: None,
            });
        }
        write(&rig.bridge, &mut saved).unwrap();
        assert_eq!(read(&rig.bridge).unwrap().len(), MAX_ITEMS);
        let kept = set(&rig.bridge, vec![item("new", None)], true).unwrap();
        assert_eq!(kept.len(), MAX_ITEMS);
        assert!(kept.iter().any(|d| d.key == "new"));
        assert!(!kept.iter().any(|d| d.key == "msg|p|0"));
        let log = log(&rig);
        assert_eq!((log.len(), log[0].0.as_str()), (MAX_CHANGES, "old 1"));
        assert_eq!(log[MAX_CHANGES - 1].0, "new");
    }

    #[test]
    fn several_are_dismissed_and_put_back_together_and_each_is_logged() {
        let rig = Rig::new();
        let both = || vec![item("a", None), item("b", Some("x"))];
        assert_eq!(set(&rig.bridge, both(), true).unwrap().len(), 2);
        assert!(set(&rig.bridge, both(), false).unwrap().is_empty());
        let logged: Vec<_> = log(&rig)
            .into_iter()
            .map(|(key, on, _)| (key, on))
            .collect();
        let line = |key: &str, on| (key.to_string(), on);
        assert_eq!(
            logged,
            [
                line("a", true),
                line("b", true),
                line("a", false),
                line("b", false)
            ]
        );
    }

    #[test]
    fn an_item_with_no_key_is_refused_with_those_beside_it() {
        let rig = Rig::new();
        assert!(set(&rig.bridge, vec![item("a", None), item(" ", None)], true).is_err());
        assert!(!path(&rig.bridge).exists());
    }
}
