//! The speech pipeline, independent of where audio comes from (mic or WAV file):
//! 16 kHz mono frames -> level meter + Silero VAD -> decode worker (Parakeet) -> events.
//!
//! Event order per closed segment is always `partial` then `speech-end`, so the auto-send
//! countdown scores the sentence it is about to send. While a segment is still open, its audio so
//! far is decoded about every [`INTERIM_SAMPLES`] and sent as `interim`, so words show while the
//! speaker is still talking; the segment's `partial` replaces them.

use super::dsp::rms_level;
use super::model::{self, ModelPaths, Progress};
use super::speaker::VoiceMatch;
use super::transcribe::{self, Decoder, VadSession, SAMPLE_RATE};
use serde::Serialize;
use std::path::Path;
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

/// One level reading per 40 ms of audio.
pub const LEVEL_SAMPLES: usize = (SAMPLE_RATE as usize) * 40 / 1000;
/// A mic that delivers only exact zeros for this long is treated as dead (macOS gives a denied
/// app a working stream of zeros).
const SILENT_MIC_SAMPLES: usize = (SAMPLE_RATE as usize) * 3 / 2;
/// How much new open speech triggers another interim decode.
pub const INTERIM_SAMPLES: usize = (SAMPLE_RATE as usize) * 4 / 5;
/// Audio kept from before the VAD reports speech, which it does a window or two late.
const PREROLL_SAMPLES: usize = (SAMPLE_RATE as usize) * 2 / 5;
/// Quiet after which a segment the VAD never closed counts as over: well past its hangover.
const UNCLOSED_QUIET_SAMPLES: usize =
    (SAMPLE_RATE as f32 * transcribe::MIN_SILENCE_SECONDS * 4.0) as usize;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum VoiceEvent {
    Level {
        rms: f32,
    },
    Speaking {
        speaking: bool,
    },
    Partial {
        text: String,
        /// How the segment's voice scored against the owner's voiceprint; absent when there is
        /// no voiceprint or the segment was too short to judge.
        #[serde(skip_serializing_if = "Option::is_none")]
        voice: Option<VoiceMatch>,
    },
    /// The words of the segment still open, so far; replaced by the next interim or partial.
    Interim {
        text: String,
    },
    SpeechEnd,
    Final {
        text: String,
    },
    Warning {
        kind: String,
        message: String,
    },
}

pub type Sink = Arc<dyn Fn(VoiceEvent) + Send + Sync>;

/// Scores a closed segment's voice (see [`super::speaker::check`]).
pub type Checker = Arc<dyn Fn(&[f32]) -> Option<VoiceMatch> + Send + Sync>;

/// Held across `model::ensure` and the decoder load, so a first-run download can never replace
/// files while ONNX Runtime is opening them.
static MODEL_LOCK: Mutex<()> = Mutex::new(());

/// Make sure the models are on disk and the decoder is loaded (once per process). An error is
/// worded for the person.
pub fn prepare(
    root: &Path,
    progress: &dyn Fn(Progress),
) -> Result<(ModelPaths, Arc<Decoder>), String> {
    let _guard = MODEL_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let paths = model::ensure(root, progress)?;
    let decoder = transcribe::shared_decoder(&paths).map_err(model::cant_open)?;
    Ok((paths, decoder))
}

/// Work for the decode thread, in the order the audio arrived.
#[derive(Debug, PartialEq)]
pub enum Job {
    Segment(Vec<f32>),
    Interim(Vec<f32>),
}

/// The jobs worth running from what has queued up: every segment, and an interim only if it is
/// the newest job (anything older is already covered by a later segment or interim).
pub fn worth_running(mut batch: Vec<Job>) -> Vec<Job> {
    let last = batch.len().saturating_sub(1);
    let mut i = 0;
    batch.retain(|j| {
        i += 1;
        matches!(j, Job::Segment(_)) || i - 1 == last
    });
    batch
}

/// The audio of the segment the VAD still has open, with a little from before its onset.
#[derive(Default)]
pub struct OpenSpeech {
    buf: Vec<f32>,
    shipped: usize,
    /// Speech started and the VAD hasn't closed its segment yet (it may dip to silence meanwhile).
    open: bool,
    /// Samples since the VAD last reported speech.
    quiet: usize,
}

