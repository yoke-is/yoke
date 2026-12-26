//! The second encrypted copy of a moved project's files. It is made from the originals, not from the
//! first copy, in an image with a key of its own ([`Place::second`]), so nothing wrong with one is in
//! the other. No readable original may be deleted, or have the project's part taken out of it, before
//! both are made and compared. From then on no copy replaces the second, and nothing here deletes it:
//! that takes proof that the key saved for the first still opens it, which an image that is already
//! open doesn't give.

use super::move_in::{close_unforced, copy_until, differs, Copied, Source, Step};
use super::{close, flush_names, there, Disk, Keys, Place};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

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
    /// Notes that the originals go from `now` on. Call it before the first original is deleted or
    /// has the project's part taken out ([`super::move_in::take_out`]): from here on no copy
    /// replaces the second.
    pub fn keep_from(&self, now: SystemTime) -> Result<(), String> {
        let mut all = kept(&self.kept)?;
        let gone = (now.duration_since(UNIX_EPOCH))
            .map_err(|_| "the Mac's clock is wrong".to_string())?
            .as_secs();
        all.insert(self.project.clone(), gone);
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
        // Again now that the first image is held: no other `Twice` is left to note that they go.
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
    Ok(Twice {
        first: one,
        second: other,
        kept: file,
        project: project.into(),
    })
}

/// The file beside the second image with each project whose originals went, and when, in seconds
/// since 1970.
fn kept_file(second: &Place) -> PathBuf {
    second.bundle.with_extension("kept")
}

/// One that can't be read is an error, so nothing is copied over because of it.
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
