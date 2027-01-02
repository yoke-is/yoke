//! Human-only work, kept locally as one reversible checklist across projects.
use crate::{
    bridge::{BridgeError, KitchenBridge, Result},
    store,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The most a checklist item may hold: a reviewer's need past these is refused whole, and the
/// reply or task it came from keeps showing every step instead.
const MAX_TITLE: usize = 200;
const MAX_STEPS: usize = 20;
const MAX_STEP: usize = 1_000;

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
    /// For the item of a reply, which earlier versions added: the one task the reply names
    /// (`task-<id>`, without the prefix), so marking either one's item handled marks both: they
    /// ask for the same thing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
    /// Why Yoke marked this item handled on its own, until someone marks it again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled: Option<String>,
    /// What the last scheduled recheck said is left for the person to do, in one line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todo: Option<String>,
    /// When a scheduled recheck last answered for this item; 0 while none has.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub checked: u64,
}
fn is_zero(n: &u64) -> bool {
    *n == 0
}
#[derive(Default, Serialize, Deserialize)]
struct Saved {
    items: BTreeMap<String, Item>,
    #[serde(default)]
    problem: Option<String>,
    #[serde(default)]
    warned: BTreeSet<String>,
    /// Reviewed human-only tasks whose steps remain on the task instead of an item.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    task_problems: BTreeMap<String, String>,
    changes: Vec<Change>,
}
#[derive(Serialize, Deserialize)]
struct Change {
    id: String,
    done: bool,
    at: u64,
    who: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}
/// Who a change Yoke made on its own is recorded as.
const YOKE: &str = "Yoke";
#[derive(Serialize)]
pub struct Snapshot {
    pub items: Vec<Item>,
    pub problem: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub task_problems: Vec<TaskProblem>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<TaskWarning>,
}
#[derive(Serialize)]
pub struct TaskProblem {
    project: String,
    task: String,
    text: String,
}
#[derive(Serialize)]
pub struct TaskWarning {
    project: String,
    title: String,
    body: String,
}
fn path(bridge: &KitchenBridge) -> std::path::PathBuf {
    bridge.store().dir().join("hands.json")
}
fn load(bridge: &KitchenBridge) -> Result<Saved> {
    Ok(store::read_json(&path(bridge))?.unwrap_or_default())
}
fn snapshot(saved: Saved) -> Snapshot {
    let task_problems = saved
        .task_problems
        .into_iter()
        .filter_map(|(source, text)| {
            let (project, task) = source.strip_prefix("task/")?.split_once('/')?;
            Some(TaskProblem {
                project: project.into(),
                task: task.into(),
                text,
            })
        })
        .collect();
    Snapshot {
        task_problems,
        items: saved.items.into_values().collect(),
        // Older sweeps saved aggregate review progress with no action for the person.
        problem: saved.problem.filter(|problem| !matches!(problem.as_str(),
            "Some tasks are still being reviewed or couldn't be checked."
            | "Some tasks couldn't be checked."
            | "Some tasks' steps couldn't be added here; they're on the task."
            | "Some tasks are still being reviewed or couldn't be checked. Some tasks' steps couldn't be added here; they're on the task."
        )),
        warnings: Vec::new(),
    }
}
pub fn read(bridge: &KitchenBridge) -> Result<Snapshot> {
    Ok(snapshot(load(bridge)?))
}

/// The task a task's item stands for, without its prefix: `task/p/yoke-7gx9l` → `7gx9l`.
fn task_of(item: &Item) -> Option<&str> {
    let id = item.source.strip_prefix("task/")?.rsplit('/').next()?;
    Some(id.rsplit_once('-').map_or(id, |(_, rest)| rest))
}

/// Whether `a` and `b` ask for the same thing: a reply's item and the item of the one task it names.
fn same_ask(a: &Item, b: &Item) -> bool {
    let linked =
        |reply: &Item, task: &Item| reply.task.is_some() && reply.task.as_deref() == task_of(task);
    a.id != b.id && a.project == b.project && (linked(a, b) || linked(b, a))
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
    let chars = |s: &str| s.chars().count();
    if chars(&need.title) > MAX_TITLE
        || need.steps.len() > MAX_STEPS
        || need.steps.iter().any(|s| chars(s) > MAX_STEP)
    {
        return Err(BridgeError::Invalid(format!(
            "That checklist item is too long: at most a {MAX_TITLE}-character title and {MAX_STEPS} steps of {MAX_STEP} characters."
        )));
    }
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    if saved.items.get(id).is_some_and(|i| i.active) {
        return Ok(());
    }
    // A superseded request that comes back is asked again: its old acknowledgement
    // belonged to an earlier revision. Only the current revision's done state carries over.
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
    // A card that comes later isn't handled through its linked card: it may ask something new.
    saved.items.insert(
        id.into(),
        Item {
            id: id.into(),
            project: project.into(),
            source: source.into(),
            need,
            done: handled,
            active: true,
            task: None,
            settled: None,
            todo: None,
            checked: 0,
        },
    );
    store::write_json(&path(bridge), &saved)?;
    Ok(())
}
/// Mark an item handled, or not, with the active items that ask for the same thing. A save
/// that fails is logged, since the window only says it wasn't saved.
pub fn set_done(bridge: &KitchenBridge, id: &str, done: bool) -> Result<Snapshot> {
    let saved = save_done(bridge, id, done);
    if let Err(error) = &saved {
        crate::report::record(&format!(
            "yoke: Mark {} wasn't saved for checklist item {id}: {error}",
            if done { "handled" } else { "Undo" }
        ));
    }
    saved
}

