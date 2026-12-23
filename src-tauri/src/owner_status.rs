//! What an admitted Owner's Yoke says, about every 30 seconds, of the agents it brought into a
//! shared project: whether each still runs on their Mac or has ended. It goes as a sealed
//! `presence` part, which the relay passes to the host and every admitted member and never
//! stores, and each app keeps only the latest report from each person, in memory. A report
//! counts only for agents the host lists under the member who sent it, as the relay names that
//! member from their sign-in, so it can't add an agent or speak for another person's.

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::room::Frame;
use crate::seal::{RoomKey, Sender};

/// The part's id. It is the start of the sealed body, so an app tells a report apart before
/// opening it.
pub const PART: &str = "owner-agents";

/// How often an Owner's Yoke reports.
pub const EVERY: Duration = Duration::from_secs(30);

/// Reports from one person closer together than this are dropped before they are opened.
pub const GAP: Duration = Duration::from_secs(5);

/// The most agents one report names; a longer one is refused whole.
const MOST: usize = 64;

/// How an Owner's agent stands on their Mac, as far as their node can say: it doesn't say yet
/// whether one is working or idle.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Life {
    Running,
    Ended,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentLife {
    pub name: String,
    pub state: Life,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Report {
    v: u32,
    agents: Vec<AgentLife>,
}

/// One person's latest report as a window shows it: only the agents the host approved for them.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Heard {
    pub member: String,
    /// When it came, in ms since the epoch.
    pub at: u64,
    pub agents: Vec<AgentLife>,
}

/// Whether `body` is a report, read from its plain id without opening it.
pub fn is_report(body: &str) -> bool {
    body.strip_prefix(PART)
        .is_some_and(|rest| rest.starts_with('.'))
}

/// How each of `mine` (the agents in the project that this person added on this Mac) stands by
/// `node`, this Mac's agents as its node lists them: running when one of that name runs, ended
/// when the node lists none that runs or may yet. One the node is still starting, or can't say
/// it started (`unconfirmed` after a restart), is left out: there is nothing to say of it yet.
/// So is every one when `node` isn't a list.
pub fn lives(mine: &[String], node: &serde_json::Value) -> Vec<AgentLife> {
    if !node.is_array() {
        return Vec::new();
    }
    let named = |name: &str| {
        (node.as_array().into_iter().flatten())
            .filter(|a| a["role"] != "concierge")
            .filter(|a| {
                a["name"]
                    .as_str()
                    .is_some_and(|n| n.eq_ignore_ascii_case(name))
            })
            .map(|a| a["life"].as_str().unwrap_or(""))
            .collect::<Vec<_>>()
    };
    (mine.iter())
        .filter_map(|name| {
            let lives = named(name);
            let state = if lives.contains(&"running") {
                Life::Running
            } else if lives.iter().all(|l| matches!(*l, "exited" | "stopped")) {
                Life::Ended
            } else {
                return None;
            };
            Some(AgentLife {
                name: name.clone(),
                state,
            })
        })
        .collect()
}

/// The report about `agents`, each as [`lives`] found it.
pub fn report(key: &RoomKey, room: &str, agents: &[AgentLife]) -> Frame {
    let agents: Vec<AgentLife> = agents.iter().take(MOST).cloned().collect();
    let plain = serde_json::to_vec(&Report { v: 1, agents }).expect("serializable");
    Frame {
        v: 1,
        kind: "presence".into(),
        body: Some(key.seal(Sender::Guest, "presence", room, PART, &plain)),
        ..Frame::default()
    }
}

/// The latest report from each person, kept in memory only: never written to disk, and gone
/// when Yoke quits.
#[derive(Default)]
pub struct Reports {
    latest: HashMap<String, (u64, Vec<AgentLife>)>,
    opened: HashMap<String, std::time::Instant>,
}

