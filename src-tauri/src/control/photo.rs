//! Phone pictures use the chat's image format and the command's stable id for replay.
use crate::library::Library;

/// Save the pictures before dispatching the message. A failure may leave a picture in Library,
/// but never tells the phone the agents have it. Retrying the same command keeps only one copy.
pub(super) fn prepare(
    bridge: &crate::bridge::KitchenBridge,
    project: &crate::store::Project,
    id: &str,
    text: &str,
    by: &str,
) -> Result<String, String> {
    crate::chat::with_saved_images(
        text,
        |n, ext, bytes| {
            crate::bridge::check_id(id).map_err(|e| e.to_string())?;
            let valid = match ext {
                "jpg" => bytes.starts_with(b"\xff\xd8\xff"),
                "png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                _ => false,
            };
            if bytes.len() > 64 * 1024 || !valid {
                return Err("That photo is too large or isn't a JPEG or PNG.".into());
            }
            let path = Library::keep_phone_photo(
                bridge.store(),
                &project.id,
                &format!("{id}-{n}"),
                bytes,
                by,
                crate::chat::now_ms(),
            )
            .map_err(|e| match e.kind() {
                // The Library's own refusal, already in plain words.
                std::io::ErrorKind::InvalidInput if e.raw_os_error().is_none() => e.to_string(),
                _ => {
                    eprintln!("yoke: saving a phone photo: {e}");
                    super::NOT_SAVED.into()
                }
            })?;
            // As with a desktop attachment, agents on another Mac need their own readable copy.
            if project.is_local() {
                Ok(path.to_string_lossy().into_owned())
            } else {
                crate::capture::attach(bridge, project, &path)
                    .map(|a| a.path)
                    .map_err(|e| {
                        eprintln!("yoke: copying a phone photo to the agents' Mac: {e}");
                        "Yoke couldn't copy the photo to the Mac your agents run on. Try again."
                            .into()
                    })
            }
        },
        |_| {},
    )
}

