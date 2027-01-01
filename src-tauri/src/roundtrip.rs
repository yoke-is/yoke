//! The round-trip check without a live swarm (`yoke-roundtrip --isolated`). It makes a throwaway
//! home and app folder, puts a stand-in `ssh` and `kitchen` in it, and runs the app's own shell
//! scripts through them for three exchanges: a ticket and its reply, an agent's request and its
//! answer, and a request to a connected session and its answer. The stand-in `ssh` runs each
//! script on this Mac with HOME set to the throwaway folder, and the check refuses to go on unless
//! the scripts report that folder as their home, so nothing reaches `~/.yoke` or a live agent.

use crate::bridge::KitchenBridge;
use crate::chat::{Event, Threads};
use crate::quote::sh_quote;
use crate::store::{Config, KitchenRef, Project, Store, ToolPaths};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

/// The host name the projects use; only the stand-in `ssh` ever sees it.
const HOST: &str = "isolated-roundtrip";
const MARKER: &str = "<!-- yoke:agent-chat -->";

/// Run the three exchanges, saying each step to `say`. `Err` names the step that failed. The
/// throwaway folder is removed afterwards unless `keep` is set, or the run failed with `own_process`
/// (the CLI), which keeps it for a look. With `own_process`, this process's
/// own HOME is pointed at the throwaway folder too, so code that runs here rather than through the
/// stand-in `ssh` can't reach the real `~/.yoke` either; only a process with no other threads may
/// set it.
pub fn isolated(keep: bool, own_process: bool, say: &mut dyn FnMut(&str)) -> Result<(), String> {
    let dir = tempfile::Builder::new()
        .prefix("yoke-roundtrip.")
        .tempdir()
        .map_err(|e| format!("making a throwaway home: {e}"))?;
    let home = dir
        .path()
        .canonicalize()
        .map_err(|e| format!("reading the throwaway home: {e}"))?;
    say(&format!("throwaway home: {}", home.display()));
    let real = crate::store::home();
    if own_process {
        std::env::set_var("HOME", &home);
    }
    let result = run(&home, &real, say);
    if keep || (own_process && result.is_err()) {
        say(&format!("kept {} for a look", home.display()));
        let _ = dir.keep();
    }
    result
}

