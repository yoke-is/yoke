//! How many agents a Concierge may start: a cap on the agents live in its project and on this
//! Mac, and a limit on how many it starts in a while. A Concierge's starts spend the person's
//! model usage on work no person asked for, so they stay within what the Mac can run.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Agents live (starting or running) in one project before a Concierge may start no more.
pub const PER_PROJECT: usize = 8;
/// Starts a Concierge may make in one project within [`WINDOW`].
pub const STARTS_PER_WINDOW: usize = 4;
pub const WINDOW: Duration = Duration::from_secs(10 * 60);

pub struct Budget {
    /// Agents this Mac can run at once ([`crate::capacity`]'s rule).
    per_mac: usize,
    /// Each start in the last [`WINDOW`] that went through or is under way: its project, when it
    /// was let through, and its ticket.
    starts: VecDeque<(String, Instant, u64)>,
    /// Starts let through and still under way, by project and request id: not yet in the
    /// agents' file as live.
    pending: Vec<(String, String)>,
    next: u64,
}

impl Budget {
    pub fn new(per_mac: usize) -> Budget {
        Budget {
            per_mac: per_mac.max(1),
            starts: VecDeque::new(),
            pending: Vec::new(),
            next: 0,
        }
    }

    /// Let start `id` in `project` through, with `in_project` and `on_mac` agents live now: its
    /// ticket, or why not.
    fn take(
        &mut self,
        project: &str,
        id: &str,
        in_project: usize,
        on_mac: usize,
        now: Instant,
    ) -> Result<u64, String> {
        while self
            .starts
            .front()
            .is_some_and(|(_, at, _)| now.duration_since(*at) >= WINDOW)
        {
            self.starts.pop_front();
        }
        if self.pending.iter().any(|(_, i)| i == id) {
            return Err("That start is still running.".into());
        }
        let pending_here = self.pending.iter().filter(|(p, _)| p == project).count();
        if in_project + pending_here >= PER_PROJECT {
            return Err(format!(
                "This project already has {PER_PROJECT} agents running, as many as a Concierge may start."
            ));
        }
        if on_mac + self.pending.len() >= self.per_mac {
            return Err(format!(
                "This Mac already runs as many agents as it has room for ({}).",
                self.per_mac
            ));
        }
        let recent = self.starts.iter().filter(|(p, ..)| p == project).count();
        if recent >= STARTS_PER_WINDOW {
            return Err(format!(
                "The Concierge started {STARTS_PER_WINDOW} agents in the last {} minutes; it can start another later.",
                WINDOW.as_secs() / 60
            ));
        }
        self.next += 1;
        self.starts.push_back((project.to_string(), now, self.next));
        self.pending.push((project.to_string(), id.to_string()));
        Ok(self.next)
    }
}

/// A start let through: it counts against the caps until dropped, and against the rate limit
/// after that unless [`Taken::failed`] says it started nothing.
pub struct Taken<'a> {
    budget: &'a Mutex<Budget>,
    id: String,
    ticket: u64,
    failed: bool,
}

impl<'a> Taken<'a> {
    /// Take start `id` in `project` through `budget`.
    pub fn take(
        budget: &'a Mutex<Budget>,
        project: &str,
        id: &str,
        in_project: usize,
        on_mac: usize,
    ) -> Result<Taken<'a>, String> {
        let ticket = budget.lock().unwrap_or_else(|e| e.into_inner()).take(
            project,
            id,
            in_project,
            on_mac,
            Instant::now(),
        )?;
        Ok(Taken {
            budget,
            id: id.to_string(),
            ticket,
            failed: false,
        })
    }

    /// The start is known to have started nothing (refused, or its sign-in check or folder
    /// failed): it gives its place in the rate limit's window back. One that ended any other
    /// way, or whose end isn't known, may have started an agent, so it keeps its place.
    pub fn failed(mut self) {
        self.failed = true;
    }
}

impl Drop for Taken<'_> {
    fn drop(&mut self) {
        let mut b = self.budget.lock().unwrap_or_else(|e| e.into_inner());
        b.pending.retain(|(_, i)| *i != self.id);
        if self.failed {
            b.starts.retain(|(.., t)| *t != self.ticket);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_are_capped_per_project_and_per_mac() {
        let now = Instant::now();
        let mut b = Budget::new(10);
        assert!(b.take("p", "a", PER_PROJECT - 1, 0, now).is_ok());
        // The start just let through still counts while it is under way.
        assert!(b.take("p", "b", PER_PROJECT - 1, 0, now).is_err());
        assert!(b.take("q", "c", 0, 0, now).is_ok());
        let mut b = Budget::new(3);
        assert!(b.take("p", "a", 0, 2, now).is_ok());
        let e = b.take("q", "b", 0, 2, now).unwrap_err();
        assert!(e.contains("as many agents as it has room for (3)"), "{e}");
    }

    #[test]
    fn starts_are_rate_limited_per_project_and_the_window_moves_on() {
        let now = Instant::now();
        let mut b = Budget::new(100);
        for i in 0..STARTS_PER_WINDOW {
            b.take("p", &i.to_string(), 0, 0, now).unwrap();
            b.pending.clear();
        }
        let e = b.take("p", "x", 0, 0, now).unwrap_err();
        assert!(e.contains("in the last 10 minutes"), "{e}");
        assert!(
            b.take("q", "y", 0, 0, now).is_ok(),
            "another project's starts"
        );
        assert!(b.take("p", "z", 0, 0, now + WINDOW).is_ok());
    }

    #[test]
    fn a_start_counts_until_it_is_done_and_one_sent_again_meanwhile_spends_nothing() {
        let b = Mutex::new(Budget::new(10));
        let t = Taken::take(&b, "p", "a", 0, 0).unwrap();
        assert_eq!(
            Taken::take(&b, "p", "a", 0, 0).err().as_deref(),
            Some("That start is still running.")
        );
        assert_eq!(b.lock().unwrap().starts.len(), 1);
        drop(t);
        assert!(b.lock().unwrap().pending.is_empty());
        assert_eq!(
            b.lock().unwrap().starts.len(),
            1,
            "a start not known to have failed"
        );
    }

    #[test]
    fn a_start_that_fails_spends_none_of_the_rate_limit() {
        let b = Mutex::new(Budget::new(10));
        for i in 0..STARTS_PER_WINDOW + 2 {
            // Its sign-in check failed, say.
            Taken::take(&b, "p", &i.to_string(), 0, 0).unwrap().failed();
        }
        assert!(b.lock().unwrap().starts.is_empty());
        assert!(Taken::take(&b, "p", "next", 0, 0).is_ok());
    }
}
