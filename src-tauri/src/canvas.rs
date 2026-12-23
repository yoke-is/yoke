//! A bead's canvases: Excalidraw scenes kept as plain files in the project at
//! `.yoke/canvas/<bead>/<canvas>.excalidraw`, each with an optional picture of
//! it beside it (`<canvas>.png`) for agents to look at. The first canvas a bead
//! had is `canvas`. Reads and writes go through the bridge, so a project on
//! another Mac is reached over ssh like every other project call. A save links
//! a canvas from a bead that doesn't name it yet: a comment naming the file and
//! a `canvas` label, each written only if the bead doesn't have it, so a retry
//! never writes either twice. Send to agents freezes a canvas into
//! `.yoke/canvas/<bead>/sends/<stamp>-<canvas>/`, which later edits leave alone.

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

/// Prints the file's SHA-256, or exits 3 when there is none.
const STAMP: &str = r#"[ -f "$1" ] || exit 3
{ shasum -a 256 2>/dev/null || sha256sum; } < "$1" | cut -c1-64"#;

/// The SHA-256 of `bead`'s canvas `canvas` as its file holds it now, or `None`
/// when it has no file: how the host notices an edit made outside Yoke without
/// reading the whole scene, which may live on another Mac.
pub fn stamp_named(
    b: &KitchenBridge,
    project: &Project,
    bead: &str,
    canvas: &str,
) -> Result<Option<String>> {
    let rel = canvas_path(bead, canvas)?;
    let out = sh(b, project, STAMP, &[&rel])?;
    let h = out.stdout.trim();
    match out.code {
        Some(0) if h.len() == 64 && h.bytes().all(|c| c.is_ascii_hexdigit()) => {
            Ok(Some(h.to_string()))
        }
        Some(3) => Ok(None),
        _ => Err(failed("checking", &rel, &out.stderr)),
    }
}

/// Copies the uploaded temp file `$1` over `$2`, in `$2`'s own folder first
/// so the rename is atomic, then removes `$3` if given.
const SAVE: &str = r#"set -e
trap 'rm -f "$1" "$t"' EXIT
mkdir -p "$(dirname "$2")"
t="$2.tmp.$$"
cat "$1" > "$t"
mv -f "$t" "$2"
[ -z "${3:-}" ] || rm -f "$3""#;

/// Puts the uploaded picture `$1` at `$2` only while scene `$3` is the one it shows
/// (SHA-256 `$4`), checked just before the rename, so a write that outlived its call
/// (an ssh timeout) leaves at most that instant for a newer scene to land. Exits 4
/// when it isn't the scene shown.
const SAVE_PICTURE: &str = r#"set -e
trap 'rm -f "$1" "$t"' EXIT
t="$2.tmp.$$"
cat "$1" > "$t"
h=$({ shasum -a 256 2>/dev/null || sha256sum; } < "$3" | cut -c1-64)
[ -n "$h" ] || { echo "can't hash the scene: it's unreadable, or there's no shasum or sha256sum" >&2; exit 5; }
[ "$h" = "$4" ] || exit 4
mv -f "$t" "$2""#;

/// Makes the snapshot folder `$1`, its parents first; exits 4 when it is already there.
const RESERVE: &str = r#"mkdir -p "$(dirname "$1")" && { mkdir "$1" 2>/dev/null || { [ -d "$1" ] && exit 4; mkdir "$1"; }; }"#;

/// The most a brief sent with a canvas may be.
const MAX_BRIEF: usize = 1024 * 1024;

/// Whether the scene has an element that isn't deleted.
fn has_live_elements(scene: &str) -> bool {
    let v: serde_json::Value = serde_json::from_str(scene).unwrap_or_default();
    v.get("elements")
        .and_then(|e| e.as_array())
        .is_some_and(|els| {
            els.iter().any(|e| {
                e.is_object() && e.get("isDeleted").and_then(|d| d.as_bool()) != Some(true)
            })
        })
}

