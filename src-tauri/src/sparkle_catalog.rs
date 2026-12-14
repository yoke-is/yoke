//! Reconcile Yoke's definitions with the key's organization. Only catalog names are touched;
//! Sparkle retains its audit trail and previous live versions for restoration.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

#[path = "sparkle_catalog_journal.rs"]
pub mod journal;

const BASE: &str = "https://api.sparkle.ai/public/v1";
static SYNC: std::sync::Mutex<()> = std::sync::Mutex::new(());
type PreparationLocks = HashMap<PathBuf, Arc<Mutex<()>>>;
static PREPARING: LazyLock<Mutex<PreparationLocks>> = LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug, Clone)]
pub struct Failure {
    pub message: String,
    pub status: Option<u16>,
}

impl Failure {
    pub fn credentials_rejected(&self) -> bool {
        matches!(self.status, Some(401 | 403))
    }
}
impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self {
            message,
            status: None,
        }
    }
}
impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for Failure {}

pub struct Http {
    base: String,
    key: String,
    agent: ureq::Agent,
}

impl Http {
    pub fn new(key: String) -> Self {
        Self {
            base: BASE.into(),
            key,
            agent: ureq::AgentBuilder::new()
                .timeout(Duration::from_secs(30))
                .redirects(0)
                .build(),
        }
    }

    fn decode(response: Result<ureq::Response, ureq::Error>) -> Result<serde_json::Value, Failure> {
        response.map_err(|e| {
            let status = match &e { ureq::Error::Status(code, _) => Some(*code), _ => None };
            let message = match e {
            ureq::Error::Status(401 | 403, _) => "Sparkle refused moment setup. Check your key and organization permissions in Settings.".to_owned(),
            ureq::Error::Status(429, _) => "Sparkle is busy. Try moment setup again in a minute.".to_owned(),
            ureq::Error::Status(code, _) => format!("Sparkle couldn't set up moments (HTTP {code})."),
            ureq::Error::Transport(_) => "Couldn't reach Sparkle for moment setup.".to_owned(),
            };
            Failure { message, status }
        })?.into_json()
            .map_err(|_| "Sparkle returned an unreadable moment definition.".into())
    }
}

impl Api for Http {
    fn scope(&self) -> String {
        format!("{:x}", Sha256::digest(self.key.as_bytes()))
    }
    fn list(&self) -> Result<Vec<Moment>, Failure> {
        let mut all = Vec::new();
        let mut cursors = HashSet::new();
        let mut cursor: Option<String> = None;
        for _ in 0..20 {
            let mut request = self
                .agent
                .get(&format!("{}/moments", self.base))
                .set("X-API-Key", &self.key)
                .query("limit", "100");
            if let Some(c) = &cursor {
                request = request.query("cursor", c);
            }
            let page = Self::decode(request.call())?;
            let items = page
                .get("items")
                .and_then(|v| v.as_array())
                .ok_or("Sparkle returned an unreadable moment list.")?;
            for item in items {
                all.push(
                    serde_json::from_value(item.clone())
                        .map_err(|_| "Sparkle returned an unreadable moment definition.")?,
                );
            }
            match page
                .pointer("/page_info/has_next_page")
                .and_then(|v| v.as_bool())
            {
                Some(false) => return Ok(all),
                Some(true) => {
                    let next = page
                        .pointer("/page_info/end_cursor")
                        .and_then(|v| v.as_str())
                        .filter(|c| !c.is_empty())
                        .ok_or("Sparkle's moment list has no next cursor.")?;
                    if !cursors.insert(next.to_owned()) {
                        break;
                    }
                    cursor = Some(next.to_owned());
                }
                None => return Err("Sparkle returned an unreadable moment page.".into()),
            }
        }
        Err("Sparkle's moment list didn't end.".into())
    }

