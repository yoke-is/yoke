//! Moving agents paused on a usage limit to another signed-in account of the
//! same person, one agent at a time. The automatic watcher and the banner's
//! "Move paused agents" button both run [`move_next`]; each move is written to
//! `limit-moves.jsonl` with its old and new account labels (never an email or a
//! token), and is undone by moving the agent back the same way.
//!
//! Only Claude agents move: a Codex agent's conversation lives in its own
//! CODEX_HOME, and every Codex agent runs on this Mac's Codex login for now.

use crate::accounts::{self, AccountView};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::owners::Who;
use crate::store::Store;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::Write;

const LOG: &str = "limit-moves.jsonl";

/// An agent's usage on its account must be under this for it to take a moved agent.
const ROOM_BELOW: f64 = 80.0;

/// One agent as the planner sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct Cook {
    pub project: String,
    pub name: String,
    pub backend: Option<String>,
    /// Saved account id; `None` is this Mac's own login.
    pub account: Option<String>,
    /// Kitchen's pause reason, when it is paused.
    pub paused: Option<String>,
    /// The ticket it was working on.
    pub active: Option<String>,
    /// Whose agent it is; `None` when Yoke hasn't recorded one.
    pub owner: Option<Who>,
}

/// A move [`pick`] chose.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Move {
    pub project: String,
    pub cook: String,
    pub from: String,
    pub from_label: String,
    pub to: String,
    pub to_label: String,
    #[serde(default)]
    pub active: Option<String>,
}

/// Kitchen's pause reasons for a plan, spend or rate limit.
pub fn is_limit_pause(reason: &str) -> bool {
    let r = reason.to_ascii_lowercase();
    r.contains("limit")
}

fn account_of(c: &Cook) -> String {
    c.account
        .clone()
        .unwrap_or_else(|| accounts::default_id("claude"))
}

/// The share of its most-used window still running at `now`; `None` with no reading.
fn used(a: &AccountView, now: i64) -> Option<f64> {
    let m = a.meter.as_ref()?;
    Some(
        m.windows
            .iter()
            .filter(|w| w.resets_at > now)
            .map(|w| w.used_percent)
            .fold(0.0, f64::max),
    )
}

/// The next agent to move and where, or `None`. A candidate is a Claude agent
/// paused on a limit whose owner is `me`; it goes to another signed-in Claude
/// account with room (most room first, an unread one last), never one whose
/// agents are paused on a limit too, and never one whose signed-in email
/// changed from the one Yoke first saw there (someone else's login).
pub fn pick(cooks: &[Cook], accts: &[AccountView], me: Option<&Who>, now: i64) -> Option<Move> {
    let me = me?;
    let hit: Vec<&Cook> = cooks
        .iter()
        .filter(|c| c.paused.as_deref().is_some_and(is_limit_pause))
        .collect();
    let full: BTreeSet<String> = hit.iter().map(|c| account_of(c)).collect();
    let mut targets: Vec<(&AccountView, f64)> = accts
        .iter()
        .filter(|a| a.account.provider == "claude" && a.logged_in && a.warning.is_none())
        .filter(|a| !full.contains(&a.account.id))
        .filter_map(|a| match used(a, now) {
            Some(u) if u < ROOM_BELOW => Some((a, u)),
            Some(_) => None,
            None => Some((a, f64::INFINITY)),
        })
        .collect();
    targets.sort_by(|x, y| x.1.total_cmp(&y.1));
    let to = targets.first()?.0;
    let cook = hit.into_iter().find(|c| {
        c.backend.as_deref().unwrap_or("claude") == "claude"
            && c.owner.as_ref().is_some_and(|o| same_person(o, me))
    })?;
    let from = account_of(cook);
    let from_label = accts
        .iter()
        .find(|a| a.account.id == from)
        .map_or_else(|| from.clone(), |a| a.account.label.clone());
    Some(Move {
        project: cook.project.clone(),
        cook: cook.name.clone(),
        from,
        from_label,
        to: to.account.id.clone(),
        to_label: to.account.label.clone(),
        active: cook.active.clone(),
    })
}

