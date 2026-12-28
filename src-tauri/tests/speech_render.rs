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

    /// macOS now and then reads an utterance whole and reports none of its words, so one with no
    /// words is read again. Wrong or missing words among some are kept as they came.
    fn render(synth: &AvSynth, voice: Option<&str>, volume: f32) -> Vec<SynthEvent> {
        let mut got = Vec::new();
        for _ in 0..3 {
            got = wait_done(&start(synth, voice, volume));
            if words(&got) != [SynthEvent::Done] {
                break;
            }
        }
        got
    }

    fn words(events: &[SynthEvent]) -> Vec<SynthEvent> {
        events
            .iter()
            .filter(|e| !matches!(e, SynthEvent::Level { .. }))
            .cloned()
            .collect()
    }

    fn levels(events: &[SynthEvent]) -> usize {
        (events.iter())
            .filter(|e| matches!(e, SynthEvent::Level { .. }))
            .count()
    }

    /// Whether `events` is a whole reading, given one that nothing stopped. A stop that lands on
    /// it leaves one level of about a hundred, so half tells them apart. The audio decides:
    /// macOS can report no words for a whole reading (see [`render`]).
    fn whole(events: &[SynthEvent], unstopped: &[SynthEvent]) -> bool {
        let words = words(events);
        levels(events) * 2 > levels(unstopped)
            && (words == expected() || words == [SynthEvent::Done])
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
        // As libtest's own runner takes it. macOS's speech engine says nothing in a sandbox.
        let args: Vec<String> = std::env::args().collect();
        if args.windows(2).any(|a| a == ["--skip", "speech_render"]) {
            println!("speech_render skipped");
            return;
        }
        let synth = AvSynth::new();
        let mut ok = true;

        let unstopped = render(&synth, None, 1.0);
        let got = &unstopped;
        ok &= check("one_word_event_per_word", words(got) == expected(), got);
        ok &= check(
            "native_pcm_levels_are_measured",
            got.iter()
                .any(|e| matches!(e, SynthEvent::Level { level } if *level > 0.0 && *level <= 1.0)),
            got,
        );

        let muted = render(&synth, None, 0.0);
        ok &= check(
            "muted_render_retains_pre_gain_pcm_levels",
            muted
                .iter()
                .any(|e| matches!(e, SynthEvent::Level { level } if *level > 0.0 && *level <= 1.0)),
            &muted,
        );

        ok &= check(
            "muted_word_events_match_audible",
            words(&muted) == expected(),
            &muted,
        );

        let got = render(&synth, Some("is.yoke.no-such-voice"), 1.0);
        ok &= check(
            "missing_voice_falls_back_to_default",
            words(&got) == expected(),
            &got,
        );

        // A stop between two utterances silences the first and leaves the second whole. The
        // stop lands inside the synthesizer later, on whichever write it finds, so one try
        // passes about half the time even when a stop can cut the next utterance: try several.
        let tries: Vec<_> = (0..8)
            .map(|_| {
                let first = start(&synth, None, 1.0);
                synth.stop();
                let second = wait_done(&start(&synth, None, 1.0));
                let first = first.lock().unwrap().clone();
                (first, second)
            })
            .collect();
        ok &= check(
            "stop_then_speak_keeps_the_new_utterance",
            tries.iter().all(|(first, second)| {
                whole(second, &unstopped) && !first.contains(&SynthEvent::Done)
            }),
            tries.iter().find(|(first, second)| {
                !whole(second, &unstopped) || first.contains(&SynthEvent::Done)
            }),
        );

        let read = |levels: usize, words: usize| {
            let mut events = vec![SynthEvent::Level { level: 0.1 }; levels];
            events.extend(expected().into_iter().take(words));
            events.push(SynthEvent::Done);
            events
        };
        let reading = read(110, 9);
        ok &= check(
            "a_reading_without_words_is_whole_and_a_cut_one_is_not",
            whole(&reading, &reading)
                && whole(&read(110, 0), &reading)
                && !whole(&read(110, 2), &reading)
                && !whole(&read(1, 0), &reading)
                && !whole(&read(1, 2), &reading),
            "whole() misjudged a reading",
        );

        // Opt-in hardware verification always uses zero output gain. It never changes system
        // volume, opens a window, captures the microphone or charges for a reply.
        if std::env::var_os("YOKE_TEST_MUTED_OUTPUT").is_some() {
            let timeline = Arc::new(Mutex::new(Vec::new()));
            let recorded = timeline.clone();
            let clock = Instant::now();
            synth.speak(
                Utterance {
                    text: TEXT.into(),
                    voice: None,
                    av_rate: 0.66,
                    volume: 0.0,
                },
                Arc::new(move |e| recorded.lock().unwrap().push((clock.elapsed(), e))),
            );
            let deadline = Instant::now() + Duration::from_secs(30);
            while Instant::now() < deadline {
                NSRunLoop::currentRunLoop()
                    .runUntilDate(&NSDate::dateWithTimeIntervalSinceNow(0.05));
                if timeline
                    .lock()
                    .unwrap()
                    .last()
                    .is_some_and(|(_, e)| matches!(e, SynthEvent::Done | SynthEvent::Error(_)))
                {
                    break;
                }
            }
            let timeline = timeline.lock().unwrap();
            let events: Vec<_> = timeline.iter().map(|(_, e)| e.clone()).collect();
            let word_times: Vec<_> = timeline
                .iter()
                .filter(|(_, e)| matches!(e, SynthEvent::Word { .. }))
                .map(|(t, _)| *t)
                .collect();
            ok &= check(
                "muted_hardware_output_has_pcm_levels",
                events
                    .iter()
                    .any(|e| matches!(e, SynthEvent::Level { level } if *level > 0.0)),
                &events,
            );
            ok &= check(
                "muted_hardware_output_words_and_done",
                words(&events) == expected(),
                &events,
            );
            ok &= check(
                "words_follow_output_time_not_fast_synthesis",
                word_times
                    .first()
                    .zip(word_times.last())
                    .is_some_and(|(a, b)| b.saturating_sub(*a) > Duration::from_millis(500)),
                &word_times,
            );
            synth.stop();
        }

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
