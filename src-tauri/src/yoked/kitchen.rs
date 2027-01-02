//! The `kitchen` calls `yoked` makes on its own Mac: the same ones the bridge makes over SSH,
//! run directly with a PATH found once at start, so no login shell per call.

use crate::bridge::{is_executable, KitchenInfo};
use crate::exec::{self, Spec};
use crate::kitchen_builds::serving_in;
use crate::store::Store;
use crate::yoked::done::State;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const LIST_TIMEOUT: Duration = Duration::from_secs(15);
/// How long into a Stop a program may still be asked to suspend a swarm, and how long Stop looks
/// at the lists: it ends before the app gives up on it, at 60 s.
const SUSPEND_WITHIN: Duration = Duration::from_secs(35);
const LOOK_WITHIN: Duration = Duration::from_secs(45);
/// How long a swarm may still show as running after `suspend` said it was done: its supervisor
/// answers before it exits.
const ENDS_WITHIN: Duration = Duration::from_secs(5);

pub trait Kitchen: Send + Sync {
    /// This Mac's kitchens (`kitchen ls`).
    fn list(&self) -> Result<Vec<KitchenInfo>, String>;
    /// One kitchen's `kitchen status` output.
    fn status(&self, id: &str) -> Result<String, String>;
    /// `kitchen suspend` on every running swarm, keeping its agents' work for a resume: how it
    /// ended, in words for the person.
    fn stop(&self) -> (State, String);
    fn version(&self) -> Option<String>;
}

/// What a program's `kitchen ls` said, or why it said nothing usable: then it isn't a Kitchen, or
/// it hangs, and Stop doesn't ask it for more.
type Listed = (String, Result<Vec<KitchenInfo>, String>);
/// A program Stop couldn't use, and why.
type Failed = (String, String);

/// Each call runs the first of these that answers it: for a call that names a swarm, the program
/// that runs it, by the link Kitchen keeps in its folder; the one the app uses, from its Settings;
/// the one on `path`. An older Kitchen refuses a newer one's calls, so Stop has to try them all,
/// and goes by the lists alone for what runs and what it stopped: a program can say yes and do nothing.
/// All three are the account's own files: nothing a project or a request holds names a program.
pub struct Local {
    pub path: String,
    pub home: PathBuf,
    /// The app's own, whose Settings are read again for each call: the person may change them.
    pub settings: Store,
}

impl Local {
    /// The Kitchen the app uses on this Mac, or why it can't be used here.
    fn chosen(&self) -> Result<Option<String>, String> {
        let config = self
            .settings
            .load_config()
            .map_err(|e| format!("Yoke's Settings couldn't be read ({e})"))?;
        match config.tools.kitchen {
            Some(p) if !p.starts_with('/') || !is_executable(Some(&p)) => Err(format!(
                "The swarm engine chosen in Settings can't be run ({p})"
            )),
            chosen => Ok(chosen),
        }
    }

    fn on_path(&self) -> Option<String> {
        let mut all = self.path.split(':').map(|d| format!("{d}/kitchen"));
        all.find(|p| is_executable(Some(p)))
    }

    fn programs(&self, id: Option<&str>) -> Vec<String> {
        let linked = id.and_then(|id| serving_in(&self.home, id));
        once([linked, self.chosen().ok().flatten(), self.on_path()])
    }

    fn ask(&self, program: &str, args: &[&str], timeout: Duration) -> Result<String, String> {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        match exec::run(Spec {
            program,
            args: &args,
            cwd: Path::new("/"),
            path: &self.path,
            stdin: None,
            timeout,
        }) {
            Ok(out) if out.success() => Ok(out.stdout),
            Ok(out) => Err(format!("kitchen {}: {}", args[0], out.stderr.trim())),
            Err(e) => Err(format!("kitchen {}: {e:?}", args[0])),
        }
    }

    /// `args` by the first program that answers, or why the first one didn't.
    fn call(&self, id: Option<&str>, args: &[&str], timeout: Duration) -> Result<String, String> {
        let mut first = None;
        for program in self.programs(id) {
            match self.ask(&program, args, timeout) {
                Ok(answer) => return Ok(answer),
                Err(e) => first.get_or_insert(e),
            };
        }
        Err(first.unwrap_or_else(|| format!("kitchen {}: not found on this Mac", args[0])))
    }

    /// `kitchen ls` by each of `programs` at once, so one that hangs costs `timeout` once.
    fn lists(&self, programs: Vec<String>, timeout: Duration) -> Vec<Listed> {
        at_once(programs, |p| {
            let list = self
                .ask(&p, &["ls"], timeout)
                .and_then(|out| crate::bridge::parse_kitchens(&out).map_err(|e| e.to_string()));
            (p, list)
        })
    }

