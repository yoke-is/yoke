//! Open the system share sheet for an image or saved video, with its caption.

use crate::{bridge::BridgeError, selection_image::Rect};

#[cfg(target_os = "macos")]
pub(crate) use mac::{show, show_file};

#[cfg(not(target_os = "macos"))]
pub(crate) async fn show(
    _window: tauri::WebviewWindow,
    _picture: String,
    _caption: String,
    _rect: Rect,
) -> Result<(), BridgeError> {
    Err(BridgeError::Failed(
        "The Mac share sheet is unavailable on this platform.".into(),
    ))
}

#[cfg(not(target_os = "macos"))]
pub(crate) async fn show_file(
    _window: tauri::WebviewWindow,
    _path: std::path::PathBuf,
    _caption: String,
    _rect: Rect,
) -> Result<(), BridgeError> {
    Err(BridgeError::Failed(
        "The Mac share sheet is unavailable on this platform.".into(),
    ))
}

#[cfg(any(target_os = "macos", test))]
fn image_bytes(picture: &str) -> Result<Vec<u8>, BridgeError> {
    image_parts(picture).map(|(_, bytes)| bytes)
}

/// A shared picture's media type and bytes, checked against what its data URL says it is.
pub(crate) fn image_parts(picture: &str) -> Result<(&'static str, Vec<u8>), BridgeError> {
    use base64::Engine;

    fn invalid() -> BridgeError {
        BridgeError::Invalid("This picture couldn’t be opened for sharing.".into())
    }

    fn too_large() -> BridgeError {
        BridgeError::Invalid("This picture is too large to share.".into())
    }

    const MAX_BYTES: usize = crate::canvas::MAX_SCENE;
    let (kind, encoded) = picture.split_once(',').ok_or_else(invalid)?;
    if encoded.len() > MAX_BYTES.div_ceil(3) * 4 {
        return Err(too_large());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| invalid())?;
    if bytes.len() > MAX_BYTES {
        return Err(too_large());
    }
    let kind = match kind.to_ascii_lowercase().as_str() {
        "data:image/png;base64" if bytes.starts_with(b"\x89PNG\r\n\x1a\n") => "image/png",
        "data:image/jpeg;base64" if bytes.starts_with(b"\xff\xd8\xff") => "image/jpeg",
        "data:image/gif;base64" if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") => {
            "image/gif"
        }
        "data:image/webp;base64"
            if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") =>
        {
            "image/webp"
        }
        _ => return Err(invalid()),
    };
    Ok((kind, bytes))
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::{rc::Retained, runtime::AnyObject, AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSImage, NSPreviewRepresentingActivityItem, NSSharingServicePicker};
    use objc2_foundation::{NSArray, NSData, NSRectEdge, NSString, NSURL};
    use objc2_web_kit::WKWebView;
    use std::cell::RefCell;

    thread_local! {
        // Keep the picker and its in-memory image alive after the Tauri callback returns.
        static PICKER: RefCell<Option<Retained<NSSharingServicePicker>>> = const { RefCell::new(None) };
    }

    fn unavailable() -> BridgeError {
        BridgeError::Failed("Couldn’t open the Mac share sheet. Try again.".into())
    }

    pub(crate) async fn show(
        window: tauri::WebviewWindow,
        picture: String,
        caption: String,
        rect: Rect,
    ) -> Result<(), BridgeError> {
        let bytes = image_bytes(&picture)?;
        let (reply, mut result) = tauri::async_runtime::channel(1);
        window
            .with_webview(move |platform| {
                let shown = if let Some(main) = MainThreadMarker::new() {
                    // Tauri hands us the invoking WKWebView on the main thread.
                    let view: &WKWebView = unsafe { &*platform.inner().cast() };
                    open(view, rect, &bytes, &caption, main)
                } else {
                    Err(unavailable())
                };
                let _ = reply.try_send(shown);
            })
            .map_err(|_| unavailable())?;
        result.recv().await.ok_or_else(unavailable)?
    }

    pub(crate) async fn show_file(
        window: tauri::WebviewWindow,
        path: std::path::PathBuf,
        caption: String,
        rect: Rect,
    ) -> Result<(), BridgeError> {
        let (reply, mut result) = tauri::async_runtime::channel(1);
        window
            .with_webview(move |platform| {
                let shown = if let Some(main) = MainThreadMarker::new() {
                    let view: &WKWebView = unsafe { &*platform.inner().cast() };
                    let path = NSString::from_str(&path.to_string_lossy());
                    let file = NSURL::fileURLWithPath_isDirectory(&path, false);
                    let caption = NSString::from_str(&caption);
                    let items = NSArray::<AnyObject>::from_slice(&[&file, &caption]);
                    present(view, rect, &items, main)
                } else {
                    Err(unavailable())
                };
                let _ = reply.try_send(shown);
            })
            .map_err(|_| unavailable())?;
        result.recv().await.ok_or_else(unavailable)?
    }

    fn open(
        view: &WKWebView,
        rect: Rect,
        bytes: &[u8],
        caption: &str,
        _main: MainThreadMarker,
    ) -> Result<(), BridgeError> {
        let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(bytes))
            .ok_or_else(|| {
                BridgeError::Invalid("This picture couldn’t be opened for sharing.".into())
            })?;
        // A blank line would offer the services an empty text to send.
        let typed = !caption.trim().is_empty();
        let caption = NSString::from_str(if typed { caption } else { "Picture" });
        // The sheet shows a bare image as a blank icon, and only the text once there is a caption.
        let shown = unsafe {
            NSPreviewRepresentingActivityItem::initWithItem_title_image_icon(
                NSPreviewRepresentingActivityItem::alloc(),
                &image,
                Some(&caption),
                Some(&image),
                None,
            )
        };
        let mut items: Vec<&AnyObject> = vec![&shown];
        if typed {
            items.push(&caption);
        }
        let items = NSArray::from_slice(&items);
        present(view, rect, &items, _main)
    }

    fn present(
        view: &WKWebView,
        rect: Rect,
        items: &NSArray<AnyObject>,
        _main: MainThreadMarker,
    ) -> Result<(), BridgeError> {
        if view.window().is_none() {
            return Err(unavailable());
        }
        let rect = crate::selection_image::clipped(rect, view.bounds(), unsafe { view.pageZoom() })
            .ok_or_else(unavailable)?;
        // The picker takes the prepared image preview or file, and its caption.
        let picker = unsafe {
            NSSharingServicePicker::initWithItems(NSSharingServicePicker::alloc(), items)
        };
        if let Some(previous) = PICKER.with(|slot| slot.replace(Some(picker.clone()))) {
            previous.close();
        }
        picker.showRelativeToRect_ofView_preferredEdge(rect, view, NSRectEdge::MinY);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};

    #[test]
    fn shares_only_supported_image_data_urls_matching_the_payload() {
        for (kind, bytes) in [
            ("png", b"\x89PNG\r\n\x1a\n".as_slice()),
            ("jpeg", b"\xff\xd8\xff".as_slice()),
            ("gif", b"GIF89a".as_slice()),
            ("webp", b"RIFF\0\0\0\0WEBP".as_slice()),
        ] {
            let encoded = STANDARD.encode(bytes);
            let picture = format!("data:image/{kind};base64,{encoded}");
            assert_eq!(image_bytes(&picture).unwrap(), bytes);
            assert!(image_bytes(&format!("data:image/svg+xml;base64,{encoded}")).is_err());
        }
        assert!(image_bytes("data:image/png;base64,R0lGODlh").is_err());
        assert!(image_bytes("data:image/png;base64,%%").is_err());
        assert!(image_bytes("https://example.test/picture.png").is_err());
    }

    #[test]
    fn oversized_images_are_refused_before_base64_decoding() {
        let over_limit = "x".repeat(crate::canvas::MAX_SCENE.div_ceil(3) * 4 + 1);
        let picture = format!("data:image/png;base64,{over_limit}");
        assert!(
            matches!(image_bytes(&picture), Err(BridgeError::Invalid(reason)) if reason.contains("too large"))
        );
    }
}
