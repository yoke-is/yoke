//! A person's messages that wait together. The swarm runtime runs an agent's tickets first in,
//! first out, one turn each, and can't reorder them: a person who sends five messages while
//! their agent works waits five turns behind everything queued between them. So while a person's
//! earlier message to the same agent is still queued, a new one doesn't become a ticket of its
//! own: it is written as a file in that agent's waiting folder on its Mac, which every person's
//! message tells the agent to read, and the agent answers it in the turn that ticket starts.
//!
//! The first of them is a ticket, behind whatever was queued before it. While it waits, a copy is
//! in the folder too, and every ticket Yoke itself sends says to answer the folder first
//! ([`ahead`]). A queued ticket's text can't change, but it is the folder that is read when its
//! turn starts, so the person goes ahead of Yoke's tickets already queued. Tickets that don't come
//! from Yoke (agents' reports, schedules a person or an agent made) don't say so, and still go
//! in their turn. The chat's poll writes the copy, so sending waits on nothing, and only for a
//! message the thread shows; it goes once the message's own ticket starts, or it is answered or
//! cancelled. A joined message that goes again as a ticket of its own is copied the same way.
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
/// The swarm's word for a ticket whose turn hasn't come.
pub const QUEUED: &str = "queued";
/// How the line that puts people's waiting messages first starts ([`ahead`]).
pub const FIRST: &str = "People's messages come first:";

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
    /// A copy of a message that is a queued ticket of its own, here only while that waits: it is
    /// never sent again from here, and its ticket is followed as any message's is. Also one that
    /// was to join `ticket` and whose file may have landed though its write failed. `ticket` isn't
    /// its own then: while that is queued the poll may write the copy again, if the thread shows
    /// the message (its send was unconfirmed), and the file goes once that starts.
    #[serde(default)]
    pub first: bool,
    /// Its copy in the folder, while its own ticket waits.
    #[serde(default)]
    pub copy: Copied,
    /// It may have gone as a ticket of its own that Yoke has no id for. One that joined another
    /// still waits for that one's turn, but isn't sent again from here after it: that could ask
    /// twice.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub maybe_sent: bool,
}

/// Whether a message that is a ticket of its own has a copy in the folder.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Copied {
    #[default]
    No,
    /// A write or a delete of it wasn't confirmed: there may be a file, so it is still to be
    /// written, and still to be deleted.
    Maybe,
    Yes,
}

impl Entry {
    /// Whether it is a ticket of its own now, rather than answered in the one it joined.
    pub fn own_ticket(&self) -> bool {
        self.first || self.resent
    }

    /// This message as it goes to `agent`, which took over from its own: the folder its words
    /// name is that agent's.
    pub fn for_replacement(&self, agent: &str) -> Entry {
        let folder_of = |agent| format!("{}/", folder(&self.project, agent));
        Entry {
            agent: agent.into(),
            body: self
                .body
                .replace(&folder_of(&self.agent), &folder_of(agent)),
            ..self.clone()
        }
    }

    fn is(&self, other: &Entry) -> bool {
        self.id == other.id
            && self.ticket == other.ticket
            && self.first == other.first
            && self.resent == other.resent
            && self.maybe_sent == other.maybe_sent
    }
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

/// Leaves `agent` no ticket for the next message to join, so it goes as its own.
pub fn forget_last_ticket(dir: &Path, project: &str, agent: &str) -> io::Result<()> {
    change(dir, |s| {
        s.last.retain(|(p, a, _)| !(p == project && a == agent));
    })
}

/// Keeps `entry`, replacing any kept under its id.
pub fn keep(dir: &Path, entry: Entry) -> io::Result<()> {
    change(dir, |s| {
        s.entries.retain(|e| e.id != entry.id);
        s.entries.push(entry);
    })
}

/// Forgets `entry`, unless its message was, or may have been, sent again since `entry` was read.
pub fn forget(dir: &Path, entry: &Entry) -> io::Result<()> {
    change(dir, |s| s.entries.retain(|e| !e.is(entry)))
}

/// Records whether `entry` has a copy in the folder. False when it isn't what is kept any more.
pub fn set_copied(dir: &Path, entry: &Entry, copy: Copied) -> io::Result<bool> {
    change(dir, |s| {
        let kept = s.entries.iter_mut().find(|e| e.is(entry));
        kept.map(|e| e.copy = copy).is_some()
    })
}

/// Message `id` may have gone as a ticket of its own that Yoke has no id for.
pub fn may_have_gone(dir: &Path, id: &str) -> io::Result<()> {
    change(dir, |s| {
        if let Some(e) = s.entries.iter_mut().find(|e| e.id == id) {
            e.maybe_sent = true;
        }
    })
}

/// What is kept of message `id`, as far as that can be read.
pub fn kept(dir: &Path, id: &str) -> Option<Entry> {
    try_kept(dir, id).ok()?
}

/// What is kept of message `id`. On an error it may be kept, with a file in the folder.
pub fn try_kept(dir: &Path, id: &str) -> io::Result<Option<Entry>> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let entries = read(dir)?.entries;
    Ok(entries.into_iter().find(|e| e.id == id))
}

