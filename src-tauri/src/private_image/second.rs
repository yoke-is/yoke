//! The second encrypted copy of a moved project's files. It is made from the originals, not from the
//! first copy, in an image with a key of its own ([`Place::second`]), so nothing wrong with one is in
//! the other. No readable original may be deleted, or have the project's part taken out of it, before
//! both are made and compared. From then on no copy replaces the second, which is kept for
//! [`KEPT_DAYS`] and only then deleted.

use super::move_in::{close_unforced, copy_until, differs, Copied, Source, Step, FILES, INCOMING};
use super::{check_mark, close, flush_names, outlast_macos, settled, there, unmount};
use super::{Disk, Keys, Place, State};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// How long the second copy outlives the originals.
pub const KEPT_DAYS: u64 = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Which {
    First,
    Second,
}

/// Both copies, compared with the same originals. While this is kept, no other copy starts in either
/// image.
#[derive(Debug)]
#[must_use = "dropping it lets another copy replace what it vouches for"]
pub struct Twice {
    pub first: Copied,
    pub second: Copied,
    kept: PathBuf,
    project: String,
    files: Vec<PathBuf>,
}

/// A project whose originals went.
#[derive(serde::Serialize, serde::Deserialize)]
struct Kept {
    /// When they went, in seconds since 1970.
    gone: u64,
    /// What was copied, by its path in [`FILES`] once it is in use.
    files: Vec<PathBuf>,
}

impl Twice {
    /// Notes that the originals go from `now` on, which is when the second copy's days start. Call it
    /// before the first original is deleted or has the project's part taken out
    /// ([`super::move_in::take_out`]): from here on no copy replaces the second, and without it the
    /// second is never deleted.
    pub fn keep_from(&self, now: SystemTime) -> Result<(), String> {
        let mut all = kept(&self.kept)?;
        let gone = (now.duration_since(UNIX_EPOCH))
            .map_err(|_| "the Mac's clock is wrong".to_string())?
            .as_secs();
        let files = self.files.clone();
        all.insert(self.project.clone(), Kept { gone, files });
        write_kept(&self.kept, &all)
    }
}

/// Copies `sources` of `project` into `place`'s image and then into its second one, each closed,
/// opened again and compared as [`super::move_in::copy_in`] says. `seen` is told of each step of each
/// copy, and stops the copying with an error.
///
/// The first image is left as `copy_in` leaves it. The second is closed once its own copy ends, well
/// or not; a failure before that leaves it as it was. A kill can leave it open: [`close`] it too,
/// wherever the first is closed.
pub fn copy_twice(
    place: &Place,
    keys: &dyn Keys,
    disk: &dyn Disk,
    project: &str,
    sources: &[Source],
    seen: &dyn Fn(Which, Step) -> Result<(), String>,
) -> Result<Twice, String> {
    let second = place.second();
    let file = kept_file(&second);
    // Its originals may be gone, and a new copy would start by clearing this one.
    let free = || match kept(&file)?.contains_key(project) {
        true => Err("the second copy is being kept, and can't be made again".to_string()),
        false => Ok(()),
    };
    // Before an image is made for nothing.
    free()?;
    let one = copy_until(place, keys, disk, project, sources, &|s| {
        seen(Which::First, s)?;
        // Again now that the first image is held: no other `Twice` is left to start its days.
        match s {
            Step::Opened => free(),
            _ => Ok(()),
        }
    })?;
    let other = copy_until(&second, keys, disk, project, sources, &|s| {
        seen(Which::Second, s)
    })
    .and_then(|other| {
        // Each was compared at its own time, so an original that changed in between passes both.
        if let Some(path) = differs(&one.all, &other.all) {
            return Err(format!("{} changed between the copies", path.display()));
        }
        close_unforced(&second, disk)?;
        Ok(other)
    })
    .map_err(|why| match close(&second, disk, true) {
        Ok(()) => format!("the second copy: {why}"),
        Err(e) => format!("the second copy: {why}, and it couldn't be closed: {e:?}"),
    })?;
    // A file that holds other projects can be there with nothing of this one's to copy.
    let files = (sources.iter().map(|s| &s.to))
        .filter(|to| one.all.contains_key(*to))
        .cloned()
        .collect();
    Ok(Twice {
        first: one,
        second: other,
        kept: file,
        project: project.into(),
        files,
    })
}

