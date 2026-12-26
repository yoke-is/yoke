//! macOS marks a program that Homebrew's cask upgrade (or a browser) downloaded with
//! `com.apple.quarantine`, and its first launch then waits on a Gatekeeper prompt. On a worker
//! Mac nobody is there to answer it, so an agent's start hangs. Each time before the node runs a
//! runtime's program, it clears that mark, but only from the runtime's own publisher's program:
//! signed with that publisher's Developer ID certificate and notarized by Apple. Any other
//! quarantined program is refused with a reason, and keeps its mark. A mark the node can't read
//! is left to Gatekeeper, as before.

use crate::exec::{self, Spec};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

const ATTR: &str = "com.apple.quarantine";

/// Each runtime's publisher: its name, and the Team ID of its Developer ID certificate (read from
/// the signed programs with `codesign -dv`).
const PUBLISHERS: &[(&str, &str, &str)] = &[
    ("claude", "Anthropic", "Q6L2SF6YDW"),
    ("codex", "OpenAI", "2DC432GLL2"),
];

/// A Developer ID Application certificate (Apple's OID for it) of `team`, and Apple's
/// notarization. The leading `=` makes `codesign -R` read it as the requirement itself, not a
/// file holding one.
fn requirement(team: &str) -> String {
    format!(
        "=anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists \
         and certificate leaf[subject.OU] = \"{team}\" and notarized"
    )
}

const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, PartialEq)]
pub enum Approved {
    /// Not on the PATH, or not quarantined: nothing to do.
    Clean,
    /// Its quarantine mark was cleared; the real file, after any links.
    Cleared(PathBuf),
}

/// Clears the quarantine mark from `runtime`'s program, found on `path`, when its own publisher
/// signed and Apple notarized it; refuses a quarantined one that isn't.
pub fn approve(runtime: &str, path: &str) -> Result<Approved, String> {
    approve_with(
        runtime,
        path,
        Path::new("/usr/bin/xattr"),
        Path::new("/usr/bin/codesign"),
    )
}

