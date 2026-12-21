//! Whether the account signed in on this Mac may open a project now. A project that lives on this
//! Mac always may. One that moved to its project server may only for an account that server has
//! said is a member, and never while signed out.
//!
//! The answer never uses the network and never waits on the sign-in lock, so the window can ask it
//! before every command. What the server last said is kept in `project-access.json`, by server,
//! room, sign-in issuer and account, so being offline or a sign-in outage never closes a project to
//! someone it has let in. Only signing out, an ended session or the server's own `not_member`
//! closes it.

use std::collections::BTreeMap;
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
/// Called with each project whose access changed: `None` when it opened.
type Hook = Arc<dyn Fn(&str, Option<Why>) + Send + Sync>;
static HOOKS: Mutex<Vec<Hook>> = Mutex::new(Vec::new());
/// Each project's access as last told to the hooks, per data folder.
static TOLD: Mutex<BTreeMap<PathBuf, BTreeMap<String, Why>>> = Mutex::new(BTreeMap::new());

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

fn save(dir: &Path, change: impl FnOnce(&mut Saved)) {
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
    let answers = saved(dir).answers;
    decide(
        server_move::read(dir, project),
        account(dir).as_ref(),
        &|b, who| {
            answers
                .iter()
                .find(|a| a.relay == b.relay && a.room == b.room && a.account == *who)
                .map(|a| a.member)
        },
    )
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

/// Each project with a move record, by its file's name, readable or not. The folder is
/// `server_move`'s.
fn recorded(dir: &Path) -> Vec<String> {
    let Ok(files) = std::fs::read_dir(dir.join("project-server")) else {
        return Vec::new();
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
        check(&dir, stopped(), &ask_server);
        std::thread::sleep(CONFIRM_EVERY);
    });
}

/// Adds a hook, called off the window's thread and holding no lock of Yoke's, whenever a project
/// closes or opens. It can be called twice for the same state.
pub fn on_change(hook: impl Fn(&str, Option<Why>) + Send + Sync + 'static) {
    lock(&HOOKS).push(Arc::new(hook));
}

/// Tells the hooks about each project whose access changed since they last heard.
pub fn settle(dir: &Path) {
    let now = closed(dir);
    let changes: Vec<(String, Option<Why>)> = {
        let mut told = lock(&TOLD);
        let first = !told.contains_key(dir);
        let before = told.entry(dir.to_path_buf()).or_default();
        let mut changes: Vec<_> = now
            .iter()
            .filter(|(p, why)| before.get(*p) != Some(*why))
            .map(|(p, why)| (p.clone(), Some(*why)))
            .collect();
        changes.extend(
            before
                .keys()
                .filter(|p| !now.contains_key(*p))
                .map(|p| (p.clone(), None)),
        );
        // At launch each moved project is told once, open ones too.
        if first {
            for p in recorded(dir) {
                if !now.contains_key(&p) {
                    changes.push((p, None));
                }
            }
        }
        *before = now;
        changes
    };
    if changes.is_empty() {
        return;
    }
    let hooks = lock(&HOOKS).clone();
    // one-shot: tells the hooks of one change, which may use the Keychain and the disk
    std::thread::spawn(move || {
        for (project, why) in changes {
            for hook in &hooks {
                hook(&project, why);
            }
        }
    });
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
        std::thread::spawn(move || check(&dir, stopped(), &ask_server));
    }
    changed();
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
pub fn confirm(dir: &Path, ask: &dyn Fn(&Binding) -> Result<bool, String>) {
    let Some(who) = account(dir) else {
        return;
    };
    for (project, why) in closed(dir) {
        if !matches!(why, Why::NotConfirmed | Why::NotAMember) {
            continue;
        }
        let Ok(Some(b)) = server_move::read(dir, &project) else {
            continue;
        };
        if let Ok(member) = ask(&b) {
            heard(dir, &b.relay, &b.room, &who, member);
        }
    }
}

/// One of the app's checks: none while everything is stopped.
fn check(dir: &Path, stopped: bool, ask: &dyn Fn(&Binding) -> Result<bool, String>) {
    if !stopped {
        confirm(dir, ask);
    }
}

