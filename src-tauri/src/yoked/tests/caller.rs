//! Who the node takes an agent's start or message from on its app socket.

use super::super::caller::{self, app_of, REFUSED};
use super::*;

/// Yoke's identifier without its certificate, which a test can't sign with.
fn app_by_name(conn: &UnixStream) -> bool {
    caller::is(conn, r#"identifier "is.yoke.app""#)
}

/// What a node signed by the team ABCDE12345 asks for.
fn released(conn: &UnixStream) -> bool {
    caller::is(conn, &app_of("ABCDE12345"))
}

/// A program that sends its second argument's lines to the socket in its first and prints what comes
/// back until the answer to `r1`. Given a third, a program, it becomes that once it has sent them,
/// keeping the connection as its output. Given none at all, it does nothing for a while.
const PROGRAM: &str = r#"
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>
int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);
    if (argc < 3) { sleep(20); return 0; }
    struct sockaddr_un a = {0};
    a.sun_family = AF_UNIX;
    strncpy(a.sun_path, argv[1], sizeof a.sun_path - 1);
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    if (argc == 3) fcntl(s, F_SETFD, FD_CLOEXEC);
    if (connect(s, (struct sockaddr *)&a, sizeof a)) return 1;
    if (write(s, argv[2], strlen(argv[2])) < 0) return 1;
    if (argc > 3) { execl(argv[3], argv[3], (char *)0); return 1; }
    static char got[1 << 20];
    size_t have = 0;
    ssize_t n;
    while (!strstr(got, "\"response\":\"r1\"") && have < sizeof got - 1
           && (n = read(s, got + have, sizeof got - 1 - have)) > 0) have += n;
    fputs(got, stdout);
    return 0;
}
"#;

/// [`PROGRAM`] built in `dir` as `name`, signed ad hoc as `identifier`.
fn program(dir: &Path, name: &str, identifier: &str) -> PathBuf {
    let (src, exe) = (dir.join(format!("{name}.c")), dir.join(name));
    fs::write(&src, PROGRAM).unwrap();
    let run = |c: &mut std::process::Command| {
        let out = c.output().unwrap();
        assert!(out.status.success(), "{out:?}");
    };
    run(std::process::Command::new("cc")
        .arg("-o")
        .arg(&exe)
        .arg(&src));
    run(std::process::Command::new("codesign")
        .args(["-f", "-s", "-", "-i", identifier])
        .arg(&exe));
    exe
}

fn lines(method: &str, params: Value) -> String {
    let asked = Message::request("r1", method, params).to_line();
    format!("{}\n{asked}\n", connect_line())
}

/// What the node in `n` answers `exe` to `method`.
fn answer(exe: &Path, n: &Node, method: &str, params: Value) -> Value {
    let out = std::process::Command::new(exe)
        .arg(call::socket_path(&n.dir))
        .arg(lines(method, params))
        .env_remove(super::super::tree::AGENT_VAR)
        .output()
        .unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    text.lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|m| m["response"] == "r1")
        .unwrap_or_else(|| panic!("no answer in {text:?}"))
}

fn a_start(folder: &Path) -> Value {
    json!({"name": "a1", "project": "p1", "folder": folder, "prompt": "work", "autonomy": "intern"})
}

#[test]
fn a_released_node_refuses_an_agent_from_a_caller_yoke_didnt_sign() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node_checking(home.path(), Arc::default(), released);
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("w");
    fs::create_dir_all(&work).unwrap();
    let message = json!({"agent": "a1", "text": "hi", "autonomy": "intern"});
    // Named as the app is, with no certificate of Yoke's.
    let named = program(home.path(), "named", "is.yoke.app");
    for (method, params) in [("agent.start", a_start(&work)), ("agent.message", message)] {
        let r = answer(&named, &n, method, params.clone());
        assert_eq!((&r["ok"], &r["error"]), (&json!(false), &json!(REFUSED)));
        // What `yoked call` runs, in this test's own process, which Yoke didn't sign either.
        let asked = Message::request("r1", method, params).to_line();
        let out = call_lines(&n, &[connect_line(), asked]);
        assert_eq!(body(&out[1])["error"], REFUSED, "{out:?}");
    }
    let mut c = Client::connected(&n);
    let listed = body(&c.ask("l1", "agent.list", json!({})));
    assert_eq!(listed["agents"], json!([]), "{listed}");
    // Everything else on the socket is as it was.
    for (id, method) in [("x1", "node.status"), ("x2", "stop"), ("x3", "resume")] {
        let r = body(&c.ask(id, method, json!({})));
        assert_eq!(r["ok"], true, "{method}: {r}");
    }
    let r = body(&c.ask("x4", "agent.stop", json!({"agent": "a1"})));
    assert_ne!(r["error"], REFUSED, "{r}");
}

