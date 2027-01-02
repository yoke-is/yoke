//! First contact with a worker Mac: the two one-time steps that otherwise need Terminal.
//!
//! Yoke's background calls run ssh with `BatchMode=yes` and `StrictHostKeyChecking=yes`, so a
//! Mac this one has never reached fails until (1) its host key is saved here and (2) this Mac's
//! public key is listed in that Mac's `~/.ssh/authorized_keys`. Here the person does both in the
//! window. Trust saves a key only when the person presses it, and only the key whose fingerprint
//! they were shown; a Mac whose saved key differs is refused, never re-keyed. Authorize sends the
//! worker account's password to the local ssh alone, through a one-use askpass helper reading a
//! pipe, so it is never written or logged. Each step, and its undo, is a line in
//! `worker-first-contact.jsonl`; undo removes exactly the line the step added.

use crate::bridge::{BridgeError, ReachStep, Result, WorkerReach};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// What the window shows for a Mac before setup can check it.
#[derive(Debug, Serialize, PartialEq)]
pub struct Contact {
    /// `ready`, `trust` (an unsaved host key), `changed` (a saved key differs), `login`
    /// (the Mac doesn't let this Mac's key in yet), `own_key` (as `login`, on a Mac Yoke won't send
    /// the password to: `no_password` says why), `proxied` (an unsaved host key on a Mac the ssh
    /// config reaches through another machine, which ssh itself has to confirm), `revoked` (a key
    /// it offers is marked revoked here, so Yoke won't trust any of them) or `unreachable`.
    pub step: &'static str,
    /// Why the person sets up this Mac's key there themselves, at `own_key`.
    pub no_password: Option<NoPassword>,
    pub address: String,
    /// The key the Mac offers, as `SHA256:…`, while it waits to be trusted.
    pub fingerprint: Option<String>,
    pub key_type: Option<String>,
    /// For `trust`: the shown key is already trusted here under another name. That proves the
    /// Mac answering is the host trusted under that name, not that it is the Mac picked, so the
    /// person still decides.
    pub known_key: bool,
    /// That other name: a host name when one holds the key, else a pattern (`*.lan`); none when
    /// only hashed entries do.
    pub known_as: Option<String>,
    /// Steps Yoke took for this Mac that can still be undone.
    pub undo: Vec<&'static str>,
}

/// Why Yoke won't use the person's password for a Mac that wants a login.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum NoPassword {
    /// The ssh config reaches the Mac through another machine.
    Proxied,
    /// No key in the person's own known_hosts files vouches for the Mac.
    NotOwnKey,
    /// This known_hosts file can't be read, so it might revoke the Mac's key.
    CantCheck(PathBuf),
    /// A folder sits where ssh expects this known_hosts file.
    Folder(PathBuf),
    /// The ssh config names several lists of revoked keys, and this Mac's ssh takes one at a time.
    ListsApart,
    /// The ssh config has a command that names host keys, which might revoke the Mac's.
    KnownHostsCommand,
    /// Yoke didn't read every key the Mac offers, so one it missed might be revoked.
    KeysUnread,
}

impl NoPassword {
    fn refusal(self) -> BridgeError {
        refused(match self {
            NoPassword::Proxied => PASSWORD_PROXIED,
            NoPassword::NotOwnKey => PASSWORD_NOT_OWN_KEY,
            NoPassword::CantCheck(file) | NoPassword::Folder(file) => {
                return refused(&cant_check(&file))
            }
            NoPassword::ListsApart => PASSWORD_LISTS,
            NoPassword::KnownHostsCommand => PASSWORD_COMMAND,
            NoPassword::KeysUnread => PASSWORD_KEYS_UNREAD,
        })
    }
}

/// Why the password login won't be used for the Mac at `reach` that made `offers`, if it won't.
fn no_password(
    link: &dyn Link,
    reach: &WorkerReach,
    offers: &Offers,
) -> Result<Option<NoPassword>> {
    let target = &offers.target;
    if target.proxied {
        return Ok(Some(NoPassword::Proxied));
    }
    if let Err(file) = revocations(&target.revoking_files()) {
        return Ok(Some(if file.is_dir() {
            NoPassword::Folder(file)
        } else {
            NoPassword::CantCheck(file)
        }));
    }
    if target.known_hosts_command {
        return Ok(Some(NoPassword::KnownHostsCommand));
    }
    if !link.takes_lists(&target.revoked_lists)? {
        return Ok(Some(NoPassword::ListsApart));
    }
    if !saved_by_person(link, reach, target)? {
        return Ok(Some(NoPassword::NotOwnKey));
    }
    Ok((!offers.all_read).then_some(NoPassword::KeysUnread))
}

/// A Mac's public host key.
#[derive(Debug, Clone, PartialEq)]
pub struct HostKey {
    pub kind: String,
    pub key: String,
}

impl HostKey {
    /// As a public key file holds it.
    fn text(&self) -> String {
        format!("{} {}", self.kind, self.key)
    }
}

