//! What agents commit on their tasks, sent to a stand-in remote, and given to the next agent.

use super::*;
use crate::yoked::backup::{backup_loop, Every};
use crate::yoked::wip::{Visibility, Wip};
use std::process::Command;

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false"])
        .args(["-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "git {args:?}: {err}");
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn commit(dir: &Path, file: &str) -> String {
    fs::write(dir.join(file), file).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-q", "-m", file]);
    git(dir, &["rev-parse", "HEAD"])
}

/// A commit made in `dir` a while ago: git's times are in seconds, and one made just now can have the
/// time of an agent's next step.
fn commit_before(dir: &Path, file: &str) {
    commit_at(dir, file, "2001-01-01T00:00:00Z");
}

fn commit_at(dir: &Path, file: &str, when: &str) {
    fs::write(dir.join(file), file).unwrap();
    git(dir, &["add", file]);
    let ident = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    let done = Command::new("git")
        .args(ident)
        .args(["-c", "commit.gpgsign=false", "commit", "-q", "-m", file])
        .env("GIT_COMMITTER_DATE", when)
        .current_dir(dir)
        .status();
    assert!(done.unwrap().success());
}

const SOON: Every = Every {
    look: Duration::from_millis(100),
    again: Duration::from_millis(400),
};
const NEVER_AGAIN: Every = Every {
    look: Duration::from_millis(100),
    again: Duration::from_secs(3600),
};

fn private(_: &Wip, _: &str) -> Visibility {
    Visibility::Private
}
fn public(_: &Wip, _: &str) -> Visibility {
    Visibility::Public
}
fn unknown(_: &Wip, _: &str) -> Visibility {
    Visibility::Unknown
}

/// A project with a remote, which the node was told of, whose tasks agents take.
fn project(seen: fn(&Wip, &str) -> Visibility, every: Every) -> Rig {
    project_of("sha1", seen, every)
}

/// A project whose repository, and remote, name their objects by `format`.
fn project_of(format: &str, seen: fn(&Wip, &str) -> Visibility, every: Every) -> Rig {
    let mut r = rig();
    let at = |n: &str| r.home.path().join(n);
    for n in ["project", "remote.git"] {
        fs::create_dir(at(n)).unwrap();
    }
    let format = format!("--object-format={format}");
    git(&at("remote.git"), &["init", "-q", "--bare", &format]);
    git(&at("project"), &["init", "-q", &format]);
    commit(&at("project"), "first");
    let remote = at("remote.git").to_string_lossy().into_owned();
    git(&at("project"), &["remote", "add", "origin", &remote]);
    opened(&mut r.n.shared.lock().backup, seen);
    let folders = json!({ &r.room: at("project") });
    let told = r.c.ask(
        "f2",
        "node.follow",
        json!({"projects": [r.room], "folders": folders}),
    );
    assert_eq!(body(&told)["ok"], true);
    let (s, q) = (r.n.shared.clone(), r.quit.clone());
    // one-shot: ends when the test sets `quit`.
    let saves = std::thread::spawn(move || backup_loop(&s, every, &q));
    r.loops.push(saves);
    let kept = r.n.dir.join(crate::yoked::backup::BACKUP_FILE);
    wait_for("the project's remote to be read", &|| {
        fs::read_to_string(&kept).is_ok_and(|t| t.contains("git_dir"))
    });
    r
}

fn opened(b: &mut crate::yoked::backup::Backup, seen: fn(&Wip, &str) -> Visibility) {
    b.open = |dir, path| {
        let mut w = Wip::open(dir, path)?;
        w.protocols = "file";
        Ok(w)
    };
    b.seen = seen;
}

impl Rig {
    fn at(&self, n: &str) -> PathBuf {
        self.home.path().join(n)
    }

    /// An agent in a worktree of the project.
    fn worker(&mut self, id: &str) -> Asker {
        let folder = self.at(id);
        let at = folder.to_string_lossy();
        git(
            &self.at("project"),
            &["worktree", "add", "-q", "--detach", &at, "main"],
        );
        self.agent(id)
    }

    fn on_remote(&self, task: &str) -> String {
        let of = "--format=%(objectname)";
        git(
            &self.at("remote.git"),
            &["for-each-ref", of, &format!("refs/heads/yoke/{task}")],
        )
    }

    fn shown(&mut self) -> Value {
        let id = ulid::Ulid::new().to_string();
        body(
            &self
                .c
                .ask(&id, "work.backup", json!({"project": self.room})),
        )
    }

    fn why(&mut self) -> String {
        self.shown()["not_saved"][0]["why"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    }

    /// What the node logged of `kind`.
    fn log_count(&self, kind: &str) -> usize {
        let all = self.n.shared.lock().events_after(0).unwrap();
        all.iter().filter(|m| body(m)["kind"] == kind).count()
    }

    fn may_go(&mut self, id: &str, allow: bool) -> Value {
        let remote = git(&self.at("project"), &["config", "remote.origin.url"]);
        let p = json!({"project": self.room, "remote": remote, "allow": allow});
        body(&self.c.ask(id, "work.public", p))
    }
}

impl Srv {
    fn sees(&mut self, r: &Rig, task: &str, commit: &str) {
        self.serve_until("the commit on the remote", &|| r.on_remote(task) == commit);
    }

    /// `commit` goes on top of `before`, which stays on the branch.
    fn sees_joined(&mut self, r: &Rig, task: &str, before: &str, commit: &str) {
        let of = |what: &str| {
            let at = r.at("remote.git");
            let out = Command::new("git")
                .args(["rev-parse", what])
                .current_dir(at)
                .output();
            String::from_utf8(out.unwrap().stdout)
                .unwrap()
                .trim()
                .to_string()
        };
        let on = |rest: &str| of(&format!("yoke/{task}{rest}"));
        self.serve_until("the newer commits on top", &|| on("^2") == commit);
        assert_eq!(on("^1"), before);
        assert_eq!(on("^{tree}"), of(&format!("{commit}^{{tree}}")));
    }

    fn sees_why(&mut self, r: &mut Rig, has: &str) {
        let until = Instant::now() + HANG;
        loop {
            let why = r.why();
            if why.contains(has) {
                return;
            }
            assert!(Instant::now() < until, "why is {why:?}, not {has:?}");
            self.next();
        }
    }
}

/// `a` holding `task` at `fence`: what it was told.
fn takes(s: &mut Srv, a: &mut Asker, task: &str, fence: u64) -> Value {
    a.ask("take_task", json!({"task": task}));
    s.give(fence);
    let said = s.hears(a);
    assert_eq!(said["ok"], true, "{said}");
    said
}

#[test]
fn each_commit_goes_to_the_tasks_branch_and_nothing_uncommitted_or_from_before_does() {
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    let said = takes(&mut s, &mut a, "t-1", 1);
    assert!(said.get("earlier_work").is_none(), "{said}");
    fs::write(a.folder.join("untracked"), "x").unwrap();
    // Many looks later, what it began with hasn't made a branch.
    for _ in 0..12 {
        s.next();
    }
    assert_eq!(r.on_remote("t-1"), "");
    let c = commit(&a.folder, "one");
    s.sees(&r, "t-1", &c);
    let c = commit(&a.folder, "two");
    s.sees(&r, "t-1", &c);
    let names = ["ls-tree", "--name-only", "yoke/t-1"];
    assert_eq!(git(&r.at("remote.git"), &names), "first\none\ntwo");
    assert_eq!(git(&r.at("remote.git"), &["branch", "--list"]), "yoke/t-1");
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn a_push_that_failed_says_so_through_a_restart_and_is_tried_again_until_it_goes() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    let c = commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    assert_eq!(r.shown()["saved"], json!(null), "nothing got there");
    let again = Server::open(r.home.path(), None).unwrap();
    let kept = crate::yoked::backup::shown(&again, &r.room);
    assert!(kept["not_saved"][0]["why"].is_string(), "{kept}");
    // With no new commit.
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    s.sees(&r, "t-1", &c);
    let done = |r: &mut Rig| r.shown()["not_saved"] == json!([]);
    let until = Instant::now() + HANG;
    while !done(&mut r) {
        assert!(Instant::now() < until);
        s.next();
    }
}

#[test]
fn a_public_remote_is_asked_about_once_and_nothing_goes_before_a_confirmed_yes() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    let remote = r.at("remote.git").to_string_lossy().into_owned();
    assert_eq!(r.shown()["ask"], json!(remote));
    let wrong = json!({"project": r.room, "remote": "https://h/other", "allow": true});
    assert_eq!(body(&r.c.ask("w1", "work.public", wrong))["ok"], false);
    r.n.confirm.answer(false);
    let asked = r.n.confirm.asked();
    assert_eq!(r.may_go("w2", true)["ok"], false);
    assert_eq!(r.n.confirm.asked(), asked + 1);
    r.n.confirm.answer(true);

    // A no needs no confirm, and isn't asked about again.
    assert_eq!(r.may_go("w3", false)["ok"], true);
    assert_eq!(r.n.confirm.asked(), asked + 1);
    let c = commit(&a.folder, "two");
    s.sees_why(&mut r, "You chose not to");
    for _ in 0..12 {
        s.next();
    }
    assert_eq!(
        (r.on_remote("t-1"), r.log_count("work.ask_public")),
        (String::new(), 1)
    );
    assert_eq!(
        (&r.shown()["ask"], &r.shown()["refused"]),
        (&Value::Null, &json!(remote))
    );

    assert_eq!(r.may_go("w4", true)["ok"], true);
    s.sees(&r, "t-1", &c);
    assert_eq!(r.shown()["public"], json!(remote));
    // Taken back, nothing more goes.
    assert_eq!(r.may_go("w5", false)["ok"], true);
    commit(&a.folder, "three");
    s.sees_why(&mut r, "You chose not to");
    assert_eq!(r.on_remote("t-1"), c);
}

#[test]
fn a_remote_that_changed_is_asked_about_even_when_it_is_private() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let c = commit(&a.folder, "one");
    s.sees(&r, "t-1", &c);
    fs::create_dir(r.at("other.git")).unwrap();
    git(&r.at("other.git"), &["init", "-q", "--bare"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    let c = commit(&a.folder, "two");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["ask"], json!(other));
    assert_eq!(git(&r.at("other.git"), &["for-each-ref"]), "");
    assert_ne!(r.on_remote("t-1"), c);
    assert_eq!(r.may_go("w1", true)["ok"], true);
    let there = || {
        git(
            &r.at("other.git"),
            &["for-each-ref", "--format=%(objectname)"],
        ) == c
    };
    s.serve_until("the commit on the new remote", &there);
}

#[test]
fn a_remote_that_cant_be_reached_is_a_failure_and_no_question() {
    let mut r = project(unknown, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    commit(&a.folder, "one");
    s.sees_why(&mut r, "couldn't be reached");
    assert_eq!(r.log_count("work.ask_public"), 0);
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    s.sees_why(&mut r, "haven't said yet");
}

#[test]
fn the_next_agent_starts_from_the_branch_and_its_work_goes_on_top() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let c = commit(&a.folder, "one");
    s.sees(&r, "t-1", &c);

    // From here on as on another Mac: a clone that has no commit of the first agent's.
    let mut b = r.worker("b1");
    let remote = r.at("remote.git").to_string_lossy().into_owned();
    fs::remove_file(b.folder.join(".git")).ok();
    git(&b.folder, &["init", "-q"]);
    let main = r.at("project").to_string_lossy().into_owned();
    git(&b.folder, &["fetch", "-q", &main, "main"]);
    git(&b.folder, &["checkout", "-q", "-f", "FETCH_HEAD"]);
    let said = takes(&mut s, &mut b, "t-1", 2);
    let earlier = &said["earlier_work"];
    assert_eq!(
        (&earlier["commit"], &earlier["branch"]),
        (&json!(c), &json!("yoke/t-1"))
    );
    let (bundle, of) = (earlier["bundle"].as_str().unwrap(), earlier["ref"].as_str());
    let has = Command::new("git")
        .args(["cat-file", "-e", &c])
        .current_dir(&b.folder)
        .output()
        .unwrap();
    assert!(!has.status.success(), "it had the commit already");
    git(&b.folder, &["fetch", "-q", bundle, of.unwrap()]);
    git(&b.folder, &["checkout", "-q", "--detach", "FETCH_HEAD"]);
    assert_eq!(git(&b.folder, &["rev-parse", "HEAD"]), c);
    assert!(b.folder.join("one").exists() && !remote.is_empty());
    // Asked again, it hears the same.
    b.ask("take_task", json!({"task": "t-1"}));
    assert_eq!(s.hears(&b)["earlier_work"], *earlier);
}

#[test]
fn work_on_the_earlier_work_goes_on_top_of_it_and_so_does_work_that_ignores_it() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    let (mut b, mut d) = (r.worker("b1"), r.worker("d1"));
    assert_eq!(
        takes(&mut s, &mut b, "t-1", 2)["earlier_work"]["commit"],
        one
    );
    let over = commit(&b.folder, "over");
    s.sees_joined(&r, "t-1", &one, &over);
    let tip = r.on_remote("t-1");
    git(&b.folder, &["checkout", "-q", "--detach", &one]);
    let two = commit(&b.folder, "two");
    s.sees_joined(&r, "t-1", &tip, &two);
    let two = r.on_remote("t-1");
    // One whose checkout has it all is told so, with nothing to fetch.
    git(
        &d.folder,
        &["fetch", "-q", &r.at("remote.git").to_string_lossy(), &two],
    );
    git(&d.folder, &["checkout", "-q", "--detach", &two]);
    let said = takes(&mut s, &mut d, "t-1", 3);
    assert_eq!(said["earlier_work"]["commit"], json!(two));
    assert!(said["earlier_work"].get("bundle").is_none(), "{said}");
}

#[test]
fn an_agent_hears_when_the_branch_couldnt_be_read() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    let mut s = r.server(LEASE, json!([]));
    let said = takes(&mut s, &mut a, "t-1", 1);
    let note = said["earlier_work"]["note"].as_str().unwrap();
    assert!(note.contains("couldn't be read"), "{note}");
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    a.ask("take_task", json!({"task": "t-1"}));
    assert!(s.hears(&a).get("earlier_work").is_none());
}

