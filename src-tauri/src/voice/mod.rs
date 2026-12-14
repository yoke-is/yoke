//! On-device voice input (cargo feature `voice`): mic capture at 16 kHz mono, Silero VAD for
//! speech start/end, Parakeet (via sherpa-onnx) for transcription. No network after the
//! one-time model download.
//!
//! The UI talks to it through the `voice_*` commands and one event channel, `voice://event`,
//! whose payload is a [`engine::VoiceEvent`] tagged by `type`:
//! `level`, `speaking`, `partial`, `speech-end`, `final`, `warning`, `model-progress`, `error`.

pub mod capture;
pub mod dsp;
pub mod engine;
pub mod model;
pub mod permission;
pub mod say;
pub mod speaker;
pub mod timeline;
pub mod transcribe;

use crate::UiError;
use engine::{Pipeline, VoiceEvent};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

pub const EVENT: &str = "voice://event";

/// What the UI receives on `voice://event`.
#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum UiEvent {
    Voice(VoiceEvent),
    Other(OtherEvent),
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum OtherEvent {
    ModelProgress {
        stage: &'static str,
        done: u64,
        total: u64,
    },
    Error {
        message: String,
    },
    /// The screen locked or the Mac is going to sleep: Speak closes the mic until focus returns.
    Paused {
        reason: &'static str,
    },
    /// The Mac woke or unlocked: Speak listens again if the window is in front and, after a
    /// lock, only on the unlock.
    Resumed {
        reason: &'static str,
    },
}

