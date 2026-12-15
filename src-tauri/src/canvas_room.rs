//! The canvas on the room wire. Each canvas added to a bead is a Yjs document
//! that the host's and guests' windows keep in step; this side only carries and
//! checks the pieces. A message (`sync1`: a state vector, `sync2` or `update`: a
//! Yjs update, `list`: a guest asking which canvases a bead has, or the host's
//! answer) travels as base64 split into parts that each fit one relay frame,
//! sealed as `yjs` frames like everything else in the room. Only the host's
//! window reads or writes the canvas file.

use crate::seal::Sender;
use serde::{Deserialize, Serialize};

pub const KIND: &str = "yjs";
/// Base64 characters in one part: with its JSON around it, well under a frame's plaintext.
pub const PART_CHARS: usize = 160_000;
/// The largest message, decoded: bigger edits (a large pasted image) aren't shared.
pub const MAX_BYTES: usize = 1024 * 1024;
/// Parts in the largest message.
pub const PARTS_MAX: u32 = (MAX_BYTES.div_ceil(3) * 4).div_ceil(PART_CHARS) as u32;
/// Parts kept for a window that hasn't read them; past this the oldest go, and
/// the next sync fills the gap.
pub const INBOX_MAX: usize = 400;
/// The longest message id; the sealed id adds `-<part>`.
const ID_MAX: usize = 40;

/// One part of a canvas message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Part {
    /// The canvas, as `bead/canvas`; for `list`, the bead alone.
    pub doc: String,
    pub op: String,
    /// The message's id, the same in each of its parts.
    pub id: String,
    pub part: u32,
    pub parts: u32,
    pub data: String,
}

/// A part the host took in, the member it came from, and that member's role: the window
/// puts back what a Collaborator deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Incoming {
    pub from: String,
    pub role: crate::room::RoomRole,
    #[serde(flatten)]
    pub part: Part,
}

impl Part {
    /// The bead the part is about.
    pub fn bead(&self) -> &str {
        self.doc.split_once('/').map_or(&self.doc, |(bead, _)| bead)
    }

    /// Refuses a part that names no bead or canvas, or is malformed or too big.
    pub fn check(&self) -> Result<(), String> {
        let bad = || format!("bad canvas id {:?}", self.doc);
        match self.op.as_str() {
            "list" => crate::canvas::rel_path(&self.doc).map(|_| ()),
            "sync1" | "sync2" | "update" => {
                let (bead, canvas) = self.doc.split_once('/').ok_or_else(bad)?;
                crate::canvas::canvas_path(bead, canvas).map(|_| ())
            }
            op => return Err(format!("unknown canvas op {op:?}")),
        }
        .map_err(|_| bad())?;
        if self.id.len() > ID_MAX || !crate::seal::valid_id(&self.id) {
            return Err("bad canvas message id".into());
        }
        if self.parts == 0 || self.parts > PARTS_MAX || self.part >= self.parts {
            return Err("a canvas change over 1 MB isn't shared".into());
        }
        // Every part but the last is a whole number of base64 quads, and so is the last.
        if self.data.len() > PART_CHARS
            || !self.data.len().is_multiple_of(4)
            || !self
                .data
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        {
            return Err("a canvas part isn't base64 of the allowed size".into());
        }
        Ok(())
    }

    /// The id it is sealed under, so a part can't be passed off as another.
    pub fn seal_id(&self) -> String {
        format!("{}-{}", self.id, self.part)
    }
}

/// Opens a sealed `yjs` body into a checked part.
pub fn open(
    key: &crate::seal::RoomKey,
    sender: Sender,
    room: &str,
    body: &str,
) -> Result<Part, String> {
    let (id, plain) = key
        .open(sender, KIND, room, body)
        .map_err(|e| e.to_string())?;
    let p: Part = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
    p.check()?;
    if id != p.seal_id() {
        return Err("a canvas part sealed under another id".into());
    }
    Ok(p)
}

/// Seals a checked part as a `yjs` frame.
pub fn seal(
    key: &crate::seal::RoomKey,
    sender: Sender,
    room: &str,
    p: &Part,
) -> Result<crate::room::Frame, String> {
    p.check()?;
    let plain = serde_json::to_vec(p).expect("serializable");
    Ok(crate::room::Frame {
        v: 1,
        kind: KIND.into(),
        body: Some(key.seal(sender, KIND, room, &p.seal_id(), &plain)),
        ..Default::default()
    })
}

/// Where someone's pointer is on a canvas and what they have selected. It travels
/// in `presence` frames, which the relay never stores: only the newest counts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cursor {
    /// The canvas (`bead/canvas`) the pointer is over; none once it left every canvas.
    pub doc: Option<String>,
    #[serde(default)]
    pub x: f64,
    #[serde(default)]
    pub y: f64,
    /// The ids of the selected elements.
    #[serde(default)]
    pub sel: Vec<String>,
}

/// The sealed id of a cursor's `presence` frame; the host's liveness one is `host`.
pub const CURSOR_ID: &str = "cursor";
/// Selected elements a cursor may name.
pub const SEL_MAX: usize = 500;
/// The longest element id (Excalidraw's are 21 characters).
const ELEMENT_ID_MAX: usize = 64;
/// A member's cursors closer together than this are dropped: windows send at most 10 a second.
pub const CURSOR_GAP: std::time::Duration = std::time::Duration::from_millis(50);

