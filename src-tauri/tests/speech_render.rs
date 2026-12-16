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
    use yoke_lib::speech::{mac::AvSynth, Sink, Synth, SynthEvent, Utterance};

    const TEXT: &str = "The quick brown fox jumps over the lazy dog";

    type Seen = Arc<Mutex<Vec<SynthEvent>>>;

    fn start(synth: &AvSynth, voice: Option<&str>, volume: f32) -> Seen {
        let seen: Seen = Arc::default();
        let s = Arc::clone(&seen);
        let sink: Sink = Arc::new(move |e| s.lock().unwrap().push(e));
        synth.render_silently(
            Utterance {
                text: TEXT.into(),
                voice: voice.map(str::to_string),
                av_rate: 0.66,
                volume,
            },
            sink,
        );
        seen
    }

    fn wait_done(seen: &Seen) -> Vec<SynthEvent> {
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

    fn render(synth: &AvSynth, voice: Option<&str>) -> Vec<SynthEvent> {
        wait_done(&start(synth, voice, 1.0))
    }

    fn expected() -> Vec<SynthEvent> {
        let mut out = Vec::new();
        let mut at = 0;
        for w in TEXT.split(' ') {
            let len = w.encode_utf16().count();
            out.push(SynthEvent::Word { start: at, len });
            at += len + 1;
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

        let muted = wait_done(&start(&synth, None, 0.0));
        ok &= check(
            "muted_word_events_match_audible",
            muted == expected(),
            &muted,
        );

        let got = render(&synth, Some("is.yoke.no-such-voice"));
        ok &= check(
            "missing_voice_falls_back_to_default",
            got == expected(),
            &got,
        );

        // A stop between two utterances silences the first and leaves the second whole.
        let first = start(&synth, None, 1.0);
        synth.stop();
        let second = wait_done(&start(&synth, None, 1.0));
        let first = first.lock().unwrap().clone();
        ok &= check(
            "stop_then_speak_keeps_the_new_utterance",
            second == expected() && !first.contains(&SynthEvent::Done),
            (&first, &second),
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
