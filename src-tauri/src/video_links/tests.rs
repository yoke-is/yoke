use super::*;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use std::collections::BTreeMap;
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::time::Instant;

const PROJECT: &str = "p";
const ROOM: &str = "0123456789abcdef0123456789abcdef";
const MIB: usize = 1024 * 1024;

#[derive(Default)]
struct Held {
    visibility: String,
    sealed: String,
    bytes: usize,
    chunks: BTreeMap<usize, Vec<u8>>,
    ended: bool,
}

/// What a request gets instead of the relay's own answer: a status and error, or no answer.
type Instead = Option<(u16, &'static str)>;
type Rule = Box<dyn FnMut(&str, &str) -> Option<Instead> + Send>;

/// A stand-in for the relay's video routes, as relay/README.md has them.
#[derive(Default)]
struct Fake {
    links: BTreeMap<String, Held>,
    /// `METHOD /what` of each request, without the link's id.
    asked: Vec<String>,
    /// The nonce of every chunk that came, kept or not.
    nonces: Vec<Vec<u8>>,
    rule: Option<Rule>,
}

struct Relay {
    base: String,
    fake: Arc<Mutex<Fake>>,
}

fn read(tcp: &mut TcpStream) -> Option<(String, String, Vec<u8>)> {
    let (mut got, mut buf) = (Vec::new(), [0; 65536]);
    loop {
        if let Some(at) = got.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&got[..at]).to_string();
            let long = head.lines().find_map(|l| {
                let (k, v) = l.split_once(':')?;
                k.eq_ignore_ascii_case("content-length")
                    .then(|| v.trim().parse::<usize>().unwrap())
            });
            if got.len() >= at + 4 + long.unwrap_or(0) {
                let mut line = head.lines().next()?.split(' ');
                let (method, path) = (line.next()?.into(), line.next()?.into());
                return Some((method, path, got.split_off(at + 4)));
            }
        }
        match tcp.read(&mut buf) {
            Ok(n) if n > 0 => got.extend_from_slice(&buf[..n]),
            _ => return None,
        }
    }
}

