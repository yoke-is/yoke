//! Post completed local reviews with a separately provisioned GitHub App. Review subprocesses
//! always use --no-post: neither the private key nor an installation token reaches an agent.
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use zeroize::{Zeroize, Zeroizing};

#[cfg(target_os = "macos")]
mod keychain;

type Result<T> = std::result::Result<T, &'static str>;
const SERVICE: &str = "is.yoke.knightwatch.github-app";
const ACCOUNT: &str = "posting";
const MAX_FILE: u64 = 65_536;

#[derive(Serialize, Deserialize)]
pub struct Config {
    pub app_id: u64,
    pub slug: String,
    pub repositories: Vec<String>,
}

// Deliberately no Debug: errors must never format credentials, JWTs or response bodies.
#[derive(Serialize, Deserialize)]
struct Credentials {
    config: Config,
    private_key: String,
}

impl Drop for Credentials {
    fn drop(&mut self) {
        self.private_key.zeroize();
    }
}

fn name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn repository(s: &str) -> bool {
    let parts: Vec<_> = s.split('/').collect();
    parts.len() == 2 && parts.iter().all(|p| name(p))
}

impl Config {
    fn validate(&self) -> Result<()> {
        if self.app_id == 0
            || !name(&self.slug)
            || self.repositories.is_empty()
            || self.repositories.len() > 100
            || !self.repositories.iter().all(|r| repository(r))
        {
            return Err("The GitHub App configuration is invalid.");
        }
        Ok(())
    }
    fn allows(&self, repo: &str) -> bool {
        self.repositories
            .iter()
            .any(|r| r.eq_ignore_ascii_case(repo))
    }
}

#[cfg(target_os = "macos")]
fn credentials() -> Result<Option<Credentials>> {
    let Some(bytes) = keychain::load()? else {
        return Ok(None);
    };
    let bytes = Zeroizing::new(bytes);
    if bytes.len() > MAX_FILE as usize {
        return Err("The GitHub App configuration is too large.");
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| "The GitHub App configuration is unreadable.")
}

#[cfg(not(target_os = "macos"))]
fn credentials() -> Result<Option<Credentials>> {
    Ok(None)
}

/// Validate the reader before resolving the private-key reference into the helper environment.
pub fn check_reader(yoke: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    return keychain::access(yoke).map(drop);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = yoke;
        Err("GitHub App provisioning needs the Mac Keychain.")
    }
}

/// Operator provisioning only; the key arrives through op run, never an argument or file.
pub fn configure(config: Config, key: String, verify: bool, yoke: &Path) -> Result<()> {
    let key = Zeroizing::new(key);
    config.validate()?;
    #[cfg(target_os = "macos")]
    let access = keychain::access(yoke)?;
    if key.len() > 16_384 {
        return Err("The GitHub App private key is too large.");
    }
    let jwt = Zeroizing::new(jwt(&config, &key, now()?)?);
    if verify {
        let api = GitHub::new();
        for repo in &config.repositories {
            let _token = Zeroizing::new(token(&api, &config, repo, &jwt, &AtomicBool::new(false))?);
        }
    }
    let stored = serde_json::to_vec(&Credentials {
        config,
        private_key: key.to_string(),
    })
    .map_err(|_| "The GitHub App configuration could not be encoded.")?;
    let stored = Zeroizing::new(stored);
    #[cfg(target_os = "macos")]
    return keychain::store(&stored, access);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (stored, yoke);
        Err("GitHub App provisioning needs the Mac Keychain.")
    }
}

fn now() -> Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .map_err(|_| "The Mac clock is invalid.")
}

fn jwt(config: &Config, pem: &str, now: u64) -> Result<String> {
    let (header, footer, pkcs8) = if pem
        .trim_start()
        .starts_with("-----BEGIN RSA PRIVATE KEY-----")
    {
        (
            "-----BEGIN RSA PRIVATE KEY-----",
            "-----END RSA PRIVATE KEY-----",
            false,
        )
    } else {
        (
            "-----BEGIN PRIVATE KEY-----",
            "-----END PRIVATE KEY-----",
            true,
        )
    };
    let encoded = pem
        .trim()
        .strip_prefix(header)
        .and_then(|s| s.strip_suffix(footer))
        .ok_or("The GitHub App private key is invalid.")?;
    let encoded = Zeroizing::new(encoded.split_whitespace().collect::<String>());
    let der = Zeroizing::new(
        STANDARD
            .decode(&*encoded)
            .map_err(|_| "The GitHub App private key is invalid.")?,
    );
    let pair = if pkcs8 {
        ring::signature::RsaKeyPair::from_pkcs8(&der)
    } else {
        ring::signature::RsaKeyPair::from_der(&der)
    }
    .map_err(|_| "The GitHub App private key is invalid.")?;
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
    let claims =
        json!({"iat": now.saturating_sub(60), "exp": now + 540, "iss": config.app_id.to_string()});
    let message = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
    let mut signature = vec![0; pair.public().modulus_len()];
    pair.sign(
        &ring::signature::RSA_PKCS1_SHA256,
        &ring::rand::SystemRandom::new(),
        message.as_bytes(),
        &mut signature,
    )
    .map_err(|_| "The GitHub App request could not be signed.")?;
    Ok(format!("{message}.{}", URL_SAFE_NO_PAD.encode(signature)))
}

