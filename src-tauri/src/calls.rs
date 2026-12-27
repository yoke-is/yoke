//! What a video call's relay and apps say to each other: `src/callFormats.ts` in Rust. Both are
//! tested against test-fixtures/calls.json. A field this version doesn't know is dropped, so a
//! later one can add it.

use crate::seal::RoomKey;
use serde::{Deserialize, Deserializer, Serialize};
use std::fmt;
use std::time::Instant;

/// The type of the relay's frame that says what a project's call is.
pub const KIND: &str = "call";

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
    /// The app they joined from last, by the name it gave itself (`Ask`).
    pub seat: String,
    /// That app has said it holds this generation's key.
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
/// `seat` is a random name the asking window gave itself when it opened, so one person's apps can be
/// told apart, and `again` is one coming back in by itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Ask {
    Start {
        seat: String,
    },
    Join {
        id: String,
        seat: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        again: bool,
    },
    KeyHeld {
        id: String,
        gen: u64,
        seat: String,
    },
    KeyMissing {
        id: String,
        gen: u64,
        seat: String,
    },
    Leave {
        id: String,
        seat: String,
    },
    End {
        id: String,
    },
}

/// Where a pass's holder gets the key: in the pass, or from the keeper's app in a `dm` frame.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "from", rename_all = "lowercase")]
pub enum KeyFrom {
    Relay { bytes: String },
    Keeper,
}

/// Without the key, so none reaches a log.
impl fmt::Debug for KeyFrom {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            KeyFrom::Relay { .. } => "Relay",
            KeyFrom::Keeper => "Keeper",
        })
    }
}

/// The answer to `start` and `join`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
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

/// Without the pass or the key, so neither reaches a log.
impl fmt::Debug for Pass {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Pass")
            .field("id", &self.id)
            .field("gen", &self.gen)
            .field("can", &self.can)
            .field("key", &self.key)
            .finish_non_exhaustive()
    }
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
    /// They have joined from another of their apps since.
    Elsewhere,
    ServerUnreachable,
}

/// What the relay says to an `Ask`, when it has something to say.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Answer {
    Pass(Pass),
    Refused(Refusal),
}

impl Answer {
    /// None for anything this version can't act on, a pass whose key isn't one included.
    pub fn read(body: &str) -> Option<Answer> {
        let answer = serde_json::from_str(body).ok()?;
        match &answer {
            Answer::Pass(p) if p.v != 1 => None,
            Answer::Pass(Pass {
                key: KeyFrom::Relay { bytes },
                ..
            }) if RoomKey::decode(bytes).is_none() => None,
            _ => Some(answer),
        }
    }
}

/// The key, from the keeper's app to one person's, inside `dm::Sealed`, which adds its `kind`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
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

/// Without the key, so none reaches a log.
impl fmt::Debug for Key {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Key")
            .field("from", &self.from)
            .field("to", &self.to)
            .field("id", &self.id)
            .field("gen", &self.gen)
            .finish_non_exhaustive()
    }
}

/// Reads the relay's `call` frame. None for one this version can't read.
pub fn read_news(frame: &str) -> Option<News> {
    let mut v: serde_json::Value = serde_json::from_str(frame).ok()?;
    let fields = v.as_object_mut()?;
    if fields.remove("type")? != KIND || fields.remove("v")? != 1 {
        return None;
    }
    serde_json::from_value(v).ok()
}

pub const NOT_YOURS_TO_GIVE: &str =
    "Only the person the call names can hand out its key, and only to people in it";

/// What this Mac has heard of one project's call, in memory only. The window, which runs the call
/// (`src/callKeys.ts`), reads it with `seen` and decides from it who holds which key.
#[derive(Default)]
pub struct Desk {
    news: Option<News>,
    /// The key the keeper sent for the generation `news` names.
    key: Option<Key>,
    /// The relay has said what the call is on the connection there is now.
    current: bool,
    /// When the relay last said anything while `current`.
    heard: Option<Instant>,
}

