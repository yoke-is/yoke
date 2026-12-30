//! The Kitchens view: one card per kitchen, with the project it serves, its Concierge's
//! state, how many agents are busy, and the reports its Concierge hasn't read.

use crate::bridge::{AgentState, BridgeError, KitchenBridge, KitchenInfo, Result};
use crate::store::{Project, LOCAL};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CardProject {
    pub id: String,
    pub name: String,
}

/// How far Yoke got in reading a kitchen.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reach {
    /// Its status was read.
    Ok,
    /// Listed, but its supervisor isn't running.
    NotRunning,
    /// A project names it, but its host doesn't list it.
    Missing,
    /// Its host couldn't be reached.
    Unreachable,
    /// Listed and running, but its status couldn't be read.
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct KitchenCard {
    pub host: String,
    pub name: String,
    pub folder: Option<String>,
    /// The projects this kitchen serves; empty: it serves none in Yoke.
    pub projects: Vec<CardProject>,
    /// The concierge's kitchen (that of the first project with agents).
    pub concierge: bool,
    pub reach: Reach,
    /// What went wrong, when `reach` isn't `ok`.
    pub problem: Option<String>,
    /// The Concierge's state in kitchen's words ("idle", "busy", …), and whether
    /// kitchen holds it blocked. None until the status is read.
    pub sous: Option<String>,
    pub sous_blocked: bool,
    /// Agents other than the Concierge: how many are working (and not held), how many
    /// kitchen holds blocked, and how many in all.
    pub cooks_busy: u32,
    pub cooks_blocked: u32,
    pub cooks_total: u32,
    /// Reports waiting for the Concierge.
    pub unread: u32,
}

/// `kitchen status`, as much as a card needs.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Status {
    #[serde(default)]
    pub agents: Vec<AgentState>,
    #[serde(default)]
    pub unread: u32,
}

/// What one host gave: its kitchens, each with its status when it was read; or why
/// the host couldn't be listed.
pub type HostRead = std::result::Result<Vec<(KitchenInfo, Option<Result<Status>>)>, BridgeError>;

/// The cards for `projects`, from what each host gave. Every kitchen a project uses gets
/// a card, as do running kitchens no project uses. The concierge's comes first, then by
/// project name, then those without a project, by name.
pub fn cards(projects: &[Project], hosts: &BTreeMap<String, HostRead>) -> Vec<KitchenCard> {
    let concierge = crate::store::concierge_of(projects).map(|p| &p.kitchen);
    let mut out: Vec<KitchenCard> = Vec::new();
    let card_for = |host: &str, name: &str, out: &mut Vec<KitchenCard>| -> usize {
        if let Some(i) = out.iter().position(|c| c.host == host && c.name == name) {
            return i;
        }
        out.push(KitchenCard {
            host: host.into(),
            name: name.into(),
            folder: None,
            projects: Vec::new(),
            concierge: concierge.is_some_and(|k| k.host == host && k.name == name),
            reach: Reach::Missing,
            problem: None,
            sous: None,
            sous_blocked: false,
            cooks_busy: 0,
            cooks_blocked: 0,
            cooks_total: 0,
            unread: 0,
        });
        out.len() - 1
    };
    for (host, read) in hosts {
        let Ok(kitchens) = read else { continue };
        for (k, status) in kitchens {
            let used = projects
                .iter()
                .any(|p| &p.kitchen.host == host && p.kitchen.name == k.name);
            if !k.running && !used {
                continue;
            }
            let i = card_for(host, &k.name, &mut out);
            let c = &mut out[i];
            c.folder = k.cwd.clone();
            match (k.running, status) {
                (false, _) => c.reach = Reach::NotRunning,
                (true, Some(Ok(st))) => fill(c, st),
                (true, Some(Err(e))) => {
                    c.reach = Reach::Error;
                    c.problem = Some(e.to_string());
                }
                (true, None) => c.reach = Reach::Error,
            }
        }
    }
    for p in projects.iter().filter(|p| p.kitchen.is_named()) {
        let i = card_for(&p.kitchen.host, &p.kitchen.name, &mut out);
        let c = &mut out[i];
        c.projects.push(CardProject {
            id: p.id.clone(),
            name: p.name.clone(),
        });
        if c.folder.is_none() && !p.folder.is_empty() {
            c.folder = Some(p.folder.clone());
        }
        if let Some(Err(e)) = hosts.get(&p.kitchen.host) {
            c.reach = match e {
                BridgeError::Unreachable(_) => Reach::Unreachable,
                _ => Reach::Error,
            };
            c.problem = Some(e.to_string());
        }
    }
    out.sort_by_key(|c| {
        (
            !c.concierge,
            c.projects.is_empty(),
            c.projects
                .first()
                .map_or_else(|| c.name.to_lowercase(), |p| p.name.to_lowercase()),
        )
    });
    out
}

