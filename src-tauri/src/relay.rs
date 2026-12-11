//! The room relay as the host sees it: its host-only HTTP routes, and the
//! socket loop that keeps a room connected (reconnecting with backoff) and runs
//! the room's own polling while it is.

use crate::room::{Frame, HostRoom, Member, Members, Room, Sous};
use std::collections::VecDeque;
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::Message;

/// Staging until the relay is reviewed for yoke.is; `YOKE_RELAY` overrides.
pub const DEFAULT_RELAY: &str = "https://relay-staging.yoke.is";
const TICK: Duration = Duration::from_secs(4);
const SNAPSHOT_EVERY: Duration = Duration::from_secs(20);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const READ_EVERY: Duration = Duration::from_millis(250);
const PING_EVERY: Duration = Duration::from_secs(20);
/// No frame and no pong for this long: the connection is taken as dead.
const DEAD_AFTER: Duration = Duration::from_secs(60);

pub fn base() -> String {
    std::env::var("YOKE_RELAY").unwrap_or_else(|_| DEFAULT_RELAY.into())
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).build()
}

fn why(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, r) => format!("the relay answered {code} {}", r.status_text()),
        ureq::Error::Transport(t) => format!("couldn't reach the relay ({t})"),
    }
}

/// A new room on the relay: its id and the host token.
pub fn create(base: &str) -> Result<(String, String), String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Made {
        room: String,
        host_token: String,
    }
    let made: Made = agent().post(&format!("{base}/api/rooms")).send_json(serde_json::json!({})).map_err(why)?.into_json().map_err(|e| e.to_string())?;
    Ok((made.room, made.host_token))
}

/// The host-only routes of one room.
pub struct Api {
    url: String,
    token: String,
}

impl Api {
    pub fn new(room: &Room) -> Api {
        Api { url: format!("{}/api/rooms/{}", room.relay, room.room), token: format!("Bearer {}", room.host_token) }
    }

    /// A single-use invite: its id, and its secret for the link's fragment.
    pub fn invite(&self) -> Result<(String, String), String> {
        let r: serde_json::Value = agent().post(&format!("{}/invites", self.url)).set("Authorization", &self.token).send_json(serde_json::json!({})).map_err(why)?.into_json().map_err(|e| e.to_string())?;
        match (r["id"].as_str(), r["secret"].as_str()) {
            (Some(id), Some(secret)) => Ok((id.into(), secret.into())),
            _ => Err("the relay sent no invite".into()),
        }
    }

    /// Withdraw an invite; one already gone is fine.
    pub fn drop_invite(&self, id: &str) -> Result<(), String> {
        match agent().delete(&format!("{}/invites/{id}", self.url)).set("Authorization", &self.token).call() {
            Ok(_) | Err(ureq::Error::Status(404, _)) => Ok(()),
            Err(e) => Err(why(e)),
        }
    }
}

impl Members for Api {
    fn list(&self) -> Result<Vec<Member>, String> {
        #[derive(serde::Deserialize)]
        struct List {
            members: Vec<Member>,
        }
        let r: List = match agent().get(&format!("{}/members", self.url)).set("Authorization", &self.token).call() {
            Ok(r) => r.into_json().map_err(|e| e.to_string())?,
            // The relay no longer has the room: it has no members.
            Err(ureq::Error::Status(404, _)) => return Ok(Vec::new()),
            Err(e) => return Err(why(e)),
        };
        Ok(r.members)
    }
    fn admit(&self, member: &str) -> Result<(), String> {
        agent().post(&format!("{}/members/{member}/admit", self.url)).set("Authorization", &self.token).call().map_err(why).map(drop)
    }
    fn revoke(&self, member: &str) -> Result<(), String> {
        match agent().delete(&format!("{}/members/{member}", self.url)).set("Authorization", &self.token).call() {
            Ok(_) | Err(ureq::Error::Status(404, _)) => Ok(()),
            Err(e) => Err(why(e)),
        }
    }
    fn drop_invite(&self, invite: &str) -> Result<(), String> {
        Api::drop_invite(self, invite)
    }
}

pub fn socket_url(room: &Room) -> String {
    let base = room.relay.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
    format!("{base}/api/rooms/{}/ws", room.room)
}

