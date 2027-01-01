//! Every sketch a person kept as a draft or attached, per project, so they can reopen one later.
//! Each entry is a small picture, its editable scene and a line in the project's `index.json`,
//! under `sketches/history/<project hash>/`. An entry stays until its project is forgotten or the
//! person removes it. A removed one leaves the index for `removed.json` and its files stay for
//! [`KEEP_REMOVED_MS`], so Undo can bring it back; each Remove and Undo is a line in
//! `changes.jsonl`.
use crate::bridge::{BridgeError, Result};
use crate::capture::MAX_DRAWING;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

/// The window draws a thumbnail at most 240 px on a side, far under this; it bounds what each
/// listing reads.
const MAX_THUMB: usize = 512 << 10;
const MAX_NAME: usize = 4000;
/// How long a removed sketch can still be brought back.
pub const KEEP_REMOVED_MS: u64 = 24 * 60 * 60 * 1000;

/// Index writes read, change and write one file, so two at once would drop one of them.
static INDEX: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Draft,
    Attached,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Entry {
    pub id: String,
    pub name: String,
    /// None in an entry kept before sketches had names, whose `name` is the note it had.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub kind: Kind,
    /// When it was last kept, in milliseconds since the epoch.
    pub at: u64,
    /// The chat channel it was drawn in; none when that isn't known, as in an entry kept before
    /// channels were saved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
}

/// A line of `removed.json`. One the index lists too isn't removed: the index is written last on a
/// Remove and first on an Undo, so a crash between the two never loses the sketch.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
struct Removed {
    entry: Entry,
    at: u64,
}

/// An entry as the window lists it, with its thumbnail as a `data:` URL when it can be read.
#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Listed {
    #[serde(flatten)]
    pub entry: Entry,
    pub thumb: Option<String>,
}

fn folder(root: &Path, project: &str) -> Result<PathBuf> {
    let history = crate::sketch::directory(root)?.join("history");
    let dir = history.join(crate::canvas::scene_sha(project));
    for d in [&history, &dir] {
        match fs::create_dir(d) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.into()),
        }
        // A link here could point the writes below anywhere: only a real folder is used.
        if !fs::symlink_metadata(d)?.is_dir() {
            return Err(BridgeError::Invalid(
                "The sketch history folder isn't a folder.".into(),
            ));
        }
        fs::set_permissions(d, fs::Permissions::from_mode(0o700))?;
    }
    Ok(dir)
}

fn entry_id(id: &str) -> Result<()> {
    // A ULID as `put` makes it, so an id names one file in the folder and nothing else.
    if ulid::Ulid::from_string(id).is_ok_and(|u| u.to_string() == id) {
        Ok(())
    } else {
        Err(BridgeError::Invalid(
            "That sketch isn't in this project's history.".into(),
        ))
    }
}

fn read_index(dir: &Path) -> Result<Vec<Entry>> {
    Ok(crate::store::read_json(&dir.join("index.json"))?.unwrap_or_default())
}

fn read_removed(dir: &Path) -> Result<Vec<Removed>> {
    Ok(crate::store::read_json(&dir.join("removed.json"))?.unwrap_or_default())
}

fn write_removed(dir: &Path, removed: &[Removed]) -> Result<()> {
    Ok(crate::store::write_json(
        &dir.join("removed.json"),
        &removed,
    )?)
}

fn read_capped(path: &Path, cap: usize) -> std::io::Result<Vec<u8>> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let mut bytes = Vec::new();
    file.take(cap as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > cap {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "too large",
        ));
    }
    Ok(bytes)
}

/// Write via a temp file and rename, so a reader never sees half a file and a link isn't followed.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension(format!("{}.tmp", ulid::Ulid::new()));
    let result = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|_| f.sync_all()))
        .and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// What the window asks to keep: entry `id` again when given and neither attached nor removed, else
/// a new one.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Keep {
    pub id: Option<String>,
    pub name: String,
    pub note: String,
    pub kind: Kind,
    pub scene: String,
    pub channel: Option<String>,
}

