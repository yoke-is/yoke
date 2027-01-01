//! Deploy a local project's static site to a preview URL through the relay's Deploy API
//! (`relay/src/deploy.ts`). Only the files of the site's folder are sent, with the signed-in
//! person's access token; each deploy, rollback and takedown is logged in `deploys.jsonl`, with
//! who did it and the project's commit. Take down undoes a deploy; Roll back re-points the preview
//! to the upload before, and rolling back again undoes that.
//!
//! A project has its own preview and can have named products, each a preview of its own. A
//! preview's id is its project's, or `<project>.<key>` for a named product (`project_of`).
use crate::relay::Token;
use crate::store::{Project, Store};
use base64::Engine;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

/// The relay's limits: more files or bytes than this are refused there, so they're refused here first.
pub const MAX_FILES: usize = 2000;
pub const MAX_BYTES: u64 = 10 * 1024 * 1024;
const LOG: &str = "deploys.jsonl";

/// Why a deploy that a Stop overtook was refused.
pub(crate) const STOPPED: &str = "Everything is stopped. Resume to deploy a preview.";
/// Where a build usually puts a static site, in the order they're tried; "" is the project folder.
const SITE_DIRS: [&str; 5] = ["dist", "build", "out", "public", ""];

/// Files that mark a folder as a code project: its root is source, not a site, so it is never
/// published whole.
const CODE_MARKERS: [&str; 6] = [
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "go.mod",
    "Gemfile",
    "composer.json",
];

fn is_code(folder: &Path) -> bool {
    CODE_MARKERS.iter().any(|m| folder.join(m).exists())
}

/// Whether `dir` has a front page. A linked folder is never used: it could point anywhere on the
/// Mac.
pub(crate) fn is_site(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir())
        && std::fs::symlink_metadata(dir.join("index.html")).is_ok_and(|m| m.is_file())
}

/// The folder whose `index.html` is the site's front page, if the project has one.
pub fn site_dir(folder: &Path) -> Option<PathBuf> {
    let code = is_code(folder);
    SITE_DIRS
        .iter()
        .filter(|d| !(d.is_empty() && code))
        .map(|d| folder.join(d))
        .find(|d| is_site(d))
}

/// The site preview `id` publishes from `folder`. A folder picked for a named product is the site
/// itself when it can be: a built site may have a page at `/build/`, which `site_dir` would take
/// for the whole of it.
pub fn site_of(id: &str, folder: &Path) -> Option<PathBuf> {
    let picked = project_of(id) != id;
    if picked && !is_code(folder) && is_site(folder) {
        return Some(folder.into());
    }
    site_dir(folder)
}

/// A named product: what the person called it, and the folder they picked for it, relative to the
/// project's. Both stay on this Mac, in `deploys.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Named {
    pub name: String,
    pub folder: String,
}

/// The project a preview belongs to. Neither part of a named product's id can hold a dot.
pub fn project_of(id: &str) -> &str {
    id.split('.').next().unwrap_or(id)
}

/// Use the relay's id rules before using an id in a request or a filesystem path.
pub fn valid_id(id: &str) -> bool {
    let valid = |part: &str| {
        (1..=64).contains(&part.len())
            && part
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    };
    id.split_once('.')
        .map_or_else(|| valid(id), |(project, key)| valid(project) && valid(key))
}

fn clean_name(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The id of `project`'s product called `name`. The key is a hash, so the name isn't sent, and one
/// name is always one preview: added again after a failed upload or a takedown, it has the same
/// address and the days already paid for.
fn product_id(project: &str, name: &str) -> String {
    let hash = Sha256::digest(format!("{project}\n{}", name.to_lowercase()));
    let key: String = hash.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("{project}.{key}")
}

/// The most characters a product's name can have.
const MAX_NAME: usize = 40;

/// The product a person is adding to `project`, with the id its preview will have; or why it can't
/// be added. `picked.folder` is the path they chose.
pub fn new_product(
    store: &Store,
    project: &Project,
    picked: &Named,
) -> Result<(String, Named, PathBuf), String> {
    let name = clean_name(&picked.name);
    if name.is_empty() {
        return Err("Give the product a name.".into());
    }
    if name.chars().count() > MAX_NAME {
        return Err(format!("Use a name of {MAX_NAME} characters or fewer."));
    }
    let id = product_id(&project.id, &name);
    if name.to_lowercase() == clean_name(&project.name).to_lowercase() || live(store, &id).is_some()
    {
        return Err(format!("This project already uses the name {name}."));
    }
    let (folder, source) = inside(Path::new(&project.folder), &picked.folder)?;
    Ok((id, Named { name, folder }, source))
}

/// The folder preview `id` is deployed from: its project's, or the one picked for `product`. That
/// one is checked at every deploy, since a folder can be replaced by a link.
pub fn source(project: &Project, id: &str, product: Option<&Named>) -> Result<PathBuf, String> {
    let root = Path::new(&project.folder);
    match product {
        Some(p) => inside(root, &p.folder).map(|(_, source)| source),
        None if project_of(id) == id => Ok(root.into()),
        None => Err("Add this product again to deploy it.".into()),
    }
}

/// Keep the selection relative to its project, and follow its links for the actual upload. Each
/// directory, as picked and as resolved, must be inside the project and allowed in a bundle.
fn inside(root: &Path, picked: &str) -> Result<(String, PathBuf), String> {
    let outside = || "Pick a folder inside this project.".to_string();
    let picked = root.join(picked);
    let real_root = root.canonicalize().map_err(|_| outside())?;
    let picked = picked
        .strip_prefix(root)
        .or_else(|_| picked.strip_prefix(&real_root))
        .map_err(|_| outside())?;
    let allowed = |part: Component<'_>| {
        let Component::Normal(name) = part else {
            return Err(outside());
        };
        let name = name.to_string_lossy();
        if is_private(&name) || is_unlisted(&name) {
            return Err(format!(
                "Yoke never publishes from a folder called {name}. Pick another."
            ));
        }
        Ok(())
    };
    let mut source = real_root.clone();
    for part in picked.components() {
        allowed(part)?;
        source = source
            .join(part.as_os_str())
            .canonicalize()
            .map_err(|_| outside())?;
        for part in source
            .strip_prefix(&real_root)
            .map_err(|_| outside())?
            .components()
        {
            allowed(part)?;
        }
    }
    if source == real_root || !source.is_dir() {
        return Err(outside());
    }
    let source = source.strip_prefix(&real_root).map_err(|_| outside())?;
    Ok((
        picked.to_str().ok_or_else(outside)?.into(),
        root.join(source),
    ))
}

/// Media a page shows: a file named for secrets or credentials is sent only as one of these, or
/// as a page (`html`, `htm`) or stylesheet (`css`).
const MEDIA: [&str; 12] = [
    "png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "ico", "woff", "woff2", "ttf", "otf",
];
/// What a page loads: an `env` file with one of these (`env.js`) is a site file.
const WEB: [&str; 6] = ["js", "mjs", "cjs", "html", "htm", "css"];
const SECRET_WORDS: [&str; 4] = ["secret", "secrets", "credential", "credentials"];

/// Left out of every site, by file name: private keys, certificates, keystores, password
/// databases, SSH keys; any file with the word secret(s) or credential(s) in its name (split on
/// `-`, `_` and `.`: `client_secret.json`, `aws-credentials`, but not `secretary.json`) unless it
/// is media, a page or a stylesheet; `env` files other than page assets; and separate source maps
/// (`app.js.map`, `types.d.ts.map`), though a numbered data map (`level.1.map`) is sent. Folders
/// are judged only by the files in them, so `credentials/index.html` is sent.
pub(crate) fn secret(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    // "types.d.ts.map": stem "types", ext "map", inner "ts". "credentials": no ext, no inner.
    let parts: Vec<&str> = lower.split('.').collect();
    let stem = parts[0];
    let ext = if parts.len() > 1 {
        parts[parts.len() - 1]
    } else {
        ""
    };
    let inner = if parts.len() > 2 {
        parts[parts.len() - 2]
    } else {
        ""
    };
    let worded = lower
        .split(['-', '_', '.'])
        .any(|w| SECRET_WORDS.contains(&w));
    ["pem", "key", "p12", "pfx", "p8", "jks", "keystore", "kdbx"].contains(&ext)
        || ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"]
            .iter()
            .any(|k| lower.starts_with(k))
        || (worded && !MEDIA.contains(&ext) && !["html", "htm", "css"].contains(&ext))
        || (stem == "env" && !WEB.contains(&ext) && !MEDIA.contains(&ext))
        || (ext == "map" && !inner.is_empty() && !inner.chars().all(|c| c.is_ascii_digit()))
}

/// A path the relay accepts: absolute, plain segments, no `.` or `..`.
fn path_ok(p: &str) -> bool {
    p.len() <= 512
        && p.starts_with('/')
        && p[1..].split('/').all(|s| {
            !s.is_empty()
                && s != "."
                && s != ".."
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._~@+-".contains(c))
        })
}

/// Folders left out whole, with everything under them.
const PRIVATE_DIRS: [&str; 4] = ["secrets", "credentials", ".ssh", ".aws"];

pub(crate) fn is_private(dir: &str) -> bool {
    PRIVATE_DIRS.contains(&dir.to_ascii_lowercase().as_str())
}

/// Left out without being listed: hidden files and folders other than `.well-known`, and
/// `node_modules`.
pub(crate) fn is_unlisted(name: &str) -> bool {
    (name.starts_with('.') && name != ".well-known") || name == "node_modules"
}

/// A site's files, and the ones left out because they look private.
#[derive(Debug, Default)]
pub struct Bundle {
    /// (site path, bytes), sorted by path.
    pub files: Vec<(String, Vec<u8>)>,
    /// Site paths of files left out by name or by folder (`/credentials.js`,
    /// `/secrets/token.txt`), sorted. Hidden files, `node_modules` and links aren't listed.
    pub skipped: Vec<String>,
}

/// A top-level `_worker.js` with no `.assetsignore` beside it, which wrangler refuses to upload too.
const WORKER_JS: &str = "The site has a _worker.js, which is usually server code, and anyone who can open the preview could read it. To leave it out, add an .assetsignore file next to it that says _worker.js. To publish it, add an empty one.";

/// Whether wrangler and the `ignore` crate are known to take `line` to name the same files. Only
/// these are: plain ASCII names with `*`, `?` and classes of letters and digits (`[jt]`, `[a-z0-9]`),
/// `**` for the folders between two names, above the first or below the last, `/` before, between
/// and after names, and `!` in front. They differ on much else (`server/**/`, `[!a]`, `{a,b}`, `\`),
/// where a guess could publish what the project keeps back.
fn read_alike(line: &str) -> bool {
    static ALIKE: OnceLock<regex::Regex> = OnceLock::new();
    ALIKE
        .get_or_init(|| {
            // Printable ASCII but `/`, `\`, `!`, `*`, brackets and braces.
            let plain = r"[ -~&&[^/\\!*\[\]{}]]";
            let class = r"\[(?:[A-Za-z0-9](?:-[A-Za-z0-9])?)+\]";
            // No two `*` together.
            let name = format!(r"(?:\*|\*?(?:(?:{plain}|{class})+\*?)+)");
            regex::Regex::new(&format!(
                r"\A!?/?(?:\*\*/)?{name}(?:/(?:\*\*/)?{name})*(?:/|/\*\*)?\z"
            ))
            .expect("the pattern is fixed")
        })
        .is_match(line)
}

/// The patterns of an `.assetsignore` (`file`, in `dir` of `site`), read as wrangler reads them: as
/// a `.gitignore`'s, whatever the capitals. One that is a link is not opened: it could lead
/// anywhere on the Mac. One that can't be followed whole is an error, since the files it meant to
/// keep back would be published.
fn read_ignore(file: &Path, dir: &Path, site: &Path) -> Result<Gitignore, String> {
    let shown = file.strip_prefix(site).unwrap_or(file).display();
    if !std::fs::symlink_metadata(file).is_ok_and(|m| m.is_file()) {
        return Err(format!("The site's {shown} is a link or not a plain file, so Yoke can't tell which files it keeps from being published."));
    }
    let bytes =
        std::fs::read(file).map_err(|e| format!("Couldn't read the site's {shown} file: {e}"))?;
    let text = String::from_utf8(bytes)
        .ok()
        .filter(|t| !t.contains('\0'))
        .ok_or_else(|| format!("Couldn't read the site's {shown} file: save it as UTF-8 text."))?;
    let mut patterns = GitignoreBuilder::new(dir);
    patterns
        .case_insensitive(true)
        .map_err(|e| format!("Couldn't read the site's {shown} file: {e}"))?;
    for (i, line) in text
        .strip_prefix('\u{feff}')
        .unwrap_or(&text)
        .lines()
        .enumerate()
    {
        // Wrangler drops tabs at the end too, the crate only spaces.
        let trimmed = line.trim_end_matches([' ', '\t']);
        if trimmed.is_empty() || line.starts_with('#') {
            continue;
        }
        // It takes `a/` with a space after it for the `a` at the top alone.
        if trimmed.ends_with('/') && trimmed != line {
            return Err(format!(
                "Yoke can't follow line {} of the site's {shown} file until the space after {trimmed} is removed.",
                i + 1
            ));
        }
        if !read_alike(trimmed) || patterns.add_line(None, trimmed).is_err() {
            return Err(format!(
                "Yoke can't follow line {} of the site's {shown} file: {trimmed}",
                i + 1
            ));
        }
    }
    patterns
        .build()
        .map_err(|e| format!("Couldn't read the site's {shown} file: {e}"))
}

