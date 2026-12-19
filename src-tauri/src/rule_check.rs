//! Whether a project's agents keep its jobs' rules, worked out from its tasks each time it is
//! asked: a rule's check names a label and the agents allowed that work, and only the current
//! assignee of each open task with the label is judged.
//!
//! An assignee counts against a rule only when all three facts are read: the task's label, that
//! the assignee is one of the project's agents, and that agent's role. Anything less (a person,
//! an agent on a Mac that didn't answer, an agent whose role is blank) is no evidence either way.
//! Yoke stops work only where it makes the change itself, the Board's assign and In progress, and
//! only for a rule the owner marked blocking; everything else is flagged To review.

use std::collections::BTreeMap;
use std::path::Path;

use serde::Serialize;

use crate::beads::Bead;
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::jobs::{self, Check, Job, Noted, Record, Rule};
use crate::store::Project;

/// How long a refusal counts as blocked on its job's row, in ms.
const BLOCKED_FOR: u64 = 24 * 60 * 60 * 1000;

/// Each agent in the project's swarm, by its swarm name and by the name the person gave it, with
/// its swarm name and role. Empty when the swarm didn't answer.
pub type Roles = BTreeMap<String, (String, String)>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Verdict {
    Checked,
    NotChecked,
    Exception,
}

/// An open task assigned to an agent its rule doesn't allow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Break {
    pub bead: String,
    pub title: String,
    pub assignee: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RuleStatus {
    pub id: String,
    pub verdict: Verdict,
    pub breaks: Vec<Break>,
}

/// A job's rules as its tasks stand, and what its row counts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct JobStatus {
    pub version: u32,
    pub rules: Vec<RuleStatus>,
    /// Refusals in the last day.
    pub blocked: usize,
    /// Exceptions the owner hasn't accepted.
    pub to_review: usize,
    /// The rule's own words for the newest flag: a refusal's, else an exception's.
    pub flag: Option<String>,
}

enum Seen {
    Allowed,
    Break,
    Unknown,
}

fn judge(check: &Check, assignee: Option<&str>, roles: &Roles) -> Seen {
    let Some(a) = assignee.map(str::trim).filter(|a| !a.is_empty()) else {
        return Seen::Unknown;
    };
    let allowed = |n: &str| check.allowed.iter().any(|x| x.eq_ignore_ascii_case(n));
    if allowed(a) {
        return Seen::Allowed;
    }
    match roles.iter().find(|(n, _)| n.eq_ignore_ascii_case(a)) {
        Some((_, (name, _))) if allowed(name) => Seen::Allowed,
        Some((_, (_, role))) if role.trim().is_empty() => Seen::Unknown,
        Some((_, (_, role))) if allowed(role.trim()) => Seen::Allowed,
        Some(_) => Seen::Break,
        None => Seen::Unknown,
    }
}

/// The newest acceptance still standing for `bead` under `rule` of `job`: the assignee it is for.
fn standing<'a>(noted: &'a [Noted], job: &str, rule: &str, bead: &str) -> Option<&'a str> {
    noted
        .iter()
        .filter(|n| n.job == job)
        .fold(None, |now, n| match &n.record {
            Record::Accepted {
                bead: b,
                assignee,
                rule: r,
                ..
            } if b == bead && r == rule => Some(assignee.as_str()),
            Record::Withdrawn {
                bead: b, rule: r, ..
            } if b == bead && r == rule => None,
            _ => now,
        })
}

/// Whether the owner accepted `bead` staying with `assignee` under `rule` of `job`.
fn accepted(noted: &[Noted], job: &str, rule: &str, bead: &str, assignee: &str) -> bool {
    standing(noted, job, rule, bead).is_some_and(|a| a.eq_ignore_ascii_case(assignee))
}