    /// The swarms that have a folder on this Mac: Kitchen runs and lists only one with its
    /// `project.json`, so an old folder or a stray file isn't one.
    fn swarms(&self) -> Vec<String> {
        let all = std::fs::read_dir(self.home.join(".kitchen/kitchens"));
        let all = all.into_iter().flatten().flatten();
        all.filter(|s| s.path().join("project.json").exists())
            .filter_map(|s| s.file_name().into_string().ok())
            .collect()
    }

    /// Whether swarm `id` runs, by the lock a supervisor of any build holds until it exits. None
    /// when there is no lock to ask.
    fn held(&self, id: &str) -> Option<bool> {
        let lock = self.home.join(".kitchen/kitchens").join(id);
        let lock = std::fs::File::open(lock.join("supervisor.lock")).ok()?;
        match lock.try_lock_shared() {
            // Let go at once: a child started meanwhile would keep it until it execs.
            Ok(()) => lock.unlock().ok().map(|()| false),
            Err(std::fs::TryLockError::WouldBlock) => Some(true),
            Err(_) => None,
        }
    }

    /// What may still run besides the swarms that are `up`, by id: one whose lock says so, and the
    /// programs that couldn't list and may run one that no lock says has stopped. That is a swarm's
    /// own program, or any where nothing says which is its own.
    fn unsure(&self, lists: &[Listed], up: &[String]) -> BTreeSet<String> {
        let mut why = BTreeSet::new();
        for id in self.swarms() {
            let own = serving_in(&self.home, &id).and_then(|p| real(&p));
            let held = self.held(&id);
            if held == Some(false) {
                continue;
            }
            if held == Some(true) && !up.contains(&id) {
                why.insert(format!("swarm {id}: it is still running"));
            }
            for (p, list) in lists {
                if let (Err(e), true) = (list, own.as_ref().is_none_or(|own| own == p)) {
                    why.insert(format!("{p} may still run a swarm: it couldn't say ({e})"));
                }
            }
        }
        why
    }

    /// Every program's list: the chosen one's, the one's on `path` and those that swarms link to.
    fn all_lists(&self) -> Vec<Listed> {
        let linked = (self.swarms().into_iter()).map(|id| serving_in(&self.home, &id));
        let first = [self.chosen().ok().flatten(), self.on_path()];
        self.lists(once(first.into_iter().chain(linked)), LIST_TIMEOUT)
    }

    /// Stop swarm `id`, by each program that lists swarms until one has, its own first: whether it
    /// stopped, and the programs that didn't stop it, each with why.
    fn stop_one(&self, id: &str, lists: &[Listed], started: Instant) -> (bool, Vec<Failed>) {
        let until = started + SUSPEND_WITHIN;
        let good = || (lists.iter()).filter_map(|(p, l)| Some((p, l.as_ref().ok()?)));
        let shown = good().filter(|(_, all)| running(all, id));
        let shown: Vec<String> = shown.map(|(p, _)| p.clone()).collect();
        let own = serving_in(&self.home, id).and_then(|p| real(&p));
        let mut ask: Vec<&String> = good().map(|(p, _)| p).collect();
        ask.sort_by_key(|p| own.as_ref() != Some(p));
        let mut failed = Vec::new();
        for program in ask {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            let timeout = crate::stop::SUSPEND_TIMEOUT.min(left);
            let said = self.ask(program, &["suspend", "--kitchen-id", id], timeout);
            match (self.ended(id, &shown, said.is_ok(), started), said) {
                (Ok(()), _) => return (true, failed),
                (_, Err(refused)) => failed.push((program.clone(), refused)),
                (Err(Some(unread)), _) => failed.push(unread),
                (Err(None), _) => failed.push((program.clone(), "it is still running".into())),
            }
        }
        (false, failed)
    }

