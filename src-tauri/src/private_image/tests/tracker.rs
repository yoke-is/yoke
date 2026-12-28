use super::*;
use crate::private_image::tracker::spot;
use std::collections::BTreeMap;
use std::os::unix::fs::symlink;

/// A home folder with a project that has a tracker, and Yoke's data folder with an open image.
struct Mac {
    _dir: tempfile::TempDir,
    root: PathBuf,
    disk: FakeDisk,
    place: Place,
}

impl Mac {
    /// `data` is Yoke's data folder, by its path in the root folder.
    fn with_data(data: &str, before: impl Fn(&Path)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        tracker(&root.join("home/code/app"));
        std::fs::create_dir_all(root.join("home/data")).unwrap();
        before(&root);
        let (keys, disk) = (FakeKeys::default(), FakeDisk::default());
        let place = place(&root.join(data));
        make(&place, &keys, &disk).unwrap();
        open(&place, &keys, &disk).unwrap();
        Mac {
            _dir: dir,
            root,
            disk,
            place,
        }
    }

    fn new() -> Self {
        Self::with_data("home/data", |_| {})
    }

    /// Asks for the project at `folder`, checking that nothing on the Mac changed.
    fn ask(&self, folder: &str) -> Result<(PathBuf, PathBuf), String> {
        let before = listing(&self.root);
        let said = spot(&self.place, &self.disk, &self.root.join(folder));
        assert_eq!(listing(&self.root), before, "asking changed a file");
        said.map(|s| (s.image().into(), s.link().into()))
    }

    fn refused_for(&self, folder: &str, above: &Path) {
        let said = self.ask(folder).unwrap_err();
        let named = format!("{} has a task tracker", above.display());
        assert!(said.contains(&named), "{said}");
    }
}

/// Everything in `dir`: a file's bytes, where a link leads, or nothing for a folder. No link is followed.
fn listing(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut all = BTreeMap::new();
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let (path, kind) = (e.path(), e.file_type().unwrap());
        let holds = if kind.is_symlink() {
            let to = std::fs::read_link(&path).unwrap();
            to.into_os_string().into_encoded_bytes()
        } else if kind.is_dir() {
            all.append(&mut listing(&path));
            Vec::new()
        } else {
            std::fs::read(&path).unwrap()
        };
        all.insert(path, holds);
    }
    all
}

fn tracker(folder: &Path) {
    std::fs::create_dir_all(folder.join(".beads")).unwrap();
    std::fs::write(folder.join(".beads/issues.db"), "tasks").unwrap();
}

#[test]
fn a_tracker_with_none_above_it_has_a_place_in_the_image() {
    let mac = Mac::new();
    let (image, link) = mac.ask("home/code/app").unwrap();
    assert_eq!(image, mac.place.at.join("files/tracker"));
    assert_eq!(link, mac.root.join("home/code/app/.beads"));
    // The same once the image has files in use.
    std::fs::create_dir(mac.place.at.join("files")).unwrap();
    assert_eq!(
        mac.ask("home/code/app").unwrap(),
        (image.clone(), link.clone())
    );
    // And once a tracker is there, which is for whoever moves one to deal with.
    std::fs::create_dir(&image).unwrap();
    assert_eq!(mac.ask("home/code/app").unwrap(), (image, link));
}

#[test]
fn a_tracker_in_the_home_folder_is_refused() {
    let mac = Mac::new();
    tracker(&mac.root.join("home"));
    mac.refused_for("home/code/app", &mac.root.join("home"));
}

#[test]
fn a_tracker_above_only_the_project_is_refused() {
    let mac = Mac::new();
    tracker(&mac.root.join("home/code"));
    mac.refused_for("home/code/app", &mac.root.join("home/code"));
}

#[test]
fn a_tracker_above_only_the_image_is_refused() {
    let mac = Mac::new();
    tracker(&mac.root.join("home/data"));
    mac.refused_for("home/code/app", &mac.root.join("home/data"));
}

#[test]
fn a_tracker_in_the_image_above_its_place_is_refused() {
    let mac = Mac::new();
    for above in [mac.place.at.join("files"), mac.place.at.clone()] {
        tracker(&above);
        mac.refused_for("home/code/app", &above);
        std::fs::remove_dir_all(above.join(".beads")).unwrap();
    }
}

#[test]
fn a_tracker_above_what_a_link_leads_to_is_refused() {
    // The project is reached through a link, and the tracker is two folders above where it leads.
    let mac = Mac::new();
    tracker(&mac.root.join("disk/a/b"));
    tracker(&mac.root.join("disk"));
    symlink(mac.root.join("disk/a"), mac.root.join("home/linked")).unwrap();
    mac.refused_for("home/linked/b", &mac.root.join("disk"));

    // So is Yoke's data folder.
    let mac = Mac::with_data("home/linked/data", |root| {
        std::fs::create_dir_all(root.join("disk/a/data")).unwrap();
        symlink(root.join("disk/a"), root.join("home/linked")).unwrap();
    });
    assert!(mac.ask("home/code/app").is_ok());
    tracker(&mac.root.join("disk"));
    mac.refused_for("home/code/app", &mac.root.join("disk"));
}

#[test]
fn a_link_named_beads_counts_even_when_it_leads_nowhere() {
    let mac = Mac::new();
    symlink("/nowhere", mac.root.join("home/.beads")).unwrap();
    mac.refused_for("home/code/app", &mac.root.join("home"));
}

#[test]
fn what_cant_be_looked_at_is_refused() {
    let mac = Mac::new();
    assert!(mac.ask("home/code/gone").is_err());
    let files = mac.place.at.join("files");
    let is_refused = |why: &str| {
        let said = mac.ask("home/code/app").unwrap_err();
        assert!(said.contains(why), "{said}");
    };
    // A link in the image would lead the tracker out of it.
    symlink(mac.root.join("home"), &files).unwrap();
    is_refused("files isn't a folder");
    std::fs::remove_file(&files).unwrap();
    std::fs::create_dir(&files).unwrap();
    symlink(mac.root.join("home"), files.join("tracker")).unwrap();
    is_refused("tracker isn't a folder");
    std::fs::remove_file(files.join("tracker")).unwrap();
    // A folder that can't be looked in might have a tracker.
    let mode = |to| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&files, std::fs::Permissions::from_mode(to)).unwrap();
    };
    mode(0o000);
    is_refused("couldn't look for");
    mode(0o700);

    close(&mac.place, &mac.disk, false).unwrap();
    let said = mac.ask("home/code/app").unwrap_err();
    assert_eq!(said, "the image isn't open");
}
