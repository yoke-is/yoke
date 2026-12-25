//! The human each agent belongs to, kept in Yoke's `owners.json`. Kitchen has
//! no owner of its own, so Yoke records one the first time it sees a cook (or
//! when its Add agent hires one) and never recomputes it: who is signed in
//! later doesn't change whose agent an existing cook is.
//!
//! Owner is whose agent it is (whose login and Mac it runs on). Who asked for
//! a piece of work is a different fact, carried by the chat message's author.

use crate::auth::{AuthError, LocalUser, Person};
use crate::bridge::{KitchenBridge, KitchenStatus, Result};
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::time::{SystemTime, UNIX_EPOCH};

const FILE: &str = "owners.json";
/// Each answer to "are these agents yours?", and each one taken back.
const CLAIMS_LOG: &str = "owner-claims.jsonl";

/// A person as an owner: their Yoke account, or with no sign-in, this Mac's
/// account (`user_id` unset).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Who {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
}

/// How an owner was recorded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum How {
    /// Yoke's Add agent hired the cook while this person used Yoke.
    Hired,
    /// The cook was already in the kitchen when Yoke first saw it.
    FirstSeen,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Owner {
    #[serde(flatten)]
    pub who: Who,
    pub how: How,
    /// Unix seconds when it was recorded.
    pub since: u64,
}

/// Project id → cook name → owner, for the cooks there now; and each
/// project's earlier owners, kept as the audit trail of whose agent did what.
/// Nothing in the app reads `past` yet: it is for a person reading the file.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Owners {
    #[serde(default)]
    pub projects: BTreeMap<String, BTreeMap<String, Owner>>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub past: BTreeMap<String, Vec<Past>>,
    /// Account id → the address Clerk last said it had verified, for each account signed in here;
    /// empty for one that never had any, or whose address hasn't been read yet. Every account
    /// recorded as an owner gets an entry with it, so one without was last here before these were kept.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub accounts: BTreeMap<String, String>,
    /// Account id → what the person signed in under it said of other accounts that go by their
    /// name ([`claim`]), so each is asked about once.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub claims: BTreeMap<String, BTreeMap<String, Claim>>,
}

/// Someone's answer to whether another account's agents are theirs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claim {
    pub yours: bool,
    /// Unix seconds when they answered.
    pub at: u64,
}

/// An owner record that no longer names a current cook: the cook was
/// retired, its name was hired again, or its project was removed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Past {
    pub cook: String,
    #[serde(flatten)]
    pub owner: Owner,
    /// Unix seconds when it stopped being current.
    pub until: u64,
}

/// What the window shows for an agent's owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OwnerView {
    pub name: String,
    /// Host-window identity comparison only; room snapshots remove this field.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
    /// True when the name is this Mac's account, not a Yoke sign-in.
    pub this_mac: bool,
}

impl From<&Owner> for OwnerView {
    fn from(o: &Owner) -> Self {
        OwnerView {
            name: o.who.name.clone(),
            user_id: o.who.user_id.clone(),
            this_mac: o.who.user_id.is_none(),
        }
    }
}

pub fn load(store: &Store) -> Result<Owners> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Give every agent in `st` its owner, recording one for each cook seen here
/// for the first time. `who` is asked at most once, only when a cook is new,
/// and never while the store is locked (it may ask Clerk over the network);
/// `None` (the person can't be told right now) leaves new cooks without an
/// owner until a later call.
pub fn stamp(
    store: &Store,
    project: &str,
    st: &mut KitchenStatus,
    who: impl FnOnce() -> Option<Who>,
) -> Result<()> {
    let unknown = |all: &Owners| {
        let known = all.projects.get(project);
        st.agents
            .iter()
            .any(|a| known.is_none_or(|k| !k.contains_key(&a.name)))
    };
    // `write_json` writes a temp file and renames it, so an unlocked read sees
    // a whole file.
    let mut all = load(store)?;
    if unknown(&all) {
        if let Some(who) = who() {
            let _g = store.lock();
            // Another call may have recorded some of them meanwhile: theirs stand.
            // A cook retired while `who` was asked still gets an owner here; it
            // lasts only until a cook of that name is hired or retired again.
            all = load(store)?;
            note_account(&mut all, &who);
            let names = all.projects.entry(project.to_string()).or_default();
            let since = now();
            for a in &st.agents {
                names.entry(a.name.clone()).or_insert_with(|| Owner {
                    who: who.clone(),
                    how: How::FirstSeen,
                    since,
                });
            }
            write_json(&store.dir().join(FILE), &all)?;
        }
    }
    if let Some(names) = all.projects.get(project) {
        for a in &mut st.agents {
            a.owner = names.get(&a.name).map(OwnerView::from);
        }
    }
    Ok(())
}

/// A project's `st` as this window gets it: each owner that is an earlier account of `me`, the
/// signed-in person, marked with their id now (`same_as`), and each one to ask them about (`ask`).
pub fn for_window(
    store: &Store,
    st: KitchenStatus,
    me: Option<&Person>,
) -> Result<serde_json::Value> {
    let mut v = serde_json::to_value(st).map_err(std::io::Error::other)?;
    if let Some(me) = me {
        // The mark only groups agents under a name: never fail the status for it.
        if let Err(e) = mark_earlier_accounts(store, me, &mut v) {
            eprintln!("yoke: couldn't tell which owners are the same person: {e}");
        }
    }
    Ok(v)
}

