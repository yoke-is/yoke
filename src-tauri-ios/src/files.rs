//! Sending the Mac a file too big for one command. Its parts go ahead as `presence` frames, which
//! the relay passes on and never stores; the Mac answers with how much it has, and once it has all
//! of it the command that names the file goes (the Mac's side is its own `control/files.rs`).

use base64::Engine;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The largest file the Mac takes.
pub const MAX: u64 = 20 << 20;
/// One part: base64 in its JSON and sealed again, it stays under the relay's 256 KB a frame.
const PART: u64 = 120_000;
/// How far ahead of the Mac's answers parts go.
const AHEAD: u64 = 4 * PART;
/// With no answer for this long, ask the Mac again how much it has.
#[cfg(not(test))]
const ANSWER_WAIT: Duration = Duration::from_secs(10);
#[cfg(test)]
const ANSWER_WAIT: Duration = Duration::from_millis(300);

/// A file on this phone that a command names.
#[derive(Debug, Clone, PartialEq)]
pub struct Outgoing {
    pub path: PathBuf,
    pub size: u64,
    pub sha256: String,
}

/// Read `name` in `dir`, where the app keeps what the person picked to send.
pub fn outgoing(dir: &Path, name: &str) -> Result<Outgoing, String> {
    let plain = !name.starts_with('.')
        && (name.chars()).all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.'));
    if name.is_empty() || !plain {
        return Err("That recording can't be sent.".into());
    }
    let path = dir.join(name);
    let mut bytes = Vec::new();
    File::open(&path)
        .and_then(|f| f.take(MAX + 1).read_to_end(&mut bytes))
        .map_err(|_| "That recording is no longer on this phone. Add it again.")?;
    if bytes.is_empty() || bytes.len() as u64 > MAX {
        return Err(format!("That's too big to send: at most {} MB.", MAX >> 20));
    }
    Ok(Outgoing {
        path,
        size: bytes.len() as u64,
        sha256: (Sha256::digest(&bytes).iter())
            .map(|b| format!("{b:02x}"))
            .collect(),
    })
}

/// One file going to the Mac over one connection.
pub struct Upload {
    pub id: String,
    file: Outgoing,
    /// What the Mac has, once it has said so.
    have: Option<u64>,
    next: u64,
    heard: Option<Instant>,
}

impl Upload {
    pub fn new(id: String, file: Outgoing) -> Self {
        Self {
            id,
            file,
            have: None,
            next: 0,
            heard: None,
        }
    }

    /// The next thing to send the Mac, if anything is due: an ask for how much it has, or a part.
    pub fn due(&mut self) -> io::Result<Option<serde_json::Value>> {
        let (id, size) = (&self.id, self.file.size);
        if self.heard.is_none_or(|at| at.elapsed() >= ANSWER_WAIT) {
            self.heard = Some(Instant::now());
            self.have = None;
            return Ok(Some(json!({"id": id, "size": size, "at": 0})));
        }
        let Some(have) = self.have else {
            return Ok(None);
        };
        if self.next >= size || self.next >= have + AHEAD {
            return Ok(None);
        }
        let at = self.next;
        let mut bytes = vec![0; PART.min(size - at) as usize];
        let mut f = File::open(&self.file.path)?;
        f.seek(SeekFrom::Start(at))?;
        f.read_exact(&mut bytes)?;
        self.next += bytes.len() as u64;
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        Ok(Some(
            json!({"id": id, "size": size, "at": at, "data": data}),
        ))
    }

    /// The Mac has `have` bytes. True when it has them all.
    pub fn answered(&mut self, have: u64) -> bool {
        // The first answer to an ask says where to go on from.
        if self.have.is_none() {
            self.next = have;
        }
        // One that brings nothing new doesn't put off asking again.
        if self.have != Some(have) {
            self.heard = Some(Instant::now());
        }
        self.have = Some(have);
        have >= self.file.size
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(dir: &Path, len: usize) -> Outgoing {
        let bytes: Vec<u8> = (0..len).map(|i| (i % 251) as u8).collect();
        std::fs::write(dir.join("clip.mp4"), bytes).unwrap();
        outgoing(dir, "clip.mp4").unwrap()
    }

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("yoke-files-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn only_a_file_the_app_keeps_and_the_mac_takes_can_go() {
        let d = dir("pick");
        let f = clip(&d, 3);
        assert_eq!(f.size, 3);
        // printf '\0\1\2' | shasum -a 256
        assert_eq!(
            f.sha256,
            "ae4b3280e56e2faf83f414a6e3dabe9d5fbe18976544c05fed121accb85b53fc"
        );
        for bad in ["", ".", "..", "../clip.mp4", "a/b.mp4", ".hidden"] {
            assert_eq!(
                outgoing(&d, bad),
                Err("That recording can't be sent.".into())
            );
        }
        assert!(outgoing(&d, "gone.mp4")
            .unwrap_err()
            .contains("no longer on this phone"));
        std::fs::File::create(d.join("big.mp4"))
            .unwrap()
            .set_len(MAX + 1)
            .unwrap();
        assert_eq!(
            outgoing(&d, "big.mp4"),
            Err("That's too big to send: at most 20 MB.".into())
        );
        std::fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn parts_go_a_few_ahead_from_where_the_mac_is_and_again_from_there_after_a_silence() {
        let d = dir("parts");
        let mut up = Upload::new("c1".into(), clip(&d, 1_000_000));
        let at = |v: Option<serde_json::Value>| {
            v.map(|v| (v["at"].as_u64().unwrap(), v["data"].is_string()))
        };
        assert_eq!(
            up.due().unwrap(),
            Some(json!({"id": "c1", "size": 1_000_000, "at": 0}))
        );
        assert_eq!(up.due().unwrap(), None, "waits for the answer");
        assert!(!up.answered(240_000));
        for next in [240_000, 360_000, 480_000, 600_000] {
            assert_eq!(at(up.due().unwrap()), Some((next, true)));
        }
        assert_eq!(up.due().unwrap(), None, "four ahead");
        assert!(!up.answered(360_000));
        assert_eq!(at(up.due().unwrap()), Some((720_000, true)));
        // The Mac went quiet: the rest never reached it.
        std::thread::sleep(ANSWER_WAIT);
        assert_eq!(at(up.due().unwrap()), Some((0, false)));
        assert!(!up.answered(360_000));
        assert_eq!(at(up.due().unwrap()), Some((360_000, true)));
        assert!(!up.answered(960_000));
        assert!(up.answered(1_000_000));
        std::fs::remove_dir_all(d).unwrap();
    }
}