impl Reports {
    /// Whether a report from `member` may be opened now: not one closer than [`GAP`] to the last.
    /// Marks it as opened when it may.
    pub fn may_open(&mut self, member: &str, now: std::time::Instant) -> bool {
        if (self.opened.get(member)).is_some_and(|t| now.duration_since(*t) < GAP) {
            return false;
        }
        self.opened.insert(member.to_string(), now);
        true
    }

    /// Opens `body`, a report the relay says `member` sent, and keeps it as theirs at `at`.
    /// False when it doesn't open or isn't one.
    pub fn take(&mut self, key: &RoomKey, room: &str, member: &str, body: &str, at: u64) -> bool {
        let Ok((id, plain)) = key.open(Sender::Guest, "presence", room, body) else {
            return false;
        };
        let Ok(r) = serde_json::from_slice::<Report>(&plain) else {
            return false;
        };
        if id != PART || r.v != 1 || r.agents.len() > MOST {
            return false;
        }
        self.latest.insert(member.to_string(), (at, r.agents));
        true
    }

    /// Forgets what each person `keep` turns down said: they left, were removed, or are no
    /// longer an Owner, so an old report doesn't show if they come back.
    pub fn retain(&mut self, keep: impl Fn(&str) -> bool) {
        self.latest.retain(|m, _| keep(m));
        self.opened.retain(|m, _| keep(m));
    }

