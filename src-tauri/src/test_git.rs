//! The tests make throwaway git repos. This keeps the person's own git settings out of them, however
//! the test program is started: a global `core.hooksPath` would run their commit hooks in each repo.
//! A test that needs a global git config sets `GIT_CONFIG_GLOBAL` on its own commands.

const GLOBAL: &str = "GIT_CONFIG_GLOBAL";

/// Runs before the first test, while the program still has one thread, so no test reads the
/// environment as it changes.
#[used]
#[cfg_attr(target_vendor = "apple", link_section = "__DATA,__mod_init_func")]
#[cfg_attr(not(target_vendor = "apple"), link_section = ".init_array")]
static AT_START: extern "C" fn() = {
    extern "C" fn no_global_config() {
        if std::env::var_os(GLOBAL).is_none_or(|v| v.is_empty()) {
            std::env::set_var(GLOBAL, "/dev/null");
        }
    }
    no_global_config
};

#[test]
#[ignore = "run by a_test_program_started_directly_keeps_the_persons_git_hooks_out"]
fn commits_in_a_throwaway_repo() {
    let repo = tempfile::tempdir().unwrap();
    for args in [
        &["init", "-q"][..],
        &["commit", "-q", "--allow-empty", "-m", "x"],
    ] {
        let done = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
            .args(args)
            .current_dir(repo.path())
            .status()
            .unwrap();
        assert!(done.success(), "git {args:?}");
    }
}

#[test]
fn a_test_program_started_directly_keeps_the_persons_git_hooks_out() {
    use std::os::unix::fs::PermissionsExt;
    let home = tempfile::tempdir().unwrap();
    let at = |name: &str| home.path().join(name);
    std::fs::create_dir(at("hooks")).unwrap();
    let hook = at("hooks/post-commit");
    std::fs::write(&hook, "#!/bin/sh\necho ran >> \"$HOME/ran\"\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let config = format!("[core]\n\thooksPath = \"{}\"\n", at("hooks").display());
    std::fs::write(at(".gitconfig"), &config).unwrap();
    std::fs::write(at("chosen"), &config).unwrap();
    // The commit is made by a new run of this program, as a person or an agent would start it.
    let hook_ran = |global: Option<&std::path::Path>| {
        let mut run = std::process::Command::new(std::env::current_exe().unwrap());
        run.args([
            "--exact",
            "test_git::commits_in_a_throwaway_repo",
            "--ignored",
        ])
        .env("HOME", home.path())
        .env_remove("XDG_CONFIG_HOME")
        .env_remove(GLOBAL);
        if let Some(global) = global {
            run.env(GLOBAL, global);
        }
        let out = run.output().unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(
            out.status.success() && said.contains("1 passed"),
            "{said}{}",
            String::from_utf8_lossy(&out.stderr)
        );
        at("ran").exists()
    };
    assert!(!hook_ran(None), "the person's hook ran in a test's repo");
    // The same hook does run from a config the caller chose, so its silence above means something.
    assert!(hook_ran(Some(&at("chosen"))));
}