/// What the first-contact steps do on this Mac and over SSH; faked in tests.
pub trait Link {
    fn reach(&self, host: &str) -> Result<WorkerReach>;
    /// Where ssh really connects for `reach` after its config: host name, port and any
    /// `HostKeyAlias` the config sets, with what the config revokes for `host` as the person
    /// typed it and for the alias Yoke gave ssh.
    fn target(&self, host: &str, reach: &WorkerReach) -> Result<Target>;
    /// Where ssh would connect for `name`, with what its config revokes for it.
    fn config_for(&self, name: &str) -> Result<Target>;
    /// The keys `host` offers on `port`, and whether those are all of them that ssh here can use.
    fn scan(&self, host: &str, port: u16) -> Result<(Vec<HostKey>, bool)>;
    fn fingerprint(&self, key: &HostKey) -> Result<String>;
    /// The keys `files` hold for `name`, on lines of any marker.
    fn known(&self, name: &str, files: &[PathBuf]) -> Result<Vec<HostKey>>;
    /// Whether the config's list of revoked keys, `list`, holds `key`.
    fn listed_revoked(&self, list: &Path, key: &HostKey) -> Result<bool>;
    /// Whether ssh here takes all of `lists` of revoked keys for one login.
    fn takes_lists(&self, lists: &[PathBuf]) -> Result<bool>;
    /// This Mac's public key, made first when it has none; true when it was just made.
    fn public_key(&self) -> Result<(String, bool)>;
    /// Runs `script` at `target` after a password login; its standard output. The login takes
    /// where to connect and which keys to trust and refuse from `target`, and nothing else from the
    /// ssh config. It refuses a key revoked under any name.
    fn with_password(
        &self,
        reach: &WorkerReach,
        target: &Target,
        password: &str,
        script: &str,
    ) -> Result<String>;
    /// Runs `script` there over the key login; its standard output.
    fn batch(&self, host: &str, script: &str) -> Result<String>;
    fn log(&self) -> PathBuf;
    fn stopped(&self) -> bool;
}

/// Where ssh connects for an address, as `ssh -G` reports it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Target {
    pub user: Option<String>,
    pub host: String,
    pub port: u16,
    pub alias: Option<String>,
    /// The config sends ssh through `ProxyJump` or `ProxyCommand`.
    pub proxied: bool,
    /// The config has a `KnownHostsCommand` for a name asked about.
    pub known_hosts_command: bool,
    /// The person's known_hosts files (`UserKnownHostsFile`); a trusted key goes in the first.
    pub user_files: Vec<PathBuf>,
    /// The Mac's own (`GlobalKnownHostsFile`), where a managed Mac may keep host keys.
    pub global_files: Vec<PathBuf>,
    /// More files whose `@revoked` lines count, and nothing else in them: those the config names
    /// for another of the Mac's names, and other readings of a list of paths ssh prints with spaces.
    pub revoking_too: Vec<PathBuf>,
    /// The config's own lists of revoked keys (`RevokedHostKeys`), for each name asked about.
    pub revoked_lists: Vec<PathBuf>,
    /// The host names and aliases the config gives the Mac's other names asked about.
    pub given: Vec<String>,
}

impl Target {
    /// Every file ssh checks this Mac's host key against.
    fn files(&self) -> Vec<PathBuf> {
        self.user_files
            .iter()
            .chain(&self.global_files)
            .cloned()
            .collect()
    }

    /// Every file whose `@revoked` lines count for this Mac.
    fn revoking_files(&self) -> Vec<PathBuf> {
        let mut files = self.files();
        files.extend(self.revoking_too.iter().cloned());
        files
    }

    /// Counts what the config revokes for `other`, another of the Mac's names, as well.
    fn revoke_too(&mut self, other: Target) {
        self.known_hosts_command |= other.known_hosts_command;
        self.given.push(other.host.clone());
        self.given.extend(other.alias.clone());
        for file in other.revoking_files() {
            if !self.revoking_files().contains(&file) {
                self.revoking_too.push(file);
            }
        }
        for list in other.revoked_lists {
            if !self.revoked_lists.contains(&list) {
                self.revoked_lists.push(list);
            }
        }
    }
}

/// The name ssh looks the host key up by in known_hosts.
fn known_name(reach: &WorkerReach, target: &Target) -> String {
    if let Some(alias) = reach.alias.as_ref().or(target.alias.as_ref()) {
        return alias.to_ascii_lowercase();
    }
    let host = target.host.to_ascii_lowercase();
    if target.port == 22 {
        host
    } else {
        format!("[{host}]:{}", target.port)
    }
}

/// The keys in the person's own files that ssh would check this Mac by. On a port other than 22
/// with no alias, ssh also accepts a matching key saved under the bare host name.
fn persons_keys(link: &dyn Link, reach: &WorkerReach, target: &Target) -> Result<Vec<HostKey>> {
    let mut keys = link.known(&known_name(reach, target), &target.user_files)?;
    let aliased = reach.alias.is_some() || target.alias.is_some();
    if !aliased && target.port != 22 {
        keys.extend(link.known(&target.host.to_ascii_lowercase(), &target.user_files)?);
    }
    Ok(keys)
}

fn saved_by_person(link: &dyn Link, reach: &WorkerReach, target: &Target) -> Result<bool> {
    Ok(!persons_keys(link, reach, target)?.is_empty())
}

/// What the authorize script prints when it added the line, so a line already there is never
/// claimed as Yoke's.
const ADDED: &str = "yoke-added";

/// Where the line `authorize` adds goes, on that Mac.
const AUTHORIZED_KEYS: &str = "~/.ssh/authorized_keys";
/// The key Yoke makes when this Mac has none.
const MADE_KEY: &str = "~/.ssh/id_ed25519.pub";

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
struct Entry {
    at: u128,
    action: String,
    host: String,
    /// The exact line added and the file it went in: a known_hosts file here, or
    /// `~/.ssh/authorized_keys` there.
    line: String,
    file: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fingerprint: Option<String>,
}

fn refused(message: &str) -> BridgeError {
    BridgeError::Refused(message.to_string())
}