struct Session {
    capture: capture::Capture,
    done: mpsc::Receiver<String>,
    /// Cleared when the UI is no longer waiting for this session, so its late events are dropped.
    live: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct VoiceState {
    session: Mutex<Option<Session>>,
    /// Serializes starts; a second start waits, then finds the session already running.
    starting: Mutex<()>,
    /// Bumped by every stop, so a start still loading the model knows it was cancelled.
    generation: AtomicU64,
}

#[derive(Debug, Serialize)]
pub struct VoiceStatus {
    available: bool,
    /// not-determined | denied | restricted | authorized
    mic: &'static str,
    /// System Settings lists Yoke under Microphone, so a link there leads somewhere.
    settings_link: bool,
    model_ready: bool,
    model_loaded: bool,
    listening: bool,
}

fn err(kind: &str, message: impl Into<String>) -> UiError {
    UiError {
        kind: kind.into(),
        message: message.into(),
    }
}

fn emit(app: &AppHandle, ev: UiEvent) {
    let _ = app.emit(EVENT, ev);
}

/// Progress callback that emits at most every 100 ms (plus the last tick of each stage).
fn progress_emitter(app: AppHandle) -> impl Fn(model::Progress) {
    let last: Mutex<Option<Instant>> = Mutex::new(None);
    move |p: model::Progress| {
        let mut l = last.lock().unwrap_or_else(|e| e.into_inner());
        let due = l.is_none_or(|t| t.elapsed() >= Duration::from_millis(100)) || p.done >= p.total;
        if due {
            *l = Some(Instant::now());
            emit(
                &app,
                UiEvent::Other(OtherEvent::ModelProgress {
                    stage: p.stage.as_str(),
                    done: p.done,
                    total: p.total,
                }),
            );
        }
    }
}

fn mic_gate() -> Result<(), UiError> {
    permission::ensure_access_blocking().map_err(|message| {
        let kind = match permission::status() {
            permission::MicAuth::Denied => "mic-denied",
            permission::MicAuth::Restricted => "mic-restricted",
            _ => "mic-unanswered",
        };
        err(kind, message)
    })
}

#[tauri::command]
fn voice_status(state: State<'_, Arc<VoiceState>>) -> VoiceStatus {
    let mic = permission::status();
    VoiceStatus {
        available: true,
        mic: mic.as_str(),
        settings_link: permission::settings_has_entry(mic),
        model_ready: model::is_ready(&model::default_root()),
        model_loaded: transcribe::decoder_loaded(),
        listening: state
            .session
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some(),
    }
}

/// Download (first run) and load the speech model, so the first hold doesn't wait for it.
#[tauri::command]
async fn voice_prepare(app: AppHandle) -> Result<(), UiError> {
    // one-shot: loads the speech model once
    tauri::async_runtime::spawn_blocking(move || {
        let progress = progress_emitter(app);
        engine::prepare(&model::default_root(), &progress)
            .map(|_| ())
            .map_err(|m| err("model", m))
    })
    .await
    .map_err(|e| err("failed", e.to_string()))?
}

/// Open the mic and start listening. Returns the input device's name. With `judge` (Speak), each
/// closed segment is also scored against the owner's voiceprint.
#[tauri::command]
async fn voice_start(
    app: AppHandle,
    state: State<'_, Arc<VoiceState>>,
    judge: Option<bool>,
) -> Result<String, UiError> {
    let state = Arc::clone(state.inner());
    let judge = judge.unwrap_or(false);
    // one-shot: opens the mic for one voice session, which the stop ends
    tauri::async_runtime::spawn_blocking(move || start(app, &state, judge))
        .await
        .map_err(|e| err("failed", e.to_string()))?
}

/// The words of a transcription event with the text replacements applied.
fn rewrite(ev: VoiceEvent, table: &mut crate::replacements::Live) -> VoiceEvent {
    match ev {
        VoiceEvent::Partial { text, voice } => VoiceEvent::Partial {
            text: table.apply(&text),
            voice,
        },
        VoiceEvent::Interim { text } => VoiceEvent::Interim {
            text: table.apply(&text),
        },
        VoiceEvent::Final { text } => VoiceEvent::Final {
            text: table.apply(&text),
        },
        other => other,
    }
}

fn start(app: AppHandle, state: &VoiceState, judge: bool) -> Result<String, UiError> {
    let gen = state.generation.load(Ordering::SeqCst);
    let _starting = state.starting.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(s) = state
        .session
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
    {
        return Ok(s.capture.device_name.clone());
    }
    mic_gate()?;
    let progress = progress_emitter(app.clone());
    let (paths, decoder) =
        engine::prepare(&model::default_root(), &progress).map_err(|m| err("model", m))?;
    if state.generation.load(Ordering::SeqCst) != gen {
        return Err(err("cancelled", "stopped before the microphone opened"));
    }

    let sink_app = app.clone();
    let live = Arc::new(AtomicBool::new(true));
    let sink_live = Arc::clone(&live);
    let replace = Mutex::new(crate::replacements::Live::new(
        &crate::store::Store::default_dir(),
    ));
    let sink: engine::Sink = Arc::new(move |ev| {
        if sink_live.load(Ordering::SeqCst) {
            let ev = rewrite(ev, &mut replace.lock().unwrap_or_else(|e| e.into_inner()));
            emit(&sink_app, UiEvent::Voice(ev))
        }
    });
    let checker = judge.then(|| {
        let (data, models) = (crate::store::Store::default_dir(), model::default_root());
        Arc::new(move |segment: &[f32]| speaker::check(&data, &models, segment)) as engine::Checker
    });
    let mut pipeline =
        Pipeline::with_checker(&paths, decoder, sink, checker).map_err(|m| err("model", m))?;
    let (frames_tx, frames_rx) = mpsc::channel::<Vec<f32>>();
    let err_app = app.clone();
    let capture = capture::Capture::start_shaped(
        frames_tx,
        move |message| {
            eprintln!("yoke voice: {message}");
            emit(&err_app, UiEvent::Other(OtherEvent::Error { message }));
        },
        heard_while_listening,
    )
    .map_err(|m| err("no-mic", m))?;
    let (done_tx, done_rx) = mpsc::channel::<String>();
    // one-shot: transcribes one voice session, which the stop ends
    std::thread::Builder::new()
        .name("yoke-voice-pipeline".into())
        .spawn(move || {
            for frame in frames_rx {
                pipeline.push(&frame);
            }
            let _ = done_tx.send(pipeline.finish());
        })
        .map_err(|e| err("failed", e.to_string()))?;
    let device = capture.device_name.clone();
    let mut slot = state.session.lock().unwrap_or_else(|e| e.into_inner());
    // Checked under the session lock that `stop` also takes, so a stop either sees this
    // session or this start sees the stop.
    if state.generation.load(Ordering::SeqCst) != gen {
        drop(slot);
        live.store(false, Ordering::SeqCst);
        capture.stop();
        let _ = done_rx.recv_timeout(Duration::from_secs(20));
        return Err(err("cancelled", "stopped before the microphone opened"));
    }
    eprintln!("yoke voice: listening on {device}");
    *slot = Some(Session {
        capture,
        done: done_rx,
        live,
    });
    Ok(device)
}

/// Close the mic, transcribe what is left and return the session's whole transcript. The last
/// `partial` events and then `final` arrive before this returns.
#[tauri::command]
async fn voice_stop(state: State<'_, Arc<VoiceState>>) -> Result<String, UiError> {
    let state = Arc::clone(state.inner());
    // one-shot: closes the mic
    tauri::async_runtime::spawn_blocking(move || stop(&state))
        .await
        .map_err(|e| err("failed", e.to_string()))?
}

fn stop(state: &VoiceState) -> Result<String, UiError> {
    let taken = {
        let mut slot = state.session.lock().unwrap_or_else(|e| e.into_inner());
        state.generation.fetch_add(1, Ordering::SeqCst);
        slot.take()
    };
    let Some(session) = taken else {
        return Ok(String::new());
    };
    session.capture.stop();
    let result = session
        .done
        .recv_timeout(Duration::from_secs(20))
        .map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => {
                err("timeout", "transcribing the last words took too long")
            }
            mpsc::RecvTimeoutError::Disconnected => {
                err("failed", "the speech pipeline stopped unexpectedly")
            }
        });
    // Whatever arrives after this belongs to no session the UI is waiting on.
    session.live.store(false, Ordering::SeqCst);
    result
}

