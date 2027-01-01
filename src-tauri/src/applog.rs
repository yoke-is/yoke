//! The log file: every line the app logs (stderr, through `report::record`) also goes to
//! ~/Library/Logs/is.yoke.app/yoke.log (see [`dir`] for a dev build's), with secrets removed before it reaches the disk. The file rolls
//! over to yoke.1.log at `MAX_BYTES`. At launch the previous run's last lines go back into the ring, so
//! a report sent after a crash or a restart still carries them. A panic is written as it happens,
//! not left to the stderr tee, which may not get to it before the process ends.

use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub const MAX_BYTES: u64 = 2 * 1024 * 1024;
/// How many of the previous run's lines go back into the ring.
const CARRY_LINES: usize = 150;

pub struct LogFile {
    path: PathBuf,
    home: Option<String>,
    out: Mutex<Option<(File, u64)>>,
}

impl LogFile {
    /// Open (creating) `dir/yoke.log` for appending, rolling it over first when it is already full.
    pub fn open(dir: &Path, home: Option<String>) -> std::io::Result<LogFile> {
        std::fs::create_dir_all(dir)?;
        let log = LogFile {
            path: dir.join("yoke.log"),
            home,
            out: Mutex::new(None),
        };
        let size = std::fs::metadata(&log.path).map(|m| m.len()).unwrap_or(0);
        *log.out.lock().unwrap() = Some(if size >= MAX_BYTES {
            log.roll()?
        } else {
            (log.append()?, size)
        });
        Ok(log)
    }

    fn append(&self) -> std::io::Result<File> {
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
    }

    fn roll(&self) -> std::io::Result<(File, u64)> {
        std::fs::rename(&self.path, self.path.with_file_name("yoke.1.log"))?;
        Ok((self.append()?, 0))
    }

    /// The last `n` lines the file holds, read from its end.
    pub fn tail(&self, n: usize) -> Vec<String> {
        let Ok(mut f) = File::open(&self.path) else {
            return Vec::new();
        };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        let mut buf = Vec::new();
        let _ = f
            .seek(SeekFrom::Start(len.saturating_sub(n as u64 * 400)))
            .and_then(|_| f.read_to_end(&mut buf));
        let text = String::from_utf8_lossy(&buf);
        let lines: Vec<&str> = text.lines().collect();
        // A read that starts mid-file starts mid-line: drop that first part.
        let skip = usize::from(len > buf.len() as u64);
        lines[skip.min(lines.len())..]
            .iter()
            .rev()
            .take(n)
            .rev()
            .map(|l| l.to_string())
            .collect()
    }

    /// Write one line, timestamped and with secrets removed. `wait`: false gives up rather than block
    /// (the panic hook may run while this thread holds the lock).
    pub fn write(&self, line: &str, wait: bool) {
        let mut guard = match (wait, self.out.try_lock()) {
            (_, Ok(g)) => g,
            (true, Err(_)) => self.out.lock().unwrap_or_else(|e| e.into_inner()),
            (false, Err(_)) => return,
        };
        let Some((file, size)) = guard.as_mut() else {
            return;
        };
        let text = format!(
            "{} {}\n",
            stamp(),
            crate::report::redact(line, self.home.as_deref())
        );
        if file.write_all(text.as_bytes()).is_err() {
            return;
        }
        *size += text.len() as u64;
        if *size >= MAX_BYTES {
            *guard = self.roll().ok();
        }
    }
}

/// Local time to the second with its UTC offset, e.g. "2026-12-11 21:50:07 +0800".
fn stamp() -> String {
    // SAFETY: localtime_r and strftime fill buffers this function owns, of the sizes given.
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        let mut buf = [0u8; 32];
        let n = libc::strftime(
            buf.as_mut_ptr().cast(),
            buf.len(),
            c"%Y-%m-%d %H:%M:%S %z".as_ptr(),
            &tm,
        );
        String::from_utf8_lossy(&buf[..n]).into_owned()
    }
}

static LOG: OnceLock<LogFile> = OnceLock::new();

/// Where this build's logs go: the installed app's `~/Library/Logs/is.yoke.app`; a dev build's
/// `is.yoke.app.dev` beside it; with `YOKE_DATA_DIR` set, `logs` in that folder. So a second
/// copy never writes into, rolls over, or reports the installed app's log.
pub fn dir() -> PathBuf {
    dir_for(
        std::env::var_os("YOKE_DATA_DIR"),
        tauri::is_dev(),
        &crate::store::home(),
    )
}

fn dir_for(chosen: Option<std::ffi::OsString>, dev: bool, home: &Path) -> PathBuf {
    match chosen.filter(|d| !d.is_empty()) {
        Some(d) => PathBuf::from(d).join("logs"),
        None if dev => home.join("Library/Logs/is.yoke.app.dev"),
        None => home.join("Library/Logs/is.yoke.app"),
    }
}

/// Open the log file, put the previous run's last lines back in the ring, and log panics. Call once,
/// at the start of `run()`, before `report::capture_stderr`.
pub fn start() {
    let home = std::env::var("HOME").ok();
    let Ok(log) = LogFile::open(&dir(), home.clone()) else {
        return;
    };
    let earlier = log.tail(CARRY_LINES);
    if !earlier.is_empty() {
        crate::report::keep("(earlier, from the log file)");
        earlier.iter().for_each(|l| crate::report::keep(l));
        crate::report::keep("(this run)");
    }
    let _ = LOG.set(log);
    std::panic::set_hook(Box::new(|info| {
        let text = panic_text(info);
        for line in text.lines() {
            crate::report::keep(line);
            if let Some(log) = LOG.get() {
                log.write(line, false);
            }
        }
        crate::report::to_terminal(&format!("{text}\n"));
    }));
}

