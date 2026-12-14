//! Read only Exa setup metadata for Settings. The scheduled research helper reads
//! the credential once per scan; the webview never receives a vault value.
use crate::exec::{self, Spec};
use serde::Serialize;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, PartialEq, Serialize)]
pub struct Status {
    state: &'static str,
    message: &'static str,
}

fn unavailable() -> Status {
    Status {
        state: "unavailable",
        message: "Could not check the weekly scan. Check your Yoke vault connection.",
    }
}

fn not_set_up() -> Status {
    Status {
        state: "not-set-up",
        message: "",
    }
}

fn metadata(text: &str) -> Status {
    let Ok(serde_json::Value::Array(items)) = serde_json::from_str(text) else {
        return unavailable();
    };
    if items
        .iter()
        .any(|item| item["title"] == "Exa API key (Yoke)")
    {
        Status {
            state: "key-present",
            message: "Exa key found in your Yoke vault. Recommendations will wait for your review.",
        }
    } else {
        Status {
            state: "missing-key",
            message: "The weekly scan needs an Exa API key in your Yoke vault.",
        }
    }
}

pub fn status() -> Status {
    let Some(home) = std::env::var_os("HOME") else {
        return not_set_up();
    };
    status_with(
        &Path::new(&home).join(".local/bin/yoke-op"),
        Path::new(&home),
    )
}

/// A Mac without the vault helper has no weekly scan to report on: an error
/// there would ask the person to fix a connection they never had.
fn status_with(helper: &Path, home: &Path) -> Status {
    if !helper.is_file() {
        return not_set_up();
    }
    let gate = &crate::onepassword::GATE;
    if gate.is_stopped() {
        return Status {
            state: "paused",
            message: "The weekly scan is paused while everything is stopped.",
        };
    }
    let Some(program) = helper.to_str() else {
        return unavailable();
    };
    let args: Vec<String> = ["item", "list", "--vault", "Yoke", "--format", "json"]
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
        Ok(Some(out)) if out.success() => metadata(&out.stdout),
        _ => unavailable(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_key_has_the_setup_message() {
        assert_eq!(metadata("[]").state, "missing-key");
        assert_eq!(
            metadata("[]").message,
            "The weekly scan needs an Exa API key in your Yoke vault."
        );
    }

    #[test]
    fn only_the_named_item_counts_and_no_values_reach_settings() {
        assert_eq!(
            metadata(r#"[{"title":"Another key"}]"#).state,
            "missing-key"
        );
        let view = metadata(r#"[{"title":"Exa API key (Yoke)","value":"never-show-this"}]"#);
        assert_eq!(view.state, "key-present");
        assert!(!serde_json::to_string(&view)
            .unwrap()
            .contains("never-show-this"));
    }

    #[test]
    fn a_mac_without_the_vault_helper_is_not_set_up_and_shows_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let view = status_with(&dir.path().join(".local/bin/yoke-op"), dir.path());
        assert_eq!(view.state, "not-set-up");
        assert_eq!(view.message, "");
    }

    #[test]
    fn bad_metadata_is_not_a_missing_key() {
        for text in ["not json", "null", "{}", r#"{"error":"private"}"#] {
            let view = metadata(text);
            assert_eq!(view.state, "unavailable");
            assert!(!view.message.contains("private"));
        }
    }
}
