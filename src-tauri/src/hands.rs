//! Human-only work, kept locally as one reversible checklist across projects.
use crate::{
    bridge::{BridgeError, KitchenBridge, Result},
    store,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Need {
    pub title: String,
    pub steps: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Item {
    pub id: String,
    pub project: String,
    pub source: String,
    pub need: Need,
    pub done: bool,
    pub active: bool,
}
#[derive(Default, Serialize, Deserialize)]
struct Saved {
    items: BTreeMap<String, Item>,
    last_shown: Option<String>,
    #[serde(default)]
    problem: Option<String>,
    changes: Vec<Change>,
}
#[derive(Serialize, Deserialize)]
struct Change {
    id: String,
    done: bool,
    at: u64,
    who: String,
}
#[derive(Serialize)]
pub struct Snapshot {
    pub items: Vec<Item>,
    pub last_shown: Option<String>,
    pub problem: Option<String>,
}
fn path(bridge: &KitchenBridge) -> std::path::PathBuf {
    bridge.store().dir().join("hands.json")
}
fn load(bridge: &KitchenBridge) -> Result<Saved> {
    Ok(store::read_json(&path(bridge))?.unwrap_or_default())
}
fn snapshot(saved: Saved) -> Snapshot {
    Snapshot {
        items: saved.items.into_values().collect(),
        last_shown: saved.last_shown,
        problem: saved.problem,
    }
}
pub fn read(bridge: &KitchenBridge) -> Result<Snapshot> {
    Ok(snapshot(load(bridge)?))
}

pub(crate) fn collect(
    bridge: &KitchenBridge,
    id: &str,
    project: &str,
    source: &str,
    need: Need,
) -> Result<()> {
    if need.title.trim().is_empty()
        || need.steps.is_empty()
        || need.steps.iter().any(|s| s.trim().is_empty())
    {
        return Err(BridgeError::Invalid(
            "A checklist item needs a title and exact steps.".into(),
        ));
    }
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    if saved.items.contains_key(id) {
        return Ok(());
    }
    let handled = saved.items.values().any(|i| {
        i.project == project && i.source == source && i.active && i.need == need && i.done
    });
    for item in saved
        .items
        .values_mut()
        .filter(|i| i.project == project && i.source == source)
    {
        item.active = false;
    }
    saved.items.insert(
        id.into(),
        Item {
            id: id.into(),
            project: project.into(),
            source: source.into(),
            need,
            done: handled,
            active: true,
        },
    );
    store::write_json(&path(bridge), &saved)?;
    Ok(())
}
pub fn set_done(bridge: &KitchenBridge, id: &str, done: bool) -> Result<Snapshot> {
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    let item = saved.items.get_mut(id).ok_or_else(|| {
        BridgeError::Invalid("That checklist item is no longer available.".into())
    })?;
    if item.done != done {
        item.done = done;
        saved.changes.push(Change {
            id: id.into(),
            done,
            at: crate::chat::now_ms(),
            who: bridge.host_author().name,
        });
        store::write_json(&path(bridge), &saved)?;
    }
    Ok(snapshot(saved))
}
pub fn seen(bridge: &KitchenBridge, day: &str) -> Result<Snapshot> {
    if day.len() != 10
        || !day.bytes().enumerate().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == b'-'
            } else {
                c.is_ascii_digit()
            }
        })
    {
        return Err(BridgeError::Invalid(
            "The checklist date is unavailable.".into(),
        ));
    }
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    saved.last_shown = Some(day.into());
    store::write_json(&path(bridge), &saved)?;
    Ok(snapshot(saved))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn collection_is_durable_deduplicated_and_completion_is_reversible() {
        let rig = crate::bridge::tests::Rig::new();
        let need = Need {
            title: "Sign in".into(),
            steps: vec!["Open Accounts and finish sign-in in your browser.".into()],
        };
        collect(&rig.bridge, "one", "p", "source", need.clone()).unwrap();
        collect(&rig.bridge, "one", "p", "source", need).unwrap();
        assert_eq!(read(&rig.bridge).unwrap().items.len(), 1);
        assert!(set_done(&rig.bridge, "one", true).unwrap().items[0].done);
        assert!(!set_done(&rig.bridge, "one", false).unwrap().items[0].done);
        seen(&rig.bridge, "2026-12-16").unwrap();
        assert_eq!(
            read(&rig.bridge).unwrap().last_shown.as_deref(),
            Some("2026-12-16")
        );
        let saved: Saved = store::read_json(&path(&rig.bridge)).unwrap().unwrap();
        assert_eq!(saved.changes.len(), 2);
    }
    #[test]
    fn incomplete_items_and_unknown_completions_do_not_invent_work() {
        let rig = crate::bridge::tests::Rig::new();
        assert!(collect(
            &rig.bridge,
            "x",
            "p",
            "s",
            Need {
                title: "Ask".into(),
                steps: vec![]
            }
        )
        .is_err());
        assert!(set_done(&rig.bridge, "missing", true).is_err());
        assert!(read(&rig.bridge).unwrap().items.is_empty());
    }
}