trait Api {
    fn call(&self, method: &str, path: &str, bearer: &str, body: Option<Value>) -> Result<Value>;
}
struct GitHub(ureq::Agent);
impl GitHub {
    fn new() -> Self {
        Self(
            ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(15))
                .redirects(0)
                .build(),
        )
    }
}
impl Api for GitHub {
    fn call(&self, method: &str, path: &str, bearer: &str, body: Option<Value>) -> Result<Value> {
        let request = self
            .0
            .request(method, &format!("https://api.github.com/{path}"))
            .set("Authorization", &format!("Bearer {bearer}"))
            .set("User-Agent", "Yoke-Knightwatch")
            .set("Accept", "application/vnd.github+json")
            .set("X-GitHub-Api-Version", "2022-11-28");
        let response = match body {
            Some(v) => request.send_json(v),
            None => request.call(),
        }
        .map_err(|_| "GitHub refused or could not receive the App request.")?;
        use std::io::Read;
        let mut bytes = Vec::new();
        response
            .into_reader()
            .take(8_388_609)
            .read_to_end(&mut bytes)
            .map_err(|_| "GitHub returned an unreadable App response.")?;
        let bytes = Zeroizing::new(bytes);
        if bytes.len() > 8_388_608 {
            return Err("GitHub returned an oversized App response.");
        }
        serde_json::from_slice(&bytes).map_err(|_| "GitHub returned an unreadable App response.")
    }
}

fn active(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::SeqCst) {
        Err("GitHub App posting was stopped.")
    } else {
        Ok(())
    }
}

fn token(
    api: &dyn Api,
    config: &Config,
    repo: &str,
    jwt: &str,
    cancel: &AtomicBool,
) -> Result<String> {
    active(cancel)?;
    let app = api.call("GET", "app", jwt, None)?;
    if app["id"].as_u64() != Some(config.app_id) || app["slug"].as_str() != Some(&config.slug) {
        return Err("The GitHub App identity did not match its configuration.");
    }
    active(cancel)?;
    let installation = api.call("GET", &format!("repos/{repo}/installation"), jwt, None)?;
    let id = installation["id"]
        .as_u64()
        .filter(|id| *id > 0)
        .ok_or("The GitHub App is not installed on this repository.")?;
    if installation["app_id"].as_u64() != Some(config.app_id) {
        return Err("The repository belongs to a different GitHub App installation.");
    }
    active(cancel)?;
    let mut minted = api.call("POST", &format!("app/installations/{id}/access_tokens"), jwt,
        Some(json!({"repositories": [repo.split('/').nth(1).unwrap_or("")], "permissions": {"pull_requests": "write", "contents": "read"}})))?;
    let repos = minted["repositories"]
        .as_array()
        .ok_or("GitHub did not confirm the token's repository scope.")?;
    if repos.len() != 1
        || !repos[0]["full_name"]
            .as_str()
            .is_some_and(|r| r.eq_ignore_ascii_case(repo))
        || minted["permissions"]["pull_requests"] != "write"
        || minted["permissions"]["contents"] != "read"
        || !minted["permissions"].as_object().is_some_and(|p| {
            p.iter().all(|(key, value)| {
                matches!(
                    (key.as_str(), value.as_str()),
                    ("pull_requests", Some("write")) | ("contents" | "metadata", Some("read"))
                )
            })
        })
    {
        return Err("GitHub returned a token with the wrong repository scope.");
    }
    match minted["token"].take() {
        Value::String(token) if !token.is_empty() => Ok(token),
        _ => Err("GitHub returned no installation token."),
    }
}

