//! A bead's canvases: Excalidraw scenes kept as plain files in the project at
//! `.yoke/canvas/<bead>/<canvas>.excalidraw`, each with an optional picture of
//! it beside it (`<canvas>.png`) for agents to look at. The first canvas a bead
//! had is `canvas`. Reads and writes go through the bridge, so a project on
//! another Mac is reached over ssh like every other project call. A save links
//! a canvas from a bead that doesn't name it yet: a comment naming the file and
//! a `canvas` label, each written only if the bead doesn't have it, so a retry
//! never writes either twice.

use crate::beads::{self, Write};
use crate::bridge::{BridgeError, KitchenBridge, Result, CALL_TIMEOUT};
use crate::store::Project;
use serde::Serialize;

pub const DIR: &str = ".yoke/canvas";
pub const FILE: &str = "canvas.excalidraw";
/// The canvas a bead had before it could have several; its file is `FILE`.
pub const FIRST: &str = "canvas";
/// The longest canvas id.
const CANVAS_ID_MAX: usize = 40;
pub const LABEL: &str = "canvas";
/// Larger scenes are refused: every save sends the whole file, pasted images included.
pub const MAX_SCENE: usize = 20 * 1024 * 1024;

/// The first canvas's scene file, relative to the project folder.
pub fn rel_path(bead: &str) -> Result<String> {
    canvas_path(bead, FIRST)
}

/// Canvas `canvas`'s scene file, relative to the project folder.
pub fn canvas_path(bead: &str, canvas: &str) -> Result<String> {
    Ok(format!("{}.excalidraw", stem(bead, canvas)?))
}