fn entries(link: &dyn Link) -> Vec<Entry> {
    std::fs::read_to_string(link.log())
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

/// The line a step added for `host`, and its file, that no later undo took back.
fn active(link: &dyn Link, host: &str, action: &str) -> Option<(String, PathBuf)> {
    let mut added = None;
    for e in entries(link).into_iter().filter(|e| e.host == host) {
        if e.action == action {
            added = Some((e.line, e.file));
        } else if e.action == format!("undo {action}")
            && added.as_ref() == Some(&(e.line.clone(), e.file.clone()))
        {
            added = None;
        }
    }
    added
}

fn record(
    link: &dyn Link,
    host: &str,
    action: &str,
    line: &str,
    file: &std::path::Path,
    fingerprint: Option<&str>,
) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let path = link.log();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let entry = Entry {
        at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
        action: action.into(),
        host: host.into(),
        line: line.into(),
        file: file.into(),
        fingerprint: fingerprint.map(str::to_string),
    };
    let mut bytes =
        serde_json::to_vec(&entry).map_err(|_| refused("Yoke couldn't record this step."))?;
    bytes.push(b'\n');
    std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?
        .write_all(&bytes)?;
    Ok(())
}

fn not_stopped(link: &dyn Link) -> Result<()> {
    if link.stopped() {
        return Err(refused("Everything is stopped. Resume to connect a Mac."));
    }
    Ok(())
}

const KINDS: [&str; 3] = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"];

/// What a Mac offers, and where ssh connects for it.
struct Offers {
    /// With what the config revokes for every name of the Mac that can be told.
    target: Target,
    /// The name ssh checks the Mac's key under.
    name: String,
    keys: Vec<HostKey>,
    /// Whether `keys` is every key it offers. Never for a Mac the ssh config reaches through
    /// another machine, whose key a scan would read instead.
    all_read: bool,
}

/// The keys the Mac offers, of any type, with what is revoked here for each name it goes by.
fn offers(link: &dyn Link, host: &str, reach: &WorkerReach) -> Result<Offers> {
    let mut target = link.target(host, reach)?;
    let name = known_name(reach, &target);
    if target.proxied {
        return Ok(Offers {
            target,
            name,
            keys: vec![],
            all_read: false,
        });
    }
    let (mut keys, all_read) = link.scan(&target.host, target.port).unwrap_or_default();
    keys.retain(|k| is_key(&k.key));
    follow_names(link, host, reach, &mut target, &keys)?;
    Ok(Offers {
        target,
        name,
        keys,
        all_read,
    })
}

/// Adds to `target` what the ssh config revokes for the Mac's other names: those ssh connects by,
/// each name a known_hosts line gives one of its keys (`keys`, or one saved for it, since the login
/// can show another key than the scan), the host name and alias the config gives any of these, and
/// the short form of each.
fn follow_names(
    link: &dyn Link,
    host: &str,
    reach: &WorkerReach,
    target: &mut Target,
    keys: &[HostKey],
) -> Result<()> {
    let mut keys = keys.to_vec();
    keys.extend(persons_keys(link, reach, target)?);
    let bare = |name: &str| crate::bridge::ssh_hostname(name).to_string();
    // `Link::target` asked about these, but not about their short forms.
    // With each name, whether what the config gives it is asked about in turn. Not for a name that
    // came that way itself: `HostName %h.lan` under `Host *` gives a longer one every time.
    let mut asked: Vec<(String, bool)> = [Some(host), Some(&reach.address), reach.alias.as_deref()]
        .into_iter()
        .flatten()
        .map(|n| (bare(n), true))
        .collect();
    let is_new = |asked: &[(String, bool)], (name, follow): &(String, bool)| {
        can_ask(name) && !asked.iter().any(|(n, f)| n == name && f >= follow)
    };
    let mut names = asked.clone();
    names.push((bare(&target.host), true));
    names.extend(target.alias.as_deref().map(|n| (bare(n), true)));
    loop {
        let on_lines = names_of(&target.revoking_files(), &keys);
        names.extend(on_lines.into_iter().map(|n| (n, true)));
        let given = std::mem::take(&mut target.given);
        names.extend(given.iter().map(|n| (bare(n), false)));
        let short = |(n, follow): &(String, bool)| Some((short_name(n)?, *follow));
        let short: Vec<_> = names.iter().filter_map(short).collect();
        names.extend(short);
        names.retain(|n| is_new(&asked, n));
        if names.is_empty() {
            return Ok(());
        }
        // What one name's settings add can hold more names for the same key.
        for name in std::mem::take(&mut names) {
            if is_new(&asked, &name) {
                let mut other = link.config_for(&crate::bridge::with_user(host, &name.0))?;
                if !name.1 {
                    (other.host, other.alias) = (String::new(), None);
                }
                target.revoke_too(other);
                asked.push(name);
            }
        }
    }
}

/// The host names on the lines of `files` that hold one of `keys`. A hashed name can't be read back,
/// and a pattern names no one host.
fn names_of(files: &[PathBuf], keys: &[HostKey]) -> Vec<String> {
    let mut found = vec![];
    for file in files {
        let bytes = std::fs::read(file).unwrap_or_default();
        for entry in lines(&String::from_utf8_lossy(&bytes)) {
            let Some(line) = known_line(entry).filter(|l| keys.iter().any(|k| l.holds(k))) else {
                continue;
            };
            for name in line.names.split(',') {
                // `[name]:port` for a port other than 22.
                let name = name
                    .strip_prefix('[')
                    .and_then(|n| n.split_once("]:"))
                    .map_or(name, |(n, _)| n);
                if !name.starts_with(['!', '|']) && !name.contains(['*', '?']) {
                    found.push(name.to_string());
                }
            }
        }
    }
    found
}

/// `mini` for `mini.local` or `mini.tail1234.ts.net`; None for an address or a name with no dot.
fn short_name(name: &str) -> Option<String> {
    let (short, _) = name.split_once('.')?;
    let address = name.parse::<std::net::IpAddr>().is_ok();
    (!address && !short.is_empty()).then(|| short.to_string())
}

