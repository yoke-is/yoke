//! Ending an agent's whole process tree. An agent starts as the leader of its own session, so
//! everything it starts shares that session unless it calls `setsid` itself; one that does is
//! still found through its parent. The tree is frozen with SIGSTOP before it is killed, so
//! nothing in it can start a new process between the walk and the kill.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

/// One process: its id, its parent's, and its session's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Proc {
    pub pid: i32,
    pub ppid: i32,
    pub sid: i32,
}

/// Every process this account can see.
#[cfg(target_os = "macos")]
pub fn snapshot() -> Vec<Proc> {
    let mut pids = vec![0i32; 4096];
    let n = loop {
        let bytes = (pids.len() * std::mem::size_of::<i32>()) as libc::c_int;
        // SAFETY: the buffer holds `bytes` bytes; the call writes at most that many.
        let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        if n < 0 {
            return Vec::new();
        }
        if (n as usize) < pids.len() {
            break n as usize;
        }
        pids.resize(pids.len() * 2, 0);
    };
    pids[..n]
        .iter()
        .filter(|&&pid| pid > 0)
        .filter_map(|&pid| {
            // SAFETY: a zeroed proc_bsdinfo is valid plain data, and proc_pidinfo writes at most
            // its size.
            let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
            let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
            let got = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDTBSDINFO,
                    0,
                    (&mut info as *mut libc::proc_bsdinfo).cast(),
                    size,
                )
            };
            // SAFETY: getsid has no preconditions.
            let sid = unsafe { libc::getsid(pid) };
            (got == size).then_some(Proc {
                pid,
                ppid: info.pbi_ppid as i32,
                sid,
            })
        })
        .collect()
}

/// Every process, from `/proc/<pid>/stat`: after the name come state, ppid, pgrp and session.
#[cfg(not(target_os = "macos"))]
pub fn snapshot() -> Vec<Proc> {
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    dir.flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<i32>().ok())
        .filter_map(|pid| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let rest = &stat[stat.rfind(')')? + 1..];
            let f: Vec<&str> = rest.split_whitespace().collect();
            Some(Proc {
                pid,
                ppid: f.get(1)?.parse().ok()?,
                sid: f.get(3)?.parse().ok()?,
            })
        })
        .collect()
}

/// `known` and everything descended from it or in session `sid`, from one snapshot.
pub fn walk(procs: &[Proc], sid: i32, known: &BTreeSet<i32>) -> BTreeSet<i32> {
    let mut tree: BTreeSet<i32> = known.clone();
    tree.extend(procs.iter().filter(|p| p.sid == sid).map(|p| p.pid));
    loop {
        let more: Vec<i32> = procs
            .iter()
            .filter(|p| !tree.contains(&p.pid) && tree.contains(&p.ppid))
            .map(|p| p.pid)
            .collect();
        if more.is_empty() {
            return tree;
        }
        tree.extend(more);
    }
}

fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists and may be signalled.
    unsafe { libc::kill(pid, 0) == 0 }
}

fn signal(pids: &BTreeSet<i32>, sig: libc::c_int) {
    for &pid in pids {
        // Never this process or a group: only a pid found in the agent's tree.
        if pid > 1 && pid != std::process::id() as i32 {
            // SAFETY: kill only sends a signal.
            unsafe { libc::kill(pid, sig) };
        }
    }
}

/// Freeze the tree of `root` (the leader of session `root`): walk and SIGSTOP until a walk finds
/// nothing new. Returns every process in it.
fn freeze(root: i32, known: &BTreeSet<i32>) -> BTreeSet<i32> {
    let mut tree = known.clone();
    tree.insert(root);
    for _ in 0..50 {
        let next = walk(&snapshot(), root, &tree);
        signal(&next, libc::SIGSTOP);
        let grew = next.len() > tree.len();
        tree = next;
        if !grew {
            break;
        }
    }
    tree.retain(|&p| alive(p));
    tree
}

/// End the agent whose root process `root` leads its own session: SIGTERM to the whole tree and
/// up to `grace` to exit, then freeze and SIGKILL whatever is left, including anything it
/// started meanwhile. Whether every process in the tree is gone.
pub fn end(root: i32, grace: Duration) -> bool {
    let tree = freeze(root, &BTreeSet::new());
    signal(&tree, libc::SIGTERM);
    signal(&tree, libc::SIGCONT);
    let until = Instant::now() + grace;
    while Instant::now() < until && tree.iter().any(|&p| alive(p)) {
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut left = freeze(root, &tree);
    for _ in 0..50 {
        signal(&left, libc::SIGKILL);
        std::thread::sleep(Duration::from_millis(20));
        left = freeze(root, &left);
        // A killed child stays a zombie until its parent reaps it; a zombie runs nothing.
        left.retain(|&p| !zombie(p));
        if left.is_empty() {
            return true;
        }
    }
    false
}

/// Whether `pid` has exited and waits only to be reaped.
pub fn zombie(pid: i32) -> bool {
    #[cfg(target_os = "macos")]
    {
        // SAFETY: as in `snapshot`.
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let got = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                (&mut info as *mut libc::proc_bsdinfo).cast(),
                size,
            )
        };
        // SZOMB is 5 in <sys/proc.h>.
        got == size && info.pbi_status == 5
    }
    #[cfg(not(target_os = "macos"))]
    {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| {
            s.rfind(')')
                .and_then(|i| s[i + 1..].split_whitespace().next().map(|st| st == "Z"))
                .unwrap_or(false)
        })
    }
}

/// Whether `pid` is in the session or process tree of any agent whose root is in `roots`.
pub fn in_any(pid: i32, roots: &[i32]) -> bool {
    if roots.is_empty() {
        return false;
    }
    let procs = snapshot();
    roots
        .iter()
        .any(|&r| walk(&procs, r, &BTreeSet::from([r])).contains(&pid))
}

/// Whether any process of session `sid` still runs.
pub fn session_runs(sid: i32) -> bool {
    snapshot().iter().any(|p| p.sid == sid && !zombie(p.pid))
}

/// Whether `pid` runs and isn't a zombie.
pub fn running(pid: i32) -> bool {
    alive(pid) && !zombie(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_walk_takes_the_session_and_every_descendant_and_nothing_else() {
        let p = |pid, ppid, sid| Proc { pid, ppid, sid };
        let procs = [
            p(10, 1, 10),  // the agent, leading session 10
            p(11, 10, 10), // its shell
            p(12, 1, 10),  // a double-forked child, adopted by launchd, still in session 10
            p(13, 11, 13), // a child that called setsid
            p(14, 13, 13), // ...and its own child
            p(20, 1, 20),  // another agent
            p(21, 20, 20),
        ];
        let tree = walk(&procs, 10, &BTreeSet::from([10]));
        assert_eq!(tree, BTreeSet::from([10, 11, 12, 13, 14]));
    }
}
