//! A bead's canvas: one Excalidraw scene per bead, kept as a plain file in
//! the project at `.yoke/canvas/<bead>/canvas.excalidraw`. Reads and writes go
//! through the bridge, so a project on another Mac is reached over ssh like
//! every other project call. A save links the canvas from a bead that isn't
//! linked yet: a comment naming the file, then a `canvas` label, which marks
//! it linked.

use crate::beads::{self, Write};
use crate::bridge::{BridgeError, KitchenBridge, Result, CALL_TIMEOUT};
use crate::store::Project;
use serde::Serialize;

pub const DIR: &str = ".yoke/canvas";
pub const FILE: &str = "canvas.excalidraw";
pub const LABEL: &str = "canvas";
/// Larger scenes are refused: every save sends the whole file, pasted images included.
pub const MAX_SCENE: usize = 20 * 1024 * 1024;

/// The scene file, relative to the project folder.
pub fn rel_path(bead: &str) -> Result<String> {
    beads::check_bead_id(bead)?;
    // One path component, never `.`, `..` or hidden.
    if !bead.starts_with(|c: char| c.is_ascii_alphanumeric()) {
        return Err(BridgeError::Invalid(format!("bad bead id: {bead:?}")));
    }
    Ok(format!("{DIR}/{bead}/{FILE}"))
}

/// Prints the file, or exits 3 when there is none.
const LOAD: &str = r#"[ -f "$1" ] || exit 3; exec cat "$1""#;

/// Copies the uploaded temp file `$1` over `$2`, in `$2`'s own folder first
/// so the rename is atomic.
const SAVE: &str = r#"set -e
trap 'rm -f "$1" "$t"' EXIT
mkdir -p "$(dirname "$2")"
t="$2.tmp.$$"
cat "$1" > "$t"
mv -f "$t" "$2""#;

