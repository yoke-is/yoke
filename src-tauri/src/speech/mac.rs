//! AVSpeechSynthesizer as a [`Synth`].
//!
//! AVSpeechSynthesizer delivers its delegate callbacks on the main queue, so the synthesizer
//! and its delegate live there too: every call is sent to the main queue in order, and only
//! `Send` data crosses over.

use super::{output::Output, Sink, Synth, SynthEvent, Utterance, Voice};
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_avf_audio::{
    AVAudioBuffer, AVAudioPCMBuffer, AVSpeechBoundary, AVSpeechSynthesisMarker,
    AVSpeechSynthesisMarkerMark, AVSpeechSynthesisVoice, AVSpeechSynthesisVoiceGender,
    AVSpeechSynthesisVoiceQuality, AVSpeechSynthesizer, AVSpeechSynthesizerDelegate,
    AVSpeechUtterance,
};
use objc2_foundation::{NSArray, NSObject, NSObjectProtocol, NSRange, NSString};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Which sink each in-flight utterance reports to, by the utterance's address.
#[derive(Default)]
struct Ivars {
    sinks: Mutex<HashMap<usize, Sink>>,
    output: Mutex<Option<(usize, Output)>>,
    live: Mutex<Option<Arc<AtomicBool>>>,
}

impl Ivars {
    fn output(&self, u: &AVSpeechUtterance) -> Option<Output> {
        self.output
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|(id, _)| *id == key(u))
            .map(|(_, output)| output.clone())
    }

    fn sink(&self, u: &AVSpeechUtterance) -> Option<Sink> {
        let sinks = self.sinks.lock().unwrap_or_else(|e| e.into_inner());
        sinks.get(&key(u)).cloned()
    }

    fn take(&self, u: &AVSpeechUtterance) -> Option<Sink> {
        let mut sinks = self.sinks.lock().unwrap_or_else(|e| e.into_inner());
        sinks.remove(&key(u))
    }
}

fn key(u: &AVSpeechUtterance) -> usize {
    u as *const AVSpeechUtterance as usize
}

define_class!(
    #[unsafe(super(NSObject))]
    #[ivars = Ivars]
    struct Delegate;

    unsafe impl NSObjectProtocol for Delegate {}

    unsafe impl AVSpeechSynthesizerDelegate for Delegate {
        #[unsafe(method(speechSynthesizer:willSpeakRangeOfSpeechString:utterance:))]
        fn will_speak(&self, _s: &AVSpeechSynthesizer, range: NSRange, u: &AVSpeechUtterance) {
            if self.ivars().output(u).is_some() {
                return;
            }
            if let Some(sink) = self.ivars().sink(u) {
                sink(SynthEvent::Word {
                    start: range.location,
                    len: range.length,
                });
            }
        }

        #[unsafe(method(speechSynthesizer:didFinishSpeechUtterance:))]
        fn did_finish(&self, _s: &AVSpeechSynthesizer, u: &AVSpeechUtterance) {
            if let Some(output) = self.ivars().output(u) {
                output.synthesis_finished();
                return;
            }
            if let Some(sink) = self.ivars().take(u) {
                sink(SynthEvent::Done);
            }
        }

        // A cancel Yoke asked for (stop, or a new speak) reaches a sink whose utterance is no
        // longer current, so the engine drops it; any other cancel is reported.
        #[unsafe(method(speechSynthesizer:didCancelSpeechUtterance:))]
        fn did_cancel(&self, _s: &AVSpeechSynthesizer, u: &AVSpeechUtterance) {
            if let Some(output) = self.ivars().output(u) {
                output.stop();
            }
            if let Some(sink) = self.ivars().take(u) {
                sink(SynthEvent::Error("Speech stopped unexpectedly.".into()));
            }
        }
    }
);

struct OnMain {
    synth: Retained<AVSpeechSynthesizer>,
    delegate: Retained<Delegate>,
}

thread_local! {
    /// Created on first use, on the main thread, and only ever touched there.
    static MAIN: RefCell<Option<OnMain>> = const { RefCell::new(None) };
}

