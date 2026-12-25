//! Anonymous usage: which features get used and how often, sent to Yoke's PostHog project so the
//! team can see what helps.
//!
//! Nothing here can carry text. An event is a variant of [`What`], and each variant holds only
//! numbers, yes/no answers and words from the enums below, so no name, message, path or id of a
//! person's or a project's can get in. The one id is random, made for this install, and tied to
//! nothing else.
//!
//! Counting needs all of these: a build with a PostHog project key (a fork has none), the
//! installed app's own data folder (never a dev build or a copy with its own `YOKE_DATA_DIR`),
//! the person's choice, or [`ON_BY_DEFAULT`] once the note saying what goes was on screen, and
//! everything not stopped. Turning it off deletes the id from `usage.json` and all that waits there;
//! the record of what was sent stays, with the id it was sent under, for the person to read.
//!
//! `usage.json` holds the choice and what waits; `usage-sent.jsonl` every event that left, as sent.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use crate::store::{read_json, write_json};

/// Whether usage is shared before the person has chosen. Whatever this is, the note asks them
/// once, and nothing is counted until it was on screen.
pub const ON_BY_DEFAULT: bool = false;

pub const FILE: &str = "usage.json";
pub const SENT: &str = "usage-sent.jsonl";
const ENDPOINT: &str = "https://us.i.posthog.com/batch/";
const TIMEOUT: Duration = Duration::from_secs(20);
/// The first send waits this long after launch, then one goes about every hour.
const FIRST_WAIT: u64 = 5 * 60;
const EVERY: u64 = 60 * 60;
/// With no choice made, nothing leaves until the note has been up this long, so there is time to
/// turn it off first.
const READING_TIME: i64 = 10 * 60;
/// What couldn't be sent is dropped after this many seconds.
const KEEP: i64 = 7 * 86_400;

/// PostHog's project key: public by design (it only adds events), compiled into release builds.
/// Anything that isn't one, such as a personal key set by mistake, counts as none.
pub fn key() -> Option<&'static str> {
    project_key(option_env!("YOKE_POSTHOG_KEY"))
}

fn project_key(key: Option<&str>) -> Option<&str> {
    key.map(str::trim)
        .filter(|k| k.starts_with("phc_") && k.bytes().all(|b| b.is_ascii_graphic()))
}

/// What a person can do in Yoke that is counted. The window names one; nothing else is accepted.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Feature {
    Chat,
    Board,
    Library,
    Memory,
    Deploy,
    Shipped,
    Inbox,
    People,
    Settings,
    MessageSent,
    DirectMessageSent,
    VoiceUsed,
    SketchAttached,
    ScreenshotTaken,
    ShortRecorded,
    ProjectAdded,
    AgentAdded,
    AgentRetired,
    AutonomyChanged,
    JobChanged,
    TaskChanged,
    LibraryItemAdded,
    MemorySaved,
    ProjectShared,
    PersonInvited,
    ItemLinkMade,
    PreviewDeployed,
    StopUsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    Claude,
    Codex,
    Gemini,
    Antigravity,
    Grok,
}

/// A count as it is sent: a range, so a number can't single anyone out.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Range {
    #[default]
    #[serde(rename = "0")]
    None,
    #[serde(rename = "1")]
    One,
    #[serde(rename = "2-5")]
    Few,
    #[serde(rename = "6-20")]
    Many,
    #[serde(rename = "21+")]
    Lots,
}

impl From<usize> for Range {
    fn from(n: usize) -> Self {
        match n {
            0 => Range::None,
            1 => Range::One,
            2..=5 => Range::Few,
            6..=20 => Range::Many,
            _ => Range::Lots,
        }
    }
}

/// How this Mac is set up, on a day Yoke was used.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Setup {
    pub projects: Range,
    pub agents: Range,
    pub people: Range,
    pub agent_kinds: Vec<AgentKind>,
    pub signed_in: bool,
    pub ai_on: bool,
}

/// `X.Y.Z`, so a version read back from a file can't be anything else.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Version(u32, u32, u32);

