//! Ending an agent's whole process tree. An agent starts as the leader of its own session, so
//! everything it starts shares that session unless it calls `setsid` itself; one that does is
//! still found through its parent. The tree is frozen with SIGSTOP before it is killed, so
//! nothing in it can start a new process between the walk and the kill.

use std::collections::BTreeSet;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// One process: its id, its parent's, its session's, and when it started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Proc {
    pub pid: i32,
    pub ppid: i32,
    pub sid: i32,
    pub start: u64,
}

/// Every process this account can see.
pub fn snapshot() -> Vec<Proc> {
    pids().into_iter().filter_map(info).collect()
}

/// When `pid` started, as the kernel keeps it: two processes that had the same pid started at
/// different times.
pub fn started(pid: i32) -> Option<u64> {
    info(pid).map(|p| p.start)
}

#[cfg(target_os = "macos")]
fn pids() -> Vec<i32> {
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
    pids.truncate(n);
    pids.retain(|&pid| pid > 0);
    pids
}

#[cfg(target_os = "macos")]
fn info(pid: i32) -> Option<Proc> {
    // SAFETY: a zeroed proc_bsdinfo is valid plain data, and proc_pidinfo writes at most its size.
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
        start: info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
    })
}

#[cfg(not(target_os = "macos"))]
fn pids() -> Vec<i32> {
    let Ok(dir) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    dir.flatten()
        .filter_map(|e| e.file_name().to_str()?.parse::<i32>().ok())
        .collect()
}

/// From `/proc/<pid>/stat`: after the name come state, ppid, pgrp and session, and the start
/// time is the 20th field after it.
#[cfg(not(target_os = "macos"))]
fn info(pid: i32) -> Option<Proc> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = &stat[stat.rfind(')')? + 1..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    Some(Proc {
        pid,
        ppid: f.get(1)?.parse().ok()?,
        sid: f.get(3)?.parse().ok()?,
        start: f.get(19)?.parse().ok()?,
    })
}

/// This boot of the machine's own id, or None when it can't be read. Nothing started under
/// another one still runs, whatever pid it had.
pub fn boot_id() -> Option<&'static str> {
    static BOOT: OnceLock<Option<String>> = OnceLock::new();
    BOOT.get_or_init(read_boot_id).as_deref()
}

#[cfg(target_os = "macos")]
fn read_boot_id() -> Option<String> {
    let mut buf = [0u8; 64];
    let mut len = buf.len();
    // SAFETY: the name is NUL-terminated, and the call writes at most `len` bytes into `buf`.
    let r = unsafe {
        libc::sysctlbyname(
            c"kern.bootsessionuuid".as_ptr(),
            buf.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if r != 0 {
        return None;
    }
    let id = String::from_utf8_lossy(&buf[..len.min(buf.len())]);
    let id = id.trim_end_matches('\0').trim();
    (!id.is_empty()).then(|| id.to_owned())
}

#[cfg(not(target_os = "macos"))]
fn read_boot_id() -> Option<String> {
    let id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
    let id = id.trim();
    (!id.is_empty()).then(|| id.to_owned())
}

/// Whether a process saved under boot `saved` belongs to an earlier boot than this one. One saved
/// with no boot, or while this boot's id can't be read, is taken as this boot's.
pub fn earlier_boot(saved: Option<&str>, now: Option<&str>) -> bool {
    matches!((saved, now), (Some(s), Some(n)) if s != n)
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
        // proc_pidinfo answers nothing for a zombie, so this asks sysctl for its kinfo_proc,
        // which libc doesn't declare. Its extern_proc starts with a union of two pointers, then
        // p_vmspace, p_sigacts and p_flag, so p_stat, a char, is byte 36 (<sys/proc.h>).
        const P_STAT: usize = 36;
        const SZOMB: u8 = 5;
        let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
        let mut buf = [0u8; 1024];
        let mut size = buf.len();
        // SAFETY: the buffer holds `size` bytes; sysctl writes at most that many.
        let r = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                4,
                buf.as_mut_ptr().cast(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        r == 0 && size > P_STAT && buf[P_STAT] == SZOMB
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

/// Whether any process of session `sid` still runs, in `procs`, as the session of a leader that
/// started at `leader_start` (when known). A process that now has the leader's pid but started at
/// another time means the leader's session emptied and its id was given out again: the kernel
/// doesn't give out a pid that is still a session's id. A new session led by that process isn't
/// the leader's.
pub fn session_runs(procs: &[Proc], sid: i32, leader_start: Option<u64>) -> bool {
    if recycled(procs, sid, leader_start) {
        return false;
    }
    procs.iter().any(|p| p.sid == sid && !zombie(p.pid))
}

/// Whether `pid`, in `procs`, runs, isn't a zombie and leads its own session, as the process that
/// started at `start` (when known).
pub fn leads(procs: &[Proc], pid: i32, start: Option<u64>) -> bool {
    !recycled(procs, pid, start)
        && procs
            .iter()
            .any(|p| p.pid == pid && p.sid == pid && !zombie(pid))
}

fn recycled(procs: &[Proc], pid: i32, start: Option<u64>) -> bool {
    start.is_some_and(|s| procs.iter().any(|p| p.pid == pid && p.start != s))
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
        let p = |pid, ppid, sid| Proc {
            pid,
            ppid,
            sid,
            start: 0,
        };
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

    #[test]
    fn only_a_different_boot_id_is_an_earlier_boot() {
        let now = boot_id().expect("this boot's id is readable");
        assert_eq!(boot_id(), Some(now));
        assert!(!earlier_boot(Some(now), Some(now)));
        assert!(earlier_boot(Some("an-earlier-boot"), Some(now)));
        // Saved before the boot was kept, or while it can't be read: no reason to doubt the pid.
        assert!(!earlier_boot(None, Some(now)));
        assert!(!earlier_boot(Some("an-earlier-boot"), None));
    }

    #[test]
    fn a_child_that_exited_unreaped_is_a_zombie() {
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id() as i32;
        let until = Instant::now() + Duration::from_secs(10);
        while !zombie(pid) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        let was = zombie(pid);
        child.wait().unwrap();
        assert!(was, "an exited child never read as a zombie");
        assert!(!zombie(std::process::id() as i32));
    }

    #[test]
    fn a_pid_given_to_a_process_that_started_later_isnt_the_leaders_session() {
        let me = std::process::id() as i32;
        // No process has this pid, so none of it reads as a zombie.
        let left = i32::MAX;
        let p = |pid, sid, start| Proc {
            pid,
            ppid: 1,
            sid,
            start,
        };
        // The leader, started at 100, with a child in its session.
        let ours = [p(me, me, 100), p(left, me, 120)];
        assert!(session_runs(&ours, me, Some(100)));
        assert!(leads(&ours, me, Some(100)));
        // The leader ended, leaving its child: still its session.
        assert!(session_runs(&ours[1..], me, Some(100)));
        assert!(!leads(&ours[1..], me, Some(100)));
        // Its pid now leads a session of a process that started at 500.
        let theirs = [p(me, me, 500), p(left, me, 510)];
        assert!(!session_runs(&theirs, me, Some(100)));
        assert!(!leads(&theirs, me, Some(100)));
        // With no start recorded (saved before it was), the pid is all there is to go by.
        assert!(session_runs(&theirs, me, None));
    }
}
