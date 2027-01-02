//! The human each agent belongs to, kept in Yoke's `owners.json`. Kitchen has
//! no owner of its own, so Yoke records one the first time it sees a cook (or
//! when its Add agent hires one) and never recomputes it: who is signed in
//! later doesn't change whose agent an existing cook is.
//!
//! Owner is whose agent it is (whose login and Mac it runs on). Who asked for
//! a piece of work is a different fact, carried by the chat message's author.

use crate::auth::{AuthError, Person};
use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Result};
use crate::store::{read_json, write_json, Store};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::ops::RangeInclusive;
use std::time::{SystemTime, UNIX_EPOCH};

const FILE: &str = "owners.json";
/// Each answer to "are these agents yours?", and each one taken back.
const CLAIMS_LOG: &str = "owner-claims.jsonl";
/// Starts what stands for an account id in [`claim`] for agents recorded while nobody was signed in
/// to Yoke: then come the first and last second they were recorded in, `this-mac:5-70`. An answer is
/// about those agents only, so a later one, or its undo, leaves it as it was.
const THIS_MAC: &str = "this-mac:";

fn mac_key(recorded: &RangeInclusive<u64>) -> String {
    format!("{THIS_MAC}{}-{}", recorded.start(), recorded.end())
}

fn mac_range(key: &str) -> Option<RangeInclusive<u64>> {
    let (from, to) = key.strip_prefix(THIS_MAC)?.split_once('-')?;
    Some(from.parse().ok()?..=to.parse().ok()?)
}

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
    /// Agents of no account whose answer was taken back, as `claims` names them: until one is given
    /// again Yoke asks, and doesn't answer itself ([`only_person`]).
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub taken_back: BTreeSet<String>,
}