/// The phone has the picture itself, not a file opener. Leave the agent's attachment list on
/// the Mac: removing it before screening also keeps a redacted path out of the returned bubble.
pub(super) fn for_phone(text: &str) -> String {
    let lines: Vec<_> = text.split_inclusive('\n').collect();
    let mut out = String::new();
    let mut open: Option<&str> = None;
    let mut n = 0;
    while n < lines.len() {
        let line = lines[n].trim();
        if let Some(marker) = open {
            if line.starts_with(marker) {
                open = None;
            }
        } else if let Some(marker) = crate::chat::fence_opening(line) {
            open = Some(marker);
        } else if line == "Attached:" {
            let mut end = n + 1;
            while end < lines.len() && lines[end].starts_with("- /") {
                end += 1;
            }
            if end > n + 1 && lines.get(end).is_some_and(|l| l.trim().is_empty()) {
                if let Some(image) = lines.get(end + 1).map(|l| l.trim()) {
                    if crate::chat::image_line(image).is_some_and(|(alt, _)| &image[alt] == "Photo")
                    {
                        n = end + 1;
                        continue;
                    }
                }
            }
        }
        out.push_str(lines[n]);
        n += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use std::fs;

    #[test]
    fn a_phone_photo_is_kept_in_library_and_named_for_the_agents_once_on_replay() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let store = rig.bridge.store();
        let bytes = b"\xff\xd8\xff\xe0test-jpeg\xff\xd9";
        let path =
            Library::keep_phone_photo(store, &project.id, "command-0", bytes, "Sam", 1).unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
        assert_eq!(
            Library::keep_phone_photo(store, &project.id, "command-0", bytes, "Sam", 2).unwrap(),
            path
        );
        let library = Library::of(store.dir(), &project.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].mime, "image/jpeg");
        assert_eq!(library.bytes(&items[0].id).unwrap().1, bytes);
        assert!(library
            .openable(&items[0].id)
            .unwrap()
            .to_string_lossy()
            .ends_with(".jpg"));
        let named = format!("Look at lib-{}", items[0].id);
        assert!(
            library.with_refs(&named).contains(path.to_str().unwrap()),
            "an agent told of the item gets its file"
        );
    }

    #[test]
    fn sending_a_photo_again_after_a_failure_keeps_one_library_item() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let store = rig.bridge.store();
        let keep = |photo: &str, bytes: &[u8]| {
            Library::keep_phone_photo(store, &project.id, photo, bytes, "Sam", 1)
        };
        let bytes = b"\xff\xd8\xff\xe0one";
        let first = keep("first-0", bytes).unwrap();
        assert_eq!(keep("again-0", bytes).unwrap(), first);
        assert_ne!(keep("other-0", b"\xff\xd8\xff\xe0two").unwrap(), first);
        let library = Library::of(store.dir(), &project.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 2);
        let one = items
            .iter()
            .find(|i| library.openable(&i.id).unwrap() == first)
            .unwrap();
        library.remove(&one.id, "Sam", 2).unwrap();
        assert!(
            keep("first-0", bytes).is_err(),
            "a replay leaves it removed"
        );
        assert!(keep("again-0", bytes).is_err());
        assert_ne!(keep("new-0", bytes).unwrap(), first, "a new send keeps it");
    }

    #[test]
    fn the_mac_sends_the_photo_and_caption_and_gives_the_agent_its_library_path() {
        use super::super::{AppHost, Host};
        use crate::bridge::tests::Rig;
        use std::sync::Arc;
        let rig = Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let root = rig.bridge.store().dir().to_path_buf();
        let Rig { dir, bridge } = rig;
        let host = AppHost {
            bridge: Arc::new(bridge),
            threads: Arc::new(crate::chat::Threads::new(&root)),
            stop: Arc::new(crate::stop::Stop::load(&root)),
        };
        let text = format!(
            "Check this bed\n\n![Photo](data:image/png;base64,{})",
            base64::engine::general_purpose::STANDARD
                .encode(include_bytes!("../../icons/32x32.png"))
        );
        let id = &crate::store::new_id();
        host.send(&project.id, &text, id).unwrap();
        // The relay replays after the Mac quit before acknowledging the command.
        let host = AppHost {
            bridge: Arc::clone(&host.bridge),
            threads: Arc::new(crate::chat::Threads::new(&root)),
            stop: Arc::clone(&host.stop),
        };
        host.send(&project.id, &text, id).unwrap();
        let events = host.threads.poll(&host.bridge, &project.id).unwrap().events;
        let sent: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                crate::chat::Event::Sent { text, context, .. } => Some((text, context)),
                _ => None,
            })
            .collect();
        assert_eq!(sent.len(), 1);
        assert!(sent[0].0.starts_with("Check this bed\n\nAttached:\n- /"));
        assert_eq!(for_phone(sent[0].0), text);
        let library = Library::of(&root, &project.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 1);
        let path = library.openable(&items[0].id).unwrap();
        assert!(sent[0].0.contains(path.to_str().unwrap()));
        assert!(sent[0].1.is_none());
        let shown = events
            .iter()
            .find(|e| matches!(e, crate::chat::Event::Sent { .. }))
            .unwrap();
        match super::super::phone_event(shown) {
            crate::chat::Event::Sent { text: shown, .. } => assert_eq!(shown, text),
            _ => unreachable!(),
        }
        let calls = fs::read_to_string(dir.path().join("kitchen.log")).unwrap();
        assert!(
            calls.contains(path.to_str().unwrap()),
            "the ticket names the photo the agent can read"
        );
        let blocked = host
            .bridge
            .store()
            .add_project("No space", "/work/other", project.kitchen.clone())
            .unwrap();
        let folder = root.join("library").join(&blocked.id);
        fs::create_dir_all(&folder).unwrap();
        fs::write(folder.join("files"), "a file prevents saving a photo").unwrap();
        let blocked_id = crate::store::new_id();
        assert_eq!(
            host.send(&blocked.id, &text, &blocked_id).unwrap_err(),
            "Your Mac couldn't save it. Check its free space, then try again."
        );
        assert!(
            host.threads.fate(&blocked.id, &blocked_id).is_none(),
            "nothing was dispatched when Library refused it"
        );
    }

    #[test]
    fn removing_a_photo_or_forgetting_its_project_does_not_recreate_it_on_replay() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let store = rig.bridge.store();
        let id = crate::store::new_id();
        let text = format!(
            "![Photo](data:image/png;base64,{})",
            base64::engine::general_purpose::STANDARD
                .encode(include_bytes!("../../icons/32x32.png"))
        );
        prepare(&rig.bridge, &project, &id, &text, "Sam").unwrap();
        let library = Library::of(store.dir(), &project.id).unwrap();
        let item = library.list().unwrap().remove(0);
        library
            .remove(&item.id, "Sam", crate::chat::now_ms())
            .unwrap();
        assert_eq!(
            prepare(&rig.bridge, &project, &id, &text, "Sam").unwrap_err(),
            "That photo was removed from the project's Library. Take it again to send it."
        );
        assert!(library.list().unwrap().is_empty());
        store.remove_project(&project.id).unwrap();
        crate::library::forget_project(store.dir(), &project.id).unwrap();
        assert!(prepare(&rig.bridge, &project, &id, &text, "Sam").is_err());
        assert!(!store.dir().join("library").join(&project.id).exists());
    }

    #[test]
    fn a_project_on_another_mac_gets_its_own_readable_copy() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project("box", "chef", "/work/chef");
        let bytes = include_bytes!("../../icons/32x32.png");
        let text = format!(
            "Look\n\n![Photo](data:image/png;base64,{})",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        );
        let sent = prepare(&rig.bridge, &project, &crate::store::new_id(), &text, "Sam").unwrap();
        let path = sent
            .lines()
            .find_map(|l| l.strip_prefix("- /").map(|p| format!("/{p}")))
            .unwrap();
        assert!(!path.starts_with(rig.bridge.store().dir().to_str().unwrap()));
        assert_eq!(fs::read(&path).unwrap(), bytes);
        fs::remove_file(&path).unwrap();
        let library = Library::of(rig.bridge.store().dir(), &project.id).unwrap();
        let items = library.list().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(library.bytes(&items[0].id).unwrap().1, bytes);
        assert_eq!(for_phone(&sent), text);
        let ssh = rig.dir.path().join("ssh");
        fs::write(&ssh, "#!/bin/sh\necho 'box: No space left' >&2\nexit 1\n").unwrap();
        assert_eq!(
            prepare(&rig.bridge, &project, &crate::store::new_id(), &text, "Sam").unwrap_err(),
            "Yoke couldn't copy the photo to the Mac your agents run on. Try again."
        );
    }

    #[test]
    fn phone_bubbles_keep_code_examples_and_non_photo_attachments_as_written() {
        let photo = "![Photo](data:image/jpeg;base64,/9j/2Q==)";
        let attachment = format!("Attached:\n- /tmp/photo.jpg\n\n{photo}");
        assert_eq!(for_phone(&attachment), photo);
        for mark in ["```", "~~~~"] {
            let code = format!("{mark}text\n{attachment}\n{mark}");
            assert_eq!(for_phone(&code), code);
        }
        assert_eq!(
            for_phone("Attached:\n- /tmp/notes.txt\n"),
            "Attached:\n- /tmp/notes.txt\n"
        );
    }

    #[test]
    fn text_only_does_not_create_files_and_invalid_picture_bytes_are_not_kept() {
        let rig = crate::bridge::tests::Rig::new();
        let project = rig.project(crate::store::LOCAL, "chef", "/work/chef");
        let store = rig.bridge.store();
        assert_eq!(
            prepare(&rig.bridge, &project, "not-an-id", "Just words", "Sam"),
            Ok("Just words".into())
        );
        let id = crate::store::new_id();
        assert!(prepare(
            &rig.bridge,
            &project,
            &id,
            "![Photo](data:image/jpeg;base64,bm90LWEtcGhvdG8=)",
            "Sam"
        )
        .is_err());
        assert!(Library::of(store.dir(), &project.id)
            .unwrap()
            .list()
            .unwrap()
            .is_empty());
    }
}
