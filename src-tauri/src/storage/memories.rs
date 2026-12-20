//! Keep the same plain text (including priority and attribution) as bd remember.
use super::*;
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, io::Write};

type Entries = BTreeMap<String, String>;
const STACK: &str = "MemoryStack couldn’t complete the request. Check the API address, key and access to these memories.";

fn markdown(dir: &Path, id: &str) -> std::path::PathBuf {
    dir.join("saved-memories").join(id)
}

pub(crate) fn read_memories(store: &Store, id: &str) -> Result<Option<Entries>> {
    let dir = store.dir();
    let mut items = Entries::new();
    match store.storage(id)?.memories {
        Memories::Beads => return Ok(None),
        Memories::Markdown => {
            let path = markdown(dir, id);
            if path.try_exists()? {
                for file in fs::read_dir(path)? {
                    let file = file?;
                    if file.file_type()?.is_file() {
                        if let Some(key) = file
                            .file_name()
                            .to_str()
                            .and_then(|s| s.strip_suffix(".md"))
                            .filter(|k| crate::beads::is_memory_key(k))
                        {
                            items.insert(key.into(), fs::read_to_string(file.path())?);
                        }
                    }
                }
            }
        }
        Memories::Postgres => {
            let mut db = pg::connect(dir, &credentials(dir, id)?)?;
            for row in db
                .query(
                    "SELECT key,body FROM yoke.memories WHERE project_id=$1",
                    &[&id],
                )
                .map_err(pg::failure)?
            {
                items.insert(
                    row.try_get(0).map_err(pg::failure)?,
                    row.try_get(1).map_err(pg::failure)?,
                );
            }
        }
        Memories::MemoryCloud => {
            for (key, (_, body)) in cloud::list(dir, id, &credentials(dir, id)?)? {
                items.insert(key, body);
            }
        }
        Memories::MemoryStack => {
            for (key, (_, body)) in list_stack(dir, id, &credentials(dir, id)?)? {
                items.insert(key, body);
            }
        }
    }
    Ok(Some(items))
}

pub(crate) fn save_memory(
    store: &Store,
    id: &str,
    key: &str,
    body: &str,
    restore: bool,
) -> Result<bool> {
    let dir = store.dir();
    let conflict = || refused("This memory was saved again. Edit it instead.");
    match store.storage(id)?.memories {
        Memories::Beads => return Ok(false),
        Memories::Markdown => {
            let folder = markdown(dir, id);
            fs::create_dir_all(&folder)?;
            let file = folder.join(format!("{key}.md"));
            let mut temp = tempfile::NamedTempFile::new_in(folder)?;
            temp.write_all(body.as_bytes())?;
            if restore {
                temp.persist_noclobber(file).map_err(|e| e.error)?;
            } else {
                temp.persist(file).map_err(|e| e.error)?;
            }
        }
        Memories::Postgres => {
            let mut db = pg::connect(dir, &credentials(dir, id)?)?;
            if db
                .execute(
                    "INSERT INTO yoke.memories (project_id,key,body) VALUES ($1,$2,$3)
                 ON CONFLICT (project_id,key) DO UPDATE SET body=excluded.body WHERE NOT $4",
                    &[&id, &key, &body, &restore],
                )
                .map_err(pg::failure)?
                == 0
            {
                return Err(conflict());
            }
        }
        Memories::MemoryCloud => {
            cloud::write(dir, id, &credentials(dir, id)?, key, Some(body), restore)?
        }
        Memories::MemoryStack => {
            let c = credentials(dir, id)?;
            let metadata = json!({"yoke_project":id,"yoke_key":key});
            if let Some((uid, _)) = list_stack(dir, id, &c)?.get(key) {
                if restore {
                    return Err(conflict());
                }
                stack_write(
                    stack(dir, &c, "PATCH", &format!("/{uid}"))?
                        .send_json(json!({"content":body,"metadata":metadata})),
                    false,
                )?;
            } else {
                let payload =
                    json!({"user_id":id,"memories":[{"content":body,"metadata":metadata}]});
                stack_write(stack(dir, &c, "POST", "/import")?.send_json(payload), true)?;
            }
        }
    }
    Ok(true)
}

