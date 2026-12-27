//! A project with a wrangler config (`wrangler.jsonc`, `wrangler.json` or `wrangler.toml`) deploys
//! as a Worker of its own, with its static assets. The project's own wrangler bundles it on this
//! Mac (`wrangler deploy --dry-run --outdir`, which uploads nothing), and the bundled modules go to
//! the relay beside the assets folder's files, which are picked as a static site's are
//! (`site_deploy::bundle`). Of the config, only what the relay can honour is read: the entry
//! module, the compatibility date and flags, plain-text `vars`, and the assets folder and its
//! settings. The relay gives the Worker no binding but its assets and those variables
//! (`relay/src/deploy.ts`), so a config that declares any other binding is refused rather than
//! deployed to fail. A config with no `main`, or a relay that can't host a project's own Worker,
//! deploys the project as a static site, as before.
use crate::site_deploy::{bundle, Bundle};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// The config files wrangler reads, in the order Yoke looks for them (wrangler itself takes
/// `wrangler.json` before `wrangler.jsonc`; Yoke names the one it read with `--config`).
const CONFIGS: [&str; 3] = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];
/// The relay's `FLAGS`: a flag outside them is refused here, before the build.
const FLAGS: [&str; 4] = [
    "nodejs_compat",
    "nodejs_compat_v2",
    "nodejs_als",
    "no_nodejs_compat_v2",
];
/// Module kinds the relay takes (`MODULE_TYPES` in `relay/src/deploy.ts`).
const MODULE_KINDS: [&str; 6] = ["js", "mjs", "wasm", "txt", "html", "bin"];
/// The relay's `MAX_MODULES`, `MAX_VARS` and the longest variable it takes, in UTF-16 units as
/// JavaScript counts a string's length.
const MAX_MODULES: usize = 100;
/// The relay's `HTML_HANDLING` and `NOT_FOUND_HANDLING`.
const HTML_HANDLING: [&str; 4] = [
    "auto-trailing-slash",
    "force-trailing-slash",
    "drop-trailing-slash",
    "none",
];
const NOT_FOUND_HANDLING: [&str; 3] = ["none", "404-page", "single-page-application"];
const MAX_VARS: usize = 50;
const MAX_VAR_CHARS: usize = 1024;
const BUILD_TIMEOUT: Duration = Duration::from_secs(300);
/// Config keys that give a Worker bindings beyond its assets and plain-text `vars`.
const BINDING_KEYS: [&str; 29] = [
    // Workers Sites: a KV namespace of the site's files, which `assets` replaces.
    "site",
    "kv_namespaces",
    "d1_databases",
    "r2_buckets",
    "durable_objects",
    "services",
    "queues",
    "ai",
    "vectorize",
    "hyperdrive",
    "analytics_engine_datasets",
    "browser",
    "workflows",
    "send_email",
    "mtls_certificates",
    "dispatch_namespaces",
    "tail_consumers",
    "version_metadata",
    "secrets_store_secrets",
    "images",
    "unsafe",
    "pipelines",
    "logfwdr",
    "wasm_modules",
    "text_blobs",
    "data_blobs",
    "containers",
    "ratelimits",
    "migrations",
];

/// The wrangler config in `folder`, if it has one. A linked file is never read: it could point
/// anywhere on the Mac.
pub fn config_of(folder: &Path) -> Option<PathBuf> {
    CONFIGS
        .iter()
        .map(|c| folder.join(c))
        .find(|p| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_file()))
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize)]
pub struct Assets {
    pub directory: Option<String>,
    pub binding: Option<String>,
    pub html_handling: Option<String>,
    pub not_found_handling: Option<String>,
    pub run_worker_first: Option<serde_json::Value>,
}

#[derive(Debug, Default, Clone, PartialEq, Deserialize)]
pub struct Secrets {
    #[serde(default)]
    pub required: Vec<String>,
}

/// What the deploy reads from a wrangler config; the rest of it is wrangler's business.
#[derive(Debug, Default, Clone, PartialEq, Deserialize)]
pub struct Settings {
    pub main: Option<String>,
    pub compatibility_date: Option<String>,
    #[serde(default)]
    pub compatibility_flags: Vec<String>,
    pub assets: Option<Assets>,
    /// `vars` as the config wrote it: only plain text is hosted (`check`).
    pub vars: Option<serde_json::Value>,
    /// Whether wrangler uploads `main` as written, unbundled, keeping its file name.
    #[serde(default)]
    pub no_bundle: bool,
    /// The keys the config says the Worker needs (`secrets.required`), by name. Their values are
    /// the ones saved for the preview (`worker_keys`).
    pub secrets: Option<Secrets>,
    /// The binding keys the config fills in, from `BINDING_KEYS`.
    #[serde(skip)]
    pub bindings: Vec<String>,
}

/// Copies the string starting at `chars[i]` (a `"`) to `out`, escapes included, and returns the
/// index just past its closing quote.
fn copy_string(chars: &[char], mut i: usize, out: &mut String) -> usize {
    out.push(chars[i]);
    i += 1;
    while i < chars.len() {
        out.push(chars[i]);
        if chars[i] == '\\' && i + 1 < chars.len() {
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }
        i += 1;
        if chars[i - 1] == '"' {
            break;
        }
    }
    i
}

