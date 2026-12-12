// Adapted from try-sparkle/sparkle @ 787cec14f52b7cc1556b948ac0055a43765f1f20
// Original path: apps/desktop/src-tauri/src/transcribe.rs
// Licensed under the Apache License, Version 2.0: see LICENSES/Apache-2.0.txt and NOTICE-sparkle
// at the repository root. "Sparkle" is a trademark of its owners; Yoke does not use it.
// Modified for Yoke: `ParakeetTdt` is renamed `VadSession` and no longer decodes (the engine's
// worker does), the cloud-only `discard_segments` and the synchronous `Transcriber` trait were
// dropped, `finalize` returns samples, model checks call `model::verify_sizes`, comments shortened.

//! On-device STT: Silero VAD segments -> Parakeet-TDT offline transducer, via sherpa-onnx.

use super::model::{self, ModelPaths};
use sherpa_onnx::{
    OfflineRecognizer, OfflineRecognizerConfig, OfflineTransducerModelConfig, SileroVadModelConfig,
    VadModelConfig, VoiceActivityDetector,
};
use std::sync::{Arc, Mutex};

pub const SAMPLE_RATE: u32 = 16_000;
const WINDOW: usize = 512;

/// How long the VAD waits in silence before it closes a segment.
pub const MIN_SILENCE_SECONDS: f32 = 0.25;

/// Buffers a stream of samples into exactly-512-sample windows (Silero's required size).
#[derive(Default)]
pub struct WindowBuffer {
    buf: Vec<f32>,
}

impl WindowBuffer {
    pub fn push(&mut self, frame: &[f32]) -> Vec<[f32; WINDOW]> {
        self.buf.extend_from_slice(frame);
        let n_windows = self.buf.len() / WINDOW;
        let mut out = Vec::with_capacity(n_windows);
        for i in 0..n_windows {
            let mut w = [0f32; WINDOW];
            w.copy_from_slice(&self.buf[i * WINDOW..(i + 1) * WINDOW]);
            out.push(w);
        }
        if n_windows > 0 {
            self.buf.drain(..n_windows * WINDOW);
        }
        out
    }

    /// Take the leftover (<512) samples, if any.
    pub fn drain(&mut self) -> Option<Vec<f32>> {
        if self.buf.is_empty() {
            None
        } else {
            Some(std::mem::take(&mut self.buf))
        }
    }
}

/// The heavy Parakeet transducer, shared with the decode worker so decoding never runs on the
/// audio path. It holds no per-session state: each segment gets a fresh stream.
pub struct Decoder {
    recognizer: Mutex<OfflineRecognizer>,
}

impl Decoder {
    pub fn transcribe(&self, samples: &[f32]) -> String {
        let rec = self.recognizer.lock().unwrap_or_else(|p| p.into_inner());
        let stream = rec.create_stream();
        stream.accept_waveform(SAMPLE_RATE as i32, samples);
        rec.decode(&stream);
        stream.get_result().map(|r| r.text).unwrap_or_default()
    }
}

/// The loaded recognizer, kept for the life of the process and reused by every session.
///
/// Loading it takes seconds, and 30+ s on a busy machine. Reloading per arm meant a push-to-talk
/// release always landed mid-load and the mic captured nothing, so it is loaded once and never
/// evicted (about 700 MB resident after the first use).
static DECODER_CACHE: Mutex<Option<Arc<Decoder>>> = Mutex::new(None);

/// Return the cached value, or build and cache it. A failed build is not cached, so the next
/// attempt retries.
pub(crate) fn cached_or_build<T, E>(
    cache: &Mutex<Option<Arc<T>>>,
    build: impl FnOnce() -> Result<Arc<T>, E>,
) -> Result<Arc<T>, E> {
    let mut slot = cache.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(hit) = slot.as_ref() {
        return Ok(hit.clone());
    }
    let built = build()?;
    *slot = Some(built.clone());
    Ok(built)
}

pub fn decoder_loaded() -> bool {
    DECODER_CACHE
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_some()
}

fn load_decoder(m: &ModelPaths) -> Result<Arc<Decoder>, String> {
    // Every path to ONNX Runtime goes through a size check: a malformed .onnx aborts the process.
    model::verify_sizes(m)?;
    let mut rc = OfflineRecognizerConfig::default();
    rc.model_config.transducer = OfflineTransducerModelConfig {
        encoder: Some(m.encoder.to_string_lossy().into_owned()),
        decoder: Some(m.decoder.to_string_lossy().into_owned()),
        joiner: Some(m.joiner.to_string_lossy().into_owned()),
    };
    rc.model_config.tokens = Some(m.tokens.to_string_lossy().into_owned());
    rc.model_config.provider = Some("cpu".into());
    rc.model_config.num_threads = 2;
    let recognizer = OfflineRecognizer::create(&rc).ok_or_else(|| {
        "failed to create the speech recognizer (check the model files)".to_string()
    })?;
    Ok(Arc::new(Decoder {
        recognizer: Mutex::new(recognizer),
    }))
}

