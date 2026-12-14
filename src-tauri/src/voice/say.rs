//! Reading text aloud with the Mac's own voices (AVSpeechSynthesizer). Nothing leaves the Mac.
//!
//! One utterance plays at a time: saying something new stops whatever is still playing.
//! The synthesizer isn't thread-safe, so the commands hand each request to the main thread.

use serde::Serialize;

/// A voice someone can pick, as `tts_system_voices` lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SystemVoice {
    pub identifier: String,
    pub name: String,
    pub language: String,
    /// "premium", "enhanced" or "default".
    pub quality: &'static str,
    /// "female", "male" or "unspecified".
    pub gender: &'static str,
}

/// Identifiers never offered. The novelty voices (Bells, Bubbles, ...) aren't for reading
/// replies. Siri's natural voices are listed to apps, but speaking with one aborts the
/// process: their model files are closed to other apps (errno 1, checked on macOS 26).
const HIDDEN: [&str; 2] = ["com.apple.speech.synthesis.", "com.apple.siri."];

fn quality_rank(q: &str) -> u8 {
    match q {
        "premium" => 0,
        "enhanced" => 1,
        _ => 2,
    }
}

/// The voices to offer: hidden ones dropped, best quality first, then by language and name.
pub fn offered(mut voices: Vec<SystemVoice>) -> Vec<SystemVoice> {
    voices.retain(|v| !HIDDEN.iter().any(|p| v.identifier.starts_with(p)));
    voices.sort_by(|a, b| {
        (quality_rank(a.quality), &a.language, &a.name).cmp(&(
            quality_rank(b.quality),
            &b.language,
            &b.name,
        ))
    });
    voices
}

/// Whether a chosen voice may be used: an empty choice means the system's default voice.
pub fn allowed(voice: Option<&str>) -> bool {
    voice.is_none_or(|id| !HIDDEN.iter().any(|p| id.starts_with(p)))
}

/// AVSpeechUtterance's rate runs 0 to 1, where 0.5 is normal speed.
pub fn clamp_rate(rate: Option<f32>) -> f32 {
    rate.filter(|r| r.is_finite())
        .unwrap_or(0.5)
        .clamp(0.0, 1.0)
}

/// The synthesizer, so the one-at-a-time rule can be tested without a Mac's audio.
pub trait Engine {
    fn speaking(&self) -> bool;
    fn speak(&mut self, text: &str, voice: Option<&str>, rate: f32);
    fn stop(&mut self);
}

/// Say `text`, stopping anything still playing first. Blank text only stops.
pub fn say(engine: &mut impl Engine, text: &str, voice: Option<&str>, rate: Option<f32>) {
    if engine.speaking() {
        engine.stop();
    }
    if !text.trim().is_empty() {
        engine.speak(text, voice, clamp_rate(rate));
    }
}

#[cfg(target_os = "macos")]
pub mod platform {
    use super::{Engine, SystemVoice};
    use objc2::rc::Retained;
    use objc2_avf_audio::{
        AVSpeechBoundary, AVSpeechSynthesisVoice, AVSpeechSynthesisVoiceGender,
        AVSpeechSynthesisVoiceQuality, AVSpeechSynthesizer, AVSpeechUtterance,
    };
    use objc2_foundation::NSString;

    pub struct Mac(Retained<AVSpeechSynthesizer>);

    impl Mac {
        pub fn new() -> Self {
            Mac(unsafe { AVSpeechSynthesizer::new() })
        }
    }

    impl Engine for Mac {
        fn speaking(&self) -> bool {
            unsafe { self.0.isSpeaking() }
        }
        fn speak(&mut self, text: &str, voice: Option<&str>, rate: f32) {
            unsafe {
                let u = AVSpeechUtterance::speechUtteranceWithString(&NSString::from_str(text));
                if let Some(id) = voice {
                    // An identifier no longer installed gives no voice: the default speaks.
                    let v = AVSpeechSynthesisVoice::voiceWithIdentifier(&NSString::from_str(id));
                    u.setVoice(v.as_deref());
                }
                u.setRate(rate);
                self.0.speakUtterance(&u);
            }
        }
        fn stop(&mut self) {
            unsafe { self.0.stopSpeakingAtBoundary(AVSpeechBoundary::Immediate) };
        }
    }

