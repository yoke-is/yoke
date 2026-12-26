//! Native Linear issues, for a project connected by an earlier version. Every read and write stays
//! in its saved team, including when a message supplies an issue identifier from a different one.
use super::*;
use crate::beads::{Bead, BeadDetail, Comment, Write};
use serde_json::{json, Value};

const ERROR: &str =
    "Linear couldn’t complete the request. Check your key, team and access in Linear.";
const ISSUE: &str = "id identifier title description priority createdAt updatedAt completedAt
project { id } team { id } state { name type } assignee { displayName } parent { identifier team { id } project { id } }
labels(first:100) { nodes { id name } pageInfo { hasNextPage } }";

#[cfg(not(test))]
fn api() -> String {
    "https://api.linear.app/graphql".into()
}
#[cfg(test)]
use super::tests::linear_api as api;

fn query(dir: &Path, c: &Credentials, query: &str, variables: Value) -> Result<Value> {
    let response = http(dir)?
        .post(&api())
        .set("Authorization", &c.linear)
        .send_json(json!({"query":query.replace("ISSUE_FIELDS",ISSUE),"variables":variables}));
    let mut reply: Value = success(response, ERROR)?
        .into_json()
        .map_err(|_| refused(ERROR))?;
    if !reply["errors"].is_null() || !reply["data"].is_object() {
        return Err(refused(ERROR));
    }
    Ok(reply["data"].take())
}

fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or_else(|| refused(ERROR))
}

fn nodes(v: &Value) -> Result<&Vec<Value>> {
    v["nodes"].as_array().ok_or_else(|| refused(ERROR))
}

fn in_scope(v: &Value, team: &str, project: Option<&str>) -> bool {
    v["team"]["id"] == team && project.is_none_or(|id| v["project"]["id"] == id)
}

fn bead(v: &Value, team: &str, project: Option<&str>) -> Result<Bead> {
    if !in_scope(v, team, project) || v["labels"]["pageInfo"]["hasNextPage"] != false {
        return Err(refused(ERROR));
    }
    let labels: Vec<_> = nodes(&v["labels"])?
        .iter()
        .map(|l| string(l, "name"))
        .collect::<Result<_>>()?;
    let status = match string(&v["state"], "type")? {
        "completed" | "canceled" => "closed",
        _ if labels.contains(&"blocked")
            || string(&v["state"], "name")?.eq_ignore_ascii_case("blocked") =>
        {
            "blocked"
        }
        "started" => "in_progress",
        _ => "open",
    };
    let priority = match v["priority"].as_f64() {
        Some(n) if (1.0..=4.0).contains(&n) => n as i64 - 1,
        _ => 4,
    };
    let parent = in_scope(&v["parent"], team, project)
        .then(|| v["parent"]["identifier"].as_str())
        .flatten();
    serde_json::from_value(json!({
        "id":string(v,"identifier")?, "title":string(v,"title")?,
        "description":v["description"].as_str().unwrap_or_default(), "status":status,
        "priority":priority,"issue_type":if labels.contains(&"epic"){"epic"}else{"task"},
        "created_at":v["createdAt"],"updated_at":v["updatedAt"],"closed_at":v["completedAt"],
        "assignee":v["assignee"]["displayName"],"labels":labels,"parent":parent
    }))
    .map_err(|_| refused(ERROR))
}

fn next(connection: &Value) -> Result<Option<String>> {
    match connection["pageInfo"]["hasNextPage"].as_bool() {
        Some(true) => Ok(Some(
            string(&connection["pageInfo"], "endCursor")?.to_owned(),
        )),
        Some(false) => Ok(None),
        _ => Err(refused(ERROR)),
    }
}