#[test]
fn a_commit_made_just_before_the_finish_goes_first() {
    // No look comes by itself.
    let slow = Every {
        look: Duration::from_secs(3600),
        ..NEVER_AGAIN
    };
    let mut r = project(private, slow);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let c = commit(&a.folder, "one");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    assert_eq!(r.on_remote("t-1"), c);
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
}

#[test]
fn an_agent_that_ended_by_itself_has_its_last_commit_sent() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    let c = commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    for pid in [a.root, a.child] {
        // SAFETY: signals a process this test started.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    s.sees_end(&a);
    s.serve_until("the end of its work", &|| r.log_count("work.ended") == 1);
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    s.sees(&r, "t-1", &c);
}

#[test]
fn nothing_goes_while_stopped_or_once_the_task_is_another_macs() {
    let mut r = project(private, SOON);
    let (mut a, mut b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    commit(&a.folder, "late");
    s.sees_why(&mut r, "It is tried again");
    s.send(json!({"type": "leases", "project": r.room, "lost": [],
                  "stops": [{"task": "t-1", "fence": 1}]}));
    s.sees_end(&a);
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    // It isn't tried again, and doesn't say it will be.
    s.sees_why(&mut r, "hold on the task ended");
    assert_eq!(r.on_remote("t-1"), "");

    takes(&mut s, &mut b, "t-2", 1);
    r.n.shared
        .lock()
        .handle("s1", "stop", &Default::default())
        .unwrap();
    let c = commit(&b.folder, "stopped");
    std::thread::sleep(SOON.again * 2);
    assert_eq!(r.on_remote("t-2"), "");
    r.n.shared
        .lock()
        .handle("s2", "resume", &Default::default())
        .unwrap();
    // Stop closed the connection.
    let mut s = r.server(LEASE, json!([]));
    s.sees(&r, "t-2", &c);
}

#[test]
fn two_agents_in_one_checkout_send_neither_ones_commits() {
    let mut r = project(private, SOON);
    let (mut a, b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    // The second one has no task, and still commits there.
    takes(&mut s, &mut a, "t-1", 1);
    // The second one's folder is now the first one's, by another name.
    fs::rename(&b.folder, r.at("aside")).unwrap();
    std::os::unix::fs::symlink(&a.folder, &b.folder).unwrap();
    commit(&a.folder, "whose");
    s.sees_why(&mut r, "Another agent works in the same folder");
    for _ in 0..12 {
        s.next();
    }
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn a_no_holds_though_the_remote_turns_private_and_an_unanswered_question_goes_away() {
    for no in [true, false] {
        let mut r = project(public, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        let c = commit(&a.folder, "one");
        s.sees_why(&mut r, "haven't said yet");
        if no {
            assert_eq!(r.may_go("w1", false)["ok"], true);
        }
        r.n.shared.lock().backup.seen = private;
        if no {
            commit(&a.folder, "two");
            s.sees_why(&mut r, "You chose not to");
            for _ in 0..12 {
                s.next();
            }
            assert_eq!(r.on_remote("t-1"), "");
        } else {
            s.sees(&r, "t-1", &c);
            wait_for("the question to go", &|| {
                let s = r.n.shared.lock();
                crate::yoked::backup::shown(&s, &r.room)["ask"].is_null()
            });
        }
    }
}

#[test]
fn a_remote_an_agent_set_before_its_first_take_is_asked_about() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    fs::create_dir(r.at("other.git")).unwrap();
    git(&r.at("other.git"), &["init", "-q", "--bare"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["ask"], json!(other));
    assert_eq!(git(&r.at("other.git"), &["for-each-ref"]), "");
}

#[test]
fn a_project_whose_agents_were_there_before_the_node_read_its_remote_is_asked_about() {
    let mut r = project(private, SOON);
    let remote = r.at("remote.git").to_string_lossy().into_owned();
    let moved = r.at("moved").to_string_lossy().into_owned();
    git(&r.at("project"), &["clone", "-q", ".", &moved]);
    git(&r.at("moved"), &["remote", "set-url", "origin", &remote]);
    let folder = r.at("a1").to_string_lossy().into_owned();
    git(
        &r.at("moved"),
        &["worktree", "add", "-q", "--detach", &folder, "main"],
    );
    let mut a = r.agent("a1");
    let told = json!({"projects": [r.room], "folders": {&r.room: moved}});
    assert_eq!(body(&r.c.ask("f3", "node.follow", told))["ok"], true);
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["ask"], json!(remote));
}

#[test]
fn a_project_whose_repository_another_projects_agent_was_in_is_asked_about() {
    let mut r = project(private, SOON);
    let remote = r.at("remote.git").to_string_lossy().into_owned();
    let moved = r.at("moved").to_string_lossy().into_owned();
    git(&r.at("project"), &["clone", "-q", ".", &moved]);
    git(&r.at("moved"), &["remote", "set-url", "origin", &remote]);
    let worktree = |r: &Rig, id: &str| {
        let folder = r.at(id).to_string_lossy().into_owned();
        let add = ["worktree", "add", "-q", "--detach", &folder, "main"];
        git(&r.at("moved"), &add);
    };
    worktree(&r, "b1");
    let _other = asker(&mut r.c, r.home.path(), "another", "b1");
    let told = json!({"projects": [r.room], "folders": {&r.room: moved}});
    assert_eq!(body(&r.c.ask("f3", "node.follow", told))["ok"], true);
    let kept = r.n.dir.join(crate::yoked::backup::BACKUP_FILE);
    wait_for("the project's remote to be read where it is now", &|| {
        let git_dir = r.at("moved/.git");
        fs::read_to_string(&kept).is_ok_and(|t| t.contains(&*git_dir.to_string_lossy()))
    });
    // None of the project's own was there before that.
    worktree(&r, "a1");
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["ask"], json!(remote));
}

#[test]
fn a_read_of_the_project_ended_by_a_stop_doesnt_say_it_is_no_repository() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    only_the_finish_looks(&r);
    // Stop comes as the project is read.
    let reading = r.at("reading");
    static SLOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SLOW.set(slow_to_read(&r)).unwrap();
    r.n.shared.lock().backup.open = |dir, _| {
        let mut w = Wip::open(dir, SLOW.get().unwrap())?;
        w.protocols = "file";
        Ok(w)
    };
    commit(&a.folder, "one");
    r.n.shared.lock().backup.told("a1");
    s.serve_until("the project to be read", &|| reading.exists());
    let stop = r.c.ask("x1", "stop", json!({"agents_only": true}));
    assert_eq!(body(&stop)["ok"], true, "{stop:?}");
    wait_for("why it didn't go", &|| {
        let s = r.n.shared.lock();
        let shown = crate::yoked::backup::shown(&s, &r.room);
        shown["not_saved"][0]["why"].is_string()
    });
    let why = r.why();
    assert!(why.contains("Everything was stopped"), "{why}");
}

#[test]
fn a_no_to_one_remote_stands_through_a_question_about_another() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("w1", false)["ok"], true);
    s.sees_why(&mut r, "You chose not to");
    let first = r.at("remote.git").to_string_lossy().into_owned();
    fs::create_dir(r.at("other.git")).unwrap();
    git(&r.at("other.git"), &["init", "-q", "--bare"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    r.n.shared.lock().backup.seen = private;
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    commit(&a.folder, "two");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["ask"], json!(other));
    // The app shows the answer for where work goes now, not the older no.
    assert_eq!(r.may_go("w2", true)["ok"], true);
    let there = || git(&r.at("other.git"), &["for-each-ref"]).contains("yoke/t-1");
    s.serve_until("the commit on the other remote", &there);
    let shown = r.shown();
    assert_eq!(
        (&shown["public"], &shown["refused"]),
        (&json!(other), &Value::Null)
    );
    git(&a.folder, &["remote", "set-url", "origin", &first]);
    commit(&a.folder, "three");
    s.sees_why(&mut r, "You chose not to");
    for _ in 0..12 {
        s.next();
    }
    assert_eq!(r.on_remote("t-1"), "");
    let shown = r.shown();
    assert_eq!(
        (&shown["public"], &shown["refused"]),
        (&Value::Null, &json!(first))
    );
}

#[test]
fn a_finish_that_couldnt_have_its_last_commit_looked_at_says_so() {
    // Only the finish looks.
    let slow = Every {
        look: Duration::from_secs(3600),
        ..NEVER_AGAIN
    };
    let mut r = project(private, slow);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    {
        // As while an earlier push is still under way.
        let mut n = r.n.shared.lock();
        let id = n.work.at_work().remove(0).id;
        n.backup.call = Duration::from_millis(200);
        n.backup.hold(&id);
    }
    commit(&a.folder, "one");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    let why = r.why();
    assert!(why.contains("didn't go through"), "{why}");
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
}

#[test]
fn an_agent_in_a_subfolder_shares_the_checkout_and_one_in_a_worktree_inside_it_doesnt() {
    let mut r = project(private, SOON);
    let (mut a, b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(&b.folder, r.at("aside")).unwrap();
    let sub = a.folder.join("sub");
    fs::create_dir(&sub).unwrap();
    std::os::unix::fs::symlink(&sub, &b.folder).unwrap();
    commit(&a.folder, "whose");
    s.sees_why(&mut r, "Another agent works in the same folder");
    assert_eq!(r.on_remote("t-1"), "");
    let inner = a.folder.join("inner");
    let at = inner.to_string_lossy();
    git(
        &r.at("project"),
        &["worktree", "add", "-q", "--detach", &at, "main"],
    );
    fs::remove_file(&b.folder).unwrap();
    std::os::unix::fs::symlink(&inner, &b.folder).unwrap();
    let c = git(&a.folder, &["rev-parse", "HEAD"]);
    s.sees(&r, "t-1", &c);
}

#[test]
fn a_finish_that_ran_out_of_time_doesnt_say_the_project_is_no_repository() {
    static SLOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    // Only the finish looks.
    let slow = Every {
        look: Duration::from_secs(3600),
        ..NEVER_AGAIN
    };
    let mut r = project(private, slow);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    SLOW.set(slow_to_read(&r)).unwrap();
    {
        let mut n = r.n.shared.lock();
        n.backup.call = Duration::from_millis(500);
        n.backup.open = |dir, _| {
            let mut w = Wip::open(dir, SLOW.get().unwrap())?;
            w.protocols = "file";
            Ok(w)
        };
    }
    commit(&a.folder, "one");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    let why = r.why();
    assert!(why.contains("didn't go through"), "{why}");
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
}

/// From here on only a finish looks at what `a1` commits: a look under way is over once this returns.
fn only_the_finish_looks(r: &Rig) {
    r.n.shared.lock().backup.telling("a1");
    wait_for("the look under way to end", &|| {
        !r.n.shared.lock().backup.looking()
    });
}

/// A path whose git never says where a project's repository is, and notes in `reading` that it was
/// asked.
fn slow_to_read(r: &Rig) -> String {
    use std::os::unix::fs::PermissionsExt;
    let slow = r.at("slow");
    fs::create_dir(&slow).unwrap();
    let real = Command::new("which").arg("git").output().unwrap().stdout;
    let script = format!(
        "#!/bin/sh\ncase \"$*\" in *git-common-dir*) touch '{}'; exec sleep 60;; esac\nexec '{}' \"$@\"\n",
        r.at("reading").display(),
        String::from_utf8(real).unwrap().trim()
    );
    fs::write(slow.join("git"), script).unwrap();
    fs::set_permissions(slow.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
    format!("{}:/usr/bin:/bin", slow.display())
}

/// Holds each look at who can read a remote while `HELD` is true, noting that one came.
static HELD: AtomicBool = AtomicBool::new(false);
static CAME: AtomicBool = AtomicBool::new(false);
/// One test at a time holds them.
static HOLDS: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn held_until_let_go(seen: Visibility) -> Visibility {
    CAME.store(true, Ordering::SeqCst);
    let until = Instant::now() + HANG;
    while HELD.load(Ordering::SeqCst) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(5));
    }
    seen
}