/// Labelled tasks are candidates, not proof that a person must act. Their latest
/// instructions pass through the same policy review as a reply before collection.
pub(crate) fn sync_tasks(bridge: &KitchenBridge, allowed: &impl Fn() -> bool) -> Result<()> {
    sync_tasks_at(bridge, allowed, std::time::Instant::now())
}
fn sync_tasks_at(
    bridge: &KitchenBridge,
    allowed: &impl Fn() -> bool,
    now: std::time::Instant,
) -> Result<()> {
    use std::{
        collections::BTreeSet,
        sync::{Mutex, OnceLock},
        time::{Duration, Instant},
    };
    if !allowed() || crate::remote_recovery::running(bridge).is_err() {
        return Ok(());
    }
    if bridge.config().no_reply_review || bridge.config().no_ai_enabled {
        let _lock = bridge.store().lock();
        let mut saved = load(bridge)?;
        if saved.problem.take().is_some() {
            store::write_json(&path(bridge), &saved)?;
        }
        return Ok(());
    }
    static CHECKED: OnceLock<Mutex<BTreeMap<std::path::PathBuf, Instant>>> = OnceLock::new();
    let mut checked = CHECKED
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    static SCANNING: Mutex<()> = Mutex::new(());
    let _scan = match SCANNING.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::WouldBlock) => return Ok(()),
        Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
    };
    if checked
        .get(&path(bridge))
        .is_some_and(|last| now.duration_since(*last) < Duration::from_secs(60))
    {
        return Ok(());
    }
    checked.insert(path(bridge), now);
    drop(checked);
    let threads = crate::chat::Threads::new(bridge.store().dir());
    let policy = crate::risk::for_ticket(bridge.store().dir())
        .map_err(BridgeError::Invalid)?
        .preamble();
    let mut incomplete = false;
    for project in bridge.store().load_projects()?.unwrap_or_default() {
        if !allowed() || crate::remote_recovery::running(bridge).is_err() {
            return Ok(());
        }
        let tasks = match crate::beads::list(bridge, &project) {
            Ok(tasks) => tasks,
            Err(_) => {
                incomplete = true;
                continue;
            }
        };
        let mut wanted = BTreeSet::new();
        let mut unknown = BTreeSet::new();
        for task in tasks.into_iter().filter(|b| {
            b.status != "closed"
                && b.issue_type != "epic"
                && b.labels.iter().any(|l| l == "needs-you")
        }) {
            if !allowed() || crate::remote_recovery::running(bridge).is_err() {
                return Ok(());
            }
            let source = format!("task/{}/{}", project.id, task.id);
            let detail = match crate::beads::show(bridge, &project, &task.id) {
                Ok(detail) => detail,
                Err(_) => {
                    incomplete = true;
                    unknown.insert(source);
                    continue;
                }
            };
            let candidate = serde_json::json!({"title":detail.bead.title,"description":detail.bead.description,"updated_at":detail.bead.updated_at,"comments":detail.comments}).to_string();
            wanted.insert(crate::reply_review::key(
                &project.id,
                &source,
                &candidate,
                &policy,
            ));
            let reviewed =
                crate::reply_review::reviewed_text(bridge, &threads, &project, &source, &candidate);
            let hash = crate::reply_review::key(&project.id, &source, &candidate, &policy);
            if reviewed.is_err() || !crate::reply_review::settled(bridge, &hash)? {
                incomplete = true;
                unknown.insert(source);
            }
        }
        let _lock = bridge.store().lock();
        let mut saved = load(bridge)?;
        for item in saved
            .items
            .values_mut()
            .filter(|i| i.project == project.id && i.source.starts_with("task/"))
        {
            item.active = wanted.contains(&item.id) || unknown.contains(&item.source);
        }
        store::write_json(&path(bridge), &saved)?;
    }
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    saved.problem =
        incomplete.then(|| "Some tasks are still being reviewed or couldn't be checked.".into());
    store::write_json(&path(bridge), &saved)?;
    Ok(())
}