/// `YYYYMMDDTHHMMSSZ` for epoch milliseconds: a snapshot folder's name, in UTC.
pub fn send_stamp(ms: u64) -> String {
    let s = ms / 1000;
    let (y, mo, d) = crate::said::civil((s / 86_400) as i64);
    let t = s % 86_400;
    format!(
        "{y:04}{mo:02}{d:02}T{:02}{:02}{:02}Z",
        t / 3600,
        t / 60 % 60,
        t % 60
    )
}

/// Freezes `bead`'s canvas `canvas` for agents: `scene`, its picture when there is one
/// and `brief` (the scene in words), in a new folder under `sends/`. Then one comment
/// on the bead names the folder. Returns the folder, relative to the project.
#[allow(clippy::too_many_arguments)]
pub fn send(
    b: &KitchenBridge,
    project: &Project,
    bead: &str,
    canvas: &str,
    scene: &str,
    png: Option<&[u8]>,
    brief: &str,
    actor: &str,
    now_ms: u64,
) -> Result<String> {
    stem(bead, canvas)?;
    if scene.len() > MAX_SCENE {
        return Err(BridgeError::Invalid(format!(
            "this canvas is over {} MB, the most a canvas can hold",
            MAX_SCENE / (1024 * 1024)
        )));
    }
    check_scene(scene)?;
    if !has_live_elements(scene) {
        return Err(BridgeError::Invalid(
            "there's nothing on the canvas to send".into(),
        ));
    }
    if let Some(png) = png {
        check_png(png)?;
    }
    if brief.len() > MAX_BRIEF || brief.trim().is_empty() {
        return Err(BridgeError::Invalid(
            "the canvas couldn't be put into words for agents".into(),
        ));
    }
    let dir = format!("{DIR}/{bead}/sends/{}-{canvas}", send_stamp(now_ms));
    let marker = format!("{dir}/brief.md");
    // Made here, once: a second send in the same second finds it and writes nothing.
    let out = sh(b, project, RESERVE, &[&dir])?;
    match out.code {
        Some(0) => {}
        Some(4) => {
            return Err(BridgeError::Invalid(
                "this canvas was sent a moment ago; send it again in a second".into(),
            ))
        }
        _ => return Err(failed("saving", &dir, &out.stderr)),
    }
    let file = format!("{dir}/canvas.excalidraw");
    put(b, project, "excalidraw", scene.as_bytes(), &file, None)?;
    if let Some(png) = png {
        put(b, project, "png", png, &format!("{dir}/canvas.png"), None)?;
    }
    // Written last: a folder with its brief is a whole snapshot; one without is left over
    // from a send that failed partway, and nothing names it.
    put(b, project, "md", brief.as_bytes(), &marker, None)?;
    let picture = if png.is_some() {
        ", canvas.png for the layout"
    } else {
        " (Yoke couldn't draw a picture of it)"
    };
    let text = format!(
        "Sent to agents: {dir}/ (brief.md first{picture}). A snapshot: later edits to the canvas don't change it."
    );
    beads::write(b, project, bead, &Write::Comment { text }, actor)
        .map_err(|e| sent_without_its_comment(&dir, &e))?;
    Ok(dir)
}

