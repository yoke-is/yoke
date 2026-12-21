//! A project's private disk image: one encrypted APFS sparse bundle per project and account,
//! `private/<project>/<account>.sparsebundle` in Yoke's data folder, opened at `private/<project>/<account>`
//! only while that account is signed in. Its key is random, one per image, and kept in the Keychain
//! under that project and account. Nothing here moves a file into the image or deletes one outside it.
//!
//! Making one is a fixed series of steps ([`Step`]). A stop at any of them, a kill included, leaves
//! either nothing or a whole image whose key opens it, once [`settle`] has run, which happens at the
//! start of every [`make`] and should run at launch.

use std::path::{Path, PathBuf};

/// The Keychain service the images' keys are saved under.
const SERVICE: &str = "is.yoke.app.private-image";

/// Upper bound on an image's size. A sparse bundle takes only the space its files use.
const SIZE: &str = "200g";

/// A file inside every image saying whose it is, so an image is never opened for the wrong project.
const MARK: &str = ".yoke-image";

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
    /// Make an empty encrypted image at `bundle`, locked with `key`.
    fn create(&self, bundle: &Path, key: &[u8]) -> Result<(), String>;
    /// Open `bundle` with `key` at the folder `at`, hidden from Finder.
    fn attach(&self, bundle: &Path, at: &Path, key: &[u8]) -> Result<(), String>;
    /// Close the image open at `at`. Without `force`, an image a program is using stays open.
    fn detach(&self, at: &Path, force: bool) -> Result<(), Closing>;
    /// Whether an image is open at `at`.
    fn mounted(&self, at: &Path) -> bool;
}

/// Why closing didn't happen.
#[derive(Debug, PartialEq)]
pub enum Closing {
    /// A program has a file in it open.
    Busy,
    Failed(String),
}

/// macOS's own `hdiutil`. The key goes in on standard input, never in arguments, so nothing asks
/// for a password and no other process can read it.
pub struct Hdiutil;

impl Hdiutil {
    fn run(args: &[&std::ffi::OsStr], key: Option<&[u8]>) -> Result<(), String> {
        Self::run_coded(args, key).map_err(|(_, e)| e)
    }

    /// [`Hdiutil::run`], with the exit code beside the error.
    fn run_coded(
        args: &[&std::ffi::OsStr],
        key: Option<&[u8]>,
    ) -> Result<(), (Option<i32>, String)> {
        use std::io::Write;
        use std::process::{Command, Stdio};
        let mut child = Command::new("/usr/bin/hdiutil")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| (None, format!("hdiutil didn't start: {e}")))?;
        let mut stdin = child.stdin.take().expect("piped");
        if let Some(key) = key {
            stdin
                .write_all(key)
                .map_err(|e| (None, format!("hdiutil didn't take the key: {e}")))?;
        }
        drop(stdin);
        let out = child
            .wait_with_output()
            .map_err(|e| (None, format!("hdiutil didn't finish: {e}")))?;
        match out.status.success() {
            true => Ok(()),
            false => Err((
                out.status.code(),
                match String::from_utf8_lossy(&out.stderr).trim() {
                    "" => format!("hdiutil {}", out.status),
                    said => said.to_string(),
                },
            )),
        }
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
        let mut a: Vec<&std::ffi::OsStr> = args.iter().map(|s| s.as_ref()).collect();
        a.push(bundle.as_os_str());
        Self::run(&a, Some(key))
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
        let mut a: Vec<&std::ffi::OsStr> = args.iter().map(|s| s.as_ref()).collect();
        a.extend([at.as_os_str(), bundle.as_os_str()]);
        Self::run(&a, Some(key))
    }

    fn detach(&self, at: &Path, force: bool) -> Result<(), Closing> {
        let mut a: Vec<&std::ffi::OsStr> =
            vec!["detach".as_ref(), "-quiet".as_ref(), at.as_os_str()];
        if force {
            a.push("-force".as_ref());
        }
        match Self::run_coded(&a, None) {
            Ok(()) => Ok(()),
            // EBUSY: a program holds a file open there.
            Err((Some(16), _)) if !force => Err(Closing::Busy),
            Err((_, e)) => Err(Closing::Failed(e)),
        }
    }

    fn mounted(&self, at: &Path) -> bool {
        use std::os::unix::fs::MetadataExt;
        let (Some(parent), Ok(here)) = (at.parent(), std::fs::metadata(at)) else {
            return false;
        };
        std::fs::metadata(parent).is_ok_and(|p| p.dev() != here.dev())
    }
}

