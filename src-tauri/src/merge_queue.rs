//! A project's GitHub merge queue as the Deploy tab shows it, and Jump queue: moving a pull
//! request that is already queued to the front.
//!
//! GitHub has no call that moves a queued pull request. It is taken out and added back with
//! `jump`, so a failure in between can leave it out of the queue. `act` therefore checks everything
//! first, keeps a record on disk before it takes anything out, and always says where the pull
//! request ended up. Nothing goes to GitHub until `WAIT` has passed without an Undo or a Stop.
//!
//! Reads and moves are slow, so they run on their own threads; `Queues::view` answers at once with
//! what is known, which also lets a shared project's room ask while it is locked.

use crate::store::{read_json, write_json};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// How long a jump waits for Undo before anything goes to GitHub.
pub const WAIT: Duration = Duration::from_secs(10);
/// How old a read may be before a look starts another.
const FRESH: Duration = Duration::from_secs(10);
/// GitHub's page size, and the most pages one read takes.
const PAGE: usize = 100;
const PAGES: usize = 20;

/// Runs one `gh` command on the project's Mac: its output, or why it failed.
pub type Gh = Arc<dyn Fn(&[&str]) -> Result<String, String> + Send + Sync>;

/// How a pull request in the queue is doing, as GitHub says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Waiting,
    Checking,
    Passed,
    Failing,
    Merging,
    /// One this Yoke doesn't know.
    #[serde(other)]
    Unknown,
}

impl State {
    fn of(github: &str) -> State {
        match github {
            "QUEUED" => State::Waiting,
            "AWAITING_CHECKS" => State::Checking,
            "MERGEABLE" => State::Passed,
            "UNMERGEABLE" => State::Failing,
            "LOCKED" => State::Merging,
            _ => State::Unknown,
        }
    }
}

/// One pull request in the queue: all a member of a shared project is sent about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Queued {
    pub number: u64,
    pub title: String,
    pub author: Option<String>,
    pub place: u64,
    pub state: State,
}

/// Where the latest jump stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Step {
    /// Waiting out `WAIT`: Undo still stops it.
    Waiting,
    /// Going to GitHub now. One read back from disk was cut off by Yoke quitting.
    Moving,
    /// At the front when GitHub was asked afterwards.
    Front,
    /// GitHub took the jump, but listed it behind others when asked afterwards.
    Accepted,
    /// GitHub refused the jump, and it is back in the queue without one: at the end when Yoke added
    /// it, or wherever it is if someone else did first.
    Back,
    /// It is out of the queue and GitHub wouldn't take it back.
    Out,
    /// Nothing changed; `why` says why.
    Refused,
    /// Yoke couldn't tell where it ended up.
    Unsure,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Jump {
    pub number: u64,
    /// Who asked, as shown to the project and on GitHub.
    pub by: String,
    pub at: u64,
    pub step: Step,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// While waiting: how long Undo still works.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub left_ms: Option<u64>,
}

/// What the Deploy tab shows.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct View {
    /// For the links, on the Mac that has the project only: `for_members` takes it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,
    /// The queue in order; none until it has been read, or when it has no merge queue.
    pub queue: Option<Vec<Queued>>,
    /// The repository has no merge queue, or the project no GitHub repository.
    #[serde(default)]
    pub absent: bool,
    /// The latest read failed: `queue` is then an earlier one.
    #[serde(default)]
    pub failed: bool,
    #[serde(default)]
    pub jump: Option<Jump>,
}

impl View {
    /// The view as it goes to the other people in a shared project.
    pub fn for_members(mut self) -> View {
        self.repository = None;
        self
    }
}

/// What someone asks of the queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Act {
    Look,
    Jump(u64),
    Undo(u64),
}

/// Who asks: `member` is their id in the project's room, none for the person at this Mac.
#[derive(Debug, Clone, Default)]
pub struct Asker {
    pub name: String,
    pub member: Option<String>,
}

