//! Anonymous usage of the phone app: which parts get used and how often, so the team can see what
//! helps. It goes to yoke.is, which checks it against its own list (`src/app-events.js` in
//! yoke-is/yoke-website) and passes it to PostHog, so PostHog never sees the phone's address and no
//! key is in the app.
//!
//! Nothing here can carry text. An event is a variant of [`What`], which holds only counts, yes/no
//! answers and words from the enums below. The one id is random, made for this install.
//!
//! Counting needs a build with an address to send to, and the person's choice, or no choice yet and
//! the note saying what goes on screen since the app started. Turning it off deletes the id and all
//! that waits; the record of what was sent stays for the person to read.
//!
//! iOS stops the app's threads in the background, so nothing runs on a timer: what waits goes when
//! the app is opened, or sharing is turned on. `usage.json` holds the choice and what waits,
//! `usage-sent.jsonl` every batch that left. A backup carries both to another phone, so `usage.json`
//! names the phone it was written on by a mark in its Keychain, which stays behind: on any other
//! phone the id and the counts are dropped. The record comes along as it is, with the old id in it.

use crate::store::Secret;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

const FILE: &str = "usage.json";
const SENT: &str = "usage-sent.jsonl";
const TIMEOUT: Duration = Duration::from_secs(20);
/// What couldn't be sent is dropped after this many seconds.
const KEEP: i64 = 7 * 86_400;
/// yoke.is refuses a whole batch with an event dated further ahead than this.
const AHEAD: i64 = 86_400;
/// After yoke.is didn't take a batch, opening the app again tries no sooner than this.
const RETRY: i64 = 3600;
/// With no answer, nothing is sent until the note was in sight for this many seconds in all.
const READING: u32 = 600;
/// yoke.is takes at most 300 events and 64 KiB at once, and at most 100,000 of one count.
const BATCH: usize = 200;
const MOST: u32 = 100_000;
/// Kept in place of the phone's mark: sharing was turned off here, and `usage.json` couldn't say so.
const OFF: &[u8] = b"off";
/// How many lines of the record the page is given, the newest.
const SHOWN: usize = 200;

/// Where usage goes, compiled into the builds that share it: never a debug one.
pub fn events_url() -> Option<&'static str> {
    option_env!("YOKE_IOS_EVENTS_URL")
        .map(str::trim)
        .filter(|u| !cfg!(debug_assertions) && u.starts_with("https://"))
}

/// What is counted. A new word goes on yoke.is's list first, or yoke.is refuses the whole batch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Projects,
    Waiting,
    Settings,
    /// The Mac's code was scanned and saved: not yet that the Mac was reached.
    Paired,
    Unpaired,
    SignedIn,
    SignedOut,
    /// The Mac said it took the phone's Stop.
    StopUsed,
    /// The Mac said it took a chat message.
    MessageSent,
    /// Push to Talk or Speak was pressed and the mic opened.
    VoiceUsed,
}

/// The features the page may name. The rest are counted where the core sees them succeed.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OnPage {
    Projects,
    Waiting,
    Settings,
    VoiceUsed,
}

impl From<OnPage> for Feature {
    fn from(f: OnPage) -> Self {
        match f {
            OnPage::Projects => Feature::Projects,
            OnPage::Waiting => Feature::Waiting,
            OnPage::Settings => Feature::Settings,
            OnPage::VoiceUsed => Feature::VoiceUsed,
        }
    }
}

/// Why an install that isn't new has a new id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Why {
    /// The phone had Yoke before Yoke counted anything.
    Updated,
    /// The id before was deleted: sharing was off for a while, or this phone was set up from
    /// another one's backup.
    Reset,
}

/// Everything that can be sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event")]
enum What {
    #[serde(rename = "app_installed")]
    Installed,
    #[serde(rename = "app_first_counted")]
    FirstCounted { why: Why },
    #[serde(rename = "app_launched")]
    Launched,
    /// Left out when the phone couldn't tell, as with its Keychain locked or Clerk out of reach.
    #[serde(rename = "app_day")]
    Day {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        paired: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        signed_in: Option<bool>,
    },
    #[serde(rename = "app_feature_used")]
    FeatureUsed { feature: Feature, count: u32 },
}

/// An event waiting to go.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Waiting {
    /// Finds it again once its batch was taken. It stays on the phone.
    uuid: String,
    /// Unix seconds, on the hour.
    at: i64,
    version: String,
    /// It left before and wasn't taken, so the record has it already.
    #[serde(default)]
    tried: bool,
    #[serde(flatten)]
    what: What,
}

