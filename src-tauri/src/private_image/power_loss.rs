//! Copies made-up files into private images over and over, saying each step once it is done, until the
//! Mac loses power; and afterwards checks that everything said to be done is there. The command is
//! `examples/power-loss.rs`, which says how a person runs it.
//!
//! What is said is read on another Mac, since this one's own record could be lost with the power. It
//! can be behind what was done, never ahead, so the check asks only for what was said.

use super::move_in::{project_sources, Roots, Step, INCOMING};
use super::second::{copy_twice, Which};
use super::{close, flush, flush_names, open, settle, there, Disk, Keys, Place, State};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

const PROJECT: &str = "p-1";
const ACCOUNT: &str = "acct-1";

/// How many earlier rounds stay on the disk, so the last ones said to be done are still there.
const EARLIER: u32 = 3;

/// Whether this is CI's Mac, in the step that asks for the real `hdiutil`.
pub fn real_allowed(var: impl Fn(&str) -> Option<String>) -> bool {
    var("GITHUB_ACTIONS").as_deref() == Some("true")
        && var("YOKE_REAL_HDIUTIL").as_deref() == Some("1")
}

/// Keys in files of their own, each on the disk before it counts as saved. The keys only open made-up
/// files, and a Mac reached over ssh often can't use its Keychain: whether the Keychain itself keeps a
/// key through a power cut isn't tested.
pub struct FileKeys(PathBuf);

impl FileKeys {
    pub fn new(dir: &Path) -> Result<Self, String> {
        let keys = dir.join("keys");
        std::fs::create_dir_all(&keys).map_err(|e| format!("couldn't make a key folder: {e}"))?;
        flush_names(dir)?;
        Ok(Self(keys))
    }
    fn file(&self, id: &str) -> PathBuf {
        self.0.join(id.replace('/', "_"))
    }
}

impl Keys for FileKeys {
    fn get(&self, id: &str) -> Result<Option<Vec<u8>>, String> {
        match std::fs::read(self.file(id)) {
            Ok(key) => Ok(Some(key)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("couldn't read a key: {e}")),
        }
    }
    fn set(&self, id: &str, key: &[u8]) -> Result<(), String> {
        use std::io::Write;
        let failed = |e: std::io::Error| format!("couldn't save a key: {e}");
        let mut new = tempfile::NamedTempFile::new_in(&self.0).map_err(failed)?;
        new.write_all(key)
            .and_then(|()| new.as_file().sync_all())
            .map_err(failed)?;
        new.persist(self.file(id)).map_err(|e| failed(e.error))?;
        flush_names(&self.0)
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        match std::fs::remove_file(self.file(id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("couldn't delete a key: {e}"))
            }
            _ => flush_names(&self.0),
        }
    }
}

/// The made-up files by their path, the chat `megabytes` long and a picture a quarter of that: the same each time, so the check
/// knows them without having to trust the disk. A folder's name is also its name in an image.
fn originals(megabytes: usize) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut all = BTreeMap::new();
    let mut add = |path: String, bytes: Vec<u8>| all.insert(PathBuf::from(path), bytes);
    let mut chat = Vec::new();
    let mut n = 0;
    while chat.len() < megabytes << 20 {
        chat.extend(format!("{{\"n\":{n},\"text\":\"made-up words\"}}\n").bytes());
        n += 1;
    }
    // As a kill leaves one.
    chat.extend(b"{\"n\":");
    add(format!("app/threads/{PROJECT}.jsonl"), chat);
    let picture = (0..(1u32 << 14) + ((megabytes as u32) << 18))
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 24) as u8);
    add(
        format!("app/library/{PROJECT}/files/a.pdf"),
        picture.collect(),
    );
    add(format!("app/channels/{PROJECT}.json"), Vec::new());
    for i in 0..10 + 2 * megabytes {
        let path = format!("yoke/outbox/{PROJECT}/sent/{i}.md");
        add(path, format!("made-up reply {i}\n").into_bytes());
    }
    let canvas = format!("folder/{}/b-1/c.excalidraw", crate::canvas::DIR);
    add(canvas, b"{\"made\":\"up\"}".to_vec());
    all
}

