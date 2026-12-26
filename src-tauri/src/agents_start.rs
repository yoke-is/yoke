//! Start agents: brings a project's stopped kitchen back with the same agents, one attempt at a
//! time. It only ever runs `kitchen resume-only`, which brings the saved agents back with their own
//! conversations or changes nothing, and never `open`, `close` or a fresh conversation.
//!
//! The kitchen is the one Yoke recorded for the project. Its Mac's `kitchen ls` has to show the
//! same id and folder, or nothing is started.
//!
//! Kitchen's own lock, on the Mac that runs the kitchen, is what keeps two starts apart. Here,
//! presses in one Yoke share one attempt and its answer. A start from anywhere else, such as
//! another copy of Yoke or another Mac, gets `Busy`, with the attempt to follow (`progress`).
//!
//! When the connection to another Mac drops partway, nobody here knows how the attempt ended. The
//! next press asks that Mac first, with commands that start nothing, and tries again only once
//! that attempt is over.
//!
//! Agents that come back are handed no waiting work until `kitchen start-delivery` names their
//! attempt. This module doesn't send that.

use crate::bridge::{BridgeError, KitchenBridge, KitchenInfo, CALL_TIMEOUT};
use crate::stop::{Outcome, Stop};
use crate::store::{KitchenRef, Project};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// How long Yoke waits for the answer: the 60 seconds the lead has to check in, with room for the
/// checks before it and a slow connection.
const START_TIMEOUT: Duration = Duration::from_secs(120);

/// How long an attempt whose answer was lost can hold back another. Kitchen gives up on one well
/// before this, so a supervisor that still runs without its lead isn't starting it any more.
const LOST_FOR: Duration = Duration::from_secs(300);

/// The Kitchen command this needs, as `kitchen ls` lists it. A build without it isn't asked: it
/// could only offer `open --resume`, which can replace the lead.
const RESUME_ONLY: &str = "resume-only";

/// How a press ended.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Started {
    /// The lead is up with its conversation. Waiting work goes out once `attempt` is released;
    /// none means nothing waits for a release.
    Up { attempt: Option<String> },
    /// Someone else is starting them, or is using the kitchen.
    Busy { attempt: Option<String> },
    /// Kitchen wouldn't, for the reason `code` names, and left the saved agents as they were.
    Refused { code: String, text: String },
    /// What Yoke recorded and what that Mac runs disagree, so nothing was started.
    Mismatch { problem: String },
    /// That Mac's Kitchen has no `resume-only`.
    Unsupported,
    /// Everything is stopped, or Stop suspended these agents: only Resume brings them back.
    Stopped,
    /// That Mac didn't answer, and nothing was started.
    Unreachable { problem: String },
    /// The connection dropped after the start was asked for: it may have gone through.
    Unknown { problem: String },
    /// Any other failure.
    Failed { problem: String },
}

/// Where the last attempt on a kitchen stands, read without changing anything.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Progress {
    Up {
        attempt: Option<String>,
    },
    Starting,
    /// The kitchen isn't running, so no attempt is under way.
    Ended,
}

/// A project's kitchen in this app folder, as Yoke recorded it: (app folder, host, name).
type Key = (PathBuf, String, String);

/// The attempt under way for each kitchen. Whoever comes first runs it; the rest wait for its
/// answer.
static UNDER_WAY: Mutex<Option<HashMap<Key, Arc<OnceLock<Started>>>>> = Mutex::new(None);

/// When the answer of a kitchen's last attempt was lost.
static LOST: Mutex<Option<HashMap<Key, Instant>>> = Mutex::new(None);

fn key(b: &KitchenBridge, k: &KitchenRef) -> Key {
    (
        b.store().dir().to_path_buf(),
        k.host.clone(),
        k.name.clone(),
    )
}