/// What Stop says it waits for while a jump is on.
pub const MOVE: &str = "a pull request's move to the front of the merge queue";
/// Why someone let in who isn't an Owner can't move a pull request.
pub const OWNERS_ONLY: &str = "Your role in this project can see the merge queue, not change it";
/// What a window says when the project's Yoke predates sharing its merge queue.
pub const NEEDS_UPDATE: &str =
    "This project's Yoke needs an update before it can show the merge queue.";
pub const NOT_QUEUED: &str = "That pull request isn't in the merge queue any more.";
pub const FIRST_ALREADY: &str = "That pull request is already next to merge.";
pub const BUSY: &str = "Another pull request is moving to the front. Try again when it's done.";
pub const TOO_LATE: &str = "It's too late to undo: the move has already gone to GitHub.";
pub const STOPPED: &str = "Everything was stopped, so nothing changed.";
const MERGING: &str = "It's already merging, so nothing changed.";
const FAILING: &str = "GitHub says it can't merge as it is, so nothing changed.";
const CHANGED: &str = "It has new commits since Jump queue was pressed, so nothing changed.";
const NOT_OPEN: &str = "It isn't open any more, so nothing changed.";
const UNREAD: &str = "Yoke couldn't check it on GitHub, so nothing changed.";
const NO_COMMENT: &str = "Yoke couldn't add the comment that says who asked, so nothing changed.";
const NO_RECORD: &str = "Yoke couldn't write its own record of this, so nothing changed.";
const NOT_ALLOWED: &str = "Yoke couldn't confirm they can still do this, so nothing changed.";
const DEQUEUE_REFUSED: &str = "GitHub wouldn't take it out of the queue, so nothing changed.";
const NOT_READY: &str = "Yoke is still starting. Try again in a moment.";

struct Entry {
    shown: Queued,
    head: String,
}

struct Read {
    repo: String,
    /// None when the repository has no merge queue.
    entries: Option<Vec<Entry>>,
}

struct Pending {
    number: u64,
    /// Who asked, as in `Asker`.
    member: Option<String>,
    due: Instant,
    /// Told apart from a later jump of the same pull request.
    turn: u64,
}

#[derive(Default)]
struct Book {
    read: Option<Read>,
    read_at: Option<Instant>,
    reading: bool,
    absent: bool,
    failed: bool,
    pending: Option<Pending>,
    /// Going to GitHub now, in this run of Yoke.
    moving: bool,
    jump: Option<Jump>,
    loaded: bool,
    /// Goes up with each press, move and outcome.
    turns: u64,
}

/// Every project's queue, as last read, and its jump.
#[derive(Default)]
pub struct Queues {
    books: Mutex<HashMap<String, Book>>,
    stop: OnceLock<Arc<crate::stop::Stop>>,
    /// `WAIT`; tests pick a shorter one.
    wait: Option<Duration>,
}

/// Why an ask over the room failed, as the window says it: a Yoke from before the queue was shared
/// can't read the ask at all, which its parser's own words would only confuse.
pub fn refusal(error: String) -> String {
    let unread = crate::library_room::NOT_AN_ASK;
    let start = error.get(..unread.len());
    if start.is_some_and(|s| s.eq_ignore_ascii_case(unread)) {
        return NEEDS_UPDATE.into();
    }
    error
}

/// What a jump needs besides GitHub.
pub struct Place {
    /// Yoke's own folder.
    pub dir: PathBuf,
    pub project: String,
}

fn file(dir: &Path, project: &str) -> Option<PathBuf> {
    let plain = !project.is_empty() && project.chars().all(|c| c.is_ascii_alphanumeric());
    plain.then(|| dir.join("merge-queue").join(format!("{project}.json")))
}

