//! Whether the account signed in on this Mac may open a project now. A project that lives on this
//! Mac always may. One that moved to its project server may only for an account that server has
//! said is a member, and never while signed out.
//!
//! The answer never uses the network and never waits on the sign-in lock, so the window can ask it
//! before every command. What the server last said is kept in `project-access.json`, by server,
//! room, sign-in issuer and account, so being offline or a sign-in outage never closes a project to
//! someone it has let in. Only signing out, an ended session or the server's own `not_member`
//! closes it.

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::server_move::{self, Binding};
use crate::store::{read_json, write_json};

const FILE: &str = "project-access.json";

/// An account, as the project server tells accounts apart: ids are unique only within an issuer.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Account {
    pub issuer: String,
    pub id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Why {
    SignedOut,
    NotAMember,
    /// Signed in, and the project's server hasn't said yet whether this account is a member.
    NotConfirmed,
    /// The record that says where the project moved can't be read, so there is no server to ask.
    RecordUnreadable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    Open,
    Closed(Why),
}

/// What the project's server last said about one account.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Answer {
    relay: String,
    room: String,
    account: Account,
    member: bool,
    /// When, in ms since the epoch.
    at: u64,
}

/// `project-access.json`. It holds ids only: no token, name or email.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
struct Saved {
    /// The account last signed in here, so a launch while offline still knows who it is.
    #[serde(default)]
    account: Option<Account>,
    /// Its session was ended by a sign-out here or by Clerk, even if the Keychain kept the token.
    #[serde(default)]
    ended: bool,
    #[serde(default)]
    answers: Vec<Answer>,
}

/// The decision itself, from what this Mac knows: the move record, who is signed in and the
/// server's answers.
fn decide(
    record: io::Result<Option<Binding>>,
    who: Option<&Account>,
    member: &dyn Fn(&Binding, &Account) -> Option<bool>,
) -> Access {
    let binding = match record {
        Err(_) => return Access::Closed(Why::RecordUnreadable),
        Ok(Some(b)) if b.moved.is_some() => b,
        // Not moved, or a move not known to have finished: the project still lives here.
        Ok(_) => return Access::Open,
    };
    let Some(who) = who else {
        return Access::Closed(Why::SignedOut);
    };
    match member(&binding, who) {
        Some(true) => Access::Open,
        Some(false) => Access::Closed(Why::NotAMember),
        None => Access::Closed(Why::NotConfirmed),
    }
}

/// Who is signed in, as `auth` last said. `Unknown` until it says, as at a launch that hasn't
/// reached Clerk: then the saved account counts.
#[derive(Debug, Clone, PartialEq)]
enum Now {
    Unknown,
    In(Account),
    Out,
}

static NOW: Mutex<Now> = Mutex::new(Now::Unknown);
/// The data folder, once the app has opened it; `auth` changes are saved there.
static HOME: OnceLock<PathBuf> = OnceLock::new();
/// One project whose access changed: closed now for `now`'s reason, or open when it is none, and
/// what it was before, none when it was open. At launch nothing was told before, so `launch` says
/// there was no before.
#[derive(Debug, Clone, PartialEq)]
pub struct Change {
    pub project: String,
    pub now: Option<Why>,
    pub was: Option<Why>,
    pub launch: bool,
}

impl Change {
    /// It was open and is closed now: what the window shows of it has to go. At launch the window
    /// showed nothing of it yet.
    pub fn closes(&self) -> bool {
        !self.launch && self.was.is_none() && self.now.is_some()
    }
}

/// A project folder on this Mac, and whether its project is closed.
pub type Folder = (PathBuf, bool);

/// A path as it is compared, without case as the Mac's disk does: as written, and through links
/// and `..`. Working it out reads the disk, so it is done once per path, outside any lock.
#[derive(Debug, Clone, Default)]
pub struct Compared {
    written: Vec<String>,
    real: Vec<String>,
}

fn parts(path: &Path) -> Vec<String> {
    (path.components())
        .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
        .collect()
}

pub fn compared(path: &Path) -> Compared {
    // The part that exists is resolved, and the rest, a file not made yet, kept after it.
    let real = (path.ancestors())
        .find_map(|a| {
            let rest = path.strip_prefix(a).ok()?;
            std::fs::canonicalize(a).ok().map(|r| r.join(rest))
        })
        .unwrap_or_else(|| path.to_path_buf());
    Compared {
        written: parts(path),
        real: parts(&real),
    }
}

/// The project folders on this Mac, each with whether it is closed, as compared.
#[derive(Debug, Clone, Default)]
pub struct Folders(Vec<(Compared, bool)>);

impl Folders {
    pub fn new(folders: &[Folder]) -> Folders {
        Folders(folders.iter().map(|(f, c)| (compared(f), *c)).collect())
    }

    /// Whether `path` belongs to a closed project, as written or where its links lead: the most
    /// specific project folder that holds it decides, and an open project's wins over a closed
    /// one's for the same folder.
    pub fn hold_closed(&self, path: &Compared) -> bool {
        if !self.0.iter().any(|(_, closed)| *closed) {
            return false;
        }
        let by = |of: fn(&Compared) -> &Vec<String>| {
            let mut best: Option<(usize, bool)> = None;
            for (folder, closed) in &self.0 {
                let f = of(folder);
                if !of(path).starts_with(f) {
                    continue;
                }
                best = match best {
                    Some((len, was)) if len > f.len() || (len == f.len() && !was) => {
                        Some((len, was))
                    }
                    _ => Some((f.len(), *closed)),
                };
            }
            best.is_some_and(|(_, closed)| closed)
        };
        by(|c| &c.written) || by(|c| &c.real)
    }
}

