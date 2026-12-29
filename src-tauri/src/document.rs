//! A document in a project's folder that a chat message links to, read for the window to show.
//!
//! The link comes from a message, so nothing about it is trusted: only a text file inside the
//! project's own folder is read, with no symlink and no hidden name on the way, and never one
//! that by its name or folder holds secrets.

use crate::bridge::BridgeError;
use crate::site_deploy::{is_private, secret};
use serde::Serialize;
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};

/// The most of a document the window shows.
pub const MAX_BYTES: u64 = 1024 * 1024;

/// Refuses a symlink anywhere in the path, in the open itself, so a folder swapped for a link
/// can't slip in after a check. Yoke runs on macOS; elsewhere this file is only linted.
#[cfg(target_os = "macos")]
const NO_LINKS: i32 = libc::O_NOFOLLOW_ANY;
#[cfg(not(target_os = "macos"))]
const NO_LINKS: i32 = libc::O_NOFOLLOW;

const NO_FOLDER: &str = "Yoke can't open this project's folder on this Mac.";
const UNREADABLE: &str = "Yoke couldn't read this document.";
const OUTSIDE: &str = "Yoke only opens documents inside the project's folder.";
const NOT_ONE: &str = "That isn't a file, so Yoke can't open it here.";
const SECRETS: &str = "That file looks like it holds secrets, so Yoke doesn't show it.";
const MISSING: &str = "There is no such document in the project's folder.";
const LINKED: &str = "That path goes through a link to another place, so Yoke doesn't open it.";
const TOO_LONG: &str = "This document is over 1 MB, too long to show here.";
const NOT_TEXT: &str = "This document isn't plain text, so it can't be shown here.";

#[derive(Debug, PartialEq, Serialize)]
pub struct Document {
    pub name: String,
    pub text: String,
}

fn refused(why: &str) -> BridgeError {
    BridgeError::Refused(why.into())
}

/// What a failed look at the file means for the person.
fn unread(e: io::Error) -> BridgeError {
    match e.raw_os_error() {
        Some(libc::ENOENT | libc::ENOTDIR) => refused(MISSING),
        Some(libc::ELOOP) => refused(LINKED),
        _ => refused(UNREADABLE),
    }
}

/// `link` as a path from `root`: relative as written, or an absolute path inside it.
fn from_root(root: &Path, real: &Path, link: &str) -> Result<PathBuf, BridgeError> {
    let link = Path::new(link);
    let rel = match link.is_absolute() {
        true => (link.strip_prefix(root))
            .or_else(|_| link.strip_prefix(real))
            .map_err(|_| refused(OUTSIDE))?,
        false => link,
    };
    let plain = rel.components().all(|part| match part {
        Component::Normal(name) => !name.as_encoded_bytes().starts_with(b"."),
        _ => false,
    });
    if !plain || rel.as_os_str().is_empty() {
        return Err(refused(OUTSIDE));
    }
    if holds_secrets(rel) {
        return Err(refused(SECRETS));
    }
    Ok(rel.to_path_buf())
}

/// As for a published site, and settings files that hold keys (`prod.env`, `prod.tfvars`,
/// `terraform.tfstate.backup`); but Markdown about secrets (`secret-links.md`) isn't one.
fn holds_secrets(rel: &Path) -> bool {
    let name = rel.file_name().unwrap_or_default().to_string_lossy();
    let ending = rel.extension().unwrap_or_default();
    let is = |endings: &[&str]| endings.iter().any(|e| ending.eq_ignore_ascii_case(e));
    // Code may be named for the settings it reads (`jest.env.js`).
    let settings = !is(&["js", "mjs", "cjs", "ts"])
        && (name.to_ascii_lowercase().split('.').skip(1))
            .any(|part| ["env", "tfvars", "tfstate"].contains(&part));
    ((secret(&name) || settings) && !is(&["md", "markdown"]))
        || rel.iter().any(|part| is_private(&part.to_string_lossy()))
}

