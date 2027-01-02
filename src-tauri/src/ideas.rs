//! Ideas: things people want to think over before any work starts. An idea is a task in the
//! project's own tracker labelled `yoke:idea`, so it has a page, comments and a history like any other,
//! and `discussion`, the label every released version already keeps agents off. Agents aren't
//! offered one (`beads::clear_to_take`), and the task lists the app shows, and their counts, leave
//! ideas out (`without`).
//!
//! An idea is never deleted: setting it aside closes its task, and it can be reopened. Each change
//! is a line in `ideas/<project>.jsonl` with the change that takes it back.

use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::beads::{self, Bead, Write};
use crate::bridge::{BridgeError, KitchenBridge, Result};
use crate::store::Project;

/// Named for Yoke: a tracker may already use `idea` for its own tasks, which stay on the Board.
pub const LABEL: &str = "yoke:idea";

/// What an idea's task is labelled with from the moment it exists.
pub(crate) const LABELS: [&str; 2] = [LABEL, "discussion"];

pub fn is_idea(b: &Bead) -> bool {
    b.labels.iter().any(|l| l == LABEL)
}

/// The project's tasks and epics: `beads` without its ideas.
pub fn without(mut beads: Vec<Bead>) -> Vec<Bead> {
    beads.retain(|b| !is_idea(b));
    beads
}

/// The Board's list, without ideas. With `known`, the list's version, when each blocked task's block
/// began and, when the version isn't `known`, the list; without it, the list itself.
pub fn board_list(
    b: &KitchenBridge,
    project: &Project,
    known: Option<&str>,
) -> Result<serde_json::Value> {
    let json = |beads| serde_json::to_value(beads).map_err(io::Error::other);
    let Some(known) = known else {
        return Ok(json(without(beads::recent(
            b,
            project,
            beads::READ_TIMEOUT,
        )?))?);
    };
    let (version, beads) = beads::list_since(b, project, Some(known))?;
    let beads = beads.map(without);
    let starts = crate::block_starts::look(
        b.store().dir(),
        &project.id,
        beads.as_deref(),
        crate::chat::now_ms(),
    );
    let mut answer = serde_json::json!({ "version": version });
    if let Some(beads) = beads {
        answer["beads"] = json(beads)?;
    }
    // Without them the tasks still show, only not for how long each has been blocked.
    match starts {
        Ok(starts) => answer["blocked_since"] = serde_json::json!(starts),
        Err(e) => crate::applog::write(&format!("when tasks were blocked: {e}")),
    }
    Ok(answer)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Idea {
    pub id: String,
    pub title: String,
    pub words: String,
    /// Who had it, as the tracker recorded them.
    pub by: Option<String>,
    pub created_at: Option<String>,
    /// How many comments it has, when the tracker counted them.
    pub comments: Option<u64>,
    pub set_aside: bool,
}

impl From<Bead> for Idea {
    fn from(b: Bead) -> Idea {
        Idea {
            set_aside: b.status == "closed",
            id: b.id,
            title: b.title,
            words: b.description,
            by: b.created_by,
            created_at: b.created_at,
            comments: b.comment_count,
        }
    }
}

/// The project's ideas, newest first, those set aside included.
pub fn list(b: &KitchenBridge, project: &Project) -> Result<Vec<Idea>> {
    let mut ideas: Vec<Bead> = beads::list(b, project)?;
    ideas.retain(is_idea);
    ideas.sort_by(|a, b| (&b.created_at, &b.id).cmp(&(&a.created_at, &a.id)));
    Ok(ideas.into_iter().map(Idea::from).collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Created,
    SetAside,
    Reopened,
}

impl Change {
    /// The change that takes this one back. Nothing is deleted, so a new idea is set aside.
    fn undo(self) -> Change {
        match self {
            Change::Created | Change::Reopened => Change::SetAside,
            Change::SetAside => Change::Reopened,
        }
    }

    fn leaves_set_aside(self) -> bool {
        self == Change::SetAside
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Logged {
    pub at: u64,
    pub by: String,
    pub idea: String,
    pub title: String,
    pub change: Change,
    /// What takes it back.
    pub undo: Change,
    /// Whether this change was itself an Undo.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub undid: bool,
}

/// Held from reading an idea to logging its change, so two changes can't cross.
static CHANGING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// A project id is letters and digits, so it can't name a file outside the folder.
fn log_path(dir: &Path, project: &str) -> io::Result<PathBuf> {
    if project.is_empty() || !project.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("bad project id: {project:?}"),
        ));
    }
    Ok(dir.join("ideas").join(format!("{project}.jsonl")))
}

/// Opens the log before a change is made, so one that couldn't be logged isn't made.
fn open_log(b: &KitchenBridge, project: &Project) -> Result<std::fs::File> {
    let path = log_path(b.store().dir(), &project.id)?;
    std::fs::create_dir_all(path.parent().unwrap_or(&path))?;
    Ok(std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?)
}

fn record(
    log: &mut std::fs::File,
    by: &str,
    idea: &str,
    title: &str,
    change: Change,
    undid: bool,
) -> Result<()> {
    let line = serde_json::to_string(&Logged {
        at: crate::chat::now_ms(),
        by: by.into(),
        idea: idea.into(),
        title: title.into(),
        change,
        undo: change.undo(),
        undid,
    })
    .map_err(io::Error::other)?;
    Ok(log.write_all(format!("{line}\n").as_bytes())?)
}

/// The changes made to the project's ideas, oldest first.
pub fn history(dir: &Path, project: &str) -> io::Result<Vec<Logged>> {
    let text = match std::fs::read_to_string(log_path(dir, project)?) {
        Ok(t) => t,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    text.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).map_err(io::Error::from))
        .collect()
}

