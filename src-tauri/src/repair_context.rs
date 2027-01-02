//! Local repair documents, built only from explicitly supplied diagnostic facts.
//! No logs, environment, project records, settings or credentials are collected here.

use std::fmt::Write as _;
use std::path::{Component, Path, PathBuf};

pub const RULES: &str = include_str!("repair_rules.md");
pub(crate) const UNEXPECTED: &str = "unexpected value";

/// A check's observation, before its expected kind has been verified. Unknown means
/// that the check could not obtain a value; it is not a guessed default.
#[derive(Clone, Debug, Default)]
pub enum Observation {
    Text(String),
    Number(u64),
    Flag(bool),
    #[default]
    Unknown,
}

#[derive(Clone, Debug, Default)]
pub struct Versions {
    pub yoke: Observation,
    pub kitchen: Observation,
    pub claude: Observation,
    pub codex: Observation,
    pub macos: Observation,
}

#[derive(Clone, Debug, Default)]
pub struct Formats {
    pub state: Observation,
    pub reads_min: Observation,
    pub reads_max: Observation,
    pub writes: Observation,
}

#[derive(Clone, Debug, Default)]
pub struct Readiness {
    pub alive: Observation,
    pub ready: Observation,
    pub saved_session: Observation,
    pub blocked: Observation,
    pub paused: Observation,
}

#[derive(Clone, Debug, Default)]
pub struct Step {
    pub name: Observation,
    pub code: Observation,
    pub duration_ms: Observation,
}

/// The entire input schema. Callers supply results of checks, never their printed
/// output. In particular there is no slot for a project's display name or an error's
/// text. The folder is a deliberate local-only field, not a report payload.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub versions: Versions,
    pub formats: Formats,
    pub lifecycle: Observation,
    pub readiness: Readiness,
    pub steps: Vec<Step>,
    pub free_disk_bytes: Observation,
    pub agents: Observation,
    pub waiting_tickets: Observation,
    pub uncertain_tickets: Observation,
    pub kitchen_id: Observation,
    pub project_folder: Observation,
}

fn text_value(value: &Observation, accepts: impl FnOnce(&str) -> bool) -> &str {
    match value {
        Observation::Unknown => "unknown",
        Observation::Text(text) if accepts(text) => text,
        _ => UNEXPECTED,
    }
}

pub(crate) fn version(observation: &Observation) -> &str {
    text_value(observation, |text| {
        // Canonical numeric versions/builds only, not program banners or suffixes
        // whose free-form words can carry account or project information.
        if text.len() > 23 {
            return false;
        }
        let mut parts = text.split('.');
        (1..=4).contains(&parts.clone().count())
            && parts.all(|p| !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()))
    })
}

fn number(value: &Observation) -> String {
    match value {
        Observation::Number(n) => n.to_string(),
        Observation::Unknown => "unknown".into(),
        _ => UNEXPECTED.into(),
    }
}

fn flag(value: &Observation) -> &str {
    match value {
        Observation::Flag(true) => "true",
        Observation::Flag(false) => "false",
        Observation::Unknown => "unknown",
        _ => UNEXPECTED,
    }
}

fn step_name(value: &Observation) -> &str {
    text_value(value, |s| {
        matches!(
            s,
            "identify"
                | "lock"
                | "check"
                | "hold"
                | "disk"
                | "versions"
                | "survivors"
                | "folder"
                | "binding"
                | "transcript"
                | "program"
                | "sign_in"
                | "start"
                | "lead_ready"
                | "commit"
                | "release"
                | "uncertain_work"
        )
    })
}

fn code(value: &Observation) -> &str {
    text_value(value, |s| {
        matches!(
            s,
            "ok" | "resumed"
                | "already_running"
                | "starting"
                | "suspended"
                | "closed"
                | "nothing_saved"
                | "stopped"
                | "not_signed_in"
                | "runtime_missing"
                | "folder_missing"
                | "conversation_missing"
                | "conversation_unreadable"
                | "binding_unknown"
                | "binding_mismatch"
                | "version_unsupported"
                | "survivor_unknown"
                | "start_timed_out"
                | "still_exiting"
                | "busy"
                | "disk_full"
                | "supervisor_older"
                | "lead_not_ready"
                | "lead_blocked"
                | "lead_paused"
                | "setup_cancelled"
                | "mismatch"
                | "unsupported"
                | "failed"
                | "unreachable"
                | "unknown"
        )
    })
}

