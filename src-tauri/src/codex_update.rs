//! Codex's optional update menu, which can stop an agent's window from starting. Kitchen gives
//! Codex no setting to turn it off when it opens the window, so Yoke picks Skip there: only on that
//! exact menu, once each time it comes up. Skip installs nothing and saves nothing, so Codex offers
//! the update again at its next start. Any other screen is left for the person.

use crate::agents::{peek, Screen};
use crate::bridge::{KitchenBridge, Result};
use crate::store::Project;
use regex::Regex;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

/// The option only this menu has: kitchen presses only while it is on screen.
const ONLY_HERE: &str = "3. Skip until next version";
const SKIP: &str = "2";
/// How long a skipped agent gets to check in with kitchen: `CHECKS` reads, `WAIT` apart.
const CHECKS: usize = 10;
const WAIT: Duration = Duration::from_millis(if cfg!(test) { 1 } else { 500 });

/// The last hold a skip was tried for, by (data folder, project, agent), as when kitchen says the
/// hold began: each start that stops at the menu is a new one. An agent's own is locked through a
/// skip, so the window's read and the phone's never both press.
type Tried = HashMap<(std::path::PathBuf, String, String), Arc<Mutex<Option<u64>>>>;
static TRIED: LazyLock<Mutex<Tried>> = LazyLock::new(Mutex::default);

/// Whether `lines` end in Codex's update menu, word for word, with its cursor still on the first
/// option (someone who moved it is answering it).
fn is_menu(lines: &[String]) -> bool {
    static MENU: LazyLock<[Regex; 6]> = LazyLock::new(|| {
        [
            r"^Update available · \d+\.\d+\.\d+ → \d+\.\d+\.\d+$",
            r"^Release notes: https://github\.com/openai/codex/releases/latest$",
            r"^› 1\. Update now \(runs `[^`]+`\)$",
            r"^2\. Skip$",
            r"^3\. Skip until next version$",
            r"^enter continue · esc skip$",
        ]
        .map(|r| Regex::new(r).expect("valid"))
    });
    let mut last = lines
        .iter()
        .rev()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty());
    MENU.iter()
        .rev()
        .all(|want| last.next().is_some_and(|l| want.is_match(l)))
}

/// When kitchen began holding `cook`, if it is a Codex agent that hasn't finished starting.
fn held_since(b: &KitchenBridge, project: &Project, cook: &str) -> Option<u64> {
    let status = b.status(project).ok()?;
    let a = status.agents.iter().find(|a| a.name == cook)?;
    let hold = a.blocked.as_ref()?;
    (a.backend.as_deref() == Some("codex") && hold["id"] == "startup")
        .then(|| hold["since"].as_u64())?
}

/// `cook`'s screen, past Codex's update menu when that is what stops it from starting. A menu that
/// stays up after Skip comes back as it is, for the person, and isn't pressed again.
pub(crate) fn screen(b: &KitchenBridge, project: &Project, cook: &str) -> Result<Screen> {
    let first = peek(b, project, cook, false)?;
    if !is_menu(&first.lines) {
        return Ok(first);
    }
    let key = (
        b.store().dir().to_path_buf(),
        project.id.clone(),
        cook.to_string(),
    );
    let mine = {
        let mut all = TRIED.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(all.entry(key).or_default())
    };
    let mut tried = mine.lock().unwrap_or_else(|e| e.into_inner());
    // Another read may have skipped it, or the person answered, while this one waited.
    let now = peek(b, project, cook, false)?;
    if !is_menu(&now.lines) {
        return Ok(now);
    }
    let Some(since) = held_since(b, project, cook) else {
        return Ok(now);
    };
    // The reads above can take a while on another Mac, so Stop is checked last.
    if *tried == Some(since) || crate::remote_recovery::running(b).is_err() {
        return Ok(now);
    }
    *tried = Some(since);
    let k = b.kitchen_of(project)?;
    let expect = format!("--expect={ONLY_HERE}");
    let log = |what: &str| {
        crate::report::record(&format!(
            "yoke: Codex's update menu stopped {cook} from starting in {}: {what}",
            project.name
        ));
    };
    if let Err(e) = b.kitchen_call(&k.host, &k.name, &["press", &expect, "--", cook, SKIP]) {
        log(&format!("couldn't press Skip ({e})"));
        return Ok(now);
    }
    // A key sent isn't an agent started: it has when kitchen stops holding it.
    let mut after = now;
    for _ in 0..CHECKS {
        std::thread::sleep(WAIT);
        // A read that fails says nothing about the menu, so the last one stands.
        let Ok(s) = peek(b, project, cook, false) else {
            continue;
        };
        after = s;
        if !is_menu(&after.lines) && matches!(after.state.as_str(), "idle" | "busy") {
            break;
        }
    }
    if is_menu(&after.lines) {
        log("pressed Skip, but the menu is still up");
        return Ok(after);
    }
    log(if matches!(after.state.as_str(), "idle" | "busy") {
        "pressed Skip, and it started. No update was installed"
    } else {
        "pressed Skip and the menu closed, but it hasn't checked in yet"
    });
    Ok(after)
}

#[cfg(test)]
#[path = "codex_update_tests.rs"]
mod tests;
