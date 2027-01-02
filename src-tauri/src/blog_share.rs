//! Drafts on the person's own blogs, through each blog's MCP server.
//!
//! A connected blog is a name and an MCP address, kept in `blogs.json`; its key, if it has one,
//! is kept in the macOS Keychain and never in a file. Yoke speaks MCP's Streamable HTTP
//! transport: one JSON-RPC request per POST, answered as JSON or as a short event stream.
//!
//! A blog's server must offer these tools (the names the drodio.com publishing server uses):
//! - `upload_image` `{filename, contentType, dataBase64}` → `{url}`: hosts the picture.
//! - `create_content` `{title, bodyHtml}` → `{id, previewUrl?}`: always saves a draft.
//! - `delete_content` `{id}`, optional: Undo deletes the draft with it. Without it, Undo is
//!   not offered and the draft stays on the blog for the person to remove there.
//!
//! Yoke never publishes: it has no call that makes a draft public. Each connect, disconnect,
//! draft and Undo is a line in `blog-drafts.jsonl`, never with the key or the post's words.

use crate::bridge::BridgeError;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use std::time::Duration;

pub const FILE: &str = "blogs.json";
pub const LOG: &str = "blog-drafts.jsonl";
#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "is.yoke.app.blog";
const TIMEOUT: Duration = Duration::from_secs(30);
/// A picture can take a while to send on a slow link.
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_TITLE: usize = 300;
const MAX_HTML: usize = 200_000;
const PROTOCOL_VERSION: &str = "2025-06-18";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Blog {
    pub id: String,
    pub name: String,
    pub url: String,
    /// The server offered `delete_content` when it was connected, so Undo can delete a draft.
    #[serde(default)]
    pub can_undo: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Entry {
    pub at: i64,
    pub blog: String,
    pub name: String,
    pub action: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo: Option<String>,
}

/// Where a blog's key lives. The Keychain in the app; a map in tests.
pub trait Keys {
    fn get(&self, blog: &str) -> Option<String>;
    fn set(&self, blog: &str, key: &str) -> Result<(), BridgeError>;
    fn delete(&self, blog: &str);
}

pub struct Keychain;

impl Keys for Keychain {
    fn get(&self, blog: &str) -> Option<String> {
        #[cfg(target_os = "macos")]
        {
            security_framework::passwords::get_generic_password(KEYCHAIN_SERVICE, blog)
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = blog;
            None
        }
    }
    fn set(&self, blog: &str, key: &str) -> Result<(), BridgeError> {
        #[cfg(target_os = "macos")]
        {
            security_framework::passwords::set_generic_password(
                KEYCHAIN_SERVICE,
                blog,
                key.as_bytes(),
            )
            .map_err(|_| {
                BridgeError::Failed("Couldn’t save the blog’s key in the Keychain.".into())
            })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (blog, key);
            Err(BridgeError::Failed(
                "Blog keys need the macOS Keychain.".into(),
            ))
        }
    }
    fn delete(&self, blog: &str) {
        #[cfg(target_os = "macos")]
        let _ = security_framework::passwords::delete_generic_password(KEYCHAIN_SERVICE, blog);
        #[cfg(not(target_os = "macos"))]
        let _ = blog;
    }
}

pub fn list(store: &Store) -> Vec<Blog> {
    std::fs::read_to_string(store.dir().join(FILE))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save(store: &Store, blogs: &[Blog]) -> Result<(), BridgeError> {
    let text =
        serde_json::to_string_pretty(blogs).map_err(|e| BridgeError::Store(e.to_string()))?;
    let path = store.dir().join(FILE);
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text)
        .and_then(|_| std::fs::rename(&tmp, &path))
        .map_err(|e| BridgeError::Store(e.to_string()))
}

/// An MCP address Yoke may send a key and a picture to: https, or plain http only to this Mac.
pub fn check_url(url: &str) -> Result<(), BridgeError> {
    let bad = || BridgeError::Invalid("Use the blog’s MCP address, starting with https://.".into());
    let (scheme, rest) = url.trim().split_once("://").ok_or_else(bad)?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.contains('@') {
        return Err(bad());
    }
    let name = if host.starts_with('[') {
        host.split(']')
            .next()
            .map(|h| format!("{h}]"))
            .unwrap_or_default()
    } else {
        host.split(':').next().unwrap_or("").to_string()
    };
    match scheme.to_ascii_lowercase().as_str() {
        "https" => Ok(()),
        "http" if matches!(name.as_str(), "127.0.0.1" | "localhost" | "[::1]") => Ok(()),
        _ => Err(bad()),
    }
}

/// One MCP server, reached over Streamable HTTP.
pub struct Client {
    url: String,
    key: Option<String>,
    session: Option<String>,
    next: u64,
    timeout: Duration,
}

impl Client {
    pub fn new(url: &str, key: Option<String>) -> Self {
        Client {
            url: url.trim().to_string(),
            key: key.filter(|k| !k.is_empty()),
            session: None,
            next: 1,
            timeout: TIMEOUT,
        }
    }

    fn post(&mut self, body: &Value) -> Result<Option<Value>, BridgeError> {
        let mut req = ureq::AgentBuilder::new()
            .timeout(self.timeout)
            .redirects(0)
            .build()
            .post(&self.url)
            .set("Content-Type", "application/json")
            .set("Accept", "application/json, text/event-stream")
            .set("MCP-Protocol-Version", PROTOCOL_VERSION);
        if let Some(k) = &self.key {
            req = req.set("Authorization", &format!("Bearer {k}"));
        }
        if let Some(s) = &self.session {
            req = req.set("Mcp-Session-Id", s);
        }
        let resp = match req.send_string(&body.to_string()) {
            Ok(r) => r,
            Err(ureq::Error::Status(code, _)) => {
                // Never the server's words: they may echo the key or the request.
                return Err(BridgeError::Failed(match code {
                    401 | 403 | 404 => {
                        "The blog refused Yoke’s key. Check it in Settings → Blogs.".into()
                    }
                    _ => format!("The blog’s server answered with an error ({code})."),
                }));
            }
            Err(_) => {
                return Err(BridgeError::Unreachable(
                    "Couldn’t reach the blog’s server.".into(),
                ))
            }
        };
        if let Some(s) = resp.header("Mcp-Session-Id") {
            self.session = Some(s.to_string());
        }
        let kind = resp.content_type().to_ascii_lowercase();
        let text = resp.into_string().map_err(|_| {
            BridgeError::Parse("The blog’s server sent an unreadable answer.".into())
        })?;
        if text.trim().is_empty() {
            return Ok(None);
        }
        let id = body.get("id").cloned();
        let parsed = if kind.starts_with("text/event-stream") {
            events(&text)
                .into_iter()
                .find(|m| m.get("id") == id.as_ref())
        } else {
            serde_json::from_str::<Value>(&text).ok()
        };
        parsed.map(Some).ok_or_else(|| {
            BridgeError::Parse("The blog’s server sent an unreadable answer.".into())
        })
    }

    fn request(&mut self, method: &str, params: Value) -> Result<Value, BridgeError> {
        let id = self.next;
        self.next += 1;
        let reply = self
            .post(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?
            .ok_or_else(|| BridgeError::Parse("The blog’s server sent no answer.".into()))?;
        if reply.get("error").is_some() {
            return Err(BridgeError::Failed(format!(
                "The blog’s server couldn’t {}.",
                doing(method)
            )));
        }
        reply.get("result").cloned().ok_or_else(|| {
            BridgeError::Parse("The blog’s server sent an unreadable answer.".into())
        })
    }

    /// The handshake MCP asks for before any other request.
    pub fn start(&mut self) -> Result<(), BridgeError> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "Yoke", "version": env!("CARGO_PKG_VERSION")},
            }),
        )?;
        self.post(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))?;
        Ok(())
    }

    pub fn tools(&mut self) -> Result<Vec<String>, BridgeError> {
        let r = self.request("tools/list", json!({}))?;
        Ok(r.get("tools")
            .and_then(Value::as_array)
            .map(|t| {
                t.iter()
                    .filter_map(|t| t.get("name")?.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default())
    }

    /// A tool's answer: its structured content, or the JSON its first text block holds.
    pub fn call(&mut self, tool: &str, args: Value) -> Result<Value, BridgeError> {
        let r = self.request("tools/call", json!({"name": tool, "arguments": args}))?;
        if r.get("isError").and_then(Value::as_bool) == Some(true) {
            return Err(BridgeError::Failed(format!(
                "The blog’s server couldn’t {}.",
                doing(tool)
            )));
        }
        if let Some(s) = r.get("structuredContent").filter(|s| s.is_object()) {
            return Ok(s.clone());
        }
        r.get("content")
            .and_then(Value::as_array)
            .and_then(|c| c.iter().find_map(|b| b.get("text")?.as_str()))
            .and_then(|t| serde_json::from_str::<Value>(t).ok())
            .ok_or_else(|| {
                BridgeError::Parse("The blog’s server sent an unreadable answer.".into())
            })
    }
}

fn doing(what: &str) -> &'static str {
    match what {
        "initialize" => "start a session",
        "tools/list" => "list its tools",
        "upload_image" => "take the picture",
        "create_content" => "save the draft",
        "delete_content" => "delete the draft",
        _ => "answer",
    }
}

/// The JSON-RPC messages in an event stream's `data:` lines.
fn events(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut data = String::new();
    for line in text.lines().chain(std::iter::once("")) {
        if let Some(d) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(d.strip_prefix(' ').unwrap_or(d));
        } else if line.is_empty() && !data.is_empty() {
            if let Ok(v) = serde_json::from_str(&data) {
                out.push(v);
            }
            data.clear();
        }
    }
    out
}

