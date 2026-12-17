//! A local snapshot of the invoking webview. No display capture, files, or project I/O.

use crate::bridge::BridgeError;
use serde::Deserialize;

#[derive(Clone, Copy, Deserialize)]
pub(crate) struct Rect {
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
}

impl Rect {
    fn is_area(self) -> bool {
        self.left < self.right
            && self.top < self.bottom
            && [self.left, self.top, self.right, self.bottom]
                .iter()
                .all(|edge| edge.is_finite())
    }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::{capture, clipped};

#[cfg(not(target_os = "macos"))]
pub(crate) async fn capture(
    _window: tauri::WebviewWindow,
    rect: Rect,
) -> Result<String, BridgeError> {
    if !rect.is_area() {
        return Err(BridgeError::Invalid(
            "Select an area inside the Yoke window.".into(),
        ));
    }
    Err(BridgeError::Failed(
        "Capturing a selection is unavailable on this platform.".into(),
    ))
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use base64::Engine;
    use block2::RcBlock;
    use objc2::{rc::autoreleasepool, AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError, NSNumber, NSPoint, NSRect, NSSize};
    use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};
    use std::sync::mpsc::{sync_channel, RecvTimeoutError};
    use std::time::Duration;

    const MAX_IMAGE_EDGE: f64 = 2048.;
    const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(8);

    fn failed() -> BridgeError {
        BridgeError::Failed("Couldn't capture that selection.".into())
    }

    /// WKWebView's coordinates increase down from the top, as CSS client coordinates do.
    pub(crate) fn clipped(rect: Rect, bounds: NSRect, zoom: f64) -> Option<NSRect> {
        let edges = [rect.left, rect.top, rect.right, rect.bottom].map(|edge| edge * zoom);
        if !rect.is_area()
            || edges.iter().any(|edge| !edge.is_finite())
            || zoom <= 0.
            || !bounds.size.width.is_finite()
            || !bounds.size.height.is_finite()
            || bounds.size.width < 1.
            || bounds.size.height < 1.
        {
            return None;
        }
        let [left, top, right, bottom] = edges;
        let left = left.clamp(0., bounds.size.width);
        let right = right.clamp(0., bounds.size.width);
        let top = top.clamp(0., bounds.size.height);
        let bottom = bottom.clamp(0., bounds.size.height);
        if right - left < 1. || bottom - top < 1. {
            return None;
        }
        Some(NSRect::new(
            NSPoint::new(bounds.origin.x + left, bounds.origin.y + top),
            NSSize::new(right - left, bottom - top),
        ))
    }

    fn png_bytes(bitmap: &NSBitmapImageRep) -> Result<Vec<u8>, BridgeError> {
        // An empty dictionary leaves PNG encoding at its default settings.
        let png = unsafe {
            bitmap.representationUsingType_properties(
                NSBitmapImageFileType::PNG,
                &NSDictionary::new(),
            )
        }
        .ok_or_else(failed)?;
        if png.len() > crate::canvas::MAX_SCENE {
            return Err(BridgeError::Invalid(
                "That image is too large. Select a smaller area.".into(),
            ));
        }
        Ok(png.to_vec())
    }

