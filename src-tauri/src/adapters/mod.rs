//! Agent adapters: one interface over each vendor's agent CLI, for whatever runs the process.
//!
//! An adapter never starts or stops anything. It says which program to run ([`Adapter::launch`]),
//! then turns the lines that program prints into [`Event`]s and the lines to write to its stdin.
//! The caller owns the process, so ending an agent's whole process tree works the same for every
//! vendor. Both CLIs stay running between messages, one process per agent.
//!
//! This folder is a library in waiting: it uses only `std` and `serde_json`, and nothing else of
//! Yoke's (a test checks), so it can move to Kitchen as it is. The vendor protocol knowledge
//! comes from Kitchen's drivers (see `NOTICE-kitchen`).

mod claude;
mod codex;
mod live;
mod session;

pub use live::Live;
pub use session::Session;

use std::path::PathBuf;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Vendor {
    Claude,
    Codex,
}

impl Vendor {
    pub const ALL: [Vendor; 2] = [Vendor::Claude, Vendor::Codex];

    /// The vendor's CLI, which is also its name in requests and files.
    pub fn program(self) -> &'static str {
        match self {
            Vendor::Claude => "claude",
            Vendor::Codex => "codex",
        }
    }

    pub fn named(name: &str) -> Option<Vendor> {
        Vendor::ALL.into_iter().find(|v| v.program() == name)
    }
}

/// What an agent may do without a person. Anything past it is refused, never asked: no one is
/// there to answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// Read and change files in its own folder, and see no other folder of the person's. Claude
    /// Code gets no shell here, because its file limits don't cover commands; Codex's sandbox
    /// does, so it keeps one.
    Folder,
    /// Work on its own, with the vendor's own reviewer judging each risky step.
    Auto,
    /// Everything the person's account can do.
    Full,
}

/// The agent to run.
#[derive(Clone, Debug)]
pub struct Spec {
    /// The absolute path of the folder it works in, where the caller starts it.
    pub folder: PathBuf,
    pub access: Access,
    /// The vendor's name for a model; its default when `None`.
    pub model: Option<String>,
    /// The vendor's id of a saved conversation to go on with ([`Event::Session`]).
    pub resume: Option<String>,
}

/// The process to start, in the spec's folder, with its stdin and stdout piped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Launch {
    pub program: &'static str,
    pub args: Vec<String>,
    /// Variables to drop from its environment: an agent started from inside another agent would
    /// otherwise take itself for part of that one.
    pub unset: &'static [&'static str],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Interrupted,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// The conversation's id, for [`Spec::resume`].
    Session(String),
    /// It takes messages now.
    Ready,
    TurnStarted,
    /// Something it said during a turn.
    Text(String),
    /// Something it wanted to do and wasn't allowed to.
    Refused(String),
    /// A turn ended, with its last word or why it failed.
    TurnEnded {
        outcome: Outcome,
        text: String,
    },
    /// It can't take messages at all.
    Broken(String),
}

/// What one line from the agent meant, and what to write back.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Step {
    pub events: Vec<Event>,
    pub write: Vec<String>,
}

/// One vendor's protocol. [`Session`] decides when each call is made, so an adapter only
/// translates.
pub trait Adapter: Send {
    fn launch(&self) -> Launch;
    /// The lines that open the conversation; [`Event::Ready`] follows.
    fn open(&mut self) -> Vec<String>;
    /// Start a turn. Called once ready, with no turn running.
    fn turn(&mut self, text: &str) -> Vec<String>;
    /// End the running turn. Called between [`Event::TurnStarted`] and its end.
    fn interrupt(&mut self) -> Vec<String>;
    /// One line of its stdout. A line that means nothing here is an empty step.
    fn read(&mut self, line: &str) -> Step;
}

pub fn adapter(vendor: Vendor, spec: Spec) -> Box<dyn Adapter> {
    match vendor {
        Vendor::Claude => Box::new(claude::Claude::new(spec)),
        Vendor::Codex => Box::new(codex::Codex::new(spec)),
    }
}

#[cfg(test)]
mod tests;