fn on_main(f: impl FnOnce(&mut OnMain) + Send + 'static) {
    DispatchQueue::main().exec_async(move || {
        MAIN.with(|cell| {
            let mut cell = cell.borrow_mut();
            let main = cell.get_or_insert_with(|| {
                let delegate: Retained<Delegate> = {
                    let this = Delegate::alloc().set_ivars(Ivars::default());
                    unsafe { msg_send![super(this), init] }
                };
                let synth = new_synth(&delegate);
                OnMain { synth, delegate }
            });
            f(main)
        })
    });
}

fn new_synth(delegate: &Delegate) -> Retained<AVSpeechSynthesizer> {
    let synth = unsafe { AVSpeechSynthesizer::new() };
    unsafe { synth.setDelegate(Some(ProtocolObject::from_ref(delegate))) };
    synth
}

/// An utterance with its voice and rate, registered with the delegate.
fn prepare(main: &OnMain, u: Utterance, sink: Sink) -> (Retained<AVSpeechUtterance>, Sink) {
    let live = Arc::new(AtomicBool::new(true));
    if let Some(old) = main
        .delegate
        .ivars()
        .live
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .replace(live.clone())
    {
        old.store(false, Ordering::Release);
    }
    let guarded: Sink = Arc::new(move |event| {
        if live.load(Ordering::Acquire) {
            sink(event);
        }
    });
    if let Some((_, old)) = main
        .delegate
        .ivars()
        .output
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
    {
        old.stop();
    }
    let utterance =
        unsafe { AVSpeechUtterance::speechUtteranceWithString(&NSString::from_str(&u.text)) };
    // An id this Mac doesn't have leaves the voice unset: the system default voice.
    let voice = u.voice.and_then(|id| unsafe {
        AVSpeechSynthesisVoice::voiceWithIdentifier(&NSString::from_str(&id))
    });
    unsafe {
        utterance.setVoice(voice.as_deref());
        utterance.setRate(u.av_rate);
        utterance.setVolume(1.0);
    }
    // One utterance at a time: whatever came before was stopped or finished, so its sink goes.
    let mut sinks = main
        .delegate
        .ivars()
        .sinks
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    sinks.clear();
    sinks.insert(key(&utterance), guarded.clone());
    drop(sinks);
    (utterance, guarded)
}

pub struct AvSynth;

impl AvSynth {
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        AvSynth
    }

    /// Synthesize without playing anything, reporting the same events as [`Synth::speak`].
    /// For tests: nothing is heard, so it's safe on a shared Mac.
    pub fn render_silently(&self, u: Utterance, sink: Sink) {
        on_main(move |main| {
            let (utterance, sink) = prepare(main, u, sink);
            let discard = block2::RcBlock::new(move |raw: NonNull<AVAudioBuffer>| {
                if let Some((data, _, _)) = pcm(unsafe { raw.as_ref() }) {
                    if !data.is_empty() {
                        let sum = data.iter().map(|x| (*x as f64).powi(2)).sum::<f64>();
                        sink(SynthEvent::Level {
                            level: (sum / data.len() as f64).sqrt() as f32,
                        });
                    }
                }
            });
            unsafe {
                main.synth
                    .writeUtterance_toBufferCallback(&utterance, &*discard as *const _ as *mut _)
            };
        });
    }
}

impl Synth for AvSynth {
    fn speak(&self, u: Utterance, sink: Sink) {
        on_main(move |main| {
            let volume = u.volume;
            let (utterance, sink) = prepare(main, u, sink);
            let output = match Output::start(volume, sink.clone()) {
                Ok(output) => output,
                Err(error) => {
                    sink(SynthEvent::Error(error));
                    return;
                }
            };
            *main
                .delegate
                .ivars()
                .output
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = Some((key(&utterance), output.clone()));
            let samples = output.clone();
            let audio = block2::RcBlock::new(move |raw: NonNull<AVAudioBuffer>| {
                match pcm(unsafe { raw.as_ref() }) {
                    Some((data, rate, bytes)) if !data.is_empty() => {
                        samples.push(data, rate, bytes)
                    }
                    Some(_) => samples.finish(),
                    None => {
                        samples.stop();
                        sink(SynthEvent::Error(
                            "The voice returned unreadable audio. Try another voice.".into(),
                        ));
                    }
                }
            });
            let markers =
                block2::RcBlock::new(move |raw: NonNull<NSArray<AVSpeechSynthesisMarker>>| {
                    let markers = unsafe { raw.as_ref() };
                    for index in 0..markers.count() {
                        let marker = markers.objectAtIndex(index);
                        if unsafe { marker.mark() } == AVSpeechSynthesisMarkerMark::Word {
                            let range = unsafe { marker.textRange() };
                            output.word(
                                unsafe { marker.byteSampleOffset() },
                                range.location,
                                range.length,
                            );
                        }
                    }
                });
            unsafe {
                main.synth.writeUtterance_toBufferCallback_toMarkerCallback(
                    &utterance,
                    &*audio as *const _ as *mut _,
                    &*markers as *const _ as *mut _,
                )
            };
        });
    }

