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
            message: "Add an Exa API key to turn on the weekly scan",
        }
    }
}

pub fn status() -> Status {
    let gate = &crate::onepassword::GATE;
    if gate.is_stopped() {
        return Status {
            state: "paused",
            message: "The weekly scan is paused while everything is stopped.",
        };
    }
    let Some(home) = std::env::var_os("HOME") else {
        return unavailable();
    };
    let helper = Path::new(&home).join(".local/bin/yoke-op");
    let Some(program) = helper.to_str().filter(|_| helper.is_file()) else {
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
            cwd: Path::new(&home),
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
            "Add an Exa API key to turn on the weekly scan"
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
    fn bad_metadata_is_not_a_missing_key() {
        for text in ["not json", "null", "{}", r#"{"error":"private"}"#] {
            let view = metadata(text);
            assert_eq!(view.state, "unavailable");
            assert!(!view.message.contains("private"));
        }
    }
}