/// Whether ssh takes `name` as a host at all; one it refuses has no settings to read.
fn can_ask(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.contains(|c: char| {
            c.is_control() || c.is_whitespace() || "@'`\"$\\;&<>|(){},".contains(c)
        })
}

/// The keys in `keys` of a type Yoke can save for a Mac, ed25519 first.
fn trustable(mut keys: Vec<HostKey>) -> Result<Vec<HostKey>> {
    keys.retain(|k| KINDS.contains(&k.kind.as_str()));
    keys.sort_by_key(|key| KINDS.iter().position(|k| *k == key.kind));
    if keys.is_empty() {
        return Err(refused(
            "That Mac didn't offer a key Yoke can check. Make sure Remote Login is on there.",
        ));
    }
    Ok(keys)
}

/// Whether the Mac is seen to offer a key revoked here, under any name.
fn any_revoked(link: &dyn Link, offers: &Offers) -> Result<bool> {
    let files = offers.target.revoking_files();
    for key in &offers.keys {
        if saved(&files, &offers.name, key) == Saved::Revoked {
            return Ok(true);
        }
        for list in &offers.target.revoked_lists {
            if link.listed_revoked(list, key)? {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn valid_key(kind: &str, key: &str) -> bool {
    KINDS.contains(&kind) && is_key(key)
}

fn is_key(key: &str) -> bool {
    !key.is_empty()
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'/' | b'='))
}

/// Where `host` stands, with the key to show when it waits to be trusted.
pub fn look(link: &dyn Link, host: &str) -> Result<Contact> {
    not_stopped(link)?;
    let reach = link.reach(host)?;
    let mut contact = Contact {
        step: "ready",
        no_password: None,
        address: reach.address.clone(),
        fingerprint: None,
        key_type: None,
        known_key: false,
        known_as: None,
        undo: undoable(link, host),
    };
    match reach.step {
        ReachStep::Ready => {}
        ReachStep::Login => {
            // The same checks `authorize` makes, so the window never asks for a password it refuses.
            let offers = offers(link, host, &reach)?;
            if any_revoked(link, &offers)? {
                contact.step = "revoked";
                return Ok(contact);
            }
            contact.no_password = no_password(link, &reach, &offers)?;
            contact.step = if contact.no_password.is_some() {
                "own_key"
            } else {
                "login"
            };
        }
        ReachStep::Unreachable => contact.step = "unreachable",
        // ssh itself said so, which also covers a Mac whose keys Yoke can't read.
        ReachStep::HostKey if reach.revoked => contact.step = "revoked",
        ReachStep::HostKey => {
            let offers = offers(link, host, &reach)?;
            let target = &offers.target;
            if !link.known(&offers.name, &target.files())?.is_empty() {
                // A revoked key it offers is told as revoked, not as a key that changed.
                contact.step = if any_revoked(link, &offers)? {
                    "revoked"
                } else {
                    "changed"
                };
            } else if target.proxied {
                contact.step = "proxied";
            } else {
                if any_revoked(link, &offers)? {
                    contact.step = "revoked";
                    return Ok(contact);
                }
                let keys = trustable(offers.keys.clone())?;
                if !offers.all_read {
                    return Err(refused(TRUST_KEYS_UNREAD));
                }
                let files = target.files();
                // A key already trusted under another name is shown first, whatever its type, so
                // Trust saves that same key under the new name.
                let saved: Vec<Saved> = keys
                    .iter()
                    .map(|k| saved(&files, &offers.name, k))
                    .collect();
                // A Mac with a key Yoke can't check is never called trusted: it might be revoked.
                let doubtful =
                    target.known_hosts_command || revocations(&target.revoking_files()).is_err();
                let known = keys.iter().zip(saved).find_map(|(key, s)| match s {
                    Saved::Trusted(name) if !doubtful => Some((key, name)),
                    _ => None,
                });
                // trustable() refuses a Mac that offers none.
                let key = known.as_ref().map_or(&keys[0], |(key, _)| *key);
                contact.step = "trust";
                contact.fingerprint = Some(link.fingerprint(key)?);
                contact.key_type = Some(key.kind.clone());
                contact.known_key = known.is_some();
                contact.known_as = known.and_then(|(_, name)| name);
            }
        }
    }
    Ok(contact)
}

/// What the known_hosts files ssh reads say about one key.
#[derive(Debug, PartialEq)]
enum Saved {
    /// A file that exists couldn't be read, so it might revoke the key.
    Unreadable,
    /// A `@revoked` line holds it. ssh applies one only to the names it lists; Yoke takes a key
    /// revoked under any name as untrusted, which is stricter.
    Revoked,
    /// A plain line trusts it: under a host name when one does, else a pattern (`*.lan`), else
    /// `None` when only hashed entries hold it.
    Trusted(Option<String>),
    Unknown,
}

/// Whether a known_hosts pattern (`*` any run, `?` any one character) matches `name`, in any case.
fn pattern_matches(pattern: &str, name: &str) -> bool {
    fn at(p: &[u8], n: &[u8]) -> bool {
        match (p.first(), n.first()) {
            (None, _) => n.is_empty(),
            (Some(b'*'), _) => at(&p[1..], n) || (!n.is_empty() && at(p, &n[1..])),
            (Some(b'?'), Some(_)) => at(&p[1..], &n[1..]),
            (Some(a), Some(b)) => a.eq_ignore_ascii_case(b) && at(&p[1..], &n[1..]),
            (Some(_), None) => false,
        }
    }
    at(pattern.as_bytes(), name.as_bytes())
}

/// The lines of a known_hosts file. ssh reads each only as far as a NUL.
fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.lines().filter_map(|l| l.split('\0').next())
}

/// The fields of a known_hosts line. ssh parts them at spaces and tabs alone.
fn fields(entry: &str) -> Vec<&str> {
    entry.split([' ', '\t']).filter(|w| !w.is_empty()).collect()
}

/// One line of a known_hosts file.
struct KnownLine<'a> {
    /// `@revoked` or `@cert-authority`.
    marker: Option<&'a str>,
    names: &'a str,
    kind: &'a str,
    key: String,
}

