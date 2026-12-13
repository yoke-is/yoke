//! Sparkle's live conversation API: open a conversation, add a chat's turns as they happen,
//! and follow the moments Sparkle finds in them over that conversation's own event stream
//! (`GET /conversations/{id}/stream`). The organization-wide stream serves test keys only,
//! so a person's live key reads each conversation's stream instead.
//!
//! A live conversation ends by itself after an hour with no turn; the stream then says
//! `conversation.ended`, and the next turn belongs in a new conversation.

#[cfg(test)]
use crate::sparkle::MOMENT_TYPES;
use crate::sparkle::{conversation_id, why, RawMoment, Turn};
use serde::Deserialize;
use std::cell::Cell;
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const BASE: &str = "https://api.sparkle.ai/public/v1";
/// Most turns Sparkle takes in one request.
pub const MAX_TURNS_PER_ADD: usize = 500;
// A schema-wide rejection must not fan out into hundreds of HTTP requests.
const MAX_ADD_REQUESTS: usize = 32;
/// A stream that sends nothing, not even a keep-alive comment, for this long is taken as dead.
const STREAM_SILENCE: Duration = Duration::from_secs(120);
/// Longest stream line read; a longer one ends the stream as broken.
const MAX_LINE: usize = 1 << 20;

/// A conversation Sparkle opened; turn times count in seconds from `started_at`.
#[derive(Debug, Clone, PartialEq)]
pub struct Opened {
    pub id: String,
    pub started_at: String,
}

/// What a conversation's stream says.
#[derive(Debug, Clone)]
pub enum Event {
    Moment(RawMoment),
    /// The conversation is over (`requested`, `idle`, `plan_limit`, …); its moments are all out.
    Ended {
        reason: String,
    },
    /// Sparkle no longer has some events after the point asked for; what it still has follows.
    Reset,
}

/// How a stream stopped.
#[derive(Debug, Clone, PartialEq)]
pub enum Stopped {
    /// `conversation.ended` arrived.
    Ended,
    /// The connection closed or went silent; continue from `last` (the last event id seen).
    Dropped { last: Option<String> },
    /// The caller asked it to stop.
    Asked { last: Option<String> },
}

pub(crate) struct AddError {
    pub status: Option<u16>,
    pub message: String,
    pub accepted: Vec<String>,
    pub rejected: Vec<(String, u16)>,
}

impl From<ureq::Error> for AddError {
    fn from(error: ureq::Error) -> Self {
        let status = match &error {
            ureq::Error::Status(status, _) => Some(*status),
            _ => None,
        };
        Self {
            status,
            message: why(error),
            accepted: vec![],
            rejected: vec![],
        }
    }
}

fn timed_out(error: &ureq::Transport) -> bool {
    use std::error::Error;
    let mut source = error.source();
    while let Some(error) = source {
        if let Some(io) = error.downcast_ref::<std::io::Error>() {
            if matches!(
                io.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) {
                return true;
            }
        }
        source = error.source();
    }
    false
}

pub struct Live {
    key: String,
    base: String,
    agent: ureq::Agent,
    stream_agent: ureq::Agent,
}

impl Live {
    pub fn new(key: String) -> Live {
        Live::at(BASE, key)
    }

