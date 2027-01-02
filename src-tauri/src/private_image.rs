//! Private disk images: encrypted APFS sparse bundles in Yoke's data folder that open only while the
//! account they belong to is signed in. A moved project has one per account; an account's direct
//! messages have one of their own, whose key belongs to the account and not to a project, so losing a
//! project doesn't lose them. [`move_in`] copies files into them; nothing deletes one outside.
//! [`second`] makes each copy twice, and keeps the second for a while.
//!
//! Each image has a random key, kept in the Keychain. What is in an image may be the only copy, so a
//! key is deleted only when it is known to be from a making that never finished: an image that can't
//! be found, or read, keeps its key, and none is made in its place.
//!
//! Making one is a fixed series of steps ([`Step`]). A stop at any of them, a kill included, leaves
//! either nothing or a whole image whose key opens it, once [`settle`] has run, which happens at the
//! start of every [`make`] and [`open`] and should run at launch.

pub mod move_in;
#[cfg(any(test, feature = "dev-tools"))]
pub mod power_loss;
pub mod second;
pub mod tracker;

use std::path::{Path, PathBuf};
use std::time::Duration;

/// The Keychain service the images' keys are saved under.
const SERVICE: &str = "is.yoke.app.private-image";

/// Upper bound on an image's size. A sparse bundle takes only the space its files use.
const SIZE: &str = "200g";

/// A file inside every image saying which format it has and whose it is, so an image is never opened
/// for the wrong project or account.
const MARK: &str = ".yoke-image";

/// The format of the images made here. A later one is refused, not guessed at.
const FORMAT: u32 = 1;

/// A second copy of the data folder's id beside it, there once an image was made: a lost id comes
/// back from it. Without it, losing both that id and the images would look like a data folder that
/// never had any.
const MADE: &str = "made";

/// How long one `hdiutil` run may take before it is ended.
const HDIUTIL_LIMIT: Duration = Duration::from_secs(120);

/// How many looks in a row at `hdiutil`'s list must miss an image before it counts as not attached,
/// and how far apart they are.
const LOOKS: usize = 3;
const LOOK_GAP: Duration = Duration::from_millis(100);

/// How many times a forced close is asked again while the volume or its disk is busy: at least 30
/// seconds. macOS's own `storagekitd` has been seen to keep a disk open for 10.
const FORCED_TRIES: u32 = 100;

/// The same for what isn't forced: at least 15 seconds. One still busy then is taken to be a
/// program's, since macOS shows who holds a system disk only to an administrator.
const UNFORCED_TRIES: u32 = 50;

/// Where an image's keys are kept: the Keychain in the app, a stand-in in tests.
pub trait Keys {
    fn get(&self, id: &str) -> Result<Option<Vec<u8>>, String>;
    fn set(&self, id: &str, key: &[u8]) -> Result<(), String>;
    fn delete(&self, id: &str) -> Result<(), String>;
}

/// The login Keychain.
pub struct Keychain;

impl Keys for Keychain {
    fn get(&self, id: &str) -> Result<Option<Vec<u8>>, String> {
        crate::keychain::get(SERVICE, id).map_err(keychain_error)
    }
    fn set(&self, id: &str, key: &[u8]) -> Result<(), String> {
        crate::keychain::set(SERVICE, id, key).map_err(keychain_error)
    }
    fn delete(&self, id: &str) -> Result<(), String> {
        crate::keychain::delete(SERVICE, id).map_err(keychain_error)
    }
}

fn keychain_error(code: i32) -> String {
    format!("the Keychain refused (OSStatus {code})")
}

/// What makes, opens and closes disk images: `hdiutil` in the app, a stand-in in most tests.
pub trait Disk {
    /// Make an empty encrypted image at `bundle`, locked with `key`. Its folder is there.
    fn create(&self, bundle: &Path, key: &[u8]) -> Result<(), String>;
    /// Open `bundle` with `key` at the folder `at`, hidden from Finder.
    fn attach(&self, bundle: &Path, at: &Path, key: &[u8]) -> Result<(), String>;
    /// Close the image open at `at`. Without `force`, an image a program is using stays open.
    fn detach(&self, at: &Path, force: bool) -> Result<(), Closing>;
    /// Whether an image is open at `at`.
    fn mounted(&self, at: &Path) -> bool;
    /// Lock `bundle` again where closing it left it unlocked: out of its folder, but still attached
    /// to the Mac, where it opens without its key. Not being able to tell is an error. Without `force`, one a
    /// program is using somewhere else stays.
    fn eject(&self, bundle: &Path, force: bool) -> Result<(), Closing>;
    /// Whether `key` unlocks `bundle` with what is on the disk now. An open image stays open and in
    /// use: that it is open says nothing of whether this key would open it again. Not being able to
    /// tell is an error.
    fn unlocks(&self, bundle: &Path, key: &[u8]) -> Result<bool, String>;
    /// How long to wait before a busy disk is asked again.
    fn busy_gap(&self) -> Duration {
        Duration::from_millis(300)
    }
}

