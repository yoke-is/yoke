//! Who is at the other end of the app socket: whether it is Yoke's own signed app, which alone may
//! start an agent there or send one a message ([`ONLY`]). macOS answers, from the caller's code
//! signature and its open files: nothing the caller sends counts.

use std::os::unix::net::UnixStream;

/// The requests taken only from Yoke's own signed app.
pub const ONLY: &[&str] = &["agent.start", "agent.message"];

/// What any other caller is told.
pub const REFUSED: &str = "Only Yoke's own signed app can start an agent or send it a message here. If this is the Yoke app, quit it and open it again.";

/// Whether the caller on `conn` may send a request of [`ONLY`]: Yoke's app, signed by the team that
/// signed this node, or anyone when no team signed this node, as one built on a developer's Mac is,
/// since its app has no team to check either. `scripts/verify-bundle.sh` fails a release whose node
/// has no team. When the team can't be read, nobody may.
#[cfg(target_os = "macos")]
pub fn allowed(conn: &UnixStream) -> bool {
    match imp::own_team() {
        Ok(Some(team)) => is(conn, &app_of(&team)),
        Ok(None) => true,
        Err(_) => false,
    }
}

/// The node runs on Macs only.
#[cfg(not(target_os = "macos"))]
pub fn allowed(_: &UnixStream) -> bool {
    true
}

/// The code requirement only Yoke's app signed by `team` meets: its identifier, with a Developer ID
/// of that team. The programs beside it in the bundle have identifiers of their own.
/// `scripts/verify-bundle.sh` fails a release whose app doesn't meet it.
#[cfg(target_os = "macos")]
pub fn app_of(team: &str) -> String {
    format!(
        r#"identifier "is.yoke.app" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "{team}""#
    )
}

#[cfg(target_os = "macos")]
pub use imp::is;
#[cfg(all(test, target_os = "macos"))]
pub use imp::{own_team, signed_word};

#[cfg(target_os = "macos")]
mod imp {
    use core_foundation::base::TCFType;
    use core_foundation::data::CFData;
    use security_framework::os::macos::code_signing::{
        Flags, GuestAttributes, SecCode, SecRequirement,
    };
    use std::io;
    use std::os::fd::AsRawFd;
    use std::os::unix::net::UnixStream;

    /// The team that signed this process, as the kernel took it at launch, whatever became of its
    /// file since. None for an ad hoc signature, as the linker gives, or none at all: the kernel
    /// doesn't say of a running process that its signature is ad hoc, only that it has no team.
    pub fn own_team() -> io::Result<Option<String>> {
        const CS_OPS_TEAMID: libc::c_uint = 14;
        const CS_SIGNED: u32 = 0x2000_0000;
        let pid = std::process::id() as i32;
        if super::super::call::signing_flags(pid).is_some_and(|f| f & CS_SIGNED == 0) {
            return Ok(None);
        }
        let team = signed_word(pid, CS_OPS_TEAMID)?;
        // Only what can't end the quoted string it goes in.
        match team {
            Some(t) if !t.bytes().all(|b| b.is_ascii_alphanumeric()) => {
                Err(io::ErrorKind::InvalidData.into())
            }
            team => Ok(team),
        }
    }

    /// The text the kernel holds for `op` about `pid`'s signature: two 32-bit words come first, and
    /// a NUL ends it. None when the signature has no such text.
    pub fn signed_word(pid: i32, op: libc::c_uint) -> io::Result<Option<String>> {
        let mut blob = [0u8; 256];
        match super::super::call::csops(pid, op, &mut blob) {
            Ok(()) => {}
            Err(e) if e.raw_os_error() == Some(libc::ENOENT) => return Ok(None),
            Err(e) => return Err(e),
        }
        let word: Vec<u8> = blob[8..].iter().copied().take_while(|b| *b != 0).collect();
        match String::from_utf8(word) {
            Ok(w) if !w.is_empty() => Ok(Some(w)),
            _ => Err(io::ErrorKind::InvalidData.into()),
        }
    }

    /// An `audit_token_t`: one process and which program it runs, so a pid used again, or one that
    /// became another program, has a different one.
    type Token = [u32; 8];

    /// Whether the process at the other end meets the code requirement `requirement` and opened the
    /// connection itself.
    pub fn is(conn: &UnixStream, requirement: &str) -> bool {
        let Some(token) = peer(conn) else {
            return false;
        };
        // The sixth word is the process id. Read again last: the process checked is still the
        // connection's.
        meets(&token, requirement) && opened_it(conn, token[5] as i32) && peer(conn) == Some(token)
    }

