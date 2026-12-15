//! A project's Library on the room wire, for its guests. A guest asks the host's app for the
//! list, an item's content, or to add an item; the host's app checks the asker's role in its
//! own member record and answers. Each message is a JSON header line, then the item's bytes
//! if it carries any, base64'd and cut into parts that each fit one relay frame. The parts are
//! sealed with the room key as `presence` frames under ids `lib-<request>-<part>`: the relay
//! passes presence only to members online and let in, and never stores it, so Library content
//! never sits in the relay or pushes chat and canvas history out of its backlogs.

use crate::room::Frame;
use crate::seal::{RoomKey, Sender};
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// The relay frame type the parts travel as.
pub const KIND: &str = "presence";
/// Every Library part's sealed id starts with this, so it is told from a cursor unopened.
pub const PREFIX: &str = "lib-";
/// Base64 characters in one part: with its JSON around it, well under a frame's plaintext.
pub const PART_CHARS: usize = 160_000;
/// The longest header: a list of many items.
const HEADER_MAX: usize = 4 * 1024 * 1024;
/// The largest message, decoded: an item at the Library's own cap and its header.
const MESSAGE_MAX: usize = crate::library::MAX_BYTES + HEADER_MAX;
/// Parts in the largest message.
pub const PARTS_MAX: u32 = (MESSAGE_MAX.div_ceil(3) * 4).div_ceil(PART_CHARS) as u32;
/// The longest request id.
const REQ_MAX: usize = 40;
/// A message missing parts for this long is dropped: a part was lost on the way.
pub const STALE: Duration = Duration::from_secs(120);

/// What a guest asks of the host's Library.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Ask {
    List {},
    Get {
        item: String,
    },
    /// Add an item; a file's, recording's or text's bytes follow the header.
    Add {
        kind: crate::library::Kind,
        #[serde(default)]
        title: String,
        #[serde(default)]
        mime: String,
        #[serde(default)]
        url: Option<String>,
    },
}

/// The host's answer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reply {
    Items {
        items: Vec<crate::library::Item>,
    },
    /// An item's content: its bytes follow the header.
    Content {
        mime: String,
    },
    Added {
        item: crate::library::Item,
    },
    Refused {
        error: String,
    },
}

/// One part of a Library message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Part {
    pub req: String,
    pub part: u32,
    pub parts: u32,
    pub data: String,
}

impl Part {
    fn check(&self) -> Result<(), String> {
        if self.req.len() > REQ_MAX || !crate::seal::valid_id(&self.req) {
            return Err("bad Library request id".into());
        }
        if self.parts == 0 || self.parts > PARTS_MAX || self.part >= self.parts {
            return Err("a Library message over the size limit".into());
        }
        if self.data.len() > PART_CHARS
            || !self.data.len().is_multiple_of(4)
            || !self
                .data
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        {
            return Err("a Library part isn't base64 of the allowed size".into());
        }
        Ok(())
    }

    fn seal_id(&self) -> String {
        format!("{PREFIX}{}-{}", self.req, self.part)
    }
}

/// What a guest's window says when the host answers with the wrong kind of reply.
pub const OTHER_REPLY: &str = "The host's Yoke answered with something else; try again.";

/// The ask and bytes for adding `new`, from what the window sends.
pub fn add_ask(new: crate::library::NewItem) -> Result<(Ask, Vec<u8>), String> {
    use crate::library::Kind;
    let kind = new.kind.ok_or("Say what kind of item this is.")?;
    let payload = match kind {
        Kind::Url => Vec::new(),
        Kind::Text => new.text.unwrap_or_default().into_bytes(),
        Kind::File | Kind::Audio => {
            let data = new.data.unwrap_or_default();
            if data.len() > crate::library::MAX_BYTES / 3 * 4 + 4 {
                return Err("That file is too big for the Library (25 MB at most).".into());
            }
            base64::engine::general_purpose::STANDARD
                .decode(data.trim())
                .map_err(|_| "That file couldn't be read.".to_string())?
        }
    };
    let ask = Ask::Add {
        kind,
        title: new.title,
        mime: new.mime,
        url: new.url,
    };
    Ok((ask, payload))
}