/// Someone's account id changes when they sign in through another Clerk instance or make their
/// account again. An earlier account is theirs when it signed in on this Mac (every account in
/// `owners.json` did, see `current`) under the address Clerk says `me` has verified, or when they
/// said it is ([`claim`]). A shown name proves nothing: with nothing else to go by, it is a reason
/// to ask them. Only whose name agents show under may rest on one (see `named`); what may be done
/// with them never does ([`stamp_mine`]). An owner's record never changes.
fn earlier_accounts(store: &Store, me: &Person) -> Result<Earlier> {
    let email = if me.email_verified {
        me.email.trim()
    } else {
        ""
    };
    let mut all = load(store)?;
    let known = all.accounts.get(&me.user_id);
    if known.is_none_or(|k| !email.is_empty() && k != email) {
        let keep = |all: &mut Owners| all.accounts.insert(me.user_id.clone(), email.to_string());
        edit(store, |saved| drop(keep(saved)))?;
        keep(&mut all);
    }
    Ok(earlier_in(&all, me, email))
}

/// [`earlier_accounts`] in the records read, `email` being the address `me` has verified, or empty.
fn earlier_in(all: &Owners, me: &Person, email: &str) -> Earlier {
    let not_now = |id: &&String| **id != me.user_id;
    let verified: BTreeSet<String> = (all.accounts.iter())
        .filter(|(_, address)| !email.is_empty() && address.eq_ignore_ascii_case(email))
        .map(|(id, _)| id)
        .filter(not_now)
        .cloned()
        .collect();
    // What they said under an account proven to be theirs stands; what they say now goes over it.
    let said: BTreeMap<&String, bool> = (verified.iter().chain([&me.user_id]))
        .filter_map(|by| all.claims.get(by))
        .flat_map(|c| c.iter().map(|(id, c)| (id, c.yours)))
        .collect();
    let owners = || {
        let current = all.projects.values().flat_map(BTreeMap::values);
        current.chain(all.past.values().flatten().map(|p| &p.owner))
    };
    let goes_by = |name: &str| {
        let name = name.trim().to_lowercase();
        owners()
            .filter(|o| !name.is_empty() && o.who.name.trim().to_lowercase() == name)
            .filter_map(|o| o.who.user_id.as_ref())
            .filter(not_now)
            .filter(|id| !said.contains_key(id))
            .cloned()
            .collect::<BTreeSet<_>>()
    };
    let by_address = goes_by(email);
    let ask = (goes_by(&me.name).union(&by_address))
        .filter(|id| !verified.contains(*id))
        // An address saved for it is someone else's: more than a name to go by.
        .filter(|id| all.accounts.get(*id).is_none_or(String::is_empty))
        .cloned()
        .collect();
    // An account last here before addresses were kept is known only by its owner records, which
    // hold its address when it had no name. A person can also type an address as their name, so
    // this can be wrong; it never applies to an account recorded since, address read or not.
    let named = (by_address.into_iter())
        .filter(|id| !all.accounts.contains_key(id))
        .collect();
    let yes = said.iter().filter(|(_, yours)| **yours).map(|(id, _)| *id);
    let proven = (verified.iter())
        .filter(|id| said.get(id) != Some(&false))
        .chain(yes.filter(not_now))
        .cloned()
        .collect();
    Earlier { proven, named, ask }
}

/// The ids of someone's earlier accounts ([`earlier_accounts`]).
#[derive(Default)]
struct Earlier {
    /// Clerk verified the address they have now for these too, while they were signed in here, or
    /// they said these are theirs.
    proven: BTreeSet<String>,
    /// Known only by a shown name that reads as that address, which anyone could have typed.
    named: BTreeSet<String>,
    /// Known only by a shown name, and not asked about yet.
    ask: BTreeSet<String>,
}

/// The accounts of `me` that agents here are recorded under: the one they use now and their earlier
/// ones, as the window marks them (`same_as`).
pub fn accounts_of(store: &Store, me: &Person) -> BTreeSet<String> {
    let earlier = earlier_accounts(store, me).unwrap_or_else(|e| {
        eprintln!("yoke: couldn't tell which owners are the same person: {e}");
        Earlier::default()
    });
    (earlier.proven.into_iter())
        .chain(earlier.named)
        .chain([me.user_id.clone()])
        .collect()
}

/// The host's accounts for a room ([`accounts_of`]). When their profile can't be read now, this Mac
/// still knows which account is signed in and the address saved for it. `None` when no one is
/// signed in, or this Mac can't tell who.
pub fn host_accounts(
    store: &Store,
    signed_in: &std::result::Result<Option<Person>, AuthError>,
    local: impl FnOnce() -> LocalUser,
) -> Option<BTreeSet<String>> {
    match signed_in {
        Ok(me) => me.as_ref().map(|me| accounts_of(store, me)),
        Err(_) => {
            let LocalUser::Known(id) = local() else {
                return None;
            };
            let saved = load(store).unwrap_or_default().accounts.remove(&id);
            let me = Person {
                user_id: id,
                email: saved.unwrap_or_default(),
                email_verified: true,
                name: String::new(),
                photo: None,
                org: None,
                org_name: None,
            };
            Some(accounts_of(store, &me))
        }
    }
}

fn mark_earlier_accounts(store: &Store, me: &Person, v: &mut serde_json::Value) -> Result<()> {
    let theirs = earlier_accounts(store, me)?;
    for a in v["agents"].as_array_mut().into_iter().flatten() {
        let Some(id) = a["owner"]["user_id"].as_str().map(String::from) else {
            continue;
        };
        if theirs.proven.contains(&id) || theirs.named.contains(&id) {
            a["owner"]["same_as"] = me.user_id.as_str().into();
        }
        if theirs.ask.contains(&id) {
            a["owner"]["ask"] = me.user_id.as_str().into();
        }
    }
    Ok(())
}