/// A signed-in owner matches by Yoke account; with no sign-in, by this Mac's name.
fn same_person(a: &Who, b: &Who) -> bool {
    match (&a.user_id, &b.user_id) {
        (Some(x), Some(y)) => x == y,
        (None, None) => a.name == b.name,
        _ => false,
    }
}

/// The steps a move takes, so tests can run [`move_next`] without a kitchen.
pub trait Mover {
    /// Whether the global Stop is on.
    fn stopped(&self) -> bool;
    /// Agents (project, name) a person moved back, which the watcher leaves where they are.
    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        Ok(BTreeSet::new())
    }
    /// The planner's inputs, read now.
    fn read(&self) -> Result<(Vec<Cook>, Vec<AccountView>, Option<Who>)>;
    /// Move one agent; kitchen's own move when it has one, else clock-out, hire on the new
    /// account and a hand-off ticket.
    fn apply(&self, m: &Move) -> Result<()>;
    /// Record the move.
    fn log(&self, m: &Move, how: &str) -> Result<()>;
}

/// What [`move_next`] came to.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Outcome {
    Moved { moved: Move },
    Nothing,
    Stopped,
}

/// Move at most one paused agent. Stop is checked before reading and again just
/// before acting, so a Stop pressed meanwhile still prevents the move.
pub fn move_next(m: &dyn Mover, now: i64, how: &str) -> Result<Outcome> {
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let (mut cooks, accts, me) = m.read()?;
    // A person's Move back stands: only their own press of the button moves that agent again.
    if how == "auto" {
        let held = m.held()?;
        cooks.retain(|c| !held.contains(&(c.project.clone(), c.name.clone())));
    }
    let Some(mv) = pick(&cooks, &accts, me.as_ref(), now) else {
        return Ok(Outcome::Nothing);
    };
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    m.apply(&mv)?;
    m.log(&mv, how)?;
    Ok(Outcome::Moved { moved: mv })
}

/// Append one line to `limit-moves.jsonl`: when, how (`auto` or `button`), the
/// agent, and its old and new account by id and label.
pub fn log_move(store: &Store, m: &Move, how: &str, at: i64) -> Result<()> {
    let _g = store.lock();
    let line = serde_json::json!({
        "at": at, "how": how, "project": m.project, "cook": m.cook,
        "from": m.from, "from_label": m.from_label, "to": m.to, "to_label": m.to_label,
        "undo": format!("move {} back to {}", m.cook, m.from_label),
    });
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(store.dir().join(LOG))?;
    writeln!(f, "{line}")?;
    Ok(())
}

/// The latest move in the log, offered for Move back; one that is itself a move back isn't.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LastMove {
    pub at: i64,
    #[serde(flatten)]
    pub moved: Move,
}

/// The log's latest move, unless it was a move back. A line Yoke can't read is skipped.
pub fn last_move(store: &Store) -> Result<Option<LastMove>> {
    let text = match std::fs::read_to_string(store.dir().join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let Some(line) = text
        .lines()
        .rev()
        .find_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
    else {
        return Ok(None);
    };
    if line["how"] == "undo" {
        return Ok(None);
    }
    Ok(serde_json::from_value(line).ok())
}

/// Agents whose latest logged move is a move back.
pub fn moved_back(store: &Store) -> Result<BTreeSet<(String, String)>> {
    let text = match std::fs::read_to_string(store.dir().join(LOG)) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(e) => return Err(e.into()),
    };
    let mut latest = std::collections::BTreeMap::new();
    for v in text
        .lines()
        .filter_map(|l| serde_json::from_str::<serde_json::Value>(l).ok())
    {
        if let (Some(p), Some(c)) = (v["project"].as_str(), v["cook"].as_str()) {
            latest.insert((p.to_string(), c.to_string()), v["how"] == "undo");
        }
    }
    Ok(latest
        .into_iter()
        .filter(|(_, undo)| *undo)
        .map(|(k, _)| k)
        .collect())
}

