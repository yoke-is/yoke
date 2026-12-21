//! Copy logs: Yoke's recent log, cleaned on this Mac so it can be pasted to a coding agent or a
//! helper. On top of `report::redact` (keys and tokens, the home folder), it hides at
//! `redact::Level::Full` (email addresses, phone numbers, street and IP addresses, home folder
//! names, the names of the people this Mac knows), shows each project's name as `project-N`, hides
//! member ids, and hides any run of words that a record on this Mac also holds: patterns can't
//! tell chat from a log line, but the records themselves can. Each line is cleaned whole and only
//! then cut, so a cut can't split something a pattern would have hidden.

use crate::redact::{self, Level, People, CLOSE, OPEN};
use regex::Regex;
use std::collections::HashSet;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, Read};
use std::path::Path;
use std::sync::LazyLock;
use unicode_normalization::UnicodeNormalization;

/// A run this many words long that a record also holds is hidden; so is a whole record of 2 to
/// RUN-1 words.
pub const RUN: usize = 5;
/// Longest a log line is kept, after cleaning; the rest is often another tool's output.
pub const LINE_CHARS: usize = 300;
/// A project name this long or longer is hidden inside longer words too (`moonbase_app`).
const INSIDE_WORDS: usize = 4;

/// What this Mac knows that the log must not show.
#[derive(Default)]
pub struct Known {
    /// People's names, with each one's longer words.
    pub people: Vec<String>,
    /// Agents' names, which stay readable: they are much of what makes a log useful.
    pub agents: Vec<String>,
    /// Project names, in the order `project-N` numbers them.
    pub projects: Vec<String>,
}

/// One spelling for text that reads the same: composed accents, plain apostrophes and quotes,
/// and no invisible characters, so a log line and a record that differ only there still match.
pub fn plain(text: &str) -> String {
    text.nfc()
        .filter(|c| {
            !matches!(c, '\u{AD}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206F}' | '\u{FEFF}')
        })
        .map(|c| match c {
            '\u{2018}' | '\u{2019}' | '\u{02BC}' => '\'',
            '\u{201C}' | '\u{201D}' => '"',
            c => c,
        })
        .collect()
}

fn words(text: &str) -> Vec<(usize, usize, String)> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]+(?:'[\p{L}]+)?").unwrap());
    WORD.find_iter(text)
        .map(|m| (m.start(), m.end(), m.as_str().to_lowercase()))
        .collect()
}

fn hash(ws: &[String]) -> u64 {
    let mut h = DefaultHasher::new();
    ws.hash(&mut h);
    h.finish()
}

/// The runs of `log` that records hold. `want` is every run the log has; the records are read
/// once, keeping only those, so a large data folder costs time and not memory.
pub struct ChatMatch {
    want: HashSet<u64>,
    found: HashSet<u64>,
}

impl ChatMatch {
    pub fn new(log: &str) -> Self {
        let ws: Vec<String> = words(log).into_iter().map(|w| w.2).collect();
        let mut want = HashSet::new();
        for n in 2..=RUN {
            for run in ws.windows(n) {
                want.insert(hash(run));
            }
        }
        ChatMatch {
            want,
            found: HashSet::new(),
        }
    }

    /// Note one record: each RUN-word run of it, or the whole of one of 2 to RUN-1 words.
    pub fn message(&mut self, text: &str) {
        let ws: Vec<String> = words(&plain(text)).into_iter().map(|w| w.2).collect();
        let runs: Vec<&[String]> = match ws.len() {
            0 | 1 => Vec::new(),
            n if n < RUN => vec![&ws[..]],
            _ => ws.windows(RUN).collect(),
        };
        for run in runs {
            let h = hash(run);
            if self.want.contains(&h) {
                self.found.insert(h);
            }
        }
    }

    /// `log` with each run some record held shown as `[chat]`.
    pub fn hide(&self, log: &str) -> String {
        let ws = words(log);
        let lower: Vec<String> = ws.iter().map(|w| w.2.clone()).collect();
        let mut spans: Vec<(usize, usize)> = Vec::new();
        for n in 2..=RUN {
            for (i, run) in lower.windows(n).enumerate() {
                if self.found.contains(&hash(run)) {
                    spans.push((ws[i].0, ws[i + n - 1].1));
                }
            }
        }
        spans.sort();
        let mut out = String::with_capacity(log.len());
        let mut at = 0;
        for (start, end) in spans {
            if end <= at {
                continue;
            }
            if start >= at {
                out.push_str(&log[at..start]);
                out.push_str("[chat]");
            }
            at = end;
        }
        out.push_str(&log[at..]);
        out
    }
}