/// Forget project `project`'s latest jump, as the project is forgotten.
pub fn forget(dir: &Path, project: &str) -> std::io::Result<()> {
    match file(dir, project).map(std::fs::remove_file) {
        Some(Err(e)) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

impl Queues {
    /// Jumps are refused until the app says what stops them.
    pub fn stopped_by(&self, stop: Arc<crate::stop::Stop>) {
        let _ = self.stop.set(stop);
    }

    fn books(&self) -> MutexGuard<'_, HashMap<String, Book>> {
        self.books.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn with<T>(&self, at: &Place, f: impl FnOnce(&mut Book) -> T) -> T {
        let mut books = self.books();
        let book = books.entry(at.project.clone()).or_default();
        if !book.loaded {
            book.loaded = true;
            book.jump = file(&at.dir, &at.project).and_then(|p| {
                read_json(&p)
                    .map_err(|e| eprintln!("yoke: reading the latest queue jump: {e}"))
                    .ok()
                    .flatten()
            });
        }
        f(book)
    }

    /// What is known now. A look at an old read starts another in the background.
    pub fn view(self: &Arc<Self>, at: &Arc<Place>, gh: &Gh) -> View {
        let start = self.with(at, |b| {
            let old = b.read_at.is_none_or(|t| t.elapsed() >= FRESH);
            // A read during a move could show the pull request out of the queue for a moment.
            let start = old && !b.reading && !b.moving;
            b.reading |= start;
            start.then_some(b.turns)
        });
        if let Some(turn) = start {
            let (me, at, gh) = (Arc::clone(self), Arc::clone(at), Arc::clone(gh));
            // one-shot: one read of the queue, each of its calls within the bridge's timeout.
            crate::stop::spawn("merge-queue-read", move || me.read(&at, &gh, turn));
        }
        self.with(at, |b| shown(b))
    }

    /// `turn` is `Book::turns` as the read began.
    fn read(&self, at: &Place, gh: &Gh, turn: u64) {
        let found = read_queue(&**gh);
        self.with(at, |b| {
            b.reading = false;
            // Begun before a move that has started or ended since: the next look reads again.
            if b.turns != turn {
                return;
            }
            b.read_at = Some(Instant::now());
            match found {
                Ok(read) => {
                    b.absent = read.as_ref().is_none_or(|r| r.entries.is_none());
                    b.read = read;
                    b.failed = false;
                }
                Err(()) => b.failed = true,
            }
        });
    }

    /// Start `number`'s move to the front, `WAIT` from now, for `by`: someone in the project's room
    /// must still be an Owner the host let in when it goes.
    pub fn jump(
        self: &Arc<Self>,
        at: &Arc<Place>,
        gh: &Gh,
        number: u64,
        by: &Asker,
    ) -> Result<View, String> {
        let stop = self.stop.get().ok_or(NOT_READY)?;
        // Before the first look at Stop, and until the move ends: no jump goes on after a Stop has
        // finished.
        let under_way = stop.under_way(MOVE);
        if stop.is_stopped() {
            return Err(STOPPED.into());
        }
        let go = stop.unstopped_since();
        let wait = self.wait.unwrap_or(WAIT);
        let (by, member) = (public_name(&by.name), by.member.clone());
        let (turn, head) = self.with(at, |b| {
            if b.moving {
                return Err(BUSY.to_string());
            }
            match &b.pending {
                Some(p) if p.member != member => {
                    let asked = b.jump.as_ref().map_or("someone else", |j| &j.by);
                    return Err(format!("A jump is already waiting, asked by {asked}."));
                }
                // Pressed twice, or asked again after a lost answer: the same jump.
                Some(p) if p.number == number => return Ok((None, String::new())),
                Some(_) => return Err(BUSY.into()),
                None => {}
            }
            let queue = b.read.as_ref().and_then(|r| r.entries.as_ref());
            let queue = queue.ok_or(NOT_QUEUED)?;
            let i = queue.iter().position(|e| e.shown.number == number);
            let i = i.ok_or(NOT_QUEUED)?;
            if i == 0 {
                return Err(FIRST_ALREADY.into());
            }
            b.turns += 1;
            b.pending = Some(Pending {
                number,
                member: member.clone(),
                due: Instant::now() + wait,
                turn: b.turns,
            });
            b.jump = Some(Jump {
                number,
                by: by.clone(),
                at: crate::chat::now_ms(),
                step: Step::Waiting,
                why: None,
                left_ms: None,
            });
            Ok((Some(b.turns), queue[i].head.clone()))
        })?;
        if let Some(turn) = turn {
            let (me, at, gh) = (Arc::clone(self), Arc::clone(at), Arc::clone(gh));
            // one-shot: waits `WAIT`, then moves one pull request; an Undo or a Stop ends the wait.
            crate::stop::spawn("merge-queue-jump", move || {
                let _counted = under_way;
                me.wait_then_move(&at, &gh, turn, &head, &go, member.as_deref())
            });
        }
        Ok(self.with(at, |b| shown(b)))
    }

    /// Take back a jump that is still waiting. Nothing went to GitHub for it.
    pub fn undo(&self, at: &Place, number: u64) -> Result<View, String> {
        self.with(at, |b| {
            if b.pending.as_ref().is_some_and(|p| p.number == number) {
                b.pending = None;
                b.jump = None;
            } else if b.jump.as_ref().is_some_and(|j| j.number == number) {
                return Err(TOO_LATE.into());
            }
            // Undone already, by someone else or by a lost answer's first try.
            Ok(shown(b))
        })
    }

    fn wait_then_move(
        &self,
        at: &Place,
        gh: &Gh,
        turn: u64,
        head: &str,
        go: &dyn Fn() -> bool,
        member: Option<&str>,
    ) {
        let may = || member.is_none_or(|m| crate::room::is_admitted_owner(&at.dir, &at.project, m));
        let mine = |b: &Book| b.pending.as_ref().is_some_and(|p| p.turn == turn);
        loop {
            let left = self.with(at, |b| {
                mine(b).then(|| {
                    let due = b.pending.as_ref().map(|p| p.due);
                    due.map_or(Duration::ZERO, |d| {
                        d.saturating_duration_since(Instant::now())
                    })
                })
            });
            // Undone.
            let Some(left) = left else { return };
            if !go() {
                return self.end(at, Some(turn), Step::Refused, Some(STOPPED));
            }
            if left.is_zero() {
                break;
            }
            std::thread::sleep(left.min(Duration::from_millis(100)));
        }
        // Asked again just before each thing goes to GitHub.
        let halt = || match (go(), may()) {
            (false, _) => Some(STOPPED),
            (_, false) => Some(NOT_ALLOWED),
            _ => None,
        };
        if let Some(why) = halt() {
            return self.end(at, Some(turn), Step::Refused, Some(why));
        }
        // From here Undo is refused: taken under the same lock it uses.
        let jump = self.with(at, |b| {
            if !mine(b) {
                return None;
            }
            b.pending = None;
            b.moving = true;
            b.turns += 1;
            b.jump.as_mut().map(|j| {
                j.step = Step::Moving;
                j.clone()
            })
        });
        let Some(jump) = jump else { return };
        let keep = || {
            save(at, &jump).and_then(|()| {
                log(at, &jump, "asked for")
                    .map_err(|e| eprintln!("yoke: logging a queue jump: {e}"))
            })
        };
        let (step, why) = act(&**gh, jump.number, head, &jump.by, &halt, &keep);
        self.end(at, None, step, why);
    }

    /// Settle the jump. With `turn`, only if it is still the one waiting.
    fn end(&self, at: &Place, turn: Option<u64>, step: Step, why: Option<&str>) {
        let done = self.with(at, |b| {
            if turn.is_some() && b.pending.as_ref().map(|p| p.turn) != turn {
                return None;
            }
            b.pending = None;
            b.moving = false;
            // What was read before it, or is being read now, is out of date.
            b.read_at = None;
            b.turns += 1;
            let jump = b.jump.as_mut()?;
            jump.step = step;
            jump.why = why.map(Into::into);
            jump.at = crate::chat::now_ms();
            Some(jump.clone())
        });
        let Some(done) = done else { return };
        let _ = save(at, &done);
        let how = match step {
            Step::Front | Step::Accepted => "moved by",
            Step::Back => "refused by GitHub, and back in the queue, for",
            Step::Out => "refused by GitHub and left out of the queue for",
            Step::Unsure => "left unconfirmed for",
            _ => "not moved for",
        };
        if let Err(e) = log(at, &done, how) {
            eprintln!("yoke: logging a queue jump: {e}");
        }
    }
}

fn shown(b: &Book) -> View {
    let mut jump = b.jump.clone();
    if let (Some(j), Some(p)) = (&mut jump, &b.pending) {
        let left = p.due.saturating_duration_since(Instant::now());
        j.left_ms = Some(left.as_millis() as u64);
    }
    if let Some(j) = jump.as_mut().filter(|_| !b.moving) {
        // Kept before the move and never settled: Yoke quit in between.
        if j.step == Step::Moving {
            j.step = Step::Unsure;
        }
    }
    View {
        repository: b.read.as_ref().map(|r| r.repo.clone()),
        queue: b.read.as_ref().and_then(|r| {
            let entries = r.entries.as_ref()?;
            Some(entries.iter().map(|e| e.shown.clone()).collect())
        }),
        absent: b.absent,
        failed: b.failed,
        jump,
    }
}

fn save(at: &Place, jump: &Jump) -> Result<(), ()> {
    let path = file(&at.dir, &at.project).ok_or(())?;
    write_json(&path, jump).map_err(|e| eprintln!("yoke: keeping a queue jump: {e}"))
}

fn log(at: &Place, jump: &Jump, how: &str) -> std::io::Result<()> {
    let who = crate::audit::Actor {
        name: jump.by.clone(),
        kind: "person".into(),
        id: None,
    };
    let action = format!("Jump queue for #{} {how} {}", jump.number, jump.by);
    let mut fact = crate::audit::Fact::new(crate::chat::now_ms(), "queue_jump", action, who);
    fact.requester = Some(jump.by.clone());
    fact.link = Some(format!("pull:{}", jump.number));
    // It is about the pull request's task, which isn't said here, and a name alone doesn't say
    // whether the host or someone let in pressed it.
    fact.said = Some(crate::audit_subject::Said {
        mid_work: true,
        ..Default::default()
    });
    crate::audit::record(&at.dir, &at.project, &[fact])
}

/// `name` as it goes on GitHub and to the project: never an email address, and with nothing
/// GitHub would read as a mention, a link or formatting.
fn public_name(name: &str) -> String {
    let plain: String = if crate::room::holds_address(name) {
        String::new()
    } else {
        name.chars()
            .filter(|c| c.is_alphanumeric() || matches!(c, ' ' | '.' | '\'' | '-' | '’'))
            .take(80)
            .collect()
    };
    let plain = plain.split_whitespace().collect::<Vec<_>>().join(" ");
    if plain.chars().any(char::is_alphanumeric) {
        plain
    } else {
        "Someone with no name".into()
    }
}

fn comment(by: &str) -> String {
    format!("{by} pressed Jump queue in Yoke to move this pull request to the front of the merge queue. Yoke does that with the GitHub account that posted this comment, by taking the pull request out of the queue and adding it back at the front.")
}

const QUEUE: &str = "query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){mergeQueue{entries(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{position state pullRequest{number title author{login} headRefOid}}}}}}";
const PULL: &str = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id state headRefOid mergeQueueEntry{position state jump}}}}";
const DEQUEUE: &str =
    "mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{position}}}";
