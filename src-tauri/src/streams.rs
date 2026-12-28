//! A project's live streams, as the host's Mac keeps them in `streams.json`. The project's server
//! serves each stream itself, redacted for who can watch, so the Mac only starts, changes, pauses
//! and stops them. Each stream has a token made here: it travels only in the link's fragment, and
//! the server gets only its SHA-256. Starting, changing and stopping go in the action log.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::item_shares::Visibility;

pub const FILE: &str = "streams.json";
/// Each project whose stream the server ended by itself, kept until the host dismisses it or
/// starts another, so its top bar says it ended rather than nothing.
pub const ENDED_FILE: &str = "streams-ended.json";
/// Where a stream's viewers open it: the web app's live view.
pub const WEB_APP: &str = "https://app.yoke.is";
/// How often the Mac asks the server how many watch, while a project with a stream is on screen.
const READ_EVERY: Duration = Duration::from_secs(30);

const LOCAL_READ: &str = "Yoke couldn't read this Mac's live streams.";
const LOCAL_WRITE: &str = "Yoke couldn't save this live stream on this Mac.";
const NO_STREAM: &str = "That live stream has ended.";
pub const STREAM_STOPPED: &str = "Everything is stopped. Resume to start a live stream.";
const NEEDS_HIDE: &str =
    "A live stream anyone with the link can watch always hides sensitive data.";
const MEMBERS_ONLY: &str =
    "This live stream was made for project members. To open it to anyone, start a new one.";
const NARROWED_SINCE: &str =
    "This live stream was set to project members only since. Choose anyone with the link again to open it.";
const WIDEN_STOPPED: &str =
    "Everything is stopped. Resume to open this live stream to more people.";
const LIVE_STOPPED: &str = "Everything is stopped. Resume to set this live stream live.";
const PAUSED_SINCE: &str =
    "This live stream was paused again since. Press Set live again to set it live.";

/// Why a stream on a server this app doesn't trust can't be changed.
const OTHER_SERVER: &str =
    "This live stream is on a server Yoke doesn't use. Stop it to forget it on this Mac.";
/// The undo of forgetting such a stream, which says what forgetting it doesn't do.
const FORGOTTEN: &str = "none: its server wasn't asked, so it may run there until it ends by itself; start a new stream, with a new link";

/// The routes of a stream's server, or none when this app doesn't trust the server a file names:
/// then nothing is asked of it, so it never gets the person's sign-in.
pub struct IfTrusted<A>(pub Option<A>);

impl<A> IfTrusted<A> {
    fn api(&self) -> Result<&A, String> {
        self.0.as_ref().ok_or_else(|| OTHER_SERVER.into())
    }
}

impl<A: StreamApi> StreamApi for IfTrusted<A> {
    fn may_ask(&self) -> bool {
        self.0.is_some()
    }
    fn create_stream(
        &self,
        id: &str,
        visibility: Visibility,
        hide: bool,
        token_hash: &str,
    ) -> Result<Created, CreateError> {
        self.api()
            .map_err(CreateError::Refused)?
            .create_stream(id, visibility, hide, token_hash)
    }
    fn set_stream_visibility(
        &self,
        id: &str,
        visibility: Visibility,
        undoes: Option<u64>,
    ) -> Result<Answer, String> {
        self.api()?.set_stream_visibility(id, visibility, undoes)
    }
    fn set_stream_paused(
        &self,
        id: &str,
        paused: bool,
        undoes: Option<u64>,
    ) -> Result<Answer, String> {
        self.api()?.set_stream_paused(id, paused, undoes)
    }
    fn end_stream(&self, id: &str) -> Result<(), String> {
        self.api()?.end_stream(id)
    }
    fn list_streams(&self) -> Result<Vec<Listed>, String> {
        self.api()?.list_streams()
    }
    fn sign_in(&self) -> Result<(), String> {
        self.api()?.sign_in()
    }
}

impl<T: StreamApi + ?Sized> StreamApi for &T {
    fn may_ask(&self) -> bool {
        (**self).may_ask()
    }
    fn create_stream(
        &self,
        id: &str,
        visibility: Visibility,
        hide: bool,
        token_hash: &str,
    ) -> Result<Created, CreateError> {
        (**self).create_stream(id, visibility, hide, token_hash)
    }
    fn set_stream_visibility(
        &self,
        id: &str,
        visibility: Visibility,
        undoes: Option<u64>,
    ) -> Result<Answer, String> {
        (**self).set_stream_visibility(id, visibility, undoes)
    }
    fn set_stream_paused(
        &self,
        id: &str,
        paused: bool,
        undoes: Option<u64>,
    ) -> Result<Answer, String> {
        (**self).set_stream_paused(id, paused, undoes)
    }
    fn end_stream(&self, id: &str) -> Result<(), String> {
        (**self).end_stream(id)
    }
    fn list_streams(&self) -> Result<Vec<Listed>, String> {
        (**self).list_streams()
    }
    fn sign_in(&self) -> Result<(), String> {
        (**self).sign_in()
    }
}

/// Why the server didn't make a stream: it answered no, or no answer came, so it may have.
#[derive(Debug, PartialEq, Eq)]
pub enum CreateError {
    Refused(String),
    Unsure(String),
}

/// What the server says of a stream it made: when it ends by itself.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Created {
    pub ends_at: u64,
}

/// What the server says to a change of a stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Answer {
    /// It holds now. The number is the newest pause's, or narrowing's.
    Holds(u64),
    /// A resume or a widening that a newer pause or narrowing came before: nothing changed.
    Late,
    /// The stream has ended: it reached its end, or its room is gone.
    Ended,
}

/// A stream the server still serves, as it lists them.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Listed {
    pub id: String,
    #[serde(default)]
    pub viewers: u32,
    /// `live` or `paused`.
    #[serde(default)]
    pub state: Option<String>,
    /// `anyone` or `members`.
    #[serde(default)]
    pub visibility: Option<String>,
}

/// The server's routes for streams, so tests can stand in for it.
pub trait StreamApi {
    /// Whether the server may be asked anything. When not, every route refuses, and a stream
    /// there can only be forgotten on this Mac.
    fn may_ask(&self) -> bool {
        true
    }
    /// Make stream `id`, with only the token's hash.
    fn create_stream(
        &self,
        id: &str,
        visibility: Visibility,
        hide: bool,
        token_hash: &str,
    ) -> Result<Created, CreateError>;
    /// Change who can watch it. A narrowing is always taken and gets a number; a widening names in
    /// `undoes` the narrowing it undoes, and is late once there is a newer one.
    fn set_stream_visibility(
        &self,
        id: &str,
        visibility: Visibility,
        undoes: Option<u64>,
    ) -> Result<Answer, String>;
    /// Pause it, so nothing new reaches its viewers, or set it live again. Numbered as above: a
    /// resume names the pause it undoes.
    fn set_stream_paused(
        &self,
        id: &str,
        paused: bool,
        undoes: Option<u64>,
    ) -> Result<Answer, String>;
    /// End it. Ok when the server says it is ended or never had it.
    fn end_stream(&self, id: &str) -> Result<(), String>;
    /// The streams of the project the server still serves.
    fn list_streams(&self) -> Result<Vec<Listed>, String>;
    /// Get the sign-in the next request needs, which can take a request of its own, so that
    /// whether everything is stopped can be looked at right before that request goes.
    fn sign_in(&self) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Saved {
    id: String,
    project: String,
    relay: String,
    room: String,
    /// Deleted once the server confirms the stream ended, never reused. A stream saved by an
    /// earlier Yoke has none: it was made for a key the server no longer takes, so it is ended.
    #[serde(default)]
    token: Option<String>,
    visibility: Visibility,
    /// A change of who can watch that was sent and not confirmed: the server may hold either.
    #[serde(default)]
    pending_visibility: Option<Visibility>,
    hide: bool,
    /// Stopped by the host and not yet confirmed: only its end is ever sent again.
    stopping: bool,
    /// False until the server confirms it made the stream; one left so by a crash is ended.
    #[serde(default)]
    confirmed: bool,
    /// Whether the server last confirmed it paused, as the global Stop asks. None from when a
    /// pause or resume is sent until its answer: the server may hold either, so it is asked again.
    #[serde(default)]
    paused: Option<bool>,
    /// The server's number for this Mac's last pause, which its resume undoes. None when it isn't
    /// known, or when something newer than that pause holds the stream paused.
    #[serde(default)]
    pause_number: Option<u64>,
    /// The same for its last narrowing, which a widening undoes.
    #[serde(default)]
    narrow_number: Option<u64>,
    /// When the server ends it by itself, in ms since the epoch.
    #[serde(default)]
    ends_at: Option<u64>,
}

/// A project's stream the server ended by itself, without the host stopping it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ended {
    pub project: String,
    /// It ran to the end the server gave it when it started. False when the server ended it
    /// sooner, as when its room or its creator's account was deleted.
    pub reached_end: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamState {
    Live,
    Paused,
    Stopping,
}

/// A stream as the window shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct StreamView {
    pub id: String,
    pub project: String,
    /// The link to copy, while it isn't stopping.
    pub url: Option<String>,
    pub visibility: Visibility,
    /// The server hasn't confirmed the last change of who can watch, so it may be wider or
    /// narrower than `visibility`.
    pub visibility_unconfirmed: bool,
    pub hide: bool,
    pub state: StreamState,
    /// Paused by something newer than this Mac's last Stop, so Resume alone doesn't set it live.
    pub held: bool,
    /// When the server ends it by itself, in ms since the epoch.
    pub ends_at: Option<u64>,
    /// How many watch it, as the server last said; none until it has.
    pub viewers: Option<u32>,
    /// Its server is one this app doesn't trust, so nothing is asked of it: stopping the stream
    /// only forgets it here, and what is shown of it is what the server last said.
    pub other_server: bool,
}

impl Saved {
    /// Whether the server is still to be asked to pause it, or to set it live. A stream a newer
    /// pause holds stays paused until this Mac has paused it itself.
    fn owes(&self, stopped: bool) -> bool {
        self.confirmed
            && !self.stopping
            && match self.paused {
                None => true,
                Some(true) => stopped == self.held(),
                Some(false) => stopped,
            }
    }

    /// The server has it paused, and not by this Mac's last pause.
    fn held(&self) -> bool {
        self.paused == Some(true) && self.pause_number.is_none()
    }

    /// Set it live again by undoing this Mac's last pause. One whose answer never came has a number
    /// this Mac doesn't know, so it pauses once more to get one; that also undoes a pause another
    /// Mac made meanwhile. A Stop pressed while the server is asked keeps it from going live, and
    /// it then reads as what is known: `was`, before this Resume, or paused once more.
    fn resume(
        &mut self,
        was: Option<bool>,
        api: &dyn StreamApi,
        is_stopped: &dyn Fn() -> bool,
    ) -> Result<Answer, String> {
        let mut known = was;
        if self.pause_number.is_none() {
            match api.set_stream_paused(&self.id, true, None)? {
                Answer::Holds(n) => {
                    self.pause_number = Some(n);
                    known = Some(true);
                }
                other => return Ok(other),
            }
        }
        if let Err(e) = may_open(api, is_stopped, STREAM_STOPPED) {
            self.paused = known;
            return Err(e);
        }
        api.set_stream_paused(&self.id, false, self.pause_number)
    }

    fn view(&self, viewers: Option<u32>) -> StreamView {
        let live = !self.stopping && self.confirmed && self.token.is_some();
        StreamView {
            id: self.id.clone(),
            project: self.project.clone(),
            url: match (&self.token, live) {
                (Some(token), true) => Some(link(&self.relay, &self.room, &self.id, token)),
                _ => None,
            },
            visibility: self.visibility,
            visibility_unconfirmed: self.pending_visibility.is_some(),
            hide: self.hide,
            // Paused only when the server said so: until then its viewers may still get it.
            state: match (live, self.paused) {
                (false, _) => StreamState::Stopping,
                (true, Some(true)) => StreamState::Paused,
                (true, _) => StreamState::Live,
            },
            held: live && self.held(),
            ends_at: self.ends_at,
            viewers: viewers.filter(|_| live),
            other_server: !crate::relay::trusted(&self.relay, &crate::relay::base()),
        }
    }
}

