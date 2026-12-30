//! `yoke-front-quality` as it is run, with a stand-in for `claude`.
#![cfg(feature = "dev-tools")]

use std::os::unix::fs::PermissionsExt;
use std::process::Command;

#[test]
fn it_runs_on_this_macs_own_login_whatever_account_the_shell_is_set_to() {
    let d = tempfile::tempdir().unwrap();
    let claude = d.path().join("claude");
    // Saves what it was given and ends, so nothing is sent anywhere.
    std::fs::write(&claude, "#!/bin/sh\nenv > \"$SEEN\"\n").unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    let (cases, seen) = (d.path().join("cases.jsonl"), d.path().join("seen"));
    let case = r#"{"id":"1","kind":"thanks","name":"Sam","concierge":"Yo","project":"P","text":"Thanks!","stable":"","changing":"","right":["ANSWER"]}"#;
    std::fs::write(&cases, case).unwrap();
    let out = Command::new(env!("CARGO_BIN_EXE_yoke-front-quality"))
        .arg(&cases)
        .arg("a-model")
        .arg(d.path().join("out.jsonl"))
        // The stand-in is the only `claude` it can find.
        .env("PATH", format!("{}:/usr/bin:/bin", d.path().display()))
        .env("SEEN", &seen)
        .env("CLAUDE_CONFIG_DIR", "another-login")
        .env("CLAUDE_CODE_OAUTH_TOKEN", "another-login")
        .env("ANTHROPIC_API_KEY", "another-login")
        .env("ANTHROPIC_BASE_URL", "another-login")
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&out.stdout);
    let seen = std::fs::read_to_string(&seen).unwrap_or_else(|e| panic!("{e}: {said}"));
    assert!(!seen.contains("another-login"), "{seen}");
    // What the launch itself sets is still there.
    assert!(
        seen.contains("CLAUDE_CODE_DISABLE_FILE_MENTIONS=1"),
        "{seen}"
    );
}