fn approve_with(
    runtime: &str,
    path: &str,
    xattr: &Path,
    codesign: &Path,
) -> Result<Approved, String> {
    let Some(found) = path
        .split(':')
        .filter(|d| !d.is_empty())
        .map(|d| Path::new(d).join(runtime))
        .find(|p| p.is_file())
    else {
        // The runtime's own check says it isn't installed.
        return Ok(Approved::Clean);
    };
    // A cask links its program into Homebrew's bin; the mark is on the file it links to.
    let real = fs::canonicalize(&found).unwrap_or(found);
    let file = real.to_string_lossy().into_owned();
    let run = |tool: &Path, args: &[&str]| {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        exec::run(Spec {
            program: &tool.to_string_lossy(),
            args: &args,
            cwd: Path::new("/"),
            path: "/usr/bin:/bin",
            stdin: None,
            timeout: TIMEOUT,
        })
    };
    let marked = run(xattr, &["-p", ATTR, &file]).is_ok_and(|o| o.success());
    if !marked {
        return Ok(Approved::Clean);
    }
    let waits = "so it can't start until someone approves it at this Mac";
    let Some(&(_, publisher, team)) = PUBLISHERS.iter().find(|(r, _, _)| *r == runtime) else {
        return Err(format!(
            "macOS has quarantined {file}, and Yoke doesn't know who publishes {runtime}, {waits}."
        ));
    };
    let req = requirement(team);
    let unchecked = |why: &str| {
        eprintln!("yoked: checking the signature of {file}: {why}");
        Err(format!(
            "macOS has quarantined {file}, and its signature couldn't be checked, {waits}."
        ))
    };
    match run(codesign, &["--verify", "--strict", "-R", &req, &file]) {
        Ok(o) if o.success() => {}
        // codesign's answers for code that isn't validly signed (1) or doesn't meet the
        // requirement (3); 2 is a usage error, so the check itself didn't run.
        Ok(o) if matches!(o.code, Some(1) | Some(3)) => {
            return Err(format!(
                "macOS has quarantined {file}, and it isn't {publisher}'s notarized program, \
                 {waits}."
            ))
        }
        Ok(o) if o.code.is_none() => return unchecked("no answer in time"),
        Ok(o) => return unchecked(o.stderr.trim()),
        Err(e) => return unchecked(&e.to_string()),
    }
    match run(xattr, &["-d", ATTR, &file]) {
        Ok(o) if o.success() => Ok(Approved::Cleared(real)),
        Ok(o) => {
            eprintln!(
                "yoked: clearing the quarantine of {file}: {}",
                o.stderr.trim()
            );
            Err(format!("couldn't clear macOS's quarantine from {file}."))
        }
        Err(e) => {
            eprintln!("yoked: clearing the quarantine of {file}: {e}");
            Err(format!("couldn't clear macOS's quarantine from {file}."))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A stand-in tool that logs its arguments to `NAME.log` and runs `script`.
    fn tool(dir: &Path, name: &str, script: &str) -> PathBuf {
        let p = dir.join(name);
        fs::write(
            &p,
            format!(
                "#!/bin/sh\necho \"$@\" >> '{}.log'\n{script}\n",
                p.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        p
    }

    fn asked(dir: &Path, name: &str) -> String {
        fs::read_to_string(dir.join(format!("{name}.log"))).unwrap_or_default()
    }

    /// A bin folder holding `name` as a link to the real file elsewhere, as a cask installs it.
    fn installed(dir: &Path, name: &str) -> (String, PathBuf) {
        let real = dir.join("Caskroom").join(name);
        fs::create_dir_all(real.parent().unwrap()).unwrap();
        fs::write(&real, "#!/bin/sh\n").unwrap();
        let bin = dir.join("bin");
        fs::create_dir_all(&bin).unwrap();
        std::os::unix::fs::symlink(&real, bin.join(name)).unwrap();
        (
            format!("/nowhere:{}", bin.display()),
            fs::canonicalize(real).unwrap(),
        )
    }

    #[test]
    fn a_quarantined_codex_openai_signed_has_its_mark_cleared_on_the_real_file() {
        let d = tempfile::tempdir().unwrap();
        let (path, real) = installed(d.path(), "codex");
        let xattr = tool(d.path(), "xattr", "exit 0");
        let codesign = tool(d.path(), "codesign", "exit 0");
        let got = approve_with("codex", &path, &xattr, &codesign).unwrap();
        assert_eq!(got, Approved::Cleared(real.clone()));
        let r = real.display();
        assert_eq!(
            asked(d.path(), "xattr"),
            format!("-p com.apple.quarantine {r}\n-d com.apple.quarantine {r}\n")
        );
        assert_eq!(
            asked(d.path(), "codesign"),
            format!(
                "--verify --strict -R =anchor apple generic and certificate \
                 leaf[field.1.2.840.113635.100.6.1.13] exists and certificate \
                 leaf[subject.OU] = \"2DC432GLL2\" and notarized {r}\n"
            )
        );
    }

    #[test]
    fn claude_is_held_to_anthropics_team() {
        let d = tempfile::tempdir().unwrap();
        let (path, _) = installed(d.path(), "claude");
        let xattr = tool(d.path(), "xattr", "exit 0");
        let codesign = tool(d.path(), "codesign", "exit 0");
        approve_with("claude", &path, &xattr, &codesign).unwrap();
        assert!(
            asked(d.path(), "codesign").contains("leaf[subject.OU] = \"Q6L2SF6YDW\""),
            "{}",
            asked(d.path(), "codesign")
        );
    }

    #[test]
    fn a_program_without_the_mark_is_left_alone() {
        let d = tempfile::tempdir().unwrap();
        let (path, _) = installed(d.path(), "codex");
        let xattr = tool(d.path(), "xattr", "exit 1");
        let codesign = tool(d.path(), "codesign", "exit 0");
        assert_eq!(
            approve_with("codex", &path, &xattr, &codesign).unwrap(),
            Approved::Clean
        );
        assert_eq!(asked(d.path(), "codesign"), "");
        assert_eq!(asked(d.path(), "xattr").lines().count(), 1);
    }

    #[test]
    fn a_quarantined_program_another_publisher_signed_keeps_its_mark_and_is_refused() {
        let d = tempfile::tempdir().unwrap();
        let (path, real) = installed(d.path(), "codex");
        let xattr = tool(d.path(), "xattr", "exit 0");
        let codesign = tool(d.path(), "codesign", "exit 3");
        let e = approve_with("codex", &path, &xattr, &codesign).unwrap_err();
        assert_eq!(
            e,
            format!(
                "macOS has quarantined {}, and it isn't OpenAI's notarized program, so it can't \
                 start until someone approves it at this Mac.",
                real.display()
            )
        );
        assert!(!asked(d.path(), "xattr").contains("-d"));
    }

    #[test]
    fn an_unsigned_program_is_refused_as_not_the_publishers() {
        let d = tempfile::tempdir().unwrap();
        let (path, real) = installed(d.path(), "codex");
        let xattr = tool(d.path(), "xattr", "exit 0");
        let codesign = tool(d.path(), "codesign", "echo 'not signed at all' >&2; exit 1");
        let e = approve_with("codex", &path, &xattr, &codesign).unwrap_err();
        assert_eq!(
            e,
            format!(
                "macOS has quarantined {}, and it isn't OpenAI's notarized program, so it can't \
                 start until someone approves it at this Mac.",
                real.display()
            )
        );
    }

    #[test]
    fn every_runtime_the_node_runs_has_a_known_publisher() {
        for a in crate::adapters::ADAPTERS {
            assert!(
                PUBLISHERS.iter().any(|(r, _, _)| *r == a.name()),
                "{} has no publisher in PUBLISHERS, so a quarantined copy is always refused",
                a.name()
            );
        }
    }

    #[test]
    fn a_signature_that_couldnt_be_checked_says_so_and_keeps_the_mark() {
        let d = tempfile::tempdir().unwrap();
        let (path, real) = installed(d.path(), "codex");
        let xattr = tool(d.path(), "xattr", "exit 0");
        let codesign = tool(
            d.path(),
            "codesign",
            "echo 'network unreachable' >&2; exit 2",
        );
        let e = approve_with("codex", &path, &xattr, &codesign).unwrap_err();
        assert_eq!(
            e,
            format!(
                "macOS has quarantined {}, and its signature couldn't be checked, so it can't \
                 start until someone approves it at this Mac.",
                real.display()
            )
        );
        assert!(!asked(d.path(), "xattr").contains("-d"));
    }

    #[test]
    fn a_runtime_without_a_known_publisher_is_refused_unchecked() {
        let d = tempfile::tempdir().unwrap();
        let (path, real) = installed(d.path(), "gemini");
        let xattr = tool(d.path(), "xattr", "exit 0");
        let codesign = tool(d.path(), "codesign", "exit 0");
        let e = approve_with("gemini", &path, &xattr, &codesign).unwrap_err();
        assert_eq!(
            e,
            format!(
                "macOS has quarantined {}, and Yoke doesn't know who publishes gemini, so it \
                 can't start until someone approves it at this Mac.",
                real.display()
            )
        );
        assert_eq!(asked(d.path(), "codesign"), "");
    }

    #[test]
    fn a_mark_that_wont_clear_is_an_error() {
        let d = tempfile::tempdir().unwrap();
        let (path, real) = installed(d.path(), "codex");
        let xattr = tool(
            d.path(),
            "xattr",
            "[ \"$1\" = -d ] && { echo 'Operation not permitted' >&2; exit 1; }; exit 0",
        );
        let codesign = tool(d.path(), "codesign", "exit 0");
        let e = approve_with("codex", &path, &xattr, &codesign).unwrap_err();
        assert_eq!(
            e,
            format!("couldn't clear macOS's quarantine from {}.", real.display())
        );
    }

    #[test]
    fn a_program_not_on_the_path_is_for_the_runtimes_own_check() {
        let d = tempfile::tempdir().unwrap();
        let xattr = tool(d.path(), "xattr", "exit 0");
        let codesign = tool(d.path(), "codesign", "exit 0");
        assert_eq!(
            approve_with("codex", "/nowhere", &xattr, &codesign).unwrap(),
            Approved::Clean
        );
        assert_eq!(asked(d.path(), "xattr"), "");
    }

    /// macOS's own codesign reads the requirement as one (a file name would fail as missing), and
    /// a system program, not Developer ID signed, doesn't meet it.
    #[test]
    fn with_macos_codesign_the_requirement_parses_and_a_system_program_fails_it() {
        let out = std::process::Command::new("/usr/bin/codesign")
            .args([
                "--verify",
                "--strict",
                "-R",
                &requirement("2DC432GLL2"),
                "/bin/ls",
            ])
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&out.stderr);
        assert_eq!(out.status.code(), Some(3), "{said}");
        assert!(said.contains("failed to satisfy"), "{said}");
    }

    /// macOS's own tools: an ad-hoc signed copy of a system program, marked as quarantined, is
    /// not OpenAI's notarized program, so its mark stays.
    #[test]
    fn with_macos_tools_a_quarantined_ad_hoc_program_keeps_its_mark() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("codex");
        fs::copy("/bin/echo", &p).unwrap();
        let sh = |args: &[&str], prog: &str| {
            std::process::Command::new(prog)
                .args(args)
                .status()
                .unwrap()
                .success()
        };
        let f = p.to_str().unwrap();
        assert!(sh(&["-f", "-s", "-", f], "/usr/bin/codesign"));
        assert!(sh(
            &["-w", ATTR, "0081;00000000;Test;", f],
            "/usr/bin/xattr"
        ));
        let e = approve("codex", d.path().to_str().unwrap()).unwrap_err();
        assert!(e.ends_with("it isn't OpenAI's notarized program, so it can't start until someone approves it at this Mac."), "{e}");
        assert!(sh(&["-p", ATTR, f], "/usr/bin/xattr"), "the mark stays");
    }
}
