//! Hosted Memory Stack (memory-stack.com), separate from self-hosted /api/v1.
//! Only explicit saves enter the provider. Never send chat history here.
use super::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;

type Nodes = BTreeMap<String, (String, String)>;
const ERROR: &str =
    "Memory Stack couldn’t confirm the operation. Check the API key and project access.";
const ROOT: &str = "https://memory-stack.com/api/memory";
pub(super) fn validate(c: &Credentials) -> Result<()> {
    if c.memorycloud.trim().is_empty() || c.memorycloud.chars().any(char::is_control) {
        return Err(refused(ERROR));
    }
    Ok(())
}

fn request(dir: &Path, c: &Credentials, method: &str, suffix: &str) -> Result<ureq::Request> {
    validate(c)?;
    Ok(http(dir)?
        .request(method, &format!("{ROOT}{suffix}"))
        .set("X-API-Key", c.memorycloud.trim()))
}

fn parse(rows: &[Value], project: &str, out: &mut Nodes) -> Result<()> {
    for row in rows {
        if row["project"]
            .as_str()
            .or_else(|| row["workspace"].as_str())
            != Some(project)
        {
            continue;
        }
        let Some((header, body)) = row["content"].as_str().and_then(|s| s.split_once('\n')) else {
            continue;
        };
        let Some(key) = header
            .strip_prefix("Yoke · ")
            .filter(|s| crate::beads::is_memory_key(s))
        else {
            continue;
        };
        let uid = match &row["id"] {
            Value::String(s)
                if !s.is_empty()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') =>
            {
                s.clone()
            }
            Value::Number(n) if n.is_u64() => n.to_string(),
            _ => return Err(refused(ERROR)),
        };
        if out.insert(key.into(), (uid, body.into())).is_some() {
            return Err(refused(
                "Resolve duplicate Yoke keys in Memory Stack before editing.",
            ));
        }
    }
    Ok(())
}

pub(super) fn list(dir: &Path, id: &str, c: &Credentials) -> Result<Nodes> {
    let mut out = Nodes::new();
    let project = format!("yoke-{id}");
    let mut offset = 0;
    loop {
        let res = request(dir, c, "GET", "")?
            .query("project", &project)
            .query("limit", "50")
            .query("offset", &offset.to_string())
            .call();
        let reply: Value = success(res, ERROR)?
            .into_json()
            .map_err(|_| refused(ERROR))?;
        let rows = reply
            .as_array()
            .or_else(|| reply["memories"].as_array())
            .ok_or_else(|| refused(ERROR))?;
        parse(rows, &project, &mut out)?;
        offset += rows.len();
        if rows.len() < 50 {
            return Ok(out);
        }
        if offset >= 10000 {
            return Err(refused("Memory Stack returned too many entries to verify."));
        }
    }
}
// Saved and restored local records can contain a Yoke attribution trailer.
// A hosted record only carries the key, priority and memory text.
fn hosted_body(body: &str) -> &str {
    crate::said::split(body).0
}

#[test]
fn hosted_payload_excludes_local_authorship() {
    let credit = crate::said::Said {
        by: "Dana".into(),
        at: 60000,
        message: Some("m1".into()),
    };
    let body = format!("[P2] Exact text{}", credit.trailer());
    assert_eq!(hosted_body(&body), "[P2] Exact text");
    assert_eq!(hosted_body("ordinary (words)"), "ordinary (words)");
}

pub(super) fn write(
    dir: &Path,
    id: &str,
    c: &Credentials,
    key: &str,
    body: Option<&str>,
    restore: bool,
) -> Result<()> {
    let entries = list(dir, id, c)?;
    let existing = entries.get(key);
    if existing.is_some() && restore {
        return Err(refused("This memory was saved again. Edit it instead."));
    }
    let body = body.map(hosted_body);
    let content = body.map(|value| format!("Yoke · {key}\n{value}"));
    let response=match (existing,content) {
        (Some((uid,_)),None)=>request(dir,c,"DELETE",&format!("/{uid}"))?.call(),
        (None,None)=>return Err(refused("That memory no longer exists.")),
        (Some((uid,_)),Some(text))=>request(dir,c,"PATCH",&format!("/{uid}"))?.send_json(json!({"content":text})),
        (None,Some(text))=>request(dir,c,"POST","")?.send_json(json!({"project":format!("yoke-{id}"),"type":"insight","content":text,"source":"manual"})),
    };
    success(response, ERROR)?;
    let verify = list(dir, id, c)?;
    if verify.get(key).map(|(_, v)| v.trim()) != body.map(str::trim) {
        return Err(refused(ERROR));
    }
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct MemoryChoice {
    pub provider: Memories,
    #[serde(default)]
    memorycloud: String,
    #[serde(default)]
    endpoint: String,
    #[serde(default)]
    memorystack: String,
}
pub(crate) fn change_memory(store: &Store, id: &str, choice: MemoryChoice) -> Result<()> {
    let to = choice.provider;
    let local = |m| matches!(m, Memories::Beads | Memories::Markdown);
    let before = store.storage(id)?.memories;
    // Hosted re-keys and Postgres stay out until they have their own flow.
    let allowed = match before {
        Memories::Beads | Memories::Markdown => {
            local(to) || matches!(to, Memories::MemoryCloud | Memories::MemoryStack)
        }
        Memories::MemoryCloud => local(to),
        Memories::MemoryStack => local(to) || to == Memories::MemoryStack,
        Memories::Postgres => false,
    };
    if !allowed {
        return Err(refused(
            "This project already has a remote memory provider.",
        ));
    }
    let new = Credentials {
        memorycloud: choice.memorycloud,
        endpoint: choice.endpoint,
        memorystack: choice.memorystack,
        ..Default::default()
    };
    if to == Memories::MemoryCloud {
        list(store.dir(), id, &new)?;
    }
    if to == Memories::MemoryStack {
        // Validate before any network call, then prove the new credentials
        // can list this project's memories before anything is saved.
        validate_stack(&new)?;
        memories::list_stack(store.dir(), id, &new)?;
    }
    store.change_storage(
        id,
        |old| {
            if old.memories != before {
                return Err(refused("Memory storage changed. Reopen the project."));
            }
            Ok(Plan {
                memories: to,
                ..old
            })
        },
        |old, save| {
            if local(before) && local(to) {
                return Ok(save()?);
            }
            tracker::replace_credentials(
                store,
                id,
                old,
                Plan {
                    memories: to,
                    ..old
                }
                .remote(),
                save,
                |c| {
                    c.memorycloud.clear();
                    c.endpoint.clear();
                    c.memorystack.clear();
                    match to {
                        Memories::MemoryCloud => c.memorycloud = new.memorycloud,
                        Memories::MemoryStack => {
                            c.endpoint = new.endpoint;
                            c.memorystack = new.memorystack;
                        }
                        _ => {}
                    }
                },
            )
        },
        before == Memories::MemoryStack && to == Memories::MemoryStack,
    )
}

#[test]
fn only_own_keyed_memory_stack_entries_are_editable() {
    let row = json!({"project":"yoke-one","id":"uid","content":"Yoke · facts\nhello"});
    let mut other = row.clone();
    other["project"] = json!("yoke-two");
    let untagged = json!({"project":"yoke-one","id":10,"content":"other"});
    let mut items = Nodes::new();
    parse(&[row.clone(), other, untagged], "yoke-one", &mut items).unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items["facts"].1, "hello");
    assert!(parse(&[row], "yoke-one", &mut items).is_err());
}
