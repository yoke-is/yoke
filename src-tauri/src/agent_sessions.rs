//! The person's own agent sessions on this Mac, for the Shipped chart: from Claude Code's
//! transcripts (`<config dir>/projects/*/*.jsonl`) and Codex's session logs
//! (`<codex home>/sessions/**/*.jsonl`), Yoke reads only each session's start time, its folder and
//! how many messages it has, never what was said. What it read is kept in `agent-sessions.json`
//! in Yoke's data folder, with how far into each file it read, so a later look reads only what was
//! added since. Nothing here leaves the Mac. Settings turns it off (`Config::no_agent_sessions`),
//! which deletes that file.

use crate::store::{read_json, write_json};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const FILE: &str = "agent-sessions.json";

/// What Yoke kept of one transcript file.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Session {
    /// How many bytes of the file were read: up to the end of its last whole line.
    pub read: u64,
    /// The time its first message carries, as the file writes it (RFC 3339).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<String>,
    /// The folder the session ran in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    /// The person's and the agent's messages.
    #[serde(default)]
    pub messages: u32,
}

/// Every transcript read, by its path.
#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Kept {
    #[serde(default)]
    pub files: BTreeMap<String, Session>,
}

/// Which CLI wrote a folder of transcripts.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Kind {
    Claude,
    Codex,
}

/// The transcript files under one CLI's folder: Claude Code's sessions are the files one folder
/// deep in `projects/` (its subagents' transcripts sit deeper, inside their session's folder);
/// Codex keeps its sessions by date under `sessions/`.
pub fn transcripts(kind: Kind, home: &Path) -> Vec<PathBuf> {
    walk(kind, home, &mut vec![])
}

/// [`transcripts`], noting in `unread` each folder that couldn't be listed.
pub fn walk(kind: Kind, home: &Path, unread: &mut Vec<PathBuf>) -> Vec<PathBuf> {
    let mut found = vec![];
    let mut dirs = match kind {
        Kind::Claude => entries(&home.join("projects"), unread)
            .into_iter()
            .filter_map(|(p, dir)| dir.then_some(p))
            .collect(),
        Kind::Codex => vec![home.join("sessions")],
    };
    while let Some(dir) = dirs.pop() {
        for (p, dir) in entries(&dir, unread) {
            if dir && kind == Kind::Codex {
                dirs.push(p);
            } else if !dir && p.extension().is_some_and(|e| e == "jsonl") {
                found.push(p);
            }
        }
    }
    found.sort();
    found
}

/// A folder's files and folders, each with whether it is a folder; none when it isn't there. A
/// link is neither, so a link back up the tree can't make the walk go round for ever.
fn entries(dir: &Path, unread: &mut Vec<PathBuf>) -> Vec<(PathBuf, bool)> {
    let all = match std::fs::read_dir(dir) {
        Ok(all) => all,
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                unread.push(dir.to_path_buf());
            }
            return vec![];
        }
    };
    let mut found = vec![];
    for entry in all {
        match entry.and_then(|e| Ok((e.path(), e.file_type()?))) {
            Ok((_, kind)) if kind.is_symlink() => {}
            Ok((path, kind)) => found.push((path, kind.is_dir())),
            Err(_) => unread.push(dir.to_path_buf()),
        }
    }
    found
}

/// The fields of a line Yoke reads; serde skips the rest, so what was said is never kept.
#[derive(Deserialize, Default)]
struct Line {
    #[serde(rename = "type")]
    kind: Option<String>,
    cwd: Option<String>,
    timestamp: Option<String>,
    payload: Option<Payload>,
}

#[derive(Deserialize, Default)]
struct Payload {
    #[serde(rename = "type")]
    kind: Option<String>,
    role: Option<String>,
    cwd: Option<String>,
    timestamp: Option<String>,
}