#[test]
fn an_agent_starts_for_the_program_named_and_signed_as_asked_and_for_no_other() {
    let home = tempfile::tempdir().unwrap();
    let n = agent_node_checking(home.path(), Arc::default(), app_by_name);
    let _end = EndAgents(n.shared.clone());
    let work = home.path().join("w");
    fs::create_dir_all(&work).unwrap();
    let other = program(home.path(), "other", "yoked");
    let r = answer(&other, &n, "agent.start", a_start(&work));
    assert_eq!(r["error"], REFUSED, "{r}");
    let app = program(home.path(), "app", "is.yoke.app");
    let r = answer(&app, &n, "agent.start", a_start(&work));
    assert_eq!(
        (&r["ok"], &r["state"]),
        (&json!(true), &json!("done")),
        "{r}"
    );
    assert!(n.shared.lock().agents.get("r1").is_some());
}

#[test]
fn a_connection_the_app_didnt_open_itself_starts_nothing() {
    let home = tempfile::tempdir().unwrap();
    let yoke = home.path().join("y");
    // Its socket, answered here, so the check runs once the caller has become the app.
    fs::create_dir_all(&yoke).unwrap();
    let l = call::listen(&yoke).unwrap();
    let app = program(home.path(), "app", "is.yoke.app");
    let other = program(home.path(), "other", "other");
    let mut ran = std::process::Command::new(&other)
        .arg(call::socket_path(&yoke))
        .arg(lines("agent.start", json!({})))
        .arg(&app)
        .spawn()
        .unwrap();
    let pid = ran.id();
    let (conn, _) = l.accept().unwrap();
    let becomes = || {
        let out = std::process::Command::new("/bin/ps")
            .args(["-o", "comm=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).trim() == app.to_string_lossy()
    };
    wait_for("the caller to become the app", &becomes);
    let taken = app_by_name(&conn);
    ran.kill().unwrap();
    ran.wait().unwrap();
    assert!(!taken);
}

#[test]
fn a_build_no_team_signed_takes_an_agent_from_any_caller() {
    let (here, _there) = UnixStream::pair().unwrap();
    assert!(caller::allowed(&here));
    assert!(!released(&here));
}

#[test]
fn a_programs_signature_is_read_from_the_kernel() {
    // The identifier, which comes as the team does: a test can sign with one, and with no team.
    const CS_OPS_IDENTITY: libc::c_uint = 11;
    let home = tempfile::tempdir().unwrap();
    let mut ran = std::process::Command::new(program(home.path(), "app", "is.yoke.app"))
        .spawn()
        .unwrap();
    let read = caller::signed_word(ran.id() as i32, CS_OPS_IDENTITY);
    ran.kill().unwrap();
    ran.wait().unwrap();
    assert_eq!(read.unwrap().as_deref(), Some("is.yoke.app"));
    // This test's own program has a signature, from the linker, and no team.
    assert_eq!(caller::own_team().unwrap(), None);
    // No process has this id. What can't be read isn't taken for no team, which lets anyone in.
    assert!(caller::signed_word(i32::MAX, 14).is_err());
}

/// The release check's own line, run by the real `codesign` on an app with the right identifier and
/// no certificate.
#[test]
fn the_release_check_asks_the_app_what_the_node_does() {
    let check = include_str!("../../../../scripts/verify-bundle.sh");
    let asked = app_of("$team").replace('"', "\\\"");
    let line = format!("codesign --verify -R=\"{asked}\" \"$app\"");
    assert!(check.contains(&format!("\n{line} || fail ")));
    let home = tempfile::tempdir().unwrap();
    let ran = std::process::Command::new("/bin/bash")
        .args(["-c", &line])
        .env("team", "ABCDE12345")
        .env("app", program(home.path(), "app", "is.yoke.app"))
        .output()
        .unwrap();
    let said = String::from_utf8_lossy(&ran.stderr);
    // 3: it is validly signed and doesn't meet the requirement. A mistake in the line gives 1 or 2.
    assert_eq!(ran.status.code(), Some(3), "{said}");
    assert!(said.contains("failed to satisfy"), "{said}");
}
