//! Ending an agent's whole process tree. An agent starts as the leader of its own session, so
//! everything it starts shares that session unless it calls `setsid` itself; one that does is
//! still found through its parent. One that also leaves its parent (a double fork) is found by
//! the `YOKE_AGENT` tag the agent started with, which every process it starts inherits unless it
//! clears it. Each spawn gets a tag of its own, so another node's agent, or an earlier agent with
//! the same id, is never taken for this one. macOS hides the environment of Apple's own programs
//! (`sh`, `perl`, `sleep`) from other processes, so an escaped one of those isn't found; the
//! node's socket refuses them all instead. Agents run as the person, so none of this is a
//! boundary against one that sets out to escape. The tree is frozen with SIGSTOP before it is
//! killed, so nothing in it can start a new process between the walk and the kill.

use std::cell::{OnceCell, RefCell};
use std::collections::BTreeSet;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// One process: its id, its parent's, its session's, when it started, and its `YOKE_AGENT` tag,
/// read from its environment only when asked for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proc {
    pub pid: i32,
    pub ppid: i32,
    pub sid: i32,
    pub start: u64,
    tag: OnceCell<Option<String>>,
}

impl Proc {
    pub fn new(pid: i32, ppid: i32, sid: i32, start: u64) -> Proc {
        Proc {
            pid,
            ppid,
            sid,
            start,
            tag: OnceCell::new(),
        }
    }

    /// A process with a known tag, as a test describes one.
    #[cfg(test)]
    pub fn tagged(pid: i32, ppid: i32, sid: i32, start: u64, tag: Option<&str>) -> Proc {
        Proc {
            tag: OnceCell::from(tag.map(str::to_string)),
            ..Proc::new(pid, ppid, sid, start)
        }
    }

    /// The tag of the agent spawn this process was started for, if any.
    pub fn tag(&self) -> Option<&str> {
        self.tag.get_or_init(|| tag_of(self.pid)).as_deref()
    }
}

/// The environment variable that holds the tag of the agent spawn a process was started for.
pub const AGENT_VAR: &str = "YOKE_AGENT";

/// The value of [`AGENT_VAR`] in a process's environment, a list of `KEY=value` strings.
fn agent_in<'a>(mut environ: impl Iterator<Item = &'a [u8]>) -> Option<String> {
    environ
        .find_map(|kv| kv.strip_prefix(AGENT_VAR.as_bytes())?.strip_prefix(b"="))
        .map(|v| String::from_utf8_lossy(v).into_owned())
}

/// Whether `pid` descends from an app in launchd's own session that was started with `tag`: one
/// an agent opened with `open`, which hands the app the agent's environment. What that app starts
/// is the person's, as the app is, even in a session of its own (an integrated terminal's shell).
/// So an agent can keep work out of Stop's reach under an app it opened, as it already could in
/// the app itself: like the rest of the walk, this is no boundary against an agent that sets out to
/// escape. It reads the live parents, so once the app quits, what it started (now launchd's child)
/// counts as the agent's again. `parent` gives a process's parent and session; `tag_of` reads a
/// process's tag.
#[cfg(any(target_os = "macos", test))]
fn opened_by_app(
    pid: i32,
    tag: &str,
    parent: impl Fn(i32) -> Option<(i32, i32)>,
    mut tag_of: impl FnMut(i32) -> Option<String>,
) -> bool {
    let mut up = parent(pid).map(|(up, _)| up);
    // A bound, since a pid given out again mid-walk could make a loop.
    for _ in 0..64 {
        let Some(at) = up.filter(|&p| p > 1) else {
            return false;
        };
        let above = parent(at);
        if above.is_some_and(|(_, sid)| sid == 1) && tag_of(at).as_deref() == Some(tag) {
            return true;
        }
        up = above.map(|(up, _)| up);
    }
    false
}

/// The tag `pid` was started with, from the environment it was started with, read into `buf`.
/// None when it names none or can't be read (another account's process, or one gone), and for an
/// app in launchd's own session, or anything such an app started with the tag: `open` hands the
/// agent's environment to an app it starts, but the app is the person's.
#[cfg(target_os = "macos")]
fn tag_of_with(pid: i32, buf: &mut Vec<u8>) -> Option<String> {
    // SAFETY: getsid has no preconditions.
    if unsafe { libc::getsid(pid) } == 1 {
        return None;
    }
    let tag = env_tag(pid, buf)?;
    let parent = |p| info(p).map(|i| (i.ppid, i.sid));
    (!opened_by_app(pid, &tag, parent, |p| env_tag(p, buf))).then_some(tag)
}

/// The tag in `pid`'s environment, read into `buf`, wherever the process runs.
#[cfg(target_os = "macos")]
fn env_tag(pid: i32, buf: &mut Vec<u8>) -> Option<String> {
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
    // argc, the executable's path, NUL padding, argc arguments, then the environment. A process
    // that set its title leaves empty strings before the environment, so one doesn't end it.
    let data = &buf[..len];
    let argc = i32::from_ne_bytes(data[..4].try_into().ok()?).max(0) as usize;
    let mut items = data[4..].split(|&b| b == 0);
    items.next()?;
    agent_in(items.skip_while(|i| i.is_empty()).skip(argc))
}

#[cfg(not(target_os = "macos"))]
fn tag_of_with(pid: i32, _: &mut Vec<u8>) -> Option<String> {
    agent_in(
        std::fs::read(format!("/proc/{pid}/environ"))
            .ok()?
            .split(|&b| b == 0),
    )
}

thread_local! {
    /// The buffer environments are read into, as big as the kernel's argument limit.
    static ARGS: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// The tag of the agent spawn `pid` was started for, if any.
pub fn tag_of(pid: i32) -> Option<String> {
    ARGS.with(|buf| tag_of_with(pid, &mut buf.borrow_mut()))
}

#[cfg(test)]
pub(super) type Listing = fn() -> Option<Vec<Proc>>;

#[cfg(test)]
thread_local! {
    /// What [`listed`] answers on this test's thread, when set.
    static LISTING: std::cell::Cell<Option<Listing>> = const { std::cell::Cell::new(None) };
}

/// Run `f` with [`listed`] answering `listing` on this thread, and the real listing back after it
/// even when it panics, since a test's clean-up lists processes too.
#[cfg(test)]
pub(super) fn with_listing(listing: Listing, f: impl FnOnce()) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            LISTING.set(None);
        }
    }
    let _reset = Reset;
    LISTING.set(Some(listing));
    f();
}