pub(super) fn list(dir: &Path, c: &Credentials) -> Result<Vec<Bead>> {
    let mut out = Vec::new();
    let mut after = None::<String>;
    loop {
        let data = query(
            dir,
            c,
            "query($team:String!,$after:String,$filter:IssueFilter){
                team(id:$team){issues(first:50,after:$after,filter:$filter){
                    nodes{ISSUE_FIELDS} pageInfo{hasNextPage endCursor}
                }}
            }",
            json!({"team":c.team_id,"after":after, "filter":c.linear_project.as_ref().map(|id| json!({"project":{"id":{"eq":id}}}))}),
        )?;
        let page = &data["team"]["issues"];
        for row in nodes(page)? {
            out.push(bead(row, &c.team_id, c.linear_project.as_deref())?)
        }
        after = next(page)?;
        if after.is_none() {
            return Ok(out);
        }
    }
}

fn issue(dir: &Path, c: &Credentials, key: &str) -> Result<Value> {
    let mut data = query(
        dir,
        c,
        "query($id:String!){issue(id:$id){ISSUE_FIELDS}}",
        json!({"id":key}),
    )?;
    let issue = data["issue"].take();
    if !in_scope(&issue, &c.team_id, c.linear_project.as_deref()) {
        return Err(refused(
            "This issue is outside the connected Linear team or project.",
        ));
    }
    Ok(issue)
}

pub(super) fn show(dir: &Path, c: &Credentials, key: &str) -> Result<BeadDetail> {
    let row = issue(dir, c, key)?;
    let mut detail = BeadDetail {
        bead: bead(&row, &c.team_id, c.linear_project.as_deref())?,
        comments: vec![],
    };
    let mut after = None::<String>;
    loop {
        let data = query(
            dir,
            c,
            "query($id:String!,$after:String){
                issue(id:$id){team{id} project{id} comments(first:50,after:$after){
                    nodes{body createdAt user{displayName}} pageInfo{hasNextPage endCursor}
                }}
            }",
            json!({"id":row["id"],"after":after}),
        )?;
        if !in_scope(&data["issue"], &c.team_id, c.linear_project.as_deref()) {
            return Err(refused(ERROR));
        }
        let page = &data["issue"]["comments"];
        for comment in nodes(page)? {
            detail.comments.push(Comment {
                author: comment["user"]["displayName"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                text: string(comment, "body")?.into(),
                created_at: Some(string(comment, "createdAt")?.into()),
            });
        }
        after = next(page)?;
        if after.is_none() {
            break;
        }
    }
    detail
        .comments
        .sort_by(|a, b| a.created_at.cmp(&b.created_at));
    Ok(detail)
}

fn lookup(
    dir: &Path,
    c: &Credentials,
    field: &str,
    predicate: impl Fn(&Value) -> bool,
) -> Result<String> {
    let mut after = None::<String>;
    let mut found = None;
    loop {
        let selection = match field {
            "members" => "id displayName name",
            "states" => "id type name",
            _ => "id name",
        };
        let q = "query($id:String!,$after:String){
            team(id:$id){FIELD(first:100,after:$after){
                nodes{PROPERTIES} pageInfo{hasNextPage endCursor}
            }}
        }"
        .replace("FIELD", field)
        .replace("PROPERTIES", selection);
        let data = query(dir, c, &q, json!({"id":c.team_id,"after":after}))?;
        let page = &data["team"][field];
        for item in nodes(page)?.iter().filter(|v| predicate(v)) {
            if found.is_some() {
                return Err(refused(
                    "Several entries match in Linear. Make this change in Linear.",
                ));
            }
            found = Some(string(item, "id")?.to_owned());
        }
        after = next(page)?;
        if after.is_none() {
            break;
        }
    }
    found.ok_or_else(|| {
        refused("The team has no matching member, label or workflow state. Check Linear.")
    })
}