#[test]
fn an_answer_given_while_a_push_is_looked_at_isnt_asked_for_again() {
    let _one = HOLDS.lock().unwrap_or_else(|e| e.into_inner());
    for allow in [false, true] {
        let mut r = project(public, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        commit(&a.folder, "one");
        s.sees_why(&mut r, "haven't said yet");
        HELD.store(true, Ordering::SeqCst);
        CAME.store(false, Ordering::SeqCst);
        r.n.shared.lock().backup.seen = |_, _| held_until_let_go(Visibility::Public);
        let c = commit(&a.folder, "two");
        s.serve_until("a look", &|| CAME.load(Ordering::SeqCst));
        assert_eq!(r.may_go("w1", allow)["ok"], true);
        HELD.store(false, Ordering::SeqCst);
        if allow {
            s.sees(&r, "t-1", &c);
        } else {
            s.sees_why(&mut r, "You chose not to");
        }
        let shown = r.shown();
        assert_eq!(
            (&shown["ask"], r.log_count("work.ask_public")),
            (&Value::Null, 1)
        );
        assert_eq!(shown["refused"].is_null(), allow);
    }
}

#[test]
fn an_earlier_push_that_lands_late_doesnt_hide_a_last_commit_that_didnt_go() {
    let _one = HOLDS.lock().unwrap_or_else(|e| e.into_inner());
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    HELD.store(true, Ordering::SeqCst);
    CAME.store(false, Ordering::SeqCst);
    {
        let mut n = r.n.shared.lock();
        n.backup.call = Duration::from_millis(200);
        n.backup.seen = |_, _| held_until_let_go(Visibility::Private);
    }
    let one = commit(&a.folder, "one");
    // The push reads the checkout before it asks who can read the remote.
    s.serve_until("a look", &|| CAME.load(Ordering::SeqCst));
    commit(&a.folder, "two");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    // The remote takes nothing after the first push.
    let hook = r.at("remote.git/hooks/update");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, format!("#!/bin/sh\n[ \"$3\" = {one} ]\n")).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    HELD.store(false, Ordering::SeqCst);
    wait_for("the earlier push", &|| r.log_count("work.saved") == 1);
    assert!(!r.why().is_empty(), "the last commit didn't go");
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
    assert_eq!(r.on_remote("t-1"), one);
    assert!(!r.why().is_empty(), "still so once finished");
}

#[test]
fn a_yes_given_during_the_last_look_lets_that_last_commit_go() {
    let _one = HOLDS.lock().unwrap_or_else(|e| e.into_inner());
    // Only the finish looks.
    let slow = Every {
        look: Duration::from_secs(3600),
        ..NEVER_AGAIN
    };
    let mut r = project(public, slow);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    HELD.store(true, Ordering::SeqCst);
    CAME.store(false, Ordering::SeqCst);
    let remote = r.at("remote.git").to_string_lossy().into_owned();
    {
        // Another task's work was asked about.
        let mut n = r.n.shared.lock();
        n.backup.goes_to(&r.room, &remote);
        n.backup.ask(&r.room, &remote);
        n.backup.seen = |_, _| held_until_let_go(Visibility::Public);
    }
    let c = commit(&a.folder, "one");
    a.ask("finish_task", json!({"task": "t-1"}));
    s.serve_until("the last look", &|| CAME.load(Ordering::SeqCst));
    assert_eq!(r.may_go("w1", true)["ok"], true);
    HELD.store(false, Ordering::SeqCst);
    let finish = s.until("finish");
    assert_eq!(r.on_remote("t-1"), c);
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
}

/// Until nothing is said to be unsaved.
fn comes_to_nothing_unsaved(s: &mut Srv, r: &mut Rig) {
    let until = Instant::now() + HANG;
    while r.shown()["not_saved"] != json!([]) {
        assert!(Instant::now() < until, "{}", r.shown());
        s.next();
    }
}

/// A few looks later.
fn looks(s: &mut Srv) {
    for _ in 0..25 {
        s.next();
    }
}

fn finishes(s: &mut Srv, a: &mut Asker, task: &str) {
    a.ask("finish_task", json!({"task": task}));
    let finish = s.until("finish");
    s.answer(&finish, 200, json!({"task": task}));
    assert_eq!(s.hears(a)["ok"], true);
}

#[test]
fn going_back_to_an_older_commit_leaves_the_saved_work_on_the_branch() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    let two = commit(&a.folder, "two");
    s.sees(&r, "t-1", &two);
    for back in ["main", one.as_str()] {
        git(&a.folder, &["checkout", "-q", "--detach", back]);
        looks(&mut s);
        assert_eq!(r.on_remote("t-1"), two, "at {back}");
        assert_eq!(r.shown()["not_saved"], json!([]));
    }
}

#[test]
fn a_rebase_that_isnt_done_yet_never_replaces_the_saved_work() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    let two = commit(&a.folder, "two");
    s.sees(&r, "t-1", &two);
    commit_before(&r.at("project"), "newer");
    let stop = ["rebase", "-q", "--exec", "false", "main"];
    let out = Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false"])
        .args(stop)
        .current_dir(&a.folder)
        .output()
        .unwrap();
    assert!(!out.status.success(), "it stops after its first commit");
    s.sees_why(&mut r, "in the middle of");
    assert_eq!(r.on_remote("t-1"), two);
    git(&a.folder, &["rebase", "--abort"]);
    git(&a.folder, &["rebase", "-q", "main"]);
    let done = git(&a.folder, &["rev-parse", "HEAD"]);
    s.sees_joined(&r, "t-1", &two, &done);
}

#[test]
fn work_on_a_second_branch_goes_on_top_of_what_the_first_saved() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    git(&a.folder, &["checkout", "-q", "-b", "first-part"]);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    git(&a.folder, &["checkout", "-q", "-b", "second-part", "main"]);
    let other = commit(&a.folder, "other");
    s.sees_joined(&r, "t-1", &one, &other);
    // And the next commit on top of that, with nothing said to be unsaved.
    let tip = r.on_remote("t-1");
    let more = commit(&a.folder, "more");
    s.sees_joined(&r, "t-1", &tip, &more);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn an_agent_that_starts_over_never_replaces_the_earlier_ones_work() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    // The same remote by another name, so the branch isn't read for the next agent.
    let alias = r.at("same.git");
    std::os::unix::fs::symlink(r.at("remote.git"), &alias).unwrap();
    let alias = alias.to_string_lossy().into_owned();
    git(&r.at("project"), &["remote", "set-url", "origin", &alias]);
    let mut b = r.worker("b1");
    let said = takes(&mut s, &mut b, "t-1", 2);
    assert!(said["earlier_work"]["note"].is_string(), "{said}");
    // The first one's work did go, so nothing says it didn't.
    comes_to_nothing_unsaved(&mut s, &mut r);
    commit(&b.folder, "over");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("w1", true)["ok"], true);
    s.sees_why(&mut r, "never overwritten");
    assert_eq!(r.on_remote("t-1"), one);
}

#[test]
fn what_an_agent_finished_with_before_an_answer_is_said_not_to_be_saved() {
    let mut r = project(public, SOON);
    let (mut a, mut b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    finishes(&mut s, &mut a, "t-1");
    s.sees_why(&mut r, "The agent finished before");
    // The question stands for the work to come.
    assert!(r.shown()["ask"].is_string());

    // What the owner chose not to save is no news to them once its agent is done.
    assert_eq!(r.may_go("w0", false)["ok"], true);
    takes(&mut s, &mut b, "t-2", 2);
    commit(&b.folder, "two");
    let rows = |r: &mut Rig| r.shown()["not_saved"].as_array().unwrap().len();
    let until = Instant::now() + HANG;
    while rows(&mut r) != 2 {
        assert!(Instant::now() < until);
        s.next();
    }
    finishes(&mut s, &mut b, "t-2");
    while rows(&mut r) != 1 {
        assert!(Instant::now() < until);
        s.next();
    }
}

#[test]
fn a_last_commit_that_couldnt_be_read_is_shown() {
    let slow = Every {
        look: Duration::from_secs(3600),
        ..NEVER_AGAIN
    };
    let mut r = project(private, slow);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    // A format git doesn't know.
    git(&a.folder, &["config", "core.repositoryformatversion", "9"]);
    finishes(&mut s, &mut a, "t-1");
    assert_eq!(r.on_remote("t-1"), "");
    assert!(r.why().contains("couldn't be read"), "{}", r.shown());
}

#[test]
fn a_no_to_one_remote_keeps_the_yes_to_another() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let c = commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("w1", true)["ok"], true);
    s.sees(&r, "t-1", &c);
    wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
    let first = r.at("remote.git").to_string_lossy().into_owned();
    fs::create_dir(r.at("other.git")).unwrap();
    git(&r.at("other.git"), &["init", "-q", "--bare"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    commit(&a.folder, "two");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("w2", false)["ok"], true);
    git(&a.folder, &["remote", "set-url", "origin", &first]);
    let c = commit(&a.folder, "three");
    s.sees(&r, "t-1", &c);
}

#[test]
fn saved_work_is_asked_about_again_when_the_remote_changes_with_no_new_commit() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let c = commit(&a.folder, "one");
    s.sees(&r, "t-1", &c);
    fs::create_dir(r.at("other.git")).unwrap();
    git(&r.at("other.git"), &["init", "-q", "--bare"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["ask"], json!(other));
    // It stays said, and is logged once.
    for _ in 0..25 {
        s.next();
        assert!(r.why().contains("haven't said yet"), "{}", r.shown());
    }
    assert_eq!(r.log_count("work.not_saved"), 1);
}

#[test]
fn work_saved_before_the_remote_changed_isnt_said_to_be_lost_when_the_new_one_fails() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let c = commit(&a.folder, "one");
    s.sees(&r, "t-1", &c);
    let nowhere = r.at("nowhere.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &nowhere]);
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["saved"], json!(null), "nothing got there");
    finishes(&mut s, &mut a, "t-1");
    comes_to_nothing_unsaved(&mut s, &mut r);
}

#[test]
fn a_project_without_its_whole_history_says_its_work_cant_be_saved() {
    let mut r = project(private, SOON);
    commit_before(&r.at("project"), "second");
    let mut a = r.worker("a1");
    // As in a clone made with --depth 1.
    let tip = git(&r.at("project"), &["rev-parse", "main"]);
    fs::write(r.at("project/.git/shallow"), format!("{tip}\n")).unwrap();
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "whole history");
}

#[test]
fn a_project_that_uses_another_repositorys_objects_says_its_work_cant_be_saved() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    // As in a clone made with --shared.
    git(r.home.path(), &["clone", "-q", "--bare", "project", "lent"]);
    let lent = r.at("lent/objects");
    let from = r.at("project/.git/objects/info/alternates");
    fs::write(from, format!("{}\n", lent.display())).unwrap();
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "--reference or --shared");
    assert!(!r.why().contains("tried again"), "{}", r.why());
}

/// Give the node a git that loses what it says of a setting while the file this answers is there.
fn loses_settings(r: &Rig) -> PathBuf {
    let bin = r.n.dir.join("bin");
    fs::create_dir(&bin).unwrap();
    let path = std::env::var("PATH").unwrap();
    let script = format!(
        "#!/bin/sh\n[ \"$1\" = config ] && [ -e \"$0.lost\" ] && exit 0\nPATH='{path}' exec git \"$@\"\n"
    );
    fs::write(bin.join("git"), script).unwrap();
    let may_run = std::os::unix::fs::PermissionsExt::from_mode(0o755);
    fs::set_permissions(bin.join("git"), may_run).unwrap();
    r.n.shared.lock().backup.open = |dir, path| {
        let mut w = Wip::open(dir, &format!("{}:{path}", dir.join("bin").display()))?;
        w.protocols = "file";
        Ok(w)
    };
    bin.join("git.lost")
}

#[test]
fn a_remote_that_couldnt_be_read_once_holds_nothing_up() {
    let mut r = project(private, NEVER_AGAIN);
    let lost = loses_settings(&r);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    let remote = r.at("remote.git").to_string_lossy().into_owned();
    fs::write(&lost, "").unwrap();
    let two = commit(&a.folder, "two");
    s.sees_why(&mut r, "couldn't be read. It is looked for again");
    assert_eq!(r.shown()["saved"], json!(remote), "it still goes there");
    fs::remove_file(&lost).unwrap();
    s.sees(&r, "t-1", &two);
    comes_to_nothing_unsaved(&mut s, &mut r);
}

#[test]
fn a_finish_while_the_remote_cant_be_read_promises_no_other_try() {
    let mut r = project(private, SOON);
    let lost = loses_settings(&r);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::write(&lost, "").unwrap();
    commit(&a.folder, "one");
    s.sees_why(&mut r, "couldn't be read. It is looked for again");
    finishes(&mut s, &mut a, "t-1");
    s.sees_why(&mut r, "it isn't tried again");
}

