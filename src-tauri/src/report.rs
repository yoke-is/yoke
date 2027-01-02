//! "Report a problem": a ticket to yoke.is/support, optionally with diagnostics (version, OS and the recent
//! log as `log_copy` cleans it). The app writes no log file, so stderr is teed into an in-memory ring at
//! startup (and written to the log file, see `applog`). The user sees the exact diagnostics text before sending, and the frontend sends back that text.

use crate::redact::terminal_codes;
use crate::secrets::{marked, past_codes};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::ops::Range;
use std::sync::{Arc, LazyLock, Mutex};

const RING_LINES: usize = 400;
/// The yoke.is API takes at most 64 KiB of diagnostics; stay under it.
pub const MAX_DIAGNOSTICS: usize = 60 * 1024;
const TICKETS_URL: &str = "https://yoke.is/api/tickets";

/// The newest log lines, oldest first.
#[derive(Default)]
pub struct Ring(Mutex<VecDeque<String>>);

impl Ring {
    pub const fn new() -> Self {
        Ring(Mutex::new(VecDeque::new()))
    }

    /// Keep a line, dropping the oldest past `RING_LINES`.
    pub fn push(&self, line: &str) {
        let mut ring = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if ring.len() == RING_LINES {
            ring.pop_front();
        }
        ring.push_back(line.chars().take(2000).collect());
    }

    pub fn lines(&self) -> Vec<String> {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .cloned()
            .collect()
    }
}

static RING: Ring = Ring::new();
/// The stderr this process started with, which the tee forwards to.
static TERMINAL: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(2);

/// A logged line: kept in the ring and written to the log file.
pub fn record(line: &str) {
    RING.push(line);
    crate::applog::write(line);
}

/// A line for the ring only (one the log file already has, or gets another way).
pub fn keep(line: &str) {
    RING.push(line);
}

/// Text for the terminal Yoke was started from, past the tee.
pub fn to_terminal(text: &str) {
    // SAFETY: writing a valid buffer to an fd this process holds open.
    unsafe {
        libc::write(
            TERMINAL.load(std::sync::atomic::Ordering::Relaxed),
            text.as_ptr().cast(),
            text.len(),
        )
    };
}

pub(crate) fn recent() -> Vec<String> {
    RING.lines()
}

/// The lines kept so far, for a test that a line was logged.
#[cfg(test)]
pub(crate) fn recent_lines() -> Vec<String> {
    recent()
}

/// Send this process's stderr through a pipe: each line still reaches the original stderr and is also
/// kept in the ring. Call once, early in `run()`.
#[cfg(unix)]
pub fn capture_stderr() {
    use std::io::{Read, Write};
    use std::os::fd::FromRawFd;
    let mut fds = [0; 2];
    // SAFETY: plain libc calls on fds this function owns; on any failure stderr is left as it was.
    unsafe {
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            return;
        }
        let original = libc::dup(2);
        if original < 0 || libc::dup2(fds[1], 2) < 0 {
            libc::close(fds[0]);
            libc::close(fds[1]);
            return;
        }
        libc::close(fds[1]);
        TERMINAL.store(original, std::sync::atomic::Ordering::Relaxed);
        let mut reader = std::fs::File::from_raw_fd(fds[0]);
        let mut out = std::fs::File::from_raw_fd(original);
        // process-lifetime: copies Yoke's own stderr into its log; plumbing, not work
        std::thread::spawn(move || {
            let mut lines = LineSplitter::default();
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let _ = out.write_all(&buf[..n]);
                lines.feed(&buf[..n], record);
            }
        });
    }
}

#[cfg(not(unix))]
pub fn capture_stderr() {}

/// Splits a byte stream into lines, keeping at most `LINE_BYTES` of each so a line that never ends
/// can't grow without bound.
#[derive(Default)]
pub struct LineSplitter {
    pending: Vec<u8>,
}

const LINE_BYTES: usize = 2000;