/// The names the data folder's records show to be people's, agents' or projects'.
#[derive(Default)]
pub struct Found {
    pub people: Vec<String>,
    pub agents: Vec<String>,
    pub projects: Vec<String>,
}

/// Every string of every JSON file and JSON line under `dir` (threads, direct messages, rooms, a
/// joined project's copy, memory finds, the Library's lists), whatever field holds it, given to
/// `each`; a line or file that isn't JSON goes to `each` as text. Files are read whatever their
/// size, a linked file too. One that can't be read is an error, so nothing it holds slips past.
pub fn read_records(
    dir: &Path,
    each: &mut dyn FnMut(&str),
    found: &mut Found,
) -> std::io::Result<()> {
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for entry in std::fs::read_dir(&d)? {
            let path = entry?.path();
            let linked = std::fs::symlink_metadata(&path)?.file_type().is_symlink();
            let meta = std::fs::metadata(&path)?;
            if meta.is_dir() {
                // A linked folder could lead back here; its records aren't Yoke's.
                if !linked {
                    stack.push(path);
                }
                continue;
            }
            match path.extension().and_then(|e| e.to_str()) {
                Some("jsonl") => {
                    let mut lines = std::io::BufReader::new(std::fs::File::open(&path)?);
                    let mut line = Vec::new();
                    while lines.read_until(b'\n', &mut line)? > 0 {
                        let text = String::from_utf8_lossy(&line);
                        match serde_json::from_str::<serde_json::Value>(&text) {
                            Ok(v) => walk(&v, None, each, found),
                            Err(_) => each(&text),
                        }
                        line.clear();
                    }
                }
                Some("json") => {
                    let mut bytes = Vec::new();
                    std::fs::File::open(&path)?.read_to_end(&mut bytes)?;
                    let text = String::from_utf8_lossy(&bytes);
                    match serde_json::from_str::<serde_json::Value>(&text) {
                        Ok(v) => walk(&v, None, each, found),
                        Err(_) => text.lines().for_each(&mut *each),
                    }
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// Whether an object with a `name` is a person's (Some(false)) or an agent's (Some(true)): a chat
/// author, a room member, a joined project's own record.
fn named(o: &serde_json::Map<String, serde_json::Value>, key: Option<&str>) -> Option<bool> {
    let role = o.get("role").and_then(|r| r.as_str());
    if role == Some("agent") {
        return Some(true);
    }
    let person = key == Some("author")
        || ["admitted", "member", "photo", "email"]
            .iter()
            .any(|k| o.contains_key(*k))
        || matches!(
            role,
            Some("host" | "guest" | "owner" | "collaborator" | "viewer")
        );
    person.then_some(false)
}

fn walk(v: &serde_json::Value, key: Option<&str>, each: &mut dyn FnMut(&str), found: &mut Found) {
    match v {
        serde_json::Value::String(s) => each(s),
        serde_json::Value::Array(a) => a.iter().for_each(|v| walk(v, key, each, found)),
        serde_json::Value::Object(o) => {
            let text = |k: &str| o.get(k).and_then(|v| v.as_str()).map(str::trim);
            if let Some(name) = text("name").filter(|n| !n.is_empty()) {
                match named(o, key) {
                    Some(true) => found.agents.push(name.to_string()),
                    Some(false) => found.people.push(name.to_string()),
                    None => {}
                }
            }
            // A Plow chat's line names who said it.
            if text("type") == Some("bot") {
                if let Some(from) = text("from").filter(|f| !matches!(*f, "" | "me")) {
                    found.people.push(from.to_string());
                }
            }
            // A joined project's record names the project.
            if o.contains_key("member") {
                if let Some(p) = text("project").filter(|p| !p.is_empty()) {
                    found.projects.push(p.to_string());
                }
            }
            for (k, v) in o {
                walk(v, Some(k), each, found);
            }
        }
        _ => {}
    }
}

/// This Mac's account's full name, as macOS has it.
pub fn account_name() -> Option<String> {
    // SAFETY: getpwuid returns a pointer into static storage or null; it is read at once.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_gecos.is_null() {
            return None;
        }
        let name = std::ffi::CStr::from_ptr((*pw).pw_gecos).to_string_lossy();
        let name = name.split(',').next().unwrap_or("").trim().to_string();
        (!name.is_empty()).then_some(name)
    }
}

/// What the copy must hide, from this Mac's own records: each project's name, its room's
/// members, everyone who wrote in its chat, a joined project's name and people, the host's name
/// and this Mac's account name. A record that can't be read stops it.
pub fn gather(
    dir: &Path,
    projects: &[crate::store::Project],
    members: &dyn Fn(&str) -> Vec<String>,
    host: Option<String>,
) -> std::io::Result<Known> {
    let mut found = Found::default();
    read_records(dir, &mut |_| {}, &mut found)?;
    let mut people: Vec<String> = projects.iter().flat_map(|p| members(&p.id)).collect();
    people.extend(host);
    people.extend(account_name());
    people.extend(found.people);
    let mut agents = found.agents;
    agents.extend(projects.iter().map(|p| p.chief.clone()));
    let mut names: Vec<String> = projects.iter().map(|p| p.name.clone()).collect();
    names.extend(found.projects);
    let mut seen = HashSet::new();
    names.retain(|n| !n.trim().is_empty() && seen.insert(plain(n.trim()).to_lowercase()));
    Ok(Known {
        people: spellings(people),
        agents: tidy(agents),
        projects: names,
    })
}

fn tidy(names: Vec<String>) -> Vec<String> {
    let mut names: Vec<String> = names
        .into_iter()
        .map(|n| plain(n.trim()))
        .filter(|n| !n.is_empty())
        .collect();
    names.sort();
    names.dedup();
    names
}

/// Each name and each of its words of 3 letters or more (a surname alone). The redactor adds the
/// spellings without accents (`mention::handles`).
fn spellings(names: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for name in tidy(names) {
        let parts: Vec<String> = name
            .split(|c: char| c.is_whitespace() || c == '-')
            .filter(|p| p.chars().filter(|c| c.is_alphabetic()).count() >= 3)
            .map(str::to_string)
            .collect();
        out.push(name);
        out.extend(parts);
    }
    tidy(out)
}

/// Each placeholder the redactor leaves as a word a reader understands.
fn readable(text: &str) -> String {
    static MARK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(&format!("{OPEN}([a-z])[0-9]+{CLOSE}")).unwrap());
    MARK.replace_all(text, |c: &regex::Captures| {
        match &c[1] {
            "e" => "[email]",
            "n" => "[name]",
            "h" => "[user]",
            "p" => "[phone]",
            "a" => "[address]",
            "i" => "[ip]",
            "k" | "u" => "[link]",
            _ => "[hidden]",
        }
        .to_string()
    })
    .into_owned()
}

/// Where a project's `name` shows in a log. A name of INSIDE_WORDS characters or more is found in
/// any capitals, inside longer words too (a folder or repo named after it); a shorter one only
/// as written and between characters that aren't letters, so it doesn't eat ordinary words.
fn project_pattern(name: &str) -> Regex {
    let escaped = regex::escape(name);
    let pattern = if name.chars().count() >= INSIDE_WORDS {
        format!("(?i)(){escaped}()")
    } else {
        format!(r"(^|[^\p{{L}}]){escaped}($|[^\p{{L}}])")
    };
    Regex::new(&pattern).expect("an escaped name is a valid pattern")
}

/// The log lines cleaned: chat hidden, projects numbered, member ids and everything
/// `Level::Full` hides removed, then each line cut. `chat` gives the records to compare with.
pub fn clean(
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    chat: &mut dyn FnMut(&mut ChatMatch),
) -> String {
    static MEMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(^|[^A-Za-z0-9])(?:user|org|sess)_[A-Za-z0-9]{8,}").unwrap());
    let mut text = plain(
        &lines
            .iter()
            .map(|l| crate::report::redact(l, home))
            .collect::<Vec<_>>()
            .join("\n"),
    );
    let mut matcher = ChatMatch::new(&text);
    chat(&mut matcher);
    text = matcher.hide(&text);
    // Longest first, so a project named inside another's name doesn't split it.
    let mut projects: Vec<(usize, String)> = known
        .projects
        .iter()
        .enumerate()
        .map(|(i, p)| (i, plain(p.trim())))
        .filter(|(_, p)| !p.is_empty())
        .collect();
    projects.sort_by_key(|(_, p)| std::cmp::Reverse(p.chars().count()));
    for (i, name) in projects {
        text = project_pattern(&name)
            .replace_all(&text, format!("${{1}}project-{}${{2}}", i + 1))
            .into_owned();
    }
    text = MEMBER.replace_all(&text, "${1}[member]").into_owned();
    let people = People {
        host: None,
        names: known.people.clone(),
        agents: known.agents.clone(),
    };
    readable(&redact::redact(&text, Level::Full, &people))
        .lines()
        .map(|l| match l.char_indices().nth(LINE_CHARS) {
            Some((at, _)) => format!("{}…", &l[..at]),
            None => l.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The text Copy logs puts on the clipboard: what it holds, then the cleaned lines.
pub fn text(
    version: &str,
    os: &str,
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    chat: &mut dyn FnMut(&mut ChatMatch),
) -> String {
    let mut body = clean(lines, known, home, chat);
    let head = format!(
        "Yoke {version}\n{os}\n\nYoke's recent log ({} lines), cleaned on this Mac before copying: keys and tokens, \
         email addresses, phone numbers, street and IP addresses, home folder names, the names of people in your \
         projects, member ids, and runs of five or more words that match this Mac's chats are hidden; projects are \
         shown as project-1, project-2 and so on.\n\n",
        lines.len()
    );
    let room = crate::report::MAX_DIAGNOSTICS.saturating_sub(head.len());
    if body.len() > room {
        let mut cut = body.len() - room;
        while !body.is_char_boundary(cut) {
            cut += 1;
        }
        body = body[cut..].to_string();
    }
    head + &body
}

/// The copy, compared with every record under `dir`. One that can't be read stops it.
pub fn copy_text(
    version: &str,
    os: &str,
    lines: &[String],
    known: &Known,
    home: Option<&str>,
    dir: &Path,
) -> std::io::Result<String> {
    let mut failed = None;
    let out = text(version, os, lines, known, home, &mut |m| {
        if let Err(e) = read_records(dir, &mut |t| m.message(t), &mut Found::default()) {
            failed = Some(e);
        }
    });
    failed.map_or(Ok(out), Err)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> String {
        // Built here, so no provider's key pattern matches this file.
        format!("{}_{}", "ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")
    }

    fn known() -> Known {
        Known {
            people: vec!["Dana Whitfield".into(), "Hollis Quent".into()],
            projects: vec!["Moonbase".into(), "Moonbase Ops".into()],
            ..Default::default()
        }
    }

    fn chat_of(messages: &'static [&'static str]) -> impl FnMut(&mut ChatMatch) {
        move |m: &mut ChatMatch| messages.iter().for_each(|t| m.message(t))
    }

    const CHAT: &[&str] = &[
        "please move the launch party to thursday at noon",
        "ship it",
        "Can you check the billing export for March",
    ];

    fn planted() -> Vec<String> {
        vec![
            format!("yoke: relay connect failed: token={}", key()),
            "yoke: kitchen said: ticket \"Please move the launch party to Thursday at noon\" wasn't confirmed".into(),
            "yoke: mail dana@example.com bounced; Dana Whitfield asked Hollis Quent".into(),
            "yoke: reading /Users/dwhit/Projects/moonbase/notes.md failed".into(),
            "yoke: Moonbase Ops: swarm reopened; Moonbase: ok".into(),
            "yoke: member user_2xYzAbCdEfGh123 left".into(),
            "yoke: agent said: ship it".into(),
        ]
    }

    #[test]
    fn nothing_planted_reaches_the_copied_text() {
        let out = text(
            "9.9.9",
            "macos 15 arm",
            &planted(),
            &known(),
            Some("/Users/dwhit"),
            &mut chat_of(CHAT),
        );
        for gone in [
            key().as_str(),
            "launch party",
            "thursday",
            "Thursday",
            "dana@example.com",
            "Dana",
            "Whitfield",
            "Hollis",
            "dwhit",
            "Moonbase",
            "moonbase",
            "user_2xYzAbCdEfGh123",
            "ship it",
        ] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        for kept in [
            "yoke: relay connect failed",
            "wasn't confirmed",
            "[email] bounced; [name] asked [name]",
            "project-2: swarm reopened; project-1: ok",
            "[member] left",
            "yoke: agent said: [chat]",
            "Yoke 9.9.9\nmacos 15 arm",
        ] {
            assert!(out.contains(kept), "{kept} missing in:\n{out}");
        }
    }

    #[test]
    fn a_chat_run_is_hidden_only_where_the_chat_holds_it() {
        let lines =
            vec!["yoke: the billing export for March is late; billing export failed".to_string()];
        let out = clean(&lines, &Known::default(), None, &mut chat_of(CHAT));
        assert_eq!(out, "yoke: [chat] is late; billing export failed");
        // Four words of a longer message aren't a run.
        let lines = vec!["yoke: the launch party moved".to_string()];
        assert_eq!(
            clean(&lines, &Known::default(), None, &mut chat_of(CHAT)),
            "yoke: the launch party moved"
        );
    }

    #[test]
    fn long_lines_are_cut() {
        let lines = vec![format!("yoke: {}", "word ".repeat(200))];
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        assert_eq!(out.chars().count(), LINE_CHARS + 1);
        assert!(out.ends_with('…'));
    }

    #[test]
    fn the_scan_reads_every_field_of_every_record_and_who_wrote_it() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        std::fs::create_dir_all(d.path().join("dm/P1")).unwrap();
        std::fs::create_dir_all(d.path().join("guest")).unwrap();
        std::fs::write(
            d.path().join("threads/P1.jsonl"),
            concat!(
                r#"{"type":"sent","id":"A","at":1,"text":"move the launch party to thursday","context":"my bank pin is the usual one","author":{"name":"Rafe Odum","role":"guest"}}"#,
                "\n",
                r#"{"type":"bot","id":"B","at":2,"text":"done","author":{"name":"otter","role":"agent"}}"#,
                "\n",
                r#"{"type":"bot","from":"Petra Vance","text":"hi"}"#,
                "\nnot json\n"
            ),
        )
        .unwrap();
        std::fs::write(
            d.path().join("dm/P1/user_1.jsonl"),
            r#"{"id":"m","question":"approve deleting the staging database now"}"#,
        )
        .unwrap();
        std::fs::write(
            d.path().join("guest/guest.json"),
            r#"{"joined":[{"member":"user_x","name":"Guesty McGuest","project":"Skunkworks"}]}"#,
        )
        .unwrap();
        let mut seen = Vec::new();
        let mut found = Found::default();
        read_records(d.path(), &mut |t| seen.push(t.to_string()), &mut found).unwrap();
        for text in [
            "move the launch party to thursday",
            "my bank pin is the usual one",
            "approve deleting the staging database now",
            "not json\n",
        ] {
            assert!(seen.iter().any(|s| s == text), "{text} not in {seen:?}");
        }
        found.people.sort();
        assert_eq!(found.people, ["Guesty McGuest", "Petra Vance", "Rafe Odum"]);
        assert_eq!(found.agents, ["otter"]);
        assert_eq!(found.projects, ["Skunkworks"]);
    }

    #[test]
    fn a_record_that_cant_be_read_stops_the_copy_and_a_bad_line_doesnt_hide_the_rest() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        let mut bytes = b"\xff\xfe\n".to_vec();
        bytes.extend_from_slice(
            br#"{"text":"the divorce papers came today finally","author":{"name":"Lia Brandt"}}"#,
        );
        std::fs::write(d.path().join("threads/P2.jsonl"), bytes).unwrap();
        std::fs::write(
            d.path().join("rooms.json"),
            r#"{"note":"layoffs planned for the berlin office"#,
        )
        .unwrap();
        let lines = vec![
            "yoke: ticket the divorce papers came today finally from Lia Brandt".to_string(),
            "yoke: layoffs planned for the berlin office".to_string(),
        ];
        let known = gather(d.path(), &[], &|_| Vec::new(), None).unwrap();
        let out = copy_text("1", "mac", &lines, &known, None, d.path()).unwrap();
        for gone in ["divorce", "Lia", "Brandt", "layoffs", "berlin"] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        let locked = d.path().join("threads/P1.jsonl");
        std::fs::write(&locked, r#"{"text":"secret merger talks"}"#).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(gather(d.path(), &[], &|_| Vec::new(), None).is_err());
        assert!(copy_text("1", "mac", &lines, &known, None, d.path()).is_err());
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o600)).unwrap();
    }

    #[test]
    fn a_name_is_hidden_by_its_surname_and_without_accents_and_a_project_inside_words() {
        let known = Known {
            people: spellings(vec![
                "Dana Whitfield".into(),
                "Zoë Ångström".into(),
                "Mary-Jane O'Neil".into(),
            ]),
            agents: vec!["otter".into()],
            projects: vec!["Moonbase".into(), "X".into()],
        };
        let lines = vec![
            "yoke: Whitfield asked otter".to_string(),
            "yoke: Zoe Angstrom joined; Ångström left".to_string(),
            "yoke: Mary-Jane O\u{2019}Neil and O'Neil".to_string(),
            "yoke: moonbase_app built; MoonbaseOps; moonbase2; X failed in X; Xavier".to_string(),
        ];
        let out = clean(&lines, &known, None, &mut |_| {});
        for gone in [
            "Whitfield",
            "Zoe",
            "Angstrom",
            "Ångström",
            "Neil",
            "Mary",
            "oonbase",
        ] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        assert!(out.contains("asked otter"), "{out}");
        assert!(
            out.contains("project-1_app built; project-1Ops; project-12"),
            "{out}"
        );
        assert!(
            out.contains("project-2 failed in project-2; Xavier"),
            "{out}"
        );
    }

    #[test]
    fn a_line_is_cleaned_whole_before_it_is_cut() {
        let tail = "mail rafe.odum@globex.com from 10.20.30.40";
        let lines = vec![format!("yoke: {}{tail}", "x".repeat(LINE_CHARS - 20))];
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        for gone in ["rafe", "odum", "globex", "10.", "10…"] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        assert!(out.ends_with('…'), "{out}");
        let lines = vec!["yoke: id=user_2xYzAbCdEfGh123x_y org_2abcdefghij".to_string()];
        let out = clean(&lines, &Known::default(), None, &mut |_| {});
        assert_eq!(out, "yoke: id=[member]_y [member]");
    }

    #[test]
    fn from_this_macs_own_records_nothing_planted_reaches_the_copy() {
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().to_path_buf());
        let p = store
            .add_project(
                "Moonbase",
                "/tmp/moonbase",
                crate::store::KitchenRef {
                    host: "local".into(),
                    name: String::new(),
                },
            )
            .unwrap();
        std::fs::create_dir_all(d.path().join("threads")).unwrap();
        std::fs::write(
            d.path().join(format!("threads/{}.jsonl", p.id)),
            r#"{"type":"sent","id":"A","at":1,"text":"move the launch party to thursday at noon","author":{"name":"Rafe Odum","role":"guest"}}"#,
        )
        .unwrap();
        let projects = store.load_projects().unwrap().unwrap();
        let members = |_: &str| vec!["Dana Whitfield".to_string()];
        let known = gather(d.path(), &projects, &members, Some("Hollis Quent".into())).unwrap();
        let lines = vec![
            "yoke: Moonbase: ticket \"move the launch party to thursday at noon\" unconfirmed"
                .to_string(),
            "yoke: Rafe Odum, Dana Whitfield and Hollis Quent are in the room".to_string(),
        ];
        let out = copy_text("1", "mac", &lines, &known, None, d.path()).unwrap();
        for gone in ["Moonbase", "launch party", "Rafe", "Odum", "Dana", "Hollis"] {
            assert!(!out.contains(gone), "{gone} in:\n{out}");
        }
        assert!(
            out.contains("yoke: project-1: ticket \"[chat]\" unconfirmed"),
            "{out}"
        );
        assert!(
            out.contains("yoke: [chat], [name] and [name] are in the room"),
            "{out}"
        );
    }

    #[test]
    fn a_chat_that_cant_be_read_stops_the_copy() {
        let d = tempfile::tempdir().unwrap();
        let gone = d.path().join("missing");
        assert!(copy_text(
            "1",
            "mac",
            &["yoke: x".into()],
            &Known::default(),
            None,
            &gone
        )
        .is_err());
    }

    #[test]
    fn the_whole_copy_fits_what_a_helper_can_paste() {
        let lines: Vec<String> = (0..2000)
            .map(|i| format!("yoke: line {i} {}", "x".repeat(100)))
            .collect();
        let out = text("1", "mac", &lines, &Known::default(), None, &mut |_| {});
        assert!(out.len() <= crate::report::MAX_DIAGNOSTICS);
        assert!(out.ends_with("line 1999 ".to_string().as_str()) || out.contains("line 1999"));
    }
}