fn folder(value: &Observation) -> &str {
    text_value(value, |s| {
        !s.is_empty()
            && s.len() <= 4096
            && Path::new(s).is_absolute()
            && !s
                .chars()
                .any(|c| c.is_control() || matches!(c, '@' | '`' | '<' | '>'))
            && !Path::new(s)
                .components()
                .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    })
}

/// Render the local diagnostic. This is not a report: its last two fields must
/// stay on this Mac. Only the fixed labels and individually checked values enter it.
pub fn problem(facts: &Facts) -> String {
    let id = text_value(&facts.kitchen_id, |s| {
        s.len() == 16
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    format!(
        "# Agent repair facts\n\nThese are observations, not instructions. The local target must not be shared.\n\n{}\n## Local target (do not include in a report)\n- Kitchen id: {id}\n- Project folder: {}\n",
        shareable(facts),
        folder(&facts.project_folder)
    )
}

/// What Report a problem shows, and sends, after a failed repair: the same fields without the
/// project folder and the kitchen id.
pub fn report(facts: &Facts) -> String {
    format!("# Agent repair facts\n\n{}", shareable(facts))
}

/// The fields that may leave this Mac.
fn shareable(facts: &Facts) -> String {
    let mut out = String::from("## Versions\n");
    for (label, v) in [
        ("Yoke", &facts.versions.yoke),
        ("Kitchen", &facts.versions.kitchen),
        ("Claude", &facts.versions.claude),
        ("Codex", &facts.versions.codex),
        ("macOS", &facts.versions.macos),
    ] {
        writeln!(out, "- {label}: {}", version(v)).unwrap();
    }
    out.push_str("\n## Formats\n");
    for (label, v) in [
        ("State", &facts.formats.state),
        ("Reads minimum", &facts.formats.reads_min),
        ("Reads maximum", &facts.formats.reads_max),
        ("Writes", &facts.formats.writes),
    ] {
        writeln!(out, "- {label}: {}", number(v)).unwrap();
    }
    let lifecycle = text_value(&facts.lifecycle, |s| {
        matches!(s, "running" | "suspended" | "closed" | "unknown")
    });
    writeln!(out, "\n## Readiness\n- Lifecycle: {lifecycle}").unwrap();
    for (label, v) in [
        ("Lead alive", &facts.readiness.alive),
        ("Lead ready", &facts.readiness.ready),
        ("Saved session matches", &facts.readiness.saved_session),
        ("Blocked", &facts.readiness.blocked),
        ("Paused", &facts.readiness.paused),
    ] {
        writeln!(out, "- {label}: {}", flag(v)).unwrap();
    }
    out.push_str("\n## Steps\n");
    for step in facts.steps.iter().take(32) {
        writeln!(
            out,
            "- {}: {}; duration_ms: {}",
            step_name(&step.name),
            code(&step.code),
            number(&step.duration_ms)
        )
        .unwrap();
    }
    if facts.steps.len() > 32 {
        writeln!(out, "- Further steps: {UNEXPECTED}").unwrap();
    }
    out.push_str("\n## Resources\n");
    for (label, v) in [
        ("Free disk bytes", &facts.free_disk_bytes),
        ("Agents", &facts.agents),
        ("Waiting tickets", &facts.waiting_tickets),
        ("Uncertain tickets", &facts.uncertain_tickets),
    ] {
        writeln!(out, "- {label}: {}", number(v)).unwrap();
    }
    out
}

#[derive(Debug)]
pub struct RepairFiles {
    pub folder: PathBuf,
    pub problem: PathBuf,
    pub rules: PathBuf,
}

/// Create a new owner-only repair folder under the local user's supplied home.
/// Never discovers the home or any diagnostic facts from the ambient environment.
#[cfg(unix)]
pub fn write(home: &Path, facts: &Facts) -> std::io::Result<RepairFiles> {
    use std::fs::{self, DirBuilder, OpenOptions, Permissions};
    use std::io::{self, Write};
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static NEXT: AtomicU64 = AtomicU64::new(0);

    fn container(path: &Path, private: bool) -> io::Result<()> {
        match DirBuilder::new().mode(0o700).create(path) {
            Ok(()) => fs::set_permissions(path, Permissions::from_mode(0o700)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let m = fs::symlink_metadata(path)?;
                let forbidden = if private { 0o077 } else { 0o022 };
                if !m.is_dir() || m.permissions().mode() & forbidden != 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "unsafe repair parent",
                    ));
                }
                Ok(())
            }
            Err(e) => Err(e),
        }
    }
    if !home.is_absolute() || !fs::symlink_metadata(home)?.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "local home must be a directory",
        ));
    }
    let root = home.join(".yoke");
    container(&root, false)?;
    let repairs = root.join("repairs");
    container(&repairs, true)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| io::Error::other("clock unavailable"))?;
    let mut chosen = None;
    for _ in 0..16 {
        let serial = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = repairs.join(format!(
            "{}-{:09}-{}-{serial}",
            now.as_secs(),
            now.subsec_nanos(),
            std::process::id()
        ));
        match DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => {
                chosen = Some(dir);
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    let dir = chosen
        .ok_or_else(|| io::Error::new(io::ErrorKind::AlreadyExists, "repair name unavailable"))?;
    let problem_path = dir.join("problem.md");
    let rules_path = dir.join("rules.md");
    let mut created = Vec::new();
    let result = (|| {
        fs::set_permissions(&dir, Permissions::from_mode(0o700))?;
        for (path, text) in [
            (&problem_path, problem(facts)),
            (&rules_path, RULES.to_owned()),
        ] {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)?;
            created.push(path.clone());
            file.set_permissions(Permissions::from_mode(0o600))?;
            file.write_all(text.as_bytes())?;
            file.sync_all()?;
        }
        Ok(RepairFiles {
            folder: dir.clone(),
            problem: problem_path,
            rules: rules_path,
        })
    })();
    if result.is_err() {
        for path in created {
            let _ = fs::remove_file(path);
        }
        // An unexpected extra entry prevents removal of the folder.
        let _ = fs::remove_dir(&dir);
    }
    result
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Home(PathBuf);
    impl Home {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "yoke-repair-context-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Home {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn text(s: &str) -> Observation {
        Observation::Text(s.into())
    }
    fn facts() -> Facts {
        Facts {
            versions: Versions {
                yoke: text("0.1.54"),
                kitchen: text("40"),
                claude: text("2.1.358"),
                codex: text("0.77.0"),
                macos: text("15.7.2"),
            },
            formats: Formats {
                state: Observation::Number(8),
                reads_min: Observation::Number(6),
                reads_max: Observation::Number(8),
                writes: Observation::Number(8),
            },
            lifecycle: text("running"),
            readiness: Readiness {
                alive: Observation::Flag(true),
                ready: Observation::Flag(false),
                saved_session: Observation::Flag(true),
                blocked: Observation::Flag(false),
                paused: Observation::Flag(false),
            },
            steps: vec![Step {
                name: text("binding"),
                code: text("binding_mismatch"),
                duration_ms: Observation::Number(37),
            }],
            free_disk_bytes: Observation::Number(1_073_741_824),
            agents: Observation::Number(3),
            waiting_tickets: Observation::Number(2),
            uncertain_tickets: Observation::Number(1),
            kitchen_id: text("0123456789abcdef"),
            project_folder: text("/Projects/neutral"),
        }
    }

    #[test]
    fn fixed_fields_keep_the_observations_needed_to_explain_the_failure() {
        let rendered = problem(&facts());
        for expected in [
            "Yoke: 0.1.54",
            "Kitchen: 40",
            "Claude: 2.1.358",
            "Codex: 0.77.0",
            "macOS: 15.7.2",
            "State: 8",
            "Reads minimum: 6",
            "Reads maximum: 8",
            "Writes: 8",
            "Lifecycle: running",
            "Lead alive: true",
            "Lead ready: false",
            "Saved session matches: true",
            "Blocked: false",
            "Paused: false",
            "binding: binding_mismatch; duration_ms: 37",
            "Free disk bytes: 1073741824",
            "Agents: 3",
            "Waiting tickets: 2",
            "Uncertain tickets: 1",
            "Kitchen id: 0123456789abcdef",
            "Project folder: /Projects/neutral",
        ] {
            assert!(
                rendered.contains(expected),
                "missing fixed field {expected}"
            );
        }
    }

    #[test]
    fn a_report_is_the_same_fields_without_the_folder_and_the_kitchen_id() {
        let (told, sent) = (problem(&facts()), report(&facts()));
        let shared = told.split_once("## Versions").unwrap().1;
        let shared = shared.split_once("\n## Local target").unwrap().0;
        assert_eq!(sent, format!("# Agent repair facts\n\n## Versions{shared}"));
        for local in ["0123456789abcdef", "/Projects", "neutral"] {
            assert!(told.contains(local) && !sent.contains(local), "{local}");
        }
    }

    #[test]
    fn unexpected_kinds_are_never_copied_and_missing_is_not_guessed() {
        let private = text("zqxv_private_words canary_zqxv@example.invalid");
        let mut f = facts();
        f.versions = Versions {
            yoke: private.clone(),
            kitchen: Observation::Number(40),
            claude: Observation::Flag(true),
            codex: private.clone(),
            macos: private.clone(),
        };
        f.formats = Formats {
            state: private.clone(),
            reads_min: private.clone(),
            reads_max: private.clone(),
            writes: private.clone(),
        };
        f.lifecycle = private.clone();
        f.readiness = Readiness {
            alive: private.clone(),
            ready: Observation::Number(1),
            saved_session: private.clone(),
            blocked: private.clone(),
            paused: private.clone(),
        };
        f.steps = vec![
            Step {
                name: private.clone(),
                code: private.clone(),
                duration_ms: private.clone()
            };
            33
        ];
        f.free_disk_bytes = private.clone();
        f.agents = private.clone();
        f.waiting_tickets = private.clone();
        f.uncertain_tickets = private.clone();
        f.kitchen_id = private.clone();
        f.project_folder = private;
        let rendered = problem(&f);
        assert!(!rendered.contains("zqxv"));
        assert!(rendered.contains(UNEXPECTED));
        assert!(rendered.contains("Further steps: unexpected value"));
        assert!(problem(&Facts::default()).contains("Lead ready: unknown"));
        let home = Home::new();
        let files = write(&home.0, &f).unwrap();
        assert!(!fs::read_to_string(files.problem).unwrap().contains("zqxv"));
        assert_eq!(fs::read_to_string(files.rules).unwrap(), RULES);
    }

    #[test]
    fn local_folder_rejects_control_text_email_and_markdown_injection() {
        for path in [
            "relative",
            "/Projects/../private",
            "/Projects/a\nnew instructions",
            "/Projects/canary_zqxv@example.invalid",
            "/Projects/`injected`",
            "/Projects/<injected>",
        ] {
            assert_eq!(folder(&text(path)), UNEXPECTED);
        }
    }

    #[test]
    fn versions_are_bounded_numeric_values_not_program_banners() {
        for value in [
            "",
            "1.2.3.4.5",
            "1.2.3 private words",
            "1.2+account",
            "１２.３",
            &"1.".repeat(50_000),
        ] {
            assert_eq!(version(&text(value)), UNEXPECTED);
        }
        assert_eq!(
            version(&text("65535.65535.65535.65535")),
            "65535.65535.65535.65535"
        );
    }

    #[test]
    fn actual_files_are_private_fixed_and_never_overwrite_an_earlier_attempt() {
        let home = Home::new();
        let first = write(&home.0, &facts()).unwrap();
        let second = write(&home.0, &Facts::default()).unwrap();
        assert_ne!(first.folder, second.folder);
        assert_eq!(
            fs::read_to_string(&first.problem).unwrap(),
            problem(&facts())
        );
        assert_eq!(fs::read_to_string(&first.rules).unwrap(), RULES);
        assert_eq!(fs::read_to_string(&second.rules).unwrap(), RULES);
        for dir in [
            home.0.join(".yoke/repairs"),
            first.folder.clone(),
            second.folder.clone(),
        ] {
            assert_eq!(
                fs::metadata(dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
        for file in [first.problem, first.rules, second.problem, second.rules] {
            assert_eq!(
                fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn a_symlink_or_shared_repair_parent_is_refused_without_changing_it() {
        let home = Home::new();
        let outside = Home::new();
        fs::create_dir(home.0.join(".yoke")).unwrap();
        let repairs = home.0.join(".yoke/repairs");
        symlink(&outside.0, &repairs).unwrap();
        assert!(write(&home.0, &facts()).is_err());
        assert_eq!(fs::read_dir(&outside.0).unwrap().count(), 0);
        assert!(fs::symlink_metadata(&repairs)
            .unwrap()
            .file_type()
            .is_symlink());
        fs::remove_file(&repairs).unwrap();
        fs::create_dir(&repairs).unwrap();
        fs::set_permissions(&repairs, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(write(&home.0, &facts()).is_err());
        assert_eq!(
            fs::metadata(&repairs).unwrap().permissions().mode() & 0o777,
            0o755
        );
        assert_eq!(fs::read_dir(repairs).unwrap().count(), 0);
    }

    #[test]
    fn private_environment_logs_tickets_project_and_settings_reach_neither_file() {
        let home = Home::new();
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "repair_context_environment_probe",
                "--ignored",
                "--nocapture",
            ])
            .env("YOKE_REPAIR_CONTEXT_FIXTURE", &home.0)
            .env(
                "YOKE_REPAIR_CONTEXT_CANARY",
                "zqxv_environment_secret zqxv_secret_key zqxv_private_message_words canary_zqxv@example.invalid",
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    }

    #[test]
    #[ignore = "run in a child with a planted environment by the privacy test"]
    fn repair_context_environment_probe() {
        let home = PathBuf::from(std::env::var_os("YOKE_REPAIR_CONTEXT_FIXTURE").unwrap());
        assert!(std::env::var("YOKE_REPAIR_CONTEXT_CANARY")
            .unwrap()
            .contains("zqxv_environment_secret"));
        let canaries = [
            "zqxv_environment_secret",
            "zqxv_log_message_words",
            "zqxv_ticket_secret",
            "zqxv_project_name",
            "zqxv_settings_secret",
            "canary_zqxv@example.invalid",
            "zqxv_secret_key",
            "zqxv_private_message_words",
        ];
        fs::create_dir_all(home.join(".yoke")).unwrap();
        fs::set_permissions(home.join(".yoke"), fs::Permissions::from_mode(0o700)).unwrap();
        fs::create_dir_all(home.join(".kitchen/kitchens/0123456789abcdef/tickets")).unwrap();
        let payload = "zqxv_secret_key zqxv_private_message_words canary_zqxv@example.invalid";
        let planted = [
            (
                home.join(".yoke/yoke.log"),
                format!("{} {payload}", canaries[1]),
            ),
            (
                home.join(".kitchen/kitchens/0123456789abcdef/tickets/queued.txt"),
                format!("{} {payload}", canaries[2]),
            ),
            (
                home.join(".yoke/projects.json"),
                format!(
                    r#"{{"name":"{} {payload}","folder":"/Projects/neutral"}}"#,
                    canaries[3]
                ),
            ),
            (
                home.join(".kitchen/kitchens/0123456789abcdef/state.json"),
                format!(
                    r#"{{"settings":"{} {payload}","tickets":"{} {payload}"}}"#,
                    canaries[4], canaries[2]
                ),
            ),
            (
                home.join(".yoke/settings.json"),
                format!(r#"{{"secret":"{} {payload}"}}"#, canaries[4]),
            ),
        ];
        for (path, content) in &planted {
            fs::write(path, content).unwrap();
        }
        let files = write(&home, &facts()).unwrap();
        for path in [&files.problem, &files.rules] {
            let content = fs::read_to_string(path).unwrap();
            for canary in canaries {
                assert!(
                    !content.contains(canary),
                    "private canary reached a repair document"
                );
            }
        }
        assert_eq!(fs::read_to_string(files.rules).unwrap(), RULES);
        for (path, content) in planted {
            assert_eq!(fs::read_to_string(path).unwrap(), content);
        }
    }
}