/// Reads what was added to `path` since `seen.read`. A file shorter than what was read was
/// rewritten, so it is read again from the start. A line still being written is left for later.
/// `stop` ends the read early, at a whole line, for the next look to go on from.
pub fn read(
    kind: Kind,
    path: &Path,
    seen: &mut Session,
    stop: &dyn Fn() -> bool,
) -> io::Result<()> {
    let len = std::fs::metadata(path)?.len();
    if len < seen.read {
        *seen = Session::default();
    }
    if len == seen.read {
        return Ok(());
    }
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(seen.read))?;
    let mut lines = BufReader::new(file);
    let mut buf = Vec::new();
    for line_no in 0u64.. {
        if line_no % 4096 == 4095 && stop() {
            break;
        }
        buf.clear();
        let n = lines.read_until(b'\n', &mut buf)?;
        if n == 0 || buf.last() != Some(&b'\n') {
            return Ok(());
        }
        seen.read += n as u64;
        // Most lines are neither: skip parsing them.
        let wanted: &[&[u8]] = match kind {
            Kind::Claude => &[b"\"user\"", b"\"assistant\""],
            Kind::Codex => &[b"session_meta", b"\"message\""],
        };
        if !wanted.iter().any(|w| contains(&buf, w)) {
            continue;
        }
        let Ok(line) = serde_json::from_slice::<Line>(&buf) else {
            continue;
        };
        match kind {
            Kind::Claude => {
                if matches!(line.kind.as_deref(), Some("user" | "assistant")) {
                    seen.messages += 1;
                    seen.start = seen.start.take().or(line.timestamp);
                    seen.folder = seen.folder.take().or(line.cwd);
                }
            }
            Kind::Codex => {
                let p = line.payload.unwrap_or_default();
                match (line.kind.as_deref(), p.kind.as_deref()) {
                    (Some("session_meta"), _) => {
                        seen.start = seen.start.take().or(p.timestamp).or(line.timestamp);
                        seen.folder = seen.folder.take().or(p.cwd);
                    }
                    (Some("response_item"), Some("message"))
                        if matches!(p.role.as_deref(), Some("user" | "assistant")) =>
                    {
                        seen.messages += 1
                    }
                    _ => {}
                }
            }
        }
    }
    Ok(())
}

fn contains(hay: &[u8], needle: &[u8]) -> bool {
    hay.windows(needle.len()).any(|w| w == needle)
}

/// One look at every transcript under `homes`, starting from what `kept` already read. A file no
/// longer there is forgotten. `stop` ends the look early, keeping what it read so far.
pub fn update(kept: &mut Kept, homes: &[(Kind, PathBuf)], stop: &dyn Fn() -> bool) {
    let mut now = BTreeMap::new();
    for (kind, home) in homes {
        for path in transcripts(*kind, home) {
            let key = path.to_string_lossy().into_owned();
            let mut seen = kept.files.remove(&key).unwrap_or_default();
            if !stop() {
                if let Err(e) = read(*kind, &path, &mut seen, stop) {
                    eprintln!("yoke: reading an agent session's times: {e}");
                }
            }
            now.insert(key, seen);
        }
    }
    kept.files = now;
}

/// The sessions that ran in `folder` or a folder inside it: each one's start time and messages.
pub fn in_folder(kept: &Kept, folder: &str) -> Vec<(String, u32)> {
    let folder = folder.trim_end_matches('/');
    if folder.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<_> = (kept.files.values())
        .filter(|s| s.messages > 0)
        .filter(|s| {
            s.folder.as_deref().is_some_and(|f| {
                f == folder || f.strip_prefix(folder).is_some_and(|r| r.starts_with('/'))
            })
        })
        .filter_map(|s| Some((s.start.clone()?, s.messages)))
        .collect();
    out.sort();
    out
}

/// One look at a time: the chart in two views can ask at once, and the second then reads only
/// what the first left.
static LOOK: Mutex<()> = Mutex::new(());

/// Reads what was added since the last look, keeps it in `data/agent-sessions.json`, and answers
/// the sessions in `folder`; None when `on` says Settings has them off. `on` is asked again
/// after the look, under the lock `forget` takes, so a look that began before the switch was
/// turned off never writes back what `forget` deleted.
pub fn sessions(
    data: &Path,
    homes: &[(Kind, PathBuf)],
    folder: &str,
    on: &dyn Fn() -> bool,
    stop: &dyn Fn() -> bool,
) -> io::Result<Option<Vec<(String, u32)>>> {
    let _one = LOOK.lock().unwrap_or_else(|e| e.into_inner());
    if !on() {
        return Ok(None);
    }
    let path = data.join(FILE);
    let mut kept: Kept = read_json(&path).unwrap_or_default().unwrap_or_default();
    update(&mut kept, homes, &|| stop() || !on());
    if !on() {
        return Ok(None);
    }
    write_json(&path, &kept)?;
    Ok(Some(in_folder(&kept, folder)))
}