/// Set while Settings records the owner's voice: the passage they read must never reach the
/// draft of a Speak session that is listening at the same time.
static ENROLLING: AtomicBool = AtomicBool::new(false);
/// What a listening session hears in place of the mic while enrolling: quiet, so the VAD closes
/// any open segment and opens none, but not exact zeros, which read as a dead mic.
const ENROLLING_QUIET: f32 = 1e-6;
/// One recording at a time.
static ENROLL_LOCK: Mutex<()> = Mutex::new(());
/// The most an enrollment recording waits for enough speech.
const ENROLL_TIMEOUT: Duration = Duration::from_secs(30);

/// A mic frame as a listening session (Speak, or a Push to talk hold) gets it: quiet while Settings
/// records a voice, so listening pauses. Applied in the audio callback, as each buffer arrives, so
/// the passage stays out of every segment however far behind the pipeline is. A buffer delivered
/// just after the recording stops (CoreAudio's 10-20 ms) can still carry its last sound.
fn heard_while_listening(frame: Vec<f32>) -> Vec<f32> {
    quiet_if(ENROLLING.load(Ordering::SeqCst), frame)
}

fn quiet_if(enrolling: bool, mut frame: Vec<f32>) -> Vec<f32> {
    if enrolling {
        frame.fill(ENROLLING_QUIET);
    }
    frame
}

/// Clears [`ENROLLING`] however the recording ends. Taken only while holding [`ENROLL_LOCK`], so
/// one recording (or one test) sets the flag at a time.
struct Enrolling;

impl Enrolling {
    fn start() -> Self {
        ENROLLING.store(true, Ordering::SeqCst);
        Enrolling
    }
}

impl Drop for Enrolling {
    fn drop(&mut self) {
        ENROLLING.store(false, Ordering::SeqCst);
    }
}

