//! The first-contact steps on this Mac: the bridge's own ssh for reaching a Mac, `ssh-keyscan`
//! and `ssh-keygen` for keys, and a password login whose askpass helper reads a named pipe.

use super::{HostKey, Link, Target};
use crate::bridge::{other_names, BridgeError, KitchenBridge, Result, WorkerReach};
use crate::exec::{self, Spec};
use crate::stop::Stop;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

const KEYSCAN: &str = "/usr/bin/ssh-keyscan";
const KEYGEN: &str = "/usr/bin/ssh-keygen";
const STEP: Duration = Duration::from_secs(30);

pub struct Live {
    pub bridge: Arc<KitchenBridge>,
    pub stop: Arc<Stop>,
}

/// This Mac's home folder, where its own SSH key lives.
fn home() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

fn unread_config(name: &str) -> BridgeError {
    failed(&format!("Yoke couldn't read what your ssh config sets for {name}, so it can't tell whether that Mac's key was revoked. Fix that part of the config, then check again."))
}

fn failed(message: &str) -> BridgeError {
    BridgeError::Refused(message.to_string())
}

/// What Yoke says when a public key sits where it would make one, with no private key beside it.
pub(super) const LEFTOVER_PUB: &str = "There's a public key at ~/.ssh/id_ed25519.pub with no private key beside it, so Yoke won't make a key there. Move that file aside, or put its private key back as ~/.ssh/id_ed25519, then try again.";

/// Held while a key is checked for and made, so two at once can't both find none and make one.
static MAKING_KEY: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// This Mac's public key from the ssh folder `dir`, made there first when it has none; true when it
/// was just made. A key file already there is never overwritten.
pub(super) fn key_in(dir: &Path) -> Result<(String, bool)> {
    let _making = MAKING_KEY.lock().unwrap_or_else(|e| e.into_inner());
    // A public half whose private key is gone can't log in, so it isn't this Mac's key.
    for name in ["id_ed25519", "id_ecdsa", "id_rsa"] {
        if !dir.join(name).exists() {
            continue;
        }
        if let Ok(public) = std::fs::read_to_string(dir.join(format!("{name}.pub"))) {
            return Ok((public.trim().to_string(), false));
        }
    }
    if dir.join("id_ed25519").exists() {
        return Err(failed("This Mac's SSH key is missing its public half (~/.ssh/id_ed25519.pub), so Yoke can't send it."));
    }
    // ssh-keygen writes both halves, so a leftover public half would be replaced.
    if dir.join("id_ed25519.pub").symlink_metadata().is_ok() {
        return Err(failed(LEFTOVER_PUB));
    }
    if !dir.exists() {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(dir)?;
    }
    let key = dir.join("id_ed25519");
    let out = run(
        KEYGEN,
        &[
            "-q".into(),
            "-t".into(),
            "ed25519".into(),
            "-N".into(),
            String::new(),
            "-C".into(),
            "yoke-worker-setup".into(),
            "-f".into(),
            key.display().to_string(),
        ],
        None,
    )?;
    if !out.success() {
        return Err(failed("Yoke couldn't make an SSH key for this Mac."));
    }
    let public = std::fs::read_to_string(dir.join("id_ed25519.pub"))?;
    Ok((public.trim().to_string(), true))
}

fn run(program: &str, args: &[String], stdin: Option<&str>) -> Result<exec::Output> {
    exec::run(Spec {
        program,
        args,
        cwd: Path::new("/"),
        path: &exec::path_for(&[program]),
        stdin,
        timeout: Duration::from_secs(15),
    })
    .map_err(|_| failed("Yoke couldn't read that Mac's SSH key."))
}

impl Link for Live {
    fn reach(&self, host: &str) -> Result<WorkerReach> {
        self.bridge
            .worker_reach(host, STEP, &|| self.stop.is_stopped())
    }

    fn target(&self, host: &str, reach: &WorkerReach) -> Result<Target> {
        let asked = |name: &str, alias: Option<&str>| {
            (name.to_string(), self.bridge.resolve_args(name, alias))
        };
        let others: Vec<_> = other_names(host, reach)
            .iter()
            .map(|n| asked(n, None))
            .collect();
        let reached = asked(&reach.address, reach.alias.as_deref());
        resolve(&self.bridge.ssh_program(), reached, &others)
    }

    fn config_for(&self, name: &str) -> Result<Target> {
        let asked = (name.to_string(), self.bridge.resolve_args(name, None));
        resolve(&self.bridge.ssh_program(), asked, &[])
    }

    fn scan(&self, host: &str, port: u16) -> Result<(Vec<HostKey>, bool)> {
        scan(&self.bridge.ssh_program(), host, port)
    }

    fn fingerprint(&self, key: &HostKey) -> Result<String> {
        let out = run(
            KEYGEN,
            &[
                "-l".into(),
                "-E".into(),
                "sha256".into(),
                "-f".into(),
                "-".into(),
            ],
            Some(&format!("{}\n", key.text())),
        )?;
        out.stdout
            .split_whitespace()
            .find(|w| w.starts_with("SHA256:"))
            .map(str::to_string)
            .ok_or_else(|| failed("Yoke couldn't read that Mac's SSH key."))
    }

    fn known(&self, name: &str, files: &[PathBuf]) -> Result<Vec<HostKey>> {
        known_in_any(files, name)
    }

    fn listed_revoked(&self, list: &Path, key: &HostKey) -> Result<bool> {
        in_revoked_list(list, key)
    }

    fn takes_lists(&self, lists: &[PathBuf]) -> Result<bool> {
        takes_lists(&self.bridge.ssh_program(), lists)
    }

    fn public_key(&self) -> Result<(String, bool)> {
        key_in(&home().join(".ssh"))
    }

    fn with_password(
        &self,
        reach: &WorkerReach,
        target: &Target,
        password: &str,
        script: &str,
    ) -> Result<String> {
        let ssh = self.bridge.ssh_program();
        login_to(&ssh, reach, target, password, script, &|| {
            self.stop.is_stopped()
        })
    }

    fn batch(&self, host: &str, script: &str) -> Result<String> {
        let out = self
            .bridge
            .worker_script(host, script, STEP, &|| self.stop.is_stopped())?;
        if out.success() {
            Ok(out.stdout)
        } else {
            Err(failed(
                "Yoke couldn't change that Mac's key list. Nothing there was changed.",
            ))
        }
    }

    fn log(&self) -> PathBuf {
        self.bridge.store().dir().join("worker-first-contact.jsonl")
    }

    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }
}

/// The keys `host` offers on `port`, and whether those are all of them that `ssh` can use. keyscan
/// asks for one key of each family, so a type it left out (a P-384 key beside a P-256 one, or a type
/// it doesn't ask for) or was too slow to read is asked for by `ssh` itself. A type that can't be
/// asked for is one unread: the keys already read still say whether one of them is revoked.
fn scan(ssh: &str, host: &str, port: u16) -> Result<(Vec<HostKey>, bool)> {
    let port = port.to_string();
    // `-vv` prints which types the Mac says it has.
    let args = [
        "-vv",
        "-T",
        "8",
        "-p",
        &port,
        "-t",
        "ed25519,ecdsa,rsa",
        "--",
        host,
    ];
    let out = run(KEYSCAN, &args.map(String::from), None)?;
    let mut keys: Vec<HostKey> = out.stdout.lines().filter_map(key_on).collect();
    let offered = offered_kinds(&out.stderr);
    let mut all_read = !offered.is_empty();
    let can = run(ssh, &["-Q".into(), "HostKeyAlgorithms".into()], None)
        .ok()
        .filter(|out| out.success());
    for kind in offered {
        if keys.iter().any(|k| k.kind == kind) {
            continue;
        }
        // A type `ssh` doesn't know can't be read here, nor be what a login checks.
        if can
            .as_ref()
            .is_some_and(|c| !c.stdout.lines().any(|k| k == kind))
        {
            continue;
        }
        match ask_for(ssh, host, &port, &kind) {
            Ok(Some(key)) => keys.push(key),
            Ok(None) => all_read = false,
            Err(e) => {
                eprintln!("yoke: reading a Mac's {kind} host key: {e}");
                all_read = false;
            }
        }
    }
    Ok((keys, all_read))
}

/// The key in a line that starts `name type key`.
fn key_on(line: &str) -> Option<HostKey> {
    let mut words = line.split_whitespace();
    let (_, kind, key) = (
        words.next().filter(|w| !w.starts_with('#'))?,
        words.next()?,
        words.next()?,
    );
    Some(HostKey {
        kind: kind.into(),
        key: key.into(),
    })
}