/// Why closing didn't happen.
#[derive(Debug, PartialEq)]
pub enum Closing {
    /// A program has a file in it open.
    Busy,
    /// Something else is making, opening or closing it: try again.
    InUse,
    Failed(String),
}

/// macOS's own `hdiutil`. The key goes in on standard input, never in arguments, so nothing asks
/// for a password and no other process can read it.
pub struct Hdiutil;

impl Hdiutil {
    fn run(
        args: &[&str],
        paths: &[&Path],
        last: &[&str],
        key: Option<&[u8]>,
    ) -> Result<(), (Option<i32>, String)> {
        let bad = |what: &str| (None, format!("{what} isn't plain text"));
        let mut all: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        for p in paths {
            all.push(p.to_str().ok_or_else(|| bad("the image's path"))?.into());
        }
        all.extend(last.iter().map(|a| a.to_string()));
        let key = key.map(std::str::from_utf8).transpose();
        let out = crate::exec::run(crate::exec::Spec {
            program: "/usr/bin/hdiutil",
            args: &all,
            cwd: Path::new("/"),
            path: "/usr/bin:/bin:/usr/sbin:/sbin",
            stdin: key.map_err(|_| bad("the image's key"))?,
            timeout: HDIUTIL_LIMIT,
        })
        .map_err(|e| (None, format!("hdiutil {e}")))?;
        match (out.success(), out.stderr.trim()) {
            (true, _) => Ok(()),
            (false, "") => Err((out.code, format!("hdiutil failed ({:?})", out.code))),
            (false, said) => Err((out.code, said.to_string())),
        }
    }
}

impl Hdiutil {
    /// The device `bundle` is attached as, if it is.
    fn attached(bundle: &Path) -> Result<Option<String>, String> {
        seen_attached(|| Self::listed(bundle), LOOK_GAP)
    }

    /// The device `bundle` has in one look at the list, which can miss an attached image
    /// ([`seen_attached`]).
    fn listed(bundle: &Path) -> Result<Option<String>, String> {
        let list = crate::exec::run(crate::exec::Spec {
            program: "/usr/bin/hdiutil",
            args: &["info".into(), "-plist".into()],
            cwd: Path::new("/"),
            path: "/usr/bin:/bin:/usr/sbin:/sbin",
            stdin: None,
            timeout: HDIUTIL_LIMIT,
        })
        .map_err(|e| format!("hdiutil {e}"))?;
        if !list.success() {
            return Err(format!("hdiutil couldn't list images: {}", list.stderr));
        }
        device_of(&list.stdout, bundle)
    }
}

/// What [`LOOKS`] looks say, `gap` apart. While any other image is being opened or closed,
/// `hdiutil info` can leave out one that is open, and still succeed. The next look has it again. So
/// one look that finds the image settles it, and only all of them missing it mean it isn't attached:
/// taking an unlocked image for a locked one would leave it open without its key.
fn seen_attached(
    look: impl Fn() -> Result<Option<String>, String>,
    gap: Duration,
) -> Result<Option<String>, String> {
    for n in 0..LOOKS {
        if n > 0 {
            std::thread::sleep(gap);
        }
        if let Some(device) = look()? {
            return Ok(Some(device));
        }
    }
    Ok(None)
}

/// The device `bundle` is attached as in `list`, which `hdiutil info -plist` wrote.
fn device_of(list: &str, bundle: &Path) -> Result<Option<String>, String> {
    let cant = |why: &str| format!("couldn't read hdiutil's list of images: {why}");
    let json = crate::exec::run(crate::exec::Spec {
        program: "/usr/bin/plutil",
        args: &["-convert", "json", "-o", "-", "-"].map(String::from),
        cwd: Path::new("/"),
        path: "/usr/bin:/bin",
        stdin: Some(list),
        timeout: HDIUTIL_LIMIT,
    })
    .map_err(|e| cant(&e.to_string()))?;
    if !json.success() {
        return Err(cant(&json.stdout));
    }
    let all: serde_json::Value =
        serde_json::from_str(&json.stdout).map_err(|e| cant(&e.to_string()))?;
    let images = all["images"].as_array().ok_or_else(|| cant("no images"))?;
    // The list has the real path of an image reached through a link.
    let real = bundle.canonicalize().unwrap_or_else(|_| bundle.into());
    let is_it = |i: &&serde_json::Value| {
        (i["image-path"].as_str()).is_some_and(|p| Path::new(p) == real || Path::new(p) == bundle)
    };
    let Some(image) = images.iter().find(is_it) else {
        return Ok(None);
    };
    let devices = image["system-entities"].as_array();
    let first = devices.and_then(|d| d.iter().find_map(|e| e["dev-entry"].as_str()));
    first
        .map(|d| Some(d.into()))
        .ok_or_else(|| cant("no device"))
}

