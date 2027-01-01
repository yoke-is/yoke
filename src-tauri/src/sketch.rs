//! Local sketch drafts and immutable picture/scene pairs.
use crate::bridge::{BridgeError, Result};
use crate::capture::MAX_DRAWING;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// How long a saved pair may wait to be mentioned in a thread before it counts as abandoned.
/// Staged attachments live only while the app is open, so a week covers a composer left open.
const KEEP_UNSENT: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub scene: String,
    pub note: String,
    /// The chat channel the sketch was drawn in. A draft kept before channels were saved with it
    /// has none, and Send asks where it goes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// The sketch history entry this draft was kept as, so keeping it again updates that entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<String>,
}

pub(crate) fn validate(scene: &str) -> Result<()> {
    if scene.len() > MAX_DRAWING {
        return Err(BridgeError::Invalid(
            "That sketch is too large to keep.".into(),
        ));
    }
    let value: serde_json::Value = serde_json::from_str(scene)
        .map_err(|_| BridgeError::Invalid("That sketch couldn't be read.".into()))?;
    if value.get("type").and_then(|v| v.as_str()) != Some("excalidraw")
        || !value.get("elements").is_some_and(|v| v.is_array())
    {
        return Err(BridgeError::Invalid(
            "That isn't an editable sketch.".into(),
        ));
    }
    Ok(())
}

pub(crate) fn directory(root: &Path) -> Result<PathBuf> {
    let dir = root.join("sketches");
    fs::create_dir_all(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    Ok(dir)
}

/// Refuse a sketch's channel that can't be one. None is a sketch whose channel nobody knows.
pub(crate) fn channel_id(channel: Option<&str>) -> Result<()> {
    if channel.is_some_and(|c| c.is_empty() || c.len() > 200) {
        return Err(BridgeError::Invalid(
            "That sketch's channel couldn't be read.".into(),
        ));
    }
    Ok(())
}

/// Each project has a private draft. Reopening reads the file, including after an app restart.
pub fn draft(
    root: &Path,
    project: &str,
    value: Option<Draft>,
    clear: bool,
) -> Result<Option<Draft>> {
    let path = directory(root)?.join(format!("draft-{}.json", crate::canvas::scene_sha(project)));
    if clear {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        return Ok(None);
    }
    if let Some(value) = value {
        validate(&value.scene)?;
        if value.note.len() > 4000 {
            return Err(BridgeError::Invalid(
                "Keep the sketch note under 4,000 bytes.".into(),
            ));
        }
        channel_id(value.channel.as_deref())?;
        crate::store::write_json(&path, &value)?;
        return Ok(Some(value));
    }
    match fs::metadata(&path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
        Ok(meta) if meta.len() > (2 * MAX_DRAWING + 32_768) as u64 => {
            return Err(BridgeError::Invalid(
                "That saved sketch is too large to open.".into(),
            ));
        }
        Ok(_) => {}
    }
    let saved: Draft = serde_json::from_slice(&fs::read(path)?)
        .map_err(|_| BridgeError::Invalid("The saved sketch couldn't be read.".into()))?;
    validate(&saved.scene)?;
    Ok(Some(saved))
}

/// Freeze one revision as a raster and editable scene, both durable before returning the PNG path.
pub fn save(root: &Path, png: &[u8], scene: &str) -> Result<PathBuf> {
    validate(scene)?;
    if png.len() > MAX_DRAWING || !png.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(BridgeError::Invalid(
            "That sketch picture must be a PNG under 20 MB.".into(),
        ));
    }
    let dir = directory(root)?;
    let path = dir.join(format!("Sketch-{}.png", ulid::Ulid::new()));
    let editable = path.with_extension("excalidraw");
    let result = write_private(&path, png).and_then(|_| write_private(&editable, scene.as_bytes()));
    if let Err(error) = result {
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&editable);
        return Err(error.into());
    }
    // Housekeeping only: a failed sweep must not lose the attachment just made.
    let _ = prune(root, &dir, SystemTime::now());
    Ok(path)
}