    fn peer(conn: &UnixStream) -> Option<Token> {
        let mut token: Token = [0; 8];
        let mut len = std::mem::size_of::<Token>() as libc::socklen_t;
        // SAFETY: LOCAL_PEERTOKEN writes one audit_token_t, eight 32-bit words, into `token`, whose
        // size `len` gives.
        let r = unsafe {
            libc::getsockopt(
                conn.as_raw_fd(),
                libc::SOL_LOCAL,
                libc::LOCAL_PEERTOKEN,
                token.as_mut_ptr().cast(),
                &mut len,
            )
        };
        (r == 0 && len as usize == std::mem::size_of::<Token>()).then_some(token)
    }

    fn meets(token: &Token, requirement: &str) -> bool {
        let bytes: Vec<u8> = token.iter().flat_map(|w| w.to_ne_bytes()).collect();
        let data = CFData::from_buffer(&bytes);
        let mut who = GuestAttributes::new();
        who.set_audit_token(data.as_concrete_TypeRef());
        let Ok(requirement) = requirement.parse::<SecRequirement>() else {
            return false;
        };
        SecCode::copy_guest_with_attribues(None, &who, Flags::NONE)
            .and_then(|code| code.check_validity(Flags::NONE, &requirement))
            .is_ok()
    }

    /// Whether `pid`'s own program opened the other end of `conn`: each of its descriptors for it is
    /// closed when a process becomes another program, so none came from the program it was before or
    /// from the one that started it. What is written there is then its own.
    fn opened_it(conn: &UnixStream, pid: i32) -> bool {
        let Some(other) = socket(std::process::id() as i32, conn.as_raw_fd()).map(|s| s.peer)
        else {
            return false;
        };
        let held: Vec<Socket> = sockets(pid)
            .into_iter()
            .filter_map(|fd| socket(pid, fd))
            .filter(|s| other != 0 && s.this == other)
            .collect();
        !held.is_empty() && held.iter().all(|s| s.closes_on_exec)
    }

    /// The start of `struct socket_fdinfo` in `<sys/proc_info.h>`, and its size.
    #[repr(C)]
    struct SocketFdInfo {
        open_flags: u32,
        status: u32,
        offset: i64,
        kind: i32,
        guard_flags: u32,
        stat: [u64; 17],
        so: u64,
        pcb: u64,
        socket_type: i32,
        protocol: i32,
        family: i32,
        small: [i16; 8],
        oobmark: u32,
        buffers: [[u32; 6]; 2],
        info_kind: i32,
        reserved: u32,
        /// For a Unix socket, its peer comes first.
        peer: u64,
        rest: [u64; 65],
    }
    const _: () = assert!(std::mem::size_of::<SocketFdInfo>() == 792);

    /// One end of a connection, by the kernel's opaque handles for it and its peer.
    struct Socket {
        this: u64,
        peer: u64,
        closes_on_exec: bool,
    }

    /// `pid`'s descriptor `fd`, when it is a Unix socket.
    fn socket(pid: i32, fd: i32) -> Option<Socket> {
        const PROC_PIDFDSOCKETINFO: i32 = 3;
        const SOCKINFO_UN: i32 = 3;
        const PROC_FP_CLEXEC: u32 = 2;
        let size = std::mem::size_of::<SocketFdInfo>() as i32;
        // SAFETY: SocketFdInfo is integers only, for which zero is a value.
        let mut info: SocketFdInfo = unsafe { std::mem::zeroed() };
        // SAFETY: PROC_PIDFDSOCKETINFO writes one socket_fdinfo into `info`, whose size is passed.
        let got = unsafe {
            libc::proc_pidfdinfo(
                pid,
                fd,
                PROC_PIDFDSOCKETINFO,
                (&mut info as *mut SocketFdInfo).cast(),
                size,
            )
        };
        (got == size && info.info_kind == SOCKINFO_UN).then_some(Socket {
            this: info.so,
            peer: info.peer,
            closes_on_exec: info.status & PROC_FP_CLEXEC != 0,
        })
    }

    /// `pid`'s descriptors that are sockets.
    fn sockets(pid: i32) -> Vec<i32> {
        const PROX_FDTYPE_SOCKET: u32 = 2;
        let each = std::mem::size_of::<libc::proc_fdinfo>();
        let mut room = 1024;
        loop {
            let mut all = vec![
                libc::proc_fdinfo {
                    proc_fd: 0,
                    proc_fdtype: 0
                };
                room
            ];
            // SAFETY: PROC_PIDLISTFDS writes whole proc_fdinfo entries into `all`, whose size is passed.
            let got = unsafe {
                libc::proc_pidinfo(
                    pid,
                    libc::PROC_PIDLISTFDS,
                    0,
                    all.as_mut_ptr().cast(),
                    (room * each) as i32,
                )
            };
            let n = usize::try_from(got).unwrap_or(0) / each;
            // A full list may have been cut short.
            if n == room && room < 1 << 20 {
                room *= 4;
                continue;
            }
            all.truncate(n);
            return all
                .iter()
                .filter(|f| f.proc_fdtype == PROX_FDTYPE_SOCKET)
                .map(|f| f.proc_fd)
                .collect();
        }
    }
}
