//! Reading a text file an agent links to in chat, for the host to look at in Yoke. Anyone's
//! message can name any path on this Mac, so only a file inside the project's own folder opens,
//! wherever links on the way to it lead.

use crate::bridge::BridgeError;
use crate::site_deploy::{is_private, secret};
use std::io::Read;
use std::path::Path;

/// The largest file shown.
const MAX_BYTES: u64 = 512 * 1024;

/// The text of the file at `path`, which must be inside `folder`, the project's.
pub fn read(folder: &Path, path: &str) -> Result<String, BridgeError> {
    let refused = |why: &str| BridgeError::Refused(why.into());
    let path = Path::new(path);
    let outside = || {
        refused("That file is outside this project's folder, so Yoke doesn't open it. Ask the agent to put it in its reply.")
    };
    if !path.is_absolute() {
        return Err(outside());
    }
    let root = folder
        .canonicalize()
        .map_err(|_| refused("This project's folder isn't on this Mac any more."))?;
    let gone = || refused("That file isn't on this Mac any more.");
    let real = match path.canonicalize() {
        Ok(real) => real,
        // Whether a file outside the project exists isn't said.
        Err(_) if path.starts_with(folder) || path.starts_with(&root) => return Err(gone()),
        Err(_) => return Err(outside()),
    };
    let inside = real.strip_prefix(&root).map_err(|_| outside())?;
    let name = real.file_name().unwrap_or_default().to_string_lossy();
    // A document about secrets (`secret-links.md`) isn't one.
    let key = name.to_ascii_lowercase().starts_with(".env")
        || (secret(&name)
            && real
                .extension()
                .is_none_or(|e| !e.eq_ignore_ascii_case("md")));
    let kept = |c: std::path::Component| is_private(&c.as_os_str().to_string_lossy());
    if key || inside.components().any(kept) {
        return Err(refused(
            "That file is where this project keeps its secrets, so Yoke doesn't show it.",
        ));
    }
    // Checked before opening it: a pipe would wait for someone to write to it.
    if !real.is_file() {
        return Err(gone());
    }
    let mut bytes = Vec::new();
    std::fs::File::open(&real)
        .and_then(|f| f.take(MAX_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|_| refused("Yoke couldn't read that file."))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(refused("That file is too long to show here."));
    }
    String::from_utf8(bytes)
        .ok()
        .filter(|text| !text.contains('\0'))
        .ok_or_else(|| refused("That file isn't text, so Yoke can't show it here."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn refusal(folder: &Path, path: &Path) -> String {
        match read(folder, &path.to_string_lossy()) {
            Err(BridgeError::Refused(why)) => why,
            other => panic!("{path:?} gave {other:?}"),
        }
    }

    #[test]
    fn a_text_file_in_the_projects_folder_opens_and_nothing_outside_it_does() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("yoke");
        fs::create_dir_all(project.join("docs")).unwrap();
        // A sibling whose name starts with the project's.
        fs::create_dir_all(dir.path().join("yoke-private")).unwrap();
        let doc = project.join("docs/autonomy-by-role-evaluation.md");
        let secret = dir.path().join("yoke-private/notes.md");
        fs::write(&doc, "# Autonomy by role").unwrap();
        fs::write(&secret, "not yours").unwrap();
        assert_eq!(
            read(&project, &doc.to_string_lossy()).unwrap(),
            "# Autonomy by role"
        );
        let up = project.join("docs/../../yoke-private/notes.md");
        std::os::unix::fs::symlink(&secret, project.join("docs/link.md")).unwrap();
        std::os::unix::fs::symlink(dir.path().join("yoke-private"), project.join("out")).unwrap();
        for path in [
            secret.clone(),
            up,
            project.join("docs/link.md"),
            project.join("out/notes.md"),
            // One that isn't there gets the same answer as one that is.
            dir.path().join("yoke-private/missing.md"),
        ] {
            assert!(
                refusal(&project, &path).contains("outside this project"),
                "{path:?}"
            );
        }
        assert!(
            refusal(&project, Path::new("docs/autonomy-by-role-evaluation.md")).contains("outside")
        );
    }

    #[test]
    fn a_project_reached_through_a_link_still_opens_its_files() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("real")).unwrap();
        fs::write(dir.path().join("real/a.md"), "A").unwrap();
        let linked = dir.path().join("linked");
        std::os::unix::fs::symlink(dir.path().join("real"), &linked).unwrap();
        for path in [linked.join("a.md"), dir.path().join("real/a.md")] {
            assert_eq!(read(&linked, &path.to_string_lossy()).unwrap(), "A");
        }
        assert!(refusal(&linked, &linked.join("b.md")).contains("any more"));
    }

    #[test]
    fn secrets_folders_pictures_long_files_and_pipes_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let at = |name: &str| dir.path().join(name);
        fs::create_dir(at("Secrets")).unwrap();
        fs::write(at("Secrets/key.md"), "k").unwrap();
        fs::write(at(".env.local"), "K=1").unwrap();
        std::os::unix::fs::symlink(at(".env.local"), at("settings.md")).unwrap();
        fs::write(at("server.pem"), "k").unwrap();
        for name in ["Secrets/key.md", ".env.local", "settings.md", "server.pem"] {
            assert!(refusal(dir.path(), &at(name)).contains("secrets"), "{name}");
        }
        fs::write(at("secret-links.md"), "How they work").unwrap();
        assert!(read(dir.path(), &at("secret-links.md").to_string_lossy()).is_ok());
        fs::write(at("a.png"), [0x89, b'P', 0, 0xff]).unwrap();
        fs::write(at("nul.txt"), "a\0b").unwrap();
        assert!(refusal(dir.path(), &at("a.png")).contains("isn't text"));
        assert!(refusal(dir.path(), &at("nul.txt")).contains("isn't text"));
        fs::write(at("most.md"), "a".repeat(MAX_BYTES as usize)).unwrap();
        fs::write(at("long.md"), "a".repeat(MAX_BYTES as usize + 1)).unwrap();
        assert_eq!(
            read(dir.path(), &at("most.md").to_string_lossy())
                .unwrap()
                .len() as u64,
            MAX_BYTES
        );
        assert!(refusal(dir.path(), &at("long.md")).contains("too long"));
        assert!(std::process::Command::new("/usr/bin/mkfifo")
            .arg(at("pipe.md"))
            .status()
            .unwrap()
            .success());
        assert!(refusal(dir.path(), &at("pipe.md")).contains("any more"));
        assert!(refusal(dir.path(), dir.path()).contains("any more"));
    }
}
