//! How much the person whose agents these are has been doing in each project lately, which is
//! where automatic staffing puts the next free agent (`crate::autoscale`).
//!
//! It is read from the project's audit log (`crate::audit`), which already has a line for each
//! message, approval and Board change with who made it. Only the host's own count: an agent's
//! messages, Yoke's notices, schedules and other members' requests never do.

use crate::audit::Entry;
use crate::store::Project;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

const HOUR_MS: u64 = 60 * 60 * 1000;
/// Something the person did counts half as much after this long, so work asked for in the
/// evening still has weight overnight.
const HALF_LIFE_MS: u64 = 24 * HOUR_MS;
/// After this long with nothing from the person, a project starts no background work.
const QUIET_AFTER_MS: u64 = 7 * 24 * HOUR_MS;
/// One message to several agents is entered once for each; copies this close count once.
const SAME_MESSAGE_MS: u64 = 10_000;
/// The audit log's kinds that are the person doing something. A `cancel` doesn't say who
/// cancelled, so it isn't here.
const COUNTED: [&str; 9] = [
    "message",
    "agent_message",
    "steer",
    "interrupt",
    "ask-again",
    "bot",
    "approval",
    "denial",
    crate::audit::TASK,
];
/// Any real time in ms is past this; an entry stamped in seconds isn't.
const EARLIEST_MS: u64 = 1_000_000_000_000;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Activity {
    /// Each thing the person did, halved for every `HALF_LIFE_MS` since.
    pub score: f64,
    /// Nothing from the person in `QUIET_AFTER_MS`, and the log goes back that far. A log that
    /// is missing or younger can't show that, so its project isn't quiet.
    pub quiet: bool,
}

/// What is kept of one log between reads: they only grow, so each read takes the new lines.
#[derive(Default)]
struct Seen {
    offset: u64,
    first: Option<u64>,
    /// When the person did something, and the hash of what they wrote.
    acts: Vec<(u64, Option<String>)>,
}

impl Seen {
    fn add(&mut self, line: &[u8]) {
        let Ok(e) = serde_json::from_slice::<Entry>(line) else {
            return;
        };
        if e.at < EARLIEST_MS {
            return;
        }
        self.first = Some(self.first.map_or(e.at, |f| f.min(e.at)));
        // The host has no member id; anyone else in the project does.
        let hosts = e.actor.kind == "person" && e.actor.id.is_none();
        // The Concierge's handoffs were entered as a person's before they were as an agent's.
        let handoff = e.link.as_deref().is_some_and(|l| {
            l.strip_prefix("bot:")
                .is_some_and(|id| id.starts_with(crate::audit::PLOW_HANDOFF))
        });
        if !hosts || handoff || !COUNTED.contains(&e.kind.as_str()) {
            return;
        }
        let words = e.input.or(e.output);
        let copy = words.is_some()
            && self
                .acts
                .iter()
                .rev()
                .take_while(|(at, _)| at.abs_diff(e.at) <= SAME_MESSAGE_MS)
                .any(|(_, w)| *w == words);
        if !copy {
            self.acts.push((e.at, words));
        }
    }

    fn activity(&self, now: u64) -> Activity {
        let ages = || self.acts.iter().map(|(at, _)| now.saturating_sub(*at));
        Activity {
            score: ages()
                .map(|age| 0.5f64.powf(age as f64 / HALF_LIFE_MS as f64))
                .sum(),
            quiet: ages().all(|age| age >= QUIET_AFTER_MS)
                && self
                    .first
                    .is_some_and(|f| now.saturating_sub(f) >= QUIET_AFTER_MS),
        }
    }
}

static SEEN: LazyLock<Mutex<HashMap<PathBuf, Seen>>> = LazyLock::new(Default::default);

/// `project`'s activity at `now` (epoch ms), from the audit log in `app_dir`.
pub(crate) fn read(app_dir: &Path, project: &str, now: u64) -> io::Result<Activity> {
    let path = crate::audit::path(app_dir, project)?;
    let mut all = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    let mut file = match File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            all.remove(&path);
            return Ok(Activity::default());
        }
        Err(e) => return Err(e),
    };
    let seen = all.entry(path).or_default();
    if file.metadata()?.len() < seen.offset {
        *seen = Seen::default();
    }
    file.seek(SeekFrom::Start(seen.offset))?;
    let mut new = Vec::new();
    file.read_to_end(&mut new)?;
    // A last line still being written is left for the next read.
    let whole = new.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
    for line in new[..whole].split(|&b| b == b'\n') {
        seen.add(line);
    }
    seen.offset += whole as u64;
    Ok(seen.activity(now))
}

/// Whether a project gets no background work: `quiet`, unless Keep improving is on there.
pub(crate) fn rests(quiet: bool, improving: bool) -> bool {
    quiet && !improving
}