/// Keep `room` connected until `stop`: reconnect with exponential backoff, and
/// send what arrives on `outbox` (frames the host's own actions produced).
/// Frames not yet sent wait for the next connection. `changed` is called when
/// a guest frame changed the room or the thread, or the room went on or offline.
#[allow(clippy::too_many_arguments)]
pub fn run(room: &Mutex<HostRoom>, sous: &dyn Sous, members: &dyn Members, url: &str, outbox: &Receiver<Frame>, stop: &AtomicBool, online: &AtomicBool, changed: &dyn Fn()) {
    let (mut queue, mut sent) = (VecDeque::new(), VecDeque::new());
    let mut backoff = Duration::from_secs(1);
    while !stop.load(Ordering::Relaxed) {
        let (greeted, r) = session(room, sous, members, url, outbox, stop, online, changed, &mut queue, &mut sent);
        // Sent but not confirmed by a pong: the connection may have eaten them.
        while let Some(f) = sent.pop_back() {
            queue.push_front(f);
        }
        if let Err(e) = r {
            eprintln!("yoke: room connection: {e}");
        }
        if online.swap(false, Ordering::Relaxed) {
            changed();
        }
        // Only a session the relay accepted resets the wait.
        backoff = if greeted { Duration::from_secs(1) } else { (backoff * 2).min(BACKOFF_MAX) };
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

type Socket = tungstenite::WebSocket<MaybeTlsStream<TcpStream>>;

fn connect(url: &str) -> Result<Socket, String> {
    let uri: tungstenite::http::Uri = url.parse().map_err(|e| format!("bad relay address: {e}"))?;
    let host = uri.host().ok_or("bad relay address")?;
    let port = uri.port_u16().unwrap_or(if uri.scheme_str() == Some("wss") { 443 } else { 80 });
    let mut last = String::from("the relay's address didn't resolve");
    let mut tcp = None;
    for addr in (host, port).to_socket_addrs().map_err(|e| e.to_string())? {
        match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last = e.to_string(),
        }
    }
    let tcp = tcp.ok_or(last)?;
    tcp.set_read_timeout(Some(CONNECT_TIMEOUT)).and_then(|()| tcp.set_write_timeout(Some(CONNECT_TIMEOUT))).map_err(|e| e.to_string())?;
    let (mut ws, _) = tungstenite::client_tls(url, tcp).map_err(|e| e.to_string())?;
    let timeout = Some(READ_EVERY);
    match ws.get_mut() {
        MaybeTlsStream::Plain(s) => s.set_read_timeout(timeout),
        MaybeTlsStream::Rustls(s) => s.get_ref().set_read_timeout(timeout),
        _ => Ok(()),
    }
    .map_err(|e| e.to_string())?;
    Ok(ws)
}

/// One connection: whether the relay said hello, and how it ended.
#[allow(clippy::too_many_arguments)]
fn session(
    room: &Mutex<HostRoom>,
    sous: &dyn Sous,
    members: &dyn Members,
    url: &str,
    outbox: &Receiver<Frame>,
    stop: &AtomicBool,
    online: &AtomicBool,
    changed: &dyn Fn(),
    queue: &mut VecDeque<Frame>,
    sent: &mut VecDeque<Frame>,
) -> (bool, Result<(), String>) {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let mut ws = match connect(url) {
        Ok(ws) => ws,
        Err(e) => return (false, Err(e)),
    };
    let auth = lock().auth();
    if let Err(e) = ws.send(Message::text(auth)) {
        return (false, Err(e.to_string()));
    }
    let mut greeted = false;
    // Frames sent before the ping now awaiting its pong; one ping at a time, so
    // a pong always answers the ping that counted them.
    let mut awaiting: Option<usize> = None;
    let (mut ticked, mut snapped, mut heard, mut pinged) = (Instant::now() - TICK, Instant::now() - SNAPSHOT_EVERY, Instant::now(), Instant::now());
    let end = |greeted: bool, r: Result<(), String>| (greeted, r);
    loop {
        if stop.load(Ordering::Relaxed) {
            let _ = ws.close(None);
            return end(greeted, Ok(()));
        }
        if heard.elapsed() >= DEAD_AFTER {
            return end(greeted, Err("no word from the relay; reconnecting".into()));
        }
        queue.extend(outbox.try_iter());
        if greeted && ticked.elapsed() >= TICK {
            let snap = snapped.elapsed() >= SNAPSHOT_EVERY;
            let found = crate::room::gather(sous, snap);
            queue.extend(lock().apply(found));
            ticked = Instant::now();
            if snap {
                snapped = ticked;
            }
        }
        if awaiting.is_none() && pinged.elapsed() >= PING_EVERY {
            pinged = Instant::now();
            awaiting = Some(sent.len());
            if let Err(e) = ws.send(Message::Ping(Vec::new().into())) {
                return end(greeted, Err(e.to_string()));
            }
        }
        match ws.read() {
            Ok(m) => {
                heard = Instant::now();
                match m {
                    Message::Text(t) => match serde_json::from_str::<Frame>(&t) {
                        Ok(f) if f.kind == "hello" => {
                            greeted = true;
                            online.store(true, Ordering::Relaxed);
                            changed();
                        }
                        Ok(f) => {
                            let replies = lock().on_frame(f, sous, members);
                            if !replies.is_empty() {
                                changed();
                            }
                            queue.extend(replies);
                        }
                        Err(e) => eprintln!("yoke: an unreadable relay frame: {e}"),
                    },
                    Message::Pong(_) => {
                        if let Some(n) = awaiting.take() {
                            sent.drain(..n.min(sent.len()));
                        }
                    }
                    Message::Close(_) => return end(greeted, if greeted { Ok(()) } else { Err("the relay refused the room's token".into()) }),
                    _ => {}
                }
            }
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(e) => return end(greeted, Err(e.to_string())),
        }
        while greeted {
            let Some(f) = queue.front() else { break };
            if let Err(e) = ws.send(Message::text(serde_json::to_string(f).expect("serializable"))) {
                return end(greeted, Err(e.to_string()));
            }
            sent.extend(queue.pop_front());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::room::tests::{acks, host_room, sam, send, FakeSous};
    use crate::room::Ack;
    use std::net::TcpListener;
    use std::sync::mpsc;

    /// A relay stand-in on a local socket: checks the auth frame, then plays `frames`.
    fn serve(l: &TcpListener, expect_since: u64, frames: &[Frame], acks_wanted: usize) -> Vec<Frame> {
        let (tcp, _) = l.accept().unwrap();
        let mut ws = tungstenite::accept(tcp).unwrap();
        let auth: serde_json::Value = serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!((auth["type"].as_str(), auth["token"].as_str(), auth["since"].as_u64()), (Some("auth"), Some("host-secret"), Some(expect_since)));
        let hello = serde_json::json!({"v": 1, "type": "hello", "member": "host", "role": "host", "admitted": true, "seq": 99});
        ws.send(Message::text(hello.to_string())).unwrap();
        for f in frames {
            ws.send(Message::text(serde_json::to_string(f).unwrap())).unwrap();
        }
        let mut got = Vec::new();
        while got.iter().filter(|f: &&Frame| f.kind == "ack").count() < acks_wanted {
            if let Ok(Message::Text(t)) = ws.read() {
                got.push(serde_json::from_str(&t).unwrap());
            }
        }
        got
    }

    #[test]
    fn frames_wait_for_a_connection_the_relay_accepted() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let h = host_room(d.path());
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (tx, rx) = mpsc::channel();
        tx.send(Frame { v: 1, kind: "ack".into(), body: Some("queued".into()), ..Frame::default() }).unwrap();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let got = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                // The first socket is dropped before any hello: nothing may be sent on it.
                let (tcp, _) = l.accept().unwrap();
                let mut ws = tungstenite::accept(tcp).unwrap();
                ws.read().unwrap();
                drop(ws);
                let got = serve(&l, 0, &[], 1);
                stop.store(true, Ordering::Relaxed);
                got
            });
            run(&room, &sous, &sam(), &url, &rx, &stop, &online, &|| {});
            relay.join().unwrap()
        });
        assert!(got.iter().any(|f| f.kind == "ack" && f.body.as_deref() == Some("queued")));
    }

    #[test]
    fn after_a_reconnect_the_backlog_is_handled_exactly_once() {
        let d = tempfile::tempdir().unwrap();
        let sous = FakeSous::default();
        let mut h = host_room(d.path());
        h.admit("m1", &sous, &sam()).1.unwrap();
        let frames: Vec<Frame> = (1..=3).map(|n| send(&h, n, "m1", &format!("c{n}"), serde_json::json!({"text": format!("message {n}")}))).collect();
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut room = h.room.clone();
        room.relay = format!("http://{}", l.local_addr().unwrap());
        let url = socket_url(&room);
        let room = Mutex::new(h);
        let (_tx, rx) = mpsc::channel();
        let (stop, online) = (AtomicBool::new(false), AtomicBool::new(false));
        let relay = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                // The first socket drops after two messages; the second one replays
                // the whole backlog, as a relay ignoring `since` would.
                let first = serve(&l, 0, &frames[..2], 2);
                // Acks never confirmed by a pong are sent again, then the new one.
                let second = serve(&l, 2, &frames, 3);
                stop.store(true, Ordering::Relaxed);
                (first, second)
            });
            run(&room, &sous, &sam(), &url, &rx, &stop, &online, &|| {});
            relay.join().unwrap()
        });
        let sent: Vec<String> = sous.sent.borrow().iter().map(|s| s.0.clone()).collect();
        assert_eq!(sent, vec!["message 1", "message 2", "message 3"]);
        let h = room.lock().unwrap();
        assert_eq!(h.room.last_seq, 3);
        assert_eq!(acks(&h, &relay.0).len(), 2);
        let again = acks(&h, &relay.1);
        assert_eq!(&again[..2], &acks(&h, &relay.0)[..]);
        assert!(matches!(&again[2], Ack::Sent { message } if message == "T2"));
    }
}