    fn write(
        &self,
        method: &str,
        path: &str,
        key: &str,
        body: serde_json::Value,
    ) -> Result<Moment, Failure> {
        let request = self
            .agent
            .request(method, &format!("{}{path}", self.base))
            .set("X-API-Key", &self.key)
            .set("Idempotency-Key", key);
        serde_json::from_value(Self::decode(request.send_json(body))?)
            .map_err(|_| "Sparkle returned an unreadable moment definition.".into())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Examples {
    pub fire: Vec<String>,
    pub skip: Vec<String>,
}

/// The fields Yoke owns. Sparkle's display color is deliberately left to the person.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Definition {
    pub name: String,
    pub label: String,
    pub when: String,
    pub not_when: String,
    pub examples: Examples,
    pub timing: String,
    pub min_confidence: f64,
}

#[derive(Deserialize)]
struct Catalog {
    version: u32,
    moments: Vec<CatalogEntry>,
}

#[derive(Deserialize)]
struct CatalogEntry {
    name: String,
    label: String,
    fires_when: String,
    not_when: String,
    examples: Vec<String>,
    negatives: Vec<String>,
    timing: CatalogTiming,
    confidence: f64,
    enabled: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum CatalogTiming {
    Act,
    Settle,
}

/// Catalog timing describes urgency; Sparkle's `act` instead waits for an exchange to settle.
pub fn parse(source: &str) -> Result<Vec<Definition>, String> {
    let catalog: Catalog =
        serde_json::from_str(source).map_err(|_| "Yoke's moment catalog couldn't be read.")?;
    if catalog.version != 1 {
        return Err("Yoke's moment catalog has an unsupported version.".into());
    }
    let lines = |values: Vec<String>| {
        values
            .into_iter()
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty())
            .collect()
    };
    let selected: Vec<_> = catalog
        .moments
        .into_iter()
        .filter(|m| m.enabled)
        .map(|m| Definition {
            name: m.name.trim().into(),
            label: m.label.trim().into(),
            when: m.fires_when.trim().into(),
            not_when: m.not_when.trim().into(),
            examples: Examples {
                fire: lines(m.examples),
                skip: lines(m.negatives),
            },
            timing: match m.timing {
                CatalogTiming::Act => "answer",
                CatalogTiming::Settle => "act",
            }
            .into(),
            min_confidence: m.confidence,
        })
        .collect();
    valid(&selected)?;
    Ok(selected)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Preview,
    Undo,
    Resume,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Setup {
    pub message: Option<String>,
    pub missing: Vec<String>,
    pub automatic: Option<bool>,
    pub can_undo: bool,
    pub changes: Vec<String>,
    pub preview: Vec<Outcome>,
}

/// Uses the same key and account root as Memory. Preview never creates history or sends chat.
pub fn prepare(
    key: String,
    root: &std::path::Path,
    actor: &str,
    action: Option<Action>,
    allowed: &impl Fn() -> bool,
) -> Result<(Setup, Vec<String>), Failure> {
    let catalog = bundled()?;
    let api = Http::new(key);
    prepare_api(&api, &catalog, root, actor, action, allowed)
}

fn prepare_api(
    api: &impl Api,
    catalog: &[Definition],
    root: &std::path::Path,
    actor: &str,
    action: Option<Action>,
    allowed: &impl Fn() -> bool,
) -> Result<(Setup, Vec<String>), Failure> {
    if !allowed() {
        return Err("Moment setup stopped.".into());
    }
    let preparation = {
        let mut roots = PREPARING
            .lock()
            .map_err(|_| "Moment setup was interrupted. Restart Yoke to retry.")?;
        Arc::clone(
            roots
                .entry(root.to_path_buf())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    };
    let _guard = if action.is_none() {
        preparation.try_lock().map_err(|error| match error {
            std::sync::TryLockError::WouldBlock => {
                "Moment setup is already running. Open Memory again when it finishes."
            }
            std::sync::TryLockError::Poisoned(_) => {
                "Moment setup was interrupted. Restart Yoke to retry."
            }
        })?
    } else {
        preparation
            .lock()
            .map_err(|_| "Moment setup was interrupted. Restart Yoke to retry.")?
    };
    if !allowed() {
        return Err("Moment setup stopped.".into());
    }
    let desired = signature(&(api.scope(), catalog));
    let path = root.join("moment-setup.json");
    if matches!(action, Some(Action::Preview)) {
        let mut preview = sync(api, catalog, true, allowed, &mut journal::Preview)?;
        let current = api.list()?;
        // Opening history creates only a lock, never a mutation record; no history on first preview.
        let (automatic, can_undo, changes, message) = if path.exists() {
            let history = journal::FileJournal::open(&path, actor)?;
            let (automatic, can_undo, changes) = history_summary(&history);
            let message = history
                .failure()
                .filter(|failure| failure.desired == desired && failure.recent())
                .map(|failure| retry_note(&failure.message));
            (automatic, can_undo, changes, message)
        } else {
            (true, false, vec![], None)
        };
        if !automatic {
            for outcome in &mut preview {
                if !matches!(outcome.change, Change::Unchanged | Change::Disabled) {
                    outcome.change = Change::Paused;
                }
            }
        }
        if !allowed() {
            return Err("Moment setup stopped.".into());
        }
        return Ok((
            Setup {
                message,
                missing: missing(catalog, &current),
                automatic: Some(automatic),
                can_undo,
                changes,
                preview,
            },
            active_kinds(catalog, &current),
        ));
    }
    let mut history = journal::FileJournal::open(&path, actor)?;
    if action.is_none() {
        if let Some(failure) = history
            .failure()
            .filter(|failure| failure.desired == desired && failure.recent())
        {
            let current = api.list()?;
            if !allowed() {
                return Err("Moment setup stopped.".into());
            }
            if observed(&current) == failure.observed {
                let message = Some(retry_note(&failure.message));
                let (automatic, can_undo, changes) = history_summary(&history);
                return Ok((
                    Setup {
                        message,
                        missing: missing(catalog, &current),
                        automatic: Some(automatic),
                        can_undo,
                        changes,
                        preview: vec![],
                    },
                    active_kinds(catalog, &current),
                ));
            }
        }
    }
    let message = if matches!(action, Some(Action::Undo)) {
        let outcomes = journal::undo(api, &mut history, allowed)?;
        Some(
            outcomes
                .into_iter()
                .map(|o| {
                    if o.restored {
                        format!("{}: restored", o.name)
                    } else {
                        format!("{}: {}", o.name, o.reason.unwrap_or_default())
                    }
                })
                .collect::<Vec<_>>()
                .join("; "),
        )
    } else {
        if matches!(action, Some(Action::Resume)) {
            history.resume()?;
        }
        match sync(api, catalog, false, allowed, &mut history) {
            Ok(_) => None,
            Err(error) if error.credentials_rejected() => return Err(error),
            Err(error) => Some(error.message),
        }
    };
    if !allowed() {
        return Err("Moment setup stopped.".into());
    }
    let current = api.list()?;
    if !allowed() {
        return Err("Moment setup stopped.".into());
    }
    history.record_failure(
        desired,
        observed(&current),
        if matches!(action, Some(Action::Undo)) {
            None
        } else {
            message.clone()
        },
    )?;
    let (automatic, can_undo, changes) = history_summary(&history);
    Ok((
        Setup {
            message,
            missing: missing(catalog, &current),
            automatic: Some(automatic),
            can_undo,
            changes,
            preview: vec![],
        },
        active_kinds(catalog, &current),
    ))
}

fn signature(value: &impl Serialize) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(value).expect("JSON data is serializable"))
    )
}