impl KnownLine<'_> {
    /// Whether the line is about `key`. ssh counts a revoked certificate for the key inside it.
    fn holds(&self, key: &HostKey) -> bool {
        same_key(&self.key) == same_key(&key.key)
            || (self.marker == Some("@revoked") && certifies(&self.key, &key.key))
    }
}

/// What `entry` says; None for a comment or a line with no key.
fn known_line(entry: &str) -> Option<KnownLine<'_>> {
    let fields = fields(entry);
    let (marker, rest) = match fields.first()? {
        m if m.starts_with('@') => (Some(*m), &fields[1..]),
        f if f.starts_with('#') => return None,
        _ => (None, &fields[..]),
    };
    let &[names, kind, key, ..] = rest else {
        return None;
    };
    let key = if marker == Some("@revoked") {
        letters(key)
    } else {
        bare(key)
    };
    Some(KnownLine {
        marker,
        names,
        kind,
        key,
    })
}

/// The key in a known_hosts field, without the other blanks ssh skips inside one.
fn bare(key: &str) -> String {
    key.split_ascii_whitespace().collect()
}

/// The key in a `@revoked` line, with nothing in it but what a key is written in: a blank or a byte
/// that ssh passes over must not hide a revocation.
fn letters(key: &str) -> String {
    key.chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '='))
        .collect()
}

/// `key` (base64) in the one form every spelling of the same key shares: ssh reads an RSA key's
/// numbers whatever zero bytes lead them. A key that can't be read is its own form.
fn same_key(key: &str) -> String {
    match parts(key) {
        Some((parts, true)) if kind_in(key).as_deref() == Some("ssh-rsa") => {
            format!("{parts:02x?}")
        }
        _ => key.to_string(),
    }
}

/// Whether `certificate` is one for `key` (both base64). A certificate names the key's type with
/// `-cert-v01@openssh.com` on it, then holds a random part, the key's own parts, and the rest.
fn certifies(certificate: &str, key: &str) -> bool {
    let kind = kind_in(certificate).unwrap_or_default();
    let (Some((kind, _)), Some(of)) = (kind.split_once("-cert-v"), kind_in(key)) else {
        return false;
    };
    let (Some((certificate, _)), Some((key, true))) = (parts(certificate), parts(key)) else {
        return false;
    };
    of.strip_suffix("@openssh.com").unwrap_or(&of) == kind
        && key.len() > 1
        && certificate.get(2..key.len() + 1) == Some(&key[1..])
}

/// The parts of a key's data (base64), without the zero bytes that lead them, and whether they are
/// all of it: a certificate goes on with something else.
fn parts(key: &str) -> Option<(Vec<Vec<u8>>, bool)> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(key).ok()?;
    let (mut rest, mut parts) = (&bytes[..], vec![]);
    while let Some((length, after)) = rest.split_first_chunk::<4>() {
        let Some((part, after)) = after.split_at_checked(u32::from_be_bytes(*length) as usize)
        else {
            break;
        };
        let zeros = part.iter().take_while(|b| **b == 0).count();
        parts.push(part[zeros..].to_vec());
        rest = after;
    }
    Some((parts, rest.is_empty()))
}

/// The type a key's own data names, which ssh goes by; None when it can't be read.
fn kind_in(key: &str) -> Option<String> {
    use base64::Engine;
    // The name's length and the name come first, and no type's name is near this long.
    let start = &key.as_bytes()[..key.len().min(88) / 4 * 4];
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(start)
        .ok()?;
    let length = u32::from_be_bytes(bytes.get(..4)?.try_into().ok()?) as usize;
    let name = std::str::from_utf8(bytes.get(4..)?.get(..length)?).ok()?;
    let plain = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'@' | b'.');
    (!name.is_empty() && name.bytes().all(plain)).then(|| name.to_string())
}

