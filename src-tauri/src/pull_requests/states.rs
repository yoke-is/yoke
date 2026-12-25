//! Reads pull requests' states from GitHub: those asked for at about the same time in one call,
//! and none while GitHub is refusing.
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// How long the first read waits for others to go with it.
const GATHER: Duration = Duration::from_millis(50);
/// The most pull requests one call asks about.
const MOST: usize = 100;
/// How long a read waits for the call it joined, which ends by itself well before.
const ANSWER: Duration = Duration::from_secs(30);
/// The least and most a refusal holds back the next call: GitHub's quota refills every hour.
const LEAST_QUIET: Duration = Duration::from_secs(60);
const MOST_QUIET: Duration = Duration::from_secs(65 * 60);
/// GitHub refuses a whole query that holds a larger number.
const LAST_NUMBER: u64 = i32::MAX as u64;

/// A repository (`owner/name`) and a number in it.
pub(super) type Pr = (String, u64);

/// What GitHub said of one pull request.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Found {
    /// `open`, `merged` or `closed`.
    pub state: &'static str,
    /// The commit it merged as.
    pub merge: Option<String>,
}

type Answers = HashMap<Pr, Found>;

#[derive(Debug, PartialEq)]
enum Reply {
    /// The ones that exist. An unreadable answer has none.
    Found(Answers),
    /// Over GitHub's limit until then.
    Refused(SystemTime),
}

#[derive(Default)]
struct Batch {
    asked: Mutex<BTreeSet<Pr>>,
    answers: Mutex<Option<Answers>>,
    done: Condvar,
}

#[derive(Default)]
struct Reads {
    gathering: Option<Arc<Batch>>,
    quiet_until: Option<SystemTime>,
}

pub(super) struct States {
    reads: Mutex<Reads>,
    /// Waits for others to join the first read.
    gather: fn(&Mutex<BTreeSet<Pr>>),
}

// Nothing here is left half-written by a panic.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

impl States {
    pub(super) const fn new() -> States {
        States::gathering(|_| std::thread::sleep(GATHER))
    }

    const fn gathering(gather: fn(&Mutex<BTreeSet<Pr>>)) -> States {
        States {
            gather,
            reads: Mutex::new(Reads {
                gathering: None,
                quiet_until: None,
            }),
        }
    }

    /// What GitHub says now of `number` in `repo`, or None when it doesn't say: no such pull
    /// request, a failed call, or a limit it is over. `gh` runs the CLI and gives what it printed.
    pub(super) fn read(
        &self,
        repo: &str,
        number: u64,
        gh: &dyn Fn(&[String]) -> Option<String>,
    ) -> Option<Found> {
        if number > LAST_NUMBER {
            return None;
        }
        let pr = (repo.to_string(), number);
        let (batch, first) = {
            let mut reads = lock(&self.reads);
            match &reads.gathering {
                Some(batch) if lock(&batch.asked).len() < MOST => {
                    lock(&batch.asked).insert(pr.clone());
                    (Arc::clone(batch), false)
                }
                _ => {
                    let batch = Arc::new(Batch::default());
                    lock(&batch.asked).insert(pr.clone());
                    reads.gathering = Some(Arc::clone(&batch));
                    (batch, true)
                }
            }
        };
        if first {
            (self.gather)(&batch.asked);
            let answers = self.send(&batch, gh);
            *lock(&batch.answers) = Some(answers);
            batch.done.notify_all();
        }
        let (answers, _) = batch
            .done
            .wait_timeout_while(lock(&batch.answers), ANSWER, |a| a.is_none())
            .unwrap_or_else(PoisonError::into_inner);
        answers.as_ref()?.get(&pr).cloned()
    }

    /// Close `batch` to more reads and ask GitHub about it.
    fn send(&self, batch: &Arc<Batch>, gh: &dyn Fn(&[String]) -> Option<String>) -> Answers {
        {
            let mut reads = lock(&self.reads);
            if (reads.gathering.as_ref()).is_some_and(|g| Arc::ptr_eq(g, batch)) {
                reads.gathering = None;
            }
            if reads.quiet(SystemTime::now()) {
                return Answers::new();
            }
        }
        let asked = lock(&batch.asked).clone();
        match gh(&query(&asked)).map(|out| reply(&out, &asked, SystemTime::now())) {
            Some(Reply::Found(answers)) => answers,
            Some(Reply::Refused(until)) => {
                lock(&self.reads).quiet_until = Some(until);
                Answers::new()
            }
            None => Answers::new(),
        }
    }
}