/// A fresh request id.
pub fn new_req() -> String {
    crate::store::new_id()
}

/// Seals `header` and `payload` as the parts of request `req`.
pub fn seal(
    key: &RoomKey,
    sender: Sender,
    room: &str,
    req: &str,
    header: &impl Serialize,
    payload: &[u8],
) -> Result<Vec<Frame>, String> {
    let mut message = serde_json::to_vec(header).expect("serializable");
    if message.len() > HEADER_MAX {
        return Err("That list is too long to send.".into());
    }
    message.push(b'\n');
    message.extend_from_slice(payload);
    if message.len() > MESSAGE_MAX {
        return Err("That item is too big for the Library (25 MB at most).".into());
    }
    let data = base64::engine::general_purpose::STANDARD.encode(&message);
    let chunks: Vec<&str> = data
        .as_bytes()
        .chunks(PART_CHARS)
        .map(|c| std::str::from_utf8(c).expect("base64 is ascii"))
        .collect();
    let parts = chunks.len() as u32;
    chunks
        .into_iter()
        .enumerate()
        .map(|(i, d)| {
            let p = Part {
                req: req.into(),
                part: i as u32,
                parts,
                data: d.into(),
            };
            p.check()?;
            let body = key.seal(
                sender,
                KIND,
                room,
                &p.seal_id(),
                &serde_json::to_vec(&p).expect("serializable"),
            );
            Ok(Frame {
                v: 1,
                kind: KIND.into(),
                body: Some(body),
                ..Frame::default()
            })
        })
        .collect()
}

/// Whether a `presence` body is a Library part, read without opening it.
pub fn is_library(body: &str) -> bool {
    body.starts_with(PREFIX)
}

/// Opens a sealed Library part from `sender`.
pub fn open(key: &RoomKey, sender: Sender, room: &str, body: &str) -> Result<Part, String> {
    let (id, plain) = key
        .open(sender, KIND, room, body)
        .map_err(|e| e.to_string())?;
    let p: Part = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
    p.check()?;
    if id != p.seal_id() {
        return Err("a Library part sealed under another id".into());
    }
    Ok(p)
}

/// A whole message: its header and the bytes after it.
pub type Message = (Vec<u8>, Vec<u8>);

struct Partial {
    req: String,
    got: Vec<Option<String>>,
    left: u32,
    at: Instant,
}

/// Puts each sender's parts back together. One message at a time per sender: a part of a new
/// request drops the one before, so no sender holds more than one message's worth.
#[derive(Default)]
pub struct Assembler {
    by: HashMap<String, Partial>,
}

impl Assembler {
    /// Takes `p` from `who`; the whole message once its last part is in.
    pub fn take(&mut self, who: &str, p: Part, now: Instant) -> Option<Result<Message, String>> {
        self.by.retain(|_, m| now.duration_since(m.at) < STALE);
        let m = self.by.entry(who.to_string()).or_insert_with(|| Partial {
            req: p.req.clone(),
            got: vec![None; p.parts as usize],
            left: p.parts,
            at: now,
        });
        if m.req != p.req || m.got.len() != p.parts as usize {
            *m = Partial {
                req: p.req.clone(),
                got: vec![None; p.parts as usize],
                left: p.parts,
                at: now,
            };
        }
        m.at = now;
        let slot = &mut m.got[p.part as usize];
        if slot.is_none() {
            m.left -= 1;
        }
        *slot = Some(p.data);
        if m.left > 0 {
            return None;
        }
        let m = self.by.remove(who).expect("just filled");
        let data: String = m.got.into_iter().map(Option::unwrap_or_default).collect();
        Some(decode(&data))
    }

    /// Forgets `who`'s unfinished message.
    pub fn forget(&mut self, who: &str) {
        self.by.remove(who);
    }
}