/// A day the app was open.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Day {
    /// Yoke's version when it was last counted.
    version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    paired: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signed_in: Option<bool>,
    #[serde(default)]
    features: BTreeMap<Feature, u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Saved {
    /// What the person chose; none until they do.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    choice: Option<bool>,
    /// Yoke was new on this phone when it first wrote this file.
    #[serde(default)]
    fresh: bool,
    /// An id was deleted here before.
    #[serde(default)]
    reset: bool,
    /// The Keychain mark of the phone this was written on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    phone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    /// Counts by the phone's own day (`YYYY-MM-DD`), sent once the day is over.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    days: BTreeMap<String, Day>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    waiting: Vec<Waiting>,
    /// How many seconds the note was in sight, over every run on this phone.
    #[serde(default)]
    note_seconds: u32,
    /// The rest is true of this run only. The note was on screen.
    #[serde(skip)]
    noted: bool,
    #[serde(skip)]
    launched: bool,
    /// `phone` was found to be this one.
    #[serde(skip)]
    here: bool,
    /// "Off" holds for this run but isn't in the file yet.
    #[serde(skip)]
    unsaved: bool,
    /// The Keychain was asked whether it keeps an "off" the file couldn't.
    #[serde(skip)]
    recalled: bool,
    /// When yoke.is last didn't take a batch.
    #[serde(skip)]
    failed_at: Option<i64>,
}

impl Saved {
    /// What this version can read of a kept file. An event or a feature another version knew is
    /// dropped by itself, so it never costs the person their choice.
    fn read(file: &Value) -> Saved {
        fn part<T: serde::de::DeserializeOwned>(v: &Value) -> Option<T> {
            T::deserialize(v).ok()
        }
        let id = |v: &Value| part(v).filter(|id: &String| is_id(id));
        let day = |v: &Value| Day {
            version: part(&v["version"]).unwrap_or_default(),
            paired: part(&v["paired"]),
            signed_in: part(&v["signed_in"]),
            features: (v["features"].as_object().into_iter().flatten())
                .filter_map(|(f, n)| Some((part(&json!(f))?, part(n)?)))
                .collect(),
        };
        Saved {
            choice: match (file.is_object(), &file["choice"]) {
                (true, Value::Null) => None,
                // One that can't be read counts as off: never on against what was chosen.
                (_, choice) => Some(choice.as_bool().unwrap_or(false)),
            },
            fresh: file["fresh"] == true,
            reset: file["reset"] == true,
            phone: id(&file["phone"]),
            id: id(&file["id"]),
            days: (file["days"].as_object().into_iter().flatten())
                .map(|(d, v)| (d.clone(), day(v)))
                .filter(|(_, d)| is_version(&d.version))
                .collect(),
            waiting: (file["waiting"].as_array().into_iter().flatten())
                .filter_map(part)
                .filter(|w: &Waiting| is_id(&w.uuid) && is_version(&w.version))
                .collect(),
            note_seconds: part(&file["note_seconds"]).unwrap_or_default(),
            ..Saved::default()
        }
    }

    /// Nothing that was counted, no id, and a note nobody has read yet.
    fn forget(&mut self) {
        if self.id.take().is_some() {
            self.reset = true;
        }
        self.days.clear();
        self.waiting.clear();
        self.note_seconds = 0;
    }

    fn add(&mut self, at: i64, version: &str, what: What) {
        if let Some(uuid) = random_id() {
            self.waiting.push(Waiting {
                uuid,
                at: at - at.rem_euclid(3600),
                version: version.into(),
                tried: false,
                what,
            });
        }
    }

    /// Turn each day that is over into its events, dated noon so they say nothing of the hour, and
    /// drop what waited too long.
    fn roll(&mut self, now: &Now) {
        let today = self.days.split_off(&now.day);
        for (day, counted) in std::mem::replace(&mut self.days, today) {
            let Some(noon) = noon(&day) else { continue };
            let (paired, signed_in) = (counted.paired, counted.signed_in);
            self.add(noon, &counted.version, What::Day { paired, signed_in });
            for (feature, count) in counted.features {
                let count = count.clamp(1, MOST);
                self.add(noon, &counted.version, What::FeatureUsed { feature, count });
            }
        }
        self.waiting
            .retain(|w| (now.at - KEEP..=now.at + AHEAD).contains(&w.at));
    }
}

