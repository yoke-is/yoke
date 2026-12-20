//! Every sketch a person kept as a draft or attached, per project, so they can reopen one later.
//! Each entry is a small picture, its editable scene and a line in the project's `index.json`,
//! under `sketches/history/<project hash>/`. Nothing here is pruned: it stays until removed by hand.
use crate::bridge::{BridgeError, Result};
use crate::capture::MAX_DRAWING;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// A thumbnail is drawn small by the window; this only bounds what the folder will hold.
const MAX_THUMB: usize = 2 << 20;
const MAX_NAME: usize = 4000;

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
    pub kind: Kind,
    /// When it was last kept, in milliseconds since the epoch.
    pub at: u64,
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

/// What the window asks to keep: entry `id` again when given, else a new one.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Keep {
    pub id: Option<String>,
    pub name: String,
    pub kind: Kind,
    pub scene: String,
}

/// Keep a sketch and its thumbnail `thumb` (a PNG) in `project`'s history, replacing what entry
/// `keep.id` held when given. The newest kept comes first.
pub fn put(root: &Path, project: &str, keep: Keep, thumb: &[u8], now: u64) -> Result<Entry> {
    let Keep {
        id,
        name,
        kind,
        scene,
    } = keep;
    let scene = scene.as_str();
    crate::sketch::validate(scene)?;
    if thumb.len() > MAX_THUMB || !thumb.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(BridgeError::Invalid(
            "A sketch thumbnail must be a PNG under 2 MB.".into(),
        ));
    }
    if name.len() > MAX_NAME {
        return Err(BridgeError::Invalid(
            "Keep the sketch name under 4,000 bytes.".into(),
        ));
    }
    let id = match id {
        Some(id) => {
            entry_id(&id)?;
            id
        }
        None => ulid::Ulid::new().to_string(),
    };
    let dir = folder(root, project)?;
    let _guard = INDEX.lock().unwrap_or_else(|e| e.into_inner());
    write_private(&dir.join(format!("{id}.excalidraw")), scene.as_bytes())?;
    write_private(&dir.join(format!("{id}.png")), thumb)?;
    let entry = Entry {
        id: id.clone(),
        name: name.trim().to_string(),
        kind,
        at: now,
    };
    let mut index = read_index(&dir)?;
    index.retain(|e| e.id != id);
    index.insert(0, entry.clone());
    crate::store::write_json(&dir.join("index.json"), &index)?;
    Ok(entry)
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
            kind,
            scene: scene.into(),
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
}