/// Keep what the signed-in person answered when asked whether the agents recorded under account
/// `was` are theirs; `None` takes their answer back, so they are asked again. `me` is the account
/// the window asked: with another signed in since, nothing is kept. Only an account they are asked
/// about takes an answer, so none makes an agent theirs that has nothing linking it to them.
pub fn claim(store: &Store, me: &str, was: &str, yours: Option<bool>) -> Result<()> {
    let refused = |why: &str| std::io::Error::other(why.to_string());
    let who = known_person()
        .filter(|p| p.user_id == me)
        .ok_or_else(|| refused("You signed in to another account since this was asked."))?;
    let email = if who.email_verified {
        who.email.trim()
    } else {
        ""
    };
    let _g = store.lock();
    let mut all = load(store)?;
    let at = now();
    let answers = all.claims.get(me);
    let undo = match yours {
        Some(yours) if answers.and_then(|c| c.get(was)).map(|c| c.yours) == Some(yours) => {
            return Ok(())
        }
        Some(yours) => {
            if !earlier_in(&all, &who, email).ask.contains(was) {
                return Err(refused("These agents aren't waiting for an answer any more.").into());
            }
            let answers = all.claims.entry(me.to_string()).or_default();
            answers.insert(was.to_string(), Claim { yours, at });
            "take the answer back, and Yoke asks again"
        }
        None => {
            let Some(old) = all.claims.get_mut(me).and_then(|c| c.remove(was)) else {
                return Ok(());
            };
            all.claims.retain(|_, c| !c.is_empty());
            if old.yours {
                "answer yes again"
            } else {
                "answer no again"
            }
        }
    };
    let line =
        serde_json::json!({ "at": at, "by": me, "account": was, "yours": yours, "undo": undo });
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(CLAIMS_LOG))?;
    writeln!(log, "{line}")?;
    write_json(&store.dir().join(FILE), &all)?;
    Ok(())
}

/// [`stamp`] for the usage-limit mover, which moves only the signed-in person's agents: one
/// recorded under an earlier account of theirs counts as theirs now, so signing in under a new
/// account id doesn't leave their agents stuck on a full login. That takes the same address verified
/// for both accounts, or their yes when asked ([`claim`]): a shown name alone never makes someone's
/// agent theirs. Reads who is signed in from memory, so ask [`current`] first. A new agent gets no owner here.
pub fn stamp_mine(store: &Store, project: &str, st: &mut KitchenStatus) -> Result<()> {
    stamp(store, project, st, || None)?;
    let Some(me) = known_person() else {
        return Ok(());
    };
    let theirs = match earlier_accounts(store, &me) {
        Ok(ids) => ids.proven,
        // Their agents recorded under the account signed in now still move.
        Err(e) => {
            eprintln!("yoke: couldn't tell which owners are the same person: {e}");
            return Ok(());
        }
    };
    for owner in st.agents.iter_mut().filter_map(|a| a.owner.as_mut()) {
        if owner.user_id.as_ref().is_some_and(|id| theirs.contains(id)) {
            owner.user_id = Some(me.user_id.clone());
        }
    }
    Ok(())
}

/// Record `who` as the owner of `cook`, just hired by Yoke's Add agent. A
/// name hired again is a new agent: any earlier owner moves to the past, and
/// with the person unknown (`None`) the cook has no owner until it is next seen.
pub fn hired(store: &Store, project: &str, cook: &str, who: Option<Who>) -> Result<()> {
    edit(store, |all| {
        archive(all, project, cook);
        if let Some(who) = who {
            note_account(all, &who);
            all.projects.entry(project.to_string()).or_default().insert(
                cook.to_string(),
                Owner {
                    who,
                    how: How::Hired,
                    since: now(),
                },
            );
        }
    })
}

/// Move a retired cook's owner to the past, so a later cook given its name
/// doesn't inherit it and what the retired one did still traces to a person.
pub fn retired(store: &Store, project: &str, cook: &str) -> Result<()> {
    edit(store, |all| archive(all, project, cook))
}

/// A removed project's owners move to the past.
pub fn forget_project(store: &Store, project: &str) -> Result<()> {
    edit(store, |all| {
        let cooks: Vec<String> = all
            .projects
            .get(project)
            .map(|n| n.keys().cloned().collect())
            .unwrap_or_default();
        for cook in cooks {
            archive(all, project, &cook);
        }
    })
}

/// Give `who`'s account its entry in `accounts`, leaving an address already there.
fn note_account(all: &mut Owners, who: &Who) {
    if let Some(id) = &who.user_id {
        all.accounts.entry(id.clone()).or_default();
    }
}

fn archive(all: &mut Owners, project: &str, cook: &str) {
    let Some(names) = all.projects.get_mut(project) else {
        return;
    };
    if let Some(owner) = names.remove(cook) {
        all.past.entry(project.to_string()).or_default().push(Past {
            cook: cook.to_string(),
            owner,
            until: now(),
        });
    }
    if names.is_empty() {
        all.projects.remove(project);
    }
}

fn edit(store: &Store, change: impl FnOnce(&mut Owners)) -> Result<()> {
    let _g = store.lock();
    let mut all = load(store)?;
    let before = all.clone();
    change(&mut all);
    if all != before {
        write_json(&store.dir().join(FILE), &all)?;
    }
    Ok(())
}