/// How often `confirm` asks again, while a project stays closed to someone signed in.
pub const CONFIRM_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

/// `confirm`'s `ask` for the app: reads the project's channels, which only a member may, with the
/// sign-in of whoever is signed in here.
pub fn ask_server(b: &Binding) -> Result<bool, String> {
    use crate::project_tasks::Server;
    if !crate::relay::trusted(&b.relay, &crate::relay::base()) {
        return Err(crate::rooms::UNTRUSTED.into());
    }
    let server = crate::project_tasks::Project::new(&b.relay, &b.room, crate::relay::clerk_token());
    match server.ask("GET", "/channels", None) {
        Ok(_) => Ok(true),
        Err(r) if matches!(r.code.as_deref(), Some("not_member" | "project_erased")) => Ok(false),
        Err(r) => Err(r.why),
    }
}

/// What the server of `relay`'s `room` just said about the account signed in here, for the app's
/// own data folder. Nothing is saved before the app opens it, or while nobody is signed in.
pub fn server_said(relay: &str, room: &str, member: bool) {
    let Some(dir) = HOME.get() else {
        return;
    };
    if let Some(account) = account(dir) {
        heard(dir, relay, room, &account, member);
    }
}

/// What the server of `relay`'s `room` said about `account`: a member when a read of the project's
/// own contents succeeded, not one when it answered `not_member`.
pub fn heard(dir: &Path, relay: &str, room: &str, account: &Account, member: bool) {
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
        let answers = saved(d.path()).answers;
        let find = |who: &Account| {
            answers
                .iter()
                .find(|a| a.relay == b.relay && a.room == b.room && a.account == *who)
                .map(|a| a.member)
        };
        assert_eq!(
            find(&ada()),
            None,
            "no answer for this server, room and account"
        );
        heard(d.path(), &b.relay, &b.room, &ada(), true);
        heard(d.path(), &b.relay, &b.room, &ada(), false);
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
    fn a_signed_in_member_with_no_saved_answer_gets_in_once_the_server_is_asked() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        record(d.path(), "q", &moved_to("r2"));
        std::fs::write(d.path().join("project-server/bad.json"), "not json").unwrap();
        save(d.path(), |s| s.account = Some(ada()));
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::NotConfirmed));
        let asked = std::cell::RefCell::new(Vec::new());
        // Offline: nothing changes, and it is asked again next time.
        confirm(d.path(), &|b| {
            asked.borrow_mut().push(b.room.clone());
            Err("offline".into())
        });
        assert_eq!(
            *asked.borrow(),
            ["r1", "r2"],
            "the unreadable record names no server"
        );
        assert_eq!(may_open(d.path(), "p"), Access::Closed(Why::NotConfirmed));
        confirm(d.path(), &|b| Ok(b.room == "r1"));
        assert_eq!(may_open(d.path(), "p"), Access::Open);
        assert_eq!(may_open(d.path(), "q"), Access::Closed(Why::NotAMember));
        // Someone not a member is asked again, so being let in later opens it.
        asked.borrow_mut().clear();
        confirm(d.path(), &|b| {
            asked.borrow_mut().push(b.room.clone());
            Ok(true)
        });
        assert_eq!(*asked.borrow(), ["r2"], "an open project isn't asked");
        assert_eq!(may_open(d.path(), "q"), Access::Open);
    }

    #[test]
    fn nobody_signed_in_asks_no_server() {
        let d = tempfile::tempdir().unwrap();
        record(d.path(), "p", &moved());
        save(d.path(), |s| {
            s.account = Some(ada());
            s.ended = true;
        });
        confirm(d.path(), &|_| panic!("asked while signed out"));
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
        confirm(d.path(), &|_| {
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
        check(d.path(), true, &|_| panic!("asked while stopped"));
        let asked = std::cell::Cell::new(0);
        check(d.path(), false, &|_| {
            asked.set(asked.get() + 1);
            Ok(true)
        });
        assert_eq!(asked.get(), 1, "asked once Resume is pressed");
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