/// A new review directory must have appeared during this CLI run. Old verdicts cannot be posted
/// merely because a later CLI invocation returned success without producing a result.
pub struct Snapshot {
    home: PathBuf,
    dir: PathBuf,
    before: BTreeSet<String>,
}
impl Snapshot {
    pub fn new(home: &Path, job: &crate::knightwatch::Job) -> Result<Self> {
        let sha = |s: &str| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit());
        if !repository(&job.repo) || job.pr == 0 || !sha(&job.head) || !sha(&job.base) {
            return Err("The Knightwatch review target is invalid.");
        }
        let dir = home
            .join(".knightwatch/repos")
            .join(job.repo.to_lowercase())
            .join(format!("pr-{}", job.pr))
            .join(&job.head);
        safe_path(home, &dir)?;
        let before = directories(&dir)?;
        Ok(Self {
            home: home.to_path_buf(),
            dir,
            before,
        })
    }
    fn body(&self, job: &crate::knightwatch::Job) -> Result<String> {
        let new: Vec<_> = directories(&self.dir)?
            .difference(&self.before)
            .cloned()
            .collect();
        if new.len() != 1 {
            return Err("Knightwatch did not produce one new completed review.");
        }
        let dir = self.dir.join(&new[0]);
        let directory = open_directory(&self.home, &dir)?;
        #[derive(Deserialize)]
        struct Reason {
            code: String,
        }
        #[derive(Deserialize)]
        struct Verdict {
            pr: String,
            head_sha: String,
            verdict: String,
            reasons: Vec<Reason>,
            pending: Vec<Value>,
        }
        let verdict: Verdict = serde_json::from_str(&read(&directory, "verdict.json")?)
            .map_err(|_| "The Knightwatch verdict is unreadable.")?;
        let expected = format!("https://github.com/{}/pull/{}", job.repo, job.pr);
        if !verdict.pr.eq_ignore_ascii_case(&expected)
            || verdict.head_sha != job.head
            || !matches!(verdict.verdict.as_str(), "APPROVED" | "NOT APPROVED")
            || !verdict.pending.is_empty()
            || (verdict.verdict == "APPROVED" && !verdict.reasons.is_empty())
            || verdict
                .reasons
                .iter()
                .any(|r| matches!(r.code.as_str(), "review_incomplete" | "review_infra_failed"))
        {
            return Err("Knightwatch did not complete a review of this head.");
        }
        // The CLI's public comment excludes raw command output kept in its local report.
        let body = read(&directory, "comment.md")?;
        if body.trim().is_empty() {
            return Err("The completed Knightwatch review is empty.");
        }
        Ok(format!(
            "Verdict: **{}**\n\n{}",
            verdict.verdict,
            crate::secrets::redact(&body)
        ))
    }
}

fn safe_path(root: &Path, path: &Path) -> Result<()> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| "The Knightwatch review path is invalid.")?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            _ => return Err("The Knightwatch review directory is not a regular directory."),
        }
    }
    Ok(())
}
fn directories(dir: &Path) -> Result<BTreeSet<String>> {
    match fs::read_dir(dir) {
        Ok(entries) => entries
            .map(|entry| {
                let entry = entry.map_err(|_| "The Knightwatch review directory is unreadable.")?;
                let name = entry
                    .file_name()
                    .into_string()
                    .map_err(|_| "The Knightwatch review name is invalid.")?;
                let kind = entry
                    .file_type()
                    .map_err(|_| "The Knightwatch review directory is unreadable.")?;
                if !kind.is_dir() || kind.is_symlink() || !self::name(&name) {
                    return Err("The Knightwatch review directory is invalid.");
                }
                Ok(name)
            })
            .collect(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeSet::new()),
        Err(_) => Err("The Knightwatch review directory is unreadable."),
    }
}
// Each path component is opened relative to the previous directory descriptor. A review
// process replacing a directory with a symlink cannot redirect these reads outside its tree.
fn open_at(parent: &fs::File, name: &str, directory: bool) -> Result<fs::File> {
    use std::os::fd::{AsRawFd, FromRawFd};
    if !self::name(name) {
        return Err("The review path component is invalid.");
    }
    let name = std::ffi::CString::new(name).map_err(|_| "The review path is invalid.")?;
    let flags = libc::O_RDONLY
        | libc::O_NOFOLLOW
        | libc::O_CLOEXEC
        | libc::O_NONBLOCK
        | if directory { libc::O_DIRECTORY } else { 0 };
    // SAFETY: parent is a live directory descriptor and name is a terminated single component.
    let fd = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
    if fd < 0 {
        return Err("The review path could not be opened without following links.");
    }
    // SAFETY: openat returned a new owned descriptor, transferred exactly once to File.
    Ok(unsafe { fs::File::from_raw_fd(fd) })
}
fn open_directory(home: &Path, path: &Path) -> Result<fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut directory = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(home)
        .map_err(|_| "The review home directory could not be opened.")?;
    for part in path
        .strip_prefix(home)
        .map_err(|_| "The review path is invalid.")?
        .components()
    {
        let std::path::Component::Normal(part) = part else {
            return Err("The review path is invalid.");
        };
        directory = open_at(
            &directory,
            part.to_str().ok_or("The review path is invalid.")?,
            true,
        )?;
    }
    Ok(directory)
}
fn read(directory: &fs::File, name: &str) -> Result<String> {
    use std::{io::Read, os::unix::fs::MetadataExt};
    let file = open_at(directory, name, false)?;
    let meta = file
        .metadata()
        .map_err(|_| "The review file is unavailable.")?;
    if !meta.is_file() || meta.nlink() != 1 || meta.len() > MAX_FILE {
        return Err("The review file is not a bounded regular file.");
    }
    let mut body = String::new();
    file.take(MAX_FILE + 1)
        .read_to_string(&mut body)
        .map_err(|_| "The review file is unreadable.")?;
    if body.len() as u64 > MAX_FILE {
        return Err("The review file grew beyond its size limit.");
    }
    Ok(body)
}