/// Whether `path` belongs to a closed project: the most specific project folder that holds it
/// decides, and an open project's wins over a closed one's for the same folder.
pub fn in_closed_folder(path: &Path, folders: &[Folder]) -> bool {
    if !folders.iter().any(|(_, closed)| *closed) {
        return false;
    }
    Folders::new(folders).hold_closed(&compared(path))
}

/// Called with each batch of changes, in the order they happened.
type Hook = Arc<dyn Fn(&[Change]) + Send + Sync>;
static HOOKS: Mutex<Vec<Hook>> = Mutex::new(Vec::new());
/// Each project's access as last told to the hooks, per data folder.
static TOLD: Mutex<BTreeMap<PathBuf, BTreeMap<String, Why>>> = Mutex::new(BTreeMap::new());
/// The one thread that tells the hooks, so batches arrive in the order they were worked out.
static TELLER: OnceLock<Mutex<std::sync::mpsc::Sender<Told>>> = OnceLock::new();

/// What the teller passes on, in order.
enum Told {
    Changes(Vec<Change>),
    SignedIn,
}

/// Called after someone signs in, once the changes that made were told.
type SignedInHook = Arc<dyn Fn() + Send + Sync>;
static SIGNED_IN: Mutex<Vec<SignedInHook>> = Mutex::new(Vec::new());

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn saved(dir: &Path) -> Saved {
    // One that can't be read knows nobody: projects that moved stay closed until the server says.
    read_json(&dir.join(FILE))
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// Held across each read, change and write of the file, so two changes at once can't undo one another
/// (a member's answer bringing back a sign-out's `ended`).
static SAVING: Mutex<()> = Mutex::new(());

fn save(dir: &Path, change: impl FnOnce(&mut Saved)) {
    let _saving = lock(&SAVING);
    let mut s = saved(dir);
    let before = s.clone();
    change(&mut s);
    if s != before {
        if let Err(e) = write_json(&dir.join(FILE), &s) {
            crate::applog::write(&format!("Yoke couldn't save {FILE}: {e}"));
        }
    }
}

/// The account signed in here now, if any: `auth`'s, or at a launch that hasn't reached Clerk, the
/// one saved, unless its session ended.
pub fn account(dir: &Path) -> Option<Account> {
    match lock(&NOW).clone() {
        Now::In(a) => Some(a),
        Now::Out => None,
        Now::Unknown => {
            let s = saved(dir);
            s.account.filter(|_| !s.ended)
        }
    }
}

/// Who wrote what the window holds now: whoever is signed in, or after a sign-out or an ended
/// session, whoever was last.
pub fn writer(dir: &Path) -> Option<Account> {
    account(dir).or(saved(dir).account)
}

/// Whether the account signed in here may open `project` now.
pub fn may_open(dir: &Path, project: &str) -> Access {
    may_open_to(dir, project, account(dir).as_ref())
}

/// Whether `who` may open `project`, from what its server last said about them.
fn may_open_to(dir: &Path, project: &str, who: Option<&Account>) -> Access {
    let answers = saved(dir).answers;
    decide(server_move::read(dir, project), who, &|b, who| {
        answers
            .iter()
            .find(|a| a.relay == b.relay && a.room == b.room && a.account == *who)
            .map(|a| a.member)
    })
}

/// The projects closed to the account signed in here now, with why. Only a project with a move
/// record can be closed, so a Mac where none moved reads one folder and finds nothing.
pub fn closed(dir: &Path) -> BTreeMap<String, Why> {
    recorded(dir)
        .into_iter()
        .filter_map(|p| match may_open(dir, &p) {
            Access::Closed(why) => Some((p, why)),
            Access::Open => None,
        })
        .collect()
}

/// Whether `project` is closed to whoever is signed in here.
pub fn is_closed(dir: &Path, project: &str) -> bool {
    matches!(may_open(dir, project), Access::Closed(_))
}

/// `value` as the window gets it: without each list item or map entry that names a closed project
/// by id, in a field of its own or as its key, and with a field that is such an item emptied.
pub fn hidden(dir: &Path, value: impl serde::Serialize) -> serde_json::Value {
    let mut v = serde_json::to_value(value).unwrap_or(serde_json::Value::Null);
    let closed = closed(dir);
    if !closed.is_empty() {
        let ids: Vec<&str> = closed.keys().map(String::as_str).collect();
        if names(&v, &ids, false) {
            return serde_json::Value::Null;
        }
        hide(&mut v, &ids);
    }
    v
}

/// Whether `v` is, or has a field that is, one of `ids`, or with `keys` a key that is. Letter case is ignored: a Mac's disk
/// opens `Yoke.jsonl` for `yoke.jsonl`.
fn names(v: &serde_json::Value, ids: &[&str], keys: bool) -> bool {
    use serde_json::Value;
    let is = |s: &str| {
        // A named product's preview is `<project>.<key>`.
        let s = s.trim();
        let project = crate::site_deploy::project_of(s);
        ids.iter()
            .any(|id| id.eq_ignore_ascii_case(s) || id.eq_ignore_ascii_case(project))
    };
    match v {
        Value::String(s) => is(s),
        Value::Object(fields) => fields
            .iter()
            .any(|(k, f)| (keys && is(k)) || matches!(f, Value::String(s) if is(s))),
        _ => false,
    }
}

fn hide(v: &mut serde_json::Value, ids: &[&str]) {
    use serde_json::Value;
    match v {
        Value::Array(items) => {
            items.retain(|i| !names(i, ids, true));
            items.iter_mut().for_each(|i| hide(i, ids));
        }
        Value::Object(fields) => {
            fields.retain(|k, _| !ids.iter().any(|id| id.eq_ignore_ascii_case(k.trim())));
            for f in fields.values_mut() {
                // A field that is an item about it; a map keyed by project only loses that key.
                if f.is_object() && names(f, ids, false) {
                    *f = Value::Null;
                }
                hide(f, ids);
            }
        }
        _ => {}
    }
}

/// Each project with a move record, by its file's name, readable or not. The folder is
/// `server_move`'s. One that is there but can't be listed could hold any project's record, so it
/// counts for every project: their records can't be read either, which closes them.
fn recorded(dir: &Path) -> Vec<String> {
    let files = match std::fs::read_dir(dir.join("project-server")) {
        Ok(files) => files,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Vec::new(),
        Err(_) => {
            let projects = crate::store::Store::new(dir.to_path_buf()).load_projects();
            return (projects.ok().flatten().unwrap_or_default())
                .into_iter()
                .map(|p| p.id)
                .collect();
        }
    };
    let mut found: Vec<String> = files
        .flatten()
        .filter_map(|f| {
            let name = f.file_name().to_string_lossy().to_string();
            name.strip_suffix(".json")
                .filter(|p| !p.is_empty() && !p.contains('.'))
                .map(str::to_string)
        })
        .collect();
    found.sort();
    found
}

/// The app's Stop: no server is asked while everything is stopped.
static STOP: OnceLock<Arc<crate::stop::Stop>> = OnceLock::new();

fn stopped() -> bool {
    STOP.get().is_some_and(|s| s.is_stopped())
}

/// Opens the data folder for `auth`'s changes, tells the hooks each project's access once, and
/// asks the servers of closed projects again every `CONFIRM_EVERY`, unless everything is stopped.
pub fn start(dir: &Path, stop: Arc<crate::stop::Stop>) {
    let _ = HOME.set(dir.to_path_buf());
    let _ = STOP.set(stop);
    settle(dir);
    let dir = dir.to_path_buf();
    crate::stop::spawn("project-access", move || loop {
        confirm(&dir, &stopped, &ask_server);
        std::thread::sleep(CONFIRM_EVERY);
    });
}

/// Adds a hook, called off the window's thread and holding no lock of Yoke's, with each batch of
/// projects whose access changed. It can be told a state it already knew.
pub fn on_change(hook: impl Fn(&[Change]) + Send + Sync + 'static) {
    lock(&HOOKS).push(Arc::new(hook));
}

/// Adds a hook, called on the same thread as `on_change`'s, after anyone signs in.
pub fn on_signed_in(hook: impl Fn() + Send + Sync + 'static) {
    lock(&SIGNED_IN).push(Arc::new(hook));
}

/// Tells the hooks about each project whose access changed since they last heard.
pub fn settle(dir: &Path) {
    let mut told = lock(&TOLD);
    // Worked out under the lock, so an older state never replaces a newer one.
    let now = closed(dir);
    let first = !told.contains_key(dir);
    let before = told.entry(dir.to_path_buf()).or_default();
    let mut changes: Vec<Change> = now
        .iter()
        .filter(|(p, why)| before.get(*p) != Some(*why))
        .map(|(p, why)| Change {
            project: p.clone(),
            now: Some(*why),
            was: before.get(p).copied(),
            launch: first,
        })
        .collect();
    changes.extend(
        (before.iter())
            .filter(|(p, _)| !now.contains_key(*p))
            .map(|(p, was)| Change {
                project: p.clone(),
                now: None,
                was: Some(*was),
                launch: first,
            }),
    );
    // At launch each moved project is told once, open ones too.
    if first {
        for p in recorded(dir) {
            if !now.contains_key(&p) {
                changes.push(Change {
                    project: p,
                    now: None,
                    was: None,
                    launch: true,
                });
            }
        }
    }
    *before = now;
    if !changes.is_empty() {
        // Sent while the lock is held, so batches queue in the order they were worked out.
        let _ = lock(teller()).send(Told::Changes(changes));
    }
}

fn teller() -> &'static Mutex<std::sync::mpsc::Sender<Told>> {
    TELLER.get_or_init(|| {
        let (send, take) = std::sync::mpsc::channel::<Told>();
        crate::stop::spawn("project-access-hooks", move || {
            for told in take {
                match told {
                    Told::Changes(batch) => {
                        let hooks = lock(&HOOKS).clone();
                        hooks.iter().for_each(|hook| hook(&batch));
                    }
                    Told::SignedIn => {
                        let hooks = lock(&SIGNED_IN).clone();
                        hooks.iter().for_each(|hook| hook());
                    }
                }
            }
        });
        Mutex::new(send)
    })
}

