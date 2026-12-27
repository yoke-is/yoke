//! The shared contract for instant replies: section 16 of
//! `docs/superpowers/specs/2026-12-22-instant-concierge-design.md`. Nothing in the app calls it
//! yet; the front line, the node's sessions and the saved handoffs are built on it.
//!
//! - [`scope`]: who wrote a message and where, and what `authorize` answers for it.
//! - [`session`]: one front-line session, the account it runs on and what it is bound to.
//! - [`node`]: the app's connection to the node that runs the sessions.
//! - [`record`]: one message's saved record, with every state its handoff can be in.
//! - [`steps`]: what Yoke does next from a saved record, whatever stopped it before.
//! - [`files`]: the files an agent takes a handoff by, which go to one side only.

pub mod files;
pub mod node;
pub mod record;
pub mod scope;
pub mod session;
pub mod steps;

#[cfg(test)]
mod examples;
