//! The links of the support tickets filed from Help's card in a chat. Whoever has one can read the
//! ticket and answer as the person who filed it, so it is kept here, on this Mac alone, and never
//! in the chat, which everyone in the project reads.
use crate::chat::Event;
use regex::Regex;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Error, ErrorKind, Result};
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::sync::{LazyLock, Mutex};

const FILE: &str = "help-tickets.json";
static WRITING: Mutex<()> = Mutex::new(());

/// The links by the message to Help each ticket was filed under, oldest first. An error when the
/// file is there but can't be read, so nothing takes it for empty and writes over it.
pub fn kept(dir: &Path) -> Result<BTreeMap<String, Vec<String>>> {
    match std::fs::read(dir.join(FILE)) {
        Ok(b) => serde_json::from_slice(&b).map_err(Error::other),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(e),
    }
}

/// Keep `link`, of a ticket filed under `message`, once.
pub fn keep(dir: &Path, message: &str, link: &str) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = kept(dir)?;
    let links = all.entry(message.into()).or_default();
    if links.iter().any(|l| l == link) {
        return Ok(());
    }
    links.push(link.into());
    std::fs::create_dir_all(dir)?;
    crate::setup::write_private(&dir.join(FILE), &serde_json::to_value(all)?)
}

/// Take a ticket's link out of a line of Help's, putting words in its place: true when it held one.
/// What people write themselves stays as they wrote it.
pub fn clean(e: &mut Event) -> bool {
    let Event::Bot {
        alias, role, text, ..
    } = e
    else {
        return false;
    };
    if alias != "help" || role != "bot" {
        return false;
    }
    let without = without_links(text);
    let held = without != *text;
    *text = without;
    held
}

static LINK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"https://yoke\.is/support/t/?#[A-Za-z0-9_-]+").expect("valid"));

fn without_links(text: &str) -> String {
    LINK.replace_all(text, "a private link").into_owned()
}

/// A whole line of a chat log with any link taken out of Help's words, with the message it is under
/// and the links. The line keeps its length, filled with spaces at its end, so every offset into
/// the log still holds. None when it held none.
fn clean_line(line: &str) -> Option<(String, String, Vec<String>)> {
    if !line.contains("yoke.is/support/t") {
        return None;
    }
    let mut e = serde_json::from_str::<Event>(line).ok()?;
    let Event::Bot { id, text, .. } = &e else {
        return None;
    };
    let id = id.clone();
    let links = LINK.find_iter(text).map(|l| l.as_str().into()).collect();
    if !clean(&mut e) {
        return None;
    }
    let (said, end) = line.split_at(line.trim_end().len());
    let mut new = without_links(said);
    new.push_str(&" ".repeat(said.len().saturating_sub(new.len())));
    Some((new + end, id, links))
}

/// `lines`, whole lines of a chat log, as `clean_threads` leaves them.
pub fn cleaned(lines: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(lines.len());
    for line in lines.split_inclusive(|b| *b == b'\n') {
        match std::str::from_utf8(line).ok().and_then(clean_line) {
            Some((new, ..)) => out.extend_from_slice(new.as_bytes()),
            None => out.extend_from_slice(line),
        }
    }
    out
}

/// Move the links an earlier version saved in Help's lines of this Mac's own threads into the file
/// here, so their person can still open them and nothing made from a thread after this holds one.
/// A thread that can't be read or changed is tried again at the next launch.
pub fn clean_threads(dir: &Path) {
    let threads = match std::fs::read_dir(dir.join("threads")) {
        Ok(d) => d,
        Err(e) if e.kind() == ErrorKind::NotFound => return,
        Err(e) => return eprintln!("yoke: looking for ticket links in threads: {e}"),
    };
    for path in threads.flatten().map(|f| f.path()) {
        if path.extension().is_none_or(|x| x != "jsonl") {
            continue;
        }
        match clean_thread(dir, &path) {
            Ok(0) => {}
            Ok(n) => eprintln!("yoke: moved the ticket links of {n} chat lines to {FILE}"),
            Err(e) => eprintln!("yoke: moving ticket links out of a thread: {e}"),
        }
    }
}

