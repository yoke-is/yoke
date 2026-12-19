//! Ending an agent's whole process tree. An agent starts as the leader of its own session, so
//! everything it starts shares that session unless it calls `setsid` itself; one that does is
//! still found through its parent. One that also leaves its parent (a double fork) is found by
//! the `YOKE_AGENT` the agent started with, which every process it starts inherits unless it
//! clears it. macOS hides the environment of Apple's own programs (`sh`, `perl`, `sleep`) from
//! other processes, so an escaped one of those isn't found; the node's socket refuses them all
//! instead. Agents run as the person, so none of this is a boundary against one that sets out to
//! escape. The tree is frozen with SIGSTOP before it is killed, so
//! nothing in it can start a new process between the walk and the kill.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

/// One process: its id, its parent's, its session's, and the agent its `YOKE_AGENT` names.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proc {
    pub pid: i32,
    pub ppid: i32,
    pub sid: i32,
    pub agent: Option<String>,
}

/// The environment variable that names the agent a process was started for.
pub const AGENT_VAR: &str = "YOKE_AGENT";

/// The value of [`AGENT_VAR`] in a process's environment: a list of `KEY=value` strings, each
/// ending in a NUL.
fn agent_in(environ: &[u8]) -> Option<String> {
    environ
        .split(|&b| b == 0)
        .find_map(|kv| kv.strip_prefix(AGENT_VAR.as_bytes())?.strip_prefix(b"="))
        .map(|v| String::from_utf8_lossy(v).into_owned())
}

/// The agent `pid` was started for, from the environment it was started with, read into `buf`.
/// None when it names none or can't be read (another account's process, or one gone).
#[cfg(target_os = "macos")]
fn agent_of_with(pid: i32, buf: &mut Vec<u8>) -> Option<String> {
    if buf.is_empty() {
        let mut max: libc::c_int = 0;
        let mut len = std::mem::size_of::<libc::c_int>();
        let mut mib = [libc::CTL_KERN, libc::KERN_ARGMAX];
        // SAFETY: KERN_ARGMAX writes one c_int into `max`, whose size `len` gives.
        let r = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                2,
                (&mut max as *mut libc::c_int).cast(),
                &mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        buf.resize(
            if r == 0 && max > 0 {
                max as usize
            } else {
                1 << 20
            },
            0,
        );
    }
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid];
    let mut len = buf.len();
    // SAFETY: the buffer holds `len` bytes; the call writes at most that many and says how many.
    let r = unsafe {
        libc::sysctl(
            mib.as_mut_ptr(),
            3,
            buf.as_mut_ptr().cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    if r != 0 || len < 4 {
        return None;
    }
    // argc, the executable's path, NUL padding, argc arguments, then the environment up to an
    // empty string.
    let data = &buf[..len];
    let argc = i32::from_ne_bytes(data[..4].try_into().ok()?).max(0) as usize;
    let mut items = data[4..].split(|&b| b == 0);
    items.next()?;
    let mut items = items.skip_while(|i| i.is_empty()).skip(argc);
    let mut environ = Vec::new();
    for kv in items.by_ref().take_while(|i| !i.is_empty()) {
        environ.extend_from_slice(kv);
        environ.push(0);
    }
    agent_in(&environ)
}

#[cfg(not(target_os = "macos"))]
fn agent_of_with(pid: i32, _: &mut Vec<u8>) -> Option<String> {
    agent_in(&std::fs::read(format!("/proc/{pid}/environ")).ok()?)
}

/// The agent `pid` was started for, if any.
pub fn agent_of(pid: i32) -> Option<String> {
    agent_of_with(pid, &mut Vec::new())
}

/// Every process this account can see.
#[cfg(target_os = "macos")]
pub fn snapshot() -> Vec<Proc> {
    let mut buf = Vec::new();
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
            (got == size).then(|| Proc {
                pid,
                ppid: info.pbi_ppid as i32,
                sid,
                agent: agent_of_with(pid, &mut buf),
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
                agent: agent_of(pid),
            })
        })
        .collect()
}