/// Whether `ask`, which says if a key was taken, takes `key` for being the right one. A made-up key
/// is asked too: were that taken, taking `key` would prove nothing.
fn accepts(ask: &dyn Fn(&[u8]) -> Result<(), String>, key: &[u8]) -> Result<bool, String> {
    let refused = |said: &str| said.contains("Authentication error");
    match ask(key) {
        Err(said) if refused(&said) => return Ok(false),
        asked => asked?,
    }
    match ask(&new_key()?) {
        Err(said) if refused(&said) => Ok(true),
        Err(said) => Err(said),
        Ok(()) => Err("macOS took a wrong key too".into()),
    }
}

impl Disk for Hdiutil {
    fn create(&self, bundle: &Path, key: &[u8]) -> Result<(), String> {
        let args = [
            "create",
            "-quiet",
            "-size",
            SIZE,
            "-type",
            "SPARSEBUNDLE",
            "-fs",
            "APFS",
            "-encryption",
            "AES-256",
            "-stdinpass",
            "-volname",
            "Yoke",
        ];
        Self::run(&args, &[bundle], &[], Some(key)).map_err(|(_, e)| e)
    }

    fn attach(&self, bundle: &Path, at: &Path, key: &[u8]) -> Result<(), String> {
        let args = [
            "attach",
            "-quiet",
            "-stdinpass",
            "-nobrowse",
            "-noautoopen",
            "-mountpoint",
        ];
        Self::run(&args, &[at, bundle], &[], Some(key)).map_err(|(_, e)| e)
    }

    fn detach(&self, at: &Path, force: bool) -> Result<(), Closing> {
        let last: &[&str] = if force { &["-force"] } else { &[] };
        match Self::run(&["detach", "-quiet"], &[at], last, None) {
            Ok(()) => Ok(()),
            // EBUSY: a program holds a file open there, or macOS itself is looking at the volume.
            Err((Some(16), _)) => Err(Closing::Busy),
            Err((_, e)) => Err(Closing::Failed(e)),
        }
    }

    fn eject(&self, bundle: &Path, force: bool) -> Result<(), Closing> {
        let attached = || Self::attached(bundle).map_err(Closing::Failed);
        let Some(device) = attached()? else {
            return Ok(());
        };
        let said = self.detach(Path::new(&device), force);
        match (attached()?, said) {
            (None, _) => Ok(()),
            (Some(_), Err(e)) => Err(e),
            (Some(_), Ok(())) => Err(Closing::Failed("the image is still unlocked".into())),
        }
    }

    /// Asked of a copy without the image's data: macOS won't look into one that is open, and nothing
    /// is unlocked, so a kill here leaves nothing readable.
    fn unlocks(&self, bundle: &Path, key: &[u8]) -> Result<bool, String> {
        let failed = |e: std::io::Error| format!("couldn't copy how the image is locked: {e}");
        let folder = tempfile::tempdir().map_err(failed)?;
        let copy = folder.path().join("lock.sparsebundle");
        std::fs::create_dir_all(copy.join("bands")).map_err(failed)?;
        for e in std::fs::read_dir(bundle).map_err(failed)? {
            let e = e.map_err(failed)?;
            if e.file_type().map_err(failed)?.is_file() {
                std::fs::copy(e.path(), copy.join(e.file_name())).map_err(failed)?;
            }
        }
        let ask = |key: &[u8]| {
            Self::run(&["imageinfo", "-stdinpass"], &[&copy], &[], Some(key)).map_err(|(_, e)| e)
        };
        accepts(&ask, key)
    }

    fn mounted(&self, at: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        // Not through a link: what it points at isn't an image, and closing it would eject that.
        let (Some(parent), Ok(here)) = (at.parent(), std::fs::symlink_metadata(at)) else {
            return false;
        };
        std::fs::metadata(parent).is_ok_and(|p| p.dev() != here.dev())
    }
}

/// One step of [`make`], in order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    /// The new key is saved in the Keychain, as a making's, and read back.
    KeySaved,
    /// The empty image exists under its temporary name.
    Created,
    /// It is open for the first time.
    Opened,
    /// It was marked as whose it is, and closed.
    Marked,
    /// It is open again, with the key as the Keychain returned it.
    Reopened,
    /// Its mark was read and checked, and it is closed and flushed to the disk.
    Checked,
    /// The key is saved as the image's own, and read back.
    KeyKept,
    /// The data folder's id has its second copy.
    Noted,
    /// The image has its own name: it is made.
    Named,
}

/// Where an image lives, and whose it is.
pub struct Place {
    pub bundle: PathBuf,
    /// The folder it opens at.
    pub at: PathBuf,
    /// Yoke's folder of images.
    private: PathBuf,
    /// Whose it is: in its mark after the format's line, and in its key's name.
    whose: String,
}