/// Every file under `dir`. Hidden files and folders (`.git`, `.env`) other than `.well-known`,
/// `node_modules`, links, files named as keys or secrets, folders named in `PRIVATE_DIRS` and what
/// an `.assetsignore` names are left out; a file the relay couldn't take is named in the error.
///
/// Wrangler reads the `.assetsignore` at the top of the assets folder, which can be any folder below
/// `dir`: a config's assets folder with no front page, or one inside a folder picked for a named
/// product. So each one here counts for its own folder, and none brings back what another names.
pub fn bundle(dir: &Path) -> Result<Bundle, String> {
    let mut out = Vec::new();
    let mut skipped = Vec::new();
    let mut total = 0u64;
    // Each folder with whether it sits in a private one, whose files are only listed, and the
    // ignore files of the folders above it.
    let mut stack = vec![(dir.to_path_buf(), false, Vec::<Arc<Gitignore>>::new())];
    while let Some((d, private, mut ignores)) = stack.pop() {
        let mut entries: Vec<_> = std::fs::read_dir(&d)
            .map_err(|e| format!("Couldn't read {}: {e}", d.display()))?
            .flatten()
            .collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries.iter().filter(|_| !private) {
            if e.file_name().eq_ignore_ascii_case(".assetsignore") {
                ignores.push(Arc::new(read_ignore(&e.path(), &d, dir)?));
            }
        }
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            let path = e.path();
            // Links are skipped: one could point outside the site, at anything on the Mac.
            let Ok(kind) = e.file_type() else { continue };
            if kind.is_symlink() {
                continue;
            }
            if d == dir && ignores.is_empty() && name.eq_ignore_ascii_case("_worker.js") {
                return Err(WORKER_JS.into());
            }
            // A folder left out isn't entered, so nothing in it comes back.
            let ignored = |i: &Arc<Gitignore>| i.matched(&path, kind.is_dir()).is_ignore();
            if !private && ignores.iter().any(ignored) {
                continue;
            }
            let private_dir = kind.is_dir() && is_private(&name);
            if !private_dir && is_unlisted(&name) {
                continue;
            }
            if kind.is_dir() {
                stack.push((path, private || private_dir, ignores.clone()));
                continue;
            }
            // Pipes, sockets and devices aren't site files, and reading a pipe would wait forever.
            if !kind.is_file() {
                continue;
            }
            let rel = path.strip_prefix(dir).unwrap_or(&path);
            let site = format!("/{}", rel.to_string_lossy().replace('\\', "/"));
            if private || secret(&name) {
                skipped.push(site);
                continue;
            }
            if !path_ok(&site) {
                return Err(format!(
                    "{site} can't be published: rename it using only letters, numbers and . _ ~ @ + -"
                ));
            }
            if out.len() == MAX_FILES {
                return Err(format!(
                    "The site has more than {MAX_FILES} files, the most a preview can hold."
                ));
            }
            let too_big = || "The site is over 10 MB, the most a preview can hold.".to_string();
            // The listed size refuses a large file before it is read; the bounded read covers one
            // that grows meanwhile.
            if total + e.metadata().map(|m| m.len()).unwrap_or(0) > MAX_BYTES {
                return Err(too_big());
            }
            let mut bytes = Vec::new();
            std::fs::File::open(&path)
                .and_then(|f| {
                    std::io::Read::read_to_end(
                        &mut std::io::Read::take(f, MAX_BYTES - total + 1),
                        &mut bytes,
                    )
                })
                .map_err(|e| format!("Couldn't read {site}: {e}"))?;
            total += bytes.len() as u64;
            if total > MAX_BYTES {
                return Err(too_big());
            }
            out.push((site, bytes));
        }
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    skipped.sort();
    Ok(Bundle {
        files: out,
        skipped,
    })
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Outcome {
    Deployed {
        url: String,
        /// Files left out because they look private, as `Bundle::skipped`.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        skipped: Vec<String>,
    },
    TakenDown,
    RolledBack {
        url: String,
    },
    Refused {
        reason: String,
    },
}

fn refused(reason: impl Into<String>) -> Outcome {
    Outcome::Refused {
        reason: reason.into(),
    }
}

/// Why a takedown didn't go through, in words a person can act on.
fn takedown_reason(status: u16) -> String {
    match status {
        401 => "Log in to Yoke to take the preview down.".into(),
        403 => "This account can't take previews down.".into(),
        429 => "Too many requests at once. Wait a minute and try again.".into(),
        503 => "Deploys are switched off right now, so the preview can't be taken down yet. Try again later.".into(),
        _ => "The preview wasn't taken down. Try again in a minute.".into(),
    }
}

/// Why a rollback didn't go through, in words a person can act on.
fn rollback_reason(status: u16, error: &str) -> String {
    if crate::ai::needs_verified_email(status, Some(error)) {
        return crate::ai::VERIFY_EMAIL.into();
    }
    match (status, error) {
        (401, _) => "Log in to Yoke to roll the preview back.".into(),
        (403, "blocked") => {
            "Deploys are switched off for this account. Ask for help at yoke.is/support.".into()
        }
        (403, _) => "Deploys are open to invited people only for now.".into(),
        (402, _) => {
            "This preview is paused because there weren't enough credits to renew it. Deploy it again once you have credits.".into()
        }
        (404, _) => "This preview isn't live for the account you're logged in with. If another account deployed it, log in with that one to roll it back.".into(),
        (409, _) => "There's no earlier upload to roll back to.".into(),
        (429, _) => "Too many requests at once. Wait a minute and try again.".into(),
        (503, _) => "Deploys are switched off right now. Try again later.".into(),
        _ => "The preview wasn't rolled back. Try again in a minute.".into(),
    }
}

/// The relay's refusal in words a person can act on; never its raw error. The quota numbers are
/// the relay's `DEPLOYS_PER_DAY` and `LIVE_PREVIEWS` (`relay/src/deploy.ts`); the price is its
/// `DEPLOY_CREDITS_PER_MONTH` and `DEPLOY_PERIOD_MS` (`relay/src/deployMeter.ts`).
fn reason(status: u16, error: &str, path: Option<&str>) -> String {
    if crate::ai::needs_verified_email(status, Some(error)) {
        return crate::ai::VERIFY_EMAIL.into();
    }
    match (status, error) {
        (401, _) => "Sign up or log in to Yoke to deploy.".into(),
        (403, "blocked") => {
            "Deploys are switched off for this account. Ask for help at yoke.is/support.".into()
        }
        (403, _) => "Deploys are open to invited people only for now.".into(),
        (409, "workers_not_hosted") => {
            "Yoke's server can't host a project's own Worker yet, only static sites.".into()
        }
        (503, _) => "Deploys are switched off right now. Try again later.".into(),
        (429, "daily_quota") => {
            "That's the most deploys for today (20). Try again tomorrow.".into()
        }
        (429, "live_quota") => {
            "You have 10 previews live, the most for now. Take one down, then deploy.".into()
        }
        (429, _) => "Too many deploys at once. Wait a minute and try again.".into(),
        (402, _) => {
            "You don't have enough Yoke credits: a live preview costs 5 credits for each 30 days."
                .into()
        }
        (502, "credits_unavailable") => {
            "Your Yoke credits couldn't be checked, so nothing was deployed. Try again in a minute."
                .into()
        }
        (413, "too_many_modules") => {
            "The Worker's build made more than 100 modules, the most Yoke can host.".into()
        }
        (413, "too_many_vars") => {
            "The Worker's config sets more than 50 vars, the most Yoke can host.".into()
        }
        (413, _) => "The site is too big for a preview (10 MB, 2,000 files at most).".into(),
        (400, "no_index_html") => "The site needs an index.html.".into(),
        (400, "invalid_module") if path.is_some() => format!(
            "The Worker's module {} couldn't be published.",
            path.unwrap_or("")
        ),
        (400, "invalid_worker") => "The Worker's build couldn't be published as it is.".into(),
        (400, _) if path.is_some() => format!("{} couldn't be published.", path.unwrap_or("")),
        (502, _) => "Cloudflare didn't take the site. Try again in a minute.".into(),
        _ => "The deploy didn't go through. Try again in a minute.".into(),
    }
}

#[derive(Deserialize, Default)]
struct Answer {
    url: Option<String>,
    error: Option<String>,
    path: Option<String>,
    ok: Option<bool>,
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .redirects(0)
        .build()
}

fn read(response: ureq::Response) -> Answer {
    let reader = std::io::Read::take(response.into_reader(), 64 * 1024);
    serde_json::from_reader(reader).unwrap_or_default()
}

/// Whether the relay can host a project's own Worker (`workers` in `GET /api/deploys/<id>`, read
/// as the Deploy tab reads it, `pack_at`); None when it can't say (signed out, offline, or an
/// answer `pack_at` doesn't recognize), which sends nothing (`plan`). A relay from before Worker
/// projects answers without the field, which counts as no.
pub fn hosts_workers_at(base: &str, token: &Token, id: &str) -> Option<bool> {
    pack_at(base, token, id).map(|p| p.workers.unwrap_or(false))
}

/// What a deploy of `folder` to preview `id` sends: the Worker its wrangler config names, a static
/// site's folder, or why there is nothing to send. The Deploy tab shows the same choice the deploy
/// makes (`site_deploy_state`).
#[derive(Debug, Clone, PartialEq)]
pub enum Plan {
    /// The project's own Worker, built from `config`, with the files of `assets` (the config's
    /// assets folder, which the build may write) when it names one.
    Worker {
        config: PathBuf,
        settings: Box<crate::worker_deploy::Settings>,
        assets: Option<String>,
    },
    Static(PathBuf),
    /// A Worker project on a relay that can't host its Worker: its static site alone, from
    /// `config`'s assets folder or the usual folders. The Deploy tab says the Worker is left out.
    StaticWithoutWorker {
        dir: PathBuf,
        config: PathBuf,
    },
    /// Nothing to send, and why: no static site in the usual folders.
    Refused(String),
    /// Nothing to send because of the project's wrangler files: a config Yoke can't read, or a
    /// Worker the relay can't host with no static site to publish instead.
    WorkerRefused(String),
}

/// A Worker project's deploy when the relay couldn't be asked whether it hosts Workers.
const UNCHECKED: &str =
    "Yoke couldn't check whether its server can host this project's Worker. Check that you're signed in and online, then try again.";

/// The same, while everything is stopped: the relay isn't asked then.
const UNCHECKED_STOPPED: &str =
    "Everything is stopped. Resume to check whether Yoke's server can host this project's Worker.";

/// What a deploy of `folder` sends (`Plan`). A project whose wrangler config names a Worker
/// (`main`) deploys as that Worker only when `hosts_workers` says the relay hosts one; when the
/// relay says it can't, it deploys as a static site, as every other project does; when the relay
/// can't be asked (None), it sends nothing and says to try again. A config that can't be read is
/// refused, not taken for one with no Worker: deploying its static files alone would say Deployed
/// for a site without its Worker. `hosts_workers` is asked only for a Worker project.
pub fn plan(id: &str, folder: &Path, hosts_workers: &dyn Fn() -> Option<bool>) -> Plan {
    plan_or(id, folder, hosts_workers, UNCHECKED)
}

/// `plan`, saying `unchecked` when `hosts_workers` has no answer for a Worker project.
fn plan_or(
    id: &str,
    folder: &Path,
    hosts_workers: &dyn Fn() -> Option<bool>,
    unchecked: &str,
) -> Plan {
    use crate::worker_deploy as wd;
    let settings = match wd::config_of(folder).map(|c| (wd::read_settings(&c), c)) {
        Some((Err(e), _)) => return Plan::WorkerRefused(e),
        Some((Ok(s), c)) => Some((s, c)),
        None => None,
    };
    let wants_worker = settings.as_ref().is_some_and(|(s, _)| s.main.is_some());
    let hosted = if wants_worker { hosts_workers() } else { None };
    if wants_worker && hosted != Some(false) {
        let (settings, config) = settings.expect("a Worker project has its config");
        if let Err(why) = wd::precheck(&settings) {
            return Plan::WorkerRefused(why);
        }
        let assets = settings.assets.as_ref().and_then(|a| a.directory.clone());
        // Without the relay's word either way, neither the Worker nor its static files alone go.
        if hosted.is_none() {
            return Plan::WorkerRefused(unchecked.into());
        }
        return Plan::Worker {
            config,
            settings: Box::new(settings),
            assets,
        };
    }
    let dir = settings
        .as_ref()
        .and_then(|(s, _)| wd::static_dir(folder, s))
        .or_else(|| site_of(id, folder));
    match dir {
        Some(dir) if wants_worker => Plan::StaticWithoutWorker {
            dir,
            config: settings.expect("a Worker project has its config").1,
        },
        Some(dir) => Plan::Static(dir),
        None if wants_worker => Plan::WorkerRefused(
            "Yoke's server can't host a project's own Worker yet, only static sites.".into(),
        ),
        None => Plan::Refused(
            if is_code(folder) {
                "This is a code project: build it into dist, build, out or public, then deploy."
            } else {
                "No site to deploy: add an index.html, or build into dist, build, out or public."
            }
            .into(),
        ),
    }
}

/// What the Deploy tab says a deploy will send (`plan`), with folders relative to `project`.
#[derive(Debug, Default, Clone, PartialEq, Serialize)]
pub struct Shown {
    /// The folder published, relative to the project (empty for the project folder itself, or
    /// for a Worker with no assets folder); None when there is nothing to deploy.
    pub site: Option<String>,
    /// With a Worker: its wrangler config's file name.
    pub worker: Option<String>,
    /// Why the project can't deploy because of its wrangler files (`Plan::WorkerRefused`).
    pub refused: Option<String>,
    /// With a Worker project whose static site alone is published: its wrangler config's file
    /// name, so the tab says the Worker is left out.
    pub without_worker: Option<String>,
}

/// `plan` of `source` (the project folder, or a named product's), as the Deploy tab shows it.
pub fn shown(plan: Plan, source: &Path, project: &Path) -> Shown {
    let relative = |d: &Path| {
        d.strip_prefix(project)
            .ok()
            .map(Path::to_path_buf)
            .or_else(|| {
                let real = project.canonicalize().ok()?;
                d.strip_prefix(real).ok().map(Path::to_path_buf)
            })
            .unwrap_or_else(|| d.to_path_buf())
            .display()
            .to_string()
    };
    match plan {
        Plan::Worker { config, assets, .. } => Shown {
            site: Some(match assets {
                Some(a) => relative(
                    &source.join(
                        Path::new(&a)
                            .components()
                            .filter(|c| matches!(c, std::path::Component::Normal(_)))
                            .collect::<PathBuf>(),
                    ),
                ),
                // No assets folder: no static files go with the Worker.
                None => String::new(),
            }),
            worker: config.file_name().map(|n| n.to_string_lossy().to_string()),
            ..Shown::default()
        },
        Plan::StaticWithoutWorker { dir, config } => Shown {
            site: Some(relative(&dir)),
            without_worker: config.file_name().map(|n| n.to_string_lossy().to_string()),
            ..Shown::default()
        },
        Plan::Static(dir) => Shown {
            site: Some(relative(&dir)),
            ..Shown::default()
        },
        Plan::WorkerRefused(why) => Shown {
            refused: Some(why),
            ..Shown::default()
        },
        Plan::Refused(_) => Shown::default(),
    }
}

/// What the Deploy tab shows for `source`, with `hosts` the relay's word on whether it hosts
/// Workers (None when it wasn't read). While everything is stopped that word isn't asked for, so a
/// Worker project says it is stopped rather than to check the sign-in and connection.
pub fn tab_shown(
    id: &str,
    source: &Path,
    project: &Path,
    hosts: Option<bool>,
    stopped: bool,
) -> Shown {
    let unchecked = if stopped {
        UNCHECKED_STOPPED
    } else {
        UNCHECKED
    };
    shown(plan_or(id, source, &|| hosts, unchecked), source, project)
}

/// What adding the folder `picked` as a product of `project` would send, said before the product
/// has a name: the plan its first deploy makes, as for any product, with `hosts_workers` asked
/// only for a Worker project. A folder a product can't be made from is refused as Add a product
/// refuses it.
pub fn picked_shown(
    project: &Project,
    picked: &str,
    hosts_workers: &dyn Fn() -> Option<bool>,
) -> Result<Shown, String> {
    let root = Path::new(&project.folder);
    let (_, source) = inside(root, picked)?;
    // Any product's id: the plan asks only whether the preview is the project's own.
    let id = product_id(&project.id, "");
    Ok(shown(plan(&id, &source, hosts_workers), &source, root))
}

/// What a deploy uploads, read from the project's folder.
pub struct Ready {
    files: Bundle,
    worker: Option<serde_json::Value>,
    /// With a Worker: its config, and whether the relay takes keys, for `with_keys`.
    keyed: Option<(Box<crate::worker_deploy::Settings>, bool)>,
}

impl Ready {
    /// Give the Worker the keys saved for its preview, as they are now: one changed or removed
    /// while the Worker was built counts. A static site gets none. Refused when a key is written
    /// in the Worker's code, its vars or its files, or in the name of one, where it wouldn't stay
    /// secret.
    pub fn with_keys(mut self, seen: &crate::worker_keys::Seen) -> Result<Ready, String> {
        let (Some(worker), Some((settings, takes_keys))) = (&mut self.worker, &self.keyed) else {
            return Ok(self);
        };
        let keys = seen.read()?;
        crate::worker_deploy::check_keys(settings, &keys.names(), *takes_keys)?;
        let b64 = base64::engine::general_purpose::STANDARD;
        let modules: Vec<(String, Vec<u8>)> = worker["modules"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let bytes = b64.decode(m["data"].as_str()?).ok()?;
                Some((m["name"].as_str()?.to_string(), bytes))
            })
            .collect();
        let vars = settings.vars.as_ref().and_then(|v| v.as_object());
        for (name, value) in keys
            .0
            .iter()
            .filter(|(_, v)| v.len() >= crate::worker_keys::FINDABLE)
        {
            let holds = |bytes: &[u8]| bytes.windows(value.len()).any(|w| w == value.as_bytes());
            let place = modules
                .iter()
                .chain(&self.files.files)
                .find(|(place, bytes)| holds(bytes) || holds(place.as_bytes()))
                .map(|(place, _)| place)
                .or_else(|| {
                    let set = vars?.iter();
                    set.filter_map(|(k, v)| Some((k, v.as_str()?)))
                        .find(|(k, v)| holds(v.as_bytes()) || holds(k.as_bytes()))
                        .map(|(k, _)| k)
                });
            if let Some(place) = place {
                // A name that holds a key would carry it into the log and the window.
                let place = match seen.show_in(place) {
                    true => "a file or setting that has a key in its own name",
                    false => place,
                };
                return Err(format!(
                    "The key {name} is written in {place}, so it wouldn't stay secret. Have the Worker read it from env.{name} instead, then deploy."
                ));
            }
        }
        if !keys.0.is_empty() {
            worker["secrets"] = keys
                .0
                .iter()
                .map(|(name, value)| (name.clone(), value.as_str().into()))
                .collect::<serde_json::Map<_, _>>()
                .into();
        }
        Ok(self)
    }

    /// The names of the keys in the upload. A static site has none.
    pub fn key_names(&self) -> Vec<String> {
        let secrets = self.worker.as_ref().and_then(|w| w["secrets"].as_object());
        secrets.map_or_else(Vec::new, |s| s.keys().cloned().collect())
    }
}

/// Read the site in `folder`, building its Worker when it has one, which can take minutes. Why
/// not, when there is nothing to deploy. Changes nothing on the relay: `send` uploads it.
pub fn prepare(
    base: &str,
    token: &Token,
    id: &str,
    folder: &Path,
    stopped: &dyn Fn() -> bool,
    seen: &crate::worker_keys::Seen,
) -> Result<Ready, String> {
    let takes_keys = std::cell::Cell::new(false);
    let hosts = || {
        let pack = pack_at(base, token, id)?;
        takes_keys.set(pack.worker_secrets.unwrap_or(false));
        Some(pack.workers.unwrap_or(false))
    };
    let planned = plan(id, folder, &hosts);
    // Signed out, the relay can't be asked: say what to do about that.
    if planned == Plan::WorkerRefused(UNCHECKED.into()) {
        token(base).map_err(no_token)?;
    }
    match planned {
        Plan::Refused(why) | Plan::WorkerRefused(why) => Err(why),
        Plan::Worker {
            config, settings, ..
        } => {
            // The build takes a while, so a signed-out person hears it first.
            token(base).map_err(no_token)?;
            // So does someone whose key is missing or can't be used. `with_keys` checks again.
            let keys = seen.read()?;
            crate::worker_deploy::check_keys(&settings, &keys.names(), takes_keys.get())?;
            let built = crate::worker_deploy::prepare(folder, &config, &settings, stopped)?;
            Ok(Ready {
                files: built.assets,
                worker: Some(built.worker),
                keyed: Some((settings, takes_keys.get())),
            })
        }
        Plan::Static(dir) | Plan::StaticWithoutWorker { dir, .. } => Ok(Ready {
            files: bundle(&dir)?,
            worker: None,
            keyed: None,
        }),
    }
}

/// Said in place of a reason that holds a key.
const HIDDEN: &str = "The deploy didn't go through. The reason had one of this preview's keys in it, so Yoke doesn't show it. Take the key out of the project's files, file names and config, then deploy.";

/// A deploy's `outcome` with no key in it, before it is logged or shown: a reason can quote a
/// file's name, the config, wrangler or the relay, and a file left out goes by its name. Looks for
/// the keys saved now and every one `seen` read before, which may since be removed or replaced.
pub fn without_keys(seen: &crate::worker_keys::Seen, outcome: Outcome) -> Outcome {
    let _ = seen.read();
    // Keys that can't be read can't be looked for, so nothing quoted is shown.
    let unreadable = seen.unreadable();
    let shows = |text: &str| unreadable.is_some() || seen.show_in(text);
    match outcome {
        Outcome::Refused { reason } if shows(&reason) => {
            refused(unreadable.unwrap_or_else(|| HIDDEN.into()))
        }
        Outcome::Deployed { url, skipped } => Outcome::Deployed {
            url,
            skipped: skipped
                .into_iter()
                .map(|file| {
                    if shows(&file) {
                        "a file whose name isn't shown".into()
                    } else {
                        file
                    }
                })
                .collect(),
        },
        outcome => outcome,
    }
}

/// Upload what `prepare` read to preview `id`. `stopped` is asked again just before sending.
pub fn send(
    base: &str,
    token: &Token,
    id: &str,
    ready: Ready,
    stopped: &dyn Fn() -> bool,
    room: Option<&str>,
) -> Outcome {
    let Ready {
        files: Bundle { files, skipped },
        worker,
        ..
    } = ready;
    let Ok(url) = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}")) else {
        return refused("Yoke's server address isn't one it can deploy through.");
    };
    let token = match token(base) {
        Ok(token) => token,
        Err(e) => return refused(no_token(e)),
    };
    if stopped() {
        return refused(STOPPED);
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut body = serde_json::json!({
        "files": files.iter().map(|(p, b)| serde_json::json!({ "path": p, "data": b64.encode(b) })).collect::<Vec<_>>(),
    });
    if let Some(worker) = worker {
        body["worker"] = worker;
    }
    if let Some(room) = room {
        body["room"] = room.into();
    }
    match agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .send_json(body)
    {
        Ok(r) => match read(r).url {
            Some(url) if url.starts_with("https://") => Outcome::Deployed { url, skipped },
            _ => refused(reason(0, "", None)),
        },
        Err(ureq::Error::Status(code, r)) => {
            let a = read(r);
            refused(reason(
                code,
                a.error.as_deref().unwrap_or(""),
                a.path.as_deref(),
            ))
        }
        Err(_) => refused("Couldn't reach Yoke's server. Check the connection and try again."),
    }
}

/// Deploy the site in `folder` to preview `id`, sharing no room: `prepare`, then `send`.
pub fn deploy_at(
    base: &str,
    token: &Token,
    id: &str,
    folder: &Path,
    stopped: &dyn Fn() -> bool,
) -> Outcome {
    let seen = crate::worker_keys::Seen::from_now(id);
    let ready =
        prepare(base, token, id, folder, stopped, &seen).and_then(|ready| ready.with_keys(&seen));
    let outcome = match ready {
        Ok(ready) => send(base, token, id, ready, stopped, None),
        Err(reason) => refused(reason),
    };
    without_keys(&seen, outcome)
}

/// What a preview's access can be set to: anyone, the project's people, or only its owner and Admins.
const ACCESS: [&str; 3] = ["public", "permissioned", "admins"];