/// The saved pictures of the sketches `ids`, the composer's own list of what it attached, in order.
pub(crate) fn sent_pictures(root: &Path, ids: &[String]) -> Vec<PathBuf> {
    let dir = root.join("sketches");
    if ids.is_empty() || !fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
        return Vec::new();
    }
    let regular = |p: &Path| fs::symlink_metadata(p).is_ok_and(|m| m.is_file());
    let mut pictures = Vec::new();
    for id in ids {
        // A ULID as `save` writes it, so an id names one file in the folder and nothing else.
        if !ulid::Ulid::from_string(id).is_ok_and(|u| u.to_string() == *id) {
            continue;
        }
        let picture = dir.join(format!("Sketch-{id}.png"));
        if regular(&picture)
            && regular(&picture.with_extension("excalidraw"))
            && !pictures.contains(&picture)
        {
            pictures.push(picture);
        }
    }
    pictures
}

/// The editable scene attached as sketch `id`, to open in the editor again.
pub fn scene(root: &Path, id: &str) -> Result<String> {
    let picture = sent_pictures(root, &[id.to_string()])
        .pop()
        .ok_or_else(|| BridgeError::Invalid("its drawing isn't on this Mac.".into()))?;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(picture.with_extension("excalidraw"))?;
    let mut bytes = Vec::new();
    file.take(MAX_DRAWING as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_DRAWING {
        return Err(BridgeError::Invalid(
            "that saved sketch is too large to open.".into(),
        ));
    }
    let scene = String::from_utf8(bytes)
        .map_err(|_| BridgeError::Invalid("That sketch couldn't be read.".into()))?;
    validate(&scene)?;
    Ok(scene)
}

/// The attached sketch whose saved picture is exactly `picture`, the newest when several are:
/// what a Library copy of it was made from. None when no saved pair has it.
pub(crate) fn drawn_as(root: &Path, picture: &[u8]) -> Result<Option<String>> {
    let entries = match fs::read_dir(root.join("sketches")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let mut ids = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let id = (name.strip_prefix("Sketch-")).and_then(|n| n.strip_suffix(".png"));
        if let Some(id) = id.filter(|_| {
            (entry.metadata()).is_ok_and(|m| m.is_file() && m.len() == picture.len() as u64)
        }) {
            ids.push(id.to_string());
        }
    }
    ids.sort_unstable_by(|a, b| b.cmp(a));
    for id in ids {
        let saved = sent_pictures(root, std::slice::from_ref(&id)).pop();
        if saved.is_some_and(|path| fs::read(path).is_ok_and(|bytes| bytes == picture)) {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Keep the saved picture at `path` in project `project`'s Library, named `title`, once: None when
/// the Library already took it, even if it was removed there since.
pub(crate) fn keep_in_library(
    store: &crate::store::Store,
    project: &str,
    path: &Path,
    title: &str,
    by: &str,
    now: u64,
) -> std::io::Result<Option<crate::library::Item>> {
    let picture = crate::library::Artifact::Picture {
        path,
        source: crate::library::SKETCHES,
        title: Some(title.trim())
            .filter(|t| !t.is_empty())
            .unwrap_or("Sketch"),
        limit: MAX_DRAWING as u64,
    };
    crate::library::Library::keep_artifact(store, project, picture, by, now)
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Remove `Sketch-<ulid>` files older than `KEEP_UNSENT` that no thread under `root` mentions.
/// A sent sketch's path is in its message text, so a thread that names the stem keeps the pair.
fn prune(root: &Path, dir: &Path, now: SystemTime) -> Result<()> {
    let Some(cutoff) = now.checked_sub(KEEP_UNSENT) else {
        return Ok(());
    };
    let mut stale: Vec<String> = Vec::new();
    for entry in fs::read_dir(dir)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        let Some(stem) = name
            .strip_suffix(".png")
            .or_else(|| name.strip_suffix(".excalidraw"))
        else {
            continue;
        };
        let Some(id) = stem.strip_prefix("Sketch-") else {
            continue;
        };
        if let Ok(id) = ulid::Ulid::from_string(id) {
            if id.datetime() < cutoff && !stale.iter().any(|s| s == stem) {
                stale.push(stem.to_string());
            }
        }
    }
    if stale.is_empty() {
        return Ok(());
    }
    match fs::read_dir(root.join("threads")) {
        Ok(threads) => {
            for entry in threads {
                let entry = entry?;
                if !entry.file_type()?.is_file() {
                    continue;
                }
                // An unreadable thread stops the sweep: nothing is removed that it might name.
                let bytes = fs::read(entry.path())?;
                let text = String::from_utf8_lossy(&bytes);
                stale.retain(|stem| !text.contains(stem.as_str()));
                if stale.is_empty() {
                    return Ok(());
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    for stem in stale {
        for ext in ["png", "excalidraw"] {
            match fs::remove_file(dir.join(format!("{stem}.{ext}"))) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const SCENE: &str = r#"{"type":"excalidraw","elements":[],"files":{}}"#;
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nsynthetic picture";

    /// The id `save` gave the sketch at `path`.
    fn id(path: &Path) -> String {
        let stem = path.file_stem().unwrap().to_str().unwrap();
        stem.strip_prefix("Sketch-").unwrap().to_string()
    }

    #[test]
    fn keeps_each_sketch_named_once_in_order() {
        let root = tempfile::tempdir().unwrap();
        let first = save(root.path(), PNG, SCENE).unwrap();
        let second = save(root.path(), PNG, SCENE).unwrap();
        save(root.path(), PNG, SCENE).unwrap();
        let ids = [id(&first), id(&second), id(&first)];
        assert_eq!(sent_pictures(root.path(), &ids), [first, second]);
        assert!(sent_pictures(root.path(), &[]).is_empty());
    }

    #[test]
    fn does_not_accept_other_names_symlinks_or_incomplete_pairs() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let outside = save(elsewhere.path(), PNG, SCENE).unwrap();
        let file_link = save(root.path(), PNG, SCENE).unwrap();
        fs::remove_file(&file_link).unwrap();
        symlink(&outside, &file_link).unwrap();
        let scene_link = save(root.path(), PNG, SCENE).unwrap();
        fs::remove_file(scene_link.with_extension("excalidraw")).unwrap();
        symlink(
            outside.with_extension("excalidraw"),
            scene_link.with_extension("excalidraw"),
        )
        .unwrap();
        let incomplete = save(root.path(), PNG, SCENE).unwrap();
        fs::remove_file(incomplete.with_extension("excalidraw")).unwrap();
        let kept = save(root.path(), PNG, SCENE).unwrap();
        let ids = [
            id(&outside),
            id(&file_link),
            id(&scene_link),
            id(&incomplete),
            id(&kept).to_lowercase(),
            format!("../sketches/Sketch-{}", id(&kept)),
            String::new(),
        ];
        assert!(sent_pictures(root.path(), &ids).is_empty());

        let linked_root = tempfile::tempdir().unwrap();
        symlink(
            outside.parent().unwrap(),
            linked_root.path().join("sketches"),
        )
        .unwrap();
        assert!(sent_pictures(linked_root.path(), &[id(&outside)]).is_empty());
    }

    #[test]
    fn drafts_reopen_from_disk_and_stay_with_their_project() {
        let root = tempfile::tempdir().unwrap();
        let value = Draft {
            scene: SCENE.into(),
            note: "Move the heading".into(),
            channel: Some("c1".into()),
            entry: Some("01JF0000000000000000000000".into()),
        };
        draft(root.path(), "project-a", Some(value.clone()), false).unwrap();
        assert_eq!(
            draft(root.path(), "project-a", None, false).unwrap(),
            Some(value)
        );
        assert_eq!(draft(root.path(), "project-b", None, false).unwrap(), None);
        draft(root.path(), "project-b", None, true).unwrap();
        assert!(draft(root.path(), "project-a", None, false)
            .unwrap()
            .is_some());
        draft(root.path(), "project-a", None, true).unwrap();
        assert_eq!(draft(root.path(), "project-a", None, false).unwrap(), None);
    }

    #[test]
    fn a_draft_kept_before_channels_were_saved_reopens_with_none() {
        let root = tempfile::tempdir().unwrap();
        let path = directory(root.path())
            .unwrap()
            .join(format!("draft-{}.json", crate::canvas::scene_sha("p")));
        let old = serde_json::json!({ "scene": SCENE, "note": "Move the heading" });
        fs::write(&path, old.to_string()).unwrap();
        let saved = draft(root.path(), "p", None, false).unwrap().unwrap();
        assert_eq!(saved.channel, None);
        assert_eq!(saved.note, "Move the heading");
        let unnamed = Draft {
            channel: Some(String::new()),
            ..saved
        };
        assert!(draft(root.path(), "p", Some(unnamed), false).is_err());
    }

    #[test]
    fn an_attachment_keeps_matching_picture_and_editable_revision() {
        let root = tempfile::tempdir().unwrap();
        let png = b"\x89PNG\r\n\x1a\nsynthetic picture";
        let file = save(root.path(), png, SCENE).unwrap();
        assert_eq!(fs::read(&file).unwrap(), png);
        assert_eq!(
            fs::read_to_string(file.with_extension("excalidraw")).unwrap(),
            SCENE
        );
        assert_ne!(save(root.path(), png, SCENE).unwrap(), file);
        assert!(save(root.path(), png, "<script>bad</script>").is_err());
        assert!(save(root.path(), b"not a picture", SCENE).is_err());
        assert_eq!(fs::read_dir(file.parent().unwrap()).unwrap().count(), 4);
    }

    #[test]
    fn an_attachment_is_readable_only_by_the_person() {
        let root = tempfile::tempdir().unwrap();
        let file = save(root.path(), b"\x89PNG\r\n\x1a\nsynthetic picture", SCENE).unwrap();
        for path in [file.clone(), file.with_extension("excalidraw")] {
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn an_attached_sketch_opens_again_with_the_scene_it_was_saved_with() {
        let root = tempfile::tempdir().unwrap();
        let drawn = r#"{"type":"excalidraw","elements":[{"id":"stroke"}],"files":{}}"#;
        let sketch = id(&save(root.path(), PNG, drawn).unwrap());
        save(root.path(), PNG, SCENE).unwrap();
        assert_eq!(scene(root.path(), &sketch).unwrap(), drawn);
        fs::write(root.path().join("other.excalidraw"), SCENE).unwrap();
        for id in ["../../other", "01JF0000000000000000000000"] {
            let refused = scene(root.path(), id).unwrap_err().to_string();
            assert!(refused.contains("isn't on this Mac"), "{refused}");
        }
    }

    #[test]
    fn a_library_copy_leads_back_to_the_newest_sketch_with_its_drawing() {
        let root = tempfile::tempdir().unwrap();
        assert_eq!(drawn_as(root.path(), PNG).unwrap(), None);
        let other = b"\x89PNG\r\n\x1a\nsynthetic pictura";
        assert_eq!(other.len(), PNG.len());
        let pair = |ulid: &str, png: &[u8]| {
            let picture = directory(root.path())
                .unwrap()
                .join(format!("Sketch-{ulid}.png"));
            fs::write(&picture, png).unwrap();
            fs::write(picture.with_extension("excalidraw"), SCENE).unwrap();
            picture
        };
        pair("01JF0000000000000000000001", PNG);
        let newest = pair("01JF0000000000000000000002", PNG);
        pair("01JF0000000000000000000003", other);
        let found = |png: &[u8]| drawn_as(root.path(), png).unwrap();
        assert_eq!(found(PNG).as_deref(), Some("01JF0000000000000000000002"));
        assert_eq!(found(other).as_deref(), Some("01JF0000000000000000000003"));
        assert_eq!(found(b"\x89PNG\r\n\x1a\nanother one"), None);
        // One whose drawing is gone has nothing to edit.
        fs::remove_file(newest.with_extension("excalidraw")).unwrap();
        assert_eq!(found(PNG).as_deref(), Some("01JF0000000000000000000001"));
    }

    #[test]
    fn an_attached_sketch_is_not_opened_through_a_symlink() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let outside = save(elsewhere.path(), PNG, SCENE).unwrap();
        let linked = save(root.path(), PNG, SCENE).unwrap();
        let editable = linked.with_extension("excalidraw");
        fs::remove_file(&editable).unwrap();
        symlink(outside.with_extension("excalidraw"), &editable).unwrap();
        let refused = scene(root.path(), &id(&linked)).unwrap_err().to_string();
        assert!(refused.contains("isn't on this Mac"), "{refused}");

        let linked_root = tempfile::tempdir().unwrap();
        symlink(
            outside.parent().unwrap(),
            linked_root.path().join("sketches"),
        )
        .unwrap();
        let refused = scene(linked_root.path(), &id(&outside))
            .unwrap_err()
            .to_string();
        assert!(refused.contains("isn't on this Mac"), "{refused}");
    }

    #[test]
    fn a_saved_file_too_large_or_not_a_sketch_is_not_opened() {
        let root = tempfile::tempdir().unwrap();
        let file = save(root.path(), PNG, SCENE).unwrap();
        let editable = file.with_extension("excalidraw");
        let refused = || scene(root.path(), &id(&file)).unwrap_err().to_string();
        fs::File::create(&editable)
            .unwrap()
            .set_len(20 * 1024 * 1024 + 1)
            .unwrap();
        assert!(refused().contains("too large to open"), "{}", refused());
        for (bytes, why) in [
            (&b"plain words"[..], "couldn't be read"),
            (&b"\xff\xfe"[..], "couldn't be read"),
            (
                &br#"{"type":"other","elements":[]}"#[..],
                "isn't an editable sketch",
            ),
            (&br#"{"type":"excalidraw"}"#[..], "isn't an editable sketch"),
        ] {
            fs::write(&editable, bytes).unwrap();
            assert!(refused().contains(why), "{}", refused());
        }
    }

    fn pair(dir: &Path, made: SystemTime) -> String {
        let stem = format!("Sketch-{}", ulid::Ulid::from_datetime(made));
        fs::write(dir.join(format!("{stem}.png")), b"png").unwrap();
        fs::write(dir.join(format!("{stem}.excalidraw")), SCENE).unwrap();
        stem
    }

    #[test]
    fn old_pairs_no_thread_mentions_are_removed_and_the_rest_stay() {
        let root = tempfile::tempdir().unwrap();
        let dir = directory(root.path()).unwrap();
        let now = SystemTime::now();
        let old = now - KEEP_UNSENT - Duration::from_secs(60);
        let abandoned = pair(&dir, old);
        let sent = pair(&dir, old);
        let fresh = pair(&dir, now - Duration::from_secs(60));
        let lone = format!("Sketch-{}", ulid::Ulid::from_datetime(old));
        fs::write(dir.join(format!("{lone}.png")), b"png").unwrap();
        fs::create_dir_all(root.path().join("threads/nested")).unwrap();
        fs::write(
            root.path().join("threads/binary.jsonl"),
            b"\xff\xfe not utf-8",
        )
        .unwrap();
        let line = serde_json::json!({ "text": format!("Attached:\n- {}", dir.join(format!("{sent}.png")).display()) });
        fs::write(root.path().join("threads/p.jsonl"), format!("{line}\n")).unwrap();
        fs::write(dir.join("draft-x.json"), "{}").unwrap();
        prune(root.path(), &dir, now).unwrap();
        let mut left: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        left.sort();
        let mut want = vec!["draft-x.json".to_string()];
        for stem in [&sent, &fresh] {
            want.push(format!("{stem}.excalidraw"));
            want.push(format!("{stem}.png"));
        }
        want.sort();
        assert_eq!(left, want);
        assert!(!dir.join(format!("{abandoned}.png")).exists());
    }

    #[test]
    fn a_new_save_prunes_abandoned_pairs() {
        let root = tempfile::tempdir().unwrap();
        let dir = directory(root.path()).unwrap();
        let abandoned = pair(
            &dir,
            SystemTime::now() - KEEP_UNSENT - Duration::from_secs(60),
        );
        let file = save(root.path(), b"\x89PNG\r\n\x1a\nsynthetic picture", SCENE).unwrap();
        assert!(!dir.join(format!("{abandoned}.png")).exists());
        assert!(!dir.join(format!("{abandoned}.excalidraw")).exists());
        assert!(file.exists());
    }
}
