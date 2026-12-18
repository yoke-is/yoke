//! `yoked`'s side of the relay's machine room: one outbound WebSocket, sealed frames passed
//! through to the owner's app. Reconnects at 1 s doubling to 30 s; a `beat` every 15 s, and a
//! link that hears nothing for 45 s is treated as down. Nothing waits in the relay: events stay in
//! the log until the app's `hello` asks for them from its cursor, and answers stay in
//! `done.jsonl` until the app sends the request's id again.

use super::frames::{self, Joiner};
use super::server::Step;
use super::Shared;
use crate::seal::Sender;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender as Tx};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tungstenite::Message;

/// The relay's close code for a revoked machine token (Unpair).
pub const CLOSE_REVOKED: u16 = super::contract::CLOSE_REVOKED;

#[derive(Clone, Debug)]
pub struct Timing {
    pub beat: Duration,
    pub silence: Duration,
    pub first_backoff: Duration,
    pub max_backoff: Duration,
}

impl Default for Timing {
    fn default() -> Timing {
        Timing {
            beat: Duration::from_secs(15),
            silence: Duration::from_secs(45),
            first_backoff: Duration::from_secs(1),
            max_backoff: Duration::from_secs(30),
        }
    }
}

pub fn next_backoff(now: Duration, max: Duration) -> Duration {
    (now * 2).min(max)
}

#[derive(Debug, PartialEq, Eq)]
pub enum End {
    /// The owner unpaired this Mac.
    Revoked,
    Quit,
}