    fn stop(&self) {
        on_main(|main| {
            if let Some(live) = main
                .delegate
                .ivars()
                .live
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                live.store(false, Ordering::Release);
            }
            if let Some((_, old)) = main
                .delegate
                .ivars()
                .output
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                old.stop();
            }
            main.delegate
                .ivars()
                .sinks
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            unsafe {
                main.synth
                    .stopSpeakingAtBoundary(AVSpeechBoundary::Immediate)
            };
            // The stop takes effect inside the synthesizer later, and can land on an utterance
            // written after it, which then finishes at once with no words. A fresh synthesizer
            // has no stop pending. The old one, cut off from the delegate, reports nothing more.
            unsafe { main.synth.setDelegate(None) };
            main.synth = new_synth(&main.delegate);
        });
    }
}

/// Copy native samples while the callback owns its buffer; only Rust data crosses threads.
fn pcm(raw: &AVAudioBuffer) -> Option<(Vec<f32>, f64, usize)> {
    let buffer = raw.downcast_ref::<AVAudioPCMBuffer>()?;
    let format = unsafe { buffer.format() };
    let frames = unsafe { buffer.frameLength() } as usize;
    let channels = unsafe { format.channelCount() } as usize;
    let stride = unsafe { buffer.stride() };
    let rate = unsafe { format.sampleRate() };
    if channels == 0 || !rate.is_finite() || rate <= 0.0 {
        return None;
    }
    let floats = unsafe { buffer.floatChannelData() };
    let shorts = unsafe { buffer.int16ChannelData() };
    let ints = unsafe { buffer.int32ChannelData() };
    let bytes = if !floats.is_null() || !ints.is_null() {
        4
    } else if !shorts.is_null() {
        2
    } else if frames == 0 {
        0
    } else {
        return None;
    };
    let mut samples = Vec::with_capacity(frames);
    for frame in 0..frames {
        let mut sum = 0.0;
        for channel in 0..channels {
            // The native API supplies channelCount pointers, frameLength valid frames,
            // and stride for both planar and interleaved PCM layouts.
            sum += unsafe {
                let offset = frame * stride;
                if !floats.is_null() {
                    *(*floats.add(channel)).as_ptr().add(offset)
                } else if !shorts.is_null() {
                    *(*shorts.add(channel)).as_ptr().add(offset) as f32 / 32768.0
                } else {
                    *(*ints.add(channel)).as_ptr().add(offset) as f32 / 2147483648.0
                }
            };
        }
        samples.push(sum / channels as f32);
    }
    Some((samples, rate, channels * bytes))
}

fn quality(q: AVSpeechSynthesisVoiceQuality) -> &'static str {
    match q {
        AVSpeechSynthesisVoiceQuality::Premium => "premium",
        AVSpeechSynthesisVoiceQuality::Enhanced => "enhanced",
        _ => "default",
    }
}

fn gender(g: AVSpeechSynthesisVoiceGender) -> &'static str {
    match g {
        AVSpeechSynthesisVoiceGender::Male => "male",
        AVSpeechSynthesisVoiceGender::Female => "female",
        _ => "unspecified",
    }
}

/// The Mac's voices a person can pick, sorted (see [`super::pickable`]).
pub fn voices() -> Vec<Voice> {
    let all = unsafe { AVSpeechSynthesisVoice::speechVoices() };
    let list = (0..all.count())
        .map(|i| {
            let v = all.objectAtIndex(i);
            unsafe {
                Voice {
                    id: v.identifier().to_string(),
                    name: v.name().to_string(),
                    language: v.language().to_string(),
                    quality: quality(v.quality()),
                    gender: gender(v.gender()),
                }
            }
        })
        .collect();
    super::pickable(list)
}