fn str_field(v: &Value, names: &[&str]) -> Option<String> {
    names
        .iter()
        .find_map(|n| v.get(*n)?.as_str().map(String::from))
        .filter(|s| !s.is_empty())
}

pub fn log(store: &Store, entry: Entry) -> Entry {
    let _g = store.lock();
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))
    {
        let _ = writeln!(f, "{}", serde_json::to_string(&entry).unwrap_or_default());
    }
    entry
}

fn entry(blog: &Blog, action: &str, at: i64) -> Entry {
    Entry {
        at,
        blog: blog.id.clone(),
        name: blog.name.clone(),
        action: action.into(),
        ok: true,
        content: None,
        preview: None,
        reason: None,
        undo: None,
    }
}

fn find(store: &Store, id: &str) -> Result<Blog, BridgeError> {
    list(store)
        .into_iter()
        .find(|b| b.id == id)
        .ok_or_else(|| BridgeError::Invalid("That blog isn’t connected any more.".into()))
}

/// Connect a blog: check that its server answers with the tools Yoke needs, then keep it.
pub fn connect(
    store: &Store,
    keys: &dyn Keys,
    name: &str,
    url: &str,
    key: &str,
    at: i64,
) -> Result<Blog, BridgeError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(BridgeError::Invalid("Give the blog a name.".into()));
    }
    check_url(url)?;
    let key = key.trim();
    let mut c = Client::new(url, Some(key.to_string()));
    c.start()?;
    let tools = c.tools()?;
    let missing: Vec<&str> = ["upload_image", "create_content"]
        .into_iter()
        .filter(|t| !tools.iter().any(|have| have == t))
        .collect();
    if !missing.is_empty() {
        return Err(BridgeError::Refused(format!(
            "This blog’s server doesn’t offer {}, which Yoke needs to save a draft with a picture.",
            missing.join(" or ")
        )));
    }
    let blog = Blog {
        id: format!("blog-{}", ulid::Ulid::new().to_string().to_lowercase()),
        name: name.to_string(),
        url: url.trim().to_string(),
        can_undo: tools.iter().any(|t| t == "delete_content"),
    };
    if !key.is_empty() {
        keys.set(&blog.id, key)?;
    }
    let saved = {
        let _g = store.lock();
        let mut all = list(store);
        all.push(blog.clone());
        save(store, &all)
    };
    if let Err(e) = saved {
        keys.delete(&blog.id);
        return Err(e);
    }
    log(
        store,
        Entry {
            undo: Some("disconnect the blog".into()),
            ..entry(&blog, "connect", at)
        },
    );
    Ok(blog)
}