/// A project's call as the window reads it.
#[derive(Clone, Default, PartialEq, Serialize)]
pub struct Seen {
    /// This person's member id, once the relay has said it.
    pub me: Option<String>,
    /// How long ago the relay was last heard, in milliseconds. After a lost connection it goes on
    /// growing until the new one has said what the call is.
    pub heard_ms: Option<u64>,
    /// None until the relay has said there can be calls here.
    pub news: Option<News>,
    pub key: Option<Key>,
}

impl Desk {
    /// The live call, when it is `id` in generation `gen` and the relay is there to ask.
    fn live(&self, id: &str, gen: u64) -> Option<&Call> {
        let call = self.news.as_ref()?.call.as_ref()?;
        (self.current && call.state == State::Live && call.id == id && call.gen == gen)
            .then_some(call)
    }

    /// The relay said what the call is. One it said in a way this version can't read leaves
    /// nothing to go by.
    pub fn told(&mut self, news: Option<News>, now: Instant) {
        let Some(news) = news else {
            return self.clear();
        };
        (self.news, self.current, self.heard) = (Some(news), true, Some(now));
        let key = self.key.take();
        self.key = key.filter(|k| self.live(&k.id, k.gen).is_some());
    }

    /// Something came from the relay.
    pub fn heard(&mut self, now: Instant) {
        if self.current {
            self.heard = Some(now);
        }
    }

    /// The connection ended. What was heard stands for as long as the window lets it.
    pub fn offline(&mut self) {
        self.current = false;
    }

    /// Out of the project, or stopped: there is no call here, and no key.
    pub fn clear(&mut self) {
        *self = Desk::default();
    }

    /// Whether a call is on, so the relay is pinged often enough to notice losing it in time.
    pub fn on(&self) -> bool {
        self.news.as_ref().is_some_and(|n| n.call.is_some())
    }

    /// Takes a key someone in the project sent this person: from the keeper the relay named, for
    /// the generation that is live, else it is dropped.
    pub fn take(&mut self, key: Key) {
        let keeper = self.live(&key.id, key.gen).and_then(|c| c.keeper.as_ref());
        if keeper == Some(&key.from) {
            self.key = Some(key);
        }
    }

    /// Whether this person's app may send `key` now: they are the keeper, and who it is for is
    /// in the call.
    pub fn may_give(&self, key: &Key) -> bool {
        self.live(&key.id, key.gen).is_some_and(|c| {
            c.keeper.as_ref() == Some(&key.from)
                && key.to != key.from
                && c.people.iter().any(|p| p.member == key.to)
        }) && key.is_key()
    }

