//! Local access to a recording chosen in the saved-video panel.
use crate::bridge::{BridgeError, Result};
use std::path::{Path, PathBuf};

pub const CAPTION_MAX: usize = 2000;

/// Only the Mac recorder enables local media URLs; its scope starts with no files.
pub fn configure<R: tauri::Runtime>(context: &mut tauri::Context<R>) {
    #[cfg(target_os = "macos")]
    {
        context.config_mut().app.security.asset_protocol.enable = true;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = context;
}

/// Only regular recordings directly in this Mac's video folder, never a link to another file.
pub fn file(dir: &Path, path: &Path) -> Result<PathBuf> {
    let invalid = || BridgeError::Invalid("That isn't a saved screen video.".into());
    if !crate::screen_video::is_video_in(dir, path)
        || !std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_file())
    {
        return Err(invalid());
    }
    let root = dir.canonicalize().map_err(|_| invalid())?;
    let path = path.canonicalize().map_err(|_| invalid())?;
    if path.parent() != Some(root.as_path()) {
        return Err(invalid());
    }
    Ok(path)
}

pub fn caption(text: &str) -> Result<()> {
    if text.chars().count() > CAPTION_MAX {
        return Err(BridgeError::Invalid(format!(
            "Keep the caption within {CAPTION_MAX} characters."
        )));
    }
    Ok(())
}

/// The video is a file item, with the caption as text; neither is posted by copying it.
#[cfg(target_os = "macos")]
pub fn copy(path: &Path, text: &str) -> Result<()> {
    use objc2::runtime::ProtocolObject;
    use objc2_app_kit::{NSPasteboard, NSPasteboardWriting};
    use objc2_foundation::{NSArray, NSString, NSURL};
    caption(text)?;
    objc2::rc::autoreleasepool(|_| {
        let path = NSString::from_str(&path.to_string_lossy());
        let url = NSURL::fileURLWithPath_isDirectory(&path, false);
        let text = NSString::from_str(text);
        let items: [&ProtocolObject<dyn NSPasteboardWriting>; 2] = [
            ProtocolObject::from_ref(&*url),
            ProtocolObject::from_ref(&*text),
        ];
        let items = NSArray::from_slice(&items);
        let board = NSPasteboard::generalPasteboard();
        board.clearContents();
        if !board.writeObjects(&items) {
            return Err(BridgeError::Failed(
                "Couldn't copy the video. Try again.".into(),
            ));
        }
        Ok(())
    })
}

#[cfg(not(target_os = "macos"))]
pub fn copy(_path: &Path, _text: &str) -> Result<()> {
    Err(BridgeError::Invalid(
        "Copying a saved video needs macOS.".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_playback_configuration_starts_with_an_empty_file_scope() {
        let context = crate::app_context();
        let security = serde_json::to_value(&context.config().app.security).unwrap();
        assert_eq!(security["assetProtocol"]["enable"], true);
        assert_eq!(security["assetProtocol"]["scope"], serde_json::json!([]));
        assert!(security["csp"]
            .as_str()
            .unwrap()
            .contains("media-src 'self' data: blob: asset:"));
        let base: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            security["csp"]
                .as_str()
                .unwrap()
                .replace(" asset: http://asset.localhost https://asset.localhost", ""),
            base["app"]["security"]["csp"].as_str().unwrap(),
            "macOS must inherit every CSP directive except its local media sources"
        );
    }

    #[test]
    fn local_access_accepts_only_an_existing_regular_recording() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("screen-videos");
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("Yoke-video-01ABC.mp4");
        assert!(file(&dir, &path).is_err());
        std::fs::write(&path, b"video").unwrap();
        assert_eq!(file(&dir, &path).unwrap(), path.canonicalize().unwrap());
        for bad in [
            d.path().join("Yoke-video-01ABC.mp4"),
            dir.join("other.mp4"),
            dir.join("../screen-videos/Yoke-video-01ABC.mp4"),
        ] {
            assert!(file(&dir, &bad).is_err(), "{}", bad.display());
        }
        let folder = dir.join("Yoke-video-folder.mp4");
        std::fs::create_dir(&folder).unwrap();
        assert!(file(&dir, &folder).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn a_recording_name_cannot_expose_a_symlinked_file() {
        let d = tempfile::tempdir().unwrap();
        let outside = d.path().join("private.txt");
        std::fs::write(&outside, b"private").unwrap();
        let dir = d.path().join("screen-videos");
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("Yoke-video-link.mp4");
        std::os::unix::fs::symlink(&outside, &path).unwrap();
        assert!(file(&dir, &path).is_err());
    }
    #[test]
    fn captions_keep_plain_words_and_are_bounded() {
        assert!(caption("A caption\nwith quotes \" and café").is_ok());
        assert!(caption(&"é".repeat(CAPTION_MAX)).is_ok());
        assert!(caption(&"é".repeat(CAPTION_MAX + 1)).is_err());
    }
}
