//! The `kitchen` calls `yoked` makes on its own Mac: the same ones the bridge makes over SSH,
//! run directly with a PATH found once at start, so no login shell per call.

use crate::bridge::KitchenInfo;
use crate::exec::{self, Spec};
use std::path::Path;
use std::time::Duration;

const CALL_TIMEOUT: Duration = Duration::from_secs(30);

pub trait Kitchen: Send + Sync {
    /// This Mac's kitchens (`kitchen ls`).
    fn list(&self) -> Result<Vec<KitchenInfo>, String>;
    /// One kitchen's `kitchen status --full` output.
    fn status(&self, id: &str) -> Result<String, String>;
    /// `kitchen suspend`: stops it, keeping its agents' work for a resume.
    fn suspend(&self, id: &str) -> Result<(), String>;
    fn version(&self) -> Option<String>;
}

pub struct Local {
    pub path: String,
}

impl Local {
    fn call(&self, args: &[&str], timeout: Duration) -> Result<String, String> {
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let out = exec::run(Spec {
            program: "kitchen",
            args: &args,
            cwd: Path::new("/"),
            path: &self.path,
            stdin: None,
            timeout,
        })
        .map_err(|e| format!("kitchen {}: {e:?}", args[0]))?;
        if out.success() {
            Ok(out.stdout)
        } else {
            Err(format!("kitchen {}: {}", args[0], out.stderr.trim()))
        }
    }
}

impl Kitchen for Local {
    fn list(&self) -> Result<Vec<KitchenInfo>, String> {
        crate::bridge::parse_kitchens(&self.call(&["ls"], CALL_TIMEOUT)?).map_err(|e| e.to_string())
    }

    fn status(&self, id: &str) -> Result<String, String> {
        self.call(&["status", "--kitchen", id, "--full"], CALL_TIMEOUT)
    }

    fn suspend(&self, id: &str) -> Result<(), String> {
        self.call(
            &["suspend", "--kitchen-id", id],
            crate::stop::SUSPEND_TIMEOUT,
        )
        .map(drop)
    }

    fn version(&self) -> Option<String> {
        let v = self.call(&["--version"], Duration::from_secs(10)).ok()?;
        Some(v.trim().to_string()).filter(|v| !v.is_empty())
    }
}