/// Said when a canvas was frozen in `dir` and the comment about it is what went wrong.
fn sent_without_its_comment(dir: &str, e: &BridgeError) -> BridgeError {
    let comment = match e {
        BridgeError::Unconfirmed(_) => "Yoke can't tell whether the comment on the card was added",
        _ => "the comment on the card failed",
    };
    BridgeError::Invalid(format!(
        "it was saved for agents in {dir}/, but {comment}, so no one was told"
    ))
}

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
    if empty && !exists(b, project, &rel)? {
        return Ok(Saved::Skipped);
    }
    let picture = format!("{stem}.png");
    let _writing = b.canvas_lock();
    // A picture of the scene before is never left beside this one; `save_picture` adds the new one.
    put(
        b,
        project,
        "excalidraw",
        scene.as_bytes(),
        &rel,
        Some(&picture),
    )?;
    drop(_writing);
    if linked {
        return Ok(Saved::Updated);
    }
    let now = beads::show(b, project, bead)?;
    if !now.comments.iter().any(|c| c.text.contains(&rel)) {
        let text = format!(
            "Canvas: {rel} (drawn in Yoke; opens in Excalidraw). \
             A picture of it sits beside it at {picture} when Yoke could draw one."
        );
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
    of: &str,
) -> Result<()> {
    let stem = stem(bead, canvas)?;
    let picture = format!("{stem}.png");
    let _writing = b.canvas_lock();
    let Some(png) = png else {
        return remove(b, project, &picture);
    };
    check_png(png)?;
    let scene = format!("{stem}.excalidraw");
    if !exists(b, project, &scene)? {
        return Err(BridgeError::Invalid(
            "that canvas has no saved scene to picture".into(),
        ));
    }
    let name = format!("yoke-canvas-{}.png", ulid::Ulid::new());
    let tmp = b.put_temp_file(&project.kitchen.host, &name, png)?;
    let out = sh(b, project, SAVE_PICTURE, &[&tmp, &picture, &scene, of])?;
    match out.code {
        Some(0) => Ok(()),
        // The scene there now isn't the one pictured: a newer save took the old
        // picture away, and its own picture follows.
        Some(4) => Ok(()),
        _ => Err(failed("saving", &picture, &out.stderr)),
    }
}