/// Start project `id`'s agents, or join the start already under way in this Yoke. Blocks until it
/// is over, up to a few minutes.
pub fn start(b: &KitchenBridge, stop: &Arc<Stop>, id: &str) -> Started {
    let project = match b.store().get_project(id) {
        Ok(project) => project,
        Err(e) => {
            return Started::Failed {
                problem: e.to_string(),
            }
        }
    };
    let key = key(b, &project.kitchen);
    let slot = {
        let mut under_way = UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            under_way
                .get_or_insert_with(HashMap::new)
                .entry(key.clone())
                .or_default(),
        )
    };
    let started = slot
        .get_or_init(|| {
            let started = run(b, stop, &project, &key);
            eprintln!(
                "yoke: starting the agents of kitchen {} on {}: {started:?}",
                project.kitchen.name, project.kitchen.host
            );
            started
        })
        .clone();
    let mut under_way = UNDER_WAY.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(all) = under_way.as_mut() {
        // Only this attempt: a later press may have begun another.
        if all.get(&key).is_some_and(|now| Arc::ptr_eq(now, &slot)) {
            all.remove(&key);
        }
    }
    started
}

/// Where the last attempt on project `id`'s kitchen stands. Starts nothing.
pub fn progress(b: &KitchenBridge, id: &str) -> Result<Progress, Started> {
    let project = b.store().get_project(id).map_err(|e| Started::Failed {
        problem: e.to_string(),
    })?;
    let target = find(b, &project)?;
    ask(b, &project.kitchen.host, &target.kitchen).map_err(unanswered)
}

fn run(b: &KitchenBridge, stop: &Arc<Stop>, project: &Project, key: &Key) -> Started {
    let k = &project.kitchen;
    let unstopped = stop.unstopped_since();
    if stop.is_stopped() || stop.suspended(k) {
        return Started::Stopped;
    }
    let lost = lost_since(key);
    let unknown = |started| match started {
        // An earlier attempt may still be going through there.
        Started::Unreachable { problem } if lost.is_some() => Started::Unknown { problem },
        other => other,
    };
    let target = match find(b, project) {
        Ok(target) => target,
        Err(why) => return unknown(why),
    };
    if !target.can_resume {
        return Started::Unsupported;
    }
    if let Some(since) = lost {
        match ask(b, &k.host, &target.kitchen) {
            Err(e) => return unknown(unanswered(e)),
            Ok(Progress::Starting) if since.elapsed() < LOST_FOR => {
                return Started::Busy { attempt: None }
            }
            Ok(Progress::Up { attempt }) => {
                return ended(stop, k, &target.kitchen.id, key, Started::Up { attempt });
            }
            Ok(Progress::Starting | Progress::Ended) => set_lost(key, false),
        }
    }
    // A Stop pressed during those reads, one already resumed included, takes this press back.
    if !unstopped() {
        return Started::Stopped;
    }
    let started = resume_only(b, &k.host, &target.kitchen.id);
    ended(stop, k, &target.kitchen.id, key, started)
}

/// How a press ends once its attempt has: a Stop pressed during the start found these agents down
/// and left them, so they are suspended now. Holding Stop's turn through the start would have made
/// Stop wait that long.
fn ended(stop: &Stop, k: &KitchenRef, id: &str, key: &Key, started: Started) -> Started {
    let unknown = matches!(started, Started::Unknown { .. });
    set_lost(key, unknown);
    if !unknown && !matches!(started, Started::Up { .. }) {
        return started;
    }
    match stop.suspend_started(k, id) {
        None => started,
        Some(Outcome::Suspended) => Started::Stopped,
        // Stop shows it as not stopped, and its Retry asks again.
        Some(_) => Started::Failed {
            problem: "Everything was stopped while these agents started, and their Mac hasn't confirmed that they stopped.".into(),
        },
    }
}

fn lost_since(key: &Key) -> Option<Instant> {
    let lost = LOST.lock().unwrap_or_else(|e| e.into_inner());
    lost.as_ref()?.get(key).copied()
}

fn set_lost(key: &Key, is: bool) {
    let mut lost = LOST.lock().unwrap_or_else(|e| e.into_inner());
    let lost = lost.get_or_insert_with(HashMap::new);
    if is {
        lost.insert(key.clone(), Instant::now());
    } else {
        lost.remove(key);
    }
}