impl LineSplitter {
    pub fn feed(&mut self, bytes: &[u8], mut emit: impl FnMut(&str)) {
        for &b in bytes {
            if b == b'\n' {
                emit(&String::from_utf8_lossy(&self.pending));
                self.pending.clear();
            } else if self.pending.len() < LINE_BYTES {
                self.pending.push(b);
            }
        }
    }
}

const R: &str = "«redacted»";

/// Remove secrets by shape, and the home folder's user name. A line with a terminal's codes is read
/// past them too, as `secrets` reads it.
pub fn redact(input: &str, home: Option<&str>) -> String {
    let mut s = input.to_string();
    if let Some(home) = home.filter(|h| h.len() > 1) {
        s = s.replace(home, "~");
    }
    if terminal_codes(&s).is_none() {
        return by_shape(&s).0;
    }
    marked(&s, past_codes(&s, |t| by_shape(t).1), R)
}

/// The shapes of a secret, in order: the specific ones before the catch-all for long opaque tokens. With
/// each, what stands between its label and what replaces the secret.
static SHAPES: LazyLock<[(Regex, &str); 7]> = LazyLock::new(|| {
    [
        (r"(?i)\b(?P<label>authorization|cookie|set-cookie)\s*[:=]\s*(?P<secret>[^\r\n]+)", ": "),
        (r"(?i)\b(?P<label>bearer|basic|token)\s+(?P<secret>[A-Za-z0-9._~+/=-]{8,})", " "),
        (r"\b(?P<secret>eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]+)", ""),
        (r"(?P<label>://[^/\s:@]+:)(?P<secret>[^@\s/]+)@", ""),
        (r"\b(?P<secret>sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[abpr]-[A-Za-z0-9-]{8,}|re_[A-Za-z0-9_]{16,}|AKIA[A-Z0-9]{16}|ops_[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{16,})", ""),
        // A quoted value is redacted whole, spaces and escaped quotes included, up to its closing quote or the
        // end of the line when there is none (a line cut short by the ring's cap); the quotes stay.
        (r#"(?i)(?P<label>(?:api[_-]?key|secret|password|passwd|token|credential|private[_-]?key)[A-Za-z0-9_-]*["']?\s*[:=]\s*)(?P<value>"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|[^\s"',}&]+)"#, ""),
        // Long opaque runs with both letters and digits (keys, tokens); plain words, paths and ids pass.
        (r"(?P<opaque>[A-Za-z0-9+/_=-]{32,})", ""),
    ]
    .map(|(shape, between)| (Regex::new(shape).expect("static pattern"), between))
});

/// `input` without what looks like a secret, and the byte ranges of `input` that went.
fn by_shape(input: &str) -> (String, Vec<Range<usize>>) {
    let mut s = input.to_string();
    // For each byte of `s`, the bytes of `input` it stands for.
    let mut from: Vec<Range<usize>> = (0..s.len()).map(|b| b..b + 1).collect();
    let mut went = Vec::new();
    for (shape, between) in SHAPES.iter() {
        if !shape.is_match(&s) {
            continue;
        }
        let (mut text, mut map, mut at) = (String::new(), Vec::new(), 0);
        for c in shape.captures_iter(&s) {
            let opaque = c.name("opaque").map_or("", |m| m.as_str());
            let has = |kind: fn(&u8) -> bool| opaque.as_bytes().iter().any(kind);
            if !opaque.is_empty() && !(has(u8::is_ascii_alphabetic) && has(u8::is_ascii_digit)) {
                continue;
            }
            let all = c.get(0).expect("a match").range();
            let value = c.name("value").map_or("", |m| m.as_str());
            let quote = &value[..usize::from(value.starts_with(['"', '\'']))];
            let secret = ["secret", "value", "opaque"]
                .iter()
                .find_map(|n| c.name(n))
                .expect("in every shape")
                .range();
            let end = secret.end
                - usize::from(value.len() > 1 && !quote.is_empty() && value.ends_with(quote));
            let original = |r: Range<usize>| from[r.start].start..from[r.end - 1].end;
            if secret.start + quote.len() < end {
                went.push(original(secret.start + quote.len()..end));
            }
            let label = c.name("label").map_or("", |m| m.as_str());
            let put = format!(
                "{label}{between}{quote}{R}{quote}{}",
                &s[secret.end..all.end]
            );
            text.push_str(&s[at..all.start]);
            map.extend_from_slice(&from[at..all.start]);
            map.extend(std::iter::repeat_n(original(all.clone()), put.len()));
            text.push_str(&put);
            at = all.end;
        }
        text.push_str(&s[at..]);
        map.extend_from_slice(&from[at..]);
        (s, from) = (text, map);
    }
    (s, went)
}

pub(crate) fn os_line() -> String {
    let version = std::process::Command::new("sw_vers")
        .arg("-productVersion")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default();
    format!(
        "{} {} {}",
        std::env::consts::OS,
        version,
        std::env::consts::ARCH
    )
    .replace("  ", " ")
}

#[derive(Serialize)]
pub struct Preview {
    version: String,
    os: String,
    diagnostics: String,
}

/// What the report shows and, when the person leaves it ticked, sends: the log as `log_copy` cleans it.
fn preview(version: String, os: String, lines: &[String]) -> Preview {
    Preview {
        diagnostics: crate::log_copy::text(&version, &os, lines),
        version,
        os,
    }
}

/// The same after Yoke couldn't start project `id`'s agents: a fixed list of facts, and no log.
fn repair_preview(b: &Arc<crate::bridge::KitchenBridge>, id: &str, version: String) -> Preview {
    let facts = crate::agents_start::facts(b, id, &version);
    Preview {
        diagnostics: crate::repair_context::report(&facts),
        version,
        os: os_line(),
    }
}

/// `repair` is the project whose agents Yoke couldn't start, when the report is about that.
#[tauri::command]
pub async fn report_preview<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    bridge: tauri::State<'_, std::sync::Arc<crate::bridge::KitchenBridge>>,
    repair: Option<String>,
) -> Result<Preview, String> {
    let version = app.package_info().version.to_string();
    let bridge = std::sync::Arc::clone(&bridge);
    // one-shot: cleans the log, or reads how the agents stand, for the report the person opened
    tauri::async_runtime::spawn_blocking(move || match repair {
        Some(id) => repair_preview(&bridge, &id, version),
        None => preview(version, os_line(), &recent()),
    })
    .await
    .map_err(|_| "Couldn't collect diagnostics.".to_string())
}

