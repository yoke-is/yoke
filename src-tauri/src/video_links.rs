//! The host's screen videos shared by secret link. A video is sealed here, chunk by chunk, with a
//! key made for that link alone, and only the sealed chunks go to the relay (relay/README.md,
//! "Video links"). The key stays in `video-links.json` and in the link's fragment, which no server
//! gets. An upload goes on after a dropped connection, a Resume or a relaunch.

use crate::item_shares::{check_room, random, seal_bytes, Visibility};
use crate::relay::{trusted, Api, Token, VideoError, SHARING_FAILED, VIDEO_TOO_LARGE};
use crate::room::Room;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const FILE: &str = "video-links.json";
/// A video is sealed and sent in parts of this many of its bytes; the last holds what is left.
const CHUNK: u64 = 1024 * 1024;
/// The largest video the relay takes.
const MAX_BYTES: u64 = 250 * 1024 * 1024;
const MAX_TITLE: usize = 200;
/// How long after a failed try the next one comes, doubling up to the longest.
const FIRST_WAIT: u32 = 5;
const LONGEST_WAIT: u32 = 600;
/// How long a look at which links still open goes on to the next one.
const CHECK_TIME: Duration = Duration::from_secs(10);

const LOCAL_READ: &str = "Yoke couldn't read the video links saved on this Mac.";
const LOCAL_WRITE: &str = "Yoke couldn't save the video link on this Mac.";
const STOPPED: &str = "Everything is stopped. Resume to share a video.";
const PAUSED: &str = "Everything is stopped. The upload goes on when you resume.";
const NO_FILE: &str = "This video is no longer on this Mac.";
const NOT_READY: &str = "This video has no working link yet.";
const ENDED: &str = "This link has ended. Share the video again for a new one.";
const UNAVAILABLE: &str = "Video links aren't available yet. The video stays on this Mac.";
const NO_SHARING: &str = "This project's sharing isn't available.";
const OLD_SERVER: &str = "This link is on a server Yoke no longer uses.";
pub const SHARE_AGAIN: &str = "share the video again";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    /// Saved here; the relay may not have it yet.
    Making,
    Uploading,
    /// Every chunk is there: the link opens.
    Live,
    /// Ended here; the relay hasn't confirmed.
    Revoking,
}

#[derive(Clone, Serialize, Deserialize)]
struct Saved {
    project: String,
    project_name: String,
    /// The video's file name in `screen-videos/`.
    video: String,
    title: String,
    room: String,
    relay: String,
    id: String,
    key: String,
    visibility: Visibility,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_visibility: Option<Visibility>,
    bytes: u64,
    /// The SHA-256 of each chunk of the video as it was when the link was made.
    digests: Vec<String>,
    state: State,
    /// The relay took this link's create, which was logged.
    #[serde(default)]
    made: bool,
}

impl Saved {
    fn is(&self, project: &str, video: &str) -> bool {
        self.project == project && self.video == video
    }

    fn unfinished(&self) -> bool {
        matches!(self.state, State::Making | State::Uploading)
    }

    fn api(&self, base: &str, token: &Token) -> Result<Api, String> {
        // Never send the sign-in to a relay this app no longer uses.
        if !trusted(&self.relay, base) {
            return Err(OLD_SERVER.into());
        }
        Ok(Api::at(&self.relay, &self.room, token.clone()))
    }

    fn url(&self) -> String {
        format!(
            "{}/s/v/{}/{}#k={}",
            self.relay, self.room, self.id, self.key
        )
    }

    /// What the link's page shows with the video, sealed.
    fn about(&self, key: &[u8]) -> Result<String, String> {
        let about = serde_json::json!({
            "title": self.title, "project": self.project_name, "bytes": self.bytes,
        });
        seal_bytes(key, about.to_string().as_bytes(), b"yoke video v1 about")
            .map(|sealed| B64.encode(sealed))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Uploading,
    Live,
    /// Revoked here, not yet confirmed by the relay.
    Revoking,
    /// It couldn't be shared; `problem` says why.
    Failed,
}

/// One shared video as the window shows it.
#[derive(Debug, Clone, Serialize)]
pub struct VideoLink {
    pub path: String,
    pub title: String,
    pub status: Status,
    /// Only once the link opens.
    pub url: Option<String>,
    pub visibility: Visibility,
    /// A change of who can open it that the relay hasn't confirmed.
    pub unconfirmed: bool,
    /// Chunks the relay has, of how many.
    pub sent: usize,
    pub total: usize,
    pub problem: Option<String>,
}

/// One upload under way in this run of Yoke.
#[derive(Default)]
struct Upload {
    /// Its link was revoked: whatever it is sending stops.
    over: AtomicBool,
    sent: AtomicUsize,
    problem: Mutex<Option<String>>,
}

impl Upload {
    fn say(&self, problem: Option<String>) {
        *self.problem.lock().unwrap_or_else(|e| e.into_inner()) = problem;
    }