/// `known` and everything descended from it, in session `sid` or started for `agent`, from one
/// snapshot.
pub fn walk(procs: &[Proc], sid: i32, agent: &str, known: &BTreeSet<i32>) -> BTreeSet<i32> {
    let mut tree: BTreeSet<i32> = known.clone();
    tree.extend(
        procs
            .iter()
            .filter(|p| p.sid == sid || p.agent.as_deref() == Some(agent))
            .map(|p| p.pid),
    );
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

/// Freeze the tree of agent `agent` whose root is `root` (the leader of session `root`): walk and
/// SIGSTOP until a walk finds nothing new. Returns every process in it.
fn freeze(root: i32, agent: &str, known: &BTreeSet<i32>) -> BTreeSet<i32> {
    let mut tree = known.clone();
    tree.insert(root);
    for _ in 0..50 {
        let next = walk(&snapshot(), root, agent, &tree);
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

/// End agent `agent`, whose root process `root` leads its own session: SIGTERM to the whole tree
/// and up to `grace` to exit, then freeze and SIGKILL whatever is left, including anything it
/// started meanwhile. Whether every process in the tree is gone.
pub fn end(root: i32, agent: &str, grace: Duration) -> bool {
    let tree = freeze(root, agent, &BTreeSet::new());
    signal(&tree, libc::SIGTERM);
    signal(&tree, libc::SIGCONT);
    let until = Instant::now() + grace;
    while Instant::now() < until && tree.iter().any(|&p| alive(p)) {
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut left = freeze(root, agent, &tree);
    for _ in 0..50 {
        signal(&left, libc::SIGKILL);
        std::thread::sleep(Duration::from_millis(20));
        left = freeze(root, agent, &left);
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

/// Whether `pid` was started for an agent, or is in the session or process tree of any agent
/// whose root is in `roots`.
pub fn in_any(pid: i32, roots: &[i32]) -> bool {
    if agent_of(pid).is_some() {
        return true;
    }
    if roots.is_empty() {
        return false;
    }
    let procs = snapshot();
    roots
        .iter()
        .any(|&r| walk(&procs, r, "", &BTreeSet::from([r])).contains(&pid))
}

/// Whether any process of session `sid`, or started for `agent`, runs in `procs`.
pub fn runs(procs: &[Proc], sid: i32, agent: &str) -> bool {
    procs
        .iter()
        .any(|p| (p.sid == sid || p.agent.as_deref() == Some(agent)) && !zombie(p.pid))
}

/// Whether `pid` runs and isn't a zombie.
pub fn running(pid: i32) -> bool {
    alive(pid) && !zombie(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_walk_takes_the_session_every_descendant_and_the_agents_tag_and_nothing_else() {
        let p = |pid, ppid, sid| Proc {
            pid,
            ppid,
            sid,
            agent: None,
        };
        let tagged = |pid, agent: &str| Proc {
            agent: Some(agent.into()),
            ..p(pid, 1, pid)
        };
        let procs = [
            p(10, 1, 10),  // the agent, leading session 10
            p(11, 10, 10), // its shell
            p(12, 1, 10),  // a double-forked child, adopted by launchd, still in session 10
            p(13, 11, 13), // a child that called setsid
            p(14, 13, 13), // ...and its own child
            p(20, 1, 20),  // another agent
            p(21, 20, 20),
            tagged(15, "a1"), // double-forked and setsid, adopted by launchd in a session of its own
            p(16, 15, 16),    // ...and a child of it that cleared its environment
            tagged(22, "a2"), // another agent's
        ];
        let tree = walk(&procs, 10, "a1", &BTreeSet::from([10]));
        assert_eq!(tree, BTreeSet::from([10, 11, 12, 13, 14, 15, 16]));
    }

    #[test]
    fn the_agent_is_read_from_the_environment_alone() {
        assert_eq!(agent_in(b"A=1\0YOKE_AGENT=a1\0B=2\0"), Some("a1".into()));
        assert_eq!(agent_in(b"YOKE_AGENTS=a1\0X=YOKE_AGENT=a2\0"), None);
        assert_eq!(agent_in(b""), None);
    }

    #[test]
    fn a_child_started_with_yoke_agent_is_read_as_that_agents() {
        let dir = tempfile::tempdir().unwrap();
        let sleep = dir.path().join("own-sleep");
        std::fs::copy("/bin/sleep", &sleep).unwrap();
        // Apple's own programs hide their environment; a copy signed again is not one of them.
        #[cfg(target_os = "macos")]
        assert!(std::process::Command::new("codesign")
            .args(["-f", "-s", "-"])
            .arg(&sleep)
            .status()
            .unwrap()
            .success());
        let mut child = std::process::Command::new(&sleep)
            .arg("30")
            .env(AGENT_VAR, "t-agent")
            .spawn()
            .unwrap();
        let theirs = agent_of(child.id() as i32);
        let refused = in_any(child.id() as i32, &[]);
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(theirs.as_deref(), Some("t-agent"));
        assert!(
            refused,
            "a process started for an agent passes the socket's check"
        );
    }
}