/// How a recording ended.
#[derive(Debug, PartialEq)]
enum Recorded {
    Enough,
    /// The time ran out; the segments may still be short of what is needed.
    TimedOut,
    MicStopped,
}

/// Collect speech segments from mic frames until `need` samples of judgeable speech have closed
/// or `deadline` passes, or the mic stops sending.
fn record_speech(
    frames: &mpsc::Receiver<Vec<f32>>,
    deadline: Instant,
    need: usize,
    mut accept: impl FnMut(&[f32]) -> Vec<Vec<f32>>,
    segments: &mut Vec<Vec<f32>>,
) -> Recorded {
    let mut judged = 0;
    while judged < need {
        let left = deadline.saturating_duration_since(Instant::now());
        match frames.recv_timeout(left) {
            Ok(frame) => {
                let closed = accept(&frame);
                judged += speaker::enroll_windows(&closed)
                    .iter()
                    .map(|w| w.len())
                    .sum::<usize>();
                segments.extend(closed);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => return Recorded::TimedOut,
            Err(mpsc::RecvTimeoutError::Disconnected) => return Recorded::MicStopped,
        }
    }
    Recorded::Enough
}

#[derive(Debug, Serialize)]
pub struct VoiceprintInfo {
    /// Unix seconds.
    enrolled_at: u64,
}

/// The saved voiceprint, or null when the owner hasn't recorded one.
#[tauri::command]
fn voice_voiceprint() -> Option<VoiceprintInfo> {
    speaker::current(&crate::store::Store::default_dir()).map(|vp| VoiceprintInfo {
        enrolled_at: vp.enrolled_at,
    })
}

/// Record the owner reading aloud until there is enough speech, then save their voiceprint.
#[tauri::command]
async fn voice_enroll() -> Result<VoiceprintInfo, UiError> {
    // one-shot: records one voiceprint reading, which ends on its own
    tauri::async_runtime::spawn_blocking(enroll)
        .await
        .map_err(|e| err("failed", e.to_string()))?
}

fn enroll() -> Result<VoiceprintInfo, UiError> {
    let Ok(_one) = ENROLL_LOCK.try_lock() else {
        return Err(err("busy", "Yoke is already recording your voice."));
    };
    mic_gate()?;
    let models = model::default_root();
    if !model::is_ready(&models) {
        return Err(err(
            "model",
            "Turn on Speak or Push to talk once first, so Yoke has its speech model.",
        ));
    }
    let paths = model::model_paths(&models);
    speaker::ensure_model(&models).map_err(|m| err("model", m))?;
    let extractor = speaker::shared_extractor(&models).map_err(|m| err("model", m))?;
    let mut vad = transcribe::VadSession::new(&paths).map_err(|m| err("model", m))?;
    let _enrolling = Enrolling::start();
    let (tx, rx) = mpsc::channel::<Vec<f32>>();
    let failure: Arc<Mutex<Option<String>>> = Arc::default();
    let failed = Arc::clone(&failure);
    let capture = capture::Capture::start(tx, move |m| {
        eprintln!("yoke voice: enrollment: {m}");
        *failed.lock().unwrap_or_else(|e| e.into_inner()) = Some(m);
    })
    .map_err(|m| err("no-mic", m))?;
    let mut segments: Vec<Vec<f32>> = Vec::new();
    let heard = record_speech(
        &rx,
        Instant::now() + ENROLL_TIMEOUT,
        speaker::ENROLL_SPEECH_SAMPLES,
        |frame| vad.accept(frame),
        &mut segments,
    );
    capture.stop();
    // Enough or TimedOut both go on: voiceprint_from refuses a recording short of speech.
    if heard == Recorded::MicStopped {
        let why = failure.lock().unwrap_or_else(|e| e.into_inner()).take();
        return Err(err(
            "no-mic",
            why.unwrap_or_else(|| "The microphone stopped while recording.".into()),
        ));
    }
    segments.extend(vad.finalize());
    let enrolled_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let vp = speaker::voiceprint_from(&segments, |s| extractor.embed(s), enrolled_at)
        .map_err(|m| err("enroll", m))?;
    speaker::save(&crate::store::Store::default_dir(), &vp).map_err(|m| err("failed", m))?;
    speaker::set_current(Some(vp));
    Ok(VoiceprintInfo { enrolled_at })
}

/// Delete the owner's voiceprint: Speak goes back to sending every voice.
#[tauri::command]
fn voice_forget() -> Result<(), UiError> {
    speaker::forget(&crate::store::Store::default_dir()).map_err(|m| err("failed", m))?;
    speaker::set_current(None);
    Ok(())
}

/// Open System Settings at Privacy & Security > Microphone.
#[tauri::command]
fn voice_open_settings() -> Result<(), UiError> {
    std::process::Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .current_dir("/")
        .status()
        .map_err(|e| err("failed", e.to_string()))
        .and_then(|s| {
            if s.success() {
                Ok(())
            } else {
                Err(err("failed", format!("open exited with {s}")))
            }
        })
}

/// Append one line to `~/Library/Logs/is.yoke.app/voice.log` (see [`timeline`]).
#[tauri::command]
fn voice_log(
    app: AppHandle,
    kind: String,
    data: std::collections::BTreeMap<String, f64>,
) -> Result<(), UiError> {
    let dir = app
        .path()
        .app_log_dir()
        .map_err(|e| err("failed", e.to_string()))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    timeline::append(&dir, &kind, &data, now).map_err(|m| err("failed", m))
}

/// Report a screen lock, an imminent sleep, and the wake or unlock after, to the UI for as long
/// as the app runs.
#[cfg(target_os = "macos")]
pub fn watch_lock_and_sleep(app: AppHandle) {
    use block2::RcBlock;
    use objc2_app_kit::{
        NSWorkspace, NSWorkspaceDidWakeNotification, NSWorkspaceScreensDidSleepNotification,
        NSWorkspaceScreensDidWakeNotification, NSWorkspaceWillSleepNotification,
    };
    use objc2_foundation::{
        NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSNotificationName,
        NSString,
    };
    use std::ptr::NonNull;
    let observe = |center: &NSNotificationCenter,
                   name: &NSNotificationName,
                   pause: bool,
                   reason: &'static str| {
        let app = app.clone();
        let ev = move || {
            UiEvent::Other(if pause {
                OtherEvent::Paused { reason }
            } else {
                OtherEvent::Resumed { reason }
            })
        };
        let block = RcBlock::new(move |_: NonNull<NSNotification>| emit(&app, ev()));
        // SAFETY: no object filter; with no queue the block runs on the posting thread, and it
        // only emits an event, which is thread-safe. The observer is kept for the app's life.
        std::mem::forget(unsafe {
            center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
        });
    };
    let workspace = NSWorkspace::sharedWorkspace().notificationCenter();
    // SAFETY: AppKit's notification names are immutable statics.
    unsafe {
        observe(&workspace, NSWorkspaceWillSleepNotification, true, "sleep");
        observe(
            &workspace,
            NSWorkspaceScreensDidSleepNotification,
            true,
            "sleep",
        );
        observe(&workspace, NSWorkspaceDidWakeNotification, false, "wake");
        observe(
            &workspace,
            NSWorkspaceScreensDidWakeNotification,
            false,
            "wake",
        );
    }
    let distributed = NSDistributedNotificationCenter::defaultCenter();
    observe(
        &distributed,
        &NSString::from_str("com.apple.screenIsLocked"),
        true,
        "lock",
    );
    observe(
        &distributed,
        &NSString::from_str("com.apple.screenIsUnlocked"),
        false,
        "unlock",
    );
}