/// The SHA-256 of `scene`, in lowercase hex: which scene a picture shows.
pub fn scene_sha(scene: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(scene.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Whether `rel` is a file in the project folder. `[ -f ]` answers 1 for a
/// missing file; any other failure is the call failing, not an answer.
fn exists(b: &KitchenBridge, project: &Project, rel: &str) -> Result<bool> {
    let out = sh(b, project, r#"[ -f "$1" ]"#, &[rel])?;
    match out.code {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err(failed("checking", rel, &out.stderr)),
    }
}

fn remove(b: &KitchenBridge, project: &Project, rel: &str) -> Result<()> {
    let out = sh(b, project, r#"rm -f "$1""#, &[rel])?;
    if !out.success() {
        return Err(failed("removing", rel, &out.stderr));
    }
    Ok(())
}

const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";

pub(crate) fn check_png(png: &[u8]) -> Result<()> {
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

/// Write `bytes` to `rel` in the project folder, through a temp file, then
/// remove `stale` if given.
fn put(
    b: &KitchenBridge,
    project: &Project,
    ext: &str,
    bytes: &[u8],
    rel: &str,
    stale: Option<&str>,
) -> Result<()> {
    let name = format!("yoke-canvas-{}.{ext}", ulid::Ulid::new());
    let tmp = b.put_temp_file(&project.kitchen.host, &name, bytes)?;
    let mut args = vec![tmp.as_str(), rel];
    args.extend(stale);
    let out = sh(b, project, SAVE, &args)?;
    if !out.success() {
        return Err(failed("saving", rel, &out.stderr));
    }
    Ok(())
}

/// A scene is an Excalidraw document: a JSON object with an `elements` array.
pub(crate) fn check_scene(scene: &str) -> Result<()> {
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
  comment) if [ -f "$d/fail-comment" ]; then echo "database is locked" >&2; exit 1; fi
    shift 5; printf '%s\n' "$1" >> "$d/comments" ;;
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

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\nfake";

    fn save(rig: &Rig, p: &Project, canvas: &str, scene: &str, linked: bool) -> Saved {
        save_named(&rig.bridge, p, "b-1", canvas, scene, false, linked, "Pat").unwrap()
    }

    #[test]
    fn a_bead_keeps_several_canvases_each_linked_by_its_own_comment_naming_its_picture() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        for canvas in ["c1", "c2"] {
            assert_eq!(
                save(&rig, &p, canvas, SCENE, false),
                Saved::Linked,
                "{canvas}"
            );
        }
        let other = SCENE.replace("rectangle", "ellipse");
        assert_eq!(save(&rig, &p, "c2", &other, true), Saved::Updated);
        let load = |c| load_named(&rig.bridge, &p, "b-1", c).unwrap();
        assert_eq!(load("c1").as_deref(), Some(SCENE));
        assert_eq!(load("c2").as_deref(), Some(other.as_str()));
        assert_eq!(load(FIRST), None);
        let w = bd_writes(&rig);
        let kinds: Vec<_> = w.iter().map(|w| w[0].as_str()).collect();
        assert_eq!(kinds, ["comment", "update", "comment"], "{w:?}");
        assert_eq!(
            w[0][5],
            "Canvas: .yoke/canvas/b-1/c1.excalidraw (drawn in Yoke; opens in Excalidraw). \
             A picture of it sits beside it at .yoke/canvas/b-1/c1.png when Yoke could draw one."
        );
        assert!(w[2][5].contains(".yoke/canvas/b-1/c2.excalidraw"), "{w:?}");
    }

    #[test]
    fn a_picture_is_replaced_or_removed_and_a_new_scene_drops_the_old_one() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let pic = rig.dir.path().join("proj/.yoke/canvas/b-1/c1.png");
        save(&rig, &p, "c1", SCENE, false);
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(SCENE)).unwrap();
        assert_eq!(fs::read(&pic).unwrap(), PNG);
        let two: &[u8] = b"\x89PNG\r\n\x1a\ntwo";
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(two), &scene_sha(SCENE)).unwrap();
        assert_eq!(fs::read(&pic).unwrap(), two);
        save_picture(&rig.bridge, &p, "b-1", "c1", None, "").unwrap();
        assert!(!pic.exists());
        // Removing a picture that isn't there is fine.
        save_picture(&rig.bridge, &p, "b-1", "c1", None, "").unwrap();
        // A new scene takes the old picture away; a picture of the new one follows.
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(SCENE)).unwrap();
        save(&rig, &p, "c1", &SCENE.replace("rectangle", "ellipse"), true);
        assert!(!pic.exists());
    }

    #[test]
    fn a_canvas_files_stamp_is_the_sha256_of_what_it_holds_now() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        assert_eq!(stamp_named(&rig.bridge, &p, "b-1", "c1").unwrap(), None);
        save(&rig, &p, "c1", SCENE, false);
        assert_eq!(
            stamp_named(&rig.bridge, &p, "b-1", "c1").unwrap(),
            Some(scene_sha(SCENE))
        );
        // Edited outside Yoke: the stamp follows the file.
        let file = rig.dir.path().join("proj/.yoke/canvas/b-1/c1.excalidraw");
        std::fs::write(&file, "edited").unwrap();
        assert_eq!(
            stamp_named(&rig.bridge, &p, "b-1", "c1").unwrap(),
            Some(scene_sha("edited"))
        );
        assert!(stamp_named(&rig.bridge, &p, "b-1", "../x").is_err());
    }

    #[test]
    fn a_scene_is_named_by_the_sha256_the_ui_sends() {
        // boardCanvas.test.ts expects the same value for "drawn".
        assert_eq!(
            scene_sha("drawn"),
            "8b6df8c11847ada8266bad5b8737f94c208c411a3ebe18e27aad31bfb7eb8767"
        );
    }

    #[test]
    fn a_late_picture_of_a_scene_saved_over_since_is_dropped() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let pic = rig.dir.path().join("proj/.yoke/canvas/b-1/c1.png");
        let newer = SCENE.replace("rectangle", "ellipse");
        save(&rig, &p, "c1", SCENE, false);
        save(&rig, &p, "c1", &newer, true);
        // The first scene's picture arrives after the newer scene's save.
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(SCENE)).unwrap();
        assert!(!pic.exists());
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(&newer)).unwrap();
        assert_eq!(fs::read(&pic).unwrap(), PNG);
    }

    #[test]
    fn a_picture_goes_only_beside_the_scene_it_shows() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let dir = rig.dir.path().join("proj/.yoke/canvas/b-1");
        fs::create_dir_all(&dir).unwrap();
        // A scene this run of the app never saved, as after a restart.
        fs::write(dir.join("c1.excalidraw"), SCENE).unwrap();
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(SCENE)).unwrap();
        assert_eq!(fs::read(dir.join("c1.png")).unwrap(), PNG);
        fs::remove_file(dir.join("c1.png")).unwrap();
        // An edit made outside Yoke since the picture was drawn.
        save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha("other")).unwrap();
        assert!(!dir.join("c1.png").exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "no temp file left");
        // A scene that can't be hashed is an error, not a changed scene.
        use std::os::unix::fs::PermissionsExt;
        let scene = dir.join("c1.excalidraw");
        fs::set_permissions(&scene, fs::Permissions::from_mode(0o000)).unwrap();
        let err = save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(SCENE));
        fs::set_permissions(&scene, fs::Permissions::from_mode(0o644)).unwrap();
        let err = err.unwrap_err().to_string();
        assert!(err.contains("c1.excalidraw: Permission denied"), "{err}");
        assert!(!dir.join("c1.png").exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "no temp file left");
    }

    #[test]
    fn a_picture_that_isnt_a_png_is_too_big_or_has_no_scene_is_refused() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let err =
            save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(SCENE)).unwrap_err();
        assert!(err.to_string().contains("no saved scene"), "{err}");
        assert!(!rig.dir.path().join("proj/.yoke").exists());
        save(&rig, &p, "c1", SCENE, true);
        let err = save_picture(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            Some(b"GIF89a"),
            &scene_sha(SCENE),
        )
        .unwrap_err();
        assert!(err.to_string().contains("isn't a PNG"), "{err}");
        let mut big = PNG.to_vec();
        big.resize(MAX_SCENE + 1, 0);
        let err =
            save_picture(&rig.bridge, &p, "b-1", "c1", Some(&big), &scene_sha(SCENE)).unwrap_err();
        assert!(err.to_string().contains("picture is over 20 MB"), "{err}");
        assert!(!rig.dir.path().join("proj/.yoke/canvas/b-1/c1.png").exists());
    }

    #[test]
    fn a_failed_check_for_the_file_is_an_error_not_a_missing_file() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("down", "chef", &folder);
        let erased = save_named(&rig.bridge, &p, "b-1", "c1", "{}", true, true, "Pat");
        assert!(erased.is_err(), "{erased:?}");
        assert!(save_picture(&rig.bridge, &p, "b-1", "c1", Some(PNG), &scene_sha(SCENE)).is_err());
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
            let saved =
                save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, true, "Pat").unwrap();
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
            save_picture(&rig.bridge, &p, "b-1", FIRST, Some(PNG), &scene_sha(SCENE)).unwrap();
            let pic = fs::read(format!("{folder}/.yoke/canvas/b-1/{FIRST}.png"));
            assert_eq!(pic.unwrap(), PNG, "{host}");
            let two: &[u8] = b"\x89PNG\r\n\x1a\ntwo";
            save_picture(
                &rig.bridge,
                &p,
                "b-1",
                FIRST,
                Some(two),
                &scene_sha("other"),
            )
            .unwrap();
            let pic = fs::read(format!("{folder}/.yoke/canvas/b-1/{FIRST}.png"));
            assert_eq!(
                pic.unwrap(),
                PNG,
                "a picture of another scene is skipped: {host}"
            );
        }
    }

    #[test]
    fn an_unlinked_bead_gets_the_comment_and_the_label_and_a_linked_one_nothing() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let first = save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap();
        assert_eq!(first, Saved::Linked);
        let again = SCENE.replace("rectangle", "ellipse");
        assert_eq!(
            save_named(&rig.bridge, &p, "b-1", FIRST, &again, false, true, "Pat").unwrap(),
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
    fn only_a_live_element_counts_as_drawn() {
        assert!(has_live_elements(SCENE));
        for blank in [
            r#"{"elements":[]}"#,
            r#"{"elements":[null,1]}"#,
            r#"{"elements":[{"id":"x","isDeleted":true}]}"#,
            r#"{"elements":{}}"#,
            r#"{}"#,
        ] {
            assert!(!has_live_elements(blank), "{blank}");
        }
    }

    #[test]
    fn send_stamps_are_utc_seconds() {
        assert_eq!(send_stamp(0), "19700101T000000Z");
        // 2024-02-29 23:59:59 UTC.
        assert_eq!(send_stamp(1_709_251_199_000), "20240229T235959Z");
    }

    #[test]
    fn a_send_freezes_the_scene_picture_and_brief_and_names_the_folder_once() {
        for host in ["local", "box"] {
            let (rig, folder) = rig_with_folder();
            let p = rig.project(host, "chef", &folder);
            let dir = send(
                &rig.bridge,
                &p,
                "b-1",
                "c1",
                SCENE,
                Some(PNG),
                "# Brief\n",
                "Pat",
                0,
            )
            .unwrap();
            assert_eq!(dir, ".yoke/canvas/b-1/sends/19700101T000000Z-c1", "{host}");
            let at = |f: &str| fs::read(format!("{folder}/{dir}/{f}")).unwrap();
            assert_eq!(at("canvas.excalidraw"), SCENE.as_bytes(), "{host}");
            assert_eq!(at("canvas.png"), PNG, "{host}");
            assert_eq!(at("brief.md"), b"# Brief\n", "{host}");
            // A second click in the same second writes nothing over the first.
            let other = SCENE.replace("rectangle", "ellipse");
            let again = send(
                &rig.bridge,
                &p,
                "b-1",
                "c1",
                &other,
                None,
                "# Other\n",
                "Pat",
                999,
            );
            assert!(
                again.unwrap_err().to_string().contains("a moment ago"),
                "{host}"
            );
            assert_eq!(at("brief.md"), b"# Brief\n", "{host}");
            assert_eq!(at("canvas.excalidraw"), SCENE.as_bytes(), "{host}");
        }
        // The bd stub runs only on this Mac: one comment, naming the folder.
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let dir = send(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            SCENE,
            Some(PNG),
            "# B\n",
            "Pat",
            0,
        )
        .unwrap();
        let w = bd_writes(&rig);
        assert_eq!(w.len(), 1, "{w:?}");
        assert_eq!(&w[0][..4], ["comment", "b-1", "--actor", "Pat"]);
        assert!(w[0][5].contains(&format!("{dir}/ (brief.md first, canvas.png")));
    }

    #[test]
    fn a_send_is_frozen_against_later_saves_and_refuses_bad_input() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let dir = send(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            SCENE,
            None,
            "# B\n",
            "Pat",
            0,
        )
        .unwrap();
        save_named(
            &rig.bridge,
            &p,
            "b-1",
            FIRST,
            &SCENE.replace("rectangle", "ellipse"),
            false,
            true,
            "Pat",
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(format!("{folder}/{dir}/canvas.excalidraw")).unwrap(),
            SCENE
        );
        assert!(!std::path::Path::new(&format!("{folder}/{dir}/canvas.png")).exists());
        assert!(bd_writes(&rig)[0][5].contains("couldn't draw a picture"));
        for (bead, canvas, brief) in [
            ("../x", "c1", "b"),
            ("b-1", "../c", "b"),
            ("b-1", "c1", " "),
        ] {
            assert!(
                send(
                    &rig.bridge,
                    &p,
                    bead,
                    canvas,
                    SCENE,
                    None,
                    brief,
                    "Pat",
                    5_000
                )
                .is_err(),
                "{bead} {canvas}"
            );
        }
        assert!(send(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            SCENE,
            Some(b"not a png"),
            "b",
            "Pat",
            6_000
        )
        .is_err());
        assert!(send(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            "not json",
            None,
            "b",
            "Pat",
            7_000
        )
        .is_err());
        let long = "b".repeat(MAX_BRIEF + 1);
        assert!(send(
            &rig.bridge,
            &p,
            "b-1",
            "c1",
            SCENE,
            None,
            &long,
            "Pat",
            8_000
        )
        .is_err());
        let blank = r#"{"type":"excalidraw","elements":[{"id":"x","isDeleted":true}]}"#;
        let refused = send(&rig.bridge, &p, "b-1", "c1", blank, None, "b", "Pat", 9_000);
        assert!(refused
            .unwrap_err()
            .to_string()
            .contains("nothing on the canvas"));
        // None of the refused sends left a folder.
        let sends = fs::read_dir(format!("{folder}/.yoke/canvas/b-1/sends"))
            .unwrap()
            .count();
        assert_eq!(sends, 1);
    }

    #[test]
    fn a_send_whose_comment_fails_says_where_it_was_saved_and_that_no_one_was_told() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        fs::write(rig.dir.path().join("bd/fail-comment"), "").unwrap();
        let e = send(&rig.bridge, &p, "b-1", "c1", SCENE, None, "# B\n", "Pat", 0).unwrap_err();
        let dir = ".yoke/canvas/b-1/sends/19700101T000000Z-c1";
        assert_eq!(
            e.to_string(),
            format!("it was saved for agents in {dir}/, but the comment on the card failed, so no one was told")
        );
        assert!(std::path::Path::new(&format!("{folder}/{dir}/brief.md")).exists());
    }

    #[test]
    fn a_send_whose_comment_may_have_been_added_isnt_said_to_have_failed() {
        let unread = BridgeError::Unconfirmed("The answer couldn't be read.".into());
        assert_eq!(
            sent_without_its_comment("d", &unread).to_string(),
            "it was saved for agents in d/, but Yoke can't tell whether the comment on the card was added, so no one was told"
        );
    }

    #[test]
    fn a_link_whose_label_failed_is_finished_by_the_next_save_without_a_second_comment() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        fs::write(rig.dir.path().join("bd/fail-label"), "").unwrap();
        assert!(save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").is_err());
        assert_eq!(
            save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap(),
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
        save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap();
        save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap();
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
            save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap(),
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
        let err = save_named(&rig.bridge, &p, "b-1", FIRST, &big, false, false, "Pat").unwrap_err();
        assert!(err.to_string().contains("is 20.0 MB; the most"), "{err}");
        assert!(!rig.dir.path().join("proj/.yoke").exists());
    }

    #[test]
    fn an_empty_canvas_makes_no_file_but_empties_one_that_exists() {
        let (rig, folder) = rig_with_folder();
        let p = rig.project("local", "chef", &folder);
        let empty = r#"{"type":"excalidraw","elements":[]}"#;
        assert_eq!(
            save_named(&rig.bridge, &p, "b-1", FIRST, empty, true, false, "Pat").unwrap(),
            Saved::Skipped
        );
        assert!(!rig.dir.path().join("proj/.yoke").exists());
        assert!(bd_writes(&rig).is_empty());
        save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap();
        assert_eq!(
            save_named(&rig.bridge, &p, "b-1", FIRST, empty, true, true, "Pat").unwrap(),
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
        save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap();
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
        save_named(&rig.bridge, &p, "b-1", FIRST, SCENE, false, false, "Pat").unwrap();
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
                save_named(&rig.bridge, &p, "b-1", FIRST, bad, false, false, "Pat").is_err(),
                "{bad}"
            );
        }
        assert!(!rig.dir.path().join("proj/.yoke").exists());
    }
}
