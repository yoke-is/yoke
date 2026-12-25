//! The local JSONL is also the durable delivery queue. Copy complete lines
//! beyond the last acknowledged offset. A crash after upload but before the
//! checkpoint must neither duplicate a record nor overwrite a different one.
use super::*;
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

// A retry may include new events, and lines whose words were deleted since they were saved. Only
// advance across the prefix already saved.
fn acknowledged(batch: &[u8], saved: &[u8]) -> Result<u64> {
    let same = |now: &[u8]| {
        let lines = |b: &'_ [u8]| -> Vec<Vec<u8>> {
            b.split_inclusive(|&b| b == b'\n')
                .map(<[u8]>::to_vec)
                .collect()
        };
        let (was, now) = (lines(saved), lines(now));
        was.len() == now.len()
            && (was.iter().zip(&now))
                .all(|(w, n)| w == n || crate::chat::deleted::blanked_from(w, n))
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
            if inserted == 0 {
                let row = db
                    .query_one(
                        "SELECT events FROM yoke.chat WHERE project_id=$1 AND byte_offset=$2",
                        &[&id, &pos],
                    )
                    .map_err(pg::failure)?;
                let saved: Vec<u8> = row.try_get(0).map_err(pg::failure)?;
                return acknowledged(batch, &saved);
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
            // A generic 200 could be a sign-in page. Check the stored bytes.
            let reply = success(dav(dir, c, "GET", &file)?.call(), DAV)?;
            if reply.status() != 200 {
                return Err(refused(DAV));
            }
            let mut saved = Vec::new();
            reply
                .into_reader()
                .take(batch.len() as u64 + 1)
                .read_to_end(&mut saved)?;
            return acknowledged(batch, &saved);
        }
    }
    Ok(batch.len() as u64)
}

pub(crate) fn archive(store: &Store, id: &str, stopped: &dyn Fn() -> bool) -> Result<()> {
    let provider = store.storage(id)?.chat;
    if provider == Chat::Jsonl || stopped() {
        return Ok(());
    }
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
            String::from_utf8_lossy(&thread)
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect()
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
    let n = put(dir, &c, provider, id, offset, &shared)?;
    crate::store::write_json(&checkpoint, &(offset + local_bytes(&lines, n)))?;
    Ok(())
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