impl OpenSpeech {
    /// Add a frame; returns the open audio when enough new speech has come in to decode again.
    pub fn push(&mut self, frame: &[f32], speaking: bool, closed: bool) -> Option<Vec<f32>> {
        if closed {
            self.buf.clear();
            self.shipped = 0;
            self.open = false;
        }
        self.quiet = if speaking {
            0
        } else {
            self.quiet + frame.len()
        };
        // A segment the VAD never closed is over once it has been quiet well past its hangover.
        self.open = speaking || (self.open && self.quiet < UNCLOSED_QUIET_SAMPLES);
        self.buf.extend_from_slice(frame);
        if !self.open {
            let keep = self.buf.len().saturating_sub(PREROLL_SAMPLES);
            self.buf.drain(..keep);
            self.shipped = 0;
            return None;
        }
        if speaking && self.buf.len() >= self.shipped + INTERIM_SAMPLES {
            self.shipped = self.buf.len();
            return Some(self.buf.clone());
        }
        None
    }
}

pub struct Pipeline {
    vad: VadSession,
    sink: Sink,
    worker: Option<(Sender<Job>, JoinHandle<Vec<String>>)>,
    meter: Meter,
    speaking: bool,
    open: OpenSpeech,
}

impl Pipeline {
    pub fn new(paths: &ModelPaths, decoder: Arc<Decoder>, sink: Sink) -> Result<Self, String> {
        Self::with_checker(paths, decoder, sink, None)
    }

    /// A pipeline whose segments with words are also scored by `checker`.
    pub fn with_checker(
        paths: &ModelPaths,
        decoder: Arc<Decoder>,
        sink: Sink,
        checker: Option<Checker>,
    ) -> Result<Self, String> {
        let vad = VadSession::new(paths)?;
        let (tx, rx) = mpsc::channel::<Job>();
        let worker_sink = sink.clone();
        // one-shot: decodes one voice session, which the stop ends
        let handle = std::thread::Builder::new()
            .name("yoke-voice-decode".into())
            .spawn(move || {
                let mut texts = Vec::new();
                while let Ok(first) = rx.recv() {
                    for job in worth_running(std::iter::once(first).chain(rx.try_iter()).collect())
                    {
                        match job {
                            Job::Segment(segment) => {
                                let text = decoder.transcribe(&segment).trim().to_string();
                                if !text.is_empty() {
                                    let voice = checker.as_ref().and_then(|c| c(&segment));
                                    worker_sink(VoiceEvent::Partial {
                                        text: text.clone(),
                                        voice,
                                    });
                                    texts.push(text);
                                }
                                worker_sink(VoiceEvent::SpeechEnd);
                            }
                            Job::Interim(open) => {
                                let text = decoder.transcribe(&open).trim().to_string();
                                if !text.is_empty() {
                                    worker_sink(VoiceEvent::Interim { text });
                                }
                            }
                        }
                    }
                }
                texts
            })
            .map_err(|e| format!("couldn't start the decode thread: {e}"))?;
        Ok(Self {
            vad,
            sink,
            worker: Some((tx, handle)),
            meter: Meter::default(),
            speaking: false,
            open: OpenSpeech::default(),
        })
    }

    /// Feed 16 kHz mono samples.
    pub fn push(&mut self, frame: &[f32]) {
        self.meter.feed(frame, &*self.sink);
        let segments = self.vad.accept(frame);
        let speaking = self.vad.speaking();
        if speaking != self.speaking {
            self.speaking = speaking;
            (self.sink)(VoiceEvent::Speaking { speaking });
        }
        let interim = self.open.push(frame, speaking, !segments.is_empty());
        self.ship(segments);
        if let (Some(open), Some((tx, _))) = (interim, &self.worker) {
            let _ = tx.send(Job::Interim(open));
        }
    }

    /// End of input: flush the trailing segment, wait for decoding, emit `final`.
    /// Returns everything transcribed in this session.
    pub fn finish(mut self) -> String {
        let tail = self.vad.finalize();
        self.ship(tail);
        if self.speaking {
            (self.sink)(VoiceEvent::Speaking { speaking: false });
        }
        let texts = match self.worker.take() {
            Some((tx, handle)) => {
                drop(tx);
                handle.join().unwrap_or_default()
            }
            None => Vec::new(),
        };
        let text = texts.join(" ");
        (self.sink)(VoiceEvent::Final { text: text.clone() });
        text
    }

    fn ship(&self, segments: Vec<Vec<f32>>) {
        if let Some((tx, _)) = &self.worker {
            for s in segments {
                let _ = tx.send(Job::Segment(s));
            }
        }
    }
}

/// Emits one `level` per 40 ms and warns once if the input is nothing but exact zeros.
#[derive(Default)]
pub struct Meter {
    buf: Vec<f32>,
    seen: usize,
    heard_signal: bool,
    warned_silent: bool,
}