/// Forget a blog and its key. Drafts already saved stay on the blog.
pub fn disconnect(store: &Store, keys: &dyn Keys, id: &str, at: i64) -> Result<(), BridgeError> {
    let blog = {
        let _g = store.lock();
        let blog = find(store, id)?;
        let rest: Vec<Blog> = list(store).into_iter().filter(|b| b.id != id).collect();
        save(store, &rest)?;
        blog
    };
    keys.delete(id);
    log(store, entry(&blog, "disconnect", at));
    Ok(())
}

fn escape_attr(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// Save a draft with the picture above the person's words. Nothing is published.
pub fn draft(
    store: &Store,
    keys: &dyn Keys,
    id: &str,
    title: &str,
    html: &str,
    picture: &str,
    at: i64,
) -> Result<Entry, BridgeError> {
    let blog = find(store, id)?;
    let title = title.trim();
    if title.is_empty() {
        return Err(BridgeError::Invalid("Give the post a title.".into()));
    }
    if title.chars().count() > MAX_TITLE || html.len() > MAX_HTML {
        return Err(BridgeError::Invalid(
            "This post is too long to send.".into(),
        ));
    }
    let (kind, bytes) = crate::share_image::image_parts(picture)?;
    let ext = kind.rsplit('/').next().unwrap_or("png");
    let mut uploaded = false;
    let outcome = (|| {
        let mut c = Client::new(&blog.url, keys.get(&blog.id));
        c.start()?;
        use base64::Engine;
        c.timeout = UPLOAD_TIMEOUT;
        let up = c.call(
            "upload_image",
            json!({
                "filename": format!("yoke-{at}.{ext}"),
                "contentType": kind,
                "dataBase64": base64::engine::general_purpose::STANDARD.encode(&bytes),
            }),
        )?;
        uploaded = true;
        c.timeout = TIMEOUT;
        let src = str_field(&up, &["url"])
            .filter(|u| u.starts_with("https://") || check_url(u).is_ok())
            .ok_or_else(|| {
                BridgeError::Parse("The blog didn’t say where it put the picture.".into())
            })?;
        let body = format!(
            "<figure><img src=\"{}\" alt=\"{}\"></figure>{html}",
            escape_attr(&src),
            escape_attr(title)
        );
        let made = c.call("create_content", json!({"title": title, "bodyHtml": body}))?;
        let content = str_field(&made, &["id", "contentId"]).ok_or_else(|| {
            BridgeError::Parse("The blog didn’t say which draft it saved.".into())
        })?;
        Ok::<_, BridgeError>((
            content,
            // Only a web address goes to Open draft.
            str_field(&made, &["previewUrl", "preview_url", "url"])
                .filter(|u| check_url(u).is_ok()),
        ))
    })();
    let base = entry(&blog, "draft", at);
    match outcome {
        Ok((content, preview)) => Ok(log(
            store,
            Entry {
                content: Some(content),
                preview,
                undo: blog.can_undo.then(|| "delete the draft".into()),
                ..base
            },
        )),
        Err(e) => {
            let why = reason(&e);
            log(
                store,
                Entry {
                    ok: false,
                    reason: Some(if uploaded {
                        {
                            let why = why.trim_end();
                            let stop = if why.ends_with(['.', '!', '?', '…']) {
                                ""
                            } else {
                                "."
                            };
                            format!("{why}{stop} The picture was already uploaded to the blog.")
                        }
                    } else {
                        why
                    }),
                    ..base
                },
            );
            Err(e)
        }
    }
}

fn reason(e: &BridgeError) -> String {
    match e {
        BridgeError::Unreachable(m)
        | BridgeError::MissingTool(m)
        | BridgeError::Failed(m)
        | BridgeError::Timeout(m)
        | BridgeError::Parse(m)
        | BridgeError::Invalid(m)
        | BridgeError::NotDelivered(m)
        | BridgeError::Store(m)
        | BridgeError::Refused(m)
        | BridgeError::Changed(m)
        | BridgeError::MaybeMade(m)
        | BridgeError::Unconfirmed(m) => m.clone(),
        BridgeError::ScreenDenied => e.to_string(),
    }
}

/// Undo a draft Yoke saved: delete it on the blog, when its server can.
pub fn undo(
    store: &Store,
    keys: &dyn Keys,
    id: &str,
    content: &str,
    at: i64,
) -> Result<Entry, BridgeError> {
    let blog = find(store, id)?;
    let saved = std::fs::read_to_string(store.dir().join(LOG)).unwrap_or_default();
    let mine = saved
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
        // A failed Undo changed nothing, so the draft's own line still decides.
        .find(|e| {
            e.blog == blog.id
                && e.content.as_deref() == Some(content)
                && e.ok
                && (e.action == "draft" || e.action == "undo")
        });
    match mine {
        Some(e) if e.action == "draft" => {}
        Some(_) => {
            return Err(BridgeError::Refused(
                "That draft was already deleted.".into(),
            ))
        }
        _ => return Err(BridgeError::Refused("Yoke didn’t save that draft.".into())),
    }
    if !blog.can_undo {
        return Err(BridgeError::Refused(format!(
            "{} can’t delete drafts for Yoke. Delete it on the blog.",
            blog.name
        )));
    }
    let mut c = Client::new(&blog.url, keys.get(&blog.id));
    let done = c
        .start()
        .and_then(|_| c.call("delete_content", json!({"id": content})));
    let base = Entry {
        content: Some(content.into()),
        ..entry(&blog, "undo", at)
    };
    match done {
        Ok(_) => Ok(log(store, base)),
        Err(e) => {
            log(
                store,
                Entry {
                    ok: false,
                    reason: Some(reason(&e)),
                    ..base
                },
            );
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    const PNG: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    #[derive(Default)]
    struct MapKeys(Mutex<HashMap<String, String>>);
    impl Keys for MapKeys {
        fn get(&self, blog: &str) -> Option<String> {
            self.0.lock().unwrap().get(blog).cloned()
        }
        fn set(&self, blog: &str, key: &str) -> Result<(), BridgeError> {
            self.0.lock().unwrap().insert(blog.into(), key.into());
            Ok(())
        }
        fn delete(&self, blog: &str) {
            self.0.lock().unwrap().remove(blog);
        }
    }

    /// Each request's bearer key and body.
    type Requests = Vec<(Option<String>, Value)>;

    #[derive(Clone, Default)]
    struct Seen(Arc<Mutex<Requests>>);

    /// A local MCP server: answers each POST from `answer`, and records the bearer key and body.
    fn server(
        answer: impl Fn(&Value) -> Option<(String, String)> + Send + 'static,
    ) -> (String, Seen) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}/mcp", l.local_addr().unwrap().port());
        let seen = Seen::default();
        let rec = seen.clone();
        std::thread::spawn(move || {
            for s in l.incoming().flatten() {
                let mut r = BufReader::new(s.try_clone().unwrap());
                let (mut len, mut auth) = (0usize, None);
                loop {
                    let mut line = String::new();
                    if r.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    let (k, v) = line.split_once(':').unwrap_or((&line, ""));
                    match k.to_ascii_lowercase().as_str() {
                        "content-length" => len = v.trim().parse().unwrap_or(0),
                        "authorization" => auth = Some(v.trim().to_string()),
                        _ => {}
                    }
                }
                let mut body = vec![0; len];
                r.read_exact(&mut body).unwrap();
                let req: Value = serde_json::from_slice(&body).unwrap();
                rec.0.lock().unwrap().push((auth, req.clone()));
                let (kind, text) =
                    answer(&req).unwrap_or(("application/json".into(), String::new()));
                let status = if text.is_empty() {
                    "202 Accepted"
                } else {
                    "200 OK"
                };
                let mut s = s;
                let _ = write!(
                    s,
                    "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}",
                    text.len()
                );
            }
        });
        (url, seen)
    }

    /// A blog server that offers `tools` and answers each tool call as the drodio.com one does.
    fn blog(tools: &'static [&'static str]) -> (String, Seen) {
        server(move |req| {
            let id = req.get("id")?.clone();
            let result = match req["method"].as_str()? {
                "initialize" => {
                    json!({"protocolVersion": PROTOCOL_VERSION, "capabilities": {"tools": {}}, "serverInfo": {"name": "mock"}})
                }
                "tools/list" => {
                    json!({"tools": tools.iter().map(|t| json!({"name": t})).collect::<Vec<_>>()})
                }
                "tools/call" => match req["params"]["name"].as_str()? {
                    "upload_image" => {
                        json!({"content": [{"type": "text", "text": "{\"url\":\"https://blob.example/yoke.png\"}"}]})
                    }
                    "create_content" => {
                        json!({"content": [], "structuredContent": {"id": "c1", "previewUrl": "https://blog.example/p/c1?preview=s"}})
                    }
                    "delete_content" => json!({"structuredContent": {"deleted": true}}),
                    _ => json!({"isError": true, "content": []}),
                },
                _ => return None,
            };
            Some((
                "application/json".into(),
                json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string(),
            ))
        })
    }

    fn calls(seen: &Seen) -> Vec<String> {
        seen.0
            .lock()
            .unwrap()
            .iter()
            .map(|(_, r)| {
                r["params"]["name"]
                    .as_str()
                    .unwrap_or(r["method"].as_str().unwrap_or(""))
                    .to_string()
            })
            .collect()
    }

    fn logged(store: &Store) -> Vec<Entry> {
        std::fs::read_to_string(store.dir().join(LOG))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn saves_a_draft_with_its_picture_and_undoes_it() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().into());
        let keys = MapKeys::default();
        let (url, seen) = blog(&["upload_image", "create_content", "delete_content"]);
        let b = connect(&store, &keys, " My blog ", &url, "k-123", 1).unwrap();
        assert_eq!((b.name.as_str(), b.can_undo), ("My blog", true));
        assert_eq!(keys.get(&b.id).as_deref(), Some("k-123"));
        // The key lives in the Keychain, never in the file.
        assert!(!std::fs::read_to_string(d.path().join(FILE))
            .unwrap()
            .contains("k-123"));

        let e = draft(
            &store,
            &keys,
            &b.id,
            "Hello",
            "<p><strong>Hi</strong></p>",
            PNG,
            2,
        )
        .unwrap();
        assert_eq!(e.content.as_deref(), Some("c1"));
        assert_eq!(
            e.preview.as_deref(),
            Some("https://blog.example/p/c1?preview=s")
        );
        assert_eq!(e.undo.as_deref(), Some("delete the draft"));
        let all = seen.0.lock().unwrap().clone();
        assert!(all
            .iter()
            .all(|(auth, _)| auth.as_deref() == Some("Bearer k-123")));
        let up = &all
            .iter()
            .find(|(_, r)| r["params"]["name"] == "upload_image")
            .unwrap()
            .1;
        assert_eq!(up["params"]["arguments"]["contentType"], "image/png");
        assert!(up["params"]["arguments"]["dataBase64"]
            .as_str()
            .unwrap()
            .starts_with("iVBOR"));
        let made = &all
            .iter()
            .find(|(_, r)| r["params"]["name"] == "create_content")
            .unwrap()
            .1;
        assert_eq!(made["params"]["arguments"]["title"], "Hello");
        assert_eq!(
            made["params"]["arguments"]["bodyHtml"],
            "<figure><img src=\"https://blob.example/yoke.png\" alt=\"Hello\"></figure><p><strong>Hi</strong></p>"
        );
        // Nothing asks the blog to publish.
        assert!(!calls(&seen).iter().any(|c| c.contains("publish")));

        undo(&store, &keys, &b.id, "c1", 3).unwrap();
        assert!(calls(&seen).contains(&"delete_content".to_string()));
        assert!(matches!(
            undo(&store, &keys, &b.id, "c1", 4),
            Err(BridgeError::Refused(_))
        ));
        assert!(matches!(
            undo(&store, &keys, &b.id, "other", 4),
            Err(BridgeError::Refused(_))
        ));
        let log: Vec<_> = logged(&store)
            .iter()
            .map(|e| (e.action.clone(), e.ok))
            .collect();
        assert_eq!(
            log,
            [
                ("connect".into(), true),
                ("draft".into(), true),
                ("undo".into(), true)
            ]
        );
        // The log holds neither the key nor the post's words.
        let text = std::fs::read_to_string(d.path().join(LOG)).unwrap();
        assert!(!text.contains("k-123") && !text.contains("Hi<"));

        disconnect(&store, &keys, &b.id, 5).unwrap();
        assert!(list(&store).is_empty());
        assert_eq!(keys.get(&b.id), None);
    }

    #[test]
    fn refuses_a_server_without_the_tools_and_offers_no_undo_without_delete() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().into());
        let keys = MapKeys::default();
        let (url, _) = blog(&["create_content"]);
        let e = connect(&store, &keys, "B", &url, "", 1).unwrap_err();
        assert!(matches!(e, BridgeError::Refused(m) if m.contains("upload_image")));
        assert!(list(&store).is_empty());

        let (url, seen) = blog(&["upload_image", "create_content"]);
        let b = connect(&store, &keys, "B", &url, "", 1).unwrap();
        assert!(!b.can_undo);
        // No key: no Authorization header at all.
        assert!(seen.0.lock().unwrap().iter().all(|(a, _)| a.is_none()));
        let e = draft(&store, &keys, &b.id, "T", "", PNG, 2).unwrap();
        assert_eq!(e.undo, None);
        assert!(
            matches!(undo(&store, &keys, &b.id, "c1", 3), Err(BridgeError::Refused(m)) if m.contains("Delete it on the blog"))
        );
    }

    #[test]
    fn reads_event_stream_answers_and_reports_tool_errors() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().into());
        let keys = MapKeys::default();
        let (url, _) = server(|req| {
            let id = req.get("id")?.clone();
            let result = match req["method"].as_str()? {
                "tools/list" => {
                    json!({"tools": [{"name": "upload_image"}, {"name": "create_content"}]})
                }
                "tools/call" if req["params"]["name"] == "create_content" => {
                    json!({"isError": true, "content": [{"type": "text", "text": "secret detail"}]})
                }
                "tools/call" => json!({"structuredContent": {"url": "https://blob.example/a.png"}}),
                _ => json!({}),
            };
            let msg = json!({"jsonrpc": "2.0", "id": id, "result": result});
            Some((
                "text/event-stream".into(),
                format!("event: message\ndata: {msg}\n\n"),
            ))
        });
        let b = connect(&store, &keys, "S", &url, "", 1).unwrap();
        let e = draft(&store, &keys, &b.id, "T", "<p>x</p>", PNG, 2).unwrap_err();
        // The server's own words never reach the person or the log.
        assert!(
            matches!(&e, BridgeError::Failed(m) if m == "The blog’s server couldn’t save the draft.")
        );
        let last = logged(&store).pop().unwrap();
        assert_eq!((last.action.as_str(), last.ok), ("draft", false));
        assert_eq!(
            last.reason.as_deref(),
            Some("The blog’s server couldn’t save the draft. The picture was already uploaded to the blog.")
        );
        assert!(!std::fs::read_to_string(d.path().join(LOG))
            .unwrap()
            .contains("secret"));
    }

    #[test]
    fn undo_can_be_tried_again_after_the_delete_failed() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().into());
        let keys = MapKeys::default();
        let deletes = Arc::new(Mutex::new(0));
        let n = deletes.clone();
        let (url, _) = server(move |req| {
            let id = req.get("id")?.clone();
            let result = match req["method"].as_str()? {
                "tools/list" => {
                    json!({"tools": [{"name": "upload_image"}, {"name": "create_content"}, {"name": "delete_content"}]})
                }
                "tools/call" => match req["params"]["name"].as_str()? {
                    "upload_image" => {
                        json!({"structuredContent": {"url": "https://blob.example/a.png"}})
                    }
                    // A preview address that isn't a web address is dropped.
                    "create_content" => {
                        json!({"structuredContent": {"id": "c1", "previewUrl": "file:///etc/passwd"}})
                    }
                    _ => {
                        *n.lock().unwrap() += 1;
                        if *n.lock().unwrap() == 1 {
                            json!({"isError": true, "content": []})
                        } else {
                            json!({"structuredContent": {}})
                        }
                    }
                },
                _ => json!({}),
            };
            Some((
                "application/json".into(),
                json!({"jsonrpc": "2.0", "id": id, "result": result}).to_string(),
            ))
        });
        let b = connect(&store, &keys, "B", &url, "", 1).unwrap();
        let e = draft(&store, &keys, &b.id, "T", "", PNG, 2).unwrap();
        assert_eq!(e.preview, None);
        assert!(undo(&store, &keys, &b.id, "c1", 3).is_err());
        undo(&store, &keys, &b.id, "c1", 4).unwrap();
        assert_eq!(*deletes.lock().unwrap(), 2);
        assert!(
            matches!(undo(&store, &keys, &b.id, "c1", 5), Err(BridgeError::Refused(m)) if m.contains("already deleted"))
        );
    }

    #[test]
    fn sends_keys_only_over_https_or_to_this_mac() {
        for ok in [
            "https://blog.example/api/mcp/",
            "http://127.0.0.1:8080/mcp",
            "http://localhost/mcp",
            "http://[::1]:9/mcp",
        ] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://blog.example/mcp",
            "ftp://x/y",
            "https://",
            "blog.example",
            "http://localhost@evil.example/",
        ] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn refuses_a_draft_without_a_title_or_a_real_picture() {
        let d = tempfile::tempdir().unwrap();
        let store = Store::new(d.path().into());
        let keys = MapKeys::default();
        let (url, seen) = blog(&["upload_image", "create_content"]);
        let b = connect(&store, &keys, "B", &url, "", 1).unwrap();
        let before = calls(&seen).len();
        assert!(matches!(
            draft(&store, &keys, &b.id, "  ", "", PNG, 2),
            Err(BridgeError::Invalid(_))
        ));
        assert!(draft(
            &store,
            &keys,
            &b.id,
            "T",
            "",
            "data:image/png;base64,AAAA",
            2
        )
        .is_err());
        assert_eq!(calls(&seen).len(), before);
    }
}
