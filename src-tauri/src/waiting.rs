//! A person's messages that wait together. The swarm runtime runs an agent's tickets first in,
//! first out, one turn each, and can't reorder them: a person who sends five messages while
//! their agent works waits five turns behind everything queued between them. So while a person's
//! earlier message to the same agent is still queued, a new one doesn't become a ticket of its
//! own: it is written as a file in that agent's waiting folder on its Mac, which every person's
//! message tells the agent to read, and the agent answers it in the turn that ticket starts.
//!
//! A message never depends on that file alone. Its whole ticket text is kept here first, and once
//! the ticket it waited behind is over without an answer to it (a turn cut short, a folder never
//! read, a Mac that restarted), it goes again as a ticket of its own. Each keeps its own id, so it
//! still gets its own reply.

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const FILE: &str = "waiting-messages.json";
/// The waiting folders, under the home folder of the Mac the agent runs on.
pub const DIR: &str = ".yoke/waiting";

/// One message kept in an agent's waiting folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub thread: String,
    pub project: String,
    pub agent: String,
    /// The ticket it is answered in: the one it waited behind, or its own once it went again.
    pub ticket: String,
    pub at: u64,
    /// Its whole ticket text, its preamble included.
    pub body: String,
    /// It went again as a ticket of its own, so the next time that ticket ends it is the
    /// ordinary pickup check's, like any message.
    #[serde(default)]
    pub resent: bool,
}

#[derive(Default, Serialize, Deserialize)]
struct Saved {
    /// project + agent → the last ticket a person's message became.
    #[serde(default)]
    last: Vec<(String, String, String)>,
    #[serde(default)]
    entries: Vec<Entry>,
}

static LOCK: Mutex<()> = Mutex::new(());

fn path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

fn read(dir: &Path) -> io::Result<Saved> {
    match fs::read(path(dir)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(io::Error::other),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Saved::default()),
        Err(e) => Err(e),
    }
}

/// Written whole and moved into place, so a crash never leaves half a file.
fn write(dir: &Path, saved: &Saved) -> io::Result<()> {
    let tmp = dir.join(format!("{FILE}.tmp"));
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)?;
    f.write_all(&serde_json::to_vec(saved).map_err(io::Error::other)?)?;
    f.sync_all()?;
    fs::rename(tmp, path(dir))
}

fn change<T>(dir: &Path, edit: impl FnOnce(&mut Saved) -> T) -> io::Result<T> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = read(dir)?;
    let out = edit(&mut saved);
    write(dir, &saved)?;
    Ok(out)
}

/// The last ticket a person's message to `agent` became.
pub fn last_ticket(dir: &Path, project: &str, agent: &str) -> Option<String> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let saved = read(dir).ok()?;
    saved
        .last
        .into_iter()
        .find(|(p, a, _)| p == project && a == agent)
        .map(|(_, _, t)| t)
}

pub fn set_last_ticket(dir: &Path, project: &str, agent: &str, ticket: &str) -> io::Result<()> {
    change(dir, |s| {
        s.last.retain(|(p, a, _)| !(p == project && a == agent));
        s.last.push((project.into(), agent.into(), ticket.into()));
    })
}

/// Keeps `entry`, replacing any kept under its id.
pub fn keep(dir: &Path, entry: Entry) -> io::Result<()> {
    change(dir, |s| {
        s.entries.retain(|e| e.id != entry.id);
        s.entries.push(entry);
    })
}

pub fn forget(dir: &Path, id: &str) -> io::Result<()> {
    change(dir, |s| s.entries.retain(|e| e.id != id))
}

/// The messages kept for `thread`, oldest first.
pub fn in_thread(dir: &Path, thread: &str) -> Vec<Entry> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut out: Vec<Entry> = read(dir)
        .map(|s| s.entries)
        .unwrap_or_default()
        .into_iter()
        .filter(|e| e.thread == thread)
        .collect();
    out.sort_by_key(|e| e.at);
    out
}

/// The ticket message `id` is answered in, while it is kept here.
pub fn ticket_of(dir: &Path, id: &str) -> Option<String> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    read(dir)
        .ok()?
        .entries
        .into_iter()
        .find(|e| e.id == id)
        .map(|e| e.ticket)
}

/// `agent`'s waiting folder, relative to the home folder of its Mac.
pub fn folder(project: &str, agent: &str) -> String {
    format!("{DIR}/{project}/{agent}")
}

/// A message's file in that folder: named by when it was sent, so the folder lists them in order.
pub fn file_name(at: u64, id: &str) -> String {
    format!("{at:013}-{id}.md")
}