/// The scene in `bead`'s canvas file, or `None` when it has none yet.
pub fn load(b: &KitchenBridge, project: &Project, bead: &str) -> Result<Option<String>> {
    let rel = rel_path(bead)?;
    let out = sh(b, project, LOAD, &[&rel])?;
    match out.code {
        Some(0) => Ok(Some(out.stdout)),
        Some(3) => Ok(None),
        _ => Err(failed("reading", &rel, &out.stderr)),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Saved {
    /// An empty canvas with no file yet: nothing written.
    Skipped,
    /// Written, and the bead, which didn't link the canvas yet, now does.
    Linked,
    Updated,
}

/// Write `scene` to `bead`'s canvas file. `empty` says the scene has nothing
/// drawn: an empty canvas makes no file, but empties one that exists.
/// `linked` says the bead already has the `canvas` label; if it hasn't, the
/// link is written after the file, so a failed link is tried again next save.
pub fn save(
    b: &KitchenBridge,
    project: &Project,
    bead: &str,
    scene: &str,
    empty: bool,
    linked: bool,
    actor: &str,
) -> Result<Saved> {
    let rel = rel_path(bead)?;
    if scene.len() > MAX_SCENE {
        return Err(BridgeError::Invalid(format!(
            "this canvas is {} MB; the most a canvas can hold is {} MB (pasted images count)",
            scene.len() / (1024 * 1024),
            MAX_SCENE / (1024 * 1024)
        )));
    }
    check_scene(scene)?;
    if empty && sh(b, project, r#"[ -f "$1" ]"#, &[&rel])?.code != Some(0) {
        return Ok(Saved::Skipped);
    }
    let name = format!("yoke-canvas-{}.excalidraw", ulid::Ulid::new());
    let tmp = b.put_temp_file(&project.kitchen.host, &name, scene.as_bytes())?;
    let out = sh(b, project, SAVE, &[&tmp, &rel])?;
    if !out.success() {
        return Err(failed("saving", &rel, &out.stderr));
    }
    if linked {
        return Ok(Saved::Updated);
    }
    // The comment first: if the label then fails, the next save writes both again.
    let text = format!("Canvas: {rel} (drawn in Yoke; opens in Excalidraw).");
    beads::write(b, project, bead, &Write::Comment { text }, actor)?;
    let label = Write::Label {
        label: LABEL.into(),
    };
    beads::write(b, project, bead, &label, actor)?;
    Ok(Saved::Linked)
}

/// A scene is an Excalidraw document: a JSON object with an `elements` array.
fn check_scene(scene: &str) -> Result<()> {
    let v: serde_json::Value = serde_json::from_str(scene)
        .map_err(|e| BridgeError::Invalid(format!("canvas scene isn't JSON: {e}")))?;
    if v.get("type").and_then(|t| t.as_str()) != Some("excalidraw")
        || !v.get("elements").is_some_and(|e| e.is_array())
    {
        return Err(BridgeError::Invalid(
            "canvas scene isn't an Excalidraw document".into(),
        ));
    }
    Ok(())
}

fn sh(
    b: &KitchenBridge,
    project: &Project,
    script: &str,
    args: &[&str],
) -> Result<crate::exec::Output> {
    if project.folder.is_empty() {
        return Err(BridgeError::Invalid("project has no folder yet".into()));
    }
    let mut argv: Vec<String> = vec!["/bin/sh".into(), "-c".into(), script.into(), "sh".into()];
    argv.extend(args.iter().map(|a| a.to_string()));
    b.run(
        &project.kitchen.host,
        Some(&project.folder),
        &argv,
        CALL_TIMEOUT,
    )
}

fn failed(doing: &str, rel: &str, stderr: &str) -> BridgeError {
    let first = stderr.trim().lines().next().unwrap_or("");
    BridgeError::Failed(format!("{doing} {rel}: {first}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::fs;

    const SCENE: &str =
        r#"{"type":"excalidraw","version":2,"elements":[{"id":"a","type":"rectangle"}]}"#;

    fn rig_with_folder() -> (Rig, String) {
        let rig = Rig::new();
        let folder = rig.dir.path().join("proj");
        fs::create_dir_all(&folder).unwrap();
        (rig, folder.to_str().unwrap().to_string())
    }

    #[test]
    fn a_bead_id_that_would_leave_the_canvas_folder_is_refused() {
        for bad in ["..", ".", ".hidden", "a/b", "", "-x", "a b"] {
            assert!(rel_path(bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            rel_path("yoke-865.2").unwrap(),
            ".yoke/canvas/yoke-865.2/canvas.excalidraw"
        );
    }

    #[test]
    fn save_then_load_round_trips_on_this_mac_and_over_ssh() {
        for host in ["local", "box"] {
            let (rig, folder) = rig_with_folder();
            let p = rig.project(host, "chef", &folder);
            assert_eq!(load(&rig.bridge, &p, "b-1").unwrap(), None, "{host}");
            let saved = save(&rig.bridge, &p, "b-1", SCENE, false, false, "Pat").unwrap();
            assert_eq!(saved, Saved::Linked, "{host}");
            assert_eq!(
                load(&rig.bridge, &p, "b-1").unwrap().as_deref(),
                Some(SCENE),
                "{host}"
            );
            let on_disk = fs::read_to_string(format!("{folder}/{}", rel_path("b-1").unwrap()));
            assert_eq!(on_disk.unwrap(), SCENE, "{host}");
        }
    }

    #[test]
    fn an_unlinked_bead_gets_the_comment_then_the_label_and_a_linked_one_nothing() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        save(&rig.bridge, &p, "b-1", SCENE, false, false, "Pat").unwrap();
        let again = SCENE.replace("rectangle", "ellipse");
        assert_eq!(
            save(&rig.bridge, &p, "b-1", &again, false, true, "Pat").unwrap(),
            Saved::Updated
        );
        let calls = rig.calls();
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert_eq!(&calls[0][..4], ["comment", "b-1", "--actor", "Pat"]);
        assert!(calls[0][5].contains(".yoke/canvas/b-1/canvas.excalidraw"));
        assert_eq!(
            calls[1],
            ["update", "b-1", "--add-label", "canvas", "--actor", "Pat"]
        );
    }

    #[test]
    fn a_file_made_elsewhere_or_a_link_that_failed_is_linked_on_the_next_save() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let file = format!("{folder}/{}", rel_path("b-1").unwrap());
        fs::create_dir_all(std::path::Path::new(&file).parent().unwrap()).unwrap();
        fs::write(&file, SCENE).unwrap();
        assert_eq!(
            save(&rig.bridge, &p, "b-1", SCENE, false, false, "Pat").unwrap(),
            Saved::Linked
        );
        assert_eq!(rig.calls().len(), 2);
    }

    #[test]
    fn a_scene_over_the_cap_is_refused_before_anything_is_written() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let big = format!(
            r#"{{"type":"excalidraw","elements":[],"files":{{"f":"{}"}}}}"#,
            "a".repeat(MAX_SCENE)
        );
        let err = save(&rig.bridge, &p, "b-1", &big, false, false, "Pat").unwrap_err();
        assert!(err.to_string().contains("20 MB"), "{err}");
        assert!(!rig.dir.path().join("proj/.yoke").exists());
    }

    #[test]
    fn an_empty_canvas_makes_no_file_but_empties_one_that_exists() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let empty = r#"{"type":"excalidraw","elements":[]}"#;
        assert_eq!(
            save(&rig.bridge, &p, "b-1", empty, true, false, "Pat").unwrap(),
            Saved::Skipped
        );
        assert!(!rig.dir.path().join("proj/.yoke").exists());
        assert!(rig.calls().is_empty());
        save(&rig.bridge, &p, "b-1", SCENE, false, false, "Pat").unwrap();
        assert_eq!(
            save(&rig.bridge, &p, "b-1", empty, true, true, "Pat").unwrap(),
            Saved::Updated
        );
        assert_eq!(
            load(&rig.bridge, &p, "b-1").unwrap().as_deref(),
            Some(empty)
        );
    }

    #[test]
    fn a_save_leaves_no_temp_files_behind() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        save(&rig.bridge, &p, "b-1", SCENE, false, false, "Pat").unwrap();
        let dir = rig.dir.path().join("proj/.yoke/canvas/b-1");
        let names: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names, [FILE]);
    }

    #[test]
    fn an_external_edit_is_what_the_next_load_returns() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        save(&rig.bridge, &p, "b-1", SCENE, false, false, "Pat").unwrap();
        let edited = SCENE.replace("rectangle", "diamond");
        fs::write(format!("{folder}/{}", rel_path("b-1").unwrap()), &edited).unwrap();
        assert_eq!(load(&rig.bridge, &p, "b-1").unwrap(), Some(edited));
    }

    #[test]
    fn a_scene_that_isnt_excalidraw_is_refused_before_anything_is_written() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        for bad in ["not json", "{}", r#"{"type":"excalidraw"}"#, "[1]"] {
            assert!(
                save(&rig.bridge, &p, "b-1", bad, false, false, "Pat").is_err(),
                "{bad}"
            );
        }
        assert!(!rig.dir.path().join("proj/.yoke").exists());
    }
}
