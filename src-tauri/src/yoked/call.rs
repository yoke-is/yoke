//! The node's local socket, `~/.yoke/yoked/call.sock` (mode 0600, and only this account's
//! processes are served), and `yoked call`, which carries one exchange over SSH. A connection
//! carries one JSON message per line ([`Message`]). It opens with `connect`; after `attach` the
//! node sends the events the client missed and then each new one as it happens. Each side pings
//! every 15 s and closes a connection silent for 45 s; the node also drops a client that stops
//! reading, once a send to it has waited 45 s. A client that closes its side gets the answers to
//! what it sent, and the events up to now after an `attach`, then the node closes. An agent's start
//! and a message to one are taken only from Yoke's own signed app ([`caller`]), so not from
//! `yoked call`.

use super::contract::{self, Message};
use super::server::Step;
use super::{caller, front, Shared};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const NOT_RUNNING: i32 = contract::CALL_NOT_RUNNING;
/// How long one read waits, so the loop can ping and stream between lines.
const TICK: Duration = Duration::from_millis(50);

#[derive(Clone, Debug)]
pub struct Timing {
    pub ping: Duration,
    pub offline: Duration,
}

impl Default for Timing {
    fn default() -> Timing {
        Timing {
            ping: contract::PING_EVERY,
            offline: contract::OFFLINE_AFTER,
        }
    }
}

pub fn socket_path(dir: &Path) -> PathBuf {
    dir.join(contract::CALL_SOCKET)
}

/// Listen on `dir/call.sock`, mode 0600, replacing a stale one. It is bound beside that path and
/// renamed over it, so the path never goes missing: the app takes a missing socket to mean no node
/// ever ran here, so it would stop warning that this one's agents may still be running, and could
/// take up to a minute to send a waiting Stop again. The name beside it is no longer than the
/// socket's own, since macOS caps a socket path's length.
pub fn listen(dir: &Path) -> io::Result<UnixListener> {
    let fresh = dir.join("call.new");
    let _ = std::fs::remove_file(&fresh);
    let l = UnixListener::bind(&fresh)?;
    std::fs::set_permissions(&fresh, std::fs::Permissions::from_mode(0o600))?;
    std::fs::rename(&fresh, socket_path(dir))?;
    Ok(l)
}

/// Serve each connection on `l` on its own thread, for as long as the process.
pub fn serve(l: UnixListener, shared: Arc<Shared>, timing: Timing) {
    for conn in l.incoming().flatten() {
        let (shared, timing) = (shared.clone(), timing.clone());
        // one-shot: one connection, which ends when either side closes it.
        std::thread::spawn(move || serve_one(conn, &shared, timing));
    }
}

/// Serve `conn` until either side closes it, or close it at once when it isn't the person's.
pub(super) fn serve_one(conn: UnixStream, shared: &Arc<Shared>, timing: Timing) {
    // An agent runs as this account too: it reaches the node only through its own
    // connection, never this one, so it can't start agents or resume after a Stop.
    if same_account(&conn) && !from_an_agent(&conn, shared) {
        let number = front::opened(shared);
        let _ = Connection::new(conn, number, shared, timing).and_then(|c| c.run());
        front::closed(shared, number);
    }
}

/// Whether the process at the other end runs as this account. macOS says who it is.
#[cfg(target_os = "macos")]
fn same_account(conn: &UnixStream) -> bool {
    use std::os::fd::AsRawFd;
    let (mut uid, mut gid) = (0, 0);
    // SAFETY: getpeereid writes two integers for a socket descriptor this stream owns.
    let ok = unsafe { libc::getpeereid(conn.as_raw_fd(), &mut uid, &mut gid) } == 0;
    // SAFETY: getuid has no preconditions.
    ok && uid == unsafe { libc::getuid() }
}

/// Whether the process at the other end was started for an agent, is in the session or process
/// tree of an agent this node runs, or is one of Apple's own programs, which hide whether they
/// were and never speak for Yoke. One that can't be told is treated as an agent's.
fn from_an_agent(conn: &UnixStream, shared: &Shared) -> bool {
    let Some(pid) = peer_pid(conn) else {
        return true;
    };
    if apples_own(pid) {
        return true;
    }
    let mut roots: Vec<i32> = shared
        .lock()
        .agents
        .running()
        .iter()
        .filter_map(|a| a.pid)
        .collect();
    roots.extend(shared.front().pids());
    super::tree::in_any(pid, &roots)
}

