use super::*;
use crate::beads::{Bead, BeadDetail, Write};
use postgres::Row;
use serde_json::{json, Value};

pub(crate) struct TaskStore<'a> {
    dir: &'a Path,
    id: &'a str,
    credentials: Credentials,
    provider: Tasks,
}

pub(crate) enum Change<'a> {
    Priority(u8),
    Edit(&'a Write),
}

fn detail(row: Row) -> Result<BeadDetail> {
    let mut task: Value = row.try_get("task").map_err(pg::failure)?;
    let comments: Value = row.try_get("comments").map_err(pg::failure)?;
    let invalid = || refused("Check the task and comments in Postgres. Yoke couldn’t read them.");
    let object = task.as_object_mut().ok_or_else(invalid)?;
    object.insert(
        "id".into(),
        Value::String(row.try_get("id").map_err(pg::failure)?),
    );
    object.entry("status").or_insert(json!("open"));
    object.entry("issue_type").or_insert(json!("task"));
    object.insert(
        "comment_count".into(),
        json!(comments.as_array().ok_or_else(invalid)?.len()),
    );
    Ok(BeadDetail {
        bead: serde_json::from_value(task).map_err(|_| invalid())?,
        comments: serde_json::from_value(comments).map_err(|_| invalid())?,
    })
}

impl<'a> TaskStore<'a> {
    pub fn for_project(store: &'a Store, id: &'a str) -> Result<Option<Self>> {
        let provider = store.storage(id)?.tasks;
        if provider == Tasks::Beads {
            return Ok(None);
        }
        Ok(Some(Self {
            dir: store.dir(),
            id,
            provider,
            credentials: credentials(store.dir(), id)?,
        }))
    }

    pub fn list(&self) -> Result<Vec<Bead>> {
        if self.provider == Tasks::Linear {
            return linear::list(self.dir, &self.credentials);
        }
        let mut db = pg::connect(self.dir, &self.credentials)?;
        db.query(
            "SELECT id,task,comments FROM yoke.tasks WHERE project_id=$1 ORDER BY id",
            &[&self.id],
        )
        .map_err(pg::failure)?
        .into_iter()
        .map(|row| detail(row).map(|d| d.bead))
        .collect()
    }

    pub fn show(&self, key: &str) -> Result<BeadDetail> {
        if self.provider == Tasks::Linear {
            return linear::show(self.dir, &self.credentials, key);
        }
        let mut db = pg::connect(self.dir, &self.credentials)?;
        detail(
            db.query_one(
                "SELECT id,task,comments FROM yoke.tasks WHERE project_id=$1 AND id=$2",
                &[&self.id, &key],
            )
            .map_err(pg::failure)?,
        )
    }

    pub fn write(&self, key: &str, change: Change<'_>, by: &str) -> Result<()> {
        if self.provider == Tasks::Linear {
            return linear::write(self.dir, &self.credentials, key, change);
        }
        let mut db = pg::connect(self.dir, &self.credentials)?;
        let mut tx = db.transaction().map_err(pg::failure)?;
        let row = tx.query_one(
            r#"SELECT task, comments, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
               FROM yoke.tasks WHERE project_id=$1 AND id=$2 FOR UPDATE"#,
            &[&self.id,&key],
        ).map_err(pg::failure)?;
        let mut task: Value = row.try_get(0).map_err(pg::failure)?;
        let mut comments: Value = row.try_get(1).map_err(pg::failure)?;
        let now: String = row.try_get(2).map_err(pg::failure)?;
        let invalid = || refused("Check the task fields in Postgres.");
        if !task.is_object() {
            return Err(invalid());
        }
        if let Change::Edit(w) = &change {
            // The row is locked, so the task stays as judged here until the write is in.
            let status = task["status"].as_str().unwrap_or_default();
            if !w.still_applies(status, task["close_reason"].as_str())? {
                return Ok(());
            }
        }
        match change {
            Change::Priority(n) => task["priority"] = json!(n),
            Change::Edit(Write::Title { title }) => task["title"] = json!(title.trim()),
            Change::Edit(Write::Assignee { assignee }) => task["assignee"] = json!(assignee.trim()),
            Change::Edit(Write::Comment { text }) => comments
                .as_array_mut()
                .ok_or_else(invalid)?
                .push(json!({"text":text.trim(),"author":by,"created_at":now})),
            Change::Edit(w @ (Write::Status { .. } | Write::Reopen | Write::Close { .. })) => {
                task["status"] = json!(w.status());
                task["closed_at"] = if w.status() == Some("closed") {
                    json!(now)
                } else {
                    Value::Null
                };
                match w {
                    Write::Close { reason } => task["close_reason"] = json!(reason.trim()),
                    // As bd does: a task that isn't closed has no reason it was.
                    _ if w.status() != Some("closed") => task["close_reason"] = Value::Null,
                    _ => {}
                }
                if w.status() != Some("blocked") {
                    if let Some(labels) = task.get_mut("labels").and_then(Value::as_array_mut) {
                        labels.retain(|l| l != "needs-you");
                    }
                }
            }
            Change::Edit(Write::Rank { rank }) => {
                if task["metadata"].is_null() {
                    task["metadata"] = json!({});
                }
                if !task["metadata"].is_object() {
                    return Err(invalid());
                }
                task["metadata"]["rank"] = json!(rank);
            }
            Change::Edit(Write::Label { label }) => {
                if task["labels"].is_null() {
                    task["labels"] = json!([]);
                }
                let labels = task["labels"].as_array_mut().ok_or_else(invalid)?;
                if !labels.contains(&json!(label)) {
                    labels.push(json!(label))
                }
            }
        }
        task["updated_at"] = json!(now);
        running(self.dir)?;
        tx.execute(
            "UPDATE yoke.tasks SET task=$3, comments=$4 WHERE project_id=$1 AND id=$2",
            &[&self.id, &key, &task, &comments],
        )
        .map_err(pg::failure)?;
        tx.commit().map_err(pg::failure)
    }
}