/// Undo `last`: move its agent from the account it went to back to the one it left. A person
/// asks for this, so the old account needn't have room. Refused when the agent isn't on the new
/// account any more or isn't the signed-in person's; Stop prevents it like any move.
pub fn move_back(m: &dyn Mover, last: &Move) -> Result<Outcome> {
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    let (cooks, _, me) = m.read()?;
    let cook = cooks
        .iter()
        .find(|c| c.project == last.project && c.name == last.cook && account_of(c) == last.to)
        .ok_or_else(|| {
            failed(&format!(
                "{} isn't on \"{}\" any more",
                last.cook, last.to_label
            ))
        })?;
    let mine = matches!((&cook.owner, &me), (Some(o), Some(me)) if same_person(o, me));
    if !mine {
        return Err(failed(&format!("{} isn't your agent", last.cook)));
    }
    let back = Move {
        project: last.project.clone(),
        cook: last.cook.clone(),
        from: last.to.clone(),
        from_label: last.to_label.clone(),
        to: last.from.clone(),
        to_label: last.from_label.clone(),
        active: cook.active.clone(),
    };
    if m.stopped() {
        return Ok(Outcome::Stopped);
    }
    m.apply(&back)?;
    m.log(&back, "undo")?;
    Ok(Outcome::Moved { moved: back })
}

/// The ticket a re-hired agent starts with: what it replaces and where to pick up.
pub fn handoff_text(m: &Move) -> String {
    let work = m.active.as_deref().map_or_else(
        || "It had no open ticket.".to_string(),
        |t| format!("Its open ticket was {t}: read that ticket and its notes, then finish it."),
    );
    format!(
        "You take over from {cook}, which paused on the usage limit of account \"{from}\" and was moved to account \"{to}\". {work} Check the git worktree and beads it was using before changing anything.",
        cook = m.cook,
        from = m.from_label,
        to = m.to_label,
    )
}

/// Whether this kitchen has `kitchen move`.
pub fn has_kitchen_move(b: &KitchenBridge, host: &str, kitchen: &str) -> bool {
    b.kitchen_call(host, kitchen, &["move", "--help"])
        .is_ok_and(|h| h.contains("--account"))
}

/// The error a failed step gives the banner, without raw output.
pub fn failed(what: &str) -> BridgeError {
    BridgeError::Failed(format!("Yoke couldn't move the agent: {what}."))
}

/// Moves agents through the kitchens and records on this Mac.
pub struct Live<'a> {
    pub b: &'a KitchenBridge,
    pub stop: &'a crate::stop::Stop,
}

