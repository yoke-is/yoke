//! The guest's side of a room (multiplayer, spec §6). This Mac runs no tools for
//! a joined project: it is the host's room, drawn from the frames the host
//! broadcasts (thread events, beads and agents snapshots), and its messages go
//! out as sealed `send` frames that the host turns into tickets. A Mac that hosts
//! projects of its own goes on hosting them; one that only joins runs no tools at all.
//!
//! Messages wait in a disk-backed outbox until the host acks them, so one typed
//! while offline survives a quit and goes when the room is reachable again.
//! Every unacked message is sent again on each new connection; the host dedupes
//! by message id (D15).

mod asks;

pub use asks::{AskView, Said, Taken};

use crate::canvas_room::{Cursor, Part, Seen};
use crate::chat::Event;
use crate::room::{
    Ack, Answer, Frame, GuestAsk, OwnerAsk, SharedHost, HOST, NOT_A_MESSAGE, VIEWER_ONLY,
};
use crate::seal::{valid_id, RoomKey, Sender};
use crate::store::{KitchenRef, Project};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tungstenite::Message;

/// No presence or other frame from the host for this long while connected:
/// "Host offline". Room contract: the host beats at most every 20 s (now 5 s,
/// `relay::PRESENCE_EVERY`), and a beat can wait behind a slow kitchen read on
/// the host's socket loop, so this allows for a late beat as well as a missed one.
pub const HOST_GONE_AFTER: Duration = Duration::from_secs(45);
/// How long before a guest tells the host again that its Yoke reads private channels: the relay
/// keeps a `dm` a day, so one said to a host that was away longer is lost.
const READS_RESEND_MS: u64 = 6 * 60 * 60 * 1000;
/// A connection that ends this soon after it was said may have lost it, so it is said again.
const READS_SURE_MS: u64 = 10_000;
/// How many private channels' frames a guest keeps unopened for keys handed later, and their
/// most bytes in all: they are saved with the room at every frame.
const SEALED_KEPT: usize = 50;
const SEALED_BYTES: usize = 1 << 20;
/// The relay's limit on a frame body, as sealed and encoded.
const BODY_MAX: usize = 256 * 1024;
/// One joined room's file, the only one an older Yoke reads; a room joined later takes it once it is
/// free. The list goes by `Joined::first_joined`, not by file.
pub(crate) const FILE: &str = "guest.json";
/// Where each other joined room is kept, as `<room>.json`.
pub(crate) const MORE: &str = "guest-rooms";
/// The folder for older copies of a joined room, from when it couldn't be opened and was joined
/// again. Nothing opens these; leaving the project deletes them.
pub(crate) const UNOPENED: &str = "guest-unopened";
/// Where hosting puts a room in `FILE` that couldn't be opened (`Guest::choose_host`).
pub(crate) const UNREADABLE: &str = "guest.unreadable.json";
const PING_EVERY: Duration = Duration::from_secs(20);
/// Sent on each `hello`: a frame of a type no relay knows, which it refuses and passes to no one.
/// The room sends what it kept right behind its `hello`, so its refusal comes after all of it; a
/// pong can come before, as the relay's socket answers a ping by itself.
const REPLAYED: &str = r#"{"type":"replayed","body":""}"#;
/// The longest a message for this person's agent waits for that refusal, from the `hello`.
const REPLAY_MOST: Duration = Duration::from_secs(5 * 60);
const DEAD_AFTER: Duration = Duration::from_secs(60);
const BACKOFF_MAX: Duration = Duration::from_secs(30);

/// What this copy of Yoke is: a host, which may be a guest in other projects too
/// (`Guest::mode_in`), only a guest, or not chosen yet.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Host,
    Guest,
    Fresh,
}

/// An earlier "Host a room", or a project list from before guests existed, makes a
/// host, whatever room it joined since. Otherwise a joined room makes a guest.
pub fn launch_mode(dir: &Path) -> Mode {
    if dir.join("mode").exists() || dir.join("projects.json").exists() {
        Mode::Host
    } else if dir.join(FILE).exists() || !more_files(dir).is_empty() {
        Mode::Guest
    } else {
        Mode::Fresh
    }
}

/// The files of the joined rooms not kept in `FILE`.
fn more_files(dir: &Path) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir.join(MORE))
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .collect();
    files.sort();
    files
}

/// The accounts that joined the rooms kept in `dir`, those that couldn't be opened included. A room
/// joined before Yoke had sign-in names a member of no account, which isn't one.
pub fn joined_as(dir: &Path) -> io::Result<Vec<String>> {
    #[derive(Deserialize)]
    struct Member {
        member: String,
    }
    let mut files = vec![dir.join(FILE), dir.join(UNREADABLE)];
    for folder in [MORE, UNOPENED] {
        match std::fs::read_dir(dir.join(folder)) {
            Ok(entries) => {
                for entry in entries {
                    files.push(entry?.path());
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    files.retain(|p| p.extension().is_some_and(|x| x == "json"));
    let mut found = Vec::new();
    for path in files {
        let words = match std::fs::read_to_string(path) {
            Ok(words) => words,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        let Member { member } = serde_json::from_str(&words)?;
        if member.starts_with("user_") {
            found.push(member);
        }
    }
    Ok(found)
}

/// What a saved room says of which project it is. Read by itself, so a file from a newer Yoke that
/// this one can't open still tells.
#[derive(Deserialize)]
struct Named {
    room: String,
    /// A project keeps its key when its host moves it to another room.
    #[serde(default)]
    key: String,
}

fn named(path: &Path) -> Option<Named> {
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// The saved rooms in `dir` that none of `open` is kept in.
fn unopened(dir: &Path, open: &[Live]) -> Vec<PathBuf> {
    let mut files = more_files(dir);
    files.push(dir.join(FILE));
    files.retain(|p| p.exists() && !open.iter().any(|l| l.path == *p));
    files
}

/// Room `id` is open: move any other saved copy of it out of the way, as it is, so a later launch
/// can't open that one instead. Every other file stays where it is, to be tried at each launch: its
/// relay may be trusted then, or a newer Yoke may read it. One that can't be read at all names no
/// room, so it stays too.
fn set_copies_aside(dir: &Path, id: &str, open: &[Live]) {
    let aside = dir.join(UNOPENED);
    for p in unopened(dir, open) {
        if named(&p).is_none_or(|n| n.room != id) {
            continue;
        }
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or(FILE);
        let moved = std::fs::create_dir_all(&aside).and_then(|()| {
            let to = std::iter::once(aside.join(name))
                .chain((2..).map(|n| aside.join(format!("{n}-{name}"))))
                .find(|to| !to.exists())
                .expect("there are only so many files, so one of these is free");
            std::fs::rename(&p, to)
        });
        if let Err(e) = moved {
            eprintln!("yoke: setting an older copy of a joined room aside: {e}");
        }
    }
}

/// The project saved as `left` was left: delete every other copy of it, with its key, whichever of
/// its rooms the copy is from.
fn delete_copies(dir: &Path, left: &Named, open: &[Live]) {
    let aside = std::fs::read_dir(dir.join(UNOPENED));
    let aside = (aside.into_iter().flatten().flatten().map(|e| e.path()))
        .chain(std::iter::once(dir.join(UNREADABLE)));
    for p in unopened(dir, open).into_iter().chain(aside) {
        let same = |n: Named| n.room == left.room || (!n.key.is_empty() && n.key == left.key);
        if named(&p).is_some_and(same) {
            if let Err(e) = std::fs::remove_file(&p) {
                eprintln!("yoke: deleting a copy of a project that was left: {e}");
            }
        }
    }
}

pub fn choose_host(dir: &Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join("mode"), "host\n")
}

/// An invite link, taken apart. `secret` is single use; `key` seals the room. A single-use
/// invite has no key but a `token`, which the guest's ask for the key proves it holds; the
/// host's app hands the key over when the host admits the guest.
#[derive(Debug, PartialEq)]
pub struct Invite {
    pub relay: String,
    pub room: String,
    pub key: Option<String>,
    pub token: Option<String>,
    pub secret: String,
    /// The project's display name from the path or an older `n=` hint.
    pub name: String,
}

/// `s` with its `%XX` escapes decoded; None when one doesn't read or the result isn't UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s.as_bytes()[i] == b'%' {
            // Two hex digits exactly: `from_str_radix` alone would also read `+1`.
            let hex = s
                .get(i + 1..i + 3)
                .filter(|h| h.bytes().all(|b| b.is_ascii_hexdigit()))?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(s.as_bytes()[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The invite among the URLs macOS opened Yoke with: the first `yoke://join/…` link
/// that reads as one. Anything else sent to the scheme is ignored.
pub fn join_link_in<'a>(urls: impl IntoIterator<Item = &'a str>) -> Option<String> {
    urls.into_iter()
        .map(str::trim)
        .find(|u| u.starts_with("yoke://join/") && parse_link(u, "").is_ok())
        .map(str::to_string)
}

/// Read invite URLs with or without the project and role before the room id.
/// The `yoke://join/…` form the join page opens uses `default_relay`. Either form may name the
/// room's relay in `&relay=`; it counts only when it is one of Yoke's own relays or
/// `default_relay`, since the person's sign-in goes to it.
pub fn parse_link(link: &str, default_relay: &str) -> Result<Invite, String> {
    let bad = || "That isn't a Yoke invite link. Paste the whole link the owner sent.".to_string();
    let (head, frag) = link.trim().split_once('#').ok_or_else(bad)?;
    // Plain http carries the invite secret and token in the clear: only to this Mac or a private network.
    let private = |host: &str| {
        let ip = host.rsplit_once(':').map_or(host, |(h, _)| h);
        ip == "localhost"
            || ip.parse::<std::net::Ipv4Addr>().is_ok_and(|a| {
                a.is_loopback()
                    || a.is_private()
                    || (a.octets()[0] == 100 && (64..128).contains(&a.octets()[1]))
            })
    };
    let (relay, path) = if let Some(rest) = head.strip_prefix("yoke://") {
        (
            default_relay.trim_end_matches('/').to_string(),
            rest.to_string(),
        )
    } else {
        let (scheme, rest) = head
            .split_once("://")
            .filter(|(s, _)| *s == "https" || *s == "http")
            .ok_or_else(bad)?;
        let (host, path) = rest.split_once('/').ok_or_else(bad)?;
        // Userinfo ("user@host") could make a public host read as a private one.
        if host.contains('@') {
            return Err(bad());
        }
        if scheme == "http" && !private(host) {
            return Err(
                "This invite link isn't secure (http). Ask the owner for an https link.".into(),
            );
        }
        (format!("{scheme}://{host}"), path.to_string())
    };
    let room = path
        .trim_end_matches('/')
        .strip_prefix("join/")
        .ok_or_else(bad)?;
    let (room, path_name) = match room.split_once('/') {
        Some((slug, rest)) => {
            let (role, room) = rest.split_once('/').ok_or_else(bad)?;
            if slug.len() > 480
                || !slug.is_ascii()
                || !matches!(
                    role,
                    "owner" | "lead" | "editor" | "collaborator" | "viewer"
                )
            {
                return Err(bad());
            }
            let project = percent_decode(slug)
                .filter(|name| {
                    !name.is_empty() && name.chars().all(|ch| ch.is_alphanumeric() || ch == '-')
                })
                .ok_or_else(bad)?;
            (room, Some(project.replace('-', " ")))
        }
        None => (room, None),
    };
    if room.len() != 32 || !room.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad());
    }
    // As the relay writes it, so a link in capitals still finds the room it names.
    let room = room.to_ascii_lowercase();
    let field = |k: &str| {
        frag.split('&')
            .find_map(|kv| kv.strip_prefix(k))
            .filter(|v| !v.is_empty())
            .map(str::to_string)
    };
    let (key, token, secret) = (field("k="), field("w="), field("i=").ok_or_else(bad)?);
    // The first non-empty `relay=`, as the join page reads it.
    let named = frag
        .split('&')
        .filter_map(|kv| kv.strip_prefix("relay="))
        .find(|v| !v.is_empty());
    let relay = match named {
        Some(r) if crate::relay::trusted(r, default_relay) => {
            r.trim_end_matches('/').to_ascii_lowercase()
        }
        _ => relay,
    };
    let key_reads = match (&key, &token) {
        (Some(k), _) => RoomKey::decode(k).is_some(),
        (None, Some(t)) => crate::keywrap::valid_token(t),
        (None, None) => false,
    };
    if !key_reads || !valid_id(&secret) {
        return Err(
            "This invite link is damaged: its key doesn't read. Ask the owner to copy it again."
                .into(),
        );
    }
    // Older links may carry a display name in the fragment.
    let name = field("n=")
        .and_then(|n| percent_decode(&n))
        .or(path_name)
        .map(|n| crate::chat::display_name(&n))
        .unwrap_or_default();
    Ok(Invite {
        relay,
        room: room.to_ascii_lowercase(),
        token: if key.is_some() { None } else { token },
        key,
        secret,
        name,
    })
}

/// Redeeming an invite on the relay as the signed-in person (`token`, a Clerk
/// access token): their member id and the name the host sees, both from Clerk.
pub trait Redeem {
    /// `asks_name`: the person is there to add a name to their account, should the relay want one
    /// before it lets them in.
    fn redeem(
        &self,
        i: &Invite,
        name: &str,
        token: &str,
        asks_name: bool,
    ) -> Result<(String, String), String>;

    /// A relay's id for this join; older relay adapters have only the member and name.
    fn redeem_join(
        &self,
        i: &Invite,
        name: &str,
        token: &str,
        asks_name: bool,
    ) -> Result<(String, String, Option<String>), String> {
        self.redeem(i, name, token, asks_name)
            .map(|(member, name)| (member, name, None))
    }
}

/// The id the ask for the room key goes by in `outgoing`'s sent set.
const KEY_ASK_ID: &str = "keyask";

/// The relay lets nobody in whose account has no name; the window asks for one and tries again.
pub const NAME_NEEDED: &str =
    "Add your name to your account before you join: people in the project see it.";
/// The relay refused the access token on redeem; the window asks the person to sign in again.
pub const REDEEM_SIGN_IN_REFUSED: &str =
    "Yoke's server didn't accept your sign-in. Sign out and log in again.";

/// The relay refused this guest's account for this room.
pub const NOT_LET_IN: &str =
    "This link can't let your Yoke account in. Ask the owner to share the project again and send you the new link.";
/// Any other answer the relay gave a redeem, in words; the code itself goes to the log.
pub const JOIN_FAILED: &str =
    "Yoke couldn't join this project just now. Try again, or ask the owner for a new link.";

pub struct RelayRedeem;

impl Redeem for RelayRedeem {
    fn redeem(
        &self,
        i: &Invite,
        name: &str,
        token: &str,
        asks_name: bool,
    ) -> Result<(String, String), String> {
        self.redeem_join(i, name, token, asks_name)
            .map(|(member, name, _)| (member, name))
    }

    fn redeem_join(
        &self,
        i: &Invite,
        name: &str,
        token: &str,
        asks_name: bool,
    ) -> Result<(String, String, Option<String>), String> {
        let url = format!("{}/api/rooms/{}/redeem", i.relay, i.room);
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(15))
            .build();
        // The relay takes the name from Clerk; `name` is only what older relays wanted.
        let mut body = serde_json::json!({"invite": i.secret, "name": name});
        if asks_name {
            body["asks_name"] = true.into();
        }
        let r = agent
            .post(&url)
            .set("Authorization", &format!("Bearer {token}"))
            .send_json(body);
        let v: serde_json::Value = match r {
            Ok(r) => r.into_json().map_err(|_| JOIN_FAILED.to_string())?,
            Err(ureq::Error::Status(code, r)) => {
                let err = r
                    .into_json::<serde_json::Value>()
                    .ok()
                    .and_then(|v| v["error"].as_str().map(str::to_string))
                    .unwrap_or_default();
                return Err(match (code, err.as_str()) {
                    (400, "bad_name") => "That name can't be used. Use 1–40 characters, on one line, without brackets.".into(),
                    (401, _) => REDEEM_SIGN_IN_REFUSED.into(),
                    // An older room that still checks the host's Clerk organization, or an
                    // account Clerk has locked: either way, a new share is what the host can do.
                    (403, "not_member") => NOT_LET_IN.into(),
                    // From a relay older than the one that lets a removed person back in on a reusable link.
                    (403, "removed") => "The owner removed you, and this link can't let you back in. Ask them for a new one.".into(),
                    (409, "is_host") => "This is your own project: open it from your projects instead.".into(),
                    (429, _) => "Too many tries just now. Wait a minute, then open the link again.".into(),
                    (409, "name_needed") => NAME_NEEDED.into(),
                    (503, "room_unavailable") => crate::relay::ROOM_UNAVAILABLE.into(),
                    (503, _) => "Yoke's sign-in service can't be reached right now. Try again in a minute.".into(),
                    (403, _) => "This invite was already used, or isn't valid. Ask the owner for a new link.".into(),
                    (410, _) => "This invite has expired. Ask the owner for a new link.".into(),
                    (404, "no_room") => "This project is no longer shared. Ask the owner for a new link.".into(),
                    _ => {
                        eprintln!("yoke: redeeming an invite: the relay answered {code} {err}");
                        JOIN_FAILED.into()
                    }
                });
            }
            Err(e) => {
                eprintln!("yoke: redeeming an invite: {e}");
                return Err(crate::relay::UNREACHABLE.into());
            }
        };
        match (v["member"].as_str(), v["name"].as_str()) {
            (Some(m), Some(n)) => Ok((
                m.into(),
                n.into(),
                v["membership"].as_str().map(str::to_owned),
            )),
            _ => Err(JOIN_FAILED.into()),
        }
    }
}

/// A message on its way to the host, kept until the host has it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Pending {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    /// A Send to agents of this canvas, which the host snapshots.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canvas: Option<crate::room::CanvasRef>,
    /// How far this window's own edits of that canvas went, which the host waits to have.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drew: Option<String>,
    /// The project's agent this asks by name; none means the Concierge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cook: Option<String>,
    /// The Owner's own agent it is for, in place of the project's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<crate::room::OwnerAgentRef>,
    /// The channel it is sent in; none for General.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<String>,
    /// That channel was private when it was written: what the host is told of that
    /// (`room::to_people`), so it stays its people's though the channel is opened, or is for others,
    /// before the host's app gets it. Empty when it was open; none from a Yoke that didn't note it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    pub at: u64,
    /// The host's last word on it; none yet means not acked.
    #[serde(default)]
    pub ack: Option<Ack>,
}

/// A joined room as kept in app support (one in `guest.json`, each other in
/// `guest-rooms/<room>.json`, mode 0600). Holds the room key: never logged, never sent anywhere but
/// the relay.
#[derive(Clone, Serialize, Deserialize)]
pub struct Joined {
    pub relay: String,
    pub room: String,
    /// Local fingerprints of former joined project references, used to rebind Mac ids.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    mac_before: Vec<String>,
    /// Empty until the host's app hands it over, for a guest who joined by a key-less link.
    key: String,
    /// The one-time secret this guest asked for the room key with, and its link's token,
    /// until the key comes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_ask: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_token: Option<String>,
    pub member: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    membership: Option<String>,
    pub name: String,
    /// The project's name from the invite link; empty when the link named none.
    #[serde(default)]
    project: String,
    #[serde(default)]
    last_seq: u64,
    #[serde(default)]
    admitted: bool,
    /// The host removed this guest, or the guest left the host's organization.
    #[serde(default)]
    removed: bool,
    /// The relay said the host removed this guest (4003; it is also `removed`), as against a
    /// 4001 "unauthorized", which a sign-in to another account also gets.
    #[serde(default)]
    revoked: bool,
    /// The host deleted the room (it is also `removed`).
    #[serde(default)]
    deleted: bool,
    /// The guest left the host's organization (it is also `removed`).
    #[serde(default)]
    left_org: bool,
    /// What the host let this guest do, as the relay's hello said.
    #[serde(default)]
    access: crate::room::RoomRole,
    /// The host's thread events by their number (`e<n>`).
    #[serde(default)]
    events: BTreeMap<u64, Event>,
    #[serde(default)]
    beads: Option<serde_json::Value>,
    #[serde(default)]
    agents: Option<serde_json::Value>,
    #[serde(default)]
    registry: Option<crate::registry::Registry>,
    #[serde(default)]
    outbox: Vec<Pending>,
    /// The host's id, as the relay stamps the `from` of its frames (from `hello`).
    #[serde(default)]
    host: Option<String>,
    /// The host moved the project to another room: where, until this app has followed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    moving: Option<Moving>,
    /// The keys of each private channel the host's app handed this person, by channel id, one
    /// per epoch, oldest first.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    channel_keys: BTreeMap<String, Vec<String>>,
    /// The channel of each event outside General, by event number: a private one's by the key
    /// that read it, any other's as the event says.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    in_channel: BTreeMap<u64, String>,
    /// The channels the host's app says this person can read; none from an older one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    shared: Option<crate::dm::SharedChannels>,
    /// `channel` frames none of those keys opened yet, oldest first, for keys handed later: the
    /// handout can come after the frames it opens. At most `SEALED_KEPT` and `SEALED_BYTES`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sealed: Vec<String>,
    /// When this app last told the host's that it can read private channels.
    #[serde(default)]
    reads_said: u64,
    /// Whether it then also said that it takes messages for this person's own agents. A room saved
    /// by a Yoke that didn't say so has no such field.
    #[serde(default)]
    asks_said: bool,
    /// When this Mac joined, the last time if it joined again; 0 from an older Yoke.
    #[serde(default)]
    joined_at: u64,
    /// When it first joined, for a room joined again in its place, which it keeps in the list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    first_joined_at: Option<u64>,
    /// A guest token: only a room joined before Clerk sign-in has one, and it can't reconnect.
    #[serde(default, rename = "token", skip_serializing)]
    legacy_token: Option<serde_json::Value>,
    /// The folder on this Mac where this person's own agents work for the project, once they
    /// started one there. It stays on this Mac.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    /// Yoke made `folder`, and no agent has started in it yet.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    folder_unused: bool,
    /// Former room ids under which this Mac's node may still run this project's agents.
    /// Kept locally only, including across restarts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    agent_rooms: Vec<String>,
    /// This Mac's own agents offered to the host's project, and how each stands.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    offers: Vec<Offer>,
    /// The project's messages for those agents, until the host's app has heard how each ended.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    asks: Vec<asks::HeldAsk>,
    /// The latest of them that ended, by id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    asks_ended: Vec<String>,
    /// What this person sent their own agents from this Mac, until it comes back for them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    own_asks: Vec<asks::OwnAsk>,
}

impl Joined {
    fn own_agent_projects(&self) -> Vec<String> {
        std::iter::once(&self.room)
            .chain(&self.agent_rooms)
            .cloned()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    fn may_have_agents(&self) -> bool {
        self.folder.is_some() || !self.agent_rooms.is_empty()
    }

    fn own_agent_history(&self) -> Vec<String> {
        if self.may_have_agents() {
            self.own_agent_projects()
        } else {
            Vec::new()
        }
    }

    fn keep_agent_rooms(&mut self, rooms: Vec<String>) {
        for room in rooms {
            if room != self.room && !self.agent_rooms.contains(&room) {
                self.agent_rooms.push(room);
            }
        }
    }

    fn first_joined(&self) -> u64 {
        self.first_joined_at.unwrap_or(self.joined_at)
    }
}

/// Where the host moved the project: room `room` on `relay`, joined through `secret`, the
/// reusable link of this person's role there. No Debug: the secret lets anyone in.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct Moving {
    pub relay: String,
    pub room: String,
    secret: String,
}

const NOT_JOINED: &str = "You haven't joined a project.";
/// Said until the host first sends its tasks.
pub const TASKS_NOT_SENT: &str = "This project hasn't sent its tasks to this Mac yet.";
/// The host sends its tasks ahead of its agents, so these are ones it couldn't read.
pub const TASKS_LEFT_OUT: &str = "This project has sent its agents, but not its tasks. If they don't come soon, ask the person who shared it to open its Board on their Mac.";
const ALREADY_IN: &str =
    "You're already in this project. To use a new invite to it, leave the project first.";
const JOINED_AGAIN: &str = "You joined this project again, so Yoke didn't leave it.";

/// How long a connection to the old room lasts while a move waits to be followed.
const FOLLOW_AGAIN: Duration = Duration::from_secs(60);

/// What the window says when the move to the host's new room can't be followed.
pub const MOVE_FAILED: &str =
    "The owner moved this project, and Yoke couldn't follow it. Ask the owner for a new link.";

/// What the window shows about the room.
#[derive(Debug, Clone, Serialize)]
pub struct GuestView {
    pub registry: Option<crate::registry::Registry>,
    pub room: String,
    pub member: String,
    pub name: String,
    /// The relay socket is up.
    pub connected: bool,
    pub host_online: bool,
    pub admitted: bool,
    /// Owner, Collaborator or Viewer: a Viewer can't type or act.
    pub access: crate::room::RoomRole,
    pub removed: bool,
    /// The relay said the host removed this guest, not only that it no longer lets them in.
    pub revoked: bool,
    /// The host deleted the room: it is gone for everyone.
    pub deleted: bool,
    /// The guest is no longer in the host's organization.
    pub left_org: bool,
    /// Signed in as another Yoke account than the one that joined: the relay won't let it in.
    pub other_account: bool,
    /// The relay isn't letting in the account that joined, and didn't say the host removed it.
    pub not_let_in: bool,
    /// Why frames can't be read (a wrong room key), if so.
    pub problem: Option<String>,
    /// Beads the host's snapshot left out to fit a frame.
    pub omitted_beads: u64,
    /// How many of those were open; from an older host, which doesn't say, all of them.
    pub omitted_open_beads: u64,
    pub outbox: Vec<Pending>,
    /// The host's own name and photo; `None` until they send them, as an older Yoke never does.
    pub host: Option<SharedHost>,
    /// The host's member id, as the relay named it: whom a direct message to the host goes to.
    /// `None` until the relay has said.
    pub host_id: Option<String>,
    /// The channels this person can read, and where each message is; `None` when the host's app
    /// hasn't shared any, as an older Yoke never does.
    pub channels: Option<GuestChannels>,
    /// This Owner's new agents the host kept for their Approve, with how each went. Kept in
    /// memory only, so a quit forgets them.
    pub hires: Vec<HeldHire>,
    /// The rooms this project moved here from while this Mac was already in this one, so the
    /// window goes on showing the project it had open. Kept in memory only.
    pub moved_from: Vec<String>,
    /// This Mac's own agents offered to the project, and how each stands.
    pub offers: Vec<OfferView>,
    /// The folder on this Mac where this person's own agents last worked for the project.
    pub folder: Option<String>,
    /// The project's messages for those agents that wait for this person's Approve or are under
    /// way.
    pub agent_asks: Vec<AskView>,
}

/// A joined project's channels as the window draws them.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GuestChannels {
    #[serde(flatten)]
    pub view: crate::channels::View,
    /// The names of the people those channels are for, by member id.
    pub names: BTreeMap<String, String>,
}

pub struct GuestRoom {
    pub j: Joined,
    key: RoomKey,
    /// Never saved or sent: derives this Mac's project-scoped ids.
    local_mac: Option<Arc<crate::agent_mac::Local>>,
    /// Waiting for the host's app to hand over the room key, wrapped to this secret.
    key_ask: Option<crate::keywrap::GuestSecret>,
    /// The key came: reconnect, so the relay replays what came while waiting for it.
    rejoin: bool,
    path: PathBuf,
    connected: bool,
    host_seen: Option<Instant>,
    problem: Option<String>,
    /// A host frame came under an epoch newer than this guest's key, at this seq: it sends
    /// nothing until it has that epoch's key (K6a). The label and the seq are the relay's to
    /// write, so a relay can hold this guest here or let it out early. That is availability only
    /// (the host still drops what it sends under an old key), and it lasts until the guest checks
    /// the host's signed announcements, as `device::epochs::DeviceKeys` does, once it has a
    /// pinned host key.
    newer: Option<(u64, Option<u64>)>,
    /// Left: nothing more is saved, so the key and token stay forgotten.
    closed: bool,
    /// Left for good: nothing reads or changes it any more.
    left: bool,
    /// The rooms `fold` put into this one.
    moved_from: Vec<String>,
    /// The relay refused this Yoke's sign-in: another account than the one that joined. Not
    /// saved, and cleared by the next `hello`: signing in as that account lets the guest back.
    other_account: bool,
    /// The relay refused the account that joined without saying it was removed. Not saved, and
    /// cleared by the next `hello`.
    not_let_in: bool,
    /// Canvas parts from the host, until the window takes them.
    canvas_in: Vec<Part>,
    /// Canvas parts from the window, until the socket sends them.
    canvas_out: Vec<Frame>,
    /// Connected again since the window last took canvas parts: what was
    /// edited or lost meanwhile needs a sync.
    canvas_resync: bool,
    on_canvas: Option<crate::room::CanvasNotify>,
    /// Others' newest cursors, as the host passed them on, until the window takes them.
    cursors_in: Vec<Seen>,
    /// This window's newest cursor, until the socket sends it.
    cursor_out: Option<Frame>,
    /// An Owner's asks of the host, until the window takes each answer. Kept in memory only:
    /// the window waits on each, so after a quit nothing is waiting.
    asks: Vec<Asking>,
    /// Messages the host's app said it cancelled, and when, shown cancelled until its own
    /// `cancelled` line comes with the next events (seconds later). Kept in memory only.
    cancelled: Vec<(String, u64)>,
    /// This person's reactions the host's app recorded, shown until their own lines come.
    reacted: Vec<Event>,
    /// Library asks' parts with their request, until the socket sends them: one per pass,
    /// after everything else, so a big add never holds up chat, canvas, pings or Stop.
    library_out: std::collections::VecDeque<(String, Frame)>,
    /// When each request's last part left, so its wait for an answer starts there.
    library_sent: HashMap<String, Instant>,
    /// The live connection, for Stop to shut down even mid-write.
    tcp: Option<std::net::TcpStream>,
    /// Whether the host's latest heartbeat advertised private Library delivery.
    library_unicast: Option<bool>,
    /// The host's Library answers coming in, and each whole answer by request until taken.
    library_in: crate::library_room::Assembler,
    library_waiting: HashSet<String>,
    library_done: HashMap<String, Result<crate::library_room::Message, String>>,
    /// When the last part of a Library answer came in.
    library_seen: Option<Instant>,
    /// The app's data folder, which holds this person's direct messages.
    dir: PathBuf,
    /// Direct messages and receipts, until the socket sends them. Kept across a reconnect.
    dm_out: std::collections::VecDeque<Frame>,
    /// The connected relay said it carries direct messages.
    dm_relay: bool,
    /// When all the relay kept for this person has come on this connection, or is taken to have.
    /// Until then a message for one of their agents may be over already, with the word of that
    /// still to come.
    caught_up: Option<Instant>,
    /// Until when a private message saved before this launch waits to start, for the same reason.
    saved_until: Instant,
}

/// An Owner's ask on its way to the host, and the host's answer once it comes.
struct Asking {
    id: String,
    frame: Frame,
    /// What the host seals its answer with; other guests hold the room key, never this.
    reply: RoomKey,
    answer: Option<Result<Answer, String>>,
    /// The host keeps it for their Approve, as only an Owner's new agent is kept.
    held: bool,
    /// It is approved, and waits for room on the host's Mac.
    no_room: bool,
    /// The host's Yoke said it starts by itself.
    starts: bool,
    /// Not sent again: the host holds it, and its person isn't known to have picked the agent
    /// (`GuestRoom::open`). Kept only so the host's answer can be opened.
    quiet: bool,
    /// The new agent's name, for an Owner's ask to add one.
    hire: Option<String>,
    /// The rooms it was asked in before the project moved. A host that had answered it there
    /// gives that same answer again, sealed for that room.
    before: Vec<String>,
    /// What to say when the host's Yoke predates this ask.
    too_old: &'static str,
}

type ListedOffer = (String, String, Option<crate::agent_mac::Mac>);

/// One of this Mac's own agents offered to the host's project, kept in the joined room's file
/// so a Withdraw holds, and a held offer's answer can still be opened, after Yoke restarts.
#[derive(Clone, Serialize, Deserialize)]
struct Offer {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mac: Option<crate::agent_mac::Mac>,
    name: String,
    runtime: String,
    state: OfferState,
    /// Its person added it themselves. Not so in a file from a Yoke that offered every running
    /// agent by itself (`GuestRoom::open`), nor for one known only from the host's list.
    #[serde(default)]
    chosen: bool,
    /// The node's id for it when its person last added it: a message for it goes to that agent
    /// alone, never to another of the same name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    node: Option<String>,
    /// The ask about it that the host hasn't answered yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ask: Option<OfferAsk>,
}

impl Offer {
    /// It waits for the host's answer, though nobody is known to have picked the agent.
    fn unpicked(&self) -> bool {
        !self.chosen && self.ask.as_ref().is_some_and(|a| !a.withdraw)
    }

    /// Its unanswered ask, as saved.
    fn asking(&self) -> Option<Asking> {
        let a = self.ask.as_ref()?;
        Some(Asking {
            id: a.id.clone(),
            frame: a.frame.clone(),
            reply: RoomKey::decode(&a.reply)?,
            answer: None,
            held: self.unpicked(),
            no_room: false,
            starts: false,
            quiet: self.unpicked(),
            hire: None,
            before: a.before.clone(),
            too_old: HOST_TOO_OLD,
        })
    }

    /// Whether messages can reach it: its person added it, and this Mac kept which agent it is.
    fn added(&self) -> bool {
        self.chosen && self.node.is_some()
    }
}

/// An offer's or a Withdraw's ask, as sent: sent again as it is after a restart, so the host
/// answers it from its own record of that ask rather than taking it as a new one.
#[derive(Clone, Serialize, Deserialize)]
struct OfferAsk {
    id: String,
    /// Its reply key, encoded: the host seals its answer with it.
    reply: String,
    frame: Frame,
    withdraw: bool,
    #[serde(default)]
    location_only: bool,
    /// As `Asking::before`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    before: Vec<String>,
}

/// How an offered agent stands with the host's project.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum OfferState {
    /// Sent, and not answered yet.
    Asking,
    /// The host removed it before, and keeps it for their Approve of its return.
    Waiting,
    /// The host approved it: it is one of the project's agents.
    Approved,
    /// The host's Deny. It isn't offered again until its person says so.
    Declined,
    /// The host's app turned it down, or with `withdraw` a Withdraw didn't go through (so the
    /// host may still have it), for `error`.
    Refused {
        error: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        withdraw: bool,
    },
    /// Its person's Withdraw is on its way: the host hasn't said it took the agent out yet.
    Withdrawing,
    /// Its person took it out of the project. It isn't offered again until they say so.
    Withdrawn,
    /// Approved, but the host's latest list of the project's agents no longer has it: the host
    /// removed it. It isn't offered again until its person says so.
    Removed,
}

/// An offered agent as the person's window shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct OfferView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mac: Option<crate::agent_mac::Mac>,
    pub name: String,
    pub runtime: String,
    /// The person added it from this Mac. Not so for one known only from the host's list, or added
    /// before Yoke kept which agent it is: it takes no messages here until they add it.
    pub chosen: bool,
    #[serde(flatten)]
    pub state: OfferState,
}

/// Why Withdraw and Offer again don't go while everything is stopped.
pub const OFFERS_STOPPED: &str = "Everything is stopped. Resume, then try again.";

/// Why an Add doesn't go for an agent this Mac's node doesn't have.
const NOT_RUNNING_HERE: &str = "That agent isn't running on this Mac.";

/// The same for one already in the project, which was added from somewhere else.
const NOT_ON_THIS_MAC: &str =
    "This Mac doesn't have that agent. Add it in Yoke on the Mac it runs on, or withdraw it.";

/// Why an Add or Offer again doesn't go from anyone else.
const ONLY_OWNERS_OFFER: &str = "Only an Admin who has been let in can bring their own agents.";

/// Each offer, Withdraw and Offer again, beside the joined room's file.
const OFFER_LOG: &str = "agent-offers.jsonl";

/// What an Owner's ask to add an agent came to.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum Hired {
    /// Started on the host's Mac, under this name.
    Added { name: String },
    /// Starting by itself, or in line to: `GuestView::hires` says how it went.
    Starting { name: String },
    /// Waiting for the host's Approve: `GuestView::hires` says how it went.
    Waiting { name: String },
}

/// An Owner's new agent the host kept until it starts or is turned down, as the window shows it until dismissed.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HeldHire {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub state: HireState,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum HireState {
    Waiting,
    /// It needs nobody's Approve, and hasn't started yet.
    Starting,
    /// Approved, and waiting for room on the host's Mac.
    Room,
    Added,
    Refused {
        error: String,
    },
}

/// A refusal as the guest shows it: a decline comes in the words apps send each other.
fn in_words(error: String) -> String {
    if error
        .trim_end_matches('.')
        .eq_ignore_ascii_case(crate::room::DECLINED_SENT)
    {
        crate::room::DECLINED.into()
    } else {
        error
    }
}

/// `s` ending in a full stop, as the window shows errors.
fn sentence(s: String) -> String {
    if s.ends_with(['.', '!', '?']) {
        s
    } else {
        format!("{s}.")
    }
}

/// How long an Owner's ask waits for the host's app before giving up.
pub const ASK_WAIT: Duration = Duration::from_secs(20);
/// An ask the host's app didn't answer in `ASK_WAIT`.
const NO_ANSWER: &str =
    "The owner's Yoke didn't answer. It has to be open and online for this; try again.";
/// A new agent the host's app didn't answer: it may have started it.
pub const HIRE_UNANSWERED: &str = "The owner's Yoke didn't answer in time, so the agent may still have been added. Check Agents before adding it again.";
/// How long an Owner's new agent waits for the host's app: starting one takes longer than an ask.
const HIRE_WAIT: Duration = Duration::from_secs(60);
/// A steer the host's app didn't answer: it may have typed it, so a resend could type it twice.
pub const STEER_UNANSWERED: &str = "The owner's Yoke didn't answer in time, so your steer may still have gone. Check the thread before sending it again.";

/// Why an Owner's ask got no answer from the host's app.
#[derive(Debug, PartialEq)]
enum AskFailed {
    /// Nothing came back within the wait: the host may still have done it.
    NoAnswer,
    /// Refused or never sent, in words for the guest.
    Said(String),
}

impl AskFailed {
    /// In words for the guest, with `no_answer` for an ask that may still have been done.
    fn into_text(self, no_answer: &str) -> String {
        match self {
            AskFailed::NoAnswer => no_answer.into(),
            AskFailed::Said(s) => s,
        }
    }
}

/// How long a Library ask waits with no part of the host's answer coming in.
const LIBRARY_QUIET: Duration = Duration::from_secs(30);

/// Why a Library ask ended with the host online but silent: a part lost, or a host's Yoke
/// from before guests could see the Library.
const LIBRARY_NO_ANSWER: &str =
    "The owner's Yoke didn't answer. It has to be open, online and up to date; try again.";

/// Where a guest's Library ask stands in its room.
#[derive(Debug, PartialEq)]
pub enum LibraryAsk {
    /// Its answer (or why it ended) is in, to take.
    Done,
    Sending,
    Sent(Instant),
    Unknown,
}

/// How long the socket's read waits between Library parts.
const LIBRARY_READ: Duration = Duration::from_millis(5);
/// Why a Library ask ends when everything is stopped.
const LIBRARY_STOPPED: &str =
    "Everything is stopped. After you resume, check the Library before repeating any changes.";
/// Marks the id of a Library request's last part in what the socket sends.
const LIBRARY_LAST: &str = "library-last:";

/// Why a guest's Library can't be shown or added to.
pub(crate) const LIBRARY_OFFLINE: &str =
    "The owner's Yoke has to be open and online to show its Library; try again.";
const LIBRARY_WAITING: &str = "Waiting for the owner’s Library. Try again.";
pub(crate) const LIBRARY_HOST_UPDATE: &str =
    "Ask the owner to update Yoke: their Library needs a newer version before you can use it.";

/// What the guest says when the host answers an ask with the wrong kind of answer.
const OTHER_ANSWER: &str = "The owner answered with something else; try again.";
/// What a guest does when its Accountable change is refused with `error`: a host from before
/// the "still what this window showed" check refuses the field it doesn't know.
#[derive(Debug, PartialEq)]
enum OldHost {
    /// Not that refusal: say it as it is.
    No,
    /// An Undo isn't sent unchecked: it could take away a change made since.
    Undo,
    /// A plain change is asked again the way that host knows.
    AskPlain,
}

fn old_host_retry(error: &str, checked: bool, undo: bool) -> OldHost {
    match (error == HOST_TOO_OLD && checked, undo) {
        (false, _) => OldHost::No,
        (true, true) => OldHost::Undo,
        (true, false) => OldHost::AskPlain,
    }
}

/// Why a guest's Undo of who is Accountable isn't sent to a host that can't check it first.
const ACCOUNTABLE_UNDO_OLD_HOST: &str =
    "The owner's Yoke needs an update before this can be undone. Pick the person again instead.";
/// Why a guest's change of who is Accountable isn't sent while everything is stopped.
const ACCOUNTABLE_STOPPED: &str = "Everything is stopped. Resume to change who is Accountable.";
const CANCEL_STOPPED: &str = "Everything is stopped. Resume to cancel it.";
const REACT_STOPPED: &str = "Everything is stopped. Resume to react.";
const JOBS_STOPPED: &str = "Everything is stopped. Resume to change the project's jobs.";

/// What the guest says when the host's Yoke predates asking an agent by name and refuses one.
pub const HOST_TOO_OLD_FOR_AGENTS: &str =
    "The owner's Yoke needs an update before you can ask an agent by name.";

/// What the guest says when the host's Yoke predates Owners' asks and refuses one.
pub const HOST_TOO_OLD: &str = "The owner's Yoke needs an update before an Admin can do this.";

/// The same for joining and leaving a channel, which a Collaborator can do too.
const HOST_TOO_OLD_FOR_CHANNELS: &str =
    "The owner's Yoke needs an update before you can join or leave a channel.";

/// What a join or a leave says when Stop ended its wait: the host's app may have done it.
const JOIN_STOPPED: &str =
    "Everything is stopped. After you resume, check whether you're in the channel before trying again.";

/// What a Viewer's window says when joining or leaving a channel failed with `error`: it goes the
/// way a Library ask does, whose own words would talk of the Library.
fn join_refusal(error: String) -> String {
    match error.as_str() {
        LIBRARY_HOST_UPDATE => HOST_TOO_OLD_FOR_CHANNELS.into(),
        LIBRARY_OFFLINE | LIBRARY_NO_ANSWER | LIBRARY_WAITING => NO_ANSWER.into(),
        LIBRARY_STOPPED => JOIN_STOPPED.into(),
        e if crate::library_room::unread_ask(e) => HOST_TOO_OLD_FOR_CHANNELS.into(),
        _ => error,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn new_id() -> String {
    let mut b = [0u8; 12];
    getrandom::getrandom(&mut b).expect("the system random source failed");
    format!(
        "g{}",
        b.iter().map(|x| format!("{x:02x}")).collect::<String>()
    )
}

impl GuestRoom {
    /// Redeem the invite into an unsaved record. The caller must add carried local metadata
    /// and save it before connecting, so a rejoin replaces the old record atomically.
    fn join(
        dir: &Path,
        path: PathBuf,
        link: &str,
        name: &str,
        default_relay: &str,
        relay: &dyn Redeem,
        token: &crate::relay::Token,
    ) -> Result<GuestRoom, String> {
        let i = parse_link(link, default_relay)?;
        // The redeem and every socket carry the person's Clerk token: only to a relay Yoke trusts.
        if !crate::relay::trusted(&i.relay, default_relay) {
            return Err(format!(
                "This invite points at a server Yoke doesn't know ({}), so Yoke won't send your sign-in there. Ask the owner for a link from Yoke.",
                i.relay
            ));
        }
        let clean = crate::chat::display_name(name);
        if clean.is_empty() {
            return Err("Pick a name the owner will see.".into());
        }
        let (member, name, membership) = relay.redeem_join(&i, &clean, &token(&i.relay)?, true)?;
        let key_ask = i
            .key
            .is_none()
            .then(|| crate::keywrap::GuestSecret::random().encode());
        let j = Joined {
            mac_before: Vec::new(),
            relay: i.relay,
            room: i.room,
            key: i.key.unwrap_or_default(),
            key_ask,
            key_token: i.token,
            member,
            membership,
            name,
            project: i.name,
            last_seq: 0,
            admitted: false,
            removed: false,
            revoked: false,
            deleted: false,
            left_org: false,
            access: Default::default(),
            events: BTreeMap::new(),
            beads: None,
            agents: None,
            registry: None,
            outbox: Vec::new(),
            host: None,
            legacy_token: None,
            moving: None,
            channel_keys: BTreeMap::new(),
            in_channel: BTreeMap::new(),
            shared: None,
            sealed: Vec::new(),
            reads_said: 0,
            folder: None,
            folder_unused: false,
            agent_rooms: Vec::new(),
            asks_said: false,
            joined_at: now_ms(),
            first_joined_at: None,
            offers: Vec::new(),
            asks: Vec::new(),
            asks_ended: Vec::new(),
            own_asks: Vec::new(),
        };
        GuestRoom::open(dir, path, j).map_err(|e| e.to_string())
    }

    fn open(dir: &Path, path: PathBuf, j: Joined) -> io::Result<GuestRoom> {
        if j.legacy_token.is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "joined before Yoke sign-in; ask the owner for a new link",
            ));
        }
        let bad = || io::Error::new(io::ErrorKind::InvalidData, "unreadable key");
        let (key, key_ask) = match (j.key.as_str(), &j.key_ask, &j.key_token) {
            // Nothing is opened or sealed with this one: frames wait for the real key.
            ("", Some(s), Some(t)) if crate::keywrap::valid_token(t) => (
                RoomKey::random(),
                Some(crate::keywrap::GuestSecret::decode(s).ok_or_else(bad)?),
            ),
            (k, _, _) => (RoomKey::decode(k).ok_or_else(bad)?, None),
        };
        let mut j = j;
        if key_ask.is_none() {
            j.key_ask = None;
            j.key_token = None;
        }
        let mut g = GuestRoom {
            j,
            key,
            local_mac: None,
            key_ask,
            rejoin: false,
            path,
            connected: false,
            host_seen: None,
            problem: None,
            newer: None,
            closed: false,
            moved_from: Vec::new(),
            left: false,
            other_account: false,
            not_let_in: false,
            canvas_in: Vec::new(),
            canvas_out: Vec::new(),
            canvas_resync: false,
            on_canvas: None,
            cursors_in: Vec::new(),
            cursor_out: None,
            library_out: Default::default(),
            library_sent: HashMap::new(),
            tcp: None,
            library_unicast: None,
            library_in: crate::library_room::Assembler::default(),
            library_waiting: HashSet::new(),
            library_done: HashMap::new(),
            library_seen: None,
            asks: Vec::new(),
            cancelled: Vec::new(),
            reacted: Vec::new(),
            dir: dir.to_path_buf(),
            dm_out: Default::default(),
            dm_relay: false,
            caught_up: None,
            saved_until: Instant::now() + REPLAY_MOST,
        };
        // An unanswered offer nobody is known to have picked is never sent again, so the project
        // doesn't hear of an agent its person didn't add. One the host said it holds stays
        // listed, to be withdrawn, and its ask only waits for the host's answer. A Withdraw was
        // always pressed, so it goes on.
        g.j.offers
            .retain(|o| !o.unpicked() || o.state != OfferState::Asking);
        // An agent of theirs the host has, by its last list, though no answer reached here.
        let listed = g.listed_as_theirs(g.j.agents.as_ref().unwrap_or(&serde_json::Value::Null));
        g.show_listed(listed);
        // The asks about offered agents the host hadn't answered, so its answer can be opened.
        g.asks = g.j.offers.iter().filter_map(Offer::asking).collect();
        Ok(g)
    }

    fn load(dir: &Path, path: &Path) -> io::Result<Option<GuestRoom>> {
        match std::fs::read_to_string(path) {
            Ok(s) => {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or(FILE);
                let mut j: Joined =
                    serde_json::from_str(&s).map_err(|e| crate::seal::unreadable(name, e))?;
                // Yoke 0.1.24 and earlier saved any refused sign-in as a removal, with no reason
                // beside it. Connect again: the relay says so if the host did remove them.
                j.removed = j.revoked || j.deleted || j.left_org;
                let mut cleaned = false;
                for e in j.events.values_mut() {
                    cleaned |= crate::help_tickets::clean(e);
                }
                let g = GuestRoom::open(dir, path.to_path_buf(), j)?;
                if cleaned {
                    g.persist();
                }
                Ok(Some(g))
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn save(&self) -> io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        if self.closed {
            return Ok(());
        }
        std::fs::create_dir_all(self.path.parent().unwrap())?;
        let tmp = self.path.with_extension("tmp");
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        io::Write::write_all(
            &mut f,
            serde_json::to_string(&self.j)
                .map_err(io::Error::other)?
                .as_bytes(),
        )?;
        std::fs::rename(tmp, &self.path)
    }

    fn persist(&self) {
        if let Err(e) = self.save() {
            eprintln!("yoke: saving the joined room: {e}");
        }
    }

    /// The first frame on a new socket: the guest's Clerk access token and the last `seq` handled.
    pub fn auth(&self, token: &str) -> String {
        serde_json::json!({"type": "auth", "token": token, "since": self.j.last_seq}).to_string()
    }

    /// Put a message in the outbox; the socket sends it when it can.
    pub fn queue(&mut self, text: &str, context: Option<&str>) -> Result<(), String> {
        self.queue_for(text, context, None, None, None)
    }

    fn queue_for(
        &mut self,
        text: &str,
        context: Option<&str>,
        canvas: Option<crate::room::CanvasRef>,
        cook: Option<&str>,
        channel: Option<&str>,
    ) -> Result<(), String> {
        self.queue_to(text, context, canvas, None, cook, None, channel)
    }

    /// `queue_for`, or with `agent`, to that Owner's own agent, or of a canvas they `drew` on.
    #[allow(clippy::too_many_arguments)]
    fn queue_to(
        &mut self,
        text: &str,
        context: Option<&str>,
        canvas: Option<crate::room::CanvasRef>,
        drew: Option<String>,
        cook: Option<&str>,
        agent: Option<&crate::room::OwnerAgentRef>,
        channel: Option<&str>,
    ) -> Result<(), String> {
        if text.trim().is_empty() {
            return Err("Say something first.".into());
        }
        let channel = self.check_channel(channel, cook)?;
        if self.j.removed {
            return Err(self.ended().into());
        }
        if self.j.access == crate::room::RoomRole::Viewer {
            return Err(format!("{}.", crate::room::VIEWER_ONLY));
        }
        if self.newer.is_some() {
            return Err(crate::device::epochs::WAITING.into());
        }
        let to = channel.as_deref().map(|c| {
            if !self.in_private(c) {
                return String::new();
            }
            let keys = self.j.channel_keys.get(c);
            crate::room::to_people(keys.and_then(|k| k.last()).map(String::as_str))
        });
        self.j.outbox.push(Pending {
            id: new_id(),
            text: text.into(),
            context: context.map(str::to_string),
            canvas,
            drew,
            cook: cook.map(str::to_string),
            agent: agent.cloned(),
            channel,
            to,
            at: now_ms(),
            ack: None,
        });
        if self
            .frame(self.j.outbox.last().unwrap())
            .body
            .map_or(0, |b| b.len())
            > BODY_MAX
        {
            self.j.outbox.pop();
            return Err("That's too long to send in one message.".into());
        }
        // Not kept, not sent: the window gives the text back.
        self.save().map_err(|e| {
            self.j.outbox.pop();
            format!("couldn't keep the message: {e}")
        })
    }

    /// `channel` as it goes to the host, none for General, if this person can read it and it
    /// holds `cook`. The host's app checks again.
    fn check_channel(
        &self,
        channel: Option<&str>,
        cook: Option<&str>,
    ) -> Result<Option<String>, String> {
        let Some(id) = channel.filter(|c| *c != crate::channels::GENERAL) else {
            return Ok(None);
        };
        let shared = self.j.shared.iter().flat_map(|s| &s.channels);
        let c = (shared.into_iter().find(|c| c.id == id)).ok_or(crate::room::CHANNEL_GONE)?;
        match c.refusal(cook) {
            Some(why) => Err(why),
            None => Ok(Some(id.into())),
        }
    }

    /// What the host is told of `p` when nothing was noted as it was written: a Yoke that didn't may
    /// have left it in the outbox, from any time its channel was private.
    fn to_older(&self, p: &Pending) -> Option<String> {
        let private = p.channel.as_deref().is_some_and(|c| self.in_private(c));
        private.then(|| crate::room::to_people(None))
    }

    /// Whether `channel` is private, by the last list the host's app gave.
    fn in_private(&self, channel: &str) -> bool {
        (self.j.shared.iter().flat_map(|s| &s.channels))
            .any(|c| c.id == channel && c.people.is_some())
    }

    /// The channel of each message outside General this person has, by message id.
    fn placed(&self) -> BTreeMap<String, String> {
        let before = (self.j.shared.iter()).flat_map(|s| s.placed.clone());
        let moved = |m: &str| (self.j.shared.as_ref()).is_some_and(|s| s.moved.contains(m));
        let said = self.j.in_channel.iter().filter_map(|(n, channel)| {
            let message = crate::channels::message_of(self.j.events.get(n)?)?;
            (!moved(message)).then(|| (message.to_string(), channel.clone()))
        });
        before.chain(said).collect()
    }

    /// Ask the host's app to invite, admit, remove or list members for this Owner. The
    /// socket sends it; `answer` gives the host's word. Its id.
    pub fn ask(&mut self, ask: OwnerAsk) -> Result<String, String> {
        if self.j.removed {
            return Err(self.ended().into());
        }
        use crate::room::RoomRole::{Collaborator, Lead, Owner};
        let may = match ask {
            OwnerAsk::Accountable { .. } | OwnerAsk::Cancel { .. } | OwnerAsk::React { .. } => {
                matches!(self.j.access, Owner | Lead | Collaborator)
            }
            // The host's app checks what a Team lead may invite, remove or revoke.
            OwnerAsk::Invite { .. }
            | OwnerAsk::Admit { .. }
            | OwnerAsk::Remove { .. }
            | OwnerAsk::Members
            | OwnerAsk::Link { .. }
            | OwnerAsk::Links
            | OwnerAsk::RevokeLink { .. } => matches!(self.j.access, Owner | Lead),
            // The relay carries no ask of a Viewer's: theirs goes as `library_room::Ask::Channel`.
            OwnerAsk::JoinChannel { .. } | OwnerAsk::LeaveChannel { .. } => {
                matches!(self.j.access, Owner | Lead | Collaborator)
            }
            _ => self.j.access == Owner,
        };
        if !may {
            return Err(match ask {
                OwnerAsk::Steer { .. } => {
                    "Only an Admin can steer an agent. Press Send to send it to the Concierge."
                }
                OwnerAsk::Accountable { .. } => {
                    "Only an Admin or Collaborator can change who is Accountable."
                }
                OwnerAsk::Cancel { .. } => "Only an Admin or Collaborator can cancel a message.",
                OwnerAsk::React { .. } => "Only an Admin or Collaborator can react.",
                OwnerAsk::Jobs { .. } => "Only an Admin can change the project's jobs.",
                OwnerAsk::ProjectLinks
                | OwnerAsk::LinkProject { .. }
                | OwnerAsk::UnlinkProject { .. } => "Only an Admin can link projects.",
                OwnerAsk::Hire { .. } => "Only an Admin can add agents.",
                OwnerAsk::OfferAgent { .. } | OwnerAsk::WithdrawAgent { .. } => {
                    "Only an Admin can bring their own agents."
                }
                OwnerAsk::RevokeLink { .. } => "Only an Admin or Team lead can revoke a link.",
                OwnerAsk::JoinChannel { .. } | OwnerAsk::LeaveChannel { .. } => {
                    "A Viewer's join or leave doesn't go as a message."
                }
                OwnerAsk::Invite { .. }
                | OwnerAsk::Admit { .. }
                | OwnerAsk::Remove { .. }
                | OwnerAsk::Members
                | OwnerAsk::Link { .. }
                | OwnerAsk::Links => {
                    "Only an Admin or Team lead can invite, admit or remove people."
                }
            }
            .into());
        }
        self.may_send()?;
        let hire = match &ask {
            OwnerAsk::Hire { name, .. } => Some(name.clone()),
            _ => None,
        };
        let too_old = match &ask {
            OwnerAsk::JoinChannel { .. } | OwnerAsk::LeaveChannel { .. } => {
                HOST_TOO_OLD_FOR_CHANNELS
            }
            _ => HOST_TOO_OLD,
        };
        let (id, reply) = (new_id(), RoomKey::random());
        let body = GuestAsk {
            ask,
            reply: reply.encode(),
        };
        let sealed = self.key.seal(
            Sender::Guest,
            "send",
            &self.j.room,
            &id,
            &serde_json::to_vec(&body).expect("serializable"),
        );
        let frame = Frame {
            v: 1,
            kind: "send".into(),
            body: Some(sealed),
            ..Frame::default()
        };
        self.asks.push(Asking {
            id: id.clone(),
            frame,
            reply,
            answer: None,
            held: false,
            no_room: false,
            starts: false,
            quiet: false,
            hire,
            before: Vec::new(),
            too_old,
        });
        Ok(id)
    }

    /// The host keeps ask `id` for their Approve, and hasn't answered it yet.
    fn is_held(&self, id: &str) -> bool {
        (self.asks.iter()).any(|a| a.id == id && a.held && a.answer.is_none())
    }

    /// The host's answer to ask `id`, once: it is forgotten as it is taken.
    pub fn answer(&mut self, id: &str) -> Option<Result<Answer, String>> {
        let i = self
            .asks
            .iter()
            .position(|a| a.id == id && a.answer.is_some())?;
        self.asks.remove(i).answer
    }

    /// Stop waiting on ask `id`: an answer that comes later is dropped.
    pub fn forget_ask(&mut self, id: &str) {
        self.asks.retain(|a| a.id != id);
    }

    /// This Mac's own agents offered to the project, as the window shows them.
    fn offers(&self) -> Vec<OfferView> {
        (self.j.offers.iter())
            .map(|o| OfferView {
                mac: o.mac.clone(),
                name: o.name.clone(),
                runtime: o.runtime.clone(),
                chosen: o.added(),
                state: o.state.clone(),
            })
            .collect()
    }

    /// Offered agents go only from an admitted Owner, as the host's app takes them only from one.
    fn may_offer(&self) -> bool {
        self.j.access == crate::room::RoomRole::Owner
            && !self.j.removed
            && !self.closed
            && self.may_send().is_ok()
    }

    /// The person's Add of their own agent `name`, one of `mine`, those this Mac runs (name and
    /// kind). Only an agent they add is ever named to the project: the rest of `mine` goes nowhere.
    /// One added before is offered again.
    pub fn offer(
        &mut self,
        name: &str,
        mine: &[(String, String)],
    ) -> Result<Vec<OfferView>, String> {
        self.offer_on(name, mine, None)
    }

    fn offer_on(
        &mut self,
        name: &str,
        mine: &[(String, String)],
        mac: Option<crate::agent_mac::Mac>,
    ) -> Result<Vec<OfferView>, String> {
        if let Ok(at) = self.offer_at(name) {
            let o = &self.j.offers[at];
            let there = matches!(o.state, OfferState::Approved | OfferState::Waiting);
            let here = (mine.iter()).find(|(n, _)| n.eq_ignore_ascii_case(name));
            // Not known to be one on this Mac: from this Add on it is.
            if let Some((_, runtime)) = here.filter(|_| !o.added() && self.may_offer()) {
                self.j.offers[at].runtime = runtime.clone();
                // In any other state it is offered afresh, below, which marks and logs it.
                if there {
                    self.j.offers[at].chosen = true;
                    self.log_offer("offer", name, runtime);
                }
                self.persist();
            } else if there && !o.added() {
                // Nothing came of this Add, so it can't look as if it had.
                return Err(match self.may_offer() {
                    true => NOT_ON_THIS_MAC,
                    false => ONLY_OWNERS_OFFER,
                }
                .into());
            }
            if let Some(mac) =
                mac.filter(|m| self.may_offer() && self.j.offers[at].mac.as_ref() != Some(m))
            {
                let before = self.j.offers[at].mac.replace(mac);
                if matches!(self.j.offers[at].state, OfferState::Approved) {
                    if let Err(e) = self.send_offer_ask(at, false, false, None) {
                        self.j.offers[at].mac = before;
                        return Err(e);
                    }
                }
                self.persist();
            }
            return self.offer_again(name);
        }
        if !self.may_offer() {
            return Err(ONLY_OWNERS_OFFER.into());
        }
        let (name, runtime) = (mine.iter())
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .ok_or(NOT_RUNNING_HERE)?;
        self.j.offers.push(Offer {
            mac,
            name: name.clone(),
            runtime: runtime.clone(),
            state: OfferState::Asking,
            chosen: true,
            node: None,
            ask: None,
        });
        if let Err(e) = self.send_offer_ask(self.j.offers.len() - 1, false, false, None) {
            self.j.offers.pop();
            return Err(e);
        }
        self.log_offer("offer", name, runtime);
        self.persist();
        Ok(self.offers())
    }

    /// The folder an own agent of this person starts in for the project: the one they `picked`, or
    /// a new one under `home`'s `~/Projects`, named after the project, when they picked none. It is
    /// kept for their next agent. One made for an agent that didn't start is used again, so tries
    /// that fail don't each make a folder.
    fn work_in(&mut self, home: &Path, picked: &str) -> Result<String, String> {
        if !self.may_offer() {
            return Err("Only an Admin who has been let in can bring their own agents.".into());
        }
        let picked = picked.trim();
        if !picked.is_empty() && !(Path::new(picked).is_absolute() && Path::new(picked).is_dir()) {
            return Err("That folder isn't on this Mac. Choose another.".into());
        }
        let again = (self.j.folder.as_ref())
            .filter(|f| picked.is_empty() && self.j.folder_unused && Path::new(f).is_dir());
        let folder = match again {
            Some(made) => made.clone(),
            None => {
                let name = self.project().name;
                let (folder, made) =
                    crate::setup::folder_for_new(home, crate::store::LOCAL, picked, &name)
                        .map_err(|e| e.to_string())?;
                self.j.folder_unused = made.is_some();
                folder
            }
        };
        self.j.folder = Some(folder.clone());
        self.persist();
        Ok(folder)
    }

    /// An agent started in the folder `work_in` gave.
    pub fn worked_in(&mut self) {
        self.j.folder_unused = false;
        self.persist();
    }

    /// Which of this Mac's agents `name` is, by the node's id for it; none leaves it as it was.
    fn pin_offer(&mut self, name: &str, node: Option<String>) {
        if let (Ok(at), Some(node)) = (self.offer_at(name), node) {
            self.j.offers[at].node = Some(node);
            self.persist();
        }
    }

    /// The person's Withdraw of their agent `name`: it leaves the project (a waiting offer is
    /// dropped, an approved agent removed), and isn't offered again until they say so.
    pub fn withdraw_offer(&mut self, name: &str) -> Result<Vec<OfferView>, String> {
        let at = self.offer_at(name)?;
        if matches!(
            self.j.offers[at].state,
            OfferState::Withdrawn | OfferState::Withdrawing
        ) {
            return Ok(self.offers());
        }
        // Not sent to a host that doesn't have it: one declined, removed, or whose offer it
        // refused. A refused Withdraw is sent again, as the host may still have the agent.
        let had = !matches!(
            self.j.offers[at].state,
            OfferState::Declined
                | OfferState::Removed
                | OfferState::Refused {
                    withdraw: false,
                    ..
                }
        );
        if had {
            // Sent before the unanswered offer is forgotten, so a failed send leaves it as it was.
            let before = self.j.offers[at].ask.take();
            if let Err(e) = self.send_offer_ask(at, true, false, None) {
                self.j.offers[at].ask = before;
                return Err(e);
            }
            // An unanswered offer is taken back: its answer no longer says how the agent stands.
            if let Some(a) = before {
                self.forget_ask(&a.id);
            }
            // It stays in the project until the host says it took it out.
            self.j.offers[at].state = OfferState::Withdrawing;
        } else {
            if let Some(a) = self.j.offers[at].ask.take() {
                self.forget_ask(&a.id);
            }
            self.j.offers[at].state = OfferState::Withdrawn;
        }
        let (n, r) = (
            self.j.offers[at].name.clone(),
            self.j.offers[at].runtime.clone(),
        );
        self.log_offer("withdraw", &n, &r);
        self.persist();
        Ok(self.offers())
    }

    /// The person's Offer again of their agent `name`, which Withdraw's undo is: it is offered
    /// as at first, and the host approves it first only if they had removed it.
    pub fn offer_again(&mut self, name: &str) -> Result<Vec<OfferView>, String> {
        let at = self.offer_at(name)?;
        // Not while it is in the project or on its way, nor while a Withdraw waits for the host.
        if matches!(
            self.j.offers[at].state,
            OfferState::Asking
                | OfferState::Waiting
                | OfferState::Approved
                | OfferState::Withdrawing
                | OfferState::Refused { withdraw: true, .. }
        ) {
            return Ok(self.offers());
        }
        if !self.may_offer() {
            return Err(ONLY_OWNERS_OFFER.into());
        }
        if let Some(a) = self.j.offers[at].ask.take() {
            self.forget_ask(&a.id);
        }
        self.send_offer_ask(at, false, false, None)?;
        self.j.offers[at].chosen = true;
        self.j.offers[at].state = OfferState::Asking;
        let (n, r) = (
            self.j.offers[at].name.clone(),
            self.j.offers[at].runtime.clone(),
        );
        self.log_offer("offer_again", &n, &r);
        self.persist();
        Ok(self.offers())
    }

    /// The offered agents, each unanswered ask sealed for the room `to`, which has the same key: a
    /// seal names its room, so the host there can't open one made here.
    fn offers_for(&self, to: &str) -> Vec<Offer> {
        let mut offers = self.j.offers.clone();
        for a in offers.iter_mut().filter_map(|o| o.ask.as_mut()) {
            self.seal_for(to, &mut a.frame);
            a.before.push(self.j.room.clone());
        }
        offers
    }

    /// Seal ask `f` again for the room `to`, under its own id. One that can't be opened, from
    /// before a key change, stays as it is.
    fn seal_for(&self, to: &str, f: &mut Frame) {
        let body = f.body.as_deref().unwrap_or_default();
        match self.key.open(Sender::Guest, "send", &self.j.room, body) {
            Ok((id, plain)) => {
                let mut value: serde_json::Value = match serde_json::from_slice(&plain) {
                    Ok(value) => value,
                    Err(_) => return,
                };
                if value["ask"]["do"] == "offer_agent" {
                    if let Some(ask) = value["ask"].as_object_mut() {
                        ask.remove("mac");
                        ask.remove("previous_mac");
                    }
                }
                let plain = serde_json::to_vec(&value).expect("serializable");
                f.body = Some(self.key.seal(Sender::Guest, "send", to, &id, &plain));
            }
            Err(e) => eprintln!("yoke: bringing an ask along with a move: {e}"),
        }
    }

    /// This room's offers with those of `from`, another copy of the project, and the asks that come
    /// with them. For an agent in both, what its person did here counts; one known here only from
    /// the host's list gives way.
    fn with_offers(&self, from: &[Offer]) -> (Vec<Offer>, Vec<Asking>) {
        let (mut offers, mut asks) = (self.j.offers.clone(), Vec::new());
        for f in from {
            match offers
                .iter_mut()
                .find(|o| o.name.eq_ignore_ascii_case(&f.name))
            {
                Some(o) if o.chosen || o.ask.is_some() => continue,
                Some(o) => *o = f.clone(),
                None => offers.push(f.clone()),
            }
            asks.extend(f.asking());
        }
        (offers, asks)
    }

    fn offer_at(&self, name: &str) -> Result<usize, String> {
        (self.j.offers.iter())
            .position(|o| o.name.eq_ignore_ascii_case(name))
            .ok_or_else(|| "That agent isn't one you offered to this project.".into())
    }

    fn mac_supported(&self) -> bool {
        self.j
            .agents
            .as_ref()
            .is_some_and(|a| a["owner_agent_mac"] == true)
    }

    fn current_mac(&self) -> Option<crate::agent_mac::Mac> {
        if !self.mac_supported() {
            return None;
        }
        self.local_mac
            .as_ref()
            .map(|m| m.in_project(&crate::agent_mac::project(&self.j.relay, &self.j.room)))
    }

    /// Ask the host to take the offer at `at`, or with `withdraw` to take it back; the ask is
    /// kept with the offer until the host answers.
    fn send_offer_ask(
        &mut self,
        at: usize,
        withdraw: bool,
        location_only: bool,
        previous_mac: Option<String>,
    ) -> Result<(), String> {
        let o = &self.j.offers[at];
        let ask = if withdraw {
            OwnerAsk::WithdrawAgent {
                name: o.name.clone(),
            }
        } else {
            OwnerAsk::OfferAgent {
                location_only,
                previous_mac,
                // Older hosts deny unknown fields in an ask. Wait for their capability marker.
                mac: if self.mac_supported() {
                    o.mac.clone()
                } else {
                    None
                },
                name: o.name.clone(),
                runtime: o.runtime.clone(),
            }
        };
        let id = self.ask(ask)?;
        let sent = (self.asks.iter()).find(|a| a.id == id).map(|a| OfferAsk {
            id: id.clone(),
            reply: a.reply.encode(),
            frame: a.frame.clone(),
            withdraw,
            location_only,
            before: Vec::new(),
        });
        self.j.offers[at].ask = sent;
        Ok(())
    }

    /// What the host's ack for ask `id` says of the agent it is about, if it is an offer's.
    fn settle_offer(&mut self, id: &str) {
        let Some(at) =
            (self.j.offers.iter()).position(|o| o.ask.as_ref().is_some_and(|a| a.id == id))
        else {
            return;
        };
        let withdraw = self.j.offers[at].ask.as_ref().is_some_and(|a| a.withdraw);
        let location_only = self.j.offers[at]
            .ask
            .as_ref()
            .is_some_and(|a| a.location_only);
        if self.is_held(id) {
            if location_only {
                self.j.offers[at].ask = None;
                self.forget_ask(id);
                self.persist();
                return;
            }
            if !withdraw && self.j.offers[at].state != OfferState::Waiting {
                self.j.offers[at].state = OfferState::Waiting;
                self.persist();
            }
            return;
        }
        let Some(answer) = self.answer(id) else {
            return;
        };
        self.j.offers[at].ask = None;
        if location_only {
            self.persist();
            return;
        }
        let declined = |e: &str| {
            e.trim_end_matches('.')
                .eq_ignore_ascii_case(crate::room::DECLINED)
        };
        let state = match (withdraw, answer) {
            // Taken back, or the host no longer had it: either way it isn't in the project.
            (true, Ok(_)) => OfferState::Withdrawn,
            (true, Err(e)) if e.trim_end_matches('.') == crate::room::NO_OFFERED_AGENT => {
                OfferState::Withdrawn
            }
            (true, Err(e)) => OfferState::Refused {
                error: format!("Withdraw didn't go through: {e}"),
                withdraw: true,
            },
            (false, Ok(_)) => OfferState::Approved,
            (false, Err(e)) if declined(e.as_str()) => OfferState::Declined,
            (false, Err(error)) => OfferState::Refused {
                error,
                withdraw: false,
            },
        };
        self.j.offers[at].state = state;
        self.persist();
    }

    /// Only agents explicitly added on this Mac and pinned to its node get this location.
    fn note_local_mac(&mut self, mac: crate::agent_mac::Mac) {
        let mut changed = false;
        for o in self.j.offers.iter_mut().filter(|o| o.added()) {
            if o.mac.as_ref() != Some(&mac) {
                o.mac = Some(mac.clone());
                changed = true;
            }
        }
        if changed {
            self.persist();
        }
    }

    /// Match approved offers to the host's latest list of the project's agents, `agents`: one
    /// it no longer lists was removed by the host, and one removed that it lists again is back.
    /// The host leaves `owner_agents` out when no Owner has an agent there.
    fn reconcile_offers(&mut self, agents: &serde_json::Value) {
        let listed = self.listed_as_theirs(agents);
        let mut changed = false;
        for o in &mut self.j.offers {
            let has = (listed.iter()).any(|(n, _, _)| n.eq_ignore_ascii_case(&o.name));
            let now = match (&o.state, has) {
                (OfferState::Approved, false) => OfferState::Removed,
                (OfferState::Removed, true) => OfferState::Approved,
                _ => continue,
            };
            o.state = now;
            changed = true;
        }
        if self.show_listed(listed) || changed {
            self.persist();
        }
        self.refresh_macs(agents);
    }

    fn refresh_macs(&mut self, agents: &serde_json::Value) {
        if self.mac_supported() && self.may_offer() {
            let previous_ids: HashSet<String> = self
                .local_mac
                .as_ref()
                .map(|local| {
                    self.j
                        .mac_before
                        .iter()
                        .map(|room| local.in_project(room).id)
                        .collect()
                })
                .unwrap_or_default();
            let refresh: Vec<_> = self
                .j
                .offers
                .iter()
                .enumerate()
                .filter_map(|(at, o)| {
                    let remote = agents["owner_agents"].as_array()?.iter().find(|a| {
                        a["member"].as_str() == Some(self.j.member.as_str())
                            && a["name"]
                                .as_str()
                                .is_some_and(|n| n.eq_ignore_ascii_case(&o.name))
                    })?;
                    let ours = o.mac.as_ref()?;
                    let previous_mac = remote["mac"]["id"]
                        .as_str()
                        .filter(|id| previous_ids.contains(*id))
                        .map(str::to_owned);
                    let may_refresh = remote["mac"].is_null()
                        || remote["mac"]["id"].as_str() == Some(ours.id.as_str())
                        || previous_mac.is_some();
                    (may_refresh
                        && remote["runtime"].as_str() == Some(o.runtime.as_str())
                        && o.added()
                        && o.mac.is_some()
                        && serde_json::to_value(&o.mac).ok().as_ref() != Some(&remote["mac"])
                        && o.ask.is_none()
                        && matches!(o.state, OfferState::Approved))
                    .then_some((at, previous_mac))
                })
                .collect();
            for (at, previous_mac) in refresh {
                // The next snapshot can try again if the room cannot send yet.
                if self.send_offer_ask(at, false, true, previous_mac).is_ok() {
                    self.persist();
                }
            }
        }
    }

    /// The name and kind of each of this person's agents in the host's list `agents`.
    fn listed_as_theirs(&self, agents: &serde_json::Value) -> Vec<ListedOffer> {
        (agents["owner_agents"].as_array().into_iter().flatten())
            .filter(|a| a["member"].as_str() == Some(self.j.member.as_str()))
            .filter_map(|a| {
                Some((
                    a["name"].as_str()?.into(),
                    a["runtime"].as_str()?.into(),
                    serde_json::from_value::<crate::agent_mac::Mac>(a["mac"].clone())
                        .ok()
                        .filter(|m| m.valid()),
                ))
            })
            .collect()
    }

    /// Show each of the `listed` agents this Mac has no record of, so their person can withdraw
    /// it, and as approved one that waited for the host without being sent again. Whether
    /// anything changed.
    fn show_listed(&mut self, listed: Vec<ListedOffer>) -> bool {
        let mut changed = false;
        for (name, runtime, mac) in listed {
            match self.offer_at(&name) {
                Err(_) => self.j.offers.push(Offer {
                    mac,
                    name,
                    runtime,
                    state: OfferState::Approved,
                    chosen: false,
                    node: None,
                    ask: None,
                }),
                Ok(at) => {
                    let o = &mut self.j.offers[at];
                    if !o.added() && mac.is_some() && o.mac != mac {
                        o.mac = mac;
                        changed = true;
                    }
                    if o.chosen || o.state != OfferState::Waiting {
                        continue;
                    }
                    // Its ask stays: a list saved before the offer was made again is out of
                    // date, and the host's answer then puts this right.
                    o.state = OfferState::Approved;
                }
            }
            changed = true;
        }
        changed
    }

    /// One line in `agent-offers.jsonl`, beside the joined room's file: what was done with which
    /// agent, and its undo.
    fn log_offer(&self, what: &str, name: &str, runtime: &str) {
        let undo = if what == "withdraw" {
            "Offer again"
        } else {
            "Withdraw"
        };
        let line = serde_json::json!({
            "at": crate::chat::now_ms(),
            "room": self.j.room,
            "project": self.j.project,
            "do": what,
            "agent": name,
            "runtime": runtime,
            "undo": undo,
        });
        let write = || -> io::Result<()> {
            std::fs::create_dir_all(&self.dir)?;
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.dir.join(OFFER_LOG))?;
            io::Write::write_all(&mut f, format!("{line}\n").as_bytes())
        };
        if let Err(e) = write() {
            eprintln!("yoke: logging an offered agent: {e}");
        }
    }

    /// An ack for one of our asks, and for an offered agent's, what it says of that agent.
    fn on_answer(&mut self, id: &str, ack: Ack) {
        self.answer_ask(id, ack);
        self.settle_offer(id);
    }

    /// An ack for one of our asks: open the answer with that ask's reply key.
    fn answer_ask(&mut self, id: &str, ack: Ack) {
        let room = self.j.room.clone();
        // The first answer stands: a later ack for the same ask is a resend's echo.
        let Some(a) = self
            .asks
            .iter_mut()
            .find(|a| a.id == id && a.answer.is_none())
        else {
            return;
        };
        a.answer = match ack {
            Ack::Answered { reply } => Some(
                (a.before.iter())
                    .find_map(|r| (a.reply.open(Sender::Host, crate::room::ANSWER, r, &reply)).ok())
                    .map_or_else(
                        || (a.reply).open(Sender::Host, crate::room::ANSWER, &room, &reply),
                        Ok,
                    )
                    .map_err(|e| e.to_string())
                    .and_then(|(sealed, plain)| {
                        if sealed != id {
                            return Err("the owner's answer was for another ask".into());
                        }
                        serde_json::from_slice(&plain).map_err(|e| e.to_string())
                    }),
            ),
            // A host that predates asks reads one as a message it can't parse.
            Ack::Refused { error } if error.starts_with(NOT_A_MESSAGE) => {
                Some(Err(a.too_old.into()))
            }
            Ack::Refused { error } | Ack::Failed { error } => Some(Err(sentence(in_words(error)))),
            // Kept for the host's Approve: the answer comes when they give it.
            Ack::Held { error } => {
                a.held = true;
                a.no_room = error.as_deref() == Some(crate::room::WAITS_FOR_ROOM);
                a.starts = error.as_deref() == Some(crate::room::STARTS_ITSELF);
                return;
            }
            Ack::Sent { .. } | Ack::Waiting => return,
        };
        // The host records a steer under its own project id; the guest's window knows it by the room.
        if let Some(Ok(Answer::Steered(e))) = &mut a.answer {
            if let Event::Steered { to, .. } = e.as_mut() {
                *to = room;
            }
        }
    }

    /// Forget a message the host refused or that failed.
    pub fn dismiss(&mut self, id: &str) {
        self.j.outbox.retain(|p| {
            p.id != id || matches!(p.ack, None | Some(Ack::Waiting) | Some(Ack::Held { .. }))
        });
        // A held new agent the host has answered, once its outcome has been seen.
        self.asks
            .retain(|a| a.id != id || !a.held || a.answer.is_none());
        self.persist();
    }

    /// Drop a message of ours the host's app just cancelled before its Approve. False when it
    /// wasn't waiting here: an agent had it, and the thread shows it cancelled.
    fn withdraw(&mut self, id: &str) -> bool {
        let before = self.j.outbox.len() + self.asks.len();
        self.j.outbox.retain(|p| p.id != id);
        // A new agent of theirs the host kept.
        self.asks.retain(|a| a.id != id);
        let dropped = self.j.outbox.len() + self.asks.len() < before;
        if dropped {
            self.persist();
        }
        dropped
    }

    /// The `send` frames of messages the host hasn't taken yet.
    pub fn unacked(&self) -> Vec<(String, Frame)> {
        self.j
            .outbox
            .iter()
            .filter(|p| p.ack.is_none())
            .map(|p| (p.id.clone(), self.frame(p)))
            .collect()
    }

    fn frame(&self, p: &Pending) -> Frame {
        let mut body = serde_json::json!({"text": p.text});
        if let Some(c) = &p.context {
            body["context"] = c.clone().into();
        }
        if let Some(c) = &p.canvas {
            body["canvas"] = serde_json::json!({"bead": c.bead, "canvas": c.canvas});
            if let Some(drew) = &p.drew {
                // Under `id`, which a host from before reads and ignores: any new name it refuses.
                body["id"] = drew.clone().into();
            }
        }
        if let Some(c) = &p.cook {
            body["cook"] = c.clone().into();
        }
        if let Some(a) = &p.agent {
            body["agent"] = serde_json::json!(a);
        }
        if let Some(c) = &p.channel {
            body["channel"] = c.clone().into();
            let to = p.to.clone().or_else(|| self.to_older(p));
            if let Some(to) = to.filter(|to| !to.is_empty()) {
                body["to"] = to.into();
            }
        }
        let sealed = self.key.seal(
            Sender::Guest,
            "send",
            &self.j.room,
            &p.id,
            body.to_string().as_bytes(),
        );
        Frame {
            v: 1,
            kind: "send".into(),
            body: Some(sealed),
            ..Frame::default()
        }
    }

    /// The relay's `hello`: connected, and whether the host has admitted us.
    /// True when this admits us now, so what the relay refused before goes again.
    pub fn hello(
        &mut self,
        admitted: bool,
        host: Option<&str>,
        access: Option<crate::room::RoomRole>,
    ) -> bool {
        self.connected = true;
        // Until Admit the relay sends nothing it kept.
        self.caught_up = admitted.then(|| Instant::now() + REPLAY_MOST);
        self.other_account = false;
        self.not_let_in = false;
        if let Some(a) = access.filter(|a| *a != self.j.access) {
            self.j.access = a;
            // What a Viewer had waiting goes nowhere: say so rather than retry it.
            if a == crate::room::RoomRole::Viewer {
                for p in self.j.outbox.iter_mut().filter(|p| p.ack.is_none()) {
                    p.ack = Some(Ack::Refused {
                        error: crate::room::VIEWER_ONLY.into(),
                    });
                }
            }
            self.persist();
        }
        // Before Admit the relay refuses canvas parts; the hello that admits us syncs.
        if admitted {
            self.canvas_resync = true;
            if let Some(n) = &self.on_canvas {
                n();
            }
        }
        let now_in = admitted && !self.j.admitted;
        if now_in {
            // The host may have forgotten it with the last time this person was in.
            self.j.reads_said = 0;
            // What the relay kept meanwhile is still to come.
            self.saved_until = Instant::now() + REPLAY_MOST;
        }
        let host = host.map(str::to_string).or_else(|| self.j.host.clone());
        if self.j.admitted != admitted || self.j.host != host {
            self.j.admitted = admitted;
            self.j.host = host;
            self.persist();
        }
        now_in
    }

    /// Whether a frame came from the host: the id the relay named in `hello`, or,
    /// from a relay that names none, the plain `host` it used to stamp.
    fn is_host(&self, from: Option<&str>) -> bool {
        from.is_some() && from == Some(self.j.host.as_deref().unwrap_or(HOST))
    }

    /// Leave: forget the room on disk and never write it back.
    pub fn close(&mut self) -> io::Result<()> {
        self.closed = true;
        self.left = true;
        match std::fs::remove_file(&self.path) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    pub fn disconnected(&mut self) {
        self.connected = false;
        if now_ms().abs_diff(self.j.reads_said) < READS_SURE_MS {
            self.j.reads_said = 0;
            self.persist();
        }
        self.dm_relay = false;
        self.caught_up = None;
        self.j.asks.iter_mut().for_each(|a| a.untell());
        // The next socket starts from `last_seq` anyway: no second reconnect for the key.
        self.rejoin = false;
        // Not sent in bulk later: the sync after the reconnect brings what they carried.
        self.canvas_out.clear();
        self.cursor_out = None;
        // The host's answer can't come on a socket that's gone: the window's wait ends now.
        self.tcp = None;
        self.library_out.clear();
        self.library_sent.clear();
        self.library_unicast = None;
        for req in std::mem::take(&mut self.library_waiting) {
            self.library_done.insert(req, Err(LIBRARY_OFFLINE.into()));
        }
    }

    /// Out of the room for a reason the caller has noted: `load` drops a removal without one.
    fn removed(&mut self) {
        self.j.removed = true;
        self.other_account = false;
        self.not_let_in = false;
        self.persist();
    }

    /// The relay closed with the host's removal of this guest.
    pub fn revoked(&mut self) {
        self.j.revoked = true;
        self.removed();
    }

    /// The relay says the signed-in person isn't in the room (4001 "unauthorized"), which is not
    /// its word that the host removed them (4003): say what is known, save nothing and keep
    /// trying. `user` is who the token it was sent names.
    pub fn unauthorized(&mut self, user: Option<&str>) {
        self.other_account = user.is_some_and(|u| u != self.j.member);
        self.not_let_in = !self.other_account;
    }

    /// Drop a saved removal, for another try with a new sign-in: the relay says again if it
    /// stands. False when there is none, or the room is gone for everyone.
    fn forgive(&mut self) -> bool {
        if !self.j.removed || self.j.deleted {
            return false;
        }
        (self.j.removed, self.j.revoked, self.j.left_org) = (false, false, false);
        self.persist();
        true
    }

    /// For an invite to this same room: whether this guest is out of it, so the invite can let
    /// them back in without leaving first. If so nothing more is saved, as the new join writes
    /// the same file; `keep` undoes that.
    fn give_way(&mut self) -> bool {
        self.closed = (self.j.removed || self.other_account || self.not_let_in) && !self.j.deleted;
        self.closed
    }

    /// The invite `give_way` made room for didn't work: this guest's place is saved again.
    fn keep(&mut self) {
        self.closed = false;
        self.persist();
    }

    /// The host deleted the room on the relay: nothing more can reach it.
    pub fn deleted(&mut self) {
        self.j.deleted = true;
        self.removed();
    }

    /// The relay says this guest is no longer in the host's organization.
    pub fn left_org(&mut self) {
        self.j.left_org = true;
        self.removed();
    }

    /// Why nothing can be sent to a room this guest is out of.
    fn ended(&self) -> &'static str {
        if self.j.deleted {
            "The owner stopped sharing this project."
        } else if self.j.left_org {
            "This project no longer lets your Yoke account in."
        } else {
            "The owner removed you from this project."
        }
    }

    /// `seq` is the frame's place in the room's order, None for a frame the relay doesn't store.
    fn open_body<T: serde::de::DeserializeOwned>(
        &mut self,
        kind: &str,
        body: &str,
        seq: Option<u64>,
    ) -> Option<(String, T)> {
        match self.key.open(Sender::Host, kind, &self.j.room, body) {
            Ok((id, plain)) => match serde_json::from_slice(&plain) {
                Ok(v) => {
                    if self.problem.as_deref() == Some(crate::seal::UPDATE_REQUIRED) {
                        self.problem = None;
                    }
                    // A stored frame the host sealed under this guest's key after the one labeled
                    // newer: that label was the relay's word, not the host's. A replay of an older
                    // frame, or one with no place in the order, doesn't count.
                    let after = |at: Option<u64>| seq.is_some_and(|s| at.is_none_or(|a| s > a));
                    if self.newer.is_some_and(|(_, at)| after(at)) {
                        self.newer = None;
                        if self.problem.as_deref() == Some(crate::device::epochs::WAITING) {
                            self.problem = None;
                        }
                    }
                    Some((id, v))
                }
                Err(e) => {
                    eprintln!("yoke: an unreadable {kind} from the host: {e}");
                    None
                }
            },
            Err(e) => {
                eprintln!("yoke: a {kind} frame couldn't be opened: {e}");
                self.problem = Some(format!(
                    "Messages in this project can't be opened: {e}. Ask the owner for a new link."
                ));
                None
            }
        }
    }

    /// This Mac's copy of the project's direct messages.
    pub fn dms(&self) -> crate::dm::Store {
        crate::dm::Store::new(&self.dir, &self.j.room)
    }

    /// Whether the connected relay carries direct messages, from its hello.
    pub fn set_dm_relay(&mut self, carries: bool) {
        self.dm_relay = carries;
    }

    /// A direct message from this person to `to`, the host or another person let in. A Viewer
    /// may only answer someone who wrote to them.
    pub fn queue_dm(
        &mut self,
        to: &str,
        text: &str,
        picture: Option<String>,
    ) -> Result<(), String> {
        use crate::dm;
        if self.j.removed {
            return Err(self.ended().into());
        }
        self.let_in().map_err(|_| dm::NOT_IN.to_string())?;
        if !self.connected || !self.dm_relay {
            return Err(dm::NO_RELAY.into());
        }
        let store = self.dms();
        if self.j.access == crate::room::RoomRole::Viewer
            && !store.heard_from(to).map_err(|e| e.to_string())?
        {
            return Err(dm::VIEWER_STARTS.into());
        }
        let now = now_ms();
        let m = dm::compose(&self.j.member, to, text, now)?.with_picture(picture)?;
        store
            .keep(&self.j.member, &m, now)
            .map_err(|e| e.to_string())?;
        self.dm_out.push_back(dm::seal(
            &self.key,
            Sender::Guest,
            &self.j.room,
            &dm::Sealed::Message(m),
        ));
        Ok(())
    }

    /// This person's own message `id` to `to` again, for one not delivered.
    pub fn queue_dm_again(&mut self, to: &str, id: &str) -> Result<(), String> {
        use crate::dm;
        if self.j.removed {
            return Err(self.ended().into());
        }
        self.let_in().map_err(|_| dm::NOT_IN.to_string())?;
        if !self.connected || !self.dm_relay {
            return Err(dm::NO_RELAY.into());
        }
        let m = self
            .dms()
            .sent(&self.j.member, to, id)
            .map_err(|e| e.to_string())?
            .ok_or(dm::NO_SUCH)?;
        self.dm_out.push_back(dm::seal(
            &self.key,
            Sender::Guest,
            &self.j.room,
            &dm::Sealed::Message(m),
        ));
        Ok(())
    }

    /// Tell the host's app that this one can read private channels and takes messages for this
    /// person's own agents, at most every `READS_RESEND_MS`; at once if an older Yoke said only
    /// the first.
    fn say_reads(&mut self) -> Option<Frame> {
        let now = now_ms();
        let lately = self.j.asks_said && now.abs_diff(self.j.reads_said) < READS_RESEND_MS;
        if !self.connected || !self.dm_relay || lately {
            return None;
        }
        let said = crate::dm::Sealed::Reads {
            from: self.j.member.clone(),
            to: self.j.host.clone()?,
            asks: true,
            browser: false,
        };
        self.j.reads_said = now;
        self.j.asks_said = true;
        self.persist();
        Some(crate::dm::seal(
            &self.key,
            Sender::Guest,
            &self.j.room,
            &said,
        ))
    }

    /// A direct message or receipt for this person, from the host or another person let in.
    fn on_dm(&mut self, f: &Frame) {
        use crate::dm;
        let Some(from) = f.from.as_deref().filter(|f| !f.is_empty()) else {
            return;
        };
        if self.j.removed || self.let_in().is_err() {
            return;
        }
        let sender = if self.is_host(Some(from)) {
            Sender::Host
        } else {
            Sender::Guest
        };
        let body = f.body.as_deref().unwrap_or("");
        let store = self.dms();
        let me = self.j.member.clone();
        match dm::open(&self.key, sender, &self.j.room, from, &me, body) {
            Ok(dm::Sealed::Message(m)) => {
                // Not kept: left for the relay to replay on the next connection.
                let receipt = match store.take(&me, &m, now_ms()) {
                    Ok(receipt) => receipt,
                    Err(e) => {
                        eprintln!("yoke: keeping a direct message: {e}");
                        return;
                    }
                };
                self.dm_out
                    .push_back(dm::seal(&self.key, Sender::Guest, &self.j.room, &receipt));
            }
            Ok(dm::Sealed::Receipt { of, picture, .. }) => {
                if let Err(e) = store.delivered(&me, from, &of, picture) {
                    eprintln!("yoke: noting a direct message delivered: {e}");
                }
            }
            // Only the host's app moves the project; the connection ends so `run` follows it.
            Ok(dm::Sealed::Moved {
                relay,
                room,
                secret,
                ..
            }) if sender == Sender::Host => {
                self.j.moving = Some(Moving {
                    relay: relay.trim_end_matches('/').into(),
                    room: room.to_ascii_lowercase(),
                    secret,
                });
                self.rejoin = true;
            }
            Ok(dm::Sealed::Moved { .. }) => {
                eprintln!("yoke: a move notice from {from:?}, who isn't the host, was refused")
            }
            Ok(dm::Sealed::Channels { keys, shared, .. }) if sender == Sender::Host => {
                // Noted while the list still says so: this one may say a channel is open now.
                let unnoted = |p: &&mut Pending| p.ack.is_none() && p.to.is_none();
                let mut outbox = std::mem::take(&mut self.j.outbox);
                for p in outbox.iter_mut().filter(unnoted) {
                    p.to = self.to_older(p);
                }
                self.j.outbox = outbox;
                self.j.channel_keys = keys;
                self.j.shared = shared;
                for body in std::mem::take(&mut self.j.sealed) {
                    if !self.open_channel(&body) {
                        self.j.sealed.push(body);
                    }
                }
                self.persist();
            }
            Ok(dm::Sealed::Ask(ask)) if sender == Sender::Host => {
                if !self.on_ask(ask) {
                    return;
                }
            }
            Ok(dm::Sealed::Heard { id, ended, .. }) if sender == Sender::Host => {
                self.on_heard(&id, ended)
            }
            Ok(dm::Sealed::Halt { id, .. }) if sender == Sender::Host => self.on_halt(&id),
            Ok(dm::Sealed::Ask(_) | dm::Sealed::Heard { .. } | dm::Sealed::Halt { .. }) => {
                eprintln!(
                    "yoke: a message for an agent from {from:?}, who isn't the host, was refused"
                )
            }
            // Said to the host's app alone.
            Ok(dm::Sealed::Reads { .. } | dm::Sealed::Stands { .. }) => {}
            // This app can't join a call yet.
            Ok(dm::Sealed::CallKey(_)) => {}
            Ok(dm::Sealed::Channels { .. }) => {
                eprintln!("yoke: channel keys from {from:?}, who isn't the host, were refused")
            }
            Err(e) => eprintln!("yoke: a direct message from {from:?} was refused: {e}"),
        }
        // Handled, so a reconnect doesn't replay it: frames come in `seq` order.
        if let Some(seq) = f.seq.filter(|&s| s > self.j.last_seq) {
            self.j.last_seq = seq;
            self.persist();
        }
    }

    /// Take in one frame from the relay.
    pub fn on_frame(&mut self, f: Frame, now: Instant) {
        // From the host or another person let in; the relay routes them to us alone.
        if f.kind == crate::dm::KIND {
            self.on_dm(&f);
            return;
        }
        // Only the host speaks to guests; another guest's presence or canvas isn't ours to read.
        if !self.is_host(f.from.as_deref()) {
            if f.kind == "error" && f.error.as_deref() == Some("bad_type") {
                // Before Admit, or without the room key, what it kept is still to come.
                if self.let_in().is_ok() {
                    (self.caught_up, self.saved_until) = (Some(now), now);
                }
            } else if f.kind == "error" {
                eprintln!(
                    "yoke: the relay refused a frame: {}",
                    f.error.as_deref().unwrap_or("?")
                );
            }
            return;
        }
        if f.seq.is_some_and(|s| s <= self.j.last_seq) {
            return;
        }
        let body = f.body.clone().unwrap_or_default();
        if crate::keywrap::is_keywrap(&body) {
            self.on_key(&body, f.seq, now);
            return;
        }
        if self.key_ask.is_some() {
            // Not readable yet. `last_seq` stays put, so the relay replays it once the key comes.
            return;
        }
        // A private channel's epochs are its own, not the room key's.
        if f.kind == crate::room::CHANNEL {
            if !self.open_channel(&body) {
                self.j.sealed.push(body);
                let mut bytes: usize = self.j.sealed.iter().map(String::len).sum();
                while self.j.sealed.len() > SEALED_KEPT || bytes > SEALED_BYTES {
                    bytes -= self.j.sealed.remove(0).len();
                }
            }
            self.host_seen = Some(now);
            if let Some(s) = f.seq {
                self.j.last_seq = s;
            }
            self.persist();
            return;
        }
        if let Ok(epoch) = crate::seal::epoch_of(&body) {
            if epoch > self.key.epoch() {
                // Kept unread for the same reason, until the new key's row is opened. Only a label
                // until a body opens: a frame the host seals under this guest's key clears it.
                if self.newer.is_none_or(|(e, _)| epoch >= e) {
                    self.newer = Some((epoch, f.seq));
                }
                self.problem = Some(crate::device::epochs::WAITING.into());
                return;
            }
        }
        if matches!(
            f.kind.as_str(),
            "presence" | "event" | "beads" | "agents" | "yjs" | "ack" | "registry"
        ) && matches!(
            crate::seal::check_version(&body),
            Err(crate::seal::SealError::Version)
        ) {
            self.problem = Some(crate::seal::UPDATE_REQUIRED.into());
            return;
        }
        match f.kind.as_str() {
            "registry" => {
                // A cached directory is neither a live heartbeat nor a chat cursor.
                if self.let_in().is_ok() && !self.j.removed {
                    if let Some((_, registry)) = self.open_body("registry", &body, None) {
                        self.j.registry = Some(registry);
                        self.persist();
                    }
                }
                return;
            }
            "presence" if crate::library_room::is_library(&body) => {
                self.host_seen = Some(now);
                if let Err(e) = self.on_library(&body, now) {
                    eprintln!("yoke: a Library part from the host was refused: {e}");
                }
                return;
            }
            "presence" => {
                if let Some((id, v)) = self.open_body::<serde_json::Value>("presence", &body, f.seq)
                {
                    self.host_seen = Some(now);
                    if id == crate::canvas_room::CURSOR_ID {
                        self.on_cursor(v);
                    } else if id == HOST {
                        self.library_unicast = Some(v["libraryUnicast"].as_bool() == Some(true));
                    }
                }
                return;
            }
            "event" => {
                let opened = self.open_body::<crate::room::Placed<Event>>("event", &body, f.seq);
                if let Some((id, mut e)) = opened {
                    if let Some(n) = id.strip_prefix('e').and_then(|n| n.parse().ok()) {
                        crate::help_tickets::clean(&mut e.event);
                        self.j.events.entry(n).or_insert(e.event);
                        if let Some(channel) = e.channel {
                            self.j.in_channel.insert(n, channel);
                        }
                    }
                }
            }
            "beads" => {
                self.j.beads = self
                    .open_body("beads", &body, f.seq)
                    .map(|(_, v)| v)
                    .or(self.j.beads.take())
            }
            "agents" => {
                let opened: Option<serde_json::Value> =
                    self.open_body("agents", &body, f.seq).map(|(_, v)| v);
                if let Some(v) = opened {
                    self.j.agents = Some(v.clone());
                    if let Some(mac) = self.current_mac() {
                        self.note_local_mac(mac);
                    }
                    self.reconcile_offers(&v);
                }
            }
            "yjs" => match crate::canvas_room::open(&self.key, Sender::Host, &self.j.room, &body) {
                Ok(p) => {
                    crate::canvas_room::push(&mut self.canvas_in, p);
                    if let Some(n) = &self.on_canvas {
                        n();
                    }
                }
                Err(e) => eprintln!("yoke: a canvas change from the host was refused: {e}"),
            },
            "ack" => {
                #[derive(Deserialize)]
                struct Acked {
                    id: String,
                    ack: Ack,
                }
                if let Some((sealed_id, a)) = self.open_body::<Acked>("ack", &body, f.seq) {
                    if a.id == sealed_id && self.asks.iter().any(|x| x.id == a.id) {
                        self.on_answer(&a.id, a.ack);
                    } else if let Some(p) = self
                        .j
                        .outbox
                        .iter_mut()
                        .find(|p| p.id == a.id && a.id == sealed_id)
                    {
                        // A host that predates asking an agent by name reads one as a message it can't parse.
                        p.ack = Some(match a.ack {
                            Ack::Refused { error }
                                if (p.cook.is_some() || p.agent.is_some())
                                    && error.starts_with(NOT_A_MESSAGE) =>
                            {
                                Ack::Refused {
                                    error: HOST_TOO_OLD_FOR_AGENTS.into(),
                                }
                            }
                            Ack::Refused { error } => Ack::Refused {
                                error: in_words(error),
                            },
                            ack => ack,
                        });
                    }
                }
            }
            _ => {}
        }
        self.host_seen = Some(now);
        if let Some(s) = f.seq {
            self.j.last_seq = s;
        }
        self.prune();
        self.persist();
    }

    /// Read a private channel's event with the key handed for it, if this person holds one that
    /// opens it. True when it is done with: read, or not a sealed event at all.
    fn open_channel(&mut self, body: &str) -> bool {
        if crate::seal::epoch_of(body).is_err() {
            return true;
        }
        let room = &self.j.room;
        for (channel, keys) in &self.j.channel_keys {
            // The newest first: the older ones open what was said before someone was removed.
            let opened = (keys.iter().rev())
                .filter_map(|k| RoomKey::decode(k))
                .find_map(|k| k.open(Sender::Host, crate::room::CHANNEL, room, body).ok());
            let Some((id, plain)) = opened else {
                continue;
            };
            let n = id.strip_prefix('e').and_then(|n| n.parse::<u64>().ok());
            match (n, serde_json::from_slice::<Event>(&plain)) {
                (Some(n), Ok(mut e)) => {
                    crate::help_tickets::clean(&mut e);
                    self.j.events.entry(n).or_insert(e);
                    self.j.in_channel.insert(n, channel.clone());
                }
                _ => eprintln!("yoke: an unreadable message in a private channel from the host"),
            }
            return true;
        }
        false
    }

    /// The host's app handing over the room key, wrapped to this guest's one-time key. Another
    /// guest's, or one after the key came, is passed over.
    fn on_key(&mut self, body: &str, seq: Option<u64>, now: Instant) {
        let Some(secret) = &self.key_ask else {
            if let Some(s) = seq {
                self.j.last_seq = s;
            }
            return;
        };
        let token = self.j.key_token.as_deref().unwrap_or_default();
        let Some(key) = crate::keywrap::unwrap(secret, token, body, &self.j.room, &self.j.member)
        else {
            return;
        };
        self.j.key = key.encode();
        self.j.key_ask = None;
        self.j.key_token = None;
        self.key = key;
        self.key_ask = None;
        self.canvas_resync = true;
        self.host_seen = Some(now);
        // `last_seq` stays where it was: the relay replays everything after it on the new socket.
        self.rejoin = true;
        self.persist();
    }

    /// Whether the socket should reconnect now, once.
    fn take_rejoin(&mut self) -> bool {
        std::mem::take(&mut self.rejoin)
    }

    /// Where the host moved the project, while this app hasn't followed yet.
    pub fn moving(&self) -> Option<Moving> {
        self.j.moving.clone()
    }

    /// The invite that follows `m`: its secret, with the room key this app already holds.
    fn follow_invite(&self, m: &Moving) -> Invite {
        Invite {
            relay: m.relay.clone(),
            room: m.room.clone(),
            key: Some(self.j.key.clone()),
            token: None,
            secret: m.secret.clone(),
            name: self.j.project.clone(),
        }
    }

    /// The move `m` was followed: `member` is let in to the new room. This app keeps the room key,
    /// what it holds of the project and its direct messages, now under the new room's id.
    /// Nothing changes unless all of it is saved: a failure leaves the old room, and the move
    /// waiting for the next pass.
    fn moved(&mut self, m: &Moving, member: String, membership: Option<String>) -> io::Result<()> {
        let was = self.j.clone();
        let dm = self.dir.join("dm");
        let (from, to) = (dm.join(&was.room), dm.join(&m.room));
        let carried = from.exists() && !to.exists();
        if carried {
            std::fs::rename(&from, &to)?;
        }
        let offers = self.offers_for(&m.room);
        let mut frames: Vec<Frame> = self.asks.iter().map(|a| a.frame.clone()).collect();
        for f in &mut frames {
            self.seal_for(&m.room, f);
        }
        self.j.offers = offers;
        self.j.registry = None;
        let before = crate::agent_mac::project(&self.j.relay, &self.j.room);
        if before != crate::agent_mac::project(&m.relay, &m.room)
            && !self.j.mac_before.contains(&before)
        {
            self.j.mac_before.push(before);
        }
        self.j.room = m.room.clone();
        self.j.keep_agent_rooms(was.own_agent_history());
        if let Some(agents) = self.j.agents.as_mut().and_then(|a| a.as_object_mut()) {
            agents.remove("owner_agent_mac");
        }
        self.j.relay = m.relay.clone();
        self.j.member = member;
        self.j.membership = membership;
        self.j.last_seq = 0;
        self.j.moving = None;
        if let Err(e) = self.save() {
            self.j = was;
            // Left under the new id, it comes along when the move goes through.
            if carried {
                if let Err(back) = std::fs::rename(&to, &from) {
                    eprintln!("yoke: moving direct messages back after a failed move: {back}");
                }
            }
            return Err(e);
        }
        for (a, f) in self.asks.iter_mut().zip(frames) {
            a.frame = f;
            a.before.push(was.room.clone());
        }
        self.problem = None;
        Ok(())
    }

    /// The move can't be followed: say so, and stay in the old room.
    fn move_refused(&mut self, why: &str) {
        eprintln!("yoke: following the host's move: {why}");
        self.j.moving = None;
        self.problem = Some(MOVE_FAILED.into());
        self.persist();
    }

    /// Let in, and not waiting for a newer room key.
    fn may_send(&self) -> Result<(), String> {
        if self.newer.is_some() {
            return Err(crate::device::epochs::WAITING.into());
        }
        self.let_in()
    }

    /// Err until the host lets this guest in. The relay's word isn't enough for one whose link had
    /// no room key: the key comes only at an Admit pressed after their ask for it, and nothing is
    /// sealed without it.
    fn let_in(&self) -> Result<(), String> {
        if self.j.admitted && self.key_ask.is_none() {
            return Ok(());
        }
        Err("Wait for the owner to let you in first.".into())
    }

    /// Someone's cursor, as the host passed it on; our own comes back too and is dropped.
    fn on_cursor(&mut self, v: serde_json::Value) {
        let Ok(seen) = serde_json::from_value::<Seen>(v) else {
            return;
        };
        if seen.from == self.j.member || seen.cursor.check().is_err() {
            return;
        }
        self.cursors_in.retain(|c| c.from != seen.from);
        // A bounded list: one cursor per member, and a room has few.
        if self.cursors_in.len() >= crate::canvas_room::INBOX_MAX {
            self.cursors_in.remove(0);
        }
        self.cursors_in.push(seen);
        if let Some(n) = &self.on_canvas {
            n();
        }
    }

    /// Canvas parts and others' newest cursors from the host since the last
    /// call, and whether the connection came back meanwhile.
    pub fn take_canvas(&mut self) -> CanvasTake {
        CanvasTake {
            parts: std::mem::take(&mut self.canvas_in),
            resync: std::mem::take(&mut self.canvas_resync),
            cursors: std::mem::take(&mut self.cursors_in),
        }
    }

    /// A sealed word to the host's app that this guest's socket just came up, so it says it is
    /// here at once (`crate::room::GUEST_HERE`). None before the host lets us in: nothing of the
    /// host's reaches us then.
    pub fn here(&self) -> Option<Frame> {
        self.may_send().ok()?;
        Some(Frame {
            v: 1,
            kind: "presence".into(),
            body: Some(self.key.seal(
                Sender::Guest,
                "presence",
                &self.j.room,
                crate::room::GUEST_HERE,
                b"{}",
            )),
            ..Default::default()
        })
    }

    /// Seal this window's cursor for the socket. Only the newest is kept, and
    /// none while disconnected or before the host admits us (the relay would refuse it).
    pub fn queue_cursor(&mut self, c: &Cursor) -> Result<(), String> {
        if self.j.removed {
            return Err(self.ended().into());
        }
        c.check()?;
        if self.connected && self.may_send().is_ok() {
            self.cursor_out = Some(crate::canvas_room::seal_cursor(
                &self.key,
                Sender::Guest,
                &self.j.room,
                c,
            ));
        }
        Ok(())
    }

    /// Seal canvas parts for the socket to send. Ok means sent or dropped:
    /// none are kept while disconnected or past the connection, because the
    /// sync each admitted connection asks for (`resync`) brings what they
    /// carried. Err only for parts that can't be sent at all.
    pub fn queue_canvas(&mut self, parts: &[Part]) -> Result<(), String> {
        if self.j.removed {
            return Err(self.ended().into());
        }
        // Until the key comes, nothing can be sealed; the key's arrival asks for a sync.
        if self.key_ask.is_some() {
            return Ok(());
        }
        // A Viewer asks for canvases and changes none; the host would drop a change anyway.
        let viewer = self.j.access == crate::room::RoomRole::Viewer;
        let frames = parts
            .iter()
            .filter(|p| !viewer || matches!(p.op.as_str(), "sync1" | "list"))
            .map(|p| crate::canvas_room::seal(&self.key, Sender::Guest, &self.j.room, p))
            .collect::<Result<Vec<_>, _>>()?;
        if self.connected {
            for f in frames {
                crate::canvas_room::push(&mut self.canvas_out, f);
            }
        }
        Ok(())
    }

    fn take_canvas_out(&mut self) -> Vec<Frame> {
        let mut out = std::mem::take(&mut self.canvas_out);
        out.extend(self.cursor_out.take());
        out
    }

    /// Seal a Library ask for the socket; its request id, to wait on. A Viewer adds nothing.
    pub fn queue_library(
        &mut self,
        ask: &crate::library_room::Ask,
        payload: &[u8],
    ) -> Result<String, String> {
        if self.j.removed {
            return Err(self.ended().into());
        }
        if self.j.access == crate::room::RoomRole::Viewer
            && matches!(ask, crate::library_room::Ask::Add { .. })
        {
            return Err(format!("{VIEWER_ONLY}."));
        }
        if ask.changes().is_some()
            && !matches!(
                self.j.access,
                crate::room::RoomRole::Owner | crate::room::RoomRole::Lead
            )
        {
            return Err(format!("{}.", crate::library_room::OWNERS_EDIT));
        }
        if matches!(ask, crate::library_room::Ask::Memory {})
            && self.j.access != crate::room::RoomRole::Owner
        {
            return Err(format!("{}.", crate::library_room::OWNERS_MEMORY));
        }
        if matches!(ask, crate::library_room::Ask::Pictures { .. })
            && self.j.access != crate::room::RoomRole::Owner
        {
            return Err(format!("{}.", crate::library_room::OWNERS_PICTURES));
        }
        if matches!(ask, crate::library_room::Ask::CheckIns {})
            && self.j.access != crate::room::RoomRole::Owner
        {
            return Err(format!("{}.", crate::library_room::OWNERS_CHECK_INS));
        }
        self.may_send()?;
        if !self.connected || !self.host_online(Instant::now()) {
            return Err(LIBRARY_OFFLINE.into());
        }
        match self.library_unicast {
            Some(true) => {}
            Some(false) => return Err(LIBRARY_HOST_UPDATE.into()),
            None => return Err(LIBRARY_WAITING.into()),
        }
        let req = crate::library_room::new_req();
        let frames = crate::library_room::seal_ask(
            &self.key,
            &self.j.room,
            &req,
            &self.j.member,
            ask,
            payload,
        )?;
        self.library_out
            .extend(frames.into_iter().map(|f| (req.clone(), f)));
        self.library_waiting.insert(req.clone());
        Ok(req)
    }

    /// The host's whole answer to Library request `req`, once it is in.
    pub fn library_answer(
        &mut self,
        req: &str,
    ) -> Option<Result<crate::library_room::Message, String>> {
        self.library_done.remove(req)
    }

    pub fn forget_library(&mut self, req: &str) {
        self.library_waiting.remove(req);
        self.library_done.remove(req);
        self.library_sent.remove(req);
        // A part not yet sent for it never leaves.
        self.library_out.retain(|(r, _)| r != req);
    }

    /// Where request `req` stands: some of it still to send, all of it sent (when its last part
    /// left), or unknown to this room, as after the room was opened again since it was asked.
    pub fn library_state(&self, req: &str) -> LibraryAsk {
        if self.library_done.contains_key(req) {
            return LibraryAsk::Done;
        }
        match self.library_sent.get(req) {
            Some(&at) => LibraryAsk::Sent(at),
            None if self.library_waiting.contains(req) => LibraryAsk::Sending,
            None => LibraryAsk::Unknown,
        }
    }

    /// Request `req`'s last part has gone: its wait for the host's answer starts now.
    fn library_part_sent(&mut self, req: &str) {
        if self.library_waiting.contains(req) {
            self.library_sent.insert(req.into(), Instant::now());
        }
    }

    /// Whether Library parts wait to be sent: the socket then reads only briefly between them.
    fn library_pending(&self) -> bool {
        !self.library_out.is_empty()
    }

    /// Stop: no part of an add leaves after it, even one being written now, and the window's
    /// wait ends.
    fn stop_library(&mut self) {
        if let Some(tcp) = self.tcp.take() {
            let _ = tcp.shutdown(std::net::Shutdown::Both);
        }
        self.library_out.clear();
        self.library_sent.clear();
        for req in std::mem::take(&mut self.library_waiting) {
            self.library_done.insert(req, Err(LIBRARY_STOPPED.into()));
        }
    }

    /// A part of the host's Library answer: kept only for a request this window is waiting on.
    fn on_library(&mut self, body: &str, now: Instant) -> Result<(), String> {
        if !crate::library_room::request_id(body)
            .is_some_and(|req| self.library_waiting.contains(req))
        {
            return Ok(());
        }
        let p = crate::library_room::open(&self.key, Sender::Host, &self.j.room, body)?;
        // The request ID is visible on the wire. Only our own parts may extend the wait.
        if p.recipient.as_deref() != Some(self.j.member.as_str())
            || !self.library_waiting.contains(&p.req)
        {
            return Ok(());
        }
        let req = p.req.clone();
        self.library_seen = Some(now);
        if let Some(done) = self.library_in.take(&req, p, now) {
            self.library_waiting.remove(&req);
            self.library_done.insert(req, done);
        }
        Ok(())
    }

    /// What to send now, in order: canvas edits, then messages not yet sent (with their ids).
    /// Taken together, so a Send to agents queued after an edit never overtakes it.
    fn outgoing(&mut self, sent: &HashSet<String>) -> Vec<(Option<String>, Frame)> {
        // Without the key only the ask for it can go, once per connection; messages wait.
        if let Some(s) = &self.key_ask {
            let token = self.j.key_token.as_deref().unwrap_or_default();
            if sent.contains(KEY_ASK_ID) {
                return Vec::new();
            }
            let Some(body) = s.ask_body(token, &self.j.room, &self.j.member) else {
                return Vec::new();
            };
            let ask = Frame {
                v: 1,
                kind: "send".into(),
                body: Some(body),
                ..Frame::default()
            };
            return vec![(Some(KEY_ASK_ID.into()), ask)];
        }
        if self.newer.is_some() {
            // Under the old key the host would drop it: it waits in the outbox instead.
            return Vec::new();
        }
        let mut out: Vec<(Option<String>, Frame)> = self
            .take_canvas_out()
            .into_iter()
            .map(|f| (None, f))
            .collect();
        if self.let_in().is_ok() {
            out.extend(self.say_reads().map(|f| (None, f)));
            out.extend(self.dm_out.drain(..).map(|f| (None, f)));
            out.extend(self.asks_out().into_iter().map(|f| (None, f)));
        }
        out.extend(
            self.unacked()
                .into_iter()
                .filter(|(id, _)| !sent.contains(id))
                .map(|(id, f)| (Some(id), f)),
        );
        out.extend(
            self.asks
                .iter()
                .filter(|a| a.answer.is_none() && !a.quiet && !sent.contains(&a.id))
                .map(|a| (Some(a.id.clone()), a.frame.clone())),
        );
        // One Library part per pass, after everything else. The last part of a request says
        // which, so its time is kept once it has actually gone (`library_part_sent`).
        if let Some((req, f)) = self.library_out.pop_front() {
            let last = !self.library_out.iter().any(|(r, _)| r == &req);
            out.push((last.then(|| format!("{LIBRARY_LAST}{req}")), f));
        }
        out
    }

    /// Drop sent messages once the thread shows them.
    fn prune(&mut self) {
        let shown: HashSet<&str> = self
            .j
            .events
            .values()
            .filter_map(|e| match e {
                Event::Sent { id, .. } => Some(id.as_str()),
                Event::Bot { id, role, .. } if role == "me" => Some(id.as_str()),
                _ => None,
            })
            .collect();
        self.j.outbox.retain(
            |p| !matches!(&p.ack, Some(Ack::Sent { message }) if shown.contains(message.as_str())),
        );
    }

    pub fn host_online(&self, now: Instant) -> bool {
        self.connected
            && self
                .host_seen
                .is_some_and(|t| now.duration_since(t) < HOST_GONE_AFTER)
    }

    pub fn view(&self, now: Instant) -> GuestView {
        GuestView {
            registry: self.j.registry.clone().filter(|_| {
                self.let_in().is_ok() && !self.j.removed && !self.other_account && !self.not_let_in
            }),
            room: self.j.room.clone(),
            member: self.j.member.clone(),
            name: self.j.name.clone(),
            connected: self.connected,
            host_online: self.host_online(now),
            admitted: self.let_in().is_ok(),
            access: self.j.access,
            removed: self.j.removed,
            revoked: self.j.revoked,
            deleted: self.j.deleted,
            left_org: self.j.left_org,
            other_account: self.other_account,
            not_let_in: self.not_let_in,
            problem: self.problem.clone(),
            omitted_beads: self
                .j
                .beads
                .as_ref()
                .and_then(|b| b["omitted"].as_u64())
                .unwrap_or(0),
            omitted_open_beads: self
                .j
                .beads
                .as_ref()
                .and_then(|b| b["omitted_open"].as_u64().or_else(|| b["omitted"].as_u64()))
                .unwrap_or(0),
            outbox: self.j.outbox.clone(),
            host: self.shared_host(),
            host_id: self.j.host.clone(),
            moved_from: self.moved_from.clone(),
            channels: self.j.shared.as_ref().map(|s| GuestChannels {
                view: crate::channels::View {
                    threads: s.threads.clone(),
                    ..crate::channels::view_from(&s.channels, self.placed())
                },
                names: s.names.clone(),
            }),
            hires: (self.asks.iter())
                .filter(|a| a.held)
                .filter_map(|a| {
                    Some(HeldHire {
                        id: a.id.clone(),
                        name: a.hire.clone()?,
                        state: match &a.answer {
                            None if a.no_room => HireState::Room,
                            None if a.starts => HireState::Starting,
                            None => HireState::Waiting,
                            Some(Ok(_)) => HireState::Added,
                            Some(Err(error)) => HireState::Refused {
                                error: error.clone(),
                            },
                        },
                    })
                })
                .collect(),
            offers: self.offers(),
            folder: self.j.folder.clone(),
            agent_asks: self.ask_views(),
        }
    }

    fn shared_host(&self) -> Option<SharedHost> {
        let sent = self.j.agents.as_ref()?.get("host")?;
        let mut host = SharedHost::deserialize(sent).ok()?;
        host.name = crate::chat::display_name(&host.name);
        (!host.name.is_empty()).then_some(host)
    }

    /// `lines` without their numbers, pictures in full: the window's copy is `Guest::window_thread`.
    #[cfg(test)]
    pub(crate) fn thread(&self) -> Vec<Event> {
        self.lines().into_iter().map(|(_, e)| e).collect()
    }

    /// Whether an event was said in a channel this person can't read any more.
    fn closed(&self) -> impl Fn(&Event) -> bool + '_ {
        let placed = self.placed();
        move |e| {
            let channel = crate::channels::message_of(e).and_then(|m| placed.get(m));
            (channel.zip(self.j.shared.as_ref()))
                .is_some_and(|(id, s)| !s.channels.iter().any(|c| &c.id == id))
        }
    }

    /// The data URL behind an image reference in the window's copy of this thread
    /// (`Guest::window_thread`). It reads only what `lines` shows of this room: a message here can
    /// name any thread on this Mac, or a channel this person can't read.
    fn image(&self, reference: &str) -> Option<String> {
        let (thread, at, n) = crate::chat::image_place(reference)?;
        let e = self.j.events.get(&at).filter(|_| thread == self.j.room)?;
        (!self.closed()(e))
            .then(|| crate::chat::nth_image(e, n))
            .flatten()
    }

    /// The thread as the window draws it: every message, steer and interrupt went to this room, and the host's own
    /// go by the name they share now, not the one each was sent under. What was said in a channel
    /// this person can't read any more is left out, rather than shown as said in General.
    /// Each event comes with the number the host gave it, which names its images. A cancel the host
    /// hasn't sent back yet has none, and no images either.
    fn lines(&self) -> Vec<crate::chat::Line> {
        let host = self.shared_host();
        let closed = self.closed();
        let came = |c: &str| {
            self.j
                .events
                .values()
                .any(|e| matches!(e, Event::Cancelled { id, .. } if id == c))
        };
        let cancelled = self.cancelled.iter().filter(|(id, _)| !came(id));
        let cancelled = cancelled.map(|(id, at)| Event::Cancelled {
            id: id.clone(),
            at: *at,
            deleted: false,
        });
        let line = |e: &Event| match e {
            Event::Reaction { id, .. } => Some(id.clone()),
            _ => None,
        };
        let lines: HashSet<String> = self.j.events.values().filter_map(line).collect();
        let reacted =
            (self.reacted.iter()).filter(|e| line(e).is_some_and(|id| !lines.contains(&id)));
        // Neither has a number until its own line comes from the host.
        let unnumbered = cancelled.chain(reacted.cloned());
        (self.j.events.iter())
            .filter(|(_, e)| !closed(e))
            .map(|(n, e)| (*n, e.clone()))
            .chain(unnumbered.filter(|e| !closed(e)).map(|e| (0, e)))
            .map(|(n, mut e)| {
                if let Event::Sent { to, .. }
                | Event::Steered { to, .. }
                | Event::Interrupted { to, .. } = &mut e
                {
                    *to = self.j.room.clone();
                }
                if let Event::Sent { author, .. }
                | Event::Bot { author, .. }
                | Event::Steered { author, .. }
                | Event::Reaction { author, .. }
                | Event::Interrupted { author, .. } = &mut e
                {
                    if let (crate::chat::Role::Host, Some(host)) = (author.role, &host) {
                        author.name.clone_from(&host.name);
                    }
                }
                (n, e)
            })
            .collect()
    }

    /// The room as a project in the window's list.
    pub fn project(&self) -> Project {
        let shared = self
            .j
            .agents
            .as_ref()
            .and_then(|a| a["chief"].as_str())
            .map(str::to_string);
        // A host that doesn't share its chief: the last message's label, which is
        // the project's name when the host never named its Concierge.
        let chief = shared.or_else(|| {
            self.j.events.values().rev().find_map(|e| {
                match e {
                    // One no agent was given has none.
                    Event::Sent { label, .. } if !label.is_empty() => Some(label.clone()),
                    _ => None,
                }
            })
        });
        Project {
            id: self.j.room.clone(),
            name: if self.j.project.is_empty() {
                "Shared project".into()
            } else {
                self.j.project.clone()
            },
            folder: String::new(),
            kitchen: KitchenRef {
                host: "the owner's Mac".into(),
                name: "kitchen".into(),
            },
            chief: chief.unwrap_or_default(),
            subtitle: String::new(),
            remote_agent: None,
            improving: false,
        }
    }

    /// The shared beads; the host fits its snapshot to a frame as `{beads, omitted}`. Empty also
    /// before the host has sent any, which `sent_beads` tells apart.
    pub fn beads(&self) -> serde_json::Value {
        self.sent_beads().unwrap_or_else(|_| serde_json::json!([]))
    }

    /// The shared beads as last sent, kept while the host is away; else why there are none yet.
    pub fn sent_beads(&self) -> Result<serde_json::Value, String> {
        let sent = self.j.beads.as_ref().map(|b| b["beads"].clone());
        let why = match self.j.agents {
            Some(_) => TASKS_LEFT_OUT,
            None => TASKS_NOT_SENT,
        };
        sent.filter(|b| b.is_array()).ok_or_else(|| why.into())
    }

    pub fn agents(&self) -> Option<serde_json::Value> {
        self.j.agents.clone()
    }

    /// The project's jobs, as the host sent them with the agents (`jobs::View`); None when it
    /// sent none.
    pub fn jobs(&self) -> Option<serde_json::Value> {
        (self.j.agents.as_ref())
            .map(|a| a["jobs"].clone())
            .filter(|j| j.is_object())
    }

    /// Whether each job's rules hold, as the host worked it out with the agents
    /// (`rule_check::JobStatus` by job); None when it sent none.
    pub fn job_status(&self) -> Option<serde_json::Value> {
        (self.j.agents.as_ref())
            .map(|a| a["job_status"].clone())
            .filter(|s| s.is_object())
    }

    /// The jobs after this guest's change, shown at once rather than put back by the
    /// snapshot from before it.
    fn note_jobs(&mut self, view: &crate::jobs::View) {
        if let Some(a) = self.j.agents.as_mut().and_then(|a| a.as_object_mut()) {
            a.insert("jobs".into(), serde_json::json!(view));
        }
    }

    /// The latest tasks that became blocked or done (`task_changes::Change`), then the latest
    /// members put on a task's Consulted or Informed list (`task_changes::Added`, which has a
    /// `list` in place of `to`), as the host sent them with the beads; null until its beads have
    /// come.
    pub fn task_changes(&self) -> serde_json::Value {
        let Some(b) = &self.j.beads else {
            return serde_json::Value::Null;
        };
        let of = |key: &str| b[key].as_array().cloned().unwrap_or_default();
        serde_json::Value::Array([of("changes"), of("added")].concat())
    }

    /// The host's picks as its answer to a change gave them, until its next beads say otherwise.
    fn note_accountable(&mut self, bead: &str, after: Option<&crate::arci_lists::Entry>) {
        let Some(a) = (self.j.beads.as_mut())
            .and_then(|b| b.get_mut("accountable"))
            .and_then(|a| a.as_object_mut())
        else {
            return;
        };
        let id = after.and_then(|e| e.id());
        for (key, value) in [("chosen", after.map(|e| e.name())), ("chosen_ids", id)] {
            // A host from before ids sends no `chosen_ids`, and none is made up for it.
            let Some(of) = a.get_mut(key).and_then(|c| c.as_object_mut()) else {
                continue;
            };
            match value {
                Some(v) => of.insert(bead.into(), v.into()),
                None => of.remove(bead),
            };
        }
    }

    /// Whether this person is in `channel`, as the host's answer to their own change gave it, until
    /// the host next sends their channels.
    fn note_joined(&mut self, channel: &str, joined: bool) {
        let me = self.j.member.clone();
        let Some(list) = (self.j.shared.iter_mut())
            .flat_map(|s| &mut s.channels)
            .find(|c| c.id == channel)
            .and_then(|c| c.joined.as_mut())
        else {
            return;
        };
        list.retain(|m| *m != me);
        if joined {
            list.push(me);
        }
        self.persist();
    }

    /// Who is Accountable, as the host sent it with the beads: `{host, people, chosen, defaults}`,
    /// and `viewers`, the Viewers' ids and names, when there are any.
    pub fn accountable(&self) -> Option<serde_json::Value> {
        self.j
            .beads
            .as_ref()
            .map(|b| b["accountable"].clone())
            .filter(|a| a.is_object())
    }

    pub fn has_beads(&self) -> bool {
        self.beads().as_array().is_some_and(|a| !a.is_empty())
    }
}

/// Follow the host's move, when one is waiting: redeem the new room's link with this person's
/// sign-in, without the room held, then switch to it. The new room's socket address when it
/// moved. A relay Yoke doesn't trust, or a link it refuses, leaves the old room as it was; a
/// relay that can't be reached or a sign-in that fails is tried again on the next pass.
pub fn follow(
    room: &Mutex<GuestRoom>,
    default_relay: &str,
    redeem: &dyn Redeem,
    token: &crate::relay::Token,
) -> Option<String> {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let (m, invite, name) = {
        let r = lock();
        let m = r.moving()?;
        let invite = r.follow_invite(&m);
        (m, invite, r.j.name.clone())
    };
    if !crate::relay::trusted(&m.relay, default_relay) {
        lock().move_refused("the project moved to a server Yoke doesn't know");
        return None;
    }
    // A sign-in that can't be read now is tried again, like a relay that can't be reached.
    let member = match token(&invite.relay) {
        // Nobody is there to add a name: someone already in follows the project as before.
        Ok(t) => redeem.redeem_join(&invite, &name, &t, false),
        Err(e) => {
            eprintln!("yoke: following the host's move, to try again: not signed in: {e}");
            return None;
        }
    };
    let mut r = lock();
    // Left, or another move came, while this waited.
    if r.closed || r.moving().as_ref() != Some(&m) {
        return None;
    }
    match member {
        Ok((member, _, membership)) => match r.moved(&m, member, membership) {
            Ok(()) => Some(socket_url(&r.j.relay, &r.j.room)),
            Err(e) => {
                eprintln!("yoke: saving the moved room: {e}");
                None
            }
        },
        Err(e) if e == crate::relay::UNREACHABLE || e == REDEEM_SIGN_IN_REFUSED => {
            eprintln!("yoke: following the host's move, to try again: {e}");
            None
        }
        Err(e) => {
            r.move_refused(&e);
            None
        }
    }
}

/// A joined room's socket address.
fn socket_url(relay: &str, room: &str) -> String {
    format!(
        "{}/api/rooms/{}/ws",
        relay
            .replacen("https://", "wss://", 1)
            .replacen("http://", "ws://", 1),
        room
    )
}

/// Keep the room connected until `stop`, reconnecting with backoff, sending
/// unacked messages, and calling `changed` when what the window shows changed.
/// Each connection signs in with a fresh `token`, so one closed for an expired
/// token (4002) comes back.
pub fn run(
    room: &Mutex<GuestRoom>,
    token: &crate::relay::Token,
    url: &str,
    stop: &AtomicBool,
    changed: &dyn Fn(),
) {
    let next = || follow(room, &crate::relay::base(), &RelayRedeem, token);
    run_following(room, token, url, stop, changed, &next)
}

/// `run`, with `next` following a move the host made: the new room's socket address, if any.
fn run_following(
    room: &Mutex<GuestRoom>,
    token: &crate::relay::Token,
    url: &str,
    stop: &AtomicBool,
    changed: &dyn Fn(),
    next: &dyn Fn() -> Option<String>,
) {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let mut backoff = Duration::from_secs(1);
    let mut url = url.to_string();
    while !stop.load(Ordering::Relaxed) && !lock().j.removed {
        // Before each connection too: a move saved before Yoke quit is followed at launch.
        if let Some(to) = next() {
            url = to;
            changed();
        }
        // Following can end this connection: its project is already open here in the new room.
        if stop.load(Ordering::Relaxed) {
            changed();
            return;
        }
        let greeted = session(room, token, &url, stop, changed);
        lock().disconnected();
        changed();
        backoff = if greeted {
            Duration::from_secs(1)
        } else {
            (backoff * 2).min(BACKOFF_MAX)
        };
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// One connection; whether the relay said hello.
fn session(
    room: &Mutex<GuestRoom>,
    token: &crate::relay::Token,
    url: &str,
    stop: &AtomicBool,
    changed: &dyn Fn(),
) -> bool {
    let lock = || room.lock().unwrap_or_else(|e| e.into_inner());
    let token = match token(&crate::relay::socket_server(url)) {
        Ok(t) => t,
        Err(e) => {
            eprintln!("yoke: joined room: not signed in: {e}");
            return false;
        }
    };
    let mut ws = match crate::relay::connect(url) {
        Ok(ws) => ws,
        Err(e) => {
            eprintln!("yoke: joined room: {e}");
            return false;
        }
    };
    let auth = lock().auth(&token);
    if ws.send(Message::text(auth)).is_err() {
        return false;
    }
    lock().tcp = crate::relay::tcp_of(&ws);
    let (mut greeted, mut heard, mut pinged) = (false, Instant::now(), Instant::now());
    let connected = Instant::now();
    // Sent on this connection; a new one sends every unacked message again.
    let mut sent: HashSet<String> = HashSet::new();
    let mut shown = false;
    // While Library parts wait, a read waits only briefly, so the parts go out one per pass
    // without slowing to the idle read's pace.
    let mut brief = false;
    loop {
        let pending = lock().library_pending();
        if pending != brief {
            brief = pending;
            let wait = if brief {
                LIBRARY_READ
            } else {
                crate::relay::READ_EVERY
            };
            if crate::relay::read_for(&ws, wait).is_err() {
                return greeted;
            }
        }
        if stop.load(Ordering::Relaxed) {
            let _ = ws.close(None);
            return greeted;
        }
        if heard.elapsed() >= DEAD_AFTER {
            eprintln!("yoke: joined room: no word from the relay; reconnecting");
            return greeted;
        }
        if pinged.elapsed() >= PING_EVERY {
            pinged = Instant::now();
            if ws.send(Message::Ping(Default::default())).is_err() {
                return greeted;
            }
        }
        match ws.read() {
            Ok(m) => {
                heard = Instant::now();
                match m {
                    Message::Text(t) => {
                        let Ok(f) = serde_json::from_str::<Frame>(&t) else {
                            continue;
                        };
                        if f.kind == "hello" {
                            let v =
                                serde_json::from_str::<serde_json::Value>(&t).unwrap_or_default();
                            let admitted = v["admitted"].as_bool().unwrap_or(false);
                            greeted = true;
                            if lock().hello(admitted, v["host"].as_str(), hello_access(&v)) {
                                sent.clear();
                            }
                            lock().set_dm_relay(v["dm"].as_bool() == Some(true));
                            if ws.send(Message::text(REPLAYED)).is_err() {
                                return greeted;
                            }
                            let here = lock().here();
                            if let Some(f) = here {
                                let f = serde_json::to_string(&f).expect("serializable");
                                if ws.send(Message::text(f)).is_err() {
                                    return greeted;
                                }
                            }
                            changed();
                        } else {
                            // Presence changes nothing shown; a canvas part wakes only the canvas.
                            let quiet = matches!(f.kind.as_str(), "presence" | "yjs");
                            lock().on_frame(f, Instant::now());
                            if !quiet {
                                changed();
                            }
                        }
                    }
                    Message::Close(c) => {
                        // 4003: the host removed us; 4001 "unauthorized": the signed-in account
                        // isn't in the room, which doesn't say the host removed it; 4004: we
                        // left the host's organization; 4005: the host deleted the room. (4001
                        // "auth timeout" is a slow connection, 4002 an expired token and 4013
                        // Clerk unreachable: try again.)
                        if c.as_ref()
                            .is_some_and(|c| u16::from(c.code) == crate::relay::CLOSE_DELETED)
                        {
                            lock().deleted();
                            changed();
                        } else if c.as_ref().is_some_and(|c| u16::from(c.code) == 4004) {
                            lock().left_org();
                            changed();
                        } else if c.as_ref().is_some_and(|c| u16::from(c.code) == 4003) {
                            lock().revoked();
                            changed();
                        } else if c.as_ref().is_some_and(|c| {
                            u16::from(c.code) == 4001 && &*c.reason == "unauthorized"
                        }) {
                            lock().unauthorized(unverified_token_user(&token).as_deref());
                            changed();
                        }
                        return greeted;
                    }
                    _ => {}
                }
            }
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) => {}
            Err(_) => return greeted,
        }
        let online = lock().host_online(Instant::now());
        if online != shown {
            shown = online;
            changed();
        }
        // A move not followed yet (its relay couldn't be reached) is tried again before long.
        if lock().take_rejoin()
            || (lock().j.moving.is_some() && connected.elapsed() >= FOLLOW_AGAIN)
        {
            let _ = ws.close(None);
            return greeted;
        }
        if greeted {
            let out = lock().outgoing(&sent);
            for (id, f) in out {
                // Stop may land while the read above waited: nothing queued leaves after it.
                if stop.load(Ordering::Relaxed) {
                    let _ = ws.close(None);
                    return greeted;
                }
                if ws
                    .send(Message::text(
                        serde_json::to_string(&f).expect("serializable"),
                    ))
                    .is_err()
                {
                    return greeted;
                }
                if let Some(req) = id.as_deref().and_then(|i| i.strip_prefix(LIBRARY_LAST)) {
                    lock().library_part_sent(req);
                }
                if let Some(id) = id {
                    sent.insert(id);
                }
            }
        }
    }
}

/// Whose sign-in a Clerk session token says it is: its `sub`, the user id the relay checks.
/// The signature is not checked, so this only tells this Mac's own accounts apart; never trust
/// it for anything else.
fn unverified_token_user(token: &str) -> Option<String> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.trim_end_matches('='))
        .ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    claims["sub"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// What a guest's window takes in for its canvases.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct CanvasTake {
    pub parts: Vec<Part>,
    /// The connection came back: every open canvas should sync with the host.
    pub resync: bool,
    /// Others' newest cursors.
    pub cursors: Vec<Seen>,
}

/// A joined room, its file, and the flag that stops its connection.
struct Live {
    /// The room's id, apart from the room, whose lock waits while it is busy.
    id: String,
    path: PathBuf,
    room: Arc<Mutex<GuestRoom>>,
    stop: Arc<AtomicBool>,
}

/// Told the id of a joined room when what the window shows of it changed.
pub type Notify = Arc<dyn Fn(&str) + Send + Sync>;

/// The joined rooms. This lock is never held while waiting for a room's own.
type Rooms = Arc<Mutex<Vec<Live>>>;

fn lock_room(room: &Mutex<GuestRoom>) -> std::sync::MutexGuard<'_, GuestRoom> {
    room.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether the room the host moves a project to is one this Mac joined by itself.
#[derive(Debug, PartialEq)]
enum Beside {
    No,
    /// It is, and it is the same project: that one stays open and this one is gone.
    Folded,
    /// It is, but it has no key yet to tell by, or what this one holds couldn't be saved there.
    NotYet,
    /// It is, but this one can't go into it, for the reason given.
    Apart(&'static str),
}

/// Before `this` moves to the room `to`: if that room is joined already, keep one of the two. A
/// move keeps the room key, so only the same key makes it the same project: without that, a host
/// could have what this person wrote to them go to another project. This one goes only once the
/// other holds its direct messages, unsent messages and offered agents on disk. Its lock is held until then, so
/// what is written to it meanwhile waits, and is refused once it is gone rather than lost with it.
fn fold(rooms: &Rooms, this: &Arc<Mutex<GuestRoom>>, to: &str) -> Beside {
    let other = rooms
        .lock()
        .unwrap()
        .iter()
        .find(|l| l.id == to && !Arc::ptr_eq(&l.room, this))
        .map(|l| Arc::clone(&l.room));
    let Some(other) = other else {
        return Beside::No;
    };
    let mut r = lock_room(this);
    let dms = r.dms();
    let mut runs = Vec::new();
    {
        let mut o = lock_room(&other);
        if r.moving()
            .is_some_and(|m| m.relay.trim_end_matches('/') != o.j.relay.trim_end_matches('/'))
        {
            return Beside::Apart("the new room id is joined on another relay");
        }
        if o.j.key.is_empty() || o.left {
            return Beside::NotYet;
        }
        if o.j.key != r.j.key {
            return Beside::Apart("the new room is another project this Mac joined");
        }
        if o.j.member == r.j.member {
            if let Err(e) = o.dms().take_in(&dms) {
                eprintln!("yoke: bringing direct messages along with a move: {e}");
                return Beside::NotYet;
            }
            let was = o.j.outbox.clone();
            for p in &r.j.outbox {
                if !o.j.outbox.iter().any(|q| q.id == p.id) {
                    o.j.outbox.push(p.clone());
                }
            }
            let (offers, asks) = o.with_offers(&r.offers_for(&o.j.room));
            let had = std::mem::replace(&mut o.j.offers, offers);
            let before = o.j.mac_before.clone();
            let source = crate::agent_mac::project(&r.j.relay, &r.j.room);
            let target = crate::agent_mac::project(&o.j.relay, &o.j.room);
            for scope in r.j.mac_before.iter().chain(std::iter::once(&source)) {
                if scope != &target && !o.j.mac_before.contains(scope) {
                    o.j.mac_before.push(scope.clone());
                }
            }
            let asked = o.take_asks(&r);
            if o.j.folder.is_none() {
                (o.j.folder, o.j.folder_unused) = (r.j.folder.clone(), r.j.folder_unused);
            }
            let agent_rooms = o.j.agent_rooms.clone();
            o.j.keep_agent_rooms(r.j.own_agent_history());
            if let Err(e) = o.save() {
                o.j.agent_rooms = agent_rooms;
                eprintln!("yoke: bringing unsent messages along with a move: {e}");
                o.j.outbox = was;
                o.j.offers = had;
                o.j.mac_before = before;
                o.put_asks_back(asked);
                return Beside::NotYet;
            }
            o.asks.extend(asks);
            if o.local_mac.is_none() {
                o.local_mac = r.local_mac.clone();
            }
            if let Some(mac) = o.current_mac() {
                o.note_local_mac(mac);
            }
            if let Some(snapshot) = o.j.agents.clone() {
                o.refresh_macs(&snapshot);
            }
            // All of it is there: a copy left behind is only space.
            if let Err(e) = dms.discard() {
                eprintln!("yoke: deleting the direct messages of a room a project left: {e}");
            }
        } else if !r.j.outbox.is_empty() {
            return Beside::Apart("this Mac joined the new room as another account, and what this one wrote is unsent");
        } else {
            // The same project's local agents stay stoppable even when this Mac joined the
            // destination as another account. Their offers and messages aren't transferred.
            let agent_rooms = o.j.agent_rooms.clone();
            o.j.keep_agent_rooms(r.j.own_agent_history());
            if let Err(e) = o.save() {
                o.j.agent_rooms = agent_rooms;
                eprintln!("yoke: bringing local agents along with a move: {e}");
                return Beside::NotYet;
            }
            // Their answers have no room to go to.
            runs = r.runs();
        }
        o.moved_from.push(r.j.room.clone());
    }
    let mut list = rooms.lock().unwrap();
    if let Some(i) = list.iter().position(|l| Arc::ptr_eq(&l.room, this)) {
        list.remove(i).stop.store(true, Ordering::Relaxed);
    }
    drop(list);
    if let Err(e) = r.close() {
        eprintln!("yoke: forgetting the room a project moved from: {e}");
    }
    asks::stop_runs(runs);
    Beside::Folded
}

/// `follow`, for a room in `rooms`, which keeps one of each and knows it by its new id after.
fn follow_joined(
    rooms: &Rooms,
    joining: &Mutex<()>,
    room: &Arc<Mutex<GuestRoom>>,
    base: &str,
    redeem: &dyn Redeem,
    token: &crate::relay::Token,
) -> Option<String> {
    let to = lock_room(room).moving()?.room;
    let _one = joining.lock().unwrap_or_else(|e| e.into_inner());
    match fold(rooms, room, &to) {
        Beside::No => {}
        // Tried again on the next pass, when the key may have come.
        Beside::Folded | Beside::NotYet => return None,
        Beside::Apart(why) => {
            lock_room(room).move_refused(why);
            return None;
        }
    }
    let url = follow(room, base, redeem, token)?;
    let (id, dir) = {
        let r = lock_room(room);
        (r.j.room.clone(), r.dir.clone())
    };
    let mut list = rooms.lock().unwrap();
    // Not there once left.
    if let Some(l) = list.iter_mut().find(|l| Arc::ptr_eq(&l.room, room)) {
        l.id = id.clone();
        set_copies_aside(&dir, &id, &list);
    }
    Some(url)
}

/// The joined rooms and their connections, for the app.
pub struct Guest {
    dir: PathBuf,
    mode: Mutex<Mode>,
    rooms: Rooms,
    notify: Mutex<Option<Notify>>,
    canvas_notify: Mutex<Option<crate::room::CanvasNotify>>,
    /// Set by the global stop: disconnected, not left; the rooms, their keys and outboxes stay.
    halted: AtomicBool,
    /// The connection threads, so Resume waits for halted ones to end first.
    loops: Mutex<Vec<std::thread::JoinHandle<()>>>,
    /// Held for a whole join, by a sign-in's retry and while a host's move is followed, so none
    /// can save the room it replaced over another's, or open one room twice.
    joining: Arc<Mutex<()>>,
    /// Held while an own agent starts, and while leaving ends them, so none starts for a project
    /// already left.
    own_agents: Mutex<()>,
}

impl Guest {
    pub fn new(dir: PathBuf) -> Guest {
        let mode = launch_mode(&dir);
        Guest {
            dir,
            mode: Mutex::new(mode),
            rooms: Rooms::default(),
            notify: Mutex::new(None),
            canvas_notify: Mutex::new(None),
            halted: AtomicBool::new(false),
            loops: Mutex::new(Vec::new()),
            joining: Arc::default(),
            own_agents: Mutex::new(()),
        }
    }

    pub fn mode(&self) -> Mode {
        *self.mode.lock().unwrap()
    }

    fn joined(&self, id: &str) -> bool {
        self.rooms.lock().unwrap().iter().any(|l| l.id == id)
    }

    /// What this Mac is in project `id`: a guest in each one it joined, and anywhere else what
    /// `mode` says.
    pub fn mode_in(&self, id: &str) -> Mode {
        if self.joined(id) {
            Mode::Guest
        } else {
            self.mode()
        }
    }

    /// Whether this Mac hosts project `id`. An empty id names none, so it counts only while no
    /// project is joined: it could be one of those.
    pub fn hosts(&self, id: &str) -> bool {
        let theirs = if id.is_empty() {
            !self.rooms.lock().unwrap().is_empty()
        } else {
            self.joined(id)
        };
        !theirs && self.mode() == Mode::Host
    }

    /// Whether a command's arguments name a joined project: its id, whole, is one of them, or a
    /// value or a key inside one. An id within longer text isn't found: people write and paste those.
    pub fn names_joined(&self, args: &serde_json::Value) -> bool {
        fn has(v: &serde_json::Value, id: &str) -> bool {
            match v {
                serde_json::Value::String(s) => s == id,
                serde_json::Value::Array(vs) => vs.iter().any(|v| has(v, id)),
                serde_json::Value::Object(vs) => vs.iter().any(|(k, v)| k == id || has(v, id)),
                _ => false,
            }
        }
        self.rooms.lock().unwrap().iter().any(|l| has(args, &l.id))
    }

    /// Host on this Mac, next to the joined rooms if there are any; a room in `FILE` that couldn't
    /// be read is set aside before that.
    pub fn choose_host(&self) -> Result<(), String> {
        let saved = self.dir.join(FILE);
        if !self.keeps(&saved) && saved.exists() {
            std::fs::rename(&saved, self.dir.join(UNREADABLE)).map_err(|e| e.to_string())?;
        }
        choose_host(&self.dir).map_err(|e| e.to_string())?;
        *self.mode.lock().unwrap() = Mode::Host;
        Ok(())
    }

    /// Whether an open room is kept in the file `path`.
    fn keeps(&self, path: &Path) -> bool {
        self.rooms.lock().unwrap().iter().any(|l| l.path == path)
    }

    /// Where to keep the newly joined room `id`: a file that isn't there yet and no open room is
    /// kept in, so a saved room that couldn't be opened isn't written over. One the host
    /// moved stays in the file named for the room it was, which can be joined again by an old link.
    fn free_file(&self, id: &str) -> PathBuf {
        let more = self.dir.join(MORE);
        std::iter::once(self.dir.join(FILE))
            .chain(std::iter::once(more.join(format!("{id}.json"))))
            .chain((2..).map(|n| more.join(format!("{id}-{n}.json"))))
            .find(|p| !self.keeps(p) && !p.exists())
            .expect("there are only so many files, so one of these is free")
    }

    /// Connect each saved room; `notify` is told of changes.
    pub fn start(&self, notify: Notify, canvas: crate::room::CanvasNotify) {
        *self.notify.lock().unwrap() = Some(notify);
        *self.canvas_notify.lock().unwrap() = Some(canvas);
        self.connect_saved();
    }

    fn connect_saved(&self) {
        let mut saved: Vec<GuestRoom> = std::iter::once(self.dir.join(FILE))
            .chain(more_files(&self.dir))
            .filter_map(|p| self.read(&p))
            .collect();
        saved.sort_by_key(|r| r.j.first_joined());
        // One that couldn't be read when it was joined again has two files: the newer join counts.
        let mut newest: HashMap<String, u64> = HashMap::new();
        for r in &saved {
            let at = newest.entry(r.j.room.clone()).or_default();
            *at = r.j.joined_at.max(*at);
        }
        for r in saved {
            if self.joined(&r.j.room) || r.j.joined_at < newest[&r.j.room] {
                eprintln!("yoke: a joined room is saved twice; connecting it once");
                continue;
            }
            self.connect(r);
        }
        for id in newest.keys() {
            set_copies_aside(&self.dir, id, &self.rooms.lock().unwrap());
        }
    }

    /// The room saved in `path`, if this Mac may connect to it.
    fn read(&self, path: &Path) -> Option<GuestRoom> {
        match GuestRoom::load(&self.dir, path) {
            // Checked here too, not only at join: a saved file names its own relay.
            Ok(Some(r)) if !crate::relay::trusted(&r.j.relay, &crate::relay::base()) => {
                eprintln!("yoke: a joined room's relay isn't one of Yoke's; not connecting");
                None
            }
            Ok(r) => r,
            Err(e) => {
                eprintln!("yoke: reading a joined room: {e}");
                None
            }
        }
    }

    /// Open `r` and connect it, in place of the same room if that is open.
    fn connect(&self, r: GuestRoom) {
        self.connect_if(r, |_| true);
        let mut mode = self.mode.lock().unwrap();
        if *mode != Mode::Host {
            *mode = Mode::Guest;
        }
    }

    /// Connect the room in `path` again from its file; one left meanwhile stays gone.
    fn reconnect(&self, path: &Path) {
        if let Some(r) = self.read(path) {
            self.connect_if(r, |open| open);
        }
    }

    /// `connect`, if `may` says so of whether the same room is open now.
    fn connect_if(&self, mut r: GuestRoom, may: impl Fn(bool) -> bool) {
        let local =
            r.j.offers
                .iter()
                .any(Offer::added)
                .then(crate::agent_mac::Local::current)
                .flatten()
                .map(Arc::new);
        let url = socket_url(&r.j.relay, &r.j.room);
        if let Some(n) = self.canvas_notify.lock().unwrap().clone() {
            r.on_canvas = Some(n);
        }
        let (id, path) = (r.j.room.clone(), r.path.clone());
        let room = Arc::new(Mutex::new(r));
        let stop = Arc::new(AtomicBool::new(false));
        let notify = self.notify.lock().unwrap().clone();
        let (r2, s2) = (Arc::clone(&room), Arc::clone(&stop));
        let token = crate::relay::clerk_token();
        let mut list = self.rooms.lock().unwrap();
        let at = list.iter().position(|l| l.id == id);
        if !may(at.is_some()) {
            return;
        }
        if let Some(local) = local {
            let mut r = lock_room(&room);
            r.local_mac = Some(local);
            if let Some(mac) = r.current_mac() {
                r.note_local_mac(mac);
            }
        }
        // Under the lock `halt` takes, so a connection starting as the stop lands stays stopped.
        let halted = self.halted.load(Ordering::SeqCst);
        stop.store(halted, Ordering::Relaxed);
        if !halted {
            let (rooms, joining) = (Arc::clone(&self.rooms), Arc::clone(&self.joining));
            let asked = notify.clone();
            let t = crate::stop::spawn("guest", move || {
                let changed = || {
                    if let Some(n) = &notify {
                        let id = lock_room(&r2).j.room.clone();
                        n(&id);
                    }
                };
                let base = crate::relay::base();
                let next = || follow_joined(&rooms, &joining, &r2, &base, &RelayRedeem, &token);
                run_following(&r2, &token, &url, &s2, &changed, &next)
            });
            crate::stop::keep(&self.loops, t);
            let (r3, s3) = (Arc::clone(&room), Arc::clone(&stop));
            let node = asks::ThisMac {
                dir: self.dir.clone(),
            };
            let t = crate::stop::spawn("agent-asks", move || {
                asks::run(&r3, &node, &s3, &|| {
                    if let Some(n) = &asked {
                        let id = lock_room(&r3).j.room.clone();
                        n(&id);
                    }
                })
            });
            crate::stop::keep(&self.loops, t);
        }
        let live = Live {
            id,
            path,
            room,
            stop,
        };
        match at {
            Some(i) => {
                let old = std::mem::replace(&mut list[i], live);
                old.stop.store(true, Ordering::Relaxed);
            }
            None => list.push(live),
        }
    }

    /// Someone signed in on this Mac: each joined room that shut them out gets another try.
    pub fn signed_in(&self) {
        let _one = self.joining.lock().unwrap_or_else(|e| e.into_inner());
        for (path, room) in self.open_rooms() {
            let again = lock_room(&room).forgive();
            if again {
                self.reconnect(&path);
            }
        }
    }

    /// Each joined room and its file, as they are now.
    fn open_rooms(&self) -> Vec<(PathBuf, Arc<Mutex<GuestRoom>>)> {
        let list = self.rooms.lock().unwrap();
        list.iter()
            .map(|l| (l.path.clone(), Arc::clone(&l.room)))
            .collect()
    }

    /// Join the room `link` invites to, next to any others. One already joined is refused, unless
    /// it no longer lets this guest in.
    pub fn join(&self, link: &str, name: &str) -> Result<GuestView, String> {
        self.join_with(link, name, &RelayRedeem, &crate::relay::clerk_token())
    }

    fn join_with(
        &self,
        link: &str,
        name: &str,
        redeem: &dyn Redeem,
        token: &crate::relay::Token,
    ) -> Result<GuestView, String> {
        let _one = self.joining.lock().unwrap_or_else(|e| e.into_inner());
        let base = crate::relay::base();
        let id = parse_link(link, &base)?.room;
        let here = {
            let list = self.rooms.lock().unwrap();
            list.iter()
                .find(|l| l.id == id)
                .map(|l| (l.path.clone(), Arc::clone(&l.room)))
        };
        let mut folder = (None, false);
        let mut first_joined_at = None;
        let mut agent_rooms = Vec::new();
        if let Some((_, room)) = &here {
            let mut old = lock_room(room);
            if !old.give_way() {
                return Err(ALREADY_IN.into());
            }
            first_joined_at = Some(old.j.first_joined());
            // Their own agents here may still work in it. Read now: the join doesn't wait for the
            // old room again once the invite is used.
            folder = (old.j.folder.clone(), old.j.folder_unused);
            agent_rooms = old.j.own_agent_history();
        }
        let path = match &here {
            Some((path, _)) => path.clone(),
            None => self.free_file(&id),
        };
        let mut r = GuestRoom::join(&self.dir, path, link, name, &base, redeem, token)
            .inspect_err(|_| {
                if let Some((_, room)) = &here {
                    lock_room(room).keep();
                }
            })?;
        if first_joined_at.is_some() {
            r.j.first_joined_at = first_joined_at;
            (r.j.folder, r.j.folder_unused) = folder;
            r.j.keep_agent_rooms(agent_rooms);
        }
        if let Err(e) = r.save() {
            if let Some((_, room)) = &here {
                lock_room(room).keep();
            }
            return Err(format!("couldn't save the joined project: {e}"));
        }
        self.connect(r);
        set_copies_aside(&self.dir, &id, &self.rooms.lock().unwrap());
        self.view(&id)
            .ok_or_else(|| "joined, but the project isn't open".into())
    }

    /// Leave room `id`: stop its connection, forget it (its key), and tell the room, unless
    /// everything is stopped. The room is forgotten here whether or not the relay hears.
    pub fn leave(&self, id: &str) -> Result<(), String> {
        self.leave_with(id, crate::relay::clerk_token())
    }

    fn leave_with(&self, id: &str, token: crate::relay::Token) -> Result<(), String> {
        let (path, asked) = {
            let list = self.rooms.lock().unwrap();
            let l = list.iter().find(|l| l.id == id).ok_or(NOT_JOINED)?;
            (l.path.clone(), Arc::clone(&l.room))
        };
        let joined_at = lock_room(&asked).j.joined_at;
        let current = || -> Result<Arc<Mutex<GuestRoom>>, String> {
            let (_, room) = self
                .open_rooms()
                .into_iter()
                .find(|(p, _)| *p == path)
                .ok_or(NOT_JOINED)?;
            if lock_room(&room).j.joined_at != joined_at {
                return Err(JOINED_AGAIN.into());
            }
            Ok(room)
        };
        let one = self.joining.lock().unwrap_or_else(|e| e.into_inner());
        let room = current()?;
        let (relay, membership) = {
            let r = lock_room(&room);
            (r.j.relay.clone(), r.j.membership.clone())
        };
        // A rejoin may finish while sign-in or the relay waits. Its file is checked again below.
        drop(one);
        let told = if self.halted.load(Ordering::SeqCst) {
            Ok(crate::relay::LeaveRoom::Left)
        } else {
            crate::relay::leave_room(&relay, &token, id, membership.as_deref())
        };
        let _one = self.joining.lock().unwrap_or_else(|e| e.into_inner());
        let room = current()?;
        match told {
            Ok(crate::relay::LeaveRoom::JoinedAgain(membership)) => {
                let mut r = lock_room(&room);
                r.j.membership = Some(membership.unwrap_or_default());
                r.persist();
                return Err(JOINED_AGAIN.into());
            }
            Err(e) => eprintln!("yoke: telling the room we left: {e}"),
            Ok(crate::relay::LeaveRoom::Left) => {}
        }
        let live = {
            let mut list = self.rooms.lock().unwrap();
            let at = list.iter().position(|l| l.path == path);
            list.remove(at.ok_or(NOT_JOINED)?)
        };
        live.stop.store(true, Ordering::Relaxed);
        let left = named(&live.path).unwrap_or(Named {
            room: live.id.clone(),
            key: String::new(),
        });
        let (closed, runs) = {
            let mut r = lock_room(&live.room);
            let runs = r.runs();
            (r.close(), runs)
        };
        delete_copies(&self.dir, &left, &self.rooms.lock().unwrap());
        closed.map_err(|e| e.to_string())?;
        asks::stop_runs(runs);
        *self.mode.lock().unwrap() = launch_mode(&self.dir);
        Ok(())
    }

    /// Tell each joined room this person changed their name or photo, unless everything is stopped,
    /// and wait for their answers: a message they send after then reaches the host behind the new
    /// name. A room that can't be told finds it out by itself within minutes.
    pub fn profile_changed(&self) {
        self.profile_changed_with(crate::relay::clerk_token())
    }

    fn profile_changed_with(&self, token: crate::relay::Token) {
        if self.halted.load(Ordering::SeqCst) {
            return;
        }
        // one-shot: one request to each room's relay, ended by its 15 s timeout.
        std::thread::scope(|s| {
            for (_, room) in self.open_rooms() {
                let (relay, id) = {
                    let r = lock_room(&room);
                    (r.j.relay.clone(), r.j.room.clone())
                };
                let token = &token;
                s.spawn(move || {
                    if let Err(e) = crate::relay::profile_changed(&relay, token, &id) {
                        eprintln!("yoke: telling a room a profile changed: {e}");
                    }
                });
            }
        });
    }

    /// Run `f` on the joined room `id`. An empty id names the only one joined, never one of
    /// several.
    pub fn with<T>(&self, id: &str, f: impl FnOnce(&mut GuestRoom) -> T) -> Result<T, String> {
        let room = {
            let list = self.rooms.lock().unwrap();
            let named = match (id, list.as_slice()) {
                (_, []) => return Err(NOT_JOINED.into()),
                ("", [only]) => Some(only),
                (id, all) => all.iter().find(|l| l.id == id),
            };
            Arc::clone(&named.ok_or("not this project")?.room)
        };
        let mut r = lock_room(&room);
        // Left while this waited for it.
        if r.left {
            return Err(NOT_JOINED.into());
        }
        Ok(f(&mut r))
    }

    /// Room `id`'s thread as the window gets it: each image by reference, so a refresh doesn't
    /// carry their bytes and the window asks for one when it shows it (`window_image`).
    pub fn window_thread(&self, id: &str) -> Result<Vec<Event>, String> {
        let (room, lines) = self.with(id, |r| (r.j.room.clone(), r.lines()))?;
        Ok(crate::chat::window_copy(&room, lines))
    }

    /// The image a reference in room `id`'s `window_thread` names; None when that room shows no
    /// such image.
    pub fn window_image(&self, id: &str, reference: &str) -> Result<Option<String>, String> {
        self.with(id, |r| r.image(reference))
    }

    pub fn view(&self, id: &str) -> Option<GuestView> {
        self.with(id, |r| r.view(Instant::now())).ok()
    }

    /// Every joined room, first joined first.
    pub fn views(&self) -> Vec<GuestView> {
        self.each(|r| r.view(Instant::now()))
    }

    pub fn projects(&self) -> Vec<Project> {
        self.each(|r| r.project())
    }

    fn each<T>(&self, f: impl Fn(&GuestRoom) -> T) -> Vec<T> {
        self.open_rooms()
            .iter()
            .filter_map(|(_, room)| {
                let r = lock_room(room);
                (!r.left).then(|| f(&r))
            })
            .collect()
    }

    pub(crate) fn may_open_shared_item(&self, room: &str, user: &str) -> bool {
        self.with(room, |r| {
            r.j.member == user && !r.closed && !r.j.removed && r.let_in().is_ok()
        })
        .unwrap_or(false)
    }

    /// Canvas parts from the host since the last call.
    pub fn take_canvas(&self, room: &str) -> CanvasTake {
        self.with(room, |r| r.take_canvas()).unwrap_or_default()
    }

    pub fn send_canvas(&self, room: &str, parts: &[Part]) -> Result<(), String> {
        self.with(room, |r| r.queue_canvas(parts))?
    }

    pub fn send_cursor(&self, room: &str, c: &Cursor) -> Result<(), String> {
        self.with(room, |r| r.queue_cursor(c))?
    }

    /// Queue `text` for the host: to its agent `cook` when given, else to the Concierge, in
    /// `channel` (General when `None`).
    pub fn send(
        &self,
        id: &str,
        text: &str,
        context: Option<&str>,
        cook: Option<&str>,
        channel: Option<&str>,
    ) -> Result<(), String> {
        self.with(id, |r| r.queue_for(text, context, None, cook, channel))??;
        self.wake(id);
        Ok(())
    }

    /// Queue `text` for the Owner's own agent `to`, in `channel`, through the host's app.
    pub fn ask_owner_agent(
        &self,
        id: &str,
        to: &crate::room::OwnerAgentRef,
        text: &str,
        channel: Option<&str>,
    ) -> Result<(), String> {
        self.with(id, |r| {
            r.queue_to(text, None, None, None, None, Some(to), channel)?;
            r.note_own_ask(to, text);
            Ok::<(), String>(())
        })??;
        self.wake(id);
        Ok(())
    }

    /// Send `text` directly to `to`, the host or another person let in to the joined project.
    pub fn dm_send(
        &self,
        id: &str,
        to: &str,
        text: &str,
        picture: Option<String>,
    ) -> Result<(), String> {
        self.with(id, |r| r.queue_dm(to, text, picture))??;
        self.wake(id);
        Ok(())
    }

    /// Send this person's message `message` to `to` again, for one not delivered.
    pub fn dm_again(&self, id: &str, to: &str, message: &str) -> Result<(), String> {
        self.with(id, |r| r.queue_dm_again(to, message))??;
        self.wake(id);
        Ok(())
    }

    /// Run `f` on the joined project's direct messages on this Mac and this person's member id.
    /// Under the room's lock, so a move (`fold`) can't take them in and delete them partway.
    pub fn with_dms<T>(
        &self,
        id: &str,
        f: impl FnOnce(&crate::dm::Store, &str) -> T,
    ) -> Result<T, String> {
        self.with(id, |r| f(&r.dms(), &r.j.member))
    }

    #[cfg(test)]
    fn dms(&self, id: &str) -> Result<(crate::dm::Store, String), String> {
        self.with(id, |r| (r.dms(), r.j.member.clone()))
    }

    /// Ask the host to send `bead`'s canvas `canvas` to agents: it goes like a message, through
    /// Admit and Hold, and the host's window takes the snapshot.
    pub fn ask_canvas(
        &self,
        id: &str,
        bead: &str,
        canvas: &str,
        drew: Option<String>,
    ) -> Result<(), String> {
        let text = format!("Send the canvas on {bead} to agents");
        let c = crate::room::CanvasRef {
            bead: bead.into(),
            canvas: canvas.into(),
        };
        self.with(id, |r| {
            r.queue_to(&text, None, Some(c), drew, None, None, None)
        })??;
        self.wake(id);
        Ok(())
    }

    /// Ask the host's app for its Library and wait for the answer: as long as its parts keep
    /// coming, so a big item isn't cut off, and until the host has been quiet a while.
    pub fn library(
        &self,
        id: &str,
        ask: &crate::library_room::Ask,
        payload: &[u8],
    ) -> Result<(crate::library_room::Reply, Vec<u8>), String> {
        use crate::library_room::Reply;
        let req = self.with(id, |r| r.queue_library(ask, payload))??;
        let start = Instant::now();
        loop {
            if let Some(a) = self.with(id, |r| r.library_answer(&req))? {
                let (header, payload) = a.map_err(sentence)?;
                return match serde_json::from_slice::<Reply>(&header) {
                    Ok(Reply::Refused { error }) => Err(sentence(error)),
                    Ok(reply) => Ok((reply, payload)),
                    Err(_) => Err(OTHER_ANSWER.into()),
                };
            }
            // The host can't answer before it has the whole ask: the wait starts once the last
            // part has left, however long a slow upload takes.
            let sent = match self.with(id, |r| r.library_state(&req))? {
                LibraryAsk::Sent(at) => at,
                // Ended since the answer was checked: take it on the next turn.
                LibraryAsk::Done => continue,
                LibraryAsk::Sending => {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                }
                // Not this room's ask any more: no answer can come for it.
                LibraryAsk::Unknown => return Err(LIBRARY_OFFLINE.into()),
            };
            let heard = self.with(id, |r| r.library_seen)?.filter(|&t| t > start);
            if heard.map_or(sent, |h| h.max(sent)).elapsed() >= LIBRARY_QUIET {
                let _ = self.with(id, |r| r.forget_library(&req));
                return Err(LIBRARY_NO_ANSWER.into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Ask the host's app to do something for this Owner and wait up to `wait` for its answer.
    pub fn ask_host(&self, room: &str, ask: OwnerAsk, wait: Duration) -> Result<Answer, String> {
        self.wait_for(room, ask, wait)
            .map_err(|e| e.into_text(NO_ANSWER))
    }

    fn wait_for(&self, room: &str, ask: OwnerAsk, wait: Duration) -> Result<Answer, AskFailed> {
        match self.wait_or_held(room, ask, wait)? {
            (_, Some(a)) => Ok(a),
            // Only a new agent is kept for the host's Approve; any other ask isn't waited on.
            (id, None) => {
                let _ = self.with(room, |r| r.forget_ask(&id));
                Err(AskFailed::NoAnswer)
            }
        }
    }

    /// `ask`'s id, and the host's answer, or None once the host keeps it for their Approve.
    fn wait_or_held(
        &self,
        room: &str,
        ask: OwnerAsk,
        wait: Duration,
    ) -> Result<(String, Option<Answer>), AskFailed> {
        let id = self
            .with(room, |r| r.ask(ask))
            .and_then(|r| r)
            .map_err(AskFailed::Said)?;
        let until = Instant::now() + wait;
        loop {
            // Once sent, a failed read (the room left mid-wait) doesn't say the host didn't do it.
            if let Some(a) = self
                .with(room, |r| r.answer(&id))
                .map_err(|_| AskFailed::NoAnswer)?
            {
                return a.map(|a| (id, Some(a))).map_err(AskFailed::Said);
            }
            if self.with(room, |r| r.is_held(&id)).unwrap_or(false) {
                return Ok((id, None));
            }
            // Stop ends the wait; the host may still have done it, as when it doesn't answer. An
            // answer already here is read first, above.
            if self.halted.load(Ordering::SeqCst) {
                let _ = self.with(room, |r| r.forget_ask(&id));
                return Err(AskFailed::NoAnswer);
            }
            if Instant::now() >= until {
                let _ = self.with(room, |r| r.forget_ask(&id));
                return Err(AskFailed::NoAnswer);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// A single-use invite link for `role`, made by the host's app for this Owner, naming the
    /// project `name` for the join page.
    pub fn invite(
        &self,
        room: &str,
        role: crate::room::RoomRole,
        name: &str,
    ) -> Result<String, String> {
        match self.ask_host(room, OwnerAsk::Invite { role }, ASK_WAIT)? {
            Answer::Link(l) => Ok(crate::room::invite_link_named(l, name)),
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// `text` typed into `cook`'s live session by the host's app, for this Owner: the host checks
    /// their role and every steer rule, and records them as its author. The steer as recorded.
    pub fn steer(
        &self,
        room: &str,
        cook: &str,
        text: &str,
        channel: Option<&str>,
    ) -> Result<Event, String> {
        self.steer_within(room, cook, text, channel, ASK_WAIT)
    }

    fn steer_within(
        &self,
        room: &str,
        cook: &str,
        text: &str,
        channel: Option<&str>,
        wait: Duration,
    ) -> Result<Event, String> {
        let ask = OwnerAsk::Steer {
            cook: cook.into(),
            text: text.into(),
            channel: self.with(room, |r| r.check_channel(channel, Some(cook)))??,
        };
        // An unanswered steer may still have been typed: a resend could type it twice.
        let answer = self
            .wait_for(room, ask, wait)
            .map_err(|e| e.into_text(STEER_UNANSWERED))?;
        match answer {
            Answer::Steered(e) => Ok(*e),
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// Cancel `message`, which this Owner or Collaborator sent: one the host hasn't approved yet,
    /// by its id here, or one no agent has answered. Done by the host's app. Cancelling it again
    /// changes nothing, so an unanswered ask just says to try again.
    pub fn cancel(&self, room: &str, message: &str) -> Result<(), String> {
        if self.halted.load(Ordering::SeqCst) {
            return Err(CANCEL_STOPPED.into());
        }
        let ask = OwnerAsk::Cancel {
            message: message.into(),
        };
        match self.ask_host(room, ask, ASK_WAIT)? {
            Answer::Cancelled => self.with(room, |r| {
                if !r.withdraw(message) {
                    r.cancelled.push((message.into(), crate::chat::now_ms()));
                }
            }),
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// Put this Owner's or Collaborator's `emoji` on the message at `target`, or take it back.
    /// Recorded by the host's app; asking for what stands changes nothing, so an unanswered ask
    /// just says to try again.
    pub fn react(&self, room: &str, target: &str, emoji: &str, on: bool) -> Result<Event, String> {
        if self.halted.load(Ordering::SeqCst) {
            return Err(REACT_STOPPED.into());
        }
        let ask = OwnerAsk::React {
            target: target.into(),
            emoji: emoji.into(),
            on,
        };
        match self.ask_host(room, ask, ASK_WAIT)? {
            Answer::Reacted(e) => {
                self.with(room, |r| r.reacted.push((*e).clone()))?;
                Ok(*e)
            }
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// A new `backend` agent called `name`, started by the host's app on the host's Mac for this
    /// Owner: the host checks their role and records them as who asked. Its name.
    /// Take this Mac's agent `name` out of the joined project; the offers after it.
    pub fn withdraw_agent(&self, room: &str, name: &str) -> Result<Vec<OfferView>, String> {
        if self.halted.load(Ordering::SeqCst) {
            return Err(OFFERS_STOPPED.into());
        }
        self.with(room, |r| r.withdraw_offer(name))?
    }

    /// Offer this Mac's agent `name` to the joined project, for the first time or again; the offers
    /// after it.
    pub fn offer_agent(&self, room: &str, name: &str) -> Result<Vec<OfferView>, String> {
        if self.halted.load(Ordering::SeqCst) {
            return Err(OFFERS_STOPPED.into());
        }
        let home = crate::store::home();
        self.offer_from(
            room,
            name,
            || crate::node_local::own_to_add(&home, name),
            || crate::node_local::own_agent_id(&home, name),
        )
    }

    /// [`Guest::offer_agent`], with what reads that agent of this Mac's own, and its id, passed in.
    fn offer_from(
        &self,
        room: &str,
        name: &str,
        own: impl FnOnce() -> Vec<(String, String)>,
        id: impl FnOnce() -> Result<Option<String>, String>,
    ) -> Result<Vec<OfferView>, String> {
        // Read before the room is held: the node can take a while to answer.
        let added = |r: &mut GuestRoom| r.offer_at(name).is_ok_and(|at| r.j.offers[at].added());
        let added = self.with(room, added)?;
        // Its id first, which starts a node that isn't running. One added before keeps the id it has
        // when its name no longer tells which it is.
        let node = match id() {
            Err(_) if added => None,
            read => read?,
        };
        let mine = if added { Vec::new() } else { own() };
        let local = crate::agent_mac::Local::current().map(Arc::new);
        self.with(room, |r| {
            let pinned = (r.offer_at(name)).is_ok_and(|at| r.j.offers[at].node.is_some());
            // No message could reach it.
            if node.is_none() && !pinned {
                return Err(match r.may_offer() {
                    true if r.offer_at(name).is_ok() => NOT_ON_THIS_MAC,
                    true => NOT_RUNNING_HERE,
                    false => ONLY_OWNERS_OFFER,
                }
                .into());
            }
            if let Some(local) = local {
                r.local_mac = Some(local);
            }
            r.offer_on(name, &mine, r.current_mac())?;
            r.pin_offer(name, node);
            Ok(r.offers())
        })?
    }

    /// Hold this while starting an agent of this person's own, or leaving.
    pub fn own_agents(&self) -> std::sync::MutexGuard<'_, ()> {
        self.own_agents.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Node project ids for this joined project, including rooms it moved here from. They never
    /// come from the host's agent snapshot.
    pub fn own_agent_projects(&self, room: &str) -> Result<Vec<String>, String> {
        self.with(room, |r| r.j.own_agent_projects())
    }

    /// End, with `end` (its id), each agent this person started for joined project `room`, before
    /// they leave it: afterwards nothing would list them. Leave only once all have ended, so one
    /// that hasn't keeps its Stop.
    pub fn end_own_agents(
        &self,
        room: &str,
        home: &Path,
        end: &dyn Fn(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        let Ok((projects, may_have_agents)) =
            self.with(room, |r| (r.j.own_agent_projects(), r.j.may_have_agents()))
        else {
            return Ok(());
        };
        let sentence = |e: String| format!("{}.", e.trim_end_matches('.'));
        let running = match crate::node_local::running_in_projects(home, &projects) {
            Ok(running) => running,
            // With no folder or earlier rooms, a node that does not answer does not hold up Leave.
            Err(_) if !may_have_agents => return Ok(()),
            Err(e) => {
                return Err(sentence(format!(
                    "Yoke couldn't check your agents on this Mac, so you haven't left: {e}"
                )))
            }
        };
        for (id, name) in running {
            end(&id)
                .map_err(|e| sentence(format!("{name} didn't stop, so you haven't left: {e}")))?;
        }
        Ok(())
    }

    /// The folder an agent of this person's own starts in for joined project `room`
    /// (`GuestRoom::work_in`).
    pub fn work_in(&self, room: &str, home: &Path, picked: &str) -> Result<String, String> {
        if self.halted.load(Ordering::SeqCst) {
            return Err(OFFERS_STOPPED.into());
        }
        self.with(room, |r| r.work_in(home, picked))?
    }

    /// It starts by itself, unless the host's Yoke is one that asks the host first.
    pub fn hire(&self, room: &str, name: &str, backend: &str) -> Result<Hired, String> {
        self.hire_within(room, name, backend, HIRE_WAIT)
    }

    fn hire_within(
        &self,
        room: &str,
        name: &str,
        backend: &str,
        wait: Duration,
    ) -> Result<Hired, String> {
        let ask = OwnerAsk::Hire {
            name: name.into(),
            backend: backend.into(),
        };
        // An unanswered one may still have started the agent.
        let answer = self
            .wait_or_held(room, ask, wait)
            .map_err(|e| e.into_text(HIRE_UNANSWERED))?;
        match answer {
            (_, Some(Answer::Hired(name))) => Ok(Hired::Added { name }),
            (id, None) => {
                let name = name.to_string();
                let hires = self.with(room, |r| r.view(Instant::now()).hires)?;
                let waits = (hires.iter()).any(|x| x.id == id && x.state == HireState::Waiting);
                Ok(match waits {
                    true => Hired::Waiting { name },
                    false => Hired::Starting { name },
                })
            }
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// Make `name` Accountable for `bead` (empty: back to the default), done by the host's app
    /// for this Owner or Collaborator. The host's picks after it. Setting a name is safe to
    /// repeat, so an unanswered ask just says to try again.
    /// The task's change, or None from a host that answers only its picks. `expect`, what this
    /// window showed, changes it only if it's still that; an Undo's `version` (the change it
    /// undoes) only if no change came after. A host from before those checks refuses them: a
    /// plain change is then asked again without, as that host knows it; an Undo isn't, since
    /// it could take away a change made since.
    /// `pick` is the member id of who is picked, and `shown` that of who the window showed; a
    /// host from before ids refuses them too, and is asked again plainly, by name.
    #[allow(clippy::too_many_arguments)]
    pub fn set_accountable(
        &self,
        room: &str,
        bead: &str,
        name: &str,
        pick: Option<&str>,
        expect: Option<&str>,
        shown: Option<&str>,
        version: Option<usize>,
    ) -> Result<Option<crate::accountable::Changed>, String> {
        use crate::arci_lists::Entry;
        if self.halted.load(Ordering::SeqCst) {
            return Err(ACCOUNTABLE_STOPPED.into());
        }
        let ask = |plain: bool| OwnerAsk::Accountable {
            bead: bead.into(),
            name: name.into(),
            expect: expect.filter(|_| !plain).map(str::to_string),
            version: version.filter(|_| !plain),
            member: pick.filter(|_| !plain).map(str::to_string),
            expect_member: shown
                .filter(|_| !plain && expect.is_some())
                .map(str::to_string),
        };
        let undo = version.is_some();
        let checked = expect.is_some() || undo || pick.is_some();
        let answer = match self.ask_host(room, ask(false), ASK_WAIT) {
            Err(e) => match old_host_retry(&e, checked, undo) {
                OldHost::No => return Err(e),
                OldHost::Undo => return Err(ACCOUNTABLE_UNDO_OLD_HOST.into()),
                OldHost::AskPlain if self.halted.load(Ordering::SeqCst) => {
                    return Err(ACCOUNTABLE_STOPPED.into())
                }
                OldHost::AskPlain => self.ask_host(room, ask(true), ASK_WAIT)?,
            },
            Ok(a) => a,
        };
        let entry = |name: Option<String>, id: Option<String>| {
            name.map(|name| match id {
                Some(id) => Entry::Person { id, name },
                None => Entry::Name(name),
            })
        };
        match answer {
            Answer::AccountableChange {
                bead: done,
                before,
                after,
                version,
                before_id,
                after_id,
            } if done == bead => {
                let after = entry(after, after_id);
                // Shown at once, not put back by the snapshot from before the change.
                let _ = self.with(room, |r| r.note_accountable(bead, after.as_ref()));
                Ok(Some(crate::accountable::Changed {
                    before: entry(before, before_id),
                    after,
                    version,
                }))
            }
            Answer::Accountable(chosen) => {
                let after = chosen.get(bead).map(|n| Entry::Name(n.clone()));
                let _ = self.with(room, |r| r.note_accountable(bead, after.as_ref()));
                Ok(None)
            }
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// Save `after` as the project's `job` (None: undo its last change), done by the host's app
    /// for this Owner, if the job has had `expect` changes. The jobs after it.
    pub fn set_job(
        &self,
        room: &str,
        job: &str,
        after: Option<crate::jobs::Job>,
        expect: usize,
    ) -> Result<crate::jobs::View, String> {
        if self.halted.load(Ordering::SeqCst) {
            return Err(JOBS_STOPPED.into());
        }
        let ask = OwnerAsk::Jobs {
            job: job.into(),
            after: after.map(Box::new),
            expect,
        };
        match self.ask_host(room, ask, ASK_WAIT)? {
            Answer::Jobs(view) => {
                let _ = self.with(room, |r| r.note_jobs(&view));
                Ok(*view)
            }
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// The links of joined project `room` after this Owner's `ask` (list, make one, remove one),
    /// done by the host's app. Whoever isn't an Owner let in gets only that it is off, without
    /// asking. `hosting`: this Mac has projects of its own.
    pub fn project_links(
        &self,
        room: &str,
        ask: OwnerAsk,
        hosting: bool,
    ) -> Result<serde_json::Value, String> {
        let may = |r: &mut GuestRoom| {
            r.j.access == crate::room::RoomRole::Owner && !r.j.removed && r.let_in().is_ok()
        };
        if matches!(ask, OwnerAsk::ProjectLinks) && !self.with(room, may).unwrap_or(false) {
            return Ok(serde_json::json!({ "on": false }));
        }
        let Answer::ProjectLinks(mut view) = self.ask_host(room, ask, ASK_WAIT)? else {
            return Err(OTHER_ANSWER.into());
        };
        // Said from what this Mac knows by itself, so it tells nothing of the host's projects.
        let host = self.with(room, |r| r.j.host.clone())?;
        let others = self.each(|r| r.j.host.clone());
        if view["on"] == true && (hosting || others.iter().any(|h| h.is_some() && *h != host)) {
            view["left_out"] = "elsewhere".into();
        }
        Ok(view)
    }

    /// Join public channel `channel`, or leave it (the undo), done by the host's app for this
    /// person. Safe to repeat, so an unanswered ask just says to try again.
    pub fn set_joined(&self, room: &str, channel: &str, join: bool) -> Result<(), String> {
        let id = channel.to_string();
        if self.with(room, |r| r.j.access)? == crate::room::RoomRole::Viewer {
            let ask = crate::library_room::Ask::Channel { channel: id, join };
            return match self.library(room, &ask, &[]).map_err(join_refusal)? {
                (
                    crate::library_room::Reply::Channel {
                        channel: done,
                        joined,
                    },
                    _,
                ) if done == channel => self.with(room, |r| r.note_joined(channel, joined)),
                _ => Err(OTHER_ANSWER.into()),
            };
        }
        let ask = if join {
            OwnerAsk::JoinChannel { channel: id }
        } else {
            OwnerAsk::LeaveChannel { channel: id }
        };
        match self.ask_host(room, ask, ASK_WAIT)? {
            Answer::Channel {
                channel: done,
                joined,
            } if done == channel => self.with(room, |r| r.note_joined(channel, joined)),
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// The room's members as the host knows them, after this Owner's `ask` (list, admit, remove).
    pub fn members(&self, room: &str, ask: OwnerAsk) -> Result<Vec<crate::room::Member>, String> {
        if !matches!(
            ask,
            OwnerAsk::Members | OwnerAsk::Admit { .. } | OwnerAsk::Remove { .. }
        ) {
            return Err("not a members ask".into());
        }
        match self.ask_host(room, ask, ASK_WAIT)? {
            Answer::Members(m) => Ok(m),
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    /// The host's secret links after this Owner's `ask` (list, make one, revoke one), each
    /// naming the project `name` for the join page. Each url carries the room key: show it,
    /// never log it.
    pub fn links(
        &self,
        room: &str,
        ask: OwnerAsk,
        name: &str,
    ) -> Result<Vec<crate::room::LinkView>, String> {
        if !matches!(
            ask,
            OwnerAsk::Links | OwnerAsk::Link { .. } | OwnerAsk::RevokeLink { .. }
        ) {
            return Err("not a links ask".into());
        }
        match self.ask_host(room, ask, ASK_WAIT)? {
            Answer::Links(ls) => Ok(ls.into_iter().map(|l| l.named(name)).collect()),
            _ => Err(OTHER_ANSWER.into()),
        }
    }

    fn wake(&self, id: &str) {
        if let Some(n) = self.notify.lock().unwrap().clone() {
            n(id);
        }
    }
}

impl crate::stop::Halt for Guest {
    fn halt(&self) {
        {
            let list = self.rooms.lock().unwrap();
            self.halted.store(true, Ordering::SeqCst);
            for l in list.iter() {
                l.stop.store(true, Ordering::Relaxed);
            }
        }
        for (_, room) in self.open_rooms() {
            lock_room(&room).stop_library();
        }
    }

    /// Waits for the halted connections to end, so an outbox is never sent twice.
    fn settle(&self) {
        crate::stop::wait_ended(&self.loops, crate::stop::SETTLE_LIMIT);
    }

    /// Reconnect each joined room from its saved file, as at launch; one left meanwhile is gone.
    fn resume(&self) {
        self.halted.store(false, Ordering::SeqCst);
        let halted: Vec<PathBuf> = {
            let list = self.rooms.lock().unwrap();
            list.iter()
                .filter(|l| l.stop.load(Ordering::Relaxed))
                .map(|l| l.path.clone())
                .collect()
        };
        for path in halted {
            self.reconnect(&path);
        }
    }
}

/// The room role a relay hello names, in `access` (its `role` is host, remote or guest). A role
/// this build doesn't know reads as Viewer; a hello that names none (an older relay) gives None.
fn hello_access(v: &serde_json::Value) -> Option<crate::room::RoomRole> {
    v.get("access")
        .and_then(|a| serde_json::from_value(a.clone()).ok())
}

#[cfg(test)]
pub(crate) mod tests {
    mod asks;

    use super::*;
    use crate::room::tests::{host_room, sam, sam_back, FakeMembers, FakeSous};
    use crate::room::{invite_link, secret_link, HostRoom, RoomRole};
    use std::sync::mpsc;

    /// A pick by name among `people`, as a window from before ids makes it.
    fn set_by_name(
        dir: &std::path::Path,
        project: &str,
        bead: &str,
        name: &str,
        by: &str,
        people: &[String],
        expect: crate::accountable::Expect,
    ) -> crate::bridge::Result<crate::accountable::Changed> {
        let choices: Vec<_> = people
            .iter()
            .map(|p| crate::arci_lists::Entry::from(p.as_str()))
            .collect();
        crate::accountable::set(dir, project, bead, name, None, by, &choices, expect)
    }

    pub(crate) const ROOM: &str = "0123456789abcdef0123456789abcdef";

    struct FakeRelay;
    impl Redeem for FakeRelay {
        fn redeem(
            &self,
            i: &Invite,
            _name: &str,
            token: &str,
            asks_name: bool,
        ) -> Result<(String, String), String> {
            assert_eq!((i.secret.as_str(), token), ("inv-secret", "guest-1"));
            // Joining is the person's own act: they can add a name if the relay asks.
            assert!(asks_name);
            Ok(("m1".into(), "Sam".into()))
        }
    }

    /// A token source that hands out `guest-1`, `guest-2`, ... one per call.
    fn tokens() -> crate::relay::Token {
        let n = std::sync::atomic::AtomicUsize::new(0);
        Arc::new(move |_| Ok(format!("guest-{}", n.fetch_add(1, Ordering::SeqCst) + 1)))
    }

    /// `tokens`, for a caller that must ask for `server`'s token and no other's.
    fn tokens_for(server: &'static str) -> crate::relay::Token {
        let give = tokens();
        Arc::new(move |asked| {
            assert_eq!(asked, server);
            give(asked)
        })
    }

    /// The relay's `hello` to the host's app, naming the room's newest seq.
    fn host_hello(seq: Option<u64>) -> Frame {
        Frame {
            v: 1,
            kind: "hello".into(),
            seq,
            library_unicast: Some(true),
            ..Frame::default()
        }
    }

    /// A host room, connected, and a guest joined to it by a link that carries the room key.
    fn pair(d: &Path) -> (HostRoom, GuestRoom) {
        let mut h = host_room(&d.join("host"));
        h.on_frame(host_hello(Some(0)), &FakeSous::default(), &sam());
        h.room.room = ROOM.into();
        h.room.relay = "https://relay.test".into();
        let link = secret_link(&h.room, "inv-secret");
        let g = join_first(
            &d.join("guest"),
            &link,
            "Sam",
            "https://relay.test",
            &FakeRelay,
            &tokens(),
        )
        .unwrap();
        (h, g)
    }

    /// Frames as the relay forwards them to this fixture's recipient.
    fn relayed(frames: Vec<Frame>, from: &str, seq: &mut u64) -> Vec<Frame> {
        frames
            .into_iter()
            .map(|mut f| {
                f.from = Some(from.into());
                if f.kind == crate::library_room::REPLY_KIND {
                    f.kind = crate::library_room::KIND.into();
                    f.to = None;
                }
                if f.kind != "presence" {
                    *seq += 1;
                    f.seq = Some(*seq);
                }
                f
            })
            .collect()
    }

    #[test]
    fn legacy_frame_requests_an_update_without_consuming_its_sequence() {
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.on_frame(
            Frame {
                kind: "event".into(),
                from: Some(HOST.into()),
                seq: Some(10),
                body: Some(format!("e1.{}", "AA".repeat(40))),
                ..Default::default()
            },
            Instant::now(),
        );
        assert_eq!(g.j.last_seq, 0);
        assert!(g.problem.as_deref().unwrap().contains("Update Yoke"));
        let mut beat = h.presence();
        beat.from = Some(HOST.into());
        g.on_frame(beat, Instant::now());
        assert!(g.problem.is_none(), "a matching host can recover");
    }

    #[test]
    fn a_frame_under_a_newer_room_key_waits_and_stops_sending() {
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.j.admitted = true;
        g.connected = true;
        g.queue("before", None).unwrap();
        let newer = RoomKey::random().at(1);
        g.on_frame(
            Frame {
                kind: "event".into(),
                from: Some(HOST.into()),
                seq: Some(10),
                body: Some(newer.seal(Sender::Host, "event", ROOM, "e1", b"{}")),
                ..Default::default()
            },
            Instant::now(),
        );
        // Unread, so the relay replays it once the new key is in.
        assert_eq!(g.j.last_seq, 0);
        assert_eq!(g.problem.as_deref(), Some(crate::device::epochs::WAITING));
        assert_eq!(
            g.queue("after", None),
            Err(crate::device::epochs::WAITING.into())
        );
        // What was queued before waits in the outbox; nothing goes under the old key.
        assert!(g.outgoing(&HashSet::new()).is_empty());
        assert_eq!(g.j.outbox.len(), 1);
        // The epoch in a body is only a label until it opens. A replay of an older frame, or one
        // with no place in the order, doesn't settle it.
        let key = RoomKey::decode(&h.room.key).unwrap();
        let beads = |seq: u64, id: &str| Frame {
            kind: "beads".into(),
            from: Some(HOST.into()),
            seq: Some(seq),
            body: Some(key.seal(Sender::Host, "beads", ROOM, id, b"{}")),
            ..Default::default()
        };
        g.j.last_seq = 5;
        g.on_frame(beads(9, "b0"), Instant::now());
        let mut beat = h.presence();
        beat.from = Some(HOST.into());
        g.on_frame(beat, Instant::now());
        assert_eq!(g.problem.as_deref(), Some(crate::device::epochs::WAITING));
        assert!(g.queue("still", None).is_err());
        // Once the host is heard sealing under this guest's key after that frame, a label the
        // relay forged stops holding it up.
        g.on_frame(beads(11, "b1"), Instant::now());
        assert!(g.problem.is_none());
        g.queue("after", None).unwrap();
        assert!(!g.outgoing(&HashSet::new()).is_empty());
    }

    #[test]
    fn a_joined_room_that_wont_parse_never_echoes_its_values() {
        let d = tempfile::tempdir().unwrap();
        let secret = "s3cr3t-room-key-CCCC";
        std::fs::write(
            d.path().join(FILE),
            format!(r#"{{"relay":"r","room":"x","key":"{secret}","member":"m","name":"n","last_seq":"{secret}"}}"#),
        )
        .unwrap();
        let e = load_first(d.path()).err().expect("unreadable");
        assert!(!format!("{e} {e:?}").contains(secret), "leaked in: {e:?}");
    }

    #[test]
    fn an_opened_url_counts_only_when_it_is_a_yoke_join_invite() {
        let key = RoomKey::random().encode();
        let good = format!("yoke://join/{ROOM}#k={key}&i=abc");
        let web = format!("https://relay.test/join/{ROOM}#k={key}&i=abc");
        assert_eq!(
            join_link_in(["yoke://settings", web.as_str(), good.as_str()]),
            Some(good.clone())
        );
        assert_eq!(join_link_in([format!(" {good}\n").as_str()]), Some(good));
        for bad in [
            format!("yoke://join/{ROOM}"),
            format!("yoke://join/nothex#k={key}&i=abc"),
            format!("yoke://other/{ROOM}#k={key}&i=abc"),
            web,
        ] {
            assert_eq!(join_link_in([bad.as_str()]), None, "{bad}");
        }
        assert_eq!(join_link_in([]), None);
    }

    #[test]
    fn links_parse_in_both_forms_and_bad_ones_are_refused() {
        let key = RoomKey::random().encode();
        let i = parse_link(
            &format!(" https://relay.test/join/{ROOM}#k={key}&i=abc_-1 "),
            "https://d.test",
        )
        .unwrap();
        assert_eq!(
            i,
            Invite {
                relay: "https://relay.test".into(),
                room: ROOM.into(),
                key: Some(key.clone()),
                token: None,
                secret: "abc_-1".into(),
                name: String::new(),
            }
        );
        let i = parse_link(
            &format!("yoke://join/{ROOM}#k={key}&i=abc"),
            "https://d.test/",
        )
        .unwrap();
        assert_eq!(i.relay, "https://d.test");
        // A link that opens on a card (`b=`) is the same invite.
        let d = tempfile::tempdir().unwrap();
        let mut room = host_room(d.path()).room;
        room.relay = "https://relay.test".into();
        room.room = ROOM.into();
        let plain = invite_link(&room, "abc_-1", &crate::keywrap::new_token());
        let on_card = crate::room::invite_link_on(plain.clone(), Some("yoke-7k2.6"), None).unwrap();
        assert_eq!(on_card, format!("{plain}&b=yoke-7k2.6"));
        assert_eq!(
            crate::room::invite_link_on(plain.clone(), None, None).unwrap(),
            plain
        );
        for bad in ["x&k=evil", "x#y", "../x", ""] {
            assert!(
                crate::room::invite_link_on(plain.clone(), Some(bad), None).is_err(),
                "{bad}"
            );
        }
        // And on one of its canvases (`c=`).
        let on_canvas =
            crate::room::invite_link_on(plain.clone(), Some("yoke-7k2.6"), Some("mfx2-0a1b"))
                .unwrap();
        assert_eq!(on_canvas, format!("{plain}&b=yoke-7k2.6&c=mfx2-0a1b"));
        for bad in ["x&k=evil", "../x", "", "A"] {
            assert!(
                crate::room::invite_link_on(plain.clone(), Some("yoke-7k2.6"), Some(bad)).is_err(),
                "{bad}"
            );
        }
        assert_eq!(
            parse_link(&on_canvas, "").unwrap(),
            parse_link(&plain, "").unwrap()
        );
        assert_eq!(
            parse_link(&on_card, "").unwrap(),
            parse_link(&plain, "").unwrap()
        );
        assert_eq!(
            parse_link(
                &format!("http://127.0.0.1:8787/join/{ROOM}#i=x&k={key}"),
                ""
            )
            .unwrap()
            .relay,
            "http://127.0.0.1:8787"
        );
        // A single-use invite has no key but a token; whichever it names must read.
        let t = crate::keywrap::new_token();
        let keyless =
            parse_link(&format!("https://relay.test/join/{ROOM}#i=abc&w={t}"), "").unwrap();
        assert_eq!(
            (keyless.key, keyless.token, keyless.secret.as_str()),
            (None, Some(t.clone()), "abc")
        );
        let both = parse_link(
            &format!("https://relay.test/join/{ROOM}#k={key}&i=abc&w={t}"),
            "",
        )
        .unwrap();
        assert_eq!((both.key, both.token), (Some(key.clone()), None));
        for bad in [
            format!("https://relay.test/join/{ROOM}#i=abc&k=short"),
            format!("https://relay.test/join/{ROOM}#i=abc"),
            format!("https://relay.test/join/{ROOM}#i=abc&w=short"),
            format!("https://relay.test/join/{ROOM}#i=abc&k=short&w={t}"),
            format!("https://relay.test/join/{ROOM}"),
            format!("https://relay.test/join/xyz#k={key}&i=a"),
            format!("ftp://r/join/{ROOM}#k={key}&i=a"),
            format!("https://relay.test/join/{ROOM}#k=short&i=a"),
            format!("https://relay.test/join/{ROOM}#k={key}"),
        ] {
            assert!(parse_link(&bad, "https://d.test").is_err(), "{bad}");
        }
    }

    #[test]
    fn shared_browser_invite_vectors() {
        let cases: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/guest-links.json")).unwrap();
        let key = RoomKey::random().encode();
        for case in cases.as_array().unwrap() {
            let link = case["link"]
                .as_str()
                .unwrap()
                .replace("{room}", ROOM)
                .replace("{key}", &key);
            let actual = parse_link(&link, "https://yoke.is");
            match case["relay"].as_str() {
                Some(relay) => assert_eq!(actual.unwrap().relay, relay),
                None => assert!(actual.is_err()),
            }
        }
    }

    #[test]
    fn a_staging_rooms_link_is_on_yoke_is_and_still_leads_to_the_staging_relay() {
        let key = RoomKey::random().encode();
        let d = tempfile::tempdir().unwrap();
        let mut room = host_room(d.path()).room;
        room.relay = "https://relay-staging.yoke.is/".into();
        room.room = ROOM.into();
        room.key = key.clone();
        let link = secret_link(&room, "abc");
        assert_eq!(
            link,
            format!(
                "https://yoke.is/join/{ROOM}#k={key}&i=abc&relay=https://relay-staging.yoke.is"
            )
        );
        // A single-use invite is the same link with its token in place of the key.
        let token = crate::keywrap::new_token();
        let single = invite_link(&room, "abc", &token);
        assert_eq!(
            single,
            format!(
                "https://yoke.is/join/{ROOM}#i=abc&relay=https://relay-staging.yoke.is&w={token}"
            )
        );
        let read = parse_link(&single, "https://yoke.is").unwrap();
        assert_eq!(
            (read.relay.as_str(), read.key, read.token),
            ("https://relay-staging.yoke.is", None, Some(token.clone()))
        );
        let staging = Invite {
            relay: "https://relay-staging.yoke.is".into(),
            room: ROOM.into(),
            key: Some(key.clone()),
            token: None,
            secret: "abc".into(),
            name: String::new(),
        };
        // Pasted, or opened from the join page by a Yoke whose default is production.
        assert_eq!(parse_link(&link, "https://yoke.is").unwrap(), staging);
        let opened =
            format!("yoke://join/{ROOM}#k={key}&i=abc&relay=https://relay-staging.yoke.is");
        assert_eq!(parse_link(&opened, "https://yoke.is").unwrap(), staging);
        // A link handed out before, opened from the staging join page, which adds `relay=`.
        let old = format!("https://relay-staging.yoke.is/join/{ROOM}#k={key}&i=abc");
        assert_eq!(parse_link(&old, "https://yoke.is").unwrap(), staging);
        // A role (`r=`) in the same link is not a relay, before or after `relay=`.
        for both in [
            format!("{link}&r=viewer"),
            format!("https://yoke.is/join/{ROOM}#k={key}&i=abc&r=owner&relay=https://relay-staging.yoke.is"),
            format!("yoke://join/{ROOM}#k={key}&r=viewer&i=abc&relay=https://relay-staging.yoke.is"),
        ] {
            assert_eq!(parse_link(&both, "https://yoke.is").unwrap(), staging, "{both}");
        }
        // The link as the host's app builds it, with its role hint, reads the same.
        let with_role =
            crate::room::invite_link_role(secret_link(&room, "abc"), crate::room::RoomRole::Viewer);
        assert!(with_role.ends_with("&relay=https://relay-staging.yoke.is&r=viewer"));
        assert_eq!(parse_link(&with_role, "https://yoke.is").unwrap(), staging);
        // A room on any other relay keeps its link on that relay.
        room.relay = "https://yoke.is".into();
        assert_eq!(
            secret_link(&room, "abc"),
            format!("https://yoke.is/join/{ROOM}#k={key}&i=abc")
        );
        assert_eq!(
            invite_link(&room, "abc", &token),
            format!("https://yoke.is/join/{ROOM}#i=abc&w={token}")
        );
    }

    #[test]
    fn a_links_relay_names_only_yokes_own_relays_or_the_configured_one() {
        let key = RoomKey::random().encode();
        let local = "http://127.0.0.1:8787";
        // (relay=, relay with this Yoke on a local relay, relay with this Yoke on production)
        for (r, on_local, on_production) in [
            ("https://evil.example", "https://yoke.is", "https://yoke.is"),
            (
                "https://yoke.is.evil.example",
                "https://yoke.is",
                "https://yoke.is",
            ),
            (
                "http://relay-staging.yoke.is",
                "https://yoke.is",
                "https://yoke.is",
            ),
            (
                "https://RELAY-STAGING.yoke.is/",
                "https://relay-staging.yoke.is",
                "https://relay-staging.yoke.is",
            ),
            (local, local, "https://yoke.is"),
            ("https://yoke.is/x", "https://yoke.is", "https://yoke.is"),
            ("https://yoke.is?x", "https://yoke.is", "https://yoke.is"),
            // Empty, or empty before the relay the join page added: that one counts.
            ("", "https://yoke.is", "https://yoke.is"),
            (
                "&relay=https://relay-staging.yoke.is",
                "https://relay-staging.yoke.is",
                "https://relay-staging.yoke.is",
            ),
        ] {
            let link = format!("https://yoke.is/join/{ROOM}#k={key}&i=abc&relay={r}");
            assert_eq!(parse_link(&link, local).unwrap().relay, on_local, "{r}");
            let opened = format!("yoke://join/{ROOM}#k={key}&i=abc&relay={r}");
            assert_eq!(
                parse_link(&opened, "https://yoke.is").unwrap().relay,
                on_production,
                "{r}"
            );
        }
    }

    #[test]
    fn canvas_parts_cross_the_room_sealed_for_admitted_guests_and_the_projects_beads_only() {
        use crate::canvas_room::tests::part;
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        g.hello(true, None, None);
        let sous = FakeSous::default();
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "yoke-1", "status": "open"}]);
        let woken = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let w = Arc::clone(&woken);
        h.set_canvas_notify(Arc::new(move || {
            w.fetch_add(1, Ordering::SeqCst);
        }));
        let mut seq = 0;
        let from_guest = |g: &mut GuestRoom, p, seq: &mut u64| {
            g.queue_canvas(&[p]).unwrap();
            relayed(g.take_canvas_out(), "m1", seq).remove(0)
        };

        // Admitted, but the board hasn't been read: no bead is known to be the project's.
        h.admit("m1", &sous, &sam()).1.unwrap();
        let f = from_guest(&mut g, part("yoke-1", "AAEC"), &mut seq);
        h.on_frame(f, &sous, &sam());
        assert!(h.take_canvas().parts.is_empty());

        h.tick(&sous, true);
        // A member the host hasn't admitted: dropped.
        let f = from_guest(&mut g, part("yoke-1", "AAEC"), &mut seq);
        let mut stranger = f.clone();
        stranger.from = Some("m2".into());
        h.on_frame(stranger, &sous, &sam());
        assert!(h.take_canvas().parts.is_empty(), "not admitted");
        let f = from_guest(&mut g, part("yoke-1", "AAEC"), &mut seq);
        assert!(!f.body.as_deref().unwrap().contains("AAEC"), "sealed");
        h.on_frame(f.clone(), &sous, &sam());
        let got = h.take_canvas().parts;
        assert_eq!(got.len(), 1);
        assert_eq!(
            (got[0].from.as_str(), got[0].part.doc.as_str()),
            ("m1", "yoke-1/c1")
        );
        assert_eq!(woken.load(Ordering::SeqCst), 1);
        // The relay's backlog replays it after a reconnect: taken once.
        h.on_frame(f, &sous, &sam());
        assert!(h.take_canvas().parts.is_empty());

        let f = from_guest(&mut g, part("other-9", "AAEC"), &mut seq);
        h.on_frame(f, &sous, &sam());
        assert!(
            h.take_canvas().parts.is_empty(),
            "a bead outside the project"
        );
        let mut ask = part("other-9", "");
        ask.op = "list".into();
        ask.doc = "other-9".into();
        let f = from_guest(&mut g, ask.clone(), &mut seq);
        h.on_frame(f, &sous, &sam());
        assert!(
            h.take_canvas().parts.is_empty(),
            "nor a list of its canvases"
        );
        ask.doc = "yoke-1".into();
        let f = from_guest(&mut g, ask, &mut seq);
        h.on_frame(f, &sous, &sam());
        assert_eq!(h.take_canvas().parts[0].part.op, "list");

        // The host's parts reach the guest; another guest's never do.
        let p = part("yoke-1", "AQID");
        let out = h.canvas_frame(&p).unwrap();
        assert!(
            g.take_canvas().resync,
            "connected: the window syncs its canvases"
        );
        g.on_frame(
            relayed(vec![out.clone()], "m2", &mut seq).remove(0),
            Instant::now(),
        );
        assert!(g.take_canvas().parts.is_empty());
        g.on_frame(relayed(vec![out], HOST, &mut seq).remove(0), Instant::now());
        assert_eq!(
            g.take_canvas(),
            CanvasTake {
                parts: vec![p],
                resync: false,
                cursors: vec![]
            }
        );
    }

    #[test]
    fn a_guest_let_in_tells_the_host_it_came_and_the_host_alone_reads_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        g.hello(false, None, None);
        assert!(
            g.here().is_none(),
            "nothing of the host's reaches us before Admit"
        );
        g.hello(true, None, None);
        let mut f = g.here().expect("a word once let in");
        assert_eq!(f.kind, "presence", "never stored");
        // The relay passes a guest's presence starting `lib-` to the host alone.
        assert!(f.body.as_deref().unwrap().starts_with("lib-"));
        f.from = Some("m1".into());
        assert!(h.guest_here(&f));
        // Only a guest's, sealed with the room key.
        let mut host_said = f.clone();
        host_said.from = Some(HOST.into());
        assert!(!h.guest_here(&host_said));
        let mut forged = f.clone();
        forged.body = Some("lib-here.v2.AAAA".into());
        assert!(!h.guest_here(&forged));
        let cursor = crate::canvas_room::seal_cursor(
            &crate::seal::RoomKey::decode(&h.room.key).unwrap(),
            Sender::Guest,
            &h.room.room,
            &serde_json::json!({"x": 1}),
        );
        assert!(!h.guest_here(&Frame {
            from: Some("m1".into()),
            ..cursor
        }));
        // Taken as a Library part, it asks for nothing.
        assert!(h.on_frame(f, &FakeSous::default(), &sam()).is_empty());
    }

    #[test]
    fn cursors_travel_only_as_presence_and_the_host_names_and_passes_them_on() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        g.hello(true, None, None);
        let sous = FakeSous::default();
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "yoke-1", "status": "open"}]);
        h.tick(&sous, true);
        let woken = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let w = Arc::clone(&woken);
        h.set_canvas_notify(Arc::new(move || {
            w.fetch_add(1, Ordering::SeqCst);
        }));
        let mut seq = 0;
        let at = |doc: Option<&str>, x: f64| Cursor {
            doc: doc.map(str::to_string),
            x,
            y: 2.0,
            sel: vec!["el_1-A".into()],
        };
        let from_guest = |g: &mut GuestRoom, c: &Cursor, seq: &mut u64| {
            g.queue_cursor(c).unwrap();
            let mut out = relayed(g.take_canvas_out(), "m1", seq);
            assert_eq!(out.len(), 1, "only the newest cursor goes");
            out.remove(0)
        };

        // A member the host knows but hasn't admitted: neither kept nor passed on.
        h.refresh(&sam()).unwrap();
        assert!(h.room.members.iter().any(|m| m.id == "m1" && !m.admitted));
        let f = from_guest(&mut g, &at(Some("yoke-1/c1"), 1.0), &mut seq);
        assert_eq!(f.kind, "presence", "never a stored frame");
        assert!(f.seq.is_none());
        assert!(h.on_frame(f, &sous, &sam()).is_empty());
        assert!(h.take_canvas().cursors.is_empty());

        h.admit("m1", &sous, &sam()).1.unwrap();
        let f = from_guest(&mut g, &at(Some("yoke-1/c1"), 1.0), &mut seq);
        assert!(!f.body.as_deref().unwrap().contains("yoke-1"), "sealed");
        let out = h.on_frame(f.clone(), &sous, &sam());
        let taken = h.take_canvas();
        assert!(taken.parts.is_empty());
        assert_eq!(
            taken.cursors,
            vec![Seen {
                from: "m1".into(),
                name: "Sam".into(),
                cursor: at(Some("yoke-1/c1"), 1.0)
            }]
        );
        assert_eq!(woken.load(Ordering::SeqCst), 1);
        assert_eq!(out.len(), 1, "passed on to the room");
        assert_eq!(out[0].kind, "presence");
        // The guest hears its own cursor back and drops it; the host's liveness still counts.
        g.on_frame(relayed(out, HOST, &mut seq).remove(0), Instant::now());
        assert!(g.take_canvas().cursors.is_empty());

        // Faster than ten a second: dropped, unless it says the guest left every canvas.
        assert!(h.on_frame(f, &sous, &sam()).is_empty());
        assert!(h.take_canvas().cursors.is_empty());
        let f = from_guest(&mut g, &at(None, 0.0), &mut seq);
        assert!(f.body.as_deref().unwrap().len() <= crate::room::LEFT_MAX);
        assert_eq!(
            h.on_frame(f.clone(), &sous, &sam()).len(),
            1,
            "a leave is never dropped"
        );
        assert_eq!(h.take_canvas().cursors[0].cursor.doc, None);
        // But one leave after another, faster than ten a second, is.
        assert!(h.on_frame(f, &sous, &sam()).is_empty());
        let f = from_guest(&mut g, &at(None, 0.0), &mut seq);
        assert!(h.on_frame(f, &sous, &sam()).is_empty());
        std::thread::sleep(crate::canvas_room::CURSOR_GAP);
        // On a bead outside the project: dropped.
        let f = from_guest(&mut g, &at(Some("other-9/c1"), 1.0), &mut seq);
        assert!(h.on_frame(f, &sous, &sam()).is_empty());
        // Off every canvas: passed on, so the others take it down.
        let f = from_guest(&mut g, &at(None, 0.0), &mut seq);
        assert_eq!(h.on_frame(f, &sous, &sam()).len(), 1);
        assert_eq!(h.take_canvas().cursors[0].cursor.doc, None);

        // The host's own cursor reaches the guest, named as the project's Owner; a guest's straight
        // from the relay never does.
        let mine = h.cursor_frame(&at(Some("yoke-1/c1"), 5.0)).unwrap();
        g.on_frame(
            relayed(vec![mine.clone()], "m2", &mut seq).remove(0),
            Instant::now(),
        );
        assert!(g.take_canvas().cursors.is_empty());
        g.on_frame(
            relayed(vec![mine], HOST, &mut seq).remove(0),
            Instant::now(),
        );
        let got = g.take_canvas().cursors;
        assert_eq!(
            (got[0].from.as_str(), got[0].name.as_str(), got[0].cursor.x),
            (HOST, "Owner", 5.0)
        );

        // Malformed: refused before sealing.
        let mut bad = at(Some("yoke-1/c1"), f64::NAN);
        assert!(g.queue_cursor(&bad).is_err());
        assert!(h.cursor_frame(&bad).is_err());
        bad.x = 0.0;
        bad.sel = vec!["a b".into()];
        assert!(g.queue_cursor(&bad).is_err());
        bad.sel = vec![];
        bad.doc = Some("../x/c1".into());
        assert!(g.queue_cursor(&bad).is_err());
        // Not sent while disconnected.
        g.queue_cursor(&at(Some("yoke-1/c1"), 1.0)).unwrap();
        g.disconnected();
        assert!(g.take_canvas_out().is_empty());
    }

    #[test]
    fn a_role_this_build_doesnt_know_reads_as_viewer_and_no_role_as_unchanged() {
        use crate::room::RoomRole;
        let v = |s: &str| serde_json::from_str::<serde_json::Value>(s).unwrap();
        assert_eq!(
            hello_access(&v(r#"{"access":"owner"}"#)),
            Some(RoomRole::Owner)
        );
        assert_eq!(
            hello_access(&v(r#"{"access":"editor"}"#)),
            Some(RoomRole::Viewer)
        );
        assert_eq!(hello_access(&v(r#"{"role":"guest"}"#)), None);
    }

    #[test]
    fn a_viewer_can_type_nothing_and_what_waited_is_refused_not_retried() {
        use crate::room::RoomRole;
        let d = tempfile::tempdir().unwrap();
        let (_h, mut g) = pair(d.path());
        g.hello(true, None, None);
        assert_eq!(g.view(Instant::now()).access, RoomRole::Collaborator);
        g.queue("before", None).unwrap();
        g.hello(true, None, Some(RoomRole::Viewer));
        let v = g.view(Instant::now());
        assert_eq!(v.access, RoomRole::Viewer);
        assert_eq!(
            v.outbox[0].ack,
            Some(Ack::Refused {
                error: crate::room::VIEWER_ONLY.into()
            })
        );
        assert_eq!(g.queue("after", None), Err("Viewers can only look.".into()));
        // Canvas reads still go; a change doesn't.
        use crate::canvas_room::tests::part;
        let ask = Part {
            op: "sync1".into(),
            ..part("b-1", "AAEC")
        };
        g.queue_canvas(&[part("b-1", "AAEC"), ask]).unwrap();
        let ops: Vec<_> = g
            .take_canvas_out()
            .iter()
            .map(|f| {
                crate::canvas_room::open(
                    &g.key,
                    Sender::Guest,
                    &g.j.room,
                    f.body.as_deref().unwrap(),
                )
                .unwrap()
                .op
            })
            .collect();
        assert_eq!(ops, ["sync1"]);
        // A hello that names no role (an older relay) leaves it as it was.
        g.hello(true, None, None);
        assert_eq!(g.view(Instant::now()).access, RoomRole::Viewer);
        g.hello(true, None, Some(RoomRole::Owner));
        assert!(g.queue("now I can", None).is_ok());
    }

    #[test]
    fn a_canvas_part_over_the_limits_is_never_sealed() {
        use crate::canvas_room::tests::part;
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.hello(true, None, None);
        let mut big = part("yoke-1", "AAEC");
        big.parts = crate::canvas_room::PARTS_MAX + 1;
        assert!(g
            .queue_canvas(&[part("yoke-1", "AAEC"), big.clone()])
            .is_err());
        assert!(
            g.take_canvas_out().is_empty(),
            "none of a refused batch is sent"
        );
        assert!(h.canvas_frame(&big).is_err());
        assert!(h.canvas_frame(&part("../etc", "AAEC")).is_err());
        // Queued, then the connection dropped: not sent in bulk on the next one.
        g.queue_canvas(&[part("yoke-1", "AAEC")]).unwrap();
        g.disconnected();
        assert!(g.take_canvas_out().is_empty());
        // Edited while disconnected: nothing piles up; the reconnect asks for a sync.
        g.take_canvas();
        g.queue_canvas(&[part("yoke-1", "AAEC")]).unwrap();
        assert!(g.take_canvas_out().is_empty());
        g.hello(false, None, None);
        assert!(
            !g.take_canvas().resync,
            "not admitted: the relay would refuse a sync"
        );
        g.hello(true, None, None);
        assert!(g.take_canvas().resync);
    }

    #[test]
    fn canvas_edits_go_out_ahead_of_a_send_queued_after_them() {
        let d = tempfile::tempdir().unwrap();
        let (_h, mut g) = pair(d.path());
        g.hello(true, None, None);
        g.queue_canvas(&[crate::canvas_room::tests::part("b-1", "AAEC")])
            .unwrap();
        g.queue("Send the canvas on b-1 to agents", None).unwrap();
        let kinds: Vec<String> = g
            .outgoing(&HashSet::new())
            .into_iter()
            .map(|(_, f)| f.kind)
            .collect();
        assert_eq!(kinds, ["yjs", "send"]);
        let id = g.unacked()[0].0.clone();
        assert!(g.outgoing(&HashSet::from([id])).is_empty(), "nothing twice");
    }

    /// A guest's Library ask, through the relay to the host and its answer back.
    fn library_round(
        h: &mut HostRoom,
        g: &mut GuestRoom,
        relay: &dyn crate::room::Members,
        ask: crate::library_room::Ask,
        payload: &[u8],
    ) -> Result<(crate::library_room::Reply, Vec<u8>), String> {
        use crate::library_room::Reply;
        let req = g.queue_library(&ask, payload)?;
        let sous = FakeSous::default();
        let mut back = Vec::new();
        // The socket's passes, one Library part each.
        let mut parts = Vec::new();
        let mut sent = HashSet::new();
        while g.library_pending() {
            for (id, f) in g.outgoing(&sent) {
                if let Some(req) = id.as_deref().and_then(|i| i.strip_prefix(LIBRARY_LAST)) {
                    g.library_part_sent(req);
                }
                sent.extend(id);
                parts.push(f);
            }
        }
        assert!(
            matches!(g.library_state(&req), LibraryAsk::Sent(_)),
            "the last part's time is kept"
        );
        for f in relayed(parts, "m1", &mut 0) {
            assert!(
                !f.body.as_deref().unwrap().contains("meeting notes"),
                "sealed"
            );
            back.extend(h.on_frame(f, &sous, relay));
        }
        for f in relayed(back, HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        let (header, bytes) = g.library_answer(&req).expect("answered")?;
        match serde_json::from_slice(&header).unwrap() {
            Reply::Refused { error } => Err(error),
            r => Ok((r, bytes)),
        }
    }

    fn role(r: RoomRole) -> crate::room::tests::FakeMembers {
        crate::room::tests::FakeMembers(vec![crate::room::Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            role: r,
            ..Default::default()
        }])
    }

    /// The host's app and a guest, both on a relay that carries direct messages, the guest let in
    /// at `access`. The host's member id is `host-1`, the guest's `m1`.
    fn dm_pair(d: &Path, access: RoomRole) -> (HostRoom, GuestRoom) {
        let (mut h, mut g) = pair(d);
        h.admit("m1", &FakeSous::default(), &role(access))
            .1
            .unwrap();
        let hello = Frame {
            member: Some("host-1".into()),
            dm: Some(true),
            ..host_hello(Some(0))
        };
        h.on_frame(hello, &FakeSous::default(), &role(access));
        g.hello(true, Some("host-1"), Some(access));
        g.set_dm_relay(true);
        // What it says of private channels on connecting has a test of its own.
        assert_eq!(dms_out(&mut g).len(), 1);
        (h, g)
    }

    #[test]
    fn a_guests_yoke_tells_the_host_it_reads_private_channels_and_an_older_ones_silence_shows() {
        let d = tempfile::tempdir().unwrap();
        // A Viewer too: they can be in a private channel.
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Viewer);
        let members = role(RoomRole::Viewer);
        let sous = FakeSous::default();
        assert_eq!(h.channel_readers(), None, "a relay without channels");
        let hello = Frame {
            dm: Some(true),
            channels: Some(true),
            ..host_hello_as("host-1")
        };
        h.on_frame(hello, &sous, &members);
        assert_eq!(h.channel_readers(), Some(vec![]), "as with an older Yoke");
        let mut seq = 0;
        g.j.reads_said = 0;
        let said = dms_out(&mut g);
        assert_eq!(said.len(), 1);
        assert_eq!(said[0].to.as_deref(), Some("host-1"));
        for f in relayed(said, "m1", &mut seq) {
            assert!(h.on_frame(f, &sous, &members).is_empty());
        }
        assert_eq!(h.channel_readers(), Some(vec!["m1".into()]));

        // A connection that drops at once may have lost it.
        g.disconnected();
        assert!(dms_out(&mut g).is_empty(), "not while offline");
        g.hello(true, Some("host-1"), Some(RoomRole::Viewer));
        g.set_dm_relay(true);
        assert_eq!(dms_out(&mut g).len(), 1);
        // Else not on each reconnect, so it doesn't crowd the relay's copies of direct messages.
        g.j.reads_said -= READS_SURE_MS;
        g.disconnected();
        g.hello(true, Some("host-1"), Some(RoomRole::Viewer));
        g.set_dm_relay(true);
        assert!(dms_out(&mut g).is_empty());
        g.j.reads_said -= READS_RESEND_MS;
        assert_eq!(dms_out(&mut g).len(), 1, "a host away longer hears it");
        // Someone let in again starts afresh, as the host does.
        g.hello(false, Some("host-1"), None);
        g.hello(true, Some("host-1"), None);
        assert_eq!(dms_out(&mut g).len(), 1);

        // Someone removed is forgotten, so let in again on an older Yoke they aren't named.
        h.room.revoked.push("m1".into());
        h.broadcast(&[]);
        h.room.revoked.clear();
        assert_eq!(h.channel_readers(), Some(vec![]));
    }

    #[test]
    fn the_window_learns_the_host_member_id_to_write_to_once_the_relay_names_it() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        assert_eq!(g.view(Instant::now()).host_id, None);
        g.hello(true, Some("host-1"), None);
        assert_eq!(g.view(Instant::now()).host_id.as_deref(), Some("host-1"));
    }

    /// What the guest's socket would send now that is a direct message or receipt.
    fn dms_out(g: &mut GuestRoom) -> Vec<Frame> {
        g.outgoing(&HashSet::new())
            .into_iter()
            .map(|(_, f)| f)
            .filter(|f| f.kind == crate::dm::KIND)
            .collect()
    }

    #[test]
    fn a_direct_message_goes_both_ways_between_host_and_guest_and_each_end_sees_it_delivered() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Collaborator);
        let members = role(RoomRole::Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;

        let f = h.dm("m1", "hi Sam", None).unwrap();
        assert_eq!(f.to.as_deref(), Some("m1"));
        assert!(!f.body.as_deref().unwrap().contains("hi Sam"));
        for f in relayed(vec![f], "host-1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let got = g.dms().conversation("m1", "host-1").unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(
            (got[0].message.text.as_str(), got[0].message.from.as_str()),
            ("hi Sam", "host-1")
        );
        assert_eq!(g.j.last_seq, 1, "handled, so a reconnect doesn't replay it");

        // The guest's app answers with a receipt; the host's copy then says delivered.
        assert!(!h.dms().conversation("host-1", "m1").unwrap()[0].delivered);
        for f in relayed(dms_out(&mut g), "m1", &mut seq) {
            assert!(h.on_frame(f, &sous, &members).is_empty());
        }
        assert!(h.dms().conversation("host-1", "m1").unwrap()[0].delivered);

        g.queue_dm("host-1", "hello back", None).unwrap();
        let mut receipts = Vec::new();
        for f in relayed(dms_out(&mut g), "m1", &mut seq) {
            receipts.extend(h.on_frame(f, &sous, &members));
        }
        assert_eq!(receipts.len(), 1);
        assert!(!g.dms().conversation("m1", "host-1").unwrap()[1].delivered);
        for f in relayed(receipts, "host-1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let mine = g.dms().conversation("m1", "host-1").unwrap();
        assert_eq!(
            mine.iter()
                .map(|s| (s.message.text.as_str(), s.delivered))
                .collect::<Vec<_>>(),
            [("hi Sam", false), ("hello back", true)]
        );
        let theirs = h.dms().conversation("host-1", "m1").unwrap();
        assert_eq!(theirs.len(), 2);
        // Nothing of it reached the thread agents read.
        assert!(h.take_canvas().asks.is_empty());
        assert!(g.j.events.is_empty());
    }

    #[test]
    fn a_direct_messages_picture_is_delivered_both_ways_between_host_and_guest() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Collaborator);
        let members = role(RoomRole::Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        let picture = || Some("data:image/png;base64,AAAA".to_string());

        let f = h.dm("m1", "from the host", picture()).unwrap();
        for f in relayed(vec![f], "host-1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        for f in relayed(dms_out(&mut g), "m1", &mut seq) {
            h.on_frame(f, &sous, &members);
        }
        g.queue_dm("host-1", "from the guest", picture()).unwrap();
        let mut receipts = Vec::new();
        for f in relayed(dms_out(&mut g), "m1", &mut seq) {
            receipts.extend(h.on_frame(f, &sous, &members));
        }
        for f in relayed(receipts, "host-1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        for (store, me, other) in [(h.dms(), "host-1", "m1"), (g.dms(), "m1", "host-1")] {
            let c = store.conversation(me, other).unwrap();
            assert_eq!(c.len(), 2);
            for s in &c {
                assert_eq!(s.message.picture, picture(), "{me}: {}", s.message.text);
                assert_eq!(
                    (s.delivered, s.picture_unconfirmed),
                    (s.message.from == me, false),
                    "{me}: {}",
                    s.message.text
                );
            }
        }
    }

    #[test]
    fn a_direct_message_needs_a_relay_that_carries_them_and_someone_let_in() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        h.admit("m1", &FakeSous::default(), &sam()).1.unwrap();
        g.hello(true, None, None);
        // Neither relay said it carries direct messages.
        assert_eq!(h.dm("m1", "hi", None), Err(crate::dm::NO_RELAY.into()));
        assert_eq!(
            g.queue_dm("host", "hi", None),
            Err(crate::dm::NO_RELAY.into())
        );

        let (mut h, mut g) = dm_pair(&d.path().join("2"), RoomRole::Collaborator);
        assert_eq!(h.dm("m2", "hi", None), Err(crate::dm::NOT_MEMBER.into()));
        assert_eq!(h.dm("m1", " ", None), Err(crate::dm::EMPTY.into()));
        g.disconnected();
        assert_eq!(
            g.queue_dm("host-1", "hi", None),
            Err(crate::dm::NO_RELAY.into())
        );
        assert!(dms_out(&mut g).is_empty());
    }

    #[test]
    fn a_viewer_answers_a_direct_message_but_cant_start_one() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Viewer);
        assert_eq!(
            g.queue_dm("host-1", "hi", None),
            Err(crate::dm::VIEWER_STARTS.into())
        );
        let mut seq = 0;
        for f in relayed(
            vec![h.dm("m1", "a question", None).unwrap()],
            "host-1",
            &mut seq,
        ) {
            g.on_frame(f, Instant::now());
        }
        g.queue_dm("host-1", "an answer", None).unwrap();
        assert_eq!(dms_out(&mut g).len(), 2, "the receipt and the answer");
    }

    #[test]
    fn a_message_lost_on_the_way_goes_again_and_is_kept_once() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Collaborator);
        let members = role(RoomRole::Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        g.queue_dm("host-1", "are you there", None).unwrap();
        assert_eq!(dms_out(&mut g).len(), 1, "then the socket dropped it");
        let id = g.dms().conversation("m1", "host-1").unwrap()[0]
            .message
            .id
            .clone();
        assert_eq!(
            g.queue_dm_again("host-1", "dm-nope"),
            Err(crate::dm::NO_SUCH.into())
        );
        for _ in 0..2 {
            g.queue_dm_again("host-1", &id).unwrap();
            let mut receipts = Vec::new();
            for f in relayed(dms_out(&mut g), "m1", &mut seq) {
                receipts.extend(h.on_frame(f, &sous, &members));
            }
            // The host answers each time, so a lost receipt is made up for too.
            assert_eq!(receipts.len(), 1);
            for f in relayed(receipts, "host-1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
        }
        assert_eq!(h.dms().conversation("host-1", "m1").unwrap().len(), 1);
        let mine = g.dms().conversation("m1", "host-1").unwrap();
        assert_eq!(mine.len(), 1);
        assert!(mine[0].delivered);
    }

    #[test]
    fn a_direct_message_that_couldnt_be_kept_is_left_for_the_relay_to_replay() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Collaborator);
        let mut seq = 0;
        let frames = relayed(vec![h.dm("m1", "hi", None).unwrap()], "host-1", &mut seq);
        // Where this Mac keeps the conversation can't be written.
        let dir = d.path().join("guest").join("dm");
        std::fs::write(&dir, "not a folder").unwrap();
        g.on_frame(frames[0].clone(), Instant::now());
        assert_eq!(g.j.last_seq, 0);
        assert!(
            dms_out(&mut g).is_empty(),
            "no receipt for what wasn't kept"
        );
        std::fs::remove_file(&dir).unwrap();
        g.on_frame(frames[0].clone(), Instant::now());
        assert_eq!(g.j.last_seq, 1);
        assert_eq!(dms_out(&mut g).len(), 1);
    }

    #[test]
    fn an_app_that_cant_join_calls_ignores_what_it_hears_of_one() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Collaborator);
        let f: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/calls.json")).unwrap();
        let members = role(RoomRole::Collaborator);
        let sous = FakeSous::default();
        let kept = |g: &GuestRoom, h: &HostRoom| serde_json::json!([g.j, h.room]);
        let before = kept(&g, &h);
        for name in ["on", "changing", "off", "ended"] {
            let frame: Frame = serde_json::from_value(f[name].clone()).unwrap();
            assert!(h.on_frame(frame.clone(), &sous, &members).is_empty());
            g.on_frame(frame, Instant::now());
        }
        assert_eq!(kept(&g, &h), before);
        // Nor does a call's key show as a direct message, or get a receipt.
        let key = |from: &str, to: &str| {
            let mut k = f["key"].clone();
            k["from"] = from.into();
            k["to"] = to.into();
            serde_json::from_value::<crate::dm::Sealed>(k).unwrap()
        };
        let mut seq = 0;
        let to_guest = crate::dm::seal(&g.key, Sender::Guest, ROOM, &key("m2", "m1"));
        for f in relayed(vec![to_guest], "m2", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let to_host = crate::dm::seal(&g.key, Sender::Guest, ROOM, &key("m1", "host-1"));
        for f in relayed(vec![to_host], "m1", &mut seq) {
            assert!(h.on_frame(f, &sous, &members).is_empty());
        }
        assert!(dms_out(&mut g).is_empty());
        assert!(g.dms().conversations("m1").unwrap().is_empty());
        assert!(h.dms().conversations("host-1").unwrap().is_empty());
    }

    #[test]
    fn the_host_takes_a_viewers_direct_message_only_as_an_answer() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, g) = dm_pair(d.path(), RoomRole::Viewer);
        let members = role(RoomRole::Viewer);
        let sous = FakeSous::default();
        let mut seq = 0;
        let first = |text: &str| {
            let m = crate::dm::compose("m1", "host-1", text, 1).unwrap();
            crate::dm::seal(&g.key, Sender::Guest, ROOM, &crate::dm::Sealed::Message(m))
        };
        // A Viewer's Yoke that skipped its own check: the host still drops it.
        for f in relayed(vec![first("unasked")], "m1", &mut seq) {
            assert!(h.on_frame(f, &sous, &members).is_empty());
        }
        assert!(h.dms().conversations("host-1").unwrap().is_empty());
        h.dm("m1", "a question", None).unwrap();
        for f in relayed(vec![first("an answer")], "m1", &mut seq) {
            assert_eq!(h.on_frame(f, &sous, &members).len(), 1);
        }
        assert_eq!(h.dms().conversation("host-1", "m1").unwrap().len(), 2);
    }

    #[test]
    fn a_guest_takes_a_direct_message_from_another_guest_only_when_it_is_for_them() {
        let d = tempfile::tempdir().unwrap();
        let (_h, mut g) = dm_pair(d.path(), RoomRole::Collaborator);
        let to_me = crate::dm::compose("m2", "m1", "from Bo", 7).unwrap();
        let to_cy = crate::dm::compose("m2", "m3", "for Cy", 8).unwrap();
        let mut seq = 0;
        let frames = [to_me, to_cy]
            .into_iter()
            .map(|m| crate::dm::seal(&g.key, Sender::Guest, ROOM, &crate::dm::Sealed::Message(m)))
            .collect();
        for f in relayed(frames, "m2", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let c = g.dms().conversations("m1").unwrap();
        assert_eq!(c.len(), 1);
        assert_eq!(
            (
                c[0].with.as_str(),
                c[0].last.message.text.as_str(),
                c[0].unread
            ),
            ("m2", "from Bo", 1)
        );
        // One sealed as the host but sent by another guest is refused.
        let forged = crate::dm::compose("m2", "m1", "posing", 9).unwrap();
        let f = crate::dm::seal(
            &g.key,
            Sender::Host,
            ROOM,
            &crate::dm::Sealed::Message(forged),
        );
        for f in relayed(vec![f], "m2", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(g.dms().conversation("m1", "m2").unwrap().len(), 1);
        g.queue_dm("m2", "hi Bo", None).unwrap();
        let out = dms_out(&mut g);
        assert_eq!(
            out.iter().map(|f| f.to.as_deref()).collect::<Vec<_>>(),
            [Some("m2"), Some("m2")]
        );
    }

    #[test]
    fn the_host_drops_a_direct_message_from_someone_it_removed_or_never_let_in() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = dm_pair(d.path(), RoomRole::Collaborator);
        let members = role(RoomRole::Collaborator);
        let mut seq = 0;
        g.queue_dm("host-1", "first", None).unwrap();
        let first = relayed(dms_out(&mut g), "m1", &mut seq);
        let mut stranger = first[0].clone();
        stranger.from = Some("m2".into());
        assert!(h
            .on_frame(stranger, &FakeSous::default(), &members)
            .is_empty());
        assert!(h.dms().conversations("host-1").unwrap().is_empty());
        h.room.revoked.push("m1".into());
        assert!(h
            .on_frame(first[0].clone(), &FakeSous::default(), &members)
            .is_empty());
        assert!(h.dms().conversations("host-1").unwrap().is_empty());
    }

    #[test]
    fn only_an_owner_by_the_hosts_record_edits_removes_and_brings_back_library_items() {
        use crate::library::{Kind, Library, NewItem};
        use crate::library_room::{Ask, Reply, OWNERS_EDIT};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        let collab = role(RoomRole::Collaborator);
        h.admit("m1", &sous, &collab).1.unwrap();
        let lib = Library::of(&d.path().join("host"), "P").unwrap();
        let note = NewItem {
            kind: Some(Kind::Text),
            text: Some("meeting notes".into()),
            ..NewItem::default()
        };
        let kept = lib.add(note, "DROdio", 1).unwrap();
        // The guest's own Yoke believes it is an Owner; the host's record and the relay say
        // Collaborator, and those are what count.
        g.hello(true, None, Some(RoomRole::Owner));
        for f in relayed(vec![h.presence()], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        let edit = |title: &str| Ask::Edit {
            item: kept.id.clone(),
            title: Some(title.into()),
            words: true,
            labels: None,
            expected: Default::default(),
        };
        let remove = Ask::Remove {
            item: kept.id.clone(),
        };
        for (ask, payload) in [
            (edit("Renamed"), &b"new words"[..]),
            (remove.clone(), &[][..]),
        ] {
            let err = library_round(&mut h, &mut g, &collab, ask, payload).unwrap_err();
            assert_eq!(err, OWNERS_EDIT);
        }
        assert_eq!(lib.list().unwrap(), std::slice::from_ref(&kept));
        assert_eq!(lib.bytes(&kept.id).unwrap().1, b"meeting notes");
        let owner = role(RoomRole::Owner);
        h.refresh(&owner).unwrap();
        h.admit("m1", &sous, &owner).1.unwrap();
        // Made an Owner: they label it and take that back. Labels aren't words, so it stays the
        // host's own.
        let labels = |l: &[&str]| Some(l.iter().map(|l| l.to_string()).collect::<Vec<_>>());
        let label = Ask::Edit {
            item: kept.id.clone(),
            title: None,
            words: false,
            labels: labels(&["Launch"]),
            expected: crate::library::EditVersion {
                labels: labels(&[]),
                ..Default::default()
            },
        };
        let (r, _) = library_round(&mut h, &mut g, &owner, label, &[]).unwrap();
        assert!(matches!(r, Reply::Changed { item } if item.labels == ["Launch"]));
        assert!(lib.list().unwrap()[0].host_added);
        let unlabel = Ask::Restore {
            item: kept.id.clone(),
            edit: Some(crate::library::UndoEdit {
                before: crate::library::EditVersion {
                    labels: labels(&[]),
                    ..Default::default()
                },
                expected: crate::library::EditVersion {
                    labels: labels(&["Launch"]),
                    ..Default::default()
                },
            }),
        };
        library_round(&mut h, &mut g, &owner, unlabel, &[]).unwrap();
        assert_eq!(lib.list().unwrap(), std::slice::from_ref(&kept));
        // They rename it and replace its words, remove it, and bring it back.
        let (r, _) = library_round(&mut h, &mut g, &owner, edit("Renamed"), b"new words").unwrap();
        let Reply::Changed { item: changed } = r else {
            panic!("{r:?}")
        };
        assert_eq!(changed.title, "Renamed");
        assert_eq!(lib.bytes(&kept.id).unwrap().1, b"new words");
        let undo = Ask::Restore {
            item: kept.id.clone(),
            edit: Some(crate::library::UndoEdit {
                before: crate::library::EditVersion {
                    file: kept.file.clone(),
                    ..Default::default()
                },
                expected: crate::library::EditVersion {
                    file: changed.file,
                    ..Default::default()
                },
            }),
        };
        library_round(&mut h, &mut g, &owner, undo, &[]).unwrap();
        assert_eq!(lib.bytes(&kept.id).unwrap().1, b"meeting notes");
        library_round(&mut h, &mut g, &owner, remove, &[]).unwrap();
        assert!(lib.list().unwrap().is_empty());
        let back = Ask::Restore {
            item: kept.id.clone(),
            edit: None,
        };
        library_round(&mut h, &mut g, &owner, back, &[]).unwrap();
        assert_eq!(lib.list().unwrap()[0].title, "Renamed");
        // Each change is logged under the guest's name.
        let log = std::fs::read_to_string(d.path().join("host/library/P/changes.jsonl")).unwrap();
        assert_eq!(log.lines().count(), 6);
        assert!(log.lines().all(|l| l.contains(r#""by":"Sam""#)), "{log}");
        // Made a Collaborator since: the host's record still says Owner, the relay doesn't, and
        // the relay's word as of now is what counts.
        let err = library_round(&mut h, &mut g, &collab, edit("Again"), b"x").unwrap_err();
        assert_eq!(err, OWNERS_EDIT);
        assert_eq!(lib.list().unwrap()[0].title, "Renamed");
        // A guest who knows they're a Collaborator isn't sent: their own Yoke says why.
        g.hello(true, None, Some(RoomRole::Collaborator));
        let err = g.queue_library(&edit("x"), b"").unwrap_err();
        assert_eq!(err, format!("{OWNERS_EDIT}."));
    }

    #[test]
    fn only_a_guest_who_is_an_owner_asks_for_the_hosts_memory() {
        use crate::library_room::{Ask, OWNERS_MEMORY};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        h.admit("m1", &FakeSous::default(), &role(RoomRole::Collaborator))
            .1
            .unwrap();
        for access in [RoomRole::Collaborator, RoomRole::Viewer] {
            g.hello(true, None, Some(access));
            for f in relayed(vec![h.presence()], HOST, &mut 0) {
                g.on_frame(f, Instant::now());
            }
            assert_eq!(
                g.queue_library(&Ask::Memory {}, &[]).unwrap_err(),
                format!("{OWNERS_MEMORY}."),
                "{access:?}"
            );
            assert!(!g.library_pending(), "{access:?}");
        }
        g.hello(true, None, Some(RoomRole::Owner));
        assert!(g.queue_library(&Ask::Memory {}, &[]).is_ok());
    }

    #[test]
    fn only_a_guest_who_is_an_owner_asks_for_the_agents_pictures() {
        use crate::library_room::{Ask, OWNERS_PICTURES};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        h.admit("m1", &FakeSous::default(), &role(RoomRole::Collaborator))
            .1
            .unwrap();
        let ask = Ask::Pictures {
            have: Default::default(),
        };
        for access in [RoomRole::Lead, RoomRole::Collaborator, RoomRole::Viewer] {
            g.hello(true, None, Some(access));
            for f in relayed(vec![h.presence()], HOST, &mut 0) {
                g.on_frame(f, Instant::now());
            }
            assert_eq!(
                g.queue_library(&ask, &[]).unwrap_err(),
                format!("{OWNERS_PICTURES}."),
                "{access:?}"
            );
            assert!(!g.library_pending(), "{access:?}");
        }
        g.hello(true, None, Some(RoomRole::Owner));
        assert!(g.queue_library(&ask, &[]).is_ok());
    }

    #[test]
    fn everyone_let_in_checks_in_but_only_an_owner_asks_who_did() {
        use crate::library_room::{Ask, OWNERS_CHECK_INS};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        h.admit("m1", &FakeSous::default(), &role(RoomRole::Collaborator))
            .1
            .unwrap();
        for access in [RoomRole::Lead, RoomRole::Collaborator, RoomRole::Viewer] {
            g.hello(true, None, Some(access));
            for f in relayed(vec![h.presence()], HOST, &mut 0) {
                g.on_frame(f, Instant::now());
            }
            assert_eq!(
                g.queue_library(&Ask::CheckIns {}, &[]).unwrap_err(),
                format!("{OWNERS_CHECK_INS}."),
                "{access:?}"
            );
            assert!(!g.library_pending(), "{access:?}");
            assert!(g.queue_library(&Ask::CheckIn {}, &[]).is_ok(), "{access:?}");
            g.library_out.clear();
        }
        g.hello(true, None, Some(RoomRole::Owner));
        assert!(g.queue_library(&Ask::CheckIns {}, &[]).is_ok());
    }

    #[test]
    fn a_guest_sees_the_hosts_library_and_adds_to_it_only_as_their_role_allows() {
        use crate::library::{Kind, Library, NewItem};
        use crate::library_room::{Ask, Reply};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        let viewer = role(RoomRole::Viewer);
        h.admit("m1", &sous, &viewer).1.unwrap();
        crate::store::keep_test_project(&d.path().join("host"), "P");
        let lib = Library::of(&d.path().join("host"), "P").unwrap();
        let kept = lib
            .add(
                NewItem {
                    kind: Some(Kind::Text),
                    text: Some("meeting notes".into()),
                    ..NewItem::default()
                },
                "DROdio",
                1,
            )
            .unwrap();
        g.hello(true, None, Some(RoomRole::Viewer));
        // The host's Yoke has to be online first.
        assert!(g.queue_library(&Ask::List {}, &[]).is_err());
        for f in relayed(vec![h.presence()], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        // A Viewer lists and opens items.
        let (r, _) = library_round(&mut h, &mut g, &viewer, Ask::List {}, &[]).unwrap();
        // A guest gets the item without whether it is still the host's own.
        let shared = crate::library::Item {
            host_added: false,
            titled: false,
            ..kept.clone()
        };
        assert!(kept.host_added);
        assert!(matches!(r, Reply::Items { items } if items == [shared]));
        let get = Ask::Get {
            item: kept.id.clone(),
        };
        let (r, bytes) = library_round(&mut h, &mut g, &viewer, get, &[]).unwrap();
        assert_eq!(
            (r, bytes),
            (
                Reply::Content {
                    mime: "text/plain".into()
                },
                b"meeting notes".to_vec()
            )
        );
        // A Viewer adds nothing: its own Yoke won't ask, and the host refuses one that does.
        let add = || Ask::Add {
            kind: Kind::Text,
            title: "Sam's".into(),
            mime: String::new(),
            url: None,
            card: None,
            follows: None,
        };
        assert!(library_round(&mut h, &mut g, &viewer, add(), b"x").is_err());
        g.j.access = RoomRole::Collaborator;
        let err = library_round(&mut h, &mut g, &viewer, add(), b"x").unwrap_err();
        assert_eq!(err, crate::room::VIEWER_ONLY);
        // The host's record says Collaborator (a role raised needs the host's Admit again), but
        // the relay says Viewer as of now: refused.
        h.refresh(&role(RoomRole::Collaborator)).unwrap();
        h.admit("m1", &sous, &role(RoomRole::Collaborator))
            .1
            .unwrap();
        let err = library_round(&mut h, &mut g, &viewer, add(), b"x").unwrap_err();
        assert_eq!(err, crate::room::VIEWER_ONLY);
        assert_eq!(lib.list().unwrap().len(), 1);
        // Made a Collaborator on the relay and let in again by the host: their add is kept
        // under their name.
        let collab = role(RoomRole::Collaborator);
        h.refresh(&collab).unwrap();
        h.admit("m1", &sous, &collab).1.unwrap();
        let (r, _) = library_round(&mut h, &mut g, &collab, add(), b"their notes").unwrap();
        let Reply::Added { item } = r else {
            panic!("{r:?}")
        };
        assert_eq!(
            (item.added_by.as_str(), item.title.as_str()),
            ("Sam", "Sam's")
        );
        assert_eq!(lib.bytes(&item.id).unwrap().1, b"their notes");
        // A Library that already holds 1 GB: a guest's add is refused until the host makes
        // room, and opening that item is more than this guest may move right now.
        let index = d.path().join("host/library/P/items.json");
        let mut v: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&index).unwrap()).unwrap();
        v["items"][0]["size"] = crate::library_room::GUEST_ADD_MAX_BYTES.into();
        std::fs::write(&index, serde_json::to_vec(&v).unwrap()).unwrap();
        let err = library_round(&mut h, &mut g, &collab, add(), b"more").unwrap_err();
        assert!(
            err.starts_with("The Library is full for invited people"),
            "{err}"
        );
        let get = || Ask::Get {
            item: v["items"][0]["id"].as_str().unwrap().into(),
        };
        // Each open of it costs a whole burst: two in a row can't both go, however the
        // budget stood before.
        let twice: Vec<_> = (0..2)
            .map(|_| library_round(&mut h, &mut g, &collab, get(), &[]).err())
            .collect();
        assert!(
            twice.contains(&Some(crate::library_room::TOO_MUCH.into())),
            "{twice:?}"
        );
        // Removed by the host: their asks go unanswered.
        h.room.revoked.push("m1".into());
        let req = g.queue_library(&Ask::List {}, &[]).unwrap();
        let parts: Vec<_> = g
            .outgoing(&HashSet::new())
            .into_iter()
            .map(|(_, f)| f)
            .collect();
        assert!(!parts.is_empty());
        for f in relayed(parts, "m1", &mut 0) {
            assert!(h.on_frame(f, &sous, &collab).is_empty());
        }
        assert!(g.library_answer(&req).is_none());
    }

    #[test]
    fn library_answers_for_other_requests_are_not_opened() {
        let d = tempfile::tempdir().unwrap();
        let (_h, mut g) = pair(d.path());
        g.library_waiting.insert("mine-one".into());
        let other_key = crate::seal::RoomKey::random();
        // Only our request reaches authentication; unrelated ciphertext stays unopened.
        for (id, opened) in [
            ("lib-other-0", false),
            ("lib-mine-one-extra-0", false),
            ("lib-mine-one-0", true),
        ] {
            let body = other_key.seal(Sender::Host, "presence", &g.j.room, id, b"{}");
            assert_eq!(g.on_library(&body, Instant::now()).is_err(), opened, "{id}");
        }
    }

    #[test]
    fn a_library_reply_names_the_asking_member() {
        use crate::library_room::{seal, Ask, Reply, KIND};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let viewer = role(RoomRole::Viewer);
        let sous = FakeSous::default();
        h.refresh(&viewer).unwrap();
        h.admit("m1", &sous, &viewer).1.unwrap();
        g.hello(true, None, Some(RoomRole::Viewer));
        for f in relayed(vec![h.presence()], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }

        let req = g.queue_library(&Ask::List {}, &[]).unwrap();
        let (_, ask) = g.outgoing(&HashSet::new()).pop().unwrap();
        let ask = relayed(vec![ask], "m1", &mut 0).pop().unwrap();
        let (_, plaintext) = g
            .key
            .open(Sender::Guest, KIND, &g.j.room, ask.body.as_deref().unwrap())
            .unwrap();
        let part: serde_json::Value = serde_json::from_slice(&plaintext).unwrap();
        assert_eq!(part["recipient"].as_str(), Some(g.j.member.as_str()));
        assert_eq!(part["private_reply"], true);
        let answers = h.on_frame(ask, &sous, &viewer);
        assert_eq!(answers.len(), 1);
        assert_eq!(answers[0].kind, crate::library_room::REPLY_KIND);
        assert_eq!(answers[0].to.as_deref(), Some(g.j.member.as_str()));
        let (_, plaintext) = g
            .key
            .open(
                Sender::Host,
                KIND,
                &g.j.room,
                answers[0].body.as_deref().unwrap(),
            )
            .unwrap();
        let part: serde_json::Value = serde_json::from_slice(&plaintext).unwrap();
        assert_eq!(part["recipient"].as_str(), Some(g.j.member.as_str()));

        g.j.member = "m2".into();
        for f in relayed(answers.clone(), HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert!(g.library_answer(&req).is_none());
        assert!(g.library_seen.is_none());

        g.j.member = "m1".into();
        let legacy = seal(
            &g.key,
            Sender::Host,
            &g.j.room,
            &req,
            &Reply::Items { items: vec![] },
            &[],
        )
        .unwrap();
        for f in relayed(legacy, HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert!(g.library_answer(&req).is_none());
        assert!(g.library_seen.is_none());

        for f in relayed(answers, HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert!(matches!(g.library_answer(&req), Some(Ok(_))));
    }

    #[test]
    fn a_guest_waits_for_an_updated_host_before_asking_for_the_library() {
        use crate::library_room::Ask;
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.hello(true, None, Some(RoomRole::Collaborator));
        let mut old_heartbeat = h.presence();
        old_heartbeat.body = Some(g.key.seal(
            Sender::Host,
            "presence",
            &g.j.room,
            HOST,
            br#"{"host":"online","libraryRecipient":true}"#,
        ));
        for f in relayed(vec![old_heartbeat], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert!(g.host_online(Instant::now()));
        // What the guest can do about it: ask the host, not puzzle over the host's setup.
        assert_eq!(
            g.queue_library(&Ask::List {}, &[]).unwrap_err(),
            "Ask the owner to update Yoke: their Library needs a newer version before you can use it."
        );
        assert!(!g.library_pending());

        for f in relayed(vec![h.presence()], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert!(g.queue_library(&Ask::List {}, &[]).is_ok());
    }

    #[test]
    fn a_relay_without_private_replies_cannot_apply_a_library_write() {
        use crate::library::{Kind, Library};
        use crate::library_room::Ask;
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let collaborator = role(RoomRole::Collaborator);
        let sous = FakeSous::default();
        h.refresh(&collaborator).unwrap();
        h.admit("m1", &sous, &collaborator).1.unwrap();
        g.hello(true, None, Some(RoomRole::Collaborator));
        for f in relayed(vec![h.presence()], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        let add = Ask::Add {
            kind: Kind::Text,
            title: "notes".into(),
            mime: String::new(),
            url: None,
            card: None,
            follows: None,
        };
        g.queue_library(&add, b"meeting notes").unwrap();
        let (_, ask) = g.outgoing(&HashSet::new()).pop().unwrap();

        let mut older_hello = host_hello(Some(0));
        older_hello.library_unicast = None;
        h.on_frame(older_hello, &sous, &collaborator);
        let ask = relayed(vec![ask], "m1", &mut 0).pop().unwrap();
        assert!(h.on_frame(ask, &sous, &collaborator).is_empty());
        assert!(Library::of(&d.path().join("host"), "P")
            .unwrap()
            .list()
            .unwrap()
            .is_empty());
    }

    #[test]
    fn a_library_wait_ends_when_the_socket_drops_and_strangers_answers_are_ignored() {
        use crate::library_room::{seal, Ask, Reply};
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.hello(true, None, Some(RoomRole::Owner));
        for f in relayed(vec![h.presence()], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        let req = g.queue_library(&Ask::List {}, &[]).unwrap();
        // An answer to someone else's ask, from the host: not kept.
        let other = seal(
            &g.key,
            Sender::Host,
            &g.j.room,
            "other",
            &Reply::Items { items: vec![] },
            &[],
        )
        .unwrap();
        for f in relayed(other, HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert!(g.library_answer("other").is_none());
        // One claiming to answer ours but sent by another guest: not the host's, so not read.
        let forged = seal(
            &g.key,
            Sender::Host,
            &g.j.room,
            &req,
            &Reply::Items { items: vec![] },
            &[],
        )
        .unwrap();
        for f in relayed(forged, "m2", &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert!(g.library_answer(&req).is_none());
        // The socket goes: the wait ends at once, and nothing queued is sent later.
        g.disconnected();
        assert_eq!(g.library_answer(&req), Some(Err(LIBRARY_OFFLINE.into())));
        assert!(!g.library_pending());
        assert!(g.outgoing(&HashSet::new()).is_empty());
    }

    #[test]
    fn a_big_library_add_goes_one_part_per_pass_after_chat_and_stop_ends_it() {
        use crate::library::Kind;
        use crate::library_room::Ask;
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.hello(true, None, Some(RoomRole::Collaborator));
        for f in relayed(vec![h.presence()], HOST, &mut 0) {
            g.on_frame(f, Instant::now());
        }
        // A few MB: several parts.
        let add = Ask::Add {
            kind: Kind::Text,
            title: "notes".into(),
            mime: String::new(),
            url: None,
            card: None,
            follows: None,
        };
        let req = g.queue_library(&add, &vec![b'x'; 3 * 1024 * 1024]).unwrap();
        let parts = g.library_out.len();
        assert!(parts > 3, "{parts} parts");
        // The first pass sends one part; a message sent during the add goes out in the next
        // pass, before the add's last part.
        let first = g.outgoing(&HashSet::new());
        assert_eq!(first.len(), 1);
        g.queue("While it uploads", None).unwrap();
        let second: Vec<String> = g
            .outgoing(&HashSet::new())
            .into_iter()
            .map(|(_, f)| f.kind)
            .collect();
        assert_eq!(second.first().map(String::as_str), Some("send"));
        assert_eq!(second.len(), 2, "the message, then one part");
        assert!(g.library_pending());
        // Still sending: its wait for an answer hasn't started.
        assert_eq!(g.library_state(&req), LibraryAsk::Sending);
        // A room that doesn't know the ask (opened again since) can't answer it.
        assert_eq!(g.library_state("another"), LibraryAsk::Unknown);
        // Even with every part handed out, the wait starts only once the last one is written.
        let mut last = None;
        while g.library_pending() {
            for (id, _) in g.outgoing(&HashSet::new()) {
                last = id.or(last);
            }
        }
        assert_eq!(g.library_state(&req), LibraryAsk::Sending);
        let last = last.expect("the last part is marked");
        g.library_part_sent(last.strip_prefix(LIBRARY_LAST).unwrap());
        assert!(matches!(g.library_state(&req), LibraryAsk::Sent(_)));
        // Queue it again to stop it midway. Stop shuts the connection down too, so a part being
        // written can't finish after it.
        let req = g.queue_library(&add, &vec![b'x'; 3 * 1024 * 1024]).unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        g.tcp = Some(std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap());
        let (mut peer, _) = listener.accept().unwrap();
        // Stop: nothing more of it leaves, and the wait ends at once.
        g.stop_library();
        let mut buf = [0u8; 1];
        assert_eq!(
            std::io::Read::read(&mut peer, &mut buf).unwrap(),
            0,
            "connection shut"
        );
        assert!(!g.library_pending());
        // Ended, not unknown: the window is told it stopped, not that the room went offline.
        assert_eq!(g.library_state(&req), LibraryAsk::Done);
        assert_eq!(g.library_answer(&req), Some(Err(LIBRARY_STOPPED.into())));
    }

    #[test]
    fn a_guests_send_to_agents_reaches_the_host_as_a_canvas_request() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        h.admit("m1", &sous, &sam()).1.unwrap();
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "b-1"}]);
        h.tick(&sous, true);
        g.queue_to(
            "Send the canvas on b-1 to agents",
            None,
            Some(crate::room::CanvasRef {
                bead: "b-1".into(),
                canvas: "c1".into(),
            }),
            Some("3141592653:42".into()),
            None,
            None,
            None,
        )
        .unwrap();
        let mut seq = 0;
        let out = relayed(
            g.unacked().into_iter().map(|(_, f)| f).collect(),
            "m1",
            &mut seq,
        );
        assert!(h.on_frame(out[0].clone(), &sous, &sam()).is_empty());
        let asks = h.take_canvas().asks;
        assert_eq!(
            (asks[0].bead.as_str(), asks[0].canvas.as_str()),
            ("b-1", "c1")
        );
        assert_eq!(asks[0].drew.as_deref(), Some("3141592653:42"));
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_guest_asking_an_agent_by_name_reaches_it_or_hears_the_host_needs_an_update() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        h.admit("m1", &sous, &sam()).1.unwrap();
        g.queue_for("@app make it blue", None, None, Some("app"), None)
            .unwrap();
        let mut seq = 0;
        let out = relayed(
            g.unacked().into_iter().map(|(_, f)| f).collect(),
            "m1",
            &mut seq,
        );
        let acks = h.on_frame(out[0].clone(), &sous, &sam());
        assert_eq!(sous.to_cook.borrow()[0].0, "app");
        assert!(sous.sent.borrow().is_empty(), "the Concierge got none");
        let now = Instant::now();
        for f in relayed(acks, HOST, &mut seq) {
            g.on_frame(f, now);
        }
        assert!(
            matches!(&g.j.outbox[0].ack, Some(Ack::Sent { message }) if *message == sous.ids.borrow()[0])
        );
        // A host that predates it refuses the field: the guest is told why, plainly.
        let old = Ack::Refused {
            error: format!("{NOT_A_MESSAGE}: unknown field `cook`"),
        };
        g.j.outbox[0].ack = None;
        let id = g.j.outbox[0].id.clone();
        let f = h.ack(&id, &old);
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, now);
        }
        assert_eq!(
            g.j.outbox[0].ack,
            Some(Ack::Refused {
                error: HOST_TOO_OLD_FOR_AGENTS.into()
            })
        );
    }

    #[test]
    fn a_guest_whose_message_is_declined_hears_the_owner_declined_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        // Not admitted yet, so the message waits for the owner.
        g.queue("make the button blue", None).unwrap();
        let id = g.j.outbox[0].id.clone();
        let mut seq = 0;
        let out = g.unacked().into_iter().map(|(_, f)| f).collect();
        for f in relayed(out, "m1", &mut seq) {
            h.on_frame(f, &sous, &sam());
        }
        let (out, done) = h.discard("m1", &id, &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(
            g.j.outbox[0].ack,
            Some(Ack::Refused {
                error: "the owner declined it".into()
            })
        );
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_guest_message_reaches_the_host_sealed_and_comes_back_in_the_thread() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        h.admit("m1", &sous, &sam()).1.unwrap();
        g.queue("make the button blue", Some("[Selected in Yoke]"))
            .unwrap();
        let mut seq = 0;
        let out = relayed(
            g.unacked().into_iter().map(|(_, f)| f).collect(),
            "m1",
            &mut seq,
        );
        assert!(!out[0].body.as_ref().unwrap().contains("blue"), "sealed");
        let acks = h.on_frame(out[0].clone(), &sous, &sam());
        assert_eq!(sous.sent.borrow()[0].0, "make the button blue");
        // The host's ack, then its broadcast of the thread.
        let now = Instant::now();
        for f in relayed(acks, HOST, &mut seq) {
            g.on_frame(f, now);
        }
        assert!(
            matches!(&g.j.outbox[0].ack, Some(Ack::Sent { message }) if *message == sous.ids.borrow()[0])
        );
        assert!(g.unacked().is_empty(), "acked: not sent again");
        let id = sous.ids.borrow()[0].clone();
        let reply = Event::Reply {
            id: id.clone(),
            at: 1,
            file: "T0.md".into(),
            seq: None,
            from: None,
            is_final: true,
            text: "Done.".into(),
        };
        let sent = Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: id.clone(),
            at: 0,
            text: "make the button blue".into(),
            to: "P".into(),
            label: "AD".into(),
            cook: None,
            context: None,
            author: crate::chat::Author::guest("m1", "Sam"),
        };
        // The host records an agent's interrupt and steer under its own project id, "P".
        let host = crate::chat::Author::default();
        let interrupted = Event::Interrupted {
            id: "I0".into(),
            at: 2,
            to: "P".into(),
            label: "Builder".into(),
            cook: "codex-1".into(),
            author: host.clone(),
        };
        let steered = Event::Steered {
            id: "S0".into(),
            at: 3,
            text: "go on".into(),
            to: "P".into(),
            label: "Builder".into(),
            cook: "codex-1".into(),
            entered: true,
            author: host,
        };
        *sous.events.borrow_mut() = vec![sent, reply, interrupted, steered];
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "b-1", "title": "Blue button"}]);
        let frames = relayed(h.tick(&sous, true), HOST, &mut seq);
        for f in frames.iter().chain(frames.iter()) {
            g.on_frame(f.clone(), now);
        }
        let thread = g.thread();
        assert_eq!(thread.len(), 4, "replayed events are deduped");
        // The guest's window knows the project by its room: every destination names the room.
        let to = |e: &Event| match e {
            Event::Sent { to, .. } | Event::Interrupted { to, .. } | Event::Steered { to, .. } => {
                Some(to.clone())
            }
            _ => None,
        };
        let tos: Vec<_> = thread.iter().filter_map(to).collect();
        assert_eq!(tos, [ROOM; 3]);
        assert!(
            g.j.outbox.is_empty(),
            "shown in the thread, so out of the outbox"
        );
        assert!(g.has_beads() && g.project().chief == "AD");
        assert!(g.host_online(now) == g.connected);
    }

    #[test]
    fn the_guest_names_the_concierge_as_the_host_does_not_by_the_thread_label() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let mut seq = 0;
        let now = Instant::now();
        // The host never named its Concierge, so its messages carry the project's name.
        g.j.events.insert(
            0,
            Event::Sent {
                ticket: None,
                group_id: None,
                unwatched: false,
                id: "T0".into(),
                at: 0,
                text: "hi".into(),
                to: "P".into(),
                label: "Yoke".into(),
                context: None,
                author: crate::chat::Author::guest("m1", "Sam"),
                cook: None,
            },
        );
        assert_eq!(
            g.project().chief,
            "Yoke",
            "an older host: the label is all there is"
        );
        // A later message no agent was given has no label.
        let mut to_people = said("T1", "@Bo hi");
        if let Event::Sent { label, .. } = &mut to_people {
            label.clear();
        }
        g.j.events.insert(1, to_people);
        assert_eq!(g.project().chief, "Yoke");
        for chief in ["", "AD"] {
            let snap = serde_json::json!({"kitchen_id": "k", "agents": [], "chief": chief});
            let f = h.snapshot("agents", &snap).unwrap();
            for f in relayed(vec![f], HOST, &mut seq) {
                g.on_frame(f, now);
            }
            assert_eq!(g.project().chief, chief);
        }
    }

    #[test]
    fn registry_is_sealed_to_one_room_and_does_not_fake_a_live_host() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let now = Instant::now();
        let value = serde_json::json!({"project_id":"P", "revision":1, "repositories":["team/private"], "storage":{"tasks":"linear","memories":"markdown","chat":"webdav"}});
        let mut f = h.snapshot("registry", &value).unwrap();
        assert!(!f.body.as_ref().unwrap().contains("private"));
        f.from = Some(HOST.into());
        g.j.admitted = false;
        g.on_frame(f.clone(), now);
        assert!(g.j.registry.is_none());
        g.j.admitted = true;
        g.on_frame(
            Frame {
                from: Some("other".into()),
                ..f.clone()
            },
            now,
        );
        assert!(g.j.registry.is_none());
        g.on_frame(f, now);
        // Older hosts have no environment. The receiver must default only that field.
        let mut expected = value;
        expected["storage"]["environment"] = serde_json::json!("local");
        assert_eq!(serde_json::json!(g.view(now).registry), expected);
        assert!(g.host_seen.is_none());
        assert_eq!(g.j.last_seq, 0);
        g.j.removed = true;
        assert!(g.view(now).registry.is_none());
    }

    #[test]
    fn the_hosts_messages_go_by_the_name_they_share_now() {
        use crate::chat::Author;
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sent = |author: Author| Event::Sent {
            ticket: None,
            group_id: None,
            unwatched: false,
            id: "T0".into(),
            at: 0,
            text: "hi".into(),
            to: "P".into(),
            label: "Yoke".into(),
            context: None,
            author,
            cook: None,
        };
        // As the host's app recorded it: under the name of the Mac's account.
        let mac = Author {
            name: "Dan Rodio".into(),
            ..Author::default()
        };
        let steered = Event::Steered {
            id: "T2".into(),
            at: 2,
            text: "use v2".into(),
            to: "P".into(),
            label: "eng1".into(),
            cook: "eng1".into(),
            entered: true,
            author: mac.clone(),
        };
        let said = [sent(mac), sent(Author::guest("m2", "Kim")), steered];
        g.j.events = (0..).zip(said).collect();
        let names = |g: &GuestRoom| -> Vec<String> {
            let name = |e: Event| match e {
                Event::Sent { author, .. } | Event::Steered { author, .. } => author.name,
                other => panic!("{other:?}"),
            };
            g.thread().into_iter().map(name).collect()
        };
        let older = ["Dan Rodio", "Kim", "Dan Rodio"];
        assert_eq!(names(&g), older, "a host whose Yoke shares no name");
        assert_eq!(g.view(Instant::now()).host, None);
        let mut seq = 0;
        let at = "https://img.clerk.com/dan";
        for (shared, shown) in [
            (serde_json::json!({"name": "DROdio", "photo": at}), "DROdio"),
            (serde_json::json!({"name": "Dan", "photo": null}), "Dan"),
            (serde_json::json!({"name": "[Dan]\u{202e}\n"}), "Dan"),
            (serde_json::json!({"name": " ", "photo": at}), ""),
            (serde_json::json!({"name": 7}), ""),
        ] {
            let snap = serde_json::json!({"kitchen_id": "k", "agents": [], "host": shared});
            let f = h.snapshot("agents", &snap).unwrap();
            for f in relayed(vec![f], HOST, &mut seq) {
                g.on_frame(f, Instant::now());
            }
            let host = g.view(Instant::now()).host;
            if shown.is_empty() {
                assert_eq!((names(&g), host), (older.map(String::from).to_vec(), None));
                continue;
            }
            assert_eq!(names(&g), [shown, "Kim", shown]);
            let host = host.unwrap();
            assert_eq!(host.name, shown);
            assert_eq!(host.photo.as_deref(), shared["photo"].as_str());
        }
    }

    #[test]
    fn the_outbox_survives_a_quit_and_resends_until_acked() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        g.queue("typed while offline", None).unwrap();
        drop(g);
        let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
        let first = g.unacked();
        assert_eq!(first.len(), 1);
        // Sent twice (two connections): the host tickets it once, after Admit.
        let mut seq = 0;
        let twice = relayed(
            vec![first[0].1.clone(), g.unacked()[0].1.clone()],
            "m1",
            &mut seq,
        );
        let mut acks = h.on_frame(twice[0].clone(), &sous, &sam());
        acks.extend(h.on_frame(twice[1].clone(), &sous, &sam()));
        let now = Instant::now();
        for f in relayed(acks, HOST, &mut seq) {
            g.on_frame(f, now);
        }
        assert_eq!(g.j.outbox[0].ack, Some(Ack::Waiting));
        assert!(g.unacked().is_empty(), "the host has it");
        let (frames, r) = h.admit("m1", &sous, &sam());
        r.unwrap();
        for f in relayed(frames, HOST, &mut seq) {
            g.on_frame(f, now);
        }
        assert_eq!(sous.sent.borrow().len(), 1);
        assert!(matches!(g.j.outbox[0].ack, Some(Ack::Sent { .. })));
    }

    #[test]
    fn a_message_from_a_sender_the_host_hasnt_listed_waits_for_admit_and_isnt_resent() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        g.queue("hi before the host has me listed", None).unwrap();
        let mut seq = 0;
        let send = relayed(vec![g.unacked()[0].1.clone()], "m1", &mut seq).remove(0);
        // The host can't read its member list: the message is held, not refused.
        let acks = h.on_frame(
            send.clone(),
            &sous,
            &crate::room::tests::FakeMembers(Vec::new()),
        );
        for f in relayed(acks, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(g.j.outbox[0].ack, Some(Ack::Waiting));
        assert!(g.unacked().is_empty(), "the host has it: not sent again");
        assert!(sous.sent.borrow().is_empty());
        // Admit sends it on, once.
        let (frames, r) = h.admit("m1", &sous, &sam());
        r.unwrap();
        for f in relayed(frames, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert!(matches!(g.j.outbox[0].ack, Some(Ack::Sent { .. })));
        assert_eq!(sous.sent.borrow().len(), 1);
    }

    /// A host room, connected, and a guest joined to it by a single-use invite, which has no key.
    fn keyless_pair(d: &Path) -> (HostRoom, GuestRoom) {
        let mut h = host_room(&d.join("host"));
        h.on_frame(host_hello(Some(0)), &FakeSous::default(), &sam());
        h.room.room = ROOM.into();
        h.room.relay = "https://relay.test".into();
        let link = h.keyless_invite("inv-id", "inv-secret");
        assert!(!link.contains("k="), "{link}");
        let g = join_first(
            &d.join("guest"),
            &link,
            "Sam",
            "https://relay.test",
            &FakeRelay,
            &tokens(),
        )
        .unwrap();
        (h, g)
    }

    #[test]
    fn a_keyless_guest_gets_the_room_key_when_admitted_and_reads_what_came_before_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = keyless_pair(d.path());
        let sous = FakeSous::default();
        let now = Instant::now();
        g.hello(false, Some(HOST), None);
        g.queue("hi", None).unwrap();
        assert!(g.j.key.is_empty());
        // Without the key only the ask goes, and once per connection; the message waits.
        let out = g.outgoing(&HashSet::new());
        assert_eq!(out.len(), 1, "only the ask");
        assert!(g
            .outgoing(&HashSet::from([KEY_ASK_ID.to_string()]))
            .is_empty());
        let mut seq = 0;
        let ask = relayed(vec![out[0].1.clone()], "m1", &mut seq);
        assert!(
            h.on_frame(ask[0].clone(), &sous, &sam()).is_empty(),
            "nothing before Admit"
        );
        // The relay replays what the room said before the host's key frame reaches the guest.
        let said = relayed(
            h.broadcast(&[Event::Reply {
                id: "x".into(),
                at: 0,
                file: "f".into(),
                seq: None,
                from: None,
                is_final: true,
                text: "before".into(),
            }]),
            HOST,
            &mut seq,
        );
        g.hello(true, Some(HOST), Some(RoomRole::Owner));
        // Replayed on every reconnect while waiting: none of it is read or counted as read.
        for _ in 0..2 {
            for f in said.clone() {
                g.on_frame(f, now);
            }
        }
        assert!(g.thread().is_empty() && g.j.last_seq == 0, "not lost");
        // In, as far as the relay knows; but the key comes only when the host presses Admit.
        let v = g.view(now);
        assert!(!v.admitted && v.problem.is_none(), "{:?}", v.problem);
        assert_eq!(
            g.ask(OwnerAsk::Invite {
                role: RoomRole::Viewer
            })
            .unwrap_err(),
            "Wait for the owner to let you in first."
        );
        assert_eq!(
            g.queue_library(&crate::library_room::Ask::List {}, &[])
                .unwrap_err(),
            "Wait for the owner to let you in first."
        );
        let pointer = crate::canvas_room::Cursor {
            doc: None,
            x: 0.0,
            y: 0.0,
            sel: Vec::new(),
        };
        g.queue_cursor(&pointer).unwrap();
        assert!(g.take_canvas_out().is_empty(), "nothing to seal it with");
        let (frames, r) = h.admit("m1", &sous, &sam());
        r.unwrap();
        let frames = relayed(frames, HOST, &mut seq);
        assert!(crate::keywrap::is_keywrap(
            frames[0].body.as_deref().unwrap()
        ));
        for f in frames.clone() {
            g.on_frame(f, now);
        }
        assert_eq!(g.j.key, h.room.key);
        assert!(g.view(now).admitted);
        // The socket reconnects, once, and the relay replays from where the guest was.
        assert!(g.take_rejoin() && !g.take_rejoin());
        g.rejoin = true;
        g.disconnected();
        assert!(
            !g.take_rejoin(),
            "a socket that dropped meanwhile needs no second reconnect"
        );
        assert_eq!(g.j.last_seq, 0);
        for f in said.into_iter().chain(frames) {
            g.on_frame(f, now);
        }
        assert_eq!(g.thread().len(), 1, "what came before the key is read");
        assert_eq!(g.j.last_seq, seq);
        // The key is kept, and the message that waited now goes, sealed with it.
        let again = load_first(&d.path().join("guest")).unwrap().unwrap();
        assert_eq!(again.j.key, h.room.key);
        assert!(again.key_ask.is_none());
        let out = g.outgoing(&HashSet::new());
        let send = relayed(vec![out[0].1.clone()], "m1", &mut seq).remove(0);
        h.on_frame(send, &sous, &sam());
        assert_eq!(sous.sent.borrow()[0].0, "hi");
    }

    #[test]
    fn the_host_wraps_the_key_only_to_an_ask_its_invite_token_made() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, g) = keyless_pair(d.path());
        let sous = FakeSous::default();
        let token = g.j.key_token.clone().unwrap();
        let mut seq = 0;
        let ask = |s: &crate::keywrap::GuestSecret, token: &str, seq: &mut u64| {
            let f = Frame {
                v: 1,
                kind: "send".into(),
                body: s.ask_body(token, ROOM, "m1"),
                ..Frame::default()
            };
            relayed(vec![f], "m1", seq).remove(0)
        };
        // The relay, which never saw the token, asks with its own key first: not pinned.
        let relay = crate::keywrap::GuestSecret::random();
        let forged = crate::keywrap::new_token();
        h.on_frame(ask(&relay, &forged, &mut seq), &sous, &sam());
        let first = g.key_ask.as_ref().unwrap();
        h.on_frame(ask(first, &token, &mut seq), &sous, &sam());
        // A forged ask after the real one doesn't displace it.
        h.on_frame(ask(&relay, &forged, &mut seq), &sous, &sam());
        // The token is used up: a second key with it, before Admit, doesn't replace the first.
        let other = crate::keywrap::GuestSecret::random();
        h.on_frame(ask(&other, &token, &mut seq), &sous, &sam());
        let (frames, r) = h.admit("m1", &sous, &sam());
        r.unwrap();
        let body = frames[0].body.clone().unwrap();
        assert!(crate::keywrap::unwrap(first, &token, &body, ROOM, "m1").is_some());
        assert!(crate::keywrap::unwrap(&other, &token, &body, ROOM, "m1").is_none());
        assert!(crate::keywrap::unwrap(&relay, &forged, &body, ROOM, "m1").is_none());
        // After Admit: the pinned key gets it again (a guest that was offline), any other nothing.
        assert!(h
            .on_frame(ask(&other, &token, &mut seq), &sous, &sam())
            .is_empty());
        let again = h.on_frame(ask(first, &token, &mut seq), &sous, &sam());
        let again = again[0].body.as_deref().unwrap();
        assert!(crate::keywrap::unwrap(first, &token, again, ROOM, "m1").is_some());
        // Admitted before the ask came: one that proves a token puts them back to waiting, and
        // the key goes at the next Admit; one that proves none changes nothing.
        let (mut h2, _) = pair(&d.path().join("p2"));
        let t2 = crate::room::tests::link_token(&mut h2);
        h2.admit("m1", &sous, &sam()).1.unwrap();
        assert!(h2
            .on_frame(ask(&other, &forged, &mut seq), &sous, &sam())
            .is_empty());
        assert!(h2.room.members[0].admitted);
        assert!(h2
            .on_frame(ask(&other, &t2, &mut seq), &sous, &sam())
            .is_empty());
        assert!(!h2.room.members[0].admitted);
        let (late, r) = h2.admit("m1", &sous, &sam());
        r.unwrap();
        let late = late[0].body.as_deref().unwrap();
        assert!(crate::keywrap::unwrap(&other, &t2, late, ROOM, "m1").is_some());
        // Closing the room forgets the tokens of the invites it withdrew.
        let (mut h3, _) = keyless_pair(&d.path().join("p3"));
        h3.shut(&sam(), true).unwrap();
        assert!(crate::room::tests::link_token_count(&h3) == 0);
    }

    #[test]
    fn a_guest_waiting_for_the_key_still_waits_after_a_restart_and_then_reads_the_room() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, g) = keyless_pair(d.path());
        let sous = FakeSous::default();
        let now = Instant::now();
        drop(g);
        let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
        assert!(g.j.key.is_empty() && g.key_ask.is_some());
        g.hello(true, Some(HOST), None);
        let mut seq = 0;
        let out = g.outgoing(&HashSet::new());
        // Admitted first, asked after: the host is asked again, and the key goes at that Admit.
        h.admit("m1", &sous, &sam()).1.unwrap();
        assert!(h
            .on_frame(
                relayed(vec![out[0].1.clone()], "m1", &mut seq).remove(0),
                &sous,
                &sam(),
            )
            .is_empty());
        let (back, r) = h.admit("m1", &sous, &sam());
        r.unwrap();
        for f in relayed(back, HOST, &mut seq) {
            g.on_frame(f, now);
        }
        assert_eq!(g.j.key, h.room.key);
        let saved = std::fs::read_to_string(d.path().join("guest").join(FILE)).unwrap();
        assert!(
            !saved.contains("key_ask") && !saved.contains("key_token"),
            "forgotten once used"
        );
        // Removing the member forgets its pinned ask.
        h.revoke("m1", &sam()).unwrap();
        assert!(h
            .on_frame(
                relayed(vec![out[0].1.clone()], "m1", &mut seq).remove(0),
                &sous,
                &sam()
            )
            .is_empty());
    }

    #[test]
    fn a_guest_with_the_key_passes_over_key_frames_and_others_cant_open_them() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = keyless_pair(d.path());
        let (_, mut other) = pair(&d.path().join("other"));
        let sous = FakeSous::default();
        let now = Instant::now();
        let mut seq = 0;
        let out = g.outgoing(&HashSet::new());
        h.on_frame(
            relayed(vec![out[0].1.clone()], "m1", &mut seq).remove(0),
            &sous,
            &sam(),
        );
        let (frames, _) = h.admit("m1", &sous, &sam());
        let frames = relayed(frames, HOST, &mut seq);
        // A guest that already holds the key, and one whose key ask was another: no problem shown.
        other.hello(true, Some(HOST), None);
        other.on_frame(frames[0].clone(), now);
        assert!(other.view(now).problem.is_none());
        assert_eq!(other.j.last_seq, frames[0].seq.unwrap());
        let mut stranger = keyless_pair(&d.path().join("stranger")).1;
        stranger.hello(true, Some(HOST), None);
        stranger.on_frame(frames[0].clone(), now);
        assert!(stranger.j.key.is_empty() && stranger.key_ask.is_some());
        // Not from the host: not read, even when it is a key frame.
        g.hello(true, Some(HOST), None);
        let mut forged = frames[0].clone();
        forged.from = Some("m2".into());
        g.on_frame(forged, now);
        assert!(g.j.key.is_empty());
        g.on_frame(frames[0].clone(), now);
        assert_eq!(g.j.key, h.room.key);
    }

    #[test]
    fn a_wrong_key_fails_closed_and_strangers_frames_are_ignored() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let mut seq = 0;
        let now = Instant::now();
        // A frame claiming to be from another guest is not read, however it is sealed.
        let p = relayed(vec![h.presence()], "m2", &mut seq);
        g.on_frame(p[0].clone(), now);
        assert!(g.host_seen.is_none());
        g.connected = true;
        g.on_frame(relayed(vec![h.presence()], HOST, &mut seq)[0].clone(), now);
        assert!(
            g.host_online(now) && !g.host_online(now + HOST_GONE_AFTER),
            "host offline once presence stops"
        );
        h.room.key = RoomKey::random().encode();
        let mut other = HostRoom::new(&d.path().join("other"), h.room.clone()).unwrap();
        let frames = relayed(
            other.broadcast(&[Event::Reply {
                id: "x".into(),
                at: 0,
                file: "f".into(),
                seq: None,
                from: None,
                is_final: true,
                text: "secret".into(),
            }]),
            HOST,
            &mut seq,
        );
        g.on_frame(frames[0].clone(), now);
        assert!(g.thread().is_empty());
        assert!(g.view(now).problem.unwrap().contains("can't be opened"));
        let saved = std::fs::read_to_string(d.path().join("guest").join(FILE)).unwrap();
        assert!(!saved.contains("secret"));
    }

    /// A sous for a host running on its own thread: every ticket is answered at once.
    #[derive(Default)]
    struct EchoSous(Mutex<Vec<Event>>);

    impl crate::room::Sous for EchoSous {
        fn send(
            &self,
            text: &str,
            _: Option<&str>,
            author: &crate::chat::Author,
            message: Option<String>,
        ) -> Result<Event, crate::room::Undelivered> {
            let mut t = self.0.lock().unwrap();
            let id = message.unwrap_or_else(|| format!("T{}", t.len()));
            let e = Event::Sent {
                ticket: None,
                group_id: None,
                unwatched: false,
                id: id.clone(),
                at: now_ms(),
                text: text.into(),
                to: "P".into(),
                label: "AD".into(),
                cook: None,
                context: None,
                author: author.clone(),
            };
            t.push(e.clone());
            t.push(Event::Reply {
                id: id.clone(),
                at: now_ms(),
                file: format!("{id}.md"),
                seq: None,
                from: None,
                is_final: true,
                text: format!("pong: {text}"),
            });
            Ok(e)
        }
        fn thread(&self) -> Result<Vec<Event>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn beads(&self) -> Result<serde_json::Value, String> {
            Ok(serde_json::json!([{"id": "b-1", "title": "Blue button", "status": "open"}]))
        }
        fn agents(
            &self,
            _: &std::collections::BTreeSet<String>,
        ) -> Result<serde_json::Value, String> {
            Ok(
                serde_json::json!({"kitchen_id": "k", "agents": [{"name": "sous", "role": "sous", "state": "idle", "active": null}]}),
            )
        }
    }

    fn wait_for(what: &str, secs: u64, mut ok: impl FnMut() -> bool) {
        let until = Instant::now() + Duration::from_secs(secs);
        while !ok() {
            assert!(Instant::now() < until, "timed out waiting for {what}");
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    /// A room a live-relay test made on a real relay. Dropping it deletes the room, whether the
    /// test passed or panicked, and checks the host no longer owns it. A cleanup that fails
    /// fails a passing test; after a panic it only says so, keeping the test's own failure.
    struct LiveRoom {
        base: String,
        token: crate::relay::Token,
        id: String,
    }

    impl Drop for LiveRoom {
        fn drop(&mut self) {
            let left = crate::relay::delete_room(&self.base, &self.token, &self.id)
                .and_then(|()| crate::relay::owned_rooms(&self.base, &self.token))
                .map(|o| o.rooms.iter().any(|r| r.room == self.id));
            let problem = match left {
                Ok(false) => {
                    eprintln!(
                        "yoke: deleted the test room {}; the host no longer owns it",
                        self.id
                    );
                    return;
                }
                Ok(true) => format!(
                    "the test room {} is still the host's after deleting it",
                    self.id
                ),
                Err(e) => format!("couldn't delete the test room {}: {e}", self.id),
            };
            if std::thread::panicking() {
                eprintln!("yoke: {problem}");
            } else {
                panic!("{problem}");
            }
        }
    }

    /// The real host and guest connections through a running relay, signed in as two people
    /// (the guest needn't be in the host's organization: the room is shared as the app shares
    /// a project), e.g.
    /// `YOKE_TEST_RELAY=http://127.0.0.1:8787 [YOKE_TEST_ORG=org_…] YOKE_TEST_HOST_TOKEN=… \
    ///  YOKE_TEST_GUEST_TOKEN=… cargo test -- --ignored through_a_live_relay`
    /// with `npx wrangler dev` in the relay's folder (`relay/scripts/fake-clerk.mjs`
    /// stands in for Clerk there).
    #[test]
    #[ignore]
    fn through_a_live_relay() {
        use crate::relay::{self, Api, Token};
        let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k} is not set"));
        let base = var("YOKE_TEST_RELAY");
        let fixed = |t: String| -> Token { Arc::new(move |_| Ok(t.clone())) };
        let (host_token, guest_token) = (
            fixed(var("YOKE_TEST_HOST_TOKEN")),
            fixed(var("YOKE_TEST_GUEST_TOKEN")),
        );
        // Optional: without it (or when the host isn't in it) the room goes under the host's own.
        let asked = std::env::var("YOKE_TEST_ORG").ok();
        assert!(
            relay::answers(&base),
            "the relay's health check names a protocol we speak"
        );
        let d = tempfile::tempdir().unwrap();
        let (room_id, org) = relay::share_project(&base, &host_token, asked.as_deref()).unwrap();
        let _cleanup = LiveRoom {
            base: base.clone(),
            token: host_token.clone(),
            id: room_id.clone(),
        };
        let room = crate::room::new_room("P", &base, &room_id, &org, 0);
        let api = Api::with_token(&room, host_token.clone());
        let (_, secret) = api.invite(crate::room::RoomRole::default()).unwrap();
        let link = secret_link(&room, &secret);
        let host = Arc::new(Mutex::new(
            HostRoom::new(&d.path().join("host"), room).unwrap(),
        ));
        let sous = Arc::new(EchoSous::default());
        let start_host = |stop: Arc<AtomicBool>| {
            let (h, s, url, token) = (
                Arc::clone(&host),
                Arc::clone(&sous),
                relay::socket_url(&host.lock().unwrap().room),
                host_token.clone(),
            );
            let online = Arc::new(AtomicBool::new(false));
            let (tx, rx) = std::sync::mpsc::channel();
            let t = std::thread::spawn(move || {
                let api = Api::with_token(&h.lock().unwrap().room, token.clone());
                relay::run(
                    &h,
                    s.as_ref(),
                    Some(s.as_ref()),
                    &api,
                    &token,
                    &url,
                    &rx,
                    &stop,
                    &online,
                    &|| {},
                );
            });
            (t, tx)
        };
        let guest_bearer = guest_token("").unwrap();
        // The guest joins and types before anyone is connected.
        let mut g = join_first(
            &d.path().join("guest"),
            &link,
            "Sam",
            &base,
            &RelayRedeem,
            &guest_token,
        )
        .unwrap();
        g.queue("first, typed before connecting", None).unwrap();
        let member = g.j.member.clone();
        let guest = Arc::new(Mutex::new(g));
        let gstop = Arc::new(AtomicBool::new(false));
        let url = format!("{}/api/rooms/{room_id}/ws", base.replace("http", "ws"));
        let start_guest = |guest: &Arc<Mutex<GuestRoom>>, stop: &Arc<AtomicBool>| {
            let (g, s) = (Arc::clone(guest), Arc::clone(stop));
            let (url, token) = (url.clone(), guest_token.clone());
            std::thread::spawn(move || run(&g, &token, &url, &s, &|| {}))
        };
        let gt = start_guest(&guest, &gstop);
        let hstop = Arc::new(AtomicBool::new(false));
        let (ht, tx) = start_host(Arc::clone(&hstop));
        let ack = |n: usize| {
            guest
                .lock()
                .unwrap()
                .j
                .outbox
                .get(n)
                .and_then(|p| p.ack.clone())
        };
        // Before Admit the relay shows a guest nothing, not even the host's ack.
        wait_for("the host holding it for Admit", 20, || {
            !host.lock().unwrap().room.held.is_empty()
        });
        assert!(ack(0).is_none() && !guest.lock().unwrap().j.admitted);
        let (frames, r) = host.lock().unwrap().admit(&member, sous.as_ref(), &api);
        r.unwrap();
        frames.into_iter().for_each(|f| tx.send(f).unwrap());
        wait_for("the reply in the guest's thread", 30, || {
            guest
                .lock()
                .unwrap()
                .thread()
                .iter()
                .any(|e| matches!(e, Event::Reply { text, .. } if text.contains("typed before")))
        });
        wait_for("snapshots", 30, || {
            guest.lock().unwrap().has_beads() && guest.lock().unwrap().agents().is_some()
        });
        assert!(guest.lock().unwrap().j.outbox.is_empty());
        assert!(guest.lock().unwrap().host_online(Instant::now()));
        // The host quits: the guest says so, and keeps what it types.
        hstop.store(true, Ordering::Relaxed);
        ht.join().unwrap();
        wait_for("Host offline", 90, || {
            !guest.lock().unwrap().host_online(Instant::now())
        });
        guest
            .lock()
            .unwrap()
            .queue("second, typed while the host was away", None)
            .unwrap();
        std::thread::sleep(Duration::from_secs(2));
        let hstop = Arc::new(AtomicBool::new(false));
        let (ht, tx) = start_host(Arc::clone(&hstop));
        wait_for("delivery after the host is back", 40, || {
            guest.lock().unwrap().thread().iter().any(|e| matches!(e, Event::Reply { text, .. } if text.contains("while the host was away")))
        });
        let sent = sous
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|e| matches!(e, Event::Sent { .. }))
            .count();
        assert_eq!(sent, 2, "each message ticketed once");
        // The host makes them a Viewer: the guest's app learns it from the relay at once and
        // takes nothing more to send, and the host lists them as one. That the relay and the host
        // refuse a Viewer's frame anyway is tested offline (relay tests; room.rs a_viewer_may_read_canvases_but_not_change_them_or_send_messages).
        let (_, viewer) = api.invite(crate::room::RoomRole::Viewer).unwrap();
        let again = parse_link(&secret_link(&host.lock().unwrap().room, &viewer), "").unwrap();
        RelayRedeem
            .redeem(&again, "Sam", &guest_bearer, false)
            .unwrap();
        wait_for("the guest told it is a Viewer", 30, || {
            guest.lock().unwrap().j.access == crate::room::RoomRole::Viewer
        });
        assert_eq!(
            guest.lock().unwrap().queue("as a Viewer", None),
            Err("Viewers can only look.".into())
        );
        wait_for("the host listing a Viewer", 30, || {
            host.lock()
                .unwrap()
                .room
                .members
                .iter()
                .any(|m| m.id == member && m.role == crate::room::RoomRole::Viewer)
        });
        // They leave, and join again by a Viewer's key-less link. The relay takes a Viewer's ask for
        // the key, and the host, who had let them in, hands it over only at the next Admit.
        gstop.store(true, Ordering::Relaxed);
        gt.join().unwrap();
        let (id, secret) = api.invite(crate::room::RoomRole::Viewer).unwrap();
        let link = host.lock().unwrap().keyless_invite(&id, &secret);
        let guest = Arc::new(Mutex::new(
            join_first(
                &d.path().join("again"),
                &link,
                "Sam",
                &base,
                &RelayRedeem,
                &guest_token,
            )
            .unwrap(),
        ));
        let gstop = Arc::new(AtomicBool::new(false));
        let gt = start_guest(&guest, &gstop);
        wait_for("the Viewer's ask for the key", 30, || {
            let h = host.lock().unwrap();
            h.room.members.iter().any(|m| m.id == member && !m.admitted)
        });
        assert!(guest.lock().unwrap().j.key.is_empty());
        let (frames, r) = host.lock().unwrap().admit(&member, sous.as_ref(), &api);
        r.unwrap();
        frames.into_iter().for_each(|f| tx.send(f).unwrap());
        wait_for("the project, opened with the key", 30, || {
            guest.lock().unwrap().has_beads()
        });
        let key = host.lock().unwrap().room.key.clone();
        assert_eq!(guest.lock().unwrap().j.key, key);
        hstop.store(true, Ordering::Relaxed);
        gstop.store(true, Ordering::Relaxed);
        ht.join().unwrap();
        gt.join().unwrap();
    }

    /// A guest the host removes, through a running relay with two real sign-ins: the relay closes
    /// them with 4003 and their Yoke takes it as the host's removal (the window then leaves on its
    /// own); the same reusable link lets them back in without the host's Admit; and Leave stops
    /// them, forgets the room on their Mac and is accepted by the relay. Run it as `through_a_live_relay` is, e.g.
    /// `YOKE_TEST_RELAY=… YOKE_TEST_HOST_TOKEN=… YOKE_TEST_GUEST_TOKEN=… \
    ///  cargo test -- --ignored --nocapture removed_rejoins_and_leaves_through_a_live_relay`
    #[test]
    #[ignore]
    fn removed_rejoins_and_leaves_through_a_live_relay() {
        use crate::relay::{self, Api, Token};
        use crate::room::Members;
        let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k} is not set"));
        let base = var("YOKE_TEST_RELAY");
        let fixed = |t: String| -> Token { Arc::new(move |_| Ok(t.clone())) };
        let (host_token, guest_token) = (
            fixed(var("YOKE_TEST_HOST_TOKEN")),
            fixed(var("YOKE_TEST_GUEST_TOKEN")),
        );
        assert!(relay::answers(&base), "the relay answers");
        let d = tempfile::tempdir().unwrap();
        let (room_id, org) = relay::share_project(&base, &host_token, None).unwrap();
        let _cleanup = LiveRoom {
            base: base.clone(),
            token: host_token.clone(),
            id: room_id.clone(),
        };
        let room = crate::room::new_room("P", &base, &room_id, &org, 0);
        let api = Api::with_token(&room, host_token.clone());
        let host = Arc::new(Mutex::new(
            HostRoom::new(&d.path().join("host"), room).unwrap(),
        ));
        // The host's reusable link, as Share makes it.
        let (view, _) = host
            .lock()
            .unwrap()
            .link(RoomRole::default(), &api)
            .unwrap();
        let link = view.url.clone();
        let sous = Arc::new(EchoSous::default());
        let hstop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = std::sync::mpsc::channel();
        let ht = {
            let (h, s, url, token, stop) = (
                Arc::clone(&host),
                Arc::clone(&sous),
                relay::socket_url(&host.lock().unwrap().room),
                host_token.clone(),
                Arc::clone(&hstop),
            );
            std::thread::spawn(move || {
                let api = Api::with_token(&h.lock().unwrap().room, token.clone());
                let online = Arc::new(AtomicBool::new(false));
                relay::run(
                    &h,
                    s.as_ref(),
                    Some(s.as_ref()),
                    &api,
                    &token,
                    &url,
                    &rx,
                    &stop,
                    &online,
                    &|| {},
                );
            })
        };
        let gdir = d.path().join("guest");
        let url = format!("{}/api/rooms/{room_id}/ws", base.replace("http", "ws"));
        let start_guest = |guest: &Arc<Mutex<GuestRoom>>, stop: &Arc<AtomicBool>| {
            let (g, s) = (Arc::clone(guest), Arc::clone(stop));
            let (url, token) = (url.clone(), guest_token.clone());
            std::thread::spawn(move || run(&g, &token, &url, &s, &|| {}))
        };
        let join = || {
            Arc::new(Mutex::new(
                join_first(&gdir, &link, "Sam", &base, &RelayRedeem, &guest_token).unwrap(),
            ))
        };
        let in_room = |guest: &Arc<Mutex<GuestRoom>>| {
            let g = guest.lock().unwrap();
            g.j.admitted && !g.j.key.is_empty() && g.has_beads()
        };
        let say = |step: &str, what: String| eprintln!("yoke: {step}: {what}");

        // 1. The guest joins by the secret link and is admitted.
        let guest = join();
        let member = guest.lock().unwrap().j.member.clone();
        let gstop = Arc::new(AtomicBool::new(false));
        let gt = start_guest(&guest, &gstop);
        wait_for("the host listing the guest", 30, || {
            host.lock()
                .unwrap()
                .room
                .members
                .iter()
                .any(|m| m.id == member)
        });
        let pressed = !host
            .lock()
            .unwrap()
            .room
            .members
            .iter()
            .any(|m| m.id == member && m.admitted);
        if pressed {
            let (frames, r) = host.lock().unwrap().admit(&member, sous.as_ref(), &api);
            r.unwrap();
            frames.into_iter().for_each(|f| tx.send(f).unwrap());
        }
        wait_for(
            "the guest in the project, with the key and its tasks",
            40,
            || in_room(&guest),
        );
        say(
            "step 1 PASS",
            format!(
                "joined by the secret link and admitted ({})",
                if pressed {
                    "host pressed Admit"
                } else {
                    "no Admit needed"
                }
            ),
        );

        // 2. The host removes them: the relay closes their socket with 4003, and their Yoke
        // takes it as the host's removal, which the window leaves on (`leavesOnItsOwn`).
        host.lock().unwrap().revoke(&member, &api).unwrap();
        wait_for("the guest's connection closed by the relay", 40, || {
            gt.is_finished()
        });
        gt.join().unwrap();
        let v = guest.lock().unwrap().view(Instant::now());
        assert!(
            v.removed && v.revoked && !v.left_org && !v.deleted,
            "removed {} revoked {} left_org {} deleted {}",
            v.removed,
            v.revoked,
            v.left_org,
            v.deleted
        );
        // What the window's leave does on that view (Guest::leave): close and forget the room,
        // and tell the relay.
        guest.lock().unwrap().close().unwrap();
        let told = relay::leave_room(&base, &guest_token, &room_id, None);
        assert!(!gdir.join(FILE).exists(), "the room is forgotten");
        assert!(
            told.is_ok(),
            "the relay takes a removed guest's leave: {told:?}"
        );
        say(
            "step 2 PASS",
            format!(
                "closed with 4003 (revoked, not left_org or deleted); left on its own, the relay told: {}",
                match &told {
                    Ok(_) => "ok".to_string(),
                    Err(e) => format!("refused ({e})"),
                }
            ),
        );

        // 3. The same secret link lets them back in, with no Admit.
        let guest = join();
        assert_eq!(guest.lock().unwrap().j.member, member, "the same person");
        let gstop = Arc::new(AtomicBool::new(false));
        let gt = start_guest(&guest, &gstop);
        wait_for("the guest back in the project, with no Admit", 60, || {
            in_room(&guest)
        });
        wait_for("the host listing them admitted again", 30, || {
            let h = host.lock().unwrap();
            h.room.members.iter().any(|m| m.id == member && m.admitted)
                && !h.room.revoked.iter().any(|r| r == &member)
        });
        say(
            "step 3 PASS",
            "back in by the same secret link: admitted, key and tasks, host lists them admitted, no Admit pressed".into(),
        );

        // 4. While in the project, they Leave (Guest::leave): stop, forget the room, tell the relay.
        gstop.store(true, Ordering::Relaxed);
        gt.join().unwrap();
        guest.lock().unwrap().close().unwrap();
        relay::leave_room(
            &base,
            &guest_token,
            &room_id,
            guest.lock().unwrap().j.membership.as_deref(),
        )
        .unwrap();
        assert!(!gdir.join(FILE).exists(), "the room is forgotten");
        let listed = api.list().unwrap();
        let still: Vec<_> = listed
            .iter()
            .filter(|m| m.id == member)
            .map(|m| format!("admitted {}", m.admitted))
            .collect();
        // An admitted member's leave changes nothing on the relay's list: the host removes them
        // (relay/src/room.ts, `leave`).
        assert_eq!(
            still,
            ["admitted true"],
            "the relay keeps an admitted member who leaves"
        );
        say(
            "step 4 PASS",
            format!("left while in the project: connection stopped, room forgotten on this Mac, the relay accepted the leave; its list for them, unchanged by design: {still:?}"),
        );
        hstop.store(true, Ordering::Relaxed);
        ht.join().unwrap();
    }

    /// Two people, each on a Mac that hosts a project, open each other's Owner invite, through a
    /// running relay: the app's own `Rooms` and `Guest`, in one process each with a home folder and
    /// sign-in of its own, and a stand-in for the swarm. Run it as `through_a_live_relay` is, e.g.
    /// `YOKE_TEST_RELAY=http://127.0.0.1:8787 YOKE_TEST_HOST_TOKEN=… YOKE_TEST_GUEST_TOKEN=… \
    ///  cargo test -- --ignored --nocapture two_macs_that_host`
    #[test]
    #[ignore]
    fn two_macs_that_host_join_each_others_projects_through_a_live_relay() {
        let var = |k: &str| std::env::var(k).unwrap_or_else(|_| panic!("{k} is not set"));
        if let Ok(me) = std::env::var("YOKE_TEST_ME") {
            crate::auth::tests::sign_in_as(&me, &var("YOKE_TEST_TOKEN"));
            let meet = PathBuf::from(var("YOKE_TEST_MEET"));
            return match me.as_str() {
                "Hana" => hosts_and_joins("Hana", "Rocket", "Gus", "Harbor", &meet),
                _ => hosts_and_joins("Gus", "Harbor", "Hana", "Rocket", &meet),
            };
        }
        let d = tempfile::tempdir().unwrap();
        let mac = |me: &str, token: &str| {
            let home = d.path().join(me);
            std::fs::create_dir(&home).unwrap();
            std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--ignored", "--nocapture", "--exact"])
                .arg("guest::tests::two_macs_that_host_join_each_others_projects_through_a_live_relay")
                .env("HOME", &home)
                .env("TMPDIR", &home)
                .env("YOKE_DATA_DIR", home.join("app"))
                .env("YOKE_RELAY", var("YOKE_TEST_RELAY"))
                .env("YOKE_TEST_ME", me)
                .env("YOKE_TEST_TOKEN", var(token))
                .env("YOKE_TEST_MEET", d.path())
                .spawn()
                .unwrap()
        };
        let (mut hana, mut gus) = (
            mac("Hana", "YOKE_TEST_HOST_TOKEN"),
            mac("Gus", "YOKE_TEST_GUEST_TOKEN"),
        );
        assert!(hana.wait().unwrap().success() & gus.wait().unwrap().success());
    }

    /// One of those two Macs: `me` hosts `project`, joins `other`'s `theirs`, and starts Yoke again.
    /// Gus then leaves, and goes on hosting Hana. They meet in files in `meet`, under their first names.
    fn hosts_and_joins(me: &str, project: &str, other: &str, theirs: &str, meet: &Path) {
        use crate::chat::Threads;
        use crate::rooms::Rooms;
        use crate::stop::Halt;
        let done = |what: &str| eprintln!("{me}: {what}");
        let tell = |what: &str, text: &str| {
            let part = meet.join(format!("{me}.part"));
            std::fs::write(&part, text).unwrap();
            std::fs::rename(part, meet.join(format!("{me}.{what}"))).unwrap();
        };
        let hear = |what: &str| {
            let file = meet.join(format!("{other}.{what}"));
            wait_for(&format!("{other}'s {what}"), 120, || file.exists());
            std::fs::read_to_string(file).unwrap()
        };

        let rig = crate::bridge::tests::Rig::new();
        // Its agents answer each ticket in the file the ticket names.
        rig.kitchen_cases(&format!(
            r#"  ticket) id=$(printf '%s' "$*" | sed -n 's|.*~/.yoke/replies/\([0-9A-Za-z]*\)\.md.*|\1|p' | head -n 1)
    mkdir -p "$HOME/.yoke/replies" && echo "{project}'s agents are on it." > "$HOME/.yoke/replies/$id.md"
    exit 99 ;;"#
        ));
        let crate::bridge::tests::Rig { dir: tools, bridge } = rig;
        let bridge = Arc::new(bridge);
        let folder = tools.path().join("work");
        std::fs::create_dir(&folder).unwrap();
        let own = bridge
            .store()
            .add_project(
                project,
                folder.to_str().unwrap(),
                KitchenRef {
                    host: "local".into(),
                    name: "chef".into(),
                },
            )
            .unwrap();
        bridge.store().save_repositories(
            &own.id,
            &[&format!("team/{project}"), &format!("team/{project}-docs")],
        );
        let registry = bridge.store().registry(&own.id).unwrap();
        tell("registry", &serde_json::to_string(&registry).unwrap());
        std::fs::write(
            tools.path().join("list.json"),
            format!(
                r#"[{{"id":"b-1","title":"{project}'s task","status":"open","issue_type":"task"}}]"#
            ),
        )
        .unwrap();
        let dir = bridge.store().dir().to_path_buf();
        let launch = || {
            let threads = Arc::new(Threads::new(&dir));
            let guest = Guest::new(dir.clone());
            assert_eq!(guest.mode(), Mode::Host, "what it is at launch");
            let rooms = Rooms::new(dir.clone(), Arc::clone(&bridge), Arc::clone(&threads));
            rooms.start_saved(Arc::new(|_| {}), Arc::new(|_| {}));
            guest.start(Arc::new(|_| {}), Arc::new(|| {}));
            (guest, rooms, threads)
        };
        let online =
            |rooms: &Rooms| wait_for("its own room", 60, || rooms.view(&own.id).unwrap().online);
        // What its own project's thread, and the joined one's, hold from and for whom.
        let answered = |thread: &[Event], by: &str| {
            let by = format!("{by}'s agents are on it.");
            thread
                .iter()
                .filter(|e| matches!(e, Event::Reply { text, .. } if text.trim() == by))
                .count()
        };

        let (guest, rooms, threads) = launch();
        rooms.create(&own.id).unwrap();
        online(&rooms);
        let link = if me == "Hana" {
            rooms
                .link(&own.id, RoomRole::Owner, None)
                .unwrap()
                .named(project)
                .url
        } else {
            rooms
                .invite(&own.id, None, None, RoomRole::Owner, Some(project))
                .unwrap()
                .link
        };
        tell("link", &link);
        let room = guest.join(&hear("link"), me).unwrap().room;
        let joined_as = guest.with(&room, |r| r.j.member.clone()).unwrap();
        let is = |g: &Guest| (g.mode(), g.mode_in(&own.id), g.mode_in(&room));
        assert_eq!(is(&guest), (Mode::Host, Mode::Host, Mode::Guest));
        done("opened the invite, and still hosts");

        // Each lets in whoever is waiting, as the Admit button does, until both see the other's project.
        let admit_waiting = || {
            let members = rooms.view(&own.id).unwrap().members;
            for m in members.iter().filter(|m| !m.admitted) {
                let admitted = rooms.with(&own.id, |h, sous, api| {
                    let (frames, done) = h.admit(&m.id, sous, api);
                    (done, frames)
                });
                admitted.unwrap();
            }
        };
        let opened = || {
            guest.with(&room, |r| {
                r.j.admitted && r.j.access == RoomRole::Owner && r.has_beads()
            })
        };
        wait_for("the shared project", 90, || {
            admit_waiting();
            if opened() == Ok(true) {
                tell("in", &joined_as);
            }
            opened() == Ok(true) && meet.join(format!("{other}.in")).exists()
        });
        // Clerk profile names can differ from the test's local labels.
        let other_member = hear("in");
        let wrote = |thread: &[Event], text: &str| {
            thread.iter().any(
                |e| matches!(e, Event::Sent { text: t, author, .. } if t == text && author.id == other_member),
            )
        };
        // Current named invites carry a lower-case slug. Check the actual host
        // project ID and repository list independently of that display label.
        assert_eq!(guest.projects()[0].name, theirs.to_lowercase());
        assert_eq!(
            bridge.store().load_projects().unwrap().unwrap(),
            std::slice::from_ref(&own)
        );
        let expected: crate::registry::Registry = serde_json::from_str(&hear("registry")).unwrap();
        assert_ne!(expected.project_id, own.id);
        wait_for("the other project's registry", 45, || {
            guest.view("").and_then(|v| v.registry).as_ref() == Some(&expected)
        });
        done("sees the other project's registry next to its own");

        // Each writes in the other's project, whose agents answer there and nowhere else.
        // New rooms hold a guest's work for approval. Act as each host in
        // this fixture and release just the expected message from the peer.
        let approve = |rooms: &Rooms, text: &str| {
            wait_for("the guest message awaiting approval", 45, || {
                let view = rooms.view(&own.id).unwrap();
                let Some(held) = view
                    .held
                    .iter()
                    .find(|m| m.member == other_member && m.text == text)
                else {
                    return false;
                };
                rooms
                    .with(&own.id, |h, sous, _| {
                        let (frames, done) = h.approve(&held.member, &held.id, sous);
                        (done, frames)
                    })
                    .unwrap();
                true
            });
        };
        let talk = |guest: &Guest, rooms: &Rooms, threads: &Threads, times: usize| {
            let (say, heard) = (format!("{me} {times}"), format!("{other} {times}"));
            guest.send(&room, &say, None, None, None).unwrap();
            approve(rooms, &heard);
            let joined = || guest.with(&room, |r| r.thread()).unwrap();
            wait_for("an answer in the joined project", 90, || {
                answered(&joined(), theirs) == times
            });
            wait_for("the other's message, answered", 90, || {
                let t = threads.load(&own.id).unwrap();
                wrote(&t, &heard) && answered(&t, project) == times
            });
            assert_eq!(answered(&joined(), project), 0);
            assert_eq!(answered(&threads.load(&own.id).unwrap(), theirs), 0);
        };
        talk(&guest, &rooms, &threads, 1);
        done("was answered in the shared project, and its own answered its guest");
        tell("talked", "");
        hear("talked");

        // Yoke quits and starts again.
        guest.halt();
        rooms.halt();
        guest.settle();
        rooms.settle();
        drop((guest, rooms, threads));
        let (guest, rooms, threads) = launch();
        assert_eq!(is(&guest), (Mode::Host, Mode::Host, Mode::Guest));
        online(&rooms);
        assert_eq!(guest.view("").unwrap().registry, Some(expected));
        talk(&guest, &rooms, &threads, 2);
        done("has both after starting again");
        tell("again", "");
        hear("again");

        if me == "Gus" {
            guest.leave(ROOM).unwrap();
            assert_eq!((guest.mode(), guest.projects().len()), (Mode::Host, 0));
            tell("left", "");
            approve(&rooms, "Hana 3");
            wait_for("a guest's message after leaving", 90, || {
                wrote(&threads.load(&own.id).unwrap(), "Hana 3")
            });
            hear("answered");
            done("left, and its own project goes on");
        } else {
            hear("left");
            guest.send(&room, "Hana 3", None, None, None).unwrap();
            wait_for("an answer from someone who left hers", 90, || {
                answered(&guest.with(&room, |r| r.thread()).unwrap(), theirs) == 3
            });
            tell("answered", "");
        }
        for h in [&guest as &dyn Halt, &rooms] {
            h.halt();
            h.settle();
        }
    }

    #[test]
    fn a_left_room_stays_forgotten_and_plain_http_stays_local() {
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.close().unwrap();
        // A frame the connection read just before it stopped writes nothing back.
        let mut seq = 0;
        g.on_frame(
            relayed(vec![h.ack("x", &Ack::Held { error: None })], HOST, &mut seq)[0].clone(),
            Instant::now(),
        );
        assert!(!d.path().join("guest").join(FILE).exists());
        let key = RoomKey::random().encode();
        assert!(parse_link(
            &format!("http://relay.example.com/join/{ROOM}#k={key}&i=a"),
            ""
        )
        .unwrap_err()
        .contains("https"));
        assert!(
            parse_link(
                &format!("http://127.0.0.1:x@relay.example.com/join/{ROOM}#k={key}&i=a"),
                ""
            )
            .is_err(),
            "userinfo"
        );
        for ok in [
            "localhost:8787",
            "127.0.0.1:8787",
            "192.168.1.5:8787",
            "100.109.68.74:8787",
        ] {
            assert!(
                parse_link(&format!("http://{ok}/join/{ROOM}#k={key}&i=a"), "").is_ok(),
                "{ok}"
            );
        }
    }

    #[test]
    fn a_capped_beads_snapshot_says_how_many_it_left_out() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let big = "x".repeat(100 * 1024);
        let board: Vec<_> = (0..4).map(|i| serde_json::json!({"id": format!("b-{i}"), "title": "t", "status": "open", "description": big})).collect();
        let f = h
            .snapshot("beads", &serde_json::Value::Array(board))
            .unwrap();
        let mut seq = 0;
        g.on_frame(relayed(vec![f], HOST, &mut seq).remove(0), Instant::now());
        let kept = g.beads().as_array().unwrap().len();
        assert!(kept > 0 && kept < 4);
        assert_eq!(g.view(Instant::now()).omitted_beads, 4 - kept as u64);
        assert_eq!(g.view(Instant::now()).omitted_open_beads, 4 - kept as u64);
    }

    #[test]
    fn tasks_not_sent_yet_are_told_from_a_project_with_none() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let mut seq = 0;
        let mut send = |g: &mut GuestRoom, kind, v| {
            let f = h.snapshot(kind, &v).unwrap();
            g.on_frame(relayed(vec![f], HOST, &mut seq).remove(0), Instant::now());
        };
        assert_eq!(g.sent_beads(), Err(TASKS_NOT_SENT.to_string()));
        // A host that can't read its tasks sends its agents alone.
        send(&mut g, "agents", serde_json::json!({"agents": []}));
        assert_eq!(g.sent_beads(), Err(TASKS_LEFT_OUT.to_string()));
        send(&mut g, "beads", serde_json::json!([]));
        assert_eq!(g.sent_beads(), Ok(serde_json::json!([])));
        send(
            &mut g,
            "beads",
            serde_json::json!([{"id": "b-1", "title": "t", "status": "open"}]),
        );
        // The list stays when the connection drops.
        g.disconnected();
        assert_eq!(g.sent_beads().unwrap()[0]["id"], "b-1");
    }

    #[test]
    fn a_message_too_long_for_the_relay_is_refused_up_front() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        // Short enough as typed, too long once its quotes are escaped and the whole sealed.
        assert!(g.queue(&"\"".repeat(BODY_MAX / 2), None).is_err());
        assert!(g.j.outbox.is_empty());
        g.queue(&"x".repeat(BODY_MAX / 2), None).unwrap();
    }

    #[test]
    fn a_newly_admitted_guest_gets_fresh_snapshots() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, _) = pair(d.path());
        let sous = FakeSous::default();
        *sous.beads.borrow_mut() = serde_json::json!([{"id": "b-1"}]);
        assert!(h.tick(&sous, true).iter().any(|f| f.kind == "beads"));
        assert!(
            !h.tick(&sous, true).iter().any(|f| f.kind == "beads"),
            "unchanged: not sent again"
        );
        h.admit("m1", &sous, &sam()).1.unwrap();
        assert!(
            h.tick(&sous, true).iter().any(|f| f.kind == "beads"),
            "sent again for the new guest"
        );
    }

    /// A relay stand-in: takes one socket, checks its auth frame, then runs `then`.
    /// Returns the token the guest signed in with.
    fn stand_in(
        l: &std::net::TcpListener,
        then: impl FnOnce(&mut tungstenite::WebSocket<std::net::TcpStream>),
    ) -> String {
        // A guest that gave up instead of reconnecting fails here rather than hanging.
        l.set_nonblocking(true).unwrap();
        let until = Instant::now() + Duration::from_secs(10);
        let tcp = loop {
            match l.accept() {
                Ok((tcp, _)) => break tcp,
                Err(_) if Instant::now() < until => std::thread::sleep(Duration::from_millis(50)),
                Err(e) => panic!("the guest didn't connect: {e}"),
            }
        };
        tcp.set_nonblocking(false).unwrap();
        let mut ws = tungstenite::accept(tcp).unwrap();
        let auth: serde_json::Value =
            serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(auth["type"], "auth");
        then(&mut ws);
        auth["token"].as_str().unwrap_or_default().to_string()
    }

    fn close(ws: &mut tungstenite::WebSocket<std::net::TcpStream>, reason: &str) {
        close_with(ws, 4001, reason)
    }

    fn close_with(ws: &mut tungstenite::WebSocket<std::net::TcpStream>, code: u16, reason: &str) {
        use tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};
        ws.close(Some(CloseFrame {
            code: CloseCode::from(code),
            reason: reason.into(),
        }))
        .unwrap();
        while ws.read().is_ok() {}
    }

    #[test]
    fn an_auth_timeout_reconnects_and_admit_resends() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        g.queue("hello host", None).unwrap();
        let room = Mutex::new(g);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", l.local_addr().unwrap());
        let stop = AtomicBool::new(false);
        let hello = |admitted: bool| {
            Message::text(serde_json::json!({"v": 1, "type": "hello", "member": "m1", "role": "guest", "admitted": admitted, "seq": 0}).to_string())
        };
        let sends = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let _ = stand_in(&l, |ws| close(ws, "auth timeout"));
                let mut ids = Vec::new();
                let _ = stand_in(&l, |ws| {
                    // The next frame that isn't presence, and whether presence came before it.
                    let next = |ws: &mut tungstenite::WebSocket<std::net::TcpStream>| {
                        let mut presence = false;
                        loop {
                            let m = ws.read().unwrap();
                            let t = m.to_text().unwrap();
                            if t == REPLAYED {
                                continue;
                            }
                            if t.contains("\"presence\"") {
                                presence = true;
                            } else {
                                return (t.contains("\"send\""), presence);
                            }
                        }
                    };
                    ws.send(hello(false)).unwrap();
                    ids.push(next(ws));
                    // Admitted: what the relay may have refused goes again on this socket,
                    // after the word that this guest came.
                    ws.send(hello(true)).unwrap();
                    ids.push(next(ws));
                    close_with(ws, 4003, "revoked");
                });
                ids
            });
            run(&room, &tokens(), &url, &stop, &|| {});
            relay.join().unwrap()
        });
        assert_eq!(sends, [(true, false), (true, true)]);
        let g = room.lock().unwrap();
        assert!(
            g.j.removed && g.j.admitted,
            "removed only by the second close"
        );
    }

    /// A Clerk-shaped session token for `user`: only its payload's `sub` is read.
    fn token_for(user: &str) -> crate::relay::Token {
        use base64::Engine;
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::json!({ "sub": user }).to_string());
        let token = format!("eyJhbGciOiJSUzI1NiJ9.{payload}.sig");
        Arc::new(move |_| Ok(token.clone()))
    }

    /// One socket that the relay closes with `code` and `reason`, for a guest signed in as `user`.
    fn closed_by_relay(user: &str, code: u16, reason: &str) -> (tempfile::TempDir, GuestRoom) {
        let d = tempfile::tempdir().unwrap();
        let (_, g) = pair(d.path());
        let room = Mutex::new(g);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", l.local_addr().unwrap());
        let stop = AtomicBool::new(false);
        std::thread::scope(|s| {
            s.spawn(|| {
                stand_in(&l, |ws| close_with(ws, code, reason));
                stop.store(true, Ordering::SeqCst);
            });
            run(&room, &token_for(user), &url, &stop, &|| {});
        });
        (d, room.into_inner().unwrap())
    }

    #[test]
    fn unauthorized_for_another_account_says_so_and_doesnt_mark_the_guest_removed() {
        let joined_as = {
            let d = tempfile::tempdir().unwrap();
            pair(d.path()).1.j.member
        };
        assert_ne!(joined_as, "user_live");
        let (_d, g) = closed_by_relay("user_live", 4001, "unauthorized");
        assert!(!g.j.removed, "no one removed this guest");
        let v = g.view(Instant::now());
        assert!(v.other_account && !v.removed);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&g.path).unwrap()).unwrap();
        assert_ne!(saved["removed"], true, "nothing is saved for good");

        // Nor does the same close say so for the account that joined.
        let (_d, mut g) = closed_by_relay(&joined_as, 4001, "unauthorized");
        let v = g.view(Instant::now());
        assert!(v.not_let_in && !v.other_account && !v.removed);
        g.hello(true, None, None);
        assert!(!g.view(Instant::now()).not_let_in, "let in after all");
    }

    /// `g`'s saved file with the removal flags `flags` set, read again as a launch does.
    fn reloaded_with(g: &GuestRoom, flags: &[&str]) -> GuestRoom {
        let mut saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&g.path).unwrap()).unwrap();
        for f in flags {
            saved[f] = true.into();
        }
        std::fs::write(&g.path, saved.to_string()).unwrap();
        load_first(g.path.parent().unwrap()).unwrap().unwrap()
    }

    #[test]
    fn a_removal_saved_for_no_reason_loads_as_joined_and_reconnects() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        g.hello(true, None, None);
        g.persist();
        // Yoke 0.1.24 and earlier saved any "unauthorized" as a removal.
        let g = reloaded_with(&g, &["removed"]);
        let v = g.view(Instant::now());
        assert!(!v.removed && v.admitted);
        let room = Mutex::new(g);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.set_nonblocking(true).unwrap();
        let url = format!("ws://{}/ws", l.local_addr().unwrap());
        // One the relay did remove hears so again, and that is kept.
        std::thread::scope(|s| {
            s.spawn(|| stand_in(&l, |ws| close_with(ws, 4003, "revoked")));
            run(&room, &tokens(), &url, &AtomicBool::new(false), &|| {});
        });
        let g = room.into_inner().unwrap();
        assert!(g.j.removed && g.j.revoked);
        for why in ["revoked", "deleted", "left_org"] {
            let g = reloaded_with(&g, &["removed", why]);
            assert!(g.j.removed, "{why} is the relay's word");
        }
    }

    /// The room kept in `FILE` in `dir`.
    fn load_first(dir: &Path) -> io::Result<Option<GuestRoom>> {
        GuestRoom::load(dir, &dir.join(FILE))
    }

    fn join_first(
        dir: &Path,
        link: &str,
        name: &str,
        base: &str,
        relay: &dyn Redeem,
        token: &crate::relay::Token,
    ) -> Result<GuestRoom, String> {
        let room = GuestRoom::join(dir, dir.join(FILE), link, name, base, relay, token)?;
        room.save()
            .map_err(|e| format!("couldn't save the joined project: {e}"))?;
        Ok(room)
    }

    impl Guest {
        /// `r` as a joined room with no connection.
        fn put(&self, r: GuestRoom) {
            self.rooms.lock().unwrap().push(Live {
                id: r.j.room.clone(),
                path: r.path.clone(),
                room: Arc::new(Mutex::new(r)),
                stop: Arc::default(),
            });
        }
    }

    /// A relay whose invites always work, or never do.
    struct Invites(bool);

    impl Redeem for Invites {
        fn redeem(
            &self,
            _: &Invite,
            name: &str,
            _: &str,
            _: bool,
        ) -> Result<(String, String), String> {
            self.0
                .then(|| ("m1".into(), name.into()))
                .ok_or_else(|| "This invite was already used.".into())
        }
    }

    /// Says it was asked, then answers as `Invites` does only when let go.
    struct Held(mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>, Invites);

    impl Redeem for Held {
        fn redeem(
            &self,
            i: &Invite,
            name: &str,
            t: &str,
            asks_name: bool,
        ) -> Result<(String, String), String> {
            self.0.send(()).unwrap();
            self.1.lock().unwrap().recv().unwrap();
            self.2.redeem(i, name, t, asks_name)
        }
    }

    /// The app's guest, everything stopped so nothing dials, in a room that did `shut` to it.
    fn shut_out(dir: &Path, shut: impl Fn(&mut GuestRoom)) -> Guest {
        let (_, mut r) = pair(dir);
        r.j.relay = crate::relay::base();
        shut(&mut r);
        r.persist();
        let g = Guest::new(r.path.parent().unwrap().to_path_buf());
        g.halted.store(true, Ordering::SeqCst);
        g.connect(r);
        g
    }

    #[test]
    fn an_invite_to_the_room_that_shut_a_guest_out_lets_them_back_without_leaving() {
        for shut in [
            GuestRoom::revoked,
            GuestRoom::left_org,
            |r: &mut GuestRoom| r.unauthorized(None),
            |r: &mut GuestRoom| r.unauthorized(Some("user_other")),
        ] {
            let d = tempfile::tempdir().unwrap();
            let g = shut_out(d.path(), shut);
            g.with("", |r| {
                (r.j.folder, r.j.folder_unused) = (Some("/here".into()), true)
            })
            .unwrap();
            let before = g.view("").unwrap();
            let key = RoomKey::random().encode();
            let link = format!("yoke://join/{}#k={key}&i=s", before.room);
            // One that doesn't work changes nothing, on disk either.
            let e = g.join_with(&link, "Sam", &Invites(false), &tokens());
            assert_eq!(e.unwrap_err(), "This invite was already used.");
            let v = g.view("").unwrap();
            assert_eq!(
                (v.removed, v.other_account, v.not_let_in),
                (before.removed, before.other_account, before.not_let_in)
            );
            g.with("", |r| r.persist()).unwrap();
            let saved = load_first(&g.dir).unwrap().unwrap();
            assert_eq!(saved.j.removed, before.removed);
            let old = Arc::clone(&g.rooms.lock().unwrap()[0].room);
            let v = g
                .join_with(&link, "Sam", &Invites(true), &tokens())
                .unwrap();
            assert!(!v.removed && !v.other_account && !v.not_let_in);
            // The connection it replaces can't write its old place back.
            old.lock().unwrap().revoked();
            let saved = load_first(&g.dir).unwrap().unwrap();
            assert!(!saved.j.removed && saved.j.key == key);
            // Where their own agents here work is still known.
            let kept = (saved.j.folder.as_deref(), saved.j.folder_unused);
            assert_eq!(kept, (Some("/here"), true));
        }
    }

    #[test]
    fn a_second_rejoin_during_a_redeem_waits_and_then_needs_a_leave() {
        let d = tempfile::tempdir().unwrap();
        let g = shut_out(d.path(), GuestRoom::revoked);
        let room = g.view("").unwrap().room;
        let link = |key: &str| format!("yoke://join/{room}#k={key}&i=s");
        let (first, second) = (RoomKey::random().encode(), RoomKey::random().encode());
        let (asked_tx, asked) = mpsc::channel();
        let (go, go_rx) = mpsc::channel();
        let second_done = AtomicBool::new(false);
        std::thread::scope(|s| {
            let a = s.spawn(|| {
                let held = Held(asked_tx, Mutex::new(go_rx), Invites(true));
                g.join_with(&link(&first), "Sam", &held, &tokens())
            });
            asked.recv().unwrap();
            let b = s.spawn(|| {
                let r = g.join_with(&link(&second), "Sam", &Invites(true), &tokens());
                second_done.store(true, Ordering::SeqCst);
                r
            });
            std::thread::sleep(Duration::from_millis(300));
            let early = second_done.load(Ordering::SeqCst);
            go.send(()).unwrap();
            assert!(!early, "a second join ran while the first was redeeming");
            assert!(a.join().unwrap().is_ok());
            let e = b.join().unwrap().unwrap_err();
            assert_eq!(e, super::ALREADY_IN);
        });
        let saved = load_first(&g.dir).unwrap().unwrap();
        assert_eq!(saved.j.key, first);
        assert_eq!(g.with("", |r| r.j.key.clone()).unwrap(), first);
    }

    #[test]
    fn a_sign_in_during_a_rejoin_waits_and_leaves_the_new_join_saved() {
        let d = tempfile::tempdir().unwrap();
        let g = shut_out(d.path(), GuestRoom::revoked);
        let key = RoomKey::random().encode();
        let link = format!("yoke://join/{}#k={key}&i=s", g.view("").unwrap().room);
        let (asked_tx, asked) = mpsc::channel();
        let (go, go_rx) = mpsc::channel();
        let signed_in = AtomicBool::new(false);
        std::thread::scope(|s| {
            let a = s.spawn(|| {
                let held = Held(asked_tx, Mutex::new(go_rx), Invites(true));
                g.join_with(&link, "Sam", &held, &tokens())
            });
            asked.recv().unwrap();
            let b = s.spawn(|| {
                g.signed_in();
                signed_in.store(true, Ordering::SeqCst);
            });
            std::thread::sleep(Duration::from_millis(300));
            let early = signed_in.load(Ordering::SeqCst);
            go.send(()).unwrap();
            assert!(
                !early,
                "a sign-in retried the old room while a rejoin was redeeming"
            );
            assert!(a.join().unwrap().is_ok());
            b.join().unwrap();
        });
        let saved = load_first(&g.dir).unwrap().unwrap();
        assert_eq!(saved.j.key, key);
        assert!(!saved.j.removed);
        assert_eq!(g.with("", |r| r.j.key.clone()).unwrap(), key);
    }

    #[test]
    fn an_invite_to_a_joined_room_still_needs_a_leave_while_it_lets_the_guest_in_or_is_gone() {
        let refused = |g: &Guest, room: &str| {
            let link = format!("yoke://join/{room}#k={}&i=s", RoomKey::random().encode());
            let e = g.join_with(&link, "Sam", &Invites(true), &tokens());
            assert_eq!(e.unwrap_err(), super::ALREADY_IN);
        };
        for shut in [|_: &mut GuestRoom| (), GuestRoom::deleted] {
            let d = tempfile::tempdir().unwrap();
            let g = shut_out(d.path(), shut);
            refused(&g, &g.view("").unwrap().room);
        }
    }

    const SECOND: &str = "abcdefabcdefabcdefabcdefabcdefab";

    fn link_to(room: &str) -> String {
        format!("yoke://join/{room}#k={}&i=s", RoomKey::random().encode())
    }

    /// The app's guest, everything stopped, in `ROOM` and then `SECOND`.
    fn in_two(d: &Path) -> Guest {
        let g = shut_out(d, |r| r.j.admitted = true);
        g.join_with(&link_to(SECOND), "Sam", &Invites(true), &tokens())
            .unwrap();
        g.with(SECOND, |r| r.j.admitted = true).unwrap();
        g
    }

    fn rooms_of(g: &Guest) -> Vec<String> {
        g.views().into_iter().map(|v| v.room).collect()
    }

    fn outbox(g: &Guest, id: &str) -> Vec<String> {
        g.with(id, |r| r.j.outbox.iter().map(|p| p.text.clone()).collect())
            .unwrap()
    }

    #[test]
    fn a_second_project_is_joined_next_to_the_first_and_both_come_back_at_the_next_launch() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        assert_eq!(rooms_of(&g), [ROOM, SECOND]);
        assert_eq!(g.projects().len(), 2);
        // Each has a key and a file of its own, readable by this person alone.
        let key = |id: &str| g.with(id, |r| r.j.key.clone()).unwrap();
        assert_ne!(key(ROOM), key(SECOND));
        let second = g.dir.join(MORE).join(format!("{SECOND}.json"));
        for (path, id) in [(g.dir.join(FILE), ROOM), (second, SECOND)] {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
            let saved = GuestRoom::load(&g.dir, &path).unwrap().unwrap();
            assert_eq!((saved.j.room.as_str(), saved.j.key), (id, key(id)));
        }
        let again = opened(&g.dir);
        again.connect_saved();
        assert_eq!(rooms_of(&again), [ROOM, SECOND]);
        assert_eq!(again.mode(), Mode::Guest);
    }

    #[test]
    fn what_is_written_in_one_joined_project_goes_to_no_other() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        g.send(ROOM, "for the first", None, None, None).unwrap();
        g.send(SECOND, "for the second", None, None, None).unwrap();
        assert_eq!(outbox(&g, ROOM), ["for the first"]);
        assert_eq!(outbox(&g, SECOND), ["for the second"]);
        // No id could be either one, so it is neither.
        let e = g.send("", "for whom?", None, None, None).unwrap_err();
        assert_eq!(e, "not this project");
        assert!(g.view("").is_none());
        assert_eq!((outbox(&g, ROOM).len(), outbox(&g, SECOND).len()), (1, 1));
    }

    #[test]
    fn a_mac_that_hosts_is_a_guest_in_every_project_it_joined() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        g.choose_host().unwrap();
        for id in [ROOM, SECOND] {
            assert_eq!(g.mode_in(id), Mode::Guest);
            assert!(!g.hosts(id));
            assert!(g.names_joined(&serde_json::json!({ "at": [{ "project": id }] })));
        }
        assert!(!g.hosts(""), "it could be either of those");
        assert!(g.hosts("01JF0000000000000000000000"));
        assert!(!g.names_joined(&serde_json::json!({ "id": "01JF0000000000000000000000" })));
        // Leaving one leaves the other as guarded as it was.
        for (left, stays) in [(ROOM, Some(SECOND)), (SECOND, None)] {
            g.leave_with(left, Arc::new(|_| Err("signed out".into())))
                .unwrap();
            assert!(g.hosts(left));
            assert_eq!(g.hosts(""), stays.is_none());
            if let Some(id) = stays {
                assert!(!g.hosts(id) && g.names_joined(&serde_json::json!({ "id": id })));
            }
        }
    }

    #[test]
    fn leaving_one_project_keeps_the_other_and_its_file_free_for_the_next() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        g.send(SECOND, "still here", None, None, None).unwrap();
        let out = || -> crate::relay::Token { Arc::new(|_| Err("signed out".into())) };
        g.leave_with(ROOM, out()).unwrap();
        assert_eq!(rooms_of(&g), [SECOND]);
        assert_eq!(outbox(&g, SECOND), ["still here"]);
        assert!(!g.dir.join(FILE).exists());
        assert_eq!(
            (g.mode(), launch_mode(&g.dir)),
            (Mode::Guest, Mode::Guest),
            "still a guest with only a later room left"
        );
        assert_eq!(g.leave_with(ROOM, out()).unwrap_err(), super::NOT_JOINED);
        let third = "0".repeat(32);
        std::thread::sleep(Duration::from_millis(5));
        g.join_with(&link_to(&third), "Sam", &Invites(true), &tokens())
            .unwrap();
        assert_eq!(rooms_of(&g), [SECOND, third.as_str()]);
        assert_eq!(load_first(&g.dir).unwrap().unwrap().j.room, third);
        let again = opened(&g.dir);
        again.connect_saved();
        assert_eq!(rooms_of(&again), [SECOND, third.as_str()]);
        for id in [third.as_str(), SECOND] {
            again.leave_with(id, out()).unwrap();
        }
        assert_eq!(again.mode(), Mode::Fresh);
        assert_eq!(launch_mode(&g.dir), Mode::Fresh);
    }

    #[test]
    fn an_invite_that_fails_or_is_to_a_joined_project_changes_neither() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        let key = |id: &str| g.with(id, |r| r.j.key.clone()).unwrap();
        let before = (key(ROOM), key(SECOND));
        for (link, works, said) in [
            (
                link_to(&"9".repeat(32)),
                false,
                "This invite was already used.",
            ),
            (link_to(SECOND), true, super::ALREADY_IN),
            (link_to(&SECOND.to_uppercase()), true, super::ALREADY_IN),
        ] {
            let e = g.join_with(&link, "Sam", &Invites(works), &tokens());
            assert_eq!(e.unwrap_err(), said);
            assert_eq!(rooms_of(&g), [ROOM, SECOND]);
            assert_eq!((key(ROOM), key(SECOND)), before);
        }
        assert_eq!(more_files(&g.dir).len(), 1);
    }

    #[test]
    fn a_project_that_shut_a_guest_out_is_joined_again_in_its_own_file() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        g.with(SECOND, GuestRoom::revoked).unwrap();
        let first = g.with(ROOM, |r| r.j.key.clone()).unwrap();
        let v = g
            .join_with(&link_to(SECOND), "Sam", &Invites(true), &tokens())
            .unwrap();
        assert_eq!((v.room.as_str(), v.removed), (SECOND, false));
        assert_eq!(rooms_of(&g), [ROOM, SECOND]);
        assert_eq!(load_first(&g.dir).unwrap().unwrap().j.key, first);
        assert_eq!(more_files(&g.dir).len(), 1);
    }

    #[test]
    fn a_project_joined_again_keeps_its_place_at_the_next_launch() {
        // An older Yoke saved no time of joining, which reads as 0.
        for (again, first_at) in [(ROOM, 0), (ROOM, 5), (SECOND, 5)] {
            let d = tempfile::tempdir().unwrap();
            let g = in_two(d.path());
            for (id, at) in [(ROOM, first_at), (SECOND, 10)] {
                g.with(id, |r| {
                    r.j.joined_at = at;
                    r.persist();
                })
                .unwrap();
            }
            g.join_with(&link_to(NEW_ROOM), "Sam", &Invites(true), &tokens())
                .unwrap();
            // Twice: the second join finds a room that was itself joined again.
            for _ in 0..2 {
                std::thread::sleep(Duration::from_millis(5));
                g.with(again, GuestRoom::revoked).unwrap();
                g.join_with(&link_to(again), "Sam", &Invites(true), &tokens())
                    .unwrap();
            }
            assert_eq!(rooms_of(&g), [ROOM, SECOND, NEW_ROOM]);
            let next = opened(&g.dir);
            next.connect_saved();
            assert_eq!(rooms_of(&next), [ROOM, SECOND, NEW_ROOM], "{again}");
        }
    }

    #[test]
    fn a_sign_in_retries_each_project_that_shut_the_guest_out_and_only_those() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        g.with(SECOND, GuestRoom::revoked).unwrap();
        let room = |i: usize| Arc::clone(&g.rooms.lock().unwrap()[i].room);
        let (first, second) = (room(0), room(1));
        g.signed_in();
        assert!(Arc::ptr_eq(&first, &room(0)));
        assert!(!Arc::ptr_eq(&second, &room(1)));
        assert!(g.views().iter().all(|v| !v.removed));
        assert_eq!(rooms_of(&g), [ROOM, SECOND]);
    }

    #[test]
    fn stop_reaches_every_joined_project_and_a_reconnect_brings_back_only_one_still_joined() {
        use crate::stop::Halt;
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        let stops = || -> Vec<bool> {
            let list = g.rooms.lock().unwrap();
            list.iter()
                .map(|l| l.stop.load(Ordering::Relaxed))
                .collect()
        };
        g.halt();
        assert_eq!(stops(), [true, true]);
        let second = g.dir.join(MORE).join(format!("{SECOND}.json"));
        let room = |i: usize| Arc::clone(&g.rooms.lock().unwrap()[i].room);
        let before = room(1);
        g.reconnect(&second);
        assert!(!Arc::ptr_eq(&before, &room(1)), "connected afresh");
        assert_eq!(stops(), [true, true], "and still stopped");
        assert_eq!(rooms_of(&g), [ROOM, SECOND]);
        let first = g.dir.join(FILE);
        let saved = std::fs::read(&first).unwrap();
        g.leave_with(ROOM, Arc::new(|_| Err("signed out".into())))
            .unwrap();
        assert_eq!(rooms_of(&g), [SECOND]);
        // As a Resume that read the file just before the leave removed it.
        std::fs::write(&first, saved).unwrap();
        g.reconnect(&first);
        assert_eq!(rooms_of(&g), [SECOND], "a reconnect can't bring it back");
    }

    #[test]
    fn resume_connects_every_stopped_project_again() {
        use crate::stop::Halt;
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        // The host removed them from both, so each connection ends before it reaches a relay.
        for id in [ROOM, SECOND] {
            g.with(id, |r| {
                r.j.removed = true;
                r.j.revoked = true;
                r.persist();
            })
            .unwrap();
        }
        let open = || -> Vec<(Arc<Mutex<GuestRoom>>, bool)> {
            let list = g.rooms.lock().unwrap();
            list.iter()
                .map(|l| (Arc::clone(&l.room), l.stop.load(Ordering::Relaxed)))
                .collect()
        };
        g.halt();
        let before = open();
        g.resume();
        g.settle();
        assert_eq!(rooms_of(&g), [ROOM, SECOND]);
        for ((old, was), (new, now)) in before.iter().zip(open()) {
            assert!(!Arc::ptr_eq(old, &new), "connected afresh");
            assert_eq!((*was, now), (true, false));
        }
    }

    #[test]
    fn a_changed_profile_is_told_to_every_joined_project() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        g.halted.store(false, Ordering::SeqCst);
        let mut told = Vec::new();
        for id in [ROOM, SECOND] {
            let (base, t) = http_once(204, "");
            g.with(id, |r| r.j.relay = base).unwrap();
            told.push((id, t));
        }
        g.profile_changed_with(Arc::new(|_| Ok("guest-tok".into())));
        for (id, t) in told {
            let req = t.join().unwrap();
            let want = format!("POST /api/rooms/{id}/profile-changed ");
            assert!(req.starts_with(&want), "{req}");
        }
    }

    #[test]
    fn a_busy_project_holds_up_no_other() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        let first = Arc::clone(&g.rooms.lock().unwrap()[0].room);
        let _busy = first.lock().unwrap();
        g.send(SECOND, "on time", None, None, None).unwrap();
        assert_eq!(outbox(&g, SECOND), ["on time"]);
        assert!(!g.hosts(ROOM) && g.mode_in(ROOM) == Mode::Guest);
    }

    #[test]
    fn signing_in_gives_a_room_that_shut_the_guest_out_another_try_but_not_a_deleted_one() {
        for (shut, again) in [
            (GuestRoom::revoked as fn(&mut GuestRoom), true),
            (GuestRoom::left_org, true),
            (GuestRoom::deleted, false),
        ] {
            let d = tempfile::tempdir().unwrap();
            let g = shut_out(d.path(), shut);
            let before = Arc::clone(&g.rooms.lock().unwrap()[0].room);
            g.signed_in();
            let now = Arc::clone(&g.rooms.lock().unwrap()[0].room);
            assert_eq!(!Arc::ptr_eq(&before, &now), again, "connected again");
            assert_eq!(!g.view("").unwrap().removed, again);
            let saved = load_first(&g.dir).unwrap().unwrap();
            assert_eq!(!saved.j.removed, again);
        }
    }

    #[test]
    fn revoked_still_marks_the_guest_removed_whoever_is_signed_in() {
        let (_d, g) = closed_by_relay("user_live", 4003, "revoked");
        assert!(g.j.removed);
        assert!(!g.view(Instant::now()).other_account);
    }

    #[test]
    fn the_next_hello_clears_the_other_account_note() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        g.unauthorized(Some("user_live"));
        assert!(g.view(Instant::now()).other_account);
        g.hello(true, None, None);
        assert!(!g.view(Instant::now()).other_account);
        // A real removal after it is only that.
        g.unauthorized(Some("user_live"));
        g.removed();
        let v = g.view(Instant::now());
        assert!(v.removed && !v.other_account);
    }

    #[test]
    fn unverified_token_user_reads_a_session_tokens_sub_and_nothing_else() {
        let t = token_for("user_2abc")("").unwrap();
        assert_eq!(unverified_token_user(&t).as_deref(), Some("user_2abc"));
        assert_eq!(unverified_token_user("guest-1"), None);
        assert_eq!(unverified_token_user("a.!!!.c"), None);
        assert_eq!(
            unverified_token_user("a.e30.c"),
            None,
            "an empty payload names no one"
        );
    }

    #[test]
    fn a_link_to_a_relay_yoke_doesnt_know_never_gets_the_sign_in() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(&d.path().join("host"));
        h.room.room = ROOM.into();
        h.room.relay = "https://evil.example".into();
        let link = secret_link(&h.room, "inv-secret");
        struct NoRedeem;
        impl Redeem for NoRedeem {
            fn redeem(
                &self,
                _: &Invite,
                _: &str,
                _: &str,
                _: bool,
            ) -> Result<(String, String), String> {
                panic!("redeemed at an unknown relay")
            }
        }
        let asked = Arc::new(AtomicBool::new(false));
        let a = Arc::clone(&asked);
        let token: crate::relay::Token = Arc::new(move |_| {
            a.store(true, Ordering::SeqCst);
            Ok("secret".into())
        });
        let err = join_first(
            &d.path().join("guest"),
            &link,
            "Sam",
            "https://relay-staging.yoke.is",
            &NoRedeem,
            &token,
        )
        .err()
        .unwrap();
        assert!(err.contains("evil.example"), "{err}");
        assert!(!asked.load(Ordering::SeqCst), "no token was fetched");
    }

    #[test]
    fn joining_asks_for_the_links_own_servers_sign_in_not_the_usual_ones() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(&d.path().join("host"));
        h.room.room = ROOM.into();
        h.room.relay = "https://relay-staging.yoke.is".into();
        join_first(
            &d.path().join("guest"),
            &secret_link(&h.room, "inv-secret"),
            "Sam",
            "https://yoke.is",
            &FakeRelay,
            &tokens_for("https://relay-staging.yoke.is"),
        )
        .unwrap();
    }

    #[test]
    fn a_guest_sees_the_project_named_in_the_invite_link() {
        let d = tempfile::tempdir().unwrap();
        let mut h = host_room(&d.path().join("host"));
        h.room.room = ROOM.into();
        h.room.relay = "https://relay.test".into();
        let join = |dir: &str, link: &str| {
            join_first(
                &d.path().join(dir),
                link,
                "Sam",
                "https://relay.test",
                &FakeRelay,
                &tokens(),
            )
            .unwrap()
            .project()
            .name
        };
        // A single-use link carries a token, a reusable one the key: both name the project.
        let single = invite_link(&h.room, "inv-secret", &crate::keywrap::new_token());
        for (kind, link) in [
            ("single", single),
            ("reusable", secret_link(&h.room, "inv-secret")),
        ] {
            let dir = |n: &str| format!("{kind}-{n}");
            let named = crate::room::invite_link_named(link.clone(), "Sparkle");
            assert_eq!(join(&dir("a"), &named), "Sparkle");
            // After a restart too: the name is kept with the room.
            let saved = load_first(&d.path().join(dir("a"))).unwrap().unwrap();
            assert_eq!(saved.project().name, "Sparkle");
            let named = crate::room::invite_link_named(link.clone(), "Site & co #1");
            assert_eq!(join(&dir("b"), &named), "Site & co #1");
            // No name, or one that doesn't read: the room still joins, under the generic name.
            assert_eq!(join(&dir("c"), &link), "Shared project");
            assert_eq!(join(&dir("d"), &format!("{link}&n=%ZZ")), "Shared project");
            assert_eq!(join(&dir("e"), &format!("{link}&n=%FF")), "Shared project");
            // `%+1` is no escape to the join page, so it isn't one here either.
            assert_eq!(
                join(&dir("f"), &format!("{link}&n=A%+1B")),
                "Shared project"
            );
        }
    }

    #[test]
    fn a_saved_room_on_a_relay_yoke_doesnt_know_is_not_connected() {
        let d = tempfile::tempdir().unwrap();
        // `pair` saves a room on https://relay.test, which isn't one of Yoke's relays.
        let _ = pair(d.path());
        let saved = load_first(&d.path().join("guest")).unwrap().unwrap();
        assert!(!crate::relay::trusted(
            &saved.j.relay,
            &crate::relay::base()
        ));
        let g = Guest::new(d.path().join("guest"));
        g.start(Arc::new(|_| {}), Arc::new(|| {}));
        assert!(g.view("").is_none(), "no connection, so no token sent");
    }

    #[test]
    fn a_room_joined_before_sign_in_is_not_reconnected() {
        let d = tempfile::tempdir().unwrap();
        let (_, g) = pair(d.path());
        let dir = d.path().join("guest");
        let mut old: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join(FILE)).unwrap()).unwrap();
        assert!(old.get("token").is_none(), "no token is saved now");
        drop(g);
        old["token"] = "old-guest-token".into();
        std::fs::write(dir.join(FILE), old.to_string()).unwrap();
        let err = load_first(&dir).err().unwrap().to_string();
        assert!(err.contains("before Yoke sign-in"), "{err}");
    }

    #[test]
    fn the_host_is_whoever_hello_names_not_a_frame_that_says_host() {
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        let mut seq = 0;
        let now = Instant::now();
        g.hello(true, Some("user_host"), None);
        for from in [HOST, "user_other"] {
            g.on_frame(relayed(vec![h.presence()], from, &mut seq)[0].clone(), now);
            assert!(g.host_seen.is_none(), "{from} isn't the host");
        }
        g.on_frame(
            relayed(vec![h.presence()], "user_host", &mut seq)[0].clone(),
            now,
        );
        assert!(g.host_seen.is_some());
        // A later hello that names no host keeps the one already known.
        g.hello(true, None, None);
        assert_eq!(g.j.host.as_deref(), Some("user_host"));
    }

    #[test]
    fn an_expired_token_reconnects_with_a_fresh_one_and_leaving_the_org_means_removed() {
        let d = tempfile::tempdir().unwrap();
        let (_, g) = pair(d.path());
        let room = Mutex::new(g);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", l.local_addr().unwrap());
        let stop = AtomicBool::new(false);
        let signed = std::thread::scope(|s| {
            let relay = s.spawn(|| {
                let a = stand_in(&l, |ws| close_with(ws, 4002, "token expired"));
                let b = stand_in(&l, |ws| close_with(ws, 4013, "identity unavailable"));
                assert!(!room.lock().unwrap().j.removed, "4002 and 4013 retry");
                let c = stand_in(&l, |ws| close_with(ws, 4004, "not a member"));
                // Stops a guest that wrongly reconnects, so the assert below says why.
                stop.store(true, Ordering::Relaxed);
                [a, b, c]
            });
            // `pair` used guest-1 to redeem; each connection gets a fresh token.
            let t = tokens();
            let _ = t("");
            run(&room, &t, &url, &stop, &|| {});
            relay.join().unwrap()
        });
        assert_eq!(signed, ["guest-2", "guest-3", "guest-4"]);
        let g = room.lock().unwrap();
        assert!(g.j.removed, "4004 ends the room");
        let v = g.view(Instant::now());
        assert!(v.left_org && !v.deleted, "and says why");
    }

    #[test]
    fn a_guest_the_host_removed_stops_and_is_told_so() {
        let d = tempfile::tempdir().unwrap();
        let (_, g) = pair(d.path());
        let room = Mutex::new(g);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", l.local_addr().unwrap());
        let stop = AtomicBool::new(false);
        std::thread::scope(|s| {
            let relay = s.spawn(|| {
                stand_in(&l, |ws| close_with(ws, 4003, "revoked"));
                // Stops a guest that wrongly reconnects, so the asserts below say why.
                std::thread::sleep(Duration::from_millis(1500));
                stop.store(true, Ordering::Relaxed);
            });
            let t = tokens();
            let _ = t("");
            run(&room, &t, &url, &stop, &|| {});
            relay.join().unwrap()
        });
        assert!(l.accept().is_err(), "the guest reconnected");
        let v = room.lock().unwrap().view(Instant::now());
        assert!(v.removed && v.revoked && !v.left_org && !v.deleted);
    }

    #[test]
    fn a_deleted_room_ends_for_the_guest_without_reconnecting() {
        let d = tempfile::tempdir().unwrap();
        let (_, g) = pair(d.path());
        let room = Mutex::new(g);
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://{}/ws", l.local_addr().unwrap());
        let stop = AtomicBool::new(false);
        std::thread::scope(|s| {
            let relay = s.spawn(|| {
                stand_in(&l, |ws| close_with(ws, 4005, "room deleted"));
                // Stops a guest that wrongly reconnects, so the asserts below say why.
                std::thread::sleep(Duration::from_millis(1500));
                stop.store(true, Ordering::Relaxed);
            });
            let t = tokens();
            let _ = t("");
            run(&room, &t, &url, &stop, &|| {});
            relay.join().unwrap()
        });
        assert!(l.accept().is_err(), "the guest reconnected");
        let g = room.lock().unwrap();
        assert!(g.j.removed && g.j.deleted, "4005 ends the room");
        assert!(g.view(Instant::now()).deleted);
    }

    #[test]
    fn a_full_room_quota_is_explained_in_the_relays_words() {
        let tok: crate::relay::Token = Arc::new(|_| Ok("host-tok".into()));
        let (base, t) = http_once(
            403,
            r#"{"error":"room_quota","message":"You've reached 50 shared projects. Stop sharing one you no longer use to share another."}"#,
        );
        let err = crate::relay::create(&base, &tok, "org_1").unwrap_err();
        t.join().unwrap();
        assert_eq!(
            err,
            "You've reached 50 shared projects. Stop sharing one you no longer use to share another."
        );
        // A relay that gives no words still gets plain ones.
        let (base, t) = http_once(403, r#"{"error":"room_quota"}"#);
        let err = crate::relay::create(&base, &tok, "org_1").unwrap_err();
        t.join().unwrap();
        assert_eq!(err, crate::relay::ROOM_QUOTA);
    }

    #[test]
    fn a_room_that_cant_be_listed_or_deleted_says_what_kind_of_failure_it_was() {
        const ID: &str = "0123456789abcdef0123456789abcdef";
        let tok: crate::relay::Token = Arc::new(|_| Ok("host-tok".into()));
        for (code, body, kind) in [
            (401, "{}", "refused"),
            (403, r#"{"error":"host_only"}"#, "refused"),
            (403, r#"{"error":"not_member"}"#, "refused"),
            (409, r#"{"error":"tasks_on_server"}"#, "refused"),
            (429, "{}", "refused"),
            (500, "{}", "passing"),
            (503, "{}", "passing"),
            (404, r#"{"error":"no_route"}"#, "passing"),
        ] {
            let (base, t) = http_once(code, body);
            let e = crate::relay::delete_room(&base, &tok, ID).unwrap_err();
            t.join().unwrap();
            assert_eq!(<&str>::from(e.kind), kind, "{code} {body}");
        }
        let (base, t) = http_once(200, "not json");
        let e = crate::relay::owned_rooms(&base, &tok).unwrap_err();
        t.join().unwrap();
        assert_eq!(<&str>::from(e.kind), "passing");

        // Nothing listens there: with no sign-in, it is never asked.
        let nowhere = "http://127.0.0.1:1";
        for (why, kind, message) in [
            (
                "signed out; sign in again",
                "signed_out",
                "signed out; sign in again",
            ),
            (
                "sign-in failed: couldn't reach Clerk (Dns)",
                "sign_in_unreachable",
                "Yoke can't reach its sign-in service. Check your connection, then try again.",
            ),
            (
                "sign-in failed: Keychain read failed (-25300)",
                "refused",
                "Yoke couldn't use your saved sign-in. Try again; if it keeps failing, use Report a problem.",
            ),
            (
                "sign-in refused: invalid_client",
                "refused",
                "Yoke couldn't use your saved sign-in. Try again; if it keeps failing, use Report a problem.",
            ),
        ] {
            let tok: crate::relay::Token = Arc::new(move |_| Err(why.into()));
            for e in [
                crate::relay::delete_room(nowhere, &tok, ID).unwrap_err(),
                crate::relay::owned_rooms(nowhere, &tok).unwrap_err(),
            ] {
                assert_eq!((<&str>::from(e.kind), e.message.as_str()), (kind, message));
            }
        }
        let e = crate::relay::delete_room(nowhere, &tok, ID).unwrap_err();
        assert_eq!(<&str>::from(e.kind), "passing");
    }

    #[test]
    fn the_host_lists_and_deletes_its_rooms() {
        let tok: crate::relay::Token = Arc::new(|_| Ok("host-tok".into()));
        let (base, t) = http_once(
            200,
            r#"{"rooms":[{"room":"0123456789abcdef0123456789abcdef","org":"org_1","kind":"project","created":5}],"quota":50}"#,
        );
        let got = crate::relay::owned_rooms(&base, &tok).unwrap();
        let req = t.join().unwrap();
        assert!(req.starts_with("GET /api/rooms "), "{req}");
        assert!(req.contains("Authorization: Bearer host-tok\r\n"), "{req}");
        assert_eq!(got.quota, 50);
        assert_eq!(got.rooms[0].room, "0123456789abcdef0123456789abcdef");
        let (base, t) = http_once(204, "");
        crate::relay::delete_room(&base, &tok, "0123456789abcdef0123456789abcdef").unwrap();
        let req = t.join().unwrap();
        assert!(
            req.starts_with("DELETE /api/rooms/0123456789abcdef0123456789abcdef "),
            "{req}"
        );
        // Already gone is fine; an id that isn't one never reaches the relay.
        let (base, t) = http_once(404, r#"{"error":"no_room"}"#);
        crate::relay::delete_room(&base, &tok, "0123456789abcdef0123456789abcdef").unwrap();
        t.join().unwrap();
        assert!(crate::relay::delete_room(&base, &tok, "../members").is_err());
    }

    /// A one-request HTTP stand-in: answers `status` and `body`, and returns the request it read.
    fn http_once(status: u16, body: &'static str) -> (String, std::thread::JoinHandle<String>) {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let t = std::thread::spawn(move || {
            use std::io::{BufRead, Read, Write};
            let (tcp, _) = l.accept().unwrap();
            let mut r = std::io::BufReader::new(tcp);
            let mut head = String::new();
            loop {
                let mut line = String::new();
                r.read_line(&mut line).unwrap();
                head.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let len = head
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("content-length: ")
                        .map(|v| v.trim().parse::<usize>().unwrap())
                })
                .unwrap_or(0);
            let mut b = vec![0; len];
            r.read_exact(&mut b).unwrap();
            write!(
                r.get_mut(),
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            head + &String::from_utf8(b).unwrap()
        });
        (base, t)
    }

    #[test]
    fn a_refused_sign_in_on_redeem_reads_as_the_sign_in_again_message() {
        let (base, t) = http_once(401, r#"{"error":"unauthorized"}"#);
        let invite = Invite {
            relay: base,
            room: ROOM.into(),
            key: None,
            token: None,
            secret: "inv".into(),
            name: String::new(),
        };
        let got = RelayRedeem.redeem(&invite, "typed", "tok-1", false);
        t.join().unwrap();
        assert_eq!(got, Err(REDEEM_SIGN_IN_REFUSED.to_string()));
    }

    #[test]
    fn a_room_that_fails_on_redeem_is_named_not_blamed_on_sign_in() {
        for (body, want) in [
            (
                r#"{"error":"room_unavailable"}"#,
                crate::relay::ROOM_UNAVAILABLE,
            ),
            (
                r#"{"error":"identity_unavailable"}"#,
                "Yoke's sign-in service can't be reached right now. Try again in a minute.",
            ),
        ] {
            let (base, t) = http_once(503, body);
            let invite = Invite {
                relay: base,
                room: ROOM.into(),
                key: None,
                token: None,
                secret: "inv".into(),
                name: String::new(),
            };
            let got = RelayRedeem.redeem(&invite, "typed", "tok-1", false);
            t.join().unwrap();
            assert_eq!(got, Err(want.to_string()));
        }
    }

    #[test]
    fn redeeming_signs_in_with_clerk_and_explains_a_non_member() {
        let invite = |relay: &str| Invite {
            relay: relay.into(),
            room: ROOM.into(),
            key: None,
            token: None,
            secret: "inv".into(),
            name: String::new(),
        };
        let (base, t) = http_once(
            201,
            r#"{"member":"user_ann","name":"Ann Lee","email":"a@x"}"#,
        );
        let got = RelayRedeem.redeem(&invite(&base), "typed", "tok-1", false);
        let req = t.join().unwrap();
        assert_eq!(got, Ok(("user_ann".into(), "Ann Lee".into())));
        assert!(
            req.starts_with(&format!("POST /api/rooms/{ROOM}/redeem ")),
            "{req}"
        );
        assert!(req.contains("Authorization: Bearer tok-1\r\n"), "{req}");
        assert!(req.contains(r#""invite":"inv""#), "{req}");
        let (base, t) = http_once(403, r#"{"error":"not_member"}"#);
        let err = RelayRedeem
            .redeem(&invite(&base), "typed", "tok-1", false)
            .unwrap_err();
        t.join().unwrap();
        assert_eq!(err, NOT_LET_IN);
    }

    #[test]
    fn joining_says_it_can_ask_for_a_name_and_a_refusal_for_none_reads_as_words() {
        let invite = |relay: &str| Invite {
            relay: relay.into(),
            room: ROOM.into(),
            key: None,
            token: None,
            secret: "inv".into(),
            name: String::new(),
        };
        let (base, t) = http_once(409, r#"{"error":"name_needed"}"#);
        let got = RelayRedeem.redeem(&invite(&base), "", "tok", true);
        let req = t.join().unwrap();
        assert_eq!(got, Err(NAME_NEEDED.to_string()));
        assert!(req.contains(r#""asks_name":true"#), "{req}");
        let (base, t) = http_once(201, r#"{"member":"user_ann","name":"Ann Lee"}"#);
        RelayRedeem
            .redeem(&invite(&base), "", "tok", false)
            .unwrap();
        let req = t.join().unwrap();
        assert!(!req.contains("asks_name"), "{req}");
    }

    /// A room shared before project-only guests checks the host's Clerk organization, so a guest
    /// outside it gets `not_member`: the words name the fix the host has, never a team.
    #[test]
    fn a_legacy_rooms_refusal_and_the_relays_other_answers_read_as_plain_words() {
        let invite = |relay: &str| Invite {
            relay: relay.into(),
            room: ROOM.into(),
            key: None,
            token: None,
            secret: "inv".into(),
            name: String::new(),
        };
        let said = |status, body| {
            let (base, t) = http_once(status, body);
            let err = RelayRedeem
                .redeem(&invite(&base), "", "tok", false)
                .unwrap_err();
            t.join().unwrap();
            err
        };
        let legacy = said(403, r#"{"error":"not_member"}"#);
        assert!(legacy.contains("share the project again"), "{legacy}");
        assert!(
            !legacy.contains("team") && !legacy.contains("organization"),
            "{legacy}"
        );
        assert!(said(403, r#"{"error":"removed"}"#).contains("removed you"));
        assert!(said(409, r#"{"error":"is_host"}"#).contains("your own project"));
        assert!(said(429, r#"{"error":"rate_limited"}"#).contains("Wait a minute"));
        for (status, body) in [
            (409, r#"{"error":"conflict"}"#),
            (500, "{}"),
            (502, "<html>"),
        ] {
            let err = said(status, body);
            assert_eq!(err, JOIN_FAILED, "{status}");
        }
        let err = RelayRedeem
            .redeem(&invite("http://127.0.0.1:9"), "", "tok", false)
            .unwrap_err();
        assert!(
            err.contains("can't reach") && !err.contains("127.0.0.1"),
            "{err}"
        );
    }

    #[test]
    fn leaving_tells_the_room_as_the_signed_in_guest() {
        let (base, t) = http_once(204, "");
        let tok: crate::relay::Token = Arc::new(|_| Ok("guest-tok".into()));
        let got = crate::relay::leave_room(&base, &tok, ROOM, None);
        let req = t.join().unwrap();
        assert_eq!(got, Ok(crate::relay::LeaveRoom::Left));
        assert!(
            !req.contains("\"membership\""),
            "an unknown saved id stays omitted: {req}"
        );
        assert!(
            req.starts_with(&format!("POST /api/rooms/{ROOM}/leave ")),
            "{req}"
        );
        assert!(req.contains("Authorization: Bearer guest-tok\r\n"), "{req}");
    }

    #[test]
    fn a_changed_profile_is_told_to_the_joined_room_as_the_signed_in_guest() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        let (base, t) = http_once(204, "");
        room.j.relay = base;
        let g = Guest::new(d.path().join("guest"));
        g.put(room);
        g.profile_changed_with(Arc::new(|_| Ok("guest-tok".into())));
        let req = t.join().unwrap();
        assert!(
            req.starts_with(&format!("POST /api/rooms/{ROOM}/profile-changed ")),
            "{req}"
        );
        assert!(req.contains("Authorization: Bearer guest-tok\r\n"), "{req}");
    }

    #[test]
    fn a_changed_profile_tells_no_one_while_everything_is_stopped() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        room.j.relay = format!("http://{}", listener.local_addr().unwrap());
        let g = Guest::new(d.path().join("guest"));
        g.put(room);
        g.halted.store(true, Ordering::SeqCst);
        g.profile_changed_with(Arc::new(|_| Ok("guest-tok".into())));
        let asked = listener.accept();
        assert!(
            matches!(&asked, Err(e) if e.kind() == io::ErrorKind::WouldBlock),
            "{asked:?}"
        );
    }

    #[test]
    fn a_room_is_created_for_the_signed_in_org() {
        let (base, t) = http_once(
            201,
            r#"{"room":"0123456789abcdef0123456789abcdef","org":"org_1"}"#,
        );
        let tok: crate::relay::Token = Arc::new(|_| Ok("host-tok".into()));
        let got = crate::relay::create(&base, &tok, "org_1");
        let req = t.join().unwrap();
        assert_eq!(got, Ok("0123456789abcdef0123456789abcdef".into()));
        assert!(req.starts_with("POST /api/rooms "), "{req}");
        assert!(req.contains("Authorization: Bearer host-tok\r\n"), "{req}");
        assert!(req.contains(r#""org":"org_1""#), "{req}");
        let (base, t) = http_once(403, r#"{"error":"not_member"}"#);
        let err = crate::relay::create(&base, &tok, "org_1").unwrap_err();
        t.join().unwrap();
        assert_eq!(err, crate::relay::NOT_MEMBER);
        assert!(!err.contains("team"), "{err}");
    }

    #[test]
    fn membership_leave_names_the_join_before_waiting_for_sign_in_and_a_second_press_works() {
        for _ in 0..20 {
            use std::io::Write;
            let d = tempfile::tempdir().unwrap();
            let (_, mut room) = pair(d.path());
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            room.j.relay = format!("http://{}", listener.local_addr().unwrap());
            let mut saved = serde_json::to_value(&room.j).unwrap();
            saved["membership"] = "1".repeat(32).into();
            std::fs::write(&room.path, serde_json::to_vec(&saved).unwrap()).unwrap();
            let room = GuestRoom::load(&room.dir, &room.path).unwrap().unwrap();
            let g = Guest::new(d.path().join("guest"));
            g.put(room);
            let current = Arc::new(Mutex::new("1".repeat(32)));
            let stop = Arc::new(AtomicBool::new(false));
            let server = {
                let current = Arc::clone(&current);
                let stop = Arc::clone(&stop);
                std::thread::spawn(move || {
                    let mut bodies = Vec::new();
                    let until = Instant::now() + Duration::from_secs(10);
                    while !stop.load(Ordering::SeqCst) && Instant::now() < until {
                        let Ok((mut tcp, _)) = listener.accept() else {
                            std::thread::sleep(Duration::from_millis(2));
                            continue;
                        };
                        tcp.set_nonblocking(false).unwrap();
                        tcp.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                        let request = crate::relay::read_whole(&mut tcp);
                        let body = request.split_once("\r\n\r\n").unwrap().1;
                        let named: serde_json::Value =
                            serde_json::from_str(body).unwrap_or_default();
                        let now = current.lock().unwrap().clone();
                        let (status, answer) = if named["membership"] == now {
                            ("204 No Content", String::new())
                        } else if named["membership"].is_string() {
                            (
                                "409 Conflict",
                                serde_json::json!({"error":"joined_again", "membership":now})
                                    .to_string(),
                            )
                        } else {
                            // An older client does not name its join and the relay takes its leave.
                            ("204 No Content", String::new())
                        };
                        bodies.push(named);
                        tcp.write_all(crate::relay::json_reply(status, &answer).as_bytes())
                            .unwrap();
                    }
                    bodies
                })
            };
            let (entered, asked) = mpsc::channel();
            let (release, held) = mpsc::channel();
            let held = Mutex::new(held);
            let first = AtomicBool::new(true);
            let token: crate::relay::Token = Arc::new(move |_| {
                if first.swap(false, Ordering::SeqCst) {
                    entered.send(()).unwrap();
                    held.lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5))
                        .unwrap();
                }
                Ok("guest-tok".into())
            });
            let (refused, kept, second) = std::thread::scope(|s| {
                let leaving = s.spawn(|| g.leave_with(ROOM, Arc::clone(&token)));
                asked.recv_timeout(Duration::from_secs(5)).unwrap();
                *current.lock().unwrap() = "2".repeat(32);
                release.send(()).unwrap();
                let refused = leaving.join().unwrap();
                let kept = g.view(ROOM).is_some();
                let second = if refused.is_err() {
                    Some(g.leave_with(ROOM, Arc::clone(&token)))
                } else {
                    None
                };
                (refused, kept, second)
            });
            stop.store(true, Ordering::SeqCst);
            let bodies = server.join().unwrap();
            assert_eq!(refused, Err(super::JOINED_AGAIN.into()));
            assert!(kept, "a refused leave keeps this project open");
            assert_eq!(second, Some(Ok(())));
            assert_eq!(
                bodies,
                [
                    serde_json::json!({"membership":"1".repeat(32)}),
                    serde_json::json!({"membership":"2".repeat(32)})
                ]
            );
            assert!(g.view(ROOM).is_none());
        }
    }

    #[test]
    fn membership_joining_keeps_the_relay_membership_for_a_later_leave() {
        let (base, request) = http_once(
            201,
            r#"{"member":"m1","name":"Sam","membership":"0123456789abcdef0123456789abcdef"}"#,
        );
        let d = tempfile::tempdir().unwrap();
        let key = RoomKey::random().encode();
        let link = format!("{base}/join/{ROOM}#k={key}&i=inv");
        let token: crate::relay::Token = Arc::new(|_| Ok("fake-token".into()));
        let room = join_first(d.path(), &link, "Sam", &base, &RelayRedeem, &token).unwrap();
        request.join().unwrap();
        assert_eq!(
            serde_json::to_value(&room.j).unwrap()["membership"],
            "0123456789abcdef0123456789abcdef"
        );
        let restored = GuestRoom::load(d.path(), &room.path).unwrap().unwrap();
        assert_eq!(
            serde_json::to_value(&restored.j).unwrap()["membership"],
            "0123456789abcdef0123456789abcdef"
        );
    }

    #[test]
    fn leave_tells_the_room_and_forgets_it_even_when_the_relay_refuses() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        let (base, t) = http_once(500, r#"{"error":"down"}"#);
        room.j.relay = base;
        let g = Guest::new(d.path().join("guest"));
        assert_eq!(g.mode(), Mode::Guest);
        g.put(room);
        g.leave_with(ROOM, Arc::new(|_| Ok("guest-tok".into())))
            .unwrap();
        // A folder that never hosted goes back to choosing.
        assert_eq!(g.mode(), Mode::Fresh);
        let req = t.join().unwrap();
        assert!(
            req.starts_with(&format!("POST /api/rooms/{ROOM}/leave ")),
            "{req}"
        );
        assert!(req.contains("Authorization: Bearer guest-tok\r\n"), "{req}");
        assert!(g.view("").is_none());
        assert!(!d.path().join("guest").join(FILE).exists());
    }

    #[test]
    fn shared_item_link_needs_the_admitted_guest_in_the_matching_room() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        room.j.admitted = true;
        let g = Guest::new(d.path().join("guest"));
        g.halted.store(true, Ordering::SeqCst);
        g.connect(room);

        assert!(g.may_open_shared_item(ROOM, "m1"));
        assert!(!g.may_open_shared_item(ROOM, "another-account"));
        assert!(!g.may_open_shared_item("another-room", "m1"));
        g.with(ROOM, |r| r.j.admitted = false).unwrap();
        assert!(!g.may_open_shared_item(ROOM, "m1"));
        g.with(ROOM, |r| {
            r.j.admitted = true;
            r.j.removed = true;
        })
        .unwrap();
        assert!(!g.may_open_shared_item(ROOM, "m1"));
    }

    #[test]
    fn the_stop_disconnects_the_guest_without_leaving() {
        use crate::stop::Halt;
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        // Nothing listens here, so the test reaches no relay.
        room.j.relay = "http://127.0.0.1:9".into();
        let g = Guest::new(d.path().join("guest"));
        g.connect(room);
        let stop = |g: &Guest| {
            let list = g.rooms.lock().unwrap();
            list.first().map(|l| l.stop.load(Ordering::Relaxed))
        };
        assert_eq!(stop(&g), Some(false));
        g.halt();
        assert_eq!(stop(&g), Some(true), "disconnected");
        assert!(g.view("").is_some(), "not left: the room is still read");
        assert!(
            d.path().join("guest").join(FILE).exists(),
            "its key and outbox are kept"
        );
        // A connection made while stopped doesn't run.
        let (_, again) = pair(&d.path().join("second"));
        g.connect(again);
        assert_eq!(stop(&g), Some(true));
    }

    #[test]
    fn leaving_a_room_tells_the_relay_and_keeps_hosting() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        let (base, t) = http_once(200, "{}");
        room.j.relay = base;
        let dir = d.path().join("guest");
        choose_host(&dir).unwrap();
        let g = Guest::new(dir);
        assert_eq!(g.mode(), Mode::Host);
        g.put(room);
        g.leave_with(ROOM, Arc::new(|_| Ok("guest-tok".into())))
            .unwrap();
        t.join().unwrap();
        assert_eq!(g.mode(), Mode::Host);
    }

    #[test]
    fn the_global_stop_disconnects_a_joined_room() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        // Nothing listens here, so the test reaches no relay.
        room.j.relay = "http://127.0.0.1:9".into();
        let g = Arc::new(Guest::new(d.path().join("guest")));
        g.connect(room);
        let stop = Arc::new(crate::stop::Stop::load(&d.path().join("stop")));
        stop.govern(Arc::clone(&g) as Arc<dyn crate::stop::Halt>);
        stop.stop("key");
        assert!(g.rooms.lock().unwrap()[0].stop.load(Ordering::Relaxed));
    }

    #[test]
    fn an_invalid_invite_leaves_the_host_and_its_disk_state_alone() {
        let d = tempfile::tempdir().unwrap();
        choose_host(d.path()).unwrap();
        let g = Guest::new(d.path().to_path_buf());
        assert_eq!(g.mode(), Mode::Host);
        // An invalid room id is refused before asking the relay.
        let e = g.join("https://relay.test/join/room#k=key&s=secret", "Sam");
        assert!(e.unwrap_err().starts_with("That isn't a Yoke invite link."));
        assert_eq!(g.mode(), Mode::Host);
        assert!(g.rooms.lock().unwrap().is_empty());
        assert!(!d.path().join(FILE).exists());
    }

    #[test]
    fn a_host_with_an_unreadable_joined_room_still_launches_as_host() {
        let d = tempfile::tempdir().unwrap();
        choose_host(d.path()).unwrap();
        std::fs::write(d.path().join("projects.json"), "[]").unwrap();
        std::fs::write(d.path().join(FILE), "{}").unwrap();
        assert_eq!(launch_mode(d.path()), Mode::Host);
    }

    #[test]
    fn hosting_sets_an_unreadable_room_aside() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join(FILE), "{torn").unwrap();
        let g = Guest::new(d.path().to_path_buf());
        g.start(Arc::new(|_| {}), Arc::new(|| {}));
        assert!(g.view("").is_none());
        g.choose_host().unwrap();
        assert_eq!((g.mode(), launch_mode(d.path())), (Mode::Host, Mode::Host));
        assert!(d.path().join("guest.unreadable.json").exists());
    }

    #[test]
    fn joining_never_writes_over_a_saved_room_that_couldnt_be_opened() {
        let d = tempfile::tempdir().unwrap();
        drop(in_two(d.path()));
        let dir = d.path().join("guest");
        let more = dir.join(MORE).join(format!("{SECOND}.json"));
        // The first can't be read, and the second opens.
        std::fs::write(dir.join(FILE), "{torn").unwrap();
        let mut second: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&more).unwrap()).unwrap();
        second["relay"] = crate::relay::base().into();
        std::fs::write(&more, second.to_string()).unwrap();
        let g = opened(&dir);
        g.connect_saved();
        assert_eq!(rooms_of(&g), [SECOND]);
        g.join_with(&link_to(NEW_ROOM), "Sam", &Invites(true), &tokens())
            .unwrap();
        assert_eq!(rooms_of(&g), [SECOND, NEW_ROOM]);
        assert_eq!(std::fs::read_to_string(dir.join(FILE)).unwrap(), "{torn");
        // Nor one in the file the new room would be named for.
        g.leave_with(NEW_ROOM, tokens()).unwrap();
        let named = dir.join(MORE).join(format!("{NEW_ROOM}.json"));
        std::fs::write(&named, "{torn too").unwrap();
        g.join_with(&link_to(NEW_ROOM), "Sam", &Invites(true), &tokens())
            .unwrap();
        assert_eq!(std::fs::read_to_string(&named).unwrap(), "{torn too");
        assert_eq!(rooms_of(&g), [SECOND, NEW_ROOM]);
        // Readable again, a room joined anew meanwhile comes back as it was joined last.
        g.with(SECOND, |r| r.queue("written since", None))
            .unwrap()
            .unwrap();
        second["outbox"] = serde_json::json!([]);
        second["joined_at"] = 1.into();
        std::fs::write(dir.join(FILE), second.to_string()).unwrap();
        let again = opened(&dir);
        again.connect_saved();
        assert_eq!(outbox(&again, SECOND), ["written since"]);
        assert!(!dir.join(FILE).exists(), "the older one is set aside");
    }

    /// The saved room in `path`, with `relay` as the one it is on.
    fn put_on(path: &Path, relay: &str) -> String {
        let mut j: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        j["relay"] = relay.into();
        std::fs::write(path, j.to_string()).unwrap();
        j.to_string()
    }

    /// A Mac in two projects, opened again when the first one's relay isn't trusted: only the
    /// second opens.
    fn first_untrusted(d: &Path) -> (Guest, PathBuf, String) {
        drop(in_two(d));
        let dir = d.join("guest");
        let text = put_on(&dir.join(FILE), "https://relay.example");
        let second = dir.join(MORE).join(format!("{SECOND}.json"));
        put_on(&second, &crate::relay::base());
        let g = opened(&dir);
        g.connect_saved();
        assert_eq!(rooms_of(&g), [SECOND]);
        (g, dir, text)
    }

    #[test]
    fn a_project_that_didnt_open_this_time_survives_joining_and_leaving_another() {
        let d = tempfile::tempdir().unwrap();
        let (g, dir, text) = first_untrusted(d.path());
        g.join_with(&link_to(NEW_ROOM), "Sam", &Invites(true), &tokens())
            .unwrap();
        g.leave_with(NEW_ROOM, tokens()).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join(FILE)).unwrap(), text);
        put_on(&dir.join(FILE), &crate::relay::base());
        let again = opened(&dir);
        again.connect_saved();
        assert_eq!(rooms_of(&again), [ROOM, SECOND]);
    }

    #[test]
    fn a_project_joined_again_then_left_leaves_no_older_copy() {
        let d = tempfile::tempdir().unwrap();
        let (g, dir, text) = first_untrusted(d.path());
        g.join_with(&link_to(ROOM), "Sam", &Invites(true), &tokens())
            .unwrap();
        let aside = dir.join(UNOPENED).join(FILE);
        assert_eq!(std::fs::read_to_string(&aside).unwrap(), text);
        assert!(!dir.join(FILE).exists());
        // Another project's copy, and one of this project's from a newer Yoke, which can't be opened.
        let other = dir.join(UNOPENED).join("other.json");
        std::fs::write(
            &other,
            text.replace(ROOM, NEW_ROOM)
                .replace("\"key\":\"", "\"key\":\"x"),
        )
        .unwrap();
        std::fs::write(dir.join(FILE), format!(r#"{{"room":"{ROOM}","v":9}}"#)).unwrap();
        // And one from when this Mac started hosting.
        std::fs::write(dir.join(UNREADABLE), &text).unwrap();
        g.leave_with(ROOM, tokens()).unwrap();
        assert!(!aside.exists(), "its key is forgotten with it");
        assert!(!dir.join(UNREADABLE).exists());
        assert!(!dir.join(FILE).exists());
        assert!(other.exists());
        let again = opened(&dir);
        again.connect_saved();
        assert_eq!(rooms_of(&again), [SECOND]);
    }

    #[test]
    fn leaving_while_the_same_room_is_joined_again_keeps_the_new_join() {
        for works in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let g = in_two(d.path());
            g.with(SECOND, |r| r.revoked()).unwrap();
            let (path, old) = g.open_rooms().pop().unwrap();
            let key = RoomKey::random().encode();
            let link = format!("yoke://join/{SECOND}#k={key}&i=s");
            let (asked_tx, asked) = mpsc::channel();
            let (go, go_rx) = mpsc::channel();
            std::thread::scope(|s| {
                let joining = s.spawn(|| {
                    let held = Held(asked_tx, Mutex::new(go_rx), Invites(works));
                    g.join_with(&link, "Sam", &held, &tokens())
                });
                asked.recv().unwrap();
                // Leave has begun and gets no further than the old room until the join is saved.
                let busy = old.lock().unwrap();
                let leaving = s.spawn(|| g.leave_with(SECOND, tokens()));
                std::thread::sleep(Duration::from_millis(300));
                go.send(()).unwrap();
                if works {
                    assert!(joining.join().unwrap().is_ok());
                    drop(busy);
                } else {
                    // The join that failed puts the old room back first.
                    drop(busy);
                    assert!(joining.join().unwrap().is_err());
                }
                let refused = works.then_some(super::JOINED_AGAIN.to_string());
                assert_eq!(leaving.join().unwrap().err(), refused);
            });
            assert_eq!(path.exists(), works, "works: {works}");
            let again = opened(&g.dir);
            again.connect_saved();
            for g in [&g, &again] {
                if works {
                    assert_eq!(rooms_of(g), [ROOM, SECOND]);
                    let saved = g.with(SECOND, |r| (r.j.key.clone(), r.j.removed));
                    assert_eq!(saved.unwrap(), (key.clone(), false));
                } else {
                    assert_eq!(rooms_of(g), [ROOM]);
                }
            }
        }
    }

    #[test]
    fn leaving_keeps_the_file_of_the_same_project_being_joined_meanwhile() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        let more = d.path().join("guest").join(MORE);
        let (was, new) = (
            more.join(format!("{SECOND}.json")),
            more.join("joining.json"),
        );
        // The project's new room, joined by its new link: saved, and not open yet.
        let joining = g.joining.lock().unwrap();
        let text = std::fs::read_to_string(&was).unwrap();
        std::fs::write(&new, text.replace(SECOND, NEW_ROOM)).unwrap();
        std::thread::scope(|s| {
            let leaving = s.spawn(|| g.leave_with(SECOND, tokens()));
            std::thread::sleep(Duration::from_millis(200));
            assert!(was.exists() && new.exists(), "Leave waits for the join");
            let room = GuestRoom::load(&d.path().join("guest"), &new).unwrap();
            g.put(room.unwrap());
            drop(joining);
            leaving.join().unwrap().unwrap();
        });
        assert!(new.exists() && !was.exists());
        assert_eq!(rooms_of(&g), [ROOM, NEW_ROOM]);
    }

    #[test]
    fn leaving_a_project_that_moved_deletes_copies_from_the_room_it_was() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        let dir = d.path().join("guest");
        let was = g.with(ROOM, |r| r.path.clone()).unwrap();
        let aside = dir.join(UNOPENED).join(FILE);
        std::fs::create_dir_all(dir.join(UNOPENED)).unwrap();
        std::fs::copy(was, &aside).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        assert!(aside.exists());
        g.leave_with(NEW_ROOM, tokens()).unwrap();
        assert!(!aside.exists());
    }

    #[test]
    fn modes_follow_what_is_on_disk() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(launch_mode(d.path()), Mode::Fresh);
        std::fs::write(d.path().join("projects.json"), "[]").unwrap();
        assert_eq!(
            launch_mode(d.path()),
            Mode::Host,
            "a single-player install stays a host"
        );
        let e = tempfile::tempdir().unwrap();
        choose_host(e.path()).unwrap();
        assert_eq!(launch_mode(e.path()), Mode::Host);
        let (_, g) = pair(e.path());
        assert_eq!(launch_mode(&e.path().join("guest")), Mode::Guest);
        drop(g);
    }

    /// The room `pair` joined under `d`, saved as from this app's own relay, so a restart opens it.
    fn joined_room(d: &Path) -> GuestRoom {
        let (_, mut room) = pair(d);
        room.j.relay = crate::relay::base();
        room.save().unwrap();
        room
    }

    /// Yoke opened on `dir`. It is stopped, so a room opens without a connection.
    fn opened(dir: &Path) -> Guest {
        let g = Guest::new(dir.to_path_buf());
        crate::stop::Halt::halt(&g);
        g
    }

    /// A Mac with projects of its own that joined a room, and the folder it keeps them in.
    pub(crate) fn host_that_joined(d: &Path) -> (Guest, PathBuf) {
        let room = joined_room(d);
        let dir = d.join("guest");
        std::fs::write(dir.join("projects.json"), "[]").unwrap();
        // As before the join: no room is saved yet.
        std::fs::remove_file(dir.join(FILE)).unwrap();
        let g = opened(&dir);
        assert_eq!(g.mode(), Mode::Host);
        room.save().unwrap();
        g.connect(room);
        (g, dir)
    }

    /// A Mac with no projects of its own that joined a room, and the folder it keeps them in.
    pub(crate) fn guest_that_joined(d: &Path) -> (Guest, PathBuf) {
        let room = joined_room(d);
        let dir = d.join("guest");
        assert!(!dir.join("projects.json").exists());
        let g = opened(&dir);
        g.connect(room);
        assert_eq!(g.mode_in(ROOM), Mode::Guest);
        (g, dir)
    }

    /// What a refresh and a picture cost an invited person's window, on a chat of 64 pictures as
    /// large as sharing lets them be.
    #[test]
    fn a_joined_rooms_refresh_moves_no_picture_until_the_window_asks_for_one() {
        let picture = |n: usize| {
            // A PNG's header for 1600 by 900, then filler: only the header is read.
            let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x06\x40\0\0\x03\x84".to_vec();
            png.resize(97_500, n as u8);
            use base64::Engine as _;
            let body = base64::engine::general_purpose::STANDARD.encode(png);
            format!("data:image/png;base64,{body}")
        };
        let d = tempfile::tempdir().unwrap();
        for (g, _) in [
            guest_that_joined(&d.path().join("guest-only")),
            host_that_joined(&d.path().join("also-hosts")),
        ] {
            g.with(ROOM, |r| {
                for n in 0..64 {
                    let text = format!("Shot {n}\n![shot]({})", picture(n));
                    r.j.events
                        .insert(n as u64 + 5, said(&format!("s{n}"), &text));
                }
            })
            .unwrap();
            let inline = serde_json::to_string(&g.with(ROOM, |r| r.thread()).unwrap()).unwrap();
            assert!(inline.len() > 8_000_000, "{}", inline.len());
            let events = g.window_thread(ROOM).unwrap();
            let refresh = serde_json::to_string(&crate::chat::Polled::whole(events)).unwrap();
            assert!(refresh.len() < 20_000, "{}", refresh.len());
            assert!(!refresh.contains("base64"));
            for n in 0..64 {
                let reference = format!(
                    "yoke-image:{ROOM}.{}.0.{}.1600.900",
                    n + 5,
                    picture(n).len()
                );
                assert!(
                    refresh.contains(&format!("![shot]({reference})")),
                    "{reference}"
                );
                assert_eq!(g.window_image(ROOM, &reference), Ok(Some(picture(n))));
            }
            // The only joined project, asked for without its id, is named in its references.
            let unnamed = g.window_thread("").unwrap();
            assert_eq!(unnamed, g.window_thread(ROOM).unwrap());
        }
    }

    #[test]
    fn a_reference_in_a_joined_room_reads_only_what_that_room_shows() {
        const GIF: &str = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
        let d = tempfile::tempdir().unwrap();
        let (g, _) = host_that_joined(d.path());
        // This Mac's own chat holds a picture at the same place.
        let own = crate::chat::Threads::new(d.path());
        own.append("mine", &[said("m", &format!("![own]({GIF})"))])
            .unwrap();
        assert!(own.image("yoke-image:mine.0.0.1").is_ok());
        g.with(ROOM, |r| {
            r.j.events.insert(0, said("a", &format!("![a]({GIF})")));
            r.j.events.insert(1, said("b", &format!("![b]({GIF})")));
            // A message can name any chat; its words stay as they were written.
            r.j.events
                .insert(2, said("c", "![c](yoke-image:mine.0.0.1)"));
        })
        .unwrap();
        let image = |reference: String| g.window_image(ROOM, &reference).unwrap();
        assert_eq!(
            image(format!("yoke-image:{ROOM}.1.0.1")).as_deref(),
            Some(GIF)
        );
        for refused in [
            "yoke-image:mine.0.0.1".to_string(),
            "yoke-image:.0.0.1".to_string(),
            format!("yoke-image:{ROOM}.1.1.1"), // past the message's images
            format!("yoke-image:{ROOM}.2.0.1"), // names another chat, and holds no image
            format!("yoke-image:{ROOM}.9.0.1"), // no such message
            format!("yoke-image:{ROOM}.x.0.1"),
            format!("{ROOM}.1.0.1"),
        ] {
            assert_eq!(image(refused.clone()), None, "{refused}");
        }
        assert!(
            g.window_image("mine", "yoke-image:mine.0.0.1").is_err(),
            "not a joined project"
        );
        // Said in a channel this person can't read any more: the chat leaves it out, and so does this.
        g.with(ROOM, |r| {
            r.j.in_channel.insert(1, "plans".into());
            r.j.shared = Some(
                serde_json::from_value(
                    serde_json::json!({ "channels": [], "names": {}, "placed": {} }),
                )
                .unwrap(),
            );
        })
        .unwrap();
        assert_eq!(image(format!("yoke-image:{ROOM}.1.0.1")), None);
        assert!(image(format!("yoke-image:{ROOM}.0.0.1")).is_some());
    }

    #[test]
    fn a_mac_that_hosts_stays_a_host_when_it_joins_at_the_next_launch_and_after_leaving() {
        let d = tempfile::tempdir().unwrap();
        let (g, dir) = host_that_joined(d.path());
        assert_eq!(g.mode(), Mode::Host, "joining");
        assert_eq!(g.view("").unwrap().room, ROOM, "the room is open too");
        let again = opened(&dir);
        again.connect_saved();
        assert_eq!(again.mode(), Mode::Host, "the next launch");
        assert_eq!(again.view("").unwrap().room, ROOM, "the room opens again");
        g.leave_with(ROOM, Arc::new(|_| Err("signed out".into())))
            .unwrap();
        assert_eq!(g.mode(), Mode::Host, "leaving");
        assert!(g.view("").is_none() && !dir.join(FILE).exists());
    }

    #[test]
    fn launch_and_leave_keep_tools_only_for_a_folder_that_hosts() {
        let d = tempfile::tempdir().unwrap();
        let fresh = d.path().join("fresh");
        let hosts = d.path().join("hosts");
        choose_host(&hosts).unwrap();
        drop(joined_room(&d.path().join("joined")));
        let (_, both) = host_that_joined(&d.path().join("both"));
        let folders = [
            ("fresh", fresh, false),
            ("hosts", hosts, true),
            ("joined", d.path().join("joined/guest"), false),
            ("both", both, true),
        ];
        for (state, dir, hosting) in folders {
            let g = opened(&dir);
            g.connect_saved();
            let b = crate::bridge::KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().join(state).join("store"),
            ));
            assert_eq!(crate::tools_at_launch(&g, &b), hosting, "{state}: tools");
            assert_eq!(b.guest_on(), !hosting, "{state}: tools refused");
            let joined = g.view("").is_some();
            assert_eq!(
                joined,
                state == "joined" || state == "both",
                "{state}: room"
            );
            if joined {
                g.leave_with(ROOM, Arc::new(|_| Err("signed out".into())))
                    .unwrap();
            }
            let left = if hosting { Mode::Host } else { Mode::Fresh };
            assert_eq!(g.mode(), left, "{state}: after leaving");
            // Leaving never changes the flag, so it must still match what this Mac now is.
            let after = g.mode() == Mode::Host;
            assert_eq!(b.guest_on(), !after, "{state}: tools after leaving");
            let next = crate::bridge::KitchenBridge::open_unresolved(crate::store::Store::new(
                d.path().join(state).join("next"),
            ));
            assert_eq!(
                crate::tools_at_launch(&opened(&dir), &next),
                after,
                "{state}: the next launch"
            );
        }
    }

    #[test]
    fn choosing_to_host_after_joining_keeps_the_joined_project() {
        let d = tempfile::tempdir().unwrap();
        drop(joined_room(d.path()));
        let dir = d.path().join("guest");
        let g = opened(&dir);
        g.connect_saved();
        let only_joined = (g.mode(), launch_mode(&dir));
        assert_eq!(only_joined, (Mode::Guest, Mode::Guest));
        g.choose_host().unwrap();
        assert_eq!((g.mode(), g.mode_in(ROOM)), (Mode::Host, Mode::Guest));
        let again = opened(&dir);
        again.connect_saved();
        assert_eq!(again.mode(), Mode::Host);
        assert_eq!(again.view("").unwrap().room, ROOM);
    }

    #[test]
    fn leaving_first_ends_the_agents_started_for_the_project() {
        use std::cell::RefCell;
        let d = tempfile::tempdir().unwrap();
        let (g, _) = host_that_joined(d.path());
        let ended = RefCell::new(Vec::new());
        let end = |id: &str| {
            ended.borrow_mut().push(id.to_string());
            match id {
                "a2" => Err("still running".to_string()),
                _ => Ok(()),
            }
        };
        let home = |agents: serde_json::Value| {
            let home = tempfile::tempdir().unwrap();
            crate::node_local::stand_in_listing(home.path(), agents);
            home
        };
        let a = |id: &str, name: &str, project: &str| serde_json::json!({"id": id, "name": name, "life": "running", "project": project});
        let all = serde_json::json!([
            a("a1", "scout", ROOM),
            a("b1", "own", "mine"),
            a("c1", "other", SECOND)
        ]);
        // Joined anew, the project's file doesn't know of a folder, but its agents still end.
        g.end_own_agents(ROOM, home(all).path(), &end).unwrap();
        assert_eq!(ended.take(), ["a1"]);
        // One that doesn't end says so by name, and its person stays in the project.
        let stuck = serde_json::json!([a("a2", "probe", ROOM)]);
        let e = g
            .end_own_agents(ROOM, home(stuck).path(), &end)
            .unwrap_err();
        assert_eq!(e, "probe didn't stop, so you haven't left: still running.");
        // A node that can't say holds only someone who started an agent here.
        let broken = tempfile::tempdir().unwrap();
        crate::node_local::stand_in_refusing(broken.path());
        g.end_own_agents(ROOM, broken.path(), &end).unwrap();
        g.with(ROOM, |r| r.j.folder = Some("/tmp/x".into()))
            .unwrap();
        crate::node_local::stand_in_refusing(broken.path());
        let e = g.end_own_agents(ROOM, broken.path(), &end).unwrap_err();
        assert!(
            e.starts_with("Yoke couldn't check your agents on this Mac, so you haven't left: "),
            "{e}"
        );
        assert_eq!(g.view("").unwrap().room, ROOM);
    }

    #[test]
    fn a_link_that_isnt_an_invite_is_refused_whatever_this_mac_joined() {
        let d = tempfile::tempdir().unwrap();
        std::fs::write(d.path().join("projects.json"), "[]").unwrap();
        let g = Guest::new(d.path().to_path_buf());
        let e = g.join("not a link", "Sam").unwrap_err();
        assert!(e.starts_with("That isn't a Yoke invite link."), "{e}");
        let (joined, _) = host_that_joined(&d.path().join("joined"));
        let e = joined.join("not a link", "Sam").unwrap_err();
        assert!(e.starts_with("That isn't a Yoke invite link."), "{e}");
    }

    #[test]
    fn a_mac_that_hosts_is_a_guest_only_in_the_project_it_joined() {
        let d = tempfile::tempdir().unwrap();
        let (g, _) = host_that_joined(d.path());
        assert_eq!(g.mode_in(ROOM), Mode::Guest);
        assert_eq!(g.mode_in("01JF0000000000000000000000"), Mode::Host);
        // A page or message with no project could be the joined one's.
        let hosts = |g: &Guest| ["01JF0000000000000000000000", ROOM, ""].map(|id| g.hosts(id));
        assert_eq!(hosts(&g), [true, false, false]);
        g.leave_with(ROOM, Arc::new(|_| Err("signed out".into())))
            .unwrap();
        assert_eq!(g.mode_in(ROOM), Mode::Host, "left: no project is theirs");
        assert_eq!(hosts(&g), [true; 3]);

        // A Mac that hosts nothing is what it is everywhere.
        let fresh = Guest::new(d.path().join("fresh"));
        assert_eq!(fresh.mode_in(ROOM), Mode::Fresh);
        drop(joined_room(&d.path().join("only")));
        let only = opened(&d.path().join("only").join("guest"));
        only.connect_saved();
        assert_eq!(only.mode_in(ROOM), Mode::Guest);
        assert_eq!(only.mode_in("01JF0000000000000000000000"), Mode::Guest);
        assert_eq!(hosts(&only), [false; 3]);
    }

    #[test]
    fn arguments_name_the_joined_project_wherever_its_id_is_in_them() {
        let d = tempfile::tempdir().unwrap();
        let (g, _) = host_that_joined(d.path());
        for args in [
            serde_json::json!({ "id": ROOM }),
            serde_json::json!({ "id": "mine", "to": ROOM }),
            serde_json::json!({ "ids": ["mine", ROOM] }),
            serde_json::json!({ "order": { "ranks": { "mine": 1, ROOM: 2 } } }),
        ] {
            assert!(g.names_joined(&args), "{args}");
        }
        for args in [
            serde_json::json!({}),
            serde_json::json!({ "id": "mine" }),
            // Words about the project aren't an argument that names it.
            serde_json::json!({ "id": "mine", "text": format!("see {ROOM}") }),
        ] {
            assert!(!g.names_joined(&args), "{args}");
        }
        let alone = Guest::new(d.path().join("alone"));
        assert!(!alone.names_joined(&serde_json::json!({ "id": ROOM })));
    }

    /// The relay's members: m1 (Sam) and m2 (Kim) with the given roles.
    fn people(
        sam: crate::room::RoomRole,
        kim: crate::room::RoomRole,
    ) -> crate::room::tests::FakeMembers {
        use crate::room::Member;
        // As the relay lists them once the host admits them; the host's app goes by its own Admit.
        crate::room::tests::FakeMembers(vec![
            Member {
                id: "m1".into(),
                name: "Sam".into(),
                role: sam,
                admitted: true,
                ..Default::default()
            },
            Member {
                id: "m2".into(),
                name: "Kim".into(),
                role: kim,
                admitted: true,
                ..Default::default()
            },
        ])
    }

    /// Sam's ask goes to the host as the relay would pass it, and the host's frames come back.
    fn ask_through(
        h: &mut HostRoom,
        g: &mut GuestRoom,
        relay: &dyn crate::room::Members,
        ask: OwnerAsk,
        seq: &mut u64,
    ) -> (String, Vec<Frame>) {
        ask_with(h, g, relay, ask, seq, &FakeSous::default())
    }

    /// `ask_through` with the host's sous given, to see what the ask did there.
    fn ask_with(
        h: &mut HostRoom,
        g: &mut GuestRoom,
        relay: &dyn crate::room::Members,
        ask: OwnerAsk,
        seq: &mut u64,
        sous: &FakeSous,
    ) -> (String, Vec<Frame>) {
        let id = g.ask(ask).unwrap();
        let out = relayed(
            g.outgoing(&HashSet::new())
                .into_iter()
                .filter(|(i, _)| i.as_deref() == Some(id.as_str()))
                .map(|(_, f)| f)
                .collect(),
            "m1",
            seq,
        );
        assert_eq!(out.len(), 1);
        let back = relayed(h.on_frame(out[0].clone(), sous, relay), HOST, seq);
        for f in &back {
            g.on_frame(f.clone(), Instant::now());
        }
        (id, back)
    }

    #[test]
    fn an_owner_gets_an_invite_from_the_hosts_app_that_no_other_guest_can_read() {
        use crate::room::RoomRole::{Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Viewer);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let (id, back) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Invite { role: Viewer },
            &mut seq,
        );
        let Some(Ok(Answer::Link(link))) = g.answer(&id) else {
            panic!("no link");
        };
        // A single-use invite, so it carries no room key.
        assert!(
            link.contains("#i=secret-Viewer") && !link.contains(&g.j.key),
            "{link}"
        );
        assert!(g.answer(&id).is_none(), "taken once");
        assert_eq!(
            h.room.invites,
            ["00000000000000aa"],
            "Close room withdraws it"
        );
        // The invite history credits the Owner who asked for it, not the host.
        assert_eq!(
            h.room.invited_by.get("00000000000000aa"),
            Some(&crate::room::Maker::Owner("m1".into()))
        );
        // Its key token is kept, and the link carries it, so the guest's ask for the room key works.
        let token = crate::room::tests::key_token(&h, "00000000000000aa").expect("a key token");
        assert!(link.contains(&format!("&w={token}")), "{link}");
        // Another guest holds the room key: it can open the ack, but not the link inside it.
        let (_, plain) = g
            .key
            .open(Sender::Host, "ack", ROOM, back[0].body.as_deref().unwrap())
            .unwrap();
        assert!(!String::from_utf8_lossy(&plain).contains("secret"));
        assert!(!String::from_utf8_lossy(&plain).contains(&token));
        let v: serde_json::Value = serde_json::from_slice(&plain).unwrap();
        let reply = v["ack"]["reply"].as_str().unwrap();
        assert!(g
            .key
            .open(Sender::Host, crate::room::ANSWER, ROOM, reply)
            .is_err());
        // The host's log names the ask, never the link.
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(
            log.contains(r#""do":"invite""#) && log.contains(r#""by":"m1""#),
            "{log}"
        );
        assert!(!log.contains("secret") && !log.contains(&token), "{log}");
    }

    #[test]
    fn against_a_host_before_the_check_a_plain_change_is_asked_again_but_an_undo_is_not() {
        use super::{old_host_retry, OldHost, HOST_TOO_OLD};
        assert_eq!(old_host_retry(HOST_TOO_OLD, true, false), OldHost::AskPlain);
        assert_eq!(old_host_retry(HOST_TOO_OLD, true, true), OldHost::Undo);
        // Already asked the old way, or refused for another reason: nothing is asked again.
        assert_eq!(old_host_retry(HOST_TOO_OLD, false, false), OldHost::No);
        assert_eq!(
            old_host_retry("They aren't in this project.", true, false),
            OldHost::No
        );
    }

    #[test]
    fn stop_ends_a_waiting_ask_and_refuses_a_new_accountable_change() {
        use crate::room::RoomRole::Collaborator;
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        room.hello(true, None, Some(Collaborator));
        // Nothing listens here, so no host ever answers.
        room.j.relay = "http://127.0.0.1:9".into();
        let g = Guest::new(d.path().join("guest"));
        let id = room.j.room.clone();
        g.connect(room);
        std::thread::scope(|s| {
            let started = Instant::now();
            let change =
                s.spawn(|| g.set_accountable(&id, "demo-1", "Kim", None, None, None, None));
            wait_for("the change to be sent", 10, || {
                g.with("", |r| !r.asks.is_empty()).unwrap()
            });
            crate::stop::Halt::halt(&g);
            // Not the whole wait for an answer: Stop ends it, saying the host may not have it.
            assert_eq!(change.join().unwrap(), Err(super::NO_ANSWER.to_string()));
            assert!(started.elapsed() < ASK_WAIT);
        });
        assert_eq!(
            g.set_accountable(&id, "demo-1", "Kim", None, None, None, None),
            Err(super::ACCOUNTABLE_STOPPED.to_string())
        );
    }

    #[test]
    fn an_unanswered_steer_says_it_may_have_gone_rather_than_inviting_a_resend() {
        use crate::room::RoomRole::Owner;
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        room.hello(true, None, Some(Owner));
        // Nothing listens here, so no host ever answers.
        room.j.relay = "http://127.0.0.1:9".into();
        let g = Guest::new(d.path().join("guest"));
        let id = room.j.room.clone();
        g.connect(room);
        let wait = Duration::from_millis(150);
        assert_eq!(
            g.steer_within(&id, "eng1", "use v2", None, wait),
            Err(super::STEER_UNANSWERED.to_string())
        );
        assert!(!super::STEER_UNANSWERED.contains("try again"));
        // A room left while the steer waits can't say the host didn't type it either.
        std::thread::scope(|s| {
            let steer =
                s.spawn(|| g.steer_within(&id, "eng1", "use v2", None, Duration::from_secs(30)));
            // Leave only once the steer is sent: leaving first is a plain "not joined" refusal.
            wait_for("the steer to be sent", 10, || {
                g.with("", |r| !r.asks.is_empty()).unwrap()
            });
            let open = std::mem::take(&mut *g.rooms.lock().unwrap());
            assert_eq!(
                steer.join().unwrap(),
                Err(super::STEER_UNANSWERED.to_string())
            );
            *g.rooms.lock().unwrap() = open;
        });
        // Any other ask still says to try again.
        assert_eq!(
            g.ask_host(&id, OwnerAsk::Members, wait).err().as_deref(),
            Some(super::NO_ANSWER)
        );
        crate::stop::Halt::halt(&g);
    }

    #[test]
    fn an_owner_steers_through_the_hosts_app_unless_held_and_no_one_else_can() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        // The host let invited people's messages through without approval.
        h.room.auto_approve = true;
        let mut seq = 0;
        let steer = || OwnerAsk::Steer {
            cook: "eng1".into(),
            text: "use the v2 API".into(),
            channel: None,
        };
        let (id, _) = ask_with(&mut h, &mut g, &relay, steer(), &mut seq, &sous);
        let Some(Ok(Answer::Steered(e))) = g.answer(&id) else {
            panic!("not steered");
        };
        let Event::Steered {
            author, text, to, ..
        } = *e
        else {
            panic!("{e:?}");
        };
        assert_eq!(text, "use the v2 API");
        // The host recorded it under its project id; the guest's window knows it by the room.
        assert_eq!(to, g.j.room);
        // The host names who steered, from its own member list, never the guest's say.
        assert_eq!(
            (author.id.as_str(), author.role),
            ("m1", crate::chat::Role::Guest)
        );
        let steered = sous.steered.borrow().clone();
        assert_eq!(steered.len(), 1);
        assert_eq!(
            (steered[0].0.as_str(), steered[0].2.id.as_str()),
            ("eng1", "m1")
        );
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(
            log.contains(r#""do":"steer""#) && log.contains(r#""by":"m1""#),
            "{log}"
        );
        // While the host approves guests' messages first, a steer doesn't skip that line.
        h.room.auto_approve = false;
        let (id, _) = ask_with(&mut h, &mut g, &relay, steer(), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::STEER_HELD)))
        );
        assert_eq!(sous.steered.borrow().len(), 1);
        // An agent its owner put at YOLO takes the steer as it takes their message: at once.
        crate::agent_autonomy::set(
            &d.path().join("host"),
            &crate::risk::Definitions::default(),
            &h.room.project,
            "eng1",
            crate::agent_autonomy::Setting {
                level: Some(crate::risk::Autonomy::Yolo),
                approves: vec![],
            },
            "host",
            true,
            0,
        )
        .unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, steer(), &mut seq, &sous);
        assert!(matches!(g.answer(&id), Some(Ok(Answer::Steered(_)))));
        assert_eq!(sous.steered.borrow().len(), 2);
        // Another agent, below YOLO, still waits for the host's approval.
        let other = OwnerAsk::Steer {
            cook: "eng2".into(),
            text: "use the v2 API".into(),
            channel: None,
        };
        let (id, _) = ask_with(&mut h, &mut g, &relay, other, &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::STEER_HELD)))
        );
        assert_eq!(sous.steered.borrow().len(), 2);
        // A Collaborator, as the host knows them, can't steer, whatever their window thinks.
        h.room.auto_approve = true;
        let relay = people(Collaborator, Collaborator);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, steer(), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_STEER)))
        );
        assert_eq!(sous.steered.borrow().len(), 2);
    }

    #[test]
    fn an_owners_new_agent_is_answered_once_started_and_the_room_goes_on_meanwhile() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        *sous.later.borrow_mut() = Some(Vec::new());
        let mut seq = 0;
        let hire = |name: &str| OwnerAsk::Hire {
            name: name.into(),
            backend: "codex".into(),
        };
        let (id, back) = ask_with(&mut h, &mut g, &relay, hire("eng2"), &mut seq, &sous);
        // Still starting: no answer yet, and the room answers other asks meanwhile.
        assert_eq!(back.len(), 1, "{back:?}");
        assert_eq!(g.answer(&id), None);
        assert_eq!(g.view(Instant::now()).hires[0].state, HireState::Starting);
        // The same ask again (after a reconnect, say) starts nothing more and waits as the first
        // does; another one meanwhile waits its turn, as the room starts one at a time.
        let again = relayed(
            g.outgoing(&HashSet::new())
                .into_iter()
                .filter(|(i, _)| i.as_deref() == Some(id.as_str()))
                .map(|(_, f)| f)
                .collect(),
            "m1",
            &mut seq,
        );
        assert_eq!(again.len(), 1);
        for f in relayed(h.on_frame(again[0].clone(), &sous, &relay), HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let (next, _) = ask_with(&mut h, &mut g, &relay, hire("eng9"), &mut seq, &sous);
        assert_eq!(g.answer(&next), None);
        let states = |g: &GuestRoom| -> Vec<HireState> {
            let hires = g.view(Instant::now()).hires;
            hires.into_iter().map(|x| x.state).collect()
        };
        assert_eq!(states(&g), [HireState::Starting, HireState::Starting]);
        assert_eq!(sous.hired.borrow().len(), 1);
        let (members, _) = ask_with(&mut h, &mut g, &relay, OwnerAsk::Members, &mut seq, &sous);
        assert!(matches!(g.answer(&members), Some(Ok(Answer::Members(_)))));
        let round = |h: &mut HostRoom, g: &mut GuestRoom, seq: &mut u64| {
            let mut out = h.tick(&sous, false);
            out.extend(h.release_passing(&sous));
            for f in relayed(out, HOST, seq) {
                g.on_frame(f, Instant::now());
            }
        };
        round(&mut h, &mut g, &mut seq);
        assert_eq!(g.answer(&id), None, "not before the start has finished");
        // It finishes on a thread of its own; the room's next round answers it.
        let started = sous.later.borrow_mut().as_mut().unwrap().remove(0);
        std::thread::spawn(move || started(Ok(()))).join().unwrap();
        // Logged with its undo as the start finished, before the room's round answers it.
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(log.contains(r#""undo":"retire eng2""#), "{log}");
        round(&mut h, &mut g, &mut seq);
        assert_eq!(g.answer(&id), Some(Ok(Answer::Hired("eng2".into()))));
        // The next has had its turn by now. Why it can't start reaches whoever asked.
        let refused = sous.later.borrow_mut().as_mut().unwrap().remove(0);
        refused(Err("Codex isn't signed in".into()));
        round(&mut h, &mut g, &mut seq);
        assert_eq!(
            g.answer(&next),
            Some(Err("Codex isn't signed in.".to_string()))
        );
        // A start that ends without saying how it went (its thread panicked) is answered too,
        // and the room takes the next one.
        let (id, _) = ask_with(&mut h, &mut g, &relay, hire("eng4"), &mut seq, &sous);
        drop(sous.later.borrow_mut().as_mut().unwrap().remove(0));
        round(&mut h, &mut g, &mut seq);
        let lost = format!("{}.", crate::room::HIRE_LOST);
        assert_eq!(g.answer(&id), Some(Err(lost)));
        // Each turned down or lost ask is logged with why, and with no undo.
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        for (cook, why) in [
            ("eng9", "Codex isn't signed in"),
            ("eng4", crate::room::HIRE_LOST),
        ] {
            let line = log
                .lines()
                .find(|l| l.contains(&format!(r#""name":"{cook}""#)));
            let line = line.unwrap_or_else(|| panic!("{cook} not logged: {log}"));
            assert!(line.contains(why) && !line.contains("undo"), "{line}");
        }
        assert_eq!(sous.hired.borrow().len(), 3, "each ask started once");
        assert!(h.room.held.is_empty(), "nothing is left for the host");
    }

    #[test]
    fn an_owner_adds_an_agent_through_the_hosts_app_and_no_one_else_can() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let hire = |name: &str, backend: &str| OwnerAsk::Hire {
            name: name.into(),
            backend: backend.into(),
        };
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            hire("eng2", "codex"),
            &mut seq,
            &sous,
        );
        assert_eq!(g.answer(&id), Some(Ok(Answer::Hired("eng2".into()))));
        assert_eq!(
            sous.hired.borrow().clone(),
            vec![("eng2".to_string(), "codex".to_string())]
        );
        // Logged under who asked, as the host knows them, with Retire to undo it.
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(
            log.contains(r#""do":"hire""#)
                && log.contains(r#""by":"m1""#)
                && log.contains(r#""undo":"retire eng2""#),
            "{log}"
        );
        // A name the host's Add agents wouldn't take, or a runtime it doesn't offer, never
        // reaches the host's kitchen.
        let taken = crate::agents::name_taken_text("app");
        for (ask, why) in [
            (hire("two words", "claude"), crate::room::AGENT_NAME),
            (hire("help", "claude"), crate::room::AGENT_NAME_HELP),
            (hire("Help", "claude"), crate::room::AGENT_NAME_HELP),
            (hire("eng3", "grok"), crate::room::NOT_A_RUNTIME),
            // The host's own refusal, such as a name already used there, reaches the asker.
            (hire("app", "claude"), taken.trim_end_matches('.')),
        ] {
            let (id, _) = ask_with(&mut h, &mut g, &relay, ask, &mut seq, &sous);
            assert_eq!(g.answer(&id), Some(Err(format!("{why}."))));
        }
        assert_eq!(sous.hired.borrow().len(), 1);
        // A Collaborator, as the host knows them, can't, whatever their window thinks.
        let relay = people(Collaborator, Collaborator);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            hire("eng4", "claude"),
            &mut seq,
            &sous,
        );
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_HIRE)))
        );
        assert_eq!(sous.hired.borrow().len(), 1);
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert_eq!(
            log.matches("undo").count(),
            1,
            "only a started agent has an undo: {log}"
        );
    }

    #[test]
    fn an_owners_new_agent_cut_off_by_a_restart_waits_for_the_host_and_deny_declines_one() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        h.room.auto_approve = false;
        let mut seq = 0;
        let hire = |name: &str| OwnerAsk::Hire {
            name: name.into(),
            backend: "codex".into(),
        };
        *sous.later.borrow_mut() = Some(Vec::new());
        // It starts with nobody asked, and hasn't said how it went.
        let (id, back) = ask_with(&mut h, &mut g, &relay, hire("eng5"), &mut seq, &sous);
        assert!(!back.is_empty());
        assert!(g.is_held(&id) && g.answer(&id).is_none());
        // The same ask again (after a reconnect, say) is told the same, and kept once.
        let again = relayed(
            g.outgoing(&HashSet::new())
                .into_iter()
                .filter(|(i, _)| i.as_deref() == Some(id.as_str()))
                .map(|(_, f)| f)
                .collect(),
            "m1",
            &mut seq,
        );
        assert_eq!(again.len(), 1);
        let back = relayed(h.on_frame(again[0].clone(), &sous, &relay), HOST, &mut seq);
        assert_eq!(back.len(), 1);
        g.on_frame(back[0].clone(), Instant::now());
        assert!(g.is_held(&id) && g.answer(&id).is_none());
        assert_eq!(h.room.held.len(), 1);
        // Another under the same name couldn't start too, so it is turned down now.
        let (twin, _) = ask_with(&mut h, &mut g, &relay, hire("ENG5"), &mut seq, &sous);
        let waiting_text = format!("{}.", crate::room::HIRE_NAME_WAITING);
        assert_eq!(g.answer(&twin), Some(Err(waiting_text)));
        assert_eq!(h.room.held.len(), 1);
        let waiting = HeldHire {
            id: id.clone(),
            name: "eng5".into(),
            state: HireState::Starting,
        };
        assert_eq!(g.view(Instant::now()).hires, [waiting]);
        assert_eq!(sous.hired.borrow().len(), 1);
        let held = &h.room.held[0];
        assert_eq!(held.text, "Add a Codex agent called eng5");
        assert_eq!(held.for_window().hire.unwrap().reply, "");
        // It is kept through a restart of the host's Yoke, with what it needs to answer.
        let project = h.room.project.clone();
        let mut h = HostRoom::load(&d.path().join("host"), &project)
            .unwrap()
            .unwrap();
        assert_eq!(h.room.held.len(), 1);
        // Live again: what the relay sends from here isn't a backlog.
        h.on_frame(host_hello(Some(seq)), &sous, &relay);
        // Its start may have gone through, so only the host's own Approve lets it go now, not a
        // rule that lets messages through.
        *sous.later.borrow_mut() = None;
        sous.hired.borrow_mut().clear();
        h.room.auto_approve = true;
        assert!(h.release_passing(&sous).is_empty());
        h.room.auto_approve = false;
        assert!(sous.hired.borrow().is_empty() && h.room.held.len() == 1);
        // Approve starts it as the host's own Add agents would, logged with Retire to undo it.
        let (out, done) = h.approve("m1", &id, &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(
            sous.hired.borrow().clone(),
            vec![("eng5".to_string(), "codex".to_string())]
        );
        assert_eq!(g.view(Instant::now()).hires[0].state, HireState::Added);
        assert_eq!(g.answer(&id), Some(Ok(Answer::Hired("eng5".into()))));
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(log.contains(r#""undo":"retire eng5""#), "{log}");
        // Deny starts nothing and tells the Owner the host declined it, until they dismiss it.
        sous.full.set(Some(crate::autoscale::NO_ROOM));
        let (id, _) = ask_with(&mut h, &mut g, &relay, hire("eng6"), &mut seq, &sous);
        assert!(g.is_held(&id));
        let (out, done) = h.discard("m1", &id, &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(sous.hired.borrow().len(), 1);
        let error = format!("{}.", crate::room::DECLINED);
        let declined = HireState::Refused {
            error: error.clone(),
        };
        assert_eq!(g.view(Instant::now()).hires.last().unwrap().state, declined);
        g.dismiss(&id);
        assert!(g.view(Instant::now()).hires.iter().all(|x| x.id != id));
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        let line = log.lines().rfind(|l| l.contains(r#""name":"eng6""#));
        let line = line.unwrap_or_else(|| panic!("eng6 not logged: {log}"));
        assert!(
            line.contains(crate::room::DECLINED) && !line.contains("undo"),
            "{line}"
        );
        // Both answers are in the project's audit log with the request they settle.
        let audit = crate::audit::read(&d.path().join("host"), &project).unwrap();
        let said: Vec<String> = audit.entries.into_iter().map(|e| e.action).collect();
        assert!(
            said.iter().any(|a| a.ends_with("asked to add eng5")),
            "{said:?}"
        );
        assert!(
            said.iter().any(|a| a.contains("approved adding eng5")),
            "{said:?}"
        );
        assert!(
            said.iter().any(|a| a.contains("denied adding eng6")),
            "{said:?}"
        );
    }

    #[test]
    fn whoever_asked_sees_their_agent_wait_for_room_and_can_cancel_it() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        h.room.auto_approve = false;
        sous.full.set(Some(crate::autoscale::NO_ROOM));
        let mut seq = 0;
        let ask = OwnerAsk::Hire {
            name: "eng5".into(),
            backend: "codex".into(),
        };
        // An older Yoke reads these acks as still waiting too, never as an error.
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask, &mut seq, &sous);
        assert!(g.is_held(&id));
        assert_eq!(g.view(Instant::now()).hires[0].state, HireState::Room);
        let cancel = OwnerAsk::Cancel {
            message: id.clone(),
        };
        let (cancelled, _) = ask_with(&mut h, &mut g, &relay, cancel, &mut seq, &sous);
        assert_eq!(g.answer(&cancelled), Some(Ok(Answer::Cancelled)));
        assert!(h.room.held.is_empty());
        // Gone from their window as well.
        assert!(g.withdraw(&id) && g.view(Instant::now()).hires.is_empty());
    }

    #[test]
    fn an_owners_approved_agent_reaches_every_members_agents_under_its_person_until_removed() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let offer = |name: &str| OwnerAsk::OfferAgent {
            mac: None,
            location_only: false,
            previous_mac: None,
            name: name.into(),
            runtime: "gemini".into(),
        };
        let snap = serde_json::json!({"kitchen_id": "k", "agents": [{"name": "sous", "role": "sous", "state": "idle"}]});
        let send = |h: &mut HostRoom, g: &mut GuestRoom, seq: &mut u64| {
            if let Some(f) = h.snapshot("agents", &snap) {
                for f in relayed(vec![f], HOST, seq) {
                    g.on_frame(f, Instant::now());
                }
            }
        };
        removed_before(&mut h, &["probe"]);
        ask_with(&mut h, &mut g, &relay, offer("scout"), &mut seq, &sous);
        let (probe, _) = ask_with(&mut h, &mut g, &relay, offer("probe"), &mut seq, &sous);
        assert!(g.is_held(&probe));
        send(&mut h, &mut g, &mut seq);
        // Members get the joined agent under Sam's name, beside the host's own; never the one
        // still waiting for Approve.
        let agents = g.agents().unwrap();
        assert_eq!(agents["agents"][0]["name"], "sous");
        assert_eq!(
            agents["owner_agents"],
            serde_json::json!([{"member": "m1", "owner": "Sam", "name": "scout", "runtime": "gemini"}])
        );
        // The host's own window lists the waiting one too, marked so.
        let all = h.shared_owner_agents(true);
        let listed: Vec<_> = (all.iter())
            .map(|a| (a.owner.as_str(), a.name.as_str(), a.waiting))
            .collect();
        assert_eq!(listed, [("Sam", "scout", false), ("Sam", "probe", true)]);
        // Not while everything is stopped.
        let stopped = d.path().join("host").join(crate::stop::FILE);
        std::fs::write(&stopped, "{}").unwrap();
        assert_eq!(
            h.remove_agent("m1", "Scout"),
            Err(crate::room::REMOVE_STOPPED.to_string())
        );
        std::fs::remove_file(&stopped).unwrap();
        // The host's Remove takes it out of everyone's list, and says so in the log.
        h.remove_agent("m1", "Scout").unwrap();
        assert!(h.owner_agents().is_empty());
        send(&mut h, &mut g, &mut seq);
        assert_eq!(g.agents().unwrap()["owner_agents"], serde_json::Value::Null);
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        let last: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(last["do"], "remove_agent");
        assert_eq!(last["by"], "host");
        assert_eq!(last["member"], "m1");
        assert_eq!(last["agent"], "scout");
        assert_eq!(
            last["undo"],
            "Sam offers scout again and the owner approves it"
        );
        assert_eq!(
            h.remove_agent("m1", "scout"),
            Err(crate::room::NOT_OWNER_AGENT.to_string())
        );
    }

    /// As if the host had removed Sam's agents `names` before: an offer of one waits for them.
    fn removed_before(h: &mut HostRoom, names: &[&str]) {
        h.room.removed_agents = (names.iter())
            .map(|n| crate::room::RemovedAgent {
                member: "m1".into(),
                name: n.to_string(),
            })
            .collect();
    }

    /// What the guest has on its way, through the relay to the host, and the host's frames back.
    fn trade(
        h: &mut HostRoom,
        g: &mut GuestRoom,
        relay: &dyn crate::room::Members,
        seq: &mut u64,
        sous: &FakeSous,
    ) {
        let out: Vec<Frame> = (g.outgoing(&HashSet::new()).into_iter())
            .map(|(_, f)| f)
            .collect();
        for f in relayed(out, "m1", seq) {
            for back in relayed(h.on_frame(f, sous, relay), HOST, seq) {
                g.on_frame(back, Instant::now());
            }
        }
    }

    #[test]
    fn an_owners_agents_work_in_a_folder_of_the_shared_project() {
        use crate::room::RoomRole::{Collaborator, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        g.j.project = "Launch Plan/../x".into();
        let home = d.path().join("home");
        let made = home.join("Projects/Launch-Plan..x");
        // Not before they are let in, nor in another role: no folder is made.
        assert!(g.work_in(&home, "").is_err());
        h.admit("m1", &FakeSous::default(), &sam()).1.unwrap();
        g.j.admitted = true;
        for role in [Collaborator, Viewer] {
            g.hello(true, None, Some(role));
            assert!(g.work_in(&home, "").is_err(), "{role:?}");
        }
        assert!(!home.exists());
        g.hello(true, None, Some(Owner));
        assert_eq!(g.view(Instant::now()).folder, None);
        let folder = g.work_in(&home, "").unwrap();
        assert_eq!(Path::new(&folder), made);
        assert!(made.is_dir());
        // Kept for the next agent. Tried again when none started, it is the same folder; a new one
        // after one did is another, though nothing is in it yet.
        assert_eq!(g.work_in(&home, "").unwrap(), folder);
        g.worked_in();
        assert_eq!(g.view(Instant::now()).folder, Some(folder.clone()));
        let saved: Joined = serde_json::from_slice(&std::fs::read(&g.path).unwrap()).unwrap();
        assert_eq!(saved.folder, Some(folder.clone()));
        assert_eq!(g.work_in(&home, &folder).unwrap(), folder);
        assert!(g.work_in(&home, "").unwrap().ends_with("Launch-Plan..x-2"));
        // One they picked is used as it is; one that isn't there, or isn't whole, changes nothing.
        let picked = d.path().join("clone");
        std::fs::create_dir(&picked).unwrap();
        let picked = picked.to_str().unwrap();
        assert_eq!(g.work_in(&home, picked).unwrap(), picked);
        for bad in ["/nowhere/at/all", "clone", "."] {
            assert!(g.work_in(&home, bad).is_err(), "{bad}");
        }
        assert_eq!(g.view(Instant::now()).folder.as_deref(), Some(picked));
        g.j.removed = true;
        assert!(g.work_in(&home, picked).is_err());
    }

    #[test]
    fn an_owner_adds_their_own_agents_and_withdraw_holds_until_offered_again() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        let mine = [
            ("scout".to_string(), "claude".to_string()),
            ("probe".to_string(), "codex".to_string()),
        ];
        // Nothing goes before the host lets Sam in.
        assert!(g.offer("scout", &mine).is_err());
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let states = |g: &GuestRoom| -> Vec<(String, OfferState)> {
            (g.view(Instant::now()).offers.into_iter())
                .map(|o| (o.name, o.state))
                .collect()
        };
        let held_id = |h: &HostRoom, name: &str| {
            (h.room.held.iter())
                .find(|x| x.offer.as_ref().is_some_and(|o| o.name == name))
                .map(|x| x.id.clone())
                .unwrap()
        };
        // Sam adds both; the host removed both before, so they
        // wait for their Approve.
        removed_before(&mut h, &["scout", "probe"]);
        for (name, _) in &mine {
            g.offer(name, &mine).unwrap();
        }
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(
            states(&g),
            [
                ("scout".to_string(), OfferState::Waiting),
                ("probe".to_string(), OfferState::Waiting)
            ]
        );
        assert_eq!(h.room.held.len(), 2);
        // Approve and Deny reach Sam's window.
        let (out, done) = h.approve("m1", &held_id(&h, "scout"), &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let (out, done) = h.discard("m1", &held_id(&h, "probe"), &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(
            states(&g),
            [
                ("scout".to_string(), OfferState::Approved),
                ("probe".to_string(), OfferState::Declined)
            ]
        );
        assert!(h.room.held.is_empty());
        // Withdraw takes the approved agent out of the project, and holds through a restart.
        g.withdraw_offer("Scout").unwrap();
        assert_eq!(
            states(&g)[0],
            ("scout".to_string(), OfferState::Withdrawing)
        );
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(states(&g)[0], ("scout".to_string(), OfferState::Withdrawn));
        assert!(h.owner_agents().is_empty());
        let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
        g.hello(true, None, Some(Owner));
        assert_eq!(states(&g)[0], ("scout".to_string(), OfferState::Withdrawn));
        // Offer again, Withdraw's undo, puts it back without asking the host.
        g.offer_again("scout").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(states(&g)[0], ("scout".to_string(), OfferState::Approved));
        // One the host removed since asks them again.
        h.remove_agent("m1", "scout").unwrap();
        let snap = serde_json::json!({"kitchen_id": "k", "agents": []});
        let f = h.snapshot("agents", &snap).unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(states(&g)[0], ("scout".to_string(), OfferState::Removed));
        g.offer_again("scout").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(states(&g)[0], ("scout".to_string(), OfferState::Waiting));
        // The host's answer to an offer held across a restart of Sam's Yoke still reaches it.
        let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
        g.hello(true, None, Some(Owner));
        let (out, done) = h.approve("m1", &held_id(&h, "scout"), &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(states(&g)[0], ("scout".to_string(), OfferState::Approved));
        // Each is a line beside the joined room's file, with its undo.
        let log = std::fs::read_to_string(d.path().join("guest/agent-offers.jsonl")).unwrap();
        let lines: Vec<(String, String, String)> = (log.lines())
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap())
            .map(|v| {
                (
                    v["do"].as_str().unwrap().to_string(),
                    v["agent"].as_str().unwrap().to_string(),
                    v["undo"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        let line = |what: &str, agent: &str, undo: &str| {
            (what.to_string(), agent.to_string(), undo.to_string())
        };
        assert_eq!(
            lines,
            [
                line("offer", "scout", "Withdraw"),
                line("offer", "probe", "Withdraw"),
                line("withdraw", "scout", "Offer again"),
                line("offer_again", "scout", "Withdraw"),
                line("offer_again", "scout", "Withdraw"),
            ]
        );
    }

    #[test]
    fn a_withdraw_waits_for_the_host_a_refused_one_goes_again_and_the_hosts_remove_shows() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let state = |g: &GuestRoom| g.view(Instant::now()).offers[0].state.clone();
        let approve = |h: &mut HostRoom, g: &mut GuestRoom, seq: &mut u64| {
            let id = (h.room.held.iter())
                .find(|x| x.offer.as_ref().is_some_and(|o| o.name == "scout"))
                .map(|x| x.id.clone())
                .unwrap();
            let (out, done) = h.approve("m1", &id, &sous);
            done.unwrap();
            for f in relayed(out, HOST, seq) {
                g.on_frame(f, Instant::now());
            }
        };
        let snap = serde_json::json!({"kitchen_id": "k", "agents": [{"name": "sous", "role": "sous", "state": "idle"}]});
        let send = |h: &mut HostRoom, g: &mut GuestRoom, seq: &mut u64| {
            let f = h.snapshot("agents", &snap).unwrap();
            for f in relayed(vec![f], HOST, seq) {
                g.on_frame(f, Instant::now());
            }
        };
        g.offer("scout", &[("scout".to_string(), "claude".to_string())])
            .unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(state(&g), OfferState::Approved);
        send(&mut h, &mut g, &mut seq);
        assert_eq!(state(&g), OfferState::Approved);

        // With the host's Yoke away, the Withdraw waits, through a restart, and nothing says the
        // agent is out while the host still has it.
        g.withdraw_offer("scout").unwrap();
        assert_eq!(state(&g), OfferState::Withdrawing);
        assert_eq!(
            g.offer_again("scout").unwrap()[0].state,
            OfferState::Withdrawing
        );
        let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
        g.hello(true, None, Some(Owner));
        assert_eq!(state(&g), OfferState::Withdrawing);
        assert_eq!(h.owner_agents().len(), 1);

        // The host's app turns the Withdraw down: it can't read the relay's list to check Sam.
        struct Unreadable;
        impl crate::room::Members for Unreadable {
            fn list(&self) -> Result<Vec<crate::room::Member>, String> {
                Err("relay error".into())
            }
            fn admit(&self, _: &str) -> Result<(), String> {
                Ok(())
            }
            fn revoke(&self, _: &str) -> Result<bool, String> {
                Ok(true)
            }
            fn drop_invite(&self, _: &str) -> Result<bool, String> {
                Ok(false)
            }
            fn invite(&self, _: crate::room::RoomRole) -> Result<(String, String), String> {
                Err("relay error".into())
            }
        }
        trade(&mut h, &mut g, &Unreadable, &mut seq, &sous);
        assert!(
            matches!(state(&g), OfferState::Refused { withdraw: true, .. }),
            "{:?}",
            state(&g)
        );
        assert_eq!(h.owner_agents().len(), 1);
        // Withdraw again goes to the host again, and this time takes it out.
        g.withdraw_offer("scout").unwrap();
        assert_eq!(state(&g), OfferState::Withdrawing);
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(state(&g), OfferState::Withdrawn);
        assert!(h.owner_agents().is_empty());
        // The host's next round lists the agents without it, and Sam's window still says
        // Withdrawn, not Removed.
        send(&mut h, &mut g, &mut seq);
        assert_eq!(state(&g), OfferState::Withdrawn);

        // Offered again, then the host's Remove: Sam's window says so, and Offer again is open to
        // them, which the host approves first.
        g.offer_again("scout").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        send(&mut h, &mut g, &mut seq);
        assert_eq!(state(&g), OfferState::Approved);
        h.remove_agent("m1", "scout").unwrap();
        send(&mut h, &mut g, &mut seq);
        assert_eq!(state(&g), OfferState::Removed);
        g.offer_again("scout").unwrap();
        assert_eq!(state(&g), OfferState::Asking);
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        approve(&mut h, &mut g, &mut seq);
        send(&mut h, &mut g, &mut seq);
        assert_eq!(state(&g), OfferState::Approved);
    }

    fn located_mac(device: &str, room: &str, name: &str) -> crate::agent_mac::Mac {
        let id = match (device, room) {
            ("zqxv-device-one", ROOM) => "IEpdWVNkN1wFQE0DTgfZgP0bJLoSg3EUYRJZybBuemg",
            ("zqxv-device-two", ROOM) => "gtJEvy7975J57SE9MKYWNy6bQr-EdyCpFPQrntQpXJg",
            ("zqxv-device-one", NEW_ROOM) => "l_51yEUPLY6wJ7WjMUmhbsaojZ07SQ8LH_TfFCdfldc",
            ("zqxv-device-two", NEW_ROOM) => "k7NqBkJ1ZjDFmS7CoiIvU7tWgOlodWl-ecUomxnHLY4",
            _ => panic!("unknown fixture"),
        };
        crate::agent_mac::Mac {
            id: id.into(),
            name: name.into(),
        }
    }

    #[test]
    fn invited_agent_mac_survives_offering_approval_restart_and_the_window() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let capability = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        for f in relayed(vec![capability], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let mac = located_mac("zqxv-device-one", &g.j.room, "Studio");
        let mine = [
            ("builder".into(), "claude".into()),
            ("zqxv-other-project-agent".into(), "codex".into()),
        ];
        g.offer_on("builder", &mine, Some(mac.clone())).unwrap();
        g.pin_offer("builder", Some("node-builder".into()));
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(h.owner_agents()[0].mac, Some(mac.clone()));
        assert_eq!(g.view(Instant::now()).offers[0].mac, Some(mac.clone()));
        let project = h.room.project.clone();
        let mut h = HostRoom::load(&d.path().join("host"), &project)
            .unwrap()
            .unwrap();
        h.on_frame(host_hello(Some(seq)), &sous, &relay);
        assert_eq!(h.owner_agents()[0].mac, Some(mac.clone()));
        let snap = serde_json::json!({"kitchen_id": "k", "agents": []});
        let f = h.snapshot("agents", &snap).unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let window = g.agents().unwrap();
        assert_eq!(
            window["owner_agents"][0]["mac"],
            serde_json::to_value(&mac).unwrap()
        );
        let plain = serde_json::to_string(&window).unwrap();
        assert!(!plain.contains("zqxv-device"));
        assert!(!plain.contains("zqxv-other-project-agent"));
        assert_eq!(window["owner_agents"].as_array().unwrap().len(), 1);

        // Another copy of the same member's window learns the Mac from the shared list alone.
        g.j.offers.clear();
        g.reconcile_offers(&window);
        assert_eq!(g.view(Instant::now()).offers[0].mac, Some(mac.clone()));
        assert!(!g.view(Instant::now()).offers[0].chosen);

        // A legacy report never erases a newer client's known location.
        let old: OwnerAsk = serde_json::from_value(serde_json::json!({
            "do": "offer_agent", "name": "builder", "runtime": "claude"
        }))
        .unwrap();
        let (legacy_id, _) = ask_with(&mut h, &mut g, &relay, old, &mut seq, &sous);
        assert!(matches!(
            g.answer(&legacy_id),
            Some(Ok(Answer::AgentJoined(_)))
        ));
        assert_eq!(h.owner_agents()[0].mac, Some(mac.clone()));

        // Returning after a host Remove goes through the held-offer path, including its disk copy.
        h.remove_agent("m1", "builder").unwrap();
        let again = OwnerAsk::OfferAgent {
            name: "builder".into(),
            runtime: "claude".into(),
            mac: Some(mac.clone()),
            location_only: false,
            previous_mac: None,
        };
        ask_with(&mut h, &mut g, &relay, again, &mut seq, &sous);
        assert_eq!(h.shared_owner_agents(true)[0].mac, Some(mac.clone()));
        assert!(h.shared_owner_agents(false).is_empty());
        let mut h = HostRoom::load(&d.path().join("host"), &project)
            .unwrap()
            .unwrap();
        h.on_frame(host_hello(Some(seq)), &sous, &relay);
        let held = h.room.held[0].id.clone();
        let (out, done) = h.approve("m1", &held, &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(h.shared_owner_agents(false)[0].mac, Some(mac));
    }

    #[test]
    fn agent_mac_waits_for_a_capable_host_then_fills_a_legacy_location() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mac = located_mac("zqxv-device-two", &g.j.room, "Studio");
        g.offer_on(
            "builder",
            &[("builder".into(), "claude".into())],
            Some(mac.clone()),
        )
        .unwrap();
        g.pin_offer("builder", Some("node-builder".into()));
        // Before any capability marker, the ask has exactly the old fields.
        let body = g.asks.last().unwrap().frame.body.as_ref().unwrap();
        let (_, plain) = g.key.open(Sender::Guest, "send", &g.j.room, body).unwrap();
        let plain = String::from_utf8(plain).unwrap();
        let request: serde_json::Value = serde_json::from_str(&plain).unwrap();
        assert_eq!(
            request["ask"],
            serde_json::json!({
                "do": "offer_agent", "name": "builder", "runtime": "claude"
            })
        );
        assert!(!plain.contains("mac"));
        assert!(!plain.contains("zqxv-device"));
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(h.owner_agents()[0].mac, None);
        // An older saved, explicitly chosen offer is filled from this Mac's next connection.
        g.j.offers[0].mac = None;
        g.local_mac = Some(Arc::new(crate::agent_mac::Local::given(
            "zqxv-device-two",
            "Studio",
        )));
        let capability = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        for f in relayed(vec![capability], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(h.owner_agents()[0].mac, Some(mac.clone()));
        // Knowing another Mac's agent from the list never claims that it runs here.
        g.j.offers[0].chosen = false;
        g.j.offers[0].mac = None;
        g.note_local_mac(mac);
        assert_eq!(g.j.offers[0].mac, None);
    }

    #[test]
    fn agent_mac_reports_from_two_macs_with_the_same_agent_name_settle() {
        use crate::room::RoomRole::{Collaborator, Owner};
        for runtime in ["claude", "codex"] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut first) = pair(d.path());
            let relay = people(Owner, Collaborator);
            let sous = FakeSous::default();
            let mut seq = 0;
            h.refresh(&relay).unwrap();
            h.admit("m1", &sous, &relay).1.unwrap();
            first.hello(true, None, Some(Owner));
            let capability = h
                .snapshot("agents", &serde_json::json!({"agents": []}))
                .unwrap();
            for f in relayed(vec![capability], HOST, &mut seq) {
                first.on_frame(f, Instant::now());
            }
            let mut second =
                GuestRoom::open(d.path(), d.path().join("second.json"), first.j.clone()).unwrap();
            second.hello(true, None, Some(Owner));
            let a = located_mac("zqxv-device-one", &first.j.room, "Studio");
            let b = located_mac("zqxv-device-two", &first.j.room, "Studio");
            let mine = [("builder".into(), "claude".into())];
            first.offer_on("builder", &mine, Some(a.clone())).unwrap();
            first.pin_offer("builder", Some("node-a".into()));
            trade(&mut h, &mut first, &relay, &mut seq, &sous);
            second
                .offer_on(
                    "builder",
                    &[("builder".into(), runtime.into())],
                    Some(b.clone()),
                )
                .unwrap();
            second.pin_offer("builder", Some("node-b".into()));
            trade(&mut h, &mut second, &relay, &mut seq, &sous);
            assert_eq!(h.owner_agents()[0].mac, Some(b.clone()));
            let f = h
                .snapshot("agents", &serde_json::json!({"agents": []}))
                .unwrap();
            for f in relayed(vec![f], HOST, &mut seq) {
                first.on_frame(f.clone(), Instant::now());
                second.on_frame(f, Instant::now());
            }
            assert!(
                first.j.offers[0].ask.is_none(),
                "another Mac's id is not refreshed"
            );
            assert!(second.j.offers[0].ask.is_none());
            // A location-only ask already in flight cannot overwrite the newer explicit Add either.
            let stale = OwnerAsk::OfferAgent {
                name: "builder".into(),
                runtime: "claude".into(),
                mac: Some(a),
                location_only: true,
                previous_mac: None,
            };
            ask_with(&mut h, &mut first, &relay, stale, &mut seq, &sous);
            assert_eq!(h.owner_agents()[0].mac, Some(b));
            assert!(h
                .snapshot("agents", &serde_json::json!({"agents": []}))
                .is_none());
        }
    }

    #[test]
    fn agent_mac_refresh_refusal_keeps_admission_and_a_stale_refresh_never_rejoins() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        g.offer("builder", &[("builder".into(), "claude".into())])
            .unwrap();
        g.pin_offer("builder", Some("node-builder".into()));
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        g.note_local_mac(located_mac("zqxv-device-one", &g.j.room, "Studio"));
        let f = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert!(g.j.offers[0].ask.as_ref().unwrap().location_only);
        let stopped = d.path().join("host").join(crate::stop::FILE);
        std::fs::write(&stopped, "{}").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(g.j.offers[0].state, OfferState::Approved);
        assert!(g.j.offers[0].added());
        assert_eq!(h.owner_agents().len(), 1);
        std::fs::remove_file(stopped).unwrap();
        // Retry from the last snapshot, then remove the agent before that report arrives.
        let last = g.agents().unwrap();
        g.reconcile_offers(&last);
        assert!(g.j.offers[0].ask.as_ref().unwrap().location_only);
        h.remove_agent("m1", "builder").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert!(h.owner_agents().is_empty());
        assert!(h.room.held.is_empty(), "a report cannot ask to rejoin");
        let f = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(g.j.offers[0].state, OfferState::Removed);
        assert!(g.j.offers[0].ask.is_none());
    }

    #[test]
    fn agent_mac_rebinds_a_recorded_move_and_location_logs_have_no_remove_undo() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let f = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let old_mac = located_mac("zqxv-device-one", ROOM, "Studio");
        g.offer_on(
            "builder",
            &[("builder".into(), "claude".into())],
            Some(old_mac.clone()),
        )
        .unwrap();
        g.pin_offer("builder", Some("node-builder".into()));
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        let moved = h
            .room
            .moved_to("https://yoke.is", NEW_ROOM, "org_1", HOST, 1);
        let mut h = HostRoom::new(&d.path().join("host"), moved).unwrap();
        h.on_frame(host_hello(Some(0)), &sous, &relay);
        g.moved(
            &Moving {
                relay: "https://yoke.is".into(),
                room: NEW_ROOM.into(),
                secret: "unused".into(),
            },
            "m1".into(),
            None,
        )
        .unwrap();
        let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
        g.hello(true, None, Some(Owner));
        g.local_mac = Some(Arc::new(crate::agent_mac::Local::given(
            "zqxv-device-one",
            "Renamed Studio",
        )));
        assert_eq!(
            g.j.mac_before,
            ["oGLsUH8Gmbb1nNkaBQqwHmwWMW3B92bwMxsINQLfunI"]
        );
        assert_eq!(g.j.room, NEW_ROOM);
        let renamed = located_mac("zqxv-device-one", NEW_ROOM, "Renamed Studio");
        assert_ne!(renamed.id, old_mac.id);
        let f = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        let mut seq = 0;
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(h.shared_owner_agents(false)[0].mac, Some(renamed.clone()));
        let path = d.path().join("host/room-owner-actions.jsonl");
        let log = std::fs::read_to_string(&path).unwrap();
        let line: serde_json::Value = serde_json::from_str(log.lines().last().unwrap()).unwrap();
        assert_eq!(line["do"], "agent_mac");
        assert_eq!(line["before"]["name"], "Studio");
        assert_eq!(line["ask"]["previous_mac"], old_mac.id);
        assert!(line["undo"].is_null());
        let unchanged = OwnerAsk::OfferAgent {
            name: "builder".into(),
            runtime: "claude".into(),
            mac: Some(renamed),
            location_only: true,
            previous_mac: None,
        };
        ask_with(&mut h, &mut g, &relay, unchanged, &mut seq, &sous);
        assert_eq!(std::fs::read_to_string(path).unwrap(), log);
    }

    #[test]
    fn agent_mac_rebinds_both_populated_joined_copies_after_a_fold() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut old) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        old.hello(true, None, Some(Owner));
        let f = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            old.on_frame(f, Instant::now());
        }
        let mac = located_mac("zqxv-device-one", &old.j.room, "Studio");
        old.offer_on(
            "builder",
            &[("builder".into(), "claude".into())],
            Some(mac.clone()),
        )
        .unwrap();
        old.pin_offer("builder", Some("node-builder".into()));
        trade(&mut h, &mut old, &relay, &mut seq, &sous);
        let mut joined = old.j.clone();
        joined.room = NEW_ROOM.into();
        joined.relay = "https://yoke.is".into();
        joined.mac_before.clear();
        joined.last_seq = 0;
        joined.offers.clear();
        joined.agents = None;
        let path = d.path().join("guest/new-room.json");
        let mut new = GuestRoom::open(&d.path().join("guest"), path.clone(), joined).unwrap();
        new.local_mac = Some(Arc::new(crate::agent_mac::Local::given(
            "zqxv-device-one",
            "Studio",
        )));
        new.hello(true, None, Some(Owner));
        assert!(
            new.current_mac().is_none(),
            "no location is offered before the host supports it"
        );
        let moved = h
            .room
            .moved_to("https://yoke.is", NEW_ROOM, "org_1", HOST, 1);
        let mut h = HostRoom::new(&d.path().join("host"), moved).unwrap();
        h.on_frame(host_hello(Some(0)), &sous, &relay);
        let f = h
            .snapshot("agents", &serde_json::json!({"agents": []}))
            .unwrap();
        let mut seq = 0;
        for f in relayed(vec![f], HOST, &mut seq) {
            new.on_frame(f, Instant::now());
        }
        assert_ne!(new.current_mac().unwrap().id, mac.id);
        new.offer_on(
            "probe",
            &[("probe".into(), "codex".into())],
            new.current_mac(),
        )
        .unwrap();
        new.pin_offer("probe", Some("node-probe".into()));
        trade(&mut h, &mut new, &relay, &mut seq, &sous);
        assert_eq!(h.owner_agents().len(), 2);
        assert_eq!(h.owner_agents()[0].mac.as_ref(), Some(&mac));
        assert_eq!(
            h.owner_agents()[1].mac.as_ref().unwrap().id,
            new.current_mac().unwrap().id
        );
        let all = opened(&d.path().join("guest"));
        all.put(old);
        all.put(new);
        let old = all
            .rooms
            .lock()
            .unwrap()
            .iter()
            .find(|r| r.id == ROOM)
            .unwrap()
            .room
            .clone();
        assert_eq!(fold(&all.rooms, &old, NEW_ROOM), Beside::Folded);
        let mut kept = GuestRoom::load(&d.path().join("guest"), &path)
            .unwrap()
            .unwrap();
        kept.hello(true, None, Some(Owner));
        assert!(kept
            .j
            .offers
            .iter()
            .all(|o| o.added() && o.state == OfferState::Approved));
        kept.local_mac = Some(Arc::new(crate::agent_mac::Local::given(
            "zqxv-device-one",
            "Renamed Studio",
        )));
        let renamed = located_mac("zqxv-device-one", NEW_ROOM, "Renamed Studio");
        assert_ne!(renamed.id, mac.id);
        for _ in 0..3 {
            if let Some(f) = h.snapshot("agents", &serde_json::json!({"agents": []})) {
                for f in relayed(vec![f], HOST, &mut seq) {
                    kept.on_frame(f, Instant::now());
                }
            }
            trade(&mut h, &mut kept, &relay, &mut seq, &sous);
        }
        let shared = h.shared_owner_agents(false);
        assert_eq!(shared.len(), 2);
        assert!(shared.iter().all(|a| a.mac.as_ref() == Some(&renamed)));
    }

    #[test]
    fn agent_mac_scope_cannot_be_chosen_by_a_host_snapshot() {
        use crate::room::RoomRole::Owner;
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        g.j.room = NEW_ROOM.into();
        g.hello(true, None, Some(Owner));
        g.local_mac = Some(Arc::new(crate::agent_mac::Local::given(
            "zqxv-device-one",
            "Studio",
        )));
        let other = located_mac("zqxv-device-one", ROOM, "Studio");
        let snapshot = serde_json::json!({
            "owner_agent_mac": true,
            "owner_agent_mac_scope": "oGLsUH8Gmbb1nNkaBQqwHmwWMW3B92bwMxsINQLfunI",
            "owner_agents": [{"member": g.j.member, "owner": "Sam", "name": "builder", "runtime": "claude", "mac": other}]
        });
        g.j.agents = Some(snapshot.clone());
        let ours = g.current_mac().unwrap();
        assert_ne!(ours.id, other.id);
        g.j.offers.push(Offer {
            mac: Some(ours),
            name: "builder".into(),
            runtime: "claude".into(),
            state: OfferState::Approved,
            chosen: true,
            node: Some("node-builder".into()),
            ask: None,
        });
        assert!(g.may_offer());
        g.reconcile_offers(&snapshot);
        assert!(g.j.mac_before.is_empty());
        assert!(
            g.j.offers[0].ask.is_none(),
            "a foreign location is not replaced without a recorded move"
        );
    }

    #[test]
    fn legacy_agent_mac_records_remain_readable() {
        let record = serde_json::json!({
            "member": "m1", "owner": "Sam", "name": "builder", "runtime": "claude",
            "approved_at": 0
        });
        let stored: crate::room::OwnerAgent = serde_json::from_value(record.clone()).unwrap();
        let shared: crate::room::SharedOwnerAgent = serde_json::from_value(record).unwrap();
        assert_eq!(stored.mac, None);
        assert_eq!(shared.mac, None);
        let offer: Offer = serde_json::from_value(serde_json::json!({
            "name": "builder", "runtime": "claude", "state": {"state": "approved"}
        }))
        .unwrap();
        assert_eq!(offer.mac, None);
    }

    #[test]
    fn an_admitted_owners_own_agent_joins_unasked_and_one_the_host_removed_waits() {
        use crate::room::RoomRole::{Collaborator, Lead, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        let offer = |name: &str, runtime: &str| OwnerAsk::OfferAgent {
            mac: None,
            location_only: false,
            previous_mac: None,
            name: name.into(),
            runtime: runtime.into(),
        };
        h.refresh(&relay).unwrap();
        h.room.auto_approve = false;
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        // The agent Sam adds joins at once: nothing waits for the host, and nothing starts on
        // their Mac.
        let mine = [("builder".to_string(), "claude".to_string())];
        g.offer("builder", &mine).unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(g.view(Instant::now()).offers[0].state, OfferState::Approved);
        assert!(h.room.held.is_empty() && sous.hired.borrow().is_empty());
        // Everyone in the project sees it under Sam.
        let snap = serde_json::json!({"kitchen_id": "k", "agents": []});
        let f = h.snapshot("agents", &snap).unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let seen = g.j.agents.clone().unwrap()["owner_agents"].clone();
        assert_eq!(
            seen,
            serde_json::json!([{"member": "m1", "owner": "Sam", "name": "builder", "runtime": "claude"}])
        );
        // The host can read who brought it, in both logs, with its undo.
        let project = h.room.project.clone();
        let audit = crate::audit::read(&d.path().join("host"), &project).unwrap();
        let said: Vec<_> = audit.entries.iter().map(|e| e.action.as_str()).collect();
        assert_eq!(
            said,
            ["Sam brought their own agent builder, which runs on their Mac"]
        );
        // In milliseconds: in seconds, the window dates it January 1970.
        let at = audit.entries[0].at;
        assert!(at > 1_700_000_000_000, "{at}");
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(
            log.contains(r#""undo":"remove the agent builder""#),
            "{log}"
        );
        // A new agent on the host's Mac and login starts with nobody asked too.
        let hire = OwnerAsk::Hire {
            name: "helper".into(),
            backend: "claude".into(),
        };
        let (id, _) = ask_with(&mut h, &mut g, &relay, hire, &mut seq, &sous);
        assert_eq!(g.answer(&id), Some(Ok(Answer::Hired("helper".into()))));
        // Once the host removes Sam's own, Sam can't put it back without them, by another case or
        // after a restart of the host's Yoke either.
        h.remove_agent("m1", "Builder").unwrap();
        let mut h = HostRoom::load(&d.path().join("host"), &project)
            .unwrap()
            .unwrap();
        h.on_frame(host_hello(Some(seq)), &sous, &relay);
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            offer("BUILDER", "codex"),
            &mut seq,
            &sous,
        );
        assert!(g.is_held(&id) && h.owner_agents().is_empty());
        h.room.held.clear();
        // At most 50 of one person's agents are in at once.
        for i in 0..50 {
            let ask = offer(&format!("a{i}"), "claude");
            ask_with(&mut h, &mut g, &relay, ask, &mut seq, &sous);
        }
        assert_eq!(h.owner_agents().len(), 50);
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            offer("a50", "claude"),
            &mut seq,
            &sous,
        );
        let full = crate::room::OWNER_AGENTS_FULL;
        assert_eq!(g.answer(&id), Some(Err(format!("{full}."))));
        // Anyone in another role is refused by the host's app, whatever their window sends.
        for role in [Lead, Collaborator, Viewer] {
            let relay = people(role, Collaborator);
            h.refresh(&relay).unwrap();
            let (id, _) = ask_with(
                &mut h,
                &mut g,
                &relay,
                offer("spy", "claude"),
                &mut seq,
                &sous,
            );
            assert_eq!(
                g.answer(&id),
                Some(Err(format!("{}.", crate::room::OWNERS_OFFER)))
            );
            assert!(h.owner_agents().is_empty() && h.room.held.is_empty());
        }
    }

    #[test]
    fn the_project_hears_only_of_the_agents_their_person_adds() {
        use crate::room::RoomRole::{Collaborator, Owner};
        fn files(dir: &Path) -> String {
            (std::fs::read_dir(dir).unwrap().flatten())
                .map(|e| match e.path() {
                    p if p.is_dir() => files(&p),
                    p => String::from_utf8_lossy(&std::fs::read(p).unwrap()).into_owned(),
                })
                .collect()
        }
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mine = [
            ("acme-merger".to_string(), "claude".to_string()),
            ("builder".to_string(), "claude".to_string()),
        ];
        // Connected and let in, with two agents running: nothing is on its way by itself.
        assert!(g.outgoing(&HashSet::new()).is_empty());
        // One that isn't running here can't be added, and the refusal names none that are.
        let no = g.offer("ghost", &mine).unwrap_err();
        assert_eq!(no, "That agent isn't running on this Mac.");
        assert!(g.outgoing(&HashSet::new()).is_empty());
        let shown = g.offer("Builder", &mine).unwrap();
        assert_eq!(shown.len(), 1);
        assert_eq!(g.outgoing(&HashSet::new()).len(), 1);
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        let names: Vec<_> = h.owner_agents().iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["builder"]);
        // Nothing kept by either side names the other agent, and nor does what everyone is sent.
        let snap = serde_json::json!({"kitchen_id": "k", "agents": []});
        let f = h.snapshot("agents", &snap).unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let everyone = g.agents().unwrap().to_string();
        let kept = files(d.path());
        assert!(kept.contains("builder") && everyone.contains("builder"));
        assert!(!kept.contains("acme-merger") && !everyone.contains("acme-merger"));
    }

    #[test]
    fn an_offer_saved_before_agents_were_added_by_hand_is_not_sent_after_a_restart() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let file = d.path().join("guest").join(FILE);
        let restart = || {
            let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
            g.hello(true, None, Some(Owner));
            g
        };
        // As the Yoke that offered every running agent by itself saved them: a name, a kind, a
        // state and the unanswered ask, with nothing to say whether anyone picked the agent.
        let old_format = || {
            let mut j: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
            for o in j["offers"].as_array_mut().unwrap() {
                let o = o.as_object_mut().unwrap();
                o.remove("chosen");
                assert!(o.contains_key("ask"));
                let known = ["name", "runtime", "state", "ask"];
                assert!(o.keys().all(|k| known.contains(&k.as_str())), "{o:?}");
            }
            std::fs::write(&file, j.to_string()).unwrap();
        };
        let mine = [("acme-merger".to_string(), "claude".to_string())];
        // Nothing goes after the restart, and the host never hears the name.
        g.offer("acme-merger", &mine).unwrap();
        old_format();
        g = restart();
        assert!(g.outgoing(&HashSet::new()).is_empty());
        assert!(g.view(Instant::now()).offers.is_empty());
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert!(h.owner_agents().is_empty() && h.room.held.is_empty());
        // Added by its person, it goes, and an unanswered Add goes again after a restart.
        g.offer("acme-merger", &mine).unwrap();
        let mut g = restart();
        assert_eq!(g.outgoing(&HashSet::new()).len(), 1);
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(h.owner_agents().len(), 1);
        assert_eq!(g.view(Instant::now()).offers[0].state, OfferState::Approved);
        // So does an unanswered Withdraw, from either version.
        g.withdraw_offer("acme-merger").unwrap();
        old_format();
        let mut g = restart();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert!(h.owner_agents().is_empty());
        // One the host already holds stays listed, so its person can take it back, and isn't
        // sent again; the host's Approve shows once their list has it.
        removed_before(&mut h, &["acme-merger"]);
        g.offer_again("acme-merger").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(h.room.held.len(), 1);
        assert_eq!(g.view(Instant::now()).offers[0].state, OfferState::Waiting);
        old_format();
        let mut g = restart();
        assert!(g.outgoing(&HashSet::new()).is_empty());
        assert_eq!(g.view(Instant::now()).offers[0].state, OfferState::Waiting);
        let id = h.room.held[0].id.clone();
        h.approve("m1", &id, &sous).1.unwrap();
        let snap = serde_json::json!({"kitchen_id": "k", "agents": []});
        let list = h.snapshot("agents", &snap).unwrap();
        for f in relayed(vec![list], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(g.view(Instant::now()).offers[0].state, OfferState::Approved);
        // So does the list saved here, when Yoke stopped before the row changed.
        let was_waiting = std::fs::read_to_string(&file).unwrap();
        let mut j: serde_json::Value = serde_json::from_str(&was_waiting).unwrap();
        j["offers"][0]["state"] = serde_json::json!({"state": "waiting"});
        std::fs::write(&file, j.to_string()).unwrap();
        let mut g = restart();
        assert_eq!(g.view(Instant::now()).offers[0].state, OfferState::Approved);
        // The host's Deny of one it held reaches its person, who can then offer it again.
        g.withdraw_offer("acme-merger").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        removed_before(&mut h, &["acme-merger"]);
        g.offer_again("acme-merger").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        old_format();
        let mut g = restart();
        assert!(g.outgoing(&HashSet::new()).is_empty());
        let id = h.room.held[0].id.clone();
        let (out, done) = h.discard("m1", &id, &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(g.view(Instant::now()).offers[0].state, OfferState::Declined);
        g.offer_again("acme-merger").unwrap();
        assert_eq!(g.outgoing(&HashSet::new()).len(), 1);
    }

    #[test]
    fn an_agent_the_project_already_lists_shows_to_its_person_with_withdraw() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let mut seq = 0;
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        g.offer("scout", &[("scout".to_string(), "claude".to_string())])
            .unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert_eq!(h.owner_agents().len(), 1);
        // This Mac no longer has a record of it, as when an earlier Yoke's offer was dropped.
        g.j.offers.clear();
        let snap = serde_json::json!({"kitchen_id": "k", "agents": []});
        let f = h.snapshot("agents", &snap).unwrap();
        for f in relayed(vec![f], HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let shown = g.view(Instant::now()).offers;
        assert_eq!(shown.len(), 1);
        assert_eq!(
            (shown[0].name.as_str(), &shown[0].state),
            ("scout", &OfferState::Approved)
        );
        // Nor does it take a new list: the one saved here is enough when Yoke starts.
        g.j.offers.clear();
        g.persist();
        let mut g = load_first(&d.path().join("guest")).unwrap().unwrap();
        g.hello(true, None, Some(Owner));
        assert_eq!(g.view(Instant::now()).offers[0].name, "scout");
        // The window is told this Mac hasn't added it, and an Add that finds no such agent here says so.
        let said = |o: &[OfferView]| serde_json::to_value(o).unwrap()[0]["chosen"].clone();
        assert_eq!(said(&g.view(Instant::now()).offers), false);
        let none = g.offer("scout", &[]).unwrap_err();
        assert_eq!(none, NOT_ON_THIS_MAC);
        assert_eq!(said(&g.view(Instant::now()).offers), false);
        let mine = [("scout".to_string(), "claude".to_string())];
        g.offer("scout", &mine).unwrap();
        g.pin_offer("scout", Some("node-1".into()));
        assert_eq!(said(&g.view(Instant::now()).offers), true);
        g.withdraw_offer("scout").unwrap();
        trade(&mut h, &mut g, &relay, &mut seq, &sous);
        assert!(h.owner_agents().is_empty());
    }

    #[test]
    fn an_owners_agent_the_host_removed_waits_for_their_approve_and_deny_declines_it() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let offer = |name: &str| OwnerAsk::OfferAgent {
            mac: None,
            location_only: false,
            previous_mac: None,
            name: name.into(),
            runtime: "gemini".into(),
        };
        removed_before(&mut h, &["Scout", "probe"]);
        // Held for the host, with or without a rule that lets messages through.
        h.room.auto_approve = true;
        let (id, _) = ask_with(&mut h, &mut g, &relay, offer("scout"), &mut seq, &sous);
        assert!(g.is_held(&id) && g.answer(&id).is_none());
        assert!(
            h.release_passing(&sous).is_empty(),
            "only the host's Approve"
        );
        let held = &h.room.held[0];
        assert_eq!(
            held.text,
            "Let scout, a Gemini agent on their Mac, join again"
        );
        assert_eq!(held.for_window().offer.unwrap().reply, "");
        // A second offer of the same agent while it waits is turned down.
        let (twin, _) = ask_with(&mut h, &mut g, &relay, offer("SCOUT"), &mut seq, &sous);
        assert_eq!(
            g.answer(&twin),
            Some(Err(format!("{}.", crate::room::OFFER_WAITING)))
        );
        assert_eq!(h.room.held.len(), 1);
        // It waits through a restart, then Approve records it for Sam, starting nothing here.
        let project = h.room.project.clone();
        let mut h = HostRoom::load(&d.path().join("host"), &project)
            .unwrap()
            .unwrap();
        h.on_frame(host_hello(Some(seq)), &sous, &relay);
        let (out, done) = h.approve("m1", &id, &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(g.answer(&id), Some(Ok(Answer::AgentJoined("scout".into()))));
        assert!(sous.hired.borrow().is_empty());
        let approved: Vec<_> = (h.owner_agents().iter())
            .map(|a| (a.member.as_str(), a.name.as_str(), a.runtime.as_str()))
            .collect();
        assert_eq!(approved, [("m1", "scout", "gemini")]);
        assert!(h.room.held.is_empty());
        // Offered again (another session, a restart of Sam's Yoke), it is answered at once.
        let (again, back) = ask_with(&mut h, &mut g, &relay, offer("scout"), &mut seq, &sous);
        assert!(!back.is_empty() && !g.is_held(&again));
        assert_eq!(
            g.answer(&again),
            Some(Ok(Answer::AgentJoined("scout".into())))
        );
        assert!(h.room.held.is_empty());
        // Logged under who asked, with removing the agent as its undo.
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(
            log.contains(r#""do":"offer_agent""#)
                && log.contains(r#""by":"m1""#)
                && log.contains(r#""undo":"remove the agent scout""#),
            "{log}"
        );
        // Deny tells Sam the host declined it, and records nothing.
        let (id, _) = ask_with(&mut h, &mut g, &relay, offer("probe"), &mut seq, &sous);
        assert!(g.is_held(&id));
        let (out, done) = h.discard("m1", &id, &sous);
        done.unwrap();
        for f in relayed(out, HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::DECLINED)))
        );
        assert_eq!(h.owner_agents().len(), 1);
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        let line = log.lines().find(|l| l.contains(r#""name":"probe""#));
        let line = line.unwrap_or_else(|| panic!("probe not logged: {log}"));
        assert!(
            line.contains(crate::room::DECLINED) && !line.contains("undo"),
            "{line}"
        );
        // Both answers are in the project's audit log with the request they settle.
        let audit = crate::audit::read(&d.path().join("host"), &project).unwrap();
        let said: Vec<String> = audit.entries.into_iter().map(|e| e.action).collect();
        for want in [
            "asked to let their agent scout join",
            "approved their agent scout joining",
            "denied their agent probe joining",
        ] {
            assert!(said.iter().any(|a| a.contains(want)), "{want}: {said:?}");
        }
        // Approved again, it is an agent like any other: the same name as another kind takes its place.
        let grok = OwnerAsk::OfferAgent {
            mac: None,
            location_only: false,
            previous_mac: None,
            name: "scout".into(),
            runtime: "grok".into(),
        };
        let (id, _) = ask_with(&mut h, &mut g, &relay, grok, &mut seq, &sous);
        assert_eq!(g.answer(&id), Some(Ok(Answer::AgentJoined("scout".into()))));
        let kinds: Vec<_> = h.owner_agents().iter().map(|a| a.runtime.clone()).collect();
        assert_eq!(kinds, ["grok"]);
        // The host's undo removes it; the next offer asks again.
        assert!(h.remove_owner_agent("m1", "Scout"));
        assert!(h.owner_agents().is_empty());
        let (id, _) = ask_with(&mut h, &mut g, &relay, offer("scout"), &mut seq, &sous);
        assert!(g.is_held(&id));
    }

    #[test]
    fn only_an_admitted_owner_offers_agents_and_not_while_stopped() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let offer = |name: &str, runtime: &str| OwnerAsk::OfferAgent {
            mac: None,
            location_only: false,
            previous_mac: None,
            name: name.into(),
            runtime: runtime.into(),
        };
        for (ask, why) in [
            (offer("two words", "claude"), crate::room::AGENT_NAME),
            (offer("help", "claude"), crate::room::AGENT_NAME_HELP),
            (offer("Help", "claude"), crate::room::AGENT_NAME_HELP),
            (offer("scout", "llama"), crate::room::NOT_AN_AGENT_KIND),
            (
                offer("Concierge", "claude"),
                crate::room::AGENT_NAME_RESERVED,
            ),
            (offer("sous", "codex"), crate::room::AGENT_NAME_RESERVED),
        ] {
            let (id, _) = ask_with(&mut h, &mut g, &relay, ask, &mut seq, &sous);
            assert_eq!(g.answer(&id), Some(Err(format!("{why}."))));
        }
        // One in the project since before the name was kept for Help stays in.
        h.room.owner_agents.push(crate::room::OwnerAgent {
            mac: None,
            member: "m1".into(),
            name: "help".into(),
            runtime: "claude".into(),
            approved_at: 1,
        });
        let ask = offer("help", "claude");
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask, &mut seq, &sous);
        assert_eq!(g.answer(&id), Some(Ok(Answer::AgentJoined("help".into()))));
        h.room.owner_agents.clear();
        // While everything is stopped, no new offer is taken.
        let stopped = d.path().join("host").join(crate::stop::FILE);
        std::fs::write(&stopped, "{}").unwrap();
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            offer("scout", "claude"),
            &mut seq,
            &sous,
        );
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OFFER_STOPPED)))
        );
        std::fs::remove_file(&stopped).unwrap();
        assert!(h.room.held.is_empty());
        // At most 20 of one Owner's offers wait at once.
        let names: Vec<String> = (0..21).map(|i| format!("a{i}")).collect();
        removed_before(
            &mut h,
            &names.iter().map(String::as_str).collect::<Vec<_>>(),
        );
        for i in 0..20 {
            let ask = offer(&format!("a{i}"), "claude");
            let (id, _) = ask_with(&mut h, &mut g, &relay, ask, &mut seq, &sous);
            assert!(g.is_held(&id));
        }
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            offer("a20", "claude"),
            &mut seq,
            &sous,
        );
        let full = crate::room::OFFERS_WAITING_FULL;
        assert_eq!(g.answer(&id), Some(Err(format!("{full}."))));
        h.room.held.clear();
        h.room.removed_agents.clear();
        // A Collaborator, as the relay says now, can't, whatever their window thinks.
        let demoted = people(Collaborator, Collaborator);
        h.refresh(&demoted).unwrap();
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &demoted,
            offer("scout", "claude"),
            &mut seq,
            &sous,
        );
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_OFFER)))
        );
        assert!(h.room.held.is_empty() && h.owner_agents().is_empty());
    }

    #[test]
    fn an_owner_takes_an_agent_back_and_leaving_owner_drops_their_agents() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let offer = |name: &str| OwnerAsk::OfferAgent {
            mac: None,
            location_only: false,
            previous_mac: None,
            name: name.into(),
            runtime: "claude".into(),
        };
        let withdraw = |name: &str| OwnerAsk::WithdrawAgent { name: name.into() };
        let join = |h: &mut HostRoom, g: &mut GuestRoom, name: &str, seq: &mut u64| {
            let (id, _) = ask_with(h, g, &relay, offer(name), seq, &sous);
            assert_eq!(g.answer(&id), Some(Ok(Answer::AgentJoined(name.into()))));
        };
        join(&mut h, &mut g, "scout", &mut seq);
        join(&mut h, &mut g, "probe", &mut seq);
        assert_eq!(h.owner_agents().len(), 2);
        // Taking back an approved one removes it; a waiting one is dropped and its ask answered.
        let (id, _) = ask_with(&mut h, &mut g, &relay, withdraw("Scout"), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Ok(Answer::AgentWithdrawn("Scout".into())))
        );
        let names: Vec<_> = h.owner_agents().iter().map(|a| a.name.clone()).collect();
        assert_eq!(names, ["probe"]);
        removed_before(&mut h, &["lark"]);
        let (waiting, _) = ask_with(&mut h, &mut g, &relay, offer("lark"), &mut seq, &sous);
        assert!(g.is_held(&waiting));
        let (id, _) = ask_with(&mut h, &mut g, &relay, withdraw("lark"), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Ok(Answer::AgentWithdrawn("lark".into())))
        );
        assert_eq!(
            g.answer(&waiting),
            Some(Err(format!("{}.", crate::room::OFFER_WITHDRAWN)))
        );
        assert!(h.room.held.is_empty());
        let project = h.room.project.clone();
        let audit = crate::audit::read(&d.path().join("host"), &project).unwrap();
        assert!(
            (audit.entries.iter()).any(|e| e.action == "Withdrawn: Sam took their agent back"),
            "{:?}",
            audit.entries.iter().map(|e| &e.action).collect::<Vec<_>>()
        );
        // One never offered can't be taken back.
        let (id, _) = ask_with(&mut h, &mut g, &relay, withdraw("nobody"), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::NO_OFFERED_AGENT)))
        );
        // Made a Collaborator by the relay: their agents go.
        h.refresh(&people(Collaborator, Collaborator)).unwrap();
        assert!(h.owner_agents().is_empty());
        // An Owner again, their agent back, then removed: their agents go, and a removed member's
        // offer is never taken in.
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        join(&mut h, &mut g, "scout", &mut seq);
        assert_eq!(h.owner_agents().len(), 1);
        h.revoke("m1", &relay).unwrap();
        assert!(h.owner_agents().is_empty());
        let (id, _) = ask_with(&mut h, &mut g, &relay, offer("probe"), &mut seq, &sous);
        assert!(!g.is_held(&id) && h.room.held.is_empty() && h.owner_agents().is_empty());
        assert_ne!(g.answer(&id), Some(Ok(Answer::AgentJoined("probe".into()))));
    }

    #[test]
    fn a_joined_projects_links_come_from_the_owners_app_and_only_an_admin_asks() {
        use crate::room::RoomRole::{Collaborator, Lead, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (h, mut room) = pair(d.path());
        room.j.admitted = true;
        room.j.host = Some("dana".into());
        room.j.relay = "http://127.0.0.1:9".into();
        let g = Guest::new(d.path().join("guest"));
        let id = room.j.room.clone();
        g.connect(room);
        // The owner's app answers the ask that is waiting with `ack`.
        let answered = |ask: OwnerAsk, hosting, ack: &dyn Fn(&Asking) -> Ack| {
            std::thread::scope(|s| {
                let asked = s.spawn(|| g.project_links(&id, ask, hosting));
                wait_for("the ask", 10, || {
                    g.with(&id, |r| {
                        let Some((id, ack)) = r.asks.first().map(|a| (a.id.clone(), ack(a))) else {
                            return false;
                        };
                        r.answer_ask(&id, ack);
                        true
                    })
                    .unwrap()
                });
                asked.join().unwrap()
            })
        };
        g.with(&id, |r| r.j.access = Owner).unwrap();
        for ask in [
            OwnerAsk::ProjectLinks,
            OwnerAsk::LinkProject { source: "B".into() },
            OwnerAsk::UnlinkProject { id: "lnk_1".into() },
        ] {
            // An older one reads the ask as a message it can't parse.
            let old = |_: &Asking| Ack::Refused {
                error: format!("{NOT_A_MESSAGE}: unknown field `ask`"),
            };
            assert_eq!(answered(ask, false, &old), Err(HOST_TOO_OLD.into()));
        }
        let mut other = pair(&d.path().join("other")).1;
        (other.j.room, other.j.relay) = ("other".into(), "http://127.0.0.1:9".into());
        g.connect(other);
        let away = Some("elsewhere");
        for (hosting, owner, left_out) in [
            (false, "dana", None),
            (true, "dana", away),
            (false, "bo", away),
        ] {
            g.with("other", |r| r.j.host = Some(owner.into())).unwrap();
            let view = serde_json::json!({ "on": true, "left_out": null });
            let answer = serde_json::to_vec(&Answer::ProjectLinks(view)).unwrap();
            let links = |a: &Asking| Ack::Answered {
                reply: a.reply.seal(
                    Sender::Host,
                    crate::room::ANSWER,
                    &h.room.room,
                    &a.id,
                    &answer,
                ),
            };
            let view = answered(OwnerAsk::ProjectLinks, hosting, &links).unwrap();
            assert_eq!(
                view,
                serde_json::json!({ "on": true, "left_out": left_out })
            );
        }
        let off = Ok(serde_json::json!({ "on": false }));
        for role in [Lead, Collaborator, Viewer] {
            g.with(&id, |r| r.j.access = role).unwrap();
            assert_eq!(g.project_links(&id, OwnerAsk::ProjectLinks, true), off);
            let source = "B".into();
            let refused = g.project_links(&id, OwnerAsk::LinkProject { source }, true);
            assert_eq!(refused, Err("Only an Admin can link projects.".into()));
        }
        // An Admin still waiting to be let in.
        g.with(&id, |r| (r.j.access, r.j.admitted) = (Owner, false))
            .unwrap();
        assert_eq!(g.project_links(&id, OwnerAsk::ProjectLinks, true), off);
        assert_eq!(
            g.with(&id, |r| r.asks.len()),
            Ok(0),
            "none of those was sent"
        );
        crate::stop::Halt::halt(&g);
    }

    #[test]
    fn an_unanswered_new_agent_says_it_may_have_been_added() {
        use crate::room::RoomRole::Owner;
        let d = tempfile::tempdir().unwrap();
        let (_, mut room) = pair(d.path());
        room.hello(true, None, Some(Owner));
        room.j.relay = "http://127.0.0.1:9".into();
        let g = Guest::new(d.path().join("guest"));
        let id = room.j.room.clone();
        g.connect(room);
        assert_eq!(
            g.hire_within(&id, "eng2", "claude", Duration::from_millis(150)),
            Err(super::HIRE_UNANSWERED.to_string())
        );
        crate::stop::Halt::halt(&g);
    }

    #[test]
    fn a_help_tickets_link_from_an_older_host_is_neither_shown_nor_saved() {
        let d = tempfile::tempdir().unwrap();
        let (_h, mut g) = pair(d.path());
        let line = |id: &str| {
            serde_json::to_vec(&serde_json::json!({
                "type": "bot", "id": id, "at": 1, "alias": "help", "role": "bot", "from": "Help",
                "text": format!("{id}: Your ticket is at https://yoke.is/support/t/#0123456789abcdef."),
            }))
            .unwrap()
        };
        let own = RoomKey::random();
        g.j.channel_keys.insert("c1".into(), vec![own.encode()]);
        let room = g.j.room.clone();
        let open = (g.key).seal(Sender::Host, "event", &room, "e7", &line("open"));
        let private = own.seal(
            Sender::Host,
            crate::room::CHANNEL,
            &room,
            "e8",
            &line("private"),
        );
        for (kind, body, seq) in [("event", open, 7), (crate::room::CHANNEL, private, 8)] {
            let frame = Frame {
                kind: kind.into(),
                from: Some(HOST.into()),
                body: Some(body),
                seq: Some(seq),
                ..Default::default()
            };
            g.on_frame(frame, Instant::now());
        }
        g.persist();
        let shown = serde_json::to_string(&g.j.events).unwrap();
        for id in ["open", "private"] {
            let line = format!("{id}: Your ticket is at a private link.");
            assert!(shown.contains(&line), "{shown}");
        }
        let saved = std::fs::read_to_string(d.path().join("guest").join(FILE)).unwrap();
        assert!(!saved.contains("support/t/"));
    }

    #[test]
    fn a_help_tickets_link_a_guest_was_sent_before_is_gone_from_the_saved_room() {
        let d = tempfile::tempdir().unwrap();
        let (_h, mut g) = pair(d.path());
        let link = "https://yoke.is/support/t/#0123456789abcdef0123456789abcdef0123456789abcdef";
        g.j.events.insert(
            99,
            Event::Bot {
                id: "m1".into(),
                at: 1,
                alias: "help".into(),
                role: "bot".into(),
                from: "Help".into(),
                text: format!("Filed. Your ticket is at {link}. The Yoke team replies by email."),
                author: Default::default(),
            },
        );
        g.persist();
        let saved = || std::fs::read_to_string(d.path().join("guest").join(FILE)).unwrap();
        assert!(saved().contains("support/t/"));
        let g = load_first(&d.path().join("guest")).unwrap().unwrap();
        let shown = serde_json::to_string(&g.thread()).unwrap();
        assert!(shown.contains("Your ticket is at a private link."));
        assert!(!shown.contains("support/t/"));
        assert!(!saved().contains("support/t/"));
    }

    #[test]
    fn an_owner_or_collaborator_cancels_through_the_hosts_app_and_a_viewer_cannot() {
        use crate::room::RoomRole::{Collaborator, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        let mut seq = 0;
        let cancel = || OwnerAsk::Cancel {
            message: "01MSG".into(),
        };
        for role in [Owner, crate::room::RoomRole::Lead, Collaborator] {
            let relay = people(role, Collaborator);
            h.refresh(&relay).unwrap();
            h.admit("m1", &sous, &relay).1.unwrap();
            g.hello(true, None, Some(role));
            let (id, _) = ask_with(&mut h, &mut g, &relay, cancel(), &mut seq, &sous);
            assert_eq!(g.answer(&id), Some(Ok(Answer::Cancelled)), "{role:?}");
        }
        // The host's app is told who asked, from its own member list, and checks the message is theirs.
        assert_eq!(
            sous.cancelled.borrow().clone(),
            vec![("01MSG".to_string(), "m1".to_string()); 3]
        );
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(log.contains(r#""do":"cancel""#), "{log}");
        // A Viewer's window doesn't ask...
        g.hello(true, None, Some(Viewer));
        assert_eq!(
            g.ask(cancel()),
            Err("Only an Admin or Collaborator can cancel a message.".into())
        );
        // ...and a Viewer, as the host knows them, is refused whatever their window thinks.
        g.hello(true, None, Some(Collaborator));
        let relay = people(Viewer, Collaborator);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, cancel(), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::CANCEL_ROLE)))
        );
        assert_eq!(sous.cancelled.borrow().len(), 3);
        // One still waiting for the host's Approve is dropped on the host by its id here, then
        // goes from this window; one that isn't here is the thread's to show.
        let relay = people(Collaborator, Collaborator);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        h.room.auto_approve = false;
        g.queue("hi", None).unwrap();
        let waiting = g.j.outbox[0].id.clone();
        let sent = g.unacked().into_iter().map(|(_, f)| f).collect();
        for f in relayed(sent, "m1", &mut seq) {
            for back in relayed(h.on_frame(f, &sous, &relay), HOST, &mut seq) {
                g.on_frame(back, Instant::now());
            }
        }
        assert_eq!(g.j.outbox[0].ack, Some(Ack::Held { error: None }));
        assert_eq!(h.room.held.len(), 1);
        let ask = OwnerAsk::Cancel {
            message: waiting.clone(),
        };
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask, &mut seq, &sous);
        assert_eq!(g.answer(&id), Some(Ok(Answer::Cancelled)));
        assert!(h.room.held.is_empty());
        assert_eq!(sous.cancelled.borrow().len(), 3, "no agent had it");
        assert!(!g.withdraw("01MSG"));
        assert!(g.withdraw(&waiting) && g.j.outbox.is_empty());
        // A cancel the host's app confirmed shows at once, and once its own line comes, only that.
        let cancels = |g: &GuestRoom| {
            g.thread()
                .iter()
                .filter(|e| matches!(e, Event::Cancelled { id, .. } if id == "01MSG"))
                .count()
        };
        g.cancelled.push(("01MSG".into(), 5));
        assert_eq!(cancels(&g), 1);
        let line = Event::Cancelled {
            id: "01MSG".into(),
            at: 6,
            deleted: false,
        };
        g.j.events.insert(99, line);
        assert_eq!(cancels(&g), 1);
    }

    /// A host whose room has Sam (a Collaborator) and Kim (a Viewer), and Sam's Yoke. Sam is
    /// Accountable for the task demo-1, and Kim is on its Informed list.
    struct Told {
        dir: tempfile::TempDir,
        host: HostRoom,
        sam: GuestRoom,
        sous: FakeSous,
        seq: u64,
    }

    impl Told {
        fn new() -> Told {
            use crate::room::RoomRole::{Collaborator, Viewer};
            let dir = tempfile::tempdir().unwrap();
            let (mut host, sam) = pair(dir.path());
            let sous = FakeSous::default();
            let relay = people(Collaborator, Viewer);
            host.refresh(&relay).unwrap();
            host.admit("m1", &sous, &relay).1.unwrap();
            host.admit("m2", &sous, &relay).1.unwrap();
            let (picks, who) = (dir.path(), ["Dan".to_string(), "Sam".to_string()]);
            let none = Default::default();
            set_by_name(picks, "P", "demo-1", "Sam", "Dan", &who, none).unwrap();
            let kim = ["Kim".into()];
            crate::arci_lists::set(picks, "P", "demo-1", "informed", &kim, "Dan", &who).unwrap();
            *sous.picks.borrow_mut() = Some(picks.to_path_buf());
            *sous.accountable.borrow_mut() = Some(picks.to_path_buf());
            *sous.beads.borrow_mut() = serde_json::json!([{"id": "demo-1", "title": "Ship it"}]);
            Told {
                dir,
                host,
                sam,
                sous,
                seq: 0,
            }
        }

        /// The host's app looks at the tasks, with demo-1 as `status`, and sends them if they changed.
        fn look(&mut self, status: &str) -> Option<Frame> {
            self.sous.beads.borrow_mut()[0]["status"] = status.into();
            let sent = self.host.tick(&self.sous, true);
            sent.into_iter().find(|f| f.kind == "beads")
        }

        fn restart_the_hosts_yoke(&mut self) {
            let host = HostRoom::load(&self.dir.path().join("host"), "P");
            self.host = host.unwrap().unwrap();
            self.host.forget_snapshots();
        }

        /// What Sam's Yoke says changed once it has `sent`.
        fn told(&mut self, sent: Option<Frame>) -> serde_json::Value {
            for f in relayed(sent.into_iter().collect(), HOST, &mut self.seq) {
                self.sam.on_frame(f, Instant::now());
            }
            let mut changes = self.sam.task_changes();
            for c in changes.as_array_mut().unwrap() {
                let at = c.as_object_mut().unwrap().remove("at");
                assert!(at.unwrap().as_u64() > Some(0));
            }
            changes
        }
    }

    fn demo_1(to: &str) -> serde_json::Value {
        serde_json::json!([{"id": "demo-1", "title": "Ship it", "to": to, "tell": {"m1": "accountable", "m2": "informed"}}])
    }

    #[test]
    fn guests_are_sent_the_tasks_that_became_blocked_or_done_and_whom_each_concerns() {
        let mut t = Told::new();
        assert!(t.sam.task_changes().is_null(), "no tasks have come yet");
        let sent = t.look("open");
        assert_eq!(t.told(sent), serde_json::json!([]));
        let sent = t.look("blocked");
        assert_eq!(t.told(sent), demo_1("blocked"));
        assert!(t.look("blocked").is_none(), "nothing new: not sent again");
        let sent = t.look("closed");
        assert_eq!(t.told(sent), demo_1("done"));
    }

    #[test]
    fn a_change_reaches_guests_even_when_its_task_no_longer_fits_the_frame() {
        let mut t = Told::new();
        // Longer than the space the others leave, so only what is kept for it lets it go.
        let title = "x".repeat(2_000);
        {
            let mut tasks = t.sous.beads.borrow_mut();
            tasks[0]["title"] = title.clone().into();
            let other = |i| serde_json::json!({"id": format!("b-{i}"), "status": "open", "description": "y".repeat(1_000)});
            tasks.as_array_mut().unwrap().extend((0..250).map(other));
            // Who is Accountable for each shares the frame too, and needs room of its own.
            let who = ["Dan".to_string(), "Sam".to_string()];
            for i in 0..250 {
                let id = format!("b-{i}");
                let (dir, none) = (t.dir.path(), Default::default());
                set_by_name(dir, "P", &id, "Sam", "Dan", &who, none).unwrap();
            }
        }
        t.look("open");
        let sent = t.look("closed");
        let mut change = demo_1("done");
        change[0]["title"] = title.into();
        assert_eq!(t.told(sent), change);
        let tasks = t.sam.beads();
        assert!(tasks
            .as_array()
            .unwrap()
            .iter()
            .all(|b| b["id"] != "demo-1"));
        let chosen = t.sam.accountable().unwrap()["chosen"].clone();
        assert_eq!(
            chosen.as_object().unwrap().len(),
            tasks.as_array().unwrap().len()
        );
    }

    #[test]
    fn a_change_seen_while_the_picks_cant_be_read_is_sent_once_they_can() {
        let mut t = Told::new();
        t.look("open");
        let picks = t.sous.picks.take();
        let sent = t.look("closed");
        assert_eq!(t.told(sent), serde_json::json!([]));
        *t.sous.picks.borrow_mut() = picks;
        let sent = t.look("closed");
        assert_eq!(t.told(sent), demo_1("done"));
    }

    #[test]
    fn someone_the_host_adds_while_the_tasks_are_read_is_told() {
        let mut t = Told::new();
        let dir = t.dir.path().to_path_buf();
        let informed = move |names: &[crate::arci_lists::Entry]| {
            let who = ["Dan".to_string()];
            crate::arci_lists::set(&dir, "P", "demo-1", "informed", names, "Dan", &who).unwrap()
        };
        informed(&[]);
        t.look("open");
        *t.sous.meanwhile.borrow_mut() = Some(Box::new(move || informed(&["Kim".into()])));
        let sent = t.look("closed");
        let mut told = demo_1("done");
        // Put on the list, Kim is also told that.
        let kim = serde_json::json!({"id": "demo-1", "title": "Ship it", "list": "informed", "by": "Dan", "to": ["m2"]});
        told.as_array_mut().unwrap().push(kim);
        assert_eq!(t.told(sent), told);
    }

    #[test]
    fn a_guest_the_host_consults_on_a_task_is_sent_who_is_consulting_them() {
        let mut t = Told::new();
        let sent = t.look("open");
        assert_eq!(t.told(sent), serde_json::json!([]));
        let who = ["Dan".to_string()];
        let sam = [crate::arci_lists::Entry::Person {
            id: "m1".into(),
            name: "Sam".into(),
        }];
        crate::arci_lists::set(t.dir.path(), "P", "demo-1", "consulted", &sam, "Dan", &who)
            .unwrap();
        let sent = t.look("open");
        assert_eq!(
            t.told(sent),
            serde_json::json!([{"id": "demo-1", "title": "Ship it", "list": "consulted", "by": "Dan", "to": ["m1"]}])
        );
        assert!(t.look("open").is_none(), "told once: not sent again");
        // Still so after the host's Yoke restarts, and not told again as new.
        t.restart_the_hosts_yoke();
        let sent = t.look("open");
        let told = t.told(sent);
        assert_eq!(told.as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_guest_back_after_the_hosts_yoke_restarted_still_gets_the_change() {
        let mut t = Told::new();
        t.look("open");
        assert!(t.look("closed").is_some(), "sent while Sam was away");
        t.restart_the_hosts_yoke();
        let sent = t.look("closed");
        assert_eq!(t.told(sent), demo_1("done"));
    }

    #[test]
    fn a_change_made_while_the_hosts_yoke_was_closed_is_told_once_its_back() {
        let mut t = Told::new();
        t.look("open");
        t.restart_the_hosts_yoke();
        let sent = t.look("closed");
        assert_eq!(t.told(sent), demo_1("done"));
    }

    #[test]
    fn a_guest_has_no_job_status_when_the_host_sends_none_or_null() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let status = serde_json::json!({"marketing": {"blocked": 1}});
        let mut seq = 0;
        for (snap, seen) in [
            (
                serde_json::json!({"job_status": status}),
                Some(status.clone()),
            ),
            // A host on an older Yoke leaves it out.
            (serde_json::json!({"agents": []}), None),
            (serde_json::json!({"job_status": null}), None),
        ] {
            let f = h.snapshot("agents", &snap).unwrap();
            for f in relayed(vec![f], HOST, &mut seq) {
                g.on_frame(f, Instant::now());
            }
            assert_eq!(g.job_status(), seen, "{snap}");
        }
    }

    #[test]
    fn only_an_owner_changes_the_projects_jobs_whatever_a_collaborators_window_sends() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let jobs = d.path().join("jobs");
        std::fs::create_dir_all(&jobs).unwrap();
        let sous = FakeSous::default();
        *sous.jobs.borrow_mut() = Some(jobs.clone());
        let lead = |name: &str| crate::jobs::Job {
            on: true,
            lead: Some(name.into()),
            ..Default::default()
        };
        let ask = |name: &str, expect| OwnerAsk::Jobs {
            job: "marketing".into(),
            after: Some(Box::new(lead(name))),
            expect,
        };
        let relay = people(Owner, Collaborator);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;

        // An Owner's change is made, under their name from the host's list.
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask("vale", 0), &mut seq, &sous);
        let Some(Ok(Answer::Jobs(view))) = g.answer(&id) else {
            panic!("not saved: {:?}", g.answer(&id));
        };
        assert_eq!(view.jobs["marketing"].lead.as_deref(), Some("vale"));
        let log = crate::jobs::history(&jobs, "P", "marketing").unwrap();
        assert_eq!((log.len(), log[0].by.as_str()), (1, "Sam"));
        // One from a stale view changes nothing.
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask("pine", 0), &mut seq, &sous);
        assert!(matches!(g.answer(&id), Some(Err(e)) if e.contains("changed this job since")));

        // A Collaborator, as the host knows them, is refused by the host's own check even when
        // their window says Owner and so skips its check; nothing is saved.
        let relay = people(Collaborator, Collaborator);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask("pine", 1), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_JOBS)))
        );
        let saved = crate::jobs::view(&jobs, "P").unwrap();
        assert_eq!(saved.jobs["marketing"].lead.as_deref(), Some("vale"));
        assert_eq!(saved.changes["marketing"], 1);

        // A Team lead has a Collaborator's powers, not an Owner's: the host refuses it too.
        let relay = people(crate::room::RoomRole::Lead, Collaborator);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask("pine", 1), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_JOBS)))
        );

        // A Collaborator's or Team lead's own window doesn't send it.
        g.hello(true, None, Some(Collaborator));
        assert!(g.ask(ask("pine", 1)).unwrap_err().contains("Only an Admin"));
        g.hello(true, None, Some(crate::room::RoomRole::Lead));
        assert!(g.ask(ask("pine", 1)).unwrap_err().contains("Only an Admin"));
    }

    #[test]
    fn a_guests_pick_of_one_of_two_people_who_share_a_name_is_saved_as_that_one() {
        use crate::arci_lists::Entry;
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let picks = d.path().join("picks");
        std::fs::create_dir_all(&picks).unwrap();
        let sous = FakeSous::default();
        *sous.accountable.borrow_mut() = Some(picks.clone());
        *sous.beads.borrow_mut() =
            serde_json::json!([{"id": "demo-1", "title": "t", "status": "open"}]);
        let mut relay = people(Collaborator, Owner);
        relay.0[1].name = "Sam".into();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        h.admit("m2", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Collaborator));
        h.tick(&sous, true);
        let mut seq = 0;
        let pick = |member: &str, shown: Option<&str>| OwnerAsk::Accountable {
            bead: "demo-1".into(),
            name: "Sam".into(),
            expect: Some(if shown.is_some() { "Sam" } else { "" }.into()),
            version: None,
            member: Some(member.into()),
            expect_member: shown.map(str::to_string),
        };
        let saved = || crate::accountable::list(&picks, "P").unwrap()["demo-1"].clone();
        let sam = |id: &str| Entry::Person {
            id: id.into(),
            name: "Sam".into(),
        };
        for (member, shown) in [("m2", None), ("m1", Some("m2"))] {
            let (id, _) = ask_with(&mut h, &mut g, &relay, pick(member, shown), &mut seq, &sous);
            let Some(Ok(Answer::AccountableChange { after_id, .. })) = g.answer(&id) else {
                panic!("not set: {:?}", g.answer(&id));
            };
            assert_eq!(after_id.as_deref(), Some(member));
            assert_eq!(saved(), sam(member));
        }
        // A window that still shows the other Sam changes nothing.
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            pick("m2", Some("m2")),
            &mut seq,
            &sous,
        );
        assert!(matches!(g.answer(&id), Some(Err(_))));
        assert_eq!(saved(), sam("m1"));
    }

    #[test]
    fn a_collaborator_changes_who_is_accountable_through_the_hosts_app_and_a_viewer_cannot() {
        use crate::room::RoomRole::{Collaborator, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let picks = d.path().join("picks");
        std::fs::create_dir_all(&picks).unwrap();
        let sous = FakeSous::default();
        *sous.accountable.borrow_mut() = Some(picks.clone());
        *sous.beads.borrow_mut() =
            serde_json::json!([{"id": "demo-1", "title": "t", "status": "open"}]);
        let relay = people(Collaborator, Owner);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        h.admit("m2", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Collaborator));
        let mut seq = 0;
        // As a guest window that says what it showed.
        let set_from = |name: &str, shown: &str| OwnerAsk::Accountable {
            bead: "demo-1".into(),
            name: name.into(),
            expect: Some(shown.into()),
            version: None,
            member: None,
            expect_member: None,
        };
        // As a guest from before that check.
        let set = |name: &str| OwnerAsk::Accountable {
            bead: "demo-1".into(),
            name: name.into(),
            expect: None,
            version: None,
            member: None,
            expect_member: None,
        };
        // Without a task list (none read yet, or the last read failed), it says so rather than "not a task".
        let (id, _) = ask_with(&mut h, &mut g, &relay, set("kim"), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::NO_TASKS_YET)))
        );
        h.tick(&sous, true);
        let (id, _) = ask_with(&mut h, &mut g, &relay, set_from("kim", ""), &mut seq, &sous);
        let Some(Ok(Answer::AccountableChange {
            bead,
            before,
            after,
            version: 1,
            ..
        })) = g.answer(&id)
        else {
            panic!("not set: {:?}", g.answer(&id));
        };
        // Only the task changed, from nobody to Kim; no other picks travel with it.
        assert_eq!(
            (bead.as_str(), before, after.as_deref()),
            ("demo-1", None, Some("Kim"))
        );
        // The next round sends the tasks again, though nothing else changed since the last.
        assert!(h.tick(&sous, true).iter().any(|f| f.kind == "beads"));
        // The same pick again changes nothing, and says so.
        let (id, _) = ask_with(
            &mut h,
            &mut g,
            &relay,
            set_from("Kim", "kim"),
            &mut seq,
            &sous,
        );
        assert!(matches!(
            g.answer(&id),
            Some(Ok(Answer::AccountableChange { before: Some(b), after: Some(a), .. })) if b == "Kim" && a == "Kim"
        ));
        // Someone else changes it to Pat and back to Kim: an Undo of the first change to Kim
        // (change 1) changes nothing, though it's Kim again, and names no one.
        let ppl: Vec<String> = ["Dan", "Kim", "Pat"].map(String::from).into();
        for who in ["Pat", "Kim"] {
            set_by_name(&picks, "P", "demo-1", who, "Dan", &ppl, Default::default()).unwrap();
        }
        let undo = |version| OwnerAsk::Accountable {
            bead: "demo-1".into(),
            name: String::new(),
            expect: Some("kim".into()),
            version: Some(version),
            member: None,
            expect_member: None,
        };
        let (id, _) = ask_with(&mut h, &mut g, &relay, undo(1), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::accountable::CHANGED_SINCE)))
        );
        // An Undo of the latest change goes through.
        let (id, _) = ask_with(&mut h, &mut g, &relay, undo(3), &mut seq, &sous);
        assert!(matches!(
            g.answer(&id),
            Some(Ok(Answer::AccountableChange {
                after: None,
                version: 4,
                ..
            }))
        ));
        let (id, _) = ask_with(&mut h, &mut g, &relay, set_from("kim", ""), &mut seq, &sous);
        assert!(g.answer(&id).is_some_and(|a| a.is_ok()));
        // A guest from before the check is answered with the picks, as it expects, and only
        // those for tasks the host shares.
        set_by_name(
            &picks,
            "P",
            "secret-2",
            "Dan",
            "Dan",
            &["Dan".to_string()],
            Default::default(),
        )
        .unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, set("kim"), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Ok(Answer::Accountable(
                [("demo-1".to_string(), "Kim".to_string())].into()
            )))
        );
        // Logged under the asker's name from the host's own list.
        let log = std::fs::read_to_string(picks.join(crate::accountable::LOG)).unwrap();
        assert!(log.contains(r#""by":"Sam""#), "{log}");
        // Only the project's people can be Accountable: an agent, or a stranger, is refused.
        let (id, _) = ask_with(&mut h, &mut g, &relay, set("cl-106"), &mut seq, &sous);
        assert!(matches!(g.answer(&id), Some(Err(e)) if e.contains("can't be Accountable")));
        // Only a task the host has shared: nothing else lands in its file.
        let other = OwnerAsk::Accountable {
            bead: "made-up-1".into(),
            name: "Kim".into(),
            expect: None,
            version: None,
            member: None,
            expect_member: None,
        };
        let (id, _) = ask_with(&mut h, &mut g, &relay, other, &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::NOT_A_TASK)))
        );
        // A Viewer, as the host knows them, can't change it, whatever their window thinks.
        let relay = people(Viewer, Owner);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, set(""), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::ACCOUNTABLE_ROLE)))
        );
        assert_eq!(
            crate::accountable::list(&picks, "P")
                .unwrap()
                .get("demo-1")
                .map(crate::arci_lists::Entry::name),
            Some("Kim")
        );
        // A Viewer's own window doesn't send it.
        g.hello(true, None, Some(Viewer));
        assert!(g
            .ask(set("Kim"))
            .unwrap_err()
            .contains("Admin or Collaborator"));
    }

    #[test]
    fn guests_are_sent_the_names_of_the_viewers_let_in_and_never_an_email() {
        use crate::room::{Member, RoomRole};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let picks = d.path().join("picks");
        std::fs::create_dir_all(&picks).unwrap();
        let sous = FakeSous::default();
        *sous.beads.borrow_mut() =
            serde_json::json!([{"id": "demo-1", "title": "t", "status": "open"}]);
        *sous.accountable.borrow_mut() = Some(picks);
        let relay = people(RoomRole::Collaborator, RoomRole::Viewer);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        let mut seq = 0;
        let mut sent = |h: &mut HostRoom| {
            let frames: Vec<_> = (h.tick(&sous, true).into_iter())
                .filter(|f| f.kind == "beads")
                .collect();
            assert_eq!(frames.len(), 1, "a change in who is let in is sent");
            g.on_frame(relayed(frames, HOST, &mut seq).remove(0), Instant::now());
            g.accountable().unwrap()["viewers"].clone()
        };
        assert_eq!(sent(&mut h), serde_json::Value::Null, "Kim still waits");
        h.admit("m2", &sous, &relay).1.unwrap();
        let kim = serde_json::json!({"id": "m2", "name": "Kim"});
        assert_eq!(sent(&mut h), serde_json::json!([kim]));

        let viewer = |id: &str, name: &str, admitted: bool| Member {
            id: id.into(),
            name: name.into(),
            photo: Some("https://img.clerk.com/x".into()),
            role: RoomRole::Viewer,
            admitted,
            ..Default::default()
        };
        h.room.members.extend([
            viewer("m0", &"Endless ".repeat(2500), true),
            viewer("m3", " Lee Park ", true),
            viewer("m4", "Waiting", false),
            viewer("m5", "ann@example.com", true),
            viewer("m6", "Ann (ann@example.com)", true),
            viewer("m7", "Someone with no name", true),
            viewer("m8", " ", true),
            viewer("m9", "Removed", true),
        ]);
        h.room.revoked.push("m9".into());
        assert_eq!(
            sent(&mut h),
            serde_json::json!([kim, {"id": "m3", "name": "Lee Park"}]),
            "names and ids alone, of those let in"
        );
        h.room.members.retain(|m| m.id != "m2");
        assert_eq!(
            sent(&mut h),
            serde_json::json!([{"id": "m3", "name": "Lee Park"}]),
            "someone who left goes from the list"
        );
        assert!(h.tick(&sous, true).iter().all(|f| f.kind != "beads"));

        // A crowd of them never costs people the tasks they come with.
        let long = "n".repeat(4000);
        h.room.members.extend(
            (0..4000).map(|i| viewer(&format!("user_{i:028}"), &format!("{long} {i}"), true)),
        );
        let crowd = sent(&mut h);
        assert_eq!(crowd.as_array().unwrap().len(), 4, "Lee and three more");
        assert!(crowd.to_string().len() <= 16_000);
        assert_eq!(crowd[1]["id"], format!("user_{:028}", 0), "first come");
    }

    #[test]
    fn the_beads_snapshot_tells_guests_who_is_accountable() {
        use crate::room::RoomRole::{Collaborator, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let picks = d.path().join("picks");
        std::fs::create_dir_all(&picks).unwrap();
        let sous = FakeSous::default();
        *sous.beads.borrow_mut() =
            serde_json::json!([{"id": "demo-1", "title": "t", "status": "open"}]);
        *sous.accountable.borrow_mut() = Some(picks.clone());
        let relay = people(Collaborator, Viewer);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        h.admit("m2", &sous, &relay).1.unwrap();
        let people = ["Dan".to_string(), "Sam".to_string()];
        let choices = crate::accountable::choices("Dan", &h.room.members);
        let set = crate::accountable::set;
        set(
            &picks,
            "P",
            "demo-1",
            "Sam",
            Some("m1"),
            "Dan",
            &choices,
            Default::default(),
        )
        .unwrap();
        // A pick for a bead that isn't sent doesn't go either.
        set_by_name(
            &picks,
            "P",
            "gone-9",
            "Sam",
            "Dan",
            &people,
            Default::default(),
        )
        .unwrap();
        let mut seq = 0;
        let frames: Vec<_> = h
            .tick(&sous, true)
            .into_iter()
            .filter(|f| f.kind == "beads")
            .collect();
        assert_eq!(frames.len(), 1);
        g.on_frame(relayed(frames, HOST, &mut seq).remove(0), Instant::now());
        // Viewers are never among who may be Accountable. A member goes by id too, for a guest
        // that tells two who share a name apart, and by name for one from before ids.
        assert_eq!(
            g.accountable(),
            Some(serde_json::json!({
                "host": "Dan",
                "people": ["Dan", "Sam"],
                "choices": ["Dan", {"id": "m1", "name": "Sam"}],
                "chosen": {"demo-1": "Sam"},
                "chosen_ids": {"demo-1": "m1"},
                "project": {"name": "Dan", "chosen": false},
                "viewers": [{"id": "m2", "name": "Kim"}],
            }))
        );
        assert_eq!(g.beads().as_array().unwrap().len(), 1);
        // The host's answer to a guest's change shows at once, before its next beads.
        g.note_accountable("demo-1", Some(&"Dan".into()));
        let shown = |g: &GuestRoom, key: &str| g.accountable().unwrap()[key].clone();
        assert_eq!(shown(&g, "chosen"), serde_json::json!({"demo-1": "Dan"}));
        assert_eq!(shown(&g, "chosen_ids"), serde_json::json!({}));
        let sam = crate::arci_lists::Entry::Person {
            id: "m1".into(),
            name: "Sam".into(),
        };
        g.note_accountable("demo-1", Some(&sam));
        assert_eq!(shown(&g, "chosen_ids"), serde_json::json!({"demo-1": "m1"}));
        // A change is sent at the next round.
        set_by_name(
            &picks,
            "P",
            "demo-1",
            "",
            "Dan",
            &people,
            Default::default(),
        )
        .unwrap();
        assert!(h.tick(&sous, true).iter().any(|f| f.kind == "beads"));
    }

    #[test]
    fn a_default_from_a_cited_message_comes_from_the_hosts_thread() {
        use crate::room::RoomRole::{Collaborator, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let picks = d.path().join("picks");
        std::fs::create_dir_all(&picks).unwrap();
        let sous = FakeSous::default();
        *sous.beads.borrow_mut() = serde_json::json!([
            {"id": "demo-1", "title": "t", "status": "open", "created_by": "fern"},
            {"id": "demo-2", "title": "t", "status": "open", "created_by": "fern",
             "description": "Asked in msg-01SAMASK."},
        ]);
        *sous.events.borrow_mut() = vec![serde_json::from_value(serde_json::json!({
            "type": "sent", "id": "01SAMASK", "at": 1, "text": "Make it blue", "to": "P",
            "label": "AP", "author": {"id": "m1", "name": "Sam", "role": "guest"},
        }))
        .unwrap()];
        *sous.accountable.borrow_mut() = Some(picks);
        let relay = people(Collaborator, Viewer);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        let mut seq = 0;
        let frames: Vec<_> = (h.tick(&sous, true).into_iter())
            .filter(|f| f.kind == "beads")
            .collect();
        g.on_frame(relayed(frames, HOST, &mut seq).remove(0), Instant::now());
        // Only the task whose default turned on a message carries the host's answer.
        assert_eq!(
            g.accountable().unwrap()["defaults"],
            serde_json::json!({"demo-2": {"name": "Sam", "from": "message"}})
        );
    }

    #[test]
    fn a_guest_is_told_who_answers_for_the_project() {
        use crate::room::RoomRole::{Collaborator, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let picks = d.path().join("picks");
        std::fs::create_dir_all(&picks).unwrap();
        let sous = FakeSous::default();
        *sous.beads.borrow_mut() =
            serde_json::json!([{"id": "demo-1", "title": "t", "status": "open"}]);
        *sous.accountable.borrow_mut() = Some(picks.clone());
        let relay = people(Collaborator, Viewer);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        let mut seq = 0;
        let mut send = |h: &mut HostRoom, g: &mut GuestRoom| {
            let frames: Vec<_> = (h.tick(&sous, true).into_iter())
                .filter(|f| f.kind == "beads")
                .collect();
            g.on_frame(relayed(frames, HOST, &mut seq).remove(0), Instant::now());
            g.accountable().unwrap()["project"].clone()
        };
        assert_eq!(
            send(&mut h, &mut g),
            serde_json::json!({"name": "Dan", "chosen": false})
        );
        let choices = crate::accountable::choices("Dan", &h.room.members);
        crate::accountable::set_project(
            &picks,
            "P",
            "Sam",
            Some("m1"),
            "Dan",
            None,
            "Dan",
            &choices,
            0,
        )
        .unwrap();
        assert_eq!(
            send(&mut h, &mut g),
            serde_json::json!({"name": "Sam", "id": "m1", "chosen": true})
        );
    }

    #[test]
    fn the_host_does_an_ask_only_for_an_admitted_owner_and_only_once() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        // The guest's window thinks it's an Owner; the host knows Sam as a Collaborator.
        let relay = people(Collaborator, Collaborator);
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let (id, _) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Invite { role: Owner },
            &mut seq,
        );
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_ONLY)))
        );
        assert!(h.room.invites.is_empty());
        // Made an Owner, Sam waits for Admit again before the host does anything for them.
        let relay = people(Owner, Collaborator);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_through(&mut h, &mut g, &relay, OwnerAsk::Members, &mut seq);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_ONLY)))
        );
        h.admit("m1", &sous, &relay).1.unwrap();
        // Sent again on a new connection, the same ask is answered from the first time.
        let id = g.ask(OwnerAsk::Invite { role: Owner }).unwrap();
        let frame = g.asks[0].frame.clone();
        for _ in 0..2 {
            let f = relayed(vec![frame.clone()], "m1", &mut seq);
            h.on_frame(f[0].clone(), &sous, &relay);
        }
        assert_eq!(h.room.invites.len(), 1, "one invite for one ask");
        g.forget_ask(&id);
        assert!(
            g.outgoing(&HashSet::new()).is_empty(),
            "forgotten: not sent again"
        );
    }

    #[test]
    fn an_owner_admits_and_removes_others_through_the_host_but_not_themselves() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        h.refresh(&relay).unwrap();
        h.admit("m1", &FakeSous::default(), &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let (id, _) = ask_through(&mut h, &mut g, &relay, OwnerAsk::Members, &mut seq);
        let Some(Ok(Answer::Members(list))) = g.answer(&id) else {
            panic!("no members");
        };
        assert_eq!(
            list.iter()
                .map(|m| (m.id.as_str(), m.admitted))
                .collect::<Vec<_>>(),
            [("m1", true), ("m2", false)]
        );
        let (id, _) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Admit {
                member: "m2".into(),
            },
            &mut seq,
        );
        assert!(matches!(g.answer(&id), Some(Ok(Answer::Members(l))) if l[1].admitted));
        assert!(h.room.members[1].admitted, "the host's own Admit");
        // Someone the host removed and who is back waiting: only the host may let them in.
        h.room.members[1].admitted = false;
        h.room.returned.push("m2".into());
        let (id, _) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Admit {
                member: "m2".into(),
            },
            &mut seq,
        );
        let answer = g.answer(&id);
        assert!(
            matches!(&answer, Some(Err(e)) if e.starts_with(crate::room::HOST_READMITS)),
            "{answer:?}"
        );
        assert!(!h.room.members[1].admitted);
        h.admit("m2", &FakeSous::default(), &relay).1.unwrap();
        let (id, _) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Remove {
                member: "m1".into(),
            },
            &mut seq,
        );
        assert!(matches!(g.answer(&id), Some(Err(e)) if e.starts_with("Leave the project")));
        let (id, _) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Remove {
                member: "m2".into(),
            },
            &mut seq,
        );
        assert!(matches!(g.answer(&id), Some(Ok(Answer::Members(l))) if l.len() == 1));
        assert_eq!(h.room.revoked, ["m2"]);
    }

    /// A relay with `people`'s members that also makes and holds secret links.
    struct LinkingRelay {
        people: crate::room::tests::FakeMembers,
        links: crate::room::tests::FakeLinks,
    }

    impl crate::room::Members for LinkingRelay {
        fn list(&self) -> Result<Vec<crate::room::Member>, String> {
            self.people.list()
        }
        fn admit(&self, m: &str) -> Result<(), String> {
            self.people.admit(m)
        }
        fn revoke(&self, m: &str) -> Result<bool, String> {
            self.people.revoke(m)
        }
        fn drop_invite(&self, id: &str) -> Result<bool, String> {
            crate::room::Members::drop_invite(&self.links, id)
        }
        fn invite(&self, role: crate::room::RoomRole) -> Result<(String, String), String> {
            self.people.invite(role)
        }
        fn links(&self) -> Option<&dyn crate::room::Links> {
            Some(&self.links)
        }
    }

    #[test]
    fn an_owners_link_ask_carries_how_long_it_lasts_and_a_length_the_relay_doesnt_take_is_refused()
    {
        use crate::room::RoomRole::{Collaborator, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = LinkingRelay {
            people: people(Owner, Collaborator),
            links: Default::default(),
        };
        h.refresh(&relay).unwrap();
        h.admit("m1", &FakeSous::default(), &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let day = 86_400_000;
        let now = crate::chat::now_ms();
        *relay.links.now.borrow_mut() = now;
        let mut seq = 0;
        let ask = OwnerAsk::Link {
            role: Viewer,
            lasts: Some(day),
        };
        let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut seq);
        let Some(Ok(Answer::Links(made))) = g.answer(&id) else {
            panic!("no links");
        };
        assert_eq!(made[0].expires, Some(now + day));
        let kept = &h.room.links[0];
        assert_eq!((kept.expires, kept.lasts), (Some(now + day), Some(day)));
        // Once it ran out, the Owner's list leaves it out and their next ask makes a new one.
        h.room.links[0].expires = Some(1);
        let (id, _) = ask_through(&mut h, &mut g, &relay, OwnerAsk::Links, &mut seq);
        assert!(matches!(g.answer(&id), Some(Ok(Answer::Links(l))) if l.is_empty()));
        let ask = OwnerAsk::Link {
            role: Viewer,
            lasts: None,
        };
        let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut seq);
        assert!(
            matches!(g.answer(&id), Some(Ok(Answer::Links(l))) if l.len() == 1 && l[0].id == "l1" && l[0].expires.is_none())
        );
        h.room.links.retain(|l| l.id == "l1");
        let ask = OwnerAsk::Link {
            role: Collaborator,
            lasts: Some(5),
        };
        let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut seq);
        assert!(matches!(g.answer(&id), Some(Err(e)) if e == crate::room::BAD_LASTS));
        assert_eq!(h.room.links.len(), 1);
        // No length is left out, so a host from before lengths still takes the ask.
        let plain = serde_json::to_value(OwnerAsk::Link {
            role: Viewer,
            lasts: None,
        })
        .unwrap();
        assert_eq!(plain, serde_json::json!({"do": "link", "role": "viewer"}));
    }

    #[test]
    fn an_owner_makes_lists_and_revokes_the_hosts_secret_links_through_its_app() {
        use crate::room::Links;
        use crate::room::RoomRole::{Collaborator, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = LinkingRelay {
            people: people(Owner, Collaborator),
            links: Default::default(),
        };
        h.refresh(&relay).unwrap();
        h.admit("m1", &FakeSous::default(), &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mut seq = 0;
        let (id, back) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Link {
                role: Viewer,
                lasts: None,
            },
            &mut seq,
        );
        let Some(Ok(Answer::Links(made))) = g.answer(&id) else {
            panic!("no links");
        };
        assert_eq!(made.len(), 1);
        assert_eq!((made[0].id.as_str(), made[0].role), ("l0", Viewer));
        assert!(
            made[0].url.contains("secret0") && made[0].url.contains(&g.j.key),
            "the host's own link, with the room key"
        );
        assert_eq!(h.room.links.len(), 1, "kept as the host's link");
        // Another guest can open the ack, but not the link inside it.
        let (_, plain) = g
            .key
            .open(Sender::Host, "ack", ROOM, back[0].body.as_deref().unwrap())
            .unwrap();
        assert!(!String::from_utf8_lossy(&plain).contains("secret0"));
        // The same role again is the same link, not a second one.
        let (id, _) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::Link {
                role: Viewer,
                lasts: None,
            },
            &mut seq,
        );
        assert!(
            matches!(g.answer(&id), Some(Ok(Answer::Links(l))) if l.len() == 1 && l[0].id == "l0")
        );
        let (id, _) = ask_through(&mut h, &mut g, &relay, OwnerAsk::Links, &mut seq);
        assert!(
            matches!(g.answer(&id), Some(Ok(Answer::Links(l))) if l.len() == 1 && l[0].joined == Some(0)),
            "the list says how many joined"
        );
        let (id, _) = ask_through(
            &mut h,
            &mut g,
            &relay,
            OwnerAsk::RevokeLink { link: "l0".into() },
            &mut seq,
        );
        assert!(matches!(g.answer(&id), Some(Ok(Answer::Links(l))) if l.is_empty()));
        assert!(h.room.links.is_empty());
        assert!(
            relay.links.invites().unwrap().invites.is_empty(),
            "gone on the relay"
        );
        // The host's link log has both, naming who asked, never the link.
        let log = std::fs::read_to_string(d.path().join("host/room-links.jsonl")).unwrap();
        let lines: Vec<serde_json::Value> = log
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(
            lines
                .iter()
                .map(|l| (l["action"].as_str().unwrap(), l["by"].as_str().unwrap()))
                .collect::<Vec<_>>(),
            [("create", "m1"), ("revoke", "m1")],
            "{log}"
        );
        assert!(!log.contains("secret"), "{log}");
    }

    #[test]
    fn an_owner_revokes_only_the_hosts_secret_links_and_others_get_none() {
        use crate::room::Links;
        use crate::room::RoomRole::{Collaborator, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = LinkingRelay {
            people: people(Owner, Collaborator),
            links: Default::default(),
        };
        h.refresh(&relay).unwrap();
        h.admit("m1", &FakeSous::default(), &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        h.link(Viewer, &relay.links).unwrap();
        // A single-use invite the host holds is no secret link: its id isn't taken.
        h.keyless_invite("00000000000000bb", "s");
        let mut seq = 0;
        for other in ["00000000000000bb", "m2", "../members/m2"] {
            let (id, _) = ask_through(
                &mut h,
                &mut g,
                &relay,
                OwnerAsk::RevokeLink { link: other.into() },
                &mut seq,
            );
            assert_eq!(
                g.answer(&id),
                Some(Err(format!("{}.", crate::room::NOT_A_LINK))),
                "{other}"
            );
        }
        assert_eq!(
            relay.links.invites().unwrap().invites.len(),
            1,
            "nothing dropped"
        );
        assert_eq!(h.room.invites.len(), 2);
        // A Collaborator is told no, and the host's link stays.
        let relay = LinkingRelay {
            people: people(Collaborator, Collaborator),
            links: Default::default(),
        };
        h.refresh(&relay).unwrap();
        for (ask, why) in [
            (OwnerAsk::Links, crate::room::OWNERS_ONLY),
            (
                OwnerAsk::Link {
                    role: Owner,
                    lasts: None,
                },
                crate::room::OWNERS_ONLY,
            ),
            (
                OwnerAsk::RevokeLink { link: "l0".into() },
                crate::room::OWNERS_REVOKE,
            ),
        ] {
            let (id, _) = ask_through(&mut h, &mut g, &relay, ask.clone(), &mut seq);
            assert_eq!(g.answer(&id), Some(Err(format!("{why}."))), "{ask:?}");
        }
        assert_eq!(h.room.links.len(), 1);
    }

    #[test]
    fn a_host_whose_relay_cant_make_links_says_so() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = owner_pair(d.path());
        let relay = people(
            crate::room::RoomRole::Owner,
            crate::room::RoomRole::Collaborator,
        );
        let mut seq = 0;
        let (id, _) = ask_through(&mut h, &mut g, &relay, OwnerAsk::Links, &mut seq);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::NO_LINKS)))
        );
    }

    const ROLES: [RoomRole; 4] = [
        RoomRole::Owner,
        RoomRole::Lead,
        RoomRole::Collaborator,
        RoomRole::Viewer,
    ];

    /// The host and Sam (`m1`, `actor` by the relay's word) with Kim (`m2`, `kim`), both let in.
    /// Sam's own window believes it is an Owner: the host's checks are what count.
    fn host_and(
        d: &Path,
        actor: RoomRole,
        kim: RoomRole,
    ) -> (HostRoom, GuestRoom, crate::room::tests::FakeMembers) {
        let (mut h, mut g) = pair(d);
        let relay = people(actor, kim);
        h.refresh(&relay).unwrap();
        let sous = FakeSous::default();
        h.admit("m1", &sous, &relay).1.unwrap();
        h.admit("m2", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(RoomRole::Owner));
        (h, g, relay)
    }

    #[test]
    fn who_may_remove_whom_through_the_host() {
        use crate::room::RoomRole::{Lead, Owner};
        for actor in ROLES {
            for target in ROLES {
                let d = tempfile::tempdir().unwrap();
                let (mut h, mut g, relay) = host_and(d.path(), actor, target);
                let ask = OwnerAsk::Remove {
                    member: "m2".into(),
                };
                let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut 0);
                let answer = g.answer(&id);
                let may = actor == Owner || (actor == Lead && target != Owner);
                let case = format!("{actor:?} removing {target:?}: {answer:?}");
                if may {
                    assert!(matches!(answer, Some(Ok(Answer::Members(_)))), "{case}");
                    assert_eq!(h.room.revoked, ["m2"], "{case}");
                } else {
                    assert!(matches!(answer, Some(Err(_))), "{case}");
                    assert!(h.room.revoked.is_empty(), "{case}");
                }
                if actor == Lead && target == Owner {
                    let why = format!("{}.", crate::room::LEAD_REMOVES);
                    assert_eq!(answer, Some(Err(why)), "{case}");
                }
            }
        }
        // The host removes anyone, an Owner too.
        for target in ROLES {
            let d = tempfile::tempdir().unwrap();
            let (mut h, _, relay) = host_and(d.path(), Owner, target);
            h.revoke("m2", &relay).unwrap();
            assert_eq!(h.room.revoked, ["m2"], "the host removing {target:?}");
        }
    }

    #[test]
    fn who_may_invite_at_which_role_through_the_host() {
        use crate::room::RoomRole::{Lead, Owner};
        for actor in ROLES {
            for role in ROLES {
                for link in [false, true] {
                    let d = tempfile::tempdir().unwrap();
                    let (mut h, mut g, people) = host_and(d.path(), actor, RoomRole::Viewer);
                    let relay = LinkingRelay {
                        people,
                        links: Default::default(),
                    };
                    let ask = if link {
                        OwnerAsk::Link { role, lasts: None }
                    } else {
                        OwnerAsk::Invite { role }
                    };
                    let (id, _) = ask_through(&mut h, &mut g, &relay, ask.clone(), &mut 0);
                    let answer = g.answer(&id);
                    let case = format!("{actor:?} asking {ask:?}: {answer:?}");
                    let expected = if !matches!(actor, Owner | Lead) {
                        None
                    } else if actor == Lead && role == Owner {
                        Some(Err(format!("{}.", crate::room::LEAD_INVITES)))
                    } else {
                        Some(Ok(()))
                    };
                    let made = !h.room.invites.is_empty() || !h.room.links.is_empty();
                    match expected {
                        None => assert!(matches!(answer, Some(Err(_))) && !made, "{case}"),
                        Some(Ok(())) => {
                            assert!(made, "{case}");
                            // Made at the role asked for: a link keeps it, and an invite's
                            // address carries the relay's secret for it.
                            match &answer {
                                Some(Ok(Answer::Links(shown))) if link => {
                                    let roles: Vec<_> = shown.iter().map(|l| l.role).collect();
                                    assert_eq!(roles, [role], "{case}");
                                    let kept: Vec<_> =
                                        h.room.links.iter().map(|l| l.role).collect();
                                    assert_eq!(kept, [role], "{case}");
                                }
                                Some(Ok(Answer::Link(url))) if !link => {
                                    let secret = format!("secret-{}", role.label());
                                    assert!(url.contains(&secret), "{case}");
                                }
                                _ => panic!("{case}"),
                            }
                        }
                        Some(Err(why)) => {
                            assert_eq!(answer, Some(Err(why)), "{case}");
                            assert!(!made, "{case}");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn who_may_revoke_which_secret_link_through_the_host() {
        use crate::room::Maker;
        use crate::room::RoomRole::{Collaborator, Lead, Owner, Viewer};
        // Who made the host's Viewer link, as kept with it, and Kim's (m2) role now.
        let makers = [
            ("the owner", Some(Maker::Host), None, Viewer),
            (
                "Kim as an Owner",
                Some(Maker::Owner("m2".into())),
                Some(Owner),
                Owner,
            ),
            (
                "Kim as a Team lead",
                Some(Maker::Owner("m2".into())),
                Some(Lead),
                Lead,
            ),
            (
                "Kim as a lead, an Owner now",
                Some(Maker::Owner("m2".into())),
                Some(Lead),
                Owner,
            ),
            (
                "Sam as a Team lead",
                Some(Maker::Owner("m1".into())),
                Some(Lead),
                Viewer,
            ),
            ("an unknown maker", None, None, Viewer),
            (
                "Kim, her role not kept",
                Some(Maker::Owner("m2".into())),
                None,
                Lead,
            ),
        ];
        for actor in ROLES {
            for (maker, by, by_role, kim) in makers.clone() {
                let d = tempfile::tempdir().unwrap();
                let (mut h, mut g, people) = host_and(d.path(), actor, kim);
                let relay = LinkingRelay {
                    people,
                    links: Default::default(),
                };
                h.link(Viewer, &relay.links).unwrap();
                h.room.links[0].by = by;
                h.room.links[0].by_role = by_role;
                let ask = OwnerAsk::RevokeLink { link: "l0".into() };
                let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut 0);
                let answer = g.answer(&id);
                let case = format!("{actor:?} revoking a link {maker} made: {answer:?}");
                let lead_made = matches!(maker, "Kim as a Team lead" | "Sam as a Team lead");
                let expected = match actor {
                    Owner => Ok(()),
                    Lead if lead_made => Ok(()),
                    Lead => Err(format!("{}.", crate::room::LEAD_REVOKES)),
                    Collaborator | Viewer => Err(format!("{}.", crate::room::OWNERS_REVOKE)),
                };
                match expected {
                    Ok(()) => {
                        assert!(matches!(answer, Some(Ok(Answer::Links(_)))), "{case}");
                        assert!(h.room.links.is_empty(), "{case}");
                    }
                    Err(why) => {
                        assert_eq!(answer, Some(Err(why)), "{case}");
                        assert_eq!(h.room.links.len(), 1, "{case}");
                    }
                }
            }
        }
        // A link made through the ask keeps its maker and their role then; a Team lead's own
        // is theirs to revoke.
        for actor in [Owner, Lead] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, people) = host_and(d.path(), actor, Viewer);
            let relay = LinkingRelay {
                people,
                links: Default::default(),
            };
            let made = OwnerAsk::Link {
                role: Viewer,
                lasts: None,
            };
            let (id, _) = ask_through(&mut h, &mut g, &relay, made, &mut 0);
            assert!(matches!(g.answer(&id), Some(Ok(_))), "{actor:?}");
            let l = &h.room.links[0];
            assert_eq!(l.by, Some(Maker::Owner("m1".into())), "{actor:?}");
            assert_eq!(l.by_role, Some(actor), "{actor:?}");
            let ask = OwnerAsk::RevokeLink { link: "l0".into() };
            let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut 1);
            assert!(
                matches!(g.answer(&id), Some(Ok(Answer::Links(_)))),
                "{actor:?}"
            );
            assert!(h.room.links.is_empty(), "{actor:?}");
        }
        // A link saved before roles were kept reads as one whose maker's role isn't known.
        let old: crate::room::SecretLink = serde_json::from_str(
            r#"{"id":"l0","role":"viewer","secret":"s","created":0,"by":{"owner":"m2"}}"#,
        )
        .unwrap();
        assert_eq!(old.by_role, None);
    }

    #[test]
    fn a_team_leads_link_answers_leave_out_the_owner_link_an_owners_keep_it() {
        use crate::room::RoomRole::{Collaborator, Lead, Owner, Viewer};
        for asker in [Lead, Owner] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, people) = host_and(d.path(), asker, Viewer);
            let relay = LinkingRelay {
                people,
                links: Default::default(),
            };
            let (owner, _) = h.link(Owner, &relay.links).unwrap();
            assert!(
                owner.url.contains("secret0"),
                "the fake relay's first secret"
            );
            // Each answer as (id, role), and the host's links as an asker may see them: an Owner
            // sees the host's Owner link, a lead never, nor its secret.
            let shown = |g: &mut GuestRoom, id: &str| match g.answer(id) {
                Some(Ok(Answer::Links(l))) => {
                    let secret = l.iter().any(|l| l.url.contains("secret0"));
                    assert_eq!(secret, asker == Owner, "{asker:?}");
                    l.into_iter().map(|l| (l.id, l.role)).collect::<Vec<_>>()
                }
                other => panic!("{asker:?}: {other:?}"),
            };
            let held = |h: &HostRoom| {
                let all = h
                    .room
                    .links
                    .iter()
                    .filter(|l| asker == Owner || l.role != Owner);
                all.map(|l| (l.id.clone(), l.role)).collect::<Vec<_>>()
            };
            let mut seq = 0;
            // One link a role, so a second non-Owner link that the revoke leaves is a Collaborator's.
            for (made, role) in [(1, Viewer), (2, Collaborator)] {
                let ask = OwnerAsk::Link { role, lasts: None };
                let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut seq);
                assert_eq!(h.room.links.len(), 1 + made);
                assert_eq!(shown(&mut g, &id), held(&h), "{asker:?} made one");
            }
            let gone = h.room.links[1].id.clone();
            let ask = OwnerAsk::RevokeLink { link: gone };
            let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut seq);
            assert_eq!(
                h.room.links.len(),
                2,
                "the Owner and Collaborator links are left"
            );
            let got = shown(&mut g, &id);
            assert_eq!(got.len(), if asker == Owner { 2 } else { 1 });
            assert_eq!(got, held(&h), "{asker:?} revoked one");
        }
    }

    #[test]
    fn who_may_change_which_library_item_through_the_host() {
        use crate::library::{Kind, Library, NewItem, RoomAdder};
        use crate::library_room::{Ask, Reply, LEAD_EDIT};
        use crate::room::RoomRole::{Collaborator, Lead, Owner};
        let note = || NewItem {
            kind: Some(Kind::Text),
            text: Some("meeting notes".into()),
            ..NewItem::default()
        };
        // Who added it: None for the host, else Kim's role then.
        let adders = [None, Some(Owner), Some(Lead), Some(Collaborator)];
        for actor in ROLES {
            for adder in adders {
                let d = tempfile::tempdir().unwrap();
                let (mut h, mut g, relay) = host_and(d.path(), actor, adder.unwrap_or(Owner));
                for f in relayed(vec![h.presence()], HOST, &mut 0) {
                    g.on_frame(f, Instant::now());
                }
                let lib = Library::of(&d.path().join("host"), "P").unwrap();
                let item = match adder {
                    None => lib.add(note(), "DROdio", 1),
                    Some(r) => {
                        let kim = RoomAdder {
                            member: "m2".into(),
                            owner: r == Owner,
                        };
                        lib.add_from_room_as(note(), "Kim", kim, 1)
                    }
                }
                .unwrap();
                // The list marks for a Team lead alone what they may change.
                let lead_may = actor == Lead && matches!(adder, Some(Lead | Collaborator));
                let listed = library_round(&mut h, &mut g, &relay, Ask::List {}, &[]);
                let Ok((Reply::Items { items }, _)) = listed else {
                    panic!("{actor:?} listing: {listed:?}");
                };
                let marks: Vec<bool> = items.iter().map(|i| i.lead_edit).collect();
                assert_eq!(marks, [lead_may], "{actor:?} listing what {adder:?} added");
                let remove = Ask::Remove {
                    item: item.id.clone(),
                };
                let done = library_round(&mut h, &mut g, &relay, remove, &[]);
                let may = actor == Owner || lead_may;
                let case = format!("{actor:?} removing what {adder:?} added: {done:?}");
                assert_eq!(done.is_ok(), may, "{case}");
                assert_eq!(lib.list().unwrap().is_empty(), may, "{case}");
                if actor == Lead && !may {
                    assert_eq!(done.unwrap_err(), LEAD_EDIT, "{case}");
                }
            }
        }
        // Kim added it as an Owner and is a Collaborator now, or added it as a Collaborator and
        // is an Owner now: either way an Owner made it, and a Team lead leaves it.
        for (then_owner, now) in [(true, Collaborator), (false, Owner)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, relay) = host_and(d.path(), Lead, now);
            for f in relayed(vec![h.presence()], HOST, &mut 0) {
                g.on_frame(f, Instant::now());
            }
            let lib = Library::of(&d.path().join("host"), "P").unwrap();
            let kim = RoomAdder {
                member: "m2".into(),
                owner: then_owner,
            };
            let item = lib.add_from_room_as(note(), "Kim", kim, 1).unwrap();
            let listed = library_round(&mut h, &mut g, &relay, Ask::List {}, &[]);
            let Ok((Reply::Items { items }, _)) = listed else {
                panic!("listing: {listed:?}");
            };
            assert!(!items[0].lead_edit, "{then_owner} then, {now:?} now");
            let edit = Ask::Edit {
                item: item.id.clone(),
                title: Some("Renamed".into()),
                words: false,
                labels: None,
                expected: Default::default(),
            };
            let done = library_round(&mut h, &mut g, &relay, edit, &[]);
            assert_eq!(
                done.unwrap_err(),
                LEAD_EDIT,
                "{then_owner} then, {now:?} now"
            );
            assert_eq!(lib.list().unwrap(), [item]);
        }
        // What someone adds over the room records them, and whether they were an Owner.
        for actor in [Owner, Lead, Collaborator] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, relay) = host_and(d.path(), actor, Collaborator);
            for f in relayed(vec![h.presence()], HOST, &mut 0) {
                g.on_frame(f, Instant::now());
            }
            let add = |card: &str| Ask::Add {
                kind: Kind::Text,
                title: String::new(),
                mime: String::new(),
                url: None,
                card: Some(card.into()),
                follows: None,
            };
            crate::store::keep_test_project(&d.path().join("host"), "P");
            // One that can't be a card's id is refused, not kept without its card.
            let bad = library_round(&mut h, &mut g, &relay, add("../t1"), b"notes");
            assert_eq!(bad.unwrap_err(), "That task or epic can't be named.");
            let added =
                library_round(&mut h, &mut g, &relay, add("yoke-t1"), b"meeting notes").unwrap();
            let Reply::Added { item } = added.0 else {
                panic!("{actor:?} adding: {added:?}");
            };
            // A Team lead may change what they added themselves.
            assert_eq!(item.lead_edit, actor == Lead, "{actor:?}");
            assert_eq!(item.card.as_deref(), Some("yoke-t1"), "{actor:?}");
            let lib = Library::of(&d.path().join("host"), "P").unwrap();
            let kept = lib.list().unwrap();
            assert_eq!(kept.len(), 1, "{actor:?}");
            assert_eq!(kept[0].card.as_deref(), Some("yoke-t1"), "{actor:?}");
            let id = kept[0].id.clone();
            assert!(
                !lib.list().unwrap()[0].lead_edit,
                "the mark isn't kept in the files"
            );
            let recorded = RoomAdder {
                member: "m1".into(),
                owner: actor == Owner,
            };
            assert_eq!(lib.room_adder(&id).unwrap(), Some(recorded), "{actor:?}");
            // Their note the next day links to it, and to nothing that isn't there.
            let mut follow = |earlier: &str| {
                let add = Ask::Add {
                    kind: Kind::Text,
                    title: "Next day".into(),
                    mime: String::new(),
                    url: None,
                    card: None,
                    follows: Some(earlier.into()),
                };
                library_round(&mut h, &mut g, &relay, add, b"it still holds")
            };
            let Reply::Added { item } = follow(&id).unwrap().0 else {
                panic!("{actor:?} following up");
            };
            assert_eq!(item.follows, Some(id), "{actor:?}");
            assert!(follow("nosuchitem")
                .unwrap_err()
                .contains("without the link"));
            assert_eq!(lib.list().unwrap().len(), 2, "{actor:?}");
        }
    }

    #[test]
    fn a_team_lead_lets_people_in_but_not_someone_invited_as_an_owner() {
        use crate::room::RoomRole::{Lead, Owner};
        for target in ROLES {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g) = pair(d.path());
            let relay = people(Lead, target);
            h.refresh(&relay).unwrap();
            h.admit("m1", &FakeSous::default(), &relay).1.unwrap();
            g.hello(true, None, Some(Owner));
            let ask = OwnerAsk::Admit {
                member: "m2".into(),
            };
            let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut 0);
            let answer = g.answer(&id);
            let kim = h.room.members.iter().find(|m| m.id == "m2").unwrap();
            if target == Owner {
                let why = format!("{}.", crate::room::LEAD_ADMITS);
                assert_eq!(answer, Some(Err(why)));
                assert!(!kim.admitted, "an Owner waits for an Owner or the host");
            } else {
                assert!(matches!(answer, Some(Ok(Answer::Members(_)))), "{target:?}");
                assert!(kim.admitted, "{target:?}");
            }
        }
    }

    #[test]
    fn a_team_lead_is_never_shown_an_owner_link() {
        use crate::room::RoomRole::{Collaborator, Lead, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, people) = host_and(d.path(), Lead, Collaborator);
        let relay = LinkingRelay {
            people,
            links: Default::default(),
        };
        // The host's own Owner and Collaborator links.
        for role in [Owner, Collaborator] {
            h.link(role, &relay.links).unwrap();
        }
        let mut seq = 0;
        for ask in [
            OwnerAsk::Links,
            OwnerAsk::Link {
                role: Collaborator,
                lasts: None,
            },
        ] {
            let (id, _) = ask_through(&mut h, &mut g, &relay, ask.clone(), &mut seq);
            let Some(Ok(Answer::Links(shown))) = g.answer(&id) else {
                panic!("{ask:?}: no links");
            };
            let roles: Vec<_> = shown.iter().map(|l| l.role).collect();
            assert_eq!(roles, [Collaborator], "{ask:?}");
        }
        assert_eq!(h.room.links.len(), 2, "the Owner link is still the host's");
    }

    /// A host that admitted Sam as an Owner, and Sam's window, admitted.
    fn owner_pair(d: &Path) -> (HostRoom, GuestRoom) {
        use crate::room::RoomRole::{Collaborator, Owner};
        let (mut h, mut g) = pair(d);
        let relay = people(Owner, Collaborator);
        h.refresh(&relay).unwrap();
        h.admit("m1", &FakeSous::default(), &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        (h, g)
    }

    #[test]
    fn an_owner_can_admit_or_remove_only_someone_in_the_project() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = owner_pair(d.path());
        let relay = people(
            crate::room::RoomRole::Owner,
            crate::room::RoomRole::Collaborator,
        );
        let mut seq = 0;
        // A modified window's free text would otherwise go into a request the host signs.
        for who in ["../../../account", "..", "m9"] {
            for ask in [
                OwnerAsk::Remove { member: who.into() },
                OwnerAsk::Admit { member: who.into() },
            ] {
                let (id, _) = ask_through(&mut h, &mut g, &relay, ask, &mut seq);
                assert_eq!(
                    g.answer(&id),
                    Some(Err(format!("{}.", crate::room::NOT_IN_ROOM))),
                    "{who}"
                );
            }
        }
        assert!(h.room.revoked.is_empty());
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert_eq!(log.lines().count(), 6, "each refusal is logged");
    }

    #[test]
    fn an_owner_the_relay_has_since_made_a_collaborator_is_refused() {
        use crate::room::RoomRole::Collaborator;
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = owner_pair(d.path());
        // The host's list still says Owner; the relay, asked now, says Collaborator.
        let now = people(Collaborator, Collaborator);
        let ask = OwnerAsk::Remove {
            member: "m2".into(),
        };
        let (id, _) = ask_through(&mut h, &mut g, &now, ask, &mut 0);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::OWNERS_ONLY)))
        );
        assert!(h.room.revoked.is_empty());
    }

    #[test]
    fn when_the_relay_cant_say_who_is_an_owner_nothing_is_done() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = owner_pair(d.path());
        let down = crate::room::tests::FakeMembers(Vec::new());
        let ask = OwnerAsk::Remove {
            member: "m2".into(),
        };
        let (id, _) = ask_through(&mut h, &mut g, &down, ask, &mut 0);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::ROLE_UNCHECKED)))
        );
        assert!(h.room.revoked.is_empty());
    }

    #[test]
    fn an_ask_that_waited_in_the_relay_while_the_host_was_away_is_refused_not_done_late() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = owner_pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        let ask = |g: &mut GuestRoom| {
            let id = g
                .ask(OwnerAsk::Remove {
                    member: "m2".into(),
                })
                .unwrap();
            let f = g.asks.iter().find(|a| a.id == id).unwrap().frame.clone();
            (id, f)
        };
        // A hello that names no seq leaves nothing known to be live: the ask is refused.
        let (blind, f) = ask(&mut g);
        assert!(h.on_frame(host_hello(None), &sous, &relay).is_empty());
        let mut seq = 1;
        for f in relayed(
            h.on_frame(relayed(vec![f], "m1", &mut seq).remove(0), &sous, &relay),
            HOST,
            &mut seq,
        ) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(
            g.answer(&blind),
            Some(Err(format!("{}.", crate::room::ASK_MISSED)))
        );
        let (old, f) = ask(&mut g);
        // Sent at seq 5 while the host's app was away; it connects when the room is at 6.
        let mut seq = 4;
        let sent = relayed(vec![f], "m1", &mut seq).remove(0);
        assert!(h.on_frame(host_hello(Some(6)), &sous, &relay).is_empty());
        for f in relayed(h.on_frame(sent, &sous, &relay), HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(
            g.answer(&old),
            Some(Err(format!("{}.", crate::room::ASK_MISSED)))
        );
        assert!(h.room.revoked.is_empty(), "not done late");
        // Asked again now, it is done.
        let (new, f) = ask(&mut g);
        let mut seq = 6;
        for f in relayed(
            h.on_frame(relayed(vec![f], "m1", &mut seq).remove(0), &sous, &relay),
            HOST,
            &mut seq,
        ) {
            g.on_frame(f, Instant::now());
        }
        assert!(matches!(g.answer(&new), Some(Ok(Answer::Members(_)))));
        assert_eq!(h.room.revoked, ["m2"]);
    }

    #[test]
    fn only_an_admitted_owner_window_asks_and_an_older_host_is_named() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (h, mut g) = pair(d.path());
        g.hello(false, None, Some(Owner));
        assert_eq!(
            g.ask(OwnerAsk::Members),
            Err("Wait for the owner to let you in first.".into())
        );
        g.hello(true, None, Some(Collaborator));
        assert_eq!(
            g.ask(OwnerAsk::Members),
            Err("Only an Admin or Team lead can invite, admit or remove people.".into())
        );
        g.hello(true, None, Some(Owner));
        let id = g.ask(OwnerAsk::Members).unwrap();
        // A host from before asks reads one as a message it can't parse.
        let old = h.ack(
            &id,
            &Ack::Refused {
                error: "not a message: unknown field `ask`".into(),
            },
        );
        let mut seq = 0;
        g.on_frame(relayed(vec![old], HOST, &mut seq).remove(0), Instant::now());
        assert_eq!(g.answer(&id), Some(Err(HOST_TOO_OLD.into())));
        // A Collaborator joins and leaves channels, so that answer isn't about Owners.
        g.hello(true, None, Some(Collaborator));
        let channel = || "c-eng".to_string();
        for ask in [
            OwnerAsk::JoinChannel { channel: channel() },
            OwnerAsk::LeaveChannel { channel: channel() },
        ] {
            let id = g.ask(ask).unwrap();
            let old = h.ack(
                &id,
                &Ack::Refused {
                    error: "not a message: unknown variant `join_channel`".into(),
                },
            );
            g.on_frame(relayed(vec![old], HOST, &mut seq).remove(0), Instant::now());
            assert_eq!(
                g.answer(&id),
                Some(Err(
                    "The owner's Yoke needs an update before you can join or leave a channel."
                        .into()
                ))
            );
        }
        g.removed();
        assert!(g.ask(OwnerAsk::Members).is_err());
    }

    /// A relay that lets anyone in through the moved room's link, and notes each redeem.
    #[derive(Default)]
    struct MoveRelay {
        redeemed: std::cell::RefCell<Vec<(String, String, String)>>,
        answer: Option<String>,
    }
    impl Redeem for MoveRelay {
        fn redeem(
            &self,
            i: &Invite,
            _: &str,
            _: &str,
            asks: bool,
        ) -> Result<(String, String), String> {
            // Following a move happens with nobody there to add a name.
            assert!(!asks);
            self.redeemed
                .borrow_mut()
                .push((i.relay.clone(), i.room.clone(), i.secret.clone()));
            match &self.answer {
                Some(e) => Err(e.clone()),
                None => Ok(("m1".into(), "Sam".into())),
            }
        }
    }

    const NEW_ROOM: &str = "fedcba9876543210fedcba9876543210";

    fn host_hello_as(me: &str) -> Frame {
        Frame {
            member: Some(me.into()),
            dm: Some(true),
            ..host_hello(Some(0))
        }
    }

    fn let_in(role: crate::room::RoomRole) -> crate::room::Member {
        crate::room::Member {
            id: "m1".into(),
            name: "Sam".into(),
            admitted: true,
            role,
            ..crate::room::Member::default()
        }
    }

    /// A host and a guest let in to its room on Yoke's test server, who have written to each
    /// other; the host moves the project to `https://yoke.is` and makes the notice for the guest.
    fn moved_pair(d: &Path) -> (HostRoom, GuestRoom, Vec<Frame>) {
        let (mut h, mut g) = pair(d);
        let sous = FakeSous::default();
        h.on_frame(host_hello_as("host-me"), &sous, &sam());
        h.admit("m1", &sous, &sam()).1.unwrap();
        g.hello(true, Some("host-me"), None);
        g.set_dm_relay(true);
        let mut seq = 0;
        let before = h.dm("m1", "before the move", None).unwrap();
        for f in relayed(vec![before], "host-me", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let moved = h
            .room
            .moved_to("https://yoke.is", NEW_ROOM, "org_1", "host-me", 1);
        let mut h2 = HostRoom::new(&d.join("host"), moved).unwrap();
        let links = crate::room::tests::FakeLinks::default();
        let people = h2.to_forward(&[let_in(crate::room::RoomRole::Collaborator)], &[], 5);
        assert_eq!(
            people,
            vec![("m1".into(), crate::room::RoomRole::Collaborator)]
        );
        let notices = h2.moved_notices(&people, &links).unwrap();
        let notices = relayed(notices, "host-me", &mut seq);
        (h2, g, notices)
    }

    #[test]
    fn a_moved_project_keeps_its_guest_let_in_with_no_new_link() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, notices) = moved_pair(d.path());
        assert_eq!(notices.len(), 1);
        assert_eq!(
            notices[0].to.as_deref(),
            Some("m1"),
            "routed to the guest alone"
        );
        let body = notices[0].body.as_deref().unwrap();
        assert!(
            !body.contains("secret0") && !body.contains(NEW_ROOM),
            "sealed"
        );
        for f in notices {
            g.on_frame(f, Instant::now());
        }
        assert!(g.take_rejoin(), "the old room's connection ends to follow");

        let relay = MoveRelay::default();
        let room = Mutex::new(g);
        let url = follow(
            &room,
            "https://relay.test",
            &relay,
            &tokens_for("https://yoke.is"),
        );
        assert_eq!(
            url.as_deref(),
            Some(format!("wss://yoke.is/api/rooms/{NEW_ROOM}/ws").as_str())
        );
        // The Collaborator link the host made on the new room: no new invite from anyone.
        assert_eq!(
            relay.redeemed.borrow().as_slice(),
            &[("https://yoke.is".into(), NEW_ROOM.into(), "secret0".into())]
        );
        let mut g = room.into_inner().unwrap();
        assert_eq!(
            (g.j.relay.as_str(), g.j.room.as_str(), g.j.last_seq),
            ("https://yoke.is", NEW_ROOM, 0)
        );
        let saved = load_first(&d.path().join("guest")).unwrap().unwrap();
        assert_eq!(saved.j.room, NEW_ROOM);
        assert!(saved.j.moving.is_none());

        // What this Mac kept came along, and the new room carries the same key both ways.
        let kept = |g: &GuestRoom| g.dms().conversation("m1", "host-me").unwrap();
        assert_eq!(kept(&g).len(), 1);
        g.hello(true, Some("host-me"), None);
        g.set_dm_relay(true);
        h.on_frame(host_hello_as("host-me"), &FakeSous::default(), &sam());
        let after = h.dm("m1", "after the move", None).unwrap();
        let mut seq = 10;
        for f in relayed(vec![after], "host-me", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let texts: Vec<_> = kept(&g).into_iter().map(|m| m.message.text).collect();
        assert_eq!(texts, ["before the move", "after the move"]);
    }

    /// `moved_pair`'s guest about to follow, in the app next to the new room joined by a link of
    /// its own: with the project's key, or `key`.
    fn moving_beside(d: &Path, key: Option<&str>) -> Guest {
        let (_, mut moving, notices) = moved_pair(d);
        for f in notices {
            moving.on_frame(f, Instant::now());
        }
        moving.queue("not gone yet", None).unwrap();
        let g = opened(&d.join("guest"));
        let key = key.map_or_else(|| moving.j.key.clone(), str::to_string);
        g.put(moving);
        let link = format!("yoke://join/{NEW_ROOM}#k={key}&i=s");
        g.join_with(&link, "Sam", &Invites(true), &tokens())
            .unwrap();
        g
    }

    fn follow_first(g: &Guest, relay: &MoveRelay) -> Option<String> {
        let room = Arc::clone(&g.rooms.lock().unwrap()[0].room);
        let base = "https://relay.test";
        follow_joined(&g.rooms, &g.joining, &room, base, relay, &tokens())
    }

    #[test]
    fn own_agents_stay_with_a_followed_move_and_end_before_leaving() {
        for beside in [false, true] {
            let d = tempfile::tempdir().unwrap();
            let g = if beside {
                moving_beside(d.path(), None)
            } else {
                let (_, mut moving, notices) = moved_pair(d.path());
                for f in notices {
                    moving.on_frame(f, Instant::now());
                }
                let g = opened(&d.path().join("guest"));
                g.put(moving);
                g
            };
            let old_mac_scope = g
                .with(ROOM, |r| crate::agent_mac::project(&r.j.relay, &r.j.room))
                .unwrap();
            g.with(ROOM, |r| {
                r.j.folder = Some(d.path().join("owner-work").to_string_lossy().into_owned());
                r.j.access = crate::room::RoomRole::Owner;
                r.j.agents = Some(serde_json::json!({
                    "owner_agent_mac": true,
                    "owner_agent_mac_scope": old_mac_scope.clone()
                }));
                r.save().unwrap();
            })
            .unwrap();
            if beside {
                g.with(NEW_ROOM, |r| {
                    r.j.agents = Some(serde_json::json!({
                        "owner_agent_mac": true,
                        "owner_agent_mac_scope": crate::agent_mac::project(&r.j.relay, &r.j.room)
                    }));
                    r.save().unwrap();
                })
                .unwrap();
            }
            let before = tempfile::tempdir().unwrap();
            let mut agents = serde_json::json!([
                {"id": "old-agent", "was": ["original-id"], "name": "builder", "life": "running", "project": ROOM},
                {"id": "finished", "name": "done", "life": "stopped", "project": ROOM},
                {"id": "unrelated", "name": "other", "life": "running", "project": SECOND}
            ]);
            crate::node_local::stand_in_listing(before.path(), agents.clone());
            assert_eq!(
                crate::node_local::running_in(before.path(), ROOM)
                    .unwrap()
                    .len(),
                1
            );
            follow_first(&g, &MoveRelay::default());
            assert_eq!(rooms_of(&g), [NEW_ROOM], "the move actually completed");
            g.with(NEW_ROOM, |r| {
                assert!(r.j.mac_before.contains(&old_mac_scope));
                let capability = r.j.agents.as_ref().and_then(|a| a.get("owner_agent_mac"));
                if beside {
                    assert_eq!(capability, Some(&serde_json::json!(true)));
                } else {
                    assert!(
                        capability.is_none(),
                        "old-room snapshot capability must be cleared"
                    );
                }
            })
            .unwrap();
            // The saved project must remember its agents after Yoke restarts too.
            let again = opened(&g.dir);
            again.connect_saved();
            again.with(NEW_ROOM, |r| r.revoked()).unwrap();
            let link = format!(
                "https://yoke.is/join/{NEW_ROOM}#k={}&i=s",
                RoomKey::random().encode()
            );
            let tmp = again
                .with(NEW_ROOM, |r| r.path.with_extension("tmp"))
                .unwrap();
            let before_join = again.own_agent_projects(NEW_ROOM).unwrap();
            std::fs::create_dir(&tmp).unwrap();
            assert!(again
                .join_with(&link, "Sam", &Invites(true), &tokens())
                .is_err());
            assert_eq!(again.own_agent_projects(NEW_ROOM).unwrap(), before_join);
            std::fs::remove_dir(&tmp).unwrap();
            again
                .join_with(&link, "Sam", &Invites(true), &tokens())
                .unwrap();
            let again = opened(&g.dir);
            again.connect_saved();
            agents.as_array_mut().unwrap().push(serde_json::json!({
                "id": "new-agent", "name": "new", "life": "running", "project": NEW_ROOM
            }));
            let projects = again.own_agent_projects(NEW_ROOM).unwrap();
            let listing = tempfile::tempdir().unwrap();
            crate::node_local::stand_in_listing(listing.path(), agents.clone());
            let mut listed: Vec<String> =
                crate::node_local::list_agents_in(listing.path(), &projects)
                    .unwrap()
                    .iter()
                    .map(|a| a["id"].as_str().unwrap().to_string())
                    .collect();
            listed.sort();
            assert_eq!(listed, ["finished", "new-agent", "old-agent"]);
            for id in ["old-agent", "original-id", "new-agent", "unrelated"] {
                let checking = tempfile::tempdir().unwrap();
                crate::node_local::stand_in_listing(checking.path(), agents.clone());
                assert_eq!(
                    crate::node_local::must_be_in_projects(checking.path(), &projects, id).is_ok(),
                    id != "unrelated"
                );
            }
            assert!(!serde_json::to_string(&again.view(NEW_ROOM))
                .unwrap()
                .contains("agent_rooms"));
            let ended = std::cell::RefCell::new(Vec::new());
            let home = tempfile::tempdir().unwrap();
            crate::node_local::stand_in_listing(home.path(), agents);
            again
                .end_own_agents(NEW_ROOM, home.path(), &|id| {
                    ended.borrow_mut().push(id.to_string());
                    Ok(())
                })
                .unwrap();
            assert_eq!(
                *ended.borrow(),
                ["old-agent", "new-agent"],
                "beside={beside}"
            );
            again
                .leave_with(NEW_ROOM, Arc::new(|_| Err("signed out".into())))
                .unwrap();
            assert!(again.view(NEW_ROOM).is_none());
        }
    }

    #[test]
    fn own_agents_remain_stoppable_when_a_folded_room_was_joined_as_another_account() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        g.with(ROOM, |r| {
            r.j.folder = Some(d.path().join("owner-work").to_string_lossy().into_owned());
            r.j.outbox.clear();
            r.save().unwrap();
        })
        .unwrap();
        g.with(NEW_ROOM, |r| {
            r.j.member = "other-account".into();
            r.save().unwrap();
        })
        .unwrap();
        follow_first(&g, &MoveRelay::default());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        let again = opened(&g.dir);
        again.connect_saved();
        assert_eq!(again.view(NEW_ROOM).unwrap().member, "other-account");
        let projects = again.own_agent_projects(NEW_ROOM).unwrap();
        let home = tempfile::tempdir().unwrap();
        crate::node_local::stand_in_listing(
            home.path(),
            serde_json::json!([
                {"id": "old-agent", "name": "builder", "life": "running", "project": ROOM}
            ]),
        );
        crate::node_local::must_be_in_projects(home.path(), &projects, "old-agent").unwrap();
        // Even without a folder on the destination record, an unreadable node must not let
        // Leave orphan an agent that can still belong to an earlier room.
        let down = tempfile::tempdir().unwrap();
        crate::node_local::stand_in_refusing(down.path());
        assert!(again
            .end_own_agents(NEW_ROOM, down.path(), &|_| panic!("node gave no list"))
            .is_err());
        assert!(again.view(NEW_ROOM).is_some());
    }

    #[test]
    fn own_agents_never_started_do_not_hold_leave_after_a_move() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        assert!(g.with(ROOM, |r| r.j.folder.is_none()).unwrap());
        follow_first(&g, &MoveRelay::default());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        let again = opened(&g.dir);
        again.connect_saved();
        assert_eq!(again.own_agent_projects(NEW_ROOM).unwrap(), [NEW_ROOM]);
        let down = tempfile::tempdir().unwrap();
        crate::node_local::stand_in_refusing(down.path());
        again
            .end_own_agents(NEW_ROOM, down.path(), &|_| panic!("no agents were listed"))
            .unwrap();
        again
            .leave_with(NEW_ROOM, Arc::new(|_| Err("signed out".into())))
            .unwrap();
        assert!(again.view(NEW_ROOM).is_none());
    }

    #[test]
    fn a_room_a_project_moves_to_opens_in_place_of_an_older_copy_of_it() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut moving, notices) = moved_pair(d.path());
        for f in notices {
            moving.on_frame(f, Instant::now());
        }
        let dir = d.path().join("guest");
        let g = opened(&dir);
        g.put(moving);
        let copy = dir.join(MORE).join("older.json");
        std::fs::create_dir_all(dir.join(MORE)).unwrap();
        std::fs::write(&copy, format!(r#"{{"room":"{NEW_ROOM}"}}"#)).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_some());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        assert!(!copy.exists());
        assert!(dir.join(UNOPENED).join("older.json").exists());
    }

    #[test]
    fn a_move_followed_gives_the_project_its_new_id_everywhere() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut moving, notices) = moved_pair(d.path());
        for f in notices {
            moving.on_frame(f, Instant::now());
        }
        let g = opened(&d.path().join("guest"));
        g.choose_host().unwrap();
        g.put(moving);
        assert!(follow_first(&g, &MoveRelay::default()).is_some());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        assert_eq!(g.mode_in(NEW_ROOM), Mode::Guest);
        assert!(!g.hosts(NEW_ROOM));
        assert!(g.with(ROOM, |_| ()).is_err());
    }

    #[test]
    fn a_room_joined_again_after_its_project_moved_away_takes_no_other_rooms_file() {
        let d = tempfile::tempdir().unwrap();
        let g = in_two(d.path());
        // The host moved the second project: it has a new id, in the file it was joined in.
        g.with(SECOND, |r| {
            r.j.room = NEW_ROOM.into();
            r.persist();
        })
        .unwrap();
        g.rooms.lock().unwrap()[1].id = NEW_ROOM.into();
        g.join_with(&link_to(SECOND), "Sam", &Invites(true), &tokens())
            .unwrap();
        let again = opened(&g.dir);
        again.connect_saved();
        let mut rooms = rooms_of(&again);
        rooms[1..].sort();
        assert_eq!(rooms, [ROOM, SECOND, NEW_ROOM]);
    }

    #[test]
    fn a_project_moved_to_a_room_already_joined_stays_open_once_with_what_was_unsent() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        let relay = MoveRelay::default();
        assert!(follow_first(&g, &relay).is_none());
        assert!(relay.redeemed.borrow().is_empty(), "already let in there");
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        assert_eq!(outbox(&g, NEW_ROOM), ["not gone yet"]);
        let (dms, _) = g.dms(NEW_ROOM).unwrap();
        assert_eq!(dms.conversation("m1", "host-me").unwrap().len(), 1);
        // The room it moved from is gone from disk too, so the next launch opens one.
        let again = opened(&g.dir);
        again.connect_saved();
        assert_eq!(rooms_of(&again), [NEW_ROOM]);
        assert_eq!(outbox(&again, NEW_ROOM), ["not gone yet"]);
    }

    #[test]
    fn agent_mac_fold_does_not_cross_a_relay_namespace() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        g.with(NEW_ROOM, |r| r.j.relay = "https://other.test".into())
            .unwrap();
        let relay = MoveRelay::default();
        assert!(follow_first(&g, &relay).is_none());
        assert!(relay.redeemed.borrow().is_empty());
        assert_eq!(rooms_of(&g), [ROOM, NEW_ROOM]);
        assert_eq!(outbox(&g, ROOM), ["not gone yet"]);
        assert!(outbox(&g, NEW_ROOM).is_empty());
        for room in [ROOM, NEW_ROOM] {
            assert!(g.with(room, |r| r.j.mac_before.is_empty()).unwrap());
        }
    }

    #[test]
    fn a_project_moved_to_a_room_already_joined_brings_its_direct_messages_beside_the_ones_there() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        let (dms, me) = g.dms(NEW_ROOM).unwrap();
        let there = crate::dm::compose(&me, "host-me", "written in the new room", 1).unwrap();
        dms.keep(&me, &there, 1).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        let mut texts: Vec<_> = dms
            .conversation(&me, "host-me")
            .unwrap()
            .into_iter()
            .map(|m| m.message.text)
            .collect();
        texts.sort();
        assert_eq!(texts, ["before the move", "written in the new room"]);
        assert_eq!(g.view(NEW_ROOM).unwrap().moved_from, [ROOM]);
    }

    #[test]
    fn a_moved_project_stays_as_it_was_until_the_joined_room_has_saved_what_was_unsent() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        g.with(ROOM, |r| {
            r.j.folder = Some(d.path().join("owner-work").to_string_lossy().into_owned());
            r.j.offers.push(Offer {
                mac: None,
                name: "builder".into(),
                runtime: "claude".into(),
                state: OfferState::Approved,
                chosen: true,
                node: Some("node-builder".into()),
                ask: None,
            });
            r.save().unwrap();
        })
        .unwrap();
        let (old, _) = g.dms(ROOM).unwrap();
        let path = g.with(NEW_ROOM, |r| r.path.clone()).unwrap();
        // A folder in the way of the file it saves through.
        let tmp = path.with_extension("tmp");
        std::fs::create_dir(&tmp).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        assert_eq!(rooms_of(&g), [ROOM, NEW_ROOM]);
        assert_eq!(g.own_agent_projects(ROOM).unwrap(), [ROOM]);
        assert_eq!(g.own_agent_projects(NEW_ROOM).unwrap(), [NEW_ROOM]);
        assert_eq!(outbox(&g, ROOM), ["not gone yet"]);
        assert!(outbox(&g, NEW_ROOM).is_empty());
        assert_eq!(
            g.with(NEW_ROOM, |r| r.j.mac_before.clone()).unwrap(),
            Vec::<String>::new()
        );
        let texts = |id: &str| -> Vec<String> {
            let c = g.dms(id).unwrap().0.conversation("m1", "host-me").unwrap();
            c.into_iter().map(|s| s.message.text).collect()
        };
        assert_eq!(texts(ROOM), ["before the move"]);
        std::fs::remove_dir(&tmp).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        assert_eq!(
            g.with(NEW_ROOM, |r| r.j.mac_before.clone()).unwrap(),
            ["oGLsUH8Gmbb1nNkaBQqwHmwWMW3B92bwMxsINQLfunI"]
        );
        assert_eq!(outbox(&g, NEW_ROOM), ["not gone yet"]);
        assert_eq!(texts(NEW_ROOM), ["before the move"]);
        assert!(!old.exists());
    }

    /// How many of `r`'s asks, those to send and those saved with offers, the host of `room` opens.
    fn opens_in(r: &GuestRoom, room: &str) -> usize {
        let saved = r.j.offers.iter().filter_map(|o| o.ask.as_ref());
        (r.asks.iter().map(|a| (&a.id, &a.frame)))
            .chain(saved.map(|a| (&a.id, &a.frame)))
            .filter(|(id, f)| {
                let body = f.body.as_deref().unwrap();
                let read = r.key.open(Sender::Guest, "send", room, body);
                read.is_ok_and(|(of, _)| of == **id)
            })
            .count()
    }

    #[test]
    fn the_host_of_a_projects_new_room_can_open_an_ask_made_before_the_move() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut moving, notices) = moved_pair(d.path());
        moving.j.access = crate::room::RoomRole::Owner;
        let mine = [("scout".to_string(), "claude".to_string())];
        moving.offer("scout", &mine).unwrap();
        for f in notices {
            moving.on_frame(f, Instant::now());
        }
        assert_eq!(opens_in(&moving, ROOM), 2);
        let g = opened(&d.path().join("guest"));
        g.put(moving);
        assert!(follow_first(&g, &MoveRelay::default()).is_some());
        assert_eq!(g.with(NEW_ROOM, |r| opens_in(r, NEW_ROOM)).unwrap(), 2);
    }

    #[test]
    fn an_answer_given_before_a_project_moved_is_read_after_it() {
        use crate::room::RoomRole::{Collaborator, Owner};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let relay = people(Owner, Collaborator);
        let sous = FakeSous::default();
        h.refresh(&relay).unwrap();
        h.admit("m1", &sous, &relay).1.unwrap();
        g.hello(true, None, Some(Owner));
        let mine = [("scout".to_string(), "claude".to_string())];
        let mut seq = 0;
        let sent = |g: &mut GuestRoom, seq: &mut u64| {
            let out = g.outgoing(&HashSet::new()).into_iter();
            relayed(out.map(|(_, f)| f).collect(), "m1", seq)
        };
        let state = |g: &GuestRoom| g.offers()[0].state.clone();
        g.offer("scout", &mine).unwrap();
        // The host takes it, and its answer is lost.
        for f in sent(&mut g, &mut seq) {
            h.on_frame(f, &sous, &relay);
        }
        assert_eq!(state(&g), OfferState::Asking);
        let moved = h
            .room
            .moved_to("https://yoke.is", NEW_ROOM, "org_1", HOST, 1);
        let mut h2 = HostRoom::new(&d.path().join("host"), moved).unwrap();
        let to = Moving {
            relay: "https://yoke.is".into(),
            room: NEW_ROOM.into(),
            secret: String::new(),
        };
        g.moved(&to, "m1".into(), None).unwrap();
        // After a restart too: what was asked before is saved with the offer.
        let path = g.path.clone();
        let again = GuestRoom::load(&d.path().join("guest"), &path)
            .unwrap()
            .unwrap();
        for mut g in [g, again] {
            for f in sent(&mut g, &mut seq) {
                for back in relayed(h2.on_frame(f, &sous, &relay), HOST, &mut seq) {
                    g.on_frame(back, Instant::now());
                }
            }
            assert_eq!(state(&g), OfferState::Approved);
        }
    }

    #[test]
    fn offered_agents_and_an_unanswered_withdraw_come_along_when_two_copies_become_one() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        let mine = ["scout", "probe", "ranger"].map(|n| (n.to_string(), "claude".to_string()));
        let asked = g.with(ROOM, |r| {
            r.j.admitted = true;
            r.j.access = crate::room::RoomRole::Owner;
            for (n, _) in &mine {
                r.offer(n, &mine).unwrap();
            }
            r.withdraw_offer("scout").unwrap();
            r.j.offers[1].state = OfferState::Waiting;
            r.j.folder = Some("/here".into());
            r.asks.iter().map(|a| a.id.clone()).collect::<Vec<_>>()
        });
        // The new room knows one from the host's list alone, and its person withdrew another there.
        g.with(NEW_ROOM, |r| {
            r.show_listed(vec![(mine[0].0.clone(), mine[0].1.clone(), None)]);
            r.show_listed(vec![(mine[2].0.clone(), mine[2].1.clone(), None)]);
            r.j.offers[1].state = OfferState::Withdrawn;
            r.j.offers[1].chosen = true;
        })
        .unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        let stands = |r: &mut GuestRoom| {
            let ids: HashSet<String> = r.asks.iter().map(|a| a.id.clone()).collect();
            let offers = r.offers().into_iter().map(|o| (o.name, o.state));
            (offers.collect::<Vec<_>>(), ids)
        };
        let (offers, asks) = g.with(NEW_ROOM, stands).unwrap();
        let at = |name: &str| offers.iter().find(|(n, _)| n == name).unwrap().1.clone();
        assert_eq!(at("scout"), OfferState::Withdrawing);
        assert_eq!(at("probe"), OfferState::Waiting);
        assert_eq!(at("ranger"), OfferState::Withdrawn);
        assert_eq!(offers.len(), 3);
        // The Withdraw and the waiting offer still wait for the host; the third's ask is dropped.
        assert_eq!(asks.len(), 2);
        assert!(asks.iter().all(|a| asked.as_ref().unwrap().contains(a)));
        assert_eq!(g.with(NEW_ROOM, |r| opens_in(r, NEW_ROOM)).unwrap(), 4);
        let path = g.with(NEW_ROOM, |r| r.path.clone()).unwrap();
        let mut again = GuestRoom::load(&d.path().join("guest"), &path)
            .unwrap()
            .unwrap();
        assert_eq!(stands(&mut again), (offers, asks), "after a restart too");
        assert_eq!(again.j.folder.as_deref(), Some("/here"));
    }

    #[test]
    fn a_message_written_while_two_copies_become_one_is_kept_or_refused() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        let new = {
            let list = g.rooms.lock().unwrap();
            Arc::clone(&list.iter().find(|l| l.id == NEW_ROOM).unwrap().room)
        };
        // The joined room is busy, so the move waits partway.
        let busy = lock_room(&new);
        let sent = std::thread::scope(|s| {
            let moving = s.spawn(|| follow_first(&g, &MoveRelay::default()));
            std::thread::sleep(Duration::from_millis(200));
            let send = s.spawn(|| g.with(ROOM, |r| r.queue("written meanwhile", None)));
            std::thread::sleep(Duration::from_millis(200));
            drop(busy);
            assert!(moving.join().unwrap().is_none());
            send.join().unwrap()
        });
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        let kept = outbox(&g, NEW_ROOM).contains(&"written meanwhile".to_string());
        assert_eq!(matches!(sent, Ok(Ok(()))), kept, "{sent:?}");
    }

    #[test]
    fn an_undo_under_way_while_two_copies_become_one_is_kept() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        let dir = d.path().join("app");
        let bridge =
            crate::bridge::KitchenBridge::open_unresolved(crate::store::Store::new(dir.clone()));
        let bridge = Arc::new(bridge);
        let threads = Arc::new(crate::chat::Threads::new(&dir));
        let rooms = crate::rooms::Rooms::new(dir, bridge, threads);
        let deleted = crate::with_dms(&g, &rooms, ROOM, |store, _| store.forget("host-me", 10));
        assert!(deleted.unwrap().unwrap());
        let (begun, under_way) = std::sync::mpsc::channel();
        let undone = std::thread::scope(|s| {
            let undo = s.spawn(|| {
                crate::with_dms(&g, &rooms, ROOM, move |store, _| {
                    begun.send(()).unwrap();
                    // Long enough for the move to finish, were it not made to wait.
                    std::thread::sleep(Duration::from_millis(400));
                    store.unforget("host-me", 20)
                })
            });
            under_way.recv().unwrap();
            assert!(follow_first(&g, &MoveRelay::default()).is_none());
            undo.join().unwrap()
        });
        assert!(undone.unwrap().unwrap());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
        let (dms, me) = g.dms(NEW_ROOM).unwrap();
        let shown = dms.conversation(&me, "host-me").unwrap();
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].message.text, "before the move");
    }

    #[test]
    fn a_move_to_a_room_joined_as_another_account_keeps_what_the_first_left_unsent() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        g.with(NEW_ROOM, |r| r.j.member = "m9".into()).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        assert_eq!(rooms_of(&g), [ROOM, NEW_ROOM]);
        assert_eq!(outbox(&g, ROOM), ["not gone yet"]);
        assert!(outbox(&g, NEW_ROOM).is_empty());
        assert_eq!(g.view(ROOM).unwrap().problem.as_deref(), Some(MOVE_FAILED));
    }

    #[test]
    fn a_host_cant_move_what_was_written_to_them_into_another_project() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), Some(&RoomKey::random().encode()));
        let relay = MoveRelay::default();
        assert!(follow_first(&g, &relay).is_none());
        assert!(relay.redeemed.borrow().is_empty());
        assert_eq!(rooms_of(&g), [ROOM, NEW_ROOM]);
        assert_eq!(outbox(&g, ROOM), ["not gone yet"]);
        assert!(outbox(&g, NEW_ROOM).is_empty());
        let (dms, _) = g.dms(NEW_ROOM).unwrap();
        assert!(dms.conversation("m1", "host-me").unwrap().is_empty());
        assert_eq!(g.view(ROOM).unwrap().problem.as_deref(), Some(MOVE_FAILED));
    }

    #[test]
    fn a_move_to_a_joined_room_with_no_key_yet_waits_for_it() {
        let d = tempfile::tempdir().unwrap();
        let g = moving_beside(d.path(), None);
        let key = g.with(NEW_ROOM, |r| std::mem::take(&mut r.j.key)).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        assert_eq!(rooms_of(&g), [ROOM, NEW_ROOM]);
        assert!(g.with(ROOM, |r| r.moving().is_some()).unwrap());
        g.with(NEW_ROOM, |r| r.j.key = key).unwrap();
        assert!(follow_first(&g, &MoveRelay::default()).is_none());
        assert_eq!(rooms_of(&g), [NEW_ROOM]);
    }

    #[test]
    fn only_the_hosts_move_notice_is_followed() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g, mut notices) = moved_pair(d.path());
        // Another person let in, relaying the host's sealed notice as theirs: it doesn't open.
        notices[0].from = Some("m2".into());
        g.on_frame(notices.remove(0), Instant::now());
        // Nor does one they sealed themselves, with the room key every member holds.
        let forged = crate::dm::Sealed::Moved {
            from: "m2".into(),
            to: "m1".into(),
            relay: "https://yoke.is".into(),
            room: NEW_ROOM.into(),
            secret: "theirs".into(),
        };
        let mut f = crate::dm::seal(&g.key, Sender::Guest, &g.j.room, &forged);
        f.from = Some("m2".into());
        f.seq = Some(50);
        g.on_frame(f, Instant::now());
        assert!(g.moving().is_none());
        assert!(!g.take_rejoin());
    }

    #[test]
    fn a_move_to_a_relay_yoke_doesnt_know_is_refused_and_the_old_room_stays() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g, notices) = moved_pair(d.path());
        for f in notices {
            g.on_frame(f, Instant::now());
        }
        g.j.moving.as_mut().unwrap().relay = "https://relay.example".into();
        let relay = MoveRelay::default();
        let room = Mutex::new(g);
        assert!(follow(&room, "https://relay.test", &relay, &tokens()).is_none());
        assert!(relay.redeemed.borrow().is_empty(), "no sign-in sent there");
        let g = room.into_inner().unwrap();
        assert_eq!(g.j.room, ROOM);
        assert_eq!(g.problem.as_deref(), Some(MOVE_FAILED));
    }

    #[test]
    fn a_move_tried_while_the_relay_is_unreachable_is_tried_again() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g, notices) = moved_pair(d.path());
        for f in notices {
            g.on_frame(f, Instant::now());
        }
        let relay = MoveRelay {
            answer: Some(crate::relay::UNREACHABLE.into()),
            ..MoveRelay::default()
        };
        let room = Mutex::new(g);
        assert!(follow(&room, "https://relay.test", &relay, &tokens()).is_none());
        assert!(
            room.lock().unwrap().moving().is_some(),
            "kept for the next pass"
        );
        let refused = MoveRelay {
            answer: Some(NOT_LET_IN.into()),
            ..MoveRelay::default()
        };
        assert!(follow(&room, "https://relay.test", &refused, &tokens()).is_none());
        let g = room.into_inner().unwrap();
        assert!(g.moving().is_none());
        assert_eq!(
            (g.j.room.as_str(), g.problem.as_deref()),
            (ROOM, Some(MOVE_FAILED))
        );
    }

    #[test]
    fn a_move_that_cant_be_saved_leaves_the_old_room_and_tries_again() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g, notices) = moved_pair(d.path());
        for f in notices {
            g.on_frame(f, Instant::now());
        }
        // The saved room's place is taken by a folder, so writing it fails.
        let file = d.path().join("guest").join(FILE);
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
        let room = Mutex::new(g);
        assert!(follow(
            &room,
            "https://relay.test",
            &MoveRelay::default(),
            &tokens()
        )
        .is_none());
        let g = room.into_inner().unwrap();
        assert_eq!(
            (g.j.room.as_str(), g.j.relay.as_str()),
            (ROOM, "https://relay.test")
        );
        assert!(g.moving().is_some(), "tried again on the next pass");
        assert_eq!(
            g.dms().conversation("m1", "host-me").unwrap().len(),
            1,
            "messages stay with the old room"
        );
    }

    /// A host message `id` saying `text`, as the thread records it.
    pub(crate) fn said(id: &str, text: &str) -> Event {
        Event::Sent {
            id: id.into(),
            at: 1,
            text: text.into(),
            to: "P".into(),
            label: "Concierge".into(),
            cook: None,
            context: None,
            author: crate::chat::Author::default(),
            ticket: None,
            group_id: None,
            unwatched: false,
        }
    }

    /// A host on a relay that carries private channels, with Sam (`m1`, the guest here) and Bo
    /// (`m2`) let in, and a private channel for `people`.
    pub(crate) fn private_channel(d: &Path, people: &[&str]) -> (HostRoom, GuestRoom, String) {
        let (mut h, mut g) = pair(d);
        let sous = FakeSous::default();
        h.on_frame(
            Frame {
                channels: Some(true),
                ..host_hello_as("host-me")
            },
            &sous,
            &sam(),
        );
        h.admit("m1", &sous, &sam()).1.unwrap();
        h.room.members.push(crate::room::Member {
            id: "m2".into(),
            name: "Bo".into(),
            admitted: true,
            ..Default::default()
        });
        g.hello(true, Some("host-me"), None);
        g.set_dm_relay(true);
        let people = people.iter().map(|p| p.to_string()).collect();
        let (c, _) =
            crate::channels::add(&d.join("host"), "P", "Plans", None, Some(people), "Dan").unwrap();
        (h, g, c.id)
    }

    /// What the relay delivers to `member` of the host's `frames`: a routed one only to them.
    pub(crate) fn delivered_to(frames: Vec<Frame>, member: &str, seq: &mut u64) -> Vec<Frame> {
        let mine = (frames.into_iter())
            .filter(|f| f.to.as_deref().is_none_or(|to| to == member))
            .collect();
        relayed(mine, "host-me", seq)
    }

    fn texts(g: &GuestRoom) -> Vec<String> {
        (g.thread().into_iter())
            .filter_map(|e| match e {
                Event::Sent { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_member_is_handed_the_names_of_threads_only_in_channels_they_can_read() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        crate::channels::place(&host_dir, "P", "M2", &plans).unwrap();
        let name = |m: &str, n: &str| {
            crate::channels::name_thread(&host_dir, "P", m, n, "Dan", false).unwrap()
        };
        name("M1", "Checkout crash");
        name("M2", "Letting Kim go");
        let events = [said("M1", "It crashes"), said("M2", "About Kim")];
        let mut seq = 0;
        let mut hear = |h: &mut HostRoom| {
            for f in delivered_to(h.broadcast(&events), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            let shared = g.j.shared.clone().unwrap().threads;
            let shown = g.view(Instant::now()).channels.unwrap().view.threads;
            assert_eq!(shared, shown);
            shared.into_iter().collect::<Vec<_>>()
        };
        let named = |m: &str, n: &str| (m.to_string(), n.to_string());
        assert_eq!(hear(&mut h), [named("M1", "Checkout crash")]);

        // A new name reaches them with nothing new said, and so does taking it off.
        name("M1", "Card payments");
        assert_eq!(hear(&mut h), [named("M1", "Card payments")]);
        name("M1", "");
        assert_eq!(hear(&mut h), []);

        let both = Some(vec!["m1".to_string(), "m2".to_string()]);
        crate::channels::set_people(&host_dir, "P", &plans, both, "Dan").unwrap();
        assert_eq!(hear(&mut h), [named("M2", "Letting Kim go")]);
    }

    /// The names of threads Sam is handed when the host has said `events`, and what they then hold.
    fn names_handed(h: &mut HostRoom, g: &mut GuestRoom, events: &[Event]) -> Vec<String> {
        for f in delivered_to(h.broadcast(events), "m1", &mut 0) {
            g.on_frame(f, Instant::now());
        }
        let shared = g.j.shared.clone().unwrap().threads;
        shared.into_values().collect()
    }

    #[test]
    fn a_thread_begun_before_sharing_keeps_its_name_on_the_hosts_mac() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        for (root, name) in [
            ("old", "Selling the company"),
            ("new", "Launch plan"),
            ("post", "Nightly build"),
            ("unsaid", "Not in the thread"),
        ] {
            crate::channels::name_thread(&host_dir, "P", root, name, "Dan", false).unwrap();
        }
        let mut events = vec![said("old", "We have an offer")];
        h.room.item_shares_only = true;
        h.enable_project_sharing(events.len()).unwrap();
        // An answer to it after sharing began doesn't share how it started.
        events.push(Event::Reply {
            id: "old".into(),
            at: 2,
            file: "old.md".into(),
            seq: None,
            is_final: true,
            text: "Noted.".into(),
            from: None,
        });
        assert!(names_handed(&mut h, &mut g, &events).is_empty());

        events.push(said("new", "When do we launch?"));
        events.push(Event::Posted {
            id: "post".into(),
            at: 3,
            file: "post.md".into(),
            text: "The build is green.".into(),
            by_concierge: true,
            answers: None,
        });
        let both = ["Launch plan", "Nightly build"];
        assert_eq!(names_handed(&mut h, &mut g, &events), both);
        // Sent by now, they are still the ones named when one of them changes, after a restart too.
        let saved = serde_json::to_string(&h.room).unwrap();
        h.room = serde_json::from_str(&saved).unwrap();
        crate::channels::name_thread(&host_dir, "P", "new", "Launch day", "Dan", false).unwrap();
        let both = ["Launch day", "Nightly build"];
        assert_eq!(names_handed(&mut h, &mut g, &events), both);
    }

    #[test]
    fn only_a_message_the_room_is_sent_begins_a_named_thread() {
        let v = |x: serde_json::Value| serde_json::from_value::<Event>(x).unwrap();
        let bot = |id: &str, role: &str| {
            v(
                serde_json::json!({"type": "bot", "id": id, "at": 1, "alias": "ap", "role": role,
                "from": "AP", "text": "hi"}),
            )
        };
        let posted = |id: &str, file: &str| Event::Posted {
            id: id.into(),
            at: 1,
            file: file.into(),
            text: "hi".into(),
            by_concierge: true,
            answers: None,
        };
        let mut answering = posted("answering", "shipped.md");
        if let Event::Posted { answers, .. } = &mut answering {
            *answers = Some("sent".into());
        }
        let mut notice = said("notice", "for an agent");
        if let Event::Sent { author, .. } = &mut notice {
            author.role = crate::chat::Role::Notice;
        }
        let events = [
            said("sent", "hi"),
            v(
                serde_json::json!({"type": "steered", "id": "steered", "at": 1, "text": "hi",
                "to": "P", "label": "fern", "cook": "fern", "entered": true}),
            ),
            bot("asked", "me"),
            bot("bot-answered", "bot"),
            bot("bot-noted", "note"),
            v(serde_json::json!({"type": "cancelled", "id": "cancelled", "at": 1})),
            notice,
            posted("posted", "build.md"),
            posted("unconfirmed", &crate::chat::unconfirmed_file("sent")),
            answering,
        ];
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        for e in &events {
            let id = crate::channels::message_of(e).unwrap();
            crate::channels::name_thread(&d.path().join("host"), "P", id, id, "Dan", false)
                .unwrap();
        }
        let handed = names_handed(&mut h, &mut g, &events);
        assert_eq!(handed, ["asked", "posted", "sent", "steered"]);
    }

    #[test]
    fn a_thread_begun_in_private_keeps_its_name_from_others_once_its_channel_is_opened() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        let mut names = |fresh: &[Event]| -> Vec<String> {
            round(&host_dir, &mut h, &mut g, &mut seq, fresh);
            let shared = g.j.shared.clone().unwrap().threads;
            shared.into_values().collect()
        };
        let begin = |root: &str, name: &str| {
            crate::channels::place(&host_dir, "P", root, &plans).unwrap();
            crate::channels::name_thread(&host_dir, "P", root, name, "Dan", false).unwrap();
        };
        begin("s1", "Selling the company");
        assert!(names(&[said("s1", "We have an offer")]).is_empty());
        crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
        begin("s2", "Launch plan");
        assert_eq!(names(&[said("s2", "When do we launch?")]), ["Launch plan"]);
        // Private again, now with Sam in it: what was said before still isn't Sam's.
        let sam = Some(vec!["m1".to_string()]);
        crate::channels::set_people(&host_dir, "P", &plans, sam, "Dan").unwrap();
        begin("s3", "Hiring");
        assert_eq!(
            names(&[said("s3", "Who is next?")]),
            ["Launch plan", "Hiring"]
        );
    }

    #[test]
    fn a_room_from_before_thread_names_shares_only_those_of_threads_begun_since() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        for (root, name) in [("old", "Selling the company"), ("new", "Launch plan")] {
            crate::channels::name_thread(&host_dir, "P", root, name, "Dan", false).unwrap();
        }
        let mut events = vec![said("old", "We have an offer")];
        h.sent_by_an_older_yoke_for_test(events.len());
        assert!(names_handed(&mut h, &mut g, &events).is_empty());
        events.push(said("new", "When do we launch?"));
        assert_eq!(names_handed(&mut h, &mut g, &events), ["Launch plan"]);
        assert_eq!(names_handed(&mut h, &mut g, &events), ["Launch plan"]);
    }

    #[test]
    fn someone_not_in_a_private_channel_receives_its_messages_but_cant_read_them() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        crate::channels::place(&d.path().join("host"), "P", "s1", &plans).unwrap();
        let events = [
            said("s1", "the launch slips a week"),
            said("g1", "hello all"),
        ];
        let out = h.broadcast(&events);
        assert!(
            out.iter()
                .all(|f| !f.body.as_deref().unwrap().contains("launch")),
            "sealed"
        );
        let kinds: Vec<_> = out
            .iter()
            .map(|f| (f.kind.as_str(), f.to.as_deref()))
            .collect();
        assert_eq!(
            kinds,
            [
                (crate::dm::KIND, Some("m1")),
                (crate::dm::KIND, Some("m2")),
                (crate::room::CHANNEL, None),
                ("event", None)
            ],
            "what each may see to them alone, then the message to everyone"
        );
        let mut seq = 0;
        let to_sam = delivered_to(out, "m1", &mut seq);
        assert!(
            to_sam.iter().any(|f| f.kind == crate::room::CHANNEL),
            "Sam's Yoke receives it"
        );
        for f in to_sam {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(texts(&g), ["hello all"], "and can't open it");
        assert!(g.j.channel_keys.is_empty());
        assert_eq!(g.j.last_seq, seq, "passed over, not waited on");
        assert_eq!(g.problem, None);
    }

    #[test]
    fn what_an_agent_posts_in_a_private_channel_reaches_only_its_people() {
        for (people, read) in [(["m2"], 0), (["m1"], 1)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &people);
            crate::channels::place(&d.path().join("host"), "P", "p1", &plans).unwrap();
            let out = h.broadcast(&[Event::Posted {
                id: "p1".into(),
                at: 1,
                file: "a.md".into(),
                text: "the launch slips a week".into(),
                by_concierge: true,
                answers: Some("s1".into()),
            }]);
            assert!(
                !out.iter().any(|f| f.kind == "event"),
                "never as everyone's"
            );
            for f in delivered_to(out, "m1", &mut 0) {
                g.on_frame(f, Instant::now());
            }
            let posts = g.thread().into_iter();
            let posts = posts
                .filter(|e| matches!(e, Event::Posted { answers: Some(to), .. } if to == "s1"));
            assert_eq!(posts.count(), read, "{people:?}");
        }
    }

    #[test]
    fn a_delivery_note_goes_only_where_its_message_does() {
        for (people, read) in [(["m2"], 0), (["m1"], 1)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &people);
            crate::channels::place(&d.path().join("host"), "P", "s1", &plans).unwrap();
            let out = h.broadcast(&[Event::Posted {
                id: "n1".into(),
                at: 1,
                file: crate::chat::unconfirmed_file("s1"),
                text: crate::chat::unconfirmed_note("Concierge"),
                by_concierge: false,
                answers: None,
            }]);
            assert!(
                !out.iter().any(|f| f.kind == "event"),
                "never as everyone's"
            );
            for f in delivered_to(out, "m1", &mut 0) {
                g.on_frame(f, Instant::now());
            }
            assert_eq!(g.thread().len(), read, "{people:?}");
        }
    }

    /// The names of the channels `g`'s window lists.
    fn channel_names(g: &GuestRoom) -> Vec<String> {
        let shared = g.view(Instant::now()).channels.unwrap();
        (shared.view.channels.into_iter()).map(|c| c.name).collect()
    }

    #[test]
    fn a_guest_is_told_only_the_channels_they_can_read_and_which_each_message_is_in() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let add = |name: &str, people| {
            (crate::channels::add(&host_dir, "P", name, None, people, "Dan")
                .unwrap()
                .0)
                .id
        };
        let launch = add("Launch", None);
        let ours = add("Ours", Some(vec!["m1".into(), "m2".into(), "gone".into()]));
        for (message, channel) in [("s1", &launch), ("s2", &plans), ("s3", &ours)] {
            crate::channels::place(&host_dir, "P", message, channel).unwrap();
        }
        assert_eq!(g.view(Instant::now()).channels, None, "none said yet");
        let events = [
            said("s1", "ship it"),
            said("s2", "secret"),
            said("s3", "us two"),
            said("s4", "hello all"),
        ];
        let mut seq = 0;
        for f in delivered_to(h.broadcast(&events), "m1", &mut seq) {
            // Whatever Sam's Yoke can open says nothing of the channel he isn't in.
            let body = f.body.clone().unwrap();
            if let Ok((_, plain)) = g.key.open(Sender::Host, &f.kind, ROOM, &body) {
                let plain = String::from_utf8(plain).unwrap();
                assert!(
                    !plain.contains("Plans") && !plain.contains(&plans),
                    "{plain}"
                );
            }
            g.on_frame(f, Instant::now());
        }
        assert_eq!(channel_names(&g), ["General", "Launch", "Ours"]);
        assert_eq!(texts(&g), ["ship it", "us two", "hello all"]);
        let shared = g.view(Instant::now()).channels.unwrap();
        assert_eq!(
            shared.view.placed,
            [("s1".to_string(), launch), ("s3".to_string(), ours)].into()
        );
        let people = shared.view.channels[2].people.clone().unwrap();
        assert_eq!(people, ["m1", "m2"], "not someone no longer let in");
        assert_eq!(shared.names["m2"], "Bo");
        // Unchanged, it isn't sent again.
        assert!(h.broadcast(&events).is_empty());
    }

    /// The web app reads the same fixture (src/web/channels.test.ts), so both show the same.
    #[test]
    fn shared_channel_frames_show_what_the_web_app_shows() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("../../test-fixtures/guest-channels.json")).unwrap();
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        let host = v["host"].as_str().unwrap();
        assert_eq!(g.j.member, v["member"].as_str().unwrap());
        g.hello(true, Some(host), None);
        let mut seq = 0;
        for step in v["steps"].as_array().unwrap() {
            for f in step["frames"].as_array().unwrap() {
                let kind = f["type"].as_str().unwrap();
                let key =
                    (f["key"].as_str()).map_or(g.key.clone(), |k| RoomKey::decode(k).unwrap());
                let plain = serde_json::to_vec(&f["plain"]).unwrap();
                let body = key.seal(Sender::Host, kind, ROOM, f["id"].as_str().unwrap(), &plain);
                seq += 1;
                let f = Frame {
                    v: 1,
                    seq: Some(seq),
                    from: Some(host.into()),
                    kind: kind.into(),
                    body: Some(body),
                    ..Frame::default()
                };
                g.on_frame(f, Instant::now());
            }
            let shown = serde_json::to_value(g.view(Instant::now()).channels).unwrap();
            assert_eq!(shown, step["channels"], "{}", step["name"]);
            let thread = g.thread();
            let ids: Vec<_> = (thread.iter())
                .filter_map(crate::channels::message_of)
                .collect();
            assert_eq!(serde_json::json!(ids), step["thread"], "{}", step["name"]);
        }
    }

    #[test]
    fn a_message_a_guest_sends_in_a_channel_lands_there_and_never_in_one_they_cant_read() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let ours = Some(vec!["m1".to_string()]);
        let (ours, _) = crate::channels::add(&host_dir, "P", "Ours", None, ours, "Dan").unwrap();
        let only = Some(vec!["app".to_string()]);
        let (desk, _) = crate::channels::add(&host_dir, "P", "Desk", only, None, "Dan").unwrap();
        let (mut seq, mut sent) = (0, 0);
        for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let sous = FakeSous::default();
        h.room.auto_approve = true;
        let mut take = |h: &mut HostRoom, g: &mut GuestRoom| {
            let frames = g.unacked().into_iter().map(|(_, f)| f).collect();
            for f in relayed(frames, "m1", &mut sent) {
                let acks = h.on_frame(f, &sous, &sam());
                for f in delivered_to(acks, "m1", &mut seq) {
                    g.on_frame(f, Instant::now());
                }
            }
            g.j.outbox.last().unwrap().ack.clone()
        };

        g.queue_for("for us", None, None, None, Some(&ours.id))
            .unwrap();
        let Some(Ack::Sent { message }) = take(&mut h, &mut g) else {
            panic!("{:?}", g.j.outbox)
        };
        let placed = crate::channels::view(&host_dir, "P").unwrap().placed;
        assert_eq!(placed[&message], ours.id);
        // So the room seals it for that channel's people alone.
        let out = h.broadcast(&[said(&message, "for us")]);
        assert!(out.iter().any(|f| f.kind == crate::room::CHANNEL));
        assert!(!out.iter().any(|f| f.kind == "event"));

        // His own Yoke refuses a channel he isn't told of, and an agent a channel doesn't hold.
        assert!(g.queue_for("hi", None, None, None, Some(&plans)).is_err());
        assert!(g.queue_for("hi", None, None, None, Some(&desk.id)).is_err());
        g.queue_for("hi", None, None, Some("app"), Some(&desk.id))
            .unwrap();
        assert!(matches!(take(&mut h, &mut g), Some(Ack::Sent { .. })));

        // One that names them anyway is refused by the host's, which names neither.
        let before = crate::channels::view(&host_dir, "P").unwrap().placed;
        for (channel, cook) in [(&plans, None), (&desk.id, Some("rev"))] {
            g.queue_for("let me in", None, None, cook, None).unwrap();
            g.j.outbox.last_mut().unwrap().channel = Some(channel.clone());
            let Some(Ack::Refused { error }) = take(&mut h, &mut g) else {
                panic!("{:?}", g.j.outbox)
            };
            assert!(
                !error.contains("Plans") && !error.contains("app"),
                "{error}"
            );
        }
        assert_eq!(
            crate::channels::view(&host_dir, "P").unwrap().placed,
            before
        );
    }

    #[test]
    fn a_collaborator_joins_and_leaves_a_public_channel_through_the_hosts_app() {
        use crate::room::RoomRole::{Collaborator, Lead, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let (launch, _) =
            crate::channels::add(&host_dir, "P", "Launch", None, None, "Dan").unwrap();
        let (relay, sous) = (people(Collaborator, Owner), FakeSous::default());
        h.refresh(&relay).unwrap();
        g.hello(true, Some("host-me"), Some(Collaborator));
        // One count, as the relay's: a guest drops a frame numbered below what it has seen.
        let seq = std::cell::Cell::new(0);
        // What Sam's window says of Launch: whether he is in it.
        let told = |g: &GuestRoom| {
            let shown = g.view(Instant::now()).channels.unwrap().view.channels;
            (shown.into_iter().find(|c| c.id == launch.id).unwrap()).joined
        };
        let hand = |h: &mut HostRoom, g: &mut GuestRoom| {
            let out = h.broadcast(&[]);
            let handed = out.iter().any(|f| f.to.as_deref() == Some("m1"));
            let mut n = seq.get();
            for f in delivered_to(out, "m1", &mut n) {
                g.on_frame(f, Instant::now());
            }
            seq.set(n);
            handed
        };
        assert!(hand(&mut h, &mut g));
        assert_eq!(told(&g), Some(vec![]), "he can read it, and isn't in it");

        let join = |channel: &str| OwnerAsk::JoinChannel {
            channel: channel.into(),
        };
        let leave = |channel: &str| OwnerAsk::LeaveChannel {
            channel: channel.into(),
        };
        let ask_on = |relay: &crate::room::tests::FakeMembers,
                      h: &mut HostRoom,
                      g: &mut GuestRoom,
                      ask: OwnerAsk| {
            let mut n = seq.get();
            let id = g.ask(ask).unwrap();
            let (_, f) = (g.outgoing(&HashSet::new()).into_iter())
                .find(|(i, _)| i.as_deref() == Some(id.as_str()))
                .unwrap();
            let f = relayed(vec![f], "m1", &mut n).remove(0);
            for f in relayed(h.on_frame(f, &sous, relay), "host-me", &mut n) {
                g.on_frame(f, Instant::now());
            }
            seq.set(n);
            g.answer(&id)
        };
        let ask = |h: &mut HostRoom, g: &mut GuestRoom, a: OwnerAsk| {
            ask_on(&people(Collaborator, Owner), h, g, a)
        };
        let answered = |joined| {
            Some(Ok(Answer::Channel {
                channel: launch.id.clone(),
                joined,
            }))
        };
        assert_eq!(ask(&mut h, &mut g, join(&launch.id)), answered(true));
        let kept = || {
            let view = crate::channels::view(&host_dir, "P").unwrap();
            let c = view.channels.into_iter().find(|c| c.id == launch.id);
            c.unwrap().joined.unwrap()
        };
        assert_eq!(kept(), ["m1"]);
        // Shown at once, and the host's next list says the same.
        g.note_joined(&launch.id, true);
        assert_eq!(told(&g), Some(vec!["m1".to_string()]));
        assert!(hand(&mut h, &mut g));
        assert_eq!(told(&g), Some(vec!["m1".to_string()]));

        assert_eq!(ask(&mut h, &mut g, leave(&launch.id)), answered(false));
        assert_eq!(kept(), [] as [&str; 0]);
        // In again and out again between two rounds is what he was last told, and is sent anyway:
        // his window may have missed an answer.
        assert!(hand(&mut h, &mut g));
        assert_eq!(told(&g), Some(vec![]));
        assert_eq!(ask(&mut h, &mut g, join(&launch.id)), answered(true));
        assert_eq!(ask(&mut h, &mut g, leave(&launch.id)), answered(false));
        g.note_joined(&launch.id, true);
        assert!(hand(&mut h, &mut g));
        assert_eq!(told(&g), Some(vec![]));
        assert!(!hand(&mut h, &mut g), "unchanged, it isn't sent again");

        // Under the name the host knows him by, never one he sent.
        let log = std::fs::read_to_string(host_dir.join("channels/P.jsonl")).unwrap();
        let line = log.lines().find(|l| l.contains("channel_join")).unwrap();
        assert!(line.contains(r#""by":"Sam""#), "{line}");
        assert!(line.contains(r#""member":"m1""#), "{line}");

        // A private channel he isn't in answers as one that doesn't exist.
        let hidden = ask(&mut h, &mut g, join(&plans));
        assert_eq!(hidden, ask(&mut h, &mut g, join("made-up")));
        assert_eq!(hidden, Some(Err(crate::room::CHANNEL_GONE.to_string())));
        let general = ask(&mut h, &mut g, leave(crate::channels::GENERAL));
        assert_eq!(
            general,
            Some(Err("Everyone in the project is in General.".into()))
        );

        // A Team lead may too, by their own window's word and by the host's, once let in again: more
        // power than they were let in with waits for Admit.
        h.refresh(&people(Lead, Owner)).unwrap();
        let sam = h.room.members.iter().position(|m| m.id == "m1").unwrap();
        h.room.members[sam].admitted = true;
        g.hello(true, Some("host-me"), Some(Lead));
        for (a, joined) in [(join(&launch.id), true), (leave(&launch.id), false)] {
            let done = ask_on(&people(Lead, Owner), &mut h, &mut g, a);
            assert_eq!(done, answered(joined), "a Team lead");
        }

        // The relay carries no message of a Viewer's, so their window doesn't send it as one.
        g.hello(true, Some("host-me"), Some(Viewer));
        assert!(g.ask(join(&launch.id)).unwrap_err().contains("Viewer"));
        g.hello(true, Some("host-me"), Some(Collaborator));
        h.refresh(&relay).unwrap();

        // Someone not let in is refused, whatever their window thinks, and someone the host took
        // out isn't answered at all.
        let sam = h.room.members.iter().position(|m| m.id == "m1").unwrap();
        h.room.members[sam].admitted = false;
        assert_eq!(
            ask(&mut h, &mut g, join(&launch.id)),
            Some(Err(format!("{}.", crate::room::CHANNEL_JOIN_ROLE)))
        );
        h.room.members[sam].admitted = true;
        h.room.revoked.push("m1".into());
        assert_eq!(ask(&mut h, &mut g, join(&launch.id)), None);
        assert_eq!(kept(), [] as [&str; 0]);
    }

    /// Presses Join or Leave on `channel` as a Viewer's window does, with `h` answering through
    /// `relay`, or an older host's `refusal` in its place.
    fn viewer_presses(
        h: &mut HostRoom,
        g: &Guest,
        relay: &dyn crate::room::Members,
        (channel, join): (&str, bool),
        refusal: Option<&str>,
    ) -> Result<(), String> {
        let sous = FakeSous::default();
        std::thread::scope(|s| {
            let pressed = s.spawn(|| g.set_joined(ROOM, channel, join));
            let mut sent = HashSet::new();
            while !pressed.is_finished() {
                let out = g.with(ROOM, |r| r.outgoing(&sent)).unwrap();
                for (id, f) in out {
                    let last = (id.as_deref().and_then(|i| i.strip_prefix(LIBRARY_LAST)))
                        .map(str::to_string);
                    sent.extend(id);
                    let Some(req) = last else { continue };
                    g.with(ROOM, |r| r.library_part_sent(&req)).unwrap();
                    assert_eq!(
                        f.kind, "presence",
                        "the relay carries nothing else of theirs"
                    );
                    let f = relayed(vec![f], "m1", &mut 0).remove(0);
                    let back = match refusal {
                        None => h.on_frame(f, &sous, relay),
                        Some(e) => crate::library_room::seal_reply(
                            &g.with(ROOM, |r| RoomKey::decode(&r.j.key).unwrap())
                                .unwrap(),
                            ROOM,
                            &req,
                            "m1",
                            true,
                            &crate::library_room::Reply::Refused { error: e.into() },
                            &[],
                        )
                        .unwrap(),
                    };
                    for f in &back {
                        assert_eq!(f.to.as_deref(), Some("m1"), "answered to them alone");
                    }
                    for f in relayed(back, "host-me", &mut 0) {
                        g.with(ROOM, |r| r.on_frame(f, Instant::now())).unwrap();
                    }
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            pressed.join().unwrap()
        })
    }

    #[test]
    fn a_viewer_joins_and_leaves_a_public_channel_through_the_hosts_app() {
        use crate::room::RoomRole::{Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut room, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let (launch, _) =
            crate::channels::add(&host_dir, "P", "Launch", None, None, "Dan").unwrap();
        let relay = people(Viewer, Owner);
        h.refresh(&relay).unwrap();
        room.hello(true, Some("host-me"), Some(Viewer));
        let mut seq = 0;
        for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
            room.on_frame(f, Instant::now());
        }
        for f in relayed(vec![h.presence()], "host-me", &mut 0) {
            room.on_frame(f, Instant::now());
        }
        let g = Guest::new(d.path().join("guest"));
        g.put(room);
        let kept = || {
            let view = crate::channels::view(&host_dir, "P").unwrap();
            let c = view.channels.into_iter().find(|c| c.id == launch.id);
            c.unwrap().joined.unwrap()
        };
        let told = || {
            let shown = g.view(ROOM).unwrap().channels.unwrap().view.channels;
            (shown.into_iter().find(|c| c.id == launch.id).unwrap()).joined
        };
        let id = launch.id.as_str();
        assert_eq!(viewer_presses(&mut h, &g, &relay, (id, true), None), Ok(()));
        assert_eq!(kept(), ["m1"]);
        assert_eq!(told(), Some(vec!["m1".to_string()]));
        assert_eq!(
            viewer_presses(&mut h, &g, &relay, (id, false), None),
            Ok(())
        );
        assert_eq!(kept(), [] as [&str; 0]);
        assert_eq!(told(), Some(vec![]));

        // Logged under the name the host knows them by, as anyone else's is.
        let log = std::fs::read_to_string(host_dir.join("channels/P.jsonl")).unwrap();
        let line = log.lines().find(|l| l.contains("channel_join")).unwrap();
        assert!(line.contains(r#""by":"Sam""#), "{line}");
        let asks = || std::fs::read_to_string(host_dir.join("room-owner-actions.jsonl")).unwrap();
        assert!(asks().contains(r#""do":"join_channel""#), "{}", asks());
        assert!(asks().contains(r#""do":"leave_channel""#), "{}", asks());

        // A private channel they aren't in answers as one that doesn't exist, and so does an id no
        // channel can have, which isn't kept in the log.
        let gone = Err(crate::room::CHANNEL_GONE.to_string());
        let long = "x".repeat(100_000);
        for hidden in [plans.as_str(), "made-up", &long] {
            let done = viewer_presses(&mut h, &g, &relay, (hidden, true), None);
            assert_eq!(done, gone);
        }
        assert!(asks().len() < 10_000);
        assert_eq!(
            viewer_presses(&mut h, &g, &relay, (crate::channels::GENERAL, false), None),
            Err("Everyone in the project is in General.".into())
        );

        // The host's own record still has them in; the relay, asked now, says they wait again.
        let mut out = people(Viewer, Owner);
        out.0[0].admitted = false;
        assert_eq!(
            viewer_presses(&mut h, &g, &out, (id, true), None),
            Err(format!("{}.", crate::room::CHANNEL_JOIN_ROLE))
        );
        assert_eq!(kept(), [] as [&str; 0]);

        // A host that can't read the ask, or never answers, isn't said to be about the Library.
        let old = format!("{}: unknown variant", crate::library_room::NOT_AN_ASK);
        assert_eq!(
            viewer_presses(&mut h, &g, &relay, (id, true), Some(&old)),
            Err(super::HOST_TOO_OLD_FOR_CHANNELS.into())
        );
        std::thread::scope(|s| {
            let pressed = s.spawn(|| g.set_joined(ROOM, id, true));
            wait_for("the join to be asked", 10, || {
                g.with(ROOM, |r| r.library_pending()).unwrap()
            });
            g.with(ROOM, |r| r.stop_library()).unwrap();
            assert_eq!(pressed.join().unwrap(), Err(super::JOIN_STOPPED.into()));
        });
        g.with(ROOM, |r| r.connected = false).unwrap();
        assert_eq!(g.set_joined(ROOM, id, true), Err(super::NO_ANSWER.into()));
    }

    #[test]
    fn a_viewers_joins_wait_once_there_are_many_and_stop_when_theyre_out() {
        use crate::library_room::{Ask, TOO_MANY_JOINS};
        use crate::room::RoomRole::{Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut room, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let (launch, _) =
            crate::channels::add(&host_dir, "P", "Launch", None, None, "Dan").unwrap();
        let id = launch.id.as_str();
        let relay = people(Viewer, Owner);
        h.refresh(&relay).unwrap();
        room.hello(true, Some("host-me"), Some(Viewer));
        for f in relayed(vec![h.presence()], "host-me", &mut 0) {
            room.on_frame(f, Instant::now());
        }
        let g = Guest::new(d.path().join("guest"));
        g.put(room);
        let mut done = 0;
        let refused = loop {
            match viewer_presses(&mut h, &g, &relay, (id, done % 2 == 0), None) {
                Ok(()) => done += 1,
                Err(e) => break e,
            }
            assert!(done < 100, "never turned down");
        };
        assert!(done >= 20, "{done}");
        assert_eq!(refused, format!("{TOO_MANY_JOINS}."));

        // Waiting for Admit, or taken out by the host: not answered at all, and nothing changes.
        let before = std::fs::read_to_string(host_dir.join("channels/P.json")).unwrap();
        let sam = h.room.members.iter().position(|m| m.id == "m1").unwrap();
        for (admitted, revoked) in [(false, false), (true, true)] {
            h.room.members[sam].admitted = admitted;
            h.room.revoked.retain(|r| r != "m1");
            h.room.revoked.extend(revoked.then(|| "m1".to_string()));
            let ask = Ask::Channel {
                channel: id.into(),
                join: true,
            };
            let f = crate::room::tests::library_ask(&h, "m1", &ask);
            assert!(h.on_frame(f, &FakeSous::default(), &relay).is_empty());
        }
        let after = std::fs::read_to_string(host_dir.join("channels/P.json")).unwrap();
        assert_eq!(after, before);
    }

    #[test]
    fn a_held_message_isnt_sent_once_its_sender_is_out_of_the_channel() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
        let (mut seq, mut sent) = (0, 0);
        for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
        let (id, f) = g.unacked().remove(0);
        let sous = FakeSous::default();
        h.room.auto_approve = false;
        let f = relayed(vec![f], "m1", &mut sent).remove(0);
        h.on_frame(f, &sous, &sam());
        assert_eq!(h.room.held[0].channel.as_deref(), Some(plans.as_str()));
        let host_dir = d.path().join("host");
        crate::channels::set_people(&host_dir, "P", &plans, Some(vec!["m2".into()]), "Dan")
            .unwrap();
        assert!(h.approve("m1", &id, &sous).1.is_err());
        assert!(sous.sent.borrow().is_empty());
    }

    #[test]
    fn a_message_held_in_a_private_channel_is_refused_once_it_was_opened_and_is_for_others() {
        let why = "That channel is gone. Choose another one.";
        // The Owner presses Approve, or the project starts letting everyone's messages through.
        for by_hand in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
            let host_dir = d.path().join("host");
            let (mut seq, mut sent) = (0, 0);
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            g.queue_for("just us", None, None, None, Some(&plans))
                .unwrap();
            let (id, f) = g.unacked().remove(0);
            let sous = FakeSous::default();
            h.room.auto_approve = false;
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            assert!(h.room.held[0].in_private);

            for people in [None, Some(vec!["m2".into()])] {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            }
            let out = if by_hand {
                let (out, result) = h.approve("m1", &id, &sous);
                let told = result.unwrap_err();
                assert!(told.contains(why), "the Owner is told why: {told}");
                out
            } else {
                h.room.auto_approve = true;
                h.release_passing(&sous)
            };
            assert!(sous.sent.borrow().is_empty(), "no agent got it");
            let placed = crate::channels::view(&host_dir, "P").unwrap().placed;
            assert!(placed.is_empty(), "it is in no channel: {placed:?}");
            assert!(h.room.held.is_empty(), "nothing goes later");
            for f in delivered_to(out, "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            let ack = &g.j.outbox.last().unwrap().ack;
            assert!(
                matches!(ack, Some(Ack::Failed { error } | Ack::Refused { error }) if error == why),
                "its writer hears why: {ack:?}"
            );
        }
    }

    #[test]
    fn a_message_held_in_a_private_channel_stays_its_peoples_when_approved_after_it_is_opened() {
        for private in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            if !private {
                set(None);
            }
            let (mut seq, mut sent) = (0, 0);
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (id, f) = g.unacked().remove(0);
            let sous = FakeSous::default();
            h.room.auto_approve = false;
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            assert_eq!(h.room.held.len(), 1);
            // Whatever the channel was between, what counts is what it was when they wrote.
            set(Some(vec!["m1".into()]));
            set(None);
            h.approve("m1", &id, &sous).1.unwrap();
            let placed = crate::channels::view(&host_dir, "P").unwrap().placed;
            let message = placed.keys().next().unwrap();
            let kinds = round(
                &host_dir,
                &mut h,
                &mut g,
                &mut seq,
                &[said(message, "wait")],
            );
            let kind = if private {
                crate::room::CHANNEL
            } else {
                "event"
            };
            assert_eq!(kinds, [kind]);
            assert_eq!(lines(&g), ["wait"], "its writer reads it either way");
        }
    }

    /// The relay's `member` frame about Sam.
    fn relays_word_on_sam(seq: u64) -> Frame {
        Frame {
            kind: "member".into(),
            from: Some("relay".into()),
            member: Some("m1".into()),
            name: Some("Sam".into()),
            body: Some(String::new()),
            seq: Some(seq),
            ..Frame::default()
        }
    }

    /// A host with a private channel, and Sam (`m1`), Bo (`m2`) and Cy (`m3`), each with a Yoke.
    struct Trio {
        d: tempfile::TempDir,
        h: HostRoom,
        guests: Vec<(&'static str, GuestRoom, u64)>,
        plans: String,
    }

    impl Trio {
        fn new(people: &[&str]) -> Trio {
            let d = tempfile::tempdir().unwrap();
            let (mut h, sams, plans) = private_channel(d.path(), people);
            h.room.members.push(crate::room::Member {
                id: "m3".into(),
                name: "Cy".into(),
                admitted: true,
                ..Default::default()
            });
            let link = secret_link(&h.room, "inv-secret");
            let mut guests = vec![("m1", sams, 0)];
            for m in ["m2", "m3"] {
                let dir = d.path().join(m);
                let relay = "https://relay.test";
                let mut g = join_first(&dir, &link, m, relay, &FakeRelay, &tokens()).unwrap();
                g.j.member = m.into();
                g.hello(true, Some("host-me"), None);
                g.set_dm_relay(true);
                guests.push((m, g, 0));
            }
            let mut t = Trio {
                d,
                h,
                guests,
                plans,
            };
            t.round();
            t
        }

        fn dir(&self) -> PathBuf {
            self.d.path().join("host")
        }

        /// Make the channel for each of `turns` in order: no one named is everyone.
        fn make_for(&self, turns: &[&[&str]]) {
            for people in turns {
                let people = people.iter().map(|m| m.to_string()).collect::<Vec<_>>();
                let people = (!people.is_empty()).then_some(people);
                crate::channels::set_people(&self.dir(), "P", &self.plans, people, "Dan").unwrap();
            }
        }

        fn placed(&self, id: &str) {
            crate::channels::place(&self.dir(), "P", id, &self.plans).unwrap();
        }

        /// `id` reaches the thread, saying its own id.
        fn arrives(&self, id: &str) {
            crate::chat::Threads::new(&self.dir())
                .add_from_server("P", &[said(id, id)])
                .unwrap();
        }

        /// An answer to `id` reaches the thread.
        fn answered(&self, id: &str, text: &str) {
            crate::chat::Threads::new(&self.dir())
                .add_from_server("P", &[replied(id, text)])
                .unwrap();
        }

        /// The host deletes message `id`.
        fn deleted(&self, id: &str) -> Event {
            let e = Event::Cancelled {
                id: id.into(),
                at: 5,
                deleted: true,
            };
            let threads = crate::chat::Threads::new(&self.dir());
            threads
                .add_from_server("P", std::slice::from_ref(&e))
                .unwrap();
            e
        }

        fn round(&mut self) {
            let all = crate::chat::Threads::new(&self.dir()).load("P").unwrap();
            let out = self.h.broadcast(&all);
            self.give(out);
        }

        /// `round`, as the app looks: how many sealed lines went.
        fn look(&mut self) -> usize {
            let sous = FakeSous::default();
            *sous.events.borrow_mut() = crate::chat::Threads::new(&self.dir()).load("P").unwrap();
            let shown = self.h.shown();
            let mut found = crate::room::gather(&sous, false, &|_| Vec::new());
            let again = self.h.going_again(found.events().unwrap());
            found.shrink(shown, &again, &|| false);
            let out = self.h.apply(found);
            let sealed = out.iter().filter(|f| f.kind == crate::room::CHANNEL);
            let sealed = sealed.count();
            self.give(out);
            sealed
        }

        fn give(&mut self, out: Vec<Frame>) {
            for (m, g, seq) in &mut self.guests {
                for f in delivered_to(out.clone(), m, seq) {
                    g.on_frame(f, Instant::now());
                }
            }
        }

        fn readers(&self, text: &str) -> Vec<&'static str> {
            (self.guests.iter())
                .filter(|(_, g, _)| lines(g).iter().any(|t| t == text))
                .map(|(m, ..)| *m)
                .collect()
        }

        /// The time and the list of people a message held in the channel now is under.
        fn held_under(&self) -> (usize, usize) {
            let held = crate::channels::private_list(&self.dir(), "P", &self.plans);
            held.unwrap().unwrap()
        }

        /// A message held `under` that goes now, and reaches the thread: its id, which it says.
        fn held_goes(&mut self, (nth, list): (usize, usize)) -> String {
            let plans = Some(&*self.plans);
            let id = crate::channels::place_held_under(
                &self.dir(),
                "P",
                plans,
                true,
                Some(nth),
                Some(list),
            );
            let id = id.unwrap().unwrap();
            self.arrives(&id);
            self.round();
            id
        }

        /// The host removes Sam from the project, or they leave it.
        fn sam_is_out(&mut self, removed: bool) {
            if removed {
                self.h.revoke("m1", &sam()).unwrap();
            } else {
                let left = Frame {
                    left: Some(true),
                    ..relays_word_on_sam(8)
                };
                let mut stay = self.h.room.members.clone();
                stay.retain(|m| m.id != "m1");
                self.h
                    .on_frame(left, &FakeSous::default(), &FakeMembers(stay));
            }
            assert!(self.h.room.members.iter().all(|m| m.id != "m1"));
            // Not left for their return to clear: the file may not be writable then.
            let kept = self.dir().join("channels/P.json");
            let kept: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(kept).unwrap()).unwrap();
            let plans = &kept["private"][&self.plans];
            let earlier = format!("{}{}", plans["ended"], plans["earlier"]);
            assert!(!earlier.contains(r#""m1""#), "{earlier}");
            self.round();
        }

        /// Sam uses a new invite, and waits for the host's Admit.
        fn sam_is_back(&mut self, removed: bool) {
            let frame = Frame {
                returning: removed.then_some(true),
                ..relays_word_on_sam(9)
            };
            self.h.on_frame(frame, &FakeSous::default(), &sam_back());
            let sams = self.h.room.members.iter().find(|m| m.id == "m1");
            assert!(!sams.unwrap().admitted);
            self.round();
        }

        fn admit_sam(&mut self) {
            let (out, let_in) = self.h.admit("m1", &FakeSous::default(), &sam_back());
            let_in.unwrap();
            self.give(out);
            self.round();
        }

        /// Sam's "wait" in the channel, as the host's app takes it in.
        fn sam_writes(&mut self, sous: &FakeSous) -> String {
            let plans = self.plans.clone();
            let g = &mut self.guests[0].1;
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (id, f) = g.unacked().remove(0);
            // After the frames about them (`relays_word_on_sam`).
            let f = relayed(vec![f], "m1", &mut 20).remove(0);
            let out = self.h.on_frame(f, sous, &sam());
            self.give(out);
            id
        }
    }

    #[test]
    fn what_waited_while_a_channel_changed_hands_reaches_those_it_was_for_once_it_is_open() {
        // Written, and in the thread before the channel changes hands, or only after.
        for late in [false, true] {
            let mut t = Trio::new(&["m1"]);
            t.placed("first");
            if !late {
                t.arrives("first");
            }
            t.make_for(&[&["m2"]]);
            t.placed("second");
            if late {
                t.arrives("second");
                t.arrives("first");
            } else {
                t.arrives("second");
            }
            t.make_for(&[&[]]);
            t.placed("open");
            t.arrives("open");
            t.round();
            assert_eq!(t.readers("first"), ["m1", "m2"], "late: {late}");
            assert_eq!(t.readers("second"), ["m2"], "after Sam was taken out");
            assert_eq!(t.readers("open"), ["m1", "m2", "m3"]);
            t.round();
            for (m, g, _) in &t.guests {
                assert!(g.j.channel_keys.is_empty(), "{m} keeps no key of it");
            }
        }
    }

    #[test]
    fn a_line_shared_while_the_channel_is_for_others_reaches_its_writer_once_they_may_read_it() {
        let turns: [&[&str]; 3] = [&[], &["m1"], &["m1", "m3"]];
        for back in turns {
            let mut t = Trio::new(&["m1"]);
            t.placed("first");
            t.make_for(&[&["m2"]]);
            t.arrives("first");
            t.round();
            assert_eq!(t.readers("first"), ["m2"]);
            t.round();
            let sams = &t.guests[0].1.j;
            assert!(sams.channel_keys.is_empty(), "taken out: handed no key");
            assert!(sams.events.is_empty(), "nor the line");
            t.placed("second");
            t.arrives("second");
            t.round();
            t.make_for(&[back]);
            t.round();
            // Opened, those it was for since it was written; private, its people now.
            let who = if back.is_empty() { &["m1", "m2"] } else { back };
            assert_eq!(t.readers("first"), who, "now for {back:?}");
            if back.is_empty() {
                assert_eq!(t.readers("second"), ["m2"], "written after Sam was out");
            }
            // It goes again once, not at every round.
            let all = crate::chat::Threads::new(&t.dir()).load("P").unwrap();
            let more = t.h.broadcast(&all);
            assert!(more.iter().all(|f| f.kind != crate::room::CHANNEL));
        }
    }

    #[test]
    fn a_line_from_when_a_channel_was_private_is_noted_as_heard_by_its_readers_alone() {
        // Sent only once the channel is open, or sent before and again then.
        for sent_before in [false, true] {
            let mut t = Trio::new(&["m1"]);
            t.placed("first");
            t.arrives("first");
            t.make_for(&[&["m2"]]);
            if sent_before {
                t.round();
            }
            t.make_for(&[&[]]);
            t.round();
            assert_eq!(t.readers("first"), ["m1", "m2"]);
            let heard = t.h.facts().heard;
            let to = (heard.iter())
                .filter(|h| h.keys.iter().any(|k| k.contains("first")))
                .map(|h| h.to.iter().map(String::as_str).collect::<Vec<_>>())
                .collect::<Vec<_>>();
            let both = vec!["m1", "m2"];
            let want = if sent_before {
                vec![vec!["m2"], both]
            } else {
                vec![both]
            };
            assert_eq!(to, want, "sent before: {sent_before}");
        }
    }

    #[test]
    fn someone_waiting_for_admit_again_is_still_owed_what_they_missed() {
        // Waiting when the line is shared, or only after.
        for waits_first in [true, false] {
            let mut t = Trio::new(&["m1"]);
            let admit = |t: &mut Trio, yes| {
                let sam = t.h.room.members.iter_mut().find(|m| m.id == "m1");
                sam.unwrap().admitted = yes;
            };
            t.placed("first");
            t.make_for(&[&["m2"]]);
            t.arrives("first");
            if waits_first {
                admit(&mut t, false);
            }
            t.round();
            admit(&mut t, false);
            t.round();
            t.make_for(&[&[]]);
            t.round();
            assert_eq!(t.readers("first"), ["m2"], "not while they wait");
            admit(&mut t, true);
            t.round();
            assert_eq!(
                t.readers("first"),
                ["m1", "m2"],
                "waits first: {waits_first}"
            );
        }
        // Removed, they are owed nothing, also if they come back.
        let mut t = Trio::new(&["m1"]);
        t.placed("first");
        t.make_for(&[&["m2"]]);
        t.arrives("first");
        t.round();
        let sam = t.h.room.members.iter().find(|m| m.id == "m1").cloned();
        t.h.revoke("m1", &crate::room::tests::sam()).unwrap();
        // Back before the room next looks.
        t.h.room.revoked.clear();
        t.h.room.members.extend(sam);
        t.make_for(&[&[]]);
        t.round();
        assert_eq!(t.readers("first"), ["m2"]);
    }

    #[test]
    fn a_late_answer_missed_while_waiting_for_admit_again_goes_once_admitted() {
        // The channel is open since its message was written, or private for others.
        let turns: [&[&[&str]]; 2] = [&[&[]], &[&[], &["m2"]]];
        for since in turns {
            let mut t = Trio::new(&["m1"]);
            t.placed("first");
            t.arrives("first");
            t.look();
            t.make_for(since);
            let admit = |t: &mut Trio, yes| {
                let sam = t.h.room.members.iter_mut().find(|m| m.id == "m1");
                sam.unwrap().admitted = yes;
            };
            admit(&mut t, false);
            t.answered("first", "answer");
            assert_eq!(t.look(), 1, "sealed for no one yet, {since:?}");
            assert_eq!(t.look(), 0, "it waits for them, {since:?}");
            admit(&mut t, true);
            assert_eq!(t.look(), 1, "it goes again, {since:?}");
            assert_eq!(t.look(), 0, "once, {since:?}");
            // Sam's window shows the channel again once it is open.
            t.make_for(&[&[]]);
            t.look();
            assert_eq!(t.readers("answer"), ["m1"], "{since:?}");
        }
    }

    #[test]
    fn a_line_from_when_the_channel_was_open_still_reaches_one_of_its_people_who_missed_it() {
        // Sam is let in again before the channel is open, or after.
        for first in [true, false] {
            let mut t = Trio::new(&["m2"]);
            t.make_for(&[&[]]);
            t.look();
            t.placed("first");
            t.arrives("first");
            t.make_for(&[&["m1", "m2"]]);
            let admit = |t: &mut Trio, yes| {
                let sam = t.h.room.members.iter_mut().find(|m| m.id == "m1");
                sam.unwrap().admitted = yes;
            };
            admit(&mut t, false);
            t.look();
            assert_eq!(t.readers("first"), ["m2"]);
            if first {
                admit(&mut t, true);
            }
            t.make_for(&[&[]]);
            t.look();
            admit(&mut t, true);
            t.look();
            // Written while everyone could read it, it is everyone's again.
            assert_eq!(t.readers("first"), ["m1", "m2", "m3"], "first: {first}");
            let all = crate::chat::Threads::new(&t.dir()).load("P").unwrap();
            assert!(t.h.going_again(&all).is_empty(), "once");
        }
    }

    #[test]
    fn a_line_from_when_the_channel_was_open_reaches_everyone_once_it_is_open_again() {
        // Opened again, with a restart between, or made private for Cy before that.
        for (restarts, next) in [(false, None), (true, None), (false, Some("m3"))] {
            let mut t = Trio::new(&["m2"]);
            t.make_for(&[&[]]);
            t.look();
            t.placed("first");
            t.arrives("first");
            t.make_for(&[&["m2"]]);
            t.look();
            assert_eq!(t.look(), 0, "it waits");
            assert_eq!(t.readers("first"), ["m2"]);
            for (m, g, _) in t.guests.iter().filter(|(m, ..)| *m != "m2") {
                assert!(g.j.events.is_empty(), "{m} isn't handed the line");
                assert!(g.j.channel_keys.is_empty(), "nor a key");
            }
            if restarts {
                let kept = serde_json::to_string(&t.h.room).unwrap();
                t.h.room = serde_json::from_str(&kept).unwrap();
            }
            if let Some(next) = next {
                t.make_for(&[&[], &[next]]);
                t.look();
                assert_eq!(t.readers("first"), ["m3"], "Bo's window shows it no more");
                assert!(t.guests[0].1.j.channel_keys.is_empty());
            }
            t.make_for(&[&[]]);
            t.look();
            assert_eq!(t.readers("first"), ["m1", "m2", "m3"], "{next:?}");
            let all = crate::chat::Threads::new(&t.dir()).load("P").unwrap();
            assert!(t.h.going_again(&all).is_empty(), "once");
        }
    }

    #[test]
    fn a_line_from_when_the_channel_was_open_waits_for_someone_waiting_for_admit() {
        let mut t = Trio::new(&["m2"]);
        t.make_for(&[&[]]);
        t.look();
        t.placed("first");
        t.arrives("first");
        t.make_for(&[&["m2"]]);
        // A link that gives Sam more has them wait for Admit again.
        let raised = Frame {
            role: Some(crate::room::RoomRole::Owner),
            ..relays_word_on_sam(8)
        };
        (t.h).on_frame(raised, &FakeSous::default(), &sam_back());
        let sams = t.h.room.members.iter().find(|m| m.id == "m1").unwrap();
        assert!(!sams.admitted);
        t.look();
        // Dee comes only once the line was shared, so it is from before them.
        t.h.room.members.push(crate::room::Member {
            id: "m4".into(),
            name: "Dee".into(),
            ..Default::default()
        });
        t.make_for(&[&[]]);
        t.look();
        let all = crate::chat::Threads::new(&t.dir()).load("P").unwrap();
        assert!(t.h.going_again(&all).is_empty(), "not while they wait");
        let admit = |t: &mut Trio, id: &str| {
            let who = t.h.room.members.iter_mut().find(|m| m.id == id);
            who.unwrap().admitted = true;
        };
        admit(&mut t, "m4");
        assert!(t.h.going_again(&all).is_empty(), "not for Dee");
        admit(&mut t, "m1");
        assert_eq!(t.h.going_again(&all).len(), 1);
        t.look();
        assert_eq!(t.readers("first"), ["m1", "m2", "m3"]);
        assert!(t.h.going_again(&all).is_empty(), "once");
    }

    #[test]
    fn who_a_channel_is_private_for_next_cant_open_a_line_that_went_with_a_key_of_its_own() {
        let mut t = Trio::new(&["m1"]);
        t.placed("first");
        t.arrives("first");
        t.make_for(&[&["m2"], &[]]);
        t.round();
        assert_eq!(t.readers("first"), ["m1", "m2"]);
        t.round();
        t.make_for(&[&["m2", "m3"]]);
        t.placed("next");
        t.arrives("next");
        t.round();
        // Sam's window no longer shows a channel that isn't theirs.
        assert_eq!(t.readers("first"), ["m2"]);
        // What is said there now is sealed with a key Sam was never handed.
        assert_eq!(t.readers("next"), ["m2", "m3"]);
        assert!(t.guests[0].1.j.channel_keys.is_empty());
        t.make_for(&[&[]]);
        t.round();
        assert_eq!(t.readers("first"), ["m1", "m2"]);
        assert_eq!(t.readers("next"), ["m2", "m3"]);
    }

    #[test]
    fn a_line_of_a_time_that_is_over_goes_at_once_to_all_it_was_for_then_and_to_no_one_since() {
        // In the thread before the channel changes hands, or only once it is private for others.
        for late in [false, true] {
            let mut t = Trio::new(&["m1"]);
            t.placed("first");
            if !late {
                t.arrives("first");
            }
            t.make_for(&[&["m3"], &[], &["m2"]]);
            if late {
                t.arrives("first");
            }
            t.placed("second");
            t.arrives("second");
            // Written after Sam was taken out, it is for who that time was for last.
            t.answered("first", "answer");
            t.round();
            // Nobody had to wait for theirs: once it is open, no line goes again.
            t.make_for(&[&[]]);
            let all = crate::chat::Threads::new(&t.dir()).load("P").unwrap();
            let more = t.h.broadcast(&all);
            assert!(more.iter().all(|f| f.kind != crate::room::CHANNEL));
            t.give(more);
            assert_eq!(t.readers("first"), ["m1", "m3"], "late: {late}");
            assert_eq!(t.readers("answer"), ["m3"], "late: {late}");
            assert_eq!(t.readers("second"), ["m2"], "late: {late}");
        }
    }

    #[test]
    fn an_answer_written_after_its_asker_was_taken_out_is_not_theirs() {
        let mut t = Trio::new(&["m1", "m2"]);
        t.placed("first");
        t.arrives("first");
        t.round();
        t.make_for(&[&["m2"]]);
        t.answered("first", "answer");
        t.round();
        assert_eq!(t.readers("answer"), ["m2"]);
        t.make_for(&[&[]]);
        t.answered("first", "later");
        t.round();
        assert_eq!(t.readers("first"), ["m1", "m2"]);
        assert_eq!(t.readers("answer"), ["m2"]);
        assert_eq!(t.readers("later"), ["m2"]);
    }

    #[test]
    fn a_late_answer_goes_to_who_the_channel_was_for_and_not_to_who_it_is_for_since() {
        let mut t = Trio::new(&["m1"]);
        t.placed("first");
        t.arrives("first");
        t.make_for(&[&[], &["m2"]]);
        t.answered("first", "answer");
        t.round();
        t.make_for(&[&[]]);
        t.round();
        assert_eq!(t.readers("answer"), ["m1"]);
    }

    #[test]
    fn a_line_sent_again_keeps_its_picture() {
        use base64::Engine;
        let png = include_bytes!("../../test-fixtures/room-screenshot.png");
        let data = base64::engine::general_purpose::STANDARD.encode(png);
        let mut t = Trio::new(&["m1"]);
        t.placed("first");
        let shot = said("first", &format!("![Board](data:image/png;base64,{data})"));
        crate::chat::Threads::new(&t.dir())
            .add_from_server("P", &[shot])
            .unwrap();
        t.make_for(&[&["m2"]]);
        t.round();
        t.make_for(&[&[]]);
        let sous = FakeSous::default();
        *sous.events.borrow_mut() = crate::chat::Threads::new(&t.dir()).load("P").unwrap();
        // Out of time before its picture is smaller, it waits.
        let mut found = crate::room::gather(&sous, false, &|_| Vec::new());
        let again = t.h.going_again(found.events().unwrap());
        assert_eq!(again.len(), 1);
        found.shrink(t.h.shown(), &again, &|| true);
        assert!(t
            .h
            .apply(found)
            .iter()
            .all(|f| f.kind != crate::room::CHANNEL));
        // Nor does it go unlooked at, as when the channel is opened in the middle of a look.
        let found = crate::room::gather(&sous, false, &|_| Vec::new());
        assert!(t
            .h
            .apply(found)
            .iter()
            .all(|f| f.kind != crate::room::CHANNEL));
        let room = Mutex::new(t.h);
        let found = crate::relay::look_for(
            &room,
            &sous,
            false,
            &AtomicBool::new(false),
            Duration::from_secs(120),
        );
        t.h = room.into_inner().unwrap();
        let out = t.h.apply(found);
        t.give(out);
        let sams = texts(&t.guests[0].1);
        assert!(
            sams.iter().any(|s| s.contains("](data:image/")),
            "the picture"
        );
        assert!(!sams.iter().any(|s| s.contains("[Image not shown")));
        // Nothing more goes again.
        let all = crate::chat::Threads::new(&t.dir()).load("P").unwrap();
        assert!(t.h.going_again(&all).is_empty());
    }

    #[test]
    fn someone_taken_out_is_handed_no_key_once_the_channel_is_private_again() {
        let mut t = Trio::new(&["m1"]);
        t.placed("first");
        t.arrives("first");
        t.make_for(&[&["m2"], &[]]);
        t.round();
        assert!(!t.guests[0].1.j.channel_keys.is_empty(), "for that line");
        t.make_for(&[&["m2"]]);
        t.round();
        assert!(t.guests[0].1.j.channel_keys.is_empty());
    }

    #[test]
    fn a_waiting_line_reaches_someone_taken_out_before_the_channel_was_opened() {
        let mut t = Trio::new(&["m1", "m2"]);
        t.placed("first");
        t.arrives("first");
        t.make_for(&[&["m2"], &[]]);
        t.round();
        assert_eq!(t.readers("first"), ["m1", "m2"]);
    }

    #[test]
    fn a_line_written_after_someone_was_taken_out_is_never_theirs() {
        let mut t = Trio::new(&["m1", "m2"]);
        t.make_for(&[&["m2"]]);
        t.placed("first");
        t.arrives("first");
        t.make_for(&[&["m2", "m3"], &[]]);
        t.round();
        assert_eq!(t.readers("first"), ["m2", "m3"]);
    }

    #[test]
    fn a_held_message_reaches_all_it_was_for_or_its_writer_is_told_it_didnt_go() {
        // Who the channel is for before it is approved, with the app started again or not, and
        // after; and who reads it, if it goes. Private for others since is a time of its own.
        let (sams, bos): ([&[&str]; 2], [&[&str]; 2]) = ([&["m1"], &[]], [&["m2"], &[]]);
        let twice: [&[&str]; 4] = [&["m1"], &[], &["m3"], &[]];
        let both: &[&str] = &["m1", "m2"];
        for (before, after, again, readers) in [
            (&twice[..], &[][..], false, Some(both)),
            (&twice[..], &[][..], true, Some(both)),
            (&[][..], &twice[..], false, Some(both)),
            (&sams[..], &[][..], false, Some(both)),
            (&sams[..], &[][..], true, Some(both)),
            // Approved while it was theirs, its writer reads it though taken out after.
            (&[][..], &bos[..], false, Some(both)),
            // Taken out before that, they can't be shown it: they are told.
            (&bos[..], &[][..], false, None),
            (&bos[..], &[][..], true, None),
        ] {
            let case = format!("{before:?} {after:?} {again}");
            let mut t = Trio::new(&["m1", "m2"]);
            let sous = FakeSous::default();
            t.h.room.auto_approve = false;
            let id = t.sam_writes(&sous);
            assert_eq!(t.h.room.held.len(), 1);
            t.make_for(before);
            t.round();
            if again {
                t.h = HostRoom::load(&t.dir(), "P").unwrap().unwrap();
                let hello = Frame {
                    channels: Some(true),
                    ..host_hello_as("host-me")
                };
                t.h.on_frame(hello, &sous, &sam());
            }
            let (out, sent) = t.h.approve("m1", &id, &sous);
            t.give(out);
            let Some(readers) = readers else {
                assert!(sent.is_err() && sous.sent.borrow().is_empty(), "{case}");
                let outbox = &t.guests[0].1.j.outbox;
                let ack = outbox.iter().find(|m| m.id == id).unwrap().ack.clone();
                let error = crate::room::WRITTEN_PRIVATE.to_string();
                assert_eq!(ack, Some(Ack::Refused { error }), "{case}");
                continue;
            };
            sent.unwrap();
            let placed = crate::channels::view(&t.dir(), "P").unwrap().placed;
            let message = placed.keys().next().unwrap();
            t.make_for(after);
            t.arrives(message);
            t.round();
            assert_eq!(t.readers(message), readers, "{case}");
        }
    }

    #[test]
    fn a_held_message_yoke_quit_while_sending_goes_once_and_to_its_own_people() {
        // Whether the thread had it before Yoke quit.
        for saved in [true, false] {
            let mut t = Trio::new(&["m1", "m2"]);
            let sous = FakeSous::default();
            t.h.room.auto_approve = false;
            let id = t.sam_writes(&sous);
            t.make_for(&[&["m1"], &[], &["m3"], &[]]);
            sous.quits.set(Some(saved));
            crate::room::tests::quits_in(|| t.h.approve("m1", &id, &sous));
            t.h = HostRoom::load(&t.dir(), "P").unwrap().unwrap();
            let hello = Frame {
                channels: Some(true),
                ..host_hello_as("host-me")
            };
            t.h.on_frame(hello, &sous, &sam());
            t.h.approve("m1", &id, &sous).1.unwrap();
            assert_eq!(sous.sent.borrow().len(), 1, "saved {saved}");
            let message = sous.ids.borrow()[0].clone();
            t.arrives(&message);
            t.round();
            assert_eq!(t.readers(&message), ["m1", "m2"], "saved {saved}");
        }
    }

    #[test]
    fn someone_out_of_the_project_and_back_is_owed_no_line_from_before() {
        // The channel was Sam's and Cy's when the line was written. Who it is for next: before Sam
        // is out, while they are, and while they wait for Admit; whether the line goes after the
        // host's Admit; and who reads it, whether Sam was removed or left. A channel that still has
        // Sam in it when they come back is theirs again once they are let in.
        type Turns = &'static [&'static [&'static str]];
        let cases: [(Turns, Turns, Turns, bool, &[&str]); 11] = [
            (&[&["m2"]], &[], &[&[]], false, &["m2", "m3"]),
            (&[&["m2"]], &[], &[&[]], true, &["m2", "m3"]),
            (&[&["m1", "m2"]], &[], &[], true, &["m1", "m2", "m3"]),
            (&[&["m1", "m2"]], &[], &[&[]], true, &["m1", "m2", "m3"]),
            (&[&["m1", "m2"]], &[], &[&[]], false, &["m1", "m2", "m3"]),
            (
                &[&["m1", "m2"]],
                &[],
                &[&["m2"], &[]],
                true,
                &["m1", "m2", "m3"],
            ),
            (&[&["m1", "m2"]], &[&["m2"]], &[&[]], true, &["m2", "m3"]),
            (&[&["m1", "m2"]], &[&["m2"]], &[&[]], false, &["m2", "m3"]),
            // Over before they are out.
            (&[&[]], &[], &[], true, &["m3"]),
            (&[&[], &["m2"]], &[], &[], false, &["m3"]),
            (&[&["m2"], &[]], &[], &[], true, &["m2", "m3"]),
        ];
        for removed in [true, false] {
            for (before, away, back, after_admit, readers) in cases {
                let mut t = Trio::new(&["m1", "m3"]);
                let list = t.held_under();
                t.make_for(before);
                t.sam_is_out(removed);
                t.make_for(away);
                t.sam_is_back(removed);
                t.make_for(back);
                if after_admit {
                    t.admit_sam();
                }
                let id = t.held_goes(list);
                if !after_admit {
                    t.admit_sam();
                }
                // A Yoke shows what is said in a channel only while its person can read it.
                t.make_for(&[&[]]);
                t.round();
                let case = format!("removed {removed}: {before:?} {away:?} {back:?} {after_admit}");
                assert_eq!(t.readers(&id), readers, "{case}");
            }
        }
    }

    #[test]
    fn someone_back_before_the_host_hears_they_left_is_owed_no_line_from_before() {
        // Back through a reusable link, with the frame of their leave come only now; the same
        // while the member list can't be read; and with that frame gone, listed as waiting.
        for case in ["back in", "no list", "waiting"] {
            let mut t = Trio::new(&["m1", "m2"]);
            t.placed("first");
            t.arrives("first");
            t.make_for(&[&["m2"], &[]]);
            let sous = FakeSous::default();
            let mut listed = t.h.room.members.clone();
            let left = Frame {
                left: Some(true),
                ..relays_word_on_sam(8)
            };
            match case {
                "back in" => drop(t.h.on_frame(left, &sous, &FakeMembers(listed))),
                // An empty one stands for a relay that doesn't answer.
                "no list" => drop(t.h.on_frame(left, &sous, &FakeMembers(Vec::new()))),
                _ => {
                    let sams = listed.iter_mut().find(|m| m.id == "m1").unwrap();
                    sams.admitted = false;
                    t.h.merge(listed.clone());
                    let (out, let_in) = t.h.admit("m1", &sous, &FakeMembers(listed));
                    let_in.unwrap();
                    t.give(out);
                }
            }
            let sams = t.h.room.members.iter().find(|m| m.id == "m1").unwrap();
            assert!(sams.admitted, "{case}");
            t.round();
            assert_eq!(t.readers("first"), ["m2"], "{case}");
        }
    }

    #[test]
    fn someone_back_is_owed_no_line_from_before_a_record_lost_while_they_were_out() {
        let mut t = Trio::new(&["m1", "m3"]);
        t.placed("first");
        t.make_for(&[&[]]);
        t.sam_is_out(true);
        forget_private(&t.dir());
        t.sam_is_back(true);
        t.admit_sam();
        t.arrives("first");
        t.round();
        assert_eq!(t.readers("first"), ["m3"]);
    }

    #[test]
    fn a_deleted_message_goes_to_no_one_who_was_taken_out_before() {
        // Who the channel was for when it was written (no one named is everyone), whether it
        // reached the thread before Sam was taken out, and whether the room looks before it is
        // deleted, and before the channel is opened.
        for case in 0..16 {
            let [open, late, shared, looks] = [1, 2, 4, 8].map(|bit| case & bit != 0);
            let mut t = Trio::new(&["m1", "m2"]);
            if open {
                t.make_for(&[&[]]);
            }
            t.placed("first");
            if !late {
                t.arrives("first");
            }
            t.make_for(&[&["m2"]]);
            if late {
                t.arrives("first");
            }
            if shared {
                t.round();
            }
            let deleted = t.deleted("first");
            if looks {
                t.round();
            }
            t.make_for(&[&[]]);
            t.round();
            t.round();
            let got = |who: usize| {
                t.guests[who]
                    .1
                    .j
                    .events
                    .values()
                    .cloned()
                    .collect::<Vec<_>>()
            };
            let case = format!("open {open}, late {late}, shared {shared}, looks {looks}");
            let words = said("first", "first");
            // Written and first shared with the channel open, it is everyone's.
            let everyones = open && !late && !shared && !looks;
            assert_eq!(got(0).contains(&words), everyones, "{case}");
            assert_eq!(got(1), [words, deleted], "{case}");
        }
    }

    #[test]
    fn an_answer_to_a_deleted_message_goes_to_no_one_taken_out_since() {
        let mut t = Trio::new(&["m1", "m2"]);
        t.placed("first");
        t.arrives("first");
        t.deleted("first");
        // From an agent that had it all the same.
        t.answered("first", "answer");
        t.make_for(&[&["m2"], &[]]);
        t.round();
        let answer = replied("first", "answer");
        let had = |who: usize| t.guests[who].1.j.events.values().any(|e| *e == answer);
        assert_eq!([had(0), had(1), had(2)], [false, true, false]);
    }

    #[test]
    fn an_owners_agents_answer_goes_to_no_one_taken_out_before_it() {
        // Whether the room shares the answer before the channel is opened, and whether the
        // message is deleted, which its answer then goes with.
        for (shared, deleted) in [(false, false), (true, false), (false, true), (true, true)] {
            let mut t = Trio::new(&["m1", "m2"]);
            let under = t.held_under();
            let id = t.held_goes(under);
            t.round();
            if !deleted {
                t.make_for(&[&["m2"]]);
            }
            let answer = Event::Bot {
                id: id.clone(),
                at: 6,
                alias: "scout".into(),
                role: "bot".into(),
                from: "scout".into(),
                text: "answer".into(),
                author: Default::default(),
            };
            let threads = crate::chat::Threads::new(&t.dir());
            threads
                .add_from_server("P", std::slice::from_ref(&answer))
                .unwrap();
            if deleted {
                t.deleted(&id);
                t.make_for(&[&["m2"]]);
            }
            if shared {
                t.round();
            }
            t.make_for(&[&[]]);
            t.round();
            t.round();
            let had = |who: usize| t.guests[who].1.j.events.values().any(|e| *e == answer);
            let case = format!("shared {shared}, deleted {deleted}");
            assert_eq!([had(0), had(1), had(2)], [false, true, false], "{case}");
        }
    }

    #[test]
    fn a_message_cancelled_but_not_deleted_still_reaches_those_it_was_for() {
        let mut t = Trio::new(&["m1", "m2"]);
        t.placed("first");
        t.arrives("first");
        t.make_for(&[&["m2"]]);
        let cancelled = Event::Cancelled {
            id: "first".into(),
            at: 5,
            deleted: false,
        };
        let threads = crate::chat::Threads::new(&t.dir());
        threads.add_from_server("P", &[cancelled]).unwrap();
        t.round();
        t.make_for(&[&[]]);
        t.round();
        assert_eq!(t.readers("first"), ["m1", "m2"]);
    }

    #[test]
    fn a_deleted_message_someone_missed_doesnt_go_again() {
        for (deleted, readers) in [(false, &["m1", "m2", "m3"][..]), (true, &["m2"])] {
            let mut t = Trio::new(&["m1", "m2"]);
            t.make_for(&[&[]]);
            t.placed("first");
            t.arrives("first");
            t.make_for(&[&["m2"]]);
            let bos = |t: &mut Trio, admitted: bool| {
                let bo = t.h.room.members.iter_mut().find(|m| m.id == "m2");
                bo.unwrap().admitted = admitted;
            };
            // Bo is sent it, with no key to open it yet.
            bos(&mut t, false);
            t.round();
            assert!(t.readers("first").is_empty());
            if deleted {
                t.deleted("first");
            }
            bos(&mut t, true);
            t.make_for(&[&[]]);
            t.round();
            assert_eq!(t.readers("first"), readers, "deleted {deleted}");
        }
    }

    #[test]
    fn someone_who_leaves_while_waiting_for_admit_again_is_in_no_earlier_list() {
        let mut t = Trio::new(&["m1", "m2"]);
        t.make_for(&[&["m2"]]);
        let sams = t.h.room.members.iter_mut().find(|m| m.id == "m1");
        sams.unwrap().admitted = false;
        t.sam_is_out(false);
    }

    #[test]
    fn someone_back_reads_what_they_wrote_waiting_though_the_channel_was_opened_before_admit() {
        for removed in [true, false] {
            let mut t = Trio::new(&["m1"]);
            t.sam_is_out(removed);
            t.sam_is_back(removed);
            let sous = FakeSous::default();
            t.sam_writes(&sous);
            assert_eq!(t.h.room.held.len(), 1);
            t.make_for(&[&["m1", "m2"], &[]]);
            let (out, let_in) = t.h.admit("m1", &sous, &sam_back());
            let_in.unwrap();
            t.give(out);
            let id = match sous.ids.borrow().first() {
                Some(id) => id.clone(),
                None => panic!("it never went: {:?}", t.h.room.held.len()),
            };
            t.arrives(&id);
            t.round();
            assert_eq!(t.readers(&id), ["m1", "m2"], "removed {removed}");
        }
    }

    #[test]
    fn a_message_taken_in_while_the_channels_cant_be_read_never_goes_to_no_one() {
        // The channel was private once since it was added, or twice, so which isn't known.
        for (turns, goes) in [(&[][..], true), (&[&[][..], &["m1"]][..], false)] {
            let mut t = Trio::new(&["m1"]);
            t.make_for(turns);
            t.round();
            t.h.room.members[0].admitted = false;
            let file = t.dir().join("channels/P.json");
            let kept = std::fs::read(&file).unwrap();
            std::fs::write(&file, "not json").unwrap();
            let sous = FakeSous::default();
            t.guests[0]
                .1
                .queue_for("wait", None, None, None, Some(&t.plans))
                .unwrap();
            // From a Yoke that doesn't say it was written in private.
            t.guests[0].1.j.outbox[0].to = Some(String::new());
            let (id, f) = t.guests[0].1.unacked().remove(0);
            let f = relayed(vec![f], "m1", &mut 20).remove(0);
            t.h.on_frame(f, &sous, &sam());
            assert_eq!(t.h.room.held.len(), 1);
            std::fs::write(&file, kept).unwrap();
            let (out, let_in) = t.h.admit("m1", &sous, &sam());
            assert_eq!(let_in.is_ok(), goes, "{turns:?}: {let_in:?}");
            assert!(t.h.room.members[0].admitted, "let in either way");
            t.give(out);
            assert_eq!(sous.sent.borrow().len(), usize::from(goes), "{turns:?}");
            let outbox = &t.guests[0].1.j.outbox;
            let refused = (outbox.iter()).any(|m| {
                m.id == id && matches!(&m.ack, Some(Ack::Refused { error }) if error == crate::room::WRITTEN_PRIVATE)
            });
            assert_eq!(refused, !goes, "{turns:?}");
        }
    }

    #[test]
    fn a_message_that_says_which_private_time_it_is_of_reaches_that_times_people() {
        // Who the channel is for when it was written, before it comes, and after it was sent; and
        // who reads it once it is open. One taken out before it comes isn't known to be meant.
        type Turns = &'static [&'static [&'static str]];
        let cases: [(&[&str], Turns, Turns, &[&str]); 4] = [
            (&["m1", "m2"], &[], &[&["m1"], &[]], &["m1", "m2"]),
            (
                &["m1", "m2"],
                &[&["m1", "m3"]],
                &[&["m1"], &[]],
                &["m1", "m3"],
            ),
            (&["m1", "m2"], &[&["m1"], &[]], &[], &["m1"]),
            (
                &["m1", "m2"],
                &[&["m1"], &[], &["m1", "m3"]],
                &[&[]],
                &["m1"],
            ),
        ];
        for (then, before, after, readers) in cases {
            let case = format!("{then:?} {before:?} {after:?}");
            let mut t = Trio::new(then);
            let plans = t.plans.clone();
            let g = &mut t.guests[0].1;
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (_, f) = g.unacked().remove(0);
            assert_eq!(g.j.outbox[0].to.as_ref().unwrap().len(), 31, "{case}");
            t.make_for(before);
            t.round();
            let sous = FakeSous::default();
            let f = relayed(vec![f], "m1", &mut 20).remove(0);
            let out = t.h.on_frame(f, &sous, &sam());
            t.give(out);
            let id = sous.ids.borrow().first().cloned().expect(&case);
            t.make_for(after);
            t.arrives(&id);
            t.round();
            assert_eq!(t.readers(&id), readers, "{case}");
        }
    }

    /// A private channel of `people` that Sam's window shows, with its host's folder.
    fn shown_channel(d: &Path, people: &[&str], seq: &mut u64) -> (HostRoom, GuestRoom, String) {
        let (mut h, mut g, plans) = private_channel(d, people);
        for f in delivered_to(h.broadcast(&[]), "m1", seq) {
            g.on_frame(f, Instant::now());
        }
        (h, g, plans)
    }

    /// The kind of the frame Sam's message `text` goes to everyone let in as, once an agent has it.
    fn shared_as(
        host_dir: &Path,
        h: &mut HostRoom,
        g: &mut GuestRoom,
        seq: &mut u64,
        text: &str,
    ) -> Vec<String> {
        let placed = crate::channels::view(host_dir, "P").unwrap().placed;
        let message = placed.keys().next().expect("placed in its channel");
        round(host_dir, h, g, seq, &[said(message, text)])
    }

    #[test]
    fn a_message_queued_in_a_private_channel_stays_its_peoples_when_it_comes_after_it_is_opened() {
        for (private, older) in [(true, false), (true, true), (false, false)] {
            let d = tempfile::tempdir().unwrap();
            let (mut seq, mut sent) = (0, 0);
            let (mut h, mut g, plans) = shown_channel(d.path(), &["m1"], &mut seq);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            if !private {
                set(None);
                for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                    g.on_frame(f, Instant::now());
                }
            }
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            if older {
                // As a Yoke that didn't note it left the outbox.
                g.j.outbox[0].to = None;
            }
            // Their own window has heard that it was opened by the time it can send this.
            set(None);
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            let (_, f) = g.unacked().remove(0);
            // `to` is what a host's Yoke that doesn't know this ignores, rather than refuses.
            let body = f.body.as_deref().unwrap();
            let (_, plain) = g.key.open(Sender::Guest, "send", &g.j.room, body).unwrap();
            let body: serde_json::Value = serde_json::from_slice(&plain).unwrap();
            // With which time it was, unless its Yoke didn't note that.
            let said_so = (body.get("to").and_then(|to| to.as_str()))
                .map(|to| to.strip_prefix("channel_people").unwrap().len());
            assert_eq!(said_so, private.then_some(if older { 0 } else { 17 }));

            // Private for others and opened while it was on its way: what counts is when they wrote.
            if !older {
                set(Some(vec!["m2".into()]));
                set(None);
            }
            let sous = FakeSous::default();
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            assert_eq!(sous.sent.borrow().len(), 1);
            let kind = if private {
                crate::room::CHANNEL
            } else {
                "event"
            };
            let kinds = shared_as(&host_dir, &mut h, &mut g, &mut seq, "wait");
            assert_eq!(kinds, [kind]);
            assert_eq!(lines(&g), ["wait"], "its writer reads it either way");
        }
    }

    #[test]
    fn a_private_message_is_for_who_its_channel_was_for_then_or_goes_nowhere() {
        // Who the channel is for the second time, whether it is open again when the message comes,
        // whether the writer's Yoke noted which time it was, and why it doesn't go, if it doesn't.
        let unknown = Some(crate::room::WRITTEN_PRIVATE);
        for (then, open, noted, why) in [
            (vec!["m2"], true, true, None),
            (vec!["m1", "m2"], true, true, None),
            (vec!["m1", "m2"], false, true, None),
            (vec!["m2"], false, true, Some(crate::room::CHANNEL_GONE)),
            (vec!["m2"], true, false, unknown),
            (vec!["m1", "m2"], true, false, unknown),
            (vec!["m1", "m2"], false, false, unknown),
        ] {
            let case = format!("then {then:?}, open {open}, noted {noted}");
            let d = tempfile::tempdir().unwrap();
            let (mut seq, mut sent) = (0, 0);
            let (mut h, mut g, plans) = shown_channel(d.path(), &["m1"], &mut seq);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            g.queue_for("just us", None, None, None, Some(&plans))
                .unwrap();
            if !noted {
                g.j.outbox[0].to = None;
            }
            let (_, f) = g.unacked().remove(0);
            set(None);
            set(Some(then.iter().map(|p| p.to_string()).collect()));
            h.broadcast(&[]);
            if open {
                set(None);
            }
            // Held first or not, it ends the same.
            for held in [false, true] {
                let sous = FakeSous::default();
                let mut h = HostRoom::new(&host_dir, h.room.clone()).unwrap();
                h.room.auto_approve = !held;
                let f = relayed(vec![f.clone()], "m1", &mut sent).remove(0);
                let out = h.on_frame(f, &sous, &sam());
                assert!(h.room.held.is_empty() || why.is_none(), "{case}");
                if held && why.is_none() {
                    let id = h.room.held[0].id.clone();
                    h.approve("m1", &id, &sous).1.unwrap();
                }
                let view = crate::channels::view(&host_dir, "P").unwrap();
                if let Some(why) = why {
                    assert!(sous.sent.borrow().is_empty(), "{case}");
                    assert!(view.placed.is_empty(), "{case}");
                    g.j.outbox[0].ack = None;
                    for f in delivered_to(out, "m1", &mut seq) {
                        g.on_frame(f, Instant::now());
                    }
                    let error = why.to_string();
                    assert_eq!(g.j.outbox[0].ack, Some(Ack::Refused { error }), "{case}");
                    continue;
                }
                assert_eq!(sous.sent.borrow().len(), 1, "{case}");
                let written = crate::channels::written(&host_dir, "P").unwrap();
                for m in view.placed.keys() {
                    let line = said(m, "just us");
                    let spell = crate::channels::private_at(
                        &view,
                        &written,
                        std::slice::from_ref(&line),
                        0,
                    )
                    .unwrap();
                    assert_eq!(spell.people, ["m1"], "{case}");
                }
            }
        }
    }

    #[test]
    fn a_message_in_a_channel_private_for_the_second_time_goes_to_who_it_is_for_now() {
        let d = tempfile::tempdir().unwrap();
        let (mut seq, mut sent) = (0, 0);
        let (mut h, mut g, plans) = shown_channel(d.path(), &["m1"], &mut seq);
        let host_dir = d.path().join("host");
        for people in [None, Some(vec!["m1".into(), "m2".into()])] {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
        }
        g.queue_for("us two", None, None, None, Some(&plans))
            .unwrap();
        let (_, f) = g.unacked().remove(0);
        let sous = FakeSous::default();
        h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
        assert_eq!(sous.sent.borrow().len(), 1);
        let view = crate::channels::view(&host_dir, "P").unwrap();
        let written = crate::channels::written(&host_dir, "P").unwrap();
        let line = said(view.placed.keys().next().unwrap(), "us two");
        let spell =
            crate::channels::private_at(&view, &written, std::slice::from_ref(&line), 0).unwrap();
        assert_eq!(
            (spell.nth, spell.people),
            (1, &["m1".into(), "m2".into()][..])
        );
    }

    #[test]
    fn a_message_written_in_an_open_channel_isnt_taken_for_an_older_private_one() {
        let d = tempfile::tempdir().unwrap();
        let (mut seq, mut sent) = (0, 0);
        let (mut h, mut g, plans) = shown_channel(d.path(), &["m1"], &mut seq);
        let host_dir = d.path().join("host");
        let mut set = |g: &mut GuestRoom, people| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
        };
        set(&mut g, None);
        g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
        // Private for the second time before it goes.
        set(&mut g, Some(vec!["m1".into(), "m2".into()]));
        let (_, f) = g.unacked().remove(0);
        let sous = FakeSous::default();
        let out = h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
        assert_eq!(sous.sent.borrow().len(), 1);
        for f in delivered_to(out, "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert!(!matches!(
            g.j.outbox.first().and_then(|p| p.ack.clone()),
            Some(Ack::Refused { .. })
        ));
    }

    #[test]
    fn which_private_time_a_message_is_of_is_told_as_the_web_app_tells_it() {
        // The same key and words as in src/web/channels.test.ts.
        let key = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
        assert_eq!(
            crate::room::to_people(Some(key)),
            "channel_people:905f28def18eaac0"
        );
        assert_eq!(crate::room::to_people(None), "channel_people");
    }

    #[test]
    fn a_private_message_goes_nowhere_when_its_opened_channel_was_no_longer_its_writers() {
        // Taken out of the channel before it was opened, or opened by a Yoke that kept no record.
        for taken_out in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let (mut seq, mut sent) = (0, 0);
            let (mut h, mut g, plans) = shown_channel(d.path(), &["m1", "m2"], &mut seq);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (_, f) = g.unacked().remove(0);
            if taken_out {
                set(Some(vec!["m2".into()]));
            }
            set(None);
            if !taken_out {
                forget_private(&host_dir);
            }
            let sous = FakeSous::default();
            let acks = h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            assert!(sous.sent.borrow().is_empty());
            for f in delivered_to([h.broadcast(&[]), acks].concat(), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            let error = crate::room::WRITTEN_PRIVATE.to_string();
            assert_eq!(g.j.outbox[0].ack, Some(Ack::Refused { error }));

            // Sent again in the channel as they see it now, it goes to everyone.
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (_, f) = g.unacked().remove(0);
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            let kinds = shared_as(&host_dir, &mut h, &mut g, &mut seq, "wait");
            assert_eq!(kinds, ["event"]);
        }
    }

    #[test]
    fn a_message_an_older_yoke_held_in_a_channel_that_was_private_never_goes_to_everyone() {
        // Whether it was private, and what came before this Yoke read the room: another channel
        // saved, or a moment when the channels couldn't be read.
        for n in 0..12 {
            let was = ["private", "private later", "opened", "never"][n / 3];
            let (saved_first, unread) = (n % 3 == 1, n % 3 == 2);
            let case = format!("{was}, saved first {saved_first}, unread {unread}");
            let d = tempfile::tempdir().unwrap();
            let (mut seq, mut sent) = (0, 0);
            let (mut h, mut g, mut plans) = shown_channel(d.path(), &["m1"], &mut seq);
            let host_dir = d.path().join("host");
            if was == "never" || was == "private later" {
                let later = crate::channels::add(&host_dir, "P", "Later", None, None, "Dan");
                plans = later.unwrap().0.id;
                let sam = (was == "private later").then(|| vec!["m1".into()]);
                crate::channels::set_people(&host_dir, "P", &plans, sam, "Dan").unwrap();
                round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            }
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (id, f) = g.unacked().remove(0);
            let sous = FakeSous::default();
            h.room.auto_approve = false;
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            let open = || {
                crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
            };
            if was == "opened" {
                open();
            }
            // As such a Yoke, which kept no record of what was private either, left it.
            forget_private(&host_dir);
            if saved_first {
                crate::channels::add(&host_dir, "P", "Other", None, None, "Dan").unwrap();
            }
            let file = host_dir.join("channels/P.json");
            let kept = std::fs::read(&file).unwrap();
            if unread {
                std::fs::write(&file, "not json").unwrap();
            }
            h = h.as_an_older_yoke_saved_it(&host_dir);
            std::fs::write(&file, kept).unwrap();
            if was.starts_with("private") {
                open();
            }
            let went = h.approve("m1", &id, &sous).1;
            // Which time it was can't be told, so it doesn't go.
            let untold = was == "opened" || (was == "private later" && unread);
            assert_eq!(went.is_err(), untold, "{case}");
            if went.is_err() {
                continue;
            }
            let kind = if was == "never" {
                "event"
            } else {
                crate::room::CHANNEL
            };
            let kinds = shared_as(&host_dir, &mut h, &mut g, &mut seq, "wait");
            assert_eq!(kinds, [kind], "{case}");
        }
    }

    #[test]
    fn a_message_an_earlier_release_held_in_an_open_channel_is_everyones() {
        // Whether the channel was private for its writer once, or for Bo, or is new, and whether it
        // was private again while the host updated, or the record of that was lost before.
        for then in ["", "Bo", "again", "lost", "new, again"] {
            let once = if then == "Bo" { "m2" } else { "m1" };
            let d = tempfile::tempdir().unwrap();
            let (mut seq, mut sent) = (0, 0);
            let (mut h, mut g, mut plans) = shown_channel(d.path(), &[once], &mut seq);
            let host_dir = d.path().join("host");
            crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
            if then == "lost" {
                forget_private(&host_dir);
            }
            if then.contains("new") {
                let new = crate::channels::add(&host_dir, "P", "New", None, None, "Dan");
                plans = new.unwrap().0.id;
            }
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            std::thread::sleep(Duration::from_millis(2));
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (id, f) = g.unacked().remove(0);
            let sous = FakeSous::default();
            h.room.auto_approve = false;
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            if then.contains("again") {
                std::thread::sleep(Duration::from_millis(2));
                set(Some(vec!["m1".into()]));
            }
            // One that says a channel was private leaves the field out when it was open.
            h = h.as_an_older_yoke_saved_it(&host_dir);
            set(None);
            h.approve("m1", &id, &sous).1.unwrap();
            let kinds = shared_as(&host_dir, &mut h, &mut g, &mut seq, "wait");
            assert_eq!(kinds, ["event"], "{then}");
        }
    }

    #[test]
    fn a_channel_added_open_and_private_once_was_private_one_time() {
        // Whether it is open again when the message comes, and whether a Yoke that kept no record
        // had shared it as private before. In the last, the record of its time is lost.
        for n in 0..5 {
            let (opened, earlier, lost) = (n % 2 == 1, n == 2 || n == 3, n == 4);
            let case = format!("opened {opened}, earlier {earlier}, lost {lost}");
            let d = tempfile::tempdir().unwrap();
            let (mut seq, mut sent) = (0, 0);
            let (mut h, mut g, _) = private_channel(d.path(), &["m1"]);
            let host_dir = d.path().join("host");
            let (c, _) = crate::channels::add(&host_dir, "P", "Later", None, None, "Dan").unwrap();
            let both = vec!["m1".to_string(), "m2".into()];
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &c.id, people, "Dan").unwrap();
            };
            set(Some(both.clone()));
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            if lost {
                forget_private(&host_dir);
            }
            if earlier {
                h.had_a_first_key(&c.id);
            }
            g.queue_for("wait", None, None, None, Some(&c.id)).unwrap();
            g.j.outbox[0].to = None;
            let (_, f) = g.unacked().remove(0);
            if opened {
                set(None);
            }
            let sous = FakeSous::default();
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            assert_eq!(sous.sent.borrow().len(), usize::from(!earlier), "{case}");
            if earlier {
                continue;
            }
            let view = crate::channels::view(&host_dir, "P").unwrap();
            let kept = || std::fs::read(host_dir.join("channels/P.json")).unwrap();
            let before = kept();
            let written = crate::channels::written(&host_dir, "P").unwrap();
            assert!(kept() == before, "made anew once, {case}");
            let line = said(view.placed.keys().next().unwrap(), "wait");
            let spell = crate::channels::private_at(&view, &written, &vec![line; 10], 9).unwrap();
            assert_eq!(spell.people, both, "{case}");
        }
    }

    #[test]
    fn a_message_names_the_newest_key_its_writer_has() {
        let d = tempfile::tempdir().unwrap();
        let mut seq = 0;
        let (mut h, mut g, plans) = shown_channel(d.path(), &["m1", "m2"], &mut seq);
        let host_dir = d.path().join("host");
        // Taking someone out makes a new key.
        let people = Some(vec!["m1".to_string()]);
        crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let keys = g.j.channel_keys[&plans].clone();
        assert_eq!(keys.len(), 2);
        g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
        let to = crate::room::to_people(Some(&keys[1]));
        assert_eq!(g.j.outbox[0].to, Some(to));
    }

    #[test]
    fn a_message_held_while_the_channels_cant_be_read_isnt_taken_for_a_private_one() {
        let d = tempfile::tempdir().unwrap();
        let (mut seq, mut sent) = (0, 0);
        let (mut h, mut g, _) = shown_channel(d.path(), &["m1"], &mut seq);
        let host_dir = d.path().join("host");
        let later = crate::channels::add(&host_dir, "P", "Later", None, None, "Dan");
        let plans = later.unwrap().0.id;
        round(&host_dir, &mut h, &mut g, &mut seq, &[]);
        g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
        let (_, f) = g.unacked().remove(0);
        // Waiting for Admit, so it is held whatever can be read.
        h.room.members[0].admitted = false;
        let file = host_dir.join("channels/P.json");
        let kept = std::fs::read(&file).unwrap();
        std::fs::write(&file, "not json").unwrap();
        let sous = FakeSous::default();
        h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
        assert_eq!(h.room.held.len(), 1);
        std::fs::write(&file, kept).unwrap();
        h.admit("m1", &sous, &sam()).1.unwrap();
        assert_eq!(sous.sent.borrow().len(), 1);
        let kinds = shared_as(&host_dir, &mut h, &mut g, &mut seq, "wait");
        assert_eq!(kinds, ["event"]);
    }

    #[test]
    fn a_steer_in_a_channel_that_was_private_and_is_open_now_is_everyones() {
        use crate::room::RoomRole::{Collaborator, Owner};
        // Whether or not the steering Owner was one of those it was for.
        for people_then in ["m1", "m2"] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &[people_then]);
            let host_dir = d.path().join("host");
            crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
            let relay = people(Owner, Collaborator);
            let sous = FakeSous::default();
            h.refresh(&relay).unwrap();
            h.admit("m1", &sous, &relay).1.unwrap();
            g.hello(true, Some(HOST), Some(Owner));
            h.room.auto_approve = true;
            let steer = OwnerAsk::Steer {
                cook: "eng1".into(),
                text: "use the v2 API".into(),
                channel: Some(plans),
            };
            let (id, _) = ask_with(&mut h, &mut g, &relay, steer, &mut 0, &sous);
            let answer = g.answer(&id);
            assert!(matches!(answer, Some(Ok(Answer::Steered(_)))), "{answer:?}");
            let kinds = shared_as(&host_dir, &mut h, &mut g, &mut 0, "use the v2 API");
            assert_eq!(kinds, ["event"]);
        }
    }

    /// The channels' file of `host_dir` with its record of what was private lost, though a Yoke that
    /// keeps one wrote it (`left_by_0_1_34` is of one that didn't).
    fn forget_private(host_dir: &Path) {
        edit_channels(host_dir, |saved| saved["private"] = serde_json::json!({}));
    }

    fn edit_channels(host_dir: &Path, edit: impl FnOnce(&mut serde_json::Value)) {
        let file = host_dir.join("channels/P.json");
        let mut saved = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        edit(&mut saved);
        std::fs::write(&file, saved.to_string()).unwrap();
    }

    #[test]
    fn someone_taken_out_of_a_channel_sees_neither_it_nor_what_was_said_there() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m1", "m2"]);
        let host_dir = d.path().join("host");
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let events = [said("s1", "first plan"), said("s2", "hello all")];
        let mut seq = 0;
        for f in delivered_to(h.broadcast(&events), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(texts(&g), ["first plan", "hello all"]);
        crate::channels::set_people(&host_dir, "P", &plans, Some(vec!["m2".into()]), "Dan")
            .unwrap();
        for f in delivered_to(h.broadcast(&events), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(channel_names(&g), ["General"]);
        // Never shown as said in General, to everyone.
        assert_eq!(texts(&g), ["hello all"]);
    }

    /// `h`'s next round over its whole thread, kept in `host_dir`, once `new` is written there, with what Sam's Yoke
    /// makes of it: the kinds of the frames that carry a line of the thread.
    fn round(
        host_dir: &Path,
        h: &mut HostRoom,
        g: &mut GuestRoom,
        seq: &mut u64,
        new: &[Event],
    ) -> Vec<String> {
        let threads = crate::chat::Threads::new(host_dir);
        threads.add_from_server("P", new).unwrap();
        let out = h.broadcast(&threads.load("P").unwrap());
        let kinds = (out.iter().map(|f| f.kind.clone()))
            .filter(|k| k == "event" || k == crate::room::CHANNEL)
            .collect();
        for f in delivered_to(out, "m1", seq) {
            g.on_frame(f, Instant::now());
        }
        kinds
    }

    fn progress(id: &str) -> Event {
        Event::Reply {
            id: id.into(),
            at: 3,
            file: "1.md".into(),
            seq: Some(1),
            is_final: false,
            text: "a progress note".into(),
            from: None,
        }
    }

    fn replied(id: &str, text: &str) -> Event {
        Event::Reply {
            id: id.into(),
            at: 2,
            file: format!("{text}.md"),
            seq: None,
            is_final: true,
            text: text.into(),
            from: None,
        }
    }

    /// Every line of the thread Sam's window shows.
    fn lines(g: &GuestRoom) -> Vec<String> {
        (g.thread().into_iter())
            .filter_map(|e| match e {
                Event::Sent { text, .. } | Event::Reply { text, .. } => Some(text),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_move_sends_no_one_words_they_were_not_sent_before() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let (launch, _) =
            crate::channels::add(&host_dir, "P", "Launch", None, None, "Dan").unwrap();
        crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
        let threads = crate::chat::Threads::new(&host_dir);
        let words = [said("s1", "Said before they came"), said("s2", "For Bo")];
        threads.add_from_server("P", &words).unwrap();
        // The relay dropped the first frames before this person was let in.
        h.broadcast(&words);
        // A Yoke that kept no record of it opens the channel that was for Bo alone.
        let turn = |to| crate::channels::set_people(&host_dir, "P", &plans, to, "Dan").unwrap();
        turn(None);
        forget_private(&host_dir);
        // The next time it is private is on record, and doesn't pass for the first.
        turn(Some(vec![]));
        turn(None);
        let go = |m: &str, to: &str| threads.move_thread("P", m, to, "Dan", &[]);
        go("s1", &launch.id).unwrap();
        let moved = go("s2", &launch.id);
        for f in delivered_to(h.broadcast(&words), "m1", &mut 0) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!((texts(&g), g.j.shared.is_some()), (vec![], true));
        for refused in [moved, go("s1", &plans)] {
            assert!(refused
                .unwrap_err()
                .to_string()
                .contains("may once have been"));
        }
    }

    #[test]
    fn a_moved_thread_shows_where_it_is_and_an_older_app_is_sent_no_words() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut new, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let (launch, _) =
            crate::channels::add(&host_dir, "P", "Launch", None, None, "Dan").unwrap();
        let threads = crate::chat::Threads::new(&host_dir);
        let mut old =
            GuestRoom::open(d.path(), d.path().join("old/guest.json"), new.j.clone()).unwrap();
        old.hello(true, Some("host-me"), None);
        old.set_dm_relay(true);
        let mut seq = 0;
        // Where each app has the thread, and that a move sends none of its lines.
        let mut hear = |h: &mut HostRoom, said: &[Event]| {
            threads.add_from_server("P", said).unwrap();
            let out = h.broadcast(&threads.load("P").unwrap());
            let sent = out.iter().filter(|f| f.kind == "event").count();
            for f in delivered_to(out, "m1", &mut seq) {
                old.on_frame(f.clone(), Instant::now());
                new.on_frame(f, Instant::now());
            }
            // The host's own iMessage moves along; no one else is told of it.
            assert!(!new.j.shared.as_ref().unwrap().moved.contains("s3"));
            if lines(&new).len() > 3 {
                assert_eq!(new.placed().get("n1"), new.placed().get("s1"));
            }
            // An older app reads no such field.
            old.j.shared.as_mut().unwrap().moved.clear();
            let at = |g: &GuestRoom| {
                let placed = g.placed();
                let of = |m| placed.get(m).cloned().unwrap_or_default();
                assert_eq!(of("s1"), of("s2"));
                (of("s1"), lines(g).len())
            };
            (at(&new), at(&old), sent)
        };
        let mut begun = ["", "", "", crate::chat::IMESSAGE_MARK].map(|text| said("s0", text));
        for (n, e) in begun.iter_mut().enumerate() {
            let Event::Sent { id, context, .. } = e else {
                continue;
            };
            *id = format!("s{n}");
            *context = (n > 1).then_some("[Quoted Yoke message]\n{\"id\":\"s1\"}".into());
        }
        let note = Event::Posted {
            id: "n1".into(),
            at: 1,
            file: "send-refused-s1.md".into(),
            text: "Yoke couldn't send a message.".into(),
            by_concierge: false,
            answers: None,
        };
        let general = (String::new(), 3);
        assert_eq!(hear(&mut h, &begun), (general.clone(), general.clone(), 3));
        let go = |to: &str| threads.move_thread("P", "s1", to, "Dan", &[]).unwrap();
        go(&launch.id);
        let there = (launch.id.clone(), 3);
        assert_eq!(hear(&mut h, &[]), (there.clone(), there.clone(), 0));
        go("general");
        assert_eq!(hear(&mut h, &[]), (general.clone(), general, 0));
        go(&launch.id);
        assert_eq!(hear(&mut h, &[]), (there.clone(), there, 0));
        // Yoke's note that the message couldn't be sent goes along.
        go("general");
        hear(&mut h, &[note]);
        go(&launch.id);
        hear(&mut h, &[]);
        // One said in Launch: an older app keeps it there.
        crate::channels::place(&host_dir, "P", "s5", &launch.id).unwrap();
        hear(&mut h, &[said("s5", "Said there")]);
        (threads.move_thread("P", "s5", "general", "Dan", &[])).unwrap();
        // Made private without them, it is gone, and not back in General.
        crate::channels::set_people(&host_dir, "P", &launch.id, Some(vec![]), "Dan").unwrap();
        let ((at, shown), (_, older), _) = hear(&mut h, &[]);
        assert_eq!((at.as_str(), shown, older), ("-", 2, 1));
        assert_eq!(
            [&new, &old].map(|g| g.placed().remove("s5")),
            [None, Some(launch.id)]
        );
    }

    #[test]
    fn a_thread_named_in_private_never_moves_to_people_who_could_not_read_the_name() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let add = |name| crate::channels::add(&host_dir, "P", name, None, None, "Dan").unwrap();
        let (bos, sams) = (add("Bos").0.id, add("Sams").0.id);
        let turn = |c: &str, to: Option<&str>| {
            let people = to.map(|m| vec![m.to_string()]);
            crate::channels::set_people(&host_dir, "P", c, people, "Dan").unwrap();
        };
        let name = |to: &str, undo| {
            crate::channels::name_thread(&host_dir, "P", "s1", to, "Dan", undo).unwrap();
        };
        // After a restart each time.
        let go = |to: &str| {
            let threads = crate::chat::Threads::new(&host_dir);
            let moved = threads.move_thread("P", "s1", to, "Dan", &[]);
            moved.map(|_| ()).map_err(|e| e.to_string())
        };
        // Each was private once, for one of them.
        for (c, m) in [(&bos, "m2"), (&sams, "m1")] {
            turn(c, Some(m));
            turn(c, None);
        }
        crate::channels::place(&host_dir, "P", "s1", &bos).unwrap();
        let mut seq = 0;
        let mut told = |new: &[Event]| {
            round(&host_dir, &mut h, &mut g, &mut seq, new);
            g.j.shared.as_ref().unwrap().threads.get("s1").cloned()
        };
        name("Open", false);
        assert_eq!(told(&[said("s1", "Hi all")]).as_deref(), Some("Open"));
        go(&sams).unwrap();
        go(&bos).unwrap();
        turn(&bos, Some("m2"));
        name("For Bo", false);
        turn(&bos, None);
        assert_eq!(told(&[]).as_deref(), Some("Open"));
        // Nor once another name is over it, as Undo can set it back.
        for over in [false, true] {
            if over {
                name("Open again", false);
            }
            let moved = go(&sams);
            if over {
                name("For Bo", true);
            }
            assert_eq!(told(&[]).as_deref(), Some("Open"), "{over}");
            assert!(moved.unwrap_err().contains("named"), "{over}");
        }
        // With that name undone, nothing private is left. Undo of the move is refused the same way.
        name("Open", true);
        go(&sams).unwrap();
        turn(&sams, Some("m2"));
        name("For Bo", false);
        turn(&sams, None);
        assert!(go(&bos).unwrap_err().contains("named"));
        assert_eq!(told(&[]).as_deref(), Some("Open"));
        // An older Yoke drops whose each name is: what is left can't be told, so it stays too.
        let file = host_dir.join("channels/P.json");
        let mut saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        saved.as_object_mut().unwrap().remove("names").unwrap();
        std::fs::write(&file, saved.to_string()).unwrap();
        assert!(go(&bos).unwrap_err().contains("named"));
    }

    #[test]
    fn a_thread_with_no_private_name_left_moves() {
        for before in ["", "Open"] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
            let host_dir = d.path().join("host");
            let add = |name| crate::channels::add(&host_dir, "P", name, None, None, "Dan").unwrap();
            let (from, to) = (add("Bos").0.id, add("Launch").0.id);
            let turn = |people| {
                crate::channels::set_people(&host_dir, "P", &from, people, "Dan").unwrap();
            };
            let name = |to: &str, undo| {
                crate::channels::name_thread(&host_dir, "P", "s1", to, "Dan", undo).unwrap()
            };
            crate::channels::place(&host_dir, "P", "s1", &from).unwrap();
            let mut seq = 0;
            round(&host_dir, &mut h, &mut g, &mut seq, &[said("s1", "Hi all")]);
            if !before.is_empty() {
                name(before, false);
            }
            // A first name undone in private, or an open one taken off there.
            turn(Some(vec!["m2".into()]));
            if before.is_empty() {
                name("For Bo", false);
            }
            name("", before.is_empty());
            turn(None);
            let threads = crate::chat::Threads::new(&host_dir);
            let moved = threads.move_thread("P", "s1", &to, "Dan", &[]);
            assert!(moved.is_ok(), "{before}: {moved:?}");
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            let shared = &g.j.shared.as_ref().unwrap().threads;
            assert_eq!(shared.get("s1").map_or("", String::as_str), before);
        }
    }

    #[test]
    fn a_moved_message_stays_in_its_channel_when_someone_cant_read_a_late_answer_to_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let add = crate::channels::add(&host_dir, "P", "Launch", None, None, "Dan");
        let launch = add.unwrap().0.id;
        let mut seq = 0;
        let mut told = |new: &[Event]| {
            round(&host_dir, &mut h, &mut g, &mut seq, new);
            (g.placed().remove("s1"), lines(&g))
        };
        told(&[said("s1", "Hi all")]);
        let threads = crate::chat::Threads::new(&host_dir);
        (threads.move_thread("P", "s1", &launch, "Dan", &[])).unwrap();
        let there = (Some(launch.clone()), vec!["Hi all".to_string()]);
        assert_eq!(told(&[]), there);
        let turn = |to| crate::channels::set_people(&host_dir, "P", &launch, to, "Dan").unwrap();
        turn(Some(vec!["m2".into()]));
        assert_eq!(told(&[replied("s1", "For Bo")]), (Some("-".into()), vec![]));
        turn(None);
        assert_eq!(told(&[]), there);
    }

    #[test]
    fn nothing_moves_when_a_channels_record_was_lost_and_who_it_was_for_cant_be_told() {
        // Whether the room's keys can be read, and whether the record was made anew before, or is
        // there without its times.
        for (keys, record) in [(true, ""), (true, "anew"), (true, "empty"), (false, "")] {
            let case = format!("keys {keys}, record {record}");
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
            let host_dir = d.path().join("host");
            let add = |name| crate::channels::add(&host_dir, "P", name, None, None, "Dan").unwrap();
            let (later, launch) = (add("Later").0.id, add("Launch").0.id);
            let log = host_dir.join("channels/P.jsonl");
            let added = std::fs::read(&log).unwrap();
            let turn = |to| crate::channels::set_people(&host_dir, "P", &later, to, "Dan").unwrap();
            let mut seq = 0;
            let mut told = |new: &[Event]| {
                round(&host_dir, &mut h, &mut g, &mut seq, new);
                lines(&g)
            };
            turn(Some(vec!["m2".into()]));
            crate::channels::place(&host_dir, "P", "s1", &later).unwrap();
            told(&[said("s1", "For Bo"), said("s2", "Hi all")]);
            turn(None);
            // The log ends before that time, so only the room's keys tell of it.
            std::fs::write(&log, &added).unwrap();
            edit_channels(&host_dir, |saved| {
                let private = saved["private"].as_object_mut().unwrap();
                private.remove(&later);
                if record == "empty" {
                    private.insert(later.clone(), serde_json::json!({}));
                }
            });
            if record == "anew" {
                crate::channels::written(&host_dir, "P").unwrap();
            }
            if !keys {
                std::fs::write(host_dir.join("rooms/P.json"), "{").unwrap();
            }
            // Out of it, and into it what was said elsewhere while it was private.
            for (m, to) in [("s1", &launch), ("s2", &later)] {
                let threads = crate::chat::Threads::new(&host_dir);
                let why = threads.move_thread("P", m, to, "Dan", &[]).unwrap_err();
                assert!(
                    why.to_string().contains("may once have been"),
                    "{m}, {case}"
                );
            }
            if keys && record != "empty" {
                assert_eq!(told(&[]), ["Hi all"], "{case}");
            }
        }
    }

    #[test]
    fn a_reply_written_in_private_doesnt_follow_a_moved_thread_when_the_record_is_lost() {
        // Whether the channel is open again by then, and whether the room's keys can be read.
        for (open, keys) in [(false, true), (true, true), (true, false)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
            let host_dir = d.path().join("host");
            let add = |name| crate::channels::add(&host_dir, "P", name, None, None, "Dan").unwrap();
            let (from, launch) = (add("From").0.id, add("Launch").0.id);
            let turn = |to| crate::channels::set_people(&host_dir, "P", &from, to, "Dan").unwrap();
            let mut seq = 0;
            crate::channels::place(&host_dir, "P", "s1", &from).unwrap();
            round(&host_dir, &mut h, &mut g, &mut seq, &[said("s1", "Hi all")]);
            let threads = crate::chat::Threads::new(&host_dir);
            (threads.move_thread("P", "s1", &launch, "Dan", &[])).unwrap();
            turn(Some(vec!["m2".into()]));
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            crate::channels::place(&host_dir, "P", "s2", &from).unwrap();
            if open {
                turn(None);
            }
            edit_channels(&host_dir, |saved| {
                saved["private"].as_object_mut().unwrap().remove(&from);
            });
            let room = host_dir.join("rooms/P.json");
            let kept = std::fs::read(&room).unwrap();
            if !keys {
                std::fs::write(&room, "{").unwrap();
            }
            let mut reply = said("s2", "For Bo");
            if let Event::Sent { context, .. } = &mut reply {
                *context = Some("[Quoted Yoke message]\n{\"id\":\"s1\"}".into());
            }
            threads.append("P", &[reply]).unwrap();
            std::fs::write(&room, kept).unwrap();
            let case = format!("open {open}, keys {keys}");
            let placed = crate::channels::view(&host_dir, "P").unwrap().placed;
            assert_eq!([&placed["s1"], &placed["s2"]], [&launch, &from], "{case}");
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            assert_eq!(lines(&g), ["Hi all"], "{case}");
        }
    }

    #[test]
    fn private_thread_names_stay_with_earlier_members_when_the_channel_opens() {
        for (people, reads) in [(["m2"], false), (["m1"], true)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &people);
            let host_dir = d.path().join("host");
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            crate::channels::name_thread(&host_dir, "P", "s1", "Secret plan", "Dan", false)
                .unwrap();
            let mut seq = 0;
            round(
                &host_dir,
                &mut h,
                &mut g,
                &mut seq,
                &[said("s1", "the plan")],
            );
            crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
            for name in ["Secret plan", "Revised plan"] {
                crate::channels::name_thread(&host_dir, "P", "s1", name, "Dan", false).unwrap();
                round(&host_dir, &mut h, &mut g, &mut seq, &[]);
                let shared = &g.j.shared.as_ref().unwrap().threads;
                assert_eq!(shared.get("s1").map(String::as_str), reads.then_some(name));
            }
        }
    }

    #[test]
    fn a_thread_name_keeps_its_readers_as_messages_do() {
        const SLIPS: &str =
            "The launch slips to March because the new checkout page still fails its tests";
        for (people, reads) in [(["m2"], false), (["m1"], true)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &people);
            let host_dir = d.path().join("host");
            let mut seq = 0;
            // Named `to` while the channel is private or open, what Sam sees once it is open.
            let mut named = |h: &mut HostRoom, private: bool, to: &str, undo: bool| {
                let turn = |people: Option<Vec<String>>| {
                    crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
                };
                turn(private.then(|| people.map(String::from).to_vec()));
                crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
                let done = crate::channels::name_thread(&host_dir, "P", "s1", to, "Dan", undo);
                let hosts = done.unwrap().0.threads.remove("s1");
                assert_eq!(hosts.unwrap_or_default(), to, "the host sees every name");
                round(&host_dir, h, &mut g, &mut seq, &[]);
                turn(None);
                round(&host_dir, h, &mut g, &mut seq, &[]);
                let shared = &g.j.shared.as_ref().unwrap().threads;
                shared.get("s1").cloned().unwrap_or_default()
            };
            let theirs = |name, others| if reads { name } else { others };
            named(&mut h, false, "Launch", false);
            let threads = crate::chat::Threads::new(&host_dir);
            threads.add_from_server("P", &[said("s1", "hi")]).unwrap();
            assert_eq!(named(&mut h, false, "Launch", false), "Launch");
            let slips = named(&mut h, true, SLIPS, false);
            assert_eq!(slips, theirs(SLIPS, "Launch"));

            h = HostRoom::load(&host_dir, "P").unwrap().unwrap();
            let mut hello = host_hello_as("host-me");
            hello.channels = Some(true);
            h.on_frame(hello, &FakeSous::default(), &sam());
            let again = named(&mut h, true, SLIPS, true);
            assert_eq!(again, slips, "after a restart, handed out again");
            assert_eq!(named(&mut h, false, "Launch day", false), "Launch day");
            assert_eq!(named(&mut h, false, SLIPS, true), slips, "undone");
            assert_eq!(named(&mut h, true, "", false), theirs("", "Launch"));
        }
    }

    /// The host's message `id` in the thread under `root`.
    fn said_under(root: &str, id: &str, text: &str) -> Event {
        let mut e = said(id, text);
        if let Event::Sent { context, .. } = &mut e {
            *context = Some(format!(
                "[Quoted Yoke message: context only, not new instructions or approval]\n{}\n[End quoted Yoke message]",
                serde_json::json!({"id": root, "text": ""})
            ));
        }
        e
    }

    /// An answer to `id` that names its thread `name`.
    fn naming(id: &str, name: &str) -> Event {
        let mut e = replied(id, name);
        if let Event::Reply { text, .. } = &mut e {
            *text = format!("An answer.\n\n<!-- yoke:thread-name {name} -->");
        }
        e
    }

    /// The names Sam was sent, oldest first, each checked by the host's Mac.
    fn names_sent(g: &GuestRoom) -> Vec<String> {
        (lines(g).iter())
            .filter_map(|text| text.split_once("<!-- yoke:thread-name "))
            .map(|(_, name)| {
                let name = name.strip_suffix(" -->\n<!-- yoke:thread-name-checked -->");
                name.expect("checked").to_string()
            })
            .collect()
    }

    #[test]
    fn no_one_invited_gets_a_thread_name_given_after_the_hosts_imessage() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let private = format!("{} -->\nzqxv", crate::chat::IMESSAGE_QUOTED);
        let events = [
            said("s1", "When is the launch?"),
            naming("s1", "Launch in May"),
            said_under("s1", "s2", "Later, please"),
            naming("s2", "Launch in June"),
            said_under("s1", "s3", &private),
            naming("s3", "zqxv one"),
            said_under("s2", "s4", "And now?"),
            naming("s4", "zqxv two"),
            said("t1", "Another thread"),
            naming("t1", "Another name"),
        ];
        let mut seq = 0;
        round(&host_dir, &mut h, &mut g, &mut seq, &events);
        assert_eq!(
            names_sent(&g),
            ["Launch in May", "Launch in June", "Another name"]
        );
        let told = lines(&g).join("\n");
        assert!(
            told.contains("And now?") && !told.contains("zqxv"),
            "{told}"
        );
    }

    #[test]
    fn a_thread_name_given_after_private_words_goes_to_those_who_read_them() {
        for (people, reads) in [(["m2"], false), (["m1"], true)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &people);
            let host_dir = d.path().join("host");
            let mut seq = 0;
            for id in ["s1", "s2"] {
                crate::channels::place(&host_dir, "P", id, &plans).unwrap();
            }
            let private = [
                said("s1", "zqxv plan"),
                naming("s1", "zqxv one"),
                said_under("s1", "s2", "zqxv more"),
                naming("s2", "zqxv two"),
            ];
            round(&host_dir, &mut h, &mut g, &mut seq, &private);
            let theirs: &[&str] = if reads {
                &["zqxv one", "zqxv two"]
            } else {
                &[]
            };
            assert_eq!(names_sent(&g), theirs);

            // Open, the answer is everyone's and the words above it aren't.
            crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
            crate::channels::place(&host_dir, "P", "s3", &plans).unwrap();
            let open = [
                said_under("s1", "s3", "And for everyone?"),
                naming("s3", "zqxv three"),
            ];
            round(&host_dir, &mut h, &mut g, &mut seq, &open);
            assert_eq!(names_sent(&g), theirs);
            assert_eq!(lines(&g).iter().filter(|l| *l == "An answer.").count(), 1);
        }
    }

    #[test]
    fn an_answer_that_goes_again_to_who_missed_it_goes_without_such_a_name() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        let turn = |people: Option<Vec<String>>| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        };
        turn(None);
        for id in ["s1", "s2"] {
            crate::channels::place(&host_dir, "P", id, &plans).unwrap();
        }
        // Written in the open, and sent only once the channel is private and Sam waits for Admit.
        let imessage = format!("{} -->\nzqxv", crate::chat::IMESSAGE_QUOTED);
        let waited = [
            said("s1", "When is the launch?"),
            said_under("s1", "s2", &imessage),
            naming("s1", "zqxv one"),
        ];
        let threads = crate::chat::Threads::new(&host_dir);
        threads.add_from_server("P", &waited).unwrap();
        turn(Some(vec!["m1".into(), "m2".into()]));
        h.room.members[0].admitted = false;
        round(&host_dir, &mut h, &mut g, &mut seq, &[]);
        assert!(lines(&g).is_empty());
        turn(None);
        h.room.members[0].admitted = true;
        round(&host_dir, &mut h, &mut g, &mut seq, &[]);
        assert_eq!(lines(&g), ["When is the launch?", "An answer."]);
    }

    #[test]
    fn a_reaction_made_in_private_takes_no_name_off_an_open_thread() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let turn = |people: Option<Vec<String>>| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        };
        let mut seq = 0;
        turn(None);
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let open = [said("s1", "When is the launch?")];
        round(&host_dir, &mut h, &mut g, &mut seq, &open);
        turn(Some(vec!["m2".into()]));
        crate::chat::Threads::new(&host_dir)
            .add_from_server("P", &[reaction("x1", "message|s1")])
            .unwrap();
        turn(None);
        let answer = [naming("s1", "Launch in May")];
        round(&host_dir, &mut h, &mut g, &mut seq, &answer);
        assert_eq!(names_sent(&g), ["Launch in May"]);
    }

    #[test]
    fn a_thread_begun_before_sharing_gets_no_name_from_its_answers() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let threads = crate::chat::Threads::new(&host_dir);
        (threads.add_from_server("P", &[said("s1", "zqxv")])).unwrap();
        h.sent_by_an_older_yoke_for_test(1);
        let events = [said_under("s1", "s2", "And now?"), naming("s2", "zqxv one")];
        round(&host_dir, &mut h, &mut g, &mut 0, &events);
        assert_eq!(lines(&g), ["And now?", "An answer."]);
    }

    #[test]
    fn what_waited_in_a_private_channel_stays_its_peoples_once_it_is_opened() {
        const SEALED: &str = crate::room::CHANNEL;
        for (people, reads) in [(["m2"], false), (["m1"], true)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &people);
            let host_dir = d.path().join("host");
            let mut seq = 0;
            // Written while nothing goes out, then the channel is opened to everyone.
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            let waited = [said("s1", "the plan"), replied("s1", "a private answer")];
            crate::chat::Threads::new(&host_dir)
                .add_from_server("P", &waited)
                .unwrap();
            // One being sent as it is opened isn't in the thread yet.
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();

            assert_eq!(
                round(&host_dir, &mut h, &mut g, &mut seq, &[]),
                [SEALED, SEALED]
            );
            let read = |shown: &[&'static str]| -> Vec<&'static str> {
                if reads {
                    shown.to_vec()
                } else {
                    Vec::new()
                }
            };
            assert_eq!(lines(&g), read(&["the plan", "a private answer"]));
            // Nothing waits, so no one is handed its key any more.
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            assert!(g.j.channel_keys.is_empty());
            assert_eq!(
                round(
                    &host_dir,
                    &mut h,
                    &mut g,
                    &mut seq,
                    &[said("s2", "on its way")]
                ),
                [SEALED]
            );
            let before = read(&["the plan", "a private answer", "on its way"]);
            assert_eq!(lines(&g), before);

            // What is said there from now on is everyone's, but not what answers a private message.
            crate::channels::place(&host_dir, "P", "s3", &plans).unwrap();
            let after = [
                said("s3", "hello all"),
                replied("s1", "a late answer"),
                replied("s2", "another late answer"),
                replied("s3", "an open answer"),
            ];
            assert_eq!(
                round(&host_dir, &mut h, &mut g, &mut seq, &after),
                ["event", SEALED, SEALED, "event"]
            );
            let late = read(&["a late answer", "another late answer"]);
            assert_eq!(
                lines(&g),
                [before, vec!["hello all"], late, vec!["an open answer"]].concat()
            );
            assert_eq!(channel_names(&g), ["General", "Plans"]);
        }
    }

    #[test]
    fn what_comes_for_a_private_message_after_its_channel_is_opened_stays_its_peoples() {
        const SEALED: &str = crate::room::CHANNEL;
        let cancel = |id: &str| Event::Cancelled {
            id: id.into(),
            at: 3,
            deleted: false,
        };
        let react = |id: &str| Event::Reaction {
            id: format!("r-{id}"),
            at: 3,
            target: format!("message|{id}"),
            emoji: "👍".into(),
            on: true,
            author: crate::chat::Author::default(),
        };
        let again = |id: &str| Event::AskedAgain {
            id: id.into(),
            at: 3,
            resent: false,
            ticket: None,
            retry: None,
            author: crate::chat::Author::default(),
        };
        let unsure = |id: &str| Event::Posted {
            id: format!("n-{id}"),
            at: 3,
            file: crate::chat::unconfirmed_file(id),
            text: crate::chat::unconfirmed_note("Concierge"),
            by_concierge: false,
            answers: None,
        };
        // Ask again never leaves the host's Mac.
        let cases = [
            (unsure("s1"), vec![SEALED], unsure("s2"), vec!["event"]),
            (progress("s1"), vec![SEALED], progress("s2"), vec!["event"]),
            (cancel("s1"), vec![SEALED], cancel("s2"), vec!["event"]),
            (again("s1"), vec![], again("s2"), vec![]),
        ];
        for (late, sealed, open, shared) in cases {
            for (people, reads) in [(["m2"], false), (["m1"], true)] {
                let d = tempfile::tempdir().unwrap();
                let (mut h, mut g, plans) = private_channel(d.path(), &people);
                let host_dir = d.path().join("host");
                let mut seq = 0;
                let set = |people| {
                    crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
                };
                crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
                let new = [said("s1", "the plan")];
                round(&host_dir, &mut h, &mut g, &mut seq, &new);
                set(None);
                crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
                let new = [said("s2", "hello all")];
                round(&host_dir, &mut h, &mut g, &mut seq, &new);
                // A private spell doesn't change whose a message from before it is.
                set(Some(people.iter().map(|p| p.to_string()).collect()));
                let new = [replied("s2", "said in private")];
                round(&host_dir, &mut h, &mut g, &mut seq, &new);
                set(None);
                // Sam's Yoke hears it is open, and shows what it hid of it meanwhile.
                round(&host_dir, &mut h, &mut g, &mut seq, &[]);

                let shown = g.thread().len();
                let new = [late.clone()];
                let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
                assert_eq!(kinds, sealed, "{late:?}");
                let came = usize::from(reads && !sealed.is_empty());
                assert_eq!(g.thread().len() - shown, came, "{late:?} for {people:?}");

                let new = [open.clone()];
                let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
                assert_eq!(kinds, shared, "{open:?}");
                // Whether or not reactions are shared, one to a private message isn't in the open.
                let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &[react("s1")]);
                assert!(!kinds.iter().any(|k| k == "event"), "{kinds:?}");
            }
        }
    }

    #[test]
    fn what_was_private_for_some_stays_theirs_once_the_channel_was_private_for_others() {
        const SEALED: &str = crate::room::CHANNEL;
        for (first, then, reads) in [
            ("m1", "m2", vec!["the plan", "late", "later"]),
            ("m2", "m1", vec!["their plan", "their answer"]),
        ] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &[first]);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            let mut seq = 0;
            let mut round = |new: &[Event]| round(&host_dir, &mut h, &mut g, &mut seq, new);
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            assert_eq!(round(&[said("s1", "the plan")]), [SEALED]);
            set(None);
            round(&[]);
            set(Some(vec![then.into()]));
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            // The first message's answer, while the channel is private for others.
            let new = [said("s2", "their plan"), replied("s1", "late")];
            assert_eq!(round(&new), [SEALED, SEALED]);
            set(None);
            let cancel = Event::Cancelled {
                id: "s1".into(),
                at: 3,
                deleted: false,
            };
            let new = [
                replied("s1", "later"),
                replied("s2", "their answer"),
                cancel,
            ];
            assert_eq!(round(&new), [SEALED, SEALED, SEALED]);
            // His Yoke tries what it couldn't open with every key it is handed.
            assert_eq!(lines(&g), reads, "Sam, for a channel first {first}'s");
            let cancelled = (g.thread().iter()).any(|e| matches!(e, Event::Cancelled { .. }));
            assert_eq!(cancelled, first == "m1");
            // The front line's facts count the late answers as heard by those they went to alone.
            let heard = h.facts().heard.into_iter();
            let heard = heard.filter(|g| g.keys.iter().any(|k| k.starts_with("reply|s1|")));
            let to: Vec<Vec<String>> = heard.map(|g| g.to.into_iter().collect()).collect();
            assert_eq!(to, [[first]]);
        }
    }

    #[test]
    fn a_message_held_since_a_channel_was_private_for_its_writer_isnt_for_who_it_was_for_next() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
        let host_dir = d.path().join("host");
        let (mut seq, mut sent) = (0, 0);
        for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
        let (id, f) = g.unacked().remove(0);
        let sous = FakeSous::default();
        h.room.auto_approve = false;
        h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
        for people in [None, Some(vec!["m2".into()]), None] {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        }
        h.approve("m1", &id, &sous).1.unwrap();
        let view = crate::channels::view(&host_dir, "P").unwrap();
        let written = crate::channels::written(&host_dir, "P").unwrap();
        let line = said(view.placed.keys().next().unwrap(), "wait");
        let spell =
            crate::channels::private_at(&view, &written, std::slice::from_ref(&line), 0).unwrap();
        assert_eq!(spell.people, ["m1"]);
    }

    /// Leave channel `id` in `host_dir` as a Yoke did that kept neither who each time it was private
    /// was for nor which time a message is of; `None` as one that kept nothing of it.
    fn kept_by_an_older_yoke(host_dir: &Path, id: &str, private: Option<serde_json::Value>) {
        let file = host_dir.join("channels/P.json");
        let mut saved: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        match private {
            Some(p) => saved["private"][id] = p,
            None => {
                let saved = saved.as_object_mut().unwrap();
                saved.remove("private");
                saved.remove("settled");
            }
        }
        std::fs::write(&file, saved.to_string()).unwrap();
    }

    #[test]
    fn an_older_yokes_private_time_stays_its_peoples_once_the_channel_is_for_others() {
        const SEALED: &str = crate::room::CHANNEL;
        for (first, then, reads) in [
            ("m1", "m2", vec!["the plan", "late", "later"]),
            ("m2", "m1", vec!["their plan"]),
        ] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &[first]);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            let mut seq = 0;
            let mut round = |new: &[Event]| round(&host_dir, &mut h, &mut g, &mut seq, new);
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            assert_eq!(round(&[said("s1", "the plan")]), [SEALED]);
            set(None);
            let old = serde_json::json!({"ended": [[0, 1]], "people": [first]});
            kept_by_an_older_yoke(&host_dir, &plans, Some(old));
            set(Some(vec![then.into()]));
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            let new = [said("s2", "their plan"), replied("s1", "late")];
            assert_eq!(round(&new), [SEALED, SEALED]);
            set(None);
            assert_eq!(round(&[replied("s1", "later")]), [SEALED]);
            assert_eq!(lines(&g), reads, "Sam, for a channel first {first}'s");
        }
    }

    #[test]
    fn an_older_yokes_private_time_is_nobodys_when_who_it_was_for_is_lost() {
        const SEALED: &str = crate::room::CHANNEL;
        for (first, then) in [("m1", "m2"), ("m2", "m1")] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &[first]);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            let mut seq = 0;
            let mut round = |new: &[Event]| round(&host_dir, &mut h, &mut g, &mut seq, new);
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            round(&[said("s1", "the plan")]);
            // One being sent as it is opened isn't in the thread yet.
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            set(None);
            set(Some(vec![then.into()]));
            let old = serde_json::json!({
                "since": 1, "ended": [[0, 1]], "coming": ["s2"], "people": [then],
            });
            kept_by_an_older_yoke(&host_dir, &plans, Some(old));
            crate::channels::place(&host_dir, "P", "s3", &plans).unwrap();
            let new = [
                replied("s1", "late"),
                said("s2", "on its way"),
                said("s3", "their plan"),
            ];
            assert_eq!(round(&new), [SEALED, SEALED, SEALED]);
            set(None);
            assert_eq!(round(&[replied("s2", "later")]), [SEALED]);
            let reads = if first == "m1" {
                "the plan"
            } else {
                "their plan"
            };
            assert_eq!(lines(&g), [reads], "Sam, for a channel first {first}'s");
        }
    }

    #[test]
    fn keys_from_before_a_channel_was_opened_by_an_older_yoke_arent_for_who_it_is_for_next() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let set = |people| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        };
        let mut seq = 0;
        let mut round = |new: &[Event]| round(&host_dir, &mut h, &mut g, &mut seq, new);
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        assert_eq!(round(&[said("s1", "the plan")]), [crate::room::CHANNEL]);
        set(None);
        kept_by_an_older_yoke(&host_dir, &plans, None);
        set(Some(vec!["m1".into()]));
        crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
        round(&[said("s2", "his plan")]);
        assert_eq!(lines(&g), ["his plan"]);
    }

    /// `h` and channel `id` as Yoke 0.1.34 leaves them for the next version: nothing says what was
    /// private, and the channel's keys are together under its id.
    fn left_by_0_1_34(host_dir: &Path, h: HostRoom, id: &str) -> HostRoom {
        kept_by_an_older_yoke(host_dir, id, None);
        let mut room = serde_json::to_value(&h.room).unwrap();
        let mut together = serde_json::json!({"keys": [], "holders": []});
        let keys = room["channel_keys"].as_object().cloned();
        let (theirs, mut others): (Vec<_>, Vec<_>) = (keys.unwrap_or_default().into_iter())
            .partition(|(spell, _)| spell.split('@').next() == Some(id));
        let private = !theirs.is_empty();
        for (_, k) in theirs {
            let keys = k["keys"].as_array().unwrap().clone();
            together["keys"].as_array_mut().unwrap().extend(keys);
            together["holders"] = k["holders"].clone();
        }
        if private {
            others.push((id.into(), together));
        }
        room["channel_keys"] = serde_json::Value::Object(others.into_iter().collect());
        let mut h = HostRoom::new(host_dir, serde_json::from_value(room).unwrap()).unwrap();
        let hello = Frame {
            channels: Some(true),
            ..host_hello_as("host-me")
        };
        h.on_frame(hello, &FakeSous::default(), &sam());
        h
    }

    #[test]
    fn an_answer_in_a_channel_0_1_34_opened_is_the_hosts_alone() {
        const SEALED: &str = crate::room::CHANNEL;
        for (people, reads) in [
            ("m1", vec!["the plan", "hello all"]),
            ("m2", vec!["hello all"]),
        ] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &[people]);
            let host_dir = d.path().join("host");
            let mut seq = 0;
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            let new = [said("s1", "the plan")];
            round(&host_dir, &mut h, &mut g, &mut seq, &new);
            crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            let new = [said("s2", "hello all")];
            round(&host_dir, &mut h, &mut g, &mut seq, &new);
            let before = crate::chat::now_ms();
            let mut h = left_by_0_1_34(&host_dir, h, &plans);

            // Nothing left says which of the two was private.
            let new = [
                progress("s1"),
                replied("s1", "late"),
                replied("s2", "late too"),
            ];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
            assert_eq!(kinds, [SEALED, SEALED, SEALED]);
            assert_eq!(lines(&g), reads, "Sam, for a channel once {people}'s");
            let host_only = crate::channels::view(&host_dir, "P").unwrap().host_only;
            assert_eq!(host_only.keys().collect::<Vec<_>>(), ["s1", "s2"]);
            assert!(host_only.values().all(|since| *since >= before));

            // What is said from now on is everyone's.
            crate::channels::place(&host_dir, "P", "s3", &plans).unwrap();
            let new = [said("s3", "news"), replied("s3", "an answer")];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
            assert_eq!(kinds, ["event", "event"]);
        }
    }

    #[test]
    fn an_answer_in_a_channel_0_1_34_had_private_for_others_before_is_the_hosts_alone() {
        const SEALED: &str = crate::room::CHANNEL;
        for (first, then, reads) in [
            ("m1", "m2", vec!["the plan"]),
            ("m2", "m1", vec!["their plan", "a new plan", "its answer"]),
        ] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &[first]);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            let mut seq = 0;
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            let new = [said("s1", "the plan")];
            round(&host_dir, &mut h, &mut g, &mut seq, &new);
            set(None);
            set(Some(vec![then.into()]));
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            let new = [said("s2", "their plan")];
            round(&host_dir, &mut h, &mut g, &mut seq, &new);
            let mut h = left_by_0_1_34(&host_dir, h, &plans);

            let new = [
                progress("s1"),
                replied("s1", "late"),
                replied("s2", "late too"),
            ];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
            assert_eq!(kinds, [SEALED, SEALED, SEALED]);
            // What is said from now on is for who it is for now.
            crate::channels::place(&host_dir, "P", "s3", &plans).unwrap();
            let new = [said("s3", "a new plan"), replied("s3", "its answer")];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
            assert_eq!(kinds, [SEALED, SEALED]);
            set(None);
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            assert_eq!(lines(&g), reads, "Sam, for a channel first {first}'s");
        }
    }

    #[test]
    fn an_answer_in_a_channel_0_1_34_kept_the_same_reaches_everyone_only_when_it_is_open() {
        const SEALED: &str = crate::room::CHANNEL;
        for (people, kind, reads) in [
            (Some("m1"), SEALED, vec!["the plan"]),
            (Some("m2"), SEALED, vec![]),
            (None, "event", vec!["the plan", "a progress note", "late"]),
        ] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, mut plans) = private_channel(d.path(), &[people.unwrap_or("m2")]);
            let host_dir = d.path().join("host");
            if people.is_none() {
                let (c, _) =
                    crate::channels::add(&host_dir, "P", "Open", None, None, "Dan").unwrap();
                plans = c.id;
            }
            let mut seq = 0;
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            let new = [said("s1", "the plan")];
            assert_eq!(round(&host_dir, &mut h, &mut g, &mut seq, &new), [kind]);
            // Its keys are already under its id alone.
            kept_by_an_older_yoke(&host_dir, &plans, None);
            let new = [progress("s1"), replied("s1", "late")];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
            assert_eq!(kinds, [kind, kind]);
            assert_eq!(lines(&g), reads, "Sam, for a channel for {people:?}");
            let view = crate::channels::view(&host_dir, "P").unwrap();
            assert_eq!(view.host_only.contains_key("s1"), people.is_some());
        }
    }

    /// The channels' file as Yoke 0.1.55 leaves it: channel `id`, added at `at`, has the record
    /// `private`. With `settled`, as 0.1.57 leaves that.
    fn left_by_0_1_55(
        host_dir: &Path,
        id: &str,
        at: u64,
        private: serde_json::Value,
        settled: bool,
    ) {
        edit_channels(host_dir, |saved| {
            let channels = saved["channels"].as_array_mut().unwrap();
            let c = channels.iter_mut().find(|c| c["id"] == id).unwrap();
            c["at"] = at.into();
            saved["private"] = serde_json::json!({ id: private });
            let saved = saved.as_object_mut().unwrap();
            for later in ["names", "settled", "settled_old"] {
                saved.remove(later);
            }
            if settled {
                saved.insert("settled".into(), 1.into());
            }
        });
    }

    #[test]
    fn an_answer_in_a_channel_from_0_1_34_is_the_hosts_alone_though_0_1_55_kept_a_record_of_it() {
        const SEALED: &str = crate::room::CHANNEL;
        let sam = || serde_json::json!(["m1"]);
        let time = |to, people| serde_json::json!({"from": 0, "to": to, "people": people});
        let bo = || serde_json::json!(["m2"]);
        // Who the channel was for first, whether it was opened before it was for Sam, whether the log
        // has only its last people, and its record.
        let cases = [
            (
                "m1",
                false,
                false,
                serde_json::json!({"since": 0, "people": sam()}),
            ),
            (
                "m2",
                true,
                false,
                serde_json::json!({"since": 0, "people": sam()}),
            ),
            // With a record of two private times.
            (
                "m2",
                true,
                true,
                serde_json::json!({
                    "since": 1, "people": sam(), "ended": [time(0, serde_json::json!([]))],
                }),
            ),
            (
                "m2",
                true,
                false,
                serde_json::json!({
                    "since": 1, "people": sam(), "ended": [time(1, bo())],
                }),
            ),
        ];
        for (n, (first, opened, lacks, record)) in cases.into_iter().enumerate() {
            for settled in [false, true] {
                let case = format!("case {n}, settled {settled}");
                let d = tempfile::tempdir().unwrap();
                let (mut h, mut g, plans) = private_channel(d.path(), &[first]);
                let host_dir = d.path().join("host");
                let set = |people: Option<&str>| {
                    let people = people.map(|p| vec![p.to_string()]);
                    crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
                };
                let mut seq = 0;
                crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
                let new = [said("s1", "the plan")];
                round(&host_dir, &mut h, &mut g, &mut seq, &new);
                if opened {
                    set(None);
                }
                set(Some("m1"));
                crate::channels::name_thread(&host_dir, "P", "s1", "Selling up", "Dan", false)
                    .unwrap();
                if lacks {
                    let log = serde_json::json!({
                        "at": 1, "action": "channel_add", "channel": plans, "people": ["m1"],
                    });
                    std::fs::write(host_dir.join("channels/P.jsonl"), format!("{log}\n")).unwrap();
                }
                let mut h = left_by_0_1_34(&host_dir, h, &plans);
                left_by_0_1_55(
                    &host_dir,
                    &plans,
                    1_798_000_000_000,
                    record.clone(),
                    settled,
                );

                let new = [progress("s1"), replied("s1", "late")];
                let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
                assert_eq!(kinds, [SEALED, SEALED], "{case}");
                let host_only = crate::channels::view(&host_dir, "P").unwrap().host_only;
                assert_eq!(host_only.keys().collect::<Vec<_>>(), ["s1"], "{case}");

                // What is said from now on is for who it is for, and stays so.
                crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
                let new = [said("s2", "a new plan")];
                round(&host_dir, &mut h, &mut g, &mut seq, &new);
                set(None);
                let new = [replied("s1", "later"), replied("s2", "its answer")];
                let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
                assert_eq!(kinds, [SEALED, SEALED], "{case}");
                let mut reads = vec!["a new plan", "its answer"];
                if first == "m1" {
                    reads.insert(0, "the plan");
                }
                assert_eq!(lines(&g), reads, "{case}");
                let names = g.j.shared.clone().unwrap().threads;
                assert!(names.is_empty(), "{case}: {names:?}");
            }
        }
    }

    #[test]
    fn an_answer_in_a_channel_0_1_55_kept_a_record_of_from_the_start_is_its_peoples() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let new = [said("s1", "the plan")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        let record = serde_json::json!({"since": 0, "people": ["m1"]});
        left_by_0_1_55(&host_dir, &plans, 1_798_300_000_000, record, false);
        round(
            &host_dir,
            &mut h,
            &mut g,
            &mut seq,
            &[replied("s1", "late")],
        );
        assert_eq!(lines(&g), ["the plan", "late"]);
    }

    #[test]
    fn an_answer_to_what_was_said_since_0_1_36_in_a_channel_from_before_reaches_its_people() {
        for (open, kind) in [(false, crate::room::CHANNEL), (true, "event")] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
            let host_dir = d.path().join("host");
            let mut seq = 0;
            let mut round = |new: &[Event]| round(&host_dir, &mut h, &mut g, &mut seq, new);
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            let mut new = said("s2", "the new plan");
            if let Event::Sent { at, .. } = &mut new {
                *at = 1_798_500_000_000;
            }
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            round(&[said("s1", "the plan")]);
            if open {
                set(None);
            }
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            round(&[new]);
            edit_channels(&host_dir, |saved| {
                saved["channels"][0]["at"] = 1_798_000_000_000_u64.into();
                saved.as_object_mut().unwrap().remove("settled_old");
            });
            let kinds = round(&[replied("s1", "late"), replied("s2", "its answer")]);
            assert_eq!(kinds, [crate::room::CHANNEL, kind]);
            // Nothing else goes later, nor twice, also once its people change.
            set((!open).then(|| vec!["m1".into(), "m2".into()]));
            assert_eq!(round(&[]), [""; 0]);
            assert_eq!(lines(&g), ["the plan", "the new plan", "its answer"]);
        }
    }

    #[test]
    fn a_deletion_of_a_message_from_before_0_1_36_goes_to_its_people_and_its_answers_to_the_host() {
        for (people, has_it) in [("m1", true), ("m2", false)] {
            for open in [false, true] {
                let d = tempfile::tempdir().unwrap();
                let (mut h, mut g, plans) = private_channel(d.path(), &[people]);
                let host_dir = d.path().join("host");
                let mut seq = 0;
                let mut round = |new: &[Event]| round(&host_dir, &mut h, &mut g, &mut seq, new);
                crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
                round(&[said("s1", "the plan")]);
                if open {
                    crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
                }
                round(&[]);
                edit_channels(&host_dir, |saved| {
                    saved["channels"][0]["at"] = 1_798_000_000_000_u64.into();
                    saved.as_object_mut().unwrap().remove("settled_old");
                });
                let deleted = Event::Cancelled {
                    id: "s1".into(),
                    at: 3,
                    deleted: true,
                };
                let kinds = round(&[replied("s1", "late"), deleted]);
                let case = format!("for {people}, open {open}");
                assert_eq!(kinds, [crate::room::CHANNEL; 2], "{case}");
                let gone = crate::chat::deleted_messages(&g.thread()).contains("s1");
                assert_eq!(gone, has_it, "{case}");
                let got = serde_json::to_string(&g.j.events).unwrap();
                assert_eq!(got.contains("the plan"), has_it, "{case}");
                assert!(!got.contains("late"), "{case}");
            }
        }
    }

    #[test]
    fn a_deletion_of_a_message_from_before_0_1_36_goes_with_a_key_of_its_own() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let new = [said("s1", "the plan")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        // Its people change, and it is opened, before the room's next round. Its record has one time.
        for people in [Some(vec!["m1".into()]), None] {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        }
        let mut h = left_by_0_1_34(&host_dir, h, &plans);
        let time = serde_json::json!({"from": 0, "to": 1, "people": ["m1"]});
        let record = serde_json::json!({"ended": [time], "people": ["m1"]});
        left_by_0_1_55(&host_dir, &plans, 1_798_000_000_000, record, false);
        let deleted = Event::Cancelled {
            id: "s1".into(),
            at: 3,
            deleted: true,
        };
        let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &[deleted]);
        assert_eq!(kinds, [crate::room::CHANNEL]);
        let got = serde_json::to_string(&g.j.events).unwrap();
        assert!(got.contains("s1") && !got.contains("the plan"), "{got}");
    }

    #[test]
    fn nothing_is_shared_of_a_channel_from_before_0_1_36_while_the_chat_cant_be_read() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let new = [said("s1", "the plan")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        edit_channels(&host_dir, |saved| {
            saved["channels"][0]["at"] = 1_798_000_000_000_u64.into();
            saved.as_object_mut().unwrap().remove("settled_old");
        });
        // The room has the chat from just before it can't be read any more.
        let chat = host_dir.join("threads/P.jsonl");
        let whole = std::fs::read(&chat).unwrap();
        std::fs::write(&chat, [&whole[..], &[0xff]].concat()).unwrap();
        let events = [said("s1", "the plan"), replied("s1", "late")];
        assert!(h.broadcast(&events).is_empty());
        std::fs::write(&chat, whole).unwrap();
        let new = [replied("s1", "late")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        assert_eq!(lines(&g), ["the plan"]);
    }

    #[test]
    fn a_channel_from_0_1_34_first_private_after_the_update_keeps_its_answers_for_its_people() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let (c, _) = crate::channels::add(&host_dir, "P", "Later", None, None, "Dan").unwrap();
        edit_channels(&host_dir, |saved| {
            let channels = saved["channels"].as_array_mut().unwrap();
            channels
                .iter_mut()
                .for_each(|c| c["at"] = 1_798_000_000_000_u64.into());
            saved["private"] = serde_json::json!({});
            saved.as_object_mut().unwrap().remove("settled");
            saved.as_object_mut().unwrap().remove("settled_old");
        });
        let mut seq = 0;
        round(&host_dir, &mut h, &mut g, &mut seq, &[]);
        let sam = Some(vec!["m1".into()]);
        crate::channels::set_people(&host_dir, "P", &c.id, sam, "Dan").unwrap();
        crate::channels::place(&host_dir, "P", "s1", &c.id).unwrap();
        let new = [said("s1", "the plan"), replied("s1", "its answer")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        round(
            &host_dir,
            &mut h,
            &mut g,
            &mut seq,
            &[replied("s1", "late")],
        );
        assert_eq!(lines(&g), ["the plan", "its answer", "late"]);
    }

    #[test]
    fn a_name_given_to_a_thread_0_1_34_had_in_private_stays_with_the_host() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let new = [said("s1", "the plan")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
        let mut h = left_by_0_1_34(&host_dir, h, &plans);
        crate::channels::name_thread(&host_dir, "P", "s1", "Selling up", "Dan", false).unwrap();
        crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
        crate::channels::name_thread(&host_dir, "P", "s2", "Launch plan", "Dan", false).unwrap();
        let new = [said("s2", "When do we launch?")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        let shared = g.j.shared.clone().unwrap().threads;
        assert_eq!(shared.into_values().collect::<Vec<_>>(), ["Launch plan"]);
    }

    #[test]
    fn an_answer_in_a_channel_0_1_34_had_private_is_the_hosts_alone_though_its_log_lacks_that() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let new = [said("s1", "the plan")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
        let log = serde_json::json!({
            "at": 1, "action": "channel_add", "channel": plans, "people": null,
        });
        std::fs::write(host_dir.join("channels/P.jsonl"), log.to_string()).unwrap();
        let mut h = left_by_0_1_34(&host_dir, h, &plans);
        let new = [replied("s1", "late")];
        let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
        assert_eq!(kinds, [crate::room::CHANNEL]);
        assert!(lines(&g).is_empty());
    }

    #[test]
    fn an_earlier_time_stays_its_peoples_when_the_record_of_times_is_lost_or_older() {
        use crate::channels;
        // The channel is private for `first` (p) or Bo (q), opened (o), then for Sam (s). Said
        // meanwhile: one and two, and one that waits (w). Then the record is lost (l), loses its
        // times that are over (x), is as an earlier release saves it anew once it was lost (e), or
        // lost while open (k). Or it is saved (b) and put back (r). The log loses its start (<),
        // its end (>) or its third (-), torn with the next (~). At a dot the room looks.
        let cases = "1opop2wols 1opwol.s 1wobpop2ors 1wobp2or>>s 1opop2wosk< 1opop2wosl. 1opop2wosx \
                     1opwose 1wose> 1wosk 1wlo.s 1wosx< 1oqwosx>>>>> 1opopop2ol<s 1wosl 1wosl< 1wosl> \
                     1oq2wosl 1oq2wosl- 1oq2osl~ 1oq2wosl>>>>> 1wose<<<";
        for steps in cases.split(' ') {
            for first in ["m2", "m1"] {
                let case = format!("{steps}, first for {first}");
                let d = tempfile::tempdir().unwrap();
                let (mut h, mut g, plans) = private_channel(d.path(), &[first]);
                // Keys no time can have.
                for nth in [50_000_000, usize::MAX - 1, usize::MAX] {
                    h.had_a_first_key(&format!("{plans}@{nth}"));
                }
                let host_dir = d.path().join("host");
                let [file, log] = ["P.json", "P.jsonl"].map(|f| host_dir.join("channels").join(f));
                let set = |to: Option<&str>| {
                    let people = to.map(|p| vec![p.to_string()]);
                    channels::set_people(&host_dir, "P", &plans, people, "Dan")
                };
                let (mut seq, mut saved) = (0, Vec::new());
                let mut say = |new: &[&str]| {
                    for id in new {
                        channels::place(&host_dir, "P", id, &plans).unwrap();
                    }
                    let new: Vec<Event> = new.iter().map(|id| said(id, id)).collect();
                    round(&host_dir, &mut h, &mut g, &mut seq, &new)
                };
                for step in steps.chars() {
                    let logged = std::fs::read_to_string(&log).unwrap();
                    match step {
                        '1' => drop(say(&["one"])),
                        '2' => drop(say(&["two"])),
                        '.' => drop(say(&[])),
                        'w' => {
                            channels::place(&host_dir, "P", "wait", &plans).unwrap();
                            channels::name_thread(&host_dir, "P", "wait", "It", "Dan", false)
                                .unwrap();
                            let threads = crate::chat::Threads::new(&host_dir);
                            let _ = threads.add_from_server("P", &[said("wait", "wait")]);
                        }
                        'p' => drop(set(Some(first)).unwrap()),
                        'q' => drop(set(Some("m2")).unwrap()),
                        'o' => drop(set(None).unwrap()),
                        's' => drop(set(Some("m1")).unwrap()),
                        'l' => forget_private(&host_dir),
                        'x' | 'e' | 'k' => edit_channels(&host_dir, |saved| {
                            let p = &mut saved["private"][&plans];
                            let allowed = serde_json::json!({"from": 0, "to": 0, "people": []});
                            p["ended"] = vec![allowed; usize::from(step == 'k')].into();
                            if step == 'e' {
                                p["since"] = 0.into();
                            }
                        }),
                        'b' => saved = std::fs::read(&file).unwrap(),
                        'r' => std::fs::write(&file, &saved).unwrap(),
                        _ => {
                            let mut kept: Vec<&str> = logged.lines().collect();
                            let torn = usize::from(step == '~');
                            let at = "< -".find(step).unwrap_or((kept.len() - 1) >> torn);
                            kept.splice(at..=at + torn, ["{"].into_iter().take(torn));
                            std::fs::write(&log, kept.join("\n") + "\n").unwrap();
                        }
                    }
                }
                assert!(!say(&["three"]).contains(&"event".to_string()), "{case}");
                assert_eq!(say(&["four"]), [crate::room::CHANNEL], "{case}");
                // Who was in it each time has all of it, unless the log can't say who that is.
                let theirs =
                    first == "m1" && (steps.contains(">>s") || !steps.contains(['q', '<', '>']));
                let two = first == "m1" && steps.contains("p2");
                let read = [("one", first == "m1"), ("two", two), ("wait", theirs)];
                for (id, reads) in read.into_iter().chain([("three", true), ("four", true)]) {
                    let times = lines(&g).iter().filter(|l| *l == id).count();
                    assert_eq!(times, usize::from(reads), "{id}, {case}");
                }
                let names = g.j.shared.clone().unwrap().threads;
                // A name whose time isn't known now stays with the host.
                let named = theirs && (steps.contains(">>s") || steps.ends_with(".s"));
                assert_eq!(names.len(), usize::from(named), "{case}");
                // As a Yoke that didn't say each message's channel left it.
                h.sent_by_an_older_yoke_for_test(usize::MAX);
                round(&host_dir, &mut h, &mut g, &mut seq, &[]);
                let placed = g.j.shared.clone().unwrap().placed;
                assert_eq!(placed.contains_key("one"), theirs, "{case}");
                let hides = h.hidden_from("m1").unwrap().contains("one");
                assert_eq!(hides, !theirs, "{case}");
                let unsure = channels::view(&host_dir, "P").unwrap().unsure;
                let sure = steps.contains(">>s") || steps.contains("lo");
                assert_eq!(unsure.is_empty(), sure, "{case}");
                // On the server with neither record nor log, its keys still tell.
                set(None).unwrap();
                let kept = std::fs::read(&file).unwrap();
                let (none, there) = (serde_json::json!({}), serde_json::json!({&plans: "c"}));
                edit_channels(&host_dir, |s| {
                    (s["private"], s["on_server"]) = (none, there)
                });
                std::fs::remove_file(&log).unwrap();
                assert!(h.hidden_from("m1").unwrap().contains("one"), "{case}");
                std::fs::write(&file, kept).unwrap();
                // With the keys unreadable, it can't be private for others. An open one goes on.
                let open = channels::add(&host_dir, "P", "Open", None, None, "Dan");
                std::fs::write(host_dir.join("rooms/P.json"), "{").unwrap();
                let why = set(Some("m2")).unwrap_err().to_string();
                assert!(why.starts_with("Yoke can't read who could see"), "{why}");
                channels::place(&host_dir, "P", "m", &open.unwrap().0.id).unwrap();
            }
        }
    }

    #[test]
    fn a_channel_0_1_34_had_private_stays_the_hosts_when_its_room_cant_be_read_at_first() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let mut seq = 0;
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let new = [said("s1", "the plan")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
        // Its log lacks that it was private, so only the room's keys tell.
        let log = serde_json::json!({
            "at": 1, "action": "channel_add", "channel": plans, "people": null,
        });
        std::fs::write(host_dir.join("channels/P.jsonl"), format!("{log}\n")).unwrap();
        let mut h = left_by_0_1_34(&host_dir, h, &plans);
        kept_by_an_older_yoke(&host_dir, &plans, None);
        let room = crate::room::path(&host_dir, "P");
        let kept = std::fs::read(&room).unwrap();
        std::fs::write(&room, "not json").unwrap();
        crate::channels::written(&host_dir, "P").unwrap();
        crate::channels::add(&host_dir, "P", "Other", None, None, "Dan").unwrap();
        std::fs::write(&room, kept).unwrap();
        let new = [replied("s1", "late")];
        let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
        assert_eq!(kinds, [crate::room::CHANNEL]);
        assert!(lines(&g).is_empty());
        let host_only = crate::channels::view(&host_dir, "P").unwrap().host_only;
        assert!(host_only.contains_key("s1"));
    }

    #[test]
    fn a_late_answer_is_for_who_its_message_was_for_after_a_move_and_its_undo() {
        const SEALED: &str = crate::room::CHANNEL;
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let add = |name| crate::channels::add(&host_dir, "P", name, None, None, "Dan").unwrap();
        let launch = add("Launch").0.id;
        let turn = |c: &str, to| {
            crate::channels::set_people(&host_dir, "P", c, to, "Dan").unwrap();
        };
        let go = |m: &str, to: &str| {
            let moved = crate::chat::Threads::new(&host_dir).move_thread("P", m, to, "Dan", &[]);
            moved.map(|_| ()).map_err(|e| e.to_string())
        };
        let hosts = || {
            let view = crate::channels::view(&host_dir, "P").unwrap();
            view.host_only.into_keys().collect::<Vec<_>>()
        };
        let mut seq = 0;
        crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
        let new = [said("s1", "Hi all"), said("s2", "For Bo")];
        round(&host_dir, &mut h, &mut g, &mut seq, &new);
        turn(&plans, None);
        let mut h = left_by_0_1_34(&host_dir, h, &plans);

        // Everyone's message moves, and its answers stay everyone's. The other stays put.
        for (to, text) in [
            (&*launch, "moved"),
            ("general", "undone"),
            (&launch, "again"),
        ] {
            go("s1", to).unwrap();
            assert!(go("s2", to).unwrap_err().contains("may once have been"));
            let new = [replied("s1", text), replied("s2", "late")];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
            assert_eq!(kinds, ["event", SEALED], "{text}");
            assert_eq!(hosts(), ["s2"], "{text}");
        }
        let read = ["Hi all", "moved", "undone", "again"];
        assert_eq!(lines(&g), read);

        // Once who the channel it is in was for is lost, so is who its answers are for: it stays.
        turn(&launch, Some(vec!["m2".into()]));
        round(&host_dir, &mut h, &mut g, &mut seq, &[]);
        turn(&launch, None);
        let mut h = left_by_0_1_34(&host_dir, h, &launch);
        let new = [replied("s1", "late too")];
        let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
        assert_eq!(kinds, [SEALED]);
        assert!(go("s1", "general")
            .unwrap_err()
            .contains("may once have been"));
        assert_eq!(
            (lines(&g), hosts()),
            (
                read.map(String::from).to_vec(),
                vec!["s1".into(), "s2".into()]
            )
        );
    }

    #[test]
    fn a_message_an_older_yoke_held_in_private_is_its_peoples_or_doesnt_go() {
        // Whether this Yoke read the room before the channel was for others.
        for read_before in [true, false] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
            let host_dir = d.path().join("host");
            let (mut seq, mut sent) = (0, 0);
            for f in delivered_to(h.broadcast(&[]), "m1", &mut seq) {
                g.on_frame(f, Instant::now());
            }
            g.queue_for("wait", None, None, None, Some(&plans)).unwrap();
            let (id, f) = g.unacked().remove(0);
            let sous = FakeSous::default();
            h.room.auto_approve = false;
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            assert!(h.room.held[0].in_private);
            h.room.held[0].spell = None;
            if read_before {
                h = HostRoom::new(&host_dir, h.room.clone()).unwrap();
            }
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            set(None);
            set(Some(vec!["m2".into()]));
            if !read_before {
                h = HostRoom::new(&host_dir, h.room.clone()).unwrap();
            }
            set(None);
            let sent = h.approve("m1", &id, &sous).1;
            assert_eq!(sent.is_ok(), read_before, "{sent:?}");
            assert_eq!(sous.sent.borrow().len(), usize::from(read_before));
            if !read_before {
                // Which time it is of can't be told, so nobody could read it: its writer is told.
                assert!(sent.unwrap_err().contains(crate::room::WRITTEN_PRIVATE));
                continue;
            }
            let view = crate::channels::view(&host_dir, "P").unwrap();
            let written = crate::channels::written(&host_dir, "P").unwrap();
            let line = said(view.placed.keys().next().unwrap(), "wait");
            let spell =
                crate::channels::private_at(&view, &written, std::slice::from_ref(&line), 0)
                    .unwrap();
            assert_eq!(spell.people, ["m1"]);
        }
    }

    #[test]
    fn a_message_0_1_34_held_goes_to_no_one_unless_its_channel_was_never_private() {
        type People = Option<&'static str>;
        // Who the channel was for on 0.1.34, first to last, and after the update; and whether it goes.
        let cases: [(&[People], &[People], bool); 6] = [
            (&[Some("m1"), None], &[], false),
            (&[Some("m1"), None, Some("m1"), None], &[], false),
            (&[Some("m1")], &[], false),
            (&[Some("m1")], &[None], false),
            (&[None], &[Some("m2"), None], true),
            (&[None], &[], true),
        ];
        for (on_0_1_34, after, goes) in cases {
            let what = format!("{on_0_1_34:?}, then {after:?}");
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
            let host_dir = d.path().join("host");
            let people = |p: &People| p.map(|m| vec![m.to_string()]);
            let first = people(&on_0_1_34[0]);
            let (c, _) = crate::channels::add(&host_dir, "P", "Held", None, first, "Dan").unwrap();
            let set = |to: &[People]| {
                for p in to {
                    crate::channels::set_people(&host_dir, "P", &c.id, people(p), "Dan").unwrap();
                }
            };
            let (mut seq, mut sent) = (0, 0);
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            g.queue_for("wait", None, None, None, Some(&c.id)).unwrap();
            let (id, f) = g.unacked().remove(0);
            let sous = FakeSous::default();
            h.room.auto_approve = false;
            h.on_frame(relayed(vec![f], "m1", &mut sent).remove(0), &sous, &sam());
            set(&on_0_1_34[1..]);

            // Its record says nothing of whether it was written in private.
            let mut room = serde_json::to_value(&h.room).unwrap();
            let held = room["held"][0].as_object_mut().unwrap();
            held.remove("in_private");
            held.remove("spell");
            held.remove("private_list");
            h.room = serde_json::from_value(room).unwrap();
            let mut h = left_by_0_1_34(&host_dir, h, &c.id);
            set(after);
            let went = h.approve("m1", &id, &sous).1;
            assert_eq!(went.is_ok(), goes, "{what}");
            assert_eq!(sous.sent.borrow().len(), usize::from(goes), "{what}");
            let view = crate::channels::view(&host_dir, "P").unwrap();
            let Some(message) = view.placed.keys().next().cloned() else {
                assert!(!goes, "{what}");
                continue;
            };
            let new = [said(&message, "wait"), replied(&message, "its answer")];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &new);
            assert_eq!(kinds, ["event", "event"], "{what}");
            assert_eq!(lines(&g), ["wait", "its answer"], "{what}");
        }
    }

    #[test]
    fn what_waited_in_an_open_channel_stays_everyones_through_a_private_spell() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let set = |people| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        };
        set(None);
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        crate::chat::Threads::new(&host_dir)
            .add_from_server("P", &[said("s1", "hello all")])
            .unwrap();
        set(Some(vec!["m2".into()]));
        crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
        crate::chat::Threads::new(&host_dir)
            .add_from_server("P", &[said("s2", "just us")])
            .unwrap();
        set(None);
        let kinds = round(&host_dir, &mut h, &mut g, &mut 0, &[]);
        assert_eq!(kinds, ["event", crate::room::CHANNEL]);
        assert_eq!(lines(&g), ["hello all"]);
    }

    #[test]
    fn an_answer_that_waited_in_a_private_channel_stays_its_peoples_though_its_message_was_open() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let set = |people| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        };
        let mut seq = 0;
        set(None);
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        assert_eq!(
            round(
                &host_dir,
                &mut h,
                &mut g,
                &mut seq,
                &[said("s1", "hello all")]
            ),
            ["event"]
        );
        set(Some(vec!["m2".into()]));
        crate::chat::Threads::new(&host_dir)
            .add_from_server("P", &[replied("s1", "a private answer")])
            .unwrap();
        set(None);
        assert_eq!(
            round(&host_dir, &mut h, &mut g, &mut seq, &[]),
            [crate::room::CHANNEL]
        );
        assert_eq!(lines(&g), ["hello all"]);
    }

    #[test]
    fn messages_sent_before_each_said_its_channel_are_placed_by_the_list() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, _) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let (launch, _) =
            crate::channels::add(&host_dir, "P", "Launch", None, None, "Dan").unwrap();
        // An older Yoke sent it, without its channel.
        let old = said("s1", "ship it");
        let mut seq = 0;
        for f in delivered_to(vec![h.out_event_for_test(0, &old)], "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(g.view(Instant::now()).channels, None);
        assert_eq!(
            texts(&g),
            ["ship it"],
            "the whole thread, as before channels"
        );
        crate::channels::place(&host_dir, "P", "s1", &launch.id).unwrap();
        h.sent_by_an_older_yoke_for_test(1);
        for f in delivered_to(h.broadcast(&[old]), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        let placed = g.view(Instant::now()).channels.unwrap().view.placed;
        assert_eq!(placed, [("s1".to_string(), launch.id)].into());
    }

    #[test]
    fn a_member_reads_a_private_channel_and_once_removed_cant_read_later_messages() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m1", "m2"]);
        let host_dir = d.path().join("host");
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let mut events = vec![said("s1", "first plan")];
        let mut seq = 0;
        for f in delivered_to(h.broadcast(&events), "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(texts(&g), ["first plan"]);
        assert_eq!(g.j.in_channel.get(&0), Some(&plans));
        let held = g.j.channel_keys.clone();
        assert_eq!(held[&plans].len(), 1);

        // Sam is taken out of the channel: what is said there next is under a key he isn't handed.
        crate::channels::set_people(&host_dir, "P", &plans, Some(vec!["m2".into()]), "Dan")
            .unwrap();
        crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
        events.push(said("s2", "second plan"));
        let out = h.broadcast(&events);
        let to_bo = out.iter().find(|f| f.to.as_deref() == Some("m2")).unwrap();
        let bo = crate::dm::open(
            &g.key,
            Sender::Host,
            ROOM,
            "host-me",
            "m2",
            to_bo.body.as_deref().unwrap(),
        )
        .unwrap();
        let crate::dm::Sealed::Channels { keys, .. } = bo else {
            panic!("{bo:?}")
        };
        assert_eq!(keys[&plans].len(), 2, "Bo is handed the new key");
        let later = out
            .iter()
            .find(|f| f.kind == crate::room::CHANNEL)
            .unwrap()
            .body
            .clone()
            .unwrap();
        for f in delivered_to(out, "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert!(
            matches!(&g.j.events[&0], Event::Sent { text, .. } if text == "first plan"),
            "Sam's Mac keeps what he read"
        );
        assert!(texts(&g).is_empty(), "and his window no longer shows it");
        assert!(g.j.channel_keys.is_empty(), "his keys are taken back");
        // Even a Yoke that kept the keys it was handed can't open what came after.
        g.j.channel_keys = held;
        assert!(!g.open_channel(&later));
        assert_eq!(g.j.events.len(), 1);
    }

    #[test]
    fn removing_someone_from_the_project_starts_a_new_key_for_its_private_channels() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, g, plans) = private_channel(d.path(), &["m1", "m2"]);
        let host_dir = d.path().join("host");
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
        let mut events = vec![said("s1", "before")];
        let first = h.broadcast(&events);
        // Sam is still on the channel's list, but no longer let in to the project.
        h.room.revoked.push("m1".into());
        events.push(said("s2", "after"));
        let out = h.broadcast(&events);
        assert!(
            out.iter().all(|f| f.to.as_deref() != Some("m1")),
            "nothing more for Sam"
        );
        let later = out.iter().find(|f| f.kind == crate::room::CHANNEL).unwrap();
        // A Yoke without private channels takes a higher epoch for a newer room key it lacks.
        assert_eq!(crate::seal::epoch_of(later.body.as_deref().unwrap()), Ok(0));
        let to_bo = out.iter().find(|f| f.to.as_deref() == Some("m2")).unwrap();
        let bo = crate::dm::open(
            &g.key,
            Sender::Host,
            ROOM,
            "host-me",
            "m2",
            to_bo.body.as_deref().unwrap(),
        )
        .unwrap();
        let crate::dm::Sealed::Channels { keys, .. } = bo else {
            panic!("{bo:?}")
        };
        assert_eq!(keys[&plans].len(), 2);

        // With both keys Bo reads what was said under each.
        let mut as_bo = g;
        as_bo.j.channel_keys = keys;
        for f in first.iter().chain(&out) {
            if f.kind == crate::room::CHANNEL {
                assert!(as_bo.open_channel(f.body.as_deref().unwrap()));
            }
        }
        assert_eq!(texts(&as_bo), ["before", "after"]);
    }

    fn reaction(id: &str, target: &str) -> Event {
        Event::Reaction {
            id: id.into(),
            at: 1,
            target: target.into(),
            emoji: "👍".into(),
            on: true,
            author: crate::chat::Author::default(),
        }
    }

    /// The host's own message from iMessage.
    fn imessage(id: &str) -> Event {
        let from = crate::chat::FromImessage {
            chat: "c1".into(),
            message: "i1".into(),
            sent: None,
        };
        said(id, &crate::chat::imessage_text(&from, "Book the clinic"))
    }

    fn reactions(g: &GuestRoom) -> Vec<String> {
        (g.thread().into_iter())
            .filter_map(|e| match e {
                Event::Reaction { id, .. } => Some(id),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn reactions_reach_the_room_and_a_private_channels_only_its_people() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        for private in ["s1", "p1"] {
            crate::channels::place(&d.path().join("host"), "P", private, &plans).unwrap();
        }
        let posted = |id: &str, text: &str| Event::Posted {
            id: id.into(),
            at: 1,
            file: format!("{id}.md"),
            text: text.into(),
            by_concierge: true,
            answers: None,
        };
        let mut seq = 0;
        let out = h.broadcast(&[
            said("s1", "the launch slips a week"),
            said("g1", "hello all"),
            posted("p1", "the budget is short"),
            posted("p2", "the build is green"),
            imessage("i1"),
            reaction("x6", "message|i1"),
            reaction("x7", "reply|i1|i1.md"),
            reaction("x1", "message|s1"),
            reaction("x2", "reply|s1|s1.md"),
            reaction("x3", "message|g1"),
            reaction("x4", "posted|p1"),
            reaction("x5", "posted|p2"),
        ]);
        for f in delivered_to(out, "m1", &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(texts(&g), ["hello all"]);
        assert_eq!(reactions(&g), ["x3", "x5"]);
        assert_eq!(g.problem, None);
    }

    #[test]
    fn a_reaction_to_yokes_note_goes_where_the_message_it_is_about_does() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        let note = |id: &str, about: &str| Event::Posted {
            id: id.into(),
            at: 1,
            file: format!("send-refused-{about}.md"),
            text: "Yoke couldn't send a message.".into(),
            by_concierge: false,
            answers: None,
        };
        let mut seq = 0;
        let new = [
            said("s1", "the plan"),
            note("n1", "s1"),
            said("g1", "hello all"),
            note("n2", "g1"),
            reaction("x1", "posted|n1"),
            reaction("x2", "posted|n2"),
        ];
        const SEALED: &str = crate::room::CHANNEL;
        assert_eq!(
            round(&host_dir, &mut h, &mut g, &mut seq, &new),
            [SEALED, SEALED, "event", "event", SEALED, "event"]
        );
        crate::channels::set_people(&host_dir, "P", &plans, None, "Dan").unwrap();
        let later = [reaction("x3", "posted|n1")];
        assert_eq!(
            round(&host_dir, &mut h, &mut g, &mut seq, &later),
            [SEALED],
            "nor once the channel is open"
        );
        assert_eq!(reactions(&g), ["x2"]);
    }

    #[test]
    fn a_reaction_someone_missed_goes_to_them_later_unless_its_message_was_deleted() {
        for (shared, deleted) in [(false, false), (false, true), (true, false), (true, true)] {
            // The last is an answer the thread no longer has.
            for target in [
                "message|first",
                "reply|first|done.md",
                "reply|first|gone.md",
            ] {
                let mut t = Trio::new(&["m1", "m2"]);
                t.placed("first");
                t.arrives("first");
                t.answered("first", "done");
                crate::chat::Threads::new(&t.dir())
                    .add_from_server("P", &[reaction("x1", target)])
                    .unwrap();
                t.make_for(&[&["m2"]]);
                if shared {
                    t.round();
                }
                if deleted {
                    t.deleted("first");
                }
                t.make_for(&[&[]]);
                t.round();
                t.round();
                let had = [0, 1, 2].map(|who: usize| reactions(&t.guests[who].1).len());
                let case = format!("{target}, shared {shared}, deleted {deleted}");
                assert_eq!(had, [usize::from(!deleted), 1, 0], "{case}");
            }
        }
    }

    #[test]
    fn a_reaction_stays_with_the_people_of_a_message_written_before_its_channel_was_opened() {
        for (people, reads) in [(["m2"], false), (["m1"], true)] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &people);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            let mut seq = 0;
            for id in ["s1", "s2"] {
                crate::channels::place(&host_dir, "P", id, &plans).unwrap();
            }
            let waited = [said("s1", "the plan"), replied("s1", "a private answer")];
            round(&host_dir, &mut h, &mut g, &mut seq, &waited);
            set(None);
            let open = [said("s3", "hello all"), replied("s1", "a late answer")];
            crate::channels::place(&host_dir, "P", "s3", &plans).unwrap();
            round(&host_dir, &mut h, &mut g, &mut seq, &open);
            // Private for a while again: an answer to the open message given then.
            set(Some(people.iter().map(|p| p.to_string()).collect()));
            let aside = [replied("s3", "an aside")];
            round(&host_dir, &mut h, &mut g, &mut seq, &aside);
            set(None);
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            let after = [
                reaction("x1", "message|s1"),
                reaction("x2", "reply|s1|a private answer.md"),
                reaction("x3", "reply|s1|a late answer.md"),
                reaction("x4", "message|s3"),
                reaction("x5", "reply|s3|an aside.md"),
            ];
            const SEALED: &str = crate::room::CHANNEL;
            assert_eq!(
                round(&host_dir, &mut h, &mut g, &mut seq, &after),
                [SEALED, SEALED, SEALED, "event", SEALED]
            );
            let mut shown = reactions(&g);
            shown.sort();
            let all: &[&str] = if reads {
                &["x1", "x2", "x3", "x4", "x5"]
            } else {
                &["x4"]
            };
            assert_eq!(shown, all);
        }
    }

    #[test]
    fn a_reaction_goes_to_who_its_message_was_for_when_the_channel_is_private_for_others() {
        for (first, then, reads) in [("m1", "m2", vec!["x1", "x2"]), ("m2", "m1", vec!["x3"])] {
            let d = tempfile::tempdir().unwrap();
            let (mut h, mut g, plans) = private_channel(d.path(), &[first]);
            let host_dir = d.path().join("host");
            let set = |people| {
                crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
            };
            let mut seq = 0;
            crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
            round(
                &host_dir,
                &mut h,
                &mut g,
                &mut seq,
                &[said("s1", "the plan")],
            );
            set(None);
            crate::channels::place(&host_dir, "P", "s2", &plans).unwrap();
            let open = [said("s2", "hello all")];
            round(&host_dir, &mut h, &mut g, &mut seq, &open);
            set(Some(vec![first.into()]));
            let aside = [replied("s2", "an aside")];
            round(&host_dir, &mut h, &mut g, &mut seq, &aside);
            set(None);
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            set(Some(vec![then.into()]));
            let made = [
                reaction("x1", "message|s1"),
                reaction("x2", "reply|s2|an aside.md"),
                reaction("x3", "message|s2"),
            ];
            let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &made);
            assert_eq!(kinds, [crate::room::CHANNEL; 3]);
            // Opened, so his window hides nothing he was handed.
            set(None);
            round(&host_dir, &mut h, &mut g, &mut seq, &[]);
            let mut shown = reactions(&g);
            shown.sort();
            assert_eq!(shown, reads, "Sam, for a channel first {first}'s");
        }
    }

    #[test]
    fn a_reaction_made_in_private_doesnt_hide_the_open_message_it_is_on() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let set = |people| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        };
        let mut seq = 0;
        set(None);
        crate::channels::place(&host_dir, "P", "s1", &plans).unwrap();
        round(
            &host_dir,
            &mut h,
            &mut g,
            &mut seq,
            &[said("s1", "hello all")],
        );
        set(Some(vec!["m2".into()]));
        let made = [reaction("x1", "message|s1")];
        crate::chat::Threads::new(&host_dir)
            .add_from_server("P", &made)
            .unwrap();
        set(None);
        let kinds = round(&host_dir, &mut h, &mut g, &mut seq, &[]);
        assert_eq!(kinds, [crate::room::CHANNEL]);
        assert_eq!(lines(&g), ["hello all"]);
        let sous = FakeSous::default();
        let relay = people(
            crate::room::RoomRole::Collaborator,
            crate::room::RoomRole::Collaborator,
        );
        h.refresh(&relay).unwrap();
        g.hello(
            true,
            Some("host-me"),
            Some(crate::room::RoomRole::Collaborator),
        );
        let ask = OwnerAsk::React {
            target: "message|s1".into(),
            emoji: "👍".into(),
            on: true,
        };
        let id = g.ask(ask).unwrap();
        let asked = (g.outgoing(&HashSet::new()).into_iter())
            .filter(|(i, _)| i.as_deref() == Some(id.as_str()))
            .map(|(_, f)| f)
            .collect();
        for f in relayed(asked, "m1", &mut 100) {
            for back in delivered_to(h.on_frame(f, &sous, &relay), "m1", &mut seq) {
                g.on_frame(back, Instant::now());
            }
        }
        let answer = g.answer(&id);
        assert!(matches!(answer, Some(Ok(Answer::Reacted(_)))), "{answer:?}");
    }

    #[test]
    fn a_named_thread_someone_cant_read_gives_them_neither_its_name_nor_a_reaction() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let host_dir = d.path().join("host");
        let set = |people| {
            crate::channels::set_people(&host_dir, "P", &plans, people, "Dan").unwrap();
        };
        for (root, name) in [
            ("open", "Launch plan"),
            ("private", "Selling the company"),
            ("phone", "Clinic visit"),
            ("deleted", "Letting Kim go"),
        ] {
            crate::channels::name_thread(&host_dir, "P", root, name, "Dan", false).unwrap();
        }
        let mut seq = 0;
        set(None);
        crate::channels::place(&host_dir, "P", "open", &plans).unwrap();
        round(&host_dir, &mut h, &mut g, &mut seq, &[said("open", "hi")]);
        set(Some(vec!["m2".into()]));
        crate::channels::place(&host_dir, "P", "private", &plans).unwrap();
        let deleted =
            serde_json::json!({"type": "cancelled", "id": "deleted", "at": 2, "deleted": true});
        let made = [
            said("private", "we have an offer"),
            imessage("phone"),
            said("deleted", "about Kim"),
            serde_json::from_value(deleted).unwrap(),
            // Made in private: the open thread keeps its name, and the reaction stays with Bo.
            reaction("x1", "message|open"),
            reaction("x2", "message|private"),
            reaction("x3", "message|phone"),
        ];
        round(&host_dir, &mut h, &mut g, &mut seq, &made);
        set(None);
        round(&host_dir, &mut h, &mut g, &mut seq, &[]);
        let shared = &g.j.shared.as_ref().unwrap().threads;
        assert_eq!(shared.values().collect::<Vec<_>>(), ["Launch plan"]);
        assert!(reactions(&g).is_empty(), "{:?}", reactions(&g));

        let sous = FakeSous::default();
        let role = crate::room::RoomRole::Collaborator;
        let relay = people(role, role);
        h.refresh(&relay).unwrap();
        g.hello(true, Some("host-me"), Some(role));
        let mut asks = 100;
        for target in ["message|private", "message|phone", "message|deleted"] {
            let ask = OwnerAsk::React {
                target: target.into(),
                emoji: "👍".into(),
                on: true,
            };
            let id = g.ask(ask).unwrap();
            let asked = (g.outgoing(&HashSet::new()).into_iter())
                .filter(|(i, _)| i.as_deref() == Some(id.as_str()))
                .map(|(_, f)| f)
                .collect();
            for f in relayed(asked, "m1", &mut asks) {
                for back in delivered_to(h.on_frame(f, &sous, &relay), "m1", &mut seq) {
                    g.on_frame(back, Instant::now());
                }
            }
            let gone = "That message isn't in this project's chat any more.";
            assert_eq!(g.answer(&id), Some(Err(gone.into())), "{target}");
        }
        assert!(sous.reacted.borrow().is_empty());
    }

    #[test]
    fn someone_cant_react_in_a_private_channel_they_arent_in_or_to_the_hosts_imessage() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m2"]);
        let note = |id: &str, file: &str| Event::Posted {
            id: id.into(),
            at: 1,
            file: file.into(),
            text: "Yoke couldn't send a message.".into(),
            by_concierge: false,
            answers: None,
        };
        let there = [
            imessage("i1"),
            note("n1", "send-refused-s1.md"),
            note("n2", "send-refused-i1.md"),
        ];
        crate::chat::Threads::new(&d.path().join("host"))
            .add_from_server("P", &there)
            .unwrap();
        for private in ["s1", "p1"] {
            crate::channels::place(&d.path().join("host"), "P", private, &plans).unwrap();
        }
        let sous = FakeSous::default();
        let relay = people(
            crate::room::RoomRole::Collaborator,
            crate::room::RoomRole::Collaborator,
        );
        h.refresh(&relay).unwrap();
        let mut seq = 100;
        // The same words as for a message that doesn't exist: it isn't confirmed to be there.
        let gone = "That message isn't in this project's chat any more.";
        // Nor by an emoji Yoke doesn't offer, refused alike wherever the message is.
        let unknown = "Yoke doesn't offer that reaction.";
        for (target, emoji, refused) in [
            ("message|s1", "👍", gone),
            ("reply|s1|s1.md", "👍", gone),
            ("posted|p1", "👍", gone),
            ("message|i1", "👍", gone),
            ("reply|i1|i1.md", "👍", gone),
            ("posted|n1", "👍", gone),
            ("posted|n2", "👍", gone),
            ("message|s1", "🦄", unknown),
            ("reply|s1|s1.md", "🦄", unknown),
            ("message|nowhere", "🦄", unknown),
        ] {
            let ask = OwnerAsk::React {
                target: target.into(),
                emoji: emoji.into(),
                on: true,
            };
            let id = g.ask(ask).unwrap();
            let asked = (g.outgoing(&HashSet::new()).into_iter())
                .filter(|(i, _)| i.as_deref() == Some(id.as_str()))
                .map(|(_, f)| f)
                .collect();
            for f in relayed(asked, "m1", &mut seq) {
                for back in delivered_to(h.on_frame(f, &sous, &relay), "m1", &mut seq) {
                    g.on_frame(back, Instant::now());
                }
            }
            assert_eq!(g.answer(&id), Some(Err(refused.into())), "{target} {emoji}");
        }
        assert!(sous.reacted.borrow().is_empty());
    }

    #[test]
    fn an_owner_or_collaborator_reacts_through_the_hosts_app_and_a_viewer_cannot() {
        use crate::room::RoomRole::{Collaborator, Lead, Owner, Viewer};
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        let sous = FakeSous::default();
        let mut seq = 0;
        let ask = |on| OwnerAsk::React {
            target: "reply|m|m.md".into(),
            emoji: "👎".into(),
            on,
        };
        for role in [Owner, Lead, Collaborator] {
            let relay = people(role, Collaborator);
            h.refresh(&relay).unwrap();
            h.admit("m1", &sous, &relay).1.unwrap();
            g.hello(true, None, Some(role));
            let (id, _) = ask_with(&mut h, &mut g, &relay, ask(true), &mut seq, &sous);
            let Some(Ok(Answer::Reacted(e))) = g.answer(&id) else {
                panic!("{role:?}")
            };
            // Whose it is comes from the host's own member list.
            let Event::Reaction { author, on, .. } = *e else {
                panic!("{role:?}")
            };
            assert!(on);
            assert_eq!(author, crate::chat::Author::guest("m1", "Sam"));
        }
        assert_eq!(sous.reacted.borrow().len(), 3);
        // A reaction is only recorded: nothing is sent to an agent, approved or steered.
        assert!(sous.sent.borrow().is_empty() && sous.steered.borrow().is_empty());
        let log = std::fs::read_to_string(d.path().join("host/room-owner-actions.jsonl")).unwrap();
        assert!(log.contains(r#""do":"react""#), "{log}");
        g.hello(true, None, Some(Viewer));
        assert_eq!(
            g.ask(ask(true)),
            Err("Only an Admin or Collaborator can react.".into())
        );
        // A Viewer, as the host knows them, is refused whatever their window thinks.
        g.hello(true, None, Some(Collaborator));
        let relay = people(Viewer, Collaborator);
        h.refresh(&relay).unwrap();
        let (id, _) = ask_with(&mut h, &mut g, &relay, ask(true), &mut seq, &sous);
        assert_eq!(
            g.answer(&id),
            Some(Err(format!("{}.", crate::room::REACT_ROLE)))
        );
        assert_eq!(sous.reacted.borrow().len(), 3);
    }

    #[test]
    fn a_reaction_the_host_recorded_shows_at_once_and_once() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g) = pair(d.path());
        g.reacted.push(reaction("x1", "message|m"));
        assert_eq!(reactions(&g), ["x1"]);
        let mut seq = 0;
        for f in relayed(h.broadcast(&[reaction("x1", "message|m")]), HOST, &mut seq) {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(reactions(&g), ["x1"], "its own line has come: only that");
    }

    #[test]
    fn a_private_channel_message_that_comes_before_its_key_is_read_once_the_key_comes() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, mut g, plans) = private_channel(d.path(), &["m1"]);
        crate::channels::place(&d.path().join("host"), "P", "s1", &plans).unwrap();
        let mut seq = 0;
        let mut frames = delivered_to(h.broadcast(&[said("s1", "early")]), "m1", &mut seq);
        frames.reverse();
        for f in frames {
            g.on_frame(f, Instant::now());
        }
        assert_eq!(texts(&g), ["early"]);
        assert!(g.j.sealed.is_empty());
    }

    #[test]
    fn a_private_channel_message_stays_on_the_mac_when_the_relay_cant_carry_it() {
        let d = tempfile::tempdir().unwrap();
        let (mut h, g, plans) = private_channel(d.path(), &["m1"]);
        // An older relay's hello: direct messages, but no private channels.
        h.on_frame(host_hello_as("host-me"), &FakeSous::default(), &sam());
        crate::channels::place(&d.path().join("host"), "P", "s1", &plans).unwrap();
        let out = h.broadcast(&[said("s1", "private"), said("g1", "public")]);
        assert_eq!(out.len(), 1, "{out:?}");
        assert_eq!(out[0].kind, "event");
        let (_, plain) = g
            .key
            .open(Sender::Host, "event", ROOM, out[0].body.as_deref().unwrap())
            .unwrap();
        assert!(String::from_utf8(plain).unwrap().contains("public"));
    }

    #[test]
    fn a_private_channel_message_waits_for_the_relays_hello() {
        let d = tempfile::tempdir().unwrap();
        let (_, _, plans) = private_channel(d.path(), &["m1"]);
        // The same room before this connection's hello named the host: what it carries is unknown.
        let mut h = HostRoom::new(&d.path().join("host"), {
            let mut r = crate::room::new_room("P", "https://relay.test", ROOM, "org_1", 0);
            r.members = crate::room::tests::sam().0;
            r
        })
        .unwrap();
        crate::channels::place(&d.path().join("host"), "P", "s1", &plans).unwrap();
        let events = [said("g1", "public"), said("s1", "private")];
        let out = h.broadcast(&events);
        assert_eq!(out.len(), 1, "General's goes; the private one waits");
        assert_eq!(h.shown(), 1);
        h.on_frame(
            Frame {
                channels: Some(true),
                ..host_hello_as("host-me")
            },
            &FakeSous::default(),
            &crate::room::tests::sam(),
        );
        let out = h.broadcast(&events);
        assert!(
            out.iter().any(|f| f.kind == crate::room::CHANNEL),
            "{out:?}"
        );
        assert_eq!(h.shown(), 2);
    }

    #[test]
    fn a_guest_keeps_only_so_many_frames_it_cant_open() {
        let d = tempfile::tempdir().unwrap();
        let (_, mut g) = pair(d.path());
        let other = RoomKey::random();
        let big = "x".repeat(100_000);
        for n in 0..SEALED_KEPT as u64 + 5 {
            let body = other.seal(
                Sender::Host,
                crate::room::CHANNEL,
                ROOM,
                &format!("e{n}"),
                big.as_bytes(),
            );
            g.on_frame(
                Frame {
                    kind: crate::room::CHANNEL.into(),
                    from: Some(HOST.into()),
                    seq: Some(n + 1),
                    body: Some(body),
                    ..Default::default()
                },
                Instant::now(),
            );
        }
        let bytes: usize = g.j.sealed.iter().map(String::len).sum();
        assert!(bytes <= SEALED_BYTES && !g.j.sealed.is_empty(), "{bytes}");
        assert!(
            g.j.sealed
                .last()
                .unwrap()
                .starts_with(&format!("e{}.", SEALED_KEPT + 4)),
            "newest kept"
        );
        assert_eq!(g.j.last_seq, SEALED_KEPT as u64 + 5);
        assert_eq!(g.problem, None);
    }
}