/// Every file in `dir`, by its path there.
fn read(dir: &Path) -> Result<BTreeMap<PathBuf, Vec<u8>>, String> {
    fn walk(
        at: &Path,
        base: &Path,
        all: &mut BTreeMap<PathBuf, Vec<u8>>,
    ) -> Result<(), std::io::Error> {
        for e in std::fs::read_dir(at)? {
            let p = e?.path();
            if p.is_dir() {
                walk(&p, base, all)?;
            } else {
                let name = p.strip_prefix(base).expect("in it").into();
                all.insert(name, std::fs::read(&p)?);
            }
        }
        Ok(())
    }
    let mut all = BTreeMap::new();
    walk(dir, dir, &mut all).map_err(|e| format!("couldn't read {}: {e}", dir.display()))?;
    Ok(all)
}

/// Whether `dir` holds `want`, no more and no less.
fn same(dir: &Path, want: &BTreeMap<PathBuf, Vec<u8>>) -> Result<(), String> {
    let got = read(dir)?;
    match (want.keys().chain(got.keys())).find(|p| want.get(*p) != got.get(*p)) {
        Some(p) => Err(format!("{} isn't as it was", dir.join(p).display())),
        None => Ok(()),
    }
}

fn place(dir: &Path, round: u32) -> Result<Place, String> {
    let data = dir.join(format!("round-{round}"));
    Place::project(&data, PROJECT, "power-loss", ACCOUNT)
}

/// The rounds on the disk, oldest first.
fn rounds(dir: &Path) -> Result<Vec<u32>, String> {
    let failed = |e| format!("couldn't look in {}: {e}", dir.display());
    let mut all = Vec::new();
    for e in std::fs::read_dir(dir).map_err(failed)? {
        let name = e.map_err(failed)?.file_name();
        let n = name.to_str().and_then(|n| n.strip_prefix("round-"));
        all.extend(n.and_then(|n| n.parse::<u32>().ok()));
    }
    all.sort_unstable();
    Ok(all)
}

/// Copies in rounds, each into new images in `dir`, telling `say` of every step once it is done. It
/// goes on until `say` fails, or something else does.
pub fn run(
    dir: &Path,
    megabytes: usize,
    keys: &dyn Keys,
    disk: &dyn Disk,
    say: &dyn Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    let mac = dir.join("originals");
    let want = originals(megabytes);
    if there(&mac)? {
        same(&mac, &want)?;
    } else {
        // Under another name until they are whole, so a cut here leaves nothing half made in use.
        let new = dir.join("originals.new");
        if there(&new)? {
            std::fs::remove_dir_all(&new).map_err(|e| e.to_string())?;
        }
        for (path, bytes) in &want {
            let at = new.join(path);
            std::fs::create_dir_all(at.parent().expect("in a folder"))
                .and_then(|()| std::fs::write(&at, bytes))
                .map_err(|e| format!("couldn't write {}: {e}", at.display()))?;
        }
        flush(&new)
            .and_then(|()| std::fs::rename(&new, &mac))
            .map_err(|e| format!("couldn't keep the originals: {e}"))?;
        flush_names(dir)?;
    }
    // No made-up message has a picture, but the folder those are in must be there.
    let temp = mac.join("temp");
    std::fs::create_dir_all(&temp).map_err(|e| format!("couldn't make {}: {e}", temp.display()))?;
    say(&format!("originals {megabytes}"))?;

    let mut round = rounds(dir)?.last().map_or(1, |n| n + 1);
    loop {
        for old in rounds(dir)? {
            if old + EARLIER < round {
                let old = dir.join(format!("round-{old}"));
                std::fs::remove_dir_all(old).map_err(|e| format!("an old round: {e}"))?;
            }
        }
        let place = place(dir, round)?;
        let (app, yoke, folder) = (mac.join("app"), mac.join("yoke"), mac.join("folder"));
        let roots = Roots {
            app: &app,
            yoke: &yoke,
            folder: Some(&folder),
            temp: &temp,
        };
        let sources = project_sources(&roots, PROJECT, ACCOUNT, None)?;
        let twice = copy_twice(&place, keys, disk, PROJECT, &sources, &|which, step| {
            say(&format!("round {round} {which:?} {step:?}"))
        })?;
        drop(twice);
        close(&place, disk, true).map_err(|e| format!("couldn't close: {e:?}"))?;
        round += 1;
    }
}