/// Adds an idea called `title`, saying `words`, as `actor`; returns its id.
pub fn create(
    b: &KitchenBridge,
    project: &Project,
    title: &str,
    words: &str,
    actor: &str,
) -> Result<String> {
    let title = title.trim();
    if title.is_empty() || title.contains(['\n', '\r']) {
        return Err(BridgeError::Invalid(
            "an idea's title is one line of text".into(),
        ));
    }
    let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
    let mut log = open_log(b, project)?;
    let id = beads::add_labelled(b, project, title, words.trim(), &LABELS, actor)?;
    record(&mut log, actor, &id, title, Change::Created, false)?;
    Ok(id)
}

/// Sets idea `id` aside: it leaves the open ideas, and keeps its words and discussion.
pub fn set_aside(b: &KitchenBridge, project: &Project, id: &str, actor: &str) -> Result<()> {
    let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
    apply(
        b,
        project,
        &find(b, project, id)?,
        Change::SetAside,
        actor,
        false,
    )
}

/// Opens idea `id` again after it was set aside.
pub fn reopen(b: &KitchenBridge, project: &Project, id: &str, actor: &str) -> Result<()> {
    let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
    apply(
        b,
        project,
        &find(b, project, id)?,
        Change::Reopened,
        actor,
        false,
    )
}

/// Takes back the latest change to idea `id`, when the idea is still as that change left it.
pub fn undo(b: &KitchenBridge, project: &Project, id: &str, actor: &str) -> Result<()> {
    let _one = CHANGING.lock().unwrap_or_else(|e| e.into_inner());
    let last = history(b.store().dir(), &project.id)?
        .into_iter()
        .rfind(|l| l.idea == id)
        .filter(|l| !l.undid)
        .ok_or_else(|| BridgeError::Refused("There is nothing to undo on this idea.".into()))?;
    let idea = find(b, project, id)?;
    if idea.set_aside != last.change.leaves_set_aside() {
        return Err(BridgeError::Refused(
            "This idea changed since, so Yoke left it as it is.".into(),
        ));
    }
    apply(b, project, &idea, last.undo, actor, true)
}

