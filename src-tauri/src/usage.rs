//! Anonymous usage: which features get used and how often, so the team can see what helps. It goes
//! to yoke.is, which checks it against its own list (`src/app-events.js` in yoke-is/yoke-website)
//! and passes it to PostHog, so PostHog never sees this Mac's address and no key is in the app.
//!
//! Nothing here can carry text. An event is a variant of [`What`], and each variant holds only
//! numbers, yes/no answers and words from the enums below, so no name, message, path or id of a
//! person's or a project's can get in. The one id is random, made for this install, and tied to
//! nothing else.
//!
//! Counting needs all of these: a build with an address to send to (a fork has none), the
//! installed app's own data folder (never a dev build or a copy with its own `YOKE_DATA_DIR`),
//! the person's choice, or [`ON_BY_DEFAULT`] once the note saying what goes was on screen since
//! Yoke started, and everything not stopped. Turning it off deletes the id from `usage.json` and
//! all that waits there; the record of what was sent stays, with the id it was sent under, for the
//! person to read.
//!
//! `usage.json` holds the choice and what waits; `usage-sent.jsonl` every event that left.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use crate::store::{read_json, write_json};

/// Whether usage is shared before the person has chosen. Whatever this is, the note asks them
/// once, and nothing is counted until it was on screen.
pub const ON_BY_DEFAULT: bool = true;

pub const FILE: &str = "usage.json";
pub const SENT: &str = "usage-sent.jsonl";
const TIMEOUT: Duration = Duration::from_secs(20);
/// The first send waits this long after launch, then one goes about every hour.
const FIRST_WAIT: u64 = 5 * 60;
const EVERY: u64 = 60 * 60;
/// With no choice made, nothing leaves until the note has been up this long, so there is time to
/// turn it off first. The window counts only the time it could be read; this counts all of it.
const READING_TIME: i64 = 10 * 60;
/// What couldn't be sent is dropped after this many seconds.
const KEEP: i64 = 7 * 86_400;
/// yoke.is refuses a whole batch with an event dated further ahead than this, as after the Mac's
/// clock was wrong.
const AHEAD: i64 = 86_400;
/// yoke.is takes at most 300 events and 64 KiB at once, and at most 100,000 of one count.
const BATCH: usize = 200;
const MOST: u32 = 100_000;

/// Where usage goes, compiled into release builds; none in any other.
pub fn events_url() -> Option<&'static str> {
    https(option_env!("YOKE_EVENTS_URL"))
}

fn https(url: Option<&str>) -> Option<&str> {
    url.map(str::trim)
        .filter(|u| u.len() > "https://".len() && u.starts_with("https://"))
}

/// What a person can do in Yoke that is counted. The window names one; nothing else is accepted.
/// `TaskChanged` is a task's title, who has it, its priority or who is Accountable, not a comment.
/// Each `Settings…` is a section of Settings the person picked there or followed a link to.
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
    TaskMoved,
    TaskChanged,
    LibraryItemAdded,
    MemorySaved,
    ProjectShared,
    PersonInvited,
    ItemLinkMade,
    PreviewDeployed,
    PageMadePublic,
    Search,
    InboxItemAnswered,
    StopUsed,
    SettingsAccounts,
    SettingsAccountsOnYourOtherMacs,
    SettingsAgents,
    SettingsAnonymousUsage,
    SettingsAppearance,
    SettingsAutomaticStaffing,
    SettingsAutonomy,
    SettingsBlogs,
    SettingsConcierge,
    SettingsCredits,
    SettingsDiskSpace,
    SettingsDragToCapture,
    SettingsGuidelines,
    SettingsHelp,
    SettingsIdleAgents,
    SettingsIntegrations,
    SettingsKeepImproving,
    SettingsKeyboardShortcuts,
    SettingsKnightwatchReviews,
    SettingsMacs,
    SettingsMemory,
    #[serde(rename = "settings_1password")]
    SettingsOnePassword,
    SettingsPlow,
    SettingsPreviewsFromRemovedProjects,
    SettingsPullRequests,
    SettingsPushToTalk,
    SettingsReadAloud,
    SettingsRiskLevels,
    SettingsSendingMessages,
    SettingsSharedProjects,
    SettingsShippedChart,
    SettingsStopEverything,
    SettingsTextReplacements,
    SettingsToolPathsOnThisMac,
    SettingsTryABot,
    SettingsUpdates,
    SettingsUsageLimits,
    SettingsWhatLeavesTheMac,
    SettingsYourPhone,
    SettingsYourVoice,
}

