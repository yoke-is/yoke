//! The Mac's redactor for the relay's Worker. The modules below are the app's own source files,
//! compiled here unchanged, so the server hides exactly what the Mac hides.
//!
//! The Worker calls `call` with a JSON request written into memory from `alloc`, and reads a
//! JSON answer from the pointer and length packed in its result, then hands both to `free`:
//!
//!   {"op": "redact" | "spans", "text": "...", "level": "none" | "floor" | "full",
//!    "people": {"host": "..." | null, "names": [...], "agents": [...], "whole": [...]}}
//!
//! `redact` answers `{"text": "..."}`; `spans` answers `{"spans": [[start, end, "kind"], ...]}`
//! with UTF-16 offsets, as JavaScript indexes a string. A request it can't read answers
//! `{"error": "..."}`.

#[allow(dead_code)]
#[path = "../../../src-tauri/src/mention.rs"]
mod mention;
#[allow(dead_code)]
#[path = "../../../src-tauri/src/redact.rs"]
mod redact;
#[allow(dead_code)]
#[path = "../../../src-tauri/src/secrets.rs"]
mod secrets;

use redact::{Kind, Level, People};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Request {
    op: String,
    text: String,
    level: String,
    #[serde(default)]
    people: Who,
}

#[derive(Deserialize, Default)]
struct Who {
    #[serde(default)]
    host: Option<String>,
    #[serde(default)]
    names: Vec<String>,
    #[serde(default)]
    agents: Vec<String>,
    #[serde(default)]
    whole: Vec<String>,
}

fn kind_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Secret => "secret",
        Kind::Env => "env",
        Kind::Link => "link",
        Kind::Url => "url",
        Kind::Email => "email",
        Kind::Phone => "phone",
        Kind::Address => "address",
        Kind::Path => "path",
        Kind::Ip => "ip",
        Kind::Card => "card",
        Kind::Person => "person",
        Kind::Withheld => "withheld",
    }
}

fn answer(input: &[u8]) -> serde_json::Value {
    let req: Request = match serde_json::from_slice(input) {
        Ok(r) => r,
        Err(e) => return json!({ "error": e.to_string() }),
    };
    let level = match req.level.as_str() {
        "none" => Level::None,
        "floor" => Level::Floor,
        "full" => Level::Full,
        other => return json!({ "error": format!("unknown level {other:?}") }),
    };
    let people = People {
        host: req.people.host,
        names: req.people.names,
        agents: req.people.agents,
        whole: req.people.whole,
    };
    match req.op.as_str() {
        "redact" => json!({ "text": redact::redact(&req.text, level, &people) }),
        "spans" => {
            let found = redact::spans(&req.text, level, &people);
            // Byte offsets to UTF-16 ones, walking the text once.
            let mut out = Vec::with_capacity(found.len());
            let mut chars = req.text.char_indices().peekable();
            let mut units = 0usize;
            let mut at = |byte: usize| {
                while let Some(&(i, c)) = chars.peek() {
                    if i >= byte {
                        break;
                    }
                    units += c.len_utf16();
                    chars.next();
                }
                units
            };
            for (range, kind) in found {
                let start = at(range.start);
                let end = at(range.end);
                out.push(json!([start, end, kind_name(kind)]));
            }
            json!({ "spans": out })
        }
        other => json!({ "error": format!("unknown op {other:?}") }),
    }
}

/// A zeroed buffer of `len` bytes for the caller to write a request into.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()) as *mut u8
}

/// Frees a buffer from `alloc` or an answer from `call`.
///
/// # Safety
/// `ptr` and `len` must be one such buffer, not yet freed.
#[no_mangle]
pub unsafe extern "C" fn free(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}

/// Answers the request in `ptr..ptr+len`, a buffer from `alloc` that it frees. The answer's
/// pointer is in the high 32 bits of the result and its length in the low 32.
///
/// # Safety
/// `ptr` and `len` must be a buffer from `alloc`, not yet freed.
#[no_mangle]
pub unsafe extern "C" fn call(ptr: *mut u8, len: usize) -> u64 {
    let input = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
    let out = serde_json::to_vec(&answer(&input)).unwrap_or_default();
    drop(input);
    let out = out.into_boxed_slice();
    let n = out.len() as u64;
    let p = Box::into_raw(out) as *mut u8 as usize as u64;
    (p << 32) | n
}