impl Meter {
    pub fn feed(&mut self, frame: &[f32], emit: &dyn Fn(VoiceEvent)) {
        if !self.heard_signal && !self.warned_silent {
            self.heard_signal = frame.iter().any(|s| *s != 0.0);
            self.seen += frame.len();
            if !self.heard_signal && self.seen >= SILENT_MIC_SAMPLES {
                self.warned_silent = true;
                emit(VoiceEvent::Warning {
                    kind: "silent-mic".into(),
                    message: "The microphone is sending only silence. Check that it isn't muted, \
                              or pick another input in System Settings > Sound."
                        .into(),
                });
            }
        }
        let mut rest = frame;
        while !rest.is_empty() {
            let take = (LEVEL_SAMPLES - self.buf.len()).min(rest.len());
            self.buf.extend_from_slice(&rest[..take]);
            rest = &rest[take..];
            if self.buf.len() == LEVEL_SAMPLES {
                emit(VoiceEvent::Level {
                    rms: rms_level(&self.buf),
                });
                self.buf.clear();
            }
        }
    }
}

/// Read a 16-bit or float WAV and convert it to 16 kHz mono.
pub fn read_wav(path: &Path) -> Result<Vec<f32>, String> {
    let mut r = hound::WavReader::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let spec = r.spec();
    let interleaved: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => r.samples::<f32>().map(|s| s.unwrap_or(0.0)).collect(),
        hound::SampleFormat::Int => {
            let scale = (1i64 << (spec.bits_per_sample - 1)) as f32;
            r.samples::<i32>()
                .map(|s| s.unwrap_or(0) as f32 / scale)
                .collect()
        }
    };
    Ok(super::dsp::downmix_resample(
        &interleaved,
        spec.channels,
        spec.sample_rate,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn collecting_sink() -> (Sink, Arc<Mutex<Vec<VoiceEvent>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let e = events.clone();
        (Arc::new(move |ev| e.lock().unwrap().push(ev)), events)
    }

    /// Where the real models are; tests that need them are ignored unless this is set.
    fn model_root() -> std::path::PathBuf {
        std::env::var("YOKE_MODEL_DIR")
            .map(Into::into)
            .unwrap_or_else(|_| model::default_root())
    }

    /// The whole pipeline on a recorded voice: speech produces level and speaking events, then a
    /// partial with the words, then speech-end, then final.
    #[test]
    #[ignore = "needs the downloaded models; set YOKE_MODEL_DIR or run after first download"]
    fn wav_through_the_pipeline_yields_ordered_events() {
        let root = model_root();
        let (paths, decoder) = prepare(&root, &|_| {}).expect("models");
        let wav = root.join(model::ASR_DIR).join("test_wavs/0.wav");
        let wav = if wav.exists() {
            wav
        } else {
            std::path::PathBuf::from(std::env::var("YOKE_TEST_WAV").unwrap())
        };
        let samples = read_wav(&wav).unwrap();
        let (sink, events) = collecting_sink();
        let mut p = Pipeline::new(&paths, decoder, sink).unwrap();
        for chunk in samples.chunks(1600) {
            p.push(chunk);
        }
        let text = p.finish();
        let ev = events.lock().unwrap().clone();
        assert!(text.contains("Phebe"), "unexpected transcript: {text:?}");
        assert!(ev
            .iter()
            .any(|e| matches!(e, VoiceEvent::Level { rms } if *rms > 0.01)));
        assert!(ev.contains(&VoiceEvent::Speaking { speaking: true }));
        let first_partial = ev
            .iter()
            .position(|e| matches!(e, VoiceEvent::Partial { .. }))
            .unwrap();
        let first_end = ev.iter().position(|e| *e == VoiceEvent::SpeechEnd).unwrap();
        assert!(first_partial < first_end, "partial must precede speech-end");
        assert!(matches!(ev.last(), Some(VoiceEvent::Final { .. })));
    }

    #[test]
    #[ignore = "needs the downloaded models; set YOKE_MODEL_DIR or run after first download"]
    fn the_decoder_is_loaded_once_per_process() {
        let root = model_root();
        let t0 = std::time::Instant::now();
        let (_, a) = prepare(&root, &|_| {}).unwrap();
        let first = t0.elapsed();
        let t1 = std::time::Instant::now();
        let (_, b) = prepare(&root, &|_| {}).unwrap();
        let second = t1.elapsed();
        assert!(Arc::ptr_eq(&a, &b));
        eprintln!("first load {first:?}, second {second:?}");
        assert!(
            second < std::time::Duration::from_millis(500),
            "second prepare reloaded: {second:?}"
        );
    }

    #[test]
    fn only_the_newest_interim_is_decoded_and_every_segment_is() {
        let batch = vec![
            Job::Interim(vec![1.0]),
            Job::Segment(vec![2.0]),
            Job::Interim(vec![3.0]),
            Job::Interim(vec![4.0]),
        ];
        assert_eq!(
            worth_running(batch),
            vec![Job::Segment(vec![2.0]), Job::Interim(vec![4.0])]
        );
        let batch = vec![Job::Interim(vec![1.0]), Job::Segment(vec![2.0])];
        assert_eq!(worth_running(batch), vec![Job::Segment(vec![2.0])]);
    }

    /// Long unbroken speech, the case where the VAD closes nothing for seconds, still yields
    /// open audio to decode about every INTERIM_SAMPLES, preroll included.
    #[test]
    fn open_speech_is_shipped_while_talking_without_a_pause() {
        let mut o = OpenSpeech::default();
        assert_eq!(o.push(&[0.0; 16_000], false, false), None);
        let frame = [0.1; 1_600];
        let shipped: Vec<Vec<f32>> = (0..50)
            .filter_map(|_| o.push(&frame, true, false))
            .collect();
        // The first decode comes once the open audio (preroll + speech) reaches INTERIM_SAMPLES.
        assert_eq!(shipped[0].len(), INTERIM_SAMPLES);
        assert_eq!(&shipped[0][..PREROLL_SAMPLES], &[0.0; PREROLL_SAMPLES][..]);
        assert!(shipped
            .windows(2)
            .all(|w| w[1].len() == w[0].len() + INTERIM_SAMPLES));
        assert_eq!(
            shipped.len(),
            (PREROLL_SAMPLES + 50 * 1_600) / INTERIM_SAMPLES
        );
        // A dip in the VAD inside the segment keeps the audio; the next decode covers all of it.
        let before = shipped.last().unwrap().len();
        o.push(&[0.0; 1_600], false, false);
        let after = (0..8).find_map(|_| o.push(&frame, true, false)).unwrap();
        assert!(after.len() > before);
        // A segment the VAD never closes ends after a second of quiet: back to preroll only.
        for _ in 0..20 {
            o.push(&[0.0; 1_600], false, false);
        }
        assert_eq!(o.buf.len(), PREROLL_SAMPLES);
        // A closed segment starts the open audio over.
        assert_eq!(o.push(&frame, true, true), None);
    }

    /// The real models on the replayed WAV: words arrive as `interim` before the first `partial`.
    #[test]
    #[ignore = "needs the downloaded models; set YOKE_MODEL_DIR or run after first download"]
    fn interim_words_arrive_before_the_segment_closes() {
        let root = model_root();
        let (paths, decoder) = prepare(&root, &|_| {}).expect("models");
        let wav = std::env::var("YOKE_TEST_WAV")
            .map(Into::into)
            .unwrap_or_else(|_| root.join(model::ASR_DIR).join("test_wavs/0.wav"));
        let samples = read_wav(&wav).unwrap();
        let (sink, events) = collecting_sink();
        let mut p = Pipeline::new(&paths, decoder, sink).unwrap();
        for chunk in samples.chunks(1600) {
            p.push(chunk);
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        p.finish();
        let ev = events.lock().unwrap().clone();
        let first_interim = ev
            .iter()
            .position(|e| matches!(e, VoiceEvent::Interim { text } if !text.is_empty()));
        let first_partial = ev
            .iter()
            .position(|e| matches!(e, VoiceEvent::Partial { .. }))
            .unwrap();
        assert!(
            first_interim.is_some_and(|i| i < first_partial),
            "no interim before the first partial"
        );
    }

    #[test]
    fn meter_emits_one_level_per_40ms_across_uneven_frames() {
        let (sink, events) = collecting_sink();
        let mut m = Meter::default();
        // 1000 ms of a constant 0.25 signal, in frames that don't line up with 640 samples.
        for _ in 0..16 {
            m.feed(&[0.25; 1000], &*sink);
        }
        let ev = events.lock().unwrap();
        assert_eq!(ev.len(), 16_000 / LEVEL_SAMPLES);
        assert!(ev
            .iter()
            .all(|e| matches!(e, VoiceEvent::Level { rms } if (*rms - 0.25).abs() < 1e-6)));
    }

    #[test]
    fn exact_zeros_raise_the_silent_mic_warning_once() {
        let (sink, events) = collecting_sink();
        let mut m = Meter::default();
        for _ in 0..50 {
            m.feed(&[0.0; 1600], &*sink);
        }
        let warnings = events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, VoiceEvent::Warning { kind, .. } if kind == "silent-mic"))
            .count();
        assert_eq!(warnings, 1);
    }

    #[test]
    fn real_signal_never_raises_the_silent_mic_warning() {
        let (sink, events) = collecting_sink();
        let mut m = Meter::default();
        m.feed(&[0.001; 160], &*sink);
        for _ in 0..50 {
            m.feed(&[0.0; 1600], &*sink);
        }
        assert!(!events
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, VoiceEvent::Warning { .. })));
    }
}
