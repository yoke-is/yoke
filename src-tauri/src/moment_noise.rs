//! Local, per-project unique fires and reversible feedback. No data is sent to Sparkle.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Ledger {
    fires: BTreeMap<String, String>,
    actions: Vec<Feedback>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Feedback {
    pub action: u64,
    pub moment: String,
    pub dismissed: bool,
    pub actor: String,
    pub at: u64,
}

#[derive(Debug, Clone, Serialize, Default, PartialEq)]
pub struct Rate {
    pub kind: String,
    pub fires: usize,
    pub dismissed: usize,
}

impl Ledger {
    /// An update or replay is still the same fire, under the kind first observed.
    pub fn observe<'a>(&mut self, moments: impl Iterator<Item = (&'a str, &'a str)>) -> bool {
        let before = self.fires.len();
        for (id, kind) in moments {
            self.fires.entry(id.into()).or_insert_with(|| kind.into());
        }
        self.fires.len() != before
    }

    pub fn dismissed(&self) -> Vec<Feedback> {
        let mut latest = BTreeMap::new();
        for action in &self.actions {
            latest.insert(&action.moment, action);
        }
        latest
            .values()
            .filter(|a| a.dismissed)
            .map(|a| (*a).clone())
            .collect()
    }

    /// Undo is tied to the action shown, so a stale screen cannot undo a newer dismissal.
    pub fn feedback(
        &mut self,
        moment: &str,
        dismissed: bool,
        expected: Option<u64>,
        actor: &str,
        at: u64,
    ) -> Result<(), String> {
        if !self.fires.contains_key(moment) {
            return Err("That found moment is no longer available.".into());
        }
        let latest = self.actions.iter().rev().find(|a| a.moment == moment);
        if !dismissed && latest.map(|a| a.action) != expected {
            return Err("This dismissal changed. Reload Memory before undoing it.".into());
        }
        if latest.is_some_and(|a| a.dismissed) == dismissed {
            return Ok(());
        }
        self.actions.push(Feedback {
            action: self.actions.len() as u64 + 1,
            moment: moment.into(),
            dismissed,
            actor: actor.into(),
            at,
        });
        Ok(())
    }

    pub fn rates(&self) -> Vec<Rate> {
        let dismissed = self.dismissed();
        let mut rows: BTreeMap<&str, Rate> = BTreeMap::new();
        for (id, kind) in &self.fires {
            let row = rows.entry(kind).or_insert_with(|| Rate {
                kind: kind.clone(),
                ..Rate::default()
            });
            row.fires += 1;
            row.dismissed += usize::from(dismissed.iter().any(|a| a.moment == *id));
        }
        rows.into_values().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_updates_restart_and_undo_keep_unique_counts_and_audit() {
        let mut ledger = Ledger::default();
        ledger.observe([("a", "memory"), ("b", "memory"), ("c", "gotcha")].into_iter());
        ledger.feedback("a", true, None, "Ada", 10).unwrap();
        ledger.feedback("a", true, None, "Ada", 11).unwrap();
        let encoded = serde_json::to_string(&ledger).unwrap();
        let mut restarted: Ledger = serde_json::from_str(&encoded).unwrap();
        assert!(!restarted.observe([("a", "changed_kind"), ("b", "memory")].into_iter()));
        assert_eq!(
            restarted.rates(),
            vec![
                Rate {
                    kind: "gotcha".into(),
                    fires: 1,
                    dismissed: 0
                },
                Rate {
                    kind: "memory".into(),
                    fires: 2,
                    dismissed: 1
                }
            ]
        );
        assert_eq!(restarted.dismissed()[0].actor, "Ada");
        assert_eq!(restarted.dismissed()[0].at, 10);
        restarted.feedback("a", false, Some(1), "Bea", 20).unwrap();
        assert_eq!(restarted.rates()[1].dismissed, 0);
        restarted.feedback("a", true, None, "Ada", 30).unwrap();
        assert!(restarted.feedback("a", false, Some(1), "Bea", 40).is_err());
        assert_eq!(restarted.actions.len(), 3);
        assert_eq!(restarted.dismissed().len(), 1);
        assert!(restarted
            .feedback("unknown", true, None, "Ada", 50)
            .is_err());
    }
}