impl Fake {
    fn answer(&mut self, method: &str, path: &str, body: &[u8]) -> Option<(u16, String)> {
        let at = path
            .strip_prefix(&format!("/api/rooms/{ROOM}/videos/"))
            .unwrap();
        let (id, sub) = at.split_at(32);
        self.asked.push(format!("{method} {sub}"));
        let chunk = sub.strip_prefix("/chunks/").map(|n| n.parse().unwrap());
        if method == "PUT" {
            self.nonces.push(body[..12].to_vec());
        }
        if let Some(mut rule) = self.rule.take() {
            let instead = rule(method, sub);
            self.rule = Some(rule);
            if let Some(instead) = instead {
                return instead.map(|(status, code)| (status, format!(r#"{{"error":"{code}"}}"#)));
            }
        }
        let refused = |status, code| Some((status, format!(r#"{{"error":"{code}"}}"#)));
        if method == "POST" {
            if self.links.contains_key(id) {
                return refused(409, "share_id_used");
            }
            let body: serde_json::Value = serde_json::from_slice(body).unwrap();
            let held = Held {
                visibility: body["visibility"].as_str().unwrap().into(),
                sealed: body["sealed"].as_str().unwrap().into(),
                bytes: body["bytes"].as_u64().unwrap() as usize,
                ..Default::default()
            };
            self.links.insert(id.into(), held);
            return Some((201, String::new()));
        }
        if method == "DELETE" {
            self.links.entry(id.into()).or_default().ended = true;
            return Some((204, String::new()));
        }
        let Some(link) = self.links.get_mut(id).filter(|l| !l.ended) else {
            return refused(404, "not_found");
        };
        match (method, chunk) {
            ("GET", None) => {
                let missing: Vec<usize> = (0..link.bytes.div_ceil(MIB))
                    .filter(|n| !link.chunks.contains_key(n))
                    .collect();
                Some((200, serde_json::json!({ "missing": missing }).to_string()))
            }
            ("PUT", Some(n)) => {
                let whole = MIB.min(link.bytes - n * MIB) + 28;
                assert_eq!(body.len(), whole, "chunk {n} is exactly its size");
                link.chunks.entry(n).or_insert(body.to_vec());
                Some((204, String::new()))
            }
            ("PATCH", None) => {
                let body: serde_json::Value = serde_json::from_slice(body).unwrap();
                link.visibility = body["visibility"].as_str().unwrap().into();
                Some((204, String::new()))
            }
            _ => panic!("{method} {path}"),
        }
    }
}

impl Relay {
    fn new() -> Relay {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let fake = Arc::new(Mutex::new(Fake::default()));
        let state = fake.clone();
        // one-shot: a stand-in relay, which ends with the test process.
        std::thread::spawn(move || {
            for tcp in listener.incoming() {
                let mut tcp = tcp.unwrap();
                let Some((method, path, body)) = read(&mut tcp) else {
                    continue;
                };
                let answer = state.lock().unwrap().answer(&method, &path, &body);
                // No answer: the connection drops.
                if let Some((status, body)) = answer {
                    let _ = write!(
                        tcp,
                        "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                }
            }
        });
        Relay { base, fake }
    }

    fn rule(&self, rule: impl FnMut(&str, &str) -> Option<Instead> + Send + 'static) {
        self.fake.lock().unwrap().rule = Some(Box::new(rule));
    }

    fn plain(&self) {
        self.fake.lock().unwrap().rule = None;
    }

    fn asked(&self) -> Vec<String> {
        self.fake.lock().unwrap().asked.clone()
    }

    fn count(&self, what: &str) -> usize {
        self.asked().iter().filter(|a| a.starts_with(what)).count()
    }

    fn room(&self) -> Room {
        crate::room::new_room(PROJECT, &self.base, ROOM, "org_test", 0)
    }

    /// The links still open, as the relay has them.
    fn open(&self) -> usize {
        let fake = self.fake.lock().unwrap();
        fake.links.values().filter(|l| !l.ended).count()
    }

    /// The video `url` opens to, unsealed as its page does.
    fn watch(&self, url: &str) -> (serde_json::Value, Vec<u8>) {
        let rest = url
            .strip_prefix(&format!("{}/s/v/{ROOM}/", self.base))
            .unwrap();
        let (id, key) = rest.split_once("#k=").unwrap();
        let key = B64.decode(key).unwrap();
        let fake = self.fake.lock().unwrap();
        let link = &fake.links[id];
        assert!(!link.ended);
        let open = |sealed: &[u8], bound: &str| {
            let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).unwrap());
            let nonce = Nonce::try_assume_unique_for_key(&sealed[..12]).unwrap();
            let mut body = sealed[12..].to_vec();
            let plain = key.open_in_place(nonce, Aad::from(bound.as_bytes()), &mut body);
            plain.unwrap().to_vec()
        };
        let about = open(&B64.decode(&link.sealed).unwrap(), "yoke video v1 about");
        let count = link.bytes.div_ceil(MIB);
        assert_eq!(link.chunks.len(), count);
        let video = link.chunks.iter();
        let video = video.flat_map(|(n, c)| open(c, &format!("yoke video v1 {n} of {count}")));
        (serde_json::from_slice(&about).unwrap(), video.collect())
    }
}

fn token() -> Token {
    Arc::new(|_| Ok("host-token".into()))
}

/// Yoke as launched on `dir`, with waits a thousandth as long.
fn launch(dir: &Path) -> Arc<VideoLinks> {
    let mut links = VideoLinks::new(dir.into());
    links.tick = Duration::from_millis(1);
    Arc::new(links)
}

fn film(fill: u8) -> Vec<u8> {
    (0..3 * MIB + 77).map(|i| fill ^ (i / 251) as u8).collect()
}

/// A saved video in `dir`; its path.
fn recorded(dir: &Path, name: &str, bytes: &[u8]) -> String {
    let videos = dir.join("screen-videos");
    fs::create_dir_all(&videos).unwrap();
    let path = videos.join(format!("Yoke-video-{name}.mp4"));
    fs::write(&path, bytes).unwrap();
    path.display().to_string()
}

fn never() -> Arc<dyn Fn() -> bool + Send + Sync> {
    Arc::new(|| false)
}

fn save(links: &VideoLinks, relay: &Relay, project: &str, path: &str) -> Result<(), String> {
    let mut room = relay.room();
    room.project = project.into();
    let api = Api::with_token(&room, token());
    links.share(
        project,
        "Fixture project",
        path,
        " How the board works ",
        Visibility::Members,
        &room,
        &api,
        &relay.base,
        &token(),
        &|| true,
    )
}

fn share(links: &Arc<VideoLinks>, relay: &Relay, path: &str) {
    save(links, relay, PROJECT, path).unwrap();
    links.go_on(&relay.base, &token(), never()).unwrap();
}

fn only(links: &VideoLinks) -> VideoLink {
    let mut all = links.list(PROJECT).unwrap();
    assert_eq!(all.len(), 1);
    all.remove(0)
}

fn until(what: &str, ready: impl Fn() -> bool) {
    let began = Instant::now();
    while !ready() {
        assert!(began.elapsed() < Duration::from_secs(20), "never: {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn live(links: &VideoLinks) -> VideoLink {
    until("the link opens", || only(links).status == Status::Live);
    only(links)
}

fn log(dir: &Path) -> Vec<serde_json::Value> {
    let log = fs::read_to_string(dir.join(crate::rooms::LINK_LOG)).unwrap_or_default();
    log.lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn actions(dir: &Path) -> Vec<String> {
    let said = |l: serde_json::Value| format!("{}: {}", l["action"], l["undo"]).replace('"', "");
    log(dir).into_iter().map(said).collect()
}

#[test]
fn a_shared_video_opens_from_its_link_alone_and_only_ciphertext_leaves() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(7));
    // Held at the first chunk: the link isn't handed out before the video is whole.
    relay.rule(|method, _| (method == "PUT").then_some(None));
    share(&links, &relay, &path);
    until("a chunk is tried", || relay.count("PUT") > 0);
    let going = only(&links);
    assert_eq!((going.status, going.total), (Status::Uploading, 4));
    assert_eq!(going.url, None);
    relay.plain();
    let link = live(&links);
    assert_eq!((link.sent, link.total), (4, 4));
    assert_eq!(link.visibility, Visibility::Members);
    let url = link.url.unwrap();
    let (about, video) = relay.watch(&url);
    assert_eq!(
        about,
        serde_json::json!({
            "title": "How the board works", "project": "Fixture project", "bytes": 3 * MIB + 77,
        })
    );
    assert!(video == film(7));
    let key = url.split_once("#k=").unwrap().1;
    let file = dir.path().join(FILE);
    assert_eq!(
        fs::metadata(&file).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(actions(dir.path()), ["video_create: revoke the link"]);
    assert!(!format!("{:?}", log(dir.path())).contains(key));
    // Sharing it again gives the same link and sends nothing.
    let asked = relay.asked().len();
    share(&links, &relay, &path);
    assert_eq!(only(&links).url.unwrap(), url);
    assert_eq!(relay.asked().len(), asked);
}

#[test]
fn an_upload_cut_off_goes_on_after_a_relaunch_with_only_what_is_missing() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let path = recorded(dir.path(), "1", &film(1));
    let first = launch(dir.path());
    // Two chunks land, then every connection drops, as Yoke quits.
    let mut landed = 0;
    relay.rule(move |method, _| {
        landed += usize::from(method == "PUT");
        (landed > 2).then_some(None)
    });
    save(&first, &relay, PROJECT, &path).unwrap();
    let place = (PROJECT.to_string(), "Yoke-video-1.mp4".to_string());
    let upload = Upload::default();
    let tried = first.attempt(&place, &upload, &relay.base, &token(), &|| true);
    assert!(matches!(tried, Err(End::Later(_))), "{tried:?}");
    assert_eq!(upload.sent.load(Ordering::SeqCst), 2);
    let id = first.load().unwrap()[0].id.clone();

    relay.plain();
    relay.fake.lock().unwrap().asked.clear();
    let relaunched = launch(dir.path());
    relaunched.go_on(&relay.base, &token(), never()).unwrap();
    let url = live(&relaunched).url.unwrap();
    assert!(url.contains(&id), "the same link");
    assert!(relay.watch(&url).1 == film(1));
    assert_eq!(
        relay.asked(),
        [
            "GET /upload",
            "PUT /chunks/2",
            "PUT /chunks/3",
            "GET /upload"
        ]
    );
    // Chunk 2 was sealed twice, never under the same nonce.
    let mut nonces = relay.fake.lock().unwrap().nonces.clone();
    assert_eq!(nonces.len(), 5);
    nonces.sort();
    nonces.dedup();
    assert_eq!(nonces.len(), 5);
}

#[test]
fn a_create_whose_answer_was_lost_goes_on_with_the_same_link() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(1));
    save(&links, &relay, PROJECT, &path).unwrap();
    let id = links.load().unwrap()[0].id.clone();
    let held = Held {
        bytes: film(1).len(),
        ..Default::default()
    };
    relay.fake.lock().unwrap().links.insert(id.clone(), held);
    links.go_on(&relay.base, &token(), never()).unwrap();
    assert!(live(&links).url.unwrap().contains(&id));
    assert_eq!(relay.count("POST"), 1);
}

#[test]
fn stop_halts_an_upload_and_resume_goes_on_with_it() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(2));
    let stopped = Arc::new(AtomicBool::new(false));
    // Stop is pressed as the second chunk goes.
    let pressed = stopped.clone();
    relay.rule(move |_, sub| {
        if sub == "/chunks/1" {
            pressed.store(true, Ordering::SeqCst);
        }
        None
    });
    save(&links, &relay, PROJECT, &path).unwrap();
    let read = stopped.clone();
    let read = Arc::new(move || read.load(Ordering::SeqCst));
    links.go_on(&relay.base, &token(), read).unwrap();
    until("it says it paused", || only(&links).problem.is_some());
    assert_eq!(only(&links).problem.as_deref(), Some(PAUSED));
    let asked = relay.asked();
    assert_eq!(asked.last().unwrap(), "PUT /chunks/1");
    std::thread::sleep(Duration::from_millis(50));
    assert_eq!(relay.asked(), asked, "nothing is sent while stopped");
    assert_eq!(only(&links).url, None);
    relay.plain();
    stopped.store(false, Ordering::SeqCst);
    let link = live(&links);
    assert_eq!(link.problem, None);
    assert!(relay.watch(&link.url.unwrap()).1 == film(2));
    assert_eq!(relay.count("PUT /chunks/0"), 1);
}

#[test]
fn a_file_that_changed_since_its_link_was_made_starts_over_with_a_new_link_and_key() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let path = recorded(dir.path(), "1", &film(3));
    let first = launch(dir.path());
    relay.rule(|_, sub| (sub == "/chunks/2").then_some(None));
    save(&first, &relay, PROJECT, &path).unwrap();
    let place = (PROJECT.to_string(), "Yoke-video-1.mp4".to_string());
    let upload = Upload::default();
    let _ = first.attempt(&place, &upload, &relay.base, &token(), &|| true);
    let before = first.load().unwrap().remove(0);
    // The same size, so only its bytes tell.
    fs::write(&path, film(4)).unwrap();
    relay.plain();
    let links = launch(dir.path());
    links.go_on(&relay.base, &token(), never()).unwrap();
    let url = live(&links).url.unwrap();
    assert!(!url.contains(&before.id) && !url.contains(&before.key));
    assert!(relay.watch(&url).1 == film(4));
    assert_eq!(relay.open(), 1, "the first link was ended");
    assert_eq!(
        actions(dir.path()),
        [
            "video_create: revoke the link",
            "video_revoke: none: a new link replaced it",
            "video_create: revoke the link"
        ]
    );
}

#[test]
fn a_file_that_changes_under_the_upload_never_mixes_two_videos() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    let (file, mut changed) = (path.clone(), false);
    relay.rule(move |_, sub| {
        if sub == "/chunks/0" && !std::mem::replace(&mut changed, true) {
            fs::write(&file, film(6)).unwrap();
        }
        None
    });
    share(&links, &relay, &path);
    assert!(relay.watch(&live(&links).url.unwrap()).1 == film(6));
    assert_eq!(relay.open(), 1);
}

#[test]
fn an_upload_the_relay_let_go_is_made_again_under_a_new_link() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    let mut first = true;
    relay.rule(move |_, sub| {
        (sub == "/chunks/1" && std::mem::take(&mut first)).then_some(Some((404, "not_found")))
    });
    share(&links, &relay, &path);
    assert!(relay.watch(&live(&links).url.unwrap()).1 == film(5));
    assert_eq!((relay.count("POST"), relay.open()), (2, 1));
}

