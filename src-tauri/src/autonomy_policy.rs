//! What an agent may do for whoever asked, in one project: the one place that decides it.
//!
//! Each agent owner has a policy per project: their own level, and one for each role of the people
//! invited to it. An agent acts at the lowest of the owner's level, the level for the requester's
//! role, and the agent's own level when it has one ([`crate::agent_autonomy`]), so none of them can
//! raise another. Admins (the stored role `owner`) follow the owner's own level unless given one;
//! Team leads start at Senior and Collaborators at Teammate. A role keeps its saved level while
//! the owner's is lower, and is back at it when the owner's goes up again.
//!
//! [`decide`] takes who asked as an id and looks their role up itself, in the project's current
//! member list ([`Roster`]), so no caller can pass on a role from a message. Someone it can't
//! place, a Viewer, and a role this version doesn't know get answers and nothing done. While a
//! policy can't be read, or a newer Yoke wrote it, everything asks the owner. A decision holds only
//! for the moment it is made: decide again right before acting, for queued and resumed work too.
//!
//! Policies are kept in `autonomy-policy/<project>.json`, each change a line in
//! `autonomy-policy/<project>.jsonl` with the policy before and after. A project with none saved
//! goes by the one Autonomy setting for every project (`risk-levels.json` and
//! `autonomy-instructions.json`), read each time so a change there still counts, and its first save
//! starts from a copy of it.
//!
//! The request gate (`HostRoom::passes`) asks whether a request reaches its agent without the
//! owner's Approve ([`Area::Reach`]), and what the agent is told of the request
//! ([`crate::preamble`], [`crate::chat::guest_mark`]) is the requester's [`Standing`].

use std::collections::BTreeMap;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::owners::Who;
use crate::risk::{Autonomy, Definitions, Level};
use crate::room::RoomRole;
use crate::store::{read_json, write_json};

const DIR: &str = "autonomy-policy";
const VERSION: u32 = 1;

/// The key of an owner with no Yoke sign-in: whoever uses this Mac.
const THIS_MAC: &str = "this-mac";

/// Why a save is refused when the policy changed since it was read.
pub const CHANGED_SINCE: &str =
    "This project's autonomy changed since you opened it. Its current setting is shown now.";

/// Held across each read, change and write, so two saves can't lose one.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A level, with the owner's fine-tuning of it and their own wording for agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rule {
    pub level: Autonomy,
    /// The level was worked out from an older install's merge threshold, not picked. A YOLO the
    /// owner never picked is Senior for everyone else's requests.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub inferred: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_before_merging_at: Option<Level>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask_before_acting_at: Option<Level>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automatic_deploys: Option<bool>,
    /// The owner's own wording, for each level they edited.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub instructions: BTreeMap<Autonomy, String>,
}

impl Rule {
    pub fn at(level: Autonomy) -> Self {
        Self {
            level,
            inferred: false,
            ask_before_merging_at: None,
            ask_before_acting_at: None,
            automatic_deploys: None,
            instructions: BTreeMap::new(),
        }
    }

    fn limits(&self) -> Limits {
        let act = (self.ask_before_acting_at).unwrap_or(self.level.action_threshold());
        Limits {
            level: self.level,
            // A merge is an action too, so it never goes ahead where other actions ask.
            merge: (self.ask_before_merging_at)
                .unwrap_or(self.level.merge_threshold())
                .min(act),
            act,
            deploys: (self.automatic_deploys)
                .unwrap_or(self.level == Autonomy::Yolo && !self.inferred),
        }
    }

    /// The same for someone else's request, which a YOLO nobody picked doesn't let through.
    fn limits_for_others(&self) -> Limits {
        let limits = self.limits();
        if self.inferred {
            limits.lowest(Rule::at(Autonomy::Senior).limits())
        } else {
            limits
        }
    }
}

/// What each risk level means in the project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Risks {
    pub low: String,
    pub medium: String,
    pub high: String,
    pub very_high: String,
}

/// One agent owner's policy in one project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    /// For the owner's own requests, and the ceiling for everyone else's.
    pub own: Rule,
    /// None is the same as `own`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub admins: Option<Rule>,
    pub leads: Rule,
    pub collaborators: Rule,
    pub risks: Risks,
}

impl Policy {
    fn check(&self) -> io::Result<()> {
        let r = &self.risks;
        crate::risk::check_definitions([&r.low, &r.medium, &r.high, &r.very_high])?;
        [&self.own, &self.leads, &self.collaborators]
            .into_iter()
            .chain(&self.admins)
            .flat_map(|rule| rule.instructions.values())
            .try_for_each(|text| crate::risk::check_instructions(text))
    }

