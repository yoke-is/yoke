//! An agent's memory request: once a project has moved to its server, bd there refuses
//! `bd remember`, so an agent asks Yoke through the outbox and Yoke saves or forgets the memory on
//! the server with the host's sign-in, naming the agent. The chat says how each request ended.

use super::*;
use sha2::{Digest, Sha256};

/// The first line of an outbox file that is an agent's memory request.
pub(super) const MARKER: &str = "<!-- yoke:memory -->";

/// A memory request, as its outbox file states it after the marker: `text` to save, or `forget`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    from: String,
    key: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    forget: bool,
}

/// Why a memory request wasn't carried out.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum Unsaved {
    /// The server, or this Mac, said no for good: the chat is told, and the file is taken.
    Refused(String),
    /// Nothing answered (no network, no sign-in, no room file yet), or its answer couldn't be read:
    /// the file waits for the next read, which sends the same write again under the same id.
    NoAnswer(String),
}

/// Saves `text` under `key` for `agent`, or forgets `key` when `text` is none, as one write named by
/// `id`.
pub(super) type Save<'a> =
    dyn Fn(&str, &str, &str, Option<&str>) -> std::result::Result<(), Unsaved> + 'a;

/// What `remember` answered, as a memory request reads it: a refusal the server named is final, and
/// one with no code (it couldn't be asked, or its answer couldn't be read) is worth asking again,
/// since the server runs a write's id once.
pub(super) fn unsaved(r: crate::project_tasks::Refusal) -> Unsaved {
    match r.code {
        Some(_) => Unsaved::Refused(r.why),
        None => Unsaved::NoAnswer(r.why),
    }
}

/// The request id for an outbox file: the same file read again is the same write.
fn request_id(project: &str, post: &Outgoing) -> String {
    let mut h = Sha256::new();
    for part in [project, &post.file, &post.text] {
        h.update(part.as_bytes());
        h.update([0]);
    }
    let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    format!("memory-{}", &hex[..40])
}

impl Threads {
    /// Carries out an agent's memory request from `project`'s outbox and says in `thread` how it
    /// ended. `known` says whether its `from` is an agent of the project (`agent::member`); an error
    /// is "couldn't check", returned so the file waits for the next read, as is a save nothing
    /// answered (`Unsaved::NoAnswer`).
    pub(super) fn agent_memory(
        &self,
        thread: &str,
        project: &str,
        post: &Outgoing,
        known: &dyn Fn(&str) -> io::Result<bool>,
        save: &Save,
    ) -> Result<()> {
        let note = format!("memory-{}", post.file);
        let said = match post
            .text
            .strip_prefix(MARKER)
            .map(|b| serde_json::from_str::<Request>(b.trim()))
        {
            Some(Ok(r)) => {
                let from = r.from.trim().to_string();
                let key = r.key.trim().to_string();
                let text = r.text.filter(|t| !t.trim().is_empty());
                if from.is_empty() || !known(&from)? {
                    "Not saved: a memory request came from someone who isn't an agent of this project.".to_string()
                } else if !crate::beads::is_memory_key(&key) {
                    format!("Not saved: @{from} asked for a memory under a key Yoke can't use. Keys are lowercase letters, digits, - . _")
                } else {
                    match (text, r.forget) {
                        (Some(text), false) => {
                            match save(&request_id(project, post), &from, &key, Some(&text)) {
                                Ok(()) => format!("Saved mem-{key} for @{from}."),
                                Err(Unsaved::Refused(why)) => {
                                    format!("Not saved: mem-{key} for @{from}. {why}")
                                }
                                Err(Unsaved::NoAnswer(why)) => {
                                    return Err(BridgeError::Failed(why))
                                }
                            }
                        }
                        (None, true) => match save(&request_id(project, post), &from, &key, None) {
                            Ok(()) => format!("Forgot mem-{key} for @{from}."),
                            Err(Unsaved::Refused(why)) => {
                                format!("Not forgotten: mem-{key} for @{from}. {why}")
                            }
                            Err(Unsaved::NoAnswer(why)) => {
                                return Err(BridgeError::Failed(why))
                            }
                        },
                        _ => format!("Not saved: @{from}'s memory request needs either text or \"forget\": true."),
                    }
                }
            }
            _ => "Not saved: a memory request in this project's outbox isn't one Yoke can read."
                .to_string(),
        };
        self.agent_note(thread, &note, &said)
    }
}

