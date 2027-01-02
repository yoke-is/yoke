//! A project's agents beyond `kitchen status`: what's on a cook's screen
//! (`kitchen peek`), typing a line into it (`kitchen type` + `press Enter`),
//! the plain-English brief for the live view's header, and the display names
//! the human gives cooks (kept in Yoke's `agents.json`; kitchen names never
//! change).

use crate::account_launch;
use crate::accounts;
use crate::asks::{self, Ask};
use crate::bridge::{BridgeError, IfIdle, KitchenBridge, Result};
use crate::quote::{sh_join, sh_quote};
use crate::store::{read_json, write_json, Project, Store, LOCAL};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

const FILE: &str = "agents.json";
/// Longest summary shown for a ticket or report.
const SUMMARY_CHARS: usize = 90;
/// Longest `--expect` text taken from the screen.
const EXPECT_CHARS: usize = 40;
/// Longest line the live view will type.
pub(crate) const MAX_LINE: usize = 500;

/// Project id → cook name → display name.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Aliases {
    #[serde(default)]
    pub projects: BTreeMap<String, BTreeMap<String, String>>,
}

pub fn load_aliases(store: &Store) -> Result<Aliases> {
    Ok(read_json(&store.dir().join(FILE))?.unwrap_or_default())
}

/// Set (or, with a blank name, clear) the display name of `cook` in `project`.
pub fn set_alias(store: &Store, project: &str, cook: &str, alias: &str) -> Result<Aliases> {
    check_cook(cook)?;
    let alias = alias.trim();
    if alias.chars().count() > 40 || alias.contains('\n') {
        return Err(BridgeError::Invalid(
            "A name is one line of at most 40 characters.".into(),
        ));
    }
    let _g = store.lock();
    let mut a = load_aliases(store)?;
    let names = a.projects.entry(project.to_string()).or_default();
    if alias != cook && names.get(cook).is_none_or(|had| had != alias) {
        crate::preamble::refuse_help(alias)?;
    }
    if alias.is_empty() || alias == cook {
        names.remove(cook);
    } else {
        names.insert(cook.to_string(), alias.to_string());
    }
    if names.is_empty() {
        a.projects.remove(project);
    }
    write_json(&store.dir().join(FILE), &a)?;
    Ok(a)
}

/// Forget a removed project's names.
pub fn forget_project(store: &Store, project: &str) -> Result<()> {
    let _g = store.lock();
    let mut a = load_aliases(store)?;
    if a.projects.remove(project).is_some() {
        write_json(&store.dir().join(FILE), &a)?;
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Screen {
    #[serde(default)]
    pub state: String,
    pub lines: Vec<String>,
}

/// What typing a line did: typed and sent, or typed but Enter failed (`detail`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Typed {
    pub sent: bool,
    pub detail: Option<String>,
    /// The failed Enter's error kind (`timeout`, `unreachable`, …), as the UI gets for errors.
    pub kind: Option<String>,
}

fn error_kind(e: &BridgeError) -> String {
    serde_json::to_value(e)
        .ok()
        .and_then(|v| v.get("kind").and_then(|k| k.as_str()).map(str::to_string))
        .unwrap_or_else(|| "failed".into())
}

/// The live view's header facts: each active ticket's first line and each
/// cook's last report's first line.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Brief {
    pub tickets: BTreeMap<String, String>,
    pub last_reports: BTreeMap<String, String>,
    /// Cooks whose released turn still runs, which plain `status` shows as idle.
    pub released: Vec<String>,
}

/// Cook names are kitchen's: letters, digits, `-` and `_`.
pub(crate) fn check_cook(name: &str) -> Result<()> {
    if !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        Ok(())
    } else {
        Err(BridgeError::Invalid(format!("bad agent name: {name:?}")))
    }
}

pub fn peek(b: &KitchenBridge, project: &Project, cook: &str, full: bool) -> Result<Screen> {
    check_cook(cook)?;
    let k = b.kitchen_of(project)?;
    let mut args = vec!["peek"];
    if full {
        args.push("--full");
    }
    args.extend(["--", cook]);
    parse_screen(&b.kitchen_call(&k.host, &k.name, &args)?)
}

/// What was said to and by `cook` since cursor `since` (`kitchen transcript`), or its whole screen
/// when its kitchen predates that command. Any other failure is an error, never the screen, which
/// can show tool output.
pub fn session(
    b: &KitchenBridge,
    project: &Project,
    cook: &str,
    since: Option<&str>,
) -> Result<crate::transcripts::Read> {
    check_cook(cook)?;
    let k = b.kitchen_of(project)?;
    let mut args = vec!["transcript"];
    if let Some(cursor) = since {
        args.extend(["--since", cursor]);
    }
    args.extend(["--", cook]);
    match b.kitchen_call(&k.host, &k.name, &args) {
        Ok(out) => serde_json::from_str::<crate::transcripts::Turns>(&out)
            .map(|turns| {
                crate::transcripts::Read::Turns(crate::transcripts::Turns {
                    since: since.map(Into::into),
                    ..turns
                })
            })
            .map_err(|e| BridgeError::Parse(format!("kitchen transcript: {e}"))),
        Err(e) if without_transcripts(&e) => Ok(peek(b, project, cook, true)?.lines.into()),
        Err(e) => Err(e),
    }
}

/// What a kitchen that predates `kitchen transcript` says: its CLI doesn't know the command, or a
/// newer CLI says so for an older running supervisor.
fn without_transcripts(e: &BridgeError) -> bool {
    let m = e.to_string();
    m.contains("unrecognized subcommand 'transcript'") || m.contains("does not support transcripts")
}

pub fn brief(b: &KitchenBridge, project: &Project) -> Result<Brief> {
    let k = b.kitchen_of(project)?;
    parse_brief(&b.kitchen_call(&k.host, &k.name, &["status", "--full"])?)
}

/// Who sees the agent's screen when a line is typed into it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Typing {
    /// Nobody is looking at it (a steer from the chat): a line and Enter typed over a
    /// question would answer it, so a permission the person never read could be granted.
    /// Refused while the screen shows a question or the agent is blocked.
    Unseen,
    /// The person is looking at the screen in the live view and types what they mean, an
    /// answer included.
    Seen,
}

/// Whether `lines` end in a question a typed line would answer and Escape would decline: an
/// option prompt, or a `(y/n)`-style question.
pub(crate) fn at_question(lines: &[String]) -> bool {
    crate::asks::prompt(lines).is_some() || yes_no_question(lines)
}

/// A `(y/n)`-style question among the screen's last lines, which a typed line would answer.
/// Lines below the question, such as an input box and a footer, can take several. Output that
/// only mentions y/n also matches: refusing to type is the safe side of that mistake.
fn yes_no_question(lines: &[String]) -> bool {
    static YES_NO: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let re = YES_NO.get_or_init(|| regex::Regex::new(r"(?i)\b(y|yes)\s*/\s*(n|no)\b").unwrap());
    lines
        .iter()
        .rev()
        .filter(|l| !l.trim().is_empty())
        .take(10)
        .any(|l| re.is_match(l))
}

/// How the person's own name for `cook` in `project` reads, else its kitchen name.
pub(crate) fn cook_label(b: &KitchenBridge, project: &Project, cook: &str) -> Result<String> {
    Ok(load_aliases(b.store())?
        .projects
        .get(&project.id)
        .and_then(|names| names.get(cook))
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| cook.to_string()))
}

/// Type `text` into `cook` and press Enter. Kitchen types only while an
/// expected text is on screen, so a line just read from the screen is the
/// expectation. `Typing::Unseen` refuses, before any key, when that screen
/// can't be read, shows a question or belongs to a blocked agent: each
/// refusal is worded for the person. Best effort: a question drawn after the
/// read and before the typing isn't seen.
pub fn type_line(
    b: &KitchenBridge,
    project: &Project,
    cook: &str,
    text: &str,
    typing: Typing,
) -> Result<Typed> {
    check_cook(cook)?;
    let text = text.trim();
    if text.is_empty() {
        return Err(BridgeError::Invalid("Nothing to type.".into()));
    }
    if text.contains(['\n', '\r']) || text.chars().count() > MAX_LINE {
        return Err(BridgeError::Invalid(format!(
            "Type one line of at most {MAX_LINE} characters."
        )));
    }
    let k = b.kitchen_of(project)?;
    // No retry: a failed call may still have typed, and a second try would
    // type the line twice.
    let screen = b
        .kitchen_call(&k.host, &k.name, &["peek", "--", cook])
        .and_then(|out| parse_screen(&out));
    if typing == Typing::Unseen {
        let label = || cook_label(b, project, cook).unwrap_or_else(|_| cook.to_string());
        match &screen {
            Err(e) => {
                eprintln!(
                    "yoke: couldn't read {cook}'s screen in {} before typing: {e}",
                    project.id
                );
                return Err(BridgeError::Refused(format!(
                    "Couldn't read {}'s screen, so nothing was typed. Try again.",
                    label()
                )));
            }
            Ok(s) if s.state == "blocked" || at_question(&s.lines) => {
                return Err(BridgeError::Refused(format!(
                    "{} is waiting on a question or is blocked, so a typed line could answer it. Answer it first.",
                    label()
                )));
            }
            Ok(_) => {}
        }
    }
    let screen = screen?;
    let Some(expect) = expectation(&screen.lines, cook) else {
        return Err(BridgeError::NotDelivered(format!(
            "{cook}'s screen is empty."
        )));
    };
    // `--expect=…` keeps a value that starts with `-` a value.
    b.kitchen_call(
        &k.host,
        &k.name,
        &["type", &format!("--expect={expect}"), "--", cook, text],
    )?;
    let typed = tail(text, EXPECT_CHARS);
    // The line is in the agent's input now; an Enter that fails is reported
    // as such, not as a failure to type (which would invite typing it again).
    Ok(
        match b.kitchen_call(
            &k.host,
            &k.name,
            &["press", &format!("--expect={typed}"), "--", cook, "Enter"],
        ) {
            Ok(_) => Typed {
                sent: true,
                detail: None,
                kind: None,
            },
            Err(e) => Typed {
                sent: false,
                detail: Some(e.to_string()),
                kind: Some(error_kind(&e)),
            },
        },
    )
}

/// `kitchen clock-out` a cook, working or not. `warned`: the human was told
/// what retiring it loses; without that, a cook that has work now (the
/// window's status may be old) is refused, so it can ask again. The sous (the
/// Concierge) is never retired.
pub fn clock_out(b: &KitchenBridge, project: &Project, cook: &str, warned: bool) -> Result<()> {
    let idle = check_retire(b, project, cook, warned)?;
    // Kitchen's own check takes only an idle cook, so a paused or exited one goes without it.
    if idle && !warned {
        if clock_out_idle(b, project, cook, &|| false)? {
            return Ok(());
        }
        return Err(BridgeError::Invalid(format!(
            "{cook} just got work, or a turn it was released from still runs. Try again once that ends."
        )));
    }
    let k = b.kitchen_of(project)?;
    b.kitchen_call(&k.host, &k.name, &["clock-out", "--", cook])?;
    Ok(())
}

/// Clocks out `cook`, which the caller has just checked with `check_idle` or `check_retire`.
/// False when Kitchen says it isn't idle after all. A Kitchen too old to say is asked for its
/// status once more, and `held` (a Stop or Keep) read again after it: false when that kept the cook.
pub(crate) fn clock_out_idle(
    b: &KitchenBridge,
    project: &Project,
    cook: &str,
    held: &dyn Fn() -> bool,
) -> Result<bool> {
    let k = b.kitchen_of(project)?;
    match b.clock_out_if_idle(&k.host, &k.name, cook)? {
        IfIdle::Retired => return Ok(true),
        IfIdle::NotIdle => return Ok(false),
        IfIdle::TooOld => {}
    }
    check_idle(b, project, cook)?;
    if held() {
        return Ok(false);
    }
    b.kitchen_call(&k.host, &k.name, &["clock-out", "--", cook])?;
    Ok(true)
}

/// Refuses unless `cook` is an agent of this swarm, other than the Concierge, with no work now.
pub(crate) fn check_idle(b: &KitchenBridge, project: &Project, cook: &str) -> Result<()> {
    check_retire(b, project, cook, false).map(drop)
}

/// Whether `cook`, which may be retired, reads as idle.
fn check_retire(b: &KitchenBridge, project: &Project, cook: &str, warned: bool) -> Result<bool> {
    check_cook(cook)?;
    match b.status(project)?.agents.iter().find(|a| a.name == cook) {
        None => Err(BridgeError::Invalid(format!("{cook} isn't in this swarm."))),
        Some(a) if a.role == "sous" => Err(BridgeError::Invalid(
            "The Concierge can't be retired.".into(),
        )),
        Some(a)
            if !warned
                && (a.state == "busy" || a.active.is_some() || a.queued.unwrap_or(0) > 0) =>
        {
            Err(BridgeError::Invalid(format!(
                "{cook} has work now: look again before retiring it."
            )))
        }
        Some(a) => Ok(a.state == "idle"),
    }
}

/// What hiring a cook from Add agent came to: hired (it starts in the
/// background), or something the human can fix first, in plain words. A fix
/// Yoke can make itself names its Host setup step; otherwise `commands` lists
/// what to run in Terminal, one command each.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Hire {
    Hired,
    Problem {
        message: String,
        commands: Vec<&'static str>,
        setup: Option<&'static str>,
    },
}

/// Runtimes Add agent offers, as kitchen's `--backend` names them.
const HIRE_BACKENDS: [&str; 2] = ["claude", "codex"];

/// Exit codes of [`HIRE_CHECK`].
const NO_FOLDER: i32 = 10;
const NO_RUNTIME: i32 = 11;
const SIGNED_OUT: i32 = 12;