    /// The one setting for every project as a policy: the owner's own requests go as they did.
    /// An owner who turned off merging what Admins ask for keeps that, for every role: no one
    /// invited merges what an Admin can't.
    fn from_setting(d: Definitions, instructions: BTreeMap<Autonomy, String>) -> Self {
        let own = Rule {
            level: d.profile(),
            inferred: d.autonomy.is_none(),
            ask_before_merging_at: Some(d.ask_before_merging_at),
            ask_before_acting_at: d.ask_before_acting_at,
            automatic_deploys: d.automatic_deploys,
            instructions,
        };
        let merges_ask = d.owner_merges == Some(false);
        let role = |rule: Rule| Rule {
            ask_before_merging_at: merges_ask.then_some(Level::Low),
            instructions: BTreeMap::new(),
            ..rule
        };
        Self {
            admins: merges_ask.then(|| role(own.clone())),
            own,
            leads: role(Rule::at(Autonomy::Senior)),
            collaborators: role(Rule::at(Autonomy::Teammate)),
            risks: Risks {
                low: d.low,
                medium: d.medium,
                high: d.high,
                very_high: d.very_high,
            },
        }
    }

    /// The limits for a role's requests before the agent's own level. A Viewer's never get this
    /// far ([`decide`]); if one did, everything would ask.
    fn for_role(&self, role: RoomRole) -> Limits {
        let own = self.own.limits_for_others();
        match role {
            RoomRole::Owner => (self.admins.as_ref()).map_or(own, |r| own.lowest(r.limits())),
            RoomRole::Lead => own.lowest(self.leads.limits()),
            RoomRole::Collaborator => own.lowest(self.collaborators.limits()),
            RoomRole::Viewer => own.lowest(Rule::at(Autonomy::Intern).limits()),
        }
    }
}

/// A level and where it asks, once every rule that applies has lowered it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub level: Autonomy,
    /// A merge at this risk or higher asks.
    pub merge: Level,
    /// Any other change at this risk or higher asks.
    pub act: Level,
    /// Whether a deployment below `act` goes without asking.
    pub deploys: bool,
}

/// What an agent may do for one requester now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// Answers and nothing done: a Viewer, or someone whose role can't be told now.
    AnswerOnly,
    /// The policy can't be read, so everything asks the agent's owner.
    AsksAll,
    Works(Limits),
}

impl Limits {
    fn lowest(self, other: Self) -> Self {
        Self {
            level: self.level.min(other.level),
            merge: self.merge.min(other.merge),
            act: self.act.min(other.act),
            deploys: self.deploys && other.deploys,
        }
    }

    fn allows(&self, area: Area, risk: Level) -> bool {
        match area {
            Area::Merge => risk < self.merge,
            Area::Deploy => self.deploys && risk < self.act,
            Area::Act => risk < self.act,
            Area::Reach => self.level == Autonomy::Yolo,
            Area::Reserved => false,
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Saved {
    version: u32,
    /// Owner → their policy.
    owners: BTreeMap<String, Policy>,
}

#[derive(Debug, Serialize)]
struct Logged<'a> {
    at: u64,
    owner: &'a str,
    by: &'a str,
    before: &'a Policy,
    after: &'a Policy,
}

fn key(owner: &Who) -> &str {
    owner.user_id.as_deref().unwrap_or(THIS_MAC)
}

/// `project`'s file with `ext`. A project id is letters and digits, so it can't name a file
/// outside the folder.
fn path(dir: &Path, project: &str, ext: &str) -> io::Result<PathBuf> {
    if project.is_empty() || !project.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("bad project id: {project:?}"),
        ));
    }
    Ok(dir.join(DIR).join(format!("{project}.{ext}")))
}

fn read(dir: &Path, project: &str) -> io::Result<Saved> {
    let Some(saved) = read_json::<Saved>(&path(dir, project, "json")?)? else {
        return Ok(Saved {
            version: VERSION,
            ..Saved::default()
        });
    };
    if saved.version != VERSION {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("autonomy policy version {} isn't known", saved.version),
        ));
    }
    Ok(saved)
}

fn from_setting(dir: &Path) -> io::Result<Policy> {
    Ok(Policy::from_setting(
        crate::risk::load(dir)?,
        crate::risk::saved_instructions(dir)?,
    ))
}

/// `owner`'s policy in `project`: their saved one, or else the one setting for every project.
/// Signed in, when only others saved one here, it starts at Intern: one of them may be the same
/// person signed in another way, whose policy may be stricter than that setting. Signed out, the
/// others' bind as well ([`binding`]).
pub fn load(dir: &Path, project: &str, owner: &Who) -> io::Result<Policy> {
    let mut saved = read(dir, project)?;
    if let Some(policy) = saved.owners.remove(key(owner)) {
        return Ok(policy);
    }
    let mut policy = from_setting(dir)?;
    if owner.user_id.is_some() && !saved.owners.is_empty() {
        policy.own = Rule {
            instructions: policy.own.instructions,
            ..Rule::at(Autonomy::Intern)
        };
    }
    Ok(policy)
}

/// The policies that all bind `owner`'s agents in `project`. An agent recorded with no sign-in
/// may belong to anyone who signs in on this Mac, so every policy saved here binds it, beside the
/// one saved with no sign-in or else the one setting: someone's save only ever lowers it.
fn binding(dir: &Path, project: &str, owner: &Who) -> io::Result<Vec<Policy>> {
    let mut policies = vec![load(dir, project, owner)?];
    if owner.user_id.is_none() {
        let mut others = read(dir, project)?.owners;
        others.remove(THIS_MAC);
        policies.extend(others.into_values());
    }
    Ok(policies)
}