/// One step of [`make`], in order.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    /// The new key is saved in the Keychain and read back.
    KeySaved,
    /// The empty image exists under its temporary name.
    Created,
    /// It was opened with the key, marked as this project's and account's, and closed.
    Marked,
    /// Opened again with the key as the Keychain returned it, its mark read and checked, and closed.
    Checked,
}

/// Where a project's image for an account lives.
pub struct Place {
    pub bundle: PathBuf,
    /// The folder it opens at.
    pub at: PathBuf,
    /// The Keychain item's name.
    pub id: String,
}

impl Place {
    pub fn new(dir: &Path, project: &str, account: &str) -> Self {
        let folder = dir.join("private").join(project);
        Self {
            bundle: folder.join(format!("{account}.sparsebundle")),
            at: folder.join(account),
            id: format!("{project}/{account}"),
        }
    }

    /// The image while it is being made: only [`make`] renames it to [`Place::bundle`], once checked.
    fn making(&self) -> PathBuf {
        // hdiutil adds `.sparsebundle` to a name that doesn't end in it.
        self.bundle.with_extension("making.sparsebundle")
    }
}

/// The state an image is in.
#[derive(Debug, PartialEq)]
pub enum State {
    /// None was made, or a stopped making was cleared.
    None,
    Closed,
    Open,
    /// The image is there but its key isn't. It is never deleted for that: what is in it may be
    /// the only copy, and the key may come back (the server's copy, decision 2 of the design).
    KeyMissing,
}

/// The image's state, after clearing anything a stopped [`make`] left.
pub fn settle(place: &Place, keys: &dyn Keys, disk: &dyn Disk) -> Result<State, String> {
    let making = place.making();
    if making.exists() {
        // Only a making that never finished uses this name, so nothing in it is anyone's data.
        if disk.mounted(&place.at) {
            disk.detach(&place.at, true).map_err(|e| format!("{e:?}"))?;
        }
        std::fs::remove_dir_all(&making)
            .map_err(|e| format!("couldn't clear {}: {e}", making.display()))?;
    }
    if !place.bundle.exists() {
        // A key without an image is from a making stopped before the image was created.
        keys.delete(&place.id)?;
        if !disk.mounted(&place.at) {
            lock_folder(&place.at)?;
        }
        return Ok(State::None);
    }
    if keys.get(&place.id)?.is_none() {
        return Ok(State::KeyMissing);
    }
    Ok(match disk.mounted(&place.at) {
        true => State::Open,
        false => {
            lock_folder(&place.at)?;
            State::Closed
        }
    })
}

/// Make the image for `project` and `account`, closed, and save its key in `keys`. An image that is
/// already there is left as it is.
pub fn make(
    place: &Place,
    project: &str,
    account: &str,
    keys: &dyn Keys,
    disk: &dyn Disk,
) -> Result<State, String> {
    make_until(place, project, account, keys, disk, &|_| Ok(()))
}