fn rule_status(
    job: &str,
    rule: &Rule,
    beads: &[Bead],
    roles: &Roles,
    noted: &[Noted],
) -> RuleStatus {
    let mut status = RuleStatus {
        id: rule.id.clone(),
        verdict: Verdict::NotChecked,
        breaks: Vec::new(),
    };
    let Some(check) = &rule.check else {
        return status;
    };
    let mut known = true;
    let mut any = false;
    for bead in beads
        .iter()
        .filter(|b| b.status != "closed" && b.labels.contains(&check.label))
    {
        let who = bead.assignee.as_deref().unwrap_or("").trim();
        if accepted(noted, job, &rule.id, &bead.id, who) {
            continue;
        }
        any = true;
        match judge(check, Some(who), roles) {
            Seen::Allowed => {}
            Seen::Unknown => known = false,
            Seen::Break => status.breaks.push(Break {
                bead: bead.id.clone(),
                title: bead.title.clone(),
                assignee: who.to_string(),
            }),
        }
    }
    status.verdict = if !status.breaks.is_empty() {
        Verdict::Exception
    } else if any && known {
        Verdict::Checked
    } else {
        Verdict::NotChecked
    };
    status
}

/// Each job turned on, as `beads` stand at `now` (epoch ms).
pub fn statuses(
    jobs: &BTreeMap<String, Job>,
    beads: &[Bead],
    roles: &Roles,
    noted: &[Noted],
    now: u64,
) -> BTreeMap<String, JobStatus> {
    let mut out = BTreeMap::new();
    for (name, job) in jobs.iter().filter(|(_, j)| j.on) {
        let rules: Vec<RuleStatus> = job
            .rules
            .iter()
            .map(|r| rule_status(name, r, beads, roles, noted))
            .collect();
        let fallback = |id: &str| {
            let rule = job.rules.iter().find(|r| r.id == id)?;
            rule.check.as_ref().map(|c| c.fallback.clone())
        };
        let refused: Vec<&str> = noted
            .iter()
            .filter(|n| &n.job == name && n.at + BLOCKED_FOR > now)
            .filter_map(|n| match &n.record {
                Record::Refused { rule, .. } if job.rules.iter().any(|r| &r.id == rule) => {
                    Some(rule.as_str())
                }
                Record::Refused { .. } => None,
                Record::Accepted { .. } | Record::Withdrawn { .. } => None,
            })
            .collect();
        let flag = refused.iter().rev().find_map(|r| fallback(r)).or_else(|| {
            rules
                .iter()
                .find(|r| !r.breaks.is_empty())
                .and_then(|r| fallback(&r.id))
        });
        out.insert(
            name.clone(),
            JobStatus {
                version: job.version,
                blocked: refused.len(),
                to_review: rules.iter().map(|r| r.breaks.len()).sum(),
                flag,
                rules,
            },
        );
    }
    out
}

/// The blocking rule giving `bead` to `agent` would break, confirmed: its job and the rule.
fn refusal<'a>(
    jobs: &'a BTreeMap<String, Job>,
    bead: &Bead,
    agent: &str,
    roles: &Roles,
    noted: &[Noted],
) -> Option<(&'a str, &'a Rule)> {
    jobs.iter().filter(|(_, j)| j.on).find_map(|(name, job)| {
        job.rules
            .iter()
            .filter(|r| r.blocking)
            .find(|r| {
                r.check.as_ref().is_some_and(|c| {
                    bead.labels.contains(&c.label)
                        && matches!(judge(c, Some(agent), roles), Seen::Break)
                        && !accepted(noted, name, &r.id, &bead.id, agent)
                })
            })
            .map(|r| (name.as_str(), r))
    })
}

/// The labels of `project`'s blocking rules; none when its jobs can't be read, since nothing can
/// be confirmed then.
pub fn blocking_labels(dir: &Path, project: &str) -> Vec<String> {
    let jobs = jobs::for_ticket(dir, project).unwrap_or_default();
    jobs.values()
        .flat_map(|j| &j.rules)
        .filter(|r| r.blocking)
        .filter_map(|r| r.check.as_ref().map(|c| c.label.clone()))
        .collect()
}