#[test]
fn a_project_that_uses_sha_256_says_its_work_cant_be_saved() {
    let mut r = project_of("sha256", private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    assert_eq!(commit(&a.folder, "one").len(), 64);
    s.sees_why(&mut r, "uses SHA-256");
}

#[test]
fn an_agent_that_rewrites_all_it_started_from_takes_nothing_off_the_branch() {
    let mut r = project(private, SOON);
    let (mut a, mut b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    takes(&mut s, &mut b, "t-1", 2);
    git(&b.folder, &["checkout", "-q", "--detach", &one]);
    let two = commit(&b.folder, "two");
    s.sees(&r, "t-1", &two);
    git(&b.folder, &["reset", "-q", "--soft", "main"]);
    git(&b.folder, &["commit", "-q", "-m", "squashed"]);
    let squashed = git(&b.folder, &["rev-parse", "HEAD"]);
    s.sees_joined(&r, "t-1", &two, &squashed);
    // Then starts over.
    let tip = r.on_remote("t-1");
    git(&b.folder, &["checkout", "-q", "--detach", "main"]);
    let over = commit(&b.folder, "over");
    s.sees_joined(&r, "t-1", &tip, &over);
}

#[test]
fn a_newer_commit_that_never_went_is_shown_after_an_earlier_one_did() {
    let mut r = project(private, SOON);
    let (mut a, b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    // The second one's folder is now the first one's, by another name.
    fs::rename(&b.folder, r.at("aside")).unwrap();
    std::os::unix::fs::symlink(&a.folder, &b.folder).unwrap();
    commit(&a.folder, "two");
    s.sees_why(&mut r, "Another agent works in the same folder");
    finishes(&mut s, &mut a, "t-1");
    looks(&mut s);
    assert!(r.why().contains("Another agent"), "{}", r.shown());
}

#[test]
fn a_bisect_with_nothing_committed_saves_and_says_nothing() {
    let mut r = project(private, SOON);
    commit_before(&r.at("project"), "second");
    commit_before(&r.at("project"), "third");
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    git(&a.folder, &["bisect", "start", "HEAD", "HEAD~2"]);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
    git(&a.folder, &["bisect", "reset"]);
    finishes(&mut s, &mut a, "t-1");
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn a_folder_that_reads_again_is_no_longer_said_not_to() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let (dot, aside) = (a.folder.join(".git"), a.folder.join("aside"));
    fs::rename(&dot, &aside).unwrap();
    s.sees_why(&mut r, "couldn't be read");
    fs::rename(&aside, &dot).unwrap();
    comes_to_nothing_unsaved(&mut s, &mut r);
    // The same once something was saved.
    let c = commit(&a.folder, "one");
    s.sees(&r, "t-1", &c);
    fs::rename(&dot, &aside).unwrap();
    s.sees_why(&mut r, "couldn't be read");
    fs::rename(&aside, &dot).unwrap();
    comes_to_nothing_unsaved(&mut s, &mut r);
}

/// The server ends `a`'s hold on `task`.
fn lost(r: &Rig, s: &mut Srv, a: &Asker, task: &str, fence: u64) {
    let stops = json!([{"task": task, "fence": fence}]);
    s.send(json!({"type": "leases", "project": r.room, "lost": [], "stops": stops}));
    s.sees_end(a);
}

#[test]
fn a_push_that_landed_unheard_doesnt_stop_the_ones_after_it() {
    use std::os::unix::fs::PermissionsExt;
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    // The remote takes the next push, and the connection is gone before it says so.
    let hook = r.at("remote.git/hooks/post-receive");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, "#!/bin/sh\nkill -9 $PPID\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    git(&a.folder, &["commit", "-q", "--amend", "-m", "again"]);
    let again = git(&a.folder, &["rev-parse", "HEAD"]);
    s.serve_until("the push to land", &|| r.on_remote("t-1") != one);
    s.sees_why(&mut r, "didn't go through");
    let tip = r.on_remote("t-1");
    // The next one doesn't even land.
    fs::remove_file(&hook).unwrap();
    let hook = hook.with_file_name("pre-receive");
    let tried = r.at("tried");
    let refuse = format!("#!/bin/sh\ntouch '{}'\nexit 1\n", tried.display());
    fs::write(&hook, refuse).unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    git(&a.folder, &["commit", "-q", "--amend", "-m", "once more"]);
    s.serve_until("the next push to be refused", &|| tried.exists());
    assert_eq!(r.on_remote("t-1"), tip);
    // Back at the one that did land, nothing is unsaved.
    s.sees_why(&mut r, "didn't go through");
    git(&a.folder, &["reset", "-q", "--hard", &again]);
    comes_to_nothing_unsaved(&mut s, &mut r);
    fs::remove_file(&hook).unwrap();
    git(&a.folder, &["commit", "-q", "--amend", "-m", "and again"]);
    let last = git(&a.folder, &["rev-parse", "HEAD"]);
    s.sees_joined(&r, "t-1", &tip, &last);
}

#[test]
fn a_commit_that_never_landed_doesnt_go_once_it_is_amended_away() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    git(&a.folder, &["commit", "-q", "--amend", "-m", "again"]);
    let again = git(&a.folder, &["rev-parse", "HEAD"]);
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    s.sees(&r, "t-1", &again);
}

#[test]
fn a_hold_that_ends_shows_only_work_that_isnt_on_the_branch() {
    let mut r = project(private, SOON);
    let (mut a, mut b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    // Back at a commit the branch holds only under a newer one.
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    git(&a.folder, &["commit", "-q", "--amend", "-m", "again"]);
    let again = git(&a.folder, &["rev-parse", "HEAD"]);
    s.sees_joined(&r, "t-1", &one, &again);
    git(&a.folder, &["checkout", "-q", "--detach", &one]);
    lost(&r, &mut s, &a, "t-1", 1);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));

    // A commit made as the hold ended, on work asked about only for a remote set since.
    takes(&mut s, &mut b, "t-2", 2);
    let two = commit(&b.folder, "two");
    s.sees(&r, "t-2", &two);
    let nowhere = r.at("nowhere.git").to_string_lossy().into_owned();
    git(&b.folder, &["remote", "set-url", "origin", &nowhere]);
    s.sees_why(&mut r, "haven't said yet");
    // Not looked at in between.
    let id = {
        let mut n = r.n.shared.lock();
        let id = n.work.holding("b1", "t-2").unwrap();
        n.backup.hold(&id);
        id
    };
    commit(&b.folder, "three");
    lost(&r, &mut s, &b, "t-2", 2);
    s.serve_until("the hold to end", &|| !r.n.shared.lock().work.holds(&id));
    r.n.shared.lock().backup.release(&id);
    s.sees_why(&mut r, "hold on the task ended");
}

#[test]
fn a_project_folder_that_became_another_repository_sends_nothing() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    // Another repository in its place, with the same remote and the agent's checkout moved to it.
    let (own, other) = (r.at("project"), r.at("other"));
    git(r.home.path(), &["clone", "-q", "project", "other"]);
    let remote = git(&own, &["config", "remote.origin.url"]);
    git(&other, &["remote", "set-url", "origin", &remote]);
    let private = commit(&other, "private");
    fs::rename(own.join(".git"), r.at("own.git")).unwrap();
    std::os::unix::fs::symlink(other.join(".git"), own.join(".git")).unwrap();
    fs::remove_file(a.folder.join(".git")).unwrap();
    let theirs = format!("gitdir: {}\n", other.join(".git").display());
    fs::write(a.folder.join(".git"), theirs).unwrap();
    s.sees_why(&mut r, "belongs to another git repository");
    looks(&mut s);
    assert_ne!(r.on_remote("t-1"), private);
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn checking_out_the_persons_branch_pushes_none_of_it() {
    let mut r = project(private, SOON);
    git(
        &r.at("project"),
        &["checkout", "-q", "-b", "my-private-idea"],
    );
    commit_before(&r.at("project"), "private-notes");
    git(&r.at("project"), &["checkout", "-q", "main"]);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    git(
        &a.folder,
        &["checkout", "-q", "--detach", "my-private-idea"],
    );
    looks(&mut s);
    // Nor when it is only fast-forwarded to.
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    git(&a.folder, &["merge", "-q", "my-private-idea"]);
    looks(&mut s);
    assert_eq!(r.on_remote("t-1"), "");
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn a_commit_left_by_a_checkout_goes_or_is_shown() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::write(a.folder.join("one"), "one").unwrap();
    let sh = "git checkout -q -b feature && git add one && git -c user.name=T -c user.email=t@example.com -c commit.gpgsign=false commit -q -m one && git checkout -q --detach main";
    assert!(Command::new("sh")
        .args(["-c", sh])
        .current_dir(&a.folder)
        .status()
        .unwrap()
        .success());
    looks(&mut s);
    finishes(&mut s, &mut a, "t-1");
    looks(&mut s);
    let one = git(&r.at("project"), &["rev-parse", "feature"]);
    assert_eq!(r.on_remote("t-1"), one);
}

#[test]
fn a_failed_commit_is_tried_again_after_the_agent_moves_off_it() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    let one = commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    s.sees(&r, "t-1", &one);
}

#[test]
fn the_next_agent_rebasing_the_earlier_work_is_saved_on_top() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    commit_before(&r.at("project"), "newer");
    let mut b = r.worker("b1");
    assert_eq!(
        takes(&mut s, &mut b, "t-1", 2)["earlier_work"]["commit"],
        json!(one)
    );
    git(&b.folder, &["checkout", "-q", "--detach", &one]);
    git(&b.folder, &["rebase", "-q", "main"]);
    let two = commit(&b.folder, "two");
    looks(&mut s);
    let on = git(&r.at("remote.git"), &["log", "--format=%H", "yoke/t-1"]);
    assert!(
        on.contains(&two),
        "everything the second agent does stays unsaved"
    );
}

#[test]
fn a_row_goes_once_its_commit_is_on_the_branch() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    finishes(&mut s, &mut a, "t-1");
    s.sees_why(&mut r, "The agent finished before");
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    takes(&mut s, &mut a, "t-1", 2);
    let two = commit(&a.folder, "two");
    s.sees(&r, "t-1", &two);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn commits_on_two_branches_between_looks_both_go() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let id = {
        let mut n = r.n.shared.lock();
        let id = n.work.holding("a1", "t-1").unwrap();
        n.backup.hold(&id);
        id
    };
    let one = commit(&a.folder, "one");
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    let two = commit(&a.folder, "two");
    r.n.shared.lock().backup.release(&id);
    s.sees_joined(&r, "t-1", &one, &two);
}

#[test]
fn a_row_stays_while_any_commit_it_stands_for_isnt_on_the_branch() {
    let mut r = project(private, SOON);
    let (mut a, b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    fs::rename(&b.folder, r.at("aside")).unwrap();
    std::os::unix::fs::symlink(&a.folder, &b.folder).unwrap();
    commit(&a.folder, "whose");
    s.sees_why(&mut r, "Another agent works in the same folder");
    finishes(&mut s, &mut a, "t-1");
    looks(&mut s);
    // The next one goes on from what was saved, in a folder of its own.
    let mut c = r.worker("c1");
    takes(&mut s, &mut c, "t-1", 2);
    git(&c.folder, &["checkout", "-q", "--detach", &one]);
    let two = commit(&c.folder, "two");
    s.sees(&r, "t-1", &two);
    looks(&mut s);
    assert_ne!(r.why(), "");
}

#[test]
fn a_row_of_two_commits_stays_once_only_one_of_them_is_on_the_branch() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    let one = commit(&a.folder, "one");
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    commit(&a.folder, "two");
    s.sees_why(&mut r, "didn't go through");
    finishes(&mut s, &mut a, "t-1");
    s.sees_why(&mut r, "The agent finished before");
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    let mut c = r.worker("c1");
    takes(&mut s, &mut c, "t-1", 2);
    git(&c.folder, &["checkout", "-q", "--detach", &one]);
    let three = commit(&c.folder, "three");
    s.sees(&r, "t-1", &three);
    looks(&mut s);
    assert!(
        r.why().contains("The agent finished before"),
        "{}",
        r.shown()
    );
}

#[test]
fn a_commit_the_remote_refuses_holds_up_no_other() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    let hook = r.at("remote.git").join("hooks/pre-receive");
    let refuse = "#!/bin/sh\nwhile read a new ref; do git log --format= --name-only $new | grep -q bad && exit 1; done; exit 0\n";
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, refuse).unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "bad");
    s.sees_why(&mut r, "didn't go through");
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    let good = commit(&a.folder, "good");
    s.sees(&r, "t-1", &good);
    looks(&mut s);
    assert!(r.why().contains("didn't go through"), "{}", r.why());
}

#[test]
fn a_rebase_that_stops_at_once_leaves_the_commit_it_began_at_to_be_saved() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    let one = commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    fs::write(r.at("project").join("one"), "other").unwrap();
    git(&r.at("project"), &["add", "one"]);
    git(&r.at("project"), &["commit", "-q", "-m", "clash"]);
    let out = Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false", "rebase", "-q", "main"])
        .current_dir(&a.folder)
        .output()
        .unwrap();
    assert!(!out.status.success(), "it stops at the clash");
    looks(&mut s);
    assert_ne!(r.why(), "");
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    s.sees(&r, "t-1", &one);
}

#[test]
fn a_commit_amended_away_while_the_remote_is_looked_at_doesnt_go() {
    let _one = HOLDS.lock().unwrap_or_else(|e| e.into_inner());
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    HELD.store(true, Ordering::SeqCst);
    CAME.store(false, Ordering::SeqCst);
    r.n.shared.lock().backup.seen = |_, _| held_until_let_go(Visibility::Private);
    commit(&a.folder, "one");
    s.serve_until("a look", &|| CAME.load(Ordering::SeqCst));
    git(&a.folder, &["commit", "-q", "--amend", "-m", "again"]);
    let again = git(&a.folder, &["rev-parse", "HEAD"]);
    HELD.store(false, Ordering::SeqCst);
    // On its own, with nothing under it.
    s.sees(&r, "t-1", &again);
}

/// `a`'s commit on `r`'s project, rebased up to a stop after the first commit.
fn rebase_stops(folder: &Path) {
    let out = Command::new("git")
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false"])
        .args(["rebase", "-q", "--exec", "false", "main"])
        .current_dir(folder)
        .output()
        .unwrap();
    assert!(!out.status.success(), "it stops after its first commit");
}

#[test]
fn a_task_finished_in_the_middle_of_a_rebase_is_shown_and_a_branch_begun_there_goes() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    commit_before(&r.at("project"), "newer");
    rebase_stops(&a.folder);
    s.sees_why(&mut r, "in the middle of");
    // Left for a branch of its own, with the rebase never ended.
    git(&a.folder, &["checkout", "-q", "-b", "other"]);
    let from = git(&a.folder, &["rev-parse", "HEAD"]);
    s.sees_joined(&r, "t-1", &one, &from);
    let tip = r.on_remote("t-1");
    let two = commit(&a.folder, "two");
    s.sees_joined(&r, "t-1", &tip, &two);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));

    let mut b = r.worker("b1");
    takes(&mut s, &mut b, "t-2", 2);
    let one = commit(&b.folder, "three");
    s.sees(&r, "t-2", &one);
    commit_before(&r.at("project"), "newest");
    rebase_stops(&b.folder);
    s.sees_why(&mut r, "in the middle of");
    finishes(&mut s, &mut b, "t-2");
    s.sees_why(&mut r, "The agent finished before");
}