    pub fn seen(&self, me: Option<&str>, now: Instant) -> Seen {
        let since = |at: Instant| now.saturating_duration_since(at).as_millis() as u64;
        Seen {
            me: me.map(str::to_string),
            heard_ms: self.heard.map(since),
            news: self.news.clone(),
            key: self.key.clone(),
        }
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
        assert_eq!(each("asks").len(), 7);
        for ask in each("asks") {
            whole::<Ask>(&ask);
        }
        assert_eq!(each("refusals").len(), 8);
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

    fn told(name: &str) -> Option<News> {
        read_news(&fixtures()[name].to_string())
    }

    /// The fixture's key: from user_2a, the keeper, to user_9c, for the generation that is on.
    fn key() -> Key {
        serde_json::from_value(fixtures()["key"].clone()).unwrap()
    }

    fn on(now: Instant) -> Desk {
        let mut desk = Desk::default();
        desk.told(told("on"), now);
        desk
    }

    #[test]
    fn a_key_is_kept_only_from_the_keeper_for_the_generation_that_is_live() {
        let now = Instant::now();
        let mut desk = Desk::default();
        desk.take(key());
        assert!(desk.key.is_none(), "before the relay said there is a call");
        let mut desk = on(now);
        for wrong in [
            Key {
                from: "user_x".into(),
                ..key()
            },
            Key {
                id: "c_other".into(),
                ..key()
            },
            Key { gen: 2, ..key() },
            Key { gen: 4, ..key() },
        ] {
            desk.take(wrong);
            assert!(desk.key.is_none());
        }
        desk.take(key());
        assert_eq!(desk.seen(None, now).key, Some(key()));
        desk.told(told("on"), now);
        assert!(desk.key.is_some(), "the same generation");
        desk.told(told("changing"), now);
        assert!(desk.key.is_none(), "replaced");
        desk.take(Key { gen: 4, ..key() });
        assert!(desk.key.is_none(), "nobody is the keeper yet");
    }

    #[test]
    fn a_key_goes_only_from_the_keeper_to_someone_in_the_live_call() {
        let now = Instant::now();
        let desk = on(now);
        assert!(desk.may_give(&key()));
        for wrong in [
            Key {
                from: "user_9c".into(),
                to: "user_2a".into(),
                ..key()
            },
            Key {
                to: "user_x".into(),
                ..key()
            },
            Key {
                to: "user_2a".into(),
                ..key()
            },
            Key { gen: 2, ..key() },
            Key {
                bytes: "short".into(),
                ..key()
            },
        ] {
            assert!(!desk.may_give(&wrong), "{wrong:?}");
        }
        let mut desk = on(now);
        desk.offline();
        assert!(
            !desk.may_give(&key()),
            "the relay may have changed the call"
        );
        let mut desk = on(now);
        desk.told(told("changing"), now);
        assert!(!desk.may_give(&Key { gen: 4, ..key() }));
    }

    #[test]
    fn a_new_connection_counts_as_hearing_the_relay_only_once_it_says_what_the_call_is() {
        let t = Instant::now();
        let s = |n| t + std::time::Duration::from_secs(n);
        let ms = |d: &Desk, n| d.seen(None, s(n)).heard_ms;
        let mut desk = Desk::default();
        desk.heard(t);
        assert_eq!(ms(&desk, 1), None);
        let mut desk = on(t);
        desk.heard(s(4));
        assert_eq!(ms(&desk, 5), Some(1000));
        desk.offline();
        // A new connection's hello, and frames kept from before.
        desk.heard(s(9));
        assert_eq!(ms(&desk, 10), Some(6000));
        assert!(desk.seen(None, s(10)).news.is_some());
        desk.told(told("off"), s(11));
        assert_eq!(ms(&desk, 11), Some(0));
    }

    #[test]
    fn a_frame_this_version_cant_read_leaves_no_call_to_go_by() {
        let mut desk = on(Instant::now());
        desk.take(key());
        assert!(desk.on());
        let mut later = fixtures()["on"].clone();
        later["v"] = 2.into();
        desk.told(read_news(&later.to_string()), Instant::now());
        assert!(desk.seen(None, Instant::now()) == Seen::default());
        assert!(!desk.on());
    }

    #[test]
    fn no_key_or_pass_shows_when_one_is_printed() {
        let pass: Pass = serde_json::from_value(fixtures()["pass"].clone()).unwrap();
        let KeyFrom::Relay { bytes } = &pass.key else {
            panic!("the fixture's pass has a key")
        };
        let shown = format!(
            "{pass:?} {:?} {:?} {:?}",
            Answer::Pass(pass.clone()),
            key(),
            Sealed::CallKey(key())
        );
        for secret in [bytes, &pass.pass, &key().bytes] {
            assert!(!shown.contains(secret.as_str()), "{shown}");
        }
        assert!(shown.contains("user_9c"), "{shown}");
    }

    #[test]
    fn an_answer_is_a_whole_pass_a_refusal_or_nothing_to_act_on() {
        let f = fixtures();
        let read = |v: &Value| Answer::read(&v.to_string());
        assert!(matches!(read(&f["pass"]), Some(Answer::Pass(_))));
        assert_eq!(
            read(&serde_json::json!({"error": "changing", "retry_ms": 9})),
            Some(Answer::Refused(Refusal::Changing { retry_ms: 9 }))
        );
        let mut newer = f["pass"].clone();
        newer["v"] = 2.into();
        let mut short = f["pass"].clone();
        short["key"]["bytes"] = "short".into();
        for bad in [newer, short, serde_json::json!({"error": "unauthorized"})] {
            assert_eq!(read(&bad), None, "{bad}");
        }
    }
}
