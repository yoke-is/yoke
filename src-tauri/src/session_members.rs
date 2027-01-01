//! Agent sessions from outside the swarm that the host connected to a project, such as a Claude
//! Code or Codex session running in someone's own terminal. A connected name may send requests
//! through the project's outbox and be addressed as `@name`, as an agent in the swarm can. What it
//! is sent goes to its inbox (`session_inbox.rs`).
//!
//! A name here becomes a sender's identity, so only the host's window changes the list. The names
//! live in `session-members.json`, and each change is a line in `session-members.jsonl`.
//! Disconnecting undoes connecting, and connecting again undoes disconnecting.

use crate::agents;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::chat::{now_ms, NAME_MAX};
use crate::quote::sh_join;
use crate::store::{read_json, write_json, Project, Store, LOCAL};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write as _;

const FILE: &str = "session-members.json";
/// Where the session helper is on a Mac Yoke reaches over ssh: Yoke there isn't asked.
pub const INSTALLED_HELPER: &str = "/Applications/Yoke.app/Contents/MacOS/yoke-session";
pub const LOG: &str = "session-members.jsonl";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub name: String,
    /// Who connected it, and when, in milliseconds since the epoch.
    pub by: String,
    pub at: u64,
}

/// Project id → its connected sessions, oldest first.
type Saved = BTreeMap<String, Vec<Session>>;

#[derive(Serialize)]
struct Line<'a> {
    at: u64,
    project: &'a str,
    name: &'a str,
    change: &'a str,
    by: &'a str,
}

fn load(store: &Store) -> Result<Saved> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

/// The sessions connected to `project`, oldest first.
pub fn list(store: &Store, project: &str) -> Result<Vec<Session>> {
    Ok(load(store)?.remove(project).unwrap_or_default())
}

/// The names of the sessions connected to `project`. None when the list can't be read, so a
/// damaged file holds up only sessions, never the swarm's own agents.
pub fn names(store: &Store, project: &str) -> Vec<String> {
    let sessions = list(store, project).unwrap_or_else(|e| {
        eprintln!("yoke: couldn't read the connected sessions: {e}");
        Vec::new()
    });
    sessions.into_iter().map(|s| s.name).collect()
}

/// Whether `name`, spelled exactly so, is a session connected to `project`.
pub fn connected(store: &Store, project: &str, name: &str) -> bool {
    names(store, project).iter().any(|n| n == name)
}

/// An agent's name, kept to what a request may give as its sender and `@name` can address.
fn check_name(name: &str) -> Result<()> {
    if name.len() <= NAME_MAX && !name.ends_with('-') && agents::check_cook(name).is_ok() {
        return Ok(());
    }
    Err(BridgeError::Invalid(format!(
        "A name is up to {NAME_MAX} letters, digits, - or _, and can't end with -."
    )))
}

/// Connect the session `name` to `project`, as `by`.
pub fn connect(b: &KitchenBridge, project: &Project, name: &str, by: &str) -> Result<Session> {
    let name = name.trim();
    check_name(name)?;
    crate::preamble::refuse_help(name)?;
    // Read before the store is locked: the swarm may be on another Mac.
    let roster = b.status(project)?.agents;
    let store = b.store();
    let _g = store.lock();
    if agents::name_taken(store, project, &roster, name)? {
        return Err(BridgeError::Invalid(agents::name_taken_text(name)));
    }
    let session = Session {
        name: name.to_string(),
        by: by.to_string(),
        at: now_ms(),
    };
    let mut saved = load(store)?;
    saved
        .entry(project.id.clone())
        .or_default()
        .push(session.clone());
    save(store, &saved, &project.id, name, "connected", by)?;
    Ok(session)
}

/// Disconnect the session `name` from `project`, as `by`. One that isn't connected is left so.
pub fn disconnect(store: &Store, project: &str, name: &str, by: &str) -> Result<()> {
    let _g = store.lock();
    let mut saved = load(store)?;
    let Some(sessions) = saved.get_mut(project) else {
        return Ok(());
    };
    let before = sessions.len();
    sessions.retain(|s| s.name != name);
    if sessions.len() == before {
        return Ok(());
    }
    if sessions.is_empty() {
        saved.remove(project);
    }
    save(store, &saved, project, name, "disconnected", by)
}

/// Disconnect every session of a project being removed from Yoke.
pub fn forget_project(store: &Store, project: &str, by: &str) -> Result<()> {
    for session in list(store, project)? {
        disconnect(store, project, &session.name, by)?;
    }
    Ok(())
}