fn find(b: &KitchenBridge, project: &Project, id: &str) -> Result<Idea> {
    list(b, project)?
        .into_iter()
        .find(|i| i.id == id)
        .ok_or_else(|| BridgeError::Refused("That isn't one of this project's ideas.".into()))
}

/// Makes `change`, unless the idea is that way already.
fn apply(
    b: &KitchenBridge,
    project: &Project,
    idea: &Idea,
    change: Change,
    actor: &str,
    undid: bool,
) -> Result<()> {
    if idea.set_aside == change.leaves_set_aside() {
        return Ok(());
    }
    let mut log = open_log(b, project)?;
    let status = if change.leaves_set_aside() {
        "closed"
    } else {
        "open"
    };
    let write = Write::Status {
        status: status.into(),
    };
    beads::write(b, project, &idea.id, &write, actor)?;
    record(&mut log, actor, &idea.id, &idea.title, change, undid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::tests::Rig;
    use crate::room::Sous as _;

    /// The labels the claim command of the versions released before ideas leaves out.
    const RELEASED_SKIPS: &str =
        "retro,needs-you,needs-access,risk:very-high,one-reading,discussion,blocked,stalled";

    /// A project whose tracker is a real bd one of this test's own, holding one task.
    struct Real {
        rig: Rig,
        project: Project,
        folder: tempfile::TempDir,
        path: String,
    }

    fn real() -> Option<Real> {
        let (folder, bd) =
            crate::project_tasks::tests::tracker_with(&[&["create", "Water", "--id", "tt-1"]])?;
        let tool = std::env::split_paths(&bd.path)
            .map(|d| d.join("bd"))
            .find(|f| f.is_file())
            .unwrap();
        let rig = Rig::new();
        rig.bridge.set_tool("bd", tool.to_str()).unwrap();
        let project = rig.project(crate::store::LOCAL, "chef", folder.path().to_str().unwrap());
        Some(Real {
            rig,
            project,
            folder,
            path: bd.path,
        })
    }

    impl Real {
        fn create(&self, title: &str, words: &str) -> String {
            create(&self.rig.bridge, &self.project, title, words, "Pat").unwrap()
        }

        fn ideas(&self) -> Vec<Idea> {
            list(&self.rig.bridge, &self.project).unwrap()
        }

        /// What `script` prints when an agent runs it in the project's folder.
        fn agent_runs(&self, script: &str) -> String {
            let out = std::process::Command::new("/bin/sh")
                .args(["-c", script])
                .current_dir(self.folder.path())
                .env("PATH", &self.path)
                .output()
                .unwrap();
            assert!(out.status.success(), "{script}\n{out:?}");
            String::from_utf8(out.stdout).unwrap()
        }
    }

    #[test]
    fn an_idea_is_still_there_after_a_restart_and_set_aside_then_undo_restores_it() {
        let Some(t) = real() else { return };
        let id = t.create(" -Pocket Yoke ", "Two lines\nof words");
        let restarted = Rig::new();
        let b = &t.rig.bridge;
        restarted
            .bridge
            .set_tool("bd", Some(&b.tool(crate::store::LOCAL, "bd").unwrap()))
            .unwrap();
        let kept = list(&restarted.bridge, &t.project).unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].id, id);
        assert_eq!(kept[0].title, "-Pocket Yoke");
        assert_eq!(kept[0].words, "Two lines\nof words");
        assert_eq!(kept[0].by.as_deref(), Some("Pat"));
        assert!(!kept[0].set_aside);

        set_aside(b, &t.project, &id, "Pat").unwrap();
        assert!(t.ideas()[0].set_aside);
        undo(b, &t.project, &id, "Pat").unwrap();
        let back = t.ideas();
        assert!(!back[0].set_aside);
        assert_eq!(back[0].words, "Two lines\nof words");
        // An Undo isn't itself undone, but the idea can be set aside and reopened by name.
        assert!(matches!(
            undo(b, &t.project, &id, "Pat"),
            Err(BridgeError::Refused(_))
        ));
        set_aside(b, &t.project, &id, "Pat").unwrap();
        reopen(b, &t.project, &id, "Pat").unwrap();
        assert!(!t.ideas()[0].set_aside);

        let log = history(b.store().dir(), &t.project.id).unwrap();
        use Change::*;
        assert_eq!(
            log.iter()
                .map(|l| (l.change, l.undo, l.undid))
                .collect::<Vec<_>>(),
            [
                (Created, SetAside, false),
                (SetAside, Reopened, false),
                (Reopened, SetAside, true),
                (SetAside, Reopened, false),
                (Reopened, SetAside, false),
            ]
        );
        assert!(log.iter().all(|l| l.idea == id && l.by == "Pat"));
    }

    #[test]
    fn undoing_a_new_idea_sets_it_aside_and_an_undo_of_what_changed_since_is_refused() {
        let Some(t) = real() else { return };
        let b = &t.rig.bridge;
        let id = t.create("Pocket Yoke", "");
        undo(b, &t.project, &id, "Pat").unwrap();
        assert!(t.ideas()[0].set_aside);

        let other = t.create("Second", "");
        t.agent_runs(&format!("bd close {other}"));
        let refused = undo(b, &t.project, &other, "Pat").unwrap_err();
        assert!(refused.to_string().contains("changed since"), "{refused}");
        // A task isn't an idea, so none of these reach it.
        for change in [set_aside, reopen] {
            assert!(matches!(
                change(b, &t.project, "tt-1", "Pat"),
                Err(BridgeError::Refused(_))
            ));
        }
    }

    #[test]
    fn no_agent_claims_a_task_only_a_person_can_do() {
        let Some(t) = real() else { return };
        t.agent_runs("bd create 'Sign in on the iMac' -l human-only");
        assert_eq!(
            t.agent_runs(&crate::preamble::pull_order()),
            "build tt-1  P2  Water\n"
        );
    }

    #[test]
    fn no_agent_claims_a_support_ticket() {
        let Some(t) = real() else { return };
        t.agent_runs("bd create 'Ticket #12: the app will not open' -l ticket");
        assert_eq!(
            t.agent_runs(&crate::preamble::pull_order()),
            "build tt-1  P2  Water\n"
        );
    }

    #[test]
    fn no_agent_is_offered_an_idea_by_this_version_or_a_released_one() {
        let Some(t) = real() else { return };
        let id = t.create("Pocket Yoke", "");
        assert_eq!(
            beads::show(&t.rig.bridge, &t.project, &id)
                .unwrap()
                .bead
                .labels,
            ["discussion", "yoke:idea"]
        );
        let released = format!(
            "bd ready --unassigned --exclude-label {RELEASED_SKIPS} --limit 0 --json | jq -r '.[].id'"
        );
        assert_eq!(t.agent_runs(&released), "tt-1\n");
        let orders = [
            (crate::preamble::WORK_ORDER.to_string(), "tt-1  P2  Water\n"),
            (crate::preamble::pull_order(), "build tt-1  P2  Water\n"),
        ];
        for (order, lines) in &orders {
            assert_eq!(t.agent_runs(order), *lines, "{order}");
        }
        // Someone taking `discussion` off doesn't put the idea in the line either.
        t.agent_runs(&format!("bd update {id} --remove-label discussion"));
        for (order, lines) in &orders {
            assert_eq!(t.agent_runs(order), *lines, "{order}");
        }
        let ready = beads::ready_work(&t.rig.bridge, &t.project).unwrap();
        assert_eq!(
            ready.iter().map(|b| b.id.as_str()).collect::<Vec<_>>(),
            ["tt-1"]
        );
        // With the task done, the project has nothing for an agent.
        t.agent_runs("bd close tt-1");
        let ready = beads::ready_work(&t.rig.bridge, &t.project).unwrap();
        assert!(ready.is_empty(), "{}", ready.len());
    }

    #[test]
    fn the_board_and_the_room_list_the_same_tasks_with_and_without_ideas() {
        let Some(t) = real() else { return };
        let b = &t.rig.bridge;
        let threads = crate::chat::Threads::new(b.store().dir());
        let room = crate::room::AppSous {
            bridge: b,
            threads: &threads,
            project: t.project.id.clone(),
            tickets: Default::default(),
            read: Default::default(),
            shared: None,
        };
        let lists = || {
            [
                board_list(b, &t.project, None).unwrap(),
                board_list(b, &t.project, Some("")).unwrap()["beads"].clone(),
                room.beads().unwrap(),
            ]
        };
        let before = lists();
        assert_eq!(before[0].as_array().unwrap().len(), 1);
        t.create("Open idea", "");
        let aside = t.create("Set aside", "");
        set_aside(b, &t.project, &aside, "Pat").unwrap();
        assert_eq!(t.ideas().len(), 2);
        assert_eq!(lists(), before);
    }

    #[test]
    fn the_board_says_when_blocks_began_for_tasks_and_never_for_an_idea() {
        let Some(t) = real() else { return };
        let id = t.create("Pocket Yoke", "");
        t.agent_runs(&format!("bd update {id} --add-label needs-you"));
        t.agent_runs("bd update tt-1 --add-label needs-you");
        let answer = board_list(&t.rig.bridge, &t.project, Some("")).unwrap();
        // First seen blocked, so when it began isn't known.
        assert_eq!(answer["blocked_since"], serde_json::json!({ "tt-1": null }));
    }

    #[test]
    fn a_task_a_person_labelled_idea_stays_work() {
        let Some(t) = real() else { return };
        t.agent_runs("bd update tt-1 --add-label idea");
        assert_eq!(t.ideas(), []);
        let board = board_list(&t.rig.bridge, &t.project, None).unwrap();
        assert_eq!(board[0]["id"], "tt-1");
        assert_eq!(
            t.agent_runs(&crate::preamble::pull_order()),
            "build tt-1  P2  Water\n"
        );
    }

    #[test]
    fn the_phone_lists_no_ideas() {
        use crate::control::Host as _;
        let Some(t) = real() else { return };
        t.create("Pocket Yoke", "");
        let Rig { dir: _dir, bridge } = t.rig;
        let dir = bridge.store().dir().to_path_buf();
        let host = crate::control::AppHost {
            bridge: bridge.into(),
            threads: std::sync::Arc::new(crate::chat::Threads::new(&dir)),
            stop: std::sync::Arc::new(crate::stop::Stop::load(&dir)),
        };
        let ids: Vec<String> = (host.beads(&t.project.id).unwrap().into_iter())
            .map(|b| b.id)
            .collect();
        assert_eq!(ids, ["tt-1"]);
    }

    #[test]
    fn a_title_that_isnt_one_line_or_a_log_that_cant_be_written_adds_nothing() {
        let rig = Rig::new();
        let folder = rig.dir.path().join("project");
        std::fs::create_dir_all(&folder).unwrap();
        let p = rig.project(crate::store::LOCAL, "chef", folder.to_str().unwrap());
        let add = |title: &str| create(&rig.bridge, &p, title, "", "Pat");
        for title in ["  ", "a\nb"] {
            assert!(matches!(add(title), Err(BridgeError::Invalid(_))));
        }
        std::fs::write(rig.bridge.store().dir().join("ideas"), "a file").unwrap();
        assert!(add("Pocket Yoke").is_err());
        assert!(rig.calls().is_empty(), "bd was asked: {:?}", rig.calls());
    }
}