fn run(home: &Path, real: &Path, say: &mut dyn FnMut(&str)) -> Result<(), String> {
    let bridge = stand_in(home)?;
    guard(home, real)?;
    say("guard: the scripts' HOME is the throwaway folder");
    let store = bridge.store();
    let add = |name: &str, kitchen: &str, chief: &str| -> Result<Project, String> {
        let p = store
            .add_project(
                name,
                "/",
                KitchenRef {
                    host: HOST.into(),
                    name: kitchen.into(),
                },
            )
            .map_err(|e| format!("adding project {name}: {e}"))?;
        store
            .set_chief(&p.id, chief)
            .map_err(|e| format!("naming {name}'s Concierge: {e}"))
    };
    let source = add("Source", "ad", "AD")?;
    let target = add("Target", "ap", "AP")?;
    let threads = Threads::new(store.dir());

    // 1. The host's message tickets the Concierge, whose reply file comes back to the thread.
    let sent = threads
        .send(
            &bridge,
            &target.id,
            &target,
            "Isolated round trip: reply with one line.",
        )
        .map_err(|e| format!("ticket: sending failed: {e}"))?;
    let Event::Sent { id, .. } = &sent else {
        return Err(format!("ticket: sending recorded {sent:?}"));
    };
    let ticket = last_ticket(home, "ap")?;
    let reply_file = format!("~/.yoke/replies/{id}.md");
    if !ticket.contains(&reply_file) {
        return Err(format!(
            "ticket: the ticket doesn't name its reply file {reply_file}"
        ));
    }
    answer(home, id, "Ticket reply from the stand-in AP.")?;
    expect_reply(
        &threads,
        &bridge,
        &target.id,
        id,
        "Ticket reply from the stand-in AP.",
    )
    .map_err(|e| format!("ticket: {e}"))?;
    say("ok: a ticket to the Concierge, and its reply in the thread");

    // 2. An agent's outbox request tickets the agent it names, whose answer comes back to it.
    request(home, &source, "ask-ap.md", "@AP isolated agent request")?;
    let id = new_request(&threads, &bridge, &source.id, "AP", "agent request")?;
    if !last_ticket(home, "ap")?.contains("@AP isolated agent request") {
        return Err("agent request: AP's kitchen wasn't ticketed with the request".into());
    }
    answer(home, &id, "Agent answer from the stand-in AP.")?;
    expect_answer(
        &threads,
        &bridge,
        &source.id,
        "AP",
        "Agent answer from the stand-in AP.",
    )
    .map_err(|e| format!("agent request: {e}"))?;
    threads
        .outbox(&bridge, &source.id)
        .map_err(|e| format!("agent request: handing the answer over failed: {e}"))?;
    if !last_ticket(home, "ad")?.contains("> Agent answer from the stand-in AP.") {
        return Err("agent request: AD's kitchen wasn't given AP's answer".into());
    }
    say("ok: an agent's request to another project's Concierge, and its answer handed to the agent that asked");

    // 3. A request to a connected session lands in its inbox; its answer comes back the same way.
    crate::session_members::connect(&bridge, &source, "Dragon", "yoke-roundtrip")
        .map_err(|e| format!("session: connecting failed: {e}"))?;
    request(
        home,
        &source,
        "ask-dragon.md",
        "@Dragon isolated session request",
    )?;
    let id = new_request(&threads, &bridge, &source.id, "Dragon", "session")?;
    let inbox = home
        .join(".yoke/sessions")
        .join(&source.id)
        .join("Dragon/inbox");
    let file = inbox.join(format!("{id}.json"));
    let left = fs::read_to_string(&file).map_err(|e| {
        format!(
            "session: no message in its inbox at {}: {e}",
            file.display()
        )
    })?;
    let left: serde_json::Value =
        serde_json::from_str(&left).map_err(|e| format!("session: unreadable inbox file: {e}"))?;
    if left["reply_file"] != serde_json::json!(format!("~/.yoke/replies/{id}.md")) {
        return Err(format!(
            "session: the inbox file names no reply file: {left}"
        ));
    }
    // The session takes the message as yoke-session does: into `read/`.
    fs::create_dir_all(inbox.join("read")).map_err(|e| e.to_string())?;
    fs::rename(&file, inbox.join("read").join(format!("{id}.json"))).map_err(|e| e.to_string())?;
    answer(home, &id, "Session answer from the stand-in Dragon.")?;
    expect_answer(
        &threads,
        &bridge,
        &source.id,
        "Dragon",
        "Session answer from the stand-in Dragon.",
    )
    .map_err(|e| format!("session: {e}"))?;
    say("ok: a request to a connected session, and its answer");
    Ok(())
}

/// A bridge whose `ssh`, `kitchen` and `bd` are stand-ins in `home`, keeping its app folder there.
fn stand_in(home: &Path) -> Result<KitchenBridge, String> {
    let q = |p: &Path| sh_quote(p.to_str().unwrap_or_default());
    let write = |name: &str, body: String| -> Result<String, String> {
        let p = home.join(name);
        fs::write(&p, body).map_err(|e| format!("writing the stand-in {name}: {e}"))?;
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
        Ok(p.to_string_lossy().into_owned())
    };
    // Each call is logged as NUL-separated arguments ending in a record separator. Tickets are
    // queued and nothing else: the check plays the agents by writing their reply files itself.
    let kitchen = write(
        "kitchen",
        format!(
            r#"#!/bin/sh
for a; do printf '%s\0' "$a"; done >> {log}
printf '\036' >> {log}
case "$1" in
  ls) echo '{{"kitchens":[{{"id":"k-ad","name":"ad","cwd":"/","running":true}},{{"id":"k-ap","name":"ap","cwd":"/","running":true}}]}}' ;;
  status) echo '{{"kitchen_id":"k","agents":[{{"name":"sous","role":"sous","state":"idle","active":null}}]}}' ;;
  ticket) echo '{{"status":"queued","ticket":"t1"}}' ;;
  peek) echo '{{"agent":"sous","state":"idle","lines":[""]}}' ;;
  list|ready) echo '[]' ;;