/// Keep the link up until it is revoked or `quit`. `status` brings status frames to send.
pub fn run(
    shared: Arc<Shared>,
    url: &str,
    token: &str,
    timing: &Timing,
    status: &Receiver<Value>,
    quit: &AtomicBool,
) -> End {
    let (tx, answers) = mpsc::channel();
    let mut backoff = timing.first_backoff;
    loop {
        let (greeted, r) = session(&shared, url, token, timing, status, &tx, &answers, quit);
        match r {
            Ok(end) => return end,
            Err(e) => eprintln!("yoked: relay link: {e}"),
        }
        backoff = if greeted {
            timing.first_backoff
        } else {
            next_backoff(backoff, timing.max_backoff)
        };
        let until = Instant::now() + backoff;
        while Instant::now() < until {
            if quit.load(Ordering::Relaxed) {
                return End::Quit;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

fn closed_code(m: &Message) -> Option<u16> {
    match m {
        Message::Close(c) => Some(c.as_ref().map_or(0, |c| u16::from(c.code))),
        _ => None,
    }
}

/// One connection: whether the relay accepted it, and how it ended.
#[allow(clippy::too_many_arguments)]
fn session(
    shared: &Arc<Shared>,
    url: &str,
    token: &str,
    timing: &Timing,
    status: &Receiver<Value>,
    tx: &Tx<Value>,
    answers: &Receiver<Value>,
    quit: &AtomicBool,
) -> (bool, Result<End, String>) {
    let mut ws = match crate::relay::connect(url) {
        Ok(ws) => ws,
        Err(e) => return (false, Err(e)),
    };
    let auth = json!({"type": "auth", "token": token, "device": "machine"});
    if let Err(e) = ws.send(Message::text(auth.to_string())) {
        return (false, Err(e.to_string()));
    }
    let mut greeted = false;
    let mut joiner = Joiner::default();
    // How far the app has the log, once it said hello on this connection.
    let mut app: Option<u64> = None;
    let mut queue: VecDeque<Value> = VecDeque::new();
    let mut heard = Instant::now();
    let mut beat = Instant::now();
    let r = loop {
        if quit.load(Ordering::Relaxed) {
            let _ = ws.close(None);
            break Ok(End::Quit);
        }
        match ws.read() {
            Ok(m) => {
                heard = Instant::now();
                if let Some(code) = closed_code(&m) {
                    break if code == CLOSE_REVOKED {
                        Ok(End::Revoked)
                    } else {
                        Err(format!("the relay closed the link ({code})"))
                    };
                }
                let Message::Text(t) = m else { continue };
                let Ok(f) = serde_json::from_str::<Value>(&t) else {
                    continue;
                };
                match f["type"].as_str().unwrap_or("") {
                    "hello" => greeted = true,
                    "absent" => app = None,
                    "machine" => {
                        let Some(body) = f["body"].as_str() else {
                            continue;
                        };
                        // Only the owner's app seals as host: anything else is dropped.
                        let Ok(part) = frames::open(&shared.key, Sender::Host, &shared.room, body)
                        else {
                            continue;
                        };
                        if let Some(frame) = joiner.add(part) {
                            take(shared, &frame, &mut queue, &mut app, tx);
                        }
                    }
                    _ => {}
                }
            }
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) => {}
            Err(e) => break Err(e.to_string()),
        }
        if heard.elapsed() >= timing.silence {
            break Err(format!(
                "nothing heard for {} s",
                timing.silence.as_secs_f32()
            ));
        }
        // Metadata goes ahead of work.
        for s in status.try_iter() {
            if app.is_some() {
                queue.push_front(s);
            }
        }
        if beat.elapsed() >= timing.beat {
            beat = Instant::now();
            queue.push_front(json!({"t": "beat"}));
            if let Err(e) = ws.send(Message::Ping(Default::default())) {
                break Err(e.to_string());
            }
        }
        queue.extend(answers.try_iter());
        if let Some(cursor) = app {
            let last = shared.lock().last();
            if last > cursor {
                let events = shared.lock().events_after(cursor).unwrap_or_default();
                app = Some(last);
                queue.extend(events);
            }
        }
        if let Err(e) = flush(shared, &mut ws, &mut queue) {
            break Err(e);
        }
    };
    (greeted, r)
}

/// A frame from the app: what it answers goes on `queue`; a request with an effect runs on a
/// thread of its own and its answer comes back through `tx`.
fn take(
    shared: &Arc<Shared>,
    f: &Value,
    queue: &mut VecDeque<Value>,
    app: &mut Option<u64>,
    tx: &Tx<Value>,
) {
    let step = shared.lock().handle(f);
    match step {
        Ok(Step::Reply(v)) => {
            if f["t"] == "hello" {
                let welcome = v.first().cloned().unwrap_or_default();
                // A full read starts the app at the log's end; otherwise replay from its cursor.
                *app = Some(if welcome["full_read"] == true {
                    welcome["last"].as_u64().unwrap_or(0)
                } else {
                    f["cursor"].as_u64().unwrap_or(0)
                });
                queue.extend(v);
                queue.push_back(shared.lock().status_frame());
            } else {
                queue.extend(v);
            }
        }
        Ok(Step::Run { id, kind }) => {
            queue.push_back(super::server::accepted(&id));
            let (shared, tx) = (shared.clone(), tx.clone());
            // one-shot: runs one request, then ends.
            std::thread::spawn(move || {
                let (state, text) = super::server::run(&kind, shared.kitchen.as_ref());
                let end = shared.lock().finish(&id, state, text);
                let _ = tx.send(end.unwrap_or_else(|e| {
                    json!({"t": "answer", "id": id, "state": "unknown", "answer": e.to_string()})
                }));
            });
        }
        Err(e) => queue.push_back(json!({
            "t": "answer", "id": f["id"], "state": "failed",
            "answer": format!("This Mac's Yoke server couldn't write its files: {e}"),
        })),
    }
}

fn flush(
    shared: &Shared,
    ws: &mut crate::relay::Socket,
    queue: &mut VecDeque<Value>,
) -> Result<(), String> {
    while let Some(f) = queue.pop_front() {
        for body in frames::seal(&shared.key, Sender::Remote, &shared.room, &f) {
            let out = json!({"type": "machine", "body": body});
            ws.send(Message::text(out.to_string()))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_starts_at_a_second_and_doubles_to_thirty() {
        let t = Timing::default();
        let mut b = t.first_backoff;
        let mut seen = vec![b.as_secs()];
        for _ in 0..6 {
            b = next_backoff(b, t.max_backoff);
            seen.push(b.as_secs());
        }
        assert_eq!(seen, vec![1, 2, 4, 8, 16, 30, 30]);
        assert_eq!(t.beat, Duration::from_secs(15));
        assert_eq!(t.silence, Duration::from_secs(45));
    }
}
