// A short vertical video of Yoke's window, for YouTube Shorts or TikTok. macOS's own
// screencapture records it and avconvert turns it into an MP4; the file stays in a private temp
// folder on the Mac until the person shows it in Finder and uploads it themselves. Yoke signs in
// to neither site and posts nothing.

use crate::bridge::{BridgeError, Result};
use crate::exec::{self, Spec};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The lengths a clip can be, in seconds. Shorts and TikTok both take a clip of a minute.
pub const LENGTHS: &[u32] = &[15, 30, 60];

/// What avconvert gets past the clip's own length to write the MP4.
const EXPORT_TIME: Duration = Duration::from_secs(120);

/// How long a clip stays in the private folder; each recording first deletes older ones.
const KEEP: Duration = Duration::from_secs(24 * 60 * 60);

/// A rectangle on screen, in points, as screencapture's `-R` takes it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

/// The tallest 9:16 rectangle that fits in the window (`x`, `y`, `w`, `h` in points), centred
/// in it: the shape Shorts and TikTok show full screen.
pub fn vertical(x: f64, y: f64, w: f64, h: f64) -> Option<Rect> {
    if !(w >= 1.0 && h >= 1.0) {
        return None;
    }
    let (cw, ch) = if w * 16.0 >= h * 9.0 {
        (h * 9.0 / 16.0, h)
    } else {
        (w, w * 16.0 / 9.0)
    };
    // Even sides: the H.264 encoder refuses odd ones.
    let even = |v: f64| (v.floor() as i64) & !1;
    let (cw, ch) = (even(cw), even(ch));
    if cw < 2 || ch < 2 {
        return None;
    }
    Some(Rect {
        x: (x + (w - cw as f64) / 2.0).round() as i64,
        y: (y + (h - ch as f64) / 2.0).round() as i64,
        w: cw,
        h: ch,
    })
}

/// screencapture's arguments: record video (-v) for `seconds` (-V) of `rect` (-R), no sound
/// (-x), with clicks shown (-k), into `out`.
fn record_args(rect: Rect, seconds: u32, out: &Path) -> Vec<String> {
    vec![
        "-v".into(),
        format!("-V{seconds}"),
        "-x".into(),
        "-k".into(),
        format!("-R{},{},{},{}", rect.x, rect.y, rect.w, rect.h),
        out.to_string_lossy().into_owned(),
    ]
}

/// avconvert's arguments: H.264 as an MP4. The preset caps the long side at 1920 and keeps the
/// clip's shape and size below that (a 1012 by 1800 recording comes out 1012 by 1800). Its
/// metadata filter stays on, so the file carries nothing of the Mac but the video.
fn export_args(src: &Path, out: &Path) -> Vec<String> {
    vec![
        "--preset".into(),
        "Preset1920x1080".into(),
        "--source".into(),
        src.to_string_lossy().into_owned(),
        "--output".into(),
        out.to_string_lossy().into_owned(),
        "--replace".into(),
    ]
}

#[derive(Debug, PartialEq)]
pub enum Clip {
    Made(PathBuf),
    /// Everything was stopped while it recorded; nothing is kept.
    Stopped,
}