/// Whether reading a file failed because there is none, one under a path that isn't a folder too.
fn is_absent(e: &std::io::Error) -> bool {
    use std::io::ErrorKind;
    matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// The type and key of each `@revoked` line in `files`, or the first that exists and
/// can't be read. The type is the key's own, whatever the line calls it.
fn revocations(files: &[PathBuf]) -> std::result::Result<Vec<(String, String)>, PathBuf> {
    let mut found = vec![];
    for file in files {
        let bytes = match std::fs::read(file) {
            Err(e) if is_absent(&e) => continue,
            read => read.map_err(|_| file.clone())?,
        };
        for entry in lines(&String::from_utf8_lossy(&bytes)) {
            if let Some(line) = known_line(entry).filter(|l| l.marker == Some("@revoked")) {
                let kind = kind_in(&line.key).unwrap_or_else(|| line.kind.to_string());
                found.push((kind, line.key));
            }
        }
    }
    Ok(found)
}

/// What `files` say about `key` for the Mac ssh knows as `mac`. A line counts only when its name
/// list matches some host, so one of only negated names (`!old-mini`) doesn't, and a pattern in a
/// list that leaves this Mac out (`*.local,!mini.local`) doesn't either; a `@cert-authority` line
/// trusts keys signed by it, not the key itself.
fn saved(files: &[PathBuf], mac: &str, key: &HostKey) -> Saved {
    // The best name so far, ranked host name (2), pattern (1), hashed (0).
    let mut best: Option<(u8, Option<String>)> = None;
    // A file that can't be read leaves the answer open, but a revocation in a later one still
    // settles it.
    let mut unreadable = false;
    for file in files {
        let bytes = match std::fs::read(file) {
            Ok(bytes) => bytes,
            Err(e) if is_absent(&e) => continue,
            Err(_) => {
                unreadable = true;
                continue;
            }
        };
        for entry in lines(&String::from_utf8_lossy(&bytes)) {
            let Some(line) = known_line(entry).filter(|l| l.holds(key)) else {
                continue;
            };
            match line.marker {
                // Under any type: ssh also reads an RSA key's as a signature's (`rsa-sha2-512`).
                Some("@revoked") => return Saved::Revoked,
                None if line.kind == key.kind => {
                    let left_out = line
                        .names
                        .split(',')
                        .filter_map(|n| n.strip_prefix('!'))
                        .any(|n| pattern_matches(n, mac));
                    for name in line.names.split(',').filter(|n| !n.starts_with('!')) {
                        let rank = if name.starts_with('|') {
                            (0, None)
                        } else if name.contains(['*', '?']) {
                            if left_out {
                                continue;
                            }
                            (1, Some(name.to_string()))
                        } else {
                            (2, Some(name.to_string()))
                        };
                        if best.as_ref().is_none_or(|(b, _)| rank.0 > *b) {
                            best = Some(rank);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    if unreadable {
        return Saved::Unreadable;
    }
    best.map_or(Saved::Unknown, |(_, name)| Saved::Trusted(name))
}

/// The Mac an address reaches, as the log's entries are compared for it: without the account
/// (`name@`) and in any case.
fn mac_of(host: &str) -> String {
    host.rsplit_once('@')
        .map_or(host, |(_, mac)| mac)
        .to_ascii_lowercase()
}

/// Whether this Mac's key, added by Yoke under any spelling of `host`'s address, still stands there.
fn key_stands_there(link: &dyn Link, host: &str) -> bool {
    let mac = mac_of(host);
    let spellings: std::collections::BTreeSet<String> = entries(link)
        .into_iter()
        .map(|e| e.host)
        .filter(|h| mac_of(h) == mac)
        .collect();
    spellings
        .iter()
        .any(|h| active(link, h, "authorize").is_some())
}

/// The undos to offer, newest step only: taking back this Mac's key there needs the trusted
/// host key, so Forget comes only once that key is gone. A worker that can no longer be reached
/// keeps its known_hosts line until the person removes it themselves; Yoke doesn't drop the key
/// it would need to take its own line back there.
fn undoable(link: &dyn Link, host: &str) -> Vec<&'static str> {
    if active(link, host, "authorize").is_some() {
        vec!["authorize"]
    } else if key_stands_there(link, host) {
        // Added under another spelling of this Mac's address: Forget waits for that one's undo.
        vec![]
    } else if active(link, host, "trust").is_some_and(|(line, file)| holds(&file, &line)) {
        vec!["trust"]
    } else {
        vec![]
    }
}

/// Save the Mac's host key, only if it is still the one with `fingerprint` and none is saved.
pub fn trust(link: &dyn Link, host: &str, fingerprint: &str) -> Result<Contact> {
    not_stopped(link)?;
    let reach = link.reach(host)?;
    if reach.step != ReachStep::HostKey || reach.revoked {
        return look(link, host);
    }
    let offers = offers(link, host, &reach)?;
    let (target, name) = (&offers.target, &offers.name);
    if target.proxied {
        return Err(refused("Your ssh config reaches that Mac through another machine, so Yoke can't read its key itself."));
    }
    if !link.known(name, &target.files())?.is_empty() {
        return look(link, host);
    }
    // Checked again here, so a window drawn before a key was revoked can't save it.
    if any_revoked(link, &offers)? {
        return look(link, host);
    }
    let keys = trustable(offers.keys.clone())?;
    if !offers.all_read {
        return Err(refused(TRUST_KEYS_UNREAD));
    }
    // ssh parts a known_hosts line at its blanks, so it would never find such a name there.
    if name.contains(char::is_whitespace) {
        return Err(refused("Your ssh config gives that Mac a HostKeyAlias with a space in it, which ssh can't find a saved key by. Take the space out, then check again."));
    }
    let file = target.user_files.first().ok_or_else(|| {
        refused("Your ssh config saves no host keys (UserKnownHostsFile none), so Yoke can't trust that Mac's key for it.")
    })?;
    // Any key the Mac offers with the fingerprint shown, so the order its keys are read in never
    // swaps in another.
    let mut chosen = None;
    for key in keys {
        if link.fingerprint(&key)? == fingerprint {
            chosen = Some(format!("{name} {}", key.text()));
            break;
        }
    }
    let line = chosen.ok_or_else(|| refused("That Mac now offers a different key than the one shown. Check again before trusting it."))?;
    append_line(file, &line)?;
    // A trust that can't be logged can't be undone, so it doesn't stand.
    if let Err(e) = record(link, host, "trust", &line, file, Some(fingerprint)) {
        if !matches!(remove_line(file, &line), Ok(true)) {
            return Err(refused(&format!("Yoke saved that Mac's key but couldn't record it, or take it back. Remove the line starting \"{}\" from {}.", line.split_whitespace().next().unwrap_or_default(), file.display())));
        }
        return Err(e);
    }
    look(link, host)
}

/// This Mac's public key, with its comment replaced by one naming Yoke, if it is safe to quote.
fn tagged(public: &str) -> Result<String> {
    let mut parts = public.split_whitespace();
    let (kind, key) = (
        parts.next().unwrap_or_default(),
        parts.next().unwrap_or_default(),
    );
    if !valid_key(kind, key) {
        return Err(refused("This Mac's SSH key isn't one Yoke can send."));
    }
    Ok(format!("{kind} {key} yoke-worker-setup"))
}

/// Let this Mac's key log in to `host`, using the password the person typed once.
pub fn authorize(link: &dyn Link, host: &str, password: &str) -> Result<Contact> {
    not_stopped(link)?;
    if password.is_empty() || password.contains('\n') {
        return Err(refused("Type the password of your account on that Mac."));
    }
    let reach = link.reach(host)?;
    if reach.step != ReachStep::Login {
        return look(link, host);
    }
    let offers = offers(link, host, &reach)?;
    if any_revoked(link, &offers)? {
        return Err(refused(PASSWORD_REVOKED));
    }
    if let Some(why) = no_password(link, &reach, &offers)? {
        return Err(why.refusal());
    }
    // The add must be recordable before anything changes there, or it couldn't be undone.
    writable(&link.log())?;
    let (public, made) = link.public_key()?;
    let line = tagged(&public)?;
    if made {
        record(link, host, "make key", &public, Path::new(MADE_KEY), None)?;
    }
    let script = authorize_script(&line);
    let added = match link.with_password(&reach, &offers.target, password, &script) {
        Ok(out) => out.lines().any(|l| l.trim() == ADDED),
        // The script may have run before the login broke off. If this Mac's key now logs in,
        // the line wasn't working before, so this attempt is what added it.
        Err(e) if link.stopped() || refused_password(&e) => return Err(e),
        Err(e) => match link.batch(host, &present_script(&line)) {
            Ok(out) if out.lines().any(|l| l.trim() == ADDED) => true,
            _ => return Err(e),
        },
    };
    if added
        && record(
            link,
            host,
            "authorize",
            &line,
            Path::new(AUTHORIZED_KEYS),
            None,
        )
        .is_err()
    {
        return Err(refused("Yoke added this Mac's key on that Mac but couldn't record it, so it can't offer to take it back. On that Mac, remove the line ending in yoke-worker-setup from ~/.ssh/authorized_keys if you want it gone."));
    }
    let now = look(link, host)?;
    if now.step == "login" {
        return Err(refused("This Mac's key is on that Mac now, but that Mac still asks for a password. Either this Mac's ssh settings pick a different key, or that Mac won't accept keys (for example, when its home folder can be changed by other accounts)."));
    }
    Ok(now)
}

/// Take back the last `what` ("trust" or "authorize") Yoke did for `host`.
pub fn undo(link: &dyn Link, host: &str, what: &str) -> Result<Contact> {
    not_stopped(link)?;
    let action = match what {
        "trust" => "trust",
        "authorize" => "authorize",
        _ => return Err(refused("Nothing like that to undo.")),
    };
    let (line, file) =
        active(link, host, action).ok_or_else(|| refused("Nothing to undo for that Mac."))?;
    if action == "trust" && key_stands_there(link, host) {
        return Err(refused(
            "Remove this Mac's key there first; it needs the key Yoke trusts for that Mac.",
        ));
    }
    if action == "trust" {
        if !remove_line(&file, &line)? {
            return Err(refused(&format!(
                "That key is no longer in {}, so there was nothing to take back.",
                file.display()
            )));
        }
    } else {
        // The line goes into a shell script there, so it must still be exactly what Yoke writes.
        if tagged(&line)? != line {
            return Err(refused(
                "Yoke's record of that step was changed, so it won't undo it.",
            ));
        }
        link.batch(host, &unauthorize_script(&line))?;
    }
    record(link, host, &format!("undo {action}"), &line, &file, None)?;
    look(link, host)
}

/// Appends `line` to `~/.ssh/authorized_keys` there unless it is already a line of it, on its own
/// line even when the file lacks a final newline; prints `ADDED` only when it appended.
fn authorize_script(line: &str) -> String {
    format!(
        "set -e\nd=\"$HOME/.ssh\"; f=\"$d/authorized_keys\"\n[ -d \"$d\" ] || mkdir -m 700 \"$d\"\n[ -f \"$f\" ] || (umask 077; : > \"$f\")\ngrep -qxF '{line}' \"$f\" && exit 0\nlead=''; [ ! -s \"$f\" ] || [ -z \"$(tail -c 1 \"$f\")\" ] || lead='\\n'\nprintf \"$lead%s\\n\" '{line}' >> \"$f\"\necho {ADDED}\n"
    )
}

/// Removes exactly the lines equal to `line` from `~/.ssh/authorized_keys` there. It follows a
/// symlink to the real file and replaces that by an atomic rename beside it, with its mode, so
/// the list is never seen empty or half-written, and it is left as it was when grep can't read
/// it in full.
fn unauthorize_script(line: &str) -> String {
    format!(
        "set -e\nf=\"$HOME/.ssh/authorized_keys\"\n[ -f \"$f\" ] || exit 0\nn=0; while [ -L \"$f\" ]; do n=$((n+1)); [ $n -le 20 ]; l=$(readlink \"$f\"); case $l in /*) f=$l ;; *) f=$(dirname \"$f\")/$l ;; esac; done\nt=$(mktemp \"$f.yoke.XXXXXX\")\ntrap 'rm -f \"$t\"' EXIT\ns=0; grep -vxF '{line}' \"$f\" > \"$t\" || s=$?\n[ \"$s\" -le 1 ]\nchmod \"$(stat -c %a \"$f\" 2>/dev/null || stat -f %Lp \"$f\")\" \"$t\"\nmv \"$t\" \"$f\"\n"
    )
}

/// That Mac turned the password down, or ssh never sent it, so the script never ran there.
fn refused_password(e: &BridgeError) -> bool {
    matches!(e, BridgeError::Refused(m) if m.starts_with(WRONG_PASSWORD) || m.starts_with(NO_PASSWORDS) || m == PASSWORD_REVOKED || m.starts_with(CANT_READ))
}

/// What Yoke says when it is asked for a password login on a Mac whose key is revoked here.
pub(crate) const PASSWORD_REVOKED: &str = "A key that Mac offers is marked revoked on this Mac, so Yoke won't send it your password. Find out why it was revoked before you connect it.";

/// What Yoke says when `file`, a known_hosts file it can't read, may mark the Mac's key revoked.
pub(crate) fn cant_check(file: &Path) -> String {
    if file.is_dir() {
        return format!(
            "{CANT_READ} {} as a file of host keys: it's a folder. So it can't tell whether that Mac's key was revoked, and won't send it your password. Move that folder or change your ssh config, and check again, or choose I'll set up the key myself.",
            file.display()
        );
    }
    format!(
        "{CANT_READ} {}, one of the files ssh uses on this Mac, so it can't tell whether that Mac's key was revoked, and won't send it your password. Make that file readable and check again, or choose I'll set up the key myself.",
        file.display()
    )
}
const CANT_READ: &str = "Yoke can't read";

/// Why the password isn't used for a Mac the ssh config reaches through another machine: the login
/// follows no proxy from that config, so it would dial some other machine or none.
pub(crate) const PASSWORD_PROXIED: &str = "Your ssh config reaches that Mac through another machine, so Yoke won't use your password there. Choose I'll set up the key myself.";

/// Why the password isn't used when a command in the ssh config may mark the Mac's key revoked: the
/// login runs nothing from that config.
pub(crate) const PASSWORD_COMMAND: &str = "Your ssh config gets host keys from a command (KnownHostsCommand), which Yoke doesn't run, so it can't tell whether that Mac's key was revoked, and won't use your password there. Choose I'll set up the key myself.";

/// Why the password isn't used when the ssh config names more lists of revoked keys than ssh takes.
pub(crate) const PASSWORD_LISTS: &str = "Your ssh config names several lists of revoked keys (RevokedHostKeys) for that Mac that Yoke can't check together, so it won't use your password there. Choose I'll set up the key myself.";

/// Why the password isn't used when the Mac may offer a key Yoke didn't get to check.
pub(crate) const PASSWORD_KEYS_UNREAD: &str = "Yoke couldn't read every key that Mac offers, so it can't tell whether one was revoked, and won't send it your password. Check again, or choose I'll set up the key myself.";

/// Why no key is offered for trust when the Mac may offer another that Yoke didn't get to check.
const TRUST_KEYS_UNREAD: &str = "Yoke couldn't read every key that Mac offers, so it can't tell whether one was revoked. Check again.";

/// Why the password isn't used for a Mac whose host key only the shared list, or some other
/// source in the ssh config, vouches for: the login checks the person's own files alone.
pub(crate) const PASSWORD_NOT_OWN_KEY: &str = "Yoke uses your password only for a Mac whose key is in your own known_hosts file. That Mac's isn't there; it may be only in this Mac's shared list. Choose I'll set up the key myself.";

/// How a Mac that takes no password at all is reported; nothing ran there either.
pub(crate) const NO_PASSWORDS: &str = "That Mac doesn't take passwords over SSH";

/// How a refused password starts, so authorize knows nothing ran there.
pub(crate) const WRONG_PASSWORD: &str = "That password didn't work";

/// Prints `ADDED` when `line` is in `~/.ssh/authorized_keys` there.
fn present_script(line: &str) -> String {
    format!("grep -qxF '{line}' \"$HOME/.ssh/authorized_keys\" && echo {ADDED} || true\n")
}

/// Fails when the log can't take a line, before a step that couldn't be undone without one.
fn writable(path: &std::path::Path) -> Result<()> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    if let Some(dir) = path.parent() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }
    std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)
        .map(drop)
        .map_err(|_| refused("Yoke can't write its setup log, so it won't change that Mac."))
}

fn append_line(path: &std::path::Path, line: &str) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    if let Some(dir) = path.parent() {
        if !dir.exists() {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
    }
    let existing = std::fs::read_to_string(path).unwrap_or_default();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .open(path)?;
    let lead = if existing.is_empty() || existing.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    file.write_all(format!("{lead}{line}\n").as_bytes())?;
    Ok(())
}

/// Whether `path` still holds `line` as one of its lines.
fn holds(path: &std::path::Path, line: &str) -> bool {
    std::fs::read_to_string(path).is_ok_and(|t| t.lines().any(|l| l == line))
}

/// Rewrite `path` without the last line equal to `line` (the one Yoke appended), keeping every
/// other line and the mode. False when no such line is there.
fn remove_line(path: &std::path::Path, line: &str) -> Result<bool> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return Ok(false);
    };
    let lines: Vec<&str> = text.lines().collect();
    let Some(at) = lines.iter().rposition(|l| *l == line) else {
        return Ok(false);
    };
    let kept: String = lines
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != at)
        .map(|(_, l)| format!("{l}\n"))
        .collect();
    // Through a symlinked known_hosts to the file itself, so the link stays.
    let path = &std::fs::canonicalize(path)?;
    let tmp = path.with_extension("yoke-tmp");
    std::fs::write(&tmp, kept)?;
    if let Ok(meta) = std::fs::metadata(path) {
        std::fs::set_permissions(&tmp, meta.permissions())?;
    }
    std::fs::rename(&tmp, path)?;
    Ok(true)
}

pub mod live;

#[cfg(test)]
mod tests;