#[test]
fn revoking_ends_the_link_and_one_the_relay_missed_is_ended_at_the_next_launch() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    share(&links, &relay, &path);
    live(&links);
    relay.rule(|method, _| (method == "DELETE").then_some(None));
    links
        .revoke(PROJECT, &path, &relay.base, &token())
        .unwrap_err();
    let left = only(&links);
    assert_eq!((left.status, left.url), (Status::Revoking, None));
    assert_eq!(actions(dir.path()).len(), 1, "not logged as done yet");
    relay.plain();
    let relaunched = launch(dir.path());
    relaunched.finish_revokes(&relay.base, &token()).unwrap();
    assert!(relaunched.list(PROJECT).unwrap().is_empty());
    assert_eq!(relay.open(), 0);
    assert_eq!(
        actions(dir.path())[1],
        "video_revoke: share the video again"
    );
    assert!(!fs::read_to_string(dir.path().join(FILE))
        .unwrap()
        .contains("key"));
    // Shared again, it is another link.
    share(&relaunched, &relay, &path);
    live(&relaunched);
}

#[test]
fn revoking_during_an_upload_stops_it_and_it_never_opens() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    relay.rule(|_, sub| (sub == "/chunks/2").then_some(None));
    share(&links, &relay, &path);
    until("chunk 2 is tried", || relay.count("PUT /chunks/2") > 0);
    let place = (PROJECT.to_string(), links.video(&path).unwrap());
    let old = links.running().uploads[&place].clone();
    links.revoke(PROJECT, &path, &relay.base, &token()).unwrap();
    relay.plain();
    assert!(links.list(PROJECT).unwrap().is_empty());
    let last = relay.asked().len();
    std::thread::sleep(Duration::from_millis(50));
    // One request may have been on its way as the link ended.
    assert!(relay.asked().len() <= last + 1);
    assert_eq!(relay.open(), 0);
    assert!(links.list(PROJECT).unwrap().is_empty());
    // Shared again, the video goes by its new upload alone, even if the old one is still ending.
    save(&links, &relay, PROJECT, &path).unwrap();
    let asked = relay.asked();
    let tried = links.attempt(&place, &old, &relay.base, &token(), &|| true);
    assert_eq!(tried, Err(End::Over));
    assert_eq!(relay.asked(), asked);
}