/// A read that failed, which started nothing.
fn unanswered(e: BridgeError) -> Started {
    let problem = e.to_string();
    match e {
        BridgeError::Unreachable(_) | BridgeError::Timeout(_) => Started::Unreachable { problem },
        _ => Started::Failed { problem },
    }
}

struct Target {
    kitchen: KitchenInfo,
    /// That Mac's Kitchen has `resume-only`.
    can_resume: bool,
}

/// The kitchen Yoke recorded for `project`, as its Mac lists it now.
fn find(b: &KitchenBridge, project: &Project) -> Result<Target, Started> {
    #[derive(Deserialize)]
    struct Ls {
        kitchens: Vec<KitchenInfo>,
        #[serde(default)]
        operations: Vec<String>,
    }
    let k = &project.kitchen;
    if k.name.is_empty() || project.folder.is_empty() {
        return Err(Started::Mismatch {
            problem: "Yoke has no agents recorded for this project.".into(),
        });
    }
    let printed = b.kitchen_call(&k.host, "", &["ls"]).map_err(unanswered)?;
    let listed: Ls = serde_json::from_str(&printed).map_err(|e| Started::Failed {
        problem: format!("kitchen ls: {e}"),
    })?;
    let id = crate::kitchen_revive::last_id(b.store().dir(), k);
    let kitchen = choose(listed.kitchens, project, id.as_deref())
        .map_err(|problem| Started::Mismatch { problem })?;
    Ok(Target {
        kitchen,
        can_resume: listed.operations.iter().any(|o| o == RESUME_ONLY),
    })
}

/// The one listed kitchen with the project's recorded id and its folder. With no id saved, only a
/// project that names its kitchen by the id has one: another kitchen can take a name and a folder.
/// Anything else is an answer in words.
fn choose(
    listed: Vec<KitchenInfo>,
    project: &Project,
    id: Option<&str>,
) -> Result<KitchenInfo, String> {
    let name = &project.kitchen.name;
    if id.is_none() && !listed.iter().any(|k| k.id == *name) {
        return Err("Yoke hasn't saved which agents are this project's, so it can't tell whether the ones on that Mac are.".into());
    }
    let id = id.unwrap_or(name);
    let named: Vec<_> = listed.into_iter().filter(|k| k.id == id).collect();
    if named.is_empty() {
        return Err("The agents Yoke recorded for this project aren't on that Mac.".into());
    }
    let mut here = named.into_iter().filter(|k| {
        k.cwd
            .as_deref()
            .is_some_and(|cwd| same_folder(project, cwd))
    });
    match (here.next(), here.next()) {
        (Some(kitchen), None) => Ok(kitchen),
        (None, _) => {
            Err("The agents Yoke recorded for this project work in another folder.".into())
        }
        (Some(_), Some(_)) => {
            Err("That Mac has more than one set of agents for this project.".into())
        }
    }
}

fn same_folder(project: &Project, cwd: &str) -> bool {
    if project.is_local() {
        let real = |p: &str| std::fs::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p));
        real(cwd) == real(&project.folder)
    } else {
        Path::new(cwd) == Path::new(&project.folder)
    }
}

/// How `kitchen`, as just listed, stands. Asks its supervisor only when one runs.
fn ask(b: &KitchenBridge, host: &str, kitchen: &KitchenInfo) -> crate::bridge::Result<Progress> {
    if !kitchen.running {
        return Ok(Progress::Ended);
    }
    let args = ["status", "--kitchen-id", &kitchen.id, "--full"];
    match b.kitchen_call_within(host, "", &args, CALL_TIMEOUT) {
        Ok(status) => Ok(standing(&status)),
        // It ended since it was listed.
        Err(e) if crate::kitchen_revive::not_open(&e).is_some() => Ok(Progress::Ended),
        Err(e) => Err(e),
    }
}