    fn over(&self) -> bool {
        self.over.load(Ordering::SeqCst)
    }
}

type Place = (String, String);

/// Guards `video-links.json` too: a record changes only with this held, and never across a request.
#[derive(Default)]
struct Running {
    uploads: HashMap<Place, Arc<Upload>>,
    /// Videos that couldn't be shared, until the person tries again or dismisses it.
    failed: HashMap<Place, VideoLink>,
}

pub struct VideoLinks {
    dir: PathBuf,
    /// One share, change or revoke at a time, its requests included.
    changing: Mutex<()>,
    running: Mutex<Running>,
    /// One step of a wait: a second, less in tests.
    tick: Duration,
}

/// Why a try at an upload ended before its link opened.
#[derive(Debug, PartialEq)]
enum End {
    /// The link was revoked.
    Over,
    Later(String),
    Failed(String),
}

impl From<VideoError> for End {
    fn from(error: VideoError) -> End {
        match error {
            VideoError::Refused(why) => End::Failed(why),
            VideoError::Later(why) => End::Later(why),
            _ => End::Later(SHARING_FAILED.into()),
        }
    }
}

fn words(error: VideoError) -> String {
    match error {
        VideoError::Refused(why) | VideoError::Later(why) => why,
        VideoError::Unavailable => UNAVAILABLE.into(),
        VideoError::Gone => ENDED.into(),
        VideoError::Used => SHARING_FAILED.into(),
    }
}

impl VideoLinks {
    pub fn new(dir: PathBuf) -> Self {
        VideoLinks {
            dir,
            changing: Mutex::new(()),
            running: Mutex::new(Running::default()),
            tick: Duration::from_secs(1),
        }
    }

    fn videos(&self) -> PathBuf {
        self.dir.join("screen-videos")
    }

    /// The file name of the saved screen video at `path`; nothing else on the Mac can be shared.
    fn video(&self, path: &str) -> Result<String, String> {
        let path = Path::new(path);
        if !crate::screen_video::is_video_in(&self.videos(), path) {
            return Err("That isn't a saved screen video.".into());
        }
        let name = path.file_name().unwrap_or_default();
        Ok(name.to_string_lossy().into_owned())
    }

    fn running(&self) -> MutexGuard<'_, Running> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn load(&self) -> Result<Vec<Saved>, String> {
        match fs::read(self.dir.join(FILE)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| LOCAL_READ.into()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(Vec::new()),
            Err(_) => Err(LOCAL_READ.into()),
        }
    }

    fn save(&self, links: &[Saved]) -> Result<(), String> {
        let value = serde_json::to_value(links).map_err(|_| LOCAL_WRITE.to_string())?;
        fs::create_dir_all(&self.dir).map_err(|_| LOCAL_WRITE.to_string())?;
        crate::setup::write_private(&self.dir.join(FILE), &value).map_err(|_| LOCAL_WRITE.into())
    }

    fn log(&self, link: &Saved, action: &str, undo: &str) {
        crate::rooms::log_link(&self.dir, &link.project, action, &link.id, None, undo, None);
    }

    /// The videos shared from `project`, with how each stands. Reads only this Mac.
    pub fn list(&self, project: &str) -> Result<Vec<VideoLink>, String> {
        let running = self.running();
        let mut links: Vec<VideoLink> = (self.load()?.iter())
            .filter(|link| {
                let place = (link.project.clone(), link.video.clone());
                link.project == project && !running.failed.contains_key(&place)
            })
            .map(|link| self.view(link, &running))
            .collect();
        let failed = running.failed.iter().filter(|(at, _)| at.0 == project);
        links.extend(failed.map(|(_, link)| link.clone()));
        Ok(links)
    }