/// Who can open the caller's preview, as the relay answers: one of `ACCESS`, or `ungated`
/// for one uploaded before previews had a sign-in gate, which anyone with its address can open.
pub fn access_at(base: &str, token: &Token, id: &str) -> Option<String> {
    let url = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}/access")).ok()?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .redirects(0)
        .build()
        .get(&url)
        .set("Authorization", &format!("Bearer {}", token(base).ok()?))
        .call()
        .ok()?;
    let value: serde_json::Value =
        serde_json::from_reader(std::io::Read::take(response.into_reader(), 1024)).ok()?;
    match value.get("access")? {
        // The relay also answers null for a preview this account never deployed.
        serde_json::Value::Null => pack_at(base, token, id)
            .filter(Pack::is_up)
            .map(|_| "ungated".into()),
        access => access
            .as_str()
            .filter(|v| ACCESS.contains(v))
            .map(str::to_owned),
    }
}

pub fn set_access_at(
    base: &str,
    token: &Token,
    id: &str,
    access: &str,
    room: Option<&str>,
) -> Result<String, String> {
    if !ACCESS.contains(&access) {
        return Err("Choose Public, Permissioned or Admins only.".into());
    }
    let url = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}/access"))
        .map_err(|_| "Untrusted server address.")?;
    let mut body = serde_json::json!({ "access": access });
    if let Some(room) = room {
        body["room"] = room.into();
    }
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .redirects(0)
        .build()
        .put(&url)
        .set(
            "Authorization",
            &format!(
                "Bearer {}",
                token(base).map_err(|e| crate::relay::token_refusal(
                    e,
                    "Log in to change preview access."
                ))?
            ),
        )
        .send_json(body)
        .map_err(|_| "Couldn't change preview access. Refresh and try again.".to_string())?;
    let value: serde_json::Value =
        serde_json::from_reader(std::io::Read::take(response.into_reader(), 1024))
            .map_err(|_| "Couldn't read the access change receipt.")?;
    value
        .get("before")
        .and_then(|v| v.as_str())
        .filter(|v| ACCESS.contains(v))
        .map(str::to_owned)
        .ok_or_else(|| "Couldn't read the access change receipt.".into())
}

/// The grant stays in the backend and is handed straight to the browser, never to a log or UI.
/// `brief` is for a screenshot: the visit ends within minutes and never takes the place of one of
/// the person's own browser sessions.
pub fn open_access_at(
    base: &str,
    token: &Token,
    id: &str,
    preview: &str,
    brief: bool,
) -> Result<String, String> {
    let fail = || "Couldn't open the preview. Log in and try again.".to_string();
    let mut url = tauri::Url::parse(preview).map_err(|_| fail())?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(fail());
    }
    if matches!(
        access_at(base, token, id).as_deref(),
        Some("public" | "ungated")
    ) {
        return Ok(preview.into());
    }
    let query = if brief { "?brief=1" } else { "" };
    let endpoint = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}/grant{query}"))
        .map_err(|_| fail())?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(10))
        .redirects(0)
        .build()
        .post(&endpoint)
        .set(
            "Authorization",
            &format!(
                "Bearer {}",
                token(base).map_err(|e| crate::relay::token_refusal(e, &fail()))?
            ),
        )
        .call()
        .map_err(|_| fail())?;
    let value: serde_json::Value =
        serde_json::from_reader(std::io::Read::take(response.into_reader(), 2048))
            .map_err(|_| fail())?;
    let grant = value
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(fail)?;
    let name = value
        .get("name")
        .and_then(|v| v.as_str())
        .ok_or_else(fail)?;
    let host = url.host_str().ok_or_else(fail)?;
    let same_preview = value
        .get("url")
        .and_then(|v| v.as_str())
        .and_then(|s| tauri::Url::parse(s).ok())
        .map(|canonical| canonical.scheme() == "https" && canonical.origin() == url.origin())
        .unwrap_or_else(|| host.ends_with(".workers.dev") && host.split('.').next() == Some(name));
    if !same_preview
        || grant.len() != 129
        || !grant.chars().all(|c| c.is_ascii_hexdigit() || c == '.')
    {
        return Err(fail());
    }
    url.set_path("/__yoke/access");
    url.set_query(None);
    url.set_fragment(None);
    url.query_pairs_mut().append_pair("grant", grant);
    Ok(url.into())
}

pub fn log_access(
    store: &Store,
    project: &str,
    from: &str,
    to: &str,
    by: Option<String>,
) -> Result<(), String> {
    append_access(
        store,
        &serde_json::json!({ "project": project, "at": crate::limit_move::now_secs(), "from": from, "to": to, "by": by, "undo": from }),
    )
}

/// Every change to who can open a preview: Public, Permissioned or Admins only (`log_access`), and
/// each link made or removed (`product_links`).
pub const ACCESS_LOG: &str = "deploy-access.jsonl";

pub fn append_access(store: &Store, line: &serde_json::Value) -> Result<(), String> {
    let _guard = store.lock();
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(ACCESS_LOG))
        .and_then(|mut file| writeln!(file, "{line}"))
        .map_err(|_| "Couldn't write the access log.".into())
}

/// What the relay bills for a project's preview (`GET /api/deploys/<id>`): whether it is live or
/// paused for want of credits, until when it is paid for (epoch ms), and the price.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Pack {
    /// `none`, `live`, `paused` or `down`.
    pub state: String,
    pub paid_until: Option<i64>,
    pub price_credits: u32,
    /// Whether this relay hosts a project's own Worker; None from a relay from before Worker
    /// projects, which counts as no (`hosts_workers_at`). Read here, never sent to the window.
    #[serde(default, skip_serializing)]
    pub workers: Option<bool>,
    /// Whether it takes that Worker's keys too. A relay from before them doesn't say, and would
    /// drop them, so None counts as no.
    #[serde(default, skip_serializing)]
    pub worker_secrets: Option<bool>,
}

impl Pack {
    /// The preview is up: serving its site, or the paused page.
    pub fn is_up(&self) -> bool {
        matches!(self.state.as_str(), "live" | "paused")
    }
}

/// The relay's billing for project `id`'s preview; None when it can't say (signed out, offline,
/// or an answer it doesn't recognize). Read-only, and capped at 3 s: the Deploy tab's local state
/// waits for it, and a missing line costs less than a slow tab.
pub fn pack_at(base: &str, token: &Token, id: &str) -> Option<Pack> {
    let url = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}")).ok()?;
    let token = token(base).ok()?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .redirects(0)
        .build()
        .get(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .ok()?;
    let pack: Pack =
        serde_json::from_reader(std::io::Read::take(response.into_reader(), 64 * 1024)).ok()?;
    ["none", "live", "paused", "down"]
        .contains(&pack.state.as_str())
        .then_some(pack)
}

/// A preview the relay has for the signed-in account (`GET /api/deploys`): its id, its address when
/// the relay recorded one, and its billing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Hosted {
    pub id: String,
    pub url: Option<String>,
    #[serde(flatten)]
    pub pack: Pack,
}

/// Every preview the relay has for the signed-in account; None when it can't say (signed out,
/// offline, a relay without the list, or an answer it doesn't recognize). Capped at 3 s like
/// `pack_at`, which the Deploy tab also waits for.
pub fn hosted_at(base: &str, token: &Token) -> Option<Vec<Hosted>> {
    #[derive(Deserialize)]
    struct Answer {
        previews: Vec<Hosted>,
    }
    let url = crate::ai::endpoint_for(base, "/api/deploys").ok()?;
    let token = token(base).ok()?;
    let response = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .redirects(0)
        .build()
        .get(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .ok()?;
    let answer: Answer =
        serde_json::from_reader(std::io::Read::take(response.into_reader(), 256 * 1024)).ok()?;
    Some(answer.previews)
}

/// `project`'s previews that are up on the relay but not live in this Mac's log: the relay
/// published and charged a deploy, and Yoke stopped before writing its line. They keep renewing
/// until taken down. The log isn't told apart by account, so after switching accounts a preview
/// this Mac logged as live under the other one hides the same id here.
pub fn unlisted(store: &Store, project: &str, hosted: Vec<Hosted>) -> Vec<Hosted> {
    hosted
        .into_iter()
        .filter(|h| {
            valid_id(&h.id)
                && project_of(&h.id) == project
                && h.pack.is_up()
                && live(store, &h.id).is_none()
        })
        .collect()
}

/// `unlisted`, with the list `read` from the relay, while no deploy or takedown of `project` holds
/// `write`, and none starts until it's done: a deploy in flight can be up on the relay before its
/// line is logged, and Take down would remove what is being deployed. Empty while one runs.
pub fn unlisted_while_quiet(
    store: &Store,
    project: &str,
    write: &std::sync::Mutex<()>,
    read: impl FnOnce() -> Option<Vec<Hosted>>,
) -> Vec<Hosted> {
    // A deploy that panicked leaves the lock poisoned but nothing in flight.
    let _quiet = match write.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => return Vec::new(),
    };
    read().map_or_else(Vec::new, |hosted| unlisted(store, project, hosted))
}

/// The previews the relay has up for the signed-in account that this Mac's log says it deployed,
/// whose project is in none of `projects`: forgotten by a Yoke from before Forget took previews
/// down. They renew until taken down, and no Deploy tab lists them. The account's other Macs
/// have projects this one doesn't know, so a preview this Mac never logged isn't one.
pub fn orphaned(store: &Store, projects: &[&str], hosted: Vec<Hosted>) -> Vec<Hosted> {
    let logged = deployed_here(store);
    hosted
        .into_iter()
        .filter(|h| {
            valid_id(&h.id)
                && h.pack.is_up()
                && refuse_orphan_take_down(projects, &h.id, &logged).is_none()
        })
        .collect()
}

/// The previews a deploy or rollback from this Mac went through for.
pub fn deployed_here(store: &Store) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for e in log_text(store)
        .lines()
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
        .filter(|e| e.ok && matches!(e.action.as_str(), "deploy" | "roll_back"))
    {
        if !ids.contains(&e.project) {
            ids.push(e.project);
        }
    }
    ids
}

/// Why preview `id` can't be taken down as a removed project's: its project is in Yoke, or this
/// Mac never deployed it (`logged` is `deployed_here`).
pub fn refuse_orphan_take_down(projects: &[&str], id: &str, logged: &[String]) -> Option<String> {
    if projects.contains(&project_of(id)) {
        Some("This preview's project is in Yoke. Take it down from its Ship tab.".into())
    } else if !logged.iter().any(|l| l == id) {
        Some(
            "This Mac never deployed this preview. Take it down from the Mac whose project it is."
                .into(),
        )
    } else {
        None
    }
}

/// Why a takedown pressed on a preview listed as missing from this Mac is refused: a deploy since
/// then has logged it, and this would take down what was just deployed.
pub fn refuse_unlisted_take_down(store: &Store, id: &str, unlisted: bool) -> Option<String> {
    (unlisted && live(store, id).is_some())
        .then(|| "This preview is on this Mac's list now. Refresh to see it.".into())
}

/// Take project `id`'s preview down.
pub fn take_down_at(base: &str, token: &Token, id: &str) -> Outcome {
    let Ok(url) = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}")) else {
        return refused("Yoke's server address isn't one it can deploy through.");
    };
    let token = match token(base) {
        Ok(t) => t,
        Err(e) => {
            return refused(crate::relay::token_refusal(
                e,
                "Log in to Yoke to take the preview down.",
            ))
        }
    };
    match agent()
        .delete(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
    {
        Ok(response) => {
            let status = response.status();
            if status == 200 && read(response).ok == Some(true) {
                Outcome::TakenDown
            } else {
                refused(takedown_reason(status))
            }
        }
        Err(ureq::Error::Status(code, _)) => refused(takedown_reason(code)),
        Err(_) => refused("Couldn't reach Yoke's server. Check the connection and try again."),
    }
}

/// Re-point project `id`'s preview to the upload before the one it shows now. `refusal` is asked
/// for a reason not to after the token, which can take a while to renew, and comes before its error.
pub fn roll_back_at(
    base: &str,
    token: &Token,
    id: &str,
    refusal: &dyn Fn() -> Option<String>,
) -> Outcome {
    let Ok(url) = crate::ai::endpoint_for(base, &format!("/api/deploys/{id}/rollback")) else {
        return refused("Yoke's server address isn't one it can deploy through.");
    };
    let token = token(base);
    if let Some(why) = refusal() {
        return refused(why);
    }
    let token = match token {
        Ok(token) => token,
        Err(e) => return not_rolled_back(e),
    };
    match agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
    {
        Ok(r) => match read(r).url {
            Some(url) if url.starts_with("https://") => Outcome::RolledBack { url },
            _ => refused(rollback_reason(0, "")),
        },
        Err(ureq::Error::Status(code, r)) => refused(rollback_reason(
            code,
            read(r).error.as_deref().unwrap_or(""),
        )),
        Err(_) => refused("Couldn't reach Yoke's server. Check the connection and try again."),
    }
}

/// The commit a project folder's repository is at, abbreviated; `None` outside a repository,
/// before the first commit, or without git. It stays on the Mac, in `deploys.jsonl`.
pub fn commit_of(folder: &Path) -> Option<String> {
    let git = crate::envfiles::git_path()?;
    let args = ["rev-parse", "--short=7", "HEAD"].map(String::from);
    let out = crate::envfiles::git_run(folder, git, &args, None).ok()?;
    let sha = out.stdout.trim();
    (out.code == Some(0) && sha.len() >= 7 && sha.chars().all(|c| c.is_ascii_hexdigit()))
        .then(|| sha.to_string())
}

/// Who acted, on which commit, and what product a first deploy adds, for a log line.
#[derive(Debug, Clone, Default)]
pub struct Who {
    pub by: Option<String>,
    pub commit: Option<String>,
    pub product: Option<Named>,
}

/// `DeployAccount`'s error once another account signed in; the two below word it for the person.
const OTHER_ACCOUNT: &str = "someone else signed in";

/// Why a deploy without a token to send isn't sent. Only someone signed out is told to log in, and
/// a server this sign-in isn't for is named.
pub(crate) fn no_token(e: String) -> String {
    use crate::auth::NoToken;
    if e == OTHER_ACCOUNT {
        return "Someone else signed in to Yoke after you pressed Deploy, so nothing was deployed. Deploy again to publish it from the account signed in now.".into();
    }
    match crate::auth::no_token(&e) {
        NoToken::NotCovered => return e,
        NoToken::SignedOut => "Sign up or log in to Yoke to deploy.",
        NoToken::NotSetUp => "This copy of Yoke isn't set up for signing in, so it can't deploy.",
        NoToken::Keychain => "Yoke couldn't read or save your sign-in in the Keychain, so nothing was deployed. Deploy again, and allow Yoke if your Mac asks. If it keeps happening, log in again.",
        NoToken::Unchecked => "Yoke couldn't check your sign-in, so nothing was deployed. Check the connection and deploy again.",
    }
    .into()
}

/// `no_token` for Roll back.
pub(crate) fn not_rolled_back(e: String) -> Outcome {
    use crate::auth::NoToken;
    if e == OTHER_ACCOUNT {
        return refused("Someone else signed in to Yoke after you pressed Roll back, so nothing was rolled back. Log in with the account that deployed this preview to roll it back.");
    }
    refused(match crate::auth::no_token(&e) {
        NoToken::NotCovered => return refused(e),
        NoToken::SignedOut => "Log in to Yoke to roll the preview back.",
        NoToken::NotSetUp => "This copy of Yoke isn't set up for signing in, so it can't roll the preview back.",
        NoToken::Keychain => "Yoke couldn't read or save your sign-in in the Keychain, so nothing was rolled back. Try again, and allow Yoke if your Mac asks. If it keeps happening, log in again.",
        NoToken::Unchecked => "Yoke couldn't check your sign-in, so nothing was rolled back. Check the connection and try again.",
    })
}

/// `not_rolled_back` for an account that couldn't be settled as Roll back was pressed. It may be said
/// after a wait, to someone who has logged in since.
pub(crate) fn not_settled(e: String) -> Outcome {
    match crate::auth::no_token(&e) {
        crate::auth::NoToken::SignedOut => refused("You weren't logged in to Yoke when you pressed Roll back, so nothing was rolled back. Once you're logged in, roll back again."),
        _ => not_rolled_back(e),
    }
}

/// Who is signed in, as their id and the name the log shows.
pub(crate) type SignedIn = Arc<dyn Fn() -> Option<(String, String)> + Send + Sync>;

/// The account one change to a preview is made with. Every request takes a current token for the
/// server it goes to, since a build can outlast the one before it, and only a token of the account
/// that began the change: the log names that account as who published the preview.
pub(crate) struct DeployAccount {
    /// Who began the change; `None` inside when their token doesn't say.
    began: Arc<OnceLock<Option<String>>>,
    source: Token,
    /// Who this Mac knows is signed in, without asking anyone.
    known: fn() -> Option<String>,
    person: SignedIn,
}

impl Default for DeployAccount {
    fn default() -> Self {
        let known = || match crate::auth::local_user() {
            crate::auth::LocalUser::Known(user) => Some(user),
            _ => None,
        };
        Self {
            person: Arc::new(crate::signed_in),
            ..Self::asking(crate::relay::clerk_token(), known)
        }
    }
}

impl DeployAccount {
    pub(crate) fn asking(source: Token, known: fn() -> Option<String>) -> Self {
        Self {
            began: Arc::default(),
            source,
            known,
            person: Arc::new(|| None),
        }
    }

    #[cfg(test)]
    pub(crate) fn named(self, person: SignedIn) -> Self {
        Self { person, ..self }
    }

    /// The settled account's name for the log: nobody's, if someone else is signed in by now or the
    /// token didn't say whose it is.
    pub(crate) fn by(&self) -> Option<String> {
        let began = self.began.get()?;
        let (user, name) = (self.person)()?;
        (began.as_ref() == Some(&user)).then_some(name)
    }

    /// Settle now whose change this is, or give the error that kept anyone from being named: left
    /// open, it would be whoever is signed in by the first request.
    pub(crate) fn settle(&self, relay: &str) -> Result<(), String> {
        match (self.known)() {
            Some(user) => {
                self.began.get_or_init(|| Some(user));
                Ok(())
            }
            None => self.token()(relay).map(drop),
        }
    }

    #[cfg(test)]
    pub(crate) fn holding(token: &str, server: &str) -> Self {
        let (token, only) = (token.to_string(), server.to_string());
        let source: Token = Arc::new(move |server| {
            if server == only {
                Ok(token.clone())
            } else {
                Err(format!("{}{server}.", crate::auth::NOT_COVERED))
            }
        });
        Self::asking(source, || None)
    }

    pub(crate) fn token(&self) -> Token {
        let began = Arc::clone(&self.began);
        let source = Arc::clone(&self.source);
        Arc::new(move |server| match source(server) {
            Ok(token) => {
                let account = crate::auth::sub_claim(&token);
                if *began.get_or_init(|| account.clone()) == account {
                    Ok(token)
                } else {
                    Err(OTHER_ACCOUNT.into())
                }
            }
            Err(e) => Err(e),
        })
    }