/// The folders on each host that get no background work at `now`, for the checks that run there
/// (`crate::keep_busy`). A folder another project on that host still works in isn't one, nor is
/// one whose log can't be read.
pub(crate) fn resting<'a>(
    app_dir: &Path,
    projects: impl IntoIterator<Item = &'a Project>,
    now: u64,
) -> BTreeMap<&'a str, BTreeSet<&'a str>> {
    let (mut resting, mut working) = (BTreeMap::<_, BTreeSet<_>>::new(), BTreeSet::new());
    for p in projects {
        let (host, folder) = (p.kitchen.host.as_str(), p.folder.as_str());
        // The log is read only where it decides.
        if rests(true, p.improving) && read(app_dir, &p.id, now).is_ok_and(|a| a.quiet) {
            resting.entry(host).or_default().insert(folder);
        } else {
            working.insert((host, folder));
        }
    }
    for (host, folders) in &mut resting {
        folders.retain(|f| !working.contains(&(*host, *f)));
    }
    resting
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audit::{self, Actor, Fact};
    use crate::chat::{AgentPeer, Author, Event, Role};

    const NOW: u64 = 1_800_000_000_000;
    const DAY: u64 = 24 * HOUR_MS;

    fn said(d: &Path, project: &str, at: u64, text: &str, author: Author) {
        let e = Event::Sent {
            id: format!("m{at}"),
            at,
            text: text.into(),
            to: project.into(),
            label: project.into(),
            cook: None,
            context: None,
            author,
            ticket: None,
            group_id: None,
            unwatched: false,
        };
        audit::record(d, project, &[audit::from_event(&e)]).unwrap();
    }
    fn host() -> Author {
        Author {
            name: "Pat".into(),
            ..Author::default()
        }
    }
    fn score(d: &Path, project: &str, now: u64) -> f64 {
        read(d, project, now).unwrap().score
    }

    #[test]
    fn a_persons_message_counts_half_as_much_each_day() {
        let d = tempfile::tempdir().unwrap();
        said(d.path(), "p", NOW, "hello", host());
        assert_eq!(score(d.path(), "p", NOW), 1.0);
        assert_eq!(score(d.path(), "p", NOW + DAY), 0.5);
        assert_eq!(score(d.path(), "p", NOW + 2 * DAY), 0.25);
        // Asked for in the evening, still most of its weight the next morning.
        assert!(score(d.path(), "p", NOW + 10 * HOUR_MS) > 0.7);
    }

    #[test]
    fn only_the_host_counts_not_agents_notices_or_other_members() {
        let d = tempfile::tempdir().unwrap();
        let as_role = |role| Author {
            name: "x".into(),
            role,
            ..Author::default()
        };
        said(d.path(), "p", NOW, "a", as_role(Role::Agent));
        said(d.path(), "p", NOW, "b", as_role(Role::Notice));
        said(d.path(), "p", NOW, "c", Author::guest("m-tamsin", "Tamsin"));
        let peer = |name: &str, person| AgentPeer {
            name: name.into(),
            project: "p".into(),
            mac: None,
            session: false,
            person,
        };
        let chat = |person| Event::AgentChat {
            id: "a1".into(),
            at: NOW,
            from: peer("wren", person),
            to: peer("sous", false),
            text: "done".into(),
            file: None,
            reply_to: None,
            is_final: false,
            request_hash: None,
            activity: None,
            observed: None,
            resend_of: None,
            thread: None,
        };
        let reply = Event::Reply {
            id: "m1".into(),
            at: NOW,
            file: "m1.md".into(),
            seq: None,
            is_final: true,
            text: "ok".into(),
            from: None,
        };
        let facts = [audit::from_event(&chat(false)), audit::from_event(&reply)];
        audit::record(d.path(), "p", &facts).unwrap();
        assert_eq!(score(d.path(), "p", NOW), 0.0);
        said(d.path(), "p", NOW, "d", host());
        assert_eq!(score(d.path(), "p", NOW), 1.0);
        // The host writing in the agents' own thread is the host.
        audit::record(d.path(), "p", &[audit::from_event(&chat(true))]).unwrap();
        assert_eq!(score(d.path(), "p", NOW), 2.0);
    }

    #[test]
    fn the_hosts_message_to_a_plow_agent_counts_but_not_the_concierges_handoff() {
        let d = tempfile::tempdir().unwrap();
        // As `chat.rs` records each: neither says it is an agent's.
        let bot = |id: &str, from: &str| Event::Bot {
            id: id.into(),
            at: NOW,
            alias: "ap".into(),
            role: "me".into(),
            from: from.into(),
            text: format!("@ap from {from}"),
            author: Author {
                name: from.into(),
                ..Author::default()
            },
        };
        let handoff = audit::from_event(&bot(&format!("{}a.md", audit::PLOW_HANDOFF), "Concierge"));
        assert_eq!(handoff.actor.kind, "agent");
        let mut before = handoff.clone();
        before.actor = Actor::person(&Author {
            name: "Concierge".into(),
            ..Author::default()
        });
        audit::record(d.path(), "p", &[handoff, before]).unwrap();
        assert_eq!(score(d.path(), "p", NOW), 0.0);
        audit::record(d.path(), "p", &[audit::from_event(&bot("b1", "Pat"))]).unwrap();
        assert_eq!(score(d.path(), "p", NOW), 1.0);
    }

    #[test]
    fn approvals_and_board_changes_count() {
        let d = tempfile::tempdir().unwrap();
        for kind in ["approval", "denial"] {
            let f = Fact::new(NOW, kind, kind.into(), Actor::person(&host()));
            audit::record(d.path(), "p", &[f]).unwrap();
        }
        audit::host_changed_task(d.path(), "p", "p-1", NOW);
        assert_eq!(score(d.path(), "p", NOW), 3.0);
        let log = audit::read(d.path(), "p").unwrap();
        assert_eq!(log.entries[2].link.as_deref(), Some("task:p-1"));
    }

    #[test]
    fn one_message_to_several_agents_counts_once() {
        let d = tempfile::tempdir().unwrap();
        for i in 0..4 {
            said(d.path(), "p", NOW + i, "everyone, stand-up", host());
        }
        assert_eq!(score(d.path(), "p", NOW + 4).round(), 1.0);
        said(d.path(), "p", NOW + 60_000, "everyone, stand-up", host());
        assert_eq!(score(d.path(), "p", NOW + 60_000).round(), 2.0);
    }

    #[test]
    fn a_project_is_quiet_after_a_week_and_only_when_its_log_covers_the_week() {
        let d = tempfile::tempdir().unwrap();
        let quiet = |now| read(d.path(), "p", now).unwrap().quiet;
        assert!(!quiet(NOW), "no log says nothing about the week");
        let old = Fact::new(NOW / 1000, "start_agents", "x".into(), Actor::agent("a"));
        audit::record(d.path(), "p", &[old]).unwrap();
        assert!(!quiet(NOW), "a time in seconds isn't 1970");
        said(
            d.path(),
            "p",
            NOW,
            "agents only",
            Author {
                role: Role::Agent,
                ..host()
            },
        );
        assert!(!quiet(NOW + 6 * DAY), "the log is younger than a week");
        assert!(quiet(NOW + 7 * DAY));
        said(d.path(), "p", NOW + 8 * DAY, "back", host());
        assert!(!quiet(NOW + 8 * DAY), "a message wakes it at once");
        assert!(!quiet(NOW + 14 * DAY));
        assert!(quiet(NOW + 15 * DAY));
    }

    #[test]
    fn a_folder_rests_on_its_host_until_its_person_writes_or_keep_improving_is_on() {
        let d = tempfile::tempdir().unwrap();
        let project = |id: &str, host: &str, folder: &str| -> Project {
            serde_json::from_value(serde_json::json!({
                "id": id, "name": id, "folder": folder, "kitchen": {"host": host},
            }))
            .unwrap()
        };
        let mut all = [
            project("a", "local", "/a"),
            project("b", "mini", "/a"),
            project("c", "mini", "/c"),
            project("d", "mini", "/c"),
            project("new", "local", "/new"),
        ];
        for id in ["a", "b", "c", "d"] {
            said(d.path(), id, NOW, "hello", host());
        }
        let now = NOW + 8 * DAY;
        said(d.path(), "d", now, "hello", host());
        let resting = |all: &[Project]| -> Vec<(String, String)> {
            resting(d.path(), all, now)
                .into_iter()
                .flat_map(|(h, fs)| fs.into_iter().map(move |f| (h.into(), f.into())))
                .collect()
        };
        let pair = |h: &str, f: &str| (h.to_string(), f.to_string());
        // Not /c, which d still works in, nor /new, which has no log yet.
        assert_eq!(resting(&all), [pair("local", "/a"), pair("mini", "/a")]);
        all[0].improving = true;
        assert_eq!(resting(&all), [pair("mini", "/a")]);
        said(d.path(), "b", now, "back", host());
        assert_eq!(resting(&all), []);
    }

    #[test]
    fn a_line_still_being_written_is_read_once_it_is_whole() {
        use std::io::Write;
        let d = tempfile::tempdir().unwrap();
        said(d.path(), "p", NOW, "one", host());
        let path = audit::path(d.path(), "p").unwrap();
        let line = std::fs::read_to_string(&path)
            .unwrap()
            .replace(&NOW.to_string(), &(NOW + 60_000).to_string());
        let (start, end) = line.split_at(40);
        let mut f = File::options().append(true).open(&path).unwrap();
        f.write_all(start.as_bytes()).unwrap();
        assert_eq!(score(d.path(), "p", NOW + 60_000).round(), 1.0);
        f.write_all(end.as_bytes()).unwrap();
        assert_eq!(score(d.path(), "p", NOW + 60_000).round(), 2.0);
    }
}