/// What Settings and the note draw from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct View {
    /// This build can share usage at all; without that there is no switch and no note.
    available: bool,
    on: bool,
    /// The person hasn't chosen yet, so the note shows.
    ask: bool,
    /// Something was sent, so there is a record to show.
    sent: bool,
    /// "Off" couldn't be saved yet.
    unsaved: bool,
}

/// The newest lines of the record, newest first; `more` when it has older ones.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Record {
    lines: Vec<String>,
    more: bool,
}

/// The time, as the caller has it, so tests can set both.
#[derive(Debug, Clone)]
pub struct Now {
    /// Unix seconds.
    at: i64,
    /// The phone's own day, `YYYY-MM-DD`.
    day: String,
}

impl Now {
    pub fn read() -> Now {
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        Now { at, day: today() }
    }
}

/// How a send ended.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Sent {
    Taken,
    /// yoke.is won't take this batch, now or later.
    Refused,
    /// It left the phone, or may have, and wasn't taken this time.
    Failed(String),
    /// Nothing left the phone.
    Unreachable,
}

pub struct Usage {
    dir: PathBuf,
    /// None in a build that never shares.
    url: Option<String>,
    version: String,
    os: u32,
    /// This phone's mark, random and never sent: a backup restored elsewhere comes without it.
    mark: Arc<dyn Secret>,
    saved: Mutex<Saved>,
    sending: AtomicBool,
}

impl Usage {
    /// For the app's data folder `dir`; `first`: this is the install's first launch. No folder, no
    /// counting.
    pub fn open(
        dir: Option<&Path>,
        first: bool,
        url: Option<&str>,
        version: &str,
        os: u32,
        mark: Arc<dyn Secret>,
    ) -> Usage {
        let url = url.filter(|_| dir.is_some() && is_version(version) && os > 0);
        let dir = dir.unwrap_or(Path::new("")).to_path_buf();
        let saved = match std::fs::read(dir.join(FILE)) {
            Ok(b) => Saved::read(&serde_json::from_slice(&b).unwrap_or_default()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if first {
                    // A deleted app leaves its Keychain behind: a new install asks anew.
                    let _ = mark.delete();
                }
                Saved {
                    fresh: first,
                    recalled: first,
                    ..Saved::default()
                }
            }
            // The choice can't be read, so it counts as off: never on against what was chosen.
            Err(_) => Saved {
                choice: Some(false),
                ..Saved::default()
            },
        };
        let usage = Usage {
            dir,
            url: url.map(String::from),
            version: version.into(),
            os,
            mark,
            saved: Mutex::new(saved),
            sending: AtomicBool::new(false),
        };
        // `fresh` is only known now, and the note may not be answered in this run.
        if usage.url.is_some() && !usage.dir.join(FILE).exists() {
            let _ = usage.keep(&usage.saved());
        }
        usage
    }

    fn saved(&self) -> MutexGuard<'_, Saved> {
        self.saved.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn keep(&self, s: &Saved) -> std::io::Result<()> {
        let new = self.dir.join("usage.json.new");
        std::fs::write(&new, serde_json::to_vec(s)?)?;
        std::fs::rename(new, self.dir.join(FILE))
    }

    fn on(&self, s: &Saved) -> bool {
        self.url.is_some() && s.choice.unwrap_or(s.noted)
    }

    /// The page asks for this at launch and each time the app comes back.
    pub fn view(&self) -> View {
        let mut s = self.saved();
        self.recall(&mut s);
        self.save_off(&mut s);
        let available = self.url.is_some();
        View {
            available,
            on: available && s.choice.unwrap_or(true),
            ask: available && s.choice.is_none(),
            sent: std::fs::metadata(self.dir.join(SENT)).is_ok_and(|m| m.len() > 0),
            unsaved: s.unsaved,
        }
    }

    /// Take up an "off" that only the Keychain could keep.
    fn recall(&self, s: &mut Saved) {
        if s.recalled || self.url.is_none() {
            return;
        }
        let Ok(mark) = self.mark.get() else { return };
        s.recalled = true;
        if mark.as_deref() == Some(OFF) {
            s.choice = Some(false);
            s.forget();
            s.unsaved = true;
        }
    }

    /// Try again to save an "off" that couldn't be. Once the file says it, the Keychain needn't,
    /// so it can't undo a later choice.
    fn save_off(&self, s: &mut Saved) {
        if s.unsaved && self.keep(s).is_ok() {
            s.unsaved = false;
            let _ = self.mark.delete();
        }
    }