    pub(crate) fn origin<'a>(&self, relay: &'a str) -> Origin<'a> {
        Origin {
            relay,
            account: self.began.get().cloned().flatten(),
        }
    }
}

pub(crate) struct Origin<'a> {
    pub relay: &'a str,
    pub account: Option<String>,
}

/// One line of `deploys.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    pub at: i64,
    /// The preview's id: its project's, or a named product's (`project_of`). An older Yoke, which
    /// knows no products, finds no project by that id and leaves the line alone.
    pub project: String,
    /// What a named product is called and published from; none for a project's own preview.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product: Option<Named>,
    /// `deploy`, `roll_back` or `take_down`.
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Refused only because everything was stopped, so `reason` holds until Resume.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stopped: bool,
    /// How to undo it, for a deploy that went through.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo: Option<String>,
    /// Files a deploy left out because they look private.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
    /// The signed-in person's name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// The project's commit when it was deployed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// The relay that published this preview, when recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) relay: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) account: Option<String>,
    /// Which address an automatic takedown removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    removed_url: Option<String>,
}

/// Log what was done to preview `project` and return the line written.
pub fn log(store: &Store, project: &str, action: &str, outcome: &Outcome, at: i64) -> Entry {
    log_by(store, project, action, outcome, at, &Who::default())
}

/// `log`, naming who acted and the commit. A product already in the log keeps its name and folder.
pub fn log_by(
    store: &Store,
    project: &str,
    action: &str,
    outcome: &Outcome,
    at: i64,
    who: &Who,
) -> Entry {
    let entry = entry_for(store, project, action, outcome, at, who);
    let _ = append_log(store, &entry);
    entry
}

pub(crate) fn log_on(
    store: &Store,
    project: &str,
    action: &str,
    outcome: &Outcome,
    at: i64,
    who: &Who,
    origin: Origin<'_>,
) -> Entry {
    let mut entry = entry_for(store, project, action, outcome, at, who);
    if entry.ok {
        entry.relay = Some(origin.relay.into());
        entry.account = origin.account;
    }
    let _ = append_log(store, &entry);
    entry
}

fn entry_for(
    store: &Store,
    project: &str,
    action: &str,
    outcome: &Outcome,
    at: i64,
    who: &Who,
) -> Entry {
    Entry {
        at,
        project: project.into(),
        product: who.product.clone().or_else(|| product_of(store, project)),
        action: action.into(),
        url: match outcome {
            Outcome::Deployed { url, .. } | Outcome::RolledBack { url } => Some(url.clone()),
            _ => None,
        },
        ok: !matches!(outcome, Outcome::Refused { .. }),
        reason: match outcome {
            Outcome::Refused { reason } => Some(reason.clone()),
            _ => None,
        },
        stopped: matches!(outcome, Outcome::Refused { reason } if reason == STOPPED),
        undo: match outcome {
            Outcome::Deployed { .. } => Some("take the preview down".into()),
            Outcome::RolledBack { .. } => Some("roll back again".into()),
            _ => None,
        },
        skipped: match outcome {
            Outcome::Deployed { skipped, .. } => skipped.clone(),
            _ => Vec::new(),
        },
        by: who.by.clone(),
        commit: who.commit.clone(),
        relay: None,
        account: None,
        removed_url: None,
    }
}

fn append_log(store: &Store, entry: &Entry) -> io::Result<()> {
    let _g = store.lock();
    write_log(store, entry)
}

/// Append while holding the store lock.
fn write_log(store: &Store, entry: &Entry) -> io::Result<()> {
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))?;
    writeln!(f, "{}", serde_json::to_string(entry)?)
}

/// Keep the pending intent until the result is durably recorded.
pub(crate) fn log_forgotten(
    store: &Store,
    preview: &Entry,
    relay: &str,
    outcome: &Outcome,
) -> io::Result<()> {
    let mut entry = entry_for(
        store,
        &preview.project,
        "take_down",
        outcome,
        crate::limit_move::now_secs(),
        &Who {
            by: preview.by.clone(),
            commit: preview.commit.clone(),
            product: preview.product.clone(),
        },
    );
    entry.relay = Some(relay.into());
    entry.removed_url = preview.url.clone();
    let _g = store.lock();
    if !entry.ok {
        let text = read_log(store)?;
        let repeated = text
            .lines()
            .rev()
            .filter_map(|line| serde_json::from_str::<Entry>(line).ok())
            .find(|last| {
                last.action == "take_down"
                    && last.project == entry.project
                    && last.removed_url == entry.removed_url
                    && last.relay == entry.relay
            })
            .is_some_and(|last| !last.ok && last.reason == entry.reason);
        if repeated {
            return Ok(());
        }
    }
    write_log(store, &entry)
}

fn read_log(store: &Store) -> io::Result<String> {
    match std::fs::read_to_string(store.dir().join(LOG)) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e),
    }
}

/// The latest live record per preview address. Two accounts can deploy the same project id.
pub(crate) fn live_previews(store: &Store) -> io::Result<Vec<Entry>> {
    let _guard = store.lock();
    let text = read_log(store)?;
    let mut addresses = HashSet::new();
    let mut taken_down = HashSet::new();
    let mut live = Vec::new();
    for entry in text
        .lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<Entry>(line).ok())
    {
        if !entry.ok || taken_down.contains(&entry.project) {
            continue;
        }
        if entry.action == "take_down" {
            if let Some(url) = entry.removed_url {
                addresses.insert((entry.project, url));
            } else {
                // Older takedowns recorded only the id.
                taken_down.insert(entry.project);
            }
        } else if let Some(url) = &entry.url {
            if addresses.insert((entry.project.clone(), url.clone())) {
                live.push(entry);
            }
        }
    }
    Ok(live)
}

fn log_text(store: &Store) -> String {
    std::fs::read_to_string(store.dir().join(LOG)).unwrap_or_default()
}

/// What named product `id` is called and published from, as the log last had it.
pub fn product_of(store: &Store, id: &str) -> Option<Named> {
    history(store, id).into_iter().next()?.product
}

/// A named product that is up, with its preview's id.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Listed {
    pub id: String,
    #[serde(flatten)]
    pub product: Named,
}

/// `project`'s named products that are up, in the order they were first deployed.
/// An error when the log can't be read: that says nothing of what is up.
pub fn named(store: &Store, project: &str) -> io::Result<Vec<Listed>> {
    let mut products: Vec<(String, Option<Named>)> = Vec::new();
    for e in read_log(store)?
        .lines()
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
        .filter(|e| e.ok && e.project != project && project_of(&e.project) == project)
    {
        let product = if e.action == "take_down" {
            None
        } else {
            e.product
        };
        if let Some((_, current)) = products.iter_mut().find(|(id, _)| *id == e.project) {
            *current = product;
        } else {
            products.push((e.project, product));
        }
    }
    Ok(products
        .into_iter()
        .filter_map(|(id, product)| {
            Some(Listed {
                id,
                product: product?,
            })
        })
        .collect())
}

/// How many times each preview was taken down, by its id.
pub(crate) fn taken_down(store: &Store) -> io::Result<HashMap<String, usize>> {
    let mut times = HashMap::new();
    for e in read_log(store)?
        .lines()
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
        .filter(|e| e.ok && e.action == "take_down")
    {
        *times.entry(e.project).or_default() += 1;
    }
    Ok(times)
}

/// The preview's address while it is up: its newest successful deploy, unless a takedown came
/// after it.
pub fn live(store: &Store, project: &str) -> Option<String> {
    live_deploy(store, project).and_then(|e| e.url)
}

/// The log line of `project`'s live preview, if it has one: its address and what it left out.
pub fn live_deploy(store: &Store, project: &str) -> Option<Entry> {
    let last = history(store, project).into_iter().next()?;
    (last.action != "take_down").then_some(last)
}

/// `live_deploy`, or an error when the log can't be read: that doesn't say the preview is down.
pub fn read_live_deploy(store: &Store, project: &str) -> io::Result<Option<Entry>> {
    read_log(store)?;
    Ok(live_deploy(store, project))
}

/// Every preview `deploys.jsonl` names, newest first, each once.
pub fn logged_previews(store: &Store) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    for e in log_text(store)
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
    {
        if !seen.contains(&e.project) {
            seen.push(e.project);
        }
    }
    seen
}

/// How many of the project's log lines the Deploy tab lists.
const HISTORY: usize = 20;

/// The project's deploys, rollbacks and takedowns that went through, newest first: at most
/// `HISTORY`, and every line stays in `deploys.jsonl`.
pub fn history(store: &Store, project: &str) -> Vec<Entry> {
    log_text(store)
        .lines()
        .rev()
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
        .filter(|e| e.project == project && e.ok)
        .take(HISTORY)
        .collect()
}

/// How far the deploy log goes now, for `undone_since`: it only grows.
pub(crate) fn log_position(store: &Store) -> io::Result<usize> {
    Ok(read_log(store)?.lines().count())
}

/// The newest `take_down` or `roll_back` of preview `id` that went through since `position`.
pub(crate) fn undone_since(store: &Store, position: usize, id: &str) -> io::Result<Option<String>> {
    Ok(read_log(store)?
        .lines()
        .skip(position)
        .filter_map(|l| serde_json::from_str::<Entry>(l).ok())
        .filter(|e| e.project == id && e.ok && e.action != "deploy")
        .last()
        .map(|e| e.action))
}