impl Place {
    /// The image of project `project`'s files for the account `account` of the sign-in service
    /// `issuer`: an account's id is only its own within one service.
    pub fn project(dir: &Path, project: &str, issuer: &str, account: &str) -> Result<Self, String> {
        let plain = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
        if project.is_empty() || !project.chars().all(plain) {
            return Err("unknown project".into());
        }
        let folder = Path::new("projects").join(project);
        Self::new(dir, &folder, &format!("project/{project}"), issuer, account)
    }

    /// The image of the account's direct messages, in every project.
    pub fn direct(dir: &Path, issuer: &str, account: &str) -> Result<Self, String> {
        Self::new(dir, Path::new("direct"), "direct", issuer, account)
    }

    fn new(
        dir: &Path,
        folder: &Path,
        of: &str,
        issuer: &str,
        account: &str,
    ) -> Result<Self, String> {
        use sha2::Digest;
        if issuer.is_empty() || account.is_empty() {
            return Err("no one is signed in".into());
        }
        let private = dir.join("private");
        let folder = private.join(folder);
        let hash = sha2::Sha256::digest(format!("{}:{issuer}{account}", issuer.len()));
        let name: String = hash.iter().map(|b| format!("{b:02x}")).collect();
        Ok(Self {
            bundle: folder.join(format!("{name}.sparsebundle")),
            at: folder.join(&name),
            private,
            whose: format!("{of}/{name}"),
        })
    }

    /// The image that holds the second copy of what is copied into this one, with a key of its own, so
    /// neither losing an image nor losing a key loses both. It opens in a folder of its own, and
    /// [`close`] doesn't reach it from here: whatever closes this one has to close it too.
    pub fn second(&self) -> Self {
        let there = |at: &Path| {
            let below = at.strip_prefix(&self.private).expect("in Yoke's folder");
            self.private.join("second").join(below)
        };
        Self {
            bundle: there(&self.bundle),
            at: there(&self.at),
            private: self.private.clone(),
            whose: format!("second/{}", self.whose),
        }
    }

    /// The image while it is being made: only [`make`] renames it to [`Place::bundle`], once checked.
    fn making(&self) -> PathBuf {
        // hdiutil adds `.sparsebundle` to a name that doesn't end in it.
        self.bundle.with_extension("making.sparsebundle")
    }

    /// The Keychain item's name. It carries the data folder's own id: another copy of Yoke on this
    /// Mac, with a data folder of its own, uses the same Keychain and must never meet this one's keys.
    /// Only a key needs it, so an image can be closed whatever became of that id.
    fn id(&self) -> Result<String, String> {
        Ok(format!("{}/{}", folder_id(&self.private)?, self.whose))
    }

    /// The Keychain item a making's key is saved under until the image is checked.
    fn making_id(&self) -> Result<String, String> {
        Ok(format!("{}/making", self.id()?))
    }

    fn mark(&self) -> String {
        format!("yoke-image {FORMAT}\n{}\n", self.whose)
    }

    /// Hold this image for one maker, opener or closer at a time, in this Yoke or another process.
    /// It lets go when dropped, a kill included.
    fn hold(&self) -> Result<Held, String> {
        self.hold_as("lock", IN_USE)
    }

    /// Holds the file beside the image that ends in `name`; `taken` is said when another has it.
    fn hold_as(&self, name: &str, taken: &str) -> Result<Held, String> {
        use std::os::fd::AsRawFd;
        private_folder(self.bundle.parent().expect("in a folder"))?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.bundle.with_extension(name))
            .map_err(|e| format!("couldn't hold the image: {e}"))?;
        // SAFETY: flock on a descriptor this function owns.
        match unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } {
            0 => Ok(Held(lock)),
            _ => Err(match std::io::Error::last_os_error() {
                e if e.kind() == std::io::ErrorKind::WouldBlock => taken.into(),
                e => format!("couldn't hold the image: {e}"),
            }),
        }
    }
}

/// A held image. Dropping it lets go at once, also of a copy of the file that a child forked
/// meanwhile still has.
#[derive(Debug)]
struct Held(std::fs::File);

impl Drop for Held {
    fn drop(&mut self) {
        use std::os::fd::AsRawFd;
        // SAFETY: flock on a descriptor this value owns.
        unsafe { libc::flock(self.0.as_raw_fd(), libc::LOCK_UN) };
    }
}

fn private_folder(at: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    (std::fs::DirBuilder::new().recursive(true).mode(0o700))
        .create(at)
        .map_err(|e| format!("couldn't make {}: {e}", at.display()))
}