impl Mover for Live<'_> {
    fn stopped(&self) -> bool {
        self.stop.is_stopped()
    }

    fn held(&self) -> Result<BTreeSet<(String, String)>> {
        moved_back(self.b.store())
    }

    /// Agents of this Mac's projects (saved accounts are for agents on this Mac), with the
    /// account and owner Yoke recorded for each. The Concierge never moves.
    fn read(&self) -> Result<(Vec<Cook>, Vec<AccountView>, Option<Who>)> {
        let store = self.b.store();
        let mut cooks = Vec::new();
        let projects = store.load_projects()?.unwrap_or_default();
        for p in projects.iter().filter(|p| p.is_local()) {
            let Ok(mut st) = self.b.status(p) else {
                continue;
            };
            crate::hired_on::stamp(store, &p.id, &mut st)?;
            crate::owners::stamp(store, &p.id, &mut st, || None)?;
            cooks.extend(
                st.agents
                    .into_iter()
                    .filter(|a| a.role != "sous")
                    .map(|a| Cook {
                        project: p.id.clone(),
                        name: a.name,
                        backend: a.backend,
                        account: a.account,
                        paused: a.paused,
                        active: a.active,
                        owner: a.owner.map(|o| Who {
                            name: o.name,
                            user_id: o.user_id,
                        }),
                    }),
            );
        }
        let accts = accounts::list(store, &self.b.cook_usage())?;
        Ok((cooks, accts, crate::owners::current(self.b)))
    }

    fn apply(&self, m: &Move) -> Result<()> {
        let (b, store) = (self.b, self.b.store());
        let p = store.get_project(&m.project)?;
        let k = b.kitchen_of(&p)?;
        let to = accounts::saved_id(Some(&m.to));
        if has_kitchen_move(b, &k.host, &k.name) {
            // Kitchen resumes the same conversation on the new account once the agent is idle.
            b.kitchen_call(
                &k.host,
                &k.name,
                &["move", "--account", to.unwrap_or("-"), "--", &m.cook],
            )?;
            return crate::hired_on::hired(store, &m.project, &m.cook, to);
        }
        // Without kitchen's move, a new agent of the same name takes over on the other account.
        let full = b
            .kitchen_call(&k.host, &k.name, &["status", "--full"])
            .unwrap_or_default();
        let folder = rehire_folder(&full, &m.cook, &p.folder);
        let owner = crate::owners::current(b);
        crate::agents::clock_out(b, &p, &m.cook, true)?;
        if let crate::agents::Hire::Problem { message, .. } =
            crate::agents::hire(b, &p, &m.cook, &folder, "claude", Some(&m.to))?
        {
            return Err(failed(&format!(
                "{} was retired but not hired again: {message}",
                m.cook
            )));
        }
        crate::owners::hired(store, &m.project, &m.cook, owner)?;
        crate::hired_on::hired(store, &m.project, &m.cook, to)?;
        b.kitchen_call(
            &k.host,
            &k.name,
            &["ticket", "--", &m.cook, &handoff_text(m)],
        )?;
        Ok(())
    }

    fn log(&self, m: &Move, how: &str) -> Result<()> {
        log_move(self.b.store(), m, how, now_secs())
    }
}

/// Where a re-hired agent starts: the folder kitchen ran it in, from `kitchen status --full`,
/// else the project's own folder in Yoke's record (an older kitchen, or a status it can't give).
fn rehire_folder(status_full: &str, cook: &str, project_folder: &str) -> String {
    let v: serde_json::Value = serde_json::from_str(status_full).unwrap_or_default();
    v["agents"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|a| &a["agent"])
        .find(|a| a["name"] == cook)
        .and_then(|a| a["cwd"].as_str())
        .filter(|c| c.starts_with('/'))
        .unwrap_or(project_folder)
        .to_string()
}

/// The banner's button: move every limit-paused agent that has somewhere to go, one after
/// another, until none is left, Stop is pressed, or a move fails. Returns the moves made.
pub fn move_all(m: &dyn Mover, now: i64, most: usize) -> Result<Vec<Move>> {
    let mut done = Vec::new();
    for _ in 0..most {
        match move_next(m, now, "button")? {
            Outcome::Moved { moved } => done.push(moved),
            Outcome::Nothing | Outcome::Stopped => break,
        }
    }
    Ok(done)
}

/// Unix seconds now.
pub fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// How often the watcher looks for a limit-paused agent to move.
pub const WATCH_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

#[cfg(test)]
mod tests {
    use super::*;
    use crate::accounts::{Account, Meter, Window};
    use std::cell::{Cell, RefCell};

    const NOW: i64 = 1_000_000;

    fn me() -> Who {
        Who {
            name: "Dana".into(),
            user_id: Some("u1".into()),
        }
    }