#[derive(Deserialize)]
pub struct Report {
    email: String,
    subject: String,
    message: String,
    /// Exactly the previewed text, or None when the user left diagnostics out.
    diagnostics: Option<String>,
}

/// The JSON body for POST /api/tickets. The version and OS go beside the diagnostics only while the
/// diagnostics show them; with none, the window shows the version alone.
pub fn ticket_body(r: &Report, version: &str, os: &str) -> serde_json::Value {
    let shown = |what: &str| r.diagnostics.as_ref().is_some_and(|d| d.contains(what));
    serde_json::json!({
        "email": r.email, "subject": r.subject, "message": r.message, "source": "app",
        "app_version": (r.diagnostics.is_none() || shown(version)).then_some(version),
        "os": shown(os).then_some(os),
        "diagnostics": r.diagnostics.as_deref().map(|d| &d[..d.floor_char_boundary(MAX_DIAGNOSTICS)]),
    })
}

#[derive(Serialize, Debug)]
pub struct ReportError {
    kind: String,
    message: String,
}

/// A ticket yoke.is took.
#[derive(Serialize, Debug, PartialEq)]
pub struct Sent {
    /// The ticket's secret link.
    url: String,
    /// yoke.is kept the message but had no room for the diagnostics sent with it.
    diagnostics_dropped: bool,
}