#[test]
fn forgetting_a_project_ends_its_videos_and_leaves_other_projects_alone() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let shares = crate::item_shares::Shares::new(dir.path().into());
    let links = shares.videos.clone();
    let whole = recorded(dir.path(), "1", &film(5));
    let going = recorded(dir.path(), "2", &film(6));
    share(&links, &relay, &whole);
    live(&links);
    save(&links, &relay, "other", &whole).unwrap();
    links.go_on(&relay.base, &token(), never()).unwrap();
    until("the other project's opens", || {
        links.list("other").unwrap()[0].status == Status::Live
    });
    relay.rule(|_, sub| (sub == "/chunks/2").then_some(None));
    share(&links, &relay, &going);
    until("an upload is under way", || {
        relay.count("PUT /chunks/2") > 2
    });
    let undo = crate::item_shares::PROJECT_REMOVED;
    shares
        .forget_project(PROJECT, &relay.base, &token(), undo)
        .unwrap();
    relay.plain();
    assert!(links.list(PROJECT).unwrap().is_empty());
    assert_eq!((relay.open(), links.list("other").unwrap().len()), (1, 1));
    let ends = actions(dir.path());
    let ends = ends.iter().filter(|a| a.contains("project was removed"));
    assert_eq!(ends.count(), 2);
}