const ENQUEUE: &str = "mutation($id:ID!,$head:GitObjectID!,$jump:Boolean!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head,jump:$jump}){mergeQueueEntry{position}}}";

type Run<'a> = dyn Fn(&[&str]) -> Result<String, String> + 'a;

/// `-f` sends text as it is; `-F`, for `typed`, sends a number or a boolean.
fn graphql(
    gh: &Run,
    query: &str,
    text: &[(&str, &str)],
    typed: &[(&str, &str)],
) -> Result<serde_json::Value, ()> {
    let mut args: Vec<String> = ["gh", "api", "graphql", "--hostname", "github.com"]
        .map(String::from)
        .to_vec();
    args.extend(["-f".into(), format!("query={query}")]);
    for (flag, list) in [("-f", text), ("-F", typed)] {
        for (k, v) in list {
            args.extend([flag.into(), format!("{k}={v}")]);
        }
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let v: serde_json::Value = serde_json::from_str(&gh(&args).map_err(|_| ())?).map_err(|_| ())?;
    if v.get("errors").is_some() || !v["data"].is_object() {
        return Err(());
    }
    Ok(v["data"].clone())
}

fn repository(gh: &Run) -> Result<Option<String>, ()> {
    let origin = gh(&["git", "remote", "get-url", "origin"]).map_err(|_| ())?;
    Ok(crate::deploy::github_repo(&origin))
}

/// The whole queue in order; none when the project isn't on GitHub.
fn read_queue(gh: &Run) -> Result<Option<Read>, ()> {
    let Some(repo) = repository(gh)? else {
        return Ok(None);
    };
    let (owner, name) = repo.split_once('/').ok_or(())?;
    let mut entries: Vec<Entry> = Vec::new();
    let mut after: Option<String> = None;
    for _ in 0..PAGES {
        let mut text = vec![("owner", owner), ("name", name)];
        if let Some(a) = &after {
            text.push(("after", a));
        }
        let v = graphql(gh, QUEUE, &text, &[])?;
        let repository = v["repository"].as_object().ok_or(())?;
        let queue = repository.get("mergeQueue").ok_or(())?;
        if queue.is_null() {
            return Ok(Some(Read {
                repo,
                entries: None,
            }));
        }
        let page = &queue["entries"];
        for n in page["nodes"].as_array().ok_or(())? {
            let pull = &n["pullRequest"];
            let entry = Entry {
                shown: Queued {
                    number: pull["number"].as_u64().ok_or(())?,
                    title: pull["title"].as_str().ok_or(())?.into(),
                    author: pull["author"]["login"].as_str().map(Into::into),
                    place: n["position"].as_u64().ok_or(())?,
                    state: State::of(n["state"].as_str().unwrap_or_default()),
                },
                head: pull["headRefOid"].as_str().ok_or(())?.into(),
            };
            // The queue moves between pages.
            if !entries.iter().any(|e| e.shown.number == entry.shown.number) {
                entries.push(entry);
            }
        }
        if page["pageInfo"]["hasNextPage"].as_bool() != Some(true) {
            entries.sort_by_key(|e| e.shown.place);
            return Ok(Some(Read {
                repo,
                entries: Some(entries),
            }));
        }
        after = Some(page["pageInfo"]["endCursor"].as_str().ok_or(())?.into());
    }
    eprintln!(
        "yoke: the merge queue has more than {} entries",
        PAGE * PAGES
    );
    Err(())
}

/// A pull request as GitHub has it now; `entry` is its place, state and whether it jumped.
struct Pull {
    id: String,
    open: bool,
    head: String,
    entry: Option<(u64, State, bool)>,
}

fn read_pull(gh: &Run, repo: &str, number: u64) -> Result<Pull, ()> {
    let (owner, name) = repo.split_once('/').ok_or(())?;
    let n = number.to_string();
    let v = graphql(
        gh,
        PULL,
        &[("owner", owner), ("name", name)],
        &[("number", &n)],
    )?;
    let p = &v["repository"]["pullRequest"];
    let entry = p.get("mergeQueueEntry").ok_or(())?;
    let entry = if entry.is_null() {
        None
    } else {
        Some((
            entry["position"].as_u64().ok_or(())?,
            State::of(entry["state"].as_str().unwrap_or_default()),
            entry["jump"].as_bool() == Some(true),
        ))
    };
    Ok(Pull {
        id: p["id"].as_str().ok_or(())?.into(),
        open: p["state"].as_str() == Some("OPEN"),
        head: p["headRefOid"].as_str().ok_or(())?.into(),
        entry,
    })
}

/// Move `number` to the front. `keep` writes Yoke's own record and must work before the pull
/// request is taken out. `halt` says why it may no longer go ahead (Stop, or the asker's role); after
/// the pull request is out, the rest runs regardless, since stopping there would leave it out of the queue.
fn act(
    gh: &Run,
    number: u64,
    head: &str,
    by: &str,
    halt: &dyn Fn() -> Option<&'static str>,
    keep: &dyn Fn() -> Result<(), ()>,
) -> (Step, Option<&'static str>) {
    let refused = |why| (Step::Refused, Some(why));
    let Ok(Some(repo)) = repository(gh) else {
        return refused(UNREAD);
    };
    let Ok(pull) = read_pull(gh, &repo, number) else {
        return refused(UNREAD);
    };
    if !pull.open {
        return refused(NOT_OPEN);
    }
    if pull.head != head {
        return refused(CHANGED);
    }
    match pull.entry {
        None => return refused(NOT_QUEUED),
        Some((_, State::Merging, _)) => return refused(MERGING),
        Some((_, State::Failing, _)) => return refused(FAILING),
        Some((1, ..)) => return refused(FIRST_ALREADY),
        Some(_) => {}
    }
    if let Some(why) = halt() {
        return refused(why);
    }
    if keep().is_err() {
        return refused(NO_RECORD);
    }
    let body = format!("body={}", comment(by));
    let comments = format!("repos/{repo}/issues/{number}/comments");
    let said = gh(&[
        "gh",
        "api",
        "--hostname",
        "github.com",
        "--method",
        "POST",
        "--silent",
        &comments,
        "-f",
        &body,
    ]);
    if said.is_err() {
        return refused(NO_COMMENT);
    }
    if let Some(why) = halt() {
        return refused(why);
    }
    if graphql(gh, DEQUEUE, &[("id", &pull.id)], &[]).is_err() {
        // The answer may be what was lost, not the call.
        match read_pull(gh, &repo, number) {
            Ok(p) if p.entry.is_some() => return refused(DEQUEUE_REFUSED),
            Ok(p) if !p.open => return refused(NOT_OPEN),
            Ok(_) => {}
            Err(()) => return (Step::Unsure, None),
        }
    }
    let add = |jump: &str| {
        graphql(
            gh,
            ENQUEUE,
            &[("id", &pull.id), ("head", &pull.head)],
            &[("jump", jump)],
        )
    };
    let jumped = add("true").is_ok();
    let mut now = read_pull(gh, &repo, number);
    if !jumped && !matches!(&now, Ok(p) if p.entry.is_some() || !p.open) {
        let _ = add("false");
        now = read_pull(gh, &repo, number);
    }
    match now {
        Ok(p) => match p.entry {
            // GitHub's answer was lost: this jump could be someone else's.
            Some((_, _, true)) if !jumped => (Step::Unsure, None),
            Some((1, _, true)) => (Step::Front, None),
            Some((_, _, true)) => (Step::Accepted, None),
            Some(_) => (Step::Back, None),
            // Merged since: at the front it can be quick.
            None if jumped && !p.open => (Step::Accepted, None),
            None if jumped || !p.open => (Step::Unsure, None),
            None => (Step::Out, None),
        },
        Err(()) => (Step::Unsure, None),
    }
}

#[cfg(test)]
#[path = "merge_queue_tests.rs"]
mod tests;