/// The server of `project`, whose room this Mac keeps, asked with the signed-in person's token.
/// Refuses unless the project kept its memories in bd and has moved, so nothing goes to a server
/// that doesn't hold them, and for a server Yoke doesn't trust. A room file not there yet is no
/// answer: the request waits for it.
pub(super) fn server_of(
    dir: &Path,
    project: &str,
    brief: &crate::storage::Brief,
) -> std::result::Result<crate::project_tasks::Project, Unsaved> {
    if !brief.server_memory {
        return Err(Unsaved::Refused(
            "This project's memories aren't on its server.".into(),
        ));
    }
    crate::project_tasks::server_for(dir, project).map_err(|why| {
        if why == crate::rooms::UNTRUSTED {
            Unsaved::Refused(why)
        } else {
            Unsaved::NoAnswer(why)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    type Calls = RefCell<Vec<(String, String, String, Option<String>)>>;

    fn post(file: &str, body: &str) -> Outgoing {
        Outgoing {
            file: file.into(),
            text: format!("{MARKER}\n{body}\n"),
        }
    }

    fn notes(t: &Threads) -> Vec<String> {
        t.load("P")
            .unwrap()
            .into_iter()
            .filter_map(|e| match e {
                Event::Posted { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    fn run(t: &Threads, post: &Outgoing, calls: &Calls, answer: std::result::Result<(), Unsaved>) {
        try_run(t, post, calls, answer).unwrap();
    }

    fn try_run(
        t: &Threads,
        post: &Outgoing,
        calls: &Calls,
        answer: std::result::Result<(), Unsaved>,
    ) -> Result<()> {
        let atlas = |name: &str| Ok(name == "atlas");
        let save = |id: &str, agent: &str, key: &str, text: Option<&str>| {
            calls.borrow_mut().push((
                id.into(),
                agent.into(),
                key.into(),
                text.map(str::to_string),
            ));
            answer.clone()
        };
        t.agent_memory("P", "P", post, &atlas, &save)
    }

    #[test]
    fn an_agent_saves_a_memory_and_the_chat_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        let calls = Calls::default();
        let p = post(
            "memory.a1.md",
            r#"{"from":"atlas","key":"deploy-day","text":"We deploy on Fridays (said by Pat)"}"#,
        );
        run(&t, &p, &calls, Ok(()));
        let calls = calls.take();
        assert_eq!(calls.len(), 1);
        let (id, agent, key, text) = &calls[0];
        assert!(id.starts_with("memory-") && id.len() <= 64, "{id}");
        assert_eq!((agent.as_str(), key.as_str()), ("atlas", "deploy-day"));
        assert_eq!(text.as_deref(), Some("We deploy on Fridays (said by Pat)"));
        assert_eq!(notes(&t), ["Saved mem-deploy-day for @atlas."]);
    }

    #[test]
    fn an_agent_forgets_a_memory() {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        let calls = Calls::default();
        let p = post(
            "memory.f1.md",
            r#"{"from":"atlas","key":"deploy-day","forget":true}"#,
        );
        run(&t, &p, &calls, Ok(()));
        assert_eq!(calls.take()[0].3, None);
        assert_eq!(notes(&t), ["Forgot mem-deploy-day for @atlas."]);
    }

    #[test]
    fn the_same_file_read_again_is_the_same_write_and_one_note() {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        let calls = Calls::default();
        let p = post("memory.a1.md", r#"{"from":"atlas","key":"k","text":"v"}"#);
        run(&t, &p, &calls, Ok(()));
        run(&t, &p, &calls, Ok(()));
        let calls = calls.take();
        assert_eq!(calls[0].0, calls[1].0);
        assert_eq!(notes(&t).len(), 1);
        let other = post("memory.a2.md", r#"{"from":"atlas","key":"k","text":"v"}"#);
        assert_ne!(request_id("P", &p), request_id("P", &other));
    }

    #[test]
    fn a_refusal_is_named_and_nothing_is_claimed() {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        let calls = Calls::default();
        let p = post(
            "memory.f2.md",
            r#"{"from":"atlas","key":"gone","forget":true}"#,
        );
        run(
            &t,
            &p,
            &calls,
            Err(Unsaved::Refused(
                "No memory is saved under mem-gone.".into(),
            )),
        );
        assert_eq!(
            notes(&t),
            ["Not forgotten: mem-gone for @atlas. No memory is saved under mem-gone."]
        );
    }

    #[test]
    fn a_save_nothing_answered_says_nothing_and_errs_so_the_file_waits() {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        let calls = Calls::default();
        for (file, body) in [
            ("memory.n1.md", r#"{"from":"atlas","key":"k","text":"v"}"#),
            (
                "memory.n2.md",
                r#"{"from":"atlas","key":"k","forget":true}"#,
            ),
        ] {
            let answer = Err(Unsaved::NoAnswer(
                "Yoke can't reach the project server: timed out.".into(),
            ));
            assert!(try_run(&t, &post(file, body), &calls, answer).is_err());
        }
        assert_eq!(calls.take().len(), 2);
        assert!(notes(&t).is_empty(), "{:?}", notes(&t));
    }

    #[test]
    fn only_a_refusal_the_server_named_is_final() {
        use crate::project_tasks::Refusal;
        let named = Refusal {
            code: Some("viewer".into()),
            why: "Viewers can't save memories.".into(),
        };
        assert_eq!(
            unsaved(named),
            Unsaved::Refused("Viewers can't save memories.".into())
        );
        let unasked = Refusal {
            code: None,
            why: "Yoke can't reach the project server: timed out.".into(),
        };
        assert!(matches!(unsaved(unasked), Unsaved::NoAnswer(_)));
    }

    #[test]
    fn what_isnt_a_clear_request_from_an_agent_here_saves_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let t = Threads::new(dir.path());
        let calls = Calls::default();
        for (file, body) in [
            ("m1.md", r#"{"from":"mallory","key":"k","text":"v"}"#),
            ("m2.md", r#"{"from":"atlas","key":"Bad Key","text":"v"}"#),
            (
                "m3.md",
                r#"{"from":"atlas","key":"k","text":"v","forget":true}"#,
            ),
            ("m4.md", r#"{"from":"atlas","key":"k"}"#),
            (
                "m5.md",
                r#"{"from":"atlas","key":"k","text":"v","extra":1}"#,
            ),
            ("m6.md", "not json"),
        ] {
            run(&t, &post(file, body), &calls, Ok(()));
        }
        assert!(calls.take().is_empty());
        let n = notes(&t);
        assert_eq!(n.len(), 6, "{n:?}");
        assert!(n.iter().all(|s| s.starts_with("Not saved:")), "{n:?}");
    }

    /// AD's memory request read from the outbox of a project in `folder` on the rig's other Mac: the notes it left in the
    /// thread, and whether the file is still waiting.
    fn from_the_outbox(folder: &std::path::Path) -> (Vec<String>, bool) {
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("box", "ad", folder.to_str().unwrap());
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&out).unwrap();
        let body = serde_json::json!({"from": "AD", "key": "deploy-day", "text": "Fridays"});
        fs::write(out.join("memory.a1.md"), format!("{MARKER}\n{body}")).unwrap();
        t.outbox(&rig.bridge, &p.id).unwrap();
        let notes = t
            .load(&p.id)
            .unwrap()
            .into_iter()
            .filter_map(|e| match e {
                Event::Posted { text, .. } => Some(text),
                _ => None,
            })
            .collect();
        (notes, out.join("memory.a1.md").exists())
    }

    #[test]
    fn stop_holds_a_memory_request_unnoted_until_resume() {
        let dir = tempfile::tempdir().unwrap();
        let rig = crate::bridge::tests::Rig::new();
        let p = rig.project("box", "ad", dir.path().to_str().unwrap());
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&out).unwrap();
        let body = serde_json::json!({"from": "AD", "key": "deploy-day", "text": "Fridays"});
        fs::write(out.join("memory.a1.md"), format!("{MARKER}\n{body}")).unwrap();
        let posted = |t: &Threads| {
            t.load(&p.id)
                .unwrap()
                .into_iter()
                .filter(|e| matches!(e, Event::Posted { .. }))
                .count()
        };
        t.outbox_with_delivery(&rig.bridge, &p.id, false).unwrap();
        assert_eq!(posted(&t), 0, "a stopped request said something");
        // Read but not acknowledged: it stays claimed, to be read again.
        assert!(
            out.join("claimed/memory.a1.md").exists(),
            "Stop took the request"
        );
        assert!(!out.join("sent/memory.a1.md").exists());
        t.outbox(&rig.bridge, &p.id).unwrap();
        assert_eq!(posted(&t), 1);
        assert!(out.join("sent/memory.a1.md").exists());
    }

    #[test]
    fn a_memory_request_that_waits_holds_back_the_ones_after_it() {
        let dir = tempfile::tempdir().unwrap();
        // The other Mac's roster can't be read, so checking "ghost" fails and the first request
        // waits; the second, from the chief, needs no roster and would be refused at once if read.
        let rig = crate::bridge::tests::Rig::with_status("not a roster");
        let p = rig.project("box", "ad", dir.path().to_str().unwrap());
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        let t = Threads::new(rig.bridge.store().dir());
        let out = rig.dir.path().join(".yoke/outbox").join(&p.id);
        fs::create_dir_all(&out).unwrap();
        for (file, from) in [("memory.a1.md", "ghost"), ("memory.a2.md", "AD")] {
            let body = serde_json::json!({"from": from, "key": "deploy-day", "text": "Fridays"});
            fs::write(out.join(file), format!("{MARKER}\n{body}")).unwrap();
        }
        let polled = t.outbox(&rig.bridge, &p.id).unwrap();
        assert!(!polled.errors.is_empty(), "the first request didn't wait");
        let posted = t
            .load(&p.id)
            .unwrap()
            .into_iter()
            .filter(|e| matches!(e, Event::Posted { .. }))
            .count();
        assert_eq!(posted, 0, "a request after a waiting one was carried out");
        assert!(out.join("claimed/memory.a1.md").exists());
        assert!(out.join("claimed/memory.a2.md").exists());
        let held = |file: &str| fs::read_to_string(out.join("claimed").join(file)).unwrap();
        assert!(held("memory.a1.md.held").starts_with("Yoke hasn't finished with this: "));
        assert!(held("memory.a2.md.held").contains("behind an earlier one"));
    }

    #[test]
    fn the_outbox_says_why_an_unmoved_project_saved_nothing_and_takes_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let (notes, waiting) = from_the_outbox(dir.path());
        assert_eq!(
            notes,
            ["Not saved: mem-deploy-day for @AD. This project's memories aren't on its server."]
        );
        assert!(!waiting);
    }

    #[test]
    fn a_moved_project_reaches_its_server_only_through_the_room_this_mac_keeps() {
        let dir = tempfile::tempdir().unwrap();
        let moved = crate::storage::Brief {
            server_memory: true,
            ..Default::default()
        };
        let Some(Unsaved::NoAnswer(why)) = server_of(dir.path(), "P", &moved).err() else {
            panic!("a missing sharing file is no answer");
        };
        assert!(
            why.contains("doesn't keep this project's sharing details"),
            "{why}"
        );
        let room = crate::room::path(dir.path(), "P");
        fs::create_dir_all(room.parent().unwrap()).unwrap();
        fs::write(
            &room,
            r#"{"project":"P","relay":"https://yoke.is","room":"r1"}"#,
        )
        .unwrap();
        assert!(server_of(dir.path(), "P", &moved).is_ok());
    }

    #[test]
    fn a_room_file_naming_a_server_yoke_doesnt_trust_gets_no_sign_in() {
        let dir = tempfile::tempdir().unwrap();
        let moved = crate::storage::Brief {
            server_memory: true,
            ..Default::default()
        };
        let room = crate::room::path(dir.path(), "P");
        fs::create_dir_all(room.parent().unwrap()).unwrap();
        fs::write(
            &room,
            r#"{"project":"P","relay":"http://127.0.0.1:9","room":"r1"}"#,
        )
        .unwrap();
        assert_eq!(
            server_of(dir.path(), "P", &moved).err(),
            Some(Unsaved::Refused(crate::rooms::UNTRUSTED.into()))
        );
    }

    #[test]
    fn no_server_is_asked_for_a_project_that_hasnt_moved() {
        let dir = tempfile::tempdir().unwrap();
        let Some(Unsaved::Refused(why)) = server_of(dir.path(), "P", &Default::default()).err()
        else {
            panic!("an unmoved project is refused");
        };
        assert!(why.contains("aren't on its server"), "{why}");
    }
}