/// Who uses Yoke now, as an owner: the signed-in person, or with no sign-in
/// (or none set up in this build) this Mac's account. `None` when sign-in
/// can't be read right now, so a passing fault never records the wrong owner.
pub fn current(b: &KitchenBridge) -> Option<Who> {
    #[cfg(test)]
    if let Some(p) = known_person() {
        return from_sign_in(Ok(Some(p)), &b.host_author().name);
    }
    from_sign_in(crate::auth::person(), &b.host_author().name)
}

fn known_person() -> Option<Person> {
    #[cfg(test)]
    if let Some(p) = tests::SIGNED_IN.with(|p| p.borrow().clone()) {
        return Some(p);
    }
    crate::auth::known_person()
}

fn from_sign_in(
    signed_in: std::result::Result<Option<Person>, AuthError>,
    mac: &str,
) -> Option<Who> {
    match signed_in {
        Ok(Some(p)) => {
            let name = [p.name.trim(), p.email.trim()]
                .into_iter()
                .find(|n| !n.is_empty())
                .unwrap_or(mac.trim());
            (!name.is_empty()).then(|| Who {
                name: name.to_string(),
                user_id: Some(p.user_id),
            })
        }
        Ok(None) | Err(AuthError::SignedOut | AuthError::NotConfigured(_)) => {
            let mac = mac.trim();
            (!mac.is_empty()).then(|| Who {
                name: mac.to_string(),
                user_id: None,
            })
        }
        Err(_) => None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::bridge::AgentState;
    use std::cell::{Cell, RefCell};

    thread_local! {
        /// Who is signed in, for a test on this thread.
        pub(crate) static SIGNED_IN: RefCell<Option<Person>> = const { RefCell::new(None) };
    }

    fn store() -> (tempfile::TempDir, Store) {
        let d = tempfile::tempdir().unwrap();
        let s = Store::new(d.path().to_path_buf());
        (d, s)
    }

    fn status(names: &[&str]) -> KitchenStatus {
        KitchenStatus {
            kitchen_id: "k".into(),
            agents: names
                .iter()
                .map(|n| AgentState {
                    name: (*n).into(),
                    ..AgentState::default()
                })
                .collect(),
        }
    }

    fn signed_in(name: &str) -> Who {
        Who {
            name: name.into(),
            user_id: Some(format!("user_{name}")),
        }
    }

    fn mac(name: &str) -> Who {
        Who {
            name: name.into(),
            user_id: None,
        }
    }

    fn owners(st: &KitchenStatus) -> Vec<Option<OwnerView>> {
        st.agents.iter().map(|a| a.owner.clone()).collect()
    }

    #[test]
    fn the_window_keeps_the_owner_identity_when_display_names_match() {
        let (_d, s) = store();
        let mut st = status(&["eng1"]);
        stamp(&s, "p", &mut st, || Some(signed_in("DROdio"))).unwrap();
        let view = serde_json::to_value(&st.agents[0].owner).unwrap();
        assert_eq!(view["user_id"], "user_DROdio");
    }

    #[test]
    fn first_seen_cooks_get_the_person_and_keep_them_across_a_reload() {
        let (_d, s) = store();
        let mut st = status(&["sous", "eng1"]);
        stamp(&s, "p", &mut st, || Some(signed_in("DROdio"))).unwrap();
        let view = Some(OwnerView {
            name: "DROdio".into(),
            user_id: Some("user_DROdio".into()),
            this_mac: false,
        });
        assert_eq!(owners(&st), vec![view.clone(), view.clone()]);

        // A fresh store on the same folder: what a restart sees.
        let again = Store::new(s.dir().to_path_buf());
        let mut st = status(&["sous", "eng1"]);
        stamp(&again, "p", &mut st, || {
            panic!("nobody new: no need to ask")
        })
        .unwrap();
        assert_eq!(owners(&st), vec![view.clone(), view]);
        let rec = &load(&again).unwrap().projects["p"]["eng1"];
        assert_eq!(rec.how, How::FirstSeen);
        assert_eq!(rec.who.user_id.as_deref(), Some("user_DROdio"));
    }

    #[test]
    fn a_later_sign_in_as_someone_else_does_not_change_an_existing_owner() {
        let (_d, s) = store();
        stamp(&s, "p", &mut status(&["eng1"]), || {
            Some(signed_in("DROdio"))
        })
        .unwrap();
        let mut st = status(&["eng1", "eng2"]);
        stamp(&s, "p", &mut st, || Some(signed_in("Pat"))).unwrap();
        let names: Vec<_> = owners(&st).into_iter().map(|o| o.unwrap().name).collect();
        assert_eq!(names, ["DROdio", "Pat"]);
    }

    #[test]
    fn without_a_sign_in_the_owner_is_this_macs_account() {
        let (_d, s) = store();
        let mut st = status(&["eng1"]);
        stamp(&s, "p", &mut st, || Some(mac("Dan Rodio"))).unwrap();
        assert_eq!(
            owners(&st),
            vec![Some(OwnerView {
                name: "Dan Rodio".into(),
                user_id: None,
                this_mac: true
            })]
        );
    }

    #[test]
    fn when_the_person_cant_be_told_nothing_is_recorded_and_the_next_call_tries_again() {
        let (_d, s) = store();
        let mut st = status(&["eng1"]);
        stamp(&s, "p", &mut st, || None).unwrap();
        assert_eq!(owners(&st), vec![None]);
        assert!(load(&s).unwrap().projects.is_empty());
        let asked = Cell::new(0);
        stamp(&s, "p", &mut st, || {
            asked.set(asked.get() + 1);
            Some(signed_in("DROdio"))
        })
        .unwrap();
        assert_eq!(asked.get(), 1);
        assert_eq!(st.agents[0].owner.as_ref().unwrap().name, "DROdio");
    }

    #[test]
    fn projects_keep_separate_owners_and_a_removed_projects_go_to_the_past() {
        let (_d, s) = store();
        stamp(&s, "a", &mut status(&["eng1"]), || {
            Some(signed_in("DROdio"))
        })
        .unwrap();
        stamp(&s, "b", &mut status(&["eng1"]), || Some(signed_in("Pat"))).unwrap();
        forget_project(&s, "a").unwrap();
        let all = load(&s).unwrap();
        assert!(!all.projects.contains_key("a"));
        assert_eq!(all.projects["b"]["eng1"].who.name, "Pat");
        // Removed, the project's agents still trace to their person.
        assert_eq!(all.past["a"][0].cook, "eng1");
        assert_eq!(all.past["a"][0].owner.who.name, "DROdio");
    }

    #[test]
    fn a_cook_hired_in_yoke_is_recorded_as_hired_and_replaces_an_old_owner_of_the_name() {
        let (_d, s) = store();
        stamp(&s, "p", &mut status(&["eng1"]), || {
            Some(signed_in("DROdio"))
        })
        .unwrap();
        hired(&s, "p", "eng1", Some(signed_in("Pat"))).unwrap();
        let rec = &load(&s).unwrap().projects["p"]["eng1"];
        assert_eq!((rec.who.name.as_str(), rec.how), ("Pat", How::Hired));
        let mut st = status(&["eng1"]);
        stamp(&s, "p", &mut st, || panic!("known cook")).unwrap();
        assert_eq!(st.agents[0].owner.as_ref().unwrap().name, "Pat");
    }

    #[test]
    fn a_hire_by_an_unknown_person_or_a_retire_leaves_no_old_owner_for_the_name() {
        let (_d, s) = store();
        stamp(&s, "p", &mut status(&["eng1", "eng2"]), || {
            Some(signed_in("DROdio"))
        })
        .unwrap();
        hired(&s, "p", "eng1", None).unwrap();
        retired(&s, "p", "eng2").unwrap();
        let mut st = status(&["eng1", "eng2"]);
        stamp(&s, "p", &mut st, || None).unwrap();
        assert_eq!(owners(&st), vec![None, None]);
        // Once the person can be told again, the cooks get them as first seen.
        stamp(&s, "p", &mut st, || Some(signed_in("Pat"))).unwrap();
        assert_eq!(load(&s).unwrap().projects["p"]["eng1"].how, How::FirstSeen);
        retired(&s, "p", "eng1").unwrap();
        retired(&s, "p", "eng2").unwrap();
        assert!(load(&s).unwrap().projects.is_empty());
    }

    #[test]
    fn a_retired_or_replaced_cook_keeps_its_owner_in_the_past() {
        let (_d, s) = store();
        stamp(&s, "p", &mut status(&["eng1", "eng2"]), || {
            Some(signed_in("DROdio"))
        })
        .unwrap();
        retired(&s, "p", "eng1").unwrap();
        hired(&s, "p", "eng2", Some(signed_in("Pat"))).unwrap();
        hired(&s, "p", "eng2", None).unwrap();
        // Retiring a name with no owner now adds nothing.
        retired(&s, "p", "eng1").unwrap();
        let all = Store::new(s.dir().to_path_buf());
        let past: Vec<_> = load(&all).unwrap().past["p"]
            .iter()
            .map(|p| (p.cook.clone(), p.owner.who.name.clone(), p.owner.how))
            .collect();
        assert_eq!(
            past,
            [
                ("eng1".to_string(), "DROdio".to_string(), How::FirstSeen),
                ("eng2".to_string(), "DROdio".to_string(), How::FirstSeen),
                ("eng2".to_string(), "Pat".to_string(), How::Hired),
            ]
        );
        assert!(load(&all).unwrap().projects.is_empty());
    }

    #[test]
    fn the_person_is_asked_without_the_store_locked() {
        let (_d, s) = store();
        stamp(&s, "p", &mut status(&["eng1"]), || {
            assert!(!s.is_locked(), "the store was locked while asking who");
            Some(signed_in("DROdio"))
        })
        .unwrap();
    }

    fn person(name: &str, email: &str) -> Person {
        Person {
            user_id: "user_1".into(),
            name: name.into(),
            email: email.into(),
            email_verified: true,
            photo: None,
            org: None,
            org_name: None,
        }
    }

    #[test]
    fn the_owner_is_the_signed_in_person_else_this_macs_account_else_unknown_for_now() {
        let got = from_sign_in(Ok(Some(person("DROdio", "d@x"))), "Dan Rodio");
        assert_eq!(got, Some(signed_in_as("DROdio", "user_1")));
        let got = from_sign_in(Ok(Some(person(" ", "d@x"))), "Dan Rodio");
        assert_eq!(got, Some(signed_in_as("d@x", "user_1")));
        assert_eq!(from_sign_in(Ok(None), "Dan Rodio"), Some(mac("Dan Rodio")));
        assert_eq!(
            from_sign_in(Err(AuthError::SignedOut), "Dan Rodio"),
            Some(mac("Dan Rodio"))
        );
        assert_eq!(
            from_sign_in(
                Err(AuthError::NotConfigured("no issuer".into())),
                "Dan Rodio"
            ),
            Some(mac("Dan Rodio"))
        );
        // Clerk unreachable: don't guess, try again on the next read.
        assert_eq!(
            from_sign_in(Err(AuthError::Failed("offline".into())), "Dan Rodio"),
            None
        );
        assert_eq!(from_sign_in(Ok(None), "  "), None);
    }

    fn signed_in_as(name: &str, id: &str) -> Who {
        Who {
            name: name.into(),
            user_id: Some(id.into()),
        }
    }

    /// DROdio signs in on this thread under a new account id, `user_now`, after agents were
    /// recorded under their earlier one (`user_before`, the same address verified) and under an
    /// account known only by its shown name, which is that address (`user_other`).
    pub(crate) fn sign_in_again(s: &Store, project: &str, before: &str, other: &str) -> Who {
        for (cook, name, id) in [
            (before, "DROdio", "user_before"),
            (other, "dro@example.com", "user_other"),
        ] {
            hired(s, project, cook, Some(signed_in_as(name, id))).unwrap();
        }
        edit(s, |all| {
            all.accounts = [("user_before".into(), "dro@example.com".into())].into();
        })
        .unwrap();
        let me = Person {
            user_id: "user_now".into(),
            ..person("DROdio", "dro@example.com")
        };
        SIGNED_IN.with(|p| *p.borrow_mut() = Some(me));
        signed_in_as("DROdio", "user_now")
    }

    #[test]
    fn the_mover_sees_agents_of_an_earlier_account_as_yours_and_leaves_the_record() {
        let (_d, s) = store();
        sign_in_again(&s, "p", "before", "other");
        let ids = || {
            let mut st = status(&["before", "other", "new"]);
            stamp_mine(&s, "p", &mut st).unwrap();
            (st.agents.into_iter())
                .map(|a| a.owner.and_then(|o| o.user_id))
                .collect::<Vec<_>>()
        };
        let id = |s: &str| Some(s.to_string());
        assert_eq!(ids(), [id("user_now"), id("user_other"), None]);
        let kept = &load(&s).unwrap().projects["p"]["before"].who;
        assert_eq!(kept.user_id.as_deref(), Some("user_before"));
        // The window still shows both under the person's name.
        let me = SIGNED_IN.with(|p| p.borrow().clone()).unwrap();
        assert_eq!(
            marked(&s, &["before", "other"], &me),
            [id("user_now"), id("user_now")]
        );
        // An address Clerk hasn't verified proves nothing.
        SIGNED_IN.with(|p| p.borrow_mut().as_mut().unwrap().email_verified = false);
        assert_eq!(ids(), [id("user_before"), id("user_other"), None]);
    }

    /// The account each of `p`'s agents counts under for the mover, then the ones the window asks about.
    fn mine_and_asked(s: &Store, cooks: &[&str]) -> (Vec<String>, Vec<String>) {
        let me = SIGNED_IN.with(|p| p.borrow().clone()).unwrap();
        let mut st = status(cooks);
        stamp_mine(s, "p", &mut st).unwrap();
        let ids = (st.agents.iter())
            .map(|a| a.owner.clone().and_then(|o| o.user_id).unwrap_or_default())
            .collect();
        let mut st = status(cooks);
        stamp(s, "p", &mut st, || panic!("every cook is recorded")).unwrap();
        let v = for_window(s, st, Some(&me)).unwrap();
        let asked = (v["agents"].as_array().unwrap().iter())
            .filter(|a| a["owner"]["ask"] == me.user_id.as_str())
            .map(|a| a["name"].as_str().unwrap().to_string())
            .collect();
        (ids, asked)
    }

    /// DROdio, signed in as `user_now`, with agents recorded before addresses were kept: `old` and
    /// `mail` under one earlier account, by each of its names, `twin` under another DROdio's, and
    /// `pat` under someone else's.
    fn known_by_name() -> (tempfile::TempDir, Store) {
        let (d, s) = store();
        sign_in_again(&s, "p", "proven", "mail");
        retired(&s, "p", "proven").unwrap();
        for (cook, name, id) in [
            ("old", "drodio ", "user_other"),
            ("twin", "DROdio", "user_twin"),
            ("pat", "Pat", "user_pat"),
        ] {
            hired(&s, "p", cook, Some(signed_in_as(name, id))).unwrap();
        }
        edit(&s, |all| all.accounts.clear()).unwrap();
        (d, s)
    }

    const NAMED: [&str; 4] = ["old", "mail", "twin", "pat"];

    #[test]
    fn agents_linked_only_by_a_name_stay_until_the_person_says_they_are_theirs() {
        let (_d, s) = known_by_name();
        // Not answered yet: asked about, and none is theirs to move.
        let unanswered = (
            ["user_other", "user_other", "user_twin", "user_pat"]
                .map(String::from)
                .to_vec(),
            ["old", "mail", "twin"].map(String::from).to_vec(),
        );
        assert_eq!(mine_and_asked(&s, &NAMED), unanswered);
        assert_eq!(mine_and_asked(&s, &NAMED), unanswered);

        // Yes: that account's agents are theirs under each name; the other DROdio's still wait.
        claim(&s, "user_now", "user_other", Some(true)).unwrap();
        let again = Store::new(s.dir().to_path_buf());
        let (ids, asked) = mine_and_asked(&again, &NAMED);
        assert_eq!(ids, ["user_now", "user_now", "user_twin", "user_pat"]);
        assert_eq!(asked, ["twin"]);

        // No: they stay, and aren't asked about again.
        claim(&again, "user_now", "user_twin", Some(false)).unwrap();
        let (ids, asked) = mine_and_asked(&s, &NAMED);
        assert_eq!(ids, ["user_now", "user_now", "user_twin", "user_pat"]);
        assert!(asked.is_empty());
        // The record still says which account it was.
        let kept = &load(&s).unwrap().projects["p"]["old"].who;
        assert_eq!(kept.user_id.as_deref(), Some("user_other"));

        // Undo asks again, and until then the agents stay.
        claim(&s, "user_now", "user_other", None).unwrap();
        let (ids, asked) = mine_and_asked(&s, &NAMED);
        assert_eq!(ids, ["user_other", "user_other", "user_twin", "user_pat"]);
        assert_eq!(asked, ["old", "mail"]);
        let log = std::fs::read_to_string(s.dir().join(CLAIMS_LOG)).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let said: Vec<_> = (lines.iter())
            .map(|l| (l["account"].as_str().unwrap(), l["yours"].as_bool()))
            .collect();
        assert_eq!(
            said,
            [
                ("user_other", Some(true)),
                ("user_twin", Some(false)),
                ("user_other", None)
            ]
        );
        assert!(lines
            .iter()
            .all(|l| l["undo"].is_string() && l["by"] == "user_now"));
    }

    #[test]
    fn a_no_also_takes_the_agents_out_of_the_persons_own_group() {
        let (_d, s) = known_by_name();
        let me = SIGNED_IN.with(|p| p.borrow().clone()).unwrap();
        // Going by their address, that account shows as theirs until they say otherwise.
        assert_eq!(marked(&s, &["mail"], &me), [Some("user_now".to_string())]);
        claim(&s, "user_now", "user_other", Some(false)).unwrap();
        assert_eq!(marked(&s, &["mail"], &me), [None]);
    }

    #[test]
    fn an_answer_holds_only_for_the_person_asked_and_an_account_asked_about() {
        let (_d, s) = known_by_name();
        // Nobody asked about Pat's, and an account whose own address is saved isn't asked about.
        assert!(claim(&s, "user_now", "user_pat", Some(true)).is_err());
        edit(&s, |all| {
            all.accounts
                .insert("user_twin".into(), "twin@example.com".into());
        })
        .unwrap();
        assert!(claim(&s, "user_now", "user_twin", Some(true)).is_err());
        // The window asked an account that isn't signed in any more.
        assert!(claim(&s, "user_gone", "user_other", Some(true)).is_err());
        assert!(load(&s).unwrap().claims.is_empty());
        assert!(!s.dir().join(CLAIMS_LOG).exists());

        claim(&s, "user_now", "user_other", Some(true)).unwrap();
        // Someone else of that name is asked for themselves, and gets nothing from that yes.
        let sign_in = |id: &str, email: &str| {
            let me = Person {
                user_id: id.into(),
                ..person("DROdio", email)
            };
            SIGNED_IN.with(|p| *p.borrow_mut() = Some(me));
        };
        mine_and_asked(&s, &["old"]);
        sign_in("user_twin2", "other@example.com");
        assert_eq!(
            mine_and_asked(&s, &["old"]),
            (vec!["user_other".into()], vec!["old".into()])
        );
        // The same person under one more new id, by their verified address, isn't asked again.
        sign_in("user_later", "dro@example.com");
        assert_eq!(
            mine_and_asked(&s, &["old"]),
            (vec!["user_later".into()], vec![])
        );
    }

    /// The `same_as` each of `p`'s agents gets in the window, for `me`.
    fn marked(s: &Store, cooks: &[&str], me: &Person) -> Vec<Option<String>> {
        let mut st = status(cooks);
        stamp(s, "p", &mut st, || panic!("every cook is recorded")).unwrap();
        let v = for_window(s, st, Some(me)).unwrap();
        // A room is told the same agents are the host's.
        let mine = accounts_of(s, me);
        assert!(mine.contains(&me.user_id));
        let unread = Err(AuthError::Failed("couldn't reach Clerk".into()));
        let known = || LocalUser::Known(me.user_id.clone());
        // The same ones while their profile can't be read, by the address last verified for them.
        if me.email_verified && load(s).unwrap().accounts[&me.user_id] == me.email {
            assert_eq!(host_accounts(s, &unread, known), Some(mine.clone()));
        }
        assert_eq!(host_accounts(s, &unread, || LocalUser::Unresolved), None);
        assert_eq!(host_accounts(s, &Ok(None), known), None);
        for a in v["agents"].as_array().unwrap() {
            let id = a["owner"]["user_id"].as_str().unwrap_or_default();
            let marked = a["owner"]["same_as"].is_string() || id == me.user_id;
            assert_eq!(mine.contains(id), marked, "{a}");
        }
        (v["agents"].as_array().unwrap().iter())
            .map(|a| a["owner"]["same_as"].as_str().map(String::from))
            .collect()
    }

    #[test]
    fn a_name_that_reads_as_an_address_never_matches_an_account_whose_address_is_saved() {
        let (_d, s) = store();
        let named = |id: &str, email: &str, email_verified| Person {
            user_id: id.into(),
            email_verified,
            ..person("alice@example.com", email)
        };
        // Both go by Alice's address; one has verified another, one never verified hers.
        let other = named("user_other", "al@example.org", true);
        let typed = named("user_typed", "alice@example.com", false);
        for (cook, who) in [("other", &other), ("typed", &typed), ("gone", &other)] {
            let owner = from_sign_in(Ok(Some(who.clone())), "Mac");
            stamp(&s, "p", &mut status(&[cook]), || owner).unwrap();
            marked(&s, &[cook], who);
        }
        retired(&s, "p", "gone").unwrap();
        assert_eq!(load(&s).unwrap().accounts["user_other"], "al@example.org");

        let me = named("user_1", "alice@example.com", true);
        assert_eq!(marked(&s, &["other", "typed"], &me), [None, None]);
    }

    #[test]
    fn an_account_recorded_now_is_never_matched_by_name_even_if_its_address_was_never_read() {
        // Going by Alice's address, they get an agent and sign out before the window reads it.
        let other = Person {
            user_id: "user_other".into(),
            ..person("alice@example.com", "al@example.org")
        };
        let who = || from_sign_in(Ok(Some(other.clone())), "Mac");
        let me = person("Alice", "alice@example.com");
        let (_d, s) = store();
        stamp(&s, "p", &mut status(&["seen"]), who).unwrap();
        assert_eq!(marked(&s, &["seen"], &me), [None]);
        let (_d, s) = store();
        hired(&s, "p", "hired", who()).unwrap();
        assert_eq!(marked(&s, &["hired"], &me), [None]);
        // Another agent of theirs doesn't lose an address already saved.
        marked(&s, &["hired"], &other);
        hired(&s, "p", "again", who()).unwrap();
        assert_eq!(load(&s).unwrap().accounts["user_other"], "al@example.org");
    }

    #[test]
    fn an_account_that_signed_in_here_under_the_verified_email_is_the_persons_whatever_name_it_had()
    {
        let (_d, s) = store();
        let add = |project: &str, cook: &str, who: Who| {
            stamp(&s, project, &mut status(&[cook]), || Some(who)).unwrap();
        };
        // The earlier account, last here before addresses were kept: by email in one project, since
        // retired, and by name in another.
        add(
            "old",
            "gone",
            signed_in_as("Dro@Example.com ", "user_before"),
        );
        retired(&s, "old", "gone").unwrap();
        add("p", "before", signed_in_as("DROdio", "user_before"));
        // Another, known only by an agent it still has.
        add(
            "p",
            "running",
            signed_in_as("dro@example.com", "user_running"),
        );
        edit(&s, |all| all.accounts.clear()).unwrap();
        add("p", "now", signed_in_as("dro@example.com", "user_1"));
        add("p", "mac", mac("DROdio"));
        // Someone else who signed in here, under the same shown name; and another address.
        add("p", "namesake", signed_in_as("DROdio", "user_other"));
        add("p", "near", signed_in_as("dro@example.org", "user_near"));
        let cooks = ["before", "running", "now", "mac", "namesake", "near"];

        let me = person("DROdio", "dro@example.com");
        let yours = Some("user_1".to_string());
        assert_eq!(
            marked(&s, &cooks, &me),
            [yours.clone(), yours, None, None, None, None]
        );
        // Unverified, anyone could have typed the address; with none there is nothing to match.
        // Neither replaces the verified one kept.
        let unverified = Person {
            email_verified: false,
            ..me.clone()
        };
        assert_eq!(marked(&s, &cooks, &unverified), vec![None::<String>; 6]);
        assert_eq!(marked(&s, &cooks, &person("DROdio", "")), vec![None; 6]);
        assert_eq!(load(&s).unwrap().accounts["user_1"], "dro@example.com");
        // The record itself still says which account it was.
        let kept = &load(&s).unwrap().projects["p"]["before"].who;
        assert_eq!(kept.user_id.as_deref(), Some("user_before"));
    }

    #[test]
    fn an_account_that_always_had_a_name_is_known_by_the_verified_email_kept_when_it_was_here() {
        let (_d, s) = store();
        let add = |cook: &str, who: Who| {
            stamp(&s, "p", &mut status(&[cook]), || Some(who)).unwrap();
        };
        add("before", signed_in_as("DROdio", "user_before"));
        add("other", signed_in_as("dro@example.com", "user_other"));
        let as_id = |id: &str, email: &str| Person {
            user_id: id.into(),
            ..person("DROdio", email)
        };
        let cooks = ["before", "other"];
        // Each is seen here signed in, under its own address, whatever its name says.
        marked(&s, &cooks, &as_id("user_before", "dro@example.com"));
        marked(&s, &cooks, &as_id("user_other", "someone@example.com"));
        assert_eq!(
            marked(&s, &cooks, &as_id("user_1", "Dro@example.com")),
            [Some("user_1".to_string()), None]
        );
        // One seen here with your address as its name, but never verified, isn't you.
        add("typed", signed_in_as("dro@example.com", "user_typed"));
        let typed = Person {
            email_verified: false,
            ..as_id("user_typed", "dro@example.com")
        };
        marked(&s, &["typed"], &typed);
        assert_eq!(
            marked(&s, &["typed"], &as_id("user_1", "dro@example.com")),
            [None]
        );
        // Until Clerk verifies it.
        marked(&s, &["typed"], &as_id("user_typed", "dro@example.com"));
        assert_eq!(
            marked(&s, &["typed"], &as_id("user_1", "dro@example.com")),
            [Some("user_1".to_string())]
        );
        // With nobody signed in there is no one to be.
        let mut st = status(&cooks);
        stamp(&s, "p", &mut st, || None).unwrap();
        let v = for_window(&s, st, None).unwrap();
        assert!(v["agents"][0]["owner"].get("same_as").is_none());
    }

    #[test]
    fn the_file_is_plain_json_a_person_can_read() {
        let (_d, s) = store();
        stamp(&s, "p", &mut status(&["eng1"]), || Some(mac("Dan Rodio"))).unwrap();
        let text = std::fs::read_to_string(s.dir().join(FILE)).unwrap();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["projects"]["p"]["eng1"]["name"], "Dan Rodio");
        assert_eq!(v["projects"]["p"]["eng1"]["how"], "first_seen");
        assert!(v["projects"]["p"]["eng1"].get("user_id").is_none());
    }
}