impl TryFrom<String> for Version {
    type Error = String;
    fn try_from(s: String) -> Result<Self, String> {
        let mut parts = s.split('.').map(str::parse::<u32>);
        match (parts.next(), parts.next(), parts.next(), parts.next()) {
            (Some(Ok(a)), Some(Ok(b)), Some(Ok(c)), None) => Ok(Version(a, b, c)),
            _ => Err("not a version".into()),
        }
    }
}

impl From<Version> for String {
    fn from(v: Version) -> String {
        format!("{}.{}.{}", v.0, v.1, v.2)
    }
}

/// Everything that can be sent. A new kind of event is a new variant here, and a new row in the
/// list on the privacy page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event")]
pub enum What {
    #[serde(rename = "mac_installed")]
    Installed,
    #[serde(rename = "mac_first_counted")]
    FirstCounted,
    #[serde(rename = "mac_launched")]
    Launched,
    #[serde(rename = "mac_updated")]
    Updated { from: Version },
    #[serde(rename = "mac_day")]
    Day {
        #[serde(flatten)]
        setup: Setup,
    },
    #[serde(rename = "mac_feature_used")]
    FeatureUsed { feature: Feature, times: u32 },
}

/// An event waiting to go.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Waiting {
    /// A random id of its own, so a batch sent twice can be told from two.
    uuid: String,
    /// Unix seconds.
    at: i64,
    version: Version,
    #[serde(flatten)]
    what: What,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Day {
    /// None until the window has loaded what it lists, and then nothing is said of the setup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    setup: Option<Setup>,
    #[serde(default)]
    features: BTreeMap<Feature, u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Saved {
    /// What the person chose; none until they do.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    choice: Option<bool>,
    /// When the note was first on screen, Unix seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    noted_at: Option<i64>,
    /// This Mac had no Yoke data before the version that first wrote this file.
    #[serde(default)]
    fresh: bool,
    /// The version that last ran, to tell an update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<Version>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    /// Counts by the Mac's own day (`YYYY-MM-DD`), sent once the day is over.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    days: BTreeMap<String, Day>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    waiting: Vec<Waiting>,
}

impl Saved {
    /// What this version can read of a kept file. An event or a feature another version knew is
    /// dropped by itself, so it never costs the person their choice.
    fn read(file: &Value) -> Saved {
        fn part<T: serde::de::DeserializeOwned>(v: &Value) -> Option<T> {
            T::deserialize(v).ok()
        }
        let day = |v: &Value| Day {
            setup: part(&v["setup"]),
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
            noted_at: part(&file["noted_at"]),
            fresh: file["fresh"] == true,
            version: part(&file["version"]),
            id: part(&file["id"]).filter(|id: &String| is_id(id)),
            days: (file["days"].as_object().into_iter().flatten())
                .map(|(d, v)| (d.clone(), day(v)))
                .collect(),
            waiting: (file["waiting"].as_array().into_iter().flatten())
                .filter_map(part)
                .filter(|w: &Waiting| is_id(&w.uuid))
                .collect(),
        }
    }

    /// Nothing that was counted, and no id.
    fn forget(&mut self) {
        self.id = None;
        self.fresh = false;
        self.days.clear();
        self.waiting.clear();
    }
}

/// What Settings and the note draw from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct View {
    /// This build can share usage at all; without that there is no switch and no note.
    pub available: bool,
    pub on: bool,
    /// The person hasn't chosen yet, so the note shows.
    pub ask: bool,
    /// Something has been sent, so there is a file to show.
    pub sent: bool,
}

/// The time, as the caller has it, so tests can set both.
#[derive(Debug, Clone)]
pub struct Now {
    /// Unix seconds.
    pub at: i64,
    /// The Mac's own day, `YYYY-MM-DD`.
    pub day: String,
}

impl Now {
    pub fn read() -> Now {
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        Now {
            at,
            day: crate::request_cap::today(),
        }
    }
}

/// How a send ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sent {
    Taken,
    /// It left this Mac, or may have, and wasn't taken.
    Refused(String),
    /// Nothing left this Mac.
    Unreachable,
}

