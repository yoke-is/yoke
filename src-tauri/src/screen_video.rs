//! Screen videos: the area of Yoke's window the person dragged out, with the microphone, until
//! they press Stop or the length cap ends it. Only Yoke's own windows are recorded, never another
//! app's or a notification over them. ScreenCaptureKit records it straight into an MP4 in
//! `screen-videos/` in Yoke's data folder; nothing is uploaded unless the person shares it
//! (`video_links.rs`). The global Stop ends a recording and keeps nothing.

use crate::bridge::{BridgeError, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The longest a video runs, 10 minutes: Stop comes by itself here, so one left recording doesn't
/// fill the disk.
pub const MAX_SECS: u64 = 600;

/// How long Stop waits for the watcher: longer than stopping the stream and finishing the file,
/// so a slow save is never reported as failed while it still goes on.
const STOP_WAIT: Duration = Duration::from_secs(60);

/// The dragged area in the page's CSS pixels, as the selection viewer has it.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub struct PageRect {
    pub left: f64,
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
}

/// An area of the screen in points, from the top left of the main display, as macOS's
/// global display coordinates are.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// The screen area of `rect`, kept inside a page `width` by `height` that starts at `(x, y)` on
/// screen, in points.
pub fn on_screen(rect: PageRect, x: f64, y: f64, width: f64, height: f64) -> Option<Area> {
    let all = [
        rect.left,
        rect.top,
        rect.right,
        rect.bottom,
        x,
        y,
        width,
        height,
    ];
    if !all.iter().all(|e| e.is_finite()) {
        return None;
    }
    let (left, right) = (rect.left.clamp(0.0, width), rect.right.clamp(0.0, width));
    let (top, bottom) = (rect.top.clamp(0.0, height), rect.bottom.clamp(0.0, height));
    if right - left < 2.0 || bottom - top < 2.0 {
        return None;
    }
    Some(Area {
        x: x + left,
        y: y + top,
        w: right - left,
        h: bottom - top,
    })
}

/// A saved video as Stop tells the window: where it is, and whether macOS ended it early.
#[derive(Debug, Serialize)]
pub struct Saved {
    pub path: String,
    pub early: bool,
}

/// What a start tells the window: the cap in seconds, whether the video has sound, and where the
/// page was.
#[derive(Debug, Serialize)]
pub struct Started {
    pub cap: u64,
    /// Where the page's top left was on the screen, in points, when the area was fixed there.
    pub x: f64,
    pub y: f64,
    pub sound: bool,
}

/// Ask macOS for the microphone when it never has. Blocking while that prompt is up (120 s at
/// most): call it off the async workers, before the camera or the recording starts.
pub fn ask_for_sound() {
    // A refusal doesn't stop the video: it records without sound, and the bar says so.
    #[cfg(feature = "voice")]
    let _ = crate::voice::permission::ensure_access_blocking();
}

/// Whether Yoke may record the microphone, so the bar is true about sound. Never asks: the camera
/// may be on by now, and a prompt left unanswered would keep it on. Builds without voice, which
/// aren't released, can't tell and say yes.
pub fn sound_allowed() -> bool {
    #[cfg(feature = "voice")]
    {
        use crate::voice::permission::{status, MicAuth};
        status() == MicAuth::Authorized
    }
    #[cfg(not(feature = "voice"))]
    {
        true
    }
}

/// Whether `path` is a video this feature saved in `dir`, so a window may show it in Finder.
pub fn is_video_in(dir: &Path, path: &Path) -> bool {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    path.parent() == Some(dir) && name.starts_with("Yoke-video-") && name.ends_with(".mp4")
}

/// A recording under way. `finish` ends it and keeps the file; `discard` ends it and keeps
/// nothing.
pub trait Recording: Send {
    /// End it and keep the file: true when macOS had already stopped it early.
    fn finish(self: Box<Self>) -> Result<bool>;
    fn discard(self: Box<Self>);
    /// Whether the recording failed on its own (macOS stopped the stream, or the file failed), so
    /// the watcher ends it without waiting for Stop or the cap.
    fn broke(&self) -> bool;
}

/// How a video ended, for Stop to say.
#[derive(Debug, PartialEq)]
pub enum Ended {
    /// Saved at `path`; `early` when macOS stopped the recording before Stop or the cap.
    Saved { path: PathBuf, early: bool },
    /// Everything was stopped while it recorded; nothing is kept.
    Stopped,
}

struct Active {
    stop: mpsc::Sender<()>,
    done: mpsc::Receiver<Result<Ended>>,
    watcher: std::thread::JoinHandle<()>,
}

/// The one video that can be recording.
#[derive(Default)]
pub struct Videos {
    active: Mutex<Option<Active>>,
}

