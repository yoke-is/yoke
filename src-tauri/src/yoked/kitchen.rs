//! The `kitchen` calls `yoked` makes on its own Mac: the same ones the bridge makes over SSH,
//! run directly with a PATH found once at start, so no login shell per call.

use crate::bridge::{is_executable, KitchenInfo};
use crate::exec::{self, Spec};
use crate::kitchen_builds::serving_in;
use crate::store::Store;
use crate::yoked::done::State;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const CALL_TIMEOUT: Duration = Duration::from_secs(30);
const LIST_TIMEOUT: Duration = Duration::from_secs(10);
/// How long into a Stop a program may still be asked to suspend a swarm. With the last look at the
/// lists (`ENDS_WITHIN` and a `CHECK_TIMEOUT`), Stop ends before the app gives up on it, at 60 s.
const SUSPEND_WITHIN: Duration = Duration::from_secs(35);
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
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

    /// Every program's list: the chosen one's, the one's on `path` and those that swarms link to.
    fn all_lists(&self) -> Vec<Listed> {
        let swarms = std::fs::read_dir(self.home.join(".kitchen/kitchens"));
        let linked = (swarms.into_iter().flatten().flatten())
            .map(|s| serving_in(&self.home, s.file_name().to_str()?));
        let first = [self.chosen().ok().flatten(), self.on_path()];
        self.lists(once(first.into_iter().chain(linked)), LIST_TIMEOUT)
    }

    /// Stop swarm `id`, by each program that lists swarms until one has, its own first: whether it
    /// stopped, and the programs that didn't stop it, each with why.
    fn stop_one(&self, id: &str, lists: &[Listed], until: Instant) -> (bool, Vec<Failed>) {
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
            match self.ended(id, &shown, said.is_ok()) {
                Ok(()) => return (true, failed),
                Err(e) => failed.push((program.clone(), said.err().unwrap_or(e))),
            }
        }
        (false, failed)
    }

    /// Whether swarm `id` ended, by fresh lists of the programs that showed it running. `wait`
    /// gives it time to.
    fn ended(&self, id: &str, shown: &[String], wait: bool) -> Result<(), String> {
        let until = Instant::now() + if wait { ENDS_WITHIN } else { Duration::ZERO };
        loop {
            let all = joined(&self.lists(shown.to_vec(), CHECK_TIMEOUT));
            if all.as_ref().is_ok_and(|all| !running(all, id)) {
                return Ok(());
            }
            if Instant::now() >= until {
                return Err(all.err().unwrap_or_else(|| "it is still running".into()));
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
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
        let until = Instant::now() + SUSPEND_WITHIN;
        let lists = self.all_lists();
        let all = joined(&lists);
        let up = all.iter().flatten().filter(|k| k.running).collect();
        let bad = |(p, l): &Listed| Some((p.clone(), l.as_ref().err()?.clone()));
        let mut unusable: Vec<Failed> = lists.iter().filter_map(bad).collect();
        let mut stopped = 0;
        let mut failed = Vec::new();
        let stop = |k: &KitchenInfo| (k.name.clone(), self.stop_one(&k.id, &lists, until));
        for (name, (ended, tried)) in at_once(up, stop) {
            if ended {
                stopped += 1;
            } else {
                let why = tried.first().map_or("no time was left", |(_, why)| why);
                failed.push(format!("{name}: {why}"));
            }
            unusable.extend(tried);
        }
        failed.extend(all.err());
        let (state, text) = match failed.is_empty() {
            true => (State::Done, format!("Stopped {stopped} swarms.")),
            false => (State::Failed, failed.join("; ")),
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