/// `https://app.yoke.is/live/<room>/<stream>#t=<token>`, naming the relay only when it isn't Yoke's own.
fn link(relay: &str, room: &str, id: &str, token: &str) -> String {
    let relay = relay.trim_end_matches('/');
    let mut url = format!("{WEB_APP}/live/{room}/{id}#t={token}");
    if relay != crate::relay::DEFAULT_RELAY {
        url.push_str("&relay=");
        url.push_str(relay);
    }
    url
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    getrandom::getrandom(&mut bytes).map_err(|_| "Yoke couldn't make a secure live stream.")?;
    Ok(bytes)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The SHA-256 of the token, as the server keeps it: over the token's 32 bytes, in hex.
fn token_hash(token: &str) -> String {
    let bytes: Vec<u8> = (0..token.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(&token[i..i + 2], 16).ok())
        .collect();
    hex(&Sha256::digest(bytes))
}

/// Whether a request that sets a stream live or widens it may go now. A Stop pressed while the
/// server was asked, or while the sign-in is renewed here, keeps it from going, with `stopped`'s words.
fn may_open(
    api: &dyn StreamApi,
    is_stopped: &dyn Fn() -> bool,
    stopped: &str,
) -> Result<(), String> {
    if is_stopped() {
        return Err(stopped.into());
    }
    api.sign_in()?;
    if is_stopped() {
        return Err(stopped.into());
    }
    Ok(())
}

fn wall_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Who it reaches, widest last.
fn width(visibility: Visibility) -> u8 {
    match visibility {
        Visibility::Members => 0,
        Visibility::Anyone => 1,
    }
}

pub struct Streams {
    dir: PathBuf,
    operations: Mutex<()>,
    /// Counts the times the server was asked to change a stream, so a list read meanwhile isn't
    /// taken for what it holds now. Read and changed with `operations` held.
    changes: AtomicU64,
    /// How many watch each stream, and when each project's were last asked, kept in memory only.
    viewers: Mutex<(HashMap<String, u32>, HashMap<String, Instant>)>,
    /// True from launch until a pass has reached each stream's server. A file restored from a
    /// backup made while stopped can say paused for a stream its server has had live since, so
    /// after a launch while stopped each running stream is paused once more.
    fresh: AtomicBool,
    /// The streams whose pause the server confirmed since launch, which that once more skips.
    paused_since_launch: Mutex<HashSet<String>>,
    /// The streams as a change the server was asked for left them, when they couldn't be saved.
    /// Read in place of the file, which is behind, until a save works.
    unsaved: Mutex<Option<Vec<Saved>>>,
}

/// The room a project's streams go to, and where its relay is.
pub struct Place<'a> {
    pub relay: &'a str,
    pub room: &'a str,
}