/// The types of key a Mac says it has, in what `ssh-keyscan -vv` prints about each connection. A
/// certificate holds a key the Mac offers plain as well.
fn offered_kinds(said: &str) -> Vec<String> {
    let mut kinds: Vec<String> = vec![];
    let mut theirs = false;
    for line in said.lines() {
        if line.contains("KEXINIT proposal") {
            theirs = line.contains("peer server");
        }
        let Some((_, list)) = line.split_once("host key algorithms: ").filter(|_| theirs) else {
            continue;
        };
        for kind in list.trim().split(',') {
            let kind = match kind {
                // The signatures an RSA key can make.
                "rsa-sha2-256" | "rsa-sha2-512" => "ssh-rsa",
                kind => kind,
            };
            let certificate = kind.ends_with("-cert") || kind.contains("-cert-v");
            if !kind.is_empty() && !certificate && !kinds.iter().any(|k| k == kind) {
                kinds.push(kind.into());
            }
        }
    }
    kinds
}

/// The key of type `kind` that `host` offers, as `ssh` itself reads it; None when it gets none.
fn ask_for(ssh: &str, host: &str, port: &str, kind: &str) -> Result<Option<HostKey>> {
    let dir = tempfile::Builder::new().prefix("yoke-scan").tempdir()?;
    let file = dir.path().join("offered");
    run(ssh, &ask_args(host, port, kind, &file)?, None)?;
    let offered = std::fs::read_to_string(&file).unwrap_or_default();
    Ok(offered.lines().filter_map(key_on).find(|k| k.kind == kind))
}

/// ssh's arguments to write the key of type `kind` that `host` offers to `file`. ssh hands the key
/// to `KnownHostsCommand`, which names no key as known, so ssh then refuses the Mac before it says
/// who is asking.
fn ask_args(host: &str, port: &str, kind: &str, file: &Path) -> Result<Vec<String>> {
    let signatures = match kind {
        "ssh-rsa" => "rsa-sha2-512,rsa-sha2-256,ssh-rsa",
        kind => kind,
    };
    let mut args: Vec<String> = vec!["-F".into(), "/dev/null".into()];
    for option in [
        format!(
            "KnownHostsCommand=/bin/sh -c 'echo \"mac $1 $2\" >> \"$0\"' {} %t %K",
            quoted(file)?
        )
        .as_str(),
        "UserKnownHostsFile=/dev/null",
        "GlobalKnownHostsFile=/dev/null",
        "StrictHostKeyChecking=yes",
        &format!("HostKeyAlgorithms={signatures}"),
        "UpdateHostKeys=no",
        "BatchMode=yes",
        "PubkeyAuthentication=no",
        "PreferredAuthentications=none",
        "ConnectTimeout=8",
        "ServerAliveInterval=15",
        "ControlMaster=no",
        "ControlPath=none",
    ] {
        args.extend(["-o".into(), option.into()]);
    }
    args.extend(["-T", "-p", port, "--", host, "exit"].map(String::from));
    Ok(args)
}

/// Where `ssh` connects for the address in `reached`, with what its config revokes for that and
/// for `others`. Each is a name for the Mac with ssh's arguments to print what the config sets.
fn resolve(
    ssh: &str,
    reached: (String, Vec<String>),
    others: &[(String, Vec<String>)],
) -> Result<Target> {
    let ask = |(name, args): &(String, Vec<String>)| {
        let mut out = run(ssh, args, None)?;
        if !out.success() && out.stderr.contains("Could not resolve host") {
            // A config that canonicalizes names fails for one that isn't on this network now. What
            // it sets for the name as written can still be read, `Match canonical` blocks too.
            let mut args = args.clone();
            let as_written = [
                "-o",
                "CanonicalizeFallbackLocal=yes",
                "-o",
                "CanonicalizePermittedCNAMEs=none",
            ];
            args.splice(1..1, as_written.map(String::from));
            out = run(ssh, &args, None)?;
        }
        let read = out.success().then(|| parse_target(&out.stdout)).flatten();
        read.ok_or_else(|| unread_config(name))
    };
    let mut target = ask(&reached)?;
    for other in others {
        target.revoke_too(ask(other)?);
    }
    Ok(target)
}

/// The password login at `target`. Every key a known_hosts file marks revoked is put in one more
/// file for it, under every name, so ssh itself refuses such a key whatever the Mac offered before.
fn login_to(
    ssh: &str,
    reach: &WorkerReach,
    target: &Target,
    password: &str,
    script: &str,
    stopped: &dyn Fn() -> bool,
) -> Result<String> {
    let dir = tempfile::Builder::new().prefix("yoke-revoked").tempdir()?;
    let revoked = dir.path().join("known_hosts");
    let lines: String = super::revocations(&target.revoking_files())
        .map_err(|file| failed(&super::cant_check(&file)))?
        .iter()
        .map(|(kind, key)| format!("@revoked * {kind} {key}\n"))
        .collect();
    std::fs::write(&revoked, lines)?;
    let args = login_args(reach, target, &revoked)?;
    password_login(ssh, &args, password, script, stopped)
}

/// ssh's arguments for the password login: the target `ssh -G` resolved, the host key checked
/// strictly against the person's own files, `revoked` and the config's lists of revoked keys, and no
/// ssh config, so nothing in one (a `ProxyCommand`, an `IdentityFile`) touches the password.
fn login_args(reach: &WorkerReach, target: &Target, revoked: &Path) -> Result<Vec<String>> {
    let mut files = target.user_files.clone();
    files.push(revoked.to_path_buf());
    let known = option("UserKnownHostsFile", &files)?;
    let mut args: Vec<String> = vec!["-F".into(), "/dev/null".into()];
    for option in [
        known.as_str(),
        "GlobalKnownHostsFile=/dev/null",
        "UpdateHostKeys=no",
        "BatchMode=no",
        "StrictHostKeyChecking=yes",
        "PubkeyAuthentication=no",
        "PreferredAuthentications=keyboard-interactive,password",
        "NumberOfPasswordPrompts=1",
        "ConnectTimeout=8",
        "ControlMaster=no",
        "ControlPath=none",
    ] {
        args.extend(["-o".into(), option.into()]);
    }
    if !target.revoked_lists.is_empty() {
        args.extend([
            "-o".into(),
            option("RevokedHostKeys", &target.revoked_lists)?,
        ]);
    }
    if let Some(alias) = reach.alias.as_ref().or(target.alias.as_ref()) {
        args.extend(["-o".into(), format!("HostKeyAlias={}", in_quotes(alias))]);
    }
    if let Some(user) = &target.user {
        args.extend(["-l".into(), user.clone()]);
    }
    args.extend([
        "-p".into(),
        target.port.to_string(),
        "-T".into(),
        "--".into(),
        target.host.clone(),
        "/bin/sh -s".into(),
    ]);
    Ok(args)
}

/// `file` as ssh reads a path in an option. ssh splits the value on spaces and expands `%` and
/// `${}` in it again, so it is quoted and escaped; `${` has no escape and is refused.
fn quoted(file: &Path) -> Result<String> {
    let path = file.display().to_string();
    if path.contains("${") {
        return Err(failed("Yoke can't check that Mac's key in a file your ssh config names. Choose I'll set up the key myself."));
    }
    Ok(in_quotes(&path).replace('%', "%%"))
}