/// Deletes the second image and its key once every project's copy in it was kept for [`KEPT_DAYS`],
/// and says whether it did. It stays while the first image isn't open with every such project's files
/// in use in it, and unless the key saved for that image now is seen to open it: an image that is open
/// already stays readable after its key went bad, and the second may then be the last to open again.
/// The first is never closed to find out, since a bad key would lock away what was written since. A
/// stop anywhere is finished by the next call.
pub fn drop_second(
    place: &Place,
    keys: &dyn Keys,
    disk: &dyn Disk,
    now: SystemTime,
) -> Result<bool, String> {
    let second = place.second();
    let file = kept_file(&second);
    if !there(&file)? {
        return Ok(false);
    }
    let _copying = second.hold_as("copying", "files are being copied into the image already")?;
    // Read once no copy can add to it.
    let all = kept(&file)?;
    let over = |k: &Kept| {
        let end = Duration::from_secs(k.gone.saturating_add(KEPT_DAYS * 24 * 60 * 60));
        now.duration_since(UNIX_EPOCH).is_ok_and(|now| now >= end)
    };
    if all.is_empty() || !all.values().all(over) {
        return Ok(false);
    }
    let _first = place.hold()?;
    if settled(place, keys, disk)? != State::Open || check_mark(place).is_err() {
        return Ok(false);
    }
    for (project, k) in &all {
        if !in_use(place, project, k)? {
            return Ok(false);
        }
    }

    let _second = second.hold()?;
    settled(&second, keys, disk)?;
    // Not `close_unforced`, which takes the hold that has to last until the copy is gone.
    outlast_macos(disk, || unmount(&second, disk, &second.bundle, false))
        .map_err(|e| format!("the second copy couldn't be closed: {e:?}"))?;
    // Last before anything goes, so it is about the key as it is now.
    let Some(key) = keys.get(&place.id()?)? else {
        return Ok(false);
    };
    if !(disk.unlocks(&place.bundle, &key))
        .map_err(|e| format!("couldn't try the first image's key: {e}"))?
    {
        return Err(
            "the key in the Keychain doesn't open the first image: the second copy stays".into(),
        );
    }
    let failed = |e| format!("couldn't delete the second copy: {e}");
    if there(&second.bundle)? {
        std::fs::remove_dir_all(&second.bundle).map_err(failed)?;
    }
    keys.delete(&second.id()?)?;
    // Last: while it is there, the next call goes on from wherever this one stopped.
    std::fs::remove_file(&file).map_err(failed)?;
    Ok(true)
}

/// Whether the project's files in the first image are the ones in use: none still wait where a copy
/// put them, and what was copied is there. One of its paths is enough, since a person can have
/// deleted the others since.
fn in_use(place: &Place, project: &str, kept: &Kept) -> Result<bool, String> {
    if there(&place.at.join(INCOMING).join(project))? {
        return Ok(false);
    }
    for path in &kept.files {
        if there(&place.at.join(FILES).join(path))? {
            return Ok(true);
        }
    }
    Ok(kept.files.is_empty())
}

/// The file beside the second image with each project whose originals went.
fn kept_file(second: &Place) -> PathBuf {
    second.bundle.with_extension("kept")
}

/// One that can't be read is an error, so nothing is deleted or copied over because of it.
fn kept(file: &Path) -> Result<BTreeMap<String, Kept>, String> {
    if !there(file)? {
        return Ok(BTreeMap::new());
    }
    let cant = |e: String| format!("couldn't read {}: {e}", file.display());
    let bytes = std::fs::read(file).map_err(|e| cant(e.to_string()))?;
    serde_json::from_slice(&bytes).map_err(|e| cant(e.to_string()))
}

fn write_kept(file: &Path, all: &BTreeMap<String, Kept>) -> Result<(), String> {
    use std::io::Write;
    let folder = file.parent().expect("in a folder");
    let failed = |e: std::io::Error| format!("couldn't keep {}: {e}", file.display());
    let mut new = tempfile::NamedTempFile::new_in(folder).map_err(failed)?;
    new.write_all(&serde_json::to_vec(all).map_err(|e| e.to_string())?)
        .and_then(|()| new.as_file().sync_all())
        .map_err(failed)?;
    new.persist(file).map_err(|e| failed(e.error))?;
    flush_names(folder)
}