impl crate::stop::Halt for VoiceState {
    /// The mic closes now. Words not yet transcribed are dropped, so nothing is sent; this
    /// doesn't wait for the last words, as `stop` does.
    fn halt(&self) {
        let taken = {
            let mut slot = self.session.lock().unwrap_or_else(|e| e.into_inner());
            self.generation.fetch_add(1, Ordering::SeqCst);
            slot.take()
        };
        if let Some(session) = taken {
            session.live.store(false, Ordering::SeqCst);
            session.capture.stop();
        }
    }

    /// Nothing to wait for: the session was closed in `halt`.
    fn settle(&self) {}

    /// Voice stays off until the person turns it on.
    fn resume(&self) {}
}

pub fn state() -> Arc<VoiceState> {
    Arc::new(VoiceState::default())
}

/// The Mac's voices that can read replies aloud, best quality first.
#[tauri::command]
fn tts_system_voices() -> Vec<say::SystemVoice> {
    #[cfg(target_os = "macos")]
    return say::offered(say::platform::voices());
    #[cfg(not(target_os = "macos"))]
    Vec::new()
}

#[cfg(target_os = "macos")]
thread_local! {
    /// Main thread only: AVSpeechSynthesizer isn't thread-safe.
    static SPEECH: std::cell::RefCell<Option<say::platform::Mac>> = const { std::cell::RefCell::new(None) };
}

