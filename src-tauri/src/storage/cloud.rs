//! MemoryCloud Community. A host supplies a private graph. Only nodes tagged
//! with this exact Yoke project and a valid key are eligible for writes.
use super::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;

type Nodes = BTreeMap<String, (String, String)>;
const ERROR: &str = "Check the MemoryCloud API address, graph ID and read/write access.";
fn segment(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
pub(super) fn validate(c: &Credentials) -> Result<()> {
    if !secure_url(&c.cloud_url) || !segment(&c.graph) || c.memorycloud.trim().is_empty() {
        return Err(refused(ERROR));
    }
    Ok(())
}
fn request(dir: &Path, c: &Credentials, method: &str, suffix: &str) -> Result<ureq::Request> {
    validate(c)?;
    let root = c.cloud_url.trim_end_matches('/');
    let addr = format!("{root}/memory-graphs/{}{suffix}", c.graph);
    Ok(http(dir)?
        .request(method, &addr)
        .set("Authorization", &format!("Bearer {}", c.memorycloud.trim())))
}
fn parse(graph: &Value, id: &str, expected: &str) -> Result<Nodes> {
    if graph["graph"]["id"] != expected {
        return Err(refused(ERROR));
    }
    let mut entries = Nodes::new();
    for row in graph["nodes"].as_array().ok_or_else(|| refused(ERROR))? {
        let meta = &row["content"];
        if row["graph_id"] != expected || row["status"] != "active" || meta["yoke_project"] != id {
            continue;
        }
        let Some(key) = meta["yoke_key"]
            .as_str()
            .filter(|k| crate::beads::is_memory_key(k))
        else {
            continue;
        };
        let node = row["id"]
            .as_str()
            .filter(|s| segment(s))
            .ok_or_else(|| refused(ERROR))?;
        let body = row["content_md"].as_str().ok_or_else(|| refused(ERROR))?;
        if entries
            .insert(key.into(), (node.into(), body.into()))
            .is_some()
        {
            return Err(refused(
                "Resolve duplicate saved keys in this MemoryCloud graph first.",
            ));
        }
    }
    Ok(entries)
}
pub(super) fn list(dir: &Path, id: &str, c: &Credentials) -> Result<Nodes> {
    let value = success(request(dir, c, "GET", "")?.call(), ERROR)?
        .into_json()
        .map_err(|_| refused(ERROR))?;
    parse(&value, id, &c.graph)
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
    if restore && existing.is_some() {
        return Err(refused("This memory was saved again. Edit it instead."));
    }
    let response = match (existing, body) {
        (Some((node, _)), None) => request(dir, c, "POST", &format!("/nodes/{node}/archive"))?
            .send_json(json!({"reason":"Forgotten in Yoke"})),
        (None, None) => return Err(refused("This memory no longer exists.")),
        (Some((node, _)), Some(text)) => request(dir, c, "PATCH", &format!("/nodes/{node}"))?
            .send_json(json!({"content_md":text})),
        (None, Some(text)) => request(dir, c, "POST", "/nodes")?.send_json(json!({
            "title":key,"content_md":text,"source_type":"yoke",
            "content_json":{"yoke_project":id,"yoke_key":key}
        })),
    };
    success(response, ERROR)?;
    Ok(())
}

#[derive(Deserialize)]
pub(crate) struct MemoryChoice {
    pub provider: Memories,
    #[serde(default)]
    cloud_url: String,
    #[serde(default)]
    graph: String,
    #[serde(default)]
    memorycloud: String,
}
pub(crate) fn change_memory(store: &Store, id: &str, choice: MemoryChoice) -> Result<()> {
    let to = choice.provider;
    let local = |m| matches!(m, Memories::Beads | Memories::Markdown);
    let before = store.storage(id)?.memories;
    if !(local(before) || before == Memories::MemoryCloud)
        || !(local(to) || (to == Memories::MemoryCloud && local(before)))
    {
        return Err(refused(
            "This project already has a remote memory provider.",
        ));
    }
    let new = Credentials {
        cloud_url: choice.cloud_url,
        graph: choice.graph,
        memorycloud: choice.memorycloud,
        ..Default::default()
    };
    if to == Memories::MemoryCloud {
        list(store.dir(), id, &new)?;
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
                    if to == Memories::MemoryCloud {
                        c.cloud_url = new.cloud_url;
                        c.graph = new.graph;
                        c.memorycloud = new.memorycloud;
                    } else {
                        c.cloud_url.clear();
                        c.graph.clear();
                        c.memorycloud.clear();
                    }
                },
            )
        },
    )
}

#[test]
fn private_graph_only_exposes_own_active_memories() {
    let row = json!({"graph_id":"g","id":"node_1","status":"active","content_md":"hello","content":{"yoke_project":"p","yoke_key":"facts"}});
    let mut other = row.clone();
    other["content"]["yoke_project"] = json!("q");
    let mut archived = row.clone();
    archived["status"] = json!("archived");
    let mut graph = json!({"graph":{"id":"g"},"nodes":[row,other,archived]});
    assert_eq!(parse(&graph, "p", "g").unwrap()["facts"].1, "hello");
    assert!(parse(&graph, "p", "wrong").is_err());
    graph["nodes"][1] = row;
    assert!(parse(&graph, "p", "g").is_err());
    assert!(!segment("../other"));
}
