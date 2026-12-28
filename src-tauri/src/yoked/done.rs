//! `done.jsonl`: each request with an effect that `yoked` took, by the id the app made for it,
//! with its state. A request is written `running` and flushed to disk before it starts, so a
//! request id runs at most once, across a crash too, for 14 days: one still `running` at the next start is
//! `unknown`, because it may have taken effect.

use super::log::now_secs;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};

const KEEP_SECS: u64 = super::contract::IDS_KEPT_DAYS * 86_400;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Running,
    Done,
    Failed,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub state: State,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    pub at: u64,
}

pub struct Done {
    path: PathBuf,
    by_id: HashMap<String, Entry>,
}

impl Done {
    /// Read the list, drop entries older than 14 days, and mark what was running `unknown`.
    pub fn open(path: &Path) -> io::Result<Done> {
        let mut by_id = HashMap::new();
        if let Ok(f) = File::open(path) {
            for line in BufReader::new(f).lines() {
                if let Ok(e) = serde_json::from_str::<Entry>(&line?) {
                    by_id.insert(e.id.clone(), e);
                }
            }
        }
        for e in by_id.values_mut() {
            if e.state == State::Running {
                e.state = State::Unknown;
                e.at = now_secs();
            }
        }
        let mut done = Done {
            path: path.to_path_buf(),
            by_id,
        };
        done.prune(now_secs())?;
        done.rewrite()?;
        Ok(done)
    }

    /// Forget ids older than 14 days at `now`, and rewrite the file when any went. One still
    /// running stays, however old.
    pub fn prune(&mut self, now: u64) -> io::Result<usize> {
        let cutoff = now.saturating_sub(KEEP_SECS);
        let before = self.by_id.len();
        self.by_id
            .retain(|_, e| e.at >= cutoff || e.state == State::Running);
        let gone = before - self.by_id.len();
        if gone > 0 {
            self.rewrite()?;
        }
        Ok(gone)
    }

    fn rewrite(&self) -> io::Result<()> {
        let tmp = self.path.with_extension("jsonl.tmp");
        let mut f = File::create(&tmp)?;
        let mut all: Vec<&Entry> = self.by_id.values().collect();
        all.sort_by_key(|e| e.at);
        for e in all {
            writeln!(f, "{}", serde_json::to_string(e).expect("serializable"))?;
        }
        f.sync_all()?;
        fs::rename(tmp, &self.path)
    }

    pub fn get(&self, id: &str) -> Option<&Entry> {
        self.by_id.get(id)
    }

    /// Whether any request is still being run.
    pub fn any_running(&self) -> bool {
        self.by_id.values().any(|e| e.state == State::Running)
    }

    /// Take `id`: `None` when it is new and is now `running` on disk, else what it already is.
    pub fn begin(&mut self, id: &str) -> io::Result<Option<Entry>> {
        if let Some(e) = self.by_id.get(id) {
            return Ok(Some(e.clone()));
        }
        self.write(Entry {
            id: id.to_string(),
            state: State::Running,
            answer: None,
            at: now_secs(),
        })?;
        Ok(None)
    }

    pub fn finish(&mut self, id: &str, state: State, answer: String) -> io::Result<Entry> {
        let e = Entry {
            id: id.to_string(),
            state,
            answer: Some(answer),
            at: now_secs(),
        };
        self.write(e.clone())?;
        Ok(e)
    }

    fn write(&mut self, e: Entry) -> io::Result<()> {
        let mut f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?;
        writeln!(f, "{}", serde_json::to_string(&e).expect("serializable"))?;
        f.sync_all()?;
        self.by_id.insert(e.id.clone(), e);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_kept_fourteen_days() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("done.jsonl");
        let day = 86_400;
        let line = |id: &str, age: u64| {
            format!(
                "{{\"id\":\"{id}\",\"state\":\"done\",\"at\":{}}}\n",
                now_secs() - age
            )
        };
        fs::write(&p, line("young", 13 * day) + &line("old", 15 * day)).unwrap();
        let done = Done::open(&p).unwrap();
        assert!(done.get("young").is_some());
        assert!(done.get("old").is_none());
    }

    #[test]
    fn a_running_node_forgets_old_ids_on_disk_too() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("done.jsonl");
        let mut done = Done::open(&p).unwrap();
        done.begin("a").unwrap();
        done.finish("a", State::Done, "ok".into()).unwrap();
        done.begin("b").unwrap();
        let later = now_secs() + 15 * 86_400;
        assert_eq!(done.prune(later).unwrap(), 1, "only the finished id goes");
        assert!(done.get("a").is_none() && done.get("b").is_some());
        assert!(!fs::read_to_string(&p).unwrap().contains("\"a\""));
    }

    #[test]
    fn an_id_is_taken_once_and_running_becomes_unknown_after_a_restart() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("done.jsonl");
        let mut done = Done::open(&p).unwrap();
        assert_eq!(done.begin("r1").unwrap(), None);
        assert_eq!(done.begin("r1").unwrap().unwrap().state, State::Running);
        assert_eq!(done.begin("r2").unwrap(), None);
        done.finish("r2", State::Done, "ok".into()).unwrap();
        drop(done);
        let mut done = Done::open(&p).unwrap();
        assert_eq!(done.get("r1").unwrap().state, State::Unknown);
        let r2 = done.begin("r2").unwrap().unwrap();
        assert_eq!((r2.state, r2.answer.as_deref()), (State::Done, Some("ok")));
    }
}
