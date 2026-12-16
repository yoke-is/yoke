//! Clocked PCM output. Levels are measured before mute gain; UI callbacks never run on the
//! audio callback, and completion waits until the final samples reach the output device.
use super::{Sink, SynthEvent};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const SYNTHESIS_END_GRACE: Duration = Duration::from_millis(250);
/// Outputs one utterance may move to after its device goes away (headphones unplugged, say).
const MAX_REOPENS: usize = 3;
/// Core Audio names the new default output shortly after the old one disappears.
const REOPEN_DELAY: Duration = Duration::from_millis(if cfg!(test) { 1 } else { 200 });
const OUTPUT_LOST: &str = "The audio output stopped. Try Listen again.";

type Events = mpsc::Sender<(Instant, SynthEvent)>;

#[derive(Clone)]
pub struct Output {
    state: Arc<Mutex<Render>>,
    stopped: Arc<AtomicBool>,
}

struct Word {
    byte: usize,
    start: usize,
    len: usize,
}

enum InputEnd {
    Synthesizing,
    Draining,
    QuietSince(Instant),
    Finished,
}

struct Render {
    samples: VecDeque<f32>,
    words: VecDeque<Word>,
    source_rate: f64,
    bytes_per_frame: usize,
    consumed: usize,
    fraction: f64,
    input_end: InputEnd,
    done: bool,
    gain: f32,
    square: f64,
    count: usize,
}

impl Render {
    fn new(gain: f32) -> Self {
        Self {
            samples: VecDeque::new(),
            words: VecDeque::new(),
            source_rate: 0.0,
            bytes_per_frame: 0,
            consumed: 0,
            fraction: 0.0,
            input_end: InputEnd::Synthesizing,
            done: false,
            gain,
            square: 0.0,
            count: 0,
        }
    }

    fn finish_if_due(&mut self, now: Instant) {
        if !self.samples.is_empty() {
            return;
        }
        match self.input_end {
            InputEnd::Draining => self.input_end = InputEnd::QuietSince(now),
            InputEnd::QuietSince(since) if now >= since + SYNTHESIS_END_GRACE => {
                self.input_end = InputEnd::Finished;
            }
            _ => {}
        }
    }

    fn sample(&mut self, rate: u32, events: &mut Vec<SynthEvent>) -> f32 {
        if self.done {
            return 0.0;
        }
        if self.fraction >= 1.0 {
            let skip = (self.fraction.floor() as usize).min(self.samples.len());
            self.samples.drain(..skip);
            self.consumed += skip;
            self.fraction -= skip as f64;
        }
        if matches!(self.input_end, InputEnd::Finished) && self.samples.is_empty() {
            if self.count > 0 {
                events.push(SynthEvent::Level {
                    level: (self.square / self.count as f64).sqrt() as f32,
                });
                self.square = 0.0;
                self.count = 0;
            }
            self.done = true;
            events.push(SynthEvent::Done);
            return 0.0;
        }
        if self.bytes_per_frame > 0 {
            while self
                .words
                .front()
                .is_some_and(|w| w.byte / self.bytes_per_frame <= self.consumed)
            {
                let word = self.words.pop_front().unwrap();
                events.push(SynthEvent::Word {
                    start: word.start,
                    len: word.len,
                });
            }
        }
        let sample = if let Some(&a) = self.samples.front() {
            let b = self.samples.get(1).copied().unwrap_or(a);
            let value = a + (b - a) * self.fraction as f32;
            self.fraction += self.source_rate / rate as f64;
            let advance = (self.fraction.floor() as usize).min(self.samples.len());
            self.samples.drain(..advance);
            self.consumed += advance;
            self.fraction -= advance as f64;
            value
        } else {
            0.0
        };
        self.square += (sample as f64).powi(2);
        self.count += 1;
        if self.count >= (rate / 50).max(1) as usize {
            events.push(SynthEvent::Level {
                level: (self.square / self.count as f64).sqrt() as f32,
            });
            self.square = 0.0;
            self.count = 0;
        }
        sample * self.gain
    }
}