    fn at(base: &str, key: String) -> Live {
        Live {
            key,
            base: base.trim_end_matches('/').to_string(),
            agent: ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(30))
                .redirects(0)
                .build(),
            // A stream lives as long as its conversation: no overall limit, only on silence.
            stream_agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(15))
                .timeout_read(STREAM_SILENCE)
                .redirects(0)
                .build(),
        }
    }

    fn post_raw(
        &self,
        path: &str,
        key: &str,
        body: serde_json::Value,
    ) -> Result<ureq::Response, AddError> {
        self.agent
            .post(&format!("{}{path}", self.base))
            .set("X-API-Key", &self.key)
            .set("Idempotency-Key", key)
            .send_json(body)
            .map_err(AddError::from)
    }

    fn post(
        &self,
        path: &str,
        key: &str,
        body: serde_json::Value,
    ) -> Result<ureq::Response, String> {
        success(
            self.post_raw(path, key, body)
                .map_err(|error| error.message)?,
        )
    }

    /// Open a live conversation for `title`, looking for the moment types Yoke shows.
    /// Not safe to repeat after a timeout: Sparkle may have opened one, and a second is another.
    pub fn open(&self, title: &str) -> Result<Opened, String> {
        self.open_key(title, &crate::store::new_id())
    }

    pub(crate) fn open_key(&self, title: &str, key: &str) -> Result<Opened, String> {
        let body = crate::sparkle::import_body(title, &[]);
        let v: serde_json::Value = self
            .post("/conversations", key, body)?
            .into_json()
            .map_err(|e| format!("Sparkle sent something unexpected ({e})"))?;
        let id = v
            .pointer("/conversation/id")
            .and_then(|i| i.as_str())
            .filter(|i| conversation_id(i));
        let started = v
            .pointer("/conversation/started_at")
            .and_then(|s| s.as_str());
        match (id, started) {
            (Some(id), Some(started)) => Ok(Opened {
                id: id.into(),
                started_at: started.into(),
            }),
            _ => Err("Sparkle didn't return a conversation.".into()),
        }
    }

    /// Add turns to conversation `id`, at most `MAX_TURNS_PER_ADD` a request. A turn sent again
    /// with the same id replaces the first.
    pub fn add(&self, id: &str, turns: &[Turn]) -> Result<(), String> {
        self.add_key(id, turns, &crate::store::new_id(), &|| true)
            .map_err(|error| error.message)
    }

    pub(crate) fn add_key(
        &self,
        id: &str,
        turns: &[Turn],
        key: &str,
        active: &dyn Fn() -> bool,
    ) -> Result<(), AddError> {
        checked(id).map_err(|message| AddError {
            status: None,
            message,
            accepted: vec![],
            rejected: vec![],
        })?;
        let remaining = Cell::new(MAX_ADD_REQUESTS);
        Self::collect_adds(
            turns
                .chunks(MAX_TURNS_PER_ADD)
                .enumerate()
                .map(|(index, batch)| {
                    self.add_batch(id, batch, &format!("{key}-{index}"), active, &remaining)
                }),
        )
        .map(|_| ())
    }

    fn collect_adds(
        results: impl Iterator<Item = Result<Vec<String>, AddError>>,
    ) -> Result<Vec<String>, AddError> {
        let mut accepted = vec![];
        let mut rejected = vec![];
        for result in results {
            match result {
                Ok(ids) => accepted.extend(ids),
                Err(mut error) => {
                    accepted.append(&mut error.accepted);
                    rejected.append(&mut error.rejected);
                    if !matches!(error.status, Some(400 | 413 | 422)) {
                        error.accepted = accepted;
                        error.rejected = rejected;
                        return Err(error);
                    }
                }
            }
        }
        if let Some((_, status)) = rejected.first() {
            Err(AddError {
                status: Some(*status),
                message: format!("Sparkle answered {status}."),
                accepted,
                rejected,
            })
        } else {
            Ok(accepted)
        }
    }

    fn add_batch(
        &self,
        id: &str,
        batch: &[Turn],
        key: &str,
        active: &dyn Fn() -> bool,
        remaining: &Cell<usize>,
    ) -> Result<Vec<String>, AddError> {
        if !active() || remaining.get() == 0 {
            return Err(AddError {
                status: None,
                message: "Sparkle delivery paused; unsent turns remain queued for the next read."
                    .into(),
                accepted: vec![],
                rejected: vec![],
            });
        }
        remaining.set(remaining.get() - 1);
        let response = self.post_raw(
            &format!("/conversations/{id}/turns"),
            key,
            serde_json::json!({ "turns": crate::sparkle::import_body("", batch)["turns"] }),
        );
        let mut error = match response {
            Ok(response) if (200..300).contains(&response.status()) => {
                return Ok(batch.iter().map(|t| t.id.clone()).collect())
            }
            Ok(response) => AddError {
                status: Some(response.status()),
                message: format!("Sparkle answered {}.", response.status()),
                accepted: vec![],
                rejected: vec![],
            },
            Err(error) => error,
        };
        if matches!(error.status, Some(400 | 413 | 422)) && batch.len() > 1 {
            let (left, right) = batch.split_at(batch.len() / 2);
            return Self::collect_adds([left, right].into_iter().enumerate().map(
                |(index, part)| {
                    self.add_batch(id, part, &format!("{key}-{index}"), active, remaining)
                },
            ));
        }
        if let Some(status @ (400 | 413 | 422)) = error.status {
            error.rejected = batch.iter().map(|t| (t.id.clone(), status)).collect();
        }
        Err(error)
    }

    pub(crate) fn final_ids(
        &self,
        id: &str,
        active: &dyn Fn() -> bool,
    ) -> Result<HashSet<String>, String> {
        checked(id)?;
        let mut ids = HashSet::new();
        let mut cursors = HashSet::new();
        let mut cursor: Option<String> = None;
        for _ in 0..1000 {
            if !active() {
                return Err("Memory delivery was interrupted.".into());
            }
            let mut request = self
                .agent
                .get(&format!("{}/conversations/{id}/turns", self.base))
                .set("X-API-Key", &self.key)
                .query("limit", "100");
            if let Some(cursor) = &cursor {
                request = request.query("cursor", cursor);
            }
            let value: serde_json::Value = success(request.call().map_err(why)?)?
                .into_json()
                .map_err(|_| "Sparkle returned an unreadable turn list.".to_string())?;
            let items = value["items"]
                .as_array()
                .ok_or("Sparkle returned no turn list.")?;
            for item in items {
                let id = item["client_turn_id"]
                    .as_str()
                    .ok_or("Sparkle returned a turn without an id.")?;
                let final_turn = item["final"]
                    .as_bool()
                    .ok_or("Sparkle returned a turn without final status.")?;
                if final_turn {
                    ids.insert(id.to_string());
                }
            }
            match value
                .pointer("/page_info/has_next_page")
                .and_then(|v| v.as_bool())
            {
                Some(false) => return Ok(ids),
                Some(true) => {
                    let next = value
                        .pointer("/page_info/end_cursor")
                        .and_then(|v| v.as_str())
                        .ok_or("Sparkle returned no next turn page.")?
                        .to_string();
                    if !cursors.insert(next.clone()) {
                        break;
                    }
                    cursor = Some(next);
                }
                None => break,
            }
        }
        Err("Sparkle's turn list did not end; delivery was kept for retry.".into())
    }

    /// End conversation `id` now; Sparkle sends its last moments, then `conversation.ended`.
    pub fn end(&self, id: &str) -> Result<(), String> {
        checked(id)?;
        self.post(
            &format!("/conversations/{id}/end"),
            &crate::store::new_id(),
            serde_json::json!({}),
        )?;
        Ok(())
    }

    /// Follow conversation `id`'s stream from after event `after` (from the start when None),
    /// handing each new event to `on`. Events whose id is in `seen` are skipped, since Sparkle
    /// may send one twice. `stop` is checked between lines, so it takes effect at the next line
    /// or keep-alive.
    pub fn follow(
        &self,
        id: &str,
        after: Option<&str>,
        seen: &mut HashSet<String>,
        stop: &AtomicBool,
        on: impl FnMut(Event),
    ) -> Result<Stopped, String> {
        self.follow_for(id, after, seen, stop, Duration::from_secs(120), on)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn follow_for(
        &self,
        id: &str,
        after: Option<&str>,
        seen: &mut HashSet<String>,
        stop: &AtomicBool,
        wait: Duration,
        on: impl FnMut(Event),
    ) -> Result<Stopped, String> {
        self.follow_when(id, after, seen, stop, wait, &|| true, on)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn follow_when(
        &self,
        id: &str,
        after: Option<&str>,
        seen: &mut HashSet<String>,
        stop: &AtomicBool,
        wait: Duration,
        active: &dyn Fn() -> bool,
        mut on: impl FnMut(Event),
    ) -> Result<Stopped, String> {
        checked(id)?;
        let mut req = self
            .stream_agent
            .get(&format!("{}/conversations/{id}/stream", self.base))
            .set("X-API-Key", &self.key)
            .set("Accept", "text/event-stream")
            .timeout(wait.max(Duration::from_millis(1)));
        if let Some(a) = after {
            req = req.set("Last-Event-ID", a);
        }
        let r = match req.call() {
            Ok(response) => success(response)?,
            Err(ureq::Error::Transport(error)) if timed_out(&error) => {
                return Ok(Stopped::Dropped {
                    last: after.map(String::from),
                })
            }
            Err(error) => return Err(why(error)),
        };
        if !r.content_type().eq_ignore_ascii_case("text/event-stream") {
            return Err("Sparkle sent something unexpected (not an event stream).".into());
        }
        let reader = BufReader::new(r.into_reader());
        let mut last = after.map(String::from);
        let mut frames = Frames::new(reader);
        loop {
            if stop.load(Ordering::Relaxed) || !active() {
                return Ok(Stopped::Asked { last });
            }
            let frame = match frames.next() {
                Some(Ok(f)) => f,
                // Reconnecting wouldn't help with a line Sparkle would send the same way again.
                Some(Err(e)) if e.get_ref().is_some_and(|i| i.is::<TooLong>()) => {
                    return Err("Sparkle sent an event stream Yoke can't read.".into())
                }
                Some(Err(_)) | None => return Ok(Stopped::Dropped { last }),
            };
            let Some(frame) = frame else { continue };
            if let Some(i) = &frame.id {
                last = Some(i.clone());
            }
            let Some(body) = frame.body() else { continue };
            if seen.contains(&body.id) {
                continue;
            }
            match body.kind.as_str() {
                "moment.detected" => {
                    // One that can't be read is skipped, unmarked: only a replay from before it brings it again.
                    let Ok(m) = serde_json::from_value::<RawMoment>(body.data) else {
                        continue;
                    };
                    seen.insert(body.id);
                    on(Event::Moment(m));
                }
                "conversation.ended" => {
                    let reason = body
                        .data
                        .get("reason")
                        .and_then(|r| r.as_str())
                        .unwrap_or("requested")
                        .to_string();
                    seen.insert(body.id);
                    on(Event::Ended { reason });
                    return Ok(Stopped::Ended);
                }
                "stream.reset" => {
                    seen.insert(body.id);
                    on(Event::Reset);
                }
                _ => {}
            }
        }
    }
}

/// Only a 2xx is an answer: with redirects off, ureq hands a 3xx back as one.
fn success(r: ureq::Response) -> Result<ureq::Response, String> {
    match r.status() {
        200..=299 => Ok(r),
        code => Err(format!("Sparkle answered {code}.")),
    }
}

fn checked(id: &str) -> Result<(), String> {
    if conversation_id(id) {
        Ok(())
    } else {
        Err("Not a Sparkle conversation id.".into())
    }
}

/// A stream line longer than `MAX_LINE`: Sparkle's doing, not the connection's.
#[derive(Debug)]
struct TooLong;

impl std::fmt::Display for TooLong {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("stream line too long")
    }
}

impl std::error::Error for TooLong {}

/// One server-sent event: its `id:` line and its `data:` lines joined.
#[derive(Debug, Default, PartialEq)]
struct Frame {
    id: Option<String>,
    data: String,
}

/// An event's JSON body, as Sparkle sends it.
#[derive(Deserialize)]
struct Body {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    data: serde_json::Value,
}