#[test]
fn a_row_is_only_of_what_its_agent_still_has_when_the_hold_ends() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let start = git(&a.folder, &["rev-parse", "HEAD"]);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    commit(&a.folder, "two");
    s.sees_why(&mut r, "didn't go through");
    let id = {
        let mut n = r.n.shared.lock();
        let id = n.work.holding("a1", "t-1").unwrap();
        n.backup.hold(&id);
        id
    };
    git(&a.folder, &["reset", "-q", "--hard", &start]);
    lost(&r, &mut s, &a, "t-1", 1);
    r.n.shared.lock().backup.release(&id);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn a_row_of_a_push_that_outlasted_the_finish_goes_once_its_commit_is_saved() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    let hook = r.at("remote.git/hooks/pre-receive");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, "#!/bin/sh\nsleep 30\n").unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    takes(&mut s, &mut a, "t-1", 1);
    only_the_finish_looks(&r);
    r.n.shared.lock().backup.call = Duration::from_secs(3);
    let one = commit(&a.folder, "one");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
    s.sees_why(&mut r, "The agent finished before");
    fs::remove_file(&hook).unwrap();
    let mut b = r.worker("b1");
    takes(&mut s, &mut b, "t-1", 2);
    git(&b.folder, &["checkout", "-q", "--detach", &one]);
    let two = commit(&b.folder, "two");
    s.sees(&r, "t-1", &two);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn a_finish_out_of_time_with_all_of_it_saved_says_nothing() {
    for busy in [false, true] {
        let mut r = project(private, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        let one = commit(&a.folder, "one");
        s.sees(&r, "t-1", &one);
        looks(&mut s);
        {
            let mut n = r.n.shared.lock();
            n.backup.call = Duration::ZERO;
            n.backup.telling("a1");
            if busy {
                let id = n.work.holding("a1", "t-1").unwrap();
                n.backup.hold(&id);
            }
        }
        a.ask("finish_task", json!({"task": "t-1"}));
        let finish = s.until("finish");
        assert_eq!(r.shown()["not_saved"], json!([]), "busy: {busy}");
        assert_eq!(r.log_count("work.not_saved"), 0, "busy: {busy}");
        s.answer(&finish, 200, json!({"task": "t-1"}));
        assert_eq!(s.hears(&a)["ok"], true);
    }
}

#[test]
fn a_finish_out_of_time_keeps_a_reason_that_stands() {
    let mut r = project(private, SOON);
    let (mut a, b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(&b.folder, r.at("aside")).unwrap();
    std::os::unix::fs::symlink(&a.folder, &b.folder).unwrap();
    commit(&a.folder, "whose");
    s.sees_why(&mut r, "Another agent works in the same folder");
    {
        // Only the finish looks.
        let mut n = r.n.shared.lock();
        n.backup.telling("a1");
        n.backup.call = Duration::ZERO;
    }
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
    looks(&mut s);
    let why = r.why();
    assert!(why.contains("Another agent works"), "{why}");
}

/// What an agent runs in its folder, whatever comes of it.
fn sh(dir: &Path, script: &str) {
    let out = Command::new("bash")
        .args(["-c", script])
        .envs([
            ("GIT_AUTHOR_NAME", "T"),
            ("GIT_AUTHOR_EMAIL", "t@example.com"),
        ])
        .envs([("GIT_COMMITTER_NAME", "T")])
        .envs([("GIT_COMMITTER_EMAIL", "t@example.com")])
        .envs([("GIT_CONFIG_GLOBAL", "/dev/null"), ("GIT_EDITOR", "true")])
        .current_dir(dir)
        .output()
        .unwrap();
    println!("{}", String::from_utf8_lossy(&out.stderr));
}

/// The person's own branch, from before any task, which no remote has.
fn persons_branch(r: &Rig) -> String {
    let p = r.at("project");
    let old = "export GIT_COMMITTER_DATE=2001-01-01T00:00:00Z; git checkout -q -b idea; for f in p1 p2; do echo $f > $f; git add $f; git commit -q -m $f; done; git checkout -q main";
    sh(&p, old);
    git(&p, &["rev-parse", "idea"])
}

#[test]
fn a_command_that_ends_at_the_persons_own_commit_sends_none_of_it() {
    for run in [
        "git rebase -x true main",
        "git checkout -q idea; GIT_SEQUENCE_EDITOR='sed -i.bak s/^pick/edit/' git rebase -i main; git rebase --continue; git rebase --continue",
        "git checkout -q idea; git format-patch -1 --stdout --root main > ../p; git am ../p; git am --abort",
        "git checkout -q main; git cherry-pick --ff main..idea",
        "git update-ref HEAD main; git update-ref HEAD idea",
    ] {
        let mut r = project(private, SOON);
        let idea = persons_branch(&r);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        sh(&a.folder, "git checkout -q --detach idea");
        sh(&a.folder, run);
        assert_eq!(git(&a.folder, &["rev-parse", "HEAD"]), idea, "{run}");
        looks(&mut s);
        assert_eq!(r.on_remote("t-1"), "", "{run}");
        assert_eq!(r.shown()["not_saved"], json!([]), "{run}");
    }
}

#[test]
fn a_checkout_git_keeps_no_log_of_sends_nothing_and_says_so_to_the_end() {
    for set in [
        "git config core.logAllRefUpdates false",
        "git refs migrate --ref-format=reftable || git config core.logAllRefUpdates false",
    ] {
        let mut r = project(private, SOON);
        sh(&r.at("project"), set);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        // Whose this is can't be told, nor that of its own commit from another's.
        work_from_elsewhere(&r, &a);
        s.sees_why(&mut r, "git's log of it");
        sh(&a.folder, "git checkout -q -b work");
        commit(&a.folder, "one");
        git(&a.folder, &["checkout", "-q", "--detach", "main"]);
        looks(&mut s);
        lost(&r, &mut s, &a, "t-1", 1);
        looks(&mut s);
        assert_eq!(r.on_remote("t-1"), "", "{set}");
        assert!(r.why().contains("git's log of it"), "{set}: {}", r.shown());
    }
}

#[test]
fn a_checkout_whose_log_was_cleared_sends_the_agents_commits() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    sh(&a.folder, "git reflog expire --expire=now --all");
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
}

#[test]
fn a_commit_a_branch_still_has_goes_whatever_the_checkout_did_since() {
    for run in [
        "git checkout -q -b part-one && echo 1 > one && git add one && git commit -q -m one && git checkout -q -b part-two && git reset -q --hard main && echo 2 > two && git add two && git commit -q -m two",
        "git checkout -q -b part-one && echo 1 > one && git add one && git commit -q -m one && git checkout -q --orphan docs && git commit -q -m docs",
        "git checkout -q -b clash main && echo x > one && git add one && git commit -q -m x && git checkout -q -b part-one main && echo 1 > one && git add one && git commit -q -m one; git rebase clash; git rebase --quit; git checkout -q -f --detach clash",
        "git checkout -q -b feature && echo f > f && git add f && git commit -q -m f && git checkout -q -b part-one main && echo 1 > one && git add one && git commit -q -m one && echo y > y && git add y && git commit -q -m y && git branch -q -f part-one && git rebase -q main feature",
    ] {
        let mut r = project(private, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        sh(&a.folder, run);
        let one = git(&a.folder, &["rev-parse", "part-one"]);
        let remote = r.at("remote.git");
        s.serve_until("the branch's commit on the remote", &|| {
            git(&remote, &["log", "--all", "--format=%H"]).contains(&one)
        });
        looks(&mut s);
        assert_eq!(r.shown()["not_saved"], json!([]), "{run}");
    }
}

#[test]
fn a_row_stays_while_a_branch_has_what_wasnt_saved() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    git(&a.folder, &["checkout", "-q", "-b", "part-one"]);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    sh(
        &a.folder,
        "git checkout -q -b part-two && git reset -q --hard main",
    );
    looks(&mut s);
    assert!(r.why().contains("haven't said yet"), "{}", r.why());
}

#[test]
fn an_older_commit_saved_late_leaves_the_newer_files_on_the_branch() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    let hook = r.at("remote.git").join("hooks/pre-receive");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    let refuse = |what: &str| {
        use std::os::unix::fs::PermissionsExt;
        let sh = format!("#!/bin/sh\nwhile read a new ref; do git log -m --format= --name-only $new | grep -qE '{what}' && exit 1; done; exit 0\n");
        let next = hook.with_extension("next");
        fs::write(&next, sh).unwrap();
        fs::set_permissions(&next, fs::Permissions::from_mode(0o755)).unwrap();
        fs::rename(&next, &hook).unwrap();
    };
    refuse("^one$|^three$");
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    let two = commit(&a.folder, "two");
    s.sees(&r, "t-1", &two);
    commit(&a.folder, "three");
    looks(&mut s);
    refuse("^three$");
    let remote = r.at("remote.git");
    s.serve_until("the older one on the remote", &|| {
        git(&remote, &["log", "--all", "--format=%H"]).contains(&one)
    });
    looks(&mut s);
    let files = git(&remote, &["ls-tree", "--name-only", "yoke/t-1"]);
    assert_eq!(files, "first\ntwo");
}