/// `value` as one word of an ssh option.
fn in_quotes(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// The ssh option `name` with `files` as its value.
fn option(name: &str, files: &[PathBuf]) -> Result<String> {
    let paths = files
        .iter()
        .map(|f| quoted(f))
        .collect::<Result<Vec<_>>>()?;
    Ok(format!("{name}={}", paths.join(" ")))
}

/// Whether `ssh` takes all of `lists` of revoked keys for one login; an older one takes a single list.
fn takes_lists(ssh: &str, lists: &[PathBuf]) -> Result<bool> {
    if lists.len() < 2 {
        return Ok(true);
    }
    let lists = option("RevokedHostKeys", lists)?;
    let args = ["-G", "-F", "/dev/null", "-o", &lists, "--", "mac"].map(String::from);
    Ok(run(ssh, &args, None)?.success())
}

fn list_unread(list: &Path) -> BridgeError {
    failed(&format!("Your ssh config names a list of revoked keys (RevokedHostKeys) that Yoke can't read, {}, so it can't tell whether that Mac's key was revoked. Fix the list or the config, then check again.", list.display()))
}

/// Whether `list` is in the compact form `ssh-keygen -k` makes.
fn is_compact(list: &Path) -> Result<bool> {
    let bytes = std::fs::read(list).map_err(|_| list_unread(list))?;
    Ok(bytes.starts_with(b"SSHKRL\n"))
}

/// Whether ssh's list of revoked keys `list` (public keys, one a line, or the compact form
/// `ssh-keygen -k` makes) holds `host_key`. An error that says to fix the list when it can't
/// be read, since it might hold the key.
fn in_revoked_list(list: &Path, host_key: &HostKey) -> Result<bool> {
    let unread = || list_unread(list);
    let dir = tempfile::Builder::new().prefix("yoke-revoked").tempdir()?;
    let krl = if is_compact(list)? {
        list.to_path_buf()
    } else {
        let krl = dir.path().join("list");
        let args = ["-q", "-k", "-f"].map(String::from);
        let args = [&args[..], &[path_arg(&krl), path_arg(list)]].concat();
        if !run(KEYGEN, &args, None)?.success() {
            return Err(unread());
        }
        krl
    };
    let key = dir.path().join("key.pub");
    std::fs::write(&key, format!("{}\n", host_key.text()))?;
    let args = ["-Q".into(), "-f".into(), path_arg(&krl), path_arg(&key)];
    match run(KEYGEN, &args, None)?.code {
        // A certificate in a plain list revokes the key inside it, which the compact form leaves out.
        Some(0) if krl != list => {
            let of_key = fingerprints(&key)?;
            Ok(fingerprints(list)?.iter().any(|f| of_key.contains(f)))
        }
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => Err(unread()),
    }
}

/// The fingerprint of each key in `file`: for a certificate, that of the key inside it.
fn fingerprints(file: &Path) -> Result<Vec<String>> {
    let args = ["-l", "-E", "sha256", "-f"].map(String::from);
    let out = run(KEYGEN, &[&args[..], &[path_arg(file)]].concat(), None)?;
    let of_line = |l: &str| l.split(' ').nth(1).map(str::to_string);
    Ok(out.stdout.lines().filter_map(of_line).collect())
}

fn path_arg(path: &Path) -> String {
    path.display().to_string()
}

/// One password login with `args`, its askpass helper reading the password from a named pipe.
fn password_login(
    ssh: &str,
    args: &[String],
    password: &str,
    script: &str,
    stopped: &dyn Fn() -> bool,
) -> Result<String> {
    let dir = tempfile::Builder::new().prefix("yoke-askpass").tempdir()?;
    let pipe = dir.path().join("p");
    let c = std::ffi::CString::new(pipe.display().to_string())
        .map_err(|_| failed("Yoke couldn't ask for the password."))?;
    // SAFETY: `c` is a valid NUL-terminated path inside a fresh private folder.
    if unsafe { libc::mkfifo(c.as_ptr(), 0o600) } != 0 {
        return Err(failed("Yoke couldn't ask for the password."));
    }
    let helper = dir.path().join("askpass");
    std::fs::write(&helper, helper_script(&pipe))?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700))?;
    }
    let done = Arc::new(AtomicBool::new(false));
    let feeder = feed(pipe.clone(), answer(password), Arc::clone(&done));
    let result = login(ssh, args, &helper, script, stopped);
    done.store(true, Ordering::SeqCst);
    let _ = feeder.join();
    match result? {
        out if out.success() => Ok(out.stdout),
        out if out.stdout.is_empty() && refusal(&out.stderr) == Some(false) => {
            Err(failed(&format!(
                "{}. Choose I'll set up the key myself.",
                super::NO_PASSWORDS
            )))
        }
        // A refused password, with nothing from the script, which prints only once it appended.
        out if out.stdout.is_empty() && refusal(&out.stderr) == Some(true) => Err(failed(&format!("{}{}", super::WRONG_PASSWORD, " for your account on that Mac. If your account name is different there, type its address as name@address."))),
        // After the refusals: those come only once ssh took the host key, and that Mac's banner,
        // which ssh prints too, could hold these words.
        out if out.stdout.is_empty() && crate::bridge::host_key_revoked(&out.stderr) => {
            Err(failed(super::PASSWORD_REVOKED))
        }
        _ => Err(failed("Yoke couldn't add this Mac's key on that Mac.")),
    }
}

fn known_in_any(files: &[PathBuf], name: &str) -> Result<Vec<HostKey>> {
    let mut keys = vec![];
    for file in files {
        keys.extend(known_in(file, name)?);
    }
    Ok(keys)
}

/// The paths in one `ssh -G` known_hosts value. ssh prints them absolute, space-separated and
/// unquoted, so a word that doesn't start with `/` continues the path before it (a home folder
/// such as `/Users/Jane Doe`). None when the list can't be read that way.
fn known_files(value: &str) -> Option<Vec<PathBuf>> {
    if value.is_empty() || value == "none" {
        return Some(vec![]);
    }
    let mut paths: Vec<String> = vec![];
    // An empty word is a second space in a row, part of the path before it.
    for word in value.split(' ') {
        match paths.last_mut() {
            Some(path) if !word.starts_with('/') => {
                path.push(' ');
                path.push_str(word);
            }
            _ if word.starts_with('/') => paths.push(word.to_string()),
            _ => return None,
        }
    }
    Some(paths.into_iter().map(PathBuf::from).collect())
}

/// Every file that exists among the ways to read the paths in one `ssh -G` value: ssh doesn't quote
/// a path with a space in it, nor make a shared file's `~` or relative path absolute, so where one
/// path ends can't be told. A relative one is read from `/`, where Yoke runs ssh.
fn readings(value: &str) -> Vec<PathBuf> {
    let words: Vec<&str> = value.split(' ').collect();
    let mut found = vec![];
    for first in 0..words.len() {
        for last in first..words.len() {
            let path = Path::new("/").join(words[first..=last].join(" "));
            let there = match std::fs::metadata(&path) {
                Ok(m) => !m.is_dir(),
                // Words too long together to be a path are several paths.
                Err(e) => {
                    !matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
                        && e.raw_os_error() != Some(libc::ENAMETOOLONG)
                }
            };
            if there && !found.contains(&path) {
                found.push(path);
            }
        }
    }
    found
}

/// The config's lists of revoked keys in one `ssh -G` value: every reading that exists and, unless
/// those can account for the whole value, each path that doesn't, since ssh refuses every Mac
/// while a list is missing.
fn revoked_lists(value: &str) -> Vec<PathBuf> {
    if value.is_empty() || value == "none" {
        return vec![];
    }
    let mut lists = readings(value);
    let words: Vec<&str> = value.split(' ').collect();
    // Whether the words before each place can all be paths that exist.
    let mut read_to = vec![false; words.len() + 1];
    read_to[0] = true;
    for first in 0..words.len() {
        for last in first..words.len() {
            let path = Path::new("/").join(words[first..=last].join(" "));
            read_to[last + 1] |= read_to[first] && lists.contains(&path);
        }
    }
    if !read_to[words.len()] {
        for list in known_files(value).unwrap_or_else(|| vec![value.into()]) {
            if !lists.contains(&list) {
                lists.push(list);
            }
        }
    }
    lists
}

/// The keys `file` holds for `name`, hashed or plain, as ssh itself looks them up.
fn known_in(file: &Path, name: &str) -> Result<Vec<HostKey>> {
    if !file.exists() {
        return Ok(vec![]);
    }
    let out = run(
        KEYGEN,
        &[
            "-F".into(),
            name.into(),
            "-f".into(),
            file.display().to_string(),
        ],
        None,
    )?;
    if !out.success() {
        return Ok(vec![]);
    }
    let mut keys = vec![];
    for line in super::lines(&out.stdout) {
        let Some(line) = super::known_line(line) else {
            continue;
        };
        keys.push(HostKey {
            kind: line.kind.into(),
            key: line.key,
        });
    }
    Ok(keys)
}

/// The askpass helper: prints the first line it reads from `pipe`. The feeder may write the
/// password more than once while the helper holds the pipe open; only one copy is the answer.
fn helper_script(pipe: &Path) -> String {
    format!(
        "#!/bin/sh\nIFS= read -r p < '{}'\nprintf '%s\\n' \"$p\"\n",
        pipe.display()
    )
}

