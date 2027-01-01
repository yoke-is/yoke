//! Messages to the sessions the host connected to a project (`session_members.rs`). A session has
//! no swarm to ticket, so each message is a file in its inbox on the project's Mac:
//! `~/.yoke/sessions/<project id>/<name>/inbox/<message id>.json`. The session takes a message by
//! moving it into `inbox/read/`, and answers a request in its `reply_file`, as an agent does.
//! docs/agent-requests.md describes the files for whoever runs the session.

use crate::agent_transport::Message;
use crate::bridge::{check_id, BridgeError, KitchenBridge, Result};
use crate::exec::Output;
use crate::quote::sh_join;
use crate::store::Project;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashSet};

/// `$1` is the project and `$2` the session. `put NAME JSON` leaves a whole file in the inbox or
/// none: it is written aside, then renamed.
const INBOX: &str = r#"d="$HOME/.yoke/sessions/$1/$2/inbox"
put() {
  mkdir -p "$d/read" "$HOME/.yoke/replies" && t=$(mktemp "$d/.new.XXXXXXXX") || return 1
  printf '%s\n' "$2" > "$t" && mv -f "$t" "$d/$1.json" && return 0
  rm -f "$t"; return 1
}
"#;

/// Leaves message `$3`, the file `$4`, unless the session has it already.
const LEAVE: &str = r#"[ -e "$d/$3.json" ] || [ -e "$d/read/$3.json" ] || put "$3" "$4"
"#;

/// Takes message `$3` back, or leaves the notice `$4` when the session has taken it: only one of
/// `rm` and the session's own move can have the file. When it isn't known to have arrived, the
/// session is told too, since it may be working on it.
const CANCEL: &str = r#"rm "$d/$3.json" 2>/dev/null </dev/null || put "$3.cancelled" "$4"
"#;