#[test]
fn a_project_gone_before_this_launch_has_its_videos_ended() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let shares = crate::item_shares::Shares::new(dir.path().into());
    let path = recorded(dir.path(), "1", &film(5));
    share(&shares.videos, &relay, &path);
    live(&shares.videos);
    let kept = || Some(vec![PROJECT.to_string()]);
    shares.forget_removed(kept, &relay.base, &token()).unwrap();
    shares
        .forget_removed(|| None, &relay.base, &token())
        .unwrap();
    assert_eq!(relay.open(), 1);
    let none = || Some(Vec::new());
    shares.forget_removed(none, &relay.base, &token()).unwrap();
    assert_eq!(relay.open(), 0);
    assert!(shares.videos.list(PROJECT).unwrap().is_empty());
}

#[test]
fn a_full_quota_and_a_relay_without_videos_are_said_and_leave_nothing_behind() {
    for (status, code, said) in [
        (403, "video_quota", "5 GB, or 500 videos"),
        (503, "videos_unavailable", "aren't available yet"),
        (413, "video_too_large", "over 250 MB"),
    ] {
        let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
        let links = launch(dir.path());
        let path = recorded(dir.path(), "1", &film(5));
        relay.rule(move |method, _| (method == "POST").then_some(Some((status, code))));
        share(&links, &relay, &path);
        until("it gives up", || only(&links).status == Status::Failed);
        let failed = only(&links);
        assert!(failed.problem.unwrap().contains(said));
        assert_eq!(failed.url, None);
        until("its record goes", || links.load().unwrap().is_empty());
        assert_eq!(relay.count("PUT"), 0);
        assert!(actions(dir.path()).is_empty());
        // Trying again once there is room works.
        relay.plain();
        share(&links, &relay, &path);
        live(&links);
    }
}

