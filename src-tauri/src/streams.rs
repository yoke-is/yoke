//! A project's live streams, as the host's Mac keeps them in `streams.json`. Each stream has a key
//! and a publish secret made here: the key travels only in the link's fragment, and the relay gets
//! only the secret's SHA-256, so neither the relay nor anyone signed in as the host elsewhere can
//! read or publish a stream. Starting, widening or narrowing and stopping go in the action log.

use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;
use std::sync::Mutex;

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::item_shares::Visibility;
use crate::redact::Level;
use crate::share_privacy::{Audience, Redaction};

pub const FILE: &str = "streams.json";
/// Where a stream's viewers open it: the web app's live view.
pub const WEB_APP: &str = "https://app.yoke.is";

const LOCAL_READ: &str = "Yoke couldn't read this Mac's live streams.";
const LOCAL_WRITE: &str = "Yoke couldn't save this live stream on this Mac.";
const NO_STREAM: &str = "That live stream has ended.";
pub const STREAM_STOPPED: &str = "Everything is stopped. Resume to start a live stream.";
const NEEDS_HIDE: &str =
    "A live stream anyone with the link can watch always hides sensitive data.";
const MEMBERS_ONLY: &str =
    "This live stream was made for project members. To open it to anyone, start a new one.";
const WIDEN_STOPPED: &str =
    "Everything is stopped. Resume to open this live stream to more people.";

impl<T: StreamApi + ?Sized> StreamApi for &T {
    fn create_stream(
        &self,
        id: &str,
        visibility: Visibility,
        hide: bool,
        level: Level,
        publish_hash: &str,
    ) -> Result<(), CreateError> {
        (**self).create_stream(id, visibility, hide, level, publish_hash)
    }
    fn set_stream_visibility(
        &self,
        id: &str,
        visibility: Visibility,
        publish_secret: Option<&str>,
    ) -> Result<(), String> {
        (**self).set_stream_visibility(id, visibility, publish_secret)
    }
    fn end_stream(&self, id: &str) -> Result<(), String> {
        (**self).end_stream(id)
    }
}

/// Why the relay didn't make a stream: it answered no, or no answer came, so it may have.
#[derive(Debug, PartialEq, Eq)]
pub enum CreateError {
    Refused(String),
    Unsure(String),
}

/// The relay's routes for streams, so tests can stand in for it.
pub trait StreamApi {
    /// Make stream `id`, with only the publish secret's hash.
    fn create_stream(
        &self,
        id: &str,
        visibility: Visibility,
        hide: bool,
        level: Level,
        publish_hash: &str,
    ) -> Result<(), CreateError>;
    /// Change who can open it. Widening needs the publish secret; narrowing doesn't.
    fn set_stream_visibility(
        &self,
        id: &str,
        visibility: Visibility,
        publish_secret: Option<&str>,
    ) -> Result<(), String>;
    /// End it. Ok when the relay says it is ended or never had it.
    fn end_stream(&self, id: &str) -> Result<(), String>;
}

#[derive(Clone, Serialize, Deserialize)]
struct Saved {
    id: String,
    project: String,
    relay: String,
    room: String,
    /// Deleted once the relay confirms the stream ended, never reused.
    key: Option<String>,
    publish_secret: Option<String>,
    /// The number of the last frame published; it keeps rising across restarts.
    seq: u64,
    visibility: Visibility,
    hide: bool,
    /// Fixed when the stream is made: narrowing never lowers it.
    level: String,
    /// Stopped by the host and not yet confirmed: only its end is ever sent again.
    stopping: bool,
    /// False until the relay confirms it made the stream; one left so by a crash is ended.
    #[serde(default)]
    confirmed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StreamState {
    Live,
    Stopping,
}

/// A stream as the window shows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct StreamView {
    pub id: String,
    pub project: String,
    /// The link to copy, while it is live.
    pub url: Option<String>,
    pub visibility: Visibility,
    pub hide: bool,
    pub state: StreamState,
}

impl Saved {
    fn view(&self) -> StreamView {
        let live = !self.stopping && self.confirmed;
        StreamView {
            id: self.id.clone(),
            project: self.project.clone(),
            url: match (&self.key, live) {
                (Some(key), true) => Some(link(&self.relay, &self.room, &self.id, key)),
                _ => None,
            },
            visibility: self.visibility,
            hide: self.hide,
            state: if live {
                StreamState::Live
            } else {
                StreamState::Stopping
            },
        }
    }
}

