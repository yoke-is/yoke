//! The `kitchen` calls `yoked` makes on its own Mac: the same ones the bridge makes over SSH,
//! run directly with a PATH found once at start, so no login shell per call.

use crate::bridge::{is_executable, KitchenInfo};
use crate::exec::{self, Spec};
use crate::kitchen_builds::serving_in;
use crate::store::Store;
use std::path::{Path, PathBuf};
use std::time::Duration;

const CALL_TIMEOUT: Duration = Duration::from_secs(30);

pub trait Kitchen: Send + Sync {
    /// This Mac's kitchens (`kitchen ls`).
    fn list(&self) -> Result<Vec<KitchenInfo>, String>;
    /// One kitchen's `kitchen status` output.
    fn status(&self, id: &str) -> Result<String, String>;
    /// `kitchen suspend`: stops it, keeping its agents' work for a resume.
    fn suspend(&self, id: &str) -> Result<(), String>;
    fn version(&self) -> Option<String>;
    /// Why the Kitchen chosen in Settings isn't the one called, when it can't be.
    fn passed_over(&self) -> Option<String> {
        None
    }
}

/// Each call runs the first of these that answers it: for a call that names a swarm, the program
/// that runs it, by the link Kitchen keeps in its folder; the one the app uses, from its Settings;
/// the one on `path`. An older Kitchen refuses a newer one's calls, so Stop has to try them all.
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

    fn programs(&self, id: Option<&str>) -> Vec<String> {
        let on_path = self.path.split(':').map(|d| format!("{d}/kitchen"));
        let mut all: Vec<String> = Vec::new();
        for p in [
            id.and_then(|id| serving_in(&self.home, id)),
            self.chosen().ok().flatten(),
            on_path.into_iter().find(|p| is_executable(Some(p))),
        ]
        .into_iter()
        .flatten()
        {
            let real = |p: &str| std::fs::canonicalize(p).ok();
            if !all.iter().any(|q| real(q) == real(&p)) {
                all.push(p);
            }
        }
        all
    }

    /// `args` by the first program whose answer `read` takes, or why the first one's wasn't.
    fn call<T>(
        &self,
        id: Option<&str>,
        args: &[&str],
        timeout: Duration,
        read: impl Fn(String) -> Result<T, String>,
    ) -> Result<T, String> {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let mut first = None;
        for program in self.programs(id) {
            let answer = match exec::run(Spec {
                program: &program,
                args: &args,
                cwd: Path::new("/"),
                path: &self.path,
                stdin: None,
                timeout,
            }) {
                Ok(out) if out.success() => read(out.stdout),
                Ok(out) => Err(format!("kitchen {}: {}", args[0], out.stderr.trim())),
                Err(e) => Err(format!("kitchen {}: {e:?}", args[0])),
            };
            match answer {
                Ok(answer) => return Ok(answer),
                Err(e) => first.get_or_insert(e),
            };
        }
        Err(first.unwrap_or_else(|| format!("kitchen {}: not found on this Mac", args[0])))
    }
}

impl Kitchen for Local {
    fn list(&self) -> Result<Vec<KitchenInfo>, String> {
        self.call(None, &["ls"], CALL_TIMEOUT, |out| {
            crate::bridge::parse_kitchens(&out).map_err(|e| e.to_string())
        })
    }

    fn status(&self, id: &str) -> Result<String, String> {
        self.call(Some(id), &["status", "--kitchen", id], CALL_TIMEOUT, Ok)
    }

    fn suspend(&self, id: &str) -> Result<(), String> {
        self.call(
            Some(id),
            &["suspend", "--kitchen-id", id],
            crate::stop::SUSPEND_TIMEOUT,
            |_| Ok(()),
        )
    }

    fn version(&self) -> Option<String> {
        self.call(None, &["--version"], Duration::from_secs(10), |v| {
            Some(v.trim().to_string())
                .filter(|v| !v.is_empty())
                .ok_or_else(String::new)
        })
        .ok()
    }

    fn passed_over(&self) -> Option<String> {
        let why = self.chosen().err()?;
        Some(format!("{why}, so Stop used another one."))
    }
}

#[cfg(test)]
mod tests;