impl Output {
    pub fn start(gain: f32, sink: Sink) -> Result<Self, String> {
        let output = Self {
            state: Arc::new(Mutex::new(Render::new(gain))),
            stopped: Arc::new(AtomicBool::new(false)),
        };
        let worker = output.clone();
        // one-shot: one utterance's output, dropped after completion, error or explicit stop.
        std::thread::Builder::new()
            .name("yoke-speech-output".into())
            .spawn(move || worker.run(sink))
            .map_err(|_| "Couldn't start reply audio. Try Listen again.".to_string())?;
        Ok(output)
    }

    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
    }
    pub fn finish(&self) {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .input_end = InputEnd::Finished;
    }
    pub fn synthesis_finished(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        // Prefer the final PCM buffer. A delegate notice can reach us before queued buffers.
        if matches!(state.input_end, InputEnd::Synthesizing) {
            state.input_end = InputEnd::Draining;
        }
    }
    pub fn word(&self, byte: usize, start: usize, len: usize) {
        if !self.stopped.load(Ordering::Acquire) {
            self.state
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .words
                .push_back(Word { byte, start, len });
        }
    }
    pub fn push(&self, mut samples: Vec<f32>, rate: f64, bytes_per_frame: usize) {
        if self.stopped.load(Ordering::Acquire) || !rate.is_finite() || rate <= 0.0 {
            return;
        }
        for s in &mut samples {
            *s = if s.is_finite() {
                s.clamp(-1.0, 1.0)
            } else {
                0.0
            };
        }
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.source_rate = rate;
        state.bytes_per_frame = bytes_per_frame;
        if matches!(state.input_end, InputEnd::QuietSince(_)) {
            state.input_end = InputEnd::Draining;
        }
        state.samples.extend(samples);
    }

    fn run(self, sink: Sink) {
        self.drive(sink, |events, lost| self.open(events, lost));
    }

    /// Plays until done, error or stop. When the device goes away mid-utterance, the queued
    /// samples move to the current default output, so the reply goes on without being
    /// synthesized or charged again.
    fn drive<S>(
        &self,
        sink: Sink,
        mut open: impl FnMut(Events, mpsc::Sender<()>) -> Result<S, String>,
    ) {
        let fail = |message: String| {
            if !self.stopped.swap(true, Ordering::AcqRel) {
                sink(SynthEvent::Error(message));
            }
        };
        let (events, receiver) = mpsc::channel();
        // Each stream reports its loss on its own channel, so a late report from a stream
        // already replaced is dropped with it.
        let mut open_one = || {
            let (lost, gone) = mpsc::channel();
            open(events.clone(), lost).map(|stream| (stream, gone))
        };
        let mut current = match open_one() {
            Ok(stream) => Some(stream),
            Err(message) => return fail(message),
        };
        let mut reopens = 0;
        let mut pending = VecDeque::new();
        while !self.stopped.load(Ordering::Acquire) {
            if current
                .as_ref()
                .is_some_and(|(_, gone)| gone.try_recv().is_ok())
            {
                current = None;
                let mut error = OUTPUT_LOST.to_string();
                while reopens < MAX_REOPENS && self.wait(REOPEN_DELAY) {
                    reopens += 1;
                    match open_one() {
                        Ok(next) => {
                            current = Some(next);
                            break;
                        }
                        Err(message) => error = message,
                    }
                }
                if current.is_none() {
                    if !self.stopped.load(Ordering::Acquire) {
                        fail(error);
                    }
                    break;
                }
            }
            pending.extend(receiver.try_iter());
            while pending.front().is_some_and(|(at, _)| *at <= Instant::now()) {
                let (_, event) = pending.pop_front().unwrap();
                let last = matches!(event, SynthEvent::Done | SynthEvent::Error(_));
                sink(event);
                if last {
                    self.stop();
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(4));
        }
        drop(current);
    }

    /// Waits `delay` unless stopped first; true when the wait ran its course.
    fn wait(&self, delay: Duration) -> bool {
        let end = Instant::now() + delay;
        while Instant::now() < end {
            if self.stopped.load(Ordering::Acquire) {
                return false;
            }
            std::thread::sleep(Duration::from_millis(4).min(end - Instant::now()));
        }
        !self.stopped.load(Ordering::Acquire)
    }

    fn open(&self, events: Events, lost: mpsc::Sender<()>) -> Result<cpal::Stream, String> {
        let device = cpal::default_host()
            .default_output_device()
            .ok_or("No audio output found. Choose one in System Settings > Sound.")?;
        let supported = device
            .default_output_config()
            .map_err(|_| "Couldn't read the audio output. Try Listen again.")?;
        let config = supported.config();
        let stream = match supported.sample_format() {
            SampleFormat::F32 => self.build::<f32>(&device, &config, events, lost),
            SampleFormat::I16 => self.build::<i16>(&device, &config, events, lost),
            SampleFormat::I32 => self.build::<i32>(&device, &config, events, lost),
            SampleFormat::U16 => self.build::<u16>(&device, &config, events, lost),
            _ => Err("This audio output format isn't supported. Choose another output in System Settings > Sound.".into()),
        }?;
        stream
            .play()
            .map_err(|_| "Couldn't start the audio output. Try Listen again.")?;
        Ok(stream)
    }

    fn build<T: SizedSample + FromSample<f32>>(
        &self,
        device: &cpal::Device,
        config: &cpal::StreamConfig,
        events: Events,
        lost: mpsc::Sender<()>,
    ) -> Result<cpal::Stream, String> {
        let state = self.state.clone();
        let stopped = self.stopped.clone();
        let rate = config.sample_rate.0;
        let channels = config.channels as usize;
        let mut raised = Vec::with_capacity(4);
        device
            .build_output_stream(
                config,
                move |data: &mut [T], info| {
                    let stamp = info.timestamp();
                    let latency = stamp
                        .playback
                        .duration_since(&stamp.callback)
                        .unwrap_or_default();
                    let now = Instant::now();
                    let began = now + latency;
                    let mut render = state.lock().unwrap_or_else(|e| e.into_inner());
                    render.finish_if_due(now);
                    for (index, frame) in data.chunks_mut(channels).enumerate() {
                        let value = if stopped.load(Ordering::Acquire) {
                            0.0
                        } else {
                            render.sample(rate, &mut raised)
                        };
                        frame.fill(T::from_sample(value));
                        for event in raised.drain(..) {
                            let at = began + Duration::from_secs_f64(index as f64 / rate as f64);
                            let _ = events.send((at, event));
                        }
                    }
                },
                move |_| {
                    let _ = lost.send(());
                },
                None,
            )
            .map_err(|_| "Couldn't open the audio output. Try Listen again.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn render(gain: f32) -> (Vec<f32>, Vec<SynthEvent>) {
        let mut r = Render::new(gain);
        r.source_rate = 1000.0;
        r.bytes_per_frame = 4;
        r.samples.extend([0.5; 40]);
        r.words.push_back(Word {
            byte: 80,
            start: 4,
            len: 3,
        });
        r.input_end = InputEnd::Finished;
        let mut events = Vec::new();
        let samples = (0..41).map(|_| r.sample(1000, &mut events)).collect();
        (samples, events)
    }
    #[test]
    fn mute_silences_audio_but_retains_the_measured_pre_gain_levels_and_completion() {
        let (audible, levels) = render(1.0);
        let (silent, muted_levels) = render(0.0);
        assert_eq!(levels, muted_levels);
        assert!(audible.contains(&0.5));
        assert!(silent.iter().all(|s| *s == 0.0));
        assert_eq!(
            levels
                .iter()
                .filter(|e| matches!(e, SynthEvent::Level { level } if *level == 0.5))
                .count(),
            2
        );
        assert!(matches!(levels.last(), Some(SynthEvent::Done)));
        assert_eq!(
            levels
                .iter()
                .filter(|e| matches!(e, SynthEvent::Word { start: 4, len: 3 }))
                .count(),
            1
        );
    }
    #[test]
    fn resampling_keeps_its_cursor_when_a_buffer_runs_out() {
        let mut r = Render::new(1.0);
        r.source_rate = 6000.0;
        r.bytes_per_frame = 4;
        r.samples.extend([0.0, 0.1]);
        let mut events = Vec::new();
        assert_eq!(r.sample(1000, &mut events), 0.0);
        r.samples.extend([0.2, 0.3, 0.4, 0.5, 0.6, 0.7]);
        assert!((r.sample(1000, &mut events) - 0.6).abs() < 0.0001);
    }

    #[test]
    fn markers_and_done_follow_the_audio_cursor_not_synthesis_speed() {
        let mut r = Render::new(1.0);
        r.source_rate = 1000.0;
        r.bytes_per_frame = 4;
        r.samples.extend([0.2; 30]);
        r.words.push_back(Word {
            byte: 80,
            start: 5,
            len: 4,
        });
        r.input_end = InputEnd::Finished;
        let mut events = Vec::new();
        for _ in 0..20 {
            r.sample(1000, &mut events);
        }
        assert!(!events
            .iter()
            .any(|e| matches!(e, SynthEvent::Word { .. } | SynthEvent::Done)));
        r.sample(1000, &mut events);
        assert!(events
            .iter()
            .any(|e| matches!(e, SynthEvent::Word { start: 5, .. })));
        for _ in 0..10 {
            r.sample(1000, &mut events);
        }
        assert!(matches!(events.last(), Some(SynthEvent::Done)));
    }

    #[test]
    fn a_synthesis_delegate_notice_does_not_end_on_an_empty_buffer_gap() {
        let output = Output {
            state: Arc::new(Mutex::new(Render::new(1.0))),
            stopped: Arc::new(AtomicBool::new(false)),
        };
        let read = |events: &mut Vec<_>| output.state.lock().unwrap().sample(1000, events);
        let mut events = Vec::new();
        output.push(vec![0.25], 1000.0, 4);
        assert_eq!(read(&mut events), 0.25);

        output.synthesis_finished();
        assert_eq!(read(&mut events), 0.0);
        assert!(!events.iter().any(|event| matches!(event, SynthEvent::Done)));

        output.push(vec![0.75], 1000.0, 4);
        output.finish();
        assert_eq!(read(&mut events), 0.75);
        read(&mut events);
        assert!(matches!(events.last(), Some(SynthEvent::Done)));
    }

    #[test]
    fn late_pcm_extends_the_fallback_and_drains_if_the_final_buffer_never_arrives() {
        let output = Output {
            state: Arc::new(Mutex::new(Render::new(1.0))),
            stopped: Arc::new(AtomicBool::new(false)),
        };
        output.push(vec![0.25], 1000.0, 4);
        output.synthesis_finished();
        let drained_at = Instant::now() + SYNTHESIS_END_GRACE * 2;
        let mut events = Vec::new();
        {
            let mut render = output.state.lock().unwrap();
            render.finish_if_due(drained_at);
            assert_eq!(render.sample(1000, &mut events), 0.25);
            render.finish_if_due(drained_at);
            assert_eq!(render.sample(1000, &mut events), 0.0);
            assert!(!events.iter().any(|event| matches!(event, SynthEvent::Done)));
        }

        output.push(vec![0.5], 1000.0, 4);
        let mut render = output.state.lock().unwrap();
        assert_eq!(render.sample(1000, &mut events), 0.5);
        let late_drained_at = drained_at + SYNTHESIS_END_GRACE;
        render.finish_if_due(late_drained_at);
        render.sample(1000, &mut events);
        assert!(!events.iter().any(|event| matches!(event, SynthEvent::Done)));
        render.finish_if_due(late_drained_at + SYNTHESIS_END_GRACE);
        render.sample(1000, &mut events);
        assert!(matches!(events.last(), Some(SynthEvent::Done)));
    }

    /// Drives an output whose fake device is lost `losses` times; the last opened device
    /// finishes the utterance. `missing` makes every reopen find no output, and `stale` has
    /// each replaced stream report its loss again after the next one opens.
    fn device_changes(losses: usize, missing: bool, stale: bool) -> (Vec<String>, usize) {
        let output = Output {
            state: Arc::new(Mutex::new(Render::new(1.0))),
            stopped: Arc::new(AtomicBool::new(false)),
        };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let sink: Sink = Arc::new(move |event| {
            log.lock().unwrap().push(match event {
                SynthEvent::Done => "done".to_string(),
                SynthEvent::Error(message) => message,
                _ => "other".into(),
            })
        });
        let mut opens = 0;
        let mut replaced: Vec<mpsc::Sender<()>> = Vec::new();
        output.drive(sink, |events: Events, lost: mpsc::Sender<()>| {
            opens += 1;
            if opens > 1 && missing {
                return Err("No audio output found. Choose one in System Settings > Sound.".into());
            }
            if stale {
                for old in &replaced {
                    let _ = old.send(());
                }
            }
            if opens <= losses {
                lost.send(()).unwrap();
            } else {
                // Playing on for a while gives a late report time to be noticed.
                let end = Instant::now() + Duration::from_millis(50);
                events.send((end, SynthEvent::Done)).unwrap();
            }
            replaced.push(lost);
            Ok(())
        });
        let seen = seen.lock().unwrap().clone();
        (seen, opens)
    }

    #[test]
    fn a_lost_output_moves_to_the_new_default_and_the_reply_goes_on() {
        assert_eq!(
            device_changes(1, false, false),
            (vec!["done".to_string()], 2)
        );
    }

    #[test]
    fn a_late_loss_report_from_a_replaced_output_is_ignored() {
        assert_eq!(
            device_changes(1, false, true),
            (vec!["done".to_string()], 2)
        );
    }

    #[test]
    fn with_no_output_left_the_reply_says_so_once() {
        let (seen, opens) = device_changes(1, true, false);
        assert_eq!(opens, MAX_REOPENS + 1);
        assert_eq!(
            seen,
            ["No audio output found. Choose one in System Settings > Sound."]
        );
    }

    #[test]
    fn an_output_that_keeps_failing_stops_after_a_few_moves() {
        let (seen, opens) = device_changes(MAX_REOPENS + 5, false, false);
        assert_eq!(opens, MAX_REOPENS + 1);
        assert_eq!(seen, [OUTPUT_LOST]);
    }

    #[test]
    fn stop_while_the_output_is_lost_ends_quietly() {
        let output = Output {
            state: Arc::new(Mutex::new(Render::new(1.0))),
            stopped: Arc::new(AtomicBool::new(false)),
        };
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let sink: Sink = Arc::new(move |_| log.lock().unwrap().push(()));
        let stopper = output.clone();
        let mut opens = 0;
        output.drive(sink, |_: Events, lost: mpsc::Sender<()>| {
            opens += 1;
            lost.send(()).unwrap();
            stopper.stop();
            Ok(())
        });
        assert_eq!(opens, 1);
        assert!(seen.lock().unwrap().is_empty());
        let started = Instant::now();
        assert!(!output.wait(Duration::from_secs(5)));
        assert!(started.elapsed() < Duration::from_secs(1));
    }
}
