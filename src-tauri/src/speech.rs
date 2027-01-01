//! Read-aloud on Mac voices (cargo feature `voice`): AVSpeechSynthesizer behind the `tts_*`
//! commands. An opted-in natural-voice request uses the signed-in relay.
//!
//! Local speech emits `tts_word` {id, start, len} with UTF-16 offsets into the spoken text,
//! `tts_level` {id, level} with pre-mute PCM RMS, `tts_done` {id}, and `tts_error` {id, message}. One
//! utterance plays at a time: a new speak stops the old one, and a stopped or replaced
//! utterance sends no further events.

use crate::speech_meter::Charge;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

#[cfg(target_os = "macos")]
pub mod mac;
#[cfg(target_os = "macos")]
mod output;

#[cfg(any(target_os = "macos", test))]
mod natural;
#[cfg(target_os = "macos")]
mod natural_default;

pub const WORD_EVENT: &str = "tts_word";
pub const LEVEL_EVENT: &str = "tts_level";
pub const DONE_EVENT: &str = "tts_done";
pub const ERROR_EVENT: &str = "tts_error";

/// Mac voices whose identifiers start with this are the novelty set (Bells, Bubbles, Zarvox…).
const NOVELTY_PREFIX: &str = "com.apple.speech.synthesis.";

/// The longest text one utterance takes, in UTF-16 units (a reply's paragraphs are far
/// shorter; the charge allows at most 100,000 characters).
pub const MAX_TEXT: usize = 100_000;

/// What ▶ and Test voice say. The caller can't choose the words, so a preview, which isn't
/// charged, can't read a reply.
pub const PREVIEW_TEXT: &str = "Hi! This is how I'll sound when I read replies to you.";
/// The utterance id a preview plays under; it sends no events.
const PREVIEW_ID: &str = "preview";
/// At most this many previews start in any minute.
pub const PREVIEW_LIMIT: usize = 10;
const PREVIEW_WINDOW_MS: u64 = 60_000;

pub const MIN_RATE: f64 = 0.75;
pub const MAX_RATE: f64 = 2.0;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Voice {
    pub id: String,
    pub name: String,
    pub language: String,
    /// default | enhanced | premium
    pub quality: &'static str,
    /// male | female | unspecified
    pub gender: &'static str,
}

fn quality_rank(q: &str) -> u8 {
    match q {
        "premium" => 0,
        "enhanced" => 1,
        _ => 2,
    }
}

/// The voices a person can pick: the novelty set dropped, sorted by language, best quality
/// first, then name.
pub fn pickable(mut voices: Vec<Voice>) -> Vec<Voice> {
    voices.retain(|v| !v.id.starts_with(NOVELTY_PREFIX));
    voices.sort_by(|a, b| {
        a.language
            .cmp(&b.language)
            .then(quality_rank(a.quality).cmp(&quality_rank(b.quality)))
            .then(a.name.cmp(&b.name))
            .then(a.id.cmp(&b.id))
    });
    voices
}

/// Playback speed to AVSpeechUtterance.rate. AVSpeech's rate scale isn't linear in speed, so
/// these points were measured from rendered audio length on the default voice (1x = 0.5,
/// AVSpeech's default).
const RATE_POINTS: [(f64, f32); 5] = [
    (0.75, 0.24),
    (1.0, 0.5),
    (1.25, 0.54),
    (1.5, 0.59),
    (2.0, 0.66),
];

pub fn av_rate(multiplier: f64) -> f32 {
    let m = if multiplier.is_finite() {
        multiplier.clamp(MIN_RATE, MAX_RATE)
    } else {
        1.0
    };
    for pair in RATE_POINTS.windows(2) {
        let ((m0, r0), (m1, r1)) = (pair[0], pair[1]);
        if m <= m1 {
            let t = ((m - m0) / (m1 - m0)) as f32;
            return r0 + (r1 - r0) * t;
        }
    }
    RATE_POINTS[RATE_POINTS.len() - 1].1
}

/// What a synthesizer reports for one utterance.
#[derive(Debug, Clone, PartialEq)]
pub enum SynthEvent {
    Level {
        level: f32,
    },
    /// A UTF-16 range of the utterance's text about to be spoken.
    Word {
        start: usize,
        len: usize,
    },
    Done,
    Error(String),
}

pub type Sink = Arc<dyn Fn(SynthEvent) + Send + Sync>;

pub struct Utterance {
    pub text: String,
    /// None, or an id the Mac doesn't have, means the system default voice.
    pub voice: Option<String>,
    pub av_rate: f32,
    pub volume: f32,
}

/// The speech engine underneath: AVSpeechSynthesizer on a Mac, a stub in tests.
pub trait Synth: Send + Sync {
    /// Start speaking, reporting this utterance's events to `sink`.
    fn speak(&self, utterance: Utterance, sink: Sink);
    /// Stop whatever is speaking, at once.
    fn stop(&self);
}

/// What the UI receives.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(untagged)]
pub enum TtsEvent {
    Level {
        id: String,
        level: f32,
    },
    Word {
        id: String,
        start: usize,
        len: usize,
    },
    Done {
        id: String,
    },
    Error {
        id: String,
        message: String,
    },
}

impl TtsEvent {
    pub fn name(&self) -> &'static str {
        match self {
            TtsEvent::Word { .. } => WORD_EVENT,
            TtsEvent::Level { .. } => LEVEL_EVENT,
            TtsEvent::Done { .. } => DONE_EVENT,
            TtsEvent::Error { .. } => ERROR_EVENT,
        }
    }
}

pub type Emit = Arc<dyn Fn(TtsEvent) + Send + Sync>;

pub struct SpeakRequest {
    pub id: String,
    pub text: String,
    pub voice: Option<String>,
    pub rate: f64,
    /// The reply this utterance reads; it must have been charged for this playback.
    pub reply_key: String,
    /// The reply's final paragraph: when it ends, so does the playback, and playing the reply
    /// again needs a new charge.
    pub last: bool,
    pub muted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// AI Enabled is off on this Mac.
    AiOff,
    /// The reply has no successful charge for the current playback.
    NotCharged,
    /// The text is longer than [`MAX_TEXT`].
    TooLong,
    /// More than [`PREVIEW_LIMIT`] previews in the last minute.
    TooManyPreviews,
}