pub(crate) fn delete_memory(store: &Store, id: &str, key: &str) -> Result<bool> {
    let dir = store.dir();
    match store.storage(id)?.memories {
        Memories::Beads => return Ok(false),
        Memories::Markdown => fs::remove_file(markdown(dir, id).join(format!("{key}.md")))?,
        Memories::Postgres => {
            let mut db = pg::connect(dir, &credentials(dir, id)?)?;
            if db
                .execute(
                    "DELETE FROM yoke.memories WHERE project_id=$1 AND key=$2",
                    &[&id, &key],
                )
                .map_err(pg::failure)?
                == 0
            {
                return Err(refused(
                    "That memory no longer exists. Refresh and try again.",
                ));
            }
        }
        Memories::MemoryCloud => cloud::write(dir, id, &credentials(dir, id)?, key, None, false)?,
        Memories::MemoryStack => {
            let c = credentials(dir, id)?;
            let entries = list_stack(dir, id, &c)?;
            let (uid, _) = entries.get(key).ok_or_else(|| refused(STACK))?;
            stack_write(stack(dir, &c, "DELETE", &format!("/{uid}"))?.call(), false)?;
        }
    }
    Ok(true)
}

fn stack(dir: &Path, c: &Credentials, method: &str, path: &str) -> Result<ureq::Request> {
    Ok(http(dir)?
        .request(
            method,
            &format!("{}/memories{path}", c.endpoint.trim_end_matches('/')),
        )
        .set("Authorization", &format!("Bearer {}", c.memorystack)))
}

fn stack_write(
    response: std::result::Result<ureq::Response, ureq::Error>,
    import: bool,
) -> Result<()> {
    let reply: Value = success(response, STACK)?
        .into_json()
        .map_err(|_| refused(STACK))?;
    if reply["success"] != true || (import && (reply["imported"] != 1 || reply["failed"] != 0)) {
        return Err(refused(STACK));
    }
    Ok(())
}

pub(super) fn list_stack(
    dir: &Path,
    id: &str,
    c: &Credentials,
) -> Result<BTreeMap<String, (String, String)>> {
    let mut entries = BTreeMap::new();
    let mut cursor = String::new();
    let mut seen = std::collections::HashSet::new();
    loop {
        let mut req = stack(dir, c, "GET", "")?
            .query("user_id", id)
            .query("limit", "100");
        if !cursor.is_empty() {
            req = req.query("cursor", &cursor)
        }
        let page: Value = success(req.call(), STACK)?
            .into_json()
            .map_err(|_| refused(STACK))?;
        if page["success"] != true {
            return Err(refused(STACK));
        }
        for row in page["results"].as_array().ok_or_else(|| refused(STACK))? {
            if row["metadata"]["yoke_project"] != id
                || row["end_user_id"].as_str().is_some_and(|u| u != id)
            {
                continue;
            }
            let key = row["metadata"]["yoke_key"]
                .as_str()
                .filter(|k| crate::beads::is_memory_key(k))
                .ok_or_else(|| refused(STACK))?;
            let uid = row["id"]
                .as_str()
                .filter(|s| {
                    !s.is_empty()
                        && s.chars()
                            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
                })
                .ok_or_else(|| refused(STACK))?;
            let body = row["content"].as_str().ok_or_else(|| refused(STACK))?;
            if entries
                .insert(key.into(), (uid.into(), body.into()))
                .is_some()
            {
                return Err(refused("Two MemoryStack entries have the same key. Resolve the duplicate before editing."));
            }
        }
        let Some(next) = page["next_cursor"].as_str().filter(|s| !s.is_empty()) else {
            break;
        };
        if !seen.insert(next.to_string()) {
            return Err(refused(STACK));
        }
        cursor = next.into();
    }
    Ok(entries)
}