/// `https://app.yoke.is/live/<room>/<stream>#k=<key>`, naming the relay only when it isn't Yoke's own.
fn link(relay: &str, room: &str, id: &str, key: &str) -> String {
    let relay = relay.trim_end_matches('/');
    let mut url = format!("{WEB_APP}/live/{room}/{id}#k={key}");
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

/// The SHA-256 of the publish secret, as the relay keeps it: over the secret's 32 bytes, in hex.
fn publish_hash(secret: &str) -> String {
    let bytes: Vec<u8> = (0..secret.len())
        .step_by(2)
        .filter_map(|i| u8::from_str_radix(&secret[i..i + 2], 16).ok())
        .collect();
    hex(&Sha256::digest(bytes))
}

fn audience(visibility: Visibility) -> Audience {
    match visibility {
        Visibility::Anyone => Audience::Anyone,
        Visibility::Members => Audience::Members,
    }
}

/// Who it reaches, widest last.
fn width(visibility: Visibility) -> u8 {
    match visibility {
        Visibility::Members => 0,
        Visibility::Anyone => 1,
    }
}

fn level_name(level: Level) -> String {
    level.as_str().into()
}

pub struct Streams {
    dir: PathBuf,
    operations: Mutex<()>,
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
        }
    }

    fn load(&self) -> Result<Vec<Saved>, String> {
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
            .map_err(|_| LOCAL_WRITE.to_string())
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

    /// Start a live stream of `project` for `visibility`. Anyone with the link always gets Hide
    /// sensitive data; members never do. Nothing stays saved when the relay refuses it.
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
        let level = Redaction::for_link(&audience(visibility), hide).level();
        let secret = hex(&random::<32>()?);
        let saved = Saved {
            id: hex(&random::<16>()?),
            project: project.into(),
            relay: place.relay.trim_end_matches('/').into(),
            room: place.room.into(),
            key: Some(B64.encode(random::<32>()?)),
            publish_secret: Some(secret.clone()),
            seq: 0,
            visibility,
            hide,
            level: level_name(level),
            stopping: false,
            confirmed: false,
        };
        // Kept before the relay hears of it, so a crash in between leaves a stream this Mac ends.
        let mut streams = self.load()?;
        streams.push(saved.clone());
        self.save(&streams)?;
        let made = api.create_stream(&saved.id, visibility, hide, level, &publish_hash(&secret));
        let mut streams = self.load()?;
        let Some(at) = streams.iter().position(|s| s.id == saved.id) else {
            return Err(NO_STREAM.into());
        };
        match made {
            Ok(()) => {}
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
        }
        streams[at].confirmed = true;
        self.save(&streams)?;
        self.log(&streams[at], "stream_start", "stop the stream");
        Ok(streams[at].view())
    }

    /// Stop stream `id`. It is marked stopping first, so nothing is published to it again; its key
    /// and secret go only once the relay confirms it ended. Until then it reads as stopping.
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
        // Ending exposure doesn't wait on this Mac's disk: the relay is asked even if the mark fails.
        let marked = if streams[at].stopping {
            Ok(())
        } else {
            streams[at].stopping = true;
            self.save(&streams)
        };
        if api.end_stream(id).is_err() {
            marked?;
            return Ok(Some(streams[at].view()));
        }
        let ended = streams.remove(at);
        self.save(&streams)?;
        self.log(
            &ended,
            "stream_stop",
            "start a new stream, with a new link; the old one stays ended",
        );
        Ok(None)
    }

    /// Mark every stream of `project` to be ended, as when its sharing stops or it is forgotten:
    /// one save, so each is only ever ended from then on, even if Yoke quits first. The ending is
    /// `unfinished`'s and `stop`'s: the key and secret stay until the relay confirms. Gives the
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
    /// True when any is still waiting on the relay, or couldn't be tried.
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

    /// Change who can open stream `id`. Narrowing ends exposure, so it is allowed while everything
    /// is stopped; widening isn't, and never takes a stream made for members to anyone.
    pub fn set_visibility(
        &self,
        project: &str,
        id: &str,
        visibility: Visibility,
        api: &dyn StreamApi,
        stopped: bool,
    ) -> Result<StreamView, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let at = streams
            .iter()
            .position(|s| s.project == project && s.id == id && !s.stopping && s.confirmed)
            .ok_or(NO_STREAM)?;
        let before = streams[at].visibility;
        if before == visibility {
            return Ok(streams[at].view());
        }
        let widens = width(visibility) > width(before);
        let secret = if widens {
            if stopped {
                return Err(WIDEN_STOPPED.into());
            }
            if streams[at].level == Level::None.as_str() || !streams[at].hide {
                return Err(MEMBERS_ONLY.into());
            }
            Some(streams[at].publish_secret.clone().ok_or(NO_STREAM)?)
        } else {
            None
        };
        api.set_stream_visibility(id, visibility, secret.as_deref())?;
        streams[at].visibility = visibility;
        self.save(&streams)?;
        let back = match before {
            Visibility::Anyone => "set it back to anyone with the link",
            Visibility::Members => "set it back to project members",
        };
        self.log(&streams[at], "stream_visibility", back);
        Ok(streams[at].view())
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

    /// The project's streams, live or stopping, from this Mac's file alone.
    pub fn list(&self, project: &str) -> Result<Vec<StreamView>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self
            .load()?
            .iter()
            .filter(|s| s.project == project && (s.confirmed || s.stopping))
            .map(Saved::view)
            .collect())
    }

    /// Streams whose end the relay hasn't confirmed, and ones a crash left unconfirmed, as
    /// (project, id): each is only ever ended.
    pub fn unfinished(&self) -> Result<Vec<(String, String)>, String> {
        let _operation = self.operations.lock().unwrap_or_else(|e| e.into_inner());
        let mut streams = self.load()?;
        let mut changed = false;
        for s in streams.iter_mut().filter(|s| !s.confirmed && !s.stopping) {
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[derive(Default)]
    struct Fake {
        sent: RefCell<Vec<String>>,
        refuse: RefCell<Option<String>>,
        unsure: RefCell<bool>,
        end_fails: RefCell<bool>,
    }

    impl StreamApi for Fake {
        fn create_stream(
            &self,
            id: &str,
            visibility: Visibility,
            hide: bool,
            level: Level,
            publish_hash: &str,
        ) -> Result<(), CreateError> {
            let v = serde_json::to_string(&visibility).unwrap();
            self.sent.borrow_mut().push(format!(
                "PUT {id} {v} {hide} {} {publish_hash}",
                level.as_str()
            ));
            if *self.unsure.borrow() {
                return Err(CreateError::Unsure("no answer".into()));
            }
            match self.refuse.borrow().clone() {
                Some(e) => Err(CreateError::Refused(e)),
                None => Ok(()),
            }
        }
        fn set_stream_visibility(
            &self,
            id: &str,
            visibility: Visibility,
            publish_secret: Option<&str>,
        ) -> Result<(), String> {
            let v = serde_json::to_string(&visibility).unwrap();
            self.sent
                .borrow_mut()
                .push(format!("PATCH {id} {v} {publish_secret:?}"));
            Ok(())
        }
        fn end_stream(&self, id: &str) -> Result<(), String> {
            self.sent.borrow_mut().push(format!("DELETE {id}"));
            if *self.end_fails.borrow() {
                Err("offline".into())
            } else {
                Ok(())
            }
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

    #[test]
    fn create_keeps_the_key_and_secret_on_this_mac_and_sends_only_the_secrets_hash() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = s
            .create("p", PLACE, Visibility::Anyone, true, &api, &|| true)
            .unwrap();
        let saved: Vec<serde_json::Value> = serde_json::from_str(&file(&dir)).unwrap();
        let key = saved[0]["key"].as_str().unwrap();
        let secret = saved[0]["publish_secret"].as_str().unwrap();
        assert_eq!(B64.decode(key).unwrap().len(), 32);
        assert_eq!(secret.len(), 64);
        let url = view.url.clone().unwrap();
        assert_eq!(
            url,
            format!("{WEB_APP}/live/{}/{}#k={key}", PLACE.room, view.id)
        );
        assert!(!url.contains(secret));
        let sent = api.sent.borrow().join("\n");
        assert!(!sent.contains(key) && !sent.contains(secret), "{sent}");
        assert_eq!(
            sent,
            format!(
                "PUT {} \"anyone\" true full {}",
                view.id,
                publish_hash(secret)
            )
        );
        assert_eq!(view.state, StreamState::Live);
        assert_eq!(saved[0]["level"], "full");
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
    fn the_publish_hash_is_the_sha256_of_the_secrets_bytes() {
        // The relay's `publishHash` over the same 32 bytes.
        let secret = "00".repeat(32);
        assert_eq!(
            publish_hash(&secret),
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
        let members = s
            .create("p", PLACE, Visibility::Members, true, &api, &|| true)
            .unwrap();
        assert!(!members.hide);
        assert!(api.sent.borrow()[0].contains("\"members\" false none"));
    }

    #[test]
    fn a_relay_refusal_or_a_stop_leaves_nothing_saved_or_sent() {
        let (dir, s) = streams();
        let api = Fake::default();
        *api.refuse.borrow_mut() = Some("refused".into());
        assert_eq!(
            s.create("p", PLACE, Visibility::Anyone, true, &api, &|| true),
            Err("refused".into())
        );
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&file(&dir)).unwrap(),
            serde_json::json!([])
        );
        assert!(s.list("p").unwrap().is_empty());
        assert!(log(&dir).is_empty());
        let quiet = Fake::default();
        assert_eq!(
            s.create("p", PLACE, Visibility::Anyone, true, &quiet, &|| false),
            Err(STREAM_STOPPED.into())
        );
        assert!(quiet.sent.borrow().is_empty());
    }

    #[test]
    fn stop_deletes_the_key_only_once_the_relay_confirms() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = s
            .create("p", PLACE, Visibility::Anyone, true, &api, &|| true)
            .unwrap();
        *api.end_fails.borrow_mut() = true;
        let pending = s.stop("p", &view.id, &api).unwrap().unwrap();
        assert_eq!(pending.state, StreamState::Stopping);
        assert_eq!(pending.url, None);
        let saved: Vec<serde_json::Value> = serde_json::from_str(&file(&dir)).unwrap();
        assert!(saved[0]["publish_secret"].is_string() && saved[0]["key"].is_string());
        assert_eq!(s.unfinished().unwrap(), vec![("p".into(), view.id.clone())]);
        // Never offered again while it stops.
        assert_eq!(
            s.set_visibility("p", &view.id, Visibility::Members, &api, false),
            Err(NO_STREAM.into())
        );
        *api.end_fails.borrow_mut() = false;
        assert_eq!(s.stop("p", &view.id, &api).unwrap(), None);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&file(&dir)).unwrap(),
            serde_json::json!([])
        );
        assert!(s.list("p").unwrap().is_empty());
        assert!(s.unfinished().unwrap().is_empty());
    }

    #[test]
    fn a_stream_a_crash_left_unconfirmed_is_only_ever_ended() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = s
            .create("p", PLACE, Visibility::Anyone, true, &api, &|| true)
            .unwrap();
        let mut saved: Vec<serde_json::Value> = serde_json::from_str(&file(&dir)).unwrap();
        saved[0]["confirmed"] = false.into();
        fs::write(
            dir.path().join(FILE),
            serde_json::to_string(&saved).unwrap(),
        )
        .unwrap();
        assert!(s.list("p").unwrap().is_empty());
        assert_eq!(s.unfinished().unwrap(), vec![("p".into(), view.id.clone())]);
        assert_eq!(s.list("p").unwrap()[0].state, StreamState::Stopping);
    }

    #[test]
    fn ending_a_project_marks_all_its_streams_at_once_and_each_goes_only_once_the_relay_confirms() {
        let (dir, s) = streams();
        let api = Fake::default();
        let one = s
            .create("p", PLACE, Visibility::Anyone, true, &api, &|| true)
            .unwrap();
        let two = s
            .create("p", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        let other = s
            .create("q", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        assert_eq!(s.end_project("p").unwrap().len(), 2);
        // Marked before any call to the relay: a quit now leaves both for the next launch.
        assert!(api.sent.borrow().iter().all(|c| !c.starts_with("DELETE")));
        let states: Vec<_> = s.list("p").unwrap().into_iter().map(|v| v.state).collect();
        assert_eq!(states, vec![StreamState::Stopping, StreamState::Stopping]);
        let mut left = s.unfinished().unwrap();
        left.sort();
        let mut want = vec![
            ("p".to_string(), one.id.clone()),
            ("p".to_string(), two.id.clone()),
        ];
        want.sort();
        assert_eq!(left, want);
        assert_eq!(s.list("q").unwrap()[0].state, StreamState::Live);
        // The relay confirms the first end and not the second, which keeps its key for the retry.
        assert_eq!(s.stop("p", &one.id, &api).unwrap(), None);
        *api.end_fails.borrow_mut() = true;
        assert!(s.stop("p", &two.id, &api).unwrap().is_some());
        let saved = file(&dir);
        assert!(!saved.contains(&one.id));
        assert!(saved.contains(&two.id));
        assert!(saved.contains(&other.id));
        let stops: Vec<_> = log(&dir)
            .into_iter()
            .filter(|l| l["action"] == "stream_stop")
            .collect();
        assert_eq!(stops.len(), 1);
        assert_eq!(stops[0]["stream"], one.id.as_str());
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
        *api.end_fails.borrow_mut() = true;
        assert!(s.stop("q", &other.id, &api).unwrap().is_some());
        *api.end_fails.borrow_mut() = false;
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
        *api.end_fails.borrow_mut() = true;
        assert!(s.try_ends(&marked, |_, _| Ok(&api)));
        assert!(s.try_ends(&marked, |_, _| Err::<&Fake, _>("signed out".to_string())));
        assert!(s
            .unfinished()
            .unwrap()
            .contains(&("p".to_string(), three.id)));
    }

    #[test]
    fn a_stream_two_tries_end_at_once_is_ended_and_logged_once() {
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
    fn deleting_a_room_marks_only_the_streams_made_in_it() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let here = s
            .create("p", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        let elsewhere = Place {
            relay: PLACE.relay,
            room: "fedcba9876543210fedcba9876543210",
        };
        let kept = s
            .create("p", elsewhere, Visibility::Members, false, &api, &|| true)
            .unwrap();
        assert_eq!(
            s.end_in_room(PLACE.room).unwrap(),
            vec![("p".to_string(), here.id.clone())]
        );
        assert_eq!(
            s.unfinished().unwrap(),
            vec![("p".to_string(), here.id.clone())]
        );
        let live: Vec<_> = (s.list("p").unwrap().into_iter())
            .filter(|v| v.state == StreamState::Live)
            .map(|v| v.id)
            .collect();
        assert_eq!(live, vec![kept.id]);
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
    fn a_create_with_no_answer_is_kept_to_be_ended_never_shown_live() {
        let (_dir, s) = streams();
        let api = Fake::default();
        *api.unsure.borrow_mut() = true;
        assert_eq!(
            s.create("p", PLACE, Visibility::Anyone, true, &api, &|| true),
            Err("no answer".into())
        );
        let left = s.unfinished().unwrap();
        assert_eq!(left.len(), 1);
        let listed = s.list("p").unwrap();
        assert_eq!(listed[0].state, StreamState::Stopping);
        assert_eq!(listed[0].url, None);
        assert_eq!(s.stop("p", &left[0].1, &api).unwrap(), None);
        assert!(s.list("p").unwrap().is_empty());
    }

    #[test]
    fn widening_needs_the_secret_and_a_stream_made_for_anyone() {
        let (_dir, s) = streams();
        let api = Fake::default();
        let anyone = s
            .create("p", PLACE, Visibility::Anyone, true, &api, &|| true)
            .unwrap();
        s.set_visibility("p", &anyone.id, Visibility::Members, &api, true)
            .unwrap();
        assert_eq!(
            s.set_visibility("p", &anyone.id, Visibility::Anyone, &api, true),
            Err(WIDEN_STOPPED.into())
        );
        let wide = s
            .set_visibility("p", &anyone.id, Visibility::Anyone, &api, false)
            .unwrap();
        assert_eq!(wide.visibility, Visibility::Anyone);
        let sent = api.sent.borrow().clone();
        assert_eq!(sent[1], format!("PATCH {} \"members\" None", anyone.id));
        assert!(sent[2].starts_with(&format!("PATCH {} \"anyone\" Some(", anyone.id)));
        let members = s
            .create("p", PLACE, Visibility::Members, false, &api, &|| true)
            .unwrap();
        assert_eq!(
            s.set_visibility("p", &members.id, Visibility::Anyone, &api, false),
            Err(MEMBERS_ONLY.into())
        );
    }

    #[test]
    fn start_visibility_and_stop_go_in_the_action_log_with_their_undo() {
        let (dir, s) = streams();
        let api = Fake::default();
        let view = s
            .create("p", PLACE, Visibility::Anyone, true, &api, &|| true)
            .unwrap();
        s.set_visibility("p", &view.id, Visibility::Members, &api, false)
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
        assert!(!text.contains("#k=") && !text.contains("publish_secret"));
    }

    #[test]
    fn a_relay_other_than_yokes_own_goes_in_the_fragment() {
        let url = link("https://relay-staging.yoke.is/", "r", "s", "KEY");
        assert_eq!(
            url,
            format!("{WEB_APP}/live/r/s#k=KEY&relay=https://relay-staging.yoke.is")
        );
    }
}