impl Refusal {
    pub fn kind(&self) -> &'static str {
        match self {
            Refusal::AiOff => "ai_off",
            Refusal::NotCharged => "not_charged",
            Refusal::TooLong => "too_long",
            Refusal::TooManyPreviews => "too_many_previews",
        }
    }

    pub fn message(&self) -> &'static str {
        match self {
            Refusal::AiOff => "AI Enabled is off on this Mac.",
            Refusal::NotCharged => "This reply hasn't been charged for playback.",
            Refusal::TooLong => "This text is too long to read aloud in one go.",
            Refusal::TooManyPreviews => "That's a lot of previews. Try again in a minute.",
        }
    }
}

struct Current {
    generation: u64,
    id: String,
    /// The text's length in UTF-16 units.
    text_len: usize,
    /// Where the last word event ended, so ranges only move forward.
    spoken_to: usize,
    /// The reply's final paragraph: its end ends the playback.
    ends_playback: bool,
    emit: Emit,
}

#[derive(Default)]
struct Inner {
    generation: u64,
    natural_generation: u64,
    #[cfg(target_os = "macos")]
    natural_abort: Option<Box<dyn FnOnce() + Send>>,
    #[cfg(target_os = "macos")]
    natural_paid_reply: Option<(String, String)>,
    current: Option<Current>,
    /// The latest charge, for a reply that hasn't started playing yet.
    charged: Option<String>,
    /// The reply whose playback is under way, paragraph after paragraph. It stays set after an
    /// utterance finishes, until a stop or another reply's start ends the playback.
    playing: Option<String>,
    /// When each preview of the last minute started, oldest first.
    previews: VecDeque<u64>,
}

pub struct Speech {
    synth: Box<dyn Synth>,
    inner: Arc<Mutex<Inner>>,
    /// Held across "make this the current utterance" and the synth calls that follow, so two
    /// speaks reach the synth in the order they became current. Sinks never take it.
    order: Mutex<()>,
    #[cfg(target_os = "macos")]
    natural_default: natural_default::NaturalDefault,
}