/// How many lines of the thread at `path` held a link. Each is written over in place and keeps its
/// length: other files name a thread's lines by the byte they start at, and another process may be
/// adding lines at its end.
fn clean_thread(dir: &Path, path: &Path) -> Result<usize> {
    let mut lines = BufReader::new(std::fs::File::open(path)?);
    let (mut at, mut line, mut found) = (0u64, Vec::new(), 0);
    loop {
        line.clear();
        let len = lines.read_until(b'\n', &mut line)?;
        // A line still being written is left for the next launch.
        let Some(whole) = line.strip_suffix(b"\n") else {
            return Ok(found);
        };
        let start = at;
        at += len as u64;
        let Some((new, id, links)) = std::str::from_utf8(whole).ok().and_then(clean_line) else {
            continue;
        };
        // Before the line loses them: this may be the only copy.
        for link in &links {
            keep(dir, &id, link)?;
        }
        if new.len() != whole.len() {
            return Err(Error::other("a cleaned line would move the ones after it"));
        }
        let f = std::fs::OpenOptions::new().write(true).open(path)?;
        f.write_all_at(new.as_bytes(), start)?;
        found += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_filed_tickets_link_is_found_again_and_only_this_person_can_read_the_file() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("yoke");
        assert!(kept(&dir).unwrap().is_empty());
        keep(&dir, "m1", "https://yoke.is/support/t/#a1").unwrap();
        keep(&dir, "m2", "https://yoke.is/support/t/#b2").unwrap();
        keep(&dir, "m1", "https://yoke.is/support/t/#c3").unwrap();
        let all = kept(&dir).unwrap();
        assert_eq!(
            all["m1"],
            [
                "https://yoke.is/support/t/#a1",
                "https://yoke.is/support/t/#c3"
            ]
        );
        assert_eq!(all["m2"], ["https://yoke.is/support/t/#b2"]);
        let mode = std::fs::metadata(dir.join(FILE)).unwrap().permissions();
        assert_eq!(mode.mode() & 0o777, 0o600);
    }

    const OLD: &str = "https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef";

    /// A thread as it was saved while Help's line still held its ticket's link, with a person's
    /// own words about it around that line.
    fn old_thread(dir: &Path) -> (std::path::PathBuf, [String; 3]) {
        let row = |role: &str, text: &str| {
            format!(
                r#"{{"type":"bot","id":"m1","at":1,"alias":"help","role":"{role}","from":"Help","text":"{text}"}}"#
            )
        };
        let lines = [
            row("me", &format!("É: is {OLD} mine?")),
            row("bot", &format!("Filed. Your ticket is at {OLD}. The Yoke team replies by email and on that page. ✓")),
            row("me", "Thanks"),
        ];
        std::fs::create_dir_all(dir.join("threads")).unwrap();
        let path = dir.join("threads/p.jsonl");
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        (path, lines)
    }

    #[test]
    fn a_link_saved_in_the_hosts_own_thread_moves_to_the_file_and_no_line_moves() {
        let d = tempfile::tempdir().unwrap();
        let (path, before) = old_thread(d.path());
        clean_threads(d.path());
        let saved = std::fs::read_to_string(&path).unwrap();
        let after: Vec<&str> = saved.lines().collect();
        assert_eq!(after.len(), 3);
        assert_eq!((after[0], after[2]), (&*before[0], &*before[2]));
        assert_eq!(after[1].len(), before[1].len());
        // What a shared thread is made from: the thread as the app reads it.
        let read = crate::chat::Threads::new(d.path()).history("p").unwrap();
        let Event::Bot { text, .. } = &read[1] else {
            panic!("Help's line is still there")
        };
        assert_eq!(text, "Filed. Your ticket is at a private link. The Yoke team replies by email and on that page. ✓");
        assert_eq!(kept(d.path()).unwrap()["m1"], [OLD]);
        // The next launch finds nothing left to do.
        clean_threads(d.path());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), saved);
        assert_eq!(kept(d.path()).unwrap()["m1"], [OLD]);
    }

    #[test]
    fn a_link_that_cant_be_kept_stays_in_the_thread() {
        let d = tempfile::tempdir().unwrap();
        let (path, before) = old_thread(d.path());
        std::fs::write(d.path().join(FILE), "{ half").unwrap();
        clean_threads(d.path());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            before.join("\n") + "\n"
        );
        // What the window gets, and makes shares from, holds no link meanwhile.
        let threads = crate::chat::Threads::new(d.path());
        for read in [
            threads.history("p").unwrap(),
            threads.history_from("p", None).unwrap().events,
        ] {
            let [Event::Bot { text: asked, .. }, Event::Bot { text: filed, .. }, _] = &read[..]
            else {
                panic!("three lines")
            };
            assert_eq!(asked, &format!("É: is {OLD} mine?"));
            assert_eq!(filed, "Filed. Your ticket is at a private link. The Yoke team replies by email and on that page. ✓");
        }
    }

    #[test]
    fn a_file_that_cant_be_read_is_never_written_over() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{ half").unwrap();
        assert!(kept(d.path()).is_err());
        assert!(keep(d.path(), "m1", "https://yoke.is/support/t/#a1").is_err());
        let left = std::fs::read_to_string(d.path().join(FILE)).unwrap();
        assert_eq!(left, "{ half");
    }
}