/// Records `seconds` of `rect` and returns the MP4, made with the `screencapture` and
/// `avconvert` at those paths in `dir`. `stopped` is asked throughout: once it says yes, the
/// recording ends and nothing is kept.
pub fn record_with(
    screencapture: &Path,
    avconvert: &Path,
    dir: &Path,
    rect: Rect,
    seconds: u32,
    stopped: &dyn Fn() -> bool,
) -> Result<Clip> {
    if !LENGTHS.contains(&seconds) {
        return Err(BridgeError::Invalid(
            "A short is 15, 30 or 60 seconds long.".into(),
        ));
    }
    prune(dir, KEEP);
    let id = ulid::Ulid::new();
    let raw = dir.join(format!("Recording-{id}.mov"));
    let mp4 = dir.join(format!("Yoke-short-{id}.mp4"));
    let gone = |p: &Path| {
        let _ = fs::remove_file(p);
    };
    let run = |program: &Path, args: &[String], timeout: Duration| {
        exec::run_until(
            Spec {
                program: &program.to_string_lossy(),
                args,
                cwd: Path::new("/"),
                path: "/usr/bin:/bin:/usr/sbin",
                stdin: None,
                timeout,
            },
            stopped,
        )
    };
    let recorded = run(
        screencapture,
        &record_args(rect, seconds, &raw),
        Duration::from_secs(u64::from(seconds) + 30),
    )
    .map_err(|e| BridgeError::Failed(format!("screencapture: {e}")));
    let out = match recorded {
        Ok(Some(out)) => out,
        Ok(None) => {
            gone(&raw);
            return Ok(Clip::Stopped);
        }
        Err(e) => {
            gone(&raw);
            return Err(e);
        }
    };
    // A recording the person ended early from the menu bar is shorter, not broken: any movie
    // screencapture left is kept, whatever its exit code.
    if !fs::metadata(&raw).is_ok_and(|m| m.len() > 0) {
        return Err(BridgeError::Failed(format!(
            "screencapture made no recording: {}",
            out.stderr.trim()
        )));
    }
    let exported = run(avconvert, &export_args(&raw, &mp4), EXPORT_TIME)
        .map_err(|e| BridgeError::Failed(format!("avconvert: {e}")));
    gone(&raw);
    match exported {
        Ok(Some(out)) if out.success() && fs::metadata(&mp4).is_ok_and(|m| m.len() > 0) => {
            Ok(Clip::Made(mp4))
        }
        Ok(None) => {
            gone(&mp4);
            Ok(Clip::Stopped)
        }
        Ok(Some(out)) => {
            gone(&mp4);
            Err(BridgeError::Failed(format!(
                "avconvert couldn't make the MP4: {}",
                out.stderr.trim()
            )))
        }
        Err(e) => {
            gone(&mp4);
            Err(e)
        }
    }
}

/// Deletes the clips and recordings in `dir` last changed more than `age` ago: what they show of
/// the screen shouldn't outlast the day they were made for.
fn prune(dir: &Path, age: Duration) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let name = e.file_name();
        let name = name.to_string_lossy();
        let ours = (name.starts_with("Yoke-short-") && name.ends_with(".mp4"))
            || (name.starts_with("Recording-") && name.ends_with(".mov"));
        let old = e
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|t| t.elapsed().is_ok_and(|d| d > age));
        if ours && old {
            let _ = fs::remove_file(e.path());
        }
    }
}

