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

/// How long the node has to answer for a report. A slower one gives none this time.
pub const NODE_WAIT: Duration = Duration::from_secs(2);

/// At most [`BURST`] reports from one person are opened within this time; more are dropped unopened.
pub const GAP: Duration = Duration::from_secs(5);

/// How many: each of a person's Macs reports on its own, and two may do so at once.
const BURST: usize = 4;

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

/// One person's latest word on their agents as a window shows it: only the agents the host's list
/// has under them.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Heard {
    pub member: String,
    pub agents: Vec<Word>,
}

/// The latest word on one agent.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Word {
    pub name: String,
    pub state: Life,
    /// When it came, in ms since the epoch.
    pub at: u64,
}

/// Which of this Mac's agents its person added, beside its name: as the node listed it then. Kept
/// on this Mac and never sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Here {
    pub runtime: String,
    /// Its project on this Mac, as the node names it.
    pub project: String,
}

/// An agent in the project that this person added on this Mac.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mine {
    pub name: String,
    pub here: Here,
}

/// Whether `body` is a report, read from its plain id without opening it.
pub fn is_report(body: &str) -> bool {
    body.strip_prefix(PART)
        .is_some_and(|rest| rest.starts_with('.'))
}

/// How each of `mine` stands by `node`, this Mac's agents as its node lists them: running when it
/// runs, ended when the node lists none of that name, kind and project that runs or may yet.
/// Another project's agent of the same name says nothing of it. One the node is still starting, or
/// can't say it started (`unconfirmed` after a restart), is left out: there is nothing to say of
/// it yet. So is every one when `node` isn't a list.
pub fn lives(mine: &[Mine], node: &serde_json::Value) -> Vec<AgentLife> {
    let Some(node) = node.as_array() else {
        return Vec::new();
    };
    let is = |a: &serde_json::Value, m: &Mine| {
        a["role"] != "concierge"
            && (a["name"].as_str()).is_some_and(|n| n.eq_ignore_ascii_case(&m.name))
            && a["runtime"].as_str() == Some(m.here.runtime.as_str())
            && a["project"].as_str() == Some(m.here.project.as_str())
    };
    (mine.iter())
        .filter_map(|m| {
            let lives: Vec<&str> = (node.iter().filter(|a| is(a, m)))
                .map(|a| a["life"].as_str().unwrap_or(""))
                .collect();
            let state = if lives.contains(&"running") {
                Life::Running
            } else if lives.iter().all(|l| matches!(*l, "exited" | "stopped")) {
                Life::Ended
            } else {
                return None;
            };
            Some(AgentLife {
                name: m.name.clone(),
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

/// The latest word on each person's agents, kept in memory only: never written to disk, and gone
/// when Yoke quits.
#[derive(Default)]
pub struct Reports {
    latest: HashMap<String, Vec<Word>>,
    opened: HashMap<String, Vec<std::time::Instant>>,
}

/// Whether `listed` (member id, agent name) has `name` under `member`.
fn has(listed: &[(String, String)], member: &str, name: &str) -> bool {
    (listed.iter()).any(|(m, n)| m == member && n.eq_ignore_ascii_case(name))
}

impl Reports {
    /// Whether a report from `member` may be opened now: not one more than [`BURST`] within
    /// [`GAP`]. Counts it as opened when it may.
    pub fn may_open(&mut self, member: &str, now: std::time::Instant) -> bool {
        let opened = self.opened.entry(member.to_string()).or_default();
        opened.retain(|t| now.duration_since(*t) < GAP);
        if opened.len() >= BURST {
            return false;
        }
        opened.push(now);
        true
    }

    /// Opens `body`, a report the relay says `member` sent, and keeps its word, at `at`, on each
    /// agent `listed` (member id, agent name) has under them. It adds to what they said of
    /// their other agents, which may run on another of their Macs. False when it doesn't open or
    /// isn't a report.
    pub fn take(
        &mut self,
        key: &RoomKey,
        room: &str,
        (member, body): (&str, &str),
        at: u64,
        listed: &[(String, String)],
    ) -> bool {
        let Ok((id, plain)) = key.open(Sender::Guest, "presence", room, body) else {
            return false;
        };
        let Ok(r) = serde_json::from_slice::<Report>(&plain) else {
            return false;
        };
        if id != PART || r.v != 1 || r.agents.len() > MOST {
            return false;
        }
        let words = self.latest.entry(member.to_string()).or_default();
        for AgentLife { name, state } in r.agents {
            words.retain(|w| !w.name.eq_ignore_ascii_case(&name));
            words.push(Word { name, state, at });
        }
        // Only listed ones are kept, so a report can't fill memory with names.
        words.retain(|w| has(listed, member, &w.name));
        true
    }

    /// Forgets what was said of every agent `listed` (member id, agent name) no longer has, so it
    /// isn't taken for word on another added later under the same name.
    pub fn keep_listed(&mut self, listed: &[(String, String)]) {
        for (member, words) in &mut self.latest {
            words.retain(|w| has(listed, member, &w.name));
        }
    }

    /// Forgets what each person `keep` turns down said: they left, were removed, or are no
    /// longer an Owner, so an old report doesn't show if they come back.
    pub fn retain(&mut self, keep: impl Fn(&str) -> bool) {
        self.latest.retain(|m, _| keep(m));
        self.opened.retain(|m, _| keep(m));
    }

    /// The latest word from each person on the agents `listed` (member id, agent name) has under
    /// them. A person with none listed has nothing shown, so a report neither adds an agent nor
    /// speaks for someone else's.
    pub fn heard(&self, listed: &[(String, String)]) -> Vec<Heard> {
        let mut out: Vec<Heard> = (self.latest.iter())
            .filter_map(|(member, words)| {
                let agents: Vec<Word> = (words.iter())
                    .filter(|w| has(listed, member, &w.name))
                    .cloned()
                    .collect();
                (!agents.is_empty()).then(|| Heard {
                    member: member.clone(),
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

    fn mine(name: &str, project: &str) -> Mine {
        Mine {
            name: name.into(),
            here: Here {
                runtime: "claude".into(),
                project: project.into(),
            },
        }
    }

    fn word(name: &str, state: Life, at: u64) -> Word {
        Word {
            name: name.into(),
            state,
            at,
        }
    }

    #[test]
    fn an_agent_is_running_or_ended_only_on_the_nodes_word_and_left_out_while_it_cant_say() {
        let node = serde_json::json!([
            {"name": "finch", "runtime": "claude", "life": "exited", "project": "a"},
            {"name": "Finch", "runtime": "claude", "life": "running", "project": "a"},
            {"name": "wren", "runtime": "claude", "life": "stopped", "project": "a"},
            {"name": "owl", "runtime": "claude", "life": "starting", "project": "a"},
            {"name": "jay", "runtime": "claude", "life": "unconfirmed", "project": "a"},
            {"name": "kite", "runtime": "claude", "life": "exited", "project": "a"},
            {"name": "kite", "runtime": "claude", "life": "unconfirmed", "project": "a"},
            {"name": "lark", "runtime": "claude", "life": "running", "role": "concierge", "project": "a"},
        ]);
        let all = ["finch", "wren", "owl", "jay", "kite", "lark", "gone"].map(|n| mine(n, "a"));
        assert_eq!(
            lives(&all, &node),
            vec![run("finch"), ended("wren"), ended("lark"), ended("gone")],
            "owl is starting and jay and kite may have started: none is said to run or to have ended"
        );
        assert!(
            lives(&all, &serde_json::json!(null)).is_empty(),
            "no list from the node, no word"
        );
    }

    #[test]
    fn another_agent_of_the_same_name_says_nothing_of_the_one_added() {
        let node = serde_json::json!([
            {"name": "scout", "runtime": "claude", "life": "exited", "project": "garden"},
            {"name": "scout", "runtime": "claude", "life": "running", "project": "shed"},
            {"name": "wren", "runtime": "codex", "life": "running", "project": "garden"},
        ]);
        let said = |m: Mine| lives(&[m], &node);
        assert_eq!(said(mine("scout", "garden")), [ended("scout")]);
        assert_eq!(said(mine("scout", "shed")), [run("scout")]);
        assert_eq!(said(mine("wren", "garden")), [ended("wren")]);
    }

    #[test]
    fn two_macs_of_one_person_each_speak_for_their_own_agents() {
        let k = key();
        let mut r = Reports::default();
        let listed = [pair("m", "scout"), pair("m", "wren")];
        let t = Instant::now();
        for (at, said) in [(1, run("scout")), (2, run("wren")), (3, ended("Scout"))] {
            assert!(r.may_open("m", t), "both Macs may report at once");
            let f = report(&k, "r1", &[said]);
            assert!(r.take(&k, "r1", ("m", body(&f)), at, &listed));
        }
        assert_eq!(
            r.heard(&listed)[0].agents,
            [
                word("wren", Life::Running, 2),
                word("Scout", Life::Ended, 3)
            ]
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
        let approved = [pair("m-sam", "finch"), pair("m-kim", "scout")];
        assert!(r.take(&k, "r1", ("m-sam", body(&sam)), 1_000, &approved));
        // Kim's report names Sam's agent: it speaks only for Kim, who has none approved.
        let kim = report(&k, "r1", &[ended("finch")]);
        assert!(r.take(&k, "r1", ("m-kim", body(&kim)), 2_000, &approved));
        assert_eq!(
            r.heard(&approved),
            vec![Heard {
                member: "m-sam".into(),
                agents: vec![word("finch", Life::Running, 1_000)],
            }],
            "the unapproved agent `added` and Kim's word about `finch` are both left out"
        );
        assert_eq!(r.latest["m-sam"].len(), 1, "`added` isn't even kept");
        // Once the host removes the agent, the report about it counts for nothing.
        assert!(r.heard(&[pair("m-kim", "scout")]).is_empty());
        r.retain(|m| m != "m-sam");
        assert!(r.heard(&approved).is_empty());
    }

    #[test]
    fn a_report_that_is_not_one_is_refused_and_keeps_the_last() {
        let k = key();
        let mut r = Reports::default();
        let listed = [pair("m", "finch")];
        let mut take = |body: &str, at| r.take(&k, "r1", ("m", body), at, &listed);
        assert!(take(body(&report(&k, "r1", &[ended("finch")])), 5));
        let other = key();
        assert!(!take(body(&report(&other, "r1", &[run("finch")])), 6));
        let host_sealed = k.seal(
            Sender::Host,
            "presence",
            "r1",
            PART,
            br#"{"v":1,"agents":[]}"#,
        );
        assert!(!take(&host_sealed, 6), "only a member's own seal");
        let cursor = k.seal(
            Sender::Guest,
            "presence",
            "r1",
            "cursor",
            br#"{"v":1,"agents":[]}"#,
        );
        assert!(!take(&cursor, 6));
        let v2 = k.seal(
            Sender::Guest,
            "presence",
            "r1",
            PART,
            br#"{"v":2,"agents":[]}"#,
        );
        assert!(!take(&v2, 6));
        let many: Vec<String> = (0..65).map(|i| format!("a{i}")).collect();
        let long = k.seal(
            Sender::Guest,
            "presence",
            "r1",
            PART,
            &serde_json::to_vec(&serde_json::json!({"v": 1, "agents": many.iter().map(|n| serde_json::json!({"name": n, "state": "running"})).collect::<Vec<_>>()})).unwrap(),
        );
        assert!(!take(&long, 6));
        assert_eq!(r.heard(&listed)[0].agents, [word("finch", Life::Ended, 5)]);
    }

    #[test]
    fn a_person_has_at_most_four_reports_opened_in_five_seconds() {
        let mut r = Reports::default();
        let t = Instant::now();
        for _ in 0..4 {
            assert!(r.may_open("m", t));
        }
        assert!(!r.may_open("m", t + Duration::from_secs(4)));
        assert!(r.may_open("other", t + Duration::from_secs(4)));
        assert!(r.may_open("m", t + Duration::from_secs(5)));
    }
}