impl Cursor {
    /// The bead the pointer is over.
    pub fn bead(&self) -> Option<&str> {
        self.doc
            .as_deref()
            .map(|d| d.split_once('/').map_or(d, |(bead, _)| bead))
    }

    /// Refuses a cursor on no canvas, off any sane coordinate, or naming odd ids.
    pub fn check(&self) -> Result<(), String> {
        if let Some(doc) = &self.doc {
            let (bead, canvas) = doc
                .split_once('/')
                .ok_or_else(|| format!("bad canvas id {doc:?}"))?;
            crate::canvas::canvas_path(bead, canvas)
                .map_err(|_| format!("bad canvas id {doc:?}"))?;
        }
        if !(self.x.is_finite() && self.y.is_finite()) {
            return Err("a cursor off the canvas".into());
        }
        if self.sel.len() > SEL_MAX
            || !self.sel.iter().all(|id| {
                !id.is_empty()
                    && id.len() <= ELEMENT_ID_MAX
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            })
        {
            return Err("a cursor's selection isn't element ids".into());
        }
        Ok(())
    }
}

/// A cursor as the host passes it on: whose it is, by room member id and name.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Seen {
    pub from: String,
    pub name: String,
    pub cursor: Cursor,
}

/// Seals a cursor (a window's own) or a `Seen` (the host passing one on) as a `presence` frame.
pub fn seal_cursor(
    key: &crate::seal::RoomKey,
    sender: Sender,
    room: &str,
    body: &impl Serialize,
) -> crate::room::Frame {
    let plain = serde_json::to_vec(body).expect("serializable");
    crate::room::Frame {
        v: 1,
        kind: "presence".into(),
        body: Some(key.seal(sender, "presence", room, CURSOR_ID, &plain)),
        ..Default::default()
    }
}

/// Adds to a bounded inbox, dropping the oldest past `INBOX_MAX`.
pub fn push<T>(inbox: &mut Vec<T>, item: T) {
    if inbox.len() >= INBOX_MAX {
        inbox.remove(0);
    }
    inbox.push(item);
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// An update to `bead`'s canvas `c1`.
    pub(crate) fn part(bead: &str, data: &str) -> Part {
        Part {
            doc: format!("{bead}/c1"),
            op: "update".into(),
            id: "c1".into(),
            part: 0,
            parts: 1,
            data: data.into(),
        }
    }

    #[test]
    fn a_part_over_the_limits_or_for_no_bead_is_refused() {
        assert!(part("yoke-865.2", "AAEC").check().is_ok());
        assert!(part("../x", "AAEC").check().is_err());
        assert!(part(".hidden", "AAEC").check().is_err());
        assert!(part("yoke-1", &"A".repeat(PART_CHARS + 1)).check().is_err());
        assert!(part("yoke-1", "not base64!").check().is_err());
        assert!(part("yoke-1", "AAE").check().is_err(), "not whole quads");
        let mut big = part("yoke-1", "AAEC");
        big.parts = PARTS_MAX + 1;
        assert!(big.check().unwrap_err().contains("over 1 MB"));
        // 1 MiB of base64 fits in exactly PARTS_MAX parts; one more byte wouldn't.
        assert_eq!(PARTS_MAX, 9);
        let mut past = part("yoke-1", "AAEC");
        past.part = 1;
        assert!(past.check().is_err());
        let mut op = part("yoke-1", "AAEC");
        op.op = "draw".into();
        assert!(op.check().is_err());
        let mut doc = part("yoke-1", "AAEC");
        for bad in [
            "yoke-1",
            "yoke-1/",
            "yoke-1/../x",
            "yoke-1/Big",
            "yoke-1/a/b",
        ] {
            doc.doc = bad.into();
            assert!(doc.check().is_err(), "{bad}");
        }
        let mut list = part("yoke-1", "");
        list.op = "list".into();
        assert!(list.check().is_err(), "a list names the bead alone");
        list.doc = "yoke-1".into();
        assert!(list.check().is_ok());
        assert_eq!(list.bead(), "yoke-1");
        assert_eq!(part("yoke-1", "").bead(), "yoke-1");
    }

    #[test]
    fn a_part_resealed_under_another_parts_id_is_refused() {
        let key = crate::seal::RoomKey::random();
        let p = part("yoke-1", "AAEC");
        let f = seal(&key, Sender::Host, "r", &p).unwrap();
        assert_eq!(
            open(&key, Sender::Host, "r", f.body.as_deref().unwrap()).unwrap(),
            p
        );
        let mut other = p.clone();
        other.part = 1;
        other.parts = 2;
        let forged = key.seal(
            Sender::Host,
            KIND,
            "r",
            "c1-0",
            &serde_json::to_vec(&other).unwrap(),
        );
        assert!(open(&key, Sender::Host, "r", &forged).is_err());
    }

    #[test]
    fn the_inbox_keeps_the_newest() {
        let mut v = Vec::new();
        for i in 0..INBOX_MAX + 3 {
            push(&mut v, i);
        }
        assert_eq!(v.len(), INBOX_MAX);
        assert_eq!(v[0], 3);
    }
}
