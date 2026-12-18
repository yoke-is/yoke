//! Frames between the app and `yoked`: JSON sealed with the machine room's key (`seal.rs`), the
//! app's as [`Sender::Host`] and `yoked`'s as [`Sender::Remote`], so neither side, nor the relay,
//! can pass one side's frame off as the other's. The same sealed bodies go over the relay and
//! over `yoked call`. None is over [`MAX_SEALED`]; a larger frame goes as numbered `part`s.

use crate::seal::{RoomKey, Sender};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::{json, Value};
use std::collections::HashMap;

/// The seal's frame kind for every machine-room frame.
pub const KIND: &str = "machine";
/// Half a Durable Object WebSocket message's 1 MiB limit.
pub const MAX_SEALED: usize = 512 * 1024;
/// Bytes of a large frame's JSON per part: base64 in the part, then the seal's base64, stays
/// under [`MAX_SEALED`].
const PART_BYTES: usize = 256 * 1024;

/// A fresh message id for the seal.
pub fn new_id() -> String {
    let mut b = [0u8; 12];
    getrandom::getrandom(&mut b).expect("the system random source failed");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// `frame` sealed by `sender`, as one body or, when that would be too big, as parts.
pub fn seal(key: &RoomKey, sender: Sender, room: &str, frame: &Value) -> Vec<String> {
    let plain = serde_json::to_vec(frame).expect("serializable");
    let one = key.seal(sender, KIND, room, &new_id(), &plain);
    if one.len() <= MAX_SEALED {
        return vec![one];
    }
    let id = frame["id"]
        .as_str()
        .filter(|i| crate::seal::valid_id(i))
        .map_or_else(new_id, str::to_string);
    let chunks: Vec<&[u8]> = plain.chunks(PART_BYTES).collect();
    let of = chunks.len();
    chunks
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let part =
                json!({"t": "part", "id": id, "part": i + 1, "of": of, "data": B64.encode(c)});
            let body = serde_json::to_vec(&part).expect("serializable");
            key.seal(sender, KIND, room, &new_id(), &body)
        })
        .collect()
}

/// A body opened as `sender`'s JSON frame; refused when the seal doesn't hold for that sender.
pub fn open(key: &RoomKey, sender: Sender, room: &str, body: &str) -> Result<Value, String> {
    let (_, plain) = key
        .open(sender, KIND, room, body.trim())
        .map_err(|e| e.to_string())?;
    serde_json::from_slice(&plain).map_err(|_| "the frame isn't JSON".to_string())
}

/// Joins `part` frames back into the frame they were cut from.
#[derive(Default)]
pub struct Joiner {
    open: HashMap<String, Vec<Option<Vec<u8>>>>,
}

impl Joiner {
    /// The frame `f` completes: `f` itself when it isn't a part, the joined frame for its last
    /// part, else none yet.
    pub fn add(&mut self, f: Value) -> Option<Value> {
        if f["t"] != "part" {
            return Some(f);
        }
        let id = f["id"].as_str()?.to_string();
        let (part, of) = (f["part"].as_u64()? as usize, f["of"].as_u64()? as usize);
        if part == 0 || part > of || of > 4096 {
            return None;
        }
        let data = B64.decode(f["data"].as_str()?).ok()?;
        let slots = self
            .open
            .entry(id.clone())
            .or_insert_with(|| vec![None; of]);
        if slots.len() != of {
            return None;
        }
        slots[part - 1] = Some(data);
        if slots.iter().any(Option::is_none) {
            return None;
        }
        let whole: Vec<u8> = self
            .open
            .remove(&id)?
            .into_iter()
            .flatten()
            .flatten()
            .collect();
        serde_json::from_slice(&whole).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_large_answer_arrives_in_parts_of_at_most_512_kib() {
        let key = RoomKey::random();
        let big = "x".repeat(1_500_000);
        let frame = json!({"t": "answer", "id": "r1", "state": "done", "answer": big});
        let bodies = seal(&key, Sender::Remote, "m1", &frame);
        assert!(bodies.len() >= 3, "{} parts", bodies.len());
        assert!(bodies.iter().all(|b| b.len() <= MAX_SEALED));
        let mut j = Joiner::default();
        let mut got = None;
        for b in &bodies {
            got = j.add(open(&key, Sender::Remote, "m1", b).unwrap());
        }
        assert_eq!(got.unwrap(), frame);
    }

    #[test]
    fn a_frame_opens_only_as_the_side_that_sealed_it() {
        let key = RoomKey::random();
        let b = seal(&key, Sender::Remote, "m1", &json!({"t": "beat"})).remove(0);
        assert!(open(&key, Sender::Host, "m1", &b).is_err());
        assert!(open(&key, Sender::Remote, "m2", &b).is_err());
        assert_eq!(
            open(&key, Sender::Remote, "m1", &b).unwrap(),
            json!({"t": "beat"})
        );
    }
}