impl Frame {
    fn body(&self) -> Option<Body> {
        serde_json::from_str(&self.data).ok()
    }
}

/// Reads frames off a stream. Each item is a frame, or None for a line that didn't end one
/// (so the caller can check `stop` between lines), or the read error that ended the stream.
struct Frames<R> {
    reader: BufReader<R>,
    frame: Frame,
    has_data: bool,
}

impl<R: Read> Frames<R> {
    fn new(reader: BufReader<R>) -> Self {
        Frames {
            reader,
            frame: Frame::default(),
            has_data: false,
        }
    }
}

impl<R: Read> Iterator for Frames<R> {
    type Item = std::io::Result<Option<Frame>>;

    fn next(&mut self) -> Option<Self::Item> {
        let mut bytes = Vec::new();
        match (&mut self.reader)
            .take(MAX_LINE as u64 + 1)
            .read_until(b'\n', &mut bytes)
        {
            Ok(0) => return None,
            Ok(n) if n > MAX_LINE => return Some(Err(std::io::Error::other(TooLong))),
            Ok(_) => {}
            Err(e) => return Some(Err(e)),
        }
        let line = String::from_utf8_lossy(&bytes);
        let line = line.trim_end_matches(['\n', '\r']);
        if line.is_empty() {
            let done = std::mem::take(&mut self.frame);
            let had = std::mem::replace(&mut self.has_data, false);
            // A frame with only an id still moves the resume point.
            return Some(Ok((had || done.id.is_some()).then_some(done)));
        }
        if line.starts_with(':') {
            return Some(Ok(None));
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "id" if !value.contains('\0') => self.frame.id = Some(value.to_string()),
            "data" => {
                if self.has_data {
                    self.frame.data.push('\n');
                }
                self.frame.data.push_str(value);
                self.has_data = true;
            }
            _ => {}
        }
        Some(Ok(None))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    /// One request as the fake saw it.
    #[derive(Debug, Clone)]
    struct Seen {
        line: String,
        headers: Vec<(String, String)>,
        body: String,
    }

    impl Seen {
        fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        }
    }

    type Log = Arc<Mutex<Vec<Seen>>>;

