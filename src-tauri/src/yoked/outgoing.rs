//! The check on what a push of work in progress would send, run by the node on the very commits that
//! would go: a recognised key, or a value from the project's own `.env` files, stops it. Every commit
//! the remote lacks is looked at, not only the last one's files, since a key added in one commit and
//! removed in the next is published all the same. What the remote already has is not held against
//! later work.
//!
//! It doesn't know every key, and one that was reworded, split or packed in an archive gets past it.

use super::wip::Wip;
use crate::envfiles::{is_env_name, SKIP_DIRS};
use crate::secrets::known_keys;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;
use std::fs;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

/// Reading a long history on a busy Mac takes a while, and the first push brings all of it.
const READ: Duration = Duration::from_secs(300);
/// Where the node keeps the remote's branches, as last read.
const THERE: &str = "refs/there";
/// Asked for after everything else, so an answer cut short is told from a whole one.
const END: &str = "end-of-list";
/// A value this short is too likely to be an ordinary word.
const SHORTEST_VALUE: usize = 12;
/// The shortest stretch of a key that is looked for on the remote.
const SHORTEST_PIECE: usize = 16;
const LARGEST_ENV: u64 = 1 << 20;
const MOST_VALUES: usize = 1000;
/// How many folders down from the project's own its `.env` files are looked for.
const ENV_DEPTH: usize = 5;
/// How a file meant to be committed ends its name, as `.env.local.example`.
const EXAMPLES: [&str; 3] = [".example", ".sample", ".template"];
/// How much is read at once, and the largest file that is read at all. GitHub takes none larger.
const AT_ONCE: u64 = 16 << 20;
const LARGEST_FILE: u64 = 100 << 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rule {
    /// A key of a kind Yoke recognises, or a private key.
    KnownKey,
    /// A value from one of the project's `.env` files.
    EnvValue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Place {
    File { path: String, line: usize },
    Message,
    FileName,
}

/// What stops a push, and where it is. Never what it says.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub rule: Rule,
    pub place: Place,
    pub commit: String,
}

impl fmt::Display for Found {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self.rule {
            Rule::KnownKey => "A recognised key is in ",
            Rule::EnvValue => "A value from the project's .env files is in ",
        })?;
        match &self.place {
            Place::File { path, line } => write!(f, "{path}, line {line},")?,
            Place::Message => f.write_str("the message")?,
            Place::FileName => f.write_str("a file's name")?,
        }
        let commit = self.commit.get(..7).unwrap_or(&self.commit);
        match self.place {
            Place::Message => write!(f, " of commit {commit}."),
            _ => write!(f, " in commit {commit}."),
        }
    }
}

/// What a push would send, and where.
pub struct Outgoing<'a> {
    pub wip: &'a Wip,
    /// The node's own repository for the project, which holds `commit`.
    pub repo: &'a Path,
    pub commit: &'a str,
    pub remote: &'a str,
    /// The project's folder and the agent's, whose `.env` files count.
    pub folders: &'a [PathBuf],
}

/// Something that looks like a secret, until the remote is known to have it already.
struct Suspect {
    found: Found,
    /// What it is looked for by. Empty when it can't be, and then it stands.
    pieces: BTreeSet<String>,
    /// The file it is in, as git names it.
    path: Option<String>,
}

/// A new file, or a new version of one.
struct Blob {
    id: String,
    path: String,
    commit: String,
}

