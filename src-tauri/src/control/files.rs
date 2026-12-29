//! A file on its way from the owner's phone, too big for one command. It comes in parts, sealed as
//! `presence` frames, which the relay passes to this Mac and never stores. They are put together
//! here, and the Mac answers with how much it has, so a dropped connection goes on from there. The
//! command that names the file comes last: until then nothing is shown or kept.

use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// The largest file taken: what a project on another Mac can be sent.
pub const MAX: u64 = crate::capture::MAX_REMOTE;
/// What files still on their way may hold together.
const HELD_MAX: u64 = 5 * MAX;
/// How long one that stopped coming is kept.
const KEEP: Duration = Duration::from_secs(24 * 60 * 60);

/// Some of a file, named by the command that will send it. With no `data` it only asks how much
/// this Mac has.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Part {
    pub id: String,
    pub size: u64,
    pub at: u64,
    #[serde(default)]
    pub data: String,
}

/// A file a command names.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Named {
    pub name: String,
    pub mime: String,
    pub size: u64,
    pub sha256: String,
}

impl Named {
    /// Only sound and video, under a plain name: never something that could run when opened.
    pub fn check(&self) -> Result<(), String> {
        let ext = self.name.rsplit_once('.').map(|(_, e)| e);
        let kind = match ext {
            Some("mp4" | "mov") => "video/",
            Some("m4a" | "mp3" | "wav") => "audio/",
            _ => "",
        };
        let plain = self.name.len() <= 120
            && !self.name.starts_with('.')
            && (self.name.chars())
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'));
        if kind.is_empty() || !self.mime.starts_with(kind) || !plain {
            return Err("This Mac takes only a video or a sound recording from the phone.".into());
        }
        Ok(())
    }
}

pub fn dir(app_dir: &Path) -> PathBuf {
    app_dir.join("phone-files")
}

fn place(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if id.len() > 64 || !crate::seal::valid_id(id) {
        return Err("That file has no usable name.".into());
    }
    Ok(dir.join(id))
}