esac
"#,
            log = q(&home.join("kitchen.log"))
        ),
    )?;
    let ssh = write(
        "ssh",
        format!(
            r#"#!/bin/sh
while [ "$1" != "--" ]; do
  [ $# -gt 0 ] || {{ echo "stand-in ssh: no -- before the host" >&2; exit 255; }}
  shift
done
shift 2
HOME={home} ZDOTDIR={home} SHELL=/bin/sh exec /bin/sh -c "$1"
"#,
            home = q(home)
        ),
    )?;
    write("uname", "#!/bin/sh\necho Linux\n".into())?;
    fs::write(
        home.join(".profile"),
        format!("export PATH={}:\"$PATH\"\n", q(home)),
    )
    .map_err(|e| format!("writing the stand-in profile: {e}"))?;
    let tools = ToolPaths {
        kitchen: Some(kitchen.clone()),
        bd: Some(kitchen.clone()),
        plow: Some(kitchen),
        ssh: Some(ssh),
    };
    let mut config = Config {
        user_name: "Round trip".into(),
        no_reply_review: true,
        tools: tools.clone(),
        ..Default::default()
    };
    config.remote_tools.insert(HOST.into(), tools);
    let store = Store::new(home.join("support"));
    Ok(KitchenBridge::with_config(
        store,
        config,
        home.join("control"),
    ))
}

/// Refuse to run unless a script sent through the stand-in `ssh` sees `home` as its HOME, inside
/// the temp folder and not `real`, the home this process started with.
fn guard(home: &Path, real: &Path) -> Result<(), String> {
    let temp = std::env::temp_dir()
        .canonicalize()
        .map_err(|e| format!("guard: reading the temp folder: {e}"))?;
    let out = Command::new(home.join("ssh"))
        .args(["--", HOST, "printf %s \"$HOME\""])
        .output()
        .map_err(|e| format!("guard: running the stand-in ssh: {e}"))?;
    let seen = PathBuf::from(String::from_utf8_lossy(&out.stdout).into_owned());
    if seen != home || seen == real || !seen.starts_with(&temp) {
        return Err(format!(
            "guard: the scripts' HOME is {}, not the throwaway {}; refusing to run",
            seen.display(),
            home.display()
        ));
    }
    Ok(())
}

/// The text of the latest ticket to `kitchen`'s sous.
fn last_ticket(home: &Path, kitchen: &str) -> Result<String, String> {
    let log = fs::read_to_string(home.join("kitchen.log")).unwrap_or_default();
    log.split('\x1e')
        .map(|call| call.split('\0').collect::<Vec<_>>())
        .filter(|a| {
            a.first() == Some(&"ticket") && a.windows(2).any(|w| w == ["--kitchen", kitchen])
        })
        .filter_map(|a| {
            a.iter()
                .rev()
                .find(|s| !s.is_empty())
                .map(|s| s.to_string())
        })
        .next_back()
        .ok_or_else(|| format!("no ticket reached kitchen {kitchen}"))
}