    fn view(&self, link: &Saved, running: &Running) -> VideoLink {
        let upload = running
            .uploads
            .get(&(link.project.clone(), link.video.clone()));
        let total = link.digests.len();
        let live = link.state == State::Live;
        let unconfirmed = link.pending_visibility.is_some();
        VideoLink {
            path: self.videos().join(&link.video).display().to_string(),
            title: link.title.clone(),
            status: match link.state {
                State::Making | State::Uploading => Status::Uploading,
                State::Live => Status::Live,
                State::Revoking => Status::Revoking,
            },
            url: (live && !unconfirmed).then(|| link.url()),
            visibility: link.visibility,
            unconfirmed,
            sent: match upload {
                _ if live => total,
                Some(upload) => upload.sent.load(Ordering::SeqCst),
                None => 0,
            },
            total,
            problem: upload
                .and_then(|u| u.problem.lock().unwrap_or_else(|e| e.into_inner()).clone()),
        }
    }

    /// Save a link to the video at `path`, for [`VideoLinks::go_on`] to upload. One already made
    /// is left as it is.
    #[allow(clippy::too_many_arguments)]
    pub fn share(
        &self,
        project: &str,
        project_name: &str,
        path: &str,
        title: &str,
        visibility: Visibility,
        room: &Room,
        api: &Api,
        base: &str,
        token: &Token,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        let video = self.video(path)?;
        let _changing = self.changing.lock().unwrap_or_else(|e| e.into_inner());
        check_room(project, room, api)?;
        let relay = room.relay.trim_end_matches('/');
        let found = {
            let mut running = self.running();
            running.failed.remove(&(project.into(), video.clone()));
            self.load()?.into_iter().find(|l| l.is(project, &video))
        };
        if let Some(link) = found {
            let here = link.room == room.room && link.relay == relay;
            if here && link.state != State::Revoking {
                return Ok(());
            }
            // An unfinished revoke, or a link in a room the project no longer shares from.
            self.end(&link, base, token, SHARE_AGAIN)?;
        }
        let (bytes, digests) = measure(&self.videos().join(&video), may_send)?;
        let title: String = title.trim().chars().take(MAX_TITLE).collect();
        let link = Saved {
            project: project.into(),
            project_name: project_name.into(),
            video,
            title: match title.is_empty() {
                true => "Screen video".into(),
                false => title,
            },
            room: room.room.clone(),
            relay: relay.into(),
            id: new_id()?,
            key: B64.encode(random::<32>()?),
            visibility,
            pending_visibility: None,
            bytes,
            digests,
            state: State::Making,
            made: false,
        };
        if !may_send() {
            return Err(STOPPED.into());
        }
        let _running = self.running();
        let mut links = self.load()?;
        links.push(link);
        // The only copy of the key is kept before the relay hears of the link.
        self.save(&links)
    }

