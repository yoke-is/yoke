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
    /// one carries, and the handoffs the Concierge made. A message only the host sees keeps the
    /// words that say so (`private_to_host`), and no others.
    pub(super) events: Vec<Event>,
    /// The thread's reactions, oldest first: a repeated press is told from a change by them.
    pub(super) reactions: Vec<Event>,
    /// Each post by its file and a hash of its words: the newest message id recording it.
    posts: HashMap<(String, [u8; 32]), String>,
    /// The copies of thread posts, whose answers are part of the thread's history.
    copies: HashSet<String>,
    /// Where the line of each message to or from a connected session, or between two projects,
    /// starts, by id: the answers Yoke hands to who asked, and their requests.
    handed_lines: HashMap<String, u64>,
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

    /// Where the lines of the answers in `ids` start, oldest first, each with where the request it
    /// answers does.
    pub(super) fn answers(&self, ids: &HashMap<String, AgentPeer>) -> Vec<(u64, Option<u64>)> {
        let line = |id: &str| self.handed_lines.get(id).copied();
        let answers = self.events.iter().filter_map(|e| match e {
            Event::AgentChat {
                id,
                reply_to: Some(request),
                ..
            } if ids.contains_key(id) => Some((line(id)?, line(request))),
            _ => None,
        });
        answers.collect()
    }

    fn add(&mut self, at: u64, mut event: Event) {
        if matches!(event, Event::Reaction { .. }) {
            self.reactions.push(event);
            return;
        }
        let private = private_to_host(&event);
        match &mut event {
            Event::Reaction { .. }
            | Event::Delivery { .. }
            | Event::Interrupted { .. }
            | Event::Model { .. } => return,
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
                from,
                to,
                ..
            } => {
                if from.session || to.session || from.project != to.project {
                    self.handed_lines.insert(id.clone(), at);
                }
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
            Event::Sent {
                text,
                context,
                author,
                ..
            } => {
                *text = match private {
                    true if author.role == Role::Notice => IMESSAGE_UNDELIVERED.into(),
                    true => IMESSAGE_MARK.into(),
                    false => String::new(),
                };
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
        lines.into_iter().for_each(|(at, e)| index.add(at, e));
        index.read = read;
        Ok(get(index))
    }

    /// The event whose line starts at byte `at` of the thread's file, or None when that line isn't
    /// one.
    pub(super) fn event_at(&self, thread: &str, at: u64) -> io::Result<Option<Event>> {
        check_name(thread)?;
        let mut f = io::BufReader::new(fs::File::open(self.path(thread))?);
        f.seek(SeekFrom::Start(at))?;
        let mut line = Vec::new();
        io::BufRead::read_until(&mut f, b'\n', &mut line)?;
        #[cfg(test)]
        self.count_read(line.len());
        Ok(serde_json::from_str(String::from_utf8_lossy(&line).trim_end()).ok())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_only_the_host_sees_stays_so_without_its_words() {
        let from = FromImessage {
            chat: "c1".into(),
            message: "i1".into(),
            sent: None,
        };
        for (role, text, private) in [
            (Role::Host, imessage_text(&from, "Book the clinic"), true),
            (
                Role::Host,
                format!("{IMESSAGE_QUOTED} -->\nIs the clinic booked?"),
                true,
            ),
            (
                Role::Notice,
                imessage_undelivered_text(None, Some("The clinic")),
                true,
            ),
            (Role::Notice, "The clinic is booked".into(), false),
            (Role::Host, "Book the clinic".into(), false),
        ] {
            let mut index = OutboxIndex::default();
            let event = Event::Sent {
                id: "m1".into(),
                at: 1,
                text,
                to: "p".into(),
                label: "AD".into(),
                cook: None,
                context: Some("the clinic's page".into()),
                author: Author {
                    role,
                    ..Default::default()
                },
                ticket: None,
                group_id: None,
                unwatched: false,
            };
            assert_eq!(private_to_host(&event), private, "{event:?}");
            index.add(0, event);
            let kept = &index.events[0];
            assert_eq!(private_to_host(kept), private, "{kept:?}");
            assert!(!format!("{kept:?}").contains("clinic"), "{kept:?}");
        }
    }
}