/// User, host name, port, host key alias and known_hosts files from `ssh -G` output, which prints
/// those paths with `~` already expanded.
fn parse_target(config: &str) -> Option<Target> {
    // As printed: a path can end in a space.
    let printed = |key: &str| {
        config.lines().find_map(|l| {
            let (k, v) = l.split_once(' ')?;
            (k == key).then_some(v)
        })
    };
    let value = |key: &str| printed(key).map(|v| v.trim().to_string());
    let files = |key: &str| known_files(printed(key).unwrap_or_default());
    let user_files = files("userknownhostsfile")?;
    let global_files = files("globalknownhostsfile")?;
    let host = value("hostname").filter(|h| !h.is_empty() && !h.starts_with('-'))?;
    Some(Target {
        user: value("user").filter(|u| !u.is_empty()),
        host,
        port: value("port").and_then(|p| p.parse().ok()).unwrap_or(22),
        alias: value("hostkeyalias").filter(|a| a != "none"),
        proxied: ["proxyjump", "proxycommand"]
            .iter()
            .any(|k| value(k).is_some_and(|v| v != "none")),
        known_hosts_command: value("knownhostscommand").is_some_and(|v| v != "none"),
        revoking_too: ["userknownhostsfile", "globalknownhostsfile"]
            .iter()
            .flat_map(|key| readings(printed(key).unwrap_or_default()))
            .filter(|f| !user_files.contains(f) && !global_files.contains(f))
            .collect(),
        user_files,
        global_files,
        revoked_lists: revoked_lists(printed("revokedhostkeys").unwrap_or_default()),
        given: vec![],
    })
}

/// ssh's own authentication refusal, from the methods it lists in `Permission denied (…)`:
/// `Some(true)` when a password was among them, `Some(false)` when the Mac takes none.
fn refusal(stderr: &str) -> Option<bool> {
    let methods = stderr
        .lines()
        .rev()
        .find_map(|l| l.split("Permission denied (").nth(1))?
        .split(')')
        .next()?;
    Some(
        methods
            .split(',')
            .any(|m| matches!(m.trim(), "password" | "keyboard-interactive")),
    )
}

/// What the helper reads: the password and a newline, in a buffer wiped when it is dropped.
fn answer(password: &str) -> Zeroizing<Vec<u8>> {
    let mut bytes = Zeroizing::new(Vec::with_capacity(password.len() + 1));
    bytes.extend_from_slice(password.as_bytes());
    bytes.push(b'\n');
    bytes
}