/// The id of the data folder `private` is in, made up when it is first needed. It goes with the
/// folder when that is moved. Lost once an image was made, it isn't made anew, since it names that
/// image's key and the image may come back from a backup: it is put back from its copy ([`MADE`]).
fn folder_id(private: &Path) -> Result<String, String> {
    let file = private.join("id");
    if !there(&file)? {
        let copy = private.join(MADE);
        let id = if there(&copy)? {
            read_id(&copy)?
        // Looked for again after the images: another maker may have made it, and one, in between.
        } else if any_image(private)? && !there(&file)? {
            return Err(format!(
                "{} is gone, and it names the keys of the images beside it: put it back from a backup",
                file.display()
            ));
        } else {
            String::from_utf8_lossy(&new_key()?[..32]).into_owned()
        };
        private_folder(private)?;
        // Another copy of this code may have made it meanwhile: then that one stands.
        if let Err(e) = write_id(private, &id)?.persist_noclobber(&file) {
            if e.error.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(format!("couldn't keep {}: {}", file.display(), e.error));
            }
        }
        flush_names(private)?;
    }
    read_id(&file)
}

/// The id `file` holds, a line break an editor added aside.
fn read_id(file: &Path) -> Result<String, String> {
    let held = std::fs::read(file).map_err(|e| format!("couldn't read {}: {e}", file.display()))?;
    let id = held.trim_ascii();
    if id.len() != 32 || !id.iter().all(u8::is_ascii_hexdigit) {
        return Err(format!("{} can't be read as an id", file.display()));
    }
    Ok(String::from_utf8_lossy(id).into_owned())
}

/// `id` in a file of its own in `private`, on the disk, to be given its name.
fn write_id(private: &Path, id: &str) -> Result<tempfile::NamedTempFile, String> {
    use std::io::Write;
    tempfile::NamedTempFile::new_in(private)
        .and_then(|mut new| {
            new.write_all(id.as_bytes())?;
            new.as_file().sync_all()?;
            Ok(new)
        })
        .map_err(|e| format!("couldn't write in {}: {e}", private.display()))
}

/// The names in `folder` are on the disk.
fn flush_names(folder: &Path) -> Result<(), String> {
    (std::fs::File::open(folder).and_then(|f| f.sync_all()))
        .map_err(|e| format!("couldn't flush {}: {e}", folder.display()))
}

/// Refuses when `id`'s copy ([`MADE`]) is of another id, or can't be read and so may be: it may be the
/// last word on what names the keys of the images here, a damaged one included.
fn check_copy(private: &Path, id: &str) -> Result<(), String> {
    let (file, copy) = (private.join("id"), private.join(MADE));
    if !there(&copy)? {
        return Ok(());
    }
    let (id_at, copy_at) = (file.display(), copy.display());
    let (why, now) = match read_id(&copy) {
        Ok(kept) if kept == id => return Ok(()),
        Ok(_) => (
            format!("{id_at} names different keys than {copy_at}"),
            format!("put the right one back in {id_at}, from there or from a backup"),
        ),
        Err(why) => (why, "make it readable, and don't delete it".into()),
    };
    Err(format!(
        "{why}. The right id may still be in {copy_at}: {now}"
    ))
}

/// Keeps `id`'s copy ([`MADE`]), for good, unless [`check_copy`] refuses.
fn note_made(private: &Path, id: &str) -> Result<(), String> {
    check_copy(private, id)?;
    let copy = private.join(MADE);
    (write_id(private, id)?.persist(&copy))
        .map_err(|e| format!("couldn't keep {}: {}", copy.display(), e.error))?;
    flush_names(private)
}