pub struct Usage {
    dir: PathBuf,
    /// None in a build or a folder that never shares.
    key: Option<&'static str>,
    default_on: bool,
    version: Version,
    os: u32,
    saved: Mutex<Saved>,
    launched: AtomicBool,
}

impl Usage {
    /// For the data folder `dir`, before anything else writes there on a first launch.
    pub fn open(dir: &Path, home: &Path, version: &str) -> Usage {
        let key = key().filter(|_| dir == crate::store::installed_dir(home));
        Usage::with(dir, key, ON_BY_DEFAULT, version, os_version())
    }

    fn with(
        dir: &Path,
        key: Option<&'static str>,
        default_on: bool,
        version: &str,
        os: u32,
    ) -> Usage {
        let used_before = ["projects.json", "whats-new.json"]
            .iter()
            .any(|f| dir.join(f).exists());
        let saved = match read_json::<Value>(&dir.join(FILE)) {
            Ok(Some(v)) => Saved::read(&v),
            Ok(None) => Saved {
                fresh: !used_before,
                ..Saved::default()
            },
            // The choice can't be read, so it counts as off: never on against what was chosen.
            Err(_) => Saved {
                choice: Some(false),
                ..Saved::default()
            },
        };
        Usage {
            dir: dir.to_path_buf(),
            key,
            default_on,
            version: version.to_string().try_into().unwrap_or(Version(0, 0, 0)),
            os,
            saved: Mutex::new(saved),
            launched: AtomicBool::new(false),
        }
    }

    fn saved(&self) -> MutexGuard<'_, Saved> {
        self.saved.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn on(&self, s: &Saved) -> bool {
        self.key.is_some() && s.choice.unwrap_or(self.default_on && s.noted_at.is_some())
    }

    fn keep(&self, s: &Saved) -> std::io::Result<()> {
        write_json(&self.dir.join(FILE), s)
    }

    pub fn view(&self) -> View {
        let s = self.saved();
        View {
            available: self.key.is_some(),
            on: self.key.is_some() && s.choice.unwrap_or(self.default_on),
            ask: self.key.is_some() && s.choice.is_none(),
            sent: std::fs::metadata(self.dir.join(SENT)).is_ok_and(|m| m.len() > 0),
        }
    }

    /// Yoke started. Which version runs is kept on this Mac either way, so an update can be told
    /// from a launch; events are made only while sharing is on.
    pub fn launch(&self, now: &Now, stopped: bool) {
        if self.key.is_none() {
            return;
        }
        let mut s = self.saved();
        let before = s.version.replace(self.version.clone());
        if self.on(&s) && !stopped {
            if let Some(from) = before.filter(|v| *v != self.version && s.id.is_some()) {
                self.add(&mut s, now.at, What::Updated { from });
            }
            self.begin(&mut s, now);
        }
        let _ = self.keep(&s);
    }

    /// Sharing is on: make this install's id if it has none, and count this launch once.
    fn begin(&self, s: &mut Saved, now: &Now) {
        if s.id.is_none() {
            let Some(id) = random_id() else { return };
            s.id = Some(id);
            let first = if std::mem::take(&mut s.fresh) {
                What::Installed
            } else {
                What::FirstCounted
            };
            self.add(s, now.at, first);
        }
        if !self.launched.swap(true, SeqCst) {
            self.add(s, now.at, What::Launched);
        }
    }

    fn add(&self, s: &mut Saved, at: i64, what: What) {
        if let Some(uuid) = random_id() {
            s.waiting.push(Waiting {
                uuid,
                at,
                version: self.version.clone(),
                what,
            });
        }
    }

    /// The note is on screen.
    pub fn noted(&self, now: &Now, stopped: bool) -> Result<(), String> {
        let mut s = self.saved();
        if self.key.is_none() || s.noted_at.is_some() {
            return Ok(());
        }
        let mut next = s.clone();
        next.noted_at = Some(now.at);
        let launched = self.launched.load(SeqCst);
        if self.on(&next) && !stopped {
            self.begin(&mut next, now);
        }
        if self.keep(&next).is_err() {
            self.launched.store(launched, SeqCst);
            return Err(UNSAVED.into());
        }
        *s = next;
        Ok(())
    }