/// Hand `answer` to each reader of `pipe` until `done`; nothing is written to a file.
fn feed(
    pipe: PathBuf,
    answer: Zeroizing<Vec<u8>>,
    done: Arc<AtomicBool>,
) -> std::thread::JoinHandle<()> {
    // one-shot: serves the askpass pipe for the one login below, which sets `done` when it ends.
    std::thread::spawn(move || {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        while !done.load(Ordering::SeqCst) {
            // Opening a pipe to write without blocking fails until a reader has it open.
            match std::fs::OpenOptions::new()
                .write(true)
                .custom_flags(libc::O_NONBLOCK)
                .open(&pipe)
            {
                Ok(mut f) => {
                    let _ = f.write_all(&answer);
                    // The helper may hold the pipe open a while after its one read.
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    })
}

/// One ssh login asking its password through `helper`, killed on Stop or after `STEP`.
fn login(
    ssh: &str,
    args: &[String],
    helper: &Path,
    script: &str,
    stopped: &dyn Fn() -> bool,
) -> Result<exec::Output> {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let mut child = Command::new(ssh)
        .args(args)
        .current_dir("/")
        .env_clear()
        .envs(exec::child_env(&exec::path_for(&[ssh])))
        .env("SSH_ASKPASS", helper)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .env("DISPLAY", ":0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| failed("Yoke couldn't start ssh."))?;
    if let Some(mut input) = child.stdin.take() {
        let _ = input.write_all(script.as_bytes());
    }
    let started = Instant::now();
    loop {
        if child.try_wait()?.is_some() {
            break;
        }
        if stopped() || started.elapsed() > STEP {
            let _ = child.kill();
            let _ = child.wait();
            return Err(failed(if stopped() {
                "Stopped."
            } else {
                "That Mac didn't answer in time."
            }));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let out = child.wait_with_output()?;
    Ok(exec::Output {
        code: out.status.code(),
        stdout: String::from_utf8_lossy(&out.stdout).into(),
        stderr: String::from_utf8_lossy(&out.stderr).into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_leftover_public_key_with_no_private_key_is_never_overwritten() {
        let home = tempfile::tempdir().unwrap();
        let ssh = home.path().join(".ssh");
        std::fs::create_dir(&ssh).unwrap();
        let pub_file = ssh.join("id_ed25519.pub");
        let before = b"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl old\n";
        std::fs::write(&pub_file, before).unwrap();
        let e = key_in(&ssh).unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if m == LEFTOVER_PUB),
            "{e:?}"
        );
        assert_eq!(
            std::fs::read(&pub_file).unwrap(),
            before,
            "the file is untouched"
        );
        assert!(
            !ssh.join("id_ed25519").exists(),
            "no private key was made beside it"
        );
    }

    #[test]
    fn a_saved_key_is_found_hashed_plain_or_on_another_port() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("known_hosts");
        let key =
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
        std::fs::write(
            &file,
            format!("plain.local {key}\n[odd.local]:2222 {key}\nhashed.local {key}\n"),
        )
        .unwrap();
        let hashed = std::process::Command::new(KEYGEN)
            .args(["-H", "-F", "hashed.local", "-f"])
            .arg(&file)
            .output()
            .unwrap();
        assert!(hashed.status.success());
        let hashed = String::from_utf8(hashed.stdout).unwrap();
        let line = hashed
            .lines()
            .find(|l| l.starts_with("|1|"))
            .unwrap()
            .to_string();
        std::fs::write(
            &file,
            format!("plain.local {key}\n[odd.local]:2222 {key}\n{line}\n"),
        )
        .unwrap();
        let found = |name: &str| !known_in(&file, name).unwrap().is_empty();
        assert!(found("plain.local"));
        assert!(found("[odd.local]:2222"));
        assert!(!found("odd.local"), "port 22 is another entry");
        assert!(found("hashed.local"));
        // The name a Mac was typed by keeps its capitals; ssh looks its key up without them.
        let target = Target {
            user: None,
            host: "10.0.0.7".into(),
            port: 22,
            alias: None,
            proxied: false,
            user_files: vec![file.clone()],
            global_files: vec![],
            ..Target::default()
        };
        let name = super::super::known_name(&at(Some("Hashed.local")), &target);
        assert!(found(&name), "{name} is hashed here");
        assert!(!found("other.local"));
        assert!(known_in(&dir.path().join("none"), "plain.local")
            .unwrap()
            .is_empty());
        let files = [dir.path().join("missing"), file.clone()];
        assert!(
            !known_in_any(&files, "plain.local").unwrap().is_empty(),
            "a missing first file is skipped"
        );
        assert!(known_in_any(&files, "other.local").unwrap().is_empty());
    }

    #[test]
    fn the_askpass_helper_hands_ssh_the_password_through_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path().join("ssh");
        std::fs::write(
            &ssh,
            "#!/bin/sh\ncat >/dev/null\nprintf 'got=%s\\n' \"$(\"$SSH_ASKPASS\")\"\n",
        )
        .unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let pipe = dir.path().join("p");
        let c = std::ffi::CString::new(pipe.display().to_string()).unwrap();
        // SAFETY: a valid path in a fresh temp folder.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let helper = dir.path().join("askpass");
        std::fs::write(&helper, helper_script(&pipe)).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let done = Arc::new(AtomicBool::new(false));
        let feeder = feed(pipe.clone(), answer("s3cret pass"), Arc::clone(&done));
        let out = login(ssh.to_str().unwrap(), &[], &helper, "true\n", &|| false).unwrap();
        done.store(true, Ordering::SeqCst);
        feeder.join().unwrap();
        assert_eq!(out.stdout, "got=s3cret pass\n");
    }

    #[test]
    fn the_helper_answers_one_copy_of_the_password_when_the_pipe_holds_two() {
        let dir = tempfile::tempdir().unwrap();
        let pipe = dir.path().join("p");
        let c = std::ffi::CString::new(pipe.display().to_string()).unwrap();
        // SAFETY: a valid path in a fresh temp folder.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o600) }, 0);
        let helper = dir.path().join("askpass");
        std::fs::write(&helper, helper_script(&pipe)).unwrap();
        let writer = {
            let pipe = pipe.clone();
            // one-shot: writes two copies at once, as the feeder can under load.
            std::thread::spawn(move || {
                use std::io::Write;
                let _ = std::fs::OpenOptions::new()
                    .write(true)
                    .open(&pipe)
                    .and_then(|mut f| f.write_all(b"a b\\c \na b\\c \n"));
            })
        };
        let out = std::process::Command::new("/bin/sh")
            .arg(&helper)
            .output()
            .unwrap();
        writer.join().unwrap();
        assert_eq!(String::from_utf8(out.stdout).unwrap(), "a b\\c \n");
    }

    fn at(alias: Option<&str>) -> WorkerReach {
        WorkerReach {
            step: crate::bridge::ReachStep::Login,
            revoked: false,
            address: "studio".into(),
            alias: alias.map(str::to_string),
        }
    }

    /// A stand-in ssh that prints what the real one makes of its arguments (`ssh -G`, which
    /// connects nowhere). The real one finds `~/.ssh/config` from the account, not `$HOME`, so
    /// this reads `home`'s in its place whenever the arguments name no config.
    fn resolving_ssh(home: &Path) -> String {
        use std::os::unix::fs::PermissionsExt;
        let ssh = home.join("ssh");
        std::fs::write(
            &ssh,
            format!(
                "#!/bin/sh\n[ \"$(\"$SSH_ASKPASS\")\" = 'fake pass' ] || exit 9\nfor a; do [ \"$a\" = -F ] && exec /usr/bin/ssh -G \"$@\"; done\nexec /usr/bin/ssh -F '{}' -G \"$@\"\n",
                home.join(".ssh/config").display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
        ssh.display().to_string()
    }

    #[test]
    fn the_password_login_takes_nothing_else_from_the_ssh_config() {
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir(home.path().join(".ssh")).unwrap();
        std::fs::write(
            home.path().join(".ssh/config"),
            "Host *\n ProxyCommand /usr/bin/false\n IdentityFile /tmp/planted\n User mallory\n",
        )
        .unwrap();
        let ssh = resolving_ssh(home.path());
        let target = Target {
            user: Some("ana".into()),
            host: "10.0.0.7".into(),
            port: 2222,
            alias: Some("my \"studio\" 50%".into()),
            proxied: false,
            user_files: vec![
                home.path().join("Jane Doe/50% \"kh\""),
                home.path().join("kh2"),
            ],
            global_files: vec!["/etc/ssh/ssh_known_hosts".into()],
            revoked_lists: vec![home.path().join("Jane Doe/50% revoked")],
            ..Target::default()
        };
        let args = login_args(&at(None), &target, &home.path().join("rev")).unwrap();
        assert_eq!(args[..2], ["-F", "/dev/null"]);
        assert!(args.contains(&"GlobalKnownHostsFile=/dev/null".to_string()));
        let seen = password_login(&ssh, &args, "fake pass", "true\n", &|| false).unwrap();
        let has = |line: &str| assert!(seen.lines().any(|l| l == line), "no `{line}` in {seen}");
        has("user ana");
        has("hostname 10.0.0.7");
        has("port 2222");
        has("hostkeyalias my \"studio\" 50%");
        has("stricthostkeychecking true");
        has("globalknownhostsfile /dev/null");
        has(&format!(
            "userknownhostsfile {0}/Jane Doe/50% \"kh\" {0}/kh2 {0}/rev",
            home.path().display()
        ));
        has(&format!(
            "revokedhostkeys {}/Jane Doe/50% revoked",
            home.path().display()
        ));
        assert!(
            !seen.lines().any(|l| l.starts_with("proxycommand ")),
            "{seen}"
        );
        assert!(!seen.contains("planted"), "{seen}");
    }

    #[test]
    fn the_login_checks_the_alias_yoke_reached_the_mac_by_first() {
        let mut target = parse_target("user ana\nhostname m\nhostkeyalias config\n").unwrap();
        target.user_files = vec!["/u/kh".into()];
        let args = login_args(&at(Some("reached")), &target, Path::new("/r")).unwrap();
        assert!(args.contains(&"HostKeyAlias=\"reached\"".to_string()));
        assert!(!args.iter().any(|a| a.contains("config")), "{args:?}");
        assert_eq!(target.user.as_deref(), Some("ana"));
    }

    #[test]
    fn known_hosts_paths_reach_ssh_as_they_are() {
        assert_eq!(
            option(
                "UserKnownHostsFile",
                &["/Users/Jane Doe/kh".into(), "/a/50%\"x\\y".into()]
            )
            .unwrap(),
            r#"UserKnownHostsFile="/Users/Jane Doe/kh" "/a/50%%\"x\\y""#
        );
        assert!(option("UserKnownHostsFile", &["/a/${HOME}/kh".into()]).is_err());
    }

    #[test]
    fn only_the_methods_ssh_lists_decide_whether_a_password_was_refused() {
        assert_eq!(
            refusal(
                "ana@mini.local: Permission denied (publickey,password,keyboard-interactive).\n"
            ),
            Some(true)
        );
        assert_eq!(
            refusal("ana@password-vault.local: Permission denied (publickey).\n"),
            Some(false)
        );
        assert_eq!(
            refusal("Enter your password at the banner\nana@m: Permission denied (publickey).\n"),
            Some(false)
        );
        assert_eq!(
            refusal("ssh: connect to host m port 22: Connection refused\n"),
            None
        );
    }

    #[test]
    fn ssh_config_decides_the_host_port_and_alias_keyscan_reads() {
        let t =
            parse_target("user ana\nhostname 10.0.0.7\nport 2222\nhostkeyalias none\n").unwrap();
        assert_eq!((t.host.as_str(), t.port, t.alias), ("10.0.0.7", 2222, None));
        let t = parse_target("hostname mini.local\nport 22\nhostkeyalias studio\n").unwrap();
        assert_eq!(t.alias.as_deref(), Some("studio"));
        assert_eq!(parse_target("hostname -oProxyCommand=x\n"), None);
        let t = parse_target("hostname mini.local\n").unwrap();
        assert_eq!((t.port, t.alias, t.proxied), (22, None, false));
        let t = parse_target(
            "hostname m\nuserknownhostsfile /u/a /u/b\nglobalknownhostsfile /etc/ssh/k\n",
        )
        .unwrap();
        assert_eq!(t.user_files, [PathBuf::from("/u/a"), PathBuf::from("/u/b")]);
        assert_eq!(t.global_files, [PathBuf::from("/etc/ssh/k")]);
        let t = parse_target("hostname m\nuserknownhostsfile /Users/Jane Doe/.ssh/known_hosts /Users/Jane Doe/.ssh/known_hosts2\n").unwrap();
        assert_eq!(
            t.user_files,
            [
                PathBuf::from("/Users/Jane Doe/.ssh/known_hosts"),
                PathBuf::from("/Users/Jane Doe/.ssh/known_hosts2")
            ]
        );
        let t = parse_target("hostname m\nglobalknownhostsfile /a/two  spaces/kh /b\n").unwrap();
        assert_eq!(
            t.global_files,
            [PathBuf::from("/a/two  spaces/kh"), PathBuf::from("/b")]
        );
        assert_eq!(
            parse_target("hostname m\nuserknownhostsfile hosts\n"),
            None,
            "a relative path is unreadable"
        );
        assert!(parse_target("hostname m\nuserknownhostsfile none\n")
            .unwrap()
            .user_files
            .is_empty());
        assert!(
            parse_target("hostname mini.local\nproxyjump gate\n")
                .unwrap()
                .proxied
        );
        assert!(
            !parse_target("hostname mini.local\nproxycommand none\n")
                .unwrap()
                .proxied
        );
    }

    /// Where the real ssh would connect with `config`, asked as Yoke asks it.
    fn resolved(config: &str, address: &str, others: &[&str], alias: Option<&str>) -> Target {
        try_resolve(config, address, others, alias).unwrap()
    }

    fn try_resolve(
        config: &str,
        address: &str,
        others: &[&str],
        alias: Option<&str>,
    ) -> Result<Target> {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("config");
        std::fs::write(&file, config).unwrap();
        let asked = |name: &str, alias: Option<&str>| {
            let mut args = crate::bridge::resolve_args(dir.path(), name, alias);
            args.splice(1..1, ["-F".to_string(), path_arg(&file)]);
            (name.to_string(), args)
        };
        let others: Vec<_> = others.iter().map(|n| asked(n, None)).collect();
        resolve("/usr/bin/ssh", asked(address, alias), &others)
    }

    #[test]
    fn the_host_and_alias_the_config_gives_another_name_are_kept() {
        let config = "Host typed\n HostName desk.lan\n HostKeyAlias vault\n";
        let t = resolved(config, "mini.local", &["typed"], None);
        assert_eq!((t.host.as_str(), &t.alias), ("mini.local", &None));
        assert_eq!(t.given, ["desk.lan", "vault"]);
    }

    #[test]
    fn the_config_is_asked_what_yokes_own_connection_asks_it() {
        let config = "UserKnownHostsFile /u/kh /u/by-key/%k\nMatch sessiontype exec\n RevokedHostKeys /u/list\nMatch command /bin/sh*\n GlobalKnownHostsFile /g/kh\n";
        let t = resolved(config, "ana@mini.local", &[], Some("mini"));
        assert_eq!(
            t.user_files,
            [PathBuf::from("/u/kh"), "/u/by-key/mini".into()]
        );
        assert_eq!(t.global_files, [PathBuf::from("/g/kh")]);
        assert_eq!(t.revoked_lists, [PathBuf::from("/u/list")]);
        assert_eq!(t.user.as_deref(), Some("ana"));
        let jump = "Match sessiontype exec\n ProxyJump gate\n";
        assert!(resolved(jump, "mini.local", &[], None).proxied);
    }

    #[test]
    fn what_the_config_revokes_for_the_macs_other_names_counts() {
        let config = "Host mini\n RevokedHostKeys /u/mini-list\n UserKnownHostsFile /u/kh /u/mini-kh\n Port 2222\nHost *\n RevokedHostKeys /u/list\n UserKnownHostsFile /u/kh\n GlobalKnownHostsFile none\n";
        let t = resolved(config, "mini.local", &["mini"], Some("mini"));
        assert_eq!(t.user_files, [PathBuf::from("/u/kh")]);
        assert_eq!(t.revoking_too, [PathBuf::from("/u/mini-kh")]);
        assert_eq!(
            t.revoked_lists,
            [PathBuf::from("/u/list"), "/u/mini-list".into()]
        );
        assert_eq!((t.host.as_str(), t.port), ("mini.local", 22));
        let other = resolved(config, "other.local", &[], None);
        assert_eq!(other.revoked_lists, [PathBuf::from("/u/list")]);
        assert!(other.revoking_too.is_empty());
    }

    #[test]
    fn a_known_hosts_command_for_any_name_asked_about_is_seen() {
        let config =
            "Host mini\n KnownHostsCommand /bin/cat /u/kh\nHost studio\n KnownHostsCommand none\n";
        let seen = |typed: &str| resolved(config, "mini.local", &[typed], None).known_hosts_command;
        assert!(seen("mini"));
        assert!(!seen("studio"));
        assert!(resolved(config, "mini", &[], None).known_hosts_command);
    }

    #[test]
    fn paths_named_by_the_configs_own_alias_count_when_yoke_has_one_too() {
        let config = "Host work\n HostKeyAlias studio\nHost *\n UserKnownHostsFile /u/kh/%k\n RevokedHostKeys /u/lists/%k\n";
        let t = resolved(config, "work", &["work"], Some("mini"));
        assert_eq!(t.user_files, [PathBuf::from("/u/kh/mini")]);
        assert_eq!(t.revoking_too, [PathBuf::from("/u/kh/studio")]);
        assert_eq!(
            t.revoked_lists,
            ["/u/lists/mini", "/u/lists/studio"].map(PathBuf::from)
        );
    }

    #[test]
    fn a_setting_ssh_cant_read_for_another_of_the_macs_names_stops_the_look() {
        for list in ["~/.ssh/${YOKE_NOT_SET}", "/u/%Q"] {
            let config = format!("Host mini\n RevokedHostKeys {list}\n");
            let look = |typed: &str| try_resolve(&config, "mini.local", &[typed], None);
            let e = look("mini").err().unwrap();
            assert!(
                e.to_string().contains("your ssh config sets for mini, so"),
                "{e}"
            );
            assert!(look("other").is_ok());
        }
    }

    #[test]
    fn a_name_that_doesnt_resolve_here_still_has_its_settings_read() {
        for block in ["Host mini", "Match canonical originalhost mini"] {
            let config = format!("CanonicalizeHostname yes\nCanonicalDomains nowhere.invalid\nCanonicalizeFallbackLocal no\nCanonicalizePermittedCNAMEs *.invalid:*.invalid\n{block}\n RevokedHostKeys /u/list\n");
            let t = resolved(&config, "127.0.0.1", &["mini"], None);
            assert_eq!(t.revoked_lists, [PathBuf::from("/u/list")], "{block}");
        }
    }

    /// Whether the ssh here takes two lists of revoked keys, as macOS 13's may not.
    fn several_lists_work() -> bool {
        let args = [
            "-G",
            "-F",
            "/dev/null",
            "-o",
            "RevokedHostKeys=/a /b",
            "mac",
        ];
        run("/usr/bin/ssh", &args.map(String::from), None)
            .unwrap()
            .success()
    }

    #[test]
    fn a_shared_file_counts_whatever_ssh_prints_beside_it() {
        let dir = tempfile::tempdir().unwrap();
        let shared = dir.path().join("shared");
        std::fs::write(&shared, "").unwrap();
        for beside in [
            "~/yoke-none",
            "yoke-none",
            "${HOME}/yoke-none",
            "\"/yoke none\"",
        ] {
            for value in [
                format!("{} {beside}", shared.display()),
                format!("{beside} {}", shared.display()),
            ] {
                // One that starts with a relative path can't be read at all, so nothing goes on.
                let config = format!("GlobalKnownHostsFile {value}\n");
                if value.starts_with(['/', '"']) {
                    let t = resolved(&config, "mini.local", &[], None);
                    assert!(t.revoking_files().contains(&shared), "{value}");
                }
            }
        }
    }

    #[test]
    fn each_list_of_revoked_keys_on_a_line_counts() {
        let dir = tempfile::tempdir().unwrap();
        let (one, two) = (dir.path().join("one"), dir.path().join("my list"));
        std::fs::write(&two, "").unwrap();
        let config = format!("RevokedHostKeys {} \"{}\"\n", one.display(), two.display());
        if !several_lists_work() {
            assert!(try_resolve(&config, "mini.local", &[], None).is_err());
            return;
        }
        let lists = || resolved(&config, "mini.local", &[], None).revoked_lists;
        assert_eq!(
            lists(),
            [two.clone(), one.clone()],
            "a missing one is still named"
        );
        std::fs::write(&one, "").unwrap();
        assert_eq!(lists(), [one, two]);
        // A missing list whose name starts another's.
        let (lst, lst2) = (dir.path().join("lst"), dir.path().join("lst 2"));
        std::fs::write(&lst2, "").unwrap();
        let config = format!("RevokedHostKeys {} \"{}\"\n", lst.display(), lst2.display());
        let t = resolved(&config, "mini.local", &[], None);
        assert_eq!(t.revoked_lists, [lst2, lst]);
    }

    #[test]
    fn a_live_look_asks_the_config_about_the_macs_other_names_too() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = |n: &str| dir.path().join(n);
        std::fs::write(
            path("config"),
            "Host mini\n RevokedHostKeys /u/mini-list/%k\n HostKeyAlias desk\nHost studio\n RevokedHostKeys /u/studio-list\nHost *\n RevokedHostKeys /u/all/%k\n",
        )
        .unwrap();
        let script = format!(
            "#!/bin/sh\nexec /usr/bin/ssh -F '{}' \"$@\"\n",
            path("config").display()
        );
        std::fs::write(path("ssh"), script).unwrap();
        std::fs::set_permissions(path("ssh"), std::fs::Permissions::from_mode(0o700)).unwrap();
        let tool = Some(path_arg(&path("ssh")));
        let config = crate::store::Config {
            tools: crate::store::ToolPaths {
                kitchen: tool.clone(),
                bd: tool.clone(),
                plow: tool.clone(),
                ssh: tool,
            },
            ..Default::default()
        };
        let store = crate::store::Store::new(path("support"));
        let live = Live {
            bridge: Arc::new(KitchenBridge::with_config(store, config, path("control"))),
            stop: Arc::new(Stop::load(dir.path())),
        };
        let reach = WorkerReach {
            address: "mini.local".into(),
            ..at(Some("studio"))
        };
        assert_eq!(
            live.target("mini", &reach).unwrap().revoked_lists,
            ["/u/all/studio", "/u/mini-list/desk", "/u/studio-list"].map(PathBuf::from)
        );
        assert_eq!(
            live.config_for("studio").unwrap().revoked_lists,
            [PathBuf::from("/u/studio-list")]
        );
    }

    #[test]
    fn many_long_known_hosts_paths_are_read_as_several() {
        let dir = tempfile::tempdir().unwrap();
        let long = |n: usize| dir.path().join(format!("{n}{}", "x".repeat(200)));
        let files: Vec<PathBuf> = (0..12).map(long).collect();
        for file in &files {
            std::fs::write(file, "").unwrap();
        }
        let paths: Vec<String> = files.iter().map(|f| path_arg(f)).collect();
        let config = format!("GlobalKnownHostsFile {}\n", paths.join(" "));
        let t = resolved(&config, "mini.local", &[], None);
        assert_eq!(t.global_files, files);
        assert!(t.revoking_too.is_empty(), "{:?}", t.revoking_too);
    }

    #[test]
    fn a_known_hosts_path_with_a_space_before_a_slash_or_at_its_end_is_still_read() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("a ")).unwrap();
        let odd = dir.path().join("a /kh");
        let ends = dir.path().join("kh ");
        for file in [&odd, &ends] {
            std::fs::write(file, "").unwrap();
        }
        let config = format!(
            "UserKnownHostsFile \"{}\"\nGlobalKnownHostsFile \"{}\"\n",
            odd.display(),
            ends.display()
        );
        let t = resolved(&config, "mini.local", &[], None);
        assert_eq!(t.revoking_too, [odd]);
        assert_eq!(t.global_files, [ends]);
    }

    #[test]
    fn a_certificate_in_a_plain_list_revokes_the_key_inside_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = |n: &str| path_arg(&dir.path().join(n));
        let [bad, good, _ca] = ["bad", "good", "ca"].map(|n| new_key(dir.path(), n));
        let args = [
            "-q",
            "-s",
            &path("ca"),
            "-I",
            "mini",
            "-h",
            &path("bad.pub"),
        ]
        .map(String::from);
        assert!(run(KEYGEN, &args, None).unwrap().success());
        let list = dir.path().join("bad-cert.pub");
        assert!(in_revoked_list(&list, &as_key(&bad)).unwrap());
        assert!(!in_revoked_list(&list, &as_key(&good)).unwrap());
    }

    #[test]
    fn ssh_says_whether_it_takes_several_lists() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("ssh");
        std::fs::write(&old, "#!/bin/sh\nexit 255\n").unwrap();
        std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o700)).unwrap();
        let two = ["/a b/%l".into(), "/c".into()];
        assert!(!takes_lists(&path_arg(&old), &two).unwrap());
        assert!(
            takes_lists(&path_arg(&old), &two[..1]).unwrap(),
            "nothing to ask"
        );
        let here = takes_lists("/usr/bin/ssh", &two).unwrap();
        assert_eq!(here, several_lists_work());
    }

    fn as_key(text: &str) -> HostKey {
        key_on(&format!("m {text}")).unwrap()
    }

    fn new_key(dir: &Path, name: &str) -> String {
        let args = ["-q", "-t", "ed25519", "-N", "", "-C", "x", "-f"].map(String::from);
        let args = [&args[..], &[path_arg(&dir.join(name))]].concat();
        assert!(run(KEYGEN, &args, None).unwrap().success());
        let public = std::fs::read_to_string(dir.join(format!("{name}.pub"))).unwrap();
        public.trim_end().trim_end_matches(" x").to_string()
    }

    #[test]
    fn the_configs_list_of_revoked_keys_is_read_in_both_its_forms() {
        let dir = tempfile::tempdir().unwrap();
        let (bad, good) = (new_key(dir.path(), "bad"), new_key(dir.path(), "good"));
        let plain = dir.path().join("plain list");
        std::fs::write(&plain, format!("# taken out\n{bad} old mini\n")).unwrap();
        let compact = dir.path().join("compact");
        let args = ["-q", "-k", "-f"].map(String::from);
        let args = [&args[..], &[path_arg(&compact), path_arg(&plain)]].concat();
        assert!(run(KEYGEN, &args, None).unwrap().success());
        for list in [&plain, &compact] {
            assert!(in_revoked_list(list, &as_key(&bad)).unwrap());
            assert!(!in_revoked_list(list, &as_key(&good)).unwrap());
        }
        std::fs::write(dir.path().join("junk"), "not a key\n").unwrap();
        for unread in ["junk", "missing"] {
            let e = in_revoked_list(&dir.path().join(unread), &as_key(&good)).unwrap_err();
            assert!(
                matches!(e, BridgeError::Refused(ref m) if m.contains("RevokedHostKeys")),
                "{unread}: {e:?}"
            );
        }
    }

    #[test]
    fn a_banner_that_talks_of_revoked_keys_doesnt_hide_a_wrong_password() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path().join("ssh");
        let banner = "WARNING: REVOKED HOST KEY DETECTED! Host key verification failed.";
        let said = |end: &str| {
            let script =
                format!("#!/bin/sh\ncat >/dev/null\ncat >&2 <<'E'\n{banner}\n{end}\nE\nexit 255\n");
            std::fs::write(&ssh, script).unwrap();
            std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
            let ssh = ssh.display().to_string();
            match password_login(&ssh, &[], "fake pass", "true\n", &|| false) {
                Err(BridgeError::Refused(m)) => m,
                got => panic!("{got:?}"),
            }
        };
        let wrong = said("ana@m: Permission denied (publickey,password).");
        assert!(wrong.starts_with(super::super::WRONG_PASSWORD), "{wrong}");
        assert_eq!(said(""), super::super::PASSWORD_REVOKED);
    }

    #[test]
    fn no_login_starts_while_a_known_hosts_file_cant_be_read() {
        let dir = tempfile::tempdir().unwrap();
        // A folder where a file is expected can't be read as one.
        let mut target = parse_target("hostname mini.local\n").unwrap();
        target.global_files = vec![dir.path().to_path_buf()];
        let e = login_to(
            "/no/ssh",
            &at(None),
            &target,
            "fake pass",
            "true\n",
            &|| false,
        )
        .unwrap_err();
        assert!(
            matches!(e, BridgeError::Refused(ref m) if *m == super::super::cant_check(dir.path()) && m.contains("it's a folder")),
            "{e:?}"
        );
    }

    /// The real ssh against a throwaway sshd on this Mac, reached over a pipe, never the network.
    /// The sshd takes no password, so a login that gets past the host key ends in `NO_PASSWORDS`.
    #[test]
    fn ssh_itself_refuses_the_password_login_to_a_key_revoked_under_any_name() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = |name: &str| dir.path().join(name);
        let (host, other) = (new_key(dir.path(), "host"), new_key(dir.path(), "other"));
        let options = "UsePAM no\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n";
        let config = format!("HostKey \"{}\"\n{options}", path("host").display());
        std::fs::write(path("sshd_config"), config).unwrap();
        let ssh = path("ssh");
        std::fs::write(
            &ssh,
            format!(
                "#!/bin/sh\nexec /usr/bin/ssh -o \"ProxyCommand=/usr/sbin/sshd -i -f '{}'\" \"$@\"\n",
                path("sshd_config").display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
        let try_login = |port: u16, own: &str, shared: &str, list: Option<&str>| {
            std::fs::write(path("known_hosts"), own).unwrap();
            std::fs::write(path("shared"), shared).unwrap();
            let target = Target {
                user: None,
                host: "mini.local".into(),
                port,
                alias: None,
                proxied: false,
                known_hosts_command: false,
                user_files: vec![path("known_hosts")],
                global_files: vec![path("shared")],
                // Each is there only once a case below writes it.
                revoking_too: vec![path("other_hosts")],
                revoked_lists: [
                    list.map(|keys| {
                        std::fs::write(path("list"), keys).unwrap();
                        path("list")
                    }),
                    Some(path("other_list")).filter(|l| l.exists()),
                ]
                .into_iter()
                .flatten()
                .collect(),
                given: vec![],
            };
            let ssh = ssh.display().to_string();
            match login_to(&ssh, &at(None), &target, "fake pass", "true\n", &|| false) {
                Err(BridgeError::Refused(m)) => m,
                got => panic!("{got:?}"),
            }
        };
        let own = format!("mini.local {host}\n");
        let passed = |m: String| assert!(m.starts_with(super::super::NO_PASSWORDS), "{m}");
        passed(try_login(22, &own, "", None));
        passed(try_login(
            22,
            &format!("{own}@revoked 100.64.0.7 {other}\n"),
            "",
            Some(&other),
        ));
        let revoked = format!("@revoked 100.64.0.7 {host}\n");
        let own_2222 = format!("[mini.local]:2222 {host}\n");
        for refused in [
            try_login(22, &format!("{own}{revoked}"), "", None),
            try_login(22, &own, &revoked, None),
            try_login(2222, &format!("{own_2222}{revoked}"), "", None),
            try_login(22, &own, "", Some(&host)),
            try_login(22, &own, &revoked.replace("ssh-ed25519", "ssh-dss"), None),
            try_login(22, &own, &revoked.replace("100.64", "100\u{a0}64"), None),
        ] {
            assert_eq!(refused, super::super::PASSWORD_REVOKED);
        }
        // Revoked for another of the Mac's names, in a file or on a second list.
        std::fs::write(path("other_hosts"), &revoked).unwrap();
        assert_eq!(
            try_login(22, &own, "", None),
            super::super::PASSWORD_REVOKED
        );
        std::fs::remove_file(path("other_hosts")).unwrap();
        if !several_lists_work() {
            return;
        }
        std::fs::write(path("other_list"), format!("{host}\n")).unwrap();
        assert_eq!(
            try_login(22, &own, "", Some(&format!("{other}\n"))),
            super::super::PASSWORD_REVOKED
        );
    }

    #[test]
    fn the_types_a_mac_says_it_has_are_told_from_the_ones_asked_for() {
        let said = "debug2: local client KEXINIT proposal\ndebug2: host key algorithms: ssh-dss\ndebug2: peer server KEXINIT proposal\ndebug2: KEX algorithms: curve25519-sha256\ndebug2: host key algorithms: ssh-ed25519-cert-v01@openssh.com,ssh-ed25519,ssh-mldsa44-ed25519-cert,rsa-sha2-512,rsa-sha2-256\r\ndebug2: peer server KEXINIT proposal\ndebug2: host key algorithms: ssh-ed25519,ecdsa-sha2-nistp384\n";
        assert_eq!(
            offered_kinds(said),
            ["ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp384"]
        );
        assert!(offered_kinds("connect: Connection refused\n").is_empty());
    }

    /// Answers each connection to a port of this Mac's own with a throwaway sshd offering `keys`,
    /// until the test's process ends. It lets nobody in.
    fn sshd_with(dir: &Path, keys: &[&str]) -> u16 {
        let mut config = String::from(
            "UsePAM no\nStrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n",
        );
        for key in keys {
            config += &format!("HostKey \"{}\"\n", dir.join(key).display());
        }
        let file = dir.join("sshd_config");
        std::fs::write(&file, config).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        // one-shot: stands in for one Mac for the length of a test.
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let input = std::os::fd::OwnedFd::from(stream);
                let output = input.try_clone().unwrap();
                let mut sshd = std::process::Command::new("/usr/sbin/sshd");
                let _ = sshd
                    .arg("-i")
                    .arg("-f")
                    .arg(&file)
                    .stdin(input)
                    .stdout(output)
                    .stderr(std::process::Stdio::null())
                    .spawn();
            }
        });
        port
    }

    /// Whether this Mac's sshd offers a key of the type of `name` unless told otherwise, and its ssh
    /// knows the type. sshd is asked with the key `ed`, which every version takes.
    fn used_here(dir: &Path, name: &str) -> bool {
        let key = std::fs::read_to_string(dir.join(format!("{name}.pub"))).unwrap();
        let kind = key.split(' ').next().unwrap();
        let file = dir.join("only_config");
        let line = format!("HostKey \"{}\"\n", dir.join("ed").display());
        std::fs::write(&file, line).unwrap();
        let args = ["-T".into(), "-f".into(), path_arg(&file)];
        let sshd = run("/usr/sbin/sshd", &args, None).unwrap().stdout;
        let known = ["-Q", "HostKeyAlgorithms"].map(String::from);
        let ssh = run("/usr/bin/ssh", &known, None).unwrap().stdout;
        // Some versions print the setting's name with capitals.
        let mut set = sshd.lines().filter_map(|l| l.split_once(' '));
        let offers = set.find(|(name, _)| name.eq_ignore_ascii_case("HostKeyAlgorithms"));
        offers.is_some_and(|(_, kinds)| kinds.split(',').any(|k| k == kind))
            && ssh.lines().any(|k| k == kind)
    }

    #[test]
    fn a_key_the_scan_leaves_out_is_read_by_ssh_or_known_to_be_missing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let make = |name: &str, kind: &[&str]| {
            let args = ["-q", "-N", "", "-C", "x", "-f"].map(String::from);
            let kind = kind.iter().map(|a| a.to_string());
            let args: Vec<_> = kind
                .chain(args)
                .chain([path_arg(&dir.path().join(name))])
                .collect();
            run(KEYGEN, &args, None).unwrap().success()
        };
        assert!(make("ed", &["-t", "ed25519"]));
        assert!(make("p256", &["-t", "ecdsa", "-b", "256"]));
        assert!(make("p384", &["-t", "ecdsa", "-b", "384"]));
        let mut names = vec!["ed", "p256", "p384"];
        // Newer Macs use a key of this type too, which keyscan reads only when it is asked for.
        // Some can make one that their sshd doesn't offer.
        if make("pq", &["-t", "mldsa44-ed25519"]) && used_here(dir.path(), "pq") {
            names.push("pq");
        }
        let mut made: Vec<String> = names
            .iter()
            .map(|n| std::fs::read_to_string(dir.path().join(format!("{n}.pub"))).unwrap())
            .map(|k| k.trim_end().trim_end_matches(" x").to_string())
            .collect();
        made.sort();
        let port = sshd_with(dir.path(), &names);
        let read = |ssh: &str| {
            let (keys, all_read) = scan(ssh, "127.0.0.1", port).unwrap();
            let mut keys: Vec<String> = keys.iter().map(HostKey::text).collect();
            keys.sort();
            (keys, all_read)
        };
        assert_eq!(read("/usr/bin/ssh"), (made, true));

        let ssh = dir.path().join("ssh");
        let with = |script: &str| {
            std::fs::write(&ssh, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o700)).unwrap();
            let (keys, all_read) = read(&path_arg(&ssh));
            (keys.len(), all_read)
        };
        // An ssh that gets no answer when it asks for the key itself.
        let silent = "[ \"$1\" = -Q ] && exec /usr/bin/ssh \"$@\"\nexit 255";
        assert_eq!(with(silent), (2, false));
        // One that can't be run at all by the time it is asked.
        std::fs::remove_file(&ssh).unwrap();
        let (keys, all_read) = read(&path_arg(&ssh));
        assert_eq!((keys.len(), all_read), (2, false));
        // One that knows neither type can't log in by one either.
        let old = "[ \"$1\" = -Q ] && echo ssh-ed25519 && echo ecdsa-sha2-nistp256\nexit 0";
        assert_eq!(with(old), (2, true));
    }

    #[test]
    fn asking_for_a_key_trusts_nothing_and_never_waits_for_a_person() {
        let args = ask_args("mini.local", "2222", "ssh-ed25519", Path::new("/t/a b")).unwrap();
        for set in [
            "StrictHostKeyChecking=yes",
            "BatchMode=yes",
            "ConnectTimeout=8",
            "ServerAliveInterval=15",
            "UserKnownHostsFile=/dev/null",
            "GlobalKnownHostsFile=/dev/null",
            "PreferredAuthentications=none",
        ] {
            assert!(args.windows(2).any(|w| w == ["-o", set]), "{set}");
        }
        assert_eq!(args[..2], ["-F", "/dev/null"]);
        assert_eq!(
            args[args.len() - 6..],
            ["-T", "-p", "2222", "--", "mini.local", "exit"]
        );
    }

    #[test]
    fn a_mac_that_answers_no_scan_has_keys_unread() {
        // Bound and never accepted from, then closed: nothing listens there.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let (keys, all_read) = scan("/usr/bin/ssh", "127.0.0.1", port).unwrap();
        assert_eq!((keys.len(), all_read), (0, false));
    }
}