/// Whether a made image is in `folder` or below it. One still being made isn't.
fn any_image(folder: &Path) -> Result<bool, String> {
    let failed = |e: std::io::Error| format!("couldn't look in {}: {e}", folder.display());
    let all = match std::fs::read_dir(folder) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        all => all.map_err(failed)?,
    };
    for e in all {
        let e = e.map_err(failed)?;
        let name = e.file_name().to_string_lossy().into_owned();
        if let Some(name) = name.strip_suffix(".sparsebundle") {
            if !name.ends_with(".making") {
                return Ok(true);
            }
        } else if e.file_type().map_err(failed)?.is_dir() {
            // The folder an image opens at is as deep as this goes.
            let opens = folder.join(format!("{name}.sparsebundle"));
            if there(&opens)? || any_image(&e.path())? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Said when another process, or another part of Yoke, is making, opening or closing the image.
pub const IN_USE: &str = "the image is being made, opened or closed already";

/// The state an image is in.
#[derive(Debug, PartialEq)]
pub enum State {
    /// None was made, or a stopped making was cleared.
    None,
    Closed,
    Open,
    /// The image is there but its key isn't. It is never deleted for that: the key may come back.
    KeyMissing,
    /// The key is there but its image isn't. The key is never deleted or replaced for that: the image
    /// may come back, from a backup say, and nothing else opens it.
    ImageMissing,
}

/// The image's state, after clearing anything a stopped [`make`] left.
pub fn settle(place: &Place, keys: &dyn Keys, disk: &dyn Disk) -> Result<State, String> {
    let _held = place.hold()?;
    settled(place, keys, disk)
}

fn settled(place: &Place, keys: &dyn Keys, disk: &dyn Disk) -> Result<State, String> {
    // First, and before anything that needs a key: nothing readable is left where an image opens.
    let open = disk.mounted(&place.at);
    if !open {
        lock_folder(&place.at)?;
    }
    let made = there(&place.bundle)?;
    if made && !open {
        // A close cut short can leave it out of its folder and unlocked all the same.
        eject_idle(disk, &place.bundle).map_err(|e| match e {
            Closing::Failed(e) => format!("couldn't make sure the image is locked: {e}"),
            _ => "a program is using the image outside its folder".into(),
        })?;
    }
    let making = place.making();
    let (id, making_id) = (place.id()?, place.making_id()?);
    if !made && there(&making)? {
        // Only a making that never finished uses this name, so nothing in it is anyone's data. Its
        // key goes first where it was already kept as the image's own: once the unfinished image is
        // gone, nothing would tell that key from a made image's.
        unmount(place, disk, &making, true).map_err(|e| format!("{e:?}"))?;
        // Under another id its key wouldn't be found, and would stay with no image to open.
        check_copy(&place.private, &folder_id(&place.private)?)?;
        let its = keys.get(&making_id)?;
        if its.is_some() && keys.get(&id)? == its {
            keys.delete(&id)?;
        }
        std::fs::remove_dir_all(&making)
            .map_err(|e| format!("couldn't clear {}: {e}", making.display()))?;
    }
    let key = keys.get(&id)?;
    let left = keys.get(&making_id)?;
    // A making's key is spare once it is kept as the image's own, and useless with no image to open.
    // Beside an image whose own key is gone it may be the last one, so it stays.
    if left.is_some() && (left == key || (key.is_none() && !made)) {
        keys.delete(&making_id)?;
    }
    Ok(match (made, key.is_some()) {
        (false, false) => State::None,
        (false, true) => State::ImageMissing,
        (true, false) => State::KeyMissing,
        (true, true) if disk.mounted(&place.at) => State::Open,
        (true, true) => State::Closed,
    })
}

/// Ejects `bundle` unless a program is using it.
fn eject_idle(disk: &dyn Disk, bundle: &Path) -> Result<(), Closing> {
    outlast_macos(disk, || disk.eject(bundle, false))
}

/// `ask`, a close or an eject that isn't forced, again while the disk is busy: macOS itself can hold
/// one after it was attached, written to or taken out of its folder ([`UNFORCED_TRIES`]).
fn outlast_macos(disk: &dyn Disk, ask: impl Fn() -> Result<(), Closing>) -> Result<(), Closing> {
    for _ in 0..UNFORCED_TRIES {
        match ask() {
            Err(Closing::Busy) => std::thread::sleep(disk.busy_gap()),
            done => return done,
        }
    }
    ask()
}

/// Whether something is at `path`. Not being able to tell is an error, never "no".
fn there(path: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("couldn't look for {}: {e}", path.display())),
    }
}

/// Make the image, closed, and save its key in `keys`. An image that is already there is left as it
/// is, and so is what is left of one ([`State::KeyMissing`], [`State::ImageMissing`]).
pub fn make(place: &Place, keys: &dyn Keys, disk: &dyn Disk) -> Result<State, String> {
    make_until(place, keys, disk, &|_| Ok(()))
}

/// [`make`], with `stop` asked after each step whether to go on: a test stands in for a kill there.
pub(crate) fn make_until(
    place: &Place,
    keys: &dyn Keys,
    disk: &dyn Disk,
    stop: &dyn Fn(Step) -> Result<(), String>,
) -> Result<State, String> {
    let _held = place.hold()?;
    match settled(place, keys, disk)? {
        State::None => {}
        state => return Ok(state),
    }
    if let Err(e) = steps(place, keys, disk, stop) {
        // Clear what the failed step left; the error says why it failed.
        let _ = settled(place, keys, disk);
        return Err(e);
    }
    settled(place, keys, disk)
}