fn observed(moments: &[Moment]) -> String {
    let mut ordered: Vec<_> = moments.iter().collect();
    ordered.sort_by(|a, b| a.id.cmp(&b.id));
    signature(&ordered)
}

fn retry_note(message: &str) -> String {
    format!("{message} Automatic setup waits up to five minutes before retrying unchanged state. Retry setup tries now.")
}

fn history_summary(history: &journal::FileJournal) -> (bool, bool, Vec<String>) {
    (
        history.automatic(),
        history.can_undo(),
        history
            .entries()
            .iter()
            .map(|e| {
                format!(
                    "{}: {} by {}",
                    e.name,
                    if e.superseded {
                        "replaced by later setup"
                    } else if e.undone {
                        "undone"
                    } else if e.complete {
                        "set up"
                    } else {
                        "partly set up"
                    },
                    e.by
                )
            })
            .collect(),
    )
}

pub fn bundled() -> Result<Vec<Definition>, String> {
    parse(include_str!("../../src/memory/momentCatalog.json"))
}

/// Live catalog definitions plus built-ins; unavailable names remain visible in the report.
pub fn active_kinds(catalog: &[Definition], moments: &[Moment]) -> Vec<String> {
    let unavailable = missing(catalog, moments);
    kinds(catalog)
        .into_iter()
        .filter(|k| !unavailable.contains(k))
        .collect()
}