/// [`make`], with `stop` asked after each step whether to go on: a test stands in for a kill there.
pub(crate) fn make_until(
    place: &Place,
    project: &str,
    account: &str,
    keys: &dyn Keys,
    disk: &dyn Disk,
    stop: &dyn Fn(Step) -> Result<(), String>,
) -> Result<State, String> {
    match settle(place, keys, disk)? {
        State::None => {}
        state => return Ok(state),
    }
    let made = steps(place, project, account, keys, disk, stop);
    if made.is_err() {
        // Clear what the failed step left; the error says why it failed.
        let _ = settle(place, keys, disk);
    }
    made.map(|()| State::Closed)
}

fn steps(
    place: &Place,
    project: &str,
    account: &str,
    keys: &dyn Keys,
    disk: &dyn Disk,
    stop: &dyn Fn(Step) -> Result<(), String>,
) -> Result<(), String> {
    let key = new_key()?;
    keys.set(&place.id, &key)?;
    if keys.get(&place.id)?.as_deref() != Some(&key[..]) {
        return Err("the Keychain didn't give the key back as saved".into());
    }
    stop(Step::KeySaved)?;

    let making = place.making();
    std::fs::create_dir_all(making.parent().expect("in a folder")).map_err(|e| e.to_string())?;
    disk.create(&making, &key)?;
    stop(Step::Created)?;

    let mark = format!("{project}\n{account}\n");
    open_at(&place.at)?;
    disk.attach(&making, &place.at, &key)?;
    let wrote = std::fs::write(place.at.join(MARK), &mark);
    disk.detach(&place.at, true).map_err(|e| format!("{e:?}"))?;
    wrote.map_err(|e| format!("couldn't mark the image: {e}"))?;
    stop(Step::Marked)?;

    let again = keys.get(&place.id)?.ok_or("the Keychain lost the key")?;
    disk.attach(&making, &place.at, &again)?;
    let read = std::fs::read_to_string(place.at.join(MARK));
    disk.detach(&place.at, true).map_err(|e| format!("{e:?}"))?;
    if read.ok().as_deref() != Some(&mark) {
        return Err("the image didn't hold its mark".into());
    }
    stop(Step::Checked)?;

    lock_folder(&place.at)?;
    std::fs::rename(&making, &place.bundle).map_err(|e| e.to_string())
}

/// Open the image, with its key from `keys`, after checking it is this project's and account's.
pub fn open(
    place: &Place,
    project: &str,
    account: &str,
    keys: &dyn Keys,
    disk: &dyn Disk,
) -> Result<(), String> {
    match settle(place, keys, disk)? {
        State::Open => return Ok(()),
        State::Closed => {}
        State::None => return Err("there is no image to open".into()),
        State::KeyMissing => return Err("the image's key isn't in the Keychain".into()),
    }
    let key = keys
        .get(&place.id)?
        .ok_or("the image's key isn't in the Keychain")?;
    open_at(&place.at)?;
    if let Err(e) = disk.attach(&place.bundle, &place.at, &key) {
        let _ = lock_folder(&place.at);
        return Err(e);
    }
    let mark = std::fs::read_to_string(place.at.join(MARK)).unwrap_or_default();
    if mark != format!("{project}\n{account}\n") {
        let _ = disk.detach(&place.at, true);
        let _ = lock_folder(&place.at);
        return Err("that image isn't this project's".into());
    }
    Ok(())
}

/// Close the image. Without `force` it stays open while a program uses a file in it
/// ([`Closing::Busy`]); with it, those programs' next read or write fails and the image closes.
pub fn close(place: &Place, disk: &dyn Disk, force: bool) -> Result<(), Closing> {
    if disk.mounted(&place.at) {
        disk.detach(&place.at, force)?;
    }
    lock_folder(&place.at).map_err(Closing::Failed)
}

/// While closed, the folder the image opens at is an ordinary one: make it unwritable, so nothing
/// can leave a readable file where the image's files belong.
fn lock_folder(at: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if !at.exists() {
        return Ok(());
    }
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o500)).map_err(|e| e.to_string())
}

fn open_at(at: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(at).map_err(|e| e.to_string())?;
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())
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
