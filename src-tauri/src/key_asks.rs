//! What agents have asked for a key for: which key, for which preview, and what became of each ask.
//! An ask never holds a key's value, nor anything that depends on one. They are kept on this Mac in
//! `key-asks.json`, seven days from their last change. A file that can't be read is set aside as
//! `key-asks.json.unreadable`, and asks start empty.

use crate::chat::NAME_MAX;
use crate::redact::is_invisible;
use crate::secrets;
use crate::site_deploy::{self, project_of};
use crate::store::{new_id, read_json, write_json, Project, Store};
use crate::worker_keys::{self, Changed};
use crate::{limit_move, worker_deploy};
use serde::{Deserialize, Serialize};
use std::io;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

const FILE: &str = "key-asks.json";
const ASIDE: &str = "key-asks.json.unreadable";

const DAY: u64 = 24 * 60 * 60;
/// How long an ask waits in one state, and how long an ended one is kept.
const KEPT: u64 = 7 * DAY;
/// The most asks a project can have waiting for the owner, and make in 24 hours. For the project
/// and not each agent, because an agent can write another's name in `from`.
const MOST_OPEN: usize = 3;
const MOST_A_DAY: usize = 10;

/// The asks are read, changed and written one at a time.
static CHANGING: Mutex<()> = Mutex::new(());

fn changing() -> MutexGuard<'static, ()> {
    CHANGING.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    /// Waits for the owner.
    Open,
    /// The key is in the Keychain, and waits for a deploy.
    Saved,
    /// A deploy sent the key. This and the states below end an ask.
    Sent,
    /// The owner chose Not now.
    Declined,
    /// The owner removed the key before a deploy was known to send it.
    Removed,
}

/// One ask. Times are in seconds since 1970.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ask {
    pub id: String,
    /// `site_deploy`'s preview id: the project's own, or a named product's.
    pub preview: String,
    pub key: String,
    pub from: String,
    pub service: String,
    pub why: String,
    pub at: u64,
    pub state: State,
    /// When it came into `state`.
    pub since: u64,
    /// How many times its product had been taken down by then: once more ends it.
    taken_down: usize,
    /// How many times its key was saved, so a deploy that sent an earlier one doesn't end it.
    #[serde(default)]
    saves: usize,
    /// The state the agent was last told of.
    #[serde(default)]
    told: Option<State>,
    /// The outbox file it came in, until that is cleared. Read again before then, it is no new ask.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    file: Option<String>,
}

/// An ask as an agent makes it. `from` is a member, as the caller checked, and kept as it is, so the
/// answer finds it. `app` is a named product's name; none is the project's own preview.
pub struct New {
    pub project: String,
    pub from: String,
    pub key: String,
    pub app: Option<String>,
    pub service: String,
    pub why: String,
    pub file: Option<String>,
}

/// Why an ask wasn't taken. None of these depends on a saved key, or an agent could guess one.
#[derive(Debug)]
pub enum Refused {
    /// The key's name isn't one code can read, or is a key itself, or a text is too long. The words
    /// for this never repeat what was asked: it may hold the key.
    Form,
    NotHere,
    NoSuchApp,
    NoWorker,
    AlreadyAsked,
    /// The owner chose Not now. This and `TooManyToday` say when it can be asked again.
    NotNow(u64),
    TooManyOpen,
    TooManyToday(u64),
    /// Yoke's own files couldn't be read or written.
    Failed(io::Error),
}

impl From<io::Error> for Refused {
    fn from(e: io::Error) -> Self {
        Refused::Failed(e)
    }
}