impl Outgoing<'_> {
    /// What may not go out, if anything. An error when it couldn't be told, and then nothing may.
    pub fn check(&self) -> Result<Option<Found>, String> {
        let (commits, known) = self.unsent()?;
        if commits.is_empty() {
            return Ok(None);
        }
        let values = env_values(self.folders)?;
        let (blobs, names) = self.changed(&commits)?;
        let mut suspects = Vec::new();
        for (commit, path) in names {
            look(&path, &values, |rule, _, text| {
                let place = Place::FileName;
                suspects.push(suspect(rule, place, &commit, text, None));
            });
        }
        let ids: Vec<&str> = commits.iter().map(String::as_str).collect();
        for some in ids.chunks(1000) {
            self.contents(some, "commit", |i, text| {
                let mut add = |rule, hit: &str| {
                    suspects.push(suspect(rule, Place::Message, some[i], hit, None));
                };
                let (who, said) = parted(text);
                look(&said, &values, |rule, _, hit| add(rule, hit));
                // The person's own name or address may be in a `.env` file, and isn't a secret here.
                look(&who, &BTreeSet::new(), |rule, _, hit| add(rule, hit));
            })?;
        }
        for some in self.batches(&blobs)? {
            let ids: Vec<&str> = some.iter().map(|b| b.id.as_str()).collect();
            self.contents(&ids, "blob", |i, text| {
                let Blob { path, commit, .. } = some[i];
                look(text, &values, |rule, line, hit| {
                    let place = Place::File {
                        path: shown(path, &values),
                        line,
                    };
                    suspects.push(suspect(rule, place, commit, hit, Some(path)));
                });
            })?;
        }
        self.unpublished(suspects, &known)
    }

    fn git(&self, args: &[&str], stdin: Option<&str>) -> Result<(Option<i32>, String), String> {
        let out = self.wip.git_fed(self.repo, &[], args, stdin, READ)?;
        Ok((out.code, out.stdout))
    }

    /// Git's whole answer. Why it failed isn't passed on: it can quote what it was reading.
    fn read(&self, what: &str, args: &[&str], stdin: Option<&str>) -> Result<String, String> {
        match self.git(args, stdin)? {
            (Some(0), out) => Ok(out),
            _ => Err(format!("checking the work for keys: {what} failed")),
        }
    }

    /// The commits the remote lacks, oldest first, and the ones it has that they were made on.
    fn unsent(&self) -> Result<(Vec<String>, Vec<String>), String> {
        // Two tasks of one project share its repository, and git refuses two writers of a branch.
        static READING: LazyLock<Mutex<BTreeMap<PathBuf, Arc<Mutex<()>>>>> =
            LazyLock::new(Mutex::default);
        let one = {
            let mut all = READING.lock().unwrap_or_else(|e| e.into_inner());
            all.entry(self.repo.into()).or_default().clone()
        };
        let _one = one.lock().unwrap_or_else(|e| e.into_inner());
        let branches = format!("+refs/heads/*:{THERE}/*");
        let over = self.wip.over();
        let fetched = self.wip.git_fed(
            self.repo,
            &[&over],
            &[
                "fetch",
                "-q",
                "--prune",
                "--no-tags",
                "--no-write-fetch-head",
                "--recurse-submodules=no",
                "--",
                self.remote,
                &branches,
            ],
            None,
            READ,
        )?;
        if !fetched.success() {
            return Err(format!(
                "checking the work for keys: reading what the remote has: {}",
                fetched.stderr.trim()
            ));
        }
        let there = format!("--glob={THERE}");
        let list = self.read(
            "listing the commits",
            &[
                "rev-list",
                "--reverse",
                "--topo-order",
                "--parents",
                self.commit,
                "--not",
                &there,
            ],
            None,
        )?;
        let mut commits = Vec::new();
        let mut parents = BTreeSet::new();
        for line in list.lines() {
            let mut ids = line.split(' ').map(str::to_string);
            commits.extend(ids.next());
            parents.extend(ids);
        }
        let whole = match commits.last() {
            Some(last) => last == self.commit,
            // No commits is an answer too, when a branch there has this one.
            None => {
                let has = format!("--contains={}", self.commit);
                let of = ["for-each-ref", "--count=1", &has, THERE];
                !self.read("listing the commits", &of, None)?.is_empty()
            }
        };
        if !whole {
            return Err("checking the work for keys: the list of commits was cut short".into());
        }
        let new: HashSet<&String> = commits.iter().collect();
        let known = parents.into_iter().filter(|p| !new.contains(p)).collect();
        Ok((commits, known))
    }

    /// Each new version of a file in `commits`, once, and the commit and path of each file added.
    /// A merge counts for what it has that none of its parents do.
    #[allow(clippy::type_complexity)]
    fn changed(&self, commits: &[String]) -> Result<(Vec<Blob>, Vec<(String, String)>), String> {
        let what = "listing the files";
        let cut = || format!("checking the work for keys: {what} was cut short");
        let asked = format!("{}\n{END}\n", commits.join("\n"));
        let out = self.read(
            what,
            &[
                "diff-tree",
                "--stdin",
                "--always",
                "--root",
                "-r",
                "-c",
                "--raw",
                "--no-renames",
                "--no-abbrev",
                "-z",
            ],
            Some(&asked),
        )?;
        let out = out.strip_suffix(&format!("{END}\n")).ok_or_else(cut)?;
        let (mut blobs, mut names) = (Vec::new(), Vec::new());
        let mut seen = HashSet::new();
        let mut left = commits.iter();
        let mut commit = None;
        let mut parts = out.split_terminator('\0');
        while let Some(part) = parts.next() {
            if !part.starts_with(':') {
                commit = left.next();
                if commit.is_none_or(|c| c != part) {
                    return Err(cut());
                }
                continue;
            }
            // A colon and a mode for each parent, the new mode, an id for each parent, the new id,
            // and what happened.
            let (commit, path) = commit.zip(parts.next()).ok_or_else(cut)?;
            let n = part.bytes().take_while(|b| *b == b':').count();
            let fields: Vec<&str> = part[n..].split(' ').collect();
            let [modes @ .., _] = &fields[..] else {
                return Err(cut());
            };
            if modes.len() != 2 * (n + 1) {
                return Err(cut());
            }
            let (mode, id) = (modes[n], modes[2 * n + 1]);
            if mode == "000000" {
                continue;
            }
            if modes[..n].iter().all(|m| *m == "000000") {
                names.push((commit.clone(), path.to_string()));
            }
            // A submodule's commit is in another repository, and isn't sent.
            if mode != "160000" && seen.insert(id) {
                blobs.push(Blob {
                    id: id.into(),
                    path: path.into(),
                    commit: commit.clone(),
                });
            }
        }
        if left.next().is_some() {
            return Err(cut());
        }
        Ok((blobs, names))
    }

    /// `blobs` in lots small enough to read at once.
    fn batches<'b>(&self, blobs: &'b [Blob]) -> Result<Vec<Vec<&'b Blob>>, String> {
        let what = "reading the files' sizes";
        if blobs.is_empty() {
            return Ok(Vec::new());
        }
        let asked: String = blobs.iter().map(|b| format!("{}\n", b.id)).collect();
        let out = self.read(
            what,
            &["cat-file", "--batch-check=%(objectsize)"],
            Some(&asked),
        )?;
        let sizes: Vec<u64> = out.lines().filter_map(|l| l.parse().ok()).collect();
        if sizes.len() != blobs.len() {
            return Err(format!("checking the work for keys: {what} failed"));
        }
        let mut all: Vec<Vec<&Blob>> = Vec::new();
        let mut room = 0;
        for (blob, size) in blobs.iter().zip(sizes) {
            if size > LARGEST_FILE {
                return Err("checking the work for keys: a file is too large to read".into());
            }
            // Its own line counts too, so many small files don't all go in one.
            let size = size + 64;
            if size > room || all.is_empty() {
                all.push(Vec::new());
                room = AT_ONCE;
            }
            room = room.saturating_sub(size);
            all.last_mut().expect("just made").push(blob);
        }
        Ok(all)
    }

    /// What each of `ids` holds, to `each` with its place in `ids`.
    fn contents(
        &self,
        ids: &[&str],
        kind: &str,
        mut each: impl FnMut(usize, &str),
    ) -> Result<(), String> {
        let what = format!("reading a {kind}");
        let cut = || format!("checking the work for keys: {what} was cut short");
        let asked = format!("{}\n{END}\n", ids.join("\n"));
        let out = self.read(&what, &["cat-file", "--batch"], Some(&asked))?;
        let mut rest = out
            .strip_suffix(&format!("\n{END} missing\n"))
            .ok_or_else(cut)?;
        // What a file holds may not be text, so its length here isn't the one git gives. Each ends
        // where the next one's line is. A file that holds that very line is read in two parts, and
        // nothing but the line itself is left out.
        rest = after_header(rest, ids[0], kind).ok_or_else(cut)?;
        for i in 0..ids.len() {
            let Some(next) = ids.get(i + 1) else {
                each(i, rest);
                break;
            };
            let header = format!("\n{next} {kind} ");
            let (end, after) = (rest.match_indices(&header))
                .find_map(|(at, _)| Some((at, after_header(&rest[at + 1..], next, kind)?)))
                .ok_or_else(cut)?;
            each(i, &rest[..end]);
            rest = after;
        }
        Ok(())
    }

    /// The first of `suspects` that the remote doesn't have already: in the files of the commits in
    /// `known`, in their names, or in a message.
    fn unpublished(
        &self,
        suspects: Vec<Suspect>,
        known: &[String],
    ) -> Result<Option<Found>, String> {
        let mut held = BTreeSet::new();
        let pieces: BTreeSet<&String> = suspects.iter().flat_map(|s| &s.pieces).collect();
        if !known.is_empty() && !pieces.is_empty() {
            // They go in on stdin: a command's arguments can be read by every program on the Mac.
            let all: String = pieces.iter().map(|p| format!("{p}\n")).collect();
            held.extend(
                self.grep(&["-h", "-o"], &all, known)?
                    .lines()
                    .map(str::to_string),
            );
        }
        let (mut names, mut messages) = (None, None);
        for s in suspects {
            if known.is_empty() || s.pieces.is_empty() {
                return Ok(Some(s.found));
            }
            let left: Vec<&String> = s.pieces.iter().filter(|p| !held.contains(*p)).collect();
            let all_in = |text: &str| left.iter().all(|p| text.contains(p.as_str()));
            // One that is part of another was found as that one.
            let mut there = true;
            for p in &left {
                there = there && !self.grep(&["-l"], &format!("{p}\n"), known)?.is_empty();
            }
            if !there {
                if names.is_none() {
                    names = Some(self.names(known)?);
                }
                there = names.as_deref().is_some_and(all_in);
            }
            if !there {
                if messages.is_none() {
                    messages = Some(self.messages()?);
                }
                there = messages.as_deref().is_some_and(all_in);
            }
            if let Some(path) = s.path.as_ref().filter(|_| !there) {
                there = all_in(&self.before(path, known)?);
            }
            if !there {
                return Ok(Some(s.found));
            }
            held.extend(s.pieces);
        }
        Ok(None)
    }

    /// The name of every file in `commits`.
    fn names(&self, commits: &[String]) -> Result<String, String> {
        let list = |c: &String| {
            let args = ["ls-tree", "-r", "-z", "--name-only", c];
            self.read("listing the remote's files", &args, None)
        };
        commits.iter().map(list).collect()
    }

    /// Every commit's message on the remote.
    fn messages(&self) -> Result<String, String> {
        let there = format!("--glob={THERE}");
        let args = ["rev-list", "--format=%B", &there];
        self.read("reading the remote's messages", &args, None)
    }

    /// What `commits` have at `path`, for text that `grep` can't read as it is written, such as UTF-16.
    fn before(&self, path: &str, commits: &[String]) -> Result<String, String> {
        if path.contains('\n') {
            return Ok(String::new());
        }
        let asked: String = commits.iter().map(|c| format!("{c}:{path}\n")).collect();
        let out = self.read("reading a file", &["cat-file", "--batch"], Some(&asked))?;
        Ok(out.replace('\0', ""))
    }

    fn grep(&self, how: &[&str], words: &str, commits: &[String]) -> Result<String, String> {
        let mut args = vec!["grep", "-a", "-F", "--no-recurse-submodules"];
        args.extend(how);
        args.extend(["-f", "-"]);
        args.extend(commits.iter().map(String::as_str));
        match self.git(&args, Some(words))? {
            (Some(0 | 1), out) => Ok(out),
            _ => Err("checking the work for keys: looking on the remote failed".into()),
        }
    }
}