    /// The person's choice. Off holds for this run even when it can't be saved.
    pub fn set(&self, on: bool, now: &Now, stopped: bool) -> Result<bool, String> {
        if self.key.is_none() {
            return Err("This copy of Yoke doesn't share usage.".into());
        }
        let mut s = self.saved();
        let mut next = s.clone();
        next.choice = Some(on);
        next.noted_at = next.noted_at.or(Some(now.at));
        let launched = self.launched.load(SeqCst);
        if !on {
            next.forget();
        } else if !stopped {
            self.begin(&mut next, now);
        }
        let kept = self.keep(&next);
        if kept.is_ok() || !on {
            *s = next;
        } else {
            self.launched.store(launched, SeqCst);
        }
        kept.map(|()| on).map_err(|_| {
            if on {
                UNSAVED.into()
            } else {
                "Off until you quit Yoke, but that couldn't be saved. Try again.".into()
            }
        })
    }

    /// The person used `feature`.
    pub fn count(&self, feature: Feature, now: &Now, stopped: bool) {
        self.today(now, stopped, |day| {
            *day.features.entry(feature).or_default() += 1;
        });
    }

    /// Yoke's window is being used, on a Mac set up like this.
    pub fn used(&self, setup: Setup, now: &Now, stopped: bool) {
        self.today(now, stopped, |day| day.setup = Some(setup));
    }

    fn today(&self, now: &Now, stopped: bool, change: impl FnOnce(&mut Day)) {
        let mut s = self.saved();
        if stopped || !self.on(&s) {
            return;
        }
        self.begin(&mut s, now);
        self.roll(&mut s, now);
        change(s.days.entry(now.day.clone()).or_default());
        let _ = self.keep(&s);
    }

    /// Turn each day that is over into its events, dated noon so they say nothing of the hour,
    /// and drop what waited too long.
    fn roll(&self, s: &mut Saved, now: &Now) {
        let over: Vec<String> = (s.days.keys().filter(|d| **d < now.day).cloned()).collect();
        for day in over {
            let Some(counted) = s.days.remove(&day) else {
                continue;
            };
            let Some(noon) = noon(&day) else { continue };
            if let Some(setup) = counted.setup {
                self.add(s, noon, What::Day { setup });
            }
            for (feature, times) in counted.features {
                self.add(s, noon, What::FeatureUsed { feature, times });
            }
        }
        s.waiting.retain(|w| now.at - w.at <= KEEP);
    }

    /// One send, if there is anything to send and it may go. `send` gets the whole request body.
    pub fn send_once(
        &self,
        now: &Now,
        stopped: &dyn Fn() -> bool,
        send: &dyn Fn(&Value) -> Sent,
    ) -> Option<Sent> {
        let (key, batch, body) = {
            let mut s = self.saved();
            if stopped() || !self.on(&s) {
                return None;
            }
            if s.choice.is_none() && s.noted_at.is_none_or(|t| now.at - t < READING_TIME) {
                return None;
            }
            self.roll(&mut s, now);
            let _ = self.keep(&s);
            let key = self.key?;
            let id = s.id.clone()?;
            if s.waiting.is_empty() {
                return None;
            }
            let events: Vec<Value> = s.waiting.iter().map(|w| self.event(&id, w)).collect();
            let sent: Vec<String> = s.waiting.iter().map(|w| w.uuid.clone()).collect();
            (key, sent, json!({ "batch": events }))
        };
        // Written before it goes, so nothing leaves that the person couldn't read afterwards, even
        // if Yoke quits on the way.
        let Ok((mut record, before)) = self.record(now, &body["batch"]) else {
            return None;
        };
        let mut request = body.clone();
        request["api_key"] = json!(key);
        let result = send(&request);
        if result == Sent::Unreachable {
            let _ = record.set_len(before);
        } else {
            let taken = json!({"at": utc(now.at), "taken": result == Sent::Taken});
            let _ = writeln!(record, "{taken}");
        }
        if result == Sent::Taken {
            let mut s = self.saved();
            s.waiting.retain(|w| !batch.contains(&w.uuid));
            let _ = self.keep(&s);
        }
        Some(result)
    }

