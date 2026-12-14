//! Local sketch drafts and immutable picture/scene pairs. No path comes from the webview.
use crate::bridge::{BridgeError, Result};
use crate::capture::MAX_DRAWING;
use serde::{Deserialize, Serialize};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Draft {
    pub scene: String,
    pub note: String,
}

fn validate(scene: &str) -> Result<()> {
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

fn directory(root: &Path) -> Result<PathBuf> {
    let dir = root.join("sketches");
    fs::create_dir_all(&dir)?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?;
    Ok(dir)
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
    let path = directory(root)?.join(format!("Sketch-{}.png", ulid::Ulid::new()));
    let editable = path.with_extension("excalidraw");
    let result = fs::write(&path, png).and_then(|_| fs::write(&editable, scene));
    if let Err(error) = result {
        let _ = fs::remove_file(&path);
        let _ = fs::remove_file(&editable);
        return Err(error.into());
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    const SCENE: &str = r#"{"type":"excalidraw","elements":[],"files":{}}"#;

    #[test]
    fn drafts_reopen_from_disk_and_stay_with_their_project() {
        let root = tempfile::tempdir().unwrap();
        let value = Draft {
            scene: SCENE.into(),
            note: "Move the heading".into(),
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
}
