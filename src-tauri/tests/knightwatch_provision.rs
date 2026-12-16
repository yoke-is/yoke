#![cfg(all(feature = "dev-tools", target_os = "macos"))]
use std::io::Write;
use std::process::{Command, Stdio};

// These invalid inputs must fail before configure can reach Keychain storage.
fn provision(input: &[u8]) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_yoke-knightwatch-app"))
        .args([
            "--app-id",
            "42",
            "--slug",
            "fixture",
            "--repo",
            "acme/widgets",
            "--yoke-executable",
            "/usr/bin/true",
        ])
        .env_remove("YOKE_KNIGHTWATCH_PRIVATE_KEY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    // The over-limit reader may close its end before all input is written.
    let _ = child.stdin.take().unwrap().write_all(input);
    child.wait_with_output().unwrap()
}

#[test]
fn provisioning_rejects_oversized_stdin_before_parsing_a_key() {
    let out = provision(&vec![b'x'; 16_385]);
    assert!(!out.status.success());
    assert_eq!(
        String::from_utf8(out.stderr).unwrap().trim(),
        "The GitHub App private key is too large."
    );
    assert!(out.stdout.is_empty());
}

#[test]
fn provisioning_reads_stdin_and_never_echoes_invalid_material() {
    let out = provision(b"DUMMY_PRIVATE_INPUT");
    assert!(!out.status.success());
    assert_eq!(
        String::from_utf8(out.stderr).unwrap().trim(),
        "The GitHub App private key is invalid."
    );
    assert!(out.stdout.is_empty());
}