fn decode(data: &str) -> Result<Message, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| "a Library message that isn't base64".to_string())?;
    let at = bytes
        .iter()
        .position(|&b| b == b'\n')
        .ok_or("a Library message with no header")?;
    Ok((bytes[..at].to_vec(), bytes[at + 1..].to_vec()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seal::RoomKey;

    fn parts_of(key: &RoomKey, sender: Sender, frames: &[Frame]) -> Vec<Part> {
        frames
            .iter()
            .map(|f| open(key, sender, "r1", f.body.as_deref().unwrap()).unwrap())
            .collect()
    }

    #[test]
    fn a_big_item_travels_in_frame_sized_parts_and_comes_back_whole() {
        let key = RoomKey::random();
        let bytes: Vec<u8> = (0..1_000_000u32).map(|i| (i * 7) as u8).collect();
        let header = Reply::Content {
            mime: "image/png".into(),
        };
        let frames = seal(&key, Sender::Host, "r1", "q1", &header, &bytes).unwrap();
        assert!(frames.len() > 1);
        for f in &frames {
            assert_eq!(f.kind, "presence");
            // The relay refuses a body over 256 KB.
            assert!(f.body.as_ref().unwrap().len() < 256 * 1024);
            assert!(is_library(f.body.as_ref().unwrap()));
        }
        let mut a = Assembler::default();
        let now = Instant::now();
        let mut parts = parts_of(&key, Sender::Host, &frames);
        // Out of order, and with a part repeated, it still comes back whole once.
        parts.reverse();
        let last = parts.pop().unwrap();
        for p in parts.iter().cloned().chain(parts.first().cloned()) {
            assert!(a.take("host", p, now).is_none());
        }
        let (h, payload) = a.take("host", last, now).unwrap().unwrap();
        assert_eq!(serde_json::from_slice::<Reply>(&h).unwrap(), header);
        assert_eq!(payload, bytes);
    }

    #[test]
    fn a_part_from_the_wrong_sender_or_under_another_id_is_refused() {
        let key = RoomKey::random();
        let frames = seal(&key, Sender::Guest, "r1", "q1", &Ask::List {}, b"").unwrap();
        let body = frames[0].body.as_deref().unwrap();
        // A guest can't pass its part off as the host's, or move it to another room.
        assert!(open(&key, Sender::Host, "r1", body).is_err());
        assert!(open(&key, Sender::Guest, "r2", body).is_err());
        assert!(open(&RoomKey::random(), Sender::Guest, "r1", body).is_err());
        // Relabelled as another request's part.
        let p = Part {
            req: "q2".into(),
            part: 0,
            parts: 1,
            data: "AAAA".into(),
        };
        let forged = key.seal(
            Sender::Guest,
            KIND,
            "r1",
            "lib-q1-0",
            &serde_json::to_vec(&p).unwrap(),
        );
        assert!(open(&key, Sender::Guest, "r1", &forged).is_err());
    }

    #[test]
    fn too_big_is_refused_before_sending_and_a_lost_part_is_dropped_later() {
        let key = RoomKey::random();
        let big = vec![0u8; crate::library::MAX_BYTES + HEADER_MAX];
        assert!(seal(&key, Sender::Guest, "r1", "q1", &Ask::List {}, &big).is_err());
        let frames = seal(
            &key,
            Sender::Guest,
            "r1",
            "q1",
            &Ask::List {},
            &[1u8; 300_000],
        )
        .unwrap();
        let parts = parts_of(&key, Sender::Guest, &frames);
        let mut a = Assembler::default();
        let t0 = Instant::now();
        assert!(a.take("g", parts[0].clone(), t0).is_none());
        // The rest arrive after the first went stale: the message starts again, unfinished.
        for p in &parts[1..] {
            assert!(a.take("g", p.clone(), t0 + STALE).is_none());
        }
        // A new request from the same guest replaces an unfinished one.
        let next = seal(&key, Sender::Guest, "r1", "q2", &Ask::List {}, b"").unwrap();
        let p = parts_of(&key, Sender::Guest, &next).pop().unwrap();
        let (h, _) = a.take("g", p, t0 + STALE).unwrap().unwrap();
        assert_eq!(serde_json::from_slice::<Ask>(&h).unwrap(), Ask::List {});
    }

    #[test]
    fn a_header_that_names_an_unknown_op_or_field_is_refused() {
        assert!(serde_json::from_str::<Ask>(r#"{"op":"remove","item":"x"}"#).is_err());
        assert!(serde_json::from_str::<Ask>(r#"{"op":"list","role":"owner"}"#).is_err());
    }
}
