//! Copies a moved project's own files into their private images, and checks the copies: the
//! project's into the project's image, and direct messages and unsent sketches into the account's,
//! so someone taken out of a project keeps those. Originals are only read here, never changed or
//! deleted, and stay the ones in use.
//!
//! Files that hold several projects at once, and the tracker, aren't in these lists.

use super::{close, flush, make_until, open, there, Closing, Disk, Keys, Place, State};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Where in an image a copy waits until it is taken into use, in a folder per project.
const INCOMING: &str = "incoming";

/// Where in an image the files in use are. A copy never touches one that is there: by then it may
/// be the only one.
const FILES: &str = "files";

/// The folders on this Mac a project's files are in.
pub struct Roots<'a> {
    /// Yoke's data folder.
    pub app: &'a Path,
    /// `~/.yoke`.
    pub yoke: &'a Path,
    /// The project's own folder, when it is on this Mac.
    pub folder: Option<&'a Path>,
}

/// A file or folder to copy, and its path in the image.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub from: PathBuf,
    pub to: PathBuf,
}

/// What belongs to `project` alone and holds its words, for its image. `account` is whose image it
/// is: what Memory found for someone else on this Mac isn't theirs to have. `room` is the project's
/// room on its server, when it has one.
pub fn project_sources(
    roots: &Roots,
    project: &str,
    account: &str,
    room: Option<&str>,
) -> Result<Vec<Source>, String> {
    for id in [project, account].into_iter().chain(room) {
        named(id)?;
    }
    let app = [
        format!("threads/{project}.jsonl"),
        format!("threads/agent-audit/{project}.json"),
        format!("library/{project}"),
        format!("memory/{project}.json"),
        format!("memory/transcripts-{project}.json"),
        format!("memory-accounts/{account}/memory/{project}.json"),
        format!("memory-accounts/{account}/memory/transcripts-{project}.json"),
        format!("saved-memories/{project}"),
        format!("reply-review-pending/{project}"),
        format!("rooms/{project}.json"),
        format!("item-rooms/{project}.json"),
        // Channels have names, and a short message can be guessed from its hash in the audit log.
        format!("channels/{project}.json"),
        format!("channels/{project}.jsonl"),
        format!("audit/{project}.jsonl"),
    ];
    let mut yoke = vec![format!("outbox/{project}"), format!("sessions/{project}")];
    yoke.extend(room.map(|r| format!("yoked/projects/{r}.jsonl")));
    let mut all = under(roots.app, "app", app)?;
    all.extend(under(roots.yoke, "yoke", yoke)?);
    if let Some(folder) = roots.folder {
        all.extend(under(folder, "folder", [crate::canvas::DIR.to_string()])?);
    }
    Ok(all)
}

/// What is a person's own in `project`, for their account's image.
pub fn direct_sources(roots: &Roots, project: &str) -> Result<Vec<Source>, String> {
    named(project)?;
    let sketches = crate::canvas::scene_sha(project);
    let app = [
        format!("dm/{project}"),
        format!("sketches/draft-{sketches}.json"),
        format!("sketches/history/{sketches}"),
    ];
    under(roots.app, "app", app)
}

/// An id must name one thing in a folder: an empty one would name the folder, and all in it.
fn named(id: &str) -> Result<(), String> {
    match crate::memory_store::safe(id) {
        true => Ok(()),
        false => Err(format!("{id:?} can't name a file")),
    }
}

/// `paths` in the folder `root`, which must be there: a missing one, on a disk that isn't plugged in
/// say, would pass for a project with no files. So must no folder on the way be a link, which could
/// lead to files that aren't the project's.
fn under(
    root: &Path,
    name: &str,
    paths: impl IntoIterator<Item = String>,
) -> Result<Vec<Source>, String> {
    let folder = |at: &Path| match std::fs::symlink_metadata(at) {
        Ok(is) if is.is_dir() => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && at != root => Ok(false),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("couldn't look for {}: {e}", at.display()))
        }
        _ => Err(format!("{} isn't a folder", at.display())),
    };
    folder(root)?;
    (paths.into_iter())
        .map(|p| {
            let mut at = root.to_path_buf();
            for part in Path::new(&p).parent().into_iter().flatten() {
                at.push(part);
                if !folder(&at)? {
                    break;
                }
            }
            Ok(Source {
                from: root.join(&p),
                to: Path::new(name).join(&p),
            })
        })
        .collect()
}

/// One step of [`copy_in`], in order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    /// The image is there and open.
    Opened,
    /// What an earlier copy left is gone.
    Cleared,
    /// Every file is copied and flushed.
    Copied,
    /// The image is closed and flushed to the disk.
    Closed,
    /// It is open again, with its key from the Keychain.
    Reopened,
}

/// How much was copied and found the same.
#[derive(Debug, PartialEq)]
pub struct Copied {
    pub files: usize,
    pub bytes: u64,
}

/// Copies `sources` of `project` into `place`'s image, made if there is none, then closes it, opens
/// it again and compares every file with its original. What writes the originals must be stopped
/// first: one that changed meanwhile fails the copy. The image is left open.
///
/// A stop anywhere leaves the originals as they were, and the next run starts the copy again.
pub fn copy_in(
    place: &Place,
    keys: &dyn Keys,
    disk: &dyn Disk,
    project: &str,
    sources: &[Source],
) -> Result<Copied, String> {
    copy_until(place, keys, disk, project, sources, &|_| Ok(()))
}