/// Send `report`. The link of one filed from Help's card, under the message `help`, is kept on this
/// Mac too. The ticket is made whether or not that works, so a failure is only
/// logged, and the window finds the link missing from `help_tickets`.
#[tauri::command]
pub async fn report_send<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    report: Report,
    help: Option<String>,
) -> Result<Sent, ReportError> {
    let version = app.package_info().version.to_string();
    let body = ticket_body(&report, &version, &os_line());
    // one-shot: sends the report the person pressed Send on
    tauri::async_runtime::spawn_blocking(move || {
        let sent = post_ticket(TICKETS_URL, body)?;
        if let Some(message) = help {
            let dir = crate::store::Store::default_dir();
            if let Err(e) = crate::help_tickets::keep(&dir, &message, &sent.url) {
                eprintln!("yoke: couldn't keep the link of a ticket filed from Help: {e}");
            }
        }
        Ok(sent)
    })
    .await
    .map_err(|e| ReportError {
        kind: "network".into(),
        message: e.to_string(),
    })?
}

/// The links of the tickets filed from Help's card on this Mac, by the message each is under.
#[tauri::command]
pub fn help_tickets() -> Result<std::collections::BTreeMap<String, Vec<String>>, ReportError> {
    crate::help_tickets::kept(&crate::store::Store::default_dir()).map_err(|e| ReportError {
        kind: "unreadable".into(),
        message: e.to_string(),
    })
}