/// The preamble line every person's message carries, so the turn it starts also answers the
/// messages that joined it.
pub fn brief(project: &str, agent: &str) -> String {
    format!(
        "- More messages from people may wait for you in ~/{}/, one .md file each, named by\n  when they were sent (skip names that start with a dot: those are still being written).\n  Once you have answered this message, read each file there in name order and answer it as\n  its own message: each has its own preamble and message id, and its answer goes in its own\n  reply file. Skip a file whose reply is already in ~/.yoke/replies/ or ~/.yoke/replies/shown/;\n  Yoke removes answered files.\n",
        folder(project, agent)
    )
}

/// What to do with a kept message, now that its ticket's state is known.
#[derive(Debug, PartialEq, Eq)]
pub enum Next {
    /// It was answered or cancelled: forget it and delete its file.
    Done,
    /// Its ticket is still queued or running: leave it.
    Wait,
    /// Its ticket is over and it has no answer: send it again as its own ticket.
    Resend,
    /// It already went again, and that ticket is over too: the pickup check has it now.
    Release,
}

/// `answered`: the thread has its final reply, or its cancel. `live`: its ticket hasn't ended
/// ([`is_over`]). `over_for_ms`: how long its ticket has been seen over, so a reply written at the end
/// of the turn has time to reach the thread.
pub fn next(entry: &Entry, answered: bool, live: bool, over_for_ms: u64) -> Next {
    const SETTLE_MS: u64 = 60_000;
    if answered {
        Next::Done
    } else if live || over_for_ms < SETTLE_MS {
        Next::Wait
    } else if entry.resent {
        Next::Release
    } else {
        Next::Resend
    }
}

/// Whether a ticket with this kitchen status may still start or is running.
/// Only a status that says the ticket ended counts: one paused, held or in a state this
/// doesn't know may still run and answer its messages, and must not be resent beside it.
/// `None`: the swarm has no such ticket.
pub fn is_over(status: Option<&str>) -> bool {
    matches!(
        status,
        None | Some("completed" | "interrupted" | "failed" | "cancelled" | "canceled" | "dropped")
    )
}

/// The messages kept for `agent` of `project`, whichever thread they were sent in.
pub fn for_agent(dir: &Path, project: &str, agent: &str) -> io::Result<Vec<Entry>> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = read(dir)?.entries;
    entries.retain(|e| e.project == project && e.agent == agent);
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, at: u64) -> Entry {
        Entry {
            id: id.into(),
            thread: "p".into(),
            project: "p".into(),
            agent: "sous".into(),
            ticket: "t1".into(),
            at,
            body: format!("body of {id}"),
            resent: false,
        }
    }

    #[test]
    fn kept_messages_survive_a_restart_in_the_order_they_were_sent() {
        let dir = tempfile::tempdir().unwrap();
        keep(dir.path(), entry("b", 20)).unwrap();
        keep(dir.path(), entry("a", 10)).unwrap();
        set_last_ticket(dir.path(), "p", "sous", "t1").unwrap();
        // A fresh read from disk, as after a restart.
        let ids: Vec<_> = in_thread(dir.path(), "p")
            .into_iter()
            .map(|e| e.id)
            .collect();
        assert_eq!(ids, ["a", "b"]);
        assert_eq!(ticket_of(dir.path(), "b").as_deref(), Some("t1"));
        assert_eq!(last_ticket(dir.path(), "p", "sous").as_deref(), Some("t1"));
        assert_eq!(last_ticket(dir.path(), "p", "other"), None);
        forget(dir.path(), "a").unwrap();
        assert_eq!(in_thread(dir.path(), "p").len(), 1);
        assert!(in_thread(dir.path(), "other-thread").is_empty());
    }

    #[test]
    fn a_message_goes_again_only_once_its_ticket_is_over_unanswered() {
        let e = entry("a", 10);
        assert_eq!(next(&e, true, true, 0), Next::Done);
        assert_eq!(next(&e, false, true, 0), Next::Wait);
        // A reply written as the turn ends gets a minute to reach the thread.
        assert_eq!(next(&e, false, false, 59_999), Next::Wait);
        assert_eq!(next(&e, false, false, 60_000), Next::Resend);
        let again = Entry { resent: true, ..e };
        assert_eq!(next(&again, false, false, 60_000), Next::Release);
    }

    #[test]
    fn each_status_the_swarm_records_is_read_as_ended_or_not() {
        // Every status in the swarm runtime's ticket records on 2026-12-21, and a missing ticket.
        let ended: Vec<_> = [None, Some("completed"), Some("interrupted"), Some("failed")]
            .into_iter()
            .filter(|s| is_over(*s))
            .collect();
        assert_eq!(ended.len(), 4);
        for live in ["queued", "delivering", "delivered", "paused"] {
            assert!(!is_over(Some(live)), "{live}");
        }
    }

    #[test]
    fn files_list_in_the_order_they_were_sent_and_the_brief_names_the_folder() {
        assert!(file_name(9, "z") < file_name(10, "a"));
        assert!(brief("p1", "sous").contains("~/.yoke/waiting/p1/sous/"));
    }
}