    /// Whether anything may be counted, with the id and this launch in `s` if so. What another
    /// phone's backup brought is dropped first. A Keychain that can't be read or written can't say
    /// which phone this is, so nothing is counted until it can.
    fn ready(&self, s: &mut Saved, now: &Now) -> bool {
        self.recall(s);
        if !self.on(s) || !self.is_here(s) {
            return false;
        }
        if s.id.is_none() {
            let Some(id) = random_id() else { return false };
            s.id = Some(id);
            let first = match (std::mem::take(&mut s.fresh), s.reset) {
                (_, true) => What::FirstCounted { why: Why::Reset },
                (true, _) => What::Installed,
                _ => What::FirstCounted { why: Why::Updated },
            };
            s.add(now.at, &self.version, first);
        }
        if !std::mem::replace(&mut s.launched, true) {
            s.add(now.at, &self.version, What::Launched);
        }
        true
    }

    fn is_here(&self, s: &mut Saved) -> bool {
        if s.here {
            return true;
        }
        let Ok(mark) = self.mark.get() else {
            return false;
        };
        let mark = mark.and_then(|b| String::from_utf8(b).ok());
        if s.phone.is_none() || s.phone != mark {
            let Some(new) = random_id() else { return false };
            if self.mark.set(new.as_bytes()).is_err() {
                return false;
            }
            s.forget();
            s.phone = Some(new);
        }
        s.here = true;
        true
    }

    /// The note was in sight for `seconds` more. True once that is long enough to read it and the
    /// page can stop telling.
    pub fn noted(&self, seconds: u32, now: &Now) -> bool {
        let mut s = self.saved();
        s.noted = true;
        // First: it drops the time another phone's backup brought.
        let ready = self.ready(&mut s, now);
        s.note_seconds = s.note_seconds.saturating_add(seconds).min(READING);
        if ready {
            let _ = self.keep(&s);
        }
        ready && s.note_seconds >= READING
    }

    /// The person's choice. Off holds even when the file can't be written: the Keychain keeps it, or
    /// else it holds for this run and the next one asks again.
    pub fn set(&self, on: bool, now: &Now) -> Result<(), String> {
        if self.url.is_none() {
            return Err("This copy of Yoke doesn't share usage.".into());
        }
        let mut s = self.saved();
        let mut next = s.clone();
        next.choice = Some(on);
        // What the Keychain keeps is older than this.
        next.recalled = true;
        if on {
            next.failed_at = None;
            self.ready(&mut next, now);
        } else {
            next.forget();
        }
        let kept = self.keep(&next);
        if kept.is_ok() && !on && s.unsaved {
            let _ = self.mark.delete();
        }
        // An "on" that failed too leaves an earlier "off" still to be saved.
        if kept.is_ok() || !on {
            *s = next;
            s.unsaved = kept.is_err();
        }
        // The file still says what it did before, with the id and the counts.
        let mut remembered = false;
        if s.unsaved {
            s.here = false;
            remembered = self.mark.set(OFF).is_ok();
            if !remembered {
                // With no file the next run asks again, with the whole time to read ahead.
                let _ = std::fs::remove_file(self.dir.join(FILE));
            }
        }
        kept.map_err(|_| match (on, remembered) {
            (true, _) => "That couldn't be saved. Try again.".into(),
            (_, true) => {
                "Sharing is off, but what wasn't sent yet couldn't be deleted. Try again.".into()
            }
            _ => "Off until you close Yoke, but that couldn't be saved. Try again.".into(),
        })
    }

    /// The person did `feature`.
    pub fn count(&self, feature: Feature, now: &Now) {
        self.today(now, |day| {
            *day.features.entry(feature).or_default() += 1;
            match feature {
                Feature::Paired => day.paired = Some(true),
                Feature::Unpaired => day.paired = Some(false),
                Feature::SignedIn => day.signed_in = Some(true),
                Feature::SignedOut => day.signed_in = Some(false),
                _ => {}
            }
        });
    }

    /// The app was opened, or came back to the screen, on a phone set up like this; `None` where
    /// that can't be told, which leaves what an earlier look today found.
    pub fn opened(&self, paired: Option<bool>, signed_in: Option<bool>, now: &Now) {
        self.today(now, |day| {
            day.paired = paired.or(day.paired);
            day.signed_in = signed_in.or(day.signed_in);
        });
    }