    pub(crate) async fn capture(
        window: tauri::WebviewWindow,
        rect: Rect,
    ) -> Result<String, BridgeError> {
        let (send, result) = sync_channel(1);
        window
            .with_webview(move |platform| {
                let Some(main) = MainThreadMarker::new() else {
                    let _ = send.try_send(Err(failed()));
                    return;
                };
                // Tauri's macOS handle is a WKWebView and the closure runs on its main thread.
                let view: &WKWebView = unsafe { &*platform.inner().cast() };
                let Some(rect) = clipped(rect, view.bounds(), unsafe { view.pageZoom() }) else {
                    let _ = send.try_send(Err(BridgeError::Invalid(
                        "Select an area inside the Yoke window.".into(),
                    )));
                    return;
                };
                let backing = view
                    .window()
                    .map_or(1., |window| window.backingScaleFactor());
                let longest = rect.size.width.max(rect.size.height) * backing;
                let width = rect.size.width * (MAX_IMAGE_EDGE / longest).min(1.);
                let handler = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                    // WebKit owns the image for the duration of this main-thread callback.
                    let image = unsafe { image.as_ref() }.filter(|_| error.is_null());
                    let cg = image.and_then(|image| {
                        // AppKit chooses the representation without a custom context or hints.
                        unsafe {
                            image.CGImageForProposedRect_context_hints(
                                std::ptr::null_mut(),
                                None,
                                None,
                            )
                        }
                    });
                    let _ = send.try_send(cg.ok_or_else(failed));
                });
                // The rectangle is clipped to the invoking WKWebView's bounds.
                unsafe {
                    let configuration = WKSnapshotConfiguration::new(main);
                    configuration.setRect(rect);
                    configuration.setSnapshotWidth(Some(&NSNumber::numberWithDouble(width)));
                    view.takeSnapshotWithConfiguration_completionHandler(
                        Some(&configuration),
                        &handler,
                    );
                }
            })
            .map_err(|_| failed())?;
        // one-shot: wait for one snapshot with a deadline, then encode it off the main thread.
        tauri::async_runtime::spawn_blocking(move || {
            let cg = result
                .recv_timeout(SNAPSHOT_TIMEOUT)
                .map_err(|err| match err {
                    RecvTimeoutError::Timeout => BridgeError::Failed(
                        "The selection took too long to capture. Try again.".into(),
                    ),
                    RecvTimeoutError::Disconnected => failed(),
                })??;
            // Only the retained, immutable CGImage crosses threads. AppKit's bitmap and
            // the encoded bytes are created on this worker.
            autoreleasepool(|_| {
                let bitmap = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &cg);
                let png = png_bytes(&bitmap)?;
                Ok(format!(
                    "data:image/png;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(png)
                ))
            })
        })
        .await
        .map_err(|_| failed())?
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use objc2_foundation::NSData;

        fn bounds() -> NSRect {
            NSRect::new(NSPoint::new(2., 3.), NSSize::new(90., 60.))
        }

        #[test]
        fn selection_scales_and_clips_in_view_coordinates() {
            let rect = Rect {
                left: -5.,
                top: 4.,
                right: 80.,
                bottom: 40.,
            };
            assert_eq!(
                clipped(rect, bounds(), 1.5),
                Some(NSRect::new(NSPoint::new(2., 9.), NSSize::new(90., 54.)))
            );
        }

        #[test]
        fn empty_outside_inverted_and_nonfinite_selections_are_refused() {
            for rect in [
                Rect {
                    left: 4.,
                    top: 2.,
                    right: 4.,
                    bottom: 7.,
                },
                Rect {
                    left: 95.,
                    top: 2.,
                    right: 100.,
                    bottom: 7.,
                },
                Rect {
                    left: 12.,
                    top: 6.,
                    right: 2.,
                    bottom: 7.,
                },
                Rect {
                    left: f64::NAN,
                    top: 2.,
                    right: 100.,
                    bottom: 7.,
                },
            ] {
                assert!(clipped(rect, bounds(), 1.).is_none());
            }
        }

        #[test]
        fn appkit_snapshot_image_encodes_as_png_with_the_same_dimensions() {
            let png = base64::engine::general_purpose::STANDARD
                .decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAAEUlEQVR4nGMQVDL+D8IMGAwAaH8IX7DZtE4AAAAASUVORK5CYII=")
                .unwrap();
            let image = NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(&png)).unwrap();
            let cg = unsafe {
                image.CGImageForProposedRect_context_hints(std::ptr::null_mut(), None, None)
            }
            .unwrap();
            let encoded = std::thread::spawn(move || {
                autoreleasepool(|_| {
                    let bitmap = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &cg);
                    png_bytes(&bitmap).unwrap()
                })
            })
            .join()
            .unwrap();
            assert!(encoded.starts_with(b"\x89PNG\r\n\x1a\n"));
            let bitmap = NSBitmapImageRep::imageRepWithData(&NSData::with_bytes(&encoded)).unwrap();
            assert_eq!((bitmap.pixelsWide(), bitmap.pixelsHigh()), (2, 3));
        }
    }
}