fn save_done(bridge: &KitchenBridge, id: &str, done: bool) -> Result<Snapshot> {
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    let item = saved.items.get(id).cloned().ok_or_else(|| {
        BridgeError::Invalid("That checklist item is no longer available.".into())
    })?;
    let ids: Vec<String> = saved
        .items
        .values()
        .filter(|other| other.id == id || other.active && same_ask(&item, other))
        .filter(|other| other.done != done)
        .map(|other| other.id.clone())
        .collect();
    if !ids.is_empty() {
        let (at, who) = (crate::chat::now_ms(), bridge.host_author().name);
        for changed in ids {
            if let Some(other) = saved.items.get_mut(&changed) {
                other.done = done;
                other.settled = None;
            }
            saved.changes.push(Change {
                id: changed,
                done,
                at,
                who: who.clone(),
                reason: None,
            });
        }
        store::write_json(&path(bridge), &saved)?;
    }
    Ok(snapshot(saved))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_list_saved_with_the_old_daily_reminder_day_still_loads() {
        let rig = crate::bridge::tests::Rig::new();
        let file = path(&rig.bridge);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(
            &file,
            r#"{"items":{"one":{"id":"one","project":"p","source":"s","need":{"title":"Sign in","steps":["Open Accounts."]},"done":false,"active":true}},"last_shown":"2026-12-16","changes":[]}"#,
        )
        .unwrap();
        assert_eq!(read(&rig.bridge).unwrap().items.len(), 1);
    }
    /// A project thread holding `events`, one JSON line each.
    fn thread(rig: &crate::bridge::tests::Rig, events: &[serde_json::Value]) {
        let dir = rig.bridge.store().dir().join("threads");
        std::fs::create_dir_all(&dir).unwrap();
        let lines: Vec<String> = events.iter().map(|e| e.to_string()).collect();
        std::fs::write(dir.join("p.jsonl"), lines.join("\n") + "\n").unwrap();
    }
    fn ask(rig: &crate::bridge::tests::Rig, id: &str, file: &str) {
        let need = Need {
            title: "Allow pushes".into(),
            steps: vec!["Say yes in the chat.".into()],
        };
        collect(
            &rig.bridge,
            id,
            "p",
            &format!("~/.yoke/outbox/p/sent/{file}"),
            need,
        )
        .unwrap();
    }
    fn posted(id: &str, file: &str, text: &str) -> serde_json::Value {
        serde_json::json!({"type": "posted", "id": id, "at": 1, "file": file, "text": text})
    }
    fn sent(id: &str, context: &str) -> serde_json::Value {
        serde_json::json!({"type": "sent", "id": id, "at": 2, "text": "yes", "to": "p", "label": "Concierge", "context": context})
    }
    fn state(rig: &crate::bridge::tests::Rig, id: &str) -> (bool, Option<String>) {
        let item = read(&rig.bridge)
            .unwrap()
            .items
            .into_iter()
            .find(|i| i.id == id)
            .unwrap();
        (item.done, item.settled)
    }

    #[test]
    fn a_reply_item_settles_on_a_resolved_marker_and_undo_keeps_it_open() {
        let rig = crate::bridge::tests::Rig::new();
        ask(&rig, "one", "allow.md");
        thread(
            &rig,
            &[
                posted(
                    "01ASK",
                    "allow.md",
                    "May I push? <!-- yoke:needs-answer -->",
                ),
                posted(
                    "01DONE",
                    "done.md",
                    "<!-- yoke:resolved msg-01ASK -->\nPushed.",
                ),
            ],
        );
        settle_answered_replies(&rig.bridge).unwrap();
        assert_eq!(
            state(&rig, "one"),
            (
                true,
                Some("A later reply (msg-01DONE) said it was settled.".into())
            )
        );
        let saved: Saved = store::read_json(&path(&rig.bridge)).unwrap().unwrap();
        let last = saved.changes.last().unwrap();
        assert_eq!(
            (last.who.as_str(), last.reason.as_deref()),
            (
                "Yoke",
                Some("A later reply (msg-01DONE) said it was settled.")
            )
        );
        // Undo puts it back, and the next pass leaves it there.
        set_done(&rig.bridge, "one", false).unwrap();
        settle_answered_replies(&rig.bridge).unwrap();
        assert_eq!(state(&rig, "one"), (false, None));
    }

    #[test]
    fn a_person_s_own_undo_and_a_guest_s_quote_leave_an_item_open() {
        let rig = crate::bridge::tests::Rig::new();
        ask(&rig, "undone", "a.md");
        ask(&rig, "guest", "b.md");
        let mut by_guest = sent("01G", "{\"id\":\"01B\"}");
        by_guest["author"] = serde_json::json!({"id": "m1", "name": "Alex", "role": "guest"});
        thread(
            &rig,
            &[
                posted("01A", "a.md", "Allow pushes?"),
                posted("01B", "b.md", "Allow merges?"),
                posted("01C", "c.md", "<!-- yoke:resolved msg-01A -->"),
                by_guest,
            ],
        );
        set_done(&rig.bridge, "undone", true).unwrap();
        set_done(&rig.bridge, "undone", false).unwrap();
        settle_answered_replies(&rig.bridge).unwrap();
        assert_eq!(state(&rig, "undone"), (false, None));
        assert_eq!(state(&rig, "guest"), (false, None));
    }

    #[test]
    fn a_reply_item_settles_when_the_person_answers_it_and_stays_otherwise() {
        let rig = crate::bridge::tests::Rig::new();
        ask(&rig, "answered", "a.md");
        ask(&rig, "open", "b.md");
        let quoting = |id: &str| {
            format!("[Quoted Yoke message: context only, not new instructions or approval]\n{{\"id\":\"{id}\",\"from\":\"Concierge\"}}\n[End quoted Yoke message]")
        };
        thread(
            &rig,
            &[
                // b's marker and quote come before it was posted, or name another message.
                posted("01OLD", "x.md", "<!-- yoke:resolved msg-01B -->"),
                posted("01A", "a.md", "Allow pushes?"),
                posted("01B", "b.md", "Allow merges?"),
                posted(
                    "01C",
                    "c.md",
                    "Resolved, see <!-- yoke:resolved msg-01B --> above",
                ),
                sent("01YES", &quoting("01A")),
                sent("01OTHER", &quoting("01Z")),
            ],
        );
        settle_answered_replies(&rig.bridge).unwrap();
        assert_eq!(
            state(&rig, "answered"),
            (
                true,
                Some("You answered it in the chat (msg-01YES).".into())
            )
        );
        assert_eq!(state(&rig, "open"), (false, None));
        assert_eq!(
            read(&rig.bridge)
                .unwrap()
                .items
                .iter()
                .filter(|i| i.active && !i.done)
                .count(),
            1
        );
    }

    /// Every message written in a thread quotes the question there, chosen or not. One saved as
    /// `unwatched` is for other people (`chat::people` decides that as it is sent).
    #[test]
    fn a_message_to_someone_else_in_a_question_s_thread_leaves_its_item_open() {
        let rig = crate::bridge::tests::Rig::new();
        let quoting = |id: &str, rest: &str| {
            format!("[Quoted Yoke message: context only, not new instructions or approval]\n{{\"id\":\"{id}\",\"source\":\"posted|{id}\"{rest}}}\n[End quoted Yoke message]")
        };
        let in_thread = |id: &str| quoting(id, ",\"unchosen\":true");
        let written = |id: &str, text: &str, context: &str| {
            let mut e = sent(id, context);
            e["text"] = text.into();
            e
        };
        let to_lee = |id: &str, asked: &str| {
            let mut e = written(id, "@Lee what do you think?", &in_thread(asked));
            e["unwatched"] = true.into();
            e
        };
        let questions = ["01A", "01B", "01C", "01D"];
        for id in questions {
            ask(&rig, id, &format!("{id}.md"));
        }
        let mut events: Vec<_> = questions
            .iter()
            .map(|id| posted(id, &format!("{id}.md"), "Allow pushes?"))
            .collect();
        events.extend(questions.iter().map(|id| to_lee(&format!("{id}LEE"), id)));
        thread(&rig, &events);
        settle_answered_replies(&rig.bridge).unwrap();
        for id in questions {
            assert_eq!(state(&rig, id), (false, None), "{id}");
        }

        // The answer itself still settles it: a thread message that names no person, or a Reply
        // the person chose, also when it names one.
        events.push(written("01YES", "Yes, go ahead", &in_thread("01B")));
        events.push(written("01REPLY", "Yes", &quoting("01C", "")));
        events.push(written("01BOTH", "Yes, @Lee agrees", &quoting("01D", "")));
        thread(&rig, &events);
        settle_answered_replies(&rig.bridge).unwrap();
        assert_eq!(state(&rig, "01A"), (false, None));
        for (id, by) in [("01B", "01YES"), ("01C", "01REPLY"), ("01D", "01BOTH")] {
            let why = format!("You answered it in the chat (msg-{by}).");
            assert_eq!(state(&rig, id), (true, Some(why)), "{id}");
        }
    }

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
        let saved: Saved = store::read_json(&path(&rig.bridge)).unwrap().unwrap();
        assert_eq!(saved.changes.len(), 2);
    }
    /// A reply's item as earlier versions saved it, with the task the reply named.
    fn saved_reply(
        rig: &crate::bridge::tests::Rig,
        id: &str,
        source: &str,
        need: Need,
        task: Option<&str>,
    ) {
        collect(&rig.bridge, id, "p", source, need).unwrap();
        let mut saved = load(&rig.bridge).unwrap();
        saved.items.get_mut(id).unwrap().task = task.map(Into::into);
        store::write_json(&path(&rig.bridge), &saved).unwrap();
    }
    #[test]
    fn a_reply_and_the_task_it_names_are_handled_together() {
        let rig = crate::bridge::tests::Rig::new();
        let ask = |title: &str| Need {
            title: title.into(),
            steps: vec!["Approve it.".into()],
        };
        collect(
            &rig.bridge,
            "t",
            "p",
            "task/p/yoke-7gx9l",
            ask("Approve the docs deploy for v0.1.25"),
        )
        .unwrap();
        saved_reply(
            &rig,
            "r",
            "~/.yoke/outbox/p/sent/v0126-live.md",
            ask("Approve the docs deploy"),
            Some("7gx9l"),
        );
        saved_reply(
            &rig,
            "other",
            "~/.yoke/outbox/p/sent/both.md",
            ask("Two asks"),
            None,
        );
        collect(
            &rig.bridge,
            "elsewhere",
            "q",
            "task/q/yoke-7gx9l",
            ask("Another project's"),
        )
        .unwrap();
        let done = |s: &Snapshot| {
            let mut ids: Vec<String> = s
                .items
                .iter()
                .filter(|i| i.done)
                .map(|i| i.id.clone())
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(done(&set_done(&rig.bridge, "r", true).unwrap()), ["r", "t"]);
        assert_eq!(
            done(&set_done(&rig.bridge, "t", false).unwrap()),
            Vec::<String>::new(),
            "Undo puts both back"
        );
        assert_eq!(done(&set_done(&rig.bridge, "t", true).unwrap()), ["r", "t"]);
        let saved: Saved = store::read_json(&path(&rig.bridge)).unwrap().unwrap();
        assert_eq!(saved.changes.len(), 6, "each item's change is logged");
    }

    #[test]
    fn a_card_that_comes_after_its_linked_card_was_handled_still_asks() {
        let rig = crate::bridge::tests::Rig::new();
        let ask = |title: &str| Need {
            title: title.into(),
            steps: vec!["Do it.".into()],
        };
        collect(
            &rig.bridge,
            "t",
            "p",
            "task/p/yoke-7gx9l",
            ask("Approve the deploy"),
        )
        .unwrap();
        set_done(&rig.bridge, "t", true).unwrap();
        saved_reply(
            &rig,
            "r",
            "outbox/r.md",
            ask("Sign in to Cloudflare"),
            Some("7gx9l"),
        );
        let reply = read(&rig.bridge)
            .unwrap()
            .items
            .into_iter()
            .find(|i| i.id == "r")
            .unwrap();
        assert!(!reply.done, "a later card may ask something new");
        // Undo on it reopens the linked task item too, which was handled before it came.
        set_done(&rig.bridge, "r", true).unwrap();
        let undone = set_done(&rig.bridge, "r", false).unwrap();
        assert!(undone.items.iter().all(|i| !i.done));
    }

    #[test]
    fn a_task_items_alias_is_its_id_without_the_prefix() {
        let item = |source: &str| Item {
            id: "i".into(),
            project: "p".into(),
            source: source.into(),
            need: Need {
                title: "t".into(),
                steps: vec!["s".into()],
            },
            done: false,
            active: true,
            task: None,
            settled: None,
            todo: None,
            checked: 0,
        };
        assert_eq!(task_of(&item("task/p/yoke-760w.1")), Some("760w.1"));
        assert_eq!(task_of(&item("task/p/my-proj-7gx9l")), Some("7gx9l"));
        assert_eq!(task_of(&item("outbox/r.md")), None);
    }

    #[test]
    fn a_recheck_clears_settled_and_decided_items_and_keeps_what_needs_the_person() {
        let rig = crate::bridge::tests::Rig::new();
        for id in ["merged", "choice", "sign-in", "unanswered", "undone"] {
            ask(&rig, id, &format!("{id}.md"));
        }
        collect(&rig.bridge, "t", "p", "task/p/yoke-1", need("Approve it.")).unwrap();
        collect(&rig.bridge, "q", "other", "outbox/q.md", need("Look.")).unwrap();
        set_done(&rig.bridge, "undone", true).unwrap();
        set_done(&rig.bridge, "undone", false).unwrap();
        let ids = || -> Vec<String> {
            let asks = to_recheck(&rig.bridge, "p").unwrap();
            asks.into_iter().map(|a| a.id).collect()
        };
        assert_eq!(ids(), ["choice", "merged", "sign-in", "unanswered"]);

        let reply = r#"Checked [all] of them, in the form [{"id":"merged","verdict":"person","line":"..."}].
```json
[{"id":"merged","verdict":"settled","line":"The pull request merged."},
 {"id":"choice","verdict":"decided","line":"Kept the default."},
 {"id":"sign-in","verdict":"person","line":"Sign in to\nthe registrar."},
 {"id":"unanswered","verdict":"settled","line":" "},
 {"id":"undone","verdict":"settled","line":"Done."},
 {"id":"t","verdict":"settled","line":"Done."},
 {"id":"q","verdict":"settled","line":"Done."},
 {"id":"merged"}]
```"#;
        apply_rechecks(&rig.bridge, "p", &answers_in(reply), true).unwrap();
        assert_eq!(
            state(&rig, "merged"),
            (true, Some("The pull request merged.".into()))
        );
        assert_eq!(
            state(&rig, "choice"),
            (
                true,
                Some("The Concierge decided it: Kept the default.".into())
            )
        );
        for id in ["sign-in", "unanswered", "undone", "t", "q"] {
            assert_eq!(state(&rig, id), (false, None), "{id}");
        }
        let items = read(&rig.bridge).unwrap().items;
        let sign_in = items.iter().find(|i| i.id == "sign-in").unwrap();
        assert_eq!(sign_in.todo.as_deref(), Some("Sign in to the registrar."));
        assert_eq!(ids(), ["unanswered", "sign-in"], "longest unchecked first");

        // Undo puts it back, and no later recheck takes it away again.
        set_done(&rig.bridge, "merged", false).unwrap();
        apply_rechecks(&rig.bridge, "p", &answers_in(reply), true).unwrap();
        assert_eq!(state(&rig, "merged"), (false, None));
    }

    #[test]
    fn a_question_waits_until_the_host_writes_or_the_concierge_resolves_it() {
        let ask = "<!-- yoke:needs-answer -->\nShip it?";
        let post = |id: &str, text: &str| {
            let mut e = posted(id, "a.md", text);
            e["by_concierge"] = true.into();
            e
        };
        let to_agent = serde_json::json!({"type": "sent", "id": "S", "at": 2, "text": "Look", "to": "p", "label": "fern", "cook": "fern"});
        let reply = |id: &str| serde_json::json!({"type": "reply", "id": id, "at": 3, "file": "r.md", "seq": null, "is_final": true, "text": ask});
        let open = |events: Vec<serde_json::Value>| {
            let events: Vec<crate::chat::Event> = events
                .into_iter()
                .map(|e| serde_json::from_value(e).unwrap())
                .collect();
            let open = open_questions(&events);
            assert!(open.iter().all(|q| q.text == "Ship it?"));
            open.into_iter().map(|q| q.id).collect::<Vec<_>>()
        };
        assert_eq!(
            open(vec![
                post("A", ask),
                sent("H", ""),
                post("B", ask),
                post("C", ask),
                post("D", "<!-- yoke:resolved msg-B -->\nIt shipped."),
                posted("yoke", "n.md", ask),
                to_agent,
                reply("S"),
                reply("before these"),
                reply("H"),
            ]),
            ["C", "H"]
        );
    }

    #[test]
    fn a_decided_item_stays_while_autonomy_leaves_agents_nothing_to_decide() {
        let rig = crate::bridge::tests::Rig::new();
        ask(&rig, "one", "a.md");
        let answers = answers_in(r#"[{"id":"one","verdict":"decided","line":"Kept it."}]"#);
        assert_eq!(answers.len(), 1);
        apply_rechecks(&rig.bridge, "p", &answers, false).unwrap();
        assert_eq!(state(&rig, "one"), (false, None));
    }

    #[test]
    fn a_mark_handled_that_isnt_saved_is_logged() {
        let rig = crate::bridge::tests::Rig::new();
        assert!(set_done(&rig.bridge, "gone-7f3c1", true).is_err());
        assert!(crate::report::recent_lines()
            .iter()
            .any(|l| l.contains("Mark handled wasn't saved for checklist item gone-7f3c1")));
    }

    fn need(step: &str) -> Need {
        Need {
            title: "Sign in".into(),
            steps: vec![step.into()],
        }
    }

    fn active(bridge: &KitchenBridge) -> Vec<(String, bool)> {
        read(bridge)
            .unwrap()
            .items
            .into_iter()
            .filter(|i| i.active)
            .map(|i| (i.id, i.done))
            .collect()
    }

    #[test]
    fn a_request_that_changes_back_asks_again_and_keeps_its_source() {
        let rig = crate::bridge::tests::Rig::new();
        let source = "task/p/yoke-human";
        collect(&rig.bridge, "a", "p", source, need("Open Accounts.")).unwrap();
        set_done(&rig.bridge, "a", true).unwrap();
        collect(&rig.bridge, "b", "p", source, need("Open the portal.")).unwrap();
        assert_eq!(active(&rig.bridge), [("b".into(), false)]);

        collect(&rig.bridge, "a", "p", source, need("Open Accounts.")).unwrap();
        assert_eq!(
            active(&rig.bridge),
            [("a".into(), false)],
            "the earlier acknowledgement belonged to an older request"
        );
        collect(&rig.bridge, "a", "p", source, need("Open Accounts.")).unwrap();
        assert!(set_done(&rig.bridge, "a", true).unwrap().items[0].done);
        let undone = set_done(&rig.bridge, "a", false).unwrap();
        let item = undone.items.iter().find(|i| i.id == "a").unwrap();
        assert!(!item.done && item.active);
        assert_eq!((item.project.as_str(), item.source.as_str()), ("p", source));
    }

    #[test]
    fn a_changed_back_request_keeps_a_handled_identical_need() {
        let rig = crate::bridge::tests::Rig::new();
        let source = "task/p/yoke-human";
        collect(&rig.bridge, "a", "p", source, need("Open Accounts.")).unwrap();
        set_done(&rig.bridge, "a", true).unwrap();
        collect(&rig.bridge, "b", "p", source, need("Open Accounts.")).unwrap();
        collect(&rig.bridge, "a", "p", source, need("Open Accounts.")).unwrap();
        assert_eq!(active(&rig.bridge), [("a".into(), true)]);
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

    #[test]
    fn an_item_too_long_to_read_as_a_checklist_is_refused_whole() {
        let rig = crate::bridge::tests::Rig::new();
        let long = |n: usize| "x".repeat(n);
        let too_big = [
            Need {
                title: long(MAX_TITLE + 1),
                steps: vec!["Open Accounts.".into()],
            },
            Need {
                title: "Sign in".into(),
                steps: vec!["Open Accounts.".into(); MAX_STEPS + 1],
            },
            Need {
                title: "Sign in".into(),
                steps: vec![long(MAX_STEP + 1)],
            },
        ];
        for need in too_big {
            let error = collect(&rig.bridge, "x", "p", "s", need).unwrap_err();
            assert!(error.to_string().contains("too long"), "{error}");
        }
        assert!(read(&rig.bridge).unwrap().items.is_empty());
        let fits = Need {
            title: long(MAX_TITLE),
            steps: vec![long(MAX_STEP); MAX_STEPS],
        };
        collect(&rig.bridge, "ok", "p", "s", fits).unwrap();
        assert_eq!(read(&rig.bridge).unwrap().items.len(), 1);
    }
}

/// Earlier versions held a reply whose check couldn't be sent, and asked the person here to
/// restore the reviewer. Nothing checks replies now, so each is published to the thread that asked
/// for it, and its item goes once that thread has its file. An item with nothing to wait for goes
/// at once: a post, which every outbox read publishes, or a reply to a message no thread holds.
/// `threads` is the app's own, whose lock keeps a poll of the same message from publishing it
/// twice.
fn publish_held_replies(
    bridge: &KitchenBridge,
    threads: &crate::chat::Threads,
    allowed: &impl Fn() -> bool,
) -> Result<()> {
    let saved = load(bridge)?;
    let mut done = BTreeSet::new();
    let mut held = BTreeMap::<(&str, &str), Vec<(&str, &str)>>::new();
    for item in saved.items.values().filter(|item| {
        item.active
            && item
                .source
                .starts_with(crate::reply_review::RESTORE_REVIEW_PREFIX)
    }) {
        // `<message>.md`, or `<message>.<n>.md` for a progress note.
        let file = crate::reply_review::held_reply_file(&item.source);
        match file.and_then(|file| Some((file, file.split('.').next()?))) {
            Some((file, message)) => held
                .entry((&item.project, message))
                .or_default()
                .push((&item.id, file)),
            None => {
                done.insert(item.id.clone());
            }
        }
    }
    for ((project, message), items) in held {
        if !allowed() || crate::remote_recovery::running(bridge).is_err() {
            return Ok(());
        }
        let Ok(shown) = threads.publish_held(bridge, project, message) else {
            continue;
        };
        let settled = |file: &str| shown.as_ref().is_none_or(|s| s.iter().any(|f| f == file));
        done.extend(
            items
                .iter()
                .filter(|(_, file)| settled(file))
                .map(|(id, _)| id.to_string()),
        );
    }
    if done.is_empty() {
        return Ok(());
    }
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    for id in done {
        if let Some(item) = saved.items.get_mut(&id) {
            item.active = false;
        }
    }
    store::write_json(&path(bridge), &saved)?;
    Ok(())
}

fn archive_missing_held_replies(bridge: &KitchenBridge, allowed: &impl Fn() -> bool) -> Result<()> {
    let saved = load(bridge)?;
    let mut by_project = BTreeMap::<&str, Vec<(&str, &str)>>::new();
    for item in saved.items.values().filter(|item| item.active) {
        if let Some(file) = crate::reply_review::held_reply_file(&item.source) {
            by_project
                .entry(&item.project)
                .or_default()
                .push((&item.id, file));
        }
    }

    let mut missing = BTreeSet::new();
    for (project, items) in by_project {
        if !allowed() || crate::remote_recovery::running(bridge).is_err() {
            return Ok(());
        }
        let Ok(project) = bridge.store().get_project(project) else {
            continue;
        };
        let files: Vec<_> = items.iter().map(|(_, file)| *file).collect();
        // Only a completed check can establish absence. An inaccessible directory
        // or a failed connection leaves its items active.
        let script = format!(
            r#"set -- {}
[ -d "$HOME" ] && [ -x "$HOME" ] || exit 1
for directory in "$HOME/.yoke" "$HOME/.yoke/replies"; do
    if [ ! -e "$directory" ] && [ ! -L "$directory" ]; then
        printf '%s\n' "$@"
        exit 0
    fi
    [ -d "$directory" ] && [ -x "$directory" ] || exit 1
done
for name; do
    reply="$directory/$name"
    if [ ! -e "$reply" ] && [ ! -L "$reply" ]; then
        printf '%s\n' "$name"
    fi
done"#,
            crate::quote::sh_join(&files)
        );
        let Ok(out) = bridge.run_script(&project.kitchen.host, &script) else {
            continue;
        };
        if out.success() {
            let absent: BTreeSet<_> = out.stdout.lines().collect();
            missing.extend(
                items
                    .into_iter()
                    .filter_map(|(id, file)| absent.contains(file).then_some(id)),
            );
        }
    }

    if !missing.is_empty() {
        let _lock = bridge.store().lock();
        let mut current = load(bridge)?;
        let mut changed = false;
        for id in missing {
            let (Some(item), Some(checked)) = (current.items.get_mut(id), saved.items.get(id))
            else {
                continue;
            };
            if item.active
                && item.project == checked.project
                && item.source == checked.source
                && item.done == checked.done
            {
                item.active = false;
                changed = true;
            }
        }
        if changed {
            store::write_json(&path(bridge), &current)?;
        }
    }
    Ok(())
}

/// Why a reply's or post's item is settled, read from the project's chat after the message it
/// came from: a later word from the agent marking that message resolved, or the person answering
/// it (a message of theirs that quotes it, unless it is for other people: a thread quotes its
/// question in every message written there). None while neither happened.
fn settled_in(events: &[crate::chat::Event], file: &str) -> Option<String> {
    use crate::chat::{Event, Role};
    let (at, id) = events.iter().enumerate().rev().find_map(|(i, e)| match e {
        Event::Posted { id, file: f, .. }
        | Event::Reply {
            id,
            file: f,
            is_final: true,
            ..
        } if f == file => Some((i, id.as_str())),
        _ => None,
    })?;
    let marker = format!("<!-- yoke:resolved msg-{id} -->");
    let quoted = format!("\"id\":\"{id}\"");
    events[at + 1..].iter().find_map(|e| match e {
        Event::Posted { id: by, text, .. }
        | Event::Reply {
            id: by,
            text,
            is_final: true,
            ..
        } if text.lines().any(|line| line.trim() == marker) => {
            Some(format!("A later reply (msg-{by}) said it was settled."))
        }
        Event::Sent {
            id: by,
            context: Some(context),
            author,
            unwatched: false,
            ..
        } if author.role == Role::Host && context.contains(&quoted) => {
            Some(format!("You answered it in the chat (msg-{by})."))
        }
        _ => None,
    })
}

/// Marks handled each open reply or post item that its chat has settled since (`settled_in`),
/// logged as Yoke's change with the reason. Only an item no one has marked yet is settled, so an
/// Undo, Yoke's or the person's, puts it back for good.
fn settle_answered_replies(bridge: &KitchenBridge) -> Result<()> {
    let saved = load(bridge)?;
    let marked: BTreeSet<&str> = saved.changes.iter().map(|c| c.id.as_str()).collect();
    let threads = crate::chat::Threads::new(bridge.store().dir());
    let mut loaded = BTreeMap::new();
    let mut settled = Vec::new();
    for item in saved.items.values().filter(|i| {
        i.active
            && !i.done
            && !i.source.starts_with("task/")
            && crate::reply_review::held_reply_file(&i.source).is_none()
            && !marked.contains(i.id.as_str())
    }) {
        let Some(file) = item.source.rsplit('/').next() else {
            continue;
        };
        if !loaded.contains_key(&item.project) {
            // A thread that can't be read settles nothing in its project, and no other.
            let events = threads.load(&item.project).unwrap_or_else(|error| {
                crate::report::record(&format!(
                    "Could not read {}'s chat to settle its checklist: {error}",
                    item.project
                ));
                Vec::new()
            });
            loaded.insert(item.project.clone(), events);
        }
        if let Some(reason) = settled_in(&loaded[&item.project], file) {
            settled.push((item.id.clone(), reason));
        }
    }
    if settled.is_empty() {
        return Ok(());
    }
    let _lock = bridge.store().lock();
    let mut current = load(bridge)?;
    let at = crate::chat::now_ms();
    for (id, reason) in settled {
        let Some(item) = current.items.get_mut(&id).filter(|i| i.active && !i.done) else {
            continue;
        };
        item.done = true;
        item.settled = Some(reason.clone());
        current.changes.push(Change {
            id,
            done: true,
            at,
            who: YOKE.into(),
            reason: Some(reason),
        });
    }
    store::write_json(&path(bridge), &current)?;
    Ok(())
}

/// How much of an item's steps, or of a question, a scheduled review carries.
const MAX_ASK_TEXT: usize = 600;
fn excerpt(text: &str) -> String {
    text.chars().take(MAX_ASK_TEXT).collect()
}

/// An open checklist item for the project's scheduled review to recheck.
#[derive(Clone, Serialize)]
pub(crate) struct Ask {
    pub id: String,
    pub title: String,
    pub steps: String,
    /// The reply or post it came from.
    pub from: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task: Option<String>,
}

/// A question that still waits: its message, and how it starts.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct Question {
    pub id: String,
    /// The agent that signed it; none for the Concierge's own.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    pub text: String,
}

/// The project's open items that came from a reply or a post, those not rechecked for longest
/// first. A task's own item follows its task,
/// which the same review reads on the Board. One a person put back with Undo is theirs to close.
pub(crate) fn to_recheck(bridge: &KitchenBridge, project: &str) -> Result<Vec<Ask>> {
    let saved = load(bridge)?;
    let mut open: Vec<_> = saved
        .items
        .values()
        .filter(|i| i.project == project && rechecks(&saved, i))
        .collect();
    open.sort_by(|a, b| (a.checked, &a.id).cmp(&(b.checked, &b.id)));
    Ok(open
        .into_iter()
        .map(|i| Ask {
            id: i.id.clone(),
            title: i.need.title.clone(),
            steps: excerpt(&i.need.steps.join("\n")),
            from: i.source.clone(),
            task: i.task.clone(),
        })
        .collect())
}

fn rechecks(saved: &Saved, item: &Item) -> bool {
    item.active
        && !item.done
        && !item.source.starts_with("task/")
        && crate::reply_review::held_reply_file(&item.source).is_none()
        && !saved.changes.iter().any(|c| c.id == item.id)
}

/// The messages in which the project's Concierge asked the host something that still waits: the
/// host hasn't written to it since, and it hasn't marked them resolved. `events` may start
/// partway through the chat. Another agent's post is listed under its name, as nothing else
/// rechecks it. Its reply is left out, as only that agent can mark it, and so is an answer to a
/// message from before `events`, which may be another agent's.
pub(crate) fn open_questions(events: &[crate::chat::Event]) -> Vec<Question> {
    use crate::chat::{channel_post::signer, Event, Role};
    let mut to_concierge = BTreeSet::new();
    let mut open: Vec<(&str, &str, Option<&str>)> = Vec::new();
    for event in events {
        let (id, text, from) = match event {
            Event::Sent { cook: Some(_), .. } => continue,
            Event::Sent {
                id,
                author,
                unwatched,
                ..
            } => {
                to_concierge.insert(id.as_str());
                if author.role == Role::Host && !unwatched {
                    open.clear();
                }
                continue;
            }
            Event::Posted {
                id,
                text,
                by_concierge: true,
                ..
            } => (id, text, signer(text)),
            Event::Reply {
                id,
                text,
                is_final: true,
                ..
            } if to_concierge.contains(id.as_str()) => (id, text, None),
            _ => continue,
        };
        let lines = || text.lines().map(str::trim);
        open.retain(|(asked, ..)| {
            let resolved = format!("<!-- yoke:resolved msg-{asked} -->");
            !lines().any(|line| line == resolved)
        });
        if lines().any(|line| line == "<!-- yoke:needs-answer -->") {
            open.push((id, text, from));
        }
    }
    open.into_iter()
        .map(|(id, text, from)| {
            let words = |line: &&str| !line.trim().starts_with("<!-- yoke:");
            let said: Vec<&str> = text.lines().filter(words).collect();
            Question {
                id: id.into(),
                from: from.map(Into::into),
                text: excerpt(said.join("\n").trim()),
            }
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Found {
    /// What it asked for is done, answered, replaced or withdrawn.
    Settled,
    /// The Autonomy setting leaves it to the agents, and they decided it.
    Decided,
    /// Only the person can do it.
    Person,
}

/// A scheduled review's answer for one item: why it needs no one now, or what the person is to do.
#[derive(Debug, PartialEq, Deserialize)]
pub(crate) struct Recheck {
    id: String,
    verdict: Found,
    line: String,
}

/// The answers in a review's reply: its last JSON array that holds any, as it may quote the
/// example before them. One that can't be read doesn't lose the others.
pub(crate) fn answers_in(reply: &str) -> Vec<Recheck> {
    reply
        .rmatch_indices('[')
        .filter_map(|(at, _)| {
            serde_json::Deserializer::from_str(&reply[at..])
                .into_iter::<Vec<serde_json::Value>>()
                .next()?
                .ok()
        })
        .map(|all| {
            all.into_iter()
                .filter_map(|one| serde_json::from_value(one).ok())
                .collect::<Vec<_>>()
        })
        .find(|answers| !answers.is_empty())
        .unwrap_or_default()
}

/// Marks handled each item the review found settled or decided, as Yoke's change with the reason,
/// so Undo puts it back for good; the rest keep the line that says what to do. An answer with no
/// line, or for an item that isn't up for a recheck any more, changes nothing. Without
/// `may_decide` (Autonomy leaves agents nothing to decide) a decided item stays.
pub(crate) fn apply_rechecks(
    bridge: &KitchenBridge,
    project: &str,
    answers: &[Recheck],
    may_decide: bool,
) -> Result<()> {
    let _lock = bridge.store().lock();
    let mut saved = load(bridge)?;
    let at = crate::chat::now_ms();
    let mut changed = false;
    for answer in answers {
        let line = answer.line.split_whitespace().collect::<Vec<_>>().join(" ");
        let line: String = line.chars().take(MAX_TITLE).collect();
        let open = (saved.items.get(&answer.id))
            .is_some_and(|i| i.project == project && rechecks(&saved, i));
        if !open || line.is_empty() {
            continue;
        }
        let Some(item) = saved.items.get_mut(&answer.id) else {
            continue;
        };
        item.checked = at;
        changed = true;
        let reason = match answer.verdict {
            Found::Settled => line,
            Found::Decided if may_decide => format!("The Concierge decided it: {line}"),
            Found::Decided => continue,
            Found::Person => {
                item.todo = Some(line);
                continue;
            }
        };
        item.done = true;
        item.settled = Some(reason.clone());
        saved.changes.push(Change {
            id: answer.id.clone(),
            done: true,
            at,
            who: YOKE.into(),
            reason: Some(reason),
        });
    }
    if changed {
        store::write_json(&path(bridge), &saved)?;
    }
    Ok(())
}

/// Whose task a settled review is: the checklist's file, the project and the task.
type SettledKey = (std::path::PathBuf, String, String);

/// What a task's list entry and the review policy were when it was read: when it was updated, its
/// comment count, its labels and priority, and the policy.
type Seen = (String, u64, Vec<String>, Option<i64>, String);

/// A task's settled review: what it was read at, and what the review found.
#[derive(Clone)]
struct Settled {
    seen: Seen,
    hash: String,
    urgent: bool,
}

/// Whether the Board files a comment in the audit log, by the same rule (`splitComments` in
/// `src/boardLogic.ts`): it starts with "Log:" and asks nothing.
fn is_log_note(text: &str) -> bool {
    use regex::Regex;
    use std::sync::LazyLock;
    static LOG: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^\s*log[ \t]*:").expect("valid"));
    static ASKS: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)unblock\s*:|\?").expect("valid"));
    LOG.is_match(text) && !ASKS.is_match(text)
}

/// The ask and its bounded evidence context. Audit evidence is excluded from review identity,
/// so routine notes and status or claim updates leave the ask as it was.
fn task_candidate(detail: &crate::beads::BeadDetail) -> String {
    let comments: Vec<_> = (detail.comments.iter())
        .filter(|c| !is_log_note(&c.text))
        .collect();
    let labels: BTreeSet<_> = detail.bead.labels.iter().collect();
    // Recent audit evidence helps judge changed facts without making routine logs new asks.
    let evidence: Vec<_> = detail
        .comments
        .iter()
        .rev()
        .filter(|c| is_log_note(&c.text))
        .take(3)
        // A clipped note could omit a qualification that reverses its meaning, and a note older
        // than an omitted one could state what the omitted one reversed.
        .take_while(|c| c.text.chars().count() <= 4000)
        .collect();
    serde_json::json!({"title":detail.bead.title,"description":detail.bead.description,"priority":detail.bead.priority,"labels":labels,"comments":comments,"evidence":evidence}).to_string()
}

/// Labelled tasks are candidates, not proof that a person must act. Their latest
/// instructions pass through the same policy review as a reply before collection.
pub(crate) fn sync_tasks(
    bridge: &KitchenBridge,
    threads: &crate::chat::Threads,
    allowed: &impl Fn() -> bool,
) -> Result<Snapshot> {
    sync_tasks_at(bridge, threads, allowed, std::time::Instant::now())
}
fn task_read_kind(error: &BridgeError) -> &'static str {
    match error {
        BridgeError::Unreachable(_) => "unreachable",
        BridgeError::MissingTool(_) => "missing tool",
        BridgeError::Failed(_) => "command failed",
        BridgeError::Timeout(_) => "timeout",
        BridgeError::Parse(_) => "invalid output",
        BridgeError::Invalid(_) => "invalid request",
        BridgeError::NotDelivered(_) => "not delivered",
        BridgeError::Store(_) => "store read failed",
        BridgeError::Refused(_) => "refused",
        BridgeError::Changed(_) => "changed",
        BridgeError::MaybeMade(_) => "may have been made",
        BridgeError::Unconfirmed(_) => "unconfirmed",
        BridgeError::ScreenDenied => "screen recording denied",
    }
}
/// Only ids and error kinds reach diagnostics; tool output can hold task text or credentials.
fn task_read_line(
    bridge: &KitchenBridge,
    project: &str,
    source: &str,
    kind: Option<&'static str>,
) -> Option<String> {
    use std::sync::{Mutex, OnceLock};
    type Key = (std::path::PathBuf, String, String);
    static FAILURES: OnceLock<Mutex<BTreeMap<Key, &'static str>>> = OnceLock::new();
    let mut failures = FAILURES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let key = (path(bridge), project.into(), source.into());
    let Some(kind) = kind else {
        failures.remove(&key);
        return None;
    };
    (failures.insert(key, kind) != Some(kind))
        .then(|| format!("Task checklist read failed: project {project}, source {source}, {kind}"))
}
fn task_read_log(bridge: &KitchenBridge, project: &str, source: &str, kind: Option<&'static str>) {
    if let Some(line) = task_read_line(bridge, project, source, kind) {
        crate::applog::write(&line);
    }
}
fn sync_tasks_at(
    bridge: &KitchenBridge,
    threads: &crate::chat::Threads,
    allowed: &impl Fn() -> bool,
    now: std::time::Instant,
) -> Result<Snapshot> {
    use std::{
        sync::{Mutex, OnceLock},
        time::{Duration, Instant},
    };
    let stopped = || !allowed() || crate::remote_recovery::running(bridge).is_err();
    if stopped() {
        return read(bridge);
    }
    let config = bridge.config();
    let task_review_enabled = !config.no_reply_review && !config.no_ai_enabled;
    static CHECKED: OnceLock<Mutex<BTreeMap<std::path::PathBuf, Instant>>> = OnceLock::new();
    let mut checked = CHECKED
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    static SCANNING: Mutex<()> = Mutex::new(());
    let _scan = match SCANNING.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::WouldBlock) => return read(bridge),
        Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
    };
    if checked
        .get(&path(bridge))
        .is_some_and(|last| now.duration_since(*last) < Duration::from_secs(60))
    {
        return read(bridge);
    }
    checked.insert(path(bridge), now);
    drop(checked);
    // Each task's last settled review, by what its list entry showed then. A task whose entry
    // and the review policy are unchanged keeps that outcome without reading it again (over SSH
    // for a remote project). Comments don't change `updated_at`, so their count is part of it.
    static SETTLED: OnceLock<Mutex<BTreeMap<SettledKey, Settled>>> = OnceLock::new();
    let settled_tasks = SETTLED.get_or_init(Default::default);
    // Each task whose review isn't final yet, as last read. A review can wait for its verdict, or
    // for its correction to be sent, long after the task last changed, so each sweep looks at the
    // review again but at the task only once its entry changes.
    static READ: Mutex<BTreeMap<SettledKey, (Seen, crate::beads::BeadDetail)>> =
        Mutex::new(BTreeMap::new());
    // How many times each project's comments were read together, which picks who is read first.
    static TURNS: Mutex<BTreeMap<(std::path::PathBuf, String), usize>> =
        Mutex::new(BTreeMap::new());
    let read_tasks = || READ.lock().unwrap_or_else(|e| e.into_inner());
    // A failed release or cleanup leaves held-reply items active; it never blocks task intake.
    if let Err(error) = publish_held_replies(bridge, threads, allowed) {
        crate::report::record(&format!("Could not publish held replies: {error}"));
    }
    if let Err(error) = archive_missing_held_replies(bridge, allowed) {
        crate::report::record(&format!("Could not check held replies: {error}"));
    }
    if let Err(error) = settle_answered_replies(bridge) {
        crate::report::record(&format!("Could not check settled replies: {error}"));
    }
    if !task_review_enabled {
        return read(bridge);
    }
    let policy = crate::reply_review::policy(bridge)?;
    // Reviewed as needing a person, but the item couldn't be kept on the list (too long, or
    // not saved): its steps are on the task instead.
    let mut unkept = {
        let _lock = bridge.store().lock();
        load(bridge)?.task_problems
    };
    let mut warnings = Vec::new();
    let mut round = crate::reply_review::Round::default();
    for project in bridge.store().load_projects()?.unwrap_or_default() {
        if stopped() {
            return read(bridge);
        }
        let listed = match crate::beads::list_in_turn(bridge, &project) {
            Ok(tasks) => {
                task_read_log(bridge, &project.id, "list", None);
                tasks
            }
            Err(error) => {
                task_read_log(bridge, &project.id, "list", Some(task_read_kind(&error)));
                continue;
            }
        };
        let mut wanted = BTreeSet::new();
        let mut unknown = BTreeSet::new();
        let asks = |b: &crate::beads::Bead| {
            b.status != "closed"
                && b.issue_type != "epic"
                && b.labels.iter().any(|l| l == "needs-you")
        };
        let seen_of = |task: &crate::beads::Bead| -> Option<Seen> {
            Some((
                task.updated_at.clone()?,
                task.comment_count?,
                task.labels.clone(),
                task.priority,
                policy.clone(),
            ))
        };
        let key_of = |id: &str| (path(bridge), project.id.clone(), id.to_string());
        let tasks: Vec<_> = listed.iter().filter(|b| asks(b)).collect();
        let prefix = format!("task/{}/", project.id);
        unkept.retain(|source, _| {
            !source.starts_with(&prefix)
                || tasks
                    .iter()
                    .any(|task| source == &format!("{prefix}{}", task.id))
        });
        read_tasks().retain(|(at, of, id), _| {
            *at != path(bridge) || *of != project.id || tasks.iter().any(|t| t.id == *id)
        });
        // The tasks to read, which after a launch is all of them. Past a couple, their comments
        // come from one bd run: a run each would hold the store's lock again and again.
        let mut due: Vec<String> = {
            let settled = settled_tasks.lock().unwrap_or_else(|e| e.into_inner());
            let held = read_tasks();
            (tasks.iter())
                .filter(|task| {
                    let (seen, key) = (seen_of(task), key_of(&task.id));
                    seen.is_none()
                        || settled.get(&key).map(|s| &s.seen) != seen.as_ref()
                            && held.get(&key).map(|(at, _)| at) != seen.as_ref()
                })
                .map(|task| task.id.clone())
                .collect()
        };
        // Tasks on a project server come with their comments, without bd.
        let on_bd = matches!(
            crate::storage::TaskStore::for_project(bridge.store(), &project.id),
            Ok(None)
        );
        let mut together = BTreeMap::new();
        if on_bd && due.len() > crate::beads::READ_ALONE {
            if stopped() {
                return read(bridge);
            }
            // While the one run fails, only the first couple are read, so others go first each
            // time: two that can't be read never keep the rest from their reviews.
            let first = {
                let mut turns = TURNS.lock().unwrap_or_else(|e| e.into_inner());
                let turn = turns.entry((path(bridge), project.id.clone())).or_default();
                let first = *turn * crate::beads::READ_ALONE % due.len();
                *turn = turn.wrapping_add(1);
                first
            };
            due.rotate_left(first);
            together = crate::beads::blocked_comments_in(bridge, &project, &listed, &due)
                .inspect(|_| task_read_log(bridge, &project.id, "comments", None))
                .unwrap_or_else(|error| {
                    task_read_log(
                        bridge,
                        &project.id,
                        "comments",
                        Some(task_read_kind(&error)),
                    );
                    due.into_iter().map(|id| (id, None)).collect()
                });
        }
        for task in tasks {
            if stopped() {
                return read(bridge);
            }
            let source = format!("task/{}/{}", project.id, task.id);
            let seen = seen_of(task);
            let remembered = key_of(&task.id);
            let kept = settled_tasks
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&remembered)
                .filter(|s| seen.as_ref() == Some(&s.seen))
                .cloned();
            // Reading the review record also keeps it from aging out of `reply-reviews`; one
            // that is gone or can't be read sends the task through a full read again.
            let kept = kept
                .filter(|kept| crate::reply_review::decided(bridge, &kept.hash).unwrap_or(false));
            if let Some(kept) = kept {
                unkept.remove(&format!("task/{}/{}", project.id, task.id));
                if kept.urgent {
                    warnings.push((
                        kept.hash.clone(),
                        TaskWarning {
                            project: project.id.clone(),
                            title: task.title.clone(),
                            body: "Needs you soon. It's on the Board.".into(),
                        },
                    ));
                }
                wanted.insert(kept.hash);
                continue;
            }
            let held = (read_tasks().get(&remembered))
                .filter(|(at, _)| seen.as_ref() == Some(at))
                .map(|(_, detail)| detail.clone());
            let detail = match (held, together.remove(&task.id)) {
                (Some(detail), _) => Some(detail),
                // Its comments couldn't be read with the others': a later sweep tries again.
                (None, Some(None)) => {
                    task_read_log(bridge, &project.id, &source, Some("comments unavailable"));
                    None
                }
                (None, comments) => {
                    let before_comments = || {
                        if stopped() {
                            return Err(BridgeError::NotDelivered(
                                "Hands stopped before reading task comments.".into(),
                            ));
                        }
                        Ok(())
                    };
                    crate::beads::show_checked(
                        bridge,
                        &project,
                        &task.id,
                        comments.flatten(),
                        before_comments,
                    )
                    .inspect(|_| task_read_log(bridge, &project.id, &source, None))
                    .inspect_err(|error| {
                        task_read_log(bridge, &project.id, &source, Some(task_read_kind(error)))
                    })
                    .ok()
                }
            };
            if stopped() {
                return read(bridge);
            }
            let Some(detail) = detail else {
                unknown.insert(source);
                continue;
            };
            // Closed, or its label taken off, since the list was read: a sweep can take a while.
            if !asks(&detail.bead) {
                unkept.remove(&source);
                continue;
            }
            if let Some(seen) = &seen {
                read_tasks().insert(remembered.clone(), (seen.clone(), detail.clone()));
            }
            let candidate = task_candidate(&detail);
            let hash = crate::reply_review::key(&project.id, &source, &candidate, &policy);
            // Asked before the review is read: a verdict, once written, stays, so this outcome
            // is the verdict's even if a late one lands while the review is read.
            let decided = crate::reply_review::decided(bridge, &hash).unwrap_or(false);
            let reviewed = round.reviewed_text(bridge, &project, &source, &candidate);
            if stopped() {
                return read(bridge);
            }
            let not_kept = reviewed.as_ref().is_ok_and(|text| {
                text.as_deref()
                    .is_some_and(|t| t.ends_with(crate::reply_review::CHECKLIST_NOT_UPDATED))
            });
            if not_kept {
                let id = detail
                    .bead
                    .id
                    .rsplit_once('-')
                    .map_or(detail.bead.id.as_str(), |(_, id)| id);
                unkept.insert(
                    source.clone(),
                    format!(
                        "{} (task-{id}, {}): Open the task for its steps.",
                        detail.bead.title, project.name
                    ),
                );
                unknown.insert(source);
            } else if reviewed.is_err() || !crate::reply_review::settled(bridge, &hash)? {
                unknown.insert(source);
            } else {
                unkept.remove(&source);
                let urgent = reviewed.as_ref().is_ok_and(|text| {
                    text.as_deref()
                        .is_some_and(|text| text.starts_with(crate::reply_review::URGENT_MARKER))
                });
                if urgent {
                    // The reviewed text contains task comments. Only the task title goes to attention.
                    warnings.push((
                        hash.clone(),
                        TaskWarning {
                            project: project.id.clone(),
                            title: detail.bead.title,
                            body: "Needs you soon. It's on the Board.".into(),
                        },
                    ));
                }
                // The task keeps its Unblock until someone posts the reviewer's correction, so
                // whoever wrote it is asked to, once per review.
                let replacement =
                    (crate::reply_review::rejected_replacement(bridge, &hash, &candidate))
                        .unwrap_or_else(|e| {
                            crate::applog::write(&format!("Reading the review of {source}: {e}"));
                            None
                        });
                // Retry a refused handoff; a confirmed proposal leaves the source ask intact.
                let mut again = false;
                if let Some(replacement) = replacement {
                    let passed = crate::unblock_replacement::pass_on(
                        bridge,
                        threads,
                        &project,
                        &task.id,
                        &hash,
                        &detail.comments,
                        &replacement,
                        &stopped,
                    );
                    if let Err(e) = &passed {
                        crate::applog::write(&format!("Unblock replacement for {source}: {e}"));
                    }
                    again = !matches!(passed, Ok(true));
                }
                // Only a verdict is final: a review that ran out of time can still get a late one.
                if let (Some(seen), true, false) = (seen, decided, again) {
                    let hash = hash.clone();
                    read_tasks().remove(&remembered);
                    let mut settled = settled_tasks.lock().unwrap_or_else(|e| e.into_inner());
                    settled.insert(remembered, Settled { seen, hash, urgent });
                }
                wanted.insert(hash);
            }
        }
        let _lock = bridge.store().lock();
        let mut saved = load(bridge)?;
        for item in saved
            .items
            .values_mut()
            .filter(|i| i.project == project.id && i.source.starts_with("task/"))
        {
            item.active =
                wanted.contains(&item.id) || item.active && unknown.contains(&item.source);
        }
        store::write_json(&path(bridge), &saved)?;
    }
    if let Err(error) = round.send(bridge, threads, &stopped) {
        crate::report::record(&format!("Could not ask for task reviews: {error}"));
    }
    let _lock = bridge.store().lock();
    if stopped() {
        return read(bridge);
    }
    let mut saved = load(bridge)?;
    // A project removed from Yoke leaves nothing here to act on. Read now, under the lock: the
    // sweep can take long enough for a project to come or go.
    let present: BTreeSet<String> = (bridge.store().load_projects()?.unwrap_or_default())
        .into_iter()
        .map(|p| p.id)
        .collect();
    for item in saved.items.values_mut() {
        if !present.contains(&item.project) {
            item.active = false;
        }
    }
    let warnings = warnings
        .into_iter()
        .filter_map(|(id, warning)| saved.warned.insert(id).then_some(warning))
        .collect();
    // An unread source keeps its last known action; only a checked outcome retires it.
    unkept.retain(|source, _| {
        present
            .iter()
            .any(|id| source.starts_with(&format!("task/{id}/")))
    });
    saved.problem =
        (!unkept.is_empty()).then(|| unkept.values().cloned().collect::<Vec<_>>().join(" "));
    saved.task_problems = unkept;
    store::write_json(&path(bridge), &saved)?;
    Ok(Snapshot {
        warnings,
        ..snapshot(saved)
    })
}

