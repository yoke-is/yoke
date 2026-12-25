//! The local JSONL is also the durable delivery queue. Copy complete lines
//! beyond the last acknowledged offset. A crash after upload but before the
//! checkpoint must neither duplicate a record nor overwrite a different one.
use super::*;
use crate::help_tickets::cleaned;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::{Read, Seek, SeekFrom};

const DAV: &str = "Check the WebDAV folder, username and app password.";
const CONFLICT: &str = "The chat archive differs from this Mac’s log. Check both copies.";

fn dav(dir: &Path, c: &Credentials, method: &str, file: &str) -> Result<ureq::Request> {
    let url = format!("{}/{}", c.archive.trim_end_matches('/'), file);
    let auth = STANDARD.encode(format!("{}:{}", c.username, c.password));
    Ok(http(dir)?
        .request(method, &url)
        .set("Authorization", &format!("Basic {auth}")))
}

pub(super) fn check_folder(dir: &Path, c: &Credentials) -> Result<()> {
    let reply = success(dav(dir, c, "PROPFIND", "")?.set("Depth", "0").call(), DAV)?;
    if reply.status() != 207 {
        return Err(refused(DAV));
    }
    let mut xml = String::new();
    reply
        .into_reader()
        .take(256 * 1024)
        .read_to_string(&mut xml)
        .map_err(|_| refused(DAV))?;
    let collection = regex::Regex::new(r"<(?:[A-Za-z0-9_.-]+:)?collection[\s/>]").unwrap();
    if !collection.is_match(&xml) {
        return Err(refused(DAV));
    }
    Ok(())
}

/// Whether `saved`, a line of the archive without its ticket links, is the log's line `now`, which
/// may have lost its words since: its message was deleted.
fn same_line(saved: &[u8], now: &[u8]) -> bool {
    saved == now || crate::chat::deleted::blanked_from(saved, now)
}

// A retry may include new events. Only advance across the prefix already saved, which may still
// hold a ticket link that `batch` doesn't, or words deleted since.
fn acknowledged(batch: &[u8], saved: &[u8]) -> Result<u64> {
    let same = |now: &[u8]| {
        let clean = cleaned(saved);
        let lines = |b| <[u8]>::split_inclusive(b, |b| *b == b'\n');
        lines(&clean).count() == lines(now).count()
            && lines(&clean).zip(lines(now)).all(|(w, n)| same_line(w, n))
    };
    if !saved.ends_with(b"\n") || !batch.get(..saved.len()).is_some_and(same) {
        return Err(refused(CONFLICT));
    }
    Ok(saved.len() as u64)
}

fn put(
    dir: &Path,
    c: &Credentials,
    provider: Chat,
    id: &str,
    offset: u64,
    batch: &[u8],
) -> Result<u64> {
    match provider {
        Chat::Jsonl => unreachable!(),
        Chat::Postgres => {
            let mut db = pg::connect(dir, c)?;
            let pos = i64::try_from(offset).map_err(|_| refused(CONFLICT))?;
            running(dir)?;
            let inserted = db
                .execute(
                    "INSERT INTO yoke.chat(project_id,byte_offset,events)
                 VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
                    &[&id, &pos, &batch],
                )
                .map_err(pg::failure)?;
            if inserted == 1 {
                return Ok(batch.len() as u64);
            }
        }
        Chat::WebDav => {
            let file = format!("{id}-{offset:020}.jsonl");
            let response = dav(dir, c, "PUT", &file)?
                .set("If-None-Match", "*")
                .set("Content-Type", "application/x-ndjson")
                .send_bytes(batch);
            match response {
                Ok(reply) if matches!(reply.status(), 201 | 204) => return Ok(batch.len() as u64),
                Ok(reply) if reply.status() == 200 => {}
                Err(ureq::Error::Status(412, _)) => {}
                _ => return Err(refused(DAV)),
            }
            // A generic 200 could be a sign-in page: the stored bytes say.
        }
    }
    let (events, version) = saved(dir, c, provider, id, offset, batch.len() as u64)?
        .ok_or_else(|| refused(CONFLICT))?;
    let n = acknowledged(batch, &events)?;
    let clean = cleaned(&events);
    if clean != events {
        replace(dir, c, provider, id, offset, (&events, &version), &clean)?;
    }
    Ok(n)
}