/// Run on the kitchen's host before hiring, with `$1` the backend and `$2` the
/// folder: is the folder there, is the runtime installed (on the PATH Yoke
/// gives kitchen, else the login shell's) and, unless `$3` says the cook runs on
/// a saved account, signed in. Signed out is only
/// what the runtime itself says; a status it can't give lets the hire go on.
pub(crate) const HIRE_CHECK: &str = r#"[ -d "$2" ] || exit 10
p=$(command -v "$1" 2>/dev/null)
case "$p" in /*) ;; *) p=$("${SHELL:-/bin/zsh}" -lc "command -v $1" 2>/dev/null </dev/null | grep '^/' | tail -n 1) ;; esac
case "$p" in /*) ;; *) exit 11 ;; esac
printf 'runtime=%s\n' "$p"
[ -n "$3" ] && exit 0
case "$1" in
  codex) s=$("$p" login status 2>&1 </dev/null) ;;
  *) s=$("$p" auth status 2>&1 </dev/null) ;;
esac
printf '%s\n' "$s" | grep -Eiq 'not logged in|"loggedIn"[[:space:]]*:[[:space:]]*false' && exit 12
exit 0
"#;

/// Start a new cook in `project`'s kitchen with the default instructions
/// ([`crate::instructions::hire`]), after checking what would make it fail in a way
/// the human can fix. `account` is a saved account's id (see [`crate::accounts`]); none,
/// or this Mac's own login, hires on that login. `profile` carries the model and effort
/// Add agent chose ([`crate::agent_models::profile`]).
pub fn hire(
    b: &KitchenBridge,
    project: &Project,
    name: &str,
    folder: &str,
    backend: &str,
    account: Option<&str>,
    profile: &Profile,
) -> Result<Hire> {
    let to = (name, folder, backend, account);
    hire_if(b, project, to, profile, &|| Ok(()))
}

/// [`hire`], unless `may_start`, asked once every check has passed and just before kitchen starts
/// the cook, says why not.
pub(crate) fn hire_if(
    b: &KitchenBridge,
    project: &Project,
    (name, folder, backend, account): (&str, &str, &str, Option<&str>),
    profile: &Profile,
    may_start: &dyn Fn() -> Result<()>,
) -> Result<Hire> {
    // Not for `hire_as`: a replacement is the same agent, and may take its old name back.
    if let Err(e) = crate::preamble::refuse_help(name) {
        return Ok(Hire::Problem {
            message: e.to_string(),
            commands: vec![],
            setup: None,
        });
    }
    let hire = hire_in(
        b,
        project,
        (name, folder, backend, account),
        profile,
        &account_launch::kitchen_root(),
        account_launch::has_live_token,
        may_start,
    )?;
    // A new agent follows Settings, whatever an earlier agent of its name was set to. Not for
    // `hire_as`: a replacement on another account is the same agent, and keeps its setting.
    if hire == Hire::Hired {
        if let Err(e) = crate::agent_autonomy::forget(b.store().dir(), &project.id, name) {
            eprintln!("yoke: couldn't clear {name}'s earlier autonomy: {e}");
        }
    }
    Ok(hire)
}

/// How a cook starts besides its name, folder and account: the model and effort Add agent
/// chose or, for a Claude cook taking over from another, the other's kitchen role, model and
/// effort, or its own instructions.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Profile {
    /// A role in kitchen's roles folder, which brings its own instructions.
    pub role: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// Instructions to start with in place of the default, when there is no `role`.
    pub instructions: Option<String>,
}

/// [`hire`] of a Claude cook started as `profile` says.
pub fn hire_as(
    b: &KitchenBridge,
    project: &Project,
    name: &str,
    folder: &str,
    account: Option<&str>,
    profile: &Profile,
) -> Result<Hire> {
    hire_in(
        b,
        project,
        (name, folder, "claude", account),
        profile,
        &account_launch::kitchen_root(),
        account_launch::has_live_token,
        &|| Ok(()),
    )
}

/// Whose name is being changed, so [`name_taken_by`] doesn't count their own names against them.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Renaming<'a> {
    /// The agent with this kitchen name.
    Agent(&'a str),
    /// The project's Concierge (the swarm's `sous`).
    Concierge,
}

/// Whether `name` already means someone in `project`, ignoring case: a Concierge or an `@project`
/// handle (any project's, since those are found first), an agent in `roster` or its display name,
/// or a connected session.
pub(crate) fn name_taken(
    store: &Store,
    project: &Project,
    roster: &[crate::bridge::AgentState],
    name: &str,
) -> Result<bool> {
    name_taken_by(store, project, roster, name, None)
}

/// [`name_taken`], leaving out the names of whoever is `renaming`.
pub(crate) fn name_taken_by(
    store: &Store,
    project: &Project,
    roster: &[crate::bridge::AgentState],
    name: &str,
    renaming: Option<Renaming>,
) -> Result<bool> {
    let concierge = renaming == Some(Renaming::Concierge);
    let aliases = load_aliases(store)?;
    let aliases = aliases.projects.get(&project.id);
    let projects = store.load_projects()?.unwrap_or_default();
    let reserved_project = projects.iter().any(|p| {
        let handle = p
            .name
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        let own_chief = concierge && p.id == project.id;
        (!own_chief && name.eq_ignore_ascii_case(&p.chief)) || name.eq_ignore_ascii_case(&handle)
    });
    let session = crate::session_members::names(store, &project.id)
        .iter()
        .any(|s| s.eq_ignore_ascii_case(name));
    let concierge_name = name.eq_ignore_ascii_case(crate::bridge::CHIEF_OF_STAFF)
        || name.eq_ignore_ascii_case("Concierge")
        || name.eq_ignore_ascii_case(&project.chief);
    Ok((concierge_name && !concierge)
        || reserved_project
        || session
        || roster.iter().any(|a| {
            let own = match renaming {
                Some(Renaming::Agent(cook)) => a.name == cook,
                Some(Renaming::Concierge) => a.name == crate::bridge::CHIEF_OF_STAFF,
                None => false,
            };
            !own && (a.name.eq_ignore_ascii_case(name)
                || aliases
                    .and_then(|aliases| aliases.get(&a.name))
                    .is_some_and(|alias| alias.eq_ignore_ascii_case(name)))
        }))
}

/// The project's agents, or when its swarm can't be read, every agent Yoke keeps a display name for
/// there: renaming works while a swarm is unreachable and keeps clear of the names Yoke has. An
/// agent with no display name isn't known then, so its kitchen name isn't checked.
fn roster_for_rename(
    b: &KitchenBridge,
    project: &Project,
) -> Result<Vec<crate::bridge::AgentState>> {
    if let Ok(status) = b.status(project) {
        return Ok(status.agents);
    }
    let aliases = load_aliases(b.store())?;
    Ok(aliases
        .projects
        .get(&project.id)
        .into_iter()
        .flat_map(|names| names.keys())
        .map(|cook| crate::bridge::AgentState {
            name: cook.clone(),
            ..Default::default()
        })
        .collect())
}

/// Give `cook` in `project` the display name `alias` (blank goes back to its kitchen name), refusing
/// a name someone else in the project already has.
pub fn rename(b: &KitchenBridge, project: &Project, cook: &str, alias: &str) -> Result<Aliases> {
    check_cook(cook)?;
    let wanted = alias.trim();
    if !wanted.is_empty() {
        let roster = roster_for_rename(b, project)?;
        let renaming = Some(Renaming::Agent(cook));
        if name_taken_by(b.store(), project, &roster, wanted, renaming)? {
            return Err(BridgeError::Invalid(name_taken_text(wanted)));
        }
    }
    set_alias(b.store(), &project.id, cook, wanted)
}

/// Name `project`'s Concierge `chief` (blank goes back to "Concierge"), refusing a name someone
/// else in the project already has.
pub fn rename_concierge(b: &KitchenBridge, project: &Project, chief: &str) -> Result<Project> {
    let wanted = chief.trim();
    if !wanted.is_empty() {
        let roster = roster_for_rename(b, project)?;
        let renaming = Some(Renaming::Concierge);
        if name_taken_by(b.store(), project, &roster, wanted, renaming)? {
            return Err(BridgeError::Invalid(name_taken_text(wanted)));
        }
    }
    Ok(b.store().set_chief(&project.id, chief)?)
}

pub(crate) fn name_taken_text(name: &str) -> String {
    format!("{name} is already used or reserved here: choose another name.")
}

/// Which saved Codex accounts an agent of a project can be hired on.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CodexAccounts {
    /// The project's swarm runs Codex agents on saved accounts.
    pub supported: bool,
    /// Accounts whose login folder agents can't run on
    /// ([`account_launch::codex_login_usable`]): they need a fresh sign-in.
    pub sign_in_again: Vec<String>,
}

pub fn codex_accounts(b: &KitchenBridge, project: &Project) -> Result<CodexAccounts> {
    codex_accounts_in(b, project, &account_launch::kitchen_root())
}

fn codex_accounts_in(b: &KitchenBridge, project: &Project, root: &Path) -> Result<CodexAccounts> {
    if !project.is_local() {
        return Ok(CodexAccounts::default());
    }
    let k = b.kitchen_of(project)?;
    let supported = (b.list_kitchens(LOCAL)?.iter())
        .find(|x| x.name == k.name || x.id == k.name)
        .is_some_and(|x| account_launch::supervisor_runs_codex_accounts(root, &x.id))
        && account_launch::hire_help_has_account(&b.kitchen_call(
            &k.host,
            &k.name,
            &["hire", "--help"],
        )?);
    let logins = accounts::codex_root(b.store());
    let unusable = |a: &accounts::Account| {
        a.provider == "codex"
            && !a.dir.is_empty()
            && !account_launch::codex_login_usable(&logins, Path::new(&a.dir))
    };
    let saved = accounts::saved(b.store())?;
    Ok(CodexAccounts {
        supported,
        sign_in_again: saved.into_iter().filter(unusable).map(|a| a.id).collect(),
    })
}

/// [`hire`] with kitchen's root folder and the Keychain check passed in.
fn hire_in(
    b: &KitchenBridge,
    project: &Project,
    (name, folder, backend, account): (&str, &str, &str, Option<&str>),
    profile: &Profile,
    root: &Path,
    has_token: fn(&str) -> bool,
    may_start: &dyn Fn() -> Result<()>,
) -> Result<Hire> {
    check_cook(name)?;
    if !HIRE_BACKENDS.contains(&backend) {
        return Err(BridgeError::Invalid(format!(
            "unknown agent type {backend:?}"
        )));
    }
    let folder = folder.trim();
    if !folder.starts_with('/') {
        return Err(BridgeError::Invalid(
            "Choose a folder: a full path that starts with /.".into(),
        ));
    }
    let problem = |message: String| {
        Ok(Hire::Problem {
            message,
            commands: vec![],
            setup: None,
        })
    };
    let roster = b.status(project)?;
    if name_taken(b.store(), project, &roster.agents, name)? {
        return problem(name_taken_text(name));
    }
    let account = match accounts::saved_id(account) {
        None => None,
        Some(id) => {
            let acc = accounts::find(b.store(), id)?;
            if acc.provider != backend {
                return Err(BridgeError::Invalid(format!(
                    "{} isn't a {backend} account",
                    acc.label
                )));
            }
            if !project.is_local() {
                return problem(
                    format!("Saved accounts are for agents on this Mac; {} runs agents on its own login. Choose its login instead.", project.kitchen.host),
                );
            }
            if backend == "codex" {
                let codex = codex_accounts_in(b, project, root)?;
                if !codex.supported {
                    return problem(
                        format!("Every Codex agent uses this Mac's Codex login for now, so Yoke can't start one on {}. Choose This Mac's Codex login.", acc.label),
                    );
                }
                if codex.sign_in_again.contains(&acc.id) {
                    return problem(
                        format!("Agents can't use {} from the folder it was saved in. Sign in to it again from Add agents, then choose the new one.", acc.label),
                    );
                }
            }
            let signed_in = if acc.keychain {
                has_token(&acc.id)
            } else {
                accounts::signed_in(&acc)
            };
            if !signed_in && acc.keychain {
                return problem(
                    format!("{}'s token has ended or isn't in the Keychain. Renew it in Settings → Accounts, or choose another account.", acc.label),
                );
            }
            if !signed_in {
                return problem(
                    format!("{} isn't signed in any more. Sign in to it again from Add agents, or choose another account.", acc.label),
                );
            }
            Some(acc)
        }
    };
    let k = b.kitchen_of(project)?;
    let place = if project.is_local() {
        "this Mac".to_string()
    } else {
        k.host.clone()
    };
    // On a saved account the runtime's own login doesn't matter: only that it is installed.
    let out = hire_check(b, &k.host, backend, folder, account.is_some())?;
    if out.code == Some(SIGNED_OUT) && project.is_local() && backend == "claude" {
        // Host setup's sign-in runs the same claude the check found, wherever it is installed.
        if let Some(found) = out.stdout.lines().find_map(|l| l.strip_prefix("runtime=")) {
            crate::setup::remember_claude(Path::new(found));
        }
    }
    if let Some(p) = check_problem(out.code, backend, folder, &place, project.is_local()) {
        return Ok(p);
    }
    let text = match &profile.instructions {
        Some(own) => own.clone(),
        None => crate::instructions::default_text(b.store())?,
    };
    let mut args = vec!["hire", "--cwd", folder];
    if backend != "claude" {
        args.extend(["--backend", backend]);
    }
    if let Some(model) = &profile.model {
        args.extend(["--model", model]);
    }
    if let Some(effort) = &profile.effort {
        args.extend(["--effort", effort]);
    }
    let fail = |e: std::io::Error| BridgeError::Failed(e.to_string());
    // A Codex cook's account is its login folder, which kitchen starts that login's daemon in.
    if let Some(acc) = account.as_ref().filter(|a| a.provider == "codex") {
        account_launch::set_kitchen_codex(root, &accounts::codex_root(b.store()), acc)
            .map_err(fail)?;
        args.extend(["--account", &acc.id]);
    }
    // A Claude cook on this Mac goes through its account's launcher: by kitchen's own
    // `--account` where kitchen has it, else through the `claude` shim in the kitchen's bin.
    // Cleanup for a cook hired on its usual login only matters once some cook was hired on an
    // account the old way, and it never stops the hire.
    let instance = if backend == "claude"
        && project.is_local()
        && (account.is_some() || account_launch::has_cook_accounts(b.store()))
    {
        // On an account the lookup must work; for cleanup alone it may fail quietly.
        let kitchens = match b.list_kitchens(LOCAL) {
            Ok(k) => k,
            Err(e) if account.is_some() => return Err(e),
            Err(_) => Vec::new(),
        };
        let id = kitchens
            .into_iter()
            .find(|x| x.name == k.name || x.id == k.name)
            .map(|x| x.id);
        id.map(|id| root.join("kitchens").join(id))
    } else {
        None
    };
    // The cook's route before this hire, put back if kitchen refuses the hire.
    let mut before = None;
    if let Some(acc) = account.as_ref().filter(|a| a.provider == "claude") {
        let launch = account_launch::launcher_for(b.store(), acc).map_err(fail)?;
        // A project added since the accounts were last read is trusted before its first agent.
        accounts::trust_folders(b.store(), &[folder.to_string()]);
        let help = b.kitchen_call(&k.host, &k.name, &["hire", "--help"])?;
        if account_launch::hire_help_has_account(&help) {
            account_launch::set_kitchen_account(b.store(), root, acc, &launch).map_err(fail)?;
            if let Some(i) = &instance {
                before =
                    account_launch::set_cook_account(b.store(), i, name, None).map_err(fail)?;
            }
            args.extend(["--account", &acc.id]);
        } else {
            let i = instance.as_ref().ok_or_else(|| {
                BridgeError::Failed(format!("Yoke couldn't find swarm {} on this Mac", k.name))
            })?;
            before = account_launch::set_cook_account(b.store(), i, name, Some(&launch))
                .map_err(fail)?;
        }
    } else if let Some(i) = &instance {
        // A cook by this name hired on an account before now runs on this Mac's login.
        before = account_launch::set_cook_account(b.store(), i, name, None).unwrap_or_else(|e| {
            eprintln!("hire: clearing {name}'s old route: {e}");
            None
        });
    }
    let started = may_start().and_then(|()| match &profile.role {
        // A kitchen role brings its own instructions.
        Some(role) => {
            args.extend(["--role", role, "--", name]);
            b.kitchen_call(&k.host, &k.name, &args).map(drop)
        }
        None => {
            args.extend(["--", name]);
            crate::instructions::hire(b, &k, name, &args, &text)
        }
    });
    if let Err(e) = started {
        // No cook started: its route goes back to what it was.
        if let Some(i) = &instance {
            if let Err(re) = account_launch::set_cook_account(b.store(), i, name, before.as_deref())
            {
                eprintln!("hire: putting back {name}'s route after a refused hire: {re}");
            }
        }
        return Err(e);
    }
    Ok(Hire::Hired)
}

/// Runs [`HIRE_CHECK`] on `host`.
fn hire_check(
    b: &KitchenBridge,
    host: &str,
    backend: &str,
    folder: &str,
    account: bool,
) -> Result<crate::exec::Output> {
    let script = format!(
        "set -- {} {} {}\n{HIRE_CHECK}",
        sh_quote(backend),
        sh_quote(folder),
        if account { "account" } else { "''" }
    );
    b.run_script(host, &script)
}

/// Why `backend` can't run on `host`'s own login, in a few words to put after its name; `None`
/// when it can, or when it doesn't say.
pub(crate) fn cant_run(
    b: &KitchenBridge,
    host: &str,
    backend: &str,
    place: &str,
) -> Result<Option<String>> {
    // "/" is always there, so only the runtime is asked about.
    Ok(match hire_check(b, host, backend, "/", false)?.code {
        Some(NO_RUNTIME) => Some(format!("not installed on {place}")),
        Some(SIGNED_OUT) => Some(format!("not signed in on {place}")),
        _ => None,
    })
}

/// The fixable problem [`HIRE_CHECK`]'s exit `code` names, if any.
fn check_problem(
    code: Option<i32>,
    backend: &str,
    folder: &str,
    place: &str,
    local: bool,
) -> Option<Hire> {
    let (label, install, login) = match backend {
        "codex" => ("Codex", "npm install -g @openai/codex", "codex login"),
        _ => (
            "Claude Code",
            "curl -fsSL https://claude.ai/install.sh | bash",
            "claude auth login",
        ),
    };
    // Host setup installs Claude Code and opens its sign-in on this Mac, so Add agent offers
    // that step as a button instead of a command.
    let in_app = local && backend != "codex";
    let (message, commands, setup) = match code {
        Some(0) => return None,
        Some(NO_FOLDER) => (
            format!("There's no folder {folder} on {place}: choose another."),
            vec![],
            None,
        ),
        Some(NO_RUNTIME) if in_app => (
            format!("Yoke can't find {label} on {place}. Install it, sign in, then click Add again."),
            vec![],
            Some("claude"),
        ),
        Some(NO_RUNTIME) => (
            format!("Yoke can't find {label} on {place}. If it isn't installed, run these in Terminal on {place}, one at a time, to install it and sign in. Then click Add again."),
            vec![install, login],
            None,
        ),
        Some(SIGNED_OUT) if in_app => (
            format!("{label} isn't signed in on {place}. Sign in, then click Add again."),
            vec![],
            Some("sign_in"),
        ),
        Some(SIGNED_OUT) => (
            format!("{label} isn't signed in on {place}. To sign in, run this in Terminal on {place}, then click Add again."),
            vec![login],
            None,
        ),
        other => (
            format!("Yoke couldn't check {label} on {place} (exit {}). Click Add to try again.", other.map_or("none".into(), |c| c.to_string())),
            vec![],
            None,
        ),
    };
    Some(Hire::Problem {
        message,
        commands,
        setup,
    })
}

/// Largest pasted image taken.
const MAX_IMAGE: usize = 20 << 20;

/// Save a pasted image (base64) on the host `cook` runs on and return its
/// path: Claude Code reads an image whose path is in a prompt.
pub fn save_image(
    b: &KitchenBridge,
    project: &Project,
    cook: &str,
    data: &str,
    ext: &str,
) -> Result<String> {
    use base64::Engine;
    check_cook(cook)?;
    let ext = ext.to_ascii_lowercase();
    if !["png", "jpg", "jpeg", "gif", "webp"].contains(&ext.as_str()) {
        return Err(BridgeError::Invalid(format!(
            "Can't paste a .{ext} image: PNG, JPEG, GIF or WebP."
        )));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .map_err(|_| BridgeError::Invalid("The pasted image didn't come through whole.".into()))?;
    if bytes.is_empty() || bytes.len() > MAX_IMAGE {
        return Err(BridgeError::Invalid(format!(
            "A pasted image is at most {} MB.",
            MAX_IMAGE >> 20
        )));
    }
    let k = b.kitchen_of(project)?;
    b.put_temp_file(
        &k.host,
        &format!("yoke-paste-{}.{ext}", ulid::Ulid::new()),
        &bytes,
    )
}

/// The command line that shows `cook`'s own terminal (`kitchen attach`) in the person's shell,
/// for the live view to paste: kitchen by the path Yoke resolved on its host, since a remote
/// shell run by ssh has no `~/.local/bin` on its PATH. Every word is quoted for `sh`, the
/// remote one once more inside ssh's.
pub fn attach_command(b: &KitchenBridge, project: &Project, cook: &str) -> Result<String> {
    check_cook(cook)?;
    let k = b.kitchen_of(project)?;
    if b.tools(&k.host)?.kitchen.is_none() {
        return Err(BridgeError::Failed(format!(
            "Yoke can't find the swarm runtime on {}.",
            where_(&k.host)
        )));
    }
    let kitchen = b.kitchen_program(&k)?;
    if k.host == LOCAL {
        return attach_line(LOCAL, None, &kitchen, &k.name, cook);
    }
    let (address, key_alias) = b.ssh_route(&k.host)?;
    attach_line(&address, key_alias.as_deref(), &kitchen, &k.name, cook)
}

fn where_(host: &str) -> String {
    if host == LOCAL {
        "this Mac".into()
    } else {
        host.to_string()
    }
}

/// `kitchen attach` for `cook` of kitchen `name`, run by `kitchen` (an absolute path), wrapped in
/// `ssh -t` for another Mac, which must hold its known host key (as `key_alias` when Yoke
/// reaches it by another address).
fn attach_line(
    host: &str,
    key_alias: Option<&str>,
    kitchen: &str,
    name: &str,
    cook: &str,
) -> Result<String> {
    if name.is_empty() {
        return Err(BridgeError::Invalid(
            "Yoke hasn't found this project's swarm yet.".into(),
        ));
    }
    // Quoting makes a word safe for sh, but a newline pasted into a terminal still runs the line
    // without the person pressing Return.
    if [host, key_alias.unwrap_or(""), kitchen, name, cook]
        .iter()
        .any(|w| w.chars().any(char::is_control))
    {
        return Err(BridgeError::Invalid(
            "A name here has a line break or control character, so Yoke won't paste it.".into(),
        ));
    }
    let attach = sh_join(&[kitchen, "attach", "--kitchen", name, "--", cook]);
    if host == LOCAL {
        return Ok(attach);
    }
    // A host is never read as an ssh option, whatever it starts with.
    let key = key_alias.map(|a| format!("HostKeyAlias={a}"));
    // The known key must match, as in Yoke's own ssh calls; a relaxed personal ssh config would
    // otherwise accept a new or changed key, or whichever machine answers on .local.
    let mut ssh = vec!["ssh", "-t", "-o", "StrictHostKeyChecking=yes"];
    if let Some(key) = &key {
        ssh.extend(["-o", key]);
    }
    ssh.extend(["--", host, &attach]);
    Ok(sh_join(&ssh))
}

/// Press Enter in `cook` to finish `text`, a line typed whose Enter failed.
/// Kitchen presses only while the line's tail is visible, which narrows (but
/// can't rule out, if that text still shows elsewhere) an Enter landing on
/// whatever the agent shows next.
pub fn press_enter(b: &KitchenBridge, project: &Project, cook: &str, text: &str) -> Result<()> {
    check_cook(cook)?;
    let typed = tail(text.trim(), EXPECT_CHARS);
    if typed.is_empty() {
        return Err(BridgeError::Invalid("No typed line to finish.".into()));
    }
    let k = b.kitchen_of(project)?;
    b.kitchen_call(
        &k.host,
        &k.name,
        &["press", &format!("--expect={typed}"), "--", cook, "Enter"],
    )?;
    Ok(())
}

/// The hint Claude Code and Codex both show on their working line while a turn runs.
const INTERRUPT_HINT: &str = "esc to interrupt";

/// Whether the screen shows an agent in the middle of a turn: its working line, among the last
/// lines (above the input box and footer), offers Escape. Older output that merely quotes the
/// hint scrolls above them.
pub fn mid_turn(lines: &[String]) -> bool {
    lines
        .iter()
        .rev()
        .filter(|l| !l.trim().is_empty())
        .take(12)
        .any(|l| l.contains(INTERRUPT_HINT))
}

/// Press Escape in `cook` to end the turn it is in the middle of. Kitchen presses only while
/// the working line's interrupt hint is on screen, so an agent whose turn already ended gets
/// no key.
pub fn press_escape(b: &KitchenBridge, project: &Project, cook: &str) -> Result<()> {
    check_cook(cook)?;
    let k = b.kitchen_of(project)?;
    b.kitchen_call(
        &k.host,
        &k.name,
        &[
            "press",
            &format!("--expect={INTERRUPT_HINT}"),
            "--",
            cook,
            "Escape",
        ],
    )?;
    Ok(())
}

/// What runs `cook` (`claude`, `codex`), if its kitchen says.
fn backend(agents: &[crate::bridge::AgentState], cook: &str) -> Option<String> {
    agents.iter().find(|a| a.name == cook)?.backend.clone()
}

fn roster(b: &KitchenBridge, project: &Project) -> Vec<crate::bridge::AgentState> {
    b.status(project).map(|s| s.agents).unwrap_or_default()
}

/// What one read of some cooks' screens found.
#[derive(Debug, Serialize)]
pub struct PromptRead {
    pub prompts: Vec<Ask>,
    /// The cooks whose screens couldn't be read: whether they are at a prompt isn't known.
    pub unread: Vec<String>,
}

/// The numbered choice each of `cooks` is stopped at, if any, and whose screen couldn't be read.
pub fn prompts(b: &KitchenBridge, project: &Project, cooks: &[String]) -> Result<PromptRead> {
    for c in cooks {
        check_cook(c)?;
    }
    let agents = std::cell::OnceCell::new();
    let mut unread = Vec::new();
    let prompts = cooks
        .iter()
        .filter_map(|c| {
            let screen = crate::codex_update::screen(b, project, c)
                .map_err(|_| unread.push(c.clone()))
                .ok()?;
            let p = asks::prompt(&screen.lines)?
                .answerable(|| backend(agents.get_or_init(|| roster(b, project)), c));
            let ask = asks::prompt_ask(&project.id, c, &p);
            // Each read of a prompt still up tries again: say a failure once until a keep works.
            static FAILING: std::sync::atomic::AtomicBool =
                std::sync::atomic::AtomicBool::new(false);
            match keep_prompt_screen(b.store(), &ask, &screen.lines) {
                Ok(()) => FAILING.store(false, std::sync::atomic::Ordering::Relaxed),
                Err(e) if !FAILING.swap(true, std::sync::atomic::Ordering::Relaxed) => {
                    eprintln!("yoke: couldn't keep the screen of {c}'s prompt: {e}");
                }
                Err(_) => {}
            }
            Some(ask)
        })
        .collect();
    Ok(PromptRead { prompts, unread })
}

/// The file in the app's data folder that keeps the screen each prompt card was read from,
/// one JSON object per line (`id`, `at` in ms, `project`, `agent`, `lines`), oldest first.
/// A card that showed wrongly can then be replayed through [`asks::prompt`] by its id after
/// it is gone: `jq -c 'select(.id=="ID") | .lines' prompt-screens.jsonl`. A hidden secret
/// replays as its marker, so a card whose own text held one may not come back identical. The
/// file is the person's alone (0600).
pub const PROMPT_SCREENS: &str = "prompt-screens.jsonl";
const PROMPT_SCREENS_KEPT: usize = 50;

/// Add `ask`'s screen `lines`, secrets redacted, to [`PROMPT_SCREENS`] unless a line for that
/// id is already there (each read of a prompt still on screen finds it again, and the same
/// prompt shown later keeps its first sighting), keeping only the newest [`PROMPT_SCREENS_KEPT`].
fn keep_prompt_screen(store: &Store, ask: &Ask, lines: &[String]) -> std::io::Result<()> {
    static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _held = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = store.dir().join(PROMPT_SCREENS);
    let old = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e),
    };
    let mut kept: Vec<(String, &str)> = old
        .lines()
        .filter_map(|l| {
            let v = serde_json::from_str::<serde_json::Value>(l).ok()?;
            Some((v["id"].as_str()?.to_string(), l))
        })
        .collect();
    if kept.iter().any(|(id, _)| *id == ask.id) {
        return Ok(());
    }
    let line = serde_json::json!({
        "id": ask.id, "at": crate::chat::now_ms(), "project": ask.project, "agent": ask.agent,
        "lines": redact_screen(lines),
    })
    .to_string();
    kept.push((ask.id.clone(), &line));
    let newest = &kept[kept.len().saturating_sub(PROMPT_SCREENS_KEPT)..];
    let text: String = newest.iter().map(|(_, l)| format!("{l}\n")).collect();
    // Another Yoke on this Mac (a dev build) writes its own temp file, never this one.
    let tmp = path.with_extension(format!("jsonl.{}.tmp", std::process::id()));
    let written = (|| {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(text.as_bytes())?;
        std::fs::rename(&tmp, &path)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// The screen's lines with keys hidden, a key the terminal wrapped onto the next line included.
/// Whole lines are glued, so a line that starts with a space (as a prompt's own lines do) is never
/// glued to the word before it.
fn redact_screen(lines: &[String]) -> Vec<String> {
    fn whole(line: &str) -> &str {
        line
    }
    let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
    crate::secrets::redact_lines_glued(&lines, whole)
}

/// What answering a prompt did.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Answered {
    /// The option was picked. Where the menu asks for Return, the prompt has left the screen.
    Pressed,
    /// The prompt was no longer on screen (answered elsewhere, or a new one
    /// came up): nothing was pressed.
    Gone,
    /// Everything was stopped before the option was picked: at most its row was highlighted.
    Stopped,
}

/// Answer the prompt `ask` (an id from [`prompts`]) on `cook` with option
/// `option` (1-based). The screen is read again first and must still show that
/// same prompt; kitchen then presses only while its most specific line (the
/// command or file it asks about) is on screen, and only while `running`, asked
/// last, since the reads before it can be slow. A pressed key can't be taken
/// back: the person's click on that option is the confirmation.
pub fn answer_prompt(
    b: &KitchenBridge,
    project: &Project,
    cook: &str,
    ask: &str,
    option: usize,
    running: &dyn Fn() -> bool,
) -> Result<Answered> {
    check_cook(cook)?;
    // No key has gone yet, so no failure here may read as one that might have, as a timeout does.
    let unread = |e| match e {
        BridgeError::Unreachable(_) | BridgeError::Invalid(_) => e,
        _ => {
            let why = crate::secrets::redact(&e.to_string());
            crate::report::record(&format!("yoke: couldn't read {cook}'s prompt: {why}"));
            BridgeError::Invalid(format!(
                "Couldn't read {cook}'s screen, so nothing was pressed. Try again."
            ))
        }
    };
    let screen = peek(b, project, cook, false).map_err(unread)?;
    let is_it = |p: &asks::Prompt| asks::prompt_ask(&project.id, cook, p).id == ask;
    let mut missed = None;
    let shown = asks::prompt(&screen.lines).map(|p| {
        p.answerable(|| match b.status(project) {
            Ok(s) => backend(&s.agents, cook),
            Err(e) => {
                missed = Some(e);
                None
            }
        })
    });
    // Not knowing whose prompt it is isn't its having gone.
    if let Some(e) = missed {
        return Err(unread(e));
    }
    let Some(p) = shown.filter(is_it) else {
        return Ok(Answered::Gone);
    };
    if p.multi_select {
        return Err(BridgeError::Invalid(
            "This question takes several answers. Answer it in the agent's terminal, from the live view.".into(),
        ));
    }
    let Some(label) = option.checked_sub(1).and_then(|i| p.options.get(i)) else {
        return Err(BridgeError::Invalid("Pick one of the options.".into()));
    };
    let expect: String = p.anchor.chars().take(asks::EXPECT_CHARS).collect();
    let k = b.kitchen_of(project).map_err(unread)?;
    let press = |expect: &str, key: &str| {
        let expect = format!("--expect={expect}");
        b.kitchen_call(&k.host, &k.name, &["press", &expect, "--", cook, key])
            .map(drop)
    };
    let read = || peek(b, project, cook, false).map(|s| s.lines);
    let whose = format!("{cook}'s prompt in {}: {option}. {label}", project.name);
    match asks::pick(
        &whose,
        &screen.lines,
        option,
        &expect,
        &is_it,
        &read,
        &press,
        running,
    )? {
        asks::Picked::Done => Ok(Answered::Pressed),
        asks::Picked::Stopped => Ok(Answered::Stopped),
        asks::Picked::Still => Err(BridgeError::Invalid(asks::STILL_UP.into())),
        asks::Picked::Unseen => Err(BridgeError::Timeout(asks::UNSEEN.into())),
    }
}

/// [`answer_prompt`] for the person's own click: its card stays, with these words, when everything
/// was stopped first.
pub fn answer_click(
    b: &KitchenBridge,
    project: &Project,
    cook: &str,
    ask: &str,
    option: usize,
    running: &dyn Fn() -> bool,
) -> Result<Answered> {
    match answer_prompt(b, project, cook, ask, option, running)? {
        Answered::Stopped => Err(BridgeError::Invalid(
            "Everything was stopped before that answer went.".into(),
        )),
        done => Ok(done),
    }
}

/// A visible line to expect: one naming the cook when there is one (agent
/// status lines do), else the last non-blank line; at most `EXPECT_CHARS`.
fn expectation(lines: &[String], cook: &str) -> Option<String> {
    let nonblank: Vec<&str> = lines
        .iter()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect();
    let line = nonblank
        .iter()
        .rev()
        .find(|l| l.contains(cook) && l.chars().any(|c| c.is_alphanumeric() && !cook.contains(c)))
        .or_else(|| nonblank.last())?;
    // Keep the part around the cook's name: borders and counters at the ends move.
    let start = line
        .find(cook)
        .map(|i| line[..i].char_indices().rev().nth(8).map_or(0, |(j, _)| j))
        .unwrap_or(0);
    let s: String = line[start..].chars().take(EXPECT_CHARS).collect();
    let s = s.trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn tail(s: &str, n: usize) -> String {
    let count = s.chars().count();
    s.chars()
        .skip(count.saturating_sub(n))
        .collect::<String>()
        .trim()
        .to_string()
}

pub(crate) fn parse_screen(stdout: &str) -> Result<Screen> {
    serde_json::from_str(stdout).map_err(|e| BridgeError::Parse(format!("kitchen peek: {e}")))
}

/// First line, or first sentence when the line is long, at most `SUMMARY_CHARS`.
pub fn summarize(text: &str) -> String {
    let first = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    let line = &short_paths(first);
    let line = line.as_str();
    let line = match line.find(". ") {
        Some(i) if line.chars().count() > SUMMARY_CHARS => &line[..i],
        _ => line,
    };
    if line.chars().count() <= SUMMARY_CHARS {
        return line.to_string();
    }
    let cut: String = line.chars().take(SUMMARY_CHARS - 1).collect();
    let cut = match cut.rfind(' ') {
        Some(i) if i > SUMMARY_CHARS / 2 => &cut[..i],
        _ => &cut,
    };
    format!("{}…", cut.trim_end_matches([',', ';', ':', ' ']))
}

/// Absolute paths read as their last part: `/a/b/spec.md` → `spec.md`.
fn short_paths(line: &str) -> String {
    line.split(' ')
        .map(|w| match w.strip_prefix('/') {
            Some(rest) if rest.contains('/') => w.rsplit('/').find(|p| !p.is_empty()).unwrap_or(w),
            _ => w,
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_brief(stdout: &str) -> Result<Brief> {
    #[derive(Deserialize)]
    struct Agent {
        agent: Inner,
    }
    #[derive(Deserialize)]
    struct Inner {
        #[serde(default)]
        name: String,
        #[serde(default)]
        active: Option<String>,
        #[serde(default)]
        released: Option<String>,
    }
    #[derive(Deserialize)]
    struct Ticket {
        id: String,
        #[serde(default)]
        text: String,
    }
    #[derive(Deserialize)]
    struct Report {
        cook: String,
        #[serde(default)]
        text: String,
        #[serde(default)]
        received_at: u64,
    }
    #[derive(Deserialize)]
    struct Full {
        #[serde(default)]
        agents: Vec<Agent>,
        #[serde(default)]
        tickets: Vec<Ticket>,
        #[serde(default)]
        reports: Vec<Report>,
    }
    let f: Full = serde_json::from_str(stdout)
        .map_err(|e| BridgeError::Parse(format!("kitchen status --full: {e}")))?;
    let mut brief = Brief::default();
    for a in &f.agents {
        if a.agent.released.is_some() {
            brief.released.push(a.agent.name.clone());
        }
        if let Some(id) = &a.agent.active {
            if let Some(t) = f.tickets.iter().find(|t| &t.id == id) {
                brief.tickets.insert(id.clone(), summarize(&t.text));
            }
        }
    }
    let mut latest: BTreeMap<&str, &Report> = BTreeMap::new();
    for r in &f.reports {
        if latest
            .get(r.cook.as_str())
            .is_none_or(|l| r.received_at >= l.received_at)
        {
            latest.insert(&r.cook, r);
        }
    }
    for (cook, r) in latest {
        brief
            .last_reports
            .insert(cook.to_string(), summarize(&r.text));
    }
    Ok(brief)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::store::LOCAL;

    fn lines(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    /// The words a real `/bin/sh` reads from `line`.
    fn words(line: &str) -> Vec<String> {
        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("for w in {line}; do printf '%s\\0' \"$w\"; done"))
            .output()
            .unwrap();
        String::from_utf8(out.stdout)
            .unwrap()
            .split('\0')
            .filter(|w| !w.is_empty())
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn attach_runs_kitchen_by_its_resolved_path_here_and_over_ssh() {
        let k = "/Users/me/.local/bin/kitchen";
        assert_eq!(
            attach_line(LOCAL, None, k, "yoke", "app").unwrap(),
            "/Users/me/.local/bin/kitchen attach --kitchen yoke -- app"
        );
        let remote = attach_line("me@imac", None, k, "site", "eng-2").unwrap();
        let outer = words(&remote);
        // A Mac reached by its own address still needs its known key, whatever the person's own
        // ssh config says about unknown or changed keys.
        assert_eq!(
            outer[..6],
            [
                "ssh",
                "-t",
                "-o",
                "StrictHostKeyChecking=yes",
                "--",
                "me@imac"
            ]
        );
        assert_eq!(outer.len(), 7, "the remote command is one ssh argument");
        // The remote shell reads that argument back into kitchen's argv.
        assert_eq!(
            words(&outer[6]),
            [k, "attach", "--kitchen", "site", "--", "eng-2"]
        );
    }

    #[test]
    fn attach_reaches_a_short_mac_name_by_the_address_every_other_call_uses() {
        let rig = crate::bridge::tests::mdns_rig();
        let project = rig.project("box", "site", "/work/site");
        let line = attach_command(&rig.bridge, &project, "eng-2").unwrap();
        let outer = words(&line);
        // Whichever Mac answers on .local must hold the short name's known key, whatever the
        // person's own ssh config says about unknown or changed keys.
        assert_eq!(
            outer[..8],
            [
                "ssh",
                "-t",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "HostKeyAlias=box",
                "--",
                "box.local"
            ]
        );
        assert_eq!(outer.len(), 9, "the remote command is one ssh argument");
        assert_eq!(words(&outer[8])[1..3], ["attach", "--kitchen"]);
    }

    #[test]
    fn attach_quotes_odd_paths_and_names_and_refuses_an_unknown_kitchen() {
        let k = "/Users/a b/bin/kit'chen";
        let line = attach_line("-oProxyCommand=x", None, k, "my kitchen;rm", "app").unwrap();
        let outer = words(&line);
        assert_eq!(outer[4..6], ["--", "-oProxyCommand=x"]);
        assert_eq!(
            words(&outer[6]),
            [k, "attach", "--kitchen", "my kitchen;rm", "--", "app"]
        );
        assert_eq!(
            attach_line(LOCAL, None, k, "", "app")
                .unwrap_err()
                .to_string(),
            "Yoke hasn't found this project's swarm yet."
        );
        assert!(attach_line("imac\n", None, k, "site", "app").is_err());
        assert!(attach_line(LOCAL, None, k, "site\rx", "app").is_err());
        assert!(attach_line(LOCAL, None, "/bin/kit\tchen", "site", "app").is_err());
        assert!(attach_line("box.local", Some("box\n"), k, "site", "app").is_err());
    }

    #[test]
    fn expectation_prefers_the_line_naming_the_cook() {
        let screen = lines(&[
            "⏺ Running 1 shell command…",
            "────────────── drag ─",
            "❯ ",
            "  yoke/drag | eng | 9991bf07",
            "  ⏵⏵ auto mode on · esc to interrupt · ← 4 agents",
            "",
        ]);
        assert_eq!(
            expectation(&screen, "drag").as_deref(),
            Some("yoke/drag | eng | 9991bf07")
        );
        assert_eq!(
            expectation(&lines(&["a", "last line", "  "]), "x").as_deref(),
            Some("last line")
        );
        assert_eq!(expectation(&lines(&["", "  "]), "x"), None);
    }

    #[test]
    fn expectation_is_short_and_keeps_the_name() {
        let long = format!(
            "{} yoke/drag | eng | 9991bf07 {}",
            "a".repeat(60),
            "b".repeat(60)
        );
        let e = expectation(&[long], "drag").unwrap();
        assert!(e.chars().count() <= EXPECT_CHARS);
        assert!(e.contains("drag"), "{e}");
    }

    #[test]
    fn summaries_cut_long_text_at_a_sentence_or_word() {
        assert_eq!(
            summarize("\n  Fix the login page\nmore"),
            "Fix the login page"
        );
        assert_eq!(
            summarize("Implement Chunk 7 from /Users/x/docs/spec.md (read it)"),
            "Implement Chunk 7 from spec.md (read it)"
        );
        assert_eq!(summarize("Look at /tmp and /a/b/"), "Look at /tmp and b");
        let long = format!("Implement Chunk 7 from the spec. {}", "word ".repeat(40));
        assert_eq!(summarize(&long), "Implement Chunk 7 from the spec");
        let s = summarize(&"word ".repeat(40));
        assert!(
            s.ends_with('…') && s.chars().count() <= SUMMARY_CHARS,
            "{s}"
        );
    }

    #[test]
    fn brief_reads_active_tickets_and_latest_reports() {
        let json = r#"{
          "agents": [
            {"agent": {"name": "a", "active": "t2"}},
            {"agent": {"name": "b", "active": null, "released": "turn-1"}},
            {"agent": {"name": "c", "active": null, "released": null}}
          ],
          "tickets": [
            {"id": "t1", "text": "Old ticket"},
            {"id": "t2", "text": "Make the board faster\nDetails…"}
          ],
          "reports": [
            {"cook": "b", "text": "Second report", "received_at": 20},
            {"cook": "b", "text": "First report", "received_at": 10},
            {"cook": "a", "text": "Done with X", "received_at": 5}
          ]
        }"#;
        let b = parse_brief(json).unwrap();
        assert_eq!(b.tickets.len(), 1);
        assert_eq!(b.tickets["t2"], "Make the board faster");
        assert_eq!(b.last_reports["b"], "Second report");
        assert_eq!(b.last_reports["a"], "Done with X");
        assert_eq!(b.released, ["b"]);
    }

    #[test]
    fn aliases_persist_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_path_buf());
        set_alias(&store, "p1", "eng1", "  Ada ").unwrap();
        set_alias(&store, "p2", "eng1", "Bea").unwrap();
        let again = Store::new(dir.path().to_path_buf());
        assert_eq!(load_aliases(&again).unwrap().projects["p1"]["eng1"], "Ada");
        set_alias(&again, "p1", "eng1", "").unwrap();
        let a = load_aliases(&again).unwrap();
        assert!(!a.projects.contains_key("p1"));
        assert_eq!(a.projects["p2"]["eng1"], "Bea");
        forget_project(&again, "p2").unwrap();
        assert!(load_aliases(&again).unwrap().projects.is_empty());
        assert!(set_alias(&again, "p1", "bad name", "x").is_err());
        assert!(set_alias(&again, "p1", "eng1", &"x".repeat(41)).is_err());
    }

    #[test]
    fn mid_turn_reads_each_backends_working_line_above_its_input_and_footer() {
        let screen = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // Claude Code: working line, a two-line input box with a queued message, footer.
        assert!(mid_turn(&screen(&[
            "● Editing src/api.rs",
            "✻ Working… (12s · ↓ 1.2k tokens · esc to interrupt)",
            "",
            "  ⎿ queued: also run the tests",
            "╭──────────────────────────────╮",
            "│ > and the docs               │",
            "│   too                        │",
            "╰──────────────────────────────╯",
            "  ⏵⏵ auto mode on (shift+tab to cycle)",
            "  ? for shortcuts",
            "  k/eng1 | eng | t1",
        ])));
        // Codex.
        assert!(mid_turn(&screen(&[
            "• Running cargo test",
            "Working (3s • esc to interrupt)",
            "",
            "› Ask Codex to do anything",
            "  ⏎ send   ⌃J newline   ⌃T transcript",
        ])));
        assert!(!mid_turn(&screen(&["✻ Done.", "> ", "? for shortcuts"])));
    }

    #[test]
    fn type_line_expects_the_screen_then_presses_enter() {
        for host in [LOCAL, "box"] {
            let rig = Rig::new();
            let p = rig.project(host, "chef", "/work/chef");
            assert!(
                type_line(&rig.bridge, &p, "eng1", "  it's $HOME `x`  ", Typing::Seen)
                    .unwrap()
                    .sent
            );
            let calls = rig.calls();
            assert_eq!(calls.len(), 3, "host {host}: {calls:?}");
            assert_eq!(&calls[0], &["peek", "--kitchen", "chef", "--", "eng1"]);
            assert_eq!(
                &calls[1],
                &[
                    "type",
                    "--kitchen",
                    "chef",
                    "--expect=k/eng1 | eng | t1",
                    "--",
                    "eng1",
                    "it's $HOME `x`"
                ],
                "host {host}"
            );
            assert_eq!(
                &calls[2],
                &[
                    "press",
                    "--kitchen",
                    "chef",
                    "--expect=it's $HOME `x`",
                    "--",
                    "eng1",
                    "Enter"
                ]
            );
        }
    }

    /// Every peek in `rig` shows `lines`.
    fn show(rig: &Rig, lines: &[&str]) {
        let screen = serde_json::json!({"agent": "x", "state": "busy", "lines": lines});
        std::fs::write(rig.dir.path().join("peek.json"), screen.to_string()).unwrap();
    }

    const PROMPT: &[&str] = &[
        "⏺ Bash(git push origin main)",
        "╭──────────────────────────────╮",
        "│ Bash command                 │",
        "│   git push origin main       │",
        "│ Do you want to proceed?      │",
        "│ ❯ 1. Yes                     │",
        "│   2. Yes, and don't ask again│",
        "│   3. No                      │",
        "╰──────────────────────────────╯",
    ];

    fn prompts(b: &KitchenBridge, project: &Project, cooks: &[String]) -> Result<Vec<Ask>> {
        super::prompts(b, project, cooks).map(|r| r.prompts)
    }

    #[test]
    fn prompts_names_the_agents_whose_screens_it_could_not_read() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        // eng1's screen reads fine and shows no prompt; failpeek's read fails.
        let read = super::prompts(&rig.bridge, &p, &["failpeek".into(), "eng1".into()]).unwrap();
        assert_eq!(
            serde_json::to_value(&read).unwrap(),
            serde_json::json!({"prompts": [], "unread": ["failpeek"]})
        );
        // Every screen failing is still an answer, not an error.
        let cooks = ["failpeek".to_string(), "failpeek2".to_string()];
        let read = super::prompts(&rig.bridge, &p, &cooks).unwrap();
        assert!(read.prompts.is_empty());
        assert_eq!(read.unread, cooks);
    }

    #[test]
    fn prompts_reads_each_named_agent_and_keeps_the_ones_at_a_choice() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        show(&rig, PROMPT);
        let found = prompts(&rig.bridge, &p, &["sous".into(), "eng1".into()]).unwrap();
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].agent, "sous");
        assert_eq!(found[0].question, "Do you want to proceed?");
        assert_eq!(found[0].options, ["Yes", "Yes, and don't ask again", "No"]);
        assert_ne!(found[0].id, found[1].id, "an id names its agent");
        show(&rig, &["just working"]);
        assert!(prompts(&rig.bridge, &p, &["sous".into()])
            .unwrap()
            .is_empty());
        assert!(matches!(
            prompts(&rig.bridge, &p, &["../x".into()]),
            Err(BridgeError::Invalid(_))
        ));
    }

    /// The kept screen lines of the prompt card `id`, from [`PROMPT_SCREENS`].
    fn kept_screen(rig: &Rig, id: &str) -> Vec<Vec<String>> {
        let text = std::fs::read_to_string(rig.bridge.store().dir().join(PROMPT_SCREENS))
            .unwrap_or_default();
        text.lines()
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap())
            .filter(|v| v["id"] == id)
            .map(|v| serde_json::from_value(v["lines"].clone()).unwrap())
            .collect()
    }

    #[test]
    fn a_prompt_cards_screen_can_be_found_by_its_id_after_the_card_is_gone() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        let mut screen = PROMPT.to_vec();
        screen[0] = "⏺ Bash(curl -H 'x-api-key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123')";
        show(&rig, &screen);
        let found = prompts(&rig.bridge, &p, &["eng1".into()]).unwrap();
        // Read again while it's still up: the same prompt is kept once.
        prompts(&rig.bridge, &p, &["eng1".into()]).unwrap();
        show(&rig, &["just working"]);
        assert!(prompts(&rig.bridge, &p, &["eng1".into()])
            .unwrap()
            .is_empty());
        let kept = kept_screen(&rig, &found[0].id);
        assert_eq!(kept.len(), 1, "one line per prompt");
        assert_eq!(kept[0][1..], lines(&PROMPT[1..]), "the screen, verbatim");
        assert!(!kept[0][0].contains("sk-ant-"), "{}", kept[0][0]);
        assert!(kept[0][0].contains(crate::secrets::MARKER));
        // Replayed, the kept screen makes the same card.
        let again = asks::prompt(&kept[0]).unwrap();
        assert_eq!(
            asks::prompt_ask(&p.id, "eng1", &again).question,
            found[0].question
        );
    }

    #[test]
    fn a_coloured_key_on_an_agents_screen_is_hidden() {
        let screen = lines(&[
            "$ git grep --color=always AKIA",
            "keys.txt\u{1b}[36m:\u{1b}[m\u{1b}[1;31mAKIA\u{1b}[mABCDEFGHIJKLMNOP",
        ]);
        assert_eq!(
            redact_screen(&screen),
            [
                screen[0].clone(),
                format!(
                    "keys.txt\u{1b}[36m:\u{1b}[m\u{1b}[1;31m{}",
                    crate::secrets::MARKER
                )
            ]
        );
    }

    #[test]
    fn a_key_the_terminal_wrapped_onto_the_next_line_is_hidden_on_both() {
        let screen = lines(&[
            "$ export TOKEN=sk-ant-api03-abcdefghijklmn",
            "opqrstuvwxyz0123456789ABCD",
            "  done",
        ]);
        // Line by line, the second half doesn't look like a key. A line that starts with a
        // space (as a prompt's own lines do) is never glued to the one before.
        assert_eq!(crate::secrets::redact(&screen[1]), screen[1]);
        assert_eq!(
            redact_screen(&screen),
            ["$ export [REDACTED SECRET]", "[REDACTED SECRET]", "  done"]
        );
        // A key that starts a line stays hidden though the line before ends in a word.
        let key = format!("AKIA{}", "ABCDEFGH23456789");
        let screen = lines(&["aws key", &format!("{key} is set")]);
        assert_eq!(
            redact_screen(&screen),
            ["aws key", "[REDACTED SECRET] is set"]
        );
    }

    #[test]
    fn only_the_newest_prompt_screens_are_kept() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        let mut ids = Vec::new();
        for n in 0..PROMPT_SCREENS_KEPT + 3 {
            let mut screen: Vec<String> = lines(PROMPT);
            screen[3] = format!("│   git push origin main-{n}  │");
            let screen: Vec<&str> = screen.iter().map(String::as_str).collect();
            show(&rig, &screen);
            ids.push(
                prompts(&rig.bridge, &p, &["eng1".into()]).unwrap()[0]
                    .id
                    .clone(),
            );
        }
        let distinct: std::collections::BTreeSet<_> = ids.iter().collect();
        assert_eq!(distinct.len(), ids.len(), "each screen is its own prompt");
        let file = rig.bridge.store().dir().join(PROMPT_SCREENS);
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        let count = std::fs::read_to_string(file).unwrap().lines().count();
        assert_eq!(count, PROMPT_SCREENS_KEPT);
        assert!(kept_screen(&rig, &ids[2]).is_empty(), "the oldest went");
        assert_eq!(kept_screen(&rig, &ids[3]).len(), 1);
        assert_eq!(kept_screen(&rig, ids.last().unwrap()).len(), 1);
    }

    #[test]
    fn a_claude_prompt_with_its_top_off_screen_is_shown_but_never_pressed() {
        // Claude Code's prompt without the rule that opens it, as on a short screen.
        let cut = [
            " │  && step 12 of a long command && git push origin main",
            " Do you want to proceed?",
            " ❯ 1. Yes",
            "   2. No",
        ];
        for (backend, offered) in [("claude", false), ("codex", true)] {
            let status = serde_json::json!({"kitchen_id": "k", "agents": [
                {"name": "eng1", "role": "eng", "state": "busy", "backend": backend}]});
            let rig = Rig::with_status(&status.to_string());
            let p = rig.project("box", "chef", "/work/chef");
            show(&rig, &cut);
            let found = prompts(&rig.bridge, &p, &["eng1".into()]).unwrap();
            assert_eq!(found[0].question, "Do you want to proceed?");
            assert_eq!(!found[0].options.is_empty(), offered, "{backend}");
            let answer = answer_prompt(&rig.bridge, &p, "eng1", &found[0].id, 1, &|| true);
            assert_eq!(answer.is_ok(), offered, "{backend}");
            // An id from before the prompt was cut off doesn't get through either.
            let whole = asks::prompt(&cut.map(String::from)).unwrap();
            let id = asks::prompt_ask(&p.id, "eng1", &whole).id;
            let answer = answer_prompt(&rig.bridge, &p, "eng1", &id, 1, &|| true).unwrap();
            assert_eq!(answer == Answered::Pressed, offered, "{backend}");
            let presses = rig.calls().iter().filter(|c| c[0] == "press").count();
            assert_eq!(presses > 0, offered, "{backend}");
        }
    }

    #[test]
    fn answer_refuses_a_multi_select_question_with_its_reason() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let rule = "─".repeat(60);
        show(
            &rig,
            &[
                &rule,
                "  Which colours do you like?",
                "  ❯ 1. [ ] Red",
                "    2. [ ] Blue",
            ],
        );
        let ask = prompts(&rig.bridge, &p, &["sous".into()]).unwrap()[0]
            .id
            .clone();
        let err = answer_prompt(&rig.bridge, &p, "sous", &ask, 1, &|| true).unwrap_err();
        assert!(
            matches!(&err, BridgeError::Invalid(m) if m.contains("several answers")),
            "{err:?}"
        );
        assert!(!rig.calls().iter().any(|c| c[0] == "press"));
    }

    #[test]
    fn answer_presses_the_number_only_while_that_same_prompt_is_up() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        show(&rig, PROMPT);
        let ask = prompts(&rig.bridge, &p, &["sous".into()]).unwrap()[0]
            .id
            .clone();
        assert_eq!(
            answer_prompt(&rig.bridge, &p, "sous", &ask, 2, &|| true).unwrap(),
            Answered::Pressed
        );
        let calls = rig.calls();
        assert_eq!(
            calls.last().unwrap(),
            &[
                "press",
                "--kitchen",
                "chef",
                "--expect=git push origin main",
                "--",
                "sous",
                "2"
            ]
        );
        // The same question about another command is another prompt: nothing is pressed.
        let other: Vec<String> = PROMPT
            .iter()
            .map(|l| l.replace("git push origin main", "rm -rf build        "))
            .collect();
        show(&rig, &other.iter().map(String::as_str).collect::<Vec<_>>());
        let presses = |rig: &Rig| rig.calls().iter().filter(|c| c[0] == "press").count();
        assert_eq!(
            answer_prompt(&rig.bridge, &p, "sous", &ask, 1, &|| true).unwrap(),
            Answered::Gone
        );
        show(&rig, &["done"]);
        assert_eq!(
            answer_prompt(&rig.bridge, &p, "sous", &ask, 1, &|| true).unwrap(),
            Answered::Gone
        );
        show(&rig, PROMPT);
        for bad in [0, 4] {
            assert!(matches!(
                answer_prompt(&rig.bridge, &p, "sous", &ask, bad, &|| true),
                Err(BridgeError::Invalid(_))
            ));
        }
        assert_eq!(presses(&rig), 1);
    }

    /// Codex 0.180.0's menu for a project whose hooks are new, with the highlight on row `at`.
    fn hooks_menu(at: usize) -> Vec<String> {
        let mut lines = lines(&[
            "  Hooks need review",
            "  4 hooks are new or changed.",
            "  Hooks can run outside the sandbox after you trust them.",
            "",
            "",
            "  1. Review hooks",
            "  2. Trust all and continue",
            "  3. Continue without trusting (hooks won't run)",
            "",
            "  enter confirm · esc skip",
        ]);
        lines[4 + at].replace_range(..2, "› ");
        lines
    }

    /// A rig at that menu, which does what `press` says on each key: Codex acts on 1 and 3 at once,
    /// and only moves the highlight to 2.
    fn at_hooks_menu(press: &str) -> (Rig, Project, String) {
        let rig = Rig::with_status(
            &serde_json::json!({"kitchen_id": "k", "agents": [
                {"name": "eng1", "role": "eng", "state": "busy", "backend": "codex"}]})
            .to_string(),
        );
        let p = rig.project(LOCAL, "chef", "/work/chef");
        for (name, lines) in [
            ("peek.json", hooks_menu(1)),
            ("two.json", hooks_menu(2)),
            ("gone.json", lines(&["› Ask Codex to do anything"])),
        ] {
            let screen = serde_json::json!({"agent": "eng1", "state": "busy", "lines": lines});
            std::fs::write(rig.dir.path().join(name), screen.to_string()).unwrap();
        }
        rig.kitchen_cases(&format!(
            "  press) cd \"$(dirname \"$0\")\"; for key; do :; done; case $key in {press} esac; echo '{{\"ok\":true}}' ;;"
        ));
        let ask = prompts(&rig.bridge, &p, &["eng1".into()]).unwrap()[0]
            .id
            .clone();
        (rig, p, ask)
    }

    /// The keys pressed so far, each with what had to be on screen.
    fn pressed(rig: &Rig) -> Vec<(String, String)> {
        let calls = rig.calls().into_iter().filter(|c| c[0] == "press");
        calls
            .map(|c| (c[3].replace("--expect=", ""), c.last().unwrap().clone()))
            .collect()
    }

    const CODEX: &str = "[13]|Enter) cp gone.json peek.json ;; 2) cp two.json peek.json ;;";

    #[test]
    fn a_menu_that_says_enter_confirm_gets_return_only_on_the_highlighted_option() {
        let about = "Hooks can run outside the sandbox after you trust them.";
        let of = |v: &[(&str, &str)]| -> Vec<(String, String)> {
            v.iter()
                .map(|(a, b)| (a.to_string(), b.to_string()))
                .collect()
        };
        for (option, keys) in [
            (1, of(&[("› 1. Review hooks", "Enter")])),
            (
                2,
                of(&[(about, "2"), ("› 2. Trust all and continue", "Enter")]),
            ),
            // It acted on its number, so Return would have gone to what came next.
            (3, of(&[(about, "3")])),
        ] {
            let (rig, p, ask) = at_hooks_menu(CODEX);
            assert_eq!(
                answer_prompt(&rig.bridge, &p, "eng1", &ask, option, &|| true).unwrap(),
                Answered::Pressed
            );
            assert_eq!(pressed(&rig), keys, "option {option}");
            // A status that can't be read mustn't make the menu look gone, so none is.
            let calls = rig.calls();
            let first = calls.iter().position(|c| c[0] == "press").unwrap();
            assert!(!calls[first..].iter().any(|c| c[0] == "status"));
        }
    }

    #[test]
    fn an_option_that_leaves_as_return_is_refused_was_answered() {
        let (rig, p, ask) =
            at_hooks_menu("2) cp two.json peek.json ;; Enter) cp gone.json peek.json; exit 1 ;;");
        assert_eq!(
            answer_prompt(&rig.bridge, &p, "eng1", &ask, 2, &|| true).unwrap(),
            Answered::Pressed
        );
        let (rig, p, ask) = at_hooks_menu("2) cp two.json peek.json ;; Enter) exit 1 ;;");
        assert!(answer_prompt(&rig.bridge, &p, "eng1", &ask, 2, &|| true).is_err());
    }

    #[test]
    fn a_prompt_still_on_screen_is_not_answered() {
        // The highlight never moves; or it does, and Return changes nothing.
        for (codex, keys) in [("*) ;;", 1), ("2) cp two.json peek.json ;;", 2)] {
            let (rig, p, ask) = at_hooks_menu(codex);
            let err = answer_prompt(&rig.bridge, &p, "eng1", &ask, 2, &|| true).unwrap_err();
            assert!(
                matches!(&err, BridgeError::Invalid(m) if m == asks::STILL_UP),
                "{err:?}"
            );
            assert_eq!(pressed(&rig).len(), keys, "{codex}");
        }
    }

    #[test]
    fn a_read_that_fails_is_never_an_answer() {
        // Its number went, and then nothing could be read: it may have acted on it.
        let (rig, p, ask) = at_hooks_menu("2) echo cut > peek.json ;;");
        let err = answer_prompt(&rig.bridge, &p, "eng1", &ask, 2, &|| true).unwrap_err();
        assert!(matches!(err, BridgeError::Timeout(_)), "{err:?}");
        assert_eq!(pressed(&rig).len(), 1);
        // Whose prompt it is couldn't be read: nothing is pressed, and it hasn't gone.
        for broken in ["status", "peek"] {
            let (rig, p, ask) = at_hooks_menu(CODEX);
            rig.kitchen_cases(&format!("  {broken}) echo 'no answer' >&2; exit 1 ;;"));
            let err = answer_prompt(&rig.bridge, &p, "eng1", &ask, 2, &|| true).unwrap_err();
            assert!(
                matches!(&err, BridgeError::Invalid(m)
                    if m == "Couldn't read eng1's screen, so nothing was pressed. Try again."),
                "{broken}: {err:?}"
            );
            assert_eq!(pressed(&rig), []);
        }
    }

    #[test]
    fn stopped_while_the_option_is_only_highlighted_presses_no_return() {
        let (rig, p, ask) = at_hooks_menu(
            "2) cp two.json peek.json; touch stopped ;; Enter) cp gone.json peek.json ;;",
        );
        let running = || !rig.dir.path().join("stopped").exists();
        assert_eq!(
            answer_prompt(&rig.bridge, &p, "eng1", &ask, 2, &running).unwrap(),
            Answered::Stopped
        );
        assert_eq!(pressed(&rig).len(), 1);
        // The person's card says so, and stays.
        let (rig, p, ask) = at_hooks_menu(CODEX);
        let err = answer_click(&rig.bridge, &p, "eng1", &ask, 2, &|| false).unwrap_err();
        assert!(
            matches!(&err, BridgeError::Invalid(m) if m == "Everything was stopped before that answer went."),
            "{err:?}"
        );
        assert_eq!(pressed(&rig), []);
        let done = answer_click(&rig.bridge, &p, "eng1", &ask, 2, &|| true).unwrap();
        assert_eq!(done, Answered::Pressed);
    }

    #[test]
    fn type_line_refuses_blank_or_multiline_text_before_any_call() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        for bad in ["  ", "one\ntwo"] {
            assert!(matches!(
                type_line(&rig.bridge, &p, "eng1", bad, Typing::Seen),
                Err(BridgeError::Invalid(_))
            ));
        }
        assert!(matches!(
            type_line(&rig.bridge, &p, "../x", "hi", Typing::Seen),
            Err(BridgeError::Invalid(_))
        ));
        assert!(rig.calls().is_empty());
    }

    #[test]
    fn type_line_keeps_a_leading_dash_a_value() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        type_line(&rig.bridge, &p, "eng1", "--force", Typing::Seen).unwrap();
        let calls = rig.calls();
        assert_eq!(&calls[1][4..], &["--", "eng1", "--force"]);
        assert_eq!(calls[2][3], "--expect=--force");
    }

    #[test]
    fn type_line_says_when_enter_failed_and_never_types_twice() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        let t = type_line(&rig.bridge, &p, "eng1", "FAILPRESS now", Typing::Seen).unwrap();
        assert!(!t.sent);
        assert!(t.detail.unwrap().contains("expected text not found"));
        assert_eq!(t.kind.as_deref(), Some("failed"));
        assert_eq!(error_kind(&BridgeError::Timeout("x".into())), "timeout");
        assert!(type_line(&rig.bridge, &p, "eng1", "FAILTYPE now", Typing::Seen).is_err());
        assert!(
            type_line(&rig.bridge, &p, "eng1", "fine", Typing::Seen)
                .unwrap()
                .sent
        );
        let types = rig.calls().iter().filter(|c| c[0] == "type").count();
        assert_eq!(types, 3, "one type per attempt");
    }

    #[test]
    fn press_enter_expects_the_typed_line_still_on_screen() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        press_enter(&rig.bridge, &p, "eng1", " -v please ").unwrap();
        assert_eq!(
            &rig.calls()[0],
            &[
                "press",
                "--kitchen",
                "chef",
                "--expect=-v please",
                "--",
                "eng1",
                "Enter"
            ]
        );
        assert!(press_enter(&rig.bridge, &p, "eng1", "FAILPRESS").is_err());
        assert!(matches!(
            press_enter(&rig.bridge, &p, "eng1", "  "),
            Err(BridgeError::Invalid(_))
        ));
        assert_eq!(rig.calls().len(), 2);
    }

    #[test]
    fn a_yes_no_question_is_seen_under_a_footer() {
        let lines = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        for q in [
            "Overwrite? (y/n)",
            "Continue [Y/n]",
            "Trust host (yes/no/[fingerprint])?",
            "Apply? [y/n/a]",
            "ok y/n",
        ] {
            assert!(
                yes_no_question(&lines(&[
                    q,
                    "",
                    "╭────╮",
                    "│ >  │",
                    "╰────╯",
                    "? for shortcuts"
                ])),
                "{q}"
            );
        }
        for not in [
            "Analyzing...",
            "syncing/notes",
            "why/no-op.rs",
            "yesterday/now",
        ] {
            assert!(!yes_no_question(&lines(&[not])), "{not}");
        }
    }

    #[test]
    fn unseen_typing_never_types_over_a_question_or_into_a_blocked_agent() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let refused = |screen: &str| {
            std::fs::write(rig.dir.path().join("peek.json"), screen).unwrap();
            let e = type_line(&rig.bridge, &p, "eng1", "y", Typing::Unseen).unwrap_err();
            assert!(matches!(&e, BridgeError::Refused(_)), "{e:?}");
            e.to_string()
        };
        for screen in [
            r#"{"agent":"eng1","state":"busy","lines":["Overwrite config.toml? (y/n)","  k/eng1 | eng | t1"]}"#,
            r#"{"agent":"eng1","state":"busy","lines":["Do you want to proceed?","❯ 1. Yes","  2. No"]}"#,
            r#"{"agent":"eng1","state":"blocked","lines":["  k/eng1 | eng | t1"]}"#,
        ] {
            assert!(
                refused(screen).starts_with("eng1 is waiting on a question"),
                "{screen}"
            );
        }
        assert!(refused("not json").starts_with("Couldn't read eng1's screen"));
        // A peek that fails outright (kitchen, ssh) is the same refusal, never its raw error.
        std::fs::remove_file(rig.dir.path().join("peek.json")).unwrap();
        let e = type_line(&rig.bridge, &p, "failpeek", "y", Typing::Unseen).unwrap_err();
        assert!(
            matches!(&e, BridgeError::Refused(d) if d.starts_with("Couldn't read failpeek's screen")
                && !d.contains("no running kitchen")),
            "{e:?}"
        );
        assert!(
            rig.calls().iter().all(|c| c[0] == "peek"),
            "no key was sent: {:?}",
            rig.calls()
        );
        // The live view's person sees the question, and their answer goes.
        std::fs::write(
            rig.dir.path().join("peek.json"),
            r#"{"agent":"eng1","state":"busy","lines":["Overwrite config.toml? (y/n)","  k/eng1 | eng | t1"]}"#,
        )
        .unwrap();
        assert!(
            type_line(&rig.bridge, &p, "eng1", "y", Typing::Seen)
                .unwrap()
                .sent
        );
        assert!(rig
            .calls()
            .iter()
            .any(|c| c[0] == "type" && c.last().unwrap() == "y"));
    }

    #[test]
    fn type_line_refuses_an_empty_screen() {
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        assert!(matches!(
            type_line(&rig.bridge, &p, "blank", "hi", Typing::Seen),
            Err(BridgeError::NotDelivered(_))
        ));
        assert!(rig.calls().iter().all(|c| c[0] == "peek"));
    }

    #[test]
    fn clock_out_retires_an_idle_or_working_cook_but_never_the_sous() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        // The Concierge: refused whether or not the warning was confirmed.
        for warned in [false, true] {
            assert!(matches!(
                clock_out(&rig.bridge, &p, "sous", warned),
                Err(BridgeError::Invalid(_))
            ));
        }
        assert!(matches!(
            clock_out(&rig.bridge, &p, "ghost", true),
            Err(BridgeError::Invalid(_))
        ));
        assert!(rig.calls().iter().all(|c| c[0] == "status"));
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"eng1","role":"eng","state":"idle"},{"name":"eng2","role":"eng","state":"busy","active":"t9"},{"name":"eng3","role":"eng","state":"idle","active":null,"queued":2}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        clock_out(&rig.bridge, &p, "eng1", false).unwrap();
        assert_eq!(
            rig.calls().last().unwrap(),
            &[
                "clock-out",
                "--kitchen",
                "chef",
                "--idle-only",
                "--",
                "eng1"
            ]
        );
        // Busy or with queued tickets, without the confirmed warning: refused, so the window asks again with it.
        assert!(matches!(
            clock_out(&rig.bridge, &p, "eng2", false),
            Err(BridgeError::Invalid(_))
        ));
        assert!(matches!(
            clock_out(&rig.bridge, &p, "eng3", false),
            Err(BridgeError::Invalid(_))
        ));
        assert_eq!(
            rig.calls().iter().filter(|c| c[0] == "clock-out").count(),
            1
        );
        // With it: retired.
        for cook in ["eng2", "eng3"] {
            clock_out(&rig.bridge, &p, cook, true).unwrap();
            assert_eq!(
                rig.calls().last().unwrap(),
                &["clock-out", "--kitchen", "chef", "--", cook]
            );
        }
    }

    #[test]
    fn an_older_kitchen_still_retires_an_idle_agent_after_one_more_look() {
        let idle = r#"{"kitchen_id":"i1","agents":[{"name":"eng1","role":"eng","state":"idle"}]}"#;
        let busy = r#"{"kitchen_id":"i1","agents":[{"name":"eng1","role":"eng","state":"busy","active":"t9"}]}"#;
        for refusal in [
            "ERR_USAGE error: unexpected argument '--idle-only' found",
            "ERR_KITCHEN UNSUPPORTED: this kitchen doesn't know the request op \"clock-out-idle\".",
        ] {
            for (then, held, retired) in [
                (idle, false, Ok(true)),
                (idle, true, Ok(false)),
                (
                    busy,
                    false,
                    Err(BridgeError::Invalid(
                        "eng1 has work now: look again before retiring it.".into(),
                    )),
                ),
            ] {
                let rig = Rig::with_status(idle);
                let p = rig.project("box", "chef", "/work/chef");
                let dir = rig.dir.path();
                std::fs::write(dir.join("said"), format!("A shell warning\n{refusal}\n")).unwrap();
                std::fs::write(dir.join("then"), then).unwrap();
                rig.kitchen_cases(&format!(
                    r#"  status) cat '{0}/then' ;;
  clock-out) case "$*" in *--idle-only*) cat '{0}/said' >&2; exit 1 ;; esac ;;"#,
                    dir.display()
                ));
                assert_eq!(
                    clock_out_idle(&rig.bridge, &p, "eng1", &|| held),
                    retired,
                    "{refusal}"
                );
                let calls = rig.calls();
                let plain = ["clock-out", "--kitchen", "chef", "--", "eng1"];
                assert_eq!(
                    calls.iter().filter(|c| **c == plain).count(),
                    usize::from(retired == Ok(true)),
                    "{calls:?}"
                );
            }
        }
    }

    #[test]
    fn any_other_failure_of_the_idle_check_retires_nothing() {
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"eng1","role":"eng","state":"idle"}]}"#,
        );
        let p = rig.project("box", "chef", "/work/chef");
        std::fs::write(rig.dir.path().join("clock-out-refused"), "ERR_KITCHEN disk").unwrap();
        assert!(matches!(
            clock_out(&rig.bridge, &p, "eng1", false),
            Err(BridgeError::Failed(_))
        ));
        let calls = rig.calls();
        assert_eq!(calls.iter().filter(|c| c[0] == "clock-out").count(), 1);
    }

    #[test]
    fn a_paused_or_exited_agent_with_no_work_retires_without_the_idle_check() {
        for state in ["paused", "exited", "blocked", "starting"] {
            let rig = Rig::with_status(&format!(
                r#"{{"kitchen_id":"i1","agents":[{{"name":"eng1","role":"eng","state":"{state}"}}]}}"#
            ));
            let p = rig.project("box", "chef", "/work/chef");
            clock_out(&rig.bridge, &p, "eng1", false).unwrap();
            assert_eq!(
                rig.calls().last().unwrap(),
                &["clock-out", "--kitchen", "chef", "--", "eng1"],
                "{state}"
            );
        }
    }

    #[test]
    fn an_agent_kitchen_says_isnt_idle_is_never_retired_unwarned() {
        // Said on either stream, after a warning of the login shell's.
        for to in ["&2", "&1"] {
            let rig = Rig::with_status(
                r#"{"kitchen_id":"i1","agents":[{"name":"eng1","role":"eng","state":"idle"}]}"#,
            );
            let p = rig.project("box", "chef", "/work/chef");
            rig.kitchen_cases(&format!(
                r#"  clock-out) case "$*" in *--idle-only*) echo 'A shell warning' >&2; echo 'ERR_KITCHEN not_idle: cook eng1 is not idle or has unfinished work' >{to}; exit 1 ;; esac ;;"#
            ));
            assert_eq!(
                clock_out(&rig.bridge, &p, "eng1", false),
                Err(BridgeError::Invalid(
                    "eng1 just got work, or a turn it was released from still runs. Try again once that ends.".into(),
                ))
            );
            let asked = rig.calls().iter().filter(|c| c[0] == "clock-out").count();
            assert_eq!(asked, 1, "no retirement without the idle check");
            clock_out(&rig.bridge, &p, "eng1", true).unwrap();
        }
    }

    /// Stub `claude` and `codex` next to the rig's tools, signed in unless a
    /// `signed-out` file sits beside them; with an `old-cli` file, too old to
    /// say either way.
    fn runtimes(rig: &Rig) {
        use std::os::unix::fs::PermissionsExt;
        // Each says where it stands its own way: codex in words, claude as JSON.
        for (name, out, signed_in) in [
            (
                "claude",
                r#"{"loggedIn":false}"#,
                r#"{ "loggedIn": true, "authMethod": "claude.ai" }"#,
            ),
            ("codex", "Not logged in", "Logged in using ChatGPT"),
        ] {
            let p = rig.dir.path().join(name);
            std::fs::write(
                &p,
                format!("#!/bin/sh\n[ -e \"$(dirname \"$0\")/old-cli\" ] && {{ echo \"error: unknown command\"; exit 1; }}\n[ -e \"$(dirname \"$0\")/signed-out\" ] || {{ echo '{signed_in}'; exit 0; }}\necho '{out}'\nexit 1\n"),
            )
            .unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn the_concierge_picker_greys_out_what_its_mac_cant_run() {
        let rig = Rig::new();
        runtimes(&rig);
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let unavailable = || -> Vec<(&str, Option<String>)> {
            let offer = crate::concierge_model::offer(&rig.bridge, &p).unwrap();
            let picks = offer.picks.into_iter();
            picks.map(|x| (x.id, x.unavailable)).collect()
        };
        let codex = ("codex", Some("can't run a Concierge yet".to_string()));
        let claude = |why: Option<&str>| {
            ["default", "opus", "fable"]
                .map(|id| (id, why.map(String::from)))
                .to_vec()
        };
        let with_codex = |mut picks: Vec<(&'static str, Option<String>)>| {
            picks.push(codex.clone());
            picks
        };
        assert_eq!(unavailable(), with_codex(claude(None)));
        std::fs::write(rig.dir.path().join("signed-out"), "").unwrap();
        let out = Some("not signed in on this Mac");
        assert_eq!(unavailable(), with_codex(claude(out)));
        // A runtime that can't say where it stands isn't greyed out, nor is one on a Mac that
        // can't be reached: the pick is saved here.
        std::fs::write(rig.dir.path().join("old-cli"), "").unwrap();
        assert_eq!(unavailable(), with_codex(claude(None)));
        let away = rig.project("down", "chef", "/work/chef");
        let offer = crate::concierge_model::offer(&rig.bridge, &away).unwrap();
        assert!(offer.picks[..3].iter().all(|x| x.unavailable.is_none()));
    }

    /// The last kitchen call, a hire, with its instructions file's temporary path as `FILE`.
    fn hired(rig: &Rig) -> Vec<String> {
        let mut a = rig.calls().last().unwrap().clone();
        let i = a
            .iter()
            .position(|x| x == "--instructions")
            .expect("a hire with instructions");
        a[i + 1] = "FILE".into();
        a
    }

    /// [`hire`] with a temp folder for kitchen's root and every Keychain token present.
    fn hire_t(
        rig: &Rig,
        p: &Project,
        name: &str,
        folder: &str,
        backend: &str,
        account: Option<&str>,
    ) -> Result<Hire> {
        hire_in(
            &rig.bridge,
            p,
            (name, folder, backend, account),
            &Profile::default(),
            &rig.dir.path().join("kroot"),
            |_| true,
            &|| Ok(()),
        )
    }

    #[test]
    fn a_replacement_starts_with_the_role_model_and_effort_it_was_given() {
        let rig = Rig::new();
        runtimes(&rig);
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let folder = rig.dir.path().to_str().unwrap().to_string();
        let hire_p = |name: &str, profile: &Profile| {
            hire_in(
                &rig.bridge,
                &p,
                (name, &folder, "claude", None),
                profile,
                &rig.dir.path().join("kroot"),
                |_| true,
                &|| Ok(()),
            )
            .unwrap()
        };
        let role = Profile {
            role: Some("eng".into()),
            model: Some("opus".into()),
            effort: Some("high".into()),
            instructions: None,
        };
        assert_eq!(hire_p("eng-moved", &role), Hire::Hired);
        // A kitchen role brings its own instructions, so none are sent with it.
        assert_eq!(
            rig.calls().last().unwrap(),
            &[
                "hire",
                "--kitchen",
                "chef",
                "--cwd",
                &folder,
                "--model",
                "opus",
                "--effort",
                "high",
                "--role",
                "eng",
                "--",
                "eng-moved"
            ]
        );
        let own = Profile {
            effort: Some("low".into()),
            instructions: Some("Only docs.\n".into()),
            ..Profile::default()
        };
        assert_eq!(hire_p("docs-moved", &own), Hire::Hired);
        assert_eq!(
            hired(&rig),
            [
                "hire",
                "--kitchen",
                "chef",
                "--instructions",
                "FILE",
                "--cwd",
                &folder,
                "--effort",
                "low",
                "--",
                "docs-moved"
            ]
        );
        let seen = std::fs::read_to_string(rig.dir.path().join("instructions.seen")).unwrap();
        assert_eq!(seen, "Only docs.\n");
    }

    #[test]
    fn hire_starts_a_cook_in_the_folder_with_its_backend_and_the_default_instructions() {
        for host in [LOCAL, "box"] {
            let rig = Rig::new();
            runtimes(&rig);
            let p = rig.project(host, "chef", "/work/chef");
            let folder = rig.dir.path().to_str().unwrap().to_string();
            let seen =
                || std::fs::read_to_string(rig.dir.path().join("instructions.seen")).unwrap();
            // The temporary file's path is the one argument that changes.
            assert_eq!(
                hire_t(&rig, &p, "codex-1", &folder, "codex", None).unwrap(),
                Hire::Hired
            );
            assert_eq!(
                hired(&rig),
                [
                    "hire",
                    "--kitchen",
                    "chef",
                    "--instructions",
                    "FILE",
                    "--cwd",
                    &folder,
                    "--backend",
                    "codex",
                    "--",
                    "codex-1"
                ],
                "host {host}"
            );
            assert_eq!(seen(), crate::instructions::SEED);
            crate::instructions::set_default(rig.bridge.store(), "Be brief.").unwrap();
            assert_eq!(
                hire_t(&rig, &p, "claude-1", &folder, "claude", None).unwrap(),
                Hire::Hired
            );
            assert_eq!(
                hired(&rig),
                [
                    "hire",
                    "--kitchen",
                    "chef",
                    "--instructions",
                    "FILE",
                    "--cwd",
                    &folder,
                    "--",
                    "claude-1"
                ],
                "host {host}"
            );
            assert_eq!(seen(), "Be brief.\n");
        }
    }

    #[test]
    fn new_names_reserve_roster_aliases_and_concierge_case_insensitively() {
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"Atlas","role":"eng","state":"idle","active":null}]}"#,
        );
        runtimes(&rig);
        let p = rig.project(LOCAL, "chef", "/");
        let p = rig.bridge.store().set_chief(&p.id, "AD").unwrap();
        set_alias(rig.bridge.store(), &p.id, "Atlas", "Maple").unwrap();
        let other = rig.project("box", "other", "/");
        rig.bridge
            .store()
            .rename_project(&other.id, "Cedar 2", None)
            .unwrap();
        crate::session_members::connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        let folder = rig.dir.path().to_str().unwrap();
        for name in ["atlas", "aTlAs", "maple", "ad", "SOUS", "cedar-2", "dragon"] {
            assert!(
                matches!(
                    hire_t(&rig, &p, name, folder, "codex", None).unwrap(),
                    Hire::Problem { .. }
                ),
                "{name} must be reserved"
            );
        }
        assert!(!rig.calls().iter().any(|args| args[0] == "hire"));
    }

    #[test]
    fn a_damaged_session_list_keeps_add_agent_available() {
        let rig = Rig::new();
        runtimes(&rig);
        let folder = rig.dir.path().to_str().unwrap();
        let p = rig.project(LOCAL, "chef", folder);
        let file = rig.bridge.store().dir().join("session-members.json");
        std::fs::write(&file, "{").unwrap();

        assert_eq!(
            hire_t(&rig, &p, "Finch", folder, "codex", None).unwrap(),
            Hire::Hired
        );
        assert!(rig.calls().iter().any(|args| {
            args.first().is_some_and(|arg| arg == "hire")
                && args.last().is_some_and(|arg| arg == "Finch")
        }));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{");
    }

    #[test]
    fn hire_names_what_to_fix_instead_of_hiring() {
        let rig = Rig::new();
        runtimes(&rig);
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let folder = rig.dir.path().to_str().unwrap().to_string();
        let hires = |rig: &Rig| rig.calls().iter().filter(|c| c[0] == "hire").count();
        let problem = |h: Hire| match h {
            Hire::Problem {
                message,
                commands,
                setup,
            } => (message, commands, setup),
            Hire::Hired => panic!("hired"),
        };
        let (m, c, _) = problem(hire_t(&rig, &p, "sous", &folder, "claude", None).unwrap());
        assert!(m.contains("sous is already used"), "{m}");
        assert!(c.is_empty());
        let (m, _, _) =
            problem(hire_t(&rig, &p, "eng1", "/no/such/folder", "codex", None).unwrap());
        assert!(m.contains("/no/such/folder"), "{m}");
        std::fs::write(rig.dir.path().join("signed-out"), "").unwrap();
        // Codex's login is a command to run; Claude Code's is Host setup's sign-in step.
        let (m, c, s) = problem(hire_t(&rig, &p, "eng1", &folder, "codex", None).unwrap());
        assert!(m.contains("isn't signed in on this Mac"), "{m}");
        assert_eq!((c, s), (vec!["codex login"], None));
        let (m, c, s) = problem(hire_t(&rig, &p, "eng1", &folder, "claude", None).unwrap());
        assert!(m.contains("isn't signed in on this Mac"), "{m}");
        assert_eq!((c, s), (vec![], Some("sign_in")));
        assert_eq!(hires(&rig), 0);
        // A runtime too old to say whether it's signed in: kitchen gets to try.
        std::fs::write(rig.dir.path().join("old-cli"), "").unwrap();
        assert_eq!(
            hire_t(&rig, &p, "eng1", &folder, "codex", None).unwrap(),
            Hire::Hired
        );
        std::fs::remove_file(rig.dir.path().join("old-cli")).unwrap();
        assert_eq!(hires(&rig), 1);
        for (name, folder, backend) in [
            ("eng1", "relative/path", "claude"),
            ("eng1", "/", "gemini"),
            ("bad name", "/", "claude"),
        ] {
            assert!(matches!(
                hire_t(&rig, &p, name, folder, backend, None),
                Err(BridgeError::Invalid(_))
            ));
        }
        assert_eq!(hires(&rig), 1);
    }

    /// A saved Claude account in the rig's store: a Keychain one, or a folder logged in once.
    fn saved(rig: &Rig, id: &str, provider: &str, keychain: bool, signed_in: bool) -> String {
        let dir = rig.dir.path().join("acc").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        if signed_in && !keychain {
            std::fs::write(
                dir.join(".claude.json"),
                r#"{"oauthAccount":{"emailAddress":"w@x.com"}}"#,
            )
            .unwrap();
        }
        accounts::add_signed_in(
            rig.bridge.store(),
            id,
            provider,
            &format!("{id}@x.com"),
            dir.to_str().unwrap(),
            None,
            keychain,
        )
        .unwrap();
        dir.to_str().unwrap().to_string()
    }

    #[test]
    fn a_cook_on_a_saved_account_starts_through_the_kitchen_bin_shim_on_todays_kitchen() {
        let rig = Rig::new();
        runtimes(&rig);
        // Signed out on this Mac's own login: a cook on a saved account doesn't need it.
        std::fs::write(rig.dir.path().join("signed-out"), "").unwrap();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let folder = rig.dir.path().to_str().unwrap().to_string();
        saved(&rig, "01acc", "claude", true, true);
        assert_eq!(
            hire_t(&rig, &p, "eng1", &folder, "claude", Some("01acc")).unwrap(),
            Hire::Hired
        );
        let last = hired(&rig);
        assert_eq!(
            last,
            [
                "hire",
                "--kitchen",
                "chef",
                "--instructions",
                "FILE",
                "--cwd",
                &folder,
                "--",
                "eng1"
            ]
        );
        let shim = rig.dir.path().join("kroot/kitchens/i1/bin/claude");
        let text = std::fs::read_to_string(&shim).unwrap();
        let launcher = rig
            .bridge
            .store()
            .dir()
            .join("bin")
            .join(account_launch::LAUNCHER);
        assert!(launcher.exists());
        assert!(
            text.contains(&format!(
                "'eng1') set -- '{}' '{}' '01acc' \"$real\"",
                launcher.display(),
                account_launch::SERVICE
            )),
            "{text}"
        );
        // A hire kitchen refuses leaves the cook's route as it was: none, or its old account.
        assert!(hire_t(&rig, &p, "failhire", &folder, "claude", Some("01acc")).is_err());
        assert!(!std::fs::read_to_string(&shim).unwrap().contains("failhire"));
        let instance = rig.dir.path().join("kroot/kitchens/i1");
        let old = vec!["/old-launcher".to_string()];
        account_launch::set_cook_account(rig.bridge.store(), &instance, "failhire", Some(&old))
            .unwrap();
        assert!(hire_t(&rig, &p, "failhire", &folder, "claude", Some("01acc")).is_err());
        assert!(std::fs::read_to_string(&shim)
            .unwrap()
            .contains("'failhire') set -- '/old-launcher' \"$real\""));
        // The same without an account (signed in on this Mac now): the old route stays too.
        std::fs::remove_file(rig.dir.path().join("signed-out")).unwrap();
        assert!(hire_t(&rig, &p, "failhire", &folder, "claude", None).is_err());
        assert!(std::fs::read_to_string(&shim)
            .unwrap()
            .contains("'failhire') set -- '/old-launcher' \"$real\""));
        account_launch::set_cook_account(rig.bridge.store(), &instance, "failhire", None).unwrap();
        // The same name hired again on this Mac's login no longer goes through the account.
        assert_eq!(
            hire_t(&rig, &p, "eng1", &folder, "claude", Some("claude-default")).unwrap(),
            Hire::Hired
        );
        assert!(!shim.exists());
        assert!(!rig.dir.path().join("kroot/kitchen.json").exists());
    }

    #[test]
    fn a_kitchen_with_accounts_gets_the_launcher_in_kitchen_json_and_hire_account() {
        let rig = Rig::new();
        runtimes(&rig);
        std::fs::write(rig.dir.path().join("kitchen-accounts"), "").unwrap();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let folder = rig.dir.path().to_str().unwrap().to_string();
        saved(&rig, "01acc", "claude", true, true);
        let dir = saved(&rig, "01dir", "claude", false, true);
        assert_eq!(
            hire_t(&rig, &p, "eng1", &folder, "claude", Some("01acc")).unwrap(),
            Hire::Hired
        );
        assert_eq!(
            hired(&rig),
            [
                "hire",
                "--kitchen",
                "chef",
                "--instructions",
                "FILE",
                "--cwd",
                &folder,
                "--account",
                "01acc",
                "--",
                "eng1"
            ]
        );
        assert_eq!(
            hire_t(&rig, &p, "eng2", &folder, "claude", Some("01dir")).unwrap(),
            Hire::Hired
        );
        // With nothing asked of the person, the hire's folder is trusted in its own config.
        let c: serde_json::Value = read_json(&Path::new(&dir).join(".claude.json"))
            .unwrap()
            .unwrap();
        let key = std::fs::canonicalize(&folder).unwrap();
        assert_eq!(
            c["projects"][key.to_str().unwrap()]["hasTrustDialogAccepted"],
            true
        );
        let v: serde_json::Value = read_json(&rig.dir.path().join("kroot/kitchen.json"))
            .unwrap()
            .unwrap();
        let launcher = rig
            .bridge
            .store()
            .dir()
            .join("bin")
            .join(account_launch::LAUNCHER);
        assert_eq!(
            v["accounts"]["01acc"]["launcher"],
            serde_json::json!([launcher.to_str().unwrap(), account_launch::SERVICE, "01acc"])
        );
        assert_eq!(
            v["accounts"]["01dir"]["launcher"],
            serde_json::json!([
                "/usr/bin/env",
                "YOKE_ACCOUNT_LAUNCHED=1",
                format!("CLAUDE_CONFIG_DIR={dir}")
            ])
        );
        assert!(!rig.dir.path().join("kroot/kitchens/i1/bin/claude").exists());
    }

    /// Two saved Codex logins, each hired on: kitchen gets each one's own folder, and each one's
    /// agents and usage are read back as its own.
    #[test]
    fn a_codex_cook_on_a_saved_account_runs_in_that_accounts_folder_on_a_swarm_that_can() {
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"cx1","role":"eng","state":"idle","active":null,"backend":"codex","account":"01one"},{"name":"cx2","role":"eng","state":"idle","active":null,"backend":"codex","account":"01two"},{"name":"cx3","role":"eng","state":"idle","active":null,"backend":"codex"}]}"#,
        );
        runtimes(&rig);
        let root = rig.dir.path().join("kroot");
        std::fs::create_dir_all(root.join("kitchens/i1")).unwrap();
        std::fs::write(
            root.join("kitchen.json"),
            r#"{"accounts":{"mine":{"launcher":["/x"]}}}"#,
        )
        .unwrap();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let folder = rig.dir.path().to_str().unwrap().to_string();
        let store = rig.bridge.store();
        let logins = accounts::short_codex_root(store);
        for (id, used) in [("01one", 12), ("01two", 88)] {
            let day = logins.path().join(id).join("sessions/2026/12/23");
            std::fs::create_dir_all(&day).unwrap();
            let line = serde_json::json!({"payload": {"rate_limits": {"primary": {
                "used_percent": used, "window_minutes": 300, "resets_at": 4_000_000_000_i64}}}});
            std::fs::write(day.join("rollout-1.jsonl"), format!("{line}\n")).unwrap();
            let dir = logins.path().join(id);
            std::fs::write(dir.join("auth.json"), "{}").unwrap();
            accounts::add_signed_in(store, id, "codex", id, dir.to_str().unwrap(), None, false)
                .unwrap();
        }
        saved(&rig, "01deep", "codex", false, false);
        let outside = tempfile::tempdir_in("/tmp").unwrap();
        std::fs::write(outside.path().join("auth.json"), "{}").unwrap();
        let dir = outside.path().to_str().unwrap();
        accounts::add_signed_in(store, "01out", "codex", "01out", dir, None, false).unwrap();
        let ready = || codex_accounts_in(&rig.bridge, &p, &root).unwrap();
        let state = |v: u64| {
            let state = format!(r#"{{"version":{v}}}"#);
            std::fs::write(root.join("kitchens/i1/state.json"), state).unwrap();
        };
        let refused = |id: &str, name: &str| match hire_t(
            &rig,
            &p,
            name,
            &folder,
            "codex",
            Some(id),
        )
        .unwrap()
        {
            Hire::Problem { message, .. } => message,
            Hire::Hired => panic!("hired"),
        };
        // An older supervisor, or an older kitchen command beside a new one, changes nothing.
        state(10);
        std::fs::write(rig.dir.path().join("kitchen-accounts"), "").unwrap();
        assert!(!ready().supported);
        assert!(refused("01one", "new1").contains("this Mac's Codex login for now"));
        std::fs::remove_file(rig.dir.path().join("kitchen-accounts")).unwrap();
        state(11);
        assert!(!ready().supported);
        std::fs::write(rig.dir.path().join("kitchen-accounts"), "").unwrap();
        let deep = vec!["01deep".to_string(), "01out".to_string()];
        assert_eq!(
            ready(),
            CodexAccounts {
                supported: true,
                sign_in_again: deep
            }
        );
        for id in ["01deep", "01out"] {
            assert!(refused(id, "new1").contains("Sign in to it again"));
        }
        let file = || {
            let v: serde_json::Value = read_json(&root.join("kitchen.json")).unwrap().unwrap();
            v["accounts"].clone()
        };
        assert_eq!(file(), serde_json::json!({"mine": {"launcher": ["/x"]}}));
        assert_eq!(
            rig.calls().iter().filter(|c| c[0] == "hire").count(),
            4,
            "--help only"
        );

        for (id, name) in [("01one", "new1"), ("01two", "new2")] {
            let hire = hire_t(&rig, &p, name, &folder, "codex", Some(id)).unwrap();
            assert_eq!(hire, Hire::Hired);
            let sent = hired(&rig);
            let at = sent.iter().position(|a| a == "--account").unwrap();
            assert_eq!(&sent[at + 1..], [id, "--", name]);
            assert!(sent.windows(2).any(|w| w == ["--backend", "codex"]));
        }
        let home = |id: &str| logins.path().join(id).to_str().unwrap().to_string();
        assert_eq!(
            file(),
            serde_json::json!({"mine": {"launcher": ["/x"]},
                "01one": {"codex_home": home("01one")}, "01two": {"codex_home": home("01two")}})
        );
        // This Mac's own login still goes without an account.
        hire_t(&rig, &p, "new3", &folder, "codex", Some("codex-default")).unwrap();
        assert!(!hired(&rig).contains(&"--account".to_string()));
        // After a restart kitchen names each agent's account, and its usage is that folder's.
        let mut st = rig.bridge.status(&p).unwrap();
        crate::hired_on::stamp_in(store, &p, &mut st, &root).unwrap();
        let on: Vec<_> = st.agents.iter().map(|a| a.account.as_deref()).collect();
        assert_eq!(on, [Some("01one"), Some("01two"), None]);
        // This Mac's own login is listed too, so its home is a stand-in with a reading of its own.
        let mac = tempfile::tempdir().unwrap();
        let day = mac.path().join(".codex/sessions/2026/12/23");
        std::fs::create_dir_all(&day).unwrap();
        let line = serde_json::json!({"payload": {"rate_limits": {"primary": {
            "used_percent": 41, "window_minutes": 300, "resets_at": 4_000_000_000_i64}}}});
        std::fs::write(day.join("rollout-1.jsonl"), format!("{line}\n")).unwrap();
        let no_keychain = |_: &str| panic!("a Codex login has no token");
        let views = accounts::list_with(store, &[], no_keychain, 0, mac.path()).unwrap();
        let used = |id: &str| {
            let view = views.iter().find(|v| v.account.id == id).unwrap();
            view.meter.as_ref().unwrap().windows[0].used_percent
        };
        assert_eq!((used("01one"), used("01two")), (12.0, 88.0));
        assert_eq!(used("codex-default"), 41.0);
    }

    #[test]
    fn a_hire_on_an_account_it_cant_run_on_says_so_and_hires_nothing() {
        let rig = Rig::new();
        runtimes(&rig);
        let local = rig.project(LOCAL, "chef", "/work/chef");
        let remote = rig.project("box", "chef", "/work/chef");
        let folder = rig.dir.path().to_str().unwrap().to_string();
        saved(&rig, "01cdx", "codex", false, true);
        let acc = saved(&rig, "01acc", "claude", false, true);
        accounts::set_trust(rig.bridge.store(), "01acc", true, &[]).unwrap();
        saved(&rig, "01out", "claude", false, false);
        let problem = |h: Result<Hire>| match h.unwrap() {
            Hire::Problem { message, .. } => message,
            Hire::Hired => panic!("hired"),
        };
        let m = problem(hire_t(
            &rig,
            &local,
            "eng1",
            &folder,
            "codex",
            Some("01cdx"),
        ));
        assert!(
            m.contains("Every Codex agent uses this Mac's Codex login"),
            "{m}"
        );
        let m = problem(hire_t(
            &rig,
            &remote,
            "eng1",
            &folder,
            "claude",
            Some("01acc"),
        ));
        assert!(
            m.contains("Saved accounts are for agents on this Mac"),
            "{m}"
        );
        let m = problem(hire_t(
            &rig,
            &local,
            "eng1",
            &folder,
            "claude",
            Some("01out"),
        ));
        assert!(m.contains("isn't signed in any more"), "{m}");
        // A token past its end date (or gone from the Keychain) says where to renew it.
        saved(&rig, "01end", "claude", true, true);
        let m = problem(hire_in(
            &rig.bridge,
            &local,
            ("eng1", &folder, "claude", Some("01end")),
            &Profile::default(),
            &rig.dir.path().join("kroot"),
            |_| false,
            &|| Ok(()),
        ));
        assert!(m.contains("Renew it in Settings → Accounts"), "{m}");
        assert!(matches!(
            hire_t(&rig, &local, "eng1", &folder, "codex", Some("01acc")),
            Err(BridgeError::Invalid(_))
        ));
        assert!(hire_t(&rig, &local, "eng1", &folder, "claude", Some("nope")).is_err());
        assert_eq!(rig.calls().iter().filter(|c| c[0] == "hire").count(), 0);
        // Refused before anything changed: not even the folder's trust on the account that said yes.
        let c: serde_json::Value = read_json(&Path::new(&acc).join(".claude.json"))
            .unwrap()
            .unwrap();
        assert!(c.get("projects").is_none(), "{c}");
    }

    #[test]
    fn hire_check_prints_a_signed_out_claude_found_only_on_the_login_shell_path() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join("npm-global/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, "#!/bin/sh\necho 'Not logged in'\nexit 1\n").unwrap();
        std::fs::set_permissions(&claude, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        // The login shell's profile is the only place that puts it on the PATH.
        std::fs::write(
            home.path().join(".profile"),
            format!("PATH={}:$PATH\n", bin.display()),
        )
        .unwrap();
        let out = std::process::Command::new("/bin/sh")
            .env("SHELL", "/bin/sh")
            .env("HOME", home.path())
            .env("PATH", "/usr/bin:/bin")
            .args(["-c", HIRE_CHECK, "check", "claude", "/", ""])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(SIGNED_OUT));
        let stdout = String::from_utf8(out.stdout).unwrap();
        let runtime = stdout.lines().find_map(|l| l.strip_prefix("runtime="));
        assert_eq!(runtime, Some(claude.to_str().unwrap()));
    }

    #[test]
    fn hire_check_names_a_missing_runtime_and_a_missing_folder() {
        let home = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            std::process::Command::new("/bin/sh")
                .env("SHELL", "/bin/sh")
                .env("HOME", home.path())
                .args(["-c", HIRE_CHECK, "check"])
                .args(args)
                .status()
                .unwrap()
                .code()
        };
        assert_eq!(run(&["yoke-test-no-such-runtime", "/"]), Some(NO_RUNTIME));
        assert_eq!(run(&["sh", "/no/such/folder"]), Some(NO_FOLDER));
        let fix =
            |code, backend, place, local| match check_problem(code, backend, "/w", place, local) {
                Some(Hire::Problem {
                    message,
                    commands,
                    setup,
                }) => (message, commands, setup),
                other => panic!("{other:?}"),
            };
        assert_eq!(
            fix(Some(NO_RUNTIME), "codex", "box", false),
            (
                "Yoke can't find Codex on box. If it isn't installed, run these in Terminal on box, one at a time, to install it and sign in. Then click Add again.".to_string(),
                vec!["npm install -g @openai/codex", "codex login"],
                None
            )
        );
        // Claude Code on another host is still commands; on this Mac, Host setup installs it.
        let (_, c, s) = fix(Some(NO_RUNTIME), "claude", "box", false);
        assert_eq!(
            (c, s),
            (
                vec![
                    "curl -fsSL https://claude.ai/install.sh | bash",
                    "claude auth login"
                ],
                None
            )
        );
        let (m, c, s) = fix(Some(NO_RUNTIME), "claude", "this Mac", true);
        assert_eq!(
            (m.as_str(), c, s),
            ("Yoke can't find Claude Code on this Mac. Install it, sign in, then click Add again.", vec![], Some("claude"))
        );
        let (_, c, s) = fix(Some(SIGNED_OUT), "claude", "box", false);
        assert_eq!((c, s), (vec!["claude auth login"], None));
        assert_eq!(check_problem(Some(0), "codex", "/w", "box", false), None);
        for code in [None, Some(3)] {
            let (message, commands, setup) = fix(code, "claude", "this Mac", true);
            assert!(
                message.starts_with("Yoke couldn't check Claude Code on this Mac"),
                "{message}"
            );
            assert_eq!((commands, setup), (vec![], None));
        }
    }

    #[test]
    fn save_image_writes_the_bytes_on_the_cooks_host() {
        use base64::Engine;
        let png = [0x89u8, b'P', b'N', b'G', 0, 1, 2, 255].repeat(40_000);
        let data = base64::engine::general_purpose::STANDARD.encode(&png);
        for host in [LOCAL, "box"] {
            let rig = Rig::new();
            let p = rig.project(host, "chef", "/work/chef");
            let path = save_image(&rig.bridge, &p, "eng1", &data, "PNG").unwrap();
            assert!(
                path.contains("/yoke-paste-") && path.ends_with(".png"),
                "{path}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), png, "host {host}");
            std::fs::remove_file(&path).unwrap();
        }
        let rig = Rig::new();
        let p = rig.project(LOCAL, "chef", "/work/chef");
        assert!(matches!(
            save_image(&rig.bridge, &p, "eng1", &data, "exe"),
            Err(BridgeError::Invalid(_))
        ));
        assert!(matches!(
            save_image(&rig.bridge, &p, "eng1", "not base64!", "png"),
            Err(BridgeError::Invalid(_))
        ));
    }

    #[test]
    fn a_session_is_turns_and_the_screen_only_from_a_kitchen_without_them() {
        use crate::transcripts::{Read, Turn, Turns};
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        let answer = rig.dir.path().join("transcript.json");
        let refuse = |words: &str| std::fs::write(rig.dir.path().join("transcript.err"), words);
        std::fs::write(
            &answer,
            r#"{"agent":"eng1","turns":[{"role":"assistant","text":"Done.","time":"2026-01-02T03:04:05Z"}],"cursor":"s1:9","more":false}"#,
        )
        .unwrap();
        let turns = Read::Turns(Turns {
            since: Some("s1:4".into()),
            turns: vec![Turn {
                role: "assistant".into(),
                text: "Done.".into(),
            }],
            cursor: Some("s1:9".into()),
        });
        assert_eq!(
            session(&rig.bridge, &p, "eng1", Some("s1:4")).unwrap(),
            turns
        );
        assert_eq!(
            rig.calls(),
            [[
                "transcript",
                "--kitchen",
                "chef",
                "--since",
                "s1:4",
                "--",
                "eng1"
            ]]
        );
        for old in [
            "ERR_USAGE error: unrecognized subcommand 'transcript'",
            "UNSUPPORTED: This kitchen's supervisor does not support transcripts. Restart it.",
        ] {
            refuse(old).unwrap();
            let read = session(&rig.bridge, &p, "eng1", None).unwrap();
            assert!(matches!(read, Read::Screen(l) if !l.is_empty()), "{old}");
        }
        let before = rig.calls().len();
        for other in [
            "UNSUPPORTED: kitchen can't read an agy cook's conversation",
            "ssh: timed out",
        ] {
            refuse(other).unwrap();
            assert!(session(&rig.bridge, &p, "eng1", None).is_err(), "{other}");
        }
        assert!(
            rig.calls()[before..].iter().all(|c| c[0] == "transcript"),
            "no screen is read for any other failure"
        );
    }

    #[test]
    fn peek_full_returns_the_screen() {
        let rig = Rig::new();
        let p = rig.project("box", "chef", "/work/chef");
        let s = peek(&rig.bridge, &p, "eng1", true).unwrap();
        assert_eq!(s.state, "busy");
        assert_eq!(
            s.lines.last().map(String::as_str),
            Some("  k/eng1 | eng | t1")
        );
        assert_eq!(
            &rig.calls()[0],
            &["peek", "--kitchen", "chef", "--full", "--", "eng1"]
        );
    }

    /// A project with agents Atlas (shown as Maple) and eng1, a Concierge called AD, a connected
    /// session Dragon and another project called Cedar 2, whose Concierge is Oak.
    fn crowded() -> (Rig, Project) {
        let rig = Rig::with_status(
            r#"{"kitchen_id":"i1","agents":[{"name":"sous","role":"sous","state":"idle"},{"name":"Atlas","role":"eng","state":"idle"},{"name":"eng1","role":"eng","state":"idle"}]}"#,
        );
        let p = rig.project("box", "ad", "/");
        let store = rig.bridge.store();
        let p = store.set_chief(&p.id, "AD").unwrap();
        set_alias(store, &p.id, "Atlas", "Maple").unwrap();
        let other = rig.project("box", "other", "/");
        store.rename_project(&other.id, "Cedar 2", None).unwrap();
        store.set_chief(&other.id, "Oak").unwrap();
        crate::session_members::connect(&rig.bridge, &p, "Dragon", "Ana").unwrap();
        (rig, p)
    }

    #[test]
    fn renaming_an_agent_to_a_name_in_use_is_refused() {
        let (rig, p) = crowded();
        for name in [
            "maple",
            "ATLAS",
            "ad",
            "Concierge",
            "sous",
            "cedar-2",
            "oak",
            "dragon",
        ] {
            let e = rename(&rig.bridge, &p, "eng1", name).unwrap_err();
            assert_eq!(e.to_string(), name_taken_text(name), "{name}");
        }
        let names = load_aliases(rig.bridge.store()).unwrap().projects[&p.id].clone();
        assert_eq!(names, BTreeMap::from([("Atlas".into(), "Maple".into())]));
    }

    #[test]
    fn no_agent_or_concierge_can_be_named_help() {
        let (rig, p) = crowded();
        for name in ["help", "Help"] {
            let why = format!("{name} is used by Yoke's Help: choose another name.");
            let e = rename(&rig.bridge, &p, "eng1", name).unwrap_err();
            assert_eq!(e, BridgeError::Invalid(why.clone()));
            let e = rename_concierge(&rig.bridge, &p, name).unwrap_err();
            assert_eq!(e, BridgeError::Invalid(why.clone()));
            let hired = hire(
                &rig.bridge,
                &p,
                name,
                "/",
                "claude",
                None,
                &Profile::default(),
            );
            let Ok(Hire::Problem { message, .. }) = hired else {
                panic!("{name}: {hired:?}");
            };
            assert_eq!(message, why);
        }
        assert!(!rig.calls().iter().any(|c| c[0] == "hire"));
        assert_eq!(rig.bridge.store().get_project(&p.id).unwrap().chief, "AD");
        rename(&rig.bridge, &p, "eng1", "helper").unwrap();
        let p = rename_concierge(&rig.bridge, &p, "Help desk").unwrap();
        assert_eq!(p.chief, "Help desk");
    }

    #[test]
    fn an_agent_or_concierge_already_named_help_keeps_the_name() {
        let (rig, p) = crowded();
        let store = rig.bridge.store();
        std::fs::write(
            store.dir().join(FILE),
            format!(r#"{{"projects":{{"{}":{{"eng1":"Help"}}}}}}"#, p.id),
        )
        .unwrap();
        let kept = rename(&rig.bridge, &p, "Atlas", "Oakley").unwrap();
        assert_eq!(kept.projects[&p.id]["eng1"], "Help");
        // Saving the same name again, or going back to an agent's own, isn't a new name.
        rename(&rig.bridge, &p, "eng1", "Help").unwrap();
        set_alias(store, &p.id, "help", "Ada").unwrap();
        set_alias(store, &p.id, "help", "help").unwrap();

        rename(&rig.bridge, &p, "eng1", "").unwrap();
        let mut saved = store.load_projects().unwrap().unwrap();
        saved.iter_mut().find(|x| x.id == p.id).unwrap().chief = "Help".into();
        store.save_projects(&saved).unwrap();
        let p = store.get_project(&p.id).unwrap();
        assert_eq!(
            rename_concierge(&rig.bridge, &p, "Help").unwrap().chief,
            "Help"
        );
    }

    #[test]
    fn a_moved_agent_already_named_help_can_take_its_name_back() {
        let rig = Rig::new();
        runtimes(&rig);
        let p = rig.project(LOCAL, "chef", "/work/chef");
        let folder = rig.dir.path().to_str().unwrap().to_string();
        assert_eq!(
            hire_t(&rig, &p, "help", &folder, "claude", None).unwrap(),
            Hire::Hired
        );
    }

    #[test]
    fn an_agent_keeps_or_goes_back_to_its_own_names() {
        let (rig, p) = crowded();
        let store = rig.bridge.store();
        for (name, shown) in [
            ("maple", Some("maple")),
            ("Atlas", None),
            ("Birch", Some("Birch")),
            ("", None),
        ] {
            rename(&rig.bridge, &p, "Atlas", name).unwrap();
            let a = load_aliases(store).unwrap();
            let got = a.projects.get(&p.id).and_then(|n| n.get("Atlas"));
            assert_eq!(got.map(String::as_str), shown, "{name}");
        }
        rename(&rig.bridge, &p, "eng1", "Builder").unwrap();
    }

    #[test]
    fn renaming_the_concierge_to_a_name_in_use_is_refused() {
        let (rig, p) = crowded();
        for name in ["eng1", "Maple", "atlas", "cedar-2", "Oak", "DRAGON"] {
            let e = rename_concierge(&rig.bridge, &p, name).unwrap_err();
            assert_eq!(e.to_string(), name_taken_text(name), "{name}");
        }
        assert_eq!(rig.bridge.store().get_project(&p.id).unwrap().chief, "AD");
    }

    #[test]
    fn the_concierge_keeps_or_goes_back_to_its_own_names() {
        let (rig, p) = crowded();
        for (name, chief) in [
            ("ad", "ad"),
            ("Concierge", "Concierge"),
            ("sous", "sous"),
            ("Juniper", "Juniper"),
            ("", ""),
        ] {
            let got = rename_concierge(&rig.bridge, &p, name).unwrap();
            assert_eq!(got.chief, chief, "{name}");
        }
    }

    #[test]
    fn an_unreadable_swarm_still_keeps_renames_clear_of_saved_names() {
        let (rig, p) = crowded();
        let store = rig.bridge.store();
        let p = store
            .modify_project(&p.id, |p| p.kitchen.host = "down".into())
            .unwrap();
        let e = rename_concierge(&rig.bridge, &p, "Maple").unwrap_err();
        assert_eq!(e.to_string(), name_taken_text("Maple"));
        assert_eq!(
            rename_concierge(&rig.bridge, &p, "Juniper").unwrap().chief,
            "Juniper"
        );
    }
}
