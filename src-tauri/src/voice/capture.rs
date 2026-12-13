//! Microphone capture with cpal: the default input device, downmixed and resampled to 16 kHz
//! mono. The audio callback only converts and forwards samples; VAD and decoding run elsewhere.
//!
//! cpal's `Stream` is not `Send`, so it lives on its own thread until `stop`.

use super::dsp::downmix_resample;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, SizedSample};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;
use std::time::Duration;

pub struct Capture {
    stop: Option<Sender<()>>,
    thread: Option<JoinHandle<()>>,
    pub device_name: String,
}

impl Capture {
    /// Open the default input and start streaming 16 kHz mono frames into `out`.
    /// `on_error` receives stream errors (device unplugged, etc.) after start.
    pub fn start(
        out: Sender<Vec<f32>>,
        on_error: impl Fn(String) + Send + 'static,
    ) -> Result<Capture, String> {
        Self::start_shaped(out, on_error, |frame| frame)
    }

    /// Like [`Capture::start`], with each frame passed through `shape` in the audio callback, as
    /// it is captured.
    pub fn start_shaped(
        out: Sender<Vec<f32>>,
        on_error: impl Fn(String) + Send + 'static,
        shape: fn(Vec<f32>) -> Vec<f32>,
    ) -> Result<Capture, String> {
        let (ready_tx, ready_rx) = mpsc::channel::<Result<String, String>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        // one-shot: captures one voice session, which the stop ends
        let thread = std::thread::Builder::new()
            .name("yoke-voice-capture".into())
            .spawn(move || run(out, shape, on_error, ready_tx, stop_rx))
            .map_err(|e| format!("couldn't start the capture thread: {e}"))?;
        match ready_rx.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(device_name)) => Ok(Capture {
                stop: Some(stop_tx),
                thread: Some(thread),
                device_name,
            }),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => Err("the microphone didn't start within 10 seconds".into()),
        }
    }

    /// Stop and close the mic. Dropping the stream drops the sender held by its callback,
    /// which ends the consumer's receive loop.
    pub fn stop(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        if let Some(tx) = self.stop.take() {
            let _ = tx.send(());
        }
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn run(
    out: Sender<Vec<f32>>,
    shape: fn(Vec<f32>) -> Vec<f32>,
    on_error: impl Fn(String) + Send + 'static,
    ready: Sender<Result<String, String>>,
    stop: Receiver<()>,
) {
    let stream = match open(out, shape, on_error) {
        Ok((stream, name)) => {
            let _ = ready.send(Ok(name));
            stream
        }
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    let _ = stop.recv();
    drop(stream);
}

fn open(
    out: Sender<Vec<f32>>,
    shape: fn(Vec<f32>) -> Vec<f32>,
    on_error: impl Fn(String) + Send + 'static,
) -> Result<(cpal::Stream, String), String> {
    let host = cpal::default_host();
    let device = host.default_input_device().ok_or_else(|| {
        "No microphone found. Connect one or pick an input in System Settings > Sound.".to_string()
    })?;
    let name = device.name().unwrap_or_else(|_| "microphone".into());
    let supported = device
        .default_input_config()
        .map_err(|e| format!("couldn't read the microphone's settings: {e}"))?;
    let format = supported.sample_format();
    let config: cpal::StreamConfig = supported.into();
    let channels = config.channels;
    let rate = config.sample_rate.0;
    let err_fn = move |e: cpal::StreamError| on_error(format!("microphone stream error: {e}"));
    let stream = match format {
        SampleFormat::F32 => build::<f32>(&device, &config, channels, rate, out, shape, err_fn),
        SampleFormat::I16 => build::<i16>(&device, &config, channels, rate, out, shape, err_fn),
        SampleFormat::I32 => build::<i32>(&device, &config, channels, rate, out, shape, err_fn),
        SampleFormat::U16 => build::<u16>(&device, &config, channels, rate, out, shape, err_fn),
        other => return Err(format!("unsupported microphone sample format {other:?}")),
    }?;
    stream
        .play()
        .map_err(|e| format!("couldn't start the microphone: {e}"))?;
    Ok((stream, name))
}

fn build<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    channels: u16,
    rate: u32,
    out: Sender<Vec<f32>>,
    shape: fn(Vec<f32>) -> Vec<f32>,
    err_fn: impl FnMut(cpal::StreamError) + Send + 'static,
) -> Result<cpal::Stream, String>
where
    T: SizedSample,
    f32: cpal::FromSample<T>,
{
    device
        .build_input_stream(
            config,
            move |data: &[T], _: &cpal::InputCallbackInfo| {
                let as_f32: Vec<f32> = data
                    .iter()
                    .map(|s| cpal::Sample::to_sample::<f32>(*s))
                    .collect();
                let _ = out.send(shape(downmix_resample(&as_f32, channels, rate)));
            },
            err_fn,
            None,
        )
        .map_err(|e| format!("couldn't open the microphone: {e}"))
}