/// How much of an archive has been looked through for the ticket links an earlier Yoke copied there:
/// up to `at`, of the `to` bytes there before Yoke took them out of what it copies.
#[derive(Serialize, Deserialize)]
struct Looked {
    at: u64,
    to: u64,
}

/// The most batches one poll looks through.
const LOOKS: usize = 10;

/// The saved batch at `offset`, at most `most` bytes long, and its version for `replace`. None when
/// the archive has none there.
fn saved(
    dir: &Path,
    c: &Credentials,
    provider: Chat,
    id: &str,
    offset: u64,
    most: u64,
) -> Result<Option<(Vec<u8>, String)>> {
    if provider == Chat::Postgres {
        let pos = i64::try_from(offset).map_err(|_| refused(CONFLICT))?;
        let row = pg::connect(dir, c)?
            .query_opt(
                "SELECT events FROM yoke.chat WHERE project_id=$1 AND byte_offset=$2",
                &[&id, &pos],
            )
            .map_err(pg::failure)?;
        let events = row.map(|r| r.try_get(0)).transpose().map_err(pg::failure)?;
        return Ok(events.map(|e| (e, String::new())));
    }
    let file = format!("{id}-{offset:020}.jsonl");
    let reply = match dav(dir, c, "GET", &file)?.call() {
        Err(ureq::Error::Status(404, _)) => return Ok(None),
        reply => success(reply, DAV)?,
    };
    if reply.status() != 200 {
        return Err(refused(DAV));
    }
    // A weak tag never matches in If-Match.
    let version = reply.header("ETag").filter(|t| t.starts_with('"'));
    let version = version.unwrap_or("*").to_string();
    let mut events = Vec::new();
    reply
        .into_reader()
        .take(most + 1)
        .read_to_end(&mut events)?;
    Ok(Some((events, version)))
}

/// Put `new` in place of `old`, the batch `saved` read at `offset`, unless it has changed since.
fn replace(
    dir: &Path,
    c: &Credentials,
    provider: Chat,
    id: &str,
    offset: u64,
    (old, version): (&[u8], &str),
    new: &[u8],
) -> Result<()> {
    if provider == Chat::Postgres {
        let pos = i64::try_from(offset).map_err(|_| refused(CONFLICT))?;
        let changed = pg::connect(dir, c)?
            .execute(
                "UPDATE yoke.chat SET events=$3
                 WHERE project_id=$1 AND byte_offset=$2 AND events=$4",
                &[&id, &pos, &new, &old],
            )
            .map_err(pg::failure)?;
        return if changed == 1 {
            Ok(())
        } else {
            Err(refused(CONFLICT))
        };
    }
    let file = format!("{id}-{offset:020}.jsonl");
    let put = dav(dir, c, "PUT", &file)?
        .set("If-Match", version)
        .set("Content-Type", "application/x-ndjson")
        .send_bytes(new);
    success(put, DAV)?;
    // A generic 200 could be a sign-in page. Check the stored bytes.
    let now = saved(dir, c, provider, id, offset, new.len() as u64)?;
    if now.is_none_or(|(events, _)| events != new) {
        return Err(refused(DAV));
    }
    Ok(())
}