#[test]
fn a_folder_in_another_repository_is_said_to_be() {
    let mut r = project(private, SOON);
    let inner = r.at("a1");
    fs::create_dir(&inner).unwrap();
    git(&inner, &["init", "-q"]);
    commit(&inner, "own-first");
    let mut a = r.agent("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "in another git repository than the project's");
    looks(&mut s);
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn a_commit_that_waits_goes_at_once_when_what_held_it_up_is_over() {
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    // Only as far as knowing who can read it.
    r.n.shared.lock().backup.seen = unknown;
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    let one = commit(&a.folder, "one");
    s.sees_why(&mut r, "couldn't be reached");
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    r.n.shared.lock().backup.seen = private;
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    let two = commit(&a.folder, "two");
    let remote = r.at("remote.git");
    s.serve_until("both on the remote", &|| {
        let all = git(&remote, &["log", "--all", "--format=%H"]);
        all.contains(&one) && all.contains(&two)
    });
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

/// A path whose git hangs the first time it lists commits, and notes in `reading` that it did.
fn slow_to_list(r: &Rig) -> String {
    use std::os::unix::fs::PermissionsExt;
    let slow = r.at("slow");
    fs::create_dir(&slow).unwrap();
    let real = Command::new("which").arg("git").output().unwrap().stdout;
    let script = format!(
        "#!/bin/sh\ncase \"$*\" in *rev-list*) [ -e '{0}' ] || {{ touch '{0}'; exec sleep 60; }};; esac\nexec '{1}' \"$@\"\n",
        r.at("reading").display(),
        String::from_utf8(real).unwrap().trim()
    );
    fs::write(slow.join("git"), script).unwrap();
    fs::set_permissions(slow.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
    format!("{}:/usr/bin:/bin", slow.display())
}

#[test]
fn a_finish_whose_last_look_a_stop_ended_shows_what_didnt_go() {
    for waits in [true, false] {
        let mut r = project(private, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        only_the_finish_looks(&r);
        commit(&a.folder, "one");
        let shared = r.n.shared.clone();
        let last = move || crate::yoked::backup::last(&shared, &an_agent("a1"), "t-1");
        let stop = |r: &mut Rig| {
            let stop = r.c.ask("x1", "stop", json!({"agents_only": true}));
            assert_eq!(body(&stop)["ok"], true, "{stop:?}");
        };
        if waits {
            // An earlier look at it isn't over yet.
            {
                let mut n = r.n.shared.lock();
                let id = n.work.holding("a1", "t-1").unwrap();
                n.backup.hold(&id);
            }
            // one-shot: ends with the last look.
            let looking = std::thread::spawn(last);
            // Long enough to be waiting; were it not, this would only show less.
            std::thread::sleep(Duration::from_millis(300));
            stop(&mut r);
            looking.join().unwrap();
        } else {
            static SLOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            SLOW.set(slow_to_list(&r)).unwrap();
            r.n.shared.lock().backup.open = |dir, _| {
                let mut w = Wip::open(dir, SLOW.get().unwrap())?;
                w.protocols = "file";
                Ok(w)
            };
            let reading = r.at("reading");
            // one-shot: ends with the last look.
            let looking = std::thread::spawn(last);
            wait_for("the commits to be read", &|| reading.exists());
            stop(&mut r);
            looking.join().unwrap();
        }
        assert!(r.why().contains("Everything was stopped"), "{}", r.shown());
        assert_eq!(r.on_remote("t-1"), "");
    }
}

#[test]
fn a_commit_another_macs_work_held_up_goes_once_that_is_off_the_branch() {
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    // Another Mac's work gets there after this agent was told there is none.
    let theirs = r.at("theirs").to_string_lossy().into_owned();
    let remote = r.at("remote.git");
    git(&r.at("project"), &["clone", "-q", ".", &theirs]);
    let other = commit(&r.at("theirs"), "other");
    let to = format!("{other}:refs/heads/yoke/t-1");
    git(
        &r.at("theirs"),
        &["push", "-q", &remote.to_string_lossy(), &to],
    );
    let one = commit(&a.folder, "one");
    s.sees_why(&mut r, "holds work this agent wasn't told of");
    assert_eq!(r.on_remote("t-1"), other);
    git(&remote, &["update-ref", "-d", "refs/heads/yoke/t-1"]);
    git(&a.folder, &["checkout", "-q", "--detach", "main"]);
    let two = commit(&a.folder, "two");
    s.serve_until("both on the remote", &|| {
        let all = git(&remote, &["log", "--all", "--format=%H"]);
        all.contains(&one) && all.contains(&two)
    });
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

/// Work an agent did in a worktree of its own and then fast-forwarded to in the folder it was started in,
/// at `HEAD` there.
fn work_from_elsewhere(r: &Rig, a: &Asker) -> String {
    let sub = r.at("sub");
    let at = sub.to_string_lossy();
    git(
        &a.folder,
        &["worktree", "add", "-q", "-b", "sub", &at, "HEAD"],
    );
    let one = commit(&sub, "sub");
    git(&a.folder, &["merge", "-q", "sub"]);
    assert_eq!(git(&a.folder, &["rev-parse", "HEAD"]), one);
    one
}

#[test]
fn new_commits_made_in_another_folder_arent_sent_and_are_shown() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = work_from_elsewhere(&r, &a);
    s.sees_why(&mut r, "weren't made there");
    looks(&mut s);
    assert_eq!(r.on_remote("t-1"), "");
    assert_eq!(r.log_count("work.not_saved"), 1);
    // A commit of its own on top takes them along.
    let two = commit(&a.folder, "two");
    s.sees(&r, "t-1", &two);
    comes_to_nothing_unsaved(&mut s, &mut r);
    assert_ne!(one, two);
}

#[test]
fn what_an_agent_began_with_is_no_news_even_when_it_is_no_older_than_the_task() {
    let mut r = project(private, SOON);
    // As one made in the second the task was taken, or by a clock that is ahead.
    commit_at(&r.at("project"), "ahead", "2099-01-01T00:00:00Z");
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
    finishes(&mut s, &mut a, "t-1");
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn a_finish_at_commits_made_in_another_folder_says_they_arent_saved() {
    for in_time in [true, false] {
        let mut r = project(private, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        only_the_finish_looks(&r);
        work_from_elsewhere(&r, &a);
        if !in_time {
            let mut n = r.n.shared.lock();
            n.backup.call = Duration::ZERO;
            let id = n.work.holding("a1", "t-1").unwrap();
            n.backup.hold(&id);
        }
        finishes(&mut s, &mut a, "t-1");
        r.n.shared.lock().backup.told("a1");
        looks(&mut s);
        assert!(
            r.why().contains("weren't made there"),
            "{in_time}: {}",
            r.shown()
        );
        assert_eq!(r.on_remote("t-1"), "");
    }
}

#[test]
fn new_commits_a_remote_has_already_are_no_news() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&r.at("project"), "theirs");
    git(&r.at("project"), &["push", "-q", "origin", "main"]);
    git(&a.folder, &["merge", "-q", "main"]);
    looks(&mut s);
    assert_eq!(r.on_remote("t-1"), "");
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn an_owner_who_said_no_isnt_told_of_commits_made_in_another_folder() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "own");
    s.sees_why(&mut r, "haven't said yet");
    r.may_go("n", false);
    s.sees_why(&mut r, "chose not to save");
    git(&a.folder, &["reset", "-q", "--hard", "main"]);
    comes_to_nothing_unsaved(&mut s, &mut r);
    work_from_elsewhere(&r, &a);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn work_the_node_sent_for_another_agent_isnt_said_to_be_unsaved() {
    for run in [&["checkout", "-q", "--detach"][..], &["merge", "-q"]] {
        let mut r = project(private, SOON);
        let (mut a, mut b) = (r.worker("a1"), r.worker("b1"));
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        takes(&mut s, &mut b, "t-2", 1);
        let one = commit(&a.folder, "one");
        s.sees(&r, "t-1", &one);
        git(&b.folder, &[run, &[&one]].concat());
        looks(&mut s);
        assert_eq!(r.shown()["not_saved"], json!([]), "{run:?}");
        finishes(&mut s, &mut b, "t-2");
        looks(&mut s);
        assert_eq!(r.shown()["not_saved"], json!([]), "{run:?}");
        assert_eq!(r.on_remote("t-2"), "");
    }
}

#[test]
fn a_finish_that_cant_read_the_project_still_shows_commits_made_in_another_folder() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let own = commit(&a.folder, "own");
    s.sees(&r, "t-1", &own);
    only_the_finish_looks(&r);
    work_from_elsewhere(&r, &a);
    git(&a.folder, &["remote", "remove", "origin"]);
    finishes(&mut s, &mut a, "t-1");
    r.n.shared.lock().backup.told("a1");
    looks(&mut s);
    assert!(r.why().contains("weren't made there"), "{}", r.shown());
}

#[test]
fn an_owner_who_said_no_isnt_told_of_them_when_the_hold_ends_either() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "own");
    s.sees_why(&mut r, "haven't said yet");
    r.may_go("n", false);
    s.sees_why(&mut r, "chose not to save");
    git(&a.folder, &["reset", "-q", "--hard", "main"]);
    comes_to_nothing_unsaved(&mut s, &mut r);
    work_from_elsewhere(&r, &a);
    looks(&mut s);
    lost(&r, &mut s, &a, "t-1", 1);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

#[test]
fn a_row_of_commits_made_in_another_folder_goes_once_a_remote_has_them() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    work_from_elsewhere(&r, &a);
    finishes(&mut s, &mut a, "t-1");
    looks(&mut s);
    assert!(r.why().contains("weren't made there"), "{}", r.shown());
    git(&r.at("project"), &["push", "-q", "origin", "sub"]);
    // The agent's worktree is often gone by then.
    fs::rename(&a.folder, r.at("aside")).unwrap();
    comes_to_nothing_unsaved(&mut s, &mut r);
}

#[test]
fn a_commit_made_before_the_node_noted_the_take_goes() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    only_the_finish_looks(&r);
    let one = commit(&a.folder, "one");
    // Git's times are in seconds.
    std::thread::sleep(Duration::from_millis(1100));
    {
        let mut n = r.n.shared.lock();
        let id = n.work.holding("a1", "t-1").unwrap();
        n.backup.forget(&id);
        n.backup.told("a1");
    }
    s.sees(&r, "t-1", &one);
}

#[test]
fn a_commit_on_top_of_ones_made_in_another_folder_is_shown_for_its_own_reason() {
    for finished in [true, false] {
        let mut r = project(private, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        work_from_elsewhere(&r, &a);
        s.sees_why(&mut r, "weren't made there");
        only_the_finish_looks(&r);
        commit(&a.folder, "own");
        if finished {
            {
                let mut n = r.n.shared.lock();
                n.backup.call = Duration::ZERO;
                let id = n.work.holding("a1", "t-1").unwrap();
                n.backup.hold(&id);
            }
            finishes(&mut s, &mut a, "t-1");
        } else {
            lost(&r, &mut s, &a, "t-1", 1);
        }
        looks(&mut s);
        let has = if finished {
            "didn't go through"
        } else {
            "hold on the task ended"
        };
        assert!(r.why().contains(has), "{finished}: {}", r.shown());
    }
}

#[test]
fn a_changed_remote_doesnt_hide_commits_made_in_another_folder() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let own = commit(&a.folder, "own");
    s.sees(&r, "t-1", &own);
    only_the_finish_looks(&r);
    work_from_elsewhere(&r, &a);
    fs::create_dir(r.at("other.git")).unwrap();
    git(&r.at("other.git"), &["init", "-q", "--bare"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    finishes(&mut s, &mut a, "t-1");
    r.n.shared.lock().backup.told("a1");
    looks(&mut s);
    assert!(r.why().contains("weren't made there"), "{}", r.shown());
    assert_eq!(r.shown()["ask"], json!(other));
    r.may_go("n", false);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]), "its owner chose not to");
}

#[test]
fn a_no_ends_a_push_that_is_under_way() {
    let mut r = project(public, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    let (hook, came) = (r.at("remote.git/hooks/pre-receive"), r.at("came"));
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    let slow = format!("#!/bin/sh\ntouch '{}'\nsleep 20\n", came.display());
    fs::write(&hook, slow).unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("y", true)["ok"], true);
    s.serve_until("the push to be under way", &|| came.exists());
    assert_eq!(r.may_go("n", false)["ok"], true);
    let shared = r.n.shared.clone();
    let asked = Instant::now();
    s.serve_until("the push to end", &|| !shared.lock().backup.looking());
    assert!(asked.elapsed() < Duration::from_secs(15), "it was ended");
    assert!(r.why().contains("You chose not to"), "{}", r.shown());
    assert_eq!(r.on_remote("t-1"), "");
    assert_eq!(r.log_count("work.saved"), 0);
    // Asked, then refused: a push the owner ended isn't logged as one that didn't go through.
    assert_eq!(r.log_count("work.not_saved"), 2);
}

#[test]
fn an_answer_given_while_everything_is_stopped_shows_at_once() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    r.c.ask("x1", "stop", json!({"agents_only": true}));
    assert_eq!(r.may_go("n", false)["ok"], true);
    assert!(r.why().contains("You chose not to"), "{}", r.shown());
    assert_eq!(r.may_go("y", true)["ok"], true);
    assert!(r.why().contains("Everything was stopped"), "{}", r.shown());
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn a_yes_given_as_the_agent_finishes_says_its_last_commit_didnt_go() {
    for heard in [true, false] {
        let mut r = project(public, NEVER_AGAIN);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        commit(&a.folder, "one");
        s.sees_why(&mut r, "haven't said yet");
        let id = r.n.shared.lock().work.holding("a1", "t-1").unwrap();
        only_the_finish_looks(&r);
        a.ask("finish_task", json!({"task": "t-1"}));
        let finish = s.until("finish");
        // The answer comes before the node settles the task.
        r.n.shared.lock().backup.hold(&id);
        if !heard {
            assert_eq!(r.may_go("y", true)["ok"], true);
            assert!(!r.n.shared.lock().work.finished(&id));
        }
        s.answer(&finish, 200, json!({"task": "t-1"}));
        assert_eq!(s.hears(&a)["ok"], true);
        assert!(r.n.shared.lock().work.finished(&id));
        if heard {
            assert!(r.why().contains("haven't said yet"), "{}", r.shown());
            assert_eq!(r.may_go("y", true)["ok"], true);
            // Said with the answer: no look has come since.
            assert!(
                r.why().contains("The agent finished before"),
                "{}",
                r.shown()
            );
        }
        r.n.shared.lock().backup.release(&id);
        looks(&mut s);
        assert!(
            r.why().contains("The agent finished before"),
            "{heard}: {}",
            r.shown()
        );
        assert_eq!(r.on_remote("t-1"), "");
    }
}

#[test]
fn a_yes_to_a_changed_remote_after_the_finish_doesnt_say_saved_work_wasnt() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let own = commit(&a.folder, "own");
    s.sees(&r, "t-1", &own);
    fs::create_dir(r.at("other.git")).unwrap();
    git(&r.at("other.git"), &["init", "-q", "--bare"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    s.sees_why(&mut r, "haven't said yet");
    let id = r.n.shared.lock().work.holding("a1", "t-1").unwrap();
    only_the_finish_looks(&r);
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    r.n.shared.lock().backup.hold(&id);
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
    let said = r.log_count("work.not_saved");
    assert_eq!(r.may_go("y", true)["ok"], true);
    assert_eq!(r.shown()["not_saved"], json!([]));
    assert_eq!(r.log_count("work.not_saved"), said);
}

#[test]
fn saving_to_a_private_remote_is_shown_and_can_be_stopped() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    assert_eq!(r.shown()["saved"], json!(null), "nothing went yet");
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    let remote = r.at("remote.git").to_string_lossy().into_owned();
    wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
    let shown = r.shown();
    assert_eq!(shown["saved"], json!(remote));
    assert_eq!([&shown["ask"], &shown["public"]], [&json!(null); 2]);
    assert_eq!(r.log_count("work.ask_public"), 0);
    // A yes is only to a question, or to what they said no to.
    assert_eq!(r.may_go("y0", true)["ok"], false);
    assert_eq!(r.may_go("n", false)["ok"], true);
    assert_eq!(r.shown()["saved"], json!(null));
    assert_eq!(r.shown()["refused"], json!(remote));
    let two = commit(&a.folder, "two");
    s.sees_why(&mut r, "You chose not to");
    looks(&mut s);
    assert_eq!(r.on_remote("t-1"), one);
    assert_eq!(r.may_go("y", true)["ok"], true);
    s.sees(&r, "t-1", &two);
}

#[test]
fn work_is_shown_and_answered_for_while_the_app_cant_name_the_project() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    let room = r.room.clone();
    for (id, ids) in [("f3", json!({&room: "app-id"})), ("f4", json!({}))] {
        let told = json!({"projects": [&room], "project_ids": ids});
        assert_eq!(body(&r.c.ask(id, "node.follow", told))["ok"], true);
        let shown = body(&r.c.ask(
            &format!("{id}-b"),
            "work.backup",
            json!({"project": "app-id"}),
        ));
        assert!(shown["ask"].is_string(), "{id}: {shown}");
    }
    let remote = r.at("remote.git");
    let no = json!({"project": "app-id", "remote": remote, "allow": false});
    assert_eq!(body(&r.c.ask("n", "work.public", no))["ok"], true);
    assert_eq!(r.shown()["refused"], json!(remote));
}