fn steps(
    place: &Place,
    keys: &dyn Keys,
    disk: &dyn Disk,
    stop: &dyn Fn(Step) -> Result<(), String>,
) -> Result<(), String> {
    // Read once: were it lost partway, what is made here still goes by one id.
    let folder = folder_id(&place.private)?;
    // Before any key is saved: one under the wrong id would stay once the right id is back.
    check_copy(&place.private, &folder)?;
    let id = format!("{folder}/{}", place.whose);
    let making_id = format!("{id}/making");
    let key = new_key()?;
    save_key(keys, &making_id, &key)?;
    stop(Step::KeySaved)?;

    let making = place.making();
    disk.create(&making, &key)?;
    stop(Step::Created)?;

    mount(place, disk, &making, &key)?;
    stop(Step::Opened)?;
    std::fs::write(place.at.join(MARK), place.mark())
        .map_err(|e| format!("couldn't mark the image: {e}"))?;
    unmount(place, disk, &making, true).map_err(|e| format!("{e:?}"))?;
    stop(Step::Marked)?;

    let again = keys.get(&making_id)?.ok_or("the Keychain lost the key")?;
    mount(place, disk, &making, &again)?;
    stop(Step::Reopened)?;
    check_mark(place).map_err(Mark::words)?;
    unmount(place, disk, &making, true).map_err(|e| format!("{e:?}"))?;
    flush(&making).map_err(|e| format!("couldn't flush the image to the disk: {e}"))?;
    stop(Step::Checked)?;

    save_key(keys, &id, &again)?;
    stop(Step::KeyKept)?;

    note_made(&place.private, &folder)?;
    stop(Step::Noted)?;

    std::fs::rename(&making, &place.bundle).map_err(|e| e.to_string())?;
    std::fs::File::open(place.bundle.parent().expect("in a folder"))
        .and_then(|folder| folder.sync_all())
        .map_err(|e| format!("couldn't flush the image's name to the disk: {e}"))?;
    stop(Step::Named)
}

/// Saves a new key, never over one that is there: another copy of this data folder, its id copied
/// with it, may have made an image that only that key opens.
fn save_key(keys: &dyn Keys, id: &str, key: &[u8]) -> Result<(), String> {
    if keys.get(id)?.is_some() {
        return Err("the image already has a key in the Keychain".into());
    }
    keys.set(id, key)?;
    if keys.get(id)?.as_deref() != Some(key) {
        return Err("the Keychain didn't give the key back as saved".into());
    }
    Ok(())
}

/// Every file and folder under `path` is on the disk itself, not only in a cache a power cut empties.
fn flush(path: &Path) -> std::io::Result<()> {
    if std::fs::symlink_metadata(path)?.is_dir() {
        for e in std::fs::read_dir(path)? {
            flush(&e?.path())?;
        }
    }
    std::fs::File::open(path)?.sync_all()
}

/// Open the image, with its key from `keys`, after checking whose it is.
pub fn open(place: &Place, keys: &dyn Keys, disk: &dyn Disk) -> Result<(), String> {
    let _held = place.hold()?;
    match settled(place, keys, disk)? {
        // What is open may be in use: only one known to be another's is closed.
        State::Open => {
            return match check_mark(place) {
                Err(Mark::Wrong(e)) => Err(shut(place, disk, &place.bundle, e)),
                checked => checked.map_err(Mark::words),
            }
        }
        State::Closed => {}
        State::None => return Err("there is no image to open".into()),
        State::KeyMissing => return Err("the image's key isn't in the Keychain".into()),
        State::ImageMissing => return Err("the image can't be found".into()),
    }
    let key = keys
        .get(&place.id()?)?
        .ok_or("the image's key isn't in the Keychain")?;
    mount(place, disk, &place.bundle, &key)?;
    check_mark(place).map_err(|e| shut(place, disk, &place.bundle, e.words()))
}

/// Opens `bundle` at `place`. The folder it covers is locked before, under and after it: that one
/// shows again the moment the image closes, before `hdiutil` is done, and a program that opens its
/// file afresh for each line would make a readable one there. `hdiutil` opens an image at a folder
/// nobody can write to; should a macOS refuse, the image stays closed.
///
/// A file found there is never covered up, nor deleted, since it may be the only copy: the image
/// isn't opened and the file is named. Bringing such a file into the image is for the piece that
/// moves files in.
fn mount(place: &Place, disk: &dyn Disk, bundle: &Path, key: &[u8]) -> Result<(), String> {
    locked_folder(&place.at)?;
    // Looked for once it is locked, so nothing can appear after.
    let left = first_in(&place.at)
        .map_err(|e| format!("couldn't look in the folder the image opens at: {e}"))?;
    if let Some(name) = left {
        return Err(format!(
            "{} is where the image opens, and a file was written there outside it: {name}. The folder is locked",
            place.at.display()
        ));
    }
    (disk.attach(bundle, &place.at, key)).map_err(|e| shut(place, disk, bundle, e))
}

/// The name of something in the folder `dir`, if anything is there.
fn first_in(dir: &Path) -> std::io::Result<Option<String>> {
    for e in std::fs::read_dir(dir)? {
        let name = e?.file_name();
        // Finder leaves this where someone looks: how its window was, never a file's words.
        if name != ".DS_Store" {
            return Ok(Some(name.to_string_lossy().into_owned()));
        }
    }
    Ok(None)
}

