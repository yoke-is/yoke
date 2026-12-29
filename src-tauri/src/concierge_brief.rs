//! Each project's Concierge learns the project's id, and how to answer in its Yoke thread, from
//! one ticket marked as Yoke's, once per swarm engine. Otherwise only a message Yoke itself sends
//! carries them, in its preamble, so a Concierge that gets its work as plain kitchen tickets
//! (another agent ticketing it straight, as on a worker Mac) has no way to answer in the thread.
//!
//! The host's Mac looks at each project it hosts, and for a swarm whose engine it hasn't briefed
//! yet (`concierge-briefs.json`, project id to engine id), tickets the Concierge. Nothing is
//! looked at or sent while everything is stopped.

use std::collections::BTreeMap;
use std::time::Duration;

use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::store::{read_json, write_json, Project};

pub const EVERY: Duration = Duration::from_secs(5 * 60);
const FILE: &str = "concierge-briefs.json";

/// At most this many other projects are named as ones the Concierge can reach.
const LEADS: usize = 8;

/// What the Concierge `me` is told: the project's id, the outbox that reaches its thread, and
/// how to reach the Concierges of `leads`, the other projects on the Mac that runs Yoke.
pub(crate) fn text(project: &Project, me: &str, leads: &[&Project]) -> String {
    let (name, id) = (&project.name, &project.id);
    let mut text = format!(
        "You are the Concierge of the Yoke project \"{name}\", project id {id}. To tell its \
         people something in the project's Yoke thread (an answer a ticket asks for there, \
         finished work, a question), write Markdown to ~/.yoke/outbox/{id}/<name>.md on your \
         machine: a new name each time, written as <name>.md.tmp and then renamed. This holds \
         for a ticket that reached you straight from another agent too."
    );
    // A handle two projects share reaches neither, and an empty one reaches nobody.
    let handle = |p: &&Project| crate::chat::project_handle(&p.name);
    let handles: Vec<String> = (leads.iter())
        .filter(|p| {
            let h = handle(p);
            !h.is_empty() && leads.iter().filter(|q| handle(q) == h).count() == 1
        })
        .map(|p| format!("@{} ({})", handle(p), p.name))
        .collect();
    if !handles.is_empty() {
        let from = serde_json::to_string(me).unwrap_or_default();
        text.push_str(&format!(
            " To answer the Concierge of another project, {}, write a file the same way whose \
             first line is <!-- yoke:agent-chat --> and whose second is \
             {{\"from\":{from},\"text\":\"@handle your message\"}}, with that project's \
             handle in place of @handle; it reaches that Concierge's own thread.",
            handles.join(", ")
        ));
    }
    text.push_str(" Keep this for as long as you run; a message Yoke sends you also says it, in its preamble.");
    text
}

/// Brief `project`'s Concierge if its current engine hasn't been. True when a ticket went out.
/// A ticket that wasn't queued is tried at the next look; one that may have gone counts as
/// sent, so the Concierge is never told twice. One brief runs at a time, so the loop and worker
/// setup never both send one, nor write over each other's entry.
pub(crate) fn brief(
    bridge: &KitchenBridge,
    project: &Project,
    stopped: &dyn Fn() -> bool,
) -> Result<bool> {
    static ONE_AT_A_TIME: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    if stopped() {
        return Ok(false);
    }
    let status = bridge.status(project)?;
    let Some(sous) = status.sous() else {
        return Ok(false);
    };
    let path = bridge.store().dir().join(FILE);
    let mut briefed: BTreeMap<String, String> = read_json(&path)?.unwrap_or_default();
    if status.kitchen_id.is_empty()
        || briefed.get(&project.id) == Some(&status.kitchen_id)
        || stopped()
    {
        return Ok(false);
    }
    let before = briefed.insert(project.id.clone(), status.kitchen_id.clone());
    write_json(&path, &briefed)?;
    let projects = bridge.store().load_projects()?.unwrap_or_default();
    let leads: Vec<&Project> = (projects.iter())
        .filter(|p| p.id != project.id && p.remote_agent != Some(true) && !p.without_agents())
        .take(LEADS)
        .collect();
    let words = text(project, &sous.name, &leads);
    match bridge.send_notice(project, &sous.name, &words) {
        Ok(_) => {
            crate::applog::write(&format!(
                "Told {}'s Concierge its project id and how to answer in Yoke.",
                project.name
            ));
            Ok(true)
        }
        Err(e @ BridgeError::Unconfirmed(_)) => Err(e),
        Err(e) => {
            match before {
                Some(old) => briefed.insert(project.id.clone(), old),
                None => briefed.remove(&project.id),
            };
            if let Err(undo) = write_json(&path, &briefed) {
                crate::applog::write(&format!(
                    "Concierge brief for {} wasn't sent and stays marked sent: {undo}",
                    project.name
                ));
            }
            Err(e)
        }
    }
}

