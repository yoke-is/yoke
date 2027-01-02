//! Agents kept for one person, who take no shared work: not from the work order, the idle check,
//! the backlog drain or automatic staffing, and nothing retires one for being idle.
//!
//! Each is a file on the Mac the agent runs on, `~/.yoke/reserved/SWARM.AGENT`, named for the
//! swarm's id (a swarm can be renamed) and the agent, and holding the person's member id. The file
//! being there is the reservation, whatever it holds, so one cut short still counts. All are in one
//! folder, so one listing says who is reserved or fails: then nobody is given shared work or retired.

use std::collections::BTreeSet;
use std::time::Duration;

use crate::bridge::{BridgeError, KitchenBridge, KitchenStatus, Result, CALL_TIMEOUT};
use crate::quote::sh_quote;
use crate::store::Project;

/// Prints the `SWARM.AGENT` of each reserved agent on this Mac, nothing when there is no such
/// folder, and fails when they can't be listed. The slash makes a file in the folder's place fail.
pub const LIST: &str =
    r#"{ held=~/.yoke/reserved; { [ ! -e "$held" ] && [ ! -L "$held" ]; } || ls -A "$held/"; }"#;

/// How long a person's message waits to learn who is reserved, before it goes on as if all are.
pub(crate) const MESSAGE_WAITS: Duration = Duration::from_secs(5);

/// Who is reserved on one Mac, as listed just now.
pub(crate) struct Reserved(BTreeSet<String>);

impl Reserved {
    pub(crate) fn read(b: &KitchenBridge, host: &str) -> Result<Self> {
        Self::read_within(b, host, CALL_TIMEOUT)
    }

    pub(crate) fn read_within(b: &KitchenBridge, host: &str, timeout: Duration) -> Result<Self> {
        let out = b
            .run_script_until(host, LIST, timeout, &|| false)?
            .expect("never cancelled");
        if !out.success() {
            return Err(BridgeError::Failed(format!(
                "Which agents are reserved for one person can't be read: {}",
                out.stderr.trim()
            )));
        }
        Ok(Self(out.stdout.lines().map(str::to_string).collect()))
    }

    /// Whether `agent` of the swarm with the id `swarm` is kept for one person.
    pub(crate) fn has(&self, swarm: &str, agent: &str) -> bool {
        self.0.contains(&format!("{swarm}.{agent}"))
    }

    /// Every name kept in the swarm `swarm`, those of agents no longer in it included.
    pub(crate) fn names<'a>(&'a self, swarm: &'a str) -> impl Iterator<Item = &'a str> {
        (self.0.iter()).filter_map(move |f| f.strip_prefix(swarm)?.strip_prefix('.'))
    }
}

/// Reserve `to` on `host` for whoever `from` is reserved for, in one step: there is never a file
/// that names nobody. Fails when `from` isn't reserved any more or `to` is already.
pub(crate) fn carry(
    b: &KitchenBridge,
    host: &str,
    swarm: &str,
    from: &str,
    to: &str,
) -> Result<()> {
    let (from, to) = (file(swarm, from), file(swarm, to));
    change(b, host, &format!("ln {from} {to}"))
}

/// Forget the reservation of `agent`, which is no longer in the swarm.
pub(crate) fn forget(b: &KitchenBridge, host: &str, swarm: &str, agent: &str) -> Result<()> {
    change(b, host, &format!("rm -f {}", file(swarm, agent)))
}

fn file(swarm: &str, agent: &str) -> String {
    format!("~/.yoke/reserved/{}", sh_quote(&format!("{swarm}.{agent}")))
}

fn change(b: &KitchenBridge, host: &str, script: &str) -> Result<()> {
    let out = b.run_script(host, script)?;
    if out.success() {
        return Ok(());
    }
    Err(BridgeError::Failed(format!(
        "An agent's reservation can't be changed: {}",
        out.stderr.trim()
    )))
}

/// The project's swarm without its reserved agents: who shared work can go to.
pub(crate) fn others(b: &KitchenBridge, project: &Project) -> Result<KitchenStatus> {
    let mut swarm = b.status(project)?;
    let kept = Reserved::read(b, &project.kitchen.host)?;
    swarm
        .agents
        .retain(|a| !kept.has(&swarm.kitchen_id, &a.name));
    Ok(swarm)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    #[test]
    fn a_reservation_carries_to_another_agent_on_its_mac_and_is_forgotten() {
        for host in [LOCAL, "box"] {
            let rig = Rig::new();
            let dir = rig.dir.path().join(".yoke/reserved");
            let b = &rig.bridge;
            // Nobody is reserved: there is nothing to carry.
            carry(b, host, "i1", "eng", "eng-moved").unwrap_err();
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("i1.eng"), "m1").unwrap();
            std::fs::write(dir.join("i1.qa"), "m2").unwrap();
            carry(b, host, "i1", "eng", "eng-moved").unwrap();
            let kept = Reserved::read(b, host).unwrap();
            assert!(kept.has("i1", "eng") && kept.has("i1", "eng-moved"));
            // Another person's agent keeps its person.
            carry(b, host, "i1", "eng", "qa").unwrap_err();
            forget(b, host, "i1", "eng").unwrap();
            forget(b, host, "i1", "eng").unwrap();
            assert!(!dir.join("i1.eng").exists());
            let says = |name: &str| std::fs::read_to_string(dir.join(name)).unwrap();
            assert_eq!(says("i1.eng-moved"), "m1");
            assert_eq!(says("i1.qa"), "m2");
        }
    }
}