/// Leave an agent-chat request in `project`'s outbox, written aside and renamed as agents do.
fn request(home: &Path, project: &Project, name: &str, text: &str) -> Result<(), String> {
    let dir = home.join(".yoke/outbox").join(&project.id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let body = format!(
        "{MARKER}\n{}",
        serde_json::json!({"from": "AD", "text": text})
    );
    let tmp = dir.join(format!(".{name}.tmp"));
    fs::write(&tmp, body)
        .and_then(|()| fs::rename(&tmp, dir.join(name)))
        .map_err(|e| e.to_string())
}

/// Write the reply to message `id`, as an agent or session does.
fn answer(home: &Path, id: &str, text: &str) -> Result<(), String> {
    let dir = home.join(".yoke/replies");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{id}.md.tmp"));
    fs::write(&tmp, text)
        .and_then(|()| fs::rename(&tmp, dir.join(format!("{id}.md"))))
        .map_err(|e| format!("writing the reply to {id}: {e}"))
}

/// Read `thread`'s outbox and return the id of the request it sent to `to`.
fn new_request(
    t: &Threads,
    b: &KitchenBridge,
    thread: &str,
    to: &str,
    step: &str,
) -> Result<String, String> {
    let events = t
        .outbox(b, thread)
        .map_err(|e| format!("{step}: reading the outbox failed: {e}"))?
        .events;
    events
        .iter()
        .find_map(|e| match e {
            Event::AgentChat {
                id,
                to: peer,
                reply_to: None,
                ..
            } if peer.name == to => Some(id.clone()),
            _ => None,
        })
        .ok_or_else(|| format!("{step}: the outbox request to {to} wasn't sent: {events:?}"))
}

/// Poll `thread` and check `from`'s final answer reads `text`.
fn expect_answer(
    t: &Threads,
    b: &KitchenBridge,
    thread: &str,
    from: &str,
    text: &str,
) -> Result<(), String> {
    let events = t
        .poll(b, thread)
        .map_err(|e| format!("polling failed: {e}"))?
        .events;
    let found = events.iter().any(|e| {
        matches!(e, Event::AgentChat { from: f, text: x, is_final: true, .. } if f.name == from && x == text)
    });
    found
        .then_some(())
        .ok_or_else(|| format!("{from}'s answer didn't come back: {events:?}"))
}

/// Poll `thread` and check the final reply to message `id` reads `text`.
fn expect_reply(
    t: &Threads,
    b: &KitchenBridge,
    thread: &str,
    id: &str,
    text: &str,
) -> Result<(), String> {
    let events = t
        .poll(b, thread)
        .map_err(|e| format!("polling failed: {e}"))?
        .events;
    let found = events.iter().any(|e| {
        matches!(e, Event::Reply { id: to, text: x, is_final: true, .. } if to == id && x == text)
    });
    found
        .then_some(())
        .ok_or_else(|| format!("the reply to {id} didn't reach the thread: {events:?}"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_isolated_round_trip_passes_all_three_exchanges() {
        let mut said = Vec::new();
        super::isolated(false, false, &mut |s| said.push(s.to_string()))
            .unwrap_or_else(|e| panic!("{e}\n{said:#?}"));
        assert_eq!(
            said.iter().filter(|s| s.starts_with("ok: ")).count(),
            3,
            "{said:#?}"
        );
        let home = said[0].strip_prefix("throwaway home: ").unwrap();
        assert!(
            !std::path::Path::new(home).exists(),
            "{home} was left behind"
        );
    }

    #[test]
    fn it_refuses_to_run_when_the_scripts_would_see_another_home() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        super::stand_in(&home).unwrap();
        let real = crate::store::home();
        super::guard(&home, &real).unwrap();
        // An ssh that keeps the caller's HOME, as a real one to this Mac would.
        std::fs::write(
            home.join("ssh"),
            "#!/bin/sh\nwhile [ \"$1\" != -- ]; do shift; done\nshift 2\nexec /bin/sh -c \"$1\"\n",
        )
        .unwrap();
        let refused = super::guard(&home, &real).unwrap_err();
        assert!(refused.contains("refusing to run"), "{refused}");
    }
}