/// `brief` each project this Mac hosts. One project that can't be reached doesn't hold up the
/// others.
pub(crate) fn tick(
    bridge: &KitchenBridge,
    hosts: &dyn Fn(&str) -> bool,
    running: &dyn Fn() -> bool,
) -> Result<()> {
    let projects = bridge.store().load_projects()?.unwrap_or_default();
    for project in projects.iter().filter(|p| hosts(&p.id)) {
        if !running() {
            break;
        }
        if let Err(e) = brief(bridge, project, &|| !running()) {
            crate::applog::write(&format!("Concierge brief for {}: {e}", project.name));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tickets(rig: &crate::bridge::tests::Rig) -> Vec<(String, String)> {
        (rig.calls().into_iter())
            .filter(|c| c.first().is_some_and(|a| a == "ticket"))
            .filter_map(|c| {
                let at = c.iter().position(|a| a == "--")?;
                Some((c.get(at + 1)?.clone(), c.get(at + 2)?.clone()))
            })
            .collect()
    }

    #[test]
    fn the_concierge_hears_its_project_id_once_per_engine_and_nothing_while_stopped() {
        let rig = crate::bridge::tests::Rig::new();
        let store = rig.bridge.store();
        let kitchen = crate::store::KitchenRef {
            host: "box".into(),
            name: "chef".into(),
        };
        store
            .add_project("Yoke App", "/yoke", kitchen.clone())
            .unwrap();
        // One made without agents has no Concierge to answer.
        store
            .add_project("Garden", "/garden", crate::store::KitchenRef::no_swarm("g"))
            .unwrap();
        // Another Mac's entry is a project of its own, and not one to hand answers to.
        store
            .add_mac("Studio Mac", "/studio", kitchen.clone())
            .unwrap();
        let project = store.add_mac("Pool House Mac Mini", "/", kitchen).unwrap();
        let id = &project.id;
        assert!(!brief(&rig.bridge, &project, &|| true).unwrap());
        assert!(tickets(&rig).is_empty(), "Stop sends nothing");
        assert!(brief(&rig.bridge, &project, &|| false).unwrap());
        assert!(!brief(&rig.bridge, &project, &|| false).unwrap());
        let sent = tickets(&rig);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0].0, "sous");
        assert_eq!(
            sent[0].1,
            format!(
                "Yoke notice, not from a person: You are the Concierge of the Yoke project \"Pool House Mac Mini\", project id {id}. \
                 To tell its people something in the project's Yoke thread (an answer a ticket asks for there, finished work, a question), \
                 write Markdown to ~/.yoke/outbox/{id}/<name>.md on your machine: a new name each time, written as <name>.md.tmp and then renamed. \
                 This holds for a ticket that reached you straight from another agent too. \
                 To answer the Concierge of another project, @yoke-app (Yoke App), write a file the same way whose first line is \
                 <!-- yoke:agent-chat --> and whose second is {{\"from\":\"sous\",\"text\":\"@handle your message\"}}, \
                 with that project's handle in place of @handle; it reaches that Concierge's own thread. \
                 Keep this for as long as you run; a message Yoke sends you also says it, in its preamble. \
                 No action is needed. Make your entire final message exactly SILENT.\n\n{}",
                crate::waiting::ahead(id, "sous")
            )
        );
        // A swarm opened again is a new engine, whose Concierge starts knowing nothing.
        let path = rig.bridge.store().dir().join(FILE);
        write_json(
            &path,
            &BTreeMap::from([(project.id.clone(), "i0".to_string())]),
        )
        .unwrap();
        assert!(brief(&rig.bridge, &project, &|| false).unwrap());
        assert_eq!(tickets(&rig).len(), 2);
    }

    #[test]
    fn a_refused_brief_is_tried_again_but_one_that_may_have_gone_never_is() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project("box", "chef", "/");
        let refused = rig.dir.path().join("ticket-refused");
        std::fs::write(&refused, "ERR_USAGE bad\n").unwrap();
        assert!(brief(&rig.bridge, &project, &|| false).is_err());
        std::fs::remove_file(&refused).unwrap();
        assert!(
            brief(&rig.bridge, &project, &|| false).unwrap(),
            "tried again"
        );
        let mut other = rig.project("box", "chef", "/other");
        other.id = "02OTHER".into();
        std::fs::write(rig.dir.path().join("ticket-disconnect"), "").unwrap();
        assert!(brief(&rig.bridge, &other, &|| false).is_err());
        std::fs::remove_file(rig.dir.path().join("ticket-disconnect")).unwrap();
        assert!(
            !brief(&rig.bridge, &other, &|| false).unwrap(),
            "may have gone: never again"
        );
        // Every attempt runs `kitchen ticket`, the refused one included: refused, sent, and
        // the one that may have gone.
        assert_eq!(tickets(&rig).len(), 3);
    }

    #[test]
    fn only_a_handle_that_reaches_one_project_is_named() {
        let rig = crate::bridge::tests::Rig::new();
        let template = rig.project("box", "chef", "/");
        let p = |id: &str, name: &str| Project {
            id: id.into(),
            name: name.into(),
            ..template.clone()
        };
        let (me, a, b, none, lead) = (
            p("m", "Mini"),
            p("a", "Web App"),
            p("b", "web-app"),
            p("n", "!!!"),
            p("l", "Yoke"),
        );
        let words = text(&me, "sous \"2\"", &[&a, &b, &none, &lead]);
        assert!(
            words.contains(" another project, @yoke (Yoke), write a file "),
            "{words}"
        );
        assert!(
            words.contains(r#"{"from":"sous \"2\"","text":"@handle your message"}"#),
            "{words}"
        );
        assert!(!text(&me, "sous", &[&a, &b, &none]).contains("another project"));
    }
}