#[cfg(test)]
mod task_intake_tests {
    use super::*;
    use std::{
        fs,
        sync::{Mutex, MutexGuard},
        time::{Duration, Instant},
    };

    #[test]
    fn task_read_diagnostics_repeat_only_after_recovery_and_omit_tool_output() {
        let rig = crate::bridge::tests::Rig::new();
        let error = BridgeError::Failed("private-tool-output-marker".into());
        let kind = Some(task_read_kind(&error));
        let first = task_read_line(&rig.bridge, "p", "task/p/yoke-human", kind).unwrap();
        assert!(first.contains("project p, source task/p/yoke-human, command failed"));
        assert!(!first.contains("private-tool-output-marker"));
        assert!(task_read_line(&rig.bridge, "p", "task/p/yoke-human", kind).is_none());
        assert!(task_read_line(&rig.bridge, "p", "task/p/yoke-human", None).is_none());
        assert_eq!(
            task_read_line(&rig.bridge, "p", "task/p/yoke-human", kind),
            Some(first)
        );
    }

    fn need(step: &str) -> Need {
        Need {
            title: "Sign in".into(),
            steps: vec![step.into()],
        }
    }

    /// A sweep whose threads no one else writes.
    fn sync_tasks_at(
        bridge: &KitchenBridge,
        allowed: &impl Fn() -> bool,
        now: Instant,
    ) -> Result<Snapshot> {
        let threads = crate::chat::Threads::new(bridge.store().dir());
        super::sync_tasks_at(bridge, &threads, allowed, now)
    }