/// What went wrong, and nothing of how: the error's own words stay on the Mac.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Problem {
    UpdateFailed,
    SignInFailed,
    DeployFailed,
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
    pub ai: bool,
    /// Speak or Push to talk is on. None on a day an older version kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voice: Option<bool>,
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
            (Some(Ok(a)), Some(Ok(b)), Some(Ok(c)), None) if a.max(b).max(c) < 10_000 => {
                Ok(Version(a, b, c))
            }
            _ => Err("not a version".into()),
        }
    }
}

impl From<Version> for String {
    fn from(v: Version) -> String {
        format!("{}.{}.{}", v.0, v.1, v.2)
    }
}

/// Why a Mac that isn't a new install has a new id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    /// It had Yoke before Yoke counted anything.
    Updated,
    /// Sharing was turned off, which deleted the id, and on again.
    Reset,
}

/// Everything that can be sent. A new kind of event is a new variant here, and a new row in the
/// list on the privacy page; it, a new feature or a new value goes on yoke.is's list first, or
/// yoke.is refuses the whole batch it is in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "event")]
pub enum What {
    #[serde(rename = "app_installed")]
    Installed,
    #[serde(rename = "app_first_counted")]
    FirstCounted { why: Why },
    #[serde(rename = "app_launched")]
    Launched,
    #[serde(rename = "app_updated")]
    Updated { from: Version },
    #[serde(rename = "app_day")]
    Day {
        #[serde(flatten)]
        setup: Setup,
        /// In how many clock hours of the day Yoke was in front. None when an older version kept it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        hours: Option<u8>,
    },
    #[serde(rename = "app_problem")]
    Problem { kind: Problem },
    #[serde(rename = "app_feature_used")]
    FeatureUsed { feature: Feature, count: u32 },
}

