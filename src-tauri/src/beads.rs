//! Read a project's beads with `bd`, in the project folder, on its kitchen's
//! host (over ssh for a remote project). The board writes a card's priority, and
//! through `write` a rename, a comment, a move or a label; a bead's description is never edited.

use crate::bridge::{BridgeError, KitchenBridge, Result, CALL_TIMEOUT};
use crate::store::Project;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Dep {
    /// The bead this one depends on (`bd list` shape).
    #[serde(default)]
    pub depends_on_id: String,
    /// `blocks`, `parent-child`, `related`, …
    #[serde(default, rename = "type")]
    pub dep_type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Bead {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub issue_type: String,
    #[serde(default)]
    pub priority: Option<i64>,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub dependencies: Vec<Dep>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub closed_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Comment {
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub created_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BeadDetail {
    pub bead: Bead,
    pub comments: Vec<Comment>,
}

/// Every bead in the project, closed ones included.
pub fn list(b: &KitchenBridge, project: &Project) -> Result<Vec<Bead>> {
    let out = bd(b, project, &["list", "--json", "--all", "--limit", "0"])?;
    parse_list(&out)
}

/// One bead with its comments, for the card detail.
pub fn show(b: &KitchenBridge, project: &Project, id: &str) -> Result<BeadDetail> {
    check_bead_id(id)?;
    let bead = parse_list(&bd(b, project, &["show", id, "--json"])?)?
        .into_iter()
        .next()
        .ok_or_else(|| BridgeError::Failed(format!("no bead {id}")))?;
    let comments = parse_comments(&bd(b, project, &["comments", id, "--json"])?)?;
    Ok(BeadDetail { bead, comments })
}

/// Set a bead's priority, 0 (urgent) to 4 (someday).
pub fn set_priority(b: &KitchenBridge, project: &Project, id: &str, priority: u8) -> Result<()> {
    check_bead_id(id)?;
    if priority > 4 {
        return Err(BridgeError::Invalid(format!(
            "priority {priority} is not 0-4"
        )));
    }
    bd(
        b,
        project,
        &["update", id, "--priority", &priority.to_string()],
    )?;
    Ok(())
}

/// A change made from the board, recorded under the host's name.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Write {
    Title { title: String },
    Comment { text: String },
    Status { status: String },
    Label { label: String },
}

/// Apply `w` to bead `id` as `actor`.
pub fn write(b: &KitchenBridge, project: &Project, id: &str, w: &Write, actor: &str) -> Result<()> {
    let args = write_args(id, w, actor)?;
    bd(
        b,
        project,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
    )
    .map(|_| ())
}

const STATUSES: &[&str] = &["open", "blocked", "in_progress", "closed"];

fn write_args(id: &str, w: &Write, actor: &str) -> Result<Vec<String>> {
    check_bead_id(id)?;
    let s = |v: &[&str]| v.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let mut args = match w {
        Write::Title { title } if !title.trim().is_empty() => {
            vec![
                "update".into(),
                id.into(),
                format!("--title={}", title.trim()),
            ]
        }
        Write::Comment { text } if !text.trim().is_empty() => {
            s(&["comment", id, "--", text.trim()])
        }
        Write::Status { status } if status == "closed" => s(&["close", id]),
        Write::Status { status } if STATUSES.contains(&status.as_str()) => {
            s(&["update", id, "--status", status])
        }
        Write::Status { status } => {
            return Err(BridgeError::Invalid(format!("unknown status: {status:?}")))
        }
        Write::Label { label } if is_label(label) => s(&["update", id, "--add-label", label]),
        _ => return Err(BridgeError::Invalid("nothing to write".into())),
    };
    // Flags go before `--`, which ends them for a comment's text.
    let at = args.iter().position(|a| a == "--").unwrap_or(args.len());
    args.splice(at..at, s(&["--actor", actor]));
    Ok(args)
}

fn bd(b: &KitchenBridge, project: &Project, args: &[&str]) -> Result<String> {
    if project.folder.is_empty() {
        return Err(BridgeError::Invalid("project has no folder yet".into()));
    }
    let mut argv = vec!["bd".to_string()];
    argv.extend(args.iter().map(|s| s.to_string()));
    let out = b.run(
        &project.kitchen.host,
        Some(&project.folder),
        &argv,
        CALL_TIMEOUT,
    )?;
    if !out.success() {
        let msg = if out.stderr.trim().is_empty() {
            out.stdout.trim()
        } else {
            out.stderr.trim()
        };
        let first = msg.lines().next().unwrap_or("");
        return Err(BridgeError::Failed(format!("bd {}: {first}", args[0])));
    }
    Ok(out.stdout)
}

/// The JSON array in `bd`'s output, read from the start of a line beginning
/// with `[` up to where the array ends: notice lines before or after it may
/// hold brackets. The first non-empty array that parses wins (a notice like
/// `[] nothing to import` can't hide the real one). `bd` prints nothing (or
/// `null`) when there are no beads. `bd --json` indents its arrays (bd 1.2.2),
/// so a candidate that fails past its first line (or at end of input) was
/// really JSON: the first such error wins over an empty array and over
/// one-line notices that fail at once.
fn parse_array<T: serde::de::DeserializeOwned>(what: &str, stdout: &str) -> Result<Vec<T>> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(Vec::new());
    }
    let mut deep_err = None;
    let mut shallow_err = None;
    let mut empty = false;
    let mut offset = 0;
    for line in trimmed.split_inclusive('\n') {
        let start = offset + (line.len() - line.trim_start().len());
        offset += line.len();
        if !line.trim_start().starts_with('[') {
            continue;
        }
        let mut values =
            serde_json::Deserializer::from_str(&trimmed[start..]).into_iter::<Vec<T>>();
        match values.next() {
            Some(Ok(v)) if v.is_empty() => empty = true,
            Some(Ok(v)) => return Ok(v),
            Some(Err(e)) if e.line() > 1 || e.is_eof() => {
                deep_err.get_or_insert(e);
            }
            Some(Err(e)) => shallow_err = Some(e),
            None => {}
        }
    }
    if let Some(e) = deep_err {
        return Err(BridgeError::Parse(format!("{what} json: {e}")));
    }
    if empty {
        return Ok(Vec::new());
    }
    Err(match shallow_err {
        Some(e) => BridgeError::Parse(format!("{what} json: {e}")),
        None => BridgeError::Parse(format!("{what}: {}", first_line(trimmed))),
    })
}