#[test]
fn a_project_is_asked_about_once_what_was_saved_of_it_cant_be_read() {
    let mut r = project(private, SOON);
    let dir = r.n.dir.clone();
    {
        let mut n = r.n.shared.lock();
        fs::write(dir.join(crate::yoked::backup::BACKUP_FILE), "{").unwrap();
        // The node starts twice before the app names a folder.
        for _ in 0..2 {
            n.backup = crate::yoked::backup::Backup::open(&dir).unwrap();
        }
        opened(&mut n.backup, private);
    }
    let names = fs::read_dir(&dir).unwrap().map(|f| f.unwrap().file_name());
    let aside = names.filter(|n| n.to_string_lossy().contains(".bad-"));
    assert_eq!(aside.count(), 1, "what couldn't be read is kept once");
    let folders = json!({ &r.room: r.at("project") });
    let told = json!({"projects": [r.room], "folders": folders});
    assert_eq!(body(&r.c.ask("f3", "node.follow", told))["ok"], true);
    let kept = dir.join(crate::yoked::backup::BACKUP_FILE);
    wait_for("the project's remote to be read", &|| {
        fs::read_to_string(&kept).is_ok_and(|t| t.contains("git_dir"))
    });
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn a_row_stays_for_14_days_after_the_work_on_it_ended() {
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    let id = r.n.shared.lock().work.holding("a1", "t-1").unwrap();
    finishes(&mut s, &mut a, "t-1");
    s.sees_why(&mut r, "The agent finished before");
    looks(&mut s);
    let day = 86_400;
    r.n.shared.lock().backup.ago(&id, 15 * day, 13 * day);
    looks(&mut s);
    assert!(r.why().contains("The agent finished"), "{}", r.shown());
    r.n.shared.lock().backup.ago(&id, 0, 2 * day);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
}

/// A path whose git runs `first`, a shell command, before anything it does in the folder `at`.
fn slow_in(r: &Rig, at: &str, first: &str) -> String {
    use std::os::unix::fs::PermissionsExt;
    let slow = r.at("slow");
    fs::create_dir(&slow).unwrap();
    let real = Command::new("which").arg("git").output().unwrap().stdout;
    let script = format!(
        "#!/bin/sh\ncase \"$PWD\" in */{at}) {first};; esac\nexec '{}' \"$@\"\n",
        String::from_utf8(real).unwrap().trim()
    );
    fs::write(slow.join("git"), script).unwrap();
    fs::set_permissions(slow.join("git"), fs::Permissions::from_mode(0o755)).unwrap();
    format!("{}:/usr/bin:/bin", slow.display())
}

#[test]
fn a_no_given_while_an_ended_task_is_settled_stands() {
    // `unread`: the project's remote can't be read as the settling begins.
    for unread in [false, true] {
        let mut r = project(public, SOON);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        commit(&a.folder, "one");
        s.sees_why(&mut r, "haven't said yet");
        only_the_finish_looks(&r);
        let (reading, go) = (r.at("reading"), r.at("go"));
        static SLOW: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
        let wait = format!(
            "touch '{}'; while [ ! -e '{}' ]; do sleep 0.1; done",
            reading.display(),
            go.display()
        );
        *SLOW.lock().unwrap() = slow_in(&r, "a1", &wait);
        r.n.shared.lock().backup.open = |dir, _| {
            let mut w = Wip::open(dir, &SLOW.lock().unwrap())?;
            w.protocols = "file";
            Ok(w)
        };
        let (dir, away) = (r.at("project/.git"), r.at("away"));
        if unread {
            fs::rename(&dir, &away).unwrap();
        }
        lost(&r, &mut s, &a, "t-1", 1);
        s.serve_until("the task to be settled", &|| reading.exists());
        if unread {
            fs::rename(&away, &dir).unwrap();
        }
        assert_eq!(r.may_go("n", false)["ok"], true);
        fs::write(&go, "").unwrap();
        looks(&mut s);
        assert_eq!(
            r.shown()["not_saved"],
            json!([]),
            "{unread}: its owner chose not to"
        );
    }
}

#[test]
fn an_ended_task_whose_folder_cant_be_read_holds_up_no_other_for_long_and_keeps_its_row() {
    let mut r = project(private, SOON);
    let (mut a, mut b) = (r.worker("a1"), r.worker("a2"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    takes(&mut s, &mut b, "t-2", 2);
    only_the_finish_looks(&r);
    let one = commit(&a.folder, "one");
    let reading = r.at("reading");
    static SLOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let hang = format!("touch '{}'; exec sleep 50", reading.display());
    SLOW.set(slow_in(&r, "a1", &hang)).unwrap();
    {
        let mut n = r.n.shared.lock();
        let id = n.work.holding("a1", "t-1").unwrap();
        // As a look that found it, and was then ended with the task, leaves it.
        n.backup.found(&id, &one);
        n.backup.call = Duration::from_secs(1);
        n.backup.open = |dir, _| {
            let mut w = Wip::open(dir, SLOW.get().unwrap())?;
            w.protocols = "file";
            Ok(w)
        };
    }
    lost(&r, &mut s, &a, "t-1", 1);
    s.serve_until("the task to be settled", &|| reading.exists());
    let two = commit(&b.folder, "two");
    let from = Instant::now();
    s.sees(&r, "t-2", &two);
    assert!(from.elapsed() < Duration::from_secs(25), "it was held up");
    s.sees_why(&mut r, "hold on the task ended");
}

#[test]
fn a_no_to_a_private_remote_leaves_no_row_of_a_task_that_ends_then() {
    use std::os::unix::fs::PermissionsExt;
    for fails in [true, false] {
        let mut r = project(private, NEVER_AGAIN);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        let one = commit(&a.folder, "one");
        s.sees(&r, "t-1", &one);
        wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
        if fails {
            let hook = r.at("remote.git/hooks/pre-receive");
            fs::create_dir_all(hook.parent().unwrap()).unwrap();
            fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
            commit(&a.folder, "two");
            s.sees_why(&mut r, "didn't go through");
        }
        only_the_finish_looks(&r);
        if !fails {
            commit(&a.folder, "two");
        }
        // The answer comes before the node settles the task.
        let id = r.n.shared.lock().work.holding("a1", "t-1").unwrap();
        r.n.shared.lock().backup.hold(&id);
        lost(&r, &mut s, &a, "t-1", 1);
        assert_eq!(r.may_go("n", false)["ok"], true);
        let said = r.log_count("work.not_saved");
        r.n.shared.lock().backup.release(&id);
        looks(&mut s);
        assert_eq!(r.shown()["not_saved"], json!([]), "{fails}");
        assert_eq!(
            r.log_count("work.not_saved"),
            said,
            "{fails}: they chose it"
        );
    }
}

#[test]
fn a_no_to_another_remote_hides_no_row_of_a_task_that_ends() {
    let mut r = project(private, NEVER_AGAIN);
    let (mut a, b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
    assert_eq!(r.may_go("n", false)["ok"], true);
    looks(&mut s);
    // No look gets as far as the new remote while two agents share the folder.
    fs::rename(&b.folder, r.at("aside")).unwrap();
    std::os::unix::fs::symlink(&a.folder, &b.folder).unwrap();
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    commit(&a.folder, "two");
    s.sees_why(&mut r, "Another agent works in the same folder");
    lost(&r, &mut s, &a, "t-1", 1);
    looks(&mut s);
    assert!(r.why().contains("Another agent works"), "{}", r.shown());
}

#[test]
fn a_no_to_the_remote_before_says_nothing_of_a_task_that_never_got_to_the_new_one() {
    for (refused, then) in [
        (false, "changed"),
        (false, "gone"),
        (true, "changed"),
        (true, "unreadable"),
    ] {
        let mut r = project(private, NEVER_AGAIN);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        let one = commit(&a.folder, "one");
        s.sees(&r, "t-1", &one);
        wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
        assert_eq!(r.may_go("n", false)["ok"], true);
        looks(&mut s);
        if refused {
            commit(&a.folder, "two");
            s.sees_why(&mut r, "You chose not to");
        }
        only_the_finish_looks(&r);
        match then {
            "gone" => {
                git(&a.folder, &["remote", "remove", "origin"]);
            }
            "changed" => {
                let other = r.at("other.git").to_string_lossy().into_owned();
                git(&a.folder, &["remote", "set-url", "origin", &other]);
            }
            // It may be another by now.
            _ => fs::rename(r.at("project/.git"), r.at("away")).unwrap(),
        }
        if !refused {
            commit(&a.folder, "two");
        }
        lost(&r, &mut s, &a, "t-1", 1);
        looks(&mut s);
        assert!(
            r.why().contains("hold on the task ended"),
            "refused {refused}, {then}: {}",
            r.shown()
        );
    }
}

#[test]
fn a_project_that_cant_be_read_takes_no_time_from_the_agents_folder() {
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    only_the_finish_looks(&r);
    commit(&a.folder, "one");
    static SLOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SLOW.set(slow_in(&r, "project", "exec sleep 50")).unwrap();
    {
        let mut n = r.n.shared.lock();
        n.backup.call = Duration::from_secs(4);
        n.backup.open = |dir, _| {
            let mut w = Wip::open(dir, SLOW.get().unwrap())?;
            w.protocols = "file";
            Ok(w)
        };
    }
    lost(&r, &mut s, &a, "t-1", 1);
    s.sees_why(&mut r, "hold on the task ended");
}

#[test]
fn a_refused_commit_that_was_dropped_isnt_logged_as_unsaved_when_the_task_ends() {
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
    assert_eq!(r.may_go("n", false)["ok"], true);
    looks(&mut s);
    commit(&a.folder, "two");
    s.sees_why(&mut r, "You chose not to");
    only_the_finish_looks(&r);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    git(&a.folder, &["reset", "-q", "--hard", &one]);
    let said = r.log_count("work.not_saved");
    lost(&r, &mut s, &a, "t-1", 1);
    looks(&mut s);
    assert_eq!(r.shown()["not_saved"], json!([]));
    assert_eq!(r.log_count("work.not_saved"), said);
}

#[test]
fn a_remote_that_changed_isnt_contacted_before_the_owner_says_yes() {
    fn not_the_other(_: &Wip, remote: &str) -> Visibility {
        assert!(!remote.contains("other.git"), "it was read signed out");
        Visibility::Private
    }
    let mut r = project(not_the_other, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    let other = r.at("other.git").to_string_lossy().into_owned();
    fs::create_dir(&other).unwrap();
    git(Path::new(&other), &["init", "-q", "--bare"]);
    let ran = r.at("ran");
    static LOGS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let log = format!("echo \"$*\" >> '{}'", ran.display());
    LOGS.set(slow_in(&r, "*", &log)).unwrap();
    r.n.shared.lock().backup.open = |dir, _| {
        let mut w = Wip::open(dir, LOGS.get().unwrap())?;
        w.protocols = "file";
        Ok(w)
    };
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    // Neither for an earlier agent's work, as it takes the task, nor for its own.
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    looks(&mut s);
    let all = fs::read_to_string(&ran).unwrap();
    assert!(!all.is_empty());
    let named: Vec<&str> = all.lines().filter(|l| l.contains("other.git")).collect();
    assert_eq!(named, [""; 0], "contacted before a yes");
}

#[test]
fn an_agent_whose_folder_cant_be_read_costs_no_other_its_last_commit() {
    let mut r = project(private, NEVER_AGAIN);
    let (mut a, _b) = (r.worker("a1"), r.worker("a2"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    only_the_finish_looks(&r);
    static SLOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SLOW.set(slow_in(&r, "a2", "exec sleep 50")).unwrap();
    {
        let mut n = r.n.shared.lock();
        n.backup.call = Duration::from_secs(12);
        n.backup.open = |dir, _| {
            let mut w = Wip::open(dir, SLOW.get().unwrap())?;
            w.protocols = "file";
            Ok(w)
        };
    }
    let one = commit(&a.folder, "one");
    a.ask("finish_task", json!({"task": "t-1"}));
    let finish = s.until("finish");
    assert_eq!(r.on_remote("t-1"), one, "{}", r.shown());
    s.answer(&finish, 200, json!({"task": "t-1"}));
    assert_eq!(s.hears(&a)["ok"], true);
}

#[test]
fn a_no_ends_a_push_to_the_remote_it_names_though_another_is_the_projects_now() {
    use std::os::unix::fs::PermissionsExt;
    let mut r = project(public, NEVER_AGAIN);
    let (mut a, mut b) = (r.worker("a1"), r.worker("a2"));
    let mut s = r.server(LEASE, json!([]));
    let (hook, came) = (r.at("remote.git/hooks/pre-receive"), r.at("came"));
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    let slow = format!("#!/bin/sh\ntouch '{}'\nsleep 40\n", came.display());
    fs::write(&hook, slow).unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    takes(&mut s, &mut a, "t-1", 1);
    takes(&mut s, &mut b, "t-2", 2);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("y", true)["ok"], true);
    s.serve_until("the push to be under way", &|| came.exists());
    let before = git(&r.at("project"), &["config", "remote.origin.url"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    fs::create_dir(&other).unwrap();
    git(Path::new(&other), &["init", "-q", "--bare"]);
    git(&b.folder, &["remote", "set-url", "origin", &other]);
    commit(&b.folder, "two");
    let until = Instant::now() + HANG;
    while r.shown()["ask"] != json!(other) {
        assert!(Instant::now() < until, "{}", r.shown());
        s.next();
    }
    let no = json!({"project": r.room, "remote": before, "allow": false});
    assert_eq!(body(&r.c.ask("n", "work.public", no))["ok"], true);
    let shared = r.n.shared.clone();
    let asked = Instant::now();
    s.serve_until("the push to end", &|| !shared.lock().backup.looking());
    assert!(asked.elapsed() < Duration::from_secs(20), "it was ended");
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn a_task_whose_hold_came_back_is_settled_when_it_does_end() {
    let mut r = project(public, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    {
        // As when it was settled just before a late answer renewed it.
        let mut n = r.n.shared.lock();
        let id = n.work.holding("a1", "t-1").unwrap();
        n.backup.settled(&id);
    }
    looks(&mut s);
    lost(&r, &mut s, &a, "t-1", 1);
    looks(&mut s);
    assert!(r.why().contains("hold on the task ended"), "{}", r.shown());
}

#[test]
fn a_remote_set_back_is_the_one_the_panel_and_an_answer_go_by() {
    for (every, looks_again) in [(SOON, true), (NEVER_AGAIN, false)] {
        let mut r = project(private, every);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        let one = commit(&a.folder, "one");
        s.sees(&r, "t-1", &one);
        let before = git(&a.folder, &["config", "remote.origin.url"]);
        let other = r.at("other.git").to_string_lossy().into_owned();
        git(&a.folder, &["remote", "set-url", "origin", &other]);
        commit(&a.folder, "two");
        s.sees_why(&mut r, "haven't said yet");
        sh(&a.folder, "git reset -q --hard HEAD^");
        looks(&mut s);
        assert_eq!(r.shown()["ask"], json!(other));
        git(&a.folder, &["remote", "set-url", "origin", &before]);
        if looks_again {
            let until = Instant::now() + HANG;
            while r.shown()["saved"] != json!(before) {
                assert!(Instant::now() < until, "{}", r.shown());
                s.next();
            }
            assert_eq!(r.shown()["ask"], json!(null));
            comes_to_nothing_unsaved(&mut s, &mut r);
        }
        let yes = json!({"project": r.room, "remote": other, "allow": true});
        assert_ne!(body(&r.c.ask("y", "work.public", yes))["ok"], true);
    }
}

#[test]
fn a_yes_refused_for_a_remote_set_back_lets_the_work_go_to_the_one_there_is() {
    for refused in [false, true] {
        let mut r = project(private, NEVER_AGAIN);
        let mut a = r.worker("a1");
        let mut s = r.server(LEASE, json!([]));
        takes(&mut s, &mut a, "t-1", 1);
        let before = git(&a.folder, &["config", "remote.origin.url"]);
        let other = r.at("other.git").to_string_lossy().into_owned();
        git(&a.folder, &["remote", "set-url", "origin", &other]);
        let one = commit(&a.folder, "one");
        s.sees_why(&mut r, "haven't said yet");
        if refused {
            assert_eq!(r.may_go("n", false)["ok"], true);
            s.sees_why(&mut r, "You chose not to");
            looks(&mut s);
        }
        git(&a.folder, &["remote", "set-url", "origin", &before]);
        let yes = json!({"project": r.room, "remote": other, "allow": true});
        assert_ne!(body(&r.c.ask("y", "work.public", yes))["ok"], true);
        if r.shown()["ask"] == json!(before) {
            assert_eq!(r.may_go("y2", true)["ok"], true);
        }
        s.sees(&r, "t-1", &one);
        comes_to_nothing_unsaved(&mut s, &mut r);
    }
}

#[test]
fn an_owner_who_said_no_gets_no_row_of_a_folder_that_couldnt_be_read() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
    assert_eq!(r.may_go("n", false)["ok"], true);
    let log = git(&a.folder, &["rev-parse", "--absolute-git-dir"]);
    fs::remove_file(Path::new(&log).join("logs/HEAD")).unwrap();
    s.sees_why(&mut r, "git's log of it");
    lost(&r, &mut s, &a, "t-1", 1);
    comes_to_nothing_unsaved(&mut s, &mut r);
}

#[test]
fn a_push_that_failed_isnt_sent_again_at_once() {
    use std::os::unix::fs::PermissionsExt;
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    let (hook, came) = (r.at("remote.git/hooks/pre-receive"), r.at("came"));
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    let refuse = format!("#!/bin/sh\necho x >> '{}'\nexit 1\n", came.display());
    fs::write(&hook, refuse).unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    looks(&mut s);
    looks(&mut s);
    assert_eq!(fs::read_to_string(&came).unwrap(), "x\n");
}

#[test]
fn a_no_given_while_everything_is_stopped_outlasts_the_look_that_was_under_way() {
    let _one = HOLDS.lock().unwrap_or_else(|e| e.into_inner());
    let mut r = project(public, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    HELD.store(true, Ordering::SeqCst);
    CAME.store(false, Ordering::SeqCst);
    r.n.shared.lock().backup.seen = |_, _| held_until_let_go(Visibility::Public);
    commit(&a.folder, "two");
    s.serve_until("a look", &|| CAME.load(Ordering::SeqCst));
    r.c.ask("x1", "stop", json!({"agents_only": true}));
    assert_eq!(r.may_go("n", false)["ok"], true);
    HELD.store(false, Ordering::SeqCst);
    let shared = r.n.shared.clone();
    wait_for("the look to end", &|| !shared.lock().backup.looking());
    assert!(r.why().contains("You chose not to"), "{}", r.shown());
}

#[test]
fn a_yes_isnt_taken_for_a_remote_set_back_while_the_prompt_was_open() {
    let mut r = project(public, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("y1", true)["ok"], true);
    s.sees(&r, "t-1", &one);
    let before = git(&a.folder, &["config", "remote.origin.url"]);
    let other = r.at("other.git").to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &other]);
    commit(&a.folder, "two");
    s.sees_why(&mut r, "haven't said yet");
    let (folder, back) = (a.folder.clone(), before.clone());
    *r.n.confirm.during.lock().unwrap() = Some(Box::new(move || {
        git(&folder, &["remote", "set-url", "origin", &back]);
    }));
    let yes = json!({"project": r.room, "remote": other, "allow": true});
    assert_ne!(body(&r.c.ask("y2", "work.public", yes))["ok"], true);
    assert_eq!(r.shown()["public"], json!(before), "its yes stands");
}

/// Do `with` while no look is under way: one that is goes by what was there when it began.
fn between_looks<T>(r: &Rig, with: impl FnOnce(&mut crate::yoked::server::Server) -> T) -> T {
    loop {
        let mut n = r.n.shared.lock();
        if !n.backup.looking() {
            return with(&mut n);
        }
        drop(n);
        std::thread::sleep(Duration::from_millis(5));
    }
}

/// End `a`'s processes, as when it dies by itself.
fn dies(r: &Rig, s: &mut Srv, a: &Asker, ended: usize) {
    for pid in [a.root, a.child] {
        // SAFETY: signals a process this test started.
        unsafe { libc::kill(pid, libc::SIGKILL) };
    }
    s.sees_end(a);
    s.serve_until("the end of its work", &|| {
        r.log_count("work.ended") == ended
    });
}

#[test]
fn nothing_of_an_agent_that_ended_goes_once_the_task_was_taken_back() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    fs::rename(r.at("remote.git"), r.at("away")).unwrap();
    commit(&a.folder, "one");
    s.sees_why(&mut r, "didn't go through");
    dies(&r, &mut s, &a, 1);
    // As when this Mac is unpaired, its key revoked, or its person taken out of the project.
    r.n.shared.lock().work.end_all(Some(&r.room));
    fs::rename(r.at("away"), r.at("remote.git")).unwrap();
    s.sees_why(&mut r, "hold on the task ended");
    looks(&mut s);
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn a_project_folder_that_cant_be_read_doesnt_hold_up_a_yes() {
    let mut r = project(public, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    static SLOW: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SLOW.set(slow_in(&r, "project", "exec sleep 50")).unwrap();
    r.n.shared.lock().backup.open = |dir, _| {
        let mut w = Wip::open(dir, SLOW.get().unwrap())?;
        w.protocols = "file";
        Ok(w)
    };
    let remote = r.shown()["ask"].clone();
    let yes = json!({"project": r.room, "remote": remote, "allow": true});
    let from = Instant::now();
    assert_eq!(body(&r.c.ask("y", "work.public", yes))["ok"], true);
    // The app waits 60 s, of which the prompt may take 50.
    assert!(
        from.elapsed() < Duration::from_secs(10),
        "{:?}",
        from.elapsed()
    );
}

#[test]
fn every_branch_goes_to_a_new_remote_after_a_yes() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    sh(&a.folder, "git checkout -q -b part-one");
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    sh(&a.folder, "git checkout -q -b part-two main");
    let two = commit(&a.folder, "two");
    s.sees_joined(&r, "t-1", &one, &two);
    let other = r.at("other.git");
    fs::create_dir(&other).unwrap();
    git(&other, &["init", "-q", "--bare"]);
    let at = other.to_string_lossy().into_owned();
    git(&a.folder, &["remote", "set-url", "origin", &at]);
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.may_go("y", true)["ok"], true);
    s.serve_until("both branches on the new remote", &|| {
        let all = git(&other, &["log", "--all", "--format=%H"]);
        all.contains(&one) && all.contains(&two)
    });
    comes_to_nothing_unsaved(&mut s, &mut r);
}

#[test]
fn what_two_agents_that_ended_in_one_checkout_made_goes_to_one_task_only() {
    let mut r = project(private, SOON);
    let (mut a, mut b) = (r.worker("a1"), r.worker("b1"));
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    takes(&mut s, &mut b, "t-2", 2);
    fs::rename(&b.folder, r.at("aside")).unwrap();
    std::os::unix::fs::symlink(&a.folder, &b.folder).unwrap();
    let c = commit(&a.folder, "whose");
    s.sees_why(&mut r, "Another agent works in the same folder");
    // Neither is looked at until both have ended. A look under way would end the hold with itself.
    let ids = between_looks(&r, |n| {
        let ids = [("a1", "t-1"), ("b1", "t-2")].map(|(a, t)| n.work.holding(a, t).unwrap());
        ids.iter().for_each(|id| n.backup.hold(id));
        ids
    });
    dies(&r, &mut s, &a, 1);
    dies(&r, &mut s, &b, 2);
    ids.iter()
        .for_each(|id| r.n.shared.lock().backup.release(id));
    looks(&mut s);
    looks(&mut s);
    assert_eq!((r.on_remote("t-1"), r.on_remote("t-2")), Default::default());
    assert!(r.why().contains("Another agent"), "{}", r.shown());
    // One's hold ends before the other's, whose task it all goes to.
    lost(&r, &mut s, &a, "t-1", 1);
    s.sees(&r, "t-2", &c);
    looks(&mut s);
    assert_eq!(r.on_remote("t-1"), "");
}

#[test]
fn work_isnt_said_to_be_saved_to_a_remote_the_project_no_longer_has() {
    let mut r = project(private, SOON);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    let before = git(&a.folder, &["config", "remote.origin.url"]);
    wait_for("the push to be noted", &|| r.log_count("work.saved") == 1);
    assert_eq!(r.shown()["saved"], json!(before));
    git(&a.folder, &["remote", "remove", "origin"]);
    commit(&a.folder, "two");
    s.sees_why(&mut r, "no git remote named origin");
    assert_eq!(r.shown()["saved"], json!(null));
    git(&a.folder, &["remote", "add", "origin", &before]);
    comes_to_nothing_unsaved(&mut s, &mut r);
    assert_eq!(r.shown()["saved"], json!(before));
}

#[test]
fn a_folder_that_fails_to_read_once_before_a_push_doesnt_put_the_commit_off() {
    let mut r = project(private, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    static ONCE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    static FAILS: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let once = ONCE.get_or_init(|| r.at("once"));
    let fail = format!("if [ -e '{0}' ]; then rm '{0}'; exit 1; fi", once.display());
    FAILS.set(slow_in(&r, "a1", &fail)).unwrap();
    static SEEN: AtomicBool = AtomicBool::new(false);
    between_looks(&r, |n| {
        n.backup.open = |dir, _| {
            let mut w = Wip::open(dir, FAILS.get().unwrap())?;
            w.protocols = "file";
            Ok(w)
        };
        // After the look read the folder, and before the push reads it again.
        n.backup.seen = |_, _| {
            if !SEEN.swap(true, Ordering::SeqCst) {
                fs::write(ONCE.get().unwrap(), "").unwrap();
            }
            Visibility::Private
        };
    });
    let one = commit(&a.folder, "one");
    s.sees(&r, "t-1", &one);
    assert!(!once.exists() && SEEN.load(Ordering::SeqCst));
}

#[test]
fn a_remote_that_is_back_is_asked_about_again_soon() {
    let mut r = project(public, NEVER_AGAIN);
    let mut a = r.worker("a1");
    let mut s = r.server(LEASE, json!([]));
    takes(&mut s, &mut a, "t-1", 1);
    commit(&a.folder, "one");
    s.sees_why(&mut r, "haven't said yet");
    let remote = r.shown()["ask"].clone();
    git(&a.folder, &["remote", "remove", "origin"]);
    let yes = json!({"project": r.room, "remote": remote, "allow": true});
    assert_ne!(body(&r.c.ask("y", "work.public", yes))["ok"], true);
    s.sees_why(&mut r, "no git remote named origin");
    assert_eq!(r.shown()["ask"], json!(null));
    git(
        &a.folder,
        &["remote", "add", "origin", remote.as_str().unwrap()],
    );
    s.sees_why(&mut r, "haven't said yet");
    assert_eq!(r.shown()["ask"], remote);
}