/// Records a short of `rect` with macOS's own tools into Yoke's private clips folder.
pub fn record(rect: Rect, seconds: u32, stopped: &dyn Fn() -> bool) -> Result<Clip> {
    record_with(
        Path::new("/usr/sbin/screencapture"),
        Path::new("/usr/bin/avconvert"),
        &crate::capture::private_dir("yoke-clips")?,
        rect,
        seconds,
        stopped,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn a_wide_window_gives_a_full_height_rectangle_in_its_middle() {
        // 1440 by 900 at (100, 50): 9:16 of 900 is 506.25, cut to an even 506.
        assert_eq!(
            vertical(100.0, 50.0, 1440.0, 900.0),
            Some(Rect {
                x: 567,
                y: 50,
                w: 506,
                h: 900
            })
        );
    }

    #[test]
    fn a_narrow_window_gives_a_full_width_rectangle_in_its_middle() {
        // 400 wide: 16:9 of it is 711.1, cut to an even 710, centred in 1000.
        assert_eq!(
            vertical(0.0, 0.0, 400.0, 1000.0),
            Some(Rect {
                x: 0,
                y: 145,
                w: 400,
                h: 710
            })
        );
    }

    #[test]
    fn a_window_with_no_size_has_no_rectangle() {
        assert_eq!(vertical(0.0, 0.0, 0.0, 900.0), None);
        assert_eq!(vertical(0.0, 0.0, 1.0, 1.0), None);
        assert_eq!(vertical(0.0, 0.0, f64::NAN, 900.0), None);
    }

    #[test]
    fn screencapture_records_video_of_the_rectangle_for_the_length_without_sound() {
        let args = record_args(
            Rect {
                x: 567,
                y: 50,
                w: 506,
                h: 900,
            },
            15,
            Path::new("/t/r.mov"),
        );
        assert_eq!(
            args,
            ["-v", "-V15", "-x", "-k", "-R567,50,506,900", "/t/r.mov"]
        );
    }

    #[test]
    fn avconvert_writes_an_mp4_and_keeps_its_metadata_filter() {
        let args = export_args(Path::new("/t/r.mov"), Path::new("/t/s.mp4"));
        assert_eq!(
            args,
            [
                "--preset",
                "Preset1920x1080",
                "--source",
                "/t/r.mov",
                "--output",
                "/t/s.mp4",
                "--replace"
            ]
        );
        assert!(!args.iter().any(|a| a == "--disableMetadataFilter"));
    }

    /// A stand-in tool: runs `script` with `$out` set to the path after `flag` (or the last
    /// argument), and logs its arguments to `NAME.log`.
    fn tool(dir: &Path, name: &str, flag: Option<&str>, script: &str) -> PathBuf {
        let p = dir.join(name);
        let find = match flag {
            Some(f) => format!(
                "out=; prev=; for a in \"$@\"; do [ \"$prev\" = {f} ] && out=$a; prev=$a; done"
            ),
            None => "for a in \"$@\"; do out=$a; done".into(),
        };
        fs::write(
            &p,
            format!(
                "#!/bin/sh\necho \"$@\" >> '{}.log'\n{find}\n{script}\n",
                p.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    const RECT: Rect = Rect {
        x: 0,
        y: 0,
        w: 506,
        h: 900,
    };

    fn files(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".mov") || n.ends_with(".mp4"))
            .collect();
        names.sort();
        names
    }

    #[test]
    fn a_recording_becomes_an_mp4_and_the_raw_movie_is_deleted() {
        let d = tempfile::tempdir().unwrap();
        let sc = tool(d.path(), "screencapture", None, "echo movie > \"$out\"");
        let av = tool(
            d.path(),
            "avconvert",
            Some("--output"),
            "echo mp4 > \"$out\"",
        );
        let clip = record_with(&sc, &av, d.path(), RECT, 15, &|| false).unwrap();
        let Clip::Made(path) = clip else {
            panic!("no clip: {clip:?}")
        };
        assert!(path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("Yoke-short-"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "mp4\n");
        assert_eq!(
            files(d.path()),
            [path.file_name().unwrap().to_string_lossy()]
        );
        let asked = fs::read_to_string(d.path().join("screencapture.log")).unwrap();
        assert!(asked.starts_with("-v -V15 -x -k -R0,0,506,900 "), "{asked}");
    }

    #[test]
    fn only_the_offered_lengths_record_anything() {
        let d = tempfile::tempdir().unwrap();
        let sc = tool(d.path(), "screencapture", None, "echo movie > \"$out\"");
        let av = tool(
            d.path(),
            "avconvert",
            Some("--output"),
            "echo mp4 > \"$out\"",
        );
        for seconds in [0, 14, 61, 600] {
            let e = record_with(&sc, &av, d.path(), RECT, seconds, &|| false).unwrap_err();
            assert!(matches!(e, BridgeError::Invalid(_)), "{seconds}: {e:?}");
        }
        assert!(!d.path().join("screencapture.log").exists());
    }

    #[test]
    fn a_recording_screencapture_didnt_make_is_an_error_and_nothing_is_exported() {
        let d = tempfile::tempdir().unwrap();
        let sc = tool(
            d.path(),
            "screencapture",
            None,
            "echo 'not permitted' >&2; exit 1",
        );
        let av = tool(
            d.path(),
            "avconvert",
            Some("--output"),
            "echo mp4 > \"$out\"",
        );
        let e = record_with(&sc, &av, d.path(), RECT, 15, &|| false).unwrap_err();
        assert!(e.to_string().contains("not permitted"), "{e}");
        assert!(!d.path().join("avconvert.log").exists());
        assert!(files(d.path()).is_empty());
    }

    #[test]
    fn a_movie_screencapture_left_before_exiting_with_an_error_is_exported() {
        // Ended from the menu bar, screencapture keeps what it recorded; a broken movie fails
        // avconvert instead, which keeps neither file.
        let d = tempfile::tempdir().unwrap();
        let sc = tool(
            d.path(),
            "screencapture",
            None,
            "echo movie > \"$out\"; exit 1",
        );
        let av = tool(
            d.path(),
            "avconvert",
            Some("--output"),
            "echo mp4 > \"$out\"",
        );
        let clip = record_with(&sc, &av, d.path(), RECT, 15, &|| false).unwrap();
        assert!(matches!(clip, Clip::Made(_)), "{clip:?}");
    }

    #[test]
    fn a_failed_export_keeps_neither_file() {
        let d = tempfile::tempdir().unwrap();
        let sc = tool(d.path(), "screencapture", None, "echo movie > \"$out\"");
        let av = tool(
            d.path(),
            "avconvert",
            Some("--output"),
            "echo half > \"$out\"; echo 'cannot encode' >&2; exit 1",
        );
        let e = record_with(&sc, &av, d.path(), RECT, 15, &|| false).unwrap_err();
        assert!(e.to_string().contains("cannot encode"), "{e}");
        assert!(files(d.path()).is_empty(), "{:?}", files(d.path()));
    }

    #[test]
    fn a_recording_first_deletes_clips_older_than_a_day_and_nothing_else() {
        let d = tempfile::tempdir().unwrap();
        for name in [
            "Yoke-short-old.mp4",
            "Recording-old.mov",
            "notes-old.mp4",
            "Yoke-short-new.mp4",
        ] {
            fs::write(d.path().join(name), "x").unwrap();
        }
        let old = std::time::SystemTime::now() - Duration::from_secs(25 * 60 * 60);
        for name in ["Yoke-short-old.mp4", "Recording-old.mov", "notes-old.mp4"] {
            fs::File::options()
                .write(true)
                .open(d.path().join(name))
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        let sc = tool(d.path(), "screencapture", None, "echo movie > \"$out\"");
        let av = tool(
            d.path(),
            "avconvert",
            Some("--output"),
            "echo mp4 > \"$out\"",
        );
        let Clip::Made(made) = record_with(&sc, &av, d.path(), RECT, 15, &|| false).unwrap() else {
            panic!("no clip")
        };
        let made = made.file_name().unwrap().to_string_lossy().into_owned();
        let mut want = vec![
            "Yoke-short-new.mp4".to_string(),
            "notes-old.mp4".into(),
            made,
        ];
        want.sort();
        assert_eq!(files(d.path()), want);
    }

    #[test]
    fn stop_ends_the_recording_and_keeps_nothing() {
        let d = tempfile::tempdir().unwrap();
        // Writes its file at once, then records on until it is killed.
        let sc = tool(
            d.path(),
            "screencapture",
            None,
            "echo movie > \"$out\"; exec sleep 30",
        );
        let av = tool(
            d.path(),
            "avconvert",
            Some("--output"),
            "echo mp4 > \"$out\"",
        );
        let asked = Cell::new(0);
        let started = std::time::Instant::now();
        let stopped = || {
            asked.set(asked.get() + 1);
            asked.get() > 4
        };
        let clip = record_with(&sc, &av, d.path(), RECT, 15, &stopped).unwrap();
        assert_eq!(clip, Clip::Stopped);
        assert!(started.elapsed() < Duration::from_secs(10));
        assert!(!d.path().join("avconvert.log").exists());
        assert!(files(d.path()).is_empty(), "{:?}", files(d.path()));
    }
}