/// Whether `pid` is one of Apple's own programs (a platform binary), or can't be told.
#[cfg(target_os = "macos")]
fn apples_own(pid: i32) -> bool {
    const CS_PLATFORM_BINARY: u32 = 0x0400_0000;
    signing_flags(pid).is_none_or(|f| f & CS_PLATFORM_BINARY != 0)
}

/// The kernel's code signing flags of `pid`. None when they can't be read.
#[cfg(target_os = "macos")]
pub(super) fn signing_flags(pid: i32) -> Option<u32> {
    const CS_OPS_STATUS: libc::c_uint = 0;
    let mut flags = [0u8; 4];
    csops(pid, CS_OPS_STATUS, &mut flags).ok()?;
    Some(u32::from_ne_bytes(flags))
}

/// Fill `out` with what the kernel says for `op` about `pid`'s code signature.
#[cfg(target_os = "macos")]
pub(super) fn csops(pid: i32, op: libc::c_uint, out: &mut [u8]) -> io::Result<()> {
    extern "C" {
        fn csops(
            pid: libc::pid_t,
            ops: libc::c_uint,
            useraddr: *mut libc::c_void,
            usersize: libc::size_t,
        ) -> libc::c_int;
    }
    // SAFETY: csops writes at most `out.len()` bytes into `out`.
    if unsafe { csops(pid, op, out.as_mut_ptr().cast(), out.len()) } == 0 {
        return Ok(());
    }
    Err(io::Error::last_os_error())
}

/// Elsewhere every process's environment can be read.
#[cfg(not(target_os = "macos"))]
fn apples_own(_: i32) -> bool {
    false
}

