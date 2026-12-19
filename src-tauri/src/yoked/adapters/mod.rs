//! The code that drives each vendor's agent runtime, behind one small interface the node calls.
//! Only Claude Code is here for now ([`claude`]); Codex and the shared library come later.

pub mod claude;

use std::collections::BTreeMap;
use std::path::Path;

/// What the node asks a runtime to start: never a permission beyond the runtime's defaults.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Want<'a> {
    /// The agent's id, which is also its request id.
    pub id: &'a str,
    pub name: &'a str,
    pub prompt: &'a str,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
}

/// How to start a runtime: a program on the node's PATH, its arguments and the variables it adds
/// to the node's environment.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

pub trait Adapter: Send + Sync {
    /// The runtime's name, as `agent.start` takes it.
    fn name(&self) -> &'static str;
    /// Whether the runtime is installed and signed in, using `path` to find it.
    fn check(&self, path: &str) -> Result<(), String>;
    /// The launch for `want`, writing any files it needs into `dir`, the agent's own folder.
    fn launch(&self, dir: &Path, want: &Want) -> Result<Launch, String>;
}

/// The adapter for `runtime`, if the node has one.
pub fn adapter(runtime: &str) -> Option<&'static dyn Adapter> {
    match runtime {
        "claude" => Some(&claude::Claude),
        _ => None,
    }
}
