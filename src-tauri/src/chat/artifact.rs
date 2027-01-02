//! Something an agent made out of a conversation that isn't software: a document, such as a
//! framework or an outline, or a sketch. The agent asks through the outbox, naming the message it
//! came from and the task or epic it belongs to; Yoke keeps it in the project's Library on that
//! card, where the Board shows it, enters it in the audit log, and leaves the agent its reference.
//! Remove in the Library is its undo.

use super::*;
use crate::item_share_snapshots::TASKS_UNREAD;
use crate::item_shares::Kind;
use crate::library::{Artifact, Library, Made};
use base64::Engine;

/// The first line of an outbox file that hands Yoke an artifact.
pub(super) const MARKER: &str = "<!-- yoke:artifact -->";

/// The kind of an artifact's entry in the audit log.
const AUDITED: &str = "artifact";

/// The longest document, in bytes.
const MAX_DOCUMENT: usize = 256 * 1024;
/// The largest sketch, as a PNG's bytes.
const MAX_SKETCH: usize = 4 * 1024 * 1024;

/// Refused rather than held: looking a card up again at each read of the outbox could take minutes
/// each time, with the project's other posts waiting behind it.
const NO_TASKS: &str = "Yoke couldn't read this project's tasks to find the card. Send it again in a few minutes under a new file name";

const UNREADABLE: &str = "Yoke can't read this request. It takes \"from\", \"said\" (the message it came from, as msg-<id>), one of \"task\" or \"epic\", a \"title\", and one of \"document\" (Markdown) or \"sketch\" (a PNG in base64)";

/// Who hears that an artifact was kept, given its project's id.
pub(super) type Told = Box<dyn Fn(&str) + Send + Sync>;

/// A request, as its outbox file states it after the marker.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    from: String,
    /// A person's message in the conversation it came from, as `msg-<id>`.
    said: String,
    #[serde(default)]
    task: Option<String>,
    #[serde(default)]
    epic: Option<String>,
    title: String,
    #[serde(default)]
    document: Option<String>,
    #[serde(default)]
    sketch: Option<String>,
}

type Answer<T> = std::result::Result<T, String>;

/// A request that may be kept.
struct Checked {
    /// The task or epic's id in the tracker.
    card: String,
    made: Made,
    from_guest: bool,
}

/// The number of the first line of `text` that holds a password, a key or an invite link. The check
/// Memory's text gets, which knows `password: …` and leaves a document's file paths and links alone.
fn secret_line(text: &str) -> Option<usize> {
    let shown = crate::secrets::redact_for_memory(text);
    if shown == text {
        return None;
    }
    let same = (text.bytes().zip(shown.bytes()))
        .take_while(|(a, b)| a == b)
        .count();
    Some(
        text.as_bytes()[..same]
            .iter()
            .filter(|b| **b == b'\n')
            .count()
            + 1,
    )
}

/// Whether `bytes` is a PNG from its header to its last chunk, so one cut short isn't kept.
fn whole_png(bytes: &[u8]) -> bool {
    let Some(mut rest) = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n") else {
        return false;
    };
    let mut first = true;
    // Each chunk: its data's length, its name, the data and a checksum.
    while let Some((length, after)) = rest.split_first_chunk::<4>() {
        let name = after.get(..4).unwrap_or_default();
        if first && name != b"IHDR" {
            return false;
        }
        first = false;
        let size = u32::from_be_bytes(*length) as usize + 8;
        let Some(next) = after.get(size..) else {
            return false;
        };
        if name == b"IEND" {
            return true;
        }
        rest = next;
    }
    false
}

impl Request {
    /// The title on one line.
    fn title(&self) -> String {
        self.title.split_whitespace().collect::<Vec<_>>().join(" ")
    }

    fn card(&self) -> Option<(Kind, &str)> {
        match (&self.task, &self.epic) {
            (Some(t), None) => Some((Kind::Task, t.trim())),
            (None, Some(e)) => Some((Kind::Epic, e.trim())),
            _ => None,
        }
    }

