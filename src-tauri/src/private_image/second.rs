//! The second encrypted copy of a moved project's files. It is made from the originals, not from the
//! first copy, in an image with a key of its own ([`Place::second`]), so nothing wrong with one is in
//! the other. No readable original may be deleted before both are made and compared. From then on
//! the second is kept for [`KEPT_DAYS`], and only then deleted.

use super::move_in::{close_unforced, copy_until, differs, Copied, Source, Step, FILES};
use super::{check_mark, close, flush_names, settled, there, unmount, Disk, Keys, Place, State};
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
}

impl Twice {
    /// Notes that the originals go from `now` on, which is when the second copy's days start. Call it
    /// before the first original is deleted: from here on no copy replaces the second, and without
    /// it the second is never deleted.
    pub fn keep_from(&self, now: SystemTime) -> Result<(), String> {
        let mut all = kept(&self.kept)?;
        let now = (now.duration_since(UNIX_EPOCH))
            .map_err(|_| "the Mac's clock is wrong".to_string())?
            .as_secs();
        all.insert(self.project.clone(), now);
        write_kept(&self.kept, &all)
    }
}

/// Copies `sources` of `project` into `place`'s image and then into its second one, each closed,
/// opened again and compared as [`super::move_in::copy_in`] says. `seen` is told of each step of each
/// copy, and stops the copying with an error.
///
/// The first image is left as `copy_in` leaves it, and the second closed, also when this fails. A
/// kill can leave the second open: [`close`] it too, wherever the first is closed.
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
    if kept(&file)?.contains_key(project) {
        return Err("the second copy is being kept, and can't be made again".into());
    }
    let one = copy_until(place, keys, disk, project, sources, &|s| {
        seen(Which::First, s)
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
    Ok(Twice {
        first: one,
        second: other,
        kept: file,
        project: project.into(),
    })
}

/// Deletes the second image and its key once every project's copy in it was kept for [`KEPT_DAYS`],
/// and says whether it did. It stays while the first image isn't open with the files in use in it and
/// its key in the Keychain: until that is seen, the second may be the last. A stop anywhere is
/// finished by the next call.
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
    let over = |from: &u64| {
        let end = Duration::from_secs(from.saturating_add(KEPT_DAYS * 24 * 60 * 60));
        now.duration_since(UNIX_EPOCH).is_ok_and(|now| now >= end)
    };
    if all.is_empty() || !all.values().all(over) {
        return Ok(false);
    }
    let _first = place.hold()?;
    let whole = settled(place, keys, disk)? == State::Open
        && check_mark(place).is_ok()
        && there(&place.at.join(FILES))?;
    if !whole {
        return Ok(false);
    }

    let _second = second.hold()?;
    settled(&second, keys, disk)?;
    unmount(&second, disk, &second.bundle, false)
        .map_err(|e| format!("the second copy couldn't be closed: {e:?}"))?;
    let failed = |e| format!("couldn't delete the second copy: {e}");
    if there(&second.bundle)? {
        std::fs::remove_dir_all(&second.bundle).map_err(failed)?;
    }
    keys.delete(&second.id()?)?;
    // Last: while it is there, the next call goes on from wherever this one stopped.
    std::fs::remove_file(&file).map_err(failed)?;
    Ok(true)
}

/// The file beside the second image with when each project's originals went, in seconds since 1970.
fn kept_file(second: &Place) -> PathBuf {
    second.bundle.with_extension("kept")
}

/// One that can't be read is an error, so nothing is deleted or copied over because of it.
fn kept(file: &Path) -> Result<BTreeMap<String, u64>, String> {
    if !there(file)? {
        return Ok(BTreeMap::new());
    }
    let cant = |e: String| format!("couldn't read {}: {e}", file.display());
    let bytes = std::fs::read(file).map_err(|e| cant(e.to_string()))?;
    serde_json::from_slice(&bytes).map_err(|e| cant(e.to_string()))
}

fn write_kept(file: &Path, all: &BTreeMap<String, u64>) -> Result<(), String> {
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
