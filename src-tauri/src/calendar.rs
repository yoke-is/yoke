//! Opening one suggested event in the person's own calendar app, which asks them before it adds it.

use crate::bridge::BridgeError;
use std::path::{Path, PathBuf};

/// The lines a suggested event's file may hold. Nothing here can run, attach or fetch anything.
const LINES: [&str; 11] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:",
    "BEGIN:VEVENT",
    "UID:",
    "DTSTAMP:",
    "DTSTART:",
    "DTEND:",
    "SUMMARY:",
    "END:VEVENT",
    "END:VCALENDAR",
];

/// Whether `text` is a calendar file of exactly one plain event, as `calendarFile` in
/// `src/meetingLogic.ts` writes it.
fn is_one_event(text: &str) -> bool {
    let mut lines = text
        .strip_suffix("\r\n")
        .unwrap_or_default()
        .split("\r\n")
        // A long line goes on in the next one, after a space.
        .filter(|l| !l.starts_with(' '));
    text.len() <= 16 * 1024
        && !text.replace("\r\n", "").contains(char::is_control)
        && LINES.iter().all(|want| {
            lines.next().is_some_and(|l| {
                if want.ends_with(':') {
                    l.starts_with(want)
                } else {
                    l == *want
                }
            })
        })
        && lines.next().is_none()
}

/// Write the event `text` to a file of its own in `dir` and hand that to `open`.
pub fn open_event(
    dir: &Path,
    text: &str,
    open: impl FnOnce(&Path) -> Result<(), BridgeError>,
) -> Result<PathBuf, BridgeError> {
    if !is_one_event(text) {
        return Err(BridgeError::Invalid("that isn't a calendar event".into()));
    }
    let failed = |e: std::io::Error| BridgeError::Failed(format!("couldn't save the event: {e}"));
    std::fs::create_dir_all(dir).map_err(failed)?;
    let file = dir.join(format!("{}.ics", ulid::Ulid::new()));
    std::fs::write(&file, text).map_err(failed)?;
    open(&file)?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What `calendarFile` writes: `src/meetingLogic.test.ts` holds the same text.
    const EVENT: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Yoke//Calendar helper//EN\r\nBEGIN:VEVENT\r\nUID:m1-1798671600000@yoke.is\r\nDTSTAMP:20261229T060000Z\r\nDTSTART:20261230T230000Z\r\nDTEND:20261230T233000Z\r\nSUMMARY:Talk again\\, about the book\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

    #[test]
    fn an_event_opens_from_a_file_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let mut opened = None;
        let file = open_event(&dir.path().join("events"), EVENT, |p| {
            opened = Some((p.to_path_buf(), std::fs::read_to_string(p).unwrap()));
            Ok(())
        })
        .unwrap();
        assert_eq!(opened, Some((file.clone(), EVENT.to_string())));
        assert_eq!(file.extension().unwrap(), "ics");
        let folded = EVENT.replace("the book", "the b\r\n ook");
        assert!(open_event(dir.path(), &folded, |_| Ok(())).is_ok());
    }

    #[test]
    fn anything_but_one_plain_event_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        for bad in [
            String::new(),
            "#!/bin/sh\r\n".into(),
            EVENT.replace(
                "END:VEVENT",
                "ATTACH:file:///Applications/Calculator.app\r\nEND:VEVENT",
            ),
            EVENT.replace("END:VEVENT", "BEGIN:VALARM\r\nEND:VALARM\r\nEND:VEVENT"),
            EVENT.replace("UID:", "UID:a\nATTACH:"),
            format!("{EVENT}{EVENT}"),
            EVENT.replace("the book", &"x".repeat(20_000)),
        ] {
            let got = open_event(dir.path(), &bad, |_| panic!("opened {bad:?}"));
            assert!(matches!(got, Err(BridgeError::Invalid(_))), "{bad:?}");
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn a_calendar_app_that_wont_open_is_said() {
        let dir = tempfile::tempdir().unwrap();
        let got = open_event(dir.path(), EVENT, |_| {
            Err(BridgeError::Failed("open: no app".into()))
        });
        assert!(got.is_err());
    }
}
