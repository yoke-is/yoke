//! The speech pipeline, independent of where audio comes from (mic or WAV file):
//! 16 kHz mono frames -> level meter + Silero VAD -> decode worker (Parakeet) -> events.
//!
//! Event order per closed segment is always `partial` then `speech-end`, so the auto-send
//! countdown scores the sentence it is about to send.

use super::dsp::rms_level;
use super::model::{self, ModelPaths, Progress};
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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum VoiceEvent {
    Level { rms: f32 },
    Speaking { speaking: bool },
    Partial { text: String },
    SpeechEnd,
    Final { text: String },
    Warning { kind: String, message: String },
}

pub type Sink = Arc<dyn Fn(VoiceEvent) + Send + Sync>;

/// Held across `model::ensure` and the decoder load, so a first-run download can never replace
/// files while ONNX Runtime is opening them.
static MODEL_LOCK: Mutex<()> = Mutex::new(());

/// Make sure the models are on disk and the decoder is loaded (once per process).
pub fn prepare(root: &Path, progress: &dyn Fn(Progress)) -> Result<(ModelPaths, Arc<Decoder>), String> {
    let _guard = MODEL_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let paths = model::ensure(root, progress)?;
    let decoder = transcribe::shared_decoder(&paths)?;
    Ok((paths, decoder))
}

pub struct Pipeline {
    vad: VadSession,
    sink: Sink,
    worker: Option<(Sender<Vec<f32>>, JoinHandle<Vec<String>>)>,
    meter: Meter,
    speaking: bool,
}

impl Pipeline {
    pub fn new(paths: &ModelPaths, decoder: Arc<Decoder>, sink: Sink) -> Result<Self, String> {
        let vad = VadSession::new(paths)?;
        let (tx, rx) = mpsc::channel::<Vec<f32>>();
        let worker_sink = sink.clone();
        let handle = std::thread::Builder::new()
            .name("yoke-voice-decode".into())
            .spawn(move || {
                let mut texts = Vec::new();
                for segment in rx {
                    let text = decoder.transcribe(&segment).trim().to_string();
                    if !text.is_empty() {
                        worker_sink(VoiceEvent::Partial { text: text.clone() });
                        texts.push(text);
                    }
                    worker_sink(VoiceEvent::SpeechEnd);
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
        self.ship(segments);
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
                let _ = tx.send(s);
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
                emit(VoiceEvent::Level { rms: rms_level(&self.buf) });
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
            r.samples::<i32>().map(|s| s.unwrap_or(0) as f32 / scale).collect()
        }
    };
    Ok(super::dsp::downmix_resample(&interleaved, spec.channels, spec.sample_rate))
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
        std::env::var("YOKE_MODEL_DIR").map(Into::into).unwrap_or_else(|_| model::default_root())
    }

    /// The whole pipeline on a recorded voice: speech produces level and speaking events, then a
    /// partial with the words, then speech-end, then final.
    #[test]
    #[ignore = "needs the downloaded models; set YOKE_MODEL_DIR or run after first download"]
    fn wav_through_the_pipeline_yields_ordered_events() {
        let root = model_root();
        let (paths, decoder) = prepare(&root, &|_| {}).expect("models");
        let wav = root.join(model::ASR_DIR).join("test_wavs/0.wav");
        let wav = if wav.exists() { wav } else { std::path::PathBuf::from(std::env::var("YOKE_TEST_WAV").unwrap()) };
        let samples = read_wav(&wav).unwrap();
        let (sink, events) = collecting_sink();
        let mut p = Pipeline::new(&paths, decoder, sink).unwrap();
        for chunk in samples.chunks(1600) {
            p.push(chunk);
        }
        let text = p.finish();
        let ev = events.lock().unwrap().clone();
        assert!(text.contains("Phebe"), "unexpected transcript: {text:?}");
        assert!(ev.iter().any(|e| matches!(e, VoiceEvent::Level { rms } if *rms > 0.01)));
        assert!(ev.contains(&VoiceEvent::Speaking { speaking: true }));
        let first_partial = ev.iter().position(|e| matches!(e, VoiceEvent::Partial { .. })).unwrap();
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
        assert!(second < std::time::Duration::from_millis(500), "second prepare reloaded: {second:?}");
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
        assert!(ev.iter().all(|e| matches!(e, VoiceEvent::Level { rms } if (*rms - 0.25).abs() < 1e-6)));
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
        assert!(!events.lock().unwrap().iter().any(|e| matches!(e, VoiceEvent::Warning { .. })));
    }
}