/// POST the ticket. A refusal carries the API's error code as its kind.
fn post_ticket(to: &str, body: serde_json::Value) -> Result<Sent, ReportError> {
    let fail = |kind: &str, message: String| ReportError {
        kind: kind.into(),
        message,
    };
    match ureq::post(to)
        .timeout(std::time::Duration::from_secs(20))
        .send_json(body)
    {
        Ok(res) => {
            let v: serde_json::Value = res
                .into_json()
                .map_err(|e| fail("network", e.to_string()))?;
            let url = v["url"]
                .as_str()
                .ok_or_else(|| fail("rejected", "yoke.is didn't return a ticket link".into()))?;
            Ok(Sent {
                url: url.into(),
                diagnostics_dropped: v["diagnostics_dropped"] == true,
            })
        }
        Err(ureq::Error::Status(code, res)) => {
            let error = res
                .into_json::<serde_json::Value>()
                .ok()
                .and_then(|v| v["error"].as_str().map(str::to_string));
            Err(fail(
                error.as_deref().unwrap_or("rejected"),
                format!("yoke.is answered {code}"),
            ))
        }
        Err(e) => Err(fail("network", e.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_secret_shapes_and_the_home_folder() {
        let jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456";
        let cases = [
            (
                "Authorization: Bearer abc.def.ghi",
                "Authorization: «redacted»",
            ),
            ("sent Bearer abcdef1234567890", "sent Bearer «redacted»"),
            (&format!("jwt {jwt} end") as &str, "jwt «redacted» end"),
            (
                "https://pat:hunter2@example.com/x",
                "https://pat:«redacted»@example.com/x",
            ),
            (
                "key sk-ant-api03-ABCDEFGH12345678 used",
                "key «redacted» used",
            ),
            (
                "grok said xai-AbCdEfGh0123456789xyz bad",
                "grok said «redacted» bad",
            ),
            (
                "gh token ghp_ABCDEFGHIJKLMNOP1234 ok",
                "gh token «redacted» ok",
            ),
            ("api_key=abc123 next", "api_key=«redacted» next"),
            (
                r#"password="correct horse battery staple" ok"#,
                r#"password="«redacted»" ok"#,
            ),
            (
                r#"secret: 'a \'quoted\' value' ok"#,
                "secret: '«redacted»' ok",
            ),
            (
                "password=\"cut short by the cap\nnext line",
                "password=\"«redacted»\"\nnext line",
            ),
            (r#"{"password": "pw-1"}"#, r#"{"password": "«redacted»"}"#),
            (
                "blob 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
                "blob «redacted»",
            ),
            (
                "/Users/pat/Plow/project/file.rs:12",
                "~/Plow/project/file.rs:12",
            ),
        ];
        for (input, want) in cases {
            assert_eq!(redact(input, Some("/Users/pat")), want, "input: {input}");
        }
    }

    #[test]
    fn leaves_ordinary_log_lines_alone() {
        let line = "yoke: closing the removed project's room: connection reset (agent concierge, thread 01JF2Z)";
        assert_eq!(redact(line, Some("/Users/pat")), line);
        assert_eq!(
            redact("a_very_long_identifier_with_no_digits_at_all_here", None),
            "a_very_long_identifier_with_no_digits_at_all_here"
        );
    }

    /// A made-up key in two parts, for a code to stand between.
    const KEYS: [(&str, &str); 2] = [
        ("ghp_ABCDEF", "GHIJKLMNOPQRSTUVWX"),
        ("AKIAABCD", "EFGHIJKLMNOP"),
    ];

    #[test]
    fn a_key_beside_a_terminal_code_or_split_by_one_is_redacted() {
        for code in crate::redact::tests::CODES {
            for (a, b) in KEYS {
                assert_eq!(
                    redact(&format!("see {code}{a}{b}\u{1b}[0m done"), None),
                    format!("see {code}«redacted»\u{1b}[0m done"),
                    "{code:?}"
                );
                for text in [
                    format!("see {a}{code}{b} done"),
                    format!("so{code}{a}{b}{code}more"),
                    format!("so{code}{a}\u{1b}[7m{b}{code}more"),
                ] {
                    let out = redact(&text, None);
                    assert!(!out.contains(a) && !out.contains(b), "{text:?}: {out:?}");
                }
            }
        }
    }

    #[test]
    fn a_coloured_value_is_redacted_and_its_label_stays() {
        for (input, want) in [
            (
                "API_KEY\u{1b}[0m=\u{1b}[32mpw-1\u{1b}[0m next",
                "API_KEY\u{1b}[0m=\u{1b}[32m«redacted»\u{1b}[0m next",
            ),
            (
                "\u{1b}[1mpassword\u{1b}[0m: \"two \u{1b}[32mwords\u{1b}[0m\" ok",
                "\u{1b}[1mpassword\u{1b}[0m: \"«redacted»\u{1b}[0m\" ok",
            ),
            ("Cookie\u{1b}[0m: a=1; b=2", "Cookie\u{1b}[0m: «redacted»"),
            (
                "at ://pat:\u{1b}[4mhunter2\u{1b}[0m@example.com in /Users/pat/x",
                "at ://pat:«redacted»@example.com in ~/x",
            ),
        ] {
            assert_eq!(redact(input, Some("/Users/pat")), want);
        }
    }

    #[test]
    fn a_line_of_many_colours_loses_only_its_key() {
        let line =
            "\u{1b}[34msrc\u{1b}[0m/\u{1b}[1mmain\u{1b}[0m.\u{1b}[33mrs\u{1b}[0m ".repeat(12);
        assert_eq!(redact(&line, None), line);
        let key = "so\u{1b}[31mghp_ABCDEF\u{1b}[1mGHIJKLMNOPQRSTUVWX\u{1b}[0m";
        assert_eq!(
            redact(&format!("{line}{key} ok"), None),
            format!("{line}so\u{1b}[31m«redacted»\u{1b}[0m ok")
        );
    }

    #[test]
    fn coloured_lines_with_no_key_are_unchanged() {
        for said in [
            "\u{1b}[1m\u{1b}[32m    Finished\u{1b}[0m `dev` profile in 3.20s",
            "test report::tests::x ... \u{1b}[32mok\u{1b}(B\u{1b}[m",
            "\u{1b}[2K\u{1b}[1G\u{1b}[?25l12 passed",
            r#"{"log":"\u001b[32mok\u001b[0m 12 passed"}"#,
            "rate(http_requests_total[5m]) > 3, left[mid:hi] and a[m[K]",
            "cut short \u{1b}[31",
        ] {
            assert_eq!(redact(said, None), said);
        }
    }

    #[test]
    fn the_ring_keeps_the_newest_lines() {
        let ring = Ring::new();
        for i in 0..RING_LINES + 5 {
            ring.push(&format!("line {i}"));
        }
        let lines = ring.lines();
        assert_eq!(lines.len(), RING_LINES);
        assert_eq!(lines.first().unwrap(), "line 5");
        assert_eq!(lines.last().unwrap(), &format!("line {}", RING_LINES + 4));
    }

    #[test]
    fn a_line_without_a_newline_is_capped() {
        let mut lines = LineSplitter::default();
        let mut got = Vec::new();
        for _ in 0..1000 {
            lines.feed(&[b'x'; 4096], |l| got.push(l.to_string()));
        }
        assert!(lines.pending.len() <= LINE_BYTES);
        lines.feed(b"\nnext\n", |l| got.push(l.to_string()));
        assert_eq!(
            got.iter().map(String::len).collect::<Vec<_>>(),
            vec![LINE_BYTES, 4]
        );
    }

    /// Writes to fd 2 directly: libtest captures `eprintln!`, but the app's stderr is the real fd.
    #[cfg(unix)]
    #[test]
    fn stderr_lines_reach_the_ring() {
        capture_stderr();
        let line = format!("yoke: tee check {}\n", std::process::id());
        // SAFETY: writing a valid buffer to fd 2.
        unsafe { libc::write(2, line.as_ptr().cast(), line.len()) };
        let want = line.trim_end().to_string();
        for _ in 0..100 {
            if recent().contains(&want) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        panic!("the line never reached the ring");
    }

    #[test]
    fn nothing_private_in_the_log_shows_in_the_preview_or_the_sent_body() {
        let key = ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].concat();
        let log = [
            "yoke: kitchen moonbase on dana-mbp is not open; starting it again".to_string(),
            format!("stop: couldn't reach dana-mbp to reopen kitchen moonbase, trying again in 30s: token {key}: Connection refused"),
            "agent said: Dana Whitfield wants the merger moved to thursday".into(),
            "Could not check held replies: dana@example.com in /Users/dwhit/zeppelin: Permission denied (os error 13)".into(),
        ];
        let seen = preview("0.1.3".into(), "macos 15.1 aarch64".into(), &log);
        let body = ticket_body(
            &Report {
                email: "p@x.co".into(),
                subject: "s".into(),
                message: "m".into(),
                diagnostics: Some(seen.diagnostics.clone()),
            },
            &seen.version,
            &seen.os,
        );
        assert_eq!(body["diagnostics"], seen.diagnostics.as_str());
        for text in [seen.diagnostics, body.to_string()] {
            for private in [
                "ghp_",
                "AbCdEf",
                "dana",
                "Dana",
                "Whitfield",
                "example",
                "merger",
                "thursday",
                "dwhit",
                "zeppelin",
                "moonbase",
            ] {
                assert!(!text.contains(private), "{private} in {text}");
            }
            // What makes a log useful stays.
            for kept in [
                "is not open; starting it again",
                "trying again in 30s",
                "connection refused",
                "os error 13",
            ] {
                assert!(text.contains(kept), "no {kept} in {text}");
            }
        }
    }

    #[test]
    fn a_long_log_is_sent_as_it_was_shown() {
        let line = "yoke: joined room: no word from the relay; reconnecting";
        let seen = preview("1".into(), "mac".into(), &vec![line.to_string(); 3000]);
        assert!(seen.diagnostics.ends_with(line));
        let report = Report {
            email: "p@x.co".into(),
            subject: "s".into(),
            message: "m".into(),
            diagnostics: Some(seen.diagnostics.clone()),
        };
        assert_eq!(
            ticket_body(&report, "1", "mac")["diagnostics"],
            seen.diagnostics.as_str()
        );
    }

    /// Files a real ticket on yoke.is: `YOKE_REPORT_LIVE_EMAIL=you@example.com cargo test live_ -- --ignored`.
    #[test]
    #[ignore]
    fn live_report_lands_on_yoke_is() {
        let email = std::env::var("YOKE_REPORT_LIVE_EMAIL").expect("YOKE_REPORT_LIVE_EMAIL");
        record("yoke: live report check with Authorization: Bearer abcdef1234567890");
        let d = preview("0.1.3".into(), os_line(), &recent()).diagnostics;
        assert!(!d.contains("abcdef1234567890"));
        let r = Report {
            email,
            subject: "[test] yoke-a01.3 app report".into(),
            message: "Live check of Report a problem. Safe to resolve.".into(),
            diagnostics: Some(d),
        };
        let url = post_ticket(TICKETS_URL, ticket_body(&r, "0.1.3", &os_line()))
            .expect("ticket accepted")
            .url;
        assert!(url.starts_with("https://yoke.is/support/t/#"), "{url}");
        println!("ticket landed");
    }

    #[test]
    fn a_changed_repair_report_reaches_the_server_byte_for_byte_with_nothing_beside_it() {
        let (base, asked) = crate::support_api::tests::site(vec![(200, "{}"), (200, "{}")]);
        let body = |text: String| {
            let report = serde_json::json!({ "email": "p@x.co", "subject": "s", "message": "m", "diagnostics": text });
            let report: Report = serde_json::from_value(report).unwrap();
            ticket_body(&report, "0.1.56", "macos 15.1 aarch64")
        };
        let shown = crate::repair_context::report(&Default::default());
        let changed = format!("  {shown}\n«Ana’s» note \t\"quoted\" \u{1F600}\n\n");
        for text in [shown, changed] {
            ureq::post(&base).send_json(body(text.clone())).unwrap();
            let got = asked.recv().unwrap();
            let got: serde_json::Value =
                serde_json::from_str(got.split_once('\n').unwrap().1).unwrap();
            let want = serde_json::json!({ "email": "p@x.co", "subject": "s", "message": "m", "source": "app", "app_version": null, "os": null, "diagnostics": text });
            assert_eq!(got, want);
        }
        // The log's own first lines show both, so they still go with it.
        let log = body(preview("0.1.56".into(), "macos 15.1 aarch64".into(), &[]).diagnostics);
        assert_eq!(
            [&log["app_version"], &log["os"]],
            ["0.1.56", "macos 15.1 aarch64"]
        );
    }

    #[test]
    fn opting_out_sends_no_diagnostics_or_os() {
        let r = Report {
            email: "p@x.co".into(),
            subject: "s".into(),
            message: "m".into(),
            diagnostics: None,
        };
        let body = ticket_body(&r, "0.1.3", "macos");
        assert_eq!(body["diagnostics"], serde_json::Value::Null);
        assert_eq!(body["os"], serde_json::Value::Null);
        assert_eq!(body["app_version"], "0.1.3");
        assert_eq!(body["source"], "app");
        let with = Report {
            diagnostics: Some("shown text".into()),
            ..r
        };
        assert_eq!(
            ticket_body(&with, "0.1.3", "macos")["diagnostics"],
            "shown text"
        );
    }

    #[test]
    fn a_ticket_kept_without_its_diagnostics_says_so() {
        let (base, _asked) = crate::support_api::tests::site(vec![
            (200, r#"{"ok":true,"url":"BASE/t/#1"}"#),
            (
                200,
                r#"{"ok":true,"url":"BASE/t/#2","diagnostics_dropped":true}"#,
            ),
        ]);
        let post = || post_ticket(&base, serde_json::json!({})).unwrap();
        let sent = |url: &str, diagnostics_dropped| Sent {
            url: format!("{base}{url}"),
            diagnostics_dropped,
        };
        assert_eq!(post(), sent("/t/#1", false));
        assert_eq!(post(), sent("/t/#2", true));
    }

    #[test]
    fn a_refusal_for_full_storage_keeps_its_own_kind() {
        let (base, _asked) = crate::support_api::tests::site(vec![(
            503,
            r#"{"ok":false,"error":"tickets_full","email":"hello@yoke.is"}"#,
        )]);
        let e = post_ticket(&base, serde_json::json!({})).unwrap_err();
        assert_eq!(e.kind, "tickets_full");
    }
}