fn parse_list(stdout: &str) -> Result<Vec<Bead>> {
    let mut beads: Vec<Bead> = parse_array("bd", stdout)?;
    for bead in &mut beads {
        // Older bd has no `parent` field; the parent-child dependency says the same.
        if bead.parent.is_none() {
            bead.parent = bead
                .dependencies
                .iter()
                .find(|d| d.dep_type == "parent-child" && !d.depends_on_id.is_empty())
                .map(|d| d.depends_on_id.clone());
        }
    }
    Ok(beads)
}

fn parse_comments(stdout: &str) -> Result<Vec<Comment>> {
    parse_array("bd comments", stdout)
}

fn first_line(s: &str) -> &str {
    s.lines().next().unwrap_or("")
}

/// Bead ids are `prefix-hash[.n…]`; anything else (a leading `-` above all,
/// which `bd` would read as a flag) is refused.
pub(crate) fn check_bead_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 80
        && !id.starts_with('-')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if ok {
        Ok(())
    } else {
        Err(BridgeError::Invalid(format!("bad bead id: {id:?}")))
    }
}

/// A label Yoke itself adds: lowercase words joined by hyphens.
fn is_label(l: &str) -> bool {
    !l.is_empty()
        && !l.starts_with('-')
        && l.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_label_write_adds_one_lowercase_label() {
        let w = |l: &str| Write::Label { label: l.into() };
        assert_eq!(
            write_args("b-1", &w("canvas"), "Pat").unwrap(),
            ["update", "b-1", "--add-label", "canvas", "--actor", "Pat"]
        );
        for bad in ["", "-x", "Canvas", "a,b", "a b"] {
            assert!(write_args("b-1", &w(bad), "Pat").is_err(), "{bad:?}");
        }
    }

    /// Trimmed from `bd list --json --all` (bd 1.2.2).
    const LIST: &str = r#"[
      {"id":"demo-b14","title":"Grok route","description":"Send via plow","status":"open","priority":2,
       "issue_type":"task","owner":"x@example.com","created_at":"2026-12-11T06:34:29Z",
       "dependencies":[{"issue_id":"demo-b14","depends_on_id":"demo-bx9.1","type":"blocks","metadata":"{}"}],
       "dependency_count":1,"comment_count":1},
      {"id":"demo-bx9.3","title":"Card detail","status":"open","issue_type":"task","labels":["stalled"],
       "dependencies":[{"issue_id":"demo-bx9.3","depends_on_id":"demo-bx9","type":"parent-child"}],
       "parent":"demo-bx9"},
      {"id":"demo-bx9.1","title":"Columns","status":"closed","issue_type":"task","closed_at":"2026-12-11T06:34:30Z",
       "dependencies":[{"issue_id":"demo-bx9.1","depends_on_id":"demo-bx9","type":"parent-child"}]},
      {"id":"demo-bx9","title":"Board view","status":"open","issue_type":"epic","assignee":"eng1"}
    ]"#;

    #[test]
    fn list_parses_bd_json() {
        let beads = parse_list(LIST).unwrap();
        assert_eq!(beads.len(), 4);
        assert_eq!(beads[0].dependencies[0].dep_type, "blocks");
        assert_eq!(beads[0].dependencies[0].depends_on_id, "demo-bx9.1");
        assert_eq!(beads[1].labels, vec!["stalled"]);
        assert_eq!(beads[3].issue_type, "epic");
        assert_eq!(beads[3].assignee.as_deref(), Some("eng1"));
    }

    #[test]
    fn parent_falls_back_to_parent_child_dependency() {
        let beads = parse_list(LIST).unwrap();
        assert_eq!(beads[1].parent.as_deref(), Some("demo-bx9"));
        assert_eq!(beads[2].parent.as_deref(), Some("demo-bx9"));
        assert_eq!(beads[0].parent, None);
    }

    #[test]
    fn list_tolerates_notices_and_empty_output() {
        let noisy = format!("Note: auto-import ran\n{LIST}\n");
        assert_eq!(parse_list(&noisy).unwrap().len(), 4);
        let bracketed = format!("Note: [auto-import] ran\n{LIST}\n");
        assert_eq!(parse_list(&bracketed).unwrap().len(), 4);
        let leading = format!("[warn] auto-import skipped\n{LIST}\n");
        assert_eq!(parse_list(&leading).unwrap().len(), 4);
        let trailing = format!("{LIST}\nHint: run sync [recommended]\n");
        assert_eq!(parse_list(&trailing).unwrap().len(), 4);
        // A broken array reports serde's reason, not just bd's first line.
        let broken = parse_list("[\n  {\"id\": \"a\",\n").unwrap_err();
        assert!(broken.to_string().contains("bd json:"), "{broken}");
        let behind = parse_list("[warn] auto-import skipped\n[\n  {\"id\": \"a\",\n").unwrap_err();
        assert!(behind.to_string().contains("EOF while parsing"), "{behind}");
        let empty_notice = format!("[] nothing to import\n{LIST}\n");
        assert_eq!(parse_list(&empty_notice).unwrap().len(), 4);
        assert!(parse_list("[]\n").unwrap().is_empty());
        assert!(parse_list("[]\n[hint] run bd sync\n").unwrap().is_empty());
        let masked = parse_list("[] nothing to import\n[\n  {\"id\": \"a\",\n").unwrap_err();
        assert!(masked.to_string().contains("EOF while parsing"), "{masked}");
        let hinted = parse_list("[\n  {\"id\": \"a\",\n[hint] run bd sync\n").unwrap_err();
        assert!(!hinted.to_string().contains("line 1 column 2"), "{hinted}");
        assert!(hinted.to_string().contains("line 3"), "{hinted}");
        assert!(parse_list("").unwrap().is_empty());
        assert!(parse_list("null\n").unwrap().is_empty());
        assert!(parse_list("[]").unwrap().is_empty());
        assert!(matches!(
            parse_list("Error: no beads database found"),
            Err(BridgeError::Parse(_))
        ));
    }

    #[test]
    fn show_shape_parses_as_a_bead() {
        // `bd show --json` lists dependencies as full beads, not edges.
        let show = r#"[{"id":"demo-b14","title":"Grok route","status":"open",
            "dependencies":[{"id":"demo-bx9.1","title":"Columns","status":"closed","dependency_type":"blocks"}]}]"#;
        let b = parse_list(show).unwrap();
        assert_eq!(b[0].title, "Grok route");
        assert_eq!(b[0].parent, None);
    }

    #[test]
    fn comments_parse() {
        let c = parse_comments(r#"[{"id":"01a","issue_id":"demo-b14","author":"DROdio","text":"first note","created_at":"2026-12-11T06:34:31Z"}]"#).unwrap();
        assert_eq!(c[0].author, "DROdio");
        assert_eq!(c[0].text, "first note");
        assert!(parse_comments("").unwrap().is_empty());
    }

    /// Live check against a real beads folder on this Mac:
    /// `YOKE_BEADS_DIR=/path cargo test live_bd -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_bd_list_and_show() {
        let folder = std::env::var("YOKE_BEADS_DIR").expect("YOKE_BEADS_DIR");
        let dir = tempfile::tempdir().unwrap();
        let b = KitchenBridge::open(crate::store::Store::new(dir.path().to_path_buf()));
        let p = Project {
            id: "live".into(),
            name: "live".into(),
            folder,
            kitchen: crate::store::KitchenRef {
                host: crate::store::LOCAL.into(),
                name: String::new(),
            },
            chief: String::new(),
            subtitle: String::new(),
            remote_agent: None,
        };
        let beads = list(&b, &p).unwrap();
        for x in &beads {
            println!(
                "{} [{}] {} {:?} parent={:?}",
                x.id, x.status, x.title, x.labels, x.parent
            );
        }
        assert!(!beads.is_empty());
        let d = show(&b, &p, &beads[0].id).unwrap();
        println!("show {}: {} comments", d.bead.id, d.comments.len());
    }

    #[test]
    fn writes_become_bd_commands_under_the_actor() {
        let w = |w: Write| write_args("yoke-5si.6", &w, "Pat").map(|a| a.join(" "));
        assert_eq!(
            w(Write::Title {
                title: " New name ".into()
            })
            .unwrap(),
            "update yoke-5si.6 --title=New name --actor Pat"
        );
        // A comment's text may start with a dash: it comes after `--`.
        assert_eq!(
            w(Write::Comment { text: "-x".into() }).unwrap(),
            "comment yoke-5si.6 --actor Pat -- -x"
        );
        assert_eq!(
            w(Write::Status {
                status: "closed".into()
            })
            .unwrap(),
            "close yoke-5si.6 --actor Pat"
        );
        assert_eq!(
            w(Write::Status {
                status: "open".into()
            })
            .unwrap(),
            "update yoke-5si.6 --status open --actor Pat"
        );
        // A title may start with a dash: it rides in the same argument as its flag.
        assert_eq!(
            write_args("yoke-5si.6", &Write::Title { title: "-x".into() }, "Pat").unwrap(),
            ["update", "yoke-5si.6", "--title=-x", "--actor", "Pat"]
        );
        assert!(w(Write::Status {
            status: "--json".into()
        })
        .is_err());
        assert!(w(Write::Title { title: "  ".into() }).is_err());
        assert!(w(Write::Comment { text: "".into() }).is_err());
        assert!(write_args(
            "--all",
            &Write::Status {
                status: "open".into()
            },
            "Pat"
        )
        .is_err());
    }

    #[test]
    fn bead_ids_are_checked() {
        assert!(check_bead_id("yoke-7k2.4").is_ok());
        assert!(check_bead_id("beads-demo-bx9").is_ok());
        assert!(check_bead_id("--json").is_err());
        assert!(check_bead_id("a b").is_err());
        assert!(check_bead_id("a;rm").is_err());
        assert!(check_bead_id("").is_err());
    }
}
