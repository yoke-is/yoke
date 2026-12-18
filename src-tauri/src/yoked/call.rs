//! `yoked call`: the app's path to `yoked` over SSH while the relay link is down. The command
//! hands one sealed frame from stdin to the running `yoked` through a socket only this user can
//! open, and prints the sealed answers, one per line. It exits 3 when no `yoked` is running, so
//! the app can tell that from a failed SSH (255).

use super::frames;
use super::Shared;
use crate::seal::Sender;
use serde_json::Value;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// `yoked call`'s exit when no `yoked` answers on the socket.
pub const NOT_RUNNING: i32 = super::contract::CALL_NOT_RUNNING;
/// Its exit when `yoked` refused the frame (not sealed by the owner's app).
pub const REFUSED: i32 = super::contract::CALL_REFUSED;
/// The largest frame `yoked call` reads.
const MAX_IN: u64 = 2 * frames::MAX_SEALED as u64;

pub fn socket_path(dir: &Path) -> PathBuf {
    dir.join(super::contract::CALL_SOCKET)
}

/// Listen on `dir/call.sock`, mode 0600, replacing a stale one.
pub fn listen(dir: &Path) -> io::Result<UnixListener> {
    let path = socket_path(dir);
    let _ = std::fs::remove_file(&path);
    let l = UnixListener::bind(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    Ok(l)
}

/// Answer each connection on `l`, one at a time on its own thread, for as long as the process.
pub fn serve(l: UnixListener, shared: Arc<Shared>) {
    for conn in l.incoming().flatten() {
        let shared = shared.clone();
        // one-shot: one connection, which ends when its frame is answered.
        std::thread::spawn(move || {
            let _ = answer(conn, &shared);
        });
    }
}

fn answer(mut conn: UnixStream, shared: &Shared) -> io::Result<()> {
    let mut line = String::new();
    BufReader::new((&conn).take(MAX_IN)).read_line(&mut line)?;
    let out = match frames::open(&shared.key, Sender::Host, &shared.room, &line) {
        Err(e) => {
            writeln!(conn, "refused: {e}")?;
            return Ok(());
        }
        Ok(f) => frames_for(shared, &f),
    };
    for f in out {
        for body in frames::seal(&shared.key, Sender::Remote, &shared.room, &f) {
            writeln!(conn, "{body}")?;
        }
    }
    Ok(())
}

/// What a frame over `yoked call` gets: its answer, and after a `hello`, the events since the
/// app's cursor, up to [`frames::MAX_SEALED`] of them in all.
fn frames_for(shared: &Shared, f: &Value) -> Vec<Value> {
    let mut out = shared.answer(f);
    let welcome_ok = out
        .first()
        .is_some_and(|w| w["t"] == "welcome" && w["full_read"] == false);
    if f["t"] == "hello" && welcome_ok {
        let cursor = f["cursor"].as_u64().unwrap_or(0);
        let events = shared.lock().events_after(cursor).unwrap_or_default();
        let mut size = 0;
        for e in events {
            size += e.to_string().len();
            if size > frames::MAX_SEALED {
                break;
            }
            out.push(e);
        }
    }
    out
}

/// The `yoked call` command: stdin's frame to the `yoked` listening in `dir`, its answers to
/// `out`. The exit code.
pub fn client(dir: &Path, input: &mut dyn Read, out: &mut dyn Write) -> i32 {
    let mut frame = String::new();
    if input.take(MAX_IN).read_to_string(&mut frame).is_err() {
        eprintln!("yoked call: can't read the frame on stdin");
        return 1;
    }
    let mut conn = match UnixStream::connect(socket_path(dir)) {
        Ok(c) => c,
        Err(_) => {
            eprintln!("yoked call: this Mac's Yoke server isn't running");
            return NOT_RUNNING;
        }
    };
    let sent =
        writeln!(conn, "{}", frame.trim()).and_then(|()| conn.shutdown(std::net::Shutdown::Write));
    if sent.is_err() {
        eprintln!("yoked call: this Mac's Yoke server isn't running");
        return NOT_RUNNING;
    }
    let mut code = 0;
    for line in BufReader::new(conn).lines() {
        let Ok(line) = line else {
            return 1;
        };
        if let Some(why) = line.strip_prefix("refused: ") {
            eprintln!("yoked call: refused: {why}");
            code = REFUSED;
            continue;
        }
        if writeln!(out, "{line}").is_err() {
            return 1;
        }
    }
    code
}