/// Keep a sketch and its thumbnail `thumb` (a PNG) in `project`'s history, replacing what entry
/// `keep.id` held when given. The newest kept comes first. An attached entry stays as it was sent,
/// and one the person removed as Undo needs it: a draft that still names either is kept as a new one.
pub fn put(root: &Path, project: &str, keep: Keep, thumb: &[u8], now: u64) -> Result<Entry> {
    let Keep {
        id,
        name,
        note,
        kind,
        scene,
        channel,
    } = keep;
    let scene = scene.as_str();
    crate::sketch::validate(scene)?;
    if thumb.len() > MAX_THUMB || !thumb.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(BridgeError::Invalid(
            "A sketch thumbnail must be a PNG under 512 KB.".into(),
        ));
    }
    if name.len() > MAX_NAME || note.len() > MAX_NAME {
        return Err(BridgeError::Invalid(
            "Keep the sketch name and note under 4,000 bytes each.".into(),
        ));
    }
    crate::sketch::channel_id(channel.as_deref())?;
    if let Some(id) = &id {
        entry_id(id)?;
    }
    let dir = folder(root, project)?;
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    let id = match id {
        Some(id) => {
            let index = read_index(&dir)?;
            let replaces = match index.iter().find(|e| e.id == id) {
                Some(listed) => listed.kind == Kind::Draft,
                // When the removed ones can't be read, this may be one of them.
                None => read_removed(&dir).is_ok_and(|gone| gone.iter().all(|r| r.entry.id != id)),
            };
            replaces.then_some(id)
        }
        None => None,
    };
    let fresh = id.is_none();
    let id = id.unwrap_or_else(|| ulid::Ulid::new().to_string());
    let kept = Entry {
        id: id.clone(),
        name: name.trim().into(),
        note: Some(note.trim().into()),
        kind,
        at: now,
        channel,
    };
    let files = [
        dir.join(format!("{id}.excalidraw")),
        dir.join(format!("{id}.png")),
    ];
    let written = write_private(&files[0], scene.as_bytes())
        .and_then(|_| write_private(&files[1], thumb))
        .map_err(BridgeError::from)
        .and_then(|_| {
            let mut index = read_index(&dir)?;
            index.retain(|e| e.id != id);
            index.insert(0, kept.clone());
            Ok(crate::store::write_json(&dir.join("index.json"), &index)?)
        });
    if let Err(error) = written {
        // A new entry the index doesn't list would never be shown: don't leave its files.
        if fresh {
            for file in &files {
                let _ = fs::remove_file(file);
            }
        }
        return Err(error);
    }
    Ok(kept)
}

/// Where `project`'s sketch history is kept, whether or not it has one.
pub fn kept_in(root: &Path, project: &str) -> PathBuf {
    root.join("sketches")
        .join("history")
        .join(crate::canvas::scene_sha(project))
}

/// Whether `project`'s history lists a sketch or has a drawing in its folder, so forgetting the
/// project would leave the only copy where nothing opens it. Makes no folder.
pub fn held(root: &Path, project: &str) -> Result<bool> {
    let dir = kept_in(root, project);
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    let files = match fs::read_dir(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        files => files?,
    };
    for file in files {
        if file?.path().extension().is_some_and(|e| e == "excalidraw") {
            return Ok(true);
        }
    }
    Ok(!read_index(&dir)?.is_empty())
}

/// Delete a forgotten project's sketch history. A project with none is fine.
pub fn forget_project(root: &Path, project: &str) -> Result<()> {
    let dir = kept_in(root, project);
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
        _ => Ok(()),
    }
}

/// The removed entries of the history in `dir` that the index doesn't list.
fn still_removed(dir: &Path) -> Result<Vec<Removed>> {
    let index = read_index(dir)?;
    let mut removed = read_removed(dir)?;
    removed.retain(|r| !index.iter().any(|e| e.id == r.entry.id));
    Ok(removed)
}

/// Take entry `id` out of `project`'s history, keeping its files so [`restore`] can undo it.
pub fn remove(root: &Path, project: &str, id: &str, by: &str, now: u64) -> Result<Entry> {
    entry_id(id)?;
    let dir = folder(root, project)?;
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    drop_expired(&dir, now)?;
    let mut index = read_index(&dir)?;
    let Some(at) = index.iter().position(|e| e.id == id) else {
        return Err(BridgeError::Invalid(
            "That sketch isn't in this project's history.".into(),
        ));
    };
    let mut removed = still_removed(&dir)?;
    let gone = index.remove(at);
    removed.push(Removed {
        entry: gone.clone(),
        at: now,
    });
    logged(&dir, now, by, "remove", &gone, || {
        write_removed(&dir, &removed)?;
        Ok(crate::store::write_json(&dir.join("index.json"), &index)?)
    })?;
    Ok(gone)
}

/// Put a removed entry back where it was, while its files are still kept.
pub fn restore(root: &Path, project: &str, id: &str, by: &str, now: u64) -> Result<Entry> {
    entry_id(id)?;
    let dir = folder(root, project)?;
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    drop_expired(&dir, now)?;
    let mut removed = still_removed(&dir)?;
    let Some(at) = removed.iter().position(|r| r.entry.id == id && !r.old(now)) else {
        return Err(BridgeError::Invalid(
            "That sketch can't be brought back any more.".into(),
        ));
    };
    let back = removed.remove(at).entry;
    let mut index = read_index(&dir)?;
    let place = index.iter().position(|e| e.at < back.at);
    index.insert(place.unwrap_or(index.len()), back.clone());
    logged(&dir, now, by, "restore", &back, || {
        Ok(crate::store::write_json(&dir.join("index.json"), &index)?)
    })?;
    // It is back once the index lists it; a leftover line here is ignored and dropped later.
    if let Err(e) = write_removed(&dir, &removed) {
        eprintln!("yoke: couldn't tidy the removed sketches: {e:?}");
    }
    Ok(back)
}