/// Read `text` aloud with the Mac's own voice, replacing anything still being read.
#[tauri::command]
fn tts_say(
    app: AppHandle,
    text: String,
    voice: Option<String>,
    rate: Option<f32>,
) -> Result<(), UiError> {
    if !say::allowed(voice.as_deref()) {
        return Err(err("voice", "That voice can't be used by other apps."));
    }
    #[cfg(target_os = "macos")]
    app.run_on_main_thread(move || {
        SPEECH.with_borrow_mut(|s| {
            let engine = s.get_or_insert_with(say::platform::Mac::new);
            say::say(engine, &text, voice.as_deref(), rate);
        })
    })
    .map_err(|e| err("failed", e.to_string()))?;
    #[cfg(not(target_os = "macos"))]
    let _ = (app, text, rate);
    Ok(())
}

/// Stop reading aloud.
#[tauri::command]
fn tts_stop(app: AppHandle) -> Result<(), UiError> {
    #[cfg(target_os = "macos")]
    app.run_on_main_thread(|| {
        SPEECH.with_borrow_mut(|s| {
            if let Some(engine) = s.as_mut() {
                say::say(engine, "", None, None);
            }
        })
    })
    .map_err(|e| err("failed", e.to_string()))?;
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

/// The voice commands, for the app's invoke handler to route `voice_*` calls to.
pub fn handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        voice_status,
        voice_prepare,
        voice_start,
        voice_stop,
        voice_open_settings,
        voice_log,
        voice_voiceprint,
        voice_enroll,
        voice_forget,
        tts_system_voices,
        tts_say,
        tts_stop
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transcriptions_reach_the_ui_with_the_replacements_applied() {
        let d = tempfile::tempdir().unwrap();
        crate::replacements::save(
            d.path(),
            vec![
                crate::replacements::Replacement {
                    heard: "Drodeo".into(),
                    write: "DROdio".into(),
                },
                crate::replacements::Replacement {
                    heard: "Judeo".into(),
                    write: "DROdio".into(),
                },
            ],
        )
        .unwrap();
        let mut table = crate::replacements::Live::new(d.path());
        let said = |t: &str| t.to_string();
        assert_eq!(
            rewrite(
                VoiceEvent::Partial {
                    text: said("Ask Drodeo."),
                    voice: Some(speaker::verdict(0.2)),
                },
                &mut table
            ),
            VoiceEvent::Partial {
                text: said("Ask DROdio."),
                voice: Some(speaker::verdict(0.2)),
            }
        );
        assert_eq!(
            rewrite(
                VoiceEvent::Interim {
                    text: said("judeo is")
                },
                &mut table
            ),
            VoiceEvent::Interim {
                text: said("DROdio is")
            }
        );
        assert_eq!(
            rewrite(
                VoiceEvent::Final {
                    text: said("Drodeo")
                },
                &mut table
            ),
            VoiceEvent::Final {
                text: said("DROdio")
            }
        );
        assert_eq!(
            rewrite(VoiceEvent::SpeechEnd, &mut table),
            VoiceEvent::SpeechEnd
        );
    }

    #[test]
    fn quiet_replaces_the_frame_with_near_silence() {
        let said = vec![0.3, -0.2, 0.1];
        assert_eq!(quiet_if(false, said.clone()), said);
        let heard = quiet_if(true, said);
        assert_eq!(heard, vec![ENROLLING_QUIET; 3]);
        // Not exact zeros: the meter would call the mic dead.
        assert!(heard.iter().all(|s| *s != 0.0));
    }

    #[test]
    fn a_listening_session_hears_quiet_only_while_enrolling() {
        // The lock every recording takes: no other test sets the flag meanwhile.
        let _one = ENROLL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let said = vec![0.3, -0.2, 0.1];
        assert_eq!(heard_while_listening(said.clone()), said);
        {
            let _e = Enrolling::start();
            assert_eq!(
                heard_while_listening(said.clone()),
                vec![ENROLLING_QUIET; 3]
            );
        }
        assert_eq!(heard_while_listening(said.clone()), said);
    }

    #[test]
    fn recording_stops_on_enough_speech_on_the_deadline_or_when_the_mic_dies() {
        let second = transcribe::SAMPLE_RATE as usize;
        let speech_each_frame = |_: &[f32]| vec![vec![0.1; second]];
        let far = Instant::now() + Duration::from_secs(5);
        // Enough: stops after the frame that brings the total to `need`.
        let (tx, rx) = mpsc::channel();
        for _ in 0..5 {
            tx.send(vec![0.0; 10]).unwrap();
        }
        let mut segs = Vec::new();
        let got = record_speech(&rx, far, 3 * second, speech_each_frame, &mut segs);
        assert_eq!((got, segs.len()), (Recorded::Enough, 3));
        // Deadline: nothing arrives in time.
        let (_tx, rx) = mpsc::channel();
        let mut segs = Vec::new();
        let soon = Instant::now() + Duration::from_millis(10);
        let got = record_speech(&rx, soon, second, speech_each_frame, &mut segs);
        assert_eq!((got, segs.len()), (Recorded::TimedOut, 0));
        // The mic stops sending.
        let (tx, rx) = mpsc::channel::<Vec<f32>>();
        drop(tx);
        let got = record_speech(&rx, far, second, speech_each_frame, &mut Vec::new());
        assert_eq!(got, Recorded::MicStopped);
    }

    #[test]
    fn a_second_recording_is_refused_while_one_runs() {
        let _one = ENROLL_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let Err(e) = enroll() else {
            panic!("a second recording must not start")
        };
        assert_eq!(e.kind, "busy");
    }

    #[test]
    fn a_partial_carries_its_voice_score_only_when_judged() {
        let judged = serde_json::to_value(VoiceEvent::Partial {
            text: "hi there".into(),
            voice: Some(speaker::verdict(0.2)),
        })
        .unwrap();
        assert_eq!(judged["voice"]["matched"], false);
        assert!((judged["voice"]["score"].as_f64().unwrap() - 0.2).abs() < 1e-6);
        let unjudged = serde_json::to_value(VoiceEvent::Partial {
            text: "hi".into(),
            voice: None,
        })
        .unwrap();
        assert_eq!(
            unjudged,
            serde_json::json!({ "type": "partial", "text": "hi" })
        );
    }

    #[test]
    fn a_pause_reaches_the_ui_as_the_type_it_listens_for() {
        for reason in ["lock", "sleep"] {
            let json = serde_json::to_value(UiEvent::Other(OtherEvent::Paused { reason })).unwrap();
            assert_eq!(
                json,
                serde_json::json!({ "type": "paused", "reason": reason })
            );
        }
        let json =
            serde_json::to_value(UiEvent::Other(OtherEvent::Resumed { reason: "unlock" })).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "type": "resumed", "reason": "unlock" })
        );
    }
}
