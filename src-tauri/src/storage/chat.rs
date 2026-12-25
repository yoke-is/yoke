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

// A retry may include new events. Only advance across the prefix already saved, whose ticket links
// may have been taken out of this Mac's log since.
fn acknowledged(batch: &[u8], saved: &[u8]) -> Result<u64> {
    let same =
        || batch.starts_with(saved) || batch.starts_with(&crate::help_tickets::cleaned(saved));
    if !saved.ends_with(b"\n") || !same() {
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
    let c = credentials(dir, id)?;
    if stopped() || store.storage(id)?.chat != provider {
        return Ok(());
    }
    let n = put(dir, &c, provider, id, offset, &batch)?;
    crate::store::write_json(&checkpoint, &(offset + n))?;
    Ok(())
}

#[test]
fn retries_only_acknowledge_a_matching_whole_prefix() {
    assert_eq!(acknowledged(b"a\nb\n", b"a\n").unwrap(), 2);
    assert!(acknowledged(b"a\nb\n", b"a").is_err());
    assert!(acknowledged(b"a\nb\n", b"c\n").is_err());
}

#[test]
fn a_batch_saved_before_its_ticket_link_was_taken_out_is_still_acknowledged() {
    let row = |text: &str| {
        format!(
            r#"{{"type":"bot","id":"m1","at":1,"alias":"help","role":"bot","from":"Help","text":"{text}"}}"#
        )
    };
    let link = "https://yoke.is/support/t/#0123456789abcdef";
    let old = row(&format!("Your ticket is at {link}."));
    let d = tempfile::tempdir().unwrap();
    let thread = d.path().join("threads/p.jsonl");
    std::fs::create_dir_all(d.path().join("threads")).unwrap();
    std::fs::write(&thread, format!("{old}\n{}\n", row("Next"))).unwrap();
    crate::help_tickets::clean_threads(d.path());
    let batch = std::fs::read(&thread).unwrap();
    assert!(!String::from_utf8_lossy(&batch).contains(link));
    let saved = format!("{old}\n");
    let through = acknowledged(&batch, saved.as_bytes()).unwrap();
    assert_eq!(through, saved.len() as u64);
    // Any other difference is still a conflict.
    let other = saved.replace("Your ticket", "Her ticket!");
    assert!(acknowledged(&batch, other.as_bytes()).is_err());
}