/// An event waiting to go.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Waiting {
    /// A random id of its own, to find it again once its batch was taken. It stays on this Mac.
    uuid: String,
    /// Unix seconds, on the hour.
    at: i64,
    version: Version,
    /// It left before and wasn't taken, so the record has it already.
    #[serde(default)]
    tried: bool,
    #[serde(flatten)]
    what: What,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Day {
    /// Yoke's version when it was last counted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    version: Option<Version>,
    /// None until the window has loaded what it lists, and then nothing is said of the setup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    setup: Option<Setup>,
    /// The hours, 0 to 23 UTC, in which Yoke was in front. Only how many there are is sent.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    hours: BTreeSet<u8>,
    /// Each kind once, however often it happened that day.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    problems: BTreeSet<Problem>,
    #[serde(default)]
    features: BTreeMap<Feature, u32>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Saved {
    /// What the person chose; none until they do.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    choice: Option<bool>,
    /// When the note was on screen, Unix seconds. Never kept: without a saved choice Yoke shows it
    /// again after a restart, so an "off" that couldn't be saved never turns into sending.
    #[serde(skip)]
    noted_at: Option<i64>,
    /// The window says it was up long enough to read, with nothing over it.
    #[serde(skip)]
    readable: bool,
    /// This Mac had no Yoke data before the version that first wrote this file.
    #[serde(default)]
    fresh: bool,
    /// An id was deleted here before.
    #[serde(default)]
    reset: bool,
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
            version: part(&v["version"]),
            setup: part(&v["setup"]),
            hours: (v["hours"].as_array().into_iter().flatten())
                .filter_map(part)
                .filter(|h| *h < 24)
                .collect(),
            problems: (v["problems"].as_array().into_iter().flatten())
                .filter_map(part)
                .collect(),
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
            noted_at: None,
            readable: false,
            fresh: file["fresh"] == true,
            reset: file["reset"] == true,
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
        if self.id.take().is_some() {
            self.reset = true;
        }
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
    /// yoke.is won't take this batch, now or later.
    Refused,
    /// It left this Mac, or may have, and wasn't taken this time.
    Failed(String),
    /// Nothing left this Mac.
    Unreachable,
}

pub struct Usage {
    dir: PathBuf,
    /// None in a build or a folder that never shares.
    url: Option<&'static str>,
    default_on: bool,
    version: Version,
    os: u32,
    saved: Mutex<Saved>,
    launched: AtomicBool,
    /// "Off" holds for this run but may not be on disk yet. A save that works clears it, and so
    /// does emptying the file.
    unsaved: AtomicBool,
}

impl Usage {
    /// For the data folder `dir`, before anything else writes there on a first launch.
    pub fn open(dir: &Path, home: &Path, version: &str) -> Usage {
        Usage::open_to(dir, home, events_url(), version)
    }

    fn open_to(dir: &Path, home: &Path, url: Option<&'static str>, version: &str) -> Usage {
        let url = url.filter(|_| dir == crate::store::installed_dir(home));
        Usage::with(dir, url, ON_BY_DEFAULT, version, os_version())
    }

    fn with(
        dir: &Path,
        url: Option<&'static str>,
        default_on: bool,
        version: &str,
        os: u32,
    ) -> Usage {
        let used_before = ["projects.json", "whats-new.json"]
            .iter()
            .any(|f| dir.join(f).exists());
        let file = read_json::<Value>(&dir.join(FILE));
        // A file that can't be opened may say on. One that isn't JSON reads as off next time too.
        let unsaved = (file.as_ref()).is_err_and(|e| e.kind() != std::io::ErrorKind::InvalidData);
        let saved = match file {
            Ok(Some(v)) => Saved::read(&v),
            Ok(None) => Saved {
                fresh: !used_before,
                ..Saved::default()
            },
            // The choice can't be read, so it counts as off: never on against what was chosen.
            Err(_) => Saved {
                choice: Some(false),
                reset: true,
                ..Saved::default()
            },
        };
        Usage {
            dir: dir.to_path_buf(),
            url,
            default_on,
            version: version.to_string().try_into().unwrap_or(Version(0, 0, 0)),
            os,
            saved: Mutex::new(saved),
            launched: AtomicBool::new(false),
            unsaved: AtomicBool::new(unsaved),
        }
    }

    fn saved(&self) -> MutexGuard<'_, Saved> {
        self.saved.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn on(&self, s: &Saved) -> bool {
        self.url.is_some() && s.choice.unwrap_or(self.default_on && s.noted_at.is_some())
    }

    fn keep(&self, s: &Saved) -> std::io::Result<()> {
        write_json(&self.dir.join(FILE), s)?;
        self.unsaved.store(false, SeqCst);
        Ok(())
    }

    /// Off without a new file, for when one can't be made: an empty file reads as off.
    fn empty(&self) -> std::io::Result<()> {
        (std::fs::OpenOptions::new().write(true).truncate(true))
            .open(self.dir.join(FILE))?
            .sync_all()
    }

    pub fn view(&self) -> View {
        let s = self.saved();
        View {
            available: self.url.is_some(),
            on: self.url.is_some() && s.choice.unwrap_or(self.default_on),
            ask: self.url.is_some() && s.choice.is_none(),
            sent: std::fs::metadata(self.dir.join(SENT)).is_ok_and(|m| m.len() > 0),
        }
    }

    /// Yoke started. Which version runs is kept on this Mac either way, so an update can be told
    /// from a launch; events are made only while sharing is on. One that must wait, for the note or
    /// for Resume, keeps the version before until then.
    pub fn launch(&self, now: &Now, stopped: bool) {
        if self.url.is_none() {
            return;
        }
        let mut s = self.saved();
        if self.on(&s) && !stopped {
            self.begin(&mut s, now);
        } else if s.version.is_none() || !s.choice.unwrap_or(self.default_on) {
            s.version = Some(self.version.clone());
        }
        let _ = self.keep(&s);
    }

    /// Sharing is on: make this install's id if it has none, tell an update, and count this launch
    /// once.
    fn begin(&self, s: &mut Saved, now: &Now) {
        let before = s.version.replace(self.version.clone());
        if s.id.is_none() {
            let Some(id) = random_id() else { return };
            s.id = Some(id);
            let first = match (std::mem::take(&mut s.fresh), s.reset) {
                (_, true) => What::FirstCounted { why: Why::Reset },
                (true, _) => What::Installed,
                _ => What::FirstCounted { why: Why::Updated },
            };
            self.add(s, now.at, first);
        } else if let Some(from) = before.filter(|v| *v != self.version) {
            self.add(s, now.at, What::Updated { from });
        }
        if !self.launched.swap(true, SeqCst) {
            self.add(s, now.at, What::Launched);
        }
    }

    fn add(&self, s: &mut Saved, at: i64, what: What) {
        self.add_as(s, at, self.version.clone(), what);
    }

    fn add_as(&self, s: &mut Saved, at: i64, version: Version, what: What) {
        if let Some(uuid) = random_id() {
            s.waiting.push(Waiting {
                uuid,
                at: at - at.rem_euclid(3600),
                version,
                tried: false,
                what,
            });
        }
    }

    /// The note is on screen; `readable` once it was there long enough to read.
    pub fn noted(&self, readable: bool, now: &Now, stopped: bool) -> Result<(), String> {
        let mut s = self.saved();
        s.readable |= readable;
        if self.url.is_none() || s.noted_at.is_some() {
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
        if self.url.is_none() {
            return Err("This copy of Yoke doesn't share usage.".into());
        }
        let mut s = self.saved();
        let mut next = s.clone();
        next.choice = Some(on);
        let launched = self.launched.load(SeqCst);
        if !on {
            next.forget();
        } else if !stopped {
            self.begin(&mut next, now);
        }
        let mut kept = self.keep(&next);
        if kept.is_err() && !on {
            // The file may still say on, which the next launch would go by.
            let off_on_disk = s.choice == Some(false) && !self.unsaved.load(SeqCst);
            kept = if off_on_disk { Ok(()) } else { self.empty() };
            if kept.is_err() {
                // Without it the next launch shows the note again, and nothing goes before then.
                let _ = std::fs::remove_file(self.dir.join(FILE));
            }
            self.unsaved.store(kept.is_err(), SeqCst);
        }
        // An "on" that failed too leaves an earlier "off" still to be saved.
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
        let hour = (now.at.rem_euclid(86_400) / 3600) as u8;
        self.today(now, stopped, |day| {
            day.setup = Some(setup);
            day.hours.insert(hour);
        });
    }

    /// Something the person asked for failed.
    pub fn problem(&self, kind: Problem, now: &Now, stopped: bool) {
        self.today(now, stopped, |day| {
            day.problems.insert(kind);
        });
    }

    fn today(&self, now: &Now, stopped: bool, change: impl FnOnce(&mut Day)) {
        let mut s = self.saved();
        if stopped || !self.on(&s) {
            return;
        }
        self.begin(&mut s, now);
        self.roll(&mut s, now);
        let day = s.days.entry(now.day.clone()).or_default();
        day.version = Some(self.version.clone());
        change(day);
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
            let version = counted.version.unwrap_or_else(|| self.version.clone());
            if let Some(setup) = counted.setup {
                let hours = (!counted.hours.is_empty()).then_some(counted.hours.len() as u8);
                self.add_as(s, noon, version.clone(), What::Day { setup, hours });
            }
            for kind in counted.problems {
                self.add_as(s, noon, version.clone(), What::Problem { kind });
            }
            for (feature, count) in counted.features {
                let count = count.clamp(1, MOST);
                self.add_as(
                    s,
                    noon,
                    version.clone(),
                    What::FeatureUsed { feature, count },
                );
            }
        }
        s.waiting
            .retain(|w| (now.at - KEEP..=now.at + AHEAD).contains(&w.at));
    }

    /// One batch, if there is anything to send and it may go. `send` gets the whole request body.
    pub fn send_once(
        &self,
        now: &Now,
        stopped: &dyn Fn() -> bool,
        send: &dyn Fn(&Value) -> Sent,
    ) -> Option<Sent> {
        let (id, version, batch) = {
            let mut s = self.saved();
            if self.unsaved.load(SeqCst) {
                let _ = self.keep(&s);
            }
            if stopped() || !self.on(&s) {
                return None;
            }
            let read = s.readable && s.noted_at.is_some_and(|t| now.at - t >= READING_TIME);
            if s.choice.is_none() && !read {
                return None;
            }
            self.roll(&mut s, now);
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
                "source": "mac",
                "id": id,
                "app": version,
                "os": self.os.to_string(),
                "chip": chip(),
                "events": events.map(event).collect::<Vec<_>>(),
            })
        };
        // Written before it goes, so nothing leaves that the person couldn't read afterwards, even
        // if Yoke quits on the way. What the record has from an earlier try is only counted there.
        let new = body(&mut batch.iter().filter(|w| !w.tried));
        let again = batch.iter().filter(|w| w.tried).count();
        let Ok((mut record, before)) = self.record(now, &new, again) else {
            return None;
        };
        // Writing can take a while, and Stop or Turn off may have come meanwhile.
        if stopped() || self.saved().id.as_ref() != Some(&id) {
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

    pub fn sent_file(&self) -> PathBuf {
        self.dir.join(SENT)
    }
}

/// One event as yoke.is gets it.
fn event(w: &Waiting) -> Value {
    let mut e = serde_json::to_value(&w.what).unwrap_or_default();
    e["at"] = json!(utc(w.at));
    e
}

const UNSAVED: &str = "That couldn't be saved. Try again.";

fn chip() -> &'static str {
    if cfg!(target_arch = "aarch64") {
        "arm64"
    } else {
        "x86_64"
    }
}