#[cfg(test)]
mod task_intake_tests {
    use super::*;
    use std::{
        fs,
        time::{Duration, Instant},
    };
    #[test]
    fn hands_task_intake_skips_disabled_review_or_ai() {
        for ai_off in [false, true] {
            let rig = crate::bridge::tests::Rig::new();
            rig.project("box", "chef", "/");
            if ai_off {
                rig.review_replies();
                rig.bridge.set_ai_enabled(false).unwrap();
            }
            let mut saved = load(&rig.bridge).unwrap();
            saved.problem =
                Some("Some tasks are still being reviewed or couldn't be checked.".into());
            store::write_json(&path(&rig.bridge), &saved).unwrap();
            let now = Instant::now();
            for seconds in [0, 61, 122] {
                sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(seconds)).unwrap();
                assert!(read(&rig.bridge).unwrap().problem.is_none());
            }
            assert!(
                rig.calls().is_empty(),
                "disabled review must not inspect tasks"
            );
        }
    }

    #[test]
    fn a_task_label_waits_for_policy_review_and_resolved_tasks_leave_the_list() {
        let rig = crate::bridge::tests::Rig::new();
        rig.review_replies();
        rig.project("box", "chef", "/");
        let task = serde_json::json!({"id":"yoke-human","title":"Finish sign-in","description":"A browser sign-in is required.","status":"blocked","issue_type":"task","labels":["needs-you"],"updated_at":"2026-12-16T00:00:00Z"});
        let dump = serde_json::json!([task]).to_string();
        fs::write(rig.dir.path().join("list.json"), &dump).unwrap();
        fs::write(rig.dir.path().join("bead.json"), &dump).unwrap();
        let kitchen = rig.dir.path().join("kitchen");
        let program = fs::read_to_string(&kitchen).unwrap().replacen("case \"$1\" in\n", "case \"$1\" in\n  show) cat \"$(dirname \"$0\")/bead.json\" ;;\n  comments) echo '[{\"author\":\"cook\",\"text\":\"Unblock: Open Accounts and finish browser sign-in.\"}]' ;;\n", 1);
        fs::write(kitchen, program).unwrap();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        assert!(
            read(&rig.bridge).unwrap().items.is_empty(),
            "a label alone is not a reviewed human request"
        );
        let file = fs::read_dir(rig.bridge.store().dir().join("reply-reviews"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let meta: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
        let replies = rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(replies.join(format!("{}.md", meta["id"].as_str().unwrap())), serde_json::json!({"review_id":meta["id"],"candidate_hash":file.file_stem().unwrap().to_str().unwrap(),"allow":true,"reason":"human-only","human_only":{"title":"Finish sign-in","steps":["Open Accounts and finish browser sign-in."]}}).to_string()).unwrap();
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        let snapshot = read(&rig.bridge).unwrap();
        assert_eq!(snapshot.items.len(), 1);
        assert!(snapshot.items[0].active);
        assert_eq!(
            snapshot.items[0].need.steps,
            ["Open Accounts and finish browser sign-in."]
        );
        fs::write(rig.dir.path().join("list.json"), "[]").unwrap();
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(122)).unwrap();
        assert!(!read(&rig.bridge).unwrap().items[0].active);
    }
}