    fn today(&self, now: &Now, change: impl FnOnce(&mut Day)) {
        let mut s = self.saved();
        self.save_off(&mut s);
        if !self.ready(&mut s, now) {
            return;
        }
        s.roll(now);
        let day = s.days.entry(now.day.clone()).or_default();
        day.version.clone_from(&self.version);
        change(day);
        let _ = self.keep(&s);
    }

    /// One batch, if there is anything to send and it may go. `send` gets the whole request body.
    fn send_once(&self, now: &Now, send: &dyn Fn(&Value) -> Sent) -> Option<Sent> {
        let (id, version, batch) = {
            let mut s = self.saved();
            let waits = (s.failed_at).is_some_and(|at| (at..at + RETRY).contains(&now.at));
            // `ready` first: it drops the time another phone's backup brought.
            if waits || !self.ready(&mut s, now) {
                return None;
            }
            if s.choice.is_none() && s.note_seconds < READING {
                return None;
            }
            s.roll(now);
            let _ = self.keep(&s);
            // A batch names one version, so what an older one counted goes by itself.
            let version = s.waiting.first()?.version.clone();
            let batch: Vec<Waiting> = (s.waiting.iter())
                .filter(|w| w.version == version)
                .take(BATCH)
                .cloned()
                .collect();
            (s.id.clone()?, version, batch)
        };
        let body = |events: &mut dyn Iterator<Item = &Waiting>| {
            json!({
                "v": 1,
                "source": "ios",
                "id": id,
                "app": version,
                "os": self.os.to_string(),
                "chip": if cfg!(target_arch = "aarch64") { "arm64" } else { "x86_64" },
                "events": events.map(event).collect::<Vec<_>>(),
            })
        };
        // Written before it goes, so nothing leaves that the person couldn't read afterwards, even
        // if iOS ends the app on the way. What an earlier try recorded is only counted here.
        let new = body(&mut batch.iter().filter(|w| !w.tried));
        let again = batch.iter().filter(|w| w.tried).count();
        let (mut record, before) = self.record(now, &new, again).ok()?;
        // Turn off may have come while that was written.
        if self.saved().id.as_ref() != Some(&id) {
            let _ = record.set_len(before);
            return None;
        }
        let result = send(&body(&mut batch.iter()));
        if result == Sent::Unreachable {
            let _ = record.set_len(before);
            return Some(result);
        }
        let taken = json!({"at": utc(now.at), "taken": result == Sent::Taken});
        let _ = writeln!(record, "{taken}");
        let mut s = self.saved();
        let of_batch = |w: &Waiting| batch.iter().any(|b| b.uuid == w.uuid);
        if matches!(result, Sent::Failed(_)) {
            s.failed_at = Some(now.at);
            (s.waiting.iter_mut().filter(|w| of_batch(w))).for_each(|w| w.tried = true);
        } else {
            s.waiting.retain(|w| !of_batch(w));
        }
        let _ = self.keep(&s);
        Some(result)
    }

    /// The record with `batch` added on disk, and how long it was before. `again`: how many events
    /// it already has went along. How the send ended is a line of its own after it.
    fn record(
        &self,
        now: &Now,
        batch: &Value,
        again: usize,
    ) -> std::io::Result<(std::fs::File, u64)> {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join(SENT))?;
        let before = file.metadata()?.len();
        let mut line = json!({"at": utc(now.at), "batch": batch});
        if again > 0 {
            line["sent_again"] = json!(again);
        }
        if let Err(e) = writeln!(file, "{line}").and_then(|()| file.sync_data()) {
            let _ = file.set_len(before);
            return Err(e);
        }
        Ok((file, before))
    }

    pub fn sent(&self) -> Result<Record, String> {
        let all = match std::fs::read_to_string(self.dir.join(SENT)) {
            Ok(all) => all,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(_) => return Err("Yoke couldn't read what was sent. Try again.".into()),
        };
        let mut lines = all.lines().rev().map(String::from);
        Ok(Record {
            lines: lines.by_ref().take(SHOWN).collect(),
            more: lines.next().is_some(),
        })
    }

    /// Sends what waits, off the calling thread and one sender at a time. Called when the app is
    /// opened or sharing is turned on: iOS runs nothing of it in the background.
    pub fn send(self: &Arc<Self>) {
        let Some(url) = self.url.clone() else { return };
        if self.sending.swap(true, SeqCst) {
            return;
        }
        let usage = Arc::clone(self);
        std::thread::spawn(move || {
            // What waited longer than one batch holds goes in the next ones, a few at a time.
            for _ in 0..5 {
                match usage.send_once(&Now::read(), &|body| post(&url, body)) {
                    Some(Sent::Taken) => {}
                    Some(Sent::Refused) => eprintln!("yoke: yoke.is refused a batch of usage"),
                    Some(Sent::Failed(why)) => {
                        eprintln!("yoke: anonymous usage wasn't sent: {why}");
                        break;
                    }
                    Some(Sent::Unreachable) | None => break,
                }
            }
            usage.sending.store(false, SeqCst);
        });
    }
}