impl Streams {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            operations: Mutex::new(()),
            changes: AtomicU64::new(0),
            viewers: Mutex::default(),
            fresh: AtomicBool::new(true),
            paused_since_launch: Mutex::default(),
            unsaved: Mutex::default(),
        }
    }

    /// `Saved::owes`, and after a launch while stopped every running stream once more.
    fn owed(&self, s: &Saved, stopped: bool) -> bool {
        s.owes(stopped)
            || (stopped
                && self.fresh.load(Ordering::SeqCst)
                && s.confirmed
                && !s.stopping
                && !self.paused_since(&s.id))
    }

    fn paused_since(&self, id: &str) -> bool {
        let paused = self.paused_since_launch.lock();
        paused.unwrap_or_else(|e| e.into_inner()).contains(id)
    }

    fn unsaved(&self) -> std::sync::MutexGuard<'_, Option<Vec<Saved>>> {
        self.unsaved.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn load(&self) -> Result<Vec<Saved>, String> {
        if let Some(streams) = &*self.unsaved() {
            return Ok(streams.clone());
        }
        match fs::read(self.dir.join(FILE)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| LOCAL_READ.into()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(_) => Err(LOCAL_READ.into()),
        }
    }

    fn save(&self, streams: &[Saved]) -> Result<(), String> {
        let value = serde_json::to_value(streams).map_err(|_| LOCAL_WRITE.to_string())?;
        fs::create_dir_all(&self.dir).map_err(|_| LOCAL_WRITE.to_string())?;
        crate::setup::write_private(&self.dir.join(FILE), &value)
            .map_err(|_| LOCAL_WRITE.to_string())?;
        *self.unsaved() = None;
        Ok(())
    }

    /// `save`, for what the server is asked, or has done, whether or not this Mac's disk takes it:
    /// when it doesn't, the streams are kept in memory. Yoke quitting before a save works loses
    /// that, and the server's own list then says what it holds.
    fn save_or_keep(&self, streams: &[Saved]) -> Result<(), String> {
        let saved = self.save(streams);
        if saved.is_err() {
            *self.unsaved() = Some(streams.to_vec());
        }
        saved
    }

    /// The projects whose stream ended by itself. One that can't be read says none did.
    fn load_ended(&self) -> Vec<Ended> {
        fs::read(self.dir.join(ENDED_FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn save_ended(&self, ended: &[Ended]) -> Result<(), String> {
        let value = serde_json::to_value(ended).map_err(|_| LOCAL_WRITE.to_string())?;
        fs::create_dir_all(&self.dir).map_err(|_| LOCAL_WRITE.to_string())?;
        crate::setup::write_private(&self.dir.join(ENDED_FILE), &value)
            .map_err(|_| LOCAL_WRITE.to_string())
    }

    /// Note that each of `gone`, which the server no longer serves, ended by itself; the last
    /// one of a project is what its top bar says. `now_ms` is the wall clock, in ms since the epoch.
    fn note_ended(&self, gone: &[Saved], now_ms: u64) {
        let mut notes = self.load_ended();
        for s in gone {
            notes.retain(|n| n.project != s.project);
            notes.push(Ended {
                project: s.project.clone(),
                reached_end: s.ends_at.is_some_and(|at| at <= now_ms),
            });
        }
        if let Err(e) = self.save_ended(&notes) {
            eprintln!("yoke: noting a live stream that ended: {e}");
        }
    }

    /// The server ended the stream at `at` before a change reached it: it is dropped, with the note
    /// that it ended, so it never shows as live. The error to give for the change.
    fn found_ended(&self, streams: &mut Vec<Saved>, at: usize) -> String {
        let gone = streams.remove(at);
        if let Err(e) = self.save_or_keep(streams) {
            eprintln!("yoke: dropping a live stream that ended: {e}");
        }
        self.log(&gone, "stream_ended", "start a new stream, with a new link");
        self.note_ended(&[gone], wall_ms());
        NO_STREAM.into()
    }

    fn forget_ended(&self, project: &str) -> Result<(), String> {
        let mut notes = self.load_ended();
        let before = notes.len();
        notes.retain(|n| n.project != project);
        if notes.len() == before {
            return Ok(());
        }
        self.save_ended(&notes)
    }

    /// Whether `project`'s stream ended by itself and the host hasn't dismissed that or started
    /// another since.
    pub fn ended(&self, project: &str) -> Option<Ended> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        self.load_ended().into_iter().find(|n| n.project == project)
    }

    /// The host has seen that `project`'s stream ended.
    pub fn dismiss_ended(&self, project: &str) -> Result<(), String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        self.forget_ended(project)
    }

    fn log(&self, stream: &Saved, action: &str, undo: &str) {
        crate::rooms::log_stream(
            &self.dir,
            &stream.project,
            action,
            &stream.id,
            stream.visibility,
            stream.hide,
            undo,
        );
    }

    fn viewers_of(&self, id: &str) -> Option<u32> {
        let seen = self.viewers.lock().unwrap_or_else(|e| e.into_inner());
        seen.0.get(id).copied()
    }

    /// Start a live stream of `project` for `visibility`. Anyone with the link always gets Hide
    /// sensitive data; members never do. Nothing stays saved when the server refuses it.
    pub fn create(
        &self,
        project: &str,
        place: Place,
        visibility: Visibility,
        hide: bool,
        api: &dyn StreamApi,
        may_send: &dyn Fn() -> bool,
    ) -> Result<StreamView, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        if !may_send() {
            return Err(STREAM_STOPPED.into());
        }
        let hide = match visibility {
            Visibility::Anyone if !hide => return Err(NEEDS_HIDE.into()),
            Visibility::Anyone => true,
            Visibility::Members => false,
        };
        let token = hex(&random::<32>()?);
        let saved = Saved {
            id: hex(&random::<16>()?),
            project: project.into(),
            relay: place.relay.trim_end_matches('/').into(),
            room: place.room.into(),
            token: Some(token.clone()),
            visibility,
            pending_visibility: None,
            hide,
            stopping: false,
            confirmed: false,
            paused: Some(false),
            pause_number: None,
            narrow_number: None,
            ends_at: None,
        };
        // Kept before the server hears of it, so a crash in between leaves a stream this Mac ends.
        let mut streams = self.load()?;
        streams.push(saved.clone());
        self.save(&streams)?;
        let made = api.create_stream(&saved.id, visibility, hide, &token_hash(&token));
        let mut streams = self.load()?;
        let Some(at) = streams.iter().position(|s| s.id == saved.id) else {
            return Err(NO_STREAM.into());
        };
        let created = match made {
            Ok(created) => created,
            Err(CreateError::Refused(error)) => {
                streams.remove(at);
                self.save(&streams)?;
                return Err(error);
            }
            // It may have landed: kept, and only ever ended, so no stream lives on unknown.
            Err(CreateError::Unsure(error)) => {
                streams[at].stopping = true;
                self.save(&streams)?;
                return Err(error);
            }
        };
        streams[at].confirmed = true;
        streams[at].ends_at = Some(created.ends_at);
        self.save(&streams)?;
        self.log(&streams[at], "stream_start", "stop the stream");
        if let Err(e) = self.forget_ended(project) {
            eprintln!("yoke: clearing a live stream that ended: {e}");
        }
        Ok(streams[at].view(None))
    }

    /// Stop stream `id`. It is marked stopping first, so it is only ever ended from then on; its
    /// token goes only once the server confirms it ended. Until then it reads as stopping. One on
    /// a server that may not be asked is forgotten here at once, since no try could end it.
    pub fn stop(
        &self,
        project: &str,
        id: &str,
        api: &dyn StreamApi,
    ) -> Result<Option<StreamView>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let Some(at) = streams
            .iter()
            .position(|s| s.project == project && s.id == id)
        else {
            return Ok(None);
        };
        // Ending exposure doesn't wait on this Mac's disk: the server is asked even if the mark fails.
        let marked = if streams[at].stopping {
            Ok(())
        } else {
            streams[at].stopping = true;
            self.save(&streams)
        };
        let forget = !api.may_ask();
        if !forget && api.end_stream(id).is_err() {
            marked?;
            return Ok(Some(streams[at].view(None)));
        }
        let ended = streams.remove(at);
        self.save(&streams)?;
        if forget {
            self.log(&ended, "stream_forget", FORGOTTEN);
        } else {
            self.log(
                &ended,
                "stream_stop",
                "start a new stream, with a new link; the old one stays ended",
            );
        }
        Ok(None)
    }

    /// Mark every stream of `project` to be ended, as when its sharing stops or it is forgotten:
    /// one save, so each is only ever ended from then on, even if Yoke quits first. The ending is
    /// `unfinished`'s and `stop`'s: the token stays until the server confirms. Gives the
    /// (project, id) of each it marked.
    pub fn end_project(&self, project: &str) -> Result<Vec<(String, String)>, String> {
        self.end_where(|s| s.project == project)
    }

    /// Mark every stream made in relay room `room` to be ended, as when that room is deleted.
    pub fn end_in_room(&self, room: &str) -> Result<Vec<(String, String)>, String> {
        self.end_where(|s| s.room == room)
    }

    fn end_where(&self, ours: impl Fn(&Saved) -> bool) -> Result<Vec<(String, String)>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let mut marked = Vec::new();
        for s in streams.iter_mut().filter(|s| ours(s)) {
            s.stopping = true;
            marked.push((s.project.clone(), s.id.clone()));
        }
        // Unsaved, the marks still say which to try now; `stop` saves each end on its own.
        if !marked.is_empty() {
            if let Err(e) = self.save(&streams) {
                eprintln!("yoke: marking live streams to be ended: {e}");
            }
        }
        Ok(marked)
    }

    /// Try once to end each of `marked`, through the API `api_for(project, id)` gives for it.
    /// True when any is still waiting on the server, or couldn't be tried.
    pub fn try_ends<A: StreamApi>(
        &self,
        marked: &[(String, String)],
        api_for: impl Fn(&str, &str) -> Result<A, String>,
    ) -> bool {
        let mut left = false;
        for (project, id) in marked {
            let ended = api_for(project, id).and_then(|api| self.stop(project, id, &api));
            if let Err(e) = &ended {
                eprintln!("yoke: ending a live stream: {e}");
            }
            left |= !matches!(ended, Ok(None));
        }
        left
    }

    /// Ask the server to pause every running stream while everything is stopped, or to set each
    /// live again once it isn't, through the API `api_at(relay, room)` gives for the stream's
    /// room. That takes only the room's address, so it can't come back into this lock. Whether
    /// everything is stopped is read here, under the lock, so a Stop and a Resume made close
    /// together leave the streams as the later one asks, whichever runs last. Each is saved as
    /// unknown before the server is asked and as paused or live only once it confirms, so a lost
    /// answer, or Yoke quitting before one, never hides what is still to be asked. True when any is.
    pub fn sync_paused<A: StreamApi>(
        &self,
        is_stopped: &dyn Fn() -> bool,
        api_at: impl Fn(&str, &str) -> Result<A, String>,
    ) -> bool {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let stopped = is_stopped();
        let Ok(mut streams) = self.load() else {
            return true;
        };
        let mut left = false;
        let mut asking = Vec::new();
        // What the file says is known only once it has been checked after this launch.
        let checked = !self.fresh.load(Ordering::SeqCst);
        for (at, s) in streams
            .iter_mut()
            .enumerate()
            .filter(|(_, s)| self.owed(s, stopped))
        {
            match api_at(&s.relay, &s.room) {
                // Left as last known: trying again would never get to ask its server.
                Ok(api) if !api.may_ask() => {}
                Ok(api) => {
                    let held = checked && s.held();
                    let was = s.paused.take();
                    if stopped {
                        s.pause_number = None;
                    }
                    asking.push((at, api, was, held));
                }
                Err(e) => {
                    eprintln!("yoke: pausing or resuming a live stream: {e}");
                    left = true;
                }
            }
        }
        if asking.is_empty() {
            let behind = self.unsaved().is_some();
            let left = (behind && self.save(&streams).is_err()) || left;
            self.checked_after_launch(left);
            return left;
        }
        self.changes.fetch_add(1, Ordering::SeqCst);
        if let Err(e) = self.save(&streams) {
            eprintln!("yoke: saving live streams' pause: {e}");
            // A pause ends exposure, so it doesn't wait on this Mac's disk; a resume does.
            if !stopped {
                return true;
            }
        }
        let mut ended = Vec::new();
        for (at, api, was, held) in asking {
            let s = &mut streams[at];
            let answer = if stopped {
                api.set_stream_paused(&s.id, true, None)
            } else {
                s.resume(was, &api, is_stopped)
            };
            if stopped && matches!(answer, Ok(Answer::Holds(_) | Answer::Late)) {
                let paused = self.paused_since_launch.lock();
                paused
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(s.id.clone());
            }
            match answer {
                Ok(Answer::Holds(n)) => {
                    s.paused = Some(stopped);
                    s.pause_number = stopped.then_some(n);
                }
                Ok(Answer::Late) => {
                    s.paused = Some(true);
                    s.pause_number = None;
                }
                // Nothing is left to pause, so it is never asked again.
                Ok(Answer::Ended) => ended.push(s.id.clone()),
                Err(e) => {
                    eprintln!("yoke: pausing or resuming a live stream: {e}");
                    // A pause only adds to one, so a stream something else held paused still is.
                    if stopped && held {
                        s.paused = Some(true);
                    }
                    left = true;
                }
            }
        }
        if !ended.is_empty() {
            let gone: Vec<Saved> = streams
                .iter()
                .filter(|s| ended.contains(&s.id))
                .cloned()
                .collect();
            for s in &gone {
                self.log(s, "stream_ended", "start a new stream, with a new link");
            }
            self.note_ended(&gone, wall_ms());
            streams.retain(|s| !ended.contains(&s.id));
        }
        if let Err(e) = self.save_or_keep(&streams) {
            eprintln!("yoke: saving live streams' pause: {e}");
            left = true;
        }
        self.checked_after_launch(left);
        left
    }

    /// The file is known to say what the servers have only once a pass after this launch has
    /// left nothing owed: until then a stream it says is paused may be live, and is asked again.
    fn checked_after_launch(&self, left: bool) {
        if !left {
            self.fresh.store(false, Ordering::SeqCst);
        }
    }

    /// One pass of the background retry, through the API `api_at(relay, room)` gives for each
    /// stream's room: each stream's pause as everything being stopped asks, then each stop the
    /// server hasn't confirmed. Stops go while everything is stopped too: a
    /// stream being stopped isn't paused, and ending it only ends exposure. True when anything is
    /// still owed.
    pub fn retry_once<A: StreamApi>(
        &self,
        is_stopped: &dyn Fn() -> bool,
        api_at: impl Fn(&str, &str) -> Result<A, String>,
    ) -> bool {
        let pausing = self.sync_paused(is_stopped, &api_at);
        let Ok(left) = self.unfinished() else {
            return true;
        };
        // Each stream's room is looked up before its stop takes the lock.
        let api_for = |project: &str, id: &str| {
            let (relay, room) = self.place(project, id)?.ok_or(NO_STREAM)?;
            api_at(&relay, &room)
        };
        let ending = !left.is_empty() && self.try_ends(&left, api_for);
        pausing || ending
    }

    /// Change who can watch stream `id`. Narrowing ends exposure, so it is allowed while
    /// everything is stopped; widening isn't, and never takes a stream made for members to anyone.
    /// After a change the server didn't confirm, either choice is sent.
    pub fn set_visibility(
        &self,
        project: &str,
        id: &str,
        visibility: Visibility,
        api: &dyn StreamApi,
        is_stopped: &dyn Fn() -> bool,
    ) -> Result<StreamView, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let at = streams
            .iter()
            .position(|s| s.project == project && s.id == id && !s.stopping && s.confirmed)
            .ok_or(NO_STREAM)?;
        // Before anything is saved: nothing is sent, so no change is left unconfirmed.
        if !api.may_ask() {
            return Err(OTHER_SERVER.into());
        }
        let before = streams[at].visibility;
        let pending = streams[at].pending_visibility;
        if before == visibility && pending.is_none() {
            return Ok(streams[at].view(self.viewers_of(id)));
        }
        // After an unconfirmed change the server may hold the narrowest.
        let held = pending.map_or(width(before), |_| width(Visibility::Members));
        let widening = width(visibility) > held;
        if widening {
            if is_stopped() {
                return Err(WIDEN_STOPPED.into());
            }
            if !streams[at].hide {
                return Err(MEMBERS_ONLY.into());
            }
        }
        streams[at].pending_visibility = Some(visibility);
        if !widening {
            streams[at].narrow_number = None;
        }
        // Ending exposure doesn't wait on this Mac's disk.
        if widening {
            self.save(&streams)?;
        } else if let Err(e) = self.save_or_keep(&streams) {
            eprintln!("yoke: saving who can watch a live stream: {e}");
        }
        self.changes.fetch_add(1, Ordering::SeqCst);
        let asked = streams[at].clone();
        let ask = |visibility, undoes| {
            // It may have gone through, so it is logged now: nothing later is sure to say so.
            api.set_stream_visibility(id, visibility, undoes)
                .inspect_err(|_| {
                    self.log(
                        &Saved {
                            visibility,
                            ..asked.clone()
                        },
                        "stream_visibility_unconfirmed",
                        "choose who can watch again, or stop the stream",
                    )
                })
        };
        let answer = if widening {
            // A narrowing this Mac has no number for: made once more, it gets one to undo.
            let number = streams[at].narrow_number;
            let known = match number {
                Some(n) => Answer::Holds(n),
                None => match ask(Visibility::Members, None) {
                    Ok(answer) => answer,
                    Err(e) => {
                        // Whether or not it arrived, the server holds what it held before.
                        streams[at].pending_visibility = pending;
                        if let Err(saving) = self.save_or_keep(&streams) {
                            eprintln!("yoke: saving a live stream's visibility: {saving}");
                        }
                        return Err(e);
                    }
                },
            };
            match known {
                Answer::Holds(n) => {
                    streams[at].narrow_number = Some(n);
                    let may = may_open(api, is_stopped, WIDEN_STOPPED);
                    if may.is_err() {
                        // Nothing more was sent, so what was known before still holds, or the
                        // narrowing just made.
                        streams[at].pending_visibility = pending;
                        if number.is_none() {
                            streams[at].visibility = Visibility::Members;
                            streams[at].pending_visibility = None;
                        }
                    }
                    self.save(&streams)?;
                    may?;
                    ask(visibility, Some(n))?
                }
                other => other,
            }
        } else {
            ask(visibility, None)?
        };
        match answer {
            Answer::Holds(n) => streams[at].narrow_number = (!widening).then_some(n),
            Answer::Late => {
                streams[at].visibility = Visibility::Members;
                streams[at].pending_visibility = None;
                streams[at].narrow_number = None;
                self.save(&streams)?;
                return Err(NARROWED_SINCE.into());
            }
            Answer::Ended => return Err(self.found_ended(&mut streams, at)),
        }
        streams[at].visibility = visibility;
        streams[at].pending_visibility = None;
        let saved = self.save_or_keep(&streams);
        // Of the two choices, the undo is the other one, also after an unconfirmed change.
        let back = match visibility {
            Visibility::Members => "set it back to anyone with the link",
            Visibility::Anyone => "set it back to project members",
        };
        self.log(&streams[at], "stream_visibility", back);
        saved?;
        Ok(streams[at].view(self.viewers_of(id)))
    }

    /// Set stream `id`, which something newer than this Mac's last Stop holds paused, live again:
    /// it is paused once more for a number this Mac knows, and that pause is undone. Refused while
    /// everything is stopped. One whose answer is lost is set live by the background retry.
    pub fn set_live(
        &self,
        project: &str,
        id: &str,
        api: &dyn StreamApi,
        is_stopped: &dyn Fn() -> bool,
    ) -> Result<StreamView, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let at = streams
            .iter()
            .position(|s| s.project == project && s.id == id && !s.stopping && s.confirmed)
            .ok_or(NO_STREAM)?;
        if !streams[at].held() {
            return Ok(streams[at].view(self.viewers_of(id)));
        }
        may_open(api, is_stopped, LIVE_STOPPED)?;
        let was = streams[at].paused.take();
        self.save(&streams)?;
        self.changes.fetch_add(1, Ordering::SeqCst);
        let s = &mut streams[at];
        let outcome = match s.resume(was, api, is_stopped) {
            Ok(Answer::Holds(_)) => {
                s.paused = Some(false);
                s.pause_number = None;
                Ok(())
            }
            Ok(Answer::Late) => {
                s.paused = Some(true);
                s.pause_number = None;
                Err(PAUSED_SINCE.to_string())
            }
            Ok(Answer::Ended) => return Err(self.found_ended(&mut streams, at)),
            Err(e) => {
                // Paused once more or not, a pause only adds to one: it is still held, and Set
                // live is still the way to set it live. Once that pause has a number, the retry
                // undoes it, as asked.
                if s.pause_number.is_none() {
                    s.paused = was;
                }
                Err(e)
            }
        };
        let saved = self.save_or_keep(&streams);
        outcome?;
        self.log(&streams[at], "stream_live", "stop everything to pause it");
        saved?;
        Ok(streams[at].view(self.viewers_of(id)))
    }

    /// The relay and room stream `id` of `project` was made in, which every change to it goes to.
    pub fn place(&self, project: &str, id: &str) -> Result<Option<(String, String)>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self
            .load()?
            .into_iter()
            .find(|s| s.project == project && s.id == id)
            .map(|s| (s.relay, s.room)))
    }

    /// The project's streams, live, paused or stopping, from this Mac's file, with how many
    /// watch each as the server last said.
    pub fn list(&self, project: &str) -> Result<Vec<StreamView>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self
            .load()?
            .iter()
            .filter(|s| s.project == project && (s.confirmed || s.stopping))
            .map(|s| s.view(self.viewers_of(&s.id)))
            .collect())
    }

    /// The project's streams whose servers are asked next, when the last ask is `READ_EVERY` old:
    /// the first one that runs in each room. Empty when nothing is due.
    fn due(&self, project: &str, now: Instant) -> Vec<String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let seen = self.viewers.lock().unwrap_or_else(|e| e.into_inner());
        let asked = seen.1.get(project);
        if asked.is_some_and(|at| now.duration_since(*at) < READ_EVERY) {
            return Vec::new();
        }
        let mut rooms = HashSet::new();
        self.load()
            .unwrap_or_default()
            .into_iter()
            .filter(|s| s.project == project && s.confirmed && !s.stopping)
            .filter(|s| rooms.insert((s.relay.clone(), s.room.clone())))
            .map(|s| s.id)
            .collect()
    }

    /// Read how many watch the project's streams, when that is due, in each room it has them in,
    /// through the API `api_for(id)` gives for the stream's room. A room that can't be read keeps
    /// its last counts and holds up no other. Nothing is asked while everything is stopped.
    pub fn read_due<A: StreamApi>(
        &self,
        project: &str,
        now: Instant,
        is_stopped: &dyn Fn() -> bool,
        api_for: impl Fn(&str) -> Result<A, String>,
    ) {
        for id in self.due(project, now) {
            if is_stopped() {
                return;
            }
            let read = api_for(&id).and_then(|api| self.read_viewers(project, &id, &api, now));
            if let Err(e) = read {
                eprintln!("yoke: reading live stream viewers: {e}");
            }
        }
    }

    /// Asks the server of stream `id` how many watch each of `project`'s streams in its room. One
    /// that ran before the ask and isn't listed has reached its end: its token goes, and the log
    /// says so. A stream started while the server was asked, or one in another room, is left alone.
    fn read_viewers(
        &self,
        project: &str,
        id: &str,
        api: &dyn StreamApi,
        now: Instant,
    ) -> Result<(), String> {
        self.viewers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .1
            .insert(project.into(), now);
        let (asked, changes): (Vec<String>, u64) = {
            let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
            let streams = self.load()?;
            let Some(place) = streams.iter().find(|s| s.project == project && s.id == id) else {
                return Ok(());
            };
            let (relay, room) = (place.relay.clone(), place.room.clone());
            let ids = streams
                .iter()
                .filter(|s| s.project == project && s.relay == relay && s.room == room)
                .filter(|s| s.confirmed && !s.stopping)
                .map(|s| s.id.clone())
                .collect();
            (ids, self.changes.load(Ordering::SeqCst))
        };
        let listed = api.list_streams()?;
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let ended: Vec<Saved> = streams
            .iter()
            .filter(|s| asked.contains(&s.id) && s.confirmed && !s.stopping)
            .filter(|s| !listed.iter().any(|l| l.id == s.id))
            .cloned()
            .collect();
        if !ended.is_empty() {
            streams.retain(|s| !ended.iter().any(|e| e.id == s.id));
            self.save(&streams)?;
            for s in &ended {
                self.log(s, "stream_ended", "start a new stream, with a new link");
            }
            self.note_ended(&ended, wall_ms());
        }
        // What the server holds is what shows, as when a pause this Mac gave up on arrived after a
        // newer resume. After a change made while the list was read, the next read says.
        let mut differs = false;
        let current = self.changes.load(Ordering::SeqCst) == changes;
        for s in streams.iter_mut().filter(|s| current && !s.stopping) {
            let Some(l) = listed.iter().find(|l| l.id == s.id) else {
                continue;
            };
            let paused = match l.state.as_deref() {
                Some("paused") => Some(true),
                Some("live") => Some(false),
                _ => None,
            };
            if paused.is_some() && s.paused.is_some() && s.paused != paused {
                s.paused = paused;
                s.pause_number = None;
                differs = true;
            }
            let visibility = match l.visibility.as_deref() {
                Some("anyone") => Some(Visibility::Anyone),
                Some("members") => Some(Visibility::Members),
                _ => None,
            };
            if let Some(v) = visibility {
                if s.pending_visibility.is_none() && s.visibility != v {
                    s.visibility = v;
                    s.narrow_number = None;
                    differs = true;
                }
            }
        }
        let behind = self.unsaved().is_some();
        if differs || behind {
            self.save_or_keep(&streams)?;
        }
        let mut seen = self.viewers.lock().unwrap_or_else(|e| e.into_inner());
        for l in listed {
            seen.0.insert(l.id, l.viewers);
        }
        Ok(())
    }

    /// Streams whose end the server hasn't confirmed, ones a crash left unconfirmed, and ones an
    /// earlier Yoke made without a token, as (project, id): each is only ever ended.
    pub fn unfinished(&self) -> Result<Vec<(String, String)>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let mut changed = false;
        for s in streams
            .iter_mut()
            .filter(|s| !s.stopping && (!s.confirmed || s.token.is_none()))
        {
            s.stopping = true;
            changed = true;
        }
        if changed {
            self.save(&streams)?;
        }
        Ok(streams
            .iter()
            .filter(|s| s.stopping)
            .map(|s| (s.project.clone(), s.id.clone()))
            .collect())
    }

    /// Whether any running stream's pause differs from what everything being stopped (`stopped`)
    /// asks of it, or isn't known.
    pub fn pause_pending(&self, stopped: bool) -> bool {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        self.load()
            .is_ok_and(|streams| streams.iter().any(|s| self.owed(s, stopped)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// A change on its way: the stream, what it asks, and what it undoes.
    enum Held {
        Paused(String, bool, Option<u64>),
        Visibility(String, Visibility, Option<u64>),
    }

    #[derive(Default)]
    struct Fake {
        sent: RefCell<Vec<String>>,
        refuse: RefCell<Option<String>>,
        unsure: RefCell<bool>,
        offline: RefCell<bool>,
        /// The server makes each change, and its answer never arrives.
        lost: RefCell<bool>,
        /// The server sets a stream live, and that answer never arrives.
        lost_live: RefCell<bool>,
        /// Everything is stopped as soon as the server is asked to pause a stream.
        stop_at_pause: RefCell<bool>,
        /// What the server holds of each stream it was asked to change.
        paused: RefCell<HashMap<String, bool>>,
        visibility: RefCell<HashMap<String, Visibility>>,
        /// With `hold`, a change is kept on its way instead of arriving.
        hold: RefCell<bool>,
        held: RefCell<Vec<Held>>,
        /// The newest number of each kind of each stream.
        newest: RefCell<HashMap<String, u64>>,
        /// A file to read while the server is asked, and what it held then.
        reads: RefCell<Option<PathBuf>>,
        read: RefCell<String>,
        listed: RefCell<Vec<Listed>>,
        /// Streams the server says have ended.
        gone: RefCell<Vec<String>>,
        /// Whether everything is stopped, for a test in which Stop is pressed during a sign-in.
        stopped: RefCell<bool>,
        stop_at_sign_in: RefCell<bool>,
        sign_in_fails: RefCell<bool>,
        sign_ins: RefCell<u32>,
        /// When the server says a stream it makes ends; December 27, 2025 when unset.
        ends_at: RefCell<Option<u64>>,
    }

    impl Fake {
        fn answer(&self, line: String) -> Result<(), String> {
            self.sent.borrow_mut().push(line);
            if *self.offline.borrow() {
                Err("offline".into())
            } else {
                Ok(())
            }
        }

        /// The server's rule: a change that `closes` is always taken and gets the next number;
        /// another is taken when it changes nothing or undoes the newest.
        fn numbered(&self, kind: String, closes: bool, same: bool, undoes: Option<u64>) -> Answer {
            let mut newest = self.newest.borrow_mut();
            let last = newest.entry(kind).or_default();
            if closes {
                *last += 1;
            } else if !same && undoes != Some(*last) {
                return Answer::Late;
            }
            Answer::Holds(*last)
        }

        /// Lets the changes kept on their way arrive, and gives what the server said to each.
        fn release(&self) -> Vec<Answer> {
            *self.hold.borrow_mut() = false;
            let held: Vec<Held> = self.held.borrow_mut().drain(..).collect();
            held.into_iter()
                .map(|h| match h {
                    Held::Paused(id, paused, undoes) => {
                        self.set_stream_paused(&id, paused, undoes).unwrap()
                    }
                    Held::Visibility(id, visibility, undoes) => {
                        self.set_stream_visibility(&id, visibility, undoes).unwrap()
                    }
                })
                .collect()
        }

        /// The stream list as the server holds it.
        fn lists(&self, id: &str) {
            let paused = self.paused.borrow().get(id) == Some(&true);
            *self.listed.borrow_mut() = vec![Listed {
                id: id.into(),
                viewers: 0,
                state: Some(if paused { "paused" } else { "live" }.into()),
                visibility: self.visibility.borrow().get(id).map(|v| {
                    match v {
                        Visibility::Anyone => "anyone",
                        Visibility::Members => "members",
                    }
                    .into()
                }),
            }];
        }

        fn arrives(&self) -> Result<(), String> {
            if *self.lost.borrow() {
                Err("no answer".into())
            } else {
                Ok(())
            }
        }
    }

    impl StreamApi for Fake {
        fn create_stream(
            &self,
            id: &str,
            visibility: Visibility,
            hide: bool,
            token_hash: &str,
        ) -> Result<Created, CreateError> {
            let v = serde_json::to_string(&visibility).unwrap();
            self.sent
                .borrow_mut()
                .push(format!("PUT {id} {v} {hide} {token_hash}"));
            if *self.unsure.borrow() {
                return Err(CreateError::Unsure("no answer".into()));
            }
            self.visibility.borrow_mut().insert(id.into(), visibility);
            match self.refuse.borrow().clone() {
                Some(e) => Err(CreateError::Refused(e)),
                None => Ok(Created {
                    ends_at: self.ends_at.borrow().unwrap_or(1_766_793_600_000),
                }),
            }
        }
        fn set_stream_visibility(
            &self,
            id: &str,
            visibility: Visibility,
            undoes: Option<u64>,
        ) -> Result<Answer, String> {
            let v = serde_json::to_string(&visibility).unwrap();
            self.answer(format!("PATCH {id} {v}"))?;
            if *self.hold.borrow() {
                let held = Held::Visibility(id.into(), visibility, undoes);
                self.held.borrow_mut().push(held);
                return Err("timed out".into());
            }
            let same = self.visibility.borrow().get(id) == Some(&visibility);
            let closes = visibility == Visibility::Members;
            let answer = self.numbered(format!("{id} visibility"), closes, same, undoes);
            if answer != Answer::Late {
                self.visibility.borrow_mut().insert(id.into(), visibility);
            }
            self.arrives()?;
            if self.gone.borrow().contains(&id.to_string()) {
                return Ok(Answer::Ended);
            }
            Ok(answer)
        }
        fn set_stream_paused(
            &self,
            id: &str,
            paused: bool,
            undoes: Option<u64>,
        ) -> Result<Answer, String> {
            self.answer(format!("PATCH {id} paused={paused}"))?;
            if paused && *self.stop_at_pause.borrow() {
                *self.stopped.borrow_mut() = true;
            }
            if *self.hold.borrow() {
                let held = Held::Paused(id.into(), paused, undoes);
                self.held.borrow_mut().push(held);
                return Err("timed out".into());
            }
            let same = self.paused.borrow().get(id).copied().unwrap_or(false) == paused;
            let answer = self.numbered(format!("{id} state"), paused, same, undoes);
            if answer != Answer::Late {
                self.paused.borrow_mut().insert(id.into(), paused);
            }
            if let Some(path) = &*self.reads.borrow() {
                *self.read.borrow_mut() = fs::read_to_string(path).unwrap();
            }
            if !paused && *self.lost_live.borrow() {
                return Err("no answer".into());
            }
            self.arrives()?;
            if self.gone.borrow().contains(&id.to_string()) {
                return Ok(Answer::Ended);
            }
            Ok(answer)
        }
        fn end_stream(&self, id: &str) -> Result<(), String> {
            self.answer(format!("DELETE {id}"))
        }
        fn list_streams(&self) -> Result<Vec<Listed>, String> {
            self.answer("GET".into())?;
            Ok(self.listed.borrow().clone())
        }
        fn sign_in(&self) -> Result<(), String> {
            *self.sign_ins.borrow_mut() += 1;
            if *self.stop_at_sign_in.borrow() {
                *self.stopped.borrow_mut() = true;
            }
            if *self.sign_in_fails.borrow() {
                return Err("signed out".into());
            }
            Ok(())
        }
    }

    const PLACE: Place = Place {
        relay: "https://yoke.is",
        room: "0123456789abcdef0123456789abcdef",
    };

    fn streams() -> (tempfile::TempDir, Streams) {
        let dir = tempfile::tempdir().unwrap();
        let s = Streams::new(dir.path().to_path_buf());
        (dir, s)
    }

    fn file(dir: &tempfile::TempDir) -> String {
        fs::read_to_string(dir.path().join(FILE)).unwrap_or_default()
    }

    fn log(dir: &tempfile::TempDir) -> Vec<serde_json::Value> {
        fs::read_to_string(dir.path().join(crate::rooms::LINK_LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    fn start(s: &Streams, api: &Fake, visibility: Visibility) -> StreamView {
        s.create("p", PLACE, visibility, true, api, &|| true)
            .unwrap()
    }

    #[test]
    fn create_keeps_the_token_on_this_mac_and_sends_only_its_hash() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        let saved: Vec<serde_json::Value> = serde_json::from_str(&file(&dir)).unwrap();
        let token = saved[0]["token"].as_str().unwrap();
        assert_eq!(token.len(), 64);
        assert_eq!(
            view.url.as_deref(),
            Some(format!("{WEB_APP}/live/{}/{}#t={token}", PLACE.room, view.id).as_str())
        );
        let sent = api.sent.borrow().join("\n");
        assert!(!sent.contains(token), "{sent}");
        assert_eq!(
            sent,
            format!("PUT {} \"anyone\" true {}", view.id, token_hash(token))
        );
        // Nothing of the old design is kept: no key, publish secret, level or sequence.
        let keys: Vec<&String> = saved[0].as_object().unwrap().keys().collect();
        assert_eq!(
            keys,
            [
                "confirmed",
                "ends_at",
                "hide",
                "id",
                "narrow_number",
                "pause_number",
                "paused",
                "pending_visibility",
                "project",
                "relay",
                "room",
                "stopping",
                "token",
                "visibility"
            ]
        );
        assert_eq!(view.state, StreamState::Live);
        assert_eq!(view.ends_at, Some(1_766_793_600_000));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join(FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn the_token_hash_is_the_sha256_of_the_tokens_bytes() {
        // The relay's `tokenHash` over the same 32 bytes.
        assert_eq!(
            token_hash(&"00".repeat(32)),
            "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925"
        );
    }

    #[test]
    fn anyone_with_the_link_always_hides_and_members_never_do() {
        let (_dir, s) = streams();
        let api = Fake::default();
        assert_eq!(
            s.create("p", PLACE, Visibility::Anyone, false, &api, &|| true),
            Err(NEEDS_HIDE.into())
        );
        assert!(api.sent.borrow().is_empty());
        let members = start(&s, &api, Visibility::Members);
        assert!(!members.hide);
        assert!(api.sent.borrow()[0].contains("\"members\" false "));
    }

    #[test]
    fn a_server_refusal_or_a_stop_leaves_nothing_saved_or_sent() {
        let (dir, s) = streams();
        let api = Fake::default();
        *api.refuse.borrow_mut() = Some("refused".into());
        assert_eq!(
            s.create("p", PLACE, Visibility::Anyone, true, &api, &|| true),
            Err("refused".into())
        );
        assert_eq!(file(&dir), "[]");
        assert!(s.list("p").unwrap().is_empty());
        let before = api.sent.borrow().len();
        assert_eq!(
            s.create("p", PLACE, Visibility::Anyone, true, &api, &|| false),
            Err(STREAM_STOPPED.into())
        );
        assert_eq!(api.sent.borrow().len(), before);
    }

    #[test]
    fn stop_deletes_the_token_only_once_the_server_confirms_and_tries_again_after_a_relaunch() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        *api.offline.borrow_mut() = true;
        let left = s.stop("p", &view.id, &api).unwrap().unwrap();
        assert_eq!((left.state, left.url), (StreamState::Stopping, None));
        assert!(file(&dir).contains("\"token\""));
        // Yoke quits and opens again: the stop is still owed.
        let again = Streams::new(dir.path().to_path_buf());
        assert_eq!(
            again.unfinished().unwrap(),
            vec![("p".to_string(), view.id.clone())]
        );
        *api.offline.borrow_mut() = false;
        assert_eq!(again.stop("p", &view.id, &api).unwrap(), None);
        assert_eq!(file(&dir), "[]");
        assert!(again.unfinished().unwrap().is_empty());
    }

    #[test]
    fn a_create_with_no_answer_is_kept_to_be_ended_never_shown_live() {
        let (_dir, s) = streams();
        let api = Fake::default();
        *api.unsure.borrow_mut() = true;
        assert!(s
            .create("p", PLACE, Visibility::Anyone, true, &api, &|| true)
            .is_err());
        let listed = s.list("p").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].state, StreamState::Stopping);
        assert_eq!(s.unfinished().unwrap().len(), 1);
    }

    #[test]
    fn a_stream_an_earlier_yoke_saved_with_a_key_is_only_ever_ended() {
        let (dir, s) = streams();
        fs::write(
            dir.path().join(FILE),
            r#"[{"id":"0123456789abcdef0123456789abcdef","project":"p","relay":"https://yoke.is","room":"r","key":"K","publish_secret":"S","seq":4,"visibility":"anyone","hide":true,"level":"full","stopping":false,"confirmed":true}]"#,
        )
        .unwrap();
        let listed = s.list("p").unwrap();
        assert_eq!(
            (listed[0].state, listed[0].url.clone()),
            (StreamState::Stopping, None)
        );
        assert_eq!(s.unfinished().unwrap().len(), 1);
    }

    #[test]
    fn the_global_stop_pauses_every_running_stream_and_resume_sets_them_live() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let a = start(&s, &api, Visibility::Anyone);
        let b = start(&s, &api, Visibility::Members);
        let stopping = start(&s, &api, Visibility::Anyone);
        *api.offline.borrow_mut() = true;
        s.stop("p", &stopping.id, &api).unwrap();
        // Offline at the Stop: nothing is saved as paused, and it is still owed.
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(s.pause_pending(true));
        *api.offline.borrow_mut() = false;
        api.sent.borrow_mut().clear();
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        let mut sent = api.sent.borrow().clone();
        sent.sort();
        let mut want = vec![
            format!("PATCH {} paused=true", a.id),
            format!("PATCH {} paused=true", b.id),
        ];
        want.sort();
        assert_eq!(sent, want);
        let states: Vec<StreamState> = s.list("p").unwrap().iter().map(|v| v.state).collect();
        assert_eq!(
            states,
            [
                StreamState::Paused,
                StreamState::Paused,
                StreamState::Stopping
            ]
        );
        assert!(!s.pause_pending(true));
        // Asked again, nothing goes: each is paused already.
        api.sent.borrow_mut().clear();
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.sent.borrow().is_empty());
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert_eq!(api.sent.borrow().len(), 2);
        assert!(api
            .sent
            .borrow()
            .iter()
            .all(|l| l.ends_with("paused=false")));
        let states: Vec<StreamState> = s.list("p").unwrap().iter().map(|v| v.state).collect();
        assert_eq!(
            states,
            [StreamState::Live, StreamState::Live, StreamState::Stopping]
        );
    }

    #[test]
    fn ending_a_project_marks_all_its_streams_at_once_and_each_goes_only_once_the_server_confirms()
    {
        let (dir, s) = streams();
        let api = Fake::default();
        let a = start(&s, &api, Visibility::Anyone);
        let b = start(&s, &api, Visibility::Members);
        let marked = s.end_project("p").unwrap();
        assert_eq!(marked.len(), 2);
        assert!(s
            .list("p")
            .unwrap()
            .iter()
            .all(|v| v.state == StreamState::Stopping));
        *api.offline.borrow_mut() = true;
        assert!(s.try_ends(&marked, |_, _| Ok(&api)));
        *api.offline.borrow_mut() = false;
        assert!(!s.try_ends(&marked, |_, _| Ok(&api)));
        assert_eq!(file(&dir), "[]");
        let deleted: Vec<String> = api
            .sent
            .borrow()
            .iter()
            .filter(|l| l.starts_with("DELETE"))
            .cloned()
            .collect();
        assert!(deleted.contains(&format!("DELETE {}", a.id)));
        assert!(deleted.contains(&format!("DELETE {}", b.id)));
    }

    #[test]
    fn the_first_try_ends_only_what_was_marked_and_says_when_one_is_left() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let one = s
            .create("p", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        let two = s
            .create("p", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        // Another project's stop, waiting on the relay: this close leaves it to the retry.
        let other = s
            .create("q", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        *api.offline.borrow_mut() = true;
        assert!(s.stop("q", &other.id, &api).unwrap().is_some());
        *api.offline.borrow_mut() = false;
        api.sent.borrow_mut().clear();
        let marked = s.end_project("p").unwrap();
        assert!(!s.try_ends(&marked, |_, _| Ok(&api)));
        let mut sent = api.sent.borrow().clone();
        sent.sort();
        let mut want = vec![format!("DELETE {}", one.id), format!("DELETE {}", two.id)];
        want.sort();
        assert_eq!(sent, want);
        assert_eq!(
            s.unfinished().unwrap(),
            vec![("q".to_string(), other.id.clone())]
        );
        // An end the relay doesn't confirm, or one that can't be tried, is left for the retry.
        let three = s
            .create("p", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        let marked = s.end_project("p").unwrap();
        *api.offline.borrow_mut() = true;
        assert!(s.try_ends(&marked, |_, _| Ok(&api)));
        assert!(s.try_ends(&marked, |_, _| Err::<&Fake, _>("signed out".to_string())));
        assert!(s
            .unfinished()
            .unwrap()
            .contains(&("p".to_string(), three.id)));
    }

    #[test]
    fn a_stream_tried_twice_is_ended_and_logged_once() {
        let (dir, s) = streams();
        let api = Fake::default();
        let one = s
            .create("p", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        api.sent.borrow_mut().clear();
        assert_eq!(s.stop("p", &one.id, &api).unwrap(), None);
        assert_eq!(s.stop("p", &one.id, &api).unwrap(), None);
        assert_eq!(api.sent.borrow().len(), 1);
        let stops = log(&dir)
            .into_iter()
            .filter(|l| l["action"] == "stream_stop")
            .count();
        assert_eq!(stops, 1);
    }

    #[test]
    fn a_create_still_waiting_on_the_relay_is_ended_once_it_lands() {
        let (_dir, s) = streams();
        let api = Fake::default();
        *api.unsure.borrow_mut() = true;
        let _ = s.create("p", PLACE, Visibility::Anyone, true, &api, &|| true);
        *api.unsure.borrow_mut() = false;
        let (project, id) = s.end_project("p").unwrap().remove(0);
        assert_eq!(s.stop(&project, &id, &api).unwrap(), None);
        assert!(s.unfinished().unwrap().is_empty());
    }

    #[test]
    fn deleting_a_room_marks_only_the_streams_made_in_it() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let here = start(&s, &api, Visibility::Anyone);
        let other = s
            .create(
                "q",
                Place {
                    relay: PLACE.relay,
                    room: "fedcba9876543210fedcba9876543210",
                },
                Visibility::Anyone,
                true,
                &api,
                &|| true,
            )
            .unwrap();
        assert_eq!(
            s.end_in_room(PLACE.room).unwrap(),
            vec![("p".to_string(), here.id)]
        );
        assert_eq!(s.list("q").unwrap()[0].state, StreamState::Live);
        assert_eq!(s.list("q").unwrap()[0].id, other.id);
    }

    #[test]
    fn widening_needs_a_stream_made_with_hide_and_is_refused_while_stopped() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let anyone = start(&s, &api, Visibility::Anyone);
        s.set_visibility("p", &anyone.id, Visibility::Members, &api, &|| true)
            .unwrap();
        assert_eq!(
            s.set_visibility("p", &anyone.id, Visibility::Anyone, &api, &|| true),
            Err(WIDEN_STOPPED.into())
        );
        s.set_visibility("p", &anyone.id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        let members = start(&s, &api, Visibility::Members);
        assert_eq!(
            s.set_visibility("p", &members.id, Visibility::Anyone, &api, &|| false),
            Err(MEMBERS_ONLY.into())
        );
        let sent = api.sent.borrow();
        assert_eq!(sent[1], format!("PATCH {} \"members\"", anyone.id));
        assert_eq!(sent[2], format!("PATCH {} \"anyone\"", anyone.id));
    }

    #[test]
    fn the_server_says_how_many_watch_at_most_every_30_seconds_and_which_have_ended() {
        let (dir, s) = streams();
        let api = Fake::default();
        let watched = start(&s, &api, Visibility::Anyone);
        let gone = start(&s, &api, Visibility::Members);
        let now = Instant::now();
        assert_eq!(s.due("p", now), std::slice::from_ref(&watched.id));
        *api.listed.borrow_mut() = vec![Listed {
            id: watched.id.clone(),
            viewers: 4,
            state: None,
            visibility: None,
        }];
        s.read_viewers("p", &watched.id, &api, now).unwrap();
        assert!(s.due("p", now + Duration::from_secs(29)).is_empty());
        assert_eq!(s.due("p", now + Duration::from_secs(30)).len(), 1);
        let listed = s.list("p").unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (listed[0].id.clone(), listed[0].viewers),
            (watched.id, Some(4))
        );
        // The one the server no longer serves is gone from this Mac, token and all, and logged.
        assert!(!file(&dir).contains(&gone.id));
        let last = log(&dir).pop().unwrap();
        assert_eq!(
            (last["action"].as_str(), last["stream"].as_str()),
            (Some("stream_ended"), Some(gone.id.as_str()))
        );
        // Its end, December 27, 2025, has passed: the project says it ran its course.
        assert_eq!(
            s.ended("p"),
            Some(Ended {
                project: "p".into(),
                reached_end: true
            })
        );
    }

    #[test]
    fn a_stream_the_server_ended_stays_ended_until_dismissed_or_another_starts() {
        let (dir, s) = streams();
        let api = Fake::default();
        // Ends in 2286: the server ended it sooner, as when its room was deleted.
        *api.ends_at.borrow_mut() = Some(9_999_999_999_999);
        let first = start(&s, &api, Visibility::Anyone);
        assert_eq!(s.ended("p"), None);
        s.read_viewers("p", &first.id, &api, Instant::now())
            .unwrap();
        assert!(s.list("p").unwrap().is_empty());
        let ended = Some(Ended {
            project: "p".into(),
            reached_end: false,
        });
        assert_eq!(s.ended("p"), ended);
        assert_eq!(s.ended("other"), None);
        // Kept on disk for the next launch, with nothing of the stream in it.
        let again = Streams::new(dir.path().to_path_buf());
        assert_eq!(again.ended("p"), ended);
        let kept = fs::read_to_string(dir.path().join(ENDED_FILE)).unwrap();
        assert!(!kept.contains(&first.id), "{kept}");
        assert!(!kept.contains("#t="), "{kept}");
        s.dismiss_ended("p").unwrap();
        assert_eq!(s.ended("p"), None);

        let second = start(&s, &api, Visibility::Anyone);
        s.read_viewers("p", &second.id, &api, Instant::now() + READ_EVERY)
            .unwrap();
        assert!(s.ended("p").is_some());
        start(&s, &api, Visibility::Anyone);
        assert_eq!(s.ended("p"), None);
    }

    #[test]
    fn a_stream_the_host_stops_is_not_said_to_have_ended_by_itself() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let live = start(&s, &api, Visibility::Anyone);
        assert_eq!(s.stop("p", &live.id, &api).unwrap(), None);
        assert_eq!(s.ended("p"), None);
    }

    /// Answers like `Fake`, but the person does something once the server has made its list, before
    /// it arrives.
    struct Racing<'a> {
        api: &'a Fake,
        meanwhile: &'a dyn Fn(),
    }

    impl StreamApi for Racing<'_> {
        fn create_stream(
            &self,
            id: &str,
            v: Visibility,
            hide: bool,
            hash: &str,
        ) -> Result<Created, CreateError> {
            self.api.create_stream(id, v, hide, hash)
        }
        fn set_stream_visibility(
            &self,
            id: &str,
            v: Visibility,
            undoes: Option<u64>,
        ) -> Result<Answer, String> {
            self.api.set_stream_visibility(id, v, undoes)
        }
        fn set_stream_paused(
            &self,
            id: &str,
            paused: bool,
            undoes: Option<u64>,
        ) -> Result<Answer, String> {
            self.api.set_stream_paused(id, paused, undoes)
        }
        fn end_stream(&self, id: &str) -> Result<(), String> {
            self.api.end_stream(id)
        }
        fn list_streams(&self) -> Result<Vec<Listed>, String> {
            let listed = self.api.list_streams();
            (self.meanwhile)();
            listed
        }
    }

    #[test]
    fn a_stream_started_while_the_viewers_are_read_is_kept() {
        let (dir, s) = streams();
        let api = Fake::default();
        let first = start(&s, &api, Visibility::Anyone);
        *api.listed.borrow_mut() = vec![Listed {
            id: first.id.clone(),
            viewers: 1,
            state: None,
            visibility: None,
        }];
        let made = RefCell::new(None);
        let racing = Racing {
            api: &api,
            meanwhile: &|| *made.borrow_mut() = Some(start(&s, &api, Visibility::Anyone)),
        };
        s.read_viewers("p", &first.id, &racing, Instant::now())
            .unwrap();
        let second = made.borrow().clone().unwrap();
        let ids: Vec<String> = s.list("p").unwrap().into_iter().map(|v| v.id).collect();
        assert_eq!(ids, [first.id, second.id.clone()]);
        assert!(file(&dir).contains(&second.id));
        assert!(log(&dir).iter().all(|l| l["action"] != "stream_ended"));
    }

    #[test]
    fn a_stream_of_the_project_in_another_room_isnt_taken_for_ended() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let here = start(&s, &api, Visibility::Anyone);
        let elsewhere = s
            .create(
                "p",
                Place {
                    relay: PLACE.relay,
                    room: "fedcba9876543210fedcba9876543210",
                },
                Visibility::Anyone,
                true,
                &api,
                &|| true,
            )
            .unwrap();
        *api.listed.borrow_mut() = vec![Listed {
            id: here.id.clone(),
            viewers: 0,
            state: None,
            visibility: None,
        }];
        s.read_viewers("p", &here.id, &api, Instant::now()).unwrap();
        assert_eq!(s.list("p").unwrap().len(), 2, "{}", elsewhere.id);
    }

    #[test]
    fn each_room_the_projects_streams_are_in_is_read() {
        let (dir, s) = streams();
        let (here, there) = (Fake::default(), Fake::default());
        let first = start(&s, &here, Visibility::Anyone);
        let place = || Place {
            relay: PLACE.relay,
            room: "fedcba9876543210fedcba9876543210",
        };
        let other = |hide| {
            s.create("p", place(), Visibility::Members, hide, &there, &|| true)
                .unwrap()
        };
        let (kept, gone) = (other(true), other(false));
        *there.listed.borrow_mut() = vec![Listed {
            id: kept.id.clone(),
            viewers: 3,
            state: None,
            visibility: None,
        }];
        let api_for = |id: &str| Ok(if id == first.id { &here } else { &there });
        let now = Instant::now();
        s.read_due("p", now, &|| true, api_for);
        assert!(there.sent.borrow().iter().all(|l| l != "GET"));
        // The first room can't be read: the second one still is, once.
        *here.offline.borrow_mut() = true;
        s.read_due("p", now, &|| false, api_for);
        let asked = there.sent.borrow().iter().filter(|l| *l == "GET").count();
        assert_eq!(asked, 1);
        let listed: Vec<_> = s.list("p").unwrap();
        let counts: Vec<_> = listed.iter().map(|v| (&v.id, v.viewers)).collect();
        assert_eq!(counts, [(&first.id, None), (&kept.id, Some(3))]);
        let last = log(&dir).pop().unwrap();
        assert_eq!(
            (last["action"].as_str(), last["stream"].as_str()),
            (Some("stream_ended"), Some(gone.id.as_str()))
        );
    }

    #[test]
    fn a_pause_follows_whether_everything_is_stopped_when_it_runs_not_when_it_was_asked() {
        let (_dir, s) = streams();
        let api = Fake::default();
        start(&s, &api, Visibility::Anyone);
        let stopped = std::cell::Cell::new(true);
        // Read with the lock held, so whichever of a Stop and a Resume takes it last reads the
        // flag after both changed it.
        let read_locked = std::cell::Cell::new(None);
        let reader = || {
            read_locked.set(Some(s.operations.try_lock().is_err()));
            stopped.get()
        };
        assert!(!s.sync_paused(&reader, |_, _| Ok(&api)));
        assert_eq!(read_locked.get(), Some(true));
        assert!(!s.sync_paused(&|| stopped.get(), |_, _| Ok(&api)));
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Paused);
        stopped.set(false);
        assert!(!s.sync_paused(&|| stopped.get(), |_, _| Ok(&api)));
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Live);
    }

    #[test]
    fn a_stop_after_a_resume_whose_answer_was_lost_still_pauses_the_stream() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        *api.lost.borrow_mut() = true;
        assert!(s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&view.id]);
        let (shown, owed) = (s.list("p").unwrap()[0].state, s.pause_pending(true));
        // Stop, before any retry got an answer.
        *api.lost.borrow_mut() = false;
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&view.id], "live through the Stop");
        // The server might have been serving it, so it didn't read as paused.
        assert_eq!((shown, owed), (StreamState::Live, true));
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Paused);
        assert!(!s.pause_pending(true));
    }

    #[test]
    fn a_resume_after_a_stop_whose_answer_was_lost_still_sets_the_stream_live() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        *api.lost.borrow_mut() = true;
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&view.id]);
        *api.lost.borrow_mut() = false;
        assert!(s.pause_pending(false));
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&view.id], "paused after Resume");
        assert!(!s.pause_pending(false));
    }

    #[test]
    fn a_resume_yoke_quit_in_the_middle_of_is_asked_again_at_the_next_stop() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        *api.reads.borrow_mut() = Some(dir.path().join(FILE));
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        // Yoke quits with the server asked and nothing saved after, then opens while stopped.
        fs::write(dir.path().join(FILE), &*api.read.borrow()).unwrap();
        let again = Streams::new(dir.path().to_path_buf());
        assert!(again.pause_pending(true));
        assert!(!again.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&view.id], "live through the Stop");
    }

    #[test]
    fn a_resume_that_arrives_after_a_newer_stop_doesnt_set_the_stream_live() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        // Resume times out here, still on its way. Then Stop, which the server confirms.
        *api.hold.borrow_mut() = true;
        assert!(s.sync_paused(&|| false, |_, _| Ok(&api)));
        *api.hold.borrow_mut() = false;
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert_eq!(api.release(), [Answer::Late]);
        assert!(api.paused.borrow()[&view.id], "live through the Stop");
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Live);
    }

    #[test]
    fn a_resume_never_undoes_another_macs_pause_until_this_mac_has_paused_too() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&view.id, true, None).unwrap();
        // Refused, so it isn't sent again and again, and it shows as the server has it.
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!s.pause_pending(false));
        assert!(api.paused.borrow()[&view.id]);
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!((shown.state, shown.held), (StreamState::Paused, true));
        // A Stop here, then Resume, sets it live.
        assert!(s.pause_pending(true));
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(!s.list("p").unwrap()[0].held);
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&view.id]);
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Live);
    }

    #[test]
    fn a_mac_whose_file_was_restored_can_resume_and_widen_after_its_own_pause_and_narrowing() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        let old = file(&dir);
        for _ in 0..3 {
            s.sync_paused(&|| true, |_, _| Ok(&api));
            s.sync_paused(&|| false, |_, _| Ok(&api));
        }
        s.set_visibility("p", &id, Visibility::Members, &api, &|| false)
            .unwrap();
        fs::write(dir.path().join(FILE), old).unwrap();
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&id]);
        for v in [Visibility::Members, Visibility::Anyone] {
            s.set_visibility("p", &id, v, &api, &|| false).unwrap();
            assert_eq!(api.visibility.borrow()[&id], v);
        }
    }

    #[test]
    fn a_pause_and_a_narrowing_that_land_after_a_newer_resume_and_widening_show_as_the_server_has_them(
    ) {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        *api.hold.borrow_mut() = true;
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(s
            .set_visibility("p", &id, Visibility::Members, &api, &|| false)
            .is_err());
        *api.hold.borrow_mut() = false;
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        let shown = || {
            let v = s.list("p").unwrap().remove(0);
            (v.state, v.held, v.visibility)
        };
        assert_eq!(shown(), (StreamState::Live, false, Visibility::Anyone));
        api.release();
        api.lists(&id);
        // Also when this Mac can't save what the server said.
        saves(&dir, false);
        assert_eq!(
            s.read_viewers("p", &id, &api, Instant::now()),
            Err("Yoke couldn't save this live stream on this Mac.".into())
        );
        assert_eq!(shown(), (StreamState::Paused, true, Visibility::Members));
        saves(&dir, true);
        s.read_viewers("p", &id, &api, Instant::now()).unwrap();
        assert_eq!(shown(), (StreamState::Paused, true, Visibility::Members));
        // Each can be undone from here.
        s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        s.sync_paused(&|| true, |_, _| Ok(&api));
        s.sync_paused(&|| false, |_, _| Ok(&api));
        assert_eq!(shown(), (StreamState::Live, false, Visibility::Anyone));
        assert_eq!(api.visibility.borrow()[&id], Visibility::Anyone);
        assert!(!api.paused.borrow()[&id]);
    }

    #[test]
    fn a_change_made_and_undone_while_the_list_is_read_shows_as_it_is_not_as_the_list_was() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        s.sync_paused(&|| true, |_, _| Ok(&api));
        s.set_visibility("p", &id, Visibility::Members, &api, &|| true)
            .unwrap();
        // The list says paused and members only. Both are undone before it arrives.
        api.lists(&id);
        let racing = Racing {
            api: &api,
            meanwhile: &|| {
                assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
                s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
                    .unwrap();
            },
        };
        s.read_viewers("p", &id, &racing, Instant::now()).unwrap();
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!(
            (shown.state, shown.held, shown.visibility),
            (StreamState::Live, false, Visibility::Anyone)
        );
    }

    #[test]
    fn a_stop_pressed_while_a_resume_or_a_widening_asks_the_server_wins() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        // A pass since launch has checked the file.
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        // The answers to a pause and a narrowing are lost, so each is asked once more first.
        *api.lost.borrow_mut() = true;
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(s
            .set_visibility("p", &id, Visibility::Members, &api, &|| true)
            .is_err());
        *api.lost.borrow_mut() = false;
        let asked = std::cell::Cell::new(0);
        let stop_pressed_after_the_first_look = || {
            asked.set(asked.get() + 1);
            asked.get() > 1
        };
        assert!(s.sync_paused(&stop_pressed_after_the_first_look, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&id], "live through the Stop");
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Paused);
        assert!(!s.pause_pending(true));
        asked.set(0);
        assert_eq!(
            s.set_visibility(
                "p",
                &id,
                Visibility::Anyone,
                &api,
                &stop_pressed_after_the_first_look
            ),
            Err(WIDEN_STOPPED.into())
        );
        assert_eq!(api.visibility.borrow()[&id], Visibility::Members);
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!(shown.visibility, Visibility::Members);
        assert!(!shown.visibility_unconfirmed);
        // While stopped, the Mac doesn't renew its sign-in for what it won't send.
        assert_eq!(*api.sign_ins.borrow(), 0);
        // Resumed, both go through.
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        assert!(!api.paused.borrow()[&id]);
        assert_eq!(api.visibility.borrow()[&id], Visibility::Anyone);
    }

    #[test]
    fn a_stream_a_stopped_resume_never_reached_still_reads_as_paused() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let first = start(&s, &api, Visibility::Anyone).id;
        let second = start(&s, &api, Visibility::Anyone).id;
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        // Stop is pressed once the first is live, before the second is asked.
        let looks = std::cell::Cell::new(0);
        let stopped = || {
            looks.set(looks.get() + 1);
            looks.get() > 3
        };
        assert!(s.sync_paused(&stopped, |_, _| Ok(&api)));
        let states: Vec<StreamState> = s.list("p").unwrap().iter().map(|v| v.state).collect();
        assert_eq!(states, [StreamState::Live, StreamState::Paused]);
        assert!(!api.paused.borrow()[&first]);
        assert!(api.paused.borrow()[&second], "live through the Stop");
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&first], "live through the Stop");
    }

    #[test]
    fn a_stop_pressed_while_the_sign_in_is_renewed_wins() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        s.set_visibility("p", &id, Visibility::Members, &api, &|| true)
            .unwrap();
        *api.stop_at_sign_in.borrow_mut() = true;
        // As the app asks: through the check that the server is one it trusts.
        let trusted = IfTrusted(Some(&api));
        let stopped = || *api.stopped.borrow();
        assert!(s.sync_paused(&stopped, |_, _| Ok(&trusted)));
        assert!(api.paused.borrow()[&id], "live through the Stop");
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Paused);
        *api.stopped.borrow_mut() = false;
        assert_eq!(
            s.set_visibility("p", &id, Visibility::Anyone, &trusted, &stopped),
            Err(WIDEN_STOPPED.into())
        );
        assert_eq!(api.visibility.borrow()[&id], Visibility::Members);
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!(shown.visibility, Visibility::Members);
        assert!(!shown.visibility_unconfirmed);
    }

    #[test]
    fn a_resume_and_a_widening_with_no_sign_in_send_nothing_and_show_what_the_server_holds() {
        // Also after the answers to the pause and the narrowing were lost.
        for lost in [false, true] {
            let (_dir, s) = streams();
            let api = Fake::default();
            let id = start(&s, &api, Visibility::Anyone).id;
            *api.lost.borrow_mut() = lost;
            assert_eq!(s.sync_paused(&|| true, |_, _| Ok(&api)), lost);
            let narrowed = s.set_visibility("p", &id, Visibility::Members, &api, &|| true);
            assert_eq!(narrowed.is_err(), lost);
            *api.lost.borrow_mut() = false;
            *api.sign_in_fails.borrow_mut() = true;
            assert!(s.sync_paused(&|| false, |_, _| Ok(&api)));
            assert_eq!(
                s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false),
                Err("signed out".into())
            );
            assert!(api
                .sent
                .borrow()
                .iter()
                .all(|l| !l.ends_with("paused=false") && !l.ends_with("\"anyone\"")));
            let shown = s.list("p").unwrap().remove(0);
            assert_eq!(
                (shown.state, shown.visibility, shown.visibility_unconfirmed),
                (StreamState::Paused, Visibility::Members, false)
            );
            // Signed in again, the Resume is still owed and both go through.
            assert!(s.pause_pending(false));
            *api.sign_in_fails.borrow_mut() = false;
            assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
            s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
                .unwrap();
            assert!(!api.paused.borrow()[&id]);
            assert_eq!(api.visibility.borrow()[&id], Visibility::Anyone);
        }
    }

    #[test]
    fn a_widening_never_undoes_a_newer_narrowing_and_says_so() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        s.set_visibility("p", &id, Visibility::Members, &api, &|| false)
            .unwrap();
        api.set_stream_visibility(&id, Visibility::Members, None)
            .unwrap();
        assert_eq!(
            s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false),
            Err(NARROWED_SINCE.into())
        );
        assert_eq!(api.visibility.borrow()[&id], Visibility::Members);
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!(shown.visibility, Visibility::Members);
        assert!(!shown.visibility_unconfirmed);
        s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        assert_eq!(api.visibility.borrow()[&id], Visibility::Anyone);
    }

    #[test]
    fn a_stream_whose_server_cant_be_asked_stays_as_it_was() {
        let (_dir, s) = streams();
        let api = Fake::default();
        start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(s.sync_paused(&|| false, |_, _| Err::<&Fake, _>("signed out".to_string())));
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Paused);
    }

    #[test]
    fn who_can_watch_is_sent_again_after_a_change_whose_answer_was_lost() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        s.set_visibility("p", &id, Visibility::Members, &api, &|| false)
            .unwrap();
        *api.lost.borrow_mut() = true;
        assert!(s
            .set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .is_err());
        assert_eq!(api.visibility.borrow()[&id], Visibility::Anyone);
        assert!(s.list("p").unwrap()[0].visibility_unconfirmed);
        *api.lost.borrow_mut() = false;
        // Back to members, also while everything is stopped: it only ends exposure.
        s.set_visibility("p", &id, Visibility::Members, &api, &|| true)
            .unwrap();
        assert_eq!(api.visibility.borrow()[&id], Visibility::Members);
        assert!(!s.list("p").unwrap()[0].visibility_unconfirmed);
        assert_eq!(
            log(&dir).pop().unwrap()["undo"],
            "set it back to anyone with the link"
        );
        // Narrowed with the answer lost: anyone again may widen it, so not while stopped.
        s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        *api.lost.borrow_mut() = true;
        assert!(s
            .set_visibility("p", &id, Visibility::Members, &api, &|| true)
            .is_err());
        *api.lost.borrow_mut() = false;
        assert_eq!(
            s.set_visibility("p", &id, Visibility::Anyone, &api, &|| true),
            Err(WIDEN_STOPPED.into())
        );
        // The same when that try's answer was lost too: the narrowing may be what the server holds.
        *api.lost.borrow_mut() = true;
        assert!(s
            .set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .is_err());
        *api.lost.borrow_mut() = false;
        // Both narrowings are logged: the one chosen, and the one that try made first.
        let lines = log(&dir);
        let last: Vec<_> = lines[lines.len() - 3..]
            .iter()
            .map(|l| (l["action"].as_str(), l["visibility"].as_str()))
            .collect();
        assert_eq!(
            last,
            [
                (Some("stream_visibility"), Some("anyone")),
                (Some("stream_visibility_unconfirmed"), Some("members")),
                (Some("stream_visibility_unconfirmed"), Some("members")),
            ]
        );
        assert_eq!(
            s.set_visibility("p", &id, Visibility::Anyone, &api, &|| true),
            Err(WIDEN_STOPPED.into())
        );
        s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        assert_eq!(
            log(&dir).pop().unwrap()["undo"],
            "set it back to project members"
        );
    }

    /// Makes every save of the streams fail, as on a full disk, or work again. Lines still go in
    /// an action log that exists.
    fn saves(dir: &tempfile::TempDir, work: bool) {
        use std::os::unix::fs::PermissionsExt;
        let mode = if work { 0o700 } else { 0o500 };
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn a_pause_goes_out_when_it_cant_be_saved_and_the_next_resume_still_undoes_it() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        saves(&dir, false);
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&id], "live through the Stop");
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Paused);
        // A resume waits for a save that works, and stays owed.
        assert!(s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&id], "set live with nothing saved");
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Paused);
        assert!(s.pause_pending(false));
        saves(&dir, true);
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&id], "paused after Resume");
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Live);
    }

    #[test]
    fn a_pause_that_couldnt_be_saved_is_saved_by_the_retry_without_asking_again() {
        let (dir, s) = streams();
        let api = Fake::default();
        start(&s, &api, Visibility::Anyone);
        saves(&dir, false);
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)));
        let asked = api.sent.borrow().len();
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)), "still unsaved");
        saves(&dir, true);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert_eq!(api.sent.borrow().len(), asked);
        let again = Streams::new(dir.path().to_path_buf());
        assert_eq!(again.list("p").unwrap()[0].state, StreamState::Paused);
    }

    #[test]
    fn a_narrowing_goes_out_when_it_cant_be_saved_and_a_widening_waits() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        let shown = || {
            let v = s.list("p").unwrap().remove(0);
            (v.visibility, v.visibility_unconfirmed)
        };
        saves(&dir, false);
        assert_eq!(
            s.set_visibility("p", &id, Visibility::Members, &api, &|| false),
            Err("Yoke couldn't save this live stream on this Mac.".into())
        );
        assert_eq!(api.visibility.borrow()[&id], Visibility::Members);
        assert_eq!(shown(), (Visibility::Members, false));
        let last = log(&dir).pop().unwrap();
        assert_eq!(
            (last["action"].as_str(), last["visibility"].as_str()),
            (Some("stream_visibility"), Some("members"))
        );
        let asked = api.sent.borrow().len();
        assert_eq!(
            s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false),
            Err("Yoke couldn't save this live stream on this Mac.".into())
        );
        assert_eq!(api.sent.borrow().len(), asked, "widened with nothing saved");
        assert_eq!(shown(), (Visibility::Members, false));
        // Reading what the server holds saves it too.
        saves(&dir, true);
        api.lists(&id);
        s.read_viewers("p", &id, &api, Instant::now()).unwrap();
        let again = Streams::new(dir.path().to_path_buf());
        assert_eq!(again.list("p").unwrap()[0].visibility, Visibility::Members);
    }

    #[test]
    fn a_narrowing_neither_saved_nor_answered_reads_as_unconfirmed_and_can_be_undone() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        saves(&dir, false);
        *api.lost.borrow_mut() = true;
        assert_eq!(
            s.set_visibility("p", &id, Visibility::Members, &api, &|| false),
            Err("no answer".into())
        );
        assert_eq!(api.visibility.borrow()[&id], Visibility::Members);
        assert!(s.list("p").unwrap()[0].visibility_unconfirmed);
        *api.lost.borrow_mut() = false;
        saves(&dir, true);
        s.set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .unwrap();
        assert_eq!(api.visibility.borrow()[&id], Visibility::Anyone);
    }

    #[test]
    fn a_change_of_who_can_watch_with_no_answer_is_logged_as_unconfirmed() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        *api.lost.borrow_mut() = true;
        assert!(s
            .set_visibility("p", &id, Visibility::Members, &api, &|| false)
            .is_err());
        *api.lost.borrow_mut() = false;
        s.set_visibility("p", &id, Visibility::Members, &api, &|| false)
            .unwrap();
        *api.lost.borrow_mut() = true;
        assert!(s
            .set_visibility("p", &id, Visibility::Anyone, &api, &|| false)
            .is_err());
        // Refused here, so the server was never asked: no line.
        assert!(s
            .set_visibility("p", &id, Visibility::Anyone, &api, &|| true)
            .is_err());
        s.stop("p", &id, &api).unwrap();
        let lines = log(&dir);
        let got: Vec<_> = lines
            .iter()
            .map(|l| {
                (
                    l["action"].as_str().unwrap(),
                    l["visibility"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("stream_start", "anyone"),
                ("stream_visibility_unconfirmed", "members"),
                ("stream_visibility", "members"),
                ("stream_visibility_unconfirmed", "anyone"),
                ("stream_stop", "members"),
            ]
        );
        assert_eq!(
            lines[1]["undo"],
            "choose who can watch again, or stop the stream"
        );
    }

    #[test]
    fn a_stream_the_server_ended_by_itself_is_dropped_at_the_next_pause_not_asked_forever() {
        let (dir, s) = streams();
        let api = Fake::default();
        let gone = start(&s, &api, Visibility::Anyone);
        let kept = start(&s, &api, Visibility::Anyone);
        api.gone.borrow_mut().push(gone.id.clone());
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        let ids: Vec<String> = s.list("p").unwrap().into_iter().map(|v| v.id).collect();
        assert_eq!(ids, [kept.id]);
        assert!(!file(&dir).contains(&gone.id));
        assert!(!s.pause_pending(true));
        let last = log(&dir).pop().unwrap();
        assert_eq!(
            (last["action"].as_str(), last["stream"].as_str()),
            (Some("stream_ended"), Some(gone.id.as_str()))
        );
        assert_eq!(
            s.ended("p"),
            Some(Ended {
                project: "p".into(),
                reached_end: true
            })
        );
    }

    #[test]
    fn a_retry_with_the_apps_lookup_never_waits_on_its_own_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_path_buf();
        let (done, waited) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let s = Streams::new(path);
            let api = Fake::default();
            let live = start(&s, &api, Visibility::Anyone);
            let owed = start(&s, &api, Visibility::Anyone);
            *api.offline.borrow_mut() = true;
            s.stop("p", &owed.id, &api).unwrap();
            *api.offline.borrow_mut() = false;
            // As the app does: the room's address is all it needs, and reading the stream list
            // here, outside the pause's lock, must not wait on it.
            let api_at = |relay: &str, room: &str| {
                assert_eq!((relay, room), (PLACE.relay, PLACE.room));
                Ok(&api)
            };
            let left = s.retry_once(&|| true, api_at);
            done.send((left, live.id, s.list("p").unwrap())).unwrap();
        });
        let (left, live, listed) = waited
            .recv_timeout(Duration::from_secs(10))
            .expect("retry_once waited on its own lock");
        assert!(!left);
        assert_eq!(listed.len(), 1);
        assert_eq!(
            (listed[0].id.clone(), listed[0].state),
            (live, StreamState::Paused)
        );
    }

    #[test]
    fn an_owed_stop_is_tried_while_everything_is_stopped_so_no_stream_stays_live() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        *api.offline.borrow_mut() = true;
        s.stop("p", &view.id, &api).unwrap();
        *api.offline.borrow_mut() = false;
        api.sent.borrow_mut().clear();
        assert!(!s.retry_once(&|| true, |_, _| Ok(&api)));
        assert_eq!(*api.sent.borrow(), [format!("DELETE {}", view.id)]);
        assert_eq!(file(&dir), "[]");
    }

    #[test]
    fn start_visibility_and_stop_go_in_the_action_log_with_their_undo() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        s.set_visibility("p", &view.id, Visibility::Members, &api, &|| false)
            .unwrap();
        s.stop("p", &view.id, &api).unwrap();
        let lines = log(&dir);
        let got: Vec<_> = lines
            .iter()
            .map(|l| {
                (
                    l["action"].as_str().unwrap(),
                    l["visibility"].as_str().unwrap(),
                    l["hide"].as_bool().unwrap(),
                    l["undo"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                ("stream_start", "anyone", true, "stop the stream"),
                (
                    "stream_visibility",
                    "members",
                    true,
                    "set it back to anyone with the link"
                ),
                (
                    "stream_stop",
                    "members",
                    true,
                    "start a new stream, with a new link; the old one stays ended"
                ),
            ]
        );
        assert!(lines
            .iter()
            .all(|l| l["stream"] == view.id.as_str() && l["project"] == "p"));
        let text = fs::read_to_string(dir.path().join(crate::rooms::LINK_LOG)).unwrap();
        assert!(!text.contains("#t=") && !text.contains("token"));
    }

    #[test]
    fn a_relay_other_than_yokes_own_goes_in_the_fragment() {
        let url = link("https://relay-staging.yoke.is/", "r", "s", "TOKEN");
        assert_eq!(
            url,
            format!("{WEB_APP}/live/r/s#t=TOKEN&relay=https://relay-staging.yoke.is")
        );
    }

    #[test]
    fn a_stream_another_pause_holds_is_set_live_from_its_dialog_but_not_while_stopped() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&view.id, true, None).unwrap();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(s.list("p").unwrap()[0].held);
        let refused = s.set_live("p", &view.id, &api, &|| true).unwrap_err();
        assert_eq!(
            refused,
            "Everything is stopped. Resume to set this live stream live."
        );
        assert!(api.paused.borrow()[&view.id]);
        let shown = s.set_live("p", &view.id, &api, &|| false).unwrap();
        assert_eq!((shown.state, shown.held), (StreamState::Live, false));
        assert!(!api.paused.borrow()[&view.id]);
        assert!(!s.pause_pending(false));
        let logged = log(&dir).pop().unwrap();
        assert_eq!(
            (&logged["action"], &logged["undo"]),
            (&"stream_live".into(), &"stop everything to pause it".into())
        );
        // A Stop after it pauses it as any other.
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&view.id]);
    }

    #[test]
    fn set_live_asks_nothing_of_a_server_this_app_doesnt_trust_and_changes_nothing() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&view.id, true, None).unwrap();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        let (before, logged) = (file(&dir), log(&dir).len());
        let refused = s
            .set_live("p", &view.id, &IfTrusted(None::<&Fake>), &|| false)
            .unwrap_err();
        assert_eq!(
            refused,
            "This live stream is on a server Yoke doesn't use. Stop it to forget it on this Mac."
        );
        assert_eq!((file(&dir), log(&dir).len()), (before, logged));
        assert!(s.list("p").unwrap()[0].held);
    }

    #[test]
    fn a_file_restored_from_a_backup_made_while_stopped_is_paused_again_at_a_launch_while_stopped()
    {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        let backup = file(&dir);
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&view.id]);
        // The backup comes back, and Yoke opens while stopped.
        fs::write(dir.path().join(FILE), backup).unwrap();
        let again = Streams::new(dir.path().to_path_buf());
        assert!(again.pause_pending(true));
        assert!(!again.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&view.id], "live through the Stop");
        // Once is enough.
        let sent = api.sent.borrow().len();
        assert!(!again.pause_pending(true));
        assert!(!again.sync_paused(&|| true, |_, _| Ok(&api)));
        assert_eq!(api.sent.borrow().len(), sent);
    }

    #[test]
    fn a_widening_whose_first_narrowing_fails_leaves_who_can_watch_as_it_was() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        let set = |v| s.set_visibility("p", &view.id, v, &api, &|| false);
        set(Visibility::Members).unwrap();
        // Another Mac narrows it since, so this Mac's widening is refused and it has no number.
        api.set_stream_visibility(&view.id, Visibility::Members, None)
            .unwrap();
        assert!(set(Visibility::Anyone).is_err());
        *api.offline.borrow_mut() = true;
        let set = set(Visibility::Anyone);
        assert!(set.is_err());
        assert_eq!(
            *api.sent.borrow().last().unwrap(),
            format!("PATCH {} \"members\"", view.id)
        );
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!(
            (shown.visibility, shown.visibility_unconfirmed),
            (Visibility::Members, false)
        );
    }

    #[test]
    fn a_held_stream_still_reads_as_paused_while_a_stops_pause_cant_get_through() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&view.id, true, None).unwrap();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        *api.offline.borrow_mut() = true;
        assert!(s.sync_paused(&|| true, |_, _| Ok(&api)));
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!((shown.state, shown.held), (StreamState::Paused, true));
        // The pause is still owed, and Resume alone still doesn't set it live.
        assert!(s.pause_pending(true));
        *api.offline.borrow_mut() = false;
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&view.id]);
    }

    #[test]
    fn a_change_that_finds_the_stream_ended_drops_it_and_notes_that_it_ended() {
        for set_live in [true, false] {
            let (dir, s) = streams();
            let api = Fake::default();
            let view = start(&s, &api, Visibility::Anyone);
            assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
            api.set_stream_paused(&view.id, true, None).unwrap();
            assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
            api.gone.borrow_mut().push(view.id.clone());
            let answer = if set_live {
                s.set_live("p", &view.id, &api, &|| false)
            } else {
                s.set_visibility("p", &view.id, Visibility::Members, &api, &|| false)
            };
            assert_eq!(answer.unwrap_err(), "That live stream has ended.");
            assert!(s.list("p").unwrap().is_empty(), "it never shows as live");
            assert!(s.ended("p").is_some());
            assert!(!s.pause_pending(false));
            assert_eq!(log(&dir).pop().unwrap()["action"], "stream_ended");
        }
    }

    #[test]
    fn a_stream_found_ended_never_shows_as_live_when_that_cant_be_saved() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        api.gone.borrow_mut().push(id.clone());
        saves(&dir, false);
        let answer = s.set_visibility("p", &id, Visibility::Members, &api, &|| false);
        assert_eq!(answer.unwrap_err(), "That live stream has ended.");
        assert!(s.list("p").unwrap().is_empty());
        assert_eq!(log(&dir).pop().unwrap()["action"], "stream_ended");
        saves(&dir, true);
    }

    #[test]
    fn a_set_live_that_cant_be_saved_is_shown_and_logged_and_isnt_asked_again() {
        let (dir, s) = streams();
        let api = Fake::default();
        let id = start(&s, &api, Visibility::Anyone).id;
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&id, true, None).unwrap();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        // The disk fills once the server has been asked for the pause that Set live undoes.
        let before = api.sent.borrow().len();
        let answer = s.set_live("p", &id, &api, &|| {
            if api.sent.borrow().len() > before {
                saves(&dir, false);
            }
            false
        });
        assert_eq!(
            answer.unwrap_err(),
            "Yoke couldn't save this live stream on this Mac."
        );
        assert!(!api.paused.borrow()[&id], "the server set it live");
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Live);
        assert_eq!(log(&dir).pop().unwrap()["action"], "stream_live");
        assert!(!s.pause_pending(false), "nothing is owed for it");
        // The next pass saves it, and asks the server nothing.
        saves(&dir, true);
        let asked = api.sent.borrow().len();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert_eq!(api.sent.borrow().len(), asked);
        let again = Streams::new(dir.path().to_path_buf());
        assert!(!again.pause_pending(false));
    }

    #[test]
    fn a_set_live_whose_first_pause_cant_get_through_leaves_the_stream_held_and_owes_nothing() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&view.id, true, None).unwrap();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        *api.offline.borrow_mut() = true;
        assert!(s.set_live("p", &view.id, &api, &|| false).is_err());
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!((shown.state, shown.held), (StreamState::Paused, true));
        assert!(
            !s.pause_pending(false),
            "nothing for the retry to set live unasked"
        );
        *api.offline.borrow_mut() = false;
        let shown = s.set_live("p", &view.id, &api, &|| false).unwrap();
        assert_eq!((shown.state, shown.held), (StreamState::Live, false));
    }

    #[test]
    fn a_set_live_whose_answer_is_lost_after_its_pause_is_set_live_by_the_retry() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&view.id, true, None).unwrap();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        *api.lost_live.borrow_mut() = true;
        let lost = s.set_live("p", &view.id, &api, &|| false).unwrap_err();
        assert_eq!(lost, "no answer");
        assert!(!api.paused.borrow()[&view.id], "the server set it live");
        // Its viewers may be getting it again, so it doesn't read as paused.
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Live);
        assert!(s.pause_pending(false), "the retry finishes what was asked");
        *api.lost_live.borrow_mut() = false;
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&view.id]);
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!((shown.state, shown.held), (StreamState::Live, false));
    }

    #[test]
    fn a_stop_pressed_while_set_live_is_asked_keeps_the_stream_paused_until_resume() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        api.set_stream_paused(&view.id, true, None).unwrap();
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        // Stop lands after Set live's own check, while its pause is asked.
        *api.stop_at_pause.borrow_mut() = true;
        let refused = s
            .set_live("p", &view.id, &api, &|| *api.stopped.borrow())
            .unwrap_err();
        assert_eq!(refused, STREAM_STOPPED);
        assert!(api.paused.borrow()[&view.id]);
        // Paused by this Mac now, so the next Resume sets it live.
        let shown = s.list("p").unwrap().remove(0);
        assert_eq!((shown.state, shown.held), (StreamState::Paused, false));
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        assert!(!api.paused.borrow()[&view.id]);
    }

    #[cfg(unix)]
    #[test]
    fn a_launch_while_stopped_whose_pause_and_save_both_fail_asks_again() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, s) = streams();
        let api = Fake::default();
        let view = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        let backup = file(&dir);
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        fs::write(dir.path().join(FILE), backup).unwrap();
        // Yoke opens while stopped, offline, with a folder it can't write.
        let again = Streams::new(dir.path().to_path_buf());
        let mode = |m| fs::set_permissions(dir.path(), fs::Permissions::from_mode(m)).unwrap();
        mode(0o500);
        *api.offline.borrow_mut() = true;
        let left = again.sync_paused(&|| true, |_, _| Ok(&api));
        mode(0o700);
        assert!(left);
        assert!(
            !api.paused.borrow()[&view.id],
            "the pause didn't get through"
        );
        *api.offline.borrow_mut() = false;
        assert!(again.pause_pending(true));
        assert!(!again.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&view.id], "paused once it can be asked");
    }

    #[test]
    fn after_a_launch_while_stopped_a_stream_paused_since_isnt_paused_again_for_another() {
        let (dir, s) = streams();
        let api = Fake::default();
        let first = start(&s, &api, Visibility::Anyone);
        let second = start(&s, &api, Visibility::Anyone);
        assert!(!s.sync_paused(&|| true, |_, _| Ok(&api)));
        let backup = file(&dir);
        assert!(!s.sync_paused(&|| false, |_, _| Ok(&api)));
        fs::write(dir.path().join(FILE), backup).unwrap();
        let again = Streams::new(dir.path().to_path_buf());
        // The second stream's server can't be reached on the first pass, nor any on the next.
        let asked = std::cell::Cell::new(0);
        let reach = |n: usize| {
            asked.set(0);
            again.sync_paused(&|| true, |_, _| {
                asked.set(asked.get() + 1);
                if asked.get() <= n {
                    Ok(&api)
                } else {
                    Err("unreachable".to_string())
                }
            })
        };
        assert!(reach(1));
        assert!(api.paused.borrow()[&first.id]);
        assert!(reach(0));
        assert_eq!(asked.get(), 1, "only the second is asked again");
        assert!(!again.sync_paused(&|| true, |_, _| Ok(&api)));
        assert!(api.paused.borrow()[&second.id]);
    }
}
