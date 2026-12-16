//! AVSpeechSynthesizer as a [`Synth`].
//!
//! AVSpeechSynthesizer delivers its delegate callbacks on the main queue, so the synthesizer
//! and its delegate live there too: every call is sent to the main queue in order, and only
//! `Send` data crosses over.

use super::{Sink, Synth, SynthEvent, Utterance, Voice};
use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_avf_audio::{
    AVAudioBuffer, AVSpeechBoundary, AVSpeechSynthesisVoice, AVSpeechSynthesisVoiceGender,
    AVSpeechSynthesisVoiceQuality, AVSpeechSynthesizer, AVSpeechSynthesizerDelegate,
    AVSpeechUtterance,
};
use objc2_foundation::{NSObject, NSObjectProtocol, NSRange, NSString};
use std::cell::RefCell;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::sync::Mutex;

/// Which sink each in-flight utterance reports to, by the utterance's address.
#[derive(Default)]
struct Ivars {
    sinks: Mutex<HashMap<usize, Sink>>,
}

impl Ivars {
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
            if let Some(sink) = self.ivars().sink(u) {
                sink(SynthEvent::Word {
                    start: range.location,
                    len: range.length,
                });
            }
        }

        #[unsafe(method(speechSynthesizer:didFinishSpeechUtterance:))]
        fn did_finish(&self, _s: &AVSpeechSynthesizer, u: &AVSpeechUtterance) {
            if let Some(sink) = self.ivars().take(u) {
                sink(SynthEvent::Done);
            }
        }

        // A cancel Yoke asked for (stop, or a new speak) reaches a sink whose utterance is no
        // longer current, so the engine drops it; any other cancel is reported.
        #[unsafe(method(speechSynthesizer:didCancelSpeechUtterance:))]
        fn did_cancel(&self, _s: &AVSpeechSynthesizer, u: &AVSpeechUtterance) {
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

fn on_main(f: impl FnOnce(&OnMain) + Send + 'static) {
    DispatchQueue::main().exec_async(move || {
        MAIN.with(|cell| {
            let mut cell = cell.borrow_mut();
            let main = cell.get_or_insert_with(|| {
                let delegate: Retained<Delegate> = {
                    let this = Delegate::alloc().set_ivars(Ivars::default());
                    unsafe { msg_send![super(this), init] }
                };
                let synth = unsafe { AVSpeechSynthesizer::new() };
                unsafe { synth.setDelegate(Some(ProtocolObject::from_ref(&*delegate))) };
                OnMain { synth, delegate }
            });
            f(main)
        })
    });
}

/// An utterance with its voice and rate, registered with the delegate.
fn prepare(main: &OnMain, u: Utterance, sink: Sink) -> Retained<AVSpeechUtterance> {
    let utterance =
        unsafe { AVSpeechUtterance::speechUtteranceWithString(&NSString::from_str(&u.text)) };
    // An id this Mac doesn't have leaves the voice unset: the system default voice.
    let voice = u.voice.and_then(|id| unsafe {
        AVSpeechSynthesisVoice::voiceWithIdentifier(&NSString::from_str(&id))
    });
    unsafe {
        utterance.setVoice(voice.as_deref());
        utterance.setRate(u.av_rate);
        utterance.setVolume(u.volume);
    }
    // One utterance at a time: whatever came before was stopped or finished, so its sink goes.
    let mut sinks = main
        .delegate
        .ivars()
        .sinks
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    sinks.clear();
    sinks.insert(key(&utterance), sink);
    drop(sinks);
    utterance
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
            let utterance = prepare(main, u, sink);
            let discard = block2::RcBlock::new(|_buffer: NonNull<AVAudioBuffer>| {});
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
            let utterance = prepare(main, u, sink);
            unsafe { main.synth.speakUtterance(&utterance) };
        });
    }

    fn stop(&self) {
        on_main(|main| {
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
        });
    }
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