#[cfg(target_os = "macos")]
fn peer_pid(conn: &UnixStream) -> Option<i32> {
    use std::os::fd::AsRawFd;
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    // SAFETY: LOCAL_PEERPID writes one pid_t into `pid`, whose size `len` gives.
    let r = unsafe {
        libc::getsockopt(
            conn.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    (r == 0 && pid > 0).then_some(pid)
}

#[cfg(not(target_os = "macos"))]
fn peer_pid(conn: &UnixStream) -> Option<i32> {
    use std::os::fd::AsRawFd;
    // SAFETY: a zeroed ucred is valid plain data; SO_PEERCRED writes at most its size.
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let r = unsafe {
        libc::getsockopt(
            conn.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    (r == 0 && cred.pid > 0).then_some(cred.pid)
}

/// Elsewhere the socket's 0600 mode is the check.
#[cfg(not(target_os = "macos"))]
fn same_account(_: &UnixStream) -> bool {
    true
}

struct Connection<'a> {
    /// Its number among the node's connections: the front-line sessions it starts end with it.
    number: u64,
    out: UnixStream,
    input: BufReader<UnixStream>,
    shared: &'a Arc<Shared>,
    timing: Timing,
    /// The version `connect` settled on; nothing else is taken before it.
    version: Option<u64>,
    /// After `attach`: the last event sent.
    attached: Option<u64>,
    /// Responses of requests running on their own threads, and the parts of them that come first.
    done_tx: mpsc::Sender<Message>,
    done_rx: mpsc::Receiver<Message>,
    running: usize,
}

impl<'a> Connection<'a> {
    fn new(
        conn: UnixStream,
        number: u64,
        shared: &'a Arc<Shared>,
        timing: Timing,
    ) -> io::Result<Self> {
        conn.set_read_timeout(Some(TICK))?;
        // A client that stops reading fills the socket's buffer and blocks a send; after this
        // long the send fails and the connection is dropped, as a silent one is.
        conn.set_write_timeout(Some(timing.offline))?;
        let (done_tx, done_rx) = mpsc::channel();
        Ok(Connection {
            number,
            out: conn.try_clone()?,
            input: BufReader::new(conn),
            shared,
            timing,
            version: None,
            attached: None,
            done_tx,
            done_rx,
            running: 0,
        })
    }

    fn send(&mut self, m: &Message) -> io::Result<()> {
        write_line(&mut self.out, m)
    }

    fn run(mut self) -> io::Result<()> {
        let mut line = Vec::new();
        let mut heard = Instant::now();
        let mut pinged = Instant::now();
        let mut open = true;
        loop {
            if open {
                // Never more than one byte past the limit, newline aside, whatever the peer sends.
                let room = (contract::MAX_LINE + 2).saturating_sub(line.len()) as u64;
                let read = (&mut self.input).take(room).read_until(b'\n', &mut line);
                // Checked before a line is handled, whole or not: the newline doesn't count.
                if line.strip_suffix(b"\n").unwrap_or(&line).len() > contract::MAX_LINE {
                    let why = "A line was over the 1 MiB the node reads; closing.";
                    return self.send(&Message::error("-", why));
                }
                match read {
                    Ok(0) => {
                        open = false;
                        // Now, not once its requests are answered: one may be such a session's
                        // start or message.
                        front::closed(self.shared, self.number);
                    }
                    Ok(_) if line.ends_with(b"\n") => {
                        heard = Instant::now();
                        let text = String::from_utf8_lossy(&line).trim().to_string();
                        line.clear();
                        if !text.is_empty() {
                            self.take(&text)?;
                        }
                    }
                    Ok(_) => {}
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                        ) => {}
                    Err(e) => return Err(e),
                }
                if heard.elapsed() >= self.timing.offline {
                    return Ok(());
                }
            }
            while let Ok(m) = self.done_rx.try_recv() {
                if matches!(m, Message::Response { .. }) {
                    self.running -= 1;
                }
                self.send(&m)?;
            }
            self.stream()?;
            if !open {
                if self.running == 0 {
                    return Ok(());
                }
                std::thread::sleep(TICK);
            }
            if pinged.elapsed() >= self.timing.ping {
                pinged = Instant::now();
                self.send(&Message::Ping)?;
            }
        }
    }

    /// Send the events after the last one sent, once attached.
    fn stream(&mut self) -> io::Result<()> {
        let Some(from) = self.attached else {
            return Ok(());
        };
        if self.shared.lock().last() <= from {
            return Ok(());
        }
        let events = self.shared.lock().events_after(from)?;
        for e in &events {
            self.send(e)?;
            if let Message::Event { seq, .. } = e {
                self.attached = Some(*seq);
            }
        }
        Ok(())
    }

    fn take(&mut self, text: &str) -> io::Result<()> {
        let (id, method, params) = match Message::parse(text) {
            Ok(Message::Request { id, method, params }) => (id, method, params),
            Ok(_) => return Ok(()),
            Err(e) => return self.send(&Message::error("-", &e)),
        };
        if method == "connect" {
            let (r, v) = self.shared.lock().connect(&id, &params);
            self.version = v;
            return self.send(&r);
        }
        if self.version.is_none() {
            return self.send(&Message::error(&id, "Send connect first."));
        }
        if caller::ONLY.contains(&method.as_str()) && !(self.shared.may_start)(&self.out) {
            return self.send(&Message::error(&id, caller::REFUSED));
        }
        if front::METHODS.contains(&method.as_str()) {
            self.running += 1;
            let (shared, number, tx) = (self.shared.clone(), self.number, self.done_tx.clone());
            // one-shot: runs one request, then ends.
            std::thread::spawn(move || front::run(&shared, number, &id, &method, params, &tx));
            return Ok(());
        }
        let step = self.shared.lock().handle(&id, &method, &params);
        match step {
            Ok(Step::Wait { id }) => {
                // Taken under the lock, so a request that ends meanwhile is answered now.
                match self.shared.lock().wait(&id, self.done_tx.clone()) {
                    Some(m) => self.send(&m),
                    None => {
                        self.running += 1;
                        Ok(())
                    }
                }
            }
            Err(e) => self.send(&Message::error(
                &id,
                &format!("This Mac's Yoke node couldn't write its files: {e}"),
            )),
            Ok(Step::Reply(m)) => self.send(&m),
            Ok(Step::Attach {
                response,
                unsettled,
                from,
            }) => {
                self.send(&response)?;
                for e in &unsettled {
                    self.send(e)?;
                }
                self.attached = Some(from);
                self.stream()
            }
            Ok(Step::Run { id, method, params }) => {
                self.running += 1;
                let (shared, tx) = (self.shared.clone(), self.done_tx.clone());
                // one-shot: runs one request, then ends.
                std::thread::spawn(move || {
                    let (state, text) = super::run(&shared, &id, &method, &params);
                    let end = shared.lock().finish(&id, state, text);
                    let _ = tx.send(end.unwrap_or_else(|e| {
                        let mut m = Message::error(&id, &e.to_string());
                        if let Message::Response { body, .. } = &mut m {
                            body.insert("state".into(), "unknown".into());
                        }
                        m
                    }));
                });
                Ok(())
            }
        }
    }
}

/// `m` and its newline in one `write_all`, so no write ever leaves half a line between two.
fn write_line(w: &mut dyn Write, m: &Message) -> io::Result<()> {
    let mut line = m.to_line();
    line.push('\n');
    w.write_all(line.as_bytes())
}

/// The `yoked call` command: `input`'s lines to the node listening in `dir`, its lines to `out`,
/// until it closes. The exit code.
pub fn client(dir: &Path, input: &mut dyn Read, out: &mut dyn Write) -> i32 {
    let mut sent = Vec::new();
    if input.read_to_end(&mut sent).is_err() {
        eprintln!("yoked call: can't read stdin");
        return 1;
    }
    let Ok(mut conn) = UnixStream::connect(socket_path(dir)) else {
        eprintln!("yoked call: this Mac's Yoke node isn't running");
        return NOT_RUNNING;
    };
    if !sent.ends_with(b"\n") {
        sent.push(b'\n');
    }
    if conn
        .write_all(&sent)
        .and_then(|()| conn.shutdown(std::net::Shutdown::Write))
        .is_err()
    {
        eprintln!("yoked call: this Mac's Yoke node isn't running");
        return NOT_RUNNING;
    }
    for line in BufReader::new(conn).lines() {
        let Ok(line) = line else {
            return 1;
        };
        if Message::parse(&line).is_ok_and(|m| m == Message::Ping) {
            continue;
        }
        if writeln!(out, "{line}").is_err() {
            return 1;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// Records each `write` call it gets.
    #[derive(Default)]
    struct Writes(Vec<Vec<u8>>);

    impl Write for Writes {
        fn write(&mut self, b: &[u8]) -> io::Result<usize> {
            self.0.push(b.to_vec());
            Ok(b.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// The app's follower reads a missing socket as no node ever having run here, and stops
    /// looking for one to come back and take a waiting Stop.
    #[test]
    fn a_node_starting_again_never_leaves_its_socket_missing() {
        use std::os::unix::fs::MetadataExt;
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Barrier;
        let d = tempfile::tempdir().unwrap();
        let old = listen(d.path()).unwrap();
        let path = socket_path(d.path());
        drop(old);
        let (done, looking) = (AtomicBool::new(false), Barrier::new(2));
        let (looks, missing) = std::thread::scope(|s| {
            let watch = s.spawn(|| {
                let (mut looks, mut missing) = (0, 0);
                looking.wait();
                while !done.load(Ordering::Relaxed) {
                    looks += 1;
                    missing += usize::from(!path.exists());
                }
                (looks, missing)
            });
            looking.wait();
            // Unwrapped once the watch is told to end, or a failure here would leave it running.
            let starts: Vec<_> = (0..500).map(|_| listen(d.path()).map(drop)).collect();
            done.store(true, Ordering::Relaxed);
            starts.into_iter().for_each(|s| s.unwrap());
            watch.join().unwrap()
        });
        assert!(looks > 100, "the watch looked only {looks} times");
        assert_eq!(missing, 0);
        // The last one is what a client reaches, its mode set, with nothing left beside it.
        let l = listen(d.path()).unwrap();
        let now = std::fs::metadata(&path).unwrap();
        assert_eq!(now.mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_dir(d.path()).unwrap().count(), 1);
        UnixStream::connect(&path).unwrap();
        l.accept().unwrap();
    }

    #[test]
    fn a_line_goes_out_in_one_write() {
        let mut w = Writes::default();
        let m = Message::ok("r1", json!({"text": "x".repeat(10_000)}));
        write_line(&mut w, &m).unwrap();
        assert_eq!(w.0.len(), 1, "the line took {} writes", w.0.len());
        assert_eq!(w.0[0], format!("{}\n", m.to_line()).into_bytes());
    }
}