pub fn panic_text(info: &std::panic::PanicHookInfo) -> String {
    format!(
        "yoke: panic in thread '{}': {info}",
        std::thread::current().name().unwrap_or("unnamed")
    )
}

/// Add a line to the file, if it is open.
pub fn write(line: &str) {
    // For the test that looks for a key in all that is logged: no test opens the file.
    #[cfg(test)]
    if std::env::var_os("YOKE_SHOW_GIVEN").is_some() {
        println!("{line}");
    }
    if let Some(log) = LOG.get() {
        log.write(line, true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dev_build_or_a_chosen_data_dir_logs_apart_from_the_installed_app() {
        let home = tempfile::tempdir().unwrap();
        let installed = dir_for(None, false, home.path());
        assert_eq!(installed, home.path().join("Library/Logs/is.yoke.app"));
        let dev = dir_for(None, true, home.path());
        let data = home.path().join("scratch");
        let chosen = dir_for(Some(data.clone().into()), false, home.path());
        assert_eq!(chosen, data.join("logs"));
        assert_eq!(dir_for(Some("".into()), false, home.path()), installed);
        // The installed app's log, with a line in it, and its last lines as it left them.
        LogFile::open(&installed, None)
            .unwrap()
            .write("installed", true);
        let before = std::fs::read(installed.join("yoke.log")).unwrap();
        for d in [&dev, &chosen] {
            assert_ne!(d, &installed);
            let log = LogFile::open(d, None).unwrap();
            assert!(
                log.tail(CARRY_LINES).is_empty(),
                "no earlier lines but its own"
            );
            log.write("scratch", true);
        }
        assert_eq!(std::fs::read(installed.join("yoke.log")).unwrap(), before);
    }

    #[test]
    fn lines_reach_the_file_timestamped_and_redacted() {
        let dir = tempfile::tempdir().unwrap();
        let log = LogFile::open(dir.path(), Some("/Users/pat".into())).unwrap();
        log.write(
            "yoke: sent with Authorization: Bearer abcdef1234567890 from /Users/pat/x",
            true,
        );
        let text = std::fs::read_to_string(dir.path().join("yoke.log")).unwrap();
        assert!(
            !text.contains("abcdef1234567890") && !text.contains("/Users/pat"),
            "{text}"
        );
        assert!(
            text.ends_with(" yoke: sent with Authorization: «redacted»\n"),
            "{text}"
        );
        // "2026-12-11 21:50:07 +0800": local time with its UTC offset.
        assert_eq!(text.as_bytes()[4], b'-');
        let zone = &text[20..25];
        assert!(
            zone.starts_with(['+', '-']) && zone[1..].bytes().all(|b| b.is_ascii_digit()),
            "{text}"
        );
        assert_eq!(text.find(" yoke:"), Some(25));
    }

    #[test]
    fn rolls_over_at_the_cap_keeping_one_older_file() {
        let dir = tempfile::tempdir().unwrap();
        let log = LogFile::open(dir.path(), None).unwrap();
        let line = "x ".repeat(500);
        for _ in 0..(MAX_BYTES / 1000 + 10) {
            log.write(&line, true);
        }
        let size = |f: &str| std::fs::metadata(dir.path().join(f)).unwrap().len();
        assert!(size("yoke.1.log") >= MAX_BYTES && size("yoke.log") < MAX_BYTES / 10);
        drop(log);
        // Full when opened: rolls over at once, replacing the older file.
        std::fs::write(dir.path().join("yoke.log"), vec![b'a'; MAX_BYTES as usize]).unwrap();
        LogFile::open(dir.path(), None).unwrap();
        assert_eq!((size("yoke.log"), size("yoke.1.log")), (0, MAX_BYTES));
    }

    #[test]
    fn the_tail_is_the_last_whole_lines() {
        let dir = tempfile::tempdir().unwrap();
        let body: String = (0..5000).map(|i| format!("line {i}\n")).collect();
        std::fs::write(dir.path().join("yoke.log"), body).unwrap();
        let log = LogFile::open(dir.path(), None).unwrap();
        let tail = log.tail(3);
        assert_eq!(tail, ["line 4997", "line 4998", "line 4999"]);
        assert!(log.tail(150).iter().all(|l| l.starts_with("line ")));
        assert!(LogFile::open(tempfile::tempdir().unwrap().path(), None)
            .unwrap()
            .tail(5)
            .is_empty());
    }

    #[test]
    fn a_panic_is_written_while_its_thread_holds_the_lock_without_blocking() {
        let dir = tempfile::tempdir().unwrap();
        let log = LogFile::open(dir.path(), None).unwrap();
        let held = log.out.lock().unwrap();
        log.write("yoke: panic in thread 'main': boom", false);
        drop(held);
        log.write("yoke: next", false);
        let text = std::fs::read_to_string(dir.path().join("yoke.log")).unwrap();
        assert!(
            !text.contains("boom") && text.contains("yoke: next"),
            "{text}"
        );
    }

    #[test]
    fn panic_text_names_the_thread_message_and_place() {
        let got = std::sync::Arc::new(Mutex::new(String::new()));
        let seen = got.clone();
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            *seen.lock().unwrap() = panic_text(info)
        }));
        let _ = std::thread::Builder::new()
            .name("poller".into())
            .spawn(|| panic!("reply file vanished"))
            .unwrap()
            .join();
        std::panic::set_hook(previous);
        let text = got.lock().unwrap().clone();
        assert!(
            text.starts_with("yoke: panic in thread 'poller': panicked at src/applog.rs:"),
            "{text}"
        );
        assert!(text.ends_with("reply file vanished"), "{text}");
    }
}