impl Videos {
    /// Start recording `area` into a new file in `dir` with `begin`. A watcher ends it on Stop
    /// (`stop`), at `cap`, or when `stopped` says everything was stopped.
    pub fn start(
        &self,
        dir: &Path,
        area: Area,
        cap: Duration,
        stopped: Arc<dyn Fn() -> bool + Send + Sync>,
        begin: impl FnOnce(Area, &Path) -> Result<Box<dyn Recording>>,
    ) -> Result<()> {
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        // A video the cap ended, whose Stop never came, doesn't hold the next one back.
        if active.as_ref().is_some_and(|a| !a.watcher.is_finished()) {
            return Err(BridgeError::Invalid("A video is already recording.".into()));
        }
        std::fs::create_dir_all(dir)
            .map_err(|e| BridgeError::Failed(format!("screen-videos: {e}")))?;
        let path = dir.join(format!("Yoke-video-{}.mp4", ulid::Ulid::new()));
        let recording = begin(area, &path)?;
        let (stop, asked) = mpsc::channel::<()>();
        let (tell, done) = mpsc::channel();
        let watcher = crate::stop::spawn("screen-video", move || {
            let began = Instant::now();
            let ended = loop {
                match asked.recv_timeout(Duration::from_millis(100)) {
                    Ok(()) | Err(RecvTimeoutError::Disconnected) => break true,
                    Err(RecvTimeoutError::Timeout) if stopped() => break false,
                    Err(RecvTimeoutError::Timeout) if began.elapsed() >= cap => break true,
                    // finish then answers the failure, which Stop reports.
                    Err(RecvTimeoutError::Timeout) if recording.broke() => break true,
                    Err(RecvTimeoutError::Timeout) => {}
                }
            };
            // A file that failed to save is left alone: it may still be being written.
            let outcome = if ended {
                recording.finish().map(|early| Ended::Saved {
                    path: path.clone(),
                    early,
                })
            } else {
                recording.discard();
                let _ = std::fs::remove_file(&path);
                Ok(Ended::Stopped)
            };
            let _ = tell.send(outcome);
        });
        *active = Some(Active {
            stop,
            done,
            watcher,
        });
        Ok(())
    }

    /// Whether a video is recording now: false once the cap, the global Stop or a failure has
    /// ended it, so the window stops showing it as recording.
    pub fn recording(&self) -> bool {
        let active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        active.as_ref().is_some_and(|a| !a.watcher.is_finished())
    }

    /// End the video and say how it ended: saved where, or stopped with nothing kept.
    pub fn stop(&self) -> Result<Ended> {
        let Some(active) = self.active.lock().unwrap_or_else(|e| e.into_inner()).take() else {
            return Err(BridgeError::Invalid("No video is recording.".into()));
        };
        let _ = active.stop.send(());
        match active.done.recv_timeout(STOP_WAIT) {
            Ok(outcome) => outcome,
            Err(_) => Err(BridgeError::Failed(
                "The video didn't finish saving.".into(),
            )),
        }
    }
}

/// Record `area` into `path` with ScreenCaptureKit, with the microphone when `sound`.
#[cfg(target_os = "macos")]
pub fn begin(area: Area, path: &Path, sound: bool) -> Result<Box<dyn Recording>> {
    mac::begin(area, path, sound)
}

#[cfg(not(target_os = "macos"))]
pub fn begin(_area: Area, _path: &Path, _sound: bool) -> Result<Box<dyn Recording>> {
    Err(BridgeError::Failed("Screen videos need a Mac.".into()))
}

/// The first frame of the video at `path`, as a JPEG data URL, for its Share dialog.
#[cfg(target_os = "macos")]
pub fn first_frame(path: &Path) -> Result<String> {
    mac::first_frame(path)
}

