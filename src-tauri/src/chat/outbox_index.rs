//! What reading an outbox needs from its project's thread, so a new post isn't checked against the
//! whole file each time.
use super::*;
use sha2::{Digest, Sha256};

/// Kept up to date from the lines appended after byte `read`, so an outbox read reads only the new
/// end of the file.
#[derive(Default)]
pub(super) struct OutboxIndex {
    read: u64,
    /// The thread's events, oldest first, without the kinds an outbox read never looks at, and
    /// with only the words it does: thread posts and the answers to them, for the history the next
    /// one carries, and the handoffs the Concierge made.
    pub(super) events: Vec<Event>,
    /// Each post by its file and a hash of its words: the newest message id recording it.
    posts: HashMap<(String, [u8; 32]), String>,
    /// The copies of thread posts, whose answers are part of the thread's history.
    copies: HashSet<String>,
}

fn post_key(file: &str, text: &str) -> (String, [u8; 32]) {
    let words = Sha256::digest(post_body(text).as_bytes());
    (file.to_string(), words.into())
}

impl OutboxIndex {
    /// The message id of the post recording exactly these words under `file`.
    pub(super) fn post(&self, file: &str, text: &str) -> Option<&str> {
        self.posts.get(&post_key(file, text)).map(String::as_str)
    }

    fn add(&mut self, mut event: Event) {
        match &mut event {
            Event::Reaction { .. } | Event::Delivery { .. } | Event::Interrupted { .. } => return,
            // What an agent was seen doing: no one sent it, so nothing answers or repeats it.
            Event::AgentChat {
                activity: Some(_),
                file: None,
                reply_to: None,
                thread: None,
                ..
            } => return,
            Event::AgentChat {
                id,
                text,
                reply_to,
                thread,
                ..
            } => {
                let answers_copy = reply_to.as_ref().is_some_and(|r| self.copies.contains(r));
                if thread.is_some() {
                    self.copies.insert(id.clone());
                } else if !answers_copy {
                    *text = String::new();
                }
            }
            Event::Posted { id, file, text, .. } => {
                self.posts.insert(post_key(file, text), id.clone());
                *text = String::new();
            }
            Event::Bot { id, role, text, .. } => {
                if role != "me" || !id.starts_with(crate::audit::PLOW_HANDOFF) {
                    *text = String::new();
                }
            }
            Event::Sent { text, context, .. } => {
                *text = String::new();
                *context = None;
            }
            Event::Reply { text, .. } | Event::Steered { text, .. } => *text = String::new(),
            Event::Cancelled { .. } | Event::AskedAgain { .. } => {}
        }
        self.events.push(event);
    }
}

impl Threads {
    /// What `get` finds in the thread's outbox index, brought up to date first. Only lines appended
    /// since the last call are read; a file that no longer continues where it left off is read
    /// again whole. `get` must not call this again.
    pub(super) fn outbox_index<T>(
        &self,
        thread: &str,
        get: impl FnOnce(&OutboxIndex) -> T,
    ) -> io::Result<T> {
        let mut indexes = self.outbox.lock().unwrap_or_else(|e| e.into_inner());
        let index = indexes.entry(thread.to_string()).or_default();
        let (lines, read, full) = self.read_lines(thread, Some(index.read))?;
        if full {
            *index = OutboxIndex::default();
        }
        lines.into_iter().for_each(|(_, e)| index.add(e));
        index.read = read;
        Ok(get(index))
    }
}