/// Whether kitchen holds the agent.
fn held(a: &AgentState) -> bool {
    a.blocked.as_ref().is_some_and(|b| !b.is_null())
}

fn fill(c: &mut KitchenCard, st: &Status) {
    c.reach = Reach::Ok;
    c.unread = st.unread;
    for a in &st.agents {
        if a.role == "sous" {
            c.sous = Some(a.state.clone());
            c.sous_blocked = held(a);
        } else {
            c.cooks_total += 1;
            if held(a) {
                c.cooks_blocked += 1;
            } else if a.state == "busy" {
                c.cooks_busy += 1;
            }
        }
    }
}

/// Every kitchen on this Mac and on the hosts Yoke's projects use, read in parallel.
pub fn overview(b: &KitchenBridge) -> Result<Vec<KitchenCard>> {
    let projects = b.store().load_projects()?.unwrap_or_default();
    let mut hosts: Vec<String> = vec![LOCAL.to_string()];
    for p in &projects {
        if !hosts.contains(&p.kitchen.host) {
            hosts.push(p.kitchen.host.clone());
        }
    }
    // one-shot: reads each host's kitchens once, in parallel
    let reads: BTreeMap<String, HostRead> = std::thread::scope(|s| {
        let running: Vec<_> = hosts
            .iter()
            .map(|h| (h.clone(), s.spawn(move || read_host(b, h))))
            .collect();
        running
            .into_iter()
            .map(|(h, t)| {
                let read = t
                    .join()
                    .unwrap_or_else(|_| Err(BridgeError::Failed("reading swarms".into())));
                (h, read)
            })
            .collect()
    });
    Ok(cards(&projects, &reads))
}