/// The command that starts session `name`'s helper as a stdio MCP server, run on this Mac: the
/// helper beside Yoke (`local_helper`) for a project here, or the installed one on the project's
/// Mac over ssh, so the session's inbox and outbox stay where Yoke reads them. Finding that Mac
/// takes a connection to it, which waits for Resume while everything is `stopped`. `there`: the
/// session runs on the project's own Mac, so the line is for a terminal there and needs no ssh.
pub fn launch(
    b: &KitchenBridge,
    project: &Project,
    name: &str,
    local_helper: &str,
    stopped: bool,
    there: bool,
) -> Result<String> {
    check_name(name)?;
    let host = &project.kitchen.host;
    if host == LOCAL {
        return launch_line(None, local_helper, &project.id, name);
    }
    if there {
        return launch_line(None, INSTALLED_HELPER, &project.id, name);
    }
    if stopped {
        return Err(BridgeError::Invalid(format!(
            "Everything is stopped. Resume, then open the setup command again: it checks the connection to {host}."
        )));
    }
    let (address, key_alias) = b.ssh_route(host)?;
    launch_line(
        Some((&address, key_alias.as_deref())),
        INSTALLED_HELPER,
        &project.id,
        name,
    )
}

/// The helper's command line, wrapped in ssh to `route` (an address and the host key alias to
/// check it under) when the project is on another Mac. Every word is quoted for `sh`, the remote
/// one once more inside ssh's.
fn launch_line(
    route: Option<(&str, Option<&str>)>,
    helper: &str,
    project: &str,
    name: &str,
) -> Result<String> {
    let alias = route.and_then(|(_, alias)| alias).unwrap_or("");
    let address = route.map_or("", |(address, _)| address);
    // A line break in a pasted command runs the line before the person presses Return.
    if [address, alias, helper, project, name]
        .iter()
        .any(|w| w.chars().any(char::is_control))
    {
        return Err(BridgeError::Invalid(
            "A name here has a line break or control character, so Yoke won't show it as a command."
                .into(),
        ));
    }
    let helper = sh_join(&[helper, "--project", project, "--name", name]);
    let Some((address, alias)) = route else {
        return Ok(helper);
    };
    // No terminal, so the MCP messages pass through untouched; no prompt, since nobody can
    // answer one on the client's stdio; and a Mac that sleeps or drops off ends the server
    // instead of leaving it hung, as with Yoke's own calls. ssh keeps an option's first value, so
    // a personal config that accepts new or changed host keys can't apply here either.
    let mut ssh = vec![
        "ssh",
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "StrictHostKeyChecking=yes",
    ];
    let key = alias.map(|a| format!("HostKeyAlias={a}"));
    if let Some(key) = &key {
        ssh.extend(["-o", key]);
    }
    // A host is never read as an ssh option, whatever it starts with.
    ssh.extend(["--", address, &helper]);
    Ok(sh_join(&ssh))
}