fn changed() {
    if let Some(dir) = HOME.get() {
        settle(dir);
    }
}

/// `auth`: `account` is signed in.
pub fn signed_in(account: Account) {
    if *lock(&NOW) == Now::In(account.clone()) {
        return;
    }
    *lock(&NOW) = Now::In(account.clone());
    if let Some(dir) = HOME.get() {
        save(dir, |s| {
            s.account = Some(account);
            s.ended = false;
        });
        // Asked at once, not at the next minute's check. Off this thread: `auth` holds its lock
        // here, and the ask needs it for the sign-in.
        let dir = dir.clone();
        // one-shot: one check of the moved projects for the account that just signed in
        std::thread::spawn(move || confirm(&dir, &stopped, &ask_server));
    }
    changed();
    if HOME.get().is_some() {
        let _ = lock(teller()).send(Told::SignedIn);
    }
}

/// `auth`: nobody is signed in, after a sign-out here or a session Clerk ended.
pub fn signed_out() {
    *lock(&NOW) = Now::Out;
    if let Some(dir) = HOME.get() {
        save(dir, |s| s.ended = true);
    }
    changed();
}

/// Asks the server of each moved project closed to the account signed in here whether that account
/// is a member, so one no answer was saved for yet gets in without opening anything first. `ask`
/// reads the project's contents with that sign-in: `Ok(true)` a member, `Ok(false)` not one, and an
/// error (offline, signed out, a sign-in outage) changes nothing, to be asked again. It never goes
/// through the window's commands, which the closed project refuses. A record that can't be read
/// names no server to ask.
/// `ask` asks `b`'s server whether `who` is a member, with `who`'s own sign-in.
pub fn confirm(
    dir: &Path,
    stopped: &dyn Fn() -> bool,
    ask: &dyn Fn(&Binding, &Account) -> Result<bool, String>,
) {
    // One pass at a time for a data folder: the minute's check and a sign-in's needn't both ask.
    let Some(_one) = Confirming::start(dir) else {
        return;
    };
    let Some(who) = account(dir) else {
        return;
    };
    for (project, why) in closed(dir) {
        if stopped() {
            return;
        }
        if !matches!(why, Why::NotConfirmed | Why::NotAMember) {
            continue;
        }
        let Ok(Some(b)) = server_move::read(dir, &project) else {
            continue;
        };
        let Ok(member) = ask(&b, &who) else {
            continue;
        };
        // Someone else signed in while it asked: the answer was about an account no longer here.
        if account(dir).as_ref() == Some(&who) {
            heard(dir, &b.relay, &b.room, &who, member);
        }
    }
}