/// Every process this account can see; nothing when the kernel won't list them.
pub fn snapshot() -> Vec<Proc> {
    listed().unwrap_or_default()
}

/// Every process this account can see, or None when the kernel won't list them.
pub fn listed() -> Option<Vec<Proc>> {
    #[cfg(test)]
    if let Some(listed) = LISTING.get() {
        return listed();
    }
    listing(pids()?.into_iter().filter_map(info).collect())
}

/// `procs` as the kernel listed them, or None when there are none: a real listing holds at least
/// this process, and macOS answers 0, not an error, when it can't list them.
fn listing(procs: Vec<Proc>) -> Option<Vec<Proc>> {
    (!procs.is_empty()).then_some(procs)
}

/// Add to `procs`, a listing, each process it skipped that `info` reads now, and say whether that
/// leaves none out: false when a pid that runs still can't be read, or the pids can't be listed.
pub fn fill_in(procs: &mut Vec<Proc>, info: impl Fn(i32) -> Option<Proc>) -> bool {
    left_out(procs, info).is_some_and(|unread| unread.is_empty())
}

/// [`fill_in`], answering which pids run and still can't be read, or None when the pids can't be
/// listed. One is usually exiting, so it is read again a few times first. An exiting process can
/// also be read with no session, which is no reading.
fn left_out(procs: &mut Vec<Proc>, info: impl Fn(i32) -> Option<Proc>) -> Option<Vec<i32>> {
    procs.retain(|p| p.sid >= 0);
    let mut unread = Vec::new();
    for tries in 1..=LISTING_TRIES {
        let pids = pids().filter(|p| !p.is_empty())?;
        let read: BTreeSet<i32> = procs.iter().map(|p| p.pid).collect();
        unread.clear();
        for pid in pids.into_iter().filter(|p| !read.contains(p)) {
            match info(pid).filter(|p| p.sid >= 0) {
                Some(p) => procs.push(p),
                None if running(pid) => unread.push(pid),
                None => {}
            }
        }
        if unread.is_empty() {
            break;
        }
        if tries < LISTING_TRIES {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    Some(unread)
}

/// When `pid` started, as the kernel keeps it: two processes that had the same pid started at
/// different times.
pub fn started(pid: i32) -> Option<u64> {
    info(pid).map(|p| p.start)
}

#[cfg(target_os = "macos")]
fn pids() -> Option<Vec<i32>> {
    let mut pids = vec![0i32; 4096];
    let n = loop {
        let bytes = (pids.len() * std::mem::size_of::<i32>()) as libc::c_int;
        // SAFETY: the buffer holds `bytes` bytes; the call writes at most that many.
        let n = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
        if n < 0 {
            return None;
        }
        if (n as usize) < pids.len() {
            break n as usize;
        }
        pids.resize(pids.len() * 2, 0);
    };
    pids.truncate(n);
    pids.retain(|&pid| pid > 0);
    Some(pids)
}

/// `pid` as a listing holds it, or None when it has gone or can't be read.
#[cfg(target_os = "macos")]
pub fn info(pid: i32) -> Option<Proc> {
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
    if got != size {
        // The kernel gives this only for this user's own processes; one run as another user
        // (through sudo) is still the agent's, so it is listed from what is open to anyone.
        return across_users(pid, sid);
    }
    Some(Proc::new(
        pid,
        info.pbi_ppid as i32,
        sid,
        info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec,
    ))
}

/// `pid` as any user may read it: its parent from its short BSD info, and when it started from
/// its kinfo_proc, whose extern_proc starts with that time (a timeval, in a union).
#[cfg(target_os = "macos")]
fn across_users(pid: i32, sid: i32) -> Option<Proc> {
    // SAFETY: a zeroed proc_bsdshortinfo is valid plain data, and proc_pidinfo writes at most
    // its size.
    let mut short: libc::proc_bsdshortinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdshortinfo>() as libc::c_int;
    let got = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDT_SHORTBSDINFO,
            0,
            (&mut short as *mut libc::proc_bsdshortinfo).cast(),
            size,
        )
    };
    let (buf, len) = kinfo(pid)?;
    if got != size || len < 12 {
        return None;
    }
    let secs = i64::from_ne_bytes(buf[0..8].try_into().ok()?);
    let usecs = i32::from_ne_bytes(buf[8..12].try_into().ok()?);
    let start = u64::try_from(secs).ok()? * 1_000_000 + u64::try_from(usecs).ok()?;
    Some(Proc::new(pid, short.pbsi_ppid as i32, sid, start))
}

/// `pid`'s kinfo_proc from sysctl, which libc doesn't declare, and how many bytes it holds.
#[cfg(target_os = "macos")]
fn kinfo(pid: i32) -> Option<([u8; 1024], usize)> {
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
    // A pid that has gone answers with no bytes.
    (r == 0 && size > 0).then_some((buf, size))
}

#[cfg(not(target_os = "macos"))]
fn pids() -> Option<Vec<i32>> {
    let dir = std::fs::read_dir("/proc").ok()?;
    Some(
        dir.flatten()
            .filter_map(|e| e.file_name().to_str()?.parse::<i32>().ok())
            .collect(),
    )
}

/// From `/proc/<pid>/stat`: after the name come state, ppid, pgrp and session, and the start
/// time is the 20th field after it.
#[cfg(not(target_os = "macos"))]
pub fn info(pid: i32) -> Option<Proc> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest = &stat[stat.rfind(')')? + 1..];
    let f: Vec<&str> = rest.split_whitespace().collect();
    Some(Proc::new(
        pid,
        f.get(1)?.parse().ok()?,
        f.get(3)?.parse().ok()?,
        f.get(19)?.parse().ok()?,
    ))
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