/// Save `after` as `owner`'s policy in `project`, as `by`, if it is still `before`.
pub fn save(
    dir: &Path,
    project: &str,
    owner: &Who,
    before: &Policy,
    after: Policy,
    by: &str,
) -> io::Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    if load(dir, project, owner)? != *before {
        return Err(io::Error::other(CHANGED_SINCE));
    }
    after.check()?;
    let mut saved = read(dir, project)?;
    let line = serde_json::to_string(&Logged {
        at: crate::chat::now_ms(),
        owner: key(owner),
        by,
        before,
        after: &after,
    })?;
    std::fs::create_dir_all(dir.join(DIR))?;
    // Logged first: a change that can't be logged isn't made.
    let mut log = (std::fs::OpenOptions::new().create(true).append(true))
        .open(path(dir, project, "jsonl")?)?;
    writeln!(log, "{line}")?;
    saved.owners.insert(key(owner).into(), after);
    write_json(&path(dir, project, "json")?, &saved)
}

/// A removed project's policies go, so one added again under its id starts with none. Their log
/// stays.
pub fn forget_project(dir: &Path, project: &str) -> io::Result<()> {
    let _writing = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    match std::fs::remove_file(path(dir, project, "json")?) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Who is in a project now.
pub trait Roster {
    /// `member`'s role, only while they are let in, not removed, and the list is known to be
    /// current; None otherwise.
    fn role_now(&self, project: &str, member: &str) -> Option<RoomRole>;
}

/// Who asked, by an identity Yoke checked itself, never by what a message says.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Asker<'a> {
    /// The person the agent belongs to, or Yoke's own work for them.
    AgentOwner,
    /// Someone invited to the project, by their member id.
    Member(&'a str),
    Unknown,
}

/// The kind of thing an agent is about to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Area {
    Merge,
    Deploy,
    /// Anything else that changes something.
    Act,
    /// Taking up a request at all without the owner's Approve, whatever its risk: nobody has
    /// rated a message yet, so only YOLO allows it.
    Reach,
    /// Always the owner's: spending money, a sign-in, acting as them with outsiders, or
    /// destroying what can't be recovered.
    Reserved,
}

#[derive(Debug, Clone, Copy)]
pub struct Request<'a> {
    pub project: &'a str,
    pub owner: &'a Who,
    /// `sous` for the Concierge.
    pub agent: &'a str,
    pub asker: Asker<'a>,
    pub area: Area,
    pub risk: Level,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allowed,
    /// The agent's owner approves it first.
    NeedsApproval,
    /// The agent may answer, and does nothing for them.
    AnswerOnly,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Decision {
    pub verdict: Verdict,
    /// What the agent works at for this request; None when it can't be told, or is answer-only.
    pub level: Option<Autonomy>,
    /// Who approves what needs it: always the agent's owner.
    pub approver: Who,
    /// Changes whenever the policy, the requester's role or the agent's own level does, so an
    /// approval can be tied to what it was given under.
    pub revision: String,
}

/// Whether `r.agent` may do this for whoever asked, now.
pub fn decide(dir: &Path, roster: &dyn Roster, r: &Request) -> Decision {
    let (standing, revision) = settle(dir, roster, r.project, r.owner, r.agent, r.asker);
    let (verdict, level) = match standing {
        Standing::AnswerOnly => (Verdict::AnswerOnly, None),
        Standing::AsksAll => (Verdict::NeedsApproval, None),
        Standing::Works(limits) if limits.allows(r.area, r.risk) => {
            (Verdict::Allowed, Some(limits.level))
        }
        Standing::Works(limits) => (Verdict::NeedsApproval, Some(limits.level)),
    };
    Decision {
        verdict,
        level,
        approver: r.owner.clone(),
        revision,
    }
}

/// What `owner`'s `agent` may do for `asker` now: all of what [`decide`] would say, for telling
/// the agent.
pub fn standing(
    dir: &Path,
    roster: &dyn Roster,
    project: &str,
    owner: &Who,
    agent: &str,
    asker: Asker,
) -> Standing {
    settle(dir, roster, project, owner, agent, asker).0
}

/// The standing, and the revision it was worked out from.
fn settle(
    dir: &Path,
    roster: &dyn Roster,
    project: &str,
    owner: &Who,
    agent: &str,
    asker: Asker,
) -> (Standing, String) {
    let role = match asker {
        Asker::AgentOwner => None,
        Asker::Member(id) => match roster.role_now(project, id) {
            Some(RoomRole::Viewer) => return (Standing::AnswerOnly, revision(&"viewer")),
            Some(role) => Some(role),
            None => return (Standing::AnswerOnly, revision(&"unknown")),
        },
        Asker::Unknown => return (Standing::AnswerOnly, revision(&"unknown")),
    };
    let read = binding(dir, project, owner)
        .map_err(|e| e.to_string())
        .and_then(|policies| {
            let own =
                crate::agent_autonomy::own_level(dir, project, agent).map_err(|e| e.to_string())?;
            Ok((policies, own))
        });
    let (policies, agent) = match read {
        Ok(read) => read,
        Err(e) => {
            eprintln!("yoke: autonomy policy: {e}; asking the agent's owner");
            return (Standing::AsksAll, revision(&"unreadable"));
        }
    };
    let mut limits = (policies.iter())
        .map(|p| role.map_or_else(|| p.own.limits(), |role| p.for_role(role)))
        .reduce(Limits::lowest)
        .expect("at least one policy binds");
    // Only a level below the rest lowers anything: at the same one, the owner's fine-tuning stays.
    if let Some(level) = agent.filter(|a| *a < limits.level) {
        limits = limits.lowest(Rule::at(level).limits());
    }
    (Standing::Works(limits), revision(&(policies, role, agent)))
}

