//! What a video call's relay and apps say to each other: `src/callFormats.ts` in Rust. Both are
//! tested against test-fixtures/calls.json. A field this version doesn't know is dropped, so a
//! later one can add it.

use crate::seal::RoomKey;
use serde::{Deserialize, Deserializer, Serialize};

/// A Viewer watches and listens; everyone else can also speak.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Can {
    Speak,
    Watch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Live,
    /// The call is being replaced, as when someone is removed: nobody sends.
    Changing,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Person {
    pub member: String,
    /// Names them to the call server, which never sees a member id. Each generation has its own.
    pub p: String,
    pub can: Can,
    /// Their app has said it holds this generation's key.
    pub key: bool,
}

/// Each time a call is replaced it goes to its next generation, `gen`, with its own room on the call
/// server, passes and key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Call {
    pub id: String,
    pub gen: u64,
    pub state: State,
    pub started_by: String,
    /// Milliseconds since the epoch, as every time here is.
    pub started_at: u64,
    /// Whose app makes and hands out the key, in a project shared from a Mac.
    #[serde(deserialize_with = "present")]
    pub keeper: Option<String>,
    pub people: Vec<Person>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    Empty,
    Ended,
    ServerUnreachable,
    NoKey,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ended {
    pub id: String,
    pub why: Why,
}

/// The body of the relay's `call` frame, sent to everyone let in on connect and on each change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct News {
    #[serde(deserialize_with = "present")]
    pub call: Option<Call>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended: Option<Ended>,
}

/// The body of `POST /api/rooms/<room>/call`. It never says who asks or as what.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Ask {
    Start,
    Join { id: String },
    KeyHeld { id: String, gen: u64 },
    KeyMissing { id: String, gen: u64 },
    Leave { id: String },
    End { id: String },
}

/// Where a pass's holder gets the key: in the pass, or from the keeper's app in a `dm` frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "from", rename_all = "lowercase")]
pub enum KeyFrom {
    Relay { bytes: String },
    Keeper,
}

/// The answer to `start` and `join`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pass {
    pub v: u32,
    pub id: String,
    pub gen: u64,
    pub server: String,
    pub pass: String,
    pub expires_at: u64,
    pub p: String,
    pub can: Can,
    pub key: KeyFrom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "error", rename_all = "snake_case")]
pub enum Refusal {
    CallsOff,
    NotMember,
    /// A Viewer can't start a call.
    Viewer,
    /// Only who started the call, or an Owner, ends it.
    NotYours,
    CallEnded,
    Changing {
        retry_ms: u64,
    },
    ServerUnreachable,
}

/// The key, from the keeper's app to one person's, inside `dm::Sealed`, which adds its `kind`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Key {
    pub from: String,
    pub to: String,
    pub id: String,
    pub gen: u64,
    /// 32 bytes of unpadded base64url.
    pub bytes: String,
}

impl Key {
    pub fn is_key(&self) -> bool {
        RoomKey::decode(&self.bytes).is_some()
    }
}

/// Null is an answer here; a field that isn't there is a mistake, which serde would read as null.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    Option::deserialize(d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dm::Sealed;
    use serde::de::DeserializeOwned;
    use serde_json::Value;

    fn fixtures() -> Value {
        serde_json::from_str(include_str!("../../test-fixtures/calls.json")).unwrap()
    }

    /// Reads `v` as a `T` that says all of it, so a field with another name fails either way.
    fn whole<T: DeserializeOwned + Serialize>(v: &Value) -> T {
        let read: T = serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{v}: {e}"));
        assert_eq!(&serde_json::to_value(&read).unwrap(), v);
        read
    }

    #[test]
    fn the_shared_formats_read_whole() {
        let f = fixtures();
        for name in ["on", "changing", "off", "ended"] {
            let mut frame = f[name].clone();
            let fields = frame.as_object_mut().unwrap();
            assert_eq!(fields.remove("type"), Some("call".into()));
            assert_eq!(fields.remove("v"), Some(1.into()));
            whole::<News>(&frame);
        }
        let each = |name: &str| f[name].as_array().unwrap().clone();
        assert_eq!(each("ended_why").len(), 4);
        for why in each("ended_why") {
            whole::<Why>(&why);
        }
        assert_eq!(each("asks").len(), 6);
        for ask in each("asks") {
            whole::<Ask>(&ask);
        }
        assert_eq!(each("refusals").len(), 7);
        for refusal in each("refusals") {
            whole::<Refusal>(&refusal["body"]);
        }
        let pass: Pass = whole(&f["pass"]);
        assert!(matches!(pass.key, KeyFrom::Relay { .. }));
        let pass: Pass = whole(&f["pass_from_keeper"]);
        assert_eq!(pass.key, KeyFrom::Keeper);
        assert!(matches!(whole(&f["key"]), Sealed::CallKey(k) if k.is_key()));
    }

    #[test]
    fn a_call_that_doesnt_say_whether_there_is_a_keeper_is_not_read() {
        let mut call = fixtures()["changing"]["call"].clone();
        assert!(serde_json::from_value::<Call>(call.clone()).is_ok());
        call.as_object_mut().unwrap().remove("keeper");
        assert!(serde_json::from_value::<Call>(call).is_err());
        assert!(serde_json::from_str::<News>("{}").is_err());
    }
}