/// JSON with comments and trailing commas, as wrangler accepts it, made plain JSON. Text inside
/// strings is kept as it is. Comments go first, so a comma followed only by a comment and then a
/// closing bracket counts as trailing.
fn plain_json(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut bare = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            i = copy_string(&chars, i, &mut bare);
        } else if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                i += 1;
            }
            i += 2;
        } else {
            bare.push(c);
            i += 1;
        }
    }
    let chars: Vec<char> = bare.chars().collect();
    let mut out = String::with_capacity(bare.len());
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '"' {
            i = copy_string(&chars, i, &mut out);
            continue;
        }
        if c == ',' {
            let next = chars[i + 1..].iter().find(|c| !c.is_whitespace());
            if matches!(next, Some('}') | Some(']')) {
                i += 1;
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

/// The settings in the config at `path`, whatever a Worker deploy would make of them (`check`).
pub fn read_settings(path: &Path) -> Result<Settings, String> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let text = std::fs::read_to_string(path).map_err(|_| format!("Couldn't read {name}."))?;
    let unreadable = || format!("{name} couldn't be read as a wrangler config.");
    let raw: serde_json::Value = if name.ends_with(".toml") {
        toml::from_str(&text).map_err(|_| unreadable())?
    } else {
        serde_json::from_str(&plain_json(&text)).map_err(|_| unreadable())?
    };
    let mut settings: Settings = serde_json::from_value(raw.clone()).map_err(|_| unreadable())?;
    let empty = |v: &serde_json::Value| match v {
        serde_json::Value::Null => true,
        serde_json::Value::Array(a) => a.is_empty(),
        serde_json::Value::Object(o) => o.is_empty(),
        _ => false,
    };
    settings.bindings = BINDING_KEYS
        .iter()
        .filter(|k| raw.get(**k).is_some_and(|v| !empty(v)))
        .map(|k| k.to_string())
        .collect();
    Ok(settings)
}

/// A name the relay takes for a binding or variable (`IDENTIFIER` in `relay/src/deploy.ts`).
pub(crate) fn identifier(name: &str) -> bool {
    let mut chars = name.chars();
    name.len() <= 64
        && chars
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's `days_from_civil`).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// `day` (YYYY-MM-DD) as days since 1970-01-01, if it is a real calendar day.
fn day_number(day: &str) -> Option<i64> {
    let b = day.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |r: std::ops::Range<usize>| -> Option<i64> {
        let s = &day[r];
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse().ok())?
    };
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let last = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    (1..=last).contains(&d).then(|| days_from_civil(y, m, d))
}

/// Today in UTC, as days since 1970-01-01: the relay refuses a later compatibility date.
fn today() -> i64 {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    (secs / 86_400) as i64
}

/// Why the relay couldn't host the Worker `settings` describe on day `today`, if it couldn't.
fn check_on(settings: &Settings, today: i64) -> Result<(), String> {
    if let Some(key) = settings.bindings.first() {
        return Err(format!(
            "This Worker's config sets {key}: Yoke can host a Worker with no bindings but its assets and plain-text vars for now."
        ));
    }
    match settings.compatibility_date.as_deref() {
        None => return Err("The wrangler config sets no compatibility_date for the Worker.".into()),
        Some(day) => match day_number(day) {
            None => {
                return Err(format!(
                    "The Worker's compatibility_date {day} isn't a date (YYYY-MM-DD)."
                ))
            }
            Some(n) if n > today => {
                return Err(format!(
                    "The Worker's compatibility_date {day} is later than today: set today's date or an earlier one."
                ))
            }
            Some(_) => {}
        },
    }
    if let Some(flag) = settings
        .compatibility_flags
        .iter()
        .find(|f| !FLAGS.contains(&f.as_str()))
    {
        return Err(format!(
            "Yoke can't host a Worker with the compatibility flag {flag} yet."
        ));
    }
    let flag = |f: &str| settings.compatibility_flags.iter().any(|x| x == f);
    if flag("nodejs_compat_v2") && flag("no_nodejs_compat_v2") {
        return Err(
            "The Worker's config sets both nodejs_compat_v2 and no_nodejs_compat_v2: keep one."
                .into(),
        );
    }
    let assets = settings.assets.clone().unwrap_or_default();
    for (key, value, allowed) in [
        ("html_handling", &assets.html_handling, &HTML_HANDLING[..]),
        (
            "not_found_handling",
            &assets.not_found_handling,
            &NOT_FOUND_HANDLING[..],
        ),
    ] {
        if let Some(v) = value.as_deref().filter(|v| !allowed.contains(v)) {
            return Err(format!(
                "Yoke can't host the assets setting {key} = {v}: use one of {}.",
                allowed.join(", ")
            ));
        }
    }
    let binding = settings.assets.as_ref().and_then(|a| a.binding.as_deref());
    if let Some(b) = binding.filter(|b| !identifier(b)) {
        return Err(format!(
            "Yoke can't host an assets binding named {b}: use letters, numbers and _."
        ));
    }
    let vars = match &settings.vars {
        None => serde_json::Map::new(),
        Some(serde_json::Value::Object(o)) => o.clone(),
        Some(_) => return Err("The Worker's vars couldn't be read as names and values.".into()),
    };
    if vars.len() > MAX_VARS {
        return Err(format!(
            "The Worker's config sets more than {MAX_VARS} vars, the most Yoke can host."
        ));
    }
    for (name, value) in &vars {
        if !identifier(name) || Some(name.as_str()) == binding {
            return Err(format!("Yoke can't host a variable named {name}."));
        }
        let Some(text) = value.as_str() else {
            return Err(format!(
                "The Worker's variable {name} isn't text: Yoke can host only plain-text vars for now."
            ));
        };
        if text.encode_utf16().count() > MAX_VAR_CHARS {
            return Err(format!(
                "The Worker's variable {name} is over {MAX_VAR_CHARS} characters, the longest Yoke can host."
            ));
        }
    }
    if settings
        .assets
        .as_ref()
        .and_then(|a| a.run_worker_first.as_ref())
        .is_some_and(|v| !v.is_boolean())
    {
        return Err("Yoke can host run_worker_first only as true or false for now.".into());
    }
    Ok(())
}

/// Why the relay couldn't host the Worker `settings` describe, if it couldn't.
pub fn check(settings: &Settings) -> Result<(), String> {
    check_on(settings, today())
}

/// The module wrangler writes for `main`: its file name, with the extension `.js` when wrangler
/// bundles it, or as it is (`index.mjs`) when the config sets `no_bundle`.
fn main_module(main: &str, no_bundle: bool) -> Option<String> {
    if no_bundle {
        return Some(Path::new(main).file_name()?.to_str()?.to_string());
    }
    let name = Path::new(main).file_stem()?.to_str()?;
    Some(format!("{name}.js"))
}

/// The modules wrangler wrote to `out`, by name, leaving out its README and source maps.
pub fn read_built(out: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut modules = Vec::new();
    let mut total = 0u64;
    let mut stack = vec![out.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let entries = std::fs::read_dir(&dir).map_err(|_| "The Worker's build left no output.")?;
        for e in entries.flatten() {
            let path = e.path();
            let Ok(kind) = e.file_type() else { continue };
            if kind.is_dir() {
                stack.push(path);
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let name = path
                .strip_prefix(out)
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_default();
            if name == "README.md" || name.ends_with(".map") {
                continue;
            }
            let ext = Path::new(&name)
                .extension()
                .map(|e| e.to_string_lossy().to_string())
                .unwrap_or_default();
            if !MODULE_KINDS.contains(&ext.as_str()) {
                return Err(format!(
                    "The Worker's build made {name}, a kind of module Yoke can't host yet."
                ));
            }
            // Stop reading once the code alone passes what a preview holds.
            total += e.metadata().map(|m| m.len()).unwrap_or(0);
            if total > crate::site_deploy::MAX_BYTES {
                return Err(
                    "The Worker's code comes to more than 10 MB, the most a preview can hold."
                        .into(),
                );
            }
            let bytes =
                std::fs::read(&path).map_err(|_| format!("Couldn't read the built {name}."))?;
            modules.push((name, bytes));
        }
    }
    if modules.len() > MAX_MODULES {
        return Err(format!(
            "The Worker's build made more than {MAX_MODULES} modules, the most Yoke can host."
        ));
    }
    modules.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(modules)
}

/// Why the assets folder `directory` can't be published, read from its name alone, before the
/// build that may write it: outside the project, the project itself, or in a folder Yoke never
/// publishes from. `assets_dir` checks it again once it exists, with its links followed.
fn assets_path(directory: &str) -> Result<(), String> {
    use std::path::Component;
    let path = Path::new(directory);
    if path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return Err(format!(
            "The assets folder {directory} isn't inside this project."
        ));
    }
    let parts: Vec<String> = path
        .components()
        .filter_map(|c| match c {
            Component::Normal(n) => Some(n.to_string_lossy().to_string()),
            _ => None,
        })
        .collect();
    if parts.is_empty() {
        return Err(format!(
            "The assets folder {directory} is the whole project: name the folder its site files are in."
        ));
    }
    if let Some(name) = parts
        .iter()
        .find(|n| crate::site_deploy::is_private(n) || crate::site_deploy::is_unlisted(n))
    {
        return Err(format!(
            "Yoke never publishes from a folder called {name}. Pick another assets folder."
        ));
    }
    Ok(())
}

/// The module wrangler will write for the Worker `settings` describe, or why the relay couldn't
/// host it, known before anything is built: what a deploy and the Deploy tab both check.
pub fn precheck(settings: &Settings) -> Result<String, String> {
    let main = settings
        .main
        .as_deref()
        .and_then(|m| main_module(m, settings.no_bundle))
        .ok_or("The wrangler config names no main module for the Worker.")?;
    check(settings)?;
    if let Some(d) = settings
        .assets
        .as_ref()
        .and_then(|a| a.directory.as_deref())
    {
        assets_path(d)?;
    }
    Ok(main)
}

/// Why the Worker `settings` describe can't be deployed with the keys saved for its preview,
/// `names`, on a relay that takes keys or doesn't (`takes_keys`). None is ever left out without a
/// word: the Worker would run without it.
pub fn check_keys(settings: &Settings, names: &[String], takes_keys: bool) -> Result<(), String> {
    let required = settings.secrets.iter().flat_map(|s| &s.required);
    if let Some(missing) = required.into_iter().find(|n| !names.contains(n)) {
        return Err(format!(
            "This Worker needs a key named {missing}. Add it under Keys, then deploy."
        ));
    }
    if names.is_empty() {
        return Ok(());
    }
    if !takes_keys {
        return Err(
            "Yoke's server can't take a Worker's keys yet, so nothing was deployed.".into(),
        );
    }
    let vars = settings.vars.as_ref().and_then(|v| v.as_object());
    let binding = settings.assets.as_ref().and_then(|a| a.binding.as_ref());
    if let Some(name) = names
        .iter()
        .find(|n| vars.is_some_and(|v| v.contains_key(*n)) || binding == Some(n))
    {
        return Err(format!(
            "The Worker's config already sets {name}, which is also the name of a key. Take it out of the config, or remove the key."
        ));
    }
    if names.len() + vars.map_or(0, |v| v.len()) > MAX_VARS {
        return Err(format!(
            "This Worker has more than {MAX_VARS} vars and keys, the most Yoke can host."
        ));
    }
    Ok(())
}

/// The assets folder a config names, inside `folder` once its links are followed. A folder outside
/// the project, or one in a hidden, `node_modules` or private folder, is refused, as a picked
/// product's folder is.
pub(crate) fn assets_dir(folder: &Path, directory: &str) -> Result<PathBuf, String> {
    let outside = || format!("The assets folder {directory} isn't inside this project.");
    let root = folder.canonicalize().map_err(|_| outside())?;
    let dir = folder.join(directory);
    let real = dir.canonicalize().map_err(|_| {
        format!("The assets folder {directory} doesn't exist yet: build the project first.")
    })?;
    if !real.starts_with(&root) || !real.is_dir() {
        return Err(outside());
    }
    // The project folder holds its source, config and packages: never published whole.
    if real == root {
        return Err(format!(
            "The assets folder {directory} is the whole project: name the folder its site files are in."
        ));
    }
    for part in real
        .strip_prefix(&root)
        .map_err(|_| outside())?
        .components()
    {
        let name = part.as_os_str().to_string_lossy();
        if crate::site_deploy::is_private(&name) || crate::site_deploy::is_unlisted(&name) {
            return Err(format!(
                "Yoke never publishes from a folder called {name}. Pick another assets folder."
            ));
        }
    }
    Ok(real)
}

/// The file a folder that installs a project's packages has.
const PACKAGE_FILE: &str = "package.json";

/// The wrangler installed for the project in `folder`: its own, or, in a repository that installs
/// its packages at its root (a monorepo), one in a folder above it, up to that repository's root,
/// that has a `package.json` of its own. Outside a repository only `folder`'s own counts. Links
/// are followed first, so a folder reached through one is judged where it really is.
fn find_wrangler(folder: &Path) -> Option<PathBuf> {
    let folder = folder.canonicalize().ok()?;
    let own = |dir: &Path| Some(dir.join("node_modules/.bin/wrangler")).filter(|w| w.exists());
    if let Some(w) = own(&folder) {
        return Some(w);
    }
    let root = folder.ancestors().find(|d| d.join(".git").exists())?;
    folder
        .ancestors()
        .skip(1)
        .take_while(|d| d.starts_with(root))
        .filter(|d| d.join(PACKAGE_FILE).is_file())
        .find_map(own)
}

/// Why a build that exited with `code` failed, from what it printed: wrangler's last `[ERROR]`
/// line (the first only says how many errors there were) or its refusal of the node it was run
/// with, without colour codes.
fn build_failure(code: Option<i32>, output: &str) -> String {
    if code == Some(127) {
        return "The Worker's build couldn't find node on the PATH your shell sets up. A version manager that loads node only when you first type it doesn't put it there: have it add node to the PATH, then deploy."
            .into();
    }
    let plain: String = strip_ansi(output);
    let line = plain
        .lines()
        .map(str::trim)
        .rev()
        .find(|l| l.contains("[ERROR]") || l.starts_with("Wrangler requires"))
        .map(|l| {
            l.split_once("[ERROR]")
                .map_or(l, |(_, why)| why)
                .trim()
                .to_string()
        });
    match line {
        Some(why) if !why.is_empty() => {
            let why: String = why.chars().take(300).collect();
            format!("The Worker didn't build. Wrangler said: {why}")
        }
        _ => "The Worker didn't build. Run the project's wrangler build in it to see why.".into(),
    }
}

/// `text` without terminal escape sequences or other control characters.
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                // A CSI sequence ends at its first letter-like byte.
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            continue;
        }
        if c == '\n' || !c.is_control() {
            out.push(c);
        }
    }
    out
}