/// Keep an ask, or say why not. A refused one leaves nothing behind.
pub fn add(store: &Store, new: New, now: u64) -> Result<Ask, Refused> {
    let long = |text: &str, max| text.chars().count() > max;
    let named = worker_deploy::identifier(&new.key) && !secrets::key_as_name(&new.key);
    let too_long = long(&new.from, NAME_MAX) || long(&new.service, 40) || long(&new.why, 200);
    if !named || too_long {
        return Err(Refused::Form);
    }
    // Asked under the lock `forget_project` takes, so an ask never outlives its project.
    let _changing = changing();
    let project = here(store, &new.project)?.ok_or(Refused::NotHere)?;
    // Counted first: a take-down from here on ends the ask.
    let taken_down = site_deploy::taken_down(store)?;
    let (preview, product) = match &new.app {
        None => (project.id.clone(), None),
        Some(app) => site_deploy::named(store, &project.id)?
            .into_iter()
            .find(|l| l.product.name == *app)
            .map(|l| (l.id, Some(l.product)))
            .ok_or(Refused::NoSuchApp)?,
    };
    let source = site_deploy::source(&project, &preview, product.as_ref());
    if !source.is_ok_and(|folder| names_worker(&folder)) {
        return Err(Refused::NoWorker);
    }

    let mut all = load(store)?;
    let (mut open, mut today) = (0, Vec::new());
    for ask in all.iter().filter(|a| project_of(&a.preview) == project.id) {
        let same = ask.preview == preview && ask.key == new.key;
        let waits = waiting(store, ask, now)?;
        if same && waits {
            return Err(Refused::AlreadyAsked);
        }
        if same && ask.state == State::Declined && within(ask.since, DAY, now) {
            return Err(Refused::NotNow(ask.since + DAY));
        }
        open += usize::from(waits && ask.state == State::Open);
        if within(ask.at, DAY, now) {
            today.push(ask.at);
        }
    }
    if open >= MOST_OPEN {
        return Err(Refused::TooManyOpen);
    }
    today.sort_unstable_by(|a, b| b.cmp(a));
    if let Some(at) = today.get(MOST_A_DAY - 1) {
        return Err(Refused::TooManyToday(at + DAY));
    }

    let ask = Ask {
        id: new_id(),
        taken_down: taken_down.get(&preview).copied().unwrap_or(0),
        preview,
        key: new.key,
        from: new.from,
        service: tidy(&new.service),
        why: tidy(&new.why),
        at: now,
        state: State::Open,
        since: now,
        saves: 0,
        told: None,
        file: new.file,
    };
    all.push(ask.clone());
    save(store, all, now)?;
    Ok(ask)
}

/// Whether an ask of `project` is kept that came in outbox file `file`, not cleared until now. With
/// `cleared` it is from here on, so another file with its name is a new ask.
pub fn came_in(store: &Store, project: &str, file: &str, cleared: bool) -> io::Result<bool> {
    let _changing = changing();
    let mut all = load(store)?;
    let from = |a: &&mut Ask| project_of(&a.preview) == project && a.file.as_deref() == Some(file);
    let Some(ask) = all.iter_mut().find(from) else {
        return Ok(false);
    };
    if cleared {
        ask.file = None;
        save(store, all, time())?;
    }
    Ok(true)
}

/// Whether the app in `folder` can use a key: its config names a Worker. One that can't be read may
/// name one, and a deploy says what is wrong with it.
pub fn names_worker(folder: &Path) -> bool {
    worker_deploy::config_of(folder)
        .is_some_and(|c| worker_deploy::read_settings(&c).map_or(true, |s| s.main.is_some()))
}

/// `project`'s asks that haven't ended, Open and Saved, oldest first.
pub fn current(store: &Store, project: &str, now: u64) -> io::Result<Vec<Ask>> {
    let _changing = changing();
    let mut current = Vec::new();
    for ask in load(store)? {
        if project_of(&ask.preview) == project && waiting(store, &ask, now)? {
            current.push(ask);
        }
    }
    Ok(current)
}

/// Move ask `id` on from `from` to `to`. False, and nothing changes, when it isn't in `from` any
/// more or has ended.
pub fn settle(store: &Store, id: &str, from: State, to: State, now: u64) -> io::Result<bool> {
    advance(store, now, |a| {
        (a.id == id && a.state == from).then_some(to)
    })
}

/// Bring each ask that hasn't ended into the state `to` gives for it. Whether there was one.
fn advance(store: &Store, now: u64, to: impl Fn(&mut Ask) -> Option<State>) -> io::Result<bool> {
    let _changing = changing();
    let (mut all, mut moved) = (load(store)?, false);
    for ask in &mut all {
        let Some(to) = to(ask) else { continue };
        if waiting(store, ask, now)? {
            moved = true;
            if ask.state != to {
                (ask.state, ask.since) = (to, now);
            }
        }
    }
    if moved {
        save(store, all, now)?;
    }
    Ok(moved)
}

