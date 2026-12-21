//! Switch only the Board of an existing project. No import, issue creation,
//! or transfer of local tasks. The host can return to the same Beads folder.
use super::*;
use serde_json::{json, Value};

#[derive(Serialize, Clone, PartialEq, Deserialize)]
pub(crate) struct Destination {
    team_id: String,
    key: String,
    team: String,
    project_id: Option<String>,
    project: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct Selection {
    key: String,
    destination: Destination,
}

const LOAD: &str = "Couldn’t read Linear teams and projects. Check the key and its access.";
const CHANGED: &str = "This Linear destination changed. Load your teams and projects again.";

fn field(row: &Value, name: &str) -> Result<String> {
    row[name]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| refused(LOAD))
}

fn entries(dir: &Path, c: &Credentials, query: &str, field: &str) -> Result<Vec<Value>> {
    let mut cursor = None::<String>;
    let mut out = vec![];
    loop {
        let mut data = linear::query(dir, c, query, json!({"cursor":cursor}))?;
        let page = &mut data[field];
        let next = linear::next(page)?;
        out.append(page["nodes"].as_array_mut().ok_or_else(|| refused(LOAD))?);
        if next.is_none() {
            return Ok(out);
        }
        if cursor == next {
            return Err(refused(LOAD));
        }
        cursor = next;
    }
}

fn destinations(teams: &[Value], projects: &[Value]) -> Result<Vec<Destination>> {
    let mut out = Vec::new();
    for t in teams {
        let team = Destination {
            team_id: field(t, "id")?,
            key: field(t, "key")?,
            team: field(t, "name")?,
            project: None,
            project_id: None,
        };
        for p in projects {
            let members = p["teams"]["nodes"]
                .as_array()
                .ok_or_else(|| refused(LOAD))?;
            if members.iter().any(|m| m["id"] == team.team_id) {
                out.push(Destination {
                    project_id: Some(field(p, "id")?),
                    project: Some(field(p, "name")?),
                    ..team.clone()
                });
            }
        }
        out.push(team);
    }
    if out.is_empty() {
        return Err(refused("This key can’t see any Linear teams."));
    }
    Ok(out)
}

pub(crate) fn linear_destinations(store: &Store, id: &str, key: &str) -> Result<Vec<Destination>> {
    store.get_project(id)?;
    if key.trim().is_empty() {
        return Err(refused("Enter your Linear personal API key."));
    }
    let c = Credentials {
        linear: key.trim().to_owned(),
        ..Default::default()
    };
    let teams = entries(
        store.dir(),
        &c,
        "query($cursor:String){teams(first:100,after:$cursor){
            nodes{id key name} pageInfo{hasNextPage endCursor}
        }}",
        "teams",
    )?;
    let projects = entries(
        store.dir(),
        &c,
        "query($cursor:String){projects(first:25,after:$cursor){
            nodes{id name teams(first:50){nodes{id}}} pageInfo{hasNextPage endCursor}
        }}",
        "projects",
    )?;
    destinations(&teams, &projects)
}

pub(crate) fn verify_selection(
    store: &Store,
    id: &str,
    selection: Option<Selection>,
) -> Result<Option<(String, Destination)>> {
    // Verify membership again with the submitted key. Never take a team, project
    // or agent instructions on trust from the window.
    let checked = if let Some(s) = selection {
        let dest = linear_destinations(store, id, &s.key)?
            .into_iter()
            .find(|d| *d == s.destination)
            .ok_or_else(|| refused(CHANGED))?;
        // Check the same scoped read the Board will use before changing anything.
        let probe = Credentials {
            linear: s.key.trim().to_owned(),
            team_id: dest.team_id.clone(),
            linear_project: dest.project_id.clone(),
            ..Default::default()
        };
        linear::list(store.dir(), &probe)?;
        Some((probe.linear, dest))
    } else {
        None
    };
    Ok(checked)
}

pub(crate) fn switch(
    store: &Store,
    id: &str,
    checked: Option<(String, Destination)>,
) -> Result<Tasks> {
    // Its tasks leave bd only while no server holds them, or is about to: bd may be read-only then,
    // and only a project with its tasks in bd is offered Finish the move.
    let _hold = crate::server_move::hold(store.dir(), id).map_err(|e| refused(&e))?;
    if checked.is_some() && !matches!(crate::server_move::read(store.dir(), id), Ok(None)) {
        return Err(refused(crate::server_move::ELSEWHERE));
    }
    // Do not change the destination between an answer's comment and label edit.
    let _reading = crate::readings::working();
    let (from, to) = if checked.is_some() {
        (Tasks::Beads, Tasks::Linear)
    } else {
        (Tasks::Linear, Tasks::Beads)
    };
    store.change_storage(
        id,
        |plan| {
            if plan.tasks != from {
                return Err(refused(
                    "The task tracker changed. Reopen the project and try again.",
                ));
            }
            Ok(Plan { tasks: to, ..plan })
        },
        |plan, save| {
            replace_credentials(
                store,
                id,
                plan,
                to == Tasks::Linear
                    || Plan {
                        tasks: Tasks::Beads,
                        ..plan
                    }
                    .remote(),
                save,
                |c| {
                    if let Some((key, d)) = checked {
                        c.linear = key;
                        c.team_id = d.team_id;
                        c.team = d.key;
                        c.linear_project = d.project_id;
                    } else {
                        c.linear.clear();
                        c.team_id.clear();
                        c.team.clear();
                        c.linear_project = None;
                    }
                },
            )
        },
    )?;
    Ok(to)
}

