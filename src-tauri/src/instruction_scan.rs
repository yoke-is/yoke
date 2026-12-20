//! Read only Exa setup metadata for Settings. The scheduled research helper reads
//! the credential once per scan; the webview never receives a vault value.
//!
//! Where the key lives is this Mac's own setup, never the repository: `EXA_API_KEY` in
//! the environment, or `~/.yoke/instruction-scan.json` naming a 1Password-compatible CLI
//! by absolute path, the vault and the item (`{"cli": …, "vault": …, "item": …}`).
use crate::exec::{self, Spec};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, PartialEq, Serialize)]
pub struct Status {
    state: &'static str,
    message: &'static str,
}

#[derive(Deserialize)]
struct Setup {
    cli: PathBuf,
    vault: String,
    item: String,
}

fn unavailable() -> Status {
    Status {
        state: "unavailable",
        message: "Could not check the weekly scan. Check your vault connection.",
    }
}

fn not_set_up() -> Status {
    Status {
        state: "not-set-up",
        message: "",
    }
}

fn present() -> Status {
    Status {
        state: "key-present",
        message: "Exa key found. Recommendations will wait for your review.",
    }
}

fn metadata(text: &str, item: &str) -> Status {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str(text) else {
        return unavailable();
    };
    if items.iter().any(|i| i["title"] == item) {
        present()
    } else {
        Status {
            state: "missing-key",
            message: "The weekly scan needs an Exa API key.",
        }
    }
}

pub fn status() -> Status {
    let Some(home) = std::env::var_os("HOME") else {
        return not_set_up();
    };
    let home = Path::new(&home);
    status_with(
        std::env::var("EXA_API_KEY").ok(),
        &home.join(".yoke/instruction-scan.json"),
        home,
    )
}

/// A Mac with neither the key in its environment nor a setup file has no weekly
/// scan to report on: an error there would ask the person to fix a connection
/// they never had.
fn status_with(env_key: Option<String>, setup: &Path, home: &Path) -> Status {
    if env_key.is_some_and(|k| !k.trim().is_empty()) {
        return present();
    }
    let text = match std::fs::read_to_string(setup) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return not_set_up(),
        Err(_) => return unavailable(),
    };
    let Ok(setup) = serde_json::from_str::<Setup>(&text) else {
        return unavailable();
    };
    if !setup.cli.is_absolute()
        || !setup.cli.is_file()
        || setup.vault.trim().is_empty()
        || setup.item.trim().is_empty()
    {
        return unavailable();
    }
    let gate = &crate::onepassword::GATE;
    if gate.is_stopped() {
        return Status {
            state: "paused",
            message: "The weekly scan is paused while everything is stopped.",
        };
    }
    let Some(program) = setup.cli.to_str() else {
        return unavailable();
    };
    let args: Vec<String> = ["item", "list", "--vault", &setup.vault, "--format", "json"]
        .into_iter()
        .map(String::from)
        .collect();
    let result = exec::run_until(
        Spec {
            program,
            args: &args,
            cwd: home,
            path: &exec::path_for(&[program]),
            stdin: None,
            timeout: Duration::from_secs(30),
        },
        &|| gate.is_stopped(),
    );
    match result {
        Ok(Some(out)) if out.success() => metadata(&out.stdout, &setup.item),
        _ => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_key_has_the_setup_message() {
        assert_eq!(metadata("[]", "Exa key").state, "missing-key");
        assert_eq!(
            metadata("[]", "Exa key").message,
            "The weekly scan needs an Exa API key."
        );
    }

    #[test]
    fn only_the_configured_item_counts_and_no_values_reach_settings() {
        assert_eq!(
            metadata(r#"[{"title":"Another key"}]"#, "Exa key").state,
            "missing-key"
        );
        let view = metadata(
            r#"[{"title":"Exa key","value":"never-show-this"}]"#,
            "Exa key",
        );
        assert_eq!(view.state, "key-present");
        assert!(!serde_json::to_string(&view)
            .unwrap()
            .contains("never-show-this"));
    }

    #[test]
    fn a_mac_with_no_key_and_no_setup_is_not_set_up_and_shows_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let setup = dir.path().join(".yoke/instruction-scan.json");
        for env in [None, Some(String::new()), Some("  ".into())] {
            let view = status_with(env, &setup, dir.path());
            assert_eq!(view.state, "not-set-up");
            assert_eq!(view.message, "");
        }
    }

    #[test]
    fn a_key_in_the_environment_needs_no_vault() {
        let dir = tempfile::tempdir().unwrap();
        let view = status_with(
            Some("env-secret".into()),
            &dir.path().join("absent.json"),
            dir.path(),
        );
        assert_eq!(view.state, "key-present");
        assert!(!serde_json::to_string(&view).unwrap().contains("env-secret"));
    }

    #[test]
    fn a_broken_setup_is_unavailable_not_missing() {
        let dir = tempfile::tempdir().unwrap();
        let setup = dir.path().join("instruction-scan.json");
        for text in [
            "not json".to_string(),
            r#"{"cli":"relative/cli","vault":"V","item":"I"}"#.to_string(),
            format!(
                r#"{{"cli":"{}","vault":"V","item":"I"}}"#,
                dir.path().join("absent").display()
            ),
        ] {
            std::fs::write(&setup, text).unwrap();
            assert_eq!(status_with(None, &setup, dir.path()).state, "unavailable");
        }
    }

    #[cfg(unix)]
    #[test]
    fn the_configured_cli_lists_the_configured_vault() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("vault-cli");
        let log = dir.path().join("args");
        std::fs::write(
            &cli,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\necho '[{{\"title\":\"Exa key\"}}]'\n",
                log.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let setup = dir.path().join("instruction-scan.json");
        std::fs::write(
            &setup,
            serde_json::json!({"cli": cli, "vault": "Example", "item": "Exa key"}).to_string(),
        )
        .unwrap();
        assert_eq!(status_with(None, &setup, dir.path()).state, "key-present");
        assert_eq!(
            std::fs::read_to_string(&log)
                .unwrap()
                .split_whitespace()
                .collect::<Vec<_>>(),
            ["item", "list", "--vault", "Example", "--format", "json"]
        );
    }

    #[test]
    fn bad_metadata_is_not_a_missing_key() {
        for text in ["not json", "null", "{}", r#"{"error":"private"}"#] {
            let view = metadata(text, "Exa key");
            assert_eq!(view.state, "unavailable");
            assert!(!view.message.contains("private"));
        }
    }
}