    fn made(&self) -> Answer<Made> {
        match (&self.document, &self.sketch) {
            (Some(d), None) => {
                if d.trim().is_empty() {
                    return Err("the document is empty".into());
                }
                if d.len() > MAX_DOCUMENT {
                    return Err("the document is over 256 KB. Shorten it or split it".into());
                }
                if let Some(line) = secret_line(d) {
                    return Err(format!("line {line} of the document looks like it holds a password, key or invite link. Take it out with its label (such as \"password:\", which can be on a line above), or reword both if it holds none, and send it again under a new file name"));
                }
                Ok(Made::Document(d.clone()))
            }
            (None, Some(s)) => {
                let s = s.trim();
                let s = s.strip_prefix("data:image/png;base64,").unwrap_or(s);
                let png = base64::engine::general_purpose::STANDARD
                    .decode(s)
                    .ok()
                    .filter(|b| whole_png(b))
                    .ok_or("the sketch isn't a whole PNG in base64")?;
                if png.len() > MAX_SKETCH {
                    return Err("the sketch is over 4 MB. Make the picture smaller".into());
                }
                Ok(Made::Sketch(png))
            }
            _ => Err(UNREADABLE.into()),
        }
    }
}

/// Whether an invited person wrote the message `said`, or why nothing may be made from it: it must
/// be a person's own, still there, and one that everyone who can open the Library could read.
fn by_guest(dir: &Path, project: &str, events: &[Event], said: &str) -> Result<Answer<bool>> {
    let id = said.strip_prefix("msg-").unwrap_or_default();
    let found = events.iter().enumerate().find(|(_, e)| {
        matches!(e, Event::Sent { id: i, author, .. } | Event::Steered { id: i, author, .. }
            if i == id && matches!(author.role, Role::Host | Role::Guest))
    });
    let Some((at, event)) = found else {
        return Ok(Err(
            "\"said\" must be a message a person wrote in this project's chat, as msg-<id>".into(),
        ));
    };
    if (events.iter())
        .any(|e| matches!(e, Event::Cancelled { id: i, deleted: true, .. } if i == id))
    {
        return Ok(Err("that message was deleted".into()));
    }
    if stays_with_host(events, id) {
        return Ok(Err(
            "only the owner sees that message, and others can open the Library".into(),
        ));
    }
    let view = crate::channels::view(dir, project)?;
    let written = crate::channels::written(dir, project)?;
    if crate::channels::private_at(&view, &written, at, event).is_some() {
        return Ok(Err(
            "that message is in a private channel, and people outside it can open the Library"
                .into(),
        ));
    }
    Ok(Ok(matches!(
        event,
        Event::Sent { author, .. } | Event::Steered { author, .. } if author.role == Role::Guest
    )))
}

/// A task or epic as people read it: `task-760w.1`.
fn card_name(kind: Kind, id: &str) -> String {
    let word = if kind == Kind::Epic { "epic" } else { "task" };
    format!("{word}-{}", &id[id.rfind('-').map_or(0, |i| i + 1)..])
}

impl Threads {
    /// Call `f` with a project's id each time an agent's artifact is kept in its Library. Set
    /// once; a later call changes nothing.
    pub fn on_kept(&self, f: impl Fn(&str) + Send + Sync + 'static) {
        let _ = self.kept.set(Box::new(f));
    }