/// The answers `project`'s agents haven't been told, the newest for each ask, with its app's name.
/// One that ended by itself has none, nor has one whose app isn't up any more.
pub fn untold(store: &Store, project: &str, now: u64) -> io::Result<Vec<(Ask, String)>> {
    let _changing = changing();
    let mut answers = Vec::new();
    for ask in load(store)? {
        let answered = ask.state != State::Open && ask.told != Some(ask.state);
        if answered && project_of(&ask.preview) == project && lasting(store, &ask, now)? {
            if let Some((app, _)) = app_of(store, &ask)? {
                answers.push((ask, app));
            }
        }
    }
    Ok(answers)
}

/// Record that `ask`'s agent was told of its state or, with `told` false, that it surely wasn't.
/// False, and nothing changes, when that is recorded already or the ask has moved on.
pub fn mark_told(store: &Store, ask: &Ask, told: bool, now: u64) -> io::Result<bool> {
    let _changing = changing();
    let mut all = load(store)?;
    let same = |a: &&mut Ask| a.id == ask.id && a.state == ask.state;
    let Some(kept) = all.iter_mut().find(same) else {
        return Ok(false);
    };
    let to = told.then_some(ask.state);
    if kept.told == to {
        return Ok(false);
    }
    kept.told = to;
    save(store, all, now)?;
    Ok(true)
}

/// The name of `ask`'s app and, when it is up, its address. None for a product that isn't up: there
/// is no name to show, and never another app's.
fn app_of(store: &Store, ask: &Ask) -> io::Result<Option<(String, Option<String>)>> {
    let live = site_deploy::read_live_deploy(store, &ask.preview)?;
    let url = live.as_ref().and_then(|e| e.url.clone());
    let name = if project_of(&ask.preview) == ask.preview {
        here(store, &ask.preview)?.map(|p| p.name)
    } else {
        live.and_then(|e| e.product).map(|p| p.name)
    };
    Ok(name.map(|n| (n, url)))
}

/// An open ask with what Yoke itself knows of its app, for the owner's window.
#[derive(Serialize)]
pub struct View {
    #[serde(flatten)]
    ask: Ask,
    app: String,
    /// Where the app is up.
    url: Option<String>,
    /// Whether the app has a key with this name. None when the Keychain can't be read.
    replaces: Option<bool>,
}

/// `project`'s asks that wait for the owner.
pub fn views(store: &Store, project: &str) -> io::Result<Vec<View>> {
    let elsewhere = || io::Error::other("Answer from the project's Mac.");
    here(store, project)?.ok_or_else(elsewhere)?;
    let mut asks = current(store, project, time())?;
    asks.retain(|a| a.state == State::Open);
    let mut views = Vec::new();
    for ask in asks {
        // None when it was taken down since the asks were read.
        let Some((app, url)) = app_of(store, &ask)? else {
            continue;
        };
        let names = worker_keys::names(&ask.preview).ok();
        views.push(View {
            url,
            app,
            replaces: names.map(|n| n.contains(&ask.key)),
            ask,
        });
    }
    Ok(views)
}

/// What the box showed when the owner pressed Save.
#[derive(Deserialize)]
pub struct Shown {
    key: String,
    preview: String,
    replaces: bool,
}

/// Save `value` as the key ask `id` is for, if all is still as the box showed it.
pub fn save_key(
    store: &Store,
    id: &str,
    shown: &Shown,
    value: &str,
    by: Option<String>,
) -> Result<Changed, String> {
    let ask = open(store, id)?;
    if (&ask.key, &ask.preview) != (&shown.key, &shown.preview) {
        return Err(worker_keys::NOT_AS_SHOWN.into());
    }
    worker_keys::set_if(store, &ask.preview, &ask.key, value, by, &|replaces| {
        // Asked again now that nothing else can answer it: Not now may have come first.
        open(store, id)?;
        if replaces != shown.replaces {
            return Err(worker_keys::NOT_AS_SHOWN.into());
        }
        Ok(())
    })
}

/// The owner chose Not now.
pub fn decline(store: &Store, id: &str) -> Result<(), String> {
    // A save under way ends first, and has then answered it.
    let _keys = worker_keys::changing();
    open(store, id)?;
    match settle(store, id, State::Open, State::Declined, time()) {
        Ok(true) => Ok(()),
        _ => Err("Couldn't record Not now. Try again.".into()),
    }
}

