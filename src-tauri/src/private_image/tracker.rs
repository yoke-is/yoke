//! Where a moved project's tracker may be. `bd` looks for a `.beads` in each folder above the one it
//! runs in, so below a folder with a tracker of its own a closed image could show that tracker's
//! tasks as the project's, and a command could write to it.
//!
//! Nothing moves a tracker yet. What does gets both paths from [`spot`], which looks before it gives
//! them. `docs/private-image-tracker.md` has the other conditions.

use super::{move_in::FILES, there, Disk, Place};
use std::path::{Path, PathBuf};

/// What `bd` keeps a tracker in.
const BEADS: &str = ".beads";

/// The two places a tracker's move writes to, found to be below no other tracker, with no link left
/// in the folders that lead to them.
#[derive(Debug, PartialEq)]
pub struct Spot {
    image: PathBuf,
    link: PathBuf,
}

impl Spot {
    /// The folder in the image the tracker goes in.
    pub fn image(&self) -> &Path {
        &self.image
    }
    /// The project's `.beads`, which becomes a link to it.
    pub fn link(&self) -> &Path {
        &self.link
    }
}

/// Where the tracker of the project in `folder` goes in `place`'s image, which must be open: closed,
/// its own top folder can't be looked in. Refuses when a folder above either place has a tracker, and
/// when it can't tell. Only reads. A tracker can come later, so ask right before writing.
pub fn spot(place: &Place, disk: &dyn Disk, folder: &Path) -> Result<Spot, String> {
    if !disk.mounted(&place.at) {
        return Err("the image isn't open".into());
    }
    let mut image = real(&place.at)?;
    for part in [FILES, "tracker"] {
        image.push(part);
        // A link here would lead the tracker out of the image.
        if there(&image)? && !std::fs::symlink_metadata(&image).is_ok_and(|is| is.is_dir()) {
            return Err(format!("{} isn't a folder", image.display()));
        }
    }
    let folder = real(folder)?;
    // The project's own `.beads` is the tracker to move, so its folder isn't looked in.
    for path in [&image, &folder] {
        for above in path.ancestors().skip(1) {
            if there(&above.join(BEADS))? {
                return Err(format!(
                    "{} has a task tracker, and {} is inside it",
                    above.display(),
                    path.display()
                ));
            }
        }
    }
    Ok(Spot {
        image,
        link: folder.join(BEADS),
    })
}

/// The path of the folder `at` with every link in it followed.
fn real(at: &Path) -> Result<PathBuf, String> {
    at.canonicalize()
        .map_err(|e| format!("couldn't find {}: {e}", at.display()))
}