const STEPS: [Step; 5] = [
    Step::Opened,
    Step::Cleared,
    Step::Copied,
    Step::Closed,
    Step::Reopened,
];

/// What `log`, all that [`run`] said, says was done.
struct Said {
    megabytes: usize,
    /// The last step of each copy of each round.
    done: BTreeMap<(u32, Which), Step>,
}

fn said(log: &str) -> Result<Said, String> {
    let (mut megabytes, mut done) = (None, BTreeMap::new());
    // A last line with no end was cut off, and may not say what it seems to.
    let whole = log.rfind('\n').map_or("", |end| &log[..end]);
    for line in whole.lines() {
        let words: Vec<&str> = line.split_whitespace().collect();
        let step = |name: &str| STEPS.into_iter().find(|s| format!("{s:?}") == name);
        let known = match words[..] {
            ["originals", n] => n.parse().ok().map(|n| megabytes = Some(n)),
            ["round", n, which, name] => {
                let which = match which {
                    "First" => Some(Which::First),
                    "Second" => Some(Which::Second),
                    _ => None,
                };
                (n.parse().ok().zip(which).zip(step(name))).map(|(copy, step)| {
                    done.insert(copy, step);
                })
            }
            _ => None,
        };
        known.ok_or_else(|| format!("the log has a line this doesn't know: {line:?}"))?;
    }
    match megabytes {
        Some(megabytes) if !done.is_empty() => Ok(Said { megabytes, done }),
        _ => Err("the log has no step in it, so there is nothing to check".into()),
    }
}

/// Checks `dir` against `log`: the originals are as they were; every image said to be there opens with
/// its key; every copy said to be on the disk is whole, file by file; and whatever else a cut left can
/// be cleared. The last round said to have begun is looked at, the one before it, and any after.
/// Everything is closed at the end.
pub fn check(dir: &Path, log: &str, keys: &dyn Keys, disk: &dyn Disk) -> Result<String, String> {
    let said = said(log)?;
    let want = originals(said.megabytes);
    same(&dir.join("originals"), &want)?;
    let last = said.done.keys().map(|(round, _)| *round).max().unwrap_or(0);
    let mut look: Vec<u32> = said.done.keys().map(|(round, _)| *round).collect();
    look.extend(rounds(dir)?);
    look.retain(|round| round + 1 >= last);
    look.sort_unstable();
    look.dedup();
    let (mut opened, mut whole) = (0, 0);
    for round in look {
        let first = place(dir, round)?;
        let second = first.second();
        for (which, place) in [(Which::First, first), (Which::Second, second)] {
            let named = |e: String| format!("round {round}, {which:?} copy: {e}");
            let shut = || close(&place, disk, true).map_err(|e| named(format!("{e:?}")));
            // A kill, unlike a power cut, leaves it open.
            shut()?;
            let is = settle(&place, keys, disk).map_err(named)?;
            let Some(step) = said.done.get(&(round, which)) else {
                match is {
                    State::None | State::Closed => continue,
                    is => return Err(named(format!("{is:?}"))),
                }
            };
            open(&place, keys, disk).map_err(named)?;
            opened += 1;
            let found = match matches!(step, Step::Opened | Step::Cleared) {
                true => Ok(()),
                false => {
                    whole += 1;
                    same(&place.at.join(INCOMING).join(PROJECT), &want)
                }
            };
            shut()?;
            found.map_err(named)?;
        }
    }
    Ok(format!(
        "PASS: the originals are as they were, {opened} images opened, {whole} copies are whole"
    ))
}
