//! The canvas on the room wire. Each canvas added to a bead is a Yjs document
//! that the host's and guests' windows keep in step; this side only carries and
//! checks the pieces. A message (`sync1`: a state vector, `sync2` or `update`: a
//! Yjs update, `list`: a guest asking which canvases a bead has, or the host's
//! answer) travels as base64 split into parts that each fit one relay frame,
//! sealed as `yjs` frames like everything else in the room. Only the host's
//! window reads or writes the canvas file.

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

/// A part the host took in, and the member it came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Incoming {
    pub from: String,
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
pub fn open(key: &crate::seal::RoomKey, room: &str, body: &str) -> Result<Part, String> {
    let (id, plain) = key.open(KIND, room, body).map_err(|e| e.to_string())?;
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
    room: &str,
    p: &Part,
) -> Result<crate::room::Frame, String> {
    p.check()?;
    let plain = serde_json::to_vec(p).expect("serializable");
    Ok(crate::room::Frame {
        v: 1,
        kind: KIND.into(),
        body: Some(key.seal(KIND, room, &p.seal_id(), &plain)),
        ..Default::default()
    })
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
        let f = seal(&key, "r", &p).unwrap();
        assert_eq!(open(&key, "r", f.body.as_deref().unwrap()).unwrap(), p);
        let mut other = p.clone();
        other.part = 1;
        other.parts = 2;
        let forged = key.seal(KIND, "r", "c1-0", &serde_json::to_vec(&other).unwrap());
        assert!(open(&key, "r", &forged).is_err());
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