/// One event as yoke.is gets it.
fn event(w: &Waiting) -> Value {
    let mut e = serde_json::to_value(&w.what).unwrap_or_default();
    e["at"] = json!(utc(w.at));
    e
}

fn post(url: &str, body: &Value) -> Sent {
    use ureq::ErrorKind::{ConnectionFailed, Dns};
    // An answer from anywhere but the address itself is no answer.
    let agent = ureq::AgentBuilder::new()
        .timeout(TIMEOUT)
        .redirects(0)
        .build();
    match agent
        .post(url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
    {
        Ok(r) if r.status() == 202 => Sent::Taken,
        Ok(r) => Sent::Failed(format!("yoke.is answered {}", r.status())),
        Err(ureq::Error::Status(400, _)) => Sent::Refused,
        Err(ureq::Error::Status(code, _)) => Sent::Failed(format!("yoke.is answered {code}")),
        Err(e) if matches!(e.kind(), Dns | ConnectionFailed) => Sent::Unreachable,
        Err(_) => Sent::Failed("no answer from yoke.is".into()),
    }
}

/// iOS's main version (`26` of `26.1`); 0 when it can't be told, and then nothing is counted.
pub fn os_version() -> u32 {
    #[cfg(any(target_os = "ios", target_os = "macos"))]
    {
        let v = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
        u32::try_from(v.majorVersion).unwrap_or(0)
    }
    #[cfg(not(any(target_os = "ios", target_os = "macos")))]
    0
}

/// `X.Y.Z`, as yoke.is takes it.
fn is_version(s: &str) -> bool {
    s.split('.').count() == 3
        && s.split('.')
            .all(|n| (1..=4).contains(&n.len()) && n.bytes().all(|b| b.is_ascii_digit()))
}

/// A random version 4 UUID; none when the system has no randomness to give.
fn random_id() -> Option<String> {
    let mut b = [0u8; 16];
    getrandom::getrandom(&mut b).ok()?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

/// Shaped as `random_id` makes them, so a changed file can't put words in an id's place.
fn is_id(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            14 => b == b'4',
            19 => matches!(b, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(b, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// The phone's local day now, `YYYY-MM-DD`.
fn today() -> String {
    // SAFETY: localtime_r and strftime fill buffers this function owns, of the sizes given.
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        let mut buf = [0u8; 16];
        let n = libc::strftime(
            buf.as_mut_ptr().cast(),
            buf.len(),
            c"%Y-%m-%d".as_ptr(),
            &tm,
        );
        String::from_utf8_lossy(&buf[..n]).into_owned()
    }
}

/// Noon UTC of `day` (`YYYY-MM-DD`), Unix seconds.
fn noon(day: &str) -> Option<i64> {
    let mut parts = day.split('-').map(str::parse::<i64>);
    let (y, m, d) = (
        parts.next()?.ok()?,
        parts.next()?.ok()?,
        parts.next()?.ok()?,
    );
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    // Days since 1970-01-01, counting years from March so a leap day comes last.
    let y = if m <= 2 { y - 1 } else { y };
    let of_year = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let days =
        y * 365 + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + of_year - 719_468;
    Some(days * 86_400 + 43_200)
}

/// `YYYY-MM-DDTHH:MM:SSZ` of Unix seconds.
fn utc(at: i64) -> String {
    // SAFETY: gmtime_r and strftime fill buffers this function owns, of the sizes given.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        libc::gmtime_r(&at, &mut tm);
        let mut buf = [0u8; 32];
        let n = libc::strftime(
            buf.as_mut_ptr().cast(),
            buf.len(),
            c"%Y-%m-%dT%H:%M:%SZ".as_ptr(),
            &tm,
        );
        String::from_utf8_lossy(&buf[..n]).into_owned()
    }
}

#[cfg(test)]
pub mod tests;
