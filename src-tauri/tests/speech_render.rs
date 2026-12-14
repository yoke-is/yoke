//! Renders a fixed sentence with the Mac speech engine, silently (AVSpeechSynthesizer's
//! write, never speak: the Mac is shared), and checks the word events.

#[cfg(target_os = "macos")]
fn main() {
    mac::run();
}

#[cfg(not(target_os = "macos"))]
fn main() {}

#[cfg(target_os = "macos")]
mod mac {
    use objc2_foundation::{NSDate, NSRunLoop};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use yoke_lib::speech::{mac::AvSynth, Sink, SynthEvent, Utterance};

    const TEXT: &str = "The quick brown fox jumps over the lazy dog";

    fn render(synth: &AvSynth, voice: Option<&str>) -> Vec<SynthEvent> {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let s = Arc::clone(&seen);
        let sink: Sink = Arc::new(move |e| s.lock().unwrap().push(e));
        synth.render_silently(
            Utterance {
                text: TEXT.into(),
                voice: voice.map(str::to_string),
                av_rate: 0.66,
            },
            sink,
        );
        let deadline = Instant::now() + Duration::from_secs(30);
        let run_loop = NSRunLoop::currentRunLoop();
        while Instant::now() < deadline {
            run_loop.runUntilDate(&NSDate::dateWithTimeIntervalSinceNow(0.05));
            if seen.lock().unwrap().last() == Some(&SynthEvent::Done) {
                break;
            }
        }
        let out = seen.lock().unwrap().clone();
        out
    }

    fn expected() -> Vec<SynthEvent> {
        let mut out = Vec::new();
        let mut at = 0;
        for w in TEXT.split(' ') {
            out.push(SynthEvent::Word {
                start: at,
                len: w.len(),
            });
            at += w.len() + 1;
        }
        out.push(SynthEvent::Done);
        out
    }

    fn check(name: &str, ok: bool, detail: impl std::fmt::Debug) -> bool {
        println!("test {name} ... {}", if ok { "ok" } else { "FAILED" });
        if !ok {
            println!("  {detail:?}");
        }
        ok
    }

    pub fn run() {
        let synth = AvSynth::new();
        let mut ok = true;

        let got = render(&synth, None);
        ok &= check("one_word_event_per_word", got == expected(), &got);

        let got = render(&synth, Some("is.yoke.no-such-voice"));
        ok &= check(
            "missing_voice_falls_back_to_default",
            got == expected(),
            &got,
        );

        let voices = yoke_lib::speech::mac::voices();
        ok &= check(
            "voices_listed_without_novelty_set",
            !voices.is_empty()
                && voices
                    .iter()
                    .all(|v| !v.id.starts_with("com.apple.speech.synthesis.")),
            voices.len(),
        );

        if !ok {
            std::process::exit(1);
        }
    }
}