fn held(path: &Path) -> io::Result<u64> {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => Ok(m.len()),
        Ok(_) => Err(io::Error::other("not a file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(e),
    }
}

/// Add a part, and answer how many bytes of its file this Mac has. A part that isn't the next one
/// changes nothing: the answer tells the phone where to go on.
pub fn take(dir: &Path, part: &Part) -> Result<u64, String> {
    use base64::Engine;
    let path = place(dir, &part.id)?;
    if part.size == 0 || part.size > MAX {
        return Err(format!("That's too big to send: at most {} MB.", MAX >> 20));
    }
    let failed = |e: io::Error| format!("Your Mac couldn't keep the file: {e}");
    let have = held(&path).map_err(failed)?;
    if have == 0 {
        make_room(dir, part.size).map_err(failed)?;
    }
    if part.data.is_empty() || part.at != have {
        return Ok(have);
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(&part.data)
        .map_err(|_| "Part of the file couldn't be read.")?;
    let now = have + bytes.len() as u64;
    if now > part.size {
        return Err("More of the file came than it holds.".into());
    }
    fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(&path)
        .and_then(|mut f| f.write_all(&bytes))
        .map_err(failed)?;
    Ok(now)
}

/// Make the folder, drop files that stopped coming, and refuse a new one there is no room for.
fn make_room(dir: &Path, size: u64) -> io::Result<()> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    let mut total = size;
    for f in fs::read_dir(dir)?.flatten() {
        let Ok(m) = f.metadata() else { continue };
        let age = m.modified().ok();
        let age = age.and_then(|t| SystemTime::now().duration_since(t).ok());
        if age.is_some_and(|a| a > KEEP) {
            let _ = fs::remove_file(f.path());
        } else {
            total += m.len();
        }
    }
    if total > HELD_MAX {
        return Err(io::Error::other("too many files are on their way at once"));
    }
    Ok(())
}

/// The whole file command `id` names, checked against what the phone said it holds.
pub fn whole(dir: &Path, id: &str, named: &Named) -> Result<PathBuf, String> {
    let path = place(dir, id)?;
    let read = || -> io::Result<String> {
        if held(&path)? != named.size {
            return Ok(String::new());
        }
        let mut bytes = Vec::new();
        fs::File::open(&path)?.take(MAX).read_to_end(&mut bytes)?;
        Ok((Sha256::digest(&bytes).iter())
            .map(|b| format!("{b:02x}"))
            .collect())
    };
    match read() {
        Ok(sha) if sha == named.sha256 => Ok(path),
        Ok(_) => Err("The file didn't arrive whole. Try again.".into()),
        Err(e) => Err(format!("Your Mac couldn't read the file: {e}")),
    }
}

/// The chat id of the message command `id` sends with the file at `path`: the same each time that
/// command is carried out, and made when the file's last part came, as its ULID says.
pub fn chat_id(path: &Path, id: &str) -> io::Result<String> {
    let came = fs::metadata(path)?.modified()?;
    let came = came
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_err(io::Error::other)?;
    let digest = Sha256::digest(format!("phone-file/{id}"));
    let rest = u128::from_be_bytes(digest[..16].try_into().unwrap());
    Ok(ulid::Ulid::from_parts(came.as_millis() as u64, rest).to_string())
}

/// A checked file whose message waits for it to be put where the project's agents can read it.
#[derive(Debug, Clone)]
pub struct Waiting {
    pub seq: Option<u64>,
    /// The command, as it came: carried out once the file is there.
    pub body: String,
    pub id: String,
    pub project: String,
    pub path: PathBuf,
    pub file: Named,
}

/// Command `id` is over: its copy here goes.
pub fn drop_file(dir: &Path, id: &str) {
    if let Ok(path) = place(dir, id) {
        let _ = fs::remove_file(path);
    }
}

/// `text` as the phone sent it, without the path this Mac gave the agents, for a message that came
/// with a file from the phone ("Video from iPhone · 0:42 · 5.1 MB").
pub fn for_phone(text: &str) -> &str {
    match text.rsplit_once("\n\nAttached:\n- /") {
        Some((words, path))
            if !path.contains('\n')
                && (words.lines().last()).is_some_and(|l| l.contains(" from iPhone · ")) =>
        {
            words
        }
        _ => text,
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{acks, cmd, control, open, Fake, OWNER};
    use super::super::*;
    use super::*;
    use base64::Engine;
    use serde_json::json;

    fn sha(bytes: &[u8]) -> String {
        (Sha256::digest(bytes).iter())
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn part(id: &str, all: &[u8], at: usize, len: usize) -> serde_json::Value {
        let data = base64::engine::general_purpose::STANDARD.encode(&all[at..at + len]);
        json!({"id": id, "size": all.len(), "at": at, "data": data})
    }

    /// What the Mac answers a frame that carries `file`.
    fn say(c: &mut Control, h: &Fake, from: &str, file: serde_json::Value) -> serde_json::Value {
        let plain = json!({"remote": "file", "file": file}).to_string();
        let body = (c.key).seal(
            Sender::Remote,
            "presence",
            &c.rec.room,
            "remote",
            plain.as_bytes(),
        );
        let f = Wire {
            v: 1,
            from: Some(from.into()),
            device: Some("remote".into()),
            kind: "presence".into(),
            body: Some(body),
            ..Wire::default()
        };
        let out = c.on_frame(f, h);
        out.first()
            .map_or(json!(null), |f| open(c, f)["file"].clone())
    }

    /// Puts the waiting file in its place and carries out its command, as `run`'s thread does.
    fn place(c: Control, h: &dyn Host) -> (Control, Vec<Wire>) {
        let ctl = Mutex::new(c);
        assert!(place_next(&ctl, h, &AtomicBool::new(false)));
        let mut c = ctl.into_inner().unwrap();
        let out = std::mem::take(&mut c.finished);
        (c, out)
    }

    fn op(project: &str, all: &[u8]) -> serde_json::Value {
        json!({"op": "send_file", "project": project, "text": "Use this scene",
            "file": {"name": "Video from iPhone.mp4", "mime": "video/mp4", "size": all.len(), "sha256": sha(all)}})
    }

    #[test]
    fn a_file_comes_in_parts_goes_on_after_a_drop_and_is_sent_with_its_message() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        let clip = b"twenty bytes of clip";
        let id = "QpXo-z_pE3RrkL8MnSw4dg";
        let ask = json!({"id": id, "size": 20, "at": 0});
        assert_eq!(
            say(&mut c, &h, OWNER, ask.clone()),
            json!({"id": id, "have": 0})
        );
        assert_eq!(say(&mut c, &h, OWNER, part(id, clip, 0, 8))["have"], 8);
        // The same part again, or one from further on, adds nothing.
        assert_eq!(say(&mut c, &h, OWNER, part(id, clip, 0, 8))["have"], 8);
        assert_eq!(say(&mut c, &h, OWNER, part(id, clip, 16, 4))["have"], 8);
        // Yoke starts again: it still has the first part.
        c.save().unwrap();
        drop(c);
        let mut c = Control::load(d.path()).unwrap().unwrap();
        c.on_frame(super::super::tests::hello(), &h);
        assert_eq!(say(&mut c, &h, OWNER, ask)["have"], 8);
        assert_eq!(say(&mut c, &h, OWNER, part(id, clip, 8, 12))["have"], 20);
        // The relay brings a command again after a dropped connection: it waits once.
        for _ in 0..2 {
            assert!(c.on_frame(cmd(&c, 1, id, op("P", clip)), &h).is_empty());
        }
        assert_eq!(c.rec.last_seq, 0, "a restart now gets the command again");
        let (mut c, out) = place(c, &h);
        assert_eq!(acks(&c, &out), [json!({"status": "done"})]);
        assert_eq!(c.rec.last_seq, 1);
        assert_eq!(
            h.calls(),
            [
                "place P Video from iPhone.mp4 (20)",
                "send P Use this scene\n\nAttached:\n- /lib/clip.mp4"
            ]
        );
        assert_eq!(fs::read_dir(dir(d.path())).unwrap().count(), 0);
        // The phone never heard: the same command again sends nothing more.
        let out = c.on_frame(cmd(&c, 2, id, op("P", clip)), &h);
        assert_eq!(acks(&c, &out), [json!({"status": "done"})]);
        assert_eq!(h.calls().len(), 2);
        assert!(c.placing.is_empty());
    }

    #[test]
    fn only_the_owners_phone_can_put_a_file_here() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        assert_eq!(
            say(&mut c, &h, "user_other", part("a1", b"clip", 0, 4)),
            json!(null)
        );
        assert!(!dir(d.path()).exists());
    }

    #[test]
    fn a_file_that_is_short_changed_or_not_a_recording_is_refused_and_dropped() {
        let refused = |name: &str, mime: &str, sent: &[u8], said: &[u8], project: &str| {
            let d = tempfile::tempdir().unwrap();
            let (mut c, h) = (control(d.path()), Fake::new());
            say(&mut c, &h, OWNER, part("a1", sent, 0, sent.len()));
            let mut op = op(project, said);
            op["file"]["name"] = name.into();
            op["file"]["mime"] = mime.into();
            let out = c.on_frame(cmd(&c, 1, "a1", op), &h);
            assert!(h.calls().is_empty(), "{name}");
            assert_eq!(fs::read_dir(dir(d.path())).unwrap().count(), 0, "{name}");
            let ack = acks(&c, &out)[0].clone();
            assert_eq!(ack["status"], "refused");
            ack["error"].as_str().unwrap().to_string()
        };
        let (mp4, whole) = ("Video.mp4", "The file didn't arrive whole. Try again.");
        assert_eq!(refused(mp4, "video/mp4", b"cli", b"clip", "P"), whole);
        assert_eq!(refused(mp4, "video/mp4", b"clap", b"clip", "P"), whole);
        assert_eq!(
            refused(mp4, "video/mp4", b"clip", b"clip", "Q"),
            "No such project on this Mac."
        );
        for (name, mime) in [
            ("run.command", "video/mp4"),
            ("page.html", "text/html"),
            ("../up.mp4", "video/mp4"),
            (".mp4", "video/mp4"),
            ("a\nb.mp4", "video/mp4"),
            ("Video.mp4", "text/html"),
        ] {
            assert_eq!(
                refused(name, mime, b"clip", b"clip", "P"),
                "This Mac takes only a video or a sound recording from the phone."
            );
        }
    }

    #[test]
    fn a_file_too_big_or_misnamed_or_one_too_many_is_not_kept() {
        let d = tempfile::tempdir().unwrap();
        let ask = |id: &str, size, data: &str| {
            let (id, data) = (id.to_string(), data.to_string());
            take(
                d.path(),
                &Part {
                    id,
                    size,
                    at: 0,
                    data,
                },
            )
        };
        assert_eq!(
            ask("a", MAX + 1, "").unwrap_err(),
            "That's too big to send: at most 20 MB."
        );
        assert!(ask("a", 0, "").is_err());
        assert!(ask("../a", 4, "Y2xpcA==").is_err());
        assert!(ask("a", 3, "Y2xpcA==")
            .unwrap_err()
            .contains("More of the file"));
        for n in 0..5 {
            let f = fs::File::create(d.path().join(format!("f{n}"))).unwrap();
            f.set_len(MAX).unwrap();
        }
        assert!(ask("a", 4, "Y2xpcA==")
            .unwrap_err()
            .contains("too many files"));
        // One that stopped coming a day ago makes room.
        let old = fs::File::options()
            .write(true)
            .open(d.path().join("f0"))
            .unwrap();
        old.set_modified(SystemTime::now() - KEEP - Duration::from_secs(60))
            .unwrap();
        assert_eq!(ask("a", 4, "Y2xpcA=="), Ok(4));
        assert!(!d.path().join("f0").exists());
    }

    #[test]
    fn the_phone_gets_its_words_back_without_the_macs_path() {
        let words = "Use this scene\n\nVideo from iPhone · 0:42 · 5.1 MB";
        let sent = format!("{words}\n\nAttached:\n- /Users/sam/library/p/files/a.mp4");
        assert_eq!(for_phone(&sent), words);
        for other in [
            "Look\n\nAttached:\n- /tmp/notes.txt".to_string(),
            format!("{sent}\n- /tmp/more.txt"),
            words.to_string(),
        ] {
            assert_eq!(for_phone(&other), other);
        }
    }

    #[test]
    fn the_real_mac_keeps_the_clip_in_the_library_once_and_names_it_for_the_agents() {
        use crate::bridge::tests::Rig;
        let rig = Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let root = rig.bridge.store().dir().to_path_buf();
        let Rig { dir, bridge } = rig;
        let bridge = Arc::new(bridge);
        // As after a restart: nothing remembered but what is on disk.
        let host = || AppHost {
            bridge: Arc::clone(&bridge),
            threads: Arc::new(Threads::new(&root)),
            stop: Arc::new(crate::stop::Stop::load(&root)),
        };
        let words = "Use this scene\n\nVideo from iPhone · 0:42 · 5.1 MB";
        // The file as its last part leaves it, then its command, as a phone sends them.
        let came = SystemTime::now() - Duration::from_secs(5);
        let send = |id: &str, bytes: &[u8]| {
            let mut c = control(&root);
            let part = serde_json::from_value(part(id, bytes, 0, bytes.len())).unwrap();
            take(&super::dir(&root), &part).unwrap();
            let staged = fs::File::options()
                .write(true)
                .open(super::dir(&root).join(id))
                .unwrap();
            staged.set_modified(came).unwrap();
            let mut op = op(&project.id, bytes);
            op["text"] = words.into();
            assert!(c.on_frame(cmd(&c, 1, id, op), &host()).is_empty());
            let (c, out) = place(c, &host());
            assert_eq!(acks(&c, &out), [json!({"status": "done"})]);
        };
        for id in ["QpXo-z_pE3RrkL8MnSw4dg", "QpXo-z_pE3RrkL8MnSw4dg", "again"] {
            send(id, b"clip");
        }
        let library = Library::of(&root, &project.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 1, "the same clip is one item");
        assert_eq!(
            (items[0].title.as_str(), items[0].size),
            ("Video from iPhone.mp4", 4)
        );
        assert_eq!(
            library.bytes(&items[0].id).unwrap(),
            ("video/mp4".into(), b"clip".to_vec())
        );
        let path = library.openable(&items[0].id).unwrap();
        let events = host().threads.poll(&bridge, &project.id).unwrap().events;
        let sent: Vec<&Event> = (events.iter())
            .filter(|e| matches!(e, Event::Sent { .. }))
            .collect();
        assert_eq!(sent.len(), 2, "a command that came twice is one message");
        let Event::Sent { text, id, .. } = sent[0] else {
            unreachable!()
        };
        let id: ulid::Ulid = id.parse().expect("an id others can cite");
        assert!(id.timestamp_ms() <= crate::chat::now_ms());
        // An agent told of the item by its reference gets its path.
        let named = library.with_refs(&format!("Look at lib-{}", items[0].id));
        assert!(named.contains(path.to_str().unwrap()), "{named}");
        assert_eq!(*text, format!("{words}\n\nAttached:\n- {}", path.display()));
        let Event::Sent { text, .. } = phone_event(sent[0]) else {
            unreachable!()
        };
        assert_eq!(text, words);
        let told = fs::read_to_string(dir.path().join("kitchen.log")).unwrap();
        assert!(
            told.contains(path.to_str().unwrap()),
            "the agents are given the file"
        );
        // Removed, then sent again on purpose: a new item, and the old one can still be put back.
        library
            .remove(&items[0].id, "Sam", crate::chat::now_ms())
            .unwrap();
        send("third", b"clip");
        send("fourth", b"clip");
        assert_eq!(library.list().unwrap().len(), 1);
        assert_ne!(library.list().unwrap()[0].id, items[0].id);
    }

    #[test]
    fn a_voice_note_is_kept_as_sound_under_its_own_name() {
        use crate::bridge::tests::Rig;
        let rig = Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let root = rig.bridge.store().dir().to_path_buf();
        let Rig { dir: _dir, bridge } = rig;
        let host = AppHost {
            bridge: Arc::new(bridge),
            threads: Arc::new(Threads::new(&root)),
            stop: Arc::new(crate::stop::Stop::load(&root)),
        };
        let words = "The north gate sticks.\n\nVoice note from iPhone · 3:07 · 1.1 MB";
        let name = "Voice note from iPhone 2026-01-05 at 09.03.m4a";
        let mut c = control(&root);
        let sent = serde_json::from_value(part("n1", b"sound", 0, 5)).unwrap();
        take(&super::dir(&root), &sent).unwrap();
        let mut op = op(&project.id, b"sound");
        op["text"] = words.into();
        op["file"]["name"] = name.into();
        op["file"]["mime"] = "audio/mp4".into();
        assert!(c.on_frame(cmd(&c, 1, "n1", op), &host).is_empty());
        let (c, out) = place(c, &host);
        assert_eq!(acks(&c, &out), [json!({"status": "done"})]);
        let library = Library::of(&root, &project.id).unwrap();
        let item = library.list().unwrap().remove(0);
        assert_eq!(item.title, name);
        assert_eq!(
            library.bytes(&item.id).unwrap(),
            ("audio/mp4".into(), b"sound".to_vec())
        );
        let path = library.openable(&item.id).unwrap();
        assert_eq!(path.extension().unwrap(), "m4a");
        let events = host.threads.poll(&host.bridge, &project.id).unwrap().events;
        let sent = (events.iter())
            .find(|e| matches!(e, Event::Sent { .. }))
            .unwrap();
        let Event::Sent { text, .. } = phone_event(sent) else {
            unreachable!()
        };
        assert_eq!(text, words);
    }

    #[test]
    fn a_copy_to_another_mac_holds_up_neither_the_phone_nor_a_stop() {
        use crate::bridge::tests::Rig;
        let rig = Rig::new();
        // This one never answers.
        let project = rig.project("slow", "chef", "/work/chef");
        rig.add_host("slow");
        let root = rig.bridge.store().dir().to_path_buf();
        let Rig { dir: _dir, bridge } = rig;
        let host = AppHost {
            bridge: Arc::new(bridge),
            threads: Arc::new(Threads::new(&root)),
            stop: Arc::new(crate::stop::Stop::load(&root)),
        };
        let mut c = control(&root);
        let sent = serde_json::from_value(part("a1", b"clip", 0, 4)).unwrap();
        take(&super::dir(&root), &sent).unwrap();
        assert!(c
            .on_frame(cmd(&c, 1, "a1", op(&project.id, b"clip")), &host)
            .is_empty());
        let (ctl, stop) = (Mutex::new(c), AtomicBool::new(false));
        std::thread::scope(|s| {
            let copying = s.spawn(|| place_next(&ctl, &host, &stop));
            let library = Library::of(&root, &project.id).unwrap();
            let until = Instant::now() + Duration::from_secs(20);
            while library.list().unwrap().is_empty() {
                assert!(Instant::now() < until, "the file is kept first");
                std::thread::sleep(Duration::from_millis(10));
            }
            let mut c = ctl.try_lock().expect("the phone's commands go on");
            let ask = cmd(&c, 2, "s1", json!({"op": "stop"}));
            let out = c.on_frame(ask, &host);
            assert_eq!(acks(&c, &out), [json!({"status": "done"})]);
            assert!(!copying.is_finished());
            drop(c);
            stop.store(true, Ordering::Relaxed);
            let stopped = Instant::now();
            assert!(!copying.join().unwrap());
            assert!(stopped.elapsed() < Duration::from_secs(10));
        });
        let c = ctl.into_inner().unwrap();
        assert!(
            c.finished.is_empty() && c.rec.last_seq == 0,
            "it waits for Resume"
        );
        assert!(super::dir(&root).join("a1").exists());
        assert!((host.threads.poll(&host.bridge, &project.id).unwrap().events).is_empty());
    }

    #[test]
    fn a_stop_asked_for_as_the_copy_ends_sends_nothing() {
        let d = tempfile::tempdir().unwrap();
        let (mut c, h) = (control(d.path()), Fake::new());
        say(&mut c, &h, OWNER, part("a1", b"clip", 0, 4));
        c.on_frame(cmd(&c, 1, "a1", op("P", b"clip")), &h);
        c.on_frame(cmd(&c, 2, "s1", json!({"op": "stop"})), &h);
        let ctl = Mutex::new(c);
        assert!(!place_next(&ctl, &h, &AtomicBool::new(false)));
        assert_eq!(h.calls(), ["place P Video from iPhone.mp4 (4)"]);
        assert_eq!(ctl.lock().unwrap().placing.len(), 1);
    }
}