/// The most of a build's output read back for its reason.
const OUTPUT_TAIL: u64 = 64 * 1024;

/// How long the shell's start-up files (`.zshrc` and the like) may take to say its PATH.
const START_TIMEOUT: Duration = Duration::from_secs(30);

/// The marks the shell prints its PATH between, on a line of their own.
const PATH_OPEN: &str = "<yoke-path>";
const PATH_CLOSE: &str = "</yoke-path>";

/// The PATH in what the shell printed: the last one between `PATH_OPEN` and `PATH_CLOSE`, since
/// its start-up files print what they like before it.
fn printed_path(printed: &str) -> Option<String> {
    let start = printed.rfind(PATH_OPEN)? + PATH_OPEN.len();
    let len = printed[start..].find(PATH_CLOSE)?;
    Some(printed[start..start + len].to_string()).filter(|p| !p.trim().is_empty())
}

/// Runs `command` as the child it is, in a session of its own (so it leads its own process group,
/// and an interactive shell never finds Yoke's terminal to stop itself on), with what it prints going
/// to a file no one else can open (a pipe left unread would stall one that prints a lot), until
/// it exits, Stop, or `within` passes. Whatever it started goes with it either way. Answers its
/// exit and what it printed (the last `OUTPUT_TAIL`), or `Err(None)` past `within`.
fn run_watched(
    mut command: std::process::Command,
    within: Duration,
    stopped: &dyn Fn() -> bool,
) -> Result<(std::process::ExitStatus, String), Option<String>> {
    use std::io::{Read, Seek, SeekFrom};
    use std::os::unix::process::CommandExt;
    use wait_timeout::ChildExt;
    let couldnt = || Some("The Worker's build couldn't start.".to_string());
    let mut log = tempfile::tempfile().map_err(|_| couldnt())?;
    let (stdout, stderr) = match (log.try_clone(), log.try_clone()) {
        (Ok(a), Ok(b)) => (a, b),
        _ => return Err(couldnt()),
    };
    command
        .stdin(std::process::Stdio::null())
        .stdout(stdout)
        .stderr(stderr);
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut child = command.spawn().map_err(|_| couldnt())?;
    let group = child.id() as i32;
    let end = |child: &mut std::process::Child| {
        // SAFETY: signals only the child's own group, which `setsid` made for it above.
        unsafe { libc::killpg(group, libc::SIGKILL) };
        let _ = child.wait();
    };
    let deadline = std::time::Instant::now() + within;
    loop {
        match child.wait_timeout(Duration::from_millis(50)) {
            Ok(Some(status)) => {
                end(&mut child);
                // Read once nothing of the group can write any more.
                let end_at = log.seek(SeekFrom::End(0)).unwrap_or(0);
                let _ = log.seek(SeekFrom::Start(end_at.saturating_sub(OUTPUT_TAIL)));
                let mut bytes = Vec::new();
                let _ = log.read_to_end(&mut bytes);
                return Ok((status, String::from_utf8_lossy(&bytes).into_owned()));
            }
            Ok(None) if stopped() => {
                end(&mut child);
                return Err(Some(
                    "Everything is stopped. Resume to deploy a preview.".into(),
                ));
            }
            Ok(None) if std::time::Instant::now() >= deadline => {
                end(&mut child);
                return Err(None);
            }
            Ok(None) => {}
            Err(_) => {
                end(&mut child);
                return Err(Some(
                    "The Worker's build couldn't be watched, so Yoke stopped it.".into(),
                ));
            }
        }
    }
}