    /// One event as PostHog gets it. No profile is made for the id, and no place is looked up
    /// from the address it came from.
    fn event(&self, id: &str, w: &Waiting) -> Value {
        let mut properties = serde_json::to_value(&w.what).unwrap_or_default();
        let name = properties["event"].take();
        if let Some(p) = properties.as_object_mut() {
            p.remove("event");
            p.insert("yoke_version".into(), json!(w.version));
            p.insert("macos".into(), json!(self.os));
            p.insert("chip".into(), json!(chip()));
            p.insert("$process_person_profile".into(), json!(false));
            p.insert("$geoip_disable".into(), json!(true));
        }
        json!({
            "event": name,
            "distinct_id": id,
            "uuid": w.uuid,
            "timestamp": utc(w.at),
            "properties": properties,
        })
    }

    /// The record with `events` added on disk, and how long it was before. How the send ended is a
    /// line of its own after it.
    fn record(&self, now: &Now, events: &Value) -> std::io::Result<(std::fs::File, u64)> {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join(SENT))?;
        let before = file.metadata()?.len();
        let line = json!({"at": utc(now.at), "events": events});
        if let Err(e) = writeln!(file, "{line}").and_then(|()| file.sync_data()) {
            let _ = file.set_len(before);
            return Err(e);
        }
        Ok((file, before))
    }

    pub fn sent_file(&self) -> PathBuf {
        self.dir.join(SENT)
    }
}

const UNSAVED: &str = "That couldn't be saved. Try again.";

fn chip() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "apple"
    } else {
        "intel"
    }
}

/// macOS's main version (`26` of `26.1`); 0 when it can't be read.
fn os_version() -> u32 {
    main_version(&crate::report::os_line())
}

fn main_version(line: &str) -> u32 {
    line.split(|c: char| !c.is_ascii_digit())
        .find(|n| !n.is_empty())
        .and_then(|n| n.parse().ok())
        .unwrap_or(0)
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
            _ => b.is_ascii_hexdigit(),
        })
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

fn utc(at: i64) -> String {
    crate::project_tasks::utc(u64::try_from(at).unwrap_or(0) * 1000)
}

fn post(body: &Value) -> Sent {
    post_to(ENDPOINT, body)
}

fn post_to(url: &str, body: &Value) -> Sent {
    use ureq::ErrorKind::{ConnectionFailed, Dns};
    let agent = ureq::AgentBuilder::new().timeout(TIMEOUT).build();
    match agent
        .post(url)
        .set("Content-Type", "application/json")
        .send_string(&body.to_string())
    {
        Ok(_) => Sent::Taken,
        Err(ureq::Error::Status(code, _)) => Sent::Refused(format!("PostHog answered {code}")),
        Err(e) if matches!(e.kind(), Dns | ConnectionFailed) => Sent::Unreachable,
        Err(_) => Sent::Refused("no answer from PostHog".into()),
    }
}

/// Count this launch, then send about every hour for as long as Yoke runs. Each send checks
/// everything itself, and nothing goes while everything is stopped.
pub fn start(usage: std::sync::Arc<Usage>, stop: std::sync::Arc<crate::stop::Stop>) {
    if usage.key.is_none() {
        return;
    }
    usage.launch(&Now::read(), stop.is_stopped());
    crate::stop::spawn("usage", move || {
        let mut wait = FIRST_WAIT;
        loop {
            for _ in 0..wait {
                std::thread::sleep(Duration::from_secs(1));
            }
            wait = EVERY;
            let sent = usage.send_once(&Now::read(), &|| stop.is_stopped(), &post);
            if let Some(Sent::Refused(why)) = sent {
                crate::applog::write(&format!("Anonymous usage wasn't sent: {why}"));
            }
        }
    });
}

#[cfg(test)]
mod tests;