fn read_host(b: &KitchenBridge, host: &str) -> HostRead {
    let kitchens = b.list_kitchens(host)?;
    // one-shot: reads one host's kitchens once, in parallel
    Ok(std::thread::scope(|s| {
        let reading: Vec<_> = kitchens
            .into_iter()
            .map(|k| {
                let name = k.name.clone();
                let t = s.spawn(move || {
                    let st = k.running.then(|| {
                        b.kitchen_call(host, "", &["status", "--kitchen-id", &k.id])
                            .and_then(|out| {
                                serde_json::from_str::<Status>(&out)
                                    .map_err(|e| BridgeError::Parse(format!("kitchen status: {e}")))
                            })
                    });
                    (k, st)
                });
                (name, t)
            })
            .collect();
        reading
            .into_iter()
            .map(|(name, t)| {
                // A read that died still shows its kitchen, as unreadable rather than missing.
                t.join().unwrap_or_else(|_| {
                    let lost = KitchenInfo {
                        id: String::new(),
                        name,
                        cwd: None,
                        running: true,
                    };
                    let e = BridgeError::Failed("reading the swarm's status".into());
                    (lost, Some(Err(e)))
                })
            })
            .collect()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::KitchenRef;

    fn proj(id: &str, name: &str, host: &str, kitchen: &str) -> Project {
        Project {
            id: id.into(),
            name: name.into(),
            folder: format!("/p/{id}"),
            kitchen: KitchenRef {
                host: host.into(),
                name: kitchen.into(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        }
    }

    fn k(name: &str, running: bool) -> KitchenInfo {
        KitchenInfo {
            id: format!("id-{name}"),
            name: name.into(),
            cwd: Some(format!("/k/{name}")),
            running,
        }
    }

    fn status(json: &str) -> Option<Result<Status>> {
        Some(Ok(serde_json::from_str(json).unwrap()))
    }

    #[test]
    fn cards_join_projects_to_kitchens_and_count_honestly() {
        let projects = [
            proj("y", "Yoke", LOCAL, "yoke"),
            proj("d", "Orchard", LOCAL, "yoke"),
            proj("a", "Alpha", LOCAL, "alpha"),
            proj("z", "Zed", LOCAL, "gone"),
            proj("s", "Site", "imac", "site"),
        ];
        let mut hosts = BTreeMap::new();
        hosts.insert(
            LOCAL.to_string(),
            Ok(vec![
                (
                    k("yoke", true),
                    status(
                        r#"{"unread":3,"agents":[
                        {"name":"sous","role":"sous","state":"busy"},
                        {"name":"e1","role":"eng","state":"busy"},
                        {"name":"e2","role":"eng","state":"idle"},
                        {"name":"e3","role":"eng","state":"busy"},
                        {"name":"e4","role":"eng","state":"busy","blocked":{"reason":"permission prompt"}}]}"#,
                    ),
                ),
                (
                    k("alpha", true),
                    status(
                        r#"{"unread":0,"agents":[{"name":"sous","role":"sous","state":"idle","blocked":{"reason":"permission prompt"}}]}"#,
                    ),
                ),
                (k("stray", true), Some(Err(BridgeError::Failed("boom".into())))),
                (k("stopped", false), None),
            ]),
        );
        hosts.insert(
            "imac".to_string(),
            Err(BridgeError::Unreachable("imac: timed out".into())),
        );
        let cs = cards(&projects, &hosts);
        let names: Vec<&str> = cs.iter().map(|c| c.name.as_str()).collect();
        // Concierge first, then by project name, then kitchens no project uses; a stopped
        // kitchen no project uses is left out.
        assert_eq!(names, ["yoke", "alpha", "site", "gone", "stray"]);

        let yoke = &cs[0];
        assert!(yoke.concierge);
        assert_eq!(
            yoke.projects
                .iter()
                .map(|p| p.name.as_str())
                .collect::<Vec<_>>(),
            ["Yoke", "Orchard"]
        );
        assert_eq!(yoke.reach, Reach::Ok);
        assert_eq!(yoke.sous.as_deref(), Some("busy"));
        assert_eq!(
            (
                yoke.cooks_busy,
                yoke.cooks_blocked,
                yoke.cooks_total,
                yoke.unread
            ),
            (2, 1, 4, 3),
            "a held agent is never counted as working"
        );
        assert_eq!(yoke.folder.as_deref(), Some("/k/yoke"));

        let alpha = &cs[1];
        assert!(alpha.sous_blocked && !alpha.concierge);
        assert_eq!((alpha.cooks_busy, alpha.cooks_total), (0, 0));

        let site = &cs[2];
        assert_eq!(site.reach, Reach::Unreachable);
        assert!(site.problem.as_deref().unwrap().contains("timed out"));
        assert_eq!(
            site.sous, None,
            "never a stale state for a host out of reach"
        );

        assert_eq!(cs[3].reach, Reach::Missing);
        assert_eq!(cs[3].folder.as_deref(), Some("/p/z"));
        assert!(cs[4].projects.is_empty());
        assert_eq!(cs[4].reach, Reach::Error);
    }

    #[test]
    fn only_a_connection_failure_says_the_host_is_out_of_reach() {
        let projects = [proj("y", "Yoke", LOCAL, "yoke")];
        let mut hosts = BTreeMap::new();
        hosts.insert(
            LOCAL.to_string(),
            Err(BridgeError::Failed("kitchen: command not found".into())),
        );
        let cs = cards(&projects, &hosts);
        assert_eq!(cs[0].reach, Reach::Error);
        assert!(cs[0].problem.as_deref().unwrap().contains("not found"));
    }

    #[test]
    fn a_project_made_without_agents_has_no_swarm_to_list() {
        let mut bare = proj("g", "Garden", LOCAL, "");
        bare.kitchen = crate::store::KitchenRef::no_swarm("g");
        let hosts = BTreeMap::from([(LOCAL.to_string(), Ok(Vec::new()))]);
        assert!(cards(std::slice::from_ref(&bare), &hosts).is_empty());
        // The next project's lead is the Concierge.
        let cs = cards(&[bare, proj("s", "Shed", LOCAL, "shed")], &hosts);
        assert_eq!(
            (cs.len(), cs[0].name.as_str(), cs[0].concierge),
            (1, "shed", true)
        );
    }

    #[test]
    fn overview_reads_each_running_kitchen_by_id() {
        let rig = crate::bridge::tests::Rig::with_status(
            r#"{"kitchen_id":"i1","unread":2,"agents":[{"name":"sous","role":"sous","state":"idle"}]}"#,
        );
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let cs = overview(&rig.bridge).unwrap();
        assert_eq!(
            cs.len(),
            1,
            "the stopped kitchen no project uses is left out"
        );
        assert_eq!(cs[0].projects[0].id, p.id);
        assert_eq!((cs[0].unread, cs[0].sous.as_deref()), (2, Some("idle")));
        let calls = rig.calls();
        assert!(calls.contains(&vec!["ls".to_string()]), "{calls:?}");
        assert!(
            calls.contains(&vec![
                "status".to_string(),
                "--kitchen-id".to_string(),
                "i1".to_string()
            ]),
            "{calls:?}"
        );
    }
}
