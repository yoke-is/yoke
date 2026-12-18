//! The files agents leave under `~/.yoke/`: replies in `replies/`, requests in
//! `outbox/<project>/`. The same names and moves the app's SSH scripts use (`POLL_SCRIPT`,
//! `OUTBOX_POLL_SCRIPT` and their acks in `bridge.rs`), so agents change nothing.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    /// `reply` or `outbox`.
    pub kind: &'static str,
    /// The outbox's project id; none for a reply.
    pub project: Option<String>,
    pub name: String,
    pub path: PathBuf,
}

impl Found {
    /// What tells two files apart in the log.
    pub fn key(&self) -> String {
        key(self.kind, self.project.as_deref(), &self.name)
    }
}

pub fn key(kind: &str, project: Option<&str>, name: &str) -> String {
    format!("{kind}/{}/{name}", project.unwrap_or(""))
}

fn md_files(dir: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut v: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| n.ends_with(".md") && !n.starts_with('.'))
        .collect();
    v.sort();
    v
}

/// Projects with an outbox folder. A name that isn't a plain id is skipped.
fn projects(yoke: &Path) -> Vec<String> {
    let Ok(rd) = fs::read_dir(yoke.join("outbox")) else {
        return Vec::new();
    };
    let mut v: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|n| super::contract::valid_id(n))
        .collect();
    v.sort();
    v
}

/// Every reply file, and every outbox request, each claimed first (moved into `claimed/`) so
/// what is read is what the ack moves, even if the agent writes the same name again.
pub fn scan(yoke: &Path) -> io::Result<Vec<Found>> {
    let replies = yoke.join("replies");
    let mut out: Vec<Found> = md_files(&replies)
        .into_iter()
        .map(|name| Found {
            kind: "reply",
            project: None,
            path: replies.join(&name),
            name,
        })
        .collect();
    for p in projects(yoke) {
        let dir = yoke.join("outbox").join(&p);
        let claimed = dir.join("claimed");
        let fresh = md_files(&dir);
        if !fresh.is_empty() {
            fs::create_dir_all(&claimed)?;
        }
        for name in fresh {
            if !claimed.join(&name).exists() {
                fs::rename(dir.join(&name), claimed.join(&name))?;
            }
        }
        out.extend(md_files(&claimed).into_iter().map(|name| Found {
            kind: "outbox",
            project: Some(p.clone()),
            path: claimed.join(&name),
            name,
        }));
    }
    Ok(out)
}

/// Move an acknowledged file where the app's acks put it: `replies/shown/`, `outbox/<p>/sent/`.
/// One already gone (moved by the app's own scripts) is fine.
pub fn settle(yoke: &Path, kind: &str, project: Option<&str>, name: &str) -> io::Result<()> {
    let (from, to) = match (kind, project) {
        ("reply", _) => (yoke.join("replies"), yoke.join("replies/shown")),
        ("outbox", Some(p)) => {
            let d = yoke.join("outbox").join(p);
            (d.join("claimed"), d.join("sent"))
        }
        _ => return Ok(()),
    };
    if !from.join(name).exists() {
        return Ok(());
    }
    fs::create_dir_all(&to)?;
    fs::rename(from.join(name), to.join(name))?;
    if kind == "outbox" {
        let _ = fs::remove_file(to.join(format!("{name}.msg")));
    }
    Ok(())
}

/// The folders whose new entries mean another scan.
pub fn folders(yoke: &Path) -> Vec<PathBuf> {
    let mut v = vec![
        yoke.to_path_buf(),
        yoke.join("replies"),
        yoke.join("outbox"),
    ];
    v.extend(
        projects(yoke)
            .into_iter()
            .map(|p| yoke.join("outbox").join(p)),
    );
    v
}

/// Changes to a set of folders, registered when made: anything written into one after that
/// ends the next [`Watcher::wait`] early. kqueue on macOS; elsewhere, a short sleep.
pub struct Watcher {
    #[cfg(target_os = "macos")]
    kq: i32,
    #[cfg(target_os = "macos")]
    fds: Vec<i32>,
}

#[cfg(target_os = "macos")]
impl Watcher {
    pub fn new(dirs: &[PathBuf]) -> Watcher {
        use std::os::unix::ffi::OsStrExt;
        // SAFETY: plain syscalls on descriptors this value owns and closes in Drop.
        unsafe {
            let kq = libc::kqueue();
            let mut fds = Vec::new();
            for d in dirs {
                let Ok(c) = std::ffi::CString::new(d.as_os_str().as_bytes()) else {
                    continue;
                };
                let fd = libc::open(c.as_ptr(), libc::O_EVTONLY);
                if fd < 0 {
                    continue;
                }
                let ev = libc::kevent {
                    ident: fd as usize,
                    filter: libc::EVFILT_VNODE,
                    flags: libc::EV_ADD | libc::EV_CLEAR,
                    fflags: libc::NOTE_WRITE,
                    data: 0,
                    udata: std::ptr::null_mut(),
                };
                if kq >= 0 {
                    libc::kevent(kq, &ev, 1, std::ptr::null_mut(), 0, std::ptr::null());
                }
                fds.push(fd);
            }
            Watcher { kq, fds }
        }
    }

    pub fn wait(&self, timeout: Duration) {
        if self.kq < 0 {
            std::thread::sleep(timeout.min(Duration::from_millis(250)));
            return;
        }
        let ts = libc::timespec {
            tv_sec: timeout.as_secs() as libc::time_t,
            tv_nsec: timeout.subsec_nanos() as libc::c_long,
        };
        // SAFETY: one out-event into a stack value.
        unsafe {
            let mut out: libc::kevent = std::mem::zeroed();
            libc::kevent(self.kq, std::ptr::null(), 0, &mut out, 1, &ts);
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for Watcher {
    fn drop(&mut self) {
        // SAFETY: closing descriptors opened in `new`.
        unsafe {
            for fd in &self.fds {
                libc::close(*fd);
            }
            if self.kq >= 0 {
                libc::close(self.kq);
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
impl Watcher {
    pub fn new(_: &[PathBuf]) -> Watcher {
        Watcher {}
    }

    pub fn wait(&self, timeout: Duration) {
        std::thread::sleep(timeout.min(Duration::from_millis(250)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outbox_files_are_claimed_once_and_settle_where_the_scripts_put_them() {
        let d = tempfile::tempdir().unwrap();
        let y = d.path();
        fs::create_dir_all(y.join("outbox/p1")).unwrap();
        fs::create_dir_all(y.join("replies")).unwrap();
        fs::write(y.join("outbox/p1/a.md"), "ask").unwrap();
        fs::write(y.join("outbox/p1/agent.tmp.x"), "half").unwrap();
        fs::write(y.join("replies/m1.md"), "hi").unwrap();
        let found = scan(y).unwrap();
        assert_eq!(found.len(), 2);
        assert!(y.join("outbox/p1/claimed/a.md").exists());
        assert!(y.join("outbox/p1/agent.tmp.x").exists());
        // A second scan sees the same claimed file, not a second copy.
        assert_eq!(scan(y).unwrap(), found);
        settle(y, "outbox", Some("p1"), "a.md").unwrap();
        settle(y, "reply", None, "m1.md").unwrap();
        assert!(y.join("outbox/p1/sent/a.md").exists());
        assert!(y.join("replies/shown/m1.md").exists());
        assert!(scan(y).unwrap().is_empty());
    }
}