/// The entries of `project` that can still be brought back, last removed first.
pub fn removed(root: &Path, project: &str, now: u64) -> Result<Vec<Entry>> {
    let dir = folder(root, project)?;
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    drop_expired(&dir, now)?;
    let removed = still_removed(&dir)?;
    Ok(removed
        .into_iter()
        .rev()
        .filter(|r| !r.old(now))
        .map(|r| r.entry)
        .collect())
}

/// Delete the files of every project's sketches removed over a day ago, for a Yoke that was closed
/// when their day ended, and what a write cut short left behind: a `.tmp` can hold a drawing or a
/// name that nothing lists. One under an hour old may be another copy of Yoke's, still writing.
pub fn drop_all_expired(root: &Path, now: u64) {
    let history = root.join("sketches").join("history");
    if !fs::symlink_metadata(&history).is_ok_and(|m| m.is_dir()) {
        return;
    }
    let hour_ago = SystemTime::now() - Duration::from_secs(3600);
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    for project in fs::read_dir(&history).into_iter().flatten().flatten() {
        if project.file_type().is_ok_and(|t| t.is_dir()) {
            if let Err(e) = drop_expired(&project.path(), now) {
                eprintln!("yoke: couldn't delete a project's removed sketches: {e:?}");
            }
            for file in fs::read_dir(project.path()).into_iter().flatten().flatten() {
                let old = |m: fs::Metadata| m.modified().is_ok_and(|at| at < hour_ago);
                if file.path().extension().is_some_and(|ext| ext == "tmp")
                    && file.metadata().is_ok_and(old)
                {
                    let _ = fs::remove_file(file.path());
                }
            }
        }
    }
}

impl Removed {
    fn old(&self, now: u64) -> bool {
        now.saturating_sub(self.at) >= KEEP_REMOVED_MS
    }
}

/// Delete the files of entries removed over a day ago. One whose files can't be deleted keeps its
/// line, so the next pass tries again.
fn drop_expired(dir: &Path, now: u64) -> Result<()> {
    let before = read_removed(dir)?;
    if before.is_empty() {
        return Ok(());
    }
    let mut kept = still_removed(dir)?;
    kept.retain(|r| {
        !r.old(now)
            || entry_id(&r.entry.id).is_ok()
                && ["excalidraw", "png"].iter().any(|ext| {
                    let file = dir.join(format!("{}.{ext}", r.entry.id));
                    fs::remove_file(file).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound)
                })
    });
    if kept != before {
        write_removed(dir, &kept)?;
    }
    Ok(())
}

/// Record a change before making it with `change`; when either fails the line is taken back. The
/// line names the sketch by its id only: its name may be what the person wants gone.
fn logged(
    dir: &Path,
    at: u64,
    by: &str,
    op: &str,
    entry: &Entry,
    change: impl FnOnce() -> Result<()>,
) -> Result<()> {
    use std::io::Write;
    let line =
        serde_json::json!({ "at": at, "by": by, "op": op, "sketch": entry.id, "kind": entry.kind });
    let mut log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(dir.join("changes.jsonl"))?;
    let len = log.metadata()?.len();
    let result = log
        .write_all(format!("{line}\n").as_bytes())
        .and_then(|_| log.sync_data())
        .map_err(BridgeError::from)
        .and_then(|_| change());
    if result.is_err() {
        if let Err(e) = log.set_len(len) {
            eprintln!("yoke: couldn't take back a sketch history log line: {e}");
        }
    }
    result
}

/// `project`'s history, newest first. An entry whose thumbnail can't be read is listed without one.
pub fn list(root: &Path, project: &str) -> Result<Vec<Listed>> {
    use base64::Engine;
    let dir = folder(root, project)?;
    let index = {
        let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
        read_index(&dir)?
    };
    Ok(index
        .into_iter()
        .filter(|e| entry_id(&e.id).is_ok())
        .map(|entry| {
            let thumb = read_capped(&dir.join(format!("{}.png", entry.id)), MAX_THUMB)
                .ok()
                .filter(|b| b.starts_with(b"\x89PNG\r\n\x1a\n"))
                .map(|b| {
                    format!(
                        "data:image/png;base64,{}",
                        base64::engine::general_purpose::STANDARD.encode(b)
                    )
                });
            Listed { entry, thumb }
        })
        .collect())
}

