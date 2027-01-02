//! How many commits Yoke can match to an agent session on this Mac, whatever the switch in
//! Settings says. It prints counts only, and writes nothing.
//!
//! Usage: yoke-commit-sessions --project NAME        its pull requests, read from GitHub
//!        yoke-commit-sessions --repo DIR [ANSWERS]  every commit of a local repository
//!
//! ANSWERS is a file with a commit id and its session on each line. The commits whose session is
//! known, from there or from their link, are matched by time and subject too, to count how often
//! that is right.

use std::collections::HashMap;
use std::process::Command;
use yoke_lib::bridge::KitchenBridge;
use yoke_lib::commit_sessions::{self, Counts};
use yoke_lib::pull_requests::ship_board::Commit;
use yoke_lib::stop::Stop;
use yoke_lib::store::Store;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let store = Store::new(Store::app_dir());
    if Stop::load(store.dir()).is_stopped() {
        fail(&"Everything is stopped: Resume in Yoke first.");
    }
    let homes = yoke_lib::every_agent_sessions_home(&store).unwrap_or_else(|e| fail(&e));
    let mut answers = HashMap::new();
    let commits = match args[..] {
        ["--project", name] => {
            let bridge = KitchenBridge::open(store);
            let projects = bridge.store().load_projects().unwrap_or_else(|e| fail(&e));
            let projects = projects.unwrap_or_default();
            let project = (projects.iter())
                .find(|p| p.name.eq_ignore_ascii_case(name))
                .unwrap_or_else(|| fail(&format!("no project is called {name}")));
            let others = commit_sessions::other_macs(&projects, project);
            let [known, not_checked, not_known] =
                commit_sessions::kept(bridge.store().dir(), &project.id, &others)
                    .unwrap_or_else(|e| fail(&e));
            println!("kept now: {known} known, {not_checked} not checked, {not_known} not known");
            commit_sessions::commits_now(&bridge, &project.id).unwrap_or_else(|e| fail(&e))
        }
        ["--repo", dir] => local(dir),
        ["--repo", dir, file] => {
            let text = std::fs::read_to_string(file).unwrap_or_else(|e| fail(&e));
            for line in text.lines() {
                if let Some((commit, session)) = line.split_once(' ') {
                    answers.insert(commit.to_string(), session.trim().to_string());
                }
            }
            local(dir)
        }
        _ => fail(&"usage: yoke-commit-sessions --project NAME | --repo DIR [ANSWERS]"),
    };
    let began = std::time::Instant::now();
    let Counts {
        commits,
        conversations,
        unread,
        linked,
        linked_here,
        unlinked,
        by_time,
        known,
        right,
        wrong,
    } = commit_sessions::count(&homes, &commits, &answers);
    println!(
        "{commits} commits, {conversations} conversations read in {:.1} s, {unread} not readable",
        began.elapsed().as_secs_f32()
    );
    println!("{linked} with a link, {linked_here} of them to a session on this Mac");
    println!("{unlinked} without, {by_time} of them found by time and subject");
    println!(
        "of {known} whose session is known, time and subject found {right} right and {wrong} wrong"
    );
}

/// Every commit of the repository in `dir`.
fn local(dir: &str) -> Vec<Commit> {
    let out = Command::new("git")
        .args(["-C", dir, "log", "--all", "-z", "--format=%H%n%at%n%B"])
        .output()
        .unwrap_or_else(|e| fail(&e));
    if !out.status.success() {
        fail(&"git couldn't read that repository");
    }
    (String::from_utf8_lossy(&out.stdout).split('\0'))
        .filter_map(|c| {
            let (sha, rest) = c.split_once('\n')?;
            let (at, message) = rest.split_once('\n')?;
            Some(Commit::new(sha, at.parse().ok(), message))
        })
        .collect()
}

fn fail(why: &dyn std::fmt::Display) -> ! {
    eprintln!("yoke-commit-sessions: {why}");
    std::process::exit(2)
}