pub(super) fn write(dir: &Path, c: &Credentials, key: &str, change: Change<'_>) -> Result<()> {
    if let Change::Edit(w @ (Write::Reopen | Write::Close { .. })) = &change {
        let bead = show(dir, c, key)?.bead;
        if !w.still_applies(&bead.status, bead.close_reason.as_deref())? {
            return Ok(());
        }
    }
    let row = issue(dir, c, key)?;
    let id = string(&row, "id")?;
    let input = match change {
        Change::Priority(n) => json!({"priority":(n+1)%5}),
        Change::Edit(Write::Title { title }) => json!({"title":title.trim()}),
        Change::Edit(Write::Comment { text }) => {
            let data = query(
                dir,
                c,
                "mutation($input:CommentCreateInput!){commentCreate(input:$input){success}}",
                json!({"input":{"issueId":id,"body":text.trim()}}),
            )?;
            return if data["commentCreate"]["success"] == true {
                Ok(())
            } else {
                Err(refused(ERROR))
            };
        }
        Change::Edit(Write::Assignee { assignee }) if assignee.trim().is_empty() => {
            json!({"assigneeId":null})
        }
        Change::Edit(Write::Assignee { assignee }) => {
            let member = lookup(dir, c, "members", |m| {
                m["displayName"] == assignee.trim() || m["name"] == assignee.trim()
            })?;
            json!({"assigneeId":member})
        }
        Change::Edit(Write::Label { label }) => {
            json!({"addedLabelIds":[lookup(dir,c,"labels",|l| l["name"]==label.as_str())?]})
        }
        Change::Edit(Write::Rank { .. }) => return Err(refused("Order this epic in Linear.")),
        // Linear keeps no reason for closing.
        Change::Edit(w @ (Write::Status { .. } | Write::Reopen | Write::Close { .. })) => {
            let status = w.status().unwrap_or_default();
            let state = lookup(dir, c, "states", |v| {
                let blocked = v["name"]
                    .as_str()
                    .is_some_and(|name| name.eq_ignore_ascii_case("blocked"));
                match status {
                    "blocked" => blocked,
                    "in_progress" => !blocked && v["type"] == "started",
                    "closed" => v["type"] == "completed",
                    _ => !blocked && v["type"] == "unstarted",
                }
            })?;
            let mut input = json!({"stateId":state});
            if status != "blocked" {
                let removed: Vec<_> = nodes(&row["labels"])?
                    .iter()
                    .filter(|l| l["name"] == "needs-you" || l["name"] == "blocked")
                    .map(|l| &l["id"])
                    .collect();
                if !removed.is_empty() {
                    input["removedLabelIds"] = json!(removed);
                }
            }
            input
        }
    };
    let data = query(
        dir,
        c,
        "mutation($id:String!,$input:IssueUpdateInput!){issueUpdate(id:$id,input:$input){success}}",
        json!({"id":id,"input":input}),
    )?;
    if data["issueUpdate"]["success"] != true {
        return Err(refused(ERROR));
    }
    Ok(())
}

#[test]
fn maps_linear_issues_and_refuses_another_team() {
    let issue = json!({"team":{"id":"t"},"identifier":"ENG-2","title":"Test","priority":1.0,
        "labels":{"nodes":[{"name":"epic"}],"pageInfo":{"hasNextPage":false}},
        "state":{"type":"started","name":"Building"},"assignee":{"displayName":"Sam"}});
    let task = bead(&issue, "t", None).unwrap();
    assert_eq!(task.priority, Some(0));
    assert_eq!(task.status, "in_progress");
    assert_eq!(task.issue_type, "epic");
    assert_eq!(task.assignee.as_deref(), Some("Sam"));
    assert!(bead(&issue, "other", None).is_err());
    assert!(bead(&issue, "t", Some("p")).is_err());
    let mut scoped = issue;
    scoped["project"] = json!({"id":"p"});
    scoped["parent"] = json!({"team":{"id":"t"},"identifier":"ENG-1","project":{"id":"q"}});
    assert!(bead(&scoped, "t", Some("q")).is_err());
    assert!(bead(&scoped, "other", Some("p")).is_err());
    assert!(bead(&scoped, "t", Some("p")).unwrap().parent.is_none());
}