/// [`copy_in`], with `stop` asked after each step whether to go on: a test stands in for a kill there.
pub(super) fn copy_until(
    place: &Place,
    keys: &dyn Keys,
    disk: &dyn Disk,
    project: &str,
    sources: &[Source],
    stop: &dyn Fn(Step) -> Result<(), String>,
) -> Result<Copied, String> {
    named(project)?;
    match make_until(place, keys, disk, &|_| Ok(()))? {
        State::Closed | State::Open => open(place, keys, disk)?,
        State::KeyMissing => return Err("the image's key isn't in the Keychain".into()),
        State::ImageMissing => return Err("the image can't be found".into()),
        State::None => return Err("the image wasn't made".into()),
    }
    stop(Step::Opened)?;

    for s in sources {
        if there(&place.at.join(FILES).join(&s.to))? {
            return Err(format!("{} is in the image already", s.to.display()));
        }
    }
    let incoming = place.at.join(INCOMING).join(project);
    if there(&incoming)? {
        std::fs::remove_dir_all(&incoming)
            .map_err(|e| format!("couldn't clear an earlier copy: {e}"))?;
    }
    stop(Step::Cleared)?;

    let failed = |e| format!("couldn't write in the image: {e}");
    std::fs::create_dir_all(&incoming).map_err(failed)?;
    for s in sources {
        if there(&s.from)? {
            let to = incoming.join(&s.to);
            std::fs::create_dir_all(to.parent().expect("in a folder")).map_err(failed)?;
            copy(&s.from, &to)?;
        }
    }
    flush(&place.at.join(INCOMING))
        .and_then(|()| std::fs::File::open(&place.at)?.sync_all())
        .map_err(|e| format!("couldn't flush the copy: {e}"))?;
    stop(Step::Copied)?;

    close_unforced(place, disk)?;
    flush(&place.bundle).map_err(|e| format!("couldn't flush the image to the disk: {e}"))?;
    stop(Step::Closed)?;

    open(place, keys, disk)?;
    stop(Step::Reopened)?;
    compare(&incoming, sources)
}

/// Closes the image without cutting anyone off. macOS itself can look at new files for a moment, so
/// one in use is tried again for a second.
fn close_unforced(place: &Place, disk: &dyn Disk) -> Result<(), String> {
    let mut tries = 5;
    loop {
        match close(place, disk, false) {
            Ok(()) => return Ok(()),
            Err(Closing::Busy | Closing::InUse) if tries > 0 => tries -= 1,
            Err(Closing::Failed(e)) => return Err(format!("the image couldn't be closed: {e}")),
            Err(_) => return Err("a program is using the image".into()),
        }
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
}

/// Copies `from`, a file or a folder and all in it. Anything else, a link say, is refused by name:
/// what it leads to may not be the project's, and leaving it out would lose it.
fn copy(from: &Path, to: &Path) -> Result<(), String> {
    let failed = |e| format!("couldn't copy {}: {e}", from.display());
    let kind = (std::fs::symlink_metadata(from).map_err(failed)?).file_type();
    if kind.is_dir() {
        std::fs::create_dir(to).map_err(failed)?;
        for e in std::fs::read_dir(from).map_err(failed)? {
            let name = e.map_err(failed)?.file_name();
            copy(&from.join(&name), &to.join(&name))?;
        }
        Ok(())
    } else if kind.is_file() {
        std::fs::copy(from, to).map(drop).map_err(failed)
    } else {
        Err(format!("{} isn't a file or a folder", from.display()))
    }
}

/// Every file and folder in `path`, by its path from `base`: a file's size and SHA-256, none for a folder.
type Listing = BTreeMap<PathBuf, Option<(u64, String)>>;

fn list(path: &Path, base: &Path, all: &mut Listing) -> Result<(), String> {
    let failed = |e| format!("couldn't read {}: {e}", path.display());
    if !there(path)? {
        return Ok(());
    }
    let is = std::fs::symlink_metadata(path).map_err(failed)?;
    let of = match is.is_dir() {
        true => None,
        false => Some((is.len(), crate::pinned::sha256_file(path)?)),
    };
    all.insert(base.into(), of);
    if is.is_dir() {
        for e in std::fs::read_dir(path).map_err(failed)? {
            let name = e.map_err(failed)?.file_name();
            list(&path.join(&name), &base.join(&name), all)?;
        }
    }
    Ok(())
}

/// Whether the copy in `incoming` holds what `sources` hold now, no more and no less.
fn compare(incoming: &Path, sources: &[Source]) -> Result<Copied, String> {
    let (mut theirs, mut ours) = (Listing::new(), Listing::new());
    for s in sources {
        list(&s.from, &s.to, &mut theirs)?;
        list(&incoming.join(&s.to), &s.to, &mut ours)?;
    }
    let differs = (theirs.keys().chain(ours.keys())).find(|p| theirs.get(*p) != ours.get(*p));
    if let Some(path) = differs {
        return Err(format!(
            "{} in the image isn't the same as its original",
            path.display()
        ));
    }
    let files: Vec<u64> = ours.values().flatten().map(|(size, _)| *size).collect();
    Ok(Copied {
        files: files.len(),
        bytes: files.iter().sum(),
    })
}
