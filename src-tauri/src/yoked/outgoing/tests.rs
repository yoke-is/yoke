use super::*;
use std::os::unix::fs::PermissionsExt;
use std::process::Command;

const PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
const TAIL: &str = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";

fn key(last: &str) -> String {
    format!("{}{TAIL}{last}", ["gh", "p_"].concat())
}

fn private(body: &str) -> String {
    let same = "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW";
    let (begin, end) = (
        ["-----BEGIN PRI", "VATE KEY-----"].concat(),
        ["-----END PRI", "VATE KEY-----"].concat(),
    );
    format!("{begin}\n{same}\n{body}\n{end}\n")
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args(["-c", "maintenance.auto=false", "-c", "commit.gpgsign=false"])
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(["-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

/// A project with one commit on its remote, and the node's repository.
struct Rig {
    d: tempfile::TempDir,
    wip: Wip,
}

impl Rig {
    fn new() -> Rig {
        let d = tempfile::tempdir().unwrap();
        let at = |n: &str| d.path().join(n);
        for n in ["project", "remote.git", "node"] {
            fs::create_dir(at(n)).unwrap();
        }
        git(&at("remote.git"), &["init", "-q", "--bare"]);
        git(&at("project"), &["init", "-q"]);
        let wip = Rig::wip(&at("node"), PATH);
        git(&at("node"), &["init", "-q", "--bare", "p.git"]);
        let r = Rig { d, wip };
        r.commit(&[("first", "first\n")]);
        r.publish();
        r
    }
    fn wip(node: &Path, path: &str) -> Wip {
        let mut wip = Wip::open(node, path).unwrap();
        wip.protocols = "file";
        wip
    }
    fn at(&self, n: &str) -> PathBuf {
        self.d.path().join(n)
    }
    fn git(&self, args: &[&str]) -> String {
        git(&self.at("project"), args)
    }
    fn write(&self, name: &str, text: impl AsRef<[u8]>) {
        let to = self.at("project").join(name);
        fs::create_dir_all(to.parent().unwrap()).unwrap();
        fs::write(to, text).unwrap();
    }
    /// Commit everything in the project, with these files as said.
    fn commit(&self, files: &[(&str, &str)]) -> String {
        for (name, text) in files {
            self.write(name, text);
        }
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "work"]);
        self.git(&["rev-parse", "HEAD"])
    }
    fn undo(&self, n: usize) {
        self.git(&["reset", "-q", "--hard", &format!("HEAD~{n}")]);
    }
    fn publish(&self) {
        let remote = self.at("remote.git");
        self.git(&["push", "-q", &remote.to_string_lossy(), "HEAD:a/deep/name"]);
    }
    fn check_with(&self, wip: &Wip) -> Result<Option<Found>, String> {
        let (repo, project) = (self.at("node/p.git"), self.at("project"));
        let commit = self.git(&["rev-parse", "HEAD"]);
        git(
            &repo,
            &[
                "fetch",
                "-q",
                "--no-tags",
                &project.to_string_lossy(),
                &commit,
            ],
        );
        Outgoing {
            wip,
            repo: &repo,
            commit: &commit,
            remote: &self.at("remote.git").to_string_lossy(),
            folders: &[project],
        }
        .check()
    }
    fn check(&self) -> Result<Option<Found>, String> {
        self.check_with(&self.wip)
    }
    /// What stopped it, in the words a person and the agent get.
    fn said(&self) -> String {
        self.check()
            .unwrap()
            .expect("nothing was found")
            .to_string()
    }
}

#[test]
fn a_key_added_and_then_removed_is_found_where_it_was_and_never_said() {
    let r = Rig::new();
    let bad = r.commit(&[("src/a.ts", &format!("one\ntwo {}\n", key("")))]);
    r.commit(&[("src/a.ts", "one\n")]);
    let found = r.check().unwrap().unwrap();
    assert_eq!(
        found,
        Found {
            rule: Rule::KnownKey,
            place: Place::File {
                path: "src/a.ts".into(),
                line: 2
            },
            commit: bad.clone(),
        }
    );
    let words = format!("{found} {found:?}");
    assert!(!words.contains("A1b2"), "{words}");
    assert!(words.starts_with("A recognised key is in src/a.ts, line 2, in commit "));
}

#[test]
fn what_the_remote_already_has_doesnt_stop_later_work_and_a_new_key_beside_it_does() {
    let r = Rig::new();
    let old = private("QyNTUxOQAAACDold1old2old3old4old5old6old7old8old9AAAAJg");
    r.commit(&[("keys", &format!("{}\n{old}", key("")))]);
    r.publish();
    assert_eq!(r.check(), Ok(None));
    // One that a terminal's colours split, as a recorded screen has it.
    let split = key("").replace("E5", "E5\u{1b}[1m");
    r.commit(&[("screen", &split)]);
    assert!(r.said().contains("screen, line 1,"));
    r.publish();
    r.commit(&[("screen", &format!("more\n{split}"))]);
    assert_eq!(r.check(), Ok(None));
    // The same file again, and the same keys in another one.
    r.commit(&[("keys", &format!("more\n{}\n{old}", key("")))]);
    r.commit(&[("copy", &format!("{}\n", key("")))]);
    assert_eq!(r.check(), Ok(None));
    let new = r.commit(&[("keys", &format!("more\n{}\n{old}", key("Z9")))]);
    assert_eq!(
        r.said(),
        format!(
            "A recognised key is in keys, line 2, in commit {}.",
            &new[..7]
        )
    );
    // Private keys of one kind all start alike.
    r.undo(1);
    let other = private("QyNTUxOQAAACDnew1new2new3new4new5new6new7new8new9AAAAJg");
    r.commit(&[("keys", &format!("more\n{}\n{other}", key("")))]);
    assert!(r
        .said()
        .starts_with("A recognised key is in keys, line 3, "));
}

#[test]
fn a_key_whose_branch_was_deleted_on_the_remote_isnt_taken_to_be_there() {
    let r = Rig::new();
    r.commit(&[("keys", &key(""))]);
    r.publish();
    assert_eq!(r.check(), Ok(None));
    git(&r.at("remote.git"), &["branch", "-q", "-D", "a/deep/name"]);
    assert!(r.said().contains("keys, line 1"));
}

#[test]
fn a_value_in_the_remotes_messages_or_names_or_in_who_made_a_commit_stops_nothing() {
    let r = Rig::new();
    r.commit(&[(".gitignore", ".env\n"), ("apps/acme-dashboard/a", "a\n")]);
    let message = |m: &str| r.git(&["commit", "-q", "--allow-empty", "-m", m]);
    message("Start the blue-heron-service");
    r.publish();
    r.write(
        ".env",
        "ADMIN=t@example.com\nAPP=acme-dashboard\nS=blue-heron-service\nP=not-there-at-all\n",
    );
    message("more");
    r.commit(&[("apps/acme-dashboard/b", "blue-heron-service\n")]);
    message("acme-dashboard and blue-heron-service");
    assert_eq!(r.check(), Ok(None));
    message("with not-there-at-all");
    assert!(r
        .said()
        .starts_with("A value from the project's .env files is in the message of commit "));
    r.undo(1);
    // A key where a name goes is still a key.
    r.git(&[
        "-c",
        &format!("user.name={}", key("")),
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
    ]);
    assert!(r
        .said()
        .starts_with("A recognised key is in the message of commit "));
}

#[test]
fn a_message_a_files_name_and_a_merges_own_lines_are_checked() {
    let r = Rig::new();
    let c = |args: &[&str]| r.git(&[&["commit", "-q", "--allow-empty"], args].concat());
    c(&["-m", &format!("use {}", key(""))]);
    assert!(r
        .said()
        .starts_with("A recognised key is in the message of commit "));
    r.undo(1);
    r.commit(&[(&format!("a/{}.txt", key("")), "x")]);
    assert!(r
        .said()
        .starts_with("A recognised key is in a file's name in commit "));
    r.undo(1);
    let values = BTreeSet::new();
    let name = shown(&format!("a/{}.txt", key("")), &values);
    assert_eq!(name, "a file whose name has a secret in it");
    assert_eq!(shown("a/b\nc.txt", &values), "a/b c.txt");
    // The remote has the name already, and now the file gets another key.
    r.commit(&[(&format!("a/{}.txt", key("")), "x")]);
    r.publish();
    r.commit(&[(&format!("a/{}.txt", key("")), &key("Z9"))]);
    let said = r.said();
    assert!(said.contains(" is in a file whose name has a secret in it, line 1, "));
    assert!(!said.contains("A1b2"));
    r.publish();
    // What only the merge itself has.
    r.git(&["checkout", "-q", "-b", "side"]);
    r.commit(&[("side", "side")]);
    r.git(&["checkout", "-q", "main"]);
    r.commit(&[("main", "main")]);
    assert_eq!(r.check(), Ok(None));
    r.git(&["merge", "-q", "--no-commit", "side"]);
    let another = key("").replace("A1b2", "Z8y7");
    let merge = r.commit(&[("main", &format!("main\n{another}\n"))]);
    assert_eq!(
        r.said(),
        format!(
            "A recognised key is in main, line 2, in commit {}.",
            &merge[..7]
        )
    );
}

#[test]
fn values_from_env_files_are_found_wherever_the_project_keeps_them() {
    let r = Rig::new();
    r.commit(&[
        (".gitignore", ".env*\n"),
        ("README", "Set it to http://localhost:5432 first\n"),
    ]);
    r.publish();
    let body = "linetwolinetwolinetwo";
    r.write(
        ".env",
        format!(
            "# NOTE=commented-out-value\nexport A = \"quoted value here\" # why\nB=short\n\
             C=http://localhost:5432\nD=bare-value-here # why\nK=\"first-line-of-it\n{body}\n\"\n\
             W='written\\nout-on-one-line'\nE=after-the-long-one\n\
             F=\"abc\\\"defghijklmnop\"\nG=\"back\\\\slashes-in\"\n"
        ),
    );
    r.write("apps/web/.env.production", "X=from-a-folder-down\n");
    r.write("apps/other/.git", "gitdir: elsewhere\n");
    r.write("apps/other/.env", "Y=from-another-checkout\n");
    r.write("node_modules/x/.env", "Z=from-a-dependency\n");
    r.write(".env.local.example", "URL=https://your-project.example\n");
    // A Python environment often has this name, and an agent can put a pipe there.
    fs::create_dir_all(r.at("project/py/.env/bin")).unwrap();
    let pipe = r.at("project/py/.env.pipe");
    assert!(Command::new("mkfifo").arg(pipe).status().unwrap().success());
    for value in [
        "quoted value here",
        "bare-value-here",
        "first-line-of-it",
        body,
        "out-on-one-line",
        "after-the-long-one",
        "abc\"defghijklmnop",
        "abc\\\"defghijklmnop",
        "back\\slashes-in",
        "from-a-folder-down",
        "from-another-checkout",
    ] {
        r.write("conf", format!("a\nb = '{value}'\n"));
        r.git(&["add", "conf"]);
        r.git(&["commit", "-q", "-m", "conf"]);
        let found = r.check().unwrap();
        let found = found.unwrap_or_else(|| panic!("{value} went"));
        assert_eq!(found.rule, Rule::EnvValue, "{value}");
        let said = found.to_string();
        assert!(
            said.starts_with("A value from the project's .env files is in conf, line 2, "),
            "{said}"
        );
        r.git(&["reset", "-q", "--hard", "HEAD~1"]);
    }
    // Short, commented out, on the remote already, or not the project's own.
    let fine = "short commented-out-value http://localhost:5432 from-a-dependency \
                https://your-project.example\n";
    r.write("conf", fine);
    r.git(&["add", "conf"]);
    r.git(&["commit", "-q", "-m", "conf"]);
    assert_eq!(r.check(), Ok(None));
}

#[test]
fn a_key_is_found_in_files_that_arent_plain_text_and_past_what_looks_like_gits_own_lines() {
    let r = Rig::new();
    let wide: Vec<u8> = format!("\u{feff}x\n{}\n", key(""))
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    let binary = [b"\xff\xfe\x00\x01\xc3 ", key("").as_bytes(), b"\x00\xff"].concat();
    for bytes in [wide, binary] {
        r.write("b", bytes);
        r.commit(&[]);
        assert!(r.said().contains(" is in b, line "));
        r.undo(1);
    }
    // The remote has the first as it was written, and it grows.
    let wide = |s: String| -> Vec<u8> { s.encode_utf16().flat_map(u16::to_le_bytes).collect() };
    r.write("wide", wide(format!("\u{feff}{}\n", key(""))));
    r.commit(&[]);
    r.publish();
    r.write("wide", wide(format!("\u{feff}more\n{}\n", key(""))));
    r.commit(&[]);
    assert_eq!(r.check(), Ok(None));
    r.write("wide", wide(format!("\u{feff}more\n{}\n", key("Z9"))));
    r.commit(&[]);
    assert!(r.said().contains(" is in wide, line 2, "));
    r.undo(2);
    // `a` says where `z` starts, as git would, and hides its own key after that.
    r.write("z", "zzz");
    let z = r.git(&["hash-object", "z"]);
    r.commit(&[("a", &format!("\n{z} blob 3\n{}\n", key("")))]);
    assert!(r.check().unwrap().is_some());
    r.undo(1);
    r.write("z", "zzz");
    r.commit(&[("a", &format!("\n{z} blob {}\n", key("Z9")))]);
    assert!(r.said().contains(" is in a, line 2, "));
    r.undo(1);
    // More than is read at once.
    let big = "a line of it\n".repeat(700_000);
    r.commit(&[("a", &big), ("b", &format!("{big}b")), ("c", &key(""))]);
    assert!(r.said().contains(" is in c, line 1, "));
}

/// A `git` that answers `broken` by running `how`, and is the real one for the rest.
fn broken_git(r: &Rig, broken: &str, how: &str) -> Wip {
    let bin = r.at("bin");
    fs::create_dir_all(&bin).unwrap();
    let script = format!(
        "#!/bin/sh\nreal() {{ PATH={PATH} git \"$@\"; }}\nif [ \"$1\" = {broken} ]; then {how}; exit; fi\nreal \"$@\"\n"
    );
    fs::write(bin.join("git"), script).unwrap();
    fs::set_permissions(bin.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
    Rig::wip(&r.at("node"), &format!("{}:{PATH}", bin.display()))
}

#[test]
fn a_check_that_cant_be_done_whole_is_an_error_and_says_nothing_it_read() {
    let r = Rig::new();
    r.commit(&[("keys", &key("")), ("more", "more\n")]);
    for (broken, how) in [
        ("fetch", "exit 1"),
        ("rev-list", "exit 1"),
        ("rev-list", "exit 0"),
        ("rev-list", "real \"$@\" | sed '$d'"),
        ("diff-tree", "exit 0"),
        ("diff-tree", "real \"$@\" >/dev/null; echo end-of-list"),
        ("diff-tree", "real \"$@\" | head -c 60"),
        ("cat-file", "exit 0"),
        ("cat-file", "real \"$@\" | sed '$d'"),
        ("cat-file", "cat >&2; exit 1"),
    ] {
        let wip = broken_git(&r, broken, how);
        let said = r.check_with(&wip).expect_err(&format!("{broken}: {how}"));
        assert!(!said.contains("A1b2"), "{said}");
    }
    // Not knowing what the remote has is no reason to let it go.
    for how in ["exit 0", "exit 1"] {
        let wip = broken_git(&r, "grep", how);
        assert!(r.check_with(&wip).unwrap().is_some());
    }
    let wip = broken_git(&r, "grep", &format!("echo {} >&2; exit 2", key("")));
    assert!(!r.check_with(&wip).unwrap_err().contains("A1b2"));
    fs::rename(r.at("remote.git"), r.at("gone.git")).unwrap();
    assert!(r.check().unwrap_err().contains("what the remote has"));
}

#[test]
fn nothing_it_looks_for_is_in_a_commands_arguments() {
    let r = Rig::new();
    r.commit(&[("keys", &key("")), (".gitignore", ".env\n")]);
    r.publish();
    r.write(".env", "P=correct-horse-battery\n");
    r.commit(&[("keys", &format!("{} correct-horse-battery", key("")))]);
    let log = r.at("log");
    let wip = broken_git(
        &r,
        "grep",
        &format!("echo \"$@\" >> '{}'; real \"$@\"", log.display()),
    );
    assert!(r.check_with(&wip).unwrap().is_some());
    let args = fs::read_to_string(log).unwrap();
    assert!(args.contains("grep -a -F"), "{args}");
    assert!(!args.contains("A1b2") && !args.contains("horse"), "{args}");
}

/// `YOKE_CHECK_REPO=FOLDER YOKE_CHECK_COMMITS=300 cargo test ... --ignored --nocapture tried_on`
#[test]
#[ignore = "counts what is stopped in a real repository's last commits"]
fn tried_on_a_real_repository() {
    let from = std::env::var("YOKE_CHECK_REPO").unwrap();
    let last = std::env::var("YOKE_CHECK_COMMITS").unwrap();
    let r = Rig::new();
    let list = git(
        Path::new(&from),
        &["rev-list", "--first-parent", "-n", &last, "HEAD"],
    );
    let (remote, repo) = (r.at("remote.git"), r.at("node/p.git"));
    fs::write(
        remote.join("objects/info/alternates"),
        format!("{from}/objects\n"),
    )
    .unwrap();
    fs::write(
        repo.join("objects/info/alternates"),
        format!("{from}/objects\n"),
    )
    .unwrap();
    let mut stopped = 0;
    for c in list.lines() {
        git(
            &remote,
            &["update-ref", "refs/heads/a/deep/name", &format!("{c}~1")],
        );
        let going = Outgoing {
            wip: &r.wip,
            repo: &repo,
            commit: c,
            remote: &remote.to_string_lossy(),
            folders: &[],
        };
        if let Some(found) = going.check().unwrap() {
            stopped += 1;
            println!("{found}");
        }
    }
    println!("{stopped} of {} stopped", list.lines().count());
}
