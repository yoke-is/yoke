//! Agent adapters: one interface over each vendor's agent CLI, for whatever runs the process.
//!
//! An [`Adapter`] says how to start its runtime. The [`Protocol`] it gives then turns the lines
//! that runtime prints into [`Event`]s and the lines to write to its stdin. Neither owns a
//! process: the caller starts and stops it, so ending an agent's whole process tree works the
//! same for every vendor. A runtime stays running between messages, one process per agent.
//!
//! This folder is a library in waiting: it uses nothing else of Yoke's (a test checks), so it can
//! move to Kitchen as it is.

mod claude;
mod codex;
mod live;
mod session;

pub use live::{Live, LOWER_WAIT};
pub use session::Session;

use std::collections::BTreeMap;
use std::io::{Read, Seek};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Every runtime there is an adapter for.
pub const ADAPTERS: &[&dyn Adapter] = &[&claude::Claude, &codex::Codex];

/// The adapter for `runtime`, as `agent.start` names it.
pub fn adapter(runtime: &str) -> Option<&'static dyn Adapter> {
    ADAPTERS.iter().copied().find(|a| a.name() == runtime)
}

/// How a [`Event::Broken`] begins when the runtime refused to bring a running agent down
/// ([`Live::lower`]).
pub const LOWER_REFUSED: &str = "Its permissions couldn't be lowered";

/// What an agent may do without asking. No one is there to answer a permission prompt, so what
/// would ask is refused. Ordered by what it allows: `Ask` < `Edit` < `Bypass`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum Access {
    /// Read and run what needs no approval: no edits, and no command that would ask.
    #[default]
    Ask,
    /// Edit files in its folder too.
    Edit,
    /// Everything: every permission prompt bypassed, and no sandbox.
    Bypass,
}

/// The agent to run. It works in `folder` with the access the caller chose; nothing the runtime
/// reads from the person's own settings chooses it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Want<'a> {
    /// The agent's id, which is also its request id.
    pub id: &'a str,
    pub name: &'a str,
    /// The absolute path of the folder it works in, where the caller starts it.
    pub folder: &'a Path,
    pub model: Option<&'a str>,
    pub effort: Option<&'a str>,
    /// The runtime's id of a saved conversation to go on with ([`Event::Session`]).
    pub resume: Option<&'a str>,
    pub access: Access,
    /// The tools the caller answers for this agent, over the agent's own stdin and stdout
    /// ([`Event::Call`], [`Live::answer`]). A runtime that can't carry them leaves them out.
    pub tools: &'a [Tool],
    /// Only a conversation: none of the runtime's own tools, and nothing read from `folder`, so
    /// no project's instructions either, nor a file a message names. [`Want::tools`] still go
    /// with it.
    pub bare: bool,
    /// The system prompt, in place of the runtime's own. A resumed conversation goes on under
    /// this one, whatever it began with.
    pub system: Option<&'a str>,
    /// Whether what it says also comes as it is written ([`Event::Delta`]).
    pub partial: bool,
    /// Whether the runtime keeps no copy of the conversation, which then can't be resumed.
    pub unsaved: bool,
    /// The login it runs on; None for whichever one the caller's own environment gives it.
    pub login: Option<&'a Login>,
}

/// One login of the person's, fixed for as long as the process runs.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Login {
    /// What the runtime's own command line is added to; empty when it is started directly.
    pub command: Vec<String>,
    pub set: BTreeMap<String, String>,
    /// Inherited variables that could choose another login.
    pub clear: Vec<String>,
}

/// A tool the caller offers an agent and answers itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Tool {
    pub name: &'static str,
    pub description: &'static str,
    /// The JSON Schema of the object of arguments it takes.
    pub input: &'static str,
}

/// How to start a runtime, with its stdin and stdout piped: a program on the caller's PATH, its
/// arguments, the variables it adds to the caller's environment and those it takes out of it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// Variables that, passed on from a caller running inside the same runtime, would tie the
    /// agent to that caller's session.
    pub env_remove: Vec<String>,
}

impl Launch {
    /// This launch on `login`.
    pub fn on(mut self, login: Option<&Login>) -> Launch {
        let Some(login) = login else {
            return self;
        };
        if let Some((first, rest)) = login.command.split_first() {
            let program = std::mem::replace(&mut self.program, first.clone());
            let args = std::mem::take(&mut self.args);
            self.args = rest.iter().cloned().chain([program]).chain(args).collect();
        }
        self.env_remove.extend(login.clear.iter().cloned());
        self.env.extend(login.set.clone());
        self
    }