fn revision(of: &impl Serialize) -> String {
    let json = serde_json::to_vec(of).expect("a policy serializes");
    format!("{:x}", Sha256::digest(json))
}

/// The agents in `project` whose own level is above what `owner`'s policy lets any of theirs work
/// at, which no longer raises them.
pub fn held_down(dir: &Path, project: &str, owner: &Who) -> crate::bridge::Result<Vec<String>> {
    let policies = binding(dir, project, owner)?;
    Ok(crate::agent_autonomy::own_levels(dir, project)?
        .into_iter()
        .filter(|(_, level)| policies.iter().any(|p| *level > p.own.level))
        .map(|(agent, _)| agent)
        .collect())
}

/// The agents in `project` at YOLO of their own whose owner's level is below it, so other people's
/// requests to them wait like any other. `host` owns those with no owner recorded.
pub fn held_from_yolo(dir: &Path, project: &str, host: &str) -> crate::bridge::Result<Vec<String>> {
    let mut held = Vec::new();
    for (agent, level) in crate::agent_autonomy::own_levels(dir, project)? {
        let owner = crate::owners::of(dir, project, &agent, host)?;
        let below = |p: &Policy| p.own.limits_for_others().level < Autonomy::Yolo;
        if level == Autonomy::Yolo && binding(dir, project, &owner)?.iter().any(below) {
            held.push(agent);
        }
    }
    Ok(held)
}

#[cfg(test)]
mod tests {
    use super::*;
    use Autonomy::*;

    /// Member id → role, for the people in the project now.
    struct Here(BTreeMap<&'static str, RoomRole>);

    impl Roster for Here {
        fn role_now(&self, project: &str, member: &str) -> Option<RoomRole> {
            (self.0.get(member).copied()).filter(|_| project == "P" || project == "Q")
        }
    }

    fn here() -> Here {
        Here(BTreeMap::from([
            ("admin", RoomRole::Owner),
            ("lead", RoomRole::Lead),
            ("collab", RoomRole::Collaborator),
            ("viewer", RoomRole::Viewer),
        ]))
    }

    fn dan() -> Who {
        Who {
            name: "Dan".into(),
            user_id: Some("user_dan".into()),
        }
    }

    /// The one setting for every project, at a level the owner picked.
    fn setting(dir: &Path, level: Autonomy) -> Definitions {
        let d = Definitions {
            autonomy: Some(level),
            ask_before_merging_at: level.merge_threshold(),
            ..Definitions::default()
        };
        crate::risk::save(dir, &d).unwrap();
        d
    }

    fn change(dir: &Path, project: &str, with: impl FnOnce(&mut Policy)) {
        let before = load(dir, project, &dan()).unwrap();
        let mut after = before.clone();
        with(&mut after);
        save(dir, project, &dan(), &before, after, "Dan").unwrap();
    }

    fn cap(dir: &Path, project: &str, agent: &str, level: Autonomy) {
        let defs = crate::risk::load(dir).unwrap();
        let setting = crate::agent_autonomy::Setting {
            level: Some(level),
            approves: Vec::new(),
        };
        let n = crate::agent_autonomy::view(dir, &defs, project, agent)
            .unwrap()
            .version;
        crate::agent_autonomy::set(dir, &defs, project, agent, setting, "Dan", true, n).unwrap();
    }

    fn ask(dir: &Path, project: &str, asker: Asker, area: Area, risk: Level) -> Decision {
        let r = Request {
            project,
            owner: &dan(),
            agent: "eng1",
            asker,
            area,
            risk,
        };
        decide(dir, &here(), &r)
    }

    fn level(dir: &Path, asker: Asker) -> Option<Autonomy> {
        ask(dir, "P", asker, Area::Act, Level::Low).level
    }

    const ADMIN: Asker = Asker::Member("admin");
    const LEAD: Asker = Asker::Member("lead");
    const COLLAB: Asker = Asker::Member("collab");

    #[test]
    fn each_role_starts_where_the_owner_decided_and_the_owners_level_caps_them_all() {
        // The owner's level, then what an Admin, a Team lead and a Collaborator get at it.
        for (own, admin, lead, collab) in [
            (Yolo, Yolo, Senior, Teammate),
            (Senior, Senior, Senior, Teammate),
            (Teammate, Teammate, Teammate, Teammate),
            (Apprentice, Apprentice, Apprentice, Apprentice),
            (Intern, Intern, Intern, Intern),
        ] {
            let d = tempfile::tempdir().unwrap();
            setting(d.path(), own);
            assert_eq!(level(d.path(), Asker::AgentOwner), Some(own));
            assert_eq!(level(d.path(), ADMIN), Some(admin), "Admin at {own:?}");
            assert_eq!(level(d.path(), LEAD), Some(lead), "Team lead at {own:?}");
            assert_eq!(level(d.path(), COLLAB), Some(collab), "Collab at {own:?}");
        }
    }

    #[test]
    fn every_combination_works_at_the_lowest_of_the_three_levels() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        let rank = |l: Autonomy| match l {
            Intern => 0,
            Apprentice => 1,
            Teammate => 2,
            Senior => 3,
            Yolo => 4,
        };
        let mut seen = 0;
        for own in Autonomy::ALL {
            for role in Autonomy::ALL {
                change(d.path(), "P", |p| {
                    p.own = Rule::at(own);
                    p.admins = Some(Rule::at(role));
                    p.leads = Rule::at(role);
                    p.collaborators = Rule::at(role);
                });
                for agent in Autonomy::ALL {
                    cap(d.path(), "P", "eng1", agent);
                    for asker in [ADMIN, LEAD, COLLAB] {
                        let got = level(d.path(), asker).unwrap();
                        let all = [own, role, agent];
                        assert!(all.contains(&got), "{all:?} gave {got:?}");
                        assert!(
                            all.iter().all(|l| rank(got) <= rank(*l)),
                            "{all:?}: {got:?}"
                        );
                        seen += 1;
                    }
                    let mine = level(d.path(), Asker::AgentOwner).unwrap();
                    assert_eq!(rank(mine), rank(own).min(rank(agent)));
                }
            }
        }
        assert_eq!(seen, 375);
    }