/// The document `link` names in the project folder `root`.
pub fn read(root: &Path, link: &str) -> Result<Document, BridgeError> {
    let real = root.canonicalize().map_err(|_| refused(NO_FOLDER))?;
    let at = real.join(from_root(root, &real, link)?);
    // Not blocking, so a pipe with a document's name can't hold the read.
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(NO_LINKS | libc::O_NONBLOCK)
        .open(&at)
        .map_err(unread)?;
    if !file.metadata().map_err(unread)?.is_file() {
        return Err(refused(NOT_ONE));
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(unread)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(refused(TOO_LONG));
    }
    let text = String::from_utf8(bytes).map_err(|_| refused(NOT_TEXT))?;
    if text.contains('\0') {
        return Err(refused(NOT_TEXT));
    }
    let name = at.file_name().unwrap_or_default().to_string_lossy();
    Ok(Document {
        name: name.into_owned(),
        text,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn project() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir_all(d.path().join("site/docs/.private")).unwrap();
        fs::write(d.path().join("site/docs/plan.md"), "# Plan").unwrap();
        fs::write(d.path().join("secret.md"), "outside").unwrap();
        d
    }

    fn why(root: &Path, link: &str) -> String {
        match read(root, link) {
            Err(BridgeError::Refused(why)) => why,
            other => panic!("{link:?} gave {other:?}"),
        }
    }

    #[test]
    fn a_document_in_the_projects_folder_reads_by_either_path() {
        let d = project();
        let root = d.path().join("site");
        let plan = Document {
            name: "plan.md".into(),
            text: "# Plan".into(),
        };
        assert_eq!(read(&root, "docs/plan.md").unwrap(), plan);
        let absolute = root.join("docs/plan.md");
        assert_eq!(read(&root, absolute.to_str().unwrap()).unwrap(), plan);
        // The folder's real path too, whichever of the two the project was added by.
        let real = root.canonicalize().unwrap().join("docs/plan.md");
        assert_eq!(read(&root, real.to_str().unwrap()).unwrap(), plan);
        let alias = d.path().join("alias");
        symlink(&root, &alias).unwrap();
        assert_eq!(read(&alias, real.to_str().unwrap()).unwrap(), plan);
    }

    #[test]
    fn nothing_outside_the_projects_folder_is_read() {
        let d = project();
        let root = d.path().join("site");
        // A folder whose name only begins like the project's.
        fs::create_dir(d.path().join("site-two")).unwrap();
        fs::write(d.path().join("site-two/a.md"), "outside").unwrap();
        let outside = d.path().join("secret.md");
        let sibling = d.path().join("site-two/a.md");
        let climbs = root.join("../secret.md");
        for link in [
            outside.to_str().unwrap(),
            sibling.to_str().unwrap(),
            climbs.to_str().unwrap(),
            "../secret.md",
            "docs/../../secret.md",
            "docs/../docs/plan.md",
            "/etc/hosts.txt",
            root.to_str().unwrap(),
            "",
        ] {
            assert_eq!(why(&root, link), OUTSIDE, "{link:?}");
        }
    }

    #[test]
    fn any_text_file_reads_but_not_one_that_looks_like_secrets() {
        let d = project();
        let root = d.path().join("site");
        fs::create_dir(root.join("Secrets")).unwrap();
        for name in ["app.ts", "jest.env.js", "run.log", "secret-links.md"] {
            fs::write(root.join(name), "as written").unwrap();
            assert_eq!(read(&root, name).unwrap().text, "as written", "{name}");
        }
        for name in [
            "server.pem",
            "client_secret.json",
            "credentials.txt",
            "prod.env",
            "Local.ENV",
            "prod.tfvars",
            "terraform.tfstate.backup",
            "Secrets/a.md",
        ] {
            fs::write(root.join(name), "k").unwrap();
            assert_eq!(why(&root, name), SECRETS, "{name}");
        }
    }

    #[test]
    fn hidden_names_and_folders_are_refused() {
        let d = project();
        let root = d.path().join("site");
        fs::write(root.join("docs/.private/a.md"), "hidden").unwrap();
        fs::write(root.join(".env.txt"), "KEY=1").unwrap();
        fs::create_dir(root.join("folder.md")).unwrap();
        for link in ["docs/.private/a.md", ".env.txt", ".env"] {
            assert_eq!(why(&root, link), OUTSIDE, "{link:?}");
        }
        for link in ["docs", "folder.md"] {
            assert_eq!(why(&root, link), NOT_ONE, "{link:?}");
        }
        assert_eq!(why(&root, "docs/gone.md"), MISSING);
        assert_eq!(why(&root, "docs/plan.md/a.md"), MISSING);
        assert_eq!(why(Path::new(""), "docs/plan.md"), NO_FOLDER);
        assert_eq!(why(&root.join("gone"), "docs/plan.md"), NO_FOLDER);
    }

    #[test]
    fn a_symlink_anywhere_on_the_way_is_refused() {
        let d = project();
        let root = d.path().join("site");
        symlink(d.path().join("secret.md"), root.join("docs/link.md")).unwrap();
        symlink(d.path(), root.join("up")).unwrap();
        assert_eq!(why(&root, "docs/link.md"), LINKED);
        assert_eq!(why(&root, "up/secret.md"), LINKED);
    }

    #[test]
    fn a_pipe_a_long_file_and_bytes_that_arent_text_are_refused() {
        let d = project();
        let root = d.path().join("site");
        let pipe = std::ffi::CString::new(root.join("pipe.md").to_str().unwrap()).unwrap();
        // SAFETY: `pipe` is a valid C string for the whole call.
        assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);
        assert_eq!(why(&root, "pipe.md"), NOT_ONE);
        let most = "a".repeat(MAX_BYTES as usize);
        fs::write(root.join("most.md"), &most).unwrap();
        assert_eq!(read(&root, "most.md").unwrap().text, most);
        fs::write(root.join("long.md"), most + "a").unwrap();
        assert_eq!(why(&root, "long.md"), TOO_LONG);
        fs::write(root.join("bytes.md"), [0xff, 0xfe]).unwrap();
        fs::write(root.join("nul.md"), "a\0b").unwrap();
        assert_eq!(why(&root, "bytes.md"), NOT_TEXT);
        assert_eq!(why(&root, "nul.md"), NOT_TEXT);
    }
}