#[cfg(not(target_os = "macos"))]
pub fn first_frame(_path: &Path) -> Result<String> {
    Err(BridgeError::Failed("Screen videos need a Mac.".into()))
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use block2::RcBlock;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{
        available, class, define_class, msg_send, AllocAnyThread, DefinedClass, Encode, Encoding,
        RefEncode,
    };
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_core_foundation::{CFRetained, CGPoint, CGRect, CGSize};
    use objc2_core_graphics::CGImage;
    use objc2_foundation::{NSArray, NSDictionary, NSError, NSString, NSURL};
    use objc2_screen_capture_kit::{
        SCContentFilter, SCDisplay, SCRecordingOutput, SCRecordingOutputConfiguration,
        SCRecordingOutputDelegate, SCRunningApplication, SCShareableContent, SCStream,
        SCStreamConfiguration, SCStreamDelegate, SCStreamErrorCode,
    };
    use std::ptr::NonNull;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// How long Stop waits for the recorder to finish writing the file.
    const FINISH_TIME: Duration = Duration::from_secs(30);

    /// How long ScreenCaptureKit gets to answer each step of starting or stopping.
    const STEP: Duration = Duration::from_secs(10);

    /// How the recording output said its file ended: done, or why not.
    type Word = std::result::Result<(), String>;
    type Said = mpsc::Sender<Word>;

    pub struct Ivars {
        said: Mutex<Option<Said>>,
        broke: Arc<AtomicBool>,
        /// Set for a start that came after Yoke gave up on it: its file is deleted once written.
        discard: Mutex<Option<PathBuf>>,
        /// That start's stream, output and this delegate, held until the file is finished, since
        /// nothing else holds them then. Dropped once it is.
        hold: Mutex<Option<Held>>,
    }

    type Held = (
        Retained<SCStream>,
        Retained<SCRecordingOutput>,
        Retained<Delegate>,
    );

    define_class!(
        // SAFETY: NSObject has no subclassing requirements, and Delegate doesn't implement Drop.
        #[unsafe(super(NSObject))]
        #[name = "YokeScreenVideoDelegate"]
        #[ivars = Ivars]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl SCRecordingOutputDelegate for Delegate {
            #[unsafe(method(recordingOutputDidFinishRecording:))]
            fn did_finish(&self, _output: &SCRecordingOutput) {
                let held = self.drop_unwanted();
                self.say(Ok(()));
                // Last: it may hold the last reference to this delegate.
                drop(held);
            }

            #[unsafe(method(recordingOutput:didFailWithError:))]
            fn did_fail(&self, _output: &SCRecordingOutput, error: &NSError) {
                self.ivars().broke.store(true, Ordering::SeqCst);
                let held = self.drop_unwanted();
                self.say(Err(error.localizedDescription().to_string()));
                // Last: it may hold the last reference to this delegate.
                drop(held);
            }
        }

        unsafe impl SCStreamDelegate for Delegate {
            #[unsafe(method(stream:didStopWithError:))]
            fn stream_stopped(&self, _stream: &SCStream, _error: &NSError) {
                self.ivars().broke.store(true, Ordering::SeqCst);
            }
        }
    );

    impl Delegate {
        fn new(said: Said, broke: Arc<AtomicBool>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(Ivars {
                said: Mutex::new(Some(said)),
                broke,
                discard: Mutex::new(None),
                hold: Mutex::new(None),
            });
            // SAFETY: NSObject's init on a freshly allocated object.
            unsafe { msg_send![super(this), init] }
        }

        /// Delete the file of a recording nobody wanted, once it has been written, and hand back
        /// what kept that late start alive. The caller drops it last, once it is done with
        /// `self`: it can hold the last reference to this delegate.
        #[must_use]
        fn drop_unwanted(&self) -> Option<Held> {
            let discard = self
                .ivars()
                .discard
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(path) = discard {
                let _ = std::fs::remove_file(path);
            }
            self.ivars()
                .hold
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
        }

        /// The first word on the recording's end goes to whoever waits; later ones are dropped.
        fn say(&self, word: std::result::Result<(), String>) {
            // Unlocked before the send: whoever waits may then let go of this delegate.
            let said = self
                .ivars()
                .said
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take();
            if let Some(said) = said {
                let _ = said.send(word);
            }
        }
    }

    fn failed(what: &str) -> BridgeError {
        BridgeError::Failed(format!("Couldn't record the video: {what}."))
    }

    /// What an error of ScreenCaptureKit's means: macOS refusing the screen, which it can do after
    /// `capture::screen_access` said yes, or a failure.
    pub(super) fn refusal(e: &NSError) -> BridgeError {
        if e.code() == SCStreamErrorCode::UserDeclined.0 {
            return BridgeError::ScreenDenied;
        }
        failed(&e.localizedDescription().to_string())
    }

    /// The handle the watcher holds: the recording runs on its own thread, which owns the
    /// ScreenCaptureKit objects, and ends it when told.
    struct Thread {
        end: mpsc::Sender<bool>,
        ended: mpsc::Receiver<Result<()>>,
        broke: Arc<AtomicBool>,
    }

    impl Recording for Thread {
        fn finish(self: Box<Self>) -> Result<bool> {
            let _ = self.end.send(true);
            self.ended
                .recv_timeout(FINISH_TIME + STEP)
                .unwrap_or_else(|_| Err(failed("saving took too long")))?;
            // The file saved; if the stream had already stopped, it ends where macOS stopped it.
            Ok(self.broke.load(Ordering::SeqCst))
        }

        fn discard(self: Box<Self>) {
            let _ = self.end.send(false);
            let _ = self.ended.recv_timeout(FINISH_TIME + STEP);
        }

        fn broke(&self) -> bool {
            self.broke.load(Ordering::SeqCst)
        }
    }

    pub fn begin(area: Area, path: &Path, sound: bool) -> Result<Box<dyn Recording>> {
        if !available!(macos = 15.0) {
            return Err(BridgeError::Invalid(
                "Screen videos need macOS 15 or later.".into(),
            ));
        }
        let (started, start_said) = mpsc::channel();
        let (end, end_asked) = mpsc::channel::<bool>();
        let (ended_tell, ended) = mpsc::channel();
        let path = path.to_path_buf();
        let broke = Arc::new(AtomicBool::new(false));
        let heard = broke.clone();
        // one-shot: ends when the recording does.
        std::thread::spawn(move || match record(area, &path, sound, heard) {
            Ok(live) => {
                let _ = started.send(Ok(()));
                let keep = end_asked.recv().unwrap_or(false);
                let _ = ended_tell.send(stop_stream(&live.stream, live.finished, keep));
                // The output and its delegate go with the stream, once it has stopped.
                drop((live.output, live.delegate));
            }
            Err(e) => {
                let _ = started.send(Err(e));
            }
        });
        start_said
            .recv_timeout(STEP * 3)
            .unwrap_or_else(|_| Err(failed("ScreenCaptureKit didn't start")))?;
        Ok(Box::new(Thread { end, ended, broke }))
    }

    /// A running stream, its recording output and the delegate that hears how the file ended.
    struct Live {
        stream: Retained<SCStream>,
        output: Retained<SCRecordingOutput>,
        delegate: Retained<Delegate>,
        finished: mpsc::Receiver<Word>,
    }

    /// Start the stream on Yoke's own windows in `area`, with a recording output into `path`.
    /// `broke` is set when macOS ends the stream or the file fails on its own.
    fn record(area: Area, path: &Path, sound: bool, broke: Arc<AtomicBool>) -> Result<Live> {
        let (display, yoke) = display_under(area)?;
        // SAFETY: plain property reads and writes on objects this thread made.
        unsafe {
            let frame = display.frame();
            // Only the part of the area on this display is recorded.
            let left = area.x.max(frame.origin.x);
            let top = area.y.max(frame.origin.y);
            let right = (area.x + area.w).min(frame.origin.x + frame.size.width);
            let bottom = (area.y + area.h).min(frame.origin.y + frame.size.height);
            if right - left < 2.0 || bottom - top < 2.0 {
                return Err(BridgeError::Invalid(
                    "Bring the selected area onto a screen to record it.".into(),
                ));
            }
            let area = Area {
                x: left,
                y: top,
                w: right - left,
                h: bottom - top,
            };
            // By application, not by window: a menu or in-app dialog opened later is recorded too.
            // macOS draws its file picker in another process, so that one may be missing.
            let filter = SCContentFilter::initWithDisplay_includingApplications_exceptingWindows(
                SCContentFilter::alloc(),
                &display,
                &yoke,
                &NSArray::new(),
            );
            let scale = f64::from(filter.pointPixelScale()).max(1.0);
            let config = SCStreamConfiguration::new();
            let local = CGRect::new(
                CGPoint::new(area.x - frame.origin.x, area.y - frame.origin.y),
                CGSize::new(area.w, area.h),
            );
            config.setSourceRect(local);
            // Even sides: the H.264 encoder refuses odd ones.
            let even = |points: f64| ((points * scale).round() as usize & !1).max(2);
            config.setWidth(even(area.w));
            config.setHeight(even(area.h));
            config.setShowsCursor(true);
            config.setCaptureMicrophone(sound);
            let (said, finished) = mpsc::channel();
            let delegate = Delegate::new(said, broke);
            let stream = SCStream::initWithFilter_configuration_delegate(
                SCStream::alloc(),
                &filter,
                &config,
                Some(ProtocolObject::from_ref(&*delegate)),
            );

            let out = SCRecordingOutputConfiguration::new();
            let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
            out.setOutputURL(&url);
            let output = SCRecordingOutput::initWithConfiguration_delegate(
                SCRecordingOutput::alloc(),
                &out,
                ProtocolObject::from_ref(&*delegate),
            );
            stream
                .addRecordingOutput_error(&output)
                .map_err(|e| refusal(&e))?;
            // The handler answers under `late`'s lock. Once the wait below has given up, it is
            // set, and a start that succeeds after that stops its stream at once, so the screen
            // and microphone are never left on with no handle to stop them.
            let late = Arc::new(Mutex::new(false));
            let (tell, told) = mpsc::channel();
            let (gave_up, own) = (late.clone(), stream.clone());
            let (own_output, own_delegate, own_path) =
                (output.clone(), delegate.clone(), path.to_path_buf());
            let handler = RcBlock::new(move |error: *mut NSError| {
                let gave_up = gave_up.lock().unwrap_or_else(|e| e.into_inner());
                if !*gave_up {
                    let _ = tell.send(error.as_ref().map(refusal));
                } else if error.is_null() {
                    // Nobody holds this recording: stop it and delete what it wrote. The delegate
                    // holds the stream, the output and itself until the output has finished the
                    // file, then deletes it and lets them go.
                    let ivars = own_delegate.ivars();
                    *ivars.discard.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some(own_path.clone());
                    *ivars.hold.lock().unwrap_or_else(|e| e.into_inner()) =
                        Some((own.clone(), own_output.clone(), own_delegate.clone()));
                    let path = own_path.clone();
                    let stopped = RcBlock::new(move |_error: *mut NSError| {
                        let _ = std::fs::remove_file(&path);
                    });
                    own.stopCaptureWithCompletionHandler(Some(&stopped));
                }
            });
            stream.startCaptureWithCompletionHandler(Some(&handler));
            let answer = match told.recv_timeout(STEP) {
                Ok(answer) => answer,
                Err(_) => {
                    let mut gave_up = late.lock().unwrap_or_else(|e| e.into_inner());
                    // It may have answered between the timeout and the lock.
                    match told.try_recv() {
                        Ok(answer) => answer,
                        Err(_) => {
                            *gave_up = true;
                            return Err(failed("ScreenCaptureKit didn't start"));
                        }
                    }
                }
            };
            if let Some(e) = answer {
                return Err(e);
            }
            Ok(Live {
                stream,
                output,
                delegate,
                finished,
            })
        }
    }

    /// Stop the stream and wait for the file to be finished; with `keep`, say how it ended.
    fn stop_stream(stream: &SCStream, finished: mpsc::Receiver<Word>, keep: bool) -> Result<()> {
        let (tell, told) = mpsc::channel();
        let handler = RcBlock::new(move |error: *mut NSError| {
            // SAFETY: ScreenCaptureKit passes null or a valid error for the handler's call.
            let _ =
                tell.send(unsafe { error.as_ref() }.map(|e| e.localizedDescription().to_string()));
        });
        // SAFETY: a stream this thread started.
        unsafe { stream.stopCaptureWithCompletionHandler(Some(&handler)) };
        let _ = told.recv_timeout(STEP);
        // Even a discarded file is waited for, so it is deleted only once it is complete.
        let word = finished.recv_timeout(FINISH_TIME);
        if !keep {
            return Ok(());
        }
        match word {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => Err(failed(&e)),
            Err(_) => Err(failed("saving took too long")),
        }
    }

    /// The longest side of a first frame, in pixels.
    const FRAME_EDGE: f64 = 960.0;

    /// CoreMedia's `CMTime`; all zeros but its scale and the valid flag is the start of a video.
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Time {
        value: i64,
        timescale: i32,
        flags: u32,
        epoch: i64,
    }

    // SAFETY: the layout and encoding of CoreMedia's CMTime.
    unsafe impl Encode for Time {
        const ENCODING: Encoding = Encoding::Struct(
            "?",
            &[i64::ENCODING, i32::ENCODING, u32::ENCODING, i64::ENCODING],
        );
    }

    // SAFETY: a pointer to the struct above.
    unsafe impl RefEncode for Time {
        const ENCODING_REF: Encoding = Encoding::Pointer(&Self::ENCODING);
    }

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {}

    pub fn first_frame(path: &Path) -> Result<String> {
        use base64::Engine;
        let failed = || BridgeError::Failed("Couldn't read the video's first frame.".into());
        let start = Time {
            value: 0,
            timescale: 600,
            flags: 1,
            epoch: 0,
        };
        autoreleasepool(|_| {
            let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
            // SAFETY: AVFoundation's documented calls with their argument types. The copied image
            // is owned here, which `from_raw` takes over.
            let frame = unsafe {
                let asset: Retained<NSObject> = msg_send![
                    class!(AVURLAsset),
                    URLAssetWithURL: &*url,
                    options: std::ptr::null::<NSObject>()
                ];
                let frames: Retained<NSObject> = msg_send![
                    class!(AVAssetImageGenerator),
                    assetImageGeneratorWithAsset: &*asset
                ];
                let _: () = msg_send![&*frames, setAppliesPreferredTrackTransform: true];
                let _: () =
                    msg_send![&*frames, setMaximumSize: CGSize::new(FRAME_EDGE, FRAME_EDGE)];
                let image: *mut CGImage = msg_send![
                    &*frames,
                    copyCGImageAtTime: start,
                    actualTime: std::ptr::null_mut::<Time>(),
                    error: std::ptr::null_mut::<*mut NSError>()
                ];
                CFRetained::from_raw(NonNull::new(image).ok_or_else(failed)?)
            };
            let bitmap = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &frame);
            // SAFETY: an empty dictionary leaves JPEG encoding at its defaults.
            let jpeg = unsafe {
                bitmap.representationUsingType_properties(
                    NSBitmapImageFileType::JPEG,
                    &NSDictionary::new(),
                )
            }
            .ok_or_else(failed)?;
            Ok(format!(
                "data:image/jpeg;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(jpeg.to_vec())
            ))
        })
    }

    /// The applications a video shows: this Yoke alone.
    type Apps = Retained<NSArray<SCRunningApplication>>;

    /// Whether `pid` is this Yoke's own process.
    pub(super) fn is_ours(pid: i32) -> bool {
        u32::try_from(pid) == Ok(std::process::id())
    }

    /// This Yoke among `all` running applications.
    fn this_yoke(all: &NSArray<SCRunningApplication>) -> Apps {
        // SAFETY: a property read.
        let ours: Vec<_> = all
            .iter()
            .filter(|a| is_ours(unsafe { a.processID() }))
            .collect();
        NSArray::from_retained_slice(&ours)
    }

    /// The display holding the middle of `area`, and this Yoke.
    fn display_under(area: Area) -> Result<(Retained<SCDisplay>, Apps)> {
        let (tell, told) = mpsc::channel();
        let handler = RcBlock::new(
            move |content: *mut SCShareableContent, error: *mut NSError| {
                // SAFETY: ScreenCaptureKit passes valid objects or null for the handler's call.
                let answer = match unsafe { (content.as_ref(), error.as_ref()) } {
                    (Some(c), _) => Ok(unsafe { Content(c.displays(), c.applications()) }),
                    (None, Some(e)) => Err(refusal(e)),
                    (None, None) => Err(failed("no displays")),
                };
                let _ = tell.send(answer);
            },
        );
        // SAFETY: the handler outlives the call: ScreenCaptureKit copies the block.
        unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&handler) };
        let Content(displays, apps) = match told.recv_timeout(STEP) {
            Ok(Ok(content)) => content,
            Ok(Err(e)) => return Err(e),
            Err(_) => return Err(failed("ScreenCaptureKit didn't answer")),
        };
        let yoke = this_yoke(&apps);
        let nowhere =
            || BridgeError::Invalid("Bring Yoke's window onto a screen to record.".into());
        if yoke.is_empty() {
            return Err(nowhere());
        }
        let (cx, cy) = (area.x + area.w / 2.0, area.y + area.h / 2.0);
        displays
            .iter()
            .find(|d| {
                // SAFETY: a property read.
                let f = unsafe { d.frame() };
                cx >= f.origin.x
                    && cx < f.origin.x + f.size.width
                    && cy >= f.origin.y
                    && cy < f.origin.y + f.size.height
            })
            .map(|display| (display, yoke))
            .ok_or_else(nowhere)
    }

    /// The displays and applications, handed from ScreenCaptureKit's queue to the thread that asked.
    struct Content(Retained<NSArray<SCDisplay>>, Apps);
    // SAFETY: SCDisplay and SCRunningApplication are immutable snapshots; the lists are only read by the
    // thread they go to.
    unsafe impl Send for Content {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// A stand-in recorder: writes the file on finish, and tells which end it got. `broke` is
    /// macOS stopping it early; `file_failed` is the file failing too, as the real one reports.
    struct Fake {
        path: PathBuf,
        log: Arc<Mutex<Vec<&'static str>>>,
        broke: Arc<AtomicBool>,
        file_failed: bool,
    }

    impl Recording for Fake {
        fn finish(self: Box<Self>) -> Result<bool> {
            if self.file_failed {
                self.log.lock().unwrap().push("failed");
                return Err(BridgeError::Failed(
                    "Couldn't record the video: it stopped.".into(),
                ));
            }
            std::fs::write(&self.path, b"movie").unwrap();
            self.log.lock().unwrap().push("finish");
            Ok(self.broke())
        }
        fn discard(self: Box<Self>) {
            self.log.lock().unwrap().push("discard");
        }
        fn broke(&self) -> bool {
            self.broke.load(Ordering::SeqCst)
        }
    }

    fn area() -> Area {
        Area {
            x: 10.0,
            y: 20.0,
            w: 300.0,
            h: 200.0,
        }
    }

    fn start(
        videos: &Videos,
        dir: &Path,
        cap: Duration,
        stopped: Arc<AtomicBool>,
        log: &Arc<Mutex<Vec<&'static str>>>,
    ) -> Result<()> {
        start_breakable(
            videos,
            dir,
            cap,
            stopped,
            log,
            Arc::new(AtomicBool::new(false)),
            false,
        )
    }

    fn start_breakable(
        videos: &Videos,
        dir: &Path,
        cap: Duration,
        stopped: Arc<AtomicBool>,
        log: &Arc<Mutex<Vec<&'static str>>>,
        broke: Arc<AtomicBool>,
        file_failed: bool,
    ) -> Result<()> {
        let log = log.clone();
        videos.start(
            dir,
            area(),
            cap,
            Arc::new(move || stopped.load(Ordering::SeqCst)),
            move |a, p| {
                assert_eq!(a, area());
                // The file is written only when it ends: a discarded one must leave none behind.
                std::fs::write(p, b"part").unwrap();
                Ok(Box::new(Fake {
                    path: p.to_path_buf(),
                    log,
                    broke,
                    file_failed,
                }) as Box<dyn Recording>)
            },
        )
    }

    fn files(dir: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(dir)
            .map(|d| d.map(|e| e.unwrap().path()).collect())
            .unwrap_or_default()
    }

    #[test]
    fn stop_finishes_the_video_and_keeps_it() {
        let dir = tempfile::tempdir().unwrap();
        let (videos, log) = (Videos::default(), Arc::new(Mutex::new(vec![])));
        start(
            &videos,
            dir.path(),
            Duration::from_secs(60),
            Arc::new(AtomicBool::new(false)),
            &log,
        )
        .unwrap();
        let Ended::Saved { path, early: false } = videos.stop().unwrap() else {
            panic!("not saved")
        };
        assert_eq!(*log.lock().unwrap(), vec!["finish"]);
        assert_eq!(std::fs::read(&path).unwrap(), b"movie");
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("Yoke-video-"));
        assert_eq!(files(dir.path()), vec![path]);
    }

    #[test]
    fn the_global_stop_ends_it_and_keeps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let (videos, log) = (Videos::default(), Arc::new(Mutex::new(vec![])));
        let stopped = Arc::new(AtomicBool::new(false));
        start(
            &videos,
            dir.path(),
            Duration::from_secs(60),
            stopped.clone(),
            &log,
        )
        .unwrap();
        stopped.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(*log.lock().unwrap(), vec!["discard"]);
        assert_eq!(videos.stop().unwrap(), Ended::Stopped);
        assert_eq!(files(dir.path()), Vec::<PathBuf>::new());
    }

    #[test]
    fn the_cap_ends_it_and_keeps_it_without_a_stop() {
        let dir = tempfile::tempdir().unwrap();
        let (videos, log) = (Videos::default(), Arc::new(Mutex::new(vec![])));
        start(
            &videos,
            dir.path(),
            Duration::from_millis(200),
            Arc::new(AtomicBool::new(false)),
            &log,
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(*log.lock().unwrap(), vec!["finish"]);
        // The next video can start though Stop never came for this one.
        start(
            &videos,
            dir.path(),
            Duration::from_secs(60),
            Arc::new(AtomicBool::new(false)),
            &log,
        )
        .unwrap();
        assert!(matches!(
            videos.stop().unwrap(),
            Ended::Saved { early: false, .. }
        ));
        assert_eq!(files(dir.path()).len(), 2);
    }

    #[test]
    fn one_video_at_a_time_and_stop_needs_one() {
        let dir = tempfile::tempdir().unwrap();
        let (videos, log) = (Videos::default(), Arc::new(Mutex::new(vec![])));
        let e = videos.stop().unwrap_err();
        assert_eq!(
            e.to_string(),
            BridgeError::Invalid("No video is recording.".into()).to_string()
        );
        start(
            &videos,
            dir.path(),
            Duration::from_secs(60),
            Arc::new(AtomicBool::new(false)),
            &log,
        )
        .unwrap();
        let e = start(
            &videos,
            dir.path(),
            Duration::from_secs(60),
            Arc::new(AtomicBool::new(false)),
            &log,
        )
        .unwrap_err();
        assert_eq!(
            e.to_string(),
            BridgeError::Invalid("A video is already recording.".into()).to_string()
        );
        assert!(matches!(
            videos.stop().unwrap(),
            Ended::Saved { early: false, .. }
        ));
        assert_eq!(*log.lock().unwrap(), vec!["finish"]);
    }

    #[test]
    fn a_recorder_that_fails_to_start_holds_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let videos = Videos::default();
        let never = Arc::new(|| false);
        let e = videos
            .start(
                dir.path(),
                area(),
                Duration::from_secs(60),
                never.clone(),
                |_, _| Err(BridgeError::Failed("no screen".into())),
            )
            .unwrap_err();
        assert_eq!(
            e.to_string(),
            BridgeError::Failed("no screen".into()).to_string()
        );
        assert!(videos.stop().is_err());
    }

    fn page(left: f64, top: f64, right: f64, bottom: f64) -> PageRect {
        PageRect {
            left,
            top,
            right,
            bottom,
        }
    }

    #[test]
    fn the_area_is_the_page_rect_moved_to_the_window() {
        let at = |x, y, w, h| Some(Area { x, y, w, h });
        let window = |r| on_screen(r, 100.0, 50.0, 1000.0, 800.0);
        assert_eq!(
            window(page(40.0, 30.0, 340.0, 230.0)),
            at(140.0, 80.0, 300.0, 200.0)
        );
        // A selection that runs past the window records only what is in the window.
        assert_eq!(
            window(page(-60.0, 700.0, 300.0, 950.0)),
            at(100.0, 750.0, 300.0, 100.0)
        );
        assert_eq!(window(page(1200.0, 10.0, 1400.0, 90.0)), None);
        assert_eq!(window(page(5.0, 5.0, 6.0, 50.0)), None);
        assert_eq!(window(page(f64::NAN, 0.0, 9.0, 9.0)), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_refusing_the_screen_is_a_missing_permission_and_other_errors_are_failures() {
        use objc2_foundation::{ns_string, NSError};
        let said =
            |code| crate::UiError::from(mac::refusal(&NSError::new(code, ns_string!("x")))).kind;
        assert_eq!(said(-3801), "screen-denied");
        assert_eq!(said(-3802), "failed");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_this_yokes_windows_are_recorded() {
        let me = i32::try_from(std::process::id()).unwrap();
        assert!(mac::is_ours(me));
        assert!(!mac::is_ours(me + 1));
        assert!(!mac::is_ours(-1));
    }

    /// Runs the real AVFoundation on a tiny blue clip.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_videos_first_frame_is_drawn_and_a_file_that_isnt_one_is_refused() {
        use base64::Engine;
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../test-fixtures");
        let url = first_frame(&fixtures.join("blue.mp4")).unwrap();
        let jpeg = url.strip_prefix("data:image/jpeg;base64,").unwrap();
        let jpeg = base64::engine::general_purpose::STANDARD
            .decode(jpeg)
            .unwrap();
        assert_eq!(jpeg[..3], [0xff, 0xd8, 0xff]);
        assert!(first_frame(&fixtures.join("key-ask.json")).is_err());
        assert!(first_frame(Path::new("/nowhere/Yoke-video-1.mp4")).is_err());
    }

    #[test]
    fn only_a_saved_video_in_its_folder_can_be_shown() {
        let dir = Path::new("/data/screen-videos");
        assert!(is_video_in(
            dir,
            Path::new("/data/screen-videos/Yoke-video-01ABC.mp4")
        ));
        assert!(!is_video_in(
            dir,
            Path::new("/data/screen-videos/../secrets/Yoke-video-1.mp4")
        ));
        assert!(!is_video_in(dir, Path::new("/Users/me/.ssh/id_ed25519")));
        assert!(!is_video_in(
            dir,
            Path::new("/data/screen-videos/notes.txt")
        ));
    }

    #[test]
    fn it_is_recording_until_the_cap_or_the_global_stop_ends_it() {
        let dir = tempfile::tempdir().unwrap();
        let (videos, log) = (Videos::default(), Arc::new(Mutex::new(vec![])));
        assert!(!videos.recording());
        let stopped = Arc::new(AtomicBool::new(false));
        start(
            &videos,
            dir.path(),
            Duration::from_secs(60),
            stopped.clone(),
            &log,
        )
        .unwrap();
        assert!(videos.recording());
        stopped.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(400));
        assert!(!videos.recording());
        assert_eq!(videos.stop().unwrap(), Ended::Stopped);
    }

    #[test]
    fn a_recording_that_fails_on_its_own_ends_and_says_so() {
        let dir = tempfile::tempdir().unwrap();
        let (videos, log) = (Videos::default(), Arc::new(Mutex::new(vec![])));
        let broke = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        start_breakable(
            &videos,
            dir.path(),
            Duration::from_secs(60),
            stopped,
            &log,
            broke.clone(),
            true,
        )
        .unwrap();
        assert!(videos.recording());
        broke.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(400));
        assert!(!videos.recording());
        assert_eq!(*log.lock().unwrap(), vec!["failed"]);
        let Err(BridgeError::Failed(why)) = videos.stop() else {
            panic!("a failed recording must not say it saved");
        };
        assert_eq!(why, "Couldn't record the video: it stopped.");
    }

    #[test]
    fn a_recording_macos_stopped_early_is_saved_and_says_it_ended_early() {
        let dir = tempfile::tempdir().unwrap();
        let (videos, log) = (Videos::default(), Arc::new(Mutex::new(vec![])));
        let broke = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        let cap = Duration::from_secs(60);
        start_breakable(
            &videos,
            dir.path(),
            cap,
            stopped,
            &log,
            broke.clone(),
            false,
        )
        .unwrap();
        broke.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(400));
        assert!(!videos.recording());
        let Ended::Saved { path, early: true } = videos.stop().unwrap() else {
            panic!("a video macOS stopped early is saved and says so");
        };
        assert_eq!(std::fs::read(path).unwrap(), b"movie");
    }
}