/// Take the ticket links out of the batches archived before Yoke kept them out, a few each poll.
fn clean_archived(
    store: &Store,
    id: &str,
    provider: Chat,
    log: &Path,
    file: &Path,
    mut looked: Looked,
    stopped: &dyn Fn() -> bool,
) -> Result<()> {
    if looked.at >= looked.to {
        return Ok(());
    }
    let dir = store.dir();
    let c = credentials(dir, id)?;
    let log = std::fs::read(log)?;
    let left = usize::try_from(looked.at)
        .ok()
        .zip(usize::try_from(looked.to).ok());
    let left = left.and_then(|(at, to)| log.get(at..to));
    let left = left.ok_or_else(|| refused(CONFLICT))?;
    let events = thread_events(&log);
    let lines = shareable_lines(left, &crate::chat::private_ids(&events));
    let mut lines = lines.as_slice();
    for _ in 0..LOOKS {
        if looked.at >= looked.to || stopped() || store.storage(id)?.chat != provider {
            break;
        }
        let left = looked.to - looked.at;
        let Some((events, version)) = saved(dir, &c, provider, id, looked.at, left)? else {
            // Nothing is saved for a batch of only host-only lines. The next batch can start after
            // any of them.
            if let [(line, false), rest @ ..] = lines {
                looked.at += line.len() as u64;
                lines = rest;
                crate::store::write_json(file, &looked)?;
                continue;
            }
            // Only a batch's lines say where the next one starts.
            crate::applog::write(&format!(
                "{id}'s chat archive has no batch at {}, so ticket links after it weren't looked for",
                looked.at
            ));
            looked.at = looked.to;
            crate::store::write_json(file, &looked)?;
            break;
        };
        let clean = cleaned(&events);
        // An earlier Yoke saved the host-only lines too. A sign-in page or another project's batch
        // matches neither way.
        let n = saved_lines(lines, &clean, true)
            .or_else(|| saved_lines(lines, &clean, false))
            .ok_or_else(|| refused(CONFLICT))?;
        if clean != events {
            if stopped() {
                break;
            }
            replace(
                dir,
                &c,
                provider,
                id,
                looked.at,
                (&events, &version),
                &clean,
            )?;
            crate::applog::write(&format!(
                "Took ticket links out of {id}'s chat archive at {}",
                looked.at
            ));
        }
        let (batch, rest) = lines.split_at(n);
        looked.at += batch.iter().map(|(line, _)| line.len() as u64).sum::<u64>();
        lines = rest;
        crate::store::write_json(file, &looked)?;
    }
    Ok(())
}

/// Copy what the log holds past the checkpoint, then look for ticket links in what an earlier Yoke
/// copied.
pub(crate) fn archive(store: &Store, id: &str, stopped: &dyn Fn() -> bool) -> Result<()> {
    let provider = store.storage(id)?.chat;
    if provider == Chat::Jsonl || stopped() {
        return Ok(());
    }
    let dir = store.dir().join("chat-archive");
    let file = dir.join(format!("{id}.ticket-links.json"));
    let looked = match crate::store::read_json(&file)? {
        Some(looked) => looked,
        None => {
            let to = crate::store::read_json(&dir.join(format!("{id}.json")))?.unwrap_or_default();
            let looked = Looked { at: 0, to };
            crate::store::write_json(&file, &looked)?;
            looked
        }
    };
    copy(store, id, provider, stopped)?;
    let log = store.dir().join("threads").join(format!("{id}.jsonl"));
    clean_archived(store, id, provider, &log, &file, looked, stopped)
}