fn after_header<'t>(text: &'t str, id: &str, kind: &str) -> Option<&'t str> {
    let (header, rest) = text.split_once('\n')?;
    let size = header
        .strip_prefix(id)?
        .strip_prefix(' ')?
        .strip_prefix(kind)?
        .strip_prefix(' ')?;
    let whole = !size.is_empty() && size.bytes().all(|b| b.is_ascii_digit());
    whole.then_some(rest)
}

/// A commit as git keeps it, in two: who made it, and the rest, its message included.
fn parted(commit: &str) -> (String, String) {
    let (head, message) = commit.split_once("\n\n").unwrap_or((commit, ""));
    let by = |l: &&str| l.starts_with("author ") || l.starts_with("committer ");
    let (who, rest): (Vec<&str>, Vec<&str>) = head.lines().partition(by);
    (who.join("\n"), format!("{}\n\n{message}", rest.join("\n")))
}

fn suspect(rule: Rule, place: Place, commit: &str, text: &str, path: Option<&str>) -> Suspect {
    let found = Found {
        rule,
        place,
        commit: commit.into(),
    };
    let pieces = match rule {
        Rule::EnvValue => BTreeSet::from([text.to_string()]),
        Rule::KnownKey if !text.contains('\n') => BTreeSet::from([text.to_string()]),
        // A private key is many lines, which another file may indent or end in its own way.
        Rule::KnownKey => text
            .split(|c: char| !(c.is_ascii_alphanumeric() || "_+/=.-".contains(c)))
            .filter(|p| p.len() >= SHORTEST_PIECE)
            .map(str::to_string)
            .collect(),
    };
    Suspect {
        found,
        pieces,
        path: path.map(str::to_string),
    }
}