/// The data folders a `confirm` pass is running for.
static CONFIRMING: Mutex<BTreeSet<PathBuf>> = Mutex::new(BTreeSet::new());

/// A running pass for one data folder, which ends when this is dropped.
struct Confirming(PathBuf);

impl Confirming {
    fn start(dir: &Path) -> Option<Self> {
        lock(&CONFIRMING)
            .insert(dir.to_path_buf())
            .then(|| Confirming(dir.to_path_buf()))
    }
}

impl Drop for Confirming {
    fn drop(&mut self) {
        lock(&CONFIRMING).remove(&self.0);
    }
}

/// How often `confirm` asks again, while a project stays closed to someone signed in.
pub const CONFIRM_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

/// `confirm`'s `ask` for the app: reads the project's channels, which only a member may, with the
/// sign-in of whoever is signed in here.
pub fn ask_server(b: &Binding, who: &Account) -> Result<bool, String> {
    let id = who.id.clone();
    let token: crate::relay::Token =
        Arc::new(move || crate::auth::token_of(&id).map_err(|e| e.to_string()));
    ask_with(b, &crate::relay::base(), token)
}

/// `ask_server` against the relays `base` trusts, with `token` for the sign-in: asked once, as the
/// next check asks again.
fn ask_with(b: &Binding, base: &str, token: crate::relay::Token) -> Result<bool, String> {
    use crate::project_tasks::Server;
    if !crate::relay::trusted(&b.relay, base) {
        return Err(crate::rooms::UNTRUSTED.into());
    }
    let server = crate::project_tasks::Project::new(&b.relay, &b.room, token);
    match server.ask_once("GET", "/channels", None) {
        Ok(_) => Ok(true),
        Err(r) if matches!(r.code.as_deref(), Some("not_member" | "project_erased")) => Ok(false),
        Err(r) => Err(r.why),
    }
}

/// What the server of `relay`'s `room` just said about the account signed in here, for the app's
/// own data folder. Nothing is saved before the app opens it, or while nobody is signed in.
pub fn server_said(relay: &str, room: &str, asked: Option<Account>, member: bool) {
    let Some(dir) = HOME.get() else {
        return;
    };
    if let Some(asked) = asked {
        said(dir, relay, room, &asked, member);
    }
}

/// Saves what the server said about `asked`, the account whose sign-in went with the request, unless
/// someone else is signed in now.
fn said(dir: &Path, relay: &str, room: &str, asked: &Account, member: bool) {
    if account(dir).as_ref() == Some(asked) {
        heard(dir, relay, room, asked, member);
    }
}

