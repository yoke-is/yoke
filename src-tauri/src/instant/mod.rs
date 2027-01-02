//! The shared contract for instant replies: section 16 of
//! `docs/superpowers/specs/2026-12-22-instant-concierge-design.md`. `chat::saved_handoff` runs
//! the steps for real, and `chat::InstantReplies` starts the host's messages on them.
//!
//! - [`scope`]: who wrote a message and where, and what `authorize` answers for it.
//! - [`session`]: one front-line session, the account it runs on and what it is bound to.
//! - [`node`]: the app's connection to the node that runs the sessions.
//! - [`pool`]: the sessions kept ready, and the one each conversation has.
//! - [`readers`]: who can read each channel, watched so that a change ends its sessions.
//! - [`race`]: one message from its first session to its reply, when a session is slow or fails.
//! - [`record`]: one message's saved record, with every state its handoff can be in.
//! - [`settle`]: who gets a message, before a model is asked, and which questions are open.
//! - [`said`]: a session's instructions, each message as it gets it, and its decision line.
//! - [`steps`]: what Yoke does next from a saved record, whatever stopped it before.
//! - [`follow_up`]: what Yoke does and says about a handoff that waits.
//! - [`files`]: the files an agent takes a handoff by, which go to one side only.
//! - [`notes`]: what the front line answered by itself, for the lead to read.

pub mod files;
pub mod follow_up;
pub mod node;
pub mod notes;
pub mod pool;
pub mod race;
pub mod readers;
pub mod record;
pub mod said;
pub mod scope;
pub mod session;
pub mod settle;
pub mod steps;

#[cfg(test)]
mod examples;