/// Whether the lead in a `kitchen status --full` is up. While an attempt runs, Kitchen shows the
/// saved lead, whose process is gone.
fn standing(status: &str) -> Progress {
    let status: serde_json::Value = serde_json::from_str(status).unwrap_or_default();
    let up = status["agents"].as_array().is_some_and(|agents| {
        agents.iter().any(|a| {
            a["agent"]["name"] == "sous" && a["agent"]["ready"] == true && a["alive"] == true
        })
    });
    if up {
        Progress::Up {
            attempt: text(&status["delivery"]["awaiting_release"]),
        }
    } else {
        Progress::Starting
    }
}

fn text(v: &serde_json::Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn resume_only(b: &KitchenBridge, host: &str, id: &str) -> Started {
    let args = [RESUME_ONLY, "--kitchen-id", id];
    match b.kitchen_call_within(host, "", &args, START_TIMEOUT) {
        Ok(answer) => read_answer(&answer),
        Err(e) => {
            let problem = e.to_string();
            let unconfirmed = match &e {
                BridgeError::Unreachable(_) | BridgeError::Timeout(_) => true,
                BridgeError::Failed(m) => m.contains(crate::bridge::MAY_STILL_FINISH),
                _ => false,
            };
            if unconfirmed {
                Started::Unknown { problem }
            } else {
                Started::Failed { problem }
            }
        }
    }
}

/// `kitchen resume-only`'s answer, by its code and never by its wording.
fn read_answer(answer: &str) -> Started {
    let v: serde_json::Value = serde_json::from_str(answer).unwrap_or_default();
    let attempt = text(&v["attempt"]);
    match v["code"].as_str() {
        Some("resumed" | "already_running") => Started::Up { attempt },
        Some("starting" | "busy") => Started::Busy { attempt },
        Some(code) => Started::Refused {
            code: code.into(),
            text: text(&v["text"]).unwrap_or_default(),
        },
        // It ran, and didn't say how it ended.
        None => Started::Unknown {
            problem: "Kitchen's answer couldn't be read.".into(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    /// A fake Kitchen with one stopped kitchen, `chef` (id i1). As the real one does, it lets one
    /// `resume-only` at a time start a lead, and tells the others which attempt is under way. Files
    /// in its folder steer it: `block` keeps a start from ending, `fails` makes it roll back,
    /// `old-kitchen` takes `resume-only` away, `namesake` lists another running `chef` (id i2, in
    /// /work/other) first, and `up` is a lead that is up.
    const KITCHEN: &str = r#"  ls)
    root=$(dirname "$0"); running=false
    if [ -e "$root/slow-ls" ] && [ ! -e "$root/listing" ]; then : > "$root/listing"; while [ -e "$root/slow-ls" ]; do sleep 0.05; done; fi
    { [ -e "$root/up" ] || [ -d "$root/lock" ]; } && running=true
    ops='"open","resume-only"'; [ -e "$root/old-kitchen" ] && ops='"open"'
    other=; [ -e "$root/namesake" ] && other='{"id":"i2","name":"chef","cwd":"/work/other","running":true},'
    echo "{\"kitchens\":[$other{\"id\":\"i1\",\"name\":\"chef\",\"cwd\":\"/work/chef\",\"running\":$running}],\"operations\":[$ops]}"; exit 0 ;;
  status)
    root=$(dirname "$0"); alive=false; waits=null
    if [ -e "$root/up" ]; then alive=true; waits='"a1"'
    elif [ ! -d "$root/lock" ]; then echo "ERR_KITCHEN supervisor unavailable: kitchen chef is not open; run kitchen open --resume in /work/chef" >&2; exit 1; fi
    echo "{\"agents\":[{\"agent\":{\"name\":\"sous\",\"ready\":true},\"alive\":$alive}],\"delivery\":{\"awaiting_release\":$waits}}"; exit 0 ;;
  resume-only)
    root=$(dirname "$0")
    if ! mkdir "$root/lock" 2>/dev/null; then echo '{"code":"starting","text":"t","attempt":"a1"}'; exit 0; fi
    if [ -e "$root/up" ]; then rmdir "$root/lock"; echo '{"code":"already_running","text":"t","attempt":"a1"}'; exit 0; fi
    echo lead >> "$root/leads"
    while [ -e "$root/block" ]; do sleep 0.05; done
    if [ -e "$root/fails" ]; then rmdir "$root/lock"; echo '{"code":"start_timed_out","text":"No check-in."}'; exit 0; fi
    : > "$root/up"; rmdir "$root/lock"
    echo '{"code":"resumed","text":"t","attempt":"a1"}'; exit 0 ;;
  suspend)
    root=$(dirname "$0"); echo "$*" >> "$root/suspends"
    case "$*" in *i1*) rm -f "$root/up" ;; esac; exit 0 ;;"#;
    // `slow-ls` keeps the first listing from ending; `listing` says it has begun.

    /// ssh that loses the connection once a start sent while `cut` exists is under way there (the
    /// start goes on; `cut-late` delays the loss), and reaches nothing while `offline` exists.
    const SSH: &str = r#"#!/bin/sh
root=$(dirname "$0")
if [ -e "$root/offline" ]; then echo "ssh: connect to host box: timed out" >&2; exit 255; fi
[ -e "$root/cut" ] || exec "$root/ssh-real" "$@"
script=$(mktemp "$root/script.XXXXXX"); cat > "$script"
grep -q resume-only "$script" || exec "$root/ssh-real" "$@" < "$script"
rm "$root/cut"
"$root/ssh-real" "$@" < "$script" >/dev/null 2>&1 &
while [ ! -e "$root/leads" ] || [ -e "$root/cut-late" ]; do sleep 0.05; done
echo "Connection to box closed by remote host." >&2; exit 255
"#;

    struct Fake {
        dir: tempfile::TempDir,
        b: Arc<KitchenBridge>,
        /// A second copy of Yoke.
        other: KitchenBridge,
        /// Finds and suspends kitchens through `b`, as the app's does.
        stop: Arc<Stop>,
        id: String,
    }

    impl Fake {
        /// A project Yoke has seen running as kitchen i1.
        fn on(host: &str) -> Fake {
            let f = Fake::never_seen(host);
            let k = f.b.store().get_project(&f.id).unwrap().kitchen;
            crate::kitchen_revive::seen_running(&f.b, &k, "i1");
            f
        }
        fn never_seen(host: &str) -> Fake {
            let rig = Rig::new();
            rig.kitchen_cases(KITCHEN);
            let d = rig.dir.path();
            fs::rename(d.join("ssh"), d.join("ssh-real")).unwrap();
            // Not a Mac, so a start needs no desktop session here (bridge.rs tests that part).
            for (name, body) in [("ssh", SSH), ("uname", "#!/bin/sh\necho Linux\n")] {
                fs::write(d.join(name), body).unwrap();
                fs::set_permissions(d.join(name), fs::Permissions::from_mode(0o755)).unwrap();
            }
            let id = rig.project(host, "chef", "/work/chef").id;
            let stop = Arc::new(Stop::load(&d.join("stop")));
            let other = rig.another_yoke();
            let Rig { dir, bridge } = rig;
            let b = Arc::new(bridge);
            stop.set_kitchens(Arc::clone(&b) as Arc<dyn crate::stop::Kitchens>);
            Fake {
                dir,
                b,
                other,
                stop,
                id,
            }
        }
        fn set(&self, file: &str) {
            fs::write(self.dir.path().join(file), "").unwrap();
        }
        fn unset(&self, file: &str) {
            fs::remove_file(self.dir.path().join(file)).unwrap();
        }
        fn has(&self, file: &str) -> bool {
            self.dir.path().join(file).exists()
        }
        fn press(&self) -> Started {
            start(&self.b, &self.stop, &self.id)
        }
        fn asked(&self, command: &str) -> usize {
            fs::read_to_string(self.dir.path().join("kitchen.log"))
                .unwrap_or_default()
                .split('\x1e')
                .filter(|call| call.split('\0').next() == Some(command))
                .count()
        }
        /// Lead processes started so far.
        fn leads(&self) -> usize {
            fs::read_to_string(self.dir.path().join("leads"))
                .unwrap_or_default()
                .lines()
                .count()
        }
    }

    fn until(what: &str, f: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(20);
        while !f() {
            assert!(Instant::now() < end, "timed out waiting until {what}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn up() -> Started {
        Started::Up {
            attempt: Some("a1".into()),
        }
    }

    #[test]
    fn ten_presses_at_once_start_one_lead_and_all_get_its_answer() {
        for host in ["local", "box"] {
            let f = Fake::on(host);
            f.set("block");
            let answers: Vec<Started> = std::thread::scope(|s| {
                let presses: Vec<_> = (0..10).map(|_| s.spawn(|| f.press())).collect();
                until("a lead starts", || f.leads() > 0);
                let key = key(
                    &f.b,
                    &KitchenRef {
                        host: host.into(),
                        name: "chef".into(),
                    },
                );
                until("all ten have joined", || {
                    let under_way = UNDER_WAY.lock().unwrap();
                    // The map's own, and one for each press.
                    under_way.as_ref().unwrap().get(&key).map(Arc::strong_count) == Some(11)
                });
                // A second copy of Yoke isn't part of that, and is told which attempt to follow.
                let project = f
                    .other
                    .store()
                    .add_project(
                        "P",
                        "/work/chef",
                        KitchenRef {
                            host: host.into(),
                            name: "chef".into(),
                        },
                    )
                    .unwrap();
                crate::kitchen_revive::seen_running(&f.other, &project.kitchen, "i1");
                assert_eq!(
                    start(&f.other, &f.stop, &project.id),
                    Started::Busy {
                        attempt: Some("a1".into())
                    }
                );
                assert_eq!(progress(&f.other, &project.id), Ok(Progress::Starting));
                f.unset("block");
                presses.into_iter().map(|p| p.join().unwrap()).collect()
            });
            assert_eq!(answers, vec![up(); 10], "{host}");
            assert_eq!(f.leads(), 1, "{host}");
            assert_eq!(f.asked("resume-only"), 2, "{host}: one for each Yoke");
            assert_eq!(f.press(), up());
            assert_eq!(f.leads(), 1, "{host}: they already run");
            assert_eq!(f.asked("open"), 0);
        }
    }

    #[test]
    fn a_lost_connection_asks_about_the_attempt_before_another_try() {
        let f = Fake::on("box");
        f.set("block");
        f.set("cut");
        assert!(matches!(f.press(), Started::Unknown { .. }));
        // Still out of reach, it isn't known yet, and nothing more is sent.
        f.set("offline");
        assert!(matches!(f.press(), Started::Unknown { .. }));
        f.unset("offline");
        assert_eq!(f.press(), Started::Busy { attempt: None });
        assert_eq!(f.asked("resume-only"), 1);
        f.unset("block");
        until("it came back", || f.has("up"));
        assert_eq!(f.press(), up());
        assert_eq!(f.asked("resume-only"), 1, "it was only asked about");
        assert_eq!(f.leads(), 1);
    }

    #[test]
    fn a_lost_attempt_that_is_over_allows_another() {
        let f = Fake::on("box");
        f.set("block");
        f.set("cut");
        f.set("fails");
        assert!(matches!(f.press(), Started::Unknown { .. }));
        f.unset("block");
        until("it rolled back", || !f.has("lock"));
        assert_eq!(progress(&f.b, &f.id), Ok(Progress::Ended));
        f.unset("fails");
        assert_eq!(f.press(), up());
        assert_eq!(f.asked("resume-only"), 2);
    }

    #[test]
    fn a_mac_that_never_answered_was_sent_nothing() {
        let f = Fake::on("box");
        f.set("offline");
        assert!(matches!(f.press(), Started::Unreachable { .. }));
        f.unset("offline");
        assert_eq!(f.press(), up());
    }

    #[test]
    fn only_the_recorded_kitchen_in_the_recorded_folder_is_started() {
        let f = Fake::on("local");
        let store = f.b.store();
        store
            .modify_project(&f.id, |p| p.folder = "/work/other".into())
            .unwrap();
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        store
            .modify_project(&f.id, |p| p.folder = "/work/chef".into())
            .unwrap();
        // Yoke saw this project run as another kitchen, which now has its name.
        let k = store.get_project(&f.id).unwrap().kitchen;
        crate::kitchen_revive::seen_running(&f.b, &k, "i9");
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        // It still knows once that kitchen is down, by its own suspend or by a failed read.
        f.b.suspend_kitchen("local", "i9").unwrap();
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        crate::kitchen_revive::seen_running(&f.b, &k, "i9");
        let project = store.get_project(&f.id).unwrap();
        assert!(crate::kitchen_revive::status(&f.b, &f.stop, &project).is_err());
        assert!(matches!(f.press(), Started::Mismatch { .. }));
        assert_eq!(f.asked("resume-only"), 0);
        crate::kitchen_revive::seen_running(&f.b, &k, "i1");
        assert_eq!(f.press(), up());
    }

    #[test]
    fn without_a_recorded_id_a_matching_name_and_folder_start_nothing() {
        for unreadable in [false, true] {
            let f = Fake::never_seen("local");
            let store = f.b.store();
            if unreadable {
                fs::create_dir_all(store.dir()).unwrap();
                fs::write(store.dir().join("kitchen-ids.json"), "{").unwrap();
            }
            assert!(matches!(f.press(), Started::Mismatch { .. }));
            assert_eq!(f.asked("resume-only"), 0);
            // A project can name its kitchen by the id itself.
            store
                .modify_project(&f.id, |p| p.kitchen.name = "i1".into())
                .unwrap();
            assert_eq!(f.press(), up());
        }
    }

    #[test]
    fn an_id_seen_before_ids_were_kept_apart_counts() {
        for (id, starts) in [("i1", true), ("i9", false)] {
            let f = Fake::never_seen("local");
            let dir = f.b.store().dir();
            fs::create_dir_all(dir).unwrap();
            let seen = format!(
                r#"[{{"host":"local","name":"chef","id":"{id}","boot":null,"phase":"running"}}]"#
            );
            fs::write(dir.join("kitchens-seen.json"), seen).unwrap();
            assert_eq!(f.press() == up(), starts, "{id}");
        }
    }

    #[test]
    fn a_late_stop_suspends_the_kitchen_that_was_started_not_its_namesake() {
        let f = Fake::on("box");
        f.set("block");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            until("a lead starts", || f.leads() > 0);
            f.set("offline");
            f.stop.stop("button");
            until("Stop's pass ends", || f.stop.state().settled);
            f.unset("offline");
            f.set("namesake");
            f.unset("block");
            assert_eq!(press.join().unwrap(), Started::Stopped);
        });
        assert!(!f.has("up"));
        let suspends = fs::read_to_string(f.dir.path().join("suspends")).unwrap();
        assert!(!suspends.contains("i2"), "{suspends}");
    }

    #[test]
    fn a_name_two_kitchens_share_goes_by_the_recorded_id() {
        let f = Fake::on("local");
        let project = f.b.store().get_project(&f.id).unwrap();
        let kitchen = |id: &str, cwd: &str| KitchenInfo {
            id: id.into(),
            name: "chef".into(),
            cwd: Some(cwd.into()),
            running: false,
        };
        let (here, there) = (kitchen("i1", "/work/chef"), kitchen("i2", "/work/other"));
        let chosen = choose(vec![there.clone(), here.clone()], &project, Some("i1"));
        assert_eq!(chosen.unwrap().id, "i1");
        assert!(choose(vec![here.clone()], &project, None).is_err());
        assert!(choose(vec![here], &project, Some("i2")).is_err());
        assert!(choose(vec![there], &project, Some("i2")).is_err());
    }

    #[test]
    fn a_kitchen_without_resume_only_is_never_opened_another_way() {
        let f = Fake::on("local");
        f.set("old-kitchen");
        assert_eq!(f.press(), Started::Unsupported);
        assert_eq!(f.asked("resume-only") + f.asked("open"), 0);
    }

    #[test]
    fn a_stop_pressed_during_the_start_ends_with_those_agents_suspended() {
        let f = Fake::on("local");
        f.set("block");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            until("a lead starts", || f.leads() > 0);
            f.stop.stop("button");
            until("Stop's pass ends", || f.stop.state().settled);
            f.unset("block");
            assert_eq!(press.join().unwrap(), Started::Stopped);
        });
        assert_eq!(f.asked("suspend"), 2, "by Stop's pass, and once it came up");
        assert!(!f.has("up"));
        assert_eq!(f.press(), Started::Stopped);
        assert_eq!(f.leads(), 1);
    }

    #[test]
    fn a_stop_pressed_during_the_checks_starts_nothing_even_once_resumed() {
        for resumed in [false, true] {
            let f = Fake::on("local");
            f.set("slow-ls");
            std::thread::scope(|s| {
                let press = s.spawn(|| f.press());
                until("the listing begins", || f.has("listing"));
                f.stop.stop("button");
                until("Stop settles", || f.stop.state().settled);
                if resumed {
                    f.stop.resume(&[]).unwrap();
                }
                f.unset("slow-ls");
                assert_eq!(press.join().unwrap(), Started::Stopped);
            });
            assert_eq!(f.asked("resume-only"), 0);
        }
    }

    #[test]
    fn a_start_whose_answer_was_lost_is_suspended_after_a_stop_too() {
        let f = Fake::on("box");
        f.set("block");
        f.set("cut");
        f.set("cut-late");
        std::thread::scope(|s| {
            let press = s.spawn(|| f.press());
            until("a lead starts", || f.leads() > 0);
            f.stop.stop("button");
            until("Stop's pass ends", || f.stop.state().settled);
            f.unset("block");
            until("it came up", || f.has("up"));
            f.set("offline");
            f.unset("cut-late");
            assert!(matches!(press.join().unwrap(), Started::Failed { .. }));
        });
        // Its Mac couldn't be asked, so Stop doesn't call it stopped, and Retry asks again.
        let left = || f.stop.state().kitchens[0].result;
        assert_eq!(left(), Outcome::Unreachable);
        f.unset("offline");
        f.stop.stop("button");
        until("Retry's pass ends", || f.stop.state().settled);
        assert_eq!(left(), Outcome::Suspended);
        assert!(
            f.stop.state().kitchens[0].reopens(),
            "Resume brings it back"
        );
        assert!(!f.has("up"));
    }

    #[test]
    fn resume_brings_back_agents_that_came_up_after_stop_found_them_down() {
        let f = Fake::on("local");
        let k = f.b.store().get_project(&f.id).unwrap().kitchen;
        assert_eq!(f.stop.suspend_started(&k, "i1"), None, "nothing is stopped");
        f.stop.stop("button");
        until("Stop settles", || f.stop.state().settled);
        assert!(!f.stop.state().kitchens[0].reopens(), "it was down");
        f.set("up");
        assert_eq!(f.stop.suspend_started(&k, "i1"), Some(Outcome::Suspended));
        assert!(!f.has("up"));
        assert!(f.stop.state().kitchens[0].reopens());
    }

    #[test]
    fn kitchens_answer_is_read_by_its_code() {
        let read = |code: &str| {
            read_answer(&format!(
                r#"{{"code":"{code}","text":"Why.","attempt":"a1"}}"#
            ))
        };
        let attempt = || Some("a1".to_string());
        assert_eq!(read("resumed"), up());
        assert_eq!(read("already_running"), up());
        assert_eq!(read("starting"), Started::Busy { attempt: attempt() });
        assert_eq!(read("busy"), Started::Busy { attempt: attempt() });
        assert_eq!(
            read("not_signed_in"),
            Started::Refused {
                code: "not_signed_in".into(),
                text: "Why.".into()
            }
        );
        assert!(matches!(read_answer("not json"), Started::Unknown { .. }));
    }
}