/// Log a change, then keep the list it leaves: one that can't be logged isn't made.
fn save(
    store: &Store,
    saved: &Saved,
    project: &str,
    name: &str,
    change: &str,
    by: &str,
) -> Result<()> {
    let line = serde_json::to_string(&Line {
        at: now_ms(),
        project,
        name,
        change,
        by,
    })
    .map_err(|e| BridgeError::Failed(e.to_string()))?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))
        .and_then(|mut f| writeln!(f, "{line}"))?;
    Ok(write_json(&store.dir().join(FILE), saved)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;

    /// The words a real `/bin/sh` reads from `line`.
    fn words(line: &str) -> Vec<String> {
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("for w in {line}; do printf '%s\\0' \"$w\"; done"))
            .output()
            .unwrap();
        String::from_utf8(out.stdout)
            .unwrap()
            .split('\0')
            .filter(|w| !w.is_empty())
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn a_local_session_runs_the_helper_beside_yoke() {
        let helper = "/Applications/Ada's Yoke.app/Contents/MacOS/yoke-session";
        let line = launch_line(None, helper, "p1", "Dragon").unwrap();
        assert_eq!(
            words(&line),
            [helper, "--project", "p1", "--name", "Dragon"]
        );
    }

    #[test]
    fn a_session_for_a_project_on_another_mac_runs_its_helper_there_over_ssh() {
        let line = launch_line(Some(("me@imac", None)), INSTALLED_HELPER, "p1", "Dragon").unwrap();
        let outer = words(&line);
        assert_eq!(
            outer[..12],
            [
                "ssh",
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=8",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "StrictHostKeyChecking=yes",
                "--",
                "me@imac"
            ]
        );
        assert_eq!(outer.len(), 13, "the remote command is one ssh argument");
        // The remote shell reads it back into the helper's argv, so its HOME holds the inbox.
        assert_eq!(
            words(&outer[12]),
            [INSTALLED_HELPER, "--project", "p1", "--name", "Dragon"]
        );
        // An address that looks like an option stays the host.
        let odd =
            words(&launch_line(Some(("-oProxyCommand=x", None)), "/a b/h", "p", "D").unwrap());
        assert_eq!(odd[10..12], ["--", "-oProxyCommand=x"]);
        assert_eq!(words(&odd[12])[0], "/a b/h");
    }

    #[test]
    fn a_short_mac_name_is_reached_where_yoke_reaches_it_and_its_key_is_checked() {
        let rig = crate::bridge::tests::mdns_rig();
        let project = rig.project("box", "site", "/work/site");
        let line = launch(
            &rig.bridge,
            &project,
            "Dragon",
            "/here/yoke-session",
            false,
            false,
        )
        .unwrap();
        let outer = words(&line);
        assert_eq!(
            outer[4..14],
            [
                "-o",
                "ConnectTimeout=8",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "HostKeyAlias=box",
                "--",
                "box.local"
            ]
        );
        assert_eq!(words(&outer[14])[0], INSTALLED_HELPER);
    }

    #[test]
    fn a_mac_yoke_reaches_by_its_own_address_gets_no_key_alias() {
        let rig = Rig::new();
        let project = rig.project("box", "site", "/work/site");
        let outer =
            words(&launch(&rig.bridge, &project, "Dragon", "/here/h", false, false).unwrap());
        // Its known key is checked all the same, whatever the person's ssh config says.
        assert_eq!(
            outer[8..12],
            ["-o", "StrictHostKeyChecking=yes", "--", "box"]
        );
        assert!(
            !outer.iter().any(|w| w.contains("HostKeyAlias")),
            "{outer:?}"
        );
        assert_eq!(words(&outer[12])[0], INSTALLED_HELPER);
    }

    #[test]
    fn while_stopped_a_remote_launch_waits_for_resume_and_a_local_one_does_not() {
        let rig = Rig::new();
        let remote = rig.project("box", "site", "/work/site");
        let err = launch(&rig.bridge, &remote, "Dragon", "/h", true, false).unwrap_err();
        assert!(
            matches!(&err, BridgeError::Invalid(m) if m.starts_with("Everything is stopped.")),
            "{err:?}"
        );
        let here = rig.project(LOCAL, "ad", "/");
        assert!(launch(&rig.bridge, &here, "Dragon", "/h", true, false).is_ok());
    }

    #[test]
    fn a_launch_refuses_a_bad_name_or_a_line_break() {
        let rig = Rig::new();
        let project = rig.project(LOCAL, "ad", "/");
        assert!(launch(&rig.bridge, &project, "no spaces", "/h", false, false).is_err());
        assert_eq!(
            words(&launch(&rig.bridge, &project, "Dragon", "/h", false, false).unwrap()),
            ["/h", "--project", &project.id, "--name", "Dragon"]
        );
        assert!(launch_line(Some(("imac\nrm", None)), "/h", "p", "D").is_err());
        assert!(launch_line(None, "/h", "p\r", "D").is_err());
        assert!(launch_line(Some(("imac", Some("box\n"))), "/h", "p", "D").is_err());
        assert!(launch_line(None, "/h\u{7}", "p", "D").is_err());
    }

    fn names(rig: &Rig, project: &str) -> Vec<String> {
        super::names(rig.bridge.store(), project)
    }

    /// What the log says was done to which name, and by whom.
    fn logged(rig: &Rig) -> Vec<(String, String, String)> {
        std::fs::read_to_string(rig.bridge.store().dir().join(LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| {
                let v: serde_json::Value = serde_json::from_str(l).unwrap();
                let s = |k: &str| v[k].as_str().unwrap().to_string();
                (s("change"), s("name"), s("by"))
            })
            .collect()
    }

    fn line(change: &str, name: &str) -> (String, String, String) {
        (change.into(), name.into(), "Ana".into())
    }

    #[test]
    fn connecting_and_disconnecting_undo_each_other_and_are_logged() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let other = rig.project("box", "ap", "/");
        let store = rig.bridge.store();
        let added = connect(&rig.bridge, &p, " Dragon ", "Ana").unwrap();
        assert_eq!((added.name.as_str(), added.by.as_str()), ("Dragon", "Ana"));
        assert!(connected(store, &p.id, "Dragon"));
        // It belongs to the one project it was connected to.
        assert!(names(&rig, &other.id).is_empty());
        disconnect(store, &p.id, "Dragon", "Ana").unwrap();
        assert!(names(&rig, &p.id).is_empty());
        // Again, as a second click on Undo does: nothing to do, so nothing to log.
        disconnect(store, &p.id, "Dragon", "Ana").unwrap();
        connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        assert_eq!(names(&rig, &p.id), ["Dragon"]);
        assert_eq!(
            logged(&rig),
            [
                line("connected", "Dragon"),
                line("disconnected", "Dragon"),
                line("connected", "Dragon"),
            ]
        );
    }

    #[test]
    fn a_name_in_use_or_unusable_is_refused_and_nothing_is_written() {
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"Atlas","role":"eng","state":"idle"}]}"#,
        );
        let p = rig.project("box", "ad", "/");
        let store = rig.bridge.store();
        let p = store.set_chief(&p.id, "AD").unwrap();
        agents::set_alias(store, &p.id, "Atlas", "Maple").unwrap();
        let other = rig.project("box", "other", "/");
        store.rename_project(&other.id, "Cedar 2", None).unwrap();
        connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        for name in [
            "atlas",
            "maple",
            "ad",
            "Concierge",
            "sous",
            "cedar-2",
            "DRAGON",
        ] {
            let e = connect(&rig.bridge, &p, name, "Ana").unwrap_err();
            assert!(e.to_string().contains("already used"), "{name}: {e}");
        }
        let long = "a".repeat(NAME_MAX + 1);
        for name in ["", "two words", "a/b", "..", "Dragon-", "é", long.as_str()] {
            let e = connect(&rig.bridge, &p, name, "Ana").unwrap_err();
            assert!(e.to_string().starts_with("A name is"), "{name}: {e}");
        }
        assert_eq!(names(&rig, &p.id), ["Dragon"]);
        assert_eq!(logged(&rig), [line("connected", "Dragon")]);
    }

    #[test]
    fn a_session_cant_be_named_help() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        for name in ["help", "Help"] {
            let e = connect(&rig.bridge, &p, name, "Ana").unwrap_err();
            assert_eq!(
                e.to_string(),
                format!("{name} is used by Yoke's Help: choose another name.")
            );
        }
        connect(&rig.bridge, &p, "helper", "Ana").unwrap();
        assert_eq!(names(&rig, &p.id), ["helper"]);
    }

    #[test]
    fn a_damaged_list_holds_up_no_one_else_and_is_never_written_over() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let file = rig.bridge.store().dir().join(FILE);
        std::fs::write(&file, "{").unwrap();
        // Adding an agent still works.
        assert!(!agents::name_taken(rig.bridge.store(), &p, &[], "Dragon").unwrap());
        assert!(connect(&rig.bridge, &p, "Dragon", "Ana").is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
        assert!(logged(&rig).is_empty());
    }

    #[test]
    fn a_change_that_cant_be_logged_isnt_made() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        std::fs::create_dir(rig.bridge.store().dir().join(LOG)).unwrap();
        assert!(connect(&rig.bridge, &p, "Dragon", "Ana").is_err());
        assert!(names(&rig, &p.id).is_empty());
    }

    #[test]
    fn a_removed_projects_sessions_are_disconnected() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let other = rig.project("box", "ap", "/");
        for (project, name) in [(&p, "Dragon"), (&p, "Finch"), (&other, "Dragon")] {
            connect(&rig.bridge, project, name, "Ana").unwrap();
        }
        forget_project(rig.bridge.store(), &p.id, "Ana").unwrap();
        assert!(names(&rig, &p.id).is_empty());
        assert_eq!(names(&rig, &other.id), ["Dragon"]);
        assert_eq!(
            logged(&rig)[3..],
            [
                line("disconnected", "Dragon"),
                line("disconnected", "Finch")
            ]
        );
    }

    #[test]
    fn a_session_on_the_projects_own_mac_runs_the_helper_there_without_ssh() {
        let rig = Rig::new();
        let remote = rig.project("box", "site", "/work/site");
        // Stopped too: making the line contacts no Mac.
        let line = launch(&rig.bridge, &remote, "Dragon", "/here/h", true, true).unwrap();
        assert_eq!(
            words(&line),
            [
                "/Applications/Yoke.app/Contents/MacOS/yoke-session",
                "--project",
                &remote.id,
                "--name",
                "Dragon"
            ]
        );
    }
}
