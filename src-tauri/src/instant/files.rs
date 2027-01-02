//! The files an agent takes a handoff by. A ticket can't be cancelled or changed once queued, so
//! it holds no words of the message, only the command that takes them. Taking and withdrawing
//! are each one rename of the same file, so exactly one side gets it, and a file is never put
//! back: a handoff that goes out again is a new attempt with its own file.
//!
//! ```text
//! waiting/<agent>/<message id>.<n>.md    the person's words, context and author
//! taken/<agent>/<message id>.<n>.md      that agent moved it here
//! withdrawn/<message id>.<n>.md          Yoke moved it here
//! ```

use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};

/// Where a handoff's file is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    Waiting,
    Taken,
    Withdrawn,
    /// In none of the folders: not written yet, or deleted.
    Nowhere,
    /// The agent's Mac can't be reached. Look again later.
    Unknown,
}

/// The script a ticket names: `take <agent> <message id>.<n>`. It prints the words to whoever
/// moved the file, once, and nothing of them to anyone else.
pub const TAKE: &str = r#"#!/bin/sh
# Written by Yoke. Takes one handed-over message: take AGENT MESSAGE_ID.N
# The move happens once, so a message is printed to one agent, one time.
case "$1" in "" | -* | .* | *[!A-Za-z0-9._-]*) echo "Usage: take AGENT MESSAGE" >&2; exit 64 ;; esac
case "$2" in "" | *[!A-Za-z0-9.]* | .* | *..*) echo "Usage: take AGENT MESSAGE" >&2; exit 64 ;; esac
root=$(cd "$(dirname "$0")" && pwd) || exit 1
mkdir -p "$root/taken/$1" || exit 1
to="$root/taken/$1/$2.md"
if [ ! -e "$to" ] && mv "$root/waiting/$1/$2.md" "$to" 2>/dev/null; then
  exec cat "$to"
fi
echo "This message is already in hand, or isn't yours. There is nothing to do for it: carry on with what you were doing, or end your turn."
"#;

/// [`Files`] for another Mac, as a shell script: `$1` is what to do, `$2` the agent and `$3` the
/// attempt's file. It prints where the file is afterwards. Each move is one rename, as here.
pub const REMOTE: &str = r#"umask 077; r="$HOME/.yoke/handoffs"; op=$1; f=$3
w="$r/waiting/$2/$f"; t="$r/taken/$2/$f"; x="$r/withdrawn/$f"
case "$op" in
  look) ;;
  withdraw|withdraw-taken) mkdir -p "$r/withdrawn" || exit 1
    if [ -e "$w" ]; then mv "$w" "$x" 2>/dev/null; fi
    if [ "$op" = withdraw-taken ] && [ -e "$t" ]; then mv "$t" "$x" || exit 1; fi ;;
  delete) rm -f -- "$w" "$t" "$x" || exit 1 ;;
  *) exit 64 ;;
esac
if [ -e "$w" ]; then echo waiting
elif [ -e "$t" ]; then
  # Moving a file changes the time its entry last changed, so that is when it was taken. One more
  # second, as both times are whole ones.
  c=$(stat -f %c "$t" 2>/dev/null) && echo "taken $(( $(date +%s) - c + 1 ))" || echo taken
elif [ -e "$x" ]; then echo withdrawn
else echo nowhere; fi
"#;

/// Where [`REMOTE`] says a file is.
pub fn place(said: &str) -> Place {
    match said.trim() {
        "waiting" => Place::Waiting,
        said if said.split(' ').next() == Some("taken") => Place::Taken,
        "withdrawn" => Place::Withdrawn,
        "nowhere" => Place::Nowhere,
        _ => Place::Unknown,
    }
}

/// How long ago, in ms, [`REMOTE`] says a taken file was taken, by its own Mac's clock.
pub fn taken_ago(said: &str) -> Option<u64> {
    let seconds: i64 = said.trim().strip_prefix("taken ")?.parse().ok()?;
    Some(u64::try_from(seconds).unwrap_or(0).saturating_mul(1000))
}

/// The handoff folders on one Mac: `~/.yoke/handoffs`.
#[derive(Debug, Clone)]
pub struct Files {
    root: PathBuf,
}

/// One attempt's file name, refusing anything that could name another folder.
pub(crate) fn name(id: &str, n: u32) -> io::Result<String> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err(io::Error::new(ErrorKind::InvalidInput, "bad message id"));
    }
    Ok(format!("{id}.{n}.md"))
}

pub(crate) fn check_agent(agent: &str) -> io::Result<()> {
    let ok = !agent.is_empty()
        && !agent.starts_with(['.', '-'])
        && (agent.bytes()).all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    if ok {
        Ok(())
    } else {
        Err(io::Error::new(ErrorKind::InvalidInput, "bad agent name"))
    }
}