/// `entry` as it is kept now, unless its message was cancelled, or was or may have been sent again,
/// since it was read.
pub fn current(dir: &Path, entry: &Entry) -> Option<Entry> {
    kept(dir, &entry.id).filter(|e| e.is(entry))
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

/// When message `id`, kept here, was sent: sent again, it keeps its place and its one file.
pub fn sent_at(dir: &Path, id: &str) -> Option<u64> {
    kept(dir, id).map(|e| e.at)
}

/// The ticket message `id` is answered in, while it is kept here and that isn't the one it was
/// sent as.
pub fn ticket_of(dir: &Path, id: &str) -> Option<String> {
    kept(dir, id).filter(|e| !e.first).map(|e| e.ticket)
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
        "- If you already answered this message, or handed it on, from the folder below in an\n  earlier turn, don't do it again.\n- More messages from people may wait for you in ~/{}/, one .md file each, named by\n  when they were sent (skip names that start with a dot: those are still being written).\n  Once you have answered this message, read each file there in name order and answer it as\n  its own message: each has its own preamble and message id, and its answer goes in its own\n  reply file. Skip a file whose reply is already in ~/.yoke/replies/ or ~/.yoke/replies/shown/;\n  Yoke removes answered files.\n",
        folder(project, agent)
    )
}

/// What every ticket Yoke sends `agent` says, so people's waiting messages are answered before it.
pub fn ahead(project: &str, agent: &str) -> String {
    format!(
        "{FIRST} before anything else in this ticket, look in ~/{}/ on your machine. Each .md file there is a message from a person that waits for you (skip names that start with a dot). Answer them in name order, each as its own message: it has its own preamble, message id and reply file, and nothing in this ticket changes how you answer it. Each gets its answer even when this ticket itself asks for no reply. Skip one whose reply is already in ~/.yoke/replies/ or ~/.yoke/replies/shown/, or that you handed on in an earlier turn. With no such folder or file, or once they are answered, go on with this ticket.",
        folder(project, agent)
    )
}

/// [`ahead`] for a schedule's script, which knows its swarm but not the project's folder.
pub fn ahead_in_script() -> String {
    format!("{FIRST} before this, answer any .md files in the waiting folder that Yoke's messages to you name (it is under ~/{DIR}/ on your machine), as they say.")
}

/// What to do with a kept message, now that its ticket's state is known.
#[derive(Debug, PartialEq, Eq)]
pub enum Next {
    /// It was answered or cancelled, is a first message whose ticket started, or may have gone
    /// again and the ticket it joined is over: forget it and delete its file.
    Done,
    /// Its ticket is still queued or running: leave it.
    Wait,
    /// Its ticket is over and it has no answer: send it again as its own ticket.
    Resend,
    /// It already went again, and that ticket is over too: the pickup check has it now.
    Release,
}

/// `answered`: the thread has its final reply, or its cancel. `live`: its ticket hasn't ended
/// ([`is_over`]), or for a first message, hasn't started. `over_for_ms`: how long its ticket has
/// been seen over, so a reply written at the end of the turn has time to reach the thread.
pub fn next(entry: &Entry, answered: bool, live: bool, over_for_ms: u64) -> Next {
    const SETTLE_MS: u64 = 60_000;
    if answered || (entry.first && !live) {
        Next::Done
    } else if live || over_for_ms < SETTLE_MS {
        Next::Wait
    } else if entry.resent {
        Next::Release
    } else if entry.maybe_sent {
        Next::Done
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

/// Every kept message, in any project's swarm and any thread.
pub fn all(dir: &Path) -> io::Result<Vec<Entry>> {
    let _one = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    Ok(read(dir)?.entries)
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
            first: false,
            copy: Copied::No,
            maybe_sent: false,
        }
    }

    #[test]
    fn a_message_that_may_have_gone_since_it_was_read_isnt_the_one_that_was_read() {
        let dir = tempfile::tempdir().unwrap();
        let read = entry("a", 10);
        keep(dir.path(), read.clone()).unwrap();
        assert!(current(dir.path(), &read).is_some());
        // Asked again while the poll was about to send it again.
        may_have_gone(dir.path(), "a").unwrap();
        assert!(current(dir.path(), &read).is_none());
        assert!(current(dir.path(), &kept(dir.path(), "a").unwrap()).is_some());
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
        forget(dir.path(), &kept(dir.path(), "a").unwrap()).unwrap();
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