/// What the server of `relay`'s `room` said about `account`: a member when a read of the project's
/// own contents succeeded, not one when it answered `not_member`.
pub fn heard(dir: &Path, relay: &str, room: &str, account: &Account, member: bool) {
    // Said again, as every read of the project's contents says it: nothing to write or re-check.
    let same = |a: &Answer| a.relay == relay && a.room == room && a.account == *account;
    if (saved(dir).answers.iter()).any(|a| same(a) && a.member == member) {
        // Still checked: a move folder that couldn't be listed may be readable again.
        settle(dir);
        return;
    }
    save(dir, |s| {
        s.answers
            .retain(|a| !(a.relay == relay && a.room == room && a.account == *account));
        s.answers.push(Answer {
            relay: relay.into(),
            room: room.into(),
            account: account.clone(),
            member,
            at: crate::chat::now_ms(),
        });
    });
    settle(dir);
}

/// Closes `project` in the data folder `dir`, as a move to the project server does while nobody
/// signed in here is known to be a member.
#[cfg(test)]
pub(crate) fn close_for_test(dir: &Path, project: &str) {
    let b = Binding {
        relay: "https://relay.example".into(),
        room: format!("room-{project}"),
        by: "Ada".into(),
        asked: 1,
        moved: Some(2),
        nothing_there: false,
        chat_from: None,
    };
    let path = dir.join("project-server").join(format!("{project}.json"));
    crate::store::write_json(&path, &b).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn moved() -> Binding {
        Binding {
            relay: "https://relay.example".into(),
            room: "r1".into(),
            by: "Ada".into(),
            asked: 1,
            moved: Some(2),
            nothing_there: false,
            chat_from: None,
        }
    }

    fn ada() -> Account {
        Account {
            issuer: "https://clerk.example".into(),
            id: "user_ada".into(),
        }
    }

    fn says(member: Option<bool>) -> impl Fn(&Binding, &Account) -> Option<bool> {
        move |_, _| member
    }

    #[test]
    fn a_project_that_never_moved_or_is_still_moving_is_open_to_anyone() {
        let mut moving = moved();
        moving.moved = None;
        moving.chat_from = Some(3);
        for record in [None, Some(moving)] {
            for who in [None, Some(ada())] {
                for member in [None, Some(false)] {
                    let r = Ok(record.clone());
                    assert_eq!(decide(r, who.as_ref(), &says(member)), Access::Open);
                }
            }
        }
    }

    #[test]
    fn a_moved_project_opens_only_to_an_account_its_server_called_a_member() {
        let ok = |member| decide(Ok(Some(moved())), Some(&ada()), &says(member));
        assert_eq!(ok(Some(true)), Access::Open);
        assert_eq!(ok(Some(false)), Access::Closed(Why::NotAMember));
        assert_eq!(ok(None), Access::Closed(Why::NotConfirmed));
        assert_eq!(
            decide(Ok(Some(moved())), None, &says(Some(true))),
            Access::Closed(Why::SignedOut)
        );
    }

    #[test]
    fn a_move_record_that_cant_be_read_closes_the_project_even_to_a_member() {
        let unreadable = || Err(io::Error::other("bad json"));
        for who in [None, Some(ada())] {
            assert_eq!(
                decide(unreadable(), who.as_ref(), &says(Some(true))),
                Access::Closed(Why::RecordUnreadable)
            );
        }
    }

    fn record(dir: &Path, project: &str, b: &Binding) {
        write_json(
            &dir.join("project-server").join(format!("{project}.json")),
            b,
        )
        .unwrap();
    }

    #[test]
    fn a_launch_while_offline_knows_who_was_signed_in_and_whether_that_session_ended() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!((account(d.path()), writer(d.path())), (None, None));
        save(d.path(), |s| s.account = Some(ada()));
        assert_eq!(account(d.path()), Some(ada()));
        save(d.path(), |s| s.ended = true);
        assert_eq!(account(d.path()), None, "signed out before quitting");
        assert_eq!(writer(d.path()), Some(ada()), "still whoever wrote last");
    }

    #[test]
    fn a_move_folder_that_cant_be_listed_closes_every_project() {
        let d = tempfile::tempdir().unwrap();
        let store = crate::store::Store::new(d.path().to_path_buf());
        let kitchen = crate::store::KitchenRef {
            host: "local".into(),
            name: "k".into(),
        };
        let id = store
            .add_project("Atlas", "/work/atlas", kitchen)
            .unwrap()
            .id;
        assert!(closed(d.path()).is_empty(), "no folder: nothing moved");
        std::fs::write(d.path().join("project-server"), "not a folder").unwrap();
        assert_eq!(
            closed(d.path()).into_iter().collect::<Vec<_>>(),
            [(id, Why::RecordUnreadable)]
        );
    }

    #[test]
    fn the_same_answer_again_writes_nothing() {
        let d = tempfile::tempdir().unwrap();
        let b = moved();
        heard(d.path(), &b.relay, &b.room, &ada(), true);
        let file = d.path().join(FILE);
        let first = std::fs::read(&file).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        heard(d.path(), &b.relay, &b.room, &ada(), true);
        assert_eq!(std::fs::read(&file).unwrap(), first);
        heard(d.path(), &b.relay, &b.room, &ada(), false);
        assert_ne!(
            std::fs::read(&file).unwrap(),
            first,
            "a different answer is saved"
        );
    }

    #[test]
    fn an_answer_counts_only_for_its_own_server_room_issuer_and_account() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        let b = moved();
        let other_issuer = Account {
            issuer: "https://other.example".into(),
            ..ada()
        };
        heard(d.path(), &b.relay, "r-old", &ada(), true);
        heard(d.path(), "https://old.example", &b.room, &ada(), true);
        heard(d.path(), &b.relay, &b.room, &other_issuer, true);
        let bea = Account {
            id: "user_bea".into(),
            ..ada()
        };
        heard(d.path(), &b.relay, &b.room, &bea, true);
        assert!(
            matches!(may_open_to(d.path(), "p", Some(&ada())), Access::Closed(_)),
            "no answer for this server, room, issuer and account"
        );
        assert_eq!(
            may_open_to(d.path(), "p", Some(&other_issuer)),
            Access::Open
        );
        heard(d.path(), &b.relay, &b.room, &ada(), true);
        assert_eq!(may_open_to(d.path(), "p", Some(&ada())), Access::Open);
        heard(d.path(), &b.relay, &b.room, &ada(), false);
        assert!(
            matches!(may_open_to(d.path(), "p", Some(&ada())), Access::Closed(_)),
            "a later answer replaces the earlier one"
        );
        let answers = saved(d.path()).answers;
        let mine: Vec<_> = answers
            .iter()
            .filter(|a| a.relay == b.relay && a.room == b.room && a.account == ada())
            .collect();
        assert_eq!(mine.len(), 1, "a later answer replaces the earlier one");
        assert!(!mine[0].member);
    }

    #[test]
    fn only_projects_with_a_move_record_can_be_closed() {
        let d = tempfile::tempdir().unwrap();
        assert!(closed(d.path()).is_empty());
        record(d.path(), "p", &moved());
        std::fs::write(d.path().join("project-server/q.json"), "not json").unwrap();
        let mut moving = moved();
        moving.moved = None;
        record(d.path(), "s", &moving);
        let shut = closed(d.path());
        assert_eq!(shut.get("q"), Some(&Why::RecordUnreadable));
        assert!(shut.contains_key("p"));
        assert!(!shut.contains_key("s"));
    }

    #[test]
    fn a_second_pass_for_a_data_folder_asks_nothing_while_one_runs_and_another_folders_does() {
        let (one, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        for d in [&one, &other] {
            record(d.path(), "p", &moved());
            save(d.path(), |s| s.account = Some(ada()));
        }
        let (inside, release) = (std::sync::mpsc::channel(), std::sync::mpsc::channel::<()>());
        let (tell_inside, wait_release) = (Mutex::new(inside.0), Mutex::new(release.1));
        let first = one.path().to_path_buf();
        let running = std::thread::spawn(move || {
            confirm(&first, &|| false, &|_, _| {
                let _ = lock(&tell_inside).send(());
                let _ = lock(&wait_release).recv();
                Err("offline".into())
            })
        });
        inside
            .1
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        let asked = std::cell::Cell::new(0);
        let count = |_: &Binding, _: &Account| {
            asked.set(asked.get() + 1);
            Err("offline".into())
        };
        confirm(one.path(), &|| false, &count);
        assert_eq!(asked.get(), 0, "the running pass answers for this folder");
        confirm(other.path(), &|| false, &count);
        assert_eq!(asked.get(), 1, "another folder's pass isn't held up");
        release.0.send(()).unwrap();
        running.join().unwrap();
        confirm(one.path(), &|| false, &count);
        assert_eq!(asked.get(), 2, "the next pass, once that one ended");
    }

    #[test]
    fn a_signed_in_member_with_no_saved_answer_gets_in_once_the_server_is_asked() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        record(d.path(), "q", &moved_to("r2"));
        std::fs::write(d.path().join("project-server/bad.json"), "not json").unwrap();
        save(d.path(), |s| s.account = Some(ada()));
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::NotConfirmed));
        let asked = std::cell::RefCell::new(Vec::new());
        // Offline: nothing changes, and it is asked again next time.
        confirm(d.path(), &|| false, &|b, _| {
            asked.borrow_mut().push(b.room.clone());
            Err("offline".into())
        });
        assert_eq!(
            *asked.borrow(),
            ["r1", "r2"],
            "the unreadable record names no server"
        );
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::NotConfirmed));
        confirm(d.path(), &|| false, &|b, _| Ok(b.room == "r1"));
        assert_eq!(may_open(d.path(), "p"), Access::Open);
        assert_eq!(may_open(d.path(), "q"), Access::Closed(Why::NotAMember));
        // Someone not a member is asked again, so being let in later opens it.
        asked.borrow_mut().clear();
        confirm(d.path(), &|| false, &|b, _| {
            asked.borrow_mut().push(b.room.clone());
            Ok(true)
        });
        assert_eq!(*asked.borrow(), ["r2"], "an open project isn't asked");
        assert_eq!(may_open(d.path(), "q"), Access::Open);
    }

    #[test]
    fn an_answer_counts_only_for_the_account_that_asked_while_it_is_still_signed_in() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        save(d.path(), |s| s.account = Some(ada()));
        let bea = Account {
            id: "user_bea".into(),
            ..ada()
        };
        // Bea signed in here while Ada's read was on its way: Ada's answer is dropped.
        confirm(d.path(), &|| false, &|_, who| {
            assert_eq!(who, &ada(), "asked with the account it is about");
            save(d.path(), |s| s.account = Some(bea.clone()));
            Ok(true)
        });
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::NotConfirmed));
        save(d.path(), |s| s.account = Some(ada()));
        assert_eq!(
            may_open(d.path(), "p"),
            Access::Closed(Why::NotConfirmed),
            "not saved for Ada"
        );
        // An answer the project server gave a request made with Bea's sign-in, read once Ada is back.
        said(d.path(), "https://relay.example", "r1", &bea, true);
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::NotConfirmed));
        said(d.path(), "https://relay.example", "r1", &ada(), true);
        assert_eq!(may_open(d.path(), "p"), Access::Open);
    }

    #[test]
    fn the_most_specific_project_folder_decides_and_an_open_one_wins_a_tie() {
        let d = tempfile::tempdir().unwrap();
        let closed = d.path().join("Closed");
        let open = closed.join("inner-open");
        std::fs::create_dir_all(&open).unwrap();
        std::os::unix::fs::symlink(&closed, d.path().join("link")).unwrap();
        let folders = vec![(closed.clone(), true), (open.clone(), false)];
        let at = |p: PathBuf| in_closed_folder(&p, &folders);
        assert!(at(closed.join("notes.pdf")));
        assert!(
            !at(open.join("notes.pdf")),
            "inside an open project's own folder"
        );
        assert!(at(d.path().join("link/notes.pdf")), "through a link");
        assert!(
            at(d.path().join("closed/notes.pdf")),
            "in other letter case"
        );
        assert!(at(open.join("../notes.pdf")), "out through ..");
        std::fs::write(d.path().join("shared.pdf"), "").unwrap();
        std::os::unix::fs::symlink(d.path().join("shared.pdf"), closed.join("spec.pdf")).unwrap();
        assert!(at(closed.join("spec.pdf")), "a link in it that leads out");
        assert!(!at(d.path().join("elsewhere.pdf")));
        let inner_first = vec![(open.clone(), false), (closed.clone(), true)];
        assert!(
            !in_closed_folder(&open.join("notes.pdf"), &inner_first),
            "the inner folder decides, listed first too"
        );
        let shared = vec![(closed.clone(), true), (closed.clone(), false)];
        assert!(
            !in_closed_folder(&closed.join("x"), &shared),
            "an open project shares it"
        );
        let shared = vec![(closed.clone(), false), (closed.clone(), true)];
        assert!(
            !in_closed_folder(&closed.join("x"), &shared),
            "in either order"
        );
    }

    /// What `ask_with` makes of a server that answers `status` and `body`.
    fn asked(status: &'static str, body: &'static str) -> (Result<bool, String>, usize) {
        // Ready for a second request, which a single ask never makes.
        let (url, seen) = crate::site_deploy::tests::relay(vec![(status, body), (status, body)]);
        let b = Binding {
            relay: url.clone(),
            ..moved()
        };
        let said = ask_with(&b, &url, crate::site_deploy::tests::token());
        let asked = seen.lock().unwrap().len();
        (said, asked)
    }

    #[test]
    fn a_read_of_the_project_says_a_member_and_not_member_or_erased_says_not_one() {
        assert_eq!(asked("200 OK", "[]"), (Ok(true), 1));
        let not = asked("403 Forbidden", r#"{"error":"not_member"}"#);
        assert_eq!(not, (Ok(false), 1));
        let erased = asked("410 Gone", r#"{"error":"project_erased"}"#);
        assert_eq!(erased, (Ok(false), 1));
    }

    #[test]
    fn a_refused_sign_in_or_a_server_error_decides_nothing_and_is_asked_once() {
        for (status, body) in [
            ("401 Unauthorized", r#"{"error":"unauthorized"}"#),
            ("500 Internal Server Error", r#"{"error":"broken"}"#),
            ("503 Service Unavailable", "{}"),
        ] {
            let (said, count) = asked(status, body);
            assert!(said.is_err(), "{status}");
            assert_eq!(count, 1, "{status}: the next check asks again");
        }
    }

    #[test]
    fn a_relay_this_app_doesnt_trust_is_never_sent_the_sign_in() {
        let (url, seen) = crate::site_deploy::tests::relay(vec![("200 OK", "[]")]);
        let b = Binding {
            relay: url,
            ..moved()
        };
        let token = crate::site_deploy::tests::token();
        assert_eq!(
            ask_with(&b, "https://relay.elsewhere.example", token),
            Err(crate::rooms::UNTRUSTED.to_string())
        );
        assert!(seen.lock().unwrap().is_empty());
    }

    #[test]
    fn projects_closing_together_reach_the_hooks_as_one_batch_and_a_reopening_as_the_next() {
        let dir = tempfile::tempdir().unwrap();
        let mine = |p: &str| p.starts_with("batch-test-");
        let (tell, heard) = std::sync::mpsc::channel::<Vec<(String, bool)>>();
        let tell = Mutex::new(tell);
        on_change(move |batch| {
            let ours: Vec<(String, bool)> = (batch.iter())
                .filter(|c| mine(&c.project))
                .map(|c| (c.project.clone(), c.closes()))
                .collect();
            if !ours.is_empty() {
                let _ = lock(&tell).send(ours);
            }
        });
        let next = || {
            heard
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap()
        };
        // Closed at launch: the window showed nothing of it, so nothing closes.
        close_for_test(dir.path(), "batch-test-c");
        settle(dir.path());
        assert_eq!(next(), vec![("batch-test-c".into(), false)]);
        close_for_test(dir.path(), "batch-test-a");
        close_for_test(dir.path(), "batch-test-b");
        settle(dir.path());
        assert_eq!(
            next(),
            vec![("batch-test-a".into(), true), ("batch-test-b".into(), true)]
        );
        std::fs::remove_file(dir.path().join("project-server/batch-test-b.json")).unwrap();
        settle(dir.path());
        assert_eq!(next(), vec![("batch-test-b".into(), false)]);
        // Nothing changed since: nothing more is told.
        settle(dir.path());
        assert!(heard
            .recv_timeout(std::time::Duration::from_millis(300))
            .is_err());
    }

    #[test]
    fn the_window_gets_nothing_that_names_a_closed_project() {
        let d = tempfile::tempdir().unwrap();
        let answer = serde_json::json!({
            "items": [
                {"project": "p-moved", "need": "answer"},
                {"project": "p-here", "need": "answer"},
                {"id": "P-MOVED.0123456789abcdef", "url": "https://x.example"},
                "p-moved",
                "p-here",
            ],
            "modes": {"p-moved": "auto", "p-here": "off"},
            "last": {"project": "p-moved", "cook": "ab"},
            "note": "nothing of either",
        });
        assert_eq!(hidden(d.path(), &answer), answer, "nothing is closed yet");
        close_for_test(d.path(), "p-moved");
        assert!(is_closed(d.path(), "p-moved"));
        assert!(!is_closed(d.path(), "p-here"));
        assert_eq!(
            hidden(d.path(), &answer),
            serde_json::json!({
                "items": [{"project": "p-here", "need": "answer"}, "p-here"],
                "modes": {"p-here": "off"},
                "last": null,
                "note": "nothing of either",
            })
        );
        assert_eq!(
            hidden(d.path(), serde_json::json!({"project": "p-moved"})),
            serde_json::Value::Null,
            "an answer about it alone is nothing"
        );
    }

    #[test]
    fn nobody_signed_in_asks_no_server() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        save(d.path(), |s| {
            s.account = Some(ada());
            s.ended = true;
        });
        confirm(d.path(), &|| false, &|_, _| {
            panic!("asked while signed out")
        });
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::SignedOut));
    }

    #[test]
    fn being_offline_or_a_sign_in_outage_never_closes_a_project_to_a_member() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        heard(d.path(), "https://relay.example", "r1", &ada(), true);
        // Launched with Clerk out of reach: auth hasn't said who is signed in, so the account
        // saved at the last sign-in counts.
        save(d.path(), |s| s.account = Some(ada()));
        assert_eq!(account(d.path()), Some(ada()));
        assert_eq!(may_open(d.path(), "p"), Access::Open);
        // Offline: the server can't be asked, and nothing it said before is forgotten.
        confirm(d.path(), &|| false, &|_, _| {
            Err("Yoke can't reach the project server.".into())
        });
        assert_eq!(may_open(d.path(), "p"), Access::Open);
    }

    #[test]
    fn another_account_on_this_mac_isnt_let_in_by_the_first_ones_answer() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        heard(d.path(), "https://relay.example", "r1", &ada(), true);
        let bea = Account {
            id: "user_bea".into(),
            ..ada()
        };
        save(d.path(), |s| s.account = Some(bea.clone()));
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::NotConfirmed));
        save(d.path(), |s| s.account = Some(ada()));
        assert_eq!(may_open(d.path(), "p"), Access::Open);
    }

    #[test]
    fn a_project_that_lives_on_this_mac_is_never_closed() {
        let d = tempfile::tempdir().unwrap();
        // No move record at all: signed out, or signed in as anyone.
        assert_eq!(may_open(d.path(), "local"), Access::Open);
        assert!(closed(d.path()).is_empty());
        save(d.path(), |s| {
            s.account = Some(ada());
            s.ended = true;
        });
        assert_eq!(may_open(d.path(), "local"), Access::Open);
    }

    #[test]
    fn no_server_is_asked_while_everything_is_stopped() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        save(d.path(), |s| s.account = Some(ada()));
        record(d.path(), "q", &moved_to("r2"));
        confirm(d.path(), &|| true, &|_, _| panic!("asked while stopped"));
        // Stop pressed during the first ask: the second project isn't asked.
        let (asked, stop) = (std::cell::Cell::new(0), std::cell::Cell::new(false));
        confirm(d.path(), &|| stop.get(), &|_, _| {
            asked.set(asked.get() + 1);
            stop.set(true);
            Err("stopped meanwhile".into())
        });
        assert_eq!(asked.get(), 1, "Stop ends the pass");
        stop.set(false);
        confirm(d.path(), &|| stop.get(), &|_, _| {
            asked.set(asked.get() + 1);
            Ok(true)
        });
        assert_eq!(asked.get(), 3, "both asked once Resume is pressed");
    }

    fn moved_to(room: &str) -> Binding {
        Binding {
            room: room.into(),
            ..moved()
        }
    }

    #[test]
    fn the_saved_file_holds_ids_and_answers_only() {
        let d = tempfile::tempdir().unwrap();
        heard(d.path(), "https://relay.example", "r1", &ada(), true);
        let text = std::fs::read_to_string(d.path().join(FILE)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        let mut keys: Vec<_> = v["answers"][0]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        keys.sort();
        assert_eq!(keys, ["account", "at", "member", "relay", "room"]);
    }
}