fn comment_body(job: &crate::knightwatch::Job, body: &str) -> String {
    format!("<!-- yoke-knightwatch:{}:{} -->\n<!-- knightwatch-cli:review -->\n## Knightwatch review\n\nReviewed head: `{}`\n\n{body}", job.head, job.base, job.head)
}

fn post(
    api: &dyn Api,
    config: &Config,
    job: &crate::knightwatch::Job,
    jwt: &str,
    body: &str,
    cancel: &AtomicBool,
) -> Result<()> {
    let token = Zeroizing::new(token(api, config, &job.repo, jwt, cancel)?);
    active(cancel)?;
    let current = api.call(
        "GET",
        &format!("repos/{}/pulls/{}", job.repo, job.pr),
        &token,
        None,
    )?;
    if current["state"] != "open"
        || current["head"]["sha"].as_str() != Some(&job.head)
        || current["base"]["sha"].as_str() != Some(&job.base)
    {
        return Err("The pull request changed before the review could be posted.");
    }
    let marker = format!("<!-- yoke-knightwatch:{}:{} -->", job.head, job.base);
    let comment = comment_body(job, body);
    let path = format!("repos/{}/issues/{}/comments", job.repo, job.pr);
    // Reuse this App's head/base comment on retries; a fresh result updates its text.
    let mut complete = false;
    for page in 1..=10 {
        active(cancel)?;
        let comments = api.call(
            "GET",
            &format!("{path}?per_page=100&page={page}"),
            &token,
            None,
        )?;
        let comments = comments
            .as_array()
            .ok_or("GitHub returned an unreadable comment list.")?;
        if let Some(previous) = comments.iter().find(|c| {
            c["user"]["login"].as_str() == Some(&format!("{}[bot]", config.slug))
                && c["user"]["type"] == "Bot"
                && c["body"].as_str().is_some_and(|s| s.starts_with(&marker))
        }) {
            if previous["body"].as_str() == Some(&comment) {
                return Ok(());
            }
            let id = previous["id"]
                .as_u64()
                .filter(|id| *id > 0)
                .ok_or("GitHub returned an unreadable existing App comment.")?;
            active(cancel)?;
            api.call(
                "PATCH",
                &format!("repos/{}/issues/comments/{id}", job.repo),
                &token,
                Some(json!({"body": comment})),
            )?;
            return Ok(());
        }
        if comments.len() < 100 {
            complete = true;
            break;
        }
    }
    if !complete {
        return Err("The review's existing comments could not all be checked.");
    }
    active(cancel)?;
    api.call("POST", &path, &token, Some(json!({"body": comment})))?;
    Ok(())
}

/// Runs on a posting-only thread after the CLI has exited. An unconfigured Mac keeps reviews
/// local; a configured but unavailable credential fails closed, never as the person's gh user.
pub fn completed(
    job: &crate::knightwatch::Job,
    snapshot: &Result<Snapshot>,
    cancel: &AtomicBool,
) -> Result<()> {
    active(cancel)?;
    let Some(mut credentials) = credentials()? else {
        return Ok(());
    };
    credentials.config.validate()?;
    if !credentials.config.allows(&job.repo) {
        return Ok(());
    }
    let body = snapshot.as_ref().map_err(|e| *e)?.body(job)?;
    let jwt = Zeroizing::new(jwt(&credentials.config, &credentials.private_key, now()?)?);
    credentials.private_key.zeroize();
    post(
        &GitHub::new(),
        &credentials.config,
        job,
        &jwt,
        &body,
        cancel,
    )
}

#[cfg(test)]
mod tests;