    /// Keeps what an outbox file hands over, or tells its sender why not. Whether the file is done
    /// with: false when a Stop came first, so it waits for Resume.
    pub(super) fn agent_artifact(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        post: &Outgoing,
        deliver: &dyn Fn() -> bool,
    ) -> Result<bool> {
        let body = post.text.strip_prefix(MARKER).unwrap_or_default().trim();
        let request = serde_json::from_str::<Request>(body).ok();
        let from = request.as_ref().map_or("", |r| r.from.trim()).to_string();
        let entry = crate::audit::hash(&format!("{}\n{}", post.file, post.text));
        let store = bridge.store();
        // Read again after its audit entry, its note or its move failed: it is kept, whatever has
        // become of the message or the agent since.
        let before = Library::of(store.dir(), &project.id)?.made_before(&entry)?;
        let checked = match (&request, &before) {
            (Some(_), Some(_)) => Ok(None),
            (Some(request), None) => self.checked(bridge, project, request, &from)?.map(Some),
            (None, _) => Err(UNREADABLE.into()),
        };
        let refuse = |why: &str| {
            // Asked once, so the reason is left and the file is done with, or neither.
            if !deliver() {
                return Ok(false);
            }
            let why = format!("Nothing was kept: {}.", why.trim_end_matches('.'));
            agent::tell_session(bridge, project, &from, (&post.file, None), &why, &|| true);
            Ok(true)
        };
        // Checking can take a read of the tracker or of another Mac. A Stop meanwhile holds a refusal
        // too, whose reason wouldn't be left now.
        if !deliver() {
            return Ok(false);
        }
        let (request, checked) = match (request, checked) {
            (Some(request), Ok(checked)) => (request, checked),
            (_, Err(why)) => return refuse(&why),
            (None, Ok(_)) => return refuse(UNREADABLE),
        };
        let title = request.title();
        if let Some(Checked {
            card,
            made,
            from_guest,
        }) = checked
        {
            let artifact = Artifact::Made {
                key: &entry,
                title: &title,
                card: &card,
                made,
                from_guest,
            };
            match Library::keep_artifact(store, &project.id, artifact, &from, now_ms()) {
                Ok(_) => {
                    if let Some(told) = self.kept.get() {
                        told(&project.id);
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::InvalidInput => return refuse(&e.to_string()),
                Err(e) => return Err(e.into()),
            }
        }
        let Some((kept, there)) = Library::of(store.dir(), &project.id)?.made_before(&entry)?
        else {
            // The project was removed meanwhile, and its Library with it.
            return refuse("this project's Library is gone");
        };
        let kind = if request.epic.is_some() {
            Kind::Epic
        } else {
            Kind::Task
        };
        let what = if request.document.is_some() {
            "document"
        } else {
            "sketch"
        };
        let said = request.said.trim();
        let card = kept.card;
        let name = card_name(kind, &card);
        let entered = |e: &crate::audit::Entry| {
            e.kind == AUDITED && e.input.as_deref() == Some(entry.as_str())
        };
        if !(crate::audit::read(store.dir(), &project.id)?.entries.iter()).any(entered) {
            let mut fact = crate::audit::Fact::new(
                now_ms(),
                AUDITED,
                format!("{from} made the {what} \"{title}\" from {said} and put it on {name}. Remove it in the Library to undo"),
                crate::audit::Actor::agent(&from),
            );
            fact.agent = Some(from.clone());
            fact.input = Some(entry.clone());
            fact.link = Some(match kind {
                Kind::Epic => format!("epic:{card}"),
                _ => format!("task:{card}"),
            });
            crate::audit::record(store.dir(), &project.id, &[fact])?;
        }
        let id = kept.item;
        let note = if there {
            format!("lib-{id}\nThe {what} is on {name} and in the Library. Write lib-{id} in your reply to link it.")
        } else {
            format!("Yoke kept this {what} on {name} earlier, and it has since been removed.")
        };
        bridge.note_outbox(project, &post.file, OutboxNote::Kept, &note)?;
        Ok(true)
    }

    /// What a request hands over and its card, or why Yoke won't keep it.
    fn checked(
        &self,
        bridge: &KitchenBridge,
        project: &Project,
        request: &Request,
        from: &str,
    ) -> Result<Answer<Checked>> {
        let Some((kind, named)) = request.card() else {
            return Ok(Err(UNREADABLE.into()));
        };
        let made = match request.made() {
            Ok(made) => made,
            Err(why) => return Ok(Err(why)),
        };
        let title = request.title();
        if title.is_empty() {
            return Ok(Err("it needs a title".into()));
        }
        if secret_line(&title).is_some() {
            return Ok(Err(
                "the title looks like it holds a password, key or invite link".into(),
            ));
        }
        if !matches!(
            agent::member(bridge, project, from)?,
            agent::Member::Agent | agent::Member::Session
        ) {
            return Ok(Err("\"from\" isn't an agent of this project".into()));
        }
        let events = self.load(&project.id)?;
        let dir = bridge.store().dir();
        let from_guest = match by_guest(dir, &project.id, &events, request.said.trim())? {
            Ok(from_guest) => from_guest,
            Err(why) => return Ok(Err(why)),
        };
        let Some(links) = self.links.get() else {
            return Ok(Err(NO_TASKS.into()));
        };
        Ok(match links.find(&project.id, kind, named) {
            Ok(found) => Ok(Checked {
                card: found.id,
                made,
                from_guest,
            }),
            Err(why) if why == TASKS_UNREAD => Err(NO_TASKS.into()),
            Err(why) => Err(why),
        })
    }
}

#[cfg(test)]
mod tests;
