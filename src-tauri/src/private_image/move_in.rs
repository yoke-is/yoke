//! Copies a moved project's own files into their private images, and checks the copies: the
//! project's into the project's image, and direct messages and unsent sketches into the account's,
//! so someone taken out of a project keeps those. Copying only reads the originals, which stay the
//! ones in use.
//!
//! Of a file that holds several projects at once, only the project's part is copied ([`shared`]), and
//! [`take_out`] then rewrites the original without it. No original is deleted here. The tracker isn't
//! in these lists.

mod shared;

use super::{
    close, flush, flush_names, make_until, open, there, Closing, Disk, Held, Keys, Place, State,
};
use sha2::Digest;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Where in an image a copy waits until it is taken into use, in a folder per project.
pub(super) const INCOMING: &str = "incoming";

/// Where in an image the files in use are. A copy never touches one that is there: by then it may
/// be the only one.
pub(super) const FILES: &str = "files";

/// The folders on this Mac a project's files are in.
pub struct Roots<'a> {
    /// Yoke's data folder.
    pub app: &'a Path,
    /// `~/.yoke`.
    pub yoke: &'a Path,
    /// The project's own folder, when it is on this Mac.
    pub folder: Option<&'a Path>,
    /// The Mac's folder for temporary files, where a picture pasted in a message is.
    pub temp: &'a Path,
}

/// A file or folder to copy, and its path in the image.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub from: PathBuf,
    pub to: PathBuf,
    /// Whether it was there when it was listed. A project needn't have one of each, but one that
    /// comes or goes later, with its disk say, must not pass for one it never had.
    found: bool,
    /// For a file that holds other projects too, which part is this one's: only that is copied.
    cut: Option<shared::Cut>,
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
        format!("saved-memories/{project}.json"),
        format!("rooms/{project}.json"),
        format!("item-rooms/{project}.json"),
        // Channels have names, and a short message can be guessed from its hash in the audit log.
        format!("channels/{project}.json"),
        format!("channels/{project}.jsonl"),
        format!("audit/{project}.jsonl"),
        format!("ideas/{project}.jsonl"),
        // What the host told its agents to do without asking, in the host's words.
        format!("autonomy-policy/{project}.json"),
        format!("autonomy-policy/{project}.jsonl"),
        // Has its Urgent tasks' labels.
        format!("urgent/{project}.json"),
        // Names memories, whose names are often their words.
        format!("bd-mirror/{project}.json"),
    ];
    let mut yoke = vec![
        format!("outbox/{project}"),
        format!("sessions/{project}"),
        format!("waiting/{project}"),
    ];
    yoke.extend(room.map(|r| format!("yoked/projects/{r}.jsonl")));
    let mut all = under(roots.app, "app", app)?;
    all.extend(under(roots.yoke, "yoke", yoke)?);
    if let Some(folder) = roots.folder {
        all.extend(under(folder, "folder", [crate::canvas::DIR.to_string()])?);
    }
    all.extend(shared::sources(roots, project, room)?);
    Ok(all)
}

/// What is a person's own in `project`, for their account's image. `room` is the project's room, when
/// it is one they joined on this Mac: what they wrote there and haven't sent is theirs.
pub fn direct_sources(
    roots: &Roots,
    project: &str,
    room: Option<&str>,
) -> Result<Vec<Source>, String> {
    for id in [project].into_iter().chain(room) {
        named(id)?;
    }
    let sketches = crate::canvas::scene_sha(project);
    let app = [
        format!("dm/{project}"),
        format!("sketches/draft-{sketches}.json"),
        format!("sketches/history/{sketches}"),
    ];
    let mut all = under(roots.app, "app", app)?;
    if let Some(room) = room {
        all.extend(shared::unsent(roots, project, room)?);
    }
    Ok(all)
}

/// An id must name one thing in a folder: an empty one would name the folder, and all in it.
fn named(id: &str) -> Result<(), String> {
    match crate::memory_store::safe(id) {
        true => Ok(()),
        false => Err(format!("{id:?} can't name a file")),
    }
}

