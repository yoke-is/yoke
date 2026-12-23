//! `yoked`'s event log: one JSON line per event in `log/<YYYY-MM-DD>.jsonl`, each with a
//! sequence number that only rises, kept 7 days. The app reads it from its cursor.

use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

pub const KEEP_DAYS: u64 = 7;

pub struct Log {
    dir: PathBuf,
    last: u64,
    id: String,
}

/// The UTC day `days` after 1970-01-01, as `YYYY-MM-DD` (Hinnant's `civil_from_days`).
pub fn day_name(days: u64) -> String {
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

impl Log {
    pub fn open(dir: &Path) -> io::Result<Log> {
        fs::create_dir_all(dir)?;
        let id_file = dir.join("id");
        let id = match fs::read_to_string(&id_file) {
            Ok(id) if !id.trim().is_empty() => id.trim().to_string(),
            _ => {
                let mut b = [0u8; 8];
                getrandom::getrandom(&mut b).map_err(io::Error::other)?;
                let id: String = b.iter().map(|x| format!("{x:02x}")).collect();
                fs::write(&id_file, &id)?;
                id
            }
        };
        let mut log = Log {
            dir: dir.to_path_buf(),
            last: 0,
            id,
        };
        let files = log.files()?;
        // A crash mid-write leaves a last line with no end: end it, so the next event starts on
        // a line of its own. `read` skips the torn line.
        if let Some(newest) = files.last() {
            let bytes = fs::read(newest)?;
            if bytes.last().is_some_and(|&b| b != b'\n') {
                let mut f = OpenOptions::new().append(true).open(newest)?;
                f.write_all(b"\n")?;
                f.sync_all()?;
            }
        }
        log.last = files
            .iter()
            .rev()
            .find_map(|f| read(f).ok()?.last().map(|(s, _)| *s))
            .unwrap_or(0);
        Ok(log)
    }

    fn files(&self) -> io::Result<Vec<PathBuf>> {
        files(&self.dir)
    }

    pub fn last(&self) -> u64 {
        self.last
    }

    /// This log's id, made when it was first opened: a client counting in another log (one
    /// deleted and started again) can't replay from its number.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// Write `event` to today's file and flush it to disk; its `seq`.
    pub fn append(&mut self, event: Value) -> io::Result<u64> {
        self.append_on(now_secs() / 86_400, event)
    }

    pub(crate) fn append_on(&mut self, day: u64, event: Value) -> io::Result<u64> {
        let seq = self.last + 1;
        let line = serde_json::json!({"seq": seq, "at": now_secs(), "ev": event});
        let path = self.dir.join(format!("{}.jsonl", day_name(day)));
        let mut f = OpenOptions::new().create(true).append(true).open(path)?;
        // One write for the whole line, so a crash leaves at most one torn line at the end.
        f.write_all(format!("{line}\n").as_bytes())?;
        f.sync_all()?;
        self.last = seq;
        Ok(seq)
    }

    /// Every event after `cursor`, oldest first.
    pub fn since(&self, cursor: u64) -> io::Result<Vec<(u64, Value)>> {
        let mut out = Vec::new();
        for f in self.files()? {
            out.extend(read(&f)?.into_iter().filter(|(s, _)| *s > cursor));
        }
        Ok(out)
    }

    /// The oldest `seq` still held; one past the last when the log is empty.
    pub fn oldest(&self) -> io::Result<u64> {
        for f in self.files()? {
            if let Some((s, _)) = read(&f)?.first() {
                return Ok(*s);
            }
        }
        Ok(self.last + 1)
    }

    /// [`rotate`] this log. It never deletes the file holding the last event, so `seq` keeps
    /// rising across a restart.
    pub fn rotate(&self, today: u64) -> io::Result<()> {
        rotate(&self.dir, today)
    }
}

/// The day files in `dir`, oldest first. Their names sort by date.
fn files(dir: &Path) -> io::Result<Vec<PathBuf>> {
    let mut v: Vec<PathBuf> = fs::read_dir(dir)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .collect();
    v.sort();
    Ok(v)
}

/// Delete the day files in `dir` older than [`KEEP_DAYS`], but never the newest.
pub fn rotate(dir: &Path, today: u64) -> io::Result<()> {
    let files = files(dir)?;
    let keep_from = day_name(today.saturating_sub(KEEP_DAYS - 1));
    for f in files.iter().take(files.len().saturating_sub(1)) {
        let name = f.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if name < keep_from.as_str() {
            fs::remove_file(f)?;
        }
    }
    Ok(())
}

/// A day file's events. A torn last line (a crash mid-write) is skipped.
fn read(path: &Path) -> io::Result<Vec<(u64, Value)>> {
    let mut out = Vec::new();
    for line in BufReader::new(File::open(path)?).lines() {
        let Ok(v) = serde_json::from_str::<Value>(&line?) else {
            continue;
        };
        if let Some(s) = v["seq"].as_u64() {
            out.push((s, v["ev"].clone()));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn day_names_are_calendar_dates() {
        assert_eq!(day_name(0), "1970-01-01");
        assert_eq!(day_name(20_440), "2025-12-18");
        assert_eq!(day_name(19_782), "2024-02-29");
    }

    #[test]
    fn a_reopened_log_keeps_counting_and_replays_from_a_cursor() {
        let d = tempfile::tempdir().unwrap();
        let mut log = Log::open(d.path()).unwrap();
        for n in 0..3 {
            log.append(json!({"n": n})).unwrap();
        }
        drop(log);
        let mut log = Log::open(d.path()).unwrap();
        assert_eq!(log.append(json!({"n": 3})).unwrap(), 4);
        let after: Vec<u64> = log.since(2).unwrap().iter().map(|(s, _)| *s).collect();
        assert_eq!(after, vec![3, 4]);
    }

    #[test]
    fn a_torn_last_line_is_ended_and_skipped() {
        let d = tempfile::tempdir().unwrap();
        let mut log = Log::open(d.path()).unwrap();
        log.append_on(100, json!({"n": 1})).unwrap();
        let f = d.path().join(format!("{}.jsonl", day_name(100)));
        let mut torn = OpenOptions::new().append(true).open(&f).unwrap();
        torn.write_all(br#"{"seq":2,"ev":{"n""#).unwrap();
        drop(torn);
        let mut log = Log::open(d.path()).unwrap();
        assert_eq!(log.last(), 1);
        assert_eq!(log.append_on(100, json!({"n": 2})).unwrap(), 2);
        let seqs: Vec<u64> = log.since(0).unwrap().iter().map(|(s, _)| *s).collect();
        assert_eq!(seqs, vec![1, 2]);
    }

    #[test]
    fn rotation_drops_old_days_and_moves_the_oldest_seq() {
        let d = tempfile::tempdir().unwrap();
        let mut log = Log::open(d.path()).unwrap();
        log.append_on(100, json!({})).unwrap();
        log.append_on(100, json!({})).unwrap();
        log.append_on(110, json!({})).unwrap();
        assert_eq!(log.oldest().unwrap(), 1);
        log.rotate(110).unwrap();
        assert_eq!(log.oldest().unwrap(), 3);
        // The newest file stays even when it is old, so the count survives a long sleep.
        log.rotate(200).unwrap();
        assert_eq!(Log::open(d.path()).unwrap().last(), 3);
    }
}