/// The scene's path without its extension; the picture shares it.
fn stem(bead: &str, canvas: &str) -> Result<String> {
    beads::check_bead_id(bead)?;
    // One path component, never `.`, `..` or hidden.
    if !bead.starts_with(|c: char| c.is_ascii_alphanumeric()) {
        return Err(BridgeError::Invalid(format!("bad bead id: {bead:?}")));
    }
    let ok = canvas.len() <= CANVAS_ID_MAX
        && canvas.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        && canvas
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !ok {
        return Err(BridgeError::Invalid(format!("bad canvas id: {canvas:?}")));
    }
    Ok(format!("{DIR}/{bead}/{canvas}"))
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

/// The scene in `bead`'s canvas `canvas`, or `None` when it has no file yet.
pub fn load_named(
    b: &KitchenBridge,
    project: &Project,
    bead: &str,
    canvas: &str,
) -> Result<Option<String>> {
    let rel = canvas_path(bead, canvas)?;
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

/// Write `scene` to `bead`'s canvas `canvas`, with `png`, a picture of it,
/// beside it when given. `empty` says the scene has nothing
/// drawn: an empty canvas makes no file, but empties one that exists.
/// `linked` says the board saw a comment on the bead naming this canvas. When it didn't,
/// the bead is read and whichever of the comment and the label is missing is
/// written, after the file, so a link that failed is finished by a later save.
/// The linking comment names the picture too, when there is one.
#[allow(clippy::too_many_arguments)]
pub fn save_named(
    b: &KitchenBridge,
    project: &Project,
    bead: &str,
    canvas: &str,
    scene: &str,
    png: Option<&[u8]>,
    empty: bool,
    linked: bool,
    actor: &str,
) -> Result<Saved> {
    let stem = stem(bead, canvas)?;
    let rel = format!("{stem}.excalidraw");
    if scene.len() > MAX_SCENE {
        return Err(BridgeError::Invalid(format!(
            "this canvas is {:.1} MB; the most a canvas can hold is {} MB (pasted images count)",
            scene.len() as f64 / (1024.0 * 1024.0),
            MAX_SCENE / (1024 * 1024)
        )));
    }
    check_scene(scene)?;
    if let Some(png) = png {
        check_png(png)?;
    }
    if empty && sh(b, project, r#"[ -f "$1" ]"#, &[&rel])?.code != Some(0) {
        return Ok(Saved::Skipped);
    }
    put(b, project, "excalidraw", scene.as_bytes(), &rel)?;
    let picture = format!("{stem}.png");
    match png {
        Some(png) => put(b, project, "png", png, &picture)?,
        // A picture of the scene before is never left beside this one; a new one may follow.
        None => remove(b, project, &picture)?,
    }
    if linked {
        return Ok(Saved::Updated);
    }
    let now = beads::show(b, project, bead)?;
    if !now.comments.iter().any(|c| c.text.contains(&rel)) {
        let text = match png {
            Some(_) => format!(
                "Canvas: {rel} (drawn in Yoke; opens in Excalidraw). Picture of it: {picture}"
            ),
            None => format!("Canvas: {rel} (drawn in Yoke; opens in Excalidraw)."),
        };
        beads::write(b, project, bead, &Write::Comment { text }, actor)?;
    }
    if !now.bead.labels.iter().any(|l| l == LABEL) {
        let label = Write::Label {
            label: LABEL.into(),
        };
        beads::write(b, project, bead, &label, actor)?;
    }
    Ok(Saved::Linked)
}

/// Replace canvas `canvas`'s picture with `png`, or remove it when there is
/// none (an empty canvas, or one whose picture couldn't be drawn), so an agent
/// never looks at a picture of what was there before.
pub fn save_picture(
    b: &KitchenBridge,
    project: &Project,
    bead: &str,
    canvas: &str,
    png: Option<&[u8]>,
) -> Result<()> {
    let stem = stem(bead, canvas)?;
    let picture = format!("{stem}.png");
    let Some(png) = png else {
        return remove(b, project, &picture);
    };
    check_png(png)?;
    let scene = format!("{stem}.excalidraw");
    let has_scene = sh(b, project, r#"[ -f "$1" ]"#, &[&scene])?.code == Some(0);
    if !has_scene {
        return Err(BridgeError::Invalid(
            "that canvas has no saved scene to picture".into(),
        ));
    }
    put(b, project, "png", png, &picture)
}

fn remove(b: &KitchenBridge, project: &Project, rel: &str) -> Result<()> {
    let out = sh(b, project, r#"rm -f "$1""#, &[rel])?;
    if !out.success() {
        return Err(failed("removing", rel, &out.stderr));
    }
    Ok(())
}

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

fn check_png(png: &[u8]) -> Result<()> {
    if png.len() > MAX_SCENE {
        return Err(BridgeError::Invalid(format!(
            "this canvas's picture is over {} MB",
            MAX_SCENE / (1024 * 1024)
        )));
    }
    if !png.starts_with(PNG_SIGNATURE) {
        return Err(BridgeError::Invalid("canvas picture isn't a PNG".into()));
    }
    Ok(())
}

/// Write `bytes` to `rel` in the project folder, through a temp file.
fn put(b: &KitchenBridge, project: &Project, ext: &str, bytes: &[u8], rel: &str) -> Result<()> {
    let name = format!("yoke-canvas-{}.{ext}", ulid::Ulid::new());
    let tmp = b.put_temp_file(&project.kitchen.host, &name, bytes)?;
    let out = sh(b, project, SAVE, &[&tmp, rel])?;
    if !out.success() {
        return Err(failed("saving", rel, &out.stderr));
    }
    Ok(())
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

    /// A `bd` that keeps one bead's labels and comments in files beside it and
    /// logs each call's argv; `fail-label` makes the next label write fail.
    const BD: &str = r#"#!/bin/sh
d=$(dirname "$0"); touch "$d/labels" "$d/comments"
for a; do printf '%s\0' "$a"; done >> "$d/bd.log"; printf '\036' >> "$d/bd.log"
json() { printf '['; sep=; while IFS= read -r l; do printf '%s"%s"' "$sep" "$l"; sep=,; done < "$1"; printf ']'; }
case "$1" in
  show) printf '[{"id":"%s","labels":%s}]' "$2" "$(json "$d/labels")" ;;
  comments) printf '['; sep=; while IFS= read -r l; do printf '%s{"text":"%s"}' "$sep" "$l"; sep=,; done < "$d/comments"; printf ']' ;;
  comment) shift 5; printf '%s\n' "$1" >> "$d/comments" ;;
  update) if [ -f "$d/fail-label" ]; then rm "$d/fail-label"; echo "database is locked" >&2; exit 1; fi
    printf '%s\n' "$4" >> "$d/labels" ;;
esac
"#;

    fn rig_with_folder() -> (Rig, String) {
        use std::os::unix::fs::PermissionsExt;
        let rig = Rig::new();
        let folder = rig.dir.path().join("proj");
        fs::create_dir_all(&folder).unwrap();
        let bd = rig.dir.path().join("bd/bd");
        fs::create_dir_all(bd.parent().unwrap()).unwrap();
        fs::write(&bd, BD).unwrap();
        fs::set_permissions(&bd, fs::Permissions::from_mode(0o755)).unwrap();
        rig.bridge
            .set_tool("bd", Some(bd.to_str().unwrap()))
            .unwrap();
        (rig, folder.to_str().unwrap().to_string())
    }

    /// The writes the bd stub saw (not its reads), as argv without argv[0].
    fn bd_writes(rig: &Rig) -> Vec<Vec<String>> {
        fs::read_to_string(rig.dir.path().join("bd/bd.log"))
            .unwrap_or_default()
            .split('\x1e')
            .filter(|l| !l.is_empty())
            .map(|l| {
                l.split('\0')
                    .filter(|a| !a.is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|a| a[0] == "comment" || a[0] == "update")
            .collect()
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
    fn a_canvas_id_that_would_leave_the_bead_folder_is_refused() {
        for bad in [
            "..",
            ".x",
            "a/b",
            "",
            "-x",
            "A",
            "a b",
            "a.b",
            &"a".repeat(41),
        ] {
            assert!(canvas_path("b-1", bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            canvas_path("b-1", "01jf8z-2").unwrap(),
            ".yoke/canvas/b-1/01jf8z-2.excalidraw"
        );
        assert_eq!(canvas_path("b-1", FIRST).unwrap(), rel_path("b-1").unwrap());
    }

    #[test]
    fn a_bead_keeps_several_canvases_each_linked_by_its_own_comment_with_its_picture() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let png: &[u8] = b"\x89PNG\r\n\x1a\nfake";
        for canvas in ["c1", "c2"] {
            let saved = save_named(
                &rig.bridge,
                &p,
                "b-1",
                canvas,
                SCENE,
                Some(png),
                false,
                false,
                "Pat",
            );
            assert_eq!(saved.unwrap(), Saved::Linked, "{canvas}");
        }
        let other = SCENE.replace("rectangle", "ellipse");
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            "c2",
            &other,
            Some(png),
            false,
            true,
            "Pat",
        )
        .unwrap();
        assert_eq!(
            load_named(&rig.bridge, &p, "b-1", "c1").unwrap().as_deref(),
            Some(SCENE)
        );
        assert_eq!(
            load_named(&rig.bridge, &p, "b-1", "c2").unwrap().as_deref(),
            Some(other.as_str())
        );
        assert_eq!(load_named(&rig.bridge, &p, "b-1", FIRST).unwrap(), None);
        let dir = rig.dir.path().join("proj/.yoke/canvas/b-1");
        assert_eq!(fs::read(dir.join("c2.png")).unwrap(), png);
        let w = bd_writes(&rig);
        let kinds: Vec<_> = w.iter().map(|w| w[0].as_str()).collect();
        assert_eq!(kinds, ["comment", "update", "comment"], "{w:?}");
        assert_eq!(
            w[0][5],
            "Canvas: .yoke/canvas/b-1/c1.excalidraw (drawn in Yoke; opens in Excalidraw). \
             Picture of it: .yoke/canvas/b-1/c1.png"
        );
        assert!(w[2][5].contains(".yoke/canvas/b-1/c2.excalidraw"), "{w:?}");
    }

    #[test]
    fn a_picture_is_replaced_or_removed_so_it_never_shows_an_older_scene() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let pic = rig.dir.path().join("proj/.yoke/canvas/b-1/c1.png");
        let one: &[u8] = b"\x89PNG\r\n\x1a\none";
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            SCENE,
            Some(one),
            false,
            false,
            "Pat",
        )
        .unwrap();
        assert_eq!(fs::read(&pic).unwrap(), one);
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(b"\x89PNG\r\n\x1a\ntwo")).unwrap();
        assert_eq!(fs::read(&pic).unwrap(), b"\x89PNG\r\n\x1a\ntwo");
        save_picture(&rig.bridge, &p, "b-1", "c1", None).unwrap();
        assert!(!pic.exists());
        // Removing a picture that isn't there is fine.
        save_picture(&rig.bridge, &p, "b-1", "c1", None).unwrap();
    }

    #[test]
    fn a_picture_that_isnt_a_png_or_is_too_big_is_refused_before_anything_is_written() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let fake: &[u8] = b"GIF89a";
        let err = save_named(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            SCENE,
            Some(fake),
            false,
            false,
            "Pat",
        );
        assert!(err.unwrap_err().to_string().contains("isn't a PNG"));
        let mut big = b"\x89PNG\r\n\x1a\n".to_vec();
        big.resize(MAX_SCENE + 1, 0);
        let err = save_picture(&rig.bridge, &p, "b-1", "c1", Some(&big)).unwrap_err();
        assert!(err.to_string().contains("picture is over 20 MB"), "{err}");
        assert!(!rig.dir.path().join("proj/.yoke").exists());
        assert!(bd_writes(&rig).is_empty());
    }

    #[test]
    fn a_scene_saved_without_a_picture_removes_the_old_one() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let pic = rig.dir.path().join("proj/.yoke/canvas/b-1/c1.png");
        let one: &[u8] = b"\x89PNG\r\n\x1a\none";
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            SCENE,
            Some(one),
            false,
            false,
            "Pat",
        )
        .unwrap();
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            SCENE,
            None,
            false,
            true,
            "Pat",
        )
        .unwrap();
        assert!(!pic.exists());
    }

    #[test]
    fn a_picture_of_a_canvas_with_no_saved_scene_is_refused() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let png: &[u8] = b"\x89PNG\r\n\x1a\nx";
        let err = save_picture(&rig.bridge, &p, "b-1", "c1", Some(png)).unwrap_err();
        assert!(err.to_string().contains("no saved scene"), "{err}");
        assert!(!rig.dir.path().join("proj/.yoke").exists());
    }

    #[test]
    fn a_load_of_a_bad_canvas_id_is_refused() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        assert!(load_named(&rig.bridge, &p, "b-1", "../x").is_err());
    }

    #[test]
    fn save_then_load_round_trips_on_this_mac_and_over_ssh() {
        for host in ["local", "box"] {
            let (rig, folder) = rig_with_folder();
            let p = rig.project(host, "chef", &folder);
            assert_eq!(
                load_named(&rig.bridge, &p, "b-1", FIRST).unwrap(),
                None,
                "{host}"
            );
            let saved = save_named(
                &rig.bridge,
                &p,
                "b-1",
                FIRST,
                SCENE,
                None,
                false,
                true,
                "Pat",
            )
            .unwrap();
            assert_eq!(saved, Saved::Updated, "{host}");
            assert_eq!(
                load_named(&rig.bridge, &p, "b-1", FIRST)
                    .unwrap()
                    .as_deref(),
                Some(SCENE),
                "{host}"
            );
            let on_disk = fs::read_to_string(format!("{folder}/{}", rel_path("b-1").unwrap()));
            assert_eq!(on_disk.unwrap(), SCENE, "{host}");
        }
    }

    #[test]
    fn an_unlinked_bead_gets_the_comment_and_the_label_and_a_linked_one_nothing() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let first = save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            false,
            false,
            "Pat",
        )
        .unwrap();
        assert_eq!(first, Saved::Linked);
        let again = SCENE.replace("rectangle", "ellipse");
        assert_eq!(
            save_named(
                &rig.bridge,
                &p,
                "b-1",
                FIRST,
                &again,
                None,
                false,
                true,
                "Pat"
            )
            .unwrap(),
            Saved::Updated
        );
        let w = bd_writes(&rig);
        assert_eq!(w.len(), 2, "{w:?}");
        assert_eq!(&w[0][..4], ["comment", "b-1", "--actor", "Pat"]);
        assert!(w[0][5].contains(".yoke/canvas/b-1/canvas.excalidraw"));
        assert_eq!(
            w[1],
            ["update", "b-1", "--add-label", "canvas", "--actor", "Pat"]
        );
    }

    #[test]
    fn a_link_whose_label_failed_is_finished_by_the_next_save_without_a_second_comment() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        fs::write(rig.dir.path().join("bd/fail-label"), "").unwrap();
        assert!(save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            false,
            false,
            "Pat"
        )
        .is_err());
        assert_eq!(
            save_named(
                &rig.bridge,
                &p,
                "b-1",
                FIRST,
                SCENE,
                None,
                false,
                false,
                "Pat"
            )
            .unwrap(),
            Saved::Linked
        );
        let kinds: Vec<_> = bd_writes(&rig).iter().map(|w| w[0].clone()).collect();
        assert_eq!(kinds, ["comment", "update", "update"]);
        let labels = fs::read_to_string(rig.dir.path().join("bd/labels")).unwrap();
        assert_eq!(labels, "canvas\n");
    }

    #[test]
    fn a_bead_the_board_thought_unlinked_but_is_linked_gets_no_writes() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            false,
            false,
            "Pat",
        )
        .unwrap();
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            false,
            false,
            "Pat",
        )
        .unwrap();
        assert_eq!(bd_writes(&rig).len(), 2);
    }

    #[test]
    fn a_file_made_elsewhere_is_linked_on_the_first_save() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let file = format!("{folder}/{}", rel_path("b-1").unwrap());
        fs::create_dir_all(std::path::Path::new(&file).parent().unwrap()).unwrap();
        fs::write(&file, SCENE).unwrap();
        assert_eq!(
            save_named(
                &rig.bridge,
                &p,
                "b-1",
                FIRST,
                SCENE,
                None,
                false,
                false,
                "Pat"
            )
            .unwrap(),
            Saved::Linked
        );
        assert_eq!(bd_writes(&rig).len(), 2);
    }

    #[test]
    fn a_scene_over_the_cap_is_refused_before_anything_is_written() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let big = format!(
            r#"{{"type":"excalidraw","elements":[],"files":{{"f":"{}"}}}}"#,
            "a".repeat(MAX_SCENE)
        );
        let err = save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            &big,
            None,
            false,
            false,
            "Pat",
        )
        .unwrap_err();
        assert!(err.to_string().contains("is 20.0 MB; the most"), "{err}");
        assert!(!rig.dir.path().join("proj/.yoke").exists());
    }

    #[test]
    fn an_empty_canvas_makes_no_file_but_empties_one_that_exists() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let empty = r#"{"type":"excalidraw","elements":[]}"#;
        assert_eq!(
            save_named(
                &rig.bridge,
                &p,
                "b-1",
                FIRST,
                empty,
                None,
                true,
                false,
                "Pat"
            )
            .unwrap(),
            Saved::Skipped
        );
        assert!(!rig.dir.path().join("proj/.yoke").exists());
        assert!(bd_writes(&rig).is_empty());
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            false,
            false,
            "Pat",
        )
        .unwrap();
        assert_eq!(
            save_named(
                &rig.bridge,
                &p,
                "b-1",
                FIRST,
                empty,
                None,
                true,
                true,
                "Pat"
            )
            .unwrap(),
            Saved::Updated
        );
        assert_eq!(
            load_named(&rig.bridge, &p, "b-1", FIRST)
                .unwrap()
                .as_deref(),
            Some(empty)
        );
    }

    #[test]
    fn a_save_leaves_no_temp_files_behind() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            false,
            false,
            "Pat",
        )
        .unwrap();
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
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            false,
            false,
            "Pat",
        )
        .unwrap();
        let edited = SCENE.replace("rectangle", "diamond");
        fs::write(format!("{folder}/{}", rel_path("b-1").unwrap()), &edited).unwrap();
        assert_eq!(
            load_named(&rig.bridge, &p, "b-1", FIRST).unwrap(),
            Some(edited)
        );
    }

    #[test]
    fn a_scene_that_isnt_excalidraw_is_refused_before_anything_is_written() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        for bad in ["not json", "{}", r#"{"type":"excalidraw"}"#, "[1]"] {
            assert!(
                save_named(
                    &rig.bridge,
                    &p,
                    "b-1",
                    FIRST,
                    bad,
                    None,
                    false,
                    false,
                    "Pat"
                )
                .is_err(),
                "{bad}"
            );
        }
        assert!(!rig.dir.path().join("proj/.yoke").exists());
    }
}