/// The editable scene of entry `id` in `project`'s history, to open in the editor again.
pub fn scene(root: &Path, project: &str, id: &str) -> Result<String> {
    entry_id(id)?;
    let dir = folder(root, project)?;
    let bytes = match read_capped(&dir.join(format!("{id}.excalidraw")), MAX_DRAWING) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => {
            return Err(BridgeError::Invalid(
                "That saved sketch is too large to open.".into(),
            ))
        }
        Err(_) => {
            return Err(BridgeError::Invalid(
                "That sketch's drawing isn't on this Mac.".into(),
            ))
        }
    };
    let scene = String::from_utf8(bytes)
        .map_err(|_| BridgeError::Invalid("That sketch couldn't be read.".into()))?;
    crate::sketch::validate(&scene)?;
    Ok(scene)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nthumb";

    #[allow(clippy::too_many_arguments)]
    fn keep(
        root: &Path,
        project: &str,
        id: Option<String>,
        name: &str,
        kind: Kind,
        scene: &str,
        thumb: &[u8],
        now: u64,
    ) -> Result<Entry> {
        let keep = Keep {
            id,
            name: name.into(),
            note: String::new(),
            kind,
            scene: scene.into(),
            channel: None,
        };
        put(root, project, keep, thumb, now)
    }
    fn drawn(id: &str) -> String {
        format!(r#"{{"type":"excalidraw","elements":[{{"id":"{id}"}}],"files":{{}}}}"#)
    }

    #[test]
    fn keeps_every_sketch_newest_first_and_updates_one_kept_again() {
        let root = tempfile::tempdir().unwrap();
        let first = keep(
            root.path(),
            "p",
            None,
            "Bigger logo",
            Kind::Draft,
            &drawn("a"),
            PNG,
            1,
        )
        .unwrap();
        let second = keep(
            root.path(),
            "p",
            None,
            "Red button",
            Kind::Attached,
            &drawn("b"),
            PNG,
            2,
        )
        .unwrap();
        let names = |root: &Path| -> Vec<(String, Kind)> {
            list(root, "p")
                .unwrap()
                .into_iter()
                .map(|l| (l.entry.name, l.entry.kind))
                .collect()
        };
        assert_eq!(
            names(root.path()),
            [
                ("Red button".to_string(), Kind::Attached),
                ("Bigger logo".to_string(), Kind::Draft)
            ]
        );
        keep(
            root.path(),
            "p",
            Some(first.id.clone()),
            "Bigger logo, left",
            Kind::Attached,
            &drawn("c"),
            PNG,
            3,
        )
        .unwrap();
        assert_eq!(
            names(root.path()),
            [
                ("Bigger logo, left".to_string(), Kind::Attached),
                ("Red button".to_string(), Kind::Attached)
            ]
        );
        assert_eq!(scene(root.path(), "p", &first.id).unwrap(), drawn("c"));
        assert_eq!(scene(root.path(), "p", &second.id).unwrap(), drawn("b"));
        let listed = list(root.path(), "p").unwrap();
        assert_eq!(
            listed[0].thumb.as_deref(),
            Some("data:image/png;base64,iVBORw0KGgp0aHVtYg==")
        );
        assert_eq!(listed[0].entry.at, 3);
    }

    #[test]
    fn keeps_a_note_beside_the_name_and_lists_an_entry_kept_before_there_was_one() {
        let root = tempfile::tempdir().unwrap();
        let dir = folder(root.path(), "p").unwrap();
        let old = r#"[{"id":"01JF0000000000000000000000","name":"Move it","kind":"draft","at":1}]"#;
        fs::write(dir.join("index.json"), old).unwrap();
        let named = Keep {
            id: None,
            name: "Header".into(),
            note: " Make it wider ".into(),
            kind: Kind::Draft,
            scene: drawn("a"),
            channel: None,
        };
        put(root.path(), "p", named.clone(), PNG, 2).unwrap();
        let kept: Vec<_> = (list(root.path(), "p").unwrap().into_iter())
            .map(|l| (l.entry.name, l.entry.note))
            .collect();
        assert_eq!(
            kept,
            [
                ("Header".to_string(), Some("Make it wider".to_string())),
                ("Move it".to_string(), None)
            ]
        );
        let long = Keep {
            note: "x".repeat(4001),
            ..named
        };
        assert!(put(root.path(), "p", long, PNG, 3).is_err());
    }

    #[test]
    fn an_attached_sketch_is_never_written_over() {
        let root = tempfile::tempdir().unwrap();
        let p = root.path();
        let put = |id, kind, drawing: &str, now| {
            keep(p, "p", id, "Logo", kind, &drawn(drawing), PNG, now).unwrap()
        };
        let draft = put(None, Kind::Draft, "a", 1);
        let sent = put(Some(draft.id.clone()), Kind::Attached, "a", 2);
        assert_eq!(sent.id, draft.id, "the draft became the attached sketch");
        // Its draft wasn't cleared, so it still names that entry when the sketch opens again.
        let later = put(Some(sent.id.clone()), Kind::Draft, "b", 3);
        assert_ne!(later.id, sent.id);
        let resent = put(Some(sent.id.clone()), Kind::Attached, "c", 4);
        assert_eq!(scene(p, "p", &sent.id).unwrap(), drawn("a"));
        assert_eq!(scene(p, "p", &later.id).unwrap(), drawn("b"));
        assert_eq!(scene(p, "p", &resent.id).unwrap(), drawn("c"));
        let listed: Vec<_> = (list(p, "p").unwrap().into_iter())
            .map(|l| (l.entry.id, l.entry.kind, l.entry.at))
            .collect();
        let line = |e: &Entry| (e.id.clone(), e.kind, e.at);
        assert_eq!(listed, [line(&resent), line(&later), line(&sent)]);
    }

    #[test]
    fn keeps_the_channel_and_lists_an_entry_kept_before_there_was_one() {
        let root = tempfile::tempdir().unwrap();
        let p = root.path();
        let old = r#"[{"id":"01JF0000000000000000000000","name":"Logo","kind":"draft","at":1}]"#;
        fs::write(folder(p, "p").unwrap().join("index.json"), old).unwrap();
        let drawn_in = |channel: &str| Keep {
            id: None,
            name: "Plan".into(),
            note: String::new(),
            kind: Kind::Attached,
            scene: drawn("a"),
            channel: Some(channel.into()),
        };
        put(p, "p", drawn_in("c1"), PNG, 2).unwrap();
        let channels: Vec<_> = (list(p, "p").unwrap().into_iter())
            .map(|l| l.entry.channel)
            .collect();
        assert_eq!(channels, [Some("c1".to_string()), None]);
        for refused in [String::new(), "x".repeat(201)] {
            assert!(put(p, "p", drawn_in(&refused), PNG, 3).is_err());
        }
        assert_eq!(list(p, "p").unwrap().len(), 2);
    }

    #[test]
    fn each_project_has_its_own_history() {
        let root = tempfile::tempdir().unwrap();
        let kept = keep(root.path(), "a", None, "", Kind::Draft, &drawn("a"), PNG, 1).unwrap();
        assert!(list(root.path(), "b").unwrap().is_empty());
        let refused = scene(root.path(), "b", &kept.id).unwrap_err().to_string();
        assert!(refused.contains("isn't on this Mac"), "{refused}");
    }

    #[test]
    fn refuses_names_that_are_not_its_own_ids_and_bad_files() {
        let root = tempfile::tempdir().unwrap();
        for id in ["../../index", "01jf0000000000000000000000", ""] {
            let refused = scene(root.path(), "p", id).unwrap_err().to_string();
            assert!(
                refused.contains("isn't in this project's history"),
                "{id}: {refused}"
            );
            assert!(keep(
                root.path(),
                "p",
                Some(id.into()),
                "",
                Kind::Draft,
                &drawn("a"),
                PNG,
                1
            )
            .is_err());
        }
        assert!(keep(
            root.path(),
            "p",
            None,
            "",
            Kind::Draft,
            &drawn("a"),
            b"GIF89a",
            1
        )
        .unwrap_err()
        .to_string()
        .contains("must be a PNG"));
        assert!(keep(root.path(), "p", None, "", Kind::Draft, "{}", PNG, 1)
            .unwrap_err()
            .to_string()
            .contains("isn't an editable sketch"));
        assert!(list(root.path(), "p").unwrap().is_empty());
    }

    #[test]
    fn forgetting_a_project_deletes_only_its_history() {
        let root = tempfile::tempdir().unwrap();
        keep(root.path(), "a", None, "", Kind::Draft, &drawn("a"), PNG, 1).unwrap();
        keep(root.path(), "b", None, "", Kind::Draft, &drawn("b"), PNG, 1).unwrap();
        forget_project(root.path(), "a").unwrap();
        assert!(list(root.path(), "a").unwrap().is_empty());
        assert_eq!(list(root.path(), "b").unwrap().len(), 1);
        forget_project(root.path(), "never-had-one").unwrap();
    }

    #[test]
    fn a_history_is_held_while_it_lists_a_sketch_or_has_a_drawing() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        assert!(!held(root, "p").unwrap());
        assert!(!root.join("sketches").exists(), "asking makes no folder");
        // Opening the editor lists the history, which makes its folder.
        assert!(list(root, "p").unwrap().is_empty());
        assert!(!held(root, "p").unwrap());

        let entry = keep(root, "p", None, "Logo", Kind::Draft, &drawn("a"), PNG, 1).unwrap();
        assert!(held(root, "p").unwrap());
        assert!(!held(root, "other").unwrap());
        // The index alone, or a drawing alone, may be all that is left of one.
        let dir = folder(root, "p").unwrap();
        let drawing = dir.join(format!("{}.excalidraw", entry.id));
        let bytes = fs::read(&drawing).unwrap();
        fs::remove_file(&drawing).unwrap();
        assert!(held(root, "p").unwrap());
        fs::write(&drawing, bytes).unwrap();
        fs::write(dir.join("index.json"), "[]").unwrap();
        assert!(held(root, "p").unwrap());
        fs::remove_file(&drawing).unwrap();
        assert!(!held(root, "p").unwrap());
        // One that can't be looked into isn't taken for empty.
        fs::remove_dir_all(&dir).unwrap();
        fs::write(&dir, "").unwrap();
        assert!(held(root, "p").is_err());
    }

    #[test]
    fn keeps_at_once_from_two_windows_each_land_in_the_index() {
        let root = tempfile::tempdir().unwrap();
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let root = root.path().to_path_buf();
                std::thread::spawn(move || {
                    keep(
                        &root,
                        "p",
                        None,
                        "",
                        Kind::Draft,
                        &drawn(&i.to_string()),
                        PNG,
                        i,
                    )
                    .unwrap();
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert_eq!(list(root.path(), "p").unwrap().len(), 8);
    }

    #[test]
    fn refuses_a_long_name_and_keeps_an_id_it_has_not_seen_as_new() {
        let root = tempfile::tempdir().unwrap();
        let long = "x".repeat(4001);
        let refused = keep(
            root.path(),
            "p",
            None,
            &long,
            Kind::Draft,
            &drawn("a"),
            PNG,
            1,
        );
        assert!(refused
            .unwrap_err()
            .to_string()
            .contains("under 4,000 bytes each"));
        let id = "01JF0000000000000000000000".to_string();
        keep(
            root.path(),
            "p",
            Some(id.clone()),
            " Logo ",
            Kind::Draft,
            &drawn("a"),
            PNG,
            1,
        )
        .unwrap();
        let listed = list(root.path(), "p").unwrap();
        assert_eq!(
            (listed[0].entry.id.as_str(), listed[0].entry.name.as_str()),
            (id.as_str(), "Logo")
        );
    }

    #[test]
    fn a_thumbnail_over_the_cap_is_refused_and_an_old_one_is_listed_without_it() {
        let root = tempfile::tempdir().unwrap();
        let at_cap = [PNG, &vec![0; MAX_THUMB - PNG.len()]].concat();
        let kept = keep(
            root.path(),
            "p",
            None,
            "",
            Kind::Draft,
            &drawn("a"),
            &at_cap,
            1,
        )
        .unwrap();
        let over = [at_cap.as_slice(), b"x"].concat();
        let refused = keep(
            root.path(),
            "p",
            None,
            "",
            Kind::Draft,
            &drawn("a"),
            &over,
            1,
        );
        assert!(refused.unwrap_err().to_string().contains("under 512 KB"));
        assert!(list(root.path(), "p").unwrap()[0].thumb.is_some());
        // One written before the cap was lowered is still listed, without its picture.
        let dir = folder(root.path(), "p").unwrap();
        fs::write(dir.join(format!("{}.png", kept.id)), &over).unwrap();
        let listed = list(root.path(), "p").unwrap();
        assert_eq!((listed.len(), listed[0].thumb.is_none()), (1, true));
    }

    #[test]
    fn a_scene_is_not_read_through_a_symlink() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let kept = keep(root.path(), "p", None, "", Kind::Draft, &drawn("a"), PNG, 1).unwrap();
        let dir = folder(root.path(), "p").unwrap();
        let outside = root.path().join("outside.excalidraw");
        fs::write(&outside, drawn("secret")).unwrap();
        let editable = dir.join(format!("{}.excalidraw", kept.id));
        fs::remove_file(&editable).unwrap();
        symlink(&outside, &editable).unwrap();
        let refused = scene(root.path(), "p", &kept.id).unwrap_err().to_string();
        assert!(refused.contains("isn't on this Mac"), "{refused}");
    }

    #[test]
    fn the_prune_of_unsent_attachments_leaves_history_alone() {
        let root = tempfile::tempdir().unwrap();
        let kept = keep(
            root.path(),
            "p",
            None,
            "",
            Kind::Attached,
            &drawn("a"),
            PNG,
            1,
        )
        .unwrap();
        // Saving an attachment sweeps old unsent pairs out of `sketches/`; history is a folder below it.
        crate::sketch::save(root.path(), PNG, &drawn("b")).unwrap();
        assert_eq!(scene(root.path(), "p", &kept.id).unwrap(), drawn("a"));
    }

    /// Keep a draft called `name`, and its id.
    fn kept(root: &Path, name: &str, at: u64) -> String {
        keep(root, "p", None, name, Kind::Draft, &drawn(name), PNG, at)
            .unwrap()
            .id
    }
    fn listed(root: &Path) -> Vec<String> {
        let all = list(root, "p").unwrap();
        all.into_iter().map(|l| l.entry.name).collect()
    }
    fn files_of(root: &Path, id: &str) -> usize {
        let dir = folder(root, "p").unwrap();
        ["excalidraw", "png"]
            .iter()
            .filter(|ext| dir.join(format!("{id}.{ext}")).exists())
            .count()
    }
    fn log(root: &Path) -> String {
        fs::read_to_string(folder(root, "p").unwrap().join("changes.jsonl")).unwrap_or_default()
    }

    #[test]
    fn a_removed_sketch_comes_back_where_it_was_within_a_day() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        kept(root, "old", 1);
        let id = kept(root, "secret plan", 2);
        kept(root, "new", 3);
        remove(root, "p", &id, "Ada", 10).unwrap();
        assert_eq!(listed(root), ["new", "old"]);
        let names = |now| -> Vec<String> {
            let gone = removed(root, "p", now).unwrap();
            gone.into_iter().map(|e| e.name).collect()
        };
        assert_eq!(names(11), ["secret plan"]);
        restore(root, "p", &id, "Ada", 9 + KEEP_REMOVED_MS).unwrap();
        assert_eq!(listed(root), ["new", "secret plan", "old"]);
        assert_eq!(scene(root, "p", &id).unwrap(), drawn("secret plan"));
        assert!(names(12).is_empty());
        let lines: Vec<serde_json::Value> = log(root)
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(
            lines,
            [
                serde_json::json!({ "at": 10, "by": "Ada", "op": "remove", "sketch": id, "kind": "draft" }),
                serde_json::json!({ "at": 9 + KEEP_REMOVED_MS, "by": "Ada", "op": "restore", "sketch": id, "kind": "draft" }),
            ]
        );
    }

    #[test]
    fn a_day_after_its_removal_a_sketch_and_its_files_are_gone_for_good() {
        let opened = |root: &Path, now| drop(removed(root, "p", now).unwrap());
        for at_launch in [false, true] {
            let root = tempfile::tempdir().unwrap();
            let root = root.path();
            let id = kept(root, "secret plan", 1);
            let stays = kept(root, "logo", 2);
            remove(root, "p", &id, "Ada", 10).unwrap();
            let drop = |now| match at_launch {
                true => drop_all_expired(root, now),
                false => opened(root, now),
            };
            drop(9 + KEEP_REMOVED_MS);
            assert_eq!(files_of(root, &id), 2, "kept for its day");
            drop(10 + KEEP_REMOVED_MS);
            assert_eq!(files_of(root, &id), 0);
            assert_eq!(files_of(root, &stays), 2);
            let dir = folder(root, "p").unwrap();
            for file in ["index.json", "removed.json", "changes.jsonl"] {
                let text = fs::read_to_string(dir.join(file)).unwrap();
                assert!(!text.contains("secret plan"), "{file}: {text}");
            }
            assert!(restore(root, "p", &id, "Ada", 10 + KEEP_REMOVED_MS).is_err());
        }
    }

    #[test]
    fn undo_is_refused_at_the_end_of_the_day_even_when_the_files_are_still_there() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let id = kept(root, "logo", 1);
        remove(root, "p", &id, "Ada", 10).unwrap();
        // A folder where the picture was can't be deleted as a file: the line stays for a retry.
        let picture = folder(root, "p").unwrap().join(format!("{id}.png"));
        fs::remove_file(&picture).unwrap();
        fs::create_dir(&picture).unwrap();
        let late = 10 + KEEP_REMOVED_MS;
        assert!(removed(root, "p", late).unwrap().is_empty());
        assert!(restore(root, "p", &id, "Ada", late).is_err());
        fs::remove_dir(&picture).unwrap();
        assert_eq!(read_removed(&folder(root, "p").unwrap()).unwrap().len(), 1);
        drop_all_expired(root, late);
        assert_eq!(read_removed(&folder(root, "p").unwrap()).unwrap().len(), 0);
    }

    #[test]
    fn an_attached_sketch_that_was_removed_and_brought_back_is_still_never_written_over() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let put = |id: Option<&str>, kind, drawing: &str, now| {
            let id = id.map(String::from);
            keep(root, "p", id, "Logo", kind, &drawn(drawing), PNG, now).unwrap()
        };
        let sent = put(None, Kind::Attached, "sent", 1);
        remove(root, "p", &sent.id, "Ada", 10).unwrap();
        let while_removed = put(Some(&sent.id), Kind::Draft, "later", 20);
        assert_ne!(while_removed.id, sent.id);
        restore(root, "p", &sent.id, "Ada", 30).unwrap();
        let once_back = put(Some(&sent.id), Kind::Draft, "last", 40);
        assert_ne!(once_back.id, sent.id);
        assert_eq!(scene(root, "p", &sent.id).unwrap(), drawn("sent"));
        let kinds: Vec<_> = (list(root, "p").unwrap().into_iter())
            .map(|l| (l.entry.id, l.entry.kind))
            .collect();
        assert_eq!(
            kinds,
            [
                (once_back.id, Kind::Draft),
                (while_removed.id, Kind::Draft),
                (sent.id, Kind::Attached)
            ]
        );
    }

    #[test]
    fn keeping_a_removed_sketch_again_makes_a_new_one_and_undo_still_has_the_old() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let id = kept(root, "logo", 1);
        remove(root, "p", &id, "Ada", 10).unwrap();
        let again = Some(id.clone());
        let new = keep(
            root,
            "p",
            again,
            "later",
            Kind::Draft,
            &drawn("later"),
            PNG,
            20,
        )
        .unwrap();
        assert_ne!(new.id, id);
        restore(root, "p", &id, "Ada", 30).unwrap();
        assert_eq!(listed(root), ["later", "logo"]);
        assert_eq!(scene(root, "p", &id).unwrap(), drawn("logo"));
        // Back in the list, it is kept again as itself.
        let same = keep(
            root,
            "p",
            Some(id.clone()),
            "logo 2",
            Kind::Draft,
            &drawn("x"),
            PNG,
            40,
        );
        assert_eq!(same.unwrap().id, id);
    }

    #[test]
    fn a_draft_is_kept_when_the_list_of_removed_ones_cant_be_read() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let gone = kept(root, "gone", 1);
        let open = kept(root, "open", 2);
        remove(root, "p", &gone, "Ada", 10).unwrap();
        fs::write(folder(root, "p").unwrap().join("removed.json"), "{").unwrap();
        let again = |id: &str, name: &str, now| {
            let id = Some(id.to_string());
            keep(root, "p", id, name, Kind::Draft, &drawn(name), PNG, now).unwrap()
        };
        // One the index lists isn't removed, so it is still itself.
        assert_eq!(again(&open, "open 2", 20).id, open);
        // Any other may be a removed one, whose files stay as they were.
        assert_ne!(again(&gone, "later", 30).id, gone);
        assert_eq!(listed(root), ["later", "open 2"]);
        assert_eq!(scene(root, "p", &gone).unwrap(), drawn("gone"));
    }

    #[test]
    fn a_remove_or_undo_cut_short_loses_nothing() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let id = kept(root, "logo", 1);
        let dir = folder(root, "p").unwrap();
        let index = fs::read(dir.join("index.json")).unwrap();
        remove(root, "p", &id, "Ada", 10).unwrap();
        // As a crash before the index was written leaves it, or one after an Undo wrote it.
        fs::write(dir.join("index.json"), index).unwrap();
        drop_all_expired(root, 10 + 2 * KEEP_REMOVED_MS);
        assert_eq!(listed(root), ["logo"]);
        assert_eq!(files_of(root, &id), 2);
        assert!(removed(root, "p", 11).unwrap().is_empty());
    }

    #[test]
    fn a_launch_clears_what_a_write_cut_short_left_and_nothing_else() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let id = kept(root, "logo", 1);
        let dir = folder(root, "p").unwrap();
        let left = [
            format!("{id}.{}.tmp", ulid::Ulid::new()),
            "index.json.7.1.tmp".into(),
        ];
        for name in &left {
            fs::write(dir.join(name), "secret plan").unwrap();
        }
        drop_all_expired(root, 2);
        let still = left.iter().all(|name| dir.join(name).exists());
        assert!(still, "one just written may be in use");
        for name in &left {
            let file = fs::File::options()
                .write(true)
                .open(dir.join(name))
                .unwrap();
            file.set_modified(SystemTime::now() - Duration::from_secs(7200))
                .unwrap();
        }
        drop_all_expired(root, 2);
        assert!(left.iter().all(|name| !dir.join(name).exists()));
        assert_eq!(listed(root), ["logo"]);
        assert_eq!(files_of(root, &id), 2);
    }

    #[test]
    fn a_change_that_cant_be_logged_or_saved_changes_nothing() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let id = kept(root, "logo", 1);
        let dir = folder(root, "p").unwrap();
        fs::create_dir(dir.join("changes.jsonl")).unwrap();
        assert!(remove(root, "p", &id, "Ada", 10).is_err());
        assert_eq!(listed(root), ["logo"]);
        fs::remove_dir(dir.join("changes.jsonl")).unwrap();
        fs::create_dir(dir.join("removed.json")).unwrap();
        assert!(remove(root, "p", &id, "Ada", 10).is_err());
        assert_eq!(listed(root), ["logo"]);
        fs::remove_dir(dir.join("removed.json")).unwrap();
        // A change that fails once its line is written takes only that line back.
        remove(root, "p", &id, "Ada", 10).unwrap();
        let before = log(root);
        let full = || Err(BridgeError::Invalid("The disk is full.".into()));
        let gone = Entry {
            id: id.clone(),
            name: "logo".into(),
            note: Some(String::new()),
            kind: Kind::Draft,
            at: 1,
            channel: None,
        };
        assert!(logged(&dir, 11, "Ada", "restore", &gone, full).is_err());
        assert_eq!(log(root), before);
    }

    #[test]
    fn a_removed_sketch_keeps_its_channel_and_undo_brings_it_back_with_it() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let keep = Keep {
            id: None,
            name: "Logo".into(),
            note: String::new(),
            kind: Kind::Draft,
            scene: drawn("a"),
            channel: Some("c1".into()),
        };
        let id = put(root, "p", keep, PNG, 1).unwrap().id;
        remove(root, "p", &id, "Ada", 10).unwrap();
        let gone = removed(root, "p", 11).unwrap();
        assert_eq!(gone[0].channel.as_deref(), Some("c1"));
        restore(root, "p", &id, "Ada", 12).unwrap();
        let back = list(root, "p").unwrap();
        assert_eq!(back[0].entry.channel.as_deref(), Some("c1"));
    }

    #[test]
    fn remove_and_undo_take_only_their_own_projects_entries() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let id = kept(root, "logo", 1);
        for bad in ["../index", "", "01MAA00000000000000000000A"] {
            assert!(remove(root, "p", bad, "Ada", 10).is_err(), "{bad}");
            assert!(restore(root, "p", bad, "Ada", 10).is_err(), "{bad}");
        }
        assert!(remove(root, "q", &id, "Ada", 10).is_err());
        remove(root, "p", &id, "Ada", 10).unwrap();
        assert!(restore(root, "q", &id, "Ada", 11).is_err());
        assert_eq!(listed(root), [] as [&str; 0]);
        forget_project(root, "p").unwrap();
        assert!(removed(root, "p", 12).unwrap().is_empty());
    }
}