/// Someone's answer to whether another account's agents are theirs, or Yoke's own for them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claim {
    pub yours: bool,
    /// Unix seconds when they answered.
    pub at: u64,
    /// Yoke answered without asking ([`assume`]). It stays set when they change that answer, so
    /// Settings goes on showing it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_yoke: bool,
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
    project: &str,
    st: KitchenStatus,
    me: Option<&Person>,
) -> Result<serde_json::Value> {
    let mut v = serde_json::to_value(&st).map_err(std::io::Error::other)?;
    if st.awaiting_release.is_some() {
        v["awaiting_release"] = true.into();
    }
    if let Some(me) = me {
        // The mark only groups agents under a name: never fail the status for it.
        if let Err(e) = mark_earlier_accounts(store, project, me, &mut v) {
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
///
/// An agent recorded while nobody was signed in has no account. When nobody but `me` has ever signed
/// in on this Mac it is theirs, and Yoke says so for them ([`assume`]). Otherwise it is asked about
/// too, once: whoever signed in later needn't be who added it, so only a yes makes it theirs. Once
/// one person said yes to it, nobody else is asked.
fn earlier_accounts(store: &Store, me: &Person) -> Result<(Owners, Earlier)> {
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
    let theirs = earlier_in(&all, me, email);
    if theirs.mac.ask.is_some() && only_person(store, &all, me, &theirs) {
        return assume(store, me, email);
    }
    Ok((all, theirs))
}

/// Whether nobody but `me` has ever signed in to Yoke on this Mac, as far as its files tell. An
/// earlier account that is theirs is no one else. Someone who said some agents added while nobody
/// was signed in aren't theirs told Yoke that others use this Mac, and one who took an answer back
/// is asked again. A file that can't be read may
/// name someone else, so it counts as one that does.
fn only_person(store: &Store, all: &Owners, me: &Person, theirs: &Earlier) -> bool {
    let others_add_agents = theirs.mac.answers.iter().any(|(_, yours)| !yours);
    let is_me = |id: &String| *id == me.user_id || theirs.proven.contains(id);
    let waits = |o: &Owner| o.who.user_id.is_none() && theirs.mac.answer(o.since).is_none();
    let undone = |o: &Owner| {
        let mut back = all.taken_back.iter().filter_map(|key| mac_range(key));
        waits(o) && back.any(|r| r.contains(&o.since))
    };
    let asks_again = (all.projects.values().flat_map(BTreeMap::values)).any(undone);
    !others_add_agents
        && !asks_again
        && match signed_in_here(store, all) {
            Ok(ids) => ids.iter().all(is_me),
            Err(e) => {
                eprintln!("yoke: couldn't tell who has signed in on this Mac: {e}");
                false
            }
        }
}

/// Logs in the app's folder whose lines name an account that has been signed in on this Mac, and the
/// field it is in: whoever acted, or for `memory-removals.jsonl` whose folder went to the Trash.
const NAMING_LOGS: [(&str, &str); 3] = [
    ("deploys.jsonl", "account"),
    ("node-pairing.jsonl", "user"),
    ("memory-removals.jsonl", "user"),
];

/// Every account Yoke's files on this Mac show was signed in here: those recorded since owners were,
/// and those that left Memory, direct messages, a joined project or a logged action before that.
fn signed_in_here(store: &Store, all: &Owners) -> std::io::Result<BTreeSet<String>> {
    let current = all.projects.values().flat_map(BTreeMap::values);
    let owners = current.chain(all.past.values().flatten().map(|p| &p.owner));
    let mut ids: BTreeSet<String> = owners.filter_map(|o| o.who.user_id.clone()).collect();
    ids.extend(all.accounts.keys().chain(all.claims.keys()).cloned());
    ids.extend(crate::memory_store::people(store.dir())?);
    ids.extend(crate::dm::accounts(store.dir())?);
    ids.extend(crate::guest::joined_as(store.dir())?);
    for (log, account) in NAMING_LOGS {
        let lines = match std::fs::read_to_string(store.dir().join(log)) {
            Ok(lines) => lines,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for line in lines.lines().filter(|l| !l.trim().is_empty()) {
            let line: serde_json::Value = serde_json::from_str(line)?;
            ids.extend(line[account].as_str().map(String::from));
        }
    }
    Ok(ids)
}

/// Answer yes for `me` about every agent waiting on whether it is theirs because nobody was signed
/// in when it was recorded, unless someone else turned up since. It is logged like an answer of
/// theirs, and Settings lists it with Undo ([`assumed`]).
fn assume(store: &Store, me: &Person, email: &str) -> Result<(Owners, Earlier)> {
    let _g = store.lock();
    let mut all = load(store)?;
    let mut theirs = earlier_in(&all, me, email);
    if !only_person(store, &all, me, &theirs) {
        return Ok((all, theirs));
    }
    while let Some(was) = theirs.mac.ask.as_ref().map(mac_key) {
        let at = now();
        let line = serde_json::json!({
            "at": at, "by": me.user_id, "account": was, "yours": true, "by_yoke": true,
            "why": "no other Yoke account has signed in on this Mac",
            "undo": "press Undo in Settings, under Agents",
        });
        log_claim(store, &line)?;
        let answers = all.claims.entry(me.user_id.clone()).or_default();
        let claim = Claim {
            yours: true,
            at,
            by_yoke: true,
        };
        answers.insert(was, claim);
        theirs = earlier_in(&all, me, email);
    }
    write_json(&store.dir().join(FILE), &all)?;
    Ok((all, theirs))
}

/// Agents Yoke took as the signed-in person's without asking, as Settings lists them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Assumed {
    /// The account the answer is changed under, and what it is about, as [`claim`] takes them.
    pub me: String,
    pub was: String,
    /// False once they said these aren't theirs.
    pub yours: bool,
    /// The project and kitchen name of each one there now.
    pub agents: Vec<(String, String)>,
}

/// What Yoke answered for the signed-in person ([`assume`]), newest first.
pub fn assumed(store: &Store) -> Result<Vec<Assumed>> {
    let Some(me) = known_person() else {
        return Ok(Vec::new());
    };
    let (all, theirs) = earlier_accounts(store, &me)?;
    let mut answers: Vec<_> = (answers_of(&all, &me, &theirs).into_iter())
        .filter(|(_, c)| c.by_yoke)
        .collect();
    answers.sort_by_key(|(_, c)| std::cmp::Reverse(c.at));
    let agents = |range: &RangeInclusive<u64>| {
        let all = all.projects.iter().flat_map(|(project, names)| {
            (names.iter())
                .filter(|(_, o)| o.who.user_id.is_none() && range.contains(&o.since))
                .map(|(cook, _)| (project.clone(), cook.clone()))
        });
        all.collect::<Vec<_>>()
    };
    let shown = answers.into_iter().filter_map(|(was, claim)| {
        Some(Assumed {
            me: me.user_id.clone(),
            yours: claim.yours,
            agents: agents(&mac_range(&was)?),
            was,
        })
    });
    Ok(shown.filter(|a| !a.agents.is_empty()).collect())
}

/// The newest answer to each question put to `me`, under the account they use now or an earlier one.
fn answers_of(all: &Owners, me: &Person, theirs: &Earlier) -> BTreeMap<String, Claim> {
    let mut given: Vec<_> = (all.claims.iter())
        .filter(|(by, _)| **by == me.user_id || theirs.proven.contains(*by))
        .flat_map(|(_, said)| said)
        .map(|(was, c)| (was.clone(), *c))
        .collect();
    given.sort_by_key(|(_, c)| c.at);
    given.into_iter().collect()
}

/// Whether another person said yes to any of the agents `was` is about.
fn taken(all: &Owners, me: &Person, theirs: &Earlier, was: &str) -> bool {
    let Some(asked) = mac_range(was) else {
        return false;
    };
    let is_me = |id: &String| *id == me.user_id || theirs.proven.contains(id);
    (all.claims.iter())
        .filter(|(by, _)| !is_me(by))
        .flat_map(|(_, said)| said)
        .filter(|(_, c)| c.yours)
        .filter_map(|(key, _)| mac_range(key))
        .any(|r| r.start() <= asked.end() && asked.start() <= r.end())
}

fn log_claim(store: &Store, line: &serde_json::Value) -> Result<()> {
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(CLAIMS_LOG))?;
    writeln!(log, "{line}")?;
    Ok(())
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
    // What they said under an account proven to be theirs stands, the newest answer over the others;
    // what they said under the account signed in now goes over them all.
    let mut answers: Vec<_> = (verified.iter().chain([&me.user_id]))
        .filter_map(|by| Some((*by == me.user_id, all.claims.get(by)?)))
        .flat_map(|(now, c)| c.iter().map(move |(id, c)| (now, c.at, id, c.yours)))
        .collect();
    answers.sort_by_key(|(now, at, ..)| (*now, *at));
    let said: BTreeMap<&String, bool> = (answers.into_iter())
        .map(|(_, _, id, yours)| (id, yours))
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
    let mut ask: BTreeSet<String> = (goes_by(&me.name).union(&by_address))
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
    let yes = (said.iter())
        .filter(|(id, yours)| **yours && !id.starts_with(THIS_MAC))
        .map(|(id, _)| *id);
    let proven: BTreeSet<String> = (verified.iter())
        .filter(|id| said.get(id) != Some(&false))
        .chain(yes.filter(not_now))
        .cloned()
        .collect();
    let mac = MacAgents::of(all, |by| *by == me.user_id || proven.contains(by));
    ask.extend(mac.ask.as_ref().map(mac_key));
    Earlier {
        verified,
        proven,
        named,
        ask,
        mac,
    }
}

/// The agents recorded while nobody was signed in, as the signed-in person answered for them.
struct MacAgents {
    /// When agents were recorded, and whether those are theirs: the first that holds one decides.
    answers: Vec<(RangeInclusive<u64>, bool)>,
    /// The ones to ask about next.
    ask: Option<RangeInclusive<u64>>,
}

impl MacAgents {
    /// `theirs` says whether an account is the signed-in person's.
    fn of(all: &Owners, theirs: impl Fn(&String) -> bool) -> MacAgents {
        let said = |mine: bool| {
            (all.claims.iter())
                .filter(|(by, _)| theirs(by) == mine)
                .flat_map(|(_, said)| said)
                .filter_map(|(key, c)| Some((mac_range(key)?, *c)))
                .collect::<Vec<_>>()
        };
        let mut own = said(true);
        own.sort_by_key(|(_, c)| std::cmp::Reverse(c.at));
        // Agents someone else said yes to are that person's.
        let others = said(false).into_iter().filter(|(_, c)| c.yours);
        let answers = (others.map(|(recorded, _)| (recorded, false)))
            .chain(own.into_iter().map(|(recorded, c)| (recorded, c.yours)))
            .collect();
        let mut mac = MacAgents { answers, ask: None };
        let recorded: BTreeSet<u64> = (all.projects.values().flat_map(BTreeMap::values))
            .filter(|o| o.who.user_id.is_none())
            .map(|o| o.since)
            .collect();
        // Up to the next one already answered for, so the answer isn't about that one again.
        let mut waiting = (recorded.into_iter())
            .skip_while(|at| mac.answer(*at).is_some())
            .take_while(|at| mac.answer(*at).is_none());
        let ask = waiting
            .next()
            .map(|from| from..=waiting.last().unwrap_or(from));
        mac.ask = ask;
        mac
    }

    fn answer(&self, recorded: u64) -> Option<bool> {
        let held = self.answers.iter().find(|(r, _)| r.contains(&recorded));
        held.map(|(_, yours)| *yours)
    }

    fn theirs(&self, o: &Owner) -> bool {
        o.who.user_id.is_none() && self.answer(o.since) == Some(true)
    }

    /// They said it isn't theirs, or someone else said it is.
    fn not_theirs(&self, o: &Owner) -> bool {
        o.who.user_id.is_none() && self.answer(o.since) == Some(false)
    }

    /// What to ask about `o` under, if it is among those to ask about next.
    fn asked_as(&self, o: &Owner) -> Option<String> {
        let waits = o.who.user_id.is_none() && self.answer(o.since).is_none();
        (self.ask.as_ref())
            .filter(|r| waits && r.contains(&o.since))
            .map(mac_key)
    }
}

/// The ids of someone's earlier accounts ([`earlier_accounts`]).
struct Earlier {
    /// Clerk verified the address they have now for these too, whatever they said of them.
    verified: BTreeSet<String>,
    /// Clerk verified the address they have now for these too, while they were signed in here, or
    /// they said these are theirs.
    proven: BTreeSet<String>,
    /// Known only by a shown name that reads as that address, which anyone could have typed.
    named: BTreeSet<String>,
    /// Known only by a shown name, and not asked about yet; or [`THIS_MAC`]'s, for agents of no account.
    ask: BTreeSet<String>,
    mac: MacAgents,
}

impl Earlier {
    /// Whether the agents `was` stands for count as theirs.
    fn counts(&self, was: &str) -> bool {
        match mac_range(was) {
            Some(r) => self.mac.answer(*r.start()) == Some(true),
            None => self.proven.contains(was),
        }
    }

    /// Whether an answer about `was` is taken: when asked, and a no also while its agents are theirs.
    fn takes(&self, was: &str, yours: bool) -> bool {
        self.ask.contains(was) || (!yours && self.counts(was))
    }

    /// Take back all the person said, under `me` or an earlier account, about any agent `was`
    /// stands for: who gave each answer, about what, and how to undo that.
    fn take_back(&self, all: &mut Owners, me: &str, was: &str) -> Vec<(String, String, &str)> {
        let asked = mac_range(was);
        let about = |key: &str| match (&asked, mac_range(key)) {
            (Some(a), Some(b)) => a.start() <= b.end() && b.start() <= a.end(),
            _ => key == was,
        };
        // Whose answers count: see `earlier_in` for an account's, `MacAgents::of` for the others.
        let accounts = [&self.verified, &self.proven][usize::from(asked.is_some())];
        let mut back = Vec::new();
        for (by, said) in &mut all.claims {
            let theirs = by == me || accounts.contains(by);
            for (key, c) in said.iter().filter(|(key, _)| theirs && about(key)) {
                let again = match c.yours {
                    false => "answer no again",
                    true if c.by_yoke => "answer yes when Yoke asks",
                    true => "answer yes again",
                };
                back.push((by.clone(), key.clone(), again));
            }
            said.retain(|key, _| !(theirs && about(key)));
        }
        all.claims.retain(|_, said| !said.is_empty());
        let agents = back.iter().map(|(_, key, _)| key);
        (all.taken_back).extend(agents.filter(|key| mac_range(key).is_some()).cloned());
        back
    }
}

fn mark_earlier_accounts(
    store: &Store,
    project: &str,
    me: &Person,
    v: &mut serde_json::Value,
) -> Result<()> {
    let (all, theirs) = earlier_accounts(store, me)?;
    for a in v["agents"].as_array_mut().into_iter().flatten() {
        let Some(id) = a["owner"]["user_id"].as_str().map(String::from) else {
            let recorded = (all.projects.get(project))
                .and_then(|names| names.get(a["name"].as_str().unwrap_or_default()));
            // Only one that has an owner to mark: `stamp` may have run before this read.
            if let Some(o) = recorded.filter(|_| a["owner"].is_object()) {
                if theirs.mac.theirs(o) {
                    a["owner"]["same_as"] = me.user_id.as_str().into();
                } else if theirs.mac.not_theirs(o) {
                    a["owner"]["not_mine"] = me.user_id.as_str().into();
                } else if let Some(key) = theirs.mac.asked_as(o) {
                    a["owner"]["ask"] = me.user_id.as_str().into();
                    a["owner"]["ask_as"] = key.into();
                }
            }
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
/// `was` ([`THIS_MAC`] for no account) are theirs. `None` takes that back, with all they said of the
/// same agents under other accounts, so they are asked again. `me` is the account the window asked:
/// with another signed in since, nothing is kept. Only an account they are asked about takes a yes,
/// so none makes an agent theirs that has nothing linking it to them. One Yoke answered for them
/// ([`assume`]) they can change either way.
pub fn claim(store: &Store, me: &str, was: &str, yours: Option<bool>) -> Result<()> {
    let refused = |why: &str| BridgeError::Refused(why.into());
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
    let earlier = earlier_in(&all, &who, email);
    let answer = all.claims.get(me).and_then(|c| c.get(was));
    // A no is given again when a later yes under another of their accounts went over it.
    let overruled = yours == Some(false) && earlier.counts(was);
    let changed = match yours {
        _ if answer.map(|c| c.yours) == yours && !overruled => return Ok(()),
        Some(yours) => {
            let was = &was.to_string();
            let by_yoke = (answers_of(&all, &who, &earlier).get(was)).is_some_and(|c| c.by_yoke);
            if !by_yoke && !earlier.takes(was, yours) {
                return Err(refused(
                    "These agents aren't waiting for an answer any more.",
                ));
            }
            if by_yoke && yours && taken(&all, &who, &earlier, was) {
                return Err(refused(
                    "Someone else who uses this Mac said these agents are theirs.",
                ));
            }
            let answers = all.claims.entry(me.to_string()).or_default();
            answers.insert(was.clone(), Claim { yours, at, by_yoke });
            let undo = if by_yoke {
                "change it in Settings, under Agents"
            } else if earlier.verified.contains(was) {
                "take the answer back, and they count as theirs again by the same address"
            } else {
                "take the answer back, and Yoke asks again"
            };
            vec![(me.to_string(), was.to_string(), undo)]
        }
        None => earlier.take_back(&mut all, me, was),
    };
    for (by, account, undo) in changed {
        let line = serde_json::json!({ "at": at, "by": by, "account": account, "yours": yours, "undo": undo });
        log_claim(store, &line)?;
    }
    write_json(&store.dir().join(FILE), &all)?;
    Ok(())
}

/// [`stamp`] for the usage-limit mover, which moves only the signed-in person's agents: one
/// recorded under an earlier account of theirs counts as theirs now, so signing in under a new
/// account id doesn't leave their agents stuck on a full login. That takes the same address verified
/// for both accounts, or their yes when asked ([`claim`]): a shown name alone never makes someone's
/// agent theirs. So does their yes to the ones recorded while nobody was signed in. Reads who is signed in from memory, so ask [`current`] first. A new agent gets no owner here.
pub fn stamp_mine(store: &Store, project: &str, st: &mut KitchenStatus) -> Result<()> {
    stamp(store, project, st, || None)?;
    let Some(me) = known_person() else {
        return Ok(());
    };
    let (all, theirs) = match earlier_accounts(store, &me) {
        Ok(read) => read,
        // Their agents recorded under the account signed in now still move.
        Err(e) => {
            eprintln!("yoke: couldn't tell which owners are the same person: {e}");
            return Ok(());
        }
    };
    let recorded = all.projects.get(project);
    for a in &mut st.agents {
        let Some(owner) = a.owner.as_mut() else {
            continue;
        };
        let mine = match &owner.user_id {
            Some(id) => theirs.proven.contains(id),
            None => (recorded.and_then(|names| names.get(&a.name)))
                .is_some_and(|o| theirs.mac.theirs(o)),
        };
        if mine {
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

/// Record that `person` signed in on this Mac, so [`only_person`] counts one who signs out again
/// before any project of theirs is read.
pub fn signed_in(store: &Store, person: &Person) -> Result<()> {
    edit(store, |all| {
        all.accounts.entry(person.user_id.clone()).or_default();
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
    crate::auth::last_known_person()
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
            awaiting_release: None,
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
            username: None,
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
        let v = for_window(s, "p", st, Some(&me)).unwrap();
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
        // As the window shows it.
        let shown = |r: Result<()>| crate::UiError::from(r.unwrap_err()).message;
        assert_eq!(
            shown(claim(&s, "user_now", "user_pat", Some(true))),
            "These agents aren't waiting for an answer any more."
        );
        edit(&s, |all| {
            all.accounts
                .insert("user_twin".into(), "twin@example.com".into());
        })
        .unwrap();
        assert!(claim(&s, "user_now", "user_twin", Some(true)).is_err());
        // The window asked an account that isn't signed in any more.
        assert_eq!(
            shown(claim(&s, "user_gone", "user_other", Some(true))),
            "You signed in to another account since this was asked."
        );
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

    #[test]
    fn the_newest_answer_given_under_an_earlier_account_wins_and_one_given_under_this_one_beats_it()
    {
        let (_d, s) = known_by_name();
        // Each account had an address of its own when it answered, so each was asked.
        for (by, email, yours) in [
            ("user_z", "z@example.com", true),
            ("user_b", "b@example.com", false),
        ] {
            sign_in(by, email);
            assert_eq!(read(&s, &["old"]), ["user_other", "old"]);
            claim(&s, by, "user_other", Some(yours)).unwrap();
        }
        // Both have since verified the address of the account they use now.
        for by in ["user_z", "user_b"] {
            sign_in(by, "dro@example.com");
            read(&s, &["old"]);
        }
        let answered_at = |by: &str, at: u64| {
            edit(&s, |all| {
                let said = all.claims.get_mut(by).unwrap();
                said.get_mut("user_other").unwrap().at = at;
            })
            .unwrap();
        };
        answered_at("user_z", 1);
        answered_at("user_b", 2);
        sign_in("user_now", "dro@example.com");
        assert_eq!(read(&s, &["old"]), ["user_other", ""], "a later no");
        answered_at("user_z", 3);
        assert_eq!(read(&s, &["old"]), ["user_now", ""], "a later yes");
        // What they said under the account signed in now goes over a later answer under another.
        sign_in("user_b", "dro@example.com");
        assert_eq!(read(&s, &["old"]), ["user_other", ""], "this one's no");
        answered_at("user_b", 4);
        sign_in("user_z", "dro@example.com");
        assert_eq!(read(&s, &["old"]), ["user_z", ""], "this one's yes");
    }

    fn sign_in(id: &str, email: &str) {
        let me = Person {
            user_id: id.into(),
            ..person("DROdio", email)
        };
        SIGNED_IN.with(|p| *p.borrow_mut() = Some(me));
    }

    /// `cook`, recorded in `p` at `since` while nobody was signed in.
    fn recorded_at(s: &Store, cook: &str, since: u64) {
        hired(s, "p", cook, Some(mac("DROdio"))).unwrap();
        edit(s, |all| {
            let names = all.projects.get_mut("p").unwrap();
            names.get_mut(cook).unwrap().since = since;
        })
        .unwrap();
    }

    /// [`mine_and_asked`] as two short lists.
    fn read(s: &Store, cooks: &[&str]) -> [String; 2] {
        let (ids, asked) = mine_and_asked(s, cooks);
        [ids.join(","), asked.join(",")]
    }

    #[test]
    fn with_two_people_agents_recorded_while_nobody_was_signed_in_are_theirs_only_after_their_yes()
    {
        let (_d, s) = store();
        someone_else_signed_in(&s);
        recorded_at(&s, "sous", 5);
        recorded_at(&s, "eng", 6);
        sign_in("user_now", "dro@example.com");
        // The same shown name proves nothing: they are asked, and nothing is theirs yet.
        assert_eq!(read(&s, &["sous", "eng"]), [",", "sous,eng"]);
        claim(&s, "user_now", "this-mac:5-6", Some(false)).unwrap();
        assert_eq!(read(&s, &["sous", "eng"]), [",", ""]);
        claim(&s, "user_now", "this-mac:5-6", None).unwrap();
        assert_eq!(read(&s, &["sous", "eng"]), [",", "sous,eng"]);
        // Only what was asked takes an answer.
        assert!(claim(&s, "user_now", "this-mac:0-99", Some(true)).is_err());
        claim(&s, "user_now", "this-mac:5-6", Some(true)).unwrap();
        assert_eq!(read(&s, &["sous", "eng"]), ["user_now,user_now", ""]);
        let me = SIGNED_IN.with(|p| p.borrow().clone()).unwrap();
        assert_eq!(marked(&s, &["sous"], &me), [Some("user_now".to_string())]);
        // The record still says nobody was signed in.
        assert_eq!(load(&s).unwrap().projects["p"]["sous"].who, mac("DROdio"));
    }

    #[test]
    fn an_answer_about_later_agents_leaves_the_earlier_ones_as_they_were() {
        let (_d, s) = store();
        someone_else_signed_in(&s);
        sign_in("user_now", "dro@example.com");
        let all = ["one", "two", "three"];
        recorded_at(&s, "one", 5);
        claim(&s, "user_now", "this-mac:5-5", Some(true)).unwrap();
        // Recorded since that yes, so asked about on its own; a no, and its undo, are about it alone.
        recorded_at(&s, "two", 7);
        assert_eq!(read(&s, &all[..2]), ["user_now,", "two"]);
        claim(&s, "user_now", "this-mac:7-7", Some(false)).unwrap();
        assert_eq!(read(&s, &all[..2]), ["user_now,", ""]);
        // After a no too, one recorded later is asked about.
        recorded_at(&s, "three", 9);
        assert_eq!(read(&s, &all), ["user_now,,", "three"]);
        claim(&s, "user_now", "this-mac:9-9", Some(true)).unwrap();
        assert_eq!(read(&s, &all), ["user_now,,user_now", ""]);
        // Two that wait on either side of an answered one are two questions.
        claim(&s, "user_now", "this-mac:5-5", None).unwrap();
        claim(&s, "user_now", "this-mac:9-9", None).unwrap();
        assert_eq!(read(&s, &all), [",,", "one"]);
        claim(&s, "user_now", "this-mac:5-5", Some(true)).unwrap();
        assert_eq!(read(&s, &all), ["user_now,,", "three"]);
    }

    #[test]
    fn agents_one_person_said_yes_to_are_never_offered_to_another() {
        let (_d, s) = store();
        someone_else_signed_in(&s);
        recorded_at(&s, "sous", 5);
        sign_in("user_now", "dro@example.com");
        assert_eq!(read(&s, &["sous"]), ["", "sous"]);
        claim(&s, "user_now", "this-mac:5-5", Some(true)).unwrap();
        recorded_at(&s, "late", 8);
        // Someone else who signs in here is asked only about one nobody said yes to.
        sign_in("user_ana", "ana@example.com");
        assert_eq!(read(&s, &["sous", "late"]), [",", "late"]);
        assert!(claim(&s, "user_ana", "this-mac:5-5", Some(true)).is_err());
        assert!(claim(&s, "user_ana", "this-mac:5-8", Some(true)).is_err());
        claim(&s, "user_ana", "this-mac:8-8", Some(true)).unwrap();
        // The same person under a new id has what they said yes to: by their verified address...
        sign_in("user_later", "dro@example.com");
        assert_eq!(read(&s, &["sous", "late"]), ["user_later,", ""]);
        // ...or once they said that account is theirs.
        recorded_at(&s, "old", 3);
        hired(&s, "p", "named", Some(signed_in_as("DROdio", "user_now"))).unwrap();
        edit(&s, |all| all.accounts.clear()).unwrap();
        sign_in("user_moved", "new@example.com");
        assert_eq!(read(&s, &["sous"]), ["", ""]);
        claim(&s, "user_moved", "user_now", Some(true)).unwrap();
        assert_eq!(read(&s, &["sous", "late"]), ["user_moved,", ""]);
    }

    /// A second person has used Yoke on this Mac.
    pub(crate) fn someone_else_signed_in(s: &Store) {
        let pat = Person {
            user_id: "user_pat".into(),
            ..person("Pat", "pat@example.com")
        };
        super::signed_in(s, &pat).unwrap();
    }

    fn log(s: &Store) -> Vec<serde_json::Value> {
        let lines = std::fs::read_to_string(s.dir().join(CLAIMS_LOG)).unwrap_or_default();
        let lines = lines.lines().map(|l| serde_json::from_str(l).unwrap());
        lines.collect()
    }

    #[test]
    fn with_one_person_ever_signed_in_here_agents_of_no_account_are_theirs_unasked_and_logged() {
        let (_d, s) = store();
        recorded_at(&s, "sous", 5);
        recorded_at(&s, "eng", 6);
        sign_in("user_now", "dro@example.com");
        assert_eq!(read(&s, &["sous", "eng"]), ["user_now,user_now", ""]);
        let said = log(&s);
        assert_eq!(said.len(), 1);
        assert_eq!(
            (&said[0]["by"], &said[0]["account"], &said[0]["by_yoke"]),
            (&"user_now".into(), &"this-mac:5-6".into(), &true.into())
        );
        // Read again, it is already answered; one added while signed out since then is answered too.
        recorded_at(&s, "late", 9);
        let all = ["sous", "eng", "late"];
        assert_eq!(read(&s, &all), ["user_now,user_now,user_now", ""]);
        assert_eq!(read(&s, &all), ["user_now,user_now,user_now", ""]);
        assert_eq!(log(&s).len(), 2);
        // The record still says nobody was signed in.
        assert_eq!(load(&s).unwrap().projects["p"]["sous"].who, mac("DROdio"));
    }

    #[test]
    fn the_persons_own_earlier_account_is_not_a_second_person() {
        let (_d, s) = store();
        // One by the address both verified, one by their yes.
        sign_in("user_before", "dro@example.com");
        assert_eq!(read(&s, &[]), ["", ""]);
        hired(&s, "p", "named", Some(signed_in_as("DROdio", "user_old"))).unwrap();
        edit(&s, |all| drop(all.accounts.remove("user_old"))).unwrap();
        recorded_at(&s, "sous", 5);
        sign_in("user_now", "dro@example.com");
        assert_eq!(read(&s, &["sous"]), ["", "sous"], "user_old may be anyone");
        claim(&s, "user_now", "user_old", Some(true)).unwrap();
        assert_eq!(read(&s, &["sous"]), ["user_now", ""]);
    }

    #[test]
    fn any_trace_of_another_account_on_this_mac_keeps_yoke_asking() {
        let write = |s: &Store, path: &str, words: &str| {
            let path = s.dir().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, words).unwrap();
        };
        let joined = |member: &str| format!(r#"{{"room":"r","member":"{member}"}}"#);
        let asks = |leave: &dyn Fn(&Store)| {
            let (_d, s) = store();
            recorded_at(&s, "sous", 5);
            leave(&s);
            sign_in("user_now", "dro@example.com");
            let [theirs, asked] = read(&s, &["sous"]);
            assert_ne!(theirs.is_empty(), asked.is_empty());
            !asked.is_empty()
        };
        assert!(!asks(&|_| ()));
        assert!(asks(&someone_else_signed_in));
        assert!(asks(&|s| {
            hired(s, "q", "hers", Some(signed_in("Pat"))).unwrap();
            forget_project(s, "q").unwrap();
            edit(s, |all| all.accounts.clear()).unwrap();
        }));
        assert!(asks(&|s| write(s, "memory-accounts/user_pat/m.json", "")));
        assert!(asks(&|s| write(s, "dm/self/user_pat.jsonl", "")));
        // Notes deleted since: the log of deletes stays once the copy kept for Undo is gone.
        let notes = |s: &Store| crate::dm::Store::to_self(s.dir());
        assert!(asks(&|s| {
            notes(s).keep_note("user_pat", "zqxv", 1).unwrap();
            assert!(notes(s).forget("user_pat", 2).unwrap());
            std::fs::remove_file(s.dir().join("dm/self/deleted/user_pat.2.jsonl")).unwrap();
        }));
        // A direct message, each way, and the copy a delete keeps for a day.
        let dm = |from: &str, to: &str| {
            let sent =
                serde_json::json!({"id": "d1", "from": from, "to": to, "text": "zqxv", "at": 1});
            format!("{sent}\n{{\"delivered\":\"d1\"}}\n")
        };
        let file = "dm/p/user_bo.jsonl";
        assert!(asks(&|s| write(s, file, &dm("user_pat", "user_bo"))));
        assert!(asks(&|s| write(s, file, &dm("user_bo", "user_pat"))));
        assert!(asks(&|s| {
            write(s, file, &dm("user_pat", "user_bo"));
            let kept = crate::dm::Store::new(s.dir(), "p");
            assert!(kept.forget("user_bo", 2).unwrap());
        }));
        // Whoever they write to never signed in here.
        assert!(!asks(&|s| {
            write(s, file, &dm("user_now", "user_bo"));
            write(s, "dm/.DS_Store", "");
            let kept = crate::dm::Store::new(s.dir(), "p");
            assert!(kept.forget("user_bo", 2).unwrap());
            write(s, file, &dm("user_bo", "user_now"));
        }));
        assert!(asks(&|s| write(s, "guest.json", &joined("user_pat"))));
        assert!(asks(&|s| write(
            s,
            "guest-rooms/r.json",
            &joined("user_pat")
        )));
        let aside = "guest-unopened/r.json";
        for path in ["guest.unreadable.json", aside] {
            assert!(asks(&|s| write(s, path, &joined("user_pat"))), "{path}");
        }
        for (log, key) in [
            ("deploys.jsonl", "account"),
            ("node-pairing.jsonl", "user"),
            ("memory-removals.jsonl", "user"),
        ] {
            let line = |who: &str| format!("{{\"at\":1}}\n{{\"{key}\":\"{who}\"}}\n");
            assert!(asks(&|s| write(s, log, &line("user_pat"))), "{log}");
            assert!(!asks(&|s| write(s, log, &line("user_now"))), "{log}");
        }
        // What can't be read may name someone else.
        for path in [
            "guest.json",
            aside,
            "deploys.jsonl",
            "guest-rooms",
            "dm",
            "dm/self/deleted/changes.jsonl",
            file,
        ] {
            assert!(asks(&|s| write(s, path, "{")), "{path}");
        }
        // Their own traces, and a room joined under no account, name nobody else.
        assert!(!asks(&|s| {
            write(s, "memory-accounts/user_now/m.json", "");
            write(s, "dm/self/user_now.jsonl", "");
            write(s, "guest.json", &joined("user_now"));
            write(s, "guest-rooms/r.json", &joined("m-1"));
        }));
    }

    #[test]
    fn undo_gives_back_what_yoke_took_and_it_can_be_taken_again() {
        let (_d, s) = store();
        recorded_at(&s, "sous", 5);
        sign_in("user_now", "dro@example.com");
        assert_eq!(read(&s, &["sous"]), ["user_now", ""]);
        let shown = |yours| Assumed {
            me: "user_now".into(),
            was: "this-mac:5-5".into(),
            yours,
            agents: vec![("p".into(), "sous".into())],
        };
        assert_eq!(assumed(&s).unwrap(), [shown(true)]);
        let answer = |yours| claim(&s, "user_now", "this-mac:5-5", Some(yours));
        answer(false).unwrap();
        // It stays undone, and Settings still offers it, as the log says.
        let last = log(&s).pop().unwrap();
        assert_eq!(last["undo"], "change it in Settings, under Agents");
        assert_eq!(read(&s, &["sous"]), ["", ""]);
        assert_eq!(assumed(&s).unwrap(), [shown(false)]);
        // Someone else adds agents here, then: Yoke asks about the next one.
        recorded_at(&s, "late", 9);
        assert_eq!(read(&s, &["sous", "late"]), [",", "late"]);
        answer(true).unwrap();
        assert_eq!(read(&s, &["sous", "late"]), ["user_now,user_now", ""]);
        answer(false).unwrap();
        // Someone who signs in later is asked about it, and their yes stands.
        sign_in("user_ana", "ana@example.com");
        assert_eq!(assumed(&s).unwrap(), []);
        claim(&s, "user_ana", "this-mac:5-5", Some(true)).unwrap();
        sign_in("user_now", "dro@example.com");
        assert!(answer(true).is_err());
        assert_eq!(read(&s, &["sous"]), ["", ""]);
    }

    #[test]
    fn undo_works_from_a_later_account_of_the_same_person() {
        let (_d, s) = store();
        recorded_at(&s, "sous", 5);
        sign_in("user_before", "dro@example.com");
        assert_eq!(read(&s, &["sous"]), ["user_before", ""]);
        edit(&s, |all| {
            let said = all.claims.get_mut("user_before").unwrap();
            said.get_mut("this-mac:5-5").unwrap().at = 1;
        })
        .unwrap();
        sign_in("user_now", "dro@example.com");
        assert_eq!(assumed(&s).unwrap()[0].me, "user_now");
        claim(&s, "user_now", "this-mac:5-5", Some(false)).unwrap();
        assert_eq!(read(&s, &["sous"]), ["", ""]);
        assert!(!assumed(&s).unwrap()[0].yours);
    }

    #[test]
    fn the_window_is_told_which_agents_a_no_or_someone_elses_yes_makes_not_theirs() {
        let (_d, s) = store();
        for (cook, since) in [("one", 5), ("two", 7), ("three", 9)] {
            recorded_at(&s, cook, since);
        }
        let not_mine = || {
            let me = SIGNED_IN.with(|p| p.borrow().clone()).unwrap();
            let marks = marks(&s, &["one", "two", "three"], &me, "not_mine").into_iter();
            marks
                .map(Option::unwrap_or_default)
                .collect::<Vec<_>>()
                .join(",")
        };
        someone_else_signed_in(&s);
        sign_in("user_now", "dro@example.com");
        assert_eq!(not_mine(), ",,");
        claim(&s, "user_now", "this-mac:5-9", Some(false)).unwrap();
        assert_eq!(not_mine(), "user_now,user_now,user_now");
        claim(&s, "user_now", "this-mac:5-9", None).unwrap();
        assert_eq!(not_mine(), ",,");
        // Someone else's yes to one; the two on either side of it are still to be asked about, the
        // later one not yet.
        edit(&s, |all| {
            let yes = Claim {
                yours: true,
                at: 1,
                by_yoke: false,
            };
            let said = BTreeMap::from([("this-mac:7-7".to_string(), yes)]);
            all.claims.insert("user_ana".into(), said);
        })
        .unwrap();
        assert_eq!(not_mine(), ",user_now,");
        assert_eq!(read(&s, &["one", "two", "three"]), [",,", "one"]);
        sign_in("user_ana", "ana@example.com");
        assert_eq!(not_mine(), ",,");
    }

    /// Sign in as `user_b`, with these answers saved, oldest first, each from an account that now
    /// has the same verified address.
    fn answered(s: &Store, said: &[(&str, &str, bool)]) {
        edit(s, |all| {
            for (at, (by, was, yours)) in (1..).zip(said) {
                all.accounts
                    .insert(by.to_string(), "dro@example.com".into());
                let answers = all.claims.entry(by.to_string()).or_default();
                let claim = Claim {
                    yours: *yours,
                    at,
                    by_yoke: false,
                };
                answers.insert(was.to_string(), claim);
            }
        })
        .unwrap();
        sign_in("user_b", "dro@example.com");
    }

    #[test]
    fn an_answer_taken_back_brings_no_older_one_back_and_can_be_given_again() {
        for (cook, was, older, theirs) in [
            ("old", "user_other", "user_other", "user_other"),
            ("nobody", "this-mac:5-5", "this-mac:4-9", ""),
        ] {
            for (a, b) in [(true, false), (false, true), (true, true)] {
                let (_d, s) = known_by_name();
                recorded_at(&s, "nobody", 5);
                answered(&s, &[("user_a", older, a), ("user_b", was, b)]);
                claim(&s, "user_b", was, None).unwrap();
                assert_eq!(read(&s, &[cook]), [theirs, cook], "{was}: {a}, then {b}");
                // Both answers taken back are in the log, each with how to give it again.
                let log = std::fs::read_to_string(s.dir().join(CLAIMS_LOG)).unwrap();
                for (line, (account, yours)) in log.lines().zip([(older, a), (was, b)]) {
                    let again = ["no again", "yes again"][usize::from(yours)];
                    assert!(line.contains(account) && line.contains(again), "{line}");
                }
                assert_eq!(log.lines().count(), 2);
                claim(&s, "user_b", was, Some(b)).unwrap();
                let now = if b { "user_b" } else { theirs };
                assert_eq!(read(&s, &[cook]), [now, ""], "{was}: {b} again");
            }
        }
    }

    #[test]
    fn an_answer_is_taken_back_under_each_account_whose_answers_count() {
        let (_d, s) = known_by_name();
        recorded_at(&s, "nobody", 5);
        // `user_a`, by its address, though its own agents aren't theirs; `user_other`, by their yes.
        let said = [
            ("user_a", "user_twin", true),
            ("user_other", "this-mac:4-9", true),
            ("user_b", "user_a", false),
            ("user_b", "user_other", true),
            ("user_b", "user_twin", false),
            ("user_b", "this-mac:5-5", false),
        ];
        answered(&s, &said);
        edit(&s, |all| drop(all.accounts.remove("user_other"))).unwrap();
        for (cook, was, theirs) in [
            ("twin", "user_twin", "user_twin"),
            ("nobody", "this-mac:5-5", ""),
        ] {
            claim(&s, "user_b", was, None).unwrap();
            assert_eq!(read(&s, &[cook]), [theirs, cook]);
        }
    }

    #[test]
    fn yoke_asks_again_after_an_undo_and_never_says_yes_itself() {
        // Nobody else has signed in here. What was said: a no over an older yes, or Yoke's own yes.
        for by_yoke in [false, true] {
            let (_d, s) = store();
            recorded_at(&s, "sous", 5);
            if by_yoke {
                sign_in("user_b", "dro@example.com");
            } else {
                let said = [
                    ("user_a", "this-mac:4-9", true),
                    ("user_b", "this-mac:5-5", false),
                ];
                answered(&s, &said);
            }
            let theirs = ["", "user_b"][usize::from(by_yoke)];
            assert_eq!(read(&s, &["sous"]), [theirs, ""]);
            claim(&s, "user_b", "this-mac:5-5", None).unwrap();
            for _ in 0..2 {
                assert_eq!(read(&s, &["sous"]), ["", "sous"], "by Yoke: {by_yoke}");
            }
            // A yes only Yoke gave isn't logged as one they gave.
            let last = log(&s).pop().unwrap();
            let again = ["answer no again", "answer yes when Yoke asks"][usize::from(by_yoke)];
            assert_eq!(last["undo"], again);
            // Their own yes then counts, and Yoke answers about agents added later as before.
            claim(&s, "user_b", "this-mac:5-5", Some(true)).unwrap();
            assert!(!load(&s).unwrap().claims["user_b"]["this-mac:5-5"].by_yoke);
            recorded_at(&s, "late", 12);
            assert_eq!(read(&s, &["sous", "late"]), ["user_b,user_b", ""]);
        }
        // An older yes goes with all it was about, also agents the undone answer wasn't about.
        let (_d, s) = store();
        recorded_at(&s, "sous", 8);
        let said = [
            ("user_a", "this-mac:4-9", true),
            ("user_b", "this-mac:5-5", false),
        ];
        answered(&s, &said);
        claim(&s, "user_b", "this-mac:5-5", None).unwrap();
        assert_eq!(read(&s, &["sous"]), ["", "sous"]);
    }

    #[test]
    fn a_person_can_always_say_no_to_agents_that_count_as_theirs() {
        let (_d, s) = known_by_name();
        recorded_at(&s, "nobody", 5);
        answered(
            &s,
            &[
                ("user_a", "user_other", true),
                ("user_a", "this-mac:4-9", true),
            ],
        );
        for (cook, was, theirs) in [
            ("old", "user_other", "user_other"),
            ("nobody", "this-mac:5-5", ""),
        ] {
            assert_eq!(read(&s, &[cook]), ["user_b", ""]);
            // Only a no: a yes needs a question.
            assert!(claim(&s, "user_b", was, Some(true)).is_err());
            claim(&s, "user_b", was, Some(false)).unwrap();
            assert_eq!(read(&s, &[cook]), [theirs, ""]);
        }
        // Not to anyone else's.
        assert!(claim(&s, "user_b", "user_pat", Some(false)).is_err());
        // Taking back a no about an account with the same address asks nothing, and the log says so.
        claim(&s, "user_b", "user_a", Some(false)).unwrap();
        let log = std::fs::read_to_string(s.dir().join(CLAIMS_LOG)).unwrap();
        assert!(log
            .lines()
            .last()
            .unwrap()
            .contains("count as theirs again"));
        claim(&s, "user_b", "user_a", None).unwrap();
        let (_, theirs) = earlier_accounts(&s, &known_person().unwrap()).unwrap();
        assert!(theirs.counts("user_a") && !theirs.ask.contains("user_a"));
    }

    #[test]
    fn one_persons_no_leaves_another_to_be_asked_and_the_newest_of_their_own_answers_wins() {
        let (_d, s) = store();
        someone_else_signed_in(&s);
        recorded_at(&s, "sous", 5);
        sign_in("user_now", "dro@example.com");
        assert_eq!(read(&s, &["sous"]), ["", "sous"]);
        claim(&s, "user_now", "this-mac:5-5", Some(false)).unwrap();
        sign_in("user_moved", "new@example.com");
        assert_eq!(read(&s, &["sous"]), ["", "sous"]);
        claim(&s, "user_moved", "this-mac:5-5", Some(true)).unwrap();
        // Both accounts turn out to be one person's, who said no under one and yes under the other.
        sign_in("user_moved", "dro@example.com");
        let answered_at = |by: &str, at: u64| {
            edit(&s, |all| {
                let said = all.claims.get_mut(by).unwrap();
                said.get_mut("this-mac:5-5").unwrap().at = at;
            })
            .unwrap();
        };
        answered_at("user_now", 1);
        answered_at("user_moved", 2);
        assert_eq!(read(&s, &["sous"]), ["user_moved", ""]);
        answered_at("user_now", 3);
        assert_eq!(read(&s, &["sous"]), ["", ""]);
        // The older no, given again under its own account, goes over the later yes, and is logged
        // once: one more changes nothing.
        answered_at("user_moved", 4);
        sign_in("user_now", "dro@example.com");
        assert_eq!(read(&s, &["sous"]), ["user_now", ""]);
        for _ in 0..2 {
            claim(&s, "user_now", "this-mac:5-5", Some(false)).unwrap();
            assert_eq!(read(&s, &["sous"]), ["", ""]);
            let log = std::fs::read_to_string(s.dir().join(CLAIMS_LOG)).unwrap();
            assert_eq!(log.lines().count(), 3);
        }
    }

    /// The `key` each of `p`'s agents' owners gets in the window, for `me`.
    fn marks(s: &Store, cooks: &[&str], me: &Person, key: &str) -> Vec<Option<String>> {
        let mut st = status(cooks);
        stamp(s, "p", &mut st, || panic!("every cook is recorded")).unwrap();
        let v = for_window(s, "p", st, Some(me)).unwrap();
        (v["agents"].as_array().unwrap().iter())
            .map(|a| a["owner"][key].as_str().map(String::from))
            .collect()
    }

    /// The `same_as` each of `p`'s agents gets in the window, for `me`.
    fn marked(s: &Store, cooks: &[&str], me: &Person) -> Vec<Option<String>> {
        marks(s, cooks, me, "same_as")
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
        let v = for_window(&s, "p", st, None).unwrap();
        assert!(v["agents"][0]["owner"].get("same_as").is_none());
    }

    #[test]
    fn only_the_hosts_window_learns_that_work_waits() {
        let mut st = status(&["sous"]);
        st.awaiting_release = Some("a1".into());
        let shared = serde_json::to_value(&st).unwrap();
        assert!(shared.get("awaiting_release").is_none());
        let v = for_window(&store().1, "p", st, None).unwrap();
        assert_eq!(v["awaiting_release"], true);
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