/// Each agent in `project`'s swarm with its role; none when the swarm doesn't answer.
pub fn roles(b: &KitchenBridge, project: &Project) -> Roles {
    roles_of(
        b,
        project,
        b.status(project).map(|s| s.agents).unwrap_or_default(),
    )
}

/// `agents`, by their swarm names and the names the person gave them.
pub fn roles_of(
    b: &KitchenBridge,
    project: &Project,
    agents: Vec<crate::bridge::AgentState>,
) -> Roles {
    let names = crate::agents::load_aliases(b.store())
        .ok()
        .and_then(|mut a| a.projects.remove(&project.id))
        .unwrap_or_default();
    let mut roles = Roles::new();
    for a in agents {
        if let Some(alias) = names.get(&a.name) {
            roles.insert(alias.clone(), (a.name.clone(), a.role.clone()));
        }
        roles.insert(a.name.clone(), (a.name, a.role));
    }
    roles
}

/// Refuse, with the rule's fallback, giving `bead` to `agent` (or starting it with them) when that
/// is a confirmed break of a blocking rule; the refusal is logged under the rule's version.
pub fn guard(
    b: &KitchenBridge,
    project: &Project,
    bead: &Bead,
    agent: &str,
    by: &str,
) -> Result<()> {
    let dir = b.store().dir();
    let labels = blocking_labels(dir, &project.id);
    if agent.trim().is_empty() || !bead.labels.iter().any(|l| labels.contains(l)) {
        return Ok(());
    }
    let jobs = jobs::for_ticket(dir, &project.id).unwrap_or_default();
    let noted = jobs::records(dir, &project.id)?;
    let Some((job, rule)) = refusal(&jobs, bead, agent.trim(), &roles(b, project), &noted) else {
        return Ok(());
    };
    let record = Record::Refused {
        bead: bead.id.clone(),
        agent: agent.trim().to_string(),
        rule: rule.id.clone(),
        version: jobs[job].version,
    };
    jobs::note(dir, &project.id, job, by, record)?;
    let why = rule
        .check
        .as_ref()
        .map(|c| c.fallback.clone())
        .unwrap_or_default();
    Err(BridgeError::Refused(why))
}

/// Let `bead` stay with its current assignee under `rule` of `job`, as `by`: it is an exception
/// to that rule now, and stops counting against it while that assignee keeps it.
pub fn accept(
    b: &KitchenBridge,
    project: &Project,
    job: &str,
    rule: &str,
    bead: &str,
    by: &str,
) -> Result<()> {
    let dir = b.store().dir();
    let jobs = jobs::for_ticket(dir, &project.id).map_err(BridgeError::Refused)?;
    let beads = crate::beads::list(b, project)?;
    let noted = jobs::records(dir, &project.id)?;
    let exception = jobs.get(job).and_then(|j| {
        let r = j.rules.iter().find(|r| r.id == rule)?;
        let status = rule_status(job, r, &beads, &roles(b, project), &noted);
        status
            .breaks
            .into_iter()
            .find(|x| x.bead == bead)
            .map(|x| (j.version, x))
    });
    let Some((version, exception)) = exception else {
        return Err(BridgeError::Refused(
            "That task no longer breaks this rule".into(),
        ));
    };
    let record = Record::Accepted {
        bead: bead.to_string(),
        assignee: exception.assignee,
        rule: rule.to_string(),
        version,
    };
    jobs::note(dir, &project.id, job, by, record)
}