    #[test]
    fn each_area_asks_from_its_own_risk_and_reserved_work_always_asks() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        // Who asked, the area, and the highest risk that goes ahead without the owner.
        for (asker, area, highest) in [
            (Asker::AgentOwner, Area::Merge, Some(Level::High)),
            (Asker::AgentOwner, Area::Deploy, Some(Level::High)),
            (ADMIN, Area::Merge, Some(Level::High)),
            (LEAD, Area::Merge, Some(Level::Medium)),
            (LEAD, Area::Act, Some(Level::High)),
            (LEAD, Area::Deploy, None),
            (COLLAB, Area::Merge, Some(Level::Low)),
            (COLLAB, Area::Act, Some(Level::Medium)),
            (COLLAB, Area::Deploy, None),
            (Asker::AgentOwner, Area::Reserved, None),
            (ADMIN, Area::Reserved, None),
        ] {
            for risk in Level::ALL {
                let got = ask(d.path(), "P", asker, area, risk);
                let want = if highest.is_some_and(|h| risk <= h) {
                    Verdict::Allowed
                } else {
                    Verdict::NeedsApproval
                };
                assert_eq!(got.verdict, want, "{asker:?} {area:?} {risk:?}");
                assert_eq!(got.approver, dan());
            }
        }
    }

    #[test]
    fn someone_it_cant_place_gets_answers_only_whatever_the_policy() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        let mut roster = here();
        // A role a newer relay names reads as Viewer.
        let newer: RoomRole = serde_json::from_str(r#""superuser""#).unwrap();
        roster.0.insert("newer", newer);
        for asker in [
            Asker::Unknown,
            Asker::Member("nobody"),
            Asker::Member(""),
            Asker::Member("viewer"),
            Asker::Member("newer"),
        ] {
            let r = Request {
                project: "P",
                owner: &dan(),
                agent: "eng1",
                asker,
                area: Area::Act,
                risk: Level::Low,
            };
            let got = decide(d.path(), &roster, &r);
            assert_eq!(got.verdict, Verdict::AnswerOnly, "{asker:?}");
            assert_eq!(got.level, None);
        }
    }

    #[test]
    fn only_the_owners_yolo_lets_a_request_through_unasked_and_only_an_admins() {
        let d = tempfile::tempdir().unwrap();
        let reach = |asker| ask(d.path(), "P", asker, Area::Reach, Level::Low).verdict;
        let lower = [Asker::Member("lead"), Asker::Member("collab")];
        for level in Autonomy::ALL {
            setting(d.path(), level);
            let want = if level == Yolo {
                Verdict::Allowed
            } else {
                Verdict::NeedsApproval
            };
            assert_eq!(reach(ADMIN), want, "{level:?}");
            assert_eq!(lower.map(reach), [Verdict::NeedsApproval; 2], "{level:?}");
        }
        // The agent's own level holds it back, and never lets anyone through.
        cap(d.path(), "P", "eng1", Senior);
        assert_eq!(reach(ADMIN), Verdict::NeedsApproval);
        setting(d.path(), Senior);
        cap(d.path(), "P", "eng1", Yolo);
        assert_eq!(reach(ADMIN), Verdict::NeedsApproval);
        // A YOLO worked out from an older threshold isn't the owner's pick.
        let old = Definitions {
            ask_before_merging_at: Level::VeryHigh,
            ..Definitions::default()
        };
        crate::risk::save(d.path(), &old).unwrap();
        assert_eq!(reach(ADMIN), Verdict::NeedsApproval);
    }

    #[test]
    fn turning_off_invited_peoples_merges_holds_every_role_and_nothing_else() {
        let d = tempfile::tempdir().unwrap();
        for level in [Senior, Yolo] {
            let on = setting(d.path(), level);
            let act = |asker| ask(d.path(), "P", asker, Area::Act, Level::Low).verdict;
            let merge = |asker| ask(d.path(), "P", asker, Area::Merge, Level::Low).verdict;
            let invited = [ADMIN, Asker::Member("lead"), Asker::Member("collab")];
            assert_eq!(invited.map(merge), [Verdict::Allowed; 3]);
            let deploy = ask(d.path(), "P", ADMIN, Area::Deploy, Level::Low).verdict;
            let off = Definitions {
                owner_merges: Some(false),
                ..on
            };
            crate::risk::save(d.path(), &off).unwrap();
            assert_eq!(invited.map(merge), [Verdict::NeedsApproval; 3]);
            assert_eq!(invited.map(act), [Verdict::Allowed; 3]);
            let after = ask(d.path(), "P", ADMIN, Area::Deploy, Level::Low).verdict;
            assert_eq!(after, deploy);
            assert_eq!(merge(Asker::AgentOwner), Verdict::Allowed);
        }
    }

    #[test]
    fn agents_at_a_yolo_above_their_owners_level_are_named() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Senior);
        cap(d.path(), "P", "eng1", Yolo);
        cap(d.path(), "P", "eng2", Teammate);
        let held = || held_from_yolo(d.path(), "P", "Dan").unwrap();
        assert_eq!(held(), ["eng1"]);
        assert!(held_from_yolo(d.path(), "Q", "Dan").unwrap().is_empty());
        setting(d.path(), Yolo);
        assert!(held().is_empty());
    }

    #[test]
    fn a_demotion_or_removal_counts_at_the_next_decision() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        let mut roster = here();
        let who = dan();
        let r = Request {
            project: "P",
            owner: &who,
            agent: "eng1",
            asker: ADMIN,
            area: Area::Merge,
            risk: Level::High,
        };
        let first = decide(d.path(), &roster, &r);
        assert_eq!(first.verdict, Verdict::Allowed);
        roster.0.insert("admin", RoomRole::Collaborator);
        let demoted = decide(d.path(), &roster, &r);
        assert_eq!(demoted.verdict, Verdict::NeedsApproval);
        assert_ne!(demoted.revision, first.revision);
        roster.0.remove("admin");
        assert_eq!(decide(d.path(), &roster, &r).verdict, Verdict::AnswerOnly);
    }

    #[test]
    fn a_change_in_one_project_leaves_the_others_and_other_owners_alone() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        change(d.path(), "P", |p| p.own = Rule::at(Intern));
        let act = |project| ask(d.path(), project, ADMIN, Area::Act, Level::Low);
        assert_eq!(act("P").verdict, Verdict::NeedsApproval);
        assert_eq!(act("Q").verdict, Verdict::Allowed);
        // Nor does one owner's save change another's.
        let ana = Who {
            name: "Ana".into(),
            user_id: Some("user_ana".into()),
        };
        let start = load(d.path(), "P", &ana).unwrap();
        let picked = Policy {
            own: Rule::at(Senior),
            ..start.clone()
        };
        save(d.path(), "P", &ana, &start, picked, "Ana").unwrap();
        change(d.path(), "P", |p| p.own = Rule::at(Apprentice));
        change(d.path(), "P", |p| p.own = Rule::at(Intern));
        assert_eq!(load(d.path(), "P", &ana).unwrap().own.level, Senior);
        // Its agents' own levels are per project too.
        cap(d.path(), "Q", "eng1", Teammate);
        assert_eq!(act("Q").level, Some(Teammate));
        assert_eq!(act("P").level, Some(Intern));
    }

    #[test]
    fn signing_in_or_out_or_as_someone_else_never_loosens_a_saved_policy() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        let out = Who {
            name: "Dan".into(),
            user_id: None,
        };
        let ana = Who {
            name: "Ana".into(),
            user_id: Some("user_ana".into()),
        };
        let put = |who: &Who, level| {
            let before = load(d.path(), "P", who).unwrap();
            let after = Policy {
                own: Rule::at(level),
                ..before.clone()
            };
            save(d.path(), "P", who, &before, after, "Dan").unwrap();
        };
        let at = |who: &Who| {
            let r = Request {
                project: "P",
                owner: who,
                agent: "eng1",
                asker: Asker::AgentOwner,
                area: Area::Act,
                risk: Level::Low,
            };
            decide(d.path(), &here(), &r).level.unwrap()
        };
        assert_eq!([at(&out), at(&dan()), at(&ana)], [Yolo; 3], "none saved");
        put(&out, Apprentice);
        assert_eq!(at(&out), Apprentice);
        assert_eq!([at(&dan()), at(&ana)], [Intern; 2], "saved signed out");
        // Someone else's save doesn't take over the first person's.
        put(&ana, Senior);
        assert_eq!([at(&ana), at(&dan())], [Senior, Intern]);
        assert_eq!(at(&out), Apprentice, "the strictest saved here");
        // Lowered signed in: an agent recorded signed out is lowered with it.
        put(&dan(), Intern);
        assert_eq!(at(&out), Intern);
        // Their own pick is all it takes to raise it for the agents that are theirs.
        put(&dan(), Yolo);
        assert_eq!([at(&dan()), at(&out)], [Yolo, Apprentice]);
        put(&ana, Intern);
        put(&out, Yolo);
        cap(d.path(), "P", "eng2", Teammate);
        assert_eq!(held_down(d.path(), "P", &out).unwrap(), ["eng2"]);
        assert!(held_down(d.path(), "P", &dan()).unwrap().is_empty());
    }

    #[test]
    fn someone_elses_save_never_raises_an_agent_recorded_signed_out() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Intern);
        change(d.path(), "P", |p| p.own = Rule::at(Yolo));
        let out = Who {
            name: "Dan".into(),
            user_id: None,
        };
        let r = Request {
            project: "P",
            owner: &out,
            agent: "eng1",
            asker: Asker::AgentOwner,
            area: Area::Act,
            risk: Level::Low,
        };
        let got = decide(d.path(), &here(), &r);
        assert_eq!(got.level, Some(Intern));
        assert_eq!(got.verdict, Verdict::NeedsApproval);
        // What a signed-out save starts from is the one setting, as the decision has it.
        setting(d.path(), Senior);
        assert_eq!(load(d.path(), "P", &out).unwrap().own.level, Senior);
        assert_eq!(decide(d.path(), &here(), &r).level, Some(Senior));
    }

    #[test]
    fn a_merge_never_goes_ahead_where_other_actions_ask() {
        let d = tempfile::tempdir().unwrap();
        let mut defs = setting(d.path(), Yolo);
        for (act, highest) in [(Level::Low, None), (Level::High, Some(Level::Medium))] {
            defs.ask_before_acting_at = Some(act);
            crate::risk::save(d.path(), &defs).unwrap();
            for risk in Level::ALL {
                for area in [Area::Merge, Area::Deploy, Area::Act] {
                    let got = ask(d.path(), "P", Asker::AgentOwner, area, risk).verdict;
                    let goes = highest.is_some_and(|h| risk <= h);
                    assert_eq!(got == Verdict::Allowed, goes, "{act:?} {area:?} {risk:?}");
                }
            }
        }
    }

    #[test]
    fn a_policy_with_blank_risks_or_endless_wording_isnt_saved() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        let before = load(d.path(), "P", &dan()).unwrap();
        let long = BTreeMap::from([(Senior, "x".repeat(8001))]);
        let mut blank = before.clone();
        blank.risks.high = " ".into();
        let mut own = before.clone();
        own.own.instructions = long.clone();
        let mut admins = before.clone();
        admins.admins = Some(Rule {
            instructions: long,
            ..Rule::at(Senior)
        });
        for bad in [blank, own, admins] {
            assert!(save(d.path(), "P", &dan(), &before, bad, "Dan").is_err());
        }
        assert!(!d.path().join("autonomy-policy").exists());
    }

    #[test]
    fn a_role_keeps_its_level_while_the_owners_is_lower() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        change(d.path(), "P", |p| p.collaborators = Rule::at(Senior));
        change(d.path(), "P", |p| p.own = Rule::at(Intern));
        assert_eq!(level(d.path(), COLLAB), Some(Intern));
        change(d.path(), "P", |p| p.own = Rule::at(Yolo));
        assert_eq!(level(d.path(), COLLAB), Some(Senior));
    }

    #[test]
    fn the_first_save_carries_over_the_wording_and_fine_tuning_of_the_one_setting() {
        let d = tempfile::tempdir().unwrap();
        let mut defs = setting(d.path(), Yolo);
        defs.ask_before_merging_at = Level::High;
        defs.automatic_deploys = Some(false);
        defs.low = "Docs only.".into();
        crate::risk::save(d.path(), &defs).unwrap();
        crate::risk::save_instructions(d.path(), Yolo, "Ship it.").unwrap();
        crate::risk::save_instructions(d.path(), Intern, "Ask me.").unwrap();

        // Nothing saved for the project yet: a change to the one setting still counts.
        let me = Asker::AgentOwner;
        let merge = |risk| ask(d.path(), "P", me, Area::Merge, risk).verdict;
        assert_eq!(merge(Level::Medium), Verdict::Allowed);
        assert_eq!(merge(Level::High), Verdict::NeedsApproval);

        change(d.path(), "P", |p| p.leads = Rule::at(Teammate));
        let kept = load(d.path(), "P", &dan()).unwrap();
        assert_eq!(kept.own.instructions[&Yolo], "Ship it.");
        assert_eq!(kept.own.instructions[&Intern], "Ask me.");
        assert_eq!(kept.risks.low, "Docs only.");
        // The project has its own policy now, so raising the one setting doesn't raise it.
        setting(d.path(), Yolo);
        assert_eq!(merge(Level::High), Verdict::NeedsApproval);
        let deploy = ask(d.path(), "P", me, Area::Deploy, Level::Low);
        assert_eq!(deploy.verdict, Verdict::NeedsApproval);
        // The files an older Yoke reads are left as they were.
        assert_eq!(crate::risk::load(d.path()).unwrap().autonomy, Some(Yolo));
    }

    #[test]
    fn a_yolo_the_owner_never_picked_is_senior_for_everyone_else() {
        let d = tempfile::tempdir().unwrap();
        let older = Definitions {
            ask_before_merging_at: Level::VeryHigh,
            ..Definitions::default()
        };
        crate::risk::save(d.path(), &older).unwrap();
        let merge = |asker| ask(d.path(), "P", asker, Area::Merge, Level::High).verdict;
        assert_eq!(merge(Asker::AgentOwner), Verdict::Allowed);
        assert_eq!(merge(ADMIN), Verdict::NeedsApproval);
        assert_eq!(level(d.path(), ADMIN), Some(Senior));
        let deploy = ask(d.path(), "P", Asker::AgentOwner, Area::Deploy, Level::Low);
        assert_eq!(deploy.verdict, Verdict::NeedsApproval);
    }

    #[test]
    fn an_agents_own_level_lowers_and_never_raises() {
        let d = tempfile::tempdir().unwrap();
        let mut defs = setting(d.path(), Senior);
        defs.ask_before_merging_at = Level::VeryHigh;
        crate::risk::save(d.path(), &defs).unwrap();
        let merge = || ask(d.path(), "P", Asker::AgentOwner, Area::Merge, Level::High);
        cap(d.path(), "P", "eng1", Yolo);
        assert_eq!(merge().level, Some(Senior));
        assert_eq!(held_down(d.path(), "P", &dan()).unwrap(), ["eng1"]);
        // At the owner's own level it changes nothing they fine-tuned.
        cap(d.path(), "P", "eng1", Senior);
        assert_eq!(merge().verdict, Verdict::Allowed);
        assert!(held_down(d.path(), "P", &dan()).unwrap().is_empty());
        cap(d.path(), "P", "eng1", Teammate);
        assert_eq!(merge().verdict, Verdict::NeedsApproval);
        assert_eq!(merge().level, Some(Teammate));
    }

    #[test]
    fn a_policy_that_cant_be_read_or_is_from_a_newer_yoke_asks_for_everything() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        change(d.path(), "P", |p| p.leads = Rule::at(Teammate));
        let file = d.path().join("autonomy-policy/P.json");
        let good = std::fs::read_to_string(&file).unwrap();
        let asks = |why: &str| {
            for asker in [Asker::AgentOwner, ADMIN] {
                let got = ask(d.path(), "P", asker, Area::Act, Level::Low);
                assert_eq!(got.verdict, Verdict::NeedsApproval, "{why}: {asker:?}");
                assert_eq!(got.level, None, "{why}");
            }
        };
        for (why, text) in [
            ("cut short", good[..good.len() / 2].to_string()),
            (
                "newer",
                good.replacen("\"version\": 1", "\"version\": 2", 1),
            ),
            (
                "unknown field",
                good.replacen("\"own\"", "\"paused\": true, \"own\"", 1),
            ),
            ("unknown level", good.replacen("\"yolo\"", "\"captain\"", 1)),
        ] {
            assert_ne!(text, good, "{why}");
            std::fs::write(&file, text).unwrap();
            asks(why);
        }
        std::fs::write(&file, &good).unwrap();
        assert_eq!(level(d.path(), ADMIN), Some(Yolo));
        std::fs::write(d.path().join("agent-autonomy.json"), "{").unwrap();
        asks("agents' levels");
        std::fs::remove_file(d.path().join("agent-autonomy.json")).unwrap();
        // With none saved for the project, the one setting must be readable.
        forget_project(d.path(), "P").unwrap();
        std::fs::write(d.path().join("risk-levels.json"), "{").unwrap();
        asks("the one setting");
    }

    #[test]
    fn a_save_over_a_change_it_didnt_see_is_refused_and_each_save_is_logged() {
        let d = tempfile::tempdir().unwrap();
        setting(d.path(), Yolo);
        let before = load(d.path(), "P", &dan()).unwrap();
        change(d.path(), "P", |p| p.own = Rule::at(Intern));
        let stale = save(d.path(), "P", &dan(), &before, before.clone(), "Dan");
        assert_eq!(stale.unwrap_err().to_string(), CHANGED_SINCE);
        assert_eq!(level(d.path(), Asker::AgentOwner), Some(Intern));
        let log = std::fs::read_to_string(d.path().join("autonomy-policy/P.jsonl")).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.trim()).unwrap();
        assert_eq!(line["owner"], "user_dan");
        assert_eq!(line["by"], "Dan");
        assert_eq!(line["before"]["own"]["level"], "yolo");
        assert_eq!(line["after"]["own"]["level"], "intern");
        assert!(load(d.path(), "../P", &dan()).is_err());
    }
}