fn copy(store: &Store, id: &str, provider: Chat, stopped: &dyn Fn() -> bool) -> Result<()> {
    let dir = store.dir();
    let checkpoint = dir.join("chat-archive").join(format!("{id}.json"));
    let offset = crate::store::read_json::<u64>(&checkpoint)?.unwrap_or_default();
    let mut f = match std::fs::File::open(dir.join("threads").join(format!("{id}.jsonl"))) {
        Ok(f) => f,
        Err(e) if offset == 0 && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    let end = f.metadata()?.len();
    if end == offset {
        return Ok(());
    }
    if end < offset {
        return Err(refused(CONFLICT));
    }
    f.seek(SeekFrom::Start(offset))?;
    let mut batch = Vec::new();
    let mut lines = std::io::BufReader::new(f.take(end - offset));
    while batch.len() < 1024 * 1024 {
        let start = batch.len();
        if std::io::BufRead::read_until(&mut lines, b'\n', &mut batch)? == 0
            || !batch.ends_with(b"\n")
        {
            batch.truncate(start);
            break;
        }
    }
    if batch.is_empty() || stopped() {
        return Ok(());
    }
    // The host's iMessages, and the answers to them, stay on this Mac (`chat::host_only`). Which
    // messages those are is read from the whole thread only when the batch holds a line
    // about one.
    let about = |e: crate::chat::Event| crate::chat::about_message(&e).is_some();
    let events: Vec<crate::chat::Event> =
        if (batch.split(|b| *b == b'\n')).any(|l| serde_json::from_slice(l).is_ok_and(about)) {
            let thread = std::fs::read(dir.join("threads").join(format!("{id}.jsonl")))?;
            thread_events(&thread)
        } else {
            Vec::new()
        };
    let lines = shareable_lines(&batch, &crate::chat::private_ids(&events));
    let shared: Vec<u8> = (lines.iter())
        .filter(|(_, keep)| *keep)
        .flat_map(|(line, _)| line.iter().copied())
        .collect();
    if shared.is_empty() {
        crate::store::write_json(&checkpoint, &(offset + batch.len() as u64))?;
        return Ok(());
    }
    let c = credentials(dir, id)?;
    if stopped() || store.storage(id)?.chat != provider {
        return Ok(());
    }
    let n = put(dir, &c, provider, id, offset, &cleaned(&shared))?;
    crate::store::write_json(&checkpoint, &(offset + local_bytes(&lines, n)))?;
    Ok(())
}

fn thread_events(thread: &[u8]) -> Vec<crate::chat::Event> {
    String::from_utf8_lossy(thread)
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

/// Each whole line of `batch`, and whether it may leave this Mac: not when it is host-only. One
/// this version can't read goes as before, unless it holds an iMessage mark.
fn shareable_lines<'a>(
    batch: &'a [u8],
    private: &std::collections::HashSet<&str>,
) -> Vec<(&'a [u8], bool)> {
    let mark = crate::chat::IMESSAGE_MARK.as_bytes();
    batch
        .split_inclusive(|b| *b == b'\n')
        .map(|line| {
            let keep = match serde_json::from_slice::<crate::chat::Event>(line) {
                Ok(e) => !crate::chat::host_only(&e, private),
                Err(_) => !line.windows(mark.len()).any(|w| w == mark),
            };
            (line, keep)
        })
        .collect()
}

/// How far the local log is copied once `shared` bytes of the kept lines were acknowledged: every
/// line up to the first kept one not yet acknowledged, the left-out lines among them included.
fn local_bytes(lines: &[(&[u8], bool)], shared: u64) -> u64 {
    let (mut sent, mut local) = (0u64, 0u64);
    for (line, keep) in lines {
        let len = line.len() as u64;
        if *keep {
            if sent + len > shared {
                break;
            }
            sent += len;
        }
        local += len;
    }
    local
}

/// How many of `lines` the cleaned batch `clean` was saved from, up to the last one it holds: every
/// line when `whole`, else only the kept ones. None when it wasn't saved from them.
fn saved_lines(lines: &[(&[u8], bool)], clean: &[u8], whole: bool) -> Option<usize> {
    let mut left = clean;
    for (n, (line, keep)) in lines.iter().enumerate() {
        if whole || *keep {
            let (saved, rest) = left.split_at_checked(line.len())?;
            if !same_line(saved, &cleaned(line)) {
                return None;
            }
            left = rest;
            if left.is_empty() {
                return Some(n + 1);
            }
        }
    }
    None
}

#[test]
fn a_partial_acknowledgement_counts_only_the_lines_it_covers() {
    let lines: Vec<(&[u8], bool)> = vec![
        (b"aa\n", true),
        (b"pp\n", false),
        (b"bb\n", true),
        (b"qq\n", false),
    ];
    assert_eq!(local_bytes(&lines, 0), 0);
    assert_eq!(
        local_bytes(&lines, 3),
        6,
        "the left-out line after the first counts too"
    );
    assert_eq!(
        local_bytes(&lines, 5),
        6,
        "half a kept line counts for nothing"
    );
    assert_eq!(local_bytes(&lines, 6), 12);
}

#[test]
fn retries_only_acknowledge_a_matching_whole_prefix() {
    assert_eq!(acknowledged(b"a\nb\n", b"a\n").unwrap(), 2);
    assert!(acknowledged(b"a\nb\n", b"a").is_err());
    assert!(acknowledged(b"a\nb\n", b"c\n").is_err());
    // A message deleted after it was saved is the same line without its words.
    let was = b"{\"id\":\"m\",\"text\":\"secret\"}\n{\"id\":\"n\"}\n";
    let now = b"{\"id\":\"m\",\"text\":\"\"}      \n{\"id\":\"n\"}\n";
    assert_eq!(acknowledged(now, was).unwrap(), was.len() as u64);
    let other = b"{\"id\":\"o\",\"text\":\"\"}      \n{\"id\":\"n\"}\n";
    assert!(acknowledged(other, was).is_err());
}
