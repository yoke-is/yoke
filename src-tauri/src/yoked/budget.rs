//! How many agents a Concierge may start: a cap on the agents live in its project and on this
//! Mac, and a limit on how many it starts in a while. A Concierge's starts spend the person's
//! model usage on work no person asked for, so they stay within what the Mac can run.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// Agents live (starting or running) in one project before a Concierge may start no more.
pub const PER_PROJECT: usize = 8;
/// Starts a Concierge may make in one project within [`WINDOW`].
pub const STARTS_PER_WINDOW: usize = 4;
pub const WINDOW: Duration = Duration::from_secs(10 * 60);

pub struct Budget {
    /// Agents this Mac can run at once ([`crate::capacity`]'s rule).
    per_mac: usize,
    /// When each start in the last [`WINDOW`] was let through, by project.
    starts: VecDeque<(String, Instant)>,
    /// Starts let through and still under way, by project: not yet in the agents' file as live.
    pending: Vec<String>,
}

/// A start let through: it counts against the caps until dropped.
pub struct Taken<'a> {
    budget: &'a std::sync::Mutex<Budget>,
    project: String,
}

impl Drop for Taken<'_> {
    fn drop(&mut self) {
        let mut b = self.budget.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(i) = b.pending.iter().position(|p| *p == self.project) {
            b.pending.swap_remove(i);
        }
    }
}

impl Budget {
    pub fn new(per_mac: usize) -> Budget {
        Budget {
            per_mac: per_mac.max(1),
            starts: VecDeque::new(),
            pending: Vec::new(),
        }
    }

    /// Let one more start in `project` through, with `in_project` and `on_mac` agents live now,
    /// or say why not.
    pub fn take(
        &mut self,
        project: &str,
        in_project: usize,
        on_mac: usize,
        now: Instant,
    ) -> Result<(), String> {
        while self
            .starts
            .front()
            .is_some_and(|(_, at)| now.duration_since(*at) >= WINDOW)
        {
            self.starts.pop_front();
        }
        let pending_here = self.pending.iter().filter(|p| *p == project).count();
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
        let recent = self.starts.iter().filter(|(p, _)| p == project).count();
        if recent >= STARTS_PER_WINDOW {
            return Err(format!(
                "The Concierge started {STARTS_PER_WINDOW} agents in the last {} minutes; it can start another later.",
                WINDOW.as_secs() / 60
            ));
        }
        self.starts.push_back((project.to_string(), now));
        self.pending.push(project.to_string());
        Ok(())
    }
}

impl<'a> Taken<'a> {
    /// Take a start through `budget`'s lock: it is released when the returned value drops.
    pub fn take(
        budget: &'a std::sync::Mutex<Budget>,
        project: &str,
        in_project: usize,
        on_mac: usize,
    ) -> Result<Taken<'a>, String> {
        budget.lock().unwrap_or_else(|e| e.into_inner()).take(
            project,
            in_project,
            on_mac,
            Instant::now(),
        )?;
        Ok(Taken {
            budget,
            project: project.to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn starts_are_capped_per_project_and_per_mac() {
        let now = Instant::now();
        let mut b = Budget::new(10);
        assert!(b.take("p", PER_PROJECT - 1, 0, now).is_ok());
        // The start just let through still counts while it is under way.
        assert!(b.take("p", PER_PROJECT - 1, 0, now).is_err());
        assert!(b.take("q", 0, 0, now).is_ok());
        let mut b = Budget::new(3);
        assert!(b.take("p", 0, 2, now).is_ok());
        let e = b.take("q", 0, 2, now).unwrap_err();
        assert!(e.contains("as many agents as it has room for (3)"), "{e}");
    }

    #[test]
    fn starts_are_rate_limited_per_project_and_the_window_moves_on() {
        let now = Instant::now();
        let mut b = Budget::new(100);
        for _ in 0..STARTS_PER_WINDOW {
            b.take("p", 0, 0, now).unwrap();
            b.pending.clear();
        }
        let e = b.take("p", 0, 0, now).unwrap_err();
        assert!(e.contains("in the last 10 minutes"), "{e}");
        assert!(b.take("q", 0, 0, now).is_ok(), "another project's starts");
        assert!(b.take("p", 0, 0, now + WINDOW).is_ok());
    }

    #[test]
    fn a_start_counts_until_it_is_done() {
        let b = Mutex::new(Budget::new(1));
        let t = Taken::take(&b, "p", 0, 0).unwrap();
        assert!(Taken::take(&b, "p", 0, 0).is_err());
        drop(t);
        b.lock().unwrap().starts.clear();
        assert!(Taken::take(&b, "p", 0, 0).is_ok());
    }
}