/// Tell `hit` of each key and `.env` value in `text`: the rule, its line, and what it says.
fn look(text: &str, values: &BTreeSet<String>, mut hit: impl FnMut(Rule, usize, &str)) {
    let (mut line, mut to) = (1, 0);
    for r in known_keys(text) {
        line += text[to..r.start].matches('\n').count();
        to = r.start;
        hit(Rule::KnownKey, line, &text[r]);
    }
    for v in values {
        if let Some(at) = text.find(v.as_str()) {
            hit(Rule::EnvValue, text[..at].matches('\n').count() + 1, v);
        }
    }
    // Text in UTF-16, as Windows writes it, has a zero byte beside each letter.
    if text.contains('\0') {
        let plain = text.replace('\0', "");
        look(&plain, values, hit);
    }
}

/// `path` as it can be told, which one with a secret in it can't.
fn shown(path: &str, values: &BTreeSet<String>) -> String {
    let mut secret = false;
    look(path, values, |_, _, _| secret = true);
    if secret {
        return "a file whose name has a secret in it".into();
    }
    path.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// The values in the `.env` files of `folders` that are long enough to tell from ordinary words.
fn env_values(folders: &[PathBuf]) -> Result<BTreeSet<String>, String> {
    let mut values = BTreeSet::new();
    for folder in folders {
        read_folder(folder, 0, &mut values)
            .map_err(|e| format!("checking the work for keys: reading the .env files: {e}"))?;
    }
    if values.len() > MOST_VALUES {
        return Err("checking the work for keys: the .env files hold too many values".into());
    }
    Ok(values)
}

fn read_folder(dir: &Path, depth: usize, values: &mut BTreeSet<String>) -> io::Result<()> {
    let entries = match fs::read_dir(dir) {
        // A folder that can't be opened is no place the project reads its settings from.
        Err(e) if depth > 0 && e.kind() == io::ErrorKind::PermissionDenied => return Ok(()),
        // An agent's checkout may be gone by the time its work goes.
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        entries => entries?,
    };
    let mut deeper = Vec::new();
    let mut another = false;
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        another |= depth > 0 && name == ".git";
        if is_env_name(&name) && !EXAMPLES.iter().any(|e| name.ends_with(e)) {
            if let Some(text) = read_env(&entry.path())? {
                collect_values(&text, values);
            }
        }
        if depth < ENV_DEPTH && entry.file_type()?.is_dir() && !SKIP_DIRS.contains(&&*name) {
            deeper.push(entry.path());
        }
    }
    // Another checkout in there, such as a worktree, gives its own files and no more.
    if !another {
        for d in deeper {
            read_folder(&d, depth + 1, values)?;
        }
    }
    Ok(())
}