impl Files {
    pub fn new(root: &Path) -> Files {
        Files { root: root.into() }
    }

    fn waiting(&self, agent: &str, name: &str) -> PathBuf {
        self.root.join("waiting").join(agent).join(name)
    }

    fn taken(&self, agent: &str, name: &str) -> PathBuf {
        self.root.join("taken").join(agent).join(name)
    }

    fn withdrawn(&self, name: &str) -> PathBuf {
        self.root.join("withdrawn").join(name)
    }

    /// Put the [`TAKE`] script beside the folders, for the ticket to name.
    pub fn install_take(&self) -> io::Result<PathBuf> {
        use std::os::unix::fs::PermissionsExt;
        fs::create_dir_all(&self.root)?;
        let path = self.root.join("take");
        if fs::read_to_string(&path).ok().as_deref() != Some(TAKE) {
            let tmp = self.root.join(format!(".take.{}", std::process::id()));
            fs::write(&tmp, TAKE)?;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o700))?;
            fs::rename(&tmp, &path)?;
        }
        Ok(path)
    }

    /// Write attempt `n`'s words for `agent`. Written once: an attempt whose file is already in
    /// any folder is left as it is, so one that was taken or withdrawn can't come back.
    pub fn put(&self, agent: &str, id: &str, n: u32, words: &str) -> io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        check_agent(agent)?;
        let name = name(id, n)?;
        if self.look(agent, id, n)? != Place::Nowhere {
            return Ok(());
        }
        let path = self.waiting(agent, &name);
        let dir = path.parent().unwrap_or(&self.root);
        fs::create_dir_all(dir)?;
        // Whole before it can be taken: the agent may look at any moment.
        let tmp = dir.join(format!(".{name}.{}", std::process::id()));
        let _ = fs::remove_file(&tmp);
        let mut f = (fs::OpenOptions::new().write(true).create_new(true))
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(words.as_bytes())?;
        f.sync_all()?;
        fs::rename(&tmp, &path)
    }

    pub fn look(&self, agent: &str, id: &str, n: u32) -> io::Result<Place> {
        check_agent(agent)?;
        let name = name(id, n)?;
        // In the order a file moves, so one moving meanwhile is seen in the later folder.
        for (path, place) in [
            (self.waiting(agent, &name), Place::Waiting),
            (self.taken(agent, &name), Place::Taken),
            (self.withdrawn(&name), Place::Withdrawn),
        ] {
            if path.try_exists()? {
                return Ok(place);
            }
        }
        Ok(Place::Nowhere)
    }

    /// How long ago, in ms, `agent` took the file. None if it isn't there.
    pub fn taken_ago(&self, agent: &str, id: &str, n: u32) -> Option<u64> {
        use std::os::unix::fs::MetadataExt;
        check_agent(agent).ok()?;
        let taken = fs::metadata(self.taken(agent, &name(id, n).ok()?)).ok()?;
        // Moving a file changes the time its entry last changed.
        let at = taken.ctime() * 1000 + taken.ctime_nsec() / 1_000_000;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?;
        let now = i64::try_from(now.as_millis()).ok()?;
        Some(u64::try_from(now - at).unwrap_or(0))
    }

    /// Take the words, as `agent`: once, and only from its own folder. For agents that take
    /// through their node instead of the script.
    pub fn take(&self, agent: &str, id: &str, n: u32) -> io::Result<Option<String>> {
        check_agent(agent)?;
        let name = name(id, n)?;
        let to = self.taken(agent, &name);
        if to.try_exists()? {
            return Ok(None);
        }
        fs::create_dir_all(to.parent().unwrap_or(&self.root))?;
        match fs::rename(self.waiting(agent, &name), &to) {
            Ok(()) => fs::read_to_string(&to).map(Some),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Take the file back from `waiting`, or from `taken` too when `after_turn`: the caller knows
    /// that agent's turn is over. Says where the file is now; only `Withdrawn` means no agent has
    /// it or can take it.
    pub fn withdraw(&self, agent: &str, id: &str, n: u32, after_turn: bool) -> io::Result<Place> {
        check_agent(agent)?;
        let name = name(id, n)?;
        let to = self.withdrawn(&name);
        fs::create_dir_all(to.parent().unwrap_or(&self.root))?;
        let mut from = vec![self.waiting(agent, &name)];
        if after_turn {
            from.push(self.taken(agent, &name));
        }
        for path in from {
            match fs::rename(path, &to) {
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        self.look(agent, id, n)
    }

    /// Delete attempt `n`'s file, wherever it is. Fine to repeat.
    pub fn delete(&self, agent: &str, id: &str, n: u32) -> io::Result<()> {
        check_agent(agent)?;
        let name = name(id, n)?;
        for path in [
            self.waiting(agent, &name),
            self.taken(agent, &name),
            self.withdrawn(&name),
        ] {
            match fs::remove_file(path) {
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rig() -> (tempfile::TempDir, Files) {
        let d = tempfile::tempdir().unwrap();
        let f = Files::new(&d.path().join("handoffs"));
        (d, f)
    }

    fn run(script: &Path, args: &[&str]) -> (i32, String) {
        let out = std::process::Command::new(script)
            .args(args)
            .output()
            .unwrap();
        let text = String::from_utf8(out.stdout).unwrap();
        (out.status.code().unwrap(), text)
    }

    #[test]
    fn the_script_prints_the_words_once_to_the_agent_they_are_for() {
        let (_d, f) = rig();
        let take = f.install_take().unwrap();
        f.put("eng1", "01A", 1, "the words").unwrap();
        let (code, said) = run(&take, &["eng2", "01A.1"]);
        assert_eq!(code, 0);
        assert!(!said.contains("the words"), "not eng2's: {said}");
        assert_eq!(run(&take, &["eng1", "01A.1"]), (0, "the words".into()));
        let (code, again) = run(&take, &["eng1", "01A.1"]);
        assert_eq!(code, 0);
        assert!(
            again.starts_with("This message is already in hand"),
            "{again}"
        );
        assert_eq!(f.look("eng1", "01A", 1).unwrap(), Place::Taken);
    }

    #[test]
    fn the_script_and_the_folders_refuse_a_name_that_points_elsewhere() {
        let (d, f) = rig();
        let take = f.install_take().unwrap();
        fs::write(d.path().join("secret.md"), "secret").unwrap();
        for args in [
            ["../..", "secret"],
            ["eng1", "../../../secret"],
            ["", "01A.1"],
            ["-x", "01A.1"],
            ["eng1", ""],
        ] {
            let (code, said) = run(&take, &args);
            assert_eq!(code, 64, "{args:?}");
            assert!(!said.contains("secret"), "{args:?}");
        }
        assert!(f.put("../x", "01A", 1, "w").is_err());
        assert!(f.put("eng1", "../01A", 1, "w").is_err());
        assert!(f.withdraw("eng1", "a/b", 1, true).is_err());
    }

    #[test]
    fn a_withdrawn_or_taken_attempt_is_never_written_again() {
        let (_d, f) = rig();
        f.put("eng1", "01A", 1, "one").unwrap();
        assert_eq!(
            f.withdraw("eng1", "01A", 1, false).unwrap(),
            Place::Withdrawn
        );
        f.put("eng1", "01A", 1, "again").unwrap();
        assert_eq!(f.take("eng1", "01A", 1).unwrap(), None);
        f.put("eng1", "01A", 2, "two").unwrap();
        assert_eq!(f.take("eng1", "01A", 2).unwrap().as_deref(), Some("two"));
        f.put("eng1", "01A", 2, "again").unwrap();
        assert_eq!(f.take("eng1", "01A", 2).unwrap(), None);
    }

    #[test]
    fn a_taken_file_is_withdrawn_only_after_the_turn() {
        let (_d, f) = rig();
        f.put("eng1", "01A", 1, "one").unwrap();
        f.take("eng1", "01A", 1).unwrap().unwrap();
        assert_eq!(f.withdraw("eng1", "01A", 1, false).unwrap(), Place::Taken);
        assert_eq!(
            f.withdraw("eng1", "01A", 1, true).unwrap(),
            Place::Withdrawn
        );
        f.delete("eng1", "01A", 1).unwrap();
        f.delete("eng1", "01A", 1).unwrap();
        assert_eq!(f.look("eng1", "01A", 1).unwrap(), Place::Nowhere);
    }

    #[test]
    fn when_an_agent_and_yoke_reach_for_a_file_together_one_of_them_gets_it() {
        let (_d, f) = rig();
        for n in 0..200 {
            f.put("eng1", "01A", n, "words").unwrap();
            let start = std::sync::Barrier::new(2);
            let (words, place) = std::thread::scope(|s| {
                let taker = s.spawn(|| {
                    start.wait();
                    f.take("eng1", "01A", n).unwrap()
                });
                start.wait();
                let place = f.withdraw("eng1", "01A", n, false).unwrap();
                (taker.join().unwrap(), place)
            });
            let expected = if words.is_some() {
                Place::Taken
            } else {
                Place::Withdrawn
            };
            assert_eq!(place, expected, "round {n}");
        }
    }
}