/// Ask `id` while it waits for the owner, or why it doesn't.
fn open(store: &Store, id: &str) -> Result<Ask, String> {
    let _changing = changing();
    let unread = |_| "Couldn't read what agents asked for. Try again.";
    let mut all = load(store).map_err(unread)?.into_iter();
    let gone = "This request is gone. Its project may have been removed from Yoke.";
    let ask = all.find(|a| a.id == id).ok_or(gone)?;
    if ask.state != State::Open {
        return Err("This request was already answered.".into());
    }
    if !waiting(store, &ask, time()).map_err(unread)? {
        return Err("This request ended: 7 days passed, the app was taken down, or its project isn't on this Mac.".into());
    }
    Ok(ask)
}

/// Preview `preview`'s key `key` was saved or, with `removed`, deleted. Whether its ask was marked.
/// `worker_keys` calls this under its own lock, so nothing here may wait for that one.
pub fn key_changed(store: &Store, preview: &str, key: &str, removed: bool) -> bool {
    let marked = advance(store, time(), |a| {
        if a.preview != preview || a.key != key || (removed && a.state == State::Open) {
            return None;
        }
        a.saves += usize::from(!removed);
        Some(if removed {
            State::Removed
        } else {
            State::Saved
        })
    });
    marked.unwrap_or_else(|_| {
        eprintln!("yoke: a key was changed, but the ask for it couldn't be marked");
        false
    })
}

/// A deploy of `preview` is up with the keys `names`. Its asks for them are Sent, as long as they
/// are still as in `listed`, from before the deploy read the keys.
pub fn sent(store: &Store, preview: &str, listed: &[Ask], names: &[String]) {
    let marked = advance(store, time(), |a| {
        let same = |l: &Ask| l.id == a.id && l.saves == a.saves;
        let sent = a.preview == preview && a.state == State::Saved && names.contains(&a.key);
        (sent && listed.iter().any(same)).then_some(State::Sent)
    });
    if marked.is_err() {
        eprintln!("yoke: a deploy sent a key, but the ask for it couldn't be marked");
    }
}

/// Now, as asks keep it.
pub fn time() -> u64 {
    limit_move::now_secs() as u64
}

