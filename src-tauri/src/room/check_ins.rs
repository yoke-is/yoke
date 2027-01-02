//! When each person in a room last had the project in front of them, as their own Yoke told the
//! host's. Kept in memory only, and only for a while: who was here a moment ago, never a record of
//! someone's day. Anything not known here is unknown, not away.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// How long a check-in is kept: past this, when someone last checked in isn't known.
pub const KEPT_MS: u64 = 60 * 60 * 1000;

/// How many seconds ago each person checked in: ages, since two Macs' clocks can differ.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ages {
    /// The host's own; none when it isn't known.
    pub host: Option<u64>,
    /// By member id. Someone left out has no check-in that is known.
    pub people: BTreeMap<String, u64>,
}

/// Times are the host's Mac's clock in ms, which keeps counting while it sleeps.
#[derive(Default)]
pub(super) struct CheckIns {
    host: Option<u64>,
    people: BTreeMap<String, u64>,
}

impl CheckIns {
    pub fn host(&mut self, now: u64) {
        self.host = Some(now);
    }

    pub fn member(&mut self, id: &str, now: u64) {
        self.people.insert(id.into(), now);
    }

    pub fn forget(&mut self, id: &str) {
        self.people.remove(id);
    }

    /// The connection ended: who used the project meanwhile can't be known, so nobody's counts.
    pub fn forget_people(&mut self) {
        self.people.clear();
    }

    /// The ages at `now` of those `here` says are still in the project. One past `KEPT_MS`, or
    /// from after `now` because the clock was set back, is forgotten.
    pub fn ages(&mut self, now: u64, here: impl Fn(&str) -> bool) -> Ages {
        let known = |at: u64| now.checked_sub(at).filter(|age| *age < KEPT_MS);
        self.host = self.host.filter(|at| known(*at).is_some());
        self.people.retain(|_, at| known(*at).is_some());
        let secs = |at: u64| (now - at) / 1000;
        Ages {
            host: self.host.map(secs),
            people: (self.people.iter())
                .filter(|(id, _)| here(id))
                .map(|(id, at)| (id.clone(), secs(*at)))
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T: u64 = 1_800_000_000_000;

    fn ages(host: Option<u64>, people: &[(&str, u64)]) -> Ages {
        let people = people.iter().map(|(id, s)| (id.to_string(), *s));
        Ages {
            host,
            people: people.collect(),
        }
    }

    #[test]
    fn each_persons_age_is_their_own_and_runs_out_after_an_hour() {
        let mut c = CheckIns::default();
        assert_eq!(c.ages(T, |_| true), ages(None, &[]));
        c.member("m1", T);
        c.member("m2", T + 60_000);
        c.host(T + 90_000);
        let all = |c: &mut CheckIns, at| c.ages(at, |_| true);
        assert_eq!(
            all(&mut c, T + 120_000),
            ages(Some(30), &[("m1", 120), ("m2", 60)])
        );
        c.member("m1", T + 150_000);
        assert_eq!(
            all(&mut c, T + 180_000),
            ages(Some(90), &[("m1", 30), ("m2", 120)])
        );
        // m2's is an hour old, then everyone's.
        assert_eq!(
            all(&mut c, T + 3_659_999),
            ages(Some(3569), &[("m1", 3509), ("m2", 3599)])
        );
        assert_eq!(
            all(&mut c, T + 3_660_000),
            ages(Some(3570), &[("m1", 3510)])
        );
        assert_eq!(all(&mut c, T + 3_750_000), ages(None, &[]));
    }

    #[test]
    fn a_clock_set_back_makes_them_unknown_not_new() {
        let mut c = CheckIns::default();
        c.member("m1", T);
        c.host(T);
        assert_eq!(c.ages(T - 1, |_| true), ages(None, &[]));
        // Nor do they come back once the clock passes them.
        assert_eq!(c.ages(T + 1000, |_| true), ages(None, &[]));
    }

    #[test]
    fn only_people_still_here_are_named_and_a_lost_connection_forgets_them_all() {
        let mut c = CheckIns::default();
        c.member("m1", T);
        c.member("m2", T);
        c.host(T);
        assert_eq!(c.ages(T, |id| id == "m2"), ages(Some(0), &[("m2", 0)]));
        c.forget("m2");
        assert_eq!(c.ages(T, |_| true), ages(Some(0), &[("m1", 0)]));
        c.forget_people();
        assert_eq!(c.ages(T, |_| true), ages(Some(0), &[]));
    }
}