/// After the project, pairs of session and message id: prints the ids still in their inbox. One
/// that isn't there was taken, wherever it is now: a session may clear its `read/`.
const UNREAD: &str = r#"d="$HOME/.yoke/sessions/$1"; shift
while [ $# -gt 1 ]; do
  if [ -e "$d/$1/inbox/$2.json" ]; then printf '%s\n' "$2"; fi
  shift 2
done
"#;

/// Write the project's addressable handles beside its sessions' inbox folders.
pub(crate) fn publish_agents(
    b: &KitchenBridge,
    project: &Project,
    handles: &BTreeSet<String>,
) -> Result<()> {
    const PUBLISH: &str = r#"d="$HOME/.yoke/sessions/$1"
mkdir -p "$d" && t=$(mktemp "$d/.agents.XXXXXXXX") || exit 1
printf '%s\n' "$2" > "$t" && mv -f "$t" "$d/agents.json" && exit 0
rm -f "$t"; exit 1
"#;
    check_id(&project.id)?;
    let json = json!({"agents": handles}).to_string();
    let out = run(b, project, PUBLISH, &[&project.id, &json])?;
    if !out.success() {
        return Err(BridgeError::Failed(format!(
            "writing the sessions' agent directory: {}",
            out.stderr.trim()
        )));
    }
    Ok(())
}

/// Leave `message`, a request, for the session it is to.
pub(crate) fn leave_request(b: &KitchenBridge, project: &Project, message: &Message) -> Result<()> {
    let reply_file = format!("~/.yoke/replies/{}.md", message.id);
    let how = format!("To answer, write Markdown to {reply_file}.tmp on this Mac, then rename it to {reply_file}.");
    let context = message.thread_context(&how).unwrap_or_else(|| {
        message.request_context(&format!(
            "{how} Yoke returns it to the sending project's chat."
        ))
    });
    let mut file = file(message, &context)?;
    file["reply_file"] = json!(reply_file);
    write(b, project, &message.to.name, &message.id, LEAVE, &file)
}

/// Leave `message`, an answer to the session's own request: its id, and its words as the session
/// wrote them. A progress note isn't final.
pub(crate) fn leave_answer(
    b: &KitchenBridge,
    project: &Project,
    message: &Message,
    (request, words): (&str, &str),
    is_final: bool,
) -> Result<()> {
    let mut file = file(message, &message.origin("answer"))?;
    file["reply_to"] = json!(request);
    file["request"] = json!(words);
    file["is_final"] = json!(is_final);
    write(b, project, &message.to.name, &message.id, LEAVE, &file)
}

/// Tell `session` that its request, the outbox file `outbox_file` saying `words` (none when it
/// couldn't be read), went nowhere, and `why`: it can't see the note the chat has instead.
pub(crate) fn leave_refusal(
    b: &KitchenBridge,
    project: &Project,
    session: &str,
    (outbox_file, words): (&str, Option<&str>),
    why: &str,
) -> Result<()> {
    // The same refusal of the same request is one file, however often the outbox is read again;
    // a later request in a file of the same name is another.
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(
        format!(
            "{}\n{outbox_file}\n{why}\n{}",
            project.id,
            words.unwrap_or("")
        )
        .as_bytes(),
    );
    let id = format!("refused{}", &format!("{digest:x}")[..40]);
    let file = json!({
        "type": "refused", "id": id, "at": crate::chat::now_ms(),
        "outbox_file": outbox_file, "request": words, "text": why,
        "context": "From Yoke, about your own request: it was not sent, or not delivered, so no \
            answer will come. Read why, then submit a new request file if it still matters.",
    });
    write(b, project, session, &id, LEAVE, &file)
}

/// Tell `session` in `text` what became of the key it asked for. `id` names that answer.
pub(crate) fn leave_key_answer(
    b: &KitchenBridge,
    project: &Project,
    session: &str,
    id: &str,
    text: &str,
) -> Result<()> {
    let file = json!({
        "type": "key_answer", "id": id, "at": crate::chat::now_ms(), "text": text,
        "context": "From Yoke, about a key your project asked the owner for. It needs no answer.",
    });
    write(b, project, session, id, LEAVE, &file)
}

/// Take back request `id`, or tell the session that has taken it with `notice`.
pub(crate) fn cancel(
    b: &KitchenBridge,
    project: &Project,
    session: &str,
    id: &str,
    notice: &str,
) -> Result<()> {
    let at = crate::chat::now_ms();
    let file = json!({"type": "cancelled", "id": id, "at": at, "text": notice});
    write(b, project, session, id, CANCEL, &file)
}

/// Which of `messages`, pairs of session and message id, no session has taken.
pub(crate) fn unread(
    b: &KitchenBridge,
    project: &Project,
    messages: &[(&str, &str)],
) -> Result<HashSet<String>> {
    let pairs = messages.iter().flat_map(|(session, id)| [*session, *id]);
    let args: Vec<&str> = std::iter::once(project.id.as_str()).chain(pairs).collect();
    let out = run(b, project, UNREAD, &args)?;
    if !out.success() {
        return Err(BridgeError::Failed(format!(
            "reading the sessions' inboxes: {}",
            out.stderr.trim()
        )));
    }
    Ok(out.stdout.lines().map(str::to_string).collect())
}

/// `message` as the chat has it, with what its recipient should know first.
fn file(message: &Message, context: &str) -> Result<Value> {
    let mut file = serde_json::to_value(message).map_err(|e| BridgeError::Failed(e.to_string()))?;
    file["context"] = json!(context);
    Ok(file)
}

fn write(
    b: &KitchenBridge,
    project: &Project,
    session: &str,
    id: &str,
    script: &str,
    file: &Value,
) -> Result<()> {
    check_id(&project.id)?;
    check_id(id)?;
    crate::agents::check_cook(session)?;
    let args = [&project.id, session, id, &file.to_string()];
    let out = run(b, project, &format!("{INBOX}{script}"), &args)?;
    if !out.success() {
        // The file is renamed into place last, so a failed script left none.
        return Err(BridgeError::NotDelivered(format!(
            "writing to {session}'s inbox: {}",
            out.stderr.trim()
        )));
    }
    Ok(())
}

fn run(b: &KitchenBridge, project: &Project, script: &str, args: &[&str]) -> Result<Output> {
    let script = format!("set -- {}\n{script}", sh_join(args));
    b.run_script(&project.kitchen.host, &script)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::fs;
    use std::path::PathBuf;

    fn folder(rig: &Rig, project: &Project, session: &str) -> PathBuf {
        let sessions = rig.dir.path().join(".yoke/sessions");
        sessions.join(&project.id).join(session).join("inbox")
    }

    /// The files waiting in a session's inbox, oldest first: each one's name and contents.
    pub(crate) fn inbox(rig: &Rig, project: &Project, session: &str) -> Vec<(String, Value)> {
        let files = fs::read_dir(folder(rig, project, session));
        let files = files.into_iter().flatten().map(|f| f.unwrap());
        let files = files.filter(|f| f.path().is_file());
        let mut files: Vec<_> = files
            .map(|f| {
                let name = f.file_name().into_string().unwrap();
                let text = fs::read(f.path()).unwrap();
                (name, serde_json::from_slice(&text).unwrap())
            })
            .collect();
        files.sort_by(|(a, _), (b, _): &(String, Value)| a.cmp(b));
        files
    }

    /// What a session does with a message it takes.
    pub(crate) fn take(rig: &Rig, project: &Project, session: &str, file: &str) {
        let inbox = folder(rig, project, session);
        fs::rename(inbox.join(file), inbox.join("read").join(file)).unwrap();
    }

    fn message(project: &Project, session: &str, id: &str) -> Message {
        serde_json::from_value(json!({
            "type": "agent_chat", "id": id, "at": 1,
            "from": {"name": "AD", "project": project.id},
            "to": {"name": session, "project": project.id, "session": true},
            "text": "@Dragon hello"
        }))
        .unwrap()
    }

    #[test]
    fn a_message_leaves_one_whole_file_and_nothing_half_written() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        let mut long = message(&p, "Dragon", "m1");
        // Longer than macOS lets a command's arguments be.
        long.text = "it's \"long\" é\n".repeat(80_000);
        leave_request(&rig.bridge, &p, &long).unwrap();
        // Left again, it stays as it was.
        leave_request(&rig.bridge, &p, &message(&p, "Dragon", "m1")).unwrap();
        assert_eq!(inbox(&rig, &p, "Dragon")[0].1["text"], long.text);
        let files = fs::read_dir(folder(&rig, &p, "Dragon")).unwrap();
        let mut names: Vec<_> = files.map(|f| f.unwrap().file_name()).collect();
        names.sort();
        assert_eq!(names, ["m1.json", "read"]);
        // Where it is told to write its answer.
        assert!(rig.dir.path().join(".yoke/replies").is_dir());
    }

    #[test]
    fn a_name_or_id_that_could_leave_the_folder_is_refused() {
        let rig = Rig::new();
        let p = rig.project("box", "ad", "/");
        for (session, id) in [("../Dragon", "m1"), ("", "m1"), ("Dragon", "../m1")] {
            assert!(leave_request(&rig.bridge, &p, &message(&p, session, id)).is_err());
            assert!(cancel(&rig.bridge, &p, session, id, "x").is_err());
        }
        assert!(!rig.dir.path().join(".yoke/sessions").exists());
    }
}