/// Deletes what was kept, as turning the switch off does.
pub fn forget(data: &Path) -> io::Result<()> {
    let _one = LOOK.lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::remove_file(data.join(FILE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn write(path: &Path, lines: &[&str]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        for l in lines {
            writeln!(f, "{l}").unwrap();
        }
    }

    const SECRET: &str = "the words of the session";

    fn claude_line(kind: &str, at: &str, cwd: &str) -> String {
        format!(
            r#"{{"type":"{kind}","timestamp":"{at}","cwd":"{cwd}","message":{{"role":"{kind}","content":"{SECRET}"}}}}"#
        )
    }

    #[test]
    fn a_claude_session_is_its_first_time_its_folder_and_how_many_messages_it_has() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("claude");
        let file = home.join("projects/-w-yoke/s1.jsonl");
        write(
            &file,
            &[
                r#"{"type":"custom-title","customTitle":"x","sessionId":"s1"}"#,
                &claude_line("user", "2026-12-01T09:00:00.000Z", "/w/yoke"),
                &claude_line("assistant", "2026-12-01T09:00:05.000Z", "/w/yoke"),
                r#"{"type":"attachment","timestamp":"2026-12-01T09:00:06.000Z","cwd":"/w/yoke"}"#,
            ],
        );
        // A subagent's transcript, inside its session's folder, isn't a session of its own.
        write(
            &home.join("projects/-w-yoke/s1/subagents/a.jsonl"),
            &[&claude_line("user", "2026-12-01T09:01:00.000Z", "/w/yoke")],
        );
        let mut kept = Kept::default();
        update(&mut kept, &[(Kind::Claude, home.clone())], &|| false);
        assert_eq!(
            in_folder(&kept, "/w/yoke"),
            [("2026-12-01T09:00:00.000Z".to_string(), 2)]
        );
        let saved = serde_json::to_string(&kept).unwrap();
        assert!(!saved.contains(SECRET), "{saved}");
        assert_eq!(kept.files.len(), 1);
    }

    #[test]
    fn a_later_look_reads_only_what_was_added_and_waits_for_a_whole_line() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("claude");
        let file = home.join("projects/p/s.jsonl");
        write(
            &file,
            &[&claude_line("user", "2026-12-01T09:00:00Z", "/w/yoke")],
        );
        let mut kept = Kept::default();
        let homes = [(Kind::Claude, home.clone())];
        update(&mut kept, &homes, &|| false);
        // Half a line, as a session still writing leaves it.
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap();
        write!(
            f,
            r#"{{"type":"assistant","timestamp":"2026-12-01T09:00:09Z""#
        )
        .unwrap();
        update(&mut kept, &homes, &|| false);
        assert_eq!(in_folder(&kept, "/w/yoke")[0].1, 1);
        writeln!(f, r#","cwd":"/w/yoke"}}"#).unwrap();
        update(&mut kept, &homes, &|| false);
        assert_eq!(in_folder(&kept, "/w/yoke")[0].1, 2);
        // Rewritten shorter: read again from the start.
        std::fs::write(
            &file,
            format!(
                "{}\n",
                claude_line("user", "2026-12-02T10:00:00Z", "/w/yoke")
            ),
        )
        .unwrap();
        update(&mut kept, &homes, &|| false);
        assert_eq!(
            in_folder(&kept, "/w/yoke"),
            [("2026-12-02T10:00:00Z".to_string(), 1)]
        );
        // Deleted: forgotten.
        std::fs::remove_file(&file).unwrap();
        update(&mut kept, &homes, &|| false);
        assert!(kept.files.is_empty());
    }

    #[test]
    fn a_codex_session_is_its_meta_time_and_folder_and_its_two_sides_messages() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("codex");
        write(
            &home.join("sessions/2026/12/10/rollout-a.jsonl"),
            &[
                r#"{"timestamp":"2026-12-10T15:57:28Z","type":"session_meta","payload":{"id":"a","timestamp":"2026-12-10T15:57:27Z","cwd":"/w/yoke/sub","base_instructions":"x"}}"#,
                &format!(
                    r#"{{"timestamp":"t","type":"response_item","payload":{{"type":"message","role":"developer","content":"{SECRET}"}}}}"#
                ),
                &format!(
                    r#"{{"timestamp":"t","type":"response_item","payload":{{"type":"message","role":"user","content":"{SECRET}"}}}}"#
                ),
                &format!(
                    r#"{{"timestamp":"t","type":"response_item","payload":{{"type":"message","role":"assistant","content":"{SECRET}"}}}}"#
                ),
                r#"{"timestamp":"t","type":"response_item","payload":{"type":"reasoning"}}"#,
            ],
        );
        let mut kept = Kept::default();
        update(&mut kept, &[(Kind::Codex, home)], &|| false);
        assert_eq!(
            in_folder(&kept, "/w/yoke"),
            [("2026-12-10T15:57:27Z".to_string(), 2)]
        );
    }

    #[test]
    fn only_sessions_in_the_projects_folder_or_inside_it_count_and_empty_ones_dont() {
        let mut kept = Kept::default();
        for (key, folder, messages) in [
            ("a", "/w/yoke", 3),
            ("b", "/w/yoke/wt/x", 1),
            ("c", "/w/yoke-site", 5),
            ("d", "/w/yoke", 0),
        ] {
            kept.files.insert(
                key.into(),
                Session {
                    read: 1,
                    start: Some(format!("2026-12-0{messages}T00:00:00Z")),
                    folder: Some(folder.into()),
                    messages,
                },
            );
        }
        let got: Vec<u32> = in_folder(&kept, "/w/yoke/").iter().map(|s| s.1).collect();
        assert_eq!(got, [1, 3]);
        assert!(in_folder(&kept, "").is_empty());
    }

    #[test]
    fn a_stopped_look_reads_nothing_new_and_forgetting_deletes_what_was_kept() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("claude");
        write(
            &home.join("projects/p/s.jsonl"),
            &[&claude_line("user", "2026-12-01T09:00:00Z", "/w/yoke")],
        );
        let homes = [(Kind::Claude, home)];
        let data = d.path().join("data");
        let on = || true;
        assert_eq!(
            sessions(&data, &homes, "/w/yoke", &on, &|| true).unwrap(),
            Some(vec![])
        );
        assert_eq!(
            sessions(&data, &homes, "/w/yoke", &on, &|| false)
                .unwrap()
                .map(|s| s.len()),
            Some(1)
        );
        assert!(data.join(FILE).exists());
        forget(&data).unwrap();
        assert!(!data.join(FILE).exists());
        forget(&data).unwrap();
    }

    #[test]
    fn a_look_the_switch_was_turned_off_during_writes_nothing_back() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("claude");
        write(
            &home.join("projects/p/s.jsonl"),
            &[&claude_line("user", "2026-12-01T09:00:00Z", "/w/yoke")],
        );
        let data = d.path().join("data");
        // On when the look starts, off (and forgotten) by the time it would write.
        let asked = std::cell::Cell::new(0);
        let on = || {
            asked.set(asked.get() + 1);
            asked.get() == 1
        };
        let homes = [(Kind::Claude, home)];
        assert_eq!(
            sessions(&data, &homes, "/w/yoke", &on, &|| false).unwrap(),
            None
        );
        assert!(!data.join(FILE).exists());
        assert_eq!(
            sessions(&data, &homes, "/w/yoke", &|| false, &|| false).unwrap(),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_back_up_the_codex_folders_is_not_followed() {
        let d = tempfile::tempdir().unwrap();
        let home = d.path().join("codex");
        write(
            &home.join("sessions/2026/a.jsonl"),
            &[
                r#"{"type":"session_meta","payload":{"timestamp":"2026-12-10T15:57:27Z","cwd":"/w"}}"#,
            ],
        );
        std::os::unix::fs::symlink(home.join("sessions"), home.join("sessions/2026/loop")).unwrap();
        assert_eq!(
            transcripts(Kind::Codex, &home),
            [home.join("sessions/2026/a.jsonl")]
        );
    }
}