/// What a `.env` file holds, or `None` for what isn't a file, as a Python environment's folder.
fn read_env(path: &Path) -> io::Result<Option<String>> {
    // An agent can put a pipe there, which must not hold this up.
    let file = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
    {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        file => file?,
    };
    if !file.metadata()?.is_file() {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(LARGEST_ENV + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LARGEST_ENV {
        return Err(io::Error::other("one is too large to read"));
    }
    Ok(Some(
        String::from_utf8_lossy(&bytes).replace(['\0', '\r'], ""),
    ))
}

/// The values of `NAME=value` lines. One that runs over several lines, or has them written as `\n`,
/// counts line by line.
fn collect_values(text: &str, values: &mut BTreeSet<String>) {
    let mut add = |value: &str| {
        values.extend(
            value
                .split("\\n")
                // As written, and as read where a quote in it is escaped.
                .flat_map(|v| [v.to_string(), v.replace("\\\"", "\"").replace("\\\\", "\\")])
                .map(|v| v.trim().to_string())
                .filter(|v| v.len() >= SHORTEST_VALUE && !v.starts_with("-----")),
        );
    };
    // The quote that a value on an earlier line is still open with.
    let mut open = None;
    for line in text.lines().map(str::trim) {
        if line.starts_with('#') {
            continue;
        }
        if let Some(q) = open {
            let end = closing(line, q);
            add(&line[..end.unwrap_or(line.len())]);
            if end.is_some() {
                open = None;
                continue;
            }
        }
        // Read as a line of its own too, for a quote that was never closed.
        let Some((_, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        match value.chars().next().filter(|c| "\"'`".contains(*c)) {
            Some(q) => {
                let end = closing(&value[1..], q);
                add(&value[1..end.map_or(value.len(), |e| e + 1)]);
                open = end.is_none().then_some(q).or(open);
            }
            None => add(value.split(" #").next().unwrap_or(value)),
        }
    }
}

/// Where `quote` ends the value in `text`. A backslash keeps a double quote in it.
fn closing(text: &str, quote: char) -> Option<usize> {
    let mut escaped = false;
    for (at, c) in text.char_indices() {
        if c == quote && !escaped {
            return Some(at);
        }
        escaped = quote == '"' && c == '\\' && !escaped;
    }
    None
}

#[cfg(test)]
mod tests;