/// The process-wide decoder, loading it on first use. Callers hold the engine's model lock
/// across `model::ensure` and this, so a download can't replace files mid-load.
pub fn shared_decoder(m: &ModelPaths) -> Result<Arc<Decoder>, String> {
    cached_or_build(&DECODER_CACHE, || load_decoder(m))
}

/// Per-session voice activity detection. Rebuilt every session; cheap next to the decoder.
pub struct VadSession {
    vad: VoiceActivityDetector,
    window: WindowBuffer,
}

impl VadSession {
    pub fn new(m: &ModelPaths) -> Result<Self, String> {
        // Checked here too: this hands silero_vad.onnx straight to ONNX Runtime.
        model::verify_sizes(m)?;
        let sv = SileroVadModelConfig {
            model: Some(m.vad.to_string_lossy().into_owned()),
            threshold: 0.5,
            min_silence_duration: MIN_SILENCE_SECONDS,
            min_speech_duration: 0.25,
            max_speech_duration: 8.0,
            ..Default::default()
        };
        let cfg = VadModelConfig {
            silero_vad: sv,
            sample_rate: SAMPLE_RATE as i32,
            num_threads: 1,
            provider: Some("cpu".into()),
            ..Default::default()
        };
        let vad = VoiceActivityDetector::create(&cfg, 30.0).ok_or_else(|| {
            "failed to create the voice activity detector (check silero_vad.onnx)".to_string()
        })?;
        Ok(Self {
            vad,
            window: WindowBuffer::default(),
        })
    }

    /// Whether Silero hears speech right now (flips within a window of onset).
    pub fn speaking(&self) -> bool {
        self.vad.detected()
    }

    /// Feed 16 kHz mono samples; return the samples of any segments that closed.
    pub fn accept(&mut self, frame: &[f32]) -> Vec<Vec<f32>> {
        for w in self.window.push(frame) {
            self.vad.accept_waveform(&w);
        }
        self.drain_segments()
    }

    /// End of input: flush the VAD and return any trailing segment.
    pub fn finalize(&mut self) -> Vec<Vec<f32>> {
        if let Some(tail) = self.window.drain() {
            let mut padded = [0f32; WINDOW];
            let n = tail.len().min(WINDOW);
            padded[..n].copy_from_slice(&tail[..n]);
            self.vad.accept_waveform(&padded);
        }
        self.vad.flush();
        self.drain_segments()
    }

    fn drain_segments(&self) -> Vec<Vec<f32>> {
        let mut out = Vec::new();
        // front() returns an owned segment whose Drop frees memory that pop() may also free:
        // drop the segment before pop().
        while let Some(seg) = self.vad.front() {
            let samples = seg.samples().to_vec();
            drop(seg);
            self.vad.pop();
            out.push(samples);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_buffer_emits_full_512_windows_and_retains_remainder() {
        let mut wb = WindowBuffer::default();
        assert_eq!(wb.push(&vec![0.0; 500]).len(), 0);
        let out = wb.push(&vec![0.0; 600]);
        assert_eq!(out.len(), 2);
        assert_eq!(wb.drain().unwrap().len(), 76);
        assert!(wb.drain().is_none());
    }

    #[test]
    fn cache_builds_once_and_does_not_cache_failures() {
        let cache: Mutex<Option<Arc<u32>>> = Mutex::new(None);
        let calls = std::cell::Cell::new(0);
        let fail: Result<Arc<u32>, &str> = cached_or_build(&cache, || {
            calls.set(calls.get() + 1);
            Err("transient")
        });
        assert!(fail.is_err());
        let a = cached_or_build::<u32, ()>(&cache, || {
            calls.set(calls.get() + 1);
            Ok(Arc::new(7))
        })
        .unwrap();
        let b = cached_or_build::<u32, ()>(&cache, || {
            calls.set(calls.get() + 1);
            Ok(Arc::new(8))
        })
        .unwrap();
        assert_eq!((*a, *b), (7, 7));
        assert!(Arc::ptr_eq(&a, &b));
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn load_rejects_a_truncated_model_instead_of_reaching_onnx_runtime() {
        let dir = tempfile::tempdir().unwrap();
        let m = model::model_paths(dir.path());
        std::fs::create_dir_all(m.encoder.parent().unwrap()).unwrap();
        std::fs::write(&m.encoder, b"short").unwrap();
        let Err(err) = load_decoder(&m) else {
            panic!("a truncated encoder must not reach sherpa-onnx")
        };
        assert!(err.contains("encoder.int8.onnx"), "{err}");
        let Err(err) = VadSession::new(&m) else {
            panic!("a truncated model must not reach sherpa-onnx")
        };
        assert!(err.contains("encoder.int8.onnx"), "{err}");
    }
}