/// macOS's main version (`26` of `26.1`); 0 when it can't be read.
fn os_version() -> u32 {
    main_version(&crate::report::os_line())
}

fn main_version(line: &str) -> u32 {
    // The chip comes next when there is no version, and has digits of its own.
    let version = line.split(' ').nth(1).unwrap_or_default();
    let main = version.split('.').next().unwrap_or_default();
    main.parse().unwrap_or(0)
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

/// Count this launch, then send about every hour for as long as Yoke runs. Each send checks
/// everything itself, and nothing goes while everything is stopped.
pub fn start(usage: std::sync::Arc<Usage>, stop: std::sync::Arc<crate::stop::Stop>) {
    let Some(url) = usage.url else {
        return;
    };
    usage.launch(&Now::read(), stop.is_stopped());
    crate::stop::spawn("usage", move || {
        let mut wait = FIRST_WAIT;
        loop {
            for _ in 0..wait {
                std::thread::sleep(Duration::from_secs(1));
            }
            wait = EVERY;
            // What waited longer than one batch holds goes in the next ones, a few at a time.
            for _ in 0..5 {
                let send = |body: &Value| post(url, body);
                match usage.send_once(&Now::read(), &|| stop.is_stopped(), &send) {
                    Some(Sent::Taken) => {}
                    Some(Sent::Refused) => {
                        crate::applog::write("yoke.is refused a batch of anonymous usage");
                    }
                    Some(Sent::Failed(why)) => {
                        crate::applog::write(&format!("Anonymous usage wasn't sent: {why}"));
                        break;
                    }
                    Some(Sent::Unreachable) | None => break,
                }
            }
        }
    });
}

#[cfg(test)]
mod tests;