    fn acct(id: &str, label: &str, used: Option<f64>) -> AccountView {
        AccountView {
            account: Account {
                id: id.into(),
                provider: "claude".into(),
                label: label.into(),
                dir: if id == "claude-default" {
                    String::new()
                } else {
                    format!("/acc/{id}")
                },
                expected_email: None,
                keychain: false,
            },
            logged_in: true,
            email: None,
            warning: None,
            meter: used.map(|u| Meter {
                windows: vec![Window {
                    name: "5h".into(),
                    used_percent: u,
                    resets_at: NOW + 3600,
                }],
                plan: None,
                as_of: NOW,
                source: "kitchen",
            }),
            tap: true,
            pending: false,
        }
    }

    fn cook(name: &str, account: Option<&str>, paused: Option<&str>, owner: Option<Who>) -> Cook {
        Cook {
            project: "p".into(),
            name: name.into(),
            backend: Some("claude".into()),
            account: account.map(str::to_string),
            paused: paused.map(str::to_string),
            active: Some("t1".into()),
            owner,
        }
    }

    const SPEND: &str = "rate_limit: You've hit your monthly spend limit";

    #[test]
    fn moves_a_limit_paused_agent_to_the_roomiest_other_account() {
        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(60.0)),
            acct("s", "Spare", Some(10.0)),
            acct("u", "Unread", None),
        ];
        let m = pick(
            &[cook("eng", None, Some(SPEND), Some(me()))],
            &accts,
            Some(&me()),
            NOW,
        )
        .unwrap();
        assert_eq!(
            (m.cook.as_str(), m.from.as_str(), m.to.as_str()),
            ("eng", "claude-default", "s")
        );
        assert_eq!(
            (m.from_label.as_str(), m.to_label.as_str()),
            ("Main", "Spare")
        );
    }

    #[test]
    fn never_moves_to_another_persons_account_or_someone_elses_agent() {
        let mut other_login = acct("w", "Work", Some(5.0));
        other_login.warning = Some("signed in as someone else".into());
        let accts = [acct("claude-default", "Main", Some(100.0)), other_login];
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), Some(me()))],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );

        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(5.0)),
        ];
        let guest = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), Some(guest))],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), None)],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );
        assert_eq!(
            pick(
                &[cook("eng", None, Some(SPEND), Some(me()))],
                &accts,
                None,
                NOW
            ),
            None
        );
    }

    #[test]
    fn skips_full_accounts_codex_agents_and_pauses_that_arent_limits() {
        let accts = [
            acct("claude-default", "Main", Some(100.0)),
            acct("w", "Work", Some(5.0)),
            acct("b", "Busy", Some(85.0)),
        ];
        // Work has an agent paused on its limit too, so it has no room whatever it reads.
        let both = [
            cook("eng", None, Some(SPEND), Some(me())),
            cook("qa", Some("w"), Some(SPEND), Some(me())),
        ];
        assert_eq!(pick(&both, &accts, Some(&me()), NOW), None);
        let mut codex = cook("cx", None, Some(SPEND), Some(me()));
        codex.backend = Some("codex".into());
        assert_eq!(pick(&[codex], &accts, Some(&me()), NOW), None);
        assert_eq!(
            pick(
                &[cook("eng", None, Some("waiting for login"), Some(me()))],
                &accts,
                Some(&me()),
                NOW
            ),
            None
        );
    }

    struct Fake {
        held: BTreeSet<(String, String)>,
        stop_after_read: bool,
        stop: Cell<bool>,
        applied: RefCell<Vec<Move>>,
        logged: RefCell<Vec<String>>,
    }

    impl Mover for Fake {
        fn stopped(&self) -> bool {
            self.stop.get()
        }
        fn held(&self) -> Result<BTreeSet<(String, String)>> {
            Ok(self.held.clone())
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<AccountView>, Option<Who>)> {
            if self.stop_after_read {
                self.stop.set(true);
            }
            Ok((
                vec![
                    cook("eng", None, Some(SPEND), Some(me())),
                    cook("qa", None, Some(SPEND), Some(me())),
                ],
                vec![
                    acct("claude-default", "Main", Some(100.0)),
                    acct("w", "Work", Some(5.0)),
                ],
                Some(me()),
            ))
        }
        fn apply(&self, m: &Move) -> Result<()> {
            self.applied.borrow_mut().push(m.clone());
            Ok(())
        }
        fn log(&self, m: &Move, how: &str) -> Result<()> {
            self.logged
                .borrow_mut()
                .push(format!("{how} {} {}->{}", m.cook, m.from_label, m.to_label));
            Ok(())
        }
    }

    fn fake(stopped: bool, stop_after_read: bool) -> Fake {
        Fake {
            held: BTreeSet::new(),
            stop_after_read,
            stop: Cell::new(stopped),
            applied: RefCell::default(),
            logged: RefCell::default(),
        }
    }

    #[test]
    fn moves_one_agent_at_a_time_and_logs_it() {
        let f = fake(false, false);
        let out = move_next(&f, NOW, "auto").unwrap();
        assert!(matches!(out, Outcome::Moved { .. }));
        assert_eq!(f.applied.borrow().len(), 1);
        assert_eq!(*f.logged.borrow(), ["auto eng Main->Work"]);
    }

    #[test]
    fn stop_halts_it_before_reading_and_before_acting() {
        let f = fake(true, false);
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Stopped);
        let f = fake(false, true);
        assert_eq!(move_next(&f, NOW, "button").unwrap(), Outcome::Stopped);
        assert!(f.applied.borrow().is_empty());
        assert!(f.logged.borrow().is_empty());
    }

    #[test]
    fn the_watcher_leaves_an_agent_someone_moved_back_but_the_button_still_moves_it() {
        let mut f = fake(false, false);
        f.held = [
            ("p".to_string(), "eng".to_string()),
            ("p".to_string(), "qa".to_string()),
        ]
        .into();
        assert_eq!(move_next(&f, NOW, "auto").unwrap(), Outcome::Nothing);
        assert!(matches!(
            move_next(&f, NOW, "button").unwrap(),
            Outcome::Moved { .. }
        ));
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = eng_to_work();
        log_move(&store, &m, "auto", NOW).unwrap();
        assert!(moved_back(&store).unwrap().is_empty());
        let back = Move {
            from: m.to.clone(),
            to: m.from.clone(),
            ..m.clone()
        };
        log_move(&store, &back, "undo", NOW + 1).unwrap();
        assert_eq!(
            moved_back(&store).unwrap(),
            [("p".to_string(), "eng".to_string())].into()
        );
        log_move(&store, &m, "button", NOW + 2).unwrap();
        assert!(moved_back(&store).unwrap().is_empty());
    }

    #[test]
    fn the_button_moves_agents_one_after_another_and_stops_when_nothing_is_left() {
        let f = fake(false, false);
        // The fake keeps reporting both agents paused on Main; each pass moves the first one.
        let done = move_all(&f, NOW, 2).unwrap();
        assert_eq!(done.len(), 2);
        assert_eq!(
            *f.logged.borrow(),
            ["button eng Main->Work", "button eng Main->Work"]
        );
        let f = fake(true, false);
        assert!(move_all(&f, NOW, 5).unwrap().is_empty());
    }

    /// A mover whose only agent already sits on Work, as a move left it.
    struct Moved {
        owner: Option<Who>,
        stop: Cell<bool>,
        applied: RefCell<Vec<Move>>,
        logged: RefCell<Vec<String>>,
    }

    impl Mover for Moved {
        fn stopped(&self) -> bool {
            self.stop.get()
        }
        fn read(&self) -> Result<(Vec<Cook>, Vec<AccountView>, Option<Who>)> {
            Ok((
                vec![cook("eng", Some("w"), None, self.owner.clone())],
                vec![
                    acct("claude-default", "Main", Some(100.0)),
                    acct("w", "Work", Some(5.0)),
                ],
                Some(me()),
            ))
        }
        fn apply(&self, m: &Move) -> Result<()> {
            self.applied.borrow_mut().push(m.clone());
            Ok(())
        }
        fn log(&self, m: &Move, how: &str) -> Result<()> {
            self.logged
                .borrow_mut()
                .push(format!("{how} {} {}->{}", m.cook, m.from_label, m.to_label));
            Ok(())
        }
    }

    fn moved(owner: Option<Who>, stopped: bool) -> Moved {
        Moved {
            owner,
            stop: Cell::new(stopped),
            applied: RefCell::default(),
            logged: RefCell::default(),
        }
    }

    fn eng_to_work() -> Move {
        Move {
            project: "p".into(),
            cook: "eng".into(),
            from: "claude-default".into(),
            from_label: "Main".into(),
            to: "w".into(),
            to_label: "Work".into(),
            active: None,
        }
    }

    #[test]
    fn move_back_returns_the_agent_to_its_old_account_even_when_that_one_is_full() {
        let f = moved(Some(me()), false);
        let out = move_back(&f, &eng_to_work()).unwrap();
        let Outcome::Moved { moved } = out else {
            panic!("not moved: {out:?}")
        };
        assert_eq!(
            (moved.from.as_str(), moved.to.as_str()),
            ("w", "claude-default")
        );
        assert_eq!(*f.logged.borrow(), ["undo eng Work->Main"]);
    }

    #[test]
    fn move_back_is_refused_for_someone_elses_agent_an_agent_no_longer_there_and_while_stopped() {
        let guest = Who {
            name: "Sam".into(),
            user_id: Some("u2".into()),
        };
        assert!(move_back(&moved(Some(guest), false), &eng_to_work()).is_err());
        let mut gone = eng_to_work();
        gone.cook = "qa".into();
        assert!(move_back(&moved(Some(me()), false), &gone).is_err());
        let f = moved(Some(me()), true);
        assert_eq!(move_back(&f, &eng_to_work()).unwrap(), Outcome::Stopped);
        assert!(f.applied.borrow().is_empty());
    }

    #[test]
    fn the_last_move_is_offered_until_it_is_moved_back() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        assert_eq!(last_move(&store).unwrap(), None);
        let m = eng_to_work();
        log_move(&store, &m, "auto", NOW).unwrap();
        assert_eq!(
            last_move(&store).unwrap(),
            Some(LastMove {
                at: NOW,
                moved: m.clone()
            })
        );
        let back = Move {
            from: m.to.clone(),
            from_label: m.to_label.clone(),
            to: m.from.clone(),
            to_label: m.from_label.clone(),
            ..m
        };
        log_move(&store, &back, "undo", NOW + 5).unwrap();
        assert_eq!(last_move(&store).unwrap(), None);
    }

    #[test]
    fn a_rehired_agent_starts_in_its_own_folder_else_the_projects() {
        let full = r#"{"agents":[{"agent":{"name":"eng","cwd":"/work/app-wt"}},{"agent":{"name":"qa","cwd":null}}]}"#;
        assert_eq!(rehire_folder(full, "eng", "/work/app"), "/work/app-wt");
        assert_eq!(rehire_folder(full, "qa", "/work/app"), "/work/app");
        assert_eq!(rehire_folder(full, "gone", "/work/app"), "/work/app");
        assert_eq!(rehire_folder("", "eng", "/work/app"), "/work/app");
    }

    #[test]
    fn the_log_names_accounts_by_label_and_says_how_to_undo() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        let m = pick(
            &[cook("eng", None, Some(SPEND), Some(me()))],
            &[
                acct("claude-default", "Main", Some(100.0)),
                acct("w", "Work", Some(5.0)),
            ],
            Some(&me()),
            NOW,
        )
        .unwrap();
        log_move(&store, &m, "auto", NOW).unwrap();
        let text = std::fs::read_to_string(dir.path().join(LOG)).unwrap();
        let v: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(v["from_label"], "Main");
        assert_eq!(v["to_label"], "Work");
        assert_eq!(v["undo"], "move eng back to Main");
        assert!(handoff_text(&m).contains("Its open ticket was t1"));
    }
}