impl Speech {
    pub fn new(synth: Box<dyn Synth>) -> Self {
        Speech {
            synth,
            inner: Arc::default(),
            order: Mutex::new(()),
            #[cfg(target_os = "macos")]
            natural_default: Default::default(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether the Google voice is on: as the person chose, else as the relay last said for the
    /// account signed in.
    #[cfg(target_os = "macos")]
    fn natural_on(&self, chosen: Option<bool>, user: Option<&str>) -> bool {
        chosen.unwrap_or_else(|| user.is_some_and(|u| self.natural_default.known(u)))
    }

    /// `natural_on`, asking the relay with `read` when the person never chose. While `quiet` (AI is
    /// off, or everything is stopped) it asks no one, not even who is signed in.
    #[cfg(target_os = "macos")]
    fn natural_preference(
        &self,
        chosen: Option<bool>,
        quiet: bool,
        known: Option<&str>,
        signed_in: impl FnOnce() -> Option<String>,
        read: impl FnOnce() -> Option<bool>,
    ) -> bool {
        if chosen.is_some() || quiet {
            return self.natural_on(chosen, known);
        }
        signed_in().is_some_and(|user| self.natural_default.ask(&user, read))
    }

    #[cfg(target_os = "macos")]
    fn natural_generation(&self) -> u64 {
        self.lock().natural_generation
    }

    #[cfg(target_os = "macos")]
    fn start_natural(
        &self,
        generation: u64,
        work: impl std::future::Future<Output = natural::Reply> + Send + 'static,
    ) -> Option<tauri::async_runtime::JoinHandle<natural::Reply>> {
        let mut inner = self.lock();
        if inner.natural_generation != generation || inner.natural_abort.is_some() {
            return None;
        }
        // one-shot: one synthesis request, aborted when playback stops
        let task = tauri::async_runtime::spawn(work);
        let abort = task.inner().abort_handle();
        inner.natural_abort = Some(Box::new(move || abort.abort()));
        Some(task)
    }

    #[cfg(target_os = "macos")]
    fn finish_natural(
        &self,
        generation: u64,
        playback: String,
        reply_key: String,
        result: natural::Reply,
    ) -> natural::Reply {
        let mut inner = self.lock();
        if inner.natural_generation != generation {
            return natural::Reply::Unavailable;
        }
        inner.natural_abort = None;
        let current = (playback, reply_key);
        match result {
            natural::Reply::Audio { .. } => inner.natural_paid_reply = Some(current),
            natural::Reply::Fallback if inner.natural_paid_reply.as_ref() == Some(&current) => {
                inner.charged = Some(current.1);
                return natural::Reply::PaidFallback;
            }
            _ => {}
        }
        result
    }

    /// Record a successful charge for `reply_key`, letting its utterances play. The playback
    /// it pays for ends when it is stopped or another reply starts.
    pub fn record_charge(&self, reply_key: &str) {
        self.lock().charged = Some(reply_key.to_string());
    }

    pub fn speak(&self, req: SpeakRequest, ai_enabled: bool, emit: Emit) -> Result<(), Refusal> {
        if !ai_enabled {
            return Err(Refusal::AiOff);
        }
        let text_len = req.text.encode_utf16().count();
        if text_len > MAX_TEXT {
            return Err(Refusal::TooLong);
        }
        let _order = self.order.lock().unwrap_or_else(|e| e.into_inner());
        let (generation, replacing) = {
            let mut inner = self.lock();
            let key = Some(&req.reply_key);
            if inner.playing.as_ref() != key {
                if inner.charged.as_ref() != key {
                    return Err(Refusal::NotCharged);
                }
                inner.charged = None;
                inner.playing = Some(req.reply_key.clone());
            }
            make_current(&mut inner, req.id, text_len, req.last, emit)
        };
        self.start(
            generation,
            replacing,
            Utterance {
                text: req.text,
                voice: req.voice,
                av_rate: av_rate(req.rate),
                volume: if req.muted { 0.0 } else { 1.0 },
            },
        );
        Ok(())
    }

    /// Speak [`PREVIEW_TEXT`] in `voice` at `rate`, with no charge. Like [`Speech::stop`], it
    /// ends the reply's playback and spends any charge not yet played. `now_ms` is a monotonic
    /// time in milliseconds. A preview sends no events: there is nothing to highlight, and a
    /// voice the Mac lacks falls back to the default rather than failing.
    pub fn preview(
        &self,
        voice: Option<String>,
        rate: f64,
        ai_enabled: bool,
        now_ms: u64,
    ) -> Result<(), Refusal> {
        if !ai_enabled {
            return Err(Refusal::AiOff);
        }
        let _order = self.order.lock().unwrap_or_else(|e| e.into_inner());
        let (generation, replacing) = {
            let mut inner = self.lock();
            while inner
                .previews
                .front()
                .is_some_and(|&t| now_ms.saturating_sub(t) >= PREVIEW_WINDOW_MS)
            {
                inner.previews.pop_front();
            }
            if inner.previews.len() >= PREVIEW_LIMIT {
                return Err(Refusal::TooManyPreviews);
            }
            inner.previews.push_back(now_ms);
            inner.charged = None;
            inner.playing = None;
            let len = PREVIEW_TEXT.encode_utf16().count();
            make_current(&mut inner, PREVIEW_ID.into(), len, true, Arc::new(|_| {}))
        };
        self.start(
            generation,
            replacing,
            Utterance {
                text: PREVIEW_TEXT.into(),
                voice,
                av_rate: av_rate(rate),
                volume: 1.0,
            },
        );
        Ok(())
    }

    /// Hand the utterance that just became current to the synth, stopping the one it replaced.
    /// Called with `order` held.
    fn start(&self, generation: u64, replacing: bool, utterance: Utterance) {
        if replacing {
            self.synth.stop();
        }
        let inner = Arc::clone(&self.inner);
        let sink: Sink = Arc::new(move |ev| on_event(&inner, generation, ev));
        self.synth.speak(utterance, sink);
    }

    /// Stop the current utterance and end its playback: its charge, and any charge not yet
    /// played, are spent.
    pub fn stop(&self) {
        let _order = self.order.lock().unwrap_or_else(|e| e.into_inner());
        let stopped = {
            let mut inner = self.lock();
            inner.charged = None;
            inner.playing = None;
            inner.natural_generation = inner.natural_generation.wrapping_add(1);
            #[cfg(target_os = "macos")]
            {
                inner.natural_paid_reply = None;
                if let Some(abort) = inner.natural_abort.take() {
                    abort();
                }
            }
            inner.current.take().is_some()
        };
        if stopped {
            self.synth.stop();
        }
    }
}

/// Make a new utterance current; returns its generation and whether it replaced one.
fn make_current(
    inner: &mut Inner,
    id: String,
    text_len: usize,
    ends_playback: bool,
    emit: Emit,
) -> (u64, bool) {
    let previous = inner.current.take();
    inner.generation += 1;
    inner.current = Some(Current {
        generation: inner.generation,
        id,
        text_len,
        spoken_to: 0,
        ends_playback,
        emit,
    });
    (inner.generation, previous.is_some())
}

/// Route one synth event to the UI, if its utterance is still the current one.
fn on_event(inner: &Mutex<Inner>, generation: u64, ev: SynthEvent) {
    let mut inner = inner.lock().unwrap_or_else(|e| e.into_inner());
    let Some(cur) = inner
        .current
        .as_mut()
        .filter(|c| c.generation == generation)
    else {
        return;
    };
    let out = match ev {
        SynthEvent::Level { level } => {
            if !level.is_finite() {
                return;
            }
            TtsEvent::Level {
                id: cur.id.clone(),
                level: level.clamp(0.0, 1.0),
            }
        }
        SynthEvent::Word { start, len } => {
            let end = start.saturating_add(len).min(cur.text_len);
            let start = start.max(cur.spoken_to);
            if end <= start {
                return;
            }
            cur.spoken_to = end;
            TtsEvent::Word {
                id: cur.id.clone(),
                start,
                len: end - start,
            }
        }
        SynthEvent::Done => TtsEvent::Done { id: cur.id.clone() },
        SynthEvent::Error(message) => TtsEvent::Error {
            id: cur.id.clone(),
            message,
        },
    };
    let emit = Arc::clone(&cur.emit);
    if matches!(out, TtsEvent::Done { .. } | TtsEvent::Error { .. }) {
        // The final paragraph's end, or any failure, ends the playback and spends its charge.
        if cur.ends_playback || matches!(out, TtsEvent::Error { .. }) {
            inner.playing = None;
        }
        inner.current = None;
    }
    drop(inner);
    emit(out);
}

/// The global stop silences speech and spends any charge, like Stop on the player.
impl crate::stop::Halt for Speech {
    fn halt(&self) {
        self.stop();
    }

    /// Nothing to wait for: the synth was stopped in `halt`.
    fn settle(&self) {}

    /// Speech stays silent until the person presses Listen again.
    fn resume(&self) {}
}

/// The app's engine: AVSpeechSynthesizer.
#[cfg(target_os = "macos")]
pub fn state() -> Arc<Speech> {
    Arc::new(Speech::new(Box::new(mac::AvSynth::new())))
}

#[cfg(target_os = "macos")]
mod commands {
    use super::{natural, natural_default, Charge, Emit, Refusal, SpeakRequest, Speech, Voice};
    use crate::bridge::KitchenBridge;
    use crate::UiError;
    use std::sync::Arc;
    use tauri::{AppHandle, Emitter, State};

    #[tauri::command]
    pub async fn tts_voices() -> Result<Vec<Voice>, UiError> {
        // one-shot: lists the Mac's voices
        tauri::async_runtime::spawn_blocking(super::mac::voices)
            .await
            .map_err(|e| UiError {
                kind: "failed".into(),
                message: e.to_string(),
            })
    }

    /// Speak `text` as utterance `id`, stopping whatever was speaking. Refused when AI Enabled
    /// is off or when `reply_key` has no charge for this playback. `last` marks the reply's
    /// final paragraph, whose end also ends the playback.
    #[tauri::command]
    #[allow(clippy::too_many_arguments)]
    pub async fn tts_speak(
        app: AppHandle,
        speech: State<'_, Arc<Speech>>,
        bridge: State<'_, Arc<KitchenBridge>>,
        id: String,
        text: String,
        voice: Option<String>,
        rate: f64,
        reply_key: String,
        last: bool,
        muted: Option<bool>,
    ) -> Result<(), UiError> {
        let ai_enabled = !bridge.config().no_ai_enabled;
        let emit: Emit = Arc::new(move |ev| {
            let _ = app.emit(ev.name(), ev);
        });
        let req = SpeakRequest {
            id,
            text,
            voice,
            rate,
            reply_key,
            last,
            muted: muted.unwrap_or(false),
        };
        speech.speak(req, ai_enabled, emit).map_err(|r| UiError {
            kind: r.kind().into(),
            message: r.message().into(),
        })
    }

    /// Charge one start of playback of `reply_key`, `chars` spoken code points long, before its
    /// first paragraph plays.
    #[tauri::command]
    pub async fn tts_charge(
        speech: State<'_, Arc<Speech>>,
        bridge: State<'_, Arc<KitchenBridge>>,
        reply_key: String,
        chars: u64,
    ) -> Result<Charge, UiError> {
        let enabled = !bridge.config().no_ai_enabled;
        let speech = Arc::clone(&speech);
        // one-shot: one relay request, retried once
        tauri::async_runtime::spawn_blocking(move || {
            super::record_if_paid(
                &speech,
                &reply_key,
                crate::speech_meter::pay(enabled, chars),
            )
        })
        .await
        .map_err(|e| UiError {
            kind: "failed".into(),
            message: e.to_string(),
        })
    }

    #[tauri::command]
    pub async fn tts_natural_preference(
        bridge: State<'_, Arc<KitchenBridge>>,
        stop: State<'_, Arc<crate::stop::Stop>>,
        speech: State<'_, Arc<Speech>>,
        on: Option<bool>,
    ) -> Result<bool, UiError> {
        match on {
            Some(on) => {
                let on = crate::blocking(&bridge, move |b| Ok(b.set_natural_speech(on)?)).await?;
                if !on {
                    speech.stop();
                }
                Ok(on)
            }
            None => {
                let config = bridge.config();
                let stopped = stop.is_stopped();
                let speech = Arc::clone(&speech);
                crate::blocking(&bridge, move |_| {
                    let known = crate::auth::last_known_person().map(|p| p.user_id);
                    Ok(speech.natural_preference(
                        config.natural_speech,
                        config.no_ai_enabled || stopped,
                        known.as_deref(),
                        || Some(crate::auth::person().ok()??.user_id),
                        || {
                            natural_default::read(
                                &crate::relay::base(),
                                &crate::relay::clerk_token(),
                            )
                        },
                    ))
                })
                .await
            }
        }
    }

    #[tauri::command]
    pub async fn tts_natural(
        bridge: State<'_, Arc<KitchenBridge>>,
        stop: State<'_, Arc<crate::stop::Stop>>,
        speech: State<'_, Arc<Speech>>,
        playback: String,
        reply_key: String,
        text: String,
    ) -> Result<natural::Reply, UiError> {
        let bridge = Arc::clone(&bridge);
        let stop = Arc::clone(&stop);
        let live = Arc::clone(&speech);
        let generation = speech.natural_generation();
        let check = move || {
            if let Some(refusal) = crate::stopped_refusal(stop.is_stopped(), "tts_natural") {
                return Err(refusal);
            }
            let config = bridge.config();
            if config.no_ai_enabled {
                return Err(UiError {
                    kind: Refusal::AiOff.kind().into(),
                    message: Refusal::AiOff.message().into(),
                });
            }
            let user = crate::auth::last_known_person().map(|p| p.user_id);
            Ok(live.natural_on(config.natural_speech, user.as_deref())
                && generation == live.natural_generation())
        };
        if !check()? {
            return Ok(natural::Reply::Unavailable);
        }
        let authorized = check.clone();
        let Some(task) = speech.start_natural(generation, async move {
            natural::synthesize(&text, &|| matches!(authorized(), Ok(true))).await
        }) else {
            return check().map(|_| natural::Reply::Unavailable);
        };
        let result = task.await.unwrap_or(natural::Reply::Unavailable);
        let access = check();
        let result = speech.finish_natural(
            generation,
            playback,
            reply_key,
            if matches!(access, Ok(true)) {
                result
            } else {
                natural::Reply::Unavailable
            },
        );
        access.map(|_| result)
    }

    /// Speak the fixed preview line in `voice` at `rate`, for ▶ and Test voice. Not charged.
    #[tauri::command]
    pub async fn tts_preview(
        speech: State<'_, Arc<Speech>>,
        bridge: State<'_, Arc<KitchenBridge>>,
        voice: Option<String>,
        rate: f64,
    ) -> Result<(), UiError> {
        let ai_enabled = !bridge.config().no_ai_enabled;
        // Monotonic, so a clock set back can't hold the limit shut.
        static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        let now_ms = START
            .get_or_init(std::time::Instant::now)
            .elapsed()
            .as_millis() as u64;
        speech
            .preview(voice, rate, ai_enabled, now_ms)
            .map_err(|r| UiError {
                kind: r.kind().into(),
                message: r.message().into(),
            })
    }

    #[tauri::command]
    pub async fn tts_stop(speech: State<'_, Arc<Speech>>) -> Result<(), UiError> {
        speech.stop();
        Ok(())
    }
}

/// A paid charge lets `reply_key` play; any other answer records nothing.
fn record_if_paid(speech: &Speech, reply_key: &str, charge: Charge) -> Charge {
    if matches!(charge, Charge::Ok { .. }) {
        speech.record_charge(reply_key);
    }
    charge
}

/// The read-aloud commands, for the app's invoke handler to route `tts_*` calls to.
#[cfg(target_os = "macos")]
pub fn handler() -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static {
    use commands::*;
    tauri::generate_handler![
        tts_voices,
        tts_charge,
        tts_natural_preference,
        tts_natural,
        tts_speak,
        tts_preview,
        tts_stop
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Stub {
        calls: Mutex<Vec<String>>,
        sinks: Mutex<Vec<Sink>>,
        rates: Mutex<Vec<f32>>,
        volumes: Mutex<Vec<f32>>,
        voices: Mutex<Vec<Option<String>>>,
    }

    struct StubHandle(Arc<Stub>);

    impl Synth for StubHandle {
        fn speak(&self, u: Utterance, sink: Sink) {
            self.0
                .calls
                .lock()
                .unwrap()
                .push(format!("speak {}", u.text));
            self.0.rates.lock().unwrap().push(u.av_rate);
            self.0.volumes.lock().unwrap().push(u.volume);
            self.0.voices.lock().unwrap().push(u.voice);
            self.0.sinks.lock().unwrap().push(sink);
        }
        fn stop(&self) {
            self.0.calls.lock().unwrap().push("stop".into());
        }
    }

    impl Stub {
        fn sink(&self, n: usize) -> Sink {
            Arc::clone(&self.sinks.lock().unwrap()[n])
        }
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    fn setup() -> (Speech, Arc<Stub>, Arc<Mutex<Vec<TtsEvent>>>, Emit) {
        let stub = Arc::new(Stub::default());
        let speech = Speech::new(Box::new(StubHandle(Arc::clone(&stub))));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = Arc::clone(&seen);
        let emit: Emit = Arc::new(move |e| s.lock().unwrap().push(e));
        (speech, stub, seen, emit)
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_google_voice_is_on_by_choice_or_for_an_account_the_relay_names() {
        let (speech, ..) = setup();
        assert!(!speech.natural_on(None, Some("one")));
        speech.natural_default.ask("one", || Some(true));
        assert!(speech.natural_on(None, Some("one")));
        assert!(!speech.natural_on(Some(false), Some("one")));
        assert!(!speech.natural_on(None, Some("two")));
        assert!(!speech.natural_on(None, None));
        assert!(speech.natural_on(Some(true), None));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_relay_is_asked_only_when_no_one_chose_and_nothing_is_stopped() {
        let (speech, ..) = setup();
        let no_one = || -> Option<String> { panic!("read the sign-in") };
        let no_ask = || -> Option<bool> { panic!("asked the relay") };
        assert!(speech.natural_preference(Some(true), false, None, no_one, no_ask));
        assert!(!speech.natural_preference(Some(false), false, None, no_one, no_ask));
        assert!(!speech.natural_preference(None, true, Some("one"), no_one, no_ask));
        assert!(!speech.natural_preference(None, false, None, || None, no_ask));
        let one = || Some("one".to_string());
        assert!(speech.natural_preference(None, false, None, one, || Some(true)));
        assert!(speech.natural_preference(None, true, Some("one"), no_one, no_ask));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_paid_fallback_belongs_only_to_the_same_playback() {
        let (speech, ..) = setup();
        let generation = speech.natural_generation();
        let finish = |playback: &str, reply: &str, response| {
            speech.finish_natural(generation, playback.into(), reply.into(), response)
        };
        assert!(matches!(
            finish("one", "reply", natural::Reply::Fallback),
            natural::Reply::Fallback
        ));
        finish("one", "reply", natural::Reply::Audio { clips: Vec::new() });
        assert!(matches!(
            finish("two", "reply", natural::Reply::Fallback),
            natural::Reply::Fallback
        ));
        assert!(matches!(
            finish("one", "other", natural::Reply::Fallback),
            natural::Reply::Fallback
        ));
        assert!(matches!(
            finish("one", "reply", natural::Reply::Fallback),
            natural::Reply::PaidFallback
        ));
        speech.stop();
        assert!(matches!(
            finish("one", "reply", natural::Reply::Fallback),
            natural::Reply::Unavailable
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn stop_closes_the_in_flight_natural_response() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::sync::mpsc;
        use std::time::Duration;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let peer = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(10)))
                .unwrap();
            let mut request = BufReader::new(&mut stream);
            loop {
                let mut line = String::new();
                request.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                assert!(!line.is_empty(), "the client closed before its request");
            }
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nx")
                .unwrap();
            assert_eq!(
                stream.read(&mut [0]).unwrap(),
                0,
                "the peer must see the response close"
            );
        });
        let (speech, ..) = setup();
        let (ready, receiving) = mpsc::channel();
        let task = speech
            .start_natural(speech.natural_generation(), async move {
                let mut response = natural::client().unwrap().get(url).send().await.unwrap();
                assert_eq!(response.chunk().await.unwrap().unwrap().as_ref(), b"x");
                ready.send(()).unwrap();
                let _ = response.chunk().await;
                natural::Reply::Unavailable
            })
            .unwrap();
        receiving.recv_timeout(Duration::from_secs(10)).unwrap();
        speech.stop();
        assert!(tauri::async_runtime::block_on(task).is_err());
        peer.join().unwrap();
    }

    fn req(id: &str, text: &str, reply: &str) -> SpeakRequest {
        SpeakRequest {
            id: id.into(),
            text: text.into(),
            voice: None,
            rate: 1.0,
            reply_key: reply.into(),
            last: false,
            muted: false,
        }
    }

    fn word(id: &str, start: usize, len: usize) -> TtsEvent {
        TtsEvent::Word {
            id: id.into(),
            start,
            len,
        }
    }

    fn done(id: &str) -> TtsEvent {
        TtsEvent::Done { id: id.into() }
    }

    #[test]
    fn muted_replies_keep_word_progress_without_audible_volume() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        let mut request = req("u1", "Hello world", "r1");
        request.muted = true;
        speech.speak(request, true, emit).unwrap();
        assert_eq!(*stub.volumes.lock().unwrap(), vec![0.0]);
        stub.sink(0)(SynthEvent::Word { start: 0, len: 5 });
        assert_eq!(*seen.lock().unwrap(), vec![word("u1", 0, 5)]);
    }

    #[test]
    fn measured_levels_keep_the_utterance_live_and_old_levels_are_ignored() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        speech.speak(req("u1", "Hello", "r1"), true, emit).unwrap();
        let sink = stub.sink(0);
        sink(SynthEvent::Level { level: 0.25 });
        sink(SynthEvent::Word { start: 0, len: 5 });
        sink(SynthEvent::Level { level: f32::NAN });
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                TtsEvent::Level {
                    id: "u1".into(),
                    level: 0.25
                },
                word("u1", 0, 5)
            ]
        );
        speech.stop();
        sink(SynthEvent::Level { level: 0.8 });
        assert_eq!(seen.lock().unwrap().len(), 2);
        assert_eq!(
            TtsEvent::Level {
                id: "u1".into(),
                level: 0.5
            }
            .name(),
            "tts_level"
        );
    }

    #[test]
    fn forwards_words_then_done_in_order() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("u1", "Hello big world", "r1"), true, emit)
            .unwrap();
        let sink = stub.sink(0);
        sink(SynthEvent::Word { start: 0, len: 5 });
        sink(SynthEvent::Word { start: 6, len: 3 });
        sink(SynthEvent::Word { start: 10, len: 5 });
        sink(SynthEvent::Done);
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                word("u1", 0, 5),
                word("u1", 6, 3),
                word("u1", 10, 5),
                done("u1")
            ]
        );
    }

    #[test]
    fn error_is_forwarded_and_ends_the_utterance() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        speech.speak(req("u1", "Hi", "r1"), true, emit).unwrap();
        let sink = stub.sink(0);
        sink(SynthEvent::Error("no audio".into()));
        sink(SynthEvent::Done);
        assert_eq!(
            *seen.lock().unwrap(),
            vec![TtsEvent::Error {
                id: "u1".into(),
                message: "no audio".into()
            }]
        );
    }

    #[test]
    fn word_ranges_only_move_forward() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        // "read a2b-c3 now": AVSpeech reported overlapping ranges for a hyphenated id.
        speech
            .speak(req("u1", "read a2b-c3 now", "r1"), true, emit)
            .unwrap();
        let sink = stub.sink(0);
        sink(SynthEvent::Word { start: 0, len: 4 });
        sink(SynthEvent::Word { start: 5, len: 6 });
        sink(SynthEvent::Word { start: 8, len: 3 }); // inside the previous range
        sink(SynthEvent::Word { start: 9, len: 4 }); // overlaps its end
        sink(SynthEvent::Word { start: 12, len: 9 }); // runs past the text
        assert_eq!(
            *seen.lock().unwrap(),
            vec![
                word("u1", 0, 4),
                word("u1", 5, 6),
                word("u1", 11, 2),
                word("u1", 13, 2)
            ]
        );
    }

    #[test]
    fn word_offsets_are_utf16() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        // 😀 is two UTF-16 units, so the text is 5 units long.
        speech.speak(req("u1", "😀 hi", "r1"), true, emit).unwrap();
        stub.sink(0)(SynthEvent::Word { start: 3, len: 10 });
        assert_eq!(*seen.lock().unwrap(), vec![word("u1", 3, 2)]);
    }

    #[test]
    fn stop_stops_the_synth_and_drops_late_events() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("u1", "one two", "r1"), true, emit)
            .unwrap();
        let sink = stub.sink(0);
        sink(SynthEvent::Word { start: 0, len: 3 });
        speech.stop();
        sink(SynthEvent::Word { start: 4, len: 3 });
        sink(SynthEvent::Error("cancelled".into()));
        sink(SynthEvent::Done);
        assert_eq!(stub.calls(), vec!["speak one two", "stop"]);
        assert_eq!(*seen.lock().unwrap(), vec![word("u1", 0, 3)]);
    }

    #[test]
    fn the_global_stop_silences_speech_and_spends_the_charge() {
        use crate::stop::{Halt, Stop};
        let (speech, stub, _seen, emit) = setup();
        let speech = Arc::new(speech);
        let d = tempfile::tempdir().unwrap();
        let stop = Arc::new(Stop::load(d.path()));
        stop.govern(Arc::clone(&speech) as Arc<dyn Halt>);
        speech.record_charge("r1");
        speech
            .speak(req("u1", "one two", "r1"), true, Arc::clone(&emit))
            .unwrap();
        stop.stop("key");
        assert_eq!(stub.calls(), vec!["speak one two", "stop"]);
        assert_eq!(
            speech.speak(req("u2", "three", "r1"), true, emit),
            Err(Refusal::NotCharged)
        );
    }

    #[test]
    fn new_speak_replaces_the_old_one() {
        let (speech, stub, seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("u1", "first", "r1"), true, Arc::clone(&emit))
            .unwrap();
        speech.speak(req("u2", "second", "r1"), true, emit).unwrap();
        assert_eq!(stub.calls(), vec!["speak first", "stop", "speak second"]);
        stub.sink(0)(SynthEvent::Word { start: 0, len: 5 });
        stub.sink(0)(SynthEvent::Done);
        stub.sink(1)(SynthEvent::Word { start: 0, len: 6 });
        stub.sink(1)(SynthEvent::Done);
        assert_eq!(*seen.lock().unwrap(), vec![word("u2", 0, 6), done("u2")]);
    }

    #[test]
    fn refused_when_ai_enabled_is_off() {
        let (speech, stub, _seen, emit) = setup();
        speech.record_charge("r1");
        assert_eq!(
            speech.speak(req("u1", "hi", "r1"), false, emit),
            Err(Refusal::AiOff)
        );
        assert!(stub.calls().is_empty());
    }

    #[test]
    fn refused_without_a_charge_and_allowed_after_one() {
        let (speech, stub, _seen, emit) = setup();
        assert_eq!(
            speech.speak(req("u1", "hi", "r1"), true, Arc::clone(&emit)),
            Err(Refusal::NotCharged)
        );
        assert!(stub.calls().is_empty());
        // AI Enabled on with zero credits is still allowed once the reply is charged: credits
        // are spent by the charge, not here.
        speech.record_charge("r1");
        assert_eq!(speech.speak(req("u1", "hi", "r1"), true, emit), Ok(()));
        assert_eq!(stub.calls(), vec!["speak hi"]);
    }

    #[test]
    fn paragraphs_of_a_charged_reply_play_until_it_is_stopped() {
        let (speech, _stub, _seen, emit) = setup();
        speech.record_charge("r1");
        assert!(speech
            .speak(req("p1", "a", "r1"), true, Arc::clone(&emit))
            .is_ok());
        assert!(speech
            .speak(req("p2", "b", "r1"), true, Arc::clone(&emit))
            .is_ok());
        speech.stop();
        assert_eq!(
            speech.speak(req("p1", "a", "r1"), true, emit),
            Err(Refusal::NotCharged)
        );
    }

    #[test]
    fn a_finished_reply_cannot_replay_after_stop_without_a_new_charge() {
        let (speech, stub, _seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("p1", "a", "r1"), true, Arc::clone(&emit))
            .unwrap();
        stub.sink(0)(SynthEvent::Done);
        speech.stop();
        assert_eq!(
            speech.speak(req("p1", "a", "r1"), true, Arc::clone(&emit)),
            Err(Refusal::NotCharged)
        );
        speech.record_charge("r1");
        assert!(speech.speak(req("p1", "a", "r1"), true, emit).is_ok());
    }

    #[test]
    fn stop_spends_a_charge_that_has_not_started_playing() {
        let (speech, _stub, _seen, emit) = setup();
        speech.record_charge("r1");
        speech.stop();
        assert_eq!(
            speech.speak(req("p1", "a", "r1"), true, emit),
            Err(Refusal::NotCharged)
        );
    }

    #[test]
    fn the_playing_reply_keeps_going_while_the_next_one_is_charged() {
        let (speech, _stub, _seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("a1", "a", "r1"), true, Arc::clone(&emit))
            .unwrap();
        speech.record_charge("r2");
        assert!(speech
            .speak(req("a2", "a", "r1"), true, Arc::clone(&emit))
            .is_ok());
        assert!(speech.speak(req("b1", "b", "r2"), true, emit).is_ok());
    }

    #[test]
    fn text_past_the_limit_is_refused() {
        let (speech, stub, _seen, emit) = setup();
        speech.record_charge("r1");
        // 😀 is two UTF-16 units: one past the limit.
        let long = format!("{}😀", "a".repeat(MAX_TEXT - 1));
        assert_eq!(
            speech.speak(req("u1", &long, "r1"), true, Arc::clone(&emit)),
            Err(Refusal::TooLong)
        );
        assert!(stub.calls().is_empty());
        let at_limit = "a".repeat(MAX_TEXT);
        assert!(speech.speak(req("u1", &at_limit, "r1"), true, emit).is_ok());
    }

    #[test]
    fn the_last_paragraph_finishing_ends_the_playback() {
        let (speech, stub, _seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("p1", "a", "r1"), true, Arc::clone(&emit))
            .unwrap();
        stub.sink(0)(SynthEvent::Done);
        let mut last = req("p2", "b", "r1");
        last.last = true;
        speech.speak(last, true, Arc::clone(&emit)).unwrap();
        stub.sink(1)(SynthEvent::Done);
        assert_eq!(
            speech.speak(req("p1", "a", "r1"), true, emit),
            Err(Refusal::NotCharged)
        );
    }

    #[test]
    fn any_paragraph_failing_ends_the_playback() {
        let (speech, stub, _seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("p1", "a", "r1"), true, Arc::clone(&emit))
            .unwrap();
        stub.sink(0)(SynthEvent::Error("no audio".into()));
        assert_eq!(
            speech.speak(req("p1", "a", "r1"), true, emit),
            Err(Refusal::NotCharged)
        );
    }

    #[test]
    fn starting_another_reply_spends_the_previous_charge() {
        let (speech, _stub, _seen, emit) = setup();
        speech.record_charge("r1");
        speech
            .speak(req("a", "a", "r1"), true, Arc::clone(&emit))
            .unwrap();
        speech.record_charge("r2");
        speech
            .speak(req("b", "b", "r2"), true, Arc::clone(&emit))
            .unwrap();
        assert_eq!(
            speech.speak(req("a2", "a", "r1"), true, Arc::clone(&emit)),
            Err(Refusal::NotCharged)
        );
        assert!(speech.speak(req("b2", "b", "r2"), true, emit).is_ok());
    }

    mod previewing {
        use super::*;

        const T0: u64 = 1_000_000;

        #[test]
        fn a_preview_speaks_the_fixed_line_without_a_charge() {
            let (speech, stub, _seen, _emit) = setup();
            assert_eq!(
                speech.preview(
                    Some("com.apple.voice.premium.en-US.Zoe".into()),
                    1.5,
                    true,
                    T0
                ),
                Ok(())
            );
            assert_eq!(stub.calls(), vec![format!("speak {PREVIEW_TEXT}")]);
            assert_eq!(*stub.rates.lock().unwrap(), vec![0.59]);
            assert_eq!(
                *stub.voices.lock().unwrap(),
                vec![Some("com.apple.voice.premium.en-US.Zoe".to_string())]
            );
        }

        #[test]
        fn a_preview_is_refused_when_ai_enabled_is_off() {
            let (speech, stub, _seen, _emit) = setup();
            assert_eq!(speech.preview(None, 1.0, false, T0), Err(Refusal::AiOff));
            assert!(stub.calls().is_empty());
        }

        #[test]
        fn a_preview_sends_no_events_to_the_reply_player() {
            let (speech, stub, seen, _emit) = setup();
            speech.preview(None, 1.0, true, T0).unwrap();
            let sink = stub.sink(0);
            sink(SynthEvent::Word { start: 0, len: 2 });
            sink(SynthEvent::Done);
            assert!(seen.lock().unwrap().is_empty());
        }

        #[test]
        fn a_preview_stops_a_playing_reply_and_spends_its_charge() {
            let (speech, stub, seen, emit) = setup();
            speech.record_charge("r1");
            speech
                .speak(req("u1", "one two", "r1"), true, Arc::clone(&emit))
                .unwrap();
            speech.preview(None, 1.0, true, T0).unwrap();
            assert_eq!(
                stub.calls(),
                vec![
                    "speak one two".to_string(),
                    "stop".into(),
                    format!("speak {PREVIEW_TEXT}")
                ]
            );
            stub.sink(0)(SynthEvent::Word { start: 0, len: 3 });
            assert!(seen.lock().unwrap().is_empty());
            assert_eq!(
                speech.speak(req("u2", "three", "r1"), true, emit),
                Err(Refusal::NotCharged)
            );
        }

        #[test]
        fn a_preview_cannot_pay_for_a_reply() {
            let (speech, _stub, _seen, emit) = setup();
            speech.preview(None, 1.0, true, T0).unwrap();
            assert_eq!(
                speech.speak(req("u1", "a reply", PREVIEW_ID), true, emit),
                Err(Refusal::NotCharged)
            );
        }

        #[test]
        fn previews_are_limited_per_minute() {
            let (speech, stub, _seen, _emit) = setup();
            for i in 0..PREVIEW_LIMIT as u64 {
                assert_eq!(speech.preview(None, 1.0, true, T0 + i), Ok(()));
            }
            assert_eq!(
                speech.preview(None, 1.0, true, T0 + 59_999),
                Err(Refusal::TooManyPreviews)
            );
            assert_eq!(
                stub.calls()
                    .iter()
                    .filter(|c| c.starts_with("speak"))
                    .count(),
                PREVIEW_LIMIT
            );
            // The first preview has left the window.
            assert_eq!(speech.preview(None, 1.0, true, T0 + 60_000), Ok(()));
        }

        #[test]
        fn a_preview_spends_a_charge_that_has_not_started_playing() {
            let (speech, _stub, _seen, emit) = setup();
            speech.record_charge("r1");
            speech.preview(None, 1.0, true, T0).unwrap();
            assert_eq!(
                speech.speak(req("u1", "hi", "r1"), true, emit),
                Err(Refusal::NotCharged)
            );
        }

        #[test]
        fn a_preview_replaces_a_preview() {
            let (speech, stub, _seen, _emit) = setup();
            speech.preview(None, 1.0, true, T0).unwrap();
            speech.preview(None, 1.0, true, T0 + 1).unwrap();
            let line = format!("speak {PREVIEW_TEXT}");
            assert_eq!(stub.calls(), vec![line.clone(), "stop".into(), line]);
        }

        #[test]
        fn a_preview_over_the_limit_leaves_a_playing_reply_alone() {
            let (speech, stub, seen, emit) = setup();
            for i in 0..PREVIEW_LIMIT as u64 {
                speech.preview(None, 1.0, true, T0 + i).unwrap();
            }
            speech.record_charge("r1");
            speech
                .speak(req("u1", "one two", "r1"), true, Arc::clone(&emit))
                .unwrap();
            let calls = stub.calls().len();
            assert_eq!(
                speech.preview(None, 1.0, true, T0 + 100),
                Err(Refusal::TooManyPreviews)
            );
            assert_eq!(stub.calls().len(), calls);
            stub.sink(PREVIEW_LIMIT)(SynthEvent::Word { start: 0, len: 3 });
            assert_eq!(*seen.lock().unwrap(), vec![word("u1", 0, 3)]);
            assert!(speech.speak(req("u2", "three", "r1"), true, emit).is_ok());
        }

        #[test]
        fn a_refused_preview_does_not_use_up_the_limit() {
            let (speech, _stub, _seen, _emit) = setup();
            for _ in 0..PREVIEW_LIMIT {
                assert_eq!(speech.preview(None, 1.0, false, T0), Err(Refusal::AiOff));
            }
            assert_eq!(speech.preview(None, 1.0, true, T0), Ok(()));
        }
    }

    #[test]
    fn rate_maps_speed_onto_avspeech_rate() {
        assert_eq!(av_rate(1.0), 0.5);
        assert_eq!(av_rate(0.75), 0.24);
        assert_eq!(av_rate(2.0), 0.66);
        assert_eq!(av_rate(0.1), 0.24);
        assert_eq!(av_rate(9.0), 0.66);
        assert_eq!(av_rate(f64::NAN), 0.5);
        let mut last = 0.0;
        for i in 0..=125 {
            let r = av_rate(0.75 + i as f64 * 0.01);
            assert!(r >= last, "rate must not fall as speed rises");
            last = r;
        }
    }

    #[test]
    fn speak_passes_the_mapped_rate() {
        let (speech, stub, _seen, emit) = setup();
        speech.record_charge("r1");
        let mut r = req("u1", "hi", "r1");
        r.rate = 1.5;
        speech.speak(r, true, emit).unwrap();
        assert_eq!(*stub.rates.lock().unwrap(), vec![0.59]);
    }

    fn v(id: &str, name: &str, lang: &str, quality: &'static str) -> Voice {
        Voice {
            id: id.into(),
            name: name.into(),
            language: lang.into(),
            quality,
            gender: "unspecified",
        }
    }

    #[test]
    fn pickable_drops_novelty_voices_and_sorts() {
        let got = pickable(vec![
            v(
                "com.apple.voice.compact.fr-FR.Thomas",
                "Thomas",
                "fr-FR",
                "default",
            ),
            v(
                "com.apple.speech.synthesis.voice.Bells",
                "Bells",
                "en-US",
                "default",
            ),
            v(
                "com.apple.voice.compact.en-US.Samantha",
                "Samantha",
                "en-US",
                "default",
            ),
            v(
                "com.apple.voice.premium.en-US.Zoe",
                "Zoe",
                "en-US",
                "premium",
            ),
            v(
                "com.apple.voice.enhanced.en-US.Evan",
                "Evan",
                "en-US",
                "enhanced",
            ),
            v(
                "com.apple.voice.compact.en-GB.Daniel",
                "Daniel",
                "en-GB",
                "default",
            ),
        ]);
        let ids: Vec<&str> = got.iter().map(|v| v.name.as_str()).collect();
        assert_eq!(ids, vec!["Daniel", "Zoe", "Evan", "Samantha", "Thomas"]);
    }

    mod charging {
        use super::*;
        use crate::speech_meter::pay_at;
        use crate::speech_meter::tests::{relay, token, PAID};

        #[test]
        fn a_reply_charged_through_the_relay_plays_and_an_uncharged_one_is_refused() {
            let (speech, stub, _, emit) = setup();
            let (base, _) = relay(vec![PAID]);
            let paid = pay_at(true, 1489, &base, &token());
            assert!(matches!(
                record_if_paid(&speech, "r1", paid),
                Charge::Ok { .. }
            ));
            speech
                .speak(req("u1", "First.", "r1"), true, Arc::clone(&emit))
                .unwrap();
            speech
                .speak(req("u2", "Second.", "r1"), true, Arc::clone(&emit))
                .unwrap();
            assert_eq!(
                speech.speak(req("u3", "Other.", "r2"), true, emit),
                Err(Refusal::NotCharged)
            );
            assert_eq!(stub.calls(), vec!["speak First.", "stop", "speak Second."]);
        }

        #[test]
        fn a_reply_the_relay_refuses_is_not_spoken() {
            let (speech, stub, _, emit) = setup();
            let (base, _) = relay(vec![(
                "402 Payment Required",
                r#"{"error":"insufficient_credits"}"#,
            )]);
            let refused = pay_at(true, 10, &base, &token());
            assert_eq!(record_if_paid(&speech, "r1", refused), Charge::NoCredits);
            assert_eq!(
                speech.speak(req("u1", "Hi.", "r1"), true, emit),
                Err(Refusal::NotCharged)
            );
            assert!(stub.calls().is_empty());
        }

        #[test]
        fn ai_enabled_off_is_refused_before_the_relay_and_at_speaking() {
            let (speech, _, _, emit) = setup();
            let off = pay_at(false, 10, "http://127.0.0.1:9", &token());
            assert_eq!(record_if_paid(&speech, "r1", off), Charge::AiOff);
            speech.record_charge("r1");
            assert_eq!(
                speech.speak(req("u1", "Hi.", "r1"), false, emit),
                Err(Refusal::AiOff)
            );
        }
    }
}