/// `known` and everything descended from it, in session `sid` or started with `tag`, from one
/// snapshot. Only processes not found otherwise have their environment read.
pub fn walk(procs: &[Proc], sid: i32, tag: Option<&str>, known: &BTreeSet<i32>) -> BTreeSet<i32> {
    let mut tree: BTreeSet<i32> = known.clone();
    tree.extend(procs.iter().filter(|p| p.sid == sid).map(|p| p.pid));
    descend(procs, &mut tree);
    if let Some(tag) = tag {
        let tagged: Vec<i32> = procs
            .iter()
            .filter(|p| !tree.contains(&p.pid) && p.tag() == Some(tag))
            .map(|p| p.pid)
            .collect();
        tree.extend(tagged);
        descend(procs, &mut tree);
    }
    tree
}

/// Add to `tree` everything descended from it.
fn descend(procs: &[Proc], tree: &mut BTreeSet<i32>) {
    loop {
        let more: Vec<i32> = procs
            .iter()
            .filter(|p| !tree.contains(&p.pid) && tree.contains(&p.ppid))
            .map(|p| p.pid)
            .collect();
        if more.is_empty() {
            return;
        }
        tree.extend(more);
    }
}

/// Whether `pid` exists. One this user may not signal (run as another user, as through `sudo`)
/// exists too, so a Stop never counts it as ended.
fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists and may be signalled.
    let signalled = unsafe { libc::kill(pid, 0) } == 0;
    signalled || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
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

/// How many listings in a row may fail before [`freeze`] goes on with what it has found, and how
/// many times [`left_out`] reads what a listing skipped.
const LISTING_TRIES: u32 = 5;