/// Closes `bundle`, open at `place` or not, and locks its folder. What `hdiutil` says doesn't settle
/// it, since it can be given up on partway or after closing the image all the same: closed is when
/// nothing is open there, the folder is locked, and the image isn't left unlocked on the Mac.
///
/// Even a forced one can be told the volume is busy, while macOS itself has its disk open, often with
/// the volume out of its folder already. What is left to do is tried again, [`FORCED_TRIES`] times,
/// and the log says which part was busy. One still busy then has failed, and says so.
fn unmount(place: &Place, disk: &dyn Disk, bundle: &Path, force: bool) -> Result<(), Closing> {
    let start = std::time::Instant::now();
    let mut busy = 0;
    let mut part = "";
    loop {
        let done = unmount_once(place, disk, bundle, force);
        let took = start.elapsed().as_secs_f32();
        if !force || done != Err(Closing::Busy) {
            if busy > 0 {
                let end = if done.is_ok() { "closed" } else { "not closed" };
                eprintln!("yoke: a private image is {end} after {took:.1} s; macOS was busy {busy} times, last when {part}");
            }
            return done;
        }
        busy += 1;
        part = match disk.mounted(&place.at) {
            true => "taking the volume out of its folder",
            false => "ejecting its disk",
        };
        if busy > FORCED_TRIES {
            let why = format!("macOS was still busy after {took:.1} s, when {part}");
            eprintln!("yoke: a private image is not closed: {why}");
            return Err(Closing::Failed(why));
        }
        std::thread::sleep(disk.busy_gap());
    }
}

fn unmount_once(place: &Place, disk: &dyn Disk, bundle: &Path, force: bool) -> Result<(), Closing> {
    let said = match disk.mounted(&place.at) {
        true => disk.detach(&place.at, force),
        false => Ok(()),
    };
    if disk.mounted(&place.at) {
        return Err(match said {
            Err(e) => e,
            Ok(()) => Closing::Failed("the image is still open".into()),
        });
    }
    lock_folder(&place.at).map_err(Closing::Failed)?;
    disk.eject(bundle, force)
}

/// Closes `bundle`, if it is open, because of `why`, which it gives back, with why that failed if it
/// did.
fn shut(place: &Place, disk: &dyn Disk, bundle: &Path, why: String) -> String {
    match unmount(place, disk, bundle, true) {
        Ok(()) => why,
        Err(e) => format!("{why}, and it couldn't be closed: {e:?}"),
    }
}

/// Why an image's mark didn't check out.
enum Mark {
    /// It couldn't be read, or isn't there, which says nothing of whose the image is.
    Unread(String),
    Wrong(String),
    /// It is from a newer Yoke, which changed the format: it may well be this account's own.
    Newer(String),
}

impl Mark {
    fn words(self) -> String {
        match self {
            Mark::Unread(e) | Mark::Wrong(e) | Mark::Newer(e) => e,
        }
    }
}

/// Whether the image open at `place` is the one that belongs there, in a format this Yoke knows.
fn check_mark(place: &Place) -> Result<(), Mark> {
    let mark = std::fs::read(place.at.join(MARK))
        .map_err(|e| Mark::Unread(format!("couldn't read the image's mark: {e}")))?;
    let mark = String::from_utf8_lossy(&mark);
    if mark == place.mark() {
        return Ok(());
    }
    let format = mark
        .lines()
        .next()
        .and_then(|l| l.strip_prefix("yoke-image "));
    Err(match format.and_then(|n| n.parse::<u32>().ok()) {
        Some(n) if n > FORMAT => Mark::Newer("that image was made by a newer Yoke".into()),
        _ => Mark::Wrong("that image belongs to another project or account".into()),
    })
}

/// Close the image. Without `force` it stays open while a program uses a file in it
/// ([`Closing::Busy`]); with it, those programs' next read or write fails and the image closes. That
/// can take 30 seconds or more while macOS itself is busy with its disk, and fails if macOS stays so.
pub fn close(place: &Place, disk: &dyn Disk, force: bool) -> Result<(), Closing> {
    let _held = place.hold().map_err(|e| match e == IN_USE {
        true => Closing::InUse,
        false => Closing::Failed(e),
    })?;
    unmount(place, disk, &place.bundle, force)
}

/// The folder the image opens at is an ordinary one while nothing is open there: make it unwritable,
/// so nothing can leave a readable file where the image's files belong. Only the folder itself: a link
/// there would have the mode changed on, and the image opened at, wherever it points.
fn lock_folder(at: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if !there(at)? {
        return Ok(());
    }
    let is = std::fs::symlink_metadata(at).map_err(|e| e.to_string())?;
    if !is.is_dir() {
        return Err(format!("{} isn't a folder", at.display()));
    }
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o500)).map_err(|e| e.to_string())
}

/// [`lock_folder`], making it, locked from the start, when it isn't there.
fn locked_folder(at: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    if !there(at)? {
        (std::fs::DirBuilder::new().mode(0o500).create(at)).map_err(|e| e.to_string())?;
    }
    lock_folder(at)
}

/// 32 random bytes, as hex: `hdiutil` reads the key as a passphrase, which stops at a zero byte.
fn new_key() -> Result<Vec<u8>, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>()
        .into_bytes())
}

#[cfg(test)]
mod tests;