impl Reads {
    fn quiet(&self, now: SystemTime) -> bool {
        // A clock set back can't hold reads for longer than a refusal does.
        (self.quiet_until)
            .and_then(|until| until.duration_since(now).ok())
            .is_some_and(|left| !left.is_zero() && left <= MOST_QUIET)
    }
}

/// The names `asked` goes by in the query: `r0`, `r1` for the repositories.
fn by_repo(asked: &BTreeSet<Pr>) -> BTreeMap<&str, Vec<u64>> {
    let mut repos: BTreeMap<&str, Vec<u64>> = BTreeMap::new();
    for (repo, number) in asked {
        repos.entry(repo).or_default().push(*number);
    }
    repos
}

fn query(asked: &BTreeSet<Pr>) -> Vec<String> {
    let mut q = String::from("query{");
    for (i, (repo, numbers)) in by_repo(asked).into_iter().enumerate() {
        // `valid_repo` let in only letters, digits, `.`, `_` and `-`.
        let (owner, name) = repo.split_once('/').unwrap_or((repo, ""));
        let _ = write!(q, "r{i}:repository(owner:\"{owner}\",name:\"{name}\"){{");
        for n in numbers {
            let _ = write!(
                q,
                "p{n}:pullRequest(number:{n}){{state mergeCommit{{oid}}}} "
            );
        }
        q.push('}');
    }
    q.push('}');
    [
        "api",
        "graphql",
        "--hostname",
        "github.com",
        "--include",
        "-f",
        &format!("query={q}"),
    ]
    .map(String::from)
    .to_vec()
}

/// What `gh api --include` printed, headers first. One missing pull request fails the command and
/// leaves the others' answers in it.
fn reply(out: &str, asked: &BTreeSet<Pr>, now: SystemTime) -> Reply {
    let (head, body) = out
        .split_once("\r\n\r\n")
        .or_else(|| out.split_once("\n\n"))
        .unwrap_or(("", out));
    let body: Value = serde_json::from_str(body.trim()).unwrap_or_default();
    let header = |name: &str| {
        head.lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.trim().eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim())
    };
    let status = head.split_whitespace().nth(1).unwrap_or("");
    let retry_after = header("retry-after").is_some();
    let limited = body["errors"].as_array().is_some_and(|errors| {
        errors.iter().any(|e| {
            e["type"]
                .as_str()
                .is_some_and(|t| t.starts_with("RATE_LIMIT"))
        })
    });
    // The secondary limit can answer 200 with an error of no type and only the wait to go by.
    if limited || retry_after || matches!(status, "403" | "429") {
        let seconds = |name| header(name).and_then(|v| v.parse::<u64>().ok());
        let used_up = limited || header("x-ratelimit-remaining") == Some("0");
        let reset = seconds("x-ratelimit-reset").filter(|_| used_up);
        let wait = seconds("retry-after")
            .map(Duration::from_secs)
            .or_else(|| {
                let at = UNIX_EPOCH.checked_add(Duration::from_secs(reset?))?;
                at.duration_since(now).ok()
            })
            .unwrap_or(LEAST_QUIET);
        return Reply::Refused(now + wait.clamp(LEAST_QUIET, MOST_QUIET));
    }
    let mut found = Answers::new();
    for (i, (repo, numbers)) in by_repo(asked).into_iter().enumerate() {
        for n in numbers {
            let pr = &body["data"][format!("r{i}")][format!("p{n}")];
            let state = match pr["state"].as_str() {
                Some("OPEN") => "open",
                Some("MERGED") => "merged",
                Some("CLOSED") => "closed",
                _ => continue,
            };
            let merge = pr["mergeCommit"]["oid"].as_str().map(String::from);
            found.insert((repo.to_string(), n), Found { state, merge });
        }
    }
    Reply::Found(found)
}

#[cfg(test)]
mod tests;