// Keep provider secrets in one Keychain item. Retain unrelated providers on
// each update, and restore the previous item if the atomic file write fails.
pub(super) fn replace_credentials(
    store: &Store,
    id: &str,
    plan: Plan,
    keep: bool,
    save: &dyn Fn() -> std::io::Result<()>,
    update: impl FnOnce(&mut Credentials),
) -> Result<()> {
    running(store.dir())?;
    let original = keychain::get(SERVICE, id).map_err(|_| refused(KEYCHAIN))?;
    let mut c = if plan.remote() {
        match original.as_deref() {
            Some(bytes) => {
                serde_json::from_slice::<Credentials>(bytes).map_err(|_| refused(KEYCHAIN))?
            }
            None if !keep => Credentials::default(),
            None => return Err(refused(KEYCHAIN)),
        }
    } else {
        Credentials::default()
    };
    update(&mut c);
    let updated = if keep {
        Some(serde_json::to_vec(&c).map_err(|_| refused(KEYCHAIN))?)
    } else {
        None
    };
    let replace = |value: Option<&[u8]>| {
        match value {
            Some(bytes) => keychain::set(SERVICE, id, bytes),
            None => keychain::delete(SERVICE, id),
        }
        .map_err(|_| refused(KEYCHAIN))
    };
    running(store.dir())?;
    replace(updated.as_deref())?;
    if let Err(e) = save() {
        replace(original.as_deref())?;
        return Err(e.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::KitchenRef;
    #[test]
    fn connect_and_return_leave_project_memories_and_chat_alone() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new(dir.path().to_owned());
        let plan = Plan {
            memories: Memories::Markdown,
            chat: Chat::Postgres,
            ..Default::default()
        };
        let p = store
            .add_with_storage(
                crate::store::new_id(),
                "Example",
                "/repo",
                KitchenRef {
                    host: "local".into(),
                    name: "example".into(),
                },
                plan,
            )
            .unwrap();
        let id = &p.id;
        keychain::set(SERVICE, id, br#"{"database":"private-db"}"#).unwrap();
        let teams = [
            json!({"name":"Product","key":"PR","id":"t"}),
            json!({"name":"Other","key":"OTHER","id":"q"}),
        ];
        let projects = [json!({"name":"Example","id":"p","teams":{"nodes":[{"id":"t"}]}})];
        let choices = destinations(&teams, &projects).unwrap();
        assert_eq!(choices.len(), 3);
        assert_eq!(choices[0].project.as_deref(), Some("Example"));
        assert_eq!(choices[0].team_id, "t");
        let selection = || Some(("private-key".into(), choices[0].clone()));
        store.set_improving(id, true).unwrap();
        assert!(switch(&store, id, selection()).is_err());
        store.set_improving(id, false).unwrap();
        // While it moves to its server, and once a record says it did or may have.
        let moving = crate::server_move::hold(store.dir(), id).unwrap();
        let why = switch(&store, id, selection()).unwrap_err().to_string();
        assert!(why.contains(crate::server_move::BUSY), "{why}");
        drop(moving);
        crate::server_move::keep_moved(store.dir(), id);
        let why = switch(&store, id, selection()).unwrap_err().to_string();
        assert!(why.contains(crate::server_move::ELSEWHERE), "{why}");
        assert_eq!(store.storage(id).unwrap(), plan);
        crate::server_move::forget_move(store.dir(), id);
        assert_eq!(switch(&store, id, selection()).unwrap(), Tasks::Linear);
        assert!(switch(&store, id, selection()).is_err());
        let c = credentials(store.dir(), id).unwrap();
        assert_eq!(c.linear_project.as_deref(), Some("p"));
        assert_eq!(c.database, "private-db");
        assert_eq!(c.linear, "private-key");
        assert_eq!(
            store.storage(id).unwrap(),
            Plan {
                tasks: Tasks::Linear,
                ..plan
            }
        );
        // One that already changed trackers with a move unfinished can come back to finish it.
        crate::server_move::keep_moved(store.dir(), id);
        assert_eq!(switch(&store, id, None).unwrap(), Tasks::Beads);
        crate::server_move::forget_move(store.dir(), id);
        assert_eq!(store.storage(id).unwrap(), plan);
        assert_eq!(store.get_project(id).unwrap(), p);
        let c = credentials(store.dir(), id).unwrap();
        assert_eq!(c.database, "private-db");
        assert!(c.linear.is_empty() && c.team.is_empty() && c.linear_project.is_none());
        let saved = std::fs::read_to_string(dir.path().join("projects.json")).unwrap();
        assert!(saved.contains("tracker_changes"));
        assert!(!saved.contains("private-key") && !saved.contains("private-db"));
        assert!(switch(&store, "missing", selection()).is_err());
        std::fs::write(dir.path().join(crate::stop::FILE), "").unwrap();
        assert!(switch(&store, id, selection()).is_err());
        assert_eq!(store.storage(id).unwrap(), plan);
    }
}