    /// Whether swarm `id` ended, by a fresh list of every program that showed it running, or the
    /// one that couldn't list. `wait` gives it time to: a last look starts after `ENDS_WITHIN`.
    fn ended(
        &self,
        id: &str,
        shown: &[String],
        wait: bool,
        started: Instant,
    ) -> Result<(), Option<Failed>> {
        let until = Instant::now() + if wait { ENDS_WITHIN } else { Duration::ZERO };
        loop {
            let look = Instant::now();
            let left = (started + LOOK_WITHIN).saturating_duration_since(look);
            let lists = self.lists(shown.to_vec(), LIST_TIMEOUT.min(left));
            let unread = lists.iter().find_map(failure);
            let up = joined(&lists).is_ok_and(|all| running(&all, id));
            if unread.is_none() && !up {
                return Ok(());
            }
            if look >= until || (unread.is_some() && Instant::now() >= until) {
                return Err(unread);
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

fn failure((program, list): &Listed) -> Option<Failed> {
    Some((program.clone(), list.as_ref().err()?.clone()))
}

fn running(all: &[KitchenInfo], id: &str) -> bool {
    all.iter().any(|k| k.id == id && k.running)
}

fn real(program: &str) -> Option<String> {
    let real = std::fs::canonicalize(program).ok()?;
    real.into_os_string().into_string().ok()
}

/// Each program there is, once, by its real path.
fn once(programs: impl IntoIterator<Item = Option<String>>) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for p in programs.into_iter().filter_map(|p| real(&p?)) {
        if !all.contains(&p) {
            all.push(p);
        }
    }
    all
}

/// `f` on every one of `all`, side by side.
fn at_once<T: Send, U: Send>(all: Vec<T>, f: impl Fn(T) -> U + Sync) -> Vec<U> {
    let f = &f;
    // one-shot: one bounded call each, all joined before the scope ends.
    std::thread::scope(|scope| {
        let run = |t| scope.spawn(move || f(t));
        let each: Vec<_> = all.into_iter().map(run).collect();
        (each.into_iter().map(|h| h.join().expect("a kitchen call"))).collect()
    })
}

/// The swarms in `lists`, each running if any of them says so; why there is none when nothing
/// could list them.
fn joined(lists: &[Listed]) -> Result<Vec<KitchenInfo>, String> {
    let mut all: Vec<KitchenInfo> = Vec::new();
    for k in lists.iter().flat_map(|(_, l)| l.iter().flatten()) {
        match all.iter_mut().find(|a| a.id == k.id) {
            Some(a) => a.running |= k.running,
            None => all.push(k.clone()),
        }
    }
    if lists.iter().any(|(_, l)| l.is_ok()) {
        return Ok(all);
    }
    let why = lists.iter().find_map(|(_, l)| l.clone().err());
    Err(why.unwrap_or_else(|| "kitchen ls: not found on this Mac".into()))
}

impl Kitchen for Local {
    fn list(&self) -> Result<Vec<KitchenInfo>, String> {
        joined(&self.all_lists())
    }

    fn status(&self, id: &str) -> Result<String, String> {
        self.call(Some(id), &["status", "--kitchen", id], CALL_TIMEOUT)
    }

    fn stop(&self) -> (State, String) {
        let started = Instant::now();
        let lists = self.all_lists();
        let all = joined(&lists);
        let up = all.iter().flatten().filter(|k| k.running).collect();
        let mut unusable: Vec<Failed> = lists.iter().filter_map(failure).collect();
        let mut stopped = 0;
        let mut up_still = Vec::new();
        let mut failed = Vec::new();
        let stop = |k: &KitchenInfo| (k.clone(), self.stop_one(&k.id, &lists, started));
        for (k, (ended, tried)) in at_once(up, stop) {
            if ended {
                stopped += 1;
            } else {
                let mut why: Vec<_> = tried.iter().map(|(p, e)| format!("{e} ({p})")).collect();
                why.dedup();
                if why.is_empty() {
                    why.push("no time was left".into());
                }
                failed.push(format!("{}: {}", k.name, why.join(", ")));
                up_still.push(k.id);
            }
            unusable.extend(tried);
        }
        failed.extend(self.unsure(&lists, &up_still));
        failed.extend(all.as_ref().err().filter(|_| failed.is_empty()).cloned());
        let (state, text) = match failed.is_empty() {
            true => (State::Done, format!("Stopped {stopped} swarms.")),
            false => (State::Failed, format!("{}.", failed.join("; "))),
        };
        // Said once, however many swarms it couldn't stop.
        let why = self.chosen().map(|chosen| {
            let chosen = real(&chosen?)?;
            let (p, e) = unusable.into_iter().find(|(p, _)| *p == chosen)?;
            Some(format!(
                "The swarm engine chosen in Settings couldn't be used ({p}: {e})"
            ))
        });
        let instead = if stopped > 0 {
            ", so Stop used another one"
        } else {
            ""
        };
        match why {
            Ok(None) => (state, text),
            Ok(Some(why)) | Err(why) => (state, format!("{text} {why}{instead}.")),
        }
    }

    fn version(&self) -> Option<String> {
        let v = self
            .call(None, &["--version"], Duration::from_secs(10))
            .ok()?;
        Some(v.trim().to_string()).filter(|v| !v.is_empty())
    }
}

#[cfg(test)]
mod tests;