#[test]
fn the_days_limit_is_said_and_the_upload_goes_on_after_it() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    relay.rule(|_, sub| (sub == "/chunks/1").then_some(Some((429, "video_day_limit"))));
    share(&links, &relay, &path);
    until("it says why it waits", || {
        let said = only(&links).problem.unwrap_or_default();
        said.contains("Today's limit")
    });
    assert_eq!(only(&links).status, Status::Uploading);
    relay.plain();
    live(&links);
}

#[test]
fn who_can_open_it_changes_on_the_relay_first_and_reads_unconfirmed_until_it_answers() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    let set =
        |to, may: bool| links.set_visibility(PROJECT, &path, to, &relay.base, &token(), &|| may);
    save(&links, &relay, PROJECT, &path).unwrap();
    assert_eq!(set(Visibility::Anyone, true).unwrap_err(), NOT_READY);
    links.go_on(&relay.base, &token(), never()).unwrap();
    let url = live(&links).url;
    assert_eq!(set(Visibility::Anyone, false).unwrap_err(), STOPPED);
    relay.rule(|method, _| (method == "PATCH").then_some(None));
    set(Visibility::Anyone, true).unwrap_err();
    let unsure = only(&links);
    assert_eq!((unsure.unconfirmed, unsure.url), (true, None));
    relay.plain();
    set(Visibility::Anyone, true).unwrap();
    let link = only(&links);
    assert_eq!((link.visibility, link.url), (Visibility::Anyone, url));
    let held = relay.fake.lock().unwrap();
    assert_eq!(held.links.values().next().unwrap().visibility, "anyone");
    drop(held);
    assert_eq!(
        actions(dir.path())[1],
        "video_visibility: limit the link to project members again"
    );
}

#[test]
fn a_link_that_ran_out_is_no_longer_offered() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    share(&links, &relay, &path);
    live(&links);
    let check = || links.check(PROJECT, Some(&path), &relay.base, &token(), &|| true);
    check().unwrap();
    // An answer that isn't the relay's own says nothing about the link.
    relay.rule(|_, _| Some(Some((404, "a proxy's page"))));
    check().unwrap_err();
    assert_eq!(only(&links).status, Status::Live);
    relay.plain();
    for link in relay.fake.lock().unwrap().links.values_mut() {
        link.ended = true;
    }
    check().unwrap();
    assert!(links.list(PROJECT).unwrap().is_empty());
}

#[test]
fn opening_share_forgets_every_link_that_ran_out_past_one_it_cant_ask_about() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    for name in ["1", "2"] {
        let path = recorded(dir.path(), name, &film(5));
        share(&links, &relay, &path);
        until("it is up", || {
            let all = links.list(PROJECT).unwrap();
            all.iter().all(|l| l.status == Status::Live)
        });
    }
    let check = || links.check(PROJECT, None, &relay.base, &token(), &|| true);
    relay.rule(|_, _| Some(None));
    assert!(check().is_err());
    assert_eq!(links.list(PROJECT).unwrap().len(), 2, "nothing was learned");
    relay.plain();
    // The first is on a server Yoke no longer uses.
    let mut saved = links.load().unwrap();
    saved[0].relay = "https://old.example".into();
    links.save(&saved).unwrap();
    for held in relay.fake.lock().unwrap().links.values_mut() {
        held.ended = true;
    }
    assert!(check().is_err());
    let left = links.load().unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].id, saved[0].id);
}

