//! Sparkle's live conversation API: open a conversation, add a chat's turns as they happen,
//! and follow the moments Sparkle finds in them over that conversation's own event stream
//! (`GET /conversations/{id}/stream`). The organization-wide stream serves test keys only,
//! so a person's live key reads each conversation's stream instead.
//!
//! A live conversation ends by itself after an hour with no turn; the stream then says
//! `conversation.ended`, and the next turn belongs in a new conversation.

use crate::sparkle::{conversation_id, why, RawMoment, Turn};
use serde::Deserialize;
use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read};
use std::time::Duration;

const BASE: &str = "https://api.sparkle.ai/public/v1";
/// Most turns Sparkle takes in one request.
pub const MAX_TURNS_PER_ADD: usize = 500;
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
        reason: Option<String>,
    },
    /// Sparkle no longer has some events after the point asked for; what it still has follows.
    Reset,
}

/// How a stream stopped.
#[derive(Debug, Clone, PartialEq)]
pub enum Stopped {
    /// `conversation.ended` arrived.
    Ended,
    /// The connection closed, went silent or ran out of time; continue from `last` (the last
    /// event id seen).
    Dropped { last: Option<String> },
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

    pub(crate) fn at(base: &str, key: String) -> Live {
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

    fn post(&self, path: &str, body: serde_json::Value) -> Result<ureq::Response, String> {
        let r = self
            .agent
            .post(&format!("{}{path}", self.base))
            .set("X-API-Key", &self.key)
            .set("Idempotency-Key", &crate::store::new_id())
            .send_json(body)
            .map_err(why)?;
        success(r)
    }

    /// Open a live conversation for `title`, looking for the moment types Yoke shows.
    /// Not safe to repeat after a timeout: Sparkle may have opened one, and a second is another.
    pub fn open(&self, title: &str) -> Result<Opened, String> {
        self.open_for(title, &crate::sparkle::moment_types())
    }

    /// A Library item's conversation only needs the memory classifier, without naming the item.
    pub(crate) fn open_library(&self) -> Result<Opened, String> {
        self.open_for("Library item", &["memory"])
    }

    fn open_for(&self, title: &str, moment_types: &[&str]) -> Result<Opened, String> {
        let body = serde_json::json!({ "title": title, "medium": "chat", "moment_types": moment_types, "metadata": { "source": "yoke" } });
        let v: serde_json::Value = self
            .post("/conversations", body)?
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
        checked(id)?;
        for batch in turns.chunks(MAX_TURNS_PER_ADD) {
            self.post(
                &format!("/conversations/{id}/turns"),
                serde_json::json!({ "turns": batch }),
            )?;
        }
        Ok(())
    }

    /// End conversation `id` now; Sparkle sends its last moments, then `conversation.ended`.
    pub fn end(&self, id: &str) -> Result<(), String> {
        checked(id)?;
        self.post(&format!("/conversations/{id}/end"), serde_json::json!({}))?;
        Ok(())
    }

    /// Follow conversation `id`'s stream from after event `after` (from the start when None),
    /// handing each new event to `on`. Events whose id is in `seen` are skipped, since Sparkle
    /// may send one twice. It stops after `wait` at the latest, as a drop.
    pub fn follow(
        &self,
        id: &str,
        after: Option<&str>,
        seen: &mut HashSet<String>,
        wait: Duration,
        mut on: impl FnMut(Event),
    ) -> Result<Stopped, String> {
        checked(id)?;
        let mut req = self
            .stream_agent
            .get(&format!("{}/conversations/{id}/stream", self.base))
            .set("X-API-Key", &self.key)
            .set("Accept", "text/event-stream")
            .timeout(wait);
        if let Some(a) = after {
            req = req.set("Last-Event-ID", a);
        }
        let r = success(req.call().map_err(why)?)?;
        if !r.content_type().eq_ignore_ascii_case("text/event-stream") {
            return Err("Sparkle sent something unexpected (not an event stream).".into());
        }
        let reader = BufReader::new(r.into_reader());
        let mut last = after.map(String::from);
        let mut frames = Frames::new(reader);
        loop {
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
            if body.kind == "stream.reset" {
                // This is a stream notice, not a conversation event with a JSON id.
                on(Event::Reset);
                continue;
            }
            let Some(event_id) = body.id else { continue };
            if seen.contains(&event_id) {
                continue;
            }
            match body.kind.as_str() {
                "moment.detected" => {
                    // One that can't be read is skipped, unmarked: only a replay from before it brings it again.
                    let Ok(m) = serde_json::from_value::<RawMoment>(body.data) else {
                        continue;
                    };
                    seen.insert(event_id);
                    on(Event::Moment(m));
                }
                "conversation.ended" => {
                    let reason = body
                        .data
                        .get("reason")
                        .and_then(|r| r.as_str())
                        .map(str::to_owned);
                    seen.insert(event_id);
                    on(Event::Ended { reason });
                    return Ok(Stopped::Ended);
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
    id: Option<String>,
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

/// Reads frames off a stream. Each item is a frame, or None for a line that didn't end one,
/// or the read error that ended the stream.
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
                let (code, kind, out) = answer(&req);
                seen.lock().unwrap().push(req);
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
    /// Longer than any test stream takes.
    const LONG: Duration = Duration::from_secs(10);

    fn turn(i: usize) -> Turn {
        Turn {
            id: format!("m{i}"),
            is_final: true,
            speaker: "ana".into(),
            name: "Ana".into(),
            channel: "remote",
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
            .follow("cnv_1", after, seen, LONG, |e| got.push(e))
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
        assert_eq!(body["medium"], "chat");
        assert_eq!(body["metadata"]["source"], "yoke");
        assert_eq!(
            body["moment_types"],
            serde_json::json!([
                "decision",
                "request.do",
                "work_item",
                "next_steps",
                "memory",
                "coding_rule",
                "gotcha",
                "lesson_learned",
                "preference",
                "human_correction",
                "approval_needed",
                "risky_action_flagged",
                "unverified_claim",
                "blocker",
                "bug_report",
                "feature_request"
            ])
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
    fn a_library_conversation_asks_only_for_memories_without_item_details() {
        let (live, log) = fake(|_| {
            (
                201,
                JSON,
                r#"{"conversation":{"id":"cnv_1","started_at":"t"}}"#.into(),
            )
        });
        assert_eq!(live.open_library().unwrap().id, "cnv_1");
        let calls = log.lock().unwrap();
        assert_eq!(calls[0].line, "POST /conversations HTTP/1.1");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&calls[0].body).unwrap(),
            serde_json::json!({
                "title": "Library item",
                "medium": "chat",
                "moment_types": ["memory"],
                "metadata": { "source": "yoke" }
            }),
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
        assert_eq!(
            err,
            "Sparkle refused this Memory allowance. Check your credits and try again."
        );
        assert!(!err.contains("spk_"));
    }

    #[test]
    fn a_closed_conversation_is_distinguished_from_other_conflicts() {
        for (code, expected) in [
            (
                "conflict.conversation_ended",
                "Sparkle closed this conversation.",
            ),
            ("conflict.idempotency_key_conflict", "Sparkle answered 409."),
        ] {
            let (live, _) = fake(move |_| {
                (
                    409,
                    JSON,
                    serde_json::json!({"code": code, "detail": "private"}).to_string(),
                )
            });
            assert_eq!(live.add("cnv_1", &[turn(0)]), Err(expected.into()));
        }
    }

    #[test]
    fn library_receives_a_conversation_end_without_a_reason() {
        let (live, _) = fake(|_| {
            (
                200,
                SSE,
                "id: evt_end\ndata: {\"id\":\"evt_end\",\"type\":\"conversation.ended\",\"data\":{}}\n\n"
                    .into(),
            )
        });
        let (events, stopped) = follow_all(&live, None, &mut HashSet::new());
        assert_eq!(stopped, Stopped::Ended);
        assert!(matches!(events.as_slice(), [Event::Ended { reason: None }]));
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
        assert!(matches!(&got[1], Event::Ended { reason } if reason.as_deref() == Some("idle")));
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
            "id: evt_r\nevent: stream.reset\ndata: {{\"type\":\"stream.reset\"}}\n\nid: evt_1\ndata: {}\n\nid: evt_3\ndata: {}\n\n",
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
    fn a_stream_that_stays_open_is_left_once_its_time_is_up_with_what_came() {
        use std::io::Write;
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", server.local_addr().unwrap());
        let frame = format!(
            "id: evt_1\ndata: {}\n\n",
            moment_event("evt_1", "mom_1", "m1")
        );
        std::thread::spawn(move || {
            let (mut c, _) = server.accept().unwrap();
            let mut head = [0u8; 1024];
            let _ = std::io::Read::read(&mut c, &mut head);
            let _ = write!(
                c,
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n{frame}"
            );
            // Then nothing, and the connection stays open.
            std::thread::sleep(Duration::from_secs(30));
        });
        let live = Live::at(&base, "spk_test_fake".into());
        let started = std::time::Instant::now();
        let mut got = Vec::new();
        let stopped = live
            .follow(
                "cnv_1",
                None,
                &mut HashSet::new(),
                Duration::from_millis(800),
                |e| got.push(e),
            )
            .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );
        assert_eq!(
            stopped,
            Stopped::Dropped {
                last: Some("evt_1".into())
            }
        );
        assert!(matches!(&got[..], [Event::Moment(m)] if m.id == "mom_1"));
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
        assert!(live.follow("cnv_1", None, &mut seen, LONG, |_| {}).is_err());
        let (live, _) = fake(|_| (200, JSON, "{}".into()));
        assert!(
            live.follow("cnv_1", None, &mut seen, LONG, |_| {}).is_err(),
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
        let r = live.follow("cnv_1", None, &mut HashSet::new(), LONG, |_| {});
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
            channel: "remote",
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
        let mut moments = Vec::new();
        let mut seen = HashSet::new();
        let stopped = live
            .follow(&opened.id, None, &mut seen, Duration::from_secs(60), |e| {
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