    /// Each person's latest report, keeping only the agents `approved` lists for that person
    /// (member id, agent name). A person with none approved has nothing shown, so a report
    /// neither adds an agent nor speaks for someone else's.
    pub fn heard(&self, approved: &[(String, String)]) -> Vec<Heard> {
        let mut out: Vec<Heard> = (self.latest.iter())
            .filter_map(|(member, (at, agents))| {
                let mine = |name: &str| {
                    approved
                        .iter()
                        .any(|(m, n)| m == member && n.eq_ignore_ascii_case(name))
                };
                let agents: Vec<AgentLife> =
                    (agents.iter()).filter(|a| mine(&a.name)).cloned().collect();
                (!agents.is_empty()).then(|| Heard {
                    member: member.clone(),
                    at: *at,
                    agents,
                })
            })
            .collect();
        out.sort_by(|a, b| a.member.cmp(&b.member));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    fn key() -> RoomKey {
        RoomKey::random()
    }

    fn body(f: &Frame) -> &str {
        f.body.as_deref().unwrap()
    }

    fn pair(m: &str, n: &str) -> (String, String) {
        (m.to_string(), n.to_string())
    }

    fn run(name: &str) -> AgentLife {
        AgentLife {
            name: name.into(),
            state: Life::Running,
        }
    }

    fn ended(name: &str) -> AgentLife {
        AgentLife {
            name: name.into(),
            state: Life::Ended,
        }
    }

    #[test]
    fn an_agent_is_running_or_ended_only_on_the_nodes_word_and_left_out_while_it_cant_say() {
        let node = serde_json::json!([
            {"name": "finch", "life": "exited", "project": "a"},
            {"name": "Finch", "life": "running", "project": "b"},
            {"name": "wren", "life": "stopped"},
            {"name": "owl", "life": "starting"},
            {"name": "jay", "life": "unconfirmed"},
            {"name": "kite", "life": "exited"},
            {"name": "kite", "life": "unconfirmed"},
            {"name": "lark", "life": "running", "role": "concierge"},
        ]);
        let approved: Vec<String> = ["finch", "wren", "owl", "jay", "kite", "lark", "gone"]
            .map(String::from)
            .to_vec();
        assert_eq!(
            lives(&approved, &node),
            vec![run("finch"), ended("wren"), ended("lark"), ended("gone")],
            "owl is starting and jay and kite may have started: none is said to run or to have ended"
        );
        assert!(
            lives(&approved, &serde_json::json!(null)).is_empty(),
            "no list from the node, no word"
        );
    }

    #[test]
    fn a_report_says_each_approved_agent_runs_or_ended_and_is_an_unstored_presence_part() {
        let k = key();
        let f = report(&k, "r1", &[run("finch"), ended("wren")]);
        assert_eq!(f.kind, "presence", "never a stored frame");
        assert!(is_report(body(&f)));
        let (id, plain) = k.open(Sender::Guest, "presence", "r1", body(&f)).unwrap();
        assert_eq!(id, "owner-agents");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&plain).unwrap(),
            serde_json::json!({"v": 1, "agents": [
                {"name": "finch", "state": "running"},
                {"name": "wren", "state": "ended"},
            ]})
        );
        assert!(!is_report("cursor.v2.abc") && !is_report("owner-agentsx.v2.abc"));
    }

    #[test]
    fn a_report_counts_only_for_agents_the_host_approved_for_the_member_who_sent_it() {
        let k = key();
        let mut r = Reports::default();
        let sam = report(&k, "r1", &[run("finch"), run("added")]);
        assert!(r.take(&k, "r1", "m-sam", body(&sam), 1_000));
        // Kim's report names Sam's agent: it speaks only for Kim, who has none approved.
        let kim = report(&k, "r1", &[ended("finch")]);
        assert!(r.take(&k, "r1", "m-kim", body(&kim), 2_000));
        let approved = [pair("m-sam", "finch"), pair("m-kim", "scout")];
        assert_eq!(
            r.heard(&approved),
            vec![Heard {
                member: "m-sam".into(),
                at: 1_000,
                agents: vec![AgentLife {
                    name: "finch".into(),
                    state: Life::Running
                }],
            }],
            "the unapproved agent `added` and Kim's word about `finch` are both left out"
        );
        // Once the host removes the agent, the report about it counts for nothing.
        assert!(r.heard(&[pair("m-kim", "scout")]).is_empty());
        r.retain(|m| m != "m-sam");
        assert!(r.heard(&approved).is_empty());
    }

    #[test]
    fn a_report_that_is_not_one_is_refused_and_keeps_the_last() {
        let k = key();
        let mut r = Reports::default();
        assert!(r.take(&k, "r1", "m", body(&report(&k, "r1", &[ended("finch")])), 5));
        let other = key();
        assert!(!r.take(
            &k,
            "r1",
            "m",
            body(&report(&other, "r1", &[run("finch")])),
            6
        ));
        let host_sealed = k.seal(
            Sender::Host,
            "presence",
            "r1",
            PART,
            br#"{"v":1,"agents":[]}"#,
        );
        assert!(
            !r.take(&k, "r1", "m", &host_sealed, 6),
            "only a member's own seal"
        );
        let cursor = k.seal(
            Sender::Guest,
            "presence",
            "r1",
            "cursor",
            br#"{"v":1,"agents":[]}"#,
        );
        assert!(!r.take(&k, "r1", "m", &cursor, 6));
        let v2 = k.seal(
            Sender::Guest,
            "presence",
            "r1",
            PART,
            br#"{"v":2,"agents":[]}"#,
        );
        assert!(!r.take(&k, "r1", "m", &v2, 6));
        let many: Vec<String> = (0..65).map(|i| format!("a{i}")).collect();
        let long = k.seal(
            Sender::Guest,
            "presence",
            "r1",
            PART,
            &serde_json::to_vec(&serde_json::json!({"v": 1, "agents": many.iter().map(|n| serde_json::json!({"name": n, "state": "running"})).collect::<Vec<_>>()})).unwrap(),
        );
        assert!(!r.take(&k, "r1", "m", &long, 6));
        let heard = r.heard(&[pair("m", "finch")]);
        assert_eq!((heard[0].at, heard[0].agents[0].state), (5, Life::Ended));
    }

    #[test]
    fn reports_closer_than_five_seconds_are_not_opened() {
        let mut r = Reports::default();
        let t = Instant::now();
        assert!(r.may_open("m", t));
        assert!(!r.may_open("m", t + Duration::from_secs(4)));
        assert!(r.may_open("other", t + Duration::from_secs(4)));
        assert!(r.may_open("m", t + Duration::from_secs(5)));
    }
}