    pub fn voices() -> Vec<SystemVoice> {
        let all = unsafe { AVSpeechSynthesisVoice::speechVoices() };
        all.iter()
            .map(|v| unsafe {
                SystemVoice {
                    identifier: v.identifier().to_string(),
                    name: v.name().to_string(),
                    language: v.language().to_string(),
                    quality: match v.quality() {
                        AVSpeechSynthesisVoiceQuality::Premium => "premium",
                        AVSpeechSynthesisVoiceQuality::Enhanced => "enhanced",
                        _ => "default",
                    },
                    gender: match v.gender() {
                        AVSpeechSynthesisVoiceGender::Female => "female",
                        AVSpeechSynthesisVoiceGender::Male => "male",
                        _ => "unspecified",
                    },
                }
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Fake {
        playing: Option<String>,
        log: Vec<String>,
    }

    impl Engine for Fake {
        fn speaking(&self) -> bool {
            self.playing.is_some()
        }
        fn speak(&mut self, text: &str, voice: Option<&str>, rate: f32) {
            self.log.push(format!("speak {text} {voice:?} {rate}"));
            self.playing = Some(text.into());
        }
        fn stop(&mut self) {
            self.log.push("stop".into());
            self.playing = None;
        }
    }

    #[test]
    fn says_text_with_the_chosen_voice_and_normal_rate() {
        let mut e = Fake::default();
        say(
            &mut e,
            "Hello",
            Some("com.apple.voice.compact.en-US.Samantha"),
            None,
        );
        assert_eq!(
            e.log,
            ["speak Hello Some(\"com.apple.voice.compact.en-US.Samantha\") 0.5"]
        );
    }

    #[test]
    fn a_new_reply_replaces_the_one_still_playing() {
        let mut e = Fake::default();
        say(&mut e, "First", None, Some(0.6));
        say(&mut e, "Second", None, Some(0.6));
        assert_eq!(
            e.log,
            ["speak First None 0.6", "stop", "speak Second None 0.6"]
        );
        assert_eq!(e.playing.as_deref(), Some("Second"));
    }

    #[test]
    fn blank_text_only_stops() {
        let mut e = Fake::default();
        say(&mut e, "First", None, None);
        say(&mut e, "  ", None, None);
        assert_eq!(e.log, ["speak First None 0.5", "stop"]);
        assert!(!e.speaking());
    }

    #[test]
    fn rate_stays_in_range() {
        assert_eq!(clamp_rate(Some(3.0)), 1.0);
        assert_eq!(clamp_rate(Some(-1.0)), 0.0);
        assert_eq!(clamp_rate(Some(f32::NAN)), 0.5);
    }

    fn v(id: &str, name: &str, lang: &str, quality: &'static str) -> SystemVoice {
        SystemVoice {
            identifier: id.into(),
            name: name.into(),
            language: lang.into(),
            quality,
            gender: "unspecified",
        }
    }

    #[test]
    fn offers_best_quality_first_without_novelty_or_siri_voices() {
        let got = offered(vec![
            v(
                "com.apple.voice.compact.en-US.Samantha",
                "Samantha",
                "en-US",
                "default",
            ),
            v(
                "com.apple.speech.synthesis.voice.Bells",
                "Bells",
                "en-US",
                "default",
            ),
            v(
                "com.apple.siri.natural.Quinn",
                "Voice 5",
                "en-US",
                "enhanced",
            ),
            v(
                "com.apple.ttsbundle.gryphon-neural_Quinn_en-US_premium",
                "Voice 5",
                "en-US",
                "premium",
            ),
            v(
                "com.apple.voice.enhanced.de-DE.Anna",
                "Anna",
                "de-DE",
                "enhanced",
            ),
        ]);
        let ids: Vec<&str> = got.iter().map(|v| v.identifier.as_str()).collect();
        assert_eq!(
            ids,
            [
                "com.apple.ttsbundle.gryphon-neural_Quinn_en-US_premium",
                "com.apple.voice.enhanced.de-DE.Anna",
                "com.apple.voice.compact.en-US.Samantha",
            ]
        );
        assert!(!allowed(Some("com.apple.siri.natural.Quinn")));
        assert!(allowed(Some("com.apple.voice.compact.en-US.Samantha")));
        assert!(allowed(None));
    }

    /// This Mac's own list: something to offer, and nothing that would abort the app.
    #[cfg(target_os = "macos")]
    #[test]
    fn the_macs_voices_are_offered_without_hidden_ones() {
        let got = offered(platform::voices());
        assert!(!got.is_empty());
        assert!(got.iter().all(|v| allowed(Some(&v.identifier))));
    }
}