/// The PATH the person's shell sets up as an interactive login shell started in `folder`, which
/// is what their Terminal finds node by there (nvm and the like set it in `.zshrc`, not only in a
/// profile, and some pick the node a folder's `.nvmrc` names). Only `printf` runs in the shell:
/// whatever its start-up files do, the build itself never runs there.
fn shell_path(
    shell: &str,
    folder: &Path,
    within: Duration,
    stopped: &dyn Fn() -> bool,
) -> Result<String, String> {
    let mut command = std::process::Command::new(shell);
    command
        .current_dir(folder)
        .arg("-ilc")
        .arg(format!(
            "printf '\\n%s%s%s\\n' '{PATH_OPEN}' \"$PATH\" '{PATH_CLOSE}'"
        ))
        .env_clear()
        .envs(crate::exec::child_env(&crate::exec::path_for(&[])));
    let unread = || {
        format!("Yoke couldn't read the PATH your shell ({shell}) sets up: it started as a login shell running a command (-ilc) and ended without printing it.")
    };
    match run_watched(command, within, stopped) {
        Ok((_, printed)) => printed_path(&printed).ok_or_else(unread),
        Err(Some(why)) => Err(why),
        Err(None) => Err(format!(
            "Your shell's start-up files (such as .zshrc) took over {} seconds, so Yoke stopped before the Worker's build ran.",
            within.as_secs()
        )),
    }
}

/// Runs the project's own wrangler with the PATH the person's shell sets up (`shell_path`), so
/// it finds the node their Terminal does, to bundle the Worker into `out`. Nothing is uploaded:
/// `--dry-run` stops before. The build runs in a process group of its own, so Stop or the
/// timeout ends whatever it started too (a config's build command, esbuild).
fn build(
    folder: &Path,
    config: &Path,
    out: &Path,
    stopped: &dyn Fn() -> bool,
) -> Result<(), String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    build_in(&shell, START_TIMEOUT, folder, config, out, stopped)
}

/// `build`, with `shell`'s PATH, whose start-up files get `start_within` to say it.
fn build_in(
    shell: &str,
    start_within: Duration,
    folder: &Path,
    config: &Path,
    out: &Path,
    stopped: &dyn Fn() -> bool,
) -> Result<(), String> {
    let Some(wrangler) = find_wrangler(folder) else {
        return Err(
            "This Worker project's packages aren't installed: install them (with wrangler), then deploy."
                .into(),
        );
    };
    // The config is one of `CONFIGS`, in `folder`.
    let config = config
        .file_name()
        .filter(|n| CONFIGS.contains(&n.to_string_lossy().as_ref()))
        .ok_or("Couldn't make a folder for the Worker's build.")?;
    let path = shell_path(shell, folder, start_within, stopped)?;
    let mut command = std::process::Command::new(&wrangler);
    command
        .args(["deploy", "--dry-run", "--outdir"])
        .arg(out)
        .arg("--config")
        .arg(config)
        .current_dir(folder)
        .env_clear()
        .envs(crate::exec::child_env(&path))
        .envs([
            ("CI", "1"),
            ("NO_COLOR", "1"),
            ("WRANGLER_SEND_METRICS", "false"),
            ("WRANGLER_HIDE_BANNER", "true"),
        ]);
    match run_watched(command, BUILD_TIMEOUT, stopped) {
        Ok((status, _)) if status.success() => Ok(()),
        Ok((status, printed)) => Err(build_failure(status.code(), &printed)),
        Err(Some(why)) => Err(why),
        Err(None) => Err("The Worker's build took over 5 minutes, so Yoke stopped it.".into()),
    }
}

/// A Worker project, built and ready to send: the `worker` part of the relay's bundle, and its
/// assets.
pub struct Built {
    pub worker: serde_json::Value,
    pub assets: Bundle,
}

/// The folder a config's assets are in, when it holds a static site: what a config with no Worker
/// (`main`) publishes.
pub fn static_dir(folder: &Path, settings: &Settings) -> Option<PathBuf> {
    let directory = settings.assets.as_ref()?.directory.as_deref()?;
    assets_dir(folder, directory)
        .ok()
        .filter(|d| crate::site_deploy::is_site(d))
}

/// Bundles the Worker project in `folder` with its config at `config`, then reads its assets,
/// which the build may have written.
pub fn prepare(
    folder: &Path,
    config: &Path,
    settings: &Settings,
    stopped: &dyn Fn() -> bool,
) -> Result<Built, String> {
    let main = precheck(settings)?;
    let out = tempfile::tempdir().map_err(|_| "Couldn't make a folder for the Worker's build.")?;
    build(folder, config, out.path(), stopped)?;
    let modules = read_built(out.path())?;
    if !modules.iter().any(|(n, _)| *n == main) {
        return Err(format!("The Worker's build made no {main}."));
    }
    let assets = settings.assets.clone().unwrap_or_default();
    let files = match assets.directory.as_deref() {
        Some(d) => bundle(&assets_dir(folder, d)?)?,
        None => Bundle::default(),
    };
    // The relay counts the Worker's code and its assets toward one 10 MB.
    let total: u64 = modules.iter().map(|(_, b)| b.len() as u64).sum::<u64>()
        + files.files.iter().map(|(_, b)| b.len() as u64).sum::<u64>();
    if total > crate::site_deploy::MAX_BYTES {
        return Err(
            "The Worker's code and its assets come to more than 10 MB, the most a preview can hold."
                .into(),
        );
    }
    // The relay gives an assets binding only to a Worker with files to serve under it.
    if assets.binding.is_some() && files.files.is_empty() {
        return Err(
            "The Worker's config names an assets binding but its assets folder has no files to publish."
                .into(),
        );
    }
    Ok(Built {
        worker: worker_part(settings, &main, &modules),
        assets: files,
    })
}