    fn lock_task_sweeps() -> MutexGuard<'static, ()> {
        // Each fixture must run its sweep rather than lose the production try-lock to a peer test.
        static SWEEPS: Mutex<()> = Mutex::new(());
        SWEEPS.lock().unwrap_or_else(|error| error.into_inner())
    }

    #[test]
    fn hands_stop_between_task_and_comments() {
        let _sweep = lock_task_sweeps();
        let rig = crate::bridge::tests::Rig::new();
        rig.review_replies();
        rig.project("box", "chef", "/");
        let task = r#"[{"id":"yoke-human","title":"Finish sign-in","status":"blocked","issue_type":"task","labels":["needs-you"]}]"#;
        fs::write(rig.dir.path().join("list.json"), task).unwrap();
        fs::write(rig.dir.path().join("show.json"), task).unwrap();
        rig.kitchen_cases(&format!(
            "  show) : > \"$(dirname \"$0\")/support/{}\"; cat \"$(dirname \"$0\")/show.json\" ;;",
            crate::stop::FILE
        ));
        let saved = Saved {
            problem: Some("Some tasks couldn't be checked.".into()),
            ..Saved::default()
        };
        store::write_json(&path(&rig.bridge), &saved).unwrap();

        sync_tasks_at(&rig.bridge, &|| true, Instant::now()).unwrap();

        let calls = rig.calls();
        assert!(
            calls
                .iter()
                .any(|call| call.first().is_some_and(|arg| arg == "show")),
            "the task detail read reached the remote Mac"
        );
        assert!(rig.bridge.store().dir().join(crate::stop::FILE).is_file());
        assert!(
            !calls
                .iter()
                .any(|call| call.first().is_some_and(|arg| arg == "comments")),
            "Stop must prevent the next remote read"
        );
        assert_eq!(load(&rig.bridge).unwrap().problem, saved.problem);
    }

    #[test]
    fn a_reply_an_earlier_version_held_is_published_once_and_its_item_goes() {
        let _sweep = lock_task_sweeps();
        let rig = crate::bridge::tests::Rig::new();
        rig.review_replies();
        let project = rig.project("box", "chef", "/work/chef");
        let asker = rig.project("box", "asker", "/work/asker");
        let offline = rig.project("down", "chef", "/work/other");
        // The request is in another project's thread, and long past the day replies are polled for.
        let dir = rig.bridge.store().dir().join("threads");
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(format!("{}.jsonl", asker.id)),
            serde_json::json!({"type": "sent", "id": "HELD", "at": 1, "text": "Is it out?", "to": project.id, "label": "AD"}).to_string() + "\n",
        )
        .unwrap();
        let replies = rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        // The replies are shown but can't be moved: what the thread holds settles their items.
        fs::write(replies.join("shown"), "in the way").unwrap();
        fs::write(replies.join("HELD.1.md"), "Checking.").unwrap();
        fs::write(replies.join("HELD.md"), "It is out.").unwrap();
        let need = Need {
            title: "Restore review".into(),
            steps: vec!["Check the Concierge.".into()],
        };
        for (id, project, source) in [
            (
                "progress",
                &project,
                "restore-reply-review/~/.yoke/replies/HELD.1.md",
            ),
            (
                "final",
                &project,
                "restore-reply-review/~/.yoke/replies/HELD.md",
            ),
            (
                "unasked",
                &project,
                "restore-reply-review/~/.yoke/replies/GONE.md",
            ),
            (
                "post",
                &project,
                "restore-reply-review/~/.yoke/outbox/p/a.md",
            ),
            (
                "offline",
                &offline,
                "restore-reply-review/~/.yoke/replies/OFF.md",
            ),
            ("other", &project, "manual"),
        ] {
            collect(&rig.bridge, id, &project.id, source, need.clone()).unwrap();
        }
        fs::write(
            dir.join(format!("{}.jsonl", offline.id)),
            serde_json::json!({"type": "sent", "id": "OFF", "at": 1, "text": "Hi", "to": offline.id, "label": "AD"}).to_string() + "\n",
        )
        .unwrap();

        let active = || -> Vec<String> {
            let items = read(&rig.bridge).unwrap().items;
            let left = items.into_iter().filter(|item| item.active);
            left.map(|item| item.id).collect()
        };
        let threads = crate::chat::Threads::new(rig.bridge.store().dir());
        sync_tasks(&rig.bridge, &threads, &|| false).unwrap();
        assert_eq!(active().len(), 6, "nothing is read while stopped");
        sync_tasks(&rig.bridge, &threads, &|| true).unwrap();
        assert_eq!(active(), ["offline", "other"]);
        assert!(replies.join("HELD.md").exists());
        // A later pass finds the same files and shows them no second time.
        threads
            .publish_held(&rig.bridge, &project.id, "HELD")
            .unwrap();
        let shown: Vec<_> = threads
            .load(&asker.id)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e {
                crate::chat::Event::Reply { text, .. } => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(shown, ["Checking.", "It is out."]);
        assert!(!rig.calls().iter().any(|call| call[0] == "ticket"));
    }

    #[test]
    fn held_reply_items_clear_when_their_files_disappear() {
        let rig = crate::bridge::tests::Rig::new();
        rig.review_replies();
        let project = rig.project("box", "chef", "/work/chef");
        let offline = rig.project("down", "chef", "/work/other");
        let need = Need {
            title: "Restore review".into(),
            steps: vec!["Check the Concierge.".into()],
        };
        let replies = rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(replies.join("msg-held_reply.1.md"), "Held progress").unwrap();
        fs::write(replies.join("msg-held_reply.md"), "Held final reply").unwrap();
        for (id, project, file) in [
            ("progress", &project, "msg-held_reply.1.md"),
            ("final", &project, "msg-held_reply.md"),
            ("offline", &offline, "offline.md"),
        ] {
            collect(
                &rig.bridge,
                id,
                &project.id,
                &format!("restore-reply-review/~/.yoke/replies/{file}"),
                need.clone(),
            )
            .unwrap();
        }
        collect(&rig.bridge, "other", &project.id, "manual", need).unwrap();

        let active = || {
            read(&rig.bridge)
                .unwrap()
                .items
                .into_iter()
                .filter(|item| item.active)
                .map(|item| item.id)
                .collect::<Vec<_>>()
        };
        archive_missing_held_replies(&rig.bridge, &|| true).unwrap();
        assert_eq!(active(), ["final", "offline", "other", "progress"]);

        fs::remove_file(replies.join("msg-held_reply.1.md")).unwrap();
        archive_missing_held_replies(&rig.bridge, &|| true).unwrap();
        assert_eq!(active(), ["final", "offline", "other"]);

        // A folder that can't be searched proves nothing about the files in it.
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&replies, fs::Permissions::from_mode(0o000)).unwrap();
        let checked = archive_missing_held_replies(&rig.bridge, &|| true);
        fs::set_permissions(&replies, fs::Permissions::from_mode(0o755)).unwrap();
        checked.unwrap();
        assert_eq!(active(), ["final", "offline", "other"]);

        // Without a replies folder there is no held file left to show.
        fs::remove_dir_all(&replies).unwrap();
        archive_missing_held_replies(&rig.bridge, &|| true).unwrap();
        assert_eq!(active(), ["offline", "other"]);
    }

    #[test]
    fn hands_task_intake_waits_for_a_running_bead_list_then_reads_its_own() {
        use crate::bridge::tests::{embedded_project, reads_in_turn};
        let _sweep = lock_task_sweeps();
        let (rig, p, manifest) = embedded_project(Duration::from_secs(3600));
        rig.review_replies();
        reads_in_turn(&rig, &p, &manifest, || {
            sync_tasks_at(&rig.bridge, &|| true, Instant::now()).unwrap();
        });
    }

    #[test]
    fn hands_task_intake_skips_disabled_review_or_ai() {
        let _sweep = lock_task_sweeps();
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

    fn sign_in_task() -> (crate::bridge::tests::Rig, crate::store::Project) {
        sign_in_task_in(crate::bridge::tests::Rig::new())
    }

    fn sign_in_task_in(
        rig: crate::bridge::tests::Rig,
    ) -> (crate::bridge::tests::Rig, crate::store::Project) {
        rig.review_replies();
        let project = rig.project("box", "chef", "/");
        let task = serde_json::json!({"id":"yoke-human","title":"Finish sign-in","description":"A browser sign-in is required.","status":"blocked","issue_type":"task","labels":["needs-you"],"updated_at":"2026-12-16T00:00:00Z"});
        let dump = serde_json::json!([task]).to_string();
        fs::write(rig.dir.path().join("list.json"), &dump).unwrap();
        fs::write(rig.dir.path().join("bead.json"), &dump).unwrap();
        rig.kitchen_cases("  show) cat \"$(dirname \"$0\")/bead.json\" ;;\n  comments) echo '[{\"author\":\"cook\",\"text\":\"Unblock: Open Accounts and finish browser sign-in.\"}]' ;;");
        (rig, project)
    }

    fn answer_task_review(rig: &crate::bridge::tests::Rig, mut verdict: serde_json::Value) {
        let (file, meta) = fs::read_dir(rig.bridge.store().dir().join("reply-reviews"))
            .unwrap()
            .map(|entry| {
                let file = entry.unwrap().path();
                let meta: serde_json::Value =
                    serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
                (file, meta)
            })
            .find(|(_, meta)| meta["verdict"].is_null())
            .expect("a review waiting for its answer");
        verdict["review_id"] = meta["id"].clone();
        verdict["candidate_hash"] = file.file_stem().unwrap().to_str().unwrap().into();
        let replies = rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        fs::write(
            replies.join(format!("{}.md", meta["id"].as_str().unwrap())),
            verdict.to_string(),
        )
        .unwrap();
    }

    #[test]
    fn a_task_label_waits_for_policy_review_and_resolved_tasks_leave_the_list() {
        let _sweep = lock_task_sweeps();
        let (rig, _) = sign_in_task();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        assert!(
            read(&rig.bridge).unwrap().items.is_empty(),
            "a label alone is not a reviewed human request"
        );
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"human-only","human_only":{"title":"Finish sign-in","steps":["Open Accounts and finish browser sign-in."]}}),
        );
        let swept = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        assert!(
            swept.warnings.is_empty(),
            "work that isn't urgent waits for the checklist, with no notice"
        );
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

    #[test]
    fn one_sweep_asks_about_every_task_in_one_ticket() {
        let _sweep = lock_task_sweeps();
        let (rig, _) = sign_in_task();
        let task = |id: &str| serde_json::json!({"id":id,"title":format!("Finish {id}"),"status":"blocked","issue_type":"task","labels":["needs-you"]});
        let ids = ["yoke-a", "yoke-b", "yoke-c"];
        fs::write(
            rig.dir.path().join("list.json"),
            serde_json::json!(ids.map(task)).to_string(),
        )
        .unwrap();
        for id in ids {
            let show = serde_json::json!([task(id)]).to_string();
            fs::write(rig.dir.path().join(format!("bead-{id}.json")), show).unwrap();
        }
        rig.kitchen_cases(
            "  show) cat \"$(dirname \"$0\")/bead-$2.json\" ;;\n  comments) echo '[]' ;;",
        );
        let now = Instant::now();
        for minute in 0..3 {
            let at = now + Duration::from_secs(61 * minute);
            let swept = sync_tasks_at(&rig.bridge, &|| true, at).unwrap();
            assert!(
                swept.problem.is_none(),
                "pending review asks nothing of the person"
            );
        }
        let calls = rig.calls();
        let tickets: Vec<_> = calls.iter().filter(|c| c[0] == "ticket").collect();
        assert_eq!(tickets.len(), 1);
        let text = tickets[0].join(" ");
        assert!(ids.iter().all(|id| text.contains(&format!("Finish {id}"))));
    }

    #[test]
    fn a_task_that_stopped_asking_since_the_list_was_read_is_not_reviewed() {
        let _sweep = lock_task_sweeps();
        for (change, reviewed) in [("", true), ("closed", false), ("label", false)] {
            let (rig, _) = sign_in_task();
            let show = rig.dir.path().join("bead.json");
            let mut task: serde_json::Value =
                serde_json::from_slice(&fs::read(&show).unwrap()).unwrap();
            match change {
                "closed" => task[0]["status"] = "closed".into(),
                "label" => task[0]["labels"] = serde_json::json!([]),
                _ => {}
            }
            fs::write(&show, task.to_string()).unwrap();
            sync_tasks_at(&rig.bridge, &|| true, Instant::now()).unwrap();
            let asked =
                |what: &str| (rig.calls().iter()).any(|c| c.first().is_some_and(|a| a == what));
            assert!(asked("show"), "{change}: it read the task");
            assert_eq!(asked("ticket"), reviewed, "{change}");
        }
    }

    /// The asks Yoke ticketed to agents: who to, and what.
    fn asks(rig: &crate::bridge::tests::Rig) -> Vec<(String, String)> {
        (rig.calls().into_iter())
            .filter(|c| c.first().is_some_and(|a| a == "ticket"))
            .filter_map(|c| {
                let at = c.iter().position(|a| a == "--")?;
                let (to, body) = (c.get(at + 1)?, c.get(at + 2)?);
                body.starts_with("Yoke, not a person, asks:")
                    .then(|| (to.clone(), body.clone()))
            })
            .collect()
    }

    #[test]
    fn a_rejected_unblock_s_correction_goes_to_its_author_once() {
        let _sweep = lock_task_sweeps();
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","active":null},{"name":"cook","role":"eng","state":"idle","active":null}]}"#,
        );
        let (rig, _) = sign_in_task_in(rig);
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        answer_task_review(
            &rig,
            serde_json::json!({"allow":false,"reason":"no recommendation","replacement_basis":"Unblock: Open Accounts and finish browser sign-in.","replacement":"Unblock:\nThe blocker: sign-in.\nProposed fix: sign in from Accounts.\nWhat you can do: press Sign in."}),
        );
        for minute in 1..4 {
            sync_tasks_at(
                &rig.bridge,
                &|| true,
                now + Duration::from_secs(61 * minute),
            )
            .unwrap();
        }
        let asks = asks(&rig);
        assert_eq!(asks.len(), 1, "{asks:?}");
        assert_eq!(asks[0].0, "cook", "the author of the latest Unblock");
        assert!(asks[0].1.contains("task-human"), "{}", asks[0].1);
        assert!(
            asks[0].1.contains("Proposed fix: sign in from Accounts."),
            "{}",
            asks[0].1
        );
    }

    #[test]
    fn a_correction_the_swarm_refused_goes_at_a_later_sweep_once() {
        let _sweep = lock_task_sweeps();
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle","active":null},{"name":"cook","role":"eng","state":"idle","active":null}]}"#,
        );
        let (rig, _) = sign_in_task_in(rig);
        // Unchanged since it was read, so a sweep that has settled it doesn't read it again.
        let task = serde_json::json!({"id":"yoke-human","title":"Finish sign-in","status":"blocked","issue_type":"task","labels":["needs-you"],"updated_at":"2026-12-16T00:00:00Z","comment_count":1});
        fs::write(
            rig.dir.path().join("list.json"),
            serde_json::json!([task]).to_string(),
        )
        .unwrap();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        answer_task_review(
            &rig,
            serde_json::json!({"allow":false,"reason":"no recommendation","replacement_basis":"Unblock: Open Accounts and finish browser sign-in.","replacement":"Unblock:\nThe blocker: sign-in.\nProposed fix: sign in from Accounts.\nWhat you can do: press Sign in."}),
        );
        let refused = rig.dir.path().join("ticket-refused");
        fs::write(&refused, "ERR_USAGE bad\n").unwrap();
        // The verdict is read at the first sweep and final from the second.
        for minute in 1..3 {
            sync_tasks_at(
                &rig.bridge,
                &|| true,
                now + Duration::from_secs(61 * minute),
            )
            .unwrap();
        }
        let tried = asks(&rig).len();
        assert!(tried > 0, "the sweeps tried to send it");
        fs::remove_file(&refused).unwrap();
        for minute in 3..6 {
            sync_tasks_at(
                &rig.bridge,
                &|| true,
                now + Duration::from_secs(61 * minute),
            )
            .unwrap();
        }
        let asks = asks(&rig);
        assert_eq!(
            asks.len(),
            tried + 1,
            "sent once after the refusal: {asks:?}"
        );
        assert_eq!(asks[tried].0, "cook");
    }

    #[test]
    fn an_allowed_review_or_one_without_a_correction_asks_no_one() {
        let _sweep = lock_task_sweeps();
        for verdict in [
            serde_json::json!({"allow":true,"reason":"fine","human_only":{"title":"Finish sign-in","steps":["Open Accounts."]}}),
            serde_json::json!({"allow":false,"reason":"can't be corrected faithfully"}),
        ] {
            let (rig, _) = sign_in_task();
            let now = Instant::now();
            sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
            answer_task_review(&rig, verdict);
            sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
            assert!(asks(&rig).is_empty(), "{:?}", asks(&rig));
        }
    }

    #[test]
    fn an_unchanged_reviewed_task_is_not_read_again() {
        let _sweep = lock_task_sweeps();
        let (rig, _) = sign_in_task();
        let list = |updated: &str, comments: u64| {
            let task = serde_json::json!({"id":"yoke-human","title":"Finish sign-in","status":"blocked","issue_type":"task","labels":["needs-you"],"updated_at":updated,"comment_count":comments});
            fs::write(
                rig.dir.path().join("list.json"),
                serde_json::json!([task]).to_string(),
            )
            .unwrap();
        };
        let reads = || {
            rig.calls()
                .iter()
                .filter(|call| call.first().is_some_and(|arg| arg == "show"))
                .count()
        };
        list("2026-12-16T00:00:00Z", 1);
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"human-only","human_only":{"title":"Finish sign-in","steps":["Open Accounts and finish browser sign-in."]}}),
        );
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        assert_eq!(
            reads(),
            1,
            "a review is waited for without reading its task again"
        );

        // The verdict came in while that sweep read the review, so it is kept from the next one.
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(122)).unwrap();
        assert_eq!(reads(), 1);
        let swept = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(183)).unwrap();
        assert_eq!(reads(), 1, "an unchanged task isn't read again");
        assert!(swept.problem.is_none());
        assert!(swept.items.len() == 1 && swept.items[0].active);

        let reviews = rig.bridge.store().dir().join("reply-reviews");
        let records: Vec<_> = fs::read_dir(&reviews)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        let kept: Vec<_> = records.iter().map(|r| fs::read(r).unwrap()).collect();
        for record in &records {
            fs::remove_file(record).unwrap();
        }
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(244)).unwrap();
        assert_eq!(
            reads(),
            2,
            "a task whose review record is gone is read again"
        );
        for (record, bytes) in records.iter().zip(&kept) {
            fs::write(record, bytes).unwrap();
        }

        list("2026-12-16T00:00:00Z", 2);
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(305)).unwrap();
        assert_eq!(reads(), 3, "a new comment is read");
        list("2026-12-17T00:00:00Z", 2);
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(366)).unwrap();
        assert_eq!(reads(), 4, "a changed task is read");
    }

    /// Lists open tasks `p-0`, `p-1`… that need the person, with these many comments each.
    fn list_asks(rig: &crate::bridge::tests::Rig, counts: &[usize]) {
        let mut tasks = Vec::new();
        for (n, count) in counts.iter().enumerate() {
            let id = format!("p-{n}");
            let said: Vec<_> = (1..=*count)
                .map(|c| serde_json::json!({"author":"cook","text":format!("Unblock: Do step {c} of {id}.")}))
                .collect();
            tasks.push(serde_json::json!({"id":id,"title":format!("Ask {n}"),"status":"blocked","issue_type":"task","labels":["needs-you"],"updated_at":"2026-12-16T00:00:00Z","comment_count":count}));
            for (file, body) in [
                (format!("comments-{id}.json"), serde_json::json!(said)),
                (format!("show-{id}.json"), serde_json::json!([tasks[n]])),
            ] {
                fs::write(rig.dir.path().join(file), body.to_string()).unwrap();
            }
        }
        let list = serde_json::Value::from(tasks).to_string();
        fs::write(rig.dir.path().join("list.json"), list).unwrap();
        rig.kitchen_cases("  show) cat \"$(dirname \"$0\")/show-$2.json\" ;;");
    }

    /// How many times each bd command that reads tasks one by one, or all at once, has run.
    fn bd_runs(rig: &crate::bridge::tests::Rig) -> [usize; 3] {
        let calls = rig.calls();
        ["show", "comments", "export"]
            .map(|what| calls.iter().filter(|call| call[0] == what).count())
    }

    /// Which of the tasks `list_asks` made each review ticket covers, in the order they went.
    fn asked(rig: &crate::bridge::tests::Rig) -> Vec<Vec<&'static str>> {
        (rig.calls().iter().flatten())
            .filter(|arg| arg.contains("Automatic adversarial quality review"))
            .map(|text| {
                (["p-0", "p-1", "p-2", "p-3"].into_iter())
                    .filter(|id| text.contains(&format!("/{id}\"")))
                    .collect()
            })
            .collect()
    }

    /// The Concierge allows every task it was asked about.
    fn answer_reviews(rig: &crate::bridge::tests::Rig) {
        let mut answers: BTreeMap<String, Vec<serde_json::Value>> = BTreeMap::new();
        for file in fs::read_dir(rig.bridge.store().dir().join("reply-reviews")).unwrap() {
            let file = file.unwrap().path();
            let review: serde_json::Value =
                serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            let id = review["id"].as_str().unwrap().to_string();
            if !id.is_empty() {
                let hash = file.file_stem().unwrap().to_str().unwrap();
                let verdict = serde_json::json!({"review_id":id,"candidate_hash":hash,"allow":true,"reason":"fine"});
                answers.entry(id).or_default().push(verdict);
            }
        }
        let replies = rig.dir.path().join(".yoke/replies");
        fs::create_dir_all(&replies).unwrap();
        for (id, verdicts) in answers {
            let text = serde_json::Value::from(verdicts).to_string();
            fs::write(replies.join(format!("{id}.md")), text).unwrap();
        }
    }

    #[test]
    fn many_asks_comments_are_read_in_one_bd_run_and_not_again_while_their_reviews_wait() {
        let _sweep = lock_task_sweeps();
        let rig = crate::bridge::tests::Rig::new();
        rig.review_replies();
        rig.project("box", "chef", "/");
        let start = Instant::now();
        let sweep = |minute: u64| {
            let at = start + Duration::from_secs(61 * minute);
            sync_tasks_at(&rig.bridge, &|| true, at).unwrap()
        };
        list_asks(&rig, &[1, 2, 1, 1]);
        sweep(0);
        assert_eq!(bd_runs(&rig), [4, 0, 1], "one export for all four");
        assert_eq!(asked(&rig), [vec!["p-0", "p-1", "p-2", "p-3"]]);
        let lists = rig.calls().iter().filter(|c| c[0] == "list").count();
        assert_eq!(lists, 1, "the list the sweep read says what is due");
        let sent = rig.calls().concat().join("\n");
        for step in ["1 of p-0", "2 of p-1", "1 of p-2", "1 of p-3"] {
            let step = format!("Unblock: Do step {step}.");
            assert!(sent.contains(&step), "a review was asked about {step}");
        }

        let swept = sweep(1);
        assert_eq!(bd_runs(&rig), [4, 0, 1], "no verdict yet, and no new read");
        assert!(
            swept.problem.is_none(),
            "a background review asks nothing of the person"
        );

        list_asks(&rig, &[1, 2, 1, 2]);
        sweep(2);
        assert_eq!(bd_runs(&rig), [5, 1, 1], "only the changed task is read");
        assert_eq!(asked(&rig).len(), 1, "the first ticket is still unread");

        answer_reviews(&rig);
        sweep(3);
        assert_eq!(bd_runs(&rig), [5, 1, 1], "its answer needs no new read");
        assert_eq!(asked(&rig)[1..], [vec!["p-3"]]);
    }

    #[test]
    fn asks_whose_comments_cant_be_read_together_are_not_reviewed_without_them() {
        let _sweep = lock_task_sweeps();
        let rig = crate::bridge::tests::Rig::new();
        rig.review_replies();
        rig.project("box", "chef", "/");
        let start = Instant::now();
        list_asks(&rig, &[1, 1, 1, 1]);
        fs::write(rig.dir.path().join("export-fails"), "").unwrap();
        let swept = sync_tasks_at(&rig.bridge, &|| true, start).unwrap();
        assert_eq!(bd_runs(&rig), [2, 2, 1], "a couple are read alone");
        assert_eq!(asked(&rig), [vec!["p-0", "p-1"]]);
        assert!(
            swept.problem.is_none(),
            "unread comments are retried without asking the person"
        );

        // The two left are read at the next sweep, few enough to be read alone.
        sync_tasks_at(&rig.bridge, &|| true, start + Duration::from_secs(61)).unwrap();
        assert_eq!(bd_runs(&rig), [4, 4, 1]);
        assert_eq!(asked(&rig).len(), 1, "the first ticket is still unread");
        answer_reviews(&rig);
        sync_tasks_at(&rig.bridge, &|| true, start + Duration::from_secs(122)).unwrap();
        assert_eq!(asked(&rig)[1..], [vec!["p-2", "p-3"]]);
    }

    #[test]
    fn asks_that_cant_be_read_dont_keep_the_others_from_review_while_the_export_fails() {
        let _sweep = lock_task_sweeps();
        let rig = crate::bridge::tests::Rig::new();
        rig.review_replies();
        rig.project("box", "chef", "/");
        let start = Instant::now();
        list_asks(&rig, &[1, 1, 1, 1]);
        fs::write(rig.dir.path().join("export-fails"), "").unwrap();
        for unreadable in ["comments-p-0.json", "comments-p-1.json"] {
            fs::write(rig.dir.path().join(unreadable), "not json").unwrap();
        }
        sync_tasks_at(&rig.bridge, &|| true, start).unwrap();
        assert_eq!(reviews_sent(&rig), 0);
        sync_tasks_at(&rig.bridge, &|| true, start + Duration::from_secs(61)).unwrap();
        let others = [vec!["p-2", "p-3"]];
        assert_eq!(asked(&rig), others, "the other two had their turn");
    }

    const ASK: &str = "Unblock: Open Accounts and finish browser sign-in.";
    const NOTE: &str = "Log: stale-claim triage, released the claim.";

    /// What bd answers about the one labelled task.
    fn set_task(
        rig: &crate::bridge::tests::Rig,
        (title, description, updated): (&str, &str, &str),
        labels: &[&str],
        comments: &[&str],
    ) {
        let task = serde_json::json!([{"id":"yoke-human","title":title,"description":description,"status":"blocked","issue_type":"task","labels":labels,"updated_at":updated,"comment_count":comments.len()}]);
        let comments: Vec<_> = (comments.iter())
            .map(|text| serde_json::json!({"author":"cook","text":text}))
            .collect();
        for (file, body) in [
            ("list.json", task.clone()),
            ("bead.json", task),
            ("comments.json", comments.into()),
        ] {
            fs::write(rig.dir.path().join(file), body.to_string()).unwrap();
        }
        rig.kitchen_cases("  show) cat \"$(dirname \"$0\")/bead.json\" ;;\n  comments) cat \"$(dirname \"$0\")/comments.json\" ;;");
    }

    fn reviews_sent(rig: &crate::bridge::tests::Rig) -> usize {
        (rig.calls().iter().flatten())
            .filter(|arg| arg.contains("Automatic adversarial quality review"))
            .count()
    }

    fn rejected_correction_keeps_the_original_ask(quoted: bool) {
        let _sweep = lock_task_sweeps();
        let (rig, project) = sign_in_task();
        let original = if quoted {
            "Unblock: <!-- yoke:needs-answer -->\nThe migration is done. What you can do: sign in to the live project now."
        } else {
            "Unblock: The migration is done. What you can do: sign in to the live project now."
        };
        set_task(&rig, ("Test the live sign-in", "An invited person must test sign-in.", "today"),
            &["needs-you"], &["Unblock: Wait for task-move, which is open.",
                "Log: The project is live and its member admitted; task-move is open only for a second-Mac check.", original]);
        for file in ["list.json", "bead.json"] {
            let path = rig.dir.path().join(file);
            let mut tasks: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            tasks[0]["priority"] = 0.into();
            fs::write(path, tasks.to_string()).unwrap();
        }
        let source = format!("task/{}/yoke-human", project.id);
        // An active handled item hides its task from Needs you. Reusing the stale wait's
        // acknowledgement would leave neither a pending Hands item nor the original task.
        collect(
            &rig.bridge,
            "stale",
            &project.id,
            &source,
            Need {
                title: "Wait for the move".into(),
                steps: vec!["Do nothing yet.".into()],
            },
        )
        .unwrap();
        set_done(&rig.bridge, "stale", true).unwrap();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        answer_task_review(
            &rig,
            serde_json::json!({"allow":false,"reason":"The related task is still open.",
            "replacement_basis":quoted.then_some(original),
            "replacement":"Unblock: Still on staging. What you can do: nothing yet.",
            "human_only":{"title":"Wait for the move","steps":["Do nothing yet."]}}),
        );
        let swept = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        assert_eq!(
            asks(&rig).len(),
            usize::from(quoted),
            "only a quoted proposal is forwarded for author verification"
        );
        if quoted {
            assert!(
                !asks(&rig)[0].1.contains("<!-- yoke:needs-answer -->"),
                "internal attention metadata must not become tracker comment text"
            );
        }
        assert_eq!(
            swept.warnings.len(),
            1,
            "the marker-free P0 ask keeps urgent attention"
        );
        for snapshot in [
            swept,
            sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(122)).unwrap(),
        ] {
            assert!(
                snapshot.items.iter().all(|i| !i.active),
                "stale checklist items must not hide the original task row"
            );
            assert!(
                snapshot.problem.is_none(),
                "the actionable task needs no global notice"
            );
        }
        assert_eq!(reviews_sent(&rig), 1);
        let comments = fs::read_to_string(rig.dir.path().join("comments.json")).unwrap();
        let comments: serde_json::Value = serde_json::from_str(&comments).unwrap();
        assert_eq!(
            comments.as_array().unwrap().last().unwrap()["text"],
            original
        );
        fs::write(rig.dir.path().join("list.json"), "[]").unwrap();
        let closed = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(183)).unwrap();
        assert!(closed.items.iter().all(|i| !i.active));
        assert!(
            closed.problem.is_none(),
            "resolved work can leave attention"
        );
    }

    #[test]
    fn an_unsupported_correction_keeps_the_original_p0_ask_and_attention() {
        rejected_correction_keeps_the_original_ask(false);
    }

    #[test]
    fn a_quoted_proposal_keeps_the_original_p0_ask_until_its_author_corrects_it() {
        rejected_correction_keeps_the_original_ask(true);
    }

    #[test]
    fn audit_evidence_is_review_context_but_priority_is_part_of_the_ask() {
        let mut detail = crate::beads::BeadDetail {
            bead: serde_json::from_value(
                serde_json::json!({"id":"yoke-human","title":"Test sign-in","priority":0}),
            )
            .unwrap(),
            comments: vec![
                crate::beads::Comment {
                    author: "cook".into(),
                    created_at: None,
                    text: "Unblock: Sign in to the live project.".into(),
                },
                crate::beads::Comment {
                    author: "cook".into(),
                    created_at: None,
                    text: "Log: The migration is done; a second-Mac check remains.".into(),
                },
            ],
        };
        let text = task_candidate(&detail);
        let data: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(data["priority"], 0);
        assert!(data["evidence"][0]["text"]
            .as_str()
            .unwrap()
            .contains("migration is done"));
        let hash = crate::reply_review::key("p", "task/p/yoke-human", &text, "policy");
        detail.comments[1].text = format!("Log: {} not live after all.", "x".repeat(4000));
        let oversized: serde_json::Value = serde_json::from_str(&task_candidate(&detail)).unwrap();
        assert!(oversized["evidence"].as_array().unwrap().is_empty());
        detail.comments[1].text = "Log: Another routine update.".into();
        assert_eq!(
            hash,
            crate::reply_review::key("p", "task/p/yoke-human", &task_candidate(&detail), "policy")
        );
        detail.bead.priority = Some(1);
        assert_ne!(
            hash,
            crate::reply_review::key("p", "task/p/yoke-human", &task_candidate(&detail), "policy")
        );
    }

    #[test]
    fn an_older_note_never_stands_in_for_a_newer_oversized_one() {
        let _sweep = lock_task_sweeps();
        let migrated = "Log: Migration complete.";
        let rollback = format!("Log: Rolled back. {}", "x".repeat(4000));
        let newest = "Log: Old service restarted.";
        for (basis, forwarded) in [(migrated, 0), (newest, 1)] {
            let (rig, _) = sign_in_task();
            let now = Instant::now();
            let sweep = |n: u64| {
                sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61 * n)).unwrap()
            };
            let task = ("Sign in", "Human sign-in", "today");
            let mut comments = vec![ASK, migrated, rollback.as_str(), newest];
            set_task(&rig, task, &["needs-you"], &comments);
            sweep(0);
            answer_task_review(
                &rig,
                serde_json::json!({"allow":false,"reason":"The facts changed.",
                    "replacement_basis":basis,"replacement":"Unblock: Sign in again."}),
            );
            sweep(1);
            assert_eq!(asks(&rig).len(), forwarded, "{basis}");
            comments.push(NOTE);
            set_task(&rig, task, &["needs-you"], &comments);
            sweep(2);
            assert_eq!(reviews_sent(&rig), 1, "a log note alone asks for no review");
        }
    }

    #[test]
    fn raising_priority_reviews_an_otherwise_unchanged_ask_again() {
        let _sweep = lock_task_sweeps();
        let (rig, _) = sign_in_task();
        set_task(
            &rig,
            ("Sign in", "Human sign-in", "today"),
            &["needs-you"],
            &[ASK],
        );
        let now = Instant::now();
        let sweep = |n: u64| {
            sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61 * n)).unwrap()
        };
        sweep(0);
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"human-only","human_only":{"title":"Sign in","steps":["Finish sign-in."]}}),
        );
        sweep(1);
        sweep(2);
        assert_eq!(reviews_sent(&rig), 1);
        for file in ["list.json", "bead.json"] {
            let path = rig.dir.path().join(file);
            let mut tasks: serde_json::Value =
                serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            tasks[0]["priority"] = 0.into();
            fs::write(path, tasks.to_string()).unwrap();
        }
        sweep(3);
        assert_eq!(reviews_sent(&rig), 2);
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"human-only","human_only":{"title":"Sign in","steps":["Finish sign-in."]}}),
        );
        assert_eq!(sweep(4).warnings.len(), 1);
    }

    #[test]
    fn only_a_changed_ask_sends_a_reviewed_task_for_review_again() {
        let _sweep = lock_task_sweeps();
        let (rig, _) = sign_in_task();
        let start = Instant::now();
        let mut minute = 0;
        let mut sweep = || {
            minute += 1;
            let at = start + Duration::from_secs(61 * minute);
            sync_tasks_at(&rig.bridge, &|| true, at).unwrap()
        };
        let first = ("Finish sign-in", "Sign in.", "2026-12-16T00:00:00Z");
        let later = ("Finish sign-in", "Sign in.", "2026-12-17T00:00:00Z");
        let retitled = ("Finish the sign-in", "Sign in.", "2026-12-18T00:00:00Z");
        let described = (retitled.0, "Sign in today.", "2026-12-19T00:00:00Z");
        let only = ["needs-you"].as_slice();
        let held = ["needs-you", "discussion"].as_slice();
        let other = "Unblock: Approve the sign-in on your phone.";
        let question = "Log: tried again. Is the account still open?";
        let inline = "Log: tried again. Unblock: Open Settings instead.";
        let mut sent = 0;
        for (what, task, labels, comments, reviewed) in [
            ("a first ask", first, only, vec![ASK], true),
            (
                "a log note and a released claim",
                later,
                only,
                vec![ASK, NOTE],
                false,
            ),
            ("a title", retitled, only, vec![ASK, NOTE], true),
            ("a description", described, only, vec![ASK, NOTE], true),
            ("a hold label", described, held, vec![ASK, NOTE], true),
            (
                "another Unblock",
                described,
                held,
                vec![ASK, NOTE, other],
                true,
            ),
            (
                "the first Unblock's words, posted again after another",
                described,
                held,
                vec![ASK, NOTE, other, ASK],
                true,
            ),
            (
                "a log note that asks a question",
                described,
                held,
                vec![ASK, NOTE, other, ASK, question],
                true,
            ),
            (
                "a log note with an Unblock",
                described,
                held,
                vec![ASK, NOTE, other, ASK, question, inline],
                true,
            ),
        ] {
            set_task(&rig, task, labels, &comments);
            let swept = sweep();
            sent += usize::from(reviewed);
            assert_eq!(reviews_sent(&rig), sent, "{what}");
            if reviewed {
                answer_task_review(
                    &rig,
                    serde_json::json!({"allow":true,"reason":"human-only","human_only":{"title":"Finish sign-in","steps":["Open Accounts and finish browser sign-in."]}}),
                );
                // Read at the first sweep, and kept from the second.
                sweep();
                sweep();
            } else {
                assert!(swept.problem.is_none(), "{what}");
                assert_eq!(swept.items.iter().filter(|i| i.active).count(), 1, "{what}");
            }
        }
    }

    /// The Board's cases (`src/boardAudit.test.ts`): a note the Board files in the audit log is
    /// one the review skips, and a comment the Board keeps in Comments is one it reads.
    #[test]
    fn a_log_note_is_what_the_board_files_in_the_audit_log() {
        for text in [
            "Log: Tests pass at 78a7916a.",
            "log : Handoff to iris.\n\nBranch pushed.",
        ] {
            assert!(is_log_note(text), "{text:?}");
        }
        for text in [
            "Tests pass.\n\nUnblock: approve the staging deployment.",
            "Unblock : approve the staging deployment.",
            "Please choose blue or green.",
            "PR #966 queued at 78a7916a.",
            "The log: it's empty.",
            "Log: Tests pass.\n\nUnblock: approve the staging deployment.",
            "Log: checked it again. Unblock: approve the staging deployment.",
            "Log: Tests pass. Should the chip read High risk?",
        ] {
            assert!(!is_log_note(text), "{text:?}");
        }
    }

    #[test]
    fn a_log_note_never_turns_a_rejected_ask_into_a_passed_one() {
        let _sweep = lock_task_sweeps();
        let (rig, _) = sign_in_task();
        let start = Instant::now();
        let sweep = |minute: u64| {
            let at = start + Duration::from_secs(61 * minute);
            sync_tasks_at(&rig.bridge, &|| true, at).unwrap()
        };
        let task = ("Finish sign-in", "Sign in.", "2026-12-16T00:00:00Z");
        let corrected = "Unblock: Press Sign in under Accounts.";
        set_task(&rig, task, &["needs-you"], &[ASK]);
        sweep(0);
        answer_task_review(
            &rig,
            serde_json::json!({"allow":false,"reason":"no recommendation","replacement_basis":"Unblock: Open Accounts and finish browser sign-in.","replacement":corrected}),
        );
        sweep(1);
        set_task(&rig, task, &["needs-you"], &[ASK, NOTE]);
        assert!(sweep(2).items.is_empty(), "still rejected");
        assert_eq!(reviews_sent(&rig), 1);
        set_task(&rig, task, &["needs-you"], &[ASK, NOTE, corrected]);
        sweep(3);
        assert_eq!(reviews_sent(&rig), 2, "the posted correction is reviewed");
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"The corrected action is supported.",
                "human_only":{"title":"Finish sign-in","steps":["Open Accounts and press Sign in."]}}),
        );
        let corrected = sweep(4);
        assert!(corrected.problem.is_none());
        assert!(corrected
            .items
            .iter()
            .any(|item| item.active && item.need.steps == ["Open Accounts and press Sign in."]));
    }

    #[test]
    fn a_late_verdict_on_a_review_that_ran_out_of_time_reaches_the_list() {
        let _sweep = lock_task_sweeps();
        let (rig, _) = sign_in_task();
        let task = serde_json::json!({"id":"yoke-human","title":"Finish sign-in","status":"blocked","issue_type":"task","labels":["needs-you"],"updated_at":"2026-12-16T00:00:00Z","comment_count":1});
        fs::write(
            rig.dir.path().join("list.json"),
            serde_json::json!([task]).to_string(),
        )
        .unwrap();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        let record = fs::read_dir(rig.bridge.store().dir().join("reply-reviews"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let mut review: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&record).unwrap()).unwrap();
        // Out of time, with its one retry spent: settled, with no verdict.
        review["at"] = 1.into();
        review["retried"] = true.into();
        review["sent"] = true.into();
        fs::write(&record, review.to_string()).unwrap();
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        assert!(read(&rig.bridge).unwrap().items.is_empty());

        let hash = record.file_stem().unwrap().to_str().unwrap();
        review["verdict"] = serde_json::json!({"review_id":review["id"],"candidate_hash":hash,"allow":true,"reason":"human-only","human_only":{"title":"Finish sign-in","steps":["Open Accounts and finish browser sign-in."]}});
        fs::write(&record, review.to_string()).unwrap();
        let swept = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(122)).unwrap();
        assert!(
            swept.items.len() == 1 && swept.items[0].active,
            "a verdict that lands late still puts the task on the list"
        );
    }

    #[test]
    fn a_task_whose_item_couldnt_be_kept_says_where_its_steps_are() {
        const FALLBACK: &str = include_str!("../../test-fixtures/hands-review-fallback.json");
        let _sweep = lock_task_sweeps();
        let (rig, project) = sign_in_task();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"human-only","human_only":{"title":"x".repeat(MAX_TITLE + 1),"steps":["Open Accounts."]}}),
        );
        sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        let snapshot = read(&rig.bridge).unwrap();
        assert!(snapshot.items.is_empty());
        let problem = snapshot
            .problem
            .as_deref()
            .expect("the person must open the task");
        assert!(problem.contains("Finish sign-in"), "{problem}");
        assert!(problem.contains("task-human"), "{problem}");
        assert!(problem.contains("Open the task"), "{problem}");
        let mut actual = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(actual["task_problems"][0]["project"], project.id);
        // Project ids are generated by the isolated store; the shared consumer fixture uses p.
        actual["task_problems"][0]["project"] = "p".into();
        assert_eq!(
            actual,
            serde_json::from_str::<serde_json::Value>(FALLBACK).unwrap()
        );
        rig.bridge.set_ai_enabled(false).unwrap();
        let disabled =
            sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(122)).unwrap();
        assert_eq!(
            disabled.problem, snapshot.problem,
            "switching review off is not a checked resolution"
        );
        assert_eq!(disabled.task_problems.len(), 1);
        rig.bridge.set_ai_enabled(true).unwrap();
        // A later automatic read cannot erase a known action, including across reloads.
        let list = fs::read_to_string(rig.dir.path().join("list.json")).unwrap();
        fs::write(rig.dir.path().join("list.json"), "not json").unwrap();
        let unread = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(183)).unwrap();
        assert_eq!(unread.problem, snapshot.problem);
        assert_eq!(unread.task_problems[0].project, project.id);
        assert_eq!(read(&rig.bridge).unwrap().problem, snapshot.problem);
        fs::write(rig.dir.path().join("list.json"), list).unwrap();
        fs::write(rig.dir.path().join("bead.json"), "not json").unwrap();
        let unread_detail =
            sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(244)).unwrap();
        assert_eq!(unread_detail.problem, snapshot.problem);
        assert_eq!(unread_detail.task_problems[0].project, project.id);
        fs::write(rig.dir.path().join("list.json"), "[]").unwrap();
        let closed = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(305)).unwrap();
        assert!(closed.task_problems.is_empty());
        assert!(
            closed.problem.is_none(),
            "a successful list retires the resolved request"
        );
    }

    #[test]
    fn a_saved_background_review_notice_is_not_an_inbox_action() {
        let rig = crate::bridge::tests::Rig::new();
        for problem in [
            "Some tasks are still being reviewed or couldn't be checked.",
            "Some tasks couldn't be checked.",
            "Some tasks' steps couldn't be added here; they're on the task.",
            "Some tasks are still being reviewed or couldn't be checked. Some tasks' steps couldn't be added here; they're on the task.",
        ] {
            let saved = Saved { problem: Some(problem.into()), ..Saved::default() };
            store::write_json(&path(&rig.bridge), &saved).unwrap();
            assert!(read(&rig.bridge).unwrap().problem.is_none(), "{problem}");
        }
        let named =
            "Some tasks need a decision (task-human, Project): Open the task for its steps.";
        let saved = Saved {
            problem: Some(named.into()),
            ..Saved::default()
        };
        store::write_json(&path(&rig.bridge), &saved).unwrap();
        assert_eq!(read(&rig.bridge).unwrap().problem.as_deref(), Some(named));
    }

    #[test]
    fn a_removed_projects_items_leave_the_list() {
        let _sweep = lock_task_sweeps();
        let (rig, project) = sign_in_task();
        for (id, from) in [("kept", project.id.as_str()), ("gone", "removed-project")] {
            collect(
                &rig.bridge,
                id,
                from,
                &format!("reply/{from}"),
                need("Open Accounts."),
            )
            .unwrap();
        }
        sync_tasks_at(&rig.bridge, &|| true, Instant::now()).unwrap();
        let active: Vec<_> = (read(&rig.bridge).unwrap().items.into_iter())
            .filter(|i| i.active)
            .map(|i| i.id)
            .collect();
        assert_eq!(active, ["kept"]);
    }

    #[test]
    fn hands_sweep_surfaces_a_warning_once_without_inventing_an_action() {
        let _sweep = lock_task_sweeps();
        let (rig, project) = sign_in_task();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"Sign-in expires shortly.","urgent":true}),
        );

        let warnings = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        assert_eq!(
            serde_json::to_value(warnings.warnings).unwrap(),
            serde_json::json!([{"project":project.id,"title":"Finish sign-in","body":"Needs you soon. It's on the Board."}]),
        );
        assert!(read(&rig.bridge).unwrap().items.is_empty());
        let warnings =
            sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(122)).unwrap();
        assert_eq!(
            serde_json::to_value(warnings.warnings).unwrap(),
            serde_json::json!([])
        );
    }

    #[test]
    fn an_urgent_request_is_surfaced_once_and_still_kept_on_the_checklist() {
        let _sweep = lock_task_sweeps();
        let (rig, project) = sign_in_task();
        let now = Instant::now();
        sync_tasks_at(&rig.bridge, &|| true, now).unwrap();
        answer_task_review(
            &rig,
            serde_json::json!({"allow":true,"reason":"Sign-in expires today.","urgent":true,"human_only":{"title":"Finish sign-in","steps":["Open Accounts and finish browser sign-in."]}}),
        );
        let swept = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(61)).unwrap();
        assert_eq!(
            serde_json::to_value(&swept.warnings).unwrap(),
            serde_json::json!([{"project":project.id,"title":"Finish sign-in","body":"Needs you soon. It's on the Board."}]),
        );
        assert_eq!(swept.items.len(), 1);
        assert!(swept.items[0].active);
        let again = sync_tasks_at(&rig.bridge, &|| true, now + Duration::from_secs(122)).unwrap();
        assert!(again.warnings.is_empty(), "surfaced once");
        assert_eq!(again.items.len(), 1);
    }

    #[test]
    fn hands_pending_review_keeps_the_current_item_and_leaves_old_revisions_inactive() {
        let _sweep = lock_task_sweeps();
        let (rig, project) = sign_in_task();
        let source = format!("task/{}/yoke-human", project.id);
        for (id, step) in [
            ("old", "Open the old portal."),
            ("current", "Open Accounts."),
        ] {
            collect(
                &rig.bridge,
                id,
                &project.id,
                &source,
                Need {
                    title: "Finish sign-in".into(),
                    steps: vec![step.into()],
                },
            )
            .unwrap();
        }
        set_done(&rig.bridge, "old", true).unwrap();

        sync_tasks_at(&rig.bridge, &|| true, Instant::now()).unwrap();
        let snapshot = read(&rig.bridge).unwrap();
        assert!(
            snapshot.problem.is_none(),
            "the new revision waits on its reviewer, not the person"
        );
        assert_eq!(
            snapshot
                .items
                .iter()
                .filter(|i| i.active)
                .map(|i| i.id.as_str())
                .collect::<Vec<_>>(),
            ["current"]
        );
        assert!(snapshot.items.iter().any(|i| i.id == "old" && i.done));
    }
}