/// Freeze the tree of the agent spawn tagged `tag` whose root is `root` (the leader of session
/// `root`): walk and SIGSTOP until a walk finds nothing new. Returns every process in it, and
/// whether the last walk had a listing to go by. A failed listing is read again a few times: what
/// is found so far is frozen, so waiting loses nothing, and ending it first could leave a child of
/// it with nothing that leads to it.
fn freeze(
    procs: &dyn Fn() -> Option<Vec<Proc>>,
    root: i32,
    tag: Option<&str>,
    known: &BTreeSet<i32>,
) -> (BTreeSet<i32>, bool) {
    let mut tree = known.clone();
    tree.insert(root);
    let mut failed = 0;
    for _ in 0..50 {
        let Some(procs) = procs() else {
            signal(&tree, libc::SIGSTOP);
            failed += 1;
            if failed == LISTING_TRIES {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
            continue;
        };
        failed = 0;
        let next = walk(&procs, root, tag, &tree);
        signal(&next, libc::SIGSTOP);
        let grew = next.len() > tree.len();
        tree = next;
        if !grew {
            break;
        }
    }
    tree.retain(|&p| alive(p));
    (tree, failed == 0)
}

/// End the agent spawn tagged `tag`, whose root process `root` leads its own session (with no
/// tag, by its session and descendants alone, reading no environment): SIGTERM to the whole tree
/// and up to `grace` to exit, then freeze and SIGKILL whatever is left, including anything it
/// started meanwhile. Whether every process in the tree is gone; false too when the processes
/// couldn't be listed, since one it never saw may still run. Such a one may be found only through
/// its parent, so then the tree is left frozen, for a later call to find and end whole: a frozen
/// parent can't exit by itself and take that link with it (a signal can still kill it). Only what no
/// longer leads back to the agent is killed at once, since a later call couldn't find it: for a
/// `root` found by its tag, that includes what is left untagged in its session once it has ended.
pub fn end(root: i32, tag: Option<&str>, grace: Duration) -> bool {
    reading_all(&listed, &info, |procs| {
        end_from(procs, root, tag, grace, false)
    })
}

/// [`end`], for a `root` that is the agent's own process, the one saved with it: a later Stop
/// starts from its session even once it has ended.
pub fn end_own(root: i32, tag: Option<&str>, grace: Duration) -> bool {
    reading_all(&listed, &info, |procs| end_in(procs, root, tag, grace))
}

/// Whether `end` ended everything, given what `listed` lists with what it skipped read from
/// `info`. Not when a process that couldn't be read for one of those listings still runs after:
/// nothing showed whether it was the agent's.
fn reading_all(
    listed: &dyn Fn() -> Option<Vec<Proc>>,
    info: &dyn Fn(i32) -> Option<Proc>,
    end: impl FnOnce(&dyn Fn() -> Option<Vec<Proc>>) -> bool,
) -> bool {
    let unread = RefCell::new(BTreeSet::new());
    let ended = end(&|| {
        let mut procs = listed()?;
        unread.borrow_mut().extend(left_out(&mut procs, info)?);
        Some(procs)
    });
    ended && !unread.into_inner().into_iter().any(running)
}

/// [`end_own`], walking the processes `procs` lists.
fn end_in(
    procs: &dyn Fn() -> Option<Vec<Proc>>,
    root: i32,
    tag: Option<&str>,
    grace: Duration,
) -> bool {
    end_from(procs, root, tag, grace, true)
}

/// [`end`] and [`end_own`]: `own` is whether `root` is the agent's own process.
fn end_from(
    procs: &dyn Fn() -> Option<Vec<Proc>>,
    root: i32,
    tag: Option<&str>,
    grace: Duration,
    own: bool,
) -> bool {
    let (tree, listed) = freeze(procs, root, tag, &BTreeSet::new());
    if !listed {
        kill_unled(tree, root, tag, own);
        return false;
    }
    signal(&tree, libc::SIGTERM);
    signal(&tree, libc::SIGCONT);
    let until = Instant::now() + grace;
    while Instant::now() < until && tree.iter().any(|&p| alive(p)) {
        std::thread::sleep(Duration::from_millis(50));
    }
    let (mut left, after) = freeze(procs, root, tag, &tree);
    if !after {
        kill_unled(left, root, tag, own);
        return false;
    }
    for _ in 0..50 {
        signal(&left, libc::SIGKILL);
        std::thread::sleep(Duration::from_millis(20));
        let listed;
        (left, listed) = freeze(procs, root, tag, &left);
        // A killed child stays a zombie until its parent reaps it; a zombie runs nothing.
        left.retain(|&p| !zombie(p));
        if left.is_empty() {
            return listed;
        }
    }
    false
}

/// SIGKILL those of the frozen `tree` that a later Stop wouldn't find, by what each is now: none
/// carries `tag`, descends from one that does, or is in `root`'s session or descends from one that
/// is, where that Stop starts from there. It reads each process on its own, so it can tell while
/// processes can't be listed, and leaves one it can't read.
fn kill_unled(mut tree: BTreeSet<i32>, root: i32, tag: Option<&str>, own: bool) {
    let by_session = own || running(root);
    tree.retain(|&pid| {
        !reaches(&info, pid, &|p| {
            by_session && p.sid == root || tag.is_some() && tag_of(p.pid).as_deref() == tag
        })
    });
    signal(&tree, libc::SIGKILL);
}

/// Whether `pid` has exited and waits only to be reaped.
pub fn zombie(pid: i32) -> bool {
    #[cfg(target_os = "macos")]
    {
        // proc_pidinfo answers nothing for a zombie, so this asks sysctl for its kinfo_proc.
        // Its extern_proc starts with a union of two pointers, then p_vmspace, p_sigacts and
        // p_flag, so p_stat, a char, is byte 36 (<sys/proc.h>).
        const P_STAT: usize = 36;
        const SZOMB: u8 = 5;
        kinfo(pid).is_some_and(|(buf, size)| size > P_STAT && buf[P_STAT] == SZOMB)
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
/// whose root is in `roots`. True too when that can't be told. It reads only `pid` and what it
/// descends from, never a listing: the app's own Stop comes through this check, and has to get in
/// while this Mac's processes can't be listed.
pub fn in_any(pid: i32, roots: &[i32]) -> bool {
    tag_of(pid).is_some() || descends(&info, pid, roots)
}

/// Whether `pid`, or a process it descends from, is in the session one of `roots` leads, as each
/// root itself is, with each process read by `info`. True too when one of them can't be read.
fn descends(info: &dyn Fn(i32) -> Option<Proc>, pid: i32, roots: &[i32]) -> bool {
    if roots.is_empty() {
        return false;
    }
    reaches(info, pid, &|p| roots.contains(&p.sid))
}

/// Whether `pid`, or a process it descends from, is one `found` tells, with each process read by
/// `info`. True too when one of them can't be read.
fn reaches(info: &dyn Fn(i32) -> Option<Proc>, pid: i32, found: &dyn Fn(&Proc) -> bool) -> bool {
    let mut at = pid;
    // A chain this long is no real one: a pid given out again meanwhile closed a loop.
    for _ in 0..1000 {
        let Some(p) = info(at) else {
            return true;
        };
        if found(&p) {
            return true;
        }
        if p.pid <= 1 || p.ppid <= 0 {
            return false;
        }
        at = p.ppid;
    }
    true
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

/// Whether a process started with `tag` runs in `procs`, wherever it went. It reads
/// environments, so ask it only once nothing in the session runs.
pub fn tagged_runs(procs: &[Proc], tag: &str) -> bool {
    procs.iter().any(|p| p.tag() == Some(tag) && !zombie(p.pid))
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
/// An agent id no other run has: Stop ends every process on this Mac started for an id, including
/// those of another copy of these tests.
pub fn own_id(name: &str) -> String {
    format!("{name}-{}", crate::store::new_id())
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    #[test]
    fn the_walk_takes_the_session_every_descendant_and_the_agents_tag_and_nothing_else() {
        let p = |pid, ppid, sid| Proc {
            tag: OnceCell::from(None),
            ..Proc::new(pid, ppid, sid, 0)
        };
        let tagged = |pid, tag: &str| Proc {
            tag: OnceCell::from(Some(tag.into())),
            ..Proc::new(pid, 1, pid, 0)
        };
        let procs = [
            p(10, 1, 10),  // the agent, leading session 10
            p(11, 10, 10), // its shell
            p(12, 1, 10),  // a double-forked child, adopted by launchd, still in session 10
            p(13, 11, 13), // a child that called setsid
            p(14, 13, 13), // ...and its own child
            p(20, 1, 20),  // another agent
            p(21, 20, 20),
            tagged(15, "a1.t1"), // double-forked and setsid, adopted by launchd in a session of its own
            p(16, 15, 16),       // ...and a child of it that cleared its environment
            tagged(22, "a2.t2"), // another agent's
            tagged(23, "a1.t3"), // another spawn of an agent with the same id, here or on another node
        ];
        let tree = walk(&procs, 10, Some("a1.t1"), &BTreeSet::from([10]));
        assert_eq!(tree, BTreeSet::from([10, 11, 12, 13, 14, 15, 16]));
        let untagged = walk(&procs, 10, None, &BTreeSet::from([10]));
        assert_eq!(untagged, BTreeSet::from([10, 11, 12, 13, 14]));
        assert!(tagged_runs(&procs, "a1.t3") && !tagged_runs(&procs, "a1"));
    }

    #[test]
    fn what_an_app_the_agent_opened_starts_is_not_the_agents() {
        // pid -> (parent, session, tag)
        let table = std::collections::BTreeMap::from([
            (1, (0, 1, None)),             // launchd
            (40, (1, 1, Some("a1.t1"))),   // an editor the agent opened with `open`
            (41, (40, 41, Some("a1.t1"))), // its terminal's shell, in a session of its own
            (42, (41, 41, Some("a1.t1"))), // a command the person runs there
            (50, (1, 1, None)),            // Terminal, which the person opened
            (51, (50, 51, Some("a1.t1"))), // a shell there that exported the tag
            (60, (1, 1, Some("a2.t2"))),   // an app another agent opened
            (61, (60, 61, Some("a1.t1"))), // something this agent started under it
            (70, (1, 70, Some("a1.t1"))),  // the agent's double-forked child, adopted by launchd
            (71, (70, 71, Some("a1.t1"))), // ...and its own child
        ]);
        let parent = |p: i32| table.get(&p).map(|&(up, sid, _)| (up, sid));
        let tag_of = |p: i32| table.get(&p).and_then(|e| e.2.map(str::to_string));
        let opened = |pid| opened_by_app(pid, "a1.t1", parent, tag_of);
        assert!(opened(41));
        assert!(opened(42));
        assert!(!opened(51));
        assert!(!opened(61));
        assert!(!opened(70));
        assert!(!opened(71));
        assert!(!opened(99)); // gone
    }

    #[test]
    fn the_agent_is_read_from_the_environment_alone() {
        assert_eq!(
            agent_in(b"A=1\0YOKE_AGENT=a1\0B=2\0".split(|&b| b == 0)),
            Some("a1".into())
        );
        assert_eq!(
            agent_in(b"YOKE_AGENTS=a1\0X=YOKE_AGENT=a2\0".split(|&b| b == 0)),
            None
        );
        assert_eq!(agent_in(b"".split(|&b| b == 0)), None);
    }

    /// Start `exe` tagged as `agent`'s, in a session of its own as an agent's processes are: the
    /// tests themselves can run in launchd's, where the tag doesn't count.
    fn tagged_child(exe: &std::path::Path, agent: &str, args: &[&str]) -> std::process::Child {
        use std::os::unix::process::CommandExt;
        let mut cmd = std::process::Command::new(exe);
        cmd.args(args).env(AGENT_VAR, agent);
        // SAFETY: setsid is async-signal-safe, the only call between fork and exec.
        unsafe {
            cmd.pre_exec(|| match libc::setsid() {
                -1 => Err(std::io::Error::last_os_error()),
                _ => Ok(()),
            })
        };
        cmd.spawn().unwrap()
    }

    /// A copy of `sleep` in `dir` whose environment can be read: Apple's own programs hide theirs,
    /// and a copy signed again is not one of them.
    fn own_sleep(dir: &std::path::Path) -> std::path::PathBuf {
        let sleep = dir.join("own-sleep");
        std::fs::copy("/bin/sleep", &sleep).unwrap();
        #[cfg(target_os = "macos")]
        assert!(std::process::Command::new("codesign")
            .args(["-f", "-s", "-"])
            .arg(&sleep)
            .status()
            .unwrap()
            .success());
        sleep
    }

    #[test]
    fn a_child_started_with_yoke_agent_is_read_as_that_agents() {
        let dir = tempfile::tempdir().unwrap();
        let sleep = own_sleep(dir.path());
        let mut child = tagged_child(&sleep, "t-agent", &["30"]);
        let mut other = tagged_child(&sleep, "t-other-agent", &["30"]);
        let theirs = tag_of(child.id() as i32);
        // Read after another process's environment and its parents', into the same buffer.
        let others = tag_of(other.id() as i32);
        let refused = in_any(child.id() as i32, &[]);
        for c in [&mut child, &mut other] {
            let _ = c.kill();
            let _ = c.wait();
        }
        assert_eq!(theirs.as_deref(), Some("t-agent"));
        assert_eq!(others.as_deref(), Some("t-other-agent"));
        assert!(
            refused,
            "a process started for an agent passes the socket's check"
        );
    }

    #[test]
    fn a_killed_process_nobody_has_reaped_yet_counts_as_ended() {
        let tag = &own_id("t-zombie");
        let mut child = tagged_child("/bin/sleep".as_ref(), tag, &["60"]);
        let pid = child.id() as i32;
        let before = running(pid);
        let ended = end(pid, Some(tag), Duration::ZERO);
        let (unreaped, after) = (alive(pid), running(pid));
        let _ = child.kill();
        let _ = child.wait();
        assert!(before && unreaped);
        assert!(ended, "Stop says a killed process still runs");
        assert!(!after, "a zombie counts as running");
    }

    /// A program that sets its title as Node's `process.title` does, over its arguments with NULs
    /// after it, then writes its pid to the file its first argument names and waits.
    #[cfg(target_os = "macos")]
    fn titled_program(exe: &std::path::Path) {
        let src = exe.with_extension("c");
        std::fs::write(
            &src,
            r#"
#include <stdio.h>
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
    FILE *f = fopen(argv[1], "w");
    char *last = argv[argc - 1];
    memset(argv[0], 0, last + strlen(last) - argv[0]);
    argv[0][0] = 't';
    fprintf(f, "%d\n", getpid());
    fclose(f);
    sleep(60);
}
"#,
        )
        .unwrap();
        assert!(std::process::Command::new("cc")
            .arg("-o")
            .arg(exe)
            .arg(&src)
            .status()
            .unwrap()
            .success());
    }

    /// An agent's root that has ended, past the highest pid macOS gives out: only the tag leads to
    /// anything of that agent's.
    #[cfg(target_os = "macos")]
    const GONE: i32 = 999_999;

    fn pid_written(file: &std::path::Path) -> i32 {
        let until = Instant::now() + Duration::from_secs(30);
        loop {
            let text = std::fs::read_to_string(file).unwrap_or_default();
            if text.ends_with('\n') {
                return text.trim().parse().unwrap();
            }
            assert!(Instant::now() < until, "nothing wrote {file:?}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn another_users_process_is_listed_with_its_parent_and_start() {
        // launchd runs as root, and its parent is the kernel.
        let launchd = listed().unwrap().into_iter().find(|p| p.pid == 1);
        let launchd = launchd.expect("the listing leaves out a process of another user");
        assert_eq!(launchd.ppid, 0);
        assert!(
            launchd.start > 0,
            "no start time for another user's process"
        );
        // Read both ways, this test's own process is the same.
        let me = std::process::id() as i32;
        let (mine, sid) = (info(me).unwrap(), unsafe { libc::getsid(me) });
        let across = across_users(me, sid).unwrap();
        assert_eq!((across.ppid, across.start), (mine.ppid, mine.start));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_process_this_user_may_not_signal_keeps_the_agent_running() {
        // launchd, which this user may not signal, listed as of the ended agent's session. The
        // stand-in listing keeps the walk from the real processes, and nothing signals pid 1.
        // SAFETY: signal 0 only checks that the process exists and may be signalled.
        let refused = unsafe { libc::kill(1, 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
        assert!(refused, "this test needs a pid it may not signal");
        let listed = || Some(vec![Proc::tagged(1, 0, GONE, 0, None)]);
        let ended = end_in(&listed, GONE, None, Duration::ZERO);
        assert!(
            !ended,
            "Stop says an agent ended while one of its processes still runs"
        );
    }

    #[test]
    fn a_listing_with_nothing_in_it_is_a_failed_one() {
        assert_eq!(listing(Vec::new()), None);
        let one = vec![Proc::tagged(10, 1, 10, 0, None)];
        assert_eq!(listing(one.clone()), Some(one));
        assert!(listed().is_some_and(|l| !l.is_empty()));
    }

    /// A root leading its own session, with a child in a session of its own, so only its parent
    /// leads to it. Both have a tag, which no test here looks for. Ends what is left of both when
    /// dropped.
    struct Family {
        root: std::process::Child,
        child: i32,
        child_start: Option<u64>,
        _dir: tempfile::TempDir,
    }

    /// Perl that has its process go on when asked to end.
    const IGNORE_TERM: &str = "$SIG{TERM} = 'IGNORE'; ";

    impl Family {
        fn start() -> Family {
            Family::with("", "")
        }

        /// One whose child goes on when asked to end, and whose root doesn't.
        fn with_a_child_ignoring_term() -> Family {
            Family::with("", IGNORE_TERM)
        }

        /// One whose root runs `root` before it starts its child, which runs `child` first.
        fn with(root: &str, child: &str) -> Family {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join("pid");
            let script = &format!(
                "{root}if (my $p = fork) {{ waitpid $p, 0; sleep 60 }} else {{ {child}POSIX::setsid(); \
                 open my $f, '>', $ARGV[0]; print $f \"$$\\n\"; close $f; sleep 60 }}"
            );
            let args = ["-MPOSIX", "-e", script, file.to_str().unwrap()];
            let root = tagged_child("/usr/bin/perl".as_ref(), &own_id("t-family"), &args);
            let child = pid_written(&file);
            Family {
                root,
                child,
                child_start: started(child),
                _dir: dir,
            }
        }

        fn root(&self) -> i32 {
            self.root.id() as i32
        }
    }

    impl Drop for Family {
        fn drop(&mut self) {
            let _ = self.root.kill();
            let _ = self.root.wait();
            if started(self.child).is_some_and(|s| Some(s) == self.child_start) {
                // SAFETY: kill only sends a signal, to the child this test started.
                unsafe { libc::kill(self.child, libc::SIGKILL) };
            }
        }
    }

    /// The real listing, except that call `n`, counted from 0, fails when `fails(n)`.
    fn failing(fails: impl Fn(usize) -> bool) -> impl Fn() -> Option<Vec<Proc>> {
        let calls = std::cell::Cell::new(0);
        move || {
            let n = calls.replace(calls.get() + 1);
            if fails(n) {
                return None;
            }
            listed()
        }
    }

    /// Whether `pid` is suspended, as a frozen tree is.
    fn frozen(pid: i32) -> bool {
        let ps = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
            .unwrap();
        String::from_utf8_lossy(&ps.stdout).trim().starts_with('T')
    }

    /// Perl that has its process end by itself once [`ask_to_exit`] asked it to.
    const EXIT_WHEN_ASKED: &str = "$SIG{USR1} = sub { exit }; ";

    /// Ask `pid` to exit, as it can only while it isn't frozen, and give it time to.
    fn ask_to_exit(pid: i32) {
        signal(&[pid].into(), libc::SIGUSR1);
        std::thread::sleep(Duration::from_millis(300));
    }

    /// Whether `pid` ends within a few seconds.
    fn ends(pid: i32) -> bool {
        let until = Instant::now() + Duration::from_secs(5);
        while running(pid) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(10));
        }
        !running(pid)
    }

    #[test]
    fn a_stop_after_one_that_couldnt_list_ends_the_child_that_one_never_saw() {
        // The root ends by itself between the two Stops, if it can.
        let f = Family::with(EXIT_WHEN_ASKED, "");
        assert!(!end_in(&|| None, f.root(), None, Duration::ZERO));
        assert!(
            frozen(f.root()),
            "the root can end, and Stop lose its child"
        );
        ask_to_exit(f.root());
        assert!(running(f.child));
        assert!(end_in(&listed, f.root(), None, Duration::ZERO));
        assert!(!running(f.child), "the next Stop missed the child");
        assert!(!running(f.root()));
    }

    #[test]
    fn a_stop_after_one_whose_listings_failed_partway_ends_the_child_that_one_found() {
        let f = Family::with(EXIT_WHEN_ASKED, "");
        // The first listing shows the child; none says that it showed everything.
        assert!(!end_in(
            &failing(|n| (1..6).contains(&n)),
            f.root(),
            None,
            Duration::ZERO
        ));
        for pid in [f.root(), f.child] {
            assert!(frozen(pid), "{pid} can go on");
        }
        ask_to_exit(f.root());
        assert!(end_in(&listed, f.root(), None, Duration::ZERO));
        assert!(!running(f.child), "the next Stop missed the child");
    }

    #[test]
    fn a_stop_after_one_that_couldnt_list_before_the_kill_ends_what_that_one_found() {
        // Asked to end, the root takes a second longer than the Stop waits; its child goes on.
        let f = Family::with("$SIG{TERM} = sub { sleep 1; exit }; ", IGNORE_TERM);
        let procs = failing(|n| (2..7).contains(&n));
        assert!(!end_in(&procs, f.root(), None, Duration::from_millis(300)));
        for pid in [f.root(), f.child] {
            assert!(frozen(pid), "{pid} can go on");
        }
        std::thread::sleep(Duration::from_millis(1_500));
        assert!(end_in(&listed, f.root(), None, Duration::ZERO));
        assert!(!running(f.child), "the next Stop missed the child");
        assert!(!running(f.root()));
    }

    #[test]
    fn a_stop_that_couldnt_list_before_the_kill_ends_what_no_longer_leads_to_the_agent() {
        // The root goes on; what it started ends when asked, and leaves a child of its own that goes on.
        let between =
            "$SIG{TERM} = 'DEFAULT'; if (fork) { sleep 60; exit } $SIG{TERM} = 'IGNORE'; ";
        let f = Family::with(IGNORE_TERM, between);
        let procs = failing(|n| (2..7).contains(&n));
        assert!(!end_in(&procs, f.root(), None, Duration::from_millis(500)));
        assert!(ends(f.child), "nothing leads a later Stop to this child");
        assert!(
            running(f.root()),
            "the root may lead to what no listing showed"
        );
    }

    /// A process that carries `tag` and leads a session, and one in that session that has no tag
    /// and goes on when asked to end. The first does too when `both` do.
    #[cfg(target_os = "macos")]
    pub(in crate::yoked) fn tagged_and_untagged(
        dir: &std::path::Path,
        tag: &str,
        both: bool,
    ) -> (std::process::Child, i32) {
        // Started without the tag: macOS hides the environment of its own programs only while
        // System Integrity Protection is on. The pid is written last, once a Stop may come.
        let run = format!(
            "trap '' TERM; (unset {AGENT_VAR}; exec /bin/sleep 60) & {} echo $! > '{}'; exec '{}' 60",
            if both { "" } else { "trap - TERM;" },
            dir.join("pid").display(),
            own_sleep(dir).display()
        );
        let leader = tagged_child("/bin/sh".as_ref(), tag, &["-c", &run]);
        let member = pid_written(&dir.join("pid"));
        let until = Instant::now() + Duration::from_secs(10);
        while tag_of(leader.id() as i32).is_none() || tag_of(member).is_some() {
            assert!(Instant::now() < until, "one of the two never started");
            std::thread::sleep(Duration::from_millis(10));
        }
        (leader, member)
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_stop_that_couldnt_list_keeps_what_the_tag_still_leads_to_for_the_next_one() {
        // The listings fail before anything is asked to end, or before the kill.
        for fails in [1..6, 2..7] {
            let dir = tempfile::tempdir().unwrap();
            let tag = own_id("t-kept");
            let (mut leader, member) = tagged_and_untagged(dir.path(), &tag, true);
            let procs = failing(|n| fails.contains(&n));
            let grace = Duration::from_millis(300);
            let ended = end_in(&procs, GONE, Some(&tag), grace);
            let kept = frozen(leader.id() as i32) && frozen(member);
            let ended_next = end_in(&listed, GONE, Some(&tag), Duration::ZERO);
            let left = running(leader.id() as i32) || running(member);
            let _ = leader.kill();
            let _ = leader.wait();
            signal(&[member].into(), libc::SIGKILL);
            assert!(!ended && kept, "{fails:?}: what it left can be lost");
            assert!(ended_next && !left, "{fails:?}: the next Stop missed it");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_stop_that_couldnt_list_keeps_a_session_only_where_the_next_one_starts_from_it() {
        // The agent's own session is one the next Stop starts from. One led by something it
        // started isn't, once its leader has ended and taken the tag with it.
        for own in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let tag = own_id("t-session");
            let (mut leader, member) = tagged_and_untagged(dir.path(), &tag, false);
            let procs = failing(|n| (2..7).contains(&n));
            let root = leader.id() as i32;
            let grace = Duration::from_millis(500);
            let ended = end_from(&procs, root, Some(&tag), grace, own);
            let kept = frozen(member);
            let gone = !own && ends(member);
            let _ = leader.kill();
            let _ = leader.wait();
            signal(&[member].into(), libc::SIGKILL);
            assert!(!ended);
            assert_eq!((kept, gone), (own, !own), "own session: {own}");
        }
    }

    #[test]
    fn a_stop_that_couldnt_list_keeps_a_root_that_runs_though_it_shows_no_tag() {
        let f = Family::start();
        assert!(!end_from(&|| None, f.root(), None, Duration::ZERO, false));
        assert!(
            frozen(f.root()),
            "its child has nothing left that leads to it"
        );
    }

    #[test]
    fn a_stop_that_couldnt_list_ends_an_orphan_nothing_leads_to_any_more() {
        let mut f = Family::start();
        f.root.kill().unwrap();
        f.root.wait().unwrap();
        // Its parent ended just after the one listing that worked.
        let calls = std::cell::Cell::new(0);
        let procs = || {
            let n = calls.replace(calls.get() + 1);
            (n == 0).then(|| vec![Proc::tagged(f.child, f.root(), f.child, 0, None)])
        };
        assert!(!end_in(&procs, f.root(), None, Duration::ZERO));
        assert!(ends(f.child), "it stays frozen, and no Stop finds it");
    }

    #[test]
    fn a_stop_that_couldnt_list_once_the_agent_ended_doesnt_say_everything_did() {
        // The listings before the kill, once the agent has ended when asked to, and those after it.
        for (fails, grace) in [(1..6, 2_000), (2..usize::MAX, 0)] {
            let f = Family::start();
            // No listing shows the child, as when it started meanwhile or its parent has ended.
            let child = f.child;
            let listing = failing(|n| fails.contains(&n));
            let procs = || Some(listing()?.into_iter().filter(|p| p.pid != child).collect());
            let ended = end_in(&procs, f.root(), None, Duration::from_millis(grace));
            assert!(!running(f.root()), "{fails:?}: the agent was left running");
            assert!(
                running(f.child),
                "this test needs a child the Stop can't see"
            );
            assert!(
                !ended,
                "{fails:?}: Stop says an agent ended while its child runs"
            );
        }
    }

    #[test]
    fn a_stop_that_couldnt_list_once_the_agent_ended_still_ends_what_it_found() {
        let f = Family::with_a_child_ignoring_term();
        // The first listing finds the child and the second nothing more; then the agent ends.
        let procs = failing(|n| (2..7).contains(&n));
        let ended = end_in(&procs, f.root(), None, Duration::from_secs(2));
        assert!(
            !running(f.root()),
            "this test needs the agent to end when asked"
        );
        assert!(ends(f.child), "nothing leads a later Stop to this child");
        assert!(
            !ended,
            "Stop says all of it ended, and it couldn't list what there was"
        );
    }

    #[test]
    fn a_stop_ends_a_child_every_listing_skipped() {
        let f = Family::start();
        let skipping = || Some(listed()?.into_iter().filter(|p| p.pid != f.child).collect());
        let end = |procs: &dyn Fn() -> _| end_in(procs, f.root(), None, Duration::ZERO);
        assert!(reading_all(&skipping, &info, end));
        assert!(!running(f.root()));
        assert!(!running(f.child), "Stop says a child it never saw ended");
    }

    #[test]
    fn a_stop_never_says_everything_ended_while_a_process_it_couldnt_read_runs() {
        let f = Family::start();
        let skipping = || Some(listed()?.into_iter().filter(|p| p.pid != f.child).collect());
        let unread = |pid| info(pid).filter(|_| pid != f.child);
        let end = |procs: &dyn Fn() -> _| end_in(procs, f.root(), None, Duration::ZERO);
        assert!(!reading_all(&skipping, &unread, end));
        assert!(!running(f.root()), "the agent itself was left running");
        assert!(
            running(f.child),
            "this test needs a child the Stop can't read"
        );
    }

    #[test]
    fn a_process_that_couldnt_be_read_and_has_ended_since_leaves_nothing_running() {
        let f = Family::start();
        let skipping = || Some(listed()?.into_iter().filter(|p| p.pid != f.child).collect());
        let unread = |pid| info(pid).filter(|_| pid != f.child);
        let ended = reading_all(&skipping, &unread, |procs| {
            let ended = end_in(procs, f.root(), None, Duration::ZERO);
            signal(&[f.child].into(), libc::SIGKILL);
            let until = Instant::now() + Duration::from_secs(5);
            while running(f.child) && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(10));
            }
            ended
        });
        assert!(ended);
    }

    #[test]
    fn one_failed_listing_is_read_again_before_anything_ends() {
        // Each listing in turn, from before the first signal to after the kill.
        for at in 0..4 {
            let f = Family::start();
            // Long enough for the root to end when asked to, leaving a child nobody found.
            let grace = Duration::from_millis(500);
            let ended = end_in(&failing(|n| n == at), f.root(), None, grace);
            assert!(
                ended,
                "listing {at} failed once, and Stop says so of the agent"
            );
            assert!(!running(f.root()), "listing {at}");
            assert!(!running(f.child), "listing {at} lost the root's child");
        }
    }

    #[test]
    fn the_agent_is_frozen_while_a_failed_listing_is_read_again() {
        let f = Family::start();
        let stat = std::cell::RefCell::new(Vec::new());
        let procs = || {
            let ps = std::process::Command::new("ps")
                .args(["-o", "stat=", "-p", &f.root().to_string()])
                .output()
                .unwrap();
            stat.borrow_mut()
                .push(String::from_utf8_lossy(&ps.stdout).trim().to_string());
            if stat.borrow().len() == 1 {
                return None;
            }
            listed()
        };
        end_in(&procs, f.root(), None, Duration::ZERO);
        let stat = stat.borrow();
        assert!(
            !stat[0].starts_with('T') && stat[1].starts_with('T'),
            "{stat:?}"
        );
    }

    #[test]
    fn a_caller_is_an_agents_by_what_it_descends_from() {
        // pid -> (parent, session)
        let table = std::collections::BTreeMap::from([
            (1, (0, 1)),
            (10, (1, 10)),  // the agent
            (11, (10, 11)), // a child in a session of its own
            (12, (11, 11)), // ...and its child
            (13, (1, 10)),  // adopted by launchd, still in the agent's session
            (14, (13, 14)), // ...and its child
            (20, (1, 1)),   // the app
            (21, (20, 21)), // something the app started
            (30, (99, 30)), // its parent can't be read
            (40, (41, 40)), // a loop
            (41, (40, 41)),
        ]);
        let info = |p: i32| table.get(&p).map(|&(up, sid)| Proc::new(p, up, sid, 0));
        for pid in [10, 11, 12, 13, 14, 30, 40, 99] {
            assert!(descends(&info, pid, &[10]), "{pid} passes for the person's");
        }
        for pid in [20, 21] {
            assert!(!descends(&info, pid, &[10]), "{pid} is refused");
        }
        assert!(!descends(&info, 10, &[]));
    }

    #[test]
    fn a_real_child_of_an_agent_is_the_agents_and_this_process_isnt() {
        let f = Family::start();
        // macOS hides the tag of an Apple program such as this child, so only the walk can tell.
        assert!(in_any(f.child, &[f.root()]));
        assert!(descends(&info, f.child, &[f.root()]));
        assert!(!descends(&info, std::process::id() as i32, &[f.root()]));
    }

    #[test]
    fn a_real_child_of_an_agent_is_the_agents_while_processes_cant_be_listed() {
        let f = Family::start();
        with_listing(
            || None,
            || {
                assert!(listed().is_none());
                assert!(in_any(f.child, &[f.root()]));
            },
        );
        assert!(listed().is_some());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_process_that_set_its_title_is_still_the_agents() {
        let dir = tempfile::tempdir().unwrap();
        let (exe, file) = (dir.path().join("titled"), dir.path().join("pid"));
        titled_program(&exe);
        let args = [file.to_str().unwrap(), "run", "dev"];
        let tag = &own_id("t-titled");
        let mut child = tagged_child(&exe, tag, &args);
        let pid = pid_written(&file);
        let refused = in_any(pid, &[]);
        end(GONE, Some(tag), Duration::ZERO);
        let ended = child.try_wait().unwrap().is_some();
        let _ = child.kill();
        let _ = child.wait();
        assert!(refused, "a titled process passes the socket's check");
        assert!(ended, "a titled process outlived Stop");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_app_the_agent_opened_is_the_persons() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Opened.app");
        let contents = app.join("Contents");
        std::fs::create_dir_all(contents.join("MacOS")).unwrap();
        titled_program(&contents.join("MacOS/opened"));
        // Background only: it shows no window and no Dock icon.
        std::fs::write(
            contents.join("Info.plist"),
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>opened</string>
<key>CFBundleIdentifier</key><string>is.yoke.test.opened</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSBackgroundOnly</key><true/>
</dict></plist>"#,
        )
        .unwrap();
        let file = dir.path().join("pid");
        let args = [
            "-g",
            "-n",
            app.to_str().unwrap(),
            "--args",
            file.to_str().unwrap(),
        ];
        let tag = &own_id("t-opener");
        let mut open = tagged_child("/usr/bin/open".as_ref(), tag, &args);
        assert!(open.wait().unwrap().success());
        let pid = pid_written(&file);
        let refused = in_any(pid, &[]);
        end(GONE, Some(tag), Duration::ZERO);
        let survived = running(pid);
        // SAFETY: kill only sends a signal, to the app this test opened.
        unsafe { libc::kill(pid, libc::SIGKILL) };
        assert!(survived, "Stop ended an app the agent opened");
        assert!(!refused, "the socket refuses an app the agent opened");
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
        let p = |pid, sid, start| Proc::new(pid, 1, sid, start);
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