/// The `worker` part of the bundle the relay reads (`parseBundle` in `relay/src/deploy.ts`).
fn worker_part(
    settings: &Settings,
    main: &str,
    modules: &[(String, Vec<u8>)],
) -> serde_json::Value {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    // The relay refuses a flag named twice; wrangler doesn't mind.
    let mut flags: Vec<&String> = Vec::new();
    for f in &settings.compatibility_flags {
        if !flags.contains(&f) {
            flags.push(f);
        }
    }
    let mut worker = serde_json::json!({
        "main": main,
        "modules": modules.iter().map(|(n, b)| serde_json::json!({ "name": n, "data": b64.encode(b) })).collect::<Vec<_>>(),
        "compatibility_flags": flags,
    });
    if let Some(date) = &settings.compatibility_date {
        worker["compatibility_date"] = date.as_str().into();
    }
    if let Some(vars) = settings
        .vars
        .as_ref()
        .filter(|v| v.as_object().is_some_and(|o| !o.is_empty()))
    {
        worker["vars"] = vars.clone();
    }
    if let Some(a) = &settings.assets {
        let mut assets = serde_json::Map::new();
        for (key, value) in [
            ("binding", &a.binding),
            ("html_handling", &a.html_handling),
            ("not_found_handling", &a.not_found_handling),
        ] {
            if let Some(v) = value {
                assets.insert(key.into(), v.as_str().into());
            }
        }
        if let Some(first) = &a.run_worker_first {
            assets.insert("run_worker_first".into(), first.clone());
        }
        worker["assets"] = assets.into();
    }
    worker
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, text: &str) {
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn finds_the_config_wrangler_prefers_and_never_a_linked_one() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(config_of(dir.path()), None);
        write(dir.path(), "wrangler.toml", "main = \"a.ts\"");
        assert_eq!(
            config_of(dir.path()),
            Some(dir.path().join("wrangler.toml"))
        );
        write(dir.path(), "wrangler.jsonc", "{}");
        assert_eq!(
            config_of(dir.path()),
            Some(dir.path().join("wrangler.jsonc"))
        );
        let linked = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(
            dir.path().join("wrangler.toml"),
            linked.path().join("wrangler.json"),
        )
        .unwrap();
        assert_eq!(config_of(linked.path()), None);
    }

    #[test]
    fn reads_toml_and_jsonc_configs_alike() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "wrangler.toml",
            "name = \"demo\"\nmain = \"src/worker.ts\"\ncompatibility_date = \"2026-10-01\"\ncompatibility_flags = [\"nodejs_compat\"]\n[assets]\ndirectory = \"./public\"\nbinding = \"STATIC\"\nnot_found_handling = \"single-page-application\"\n[vars]\nURL = \"https://a.example/*not a comment*/\"\n",
        );
        write(
            dir.path(),
            "wrangler.jsonc",
            "{\n  // the Worker\n  \"name\": \"demo\", /* entry */ \"main\": \"src/worker.ts\",\n  \"compatibility_date\": \"2026-10-01\",\n  \"compatibility_flags\": [\"nodejs_compat\",],\n  \"assets\": { \"directory\": \"./public\", \"binding\": \"STATIC\", \"not_found_handling\": \"single-page-application\", },\n  \"vars\": { \"URL\": \"https://a.example/*not a comment*/\" },\n}\n",
        );
        let expected = Settings {
            main: Some("src/worker.ts".into()),
            compatibility_date: Some("2026-10-01".into()),
            compatibility_flags: vec!["nodejs_compat".into()],
            assets: Some(Assets {
                directory: Some("./public".into()),
                binding: Some("STATIC".into()),
                not_found_handling: Some("single-page-application".into()),
                ..Assets::default()
            }),
            vars: Some(serde_json::json!({ "URL": "https://a.example/*not a comment*/" })),
            no_bundle: false,
            secrets: None,
            bindings: vec![],
        };
        assert_eq!(
            read_settings(&dir.path().join("wrangler.toml")).unwrap(),
            expected
        );
        assert_eq!(
            read_settings(&dir.path().join("wrangler.jsonc")).unwrap(),
            expected
        );
        assert_eq!(
            plain_json("{\"a\": \"x // y, }\", \"b\": [1, 2,],}"),
            "{\"a\": \"x // y, }\", \"b\": [1, 2]}"
        );
    }

    #[test]
    fn refuses_settings_the_relay_cant_honour_before_building() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "wrangler.toml",
            "main = \"a.ts\"\ncompatibility_date = \"2026-10-01\"\ncompatibility_flags = [\"unsafe_eval\"]\n",
        );
        let checked = |dir: &Path| check(&read_settings(&dir.join("wrangler.toml")).unwrap());
        assert_eq!(
            checked(dir.path()).unwrap_err(),
            "Yoke can't host a Worker with the compatibility flag unsafe_eval yet."
        );
        write(
            dir.path(),
            "wrangler.toml",
            "main = \"a.ts\"\ncompatibility_date = \"2026-10-01\"\n[assets]\ndirectory = \"p\"\nrun_worker_first = [\"/api/*\"]\n",
        );
        assert_eq!(
            checked(dir.path()).unwrap_err(),
            "Yoke can host run_worker_first only as true or false for now."
        );
        write(
            dir.path(),
            "wrangler.toml",
            "main = \"a.ts\"\ncompatibility_date = \"2026-10-01\"\nvars = {}\nkv_namespaces = []\n",
        );
        assert_eq!(checked(dir.path()), Ok(()));
        write(
            dir.path(),
            "wrangler.toml",
            "main = \"a.ts\"\ncompatibility_date = \"2026-10-01\"\n[[kv_namespaces]]\nbinding = \"CACHE\"\nid = \"abc\"\n",
        );
        assert_eq!(
            checked(dir.path()).unwrap_err(),
            "This Worker's config sets kv_namespaces: Yoke can host a Worker with no bindings but its assets and plain-text vars for now."
        );
        write(dir.path(), "wrangler.toml", "main = [");
        assert_eq!(
            read_settings(&dir.path().join("wrangler.toml")).unwrap_err(),
            "wrangler.toml couldn't be read as a wrangler config."
        );
    }

    #[test]
    fn takes_the_built_modules_and_leaves_out_wranglers_readme_and_source_maps() {
        let out = tempfile::tempdir().unwrap();
        write(out.path(), "README.md", "built");
        write(out.path(), "worker.js", "export default {}");
        write(out.path(), "worker.js.map", "{}");
        write(out.path(), "chunks/a.mjs", "export const a = 1");
        write(out.path(), "add.wasm", "\0asm");
        let names: Vec<String> = read_built(out.path())
            .unwrap()
            .into_iter()
            .map(|(n, _)| n)
            .collect();
        assert_eq!(names, ["add.wasm", "chunks/a.mjs", "worker.js"]);
        write(out.path(), "page.html", "<p>");
        write(out.path(), "data.bin", "x");
        assert_eq!(read_built(out.path()).unwrap().len(), 5);
        write(out.path(), "Upper.JS", "x");
        assert_eq!(
            read_built(out.path()).unwrap_err(),
            "The Worker's build made Upper.JS, a kind of module Yoke can't host yet."
        );
        std::fs::remove_file(out.path().join("Upper.JS")).unwrap();
        write(out.path(), "data.dat", "x");
        assert_eq!(
            read_built(out.path()).unwrap_err(),
            "The Worker's build made data.dat, a kind of module Yoke can't host yet."
        );
        assert_eq!(
            main_module("src/worker.ts", false).as_deref(),
            Some("worker.js")
        );
        assert_eq!(main_module("index.mjs", false).as_deref(), Some("index.js"));
    }

    /// An executable `name` in `dir` running `script` with `/bin/sh`.
    fn script(dir: &Path, name: &str, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, format!("#!/bin/sh\n{script}")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    /// A stand-in for the person's shell that runs its command and nothing else: no start-up files,
    /// so no test depends on the profile of the Mac it runs on.
    fn plain_shell(dir: &Path) -> String {
        script(dir, "plain-shell", "eval \"$2\"\n")
            .to_string_lossy()
            .into_owned()
    }

    /// A stand-in wrangler that writes `index.js` into the `--outdir` it is given.
    const BUILDS: &str = "while [ $# -gt 0 ]; do [ \"$1\" = --outdir ] && out=$2; shift; done\necho built > \"$out/index.js\"\n";

    #[test]
    fn builds_with_the_wrangler_a_monorepo_installs_at_its_root() {
        let repo = tempfile::tempdir().unwrap();
        std::fs::create_dir(repo.path().join(".git")).unwrap();
        write(
            repo.path(),
            "package.json",
            "{\"workspaces\": [\"packages/*\"]}",
        );
        script(repo.path(), "node_modules/.bin/wrangler", BUILDS);
        let site = repo.path().join("packages/site");
        write(&site, "wrangler.toml", "main = \"src/index.ts\"");
        let out = tempfile::tempdir().unwrap();
        let tools = tempfile::tempdir().unwrap();
        let sh = plain_shell(tools.path());
        build_in(
            &sh,
            START_TIMEOUT,
            &site,
            &site.join("wrangler.toml"),
            out.path(),
            &|| false,
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(out.path().join("index.js")).unwrap(),
            "built\n"
        );

        let refused = |site: &Path| {
            build_in(
                &sh,
                START_TIMEOUT,
                site,
                &site.join("wrangler.toml"),
                out.path(),
                &|| false,
            )
            .unwrap_err()
        };
        let uninstalled =
            "This Worker project's packages aren't installed: install them (with wrangler), then deploy.";

        // Outside a repository, a wrangler in a folder above isn't the project's.
        let loose = tempfile::tempdir().unwrap();
        script(loose.path(), "node_modules/.bin/wrangler", BUILDS);
        let site = loose.path().join("site");
        write(&site, "wrangler.toml", "main = \"src/index.ts\"");
        assert_eq!(refused(&site), uninstalled);

        // Nor is one reached through a link from inside a repository that has one.
        std::os::unix::fs::symlink(&site, repo.path().join("packages/linked")).unwrap();
        assert_eq!(refused(&repo.path().join("packages/linked")), uninstalled);

        // Nor one at a repository's root with no package.json there, as a home folder kept in git
        // has.
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join(".git")).unwrap();
        script(home.path(), "node_modules/.bin/wrangler", BUILDS);
        let site = home.path().join("Projects/site");
        write(&site, "wrangler.toml", "main = \"src/index.ts\"");
        assert_eq!(refused(&site), uninstalled);
    }

    #[test]
    fn builds_with_the_path_an_interactive_login_shell_sets_up() {
        let project = tempfile::tempdir().unwrap();
        let folder = project.path().canonicalize().unwrap();
        script(
            &folder,
            "node_modules/.bin/wrangler",
            &format!(
                "echo \"$PATH\" > '{0}/path'\npwd > '{0}/pwd'\n{BUILDS}",
                folder.display()
            ),
        );
        write(&folder, "wrangler.toml", "main = \"src/index.ts\"");
        write(&folder, ".nvmrc", "22.19.0");
        let flags = folder.join("flags");
        let stat = folder.join("stat");
        // A .zshrc whose nvm hook puts the node a folder's .nvmrc names first, then moves to
        // another folder.
        let shell = script(
            &folder,
            "shell",
            &format!(
                "echo \"$1\" > '{}'\nps -o stat= -p $$ > '{}'\n[ -f .nvmrc ] && PATH=\"/Users/x/.nvm/versions/node/v22.19.0/bin:$PATH\"\nexport PATH\ncd /\neval \"$2\"\n",
                flags.display(),
                stat.display()
            ),
        );
        let out = tempfile::tempdir().unwrap();
        build_in(
            shell.to_str().unwrap(),
            START_TIMEOUT,
            &folder,
            &folder.join("wrangler.toml"),
            out.path(),
            &|| false,
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(flags).unwrap(), "-ilc\n");
        // It leads a session of its own, so an interactive shell can't stop itself on the
        // terminal Yoke was started from.
        let stat = std::fs::read_to_string(stat).unwrap();
        assert!(stat.contains('s'), "{stat}");
        let path = std::fs::read_to_string(folder.join("path")).unwrap();
        assert!(
            path.starts_with("/Users/x/.nvm/versions/node/v22.19.0/bin:"),
            "{path}"
        );
        assert_eq!(
            std::fs::read_to_string(folder.join("pwd")).unwrap(),
            format!("{}\n", folder.display())
        );
        assert_eq!(
            std::fs::read_to_string(out.path().join("index.js")).unwrap(),
            "built\n"
        );
    }

    #[test]
    fn stops_the_whole_build_whatever_the_shell_does_with_process_groups() {
        let project = tempfile::tempdir().unwrap();
        write(project.path(), "wrangler.toml", "main = \"src/index.ts\"");
        let pid = project.path().join("pid");
        // A build whose own child (esbuild, a config's build command) outlives it if left.
        script(
            project.path(),
            "node_modules/.bin/wrangler",
            &format!(
                "sleep 600 &\necho $! > '{0}.part'\nmv '{0}.part' '{0}'\nwait\n",
                pid.display()
            ),
        );
        // bash -i turns job control on, and runs each job in a process group of its own.
        let shell = script(
            project.path(),
            "shell",
            "exec /bin/bash -c 'set -m; eval \"$1\"' bash \"$2\"\n",
        );
        let out = tempfile::tempdir().unwrap();
        let started = || pid.exists();
        assert_eq!(
            build_in(
                shell.to_str().unwrap(),
                START_TIMEOUT,
                project.path(),
                &project.path().join("wrangler.toml"),
                out.path(),
                &started,
            )
            .unwrap_err(),
            "Everything is stopped. Resume to deploy a preview."
        );
        let pid: i32 = std::fs::read_to_string(&pid)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let gone = || unsafe { libc::kill(pid, 0) } != 0;
        let by = std::time::Instant::now() + Duration::from_secs(5);
        while !gone() && std::time::Instant::now() < by {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(gone(), "the build's child {pid} is still running");
    }

    #[test]
    fn says_why_a_build_failed() {
        let project = tempfile::tempdir().unwrap();
        write(project.path(), "wrangler.toml", "main = \"src/index.mjs\"");
        // What wrangler 4 prints for an import it can't find, colour codes included.
        script(
            project.path(),
            "node_modules/.bin/wrangler",
            "printf '\\n\\033[31m✘ \\033[41;31m[\\033[41;97mERROR\\033[41;31m]\\033[0m \\033[1mBuild failed with 1 error:\\033[0m\\n\\n' >&2\nprintf '  \\033[31m✘ \\033[41;31m[\\033[41;97mERROR\\033[41;31m]\\033[0m \\033[1mCould not resolve \"nope\"\\033[0m\\n\\n      src/index.mjs:1:14:\\n' >&2\nexit 1\n",
        );
        let out = tempfile::tempdir().unwrap();
        let tools = tempfile::tempdir().unwrap();
        let sh = plain_shell(tools.path());
        let built = |p: &Path| {
            build_in(
                &sh,
                START_TIMEOUT,
                p,
                &p.join("wrangler.toml"),
                out.path(),
                &|| false,
            )
            .unwrap_err()
        };
        assert_eq!(
            built(project.path()),
            "The Worker didn't build. Wrangler said: Could not resolve \"nope\""
        );

        script(
            project.path(),
            "node_modules/.bin/wrangler",
            "echo 'Wrangler requires at least Node.js v22.19.0. You are using v16.15.0. Please update your version of Node.js.' >&2\necho >&2\necho 'Consider using a Node.js version manager such as https://volta.sh/ or https://github.com/nvm-sh/nvm.' >&2\nexit 1\n",
        );
        assert_eq!(
            built(project.path()),
            "The Worker didn't build. Wrangler said: Wrangler requires at least Node.js v22.19.0. You are using v16.15.0. Please update your version of Node.js."
        );

        // `env` answers 127 when the wrangler script's node isn't on the shell's PATH.
        script(
            project.path(),
            "node_modules/.bin/wrangler",
            "echo 'env: node: No such file or directory' >&2\nexit 127\n",
        );
        assert_eq!(
            built(project.path()),
            "The Worker's build couldn't find node on the PATH your shell sets up. A version manager that loads node only when you first type it doesn't put it there: have it add node to the PATH, then deploy."
        );

        script(
            project.path(),
            "node_modules/.bin/wrangler",
            "echo something else >&2\nexit 1\n",
        );
        assert_eq!(
            built(project.path()),
            "The Worker didn't build. Run the project's wrangler build in it to see why."
        );
    }

    #[test]
    fn never_takes_what_the_shell_prints_or_answers_for_the_builds() {
        let project = tempfile::tempdir().unwrap();
        write(project.path(), "wrangler.toml", "main = \"src/index.ts\"");
        script(
            project.path(),
            "node_modules/.bin/wrangler",
            "echo 'Segmentation fault' >&2\nexit 139\n",
        );
        let out = tempfile::tempdir().unwrap();
        let config = project.path().join("wrangler.toml");
        let built = |shell: &Path| {
            build_in(
                shell.to_str().unwrap(),
                START_TIMEOUT,
                project.path(),
                &config,
                out.path(),
                &|| false,
            )
            .unwrap_err()
        };
        let unknown = "The Worker didn't build. Run the project's wrangler build in it to see why.";
        // A .zshrc whose plugin manager complains, then a build that fails with no [ERROR] line.
        let before = script(
            project.path(),
            "before",
            "echo '[ERROR] zplug: plugin not found' >&2\neval \"$2\"\n",
        );
        assert_eq!(built(&before), unknown);
        // An EXIT trap or .zlogout that prints, and answers 0.
        let after = script(
            project.path(),
            "after",
            "eval \"$2\"\necho '[ERROR] from .zlogout' >&2\nexit 0\n",
        );
        assert_eq!(built(&after), unknown);
    }

    #[test]
    fn says_when_the_shell_never_says_its_path() {
        let project = tempfile::tempdir().unwrap();
        write(project.path(), "wrangler.toml", "main = \"src/index.ts\"");
        let ran = project.path().join("ran");
        script(
            project.path(),
            "node_modules/.bin/wrangler",
            &format!("touch '{}'\n", ran.display()),
        );
        let out = tempfile::tempdir().unwrap();
        let config = project.path().join("wrangler.toml");
        let built_within = |shell: &Path, within: Duration| {
            build_in(
                shell.to_str().unwrap(),
                within,
                project.path(),
                &config,
                out.path(),
                &|| false,
            )
        };
        let built = |shell: &Path| built_within(shell, START_TIMEOUT);

        // A .zshrc that waits on something that never answers.
        let hangs = script(project.path(), "hangs", "sleep 600\n");
        let began = std::time::Instant::now();
        assert_eq!(
            built_within(&hangs, Duration::from_secs(2)).unwrap_err(),
            "Your shell's start-up files (such as .zshrc) took over 2 seconds, so Yoke stopped before the Worker's build ran."
        );
        assert!(began.elapsed() < Duration::from_secs(10));

        // A .zshrc that exits, with an error or none, and a shell that can't take -ilc (tcsh).
        for (name, text) in [
            ("exits", "echo 'zsh: parse error' >&2\nexit 1\n"),
            ("quits", "exit 0\n"),
            ("tcsh", "echo \"Unknown option: \\`-lc'\" >&2\nexit 1\n"),
        ] {
            let shell = script(project.path(), name, text);
            assert_eq!(
                built(&shell).unwrap_err(),
                format!("Yoke couldn't read the PATH your shell ({}) sets up: it started as a login shell running a command (-ilc) and ended without printing it.", shell.display()),
                "{name}"
            );
        }
        assert!(!ran.exists());

        // A .zshrc that prints without ending its line (iTerm2's shell integration does): its
        // PATH is still read, and the build runs.
        let marks = script(
            project.path(),
            "marks",
            "printf '\\033]1337;X\\007'\neval \"$2\"\n",
        );
        built(&marks).unwrap();
        assert!(ran.exists());
    }

    #[test]
    fn reads_the_last_path_the_shell_printed() {
        assert_eq!(
            printed_path("motd <yoke-path>/fake</yoke-path>\n\x1b]1337;X\x07\n<yoke-path>/usr/bin:/bin</yoke-path>\n")
                .as_deref(),
            Some("/usr/bin:/bin")
        );
        assert_eq!(printed_path("<yoke-path></yoke-path>\n"), None);
        assert_eq!(printed_path("<yoke-path>/usr/bin"), None);
    }

    #[test]
    fn expects_an_unbundled_main_by_its_own_name() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "wrangler.toml",
            "main = \"src/index.mjs\"\ncompatibility_date = \"2025-01-01\"\nno_bundle = true",
        );
        let settings = read_settings(&dir.path().join("wrangler.toml")).unwrap();
        assert_eq!(precheck(&settings).as_deref(), Ok("index.mjs"));
        write(
            dir.path(),
            "wrangler.jsonc",
            "{ \"main\": \"src/index.mjs\", \"compatibility_date\": \"2025-01-01\", // as wrangler writes it\n \"no_bundle\": false }",
        );
        let settings = read_settings(&dir.path().join("wrangler.jsonc")).unwrap();
        assert_eq!(precheck(&settings).as_deref(), Ok("index.js"));
    }

    #[test]
    fn reads_assets_only_from_a_folder_inside_the_project() {
        let project = tempfile::tempdir().unwrap();
        write(project.path(), "public/index.html", "<h1>hi</h1>");
        write(project.path(), "public/.env", "KEY=1");
        assert_eq!(
            assets_dir(project.path(), "./public").unwrap(),
            project.path().join("public").canonicalize().unwrap()
        );
        assert_eq!(
            assets_dir(project.path(), "../").unwrap_err(),
            "The assets folder ../ isn't inside this project."
        );
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), project.path().join("linked")).unwrap();
        assert_eq!(
            assets_dir(project.path(), "linked").unwrap_err(),
            "The assets folder linked isn't inside this project."
        );
        write(project.path(), "node_modules/pkg/index.html", "x");
        assert_eq!(
            assets_dir(project.path(), "node_modules/pkg").unwrap_err(),
            "Yoke never publishes from a folder called node_modules. Pick another assets folder."
        );
        write(project.path(), "secrets/index.html", "x");
        std::os::unix::fs::symlink(project.path().join("secrets"), project.path().join("site"))
            .unwrap();
        assert_eq!(
            assets_dir(project.path(), "site").unwrap_err(),
            "Yoke never publishes from a folder called secrets. Pick another assets folder."
        );
        assert_eq!(
            assets_dir(project.path(), "dist").unwrap_err(),
            "The assets folder dist doesn't exist yet: build the project first."
        );
        assert_eq!(
            assets_dir(project.path(), ".").unwrap_err(),
            "The assets folder . is the whole project: name the folder its site files are in."
        );
    }

    #[test]
    fn sends_the_settings_the_config_chose_and_only_those() {
        let settings = Settings {
            main: Some("src/worker.ts".into()),
            compatibility_date: Some("2026-10-01".into()),
            compatibility_flags: vec!["nodejs_compat".into()],
            assets: Some(Assets {
                directory: Some("public".into()),
                binding: Some("STATIC".into()),
                run_worker_first: Some(serde_json::Value::Bool(true)),
                ..Assets::default()
            }),
            vars: None,
            secrets: None,
            no_bundle: false,
            bindings: vec![],
        };
        let part = worker_part(
            &settings,
            "worker.js",
            &[("worker.js".into(), b"hi".to_vec())],
        );
        assert_eq!(
            part,
            serde_json::json!({
                "main": "worker.js",
                "modules": [{ "name": "worker.js", "data": "aGk=" }],
                "compatibility_date": "2026-10-01",
                "compatibility_flags": ["nodejs_compat"],
                "assets": { "binding": "STATIC", "run_worker_first": true },
            })
        );
        let bare = worker_part(&Settings::default(), "index.js", &[]);
        assert_eq!(
            bare,
            serde_json::json!({ "main": "index.js", "modules": [], "compatibility_flags": [] })
        );
    }

    #[test]
    fn refuses_a_project_whose_packages_arent_installed_without_running_anything() {
        let project = tempfile::tempdir().unwrap();
        write(
            project.path(),
            "wrangler.toml",
            "main = \"src/index.ts\"\ncompatibility_date = \"2026-10-01\"\n",
        );
        let config = project.path().join("wrangler.toml");
        let err = prepare(
            project.path(),
            &config,
            &read_settings(&config).unwrap(),
            &|| false,
        )
        .err()
        .unwrap();
        assert_eq!(
            err,
            "This Worker project's packages aren't installed: install them (with wrangler), then deploy."
        );
        write(project.path(), "wrangler.toml", "name = \"x\"\n");
        assert_eq!(
            prepare(
                project.path(),
                &config,
                &read_settings(&config).unwrap(),
                &|| false
            )
            .err()
            .unwrap(),
            "The wrangler config names no main module for the Worker."
        );
    }
    /// Settings for `main = "a.ts"` and today's compatibility date, with `extra` lines added.
    fn checked_toml(extra: &str) -> Result<(), String> {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "wrangler.toml",
            &format!("main = \"a.ts\"\ncompatibility_date = \"2026-10-01\"\n{extra}"),
        );
        let settings = read_settings(&dir.path().join("wrangler.toml")).unwrap();
        check_on(&settings, day_number("2026-12-20").unwrap())
    }

    #[test]
    fn takes_only_a_real_compatibility_date_no_later_than_today() {
        let on = |date: Option<&str>| {
            let settings = Settings {
                main: Some("a.ts".into()),
                compatibility_date: date.map(String::from),
                ..Settings::default()
            };
            check_on(&settings, day_number("2026-12-20").unwrap())
        };
        assert_eq!(on(Some("2026-12-20")), Ok(()));
        assert_eq!(on(Some("2024-02-29")), Ok(()));
        assert_eq!(
            on(Some("2026-12-21")).unwrap_err(),
            "The Worker's compatibility_date 2026-12-21 is later than today: set today's date or an earlier one."
        );
        for bad in [
            "2025-02-29",
            "2026-13-01",
            "2026-04-31",
            "2026-1-01",
            "20261201xx",
            "+026-12-01",
        ] {
            assert_eq!(
                on(Some(bad)).unwrap_err(),
                format!("The Worker's compatibility_date {bad} isn't a date (YYYY-MM-DD).")
            );
        }
        assert_eq!(
            on(None).unwrap_err(),
            "The wrangler config sets no compatibility_date for the Worker."
        );
        assert_eq!(day_number("1970-01-01"), Some(0));
        assert_eq!(day_number("2000-03-01"), Some(11_017));
        assert!(today() > day_number("2026-01-01").unwrap());
    }

    #[test]
    fn takes_the_relays_flags_and_plain_text_vars_only() {
        assert_eq!(
            checked_toml("compatibility_flags = [\"nodejs_compat\", \"no_nodejs_compat_v2\"]\n"),
            Ok(())
        );
        assert_eq!(
            checked_toml("compatibility_flags = [\"nodejs_compat_v2\", \"no_nodejs_compat_v2\"]\n")
                .unwrap_err(),
            "The Worker's config sets both nodejs_compat_v2 and no_nodejs_compat_v2: keep one."
        );
        assert_eq!(
            checked_toml("[vars]\nAPI_URL = \"https://a.example\"\n_x = \"\"\n"),
            Ok(())
        );
        assert_eq!(
            checked_toml("[vars]\nLIMIT = 5\n").unwrap_err(),
            "The Worker's variable LIMIT isn't text: Yoke can host only plain-text vars for now."
        );
        assert_eq!(
            checked_toml("[vars.CONFIG]\na = \"b\"\n").unwrap_err(),
            "The Worker's variable CONFIG isn't text: Yoke can host only plain-text vars for now."
        );
        assert_eq!(
            checked_toml("[vars]\n\"api-url\" = \"x\"\n").unwrap_err(),
            "Yoke can't host a variable named api-url."
        );
        assert_eq!(
            checked_toml(
                "[assets]\ndirectory = \"p\"\nbinding = \"STATIC\"\n[vars]\nSTATIC = \"x\"\n"
            )
            .unwrap_err(),
            "Yoke can't host a variable named STATIC."
        );
        assert_eq!(
            checked_toml("[assets]\ndirectory = \"p\"\nbinding = \"my-files\"\n").unwrap_err(),
            "Yoke can't host an assets binding named my-files: use letters, numbers and _."
        );
        // The relay counts a string's length as JavaScript does: an emoji is two.
        let at =
            |n: usize, unit: &str| checked_toml(&format!("[vars]\nV = \"{}\"\n", unit.repeat(n)));
        assert_eq!(at(1024, "a"), Ok(()));
        assert_eq!(at(512, "\u{1F600}"), Ok(()));
        assert_eq!(
            at(513, "\u{1F600}").unwrap_err(),
            "The Worker's variable V is over 1024 characters, the longest Yoke can host."
        );
        let many: String = (0..51).map(|i| format!("V{i} = \"x\"\n")).collect();
        assert_eq!(
            checked_toml(&format!("[vars]\n{many}")).unwrap_err(),
            "The Worker's config sets more than 50 vars, the most Yoke can host."
        );
        let fifty: String = (0..50).map(|i| format!("V{i} = \"x\"\n")).collect();
        assert_eq!(checked_toml(&format!("[vars]\n{fifty}")), Ok(()));
    }

    #[test]
    fn sends_vars_and_each_flag_once() {
        let settings = Settings {
            main: Some("a.ts".into()),
            compatibility_date: Some("2026-10-01".into()),
            compatibility_flags: vec!["nodejs_compat".into(), "nodejs_compat".into()],
            vars: Some(serde_json::json!({ "API_URL": "https://a.example" })),
            ..Settings::default()
        };
        let part = worker_part(&settings, "a.js", &[]);
        assert_eq!(
            part["compatibility_flags"],
            serde_json::json!(["nodejs_compat"])
        );
        assert_eq!(
            part["vars"],
            serde_json::json!({ "API_URL": "https://a.example" })
        );
        let empty = Settings {
            vars: Some(serde_json::json!({})),
            ..settings
        };
        assert_eq!(worker_part(&empty, "a.js", &[]).get("vars"), None);
    }
    #[test]
    fn reads_a_jsonc_config_whose_trailing_comma_comes_before_a_comment() {
        // The shape create-cloudflare's wrangler.jsonc has once its assets line is uncommented.
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "wrangler.jsonc",
            "{\n  \"main\": \"src/index.ts\",\n  \"compatibility_date\": \"2026-10-01\",\n  \"assets\": { \"directory\": \"./public/\", \"binding\": \"ASSETS\" },\n  /**\n   * Smart Placement\n   */\n  // \"placement\": { \"mode\": \"smart\" },\n}\n",
        );
        let settings = read_settings(&dir.path().join("wrangler.jsonc")).unwrap();
        assert_eq!(settings.main.as_deref(), Some("src/index.ts"));
        assert_eq!(settings.assets.unwrap().binding.as_deref(), Some("ASSETS"));
        assert_eq!(plain_json("[1, /* c */ ]"), "[1  ]");
        assert_eq!(plain_json("{\"a\": 1, // c\n}"), "{\"a\": 1 \n}");
        assert_eq!(plain_json("{\"a\": \"\\\" ,}\"}"), "{\"a\": \"\\\" ,}\"}");
    }

    #[test]
    fn takes_only_the_relays_assets_handling() {
        assert_eq!(
            checked_toml("[assets]\ndirectory = \"p\"\nhtml_handling = \"none\"\nnot_found_handling = \"404-page\"\n"),
            Ok(())
        );
        assert_eq!(
            checked_toml("[assets]\ndirectory = \"p\"\nhtml_handling = \"auto\"\n").unwrap_err(),
            "Yoke can't host the assets setting html_handling = auto: use one of auto-trailing-slash, force-trailing-slash, drop-trailing-slash, none."
        );
        assert_eq!(
            checked_toml("[assets]\ndirectory = \"p\"\nnot_found_handling = \"spa\"\n").unwrap_err(),
            "Yoke can't host the assets setting not_found_handling = spa: use one of none, 404-page, single-page-application."
        );
    }
    #[test]
    fn refuses_an_assets_folder_by_its_name_before_building() {
        let ok = |d: &str| assets_path(d);
        assert_eq!(ok("./public/"), Ok(()));
        assert_eq!(ok("site/dist"), Ok(()));
        assert_eq!(
            ok("../shared").unwrap_err(),
            "The assets folder ../shared isn't inside this project."
        );
        assert_eq!(
            ok("/var/www").unwrap_err(),
            "The assets folder /var/www isn't inside this project."
        );
        assert_eq!(
            ok("./").unwrap_err(),
            "The assets folder ./ is the whole project: name the folder its site files are in."
        );
        assert_eq!(
            ok("build/.cache").unwrap_err(),
            "Yoke never publishes from a folder called .cache. Pick another assets folder."
        );
        assert_eq!(
            ok("Secrets/site").unwrap_err(),
            "Yoke never publishes from a folder called Secrets. Pick another assets folder."
        );
    }

    #[test]
    fn stops_reading_a_build_that_passes_10_mb() {
        let out = tempfile::tempdir().unwrap();
        std::fs::write(out.path().join("worker.js"), "x").unwrap();
        std::fs::write(out.path().join("big.bin"), vec![0u8; 10 * 1024 * 1024]).unwrap();
        assert_eq!(
            read_built(out.path()).unwrap_err(),
            "The Worker's code comes to more than 10 MB, the most a preview can hold."
        );
        std::fs::write(out.path().join("big.bin"), vec![0u8; 10 * 1024 * 1024 - 1]).unwrap();
        assert_eq!(read_built(out.path()).unwrap().len(), 2);
    }
}