    /// The command that starts it. What it takes out of the environment goes first, so a variable
    /// it also sets stays set.
    pub fn command(&self) -> Command {
        let mut command = Command::new(&self.program);
        for var in &self.env_remove {
            command.env_remove(var);
        }
        command.args(&self.args).envs(&self.env);
        command
    }
}

pub trait Adapter: Send + Sync {
    /// The runtime's name, which is also its program's.
    fn name(&self) -> &'static str;
    /// Whether the runtime is installed and signed in, using `path` to find it.
    fn check(&self, path: &str) -> Result<(), String>;
    /// The launch for `want`, writing any files it needs into `dir`, the agent's own folder.
    /// Refuses, naming each one, what `want` asks for that this runtime can't do.
    fn launch(&self, dir: &Path, want: &Want) -> Result<Launch, String>;
    /// The conversation with the process that launch starts.
    fn protocol(&self, want: &Want) -> Box<dyn Protocol>;
}

/// One conversation in a vendor's protocol. [`Session`] decides when each call is made, so this
/// only translates.
pub trait Protocol: Send {
    /// The lines that open the conversation; [`Event::Ready`] follows.
    fn open(&mut self) -> Vec<String>;
    /// The answer to the tool call [`Event::Call`] `id`: what the tool said, or why it failed.
    /// A runtime that carries no tools has none to answer.
    fn answer(&mut self, _id: &str, _reply: Result<String, String>) -> Vec<String> {
        Vec::new()
    }
    /// Start a turn. Called once ready, with no turn running.
    fn turn(&mut self, text: &str) -> Vec<String>;
    /// End the running turn. Called between [`Event::TurnStarted`] and its end.
    fn interrupt(&mut self) -> Vec<String>;
    /// One line of its stdout. A line that means nothing here is an empty step.
    fn read(&mut self, line: &str) -> Step;
    /// The lines that bring it down to `to` now, its running turn included; None when this runtime
    /// can't lower a running agent in place, so the caller stops it instead.
    fn lower(&mut self, to: Access) -> Option<Vec<String>> {
        let _ = to;
        None
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Interrupted,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// The conversation's id, for [`Want::resume`].
    Session(String),
    /// It takes messages now.
    Ready,
    TurnStarted,
    /// The next piece of what it is saying, when [`Want::partial`] asks for it. The whole of it
    /// follows as [`Event::Text`], which replaces the pieces: an answer cut off and begun again
    /// sends its pieces again.
    Delta(String),
    /// Something it said during a turn.
    Text(String),
    /// Something it wanted to do and wasn't allowed to. No one is there to ask.
    Refused(String),
    /// A turn ended, with its last word or why it failed.
    TurnEnded {
        outcome: Outcome,
        text: String,
    },
    /// It can't take messages at all.
    Broken(String),
    /// It has done the lower asked of it ([`Live::lower`]).
    Lowered,
    /// It called one of [`Want::tools`]; the caller answers with [`Live::answer`] and `id`.
    Call {
        id: String,
        tool: String,
        args: serde_json::Map<String, serde_json::Value>,
    },
}

/// What one line from the agent meant, and what to write back.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Step {
    pub events: Vec<Event>,
    pub write: Vec<String>,
}

/// What a runtime's status command did.
#[derive(Debug, PartialEq, Eq)]
enum Ran {
    /// The program isn't on the PATH.
    Missing,
    /// Whether it succeeded, and everything it printed.
    Done(bool, String),
}

/// Runs a runtime's own status command. It is killed if it hasn't finished within `timeout`.
fn status(mut command: Command, timeout: Duration) -> Result<Ran, String> {
    let text = |e: std::io::Error| e.to_string();
    let deadline = Instant::now() + timeout;
    // A file, not a pipe: a descendant that keeps its output open can't hold up the read.
    let mut output = tempfile::tempfile().map_err(text)?;
    let started = command
        .stdin(Stdio::null())
        .stdout(output.try_clone().map_err(text)?)
        .stderr(output.try_clone().map_err(text)?)
        .spawn();
    let mut child = match started {
        Ok(child) => child,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Ran::Missing),
        Err(e) => return Err(e.to_string()),
    };
    let done = loop {
        if let Some(status) = child.try_wait().map_err(text)? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err("it didn't answer in time".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    let mut said = Vec::new();
    output.rewind().map_err(text)?;
    output.read_to_end(&mut said).map_err(text)?;
    Ok(Ran::Done(
        done.success(),
        String::from_utf8_lossy(&said).into_owned(),
    ))
}

#[cfg(test)]
mod tests;