/// Delete the asks of a project Yoke no longer has, and a file set aside, which may hold some.
pub fn forget_project(store: &Store, project: &str) -> io::Result<()> {
    let _changing = changing();
    let mut all = load(store)?;
    let before = all.len();
    all.retain(|a| project_of(&a.preview) != project);
    if all.len() < before {
        write_json(&store.dir().join(FILE), &all)?;
    }
    match std::fs::remove_file(store.dir().join(ASIDE)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Whether `ask` hasn't ended. Its silent ends are worked out here, at each read, so no timer can
/// miss one: seven days in one state, its product taken down, its project gone from this Mac. A
/// product that isn't up has ended it whatever the ask's own count says.
fn waiting(store: &Store, ask: &Ask, now: u64) -> io::Result<bool> {
    Ok(matches!(ask.state, State::Open | State::Saved) && lasting(store, ask, now)?)
}

/// Whether nothing has ended `ask` by itself, whatever its state.
fn lasting(store: &Store, ask: &Ask, now: u64) -> io::Result<bool> {
    let project = project_of(&ask.preview);
    let up = || -> io::Result<bool> {
        let times = site_deploy::taken_down(store)?.get(&ask.preview).copied();
        let live = site_deploy::read_live_deploy(store, &ask.preview)?;
        Ok(times.unwrap_or(0) == ask.taken_down && live.is_some_and(|e| e.product.is_some()))
    };
    Ok(within(ask.since, KEPT, now)
        && here(store, project)?.is_some()
        && (ask.preview == project || up()?))
}

/// Whether less than `time` has passed since `then`.
fn within(then: u64, time: u64, now: u64) -> bool {
    now.saturating_sub(then) < time
}

/// Project `id`, if Yoke has it and it is on this Mac.
fn here(store: &Store, id: &str) -> io::Result<Option<Project>> {
    match store.get_project(id) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        other => Ok(Some(other?).filter(Project::is_local)),
    }
}

fn load(store: &Store) -> io::Result<Vec<Ask>> {
    let file = store.dir().join(FILE);
    match read_json(&file) {
        Err(e) if e.kind() == io::ErrorKind::InvalidData => {
            // The parser's own error can quote what an agent wrote, so it isn't logged.
            eprintln!("yoke: {FILE} couldn't be read, so it was set aside as {ASIDE}");
            std::fs::rename(&file, store.dir().join(ASIDE))?;
            Ok(Vec::new())
        }
        other => Ok(other?.unwrap_or_default()),
    }
}

fn save(store: &Store, mut all: Vec<Ask>, now: u64) -> io::Result<()> {
    all.retain(|a| within(a.since, KEPT, now));
    write_json(&store.dir().join(FILE), &all)
}

/// `text` as one line without its invisible characters, which could hide or reorder words, and with
/// what the strict screen finds in it hidden. Such a character can split a key, or part it from the
/// word beside it, so the text is read as written, and without them, whole and from each of them on,
/// and what any reading finds is hidden at once: the word beside a key too, when the two read as one.
fn tidy(text: &str) -> String {
    let (mut seen, mut at, mut starts) = (String::new(), Vec::new(), vec![0]);
    for c in text.chars() {
        let from = seen.len();
        if is_invisible(c) && !c.is_whitespace() {
            at.extend(std::iter::repeat_n(from, c.len_utf8()));
            starts.push(from);
        } else {
            at.extend(from..from + c.len_utf8());
            seen.push(c);
        }
    }
    at.push(seen.len());
    let written = secrets::strict_spans(text).into_iter();
    let mut hide: Vec<_> = written.map(|r| at[r.start]..at[r.end]).collect();
    for from in starts {
        let found = secrets::strict_spans(&seen[from..]).into_iter();
        hide.extend(found.map(|r| from + r.start..from + r.end));
    }
    let shown = secrets::marked(&seen, hide);
    shown.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::site_deploy::{log_by, Named, Outcome, Who};

    const NOW: u64 = 1_800_000_000;
    /// What follows the prefix of a made-up key.
    const TAIL: &str = "4eC39HqLyjWDarjtT1zdp7dc";

    /// A Worker project `shop` on this Mac, a static one `page` and one on another Mac, `away`.
    fn setup() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        for folder in ["shop", "shop/admin", "page"] {
            std::fs::create_dir(dir.path().join(folder)).unwrap();
        }
        for folder in ["shop", "shop/admin"] {
            let config = dir.path().join(folder).join("wrangler.toml");
            std::fs::write(config, "main = \"index.js\"\n").unwrap();
        }
        let project = |id: &str, folder: &str, host: &str| {
            serde_json::json!({ "id": id, "name": id, "folder": dir.path().join(folder),
                "kitchen": { "host": host } })
        };
        let list = [
            project("shop", "shop", "local"),
            project("page", "page", "local"),
            project("away", "shop", "imac"),
        ];
        let file = dir.path().join("projects.json");
        write_json(&file, &serde_json::json!({ "projects": list })).unwrap();
        let store = Store::new(dir.path().to_owned());
        (dir, store)
    }

    fn new(project: &str, key: &str, app: Option<&str>) -> New {
        New {
            project: project.into(),
            from: "Fern".into(),
            key: key.into(),
            app: app.map(Into::into),
            service: "Stripe".into(),
            why: "Payments fail".into(),
            file: None,
        }
    }

    fn ask(store: &Store, key: &str, now: u64) -> Result<Ask, Refused> {
        add(store, new("shop", key, None), now)
    }

    fn keys(store: &Store, now: u64) -> Vec<String> {
        let current = current(store, "shop", now).unwrap();
        current.into_iter().map(|a| a.key).collect()
    }

    /// Log that product Admin, whose preview is `id`, went up or was taken down.
    pub(crate) fn admin(store: &Store, id: &str, action: &str, at: u64) {
        let (outcome, product) = match action {
            "deploy" => (
                Outcome::Deployed {
                    url: "https://admin.example".into(),
                    skipped: vec![],
                },
                Some(Named {
                    name: "Admin".into(),
                    folder: "admin".into(),
                }),
            ),
            _ => (Outcome::TakenDown, None),
        };
        let who = Who {
            product,
            ..Who::default()
        };
        log_by(store, id, action, &outcome, at as i64, &who);
    }

    #[test]
    fn three_open_asks_are_the_most_and_a_saved_one_makes_room() {
        let (_d, s) = setup();
        let first = ask(&s, "A", NOW).unwrap();
        ask(&s, "B", NOW).unwrap();
        ask(&s, "C", NOW).unwrap();
        assert!(matches!(ask(&s, "D", NOW), Err(Refused::TooManyOpen)));
        assert_eq!(keys(&s, NOW), ["A", "B", "C"]);
        assert!(settle(&s, &first.id, State::Open, State::Saved, NOW).unwrap());
        ask(&s, "D", NOW).unwrap();
    }

    #[test]
    fn ten_asks_in_a_day_are_the_most_and_a_refused_one_doesnt_count() {
        let (_d, s) = setup();
        for i in 0..10 {
            let kept = ask(&s, &format!("K{i}"), NOW + i).unwrap();
            assert!(matches!(
                ask(&s, &kept.key, NOW + i),
                Err(Refused::AlreadyAsked)
            ));
            assert!(settle(&s, &kept.id, State::Open, State::Sent, NOW + 60).unwrap());
        }
        let last = NOW + DAY - 1;
        let refused = ask(&s, "MORE", last);
        assert!(matches!(refused, Err(Refused::TooManyToday(again)) if again == NOW + DAY));
        ask(&s, "MORE", NOW + DAY).unwrap();
    }

    #[test]
    fn a_key_is_asked_for_once_until_a_deploy_sent_it() {
        let (_d, s) = setup();
        let again = || ask(&s, "A", NOW);
        let first = again().unwrap();
        assert!(matches!(again(), Err(Refused::AlreadyAsked)));
        assert!(settle(&s, &first.id, State::Open, State::Saved, NOW).unwrap());
        assert!(matches!(again(), Err(Refused::AlreadyAsked)));
        // The same name for another app is another key.
        admin(&s, "shop.ad", "deploy", NOW);
        let other = add(&s, new("shop", "A", Some("Admin")), NOW).unwrap();
        assert_eq!(other.preview, "shop.ad");
        assert!(settle(&s, &first.id, State::Saved, State::Sent, NOW).unwrap());
        assert_ne!(again().unwrap().id, first.id);
    }

    #[test]
    fn not_now_holds_for_a_day_and_through_a_restart() {
        let (d, s) = setup();
        let first = ask(&s, "A", NOW).unwrap();
        let said = NOW + 100;
        assert!(settle(&s, &first.id, State::Open, State::Declined, said).unwrap());
        let reopened = Store::new(d.path().to_owned());
        let refused = ask(&reopened, "A", said + DAY - 1);
        assert!(matches!(refused, Err(Refused::NotNow(again)) if again == said + DAY));
        ask(&reopened, "B", said).unwrap();
        ask(&reopened, "A", said + DAY).unwrap();
    }

    #[test]
    fn an_ask_ends_after_seven_days_open_and_after_seven_days_saved() {
        let (_d, s) = setup();
        let saved = ask(&s, "SAVED", NOW).unwrap();
        ask(&s, "OPEN", NOW).unwrap();
        assert!(settle(&s, &saved.id, State::Open, State::Saved, NOW + DAY).unwrap());
        assert_eq!(keys(&s, NOW + KEPT - 1), ["SAVED", "OPEN"]);
        assert_eq!(keys(&s, NOW + KEPT), ["SAVED"]);
        assert_eq!(keys(&s, NOW + DAY + KEPT - 1), ["SAVED"]);
        let ended = NOW + DAY + KEPT;
        assert!(keys(&s, ended).is_empty());
        assert!(!settle(&s, &saved.id, State::Saved, State::Sent, ended).unwrap());
        ask(&s, "SAVED", ended).unwrap();
        assert_eq!(load(&s).unwrap().len(), 1, "ended asks aren't kept longer");
    }

    #[test]
    fn a_product_taken_down_or_a_project_moved_away_ends_its_asks() {
        let (d, s) = setup();
        admin(&s, "shop.ad", "deploy", NOW);
        add(&s, new("shop", "A", Some("Admin")), NOW + 1).unwrap();
        ask(&s, "B", NOW + 1).unwrap();
        // The clock was set back since.
        admin(&s, "shop.ad", "take_down", NOW - DAY);
        assert_eq!(keys(&s, NOW + 2), ["B"]);
        // Putting it back up doesn't bring the ask back.
        admin(&s, "shop.ad", "deploy", NOW + 3);
        assert_eq!(keys(&s, NOW + 3), ["B"]);
        add(&s, new("shop", "A", Some("Admin")), NOW + 4).unwrap();
        assert_eq!(keys(&s, NOW + 4), ["B", "A"]);
        let file = d.path().join("projects.json");
        let list = std::fs::read_to_string(&file).unwrap();
        std::fs::write(&file, list.replace("\"local\"", "\"imac\"")).unwrap();
        assert!(keys(&s, NOW + 4).is_empty());
    }

    #[test]
    fn an_ask_that_moved_on_isnt_settled_again() {
        let (d, s) = setup();
        let one = ask(&s, "A", NOW).unwrap();
        assert!(settle(&s, &one.id, State::Open, State::Declined, NOW).unwrap());
        let before = std::fs::read(d.path().join(FILE)).unwrap();
        assert!(!settle(&s, &one.id, State::Open, State::Saved, NOW + 1).unwrap());
        assert!(!settle(&s, "gone", State::Open, State::Saved, NOW + 1).unwrap());
        assert_eq!(std::fs::read(d.path().join(FILE)).unwrap(), before);
        // Not now, pressed as the key was saved, doesn't take the save back.
        let two = ask(&s, "B", NOW).unwrap();
        assert!(settle(&s, &two.id, State::Open, State::Saved, NOW).unwrap());
        assert!(!settle(&s, &two.id, State::Open, State::Declined, NOW).unwrap());
        assert_eq!(current(&s, "shop", NOW).unwrap()[0].state, State::Saved);
    }

    #[test]
    fn an_ask_is_refused_by_its_form_and_its_app() {
        let (d, s) = setup();
        let add = |new| add(&s, new, NOW);
        for key in [
            "MY-KEY",
            &format!("sk_live_{TAIL}"),
            &format!("ghp_{TAIL}"),
            &format!("AKIA{}", TAIL[..16].to_uppercase()),
            "a3f786850e387550fdab836ed7e6dc88",
            "b4Rk9TqZ2wLmX7vNcP3sYhG8jD5fKa1eU6oVi0Bz",
            "b4Rk9TqZ2wLmX7vNcP3sYhG8",
            &["re_", "8KjF2mPq_4vN7xWc9TbR3yHsL6dZg1Qae"].concat(),
            &["sb_secret_", "N7kPq2VxTb9LmR4wYc8HsZ_d3Fg6JtA"].concat(),
        ] {
            let refused = ask(&s, key, NOW).unwrap_err();
            assert!(matches!(refused, Refused::Form), "{key}");
            assert!(!format!("{refused:?}").contains(key));
        }
        let from = New {
            from: "F".repeat(41),
            ..new("shop", "A", None)
        };
        assert!(matches!(add(from), Err(Refused::Form)));
        for (service, why) in [(41, 200), (40, 201)] {
            let long = New {
                service: "s".repeat(service),
                why: "é".repeat(why),
                ..new("shop", "A", None)
            };
            assert!(matches!(add(long), Err(Refused::Form)));
        }
        for project in ["away", "gone"] {
            assert!(matches!(
                add(new(project, "A", None)),
                Err(Refused::NotHere)
            ));
        }
        assert!(matches!(
            add(new("page", "A", None)),
            Err(Refused::NoWorker)
        ));
        let admin_key = || new("shop", "A", Some("Admin"));
        assert!(matches!(add(admin_key()), Err(Refused::NoSuchApp)));
        assert!(!d.path().join(FILE).exists());
        admin(&s, "shop.ad", "deploy", NOW);
        for key in [
            "NEXT_PUBLIC_GOOGLE_MAPS_JAVASCRIPT_API_KEY",
            "GOOGLE_ASIA_NORTHEAST1_API_KEY",
        ] {
            add(new("shop", key, None)).unwrap();
        }
        let longest = New {
            service: "s".repeat(40),
            why: "é".repeat(200),
            ..admin_key()
        };
        add(longest).unwrap();
    }

    #[test]
    fn what_an_agent_wrote_becomes_one_line_with_no_key_or_hidden_character() {
        let key = format!("sk_live_{TAIL}");
        let hex = "3f786850e387550fdab836ed7e6dc881de23001b";
        let split = key.replace("live", "li\u{200B}ve");
        for text in [
            format!("Use {key} now"),
            format!("Use {split} now"),
            format!("Use\u{202E}{split} now"),
            format!("Use\u{E000}{key} now"),
            format!("Use {hex}\u{200B}is now"),
        ] {
            let shown = tidy(&text);
            let hidden = !shown.contains("4eC39Hq") && !shown.contains("3f7868");
            assert!(hidden, "{text:?} became {shown:?}");
            assert!(shown.ends_with(" now"), "{text:?} became {shown:?}");
        }
        for short in ["sk_live_4eC39HqLyj", "rk_live_\u{200B}4eC39HqLyj"] {
            let shown = tidy(&format!("It says \u{202E}{short} expired"));
            assert_eq!(shown, format!("It says {} expired", secrets::MARKER));
        }
        let words = "Payments fail: sk_live_ keys expired, see npm_package_version";
        assert_eq!(tidy(words), words);
        assert_eq!(
            tidy(" Pay\u{202E}ments\r\n fail:\u{7} é "),
            "Payments fail: é"
        );
        let (_d, s) = setup();
        let kept = New {
            service: "Str\u{202E}ipe".into(),
            why: key,
            ..new("shop", "A", None)
        };
        let kept = add(&s, kept, NOW).unwrap();
        assert_eq!(kept.service, "Stripe");
        assert_eq!(kept.why, secrets::MARKER);
    }

    #[test]
    fn a_hidden_character_anywhere_in_a_key_leaves_nothing_of_it() {
        for key in [
            &format!("sk_live_{TAIL}"),
            &format!("ghp_{TAIL}Q2wE5rTy"),
            &format!("sk-ant-api03-{TAIL}"),
            &format!("AKIA{}", TAIL[..16].to_uppercase()),
            "3f786850e387550fdab836ed7e6dc881de23001b",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiI0MiJ9.c2lnbmF0dXJl",
        ] {
            for hidden in "\u{200B}\u{AD}\u{2060}\u{FEFF}\u{7}\u{202E}\u{E000}\u{34F}\u{FE0F}\u{3164}\u{2800}\u{E0100}".chars() {
                for at in 0..=key.len() {
                    let (a, b) = key.split_at(at);
                    let shown = tidy(&format!("It says {a}{hidden}{b} expired"));
                    assert_eq!(shown, "It says [REDACTED SECRET] expired", "{hidden:?} at {at}");
                    // Beside words that one of them parts from the key too.
                    let shown = tidy(&format!("Use{hidden}{a}{hidden}{b}{hidden}is it"));
                    let left = (0..key.len() - 3).filter(|i| shown.contains(&key[*i..i + 4]));
                    assert_eq!(left.count(), 0, "{hidden:?} at {at}: {shown}");
                }
            }
            // A terminal's code, whose letter is left once its escape is gone.
            let (a, b) = key.split_at(key.len() / 2);
            let shown = tidy(&format!("It says {a}\u{1B}[K{b} expired"));
            assert_eq!(shown, "It says [REDACTED SECRET] expired");
        }
    }

    #[test]
    fn a_damaged_file_is_set_aside_and_goes_when_a_project_is_forgotten() {
        let (d, s) = setup();
        let (file, aside) = (d.path().join(FILE), d.path().join(ASIDE));
        std::fs::write(&file, "[{\"id\": \"torn").unwrap();
        assert!(keys(&s, NOW).is_empty());
        assert_eq!(std::fs::read(&aside).unwrap(), b"[{\"id\": \"torn");
        ask(&s, "A", NOW).unwrap();
        assert_eq!(keys(&s, NOW), ["A"]);
        std::fs::write(d.path().join("page/wrangler.toml"), "main = \"a.js\"").unwrap();
        add(&s, new("page", "KEPT", None), NOW).unwrap();
        s.remove_project("shop").unwrap();
        assert!(!aside.exists());
        let left = load(&s).unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].key, "KEPT");
        // An ask that was on its way when the project went leaves nothing behind.
        assert!(matches!(ask(&s, "A", NOW), Err(Refused::NotHere)));
    }
}
