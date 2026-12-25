//! The links of the support tickets filed from Help's card in a chat. Whoever has one can read the
//! ticket and answer as the person who filed it, so it is kept here, on this Mac alone, and never
//! in the chat, which everyone in the project reads.
use regex::Regex;
use std::collections::BTreeMap;
use std::io::{Error, ErrorKind, Result};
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

/// Keep `link`, of a ticket filed under `message`.
pub fn keep(dir: &Path, message: &str, link: &str) -> Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut all = kept(dir)?;
    all.entry(message.into()).or_default().push(link.into());
    std::fs::create_dir_all(dir)?;
    crate::setup::write_private(&dir.join(FILE), &serde_json::to_value(all)?)
}

/// Take a ticket's link out of a line of Help's, putting words in its place: true when it held one.
/// What people write themselves stays as they wrote it.
pub fn clean(e: &mut crate::chat::Event) -> bool {
    let crate::chat::Event::Bot {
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

/// `lines`, whole lines of a chat log, with the ticket links taken out of Help's. Each line keeps
/// its length, filled with spaces at its end, so every offset into the log still holds.
pub fn cleaned(lines: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(lines.len());
    for line in lines.split_inclusive(|b| *b == b'\n') {
        let end = out.len() + line.len();
        let held = std::str::from_utf8(line).ok().filter(|l| {
            l.contains("yoke.is/support/t")
                && serde_json::from_str(l).is_ok_and(|mut e| clean(&mut e))
        });
        match held {
            Some(l) => {
                out.extend_from_slice(without_links(l.trim_end()).as_bytes());
                let tail = &l[l.trim_end().len()..];
                out.resize(end - tail.len(), b' ');
                out.extend_from_slice(tail.as_bytes());
            }
            None => out.extend_from_slice(line),
        }
    }
    out
}

fn without_links(text: &str) -> String {
    static LINK: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"https://yoke\.is/support/t/?#[A-Za-z0-9_-]+").expect("valid")
    });
    LINK.replace_all(text, "a private link").into_owned()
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