#[test]
fn a_link_revoked_since_the_look_began_keeps_its_record_until_the_relay_confirms() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    share(&links, &relay, &path);
    live(&links);
    let seen = links.load().unwrap().remove(0);
    // The relay ends it, but its answer is lost.
    for held in relay.fake.lock().unwrap().links.values_mut() {
        held.ended = true;
    }
    relay.rule(|_, _| Some(None));
    assert!(links.revoke(PROJECT, &path, &relay.base, &token()).is_err());
    relay.plain();
    links
        .check_one(&seen, &relay.base, &token(), &|| true)
        .unwrap();
    assert_eq!(only(&links).status, Status::Revoking);
}

#[test]
fn a_deleted_room_takes_its_videos_and_their_uploads_with_it() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let whole = recorded(dir.path(), "1", &film(5));
    share(&links, &relay, &whole);
    live(&links);
    relay.rule(|_, sub| (sub == "/chunks/2").then_some(None));
    let cut = recorded(dir.path(), "2", &film(6));
    share(&links, &relay, &cut);
    until("chunk 2 is tried", || relay.count("PUT /chunks/2") > 1);
    let place = (PROJECT.to_string(), links.video(&cut).unwrap());
    let upload = links.running().uploads[&place].clone();

    links.room_ended("another room").unwrap();
    assert_eq!(links.list(PROJECT).unwrap().len(), 2);
    links.room_ended(ROOM).unwrap();
    assert!(links.list(PROJECT).unwrap().is_empty());
    assert!(upload.over());
    assert_eq!(relay.count("DELETE"), 0, "the room took them with it");
    let ended = actions(dir.path());
    let ended = ended
        .iter()
        .filter(|a| *a == "video_revoke: share the video again");
    assert_eq!(ended.count(), 2);
}

#[test]
fn a_refusal_without_the_relays_own_word_is_tried_again() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let path = recorded(dir.path(), "1", &film(5));
    relay.rule(|method, _| (method == "PUT").then_some(Some((403, "a proxy's page"))));
    share(&links, &relay, &path);
    until("it says why it waits", || only(&links).problem.is_some());
    assert_eq!(only(&links).status, Status::Uploading);
    relay.plain();
    live(&links);
}

#[test]
fn only_a_saved_screen_video_of_a_size_the_relay_takes_is_shared() {
    let (dir, relay) = (tempfile::tempdir().unwrap(), Relay::new());
    let links = launch(dir.path());
    let secret = dir.path().join("Yoke-video-1.mp4");
    fs::write(&secret, "elsewhere").unwrap();
    let elsewhere = save(&links, &relay, PROJECT, &secret.display().to_string());
    assert_eq!(elsewhere.unwrap_err(), "That isn't a saved screen video.");
    let link = recorded(dir.path(), "2", b"");
    fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink(&secret, &link).unwrap();
    assert_eq!(save(&links, &relay, PROJECT, &link).unwrap_err(), NO_FILE);
    let large = recorded(dir.path(), "3", b"");
    let file = File::options().write(true).open(&large).unwrap();
    file.set_len(MAX_BYTES + 1).unwrap();
    assert_eq!(
        save(&links, &relay, PROJECT, &large).unwrap_err(),
        VIDEO_TOO_LARGE
    );
    assert!(relay.asked().is_empty());
}

/// The host's half of dev/sharedVideo.check.mjs, which runs it against the real relay on loopback
/// when YOKE_HOST_TESTS names this test program: shares the video given there, prints its link,
/// and revokes it on the next line it reads.
#[test]
#[ignore = "needs the relay that dev/sharedVideo.check.mjs is given"]
fn against_a_local_relay() {
    let env = |name: &str| std::env::var(name).unwrap();
    let (base, room, dir) = (env("YOKE_RELAY"), env("VIDEO_ROOM"), env("VIDEO_DIR"));
    assert!(base.starts_with("http://127.0.0.1:"));
    let host = env("VIDEO_HOST_TOKEN");
    let token: Token = Arc::new(move |_| Ok(host.clone()));
    let room = crate::room::new_room(PROJECT, &base, &room, "org", 0);
    let api = Api::with_token(&room, token.clone());
    let links = launch(Path::new(&dir));
    let path = env("VIDEO_PATH");
    links
        .share(
            PROJECT,
            "Fixture project",
            &path,
            "Recorded on this Mac",
            Visibility::Members,
            &room,
            &api,
            &base,
            &token,
            &|| true,
        )
        .unwrap();
    links.go_on(&base, &token, never()).unwrap();
    println!("LINK {}", live(&links).url.unwrap());
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    links.revoke(PROJECT, &path, &base, &token).unwrap();
    println!("REVOKED");
}