    /// Upload every link that isn't whole yet, each on its own thread, unless it already is.
    pub fn go_on(
        self: &Arc<Self>,
        base: &str,
        token: &Token,
        stopped: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<(), String> {
        let mut running = self.running();
        for link in self.load()?.into_iter().filter(Saved::unfinished) {
            let place = (link.project.clone(), link.video.clone());
            if running.uploads.contains_key(&place) {
                continue;
            }
            let upload = Arc::new(Upload::default());
            running.uploads.insert(place.clone(), upload.clone());
            let (links, base, token) = (self.clone(), base.to_string(), token.clone());
            let stopped = stopped.clone();
            crate::stop::spawn("video-upload", move || {
                links.upload(&place, &upload, &base, &token, &*stopped)
            });
        }
        Ok(())
    }

    /// Try until the link opens, is revoked or can't be made, resting while everything is stopped.
    fn upload(
        &self,
        place: &Place,
        upload: &Upload,
        base: &str,
        token: &Token,
        stopped: &dyn Fn() -> bool,
    ) {
        let mut wait = FIRST_WAIT;
        while !upload.over() {
            if stopped() {
                upload.say(Some(PAUSED.into()));
                std::thread::sleep(self.tick);
                continue;
            }
            upload.say(None);
            let before = upload.sent.load(Ordering::SeqCst);
            match self.attempt(place, upload, base, token, &|| !stopped()) {
                Ok(()) | Err(End::Over) => return,
                Err(End::Failed(why)) => return self.fail(place, upload, base, token, why),
                Err(End::Later(_)) if stopped() => continue,
                Err(End::Later(why)) => {
                    upload.say(Some(why));
                    if upload.sent.load(Ordering::SeqCst) > before {
                        wait = FIRST_WAIT;
                    }
                    for _ in 0..wait {
                        if upload.over() || stopped() {
                            break;
                        }
                        std::thread::sleep(self.tick);
                    }
                    wait = (wait * 2).min(LONGEST_WAIT);
                }
            }
        }
    }

    /// Send whatever the relay still lacks of one link, and mark it live once it has it all.
    fn attempt(
        &self,
        place: &Place,
        upload: &Upload,
        base: &str,
        token: &Token,
        going: &dyn Fn() -> bool,
    ) -> Result<(), End> {
        let may_send = || going() && !upload.over();
        // Started over at most once a try, so a relay that forgets every link isn't asked in a loop.
        let mut again = false;
        loop {
            let link = self.current(place, upload)?;
            let api = link.api(base, token).map_err(End::Failed)?;
            let path = self.videos().join(&link.video);
            let (bytes, digests) = measure(&path, &may_send).map_err(|why| match may_send() {
                true => End::Failed(why),
                false => End::Later(why),
            })?;
            let same = bytes == link.bytes && digests == link.digests;
            let sent = match same {
                true => self.send(&link, &path, upload, &api, &may_send)?,
                false => false,
            };
            if sent {
                return self.finish(&link, upload);
            }
            if again {
                return Err(End::Later(SHARING_FAILED.into()));
            }
            again = true;
            self.start_over(&link, upload, &api, bytes, digests)?;
        }
    }

    /// Whether the relay now holds the whole video. False when this link can't: the relay no
    /// longer takes its chunks, or the file changed under it.
    fn send(
        &self,
        link: &Saved,
        path: &Path,
        upload: &Upload,
        api: &Api,
        may_send: &dyn Fn() -> bool,
    ) -> Result<bool, End> {
        let key = B64
            .decode(&link.key)
            .map_err(|_| End::Failed(LOCAL_READ.into()))?;
        if link.state == State::Making {
            let about = link.about(&key).map_err(End::Later)?;
            match api.create_video(&link.id, link.visibility, &about, link.bytes, may_send) {
                // Used: an earlier create landed though its answer didn't.
                Ok(()) | Err(VideoError::Used) => self.uploading(link, upload)?,
                Err(VideoError::Gone) => return Err(End::Failed(NO_SHARING.into())),
                Err(VideoError::Unavailable) => return Err(End::Failed(UNAVAILABLE.into())),
                Err(error) => return Err(error.into()),
            }
        }
        let count = link.digests.len();
        let mut file = File::open(path).map_err(|_| End::Failed(NO_FILE.into()))?;
        let mut left = usize::MAX;
        loop {
            let missing = match api.missing_video_chunks(&link.id, may_send) {
                Ok(missing) => missing,
                Err(VideoError::Gone) => return Ok(false),
                Err(error) => return Err(error.into()),
            };
            if missing.is_empty() {
                return Ok(true);
            }
            if missing.len() >= left || missing.len() > count || missing.iter().any(|n| *n >= count)
            {
                return Err(End::Later(SHARING_FAILED.into()));
            }
            left = missing.len();
            upload.sent.store(count - left, Ordering::SeqCst);
            for n in missing {
                let plain = chunk(&mut file, link.bytes, n)
                    .map_err(|_| End::Later("Yoke couldn't read the video.".into()))?;
                // Checked on the very bytes sealed, so no other video goes under this link.
                if digest(&plain) != link.digests[n] {
                    return Ok(false);
                }
                let bound = format!("yoke video v1 {n} of {count}");
                let sealed = seal_bytes(&key, &plain, bound.as_bytes()).map_err(End::Later)?;
                match api.put_video_chunk(&link.id, n, &sealed, may_send) {
                    Ok(()) => upload.sent.fetch_add(1, Ordering::SeqCst),
                    Err(VideoError::Gone) => return Ok(false),
                    Err(error) => return Err(error.into()),
                };
            }
        }
    }

    /// The record this upload is for, while its link is still wanted.
    fn current(&self, place: &Place, upload: &Upload) -> Result<Saved, End> {
        let _running = self.running();
        if upload.over() {
            return Err(End::Over);
        }
        let links = self.load().map_err(End::Later)?;
        links
            .into_iter()
            .find(|link| link.is(&place.0, &place.1) && link.unfinished())
            .ok_or(End::Over)
    }

    /// Change the record of `link` unless it was revoked meanwhile. `then` runs with the change
    /// saved and nothing else able to change it.
    fn change(
        &self,
        link: &Saved,
        upload: &Upload,
        change: impl FnOnce(&mut Saved),
        then: impl FnOnce(&mut Running),
    ) -> Result<(), End> {
        let mut running = self.running();
        if upload.over() {
            return Err(End::Over);
        }
        let mut links = self.load().map_err(End::Later)?;
        let found = links.iter_mut().find(|l| l.id == link.id && l.unfinished());
        change(found.ok_or(End::Over)?);
        self.save(&links).map_err(End::Later)?;
        then(&mut running);
        Ok(())
    }

    fn uploading(&self, link: &Saved, upload: &Upload) -> Result<(), End> {
        let changed = |l: &mut Saved| (l.state, l.made) = (State::Uploading, true);
        self.change(link, upload, changed, |_| {
            self.log(link, "video_create", "revoke the link")
        })
    }

    fn finish(&self, link: &Saved, upload: &Upload) -> Result<(), End> {
        let place = (link.project.clone(), link.video.clone());
        let changed = |l: &mut Saved| l.state = State::Live;
        self.change(link, upload, changed, |running| {
            running.uploads.remove(&place);
        })
    }

    /// End `link` on the relay and make it anew, with a new id and key, for the file as it is now.
    fn start_over(
        &self,
        link: &Saved,
        upload: &Upload,
        api: &Api,
        bytes: u64,
        digests: Vec<String>,
    ) -> Result<(), End> {
        api.end_video(&link.id)?;
        let (id, key) = (new_id(), random::<32>());
        let (id, key) = (id.map_err(End::Later)?, key.map_err(End::Later)?);
        upload.sent.store(0, Ordering::SeqCst);
        let made = Cell::new(false);
        self.change(
            link,
            upload,
            |l| {
                made.set(std::mem::take(&mut l.made));
                l.id = id;
                l.key = B64.encode(key);
                l.bytes = bytes;
                l.digests = digests;
                l.state = State::Making;
            },
            |_| {
                if made.get() {
                    self.log(link, "video_revoke", "none: a new link replaced it");
                }
            },
        )
    }

    /// Give up on an upload, saying why, and end its link.
    fn fail(&self, place: &Place, upload: &Upload, base: &str, token: &Token, why: String) {
        let link = {
            let mut running = self.running();
            if upload.over() {
                return;
            }
            running.uploads.remove(place);
            let Ok(mut links) = self.load() else { return };
            let Some(link) = links.iter_mut().find(|l| l.is(&place.0, &place.1)) else {
                return;
            };
            let mut said = self.view(link, &running);
            said.status = Status::Failed;
            said.problem = Some(why);
            running.failed.insert(place.clone(), said);
            link.state = State::Revoking;
            let link = link.clone();
            if let Err(e) = self.save(&links) {
                eprintln!("yoke: giving up on a video link: {e}");
            }
            link
        };
        // One the relay doesn't confirm stays saved as revoked, and is ended at the next launch.
        if let Err(e) = self.finish_end(&link, base, token, SHARE_AGAIN) {
            eprintln!("yoke: ending a video link that couldn't be made: {e}");
        }
    }

    /// Ask the relay whether the links of `project`'s videos still open, or only that of the one at
    /// `path`; one that ran out is forgotten. One it can't ask about doesn't keep it from the rest,
    /// but the look takes no new one up once it has gone on for [`CHECK_TIME`], as with a relay out
    /// of reach.
    pub fn check(
        &self,
        project: &str,
        path: Option<&str>,
        base: &str,
        token: &Token,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        let video = path.map(|path| self.video(path)).transpose()?;
        let links = {
            let _running = self.running();
            self.load()?
        };
        let asked = links.into_iter().filter(|l| {
            l.project == project
                && l.state == State::Live
                && video.as_ref().is_none_or(|v| *v == l.video)
        });
        let started = Instant::now();
        let mut first = Ok(());
        for link in asked {
            if started.elapsed() > CHECK_TIME {
                break;
            }
            first = first.and(self.check_one(&link, base, token, may_send));
        }
        first
    }

    fn check_one(
        &self,
        link: &Saved,
        base: &str,
        token: &Token,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        // Not while a change to it is on its way, and not once one revoked it: that is logged there.
        let _changing = self.changing.lock().unwrap_or_else(|e| e.into_inner());
        let live = (self.find(&link.project, &link.video, State::Live)?)
            .is_some_and(|now| now.id == link.id);
        if !live {
            return Ok(());
        }
        let api = link.api(base, token)?;
        match api.missing_video_chunks(&link.id, may_send) {
            Ok(_) => Ok(()),
            Err(VideoError::Gone) => self.drop_record(link),
            Err(error) => Err(words(error)),
        }
    }

    /// The relay deleted `room`, and every video link in it: forget them here, uploads too.
    pub fn room_ended(&self, room: &str) -> Result<(), String> {
        let _changing = self.changing.lock().unwrap_or_else(|e| e.into_inner());
        let mut running = self.running();
        let (ended, kept): (Vec<_>, Vec<_>) =
            self.load()?.into_iter().partition(|link| link.room == room);
        if ended.is_empty() {
            return Ok(());
        }
        self.save(&kept)?;
        for link in ended {
            if link.made {
                self.log(&link, "video_revoke", SHARE_AGAIN);
            }
            if let Some(upload) = running.uploads.remove(&(link.project, link.video)) {
                upload.over.store(true, Ordering::SeqCst);
            }
        }
        Ok(())
    }

    fn find(&self, project: &str, video: &str, state: State) -> Result<Option<Saved>, String> {
        let _running = self.running();
        let mut links = self.load()?.into_iter();
        Ok(links.find(|l| l.is(project, video) && l.state == state))
    }

    fn drop_record(&self, link: &Saved) -> Result<(), String> {
        let _running = self.running();
        let mut links = self.load()?;
        links.retain(|l| l.id != link.id);
        self.save(&links)
    }

    /// Change who can open the link of a video already uploaded.
    #[allow(clippy::too_many_arguments)]
    pub fn set_visibility(
        &self,
        project: &str,
        path: &str,
        visibility: Visibility,
        base: &str,
        token: &Token,
        may_send: &dyn Fn() -> bool,
    ) -> Result<(), String> {
        let video = self.video(path)?;
        let _changing = self.changing.lock().unwrap_or_else(|e| e.into_inner());
        if !may_send() {
            return Err(STOPPED.into());
        }
        let link = self
            .find(project, &video, State::Live)?
            .ok_or(NOT_READY.to_string())?;
        if link.visibility == visibility && link.pending_visibility.is_none() {
            return Ok(());
        }
        let api = link.api(base, token)?;
        let update = |change: &dyn Fn(&mut Saved)| {
            let _running = self.running();
            let mut links = self.load()?;
            links
                .iter_mut()
                .filter(|l| l.id == link.id)
                .for_each(change);
            self.save(&links)
        };
        // Kept first: with no answer, the window says the change is unconfirmed.
        update(&|l| l.pending_visibility = Some(visibility))?;
        match api.set_video_visibility(&link.id, visibility, may_send) {
            Ok(()) => {}
            Err(VideoError::Gone) => {
                self.drop_record(&link)?;
                return Err(ENDED.into());
            }
            Err(error) => return Err(words(error)),
        }
        update(&|l| {
            l.visibility = visibility;
            l.pending_visibility = None;
        })?;
        let undo = match link.visibility {
            Visibility::Anyone => "allow anyone with the link again",
            Visibility::Members => "limit the link to project members again",
        };
        self.log(&link, "video_visibility", undo);
        Ok(())
    }

    /// End the link to the video at `path`, uploaded or on its way. It only ends exposure, so it
    /// goes while everything is stopped.
    pub fn revoke(
        &self,
        project: &str,
        path: &str,
        base: &str,
        token: &Token,
    ) -> Result<(), String> {
        let video = self.video(path)?;
        let _changing = self.changing.lock().unwrap_or_else(|e| e.into_inner());
        let link = {
            let mut running = self.running();
            running.failed.remove(&(project.into(), video.clone()));
            self.load()?.into_iter().find(|l| l.is(project, &video))
        };
        match link {
            Some(link) => self.end(&link, base, token, SHARE_AGAIN),
            None => Ok(()),
        }
    }

    /// Stop `link`'s upload, mark it ended and have the relay end it.
    fn end(&self, link: &Saved, base: &str, token: &Token, undo: &str) -> Result<(), String> {
        let ended = {
            let mut running = self.running();
            let place = (link.project.clone(), link.video.clone());
            if let Some(upload) = running.uploads.remove(&place) {
                upload.over.store(true, Ordering::SeqCst);
            }
            let mut links = self.load()?;
            // Found by its video: an upload may have started over under a new id since.
            let Some(link) = links.iter_mut().find(|l| l.is(&place.0, &place.1)) else {
                return Ok(());
            };
            link.state = State::Revoking;
            let ended = link.clone();
            // A lost answer must never let the window show the old link again.
            self.save(&links)?;
            ended
        };
        self.finish_end(&ended, base, token, undo)
    }

    fn finish_end(
        &self,
        link: &Saved,
        base: &str,
        token: &Token,
        undo: &str,
    ) -> Result<(), String> {
        link.api(base, token)?.end_video(&link.id).map_err(words)?;
        self.drop_record(link)?;
        if link.made {
            self.log(link, "video_revoke", undo);
        }
        Ok(())
    }

    /// The projects that have shared videos here.
    pub fn projects(&self) -> Result<Vec<String>, String> {
        let _running = self.running();
        let mut projects: Vec<_> = self.load()?.into_iter().map(|l| l.project).collect();
        projects.sort();
        projects.dedup();
        Ok(projects)
    }

    /// End every link of `projects`, logging `undo` for each. All their uploads stop before the
    /// first request, and a record stays until its relay confirms, for a later try.
    pub fn forget(
        &self,
        projects: &[String],
        base: &str,
        token: &Token,
        undo: &str,
    ) -> Result<(), String> {
        let _changing = self.changing.lock().unwrap_or_else(|e| e.into_inner());
        let gone = {
            let mut running = self.running();
            running.failed.retain(|at, _| !projects.contains(&at.0));
            running.uploads.retain(|at, upload| {
                let stays = !projects.contains(&at.0);
                upload.over.fetch_or(!stays, Ordering::SeqCst);
                stays
            });
            let mut links = self.load()?;
            let gone = links.iter_mut().filter(|l| projects.contains(&l.project));
            let gone: Vec<Saved> = gone
                .map(|link| {
                    link.state = State::Revoking;
                    link.clone()
                })
                .collect();
            if !gone.is_empty() {
                self.save(&links)?;
            }
            gone
        };
        self.end_all(gone, base, token, undo)
    }

    /// At launch, end the links whose revoke the relay never confirmed.
    pub fn finish_revokes(&self, base: &str, token: &Token) -> Result<(), String> {
        let _changing = self.changing.lock().unwrap_or_else(|e| e.into_inner());
        let left = {
            let _running = self.running();
            self.load()?
        };
        let left = left.into_iter().filter(|l| l.state == State::Revoking);
        self.end_all(left.collect(), base, token, SHARE_AGAIN)
    }

    fn end_all(
        &self,
        links: Vec<Saved>,
        base: &str,
        token: &Token,
        undo: &str,
    ) -> Result<(), String> {
        let mut first = Ok(());
        for link in links {
            first = first.and(self.finish_end(&link, base, token, undo));
        }
        first
    }
}

fn new_id() -> Result<String, String> {
    Ok(random::<16>()?.iter().map(|b| format!("{b:02x}")).collect())
}

fn digest(bytes: &[u8]) -> String {
    B64.encode(Sha256::digest(bytes))
}

/// Chunk `n` of a video of `bytes` bytes.
fn chunk(file: &mut File, bytes: u64, n: usize) -> std::io::Result<Vec<u8>> {
    let at = n as u64 * CHUNK;
    let mut plain = Vec::new();
    file.seek(SeekFrom::Start(at))?;
    file.take(CHUNK.min(bytes.saturating_sub(at)))
        .read_to_end(&mut plain)?;
    Ok(plain)
}

/// The size of the video at `path` and the digest of each of its chunks.
fn measure(path: &Path, going: &dyn Fn() -> bool) -> Result<(u64, Vec<String>), String> {
    let file = fs::symlink_metadata(path).map_err(|_| NO_FILE)?;
    if !file.is_file() || file.len() == 0 {
        return Err(NO_FILE.into());
    }
    let bytes = file.len();
    if bytes > MAX_BYTES {
        return Err(VIDEO_TOO_LARGE.into());
    }
    let mut file = File::open(path).map_err(|_| NO_FILE)?;
    let mut digests = Vec::new();
    for n in 0..bytes.div_ceil(CHUNK) as usize {
        if !going() {
            return Err(STOPPED.into());
        }
        digests.push(digest(&chunk(&mut file, bytes, n).map_err(|_| NO_FILE)?));
    }
    Ok((bytes, digests))
}

#[cfg(test)]
mod tests;