/// `paths` in the folder `root`, which must be there: a missing one, on a disk that isn't plugged in
/// say, would pass for a project with no files. It can be a link, since a person can keep a project
/// behind one. No folder below it can, since that could lead to files that aren't the project's.
fn under(
    root: &Path,
    name: &str,
    paths: impl IntoIterator<Item = String>,
) -> Result<Vec<Source>, String> {
    let not = |at: &Path| format!("{} isn't a folder", at.display());
    if !root.is_dir() {
        return Err(not(root));
    }
    let folder = |at: &Path| match there(at)? {
        false => Ok(false),
        true => match std::fs::symlink_metadata(at) {
            Ok(is) if is.is_dir() => Ok(true),
            _ => Err(not(at)),
        },
    };
    (paths.into_iter())
        .map(|p| {
            let mut at = root.to_path_buf();
            for part in Path::new(&p).parent().into_iter().flatten() {
                at.push(part);
                if !folder(&at)? {
                    break;
                }
            }
            let from = root.join(&p);
            Ok(Source {
                found: there(&from)?,
                from,
                to: Path::new(name).join(&p),
                cut: None,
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

/// How much was copied and found the same. While this is kept, no other copy starts in the image, so
/// what it vouches for stays there: keep it until the files are in use.
#[derive(Debug)]
#[must_use = "dropping it lets another copy replace what it vouches for"]
pub struct Copied {
    pub files: usize,
    pub bytes: u64,
    /// What was compared, by its path in the image.
    pub(super) all: Listing,
    _held: Held,
}

/// Copies `sources` of `project` into `place`'s image, made if there is none, then closes it, opens
/// it again and compares every file with its original. What writes the originals must be stopped
/// first and stay stopped: a change seen while comparing fails the copy, but one after its own file
/// was compared isn't seen, so whatever deletes originals compares again.
///
/// The image is left open when this succeeds. When it fails it can be open or closed: the caller
/// closes it. A stop anywhere leaves the originals as they were, and the next run, with the files
/// listed afresh, starts the copy again. So an original must not be deleted before its copy is in
/// [`FILES`], which no copy touches. A file's lock in Finder and a folder's own mode aren't kept.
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
    let _held = place.hold_as("copying", "files are being copied into the image already")?;
    unmoved(sources)?;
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
    unmoved(sources)?;
    let incoming = place.at.join(INCOMING).join(project);
    if there(&incoming)? {
        clear(&incoming).map_err(|e| format!("couldn't clear an earlier copy: {e}"))?;
    }
    stop(Step::Cleared)?;

    let failed = |e| format!("couldn't write in the image: {e}");
    std::fs::create_dir_all(&incoming).map_err(failed)?;
    for s in sources.iter().filter(|s| s.found) {
        let to = incoming.join(&s.to);
        std::fs::create_dir_all(to.parent().expect("in a folder")).map_err(failed)?;
        match &s.cut {
            None => copy(&s.from, &to)?,
            Some(cut) => match cut.of(&s.from)?.mine {
                mine if mine.is_empty() => {}
                mine => std::fs::write(&to, mine).map_err(failed)?,
            },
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
    let all = compare(&incoming, sources)?;
    let sizes = || all.values().flatten().map(|(size, _)| *size);
    Ok(Copied {
        files: sizes().count(),
        bytes: sizes().sum(),
        all,
        _held,
    })
}

/// Whether what was there when `sources` were listed still is, and nothing else came.
fn unmoved(sources: &[Source]) -> Result<(), String> {
    for s in sources {
        if there(&s.from)? != s.found {
            return Err(format!(
                "{} came or went after the files were listed",
                s.from.display()
            ));
        }
    }
    Ok(())
}

/// Closes the image without cutting anyone off. A disk macOS is busy with is waited for, and
/// one in use is tried again for a second.
pub(super) fn close_unforced(place: &Place, disk: &dyn Disk) -> Result<(), String> {
    let mut tries = 5;
    loop {
        match super::outlast_macos(disk, || close(place, disk, false)) {
            Ok(()) => return Ok(()),
            Err(Closing::InUse) if tries > 0 => tries -= 1,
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
        std::fs::copy(from, to).map_err(failed)?;
        unlock(to).map_err(failed)
    } else {
        Err(format!("{} isn't a file or a folder", from.display()))
    }
}

/// Deletes a copy, one a kill left before its lock was taken off included.
fn clear(copy: &Path) -> std::io::Result<()> {
    if !std::fs::symlink_metadata(copy)?.is_dir() {
        unlock(copy)?;
        return std::fs::remove_file(copy);
    }
    for e in std::fs::read_dir(copy)? {
        clear(&e?.path())?;
    }
    std::fs::remove_dir(copy)
}

/// Takes off a lock set in Finder, which is copied with the file and would keep the copy from being
/// cleared.
#[cfg(target_os = "macos")]
fn unlock(copy: &Path) -> std::io::Result<()> {
    use std::os::macos::fs::MetadataExt;
    use std::os::unix::ffi::OsStrExt;
    let flags = std::fs::symlink_metadata(copy)?.st_flags();
    let open = flags & !(libc::UF_IMMUTABLE | libc::UF_APPEND);
    if open == flags {
        return Ok(());
    }
    let path = std::ffi::CString::new(copy.as_os_str().as_bytes())?;
    // SAFETY: `path` is a string that ends in a zero byte and outlives the call.
    match unsafe { libc::chflags(path.as_ptr(), open) } {
        0 => Ok(()),
        _ => Err(std::io::Error::last_os_error()),
    }
}

#[cfg(not(target_os = "macos"))]
fn unlock(_: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Every file and folder in `path`, by its path from `base`: a file's size and SHA-256, none for a folder.
pub(super) type Listing = BTreeMap<PathBuf, Option<(u64, String)>>;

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

/// What is in `incoming`, when it holds what `sources` hold now, no more and no less.
fn compare(incoming: &Path, sources: &[Source]) -> Result<Listing, String> {
    let (mut theirs, mut ours) = (Listing::new(), Listing::new());
    for s in sources {
        match &s.cut {
            Some(cut) if there(&s.from)? => {
                let mine = cut.of(&s.from)?.mine;
                if !mine.is_empty() {
                    let is = (
                        mine.len() as u64,
                        format!("{:x}", sha2::Sha256::digest(&mine)),
                    );
                    theirs.insert(s.to.clone(), Some(is));
                }
            }
            _ => list(&s.from, &s.to, &mut theirs)?,
        }
        list(&incoming.join(&s.to), &s.to, &mut ours)?;
    }
    // After reading them: a disk that went meanwhile would leave both sides without its files.
    unmoved(sources)?;
    match differs(&theirs, &ours) {
        Some(path) => Err(format!(
            "{} in the image isn't the same as its original",
            path.display()
        )),
        None => Ok(ours),
    }
}

/// The first path the two don't agree on.
pub(super) fn differs<'a>(one: &'a Listing, other: &'a Listing) -> Option<&'a PathBuf> {
    (one.keys().chain(other.keys())).find(|p| one.get(*p) != other.get(*p))
}

/// Takes the project's part out of each file among `sources` that holds other projects too, once the
/// files in use in `place`'s open image have it. Every other project's part stays as it was. A whole
/// file is left alone: nothing is deleted here.
///
/// The image must have been closed and opened again since its files were put in use, so they are on
/// the disk, and what writes the originals must be stopped. Each original is replaced in one step, so
/// a stop anywhere leaves it whole or without the project's part, which the image has by then. The
/// next run, with the files listed afresh, does the rest. Do this before any whole file is deleted:
/// the project's thread and reviews say which replies are its own. The node must stay stopped until
/// they are deleted too: its log no longer says it has the replies and posts still in their folders,
/// so it would write them there again. With a second copy, note that the originals go
/// ([`super::second::Twice::keep_from`]) before this too.
pub fn take_out(place: &Place, disk: &dyn Disk, sources: &[Source]) -> Result<(), String> {
    take_out_until(place, disk, sources, &|_| Ok(()))
}

/// [`take_out`], with `stop` asked before each original is replaced: a test stands in for a kill there.
pub(super) fn take_out_until(
    place: &Place,
    disk: &dyn Disk,
    sources: &[Source],
    stop: &dyn Fn(&Path) -> Result<(), String>,
) -> Result<(), String> {
    let _held = place.hold_as("copying", "files are being copied into the image already")?;
    if !disk.mounted(&place.at) {
        return Err("the image isn't open".into());
    }
    unmoved(sources)?;
    let mut parts = Vec::new();
    for s in sources.iter().filter(|s| s.found) {
        let Some(cut) = &s.cut else { continue };
        let split = cut.of(&s.from)?;
        if split.mine.is_empty() {
            continue;
        }
        let held = place.at.join(FILES).join(&s.to);
        if !there(&held)? {
            return Err(format!("{} isn't in the image yet", s.to.display()));
        }
        let kept = std::fs::read(&held)
            .map_err(|e| format!("couldn't read {} in the image: {e}", s.to.display()))?;
        if kept != split.mine {
            return Err(format!(
                "{} in the image isn't the same as its original",
                s.to.display()
            ));
        }
        parts.push((s, cut, split));
    }
    // Nothing is replaced until the image is known to have every part.
    for (s, cut, split) in parts {
        let failed = |e| format!("couldn't write {}: {e}", s.from.display());
        let name = s.from.file_name().expect("a file").to_string_lossy();
        let next = s.from.with_file_name(format!(".{name}.without"));
        let mode = std::fs::symlink_metadata(&s.from)
            .map_err(failed)?
            .permissions();
        std::fs::write(&next, &split.rest).map_err(failed)?;
        std::fs::set_permissions(&next, mode).map_err(failed)?;
        flush(&next).map_err(failed)?;
        stop(&s.from)?;
        if cut.of(&s.from)? != split {
            return Err(format!("{} is still being written", s.from.display()));
        }
        std::fs::rename(&next, &s.from).map_err(failed)?;
        flush_names(s.from.parent().expect("in a folder"))?;
    }
    Ok(())
}