/// Whether the live preview has an earlier upload to go back to: two deploys since the last
/// takedown, which deletes the Worker and every upload with it. The relay has the last word.
pub fn can_roll_back(store: &Store, project: &str) -> bool {
    let h = history(store, project);
    let since = h.iter().take_while(|e| e.action != "take_down");
    !h.is_empty()
        && h[0].action != "take_down"
        && since.filter(|e| e.action == "deploy").count() >= 2
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    type Seen = Arc<Mutex<Vec<(String, String)>>>;

    #[test]
    fn reads_access_and_sends_only_the_chosen_mode_and_saved_room() {
        let (base, seen) = relay(vec![
            ("200 OK", r#"{"access":"permissioned"}"#),
            ("200 OK", r#"{"access":"public","before":"permissioned"}"#),
        ]);
        assert_eq!(
            access_at(&base, &token(), "p").as_deref(),
            Some("permissioned")
        );
        set_access_at(
            &base,
            &token(),
            "p",
            "public",
            Some("0123456789abcdef0123456789abcdef"),
        )
        .unwrap();
        let requests = seen.lock().unwrap();
        assert_eq!(requests[0].0, "GET /api/deploys/p/access HTTP/1.1");
        assert_eq!(requests[1].0, "PUT /api/deploys/p/access HTTP/1.1");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&requests[1].1).unwrap(),
            serde_json::json!({"access":"public", "room":"0123456789abcdef0123456789abcdef"})
        );
        assert!(set_access_at(&base, &token(), "p", "unknown", None).is_err());
    }

    #[test]
    fn sets_a_preview_to_admins_only_and_reads_it_back() {
        let (base, seen) = relay(vec![
            ("200 OK", r#"{"access":"admins","before":"permissioned"}"#),
            ("200 OK", r#"{"access":"admins"}"#),
            ("200 OK", r#"{"access":"public","before":"admins"}"#),
        ]);
        let set = |access| set_access_at(&base, &token(), "p", access, None);
        assert_eq!(set("admins").unwrap(), "permissioned");
        assert_eq!(access_at(&base, &token(), "p").as_deref(), Some("admins"));
        assert_eq!(set("public").unwrap(), "admins");
        assert_eq!(seen.lock().unwrap()[0].1, r#"{"access":"admins"}"#);
    }

    #[test]
    fn an_older_preview_without_a_gate_is_open_to_anyone_and_opens_at_its_address() {
        let preview = "https://ydp-test.example.workers.dev";
        let null = ("200 OK", r#"{"access":null}"#);
        let up = r#"{"state":"live","paid_until":null,"price_credits":5}"#;
        let (base, _) = relay(vec![null, ("200 OK", up), null, ("200 OK", up)]);
        assert_eq!(access_at(&base, &token(), "p").as_deref(), Some("ungated"));
        assert_eq!(
            open_access_at(&base, &token(), "p", preview, false).unwrap(),
            preview
        );
        // Another account's preview gets the same null, and no grant.
        let none = r#"{"state":"none","paid_until":null,"price_credits":5}"#;
        let refused = ("404 Not Found", "{}");
        let (base, _) = relay(vec![
            null,
            ("200 OK", none),
            null,
            ("200 OK", none),
            refused,
        ]);
        assert_eq!(access_at(&base, &token(), "p"), None);
        assert!(open_access_at(&base, &token(), "p", preview, false).is_err());
        let (base, _) = relay(vec![("200 OK", "{}"), ("200 OK", r#"{"access":"odd"}"#)]);
        assert_eq!(access_at(&base, &token(), "p"), None);
        assert_eq!(access_at(&base, &token(), "p"), None);
    }

    #[test]
    fn opens_public_previews_without_a_grant_and_never_guesses_unreadable_access() {
        let preview = "https://ydp-test.example.workers.dev";
        let (base, _) = relay(vec![("200 OK", r#"{"access":"public"}"#)]);
        assert_eq!(
            open_access_at(&base, &token(), "p", preview, false).unwrap(),
            preview
        );
        let (base, _) = relay(vec![("503 Unavailable", "{}"), ("403 Forbidden", "{}")]);
        assert!(open_access_at(&base, &token(), "p", preview, false).is_err());
        assert!(open_access_at(&base, &token(), "p", "http://example.test", false).is_err());
    }

    #[test]
    fn sends_a_grant_only_to_the_canonical_user_content_origin() {
        let grant = "a".repeat(64) + "." + &"b".repeat(64);
        let receipt: &'static str = Box::leak(serde_json::json!({"token":grant,"name":"ydp-aaaaaaaaaaaaaaaaaaaa","url":"https://project--ydp-aaaaaaaaaaaaaaaaaaaa.users.example.test"}).to_string().into_boxed_str());
        let answers = || {
            vec![
                ("200 OK", r#"{"access":"permissioned"}"#),
                ("200 OK", receipt),
            ]
        };
        let preview = "https://project--ydp-aaaaaaaaaaaaaaaaaaaa.users.example.test";
        let (base, seen) = relay(answers());
        let opened = open_access_at(&base, &token(), "p", preview, false).unwrap();
        let parsed = tauri::Url::parse(&opened).unwrap();
        assert_eq!(
            parsed.host_str(),
            Some("project--ydp-aaaaaaaaaaaaaaaaaaaa.users.example.test")
        );
        assert_eq!(parsed.path(), "/__yoke/access");
        assert_eq!(
            seen.lock().unwrap()[1].0,
            "POST /api/deploys/p/grant HTTP/1.1"
        );
        let (base, seen) = relay(answers());
        assert_eq!(
            open_access_at(&base, &token(), "p", preview, true).unwrap(),
            opened
        );
        assert_eq!(
            seen.lock().unwrap()[1].0,
            "POST /api/deploys/p/grant?brief=1 HTTP/1.1"
        );
        let (base, _) = relay(answers());
        assert!(open_access_at(&base, &token(), "p", "https://attacker.example", false).is_err());
    }

    /// A fake relay answering each request in turn, recording its request line and body.
    pub(crate) fn relay(answers: Vec<(&'static str, &'static str)>) -> (String, Seen) {
        relay_holding(answers, |_| {})
    }

    /// `relay`, which runs `hold` with each request's number once it has it all, before answering.
    pub(crate) fn relay_holding(
        answers: Vec<(&'static str, &'static str)>,
        hold: impl Fn(usize) + Send + 'static,
    ) -> (String, Seen) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = Arc::clone(&seen);
        // one-shot: a stand-in relay that answers the test's requests, then ends
        std::thread::spawn(move || {
            for (n, (code, body)) in answers.into_iter().enumerate() {
                let (mut socket, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut chunk = [0; 65536];
                loop {
                    let text = String::from_utf8_lossy(&request).to_string();
                    if let Some(end) = text.find("\r\n\r\n") {
                        let length = text[..end]
                            .lines()
                            .find_map(|l| {
                                l.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap())
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + length {
                            break;
                        }
                    }
                    let n = socket.read(&mut chunk).unwrap();
                    assert!(n > 0);
                    request.extend_from_slice(&chunk[..n]);
                }
                let text = String::from_utf8_lossy(&request).to_string();
                assert!(text.contains("Bearer test-token"), "{text}");
                println!("{}", text.split("\r\n\r\n").next().unwrap_or(""));
                let line = text.lines().next().unwrap_or("").to_string();
                let body_text = text.split("\r\n\r\n").nth(1).unwrap_or("").to_string();
                log.lock().unwrap().push((line, body_text));
                hold(n);
                let response = format!(
                    "HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).unwrap();
            }
        });
        (base, seen)
    }

    pub(crate) fn token() -> Token {
        Arc::new(|_| Ok("test-token".into()))
    }

    #[test]
    fn a_deploy_token_had_for_one_server_is_not_handed_to_another() {
        let account = DeployAccount::holding("t", "http://127.0.0.1:1");
        let elsewhere = "This Mac's sign-in isn't for https://not-yoke.invalid.";
        assert_eq!(
            account.settle("https://not-yoke.invalid"),
            Err(elsewhere.into())
        );
        let token = account.token();
        assert_eq!(token("http://127.0.0.1:1"), Ok("t".into()));
        assert_eq!(token("https://not-yoke.invalid"), Err(elsewhere.into()));
        assert_eq!(account.settle("http://127.0.0.1:1"), Ok(()));
    }

    #[test]
    fn each_preview_request_asks_for_the_token_of_the_relay_it_goes_to() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let asked = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = Arc::clone(&asked);
        let token: Token = Arc::new(move |server| {
            log.lock().unwrap().push(server.to_string());
            Err("not this server's sign-in".into())
        });
        assert_eq!(access_at(&base, &token, "p"), None);
        assert!(set_access_at(&base, &token, "p", "public", None).is_err());
        assert!(open_access_at(&base, &token, "p", "https://p.example", false).is_err());
        assert_eq!(pack_at(&base, &token, "p"), None);
        assert_eq!(hosted_at(&base, &token), None);
        let _ = take_down_at(&base, &token, "p");
        let _ = roll_back_at(&base, &token, "p", &|| None);
        let asked = asked.lock().unwrap();
        assert!(asked.len() >= 7, "{asked:?}");
        assert!(asked.iter().all(|s| *s == base), "{asked:?}");
        assert!(l.accept().is_err(), "a request went out without a token");
    }

    /// The `n`th access token of `user`, one the stand-in relay takes.
    pub(crate) fn token_for(user: &str, n: u32) -> String {
        let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
        let claims = serde_json::json!({ "sub": user, "n": n }).to_string();
        format!("test-token.{}.signed", b64.encode(claims))
    }

    #[test]
    fn a_sign_in_that_cant_be_checked_is_not_called_signed_out() {
        let unchecked: Token =
            Arc::new(|_| Err("sign-in failed: couldn't reach Clerk (Dns)".into()));
        let words = refused("Yoke couldn't check your sign-in, so nothing was deployed. Check the connection and deploy again.");
        let site = site(&[("index.html", "hi")]);
        let worker = worker_project(WORKER_CONFIG, BUILDS);
        for folder in [site.path(), worker.path()] {
            let said = deploy_at("http://127.0.0.1:9", &unchecked, "01P", folder, &|| false);
            assert_eq!(said, words, "{folder:?}");
        }
    }

    #[test]
    fn a_missing_sign_in_is_told_apart_from_a_bad_connection() {
        use crate::auth::AuthError;
        let not_set_up = AuthError::NotConfigured("write /Users/x/clerk.json".into()).to_string();
        let keychain = AuthError::Failed("Keychain read failed (-128)".into()).to_string();
        let not_covered = AuthError::NotCovered("https://keychain.example".into()).to_string();
        let names_it = "This Mac's sign-in isn't for https://keychain.example, ";
        assert!(not_covered.starts_with(names_it), "{not_covered}");
        for (error, deploy, roll_back) in [
            (
                not_covered.clone(),
                not_covered.as_str(),
                not_covered.as_str(),
            ),
            (
                not_set_up,
                "This copy of Yoke isn't set up for signing in, so it can't deploy.",
                "This copy of Yoke isn't set up for signing in, so it can't roll the preview back.",
            ),
            (
                keychain,
                "Yoke couldn't read or save your sign-in in the Keychain, so nothing was deployed. Deploy again, and allow Yoke if your Mac asks. If it keeps happening, log in again.",
                "Yoke couldn't read or save your sign-in in the Keychain, so nothing was rolled back. Try again, and allow Yoke if your Mac asks. If it keeps happening, log in again.",
            ),
        ] {
            assert_eq!(no_token(error.clone()), deploy);
            assert_eq!(not_rolled_back(error), refused(roll_back));
        }
    }

    #[test]
    fn each_request_of_a_deploy_carries_the_newest_token_of_the_same_account() {
        let asked = Arc::new(Mutex::new(0));
        let count = Arc::clone(&asked);
        let account = DeployAccount::asking(
            Arc::new(move |_| {
                let mut n = count.lock().unwrap();
                *n += 1;
                Ok(token_for("user_a", *n))
            }),
            || None,
        );
        let token = account.token();
        assert_eq!(token("s"), Ok(token_for("user_a", 1)));
        assert_eq!(token("s"), Ok(token_for("user_a", 2)));
        assert_eq!(account.token()("s"), Ok(token_for("user_a", 3)));
    }

    fn site(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (p, text) in files {
            let path = dir.path().join(p);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        dir
    }

    #[test]
    fn finds_the_built_site_before_the_project_folder() {
        let d = site(&[("index.html", "src"), ("dist/index.html", "built")]);
        assert_eq!(site_dir(d.path()), Some(d.path().join("dist")));
        let d = site(&[("index.html", "plain")]);
        assert_eq!(site_dir(d.path()), Some(d.path().join("")));
        let d = site(&[("README.md", "no site")]);
        assert_eq!(site_dir(d.path()), None);
        // A code project's root is its source, never a site.
        let d = site(&[("index.html", "src"), ("package.json", "{}")]);
        assert_eq!(site_dir(d.path()), None);
        #[cfg(unix)]
        {
            let elsewhere = site(&[("index.html", "elsewhere")]);
            let d = site(&[("README.md", "x")]);
            std::os::unix::fs::symlink(elsewhere.path(), d.path().join("dist")).unwrap();
            assert_eq!(
                site_dir(d.path()),
                None,
                "a linked site folder is never used"
            );
        }
    }

    #[test]
    fn a_picked_folder_is_the_site_itself_unless_it_is_code() {
        let d = site(&[("index.html", "front"), ("build/index.html", "a page")]);
        assert_eq!(site_of("p.k", d.path()), Some(d.path().into()));
        assert_eq!(
            site_of("p", d.path()),
            Some(d.path().join("build")),
            "a project's own preview still comes from its build"
        );
        let d = site(&[
            ("index.html", "src"),
            ("package.json", "{}"),
            ("dist/index.html", "built"),
        ]);
        assert_eq!(site_of("p.k", d.path()), Some(d.path().join("dist")));
        let d = site(&[("index.html", "src"), ("package.json", "{}")]);
        assert_eq!(site_of("p.k", d.path()), None);
    }

    fn project(folder: &Path) -> Project {
        serde_json::from_value(serde_json::json!({
            "id": "01JP", "name": "Metrics", "folder": folder,
            "kitchen": {"host": "local", "name": "k"}
        }))
        .unwrap()
    }

    fn pick(name: &str, folder: &str) -> Named {
        Named {
            name: name.into(),
            folder: folder.into(),
        }
    }

    #[test]
    fn a_name_is_always_the_same_preview_and_never_in_its_id() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let d = site(&[("docs/index.html", "x")]);
        let add = |name: &str| new_product(&store, &project(d.path()), &pick(name, "docs"));
        let (id, product, _) = add("  Docs   Site ").unwrap();
        // The first 16 hex digits of SHA-256 of "01JP\ndocs site", worked out apart from this code.
        assert_eq!(id, "01JP.786b15ecd0f3da6e");
        assert_eq!(product, pick("Docs Site", "docs"));
        assert_eq!(add("docs site").unwrap().0, id);
        assert_ne!(add("Docs").unwrap().0, id);
        assert_eq!(project_of(&id), "01JP");
        assert_eq!(project_of("01JP"), "01JP");
    }

    #[test]
    fn a_product_needs_a_name_not_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let d = site(&[("docs/index.html", "x")]);
        let add = |name: &str| new_product(&store, &project(d.path()), &pick(name, "docs"));
        assert_eq!(add(" \n ").unwrap_err(), "Give the product a name.");
        let long = "é".repeat(MAX_NAME + 1);
        assert_eq!(
            add(&long).unwrap_err(),
            "Use a name of 40 characters or fewer."
        );
        assert!(add(&"é".repeat(MAX_NAME)).is_ok());
        assert_eq!(
            add("metrics").unwrap_err(),
            "This project already uses the name metrics."
        );
        let mut spaced_project = project(d.path());
        spaced_project.name = "Build   Metrics".into();
        assert!(new_product(&store, &spaced_project, &pick("build metrics", "docs")).is_err());
        let (id, product, _) = add("Docs").unwrap();
        let who = Who {
            product: Some(product),
            ..Who::default()
        };
        log_by(&store, &id, "deploy", &refused("no"), 1, &who);
        assert!(
            add("Docs").is_ok(),
            "a first deploy that failed can be tried again"
        );
        log_by(&store, &id, "deploy", &deployed("https://d"), 2, &who);
        assert_eq!(
            add("DOCS").unwrap_err(),
            "This project already uses the name DOCS."
        );
        log(&store, &id, "take_down", &Outcome::TakenDown, 3);
        assert_eq!(
            add("Docs").unwrap().0,
            id,
            "free again, at the same address"
        );
    }

    #[test]
    fn a_named_product_cannot_publish_the_project_root() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let site = site(&[("index.html", "the project")]);
        let p = project(site.path());
        let refusal = "Pick a folder inside this project.";
        let add = |folder| new_product(&store, &p, &pick("Docs", folder));
        for root in ["", ".", &p.folder] {
            assert_eq!(add(root).unwrap_err(), refusal, "{root:?}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(site.path(), site.path().join("root")).unwrap();
            assert_eq!(add("root").unwrap_err(), refusal);
            assert_eq!(
                source(&p, "01JP.k", Some(&pick("Docs", "root"))),
                Err(refusal.into())
            );
        }
    }

    #[test]
    fn a_product_comes_only_from_a_public_folder_of_its_project() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let elsewhere = site(&[("index.html", "elsewhere")]);
        let d = site(&[
            ("docs/index.html", "x"),
            (".hidden/site/index.html", "x"),
            ("node_modules/pkg/index.html", "x"),
            ("Secrets/site/index.html", "x"),
            (".well-known/index.html", "x"),
        ]);
        let add = |folder: &str| new_product(&store, &project(d.path()), &pick("Docs", folder));
        let full = |p: &Path| p.display().to_string();
        assert_eq!(add(&full(&d.path().join("docs"))).unwrap().1.folder, "docs");
        assert_eq!(
            add(&full(&d.path().canonicalize().unwrap().join("docs")))
                .unwrap()
                .1
                .folder,
            "docs"
        );
        assert_eq!(add(".well-known").unwrap().1.folder, ".well-known");
        let outside = "Pick a folder inside this project.";
        let private =
            |name: &str| format!("Yoke never publishes from a folder called {name}. Pick another.");
        let refusals = [
            (full(elsewhere.path()), outside.into()),
            (full(d.path().parent().unwrap()), outside.into()),
            ("missing".into(), outside.into()),
            ("docs/index.html".into(), outside.into()),
            (".hidden/site".into(), private(".hidden")),
            ("node_modules/pkg".into(), private("node_modules")),
            ("Secrets/site".into(), private("Secrets")),
        ];
        for (folder, why) in refusals {
            assert_eq!(add(&folder).unwrap_err(), why, "{folder}");
        }
        #[cfg(unix)]
        {
            let link =
                |to: &Path, at: &str| std::os::unix::fs::symlink(to, d.path().join(at)).unwrap();
            link(elsewhere.path(), "out");
            link(&d.path().join("Secrets"), "fine");
            link(&d.path().join("docs"), ".docs");
            link(&d.path().join("docs"), "manual");
            assert_eq!(add("out").unwrap_err(), outside);
            assert_eq!(add("fine/site").unwrap_err(), private("Secrets"));
            assert_eq!(add(".docs").unwrap_err(), private(".docs"));
            assert_eq!(
                add("manual").unwrap().1.folder,
                "manual",
                "keep the selection so it can be checked on redeploy"
            );
            let (id, product, source) = add("manual").unwrap();
            assert_eq!(source, d.path().join("docs"));
            std::fs::remove_file(d.path().join("manual")).unwrap();
            link(elsewhere.path(), "manual");
            assert!(super::source(&project(d.path()), &id, Some(&product)).is_err());
        }
    }

    #[test]
    fn a_products_folder_is_checked_again_at_each_deploy() {
        let d = site(&[("docs/index.html", "x")]);
        let p = project(d.path());
        let docs = pick("Docs", "docs");
        assert_eq!(source(&p, "01JP", None).unwrap(), d.path());
        assert_eq!(
            source(&p, "01JP.k", Some(&docs)).unwrap(),
            d.path().join("docs")
        );
        assert_eq!(
            source(&p, "01JP.k", None).unwrap_err(),
            "Add this product again to deploy it.",
            "a product the log doesn't know never publishes the project's folder"
        );
        #[cfg(unix)]
        {
            let elsewhere = site(&[("index.html", "elsewhere")]);
            std::fs::remove_dir_all(d.path().join("docs")).unwrap();
            std::os::unix::fs::symlink(elsewhere.path(), d.path().join("docs")).unwrap();
            assert_eq!(
                source(&p, "01JP.k", Some(&docs)).unwrap_err(),
                "Pick a folder inside this project."
            );
        }
    }

    #[test]
    fn knows_secret_names_from_site_files() {
        for name in [
            "credentials",
            "secrets",
            "secret",
            "env",
            "CREDENTIALS",
            "secrets.json",
            "Secrets.JSON",
            "secrets.js",
            "secrets.json.bak",
            "env.development",
            "env.cjs.bak",
            "server.key",
            "KEY.PEM",
            "id_ed25519",
            "id_rsa.pub",
            "app.js.map",
            "App.JS.MAP",
            "app.mjs.map",
            "app.css.map",
            "types.d.ts.map",
            "styles.scss.map",
            "mod.wasm.map",
            "page.vue.map",
            "secrets.",
            "client_secret.json",
            "client_secret_123.json",
            "credentials-prod.json",
            "secrets_prod.yml",
            "client_secret.txt",
            "prod-credentials.csv",
            "aws_credentials",
            "secret.properties",
            "app-secrets.cfg",
        ] {
            assert!(secret(name), "{name} should be left out");
        }
        for name in [
            "env.js",
            "ENV.JS",
            "env.css",
            "secrets.png",
            "credentials.svg",
            "environment.html",
            "world.map",
            "levels.map",
            "index.html",
            "keyboard.js",
            "monkey.png",
            "secretary.html",
            "secretary.json",
            "credentials-page.html",
            "credentials.html",
            "level.1.map",
        ] {
            assert!(!secret(name), "{name} should be sent");
        }
    }

    #[test]
    fn a_log_that_can_t_be_read_doesn_t_say_the_preview_is_down() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        assert_eq!(read_live_deploy(&store, "p1").unwrap(), None);
        let up = Outcome::Deployed {
            url: "https://own".into(),
            skipped: vec![],
        };
        let entry = log(&store, "p1", "deploy", &up, 1);
        assert_eq!(read_live_deploy(&store, "p1").unwrap(), Some(entry));
        std::fs::write(dir.path().join(LOG), [0xff, 0xfe, b'\n']).unwrap();
        assert!(read_live_deploy(&store, "p1").is_err());
    }

    #[test]
    fn a_refusal_says_when_only_a_stop_made_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().into());
        let site = site(&[("index.html", "x")]);
        let stopped = deploy_at("http://127.0.0.1:9", &token(), "p1", site.path(), &|| true);
        assert!(log(&store, "p1", "deploy", &stopped, 1).stopped);
        let entry = log(&store, "p1", "deploy", &refused("nope"), 2);
        assert!(!entry.stopped);
        assert!(!serde_json::to_string(&entry).unwrap().contains("stopped"));
    }

    #[test]
    fn checks_stop_again_before_sending() {
        let d = site(&[("index.html", "x")]);
        assert_eq!(
            deploy_at("http://127.0.0.1:9", &token(), "01P", d.path(), &|| true),
            refused("Everything is stopped. Resume to deploy a preview.")
        );
    }

    #[test]
    fn reads_the_previews_billing_and_says_nothing_it_cant_vouch_for() {
        let (base, seen) = relay(vec![
            (
                "200 OK",
                r#"{"state":"paused","paid_until":1765000000000,"price_credits":5}"#,
            ),
            (
                "200 OK",
                r#"{"state":"gone","paid_until":null,"price_credits":5}"#,
            ),
            ("401 Unauthorized", r#"{"error":"unauthorized"}"#),
        ]);
        assert_eq!(
            pack_at(&base, &token(), "01P"),
            Some(Pack {
                state: "paused".into(),
                paid_until: Some(1765000000000),
                price_credits: 5,
                workers: None,
                worker_secrets: None,
            })
        );
        assert!(seen.lock().unwrap()[0]
            .0
            .starts_with("GET /api/deploys/01P "));
        assert_eq!(pack_at(&base, &token(), "01P"), None);
        assert_eq!(pack_at(&base, &token(), "01P"), None);
        let signed_out: Token = Arc::new(|_| Err("signed out".into()));
        assert_eq!(pack_at("http://127.0.0.1:9", &signed_out, "01P"), None);
    }

    #[test]
    fn says_a_failed_takedown_failed_in_its_own_words() {
        let (base, _) = relay(vec![(
            "502 Bad Gateway",
            r#"{"error":"cloudflare_failed"}"#,
        )]);
        assert_eq!(
            take_down_at(&base, &token(), "01PROJECT"),
            refused("The preview wasn't taken down. Try again in a minute.")
        );
    }

    #[test]
    fn bundles_the_site_without_hidden_files_node_modules_or_links() {
        let d = site(&[
            ("index.html", "<h1>hi</h1>"),
            ("assets/app.js", "1"),
            (".env", "SECRET=1"),
            (".git/config", "x"),
            (".well-known/security.txt", "Contact: x"),
            ("server.key", "PRIVATE"),
            ("certs/site.pem", "PRIVATE"),
            ("KEY.PEM", "PRIVATE"),
            ("id_ed25519", "PRIVATE"),
            ("secrets.json", "{}"),
            ("env.production", "X=1"),
            ("environment.html", "kept"),
            ("env.js", "kept"),
            ("credentials/index.html", "in a private folder"),
            ("env/app.js", "kept"),
            ("env.development", "X=1"),
            ("secrets.env", "X=1"),
            ("credentials.csv", "a,b"),
            ("secrets.json.bak", "{}"),
            ("assets/app.js.map", "{}"),
            ("world.map", "kept"),
            ("node_modules/x/index.js", "x"),
        ]);
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/hosts", d.path().join("hosts")).unwrap();
        #[cfg(unix)]
        assert!(std::process::Command::new("mkfifo")
            .arg(d.path().join("pipe"))
            .status()
            .unwrap()
            .success());
        let b = bundle(d.path()).unwrap();
        let paths: Vec<_> = b.files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(
            paths,
            [
                "/.well-known/security.txt",
                "/assets/app.js",
                "/env.js",
                "/env/app.js",
                "/environment.html",
                "/index.html",
                "/world.map"
            ]
        );
    }

    #[test]
    fn leaves_out_private_folders_whole_and_lists_what_it_skipped() {
        let d = site(&[
            ("index.html", "x"),
            ("credentials.js", "PRIVATE"),
            ("secrets/token.txt", "PRIVATE"),
            ("secrets/nested/index.html", "PRIVATE"),
            ("secrets/my token.txt", "a name the relay couldn't take"),
            ("secrets/.git/HEAD", "hidden, not listed"),
            ("Credentials/api-key", "PRIVATE"),
            (".ssh/config", "PRIVATE"),
            (".aws/credentials", "PRIVATE"),
            ("docs/secrets.md", "PRIVATE"),
            ("docs/secrets-guide/index.html", "kept"),
            (".git/HEAD", "hidden, not listed"),
            ("node_modules/x.js", "not listed"),
        ]);
        let b = bundle(d.path()).unwrap();
        let paths: Vec<_> = b.files.iter().map(|f| f.0.as_str()).collect();
        assert_eq!(paths, ["/docs/secrets-guide/index.html", "/index.html"]);
        assert_eq!(
            b.skipped,
            [
                "/.aws/credentials",
                "/.ssh/config",
                "/Credentials/api-key",
                "/credentials.js",
                "/docs/secrets.md",
                "/secrets/my token.txt",
                "/secrets/nested/index.html",
                "/secrets/token.txt",
            ]
        );
    }

    #[test]
    fn names_a_file_the_relay_couldnt_take_and_caps_the_size() {
        let d = site(&[("index.html", "x"), ("my image.png", "x")]);
        assert!(bundle(d.path())
            .unwrap_err()
            .starts_with("/my image.png can't be published"));
        let d = site(&[("index.html", "x")]);
        std::fs::write(d.path().join("big.bin"), vec![0u8; MAX_BYTES as usize + 1]).unwrap();
        assert!(bundle(d.path()).unwrap_err().contains("over 10 MB"));
    }

    #[test]
    fn deploys_the_site_files_in_base64_and_returns_the_url() {
        let d = site(&[
            ("dist/index.html", "<h1>hi</h1>"),
            ("dist/a.css", "h1{}"),
            ("dist/credentials.js", "PRIVATE"),
        ]);
        let (base, seen) = relay(vec![(
            "200 OK",
            r#"{"url":"https://ydp-0123.yoke-is.workers.dev"}"#,
        )]);
        assert_eq!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            Outcome::Deployed {
                url: "https://ydp-0123.yoke-is.workers.dev".into(),
                skipped: vec!["/credentials.js".into()]
            }
        );
        let seen = seen.lock().unwrap();
        assert!(
            seen[0].0.starts_with("POST /api/deploys/01PROJECT "),
            "{}",
            seen[0].0
        );
        let body: serde_json::Value = serde_json::from_str(&seen[0].1).unwrap();
        assert_eq!(
            body["files"],
            serde_json::json!([{ "path": "/a.css", "data": "aDF7fQ==" }, { "path": "/index.html", "data": "PGgxPmhpPC9oMT4=" }])
        );
    }

    /// A Worker project with `config` as its `wrangler.toml`, whose `wrangler` stand-in runs
    /// `script` (`$4` is the output folder, as wrangler's dry run is called).
    pub(crate) fn worker_project(config: &str, script: &str) -> tempfile::TempDir {
        use std::os::unix::fs::PermissionsExt;
        let d = site(&[
            ("wrangler.toml", config),
            ("src/worker.ts", "export default {}"),
            ("public/index.html", "<h1>hi</h1>"),
            ("public/credentials.js", "PRIVATE"),
        ]);
        let bin = d.path().join("node_modules/.bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("wrangler"), format!("#!/bin/sh\n{script}\n")).unwrap();
        std::fs::set_permissions(bin.join("wrangler"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        d
    }

    pub(crate) const WORKER_CONFIG: &str = "name = \"demo\"\nmain = \"src/worker.ts\"\ncompatibility_date = \"2026-10-01\"\n[assets]\ndirectory = \"./public\"\n";
    /// Writes what wrangler's dry run writes, only when called as Yoke calls it.
    pub(crate) const BUILDS: &str = "[ \"$1 $2 $3 $5 $6\" = 'deploy --dry-run --outdir --config wrangler.toml' ] || exit 9\nprintf 'export default {}' > \"$4/worker.js\"\nprintf '{}' > \"$4/worker.js.map\"\necho built > \"$4/README.md\"";
    pub(crate) const HOSTS_WORKERS: (&str, &str) = (
        "200 OK",
        r#"{"state":"none","paid_until":null,"price_credits":5,"workers":true}"#,
    );

    #[test]
    fn deploys_a_worker_project_as_its_own_worker_with_its_assets() {
        let d = worker_project(
            &format!("{WORKER_CONFIG}[vars]\nAPI_URL = \"https://api.example\"\n"),
            BUILDS,
        );
        let (base, seen) = relay(vec![
            HOSTS_WORKERS,
            (
                "200 OK",
                r#"{"url":"https://demo--ydp-0123.yoke-site.com"}"#,
            ),
        ]);
        assert_eq!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            Outcome::Deployed {
                url: "https://demo--ydp-0123.yoke-site.com".into(),
                skipped: vec!["/credentials.js".into()]
            }
        );
        let seen = seen.lock().unwrap();
        assert!(
            seen[0].0.starts_with("GET /api/deploys/01PROJECT "),
            "{}",
            seen[0].0
        );
        let body: serde_json::Value = serde_json::from_str(&seen[1].1).unwrap();
        assert_eq!(
            body["files"],
            serde_json::json!([{ "path": "/index.html", "data": "PGgxPmhpPC9oMT4=" }])
        );
        assert_eq!(
            body["worker"],
            serde_json::json!({
                "main": "worker.js",
                "modules": [{ "name": "worker.js", "data": "ZXhwb3J0IGRlZmF1bHQge30=" }],
                "compatibility_date": "2026-10-01",
                "compatibility_flags": [],
                "assets": {},
                "vars": { "API_URL": "https://api.example" },
            })
        );
    }

    pub(crate) const TAKES_KEYS: (&str, &str) = (
        "200 OK",
        r#"{"state":"none","paid_until":null,"price_credits":5,"workers":true,"worker_secrets":true}"#,
    );

    /// Keys as saved for a preview, without a project or its log.
    fn save_keys(id: &str, keys: serde_json::Value) {
        let item = serde_json::json!({ id: keys });
        crate::worker_keys::vault::set(project_of(id), item.to_string().as_bytes()).unwrap();
    }

    #[test]
    fn sends_a_workers_keys_as_secrets_apart_from_its_vars() {
        let d = worker_project(
            &format!("{WORKER_CONFIG}[vars]\nAPI_URL = \"https://api.example\"\n[secrets]\nrequired = [\"API_KEY\"]\n"),
            BUILDS,
        );
        save_keys(
            "01SENDSKEYS",
            serde_json::json!({ "API_KEY": "sk_test_1234567890" }),
        );
        let (base, seen) = relay(vec![
            TAKES_KEYS,
            ("200 OK", r#"{"url":"https://a.example"}"#),
        ]);
        let out = deploy_at(&base, &token(), "01SENDSKEYS", d.path(), &|| false);
        assert!(matches!(out, Outcome::Deployed { .. }), "{out:?}");
        let seen = seen.lock().unwrap();
        let mut body: serde_json::Value = serde_json::from_str(&seen[1].1).unwrap();
        let secrets = body["worker"].as_object_mut().unwrap().remove("secrets");
        assert_eq!(
            secrets,
            Some(serde_json::json!({ "API_KEY": "sk_test_1234567890" }))
        );
        // Nowhere else in the request: not a var, a file or the address.
        assert!(!body.to_string().contains("sk_test_1234567890"));
        assert!(!seen.iter().any(|(line, _)| line.contains("sk_test_")));
    }

    #[test]
    fn refuses_keys_the_worker_would_run_without_or_could_leak() {
        let refused = |id: &str, config: &str, script: &str, answer, keys| {
            let d = worker_project(config, script);
            save_keys(id, keys);
            let (base, seen) = relay(vec![answer]);
            let out = deploy_at(&base, &token(), id, d.path(), &|| false);
            assert_eq!(seen.lock().unwrap().len(), 1, "only the question was asked");
            match out {
                Outcome::Refused { reason } => {
                    assert!(!reason.contains("sk_test_"), "{reason}");
                    reason
                }
                other => panic!("{other:?}"),
            }
        };
        let key = || serde_json::json!({ "API_KEY": "sk_test_1234567890" });
        // A relay from before keys drops them without a word. Said before the build, which fails.
        assert_eq!(
            refused("01OLDRELAY", WORKER_CONFIG, "exit 1", HOSTS_WORKERS, key()),
            "Yoke's server can't take a Worker's keys yet, so nothing was deployed."
        );
        let needs = format!("{WORKER_CONFIG}[secrets]\nrequired = [\"API_KEY\", \"OTHER\"]\n");
        assert_eq!(
            refused("01NEEDSKEY", &needs, "exit 1", TAKES_KEYS, key()),
            "This Worker needs a key named OTHER. Add it under Keys, then deploy."
        );
        let both = format!("{WORKER_CONFIG}[vars]\nAPI_KEY = \"x\"\n");
        assert_eq!(
            refused("01BOTHKEY", &both, "exit 1", TAKES_KEYS, key()),
            "The Worker's config already sets API_KEY, which is also the name of a key. Take it out of the config, or remove the key."
        );
        let inlined = BUILDS.replace("export default {}", "export default \"sk_test_1234567890\"");
        assert_eq!(
            refused("01INLINED", WORKER_CONFIG, &inlined, TAKES_KEYS, key()),
            "The key API_KEY is written in worker.js, so it wouldn't stay secret. Have the Worker read it from env.API_KEY instead, then deploy."
        );
        let page = format!("printf sk_test_1234567890 > public/app.js\n{BUILDS}");
        assert!(refused("01INPAGE", WORKER_CONFIG, &page, TAKES_KEYS, key())
            .starts_with("The key API_KEY is written in /app.js,"));
        let var = format!("{WORKER_CONFIG}[vars]\nHEADER = \"Bearer sk_test_1234567890\"\n");
        assert!(refused("01INVAR", &var, BUILDS, TAKES_KEYS, key())
            .starts_with("The key API_KEY is written in HEADER,"));
    }

    #[test]
    fn a_static_sites_result_hides_a_key_removed_during_its_upload() {
        let d = site(&[("index.html", "hi"), ("secrets/sk_test_1234567890", "x")]);
        save_keys(
            "01STATICGONE",
            serde_json::json!({ "API_KEY": "sk_test_1234567890" }),
        );
        let ok = ("200 OK", r#"{"url":"https://a.example"}"#);
        let (base, _) = relay_holding(vec![ok], |_| {
            crate::worker_keys::vault::delete("01STATICGONE").unwrap();
        });
        let out = deploy_at(&base, &token(), "01STATICGONE", d.path(), &|| false);
        let Outcome::Deployed { skipped, .. } = out else {
            panic!("{out:?}");
        };
        assert_eq!(skipped, ["a file whose name isn't shown"]);
        assert!(crate::worker_keys::names("01STATICGONE")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_static_site_is_sent_without_the_previews_keys() {
        let d = site(&[("index.html", "hi")]);
        save_keys(
            "01STATICKEY",
            serde_json::json!({ "API_KEY": "sk_test_1234567890" }),
        );
        let (base, seen) = relay(vec![("200 OK", r#"{"url":"https://a.example"}"#)]);
        let out = deploy_at(&base, &token(), "01STATICKEY", d.path(), &|| false);
        assert!(matches!(out, Outcome::Deployed { .. }), "{out:?}");
        assert!(!seen.lock().unwrap()[0].1.contains("sk_test_"));
        // Nor is it held up by keys that can't be read, as a Worker's deploy is.
        crate::worker_keys::vault::set("01STATICKEY", b"torn").unwrap();
        let (base, _) = relay(vec![("200 OK", r#"{"url":"https://a.example"}"#)]);
        let out = deploy_at(&base, &token(), "01STATICKEY", d.path(), &|| false);
        assert!(matches!(out, Outcome::Deployed { .. }), "{out:?}");
        let d = worker_project(WORKER_CONFIG, BUILDS);
        let (base, seen) = relay(vec![TAKES_KEYS]);
        let out = deploy_at(&base, &token(), "01STATICKEY", d.path(), &|| false);
        assert!(matches!(out, Outcome::Refused { .. }), "{out:?}");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn reads_the_assets_the_build_wrote() {
        let d = worker_project(
            &WORKER_CONFIG.replace("./public", "./dist"),
            &format!("mkdir -p dist && printf fresh > dist/index.html\n{BUILDS}"),
        );
        let (base, seen) = relay(vec![
            HOSTS_WORKERS,
            ("200 OK", r#"{"url":"https://a.example"}"#),
        ]);
        assert!(matches!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            Outcome::Deployed { .. }
        ));
        let body: serde_json::Value = serde_json::from_str(&seen.lock().unwrap()[1].1).unwrap();
        assert_eq!(
            body["files"],
            serde_json::json!([{ "path": "/index.html", "data": "ZnJlc2g=" }])
        );
    }

    #[test]
    fn deploys_a_static_site_where_the_relay_hosts_no_worker_or_the_config_names_none() {
        // A relay that says it can't, and one from before Worker projects, which doesn't say.
        for status in [
            r#"{"state":"none","paid_until":null,"price_credits":5,"workers":false}"#,
            r#"{"state":"none","paid_until":null,"price_credits":5}"#,
        ] {
            let d = worker_project(WORKER_CONFIG, "exit 1");
            let (base, seen) = relay(vec![
                ("200 OK", status),
                ("200 OK", r#"{"url":"https://a.example"}"#),
            ]);
            assert_eq!(
                deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
                Outcome::Deployed {
                    url: "https://a.example".into(),
                    skipped: vec!["/credentials.js".into()]
                }
            );
            let body: serde_json::Value = serde_json::from_str(&seen.lock().unwrap()[1].1).unwrap();
            assert_eq!(body.get("worker"), None);
            assert_eq!(
                body["files"],
                serde_json::json!([{ "path": "/index.html", "data": "PGgxPmhpPC9oMT4=" }])
            );
        }
        // An assets-only config publishes its assets folder, and asks the relay nothing first.
        let d = worker_project(
            "name = \"demo\"\n[assets]\ndirectory = \"./public\"\n",
            "exit 1",
        );
        std::fs::create_dir_all(d.path().join("dist")).unwrap();
        std::fs::write(d.path().join("dist/index.html"), "old").unwrap();
        let (base, seen) = relay(vec![("200 OK", r#"{"url":"https://a.example"}"#)]);
        assert!(matches!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            Outcome::Deployed { .. }
        ));
        let seen = seen.lock().unwrap();
        assert!(seen[0].0.starts_with("POST "), "{}", seen[0].0);
        let body: serde_json::Value = serde_json::from_str(&seen[0].1).unwrap();
        assert_eq!(
            body["files"],
            serde_json::json!([{ "path": "/index.html", "data": "PGgxPmhpPC9oMT4=" }])
        );
        // A Worker with no static site to fall back on says why.
        let d = worker_project(&WORKER_CONFIG.replace("./public", "./dist"), "exit 1");
        std::fs::remove_dir_all(d.path().join("public")).unwrap();
        let (base, _) = relay(vec![(
            "200 OK",
            r#"{"state":"none","paid_until":null,"price_credits":5,"workers":false}"#,
        )]);
        assert_eq!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            refused("Yoke's server can't host a project's own Worker yet, only static sites.")
        );
    }

    #[test]
    fn sends_nothing_for_a_worker_project_when_the_relay_cant_say_it_hosts_workers() {
        // A relay that errs, and an answer Yoke doesn't recognize: no word either way.
        for status in [
            ("503 Service Unavailable", r#"{"error":"unavailable"}"#),
            ("200 OK", "<html>not an answer</html>"),
        ] {
            let d = worker_project(WORKER_CONFIG, BUILDS);
            let (base, seen) = relay(vec![status, ("200 OK", r#"{"url":"https://a.example"}"#)]);
            assert_eq!(
                deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
                refused(
                    "Yoke couldn't check whether its server can host this project's Worker. Check that you're signed in and online, then try again."
                ),
                "{}",
                status.0
            );
            // Only the question went: no Worker code, and no static files without it.
            let seen = seen.lock().unwrap();
            assert_eq!(
                seen.len(),
                1,
                "{:?}",
                seen.iter().map(|r| &r.0).collect::<Vec<_>>()
            );
            assert!(
                seen[0].0.starts_with("GET /api/deploys/01PROJECT "),
                "{}",
                seen[0].0
            );
        }
    }

    /// The site paths `bundle` publishes from `dir`.
    fn published(dir: &Path) -> Vec<String> {
        let files = bundle(dir).unwrap().files;
        files.into_iter().map(|(path, _)| path).collect()
    }

    #[test]
    fn deploys_a_site_without_the_files_its_assetsignore_names() {
        // Written by the build itself, over one that would have kept the front page back.
        let d = worker_project(
            WORKER_CONFIG,
            &format!("echo _worker.js > public/.assetsignore\n{BUILDS}"),
        );
        std::fs::write(d.path().join("public/_worker.js"), "SERVER CODE").unwrap();
        std::fs::write(d.path().join("public/.assetsignore"), "index.html\n").unwrap();
        let (base, seen) = relay(vec![
            HOSTS_WORKERS,
            ("200 OK", r#"{"url":"https://a.example"}"#),
        ]);
        assert!(matches!(
            deploy_at(&base, &token(), "01P", d.path(), &|| false),
            Outcome::Deployed { .. }
        ));
        let body: serde_json::Value = serde_json::from_str(&seen.lock().unwrap()[1].1).unwrap();
        assert_eq!(
            body["files"],
            serde_json::json!([{ "path": "/index.html", "data": "PGgxPmhpPC9oMT4=" }])
        );
        // A static site, with no wrangler config.
        let d = site(&[
            ("dist/index.html", "x"),
            ("dist/_worker.js", "SERVER CODE"),
            ("dist/.assetsignore", "_worker.js\n"),
        ]);
        let (base, seen) = relay(vec![("200 OK", r#"{"url":"https://a.example"}"#)]);
        assert!(matches!(
            deploy_at(&base, &token(), "01P", d.path(), &|| false),
            Outcome::Deployed { .. }
        ));
        let body: serde_json::Value = serde_json::from_str(&seen.lock().unwrap()[0].1).unwrap();
        assert_eq!(
            body["files"],
            serde_json::json!([{ "path": "/index.html", "data": "eA==" }])
        );
    }

    #[test]
    fn reads_an_assetsignore_as_wrangler_does() {
        // Each file's patterns, and what is left of the site: the answers of wrangler 4.173.1.
        for (patterns, left) in [
            ("", "/a/b/c.js /a/keep.txt /a/x.txt /index.html /top.js"),
            (
                "# top.js\n\n  \n",
                "/a/b/c.js /a/keep.txt /a/x.txt /index.html /top.js",
            ),
            (
                "\u{feff}top.js",
                "/a/b/c.js /a/keep.txt /a/x.txt /index.html",
            ),
            ("top.js\r\n*.txt \t\r\n", "/a/b/c.js /index.html"),
            (
                "[st]o[a-p].js",
                "/a/b/c.js /a/keep.txt /a/x.txt /index.html",
            ),
            ("*.js", "/a/keep.txt /a/x.txt /index.html"),
            ("/*.js", "/a/b/c.js /a/keep.txt /a/x.txt /index.html"),
            ("TOP.js", "/a/b/c.js /a/keep.txt /a/x.txt /index.html"),
            ("b/", "/a/keep.txt /a/x.txt /index.html /top.js"),
            (
                "top.js/",
                "/a/b/c.js /a/keep.txt /a/x.txt /index.html /top.js",
            ),
            ("a/**/c.js", "/a/keep.txt /a/x.txt /index.html /top.js"),
            ("**/x.txt", "/a/b/c.js /a/keep.txt /index.html /top.js"),
            (
                "a/*.txt\n!a/keep.txt",
                "/a/b/c.js /a/keep.txt /index.html /top.js",
            ),
            ("a/**", "/index.html /top.js"),
            // Nothing in a folder left out whole comes back.
            ("a\n!a/keep.txt", "/index.html /top.js"),
        ] {
            let d = site(&[
                ("index.html", "x"),
                ("top.js", "x"),
                ("a/x.txt", "x"),
                ("a/keep.txt", "x"),
                ("a/b/c.js", "x"),
                (".assetsignore", patterns),
            ]);
            assert_eq!(published(d.path()).join(" "), left, "{patterns:?}");
        }
        // What is left out isn't looked at: not its names, its size, its count or its folders'
        // own ignore files, and it isn't among the files that look private.
        let d = site(&[
            ("index.html", "x"),
            ("server/my notes.txt", "x"),
            ("server/secrets.json", "x"),
            ("server/.assetsignore", "[z-a]"),
            (".assetsignore", "server\nbig"),
        ]);
        std::fs::File::create(d.path().join("big"))
            .and_then(|f| f.set_len(MAX_BYTES + 1))
            .unwrap();
        let b = bundle(d.path()).unwrap();
        assert_eq!(b.files, [("/index.html".to_string(), b"x".to_vec())]);
        assert!(b.skipped.is_empty(), "{:?}", b.skipped);
    }

    #[test]
    fn follows_an_assetsignore_in_a_folder_below_the_sites_top() {
        // The assets folder has no front page, so the folder above it is the site. The same when
        // that folder is picked as a named product.
        let d = site(&[
            ("package.json", "{}"),
            ("wrangler.toml", "[assets]\ndirectory = \"./dist/client\"\n"),
            ("dist/index.html", "x"),
            ("dist/app.js", "x"),
            ("dist/client/app.js", "x"),
            ("dist/client/_worker.js/index.js", "SERVER CODE"),
            ("dist/client/.assetsignore", "_worker.js\n/app.js\n"),
        ]);
        let dist = d.path().join("dist");
        assert_eq!(plan("01P", d.path(), &|| None), Plan::Static(dist.clone()));
        assert_eq!(
            plan("01P.docs", &dist, &|| None),
            Plan::Static(dist.clone())
        );
        assert_eq!(published(&dist), ["/app.js", "/index.html"]);
        // It can't bring back what one above it leaves out.
        std::fs::write(dist.join(".assetsignore"), "app.js\n").unwrap();
        std::fs::write(dist.join("client/.assetsignore"), "_worker.js\n!app.js\n").unwrap();
        assert_eq!(published(&dist), ["/index.html"]);
        // One in a folder that is never published isn't read.
        for left_out in ["node_modules/pkg", ".cache", "secrets"] {
            let dir = dist.join(left_out);
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join(".assetsignore"), "[z-a]\n").unwrap();
        }
        assert_eq!(published(&dist), ["/index.html"]);
    }

    #[test]
    fn follows_an_assetsignore_in_any_capitals() {
        for name in [".AssetsIgnore", "client/.ASSETSIGNORE"] {
            let d = site(&[("index.html", "x"), ("client/a.js", "x")]);
            std::fs::write(d.path().join(name), "a.js\n").unwrap();
            assert_eq!(published(d.path()), ["/index.html"], "{name}");
        }
        // A disk that tells capitals apart can hold both: each is followed.
        let d = site(&[
            ("index.html", "x"),
            ("a.js", "x"),
            (".assetsignore", "# none\n"),
            (".Assetsignore", "a.js\n"),
        ]);
        assert_eq!(published(d.path()), ["/index.html"]);
    }

    #[test]
    fn refuses_a_site_whose_assetsignore_it_cant_read() {
        let d = site(&[("index.html", "x"), ("client/a.js", "x")]);
        for bytes in [
            // UTF-16, as some Windows editors save it; Latin-1; a null.
            &b"\xff\xfea\0.\0j\0s\0"[..],
            b"caf\xe9.js",
            b"a.js\0",
        ] {
            std::fs::write(d.path().join("client/.assetsignore"), bytes).unwrap();
            assert_eq!(
                bundle(d.path()).unwrap_err(),
                "Couldn't read the site's client/.assetsignore file: save it as UTF-8 text."
            );
        }
        // Lines wrangler reads another way, most of which would publish what it keeps back.
        for line in [
            "server/**/",
            "**/",
            "**",
            "!/**",
            "a/**/**/b",
            "**.js",
            "a//b",
            "/",
            "!",
            "[z-a].js",
            "[a-c-e].js",
            "[!b].js",
            "[^b].js",
            "[].js",
            "[a.js",
            "server[.-9]main.js",
            "server[a/]",
            "{a,b}.js",
            "\\a.js",
            "\u{feff}a.js",
            "a.js\u{feff}",
            "!a/\u{85}",
            "a\rb",
        ] {
            let text = format!("# {{\nb.js\n{line}\n");
            std::fs::write(d.path().join("client/.assetsignore"), text).unwrap();
            assert_eq!(
                bundle(d.path()).unwrap_err(),
                format!("Yoke can't follow line 3 of the site's client/.assetsignore file: {line}")
            );
        }
        for space in [" ", "\t"] {
            let text = format!("*\n!*/{space}\n!*.js\n");
            std::fs::write(d.path().join("client/.assetsignore"), text).unwrap();
            assert_eq!(
                bundle(d.path()).unwrap_err(),
                "Yoke can't follow line 2 of the site's client/.assetsignore file until the space after !*/ is removed."
            );
        }
    }

    #[test]
    fn refuses_to_publish_a_worker_js_no_assetsignore_mentions() {
        for path in ["_worker.js", "_worker.js/index.js"] {
            let d = site(&[("index.html", "x"), (path, "SERVER CODE")]);
            assert_eq!(bundle(d.path()).unwrap_err(), WORKER_JS);
            // An ignore file says what the project wants, even one that names nothing.
            std::fs::write(d.path().join(".assetsignore"), "").unwrap();
            assert_eq!(
                published(d.path()),
                [format!("/{path}"), "/index.html".into()]
            );
        }
        let d = site(&[("index.html", "x"), ("docs/_worker.js", "an example")]);
        assert_eq!(published(d.path()), ["/docs/_worker.js", "/index.html"]);
    }

    #[cfg(unix)]
    #[test]
    fn never_reads_an_assetsignore_through_a_link() {
        use std::os::unix::fs::symlink;
        let outside = site(&[("index.html", "x"), (".assetsignore", "x\n"), ("empty", "")]);
        // An assets folder that is a link out of the project is refused once built.
        let d = worker_project(WORKER_CONFIG, BUILDS);
        std::fs::remove_dir_all(d.path().join("public")).unwrap();
        symlink(outside.path(), d.path().join("public")).unwrap();
        let (hosting, seen) = relay(vec![HOSTS_WORKERS]);
        assert_eq!(
            deploy_at(&hosting, &token(), "01P", d.path(), &|| false),
            refused("The assets folder ./public isn't inside this project.")
        );
        // Only the question went: nothing was uploaded.
        assert_eq!(seen.lock().unwrap().len(), 1);
        // The file itself as a link, wherever it leads, is refused without being opened.
        let why = "The site's .assetsignore is a link or not a plain file, so Yoke can't tell which files it keeps from being published.";
        for to in [outside.path().join("empty"), "missing".into()] {
            let d = site(&[("index.html", "x")]);
            symlink(to, d.path().join(".assetsignore")).unwrap();
            assert_eq!(bundle(d.path()).unwrap_err(), why);
        }
        // Linked folders and files below the site are neither read nor sent.
        let d = site(&[("index.html", "x")]);
        symlink(outside.path(), d.path().join("linked")).unwrap();
        symlink(
            outside.path().join("index.html"),
            d.path().join("page.html"),
        )
        .unwrap();
        assert_eq!(published(d.path()), ["/index.html"]);
    }

    #[test]
    fn asks_a_signed_out_person_to_log_in_before_building_the_worker() {
        let signed_out: Token = Arc::new(|_| Err(crate::auth::SIGNED_OUT.into()));
        let words = refused("Sign up or log in to Yoke to deploy.");
        let d = worker_project(WORKER_CONFIG, &format!("touch built\n{BUILDS}"));
        assert_eq!(
            deploy_at("http://127.0.0.1:9", &signed_out, "01P", d.path(), &|| {
                false
            }),
            words
        );
        assert!(!d.path().join("built").exists());
        // Signed in, but not for this server: it is named, and nothing is built.
        let elsewhere: Token =
            Arc::new(|server| Err(format!("{}{server}.", crate::auth::NOT_COVERED)));
        assert_eq!(
            deploy_at("http://127.0.0.1:9", &elsewhere, "01P", d.path(), &|| false),
            refused("This Mac's sign-in isn't for http://127.0.0.1:9.")
        );
        assert!(!d.path().join("built").exists());
        let plain = site(&[("dist/index.html", "x")]);
        assert_eq!(
            deploy_at(
                "http://127.0.0.1:9",
                &signed_out,
                "01P",
                plain.path(),
                &|| false
            ),
            words
        );
    }

    #[test]
    fn says_why_a_worker_project_wasnt_deployed() {
        let unreachable = "http://127.0.0.1:9";
        let d = worker_project(WORKER_CONFIG, "exit 1");
        let (hosting, _) = relay(vec![HOSTS_WORKERS]);
        assert_eq!(
            deploy_at(&hosting, &token(), "01PROJECT", d.path(), &|| false),
            refused("The Worker didn't build. Run the project's wrangler build in it to see why.")
        );
        let d = worker_project(
            &format!("{WORKER_CONFIG}[[kv_namespaces]]\nbinding = \"CACHE\"\nid = \"abc\"\n"),
            BUILDS,
        );
        assert_eq!(
            deploy_at(unreachable, &token(), "01PROJECT", d.path(), &|| false),
            refused("This Worker's config sets kv_namespaces: Yoke can host a Worker with no bindings but its assets and plain-text vars for now.")
        );
        // A binding for assets needs files to serve: the relay would refuse it.
        let d = worker_project(
            &WORKER_CONFIG
                .replace("./public", "./empty")
                .replace("[assets]\n", "[assets]\nbinding = \"ASSETS\"\n"),
            &format!("mkdir -p empty\n{BUILDS}"),
        );
        let (hosting, _) = relay(vec![HOSTS_WORKERS]);
        assert_eq!(
            deploy_at(&hosting, &token(), "01PROJECT", d.path(), &|| false),
            refused("The Worker's config names an assets binding but its assets folder has no files to publish.")
        );
        let d = worker_project(WORKER_CONFIG, BUILDS);
        let (base, _) = relay(vec![
            HOSTS_WORKERS,
            ("409 Conflict", r#"{"error":"workers_not_hosted"}"#),
        ]);
        assert_eq!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            refused("Yoke's server can't host a project's own Worker yet, only static sites.")
        );
        let (base, _) = relay(vec![
            HOSTS_WORKERS,
            (
                "400 Bad Request",
                r#"{"error":"invalid_module","path":"chunks/a.js"}"#,
            ),
        ]);
        assert_eq!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            refused("The Worker's module chunks/a.js couldn't be published.")
        );
        for (error, words) in [
            (
                r#"{"error":"too_many_modules"}"#,
                "The Worker's build made more than 100 modules, the most Yoke can host.",
            ),
            (
                r#"{"error":"too_many_vars"}"#,
                "The Worker's config sets more than 50 vars, the most Yoke can host.",
            ),
        ] {
            let (base, _) = relay(vec![HOSTS_WORKERS, ("413 Payload Too Large", error)]);
            assert_eq!(
                deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
                refused(words)
            );
        }
    }

    #[test]
    fn a_stopped_deploy_tab_says_so_for_a_worker_project() {
        let d = site(&[
            (
                "wrangler.jsonc",
                "{ \"main\": \"src/index.ts\", \"compatibility_date\": \"2026-10-01\" }",
            ),
            ("src/index.ts", "export default {}"),
        ]);
        assert_eq!(
            tab_shown("01P", d.path(), d.path(), None, true),
            Shown {
                refused: Some(
                    "Everything is stopped. Resume to check whether Yoke's server can host this project's Worker.".into()
                ),
                ..Shown::default()
            }
        );
        // Not stopped, the relay's word just couldn't be read: check and try again.
        let unread = tab_shown("01P", d.path(), d.path(), None, false)
            .refused
            .unwrap();
        assert!(
            unread.starts_with("Yoke couldn't check whether its "),
            "{unread}"
        );
        assert!(
            unread.ends_with("Check that you're signed in and online, then try again."),
            "{unread}"
        );
        // A word read before the stop still counts.
        assert_eq!(
            tab_shown("01P", d.path(), d.path(), Some(true), true),
            Shown {
                site: Some(String::new()),
                worker: Some("wrangler.jsonc".into()),
                ..Shown::default()
            }
        );
    }

    #[test]
    fn plans_what_the_deploy_tab_shows_as_the_deploy_does() {
        // A Worker whose build writes its assets: nothing in the usual site folders yet.
        let d = site(&[
            (
                "wrangler.jsonc",
                "{ \"main\": \"src/index.ts\", \"compatibility_date\": \"2026-10-01\", \"assets\": { \"directory\": \"./static/\" } }",
            ),
            ("src/index.ts", "export default {}"),
        ]);
        let asked = std::cell::Cell::new(0);
        let hosts = |answer: Option<bool>| {
            let asked = &asked;
            move || {
                asked.set(asked.get() + 1);
                answer
            }
        };
        let Plan::Worker { config, assets, .. } = plan("01P", d.path(), &hosts(Some(true))) else {
            panic!("not a Worker");
        };
        assert_eq!(config, d.path().join("wrangler.jsonc"));
        assert_eq!(assets.as_deref(), Some("./static/"));
        // No word from the relay: nothing to send, and the Deploy tab says to try again.
        const TRY_AGAIN: &str = "Yoke couldn't check whether its server can host this project's Worker. Check that you're signed in and online, then try again.";
        assert_eq!(
            plan("01P", d.path(), &hosts(None)),
            Plan::WorkerRefused(TRY_AGAIN.into())
        );
        assert_eq!(
            shown(plan("01P", d.path(), &hosts(None)), d.path(), d.path()),
            Shown {
                refused: Some(TRY_AGAIN.into()),
                ..Shown::default()
            }
        );
        assert_eq!(
            plan("01P", d.path(), &hosts(Some(false))),
            Plan::WorkerRefused(
                "Yoke's server can't host a project's own Worker yet, only static sites.".into()
            )
        );
        std::fs::create_dir_all(d.path().join("static")).unwrap();
        std::fs::write(d.path().join("static/index.html"), "x").unwrap();
        assert_eq!(
            plan("01P", d.path(), &hosts(Some(false))),
            Plan::StaticWithoutWorker {
                dir: d.path().join("static").canonicalize().unwrap(),
                config: d.path().join("wrangler.jsonc")
            }
        );
        assert_eq!(asked.get(), 5);
        // A static site with no wrangler config never asks the relay.
        let plain = site(&[("dist/index.html", "x")]);
        assert_eq!(
            plan("01P", plain.path(), &hosts(Some(true))),
            Plan::Static(plain.path().join("dist"))
        );
        assert_eq!(asked.get(), 5);
        std::fs::write(plain.path().join("wrangler.toml"), "main = [").unwrap();
        assert_eq!(
            plan("01P", plain.path(), &hosts(Some(true))),
            Plan::WorkerRefused("wrangler.toml couldn't be read as a wrangler config.".into())
        );
    }

    #[test]
    fn plans_a_worker_the_deploy_would_refuse_as_refused() {
        // The Deploy tab must not offer a build that the deploy then refuses.
        let d = site(&[
            (
                "wrangler.toml",
                "main = \"src/index.ts\"\ncompatibility_date = \"2026-10-01\"\n[[kv_namespaces]]\nbinding = \"CACHE\"\nid = \"abc\"\n",
            ),
            ("public/index.html", "x"),
        ]);
        assert_eq!(
            plan("01P", d.path(), &|| Some(true)),
            Plan::WorkerRefused("This Worker's config sets kv_namespaces: Yoke can host a Worker with no bindings but its assets and plain-text vars for now.".into())
        );
        std::fs::write(
            d.path().join("wrangler.toml"),
            "main = \"src/index.ts\"\ncompatibility_date = \"2026-10-01\"\n[assets]\ndirectory = \"../elsewhere\"\n",
        )
        .unwrap();
        assert_eq!(
            plan("01P", d.path(), &|| Some(true)),
            Plan::WorkerRefused("The assets folder ../elsewhere isn't inside this project.".into())
        );
    }

    #[test]
    fn shows_what_a_deploy_sends_relative_to_the_project() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        let worker = |config: &str, assets: Option<&str>| Plan::Worker {
            config: root.join(config),
            settings: Box::default(),
            assets: assets.map(String::from),
        };
        assert_eq!(
            shown(worker("wrangler.jsonc", Some("./static/")), root, root),
            Shown {
                site: Some("static".into()),
                worker: Some("wrangler.jsonc".into()),
                ..Shown::default()
            }
        );
        // A named product's Worker: its assets folder is inside the product's folder.
        let product = root.join("apps/web");
        assert_eq!(
            shown(
                worker("apps/web/wrangler.toml", Some("dist")),
                &product,
                root
            )
            .site,
            Some("apps/web/dist".into())
        );
        assert_eq!(
            shown(worker("wrangler.toml", None), root, root),
            Shown {
                site: Some("".into()),
                worker: Some("wrangler.toml".into()),
                ..Shown::default()
            }
        );
        // A product's Worker with no assets folder publishes no files, not the product's folder.
        assert_eq!(
            shown(worker("apps/web/wrangler.toml", None), &product, root).site,
            Some("".into())
        );
        assert_eq!(
            shown(
                Plan::StaticWithoutWorker {
                    dir: root.join("public"),
                    config: root.join("wrangler.toml")
                },
                root,
                root
            ),
            Shown {
                site: Some("public".into()),
                without_worker: Some("wrangler.toml".into()),
                ..Shown::default()
            }
        );
        // static_dir gives a folder with its links followed: still shown relative.
        std::fs::create_dir_all(root.join("public")).unwrap();
        let real = root.join("public").canonicalize().unwrap();
        assert_eq!(
            shown(Plan::Static(real), root, root),
            Shown {
                site: Some("public".into()),
                ..Shown::default()
            }
        );
        assert_eq!(
            shown(Plan::WorkerRefused("why".into()), root, root),
            Shown {
                refused: Some("why".into()),
                ..Shown::default()
            }
        );
        assert_eq!(
            shown(Plan::Refused("no site".into()), root, root),
            Shown::default()
        );
    }

    #[test]
    fn a_picked_folder_says_what_its_deploy_sends_before_it_has_a_name() {
        let d = site(&[
            ("apps/api/wrangler.toml", WORKER_CONFIG),
            ("apps/api/src/worker.ts", "export default {}"),
            ("apps/api/public/index.html", "<h1>hi</h1>"),
            ("apps/web/index.html", "<h1>web</h1>"),
            ("apps/web/build/index.html", "<h1>a page at /build/</h1>"),
        ]);
        let p = project(d.path());
        let api = d.path().join("apps/api");
        let api = api.to_str().unwrap();
        assert_eq!(
            picked_shown(&p, api, &|| Some(true)),
            Ok(Shown {
                site: Some("apps/api/public".into()),
                worker: Some("wrangler.toml".into()),
                ..Shown::default()
            })
        );
        assert_eq!(
            picked_shown(&p, api, &|| Some(false)),
            Ok(Shown {
                site: Some("apps/api/public".into()),
                without_worker: Some("wrangler.toml".into()),
                ..Shown::default()
            })
        );
        assert_eq!(
            picked_shown(&p, api, &|| None),
            Ok(Shown {
                refused: Some("Yoke couldn't check whether its server can host this project's Worker. Check that you're signed in and online, then try again.".into()),
                ..Shown::default()
            })
        );
        // A picked folder that is a site is published as it is, its page at /build/ included, and
        // the relay isn't asked.
        let web = d.path().join("apps/web");
        assert_eq!(
            picked_shown(&p, web.to_str().unwrap(), &|| panic!("asked the relay")),
            Ok(Shown {
                site: Some("apps/web".into()),
                ..Shown::default()
            })
        );
        assert_eq!(
            picked_shown(&p, "/elsewhere", &|| None),
            Err("Pick a folder inside this project.".into())
        );
    }

    #[test]
    fn refuses_a_config_it_cant_read_rather_than_deploying_the_static_files_alone() {
        // public/ holds an index.html, so a fallback would deploy it and say Deployed.
        let d = worker_project("main = [", BUILDS);
        assert_eq!(
            deploy_at(
                "http://127.0.0.1:9",
                &token(),
                "01PROJECT",
                d.path(),
                &|| false
            ),
            refused("wrangler.toml couldn't be read as a wrangler config.")
        );
    }

    #[test]
    fn refuses_a_worker_whose_code_and_assets_pass_10_mb_before_sending() {
        // 6 MB of code beside 5 MB of assets: each fits alone, together they don't.
        let d = worker_project(
            WORKER_CONFIG,
            &format!("head -c 6000000 /dev/zero > \"$4/big.bin\"\n{BUILDS}"),
        );
        std::fs::write(d.path().join("public/big.bin"), vec![0u8; 5_000_000]).unwrap();
        let (base, seen) = relay(vec![HOSTS_WORKERS]);
        assert_eq!(
            deploy_at(&base, &token(), "01PROJECT", d.path(), &|| false),
            refused("The Worker's code and its assets come to more than 10 MB, the most a preview can hold.")
        );
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn stop_ends_the_whole_build_and_sends_nothing() {
        // The build starts a process of its own and waits on it, as a config's build command does.
        let d = worker_project(WORKER_CONFIG, "sleep 60 &\necho $! > started\nwait");
        let started = d.path().join("started");
        let stop = || std::fs::read_to_string(&started).is_ok_and(|s| s.ends_with('\n'));
        let (hosting, _) = relay(vec![HOSTS_WORKERS]);
        assert_eq!(
            deploy_at(&hosting, &token(), "01PROJECT", d.path(), &stop),
            refused("Everything is stopped. Resume to deploy a preview.")
        );
        let pid: i32 = std::fs::read_to_string(&started)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        // SAFETY: signal 0 only asks whether the process is still there.
        let gone = (0..40).any(|_| {
            std::thread::sleep(Duration::from_millis(50));
            (unsafe { libc::kill(pid, 0) }) != 0
        });
        assert!(gone, "the build's sleep {pid} outlived Stop");
    }

    #[test]
    fn says_why_in_plain_words_when_the_relay_refuses() {
        let d = site(&[("index.html", "x")]);
        for (answer, want) in [
            (
                ("403 Forbidden", r#"{"error":"not_allowed"}"#),
                "Deploys are open to invited people only for now.",
            ),
            (
                ("403 Forbidden", r#"{"error":"blocked"}"#),
                "Deploys are switched off for this account. Ask for help at yoke.is/support.",
            ),
            (
                ("503 Service Unavailable", r#"{"error":"deploys_off"}"#),
                "Deploys are switched off right now. Try again later.",
            ),
            (
                (
                    "400 Bad Request",
                    r#"{"error":"invalid_path","path":"/a b"}"#,
                ),
                "/a b couldn't be published.",
            ),
            (
                ("429 Too Many Requests", r#"{"error":"daily_quota"}"#),
                "That's the most deploys for today (20). Try again tomorrow.",
            ),
            (
                ("429 Too Many Requests", r#"{"error":"live_quota"}"#),
                "You have 10 previews live, the most for now. Take one down, then deploy.",
            ),
            (
                ("429 Too Many Requests", r#"{"error":"rate_limited"}"#),
                "Too many deploys at once. Wait a minute and try again.",
            ),
            (
                ("502 Bad Gateway", r#"{"error":"cloudflare_failed"}"#),
                "Cloudflare didn't take the site. Try again in a minute.",
            ),
            (
                (
                    "402 Payment Required",
                    r#"{"error":"insufficient_credits","price_credits":5}"#,
                ),
                "You don't have enough Yoke credits: a live preview costs 5 credits for each 30 days.",
            ),
            (
                ("502 Bad Gateway", r#"{"error":"credits_unavailable"}"#),
                "Your Yoke credits couldn't be checked, so nothing was deployed. Try again in a minute.",
            ),
            (
                ("409 Conflict", r#"{"error":"verified_email_required"}"#),
                crate::ai::VERIFY_EMAIL,
            ),
        ] {
            let (base, _) = relay(vec![answer]);
            assert_eq!(
                deploy_at(&base, &token(), "01P", d.path(), &|| false),
                Outcome::Refused {
                    reason: want.into()
                }
            );
        }
        let none = site(&[("README.md", "x")]);
        assert!(
            matches!(deploy_at("http://127.0.0.1:9", &token(), "01P", none.path(), &|| false), Outcome::Refused { reason } if reason.starts_with("No site to deploy"))
        );
    }

    #[test]
    fn takes_the_preview_down_with_a_delete() {
        let (base, seen) = relay(vec![("200 OK", r#"{"ok":true}"#)]);
        assert_eq!(
            take_down_at(&base, &token(), "01PROJECT"),
            Outcome::TakenDown
        );
        assert!(seen.lock().unwrap()[0]
            .0
            .starts_with("DELETE /api/deploys/01PROJECT "));
    }

    #[test]
    fn takedown_requires_the_relays_success_receipt() {
        for status in ["302 Found", "200 OK"] {
            let (base, _) = relay(vec![(status, "{}")]);
            assert!(matches!(
                take_down_at(&base, &token(), "01PROJECT"),
                Outcome::Refused { .. }
            ));
        }
    }

    #[test]
    fn rolls_back_with_a_post_and_says_why_when_refused() {
        let (base, seen) = relay(vec![
            ("200 OK", r#"{"url":"https://a.workers.dev"}"#),
            ("409 Conflict", r#"{"error":"no_previous"}"#),
            ("409 Conflict", r#"{"error":"verified_email_required"}"#),
            ("404 Not Found", r#"{"error":"nothing_live"}"#),
            ("403 Forbidden", r#"{"error":"blocked"}"#),
            (
                "402 Payment Required",
                r#"{"error":"paused","price_credits":5}"#,
            ),
        ]);
        assert_eq!(
            roll_back_at(&base, &token(), "01PROJECT", &|| None),
            Outcome::RolledBack {
                url: "https://a.workers.dev".into()
            }
        );
        assert!(seen.lock().unwrap()[0]
            .0
            .starts_with("POST /api/deploys/01PROJECT/rollback "));
        for want in [
            "There's no earlier upload to roll back to.",
            crate::ai::VERIFY_EMAIL,
            "This preview isn't live for the account you're logged in with. If another account deployed it, log in with that one to roll it back.",
            "Deploys are switched off for this account. Ask for help at yoke.is/support.",
            "This preview is paused because there weren't enough credits to renew it. Deploy it again once you have credits.",
        ] {
            assert_eq!(roll_back_at(&base, &token(), "01PROJECT", &|| None), refused(want));
        }
    }

    fn deployed(url: &str) -> Outcome {
        Outcome::Deployed {
            url: url.into(),
            skipped: vec![],
        }
    }

    #[test]
    fn lists_the_history_and_offers_roll_back_only_with_an_earlier_upload_live() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let who = |c: &str| Who {
            by: Some("Ada Lovelace".into()),
            commit: Some(c.into()),
            product: None,
        };
        let url = "https://a.workers.dev";
        log_by(&store, "p1", "deploy", &deployed(url), 1, &who("aaaaaaa"));
        assert!(
            !can_roll_back(&store, "p1"),
            "one upload has nothing before it"
        );
        log(
            &store,
            "p2",
            "deploy",
            &deployed("https://b.workers.dev"),
            2,
        );
        log_by(&store, "p1", "deploy", &refused("nope"), 3, &who("bbbbbbb"));
        assert!(
            !can_roll_back(&store, "p1"),
            "a refused deploy uploaded nothing"
        );
        log_by(&store, "p1", "deploy", &deployed(url), 4, &who("ccccccc"));
        assert!(can_roll_back(&store, "p1"));
        let back = log_by(
            &store,
            "p1",
            "roll_back",
            &Outcome::RolledBack { url: url.into() },
            5,
            &Who::default(),
        );
        assert_eq!(back.undo.as_deref(), Some("roll back again"));
        assert_eq!(live(&store, "p1").as_deref(), Some(url));
        assert!(can_roll_back(&store, "p1"), "rolling back again undoes it");
        let h = history(&store, "p1");
        assert_eq!(
            h.iter()
                .map(|e| (e.at, e.action.as_str()))
                .collect::<Vec<_>>(),
            [(5, "roll_back"), (4, "deploy"), (1, "deploy")],
            "newest first, this project's, only what went through"
        );
        assert_eq!(h[1].by.as_deref(), Some("Ada Lovelace"));
        assert_eq!(h[1].commit.as_deref(), Some("ccccccc"));
        log(&store, "p1", "take_down", &Outcome::TakenDown, 6);
        assert!(
            !can_roll_back(&store, "p1"),
            "a takedown deletes every upload"
        );
        log(&store, "p1", "deploy", &deployed(url), 7);
        assert!(
            !can_roll_back(&store, "p1"),
            "only uploads since the takedown count"
        );
    }

    #[test]
    fn finds_a_preview_the_relay_published_before_this_mac_logged_it() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        log(&store, "p1", "deploy", &deployed("https://own"), 1);
        // p1.a's and p1.c's first deploys went through on the relay; Yoke quit before logging them.
        let answer = r#"{"previews":[
            {"id":"p1","url":"https://own","state":"live","paid_until":9,"price_credits":5},
            {"id":"p1.a","url":"https://docs","state":"live","paid_until":9,"price_credits":5},
            {"id":"p1.c","url":null,"state":"paused","paid_until":null,"price_credits":5},
            {"id":"p1.d","url":"https://gone","state":"down","paid_until":null,"price_credits":5},
            {"id":"p10.a","url":"https://other","state":"live","paid_until":9,"price_credits":5},
            {"id":"p1.a.b","url":"https://odd","state":"live","paid_until":9,"price_credits":5}
        ]}"#;
        let (base, seen) = relay(vec![("200 OK", answer)]);
        let hosted = hosted_at(&base, &token()).unwrap();
        assert_eq!(seen.lock().unwrap()[0].0, "GET /api/deploys HTTP/1.1");
        let found = unlisted(&store, "p1", hosted.clone());
        assert_eq!(
            found.iter().map(|h| h.id.as_str()).collect::<Vec<_>>(),
            ["p1.a", "p1.c"]
        );
        assert_eq!(found[0].url.as_deref(), Some("https://docs"));
        assert_eq!(found[1].pack.state, "paused");
        // Adding the product again under its old name logs it, and it is listed as usual.
        log(&store, "p1.a", "deploy", &deployed("https://docs"), 2);
        assert_eq!(
            unlisted(&store, "p1", hosted)
                .iter()
                .map(|h| h.id.as_str())
                .collect::<Vec<_>>(),
            ["p1.c"]
        );
        // A Take down pressed on the stale row of p1.a would remove the deploy just logged.
        assert!(refuse_unlisted_take_down(&store, "p1.a", true).is_some());
        assert_eq!(refuse_unlisted_take_down(&store, "p1.a", false), None);
        assert_eq!(refuse_unlisted_take_down(&store, "p1.c", true), None);

        // While p1's deploy is in flight, its preview may be up before the line is written.
        let write = std::sync::Mutex::new(());
        let busy = write.lock().unwrap();
        let read = || Some(vec![found[1].clone()]);
        assert_eq!(unlisted_while_quiet(&store, "p1", &write, read), []);
        drop(busy);
        assert_eq!(
            unlisted_while_quiet(&store, "p1", &write, || Some(vec![found[1].clone()])),
            [found[1].clone()]
        );

        let (base, _) = relay(vec![
            ("404 Not Found", r#"{"error":"not_found"}"#),
            ("200 OK", r#"{"previews":"odd"}"#),
        ]);
        assert_eq!(hosted_at(&base, &token()), None, "a relay without the list");
        assert_eq!(hosted_at(&base, &token()), None);
    }

    #[test]
    fn lists_up_previews_of_projects_no_longer_in_yoke() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        for id in ["p1", "gone", "gone.a", "old"] {
            log(&store, id, "deploy", &deployed("https://x"), 1);
        }
        // A refused deploy is no sign this Mac published it.
        log(&store, "tried", "deploy", &refused("nope"), 1);
        let hosted = |id: &str, state: &str| Hosted {
            id: id.into(),
            url: Some(format!("https://{id}")),
            pack: Pack {
                state: state.into(),
                paid_until: None,
                price_credits: 5,
                workers: None,
                worker_secrets: None,
            },
        };
        let all = vec![
            hosted("p1", "live"),
            hosted("p1.a", "live"),
            hosted("gone.a", "live"),
            hosted("gone", "paused"),
            hosted("old", "down"),
            hosted("bad.id.x", "live"),
            // Deployed from another Mac of the same account, whose projects this one doesn't know.
            hosted("elsewhere", "live"),
            hosted("tried", "live"),
        ];
        assert_eq!(
            orphaned(&store, &["p1", "p2"], all)
                .iter()
                .map(|h| h.id.as_str())
                .collect::<Vec<_>>(),
            ["gone.a", "gone"]
        );
        let logged = deployed_here(&store);
        assert_eq!(refuse_orphan_take_down(&["p1"], "gone.a", &logged), None);
        assert!(refuse_orphan_take_down(&["p1"], "p1", &logged)
            .unwrap()
            .contains("is in Yoke"));
        assert!(refuse_orphan_take_down(&["p1"], "elsewhere", &logged)
            .unwrap()
            .contains("never deployed"));
    }

    #[test]
    fn a_products_lines_name_it_and_never_change_the_projects_own() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let add = |id: &str, name: &str, outcome: &Outcome, at: i64| {
            let who = Who {
                product: Some(pick(name, "site")),
                ..Who::default()
            };
            log_by(&store, id, "deploy", outcome, at, &who)
        };
        let up = |id: &str, name: &str| Listed {
            id: id.into(),
            product: pick(name, "site"),
        };
        log(&store, "p1", "deploy", &deployed("https://own"), 1);
        add("p1.b", "Blog", &refused("nope"), 2);
        assert_eq!(
            named(&store, "p1").unwrap(),
            [],
            "a refused first deploy adds nothing"
        );
        add("p1.a", "Docs", &deployed("https://docs"), 3);
        add("p1.b", "Blog", &deployed("https://blog"), 4);
        add("p10.a", "Other", &deployed("https://other"), 5);
        // Everything later names the product without being told.
        let again = log(&store, "p1.a", "deploy", &deployed("https://docs"), 6);
        assert_eq!(again.product, Some(pick("Docs", "site")));
        assert_eq!(
            named(&store, "p1").unwrap(),
            [up("p1.a", "Docs"), up("p1.b", "Blog")],
            "oldest first, and a redeploy keeps its place"
        );
        assert_eq!(named(&store, "p1.a").unwrap(), []);

        assert_eq!(live(&store, "p1").as_deref(), Some("https://own"));
        assert_eq!(history(&store, "p1").len(), 1);
        assert!(!can_roll_back(&store, "p1"));
        assert!(can_roll_back(&store, "p1.a"));
        assert!(!can_roll_back(&store, "p1.b"));

        let down = log(&store, "p1.a", "take_down", &Outcome::TakenDown, 7);
        assert_eq!(down.product, Some(pick("Docs", "site")));
        assert_eq!(named(&store, "p1").unwrap(), [up("p1.b", "Blog")]);
        assert_eq!(live(&store, "p1").as_deref(), Some("https://own"));
        let text = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        assert!(!text.lines().next().unwrap().contains("product"));
        assert!(text.contains(r#""product":{"name":"Docs","folder":"site"}"#));
    }

    #[test]
    fn a_product_goes_to_its_own_address_without_its_name_or_folder() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let d = site(&[("index.html", "the project"), ("handbook/index.html", "hi")]);
        let p = project(d.path());
        let (id, _, folder) = new_product(&store, &p, &pick("Field Guide", "handbook")).unwrap();
        let (base, seen) = relay(vec![("200 OK", r#"{"url":"https://g.workers.dev"}"#)]);
        let ready = prepare(
            &base,
            &token(),
            &id,
            &folder,
            &|| false,
            &crate::worker_keys::Seen::from_now(&id),
        )
        .unwrap();
        let out = send(&base, &token(), &id, ready, &|| false, Some("room-1"));
        assert_eq!(out, deployed("https://g.workers.dev"));
        let (line, body) = seen.lock().unwrap()[0].clone();
        assert_eq!(line, format!("POST /api/deploys/{id} HTTP/1.1"));
        let sent: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({
                "files": [{ "path": "/index.html", "data": "aGk=" }],
                "room": "room-1"
            })
        );
    }

    #[test]
    fn names_the_commit_a_git_project_is_at() {
        let Some(git) = crate::envfiles::git_path() else {
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(commit_of(dir.path()), None, "not a repository");
        let run = |args: &[&str]| {
            let ok = std::process::Command::new(git)
                .args([
                    "-c",
                    "user.name=t",
                    "-c",
                    "user.email=t@t",
                    "-c",
                    "commit.gpgsign=false",
                ])
                .args(args)
                .current_dir(dir.path())
                .output()
                .unwrap();
            String::from_utf8_lossy(&ok.stdout).trim().to_string()
        };
        run(&["init", "-q"]);
        assert_eq!(commit_of(dir.path()), None, "no commit yet");
        run(&["commit", "-q", "--allow-empty", "-m", "x"]);
        let head = run(&["rev-parse", "--short=7", "HEAD"]);
        assert_eq!(head.len(), 7);
        assert_eq!(commit_of(dir.path()), Some(head));
    }

    #[test]
    fn logs_each_deploy_with_its_undo_and_knows_what_is_live() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        assert_eq!(live(&store, "p1"), None);
        let up = log(
            &store,
            "p1",
            "deploy",
            &Outcome::Deployed {
                url: "https://a.workers.dev".into(),
                skipped: vec!["/credentials.js".into()],
            },
            1,
        );
        assert_eq!(up.undo.as_deref(), Some("take the preview down"));
        assert_eq!(up.skipped, ["/credentials.js"]);
        log(
            &store,
            "p2",
            "deploy",
            &Outcome::Deployed {
                url: "https://b.workers.dev".into(),
                skipped: vec![],
            },
            2,
        );
        log(&store, "p1", "deploy", &refused("nope"), 3);
        assert_eq!(
            live(&store, "p1").as_deref(),
            Some("https://a.workers.dev"),
            "a failed deploy leaves the last one live"
        );
        assert_eq!(
            live_deploy(&store, "p1").map(|e| e.skipped),
            Some(vec!["/credentials.js".to_string()]),
            "a fresh read still knows what the live preview left out"
        );
        log(&store, "p1", "take_down", &Outcome::TakenDown, 4);
        assert_eq!(live(&store, "p1"), None);
        assert_eq!(live(&store, "p2").as_deref(), Some("https://b.workers.dev"));
        let text = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        assert_eq!(text.lines().count(), 4);
        let lines: Vec<&str> = text.lines().collect();
        assert!(
            lines[0].contains(r#""skipped":["/credentials.js"]"#),
            "{}",
            lines[0]
        );
        assert!(!lines[1].contains("skipped"), "{}", lines[1]);
    }
}
