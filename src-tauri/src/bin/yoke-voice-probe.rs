//! Drive Yoke's voice pipeline without the app window, printing one JSON line per event.
//!
//!   yoke-voice-probe status
//!   yoke-voice-probe prepare            download (first run) and load the model, with timings
//!   yoke-voice-probe wav FILE [--realtime]
//!   yoke-voice-probe mic SECONDS [--request]
//!
//! Models live in Yoke's app support folder unless YOKE_MODEL_DIR is set.

use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use yoke_lib::voice::{capture, engine, model, permission};

fn root() -> std::path::PathBuf {
    std::env::var("YOKE_MODEL_DIR")
        .map(Into::into)
        .unwrap_or_else(|_| model::default_root())
}

fn line(t0: Instant, kind: &str, body: serde_json::Value) {
    let mut v = serde_json::json!({ "t_ms": t0.elapsed().as_millis() as u64, "probe": kind });
    if let (Some(o), serde_json::Value::Object(b)) = (v.as_object_mut(), body) {
        o.extend(b);
    }
    println!("{v}");
}

fn sink(t0: Instant) -> engine::Sink {
    Arc::new(move |ev| {
        let mut v = serde_json::to_value(&ev).unwrap();
        v["t_ms"] = (t0.elapsed().as_millis() as u64).into();
        println!("{v}");
    })
}

fn prepare(
    t0: Instant,
) -> Result<(model::ModelPaths, Arc<yoke_lib::voice::transcribe::Decoder>), String> {
    let last = std::sync::Mutex::new((model::Stage::Download, 0u64));
    let progress = |p: model::Progress| {
        let mut l = last.lock().unwrap();
        // One line per stage change or per 5%.
        let step = (p.total / 20).max(1);
        if l.0 != p.stage || p.done / step != l.1 / step || p.done == p.total {
            *l = (p.stage, p.done);
            line(
                t0,
                "model-progress",
                serde_json::json!({ "stage": p.stage.as_str(), "done": p.done, "total": p.total }),
            );
        }
    };
    line(
        t0,
        "prepare",
        serde_json::json!({ "root": root(), "ready": model::is_ready(&root()) }),
    );
    let r = engine::prepare(&root(), &progress)?;
    line(t0, "prepared", serde_json::json!({}));
    Ok(r)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let t0 = Instant::now();
    let result = match args.first().map(String::as_str) {
        Some("status") => {
            let mic = permission::status();
            line(t0, "status", serde_json::json!({
                "mic": mic.as_str(),
                "settings_link": permission::settings_has_entry(mic),
                "model_ready": model::is_ready(&root()),
            }));
            Ok(())
        }
        Some("prepare") => prepare(t0).map(|_| ()).and_then(|_| {
            let t1 = Instant::now();
            prepare(t0)?;
            line(t0, "second-prepare", serde_json::json!({ "ms": t1.elapsed().as_millis() as u64 }));
            Ok(())
        }),
        Some("wav") => (|| {
            let file = args.get(1).ok_or("wav needs a file")?;
            let realtime = args.iter().any(|a| a == "--realtime");
            let (paths, decoder) = prepare(t0)?;
            let samples = engine::read_wav(std::path::Path::new(file))?;
            line(t0, "wav", serde_json::json!({ "file": file, "seconds": samples.len() as f32 / 16_000.0 }));
            let mut p = engine::Pipeline::new(&paths, decoder, sink(t0))?;
            for chunk in samples.chunks(320) {
                p.push(chunk);
                if realtime {
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            p.finish();
            Ok(())
        })(),
        Some("mic") => (|| {
            let secs: u64 = args.get(1).and_then(|s| s.parse().ok()).ok_or("mic needs SECONDS")?;
            let mic = permission::status();
            line(t0, "mic-permission", serde_json::json!({ "mic": mic.as_str() }));
            if args.iter().any(|a| a == "--request") {
                // Off the main thread, as the permission module requires.
                // one-shot: asks for microphone access once
                std::thread::spawn(permission::ensure_access_blocking).join().map_err(|_| "permission thread panicked")??;
            } else if let permission::MicGate::Blocked(m) = permission::decide(mic) {
                return Err(m.to_string());
            }
            let (paths, decoder) = prepare(t0)?;
            let mut p = engine::Pipeline::new(&paths, decoder, sink(t0))?;
            let (tx, rx) = mpsc::channel();
            let cap = capture::Capture::start(tx, |e| eprintln!("{e}"))?;
            line(t0, "listening", serde_json::json!({ "device": cap.device_name }));
            let until = Instant::now() + Duration::from_secs(secs);
            while Instant::now() < until {
                if let Ok(frame) = rx.recv_timeout(Duration::from_millis(100)) {
                    p.push(&frame);
                }
            }
            cap.stop();
            for frame in rx.try_iter() {
                p.push(&frame);
            }
            p.finish();
            Ok(())
        })(),
        _ => Err("usage: yoke-voice-probe status | prepare | wav FILE [--realtime] | mic SECONDS [--request]".into()),
    };
    if let Err(e) = result {
        line(t0, "error", serde_json::json!({ "message": e }));
        std::process::exit(1);
    }
}