    /// A stand-in Sparkle: answers each request with `answer(request)`, a status, a content
    /// type and a body, then closes the connection.
    fn fake(answer: impl Fn(&Seen) -> (u16, &'static str, String) + Send + 'static) -> (Live, Log) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let log: Log = Arc::default();
        let seen = log.clone();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let mut r = BufReader::new(s.unwrap());
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                let (mut headers, mut len) = (Vec::new(), 0);
                loop {
                    let mut h = String::new();
                    r.read_line(&mut h).unwrap();
                    let h = h.trim_end().to_string();
                    if h.is_empty() {
                        break;
                    }
                    let (k, v) = h.split_once(':').unwrap();
                    if k.eq_ignore_ascii_case("content-length") {
                        len = v.trim().parse().unwrap();
                    }
                    headers.push((k.trim().to_string(), v.trim().to_string()));
                }
                let mut body = vec![0; len];
                r.read_exact(&mut body).unwrap();
                let req = Seen {
                    line: line.trim_end().to_string(),
                    headers,
                    body: String::from_utf8(body).unwrap(),
                };
                seen.lock().unwrap().push(req.clone());
                let (code, kind, out) = answer(&req);
                let _ = write!(
                    r.get_mut(),
                    "HTTP/1.1 {code} X\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
                    out.len()
                );
            }
        });
        (Live::at(&base, "spk_test_fake".into()), log)
    }

    const JSON: &str = "application/json";
    const SSE: &str = "text/event-stream";

    fn turn(i: usize) -> Turn {
        Turn {
            id: format!("m{i}"),
            is_final: true,
            speaker: "ana".into(),
            name: "Ana".into(),
            channel: "remote".into(),
            start: i as f64,
            end: i as f64 + 1.0,
            text: format!("line {i}"),
        }
    }

    fn moment_event(evt: &str, moment: &str, turn: &str) -> String {
        format!(
            r#"{{"id":"{evt}","object":"event","type":"moment.detected","livemode":false,"data":{{"id":"{moment}","object":"moment","kind":"decision","title":null,"text":"Ship it Monday","speaker":{{"key":"ana","name":"Ana"}},"turn_ids":["{turn}"]}}}}"#
        )
    }

    fn follow_all(
        live: &Live,
        after: Option<&str>,
        seen: &mut HashSet<String>,
    ) -> (Vec<Event>, Stopped) {
        let mut got = Vec::new();
        let stopped = live
            .follow("cnv_1", after, seen, &AtomicBool::new(false), |e| {
                got.push(e)
            })
            .unwrap();
        (got, stopped)
    }

    #[test]
    fn opens_a_conversation_for_yokes_moment_types_with_a_fresh_idempotency_key() {
        let (live, log) = fake(|_| {
            (201, JSON, r#"{"conversation":{"id":"cnv_9","status":"live","started_at":"2026-12-13T06:00:00Z"},"receivers":{}}"#.into())
        });
        let opened = live.open("Yoke").unwrap();
        assert_eq!(
            opened,
            Opened {
                id: "cnv_9".into(),
                started_at: "2026-12-13T06:00:00Z".into()
            }
        );
        live.open("Yoke").unwrap();
        let log = log.lock().unwrap();
        assert_eq!(log[0].line, "POST /conversations HTTP/1.1");
        assert_eq!(log[0].header("X-API-Key"), Some("spk_test_fake"));
        let body: serde_json::Value = serde_json::from_str(&log[0].body).unwrap();
        assert_eq!(body["title"], "Yoke");
        assert_eq!(body["metadata"]["source"], "yoke");
        assert_eq!(
            body["moment_types"].as_array().unwrap().len(),
            MOMENT_TYPES.len()
        );
        assert_ne!(
            log[0].header("Idempotency-Key"),
            log[1].header("Idempotency-Key")
        );
        assert!(log[0].header("Idempotency-Key").is_some());
    }

    #[test]
    fn a_conversation_id_sparkle_shouldnt_send_is_refused() {
        let (live, _) = fake(|_| {
            (
                201,
                JSON,
                r#"{"conversation":{"id":"../x","started_at":"t"}}"#.into(),
            )
        });
        assert_eq!(
            live.open("Yoke"),
            Err("Sparkle didn't return a conversation.".into())
        );
        assert_eq!(
            live.add("../x", &[turn(1)]),
            Err("Not a Sparkle conversation id.".into())
        );
    }

    #[test]
    fn turns_go_in_batches_sparkle_accepts() {
        let (live, log) = fake(|_| (202, JSON, String::new()));
        let turns: Vec<Turn> = (0..MAX_TURNS_PER_ADD + 1).map(turn).collect();
        live.add("cnv_1", &turns).unwrap();
        let log = log.lock().unwrap();
        assert_eq!(log.len(), 2);
        assert!(log
            .iter()
            .all(|s| s.line == "POST /conversations/cnv_1/turns HTTP/1.1"));
        let sizes: Vec<usize> = log
            .iter()
            .map(|s| {
                serde_json::from_str::<serde_json::Value>(&s.body).unwrap()["turns"]
                    .as_array()
                    .unwrap()
                    .len()
            })
            .collect();
        assert_eq!(sizes, [MAX_TURNS_PER_ADD, 1]);
        let first: serde_json::Value = serde_json::from_str(&log[0].body).unwrap();
        assert_eq!(first["turns"][0]["final"], true);
        assert_eq!(first["turns"][0]["channel"], "remote");
    }

    #[test]
    fn ending_posts_to_the_conversation() {
        let (live, log) = fake(|_| (200, JSON, r#"{"id":"cnv_1","status":"ended"}"#.into()));
        live.end("cnv_1").unwrap();
        assert_eq!(
            log.lock().unwrap()[0].line,
            "POST /conversations/cnv_1/end HTTP/1.1"
        );
    }

    #[test]
    fn a_refused_key_says_so_in_words() {
        let (live, _) = fake(|_| (401, JSON, r#"{"title":"bad key spk_test_fake"}"#.into()));
        let err = live.open("Yoke").unwrap_err();
        assert_eq!(err, "Sparkle refused the API key. Check it in Settings.");
        assert!(!err.contains("spk_"));
    }

    #[test]
    fn the_stream_hands_over_moments_once_and_stops_when_the_conversation_ends() {
        let stream = format!(
            ": connected\n\nid: evt_1\nevent: moment.detected\ndata: {}\n\n: keep-alive\n\nid: evt_1\ndata: {}\n\nid: evt_2\nevent: conversation.ended\ndata: {}\n\n",
            moment_event("evt_1", "mom_1", "m1"),
            moment_event("evt_1", "mom_1", "m1"),
            r#"{"id":"evt_2","object":"event","type":"conversation.ended","livemode":false,"data":{"reason":"idle","conversation":{},"summary":{}}}"#,
        );
        let (live, log) = fake(move |_| (200, SSE, stream.clone()));
        let (got, stopped) = follow_all(&live, None, &mut HashSet::new());
        assert_eq!(stopped, Stopped::Ended);
        assert_eq!(got.len(), 2, "the repeated event is skipped: {got:?}");
        match &got[0] {
            Event::Moment(m) => {
                assert_eq!(
                    (m.id.as_str(), m.kind.as_str(), m.turn_ids.as_slice()),
                    ("mom_1", "decision", &["m1".to_string()][..])
                )
            }
            e => panic!("{e:?}"),
        }
        assert!(matches!(&got[1], Event::Ended { reason } if reason == "idle"));
        let log = log.lock().unwrap();
        assert_eq!(log[0].line, "GET /conversations/cnv_1/stream HTTP/1.1");
        assert_eq!(log[0].header("Accept"), Some(SSE));
        assert_eq!(log[0].header("Last-Event-ID"), None);
    }

    #[test]
    fn a_dropped_stream_continues_from_its_last_event_and_skips_what_was_seen() {
        let first = format!(
            "id: evt_1\ndata: {}\n\n",
            moment_event("evt_1", "mom_1", "m1")
        );
        let again = format!(
            "id: evt_r\ndata: {{\"id\":\"evt_r\",\"type\":\"stream.reset\",\"data\":{{}}}}\n\nid: evt_1\ndata: {}\n\nid: evt_3\ndata: {}\n\n",
            moment_event("evt_1", "mom_1", "m1"),
            moment_event("evt_3", "mom_3", "m3"),
        );
        let calls = Arc::new(Mutex::new(0));
        let n = calls.clone();
        let (live, log) = fake(move |_| {
            let mut n = n.lock().unwrap();
            *n += 1;
            (
                200,
                SSE,
                if *n == 1 {
                    first.clone()
                } else {
                    again.clone()
                },
            )
        });
        let mut seen = HashSet::new();
        let (got, stopped) = follow_all(&live, None, &mut seen);
        assert_eq!(got.len(), 1);
        assert_eq!(
            stopped,
            Stopped::Dropped {
                last: Some("evt_1".into())
            }
        );

        let (got, stopped) = follow_all(&live, Some("evt_1"), &mut seen);
        assert!(matches!(got[0], Event::Reset));
        assert!(
            matches!(&got[1], Event::Moment(m) if m.id == "mom_3"),
            "{got:?}"
        );
        assert_eq!(got.len(), 2);
        assert_eq!(
            stopped,
            Stopped::Dropped {
                last: Some("evt_3".into())
            }
        );
        assert_eq!(
            log.lock().unwrap()[1].header("Last-Event-ID"),
            Some("evt_1")
        );
    }

    #[test]
    fn asked_to_stop_it_stops_at_the_next_line() {
        let stream = format!(
            "id: evt_1\ndata: {}\n\n",
            moment_event("evt_1", "mom_1", "m1")
        );
        let (live, _) = fake(move |_| (200, SSE, stream.clone()));
        let stop = AtomicBool::new(true);
        let mut got = 0;
        let stopped = live
            .follow("cnv_1", Some("evt_0"), &mut HashSet::new(), &stop, |_| {
                got += 1
            })
            .unwrap();
        assert_eq!(
            stopped,
            Stopped::Asked {
                last: Some("evt_0".into())
            }
        );
        assert_eq!(got, 0);
    }

    #[test]
    fn a_redirect_or_an_error_is_not_taken_for_success() {
        let (live, _) = fake(|_| (302, JSON, String::new()));
        assert_eq!(
            live.add("cnv_1", &[turn(1)]),
            Err("Sparkle answered 302.".into())
        );
        assert_eq!(live.end("cnv_1"), Err("Sparkle answered 302.".into()));
        let mut seen = HashSet::new();
        let stop = AtomicBool::new(false);
        assert!(live
            .follow("cnv_1", None, &mut seen, &stop, |_| {})
            .is_err());
        let (live, _) = fake(|_| (200, JSON, "{}".into()));
        assert!(
            live.follow("cnv_1", None, &mut seen, &stop, |_| {})
                .is_err(),
            "not an event stream"
        );
    }

    #[test]
    fn a_frame_cut_off_is_dropped_but_an_id_only_frame_moves_the_resume_point() {
        let stream = format!(
            "id: evt_1\ndata: {}\n\nid: evt_2\n\nid: evt_3\ndata: {{\"id\":\"evt_3\",\"type\":\"moment.detected\",\"data\":{{}}}}\n\nid: evt_5\n\nid: evt_4\ndata: {}",
            moment_event("evt_1", "mom_1", "m1"),
            moment_event("evt_4", "mom_4", "m4"),
        );
        let (live, _) = fake(move |_| (200, SSE, stream.clone()));
        let mut seen = HashSet::new();
        let (got, stopped) = follow_all(&live, None, &mut seen);
        assert_eq!(
            got.len(),
            1,
            "the unreadable moment and the cut-off frame give nothing: {got:?}"
        );
        assert_eq!(
            stopped,
            Stopped::Dropped {
                last: Some("evt_5".into())
            }
        );
        assert!(
            !seen.contains("evt_3"),
            "an unreadable moment can come again"
        );
    }

    #[test]
    fn a_line_too_long_to_read_is_an_error_not_a_drop() {
        let stream = format!("data: {}\n\n", "x".repeat(MAX_LINE));
        let (live, _) = fake(move |_| (200, SSE, stream.clone()));
        let r = live.follow(
            "cnv_1",
            None,
            &mut HashSet::new(),
            &AtomicBool::new(false),
            |_| {},
        );
        assert_eq!(
            r,
            Err("Sparkle sent an event stream Yoke can't read.".into())
        );
    }

    #[test]
    fn frames_join_data_lines_and_ignore_comments_and_other_fields() {
        let text = ": hi\nretry: 1000\nid: a\nevent: x\ndata: {\"one\":\ndata:  2}\n\n\n";
        let frames: Vec<Frame> = Frames::new(BufReader::new(text.as_bytes()))
            .filter_map(|f| f.unwrap())
            .collect();
        assert_eq!(
            frames,
            [Frame {
                id: Some("a".into()),
                data: "{\"one\":\n 2}".into()
            }]
        );
        let bad = b"data: caf\xe9\n\n";
        let frames: Vec<Frame> = Frames::new(BufReader::new(&bad[..]))
            .filter_map(|f| f.unwrap())
            .collect();
        assert_eq!(frames[0].data, "caf\u{fffd}");
        let long = format!("data: {}\n\n", "x".repeat(MAX_LINE));
        assert!(Frames::new(BufReader::new(long.as_bytes()))
            .next()
            .unwrap()
            .is_err());
    }

    struct History(std::cell::Cell<usize>);
    impl crate::sparkle::Api for History {
        fn import(&self, _: &str, _: &[Turn]) -> Result<String, String> {
            self.0.set(self.0.get() + 1);
            Ok("cnv_history".into())
        }
        fn ended(&self, _: &str) -> Result<bool, String> {
            Ok(true)
        }
        fn moments(&self, _: &str) -> Result<Vec<RawMoment>, String> {
            Ok(vec![])
        }
    }

    fn chat_event(id: &str, text: &str) -> crate::chat::Event {
        crate::chat::Event::Sent {
            id: id.into(),
            at: 1797141630000,
            text: text.into(),
            to: "p".into(),
            label: "AD".into(),
            cook: None,
            context: None,
            author: crate::chat::Author::default(),
        }
    }

    fn chat_read(
        history: &History,
        live: &Live,
        dir: &std::path::Path,
        events: &[crate::chat::Event],
    ) -> Result<Vec<crate::sparkle::Moment>, String> {
        crate::sparkle_chat::read(
            history,
            live,
            dir,
            "p",
            "Project",
            events,
            "Ana",
            Duration::from_secs(1),
            &|| true,
            &|| false,
        )
    }

    #[test]
    fn chat_restarts_append_only_unseen_turns_and_resume_the_conversation_stream() {
        let stream = format!(
            "id: evt_1\ndata: {}\n\n",
            moment_event("evt_1", "mom_1", "sent-new")
        );
        let (live, log) = fake(move |request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else if request.line.starts_with("GET ") {
                (200, SSE, stream.clone())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        let mut events = vec![chat_event("old", "Already imported")];
        assert!(chat_read(&history, &live, &dir, &events)
            .unwrap()
            .is_empty());
        events.push(chat_event("new", "Ship on Monday"));
        let moments = chat_read(&history, &live, &dir, &events).unwrap();
        assert_eq!(moments.len(), 1);
        assert_eq!(moments[0].message.as_deref(), Some("new"));
        // Each call reconstructs all delivery state from disk, including the resume cursor.
        assert_eq!(chat_read(&history, &live, &dir, &events).unwrap(), moments);
        assert_eq!(history.0.get(), 1);
        let requests = log.lock().unwrap();
        let adds: Vec<_> = requests
            .iter()
            .filter(|r| r.line.contains("/turns "))
            .collect();
        assert_eq!(adds.len(), 1);
        let body: serde_json::Value = serde_json::from_str(&adds[0].body).unwrap();
        assert_eq!(body["turns"].as_array().unwrap().len(), 1);
        assert_eq!(body["turns"][0]["id"], "sent-new");
        assert!(requests
            .iter()
            .any(|r| r.header("Last-Event-ID") == Some("evt_1")));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_retries_the_exact_pending_payload_and_key_before_sending_later_turns() {
        let failed = Arc::new(AtomicBool::new(false));
        let once = failed.clone();
        let (live, log) = fake(move |request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else if !once.swap(true, Ordering::Relaxed) {
                (500, JSON, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        let mut events = vec![chat_event("old", "Before enabling")];
        chat_read(&history, &live, &dir, &events).unwrap();
        events.push(chat_event("new", "New turn"));
        assert!(chat_read(&history, &live, &dir, &events).is_err());
        events.push(chat_event("later", "Another turn"));
        chat_read(&history, &live, &dir, &events).unwrap();
        assert_eq!(
            log.lock()
                .unwrap()
                .iter()
                .filter(|r| r.line.contains("/turns "))
                .count(),
            3,
            "a successful retry must also drain the later chat in this read"
        );
        chat_read(&history, &live, &dir, &events).unwrap();
        let requests = log.lock().unwrap();
        let adds: Vec<_> = requests
            .iter()
            .filter(|r| r.line.contains("/turns "))
            .collect();
        assert_eq!(adds.len(), 3);
        assert_eq!(adds[0].body, adds[1].body);
        assert_eq!(
            adds[0].header("Idempotency-Key"),
            adds[1].header("Idempotency-Key")
        );
        assert_ne!(
            adds[1].header("Idempotency-Key"),
            adds[2].header("Idempotency-Key")
        );
        assert_eq!(history.0.get(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn chat_migrates_existing_history_and_delivers_more_than_one_old_window() {
        let (live, log) = fake(|request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        crate::store::write_json(
            &dir.join("memory/p.json"),
            &serde_json::json!({
                "turn_ids": ["sent-old"], "moments": []
            }),
        )
        .unwrap();
        let history = History(std::cell::Cell::new(0));
        let mut events = vec![chat_event("old", "Already billed")];
        events.extend((0..301).map(|i| chat_event(&format!("new-{i}"), "New")));
        chat_read(&history, &live, &dir, &events).unwrap();
        chat_read(&history, &live, &dir, &events).unwrap();
        assert_eq!(
            history.0.get(),
            0,
            "upgrading must not import the old window again"
        );
        let requests = log.lock().unwrap();
        let adds: Vec<_> = requests
            .iter()
            .filter(|r| r.line.contains("/turns "))
            .collect();
        assert_eq!(adds.len(), 1);
        let body: serde_json::Value = serde_json::from_str(&adds[0].body).unwrap();
        assert_eq!(body["turns"].as_array().unwrap().len(), 301);
        assert_eq!(body["turns"][0]["id"], "sent-new-0");
        assert_eq!(body["turns"][300]["id"], "sent-new-300");
        let times = body["turns"].as_array().unwrap();
        for pair in times.windows(2) {
            assert!(pair[0]["start"].as_f64().unwrap() < pair[0]["end"].as_f64().unwrap());
            assert!(pair[0]["end"].as_f64().unwrap() <= pair[1]["start"].as_f64().unwrap());
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ended_chat_conversations_roll_over_without_rebilling_old_turns() {
        let number = Arc::new(Mutex::new(0));
        let n = number.clone();
        let (live, log) = fake(move |request| {
            if request.line == "POST /conversations HTTP/1.1" {
                let mut n = n.lock().unwrap();
                *n += 1;
                (
                    201,
                    JSON,
                    format!(
                        r#"{{"conversation":{{"id":"cnv_{n}","started_at":"2026-12-13T06:00:00Z"}}}}"#
                    ),
                )
            } else if request.line.starts_with("GET ") {
                (200, SSE, "id: ended\ndata: {\"id\":\"ended\",\"type\":\"conversation.ended\",\"data\":{\"reason\":\"idle\"}}\n\n".into())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        let mut events = vec![];
        chat_read(&history, &live, &dir, &events).unwrap();
        events.push(chat_event("one", "One"));
        chat_read(&history, &live, &dir, &events).unwrap();
        events.push(chat_event("two", "Two"));
        chat_read(&history, &live, &dir, &events).unwrap();
        let requests = log.lock().unwrap();
        let adds: Vec<_> = requests
            .iter()
            .filter(|r| r.line.contains("/turns "))
            .collect();
        assert_eq!(adds.len(), 2);
        assert!(adds[0].line.contains("cnv_1/"));
        assert!(adds[1].line.contains("cnv_2/"));
        let body: serde_json::Value = serde_json::from_str(&adds[1].body).unwrap();
        assert_eq!(body["turns"].as_array().unwrap().len(), 1);
        assert_eq!(body["turns"][0]["id"], "sent-two");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn live_payload_redacts_user_fields_but_preserves_protocol_ids() {
        let (live, log) = fake(|request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else {
                (202, JSON, String::new())
            }
        });
        let secret = format!("spk_live_{}", "a".repeat(40));
        live.open(&secret).unwrap();
        let mut turn = turn(0);
        turn.text = secret.clone();
        turn.name = secret.clone();
        turn.speaker = secret.clone();
        live.add("cnv_live", &[turn]).unwrap();
        let requests = log.lock().unwrap();
        for request in requests.iter() {
            assert!(!request.body.contains(&secret));
        }
        let body: serde_json::Value = serde_json::from_str(&requests[1].body).unwrap();
        assert_eq!(body["turns"][0]["id"], "m0");
        for field in ["text", "speaker", "name"] {
            assert_eq!(body["turns"][0][field], crate::secrets::MARKER);
        }
    }

    #[test]
    fn slow_stream_headers_do_not_prevent_new_turn_delivery() {
        let (live, log) = fake(|request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else if request.line.starts_with("GET ") {
                std::thread::sleep(Duration::from_millis(350));
                (200, SSE, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        let mut events = vec![];
        chat_read(&history, &live, &dir, &events).unwrap();
        events.push(chat_event("one", "One"));
        chat_read(&history, &live, &dir, &events).unwrap();
        events.push(chat_event("two", "Two"));
        chat_read(&history, &live, &dir, &events).unwrap();
        assert_eq!(
            log.lock()
                .unwrap()
                .iter()
                .filter(|r| r.line.contains("/turns "))
                .count(),
            2
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pending_turns_recover_after_the_conversation_ends_without_rebilling_an_accepted_prefix() {
        use std::sync::atomic::AtomicUsize;
        let adds = Arc::new(AtomicUsize::new(0));
        let calls = adds.clone();
        let opens = Arc::new(AtomicUsize::new(0));
        let created = opens.clone();
        let (live, log) = fake(move |request| {
            if request.line == "POST /conversations HTTP/1.1" {
                let n = created.fetch_add(1, Ordering::Relaxed) + 1;
                (
                    201,
                    JSON,
                    format!(
                        r#"{{"conversation":{{"id":"cnv_{n}","started_at":"2026-12-13T06:00:00Z"}}}}"#
                    ),
                )
            } else if request.line.starts_with("POST /conversations/cnv_1/turns ") {
                let n = calls.fetch_add(1, Ordering::Relaxed);
                (if n == 0 { 500 } else { 409 }, JSON, String::new())
            } else if request.line.starts_with("GET /conversations/cnv_1/stream ")
                && calls.load(Ordering::Relaxed) > 1
            {
                (200, SSE, "id: ended\ndata: {\"id\":\"ended\",\"type\":\"conversation.ended\",\"data\":{\"reason\":\"idle\"}}\n\n".into())
            } else if request.line.starts_with("GET /conversations/cnv_1/turns?") {
                (200, JSON, r#"{"items":[{"id":"trn_sparkle_id","client_turn_id":"sent-one","final":true}],"page_info":{"has_next_page":false}}"#.into())
            } else if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        chat_read(&history, &live, &dir, &[]).unwrap();
        let events = vec![chat_event("one", "One"), chat_event("two", "Two")];
        assert!(chat_read(&history, &live, &dir, &events).is_err());
        chat_read(&history, &live, &dir, &events).unwrap();
        let requests = log.lock().unwrap();
        let writes: Vec<_> = requests
            .iter()
            .filter(|r| r.line.starts_with("POST ") && r.line.contains("/turns "))
            .collect();
        assert_eq!(writes.len(), 3);
        assert_eq!(
            writes[0].header("Idempotency-Key"),
            writes[1].header("Idempotency-Key")
        );
        assert_ne!(
            writes[1].header("Idempotency-Key"),
            writes[2].header("Idempotency-Key")
        );
        assert!(writes[2].line.contains("cnv_2"));
        let body: serde_json::Value = serde_json::from_str(&writes[2].body).unwrap();
        assert_eq!(body["turns"].as_array().unwrap().len(), 1);
        assert_eq!(body["turns"][0]["id"], "sent-two");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn opt_out_during_delivery_removes_both_caches_and_stop_retains_delivery_state() {
        for opt_out in [true, false] {
            let on = Arc::new(AtomicBool::new(true));
            let stopped = Arc::new(AtomicBool::new(false));
            let enabled = on.clone();
            let held = stopped.clone();
            let (live, _) = fake(move |request| {
                if request.line == "POST /conversations HTTP/1.1" {
                    (
                        201,
                        JSON,
                        r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                            .into(),
                    )
                } else if request.line.starts_with("GET ") {
                    if opt_out {
                        enabled.store(false, Ordering::Relaxed);
                    } else {
                        held.store(true, Ordering::Relaxed);
                    }
                    (200, SSE, ": keep-alive\n\n".into())
                } else {
                    (202, JSON, String::new())
                }
            });
            let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
            let history = History(std::cell::Cell::new(0));
            chat_read(&history, &live, &dir, &[]).unwrap();
            let result = crate::sparkle_chat::read(
                &history,
                &live,
                &dir,
                "p",
                "Project",
                &[chat_event("one", "One")],
                "Ana",
                Duration::from_secs(1),
                &|| on.load(Ordering::Relaxed),
                &|| stopped.load(Ordering::Relaxed),
            );
            assert!(result.is_err());
            assert_eq!(dir.join("memory/p.live.json").exists(), !opt_out);
            assert!(!dir.join("memory/p.json").exists());
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn ambiguous_legacy_boundary_and_corrupt_live_state_refuse_to_reupload() {
        let (live, log) = fake(|_| panic!("no request should be sent"));
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        crate::store::write_json(
            &dir.join("memory/p.json"),
            &serde_json::json!({"turn_ids":["sent-gone"],"moments":[{
                "id":"kept","kind":"decision","title":null,"text":"Saved decision",
                "speaker":{"key":"ana","name":"Ana"},"at":1000,"turn_ids":["sent-gone"]
            }]}),
        )
        .unwrap();
        let earlier = [chat_event("unknown", "Unknown")];
        let notice = chat_read(&history, &live, &dir, &earlier).unwrap_err();
        assert!(notice.contains("earlier chat lines were skipped"));
        let kept = chat_read(&history, &live, &dir, &earlier).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, "kept");
        std::fs::write(dir.join("memory/p.live.json"), "broken state").unwrap();
        assert!(chat_read(&history, &live, &dir, &[]).is_err());
        assert_eq!(history.0.get(), 0);
        assert!(log.lock().unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_missing_legacy_import_is_retired_without_importing_its_turns_again() {
        struct Missing;
        impl crate::sparkle::Api for Missing {
            fn import(&self, _: &str, _: &[Turn]) -> Result<String, String> {
                panic!("must not re-import")
            }
            fn ended(&self, _: &str) -> Result<bool, String> {
                Err(crate::sparkle::GONE.into())
            }
            fn moments(&self, _: &str) -> Result<Vec<RawMoment>, String> {
                panic!("gone import")
            }
        }
        let (live, log) = fake(|_| panic!("no live turns"));
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        crate::store::write_json(
            &dir.join("memory/p.json"),
            &serde_json::json!({
                "turn_ids":["sent-old"],"moments":[],"pending":"cnv_gone"
            }),
        )
        .unwrap();
        let events = [chat_event("old", "Already sent")];
        let read = || {
            crate::sparkle_chat::read(
                &Missing,
                &live,
                &dir,
                "p",
                "Project",
                &events,
                "Ana",
                Duration::from_secs(1),
                &|| true,
                &|| false,
            )
        };
        assert!(read().is_err());
        assert!(read().unwrap().is_empty());
        assert!(log.lock().unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_disappeared_initial_import_keeps_the_live_delivery_checkpoint() {
        struct Vanished {
            imports: std::cell::Cell<usize>,
            gone: std::cell::Cell<bool>,
        }
        impl crate::sparkle::Api for Vanished {
            fn import(&self, _: &str, _: &[Turn]) -> Result<String, String> {
                self.imports.set(self.imports.get() + 1);
                Ok("cnv_initial".into())
            }
            fn ended(&self, _: &str) -> Result<bool, String> {
                if self.gone.get() {
                    Err(crate::sparkle::GONE.into())
                } else {
                    Ok(false)
                }
            }
            fn moments(&self, _: &str) -> Result<Vec<RawMoment>, String> {
                panic!("not finished")
            }
        }
        let (live, log) = fake(|_| panic!("old turns must not be delivered again"));
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = Vanished {
            imports: std::cell::Cell::new(0),
            gone: std::cell::Cell::new(false),
        };
        let events = [chat_event("old", "Before enabling")];
        let read = || {
            crate::sparkle_chat::read(
                &history,
                &live,
                &dir,
                "p",
                "Project",
                &events,
                "Ana",
                Duration::ZERO,
                &|| true,
                &|| false,
            )
        };
        assert!(read().is_err());
        history.gone.set(true);
        assert!(read().is_err());
        assert!(read().unwrap().is_empty());
        assert_eq!(history.imports.get(), 1);
        assert!(log.lock().unwrap().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn permanently_rejected_batches_are_reported_and_later_turns_keep_moving() {
        for status in [400, 413, 422] {
            let (live, log) = fake(move |request| {
                if request.line == "POST /conversations HTTP/1.1" {
                    (
                        201,
                        JSON,
                        r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                            .into(),
                    )
                } else if request.line.starts_with("GET ") {
                    (200, SSE, String::new())
                } else if request.body.contains("sent-bad") {
                    (status, JSON, String::new())
                } else {
                    (202, JSON, String::new())
                }
            });
            let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
            let history = History(std::cell::Cell::new(0));
            chat_read(&history, &live, &dir, &[]).unwrap();
            let mut events = vec![chat_event("bad", "Rejected")];
            let error = chat_read(&history, &live, &dir, &events).unwrap_err();
            assert!(error.contains("held aside"));
            assert!(!error.contains("Other turns remain queued"));
            assert!(!error.contains("Sparkle answered"));
            events.push(chat_event("good", "Later valid turn"));
            chat_read(&history, &live, &dir, &events).unwrap();
            let requests = log.lock().unwrap();
            let adds: Vec<_> = requests
                .iter()
                .filter(|r| r.line.starts_with("POST ") && r.line.contains("/turns "))
                .collect();
            assert_eq!(adds.len(), 2);
            assert!(!adds[1].body.contains("sent-bad"));
            assert!(adds[1].body.contains("sent-good"));
            let state: serde_json::Value = crate::store::read_json(&dir.join("memory/p.live.json"))
                .unwrap()
                .unwrap();
            assert_eq!(state["held"]["sent-bad"]["status"], status);
            assert!(!state["sent"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!("sent-bad")));
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn a_bad_turn_does_not_hold_valid_neighbors_and_retries_on_a_new_conversation() {
        let ended = Arc::new(AtomicBool::new(false));
        let end = ended.clone();
        let fixed = Arc::new(AtomicBool::new(false));
        let accepts = fixed.clone();
        let opens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let created = opens.clone();
        let (live, log) = fake(move |request| {
            if request.line == "POST /conversations HTTP/1.1" {
                let n = created.fetch_add(1, Ordering::Relaxed) + 1;
                (
                    201,
                    JSON,
                    format!(
                        r#"{{"conversation":{{"id":"cnv_{n}","started_at":"2026-12-13T06:00:00Z"}}}}"#
                    ),
                )
            } else if request.line.starts_with("GET /conversations/cnv_1/stream ")
                && end.load(Ordering::Relaxed)
            {
                (200, SSE, "id: ended\ndata: {\"id\":\"ended\",\"type\":\"conversation.ended\",\"data\":{\"reason\":\"idle\"}}\n\n".into())
            } else if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else if request.body.contains("sent-bad") && !accepts.load(Ordering::Relaxed) {
                (422, JSON, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        chat_read(&history, &live, &dir, &[]).unwrap();
        let events = [
            chat_event("bad", "Rejected"),
            chat_event("good", "Valid neighbor"),
        ];
        assert!(chat_read(&history, &live, &dir, &events)
            .unwrap_err()
            .contains("could not read 1 chat turn"));
        let state: serde_json::Value = crate::store::read_json(&dir.join("memory/p.live.json"))
            .unwrap()
            .unwrap();
        assert!(state["sent"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("sent-good")));
        assert_eq!(state["held"].as_object().unwrap().len(), 1);
        // Loading the checkpoint again does not retry a held turn in the same conversation.
        chat_read(&history, &live, &dir, &events).unwrap();
        fixed.store(true, Ordering::Relaxed);
        ended.store(true, Ordering::Relaxed);
        chat_read(&history, &live, &dir, &events).unwrap();
        let state: serde_json::Value = crate::store::read_json(&dir.join("memory/p.live.json"))
            .unwrap()
            .unwrap();
        assert!(state["held"].as_object().unwrap().is_empty());
        assert!(state["sent"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("sent-bad")));
        let requests = log.lock().unwrap();
        let adds: Vec<_> = requests
            .iter()
            .filter(|r| r.line.starts_with("POST ") && r.line.contains("/turns "))
            .collect();
        assert_eq!(
            adds.len(),
            4,
            "original batch, two halves, then only the held turn"
        );
        assert!(adds[3].line.contains("cnv_2"));
        assert!(!adds[3].body.contains("sent-good"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_later_rejected_chunk_keeps_the_acknowledged_prefix() {
        let (live, _) = fake(|request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else if request.body.contains("sent-bad") {
                (422, JSON, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        chat_read(&history, &live, &dir, &[]).unwrap();
        let mut events: Vec<_> = (0..500)
            .map(|i| chat_event(&format!("good-{i}"), "Valid"))
            .collect();
        events.push(chat_event("bad", "Rejected"));
        assert!(chat_read(&history, &live, &dir, &events)
            .unwrap_err()
            .contains("could not read 1 chat turn"));
        let state: serde_json::Value = crate::store::read_json(&dir.join("memory/p.live.json"))
            .unwrap()
            .unwrap();
        assert_eq!(state["sent"].as_array().unwrap().len(), 500);
        assert_eq!(state["held"].as_object().unwrap().len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn systemic_rejections_are_bounded_and_unprocessed_turns_remain_queued() {
        let (live, log) = fake(|request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else {
                (422, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        chat_read(&history, &live, &dir, &[]).unwrap();
        let events: Vec<_> = (0..500)
            .map(|i| chat_event(&format!("bad-{i}"), "Rejected"))
            .collect();
        assert!(chat_read(&history, &live, &dir, &events).is_err());
        let state: serde_json::Value = crate::store::read_json(&dir.join("memory/p.live.json"))
            .unwrap()
            .unwrap();
        let held = state["held"].as_object().unwrap();
        let queued = state["pending"]["turns"].as_array().unwrap();
        assert!(!held.is_empty() && !queued.is_empty());
        assert_eq!(held.len() + queued.len(), events.len());
        let first = log
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.line.starts_with("POST ") && r.line.contains("/turns "))
            .count();
        assert_eq!(first, MAX_ADD_REQUESTS);
        let held_ids: HashSet<_> = held.keys().cloned().collect();
        assert!(chat_read(&history, &live, &dir, &events).is_err());
        let requests = log.lock().unwrap();
        let adds: Vec<_> = requests
            .iter()
            .filter(|r| r.line.starts_with("POST ") && r.line.contains("/turns "))
            .collect();
        assert!(adds.len() - first <= MAX_ADD_REQUESTS);
        for request in &adds[first..] {
            let body: serde_json::Value = serde_json::from_str(&request.body).unwrap();
            for turn in body["turns"].as_array().unwrap() {
                assert!(!held_ids.contains(turn["id"].as_str().unwrap()));
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_rejected_half_is_checkpointed_when_the_next_half_fails_transiently() {
        let repaired = Arc::new(AtomicBool::new(false));
        let works = repaired.clone();
        let (live, log) = fake(move |request| {
            if request.line == "POST /conversations HTTP/1.1" {
                (
                    201,
                    JSON,
                    r#"{"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z"}}"#
                        .into(),
                )
            } else if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else if request.body.contains("sent-bad") {
                (422, JSON, String::new())
            } else if !works.load(Ordering::Relaxed) {
                (500, JSON, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let history = History(std::cell::Cell::new(0));
        chat_read(&history, &live, &dir, &[]).unwrap();
        let events = [
            chat_event("bad", "Bad"),
            chat_event("flaky", "Temporarily unavailable"),
        ];
        assert!(chat_read(&history, &live, &dir, &events).is_err());
        let state: serde_json::Value = crate::store::read_json(&dir.join("memory/p.live.json"))
            .unwrap()
            .unwrap();
        assert_eq!(state["held"]["sent-bad"]["status"], 422);
        let queued = state["pending"]["turns"].as_array().unwrap();
        assert_eq!(queued.len(), 1);
        assert_eq!(queued[0]["id"], "sent-flaky");
        repaired.store(true, Ordering::Relaxed);
        chat_read(&history, &live, &dir, &events).unwrap();
        let requests = log.lock().unwrap();
        let adds: Vec<_> = requests
            .iter()
            .filter(|r| r.line.starts_with("POST ") && r.line.contains("/turns "))
            .collect();
        assert_eq!(adds.len(), 4);
        assert!(!adds[3].body.contains("sent-bad"));
        assert!(adds[3].body.contains("sent-flaky"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn partial_acknowledgement_clears_a_held_turn_after_restart() {
        let (live, _) = fake(|request| {
            if request.line.starts_with("GET ") {
                (200, SSE, String::new())
            } else if request.body.contains("sent-500") {
                (500, JSON, String::new())
            } else {
                (202, JSON, String::new())
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        let events: Vec<_> = (0..501)
            .map(|i| chat_event(&i.to_string(), "Valid"))
            .collect();
        let turns: Vec<_> = (0..501)
            .map(|i| {
                let mut t = turn(i);
                t.id = format!("sent-{i}");
                t
            })
            .collect();
        crate::store::write_json(&dir.join("memory/p.live.json"), &serde_json::json!({
            "sent":[],"moments":[],"conversation":{"id":"cnv_2","started_at":"2026-12-13T06:00:00Z","after":null},
            "opening":null,"pending":{"key":"retry","turns":turns},
            "held":{"sent-0":{"status":422,"conversation":"cnv_1"}}
        })).unwrap();
        let history = History(std::cell::Cell::new(0));
        assert!(chat_read(&history, &live, &dir, &events).is_err());
        let state: serde_json::Value = crate::store::read_json(&dir.join("memory/p.live.json"))
            .unwrap()
            .unwrap();
        assert!(state["held"].as_object().unwrap().is_empty());
        assert!(state["sent"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("sent-0")));
        assert_eq!(state["pending"]["turns"].as_array().unwrap().len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_refused_stream_connection_is_an_error_instead_of_a_successful_stale_read() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let live = Live::at(&format!("http://{address}"), "fake".into());
        assert!(live
            .follow_for(
                "cnv_live",
                None,
                &mut HashSet::new(),
                &AtomicBool::new(false),
                Duration::from_secs(1),
                |_| {}
            )
            .is_err());
    }

    #[test]
    fn a_live_stream_with_keepalives_returns_within_the_short_read_budget() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let live = Live::at(
            &format!("http://{}", listener.local_addr().unwrap()),
            "fake".into(),
        );
        let workers = std::thread::spawn(move || {
            let mut children = vec![];
            listener.set_nonblocking(true).unwrap();
            let accept_deadline = std::time::Instant::now() + Duration::from_secs(12);
            while children.len() < 2 && std::time::Instant::now() < accept_deadline {
                let mut socket = match listener.accept() {
                    Ok((socket, _)) => socket,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(10));
                        continue;
                    }
                    Err(error) => panic!("{error}"),
                };
                children.push(std::thread::spawn(move || {
                    socket.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                    socket.set_write_timeout(Some(Duration::from_secs(3))).unwrap();
                    let mut request = BufReader::new(socket.try_clone().unwrap());
                    loop {
                        let mut line = String::new();
                        if request.read_line(&mut line).unwrap_or(0) == 0 { return; }
                        if line == "\r\n" { break; }
                    }
                    if write!(socket, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").is_err() { return; }
                    let deadline = std::time::Instant::now() + Duration::from_secs(12);
                    while std::time::Instant::now() < deadline {
                        if socket.write_all(b": keep-alive\n\n").is_err() { break; }
                        std::thread::sleep(Duration::from_millis(20));
                    }
                }));
            }
            for worker in children {
                worker.join().unwrap();
            }
        });
        let dir = std::env::temp_dir().join(format!("yoke-chat-{}", crate::store::new_id()));
        crate::store::write_json(&dir.join("memory/p.live.json"), &serde_json::json!({
            "sent":[],"moments":[],"conversation":{"id":"cnv_live","started_at":"2026-12-13T06:00:00Z","after":null},
            "opening":null,"pending":null
        })).unwrap();
        let history = History(std::cell::Cell::new(0));
        let started = std::time::Instant::now();
        crate::sparkle_chat::read(
            &history,
            &live,
            &dir,
            "p",
            "Project",
            &[],
            "Ana",
            Duration::from_secs(90),
            &|| true,
            &|| false,
        )
        .unwrap();
        assert!(started.elapsed() < Duration::from_secs(8));
        workers.join().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Against Sparkle itself with a test key (`SPARKLE_TEST_KEY`, `spk_test_…`): two made-up
    /// lines, the moments they set off, then the end. Run by hand with `--ignored`.
    #[test]
    #[ignore = "calls api.sparkle.ai with a test key"]
    fn live_round_trip_with_a_test_key() {
        let key = std::env::var("SPARKLE_TEST_KEY").expect("SPARKLE_TEST_KEY");
        assert!(key.starts_with("spk_test_"), "only a test key");
        let live = Live::new(key);
        let opened = live.open("Yoke live client check").unwrap();
        let line = |id: &str, who: &str, at: f64, text: &str| Turn {
            id: id.into(),
            is_final: true,
            speaker: who.to_lowercase(),
            name: who.into(),
            channel: "remote".into(),
            start: at,
            end: at + 4.0,
            text: text.into(),
        };
        live.add(
            &opened.id,
            &[
                line("t1", "Ana", 1.0, "Let's decide: we ship the relay on Monday, and Bo writes the release notes by Friday."),
                line("t2", "Bo", 30.0, "Agreed. I'll write the release notes by Friday."),
            ],
        )
        .unwrap();
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        let s = stop.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(60));
            s.store(true, Ordering::Relaxed);
        });
        let mut moments = Vec::new();
        let mut seen = HashSet::new();
        let stopped = live
            .follow(&opened.id, None, &mut seen, &stop, |e| {
                if let Event::Moment(m) = e {
                    eprintln!("moment {} {:?} turns {:?}", m.kind, m.title, m.turn_ids);
                    moments.push(m);
                }
            })
            .unwrap();
        eprintln!("stream stopped: {stopped:?}");
        live.end(&opened.id).unwrap();
        assert!(!moments.is_empty(), "no moment within 60 s");
        assert!(moments
            .iter()
            .all(|m| m.turn_ids.iter().all(|t| t == "t1" || t == "t2")));
    }
}