pub fn kinds(catalog: &[Definition]) -> Vec<String> {
    let mut kinds: Vec<String> = ["decision", "request.do", "work_item", "next_steps"]
        .into_iter()
        .map(String::from)
        .collect();
    for d in catalog {
        if !kinds.contains(&d.name) {
            kinds.push(d.name.clone());
        }
    }
    kinds
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Moment {
    pub id: String,
    #[serde(flatten)]
    pub definition: Definition,
    pub status: String,
    pub version: u32,
    pub live_version: Option<u32>,
}

pub trait Api {
    fn scope(&self) -> String {
        String::new()
    }
    fn list(&self) -> Result<Vec<Moment>, Failure>;
    fn write(
        &self,
        method: &str,
        path: &str,
        key: &str,
        body: serde_json::Value,
    ) -> Result<Moment, Failure>;
}

pub trait Journal {
    fn enabled(&self) -> bool {
        true
    }
    fn begin(&mut self, before: Option<&Moment>, desired: &Definition) -> Result<usize, String>;
    fn record(&mut self, entry: usize, after: &Moment, complete: bool) -> Result<(), String>;
    fn reconcile(&mut self, _current: &Moment) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Create,
    Update,
    Activate,
    Disabled,
    Paused,
    Unchanged,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Outcome {
    pub name: String,
    pub change: Change,
}

/// A newer draft does not hide a kind whose previous version is still live.
pub fn missing(catalog: &[Definition], moments: &[Moment]) -> Vec<String> {
    catalog
        .iter()
        .filter(|d| {
            !moments.iter().any(|m| {
                m.definition.name == d.name && m.status == "live" && m.live_version.is_some()
            })
        })
        .map(|d| d.name.clone())
        .collect()
}

fn valid(catalog: &[Definition]) -> Result<(), String> {
    let mut names = HashSet::new();
    for d in catalog {
        if d.name.is_empty()
            || d.name.len() > 40
            || !d.name.starts_with(|c: char| c.is_ascii_lowercase())
            || !d
                .name
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
            || !names.insert(&d.name)
            || d.label.trim().is_empty()
            || d.label.chars().count() > 60
            || d.when.trim().is_empty()
            || d.when.chars().count() > 1000
            || d.not_when.chars().count() > 1000
            || !["act", "answer", "ideas"].contains(&d.timing.as_str())
            || !d.min_confidence.is_finite()
            || !(0.0 < d.min_confidence && d.min_confidence <= 1.0)
            || d.examples.fire.len() > 10
            || d.examples.skip.len() > 10
        {
            return Err("Yoke's moment catalog is invalid.".into());
        }
    }
    Ok(())
}

fn moment_path(m: &Moment) -> Result<String, String> {
    if !m.id.starts_with("mdef_")
        || m.id.len() > 80
        || !m.id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        || m.version == 0
    {
        return Err("Sparkle returned an invalid custom moment.".into());
    }
    Ok(format!("/moments/{}", m.id))
}

fn key(method: &str, path: &str, body: &serde_json::Value) -> String {
    let bytes = serde_json::to_vec(&(method, path, body)).expect("JSON value is serializable");
    format!("yoke-moments-{:x}", Sha256::digest(bytes))
}

fn write(
    api: &impl Api,
    method: &str,
    path: &str,
    basis: u32,
    body: serde_json::Value,
) -> Result<Moment, Failure> {
    api.write(
        method,
        path,
        &key(method, &format!("{path}@{basis}"), &body),
        body,
    )
}

/// Dry runs list and validate the entire organization but make no mutations. A failed write
/// stops the pass; the next pass lists again, so a partly completed pass can safely resume.
pub fn sync(
    api: &impl Api,
    catalog: &[Definition],
    dry_run: bool,
    allowed: &impl Fn() -> bool,
    journal: &mut impl Journal,
) -> Result<Vec<Outcome>, Failure> {
    valid(catalog)?;
    let _guard = SYNC
        .lock()
        .map_err(|_| "Moment setup was interrupted. Restart Yoke to retry.")?;
    if !allowed() {
        return Err("Moment setup stopped.".into());
    }
    let all = api.list()?;
    let mut names = HashSet::new();
    for m in &all {
        if !names.insert(&m.definition.name) {
            return Err("Sparkle returned duplicate custom moment names.".into());
        }
    }
    let mut outcomes = Vec::new();
    for d in catalog {
        let existing = all.iter().find(|m| m.definition.name == d.name);
        let mut change = match existing {
            None => Change::Create,
            Some(m) if m.status == "disabled" => Change::Disabled,
            Some(m) if m.definition != *d => Change::Update,
            Some(m) if m.status != "live" || m.live_version != Some(m.version) => Change::Activate,
            _ => Change::Unchanged,
        };
        if !dry_run && !journal.enabled() && !matches!(change, Change::Unchanged | Change::Disabled)
        {
            change = Change::Paused;
        }
        if !dry_run
            && !matches!(
                change,
                Change::Unchanged | Change::Disabled | Change::Paused
            )
        {
            let apply = (|| -> Result<(), Failure> {
                if !allowed() {
                    return Err("Moment setup stopped.".into());
                }
                let entry = journal.begin(existing, d)?;
                if let Some(m) = existing {
                    journal.record(entry, m, false)?;
                }
                let mut m = match existing {
                    None => write(api, "POST", "/moments", 0, serde_json::to_value(d).unwrap())?,
                    Some(m) if change == Change::Update => {
                        let path = moment_path(m)?;
                        let mut body = serde_json::to_value(d).unwrap();
                        body.as_object_mut().unwrap().remove("name");
                        write(api, "PUT", &path, m.version, body)?
                    }
                    Some(m) => m.clone(),
                };
                if m.definition != *d {
                    return Err("Sparkle didn't save the requested moment definition.".into());
                }
                journal.record(entry, &m, false)?;
                if m.status != "live" || m.live_version != Some(m.version) {
                    if !allowed() {
                        return Err("Moment setup stopped.".into());
                    }
                    let path = format!("{}/versions/{}/promote", moment_path(&m)?, m.version);
                    m = write(api, "POST", &path, m.version, serde_json::json!({}))?;
                }
                if m.definition != *d || m.status != "live" || m.live_version != Some(m.version) {
                    return Err("Sparkle hasn't activated the requested moment definition.".into());
                }
                journal.record(entry, &m, true)?;
                Ok(())
            })();
            apply.map_err(|e| Failure {
                message: format!("Couldn't set up moment \"{}\": {e}", d.name),
                status: e.status,
            })?;
        } else if !dry_run && change == Change::Unchanged {
            journal.reconcile(existing.expect("unchanged moment exists"))?;
        }
        outcomes.push(Outcome {
            name: d.name.clone(),
            change,
        });
    }
    Ok(outcomes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct MemoryJournal;
    impl Journal for MemoryJournal {
        fn begin(&mut self, _: Option<&Moment>, _: &Definition) -> Result<usize, String> {
            Ok(0)
        }
        fn record(&mut self, _: usize, _: &Moment, _: bool) -> Result<(), String> {
            Ok(())
        }
    }
    fn sync(
        api: &impl Api,
        catalog: &[Definition],
        dry_run: bool,
        allowed: &impl Fn() -> bool,
    ) -> Result<Vec<Outcome>, String> {
        super::sync(api, catalog, dry_run, allowed, &mut MemoryJournal).map_err(|e| e.to_string())
    }

    fn catalog_entry(name: &str, timing: &str, enabled: bool) -> serde_json::Value {
        serde_json::json!({"name":name,"label":"A label","fires_when":" A lasting rule ",
            "not_when":" Not a question ","examples":[" A rule "],"negatives":[" A question "],
            "timing":timing,"confidence":0.85,"enabled":enabled})
    }

    #[test]
    fn maps_urgent_catalog_act_to_answer_and_settle_to_api_act_without_metadata() {
        let source = serde_json::json!({"version":1,"moments":[
            catalog_entry("approval_needed", "act", true), catalog_entry("memory", "settle", true),
            catalog_entry("disabled_candidate", "act", false)]});
        let selected = parse(&source.to_string()).unwrap();
        assert_eq!(selected.len(), 2);
        assert_eq!(selected[0].timing, "answer");
        assert_eq!(selected[1].timing, "act");
        let body = serde_json::to_value(&selected[0]).unwrap();
        assert_eq!(body["when"], "A lasting rule");
        assert_eq!(body["examples"]["fire"][0], "A rule");
        for local in ["enabled", "confidence", "fires_when", "negatives"] {
            assert!(body.get(local).is_none());
        }
        assert_eq!(
            kinds(&selected),
            vec![
                "decision",
                "request.do",
                "work_item",
                "next_steps",
                "approval_needed",
                "memory"
            ]
        );
    }

    #[test]
    fn consumes_every_enabled_entry_without_a_client_side_25_moment_cap() {
        let entries: Vec<_> = (0..101)
            .map(|i| catalog_entry(&format!("kind_{i}"), "settle", true))
            .collect();
        let selected =
            parse(&serde_json::json!({"version":1,"moments":entries}).to_string()).unwrap();
        assert_eq!(selected.len(), 101);
        assert_eq!(kinds(&selected).len(), 105);
        assert_eq!(selected.last().unwrap().name, "kind_100");
    }

    #[test]
    fn refuses_unknown_catalog_versions_and_ambiguous_timing() {
        for source in [
            serde_json::json!({"version":2,"moments":[]}),
            serde_json::json!({"version":1,"moments":[catalog_entry("memory", "immediate", true)]}),
        ] {
            assert!(parse(&source.to_string()).is_err());
        }
    }

    fn definition(name: &str) -> Definition {
        Definition {
            name: name.into(),
            label: "Memory".into(),
            when: "Remember a rule".into(),
            not_when: "Not a question".into(),
            examples: Examples {
                fire: vec!["Remember this".into()],
                skip: vec!["What?".into()],
            },
            timing: "act".into(),
            min_confidence: 0.8,
        }
    }

    struct Fake {
        moments: RefCell<Vec<Moment>>,
        calls: RefCell<Vec<(String, String, String, serde_json::Value)>>,
    }
    impl Api for Fake {
        fn list(&self) -> Result<Vec<Moment>, Failure> {
            Ok(self.moments.borrow().clone())
        }
        fn write(
            &self,
            method: &str,
            path: &str,
            key: &str,
            body: serde_json::Value,
        ) -> Result<Moment, Failure> {
            self.calls
                .borrow_mut()
                .push((method.into(), path.into(), key.into(), body.clone()));
            let mut moments = self.moments.borrow_mut();
            if path == "/moments" {
                assert_eq!(method, "POST");
                let d: Definition = serde_json::from_value(body).unwrap();
                assert!(!moments.iter().any(|m| m.definition.name == d.name));
                let m = Moment {
                    id: format!("mdef_{}", moments.len()),
                    definition: d,
                    status: "draft".into(),
                    version: 1,
                    live_version: None,
                };
                moments.push(m.clone());
                return Ok(m);
            }
            let parts: Vec<_> = path.split('/').collect();
            let m = moments.iter_mut().find(|m| m.id == parts[2]).unwrap();
            if method == "PUT" {
                assert!(body.get("name").is_none());
                let mut body = body;
                body["name"] = serde_json::json!(m.definition.name);
                m.definition = serde_json::from_value(body).unwrap();
                if m.live_version.is_some() {
                    m.version += 1;
                }
            } else {
                assert_eq!(method, "POST");
                assert_eq!(parts[3], "versions");
                assert_eq!(parts[5], "promote");
                assert_eq!(parts[4].parse::<u32>().unwrap(), m.version);
                m.status = "live".into();
                m.live_version = Some(m.version);
            }
            Ok(m.clone())
        }
    }
    fn fake() -> Fake {
        Fake {
            moments: RefCell::new(vec![]),
            calls: RefCell::new(vec![]),
        }
    }

    #[test]
    fn creates_and_activates_missing_updates_changed_and_never_touches_persons_other_moments() {
        let api = fake();
        let personal = Moment {
            id: "mdef_personal".into(),
            definition: definition("personal"),
            status: "disabled".into(),
            version: 7,
            live_version: Some(6),
        };
        api.moments.borrow_mut().push(personal.clone());
        let mut catalog = vec![definition("memory"), definition("coding_rule")];
        let result = sync(&api, &catalog, false, &|| true).unwrap();
        assert_eq!(
            result.iter().map(|r| &r.change).collect::<Vec<_>>(),
            vec![&Change::Create, &Change::Create]
        );
        assert_eq!(api.calls.borrow().len(), 4);
        api.calls.borrow_mut().clear();
        assert!(sync(&api, &catalog, false, &|| true)
            .unwrap()
            .iter()
            .all(|r| r.change == Change::Unchanged));
        assert!(api.calls.borrow().is_empty());
        catalog[0].when = "Remember an updated rule".into();
        assert_eq!(
            sync(&api, &catalog, false, &|| true).unwrap()[0].change,
            Change::Update
        );
        let calls = api.calls.borrow();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, "PUT");
        assert!(calls[1].1.ends_with("/versions/2/promote"));
        assert!(calls
            .iter()
            .all(|c| !c.1.contains("personal") && c.0 != "DELETE"));
        assert_eq!(
            serde_json::to_value(&api.moments.borrow()[0]).unwrap(),
            serde_json::to_value(personal).unwrap()
        );
    }

    #[test]
    fn dry_run_has_no_writes_and_stop_prevents_writes() {
        let api = fake();
        let catalog = vec![definition("memory")];
        assert_eq!(
            sync(&api, &catalog, true, &|| true).unwrap()[0].change,
            Change::Create
        );
        assert!(api.calls.borrow().is_empty());
        assert!(api.moments.borrow().is_empty());
        assert_eq!(
            sync(&api, &catalog, false, &|| false).unwrap_err(),
            "Moment setup stopped."
        );
        assert!(api.calls.borrow().is_empty());
    }

    #[test]
    fn resumes_after_creation_before_activation() {
        let api = fake();
        let d = definition("memory");
        api.moments.borrow_mut().push(Moment {
            id: "mdef_memory".into(),
            definition: d.clone(),
            status: "draft".into(),
            version: 1,
            live_version: None,
        });
        assert_eq!(
            sync(&api, &[d], false, &|| true).unwrap()[0].change,
            Change::Activate
        );
        assert_eq!(api.calls.borrow().len(), 1);
        assert_eq!(api.moments.borrow()[0].live_version, Some(1));
    }

    #[test]
    fn leaves_a_persons_disabled_catalog_moment_disabled_even_when_definition_changed() {
        let api = fake();
        let d = definition("memory");
        let mut personal = d.clone();
        personal.when = "My own rule".into();
        api.moments.borrow_mut().push(Moment {
            id: "mdef_memory".into(),
            definition: personal.clone(),
            status: "disabled".into(),
            version: 3,
            live_version: Some(2),
        });
        assert_eq!(
            sync(&api, &[d], false, &|| true).unwrap()[0].change,
            Change::Disabled
        );
        assert!(api.calls.borrow().is_empty());
        assert_eq!(api.moments.borrow()[0].definition, personal);
        assert_eq!(api.moments.borrow()[0].status, "disabled");
    }

    #[test]
    fn bundled_catalog_is_valid_and_active_kinds_exclude_only_unavailable_custom_names() {
        let catalog = bundled().unwrap();
        assert_eq!(catalog.len(), 101);
        let current = vec![Moment {
            id: "mdef_memory".into(),
            definition: catalog[0].clone(),
            status: "live".into(),
            version: 1,
            live_version: Some(1),
        }];
        assert_eq!(
            active_kinds(&catalog, &current),
            vec![
                "decision",
                "request.do",
                "work_item",
                "next_steps",
                "memory"
            ]
        );
        assert_eq!(missing(&catalog, &current).len(), 100);
    }

    #[test]
    fn missing_names_come_from_the_selected_catalog_and_keep_kinds_with_live_older_versions() {
        let catalog = vec![
            definition("memory"),
            definition("coding_rule"),
            definition("gotcha"),
        ];
        let moments = vec![
            Moment {
                id: "mdef_memory".into(),
                definition: catalog[0].clone(),
                status: "live".into(),
                version: 2,
                live_version: Some(1),
            },
            Moment {
                id: "mdef_rule".into(),
                definition: catalog[1].clone(),
                status: "disabled".into(),
                version: 1,
                live_version: Some(1),
            },
        ];
        assert_eq!(missing(&catalog, &moments), vec!["coding_rule", "gotcha"]);
    }

    #[test]
    fn stop_between_create_and_promote_leaves_a_resumable_draft() {
        let api = fake();
        let d = definition("memory");
        let checks = std::cell::Cell::new(0);
        assert!(sync(&api, std::slice::from_ref(&d), false, &|| {
            checks.set(checks.get() + 1);
            checks.get() <= 2
        })
        .is_err());
        assert_eq!(api.calls.borrow().len(), 1);
        assert_eq!(api.moments.borrow()[0].status, "draft");
        assert_eq!(
            sync(&api, &[d], false, &|| true).unwrap()[0].change,
            Change::Activate
        );
        assert_eq!(api.calls.borrow().len(), 2);
    }

    #[test]
    fn failed_promotion_after_update_retries_activation_without_another_version() {
        struct Once {
            api: Fake,
            failed: std::cell::Cell<bool>,
        }
        impl Api for Once {
            fn list(&self) -> Result<Vec<Moment>, Failure> {
                self.api.list()
            }
            fn write(
                &self,
                method: &str,
                path: &str,
                key: &str,
                body: serde_json::Value,
            ) -> Result<Moment, Failure> {
                if path.ends_with("/promote") && !self.failed.replace(true) {
                    return Err("temporary failure".into());
                }
                self.api.write(method, path, key, body)
            }
        }
        let api = Once {
            api: fake(),
            failed: std::cell::Cell::new(false),
        };
        let d = definition("memory");
        let mut old = d.clone();
        old.when = "Old rule".into();
        api.api.moments.borrow_mut().push(Moment {
            id: "mdef_memory".into(),
            definition: old,
            status: "live".into(),
            version: 1,
            live_version: Some(1),
        });
        assert!(sync(&api, std::slice::from_ref(&d), false, &|| true).is_err());
        assert_eq!(api.api.moments.borrow()[0].version, 2);
        assert_eq!(api.api.moments.borrow()[0].live_version, Some(1));
        assert_eq!(
            sync(&api, &[d], false, &|| true).unwrap()[0].change,
            Change::Activate
        );
        assert_eq!(api.api.moments.borrow()[0].version, 2);
        assert_eq!(api.api.moments.borrow()[0].live_version, Some(2));
        assert_eq!(api.api.calls.borrow().len(), 2);
    }

    #[test]
    fn rejects_duplicate_catalog_names_before_requests_and_duplicate_remote_names_before_writes() {
        let api = fake();
        let d = definition("memory");
        assert!(sync(&api, &[d.clone(), d.clone()], false, &|| true).is_err());
        let m = Moment {
            id: "mdef_memory".into(),
            definition: d.clone(),
            status: "live".into(),
            version: 1,
            live_version: Some(1),
        };
        api.moments.borrow_mut().extend([m.clone(), m]);
        assert!(sync(&api, &[d], false, &|| true).is_err());
        assert!(api.calls.borrow().is_empty());
    }

    fn server(
        replies: Vec<(u16, serde_json::Value)>,
    ) -> (Http, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let thread = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, body) in replies {
                let (socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
                let mut reader = BufReader::new(socket);
                let mut request = String::new();
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse().unwrap();
                        }
                    }
                    request.push_str(&line);
                    if line == "\r\n" {
                        break;
                    }
                }
                let mut data = vec![0; length];
                reader.read_exact(&mut data).unwrap();
                request.push_str(std::str::from_utf8(&data).unwrap());
                requests.push(request);
                let body = body.to_string();
                write!(reader.get_mut(), "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
            requests
        });
        let mut http = Http::new("spk_test_fake".into());
        http.base = base;
        (http, thread)
    }

    #[test]
    fn http_reads_all_pages_and_sends_device_key_and_idempotent_writes_without_redirects() {
        let m = serde_json::json!({"id":"mdef_1", "name":"memory", "label":"Memory", "when":"Remember a rule",
            "not_when":"Not a question", "examples":{"fire":["Remember this"],"skip":["What?"]},
            "timing":"act", "min_confidence":0.8, "status":"draft", "version":1, "live_version":null});
        let (http, handle) = server(vec![
            (
                200,
                serde_json::json!({"items":[],"page_info":{"has_next_page":true,"end_cursor":"next page"}}),
            ),
            (
                200,
                serde_json::json!({"items":[m.clone()],"page_info":{"has_next_page":false}}),
            ),
            (200, m.clone()),
        ]);
        assert_eq!(http.list().unwrap().len(), 1);
        http.write(
            "PUT",
            "/moments/mdef_1",
            "same-operation",
            serde_json::json!({"label":"Memory"}),
        )
        .unwrap();
        let requests = handle.join().unwrap();
        assert!(
            requests[1]
                .lines()
                .next()
                .unwrap()
                .contains("cursor=next+page")
                || requests[1]
                    .lines()
                    .next()
                    .unwrap()
                    .contains("cursor=next%20page")
        );
        assert!(requests
            .iter()
            .all(|r| r.to_lowercase().contains("x-api-key: spk_test_fake")));
        assert!(requests[2]
            .to_lowercase()
            .contains("idempotency-key: same-operation"));
        assert!(requests[2].starts_with("PUT /moments/mdef_1 "));
        let (http, handle) = server(vec![(
            403,
            serde_json::json!({"error":"echo spk_test_fake"}),
        )]);
        let error = http.list().unwrap_err();
        assert!(!error.message.contains("spk_test_fake"));
        assert!(error.credentials_rejected());
        assert_eq!(error.status, Some(403));
        handle.join().unwrap();
    }
}