/// Undo of [`accept`]: `bead` counts against `rule` of `job` again, as `by`.
pub fn unaccept(
    b: &KitchenBridge,
    project: &Project,
    job: &str,
    rule: &str,
    bead: &str,
    by: &str,
) -> Result<()> {
    let dir = b.store().dir();
    let noted = jobs::records(dir, &project.id)?;
    let Some(assignee) = standing(&noted, job, rule, bead) else {
        return Err(BridgeError::Refused(
            "That exception isn't accepted now".into(),
        ));
    };
    let version = jobs::for_ticket(dir, &project.id)
        .ok()
        .and_then(|j| j.get(job).map(|j| j.version))
        .unwrap_or_default();
    let record = Record::Withdrawn {
        bead: bead.to_string(),
        assignee: assignee.to_string(),
        rule: rule.to_string(),
        version,
    };
    jobs::note(dir, &project.id, job, by, record)
}

/// `project`'s jobs as its tasks stand now.
pub fn read(b: &KitchenBridge, project: &Project) -> Result<BTreeMap<String, JobStatus>> {
    read_with(b, project, None, || roles(b, project))
}

/// [`read`], with the roles from `roles` when a job is on, and `beads` when they were just read.
pub fn read_with(
    b: &KitchenBridge,
    project: &Project,
    beads: Option<Vec<crate::beads::Bead>>,
    roles: impl FnOnce() -> Roles,
) -> Result<BTreeMap<String, JobStatus>> {
    let dir = b.store().dir();
    let jobs = jobs::for_ticket(dir, &project.id).map_err(BridgeError::Refused)?;
    if jobs.is_empty() {
        return Ok(BTreeMap::new());
    }
    let beads = match beads {
        Some(beads) => beads,
        None => crate::beads::list(b, project)?,
    };
    let noted = jobs::records(dir, &project.id)?;
    Ok(statuses(
        &jobs,
        &beads,
        &roles(),
        &noted,
        crate::chat::now_ms(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: &str, blocking: bool, check: bool) -> Rule {
        Rule {
            id: id.into(),
            text: "Only the Copywriter writes marketing copy.".into(),
            check: check.then(|| Check {
                label: "copy".into(),
                allowed: vec!["copywriter".into()],
                fallback: "Assign campaign copy to a copywriter".into(),
            }),
            blocking,
        }
    }

    fn marketing(blocking: bool) -> BTreeMap<String, Job> {
        let job = Job {
            on: true,
            rules: vec![rule("r1", blocking, true), rule("r2", false, false)],
            version: 4,
            ..Job::default()
        };
        BTreeMap::from([("marketing".to_string(), job)])
    }

    fn bead(id: &str, status: &str, assignee: Option<&str>) -> Bead {
        serde_json::from_value(serde_json::json!({
            "id": id, "title": format!("Task {id}"), "status": status, "issue_type": "task",
            "assignee": assignee, "labels": ["copy"],
        }))
        .unwrap()
    }

    fn roles() -> Roles {
        [("ash", "copywriter"), ("oak", "engineer"), ("elm", " ")]
            .into_iter()
            .map(|(n, r)| (n.to_string(), (n.to_string(), r.to_string())))
            .collect()
    }

    fn verdicts(beads: &[Bead], roles: &Roles, noted: &[Noted]) -> (Verdict, Verdict, JobStatus) {
        let s = statuses(&marketing(false), beads, roles, noted, 0)
            .remove("marketing")
            .unwrap();
        (s.rules[0].verdict, s.rules[1].verdict, s)
    }

    #[test]
    fn only_a_known_agents_known_role_is_evidence() {
        // Allowed by role (ash) and by name (copywriter), on open tasks only.
        let ok = [
            bead("a", "open", Some("ash")),
            bead("b", "in_progress", Some("Copywriter")),
        ];
        let (r1, r2, s) = verdicts(&ok, &roles(), &[]);
        assert_eq!(
            (r1, r2),
            (Verdict::Checked, Verdict::NotChecked),
            "a rule without a check"
        );
        assert_eq!((s.to_review, s.blocked, s.flag), (0, 0, None));

        let unknown = |who: Option<&str>, roles: &Roles| {
            let (r1, _, s) = verdicts(
                &[bead("a", "open", Some("ash")), bead("b", "open", who)],
                roles,
                &[],
            );
            assert_eq!((r1, s.to_review), (Verdict::NotChecked, 0), "{who:?}");
        };
        unknown(Some("elm"), &roles()); // its role is blank
        unknown(Some("Pat"), &roles()); // a person, in no swarm
        unknown(None, &roles());
        unknown(Some("oak"), &Roles::new()); // the swarm, on another Mac, didn't answer
        let (r1, _, _) = verdicts(&[], &roles(), &[]);
        assert_eq!(r1, Verdict::NotChecked, "no open task carries the label");
    }

    #[test]
    fn a_task_given_to_an_agent_the_rule_doesnt_allow_is_an_exception_until_accepted() {
        // Reassigned outside the Board (in bd, or after a chat handoff): flagged, nothing stopped.
        let beads = [
            bead("a", "open", Some("ash")),
            bead("b", "in_progress", Some("oak")),
            bead("c", "closed", Some("oak")),
        ];
        let (r1, _, s) = verdicts(&beads, &roles(), &[]);
        assert_eq!(r1, Verdict::Exception);
        assert_eq!(
            s.rules[0].breaks,
            [Break {
                bead: "b".into(),
                title: "Task b".into(),
                assignee: "oak".into()
            }],
            "a closed task never counts"
        );
        assert_eq!(
            (s.to_review, s.flag.as_deref()),
            (1, Some("Assign campaign copy to a copywriter"))
        );

        // A past assignee never counts: the task is with an allowed agent now.
        let (r1, _, _) = verdicts(&[bead("b", "open", Some("ash"))], &roles(), &[]);
        assert_eq!(r1, Verdict::Checked);

        let accepted = |assignee: &str| Noted {
            job: "marketing".into(),
            at: 0,
            record: Record::Accepted {
                bead: "b".into(),
                assignee: assignee.into(),
                rule: "r1".into(),
                version: 4,
            },
        };
        let (r1, _, s) = verdicts(&beads, &roles(), &[accepted("oak")]);
        assert_eq!((r1, s.to_review, s.flag), (Verdict::Checked, 0, None));
        // Only while the same agent keeps it.
        let moved = [
            bead("a", "open", Some("ash")),
            bead("b", "open", Some("oak2")),
        ];
        let mut more = roles();
        more.insert("oak2".into(), ("oak2".into(), "engineer".into()));
        let (r1, _, s) = verdicts(&moved, &more, &[accepted("oak")]);
        assert_eq!((r1, s.to_review), (Verdict::Exception, 1));
    }

    #[test]
    fn a_refusal_counts_as_blocked_for_a_day() {
        let refused = |at| Noted {
            job: "marketing".into(),
            at,
            record: Record::Refused {
                bead: "b".into(),
                agent: "oak".into(),
                rule: "r1".into(),
                version: 4,
            },
        };
        let day = BLOCKED_FOR;
        let s = statuses(
            &marketing(true),
            &[],
            &roles(),
            &[refused(4), refused(day)],
            day + 5,
        );
        assert_eq!(
            (s["marketing"].blocked, s["marketing"].flag.as_deref()),
            (1, Some("Assign campaign copy to a copywriter"))
        );
        let s = statuses(&marketing(true), &[], &roles(), &[refused(10)], day + 10);
        assert_eq!(
            (s["marketing"].blocked, s["marketing"].flag.clone()),
            (0, None)
        );
        // A rule removed since no longer counts its refusals.
        let mut gone = marketing(true);
        gone.get_mut("marketing").unwrap().rules.remove(0);
        let s = statuses(&gone, &[], &roles(), &[refused(day)], day + 5);
        assert_eq!(s["marketing"].blocked, 0);
    }

    mod at_the_board {
        use super::*;
        use crate::beads::{write, Write};
        use crate::bridge::tests::Rig;
        use crate::store::LOCAL;

        const STATUS: &str = r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"ash","role":"copywriter","state":"idle"},{"name":"oak","role":"engineer","state":"idle"}]}"#;

        fn rig(blocking: bool, assignee: &str) -> (Rig, Project) {
            let rig = Rig::with_status(STATUS);
            let folder = rig.dir.path().join("project");
            std::fs::create_dir_all(&folder).unwrap();
            let p = rig.project(LOCAL, "chef", folder.to_str().unwrap());
            let job = Job {
                version: 0,
                ..marketing(blocking).remove("marketing").unwrap()
            };
            jobs::set(rig.bridge.store().dir(), &p.id, "marketing", job, "Pat", 0).unwrap();
            let task = serde_json::json!([{"id": "p-1", "title": "Launch copy", "status": "open",
                "issue_type": "task", "assignee": assignee, "labels": ["copy"]}]);
            std::fs::write(rig.dir.path().join("show.json"), task.to_string()).unwrap();
            std::fs::write(rig.dir.path().join("list.json"), task.to_string()).unwrap();
            (rig, p)
        }

        #[test]
        fn the_room_carries_the_hosts_view_of_each_jobs_rules_to_its_members() {
            use crate::room::Sous;
            let (rig, p) = rig(false, "oak");
            let threads = crate::chat::Threads::new(rig.bridge.store().dir());
            let sous = crate::room::AppSous {
                bridge: &rig.bridge,
                threads: &threads,
                project: p.id.clone(),
                tickets: Default::default(),
                read: Default::default(),
                shared: None,
                halted: None,
            };
            // As the room gathers them: the tasks, then the agents, which use the tasks just read.
            sous.beads().unwrap();
            let v = sous.agents(&Default::default()).unwrap();
            let lists = rig.calls().iter().filter(|c| c[0] == "list").count();
            assert_eq!(lists, 1, "the tasks were read again: {:?}", rig.calls());
            let status = &v["job_status"]["marketing"];
            assert_eq!(status["to_review"], 1, "{v}");
            assert_eq!(status["rules"][0]["breaks"][0]["bead"], "p-1");
            assert_eq!(v["jobs"]["jobs"]["marketing"]["on"], true);

            // A later read of the tasks that fails leaves none behind: the rules are judged
            // against the tasks as they are now (none open), not the earlier ones.
            sous.beads().unwrap();
            std::fs::write(rig.dir.path().join("list.json"), "[]").unwrap();
            let p2 = rig.bridge.store().get_project(&p.id).unwrap();
            std::fs::remove_dir_all(&p2.folder).unwrap();
            assert!(
                sous.beads().is_err(),
                "the tasks can't be read without the folder"
            );
            std::fs::create_dir_all(&p2.folder).unwrap();
            let v = sous.agents(&Default::default()).unwrap();
            assert_eq!(v["job_status"]["marketing"]["to_review"], 0, "{v}");
        }

        fn updates(rig: &Rig) -> usize {
            rig.calls().iter().filter(|c| c[0] == "update").count()
        }

        #[test]
        fn a_confirmed_break_of_a_blocking_rule_is_refused_at_both_write_points_and_logged() {
            for (assignee, w) in [
                (
                    "",
                    Write::Assignee {
                        assignee: "oak".into(),
                    },
                ),
                (
                    "oak",
                    Write::Status {
                        status: "in_progress".into(),
                    },
                ),
            ] {
                let (rig, p) = rig(true, assignee);
                let dir = rig.bridge.store().dir().to_path_buf();
                match write(&rig.bridge, &p, "p-1", &w, "Pat") {
                    Err(BridgeError::Refused(why)) => {
                        assert_eq!(why, "Assign campaign copy to a copywriter")
                    }
                    other => panic!("{w:?} went through: {other:?}"),
                }
                assert_eq!(updates(&rig), 0, "nothing was written to bd");
                let noted = jobs::records(&dir, &p.id).unwrap();
                assert_eq!(
                    noted
                        .iter()
                        .map(|n| (&n.job[..], &n.record))
                        .collect::<Vec<_>>(),
                    [(
                        "marketing",
                        &Record::Refused {
                            bead: "p-1".into(),
                            agent: "oak".into(),
                            rule: "r1".into(),
                            version: 1
                        }
                    )]
                );
                let s = read(&rig.bridge, &p).unwrap();
                assert_eq!(s["marketing"].blocked, 1);
                // A refusal isn't a change: the job's history, and so its Undo, are as they were.
                assert_eq!(jobs::history(&dir, &p.id, "marketing").unwrap().len(), 1);
                // An allowed agent goes through.
                write(
                    &rig.bridge,
                    &p,
                    "p-1",
                    &Write::Assignee {
                        assignee: "ash".into(),
                    },
                    "Pat",
                )
                .unwrap();
            }
        }

        #[test]
        fn an_agent_the_person_renamed_is_judged_by_its_new_name() {
            let (rig, p) = rig(true, "");
            crate::agents::set_alias(rig.bridge.store(), &p.id, "oak", "Olive").unwrap();
            crate::agents::set_alias(rig.bridge.store(), &p.id, "ash", "Ada").unwrap();
            let give = |to: &str| Write::Assignee {
                assignee: to.into(),
            };
            match write(&rig.bridge, &p, "p-1", &give("Olive"), "Pat") {
                Err(BridgeError::Refused(why)) => {
                    assert_eq!(why, "Assign campaign copy to a copywriter")
                }
                other => panic!("a renamed engineer was given copy: {other:?}"),
            }
            write(&rig.bridge, &p, "p-1", &give("Ada"), "Pat").unwrap();
        }

        #[test]
        fn the_same_break_of_a_rule_that_isnt_blocking_goes_through_and_is_flagged_until_accepted()
        {
            let (rig, p) = rig(false, "");
            write(
                &rig.bridge,
                &p,
                "p-1",
                &Write::Assignee {
                    assignee: "oak".into(),
                },
                "Pat",
            )
            .unwrap();
            assert_eq!(updates(&rig), 1);
            let (rig, p) = self::rig(false, "oak");
            write(
                &rig.bridge,
                &p,
                "p-1",
                &Write::Status {
                    status: "in_progress".into(),
                },
                "Pat",
            )
            .unwrap();
            let s = read(&rig.bridge, &p).unwrap();
            assert_eq!(
                (s["marketing"].rules[0].verdict, s["marketing"].to_review),
                (Verdict::Exception, 1)
            );

            accept(&rig.bridge, &p, "marketing", "r1", "p-1", "Pat").unwrap();
            let s = read(&rig.bridge, &p).unwrap();
            assert_eq!(
                (s["marketing"].to_review, s["marketing"].flag.clone()),
                (0, None)
            );
            let dir = rig.bridge.store().dir();
            assert!(jobs::records(dir, &p.id).unwrap().iter().any(|n| n.record
                == Record::Accepted {
                    bead: "p-1".into(),
                    assignee: "oak".into(),
                    rule: "r1".into(),
                    version: 1
                }));
            unaccept(&rig.bridge, &p, "marketing", "r1", "p-1", "Pat").unwrap();
            let s = read(&rig.bridge, &p).unwrap();
            assert_eq!(s["marketing"].to_review, 1, "Undo flags it again");
            assert!(
                unaccept(&rig.bridge, &p, "marketing", "r1", "p-1", "Pat").is_err(),
                "nothing left to undo"
            );
            accept(&rig.bridge, &p, "marketing", "r1", "p-1", "Pat").unwrap();
            assert!(
                accept(&rig.bridge, &p, "marketing", "r1", "p-1", "Pat").is_err(),
                "nothing left to accept"
            );
        }
    }
}
